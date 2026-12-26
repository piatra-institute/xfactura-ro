import { sql } from 'drizzle-orm';
import { formatMoney } from 'xfactura-core/money';
import { invoiceKinds } from 'xfactura-core/ro/treatments/invoices';
import { dayName } from 'xfactura-core/time';
import type { Detector, Draft } from '../kernel/work';
import {
  cleanIdentifierText,
  dateLabel,
  idLabel,
  minorLabel,
  textLabel,
} from '../kernel/work-names';

/**
 * The invoices past the due date they state (BT-9) that the books still hold unpaid, received and
 * issued, one item each. An invoice that states no due date is never here: when it falls due is a
 * matter of contract or of law, which nobody told the engine. A person sets one aside
 * (`work.dispose`) until its balance changes.
 */
export const overdueDetector: Detector = {
  id: 'overdue',
  kinds: ['invoice.overdue'],
  async list({ tx, companyId, today }, page) {
    const rows = await tx.all<{
      id: string;
      kind: string;
      number: string | null;
      party_id: string;
      currency: string;
      due: string;
      minor: number | bigint;
    }>(sql`
      select d.id, d.kind, d.number, max(o.party_id) as party_id, o.currency,
        min(coalesce(o.due_date, json_extract(d.body_json, '$.dueDate'))) as due,
        sum(case when l.side = o.normal_side then 1 else -1 end
          * coalesce(l.currency_minor, l.bani)) as minor
      from acc_open_items o
      join acc_documents d on d.company_id = o.company_id and d.id = o.document_id
      join acc_lines l on l.company_id = o.company_id and l.open_item_id = o.id
      where o.company_id = ${companyId} and o.kind in ('payable', 'receivable')
        and d.kind in (${invoiceKinds.sale}, ${invoiceKinds.purchase})
        -- The invoice's own item, not what its partner owes the other way.
        and o.normal_side = case d.kind when ${invoiceKinds.sale} then 'D' else 'C' end
        and coalesce(o.due_date, json_extract(d.body_json, '$.dueDate')) < ${today}
        and ${page.only === undefined ? sql`d.id > ${page.after ?? ''}` : sql`d.id = ${page.only}`}
      group by d.id having minor > 0
      order by d.id limit ${page.limit + 1}`);
    const items = rows.slice(0, page.limit).map((row): Draft => {
      const sale = row.kind === invoiceKinds.sale;
      const minor = BigInt(row.minor);
      return {
        kind: 'invoice.overdue',
        subject: { kind: 'document', id: row.id },
        severity: 'info',
        due: row.due,
        period: null,
        message: cleanIdentifierText(
          `Factura ${row.number ?? 'fără număr'}, scadentă la ${dayName(row.due)}, nu este ${sale ? 'încasată' : 'plătită'} integral în registre: rest ${formatMoney(minor, row.currency)} ${row.currency}.`,
        ),
        details: {
          number: row.number,
          partyId: row.party_id,
          dueDate: row.due,
          outstandingMinor: String(minor),
          currency: row.currency,
        },
        labels: {
          number: textLabel('Factura'),
          partyId: idLabel('Partener', 'party'),
          dueDate: dateLabel('Scadență'),
          outstandingMinor: minorLabel('Rest', { currencyKey: 'currency' }),
          currency: textLabel('Monedă'),
        },
        next: [
          { operation: 'documents.get', by: 'agent', inputHint: { id: row.id } },
          {
            operation: 'work.dispose',
            by: 'human',
            inputHint: { disposition: 'dealt_with' },
          },
        ],
        cursor: row.id,
      };
    });
    return { items, next: rows.length > page.limit ? items.at(-1)!.cursor : null };
  },
};
