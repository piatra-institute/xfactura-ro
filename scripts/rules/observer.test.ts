import { expect, test } from 'bun:test';
import { roRegister } from '../../packages/xfactura-core/src/ro/register';
import {
  ParameterRegister,
  RuleContext,
  RuleGapError,
} from '../../packages/xfactura-core/src/rules';
import { parseLocalDate } from '../../packages/xfactura-core/src/time';

test('an opt-in instance observer sees successful and failed reads without changing resolutions, used versions or hashes', () => {
  const base = roRegister();
  const reads: string[] = [];
  const observed = new ParameterRegister(
    base.keys().map((key) => base.definition(key)),
    base.versions,
    {
      onRead: (key) => {
        reads.push(key);
      },
    },
  );
  expect(observed.hash).toBe(base.hash);
  const plain = new RuleContext(base, 'preview');
  const traced = new RuleContext(observed, 'preview');
  expect(
    traced.param('ro.vat.rate', 'vat_chargeability_date', parseLocalDate('2026-10-01'), {
      category: 'S',
    }),
  ).toEqual(
    plain.param('ro.vat.rate', 'vat_chargeability_date', parseLocalDate('2026-10-01'), {
      category: 'S',
    }),
  );
  expect(traced.used).toEqual(plain.used);
  for (const context of [plain, traced])
    expect(() =>
      context.param('ro.vat.rate', 'vat_chargeability_date', parseLocalDate('2027-07-05'), {
        category: 'S',
      }),
    ).toThrow(RuleGapError);
  expect(traced.used).toEqual(plain.used);
  expect(reads).toEqual(['ro.vat.rate', 'ro.vat.rate']);
  const fork = observed.withVersions(observed.versions);
  const query = {
    axis: 'vat_chargeability_date',
    date: parseLocalDate('2026-10-01'),
    scope: { category: 'S' },
    mode: 'preview',
  } as const;
  expect(fork.resolve('ro.vat.rate', query)).toEqual(base.resolve('ro.vat.rate', query));
  expect(reads).toHaveLength(3);
  expect(base.hash).toBe(fork.hash);
});
