import { createReadStream } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { decimal, subtract, type Decimal } from '../compare/decimal';
import { comparePaths } from '../corpus/files';

export const sagaDocumentTables = [
  'INTRARI',
  'INTR_DET',
  'IESIRI',
  'IES_DET',
  'NOTE_FACTURI',
  'REGISTRU',
] as const;
export type SagaDocumentTable = (typeof sagaDocumentTables)[number];

export type SagaInvoiceDirection = 'purchase' | 'sale';

export interface SagaInvoiceLine {
  id: string | null;
  text: string | null;
  unit: string | null;
  quantity: string | null;
  unitPrice: string | null;
  net: string | null;
  vat: string | null;
  total: string | null;
  rate: string | null;
  account: string | null;
  discount: string | null;
  tipDed: string | null;
}

export interface SagaJournalRow {
  debitAccount: string | null;
  creditAccount: string | null;
  amount: string | null;
  currency: string | null;
  rate: string | null;
  debitTaxType: string | null;
  debitTaxCode: string | null;
  creditTaxType: string | null;
  creditTaxCode: string | null;
  date: string | null;
  felD: string | null;
  ndp: string | null;
}

export interface SagaJournalNote {
  rows: SagaJournalRow[];
  vatRows: number[];
}

export interface SagaInvoiceBooking {
  noteId: string;
}

export interface SagaAccountSyntheticPair {
  debit: string | null;
  credit: string | null;
}

export type SagaSettlementKind = 'payment' | 'storno' | 'other';

export interface SagaInvoiceSettlementBase {
  noteId: string;
  sharedNote: boolean;
  date: string | null;
  amount: string | null;
  tvainc: string | null;
  tvaP: string | null;
  storno: boolean | null;
  isStorn: string | null;
}

export interface SagaPaymentSettlement extends SagaInvoiceSettlementBase {
  kind: 'payment';
  class5Synthetic: string;
}

export interface SagaStornoSettlement extends SagaInvoiceSettlementBase {
  kind: 'storno';
  stornoInvoiceId: string | null;
}

export interface SagaOtherSettlement extends SagaInvoiceSettlementBase {
  kind: 'other';
  accountPairs: SagaAccountSyntheticPair[];
}

export type SagaInvoiceSettlement =
  SagaPaymentSettlement | SagaStornoSettlement | SagaOtherSettlement;

export interface SagaInvoice {
  direction: SagaInvoiceDirection;
  id: string;
  number: string | null;
  nirNumber: string | null;
  partnerCode: string | null;
  partnerName: string | null;
  partnerAccount: string | null;
  bookingDate: string | null;
  documentDate: string | null;
  dueDate: string | null;
  cashVat: boolean | null;
  tvai: string | null;
  tip: string | null;
  tipO: string | null;
  base: string | null;
  vat: string | null;
  total: string | null;
  unpaid: string | null;
  unpaidAsOf: string | null;
  settledAsStorno: boolean;
  booking: SagaInvoiceBooking | null;
  lines: SagaInvoiceLine[];
  settlements: SagaInvoiceSettlement[];
  settlementsAfterAsOf: SagaInvoiceSettlement[];
}

export const sagaDocumentFindingCodes = [
  'LINE_MISSING_INVOICE',
  'INVOICE_WITHOUT_LINES',
  'HEADER_TOTALS_MISMATCH',
  'BOOKING_NOTE_MISSING',
  'BOOKING_NOTE_AMBIGUOUS',
  'BOOKING_TOTAL_MISMATCH',
  'SETTLEMENT_TOTAL_MISMATCH',
  'SETTLEMENT_NOTE_SHARED_MISMATCH',
  'NOTE_MISSING_IN_REGISTRU',
  'INVOICE_ID_OVERLAP',
  'UNPARSEABLE_VALUE',
] as const;
export type SagaDocumentFindingCode = (typeof sagaDocumentFindingCodes)[number];

export type SagaHeaderTotalField = 'base' | 'vat' | 'total';

/** Typed source-integrity findings: code, table and row/note id only, never names or amounts. */
export type SagaDocumentFinding =
  | {
      code: 'LINE_MISSING_INVOICE';
      table: 'INTR_DET' | 'IES_DET';
      id: string;
      invoiceId: string;
    }
  | {
      code: 'INVOICE_WITHOUT_LINES';
      table: 'INTRARI' | 'IESIRI';
      id: string;
    }
  | {
      code: 'HEADER_TOTALS_MISMATCH';
      table: 'INTRARI' | 'IESIRI';
      id: string;
      fields: SagaHeaderTotalField[];
    }
  | {
      code: 'BOOKING_NOTE_MISSING';
      table: 'INTRARI' | 'IESIRI';
      id: string;
    }
  | {
      code: 'BOOKING_NOTE_AMBIGUOUS';
      table: 'INTRARI' | 'IESIRI';
      id: string;
    }
  | {
      code: 'BOOKING_TOTAL_MISMATCH';
      table: 'INTRARI' | 'IESIRI';
      id: string;
    }
  | {
      code: 'SETTLEMENT_TOTAL_MISMATCH';
      table: 'INTRARI' | 'IESIRI';
      id: string;
    }
  | {
      code: 'SETTLEMENT_NOTE_SHARED_MISMATCH';
      table: 'NOTE_FACTURI';
      id: string;
    }
  | {
      code: 'NOTE_MISSING_IN_REGISTRU';
      table: 'NOTE_FACTURI';
      id: string;
    }
  | {
      code: 'INVOICE_ID_OVERLAP';
      table: 'IESIRI';
      id: string;
    }
  | {
      code: 'UNPARSEABLE_VALUE';
      table: SagaDocumentTable;
      id: string;
      column: string;
    };

export interface SagaUnexpectedValueCount {
  table: SagaDocumentTable;
  column: string;
  value: string | null;
  count: number;
}

export interface SagaJoinCoverage {
  invoicesTotal: number;
  invoicesSkippedNullBookingDate: { purchase: number; sale: number };
  invoicesWithLines: number;
  invoicesWithoutLines: number;
  invoicesWithBooking: number;
  invoicesZeroTotalWithoutBooking: number;
  invoicesMissingBooking: number;
  invoicesAmbiguousBooking: number;
  invoicesWithSettlements: number;
  invoicesWithoutSettlements: number;
  linesAttached: number;
  orphanLines: { purchase: number; sale: number };
  settlementsAttached: number;
  orphanSettlements: number;
  distinctBookingNoteIds: number;
  bookingNotesClaimedTwice: number;
  distinctSettlementNoteIds: number;
  sharedSettlementNoteIds: number;
  settlementRowsInSharedNotes: number;
  settlementNoteIdsInRegistru: number;
  settlementNoteIdsMissingFromRegistru: number;
  registruRowsTotal: number;
}

export interface SagaDocuments {
  range: { from: string | null; to: string | null };
  asOf: string | null;
  invoices: SagaInvoice[];
  notes: Record<string, SagaJournalNote>;
  unexpectedValues: SagaUnexpectedValueCount[];
  joinCoverage: SagaJoinCoverage;
  findings: SagaDocumentFinding[];
}

export interface SagaDirectionYearCounts {
  invoices: number;
  lines: number;
}

export interface SagaBookingCoverageCounts {
  one: number;
  zeroTotalWithoutNote: number;
  missing: number;
  ambiguous: number;
}

export interface SagaSettlementSummaryCounts {
  total: number;
  byKind: {
    payment: number;
    storno: number;
    other: number;
  };
  stornoUnresolved: number;
  paymentsByClass5Synthetic: Record<string, number>;
  otherByAccountPair: Record<string, number>;
  byStorno: Record<string, number>;
}

export interface SagaInvoiceSettlementStatusCounts {
  unsettled: number;
  partlySettled: number;
  settled: number;
  overpaid: number;
  settledAsStorno: number;
  bookedAfterAsOf: number;
  unparseable: number;
}

export interface SagaDocumentsSummary {
  range: { from: string | null; to: string | null };
  asOf: string | null;
  totals: {
    purchase: SagaDirectionYearCounts;
    sale: SagaDirectionYearCounts;
  };
  byDirectionAndYear: {
    purchase: Record<string, SagaDirectionYearCounts>;
    sale: Record<string, SagaDirectionYearCounts>;
  };
  bookingCoverage: {
    totals: {
      purchase: SagaBookingCoverageCounts;
      sale: SagaBookingCoverageCounts;
    };
    byDirectionAndYear: {
      purchase: Record<string, SagaBookingCoverageCounts>;
      sale: Record<string, SagaBookingCoverageCounts>;
    };
  };
  settlements: SagaSettlementSummaryCounts;
  settlementsAfterAsOf: SagaSettlementSummaryCounts | null;
  invoiceSettlementStatus: SagaInvoiceSettlementStatusCounts;
  sharedNotes: {
    distinctSettlementNotes: number;
    sharedNotes: number;
    settlementRowsInSharedNotes: number;
  };
  distributions: {
    TIP: Record<string, number>;
    TVAI: Record<string, number>;
    TIP_O: Record<string, number>;
    TIP_DED: Record<string, number>;
    TVA_ART: Record<string, number>;
    IS_STORN: Record<string, number>;
    lineAccountPrefix3: Record<string, number>;
  };
  joinCoverage: SagaJoinCoverage;
  findingsByCode: Record<string, number>;
}

export interface ReadSagaDocumentsOptions {
  from?: string;
  to?: string;
  asOf?: string;
}

export class SagaDocumentsError extends Error {
  constructor(public readonly code: string) {
    super(code);
  }
}

const schemaSchema = z.object({
  tables: z.array(
    z.object({
      name: z.string(),
      rowCount: z.number().int().nonnegative(),
      columns: z.array(z.object({ name: z.string() })),
    }),
  ),
});

const requiredColumns: Readonly<Record<SagaDocumentTable, readonly string[]>> = {
  INTRARI: [
    'ID_INTRARE',
    'NR_NIR',
    'NR_INTRARE',
    'COD',
    'DENUMIRE',
    'TVAI',
    'DATA',
    'SCADENT',
    'NEACHITAT',
    'BAZA_TVA',
    'TVA',
    'TOTAL',
    'CONT_FUR',
    'TIP',
    'DATA_DOC',
    'TIP_O',
  ],
  INTR_DET: [
    'ID_U',
    'ID_INTRARE',
    'DENUMIRE',
    'UM',
    'TVA_ART',
    'CANTITATE',
    'PRET_UNITAR',
    'VALOARE',
    'TVA_DED',
    'TOTAL',
    'CONT',
    'DISCOUNT',
    'TIP_DED',
  ],
  IESIRI: [
    'ID_IESIRE',
    'NR_IESIRE',
    'COD',
    'DENUMIRE',
    'TVAI',
    'DATA',
    'SCADENT',
    'BAZA_TVA',
    'TVA',
    'TOTAL',
    'NEACHITAT',
    'CONT_CLI',
    'TIP',
    'DATA_DOC',
    'TIP_O',
  ],
  IES_DET: [
    'ID_U',
    'ID_IESIRE',
    'DENUMIRE',
    'UM',
    'TVA_ART',
    'CANTITATE',
    'PRET_UNITAR',
    'VALOARE',
    'TVA_DED',
    'TOTAL',
    'CONT',
    'DISCOUNT',
  ],
  NOTE_FACTURI: ['ID_NOTA', 'ID_FACTURA', 'DATA', 'SUMA', 'TVAINC', 'TVA_P', 'IS_STORN'],
  REGISTRU: [
    'ID_NOTA',
    'CONT_D',
    'CONT_C',
    'SUMA',
    'COD_VALUTA',
    'CURS',
    'DATA',
    'NDP',
    'FEL_D',
    'TIP_TAXA_D',
    'COD_TAXA_D',
    'TIP_TAXA_C',
    'COD_TAXA_C',
  ],
};

const knownTips = new Set(['', 'C', 'B', 'M']);
const knownTipDeds = new Set(['', 'I']);
const knownVatRates = new Set(['0', '5', '9', '11', '19', '20', '21', '24']);
const knownFelDs = new Set([
  '',
  'Intrari',
  'Iesiri',
  'Banca',
  'Casa',
  'Inchidere',
  'Amortizare',
  'Salarii',
]);
const exactDecimalPattern = /^[+-]?\d+(?:\.\d+)?$/;

export function isValidIsoDate(value: string): boolean {
  const match = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= daysInMonth[month - 1]!;
}

function inDateRange(date: string | null, from?: string, to?: string): boolean {
  if (from === undefined && to === undefined) return true;
  if (date === null) return false;
  if (from !== undefined && date < from) return false;
  if (to !== undefined && date > to) return false;
  return true;
}

function addDecimals(left: Decimal, right: Decimal): Decimal {
  const scale = Math.max(left.scale, right.scale);
  return {
    units:
      left.units * 10n ** BigInt(scale - left.scale) +
      right.units * 10n ** BigInt(scale - right.scale),
    scale,
  };
}

function sumDecimals(values: readonly string[]): Decimal {
  let acc: Decimal = { units: 0n, scale: 0 };
  for (const value of values) {
    acc = addDecimals(acc, decimal(value)!);
  }
  return acc;
}

function formatScaledDecimal({ units, scale }: Decimal): string {
  const sign = units < 0n ? '-' : '';
  const abs = units < 0n ? -units : units;
  if (scale === 0) return `${sign}${abs.toString()}`;
  const digits = abs.toString().padStart(scale + 1, '0');
  return `${sign}${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

function decimalsEqual(left: Decimal, right: Decimal): boolean {
  return subtract(left, right).units === 0n;
}

function decimalGreaterThan(left: Decimal, right: Decimal): boolean {
  return subtract(left, right).units > 0n;
}

function accountSynthetic(account: string | null): string | null {
  if (account === null) return null;
  const trimmed = account.trim();
  if (trimmed === '') return null;
  const prefix = trimmed.split('.')[0]!;
  return prefix === '' ? null : prefix;
}

function isClass5Synthetic(synthetic: string | null): synthetic is string {
  return synthetic !== null && /^5\d+$/.test(synthetic);
}

function isVatSynthetic(synthetic: string | null): synthetic is string {
  return synthetic !== null && /^442\d*$/.test(synthetic);
}

async function ensureRegularFile(filePath: string): Promise<void> {
  let info;
  try {
    info = await lstat(filePath);
  } catch {
    throw new SagaDocumentsError('SAGA_DOCUMENTS_READ');
  }
  if (info.isSymbolicLink()) throw new SagaDocumentsError('SAGA_DOCUMENTS_SYMLINK');
  if (!info.isFile()) throw new SagaDocumentsError('SAGA_DOCUMENTS_READ');
}

export async function readTableRows(
  folder: string,
  table: SagaDocumentTable,
  expectedRowCount: number,
  onRow: (row: Record<string, unknown>, rowNumber: number) => void,
): Promise<void> {
  const filePath = join(folder, `${table}.jsonl`);
  await ensureRegularFile(filePath);
  let rowNumber = 0;
  const stream = createReadStream(filePath, { encoding: 'utf8' });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  const iterator = lines[Symbol.asyncIterator]();
  try {
    while (true) {
      let step: IteratorResult<string>;
      try {
        step = await iterator.next();
      } catch (error: unknown) {
        if (error instanceof SagaDocumentsError) throw error;
        throw new SagaDocumentsError('SAGA_DOCUMENTS_READ');
      }
      if (step.done) break;
      const line = step.value;
      rowNumber++;
      if (line.length === 0) throw new SagaDocumentsError('SAGA_DOCUMENTS_JSONL');
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        throw new SagaDocumentsError('SAGA_DOCUMENTS_JSONL');
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
        throw new SagaDocumentsError('SAGA_DOCUMENTS_JSONL');
      onRow(parsed as Record<string, unknown>, rowNumber);
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  if (rowNumber !== expectedRowCount) throw new SagaDocumentsError('SAGA_DOCUMENTS_ROW_COUNT');
}

class RowParser {
  readonly findings: SagaDocumentFinding[] = [];
  private readonly unexpected = new Map<string, SagaUnexpectedValueCount>();

  recordUnexpected(table: SagaDocumentTable, column: string, value: string | null): void {
    const key = JSON.stringify([table, column, value]);
    const existing = this.unexpected.get(key);
    if (existing) existing.count++;
    else this.unexpected.set(key, { table, column, value, count: 1 });
  }

  unexpectedValues(): SagaUnexpectedValueCount[] {
    return [...this.unexpected.values()].sort((a, b) => {
      return (
        comparePaths(a.table, b.table) ||
        comparePaths(a.column, b.column) ||
        comparePaths(a.value ?? '\0', b.value ?? '\0')
      );
    });
  }

  unparseable(table: SagaDocumentTable, id: string, column: string): void {
    this.findings.push({ code: 'UNPARSEABLE_VALUE', table, id, column });
  }

  peekId(row: Record<string, unknown>, columns: readonly string[], rowNumber: number): string {
    for (const column of columns) {
      const value = row[column];
      if (typeof value === 'string' && value.trim() !== '') return value.trim();
    }
    return `row:${rowNumber}`;
  }

  requiredId(
    row: Record<string, unknown>,
    table: SagaDocumentTable,
    fallbackId: string,
    column: string,
  ): string | null {
    const raw = row[column];
    if (typeof raw !== 'string') {
      this.unparseable(table, fallbackId, column);
      return null;
    }
    const trimmed = raw.trim();
    if (trimmed === '') {
      this.unparseable(table, fallbackId, column);
      return null;
    }
    return trimmed;
  }

  nullableText(
    row: Record<string, unknown>,
    table: SagaDocumentTable,
    id: string,
    column: string,
  ): string | null {
    const raw = row[column];
    if (raw === null) return null;
    if (typeof raw !== 'string') {
      this.unparseable(table, id, column);
      return null;
    }
    const trimmed = raw.trim();
    return trimmed === '' ? null : trimmed;
  }

  rawCode(
    row: Record<string, unknown>,
    table: SagaDocumentTable,
    id: string,
    column: string,
  ): string | null {
    const raw = row[column];
    if (raw === null) return null;
    if (typeof raw !== 'string') {
      this.unparseable(table, id, column);
      return null;
    }
    return raw.trim();
  }

  flag(
    row: Record<string, unknown>,
    table: SagaDocumentTable,
    id: string,
    column: string,
  ): { parsed: boolean | null; raw: string | null } {
    const raw = row[column];
    if (raw === null) {
      this.recordUnexpected(table, column, null);
      return { parsed: null, raw: null };
    }
    if (typeof raw !== 'string') {
      this.unparseable(table, id, column);
      return { parsed: null, raw: null };
    }
    const trimmed = raw.trim();
    if (trimmed === '0') return { parsed: false, raw: trimmed };
    if (trimmed === '1') return { parsed: true, raw: trimmed };
    this.recordUnexpected(table, column, trimmed);
    return { parsed: null, raw: trimmed };
  }

  requiredDecimal(
    row: Record<string, unknown>,
    table: SagaDocumentTable,
    id: string,
    column: string,
  ): string | null {
    const raw = row[column];
    if (typeof raw !== 'string') {
      this.unparseable(table, id, column);
      return null;
    }
    const trimmed = raw.trim();
    if (!exactDecimalPattern.test(trimmed)) {
      this.unparseable(table, id, column);
      return null;
    }
    return trimmed;
  }

  optionalDecimal(
    row: Record<string, unknown>,
    table: SagaDocumentTable,
    id: string,
    column: string,
  ): string | null {
    const raw = row[column];
    if (raw === null) return null;
    if (typeof raw !== 'string') {
      this.unparseable(table, id, column);
      return null;
    }
    const trimmed = raw.trim();
    if (trimmed === '') return null;
    if (!exactDecimalPattern.test(trimmed)) {
      this.unparseable(table, id, column);
      return null;
    }
    return trimmed;
  }

  rawOptionalDecimal(
    row: Record<string, unknown>,
    table: SagaDocumentTable,
    id: string,
    column: string,
  ): string | null {
    const raw = row[column];
    if (raw === null) return null;
    if (typeof raw !== 'string') {
      this.unparseable(table, id, column);
      return null;
    }
    const trimmed = raw.trim();
    if (trimmed === '') return null;
    if (!exactDecimalPattern.test(trimmed)) {
      this.unparseable(table, id, column);
      return trimmed;
    }
    return trimmed;
  }

  vatRate(
    row: Record<string, unknown>,
    table: SagaDocumentTable,
    id: string,
    column: string,
  ): string | null {
    const raw = row[column];
    if (raw === null) {
      this.recordUnexpected(table, column, null);
      return null;
    }
    if (typeof raw !== 'string') {
      this.unparseable(table, id, column);
      return null;
    }
    const trimmed = raw.trim();
    if (trimmed === '') {
      this.recordUnexpected(table, column, '');
      return '';
    }
    if (!exactDecimalPattern.test(trimmed)) {
      this.unparseable(table, id, column);
      return null;
    }
    if (!knownVatRates.has(trimmed)) this.recordUnexpected(table, column, trimmed);
    return trimmed;
  }

  optionalDate(
    row: Record<string, unknown>,
    table: SagaDocumentTable,
    id: string,
    column: string,
  ): { value: string | null; failed: boolean } {
    const raw = row[column];
    if (raw === null) return { value: null, failed: false };
    if (typeof raw !== 'string') {
      this.unparseable(table, id, column);
      return { value: null, failed: true };
    }
    const trimmed = raw.trim();
    if (trimmed === '') return { value: null, failed: false };
    if (!isValidIsoDate(trimmed)) {
      this.unparseable(table, id, column);
      return { value: null, failed: true };
    }
    return { value: trimmed, failed: false };
  }
}

function softTrimmedText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function softDecimal(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return exactDecimalPattern.test(trimmed) ? trimmed : null;
}

function probeDateValue(raw: unknown): {
  date: string | null;
  malformed: boolean;
} {
  if (raw === null) return { date: null, malformed: false };
  if (typeof raw !== 'string') return { date: null, malformed: true };
  const trimmed = raw.trim();
  if (trimmed === '') return { date: null, malformed: false };
  if (!isValidIsoDate(trimmed)) return { date: null, malformed: true };
  return { date: trimmed, malformed: false };
}

interface RawSettlementLink {
  noteId: string;
  date: string | null;
  amount: string | null;
  tvainc: string | null;
  tvaP: string | null;
  storno: boolean | null;
  isStorn: string | null;
}

interface TargetingStornoLink {
  noteId: string;
  date: string | null;
}

interface DumpInvoiceRecord {
  direction: SagaInvoiceDirection;
  id: string;
  selected: boolean;
  number: string | null;
  bookingDate: string | null;
  partnerAccount: string | null;
  total: string | null;
  totalDec: Decimal | null;
  unpaidDec: Decimal | null;
  invoice: SagaInvoice | null;
  rawSettlements: RawSettlementLink[];
  candidateBookingNotes: Set<string>;
  resolvedBookingNoteId: string | null;
  bookingAmbiguous: boolean;
  targetingStornoLinks: TargetingStornoLink[];
}

interface DumpNoteSettlementEntry {
  invoiceId: string;
  date: string | null;
  dateMalformed: boolean;
  dateReported: boolean;
  amount: string | null;
  isStorn: string | null;
}

/**
 * Net amount moved on `partnerAccount` across a note's `REGISTRU` rows:
 * - For booking (`mode = 'booking'`): credit minus debit for purchases, debit minus credit for sales.
 * - For settlement (`mode = 'settlement'`): debit minus credit for purchases, credit minus debit for sales.
 */
function noteNetOnPartner(
  rows: readonly SagaJournalRow[],
  direction: SagaInvoiceDirection,
  partnerAccount: string,
  mode: 'booking' | 'settlement',
): Decimal | null {
  let debit: Decimal = { units: 0n, scale: 0 };
  let credit: Decimal = { units: 0n, scale: 0 };
  for (const row of rows) {
    const matchesDebit = row.debitAccount === partnerAccount;
    const matchesCredit = row.creditAccount === partnerAccount;
    if (!matchesDebit && !matchesCredit) continue;
    if (row.amount === null) return null;
    const parsed = decimal(row.amount);
    if (!parsed) return null;
    if (matchesDebit) debit = addDecimals(debit, parsed);
    if (matchesCredit) credit = addDecimals(credit, parsed);
  }
  const creditSidePositive =
    (mode === 'booking' && direction === 'purchase') ||
    (mode === 'settlement' && direction === 'sale');
  return creditSidePositive ? subtract(credit, debit) : subtract(debit, credit);
}

function findVatRowIndices(rows: readonly SagaJournalRow[]): number[] {
  const vatRows: number[] = [];
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!;
    if (
      isVatSynthetic(accountSynthetic(row.debitAccount)) &&
      isVatSynthetic(accountSynthetic(row.creditAccount))
    ) {
      vatRows.push(index);
    }
  }
  return vatRows;
}

interface PreparedSettlementNote {
  class5ByPartner: Map<string, Set<string>>;
  accountPairs: SagaAccountSyntheticPair[];
}

function prepareSettlementNote(rows: readonly SagaJournalRow[]): PreparedSettlementNote {
  const class5ByPartner = new Map<string, Set<string>>();
  const addPartnerClass5 = (partner: string, class5: string) => {
    let set = class5ByPartner.get(partner);
    if (!set) {
      set = new Set<string>();
      class5ByPartner.set(partner, set);
    }
    set.add(class5);
  };
  const seenPairs = new Set<string>();
  const accountPairs: SagaAccountSyntheticPair[] = [];

  for (const row of rows) {
    const debitSyn = accountSynthetic(row.debitAccount);
    const creditSyn = accountSynthetic(row.creditAccount);

    if (
      row.debitAccount !== null &&
      row.debitAccount !== row.creditAccount &&
      isClass5Synthetic(creditSyn)
    ) {
      addPartnerClass5(row.debitAccount, creditSyn);
    }
    if (
      row.creditAccount !== null &&
      row.creditAccount !== row.debitAccount &&
      isClass5Synthetic(debitSyn)
    ) {
      addPartnerClass5(row.creditAccount, debitSyn);
    }

    const pairKey = `${debitSyn ?? '\0'}\u0001${creditSyn ?? '\0'}`;
    if (!seenPairs.has(pairKey)) {
      seenPairs.add(pairKey);
      accountPairs.push({ debit: debitSyn, credit: creditSyn });
    }
  }

  return { class5ByPartner, accountPairs };
}

function classifySettlement(
  raw: RawSettlementLink,
  sharedNote: boolean,
  prepared: PreparedSettlementNote,
  invoice: SagaInvoice,
  negativeInvoiceByDirAndNote: Map<string, DumpInvoiceRecord>,
): SagaInvoiceSettlement {
  const base: SagaInvoiceSettlementBase = {
    noteId: raw.noteId,
    sharedNote,
    date: raw.date,
    amount: raw.amount,
    tvainc: raw.tvainc,
    tvaP: raw.tvaP,
    storno: raw.storno,
    isStorn: raw.isStorn,
  };

  if (raw.storno === true) {
    const candidate = negativeInvoiceByDirAndNote.get(`${invoice.direction}\0${raw.noteId}`);
    return {
      ...base,
      kind: 'storno',
      stornoInvoiceId: candidate && candidate.id !== invoice.id ? candidate.id : null,
    };
  }

  if (invoice.partnerAccount !== null) {
    const class5Synthetics = prepared.class5ByPartner.get(invoice.partnerAccount);
    if (class5Synthetics?.size === 1) {
      const class5Synthetic = [...class5Synthetics][0]!;
      return {
        ...base,
        kind: 'payment',
        class5Synthetic,
      };
    }
  }

  return {
    ...base,
    kind: 'other',
    accountPairs: prepared.accountPairs.map((pair) => ({ ...pair })),
  };
}

/**
 * Reads the document and journal tables of a SAGA C database dump into a neutral model.
 * Keeps every monetary, quantity, price and rate value as exact decimal text without floats,
 * links each invoice to its `REGISTRU` booking note and `NOTE_FACTURI` settlements, and leaves
 * undocumented SAGA code fields raw rather than guessing their meanings.
 */
export async function readSagaDocuments(
  folder: string,
  options: ReadSagaDocumentsOptions = {},
): Promise<SagaDocuments> {
  const { from, to, asOf } = options;
  if (
    (from !== undefined && !isValidIsoDate(from)) ||
    (to !== undefined && !isValidIsoDate(to)) ||
    (asOf !== undefined && !isValidIsoDate(asOf)) ||
    (from !== undefined && to !== undefined && from > to)
  )
    throw new SagaDocumentsError('SAGA_DOCUMENTS_DATE_RANGE');

  const unfiltered = from === undefined && to === undefined;

  let folderStat;
  try {
    folderStat = await lstat(folder);
  } catch {
    throw new SagaDocumentsError('SAGA_DOCUMENTS_READ');
  }
  if (!folderStat.isDirectory() || folderStat.isSymbolicLink())
    throw new SagaDocumentsError('SAGA_DOCUMENTS_READ');

  const schemaPath = join(folder, 'schema.json');
  await ensureRegularFile(schemaPath);
  let schema: z.infer<typeof schemaSchema>;
  try {
    schema = schemaSchema.parse(JSON.parse(await readFile(schemaPath, 'utf8')));
  } catch {
    throw new SagaDocumentsError('SAGA_DOCUMENTS_SCHEMA');
  }

  const tables = new Map(schema.tables.map((table) => [table.name, table]));
  const rowCounts = {} as Record<SagaDocumentTable, number>;
  for (const name of sagaDocumentTables) {
    const table = tables.get(name);
    if (
      !table ||
      requiredColumns[name].some((column) => !table.columns.some((c) => c.name === column))
    )
      throw new SagaDocumentsError('SAGA_DOCUMENTS_SCHEMA');
    rowCounts[name] = table.rowCount;
  }

  const parser = new RowParser();
  const dumpPurchases = new Map<string, DumpInvoiceRecord>();
  const dumpSales = new Map<string, DumpInvoiceRecord>();
  const selectedRecords: DumpInvoiceRecord[] = [];
  const invoices: SagaInvoice[] = [];
  const overlappingIds = new Set<string>();
  const skippedNullBookingDate = { purchase: 0, sale: 0 };

  const parseInvoiceHeader = (
    direction: SagaInvoiceDirection,
    table: 'INTRARI' | 'IESIRI',
    row: Record<string, unknown>,
    rowNumber: number,
  ) => {
    const idCol = direction === 'purchase' ? 'ID_INTRARE' : 'ID_IESIRE';
    const numberCol = direction === 'purchase' ? 'NR_INTRARE' : 'NR_IESIRE';
    const accountCol = direction === 'purchase' ? 'CONT_FUR' : 'CONT_CLI';
    const fallbackId = parser.peekId(row, [idCol], rowNumber);
    const bookingProbe = probeDateValue(row.DATA);
    const rawId = row[idCol];
    const trimmedId = typeof rawId === 'string' ? rawId.trim() : '';
    const targetMap = direction === 'purchase' ? dumpPurchases : dumpSales;

    if (trimmedId !== '') {
      if (targetMap.has(trimmedId)) throw new SagaDocumentsError('SAGA_DOCUMENTS_DUPLICATE_PK');
      if (direction === 'sale' && dumpPurchases.has(trimmedId)) overlappingIds.add(trimmedId);
    }

    const keep = inDateRange(bookingProbe.date, from, to);
    if (!keep) {
      if (trimmedId === '') parser.unparseable(table, fallbackId, idCol);
      else if (bookingProbe.date === null) skippedNullBookingDate[direction]++;
      if (bookingProbe.malformed) parser.unparseable(table, trimmedId || fallbackId, 'DATA');
      if (trimmedId !== '') {
        const softTotal = softDecimal(row.TOTAL);
        const softUnpaid = softDecimal(row.NEACHITAT);
        targetMap.set(trimmedId, {
          direction,
          id: trimmedId,
          selected: false,
          number: softTrimmedText(row[numberCol]),
          bookingDate: bookingProbe.date,
          partnerAccount: softTrimmedText(row[accountCol]),
          total: softTotal,
          totalDec: softTotal !== null ? decimal(softTotal) : null,
          unpaidDec: softUnpaid !== null ? decimal(softUnpaid) : null,
          invoice: null,
          rawSettlements: [],
          candidateBookingNotes: new Set<string>(),
          resolvedBookingNoteId: null,
          bookingAmbiguous: false,
          targetingStornoLinks: [],
        });
      }
      return;
    }

    const id = parser.requiredId(row, table, fallbackId, idCol);
    const rowId = id ?? fallbackId;
    const number = parser.nullableText(row, table, rowId, numberCol);
    const nirNumber =
      direction === 'purchase' ? parser.nullableText(row, table, rowId, 'NR_NIR') : null;
    const partnerCode = parser.nullableText(row, table, rowId, 'COD');
    const partnerName = parser.nullableText(row, table, rowId, 'DENUMIRE');
    const partnerAccount = parser.nullableText(row, table, rowId, accountCol);
    const bookingDate = parser.optionalDate(row, table, rowId, 'DATA').value;
    const documentDate = parser.optionalDate(row, table, rowId, 'DATA_DOC').value;
    const dueDate = parser.optionalDate(row, table, rowId, 'SCADENT').value;
    const { parsed: cashVat, raw: tvai } = parser.flag(row, table, rowId, 'TVAI');
    const tip = parser.rawCode(row, table, rowId, 'TIP');
    if (tip === null || !knownTips.has(tip)) parser.recordUnexpected(table, 'TIP', tip);
    const tipO = parser.rawCode(row, table, rowId, 'TIP_O');
    const expectedTipO = direction === 'purchase' ? '001' : '007';
    if (tipO !== expectedTipO) parser.recordUnexpected(table, 'TIP_O', tipO);
    const base = parser.requiredDecimal(row, table, rowId, 'BAZA_TVA');
    const vat = parser.requiredDecimal(row, table, rowId, 'TVA');
    const total = parser.requiredDecimal(row, table, rowId, 'TOTAL');
    const unpaid = parser.requiredDecimal(row, table, rowId, 'NEACHITAT');

    if (id === null) return;
    const invoice: SagaInvoice = {
      direction,
      id,
      number,
      nirNumber,
      partnerCode,
      partnerName,
      partnerAccount,
      bookingDate,
      documentDate,
      dueDate,
      cashVat,
      tvai,
      tip,
      tipO,
      base,
      vat,
      total,
      unpaid,
      unpaidAsOf: null,
      settledAsStorno: false,
      booking: null,
      lines: [],
      settlements: [],
      settlementsAfterAsOf: [],
    };
    const record: DumpInvoiceRecord = {
      direction,
      id,
      selected: true,
      number,
      bookingDate,
      partnerAccount,
      total,
      totalDec: total !== null ? decimal(total) : null,
      unpaidDec: unpaid !== null ? decimal(unpaid) : null,
      invoice,
      rawSettlements: [],
      candidateBookingNotes: new Set<string>(),
      resolvedBookingNoteId: null,
      bookingAmbiguous: false,
      targetingStornoLinks: [],
    };
    invoices.push(invoice);
    selectedRecords.push(record);
    targetMap.set(id, record);
  };

  await readTableRows(folder, 'INTRARI', rowCounts.INTRARI, (row, rowNumber) =>
    parseInvoiceHeader('purchase', 'INTRARI', row, rowNumber),
  );
  await readTableRows(folder, 'IESIRI', rowCounts.IESIRI, (row, rowNumber) =>
    parseInvoiceHeader('sale', 'IESIRI', row, rowNumber),
  );

  for (const id of [...overlappingIds].sort(comparePaths)) {
    if (unfiltered || dumpPurchases.get(id)?.selected || dumpSales.get(id)?.selected)
      parser.findings.push({ code: 'INVOICE_ID_OVERLAP', table: 'IESIRI', id });
  }

  let orphanPurchaseLines = 0;
  let orphanSaleLines = 0;

  const parseLineRow = (
    direction: SagaInvoiceDirection,
    table: 'INTR_DET' | 'IES_DET',
    row: Record<string, unknown>,
    rowNumber: number,
  ) => {
    const fkCol = direction === 'purchase' ? 'ID_INTRARE' : 'ID_IESIRE';
    const targetMap = direction === 'purchase' ? dumpPurchases : dumpSales;
    const fallbackId = parser.peekId(row, ['ID_U', 'PK', fkCol], rowNumber);
    const invoiceId = parser.requiredId(row, table, fallbackId, fkCol);
    if (invoiceId === null) return;

    const record = targetMap.get(invoiceId);
    if (!record) {
      if (direction === 'purchase') orphanPurchaseLines++;
      else orphanSaleLines++;
      parser.findings.push({
        code: 'LINE_MISSING_INVOICE',
        table,
        id: fallbackId,
        invoiceId,
      });
      return;
    }

    if (!record.selected || !record.invoice) return;

    const lineId = parser.nullableText(row, table, fallbackId, 'ID_U');
    const rowId = lineId ?? fallbackId;
    const text = parser.nullableText(row, table, rowId, 'DENUMIRE');
    const unit = parser.nullableText(row, table, rowId, 'UM');
    const quantity = parser.requiredDecimal(row, table, rowId, 'CANTITATE');
    const unitPrice = parser.requiredDecimal(row, table, rowId, 'PRET_UNITAR');
    const net = parser.requiredDecimal(row, table, rowId, 'VALOARE');
    const vat = parser.requiredDecimal(row, table, rowId, 'TVA_DED');
    const total = parser.requiredDecimal(row, table, rowId, 'TOTAL');
    const rate = parser.vatRate(row, table, rowId, 'TVA_ART');
    const account = parser.nullableText(row, table, rowId, 'CONT');
    const discount = parser.optionalDecimal(row, table, rowId, 'DISCOUNT');
    let tipDed: string | null = null;
    if (direction === 'purchase') {
      tipDed = parser.rawCode(row, table, rowId, 'TIP_DED');
      if (tipDed === null || !knownTipDeds.has(tipDed))
        parser.recordUnexpected(table, 'TIP_DED', tipDed);
    }

    record.invoice.lines.push({
      id: lineId,
      text,
      unit,
      quantity,
      unitPrice,
      net,
      vat,
      total,
      rate,
      account,
      discount,
      tipDed,
    });
  };

  await readTableRows(folder, 'INTR_DET', rowCounts.INTR_DET, (row, rowNumber) =>
    parseLineRow('purchase', 'INTR_DET', row, rowNumber),
  );
  await readTableRows(folder, 'IES_DET', rowCounts.IES_DET, (row, rowNumber) =>
    parseLineRow('sale', 'IES_DET', row, rowNumber),
  );

  const noteEntriesByNote = new Map<string, DumpNoteSettlementEntry[]>();
  const selectedSettlementNoteIds = new Set<string>();
  let orphanSettlements = 0;

  await readTableRows(folder, 'NOTE_FACTURI', rowCounts.NOTE_FACTURI, (row, rowNumber) => {
    const fallbackId = parser.peekId(row, ['ID_NOTA', 'PK', 'ID_FACTURA'], rowNumber);
    const noteId = parser.requiredId(row, 'NOTE_FACTURI', fallbackId, 'ID_NOTA');
    const invoiceId = parser.requiredId(row, 'NOTE_FACTURI', noteId ?? fallbackId, 'ID_FACTURA');
    if (noteId === null || invoiceId === null) return;

    const purchase = dumpPurchases.get(invoiceId);
    const sale = dumpSales.get(invoiceId);
    if (!purchase && !sale) orphanSettlements++;

    const selectedTargets: DumpInvoiceRecord[] = [];
    if (purchase?.selected) selectedTargets.push(purchase);
    if (sale?.selected) selectedTargets.push(sale);

    let entries = noteEntriesByNote.get(noteId);
    if (!entries) {
      entries = [];
      noteEntriesByNote.set(noteId, entries);
    }

    if (selectedTargets.length === 0) {
      if (unfiltered) {
        const parsedDate = parser.optionalDate(row, 'NOTE_FACTURI', noteId, 'DATA');
        if (asOf !== undefined && parsedDate.value === null && !parsedDate.failed) {
          parser.unparseable('NOTE_FACTURI', noteId, 'DATA');
        }
        const amount = parser.requiredDecimal(row, 'NOTE_FACTURI', noteId, 'SUMA');
        parser.rawOptionalDecimal(row, 'NOTE_FACTURI', noteId, 'TVAINC');
        parser.rawOptionalDecimal(row, 'NOTE_FACTURI', noteId, 'TVA_P');
        const { raw: isStorn } = parser.flag(row, 'NOTE_FACTURI', noteId, 'IS_STORN');
        entries.push({
          invoiceId,
          date: parsedDate.value,
          dateMalformed: parsedDate.failed,
          dateReported: true,
          amount,
          isStorn,
        });
      } else {
        const dateProbe = probeDateValue(row.DATA);
        const rawIsStorn = typeof row.IS_STORN === 'string' ? row.IS_STORN.trim() : null;
        entries.push({
          invoiceId,
          date: dateProbe.date,
          dateMalformed: dateProbe.malformed,
          dateReported: false,
          amount: softDecimal(row.SUMA),
          isStorn: rawIsStorn,
        });
      }
      return;
    }

    const parsedDate = parser.optionalDate(row, 'NOTE_FACTURI', noteId, 'DATA');
    if (asOf !== undefined && parsedDate.value === null && !parsedDate.failed) {
      parser.unparseable('NOTE_FACTURI', noteId, 'DATA');
    }
    const date = parsedDate.value;
    const amount = parser.requiredDecimal(row, 'NOTE_FACTURI', noteId, 'SUMA');
    const tvainc = parser.rawOptionalDecimal(row, 'NOTE_FACTURI', noteId, 'TVAINC');
    const tvaP = parser.rawOptionalDecimal(row, 'NOTE_FACTURI', noteId, 'TVA_P');
    const { parsed: storno, raw: isStorn } = parser.flag(row, 'NOTE_FACTURI', noteId, 'IS_STORN');
    entries.push({
      invoiceId,
      date,
      dateMalformed: parsedDate.failed,
      dateReported: true,
      amount,
      isStorn,
    });
    selectedSettlementNoteIds.add(noteId);

    for (const target of selectedTargets) {
      target.rawSettlements.push({
        noteId,
        date,
        amount,
        tvainc,
        tvaP,
        storno,
        isStorn,
      });
    }
  });

  // Index selected invoices and all negative dump invoices with a non-empty number so booking
  // lookup in REGISTRU is O(1) and storno targets resolve even outside [from, to].
  const indexedRecords: DumpInvoiceRecord[] = [];
  const bookingIndex = new Map<string, DumpInvoiceRecord[]>();
  const indexForBooking = (record: DumpInvoiceRecord) => {
    if (record.bookingDate === null || record.partnerAccount === null || record.number === null)
      return;
    const key = `${record.direction}\0${record.bookingDate}\0${record.number}`;
    let bucket = bookingIndex.get(key);
    if (!bucket) {
      bucket = [];
      bookingIndex.set(key, bucket);
    }
    bucket.push(record);
  };
  for (const record of dumpPurchases.values()) {
    if (record.selected || (record.totalDec !== null && record.totalDec.units < 0n)) {
      indexedRecords.push(record);
      indexForBooking(record);
    }
  }
  for (const record of dumpSales.values()) {
    if (record.selected || (record.totalDec !== null && record.totalDec.units < 0n)) {
      indexedRecords.push(record);
      indexForBooking(record);
    }
  }

  const trackedSettlementNoteIds = unfiltered
    ? new Set<string>(noteEntriesByNote.keys())
    : selectedSettlementNoteIds;
  const presentSettlementNoteIds = new Set<string>();
  const neededNoteIds = new Set<string>(trackedSettlementNoteIds);
  const registruRowsByNote = new Map<string, SagaJournalRow[]>();

  const parseRegistruRow = (row: Record<string, unknown>, rowNumber: number) => {
    const fallbackId = parser.peekId(row, ['ID_NOTA', 'PK'], rowNumber);
    const noteId = parser.requiredId(row, 'REGISTRU', fallbackId, 'ID_NOTA');
    const rowId = noteId ?? fallbackId;
    const debitAccount = parser.nullableText(row, 'REGISTRU', rowId, 'CONT_D');
    const creditAccount = parser.nullableText(row, 'REGISTRU', rowId, 'CONT_C');
    const amount = parser.requiredDecimal(row, 'REGISTRU', rowId, 'SUMA');
    const currency = parser.nullableText(row, 'REGISTRU', rowId, 'COD_VALUTA');
    const rate = parser.optionalDecimal(row, 'REGISTRU', rowId, 'CURS');
    const debitTaxType = parser.nullableText(row, 'REGISTRU', rowId, 'TIP_TAXA_D');
    const debitTaxCode = parser.nullableText(row, 'REGISTRU', rowId, 'COD_TAXA_D');
    const creditTaxType = parser.nullableText(row, 'REGISTRU', rowId, 'TIP_TAXA_C');
    const creditTaxCode = parser.nullableText(row, 'REGISTRU', rowId, 'COD_TAXA_C');
    const date = parser.optionalDate(row, 'REGISTRU', rowId, 'DATA').value;
    const felD = parser.rawCode(row, 'REGISTRU', rowId, 'FEL_D');
    if (felD === null || !knownFelDs.has(felD)) parser.recordUnexpected('REGISTRU', 'FEL_D', felD);
    const ndp = parser.nullableText(row, 'REGISTRU', rowId, 'NDP');
    return {
      noteId,
      journalRow: {
        debitAccount,
        creditAccount,
        amount,
        currency,
        rate,
        debitTaxType,
        debitTaxCode,
        creditTaxType,
        creditTaxCode,
        date,
        felD,
        ndp,
      } satisfies SagaJournalRow,
    };
  };

  // First streaming pass: discover which REGISTRU note ids settle or book indexed invoices,
  // keeping memory proportional to selected notes instead of buffering every journal row.
  await readTableRows(folder, 'REGISTRU', rowCounts.REGISTRU, (row) => {
    const rawNoteId = row.ID_NOTA;
    const trimmedNoteId = typeof rawNoteId === 'string' ? rawNoteId.trim() : '';
    if (trimmedNoteId === '') return;
    if (trackedSettlementNoteIds.has(trimmedNoteId)) presentSettlementNoteIds.add(trimmedNoteId);

    const rawFelD = typeof row.FEL_D === 'string' ? row.FEL_D.trim() : '';
    if (rawFelD === 'Intrari' || rawFelD === 'Iesiri') {
      const dir: SagaInvoiceDirection = rawFelD === 'Intrari' ? 'purchase' : 'sale';
      const trimmedData = softTrimmedText(row.DATA);
      const trimmedNdp = softTrimmedText(row.NDP);
      if (trimmedData !== null && trimmedNdp !== null) {
        const candidates = bookingIndex.get(`${dir}\0${trimmedData}\0${trimmedNdp}`);
        if (candidates) {
          const contD = softTrimmedText(row.CONT_D);
          const contC = softTrimmedText(row.CONT_C);
          for (const candidate of candidates) {
            if (contD === candidate.partnerAccount || contC === candidate.partnerAccount) {
              candidate.candidateBookingNotes.add(trimmedNoteId);
              neededNoteIds.add(trimmedNoteId);
            }
          }
        }
      }
    }
  });

  // Second streaming pass: parse needed notes (and all rows on unfiltered runs for full validation).
  await readTableRows(folder, 'REGISTRU', rowCounts.REGISTRU, (row, rowNumber) => {
    const rawNoteId = row.ID_NOTA;
    const trimmedNoteId = typeof rawNoteId === 'string' ? rawNoteId.trim() : '';
    if (!unfiltered && trimmedNoteId !== '' && !neededNoteIds.has(trimmedNoteId)) return;

    const { noteId, journalRow } = parseRegistruRow(row, rowNumber);
    if (noteId !== null && neededNoteIds.has(noteId)) {
      let list = registruRowsByNote.get(noteId);
      if (!list) {
        list = [];
        registruRowsByNote.set(noteId, list);
      }
      list.push(journalRow);
    }
  });

  // Resolve booking notes for every indexed invoice (all selected invoices + negative invoices).
  const resolveBooking = (record: DumpInvoiceRecord) => {
    const candidates = [...record.candidateBookingNotes].sort(comparePaths);
    if (candidates.length === 1) {
      record.resolvedBookingNoteId = candidates[0]!;
      return;
    }
    if (candidates.length > 1) {
      if (record.totalDec !== null && record.partnerAccount !== null) {
        const matchingTotal = candidates.filter((noteId) => {
          const rows = registruRowsByNote.get(noteId) ?? [];
          const net = noteNetOnPartner(rows, record.direction, record.partnerAccount!, 'booking');
          return net !== null && decimalsEqual(net, record.totalDec!);
        });
        if (matchingTotal.length === 1) {
          record.resolvedBookingNoteId = matchingTotal[0]!;
          return;
        }
        if (matchingTotal.length > 1) {
          record.bookingAmbiguous = true;
          return;
        }
      } else {
        record.bookingAmbiguous = true;
        return;
      }
    }
  };

  const claimantsByBookingNote = new Map<string, DumpInvoiceRecord[]>();
  for (const record of indexedRecords) {
    resolveBooking(record);
    if (record.resolvedBookingNoteId !== null) {
      let claimants = claimantsByBookingNote.get(record.resolvedBookingNoteId);
      if (!claimants) {
        claimants = [];
        claimantsByBookingNote.set(record.resolvedBookingNoteId, claimants);
      }
      claimants.push(record);
    }
  }

  let bookingNotesClaimedTwice = 0;
  for (const [noteId, claimants] of claimantsByBookingNote) {
    if (claimants.length <= 1) continue;
    if (claimants.some((claimant) => claimant.selected)) {
      bookingNotesClaimedTwice++;
    }
    const rows = registruRowsByNote.get(noteId) ?? [];
    const matchingTotal = claimants.filter((claimant) => {
      if (claimant.totalDec === null || claimant.partnerAccount === null) return false;
      const net = noteNetOnPartner(rows, claimant.direction, claimant.partnerAccount, 'booking');
      return net !== null && decimalsEqual(net, claimant.totalDec);
    });
    if (matchingTotal.length === 1) {
      const winner = matchingTotal[0]!;
      for (const claimant of claimants) {
        if (claimant !== winner) {
          claimant.resolvedBookingNoteId = null;
        }
      }
    } else {
      for (const claimant of claimants) {
        claimant.resolvedBookingNoteId = null;
        claimant.bookingAmbiguous = true;
      }
    }
  }

  const negativeInvoiceByDirAndNote = new Map<string, DumpInvoiceRecord>();
  for (const record of indexedRecords) {
    if (
      record.totalDec !== null &&
      record.totalDec.units < 0n &&
      record.resolvedBookingNoteId !== null
    ) {
      negativeInvoiceByDirAndNote.set(
        `${record.direction}\0${record.resolvedBookingNoteId}`,
        record,
      );
    }
  }

  // Mark negative invoices targeted by another invoice's IS_STORN = "1" link across the dump.
  for (const [noteId, entries] of noteEntriesByNote) {
    for (const entry of entries) {
      if (entry.isStorn !== '1') continue;
      for (const dir of ['purchase', 'sale'] as const) {
        const hostMap = dir === 'purchase' ? dumpPurchases : dumpSales;
        if (!hostMap.has(entry.invoiceId)) continue;
        const targetNeg = negativeInvoiceByDirAndNote.get(`${dir}\0${noteId}`);
        if (targetNeg && targetNeg.id !== entry.invoiceId) {
          targetNeg.targetingStornoLinks.push({ noteId, date: entry.date });
          if (
            targetNeg.selected &&
            !entry.dateReported &&
            (entry.dateMalformed || (asOf !== undefined && entry.date === null))
          ) {
            entry.dateReported = true;
            parser.unparseable('NOTE_FACTURI', noteId, 'DATA');
          }
        }
      }
    }
  }

  const sharedDumpNoteIds = new Set<string>();
  for (const [noteId, entries] of noteEntriesByNote) {
    const distinctInvoices = new Set(entries.map((entry) => entry.invoiceId));
    if (distinctInvoices.size > 1) {
      sharedDumpNoteIds.add(noteId);
    }
  }

  const noteIdsToCheck = [...trackedSettlementNoteIds];
  for (const noteId of noteIdsToCheck.sort(comparePaths)) {
    if (!presentSettlementNoteIds.has(noteId)) {
      parser.findings.push({
        code: 'NOTE_MISSING_IN_REGISTRU',
        table: 'NOTE_FACTURI',
        id: noteId,
      });
      continue;
    }

    if (!sharedDumpNoteIds.has(noteId)) continue;
    const entries = noteEntriesByNote.get(noteId) ?? [];
    if (entries.some((entry) => entry.amount === null)) continue;

    const rows = registruRowsByNote.get(noteId);
    if (!rows) continue;

    const distinctInvoices = new Set(entries.map((entry) => entry.invoiceId));

    const purchasePartners = new Set<string>();
    const salePartners = new Set<string>();
    let missingPartner = false;
    for (const invoiceId of distinctInvoices) {
      const targets: DumpInvoiceRecord[] = [];
      const p = dumpPurchases.get(invoiceId);
      if (p) targets.push(p);
      const s = dumpSales.get(invoiceId);
      if (s) targets.push(s);
      if (targets.length === 0) {
        missingPartner = true;
        break;
      }
      for (const target of targets) {
        if (target.partnerAccount === null) {
          missingPartner = true;
          break;
        }
        if (target.direction === 'purchase') purchasePartners.add(target.partnerAccount);
        else salePartners.add(target.partnerAccount);
      }
      if (missingPartner) break;
    }
    if (missingPartner) continue;

    let movedSum: Decimal = { units: 0n, scale: 0 };
    let moveParseFailed = false;
    for (const row of rows) {
      const debitPurchase = row.debitAccount !== null && purchasePartners.has(row.debitAccount);
      const creditPurchase = row.creditAccount !== null && purchasePartners.has(row.creditAccount);
      const debitSale = row.debitAccount !== null && salePartners.has(row.debitAccount);
      const creditSale = row.creditAccount !== null && salePartners.has(row.creditAccount);
      if (!debitPurchase && !creditPurchase && !debitSale && !creditSale) continue;
      if (row.amount === null) {
        moveParseFailed = true;
        break;
      }
      const parsed = decimal(row.amount);
      if (!parsed) {
        moveParseFailed = true;
        break;
      }
      if (debitPurchase) movedSum = addDecimals(movedSum, parsed);
      if (creditPurchase) movedSum = subtract(movedSum, parsed);
      if (creditSale) movedSum = addDecimals(movedSum, parsed);
      if (debitSale) movedSum = subtract(movedSum, parsed);
    }
    if (moveParseFailed) continue;

    const settledSum = sumDecimals(entries.map((entry) => entry.amount!));
    if (decimalGreaterThan(settledSum, movedSum)) {
      parser.findings.push({
        code: 'SETTLEMENT_NOTE_SHARED_MISMATCH',
        table: 'NOTE_FACTURI',
        id: noteId,
      });
    }
  }

  const preparedNotes = new Map<string, PreparedSettlementNote>();
  const emptyPreparedNote = prepareSettlementNote([]);
  const getPreparedNote = (noteId: string): PreparedSettlementNote => {
    const cached = preparedNotes.get(noteId);
    if (cached) return cached;
    const rows = registruRowsByNote.get(noteId);
    if (!rows) return emptyPreparedNote;
    const prepared = prepareSettlementNote(rows);
    preparedNotes.set(noteId, prepared);
    return prepared;
  };

  let invoicesWithLines = 0;
  let invoicesWithoutLines = 0;
  let invoicesWithBooking = 0;
  let invoicesZeroTotalWithoutBooking = 0;
  let invoicesMissingBooking = 0;
  let invoicesAmbiguousBooking = 0;
  let invoicesWithSettlements = 0;
  let invoicesWithoutSettlements = 0;
  let linesAttached = 0;
  let settlementsAttached = 0;
  const distinctBookingNoteIds = new Set<string>();
  const outputNoteIds = new Set<string>();

  for (const record of selectedRecords) {
    const invoice = record.invoice!;
    const table = invoice.direction === 'purchase' ? 'INTRARI' : 'IESIRI';
    linesAttached += invoice.lines.length;

    if (invoice.lines.length === 0) {
      invoicesWithoutLines++;
      parser.findings.push({ code: 'INVOICE_WITHOUT_LINES', table, id: invoice.id });
    } else {
      invoicesWithLines++;
      const fields: SagaHeaderTotalField[] = [];
      if (invoice.base !== null && invoice.lines.every((line) => line.net !== null)) {
        const lineBase = sumDecimals(invoice.lines.map((line) => line.net!));
        if (!decimalsEqual(decimal(invoice.base)!, lineBase)) fields.push('base');
      }
      if (invoice.vat !== null && invoice.lines.every((line) => line.vat !== null)) {
        const lineVat = sumDecimals(invoice.lines.map((line) => line.vat!));
        if (!decimalsEqual(decimal(invoice.vat)!, lineVat)) fields.push('vat');
      }
      if (invoice.total !== null && invoice.lines.every((line) => line.total !== null)) {
        const lineTotal = sumDecimals(invoice.lines.map((line) => line.total!));
        if (!decimalsEqual(decimal(invoice.total)!, lineTotal)) fields.push('total');
      }
      if (fields.length > 0)
        parser.findings.push({
          code: 'HEADER_TOTALS_MISMATCH',
          table,
          id: invoice.id,
          fields,
        });
    }

    if (record.resolvedBookingNoteId !== null) {
      const bookingRows = registruRowsByNote.get(record.resolvedBookingNoteId) ?? [];
      invoice.booking = { noteId: record.resolvedBookingNoteId };
      if (registruRowsByNote.has(record.resolvedBookingNoteId))
        outputNoteIds.add(record.resolvedBookingNoteId);
      invoicesWithBooking++;
      distinctBookingNoteIds.add(record.resolvedBookingNoteId);

      if (record.totalDec !== null && invoice.partnerAccount !== null) {
        const net = noteNetOnPartner(
          bookingRows,
          invoice.direction,
          invoice.partnerAccount,
          'booking',
        );
        if (net !== null && !decimalsEqual(net, record.totalDec)) {
          parser.findings.push({ code: 'BOOKING_TOTAL_MISMATCH', table, id: invoice.id });
        }
      }
    } else if (record.bookingAmbiguous) {
      invoicesAmbiguousBooking++;
      parser.findings.push({ code: 'BOOKING_NOTE_AMBIGUOUS', table, id: invoice.id });
    } else if (record.totalDec !== null && record.totalDec.units === 0n) {
      invoicesZeroTotalWithoutBooking++;
    } else {
      invoicesMissingBooking++;
      parser.findings.push({ code: 'BOOKING_NOTE_MISSING', table, id: invoice.id });
    }

    const classified = record.rawSettlements.map((raw) => {
      if (registruRowsByNote.has(raw.noteId)) outputNoteIds.add(raw.noteId);
      return classifySettlement(
        raw,
        sharedDumpNoteIds.has(raw.noteId),
        getPreparedNote(raw.noteId),
        invoice,
        negativeInvoiceByDirAndNote,
      );
    });
    settlementsAttached += classified.length;
    if (classified.length === 0) invoicesWithoutSettlements++;
    else invoicesWithSettlements++;

    const settledByDumpStorno =
      record.totalDec !== null &&
      record.totalDec.units < 0n &&
      record.targetingStornoLinks.length > 0 &&
      record.unpaidDec !== null &&
      record.unpaidDec.units === 0n &&
      classified.length === 0;

    if (asOf === undefined) {
      invoice.settlements = classified;
      invoice.settlementsAfterAsOf = [];
      invoice.unpaidAsOf = null;
      invoice.settledAsStorno = settledByDumpStorno;
    } else if (invoice.bookingDate !== null && invoice.bookingDate > asOf) {
      invoice.settlements = [];
      invoice.settlementsAfterAsOf = classified;
      invoice.unpaidAsOf = null;
      invoice.settledAsStorno = false;
    } else {
      let hasUndatedSettlement = false;
      for (const settlement of classified) {
        if (settlement.date === null) {
          hasUndatedSettlement = true;
          invoice.settlements.push(settlement);
        } else if (settlement.date > asOf) {
          invoice.settlementsAfterAsOf.push(settlement);
        } else {
          invoice.settlements.push(settlement);
        }
      }

      if (invoice.bookingDate === null) {
        invoice.unpaidAsOf = null;
        invoice.settledAsStorno = false;
      } else if (settledByDumpStorno) {
        if (record.targetingStornoLinks.some((link) => link.date === null)) {
          invoice.settledAsStorno = false;
          invoice.unpaidAsOf = null;
        } else if (record.targetingStornoLinks.every((link) => link.date! <= asOf)) {
          invoice.settledAsStorno = true;
          invoice.unpaidAsOf = invoice.unpaid;
        } else {
          invoice.settledAsStorno = false;
          invoice.unpaidAsOf = invoice.total;
        }
      } else {
        invoice.settledAsStorno = false;
        if (
          !hasUndatedSettlement &&
          record.unpaidDec !== null &&
          invoice.settlementsAfterAsOf.every((settlement) => settlement.amount !== null)
        ) {
          const afterSum = sumDecimals(
            invoice.settlementsAfterAsOf.map((settlement) => settlement.amount!),
          );
          invoice.unpaidAsOf = formatScaledDecimal(addDecimals(record.unpaidDec, afterSum));
        } else {
          invoice.unpaidAsOf = null;
        }
      }
    }

    if (
      !settledByDumpStorno &&
      record.totalDec !== null &&
      record.unpaidDec !== null &&
      classified.every((settlement) => settlement.amount !== null)
    ) {
      const settledSum = sumDecimals(classified.map((settlement) => settlement.amount!));
      if (!decimalsEqual(addDecimals(settledSum, record.unpaidDec), record.totalDec)) {
        parser.findings.push({ code: 'SETTLEMENT_TOTAL_MISMATCH', table, id: invoice.id });
      }
    }
  }

  const selectedRowsByNote = new Map<string, number>();
  for (const rec of selectedRecords) {
    for (const raw of rec.rawSettlements) {
      selectedRowsByNote.set(raw.noteId, (selectedRowsByNote.get(raw.noteId) ?? 0) + 1);
    }
  }

  let settlementNoteIdsInRegistru = 0;
  let sharedSettlementNoteIds = 0;
  let settlementRowsInSharedNotes = 0;
  for (const noteId of selectedSettlementNoteIds) {
    if (presentSettlementNoteIds.has(noteId)) settlementNoteIdsInRegistru++;
    if (sharedDumpNoteIds.has(noteId)) {
      sharedSettlementNoteIds++;
      settlementRowsInSharedNotes += selectedRowsByNote.get(noteId) ?? 0;
    }
  }

  const notes: Record<string, SagaJournalNote> = {};
  for (const noteId of [...outputNoteIds].sort(comparePaths)) {
    const rows = registruRowsByNote.get(noteId);
    if (rows) {
      notes[noteId] = {
        rows,
        vatRows: findVatRowIndices(rows),
      };
    }
  }

  return {
    range: { from: from ?? null, to: to ?? null },
    asOf: asOf ?? null,
    invoices,
    notes,
    unexpectedValues: parser.unexpectedValues(),
    joinCoverage: {
      invoicesTotal: invoices.length,
      invoicesSkippedNullBookingDate: skippedNullBookingDate,
      invoicesWithLines,
      invoicesWithoutLines,
      invoicesWithBooking,
      invoicesZeroTotalWithoutBooking,
      invoicesMissingBooking,
      invoicesAmbiguousBooking,
      invoicesWithSettlements,
      invoicesWithoutSettlements,
      linesAttached,
      orphanLines: { purchase: orphanPurchaseLines, sale: orphanSaleLines },
      settlementsAttached,
      orphanSettlements,
      distinctBookingNoteIds: distinctBookingNoteIds.size,
      bookingNotesClaimedTwice,
      distinctSettlementNoteIds: selectedSettlementNoteIds.size,
      sharedSettlementNoteIds,
      settlementRowsInSharedNotes,
      settlementNoteIdsInRegistru,
      settlementNoteIdsMissingFromRegistru:
        selectedSettlementNoteIds.size - settlementNoteIdsInRegistru,
      registruRowsTotal: rowCounts.REGISTRU,
    },
    findings: parser.findings,
  };
}

function sortedCounts(counts: Map<string, number>): Record<string, number> {
  return Object.fromEntries([...counts].sort(([a], [b]) => comparePaths(a, b)));
}

function increment(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

/**
 * Bounded code keys ensure malformed source cells cannot smuggle names, document numbers,
 * fiscal codes or monetary amounts into counts-only CLI output.
 */
function safeCodeBucket(value: string | null, pattern: RegExp): string {
  if (value === null) return '<null>';
  if (value === '') return '';
  return pattern.test(value) ? value : '<other>';
}

function safeSyntheticBucket(synthetic: string | null): string {
  if (synthetic === null || synthetic === '') return '<empty>';
  return /^\d{3,4}$/.test(synthetic) ? synthetic : '<other>';
}

function lineAccountPrefix(account: string | null): string {
  if (account === null || account === '') return '<empty>';
  const match = /^(\d{3})/.exec(account);
  return match ? match[1]! : '<other>';
}

function emptyBookingCoverage(): SagaBookingCoverageCounts {
  return { one: 0, zeroTotalWithoutNote: 0, missing: 0, ambiguous: 0 };
}

function summarizeSettlementList(
  settlements: readonly SagaInvoiceSettlement[],
): SagaSettlementSummaryCounts {
  const byKind = { payment: 0, storno: 0, other: 0 };
  let stornoUnresolved = 0;
  const paymentsByClass5 = new Map<string, number>();
  const otherByPair = new Map<string, number>();
  const byStorno = new Map<string, number>();

  for (const settlement of settlements) {
    byKind[settlement.kind]++;
    increment(byStorno, safeCodeBucket(settlement.isStorn, /^[A-Z0-9]$/));
    if (settlement.kind === 'payment') {
      increment(
        paymentsByClass5,
        /^5\d{2,3}$/.test(settlement.class5Synthetic) ? settlement.class5Synthetic : '<other>',
      );
    } else if (settlement.kind === 'storno') {
      if (settlement.stornoInvoiceId === null) stornoUnresolved++;
    } else if (settlement.kind === 'other') {
      if (settlement.accountPairs.length === 0) {
        increment(otherByPair, '<missing>');
      } else {
        const distinctPairs = [
          ...new Set(
            settlement.accountPairs.map(
              (pair) => `${safeSyntheticBucket(pair.debit)}=${safeSyntheticBucket(pair.credit)}`,
            ),
          ),
        ].sort(comparePaths);
        increment(otherByPair, distinctPairs.join(' + '));
      }
    }
  }

  return {
    total: settlements.length,
    byKind,
    stornoUnresolved,
    paymentsByClass5Synthetic: sortedCounts(paymentsByClass5),
    otherByAccountPair: sortedCounts(otherByPair),
    byStorno: sortedCounts(byStorno),
  };
}

/** Projects a `SagaDocuments` model to shareable counts only, with zero source identifiers or amounts. */
export function summarizeSagaDocuments(model: SagaDocuments): SagaDocumentsSummary {
  const byYear = {
    purchase: new Map<string, SagaDirectionYearCounts>(),
    sale: new Map<string, SagaDirectionYearCounts>(),
  };
  const totals = {
    purchase: { invoices: 0, lines: 0 },
    sale: { invoices: 0, lines: 0 },
  };
  const bookingTotals = {
    purchase: emptyBookingCoverage(),
    sale: emptyBookingCoverage(),
  };
  const bookingByYear = {
    purchase: new Map<string, SagaBookingCoverageCounts>(),
    sale: new Map<string, SagaBookingCoverageCounts>(),
  };
  const invoiceSettlementStatus: SagaInvoiceSettlementStatusCounts = {
    unsettled: 0,
    partlySettled: 0,
    settled: 0,
    overpaid: 0,
    settledAsStorno: 0,
    bookedAfterAsOf: 0,
    unparseable: 0,
  };

  const ambiguousIds = new Set<string>();
  const missingBookingIds = new Set<string>();
  const findingCounts = new Map<string, number>();
  for (const finding of model.findings) {
    increment(findingCounts, finding.code);
    if (finding.code === 'BOOKING_NOTE_AMBIGUOUS')
      ambiguousIds.add(`${finding.table}\0${finding.id}`);
    else if (finding.code === 'BOOKING_NOTE_MISSING')
      missingBookingIds.add(`${finding.table}\0${finding.id}`);
  }

  const tipCounts = new Map<string, number>();
  const tvaiCounts = new Map<string, number>();
  const tipOCounts = new Map<string, number>();
  const tipDedCounts = new Map<string, number>();
  const tvaArtCounts = new Map<string, number>();
  const isStornCounts = new Map<string, number>();
  const accountPrefixCounts = new Map<string, number>();
  const activeSettlements: SagaInvoiceSettlement[] = [];
  const postAsOfSettlements: SagaInvoiceSettlement[] = [];

  for (const invoice of model.invoices) {
    const year = invoice.bookingDate ? invoice.bookingDate.slice(0, 4) : '<null>';
    const table = invoice.direction === 'purchase' ? 'INTRARI' : 'IESIRI';
    const dirTotals = totals[invoice.direction];
    dirTotals.invoices++;
    dirTotals.lines += invoice.lines.length;

    const dirYears = byYear[invoice.direction];
    const yearEntry = dirYears.get(year) ?? { invoices: 0, lines: 0 };
    yearEntry.invoices++;
    yearEntry.lines += invoice.lines.length;
    dirYears.set(year, yearEntry);

    const dirBookingTotal = bookingTotals[invoice.direction];
    const dirBookingYears = bookingByYear[invoice.direction];
    const bookingYearEntry = dirBookingYears.get(year) ?? emptyBookingCoverage();
    if (invoice.booking !== null) {
      dirBookingTotal.one++;
      bookingYearEntry.one++;
    } else if (ambiguousIds.has(`${table}\0${invoice.id}`)) {
      dirBookingTotal.ambiguous++;
      bookingYearEntry.ambiguous++;
    } else if (missingBookingIds.has(`${table}\0${invoice.id}`)) {
      dirBookingTotal.missing++;
      bookingYearEntry.missing++;
    } else {
      dirBookingTotal.zeroTotalWithoutNote++;
      bookingYearEntry.zeroTotalWithoutNote++;
    }
    dirBookingYears.set(year, bookingYearEntry);

    if (model.asOf !== null && invoice.bookingDate !== null && invoice.bookingDate > model.asOf) {
      invoiceSettlementStatus.bookedAfterAsOf++;
    } else if (invoice.settledAsStorno) {
      invoiceSettlementStatus.settledAsStorno++;
    } else {
      const effectiveUnpaid = model.asOf !== null ? invoice.unpaidAsOf : invoice.unpaid;
      const totalDec = invoice.total !== null ? decimal(invoice.total) : null;
      const unpaidDec = effectiveUnpaid !== null ? decimal(effectiveUnpaid) : null;
      if (totalDec === null || unpaidDec === null) {
        invoiceSettlementStatus.unparseable++;
      } else if (unpaidDec.units === 0n) {
        invoiceSettlementStatus.settled++;
      } else if (decimalsEqual(unpaidDec, totalDec)) {
        invoiceSettlementStatus.unsettled++;
      } else if (
        (totalDec.units >= 0n && unpaidDec.units < 0n) ||
        (totalDec.units < 0n && unpaidDec.units > 0n)
      ) {
        invoiceSettlementStatus.overpaid++;
      } else {
        invoiceSettlementStatus.partlySettled++;
      }
    }

    increment(tipCounts, safeCodeBucket(invoice.tip, /^[A-Z]{1,2}$/));
    increment(tvaiCounts, safeCodeBucket(invoice.tvai, /^[A-Z0-9]$/));
    increment(tipOCounts, safeCodeBucket(invoice.tipO, /^(?:\d{3}|[A-Z]{1,3})$/));

    for (const line of invoice.lines) {
      increment(tvaArtCounts, safeCodeBucket(line.rate, /^\d{1,2}(?:\.0+)?$/));
      increment(accountPrefixCounts, lineAccountPrefix(line.account));
      if (invoice.direction === 'purchase')
        increment(tipDedCounts, safeCodeBucket(line.tipDed, /^[A-Z]{1,2}$/));
    }

    for (const settlement of invoice.settlements) {
      activeSettlements.push(settlement);
      increment(isStornCounts, safeCodeBucket(settlement.isStorn, /^[A-Z0-9]$/));
    }
    for (const settlement of invoice.settlementsAfterAsOf) {
      postAsOfSettlements.push(settlement);
      increment(isStornCounts, safeCodeBucket(settlement.isStorn, /^[A-Z0-9]$/));
    }
  }

  const sortMap = <T>(map: Map<string, T>) =>
    Object.fromEntries([...map].sort(([a], [b]) => comparePaths(a, b)));

  return {
    range: model.range,
    asOf: model.asOf,
    totals,
    byDirectionAndYear: {
      purchase: sortMap(byYear.purchase),
      sale: sortMap(byYear.sale),
    },
    bookingCoverage: {
      totals: bookingTotals,
      byDirectionAndYear: {
        purchase: sortMap(bookingByYear.purchase),
        sale: sortMap(bookingByYear.sale),
      },
    },
    settlements: summarizeSettlementList(activeSettlements),
    settlementsAfterAsOf: model.asOf !== null ? summarizeSettlementList(postAsOfSettlements) : null,
    invoiceSettlementStatus,
    sharedNotes: {
      distinctSettlementNotes: model.joinCoverage.distinctSettlementNoteIds,
      sharedNotes: model.joinCoverage.sharedSettlementNoteIds,
      settlementRowsInSharedNotes: model.joinCoverage.settlementRowsInSharedNotes,
    },
    distributions: {
      TIP: sortedCounts(tipCounts),
      TVAI: sortedCounts(tvaiCounts),
      TIP_O: sortedCounts(tipOCounts),
      TIP_DED: sortedCounts(tipDedCounts),
      TVA_ART: sortedCounts(tvaArtCounts),
      IS_STORN: sortedCounts(isStornCounts),
      lineAccountPrefix3: sortedCounts(accountPrefixCounts),
    },
    joinCoverage: model.joinCoverage,
    findingsByCode: sortedCounts(findingCounts),
  };
}
