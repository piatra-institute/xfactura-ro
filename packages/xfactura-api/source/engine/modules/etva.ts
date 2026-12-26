import { and, asc, desc, eq, inArray, isNotNull } from 'drizzle-orm';
import { z } from 'zod';
import { requireCondition } from 'xfactura-core/errors';
import { profileAt } from 'xfactura-core/kernel';
import { etvaDifferences, etvaReachesCashVat, type EtvaRule } from 'xfactura-core/ro/etva';
import { vatPeriodEnd } from 'xfactura-core/ro/treatments/vat-settlement';
import type { RuleContext } from 'xfactura-core/rules';
import type { LocalDate } from 'xfactura-core/time';
import { invoiceDocumentSchema } from 'xfactura-core/ubl/invoice-document';
import type { Transaction } from '../db/database';
import { artifactEvents, artifacts, documents, spvMessages, taxEntries } from '../db/schema';
import type { Actor, Commands } from '../kernel/commands';
import { documentBookingRows } from '../kernel/ledger';
import { loadState } from '../kernel/state';
import { periodStart } from './d300';

export const etvaInput = z
  .object({
    period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2]|Q[1-4])$/),
    /** The pre-filled return RO e-TVA (P300), as the D300 elements it fills, in whole lei. */
    prefilled: z.record(z.string().regex(/^R\d+(_\d+)*$/), z.number().int()),
  })
  .strict();

/**
 * The checks RO e-TVA runs on a VAT period, before ANAF does: the period's VAT return against the
 * pre-filled one, row by row, at the significance threshold of OUG nr. 70/2024 art. 5 while it was
 * in force (repealed on 9 March 2026, and never for who applies VAT on collection but for June
 * 2025: the differences alone, without a verdict); and the
 * documents behind the differences: e-Factura invoices of the period not booked, those
 * booked whose VAT is deducted in a later return (the invoice held after its tax point's period),
 * and invoices in the ledger that ANAF's system has not seen through e-Factura.
 */
export class Etva {
  constructor(
    private readonly commands: Commands,
    private readonly rules: (tx: Transaction, companyId: string) => Promise<RuleContext>,
  ) {}

  check(actor: Actor, input: z.infer<typeof etvaInput>) {
    return this.commands.db.read(async (tx) => {
      const declared = await this.declaredRows(tx, actor.companyId, input.period);
      requireCondition(
        declared,
        'D300_MISSING',
        `Pregătiți decontul D300 pentru ${input.period} înainte de comparație.`,
      );
      const start = periodStart(input.period);
      // The rule follows the return's deadline: a quarter's is its last month's.
      const end = vatPeriodEnd(input.period);
      const { loaded } = await loadState(tx, actor.companyId, {
        profile: true,
        taxPeriods: [{ tax: 'VAT', period: input.period }],
      });
      const cashVat = profileAt(loaded, 'vat.cash', end) === 'yes';
      const law = (await this.rules(tx, actor.companyId)).param<EtvaRule>(
        'ro.etva.significance',
        'reporting_period_start',
        `${end.slice(0, 7)}-01` as LocalDate,
      );
      const rule: EtvaRule = cashVat && !etvaReachesCashVat(end) ? { applies: false } : law;
      const threshold = 'applies' in rule ? null : rule;
      const rows = etvaDifferences(declared, input.prefilled, rule, {
        year: Number(end.slice(0, 4)),
        month: Number(end.slice(5, 7)),
      });

      // The documents: e-Factura invoices of the period against the period's VAT ledger.
      const ledger = loaded.taxLedger.get(`VAT|${input.period}`)?.entries ?? [];
      const booked = new Set(
        ledger.flatMap((entry) => (entry.documentId ? [entry.documentId] : [])),
      );
      const messages = await tx
        .select({ documentId: spvMessages.documentId, kind: spvMessages.kind })
        .from(spvMessages)
        .where(
          and(
            eq(spvMessages.companyId, actor.companyId),
            isNotNull(spvMessages.documentId),
            inArray(spvMessages.kind, ['sent', 'received']),
          ),
        );
      const throughSpv = new Set(messages.map((message) => message.documentId!));
      const described = async (ids: string[]) =>
        ids.length
          ? (
              await tx
                .select({ id: documents.id, kind: documents.kind, body: documents.body })
                .from(documents)
                .where(and(eq(documents.companyId, actor.companyId), inArray(documents.id, ids)))
                .orderBy(asc(documents.id))
            ).map((row) => {
              const body = invoiceDocumentSchema.safeParse(JSON.parse(row.body));
              return {
                documentId: row.id,
                kind: row.kind,
                number: body.success ? body.data.number : null,
                issueDate: body.success ? body.data.issueDate : null,
                taxPointDate: body.success ? (body.data.taxPointDate ?? body.data.issueDate) : null,
              };
            })
          : [];
      const absent = (await described([...throughSpv].filter((id) => !booked.has(id)))).filter(
        (item) =>
          item.taxPointDate !== null && item.taxPointDate >= start && item.taxPointDate <= end,
      );
      const notBooked: typeof absent = [];
      const deductedLater: ((typeof absent)[number] & { taxPeriod: string })[] = [];
      for (const item of absent) {
        const standing = await tx.all<{ entryId: string }>(
          documentBookingRows(actor.companyId, item.documentId, { postedOnly: true }),
        );
        if (!standing.length) {
          notBooked.push(item);
          continue;
        }
        const periods = await tx
          .selectDistinct({ period: taxEntries.taxPeriod })
          .from(taxEntries)
          .where(
            and(
              eq(taxEntries.companyId, actor.companyId),
              eq(taxEntries.tax, 'VAT'),
              isNotNull(taxEntries.taxPeriod),
              inArray(
                taxEntries.entryId,
                standing.map((row) => row.entryId),
              ),
            ),
          );
        const later = periods.map((row) => row.period!).find((held) => vatPeriodEnd(held) > end);
        if (later) deductedLater.push({ ...item, taxPeriod: later });
      }
      const outsideEfactura = await described([...booked].filter((id) => !throughSpv.has(id)));
      return {
        period: input.period,
        threshold,
        rows,
        significant: threshold ? rows.filter((row) => row.significant).length : null,
        ...(threshold
          ? {}
          : {
              notice:
                'applies' in law
                  ? `Pentru această perioadă legea nu mai prevede un prag al diferențelor semnificative și nici notificarea de conformare RO e-TVA (OUG nr. 13/2026 art. IV, de la 9 martie 2026).${cashVat ? ' Pentru firmele care aplică TVA la încasare, cele două erau suspendate și înainte de abrogare (OUG nr. 89/2025 art. XIII).' : ''} Diferențele sunt arătate ca să le puteți verifica.`
                  : 'Pragul diferențelor semnificative și notificarea de conformare RO e-TVA nu priveau, pentru această perioadă, firmele care aplică TVA la încasare (OUG nr. 87/2024 art. III pct. 13, OG nr. 22/2025 art. V alin. (2), OUG nr. 89/2025 art. XIII). Diferențele sunt arătate ca să le puteți verifica.',
            }),
        documents: { notBooked, deductedLater, outsideEfactura },
      };
    });
  }

  /** The rows of the period's latest VAT return in the engine that is not superseded. */
  private async declaredRows(tx: Transaction, companyId: string, period: string) {
    const rows = await tx
      .select()
      .from(artifacts)
      .where(
        and(
          eq(artifacts.companyId, companyId),
          eq(artifacts.kind, 'D300'),
          eq(artifacts.period, period),
        ),
      )
      .orderBy(desc(artifacts.createdAt));
    for (const row of rows) {
      const steps = await tx
        .select()
        .from(artifactEvents)
        .where(and(eq(artifactEvents.companyId, companyId), eq(artifactEvents.artifactId, row.id)))
        .orderBy(asc(artifactEvents.seq));
      if (steps.some((step) => step.state === 'superseded')) continue;
      const summary = JSON.parse(steps[0]!.detail ?? '{}') as { rows?: Record<string, number> };
      if (summary.rows) return summary.rows;
    }
    return undefined;
  }
}
