import { describe, expect, test } from 'bun:test';
import {
  turnoverKey,
  type Loaded,
  type OpenItemState,
  type PartyRecord,
  type ProfileFact,
} from '../src/kernel';
import { parseMoney } from '../src/money';
import { roRegister } from '../src/ro/register';
import { emptyLoaded } from '../src/ro/reviews/specs/world';
import { cashInput, cashMovement } from '../src/ro/treatments/cash';
import { RuleContext } from '../src/rules';
import type { LocalDate } from '../src/time';

// Legea nr. 70/2015 as OUG nr. 115/2023 art. LXIV left it. Synthetic people and amounts.
const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [PERSON, COMPANY, SLIP, ITEM] = [ID(1), ID(2), ID(3), ID(4)];
const party = (id: string, kind: PartyRecord['kind']): PartyRecord => ({
  id,
  kind,
  country: 'RO',
  taxId: null,
  name: kind,
});

function movement(
  input: Record<string, unknown>,
  options: { form?: string; settles?: string; origin?: string } = {},
) {
  const parsed = cashInput.parse({
    account: '5311',
    date: '2027-01-15',
    number: 'N-1',
    partyId: PERSON,
    evidenceId: SLIP,
    ...input,
  });
  const profile: ProfileFact[] = options.form
    ? [{ axis: 'entity.form', value: options.form, effectiveFrom: '2026-01-01' as LocalDate }]
    : [];
  const item: OpenItemState = {
    id: ITEM,
    kind: 'payable',
    controlAccount: options.settles ?? '4551',
    partyId: PERSON,
    currency: 'RON',
    normalSide: 'C',
    mayReverse: false,
    balanceBani: parseMoney('30000.00', 'RON'),
    balanceMinor: parseMoney('30000.00', 'RON'),
    documentId: null,
    dueDate: null,
    originEntryId: ID(9),
    movements: 1,
    ...(options.origin
      ? {
          origin: {
            treatmentId: options.origin,
            subject: 'x',
            date: '2026-12-01' as LocalDate,
            tag: null,
          },
        }
      : {}),
  };
  const plan = cashMovement.plan(parsed);
  const loaded: Loaded = {
    ...emptyLoaded(profile),
    evidence: new Map([
      [SLIP, { id: SLIP, hash: 'h', filename: 'dp.pdf', mediaType: 'application/pdf' }],
    ]),
    parties: new Map([
      [PERSON, party(PERSON, 'ro_individual')],
      [COMPANY, party(COMPANY, 'ro_legal_entity')],
    ]),
    openItems: new Map([[ITEM, item]]),
    turnover: new Map([
      [
        turnoverKey(plan.turnover![0]!),
        [{ account: '5311', debit: parseMoney('20000.00', 'RON'), credit: 0n }],
      ],
    ]),
  };
  return cashMovement.evaluate(parsed, loaded, new RuleContext(roRegister(), 'preview'));
}
const codes = (evaluation: ReturnType<typeof movement>) =>
  evaluation.issues.map((issue) => `${issue.severity} ${issue.code}`);
const receipt = (account: string, amount: string, extra: Record<string, unknown> = {}) => ({
  direction: 'receipt',
  opens: [{ account, amount }],
  ...extra,
});
const payment = (account: string, amount: string, extra: Record<string, unknown> = {}) => ({
  direction: 'payment',
  opens: [{ account, amount }],
  ...extra,
});

describe('loans in cash (art. 4 alin. (4), art. 12 alin. (3))', () => {
  test('an individual’s loan is confirmed at any amount, received or repaid, and still booked', () => {
    const lent = movement(receipt('4551', '100.00'));
    expect(codes(lent)).toEqual(['ack CASH_LOAN']);
    expect(lent.issues[0]!.message).toContain('amenda este de 25% din sumă, dar cel puțin 500 lei');
    expect(lent.effect).not.toBeNull();
    const repaid = movement({
      direction: 'payment',
      allocations: [{ openItem: ITEM, amount: '8000.00' }],
    });
    expect(codes(repaid)).toEqual(['ack CASH_LOAN']);
    expect(repaid.effect).not.toBeNull();
    // Over 10,000 lei: the prohibition, not the limit, whose exceptions do not reach loans.
    expect(codes(movement(receipt('4551', '12000.00')))).toEqual(['ack CASH_LOAN']);
  });

  test('a loan granted, booked straight to 2675, is one too', () => {
    const line = (account: string) =>
      movement({ direction: 'payment', lines: [{ account, amount: '1000.00' }] });
    expect(codes(line('2675'))).toEqual(['ack CASH_LOAN']);
    expect(codes(line('6588'))).toEqual([]);
  });

  test('a company’s loan has the operators’ limit; the owner of a PFA lends nothing, once confirmed as the owner', () => {
    expect(codes(movement(receipt('4551', '4000.00', { partyId: COMPANY })))).toEqual([]);
    expect(codes(movement(receipt('4551', '6000.00', { partyId: COMPANY })))).toEqual([
      'ack CASH_LIMIT',
    ]);
    for (const form of ['pfa', 'ii', 'if']) {
      const own = movement(receipt('4551', '1000.00'), { form });
      expect(codes(own)).toEqual(['ack CASH_OWNER']);
      expect(own.effect).not.toBeNull();
    }
    expect(codes(movement(receipt('4551', '1000.00'), { form: 'srl' }))).toEqual(['ack CASH_LOAN']);
  });

  test('other debtors and creditors may hold a loan: the person is asked', () => {
    expect(codes(movement(receipt('462', '100.00')))).toEqual(['ack CASH_FINANCING']);
    expect(codes(movement(payment('461', '100.00')))).toEqual(['ack CASH_FINANCING']);
    // Settling one gives the money back.
    const back = movement(
      { direction: 'payment', allocations: [{ openItem: ITEM, amount: '100.00' }] },
      { settles: '462' },
    );
    expect(codes(back)).toEqual(['ack CASH_FINANCING']);
    expect(back.issues[0]!.message).toContain(
      'către o persoană fizică, pe creditori diverși (462)',
    );
  });
});

describe('items whose origin says what they are', () => {
  test('a credit note’s refund paid back is no loan; more money taken on it, or an item of the bank’s, is asked about', () => {
    const settle = (direction: 'payment' | 'receipt', origin: string) =>
      codes(
        movement(
          { direction, allocations: [{ openItem: ITEM, amount: '100.00' }] },
          { settles: '462', origin },
        ),
      );
    expect(settle('payment', 'invoices.credit')).toEqual([]);
    expect(settle('receipt', 'invoices.credit')).toEqual(['ack CASH_FINANCING']);
    expect(settle('payment', 'bank.settle')).toEqual(['ack CASH_FINANCING']);
  });
});

describe('advances for expenses (art. 3 alin. (1) lit. e), alin. (4))', () => {
  test('5,000 lei a person a day, not the 10,000 of other cash with an individual', () => {
    expect(codes(movement(payment('542', '5000.00')))).toEqual([]);
    const over = movement(payment('542', '5000.01'));
    expect(codes(over)).toEqual(['ack CASH_LIMIT']);
    expect(over.issues[0]!.message).toContain('plafonul zilnic de 5000 lei de persoană');
  });
});
