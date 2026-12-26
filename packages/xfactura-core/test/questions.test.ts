import { describe, expect, test } from 'bun:test';
import {
  questionIssue,
  questionKind,
  questionKindIds,
  questionKinds,
  questionOf,
} from '../src/questions/kinds';

describe('question kinds', () => {
  test('each kind says what it asks, to whom it applies and how long an answer holds', () => {
    expect(questionKindIds.sort()).toEqual([
      'annual.disclosures',
      'annual.document',
      'annual.informative',
      'capitalGood.use',
      'choice',
      'closing.lines',
      'deferral.schedule',
      'determination.confirm',
      'etransport.uit',
      'evidence.missing',
      'farmer.register',
      'goods.proof',
      'leave.untaken',
      'micro.conditions',
      'nonresident.certificate',
      'nonresident.payee',
      'obligation.filed',
      'payroll.absences',
      'payroll.benefits',
      'pit.asset',
      'pit.car',
      'pit.holder',
      'pit.origin',
      'pit.payment',
      'pit.vehicle',
      'production.excess',
      'profile.fact',
      'profit.account',
      'profit.losses',
      'provisions.review',
      'receivable.collectibility',
      'retail.goods',
      'stock.item',
      'supply.date',
      'tax.correction',
      'vat.refund',
      'vehicle.use',
      'year.figures',
    ]);
    for (const id of questionKindIds) {
      const kind = questionKind(id)!;
      expect(kind.id).toBe(id);
      expect(kind.summary).toMatch(/^[A-Z].*\.$/);
      expect(kind.subjects.length).toBeGreaterThan(0);
      if (kind.holds === 'perPeriod') expect(kind.period).toBeDefined();
    }
    expect(questionKind('unknown')).toBeUndefined();
  });

  test('a note on the tax is placed in a computed period, in none, or left for the accountant', () => {
    const kind = questionKinds['tax.correction'];
    const evidenceId = '0b6f8f0e-2b1a-4f7e-9a51-1d2c3b4a5e6f';
    const params = kind.params.parse({ tax: 'profit', periods: ['2026-Q1', '2026'] });
    const takes = (value: unknown) => kind.answer(params).safeParse(value).success;
    expect(takes({ period: '2026-Q1', evidenceId })).toBe(true);
    expect(takes({ period: '2026-Q2', evidenceId })).toBe(false);
    expect(takes({ none: true, reason: 'Garanție' })).toBe(true);
    expect(takes({ unknown: true })).toBe(true);
    expect(kind.evidence({ unknown: true })).toEqual([]);
    const prompt = kind.prompt({ kind: 'entry', id: 'e' }, params);
    expect(prompt).toMatch(/^Pentru contabil: /);
    expect(prompt).toContain('2026-Q1, 2026');
  });

  test('the closing lines of a note are among its lines, none of them, or left for the accountant', () => {
    const kind = questionKinds['closing.lines'];
    const params = kind.params.parse({
      number: 7,
      lines: [{ line: 3, account: '704', side: 'D', amount: '90000.00' }],
    });
    const takes = (value: unknown) => kind.answer(params).safeParse(value).success;
    expect(takes({ lines: [3] })).toBe(true);
    expect(takes({ lines: [2] })).toBe(false);
    expect(takes({ lines: [] })).toBe(false);
    expect(takes({ none: true, reason: 'Aport' })).toBe(true);
    expect(takes({ unknown: true })).toBe(true);
    expect(kind.prompt({ kind: 'entry', id: 'e' }, params)).toContain('3) D 704 90000.00 lei');
  });

  test('answers are checked against the kind, and cite their evidence', () => {
    const vehicle = questionKinds['vehicle.use'];
    expect(vehicle.answer({}).safeParse({ use: 'business_only', from: '2026-01-01' }).success).toBe(
      false,
    );
    const log = '0b6f8f0e-2b1a-4f7e-9a51-1d2c3b4a5e6f';
    const exclusive = vehicle
      .answer({})
      .parse({ use: 'business_only', from: '2026-01-01', logEvidenceId: log });
    expect(vehicle.evidence(exclusive)).toEqual([log]);
    expect(vehicle.answer({}).parse({ use: 'mixed', from: '2026-01-01' })).toEqual({
      use: 'mixed',
      from: '2026-01-01',
    });

    const choice = questionKinds.choice;
    const params = choice.params.parse({
      question: 'Contractul este pe durată determinată?',
      options: [
        { value: 'yes', label: 'Da' },
        { value: 'no', label: 'Nu' },
      ],
    });
    expect(choice.answer(params).safeParse({ value: 'maybe' }).success).toBe(false);
    expect(choice.prompt({ kind: 'party', id: 'x' }, params)).toBe(
      'Contractul este pe durată determinată? (Da / Nu)',
    );
    expect(
      choice.params.safeParse({ question: 'Care?', options: [{ value: 'a', label: 'A' }] }).success,
    ).toBe(false);

    const absences = questionKinds['payroll.absences'];
    expect(absences.period!({ month: '2026-10' })).toBe('2026-10');
    expect(
      absences.answer({ month: '2026-10' }).safeParse({
        absences: [
          {
            employeeId: log,
            kind: 'medical',
            from: '2026-10-05',
            to: '2026-10-03',
            certificateEvidenceId: log,
          },
        ],
      }).success,
    ).toBe(false);

    const deferral = questionKinds['deferral.schedule'];
    expect(deferral.answer({}).safeParse({ from: '2026-10', months: 121 }).success).toBe(false);
  });

  test('an issue carries a question by convention, read back as it was asked', () => {
    const issue = questionIssue('DEFERRAL_SCHEDULE', 'Lipsește perioada.', {
      kind: 'deferral.schedule',
      subject: { kind: 'deferral', id: 'e:628' },
      params: { account: '628' },
    });
    expect(issue).toMatchObject({ code: 'DEFERRAL_SCHEDULE', severity: 'block' });
    expect(questionOf(issue)).toEqual({
      kind: 'deferral.schedule',
      subject: { kind: 'deferral', id: 'e:628' },
      params: { account: '628' },
    });
    expect(questionOf({ details: { question: { kind: 'unknown' } } })).toBeNull();
    expect(questionOf({})).toBeNull();
  });

  test('the day the ceiling of VAT on collection was passed is one of the year asked about', () => {
    const answer = questionKinds['year.figures'].answer({
      year: 2026,
      figures: ['cashVatCeilingDay'],
    });
    const given = (value: string) =>
      answer.safeParse({
        values: { cashVatCeilingDay: value },
        evidenceIds: ['0f1d6a53-6f0c-4b5a-9d5e-0a4c3f1b2d11'],
      }).success;
    expect([given('2026-12-15'), given('2025-12-15'), given('4500000.00')]).toEqual([
      true,
      false,
      false,
    ]);
  });
});
