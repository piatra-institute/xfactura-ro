import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { calculateInvoice, writeInvoice, type InvoiceDraft } from '../src/einvoice';
import type { AnswerRecord, Loaded } from '../src/kernel';
import { questionOf } from '../src/questions/kinds';
import {
  advanceDeductions,
  checkedCategories,
  tieAdvanceDeductions,
  tieCreditLines,
  type AdvancePart,
} from '../src/ro/treatments/invoice-references';
import {
  namesInvoice,
  parseInvoiceXml,
  referencedInvoices,
  type InvoiceDocument,
} from '../src/ubl/invoice-document';

// Synthetic parties and amounts; the documents are written by the e-Factura writer, as the
// official corpus writes them (scripts/validators/official.test.ts), then read back.
const seller = {
  name: 'Exemplu Servicii SRL',
  vatId: 'RO18547290',
  address: { lines: ['Str. Lungă 10'], city: 'Galați', subdivision: 'RO-GL', country: 'RO' },
};
const buyer = {
  name: 'Client Test SRL',
  vatId: 'RO14399840',
  address: { lines: ['Bd. Unirii 5'], city: 'SECTOR3', subdivision: 'RO-B', country: 'RO' },
};
const vat = { category: 'S', rate: '21' } as const;
const service = (price: string, name = 'Servicii') => ({
  name,
  quantity: '1',
  unitCode: 'C62',
  price,
  vat,
});
const base: InvoiceDraft = {
  typeCode: '380',
  number: 'XF-1',
  issueDate: '2026-03-10',
  currency: 'RON',
  seller,
  buyer,
  lines: [service('100')],
} as InvoiceDraft;
const xml = (draft: Partial<InvoiceDraft>) =>
  writeInvoice(calculateInvoice({ ...base, ...draft } as InvoiceDraft));
const read = (text: string) => parseInvoiceXml(new TextEncoder().encode(text));
const twoInvoices = [
  { number: 'XF-0', issueDate: '2026-02-10' },
  { number: 'XF-01', issueDate: '2026-02-20' },
];
/** A line BillingReference, which UBL allows and EN 16931's core does not define, before the
 * line's item. */
const withLineReference = (text: string, line: number, number: string) => {
  let seen = 0;
  return text.replace(/<cac:Item>/g, (match) =>
    ++seen === line
      ? `<cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>${number}</cbc:ID></cac:InvoiceDocumentReference></cac:BillingReference>${match}`
      : match,
  );
};
const loadedWith = (answers: AnswerRecord[] = []) =>
  ({ answers: new Map(answers.map((answer) => [answer.questionId, answer])) }) as unknown as Loaded;

describe('naming an invoice', () => {
  test('a number is named as a word of its own, letters without case', () => {
    expect(namesInvoice('Avans încasat (V-AV1)', 'V-AV1')).toBe(true);
    expect(namesInvoice('Storno avans v-av1.', 'V-AV1')).toBe(true);
    expect(namesInvoice('cf. facturii nr. 1234 din 2 martie', '1234')).toBe(true);
    expect(namesInvoice('Corectează factura A12', 'A12')).toBe(true);
    expect(namesInvoice('Corectează factura 1/2', '1/2')).toBe(true);
    expect(namesInvoice('XF-0001', '0001')).toBe(false);
    expect(namesInvoice('V-AV10', 'V-AV1')).toBe(false);
    expect(namesInvoice('nr.123', '123')).toBe(false);
    expect(namesInvoice('V-AV1.2', 'V-AV1')).toBe(false);
    expect(namesInvoice('Avans', '')).toBe(false);
  });

  test('a number of fewer than four digits alone is a quantity, not an invoice', () => {
    expect(namesInvoice('Servicii 2 ore', '2')).toBe(false);
    expect(namesInvoice('Avans 15%', '15')).toBe(false);
    expect(namesInvoice('cf. facturii nr. 123 din 2 martie', '123')).toBe(false);
  });
});

describe('a credit note correcting several invoices', () => {
  test('reads every invoice it names, with each line’s own reference and note', () => {
    const text = withLineReference(
      xml({
        typeCode: '381',
        number: 'XF-9',
        precedingInvoices: twoInvoices,
        lines: [
          { ...service('60'), note: 'Corectează factura XF-0' },
          { ...service('40'), note: 'Ajustare de preț' },
        ],
      }),
      2,
      'XF-01',
    );
    const note = read(text);
    expect(note).toMatchObject({
      parserVersion: 'ubl-invoice-5',
      documentType: 'credit_note',
      invoiceTypeCode: '381',
      originalInvoiceNumber: null,
      invoiceReferences: twoInvoices,
    });
    expect(note.lines.map((line) => [line.note, line.invoiceReferences])).toEqual([
      ['Corectează factura XF-0', undefined],
      ['Ajustare de preț', [{ number: 'XF-01', issueDate: '2026-02-20' }]],
    ]);
    expect(referencedInvoices(note)).toEqual(['XF-0', 'XF-01']);
  });

  test('one that names one invoice reads as it always has', () => {
    const note = read(
      xml({
        typeCode: '381',
        precedingInvoices: [twoInvoices[0]!],
        lines: [{ ...service('60'), note: 'Corectează factura XF-0' }],
      }),
    );
    expect(note.parserVersion).toBe('ubl-invoice-1');
    expect(note.originalInvoiceNumber).toBe('XF-0');
    expect(note).not.toHaveProperty('invoiceReferences');
    expect(note.lines[0]).not.toHaveProperty('note');
    // A line's reference to another kind of document names no invoice: read as before.
    const other = xml({
      typeCode: '381',
      precedingInvoices: [twoInvoices[0]!],
      lines: [service('60')],
    }).replace(
      '<cac:Item>',
      '<cac:BillingReference><cac:CreditNoteDocumentReference><cbc:ID>XF-8</cbc:ID></cac:CreditNoteDocumentReference></cac:BillingReference><cac:Item>',
    );
    expect(read(other)).toMatchObject({
      parserVersion: 'ubl-invoice-1',
      originalInvoiceNumber: 'XF-0',
    });
  });

  test('a negative line on a credit note is read only when it corrects several invoices', () => {
    const lines = [service('100'), { ...service('10'), quantity: '-1' }];
    const one = xml({ typeCode: '381', precedingInvoices: [twoInvoices[0]!], lines });
    expect(() => read(one)).toThrow(z.ZodError);
    expect(read(xml({ typeCode: '381', precedingInvoices: twoInvoices, lines }))).toMatchObject({
      parserVersion: 'ubl-invoice-5',
      invoiceTypeCode: '381',
    });
  });

  test('refuses an invoice named with two dates, and a storno that leaves out a date', () => {
    const conflicting = xml({
      typeCode: '381',
      precedingInvoices: twoInvoices,
      lines: [service('60')],
    }).replace(
      '<cbc:ID>XF-01</cbc:ID>',
      '<cbc:ID>XF-0</cbc:ID><cbc:IssueDate>2026-02-11</cbc:IssueDate></cac:InvoiceDocumentReference></cac:BillingReference><cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>XF-01</cbc:ID>',
    );
    expect(() => read(conflicting)).toThrow('Referințele facturilor sunt prea multe sau ambigue.');
    const storno = (references: InvoiceDraft['precedingInvoices']) =>
      xml({
        precedingInvoices: references,
        lines: [
          { ...service('60'), quantity: '-1' },
          { ...service('40'), quantity: '-1' },
        ],
      });
    const negative = read(storno(twoInvoices));
    expect([
      negative.parserVersion,
      negative.documentType,
      negative.sourceInvoice?.polarity,
    ]).toEqual(['ubl-invoice-5', 'credit_note', 'negative']);
    expect(() => read(storno([twoInvoices[0]!, { number: 'XF-01' }]))).toThrow(
      'Factura storno trebuie să identifice numărul și data fiecărei facturi pe care o corectează.',
    );
  });
});

describe('tying a credit note’s lines to their invoices', () => {
  const original = (number: string, issueDate: string, names: string[]) => ({
    id: `00000000-0000-4000-8000-00000000000${number.length}`,
    body: read(
      xml({ number, issueDate, lines: names.map((name) => service('100', name)) }),
    ) as InvoiceDocument,
  });
  const originals = [
    { ...original('XF-0', '2026-02-10', ['Abonament februarie', 'Servicii']), id: 'a' },
    { ...original('XF-01', '2026-02-20', ['Abonament martie', 'Servicii']), id: 'b' },
  ];
  const credit = (lines: InvoiceDraft['lines']) => ({
    id: 'credit',
    body: read(xml({ typeCode: '381', number: 'XF-9', precedingInvoices: twoInvoices, lines })),
  });

  test('by the invoice a line names, else by the one invoice with its description', () => {
    const { ties, issues } = tieCreditLines(
      credit([
        { ...service('10'), note: 'Corectează factura XF-01' },
        service('20', 'Abonament februarie'),
      ]),
      originals,
      loadedWith(),
    );
    expect(issues).toEqual([]);
    expect(ties).toEqual([
      { line: '1', original: 1, by: 'number' },
      { line: '2', original: 0, by: 'content' },
    ]);
  });

  test('a line on both invoices, or naming both, is a question whose answer ties it', () => {
    const note = credit([
      service('10'),
      { ...service('20', 'Abonament martie'), note: 'XF-0 și XF-01' },
    ]);
    const { ties, issues } = tieCreditLines(note, originals, loadedWith());
    expect(ties).toEqual([]);
    expect(issues.map((issue) => [issue.code, issue.severity, issue.message])).toEqual([
      [
        'CREDIT_LINE_ORIGINAL',
        'block',
        'Nota de credit XF-9, linia 1 („Servicii”, 10.00 lei): linia nu menționează factura pe care o corectează, iar descrierea ei apare pe facturile XF-0 și XF-01. Ce factură corectează această linie?',
      ],
      [
        'CREDIT_LINE_ORIGINAL',
        'block',
        'Nota de credit XF-9, linia 2 („Abonament martie”, 20.00 lei): linia menționează facturile XF-0 și XF-01. Ce factură corectează această linie?',
      ],
    ]);
    const question = questionOf(issues[0]!)!;
    expect(question).toMatchObject({
      kind: 'choice',
      subject: { kind: 'document', id: 'credit' },
      params: {
        options: [
          { value: 'a', label: 'Factura XF-0 din 2026-02-10' },
          { value: 'b', label: 'Factura XF-01 din 2026-02-20' },
        ],
      },
    });
    const answer = (value: string, answerId: string, answeredAt: string): AnswerRecord => ({
      questionId: `q-${answerId}`,
      answerId,
      kind: 'choice',
      subject: { kind: 'document', id: 'credit' },
      params: question.params,
      value: { value },
      evidenceId: 'e',
      answeredAt,
    });
    // The latest answer decides; one naming an invoice the question did not offer does not.
    const answered = tieCreditLines(
      note,
      originals,
      loadedWith([
        answer('a', '1', '2026-11-01T10:00:00Z'),
        answer('b', '2', '2026-11-02T10:00:00Z'),
      ]),
    );
    expect(answered.ties).toEqual([
      { line: '1', original: 1, by: 'answer', answer: { questionId: 'q-2', answerId: '2' } },
    ]);
    expect(answered.issues.map((issue) => issue.code)).toEqual(['CREDIT_LINE_ORIGINAL']);
    expect(
      tieCreditLines(note, originals, loadedWith([answer('c', '3', '2026-11-03T10:00:00Z')])).ties,
    ).toEqual([]);
  });

  test('an answer ties a line only to an invoice the question offered', () => {
    const three = [
      ...originals,
      { ...original('XF-02', '2026-02-25', ['Abonament aprilie']), id: 'c' },
    ];
    const note = credit([{ ...service('20', 'Abonament martie'), note: 'XF-0 și XF-01' }]);
    const asked = tieCreditLines(note, three, loadedWith());
    const question = questionOf(asked.issues[0]!)!;
    expect(
      (question.params as { options: { value: string }[] }).options.map((option) => option.value),
    ).toEqual(['a', 'b']);
    const answered = tieCreditLines(
      note,
      three,
      loadedWith([
        {
          questionId: 'q-1',
          answerId: '1',
          kind: 'choice',
          subject: { kind: 'document', id: 'credit' },
          params: question.params,
          value: { value: 'c' },
          evidenceId: 'e',
          answeredAt: '2026-11-01T10:00:00Z',
        },
      ]),
    );
    expect(answered.ties).toEqual([]);
    expect(answered.issues.map((issue) => issue.code)).toEqual(['CREDIT_LINE_ORIGINAL']);
  });

  test('a quantity that reads like an invoice number does not tie a line', () => {
    const short = [
      { ...original('2', '2026-02-10', ['Consultanță']), id: 'a' },
      { ...original('3', '2026-02-20', ['Consultanță']), id: 'b' },
    ];
    const note = {
      id: 'credit',
      body: read(
        xml({
          typeCode: '381',
          number: 'XF-9',
          precedingInvoices: [
            { number: '2', issueDate: '2026-02-10' },
            { number: '3', issueDate: '2026-02-20' },
          ],
          lines: [service('10', 'Servicii 2 ore')],
        }),
      ),
    };
    const { ties, issues } = tieCreditLines(note, short, loadedWith());
    expect(ties).toEqual([]);
    expect(issues.map((issue) => issue.message)).toEqual([
      'Nota de credit XF-9, linia 1 („Servicii 2 ore”, 10.00 lei): linia nu menționează factura pe care o corectează, iar descrierea ei nu apare pe niciuna dintre facturile 2 și 3. Ce factură corectează această linie?',
    ]);
  });
});

describe('a document’s categories against its own lines', () => {
  test('a base apart from its lines is refused, a VAT apart from its rate confirmed', () => {
    const body = read(xml({ lines: [service('100.10')] }));
    expect(checkedCategories(body).issues).toEqual([]);
    const off: InvoiceDocument = {
      ...body,
      taxes: [{ ...body.taxes[0]!, tax: '21.03' }],
    };
    expect(checkedCategories(off).issues.map((issue) => [issue.code, issue.severity])).toEqual([
      ['VAT_COMPUTED', 'ack'],
    ]);
    expect(checkedCategories(off).issues[0]!.message).toBe(
      'TVA aferentă categoriei S-21 din document (21.03 lei) diferă de TVA calculată din baza ei (21.02 lei): se înregistrează TVA din document. Confirmați.',
    );
    // One unit of the currency or more is past EN 16931's tolerance (BR-CO-17): refused.
    const far = (tax: string) =>
      checkedCategories({ ...body, taxes: [{ ...body.taxes[0]!, tax }] }).issues.map((issue) => [
        issue.code,
        issue.severity,
      ]);
    expect(far('22.01')).toEqual([['VAT_COMPUTED', 'ack']]);
    expect(far('22.02')).toEqual([['TAX_BREAKDOWN', 'block']]);
    expect(far('20.02')).toEqual([['TAX_BREAKDOWN', 'block']]);
    expect(far('210.20')).toEqual([['TAX_BREAKDOWN', 'block']]);
    expect(
      checkedCategories({ ...body, taxes: [{ ...body.taxes[0]!, tax: '22.02' }] }).issues[0]!
        .message,
    ).toBe(
      'TVA aferentă categoriei S-21 din document (22.02 lei) diferă cu 1.00 lei de TVA calculată din baza ei (21.02 lei); standardul european admite o diferență mai mică de 1.00 lei (BR-CO-17).',
    );
    const apart: InvoiceDocument = { ...body, lines: [{ ...body.lines[0]!, net: '100.00' }] };
    expect(checkedCategories(apart).issues.map((issue) => issue.code)).toEqual(['TAX_BREAKDOWN']);
  });
});

describe('the advances a final invoice deducts', () => {
  test('a negative line or an allowance that speaks of an advance, a discount only if booked so', () => {
    const allowance = read(
      xml({
        precedingInvoices: [{ number: 'XF-AV1', issueDate: '2026-02-25' }],
        lines: [service('1000')],
        adjustments: [
          { charge: false, reason: 'Reducere comercială', amount: '50', vat },
          { charge: false, reason: 'Regularizare XF-AV1', amount: '300', vat },
        ],
      } as Partial<InvoiceDraft>),
    );
    expect(
      advanceDeductions(allowance, ['XF-AV1']).map((item) => [
        item.kind,
        item.ref,
        item.key,
        String(item.minor),
        item.explicit,
      ]),
    ).toEqual([
      ['allowance', '1', 'S-21', '5000', false],
      ['allowance', '2', 'S-21', '30000', true],
    ]);
    const line = read(
      xml({
        lines: [service('1000'), { ...service('300', 'Avans încasat'), quantity: '-1' }],
      }),
    );
    expect(advanceDeductions(line, []).map((item) => [item.label, item.explicit])).toEqual([
      ['linia 2 („Avans încasat”)', true],
    ]);
    expect(advanceDeductions(read(xml({})), [])).toEqual([]);
  });

  test('the word advance is read whole: an early-payment discount speaks of one, «avansat» not', () => {
    const texts = (...names: string[]) =>
      advanceDeductions(
        read(
          xml({
            lines: [
              service('1000'),
              ...names.map((name) => ({ ...service('10', name), quantity: '-1' })),
            ],
          }),
        ),
        [],
      ).map((item) => item.explicit);
    expect(
      texts(
        'Discount curs avansat',
        'Reducere pentru plata în avans',
        'Avansul facturat',
        'Regularizare avansuri',
        'Avansare',
      ),
    ).toEqual([false, true, true, true, false]);
  });
});

describe('tying a deducted advance to the part that books it', () => {
  const body = read(
    xml({
      number: 'XF-FIN',
      lines: [service('1000'), { ...service('300', 'Avans încasat'), quantity: '-1' }],
    }),
  );
  const tie = (
    parts: Parameters<typeof tieAdvanceDeductions>[0]['parts'],
    loaded = loadedWith(),
    open: Parameters<typeof tieAdvanceDeductions>[0]['open'] = [
      { id: 'adv-1', label: 'Avansul de 300.00 lei, în contul 419, din 2026-02-25' },
    ],
    text = body,
  ) =>
    tieAdvanceDeductions({
      documentId: 'final',
      body: text,
      deductions: advanceDeductions(text, ['XF-AV1']),
      parts,
      open,
      loaded,
      sale: true,
      path: 'allocations',
    });
  const part = { index: 1, vat: 'S-21', minor: 30000n, advance: 'adv-1', invoice: 'XF-AV1' };

  test('an advance of another rate than its invoice’s is not covered', () => {
    const named = read(
      xml({
        number: 'XF-FIN',
        lines: [service('1000'), { ...service('300', 'Avans XF-AV1'), quantity: '-1' }],
      }),
    );
    const { ties, issues } = tie(
      [{ ...part, invoiceKeys: ['S-19'] }],
      loadedWith(),
      undefined,
      named,
    );
    expect(ties).toMatchObject([{ deduction: 'line:2', advance: 'adv-1', by: 'number' }]);
    expect(issues.map((issue) => [issue.code, issue.message])).toEqual([
      [
        'ADVANCE_RATE',
        'Linia 2 („Avans XF-AV1”) regularizează avansul din factura XF-AV1 în categoria S-21, iar avansul a fost facturat în S-19: regularizarea unui avans la altă cotă decât cea la care a fost facturat nu este încă acoperită.',
      ],
    ]);
  });

  test('a deduction that does not name its advance is a question; none open, a refusal', () => {
    const asked = tie([part]);
    expect(asked.ties).toEqual([]);
    expect(asked.issues.map((issue) => [issue.code, issue.severity])).toEqual([
      ['ADVANCE_UNIDENTIFIED', 'block'],
    ]);
    const question = questionOf(asked.issues[0]!)!;
    expect(question.params).toEqual({
      question:
        'Factura XF-FIN: linia 2 („Avans încasat”), de 300.00 lei, regularizează un avans, dar nu menționează factura de avans. Ce avans regularizează?',
      options: [
        { value: 'adv-1', label: 'Avansul de 300.00 lei, în contul 419, din 2026-02-25' },
        { value: 'none', label: 'Niciunul dintre aceste avansuri' },
      ],
    });
    const answered = (value: string) =>
      tie(
        [part],
        loadedWith([
          {
            questionId: 'q-1',
            answerId: '1',
            kind: 'choice',
            subject: { kind: 'document', id: 'final' },
            params: question.params,
            value: { value },
            evidenceId: 'e',
            answeredAt: '2026-03-01T10:00:00Z',
          },
        ]),
      );
    expect(answered('adv-1').ties).toMatchObject([{ by: 'answer', advance: 'adv-1' }]);
    expect(answered('none').issues.map((issue) => [issue.code, issue.message])).toEqual([
      [
        'ADVANCE_DEDUCTION',
        'Potrivit răspunsului, linia 2 („Avans încasat”) nu regularizează niciun avans deschis: suma ei nu se repartizează în contul avansului.',
      ],
    ]);
    expect(answered('adv-2').issues.map((issue) => issue.code)).toEqual(['ADVANCE_REFERENCE']);
    expect(tie([part], loadedWith(), []).issues.map((issue) => issue.message)).toEqual([
      'Linia 2 („Avans încasat”) regularizează un avans, dar nu menționează factura de avans, iar partenerul nu are niciun avans deschis în contul 419.',
    ]);
  });

  test('a part no line or allowance deducts, and a deduction no part books, are refused', () => {
    expect(
      tie([{ ...part, minor: 20000n }]).issues.map((issue) => [issue.code, issue.message]),
    ).toEqual([
      [
        'ADVANCE_DEDUCTION',
        'Linia 2 („Avans încasat”) regularizează 300.00 lei în categoria S-21: repartizați aceeași sumă cu minus în contul avansului (419) și indicați avansul pe care îl regularizează (allocations[].advance).',
      ],
      [
        'ADVANCE_DEDUCTION',
        'Factura nu regularizează un avans de 200.00 lei în categoria S-21: partea din repartizare nu corespunde niciunei linii negative și niciunei reduceri de pe factură.',
      ],
    ]);
  });

  const answerTo = (question: unknown, value: string, answerId = '1'): AnswerRecord => ({
    questionId: `q-${answerId}`,
    answerId,
    kind: 'choice',
    subject: { kind: 'document', id: 'final' },
    params: question as AnswerRecord['params'],
    value: { value },
    evidenceId: 'e',
    answeredAt: `2026-03-0${answerId}T10:00:00Z`,
  });

  test('a deduction that speaks of an advance no part books is a discount unless one is open', () => {
    const discount = read(
      xml({
        number: 'XF-FIN',
        lines: [service('1000')],
        adjustments: [
          { charge: false, reason: 'Reducere pentru plata în avans', amount: '50', vat },
        ],
      } as Partial<InvoiceDraft>),
    );
    // No advance open: a reduction of the price, as on any invoice.
    expect(tie([], loadedWith(), [], discount)).toEqual({ ties: [], issues: [] });
    // One open: whether it settles it is asked, «no» keeping it a discount.
    const asked = tie([], loadedWith(), undefined, discount);
    expect(asked.issues.map((issue) => [issue.code, issue.severity])).toEqual([
      ['ADVANCE_UNIDENTIFIED', 'block'],
    ]);
    const question = questionOf(asked.issues[0]!)!;
    expect(question.params).toEqual({
      question:
        'Factura XF-FIN: reducerea „Reducere pentru plata în avans”, de 50.00 lei, pare să se refere la un avans, dar repartizarea nu o înregistrează ca regularizare a unui avans. Regularizează unul dintre avansurile deschise ale partenerului?',
      options: [
        { value: 'adv-1', label: 'Avansul de 300.00 lei, în contul 419, din 2026-02-25' },
        { value: 'none', label: 'Nu, este o reducere de preț' },
      ],
    });
    expect(tie([], loadedWith([answerTo(question.params, 'none')]), undefined, discount)).toEqual({
      ties: [],
      issues: [],
    });
    expect(
      tie([], loadedWith([answerTo(question.params, 'adv-1')]), undefined, discount).issues.map(
        (issue) => [issue.code, issue.message],
      ),
    ).toEqual([
      [
        'ADVANCE_DEDUCTION',
        'Potrivit răspunsului, reducerea „Reducere pentru plata în avans” regularizează un avans: repartizați suma de 50.00 lei cu minus în contul avansului (419) și indicați avansul ales (allocations[].advance).',
      ],
    ]);
  });

  test('a deduction naming an open advance’s invoice, which no part books, says which to book', () => {
    const named = read(
      xml({
        number: 'XF-FIN',
        lines: [service('1000'), { ...service('300', 'Avans încasat XF-AV1'), quantity: '-1' }],
      }),
    );
    expect(
      tie(
        [],
        loadedWith(),
        [{ id: 'adv-1', label: 'Avansul din factura XF-AV1', invoice: 'XF-AV1' }],
        named,
      ).issues.map((issue) => [issue.code, issue.message]),
    ).toEqual([
      [
        'ADVANCE_DEDUCTION',
        'Linia 2 („Avans încasat XF-AV1”) regularizează avansul din factura XF-AV1: repartizați suma de 300.00 lei cu minus în contul avansului (419) și indicați acest avans (allocations[].advance).',
      ],
    ]);
  });

  describe('one line deducting two advances', () => {
    const line = (name: string) =>
      read(
        xml({
          number: 'V-FIN',
          lines: [service('5000'), { ...service('3000', name), quantity: '-1' }],
        }),
      );
    const advances = (first: bigint, second: bigint) => [
      { id: 'adv-1', label: 'Avansul din factura V-A1', minor: first, invoice: 'V-A1' },
      { id: 'adv-2', label: 'Avansul din factura V-A2', minor: second, invoice: 'V-A2' },
    ];
    const split = (first: bigint, second: bigint, open = advances(200000n, 100000n)) => [
      {
        index: 1,
        vat: 'S-21',
        minor: first,
        advance: 'adv-1',
        invoice: 'V-A1',
        open: open[0]!.minor,
      },
      {
        index: 2,
        vat: 'S-21',
        minor: second,
        advance: 'adv-2',
        invoice: 'V-A2',
        open: open[1]!.minor,
      },
    ];
    const deduct = (
      text: InvoiceDocument,
      parts: AdvancePart[],
      open = advances(200000n, 100000n),
      answers: AnswerRecord[] = [],
    ) =>
      tieAdvanceDeductions({
        documentId: 'final',
        body: text,
        deductions: advanceDeductions(text, ['V-A1', 'V-A2']),
        parts,
        open,
        loaded: loadedWith(answers),
        sale: true,
        path: 'allocations',
      });
    const asked = (result: ReturnType<typeof deduct>) =>
      result.issues.map((issue) => {
        const params = questionOf(issue)?.params as
          { question: string; options: { value: string }[] } | undefined;
        return params
          ? [params.question, params.options.map((option) => option.value)]
          : [issue.code, issue.message];
      });

    test('both named, each settled in full: tied by number', () => {
      expect(
        deduct(line('Avans încasat cu facturile V-A1 și V-A2'), split(200000n, 100000n)),
      ).toEqual({
        ties: [
          { deduction: 'line:2', advance: 'adv-1', part: 1, by: 'number' },
          { deduction: 'line:2', advance: 'adv-2', part: 2, by: 'number' },
        ],
        issues: [],
      });
    });

    test('a part the line does not name is a question of its own, which ties the set', () => {
      // The line names V-A1, whose part settles it in full; the 1,000 part is asked.
      const one = line('Avans încasat cu factura V-A1');
      const first = deduct(one, split(200000n, 100000n));
      expect(first.ties).toEqual([]);
      expect(asked(first)).toEqual([
        [
          'Factura V-FIN: linia 2 („Avans încasat cu factura V-A1”), de 3000.00 lei, regularizează mai multe avansuri, dar documentul nu arată ce avans regularizează partea de 1000.00 lei din repartizare. Ce avans regularizează această parte?',
          ['adv-2', 'none'],
        ],
      ]);
      const question = questionOf(first.issues[0]!)!;
      expect(
        deduct(one, split(200000n, 100000n), undefined, [answerTo(question.params, 'adv-2')]),
      ).toMatchObject({
        ties: [
          { advance: 'adv-1', part: 1, by: 'number' },
          { advance: 'adv-2', part: 2, by: 'answer', answer: { answerId: '1' } },
        ],
        issues: [],
      });
    });

    test('a line that names neither asks for each part, offering the advances that cover it', () => {
      const unnamed = line('Avans încasat');
      const first = deduct(unnamed, split(200000n, 100000n));
      expect(asked(first)).toEqual([
        [
          'Factura V-FIN: linia 2 („Avans încasat”), de 3000.00 lei, regularizează mai multe avansuri, dar documentul nu arată ce avans regularizează partea de 2000.00 lei din repartizare. Ce avans regularizează această parte?',
          ['adv-1', 'none'],
        ],
        [
          'Factura V-FIN: linia 2 („Avans încasat”), de 3000.00 lei, regularizează mai multe avansuri, dar documentul nu arată ce avans regularizează partea de 1000.00 lei din repartizare. Ce avans regularizează această parte?',
          ['adv-1', 'adv-2', 'none'],
        ],
      ]);
      const [big, small] = first.issues.map((issue) => questionOf(issue)!.params);
      expect(
        deduct(unnamed, split(200000n, 100000n), undefined, [
          answerTo(big, 'adv-1', '1'),
          answerTo(small, 'adv-2', '2'),
        ]),
      ).toMatchObject({
        ties: [
          { advance: 'adv-1', by: 'answer' },
          { advance: 'adv-2', by: 'answer' },
        ],
        issues: [],
      });
      // An answer naming another advance than the part's is the input's to follow.
      expect(
        asked(
          deduct(unnamed, split(200000n, 100000n), undefined, [
            answerTo(big, 'adv-1', '1'),
            answerTo(small, 'adv-1', '2'),
          ]),
        ),
      ).toEqual([
        [
          'ADVANCE_REFERENCE',
          'Potrivit răspunsului, partea de 1000.00 lei din repartizare regularizează alt avans decât cel indicat pentru ea: indicați avansul ales (allocations[].advance).',
        ],
      ]);
    });

    test('both named, an advance not settled in full: the part is asked, not guessed', () => {
      // V-A1 and V-A2 each hold 2,000; the line splits 1,000 and 2,000. V-A2's part settles it in
      // full, so the 1,000 can only be V-A1's: the question offers it alone.
      const both = line('Avans încasat cu facturile V-A1 și V-A2');
      const open = advances(200000n, 200000n);
      const first = deduct(both, split(100000n, 200000n, open), open);
      expect(first.ties).toEqual([]);
      expect(asked(first)).toEqual([
        [
          'Factura V-FIN: linia 2 („Avans încasat cu facturile V-A1 și V-A2”), de 3000.00 lei, regularizează mai multe avansuri, dar documentul nu arată ce avans regularizează partea de 1000.00 lei din repartizare. Ce avans regularizează această parte?',
          ['adv-1', 'none'],
        ],
      ]);
      const question = questionOf(first.issues[0]!)!;
      expect(
        deduct(both, split(100000n, 200000n, open), open, [answerTo(question.params, 'adv-1')]),
      ).toMatchObject({
        ties: [
          { advance: 'adv-1', by: 'answer' },
          { advance: 'adv-2', by: 'number' },
        ],
        issues: [],
      });
    });

    test('parts of equal amounts are told apart by their place in the allocation', () => {
      const unnamed = read(
        xml({
          number: 'V-FIN',
          lines: [service('5000'), { ...service('2000', 'Avans încasat'), quantity: '-1' }],
        }),
      );
      const open = advances(100000n, 100000n);
      const parts = split(100000n, 100000n, open);
      const result = tieAdvanceDeductions({
        documentId: 'final',
        body: unnamed,
        deductions: advanceDeductions(unnamed, []),
        parts,
        open,
        loaded: loadedWith(),
        sale: true,
        path: 'allocations',
      });
      expect(asked(result).map(([question]) => question)).toEqual([
        'Factura V-FIN: linia 2 („Avans încasat”), de 2000.00 lei, regularizează mai multe avansuri, dar documentul nu arată ce avans regularizează partea a 2-a din repartizare, de 1000.00 lei. Ce avans regularizează această parte?',
        'Factura V-FIN: linia 2 („Avans încasat”), de 2000.00 lei, regularizează mai multe avansuri, dar documentul nu arată ce avans regularizează partea a 3-a din repartizare, de 1000.00 lei. Ce avans regularizează această parte?',
      ]);
    });

    test('a line naming every advance is not tied by number while two sets match it', () => {
      // V-A1 holds 3,000 lei, V-A2 2,000 and V-A3 1,000; 3,000 is V-A1, or V-A2 with V-A3.
      const all = line('Avans încasat cu facturile V-A1, V-A2 și V-A3');
      const result = tieAdvanceDeductions({
        documentId: 'final',
        body: all,
        deductions: advanceDeductions(all, ['V-A1', 'V-A2', 'V-A3']),
        parts: [
          {
            index: 1,
            vat: 'S-21',
            minor: 300000n,
            advance: 'adv-1',
            invoice: 'V-A1',
            open: 300000n,
          },
          {
            index: 2,
            vat: 'S-21',
            minor: 200000n,
            advance: 'adv-2',
            invoice: 'V-A2',
            open: 200000n,
          },
          {
            index: 3,
            vat: 'S-21',
            minor: 100000n,
            advance: 'adv-3',
            invoice: 'V-A3',
            open: 100000n,
          },
        ],
        open: [
          { id: 'adv-1', label: 'Avansul din factura V-A1', minor: 300000n, invoice: 'V-A1' },
          { id: 'adv-2', label: 'Avansul din factura V-A2', minor: 200000n, invoice: 'V-A2' },
          { id: 'adv-3', label: 'Avansul din factura V-A3', minor: 100000n, invoice: 'V-A3' },
        ],
        loaded: loadedWith(),
        sale: true,
        path: 'allocations',
      });
      expect(result.ties).toEqual([]);
      expect(result.issues[0]!.code).toBe('ADVANCE_UNIDENTIFIED');
    });
  });

  test('a line naming two advances for the amount of either is not tied by number', () => {
    const text = read(
      xml({
        number: 'V-FIN',
        lines: [
          service('5000'),
          { ...service('1000', 'Avans încasat cu facturile V-A1 și V-A2'), quantity: '-1' },
          { ...service('1000', 'Avans'), quantity: '-1' },
        ],
      }),
    );
    const result = tieAdvanceDeductions({
      documentId: 'final',
      body: text,
      deductions: advanceDeductions(text, ['V-A1', 'V-A2']),
      parts: [
        { index: 1, vat: 'S-21', minor: 100000n, advance: 'adv-1', invoice: 'V-A1', open: 100000n },
        { index: 2, vat: 'S-21', minor: 100000n, advance: 'adv-2', invoice: 'V-A2', open: 100000n },
      ],
      open: [
        { id: 'adv-1', label: 'Avansul din factura V-A1', minor: 100000n },
        { id: 'adv-2', label: 'Avansul din factura V-A2', minor: 100000n },
      ],
      loaded: loadedWith(),
      sale: true,
      path: 'allocations',
    });
    expect(result.ties).toEqual([]);
    expect(result.issues.map((issue) => issue.code)).toEqual([
      'ADVANCE_UNIDENTIFIED',
      'ADVANCE_UNIDENTIFIED',
    ]);
  });

  test('the question never offers an advance this invoice already settles in full', () => {
    const text = read(
      xml({
        number: 'V-FIN6',
        lines: [
          service('10000'),
          { ...service('1000', 'Avans'), quantity: '-1' },
          { ...service('1000', 'Avans V-A2'), quantity: '-1' },
        ],
      }),
    );
    const result = tieAdvanceDeductions({
      documentId: 'final',
      body: text,
      deductions: advanceDeductions(text, ['V-A1', 'V-A2']),
      parts: [
        { index: 1, vat: 'S-21', minor: 100000n, advance: 'adv-2', invoice: 'V-A2', open: 100000n },
        { index: 2, vat: 'S-21', minor: 100000n, advance: 'adv-1', invoice: 'V-A1', open: 100000n },
      ],
      open: [
        { id: 'adv-1', label: 'Avansul din factura V-A1', minor: 100000n },
        { id: 'adv-2', label: 'Avansul din factura V-A2', minor: 100000n },
      ],
      loaded: loadedWith(),
      sale: true,
      path: 'allocations',
    });
    expect(result.ties).toMatchObject([{ deduction: 'line:3', advance: 'adv-2', by: 'number' }]);
    expect(
      (questionOf(result.issues[0]!)!.params as { options: { value: string }[] }).options.map(
        (option) => option.value,
      ),
    ).toEqual(['adv-1', 'none']);
  });

  test('an answer carries between the question about the advance and the one about a discount', () => {
    const discount = read(
      xml({
        number: 'XF-FIN',
        lines: [service('1000')],
        adjustments: [
          { charge: false, reason: 'Reducere pentru plata în avans', amount: '50', vat },
        ],
      } as Partial<InvoiceDraft>),
    );
    const open = [{ id: 'adv-1', label: 'Avansul din factura XF-AV1', minor: 30000n }];
    // Asked while no part booked it, answered with the advance: a part booking it is tied so.
    const whether = questionOf(tie([], loadedWith(), open, discount).issues[0]!)!;
    expect(
      tie(
        [{ index: 1, vat: 'S-21', minor: 5000n, advance: 'adv-1', invoice: 'XF-AV1' }],
        loadedWith([answerTo(whether.params, 'adv-1')]),
        open,
        discount,
      ),
    ).toMatchObject({ ties: [{ advance: 'adv-1', by: 'answer' }], issues: [] });
    // Asked which advance a part settles, answered none: without the part it is a discount.
    const which = questionOf(tie([part], loadedWith(), open).issues[0]!)!;
    expect(tie([], loadedWith([answerTo(which.params, 'none')]), open)).toEqual({
      ties: [],
      issues: [],
    });
  });

  test('the question leaves out the advance the input names, so its answer outlives a revision', () => {
    const open = [
      {
        id: 'adv-1',
        label: 'Avansul din factura XF-AV1, de 300.00 lei, în contul 419, din 2026-02-25',
      },
      {
        id: 'adv-2',
        label: 'Avansul din factura XF-AV2, de 300.00 lei, în contul 419, din 2026-02-26',
      },
    ];
    const first = tie([part], loadedWith(), open);
    const question = questionOf(first.issues[0]!)!;
    expect((question.params as { question: string }).question).not.toContain('XF-AV1');
    // The answer names the other advance; the input, revised to name it, is tied by the answer.
    const answers = loadedWith([answerTo(question.params, 'adv-2')]);
    expect(tie([part], answers, open).issues.map((issue) => issue.code)).toEqual([
      'ADVANCE_REFERENCE',
    ]);
    expect(tie([{ ...part, advance: 'adv-2', invoice: 'XF-AV2' }], answers, open)).toMatchObject({
      ties: [{ advance: 'adv-2', by: 'answer' }],
      issues: [],
    });
  });

  test('the document’s only reference ties a deduction only when the invoice books one advance', () => {
    const referenced = read(
      xml({
        number: 'XF-FIN',
        precedingInvoices: [{ number: 'XF-AV1', issueDate: '2026-02-25' }],
        lines: [
          service('1000'),
          { ...service('300', 'Avans încasat'), quantity: '-1' },
          { ...service('200', 'Avans'), quantity: '-1' },
        ],
      }),
    );
    const two = [
      part,
      { index: 2, vat: 'S-21', minor: 20000n, advance: 'adv-2', invoice: 'XF-AV2' },
    ];
    const open = [
      { id: 'adv-1', label: 'Avansul din factura XF-AV1' },
      { id: 'adv-2', label: 'Avansul din factura XF-AV2' },
    ];
    const both = tie(two, loadedWith(), open, referenced);
    expect(both.ties).toEqual([]);
    expect(both.issues.map((issue) => issue.code)).toEqual([
      'ADVANCE_UNIDENTIFIED',
      'ADVANCE_UNIDENTIFIED',
    ]);
    const alone = read(
      xml({
        number: 'XF-FIN',
        precedingInvoices: [{ number: 'XF-AV1', issueDate: '2026-02-25' }],
        lines: [service('1000'), { ...service('300', 'Avans încasat'), quantity: '-1' }],
      }),
    );
    expect(tie([part], loadedWith(), open, alone)).toMatchObject({
      ties: [{ advance: 'adv-1', by: 'reference' }],
      issues: [],
    });
  });

  test('a deduction that names its advance is tied first, whatever the order of the parts', () => {
    const lines = read(
      xml({
        number: 'XF-FIN',
        lines: [
          service('1000'),
          { ...service('300', 'Avans încasat'), quantity: '-1' },
          { ...service('300', 'Avans XF-AV2'), quantity: '-1' },
        ],
      }),
    );
    const { ties, issues } = tie(
      [{ ...part, index: 2, advance: 'adv-2', invoice: 'XF-AV2' }, part],
      loadedWith(),
      undefined,
      lines,
    );
    expect(ties).toMatchObject([{ deduction: 'line:3', advance: 'adv-2', by: 'number' }]);
    expect(issues.map((issue) => issue.code)).toEqual(['ADVANCE_UNIDENTIFIED']);
  });

  test('a percentage is not an advance invoice’s number', () => {
    const percent = read(
      xml({
        number: 'XF-FIN',
        lines: [service('1000'), { ...service('300', 'Avans 15%'), quantity: '-1' }],
      }),
    );
    const asked = tieAdvanceDeductions({
      documentId: 'final',
      body: percent,
      deductions: advanceDeductions(percent, ['15']),
      parts: [{ ...part, invoice: '15' }],
      open: [{ id: 'adv-1', label: 'Avansul din factura 15, de 300.00 lei, în contul 419' }],
      loaded: loadedWith(),
      sale: true,
      path: 'allocations',
    });
    expect(asked.ties).toEqual([]);
    expect(asked.issues.map((issue) => issue.code)).toEqual(['ADVANCE_UNIDENTIFIED']);
  });

  describe('around the questions', () => {
    const final = (lines: { net: string; name: string }[], adjustments?: unknown[]) =>
      read(
        xml({
          number: 'V-FIN',
          lines: [
            service('10000'),
            ...lines.map(({ net, name }) => ({ ...service(net, name), quantity: '-1' })),
          ],
          ...(adjustments ? { adjustments } : {}),
        } as Partial<InvoiceDraft>),
      );
    const run = (
      text: InvoiceDocument,
      parts: AdvancePart[],
      open: Parameters<typeof tieAdvanceDeductions>[0]['open'],
      answers: AnswerRecord[] = [],
    ) =>
      tieAdvanceDeductions({
        documentId: 'final',
        body: text,
        deductions: advanceDeductions(
          text,
          parts.flatMap((item) => (item.invoice ? [item.invoice] : [])),
        ),
        parts,
        open,
        loaded: loadedWith(answers),
        sale: true,
        path: 'allocations',
      });
    const many = (count: number, minor: bigint) =>
      Array.from({ length: count }, (_, at) => ({
        id: `adv-${at + 1}`,
        label: `Avansul adv-${at + 1}`,
        minor,
      }));

    test('a set counts what another deduction of the invoice settles on its advance', () => {
      // V-A1 holds 3,000: line 2 settles 1,000 of it, so the set's 2,000 settles the rest.
      const text = final([
        { net: '1000', name: 'Avans V-A1' },
        { net: '3000', name: 'Avans încasat cu facturile V-A1 și V-A2' },
      ]);
      const result = run(
        text,
        [
          {
            index: 1,
            vat: 'S-21',
            minor: 100000n,
            advance: 'adv-1',
            invoice: 'V-A1',
            open: 300000n,
          },
          {
            index: 2,
            vat: 'S-21',
            minor: 200000n,
            advance: 'adv-1',
            invoice: 'V-A1',
            open: 300000n,
          },
          {
            index: 3,
            vat: 'S-21',
            minor: 100000n,
            advance: 'adv-2',
            invoice: 'V-A2',
            open: 100000n,
          },
        ],
        [
          { id: 'adv-1', label: 'Avansul din factura V-A1', minor: 300000n },
          { id: 'adv-2', label: 'Avansul din factura V-A2', minor: 100000n },
        ],
      );
      expect(result).toMatchObject({
        ties: [
          { deduction: 'line:2', part: 1, by: 'number' },
          { deduction: 'line:3', part: 2, by: 'number' },
          { deduction: 'line:3', part: 3, by: 'number' },
        ],
        issues: [],
      });
    });

    test('a part answered none, or past 19 a part confirmed', () => {
      const text = final([{ net: '2000', name: 'Avans încasat' }]);
      const parts = [
        { index: 1, vat: 'S-21', minor: 100000n, advance: 'adv-1', open: 100000n },
        { index: 2, vat: 'S-21', minor: 100000n, advance: 'adv-2', open: 100000n },
      ];
      const two = many(2, 100000n);
      const [first, second] = run(text, parts, two).issues.map(
        (issue) => questionOf(issue)!.params,
      );
      expect(
        run(text, parts, two, [
          answerTo(first, 'adv-1', '1'),
          answerTo(second, 'none', '2'),
        ]).issues.map((issue) => [issue.code, issue.message]),
      ).toEqual([
        [
          'ADVANCE_DEDUCTION',
          'Potrivit răspunsului, partea a 3-a din repartizare, de 1000.00 lei, nu regularizează niciun avans deschis: suma ei nu se repartizează în contul avansului.',
        ],
      ]);
      // 21 advances hold exactly 1,000 lei each: whether each part's advance is the one.
      const crowd = many(21, 100000n);
      const asked = run(text, parts, crowd).issues.map(
        (issue) => questionOf(issue)!.params as { question: string; options: unknown[] },
      );
      expect(asked[0]).toEqual({
        question:
          'Factura V-FIN: linia 2 („Avans încasat”), de 2000.00 lei, regularizează mai multe avansuri, dar documentul nu arată ce avans regularizează partea a 2-a din repartizare, de 1000.00 lei, iar avansurile deschise ale partenerului care o pot acoperi sunt prea multe pentru a fi oferite ca variante de răspuns. Această parte regularizează avansul adv-1?',
        options: [
          { value: 'adv-1', label: 'Da' },
          { value: 'other', label: 'Nu, regularizează alt avans' },
        ],
      });
      expect(
        run(text, parts, crowd, [
          answerTo(asked[0], 'adv-1', '1'),
          answerTo(asked[1], 'adv-2', '2'),
        ]),
      ).toMatchObject({
        ties: [
          { advance: 'adv-1', by: 'answer' },
          { advance: 'adv-2', by: 'answer' },
        ],
        issues: [],
      });
      expect(
        run(text, parts, crowd, [
          answerTo(asked[0], 'adv-1', '1'),
          answerTo(asked[1], 'other', '2'),
        ]).issues.map((issue) => issue.message),
      ).toEqual([
        'Potrivit răspunsului, partea a 3-a din repartizare, de 1000.00 lei, nu regularizează avansul indicat pentru ea: indicați avansul pe care îl regularizează (allocations[].advance).',
      ]);
    });

    test('a part no open advance covers is refused, saying so', () => {
      const text = final([{ net: '3000', name: 'Avans încasat' }]);
      const result = run(
        text,
        [
          { index: 1, vat: 'S-21', minor: 200000n, advance: 'adv-1', open: 150000n },
          { index: 2, vat: 'S-21', minor: 100000n, advance: 'adv-1', open: 150000n },
        ],
        [{ id: 'adv-1', label: 'Avansul adv-1', minor: 150000n }],
      );
      expect(result.issues.map((issue) => issue.message)[0]).toBe(
        'Linia 2 („Avans încasat”) regularizează mai multe avansuri, dar documentul nu arată ce avans regularizează partea de 2000.00 lei din repartizare, iar singurul avans deschis al partenerului în contul 419 nu acoperă 2000.00 lei.',
      );
    });

    test('past 19, a deduction no part books is asked yes or no; yes asks for the part', () => {
      const text = final([{ net: '1000', name: 'Avans încasat' }]);
      const crowd = many(21, 100000n);
      const [whether] = run(text, [], crowd).issues.map(
        (issue) => questionOf(issue)!.params as { question: string; options: unknown[] },
      );
      expect(whether!.options).toEqual([
        { value: 'advance', label: 'Da, regularizează un avans' },
        { value: 'none', label: 'Nu, este o reducere de preț' },
      ]);
      const yes = [answerTo(whether, 'advance')];
      expect(run(text, [], crowd, yes).issues.map((issue) => [issue.code, issue.message])).toEqual([
        [
          'ADVANCE_DEDUCTION',
          'Potrivit răspunsului, linia 2 („Avans încasat”) regularizează un avans: repartizați suma de 1000.00 lei cu minus în contul avansului (419) și indicați avansul pe care îl regularizează (allocations[].advance).',
        ],
      ]);
      // With the part booked, «yes» names no advance: which one is asked.
      const booked = run(
        text,
        [{ index: 1, vat: 'S-21', minor: 100000n, advance: 'adv-1', open: 100000n }],
        crowd,
        yes,
      );
      expect(booked.issues.map((issue) => issue.code)).toEqual(['ADVANCE_UNIDENTIFIED']);
      expect(questionOf(booked.issues[0]!)).not.toBeNull();
    });

    // V-A1 holds 1,000 lei and line 2 settles it in full: what else speaks of an advance is asked,
    // and a «yes» has no advance left to settle.
    const settledV1 = [
      { index: 1, vat: 'S-21', minor: 100000n, advance: 'adv-1', invoice: 'V-A1', open: 100000n },
    ];
    const heldV1 = [
      { id: 'adv-1', label: 'Avansul din factura V-A1', minor: 100000n, invoice: 'V-A1' },
    ];

    test('with every open advance settled by the invoice, a deduction speaking of one is asked', () => {
      const text = final(
        [{ net: '1000', name: 'Avans V-A1' }],
        [{ charge: false, reason: 'Reducere pentru plata în avans', amount: '50', vat }],
      );
      const first = run(text, settledV1, heldV1);
      expect(first.ties).toMatchObject([{ advance: 'adv-1', by: 'number' }]);
      const whether = questionOf(first.issues[0]!)!.params as { options: unknown[] };
      expect(whether.options).toEqual([
        { value: 'advance', label: 'Da, regularizează un avans' },
        { value: 'none', label: 'Nu, este o reducere de preț' },
      ]);
      expect(run(text, settledV1, heldV1, [answerTo(whether, 'none')]).issues).toEqual([]);
      expect(
        run(text, settledV1, heldV1, [answerTo(whether, 'advance')]).issues.map((issue) => [
          issue.code,
          issue.message,
        ]),
      ).toEqual([
        [
          'ADVANCE_DEDUCTION',
          'Potrivit răspunsului, reducerea „Reducere pentru plata în avans” regularizează un avans, dar această factură regularizează deja integral singurul avans deschis al partenerului în contul 419: înregistrați mai întâi factura de avans.',
        ],
      ]);
      const two = [
        ...heldV1,
        { id: 'adv-2', label: 'Avansul din factura V-A2', minor: 20000n, invoice: 'V-A2' },
      ];
      const both = [
        ...settledV1,
        { index: 2, vat: 'S-21', minor: 20000n, advance: 'adv-2', invoice: 'V-A2', open: 20000n },
      ];
      const lines = final(
        [
          { net: '1000', name: 'Avans V-A1' },
          { net: '200', name: 'Avans V-A2' },
        ],
        [{ charge: false, reason: 'Reducere pentru plata în avans', amount: '50', vat }],
      );
      expect(
        run(lines, both, two, [answerTo(whether, 'advance')]).issues.map((issue) => issue.message),
      ).toEqual([
        'Potrivit răspunsului, reducerea „Reducere pentru plata în avans” regularizează un avans, dar această factură regularizează deja integral toate avansurile deschise ale partenerului în contul 419: înregistrați mai întâi factura de avans.',
      ]);
    });

    test('a line naming an advance the invoice already settles in full says so', () => {
      const text = final([
        { net: '1000', name: 'Avans V-A1' },
        { net: '500', name: 'Rest avans V-A1' },
      ]);
      expect(
        run(text, settledV1, heldV1).issues.map((issue) => [issue.code, issue.message]),
      ).toEqual([
        [
          'ADVANCE_DEDUCTION',
          'Linia 3 („Rest avans V-A1”), de 500.00 lei, regularizează avansul din factura V-A1, dar această factură regularizează deja integral avansul, de 1000.00 lei.',
        ],
      ]);
    });
  });

  test('past 19 open advances: those that cover it, then those that hold it, then the input’s', () => {
    const many = (count: number, minor: bigint, prefix = 'small') =>
      Array.from({ length: count }, (_, at) => ({
        id: `${prefix}-${at + 1}`,
        label: `Avansul ${prefix}-${at + 1}`,
        minor,
      }));
    const current = {
      id: 'adv-1',
      label: 'Avansul din factura XF-AV1, de 500.00 lei, în contul 419',
      minor: 50000n,
    };
    const asked = (
      open: Parameters<typeof tieAdvanceDeductions>[0]['open'],
      loaded = loadedWith(),
    ) =>
      tie([part], loaded, open).issues.map((issue) => {
        const params = questionOf(issue)?.params as
          { question: string; options: { value: string; label: string }[] } | undefined;
        return params ? params : { code: issue.code, message: issue.message };
      });
    const values = (open: Parameters<typeof tieAdvanceDeductions>[0]['open']) =>
      (asked(open)[0] as { options: { value: string }[] }).options.map((option) => option.value);
    // Up to 19, every one; past that, those holding at least the 300.00 lei deducted.
    expect(values(many(19, 100n))).toHaveLength(20);
    expect(values([...many(18, 100n), ...many(3, 30000n, 'large')])).toEqual([
      'large-1',
      'large-2',
      'large-3',
      'none',
    ]);
    // Past 19 that cover it, those holding exactly it, beside the input's advance.
    expect(values([current, ...many(22, 50000n, 'large'), ...many(3, 30000n, 'exact')])).toEqual([
      'adv-1',
      'exact-1',
      'exact-2',
      'exact-3',
      'none',
    ]);
    // Past 19 that hold exactly it: whether the input's advance is the one.
    const crowd = [current, ...many(20, 30000n, 'exact')];
    const [confirm] = asked(crowd) as { question: string; options: unknown[] }[];
    expect(confirm).toEqual({
      question:
        'Factura XF-FIN: linia 2 („Avans încasat”), de 300.00 lei, regularizează un avans, dar nu menționează factura de avans, iar avansurile deschise ale partenerului care o pot acoperi sunt prea multe pentru a fi oferite ca variante de răspuns. Regularizează avansul din factura XF-AV1, de 500.00 lei, în contul 419?',
      options: [
        { value: 'adv-1', label: 'Da' },
        { value: 'other', label: 'Nu, regularizează alt avans' },
      ],
    });
    expect(tie([part], loadedWith([answerTo(confirm, 'adv-1')]), crowd)).toMatchObject({
      ties: [{ advance: 'adv-1', by: 'answer' }],
      issues: [],
    });
    expect(asked(crowd, loadedWith([answerTo(confirm, 'other')]))).toEqual([
      {
        code: 'ADVANCE_REFERENCE',
        message:
          'Potrivit răspunsului, linia 2 („Avans încasat”) nu regularizează avansul indicat în repartizare: indicați avansul pe care îl regularizează (allocations[].advance).',
      },
    ]);
    // Past 19 and none covering it: says so.
    expect(asked(many(20, 100n))).toEqual([
      {
        code: 'ADVANCE_UNIDENTIFIED',
        message:
          'Linia 2 („Avans încasat”) regularizează un avans, dar nu menționează factura de avans, iar niciunul dintre cele 20 de avansuri deschise ale partenerului în contul 419 nu acoperă 300.00 lei.',
      },
    ]);
  });
});
