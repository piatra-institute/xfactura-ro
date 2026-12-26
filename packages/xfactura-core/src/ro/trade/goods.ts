import { z } from 'zod';
import {
  accountCodePattern,
  isStockAccount,
  type FxRate,
  type Issue,
  type LineSpec,
  type Loaded,
  type OpenItemSpec,
} from '../../kernel';
import { allocate, LEDGER_CURRENCY, parseMoney } from '../../money';
import type { RuleContext } from '../../rules';
import type { LocalDate } from '../../time';
import type { InvoiceDocument } from '../../ubl/invoice-document';
import { supplierAccount } from '../chart';
import { statedDue } from '../treatments/due';
import { deductInvoiceVat, limitedVatShare } from '../treatments/invoices';
import { receiveInvoiceStock, type InvoiceStock, type StockResult } from '../stock/invoices';

/*
 * The goods of a purchase across the border (an intra-community acquisition, an import): the
 * invoice's net split over its accounts, each part in lei with its share of what enters the
 * goods' cost besides the price (customs duties, VAT not deducted), and the goods received into
 * the stock register (G1, the NIR) when the parts are on stock accounts.
 */

const block = (code: string, message: string, path?: string): Issue => ({
  code,
  severity: 'block',
  message,
  ...(path === undefined ? {} : { path }),
});

/** A purchase's goods: on stock accounts with `stock`, or on an expense or a fixed asset. */
const purchaseAccount = /^(6|2[01])/;

const goodsPart = z
  .object({
    account: z.string().regex(accountCodePattern),
    amount: z.string().regex(/^(0|[1-9]\d{0,15})(\.\d{1,2})?$/),
  })
  .strict();
export const goodsParts = z.array(goodsPart).min(1).max(50);
/** An import's parts: with the invoice's lines each holds (BT-126), when its duties are given by
 * the declaration's lines and the lines' items do not tell their part. */
export const importParts = z
  .array(
    goodsPart.extend({ lines: z.array(z.string().min(1).max(100)).min(1).max(1000).optional() }),
  )
  .min(1)
  .max(50);
type GoodsPart = z.infer<typeof importParts>[number];

/** The index of the part each invoice line belongs to: the one part, the part that lists it, or
 * the only one on its item's stock account; undefined for a line nothing places. */
export function partOfLines(
  body: InvoiceDocument,
  parts: readonly { account: string; lines?: readonly string[] | undefined }[],
  stock: InvoiceStock | undefined,
  loaded: Loaded,
): Map<string, number | undefined> {
  return new Map(
    body.lines.map((line) => {
      if (parts.length === 1) return [line.id, 0];
      const listed = parts.flatMap((part, index) => (part.lines?.includes(line.id) ? [index] : []));
      if (listed.length) return [line.id, listed.length === 1 ? listed[0] : undefined];
      const row = stock?.lines.find((item) => item.line === line.id);
      const account = row ? loaded.stockItems.get(row.itemId)?.account : undefined;
      const own = parts.flatMap((part, index) => (part.account === account ? [index] : []));
      return [line.id, own.length === 1 ? own[0] : undefined];
    }),
  );
}

/** What the supplier is owed for the parts on one of its accounts (`supplierAccount`). */
export interface GoodsPayable {
  account: string;
  bani: bigint;
  /** In the invoice's currency. */
  minor: bigint;
}

export interface GoodsBooking {
  lines: LineSpec[];
  payables: GoodsPayable[];
  /** The indexes of the parts' lines. */
  partLines: number[];
  stock: StockResult | null;
  issues: Issue[];
}

/** The key the stock register maps the invoice's lines to its parts with: one category. */
const KEY = 'goods';

/**
 * The parts' lines, in lei: `net` (the invoice's net at its rate) split by the parts' amounts,
 * each with its share of `cost` (duties, VAT not deducted): in proportion to its value or, with
 * `lineCosts` (each invoice line's own, by its id, adding up to `cost`), that of its lines. With
 * `stock`, the parts must be on the items' stock accounts and the goods enter the register.
 */
export function bookGoods(args: {
  body: InvoiceDocument;
  account?: string;
  allocations?: readonly GoodsPart[];
  stock?: InvoiceStock;
  net: bigint;
  cost: bigint;
  lineCosts?: ReadonlyMap<string, bigint>;
  loaded: Loaded;
  rules: RuleContext;
  date: LocalDate;
  partyId: string;
  documentId: string;
  memo: string;
}): GoodsBooking {
  const { body } = args;
  const issues: Issue[] = [];
  const minor = (value: string) => parseMoney(value, body.currency);
  const parts: readonly GoodsPart[] = args.allocations ?? [
    { account: args.account!, amount: body.totals.net },
  ];
  const total = parts.reduce((sum, part) => sum + minor(part.amount), 0n);
  if (total !== minor(body.totals.net))
    issues.push(
      block(
        'ALLOCATION',
        `Părțile însumează ${total} unități minore, iar factura ${minor(body.totals.net)}: repartizați întreaga valoare netă.`,
        'allocations',
      ),
    );
  parts.forEach((part, index) => {
    const stockAccount = isStockAccount(part.account);
    if (stockAccount && !args.stock)
      issues.push(
        block(
          'ACCOUNT',
          `Contul ${part.account} este un cont de stocuri: indicați recepția bunurilor în gestiune.`,
          args.allocations ? `allocations.${index}.account` : 'account',
        ),
      );
    if (!stockAccount && !purchaseAccount.test(part.account))
      issues.push(
        block(
          'ACCOUNT',
          'Folosiți un cont de stocuri (cu recepția în gestiune), de cheltuieli (6xx) sau de imobilizări (20x, 21x).',
          args.allocations ? `allocations.${index}.account` : 'account',
        ),
      );
  });
  // Goods missing or in excess leave a claim or a debt in lei beside a payable in a currency.
  if (
    body.currency !== LEDGER_CURRENCY &&
    args.stock?.lines.some((row) => row.received !== undefined && row.received !== row.quantity)
  )
    issues.push(
      block(
        'STOCK_DIFFERENCE_CURRENCY',
        'Diferențele la recepția unei facturi în valută nu sunt acoperite: înregistrați factura cu cantitățile ei și diferența separat.',
        'stock',
      ),
    );
  const placed = args.lineCosts
    ? partOfLines(body, parts, args.stock, args.loaded)
    : new Map<string, number | undefined>();
  // A line that takes no duty may stay unplaced.
  const unplaced = [...placed].flatMap(([id, index]) =>
    index === undefined && args.lineCosts?.get(id) ? [`linia ${id}`] : [],
  );
  if (unplaced.length)
    issues.push(
      block(
        'DUTY_PART',
        `Taxele vamale se repartizează pe liniile declarației: indicați pentru fiecare parte liniile facturii pe care le cuprinde. Fără parte: ${unplaced.join(', ')}.`,
        'allocations',
      ),
    );
  if (issues.length) return { lines: [], payables: [], partLines: [], stock: null, issues };
  const weights = parts.map((part) => minor(part.amount));
  const lei = weights.some((weight) => weight !== 0n)
    ? allocate(args.net, weights)
    : weights.map(() => 0n);
  const extra = args.lineCosts
    ? parts.map((_, index) =>
        [...args.lineCosts!].reduce(
          (sum, [id, bani]) => (placed.get(id) === index ? sum + bani : sum),
          0n,
        ),
      )
    : args.cost
      ? weights.some((weight) => weight !== 0n)
        ? allocate(args.cost, weights)
        : weights.map(() => 0n)
      : weights.map(() => 0n);
  const lines: LineSpec[] = parts.map((part, index) => ({
    account: part.account,
    side: 'D',
    bani: lei[index]! + extra[index]!,
    memo: args.memo,
  }));
  const partLines = parts.map((_, index) => index);
  let stock: StockResult | null = null;
  if (args.stock) {
    stock = receiveInvoiceStock({
      stock: args.stock,
      loaded: args.loaded,
      rules: args.rules,
      date: args.date,
      partyId: args.partyId,
      documentId: args.documentId,
      invoiceLines: body.lines.map((line) => ({
        id: line.id,
        key: KEY,
        net: minor(line.net),
        ...(args.lineCosts ? { cost: args.lineCosts.get(line.id) ?? 0n } : {}),
      })),
      parts: parts.map((part, index) => ({ account: part.account, vat: KEY, line: index })),
      lines,
    });
    issues.push(...stock.issues);
  }
  const payables: GoodsPayable[] = [];
  parts.forEach((part, index) => {
    const account = supplierAccount(part.account);
    const held = payables.find((item) => item.account === account);
    if (held) {
      held.bani += lei[index]!;
      held.minor += weights[index]!;
    } else payables.push({ account, bani: lei[index]!, minor: weights[index]! });
  });
  return { lines, payables, partLines, stock, issues };
}

/** The supplier's open items and lines: one of its invoice, or one per account when it sells
 * fixed assets (404) and other goods (401) on the same invoice. */
export function supplierPayables(
  payables: readonly GoodsPayable[],
  invoice: { partyId: string; documentId: string; currency: string; dueDate?: string | undefined },
  quote: FxRate | undefined,
): { items: OpenItemSpec[]; lines: LineSpec[] } {
  const refOf = (index: number) =>
    index ? `counterparty-${payables[index]!.account}` : 'counterparty';
  return {
    items: payables.map(({ account }, index) => ({
      ref: refOf(index),
      kind: 'payable',
      controlAccount: account,
      partyId: invoice.partyId,
      currency: invoice.currency,
      normalSide: 'C',
      mayReverse: false,
      documentId: invoice.documentId,
      ...statedDue(invoice),
    })),
    lines: payables.map(({ account, bani, minor }, index) => ({
      account,
      side: 'C',
      bani,
      openItem: refOf(index),
      partyId: invoice.partyId,
      ...(quote
        ? { currency: { code: invoice.currency, minor, rateId: quote.id, rate: quote.rate } }
        : {}),
    })),
  };
}

/** How much of a purchase's self-assessed or import VAT is deducted (art. 297–299): all, none
 * (the cost takes it), or the register's share for a road vehicle not used only for the business
 * (art. 298 alin. (1), which names intra-community acquisitions and imports). */
export const goodsDeduction = z.enum(['full', 'none', 'limited']);
export type GoodsDeduction = z.infer<typeof goodsDeduction>;

/** The VAT deducted, half up to the ban for the limited share. */
export function deductedVat(
  vat: bigint,
  deduction: GoodsDeduction,
  rules: RuleContext,
  taxPoint: LocalDate,
) {
  return deductInvoiceVat(
    vat,
    deduction,
    deduction === 'limited' ? limitedVatShare(rules, taxPoint) : 0n,
  );
}
