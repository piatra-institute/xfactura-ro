import { formatMoney, LEDGER_CURRENCY, parseMoney } from '../../money';

/*
 * The part of a purchase invoice's VAT that is one fixed asset's (Codul fiscal art. 300 alin.
 * (15), art. 305 alin. (1)–(5): each capital good is adjusted with the VAT of its own
 * acquisition). The tax ledger holds an invoice's VAT per rate, whatever goods share the rate, so
 * an asset is found by its card's value: the invoice line of that net value or, when its VAT was
 * not deducted whole, of that net and the VAT kept in its cost. Failing that, cards that add up to
 * the rate's base share it by their values, and a card worth less than the base takes its share
 * for a person to confirm. Cards worth more than the base are refused.
 */

const lei = (bani: bigint) => formatMoney(bani, LEDGER_CURRENCY);
const abs = (value: bigint) => (value < 0n ? -value : value);

/** A card and, when a person stated it, its part of the invoice: the base without VAT, in lei,
 * and the rate. */
export interface AssetCard {
  id: string;
  number: string;
  name: string;
  value: bigint;
  base?: string | undefined;
  rate?: string | undefined;
}

/** One of the invoice's tax entries, at a rate (S-21). */
export interface PurchaseVatEntry {
  code: string;
  baseBani: bigint;
  taxBani: bigint;
  deductibleBani: bigint;
  attributes: Readonly<Record<string, string>>;
}

/** What the invoice itself says, when its document is read. */
export interface PurchaseInvoice {
  currency: string;
  lines: readonly { net: string; vatCategory: string; vatRate: string | null }[];
}

export interface AssetVat {
  code: string;
  baseBani: bigint;
  vatBani: bigint;
  deductedBani: bigint;
  /** Deducted under the pro-rata. */
  prorata: boolean;
}

export interface AssetVatResult {
  assets: Map<string, AssetVat>;
  /** Why some cards have no part: the proposal is refused. */
  refused: string[];
  /** What a reviewer confirms: the parts the invoice does not show by themselves. */
  confirm: string[];
}

interface Rate {
  code: string;
  rate: string;
  base: bigint;
  tax: bigint;
  deducted: bigint;
  /** The VAT of its parts deducted under the pro-rata, and that pro-rata. */
  mixed: bigint;
  percent: number | null;
  /** The whole invoice's base at the rate, of which VAT on collection may give a part. */
  full: bigint;
  /** The net value of each of its lines, in lei; none when they do not add up to the base. */
  nets: bigint[];
}

function ratesOf(
  entries: readonly PurchaseVatEntry[],
  invoice: PurchaseInvoice | undefined,
): Rate[] {
  const rates = new Map<string, Rate>();
  for (const entry of entries) {
    const found = rates.get(entry.code) ?? {
      code: entry.code,
      rate: entry.code.replace(/^S-/, ''),
      base: 0n,
      tax: 0n,
      deducted: 0n,
      mixed: 0n,
      percent: null,
      full: 0n,
      nets: [],
    };
    found.base += entry.baseBani;
    found.tax += entry.taxBani;
    found.deducted += entry.deductibleBani;
    found.mixed += BigInt(entry.attributes.prorataTax ?? '0');
    if (entry.attributes.prorata !== undefined) found.percent = Number(entry.attributes.prorata);
    rates.set(entry.code, found);
  }
  for (const item of rates.values()) {
    item.full = item.base;
    if (!invoice) continue;
    const nets = invoice.lines
      .filter((line) => line.vatCategory === 'S' && Number(line.vatRate) === Number(item.rate))
      .map((line) => parseMoney(line.net, invoice.currency));
    const total = nets.reduce((sum, net) => sum + net, 0n);
    if (!nets.length || total <= 0n) continue;
    const local = invoice.currency === LEDGER_CURRENCY;
    if (local) item.full = total;
    // A discount or an advance deducted belongs to no line alone.
    if (nets.every((net) => net > 0n))
      item.nets = local ? nets : nets.map((net) => (net * item.base) / total);
  }
  return [...rates.values()].filter((item) => item.base > 0n && item.tax > 0n);
}

/** The shares of its VAT, in percent, a line of the rate may have deducted: one when all its VAT
 * was deducted alike, those the engine knows otherwise. */
function deductions(rate: Rate, limited: () => number | null): number[] | null {
  if (rate.mixed === rate.tax || rate.deducted === rate.tax || rate.deducted === 0n) return null;
  const half = limited();
  const slack = BigInt(100 * (rate.nets.length + 1));
  if (
    rate.mixed === 0n &&
    half !== null &&
    abs(rate.deducted * 100n - rate.tax * BigInt(half)) <= slack
  )
    return null;
  return [
    ...new Set([
      ...(rate.mixed !== 0n && rate.percent !== null ? [rate.percent] : []),
      ...(half !== null ? [half] : []),
      0,
      100,
    ]),
  ];
}

/**
 * The VAT of each card from one invoice's entries. Each amount is rounded down, so the parts never
 * exceed the invoice's VAT. `label` is the
 * invoice's number; `limited` is the share art. 298 deducts, asked for only when needed.
 */
export function assetVatOf(
  cards: readonly AssetCard[],
  entries: readonly PurchaseVatEntry[],
  label: string,
  invoice: PurchaseInvoice | undefined,
  limited: () => number | null,
): AssetVatResult {
  const result: AssetVatResult = { assets: new Map(), refused: [], confirm: [] };
  const rates = ratesOf(entries, invoice);
  const nameOf = (card: AssetCard) => `${card.number} ${card.name}`;
  const known = new Map(rates.map((rate) => [rate.code, deductions(rate, limited)]));

  interface Part {
    card: AssetCard;
    net: bigint;
    /** The share of its VAT its own cost shows deducted; null when the rate's is. */
    deduction: number | null;
    sure: boolean;
  }
  const groups = new Map<Rate, { parts: Part[]; rest: AssetCard[] }>(
    rates.map((rate) => [rate, { parts: [], rest: [] }]),
  );
  for (const card of cards) {
    const open = rates.filter(
      (rate) => card.rate === undefined || Number(rate.rate) === Number(card.rate),
    );
    const stated = card.base === undefined ? null : parseMoney(card.base, LEDGER_CURRENCY);
    const matches = open.flatMap((rate) => {
      const shares = known.get(rate.code);
      return [...new Set(rate.nets)].flatMap((net): { rate: Rate; part: Part }[] => {
        const vat = (rate.tax * net) / rate.base;
        const at = (kept: bigint) => abs(card.value - net - kept) <= 1n;
        const share = shares?.find((percent) => at(vat - (vat * BigInt(percent)) / 100n));
        if (shares ? share !== undefined : at(0n) || at(vat - (vat * rate.deducted) / rate.tax))
          return [
            {
              rate,
              part: {
                card,
                net,
                deduction: share ?? null,
                // A card at its net price may also leave out VAT not deducted.
                sure: share !== 100,
              },
            },
          ];
        return [];
      });
    });
    if (stated === null && matches.length === 1) {
      groups.get(matches[0]!.rate)!.parts.push(matches[0]!.part);
      continue;
    }
    if (open.length !== 1) {
      result.refused.push(
        `Factura ${label} are cotele de TVA ${rates.map((rate) => `${rate.rate}%`).join(', ')}, iar valoarea din fișă (${lei(card.value)} lei) nu arată la care dintre ele s-a cumpărat ${nameOf(card)}. Indicați cota și partea lui din baza facturii.`,
      );
      continue;
    }
    const group = groups.get(open[0]!)!;
    if (stated === null) group.rest.push(card);
    else group.parts.push({ card, net: stated, deduction: null, sure: false });
  }

  for (const [rate, { parts, rest }] of groups) {
    const cost = (net: bigint) => net + (net * (rate.tax - rate.deducted)) / rate.base;
    const tooMuch = (group: readonly AssetCard[]) =>
      result.refused.push(
        `${group.length > 1 ? `Mijloacele fixe ${group.map(nameOf).join(', ')} au împreună` : `Mijlocul fix ${nameOf(group[0]!)} are`} o valoare mai mare decât cea facturată cu cota de ${rate.rate}% pe factura ${label} (${lei(rate.full)} lei fără TVA${cost(rate.full) === rate.full ? '' : `, ${lei(cost(rate.full))} lei cu TVA nededusă`}): partea ${group.length > 1 ? 'fiecăruia' : 'lui'} din TVA nu se poate stabili. Verificați ${group.length > 1 ? 'fișele' : 'fișa'} sau indicați cât din baza facturii îi revine${group.length > 1 ? ' fiecăruia' : ''}.`,
      );
    const taken = parts.reduce((sum, part) => sum + part.net, 0n);
    // As many cards at a line's value as the invoice has such lines.
    const twice = parts.some(
      (part) =>
        part.card.base === undefined &&
        parts.filter((other) => other.card.base === undefined && other.net === part.net).length >
          rate.nets.filter((net) => net === part.net).length,
    );
    if (taken > rate.full || twice) {
      tooMuch([...parts.map((part) => part.card), ...rest]);
      continue;
    }
    if (rest.length) {
      const left = rate.full - taken;
      const total = rest.reduce((sum, card) => sum + card.value, 0n);
      const slack = BigInt(rest.length);
      const atNet = abs(total - left) <= slack;
      const atCost = abs(total - cost(left)) <= slack;
      if (!atNet && total > cost(left)) {
        tooMuch([...parts.map((part) => part.card), ...rest]);
        continue;
      }
      // The whole they are parts of: the base, or the base with the VAT kept in the cost.
      const whole = atNet || atCost ? total : cost(left);
      for (const card of rest)
        parts.push({
          card,
          net: (card.value * left) / whole,
          deduction: null,
          sure: (atNet || atCost) && known.get(rate.code) === null,
        });
    }
    for (const { card, net, deduction, sure } of parts) {
      const vat = (rate.tax * net) / rate.full;
      const own: AssetVat = {
        code: rate.code,
        baseBani: (rate.base * net) / rate.full,
        vatBani: vat,
        deductedBani:
          deduction === null ? (rate.deducted * net) / rate.full : (vat * BigInt(deduction)) / 100n,
        prorata: rate.mixed !== 0n && (deduction === null || deduction === rate.percent),
      };
      result.assets.set(card.id, own);
      if (!sure)
        result.confirm.push(
          `${nameOf(card)}, factura ${label}: bază ${lei(own.baseBani)} lei, TVA ${lei(own.vatBani)} lei, din care dedusă ${lei(own.deductedBani)} lei`,
        );
    }
  }
  return result;
}
