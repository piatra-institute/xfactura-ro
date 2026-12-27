import { and, asc, eq, gte, like, lt, max, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { canonical } from 'xfactura-core/hash';
import type { Effect, OpeningBlocker } from 'xfactura-core/kernel';
import type { Transaction } from '../db/database';
import {
  entries,
  lines,
  openItems,
  proposals,
  scheduleRows,
  stockLayers,
  stockMoves,
  taxEntries,
} from '../db/schema';

// Bounded multi-row inserts keep each statement well under SQLite's host-parameter limit.
const CHUNK = 400;

async function insertChunked<T>(rows: T[], insert: (chunk: T[]) => Promise<unknown>) {
  for (let index = 0; index < rows.length; index += CHUNK)
    await insert(rows.slice(index, index + CHUNK));
}

export interface EntryHeader {
  companyId: string;
  id: string;
  fiscalYearId: string;
  proposalId: string;
  version: number;
  approvalId?: string;
  policyId?: string;
  postedBy: string;
  agentId?: string;
  /** The engine's time of posting: a policy must be unexpired then (`inv:binding`). */
  engineAt: number;
}

/**
 * Whether the posted entry `entry` (a table alias or the quoted name of `acc_entries`) still
 * stands: no reversal of it was posted (`ledger.reverse`, whose subject is `reverse:<entry>`).
 * A correction is a reversal and a new proposal, so what is booked for a subject is its standing
 * entry, and the subject of a reversed entry is free again. A reversal is never reversed in turn
 * (`REVERSAL_OF_REVERSAL`), so one level decides.
 */
const standsText = (entry: string) => `not exists (select 1 from acc_proposals stv
    join acc_entries ste on ste.company_id = stv.company_id and ste.proposal_id = stv.id
    where stv.company_id = ${entry}.company_id and stv.subject_key = 'reverse:' || ${entry}.id)`;
export const entryStands = (entry: string) => sql.raw(standsText(entry));
/** Of the entry of a payment to the state, the account it was paid into (`to` of its posted
 * version); null for any other. For a query over the entries and the proposals. */
export const paidTo = sql<string | null>`(select json_extract(pv.input_json, '$.to')
  from acc_proposal_versions pv where pv.company_id = ${entries.companyId}
    and pv.proposal_id = ${entries.proposalId} and pv.version = ${entries.version}
    and ${proposals.treatmentId} = 'tax.pay')`;

export async function standingOpening(tx: Transaction, companyId: string, subject: string) {
  const [entry] = await tx
    .select({
      id: entries.id,
      number: entries.number,
      date: entries.date,
      seq: entries.seq,
      version: entries.version,
      proposalId: proposals.id,
    })
    .from(proposals)
    .innerJoin(
      entries,
      and(eq(entries.companyId, proposals.companyId), eq(entries.proposalId, proposals.id)),
    )
    .where(
      and(
        eq(proposals.companyId, companyId),
        eq(proposals.subjectKey, subject),
        eq(entries.journalCode, 'DESCHIDERE'),
        entryStands('"acc_entries"'),
      ),
    )
    .limit(1);
  return entry;
}

/** The entries that itemize an opening's balances towards the state and stand (`tax.opening`, a
 * round each). */
export const standingTaxOpenings = (tx: Transaction, companyId: string, date: string) =>
  tx
    .select({ id: entries.id, number: entries.number, date: entries.date })
    .from(proposals)
    .innerJoin(
      entries,
      and(eq(entries.companyId, proposals.companyId), eq(entries.proposalId, proposals.id)),
    )
    .where(
      and(
        eq(proposals.companyId, companyId),
        sql`${proposals.subjectKey} glob ${`opening:${date}:tax:*`}`,
        entryStands('"acc_entries"'),
      ),
    )
    .orderBy(asc(entries.seq));

/**
 * The first entry in posting order that is not part of the opening. Entries in `DESCHIDERE`, stock
 * taken into the register (`stock:opening:*`) and loan schedules (`loan-schedule:*`) are parts of
 * it whatever their date: a stock opening nets to zero on each account and a schedule has no
 * lines, so neither can misstate what the VAT carry or the fixed-asset takeover reads. A storno
 * inherits its original's classification.
 */
export async function firstOrdinaryEntry(tx: Transaction, companyId: string) {
  const [entry] = await tx.all<OpeningBlocker>(sql`
    select e.number, e.journal_code as journalCode, e.date
    from acc_entries e
    join acc_proposals p on p.company_id = e.company_id and p.id = e.proposal_id
    left join acc_entries original on original.company_id = e.company_id
      and p.subject_key glob 'reverse:*' and original.id = substr(p.subject_key, 9)
    left join acc_proposals op on op.company_id = original.company_id and op.id = original.proposal_id
    where e.company_id = ${companyId} and e.journal_code <> 'DESCHIDERE'
      and not (coalesce(op.subject_key, p.subject_key) glob 'stock:opening:*'
        or coalesce(op.subject_key, p.subject_key) glob 'loan-schedule:*')
    order by e.seq
    limit 1
  `);
  return entry;
}

/**
 * Whether the proposal `proposal` (a table alias or the quoted name of `acc_proposals`) holds its
 * subject: it is not withdrawn, and not posted by an entry reversed since. A company has at most
 * one such proposal per subject (`inv:subject_taken`).
 */
export const holdsSubject = (proposal: string) =>
  sql.raw(`(not exists (select 1 from acc_withdrawals hsw
      where hsw.company_id = ${proposal}.company_id and hsw.proposal_id = ${proposal}.id)
    and not exists (select 1 from acc_entries hse
      where hse.company_id = ${proposal}.company_id and hse.proposal_id = ${proposal}.id
        and not ${standsText('hse')}))`);

/** Bookings of a document's group. Pending document proposals hold the subject too, unless a
 * caller needs posted balances only. Opening items and carried credits account for the document
 * and its copies. Evidence corrections respect explicit references from effects with another
 * subject. */
export function documentBookingRows(
  companyId: string | SQLWrapper,
  documentId: string | SQLWrapper,
  options: { postedOnly?: boolean; openingOnly?: boolean; includeReferences?: boolean } = {},
): SQL {
  const root = sql`coalesce((select bg.to_id from acc_document_links bg
    where bg.company_id = ${companyId} and bg.from_id = ${documentId}
      and bg.kind in ('same_as', 'same_as_confirmed')), ${documentId})`;
  const group = sql`select ${root} as id union all
    select bm.from_id from acc_document_links bm
    where bm.company_id = ${companyId} and bm.to_id = ${root}
      and bm.kind in ('same_as', 'same_as_confirmed')`;
  const opening = sql`select bp.id as proposalId, be.id as entryId, be.number, be.date,
      be.journal_code as journalCode, 1 as opening
    from acc_open_items bo
    join acc_entries be on be.company_id = bo.company_id and be.id = bo.origin_entry_id
    join acc_proposals bp on bp.company_id = be.company_id and bp.id = be.proposal_id
    where bo.company_id = ${companyId} and bo.document_id in (${group})
      and be.journal_code = 'DESCHIDERE' and bp.subject_key like 'opening:%'
      and ${entryStands('be')}
    union all
    select bp.id as proposalId, be.id as entryId, be.number, be.date,
      be.journal_code as journalCode, 1 as opening
    from acc_proposals bp
    join acc_entries be on be.company_id = bp.company_id and be.proposal_id = bp.id
    join acc_proposal_versions bv on bv.company_id = be.company_id
      and bv.proposal_id = be.proposal_id and bv.version = be.version
    where bp.company_id = ${companyId} and bp.subject_key glob 'opening:*:vat'
      and be.journal_code = 'DESCHIDERE' and ${entryStands('be')}
      and exists (select 1 from json_each(bv.input_json, '$.invoices') invoice
        join json_each(invoice.value, '$.credits') credit
        where credit.value in (${group}))`;
  if (options.openingOnly) return opening;
  return sql`select bp.id as proposalId, be.id as entryId, be.number, be.date,
      be.journal_code as journalCode, 0 as opening
    from acc_proposals bp
    left join acc_entries be on be.company_id = bp.company_id and be.proposal_id = bp.id
    where bp.company_id = ${companyId}
      and (bp.subject_key in (select 'document:' || id from (${group}) as members)
        ${options.includeReferences ? sql`or bp.document_id = ${documentId}` : sql``})
      and ${holdsSubject('bp')}
      ${options.postedOnly ? sql`and be.id is not null and ${entryStands('be')}` : sql``}
    union all ${opening}`;
}

/** Whether a group's document subject is held or a standing opening carries the document. */
export const documentBooked = (
  companyId: string | SQLWrapper,
  documentId: string | SQLWrapper,
  options: Parameters<typeof documentBookingRows>[2] = {},
) => sql`exists (${documentBookingRows(companyId, documentId, options)})`;

/**
 * A company's lines on accounts under any of `prefixes`, as `account LIKE 'prefix%'` reads them,
 * in place of the condition on the lines' company. A prefix of digits and dots (an account
 * code's synthetic part) is the range of codes that start with it, which the account index
 * (`line_account`) serves; SQLite's case-insensitive LIKE would read every line. Each range
 * carries the company, so that several are read one by one (a multi-index OR) rather than along a
 * company-wide index. Without prefixes, every line of the company.
 */
export function linesUnder(companyId: string, prefixes: readonly string[]): SQL {
  const company = eq(lines.companyId, companyId);
  if (!prefixes.length) return company;
  if (!prefixes.every((prefix) => /^[0-9.]+$/.test(prefix)))
    return and(company, or(...prefixes.map((prefix) => like(lines.account, `${prefix}%`))))!;
  const ranges = prefixes.map((prefix) => {
    const after =
      prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
    return and(company, gte(lines.account, prefix), lt(lines.account, after))!;
  });
  return ranges.length === 1 ? ranges[0]! : or(...ranges)!;
}

/** The text stored as `effect_json`; the entry invariant reads the approved effect from it. */
export function serializeEffect(effect: Effect) {
  return canonical(effect);
}

/**
 * Writes an approved, id-resolved effect. Rows are inserted first under deferred foreign keys and
 * the header last: the header's invariant verifies every row against the approved effect, and
 * once it exists no further row can join the entry. Must run inside the posting transaction.
 */
export async function writeEntry(tx: Transaction, header: EntryHeader, effect: Effect) {
  const { companyId, id: entryId } = header;
  await tx.run(sql`PRAGMA defer_foreign_keys = ON`);
  await insertChunked(effect.openItems, (chunk) =>
    tx.insert(openItems).values(
      chunk.map((item) => ({
        id: item.ref,
        companyId,
        kind: item.kind,
        controlAccount: item.controlAccount,
        partyId: item.partyId,
        currency: item.currency,
        normalSide: item.normalSide,
        mayReverse: item.mayReverse,
        dueDate: item.dueDate ?? null,
        documentId: item.documentId ?? null,
        originEntryId: entryId,
      })),
    ),
  );
  await insertChunked(
    effect.lines.map((line, index) => ({ line, lineNo: index + 1 })),
    (chunk) =>
      tx.insert(lines).values(
        chunk.map(({ line, lineNo }) => ({
          companyId,
          entryId,
          lineNo,
          account: line.account,
          side: line.side,
          bani: line.bani,
          currency: line.currency?.code ?? null,
          currencyMinor: line.currency?.minor ?? null,
          fxRateId: line.currency?.rateId ?? null,
          fxRate: line.currency?.rate ?? null,
          partyId: line.partyId ?? null,
          openItemId: line.openItem ?? null,
          taxSettlementTax: line.taxSettlement?.tax ?? null,
          taxSettlementPeriod: line.taxSettlement?.period ?? null,
          costCenter: line.analytics?.costCenter ?? null,
          project: line.analytics?.project ?? null,
          item: line.analytics?.item ?? null,
          memo: line.memo ?? null,
        })),
      ),
  );
  await insertChunked(
    effect.taxEntries.map((entry, index) => ({ entry, taxNo: index + 1 })),
    (chunk) =>
      tx.insert(taxEntries).values(
        chunk.map(({ entry, taxNo }) => ({
          companyId,
          entryId,
          taxNo,
          key: entry.key,
          lineNo: entry.line === undefined ? null : entry.line + 1,
          tax: entry.tax,
          code: entry.code,
          direction: entry.direction,
          baseBani: entry.baseBani,
          taxBani: entry.taxBani,
          deductibleBani: entry.deductibleBani,
          ledgerBani: entry.ledgerBani,
          taxPoint: entry.taxPoint,
          exigibility: entry.exigibility,
          taxPeriod: entry.taxPeriod,
          partyId: entry.partyId ?? null,
          documentId: entry.documentId ?? null,
          originTaxEntry: entry.originTaxEntry ?? null,
          currency: entry.currency?.code ?? null,
          baseMinor: entry.currency?.baseMinor ?? null,
          taxMinor: entry.currency?.taxMinor ?? null,
          fxRateId: entry.currency?.rateId ?? null,
          fxRate: entry.currency?.rate ?? null,
          attributes: canonical(entry.attributes),
        })),
      ),
  );
  await insertChunked(
    effect.schedules.flatMap((schedule) =>
      schedule.rows.map((row) => ({
        companyId,
        scheduleId: schedule.ref,
        version: schedule.version,
        rowKey: row.key,
        entryId,
        openItemId: schedule.openItem,
        method: schedule.method,
        dueDate: row.due,
        bani: row.bani,
        counterAccount: row.counterAccount,
      })),
    ),
    (chunk) => tx.insert(scheduleRows).values(chunk),
  );
  // The stock register's layers and moves (effect@2), sealed by the header like the lines.
  await insertChunked(effect.stockLayers ?? [], (chunk) =>
    tx.insert(stockLayers).values(
      chunk.map((layer) => ({
        id: layer.ref,
        companyId,
        itemId: layer.item,
        warehouseId: layer.warehouse,
        account: layer.account,
        method: layer.method,
        date: layer.date,
        mayGoNegative: layer.mayGoNegative,
        originEntryId: entryId,
      })),
    ),
  );
  await insertChunked(
    (effect.stockMoves ?? []).map((move, index) => ({ move, moveNo: index + 1 })),
    (chunk) =>
      tx.insert(stockMoves).values(
        chunk.map(({ move, moveNo }) => ({
          companyId,
          entryId,
          moveNo,
          itemId: move.item,
          warehouseId: move.warehouse,
          account: move.account,
          layerId: move.layer,
          quantity: move.quantity,
          bani: move.bani,
          lineNo: move.line === undefined ? null : move.line + 1,
        })),
      ),
  );
  const [numbering] = await tx
    .select({ number: max(entries.number) })
    .from(entries)
    .where(
      and(
        eq(entries.companyId, companyId),
        eq(entries.fiscalYearId, header.fiscalYearId),
        eq(entries.journalClass, effect.journalClass),
      ),
    );
  const [sequence] = await tx
    .select({ seq: max(entries.seq) })
    .from(entries)
    .where(eq(entries.companyId, companyId));
  const number = (numbering?.number ?? 0) + 1;
  const seq = (sequence?.seq ?? 0) + 1;
  await tx.insert(entries).values({
    id: entryId,
    companyId,
    fiscalYearId: header.fiscalYearId,
    journalClass: effect.journalClass,
    journalCode: effect.journalCode,
    number,
    seq,
    date: effect.date,
    period: effect.date.slice(0, 7),
    description: effect.description,
    proposalId: header.proposalId,
    version: header.version,
    approvalId: header.approvalId ?? null,
    policyId: header.policyId ?? null,
    postedBy: header.postedBy,
    agentId: header.agentId ?? null,
    engineAt: header.engineAt,
  });
  return { id: entryId, number, seq };
}
