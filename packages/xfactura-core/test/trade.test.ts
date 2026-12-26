import { describe, expect, test } from 'bun:test';
import type { Effect, Evaluation, ProfileFact } from '../src/kernel';
import { dutyLines } from '../src/ro/trade/duties';
import { crossBorderInput, crossBorderRecognition } from '../src/ro/treatments/cross-border';
import { RuleContext } from '../src/rules';
import { roRegister } from '../src/ro/register';
import { d406VatTaxCode } from '../src/ro/saft/tax-codes';
import { obligationDue } from '../src/ro/obligations';
import {
  agent,
  customsProblems,
  determineIntrastat,
  etransportObligation,
  euAcquisitionInput,
  euAcquisitionRecognition,
  euSupplyInput,
  euSupplyRecognition,
  exportInput,
  exportRecognition,
  importInput,
  importRecognition,
  intrastatWatches,
  statementDeadline,
  transportPresumption,
  etransportClauses,
  etransportUit,
  goodsProof,
  type ETransportRule,
  type CustomsDeclaration,
} from '../src/ro/trade';
import { clause } from '../src/ro/sources';
import {
  goodsInvoice,
  presumedTransport,
  TRADE_IDS,
  tradeLoaded,
  withDeclaration,
  withVies,
} from '../src/ro/trade/world';
import type { DeterminationContext } from '../src/ro/determinations/determine';
import type { LocalDate } from '../src/time';

// Amounts by hand. An EU supply of 10.000,00 EUR; an acquisition of 2.000,00 EUR at 5,0800 lei
// (BNR, the issue date) and 5,0900 lei (the tax point): goods 10.160,00 lei, VAT base 10.180,00,
// VAT 21% = 2.137,80 lei; an import of 1.000,00 USD at 4,5000 lei = 4.500,00 lei, duty 120,00, VAT
// 21% of (4.550,00 customs value + 120,00) = 980,70 lei.

const rules = () => new RuleContext(roRegister(), 'preview');
const lines = (effect: Effect | null) =>
  effect?.lines.map((line) => `${line.side} ${line.account} ${line.bani}`);
const taxes = (effect: Effect | null) =>
  effect?.taxEntries.map(
    (entry) =>
      `${entry.direction} ${entry.code} ${entry.baseBani} ${entry.taxBani} ${entry.deductibleBani} ${entry.taxPoint} ${entry.taxPeriod}`,
  );
const codes = (evaluation: Evaluation) =>
  evaluation.issues.map((issue) => `${issue.severity} ${issue.code}`);

const partner = { name: 'Partner GmbH', taxId: 'DE123456788', country: 'DE' };

describe('the proof of an intra-community supply', () => {
  const rule = {
    presumption: 'safe_harbour' as const,
    documents: 2,
    buyerStatementDay: 10,
    buyerStatementDays: 150,
  };
  test('two independent, non-contradictory documents presume the transport (art. 45a)', () => {
    const verdict = transportPresumption(
      presumedTransport('DE', '2026-10-08'),
      'DE',
      '2026-10-08' as LocalDate,
      rule,
    );
    expect(verdict).toEqual({
      presumed: true,
      reasons: [],
      counted: [TRADE_IDS.cmr, TRADE_IDS.carrier],
    });
  });
  test('one document, a dependent issuer, a contradiction or a late statement do not', () => {
    const one = presumedTransport('DE', '2026-10-08');
    one.documents.pop();
    expect(transportPresumption(one, 'DE', '2026-10-08' as LocalDate, rule).presumed).toBe(false);
    const own = presumedTransport('DE', '2026-10-08');
    own.documents[1]!.independent = false;
    expect(transportPresumption(own, 'DE', '2026-10-08' as LocalDate, rule).reasons.length).toBe(2);
    const contradicting = presumedTransport('DE', '2026-10-08');
    contradicting.documents[1]!.destination = 'AT';
    expect(
      transportPresumption(contradicting, 'DE', '2026-10-08' as LocalDate, rule).reasons[0],
    ).toContain('se contrazic');
    // Two insurance documents: none of the transport itself (lit. (a)).
    const noTransport = presumedTransport('DE', '2026-10-08');
    noTransport.documents[0]!.kind = 'bank_payment' as never;
    expect(transportPresumption(noTransport, 'DE', '2026-10-08' as LocalDate, rule).presumed).toBe(
      false,
    );
    const buyer = { ...presumedTransport('DE', '2026-10-08'), by: 'buyer' as const };
    expect(transportPresumption(buyer, 'DE', '2026-10-08' as LocalDate, rule).reasons[0]).toContain(
      'declarația lui scrisă',
    );
    expect(statementDeadline('2026-10-08' as LocalDate, 10)).toBe('2026-11-10' as LocalDate);
    // Received after the 10th, within 150 days of the supply: presumed (OMFP nr. 103/2016 art. 10
    // alin. (9)); after them, not.
    const received = (receivedOn: string) =>
      transportPresumption(
        {
          ...buyer,
          buyerStatement: { evidenceId: TRADE_IDS.cmr, receivedOn, destination: 'DE' },
        },
        'DE',
        '2026-10-08' as LocalDate,
        rule,
      );
    expect(received('2026-11-11').presumed).toBe(true);
    expect(received('2027-03-07').presumed).toBe(true);
    expect(received('2027-03-08').reasons[0]).toContain('după 2027-03-07');
  });
});

describe('goods.euSupply', () => {
  const supply = (issueDate: string, deliveryDate = '2026-10-08') =>
    goodsInvoice({
      direction: 'sale',
      number: 'IC-1',
      issueDate,
      deliveryDate,
      currency: 'RON',
      category: 'K',
      reason: 'VATEX-EU-IC',
      partner,
      lines: ['10000.00'],
    });
  const input = (extra: Record<string, unknown> = {}) =>
    euSupplyInput.parse({
      documentId: TRADE_IDS.invoice,
      account: '707',
      arrangement: 'standard',
      viesDocumentId: TRADE_IDS.vies,
      transport: presumedTransport('DE', '2026-10-08'),
      ...extra,
    });

  test('exempt at the invoice, with the buyer checked in VIES and the transport presumed', () => {
    const loaded = withVies(tradeLoaded(supply('2026-10-09'), 'sale'), 'DE123456788', '2026-10-08');
    const evaluation = euSupplyRecognition.evaluate(input(), loaded, rules());
    expect(codes(evaluation)).toEqual(['info TRANSPORT_PRESUMED', 'info D390_REQUIRED']);
    expect(lines(evaluation.effect)).toEqual(['D 4111 1000000', 'C 707 1000000']);
    expect(taxes(evaluation.effect)).toEqual(['output EX-IC 1000000 0 0 2026-10-09 2026-10']);
    expect(evaluation.effect!.taxEntries[0]!.attributes).toMatchObject({
      supplied: '2026-10-08',
      vies: '2026-10-08',
      proof: 'presumed',
      proofDue: '2027-03-07',
    });
  });

  test('an invoice after the 15th of the next month: chargeable on the 15th (art. 283)', () => {
    const loaded = withVies(tradeLoaded(supply('2026-11-20'), 'sale'), 'DE123456788', '2026-10-08');
    const evaluation = euSupplyRecognition.evaluate(input(), loaded, rules());
    expect(codes(evaluation)).toContain('ack INVOICE_LATE');
    expect(taxes(evaluation.effect)).toEqual(['output EX-IC 1000000 0 0 2026-11-15 2026-11']);
  });

  test('in a currency: the base at the rate of the tax point, not of the dispatch', () => {
    // 1.000,00 EUR left on 30 September (5,0000), invoiced on 14 October (5,1000).
    const euro = {
      ...goodsInvoice({
        direction: 'sale',
        number: 'IC-9',
        issueDate: '2026-10-14',
        deliveryDate: '2026-09-30',
        currency: 'EUR',
        category: 'K',
        reason: 'VATEX-EU-IC',
        partner,
        lines: ['1000.00'],
      }),
      vatCurrency: 'RON',
      vatAccountingTotal: '0.00',
    };
    const loaded = withVies(
      tradeLoaded(euro, 'sale', {
        rates: [
          { currency: 'EUR', date: '2026-09-29', rate: '5.0000' },
          { currency: 'EUR', date: '2026-10-13', rate: '5.1000' },
          { currency: 'EUR', date: '2026-10-14', rate: '5.2000' },
        ],
      }),
      'DE123456788',
      '2026-09-30',
    );
    const evaluation = euSupplyRecognition.evaluate(
      euSupplyInput.parse({
        documentId: TRADE_IDS.invoice,
        account: '707',
        arrangement: 'standard',
        viesDocumentId: TRADE_IDS.vies,
        transport: presumedTransport('DE', '2026-09-30'),
      }),
      loaded,
      rules(),
    );
    expect(codes(evaluation)).toEqual(['info TRANSPORT_PRESUMED', 'info D390_REQUIRED']);
    expect(taxes(evaluation.effect)).toEqual(['output EX-IC 510000 0 0 2026-10-14 2026-10']);
    expect(evaluation.effect!.taxEntries[0]!.currency).toMatchObject({
      rate: '5.1000',
      baseMinor: 100_000n,
    });
  });

  test('an invalid code, a late check, a triangle and missing transport', () => {
    const invalid = withVies(
      tradeLoaded(supply('2026-10-09'), 'sale'),
      'DE123456788',
      '2026-10-08',
      false,
    );
    expect(codes(euSupplyRecognition.evaluate(input(), invalid, rules()))).toContain(
      'block VIES_INVALID',
    );
    const late = withVies(tradeLoaded(supply('2026-10-09'), 'sale'), 'DE123456788', '2026-10-12');
    expect(codes(euSupplyRecognition.evaluate(input(), late, rules()))).toContain(
      'block VIES_LATE',
    );
    const after = withVies(tradeLoaded(supply('2026-10-20'), 'sale'), 'DE123456788', '2026-10-12');
    expect(codes(euSupplyRecognition.evaluate(input(), after, rules()))).toContain(
      'ack VIES_AFTER_SUPPLY',
    );
    const ok = withVies(tradeLoaded(supply('2026-10-09'), 'sale'), 'DE123456788', '2026-10-08');
    expect(
      codes(
        euSupplyRecognition.evaluate(
          input({ arrangement: 'triangular_intermediary' }),
          ok,
          rules(),
        ),
      ),
    ).toContain('block TRIANGULATION');
    expect(
      codes(euSupplyRecognition.evaluate(input({ arrangement: 'call_off_stock' }), ok, rules())),
    ).toContain('block CALL_OFF_STOCK');
    const pending = euSupplyRecognition.evaluate(input({ transport: undefined }), ok, rules());
    expect(codes(pending)).toContain('ack TRANSPORT_PENDING');
    expect(pending.effect!.taxEntries[0]!.attributes.proof).toBe('pending');
  });
});

describe('goods.euAcquisition', () => {
  const invoice = (issueDate: string) =>
    goodsInvoice({
      direction: 'purchase',
      number: 'DE-77',
      issueDate,
      deliveryDate: '2026-10-05',
      currency: 'EUR',
      category: 'K',
      reason: 'VATEX-EU-IC',
      partner,
      lines: ['1500.00', '500.00'],
    });
  const rates = [
    { currency: 'EUR', date: '2026-10-06', rate: '5.0700' },
    { currency: 'EUR', date: '2026-10-07', rate: '5.0800' },
    { currency: 'EUR', date: '2026-11-13', rate: '5.0900' },
  ];
  const input = euAcquisitionInput.parse({
    documentId: TRADE_IDS.invoice,
    account: '6028',
    arrangement: 'standard',
    rate: 'standard',
    deduction: 'full',
  });

  test('self-assessed at the invoice: 4426 = 4427, D300 rd. 5 and 20 (AIC-21)', () => {
    const loaded = tradeLoaded(invoice('2026-10-07'), 'purchase', { rates });
    const evaluation = euAcquisitionRecognition.evaluate(input, loaded, rules());
    expect(codes(evaluation)).toEqual([]);
    // 2.000,00 EUR at 5,0700, the rate of the banking day before: 10.140,00 lei in the books (OMFP
    // 1.802/2014 pct. 304 alin. (1)) and as the VAT base (norme art. 290 pct. 35 alin. (1)), × 21%.
    expect(lines(evaluation.effect)).toEqual([
      'D 6028 1014000',
      'C 401 1014000',
      'C 4427 212940',
      'D 4426 212940',
    ]);
    expect(taxes(evaluation.effect)).toEqual([
      'output AIC-21 1014000 212940 0 2026-10-07 2026-10',
      'input AIC-21 1014000 212940 212940 2026-10-07 2026-10',
    ]);
  });

  test('an invoice issued after the 15th of the next month: the 15th, at its BNR rate', () => {
    const loaded = tradeLoaded(invoice('2026-11-20'), 'purchase', {
      rates: [
        ...rates,
        { currency: 'EUR', date: '2026-11-19', rate: '5.1000' },
        { currency: 'EUR', date: '2026-11-20', rate: '5.1100' },
      ],
    });
    const evaluation = euAcquisitionRecognition.evaluate(input, loaded, rules());
    expect(codes(evaluation)).toEqual(['ack INVOICE_LATE']);
    // Goods at 5,1000 (the banking day before the issue date): 10.200,00; VAT base at 5,0900 (15.11): 10.180,00 × 21%.
    expect(lines(evaluation.effect)).toEqual([
      'D 6028 1020000',
      'C 401 1020000',
      'C 4427 213780',
      'D 4426 213780',
    ]);
    expect(taxes(evaluation.effect)![0]).toBe('output AIC-21 1018000 213780 0 2026-11-15 2026-11');
  });

  test('fixed assets are owed on 404, apart from the goods on the same invoice', () => {
    const book = (extra: Record<string, unknown>) =>
      euAcquisitionRecognition.evaluate(
        euAcquisitionInput.parse({ ...input, account: undefined, ...extra }),
        tradeLoaded(invoice('2026-10-07'), 'purchase', { rates }),
        rules(),
      );
    const machine = book({ account: '2131' });
    expect(lines(machine.effect)!.slice(0, 2)).toEqual(['D 2131 1014000', 'C 404 1014000']);
    expect(machine.effect!.openItems.map((item) => [item.ref, item.controlAccount])).toEqual([
      ['counterparty', '404'],
    ]);
    const both = book({
      allocations: [
        { account: '2131', amount: '1500.00' },
        { account: '6028', amount: '500.00' },
      ],
    });
    expect(lines(both.effect)!.slice(0, 4)).toEqual([
      'D 2131 760500',
      'D 6028 253500',
      'C 404 760500',
      'C 401 253500',
    ]);
    expect(both.effect!.lines[3]!.currency!.minor).toBe(50_000n);
  });

  test('a car deducts half (art. 298), and is asked about when it is not named', () => {
    const book = (extra: Record<string, unknown>) =>
      euAcquisitionRecognition.evaluate(
        euAcquisitionInput.parse({ ...input, account: '2133', ...extra }),
        tradeLoaded(invoice('2026-10-07'), 'purchase', { rates }),
        rules(),
      );
    expect(codes(book({}))).toEqual(['ack VEHICLE_UNNAMED']);
    // A forklift, or a car not registered yet, has no number to give: the deduction is confirmed.
    const unnamed = book({}).issues[0]!;
    expect(unnamed.path).toBe('vehicle');
    expect(unnamed.message).toContain('încă neînmatriculat');
    expect(unnamed.message).not.toMatch(/\b(vehicle|deduction)\b/);
    expect(codes(book({ deduction: 'none' }))).toEqual([]);
    expect(codes(book({ vehicle: 'B-123-XFA' }))).toEqual(['block VEHICLE_USE']);
    const half = book({ deduction: 'limited' });
    // 2.129,40 lei of VAT: 1.064,70 deducted, 1.064,70 in the car's cost.
    expect(lines(half.effect)).toEqual([
      'D 2133 1120470',
      'C 404 1014000',
      'C 4427 212940',
      'D 4426 106470',
    ]);
    expect(taxes(half.effect)![1]).toBe('input AIC-21 1014000 212940 106470 2026-10-07 2026-10');
    const answered = tradeLoaded(invoice('2026-10-07'), 'purchase', { rates });
    (answered.answers as Map<string, unknown>).set('a', {
      answerId: 'a',
      questionId: 'q',
      kind: 'vehicle.use',
      subject: { kind: 'vehicle', id: 'B123XFA' },
      value: { use: 'mixed', from: '2026-10-01' },
      answeredAt: '2026-10-08T00:00:00Z',
      evidenceId: 'e',
    });
    const named = (deduction: string) =>
      codes(
        euAcquisitionRecognition.evaluate(
          euAcquisitionInput.parse({ ...input, account: '2133', vehicle: 'B-123-XFA', deduction }),
          answered,
          rules(),
        ),
      );
    expect(named('full')).toEqual(['block VEHICLE_DEDUCTION']);
    expect(named('limited')).toEqual([]);
  });

  test('an intangible bought as a service abroad is owed on 404, an expense on 401', () => {
    const owed = (account: string) => {
      const evaluation = crossBorderRecognition.evaluate(
        crossBorderInput.parse({
          documentId: TRADE_IDS.invoice,
          account,
          supply: 'services_general_rule',
        }),
        tradeLoaded(
          goodsInvoice({
            direction: 'purchase',
            number: 'DE-90',
            issueDate: '2026-10-07',
            currency: 'EUR',
            category: 'O',
            partner,
            lines: ['1000.00'],
          }),
          'purchase',
          { rates },
        ),
        rules(),
      );
      return [
        evaluation.effect?.lines[1]!.account,
        evaluation.effect?.openItems[0]!.controlAccount,
      ];
    };
    expect(owed('208')).toEqual(['404', '404']);
    expect(owed('628')).toEqual(['401', '401']);
  });

  test('goods missing at the reception of an invoice in a currency are refused', () => {
    const evaluation = euAcquisitionRecognition.evaluate(
      euAcquisitionInput.parse({
        ...input,
        account: '371',
        stock: {
          warehouseId: TRADE_IDS.cmr,
          lines: [{ line: '1', itemId: TRADE_IDS.carrier, quantity: '10', received: '8' }],
        },
      }),
      tradeLoaded(invoice('2026-10-07'), 'purchase', { rates }),
      rules(),
    );
    expect(codes(evaluation)).toEqual(['block STOCK_DIFFERENCE_CURRENCY']);
    expect(evaluation.effect).toBeNull();
  });

  test('refused: VAT charged by the supplier, a supplier without a code, a non-payer', () => {
    const charged = invoice('2026-10-07');
    charged.taxes[0]!.tax = '380.00';
    expect(
      codes(
        euAcquisitionRecognition.evaluate(
          input,
          tradeLoaded(charged, 'purchase', { rates }),
          rules(),
        ),
      ),
    ).toContain('block VAT_CHARGED');
    const nocode = goodsInvoice({
      direction: 'purchase',
      number: 'DE-78',
      issueDate: '2026-10-07',
      deliveryDate: '2026-10-05',
      currency: 'EUR',
      category: 'K',
      partner: { ...partner, taxId: 'HRB 1234' },
      lines: ['100.00'],
    });
    expect(
      codes(
        euAcquisitionRecognition.evaluate(
          input,
          tradeLoaded(nocode, 'purchase', { rates }),
          rules(),
        ),
      ),
    ).toContain('block SUPPLIER_VAT_ID');
    const nonPayer = tradeLoaded(invoice('2026-10-07'), 'purchase', {
      rates,
      facts: [{ axis: 'vat.status', value: 'non_vat', effectiveFrom: '2026-01-01' } as ProfileFact],
    });
    expect(codes(euAcquisitionRecognition.evaluate(input, nonPayer, rules()))).toContain(
      'block EU_GOODS_NON_PAYER',
    );
  });
});

describe('goods.import', () => {
  const invoice = goodsInvoice({
    direction: 'purchase',
    number: 'CN-9',
    issueDate: '2026-10-01',
    currency: 'USD',
    category: 'O',
    partner: { name: 'Shenzhen Ltd', taxId: 'CN91440300', country: 'CN' },
    lines: ['1000.00'],
  });
  const declaration = (vatPayment: CustomsDeclaration['vatPayment']) => ({
    procedure: 'import' as const,
    mrn: '26RO1234567890ABCD',
    acceptedOn: '2026-10-06',
    office: 'Biroul vamal Constanța Sud',
    declarant: { name: 'Exemplu Comerț SRL', taxId: '18547290', country: 'RO' as const },
    partner: { name: 'Shenzhen Ltd', country: 'CN', taxId: null },
    invoices: [{ number: 'CN-9', currency: 'USD', amount: '1000.00' }],
    exchangeRate: '4.5500',
    lines: [
      {
        description: 'Componente electronice',
        commodity: '85423190',
        customsValue: '4550.00',
        duty: '120.00',
        otherTaxes: '0.00',
        ancillary: '0.00',
        vatBase: '4670.00',
        vatRate: '21',
        vat: '980.70',
        origin: 'CN',
      },
    ],
    totals: {
      customsValue: '4550.00',
      duty: '120.00',
      otherTaxes: '0.00',
      vatBase: '4670.00',
      vat: '980.70',
    },
    vatPayment,
  });
  const world = (vatPayment: CustomsDeclaration['vatPayment']) =>
    withDeclaration(
      tradeLoaded(invoice, 'purchase', {
        rates: [{ currency: 'USD', date: '2026-09-30', rate: '4.5000' }],
      }),
      declaration(vatPayment),
    );
  const input = (extra: Record<string, unknown> = {}) =>
    importInput.parse({
      documentId: TRADE_IDS.invoice,
      declarationId: TRADE_IDS.declaration,
      account: '6028',
      deduction: 'full',
      authorityId: TRADE_IDS.customs,
      ...extra,
    });

  test('VAT paid at customs: the duty in the cost, 4426 against the customs debt (rd. 24)', () => {
    const evaluation = importRecognition.evaluate(input(), world({ mode: 'paid' }), rules());
    expect(codes(evaluation)).toEqual(['ack IMPORT_DUTY_COST']);
    expect(lines(evaluation.effect)).toEqual([
      'D 6028 462000',
      'C 401 450000',
      'C 446 110070',
      'D 4426 98070',
    ]);
    expect(taxes(evaluation.effect)).toEqual([
      'input IMP-21 467000 98070 98070 2026-10-06 2026-10',
    ]);
  });

  test('VAT deferred with the certificate: collected and deducted in the return (rd. 7, 22)', () => {
    const deferred = { mode: 'deferred' as const, certificate: 'CA-2026-17' };
    expect(codes(importRecognition.evaluate(input(), world(deferred), rules()))).toContain(
      'block DEFERRAL_CERTIFICATE',
    );
    const evaluation = importRecognition.evaluate(
      input({ certificateEvidenceId: TRADE_IDS.certificate }),
      world(deferred),
      rules(),
    );
    expect(lines(evaluation.effect)).toEqual([
      'D 6028 462000',
      'C 401 450000',
      'C 446 12000',
      'C 4427 98070',
      'D 4426 98070',
    ]);
    expect(taxes(evaluation.effect)).toEqual([
      'output IMP-DEF-21 467000 98070 0 2026-10-06 2026-10',
      'input IMP-DEF-21 467000 98070 98070 2026-10-06 2026-10',
    ]);
  });

  test('each good takes the duty of its line of the declaration, or a share by value', () => {
    // Two goods of 1.000,00 USD each at 4,5000; the duty of 900,00 lei is the second's.
    const two = goodsInvoice({
      direction: 'purchase',
      number: 'CN-9',
      issueDate: '2026-10-01',
      currency: 'USD',
      category: 'O',
      partner: { name: 'Shenzhen Ltd', taxId: 'CN91440300', country: 'CN' },
      lines: ['1000.00', '1000.00'],
    });
    const line = (duty: string, vatBase: string, vat: string, customsValue = '4550.00') => ({
      description: `Utilaj cu taxa ${duty}`,
      commodity: '84798997',
      customsValue,
      duty,
      otherTaxes: '0.00',
      ancillary: '0.00',
      vatBase,
      vatRate: '21',
      vat,
    });
    const loaded = (
      declared = [line('0.00', '4550.00', '955.50'), line('900.00', '5450.00', '1144.50')],
    ) =>
      withDeclaration(
        tradeLoaded(two, 'purchase', {
          rates: [
            { currency: 'USD', date: '2026-09-30', rate: '4.5000' },
            { currency: 'USD', date: '2026-10-01', rate: '4.6000' },
          ],
        }),
        {
          ...declaration({ mode: 'paid' }),
          invoices: [{ number: 'CN-9', currency: 'USD', amount: '2000.00' }],
          lines: declared,
          totals: {
            customsValue: '9100.00',
            duty: '900.00',
            otherTaxes: '0.00',
            vatBase: '10000.00',
            vat: '2100.00',
          },
        } as never,
      );
    const parts = (lineIds: boolean) => ({
      account: undefined,
      allocations: [
        { account: '2131', amount: '1000.00', ...(lineIds ? { lines: ['1'] } : {}) },
        { account: '2132', amount: '1000.00', ...(lineIds ? { lines: ['2'] } : {}) },
      ],
    });
    const run = (extra: Record<string, unknown>, world = loaded()) =>
      importRecognition.evaluate(input(extra), world, rules());
    // Equal values and nothing else to tell them apart: either order fits, so by value.
    const alike = run(parts(true));
    expect(lines(alike.effect)!.slice(0, 2)).toEqual(['D 2131 495000', 'D 2132 495000']);
    const paired = run({
      ...parts(true),
      declarationLines: [
        { line: '1', declared: 1 },
        { line: '2', declared: 2 },
      ],
    });
    expect(lines(paired.effect)!.slice(0, 3)).toEqual([
      'D 2131 450000',
      'D 2132 540000',
      'C 404 900000',
    ]);
    expect(paired.issues.find((issue) => issue.code === 'IMPORT_DUTY_COST')!.message).toContain(
      'după liniile declarației vamale',
    );
    // The pairs given the other way round, and VAT not deducted, by its declared line.
    const crossed = run({
      ...parts(true),
      deduction: 'none',
      declarationLines: [
        { line: '1', declared: 2 },
        { line: '2', declared: 1 },
      ],
    });
    expect(lines(crossed.effect)!.slice(0, 2)).toEqual(['D 2131 654450', 'D 2132 545550']);
    const given = [
      { line: '1', declared: 1 },
      { line: '2', declared: 2 },
    ];
    expect(codes(run({ ...parts(false), declarationLines: given }))).toContain('block DUTY_PART');
    expect(
      codes(run({ ...parts(true), declarationLines: [{ line: '1', declared: 2 }] })),
    ).toContain('block DECLARATION_LINES');
    // Lines whose values do not agree in order: by value, and the reviewer is told.
    const uneven = run(
      parts(true),
      loaded([
        line('0.00', '6550.00', '1375.50', '6550.00'),
        line('900.00', '3450.00', '724.50', '2550.00'),
      ]),
    );
    expect(lines(uneven.effect)!.slice(0, 2)).toEqual(['D 2131 495000', 'D 2132 495000']);
    expect(uneven.issues.find((issue) => issue.code === 'IMPORT_DUTY_COST')).toMatchObject({
      path: 'declarationLines',
      message: expect.stringContaining('indicați corespondența dintre linii'),
    });
  });

  test('freight on the invoice takes no duty and needs no line named', () => {
    const invoice = goodsInvoice({
      direction: 'purchase',
      number: 'CN-9',
      issueDate: '2026-10-01',
      currency: 'USD',
      category: 'O',
      partner: { name: 'Shenzhen Ltd', taxId: 'CN91440300', country: 'CN' },
      lines: ['1000.00', '3000.00', '200.00'],
    });
    const declared = (customsValue: string, duty: string, vatBase: string, vat: string) => ({
      description: 'Utilaj',
      commodity: '84798997',
      customsValue,
      duty,
      otherTaxes: '0.00',
      ancillary: '0.00',
      vatBase,
      vatRate: '21',
      vat,
    });
    const evaluation = importRecognition.evaluate(
      input({
        account: undefined,
        allocations: [
          { account: '2131', amount: '1000.00', lines: ['1'] },
          { account: '2132', amount: '3000.00', lines: ['2'] },
          { account: '624', amount: '200.00' },
        ],
        declarationLines: [
          { line: '1', declared: 1 },
          { line: '2', declared: 2 },
        ],
      }),
      withDeclaration(
        tradeLoaded(invoice, 'purchase', {
          rates: [
            { currency: 'USD', date: '2026-09-30', rate: '4.5000' },
            { currency: 'USD', date: '2026-10-01', rate: '4.6000' },
          ],
        }),
        {
          ...declaration({ mode: 'paid' }),
          invoices: [{ number: 'CN-9', currency: 'USD', amount: '4200.00' }],
          lines: [
            declared('4777.50', '100.00', '4877.50', '1024.28'),
            declared('14332.50', '900.00', '15232.50', '3198.83'),
          ],
          totals: {
            customsValue: '19110.00',
            duty: '1000.00',
            otherTaxes: '0.00',
            vatBase: '20110.00',
            vat: '4223.11',
          },
        } as never,
      ),
      rules(),
    );
    expect(codes(evaluation).filter((code) => code.startsWith('block'))).toEqual([]);
    expect(lines(evaluation.effect)!.slice(0, 5)).toEqual([
      'D 2131 460000',
      'D 2132 1440000',
      'D 624 90000',
      'C 404 1800000',
      'C 401 90000',
    ]);
  });

  describe('which declared line an invoice line’s duties come from', () => {
    /** Duties by invoice line, or null when spread by value; declared: [value, duty, code]. */
    const duties = (
      nets: string[],
      declared: [string, string, string?][],
      options: {
        given?: { line: string; declared: number }[];
        codes?: Record<string, string>;
      } = {},
    ) => {
      const result = dutyLines(
        goodsInvoice({
          direction: 'purchase',
          number: 'CN-9',
          issueDate: '2026-10-01',
          currency: 'USD',
          category: 'O',
          partner: { name: 'Shenzhen Ltd', taxId: 'CN91440300', country: 'CN' },
          lines: nets,
        }),
        {
          lines: declared.map(([customsValue, duty, commodity = '84798997']) => ({
            description: 'Bun',
            commodity,
            customsValue,
            duty,
            otherTaxes: '0.00',
            ancillary: '0.00',
            vatRate: '21',
          })),
        } as never,
        options.given,
        0n,
        new Map(Object.entries(options.codes ?? {}).map(([id, code]) => [id, [code]])),
      );
      return { ...result, costs: result.costs && Object.fromEntries(result.costs) };
    };

    test('paired in order only when no other line of another rate fits', () => {
      // Values far apart: each fits its own.
      expect(
        duties(
          ['1000.00', '3000.00'],
          [
            ['4550.00', '0.00'],
            ['13650.00', '900.00'],
          ],
        ).costs,
      ).toEqual({ '1': 0n, '2': 90_000n });
      // Sensors and cases at 1.000 and 1.005, declared the other way round.
      const close = duties(
        ['1000.00', '1005.00'],
        [
          ['4572.75', '900.00'],
          ['4550.00', '0.00'],
        ],
      );
      expect([close.costs, close.asks]).toEqual([null, true]);
      // The same rate on both: any pairing gives the same.
      expect(
        duties(
          ['1000.00', '1005.00'],
          [
            ['4550.00', '455.00'],
            ['4572.75', '457.28'],
          ],
        ).costs,
      ).toEqual({ '1': 45_500n, '2': 45_728n });
    });

    test('the stock item’s CN code tells close values apart, or refuses the order', () => {
      const declared: [string, string, string][] = [
        ['4550.00', '0.00', '8542319000'],
        ['4550.00', '900.00', '39269097'],
      ];
      expect(
        duties(['1000.00', '1000.00'], declared, { codes: { '1': '85423190', '2': '39269097' } })
          .costs,
      ).toEqual({ '1': 0n, '2': 90_000n });
      expect(
        duties(['1000.00', '1000.00'], declared, { codes: { '1': '39269097', '2': '85423190' } })
          .costs,
      ).toBeNull();
    });

    test('a discount takes no duty and a line left out takes none', () => {
      const discounted = duties(
        ['1000.00', '3000.00', '-100.00'],
        [
          ['4550.00', '100.00'],
          ['13195.00', '900.00'],
        ],
        {
          given: [
            { line: '1', declared: 1 },
            { line: '2', declared: 2 },
            { line: '3', declared: 2 },
          ],
        },
      );
      expect(discounted.costs).toEqual({ '1': 10_000n, '2': 90_000n, '3': 0n });
      const freight = duties(
        ['1000.00', '3000.00', '200.00'],
        [
          ['4550.00', '100.00'],
          ['13650.00', '900.00'],
        ],
        {
          given: [
            { line: '1', declared: 1 },
            { line: '2', declared: 2 },
          ],
        },
      );
      expect(freight.issues).toEqual([]);
      expect(freight.costs).toEqual({ '1': 10_000n, '2': 90_000n, '3': 0n });
      expect(freight.how).toContain('fără taxe vamale în cost');
      expect(freight.how).toContain('(linia 3)');
    });
  });

  test("the declaration's arithmetic, and a declaration for another invoice", () => {
    expect(customsProblems(declaration({ mode: 'paid' }) as never)).toEqual([]);
    const wrong = declaration({ mode: 'paid' });
    wrong.lines[0]!.vat = '900.00';
    wrong.totals.vat = '900.00';
    expect(customsProblems(wrong as never)).toEqual(['Linia 1: TVA nu este 21% din bază.']);
    const other = withDeclaration(world({ mode: 'paid' }), {
      ...declaration({ mode: 'paid' }),
      invoices: [{ number: 'CN-10', currency: 'USD', amount: '1000.00' }],
    });
    expect(codes(importRecognition.evaluate(input(), other, rules()))).toContain(
      'block DECLARATION_INVOICE',
    );
  });
});

describe('goods.export', () => {
  const invoice = goodsInvoice({
    direction: 'sale',
    number: 'EX-1',
    issueDate: '2026-10-12',
    deliveryDate: '2026-10-12',
    currency: 'RON',
    category: 'G',
    reason: 'VATEX-EU-G',
    partner: { name: 'Buyer Inc', taxId: 'US-77', country: 'US' },
    lines: ['5000.00'],
  });
  const declaration = (exit?: { certifiedOn: string; office: string }) =>
    withDeclaration(tradeLoaded(invoice, 'sale'), {
      procedure: 'export',
      mrn: '26RO0000000000EXP1',
      acceptedOn: '2026-10-12',
      office: 'Biroul vamal Otopeni',
      declarant: { name: 'Exemplu Comerț SRL', taxId: '18547290', country: 'RO' },
      partner: { name: 'Buyer Inc', country: 'US', taxId: null },
      invoices: [{ number: 'EX-1', currency: 'RON', amount: '5000.00' }],
      exchangeRate: null,
      lines: [
        {
          description: 'Marfă',
          commodity: '09012100',
          customsValue: '5000.00',
          duty: '0.00',
          otherTaxes: '0.00',
          ancillary: '0.00',
        },
      ],
      totals: {
        customsValue: '5000.00',
        duty: '0.00',
        otherTaxes: '0.00',
        vatBase: '0.00',
        vat: '0.00',
      },
      ...(exit ? { exit } : {}),
    });
  const input = exportInput.parse({
    documentId: TRADE_IDS.invoice,
    account: '707',
    declarationId: TRADE_IDS.declaration,
  });

  test('exempt with the exit certified (rd. 14, EX-EXPORT)', () => {
    const evaluation = exportRecognition.evaluate(
      input,
      declaration({ certifiedOn: '2026-10-14', office: 'Biroul vamal Nădlac' }),
      rules(),
    );
    expect(codes(evaluation)).toEqual(['info EXPORT_EXIT_CERTIFIED']);
    expect(taxes(evaluation.effect)).toEqual(['output EX-EXPORT 500000 0 0 2026-10-12 2026-10']);
    expect(evaluation.effect!.taxEntries[0]!.attributes).toMatchObject({
      proof: 'certified',
      mrn: '26RO0000000000EXP1',
    });
  });

  test('the exit not yet certified: pending, within 150 days', () => {
    const evaluation = exportRecognition.evaluate(input, declaration(), rules());
    expect(codes(evaluation)).toEqual(['ack EXPORT_EXIT_PENDING']);
    expect(evaluation.effect!.taxEntries[0]!.attributes.proofDue).toBe('2027-03-11');
  });
});

describe('Intrastat', () => {
  const context = (
    months: { month: string; arrivals: bigint; dispatches: bigint }[],
    previous = 0n,
    year = 2026,
  ) =>
    ({
      year,
      facts: [
        { axis: 'vat.status', value: 'normal_vat', effectiveFrom: '2020-01-01' } as ProfileFact,
      ],
      previous: {
        year: year - 1,
        kept: true,
        intrastatArrivals: { known: true, value: previous, source: 'books', ref: null },
        intrastatDispatches: { known: true, value: 0n, source: 'books', ref: null },
      },
      current: {},
      activity: {
        year,
        kept: true,
        quarterTurnover: [0n, 0n, 0n, 0n],
        days: [],
        intrastat: months,
      },
      contracts: [],
      micro: { known: false, reason: '', question: null },
      today: '2026-11-05',
    }) as unknown as DeterminationContext;

  test('a provider from the month the cumulated arrivals cross 1.000.000 lei', () => {
    const months = [
      { month: '2026-03', arrivals: 60_000_000n, dispatches: 0n },
      { month: '2026-06', arrivals: 50_000_000n, dispatches: 0n },
    ];
    const determination = determineIntrastat(context(months), rules(), 'arrivals');
    expect(determination.status).toBe('proposed');
    expect(determination.value).toBe('none');
    expect(determination.changes).toEqual([
      expect.objectContaining({ value: 'provider', effectiveFrom: '2026-06-01' }),
    ]);
    expect(determineIntrastat(context(months), rules(), 'dispatches').status).toBe(
      'not_applicable',
    );
  });

  test('a provider for the whole year after a year over the threshold; the watch at 80%', () => {
    const months = [{ month: '2026-03', arrivals: 10_000_000n, dispatches: 0n }];
    const determination = determineIntrastat(context(months, 120_000_000n), rules(), 'arrivals');
    expect([determination.value, determination.effectiveFrom]).toEqual(['provider', '2026-01-01']);
    const near = [{ month: '2026-09', arrivals: 85_000_000n, dispatches: 0n }];
    expect(intrastatWatches(context(near), rules())).toEqual([
      expect.objectContaining({ key: 'ro.intrastat.thresholds', value: 85_000_000n }),
    ]);
    expect(
      intrastatWatches(
        context([{ month: '2026-09', arrivals: 1_000_000n, dispatches: 0n }]),
        rules(),
      ),
    ).toEqual([]);
  });

  test('2027: over 1.000.000 lei in 2026 declares from January; the others from 2.000.000 lei', () => {
    const january = [{ month: '2027-01', arrivals: 10_000_000n, dispatches: 0n }];
    const over = determineIntrastat(context(january, 120_000_000n, 2027), rules(), 'arrivals');
    expect([over.value, over.effectiveFrom]).toEqual(['provider', '2027-01-01']);
    const months = [
      { month: '2027-03', arrivals: 150_000_000n, dispatches: 0n },
      { month: '2027-05', arrivals: 60_000_000n, dispatches: 0n },
    ];
    const crossing = determineIntrastat(context(months, 90_000_000n, 2027), rules(), 'arrivals');
    expect<unknown[]>([
      crossing.value,
      crossing.changes.map((change) => change.effectiveFrom),
    ]).toEqual(['none', ['2027-05-01']]);
  });

  test('the declaration is due on the 15th, even on a non-working day', () => {
    const due = obligationDue(
      'Intrastat',
      { start: '2026-10-01' as LocalDate, end: '2026-10-31' as LocalDate },
      rules(),
    );
    // 15 November 2026 is a Sunday.
    expect(due.due).toBe('2026-11-15' as LocalDate);
  });
});

describe('RO e-Transport and the SAF-T codes', () => {
  test('what agents read about the proof says 150 days, as the parameter does, never 90', () => {
    const term = goodsProof.summary.match(/within (\d+) days/)?.[1];
    const supply = rules().param<{ proofDays: number }>(
      'ro.vat.intra_eu.supply',
      'vat_chargeability_date',
      '2026-10-08' as LocalDate,
    );
    expect(Number(term)).toBe(supply.proofDays);
    expect(JSON.stringify(agent)).not.toContain('90 days');
  });

  test('declared at most 3 days before the start, the UIT valid 5 days, 15 for an acquisition', () => {
    const start = '2026-10-05' as LocalDate;
    const rule = rules().param<ETransportRule>('ro.etransport', 'reporting_period_start', start);
    expect(etransportObligation('supply', start, rule)).toMatchObject({
      declareFrom: '2026-10-02',
      declareBy: '2026-10-05',
      validUntil: '2026-10-09',
    });
    // Whatever the goods: high fiscal risk decides only transports inside Romania (art. 1 alin. (2)).
    const asked = etransportUit.prompt(
      { kind: 'document', id: 'F1' },
      { flow: 'supply', date: start },
    );
    expect(asked).toContain('indiferent de felul bunurilor');
    expect(asked).not.toContain('risc fiscal ridicat');
    // A small parcel sent by post is told apart: the limits and the exceptions are in the text.
    for (const part of [
      '2,5 tone',
      'peste 500 kg',
      'peste 10.000 de lei',
      'coletele poștale',
      'EMCS',
    ])
      expect(asked).toContain(part);
    for (const id of etransportClauses) expect(clause(id)).toBeDefined();
    expect(etransportObligation('import', start, rule).validUntil).toBe('2026-10-09' as LocalDate);
    expect(etransportObligation('acquisition', start, rule).validUntil).toBe(
      '2026-10-19' as LocalDate,
    );
  });
  test('acquisitions and deferred imports are reported with their deduction; paid imports too', () => {
    expect(d406VatTaxCode({ direction: 'output', code: 'AIC-21' })).toBeNull();
    expect(d406VatTaxCode({ direction: 'input', code: 'AIC-21', deduction: 'full' })).toBe(
      '300204',
    );
    expect(d406VatTaxCode({ direction: 'input', code: 'AIC-11', deduction: 'none' })).toBe(
      '350205',
    );
    expect(d406VatTaxCode({ direction: 'output', code: 'IMP-DEF-21' })).toBeNull();
    expect(d406VatTaxCode({ direction: 'input', code: 'IMP-DEF-21', deduction: 'full' })).toBe(
      '300604',
    );
    expect(d406VatTaxCode({ direction: 'input', code: 'IMP-21', deduction: 'full' })).toBe(
      '301204',
    );
    expect(d406VatTaxCode({ direction: 'input', code: 'IMP-21', deduction: 'none' })).toBe(
      '351204',
    );
  });
  test('agent.ts names the documents, questions and detectors', () => {
    expect(agent.questions.map((item) => item.kind)).toEqual([
      'goods.proof',
      'etransport.uit',
      'determination.confirm',
      'year.figures',
      'obligation.filed',
    ]);
    expect(agent.detectors.map((item) => item.kind)).toEqual([
      'document.unproposed',
      'goods.proof',
      'etransport.uit',
      'threshold.approaching',
      'obligation.due',
    ]);
    expect(agent.templates).toEqual([]);
  });
});
