import { memberSubject, sourceSubject, statedAbout, yearSubject } from '../src/ro/pit';
import { lei, roAmount, roDate } from '../src/ro/texts';
import { describe, expect, test } from 'bun:test';
import {
  questionIssue,
  questionKind,
  questionKindIds,
  questionKinds,
  questionOf,
  answerClasses,
  yearFigureLabels,
  yearFigureNames,
} from '../src/questions/kinds';
import { leftOutSumsText } from '../src/ro/declarations/questions';
import { d700Kinds } from '../src/ro/return-names';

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
      'micro.exitDay',
      'nonresident.certificate',
      'nonresident.payee',
      'obligation.filed',
      'payroll.absences',
      'payroll.benefits',
      'pit.adjustments',
      'pit.asset',
      'pit.attribution',
      'pit.car',
      'pit.choices',
      'pit.eurRate',
      'pit.gross',
      'pit.holder',
      'pit.income',
      'pit.losses',
      'pit.member',
      'pit.norm',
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
      'tax.opening',
      'vat.carried',
      'vat.decision',
      'vat.filedCarried',
      'vat.filedContent',
      'vat.leftOutPaid',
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

  test('what a return left out is named as a sentence says it', () => {
    expect(leftOutSumsText({ unpaid: '1' })).toBe('suma de 1 leu, TVA neachitată');
    expect(leftOutSumsText({ unpaid: '12', negative: '840' })).toBe(
      'cei 12 lei de TVA neachitată și cei 840 de lei din suma negativă a decontului precedent',
    );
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

  test('a confirmed determination records one fact a day: the value in force on it', () => {
    const { facts } = questionKinds['determination.confirm'];
    const params = {
      axis: 'income_tax',
      year: 2026,
      value: 'micro',
      effectiveFrom: '2026-01-01',
      summary: 'Pentru 2026: micro, apoi profit.',
      lines: [],
      clauses: [],
      fingerprint: 'a'.repeat(64),
    };
    const change = (effectiveFrom: string) => ({
      value: 'profit',
      effectiveFrom,
      reason: 'plafon',
    });
    // Left in the first quarter: profit from 1 January, and micro never in force.
    expect(facts!({ ...params, changes: [change('2026-01-01')] }, { confirm: true })).toEqual([
      { axis: 'income_tax', value: 'profit', effectiveFrom: '2026-01-01' },
    ]);
    expect(facts!({ ...params, changes: [change('2026-07-01')] }, { confirm: true })).toEqual([
      { axis: 'income_tax', value: 'micro', effectiveFrom: '2026-01-01' },
      { axis: 'income_tax', value: 'profit', effectiveFrom: '2026-07-01' },
    ]);
  });

  test('the day micro was left is in the quarter it runs from, or the one before', () => {
    const kind = questionKinds['micro.exitDay'];
    const params = kind.params.parse({ year: 2026, from: '2026-07-01' });
    const evidenceId = '0b6f8f0e-2b1a-4f7e-9a51-1d2c3b4a5e6f';
    const given = (date: string) => kind.answer(params).safeParse({ date, evidenceId }).success;
    expect(['2026-04-01', '2026-06-09', '2026-07-01', '2026-09-30'].map(given)).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(['2026-03-31', '2026-10-01'].map(given)).toEqual([false, false]);
  });

  test('each D700 of a year is recorded as filed on its own; an earlier D700/<year> still reads', () => {
    const kind = questionKinds['obligation.filed'];
    for (const id of ['D700', 'D700.micro_entry', 'D700.micro_exit', 'D700.vat_quarterly'])
      expect(kind.params.safeParse({ kind: id, period: '2026' }).success).toBe(true);
    expect(kind.params.safeParse({ kind: 'D700.other', period: '2026' }).success).toBe(false);
    // The plain one reads, and is no longer asked: the refusal names what to ask instead.
    const refusal = kind.retired!({ kind: 'D700', period: '2026' })!;
    for (const id of d700Kinds) {
      expect(refusal).toContain(`${id} (`);
      expect(kind.params.safeParse({ kind: id, period: '2026' }).success).toBe(true);
      expect(kind.retired!({ kind: id, period: '2026' })).toBeNull();
    }
    expect(
      kind.prompt(
        { kind: 'obligation', id: 'D700.micro_exit/2026' },
        {
          kind: 'D700.micro_exit',
          period: '2026',
        },
      ),
    ).toContain('Declarația de mențiuni D700 (ieșirea din sistemul micro) pentru 2026');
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
    // Whether the contract was suspended is asked only of an absence the law does not settle.
    const suspension = (kind: string, suspended?: boolean) =>
      absences.answer({ month: '2026-10' }).safeParse({
        absences: [{ employeeId: log, kind, from: '2026-10-05', to: '2026-10-05', suspended }],
      }).success;
    expect([true, false, undefined].map((value) => suspension('other', value))).toEqual([
      true,
      true,
      true,
    ]);
    expect([suspension('unpaid', true), suspension('unpaid')]).toEqual([false, true]);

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

test('the figures of a year are asked for in words, not by their codes', () => {
  const figures = [...yearFigureNames];
  const prompt = questionKinds['year.figures'].prompt(yearSubject(2025), { year: 2025, figures });
  for (const name of figures) {
    expect([name, prompt.includes(yearFigureLabels[name])]).toEqual([name, true]);
    expect([name, prompt.includes(name)]).toEqual([name, false]);
  }
});

describe('what a person states about a year', () => {
  test('the prompts cite the law and say which figure each income is', () => {
    const asked = (kind: 'pit.income' | 'pit.choices' | 'pit.adjustments') =>
      questionKinds[kind].prompt(yearSubject(2025), {});
    const has = (prompt: string, ...said: string[]) => {
      for (const text of said) expect([text, prompt.includes(text)]).toEqual([text, true]);
    };
    // Art. 170 alin. (4): rent and gains net; dividends and interest as paid, less the tax.
    has(
      asked('pit.income'),
      'Pentru chirii, indicați venitul net',
      'pentru dividende și dobânzi, suma plătită, după scăderea impozitului reținut',
      'pentru alte investiții, câștigul net',
      'pentru drepturi de proprietate intelectuală, venitul net, după cheltuielile forfetare',
      'pentru alte activități independente, venitul net sau norma de venit',
      'CASS reținută',
      'impozitul reținut la sursă este final',
      'salarii sau pensie',
      'art. 148 și art. 170 alin. (4)',
    );
    has(
      asked('pit.choices'),
      'pierdere fiscală în 2025 (situația B)',
      'venit net zero (situația C)',
      'art. 148 alin. (2) și art. 180',
    );
    has(asked('pit.adjustments'), 'venituri în natură', 'Codul fiscal art. 68');
    const norm = questionKinds['pit.norm'].prompt(sourceSubject(2025, source), {});
    has(norm, 'indicați data ei', 'Codul fiscal art. 69; norme pct. 8');
    has(
      questionKinds['pit.losses'].prompt(sourceSubject(2025, source), {}),
      'ultimei declarații unice depuse',
      'Codul fiscal art. 118',
    );
    has(
      questionKinds['pit.member'].prompt(memberSubject(2025, member), {}),
      'art. 148, art. 150, art. 174 și art. 180',
    );
    has(
      questionKinds['pit.eurRate'].prompt(yearSubject(2025), {}),
      'art. 68 alin. (5), art. 69 alin. (9)',
    );
  });

  test('a member’s losses are theirs, a source’s are the business’s', () => {
    const about = (partyId?: string) =>
      answerClasses('pit.losses', sourceSubject(2025, source, partyId));
    expect(about()).toEqual([]);
    expect(about(member)).toEqual(['tax', 'personal']);
    expect(answerClasses('pit.income', yearSubject(2025))).toEqual(['tax', 'personal']);
  });

  const source = '6f1d2c3b-4a59-4e6f-8a7b-9c0d1e2f3a4b';
  const member = '7a2e3d4c-5b6a-4f7e-9b8c-0d1e2f3a4b5c';

  test('a subject names its year, its source and its member, each where it belongs', () => {
    expect(statedAbout('pit.eurRate', yearSubject(2026))).toEqual({
      year: 2026,
      sourceId: null,
      partyId: null,
    });
    expect(statedAbout('pit.losses', sourceSubject(2025, source, member))).toEqual({
      year: 2025,
      sourceId: source,
      partyId: member,
    });
    expect(statedAbout('pit.member', memberSubject(2025, member))).toEqual({
      year: 2025,
      sourceId: null,
      partyId: member,
    });
    // Only the losses are a member's own; a year alone names no source.
    expect(statedAbout('pit.norm', sourceSubject(2025, source, member))).toBeNull();
    expect(statedAbout('pit.norm', { kind: 'sourceYear', id: '2025' })).toBeNull();
    expect(statedAbout('pit.eurRate', { kind: 'year', id: '25' })).toBeNull();
    expect(statedAbout('pit.norm', { kind: 'sourceYear', id: '2025/x' })).toBeNull();
  });

  test('amounts and dates read as a Romanian writes them', () => {
    expect([lei(650_000n), roAmount('6500.00'), roAmount(6500), roAmount('-1234567.5')]).toEqual([
      '6.500,00',
      '6.500,00',
      '6.500',
      '-1.234.567,5',
    ]);
    expect(roDate('2026-10-07')).toBe('07.10.2026');
  });
});
