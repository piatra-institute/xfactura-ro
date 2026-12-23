/*
 * The opening of a month's books: the closing balances of the D406 the company filed for the
 * month before, account by account, as the journal replay reads a filing's balances
 * (`run/opening.ts`). On a control account, each partner's balance opens as one item per invoice
 * SAGA leaves unpaid at the month's start, and what those items do not make up opens as one
 * unallocated item; every other balance opens as it is. Amounts stay exact decimals.
 */
import type { D406Filed, D406FiledAccount } from 'xfactura-core/ro/saft/read';
import { add, amount, delta } from '../compare/decimal';
import { comparePaths } from '../corpus/files';
import { outsideDoubleEntry, type OpeningBalance } from '../run/opening';
import type { AccountTarget, ReplayMapping } from '../run/view';
import type { BalanceCode, OpeningCode, SagaBalanceCode } from './outcomes';

/** A balance debit-positive, or null when the filing states neither side. */
export function netBalance(debit: string | undefined, credit: string | undefined): string | null {
  if (debit === undefined && credit === undefined) return null;
  const d = amount(debit ?? '0');
  const c = amount(credit ?? '0');
  return d === null || c === null ? null : delta(d, c);
}

/** A filed account's closing balance, debit positive; null when it states none. */
export const closingOf = (account: { closingDebit?: string; closingCredit?: string }) =>
  netBalance(account.closingDebit, account.closingCredit);
const closing = closingOf;

/** The D406 accounts that are a SAGA account: the same code, or its digits without the dots, as
 * the mapping proposer matches SAGA's partner accounts. */
export function filedAccounts(filed: D406Filed, code: string): D406FiledAccount[] {
  const digits = code.replaceAll('.', '');
  return filed.masterFiles.accounts.filter((item) => item.id === code || item.id === digits);
}

/** The filing's account a SAGA account is part of when the filing does not hold the account
 * itself: the longest filed code whose digits begin the account's digits. */
export function filedAncestor(filed: D406Filed, code: string): D406FiledAccount | null {
  const digits = code.replaceAll('.', '');
  const found = filed.masterFiles.accounts
    .filter(
      (item) =>
        item.id && /^\d+$/.test(item.id) && digits.startsWith(item.id) && item.id !== digits,
    )
    .sort((a, b) => b.id!.length - a.id!.length);
  return found.length && (found.length === 1 || found[0]!.id!.length > found[1]!.id!.length)
    ? found[0]!
    : null;
}

/** The SAGA accounts a filed account holds: CONTURI's codes whose digits begin with it, but it
 * and any code another one is an analytic of (only the accounts SAGA books on). */
export function sagaLeaves(chart: Iterable<string>, filedId: string): string[] {
  const codes = [...chart].filter(
    (code) => code !== filedId && code.replaceAll('.', '').startsWith(filedId),
  );
  return codes
    .filter(
      (code) =>
        !codes.some(
          (other) =>
            other !== code &&
            (other.startsWith(`${code}.`) ||
              (!code.includes('.') && other.length > code.length && other.startsWith(code))),
        ),
    )
    .sort(comparePaths);
}

/** A treasury account (a bank, 512x, or a cash desk, 531x) by its digits. */
export const isTreasury = (code: string) => /^(512|531)/.test(code.replaceAll('.', ''));

/** What a filed account is read through: the mapping's view, SAGA's chart (CONTURI's names, by
 * code) and the filed accounts whose mapping a blocker names (`unsettled`, by filed id). */
export type FiledLinks = {
  view: ReplayMapping;
  chart: ReadonlyMap<string, string | undefined>;
  unsettled: ReadonlySet<string>;
};

/**
 * The SAGA account the opening books a filed account's balance on: for an account without
 * partners that the mapping maps to a synthetic, the one CONTURI analytic of it that is the filed
 * account (the same code, or its digits without the dots), else the account the mapping maps it
 * to. `matches` counts the CONTURI analytics that are the filed account; `conflict` names the one
 * that is, when the mapping maps the filed account to another analytic (a person's decision is
 * never replaced).
 */
export function openingAccountOf(
  id: string,
  target: AccountTarget,
  chart: ReadonlyMap<string, string | undefined>,
): {
  code: string;
  analytic?: { code: string; name: string };
  matches: number;
  conflict?: string;
} {
  if (target.controlKind) return { code: target.code, matches: 0 };
  const synthetic = target.code.split('.')[0]!;
  const candidates = [...chart.keys()].filter(
    (code) =>
      code.includes('.') &&
      code.split('.')[0] === synthetic &&
      (code === id || code.replaceAll('.', '') === id) &&
      (chart.get(code)?.trim().length ?? 0) >= 2,
  );
  const other = candidates.length === 1 && candidates[0] !== target.code;
  if (other && target.code.includes('.'))
    return { code: target.code, matches: candidates.length, conflict: candidates[0]! };
  const analytic = other
    ? { code: candidates[0]!, name: chart.get(candidates[0]!)!.trim().slice(0, 300) }
    : undefined;
  return {
    code: analytic?.code ?? target.code,
    ...(analytic ? { analytic } : {}),
    matches: candidates.length,
  };
}

/**
 * The filed accounts that are a SAGA account, read through the mapping: those whose balance the
 * opening books on it (`openingAccountOf`); when the mapping books none there, the filed accounts
 * the mapping leaves unresolved whose id is the account's code or its digits. The opening and the
 * statements read filed balances only through this, so they cannot disagree.
 */
export function filedLinks(
  filed: D406Filed,
  code: string,
  links: FiledLinks,
): { account: D406FiledAccount; mapped: boolean }[] {
  const mapped = filed.masterFiles.accounts.filter((account) => {
    const target = account.id ? links.view.account(account.id) : undefined;
    return target !== undefined && openingAccountOf(account.id!, target, links.chart).code === code;
  });
  if (mapped.length) return mapped.map((account) => ({ account, mapped: true }));
  return filedAccounts(filed, code)
    .filter((account) => !links.view.account(account.id))
    .map((account) => ({ account, mapped: false }));
}

/**
 * A SAGA account's closing balance in a filing, read through the mapping: the sum of the closing
 * balances of the filed accounts that are it (`filedLinks`), or why it cannot be read; null when
 * no filed account is it.
 */
export function filedBalance(
  filed: D406Filed,
  code: string,
  links: FiledLinks,
): { net: string; sources: string[] } | { code: BalanceCode } | null {
  const found = filedLinks(filed, code, links);
  if (!found.length) return null;
  if (found.some((link) => !link.mapped)) return { code: 'FILED_MAPPING_UNRESOLVED' };
  if (found.some((link) => links.unsettled.has(link.account.id!)))
    return { code: 'FILED_MAPPING_UNCONFIRMED' };
  let net = '0';
  for (const link of found) {
    const value = closing(link.account);
    if (value === null) return { code: 'FILED_BALANCE_UNSTATED' };
    net = add(net, value)!;
  }
  return { net, sources: found.map((link) => link.account.id!).sort(comparePaths) };
}

/**
 * The filed accounts an earlier invoice's partner account is, and the mapping's target of them:
 * the analytic itself (SAGA's partner account, by its code or its digits, as the mapping proposer
 * matches it), or else the filed accounts the mapping books on its synthetic; no target when they
 * map to more than one account.
 */
export function partnerAccountTarget(
  filed: D406Filed,
  code: string | null,
  links: FiledLinks,
): { filed: D406FiledAccount[]; target: AccountTarget | undefined } {
  const own = code ? filedAccounts(filed, code) : [];
  const found =
    own.length || !code
      ? own
      : filedLinks(filed, code.split('.')[0]!, links).map((link) => link.account);
  const targets = new Set(found.map((account) => links.view.account(account.id)?.code));
  return {
    filed: found,
    target: found.length && targets.size === 1 ? links.view.account(found[0]!.id!) : undefined,
  };
}

/** SAGA's balances of the accounts under a filed treasury synthetic on a date, when they add up
 * to the filed balance, or why each is not used. */
export type SagaSplit =
  | { ok: true; parts: { code: string; net: string }[] }
  | { ok: false; leaves: { code: string; why: SagaBalanceCode }[] };

/** Where a bank statement's balances come from, or why there are none. */
export type StatementBalances = {
  opening: string | null;
  closing: string | null;
  balances: { source: 'filed'; accounts: string[] } | { source: 'saga'; synthetic: string } | null;
  refusal: { code: BalanceCode; date: string | null } | null;
};

/**
 * A bank account's balances at the month's start and end: the filed accounts that are it, read
 * through the mapping in both filings; else, when neither filing holds it, SAGA's own balance of
 * it under the one synthetic both filings hold over it (`split`, on the filing's balance and
 * date), when SAGA's accounts under it add up to the filed one on both dates.
 */
export function statementBalances(input: {
  previous: D406Filed;
  current: D406Filed;
  account: string;
  links: FiledLinks;
  dates: { start: string; end: string };
  split: (filedId: string, balance: string, date: string) => SagaSplit | undefined;
}): StatementBalances {
  const { previous, current, account, links, dates } = input;
  const none: StatementBalances = { opening: null, closing: null, balances: null, refusal: null };
  const before = filedBalance(previous, account, links);
  const after = filedBalance(current, account, links);
  if (before && after) {
    if ('net' in before && 'net' in after)
      return {
        opening: before.net,
        closing: after.net,
        balances: {
          source: 'filed',
          accounts: [...new Set([...before.sources, ...after.sources])].sort(comparePaths),
        },
        refusal: null,
      };
    return {
      ...none,
      refusal:
        'code' in before
          ? { code: before.code, date: dates.start }
          : { code: (after as { code: BalanceCode }).code, date: dates.end },
    };
  }
  if (before || after)
    return {
      ...none,
      refusal: { code: 'FILED_ACCOUNT_ONE_FILING', date: before ? dates.end : dates.start },
    };
  // No filed account is it: the filings hold only the synthetic. SAGA's balance of the account at
  // both dates, when SAGA's accounts under the synthetic add up to the filed one at both.
  const synthetic = filedAncestor(previous, account);
  const later = filedAncestor(current, account);
  const beforeNet = synthetic && closingOf(synthetic);
  const afterNet = later && closingOf(later);
  if (!(synthetic && later && synthetic.id === later.id && beforeNet && afterNet))
    return { ...none, refusal: { code: 'SAGA_SYNTHETIC_UNFILED', date: null } };
  /** The account's own balance on the date, or why there is none. */
  const own = (split: SagaSplit | undefined): { net: string } | { why: SagaBalanceCode } => {
    if (split?.ok) {
      const part = split.parts.find((item) => item.code === account);
      if (part) return { net: part.net };
    } else {
      const leaf = split?.leaves.find((item) => item.code === account);
      if (leaf) return { why: leaf.why };
    }
    return { why: 'SAGA_OPENING_MISSING' };
  };
  const opened = own(input.split(synthetic.id!, beforeNet, dates.start));
  const closed = own(input.split(later.id!, afterNet, dates.end));
  if ('net' in opened && 'net' in closed)
    return {
      opening: opened.net,
      closing: closed.net,
      balances: { source: 'saga', synthetic: synthetic.id! },
      refusal: null,
    };
  return {
    ...none,
    refusal:
      'why' in opened
        ? { code: opened.why, date: dates.start }
        : { code: (closed as { why: SagaBalanceCode }).why, date: dates.end },
  };
}

/** A balance the opening carries: on an engine account and, on a control account, a party of
 * the mapping (its key). */
export type OpeningTarget = {
  account: string;
  party?: string;
  net: string;
  tax: boolean;
  sourceAccount: string;
  /** The CONTURI analytic the balance opens on instead of the mapping's synthetic. */
  analytic?: { code: string; name: string };
  /** SAGA's own balance of the account, checked against the filed synthetic it is part of. */
  saga?: true;
};

/**
 * The previous month's closing balances as the opening carries them. A control account's balance
 * goes to its partners when their closing balances add up to it, otherwise to the party the
 * mapping binds the account to. The month's books keep SAGA's own accounts, so a balance the
 * mapping puts on a synthetic opens on the one CONTURI analytic of it that is the filed account,
 * when there is one. Off-balance and management accounts, which no balanced entry carries, are
 * counted apart, as are accounts that state no closing balance.
 */
export function openingTargets(
  filed: D406Filed,
  view: ReplayMapping,
  chart: ReadonlyMap<string, string | undefined>,
  /** A treasury synthetic's balance as SAGA's own accounts under it hold it, when they add up to
   * the filed balance; null when they do not; undefined when SAGA has no accounts under it. */
  split: (id: string, balance: string) => { code: string; net: string }[] | null | undefined = () =>
    undefined,
):
  | {
      targets: OpeningTarget[];
      outside: number;
      unknown: number;
      /** Treasury synthetics whose balance SAGA's accounts do not make up: opened on the synthetic. */
      unsplit: number;
      /** Filed accounts the mapping maps to an analytic another CONTURI analytic is by its digits. */
      conflicts: number;
      /** Filed partners stating no closing balance, read as zero. */
      partnersUnstated: number;
    }
  | { code: OpeningCode } {
  const merged = new Map<string, OpeningTarget>();
  let outside = 0;
  let unknown = 0;
  let unsplit = 0;
  let conflicts = 0;
  let partnersUnstated = 0;
  const put = (target: OpeningTarget) => {
    const key = JSON.stringify([target.account, target.party ?? null]);
    const current = merged.get(key);
    if (current) current.net = add(current.net, target.net)!;
    else merged.set(key, target);
  };
  const partners = [
    ...filed.masterFiles.customers.map((record) => ({ record, role: 'customer' as const })),
    ...filed.masterFiles.suppliers.map((record) => ({ record, role: 'supplier' as const })),
  ];
  for (const account of filed.masterFiles.accounts) {
    const id = account.id ?? '';
    const balance = closing(account);
    if (balance === null) {
      unknown++;
      continue;
    }
    if (balance === '0') continue;
    const target = view.account(id);
    if (!target && isTreasury(id)) {
      // A bank or cash synthetic the mapping cannot post to (531): SAGA's accounts under it.
      const parts = split(id, balance);
      if (parts) {
        for (const part of parts) {
          const name = chart.get(part.code)?.trim().slice(0, 300);
          put({
            account: part.code,
            net: part.net,
            tax: false,
            sourceAccount: id,
            saga: true,
            ...(part.code.includes('.') && name ? { analytic: { code: part.code, name } } : {}),
          });
        }
        continue;
      }
    }
    if (!target) return { code: 'OPENING_ACCOUNT_UNMAPPED' };
    if (outsideDoubleEntry(target.code)) {
      outside++;
      continue;
    }
    const kind = target.controlKind;
    if (!kind || kind === 'tax' || kind === 'retail') {
      const { analytic, matches, conflict } = openingAccountOf(id, target, chart);
      if (conflict) conflicts++;
      // A bank or cash synthetic the filing holds alone, which the mapping maps to a synthetic:
      // SAGA's accounts under it, each with SAGA's own balance, when they add up to the filed one.
      const parts =
        !kind && !analytic && !matches && !target.code.includes('.') && isTreasury(id)
          ? split(id, balance)
          : undefined;
      if (parts === null) unsplit++;
      if (parts) {
        for (const part of parts) {
          const name = chart.get(part.code)?.trim().slice(0, 300);
          put({
            account: part.code,
            net: part.net,
            tax: false,
            sourceAccount: id,
            saga: true,
            ...(part.code.includes('.') && name ? { analytic: { code: part.code, name } } : {}),
          });
        }
        continue;
      }
      put({
        account: analytic?.code ?? target.code,
        net: balance,
        tax: kind === 'tax',
        sourceAccount: id,
        ...(analytic ? { analytic } : {}),
      });
      continue;
    }
    const own = partners
      .filter(({ record }) => record.account === id)
      .map(({ record, role }) => {
        const net = closing(record);
        if (net === null) partnersUnstated++;
        return {
          party: record.id ? view.partyOf({ origin: 'd406', role, id: record.id }) : undefined,
          net: net ?? '0',
        };
      })
      .filter((item) => item.net !== '0');
    const total = own.reduce((sum, item) => add(sum, item.net)!, '0');
    if (own.length && total === balance && own.every((item) => item.party)) {
      for (const item of own)
        put({
          account: target.code,
          party: item.party!,
          net: item.net,
          tax: false,
          sourceAccount: id,
        });
      continue;
    }
    const binding = target.party;
    const party =
      binding?.kind === 'source'
        ? view.partyOf(binding.source)
        : binding?.kind === 'placeholder'
          ? view.placeholderParty(binding.key)
          : undefined;
    if (!party) return { code: 'OPENING_PARTY_UNKNOWN' };
    put({ account: target.code, party, net: balance, tax: false, sourceAccount: id });
  }
  return {
    targets: [...merged.values()].filter((item) => item.net !== '0'),
    outside,
    unknown,
    unsplit,
    conflicts,
    partnersUnstated,
  };
}

/** An invoice SAGA leaves unpaid at the month's start, as an item of the opening. */
export type UnpaidItem = {
  key: string;
  account: string;
  partyId: string;
  /** The party whose filed balance holds the item, when it is not the item's own: an individual
   * without an identifier, a party of one invoice, filed with the others under one partner. */
  balanceParty?: string;
  /** Debit-positive: what the customer owes, or minus what the company owes the supplier. */
  net: string;
  dueDate?: string;
  documentId?: string;
  /** The invoice's date, which orders the partner's invoices under `oldest-first`. */
  date?: string;
};

/** How a partner whose unpaid invoices exceed its filed balance opens (`openingImputation`). */
export type OpeningImputation = 'oldest-first';

/**
 * Under `oldest-first`: the partner's newest invoices its balance covers, newest first while
 * their sum stays within it, the payments read as having paid the older ones (`imputed`); null
 * when it covers not even the newest, or an invoice is undated or on the account's other side.
 */
function covered(own: readonly UnpaidItem[], net: string, normal: 'D' | 'C') {
  const onNormal = (value: string) => value !== '0' && value.startsWith('-') === (normal === 'C');
  if (own.some((item) => !item.date || !onNormal(item.net))) return null;
  const newestFirst = [...own].sort(
    (a, b) => comparePaths(b.date!, a.date!) || comparePaths(b.key, a.key),
  );
  const kept: UnpaidItem[] = [];
  let sum = '0';
  for (const item of newestFirst) {
    const next = add(sum, item.net)!;
    const left = delta(net, next)!;
    if (left !== '0' && !onNormal(left)) break;
    sum = next;
    kept.push(item);
  }
  if (!kept.length) return null;
  return {
    kept: own.filter((item) => kept.includes(item)),
    imputed: own.filter((item) => !kept.includes(item)),
    rest: delta(net, sum)!,
  };
}

/** One line of the opening, debit-positive: a balance, an invoice's item or what a partner's
 * items do not make up. */
export type OpeningLine = OpeningBalance & {
  item: UnpaidItem | 'unallocated' | null;
  saga?: true;
  /** The whole balance of a partner whose invoices exceed it, opened without them. */
  conflict?: true;
};

/**
 * The opening's lines: each balance as it is, but a customer's or a supplier's (`invoiced` gives
 * the account's normal side): one line per unpaid invoice of the partner, and one for the
 * difference between the partner's balance and those invoices. When the invoices exceed the
 * balance, the difference would fall on the account's other side (an advance no one paid): the
 * partner then opens at its balance alone, and its invoices are `conflicted`; under
 * `oldest-first` it opens with items for its newest invoices the balance covers, and the older
 * ones are `imputed` paid. `partyOf` turns a mapping party key into the party's id.
 */
export function openingLines(
  targets: readonly OpeningTarget[],
  items: readonly UnpaidItem[],
  partyOf: (key: string) => string | undefined,
  invoiced: (account: string) => 'D' | 'C' | null,
  imputation?: OpeningImputation,
):
  | { lines: OpeningLine[]; conflicted: UnpaidItem[]; imputed: UnpaidItem[] }
  | { code: OpeningCode } {
  const lines: OpeningLine[] = [];
  const groups = new Map<string, { account: string; partyId: string; net: string }>();
  const order: string[] = [];
  const groupKey = (account: string, partyId: string) => JSON.stringify([account, partyId]);
  for (const target of targets) {
    if (target.party === undefined) {
      lines.push({
        account: target.account,
        net: target.net,
        tax: target.tax,
        sourceAccounts: [target.sourceAccount],
        item: null,
        ...(target.saga ? { saga: true as const } : {}),
      });
      continue;
    }
    const partyId = partyOf(target.party);
    if (!partyId) return { code: 'OPENING_PARTY_UNAVAILABLE' };
    const key = groupKey(target.account, partyId);
    const group = groups.get(key);
    if (group) group.net = add(group.net, target.net)!;
    else {
      groups.set(key, { account: target.account, partyId, net: target.net });
      order.push(key);
    }
  }
  const byGroup = new Map<string, UnpaidItem[]>();
  for (const item of [...items].sort((a, b) => comparePaths(a.key, b.key))) {
    const owner = item.balanceParty ?? item.partyId;
    const key = groupKey(item.account, owner);
    if (!groups.has(key)) {
      groups.set(key, { account: item.account, partyId: owner, net: '0' });
      order.push(key);
    }
    byGroup.set(key, [...(byGroup.get(key) ?? []), item]);
  }
  const conflicted: UnpaidItem[] = [];
  const imputed: UnpaidItem[] = [];
  for (const key of order) {
    const group = groups.get(key)!;
    let own = byGroup.get(key) ?? [];
    const normal = invoiced(group.account);
    let rest = own.reduce((sum, item) => delta(sum, item.net), group.net);
    const exceeds = () =>
      normal !== null &&
      own.length > 0 &&
      rest !== '0' &&
      rest.startsWith('-') === (normal === 'D');
    const imputing = exceeds() && imputation === 'oldest-first' && covered(own, group.net, normal!);
    if (imputing) {
      own = imputing.kept;
      rest = imputing.rest;
      imputed.push(...imputing.imputed);
    }
    if (exceeds()) {
      conflicted.push(...own);
      if (group.net !== '0')
        lines.push({
          account: group.account,
          party: group.partyId,
          net: group.net,
          tax: false,
          sourceAccounts: [],
          item: 'unallocated',
          conflict: true,
        });
      continue;
    }
    for (const item of own) {
      lines.push({
        account: group.account,
        party: item.partyId,
        net: item.net,
        tax: false,
        sourceAccounts: [],
        item,
      });
    }
    if (rest !== '0')
      lines.push({
        account: group.account,
        party: group.partyId,
        net: rest,
        tax: false,
        sourceAccounts: [],
        item: normal ? 'unallocated' : null,
      });
  }
  return { lines, conflicted, imputed };
}
