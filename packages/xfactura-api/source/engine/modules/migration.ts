import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { requireCondition } from 'xfactura-core/errors';
import { hashOf } from 'xfactura-core/hash';
import type { JsonValue } from 'xfactura-core/kernel';
import {
  compareStatements,
  migrationInput,
  notCovered,
  reconcileMigration,
  type MigrationBooks,
  type MigrationDifference,
  type MigrationInput,
  type MigrationSectionResult,
} from 'xfactura-core/ro/migration';
import { controlKindOf } from 'xfactura-core/ro/chart';
import type { Transaction } from '../db/database';
import {
  actionExecutions,
  actionRequests,
  assetEvents,
  assets,
  bankStatements,
  documents,
  entries,
  evidence,
  lines,
  openItems,
  parties,
  proposals,
  proposalVersions,
  stockItems,
  stockMoves,
  taxEntries,
  treasuryAccounts,
  warehouses,
} from '../db/schema';
import type { ActionHandler } from '../kernel/actions';
import type { Actor, Commands } from '../kernel/commands';
import { entryStands } from '../kernel/ledger';
import type { Finding } from '../kernel/periods';
import { hashedClasses, type WithheldHashes } from '../kernel/withheld-hashes';
import { asksAboutCnp, maskCnps, requirePersonal } from '../kernel/personal';
import {
  individualsById,
  positionAccess,
  shownText,
  type PositionAccess,
} from '../kernel/position-reads';

/*
 * A company's move into these books (docs/MIGRATION.md): what the outgoing program shows at the
 * cutover against what the standing opening entries hold (core ro/migration), hashed as the
 * handover manifest; and its activation, a reviewed action on exactly that hash, after which the
 * opening entries are fixed (`inv:migration_active`).
 */

const signedBani =
  sql<bigint>`sum(case ${lines.side} when 'D' then ${lines.bani} else -${lines.bani} end)`.mapWith(
    BigInt,
  );
const signedMinor =
  sql<bigint>`sum(case ${lines.side} when 'D' then 1 else -1 end * coalesce(${lines.currencyMinor}, ${lines.bani}))`.mapWith(
    BigInt,
  );

/** What a manifest holds. `sections` compare; `entries` and `evidence` say on what. */
export interface MigrationManifest {
  schema: 'migration-manifest@1';
  companyId: string;
  /** The day the books open; the cutover is the end of the day before. */
  date: string;
  sections: MigrationSectionResult[];
  /** Each section's figures as given, hashed. */
  figures: Record<string, string>;
  /** The opening entries compared, each with its effect's hash. */
  entries: { id: string; number: number; subject: string; effectHash: string }[];
  evidence: { id: string; hash: string }[];
  /** What this proof does not compare. */
  notCovered: string[];
}

/**
 * The entries that make up the opening and stand: the general opening and its parts
 * (`DESCHIDERE`), and the stock and the shop goods taken into the register on the opening day.
 * Whatever is booked afterwards changes nothing here: neither stock taken in on a later day,
 * whose account the figures then state by value, nor a loan's schedule, which holds no balance.
 */
async function openingEntries(tx: Transaction, companyId: string) {
  const rows = await tx
    .select({
      id: entries.id,
      number: entries.number,
      date: entries.date,
      subject: proposals.subjectKey,
      effectHash: proposalVersions.effectHash,
    })
    .from(entries)
    .innerJoin(
      proposals,
      and(eq(proposals.companyId, entries.companyId), eq(proposals.id, entries.proposalId)),
    )
    .innerJoin(
      proposalVersions,
      and(
        eq(proposalVersions.companyId, entries.companyId),
        eq(proposalVersions.proposalId, entries.proposalId),
        eq(proposalVersions.version, entries.version),
      ),
    )
    .where(
      and(
        eq(entries.companyId, companyId),
        sql`((${entries.journalCode} = 'DESCHIDERE' and ${proposals.subjectKey} glob 'opening:*')
          or ${proposals.subjectKey} glob 'stock:opening:*'
          or ${proposals.subjectKey} glob 'retail.opening:*')`,
        entryStands('"acc_entries"'),
      ),
    )
    .orderBy(asc(entries.seq));
  const general = rows.find((row) => /^opening:\d{4}-\d{2}-\d{2}$/.test(row.subject));
  requireCondition(
    general,
    'MIGRATION_OPENING',
    'Contabilizați întâi balanța de deschidere (ledger.general).',
    409,
  );
  return {
    date: general.date,
    rows: rows.filter(
      (row) => !/^(stock:|retail\.)opening:/.test(row.subject) || row.date === general.date,
    ),
  };
}

/** What the opening entries hold, in the shape the comparison reads. */
async function openingBooks(
  tx: Transaction,
  companyId: string,
  date: string,
  opening: readonly { id: string; subject: string }[],
): Promise<MigrationBooks> {
  const ids = opening.map((row) => row.id);
  const own = and(eq(lines.companyId, companyId), inArray(lines.entryId, ids));
  const balances = await tx
    .select({ account: lines.account, bani: signedBani })
    .from(lines)
    .where(own)
    .groupBy(lines.account)
    .orderBy(asc(lines.account));

  const items = await tx
    .select({
      id: openItems.id,
      kind: openItems.kind,
      account: openItems.controlAccount,
      partyId: openItems.partyId,
      currency: openItems.currency,
      document: documents.number,
      tag: sql<string | null>`max(${lines.item})`,
      bani: signedBani,
      minor: signedMinor,
    })
    .from(lines)
    .innerJoin(
      openItems,
      and(eq(openItems.companyId, lines.companyId), eq(openItems.id, lines.openItemId)),
    )
    .leftJoin(
      documents,
      and(eq(documents.companyId, companyId), eq(documents.id, openItems.documentId)),
    )
    .where(own)
    .groupBy(openItems.id)
    .orderBy(asc(openItems.id));
  const held = items.filter((item) => item.bani !== 0n || item.minor !== 0n);
  const isTax = (kind: string) => kind === 'tax.payable' || kind === 'tax.receivable';

  // Money: every class 5 account not held per partner or lender.
  const bank = (
    await tx
      .select({
        account: lines.account,
        currency: sql<string>`coalesce(${lines.currency}, 'RON')`,
        minor: signedMinor,
      })
      .from(lines)
      .where(and(own, sql`${lines.account} glob '5*'`))
      .groupBy(lines.account, sql`coalesce(${lines.currency}, 'RON')`)
      .orderBy(asc(lines.account))
  ).filter((row) => controlKindOf(row.account) === null);

  // Cards in use before the opening, with the depreciation the takeover gave each.
  const takeover = opening.find((row) => row.subject === `opening:${date}:assets`);
  const depreciated = new Map(
    takeover
      ? (
          await tx
            .select({ assetId: lines.item, bani: signedBani })
            .from(lines)
            .where(
              and(
                eq(lines.companyId, companyId),
                eq(lines.entryId, takeover.id),
                sql`${lines.item} is not null`,
              ),
            )
            .groupBy(lines.item)
        ).map((row) => [row.assetId!, -row.bani] as const)
      : [],
  );
  const cards = await tx
    .select({
      id: assets.id,
      number: assets.number,
      account: assets.account,
      depreciationAccount: assets.depreciationAccount,
      cost: assets.valueBani,
    })
    .from(assets)
    .where(
      and(
        eq(assets.companyId, companyId),
        sql`${assets.commissionedOn} < ${date}`,
        sql`not exists (select 1 from ${assetEvents} ev where ev.company_id = ${companyId}
          and ev.asset_id = ${assets.id} and ev.kind = 'disposed' and ev.date < ${date})`,
      ),
    )
    .orderBy(asc(assets.number));

  const deferred = await tx
    .select({
      partyId: taxEntries.partyId,
      number: documents.number,
      code: taxEntries.code,
      bani: sql<bigint>`sum(case ${taxEntries.direction} when 'input' then ${taxEntries.ledgerBani} else -${taxEntries.ledgerBani} end)`.mapWith(
        BigInt,
      ),
    })
    .from(taxEntries)
    .leftJoin(
      documents,
      and(
        eq(documents.companyId, companyId),
        sql`${documents.id} = json_extract(${taxEntries.attributes}, '$.invoice')`,
      ),
    )
    .where(and(eq(taxEntries.companyId, companyId), inArray(taxEntries.entryId, ids)))
    .groupBy(sql`json_extract(${taxEntries.attributes}, '$.invoice')`, taxEntries.code);

  const retailIds = opening
    .filter((row) => row.subject.startsWith('retail.opening:'))
    .map((row) => row.id);
  const retailLines = retailIds.length
    ? await tx
        .select({
          warehouse: warehouses.code,
          account: lines.account,
          bani: signedBani,
        })
        .from(lines)
        .innerJoin(
          warehouses,
          and(
            eq(warehouses.companyId, companyId),
            sql`${lines.item} = 'retail:' || ${warehouses.id}`,
          ),
        )
        .where(and(eq(lines.companyId, companyId), inArray(lines.entryId, retailIds)))
        .groupBy(warehouses.code, lines.account)
        .orderBy(asc(warehouses.code), asc(lines.account))
    : [];

  const stock = await tx
    .select({
      warehouse: warehouses.code,
      item: stockItems.code,
      account: stockMoves.account,
      quantity: sql<bigint>`sum(${stockMoves.quantity})`.mapWith(BigInt),
      bani: sql<bigint>`sum(${stockMoves.bani})`.mapWith(BigInt),
    })
    .from(stockMoves)
    .innerJoin(
      warehouses,
      and(eq(warehouses.companyId, companyId), eq(warehouses.id, stockMoves.warehouseId)),
    )
    .innerJoin(
      stockItems,
      and(eq(stockItems.companyId, companyId), eq(stockItems.id, stockMoves.itemId)),
    )
    .where(and(eq(stockMoves.companyId, companyId), inArray(stockMoves.entryId, ids)))
    .groupBy(warehouses.code, stockItems.code, stockMoves.account)
    .orderBy(asc(warehouses.code), asc(stockItems.code));

  return {
    balances,
    items: held
      .filter((item) => !isTax(item.kind))
      .map((item) => {
        // Pay is shown as each account's total, never per person.
        const personnel = item.kind === 'employee.payable';
        return {
          section:
            item.kind === 'receivable'
              ? ('receivables' as const)
              : item.kind === 'payable'
                ? ('payables' as const)
                : ('otherItems' as const),
          account: item.account,
          partyId: personnel ? null : item.partyId,
          document: personnel ? null : item.document,
          currency: item.currency,
          bani: item.bani,
          minor: item.minor,
        };
      }),
    bank,
    assets: cards.map(({ id, ...card }) => ({ ...card, accumulated: depreciated.get(id) ?? 0n })),
    taxes: held
      .filter((item) => isTax(item.kind))
      .map((item) => ({ account: item.account, tag: item.tag, bani: item.bani })),
    deferredVat: deferred.map((row) => ({
      partyId: row.partyId,
      document: row.code === 'VAT-CARRY-UNITEMIZED' ? null : (row.number ?? ''),
      bani: row.bani,
    })),
    retailVat: retailLines
      .filter((row) => row.account.startsWith('4428'))
      .reduce((sum, row) => sum + row.bani, 0n),
    stock,
    retail: retailLines.filter((row) => row.account.startsWith('371')),
    retailMarkup: retailLines.filter((row) => row.account.startsWith('378')),
  };
}

/** The opening balances of the statements recorded from the opening day that differ from the
 * figures' bank balances. */
async function statementsOf(
  tx: Transaction,
  companyId: string,
  date: string,
  input: MigrationInput,
): Promise<MigrationDifference[]> {
  const rows = await tx
    .select({
      account: treasuryAccounts.ledgerAccount,
      currency: treasuryAccounts.currency,
      minor: bankStatements.openingMinor,
    })
    .from(bankStatements)
    .innerJoin(
      treasuryAccounts,
      and(
        eq(treasuryAccounts.companyId, bankStatements.companyId),
        eq(treasuryAccounts.id, bankStatements.treasuryAccountId),
      ),
    )
    .where(and(eq(bankStatements.companyId, companyId), eq(bankStatements.from, date)))
    .orderBy(asc(treasuryAccounts.ledgerAccount), asc(treasuryAccounts.currency));
  return compareStatements(input, rows);
}

/** The evidence a section names, with each file's hash; one the company does not hold refuses. */
async function evidenceOf(tx: Transaction, companyId: string, ids: readonly string[]) {
  const wanted = [...new Set(ids)].sort();
  const rows = await tx
    .select({ id: evidence.id, hash: evidence.hash })
    .from(evidence)
    .where(and(eq(evidence.companyId, companyId), inArray(evidence.id, wanted)))
    .orderBy(asc(evidence.id));
  const missing = wanted.filter((id) => !rows.some((row) => row.id === id));
  requireCondition(
    !missing.length,
    'EVIDENCE',
    'Un document justificativ al reconcilierii nu este disponibil.',
    422,
    { evidenceIds: missing },
  );
  return rows;
}

async function manifestOf(
  tx: Transaction,
  companyId: string,
  input: MigrationInput,
): Promise<MigrationManifest> {
  const { date, rows } = await openingEntries(tx, companyId);
  // A partner named by the figures must be one of the company's.
  const named = [
    ...new Set(
      [input.receivables, input.payables, input.otherItems, input.cashVat].flatMap((section) =>
        section && 'rows' in section ? section.rows.flatMap((row) => row.partyId ?? []) : [],
      ),
    ),
  ];
  const known = named.length
    ? await tx
        .select({ id: parties.id })
        .from(parties)
        .where(and(eq(parties.companyId, companyId), inArray(parties.id, named)))
    : [];
  requireCondition(
    known.length === named.length,
    'PARTY',
    'Un partener din situațiile predate nu este înregistrat în companie.',
    422,
  );
  const sections = reconcileMigration(input, await openingBooks(tx, companyId, date, rows));
  return {
    schema: 'migration-manifest@1',
    companyId,
    date,
    sections,
    figures: Object.fromEntries(
      Object.entries(input).map(([name, figures]) => [name, hashOf(figures as JsonValue)]),
    ),
    entries: rows.map(({ id, number, subject, effectHash }) => ({
      id,
      number,
      subject,
      effectHash,
    })),
    evidence: await evidenceOf(
      tx,
      companyId,
      sections.flatMap((section) => section.evidenceIds),
    ),
    notCovered: [...notCovered],
  };
}
const manifestHash = (manifest: MigrationManifest) => hashOf(manifest as unknown as JsonValue);
const provenSection = (section: MigrationSectionResult) =>
  section.status === 'equal' || section.status === 'not_applicable';

/** The document numbers the figures name. */
const documentsOf = (input: MigrationInput) =>
  [input.receivables, input.payables, input.otherItems, input.cashVat].flatMap((section) =>
    section && 'rows' in section ? section.rows.flatMap((row) => row.document ?? []) : [],
  );

/** A manifest as this caller reads it: to one who may not read personal data, without the CNPs its
 * document numbers and references print, the document's partner's glued to other digits included. */
async function shownManifest(
  tx: Transaction,
  companyId: string,
  reads: PositionAccess,
  manifest: MigrationManifest,
): Promise<MigrationManifest> {
  if (reads.personal) return manifest;
  const partners = await individualsById(
    tx,
    companyId,
    manifest.sections.flatMap((section) =>
      section.differences.flatMap(({ key }) => key.partyId || []),
    ),
  );
  return maskCnps({
    ...manifest,
    sections: manifest.sections.map((section) => ({
      ...section,
      differences: section.differences.map((difference) => {
        const { document, partyId = '' } = difference.key;
        if (!document) return difference;
        const taxId = partners.get(partyId);
        const shown = shownText(reads, document, taxId ? { kind: 'ro_individual', taxId } : null);
        return { ...difference, key: { ...difference.key, document: shown } };
      }),
    })),
  });
}

/** The reconciliation proof, read from the books each time it is asked. */
export class Migration {
  constructor(private readonly commands: Commands) {}

  reconcile(actor: Actor, input: MigrationInput) {
    return this.commands.read(actor, 'migration.reconcile', async (tx, access) => {
      const disclosable = await this.commands.disclosable(tx, actor, access.role);
      const reads = positionAccess(this.commands.identities, actor, disclosable);
      // Whether a figure's document is one of the books' would tell that they hold its CNP.
      if (documentsOf(input).some(asksAboutCnp))
        requirePersonal(
          reads.personal,
          actor,
          'Situațiile predate conțin un CNP în numărul unui document. Le compară doar cineva cu acces la datele personale.',
        );
      const manifest = await manifestOf(tx, actor.companyId, input);
      const statements = await statementsOf(tx, actor.companyId, manifest.date, input);
      const shown = {
        manifest: (await shownManifest(
          tx,
          actor.companyId,
          reads,
          manifest,
        )) as unknown as JsonValue,
        manifestHash: manifestHash(manifest),
        statements: statements as unknown as JsonValue,
        proven: manifest.sections.every(provenSection) && !statements.length,
        active: (await activationOf(tx, actor.companyId)) !== null,
      };
      return disclosable(hashedClasses)
        ? shown
        : this.commands.hashes.within(actor.companyId, shown);
    });
  }
}

/** The executed activation, when the company has one. */
async function activationOf(tx: Transaction, companyId: string) {
  const [row] = await tx
    .select({ id: actionRequests.id })
    .from(actionRequests)
    .innerJoin(
      actionExecutions,
      and(
        eq(actionExecutions.companyId, actionRequests.companyId),
        eq(actionExecutions.requestId, actionRequests.id),
      ),
    )
    .where(
      and(
        eq(actionRequests.companyId, companyId),
        eq(actionRequests.operation, 'migration.activate'),
      ),
    )
    .limit(1);
  return row?.id ?? null;
}

const sectionNames: Record<MigrationSectionResult['section'], string> = {
  trialBalance: 'Balanța de verificare',
  receivables: 'Creanțele pe documente',
  payables: 'Datoriile pe documente',
  otherItems: 'Avansurile, estimările, împrumuturile și personalul',
  bank: 'Casa și băncile',
  assets: 'Mijloacele fixe',
  taxes: 'Obligațiile fiscale',
  cashVat: 'TVA la încasare',
  stock: 'Stocurile',
};

export const activationInput = migrationInput
  .extend({
    /** The manifest the person read (`migration.reconcile`): another one refuses. */
    manifestHash: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

/** Activating the books after a move: approves exactly one manifest, whose sections all agree. */
export const migrationActivateHandler = (
  hashes: WithheldHashes,
): ActionHandler<z.infer<typeof activationInput>> => ({
  operation: 'migration.activate',
  permission: 'review',
  input: activationInput,
  async named(tx, companyId, { manifestHash: given, ...input }) {
    const plain = manifestHash(await manifestOf(tx, companyId, input));
    const keyed = hashes.ofManifest(companyId, plain);
    return { ...input, manifestHash: hashes.named(plain, keyed, given) };
  },
  async preview(tx, companyId, { manifestHash: stated, ...input }) {
    const manifest = await manifestOf(tx, companyId, input);
    const hash = manifestHash(manifest);
    const findings: Finding[] = [];
    if (await activationOf(tx, companyId))
      findings.push({
        code: 'MIGRATION_ACTIVE',
        severity: 'block',
        message: 'Registrele sunt deja activate după preluare.',
      });
    if (hash !== stated)
      findings.push({
        code: 'MANIFEST_CHANGED',
        severity: 'block',
        message:
          'Reconcilierea dă acum alt rezultat decât cel indicat. Refaceți reconcilierea și verificați-o din nou.',
      });
    for (const section of manifest.sections)
      if (!provenSection(section))
        findings.push({
          code: section.status === 'unproven' ? 'MIGRATION_UNPROVEN' : 'MIGRATION_DIFFERENT',
          severity: 'block',
          message:
            section.status === 'unproven'
              ? `${sectionNames[section.section]}: lipsește situația predată sau dovada că nu este cazul.`
              : `${sectionNames[section.section]}: situația predată și registrele nu coincid.`,
          ...(section.differences.length ? { count: section.differences.length } : {}),
        });
    for (const row of await statementsOf(tx, companyId, manifest.date, input))
      findings.push({
        code: 'MIGRATION_STATEMENT',
        severity: 'block',
        message: `Contul ${row.key.account}: extrasul importat începe cu ${row.books} ${row.unit}, iar situația predată arată ${row.outgoing} ${row.unit}.`,
      });
    return {
      blocking: findings.some((finding) => finding.severity === 'block'),
      preview: {
        manifestHash: hash,
        manifest: manifest as unknown as JsonValue,
        findings: findings as unknown as JsonValue,
      },
    };
  },
  async execute(_tx, _actor, _input, _requestId, preview) {
    const shown = preview as { manifestHash: string; manifest: { date: string } };
    return { date: shown.manifest.date, manifestHash: shown.manifestHash };
  },
});
