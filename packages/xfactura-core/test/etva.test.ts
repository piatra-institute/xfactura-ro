import { describe, expect, test } from 'bun:test';
import {
  etvaCashVatClauses,
  etvaDifferences,
  etvaReachesCashVat,
  type EtvaRule,
} from '../src/ro/etva';
import { clause } from '../src/ro/sources';
import { roRegister } from '../src/ro/register';
import { RuleContext } from '../src/rules';
import type { LocalDate } from '../src/time';

const threshold = { percent: '20', lei: '1000' };
const october = { year: 2026, month: 10 };
const ruleOn = (day: string) =>
  new RuleContext(roRegister(), 'preview').param<EtvaRule>(
    'ro.etva.significance',
    'reporting_period_start',
    day as LocalDate,
  );

describe('RO e-TVA differences', () => {
  test('a row differs significantly only at both 20% and 1,000 lei', () => {
    const rows = etvaDifferences(
      { R9_1: 10000, R9_2: 2100, R22_1: 5000, R22_2: 1050, R10_2: 900 },
      { R9_1: 10000, R9_2: 2100, R22_1: 11000, R22_2: 2310, R10_2: 1700 },
      threshold,
      october,
    );
    expect(
      rows.map(({ element, difference, significant }) => [element, difference, significant]),
    ).toEqual([
      ['R9_2', 0, false],
      // 800 lei, though 47%: under the amount.
      ['R10_2', -800, false],
      ['R22_2', -1260, true],
    ]);
  });

  test('compares the value where a row has no VAT, and leaves out regularizations', () => {
    const rows = etvaDifferences({ R3_1: 50000, R16_2: 5000 }, { R3_1: 30000 }, threshold, october);
    expect(rows).toEqual([
      {
        row: '3',
        element: 'R3_1',
        declared: 50000,
        prefilled: 30000,
        difference: 20000,
        significant: true,
      },
    ]);
  });

  test('a row the pre-filled return lacks is significant from 1,000 lei', () => {
    const [row] = etvaDifferences({ R9_2: 1000 }, {}, threshold, october);
    expect(row).toMatchObject({ prefilled: 0, difference: 1000, significant: true });
    expect(etvaDifferences({ R9_2: 999 }, {}, threshold, october)[0]?.significant).toBe(false);
  });

  test('5,000 lei until January 2026, and no threshold after the repeal (OUG nr. 13/2026)', () => {
    expect(ruleOn('2025-10-01')).toEqual({ percent: '20', lei: '5000' });
    expect(ruleOn('2026-01-01')).toEqual({ percent: '20', lei: '5000' });
    expect(etvaDifferences({ R9_2: 4999 }, {}, ruleOn('2026-01-01'), october)[0]?.significant).toBe(
      false,
    );
    expect(etvaDifferences({ R9_2: 5000 }, {}, ruleOn('2026-01-01'), october)[0]?.significant).toBe(
      true,
    );
    for (const day of ['2026-02-01', '2027-06-01']) expect(ruleOn(day)).toEqual({ applies: false });
    // The difference stays, without a verdict.
    expect(etvaDifferences({ R9_2: 9000 }, {}, ruleOn('2026-02-01'), october)[0]).toMatchObject({
      difference: 9000,
      significant: null,
    });
  });

  test('VAT on collection: no threshold but for June 2025 (OUG nr. 87/2024, OG nr. 22/2025, OUG nr. 89/2025)', () => {
    const reached = (end: string) => etvaReachesCashVat(end as LocalDate);
    expect(
      ['2025-05-31', '2025-06-30', '2025-07-31', '2025-12-31', '2026-01-31'].map(reached),
    ).toEqual([false, true, false, false, false]);
    for (const id of etvaCashVatClauses) expect(clause(id)).toBeDefined();
  });
});
