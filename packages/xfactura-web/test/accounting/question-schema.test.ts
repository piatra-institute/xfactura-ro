import { expect, test } from 'bun:test';
import { questionKind } from 'xfactura-core/questions/kinds';
import {
  answerFields,
  answerVariants,
  enteredAnswer,
  promptWithNames,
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

test('the figures a question lists are named, not written as codes', () => {
  const params = { year: 2025, figures: ['totalRevenue', 'averageEmployees'] };
  const prompt = questionKind('year.figures')!.prompt(
    { kind: 'year', id: '2025' },
    params as never,
  );
  expect(prompt).toContain('totalRevenue, averageEmployees');
  expect(promptWithNames('year.figures', prompt)).toContain(
    'venituri totale, număr mediu de salariați, și atașați documentele',
  );
  expect(promptWithNames('pit.car', 'turnover')).toBe('turnover');
});
