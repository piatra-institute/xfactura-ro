// February's D300 after January's was accepted: the regularization rows, through ANAF's validator.
import { expect, test } from 'bun:test';
import { DukIntegrator } from '../../packages/xfactura-api/source/engine/adapters/declaration-validator';
import {
  february,
  formerRateBooks,
  regularizationBooks,
  type RegularizationBooks,
} from '../../packages/xfactura-api/test/engine/fixtures/vat-regularization';
import { january } from '../../packages/xfactura-api/test/engine/fixtures/vat-carry';
import { duk } from './anaf';

const official = Bun.which('java') !== null && DukIntegrator.available(duk) ? test : test.skip;

const late: [string, boolean, (books: RegularizationBooks) => Promise<unknown>][] = [
  ['VAT on collection, the January statement', true, (books) => books.statement()],
  [
    'a forgotten sale and a late purchase',
    false,
    async (books) => {
      await books.invoice('sale', 'V2', '2026-01-25');
      await books.invoice('purchase', 'C2', '2026-01-20');
    },
  ],
  [
    'services sold and bought in the EU',
    false,
    async (books) => {
      for (const [direction, country, counterparty, account] of [
        ['sale', 'DE', 'DE123456788', '704'],
        ['purchase', 'IE', 'IE6388047V', '628'],
      ] as const) {
        const { id } = await books.document(direction, `EU-${country}`, '2026-01-22', {
          category: 'AE',
          rate: '0',
          tax: '0.00',
          net: '500.00',
          gross: '500.00',
          country,
          counterparty,
        });
        await books.post('invoices.crossBorder', {
          documentId: id,
          account,
          supply: 'services_general_rule',
        });
      }
    },
  ],
];

for (const [name, cash, book] of late)
  official(
    `ANAF accepts February's D300 with ${name}`,
    async () => {
      const books = await regularizationBooks(cash, new DukIntegrator(duk));
      try {
        await books.accepted();
        await book(books);
        const artifact = await books.confirmed(february);
        expect([artifact.state, artifact.steps.at(-1)?.detail ?? null]).toEqual([
          'validated_official',
          null,
        ]);
      } finally {
        await books.s.dispose();
      }
    },
    120_000,
  );

for (const [name, cash] of [
  ['credit notes on invoices at 19%', false],
  ['invoices at 19% collected and paid', true],
] as const)
  official(
    `ANAF accepts January 2026's D300 with ${name}`,
    async () => {
      const books = await formerRateBooks(cash, new DukIntegrator(duk));
      try {
        const artifact = await books.prepare('D300', january, 0);
        expect([artifact.state, artifact.steps.at(-1)?.detail ?? null]).toEqual([
          'validated_official',
          null,
        ]);
      } finally {
        await books.s.dispose();
      }
    },
    120_000,
  );
