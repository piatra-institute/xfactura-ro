import { and, eq, inArray } from 'drizzle-orm';
import { LEDGER_CURRENCY, parseMoney } from 'xfactura-core/money';
import {
  pitDoubts,
  type Doubt,
  type DoubtItem,
  type LedgerEntry,
  type LedgerItem,
  type NatureCatalogue,
} from 'xfactura-core/ro/pit';
import { RuleGapError, type RuleContext } from 'xfactura-core/rules';
import type { LocalDate } from 'xfactura-core/time';
import type { Transaction } from '../db/database';
import { entries, openItems, proposals } from '../db/schema';
import { entryStands } from '../kernel/ledger';
import { costsAnswer, entryTexts, pitAnswers, yearAssetAnswer } from '../kernel/pit-marks';

/** Treatments whose liabilities are written by a person, not computed by the engine. */
const manual = new Set(['ledger.general', 'bank.settle', 'cash.record']);

const chunks = <T>(values: readonly T[], size = 500) =>
  Array.from({ length: Math.ceil(values.length / size) }, (_, index) =>
    values.slice(index * size, (index + 1) * size),
  );

/**
 * What a year's entries leave open for the income tax (`pitDoubts`): the entries given are those
 * whose amounts the year's register reads. A reversed entry is left out, with its reversal.
 */
export async function yearDoubts(
  tx: Transaction,
  companyId: string,
  rules: RuleContext,
  found: readonly LedgerEntry[],
  items: ReadonlyMap<string, LedgerItem>,
  catalogue: NatureCatalogue,
): Promise<Doubt[]> {
  const unique = [...new Map(found.map((entry) => [entry.id, entry])).values()].filter(
    (entry) => entry.journalCode !== 'DESCHIDERE',
  );
  const standing = new Set<string>();
  for (const part of chunks(unique.map((entry) => entry.id)))
    for (const row of await tx
      .select({ id: entries.id })
      .from(entries)
      .where(
        and(
          eq(entries.companyId, companyId),
          inArray(entries.id, part),
          entryStands('"acc_entries"'),
        ),
      ))
      standing.add(row.id);
  const considered = unique
    .filter((entry) => standing.has(entry.id))
    .sort((a, b) => (a.date === b.date ? a.seq - b.seq : a.date < b.date ? -1 : 1));
  const texts = await entryTexts(tx, companyId, considered);
  const answers = await pitAnswers(tx, companyId);
  const computed = new Set<string>();
  for (const part of chunks([...items.keys()]))
    for (const row of await tx
      .select({ id: openItems.id, treatment: proposals.treatmentId, journal: entries.journalCode })
      .from(openItems)
      .innerJoin(
        entries,
        and(eq(entries.companyId, openItems.companyId), eq(entries.id, openItems.originEntryId)),
      )
      .innerJoin(
        proposals,
        and(eq(proposals.companyId, entries.companyId), eq(proposals.id, entries.proposalId)),
      )
      .where(and(eq(openItems.companyId, companyId), inArray(openItems.id, part))))
      if (row.journal !== 'DESCHIDERE' && !manual.has(row.treatment)) computed.add(row.id);
  /** The value a fixed asset starts at on a date, or null for a date the register has none for
   * (before 2026): the year's purchases are then asked about without being compared. */
  const threshold = (date: LocalDate) => {
    try {
      return parseMoney(
        rules.param<string>('ro.profit.asset_threshold', 'asset_commissioning_date', date),
        LEDGER_CURRENCY,
      );
    } catch (error) {
      if (!(error instanceof RuleGapError)) throw error;
      return null;
    }
  };
  return pitDoubts(
    considered.map((entry) => {
      const asset = answers.asset.get(entry.id)?.asset;
      const yearAsset = yearAssetAnswer(answers, entry)?.asset;
      const payment = answers.payment.get(entry.id);
      return {
        ...entry,
        ...texts.get(entry.id)!,
        notVehicle: answers.vehicle.get(entry.id)?.note !== undefined,
        apart: costsAnswer(answers.costs, entry.date) !== undefined,
        ...(yearAsset === undefined ? {} : { yearAsset }),
        ...(payment?.paid === 'business_tax' ? { business: payment.accounts } : {}),
        ...(asset === undefined ? {} : { asset }),
      };
    }),
    new Map(
      [...items].map(([id, item]): [string, DoubtItem] => [
        id,
        { ...item, computed: computed.has(id) },
      ]),
    ),
    catalogue,
    threshold,
  );
}
