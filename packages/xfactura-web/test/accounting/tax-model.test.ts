/// <reference types="bun" />
import { describe, expect, test } from 'bun:test';
import { plainMessage } from '../../components/accounting/finding-blocks';
import { heldProposal } from '../../components/accounting/posting-model';
import {
  designatable,
  distributedExcess,
  distributionRound,
  isOverdue,
  isTreasury,
  missingFact,
  obligationName,
  owedFirst,
  isBudgetPayment,
  paymentInput,
  paymentTargets,
  presentDistribution,
  refundInput,
  repayable,
  settledFrom,
  taxItemLabel,
  typedAmounts,
  withoutDueDate,
  type TaxItem,
} from '../../components/accounting/tax-model';
import {
  hasCollector,
  stepSection,
  type WorkStepView,
} from '../../components/accounting/work-model';

const item = (openItem: string, changes: Partial<TaxItem> = {}): TaxItem => ({
  openItem,
  authorityId: 'anaf',
  account: '444',
  claim: false,
  type: 'salary_tax',
  period: '2026-10',
  category: 'withheld',
  due: '2026-11-25',
  singleAccount: true,
  designatable: false,
  balance: '100.00',
  opening: null,
  ...changes,
});
const own = { singleAccount: false };
const fine = item('fine', {
  type: 'fine',
  account: '4481',
  category: 'principal',
  designatable: true,
});
const claim = (openItem: string, type: string, balance: string) =>
  item(openItem, { claim: true, type, balance, due: null, category: null, singleAccount: false });
const movement = { movementId: 'm', authorityId: 'anaf' };

describe('what is owed to the state', () => {
  test('the overdue come first, by due date, and an unknown due date last; claims are apart', () => {
    const items = [
      item('unknown', { due: null }),
      item('next'),
      claim('claim', 'refundable', '5.00'),
      item('late', { due: '2026-10-26' }),
    ];
    expect(owedFirst(items).map(({ openItem }) => openItem)).toEqual(['late', 'next', 'unknown']);
    expect(items.map((one) => isOverdue(one, '2026-11-25'))).toEqual([false, false, false, true]);
  });

  test('an obligation has the name of its tax, or of its account when the engine cannot tell', () => {
    expect(obligationName(item('a', { type: 'cas', category: 'accessory' }))).toBe(
      'Contribuția de asigurări sociale (accesorii)',
    );
    expect(obligationName(item('a', { type: 'other', account: '447', category: null }))).toBe(
      'Cont 447',
    );
    expect(
      obligationName({ type: 'excess', account: '4482', category: null, distributes: 'vat' }),
    ).toBe('Sumă plătită în plus: Taxa pe valoarea adăugată');
    expect(taxItemLabel(item('a', { type: 'vat', balance: '1210.00' }))).toBe(
      'Taxa pe valoarea adăugată octombrie 2026 · scadentă la 25.11.2026 · sold 1.210,00 RON',
    );
  });
});

describe('the input of a payment', () => {
  const vat = item('vat', { type: 'vat', ...own, due: null });
  const undated = item('undated', { due: null });
  const items = [fine, vat, undated, item('rent', { type: 'rent_tax', ...own })];

  test('it goes to the single account or to a tax’s own one', () => {
    expect(paymentTargets(items).map(({ id }) => id)).toEqual(['single', 'vat', 'cam', 'rent_tax']);
    expect(paymentTargets([]).map(({ id }) => id)).toEqual(['single', 'vat', 'cam']);
  });

  test('only what the law lets the payer choose may be named, and only in the single account', () => {
    expect(designatable(items, 'single')).toEqual([fine]);
    expect(designatable(items, 'vat')).toEqual([]);
  });

  test('a due date is asked for what the payment reaches, unless it is named', () => {
    expect(withoutDueDate(items, 'single')).toEqual([undated]);
    expect(withoutDueDate(items, 'single', new Set(['undated']))).toEqual([]);
    expect(withoutDueDate(items, 'vat')).toEqual([vat]);
    expect(withoutDueDate(items, null)).toEqual([]);
  });

  test('what was typed for another account is not sent', () => {
    const typed = {
      items,
      amounts: { fine: '50.00', rent: '1.00' },
      neps: { fine: '10024012026 181126000000' },
      dueDates: { undated: '2026-01-26', vat: '2026-01-25' },
    };
    expect(paymentInput({ ...movement, to: 'single', ...typed })).toEqual({
      ...movement,
      to: 'single',
      designations: [{ openItem: 'fine', amount: '50.00', nep: '10024012026181126000000' }],
      dueDates: [{ openItem: 'undated', dueDate: '2026-01-26' }],
    });
    expect(paymentInput({ ...movement, to: 'vat', ...typed })).toEqual({
      ...movement,
      to: 'vat',
      dueDates: [{ openItem: 'vat', dueDate: '2026-01-25' }],
    });
    expect(
      paymentInput({
        ...movement,
        to: 'single',
        ...typed,
        amounts: { fine: '0.00' },
        dueDates: {},
      }),
    ).toEqual({ ...movement, to: 'single' });
  });

  test('money received names the claims typed; without one, the engine finds the equal claim', () => {
    const claims = [claim('v', 'refundable', '250.00'), claim('u', 'undistributed', '90.00')];
    const given = { ...movement, items: claims };
    expect(refundInput({ ...given, received: '250.00', amounts: {} })).toEqual({
      ...movement,
      to: 'vat',
    });
    expect(refundInput({ ...given, received: '90.00', amounts: {} }).to).toBe('single');
    expect(refundInput({ ...given, received: '40.00', amounts: { u: '40.00', v: null } })).toEqual({
      ...movement,
      to: 'single',
      designations: [{ openItem: 'u', amount: '40.00' }],
    });
  });

  test('a balance in a currency is no part of a payment in lei', () => {
    const euro = item('euro', { type: 'vat', ...own, due: null, currency: 'EUR' });
    expect(withoutDueDate([euro, vat], 'vat')).toEqual([vat]);
    expect(designatable([{ ...fine, currency: 'EUR' }, fine], 'single')).toEqual([fine]);
  });

  test('a named amount of zero still leaves the due date to be asked', () => {
    const named = typedAmounts([undated], { undated: '0.00' });
    expect(withoutDueDate(items, 'single', new Set(named.map((one) => one.openItem)))).toEqual([
      undated,
    ]);
  });

  test('money received repays neither an overpaid opening balance nor another tax’s excess', () => {
    const overpaid = claim('o', 'overpaid', '90.00');
    const excess = { ...claim('e', 'excess', '90.00'), distributes: 'cam' };
    expect(repayable([overpaid, excess])).toEqual([excess]);
    const given = { ...movement, items: [overpaid, excess], received: '90.00' };
    expect(refundInput({ ...given, amounts: { o: '90.00' } })).toEqual({ ...movement, to: 'cam' });
  });

  test('a sum paid in excess settles its own tax; the single account’s payments, the rest', () => {
    const ids = (excess: string | null) =>
      settledFrom(items, excess).map(({ openItem }) => openItem);
    expect(ids('vat')).toEqual(['vat']);
    expect(ids('cam')).toEqual([]);
    expect(ids(null)).toEqual(['fine', 'undated']);
  });

  test('the State Treasury is told by the bank code of the IBAN', () => {
    expect(isTreasury('RO00 TREZ 0000 0000 0000 0000')).toBe(true);
    expect(isTreasury('RO49AAAA1B31007593840000')).toBe(false);
    expect(isTreasury(null)).toBe(false);
    const treasury = 'RO00TREZ0000000000000000';
    expect(isBudgetPayment('-90.00', treasury)).toBe(true);
    expect(isBudgetPayment('90.00', treasury)).toBe(false);
  });
});

test('a distribution takes the round after the last posted for its day', () => {
  const of = (date: string, round: number, status: 'posted' | 'withdrawn') => ({
    subject: `tax.distribute:anaf:${date}:${round}`,
    status,
  });
  const proposals = [
    of('2026-11-17', 1, 'posted'),
    of('2026-11-17', 2, 'withdrawn'),
    of('2026-11-25', 4, 'posted'),
  ];
  expect(distributionRound(proposals, 'anaf', '2026-11-17')).toBe(2);
  expect(distributionRound(proposals, 'anaf', '2026-12-28')).toBe(1);
  // A tax's own excess counts its rounds apart.
  const vat = { subject: 'tax.distribute:anaf:vat:2026-11-17:1', status: 'posted' as const };
  expect(distributionRound([...proposals, vat], 'anaf', '2026-11-17')).toBe(2);
  expect(distributionRound([...proposals, vat], 'anaf', '2026-11-17', 'vat')).toBe(2);
  expect(distributionRound(proposals, 'anaf', '2026-11-17', 'vat')).toBe(1);
  expect([proposals[0]!, vat].map(({ subject }) => distributedExcess(subject))).toEqual([
    null,
    'vat',
  ]);
});

describe('what a refusal leads to', () => {
  test('the company fact it waits for, and the proposal already made', () => {
    const question = {
      kind: 'profile.fact',
      subject: { kind: 'profile', id: 'tax.facilities' },
      params: { axis: 'tax.facilities', from: '2026-11-10' },
    };
    expect(missingFact([{ message: 'a' }, { message: 'b', details: { question } }])).toEqual({
      axis: 'tax.facilities',
      from: '2026-11-10',
    });
    expect(missingFact([{ message: 'a', details: { openItems: ['x'] } }])).toBeNull();
    const details = { proposalId: 'p' };
    expect(heldProposal({ code: 'SUBJECT_EXISTS', message: '', details })).toBe('p');
    expect(heldProposal({ code: 'STALE', message: '', details })).toBeNull();
  });

  test('what the engine names for agents alone is left out of its text', () => {
    expect(plainMessage('Alt ordin (art. 163). Întrebați (profile.fact tax.facilities).')).toBe(
      'Alt ordin (art. 163).',
    );
    expect(
      plainMessage('Indicați-le la distribuire (tax.distribute, statement), numai pe ele.'),
    ).toBe('Indicați-le la distribuire, numai pe ele.');
    expect(plainMessage('Indicați-o (dueDates), din declarație.')).toBe(
      'Indicați-o, din declarație.',
    );
    const kept = 'Rândul 41 (negativ) din decont (art. 303 alin. (7)).';
    expect(plainMessage(kept)).toBe(kept);
  });

  test('the worklist opens a payment in Bancă and a distribution in Obligații bugetare', () => {
    const step = (treatment: string) =>
      ({
        operation: 'proposals.propose',
        by: 'human',
        inputHint: { treatment },
      }) as unknown as WorkStepView;
    expect([step('tax.pay'), step('tax.distribute')].map(stepSection)).toEqual(['bank', 'state']);
    expect(hasCollector(step('tax.distribute'))).toBe(true);
  });
});

describe('the distribution an effect states', () => {
  const part = {
    openItem: 'a',
    obligation: 'Contribuția de asigurări sociale 2026-10',
    type: 'cas',
    period: '2026-10',
    budget: 'social_insurance',
    category: 'withheld',
    due: '2026-11-25',
    stage: 'later',
    on: '2026-11-25',
    amount: '900.00',
  };

  test('each part by name and period, what is left, and the paths of what is shown', () => {
    const paths: string[] = [];
    const shown = presentDistribution({ distribution: [part], undistributed: '600.00' }, (path) =>
      paths.push(path),
    );
    expect(shown).toEqual({
      parts: [
        {
          obligation: 'Contribuția de asigurări sociale',
          period: 'octombrie 2026',
          due: '2026-11-25',
          on: '2026-11-25',
          amount: '900.00',
          designated: false,
        },
      ],
      left: '600.00',
      excess: false,
    });
    expect(paths).toContain('distribution.0.amount');
    expect(paths).toContain('undistributed');
    expect(paths).not.toContain('distribution.0.budget');
  });

  test('the statement’s sums are not the payer’s choice; what is left of a tax’s own account is an excess', () => {
    const none = () => undefined;
    const settled = { ...part, stage: 'designated' };
    const designated = (details: Record<string, unknown>) =>
      presentDistribution({ distribution: [settled], ...details }, none)!.parts[0]!.designated;
    expect(designated({ to: 'single' })).toBe(true);
    expect(designated({ statement: 'evidence' })).toBe(false);
    const excess = (details: Record<string, unknown>) =>
      presentDistribution({ distribution: [part], ...details }, none)!.excess;
    expect(excess({ to: 'vat' })).toBe(true);
    expect(excess({ excessOf: 'vat' })).toBe(true);
    expect(excess({ to: 'single' })).toBe(false);
  });

  test('nothing left is not a row; an effect of another kind has no distribution', () => {
    const none = () => undefined;
    expect(presentDistribution({ distribution: [part], left: '0.00' }, none)?.left).toBeNull();
    expect(presentDistribution({ source: 'statement' }, none)).toBeNull();
    expect(presentDistribution({ distribution: [{ amount: 1 }] }, none)).toBeNull();
    expect(presentDistribution(undefined, none)).toBeNull();
  });
});
