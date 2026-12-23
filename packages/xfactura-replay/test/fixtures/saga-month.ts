/*
 * A synthetic SAGA dump of one month (September 2026) for the month driver: the document and
 * journal tables `readSagaDocuments` reads, the account and partner tables `readSagaDump` reads
 * and the company's SOCIET row, in the dump script's layout (`schema.json` and one
 * `<TABLE>.jsonl` per table); and the company's synthetic D406 for August and September in a
 * corpus with its manifest, with the mapping the proposer gives them. Every company, partner,
 * number and amount is invented; the tax ids, CNPs and IBANs only carry a valid control digit.
 */
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chartAmendments, referenceChart } from 'xfactura-core/ro/chart';
import { d406PartyId, writeD406, type D406, type D406Line } from 'xfactura-core/ro/saft/d406';
import { readD406 } from 'xfactura-core/ro/saft/read';
import { add } from '../../src/compare/decimal';
import { proposeMapping } from '../../src/mapping/propose';

type Row = Record<string, string | null>;

/** The company the dump belongs to, as an assumptions file states it. */
export const syntheticCompany = { name: 'Companie Sintetică SRL', cui: '90000014' };

/** The company's IBANs, as SOCIET holds them in C1 and C2. */
export const syntheticIbans = { C1: 'RO61SINT0000000000000001', C2: 'RO15INVT0000000000000002' };

/** SOCIET's one row: the code with RO and a space, the name as SAGA writes it. */
const society: Row = {
  CODF_S: `RO ${syntheticCompany.cui}`,
  DENUMIRE: 'COMPANIE SINTETICĂ S.R.L.',
  C1: syntheticIbans.C1,
  B1: 'Banca Sintetică',
  C2: syntheticIbans.C2,
  B2: 'Banca Inventată',
};

const suppliers: Row[] = [
  partner('F01', 'Furnizor Sintetic Unu SRL', '401.00001', 'RO90000022'),
  partner('F02', 'Furnizor Sintetic Doi SRL', '401.00002', '90000030'),
  partner('F03', 'Furnizor TVA la Încasare SRL', '401.00003', 'RO90000049'),
  partner('F04', 'Furnizor Storno SRL', '401.00004', 'RO90000057'),
  partner('F05', 'Furnizor Fără Cod SRL', '401.00005', null),
  partner('F06', 'Furnizor Sintetic Șase SRL', '401.00006', 'RO90000065'),
];
const customers: Row[] = [
  partner('C01', 'Client Servicii SRL', '4111.00001', 'RO90000090'),
  partner('C02', 'Client Produse SRL', '4111.00002', 'RO90000103'),
  // People: a valid CNP, SAGA's thirteen zeros of an unidentified individual, and thirteen
  // digits that are no CNP.
  partner('C03', 'Ion Sintetic', '4111.00003', '1800101400016'),
  partner('C04', 'Persoană neidentificată', '4111.00004', '0000000000000'),
  partner('C05', 'Maria Sintetic', '4111.00005', '1234567890123'),
];

/** Every partner's name and the company's as SOCIET writes it: none may reach stdout. */
export const partnerNames = [...suppliers, ...customers]
  .map((row) => row.DENUMIRE!)
  .concat(['COMPANIE SINTETICĂ S.R.L.', 'Furnizor Dublat SRL', 'Furnizor Dublat Doi SRL']);

function partner(code: string, name: string, account: string, taxId: string | null): Row {
  return {
    COD: code,
    DENUMIRE: name,
    ANALITIC: account,
    C_SAFT: null,
    COD_FISCAL: taxId,
    TARA: 'RO',
    ADRESA: `Str. Inventată nr. ${code.slice(1)}`,
    LOCALITATE: 'Galați',
    COD_POST: '800001',
  };
}

/**
 * SAGA's balances at the year's start, debit positive. As in a real dump, CONTURI repeats each
 * one in DEB_PREC and CRED_PREC; only 5125.01's PREC (`before`) differs from its INIT, so SAGA's
 * books give no balance of it. With the journal's rows of August they are the accounts' balances
 * at the end of August, which the August filing states for every account it holds itself.
 */
const yearOpenings: Record<string, { initial: string; before?: string }> = {
  '1012': { initial: '-3502.00' },
  '4423': { initial: '-100.00' },
  '4428': { initial: '30.00' },
  '5121.01': { initial: '2000.00' },
  '5121.02': { initial: '500.00' },
  '5125.01': { initial: '75.00', before: '60.00' },
  '5311': { initial: '1050.00' },
};
const sides = (net: string | undefined) =>
  net === undefined
    ? ['0.00', '0.00']
    : net.startsWith('-')
      ? ['0.00', net.slice(1)]
      : [net, '0.00'];
const chartRow = (code: string, name: string | null): Row => {
  const [debit, credit] = sides(yearOpenings[code]?.initial);
  const [debitBefore, creditBefore] = sides(
    yearOpenings[code]?.before ?? yearOpenings[code]?.initial,
  );
  return {
    CONT: code,
    DENUMIRE: name,
    DEB_INIT: debit!,
    CRED_INIT: credit!,
    DEB_PREC: debitBefore!,
    CRED_PREC: creditBefore!,
  };
};

const accounts: Row[] = [
  ...suppliers.map((row) => chartRow(row.ANALITIC!, row.DENUMIRE)),
  ...customers.map((row) => chartRow(row.ANALITIC!, row.DENUMIRE)),
  ...(
    [
      ['1012', 'Capital subscris vărsat'],
      ['4423', 'TVA de plată'],
      ['4426', 'TVA deductibilă'],
      ['4427', 'TVA colectată'],
      ['531', 'Casa'],
      ['4428', 'TVA neexigibilă'],
      ['5121', 'Conturi la bănci în lei'],
      ['5121.01', 'Cont curent la Banca Sintetică'],
      ['5121.02', 'Cont curent la Banca Inventată'],
      ['5121.03', 'Cont de card'],
      ['5125', 'Sume în curs de decontare'],
      ['5125.01', 'Încasări prin card în curs de decontare'],
      ['5311', 'Casa în lei'],
      ['581', 'Viramente interne'],
      ['6022', 'Cheltuieli privind combustibilii'],
      ['6028', 'Cheltuieli privind alte materiale consumabile'],
      ['628', 'Alte cheltuieli cu serviciile executate de terți'],
      ['627', 'Cheltuieli cu serviciile bancare'],
      ['628.01', 'Servicii de curățenie'],
      ['701', 'Venituri din vânzarea produselor finite'],
      ['7015', 'Venituri din vânzarea produselor finite'],
      ['704', 'Venituri din servicii prestate'],
      ['766', 'Venituri din dobânzi'],
    ] as const
  ).map(([code, name]) => chartRow(code, name)),
];

type Line = {
  account: string;
  rate: string;
  net: string;
  vat: string;
  total: string;
  text?: string;
};
type Invoice = {
  id: string;
  number: string;
  partner: string;
  date: string;
  documentDate?: string;
  cashVat?: boolean;
  tip?: string;
  base: string;
  vat: string;
  total: string;
  unpaid: string;
  lines: Line[];
};

const partnerAccount = (code: string) =>
  [...suppliers, ...customers].find((row) => row.COD === code)!.ANALITIC!;

function header(direction: 'purchase' | 'sale', invoice: Invoice): Row {
  const common = {
    COD: invoice.partner,
    DENUMIRE: [...suppliers, ...customers].find((row) => row.COD === invoice.partner)!.DENUMIRE,
    TVAI: invoice.cashVat ? '1' : '0',
    DATA: invoice.date,
    SCADENT: null,
    BAZA_TVA: invoice.base,
    TVA: invoice.vat,
    TOTAL: invoice.total,
    NEACHITAT: invoice.unpaid,
    TIP: invoice.tip ?? '',
    DATA_DOC: invoice.documentDate ?? null,
  };
  return direction === 'purchase'
    ? {
        ID_INTRARE: invoice.id,
        NR_NIR: invoice.id,
        NR_INTRARE: invoice.number,
        ...common,
        CONT_FUR: partnerAccount(invoice.partner),
        TIP_O: '001',
      }
    : {
        ID_IESIRE: invoice.id,
        NR_IESIRE: invoice.number,
        ...common,
        CONT_CLI: partnerAccount(invoice.partner),
        TIP_O: '007',
      };
}

function lines(direction: 'purchase' | 'sale', invoice: Invoice): Row[] {
  return invoice.lines.map((line, index) => ({
    ID_U: `${invoice.id}${index + 1}`,
    [direction === 'purchase' ? 'ID_INTRARE' : 'ID_IESIRE']: invoice.id,
    DENUMIRE: line.text ?? 'Articol sintetic',
    UM: 'BUC',
    TVA_ART: line.rate,
    CANTITATE: '1.000',
    PRET_UNITAR: line.net,
    VALOARE: line.net,
    TVA_DED: line.vat,
    TOTAL: line.total,
    CONT: line.account,
    DISCOUNT: '0.00',
    ...(direction === 'purchase' ? { TIP_DED: '' } : {}),
  }));
}

export type JournalRow = [debit: string, credit: string, amount: string];

/** SAGA pads the treasury accounts of its journal rows: `'5311   '`. */
const padded = (account: string) => (account.startsWith('5') ? account.padEnd(10) : account);

/** A REGISTRU note: its rows on one date under one document number. */
function note(id: string, date: string, ndp: string, felD: string, rows: JournalRow[]): Row[] {
  return rows.map(([debit, credit, amount]) => ({
    ID_NOTA: id,
    CONT_D: padded(debit),
    CONT_C: padded(credit),
    SUMA: amount,
    COD_VALUTA: '',
    CURS: null,
    DATA: date,
    NDP: ndp,
    FEL_D: felD,
    TIP_TAXA_D: '',
    COD_TAXA_D: '',
    TIP_TAXA_C: '',
    COD_TAXA_C: '',
  }));
}

/** A REGISTRU note a test adds to a variant of the month (`writeMonthDump`'s `change`). */
export const registruNote = note;

/** A booking note as SAGA writes one for a purchase: expense and VAT against the supplier. */
function purchaseNote(id: string, invoice: Invoice, rows?: JournalRow[]): Row[] {
  const supplier = partnerAccount(invoice.partner);
  return note(
    id,
    invoice.date,
    invoice.number,
    'Intrari',
    rows ??
      invoice.lines.flatMap((line): JournalRow[] => [
        [line.account, supplier, line.net],
        ...(line.vat !== '0.00'
          ? [[invoice.cashVat ? '4428' : '4426', supplier, line.vat] as JournalRow]
          : []),
      ]),
  );
}

function saleNote(id: string, invoice: Invoice): Row[] {
  const customer = partnerAccount(invoice.partner);
  return note(
    id,
    invoice.date,
    invoice.number,
    'Iesiri',
    invoice.lines.flatMap((line): JournalRow[] => [
      [customer, line.account, line.net],
      [customer, '4427', line.vat],
    ]),
  );
}

/** A NOTE_FACTURI row: the note settles `amount` of the invoice. */
function settles(
  noteId: string,
  invoiceId: string,
  date: string,
  amount: string,
  storno = false,
): Row {
  return {
    ID_NOTA: noteId,
    ID_FACTURA: invoiceId,
    DATA: date,
    SUMA: amount,
    TVAINC: '0.00',
    TVA_P: '0.00',
    IS_STORN: storno ? '1' : '0',
  };
}

const line = (account: string, rate: string, net: string, vat: string, total: string): Line => ({
  account,
  rate,
  net,
  vat,
  total,
});

/** The month's purchases, by what each one tests; SAGA leaves DATA_DOC empty on all but the
 * first, as on every invoice of a real dump. */
export const purchases = {
  /** At 21% on 6022, booked as the engine books it; DATA_DOC set, so it is the date. */
  standard: {
    id: '1001',
    number: 'FA-101',
    partner: 'F01',
    date: '2026-09-03',
    documentDate: '2026-09-02',
    base: '100.00',
    vat: '21.00',
    total: '121.00',
    unpaid: '121.00',
    lines: [line('6022', '21', '100.00', '21.00', '121.00')],
  },
  /** Lines at 21%, 11% and 0%. */
  multiRate: {
    id: '1002',
    number: 'FB-202',
    partner: 'F02',
    date: '2026-09-04',
    base: '180.00',
    vat: '26.50',
    total: '206.50',
    unpaid: '206.50',
    lines: [
      line('6022', '21', '100.00', '21.00', '121.00'),
      line('6028', '11', '50.00', '5.50', '55.50'),
      line('628', '0', '30.00', '0.00', '30.00'),
    ],
  },
  /** From a supplier under VAT on collection, paid in cash in the month. */
  cashVat: {
    id: '1003',
    number: 'FC-303',
    partner: 'F03',
    date: '2026-09-05',
    cashVat: true,
    base: '200.00',
    vat: '42.00',
    total: '242.00',
    unpaid: '0.00',
    lines: [line('6022', '21', '200.00', '42.00', '242.00')],
  },
  /** The original of the storno invoice below. */
  original: {
    id: '1004',
    number: 'FD-404',
    partner: 'F04',
    date: '2026-09-06',
    base: '100.00',
    vat: '21.00',
    total: '121.00',
    unpaid: '60.50',
    lines: [line('6022', '21', '100.00', '21.00', '121.00')],
  },
  /** A negative invoice whose original the dump links. */
  storno: {
    id: '1005',
    number: 'FD-405',
    partner: 'F04',
    date: '2026-09-20',
    base: '-50.00',
    vat: '-10.50',
    total: '-60.50',
    unpaid: '0.00',
    lines: [line('6022', '21', '-50.00', '-10.50', '-60.50')],
  },
  /** A negative invoice whose original is not in the dump. */
  stornoWithoutOriginal: {
    id: '1006',
    number: 'FE-506',
    partner: 'F06',
    date: '2026-09-21',
    base: '-25.00',
    vat: '-5.25',
    total: '-30.25',
    unpaid: '-30.25',
    lines: [line('6022', '21', '-25.00', '-5.25', '-30.25')],
  },
  /** A zero-total invoice SAGA booked no note for. */
  zeroTotal: {
    id: '1007',
    number: 'FA-107',
    partner: 'F01',
    date: '2026-09-08',
    base: '0.00',
    vat: '0.00',
    total: '0.00',
    unpaid: '0.00',
    lines: [line('6022', '21', '0.00', '0.00', '0.00')],
  },
  /** Two REGISTRU notes could each be its booking. */
  ambiguousBooking: {
    id: '1008',
    number: 'FA-108',
    partner: 'F01',
    date: '2026-09-09',
    base: '10.00',
    vat: '2.10',
    total: '12.10',
    unpaid: '12.10',
    lines: [line('6022', '21', '10.00', '2.10', '12.10')],
  },
  /** SAGA `TIP` C, paid in cash in full. */
  tipC: {
    id: '1009',
    number: 'BF-909',
    partner: 'F02',
    date: '2026-09-12',
    tip: 'C',
    base: '50.00',
    vat: '10.50',
    total: '60.50',
    unpaid: '0.00',
    lines: [line('6022', '21', '50.00', '10.50', '60.50')],
  },
  /** On an analytic of 628, paid in cash in part and in part by bank, on an account whose
   * statement does not reach the filed balance. */
  paidInPart: {
    id: '1010',
    number: 'FF-610',
    partner: 'F06',
    date: '2026-09-10',
    base: '300.00',
    vat: '63.00',
    total: '363.00',
    unpaid: '63.00',
    lines: [line('628.01', '21', '300.00', '63.00', '363.00')],
  },
  /** Its note books another expense account than its line names. */
  otherExpense: {
    id: '1011',
    number: 'FA-111',
    partner: 'F01',
    date: '2026-09-14',
    base: '100.00',
    vat: '21.00',
    total: '121.00',
    unpaid: '121.00',
    lines: [line('6022', '21', '100.00', '21.00', '121.00')],
  },
  /** Its note deducts half the VAT and books the other half on the expense. */
  vatSplit: {
    id: '1012',
    number: 'FA-112',
    partner: 'F01',
    date: '2026-09-15',
    base: '100.00',
    vat: '21.00',
    total: '121.00',
    unpaid: '121.00',
    lines: [line('6022', '21', '100.00', '21.00', '121.00')],
  },
  /** From a supplier whose row has no tax id. */
  noTaxId: {
    id: '1013',
    number: 'FG-713',
    partner: 'F05',
    date: '2026-09-16',
    base: '40.00',
    vat: '8.40',
    total: '48.40',
    unpaid: '48.40',
    lines: [line('6022', '21', '40.00', '8.40', '48.40')],
  },
  /** Booked in August under VAT on collection, paid in cash in September against its opening
   * item: SAGA's note releases its VAT, which the opening carries without it. */
  earlier: {
    id: '1014',
    number: 'FA-114',
    partner: 'F01',
    date: '2026-08-20',
    cashVat: true,
    base: '20.00',
    vat: '4.20',
    total: '24.20',
    unpaid: '0.00',
    lines: [line('6022', '21', '20.00', '4.20', '24.20')],
  },
  /** Booked in August, paid by bank in September with the bank's fee. */
  earlierByBank: {
    id: '1016',
    number: 'FB-216',
    partner: 'F02',
    date: '2026-08-25',
    base: '500.00',
    vat: '105.00',
    total: '605.00',
    unpaid: '0.00',
    lines: [line('628', '21', '500.00', '105.00', '605.00')],
  },
  /** Booked in August, credited in part in September. */
  earlierCredited: {
    id: '1017',
    number: 'FD-417',
    partner: 'F04',
    date: '2026-08-28',
    base: '200.00',
    vat: '42.00',
    total: '242.00',
    unpaid: '121.00',
    lines: [line('6022', '21', '200.00', '42.00', '242.00')],
  },
  /** The September storno invoice of August's invoice above. */
  creditOfEarlier: {
    id: '1018',
    number: 'FD-418',
    partner: 'F04',
    date: '2026-09-22',
    base: '-100.00',
    vat: '-21.00',
    total: '-121.00',
    unpaid: '0.00',
    lines: [line('6022', '21', '-100.00', '-21.00', '-121.00')],
  },
  /** Booked in August and unpaid, its VAT not the base at the rate: its document does not
   * reconcile, so its item opens without it. */
  earlierInconsistent: {
    id: '1019',
    number: 'FA-119',
    partner: 'F01',
    date: '2026-08-22',
    base: '100.00',
    vat: '19.00',
    total: '119.00',
    unpaid: '119.00',
    lines: [line('6022', '21', '100.00', '19.00', '119.00')],
  },
} satisfies Record<string, Invoice>;

/** The month's sales. */
export const sales = {
  /** Services on 704, paid by bank on the account whose statement reaches the filed balance. */
  services: {
    id: '2001',
    number: 'XF-0001',
    partner: 'C01',
    date: '2026-09-07',
    base: '1000.00',
    vat: '210.00',
    total: '1210.00',
    unpaid: '0.00',
    lines: [line('704', '21', '1000.00', '210.00', '1210.00')],
  },
  /** Products on 7015, paid in cash: the money the month's cash payments take. */
  products: {
    id: '2002',
    number: 'XF-0002',
    partner: 'C02',
    date: '2026-09-01',
    base: '4000.00',
    vat: '840.00',
    total: '4840.00',
    unpaid: '0.00',
    lines: [line('7015', '21', '4000.00', '840.00', '4840.00')],
  },
  /** Products on the synthetic 701, paid by bank on an account the assumptions map to no IBAN. */
  synthetic701: {
    id: '2003',
    number: 'XF-0003',
    partner: 'C02',
    date: '2026-09-11',
    base: '100.00',
    vat: '21.00',
    total: '121.00',
    unpaid: '0.00',
    lines: [line('701', '21', '100.00', '21.00', '121.00')],
  },
  /** To a person with a valid CNP. */
  person: {
    id: '2004',
    number: 'XF-0004',
    partner: 'C03',
    date: '2026-09-16',
    base: '100.00',
    vat: '21.00',
    total: '121.00',
    unpaid: '121.00',
    lines: [line('704', '21', '100.00', '21.00', '121.00')],
  },
  /** To SAGA's unidentified individual. */
  unidentified: {
    id: '2005',
    number: 'XF-0005',
    partner: 'C04',
    date: '2026-09-17',
    base: '50.00',
    vat: '10.50',
    total: '60.50',
    unpaid: '60.50',
    lines: [line('704', '21', '50.00', '10.50', '60.50')],
  },
  /** To a partner whose thirteen digits are no CNP. */
  invalidCnp: {
    id: '2006',
    number: 'XF-0006',
    partner: 'C05',
    date: '2026-09-18',
    base: '10.00',
    vat: '2.10',
    total: '12.10',
    unpaid: '12.10',
    lines: [line('704', '21', '10.00', '2.10', '12.10')],
  },
  /** Booked in August to the person with a valid CNP and unpaid. */
  earlierPerson: {
    id: '2011',
    number: 'XF-0011',
    partner: 'C03',
    date: '2026-08-18',
    base: '50.00',
    vat: '10.50',
    total: '60.50',
    unpaid: '60.50',
    lines: [line('704', '21', '50.00', '10.50', '60.50')],
  },
  /** Booked in August and unpaid: the filed balance of its customer is larger, by an amount no
   * invoice explains. */
  earlierUnpaid: {
    id: '2010',
    number: 'XF-0010',
    partner: 'C01',
    date: '2026-08-15',
    base: '250.00',
    vat: '52.50',
    total: '302.50',
    unpaid: '302.50',
    lines: [line('704', '21', '250.00', '52.50', '302.50')],
  },
} satisfies Record<string, Invoice>;

function tables(withSociety: boolean): Record<string, Row[]> {
  const p = purchases;
  const s = sales;
  const allPurchases = Object.values(p) as Invoice[];
  const allSales = Object.values(s) as Invoice[];
  return {
    ...(withSociety ? { SOCIET: [society] } : {}),
    CONTURI: accounts,
    FURNIZORI: suppliers,
    CLIENTI: customers,
    INTRARI: allPurchases.map((invoice) => header('purchase', invoice)),
    INTR_DET: allPurchases.flatMap((invoice) => lines('purchase', invoice)),
    IESIRI: allSales.map((invoice) => header('sale', invoice)),
    IES_DET: allSales.flatMap((invoice) => lines('sale', invoice)),
    NOTE_FACTURI: [
      settles('9003', p.cashVat.id, '2026-09-15', '242.00'),
      settles('8005', p.original.id, '2026-09-20', '60.50', true),
      settles('9009', p.tipC.id, '2026-09-12', '60.50'),
      settles('9010', p.paidInPart.id, '2026-09-18', '200.00'),
      settles('9014', p.earlier.id, '2026-09-05', '24.20'),
      settles('9101', s.services.id, '2026-09-25', '1210.00'),
      settles('9102', s.products.id, '2026-09-01', '4840.00'),
      settles('9201', p.earlierByBank.id, '2026-09-10', '605.00'),
      settles('9204', p.paidInPart.id, '2026-09-12', '100.00'),
      settles('9205', s.synthetic701.id, '2026-09-26', '121.00'),
      settles('8018', p.earlierCredited.id, '2026-09-22', '121.00', true),
    ],
    REGISTRU: [
      ...purchaseNote('8001', p.standard),
      ...purchaseNote('8002', p.multiRate),
      ...purchaseNote('8003', p.cashVat),
      ...purchaseNote('8004', p.original),
      ...purchaseNote('8005', p.storno),
      ...purchaseNote('8006', p.stornoWithoutOriginal),
      ...purchaseNote('8008', p.ambiguousBooking),
      ...purchaseNote('8009', p.ambiguousBooking),
      ...purchaseNote('8010', p.tipC),
      ...purchaseNote('8011', p.paidInPart),
      ...purchaseNote('8012', p.otherExpense, [
        ['6028', '401.00001', '100.00'],
        ['4426', '401.00001', '21.00'],
      ]),
      ...purchaseNote('8013', p.vatSplit, [
        ['6022', '401.00001', '110.50'],
        ['4426', '401.00001', '10.50'],
      ]),
      ...purchaseNote('8014', p.noTaxId),
      ...purchaseNote('8015', p.earlier),
      ...purchaseNote('8016', p.earlierByBank),
      ...purchaseNote('8017', p.earlierCredited),
      ...purchaseNote('8018', p.creditOfEarlier),
      ...purchaseNote('8019', p.earlierInconsistent),
      // August's last day: cash put in the card account.
      ...note('8099', '2026-08-31', 'DN-0099', 'Registru casa', [['5121.03', '5311', '50.00']]),
      ...saleNote('8101', s.services),
      ...saleNote('8102', s.products),
      ...saleNote('8103', s.synthetic701),
      ...saleNote('8104', s.person),
      ...saleNote('8105', s.unidentified),
      ...saleNote('8106', s.invalidCnp),
      ...saleNote('8110', s.earlierUnpaid),
      ...saleNote('8111', s.earlierPerson),
      ...note('9003', '2026-09-15', 'DP-0003', 'Registru casa', [
        ['401.00003', '5311', '242.00'],
        ['4426', '4428', '42.00'],
      ]),
      ...note('9009', '2026-09-12', 'DP-0009', 'Registru casa', [['401.00002', '5311', '60.50']]),
      ...note('9010', '2026-09-18', 'DP-0010', 'Registru casa', [['401.00006', '5311', '200.00']]),
      // August's invoice under VAT on collection: its VAT is exigible when paid.
      ...note('9014', '2026-09-05', 'DP-0014', 'Registru casa', [
        ['401.00001', '5311', '24.20'],
        ['4426', '4428', '4.20'],
      ]),
      ...note('9101', '2026-09-25', 'OP-77', 'Extras banca', [
        ['5121.01', '4111.00001', '1210.00'],
      ]),
      ...note('9102', '2026-09-01', 'CH-0001', 'Registru casa', [
        ['5311', '4111.00002', '4840.00'],
      ]),
      ...note('9201', '2026-09-10', 'OP-201', 'Extras banca', [
        ['401.00002', '5121.01', '605.00'],
        ['627', '5121.01', '5.00'],
      ]),
      ...note('9203', '2026-09-28', 'EX-203', 'Extras banca', [['5121.01', '766', '1.00']]),
      ...note('9204', '2026-09-12', 'OP-204', 'Extras banca', [['401.00006', '5121.02', '100.00']]),
      ...note('9205', '2026-09-26', 'OP-205', 'Extras banca', [
        ['5121.03', '4111.00002', '121.00'],
      ]),
      // Cash withdrawn from the bank through 581: the bank's side and the cash desk's.
      ...note('9061', '2026-09-19', 'RT-61', 'Extras banca', [['581', '5121.01', '500.00']]),
      ...note('9062', '2026-09-19', 'DI-62', 'Registru casa', [['5311', '581', '500.00']]),
    ],
  };
}

/** A dump's tables, by name, as `writeMonthDump` writes them. */
export type MonthTables = Record<string, Row[]>;

/** Writes the dump into `folder`: `schema.json` naming each table's columns and row count;
 * `change` edits the tables first (a variant of the month). */
export async function writeMonthDump(
  folder: string,
  withSociety = true,
  change: (data: MonthTables) => void = () => {},
): Promise<void> {
  await mkdir(folder, { recursive: true });
  // A copy: the tables share the module's rows, which a change must leave as they are.
  const data = structuredClone(tables(withSociety));
  change(data);
  const schema = {
    tables: Object.entries(data).map(([name, rows]) => ({
      name,
      rowCount: rows.length,
      columns: [...new Set(rows.flatMap((row) => Object.keys(row)))].map((column) => ({
        name: column,
      })),
    })),
  };
  await writeFile(join(folder, 'schema.json'), `${JSON.stringify(schema, null, 2)}\n`);
  for (const [name, rows] of Object.entries(data))
    await writeFile(
      join(folder, `${name}.jsonl`),
      rows.map((row) => `${JSON.stringify(row)}\n`).join(''),
    );
}

const d406Party = (code: string) => {
  const row = [...suppliers, ...customers].find((item) => item.COD === code)!;
  const id = row.COD_FISCAL!.replace(/^RO/, '');
  return d406PartyId(/^\d{13}$/.test(id) ? { kind: 'person', cnp: id } : { kind: 'ro', cui: id });
};
const d406Line = (
  id: string,
  account: string,
  side: D406Line['side'],
  amount: string,
  extra: Partial<D406Line> = {},
): D406Line => ({ id, account, side, amount, description: `Linia ${id}`, ...extra });

/** The company's books at the end of August, by account, debit positive: every partner's
 * balance is its unpaid August invoices, but C01's, larger by 50.00 than the invoice SAGA leaves
 * unpaid; and VAT not yet exigible on 4428 (4.20 of it FA-114's), which ledger.general cannot
 * open. Every account SAGA books on is at SAGA's own balance. */
export const augustClosing: Record<string, string> = {
  '1012': '-3502.00',
  '401.00001': '-143.20',
  '4111.00002': '0',
  '4111.00003': '60.50',
  '401.00002': '-605.00',
  '401.00004': '-242.00',
  '401.00006': '0',
  '4111.00001': '352.50',
  '4423': '-100.00',
  '4428': '34.20',
  '5121.01': '2000.00',
  '5121.02': '500.00',
  '5121.03': '50.00',
  '5125.01': '75.00',
  '5311': '1000.00',
  '581': '0',
  '6022': '320.00',
  '627': '0',
  '628': '500.00',
  '704': '-300.00',
  '766': '0',
};

/** A VAT code without an amount: a periodic D406 names at least one in its tax table. */
const vatMarker = { type: '300', code: '310344', amount: '0' };

/** August's one transaction, cash put in the card account on its last day; its opening
 * balances are the closing ones without it. */
const augustOpening: Record<string, string> = {
  ...augustClosing,
  '5121.03': '0',
  '5311': '1050.00',
};

/**
 * How the filings hold the treasury accounts: each of SAGA's accounts (`analytic`), or only the
 * synthetics 5121, 5125 and 531, 5121 at SAGA's balances (`synthetic`) or at others on both dates
 * (`synthetic-off`).
 */
export type TreasuryLevel = 'analytic' | 'synthetic' | 'synthetic-off';

/**
 * SAGA's bank accounts as the filings name them at the analytic level: as in a real filing, with
 * numeric ids of their own (AccountID 51211 for SAGA's 5121.01), which the mapping links to
 * SAGA's codes. The cash desk keeps its code, 5311, as a real filing does.
 */
export const filedBankAccounts: Record<string, string> = {
  '5121.01': '5121.1',
  '5121.02': '5121.2',
  '5121.03': '5121.3',
};
const sagaOfFiled = (code: string) =>
  Object.entries(filedBankAccounts).find(([, filed]) => filed === code)?.[0] ?? code;

/** The synthetic a treasury account is filed under at the synthetic level. */
const treasurySynthetic = (code: string) =>
  ['5121', '5125', '531'].find((synthetic) => code.startsWith(synthetic)) ?? code;

/** A balance map with the treasury accounts summed into their synthetics. */
function atSynthetic(balances: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [code, net] of Object.entries(balances)) {
    const filed = treasurySynthetic(code);
    result[filed] = add(result[filed] ?? '0', net)!;
  }
  return result;
}

/**
 * A synthetic D406 of the company. September's journal moves 5121.01 as SAGA's rows do, so its
 * closing balance is what the rows reach; on 5121.02 it pays 50.00 where SAGA's row pays 100.00,
 * and it leaves out the card account's receipt, so the rows do not reach it: unless the filing
 * holds only the synthetics and moves them as SAGA does (`synthetic`).
 */
function filing(month: 8 | 9, level: TreasuryLevel, variant: FilingVariant = {}): D406 {
  const synthetic = level !== 'analytic';
  const exact = level === 'synthetic';
  const code = (account: string) =>
    synthetic ? treasurySynthetic(account) : (filedBankAccounts[account] ?? account);
  const closing = { ...augustClosing, ...variant.august };
  const opening = month === 8 ? { ...augustOpening, ...variant.august } : closing;
  const filed = synthetic
    ? atSynthetic(opening)
    : Object.fromEntries(Object.entries(opening).map(([account, net]) => [code(account), net]));
  // Off by 10.00 from SAGA's banks on both dates, against reserves SAGA does not keep.
  if (!exact && synthetic) {
    filed['5121'] = add(filed['5121']!, '10')!;
    filed['1068'] = '-10';
  }
  const partyOf = (partner: string, account: string) => ({
    id: d406Party(partner),
    name:
      variant.names?.[partner] ??
      [...suppliers, ...customers].find((item) => item.COD === partner)!.DENUMIRE!,
    address: { city: 'Galați', county: 'RO-GL', country: 'RO' },
    account,
    opening: variant.partners?.[partner] ?? filed[account]!,
  });
  const name = (account: string) =>
    accounts.find((row) => row.CONT === sagaOfFiled(account))?.DENUMIRE ?? 'Alte rezerve';
  const line = (
    id: string,
    account: string,
    side: D406Line['side'],
    amount: string,
    extra: Partial<D406Line> = {},
  ) => d406Line(id, code(account), side, amount, extra);
  return {
    type: 'L',
    period: { year: 2026, month },
    created: `2026-${String(month + 1).padStart(2, '0')}-10`,
    software: { company: 'Sintetic', name: 'Sintetic', version: '1' },
    company: {
      cui: syntheticCompany.cui,
      name: syntheticCompany.name,
      address: {
        street: 'Str. Inventată',
        number: '1',
        city: 'Galați',
        county: 'RO-GL',
        country: 'RO',
      },
      contact: { firstName: 'Ana', lastName: 'Sintetic', phone: '0200000000' },
      ibans: [syntheticIbans.C1],
      vatRegime: '100010',
    },
    accounts: Object.entries(filed).map(([account, balance]) => ({
      code: account,
      description: name(account),
      opening: balance,
    })),
    customers: [
      partyOf('C01', '4111.00001'),
      ...(exact && month === 9 ? [partyOf('C02', '4111.00002')] : []),
      partyOf('C03', '4111.00003'),
    ],
    suppliers: [
      partyOf('F01', '401.00001'),
      partyOf('F02', '401.00002'),
      // F03 owes nothing at August's end but in a variant that files a balance for it.
      ...(variant.august?.['401.00003'] ? [partyOf('F03', '401.00003')] : []),
      partyOf('F04', '401.00004'),
      partyOf('F06', '401.00006'),
    ],
    products: [],
    journals:
      month === 8
        ? [
            {
              id: 'J',
              description: 'Registru jurnal',
              type: 'J',
              transactions: [
                {
                  id: 'T0',
                  date: '2026-08-31',
                  description: 'Depunere de numerar',
                  lines: [
                    line('1', '5121.03', 'debit', '50.00'),
                    line('2', '5311', 'credit', '50.00', { tax: [vatMarker] }),
                  ],
                },
              ],
            },
          ]
        : [
            {
              id: 'J',
              description: 'Registru jurnal',
              type: 'J',
              transactions: [
                {
                  id: 'T1',
                  date: '2026-09-10',
                  description: 'Plata FB-216 și comisionul băncii',
                  lines: [
                    line('1', '401.00002', 'debit', '605.00', { supplier: d406Party('F02') }),
                    line('2', '627', 'debit', '5.00'),
                    line('3', '5121.01', 'credit', '610.00'),
                  ],
                },
                {
                  id: 'T2',
                  date: '2026-09-12',
                  description: 'Plata FF-610',
                  lines: [
                    line('4', '401.00006', 'debit', exact ? '100.00' : '50.00', {
                      supplier: d406Party('F06'),
                    }),
                    line('5', '5121.02', 'credit', exact ? '100.00' : '50.00'),
                  ],
                },
                {
                  id: 'T3',
                  date: '2026-09-25',
                  description: 'Încasare XF-0001',
                  lines: [
                    line('6', '5121.01', 'debit', '1210.00'),
                    line('7', '4111.00001', 'credit', '1210.00', {
                      customer: d406Party('C01'),
                    }),
                  ],
                },
                {
                  id: 'T4',
                  date: '2026-09-28',
                  description: 'Dobânda lunii',
                  lines: [
                    line('8', '5121.01', 'debit', '1.00'),
                    line('9', '766', 'credit', '1.00', { tax: [vatMarker] }),
                  ],
                },
                {
                  id: 'T6',
                  date: '2026-09-19',
                  description: 'Numerar ridicat de la bancă',
                  lines: [
                    line('12', '581', 'debit', '500.00'),
                    line('13', '5121.01', 'credit', '500.00', { tax: [vatMarker] }),
                    line('14', '5311', 'debit', '500.00'),
                    line('15', '581', 'credit', '500.00'),
                  ],
                },
                ...(exact
                  ? [
                      {
                        id: 'T5',
                        date: '2026-09-26',
                        description: 'Încasare XF-0003 cu cardul',
                        lines: [
                          line('10', '5121.03', 'debit', '121.00'),
                          line('11', '4111.00002', 'credit', '121.00', {
                            customer: d406Party('C02'),
                          }),
                        ],
                      },
                    ]
                  : []),
              ],
            },
          ],
    salesInvoices: [],
    purchaseInvoices: [],
    payments: [],
  };
}

/** Changes to the filings: August's closing balances of some accounts (`august`, debit
 * positive, in both filings) and partners' balances other than their accounts' (`partners`). */
export type FilingVariant = {
  august?: Record<string, string>;
  partners?: Record<string, string>;
  /** A partner's name in both filings, by SAGA's partner code. */
  names?: Record<string, string>;
};

/** The alias the synthetic company's mapping is kept under. */
export const syntheticAlias = 'sintetic';

/**
 * Writes the company's August and September D406 into the repository's `.private/corpus/`, with
 * the manifest `readCompanyFilingDocuments` reads, and the mapping the proposer gives them, its
 * placeholders confirmed (or not, `confirmed`), as `.private/mapping/<alias>.json`; `treasury`
 * says how the filings hold the bank and cash accounts.
 */
export async function writeMonthCorpus(
  root: string,
  options: {
    months?: (8 | 9)[];
    confirmed?: boolean;
    treasury?: TreasuryLevel;
    variant?: FilingVariant;
  } = {},
): Promise<void> {
  const corpus = join(root, '.private', 'corpus');
  await mkdir(join(corpus, 'd406'), { recursive: true });
  const manifest = [];
  const filed = [];
  for (const month of options.months ?? [8, 9]) {
    const xml = new TextEncoder().encode(
      writeD406(filing(month, options.treasury ?? 'analytic', options.variant)),
    );
    const path = `d406/2026-${String(month).padStart(2, '0')}.xml`;
    await writeFile(join(corpus, path), xml);
    manifest.push({
      path,
      sha256: createHash('sha256').update(xml).digest('hex'),
      duplicateOf: null,
      excluded: [],
      returns: [{ form: 'D406', fiscalCode: syntheticCompany.cui, attachment: null }],
    });
    filed.push(readD406(xml));
  }
  await writeFile(join(corpus, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  const chart = [...referenceChart.accounts, ...chartAmendments.flatMap((item) => item.accounts)];
  const mapping = proposeMapping(filed, chart, []);
  for (const placeholder of mapping.placeholders)
    placeholder.confirmedByPerson = options.confirmed ?? true;
  // A person links each filed bank account to SAGA's: the proposer reads only the filed
  // standard account (5121).
  if ((options.treasury ?? 'analytic') === 'analytic')
    for (const [saga, code] of Object.entries(filedBankAccounts)) {
      const entry = mapping.accounts.find((item) => item.sourceId === code.replaceAll('.', ''))!;
      entry.decidedBy = 'person';
      entry.confirmedByPerson = options.confirmed ?? true;
      entry.target = {
        status: 'mapped',
        account: {
          kind: 'analytic',
          action: 'create',
          code: saga,
          name: accounts.find((row) => row.CONT === saga)!.DENUMIRE!,
        },
        party: null,
        requiresOpenItem: false,
      };
    }
  await mkdir(join(root, '.private', 'mapping'), { recursive: true });
  await writeFile(
    join(root, '.private', 'mapping', `${syntheticAlias}.json`),
    `${JSON.stringify(mapping, null, 2)}\n`,
  );
}

const small = (id: string, partner: string, date: string, extra: Partial<Invoice> = {}) => ({
  id,
  number: `FE-${id}`,
  partner,
  date,
  base: '10.00',
  vat: '2.10',
  total: '12.10',
  unpaid: '12.10',
  lines: [line('628', '21', '10.00', '2.10', '12.10')],
  ...extra,
});
const hundred = (id: string, partner: string, date: string, extra: Partial<Invoice> = {}) =>
  small(id, partner, date, {
    base: '100.00',
    vat: '21.00',
    total: '121.00',
    unpaid: '121.00',
    lines: [line('628', '21', '100.00', '21.00', '121.00')],
    ...extra,
  });

/** The edge month's purchases, by the rule each one meets. */
export const edgePurchases = {
  /** Two September invoices whose storno links name the same credit note. */
  firstOriginal: small('1041', 'F04', '2026-09-05'),
  secondOriginal: small('1042', 'F04', '2026-09-06'),
  storno: small('1043', 'F04', '2026-09-21', {
    base: '-10.00',
    vat: '-2.10',
    total: '-12.10',
    unpaid: '-12.10',
    lines: [line('628', '21', '-10.00', '-2.10', '-12.10')],
  }),
  /** From a partner code FURNIZORI holds twice. */
  partnerTwice: small('1044', 'F07', '2026-09-07'),
  /** TIP Z, which the driver does not read. */
  typeZ: small('1031', 'F06', '2026-09-08', { tip: 'Z' }),
  /** Paid on one cash note with the invoice of TIP Z. */
  paidWithTypeZ: small('1032', 'F06', '2026-09-08'),
  /** On an account CONTURI does not hold. */
  unknownAccount: small('1033', 'F06', '2026-09-08', {
    lines: [line('628.99', '21', '10.00', '2.10', '12.10')],
  }),
  /** Paid by bank on a note with a row on a partner's account the invoice is not of. */
  bankUnexplained: hundred('1035', 'F06', '2026-09-09'),
  /** A purchase whose note brings money into the bank. */
  bankInward: hundred('1036', 'F06', '2026-09-09'),
  /** Paid by bank on a note with rows on two days: two movements. */
  bankTwoDays: hundred('1037', 'F06', '2026-09-09'),
  /** Paid in cash on one note with another supplier's invoice. */
  cashFirstParty: small('1038', 'F06', '2026-09-09'),
  cashSecondParty: small('1039', 'F02', '2026-09-09'),
  /** Paid in cash on a note with two document numbers. */
  cashTwoNumbers: small('1040', 'F06', '2026-09-09'),
  /** Paid in cash by a negative amount. */
  cashNegative: small('1045', 'F06', '2026-09-09'),
  /** Paid on one note from two bank accounts. */
  twoAccounts: small('1046', 'F06', '2026-09-09'),
  /** Of TIP C, paid in cash twice in full; and in part. */
  receiptPaidTwice: small('1047', 'F06', '2026-09-21', { tip: 'C' }),
  receiptPaidInPart: small('1048', 'F06', '2026-09-21', { tip: 'C' }),
  /** Above what the engine's cash desk holds on the day; SAGA's holds a deposit from 4551. */
  cashAboveDesk: small('1052', 'F02', '2026-09-18', {
    base: '5000.00',
    vat: '1050.00',
    total: '6050.00',
    unpaid: '6050.00',
    lines: [line('628', '21', '5000.00', '1050.00', '6050.00')],
  }),
  /** Booked in September with a document dated in August. */
  augustDocument: small('1053', 'F06', '2026-09-02', { documentDate: '2026-08-28' }),
  /** Paid by bank on a note that also settles an October invoice. */
  bankWithLater: hundred('1055', 'F06', '2026-09-10'),
  bankLater: small('1056', 'F06', '2026-10-02'),
  /** Paid in cash on a note that also settles an October invoice. */
  cashWithLater: hundred('1057', 'F06', '2026-09-10'),
  cashLater: small('1058', 'F06', '2026-10-03'),
  /** Paid from the card settlement account, 5125.01. */
  cardSettlement: small('1059', 'F06', '2026-09-10'),
  /** Paid in cash with the desk's fee on the same note. */
  cashWithFee: hundred('1060', 'F06', '2026-09-10'),
  /** Paid in cash on a note that also moves a customer's money in and out. */
  cashUnexplained: small('1063', 'F06', '2026-09-10'),
  /** Paid in cash the day SAGA takes the money for it from the bank, 5311 = 5121.01, no 581. */
  cashAfterWithdrawal: small('1066', 'F06', '2026-09-23', {
    base: '4958.68',
    vat: '1041.32',
    total: '6000.00',
    unpaid: '6000.00',
    lines: [line('628', '21', '4958.68', '1041.32', '6000.00')],
  }),
  /** August's, from a supplier the filing holds no balance of, paid in cash in September. */
  augustUnfiled: small('1030', 'F03', '2026-08-20', {
    base: '50.00',
    vat: '10.50',
    total: '60.50',
    unpaid: '0.00',
    lines: [line('6022', '21', '50.00', '10.50', '60.50')],
  }),
} satisfies Record<string, Invoice>;

/**
 * The month with an edge of each no-guess rule (`writeMonthDump`'s `change`): the invoices of
 * `edgePurchases`, a partner code twice in FURNIZORI, an old bank account `5121.1` whose digits
 * are the filed 51211's, and their notes. The rows the notes move on 5121.01 add up to nothing, so
 * the bank's statement still reaches the filed balance.
 */
export function edgeMonth(data: MonthTables): void {
  const e = edgePurchases;
  const all = Object.values(e) as Invoice[];
  data.FURNIZORI!.push(
    partner('F07', 'Furnizor Dublat SRL', '401.00007', 'RO90000073'),
    partner('F07', 'Furnizor Dublat Doi SRL', '401.00007', 'RO90000081'),
  );
  data.CONTURI!.push(
    chartRow('401.00007', 'Furnizor Dublat SRL'),
    chartRow('5121.1', 'Cont vechi'),
  );
  const supplierRows = [...suppliers, ...data.FURNIZORI!.slice(suppliers.length)];
  const head = (invoice: Invoice) => ({
    ...header('purchase', {
      ...invoice,
      partner: invoice.partner === 'F07' ? 'F01' : invoice.partner,
    }),
    COD: invoice.partner,
    DENUMIRE: supplierRows.find((row) => row.COD === invoice.partner)!.DENUMIRE,
    CONT_FUR: supplierRows.find((row) => row.COD === invoice.partner)!.ANALITIC,
  });
  data.INTRARI!.push(...all.map(head));
  data.INTR_DET!.push(...all.flatMap((invoice) => lines('purchase', invoice)));
  const booking = (invoice: Invoice) =>
    note(
      `8${invoice.id.slice(1)}`,
      invoice.date,
      invoice.number,
      'Intrari',
      invoice.lines.flatMap((item): JournalRow[] => [
        [item.account, head(invoice).CONT_FUR!, item.net],
        ['4426', head(invoice).CONT_FUR!, item.vat],
      ]),
    );
  data.REGISTRU!.push(...all.filter((invoice) => invoice.date < '2026-10-01').flatMap(booking));
  const cash = (id: string, date: string, ndp: string, rows: JournalRow[]) =>
    note(id, date, ndp, 'Registru casa', rows);
  const bank = (id: string, date: string, rows: JournalRow[]) =>
    note(id, date, `OP-${id}`, 'Extras banca', rows);
  data.REGISTRU!.push(
    ...cash('9031', '2026-09-09', 'DP-31', [
      ['401.00006', '5311', '12.10'],
      ['401.00006', '5311', '12.10'],
    ]),
    ...bank('9035', '2026-09-11', [
      ['401.00006', '5121.01', '121.00'],
      ['5121.01', '4111.00001', '10.00'],
    ]),
    ...bank('9036', '2026-09-13', [['5121.01', '401.00006', '121.00']]),
    ...bank('9037', '2026-09-14', [['401.00006', '5121.01', '100.00']]),
    ...bank('9037', '2026-09-15', [['401.00006', '5121.01', '21.00']]),
    ...cash('9038', '2026-09-16', 'DP-38', [
      ['401.00006', '5311', '12.10'],
      ['401.00002', '5311', '12.10'],
    ]),
    ...cash('9040', '2026-09-16', 'DP-40', [['401.00006', '5311', '6.05']]),
    ...cash('9040', '2026-09-16', 'DP-41', [['401.00006', '5311', '6.05']]),
    ...cash('9045', '2026-09-16', 'DP-45', [['401.00006', '5311', '-12.10']]),
    ...bank('9046', '2026-09-16', [
      ['401.00006', '5121.01', '6.05'],
      ['401.00006', '5121.02', '6.05'],
    ]),
    ...cash('9047', '2026-09-22', 'DP-47', [['401.00006', '5311', '12.10']]),
    ...cash('9048', '2026-09-22', 'DP-48', [['401.00006', '5311', '12.10']]),
    ...cash('9049', '2026-09-22', 'DP-49', [['401.00006', '5311', '6.00']]),
    ...cash('9053', '2026-09-19', 'DI-53', [['5311', '4551', '6000.00']]),
    ...cash('9054', '2026-09-20', 'DP-54', [['401.00002', '5311', '6050.00']]),
    ...bank('9055', '2026-09-17', [
      ['401.00006', '5121.01', '121.00'],
      ['401.00006', '4091', '12.10'],
    ]),
    ...cash('9056', '2026-09-17', 'DP-56', [
      ['401.00006', '5311', '121.00'],
      ['401.00006', '4091', '12.10'],
    ]),
    ...bank('9057', '2026-09-17', [['401.00006', '5125.01', '12.10']]),
    ...cash('9058', '2026-09-17', 'DP-58', [
      ['401.00006', '5311', '121.00'],
      ['627', '5311', '2.00'],
    ]),
    // A customer's money in and out of the desk on a supplier's payment: it adds up to
    // nothing, but it is not the payment's.
    ...cash('9059', '2026-09-17', 'DP-59', [
      ['401.00006', '5311', '12.10'],
      ['5311', '4111.00001', '5.00'],
      ['4111.00001', '5311', '5.00'],
    ]),
    ...cash('9030', '2026-09-04', 'DP-30', [['401.00003', '5311', '60.50']]),
    // Cash taken from the bank as SAGA books it, without 581, and paid out the same day; the
    // withdrawal's note comes after the payment's, the desk's order puts it first.
    ...note('9067', '2026-09-24', 'RT-67', 'Banca', [['5311', '5121.01', '1000.00']]),
    ...cash('9066', '2026-09-24', 'DP-66', [['401.00006', '5311', '6000.00']]),
    // What the notes above move on 5121.01, back: interest.
    ...bank('9039', '2026-09-29', [['5121.01', '766', '1238.05']]),
  );
  data.NOTE_FACTURI!.push(
    settles('8043', e.firstOriginal.id, '2026-09-21', '12.10', true),
    settles('8043', e.secondOriginal.id, '2026-09-21', '12.10', true),
    settles('9031', e.typeZ.id, '2026-09-09', '12.10'),
    settles('9031', e.paidWithTypeZ.id, '2026-09-09', '12.10'),
    settles('9035', e.bankUnexplained.id, '2026-09-11', '121.00'),
    settles('9036', e.bankInward.id, '2026-09-13', '121.00'),
    settles('9037', e.bankTwoDays.id, '2026-09-14', '121.00'),
    settles('9038', e.cashFirstParty.id, '2026-09-16', '12.10'),
    settles('9038', e.cashSecondParty.id, '2026-09-16', '12.10'),
    settles('9040', e.cashTwoNumbers.id, '2026-09-16', '12.10'),
    settles('9045', e.cashNegative.id, '2026-09-16', '-12.10'),
    settles('9046', e.twoAccounts.id, '2026-09-16', '12.10'),
    settles('9047', e.receiptPaidTwice.id, '2026-09-22', '12.10'),
    settles('9048', e.receiptPaidTwice.id, '2026-09-22', '12.10'),
    settles('9049', e.receiptPaidInPart.id, '2026-09-22', '6.00'),
    settles('9054', e.cashAboveDesk.id, '2026-09-20', '6050.00'),
    settles('9055', e.bankWithLater.id, '2026-09-17', '121.00'),
    settles('9055', e.bankLater.id, '2026-09-17', '12.10'),
    settles('9056', e.cashWithLater.id, '2026-09-17', '121.00'),
    settles('9056', e.cashLater.id, '2026-09-17', '12.10'),
    settles('9057', e.cardSettlement.id, '2026-09-17', '12.10'),
    settles('9058', e.cashWithFee.id, '2026-09-17', '121.00'),
    settles('9059', e.cashUnexplained.id, '2026-09-17', '12.10'),
    settles('9030', e.augustUnfiled.id, '2026-09-04', '60.50'),
    settles('9066', e.cashAfterWithdrawal.id, '2026-09-24', '6000.00'),
  );
}

/** An invoice a variant of the month adds (`addInvoices`), and one of its lines. */
export type MonthInvoice = Invoice;
export const invoiceLine = line;
/** A NOTE_FACTURI row a variant of the month adds. */
export const settlesRow = settles;

/** Adds CONTURI rows at a zero balance to a variant of the month. */
export function addAccounts(data: MonthTables, rows: [code: string, name: string][]): void {
  data.CONTURI!.push(...rows.map(([code, name]) => chartRow(code, name)));
}

/**
 * Adds invoices of one direction to a variant of the month, of the base month's partners: their
 * heads and lines, and the booking note of each as SAGA writes one (`7<id>`), or the rows `notes`
 * gives it (none, for `null`).
 */
export function addInvoices(
  data: MonthTables,
  direction: 'purchase' | 'sale',
  invoices: Invoice[],
  notes: Record<string, JournalRow[] | null> = {},
): void {
  const purchase = direction === 'purchase';
  data[purchase ? 'INTRARI' : 'IESIRI']!.push(
    ...invoices.map((invoice) => header(direction, invoice)),
  );
  data[purchase ? 'INTR_DET' : 'IES_DET']!.push(
    ...invoices.flatMap((invoice) => lines(direction, invoice)),
  );
  for (const invoice of invoices) {
    const rows = notes[invoice.id];
    if (rows === null) continue;
    const id = `7${invoice.id}`;
    data.REGISTRU!.push(
      ...(purchase
        ? purchaseNote(id, invoice, rows)
        : rows
          ? note(id, invoice.date, invoice.number, 'Iesiri', rows)
          : saleNote(id, invoice)),
    );
  }
}

/** What the September and October runs found, by item: invoices of a variant of the month. */
export const findings = {
  /** On SAGA's 6052, ANAF's standard subdivision of 605 the engine's chart lacks. */
  subdivision: {
    id: '1071',
    number: 'FU-071',
    partner: 'F01',
    date: '2026-09-11',
    base: '100.00',
    vat: '11.00',
    total: '111.00',
    unpaid: '111.00',
    lines: [line('6052', '11', '100.00', '11.00', '111.00')],
  },
  /** On 6059, which ANAF lists under no synthetic. */
  noStandard: {
    id: '1072',
    number: 'FU-072',
    partner: 'F01',
    date: '2026-09-11',
    base: '10.00',
    vat: '2.10',
    total: '12.10',
    unpaid: '12.10',
    lines: [line('6059', '21', '10.00', '2.10', '12.10')],
  },
  /** A line at 21% on 626 and one at 0% on 6581, which the stated category by account reads as
   * outside the scope of VAT. */
  zeroByAccount: {
    id: '1073',
    number: 'FU-073',
    partner: 'F01',
    date: '2026-09-12',
    base: '150.00',
    vat: '21.00',
    total: '171.00',
    unpaid: '171.00',
    lines: [
      line('626', '21', '100.00', '21.00', '121.00'),
      line('6581', '0', '50.00', '0.00', '50.00'),
    ],
  },
  /** At 0% on 6123, a subdivision of 612, which the stated category by its prefix reads as
   * exempt. */
  zeroByPrefix: {
    id: '1074',
    number: 'FU-074',
    partner: 'F02',
    date: '2026-09-12',
    base: '200.00',
    vat: '0.00',
    total: '200.00',
    unpaid: '200.00',
    lines: [line('6123', '0', '200.00', '0.00', '200.00')],
  },
  /** Paid at the desk with more than it holds, on DP-90. */
  aboveDesk: {
    id: '1075',
    number: 'FU-075',
    partner: 'F02',
    date: '2026-09-01',
    base: '7438.02',
    vat: '1561.98',
    total: '9000.00',
    unpaid: '0.00',
    lines: [line('6022', '21', '7438.02', '1561.98', '9000.00')],
  },
  /** Paid at the desk the next day on a payment numbered DP-90 as well. */
  sameNumber: {
    id: '1076',
    number: 'FU-076',
    partner: 'F02',
    date: '2026-09-01',
    base: '10.00',
    vat: '2.10',
    total: '12.10',
    unpaid: '0.00',
    lines: [line('6022', '21', '10.00', '2.10', '12.10')],
  },
} satisfies Record<string, Invoice>;

/** Sales of the findings: advances, and the final invoices that deduct them on 7015. */
export const findingSales = {
  /** An advance invoiced on 7015, paid at the desk. */
  advanceOnRevenue: {
    id: '2071',
    number: 'FX-071',
    partner: 'C01',
    date: '2026-09-05',
    base: '100.00',
    vat: '21.00',
    total: '121.00',
    unpaid: '0.00',
    lines: [line('7015', '21', '100.00', '21.00', '121.00')],
  },
  /** Its final invoice: the goods, and the advance deducted on 7015, to a total of nothing. */
  finalOnRevenue: {
    id: '2072',
    number: 'FX-072',
    partner: 'C01',
    date: '2026-09-20',
    base: '0.00',
    vat: '0.00',
    total: '0.00',
    unpaid: '0.00',
    lines: [
      line('7015', '21', '100.00', '21.00', '121.00'),
      line('7015', '21', '-100.00', '-21.00', '-121.00'),
    ],
  },
  /** An advance invoiced on 419. */
  advanceOn419: {
    id: '2073',
    number: 'FX-073',
    partner: 'C02',
    date: '2026-09-05',
    base: '100.00',
    vat: '21.00',
    total: '121.00',
    unpaid: '121.00',
    lines: [line('419', '21', '100.00', '21.00', '121.00')],
  },
  /** More goods than the advance, and a line of the advance's amount on 7015: the advance's
   * deduction, or a discount of the same amount. */
  byAmountOn419: {
    id: '2074',
    number: 'FX-074',
    partner: 'C02',
    date: '2026-09-20',
    base: '50.00',
    vat: '10.50',
    total: '60.50',
    unpaid: '60.50',
    lines: [
      line('7015', '21', '150.00', '31.50', '181.50'),
      line('7015', '21', '-100.00', '-21.00', '-121.00'),
    ],
  },
  /** Its final invoice: the goods, and the advance deducted on 7015, which it nets to nothing,
   * and a service on 704. (The engine refuses an invoice whose total is nothing: its receivable
   * would be a line of no amount.) */
  finalOn419: {
    id: '2075',
    number: 'FX-075',
    partner: 'C02',
    date: '2026-09-25',
    base: '50.00',
    vat: '10.50',
    total: '60.50',
    unpaid: '60.50',
    lines: [
      line('7015', '21', '100.00', '21.00', '121.00'),
      line('7015', '21', '-100.00', '-21.00', '-121.00'),
      line('704', '21', '50.00', '10.50', '60.50'),
    ],
  },
  /** A second deduction of the advance FX-075 deducted whole, to a total of nothing. */
  againOn419: {
    id: '2076',
    number: 'FX-076',
    partner: 'C02',
    date: '2026-09-27',
    base: '0.00',
    vat: '0.00',
    total: '0.00',
    unpaid: '0.00',
    lines: [
      line('7015', '21', '100.00', '21.00', '121.00'),
      line('7015', '21', '-100.00', '-21.00', '-121.00'),
    ],
  },
} satisfies Record<string, Invoice>;

/** A discount on 7015 for C02, between FX-073's advance and FX-075's deduction of it: neither
 * the advance's amount nor netting 7015 to nothing, it deducts no advance. */
export const discountSale = {
  id: '2079',
  number: 'FX-079',
  partner: 'C02',
  date: '2026-09-10',
  base: '190.00',
  vat: '39.90',
  total: '229.90',
  unpaid: '229.90',
  lines: [
    line('7015', '21', '200.00', '42.00', '242.00'),
    line('7015', '21', '-10.00', '-2.10', '-12.10'),
  ],
} satisfies Invoice;

/** F01's purchases around two advances it paid of 100.00 each, on 4091. */
export const findingAdvances = {
  /** A correction on 6028 that would net 6022's 21% line were the account left out: the engine
   * refuses its negative allocation, as it would without the advances. */
  otherAccount: {
    id: '1104',
    number: 'FD-104',
    partner: 'F01',
    date: '2026-09-02',
    base: '50.00',
    vat: '5.50',
    total: '55.50',
    unpaid: '55.50',
    lines: [
      line('6022', '21', '100.00', '21.00', '121.00'),
      line('6028', '21', '-100.00', '-21.00', '-121.00'),
      line('6022', '11', '50.00', '5.50', '55.50'),
    ],
  },
  first: {
    id: '1097',
    number: 'AV-097',
    partner: 'F01',
    date: '2026-09-03',
    base: '100.00',
    vat: '21.00',
    total: '121.00',
    unpaid: '121.00',
    lines: [line('4091', '21', '100.00', '21.00', '121.00')],
  },
  second: {
    id: '1099',
    number: 'AV-099',
    partner: 'F01',
    date: '2026-09-04',
    base: '100.00',
    vat: '21.00',
    total: '121.00',
    unpaid: '121.00',
    lines: [line('4091', '21', '100.00', '21.00', '121.00')],
  },
  /** A discount of 10.00 on 6022: neither advance's amount. */
  discount: {
    id: '1098',
    number: 'FD-098',
    partner: 'F01',
    date: '2026-09-10',
    base: '190.00',
    vat: '39.90',
    total: '229.90',
    unpaid: '229.90',
    lines: [
      line('6022', '21', '200.00', '42.00', '242.00'),
      line('6022', '21', '-10.00', '-2.10', '-12.10'),
    ],
  },
  /** A line of 100.00 on 6022, either advance's amount. */
  eitherByAmount: {
    id: '1100',
    number: 'FD-100',
    partner: 'F01',
    date: '2026-09-12',
    base: '50.00',
    vat: '10.50',
    total: '60.50',
    unpaid: '60.50',
    lines: [
      line('6022', '21', '150.00', '31.50', '181.50'),
      line('6022', '21', '-100.00', '-21.00', '-121.00'),
    ],
  },
  /** An advance deducted to a total of nothing: either advance's too. */
  eitherNetting: {
    id: '1101',
    number: 'FD-101',
    partner: 'F01',
    date: '2026-09-14',
    base: '0.00',
    vat: '0.00',
    total: '0.00',
    unpaid: '0.00',
    lines: [
      line('6022', '21', '100.00', '21.00', '121.00'),
      line('6022', '21', '-100.00', '-21.00', '-121.00'),
    ],
  },
} satisfies Record<string, Invoice>;

/** Renames an account on the rows of September's REGISTRU notes, as a variant of the month. */
export function renameInNotes(data: MonthTables, from: string, to: string, noteIds?: string[]) {
  for (const row of data.REGISTRU!) {
    if (String(row.DATA) < '2026-09-01') continue;
    if (noteIds && !noteIds.includes(String(row.ID_NOTA))) continue;
    if (row.CONT_D === from) row.CONT_D = to;
    if (row.CONT_C === from) row.CONT_C = to;
  }
}

/**
 * The month with the invoices of `findings` and the accounts they name; SAGA books September's
 * purchases under VAT on collection on 4428.TP.
 */
export function findingsMonth(data: MonthTables): void {
  const f = findings;
  addAccounts(data, [
    ['4428.TP', 'TVA neexigibilă pentru cumpărări'],
    ['4428.TI', 'TVA neexigibilă pentru vânzări'],
  ]);
  addAccounts(data, [
    ['6052', 'Cheltuieli privind consumul de apă'],
    ['6059', 'Alte cheltuieli cu utilitățile'],
    ['626', 'Cheltuieli poștale și taxe de telecomunicații'],
    ['6581', 'Despăgubiri, amenzi și penalități'],
    ['6123', 'Cheltuieli cu chiriile'],
  ]);
  addInvoices(data, 'purchase', [
    f.subdivision,
    f.noStandard,
    f.zeroByAccount,
    f.zeroByPrefix,
    f.aboveDesk,
    f.sameNumber,
  ]);
  data.REGISTRU!.push(
    ...note('9090', '2026-09-02', 'DP-90', 'Registru casa', [['401.00002', '5311', '9000.00']]),
    ...note('9091', '2026-09-03', 'DP-90', 'Registru casa', [['401.00002', '5311', '12.10']]),
  );
  data.NOTE_FACTURI!.push(
    settles('9090', f.aboveDesk.id, '2026-09-02', '9000.00'),
    settles('9091', f.sameNumber.id, '2026-09-03', '12.10'),
  );
  addInvoices(data, 'purchase', Object.values(findingAdvances));
  const s = findingSales;
  addInvoices(data, 'sale', [...Object.values(s), discountSale], {
    [s.finalOnRevenue.id]: null,
    [s.againOn419.id]: null,
  });
  data.REGISTRU!.push(
    // The collection releases the sale's VAT on 4428.TI as SAGA writes it for a company under
    // VAT on collection: an analytic of the other direction.
    ...note('9071', '2026-09-06', 'DI-71', 'Registru casa', [
      ['5311', '4111.00001', '121.00'],
      ['4428.TI', '4427', '21.00'],
    ]),
  );
  data.NOTE_FACTURI!.push(settles('9071', s.advanceOnRevenue.id, '2026-09-06', '121.00'));
  renameInNotes(data, '4428', '4428.TP');
}

/** F03's invoices SAGA leaves unpaid at September's start, oldest first, none of them booked: a
 * filing that holds less for F03 than they add up to reads the payments as having paid some. */
export const imputationInvoices = {
  old: {
    id: '1081',
    number: 'FO-081',
    partner: 'F03',
    date: '2026-06-10',
    base: '100.00',
    vat: '21.00',
    total: '121.00',
    unpaid: '121.00',
    lines: [line('6022', '21', '100.00', '21.00', '121.00')],
  },
  middle: {
    id: '1082',
    number: 'FO-082',
    partner: 'F03',
    date: '2026-07-10',
    base: '200.00',
    vat: '42.00',
    total: '242.00',
    unpaid: '242.00',
    lines: [line('6022', '21', '200.00', '42.00', '242.00')],
  },
  newest: {
    id: '1083',
    number: 'FO-083',
    partner: 'F03',
    date: '2026-08-10',
    base: '300.00',
    vat: '63.00',
    total: '363.00',
    unpaid: '0.00',
    lines: [line('6022', '21', '300.00', '63.00', '363.00')],
  },
} satisfies Record<string, Invoice>;

/** The month with F03's earlier invoices of `imputationInvoices`, the newest paid at the desk on
 * 8 September. */
export function imputationMonth(data: MonthTables): void {
  const i = imputationInvoices;
  addInvoices(data, 'purchase', Object.values(i), {
    [i.old.id]: null,
    [i.middle.id]: null,
    [i.newest.id]: null,
  });
  data.REGISTRU!.push(
    ...note('9083', '2026-09-08', 'DP-83', 'Registru casa', [['401.00003', '5311', '363.00']]),
  );
  data.NOTE_FACTURI!.push(settles('9083', i.newest.id, '2026-09-08', '363.00'));
}

/** F03's December purchase under VAT on collection, unpaid at September's start. */
export const carryInvoice = {
  id: '1091',
  number: 'FT-091',
  partner: 'F03',
  date: '2025-12-15',
  cashVat: true,
  base: '100.00',
  vat: '21.00',
  total: '121.00',
  unpaid: '0.00',
  lines: [line('6022', '21', '100.00', '21.00', '121.00')],
} satisfies Invoice;

/** Another of F03's December purchases under VAT on collection, half paid in December. */
export const halfPaidCarryInvoice = {
  id: '1092',
  number: 'FT-092',
  partner: 'F03',
  date: '2025-12-20',
  cashVat: true,
  base: '100.00',
  vat: '21.00',
  total: '121.00',
  unpaid: '60.50',
  lines: [line('6022', '21', '100.00', '21.00', '121.00')],
} satisfies Invoice;

/** Another of F03's December purchases under VAT on collection, unpaid, with a discount line:
 * the engine carries no invoice with a negative line per invoice. */
export const discountCarryInvoice = {
  id: '1093',
  number: 'FT-093',
  partner: 'F03',
  date: '2025-12-18',
  cashVat: true,
  base: '90.00',
  vat: '18.90',
  total: '108.90',
  unpaid: '108.90',
  lines: [
    line('6022', '21', '100.00', '21.00', '121.00'),
    line('6022', '21', '-10.00', '-2.10', '-12.10'),
  ],
} satisfies Invoice;

/**
 * The month with `carryInvoice`, paid by bank on 10 September with SAGA's note releasing its VAT,
 * and `halfPaidCarryInvoice`; the interest the bank pays back on the 29th leaves the statement at
 * the filed balance.
 */
export function carryMonth(data: MonthTables): void {
  addInvoices(data, 'purchase', [carryInvoice, halfPaidCarryInvoice], {
    [carryInvoice.id]: null,
    [halfPaidCarryInvoice.id]: null,
  });
  data.REGISTRU!.push(
    ...note('8092', '2025-12-28', 'OP-92', 'Extras banca', [['401.00003', '5121.01', '60.50']]),
  );
  data.NOTE_FACTURI!.push(settles('8092', halfPaidCarryInvoice.id, '2025-12-28', '60.50'));
  data.REGISTRU!.push(
    ...note('9095', '2026-09-10', 'OP-95', 'Extras banca', [
      ['401.00003', '5121.01', '121.00'],
      ['4426', '4428', '21.00'],
    ]),
    ...note('9096', '2026-09-29', 'OP-96', 'Extras banca', [['5121.01', '766', '121.00']]),
  );
  data.NOTE_FACTURI!.push(settles('9095', carryInvoice.id, '2026-09-10', '121.00'));
}

/** `carryMonth` with `discountCarryInvoice`, unpaid at September's start. */
export function discountCarryMonth(data: MonthTables): void {
  carryMonth(data);
  addInvoices(data, 'purchase', [discountCarryInvoice], { [discountCarryInvoice.id]: null });
}
