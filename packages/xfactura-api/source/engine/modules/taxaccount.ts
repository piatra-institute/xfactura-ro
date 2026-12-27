import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { requireCondition } from 'xfactura-core/errors';
import { hashOf } from 'xfactura-core/hash';
import type { JsonValue, OpenItemState, ReadSetEntry } from 'xfactura-core/kernel';
import { formatMoney, LEDGER_CURRENCY } from 'xfactura-core/money';
import type { RuleContext } from 'xfactura-core/rules';
import { RuleGapError } from 'xfactura-core/rules';
import {
  claimPeriod,
  isGeneralOpening,
  isItemizedOpening,
  isUnitemizedOpening,
  isUnionScheme,
  obligationOf,
  outsideTaxAccount,
  parseTag,
  reconcileStatement,
  taxDocumentKinds,
  taxOpeningQuestion,
  taxOpeningTreatment,
  taxTypes,
  excessType,
  isUndistributed,
  leiText,
  taxTypeLabels,
  type BookPosition,
  type ObligationCatalogue,
  type StatementObligation,
  type TaxAccounts,
  type TaxStatementDocument,
  type TaxType,
} from 'xfactura-core/ro/taxaccount';
import { isLocalDate, type LocalDate } from 'xfactura-core/time';
import {
  amountLabel,
  causeFromQuestion,
  dateLabel,
  idLabel,
  periodLabel,
  textLabel,
  treatmentName,
} from '../kernel/work-names';
import { closingMessage, closingQuestion } from 'xfactura-core/ro/treatments/mixed-closing';
import type { Transaction } from '../db/database';
import {
  artifactEvents,
  artifacts,
  documentLinks,
  documents,
  entries,
  lines,
  openItems,
  parties,
  proposals,
} from '../db/schema';
import type { Actor, Commands } from '../kernel/commands';
import { entryStands, paidTo } from '../kernel/ledger';
import { closedMonths, type CloseCheck } from '../kernel/periods';
import type { TaxAccountWorkItem, WorkStep } from '../kernel/work';
import type { UnstatedTaxNote } from './d100';
import { mixedClosings } from '../kernel/state';
import { standing } from './questions';

/*
 * The tax account (T2, core ro/taxaccount): what the books owe the state and are owed by it, per
 * obligation and period, on any day; ANAF's statement of the taxpayer's account compared with
 * them; and what the worklist and the month close show of it.
 */

const day = z.string().refine((value): boolean => isLocalDate(value), 'Dată invalidă.');
export const reconcileInput = z
  .object({
    /** The statement (`tax.statement`); the latest recorded one when not given. */
    documentId: z.uuid().optional(),
    /** The tax authority; every public institution holding tax items when not given. */
    authorityId: z.uuid().optional(),
  })
  .strict();
export const positionInput = z
  .object({
    authorityId: z.uuid().optional(),
    /** The day the position is at; today when not given. */
    date: day.optional(),
  })
  .strict();

const lei = (bani: bigint) => formatMoney(bani, 'RON');

interface HeldItem extends OpenItemState {
  /** The posted lines on or before the day asked. */
  asOf: bigint;
  /** Every posted line, whatever its date. */
  current: bigint;
  /** The posted lines of opening entries alone: for a balance the general opening carried, what
   * no itemization took, settled since or not. */
  opened: bigint;
}

/** Every tax item of the authorities (public institutions), with its balance on a day and
 * what opened it. */
async function heldItems(
  tx: Transaction,
  companyId: string,
  asOf: LocalDate,
  authorityId?: string,
): Promise<HeldItem[]> {
  const rows = await tx
    .select({
      item: openItems,
      treatmentId: proposals.treatmentId,
      subject: proposals.subjectKey,
      openedOn: entries.date,
      tag: sql<string | null>`(select l.item from ${lines} l
        where l.company_id = ${openItems.companyId} and l.entry_id = ${openItems.originEntryId}
          and l.open_item_id = ${openItems.id} order by l.line_no limit 1)`,
      paidTo,
      balance: sql<bigint>`coalesce((select sum(case b.side when 'D' then 1 else -1 end * b.bani)
        from ${lines} b join ${entries} be on be.company_id = b.company_id and be.id = b.entry_id
        where b.company_id = ${openItems.companyId} and b.open_item_id = ${openItems.id}
          and be.date <= ${asOf}), 0)`.mapWith(BigInt),
      minor: sql<bigint>`coalesce((select sum(case f.side when 'D' then 1 else -1 end
          * coalesce(f.currency_minor, f.bani))
        from ${lines} f join ${entries} fe on fe.company_id = f.company_id and fe.id = f.entry_id
        where f.company_id = ${openItems.companyId} and f.open_item_id = ${openItems.id}
          and fe.date <= ${asOf}), 0)`.mapWith(BigInt),
      current: sql<bigint>`coalesce((select sum(case c.side when 'D' then 1 else -1 end * c.bani)
        from ${lines} c where c.company_id = ${openItems.companyId}
          and c.open_item_id = ${openItems.id}), 0)`.mapWith(BigInt),
      opened: sql<bigint>`coalesce((select sum(case o.side when 'D' then 1 else -1 end * o.bani)
        from ${lines} o join ${entries} oe on oe.company_id = o.company_id and oe.id = o.entry_id
        where o.company_id = ${openItems.companyId} and o.open_item_id = ${openItems.id}
          and oe.journal_code = 'DESCHIDERE'), 0)`.mapWith(BigInt),
      movements:
        sql<number>`(select count(*) from ${lines} m where m.company_id = ${openItems.companyId}
        and m.open_item_id = ${openItems.id})`.mapWith(Number),
    })
    .from(openItems)
    .innerJoin(
      parties,
      and(eq(parties.companyId, openItems.companyId), eq(parties.id, openItems.partyId)),
    )
    .innerJoin(
      entries,
      and(eq(entries.companyId, openItems.companyId), eq(entries.id, openItems.originEntryId)),
    )
    .innerJoin(
      proposals,
      and(eq(proposals.companyId, entries.companyId), eq(proposals.id, entries.proposalId)),
    )
    .where(
      and(
        eq(openItems.companyId, companyId),
        eq(parties.kind, 'ro_public_institution'),
        inArray(openItems.kind, ['tax.payable', 'tax.receivable']),
        sql`${entries.date} <= ${asOf}`,
        ...(authorityId ? [eq(openItems.partyId, authorityId)] : []),
      ),
    )
    .orderBy(asc(openItems.id));
  return rows.map((row) => ({
    id: row.item.id,
    kind: row.item.kind as OpenItemState['kind'],
    controlAccount: row.item.controlAccount,
    partyId: row.item.partyId,
    currency: row.item.currency,
    normalSide: row.item.normalSide,
    mayReverse: row.item.mayReverse,
    // Classified on the balance of the day asked.
    balanceBani: row.balance,
    balanceMinor: row.item.currency === LEDGER_CURRENCY ? row.balance : row.minor,
    documentId: row.item.documentId,
    dueDate: row.item.dueDate as LocalDate | null,
    originEntryId: row.item.originEntryId,
    movements: row.movements,
    origin: {
      treatmentId: row.treatmentId,
      subject: row.subject,
      date: row.openedOn as LocalDate,
      tag: row.tag,
      ...(row.paidTo ? { paidTo: row.paidTo } : {}),
    },
    asOf: row.balance,
    current: row.current,
    opened: row.opened,
  }));
}

function taxRules(rules: RuleContext, date: LocalDate) {
  return {
    catalogue: rules.param<ObligationCatalogue>('ro.taxaccount.obligations', 'payment_date', date),
    accounts: rules.param<TaxAccounts>(
      'ro.taxaccount.accounts',
      'accounting_transaction_date',
      date,
    ),
  };
}

/** What the books hold for each obligation, kind and period on a day: positive owed by the
 * company, negative owed to it. ANAF's statement is of the domestic account in lei, so what is
 * owed outside it (`outsideTaxAccount`) is not compared. */
export function positionsOf(
  items: readonly HeldItem[],
  rules: RuleContext,
  date: LocalDate,
): BookPosition[] {
  const { catalogue, accounts } = taxRules(rules, date);
  const positions = new Map<string, BookPosition>();
  for (const item of items) {
    if (item.asOf === 0n || outsideTaxAccount(item)) continue;
    const account = item.controlAccount.split('.')[0]!;
    let obligation: StatementObligation;
    let kind: 'principal' | 'accessory' = 'principal';
    let period: string | null;
    if (item.kind === 'tax.receivable') {
      // A sum paid in excess into a tax's own account stands on that tax, as ANAF keeps it.
      obligation = accounts.refundable.includes(account)
        ? 'vat_refund'
        : (excessType(item) ?? 'undistributed');
      period = obligation === 'vat_refund' ? claimPeriod(item) : null;
    } else {
      const known = obligationOf(item, catalogue, accounts, rules);
      obligation =
        known.type === 'fine'
          ? 'fine'
          : (taxTypes as readonly string[]).includes(known.type)
            ? (known.type as StatementObligation)
            : 'other';
      kind = known.category === 'accessory' ? 'accessory' : 'principal';
      period = known.period;
    }
    const key = `${obligation}|${kind}|${period ?? ''}`;
    const position = positions.get(key) ?? { obligation, kind, period, items: [] };
    // A payable's balance is credit: owed by the company.
    position.items.push({ openItem: item.id, account, period, balance: -item.asOf });
    positions.set(key, position);
  }
  return [...positions.values()];
}

/** The latest statement of the account recorded, not superseded. */
async function latestStatement(tx: Transaction, companyId: string, documentId?: string) {
  const rows = await tx
    .select()
    .from(documents)
    .where(
      and(
        eq(documents.companyId, companyId),
        eq(documents.kind, taxDocumentKinds.statement),
        ...(documentId ? [eq(documents.id, documentId)] : []),
        sql`not exists (select 1 from ${documentLinks} s where s.company_id = ${documents.companyId}
          and s.to_id = ${documents.id} and s.kind = 'supersedes')`,
      ),
    )
    .orderBy(desc(documents.docDate), desc(documents.createdAt))
    .limit(1);
  return rows[0];
}

/** The statement against the books on its day. */
export async function reconciliation(
  tx: Transaction,
  companyId: string,
  rules: RuleContext,
  input: z.infer<typeof reconcileInput> = {},
) {
  const document = await latestStatement(tx, companyId, input.documentId);
  if (!document) return null;
  const statement = JSON.parse(document.body) as TaxStatementDocument;
  const asOf = statement.asOf as LocalDate;
  const items = await heldItems(tx, companyId, asOf, input.authorityId);
  const rows = reconcileStatement(
    statement,
    positionsOf(items, rules, asOf),
    taxRules(rules, asOf).catalogue,
  );
  return { document, statement, asOf, rows };
}

/** The tax account's reads: the statement against the books, and the position on a day. */
export class TaxAccount {
  constructor(
    private readonly commands: Commands,
    private readonly ruleContext: (tx: Transaction, companyId: string) => Promise<RuleContext>,
    private readonly clock: () => number = Date.now,
  ) {}

  reconcile(actor: Actor, input: z.infer<typeof reconcileInput>) {
    return this.commands.read(actor, 'taxaccount.reconcile', async (tx) => {
      const result = await reconciliation(
        tx,
        actor.companyId,
        await this.ruleContext(tx, actor.companyId),
        input,
      );
      requireCondition(
        result,
        'NOT_FOUND',
        'Nu este înregistrată nicio fișă pe plătitor (documents.record, tipul tax.statement).',
        404,
      );
      const differing = result.rows.filter((row) => !row.matched);
      return {
        documentId: result.document.id,
        asOf: result.asOf,
        source: result.statement.source,
        matched: differing.length === 0,
        differences: differing.length,
        items: result.rows,
        next: null,
      };
    });
  }

  position(actor: Actor, input: z.infer<typeof positionInput>) {
    return this.commands.read(actor, 'taxaccount.position', async (tx) => {
      const date = (input.date ?? new Date(this.clock()).toISOString().slice(0, 10)) as LocalDate;
      const rules = await this.ruleContext(tx, actor.companyId);
      const rows = await taxPosition(tx, actor.companyId, date, rules, input.authorityId);
      return {
        date,
        items: rows.map(({ bani, ...row }) => ({ ...row, balance: lei(bani) })),
        next: null,
        clauses: positionClauses,
      };
    });
  }
}

/** The clauses `taxaccount.position` reads the obligations by. */
export const positionClauses = [
  'L207/2015:art.163(2)-(5)',
  'OPANAF551/2021:anexa',
  'L207/2015:art.165(1),(3)',
];

/** The quarter a Union scheme return due on a day of the next month is for. */
const quarterBefore = (due: LocalDate) => {
  const [year, month] = due.split('-').map(Number) as [number, number];
  return month === 1 ? `${year - 1}-Q4` : `${year}-Q${Math.ceil((month - 1) / 3)}`;
};

/**
 * What the company owes the state and is owed by it on a day, per open item: an obligation's
 * type, period, budget, category and due date by the rules (`obligationOf`), or a claim (a
 * refund, a payment not yet distributed); `bani` positive owed by the company to the state on an
 * obligation, by the state on a claim. The consumer states' VAT under the Union scheme is an
 * obligation of its own (`oss`), by quarter, paid in euro to a special account (art. 315 alin.
 * (12)–(13)): its euro amount when the item is held in euro, otherwise the return converts it.
 * Refused with the rule gap when a rule it reads is missing.
 */
export async function taxPosition(
  tx: Transaction,
  companyId: string,
  date: LocalDate,
  rules: RuleContext,
  authorityId?: string,
) {
  const items = await heldItems(tx, companyId, date, authorityId);
  const { catalogue, accounts } = taxRules(rules, date);
  return items
    .filter((item) => item.asOf !== 0n)
    .map((item) => {
      // How the opening brought it in, for an item the opening opened: by obligation and period,
      // or as a balance nobody itemized.
      const opening = isGeneralOpening(item)
        ? ('unitemized' as const)
        : isItemizedOpening(item)
          ? ('itemized' as const)
          : null;
      const inCurrency =
        item.currency === LEDGER_CURRENCY ? null : formatMoney(-item.balanceMinor, item.currency);
      if (isUnionScheme(item))
        return {
          openItem: item.id,
          authorityId: item.partyId,
          account: item.controlAccount,
          claim: false,
          type: 'oss',
          period: item.dueDate && quarterBefore(item.dueDate),
          budget: null,
          category: null,
          due: item.dueDate,
          singleAccount: false,
          designatable: false,
          currency: 'EUR',
          balanceCurrency: item.currency === 'EUR' ? inCurrency : null,
          opening,
          bani: -item.asOf,
        };
      if (item.kind === 'tax.receivable') {
        const excess = excessType(item);
        const undistributed = isUndistributed(item);
        return {
          openItem: item.id,
          authorityId: item.partyId,
          account: item.controlAccount,
          claim: true,
          type: excess
            ? 'excess'
            : undistributed
              ? 'undistributed'
              : item.controlAccount.split('.')[0] === accounts.undistributed
                ? 'other'
                : 'refundable',
          // What a distribution (`tax.distribute`) takes it as: a sum of the single account, or
          // the type it was paid in excess for.
          ...(excess || undistributed ? { distributes: excess ?? ('single' as const) } : {}),
          period: claimPeriod(item),
          budget: null,
          category: null,
          due: null,
          singleAccount: false,
          designatable: false,
          currency: item.currency,
          balanceCurrency: null,
          opening,
          bani: item.asOf,
        };
      }
      const obligation = obligationOf(item, catalogue, accounts, rules);
      // A sum overpaid before the takeover, a debit on the tax's own account.
      if (parseTag(item.origin?.tag ?? null)?.kind === 'overpaid' && item.asOf > 0n)
        return {
          openItem: item.id,
          authorityId: item.partyId,
          account: item.controlAccount,
          claim: true,
          type: 'overpaid',
          period: obligation.period,
          budget: obligation.budget,
          category: null,
          due: null,
          singleAccount: false,
          designatable: false,
          opening,
          bani: item.asOf,
        };
      return {
        openItem: item.id,
        authorityId: item.partyId,
        account: item.controlAccount,
        claim: false,
        type: obligation.type,
        period: obligation.period,
        budget: obligation.budget,
        category: obligation.category,
        due: obligation.due,
        singleAccount: !obligation.separate,
        designatable: obligation.designatable,
        currency: item.currency,
        balanceCurrency: inCurrency,
        opening,
        bani: -item.asOf,
      };
    });
}

/** An obligation carried in with the opening and still owed, as the calendar lists it. */
export const carriedObligation = z.object({
  openItem: z.string(),
  account: z.string(),
  type: z.string(),
  period: z.string().nullable(),
  due: z.string().nullable(),
  status: z.enum(['due', 'overdue', 'unitemized']),
  balance: z.string(),
});

/** The obligations taken over with the opening and still owed on a day, by due date: the returns
 * that declared them were filed before the books moved here, so no return of the calendar stands
 * for them. `carriedGap` says which rule is missing when they cannot be read. */
export async function carriedObligations(
  tx: Transaction,
  companyId: string,
  today: LocalDate,
  rules: RuleContext,
): Promise<{ carried: z.infer<typeof carriedObligation>[]; carriedGap: string | null }> {
  try {
    const rows = await taxPosition(tx, companyId, today, rules);
    const carried = rows
      .filter((row) => row.opening !== null && !row.claim)
      .map((row) => ({
        openItem: row.openItem,
        account: row.account,
        type: row.type,
        period: row.period,
        due: row.due,
        status:
          row.opening === 'unitemized'
            ? ('unitemized' as const)
            : row.due !== null && row.due < today
              ? ('overdue' as const)
              : ('due' as const),
        balance: lei(row.bani),
      }))
      .sort(
        (a, b) =>
          (a.due ?? '9999-12-31').localeCompare(b.due ?? '9999-12-31') ||
          a.openItem.localeCompare(b.openItem),
      );
    return { carried, carriedGap: null };
  } catch (error) {
    if (!(error instanceof RuleGapError)) throw error;
    return { carried: [], carriedGap: error.message };
  }
}

const agent = (operation: string, inputHint: WorkStep['inputHint'] = {}): WorkStep => ({
  operation,
  by: 'agent',
  inputHint,
});
const human = (operation: string, inputHint: WorkStep['inputHint'] = {}): WorkStep => ({
  operation,
  by: 'human',
  inputHint,
});

/** An opening balance towards the state that no obligation and period explains, as the worklist
 * and the month close say it. */
const unitemizedMessage = (item: HeldItem) =>
  `Contul ${item.controlAccount}: ${leiText(item.opened < 0n ? -item.opened : item.opened)} ${item.opened < 0n ? 'datorați statului' : 'de recuperat de la stat'} la deschidere nu sunt defalcați pe obligații și perioade.`;

/** The standing entries outside the opening that settled part of these items: reversed before
 * the balance is itemized, and booked again after. */
async function settledBy(tx: Transaction, companyId: string, itemIds: readonly string[]) {
  if (!itemIds.length) return [];
  return tx
    .selectDistinct({
      itemId: lines.openItemId,
      id: entries.id,
      number: entries.number,
      date: entries.date,
      seq: entries.seq,
    })
    .from(lines)
    .innerJoin(entries, and(eq(entries.companyId, lines.companyId), eq(entries.id, lines.entryId)))
    .innerJoin(
      proposals,
      and(eq(proposals.companyId, entries.companyId), eq(proposals.id, entries.proposalId)),
    )
    .where(
      and(
        eq(lines.companyId, companyId),
        inArray(lines.openItemId, [...itemIds]),
        sql`${entries.journalCode} <> 'DESCHIDERE'`,
        sql`${proposals.subjectKey} not like 'reverse:%'`,
        entryStands('"acc_entries"'),
      ),
    )
    .orderBy(asc(entries.seq));
}

/**
 * What the tax account waits on: the latest statement of the account differing from the books
 * (one item, every differing obligation explained); payments to the single account not yet
 * distributed while obligations of the authority are due; a filed D100 whose inputs changed
 * since, a D710 to file outside the engine and record; a person's note on the micro or the profit
 * tax whose period nobody said, once per note.
 */
export async function taxAccountWork(
  tx: Transaction,
  companyId: string,
  today: LocalDate,
  rules: RuleContext,
  d100Inputs: (tx: Transaction, companyId: string, period: string) => Promise<ReadSetEntry[]>,
  taxNotes: (tx: Transaction, companyId: string) => Promise<UnstatedTaxNote[]>,
): Promise<TaxAccountWorkItem[]> {
  const work: TaxAccountWorkItem[] = [];
  try {
    const result = await reconciliation(tx, companyId, rules);
    if (result) {
      const differing = result.rows.filter((row) => !row.matched);
      if (differing.length)
        work.push({
          kind: 'taxaccount.differs',
          subject: { kind: 'document', id: result.document.id },
          severity: 'warn',
          period: result.asOf.slice(0, 7),
          // Each obligation that differs, with both amounts, is in `details.differences`.
          message: `Fișa pe plătitor la ${result.asOf} diferă de registre la ${differing.length} ${differing.length === 1 ? 'obligație' : 'obligații'}.`,
          details: {
            asOf: result.asOf,
            differences: differing.map((row) => ({
              obligation: row.obligation,
              kind: row.kind,
              period: row.period,
              statement: row.statement,
              books: row.books,
              difference: row.difference,
              explanations: row.explanations.map((item) => item.code),
            })) as JsonValue,
          },
          labels: {
            asOf: dateLabel('Data situației'),
            differences: textLabel('Diferențe'),
          },
          next: [
            agent('taxaccount.reconcile', { documentId: result.document.id }),
            agent('documents.record', { kind: 'tax.decision' }),
            human('work.dispose'),
          ],
        });
    }
    const items = await heldItems(tx, companyId, today);
    // Opening balances nobody itemized, paid since or not: each is asked, then itemized from the
    // answer.
    const carriedIn = items.filter((item) => item.opened !== 0n && isUnitemizedOpening(item));
    // Settled in full, it waits only while the opening month is open: itemizing it after that
    // takes a reviewed reopening, which a person decides from the month's close.
    const closed = new Set((await closedMonths(tx, companyId)).map(({ month }) => month));
    const unitemized = carriedIn.filter(
      (item) => item.asOf !== 0n || !closed.has(item.origin!.date.slice(0, 7)),
    );
    const settlements = await settledBy(
      tx,
      companyId,
      unitemized.map((item) => item.id),
    );
    for (const item of unitemized) {
      const settled = settlements.filter((entry) => entry.itemId === item.id);
      const request = taxOpeningQuestion(item.id, item.controlAccount, item.opened);
      const message = `${unitemizedMessage(item)}${
        settled.length
          ? ` Soldul a fost stins prin ${settled.map((entry) => `nota nr. ${entry.number} din ${entry.date}`).join(', ')}: înainte de defalcare nota se stornează, iar după ea operațiunea se înregistrează din nou.`
          : ''
      }`;
      work.push({
        kind: 'taxaccount.unitemized',
        subject: { kind: 'openItem', id: item.id },
        severity: 'warn',
        period: item.origin!.date.slice(0, 7),
        message,
        causes: [causeFromQuestion(request, message)],
        details: {
          openItem: item.id,
          account: item.controlAccount,
          balance: lei(item.opened < 0n ? -item.opened : item.opened),
          openingEntryId: item.originEntryId,
          ...(settled.length ? { settledBy: settled.map((entry) => entry.id) } : {}),
        },
        labels: {
          openItem: idLabel('Poziție deschisă', 'openItem'),
          account: textLabel('Cont'),
          balance: amountLabel('Sold nedefalcat', { currency: 'RON' }),
          openingEntryId: idLabel('Nota de deschidere', 'entry'),
          ...(settled.length ? { settledBy: textLabel('Note care l-au stins') } : {}),
        },
        next: [
          agent('questions.ask', request),
          human('questions.answer'),
          ...settled.map((entry) =>
            agent('proposals.propose', {
              treatment: 'ledger.reverse',
              input: { entryId: entry.id, date: entry.date },
            }),
          ),
          agent('proposals.propose', {
            treatment: taxOpeningTreatment,
            input: { date: item.origin!.date, openingEntryId: item.originEntryId },
          }),
        ],
      });
    }
    // Payments not yet distributed while obligations are due.
    const { catalogue, accounts } = taxRules(rules, today);
    const byAuthority = new Map<string, HeldItem[]>();
    for (const item of items)
      byAuthority.set(item.partyId, [...(byAuthority.get(item.partyId) ?? []), item]);
    for (const [authorityId, held] of byAuthority) {
      const sums = held.filter((item) => item.kind === 'tax.receivable' && item.asOf > 0n);
      const due = held
        .filter((item) => item.kind === 'tax.payable' && item.asOf < 0n && !outsideTaxAccount(item))
        .map((item) => obligationOf(item, catalogue, accounts, rules))
        .filter((item) => item.due !== null && item.due <= today);
      const waits = (
        of: readonly HeldItem[],
        takes: typeof due,
        subject: { kind: string; id: string },
        excess: TaxType | null,
      ) => {
        const bani = of.reduce((sum, item) => sum + item.asOf, 0n);
        if (bani <= 0n || !takes.length) return;
        const waiting = `${takes.length} ${takes.length === 1 ? 'obligație este scadentă' : 'obligații sunt scadente'}`;
        const name = treatmentName('tax.distribute').toLowerCase();
        work.push({
          kind: 'taxaccount.undistributed',
          subject,
          severity: 'warn',
          period: today.slice(0, 7),
          message: excess
            ? `${taxTypeLabels[excess]}: ${leiText(bani)} sunt plătiți în plus în contul distinct, iar ${waiting} pentru același impozit: stingeți cu ei obligația (${name}).`
            : `Plăți în contul unic de ${leiText(bani)} sunt încă nedistribuite, iar ${waiting}: distribuiți-le în ordinea legală (${name}).`,
          details: {
            authorityId,
            undistributed: lei(bani),
            due: takes.map((item) => item.id),
          },
          labels: {
            authorityId: idLabel('Autoritate fiscală', 'party'),
            undistributed: amountLabel(excess ? 'Sumă plătită în plus' : 'Sumă nedistribuită', {
              currency: 'RON',
            }),
            due: textLabel('Obligații scadente'),
          },
          next: [
            agent('proposals.propose', {
              treatment: 'tax.distribute',
              input: { authorityId, date: today, ...(excess ? { excessOf: excess } : {}) },
            }),
          ],
        });
      };
      waits(
        sums.filter(isUndistributed),
        due.filter((item) => !item.separate),
        { kind: 'party', id: authorityId },
        null,
      );
      // What was paid in excess into a tax's own account settles that tax alone.
      for (const type of new Set(sums.map(excessType))) {
        if (!type) continue;
        const paid = sums
          .filter((item) => excessType(item) === type)
          .sort((x, y) => x.origin!.date.localeCompare(y.origin!.date) || (x.id < y.id ? -1 : 1));
        waits(
          paid,
          due.filter((item) => item.separate && item.type === type),
          { kind: 'openItem', id: paid[0]!.id },
          type,
        );
      }
    }
  } catch (error) {
    if (!(error instanceof RuleGapError)) throw error;
  }
  // A filed D100 whose books changed since: its obligations may need a D710.
  const filed = await tx
    .select({ id: artifacts.id, period: artifacts.period, inputHash: artifacts.inputHash })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.companyId, companyId),
        eq(artifacts.kind, 'D100'),
        sql`exists (select 1 from ${artifactEvents} e where e.company_id = ${artifacts.companyId}
          and e.artifact_id = ${artifacts.id} and e.state in ('submitted', 'accepted'))`,
        sql`not exists (select 1 from ${artifactEvents} e where e.company_id = ${artifacts.companyId}
          and e.artifact_id = ${artifacts.id} and e.state = 'superseded')`,
      ),
    );
  for (const row of filed) {
    if (hashOf(await d100Inputs(tx, companyId, row.period)) === row.inputHash) continue;
    const request = {
      kind: 'obligation.filed' as const,
      subject: { kind: 'obligation', id: `D710/${row.period}` },
      params: { kind: 'D710', period: row.period },
    };
    if ((await standing(tx, companyId, request)).answered) continue;
    const message = `Registrele s-au schimbat după depunerea declarației 100 pentru ${row.period}: dacă obligațiile declarate s-au schimbat, corectați-le prin declarația 710, depusă în afara aplicației, și înregistrați-o.`;
    work.push({
      kind: 'taxaccount.correction',
      subject: { kind: 'declaration', id: row.id },
      severity: 'warn',
      period: row.period,
      message,
      causes: [causeFromQuestion(request, message)],
      details: { period: row.period, artifactId: row.id },
      labels: {
        period: periodLabel('Perioadă'),
        artifactId: idLabel('Declarație', 'artifact'),
      },
      next: [agent('questions.ask', request), human('questions.answer')],
    });
  }
  // A note closing 121 beside something else, whose amounts do not agree: what is computed from the
  // revenue and expenses waits for it.
  const { notes } = await mixedClosings(tx, companyId, { from: '0001-01-01', to: '9999-12-31' });
  for (const note of notes) {
    const question = closingQuestion(note);
    const message = closingMessage(note);
    work.push({
      kind: 'taxaccount.closing',
      subject: { kind: 'entry', id: note.entryId },
      severity: 'block',
      period: note.date.slice(0, 7),
      message,
      causes: [causeFromQuestion(question, message)],
      details: {
        number: note.number,
        date: note.date,
        closing: lei(note.closing),
        moved: lei(note.moved),
      },
      labels: {
        number: textLabel('Nota nr.'),
        date: dateLabel('Data notei'),
        closing: amountLabel('Rezultat din liniile de închidere', { currency: 'RON' }),
        moved: amountLabel('Înregistrat în 121', { currency: 'RON' }),
      },
      next: [
        agent('questions.ask', { ...question }),
        human('questions.answer'),
        agent('proposals.propose', { treatmentId: 'ledger.reverse' }),
      ],
    });
  }
  // The answer alone says which quarter's D100 the note changes, if any.
  for (const { tax, note, question } of await taxNotes(tx, companyId)) {
    const message = `Pentru contabil: nota nr. ${note.entry.number} din ${note.entry.date} a înregistrat ${leiText(note.bani)} ca impozit ${tax.tax === 'micro' ? 'pe veniturile microîntreprinderilor' : 'pe profit'} (${tax.account}) în afara calculelor aplicației. Precizați ce perioadă corectează sau că nu corectează niciuna dintre cele calculate.`;
    work.push({
      kind: 'taxaccount.note',
      subject: { kind: 'entry', id: note.entry.id },
      severity: 'warn',
      period: note.entry.date.slice(0, 7),
      message,
      causes: [causeFromQuestion(question, message)],
      details: { number: note.entry.number, date: note.entry.date, amount: lei(note.bani) },
      labels: {
        number: textLabel('Nota nr.'),
        date: dateLabel('Data notei'),
        amount: amountLabel('Impozit înregistrat', { currency: 'RON' }),
      },
      next: [agent('questions.ask', question), human('questions.answer')],
    });
  }
  return work;
}

/**
 * The month close: the statement of the account of the month (the latest one dated in it)
 * differing from the books, beyond rounding; and payments not yet distributed at the month's end
 * while obligations were due. Both are warnings a person may dispose of.
 */
export function taxAccountChecks(
  rules: (tx: Transaction, companyId: string) => Promise<RuleContext>,
): CloseCheck[] {
  return [
    {
      // While the opening month is open its balances can still be itemized: a reminder there.
      id: 'taxaccount.opening',
      async run(tx, companyId, month) {
        const items = (await heldItems(tx, companyId, '9999-12-31' as LocalDate)).filter(
          (item) =>
            item.opened !== 0n &&
            isUnitemizedOpening(item) &&
            item.origin!.date.slice(0, 7) === month,
        );
        return items.length
          ? [
              {
                code: 'TAX_OPENING_UNITEMIZED',
                severity: 'warn' as const,
                message: `${items.map(unitemizedMessage).join(' ')} După închiderea lunii, defalcarea cere redeschiderea ei.`,
                count: items.length,
                items: items.map((item) => item.id),
              },
            ]
          : [];
      },
    },
    {
      id: 'taxaccount.statement',
      async run(tx, companyId, month) {
        const [document] = await tx
          .select({ id: documents.id })
          .from(documents)
          .where(
            and(
              eq(documents.companyId, companyId),
              eq(documents.kind, taxDocumentKinds.statement),
              sql`substr(${documents.docDate}, 1, 7) = ${month}`,
              sql`not exists (select 1 from ${documentLinks} s where s.company_id = ${documents.companyId}
                and s.to_id = ${documents.id} and s.kind = 'supersedes')`,
            ),
          )
          .orderBy(desc(documents.docDate), desc(documents.createdAt))
          .limit(1);
        if (!document) return [];
        let result;
        try {
          result = await reconciliation(tx, companyId, await rules(tx, companyId), {
            documentId: document.id,
          });
        } catch (error) {
          if (error instanceof RuleGapError) return [];
          throw error;
        }
        const differing = result?.rows.filter((row) => !row.matched) ?? [];
        return differing.length
          ? [
              {
                code: 'TAX_STATEMENT_DIFFERS',
                severity: 'warn' as const,
                message: `Fișa pe plătitor la ${result!.asOf} diferă de registre la ${differing.length} obligații (taxaccount.reconcile).`,
                count: differing.length,
                items: [document.id],
              },
            ]
          : [];
      },
    },
  ];
}
