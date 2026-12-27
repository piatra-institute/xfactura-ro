import { z } from 'zod';
import { formatMoney, formatScaled, LEDGER_CURRENCY, parseMoney, parseScaled } from '../../money';
import { controlKindOf } from '../chart';
import { taxOpeningKinds } from '../taxaccount/opening';
import { parseTag, taxTypes, undistributedTag, fineTag } from '../taxaccount/obligations';

/*
 * The reconciliation proof of a company's move into these books (docs/MIGRATION.md): what the
 * outgoing program shows at the cutover, section by section and with its evidence, against what
 * the opening entries hold. A section is equal, different with its amounts, not applicable (only
 * with evidence, and only while the books hold nothing there) or unproven: figures nobody gave
 * are never read as agreeing. Each section answers for the ledger balance of its accounts: what no
 * item of the books explains is compared by the account's total, and a balance nobody listed is a
 * difference by its account. Amounts are signed, a debit balance positive.
 */

const signed = z
  .string()
  .regex(/^-?(0|[1-9]\d{0,15})(\.\d{1,2})?$/, 'Folosiți o sumă cu cel mult două zecimale.');
const account = z.string().regex(/^\d{3,4}(\.[A-Z0-9_]{1,24}){0,3}$/i, 'Cont invalid.');
const currency = z.string().regex(/^[A-Z]{3}$/);
const text = z.string().trim().min(1).max(200);
const evidenceId = z.uuid();

/** Whether the books keep no items on an account: its balance is only a total. */
const heldByTotal = (code: string) => {
  const kind = controlKindOf(code);
  return kind === null || kind === 'tax' || kind === 'retail';
};

/** A section's figures, or the evidence that the company has nothing of the kind. */
const section = <Row extends z.ZodType>(row: Row) =>
  z.union([
    z.object({ evidenceId, rows: z.array(row).min(1).max(20_000) }).strict(),
    z
      .object({
        notApplicable: z
          .object({ evidenceId, reason: z.string().trim().min(10).max(1000) })
          .strict(),
      })
      .strict(),
  ]);

const itemRow = z
  .object({
    /** The account in these books. */
    account,
    /** The partner's record in these books; not stated for personnel accounts, whose balances
     * are compared as totals. */
    partyId: z.uuid().optional(),
    /** The document's number, as the books' document has it. */
    document: text.optional(),
    /** The balance in lei. */
    balance: signed,
    currency: currency.optional(),
    /** The balance in the item's currency, when not lei. */
    currencyBalance: signed.optional(),
  })
  .strict()
  .refine(
    (row) =>
      (row.currency ?? LEDGER_CURRENCY) === LEDGER_CURRENCY
        ? row.currencyBalance === undefined
        : row.currencyBalance !== undefined,
    {
      message:
        'Pentru un sold în valută indicați și moneda, și soldul în valută; pentru unul în lei, niciun sold în valută.',
    },
  );
/** An account's whole balance, where the books keep no items on it. */
const accountRow = z.object({ account, balance: signed }).strict();

export const migrationInput = z
  .object({
    /** The outgoing trial balance at the cutover, one row per account with a balance. */
    trialBalance: z
      .object({
        evidenceId,
        rows: z
          .array(
            z
              .object({
                /** The account in the outgoing chart. */
                account: text,
                /** The account of these books it was carried to; the same code when not given. A
                 * synthetic account stands for its analytics no other row names. */
                to: account.optional(),
                balance: signed,
              })
              .strict(),
          )
          .min(2)
          .max(20_000),
      })
      .strict()
      .optional(),
    receivables: section(itemRow).optional(),
    payables: section(itemRow).optional(),
    /** Advances, accruals, deferrals, loans, personnel, provisions and amounts in clarification. */
    otherItems: section(itemRow).optional(),
    bank: section(
      z
        .object({
          account,
          currency: currency.default(LEDGER_CURRENCY),
          /** The statement's (or the cash count's) balance, in the account's currency. */
          balance: signed,
          /** What the books hold that the statement shows on another day, each evidenced. */
          adjustments: z
            .array(z.object({ amount: signed, reason: text, evidenceId }).strict())
            .max(500)
            .default([]),
        })
        .strict(),
    ).optional(),
    assets: section(
      z.union([
        z
          .object({
            /** The inventory number on the card. */
            number: text,
            cost: signed,
            accumulated: signed,
          })
          .strict(),
        /** Fixed assets without a card: in progress, financial, impairment adjustments. */
        accountRow,
      ]),
    ).optional(),
    taxes: section(
      z
        .object({
          account,
          /** Not stated for an account the books keep no obligations on (438). */
          kind: z.enum(taxOpeningKinds).optional(),
          type: z.enum([...taxTypes, 'other']).optional(),
          period: z
            .string()
            .regex(/^\d{4}(-(0[1-9]|1[0-2]|Q[1-4]))?$/)
            .optional(),
          balance: signed,
        })
        .strict()
        .refine((row) => row.kind !== undefined || heldByTotal(row.account), {
          message: 'Indicați ce este suma: obligație principală, diferență, accesorii sau altele.',
        }),
    ).optional(),
    /** VAT deferred on 4428, by invoice. */
    cashVat: section(
      z
        .object({
          partyId: z.uuid().optional(),
          document: text.optional(),
          balance: signed,
          /** A balance the outgoing register does not itemize: who resolves it and with what. */
          unitemized: z.object({ resolver: text, needs: text }).strict().optional(),
        })
        .strict()
        .refine((row) => (row.unitemized ? !row.document : !!row.document && !!row.partyId), {
          message: 'Indicați partenerul și documentul sau marcați suma ca nedefalcată pe facturi.',
        }),
    ).optional(),
    stock: section(
      z.union([
        /** An item in a warehouse. */
        z
          .object({
            warehouse: text,
            item: text,
            quantity: z.string().regex(/^-?(0|[1-9]\d{0,11})(\.\d{1,3})?$/),
            value: signed,
          })
          .strict(),
        /** A warehouse kept at retail price, by its goods' sale value. */
        z.object({ warehouse: text, retailValue: signed }).strict(),
        /** A stock account kept by value only, from the inventory list. */
        z.object({ account, value: signed }).strict(),
      ]),
    ).optional(),
  })
  .strict();
export type MigrationInput = z.infer<typeof migrationInput>;

export const migrationSections = [
  'trialBalance',
  'receivables',
  'payables',
  'otherItems',
  'bank',
  'assets',
  'taxes',
  'cashVat',
  'stock',
] as const;
export type MigrationSection = (typeof migrationSections)[number];

/** What the proof does not compare: the approver answers for it, named in every manifest. */
export const notCovered = [
  'tax_losses_by_vintage',
  'fiscal_asset_values',
  'current_year_history',
  'filed_returns_and_corrections',
  'obligation_responsibility',
  'source_archive',
] as const;

/** What the opening entries hold. Amounts in bani or the currency's minor units, debit positive. */
export interface MigrationBooks {
  balances: { account: string; bani: bigint }[];
  items: {
    section: 'receivables' | 'payables' | 'otherItems';
    account: string;
    /** Null for personnel: their balances are compared, and shown, as totals. */
    partyId: string | null;
    document: string | null;
    currency: string;
    bani: bigint;
    minor: bigint;
  }[];
  /** Bank and cash accounts. */
  bank: { account: string; currency: string; minor: bigint }[];
  assets: {
    number: string;
    account: string;
    depreciationAccount: string;
    cost: bigint;
    accumulated: bigint;
  }[];
  /** Balances towards the state; `tag` null when nobody itemized them. */
  taxes: { account: string; tag: string | null; bani: bigint }[];
  /** 4428 by the invoice it was carried for; `document` null for a balance carried unitemized. */
  deferredVat: { partyId: string | null; document: string | null; bani: bigint }[];
  /** 4428 included in the sale price of goods held at retail. */
  retailVat: bigint;
  stock: { warehouse: string; item: string; account: string; quantity: bigint; bani: bigint }[];
  retail: { warehouse: string; account: string; bani: bigint }[];
  /** The markup those prices include (378). */
  retailMarkup: { account: string; bani: bigint }[];
}

export interface MigrationDifference {
  /** Which equality fails. */
  check: string;
  /** What it is about: an account, a partner and document, an obligation and period, … */
  key: Record<string, string>;
  unit: string;
  outgoing: string;
  books: string;
  difference: string;
}
export interface MigrationSectionResult {
  section: MigrationSection;
  status: 'equal' | 'different' | 'not_applicable' | 'unproven';
  /** The evidence the section's figures, or its non-applicability, rest on. */
  evidenceIds: string[];
  reason?: string;
  /** How many keys with an amount were compared. */
  compared: number;
  /** The accounts compared by their total alone: the books keep no items on them. */
  byTotal?: string[];
  /** Balances in a currency stated on those accounts: only the lei are compared. */
  notCompared?: { account: string; currency: string; balance: string }[];
  /** Accounts these figures list that an earlier section lists too: compared there, both rows
   * added up. */
  listedIn?: { account: string; section: MigrationSection }[];
  differences: MigrationDifference[];
}

const clean = (document: string | null | undefined) =>
  (document ?? '').toUpperCase().replace(/\s+/g, '');
const minor = (value: string, code: string) => parseMoney(value, code);
const bani = (value: string) => minor(value, LEDGER_CURRENCY);
const quantity = (value: bigint) => formatScaled(value, 3);
const within = (code: string, parent: string) => code === parent || code.startsWith(`${parent}.`);

/** The most specific of the accounts named that stands for one of the books', or itself. */
const targetOf = (code: string, named: readonly string[]) =>
  named.filter((target) => within(code, target)).sort((a, b) => b.length - a.length)[0] ?? code;

/** Sums of both sides under one key; what differs comes out in the keys' order. */
class Comparison {
  private readonly rows = new Map<
    string,
    {
      check: string;
      key: Record<string, string>;
      unit: string;
      outgoing: bigint;
      books: bigint;
      /** Whether each side ever gave an amount, whatever it nets to. */
      gave: { outgoing: boolean; books: boolean };
      show: (value: bigint) => string;
    }
  >();

  add(
    side: 'outgoing' | 'books',
    check: string,
    key: Record<string, string>,
    value: bigint,
    unit: string = LEDGER_CURRENCY,
    show: (value: bigint) => string = (amount) => formatMoney(amount, unit),
  ) {
    const id = JSON.stringify([check, unit, Object.entries(key).sort()]);
    const row = this.rows.get(id) ?? {
      check,
      key,
      unit,
      outgoing: 0n,
      books: 0n,
      gave: { outgoing: false, books: false },
      show,
    };
    row[side] += value;
    if (value !== 0n) row.gave[side] = true;
    this.rows.set(id, row);
  }

  get compared() {
    return [...this.rows.values()].filter(({ gave }) => gave.outgoing || gave.books).length;
  }

  /** What differs; with `held`, also what the books hold without a figure for it, though it nets
   * to nothing. */
  differences(held = false): MigrationDifference[] {
    return [...this.rows]
      .filter(
        ([, row]) => row.outgoing !== row.books || (held && row.gave.books && !row.gave.outgoing),
      )
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([, { check, key, unit, outgoing, books, show }]) => ({
        check,
        key,
        unit,
        outgoing: show(outgoing),
        books: show(books),
        difference: show(books - outgoing),
      }));
  }
}

const balancesOf = (books: MigrationBooks, test: (account: string) => boolean) =>
  books.balances.filter((row) => row.bani !== 0n && test(row.account));

/** Intangible and tangible assets on cards (classes 20 and 21), their depreciation and
 * amortization (280, 281). */
const isAssetCost = (code: string) => /^2[01]/.test(code);
const isAccumulated = (code: string) => /^28[01]/.test(code);

const totalled = ['receivables', 'payables', 'otherItems', 'taxes'] as const;
type TotalledSection = (typeof totalled)[number];
/**
 * The section that answers for an account the figures do not name: customers, bills receivable,
 * subsidies and impairment of claims; suppliers, bills payable, groups and associates;
 * obligations towards the state; and personnel, deferrals, clarifications, loans and provisions.
 * Null for capital, results and what the other sections compare (fixed assets, stock, money,
 * deferred VAT).
 */
function sectionOf(code: string): TotalledSection | null {
  const kind = controlKindOf(code);
  if (kind === 'receivable') return 'receivables';
  if (kind === 'payable') return 'payables';
  if (kind === 'tax.payable' || kind === 'tax.receivable') return 'taxes';
  if (kind !== null && kind !== 'tax' && kind !== 'retail') return 'otherItems';
  if (within(code, '4428')) return null;
  if (/^(41|445|49)/.test(code)) return 'receivables';
  if (/^4[056]/.test(code)) return 'payables';
  if (/^4[34]/.test(code)) return 'taxes';
  if (/^(4|1[5-7])/.test(code)) return 'otherItems';
  return null;
}

interface AccountTotal {
  section: TotalledSection;
  side: 'outgoing' | 'books';
  check: string;
  account: string;
  bani: bigint;
}
/**
 * The balances compared by account. One the books keep no items on belongs to the first section
 * whose figures name it, so it is stated once, where the outgoing program lists it; and one kept
 * by items is the sum of its items.
 */
function accountTotals(input: MigrationInput, books: MigrationBooks) {
  const totals: AccountTotal[] = [];
  const owners = new Map<string, TotalledSection>();
  for (const name of totalled) {
    const given = input[name];
    if (!given || !('rows' in given)) continue;
    for (const row of given.rows) {
      if (!heldByTotal(row.account)) continue;
      const section = owners.get(row.account) ?? name;
      owners.set(row.account, section);
      totals.push({
        section,
        side: 'outgoing',
        check: 'account_total',
        account: row.account,
        bani: bani(row.balance),
      });
    }
  }
  const itemized = new Map<string, bigint>();
  for (const item of [...books.items, ...books.taxes])
    itemized.set(item.account, (itemized.get(item.account) ?? 0n) + item.bani);
  for (const row of books.balances) {
    const fallback = sectionOf(row.account);
    if (!fallback) continue;
    if (heldByTotal(row.account)) {
      // The most specific account the figures name stands for its analytics.
      const target = [...owners.keys()]
        .filter((code) => within(row.account, code))
        .sort((a, b) => b.length - a.length)[0];
      totals.push({
        section: target ? owners.get(target)! : fallback,
        side: 'books',
        check: 'account_total',
        account: target ?? row.account,
        bani: row.bani,
      });
    } else {
      const check = 'items_on_account';
      const { account } = row;
      const items = itemized.get(account) ?? 0n;
      if (items === row.bani) continue;
      totals.push(
        { section: fallback, side: 'outgoing', check, account, bani: items },
        { section: fallback, side: 'books', check, account, bani: row.bani },
      );
    }
  }
  return { totals, owners };
}

type Rows<Key extends MigrationSection> = Extract<
  NonNullable<MigrationInput[Key]>,
  { rows: unknown[] }
>['rows'];

function compareTrialBalance(rows: Rows<'trialBalance'>, books: MigrationBooks, to: Comparison) {
  const targets = [...new Set(rows.map((row) => row.to ?? row.account))];
  for (const row of rows)
    to.add('outgoing', 'account', { account: row.to ?? row.account }, bani(row.balance));
  for (const row of books.balances)
    to.add('books', 'account', { account: targetOf(row.account, targets) }, row.bani);
  // An outgoing balance that does not balance is not the whole of it.
  for (const row of rows) to.add('outgoing', 'debits_equal_credits', {}, bani(row.balance));
}

function compareItems(
  name: 'receivables' | 'payables' | 'otherItems',
  rows: Rows<'receivables'>,
  books: MigrationBooks,
  to: Comparison,
) {
  const personnel = new Set(
    books.items.filter((item) => item.partyId === null).map((item) => item.account),
  );
  const keyOf = (
    item: {
      account: string;
      partyId?: string | null | undefined;
      document?: string | null | undefined;
    },
    negative: boolean,
  ): Record<string, string> =>
    personnel.has(item.account) || !item.partyId
      ? { account: item.account }
      : {
          account: item.account,
          partyId: item.partyId,
          document: clean(item.document),
          // Without a document, what is owed and what is owed back are never one balance.
          ...(clean(item.document) ? {} : { side: negative ? 'credit' : 'debit' }),
        };
  for (const row of rows) {
    if (heldByTotal(row.account)) continue;
    const lei = bani(row.balance);
    to.add('outgoing', 'item', keyOf(row, lei < 0n), lei);
    if (row.currency && row.currency !== LEDGER_CURRENCY)
      to.add(
        'outgoing',
        'item',
        keyOf(row, lei < 0n),
        minor(row.currencyBalance ?? '0', row.currency),
        row.currency,
      );
  }
  for (const item of books.items.filter((entry) => entry.section === name)) {
    const key = keyOf(item, item.bani < 0n);
    to.add('books', 'item', key, item.bani);
    if (item.currency !== LEDGER_CURRENCY) to.add('books', 'item', key, item.minor, item.currency);
  }
}

function compareBank(rows: Rows<'bank'>, books: MigrationBooks, to: Comparison) {
  for (const row of rows) {
    const key = { account: row.account };
    const statement = minor(row.balance, row.currency);
    to.add(
      'outgoing',
      'statement_and_adjustments',
      key,
      row.adjustments.reduce((sum, item) => sum + minor(item.amount, row.currency), statement),
      row.currency,
    );
  }
  for (const item of books.bank)
    to.add(
      'books',
      'statement_and_adjustments',
      { account: item.account },
      item.minor,
      item.currency,
    );
}

function compareAssets(rows: Rows<'assets'>, books: MigrationBooks, to: Comparison) {
  for (const row of rows) {
    if ('account' in row) {
      to.add('outgoing', 'account_total', { account: row.account }, bani(row.balance));
      continue;
    }
    to.add('outgoing', 'cost', { number: row.number }, bani(row.cost));
    to.add('outgoing', 'accumulated', { number: row.number }, bani(row.accumulated));
  }
  for (const card of books.assets) {
    to.add('books', 'cost', { number: card.number }, card.cost);
    to.add('books', 'accumulated', { number: card.number }, card.accumulated);
    // The cards against the accounts they are kept on.
    to.add('outgoing', 'cards_on_account', { account: card.account }, card.cost);
    if (card.accumulated !== 0n)
      to.add(
        'outgoing',
        'cards_on_account',
        { account: card.depreciationAccount },
        -card.accumulated,
      );
  }
  for (const row of balancesOf(books, (code) => isAssetCost(code) || isAccumulated(code)))
    to.add('books', 'cards_on_account', { account: row.account }, row.bani);
  // Everything else in class 2 has no card. The most specific account a row names stands for its
  // analytics.
  const named = rows.flatMap((row) => ('account' in row ? [row.account] : []));
  for (const row of balancesOf(
    books,
    (code) => code.startsWith('2') && !isAssetCost(code) && !isAccumulated(code),
  ))
    to.add('books', 'account_total', { account: targetOf(row.account, named) }, row.bani);
}

const taxKey = (row: { account: string; type: string; period: string; kind: string }) => ({
  account: row.account,
  type: row.type,
  period: row.period,
  kind: row.kind,
});
function compareTaxes(rows: Rows<'taxes'>, books: MigrationBooks, to: Comparison) {
  for (const row of rows) {
    if (heldByTotal(row.account)) continue;
    to.add(
      'outgoing',
      'obligation',
      taxKey({
        account: row.account,
        type: row.type ?? '',
        period: row.period ?? '',
        kind: row.kind ?? '',
      }),
      bani(row.balance),
    );
  }
  for (const item of books.taxes) {
    const tag = parseTag(item.tag);
    const simple =
      item.tag === fineTag ? 'fine' : item.tag === undistributedTag ? 'undistributed' : null;
    if (tag || simple)
      to.add(
        'books',
        'obligation',
        taxKey({
          account: item.account,
          type: tag?.type ?? '',
          period: tag?.period ?? '',
          kind: tag?.kind ?? simple!,
        }),
        item.bani,
      );
    // A balance nobody itemized agrees with nothing, whatever its amount.
    else to.add('books', 'unitemized', { account: item.account }, item.bani);
  }
}

function compareCashVat(rows: Rows<'cashVat'>, books: MigrationBooks, to: Comparison) {
  const keyOf = (partyId: string | null | undefined, document: string | null | undefined) =>
    ({ partyId: partyId ?? '', document: clean(document) }) as Record<string, string>;
  for (const row of rows)
    if (row.unitemized) to.add('outgoing', 'unitemized', {}, bani(row.balance));
    else to.add('outgoing', 'invoice', keyOf(row.partyId, row.document), bani(row.balance));
  for (const row of books.deferredVat) {
    if (row.document === null) to.add('books', 'unitemized', {}, row.bani);
    else to.add('books', 'invoice', keyOf(row.partyId, row.document), row.bani);
  }
  compareDeferredAccount(books, to);
}
/** 4428 in the ledger is what the carry itemized, with the VAT in goods' retail prices. */
function compareDeferredAccount(books: MigrationBooks, to: Comparison) {
  const carried = books.deferredVat.reduce((sum, row) => sum + row.bani, books.retailVat);
  const ledger = balancesOf(books, (code) => within(code, '4428'));
  if (carried === 0n && !ledger.length) return;
  to.add('outgoing', 'register_on_account', { account: '4428' }, carried);
  for (const row of ledger) to.add('books', 'register_on_account', { account: '4428' }, row.bani);
}

function compareStock(rows: Rows<'stock'>, books: MigrationBooks, to: Comparison) {
  const byValue = new Map<string, bigint>();
  for (const row of rows) {
    if ('item' in row) {
      const key = { warehouse: row.warehouse, item: row.item };
      to.add('outgoing', 'quantity', key, parseScaled(row.quantity, 3), 'units', quantity);
      to.add('outgoing', 'value', key, bani(row.value));
    } else if ('retailValue' in row)
      to.add('outgoing', 'retail_value', { warehouse: row.warehouse }, bani(row.retailValue));
    else byValue.set(row.account, (byValue.get(row.account) ?? 0n) + bani(row.value));
  }
  const register = new Map<string, bigint>();
  const hold = (code: string, value: bigint) =>
    register.set(code, (register.get(code) ?? 0n) + value);
  for (const position of books.stock) {
    const key = { warehouse: position.warehouse, item: position.item };
    to.add('books', 'quantity', key, position.quantity, 'units', quantity);
    to.add('books', 'value', key, position.bani);
    hold(position.account, position.bani);
  }
  for (const row of books.retail) {
    to.add('books', 'retail_value', { warehouse: row.warehouse }, row.bani);
    hold(row.account, row.bani);
  }
  for (const row of books.retailMarkup) hold(row.account, row.bani);
  // Each stock account in the ledger is explained by the register or, where the register holds
  // nothing on it, by an inventory by value: a value never closes the register's own gap.
  for (const [code, value] of register)
    to.add('outgoing', 'register_on_account', { account: code }, value);
  for (const [code, value] of byValue)
    to.add(
      'outgoing',
      register.has(code) ? 'value_beside_register' : 'register_on_account',
      { account: code },
      value,
    );
  for (const row of balancesOf(books, (code) => code.startsWith('3')))
    to.add(
      'books',
      'register_on_account',
      {
        // An inventory by value on the synthetic stands for the analytics the register holds
        // nothing on.
        account: register.has(row.account)
          ? row.account
          : targetOf(
              row.account,
              [...byValue.keys()].filter((code) => !register.has(code)),
            ),
      },
      row.bani,
    );
}

/** The books' side alone, for a section stated as not applicable: whatever it holds. */
function compareWith(name: MigrationSection, rows: never[], books: MigrationBooks, to: Comparison) {
  switch (name) {
    case 'trialBalance':
      return compareTrialBalance(rows, books, to);
    case 'receivables':
    case 'payables':
    case 'otherItems':
      return compareItems(name, rows, books, to);
    case 'bank':
      return compareBank(rows, books, to);
    case 'assets':
      return compareAssets(rows, books, to);
    case 'taxes':
      return compareTaxes(rows, books, to);
    case 'cashVat':
      return compareCashVat(rows, books, to);
    case 'stock':
      return compareStock(rows, books, to);
  }
}

/** Each section's equality, in the sections' order. */
export function reconcileMigration(
  input: MigrationInput,
  books: MigrationBooks,
): MigrationSectionResult[] {
  const { totals, owners } = accountTotals(input, books);
  return migrationSections.map((name) => {
    const given = input[name];
    if (!given)
      return {
        section: name,
        status: 'unproven',
        evidenceIds: [],
        compared: 0,
        differences: [],
      };
    const comparison = new Comparison();
    const own = totals.filter((total) => total.section === name);
    for (const { side, check, account, bani } of own)
      comparison.add(side, check, { account }, bani);
    const accounts = [
      ...new Set(
        own.filter(({ check }) => check === 'account_total').map(({ account }) => account),
      ),
    ].sort();
    const rows =
      'rows' in given && (totalled as readonly string[]).includes(name)
        ? (given.rows as (Rows<'receivables'>[number] | Rows<'taxes'>[number])[]).filter((row) =>
            heldByTotal(row.account),
          )
        : [];
    const notCompared = rows.flatMap((row) =>
      'currency' in row && row.currency && row.currency !== LEDGER_CURRENCY
        ? [{ account: row.account, currency: row.currency, balance: row.currencyBalance! }]
        : [],
    );
    const listedIn = [...new Set(rows.map((row) => row.account))].flatMap((account) => {
      const section = owners.get(account);
      return section && section !== name ? [{ account, section }] : [];
    });
    const byTotal = {
      ...(accounts.length ? { byTotal: accounts } : {}),
      ...(notCompared.length ? { notCompared } : {}),
      ...(listedIn.length ? { listedIn } : {}),
    };
    if ('notApplicable' in given) {
      compareWith(name, [], books, comparison);
      // Any balance the books hold there contradicts the statement.
      const differences = comparison.differences(true);
      return {
        section: name,
        status: differences.length ? 'different' : 'not_applicable',
        evidenceIds: [given.notApplicable.evidenceId],
        reason: given.notApplicable.reason,
        compared: comparison.compared,
        ...byTotal,
        differences,
      };
    }
    compareWith(name, given.rows as never[], books, comparison);
    const differences = comparison.differences();
    return {
      section: name,
      // Rows of nothing but zeros say nothing: a section without balances is shown not to apply.
      status: differences.length ? 'different' : comparison.compared ? 'equal' : 'unproven',
      evidenceIds: [
        ...new Set([
          given.evidenceId,
          ...(name === 'bank'
            ? (given.rows as Rows<'bank'>).flatMap((row) =>
                row.adjustments.map((item) => item.evidenceId),
              )
            : []),
        ]),
      ],
      compared: comparison.compared,
      ...byTotal,
      differences,
    };
  });
}

/**
 * The bank statements recorded from the opening day against the balances the figures state, for
 * the accounts they name and those they leave out. Apart from the sections: a statement may be
 * imported after the figures were approved, and the opening they were compared with is the same.
 */
export function compareStatements(
  input: MigrationInput,
  statements: readonly { account: string; currency: string; minor: bigint }[],
): MigrationDifference[] {
  if (!input.bank) return [];
  const comparison = new Comparison();
  const rows = 'rows' in input.bank ? input.bank.rows : [];
  for (const { account, currency, minor: opening } of statements) {
    const key = { account };
    comparison.add('books', 'recorded_statement', key, opening, currency);
    for (const row of rows)
      if (row.account === account && row.currency === currency)
        comparison.add(
          'outgoing',
          'recorded_statement',
          key,
          minor(row.balance, currency),
          currency,
        );
  }
  return comparison.differences();
}
