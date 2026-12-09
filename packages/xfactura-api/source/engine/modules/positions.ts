import { eq, gt, sql } from 'drizzle-orm';
import { z } from 'zod';
import { requireCondition } from 'xfactura-core/errors';
import { openItemKinds } from 'xfactura-core/kernel';
import { documents, openItems } from '../db/schema';
import type { Actor, Commands } from '../kernel/commands';
import { payClasses } from '../kernel/personal';
import { readBookedPositions } from '../kernel/position-reads';
import { bookedPositionView } from '../kernel/views';

export const positionQuery = z
  .object({
    partyId: z.uuid().optional(),
    kind: z.enum(openItemKinds).optional(),
    documentNumberPrefix: z.string().min(1).optional(),
    openOnly: z.boolean().default(true),
    after: z.uuid().optional(),
    limit: z.number().int().min(1).max(200).optional(),
  })
  .strict();

export const openItemInput = z.object({ id: z.uuid() }).strict();

/** The original list fields and the typed identity of the same position. */
export const positionListItem = bookedPositionView
  .pick({
    id: true,
    kind: true,
    currency: true,
    balance: true,
    balanceCurrency: true,
    dueDate: true,
  })
  .extend({
    account: z.string(),
    partyId: z.string(),
    party: z.string().nullable(),
    document: z.string().nullable(),
    position: bookedPositionView,
  });

export class Positions {
  constructor(private readonly commands: Commands) {}

  listPage(actor: Actor, input: z.infer<typeof positionQuery>) {
    return this.commands.read(actor, 'openItems.list', async (tx, access) => {
      const disclosable = await this.commands.disclosable(tx, actor, access.role);
      const prefix = input.documentNumberPrefix;
      const rows = await readBookedPositions(
        tx,
        actor,
        { pay: disclosable(payClasses), personal: disclosable(['personal']) },
        [
          input.partyId ? eq(openItems.partyId, input.partyId) : undefined,
          input.kind ? eq(openItems.kind, input.kind) : undefined,
          prefix ? sql`substr(${documents.number}, 1, length(${prefix})) = ${prefix}` : undefined,
          input.after ? gt(openItems.id, input.after) : undefined,
        ],
        input.openOnly,
        input.limit === undefined ? -1 : input.limit + 1,
      );
      const page = input.limit === undefined ? rows : rows.slice(0, input.limit);
      return {
        items: page.map((position) => ({
          id: position.id,
          kind: position.kind,
          account: position.controlAccount,
          partyId: position.party.id,
          party: position.party.name,
          document: position.document?.number ?? null,
          currency: position.currency,
          balance: position.balance,
          balanceCurrency: position.balanceCurrency,
          dueDate: position.dueDate,
          position,
        })),
        next: rows.length > page.length ? page.at(-1)!.id : null,
      };
    });
  }

  get(actor: Actor, id: string) {
    return this.commands.read(actor, 'openItems.get', async (tx, access) => {
      const disclosable = await this.commands.disclosable(tx, actor, access.role);
      const [position] = await readBookedPositions(
        tx,
        actor,
        { pay: disclosable(payClasses), personal: disclosable(['personal']) },
        [eq(openItems.id, id)],
      );
      requireCondition(position, 'NOT_FOUND', 'Poziția nu este disponibilă.', 404);
      return position;
    });
  }
}
