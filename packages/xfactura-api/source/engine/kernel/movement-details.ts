import type { MovementPart } from 'xfactura-core/bank/statement-document';
import { parseMoney } from 'xfactura-core/money';

/** What a movement keeps of its entry beside its amount, date, text and party (`details_json`).
 * A movement recorded before a fact was read lacks it: absent is unknown, never none. */
export interface MovementDetails {
  /** The bank's code of the operation: MT940's (`NTRF`) or camt's (`PMNT/ICDT/DMCT`). */
  transactionCode?: string;
  bankReference?: string | null;
  remittance?: string[];
  paymentReference?: string;
  counterpartyCui?: string;
  /** The payments of an entry that has several, in the statement's order; empty for one. */
  parts?: MovementPart[];
}

export const movementDetails = (json: string) => JSON.parse(json) as MovementDetails;

/** A batch's payments as the engine's state holds them: their amounts only. */
export function movementParts(json: string, currency: string) {
  const { parts } = movementDetails(json);
  return parts
    ? {
        parts: parts.map((part) => ({
          amountMinor: part.amount === null ? null : parseMoney(part.amount, currency),
        })),
      }
    : {};
}
