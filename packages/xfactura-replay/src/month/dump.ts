/*
 * What the month driver reads from a SAGA dump beyond the documents and the partner and account
 * tables: the company's own row (SOCIET), the journal rows of the year up to the month's end
 * (REGISTRU), from which the bank statements are rendered, each account's balance at the year's
 * start (CONTURI) and the partners' addresses (CLIENTI, FURNIZORI). Text is trimmed (SAGA pads its
 * codes, `'5311   '`); amounts stay exact decimal strings.
 */
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { amount, delta } from '../compare/decimal';
import { readTableRows } from '../read/saga-documents';
import { money } from '../run/amounts';
import { MonthError } from './assumptions';

const schemaSchema = z.object({
  tables: z.array(
    z.object({
      name: z.string(),
      rowCount: z.number().int().nonnegative(),
      columns: z.array(z.object({ name: z.string() })),
    }),
  ),
});
type Schema = z.infer<typeof schemaSchema>;

async function readSchema(folder: string): Promise<Schema> {
  try {
    return schemaSchema.parse(JSON.parse(await readFile(join(folder, 'schema.json'), 'utf8')));
  } catch {
    throw new MonthError('SAGA_MONTH_SCHEMA');
  }
}

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

/** A small table's rows, read whole; null when the dump does not hold the table. */
async function readSmallTable(
  folder: string,
  schema: Schema,
  name: string,
): Promise<{ columns: Set<string>; rows: Record<string, unknown>[] } | null> {
  const table = schema.tables.find((item) => item.name === name);
  if (!table) return null;
  let rows: unknown[];
  try {
    const path = join(folder, `${name}.jsonl`);
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('unsafe');
    rows = (await readFile(path, 'utf8'))
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line): unknown => JSON.parse(line));
  } catch {
    throw new MonthError('SAGA_MONTH_TABLE_READ');
  }
  if (
    rows.length !== table.rowCount ||
    rows.some((row) => typeof row !== 'object' || row === null || Array.isArray(row))
  )
    throw new MonthError('SAGA_MONTH_TABLE_READ');
  return {
    columns: new Set(table.columns.map((column) => column.name)),
    rows: rows as Record<string, unknown>[],
  };
}

/** Whether SAGA's export leaves a NUMERIC column empty. */
const empty = (value: unknown) => value === null || value === undefined || value === '';

/** A NUMERIC value as SAGA's export writes it, a decimal string or a number; an empty one is
 * zero, which `AccountOpenings.filled` counts. */
const numeric = (value: unknown): string | null =>
  empty(value)
    ? '0'
    : amount(typeof value === 'number' ? String(value) : typeof value === 'string' ? value : null);

/** The columns SOCIET may name the company in: SAGA's own name for the field is not documented,
 * so the first of these the table declares is read. */
export const societyNameColumns = ['DENUMIRE', 'DEN_S', 'DENUMIRE_S', 'NUME_S'] as const;

/** The company's row of SAGA's SOCIET table. */
export interface Society {
  /** CODF_S, without RO and spaces. */
  cui: string;
  name: string | null;
  /** C1 and C2: the IBANs SAGA keeps for the company, as written. */
  ibans: { C1: string | null; C2: string | null };
  /** B1 and B2: their banks. */
  banks: { B1: string | null; B2: string | null };
}

/** SOCIET's one row, or null when the dump has no SOCIET table. */
export async function readSociety(folder: string): Promise<Society | null> {
  const schema = await readSchema(folder);
  const table = schema.tables.find((item) => item.name === 'SOCIET');
  if (!table) return null;
  const columns = new Set(table.columns.map((column) => column.name));
  if (!columns.has('CODF_S')) throw new MonthError('SAGA_SOCIET_SCHEMA');
  if (table.rowCount !== 1) throw new MonthError('SAGA_SOCIET_ROWS');
  let rows: unknown[];
  try {
    const path = join(folder, 'SOCIET.jsonl');
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('unsafe');
    rows = (await readFile(path, 'utf8'))
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line): unknown => JSON.parse(line));
  } catch {
    throw new MonthError('SAGA_SOCIET_READ');
  }
  if (rows.length !== 1 || typeof rows[0] !== 'object' || rows[0] === null)
    throw new MonthError('SAGA_SOCIET_ROWS');
  const row = rows[0] as Record<string, unknown>;
  const cui = text(row.CODF_S)?.replace(/\s+/g, '').replace(/^RO/i, '') ?? '';
  if (!/^\d{2,10}$/.test(cui)) throw new MonthError('SAGA_SOCIET_CODE');
  const nameColumn = societyNameColumns.find((column) => columns.has(column));
  return {
    cui,
    name: nameColumn ? text(row[nameColumn]) : null,
    ibans: { C1: text(row.C1), C2: text(row.C2) },
    banks: { B1: text(row.B1), B2: text(row.B2) },
  };
}

/** A REGISTRU row of the month, its accounts trimmed. */
export interface MonthJournalRow {
  noteId: string;
  date: string;
  debitAccount: string | null;
  creditAccount: string | null;
  amount: string;
  ndp: string | null;
  /** FEL_D: the kind of document SAGA's note is ('Registru casa', 'Extras banca', …). */
  felD: string | null;
}

/** The journal rows the driver reads: the year's, up to the month's end. */
export interface YearJournal {
  rows: MonthJournalRow[];
  /** Accounts a row dated before the month names without a readable note or amount: SAGA's
   * balance of them cannot be computed. */
  unreadable: string[];
}

/**
 * The REGISTRU rows from the year's first day to the month's last. A row of the month without a
 * note, or without an amount in lei with at most two decimals, is refused: a statement rendered
 * without it would not add up. Such a row before the month only makes its accounts' balances
 * unknown.
 */
export async function readYearJournal(
  folder: string,
  yearStart: string,
  first: string,
  last: string,
): Promise<YearJournal> {
  const schema = await readSchema(folder);
  const table = schema.tables.find((item) => item.name === 'REGISTRU');
  if (!table) throw new MonthError('SAGA_MONTH_SCHEMA');
  const rows: MonthJournalRow[] = [];
  const unreadable = new Set<string>();
  let refused = false;
  await readTableRows(folder, 'REGISTRU', table.rowCount, (row) => {
    const date = text(row.DATA)?.slice(0, 10) ?? null;
    if (date === null || date < yearStart || date > last) return;
    const noteId = text(row.ID_NOTA);
    const value = text(row.SUMA);
    const debitAccount = text(row.CONT_D);
    const creditAccount = text(row.CONT_C);
    if (noteId === null || value === null || money(value) === null) {
      if (date >= first) refused = true;
      for (const account of [debitAccount, creditAccount]) if (account) unreadable.add(account);
      return;
    }
    rows.push({
      noteId,
      date,
      debitAccount,
      creditAccount,
      amount: value,
      ndp: text(row.NDP),
      felD: text(row.FEL_D),
    });
  });
  if (refused) throw new MonthError('SAGA_MONTH_JOURNAL_ROW');
  return { rows, unreadable: [...unreadable].sort() };
}

/** CONTURI's balances at the year's start, and the accounts it gives none of, with why. */
export interface AccountOpenings {
  /** Debit positive. */
  balances: Map<string, string>;
  refused: Map<string, 'SAGA_OPENING_AMBIGUOUS' | 'SAGA_OPENING_UNREADABLE'>;
  /** Accounts whose row leaves a balance column empty, read as zero. */
  filled: number;
}

/**
 * Each CONTURI account's balance at the year's start as SAGA's books carry it, debit positive:
 * DEB_INIT less CRED_INIT. SAGA's dumps repeat the same amounts in DEB_PREC and CRED_PREC, so
 * these are never added (that would count each balance twice); an account on whose row either
 * differs from the same side's INIT has no balance (`SAGA_OPENING_AMBIGUOUS`), since which of the
 * two holds the year's start is not known, nor one whose values cannot be read
 * (`SAGA_OPENING_UNREADABLE`). Null when CONTURI declares no initial balance.
 */
export async function readAccountOpenings(folder: string): Promise<AccountOpenings | null> {
  const schema = await readSchema(folder);
  const table = await readSmallTable(folder, schema, 'CONTURI');
  if (!table || !table.columns.has('DEB_INIT') || !table.columns.has('CRED_INIT')) return null;
  const openings: AccountOpenings = { balances: new Map(), refused: new Map(), filled: 0 };
  const value = (row: Record<string, unknown>, column: string) =>
    table.columns.has(column) ? numeric(row[column]) : undefined;
  for (const row of table.rows) {
    const code = text(row.CONT);
    if (!code) continue;
    if (
      ['DEB_INIT', 'CRED_INIT', 'DEB_PREC', 'CRED_PREC'].some(
        (column) => table.columns.has(column) && empty(row[column]),
      )
    )
      openings.filled++;
    const debit = value(row, 'DEB_INIT');
    const credit = value(row, 'CRED_INIT');
    const debitBefore = value(row, 'DEB_PREC');
    const creditBefore = value(row, 'CRED_PREC');
    if ([debit, credit, debitBefore, creditBefore].includes(null))
      openings.refused.set(code, 'SAGA_OPENING_UNREADABLE');
    // `numeric` gives each amount in one form: equal amounts are equal strings.
    else if (
      (debitBefore !== undefined && debitBefore !== debit) ||
      (creditBefore !== undefined && creditBefore !== credit)
    )
      openings.refused.set(code, 'SAGA_OPENING_AMBIGUOUS');
    else openings.balances.set(code, delta(debit!, credit!));
  }
  return openings;
}

/** A partner's address as CLIENTI or FURNIZORI hold it. */
export type PartnerAddress = {
  lines: string[];
  city: string;
  postalCode?: string;
  country: string;
  /** TARA is absent or not two letters: the country is read as Romania. */
  countryFilled?: true;
};

/**
 * The partners' addresses, by `customer:<COD>` or `supplier:<COD>`: ADRESA, LOCALITATE, COD_POST
 * and TARA (Romania without one). A row without a street line or a city has none.
 */
export async function readPartnerAddresses(folder: string): Promise<Map<string, PartnerAddress>> {
  const schema = await readSchema(folder);
  const addresses = new Map<string, PartnerAddress>();
  for (const [name, role] of [
    ['CLIENTI', 'customer'],
    ['FURNIZORI', 'supplier'],
  ] as const) {
    const table = await readSmallTable(folder, schema, name);
    if (!table) continue;
    for (const row of table.rows) {
      const code = text(row.COD);
      const street = text(row.ADRESA)?.slice(0, 150);
      const city = text(row.LOCALITATE)?.slice(0, 100);
      if (!code || !street || !city) continue;
      const postalCode = text(row.COD_POST)?.slice(0, 20);
      const country = text(row.TARA)?.toUpperCase() ?? '';
      const stated = /^[A-Z]{2}$/.test(country);
      addresses.set(`${role}:${code}`, {
        lines: [street],
        city,
        ...(postalCode ? { postalCode } : {}),
        country: stated ? country : 'RO',
        ...(stated ? {} : { countryFilled: true as const }),
      });
    }
  }
  return addresses;
}
