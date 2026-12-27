/*
 * What closing a year needs to know without a screen: the engine's review joined with the steps
 * its worklist gives, what a person does about each item here, and where the reviewed close
 * stands. What must be done is the engine's (`yearend.review` and the close request's findings);
 * nothing here adds a requirement or computes an amount.
 */

import type { ActionView } from 'xfactura-api/contracts';
import { addDays, type LocalDate } from 'xfactura-core/time';
import type { Section } from './navigation';
import { askInput, isStatedKind, type AskInput } from './pfa-model';
import { answerVariants, questionLabels } from './question-schema';
import {
  hasCollector,
  operationLabel,
  stepFilters,
  stepSection,
  treatmentLabels,
  type WorkItem,
  type WorkStepView,
} from './work-model';

/** An item of `yearend.review`. */
export type ReviewItem = {
  id: string;
  check: string;
  severity: 'block' | 'warn';
  message: string;
  details: Record<string, unknown>;
};
/** A posted entry, as the engine names one to reverse or one that closes the year. */
export type NamedEntry = { entryId: string; number: number; date: string };
export type YearReview = {
  closed: boolean;
  items: ReviewItem[];
  /** The entries that close the year and stand. */
  closing: Record<'result' | 'legalReserve' | 'transfer', NamedEntry | null>;
};
/** An item of the review with the steps the worklist gives it, none before the year's last month. */
export type YearStep = ReviewItem & { next: WorkStepView[] };

/** The review's items in the engine's order, each with its steps: the worklist names the same item
 * `<year>|<id>`. */
export function yearSteps(
  items: readonly ReviewItem[],
  work: readonly WorkItem[],
  yearEnd: string,
): YearStep[] {
  const steps = new Map(work.map((item) => [item.subject.id, item.next]));
  return items.map((item) => ({
    ...item,
    next: steps.get(`${yearEnd.slice(0, 4)}|${item.id}`) ?? [],
  }));
}

/** The treatments of the year's end prepared here: the engine's hint is their input, with a
 * document where they cite one. */
const prepared: Record<string, { evidence: boolean; subject: (input: Input) => string }> = {
  'year.closeResult': { evidence: true, subject: ({ yearEnd }) => `year-result:${yearEnd}` },
  'year.legalReserve': { evidence: true, subject: ({ yearEnd }) => `legal-reserve:${yearEnd}` },
  'year.transferResult': { evidence: true, subject: ({ yearEnd }) => `year-transfer:${yearEnd}` },
  'inventory.differences': { evidence: true, subject: ({ date }) => `inventory:${date}` },
  'assets.derecognize': { evidence: false, subject: ({ assetId }) => `asset-disposal:${assetId}` },
  'fx.revalue': { evidence: false, subject: ({ date }) => `fx.revalue:${date}:` },
  'deferrals.release': { evidence: false, subject: ({ month }) => `deferrals-release:${month}:` },
};
type Input = Record<string, unknown>;
export const citesDocument = (treatment: string) => prepared[treatment]?.evidence === true;
/** Whether a proposal is about this treatment's input, whatever its round. */
export const isProposalOf = (subject: string, treatment: string, input: Input) => {
  const own = prepared[treatment]?.subject(input);
  return own !== undefined && (own.endsWith(':') ? subject.startsWith(own) : subject === own);
};

/** What a person does about an item, in place or on the screen that does it. */
export type YearAction =
  | { kind: 'inventory' }
  | { kind: 'question'; question: AskInput }
  | { kind: 'proposal'; treatment: string; input: Input }
  | { kind: 'link'; section: Section; filters: Record<string, string | null> }
  /** The entries to reverse first, in this order, each from its own sheet. */
  | { kind: 'reversal'; entries: NamedEntry[] }
  /** The result is closed once nothing else may change it. */
  | { kind: 'waits' }
  /** The step has no form in this interface. */
  | { kind: 'missing'; label: string };

const isRecord = (value: unknown): value is Input =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** The first step of an item this person may take; null when it has none, or none is theirs. */
export function yearAction(step: YearStep, all: readonly YearStep[]): YearAction | null {
  let missing: YearAction | null = null;
  for (const next of step.next) {
    if (!next.allowed) continue;
    const { treatment, input, kind } = next.inputHint;
    if (next.operation === 'documents.record' && kind === 'inventory.list')
      return { kind: 'inventory' };
    if (next.operation === 'questions.ask') {
      const question = askInput(next.inputHint);
      if (question) {
        if (isStatedKind(question.kind) || answerVariants(question.kind, question.params))
          return { kind: 'question', question };
        missing ??= {
          kind: 'missing',
          label: questionLabels[question.kind] ?? 'Întrebare pentru o persoană',
        };
        continue;
      }
    }
    if (treatment === 'ledger.reverse' && Array.isArray(step.details.reverse))
      return { kind: 'reversal', entries: step.details.reverse as NamedEntry[] };
    // Nothing of these assets is left to book but what a person would answer for.
    if (treatment === 'inventory.differences' && step.id === 'inventory.differences|imputation')
      return { kind: 'missing', label: 'Imputarea lipsei' };
    const section = hasCollector(next) ? stepSection(next) : null;
    if (section) return { kind: 'link', section, filters: stepFilters(next) };
    if (next.operation === 'proposals.propose' && typeof treatment === 'string') {
      if (prepared[treatment] && isRecord(input)) {
        const blocked = all.some((other) => other.id !== step.id && other.severity === 'block');
        return treatment === 'year.closeResult' && blocked
          ? { kind: 'waits' }
          : { kind: 'proposal', treatment, input };
      }
      missing ??= { kind: 'missing', label: treatmentLabels[treatment] ?? 'Propunerea' };
    } else if (next.operation !== 'inventory.compare' && next.operation !== 'work.dispose') {
      const label = operationLabel(next.operation);
      if (label) missing ??= { kind: 'missing', label };
    }
  }
  return missing;
}

/** Whether the inventory found less cash than the books hold: who answers for it is asked. */
export const cashShortage = (step: YearStep) =>
  Array.isArray(step.details.differences) &&
  step.details.differences.some(
    (row: unknown) => isRecord(row) && row.kind === 'cash' && Number(row.found) < Number(row.book),
  );

/** What the inventory's differences ask of the person who prepares them, whichever finding they
 * start from, as one entry books them all: who bears missing cash, and which assets are a surplus. */
export type InventoryChoices = {
  shortage: boolean;
  surplus: { assetId: string; number: string }[];
  /** Nothing else is left to book: without a surplus named, there is no entry. */
  only: boolean;
};
export function inventoryChoices(steps: readonly YearStep[]): InventoryChoices {
  const differences = steps.filter(({ check }) => check === 'inventory.differences');
  return {
    shortage: differences.some(cashShortage),
    surplus: differences
      .filter(({ id }) => id === 'inventory.differences|surplus')
      .flatMap(({ details }) => details.assets as InventoryChoices['surplus']),
    only: !differences.some(({ id }) => id === 'inventory.differences|unbooked'),
  };
}

/** A finding of the year's close or reopening, as its preview keeps it. */
export type YearFinding = {
  code: string;
  severity: 'block' | 'warn';
  message: string;
  items?: string[];
};
type Preview = {
  findings?: YearFinding[];
  reason?: string;
  snapshot?: { accounts: number; items: number; assets: number };
};
export const previewOf = (request: ActionView) => (request.preview ?? {}) as Preview;
export const isRefused = (request: ActionView) =>
  (previewOf(request).findings ?? []).some(({ severity }) => severity === 'block');
/** What a close says beyond the review, whose items it repeats as `YEAR_END_*`. */
export const beyondReview = (request: ActionView) =>
  (previewOf(request).findings ?? []).filter(({ code }) => !code.startsWith('YEAR_END_'));

/** The reviewed action about this subject that waits for a decision or its execution: the last one
 * asked for, unless it was refused, rejected or carried out. */
export function waitingAction(
  actions: readonly ActionView[],
  about: Record<string, string>,
): ActionView | null {
  const last = actions.findLast(({ input }) =>
    Object.entries(about).every(([key, value]) => isRecord(input) && input[key] === value),
  );
  return last && ['requested', 'approved'].includes(last.status) && !isRefused(last) ? last : null;
}

/** Whether a request to close a year can no longer be approved as asked: its approval was refused as
 * outdated, or the year has since what a close refuses. */
export const isOutdated = (
  request: ActionView,
  {
    stale,
    monthsOpen,
    steps,
  }: { stale: string; monthsOpen: boolean; steps: readonly ReviewItem[] },
) => stale === request.id || monthsOpen || steps.some(({ severity }) => severity === 'block');

/** The share of the profit set aside is offered once the result is closed, and until it is booked
 * or the result leaves 121. */
export const offersReserve = ({ closing, items }: Pick<YearReview, 'closing' | 'items'>) =>
  !!closing.result &&
  !closing.legalReserve &&
  !closing.transfer &&
  !items.some(({ check }) => check === 'result');

/** The financial year after another: twelve months from the day after it, as `years.create` takes
 * it. */
export function followingYear(year: { to: string }) {
  const from = addDays(year.to as LocalDate, 1);
  const to = addDays(`${Number(from.slice(0, 4)) + 1}${from.slice(4)}` as LocalDate, -1);
  const [first, last] = [from.slice(0, 4), to.slice(0, 4)];
  return {
    kind: 'financial' as const,
    label: first === last ? first : `${first}-${last}`,
    from,
    to,
  };
}

/** What the year's lists leave out, as `inventory.compare` names it. */
export type InventoryGap = {
  code: string;
  message: string;
  asset?: { number: string; name: string };
  account?: { account: string; currency: string };
};
export type InventoryRead = { date: string; lists: string[]; gaps: InventoryGap[] };
export type AssetRow = {
  number: string;
  name: string;
  found: boolean | null;
  value: string | null;
  note?: string | null;
};
/** Cash counted or a bank's balance, by account and currency. */
export type MoneyRow = { account: string; currency: string; amount: string | null };
export type InventoryForm = { assets: AssetRow[]; cash: MoneyRow[]; bank: MoneyRow[] };
type Extra = Record<string, unknown>;
export type InventoryBody = {
  title: string;
  commission: { decision: string; decisionDate: string; members: string[] };
  assets: (AssetRow & { found: boolean })[] | null;
  cash: ({ account: string; currency: string; counted: string } & Extra)[] | null;
  bank: ({ account: string; currency: string; balance: string } & Extra)[] | null;
} & Extra;

/** The rows a list is written on: those of the list corrected, then what the books hold and it
 * leaves out. No amount and no finding is offered in advance: they are the signed list's. */
export function inventoryRows(
  gaps: readonly InventoryGap[],
  body: InventoryBody | null,
): InventoryForm {
  const accounts = gaps.flatMap(({ account }) => account ?? []);
  const open = (prefix: string): MoneyRow[] =>
    accounts
      .filter(({ account }) => account.startsWith(prefix))
      .map((row) => ({ ...row, amount: null }));
  return {
    assets: [
      ...(body?.assets ?? []),
      ...gaps.flatMap(({ asset }) => (asset ? [{ ...asset, found: null, value: null }] : [])),
    ],
    cash: [
      ...(body?.cash ?? []).map(({ account, currency, counted }) => ({
        account,
        currency,
        amount: counted,
      })),
      ...open('531'),
    ],
    bank: [
      ...(body?.bank ?? []).map(({ account, currency, balance }) => ({
        account,
        currency,
        amount: balance,
      })),
      ...open('512'),
    ],
  };
}

/** The list as `documents.record` takes it. What the form does not show of the list corrected (its
 * partners, its stock, an IBAN) stays as it was. */
export function inventoryBody(
  form: InventoryForm,
  commission: InventoryBody['commission'],
  company: { name: string; cui: string },
  date: string,
  previous: InventoryBody | null,
) {
  const row = (rows: readonly Extra[] | null | undefined, { account, currency }: MoneyRow) =>
    rows?.find((known) => known.account === account && known.currency === currency) ?? {};
  // A list of books that hold nothing still covers something: no fixed assets.
  const empty = !form.assets.length && !form.cash.length && !form.bank.length;
  const section = <T>(rows: T[], known: unknown) => (rows.length || known ? rows : null);
  return {
    title: 'Listă de inventariere',
    company: { name: company.name, taxId: company.cui },
    ...previous,
    date,
    commission,
    assets: section(
      form.assets.map((asset) => ({ ...asset, value: asset.found ? asset.value : null })),
      previous?.assets ?? empty,
    ),
    cash: section(
      form.cash.map((desk) => ({
        ...row(previous?.cash, desk),
        account: desk.account,
        currency: desk.currency,
        counted: desk.amount,
      })),
      previous?.cash,
    ),
    bank: section(
      form.bank.map((bank) => ({
        ...row(previous?.bank, bank),
        account: bank.account,
        currency: bank.currency,
        balance: bank.amount,
      })),
      previous?.bank,
    ),
  };
}
