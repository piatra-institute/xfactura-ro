import type { ProposalView } from 'xfactura-api/contracts';
import { formatDate, formatMoney, formatPeriod, formatQuantity } from './format';

/**
 * A proposal's effect as the review card presents it. Every field the card shows in a named
 * section is recorded by its path (`lines.0.amount`); what no section shows is kept, whole, by
 * `unrendered`, for „Detalii tehnice”. A field of the effect can therefore never be invisible, and
 * two effects that differ anywhere differ on the card.
 */

export type EffectView = NonNullable<ProposalView['effect']>;

/** A label and the value a named section shows beside it. */
export type Fact = { label: string; value: string };

export type PresentedLine = {
  account: string;
  debit: string | null;
  credit: string | null;
  /** The amount in the line's own currency and its rate, for a line in another currency. */
  currency: string | null;
  memo: string | null;
  /** The tax period the line settles (`Decontare TVA · octombrie 2026`). */
  settlement: string | null;
  /** The accounts the amount includes beside its own. */
  includes: string | null;
  /** The partner and the position the line names, resolved to names by the card. */
  partyId: string | null;
  openItem: string | null;
};

export type PresentedEffect = {
  description: string;
  date: string;
  lines: PresentedLine[];
  /** The positions the effect opens, by their id, which the card resolves to a reference. */
  created: { id: string; partyId: string; documentId: string | null; facts: Fact[] }[];
  taxes: { title: string; facts: Fact[] }[];
  schedules: {
    openItem: string;
    facts: Fact[];
    rows: { key: string; due: string; amount: string; counterAccount: string }[];
  }[];
  layers: Fact[][];
  moves: Fact[][];
  /** The paths of every field a named section shows. */
  shown: ReadonlySet<string>;
};

/** The open items' kinds, as a person names them. */
export const openItemKinds: Record<string, string> = {
  receivable: 'Creanță',
  payable: 'Datorie',
  'advance.paid': 'Avans plătit',
  'advance.received': 'Avans încasat',
  'accrual.payable': 'Datorie estimată',
  'accrual.receivable': 'Creanță estimată',
  'deferral.expense': 'Cheltuială în avans',
  'deferral.revenue': 'Venit în avans',
  'employee.payable': 'Datorie față de salariat',
  'tax.payable': 'Datorie fiscală',
  'tax.receivable': 'Creanță fiscală',
  'unapplied.receipt': 'Încasare nealocată',
  'unapplied.payment': 'Plată nealocată',
  'loan.payable': 'Împrumut',
  'loan.interest': 'Dobândă de plătit',
};

const taxName = (tax: string) => (tax === 'VAT' ? 'TVA' : tax);
/** A schedule row's key: a period by its name, anything else as it is. */
const keyName = (key: string) => (/^\d{4}(-\d{2}|-Q[1-4])?$/.test(key) ? formatPeriod(key) : key);

/** The named sections of an effect, and the paths of the fields they show. */
export function presentEffect(effect: EffectView): PresentedEffect {
  const shown = new Set<string>();
  const take = <T>(path: string, value: T) => {
    shown.add(path);
    return value;
  };
  const lines = (effect.lines ?? []).map((line, index): PresentedLine => {
    const at = `lines.${index}`;
    take(`${at}.side`, line.side);
    const amount = formatMoney(take(`${at}.amount`, line.amount));
    return {
      account: take(`${at}.account`, line.account),
      debit: line.side === 'D' ? amount : null,
      credit: line.side === 'C' ? amount : null,
      currency: line.currency
        ? `${formatMoney(
            take(`${at}.currency.amount`, line.currency.amount),
            take(`${at}.currency.code`, line.currency.code),
          )} · curs ${take(`${at}.currency.rate`, line.currency.rate)}`
        : null,
      memo: line.memo === undefined ? null : take(`${at}.memo`, line.memo),
      settlement: line.taxSettlement
        ? `Decontare ${taxName(take(`${at}.taxSettlement.tax`, line.taxSettlement.tax))} · ${formatPeriod(
            take(`${at}.taxSettlement.period`, line.taxSettlement.period),
          )}`
        : null,
      includes: line.includes?.length
        ? `Cuprinde și ${take(`${at}.includes`, line.includes).join(', ')}`
        : null,
      partyId: line.partyId ?? null,
      openItem: line.openItem ?? null,
    };
  });
  const created = (effect.openItems ?? []).map((item, index) => {
    const at = `openItems.${index}`;
    const facts: Fact[] = [];
    if (openItemKinds[item.kind])
      facts.push({ label: 'Tip', value: openItemKinds[take(`${at}.kind`, item.kind)]! });
    facts.push({ label: 'Cont', value: take(`${at}.controlAccount`, item.controlAccount) });
    facts.push({ label: 'Monedă', value: take(`${at}.currency`, item.currency) });
    if (item.dueDate)
      facts.push({ label: 'Scadență', value: formatDate(take(`${at}.dueDate`, item.dueDate)) });
    return { id: item.id, partyId: item.partyId, documentId: item.documentId ?? null, facts };
  });
  const taxes = (effect.taxEntries ?? []).map((entry, index) => {
    const at = `taxEntries.${index}`;
    const title = `${taxName(take(`${at}.tax`, entry.tax))} ${
      take(`${at}.direction`, entry.direction) === 'output' ? 'colectată' : 'deductibilă'
    } ${take(`${at}.code`, entry.code)}`;
    const facts: Fact[] = [
      { label: 'Bază', value: formatMoney(take(`${at}.base`, entry.base)) },
      { label: taxName(entry.tax), value: formatMoney(take(`${at}.amount`, entry.amount)) },
      { label: 'Deductibilă', value: formatMoney(take(`${at}.deductible`, entry.deductible)) },
      { label: 'În cont', value: formatMoney(take(`${at}.booked`, entry.booked)) },
      { label: 'Fapt generator', value: formatDate(take(`${at}.taxPoint`, entry.taxPoint)) },
      {
        label: 'Exigibilitate',
        value:
          take(`${at}.exigibility`, entry.exigibility) === null
            ? 'la încasare'
            : formatDate(entry.exigibility!),
      },
    ];
    if (entry.taxPeriod !== null)
      facts.push({
        label: 'Perioadă',
        value: formatPeriod(take(`${at}.taxPeriod`, entry.taxPeriod)),
      });
    if (entry.line !== undefined)
      facts.push({ label: 'Linia', value: String(take(`${at}.line`, entry.line) + 1) });
    return { title, facts };
  });
  const schedules = (effect.schedules ?? []).map((schedule, index) => {
    const at = `schedules.${index}`;
    return {
      openItem: schedule.openItem,
      facts: [
        { label: 'Metodă', value: take(`${at}.method`, schedule.method) },
        { label: 'Versiune', value: String(take(`${at}.version`, schedule.version)) },
      ],
      rows: (schedule.rows ?? []).map((row, rowIndex) => {
        const cell = `${at}.rows.${rowIndex}`;
        return {
          key: keyName(take(`${cell}.key`, row.key)),
          due: formatDate(take(`${cell}.due`, row.due)),
          amount: take(`${cell}.amount`, row.amount),
          counterAccount: take(`${cell}.counterAccount`, row.counterAccount),
        };
      }),
    };
  });
  const layers = (effect.stockLayers ?? []).map((layer, index) => {
    const at = `stockLayers.${index}`;
    return [
      { label: 'Cont', value: take(`${at}.account`, layer.account) },
      { label: 'Metodă', value: take(`${at}.method`, layer.method) },
      { label: 'Data', value: formatDate(take(`${at}.date`, layer.date)) },
    ];
  });
  const moves = (effect.stockMoves ?? []).map((move, index) => {
    const at = `stockMoves.${index}`;
    const facts = [
      { label: 'Cont', value: take(`${at}.account`, move.account) },
      { label: 'Cantitate', value: formatQuantity(take(`${at}.quantity`, move.quantity)) },
      { label: 'Valoare', value: formatMoney(take(`${at}.amount`, move.amount)) },
    ];
    if (move.line !== undefined)
      facts.push({ label: 'Linia', value: String(take(`${at}.line`, move.line) + 1) });
    return facts;
  });
  return {
    description: take('description', effect.description),
    date: take('date', effect.date),
    lines,
    created,
    taxes,
    schedules,
    layers,
    moves,
    shown,
  };
}

/** What `unrendered` keeps: the values as the effect states them, arrays as records by index. */
export type Unshown = string | number | boolean | null | { [key: string]: Unshown };

/**
 * Every field of `value` whose path, or a path above it, is not in `shown`: the same structure,
 * with only what no named section showed. Undefined when everything was shown.
 */
export function unrendered(
  value: unknown,
  shown: ReadonlySet<string>,
  path = '',
): Unshown | undefined {
  if (path && shown.has(path)) return undefined;
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object')
    return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
      ? value
      : value === null
        ? null
        : String(value);
  const entries = Array.isArray(value)
    ? value.map((item, index) => [String(index), item] as const)
    : Object.entries(value as Record<string, unknown>);
  const kept: { [key: string]: Unshown } = {};
  for (const [key, item] of entries) {
    const part = unrendered(item, shown, path ? `${path}.${key}` : key);
    if (part !== undefined) kept[key] = part;
  }
  return Object.keys(kept).length ? kept : undefined;
}
