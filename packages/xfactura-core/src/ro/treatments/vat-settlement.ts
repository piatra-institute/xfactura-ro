import { z } from 'zod';
import {
  vatPeriodOf,
  type Effect,
  type Issue,
  type LineSpec,
  type OpenItemState,
  type Treatment,
} from '../../kernel';
import { formatMoney } from '../../money';
import { parseLocalDate } from '../../time';
import { isUnitemizedOpening } from '../taxaccount/opening';
import { parseTag, refundRequested } from '../taxaccount/obligations';
import { taxDue } from './due';
import { vatPeriodEnd, vatPeriodStart } from '../vat-periods';

export { vatPeriodEnd, vatPeriodStart };

const block = (code: string, message: string, path?: string): Issue => ({
  code,
  severity: 'block',
  message,
  ...(path === undefined ? {} : { path }),
});

export const vatSettlementInput = z
  .object({
    /** The VAT period: a month (2026-10) or, for quarterly payers, a quarter (2026-Q4). */
    period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2]|Q[1-4])$/),
    date: z
      .string()
      .refine((value): boolean => /^\d{4}-\d{2}-\d{2}$/.test(value))
      .transform((value) => parseLocalDate(value)),
    /** The tax authority (ANAF) as a partner: the payable or refundable balance is owed to or by it. */
    authorityId: z.uuid(),
    /** The VAT return or worksheet the settlement follows. */
    evidenceId: z.uuid(),
    /** A later round settles entries that reached the period after an earlier settlement. */
    round: z.number().int().min(1).max(99).default(1),
    /**
     * Offsets VAT to recover carried forward from earlier periods (open 4424 items of the
     * authority, oldest first) against this period's VAT payable, as the return carries it.
     */
    offsetCarried: z.boolean().default(false),
  })
  .strict();
export type VatSettlementInput = z.infer<typeof vatSettlementInput>;

/**
 * Settles a VAT period: clears what its tax entries booked on 4427 (output) and 4426 (deductible
 * input), net of earlier settlement rounds, into 4423 (payable) when output exceeds input, or
 * 4424 (refundable) otherwise, as an open item of the tax authority. VAT not yet chargeable or
 * deductible (4428, the entries without exigibility) is not part of it. Whether a refundable balance is refunded or carried forward is the
 * return's choice and a separate entry.
 */
export const vatSettlement: Treatment<VatSettlementInput> = {
  id: 'vat.settle',
  version: 1,
  description:
    'Regularizarea TVA a unei perioade: TVA colectată și deductibilă închise în TVA de plată (4423) sau de recuperat (4424).',
  input: vatSettlementInput,
  agent: true,
  summary:
    'VAT settlement of a period: output and input VAT closed into VAT payable (4423) or recoverable (4424).',
  toolset: 'tax',
  dataClasses: ['books', 'tax'],
  subject: (input) => `vat.settle:${input.period}:${input.round}`,
  plan: (input) => ({
    evidence: [input.evidenceId],
    parties: [input.authorityId],
    taxPeriods: [{ tax: 'VAT', period: input.period }],
    profile: true,
    ...(input.offsetCarried
      ? {
          vatRefunds: true,
          openItems: [
            {
              partyId: input.authorityId,
              kind: 'tax.receivable' as const,
              openOnly: true,
              origins: true,
            },
          ],
        }
      : {}),
  }),
  evaluate(input, loaded, rules) {
    const issues: Issue[] = [];
    const end = vatPeriodEnd(input.period);
    if (!loaded.evidence.has(input.evidenceId))
      issues.push(block('EVIDENCE', 'Documentul justificativ nu este disponibil.', 'evidenceId'));
    const authority = loaded.parties.get(input.authorityId);
    if (authority?.kind !== 'ro_public_institution')
      issues.push(
        block(
          'AUTHORITY',
          'Partenerul trebuie să fie autoritatea fiscală (instituție publică).',
          'authorityId',
        ),
      );
    if (vatPeriodOf(loaded, end) !== input.period)
      issues.push(
        block(
          'VAT_PERIOD',
          `Perioada fiscală a companiei pentru ${end} este ${vatPeriodOf(loaded, end)}, nu ${input.period}.`,
          'period',
        ),
      );
    if (input.date < end)
      issues.push(
        block(
          'SETTLEMENT_DATE',
          `Regularizarea se face după încheierea perioadei (${end}).`,
          'date',
        ),
      );

    const ledger = loaded.taxLedger.get(`VAT|${input.period}`);
    // VAT not yet chargeable (deferred on 4428 under VAT on collection) is not the period's.
    const sum = (direction: 'output' | 'input') =>
      (ledger?.entries ?? [])
        .filter((entry) => entry.direction === direction && entry.exigibility !== null)
        .reduce((total, entry) => total + entry.ledgerBani, 0n);
    // Earlier rounds: debits of 4427 and credits of 4426 already cleared part of the period.
    const settled = (account: string, side: 'D' | 'C') =>
      (ledger?.settlements ?? [])
        .filter((line) => line.account === account)
        .reduce((total, line) => total + (line.side === side ? line.bani : -line.bani), 0n);
    const output = sum('output') - settled('4427', 'D');
    const input_ = sum('input') - settled('4426', 'C');
    if (output === 0n && input_ === 0n)
      issues.push(
        block('NOTHING_TO_SETTLE', `Perioada ${input.period} nu are TVA de regularizat.`),
      );
    if (issues.length) return { effect: null, issues };

    const taxSettlement = { tax: 'VAT', period: input.period };
    const lines: LineSpec[] = [];
    if (output !== 0n) lines.push({ account: '4427', side: 'D', bani: output, taxSettlement });
    if (input_ !== 0n) lines.push({ account: '4426', side: 'C', bani: input_, taxSettlement });
    const balance = output - input_;
    const payable = balance > 0n;
    const item = {
      ref: 'vat',
      kind: payable ? ('tax.payable' as const) : ('tax.receivable' as const),
      controlAccount: payable ? '4423' : '4424',
      partyId: input.authorityId,
      currency: 'RON',
      normalSide: payable ? ('C' as const) : ('D' as const),
      mayReverse: false,
      // VAT payable is due with the period's return (art. 323 alin. (1)); a refund has no due date.
      ...(payable
        ? taxDue('D300', vatPeriodStart(input.period).slice(0, 7), end.slice(0, 7), rules, issues)
        : {}),
    };
    const unknown = [...loaded.openItems.values()].filter(
      (open) =>
        open.controlAccount === '4424' && open.balanceBani > 0n && isUnitemizedOpening(open),
    );
    if (payable && input.offsetCarried && unknown.length)
      issues.push({
        code: 'VAT_CARRIED_UNKNOWN',
        severity: 'ack',
        message: `TVA de recuperat preluată la deschidere fără perioadă (${formatMoney(
          unknown.reduce((sum, open) => sum + open.balanceBani, 0n),
          'RON',
        )} lei) nu se compensează: nu se știe dacă a fost reportată sau cerută la rambursare. Defalcați-o întâi (Preluarea obligațiilor fiscale).`,
        details: { openItems: unknown.map((open) => open.id) },
      });
    let remaining = payable ? balance : -balance;
    // The period a balance to recover comes from: as itemized at the opening, or as settled here.
    const periodOf = (open: OpenItemState) =>
      parseTag(open.origin?.tag ?? null)?.period ??
      (open.origin?.treatmentId === 'vat.settle' ? open.origin.subject.split(':')[1]! : null);
    const ageOf = (open: OpenItemState) => {
      const period = periodOf(open);
      return period && /^\d{4}-(\d{2}|Q[1-4])$/.test(period)
        ? vatPeriodEnd(period)
        : (open.origin?.date ?? '');
    };
    // A return that asked for a refund asked for all it had carried until then, and leaves it to
    // ANAF until the request is withdrawn (Codul fiscal art. 303 alin. (7)–(8)): the next return
    // starts without it.
    const claimedUntil = [...(loaded.vatRefunds ?? [])].map(vatPeriodEnd).sort().at(-1) ?? '';
    const refunds = [...loaded.openItems.values()].filter(
      (open) =>
        open.kind === 'tax.receivable' &&
        open.controlAccount === '4424' &&
        open.currency === 'RON' &&
        open.partyId === input.authorityId &&
        open.balanceBani > 0n &&
        parseTag(open.origin?.tag ?? null)?.kind !== refundRequested &&
        !isUnitemizedOpening(open) &&
        ageOf(open) <= claimedUntil,
    );
    if (payable && input.offsetCarried && refunds.length)
      issues.push({
        code: 'VAT_REFUND_REQUESTED',
        severity: 'info',
        message: `TVA de recuperat pentru ${refunds.map((open) => periodOf(open) ?? open.origin?.date).join(', ')} (${formatMoney(
          refunds.reduce((sum, open) => sum + open.balanceBani, 0n),
          'RON',
        )} lei) nu se compensează: rambursarea ei a fost cerută prin decont.`,
        details: { openItems: refunds.map((open) => open.id) },
      });
    if (payable && input.offsetCarried)
      for (const carried of [...loaded.openItems.values()]
        .filter(
          (open) =>
            open.kind === 'tax.receivable' &&
            open.controlAccount === '4424' &&
            open.currency === 'RON' &&
            open.partyId === input.authorityId &&
            open.balanceBani > 0n &&
            // A carried-in balance whose refund was asked for is ANAF's to settle; one nobody
            // itemized is not known to be carried forward.
            parseTag(open.origin?.tag ?? null)?.kind !== refundRequested &&
            !refunds.includes(open) &&
            !isUnitemizedOpening(open),
        )
        .sort((a, b) =>
          ageOf(a) === ageOf(b) ? (a.id < b.id ? -1 : 1) : ageOf(a) < ageOf(b) ? -1 : 1,
        )) {
        if (remaining === 0n) break;
        const taken = carried.balanceBani < remaining ? carried.balanceBani : remaining;
        lines.push({
          account: '4424',
          side: 'C',
          bani: taken,
          openItem: carried.id,
          partyId: input.authorityId,
        });
        remaining -= taken;
      }
    if (remaining !== 0n)
      lines.push({
        account: item.controlAccount,
        side: payable ? 'C' : 'D',
        bani: remaining,
        openItem: item.ref,
        partyId: input.authorityId,
      });
    const effect: Effect = {
      schema: 'effect@1',
      date: input.date,
      journalClass: 'general',
      journalCode: 'TVA',
      description: `Regularizare TVA ${input.period}${input.round > 1 ? ` (runda ${input.round})` : ''}`,
      lines,
      openItems: remaining === 0n ? [] : [item],
      taxEntries: [],
      schedules: [],
      explanation: {
        summary: `TVA colectată ${formatMoney(output, 'RON')}, deductibilă ${formatMoney(input_, 'RON')}: ${
          balance === 0n
            ? 'sold zero'
            : `${payable ? 'de plată' : 'de recuperat'} ${formatMoney(payable ? balance : -balance, 'RON')}`
        } lei.`,
        details: { period: input.period, round: input.round, entries: ledger?.entries.length ?? 0 },
      },
    };
    return { effect, issues };
  },
};
