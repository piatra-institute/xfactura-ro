// The XML comes from the reviewed opening and its January settlements, through the engine.
import { expect, test } from 'bun:test';
import {
  DukIntegrator,
  saftKitId,
} from '../../packages/xfactura-api/source/engine/adapters/declaration-validator';
import {
  carriedSales,
  januarySalesPayments,
  vatBooks,
} from '../../packages/xfactura-api/test/engine/fixtures/vat-carry';
import { duk, saftDuk } from './anaf';

const java = Bun.which('java') !== null;

for (const [kind, kit, id] of [
  ['D300', duk, undefined],
  ['D406', saftDuk, saftKitId],
] as const) {
  const official = java && DukIntegrator.available(kit) ? test : test.skip;
  official(
    `ANAF accepts January ${kind} from books opened with deferred VAT`,
    async () => {
      const books = await vatBooks(2026, true, new DukIntegrator(kit, id));
      try {
        await carriedSales(books);
        await januarySalesPayments(books, books.s.year.id);
        // December's 83.65 came in unpaid and not itemized: the person states it for rd. 38.
        const artifact = await books.prepare(kind, undefined, kind === 'D300' ? 84 : undefined);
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
}
