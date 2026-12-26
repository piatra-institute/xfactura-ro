import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  sql,
  type SQL,
} from 'drizzle-orm';
import { z } from 'zod';
import { requireCondition } from 'xfactura-core/errors';
import { parseBnrRates } from 'xfactura-core/fx/bnr';
import { workingDaysBetween } from 'xfactura-core/ro/calendar';
import { bucharestDate, dayName, monthEnd, type LocalDate, type Month } from 'xfactura-core/time';
import type { Transaction } from '../db/database';
import { entries, evidence, fxRates, lines, proposals, treasuryAccounts } from '../db/schema';
import type { ObjectStore } from '../adapters/object-store';
import type { Actor, Commands } from '../kernel/commands';
import type { CloseCheck } from '../kernel/periods';

export const bnrImportInput = z.object({ evidenceId: z.uuid() }).strict();
export const rateQuery = z
  .object({ currency: z.string().regex(/^[A-Z]{3}$/), from: z.iso.date(), to: z.iso.date() })
  .strict();

/** BNR publishes on every banking day: this many days without a rate are no holiday. */
export const staleDays = 7;

/**
 * BNR reference rates, kept as published. Rates are public reference data shared by all
 * companies; each import cites the file it came from. A different value for a date already known
 * becomes a new revision rather than replacing the old one.
 */
export class FxRates {
  constructor(
    private readonly commands: Commands,
    private readonly objects: ObjectStore,
  ) {}

  importBnr(actor: Actor, key: string, input: z.infer<typeof bnrImportInput>) {
    return this.commands.run(actor, key, 'fx.importBnr', input, 'write', async (tx) => {
      const [source] = await tx
        .select()
        .from(evidence)
        .where(and(eq(evidence.companyId, actor.companyId), eq(evidence.id, input.evidenceId)));
      requireCondition(source, 'EVIDENCE', 'Documentul justificativ nu este disponibil.', 404);
      const rates = this.published(await this.objects.get(actor.companyId, source.hash));
      let added = 0;
      let revised = 0;
      for (const rate of rates) {
        const [latest] = await tx
          .select()
          .from(fxRates)
          .where(
            and(
              eq(fxRates.source, 'BNR'),
              eq(fxRates.currency, rate.currency),
              eq(fxRates.rateDate, rate.date),
            ),
          )
          .orderBy(desc(fxRates.revision))
          .limit(1);
        if (latest && latest.rate === rate.rate && latest.multiplier === rate.multiplier) continue;
        await tx.insert(fxRates).values({
          source: 'BNR',
          currency: rate.currency,
          rateDate: rate.date,
          revision: (latest?.revision ?? 0) + 1,
          rate: rate.rate,
          multiplier: rate.multiplier,
          publishedAt: rate.date,
          evidenceHash: source.hash,
        });
        if (latest) revised++;
        else added++;
      }
      return { rates: rates.length, added, revised };
    });
  }

  /** A file's rates. One of a day that has not come is no publication of BNR's, and rates are
   * shared: it would mislead every company. */
  private published(bytes: Uint8Array) {
    const rates = parseBnrRates(bytes);
    const today = bucharestDate(this.commands.clock());
    const last = rates.at(-1)!.date;
    requireCondition(
      last <= today,
      'BNR_DATE',
      `Fișierul BNR conține cursuri din ${dayName(last)}, o dată care nu a venit încă.`,
    );
    return rates;
  }

  /**
   * How far the rates known, for any company (they are shared), reach without a hole, in this year
   * and the previous one: `since`, the last banking day (Monday to Friday, less the public
   * holidays) before the first one without rates, null when that is the first of all; the `newest`
   * day known; and the banking days `missing` before it. An operation needs the very day's rate,
   * so one missing day is a hole, unless BNR is known to have published nothing on it
   * (`unpublished`). A day yet to come counts for nothing.
   */
  async reach(
    tx: Pick<Transaction, 'selectDistinct'>,
    today: LocalDate,
    unpublished: readonly string[] = [],
  ) {
    const start = `${Number(today.slice(0, 4)) - 1}-01-01` as LocalDate;
    const days = (
      await tx
        .selectDistinct({ date: fxRates.rateDate })
        .from(fxRates)
        .where(
          and(
            eq(fxRates.source, 'BNR'),
            gte(fxRates.rateDate, start),
            lte(fxRates.rateDate, today),
          ),
        )
        .orderBy(asc(fxRates.rateDate))
    ).map((row) => row.date as LocalDate);
    const known = new Set<string>(days);
    const newest = days.at(-1) ?? null;
    const banking = newest ? workingDaysBetween(start, newest) : [];
    const missing = banking.filter((date) => !known.has(date));
    const hole = missing.find((date) => !unpublished.includes(date));
    const since = hole ? (banking[banking.indexOf(hole) - 1] ?? null) : newest;
    return { since, newest, missing };
  }

  /** The last day a file has rates of. */
  lastDay(bytes: Uint8Array) {
    return this.published(bytes).at(-1)!.date;
  }

  /** Whether a file holds a rate not yet known, or known with another value: one that adds
   * nothing is neither kept nor imported. */
  async adds(tx: Pick<Transaction, 'select'>, bytes: Uint8Array) {
    const rates = this.published(bytes);
    const known = new Map<string, { revision: number; rate: string; multiplier: number }>();
    for (const row of await tx
      .select()
      .from(fxRates)
      .where(
        and(
          eq(fxRates.source, 'BNR'),
          gte(fxRates.rateDate, rates[0]!.date),
          lte(fxRates.rateDate, rates.at(-1)!.date),
        ),
      )) {
      const key = `${row.rateDate}/${row.currency}`;
      if ((known.get(key)?.revision ?? 0) < row.revision) known.set(key, row);
    }
    return rates.some((rate) => {
      const latest = known.get(`${rate.date}/${rate.currency}`);
      return !latest || latest.rate !== rate.rate || latest.multiplier !== rate.multiplier;
    });
  }

  rates(actor: Actor, input: z.infer<typeof rateQuery>) {
    return this.commands.read(actor, 'fx.rates', async (tx) =>
      (
        await tx
          .select()
          .from(fxRates)
          .where(
            and(
              eq(fxRates.source, 'BNR'),
              eq(fxRates.currency, input.currency),
              gte(fxRates.rateDate, input.from),
              lte(fxRates.rateDate, input.to),
            ),
          )
          .orderBy(asc(fxRates.rateDate), asc(fxRates.revision))
      ).map((row) => ({
        date: row.rateDate,
        currency: row.currency,
        rate: row.rate,
        multiplier: row.multiplier,
        revision: row.revision,
      })),
    );
  }
}

/** Month-close warning: foreign-currency balances at month end that were not revalued. */
export const fxChecks: CloseCheck[] = [
  {
    id: 'fx.revaluation',
    async run(tx, companyId, month) {
      const end = monthEnd(month as Month);
      // Monetary balances only: partner items and bank or cash accounts, not revenue lines. The
      // items' lines and the treasury accounts' other lines are read apart, each along its own
      // index (`+` keeps the grouping from choosing the account index for its order); a balance is
      // of one or the other, as it is per item.
      const unrevalued = (monetary: SQL) =>
        tx
          .select({ account: lines.account })
          .from(lines)
          .innerJoin(
            entries,
            and(eq(entries.companyId, lines.companyId), eq(entries.id, lines.entryId)),
          )
          .where(
            and(
              eq(lines.companyId, companyId),
              isNotNull(lines.currency),
              lte(entries.date, end),
              monetary,
            ),
          )
          .groupBy(sql`+${lines.account}`, lines.currency, lines.openItemId)
          .having(
            sql`sum(case ${lines.side} when 'D' then ${lines.currencyMinor} else -${lines.currencyMinor} end) <> 0`,
          )
          .limit(1);
      const foreign =
        (await unrevalued(isNotNull(lines.openItemId)))[0] ??
        (
          await unrevalued(
            and(
              isNull(lines.openItemId),
              inArray(
                lines.account,
                tx
                  .select({ account: treasuryAccounts.ledgerAccount })
                  .from(treasuryAccounts)
                  .where(eq(treasuryAccounts.companyId, companyId)),
              ),
            )!,
          )
        )[0];
      if (!foreign) return [];
      const [revalued] = await tx
        .select({ id: entries.id })
        .from(entries)
        .innerJoin(
          proposals,
          and(eq(proposals.companyId, entries.companyId), eq(proposals.id, entries.proposalId)),
        )
        .where(
          and(
            eq(entries.companyId, companyId),
            eq(entries.date, end),
            eq(proposals.treatmentId, 'fx.revalue'),
          ),
        );
      return revalued
        ? []
        : [
            {
              code: 'FX_NOT_REVALUED',
              severity: 'warn' as const,
              message: `Există solduri în valută nereevaluate la ${end}.`,
            },
          ];
    },
  },
];
