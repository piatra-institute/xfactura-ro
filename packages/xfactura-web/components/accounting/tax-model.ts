/*
 * What the screens of „Obligații bugetare” and of a payment to the state know without a screen:
 * how an obligation is named and ordered, which ones a payment may name, and the input of the two
 * treatments. Every amount is the engine's.
 */

import { taxTypeLabels, taxTypes, type TaxType } from 'xfactura-core/ro/taxaccount';
import type { ProposalRead } from './effect-view';
import { formatDate, formatMoney, formatPeriod } from './format';
import type { Refusal } from './posting-model';

/** An obligation or a claim as `taxaccount.position` states it on a day. */
export type TaxItem = {
  openItem: string;
  authorityId: string;
  account: string;
  /** Owed by the state: VAT to recover, a sum paid in excess, a payment not yet distributed. */
  claim: boolean;
  type: string;
  period: string | null;
  category: string | null;
  due: string | null;
  singleAccount: boolean;
  /** The payer may name it in a payment (art. 165 alin. (8)). */
  designatable: boolean;
  balance: string;
  /** Left out of a row that is in lei. */
  currency?: string;
  /** What a distribution takes the claim as: a payment into the single account, or the type it was
   * paid in excess for; absent when none takes it. */
  distributes?: string;
  balanceCurrency?: string | null;
  opening: 'itemized' | 'unitemized' | null;
};
export type TaxPosition = { date: string; items: TaxItem[] };

/** A row of `taxaccount.reconcile`. */
export type StatementRow = {
  obligation: string;
  label: string;
  kind: 'principal' | 'accessory';
  period: string | null;
  statement: string;
  books: string;
  difference: string;
  matched: boolean;
  explanations: { code: string; message: string }[];
};
export type StatementComparison = {
  documentId: string;
  asOf: string;
  items: StatementRow[];
};

const isTaxType = (type: string): type is TaxType => (taxTypes as readonly string[]).includes(type);
const otherNames: Record<string, string> = {
  fine: 'Amendă',
  oss: 'TVA, regimul special UE (OSS)',
  undistributed: 'Plăți nedistribuite',
  refundable: 'TVA de recuperat',
  overpaid: 'Sumă plătită în plus',
};
const typeName = (type: string) => (isTaxType(type) ? taxTypeLabels[type] : type);

/** An obligation by the name of its tax, as the engine names it; one it cannot name, by its
 * account. */
export function obligationName(item: {
  type: string;
  account?: string;
  category: string | null;
  distributes?: string;
}) {
  if (item.type === 'excess' && item.distributes)
    return `Sumă plătită în plus: ${typeName(item.distributes)}`;
  const name = isTaxType(item.type)
    ? taxTypeLabels[item.type]
    : (otherNames[item.type] ?? (item.account ? `Cont ${item.account}` : 'Altă obligație'));
  return item.category === 'accessory' ? `${name} (accesorii)` : name;
}

/** An obligation or a claim as a field names it: its tax and period, its due date and balance. */
export const taxItemLabel = (item: TaxItem) =>
  [
    [obligationName(item), item.period && formatPeriod(item.period)].filter(Boolean).join(' '),
    item.due && `scadentă la ${formatDate(item.due)}`,
    `sold ${formatMoney(item.balance)}`,
  ]
    .filter(Boolean)
    .join(' · ');

export const isOverdue = (item: TaxItem, date: string) =>
  !item.claim && item.due !== null && item.due < date;

/** What is owed, the overdue first: by due date, then those whose due date is not known. */
export const owedFirst = (items: readonly TaxItem[]) =>
  items
    .filter((item) => !item.claim)
    .toSorted(
      (a, b) =>
        (a.due ?? '9999').localeCompare(b.due ?? '9999') ||
        obligationName(a).localeCompare(obligationName(b), 'ro') ||
        (a.period ?? '').localeCompare(b.period ?? ''),
    );

/** Whether a payment in lei reaches an item: the engine leaves out what is held in a currency and
 * the consumer states' VAT. */
const inLei = (item: TaxItem) => (item.currency ?? 'RON') === 'RON';

/** Where a payment may have gone: the single account, or the own account of a tax that is not
 * paid into it. VAT and the work insurance contribution are offered even when nothing is owed, as
 * they may be paid ahead; the engine refuses an account the law does not give the tax. */
export function paymentTargets(items: readonly TaxItem[]): { id: string; label: string }[] {
  const own = new Set<string>(['vat', 'cam']);
  for (const item of items)
    if (!item.claim && !item.singleAccount && inLei(item) && isTaxType(item.type))
      own.add(item.type);
  return [
    { id: 'single', label: 'Contul unic' },
    ...taxTypes
      .filter((type) => own.has(type))
      .map((type) => ({ id: type, label: `Cont distinct: ${taxTypeLabels[type]}` })),
  ];
}

/** The obligations a payment into the single account may name. */
export const designatable = (items: readonly TaxItem[], to: string | null) =>
  to === 'single' ? owedFirst(items).filter((item) => item.designatable && inLei(item)) : [];

/** The obligations a payment reaches whose due date the books do not tell: a person states it. */
export const withoutDueDate = (
  items: readonly TaxItem[],
  to: string | null,
  named: ReadonlySet<string> = new Set(),
) =>
  owedFirst(items).filter(
    (item) =>
      item.due === null &&
      inLei(item) &&
      !named.has(item.openItem) &&
      (to === 'single' ? item.singleAccount : item.type === to),
  );

/** What a person typed beside an obligation or a claim, by its open item. */
export type Typed = Readonly<Record<string, string | null | undefined>>;
const isZero = (amount: string) => /^0*(\.0*)?$/.test(amount);
/** The amounts typed, empty ones and zeros left out. */
export const typedAmounts = (items: readonly TaxItem[], amounts: Typed) =>
  items.flatMap(({ openItem }) => {
    const amount = amounts[openItem];
    return amount && !isZero(amount) ? [{ openItem, amount }] : [];
  });

/** The input of a payment to the state, as `tax.pay` takes it. */
export function paymentInput(given: {
  movementId: string;
  authorityId: string;
  to: string;
  items: readonly TaxItem[];
  amounts: Typed;
  /** The payment record numbers of the obligations named. */
  neps: Typed;
  dueDates: Typed;
}) {
  const designations = typedAmounts(designatable(given.items, given.to), given.amounts).map(
    (named) => {
      const nep = given.neps[named.openItem]?.replace(/\s+/g, '');
      return { ...named, ...(nep ? { nep } : {}) };
    },
  );
  const named = new Set(designations.map(({ openItem }) => openItem));
  const dueDates = withoutDueDate(given.items, given.to, named).flatMap(({ openItem }) => {
    const dueDate = given.dueDates[openItem];
    return dueDate ? [{ openItem, dueDate }] : [];
  });
  return {
    movementId: given.movementId,
    authorityId: given.authorityId,
    to: given.to,
    ...(designations.length ? { designations } : {}),
    ...(dueDates.length ? { dueDates } : {}),
  };
}

/** What can be done with a sum the opening holds as paid in excess on the tax's own account. */
export const overpaidHint =
  'O sumă plătită în plus, preluată la deschidere pe contul impozitului, nu se distribuie și nu se încasează direct. Pe baza deciziei ANAF, compensarea se înregistrează prin notă contabilă; pentru restituire, suma se trece întâi, tot prin notă contabilă, în contul 4482.';

/** The claims money from the state may repay. What the opening holds as paid in excess on the
 * tax's own account (`overpaid`) is not one: the engine takes no refund on it. */
export const repayable = (items: readonly TaxItem[]) =>
  items.filter((item) => item.claim && item.type !== 'overpaid' && inLei(item));

/** The obligations a distribution may settle: with the payments into the single account, those paid
 * into it; with a sum paid in excess (`excess`: its type), those of that type alone. */
export const settledFrom = (items: readonly TaxItem[], excess: string | null) =>
  owedFirst(items).filter(
    (item) =>
      inLei(item) &&
      (excess === null ? item.singleAccount : !item.singleAccount && item.type === excess),
  );

const isOwn = (to: string | undefined) => to !== undefined && to !== 'single';

/** The input of money received from the state. Without a claim named, the engine takes the one
 * that equals the sum received. VAT refunded is of VAT's own account. */
export function refundInput(given: {
  movementId: string;
  authorityId: string;
  /** The sum received, as the movement states it. */
  received: string;
  items: readonly TaxItem[];
  amounts: Typed;
}) {
  const claims = repayable(given.items);
  const designations = typedAmounts(claims, given.amounts);
  const repaid = designations.length
    ? claims.filter((item) => designations.some(({ openItem }) => openItem === item.openItem))
    : claims.filter((item) => item.balance === given.received);
  return {
    movementId: given.movementId,
    authorityId: given.authorityId,
    to:
      repaid.map((item) => (item.type === 'refundable' ? 'vat' : item.distributes)).find(isOwn) ??
      'single',
    ...(designations.length ? { designations } : {}),
  };
}

/** Whether a movement goes to or comes from the State Treasury, by its IBAN's bank code. */
export const isTreasury = (iban: string | null | undefined) =>
  iban?.replace(/\s+/g, '').toUpperCase().slice(4, 8) === 'TREZ';

/** Whether a movement is told as a payment to the state by its Treasury account. Money received from
 * one is not: a public customer pays from there too. */
export const isBudgetPayment = (
  amount: string | null | undefined,
  counterparty: string | null | undefined,
) => !!amount?.startsWith('-') && isTreasury(counterparty);

/** The start of the subjects of an authority's distributions. */
export const distributionSubject = (authorityId: string) => `tax.distribute:${authorityId}:`;
/** The type whose sum paid in excess a distribution's subject is about; null for the payments into
 * the single account. */
export const distributedExcess = (subject: string) => {
  const [, , of = ''] = subject.split(':');
  return /^\d{4}-/.test(of) ? null : of;
};
/** The round a distribution on a day takes: after the last one posted for that day. */
export const distributionRound = (
  proposals: readonly Pick<ProposalRead, 'subject' | 'status'>[],
  authorityId: string,
  date: string,
  excess: string | null = null,
) => {
  const start = `${distributionSubject(authorityId)}${excess ? `${excess}:` : ''}${date}:`;
  return (
    1 +
    Math.max(
      0,
      ...proposals
        .filter(({ subject, status }) => status === 'posted' && subject.startsWith(start))
        .map(({ subject }) => Number(subject.slice(start.length)) || 0),
    )
  );
};

/** The company fact a refusal waits for (`profile.fact`), and the day it is needed from. */
export function missingFact(refusals: readonly Refusal[]): { axis: string; from: string } | null {
  for (const { details } of refusals) {
    const { question } = (details ?? {}) as {
      question?: { kind?: unknown; params?: { axis?: unknown; from?: unknown } };
    };
    const { axis, from } = question?.params ?? {};
    if (question?.kind === 'profile.fact' && typeof axis === 'string' && typeof from === 'string')
      return { axis, from };
  }
  return null;
}

/** One part of a payment, as an effect's explanation states its distribution. */
export type DistributedPart = {
  obligation: string;
  period: string | null;
  due: string | null;
  on: string;
  amount: string;
  /** Chosen by the payer. */
  designated: boolean;
};
export type PresentedDistribution = {
  parts: DistributedPart[];
  left: string | null;
  /** The money is of a tax's own account: what is left of it is paid in excess. */
  excess: boolean;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** How an effect distributes a payment to the state, with the paths of what is shown of it; null
 * for an effect that distributes none. */
export function presentDistribution(
  details: unknown,
  take: (path: string) => void,
): PresentedDistribution | null {
  if (!isRecord(details) || !Array.isArray(details.distribution)) return null;
  const rows: unknown[] = details.distribution;
  const parts: DistributedPart[] = [];
  for (const row of rows) {
    if (!isRecord(row)) return null;
    const { obligation, type, period, category, due, on, amount, stage } = row;
    if (
      typeof obligation !== 'string' ||
      typeof type !== 'string' ||
      typeof on !== 'string' ||
      typeof amount !== 'string'
    )
      return null;
    parts.push({
      // The engine's own text names what has no tax type.
      obligation:
        type === 'other'
          ? obligation
          : obligationName({ type, category: typeof category === 'string' ? category : null }),
      period: type !== 'other' && typeof period === 'string' ? formatPeriod(period) : null,
      due: typeof due === 'string' ? due : null,
      on,
      amount,
      // By ANAF's statement, what it shows settled has the same stage: nobody chose it.
      designated: stage === 'designated' && typeof details.statement !== 'string',
    });
  }
  parts.forEach((_, index) => {
    for (const field of [
      'obligation',
      'type',
      'period',
      'category',
      'due',
      'on',
      'amount',
      'stage',
    ])
      take(`distribution.${index}.${field}`);
  });
  const key = typeof details.undistributed === 'string' ? 'undistributed' : 'left';
  const left = details[key];
  if (typeof left === 'string') take(key);
  return {
    parts,
    left: typeof left === 'string' && !isZero(left) ? left : null,
    excess:
      typeof details.excessOf === 'string' ||
      (typeof details.to === 'string' && details.to !== 'single'),
  };
}
