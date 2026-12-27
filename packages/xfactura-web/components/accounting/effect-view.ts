import type { ProposalRead } from '../../../xfactura-api/source/engine/kernel/views';
import { formatDate, formatMoney, formatPeriod, formatQuantity } from './format';
import { presentDistribution, type PresentedDistribution } from './tax-model';

/**
 * A proposal's effect as the review card presents it, as `proposals.get` reads it: with
 * `positions`, what the proposal says of every position the effect opens, settles or schedules.
 * Every field the card shows in a named section is recorded by its path (`lines.0.amount`,
 * `positions.<id>.document.number`); what no section shows is kept, whole, by `unrendered`, for
 * „Detalii tehnice”. A field of the effect can therefore never be invisible, and two effects that
 * differ anywhere differ on the card. A position's field that repeats one the card shows is
 * recorded too, and its balances as read are left out: no hash binds them, and every payment
 * changes them.
 */

export type { ProposalRead };
export type EffectView = NonNullable<ProposalRead['effect']>;
/** A position as the proposal's read names it: opened by the effect (`created`), existing, or
 * `unavailable` to the caller. */
type NamedPosition = EffectView['positions'][string];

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
  /** The line's partner, by id; the card reads its name when `partner` is null. */
  partyId: string | null;
  /** The partner's name as the proposal gives it: that of the position the line names, when the
   * line names no other partner, else that of any position of the effect whose partner it is. */
  partner: string | null;
  /** The position the line names, by id and as `PresentedPosition.label` names it, followed by
   * its partner when that is not the line's. */
  openItem: string | null;
  position: string | null;
};

/** A position the effect names, as the proposal's read names it. */
export type PresentedPosition = {
  /**
   * How a person tells it apart. One the effect opens: „Poziție nouă”, the reference the proposal
   * gives it, its document. One that exists: its document and the reference typed for it when it
   * was opened (two positions one entry opened without a document differ only by it), else the
   * reference of the entry that opened it; and that entry. Then its due date. „Poziție
   * indisponibilă” when the proposal marks it unavailable or does not name it.
   */
  label: string;
  /** Its partner; null when it is unavailable. */
  party: { id: string; name: string } | null;
};

export type PresentedEffect = {
  description: string;
  date: string;
  lines: PresentedLine[];
  /** The positions the effect opens, each named as the proposal names it, with its partner. */
  created: { id: string; label: string; partner: string | null; facts: Fact[] }[];
  taxes: { title: string; facts: Fact[] }[];
  schedules: {
    openItem: string;
    /** The position scheduled, as `PresentedPosition.label` names it, and its partner. */
    label: string;
    partner: string | null;
    /** The position's currency, which the rows' amounts are in; null when it is unavailable. */
    currency: string | null;
    facts: Fact[];
    rows: { key: string; due: string; amount: string; counterAccount: string }[];
  }[];
  layers: Fact[][];
  moves: Fact[][];
  /** How a payment to the state is distributed over its obligations; null for any other effect. */
  distribution: PresentedDistribution | null;
  /** Whether a position the effect names is unavailable on the proposal: marked so, or not named
   * at all (a blocked effect's unresolved reference). The card offers no decision then. */
  unavailable: boolean;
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

/** A document as a person tells it apart: its number and its date. */
export const documentLabel = (document: { number: string | null; date: string }) =>
  `${document.number ?? 'Document fără număr'} · ${formatDate(document.date)}`;

/** The named sections of an effect, and the paths of the fields they show. */
export function presentEffect(effect: EffectView): PresentedEffect {
  const shown = new Set<string>();
  const take = <T>(path: string, value: T) => {
    shown.add(path);
    return value;
  };
  // A read without the map names no position: each one then reads as unavailable.
  const stated: Record<string, NamedPosition> = effect.positions ?? {};
  const available = (id: string) => {
    const read = Object.hasOwn(stated, id) ? stated[id] : undefined;
    return read && !('unavailable' in read) ? read : null;
  };
  /** Records a position's field the card already shows elsewhere, when it holds that value. */
  const repeated = (id: string, field: 'controlAccount' | 'currency', value: string) => {
    if (available(id)?.[field] === value) take(`positions.${id}.${field}`, value);
  };
  // Each partner a position names, so that a line of that partner needs no read of its own.
  const partners = new Map<string, string>();
  for (const id of Object.keys(stated)) {
    const read = available(id);
    if (read) partners.set(read.party.id, read.party.name);
  }
  const openedById = new Map((effect.openItems ?? []).map((item) => [item.id, item]));
  const positions = new Map<string, PresentedPosition>();
  let unavailable = false;
  const position = (id: string): PresentedPosition => {
    const done = positions.get(id);
    if (done) return done;
    const at = `positions.${id}`;
    const read = Object.hasOwn(stated, id) ? stated[id] : undefined;
    let presented: PresentedPosition;
    if (!read || 'unavailable' in read) {
      if (read) take(`${at}.unavailable`, read.unavailable);
      unavailable = true;
      presented = { label: 'Poziție indisponibilă', party: null };
    } else {
      // The key names it; its balances as read are left out.
      take(`${at}.id`, read.id);
      if (read.balance !== undefined) take(`${at}.balance`, read.balance);
      if (read.balanceCurrency !== undefined) take(`${at}.balanceCurrency`, read.balanceCurrency);
      const document = read.document
        ? documentLabel({
            number: take(`${at}.document.number`, read.document.number),
            date: take(`${at}.document.date`, read.document.date),
          })
        : take(`${at}.document`, null);
      const due = take(`${at}.dueDate`, read.dueDate);
      const parts: (string | null)[] = [];
      if ('created' in read) {
        const ref = take(`${at}.ref`, read.ref);
        take(`${at}.created`, read.created);
        // Once posted, its origin is the entry this proposal became: kept for „Detalii tehnice”.
        if (read.origin === null) take(`${at}.origin`, null);
        // What the effect states of it already: listed under `openItems`.
        const item = openedById.get(id);
        if (item) {
          for (const field of ['kind', 'controlAccount', 'currency', 'normalSide'] as const)
            if (read[field] === item[field]) take(`${at}.${field}`, read[field]);
          if (read.party.id === item.partyId) take(`${at}.party.id`, read.party.id);
          if (read.document && read.document.id === item.documentId)
            take(`${at}.document.id`, read.document.id);
        }
        parts.push(ref === null ? 'Poziție nouă' : `Poziție nouă ${ref}`, document);
      } else {
        const origin = read.origin;
        const ref = read.ref === undefined ? null : take(`${at}.ref`, read.ref);
        if (read.document && origin?.reference === read.document.number)
          take(`${at}.origin.reference`, origin.reference);
        const name =
          [document, ref].filter(Boolean).join(' · ') ||
          (origin?.reference ? take(`${at}.origin.reference`, origin.reference) : null) ||
          (origin ? null : 'Fără număr');
        parts.push(
          name,
          origin
            ? `${name ? 'deschisă' : 'Deschisă'} prin înregistrarea ${take(
                `${at}.origin.number`,
                origin.number,
              )} din ${formatDate(take(`${at}.origin.date`, origin.date))}`
            : take(`${at}.origin`, null),
        );
      }
      parts.push(due ? `scadentă ${formatDate(due)}` : null);
      presented = {
        label: parts.filter(Boolean).join(' · '),
        party: { id: read.party.id, name: take(`${at}.party.name`, read.party.name) },
      };
    }
    positions.set(id, presented);
    return presented;
  };
  const lines = (effect.lines ?? []).map((line, index): PresentedLine => {
    const at = `lines.${index}`;
    take(`${at}.side`, line.side);
    const amount = formatMoney(take(`${at}.amount`, line.amount));
    const item = line.openItem === undefined ? null : position(line.openItem);
    // The engine blocks a line whose partner is not its position's; both are shown then.
    const party = item?.party ?? null;
    const same = !line.partyId || party?.id === line.partyId;
    const own = line.partyId ? (partners.get(line.partyId) ?? null) : null;
    if (line.openItem !== undefined) {
      // The card writes a line's amount in RON, and in its own currency beside it.
      repeated(line.openItem, 'controlAccount', line.account);
      repeated(line.openItem, 'currency', line.currency?.code ?? 'RON');
    }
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
      partner: same && party ? party.name : own,
      openItem: line.openItem ?? null,
      position: item && party && !same ? `${item.label} · ${party.name}` : (item?.label ?? null),
    };
  });
  const opened = new Map<string, string>();
  const created = (effect.openItems ?? []).map((item, index) => {
    const at = `openItems.${index}`;
    const facts: Fact[] = [];
    if (openItemKinds[item.kind])
      facts.push({ label: 'Tip', value: openItemKinds[take(`${at}.kind`, item.kind)]! });
    facts.push({ label: 'Cont', value: take(`${at}.controlAccount`, item.controlAccount) });
    opened.set(item.id, take(`${at}.currency`, item.currency));
    facts.push({ label: 'Monedă', value: item.currency });
    if (item.dueDate)
      facts.push({ label: 'Scadență', value: formatDate(take(`${at}.dueDate`, item.dueDate)) });
    const { label, party } = position(item.id);
    return { id: item.id, label, partner: party?.name ?? null, facts };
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
    const { label, party } = position(schedule.openItem);
    const read = available(schedule.openItem);
    // The position's currency: as the effect opens it, else as the proposal names it.
    const currency =
      opened.get(schedule.openItem) ??
      (read ? take(`positions.${schedule.openItem}.currency`, read.currency) : null);
    return {
      openItem: schedule.openItem,
      label,
      partner: party?.name ?? null,
      currency,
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
    distribution: presentDistribution(effect.explanation?.details, (path) =>
      take(`explanation.details.${path}`, undefined),
    ),
    unavailable,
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
