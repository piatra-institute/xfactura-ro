import { and, asc, eq, inArray, notLike, sql, type SQL } from 'drizzle-orm';
import { formatMoney } from 'xfactura-core/money';
import type { Transaction } from '../db/database';
import { documents, entries, lines, openItems, parties, proposalVersions } from '../db/schema';
import { maskedTaxId } from '../modules/company';
import type { Actor } from './commands';
import { entryStands } from './ledger';
import { maskCnpText, personnelAccount } from './personal';
import { salaryEntries } from './salaries';
import type { BookedPosition, Position, ProposalView } from './views';

const partyColumns = {
  id: parties.id,
  name: parties.name,
  kind: parties.kind,
  taxId: parties.taxId,
};
const documentColumns = {
  id: documents.id,
  kind: documents.kind,
  number: documents.number,
  date: documents.docDate,
};

const showParty = (
  actor: Actor,
  party: Pick<typeof parties.$inferSelect, 'id' | 'name' | 'kind' | 'taxId'>,
) => ({
  id: party.id,
  name: party.name,
  taxId: maskedTaxId(actor, party),
});

const chunks = <T>(values: readonly T[]) =>
  Array.from({ length: Math.ceil(values.length / 400) }, (_, index) =>
    values.slice(index * 400, (index + 1) * 400),
  );

export interface PositionAccess {
  pay: boolean;
  personal: boolean;
}

async function readPositionRows(
  tx: Transaction,
  actor: Actor,
  access: PositionAccess,
  filters: (SQL | undefined)[],
  openOnly = false,
  limit = -1,
) {
  const sign = sql`case ${lines.side} when 'D' then 1 else -1 end`;
  const bani = sql`coalesce(sum(${sign} * ${lines.bani}), 0)`.mapWith(BigInt);
  const minor =
    sql`coalesce(sum(${sign} * coalesce(${lines.currencyMinor}, ${lines.bani})), 0)`.mapWith(
      BigInt,
    );
  return tx
    .select({
      item: openItems,
      party: partyColumns,
      document: documentColumns,
      origin: {
        entryId: entries.id,
        journal: entries.journalCode,
        number: entries.number,
        date: entries.date,
      },
      bani,
      minor,
    })
    .from(openItems)
    .innerJoin(
      parties,
      and(eq(parties.companyId, openItems.companyId), eq(parties.id, openItems.partyId)),
    )
    .leftJoin(
      documents,
      and(eq(documents.companyId, openItems.companyId), eq(documents.id, openItems.documentId)),
    )
    .leftJoin(
      entries,
      and(
        eq(entries.companyId, openItems.companyId),
        eq(entries.id, openItems.originEntryId),
        entryStands('"acc_entries"'),
      ),
    )
    .leftJoin(
      lines,
      and(eq(lines.companyId, openItems.companyId), eq(lines.openItemId, openItems.id)),
    )
    .where(
      and(
        eq(openItems.companyId, actor.companyId),
        access.pay ? undefined : notLike(openItems.controlAccount, '42%'),
        ...filters,
      ),
    )
    .groupBy(openItems.id)
    .having(openOnly ? sql`${bani} <> 0 or ${minor} <> 0` : undefined)
    .orderBy(asc(openItems.id))
    .limit(limit);
}

type PositionRows = Awaited<ReturnType<typeof readPositionRows>>;

/** Balances are debit-signed, as in the open-item state, with currency amounts beside lei. */
async function showBookedPositions(
  tx: Transaction,
  actor: Actor,
  access: PositionAccess,
  rows: PositionRows,
): Promise<BookedPosition[]> {
  // Extract the reference once per origin, even when one entry opens many positions.
  const refs = new Map<string, string>();
  const originIds = new Set(rows.flatMap(({ origin }) => origin?.entryId ?? []));
  for (const ids of chunks([...originIds]))
    for (const { id, reference } of await tx
      .select({
        id: entries.id,
        reference: sql<unknown>`coalesce(json_extract(${proposalVersions.input}, '$.reference'),
          json_extract(${proposalVersions.effect}, '$.explanation.details.reference'))`,
      })
      .from(entries)
      .innerJoin(
        proposalVersions,
        and(
          eq(proposalVersions.companyId, entries.companyId),
          eq(proposalVersions.proposalId, entries.proposalId),
          eq(proposalVersions.version, entries.version),
        ),
      )
      .where(and(eq(entries.companyId, actor.companyId), inArray(entries.id, ids))))
      if (typeof reference === 'string') refs.set(id, reference);
  if (!access.pay)
    for (const id of (await salaryEntries(tx, actor.companyId, [...refs.keys()])).keys())
      refs.delete(id);
  if (!access.personal) for (const [id, reference] of refs) refs.set(id, maskCnpText(reference));

  return rows.map(({ item, party, document, origin, bani, minor }) => ({
    id: item.id,
    kind: item.kind,
    controlAccount: item.controlAccount,
    currency: item.currency,
    normalSide: item.normalSide,
    dueDate: item.dueDate,
    balance: formatMoney(bani, 'RON'),
    balanceCurrency: formatMoney(minor, item.currency),
    party: showParty(actor, party),
    document,
    origin: origin && { ...origin, reference: refs.get(origin.entryId) ?? null },
  }));
}

export async function readBookedPositions(
  tx: Transaction,
  actor: Actor,
  access: PositionAccess,
  filters: (SQL | undefined)[],
  openOnly = false,
  limit = -1,
) {
  return showBookedPositions(
    tx,
    actor,
    access,
    await readPositionRows(tx, actor, access, filters, openOnly, limit),
  );
}

export async function bookedPositionsById(
  tx: Transaction,
  actor: Actor,
  access: PositionAccess,
  ids: readonly string[],
) {
  const rows: PositionRows = [];
  for (const part of chunks([...new Set(ids)]))
    rows.push(...(await readPositionRows(tx, actor, access, [inArray(openItems.id, part)])));
  const positions = await showBookedPositions(tx, actor, access, rows);
  return new Map(positions.map((position) => [position.id, position]));
}

export const unavailablePosition = (id: string) => ({ id, unavailable: true as const });

type Created = NonNullable<ProposalView['effect']>['openItems'][number];

/** Identity for positions a proposal creates, read in batches across the entire page. */
export async function createdPositions(
  tx: Transaction,
  actor: Actor,
  access: PositionAccess,
  items: readonly Created[],
) {
  const visible = items.filter((item) => access.pay || !personnelAccount(item.controlAccount));
  const partners = new Map<string, Position['party']>();
  for (const ids of chunks([...new Set(visible.map((item) => item.partyId))]))
    for (const row of await tx
      .select(partyColumns)
      .from(parties)
      .where(and(eq(parties.companyId, actor.companyId), inArray(parties.id, ids))))
      partners.set(row.id, showParty(actor, row));
  const docs = new Map<string, NonNullable<Position['document']>>();
  for (const ids of chunks([...new Set(visible.flatMap((item) => item.documentId ?? []))]))
    for (const row of await tx
      .select(documentColumns)
      .from(documents)
      .where(and(eq(documents.companyId, actor.companyId), inArray(documents.id, ids))))
      docs.set(row.id, row);

  const found = new Map<string, Position>();
  for (const item of visible) {
    const party = partners.get(item.partyId);
    if (!party) continue;
    found.set(item.id, {
      id: item.id,
      kind: item.kind,
      controlAccount: item.controlAccount,
      currency: item.currency,
      normalSide: item.normalSide,
      dueDate: item.dueDate ?? null,
      party,
      document: (item.documentId && docs.get(item.documentId)) || null,
      origin: null,
    });
  }
  return found;
}
