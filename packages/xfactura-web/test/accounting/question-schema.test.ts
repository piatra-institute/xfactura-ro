import { expect, test } from 'bun:test';
import { questionKind } from 'xfactura-core/questions/kinds';
import {
  answerFields,
  answerVariants,
  enteredAnswer,
} from '../../components/accounting/question-schema';

test('a year’s figures are answered one field each, in the engine’s nested shape', () => {
  const params = {
    year: 2025,
    figures: ['turnover', 'averageEmployees', 'euGoodsAcquisitions', 'cashVatCeilingDay'],
  };
  const [variant] = answerVariants('year.figures', params)!;
  expect(variant!.fields.map((field) => [field.name, field.type])).toEqual([
    ['values.turnover', 'money'],
    ['values.averageEmployees', 'text'],
    ['values.euGoodsAcquisitions', 'select'],
    ['values.cashVatCeilingDay', 'date'],
    ['evidenceIds', 'evidenceIds'],
  ]);
  const data = new FormData();
  data.set('values.turnover', '250000.00');
  data.set('values.averageEmployees', '1,5');
  data.set('values.euGoodsAcquisitions', 'no');
  data.set('values.cashVatCeilingDay', '2025-06-30');
  data.append('evidenceIds', '7d1f6f7e-9d5c-4c6a-8f55-0b8a3c0d9e11');
  const answer = enteredAnswer(variant!.fields, data);
  expect(answer).toMatchObject({
    values: { turnover: '250000.00', averageEmployees: '1.5', euGoodsAcquisitions: 'no' },
  });
  // The engine takes it as typed.
  const kind = questionKind('year.figures')!;
  expect(kind.answer(params as never).safeParse(answer).success).toBe(true);
  expect(answerFields(answer)).toMatchObject({ 'values.averageEmployees': '1.5' });
});

test('every question about the income tax of a PFA has a form', () => {
  const asked: [string, Record<string, unknown>][] = [
    ['pit.asset', { account: '604', amount: '6500.00', date: '2026-10-07' }],
    ['pit.vehicle', { account: '6022', amount: '300.00', date: '2026-10-08' }],
    ['pit.vehicle', { account: '6022', amount: '300.00', date: '2026-10-08', covers: 'costs' }],
    ['pit.payment', { account: '635', amount: '300.00', date: '2026-10-08' }],
    [
      'pit.asset',
      {
        account: '604',
        amount: '6500.00',
        date: '2026-01-07',
        covers: 'year',
        largest: '6500.00',
        last: '2026-10-07',
        shown: [3, 4],
      },
    ],
    ['pit.car', {}],
    ['pit.origin', { number: 'MF-1', name: 'Laptop', value: '7260.00' }],
    ['pit.holder', {}],
  ];
  for (const [kind, params] of asked) {
    const variants = answerVariants(kind, params);
    expect(questionKind(kind)!.params.safeParse(params).success).toBe(true);
    expect([kind, variants === null, variants?.length === 0]).toEqual([kind, false, false]);
  }
});

test('the holder’s question takes the partner who holds the CNP', () => {
  const [variant] = answerVariants('pit.holder', {})!;
  expect(variant!.fields.find((field) => field.name === 'partyId')).toMatchObject({
    type: 'person',
    required: false,
  });
});

test('what a return filed outside carried: yes, no, or a part of the sum', () => {
  const kind = questionKind('vat.filedCarried')!;
  const params = { unpaid: '840', filed: { payable: '1040', negative: '0' } };
  const [variant, ...others] = answerVariants('vat.filedCarried', params)!;
  expect(others).toEqual([]);
  expect(variant!.fields.map(({ name, type, required }) => [name, type, required])).toEqual([
    ['carried', 'boolean', true],
    ['unpaid', 'text', false],
  ]);
  const entered = (carried: string, unpaid: string) => {
    const data = new FormData();
    data.set('carried', carried);
    data.set('unpaid', unpaid);
    return enteredAnswer(variant!.fields, data);
  };
  const takes = (value: unknown) => kind.answer(params as never).safeParse(value).success;
  expect(entered('true', '340')).toEqual({ carried: true, unpaid: '340' });
  expect(entered('true', '')).toEqual({ carried: true });
  expect(takes({ carried: true, unpaid: '340' })).toBe(true);
  // The answers given before a part could be stated.
  expect([takes({ carried: true }), takes({ carried: false })]).toEqual([true, true]);
  expect(takes({ carried: false, unpaid: '340' })).toBe(false);
  expect([takes({ carried: true, unpaid: '841' }), takes({ carried: true, unpaid: '0' })]).toEqual([
    false,
    false,
  ]);
});

test('the provisions’ review is answered here when there is nothing to provide for', () => {
  const kind = questionKind('provisions.review')!;
  // Obligations are listed each with its document, which this form cannot do.
  const [variant, ...others] = answerVariants('provisions.review', { year: 2025 })!;
  expect(others).toEqual([]);
  expect(variant!.fields.map(({ name }) => name)).toEqual(['none', 'evidenceIds']);
  const data = new FormData();
  data.set('none', 'true');
  const answer = enteredAnswer(variant!.fields, data);
  expect(kind.answer({ year: 2025 } as never).safeParse(answer).success).toBe(true);
});

test('a month’s absences are answered row by row, as the engine takes them', () => {
  const params = { month: '2026-10' };
  const kind = questionKind('payroll.absences')!;
  const [variant] = answerVariants('payroll.absences', params)!;
  const [list] = variant!.fields;
  expect(list).toMatchObject({ name: 'absences', type: 'rows' });
  expect(list!.rows!.fields.map(({ name, type }) => [name, type])).toEqual([
    ['employeeId', 'employee'],
    ['kind', 'select'],
    ['from', 'date'],
    ['to', 'date'],
    ['days', 'integer'],
    ['code', 'text'],
    ['certificateEvidenceId', 'evidence'],
    ['suspended', 'boolean'],
  ]);
  // No row: nobody was absent.
  const none = enteredAnswer(variant!.fields, new FormData());
  expect(none).toEqual({ absences: [] });
  expect(kind.answer(params as never).safeParse(none).success).toBe(true);
  const id = '7d1f6f7e-9d5c-4c6a-8f55-0b8a3c0d9e11';
  const data = new FormData();
  // The first row was removed, so the keys do not start at one.
  for (const key of ['2', '3']) {
    data.append('absences', key);
    data.set(`absences.${key}.employeeId`, id);
    data.set(`absences.${key}.kind`, key === '2' ? 'medical' : 'other');
    data.set(`absences.${key}.from`, '2026-10-05');
    data.set(`absences.${key}.to`, '2026-10-06');
    data.set(`absences.${key}.code`, key === '2' ? '01' : '');
    data.set(`absences.${key}.certificateEvidenceId`, key === '2' ? id : '');
    // Left without a choice for the medical leave, answered „Nu” for the other absence.
    data.set(`absences.${key}.suspended`, key === '2' ? '' : 'false');
  }
  const answer = enteredAnswer(variant!.fields, data);
  const dates = { from: '2026-10-05', to: '2026-10-06' };
  expect(answer).toEqual({
    absences: [
      { employeeId: id, kind: 'medical', ...dates, code: '01', certificateEvidenceId: id },
      { employeeId: id, kind: 'other', ...dates, suspended: false },
    ],
  });
  expect(kind.answer(params as never).safeParse(answer).success).toBe(true);
});

test('the days a schedule leaves free are one row, with their number', () => {
  const params = { month: '2026-10' };
  const kind = questionKind('payroll.absences')!;
  const [variant] = answerVariants('payroll.absences', params)!;
  const id = '7d1f6f7e-9d5c-4c6a-8f55-0b8a3c0d9e11';
  const takes = (absence: string, days: string, to = '2026-10-31') => {
    const data = new FormData();
    data.append('absences', '1');
    const row = { employeeId: id, kind: absence, from: '2026-10-01', to, days };
    for (const [name, value] of Object.entries(row)) data.set(`absences.1.${name}`, value);
    const answer = enteredAnswer(variant!.fields, data);
    return kind.answer(params as never).safeParse(answer).success;
  };
  expect(takes('schedule', '9')).toBe(true);
  expect([
    takes('schedule', ''),
    takes('unpaid', '9'),
    takes('schedule', '9', '2026-11-30'),
  ]).toEqual([false, false, false]);
});

test('a month’s benefits are rows with an amount and a document; no other list has a form', () => {
  const [variant] = answerVariants('payroll.benefits', { month: '2026-10' })!;
  expect(
    variant!.fields[0]!.rows!.fields.map(({ name, type, required }) => [name, type, required]),
  ).toEqual([
    ['employeeId', 'employee', true],
    ['kind', 'select', true],
    ['description', 'text', true],
    ['value', 'money', true],
    ['evidenceId', 'evidence', true],
  ]);
  expect(answerVariants('micro.conditions', { year: 2026 })).toBeNull();
});
