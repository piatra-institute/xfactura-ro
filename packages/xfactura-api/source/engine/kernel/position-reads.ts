import { and, asc, eq, inArray, notLike, or, sql, type SQL } from 'drizzle-orm';
import { derivedId } from 'xfactura-core/hash';
import type { DataClass } from 'xfactura-core/kernel';
import { formatMoney } from 'xfactura-core/money';
import type { Transaction } from '../db/database';
import { keyedCnpPrefix, type PartyIdentities } from '../db/identity';
import {
  documents,
  entries,
  lines,
  openItems,
  parties,
  proposals,
  proposalVersions,
} from '../db/schema';
import { maskedTaxId } from '../modules/company';
import type { Actor } from './commands';
import { entryStands } from './ledger';
import {
  cnpCandidates,
  maskedCode,
  maskedRef,
  textsOf,
  theirs,
  mayHoldCnp,
  payClasses,
  personnelAccount,
  remembered,
} from './personal';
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

type Partner = Pick<typeof parties.$inferSelect, 'kind' | 'taxId'>;

const showParty = (
  actor: Actor,
  access: PositionAccess,
  party: Partner & Pick<typeof parties.$inferSelect, 'id' | 'name'>,
) => ({
  id: party.id,
  name: shownText(access, party.name, party),
  taxId: shownTaxId(actor, access, party),
});

/** A partner's identifier as this caller reads it: an individual's as `maskedTaxId` gives it, and,
 * to one who may not read personal data, a code that is or holds a CNP, recorded before such codes
 * were refused, masked (`maskedCode`). */
export function shownTaxId(actor: Actor, access: PositionAccess, party: Partner) {
  const code = maskedTaxId(actor, party);
  return access.personal || !code || code.startsWith(keyedCnpPrefix) ? code : maskedCode(code);
}

/** A partner's name or a document's number, whose partner this is, as this caller reads it: to one
 * who may not read personal data without the CNPs it prints, the partner's own glued to other
 * digits included (`maskedRef`). */
export function shownText<Text extends string | null>(
  access: PositionAccess,
  text: Text,
  partner?: Partner | null,
): Text {
  if (access.personal || text === null) return text;
  return maskedRef(text, individualsOf(partner ? [partner] : []), access.identityOf) as Text;
}

const chunks = <T>(values: readonly T[]) =>
  Array.from({ length: Math.ceil(values.length / 400) }, (_, index) =>
    values.slice(index * 400, (index + 1) * 400),
  );

export interface PositionAccess {
  pay: boolean;
  personal: boolean;
  /** An individual's keyed identity from a CNP, for the actor's company (`PartyIdentities`): how a
   * ref glued to its partner's CNP is known to print it (`maskedRef`). */
  identityOf?: ((cnp: string) => string) | undefined;
}

/** How the company's individuals are known by a CNP (`PartyIdentities.ofCnp`), each CNP's
 * identity computed once in the read (`remembered`). */
export const identityOf = (
  identities: PartyIdentities | undefined,
  actor: Pick<Actor, 'companyId'>,
) => identities && remembered((cnp) => identities.ofCnp(actor.companyId, cnp));

/** What position reads may show an actor who may read these classes (`Commands.disclosable`),
 * and how the company's individuals are known by a CNP. */
export const positionAccess = (
  identities: PartyIdentities | undefined,
  actor: Actor,
  disclosable: (classes: readonly DataClass[]) => boolean,
): PositionAccess => ({
  pay: disclosable(payClasses),
  personal: disclosable(['personal']),
  identityOf: identityOf(identities, actor),
});

/** The keyed identity of each individual among these partners, by partner id: whom the refs of
 * their positions may name (`maskedRef`). */
export async function individualsById(
  tx: Transaction,
  companyId: string,
  partyIds: readonly string[],
) {
  const found = new Map<string, string>();
  for (const ids of chunks([...new Set(partyIds)]))
    for (const row of await tx
      .select({ id: parties.id, taxId: parties.taxId })
      .from(parties)
      .where(
        and(
          eq(parties.companyId, companyId),
          eq(parties.kind, 'ro_individual'),
          inArray(parties.id, ids),
        ),
      ))
      if (row.taxId) found.set(row.id, row.taxId);
  return found;
}

/** The partner of each of these open items, by item id. */
export async function partiesOfItems(
  tx: Transaction,
  companyId: string,
  itemIds: readonly string[],
) {
  const found = new Map<string, string>();
  for (const ids of chunks([...new Set(itemIds)]))
    for (const row of await tx
      .select({ id: openItems.id, partyId: openItems.partyId })
      .from(openItems)
      .where(and(eq(openItems.companyId, companyId), inArray(openItems.id, ids))))
      found.set(row.id, row.partyId);
  return found;
}

/** A proposal's effect, as far as it names partners: its lines, and the open items it creates. */
type Naming = {
  lines: readonly { partyId?: string | undefined; openItem?: string | undefined }[];
  openItems: readonly { id: string; partyId: string }[];
};

/**
 * The texts of a proposal that `cnpsOfProposals` reads for its people's CNPs and counts against
 * `candidateCap`, the same wherever it is read (`proposals.get`, `proposals.list`, a preview, the
 * worklist's steps): its subject, the texts of its effect, its issues and its input
 * (`entryTextKeys`), and the refs of the open items a preview creates, which its ids carry.
 */
export const proposalTexts = (
  view: {
    subject: string;
    effect: { openItems: readonly { id: string }[] } | null;
    issues: unknown;
  },
  input: unknown,
) => [
  view.subject,
  ...textsOf([view.effect, view.issues, input]),
  ...(view.effect?.openItems ?? []).flatMap(({ id }) =>
    id.startsWith(previewItem) ? [id.slice(previewItem.length)] : [],
  ),
];
const previewItem = 'provisional:openItem:';

/**
 * For each of these proposals, by id, the CNPs of the individuals it names (its lines, the open
 * items it creates and those its lines settle, and the partners, open items and entry its input
 * names, a blocked one's included) that its texts print (`cnpsOfPeople`), glued to
 * other digits included (`nr1<CNP>` in a description, a reference or a ref), or all its
 * candidates past `candidateCap` (`theirs`): what `proposals.get`, `proposals.preview` and the
 * worklist's steps mask wherever it stands, to a reader without personal data. Looked up only for
 * a proposal whose texts print thirteen digits that may be a person's CNP (`cnpCandidates`), each
 * one's identity computed once.
 */
export async function cnpsOfProposals(
  tx: Transaction,
  companyId: string,
  identityOf: ((cnp: string) => string) | undefined,
  named: readonly {
    id: string;
    effect: Naming | null;
    texts: readonly string[];
    input?: unknown;
  }[],
) {
  const found = new Map<string, string[]>();
  if (!identityOf) return found;
  const candidates = new Map(named.map((item) => [item.id, cnpCandidates(item.texts)]));
  const printing = named.filter((item) => candidates.get(item.id)!.length);
  if (!printing.length) return found;
  const asked = new Map(printing.map((item) => [item.id, namedIn(item.input)]));
  // The open items its lines settle; those it creates name their partner themselves. Its input's
  // too, which names them when no effect does (a blocked proposal).
  const settled = (item: (typeof printing)[number]) => {
    const created = new Set(item.effect?.openItems.map((openItem) => openItem.id));
    return [
      ...(item.effect?.lines ?? []).flatMap((line) =>
        line.openItem && !created.has(line.openItem) ? [line.openItem] : [],
      ),
      ...asked.get(item.id)!.openItems,
    ];
  };
  const itemParties = await partiesOfItems(tx, companyId, printing.flatMap(settled));
  const partiesOf = (item: (typeof printing)[number]) => [
    ...(item.effect?.lines ?? []).flatMap((line) => line.partyId ?? []),
    ...(item.effect?.openItems ?? []).map((openItem) => openItem.partyId),
    ...settled(item).flatMap((id) => itemParties.get(id) ?? []),
    ...asked.get(item.id)!.parties,
  ];
  const individuals = await individualsById(tx, companyId, printing.flatMap(partiesOf));
  // The entry a reversal or a correction names: its people are the proposal's.
  const entryPeople = await individualsByEntry(
    tx,
    companyId,
    printing.flatMap((item) => asked.get(item.id)!.entries),
  );
  for (const item of printing) {
    const people = new Set([
      ...partiesOf(item).flatMap((id) => individuals.get(id) ?? []),
      ...asked.get(item.id)!.entries.flatMap((id) => [...(entryPeople.get(id) ?? [])]),
    ]);
    if (people.size) found.set(item.id, theirs(candidates.get(item.id)!, people, identityOf));
  }
  return found;
}

/** The partners, open items and entries a proposal's input names (`partyId`, `openItem`,
 * `entryId`, at any depth). */
function namedIn(input: unknown) {
  const found = { parties: [] as string[], openItems: [] as string[], entries: [] as string[] };
  const keys = { partyId: found.parties, openItem: found.openItems, entryId: found.entries };
  const walk = (value: unknown, key?: string) => {
    if (typeof value === 'string' && key && Object.hasOwn(keys, key))
      keys[key as keyof typeof keys].push(value);
    else if (Array.isArray(value)) for (const element of value) walk(element, key);
    else if (value && typeof value === 'object')
      for (const [name, child] of Object.entries(value as Record<string, unknown>))
        walk(child, name);
  };
  walk(input);
  return found;
}

/** The keyed identities of the individuals each of these entries' lines name, and of those who own
 * the open items they settle, by entry: whom its reference may name, whichever of its positions is
 * read. A line may name one partner and settle another's item: both count. */
export async function individualsByEntry(
  tx: Transaction,
  companyId: string,
  entryIds: readonly string[],
) {
  const found = new Map<string, Set<string>>();
  for (const ids of chunks([...new Set(entryIds)]))
    for (const row of await tx
      .selectDistinct({ entryId: lines.entryId, taxId: parties.taxId })
      .from(lines)
      .leftJoin(
        openItems,
        and(eq(openItems.companyId, lines.companyId), eq(openItems.id, lines.openItemId)),
      )
      .innerJoin(
        parties,
        and(
          eq(parties.companyId, lines.companyId),
          or(eq(parties.id, lines.partyId), eq(parties.id, openItems.partyId)),
        ),
      )
      .where(
        and(
          eq(lines.companyId, companyId),
          inArray(lines.entryId, ids),
          eq(parties.kind, 'ro_individual'),
        ),
      ))
      if (row.taxId) found.set(row.entryId, (found.get(row.entryId) ?? new Set()).add(row.taxId));
  return found;
}

/** The individuals among these partners, by their keyed identity: whom a ref may name. */
export const individualsOf = (partners: readonly Partner[]) =>
  new Set(
    partners.flatMap((party) =>
      party.kind === 'ro_individual' && party.taxId ? [party.taxId] : [],
    ),
  );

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

/** A booked position as a proposal's read names it: with the ref typed for it when it was
 * opened, where `bookedPositionsById` is asked for it. */
export type NamedBookedPosition = BookedPosition & { ref?: string };

/** The `ref` of each entry of a general entry's `newItems`, from its version's input. */
function newItemRefs(json: string | null): string[] {
  const items: unknown = json === null ? [] : JSON.parse(json);
  return Array.isArray(items)
    ? items.flatMap((item) => (typeof item?.ref === 'string' ? [item.ref as string] : []))
    : [];
}

/**
 * Balances are debit-signed, as in the open-item state, with currency amounts beside lei. For the
 * positions in `named`, `ref` is the ref typed for it in the `newItems` of the general entry that
 * opened it, where the id the engine derived from it (`derivedId(proposal, 'openItem', ref)`) is
 * the position's: how a person named a position opened without a document. It is read with the
 * entry's reference, in the same statement. As in a position a proposal creates, CNPs are masked
 * for a reader without personal data in clear, an individual partner's glued to other digits too:
 * the position's in its ref, those of the entry's lines in its reference (`maskedRef`). A reader
 * without pay access reads no position on a
 * pay account (`readPositionRows`), nor therefore its ref; the refs of the entry's other positions
 * are given even when the entry pays salaries and its reference is not.
 */
async function showBookedPositions(
  tx: Transaction,
  actor: Actor,
  access: PositionAccess,
  rows: PositionRows,
  named: ReadonlySet<string> = new Set(),
): Promise<NamedBookedPosition[]> {
  const opened = new Map<string, Set<string>>();
  for (const { item, origin } of rows)
    if (origin && named.has(item.id))
      opened.set(origin.entryId, (opened.get(origin.entryId) ?? new Set()).add(item.id));
  // Only a general entry's input has `newItems`.
  const general = sql`exists (select 1 from ${proposals} where ${proposals.companyId} = ${entries.companyId}
    and ${proposals.id} = ${entries.proposalId} and ${proposals.treatmentId} = 'ledger.general')`;
  // Extract the reference once per origin, even when one entry opens many positions.
  const refs = new Map<string, string>();
  const typed = new Map<string, string>();
  const originIds = new Set(rows.flatMap(({ origin }) => origin?.entryId ?? []));
  for (const ids of chunks([...originIds]))
    for (const { id, proposalId, reference, newItems } of await tx
      .select({
        id: entries.id,
        proposalId: entries.proposalId,
        reference: sql<unknown>`coalesce(json_extract(${proposalVersions.input}, '$.reference'),
          json_extract(${proposalVersions.effect}, '$.explanation.details.reference'))`,
        newItems: opened.size
          ? sql<string | null>`case when ${general}
              then json_extract(${proposalVersions.input}, '$.newItems') end`
          : sql<null>`null`,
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
      .where(and(eq(entries.companyId, actor.companyId), inArray(entries.id, ids)))) {
      if (typeof reference === 'string') refs.set(id, reference);
      const wanted = opened.get(id);
      if (wanted)
        for (const ref of newItemRefs(newItems)) {
          const item = derivedId(proposalId, 'openItem', ref);
          if (wanted.has(item)) typed.set(item, ref);
        }
    }
  if (!access.pay)
    for (const id of (await salaryEntries(tx, actor.companyId, [...refs.keys()])).keys())
      refs.delete(id);
  if (!access.personal) {
    const partners = new Map(rows.map(({ item, party }) => [item.id, party]));
    for (const [item, ref] of typed)
      typed.set(item, maskedRef(ref, individualsOf([partners.get(item)!]), access.identityOf));
    const named = access.identityOf
      ? await individualsByEntry(
          tx,
          actor.companyId,
          [...refs].flatMap(([id, reference]) => (mayHoldCnp(reference) ? [id] : [])),
        )
      : new Map<string, Set<string>>();
    for (const [id, reference] of refs)
      refs.set(id, maskedRef(reference, named.get(id), access.identityOf));
  }

  return rows.map(({ item, party, document, origin, bani, minor }) => {
    const position: NamedBookedPosition = {
      id: item.id,
      kind: item.kind,
      controlAccount: item.controlAccount,
      currency: item.currency,
      normalSide: item.normalSide,
      dueDate: item.dueDate,
      balance: formatMoney(bani, 'RON'),
      balanceCurrency: formatMoney(minor, item.currency),
      party: showParty(actor, access, party),
      document: document && { ...document, number: shownText(access, document.number, party) },
      origin: origin && { ...origin, reference: refs.get(origin.entryId) ?? null },
    };
    const ref = typed.get(item.id);
    return ref === undefined ? position : { ...position, ref };
  });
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

/**
 * The positions whose document's number, as this caller reads it, starts with `prefix`. To one who
 * may not read personal data a number printing a CNP is matched masked: matched as it is, a prefix
 * tried digit by digit would spell the CNP. Only a number of thirteen characters or more can hold
 * one, so the others are matched in SQL.
 */
export async function documentPrefix(
  tx: Transaction,
  companyId: string,
  access: PositionAccess,
  prefix: string,
): Promise<SQL> {
  const starts = sql`substr(${documents.number}, 1, length(${prefix})) = ${prefix}`;
  if (access.personal) return starts;
  const long = await tx
    .select({ id: openItems.id, number: documents.number, party: partyColumns })
    .from(openItems)
    .innerJoin(
      documents,
      and(eq(documents.companyId, openItems.companyId), eq(documents.id, openItems.documentId)),
    )
    .innerJoin(
      parties,
      and(eq(parties.companyId, openItems.companyId), eq(parties.id, openItems.partyId)),
    )
    .where(and(eq(openItems.companyId, companyId), sql`length(${documents.number}) >= 13`));
  const masked: string[] = [];
  const matching: string[] = [];
  for (const { id, number, party } of long) {
    const shown = shownText(access, number, party);
    if (shown === null || shown === number) continue;
    masked.push(id);
    if (shown.startsWith(prefix)) matching.push(id);
  }
  if (!masked.length) return starts;
  const among = (ids: string[]) =>
    sql`${openItems.id} in (select value from json_each(${JSON.stringify(ids)}))`;
  return sql`((${starts} and not ${among(masked)}) or ${among(matching)})`;
}

/** The positions by id; those in `named` with their ref (`showBookedPositions`). */
export async function bookedPositionsById(
  tx: Transaction,
  actor: Actor,
  access: PositionAccess,
  ids: readonly string[],
  named: ReadonlySet<string> = new Set(),
) {
  const rows: PositionRows = [];
  for (const part of chunks([...new Set(ids)]))
    rows.push(...(await readPositionRows(tx, actor, access, [inArray(openItems.id, part)])));
  const positions = await showBookedPositions(tx, actor, access, rows, named);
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
  const partners = new Map<string, Partner & { id: string; name: string }>();
  for (const ids of chunks([...new Set(visible.map((item) => item.partyId))]))
    for (const row of await tx
      .select(partyColumns)
      .from(parties)
      .where(and(eq(parties.companyId, actor.companyId), inArray(parties.id, ids))))
      partners.set(row.id, row);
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
    const document = (item.documentId && docs.get(item.documentId)) || null;
    found.set(item.id, {
      id: item.id,
      kind: item.kind,
      controlAccount: item.controlAccount,
      currency: item.currency,
      normalSide: item.normalSide,
      dueDate: item.dueDate ?? null,
      party: showParty(actor, access, party),
      document: document && { ...document, number: shownText(access, document.number, party) },
      origin: null,
    });
  }
  return found;
}
