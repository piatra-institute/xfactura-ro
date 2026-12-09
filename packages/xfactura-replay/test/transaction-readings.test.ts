import { expect, test } from 'bun:test';
import { parseLocalDate } from 'xfactura-core/time';
import { d406CodeReadings, type D406CodeReading } from 'xfactura-core/ro/saft/tax-code-readings';
import { labAssumptionsSchema } from '../src/run/assumptions';
import { prepareTransactionReadings } from '../src/run/transaction-readings';
import { translateTaxes } from '../src/run/taxes';
import { ReplayMapping } from '../src/run/view';
import { filed, line, marker, replayMapping, transaction, vat } from './fixtures/replay';

const view = new ReplayMapping(replayMapping());
const reading = (taxCode: string, code: string) =>
  labAssumptionsSchema.parse({
    schemaVersion: 1,
    statedBy: 'Contabil Sintetic',
    transactions: [
      {
        kind: 'tax-code-ambiguous',
        reference: '2026-01-01/1/CHOICE',
        taxCode,
        code,
        reason: 'Citire inventată pentru test.',
        statedBy: 'Contabil Sintetic',
      },
    ],
  });
const table: readonly D406CodeReading[] = [
  {
    source: 'vat',
    taxCode: '999999',
    code: 'ALLOWED-A',
    direction: 'input',
    description: 'A',
    d300: '',
  },
  {
    source: 'vat',
    taxCode: '999999',
    code: 'ALLOWED-B',
    direction: 'input',
    description: 'B',
    d300: '',
  },
  {
    source: 'vat',
    taxCode: '999999',
    code: 'FORBIDDEN',
    direction: 'output',
    description: 'C',
    d300: '',
  },
];

test('a reading must belong to the candidates allowed by the VAT account', () => {
  const books = filed([
    transaction('CHOICE', '2026-01-10', [
      line('4426', 'debit', '10.00', { tax: [marker('999999')] }),
      line('5121', 'credit', '10.00'),
    ]),
  ]);
  expect(() =>
    prepareTransactionReadings([books], view, reading('999999', 'FORBIDDEN'), () => table),
  ).toThrow('ASSUMPTION_CODE_NOT_ALLOWED');
  expect(
    prepareTransactionReadings([books], view, reading('999999', 'ALLOWED-A'), () => table).applied,
  ).toHaveLength(1);
});

test('a choice on a present code with only one allowed reading is stale', () => {
  const books = filed([
    transaction('CHOICE', '2026-01-10', [
      line('4426', 'debit', '10.00', { tax: [marker('301104')] }),
      line('5121', 'credit', '10.00'),
    ]),
  ]);
  expect(d406CodeReadings('301104').map((item) => item.code)).toEqual(['S-21']);
  expect(() => prepareTransactionReadings([books], view, reading('301104', 'S-21'))).toThrow(
    'ASSUMPTION_NOT_NEEDED',
  );
});

test('the no-VAT-account candidate filter is relaxed only for an explicit choice', () => {
  const tx = transaction('CHOICE', '2026-01-10', [
    line('628', 'debit', '10.00', { tax: [vat('999999', '10.00', '0.00')] }),
    line('5121', 'credit', '10.00'),
  ]);
  const readings = (): readonly D406CodeReading[] => [
    table[0]!,
    {
      source: 'cash-vat-release',
      code: 'RELEASE',
      taxCode: '999999',
      cashVat: true,
      description: 'R',
    },
  ];
  const input = {
    transaction: tx,
    lines: [
      { account: '628', side: 'D' as const, amount: '10.00' },
      { account: '5121', side: 'C' as const, amount: '10.00' },
    ],
    readings,
    taxPoint: parseLocalDate('2026-01-10'),
    period: '2026-01',
  };
  expect(translateTaxes(input)).toMatchObject({ code: 'TAX_CODE_AMBIGUOUS' });
  expect(translateTaxes({ ...input, choices: new Map([['999999', 'ALLOWED-A']]) })).toMatchObject({
    code: 'ASSUMPTION_NOT_NEEDED',
  });
});
