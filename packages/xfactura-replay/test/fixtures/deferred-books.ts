import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  d406PartyId,
  writeD406,
  type D406,
  type D406Invoice,
  type D406Payment,
  type D406Transaction,
} from 'xfactura-core/ro/saft/d406';
import { readD406 } from 'xfactura-core/ro/saft/read';
import type { CompanyFiling } from '../../src/mapping/corpus';
import type { LabAssumptions } from '../../src/run/assumptions';
import { companyCui, line, marker, vat } from './replay-books';

/**
 * A synthetic company buying under VAT on collection: its suppliers apply the system (SAGA's
 * TVAI = 1), it does not. Invented identities (CUIs already used by core's synthetic tests) and
 * invented amounts. Each month is written twice, as its D406 and as the SAGA dump that produced
 * it, the D406 TransactionID being the SAGA note's ID_NOTA. A payment note is written as SAGA
 * writes it: the supplier debited, 4426 debited and 4428 credited with the VAT it releases
 * (TaxInformation only on the 4428 line, a marker with the purchase's code, 301305 or 301306),
 * the bank (5121) or the cash desk (5311) credited:
 * - January: F-101 from the first supplier, 1,000.00 at 21% (210.00) and 100.00 at 11% (11.00),
 *   1,321.00; V-1 to the customer, 1,000.00 + 210.00, under the general rules;
 * - February: F-102 from the second supplier, 2,000.00 + 420.00; F-101 paid in full by bank,
 *   releasing 210.00 and 11.00;
 * - March: F-103, 500.00 + 55.00 at 11%, and F-108, 200.00 + 42.00 at 21% and 100.00 + 11.00
 *   at 11%, from the first supplier; F-102 paid in part from the cash desk, 1,210.00, releasing
 *   210.00; F-103 and F-108 paid in full by one bank note, releasing 55.00 and 53.00 (SAGA's
 *   TVAINC of each).
 * Options add an invoice of December 2025 unpaid at the opening (F-099, 1,000.00 + 210.00, half
 * paid in January, releasing 105.00, or left unpaid; another date, and when left unpaid 20%, the
 * rate of 2016), with the opening's 4428 explained by it or not; a January purchase exempt from VAT, marked without a base; and March
 * notes the replay must not guess: one booking two invoices, one whose invoice SAGA books under
 * another number, one whose VAT differs from the invoice's; and two payments whose TVAINC does not
 * add up to their 4428 lines, February's of one invoice and March's shared one; and a February
 * purchase of two expense lines at one rate, paid in March in full or half.
 */
export const suppliers = {
  F1: { cui: '26000020', name: 'Furnizor Unu SRL', account: '401.01' },
  F2: { cui: '31552803', name: 'Furnizor Doi SRL', account: '401.02' },
} as const;
export const customers = {
  C1: { cui: '14399840', name: 'Client Sintetic SRL', account: '4111.01' },
} as const;
type SupplierCode = keyof typeof suppliers;
const partyId = (cui: string) => d406PartyId({ kind: 'ro', cui });

const cashCodes: Record<string, string> = { '21': '301305', '11': '301306' };

/** A 4426 line of a payment note left without TaxInformation, as the lab's reading names it. */
type Reading = { month: string; note: string; line: number; taxCode: string };

type Row = Record<string, unknown>;
type Dump = {
  INTRARI: Row[];
  INTR_DET: Row[];
  IESIRI: Row[];
  IES_DET: Row[];
  NOTE_FACTURI: Row[];
  REGISTRU: Row[];
  CONTURI: Row[];
  CLIENTI: Row[];
  FURNIZORI: Row[];
};
type Month = {
  transactions: D406Transaction[];
  purchaseInvoices: D406Invoice[];
  salesInvoices: D406Invoice[];
  payments: D406Payment[];
};

const cents = (value: string) => BigInt(Math.round(Number(value) * 100));
const text = (bani: bigint) => {
  const sign = bani < 0n ? '-' : '';
  const absolute = bani < 0n ? -bani : bani;
  return `${sign}${absolute / 100n}.${String(absolute % 100n).padStart(2, '0')}`;
};
const sum = (values: readonly string[]) => text(values.reduce((a, b) => a + cents(b), 0n));
/** The VAT of a net amount at a rate, half a ban away from zero (a credit note's negative). */
const rateOf = (net: string, rate: string) => {
  const product = cents(net) * BigInt(rate);
  return text(product < 0n ? -((-product + 50n) / 100n) : (product + 50n) / 100n);
};

type Purchase = {
  /** SAGA's ID_INTRARE. */
  id: string;
  /** The booking note: SAGA's ID_NOTA, the D406 TransactionID. */
  note: string;
  number: string;
  date: string;
  supplier: SupplierCode;
  lines: { net: string; rate: '21' | '20' | '11' }[];
  /** What SAGA still has unpaid at the dump's date. */
  unpaid: string;
};

/** A purchase under VAT on collection as SAGA keeps it and books it. */
function sagaPurchase(dump: Dump, purchase: Purchase, ndp = purchase.number) {
  const supplier = suppliers[purchase.supplier];
  const lines = purchase.lines.map((item) => ({ ...item, vat: rateOf(item.net, item.rate) }));
  const base = sum(lines.map((item) => item.net));
  const tax = sum(lines.map((item) => item.vat));
  const total = sum([base, tax]);
  dump.INTRARI.push({
    ID_INTRARE: purchase.id,
    NR_NIR: purchase.id,
    NR_INTRARE: purchase.number,
    COD: purchase.supplier,
    DENUMIRE: supplier.name,
    TVAI: '1',
    DATA: purchase.date,
    SCADENT: purchase.date,
    NEACHITAT: purchase.unpaid,
    BAZA_TVA: base,
    TVA: tax,
    TOTAL: total,
    CONT_FUR: supplier.account,
    TIP: '',
    DATA_DOC: purchase.date,
    TIP_O: '001',
  });
  for (const [index, item] of lines.entries())
    dump.INTR_DET.push({
      ID_U: `${purchase.id}${index}`,
      ID_INTRARE: purchase.id,
      DENUMIRE: `Servicii ${item.rate}%`,
      UM: 'BUC',
      TVA_ART: item.rate,
      CANTITATE: '1.000',
      PRET_UNITAR: item.net,
      VALOARE: item.net,
      TVA_DED: item.vat,
      TOTAL: sum([item.net, item.vat]),
      CONT: '628',
      DISCOUNT: '0.00',
      TIP_DED: '',
    });
  for (const item of lines) {
    dump.REGISTRU.push(
      registru(purchase.note, purchase.date, '628', supplier.account, item.net, {
        NDP: ndp,
        FEL_D: 'Intrari',
        TIP_TAXA_D: '300',
        // SAF-T has no code for VAT on collection at 20%: a note of 2016 states none.
        COD_TAXA_D: cashCodes[item.rate] ?? '',
      }),
      registru(purchase.note, purchase.date, '4428', supplier.account, item.vat, {
        NDP: ndp,
        FEL_D: 'Intrari',
      }),
    );
  }
  return { lines, base, tax, total };
}

function registru(
  note: string,
  date: string,
  debit: string,
  credit: string,
  amount: string,
  extra: Row = {},
): Row {
  return {
    ID_NOTA: note,
    CONT_D: debit,
    CONT_C: credit,
    SUMA: amount,
    COD_VALUTA: '',
    CURS: null,
    DATA: date,
    NDP: '',
    FEL_D: '',
    TIP_TAXA_D: '',
    COD_TAXA_D: '',
    TIP_TAXA_C: '',
    COD_TAXA_C: '',
    ...extra,
  };
}

/** The D406 of a purchase booked as SAGA books it: expense and 4428 against the supplier. */
function bookedPurchase(
  month: Month,
  purchase: Purchase,
  saga: ReturnType<typeof sagaPurchase>,
  vatOf: (item: { net: string; vat: string; rate: string }) => { base: string; vat: string } = (
    item,
  ) => ({ base: item.net, vat: item.vat }),
) {
  const supplier = suppliers[purchase.supplier];
  const filed = saga.lines.map((item) => ({ ...vatOf(item), rate: item.rate }));
  const total = sum(filed.flatMap((item) => [item.base, item.vat]));
  let n = 0;
  const id = () => `${purchase.note}-${++n}`;
  month.transactions.push({
    id: purchase.note,
    date: purchase.date,
    description: `Factura ${purchase.number}`,
    lines: [
      ...filed.map((item) =>
        line(id(), '628', 'debit', item.base, {
          tax: [vat(cashCodes[item.rate]!, item.base, item.vat)],
        }),
      ),
      ...filed.map((item) => line(id(), '4428', 'debit', item.vat)),
      line(id(), supplier.account, 'credit', total, { supplier: partyId(supplier.cui) }),
    ],
  });
  month.purchaseInvoices.push({
    number: purchase.number,
    party: partyId(supplier.cui),
    date: purchase.date,
    type: '380',
    transaction: purchase.note,
    lines: filed.map((item) => ({
      account: '628',
      description: `Servicii ${item.rate}%`,
      quantity: '1',
      unitPrice: item.base,
      amount: item.base,
      tax: [vat(cashCodes[item.rate]!, item.base, item.vat)],
    })),
  });
}

/** What one note pays of one purchase and the VAT it releases, by rate. */
type Settled = {
  purchase: Purchase;
  amount: string;
  releases: { rate: '21' | '11'; vat: string }[];
  /** SAGA's TVAINC for the invoice, when it is not the VAT released. */
  tvainc?: string;
};

/**
 * A payment note settling purchases, as SAGA keeps it (NOTE_FACTURI, REGISTRU) and writes it in
 * D406; the 4426 lines it leaves without TaxInformation are listed for the lab's readings.
 */
function paid(
  dump: Dump,
  month: Month,
  readings: Reading[],
  payment: { note: string; date: string; means: '5121' | '5311'; invoices: Settled[] },
) {
  const kind = payment.means === '5121' ? 'Banca' : 'Casa';
  for (const item of payment.invoices) {
    const supplier = suppliers[item.purchase.supplier];
    dump.NOTE_FACTURI.push({
      ID_NOTA: payment.note,
      ID_FACTURA: item.purchase.id,
      DATA: payment.date,
      SUMA: item.amount,
      TVAINC: item.tvainc ?? sum(item.releases.map((release) => release.vat)),
      TVA_P: '0.00',
      IS_STORN: '0',
    });
    dump.REGISTRU.push(
      registru(payment.note, payment.date, supplier.account, payment.means, item.amount, {
        FEL_D: kind,
      }),
      ...item.releases.map((release) =>
        registru(payment.note, payment.date, '4426', '4428', release.vat, {
          FEL_D: kind,
          TIP_TAXA_C: '300',
          COD_TAXA_C: cashCodes[release.rate]!,
        }),
      ),
    );
  }
  let n = 0;
  const id = () => `${payment.note}-${++n}`;
  const releases = payment.invoices.flatMap((item) => item.releases);
  const supplierLines = payment.invoices.map((item) => {
    const supplier = suppliers[item.purchase.supplier];
    return line(id(), supplier.account, 'debit', item.amount, {
      supplier: partyId(supplier.cui),
    });
  });
  const vatLines = releases.flatMap((release) => [
    line(id(), '4426', 'debit', release.vat),
    line(id(), '4428', 'credit', release.vat, { tax: [marker(cashCodes[release.rate]!)] }),
  ]);
  const total = sum(payment.invoices.map((item) => item.amount));
  const lines = [...supplierLines, ...vatLines, line(id(), payment.means, 'credit', total)];
  month.transactions.push({
    id: payment.note,
    date: payment.date,
    description: `Plata ${payment.invoices.map((item) => item.purchase.number).join(', ')}`,
    lines,
  });
  readings.push(
    ...lines.flatMap((item, index) =>
      item.account === '4426'
        ? [
            {
              month: payment.date.slice(0, 7),
              note: payment.note,
              line: index,
              taxCode: lines[index + 1]!.tax![0]!.code,
            },
          ]
        : [],
    ),
  );
  month.payments.push({
    reference: `OP-${payment.note}`,
    date: payment.date,
    mechanism: payment.means === '5121' ? '42' : '10',
    description: `Plata ${payment.invoices.map((item) => item.purchase.number).join(', ')}`,
    direction: 'payment',
    transaction: payment.note,
    lines: payment.invoices.map((item) => {
      const supplier = suppliers[item.purchase.supplier];
      return {
        account: supplier.account,
        supplier: partyId(supplier.cui),
        document: item.purchase.number,
        amount: item.amount,
      };
    }),
  });
}

/** A sale under the general rules, in SAGA and in D406. */
function sold(dump: Dump, month: Month) {
  const customer = customers.C1;
  dump.IESIRI.push({
    ID_IESIRE: '201',
    NR_IESIRE: 'V-1',
    COD: 'C1',
    DENUMIRE: customer.name,
    TVAI: '0',
    DATA: '2026-01-20',
    SCADENT: '2026-02-20',
    BAZA_TVA: '1000.00',
    TVA: '210.00',
    TOTAL: '1210.00',
    NEACHITAT: '1210.00',
    CONT_CLI: customer.account,
    TIP: '',
    DATA_DOC: '2026-01-20',
    TIP_O: '007',
  });
  dump.IES_DET.push({
    ID_U: '2010',
    ID_IESIRE: '201',
    DENUMIRE: 'Servicii',
    UM: 'BUC',
    TVA_ART: '21',
    CANTITATE: '1.000',
    PRET_UNITAR: '1000.00',
    VALOARE: '1000.00',
    TVA_DED: '210.00',
    TOTAL: '1210.00',
    CONT: '704',
    DISCOUNT: '0.00',
  });
  const extra = { NDP: 'V-1', FEL_D: 'Iesiri' };
  dump.REGISTRU.push(
    registru('201', '2026-01-20', customer.account, '704', '1000.00', {
      ...extra,
      TIP_TAXA_C: '300',
      COD_TAXA_C: '310344',
    }),
    registru('201', '2026-01-20', customer.account, '4427', '210.00', extra),
  );
  month.transactions.push({
    id: '201',
    date: '2026-01-20',
    description: 'Factura V-1',
    lines: [
      line('201-1', customer.account, 'debit', '1210.00', { customer: partyId(customer.cui) }),
      line('201-2', '704', 'credit', '1000.00', { tax: [vat('310344', '1000.00', '210.00')] }),
      line('201-3', '4427', 'credit', '210.00'),
    ],
  });
  month.salesInvoices.push({
    number: 'V-1',
    party: partyId(customer.cui),
    date: '2026-01-20',
    type: '380',
    transaction: '201',
    lines: [
      {
        account: '704',
        description: 'Servicii',
        quantity: '1',
        unitPrice: '1000.00',
        amount: '1000.00',
        tax: [vat('310344', '1000.00', '210.00')],
      },
    ],
  });
}

export type DeferredBooksOptions = {
  /**
   * An invoice of December 2025 unpaid at the opening, whose deferred VAT the opening's 4428
   * holds exactly (`explained`) or with 40.00 more (`unexplained`); `unreleased` holds it
   * exactly but leaves it unpaid, so that no note of the filings releases it.
   */
  opening?: 'none' | 'explained' | 'unexplained' | 'unreleased';
  /** March's notes the replay must not guess. */
  causes?: boolean;
  /**
   * A January purchase exempt from VAT (F-109, 100.00 from the second supplier) that the D406
   * marks with 308302 without a base, as SAGA does, and the SAGA dump leaves out.
   */
  exempt?: boolean;
  /** February's payment of F-101 alone with a TVAINC that does not match its 4428 lines. */
  releaseMismatch?: boolean;
  /** F-099's date, December 2025 by default. */
  openingInvoiceDate?: string;
  /** F-099's VAT rate, 21% by default; 20% (the rate of 2016) only for an F-099 left unpaid, since
   * SAF-T has no code for releasing VAT on collection at 20%. */
  openingInvoiceRate?: '21' | '20';
  /** F-099's booking note puts 10.00 of its VAT on 635, the rest on 4428. */
  nonDeductible?: boolean;
  /** F-099 in two lines at its rate (400.00 and 600.00) instead of one of 1,000.00. */
  openingInvoiceLines?: 1 | 2;
  /**
   * Two February imports whose VAT a customs agent paid at customs (462), deducted on 4426, as
   * SAGA writes them: the VAT's TaxInformation a marker 301204 on the agent's line, without a
   * base. A service (628, 400.00, VAT 84.00) and goods with customs duty on 446 (2131, 1,000.00
   * and 50.00, VAT 220.50).
   */
  imports?: boolean;
  /**
   * A February purchase of two expense lines at 21% (F-110 from the second supplier, 300.00 +
   * 63.00 and 500.00 + 105.00), its booking note one block of 301305 per line, paid by one bank
   * note in March: in full (`paid`, releasing 168.00 on one 4428 line) or half (`half`, 484.00,
   * releasing 84.00).
   */
  sameRate?: 'paid' | 'half';
  /**
   * 4428 kept as an analytic, 4428.01, which the D406 writes as 4428 followed by digits
   * (AccountID 442801, StandardAccountID 4428), as SAGA writes its analytics.
   */
  deferredAnalytic?: boolean;
  /**
   * Notes of a month (January or February) that row 30 (29 from 2026) of SAGA's return adds up
   * otherwise than their codes: a purchase without a VAT code (6022, 150.00 from the second
   * supplier, its line marked 000000), an exempt purchase's 308302 marker on 2678 (50.00 paid by
   * bank), a purchase at 21% (301104, 200.00 + 42.00) with a 000000 line of 30.00 on 6022; and
   * with `refusal`, a note of 4426 against 462 with no VAT code (10.00), which the journal
   * refuses.
   */
  uncoded?: { month: 1 | 2; refusal: boolean };
  /**
   * Row 24 at 21% of February as a filing may round it in two parts: F-111 under VAT on
   * collection from the first supplier (booked in January, 502.24 + 105.47), paid in full in
   * February, releasing 105.47; and F-112 from the second, under the general rules (301104,
   * 301.38 + 63.29).
   */
  roundingSplit?: boolean;
  /**
   * A February note reversing 20.00 of 4426 against 462 with no VAT code, which the journal
   * refuses (TAX_LINE_UNEXPLAINED), with or without `imports`.
   */
  taxLineReversal?: boolean;
  /**
   * A February import bought in euro (F-124, 628 against the second supplier, 500.00 for 100.00
   * EUR at 5.0000, no VAT code), its VAT paid at customs by an agent (105.00, 4426 against 462),
   * both the 4426 and the 462 line marked 301204.
   */
  importMarkedTwice?: boolean;
  /**
   * A purchase under VAT on collection (F-117, February, 400.00 + 84.00 from the second supplier)
   * cancelled in March by a credit note under the same system (F-118, -400.00 - 84.00), whose
   * booking note settles F-117 by storno (NOTE_FACTURI.IS_STORN = 1). The SAGA dump only: no
   * D406 note books either.
   */
  storno?: boolean;
  /**
   * Row 24 at 21% of March as `roundingSplit` has February's: F-114 under VAT on collection from
   * the first supplier (booked in February, 502.24 + 105.47), paid in full in March, releasing
   * 105.47; and F-115 from the second, under the general rules (301104, 301.38 + 63.29).
   */
  roundingSplitMarch?: boolean;
  /**
   * A February service bought in the Union (F-125, 628 against the second supplier, 300.00, its
   * VAT 63.00 self-assessed: 300704 on the expense line, markers on 4426 and 4427), which rows 7,
   * 7.1, 22 and 22.1 report.
   */
  unionService?: boolean;
  /**
   * A February purchase at 21% the journal refuses (F-126, 628 against the second supplier,
   * 200.00 + 42.00 coded 301104), its 4426 line marked 308302, a code the purchase's own
   * operation does not explain.
   */
  refusedPurchase?: boolean;
};

export type DeferredBooks = {
  filings: CompanyFiling[];
  /** Writes the SAGA dump of the same books into a folder. */
  writeDump: (folder: string) => Promise<void>;
  purchases: Record<string, Purchase>;
  /**
   * The lab's readings of the payment notes' 4426 lines, which SAGA leaves without
   * TaxInformation: each explained by the purchase's code on its 4428 line, as a marker.
   */
  readings: LabAssumptions;
};

const accounts = {
  '1012': 'Capital subscris vărsat',
  '401.01': 'Furnizori interni',
  '401.02': 'Furnizori diverși',
  '4111.01': 'Clienți',
  '4426': 'TVA deductibilă',
  '4427': 'TVA colectată',
  '4428': 'TVA neexigibilă',
  '5121': 'Conturi la bănci',
  '5311': 'Casa în lei',
  '628': 'Alte servicii',
  '704': 'Venituri din servicii',
};

/** The synthetic company's three months and its SAGA dump. */
export function deferredBooks(options: DeferredBooksOptions = {}): DeferredBooks {
  const {
    opening = 'none',
    causes = false,
    exempt = false,
    releaseMismatch = false,
    openingInvoiceDate = '2025-12-10',
    openingInvoiceRate = '21',
    openingInvoiceLines = 1,
    nonDeductible = false,
    imports = false,
    sameRate,
    deferredAnalytic = false,
    uncoded,
    roundingSplit = false,
    taxLineReversal = false,
    importMarkedTwice = false,
    storno = false,
    roundingSplitMarch = false,
    unionService = false,
    refusedPurchase = false,
  } = options;
  const chart: Record<string, string> = imports
    ? {
        ...accounts,
        '2131': 'Echipamente tehnologice',
        '446': 'Alte impozite, taxe și vărsăminte asimilate',
        '462': 'Creditori diverși',
      }
    : { ...accounts };
  if (uncoded)
    Object.assign(chart, {
      '2678': 'Alte creanțe imobilizate',
      '462': 'Creditori diverși',
      '6022': 'Cheltuieli privind combustibilii',
    });
  if (taxLineReversal || importMarkedTwice) chart['462'] = 'Creditori diverși';
  // The D406 account of the deferred VAT: 4428, or its analytic.
  const deferredAccount = deferredAnalytic ? '4428.01' : '4428';
  if (deferredAnalytic) {
    chart[deferredAccount] = chart['4428']!;
    delete chart['4428'];
  }
  const dump: Dump = {
    INTRARI: [],
    INTR_DET: [],
    IESIRI: [],
    IES_DET: [],
    NOTE_FACTURI: [],
    REGISTRU: [],
    CONTURI: Object.entries(chart).map(([CONT, DENUMIRE]) => ({ CONT, DENUMIRE })),
    CLIENTI: Object.entries(customers).map(([code, item]) => partner(code, item)),
    FURNIZORI: Object.entries(suppliers).map(([code, item]) => partner(code, item)),
  };
  const months: Month[] = [1, 2, 3].map(() => ({
    transactions: [],
    purchaseInvoices: [],
    salesInvoices: [],
    payments: [],
  }));
  const [january, february, march] = months as [Month, Month, Month];
  const readings: Reading[] = [];
  const purchases: Record<string, Purchase> = {};
  const purchase = (item: Purchase) => (purchases[item.number] = item);

  // The opening: capital and the bank, and with an invoice unpaid, its supplier and 4428.
  const openingBalances: Record<string, string> = {
    '5121': '6000.00',
    '5311': '2000.00',
    '1012': '-8000.00',
  };
  const partnerOpenings: Record<string, string> = {};
  if (opening !== 'none') {
    if (openingInvoiceRate !== '21' && opening !== 'unreleased')
      throw new Error('F-099 at 20% has no release: leave it unpaid (opening: unreleased).');
    const tax = rateOf('1000.00', openingInvoiceRate);
    const gross = sum(['1000.00', tax]);
    const before = purchase({
      id: '99',
      note: '99',
      number: 'F-099',
      date: openingInvoiceDate,
      supplier: 'F1',
      lines:
        openingInvoiceLines === 2
          ? [
              { net: '400.00', rate: openingInvoiceRate },
              { net: '600.00', rate: openingInvoiceRate },
            ]
          : [{ net: '1000.00', rate: openingInvoiceRate }],
      unpaid: opening === 'unreleased' ? gross : '605.00',
    });
    sagaPurchase(dump, before);
    if (nonDeductible) {
      const deferred = dump.REGISTRU.find((row) => row.ID_NOTA === '99' && row.CONT_D === '4428')!;
      deferred.SUMA = '200.00';
      dump.REGISTRU.push(
        registru('99', openingInvoiceDate, '635', suppliers.F1.account, '10.00', {
          NDP: before.number,
          FEL_D: 'Intrari',
        }),
      );
    }
    const held = opening === 'unexplained' ? sum([tax, '40.00']) : tax;
    openingBalances['4428'] = held;
    openingBalances['401.01'] = `-${gross}`;
    openingBalances['1012'] = sum(['-8000.00', gross, `-${held}`]);
    partnerOpenings[partyId(suppliers.F1.cui)] = `-${gross}`;
    if (opening !== 'unreleased')
      paid(dump, january, readings, {
        note: '300',
        date: '2026-01-25',
        means: '5121',
        invoices: [
          { purchase: before, amount: '605.00', releases: [{ rate: '21', vat: '105.00' }] },
        ],
      });
  }

  const f101 = purchase({
    id: '1',
    note: '101',
    number: 'F-101',
    date: '2026-01-10',
    supplier: 'F1',
    lines: [
      { net: '1000.00', rate: '21' },
      { net: '100.00', rate: '11' },
    ],
    unpaid: '0.00',
  });
  bookedPurchase(january, f101, sagaPurchase(dump, f101));
  sold(dump, january);
  if (exempt) {
    const supplier = suppliers.F2;
    january.transactions.push({
      id: '109',
      date: '2026-01-12',
      description: 'Factura F-109',
      lines: [
        line('109-1', '628', 'debit', '100.00', { tax: [marker('308302')] }),
        line('109-2', supplier.account, 'credit', '100.00', { supplier: partyId(supplier.cui) }),
      ],
    });
    january.purchaseInvoices.push({
      number: 'F-109',
      party: partyId(supplier.cui),
      date: '2026-01-12',
      type: '380',
      transaction: '109',
      lines: [
        {
          account: '628',
          description: 'Servicii scutite',
          quantity: '1',
          unitPrice: '100.00',
          amount: '100.00',
          tax: [marker('308302')],
        },
      ],
    });
  }

  if (uncoded) {
    const supplier = suppliers.F2;
    const party = { supplier: partyId(supplier.cui) };
    const month = uncoded.month === 1 ? january : february;
    const day = (date: number) => `2026-0${uncoded.month}-${date}`;
    month.transactions.push(
      {
        id: '130',
        date: day(14),
        description: 'Factura F-130, fără cod de TVA',
        lines: [
          line('130-1', '6022', 'debit', '150.00'),
          line('130-2', supplier.account, 'credit', '150.00', party),
        ],
      },
      {
        id: '131',
        date: day(15),
        description: 'Garanție',
        lines: [
          line('131-1', '2678', 'debit', '50.00', { tax: [marker('308302')] }),
          line('131-2', '5121', 'credit', '50.00'),
        ],
      },
      {
        id: '132',
        date: day(16),
        description: 'Factura F-132',
        lines: [
          line('132-1', '628', 'debit', '200.00', { tax: [vat('301104', '200.00', '42.00')] }),
          line('132-2', '4426', 'debit', '42.00'),
          line('132-3', '6022', 'debit', '30.00'),
          line('132-4', supplier.account, 'credit', '272.00', party),
        ],
      },
    );
    if (uncoded.refusal)
      month.transactions.push({
        id: '133',
        date: day(18),
        description: 'Regularizare',
        lines: [line('133-1', '4426', 'debit', '10.00'), line('133-2', '462', 'credit', '10.00')],
      });
  }

  const f102 = purchase({
    id: '2',
    note: '102',
    number: 'F-102',
    date: '2026-02-12',
    supplier: 'F2',
    lines: [{ net: '2000.00', rate: '21' }],
    unpaid: '1210.00',
  });
  bookedPurchase(february, f102, sagaPurchase(dump, f102));
  paid(dump, february, readings, {
    note: '301',
    date: '2026-02-15',
    means: '5121',
    invoices: [
      {
        purchase: f101,
        amount: '1321.00',
        releases: [
          { rate: '21', vat: '210.00' },
          { rate: '11', vat: '11.00' },
        ],
        // With the causes, SAGA's TVAINC no longer matches the note's 4428 lines.
        ...(causes || releaseMismatch ? { tvainc: '220.00' } : {}),
      },
    ],
  });

  if (imports) {
    const agent = (id: string, vatAmount: string) => [
      line(`${id}-v`, '4426', 'debit', vatAmount),
      line(`${id}-a`, '462', 'credit', vatAmount, { tax: [marker('301204')] }),
    ];
    february.transactions.push(
      {
        id: '120',
        date: '2026-02-16',
        description: 'Import servicii, TVA achitată în vamă de comisionar',
        lines: [
          line('120-1', '628', 'debit', '400.00'),
          line('120-2', suppliers.F2.account, 'credit', '400.00', {
            supplier: partyId(suppliers.F2.cui),
          }),
          ...agent('120', '84.00'),
        ],
      },
      {
        id: '121',
        date: '2026-02-18',
        description: 'Import echipament, taxe vamale și TVA achitate de comisionar',
        lines: [
          line('121-1', '2131', 'debit', '1000.00'),
          line('121-2', suppliers.F1.account, 'credit', '1000.00', {
            supplier: partyId(suppliers.F1.cui),
          }),
          line('121-3', '2131', 'debit', '50.00'),
          line('121-4', '446', 'credit', '50.00'),
          ...agent('121', '220.50'),
        ],
      },
    );
  }
  if (taxLineReversal)
    february.transactions.push({
      id: '122',
      date: '2026-02-19',
      description: 'Stornare TVA achitată de comisionar',
      lines: [line('122-1', '462', 'debit', '20.00'), line('122-2', '4426', 'credit', '20.00')],
    });
  if (unionService)
    february.transactions.push({
      id: '125',
      date: '2026-02-23',
      description: 'Factura F-125, servicii din UE, taxare inversă',
      lines: [
        line('125-1', '628', 'debit', '300.00', { tax: [vat('300704', '300.00', '63.00')] }),
        line('125-2', suppliers.F2.account, 'credit', '300.00', {
          supplier: partyId(suppliers.F2.cui),
        }),
        line('125-3', '4426', 'debit', '63.00', { tax: [marker('300704')] }),
        line('125-4', '4427', 'credit', '63.00', { tax: [marker('300704')] }),
      ],
    });
  if (refusedPurchase)
    february.transactions.push({
      id: '126',
      date: '2026-02-25',
      description: 'Factura F-126',
      lines: [
        line('126-1', '628', 'debit', '200.00', { tax: [vat('301104', '200.00', '42.00')] }),
        line('126-2', '4426', 'debit', '42.00', { tax: [marker('308302')] }),
        line('126-3', suppliers.F2.account, 'credit', '242.00', {
          supplier: partyId(suppliers.F2.cui),
        }),
      ],
    });
  if (importMarkedTwice) {
    const euro = { code: 'EUR', amount: '100.00', rate: '5.0000' };
    february.transactions.push({
      id: '124',
      date: '2026-02-17',
      description: 'Import servicii în euro, TVA achitată în vamă de comisionar',
      lines: [
        line('124-1', '628', 'debit', '500.00', { currency: euro }),
        line('124-2', suppliers.F2.account, 'credit', '500.00', {
          currency: euro,
          supplier: partyId(suppliers.F2.cui),
        }),
        line('124-3', '4426', 'debit', '105.00', { tax: [marker('301204')] }),
        line('124-4', '462', 'credit', '105.00', { tax: [marker('301204')] }),
      ],
    });
  }

  if (roundingSplit) {
    // F-111's VAT, 105.47, released whole in February beside F-112's 63.29 under the general
    // rules: 63.29 + 105.47 rounds to one leu more than 63 + 105.
    const f111 = purchase({
      id: '11',
      note: '111',
      number: 'F-111',
      date: '2026-01-20',
      supplier: 'F1',
      lines: [{ net: '502.24', rate: '21' }],
      unpaid: '0.00',
    });
    bookedPurchase(january, f111, sagaPurchase(dump, f111));
    paid(dump, february, readings, {
      note: '305',
      date: '2026-02-22',
      means: '5121',
      invoices: [{ purchase: f111, amount: '607.71', releases: [{ rate: '21', vat: '105.47' }] }],
    });
    const supplier = suppliers.F2;
    february.transactions.push({
      id: '112',
      date: '2026-02-21',
      description: 'Factura F-112',
      lines: [
        line('112-1', '628', 'debit', '301.38', { tax: [vat('301104', '301.38', '63.29')] }),
        line('112-2', '4426', 'debit', '63.29'),
        line('112-3', supplier.account, 'credit', '364.67', { supplier: partyId(supplier.cui) }),
      ],
    });
  }

  if (storno) {
    const f117 = purchase({
      id: '17',
      note: '117',
      number: 'F-117',
      date: '2026-02-24',
      supplier: 'F2',
      lines: [{ net: '400.00', rate: '21' }],
      unpaid: '0.00',
    });
    sagaPurchase(dump, f117);
    const f118 = purchase({
      id: '18',
      note: '118',
      number: 'F-118',
      date: '2026-03-12',
      supplier: 'F2',
      lines: [{ net: '-400.00', rate: '21' }],
      unpaid: '0.00',
    });
    const credit = sagaPurchase(dump, f118);
    dump.NOTE_FACTURI.push({
      ID_NOTA: f118.note,
      ID_FACTURA: f117.id,
      DATA: f118.date,
      SUMA: '484.00',
      TVAINC: '84.00',
      TVA_P: '0.00',
      IS_STORN: '1',
    });
    if (credit.tax !== '-84.00') throw new Error('F-118 cancels F-117 whole.');
  }

  if (roundingSplitMarch) {
    // F-114's VAT, 105.47, released in March beside F-115's 63.29 and the month's other
    // releases at 21% (252.00): 63.29 + 357.47 rounds to one leu more than 63 + 357.
    const f114 = purchase({
      id: '14',
      note: '114',
      number: 'F-114',
      date: '2026-02-20',
      supplier: 'F1',
      lines: [{ net: '502.24', rate: '21' }],
      unpaid: '0.00',
    });
    bookedPurchase(february, f114, sagaPurchase(dump, f114));
    paid(dump, march, readings, {
      note: '306',
      date: '2026-03-22',
      means: '5121',
      invoices: [{ purchase: f114, amount: '607.71', releases: [{ rate: '21', vat: '105.47' }] }],
    });
    const supplier = suppliers.F2;
    march.transactions.push({
      id: '115',
      date: '2026-03-21',
      description: 'Factura F-115',
      lines: [
        line('115-1', '628', 'debit', '301.38', { tax: [vat('301104', '301.38', '63.29')] }),
        line('115-2', '4426', 'debit', '63.29'),
        line('115-3', supplier.account, 'credit', '364.67', { supplier: partyId(supplier.cui) }),
      ],
    });
  }

  const f103 = purchase({
    id: '3',
    note: '103',
    number: 'F-103',
    date: '2026-03-05',
    supplier: 'F1',
    lines: [{ net: '500.00', rate: '11' }],
    unpaid: '0.00',
  });
  bookedPurchase(march, f103, sagaPurchase(dump, f103));
  const f108 = purchase({
    id: '8',
    note: '108',
    number: 'F-108',
    date: '2026-03-08',
    supplier: 'F1',
    lines: [
      { net: '200.00', rate: '21' },
      { net: '100.00', rate: '11' },
    ],
    unpaid: '0.00',
  });
  bookedPurchase(march, f108, sagaPurchase(dump, f108));
  paid(dump, march, readings, {
    note: '302',
    date: '2026-03-10',
    means: '5311',
    invoices: [{ purchase: f102, amount: '1210.00', releases: [{ rate: '21', vat: '210.00' }] }],
  });
  // One bank note pays two invoices: SAGA's TVAINC of each splits its 4428 lines. With the
  // causes, F-103's TVAINC no longer adds up to them.
  paid(dump, march, readings, {
    note: '303',
    date: '2026-03-25',
    means: '5121',
    invoices: [
      {
        purchase: f103,
        amount: '555.00',
        releases: [{ rate: '11', vat: '55.00' }],
        ...(causes ? { tvainc: '50.00' } : {}),
      },
      {
        purchase: f108,
        amount: '353.00',
        releases: [
          { rate: '21', vat: '42.00' },
          { rate: '11', vat: '11.00' },
        ],
      },
    ],
  });

  if (sameRate) {
    // Two expense lines of one rate: the booking note's two 301305 blocks are one category of
    // the invoice, which one 4428 line of the payment releases.
    const f110 = purchase({
      id: '10',
      note: '110',
      number: 'F-110',
      date: '2026-02-20',
      supplier: 'F2',
      lines: [
        { net: '300.00', rate: '21' },
        { net: '500.00', rate: '21' },
      ],
      unpaid: sameRate === 'paid' ? '0.00' : '484.00',
    });
    bookedPurchase(february, f110, sagaPurchase(dump, f110));
    paid(dump, march, readings, {
      note: '304',
      date: '2026-03-27',
      means: '5121',
      invoices: [
        {
          purchase: f110,
          amount: sameRate === 'paid' ? '968.00' : '484.00',
          releases: [{ rate: '21', vat: sameRate === 'paid' ? '168.00' : '84.00' }],
        },
      ],
    });
  }

  if (causes) {
    // One note books two invoices: SAGA cannot tell them apart, D406 links both.
    const f104 = purchase({
      id: '4',
      note: '104',
      number: 'F-104',
      date: '2026-03-15',
      supplier: 'F1',
      lines: [{ net: '100.00', rate: '21' }],
      unpaid: '121.00',
    });
    const f105 = purchase({ ...f104, id: '5', number: 'F-105', supplier: 'F2', unpaid: '121.00' });
    const shared = [f104, f105].map((item) => ({ item, saga: sagaPurchase(dump, item) }));
    const one: Month = { transactions: [], purchaseInvoices: [], salesInvoices: [], payments: [] };
    for (const { item, saga } of shared) bookedPurchase(one, item, saga);
    march.transactions.push({
      ...one.transactions[0]!,
      description: 'Facturi F-104 și F-105',
      lines: one.transactions.flatMap((transaction, index) =>
        transaction.lines.map((item) => ({ ...item, id: `${item.id}-${index}` })),
      ),
    });
    march.purchaseInvoices.push(...one.purchaseInvoices);
    // SAGA books F-106 under another document number: no booking note is found for it.
    const f106 = purchase({
      id: '6',
      note: '106',
      number: 'F-106',
      date: '2026-03-18',
      supplier: 'F2',
      lines: [{ net: '300.00', rate: '21' }],
      unpaid: '363.00',
    });
    bookedPurchase(march, f106, sagaPurchase(dump, f106, 'ALT-106'));
    // The note's VAT is not the invoice's: D406 books 380.00 + 79.80 of a 400.00 + 84.00 invoice.
    const f107 = purchase({
      id: '7',
      note: '107',
      number: 'F-107',
      date: '2026-03-20',
      supplier: 'F1',
      lines: [{ net: '400.00', rate: '21' }],
      unpaid: '484.00',
    });
    bookedPurchase(march, f107, sagaPurchase(dump, f107), () => ({ base: '380.00', vat: '79.80' }));
  }

  if (deferredAnalytic) {
    for (const month of months)
      for (const transaction of month.transactions)
        for (const item of transaction.lines)
          if (item.account === '4428') item.account = deferredAccount;
    if (openingBalances['4428'] !== undefined) {
      openingBalances[deferredAccount] = openingBalances['4428'];
      delete openingBalances['4428'];
    }
  }

  // Each month opens with the previous month's closing.
  const models: D406[] = [];
  const balances = { ...openingBalances };
  const partners = { ...partnerOpenings };
  for (const [index, month] of months.entries()) {
    models.push(model(index + 1, { ...balances }, { ...partners }, month, chart));
    for (const transaction of month.transactions)
      for (const item of transaction.lines) {
        const signed = item.side === 'debit' ? item.amount : `-${item.amount}`;
        balances[item.account] = sum([balances[item.account] ?? '0.00', signed]);
        const party = item.supplier ?? item.customer;
        if (party) partners[party] = sum([partners[party] ?? '0.00', signed]);
      }
  }
  const filings = models.map((value) => {
    const xml = new TextEncoder().encode(writeD406(value));
    return {
      filed: readD406(xml),
      xml,
      sha256: createHash('sha256').update(xml).digest('hex'),
    };
  });
  // The writer refuses 000000 as a VAT code: SAGA's marks are added to the read model, on the
  // lines of 6022.
  if (uncoded)
    for (const transaction of filings[uncoded.month - 1]!.filed.generalLedgerEntries.journals[0]!
      .transactions)
      if (transaction.id === '130' || transaction.id === '132')
        for (const item of transaction.lines)
          if (item.account === '6022') item.tax = [{ type: '300', code: '000000', amount: '0.00' }];
  return {
    filings,
    writeDump: (folder) => writeDump(folder, dump),
    purchases,
    readings: {
      schemaVersion: 1,
      statedBy: 'Laborator',
      transactions: readings.map((item) => ({
        kind: 'tax-line-unexplained' as const,
        reference: `${item.month}-01/J/${item.note}`,
        line: item.line,
        taxCode: item.taxCode,
        reason: 'Linia 4426 înregistrează TVA devenită exigibilă la plata facturii.',
        statedBy: 'Laborator',
      })),
      accept: [],
      accounts: [],
      profile: [],
    },
  };
}

function partner(code: string, item: { cui: string; name: string; account: string }): Row {
  return {
    COD: code,
    DENUMIRE: item.name,
    ANALITIC: item.account,
    C_SAFT: partyId(item.cui),
    COD_FISCAL: `RO${item.cui}`,
    TARA: 'RO',
  };
}

function model(
  month: number,
  opening: Record<string, string>,
  partners: Record<string, string>,
  rest: Month,
  chart: Record<string, string>,
): D406 {
  return {
    type: 'L',
    period: { year: 2026, month },
    created: `2026-0${month + 1}-10`,
    software: { company: 'Sintetic', name: 'Sintetic', version: '1' },
    company: {
      cui: companyCui,
      name: 'Reluare Sintetică SRL',
      address: {
        street: 'Str. Inventată',
        number: '1',
        city: 'Galați',
        county: 'RO-GL',
        country: 'RO',
      },
      contact: { firstName: 'Ana', lastName: 'Sintetic', phone: '0200000000' },
      ibans: ['RO49AAAA1B31007593840000'],
      vatRegime: '100010',
    },
    accounts: Object.entries(chart).map(([code, description]) => ({
      code,
      description,
      opening: opening[code] ?? '0',
    })),
    customers: Object.values(customers).map((item) => ({
      id: partyId(item.cui),
      name: item.name,
      address: { city: 'București', county: 'RO-B', country: 'RO' },
      account: item.account,
      opening: partners[partyId(item.cui)] ?? '0',
    })),
    suppliers: Object.values(suppliers).map((item) => ({
      id: partyId(item.cui),
      name: item.name,
      address: { city: 'Brăila', county: 'RO-BR', country: 'RO' },
      account: item.account,
      opening: partners[partyId(item.cui)] ?? '0',
    })),
    products: [{ code: 'SRV', description: 'Servicii', kind: 'services', unit: 'E48' }],
    journals: [
      { id: 'J', description: 'Registru jurnal', type: 'J', transactions: rest.transactions },
    ],
    salesInvoices: rest.salesInvoices,
    purchaseInvoices: rest.purchaseInvoices,
    payments: rest.payments,
  };
}

/** A SAGA dump as the export writes it: `schema.json` naming each table's columns and rows,
 * and one `<TABLE>.jsonl` per table. */
async function writeDump(folder: string, dump: Dump) {
  await mkdir(folder, { recursive: true });
  const tables = Object.entries(dump).map(([name, rows]) => ({
    name,
    rowCount: rows.length,
    columns: [...new Set(rows.flatMap((row) => Object.keys(row)))].map((column) => ({
      name: column,
    })),
  }));
  await writeFile(join(folder, 'schema.json'), `${JSON.stringify({ tables }, null, 2)}\n`);
  for (const [name, rows] of Object.entries(dump))
    await writeFile(
      join(folder, `${name}.jsonl`),
      rows.map((row) => `${JSON.stringify(row)}\n`).join(''),
    );
}
