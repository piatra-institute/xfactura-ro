import { and, eq, sql } from 'drizzle-orm';
import { isValidIban } from 'xfactura-core/ro/identifiers';
import type { Transaction } from '../db/database';
import { bankMovements } from '../db/schema';
import { entryStands } from './ledger';
import { movementDetails } from './movement-details';

const compact = (iban: string) => iban.replace(/\s+/g, '').toUpperCase();

/**
 * Whether a policy may post an exact invoice's money by the account it moved through. Money
 * received may. A payment may only when the bank states one account it can be read from, and a
 * standing payment to that same account was booked to the same partner by a posting a person
 * approved: not one a policy posted, nor what an invoice states. An entry of several payments
 * never is. It is looked up when the policy is about to post, on what the books say then.
 */
export async function paidBefore(
  tx: Transaction,
  companyId: string,
  movementId: string,
  partyIds: readonly string[],
): Promise<boolean> {
  const [movement] = await tx
    .select()
    .from(bankMovements)
    .where(and(eq(bankMovements.companyId, companyId), eq(bankMovements.id, movementId)));
  if (!movement || (movementDetails(movement.details).parts?.length ?? 0) > 1) return false;
  if (movement.amountMinor > 0n) return true;
  const { counterpartyAccount } = movement;
  if (!counterpartyAccount || !isValidIban(counterpartyAccount) || partyIds.length !== 1)
    return false;
  const account = compact(counterpartyAccount);
  const [partyId] = partyIds;
  for (const row of await tx.all<{
    account: string | null;
    details: string;
    input: string;
    partners: number | bigint;
  }>(sql`
    select m.counterparty_account as account, m.details_json as details, v.input_json as input,
      (select count(distinct l.party_id) from acc_lines l
        where l.company_id = e.company_id and l.entry_id = e.id) as partners
    from acc_entries e
    join acc_proposals p on p.company_id = e.company_id and p.id = e.proposal_id
    join acc_proposal_versions v on v.company_id = p.company_id and v.proposal_id = p.id
      and v.version = e.version
    join acc_bank_movements m on m.company_id = p.company_id
      and p.subject_key = 'movement:' || m.id
    where e.company_id = ${companyId} and e.policy_id is null and m.amount_minor < 0
      and m.id <> ${movementId} and ${entryStands('e')}
      and exists (select 1 from acc_lines l where l.company_id = e.company_id
        and l.entry_id = e.id and l.party_id = ${partyId!})`)) {
    const { parts = [] } = movementDetails(row.details);
    if (parts.length < 2) {
      if (row.account && compact(row.account) === account && Number(row.partners) === 1)
        return true;
      continue;
    }
    // Of a batch, only the payments booked to the partner tell its accounts.
    const input = JSON.parse(row.input) as {
      allocations?: { openItem: string; part?: number }[];
      opens?: { partyId: string; part?: number }[];
    };
    const booked = new Set(
      (input.opens ?? []).flatMap((open) => (open.partyId === partyId ? [open.part] : [])),
    );
    for (const { openItem, part } of input.allocations ?? []) {
      const stated = part && parts[part - 1]?.counterpartyAccount;
      if (!stated || compact(stated) !== account) continue;
      const [item] = await tx.all<{ party: string }>(
        sql`select party_id as party from acc_open_items
          where company_id = ${companyId} and id = ${openItem}`,
      );
      if (item?.party === partyId) booked.add(part);
    }
    if (
      parts.some(
        (part, index) =>
          booked.has(index + 1) &&
          part.counterpartyAccount &&
          compact(part.counterpartyAccount) === account,
      )
    )
      return true;
  }
  return false;
}
