import { z } from 'zod';
import type { Issue, Loaded } from '../../kernel';
import { RuleGapError, type RuleContext } from '../../rules';
import { invoiceDocumentSchema } from '../../ubl/invoice-document';
import type { LocalDate } from '../../time';
import {
  assetVatOf,
  type AssetCard,
  type AssetVat,
  type AssetVatResult,
  type PurchaseVatEntry,
} from '../exempt';

/** Where an asset's acquisition is in the books: the VAT period its invoice's entries are in and,
 * when its card's value does not show which part of the invoice it is, that part: its base
 * without VAT, in lei, and the rate. */
export const assetPart = {
  taxPeriod: z.string().regex(/^\d{4}-(0[1-9]|1[0-2]|Q[1-4])$/),
  base: z
    .string()
    .regex(/^(0|[1-9]\d{0,15})(\.\d{1,2})?$/)
    .optional(),
  rate: z
    .string()
    .regex(/^[1-9]\d?(\.\d{1,2})?$/)
    .optional(),
};

/** The parts of one invoice's cards, by its tax entries and its document's body. */
export function invoiceParts(
  cards: readonly AssetCard[],
  entries: readonly (PurchaseVatEntry & { taxPoint: LocalDate })[],
  body: unknown,
  rules: RuleContext,
): AssetVatResult {
  const parsed = invoiceDocumentSchema.safeParse(body);
  return assetVatOf(
    cards,
    entries,
    entries[0]?.attributes.number ?? '',
    parsed.success ? parsed.data : undefined,
    () => {
      try {
        return Number(
          rules.param<string>(
            'ro.vat.deduction.limited',
            'vat_chargeability_date',
            entries[0]!.taxPoint,
          ),
        );
      } catch (error) {
        if (!(error instanceof RuleGapError)) throw error;
        return null;
      }
    },
  );
}

/**
 * Each listed asset's part of its invoice's VAT (`assetVatOf`), the assets of one invoice
 * together, from the entries of the period named; what cannot be told is refused, what the invoice
 * does not show by itself is confirmed.
 */
export function assetParts(
  goods: readonly {
    assetId: string;
    documentId: string;
    taxPeriod: string;
    base?: string | undefined;
    rate?: string | undefined;
  }[],
  loaded: Loaded,
  rules: RuleContext,
  issues: Issue[],
): Map<string, AssetVat> {
  const parts = new Map<string, AssetVat>();
  const confirm: string[] = [];
  const invoices = new Map<string, (typeof goods)[number][]>();
  for (const item of goods) {
    const key = `${item.documentId}|${item.taxPeriod}`;
    invoices.set(key, [...(invoices.get(key) ?? []), item]);
  }
  for (const items of invoices.values()) {
    const { documentId, taxPeriod } = items[0]!;
    const entries = assetPurchase(loaded, documentId, taxPeriod);
    const cards = [...new Map(items.map((item) => [item.assetId, item])).values()].flatMap(
      (item) => {
        const asset = loaded.assets.get(item.assetId);
        return asset ? [{ ...asset, base: item.base, rate: item.rate }] : [];
      },
    );
    if (!entries.length || !cards.length) continue;
    const found = invoiceParts(cards, entries, loaded.documents.get(documentId)?.body, rules);
    for (const [id, part] of found.assets) parts.set(id, part);
    for (const message of found.refused)
      issues.push({ code: 'ASSET_VAT_SHARE', severity: 'block', message, path: 'goods' });
    confirm.push(...found.confirm);
  }
  if (confirm.length)
    issues.push({
      code: 'ASSET_VAT_SHARE',
      severity: 'ack',
      message: `Partea de TVA a mijloacelor fixe nu reiese direct din liniile facturii: ${confirm.join('; ')}. Confirmați sau indicați partea fiecăruia din baza facturii.`,
      path: 'goods',
    });
  return parts;
}

/** The tax entries of an asset's purchase invoice in the period they are in. */
export const assetPurchase = (loaded: Loaded, documentId: string, taxPeriod: string) =>
  (loaded.taxLedger.get(`VAT|${taxPeriod}`)?.entries ?? []).filter(
    (entry) =>
      entry.direction === 'input' && entry.documentId === documentId && entry.code.startsWith('S-'),
  );
