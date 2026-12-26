import { describe, expect, test } from 'bun:test';
import type { FxRate } from '../src/kernel';
import { selectRate } from '../src/ro/fx';
import { roRegister } from '../src/ro/register';
import { emptyLoaded } from '../src/ro/reviews/specs/world';
import { RuleContext } from '../src/rules';
import { parseLocalDate as date } from '../src/time';

// BNR's rates bear the day they are published. The Easter of 2026 (Friday 10 to Monday 13 April)
// has no publication between Thursday 9 and Tuesday 14.
const published = ['2026-04-14', '2026-04-09', '2026-04-08', '2026-04-03', '2026-04-02'];
const rates: FxRate[] = published.map((day, index) => ({
  id: `BNR/EUR/${day}/1`,
  source: 'BNR',
  currency: 'EUR',
  date: date(day),
  rate: `5.0${index}00`,
  multiplier: 1,
}));

const vatRateAt = (day: string) => {
  const loaded = emptyLoaded([]);
  (loaded.fxRates as Map<string, readonly FxRate[]>).set('EUR', rates);
  const selected = selectRate(
    loaded,
    new RuleContext(roRegister(), 'preview'),
    'EUR',
    date(day),
    'vat',
  );
  return 'code' in selected ? selected.code : selected.date;
};

describe('the BNR rate of a VAT base in a currency (norme art. 290 pct. 35 alin. (1))', () => {
  test('is the one communicated the day before, never the one published on the day itself', () => {
    expect(vatRateAt('2026-04-09')).toBe('2026-04-08');
    expect(vatRateAt('2026-04-03')).toBe('2026-04-02');
  });

  test('is the last banking day’s after a weekend or a holiday', () => {
    expect(vatRateAt('2026-04-04')).toBe('2026-04-03');
    expect(vatRateAt('2026-04-14')).toBe('2026-04-09');
    expect(vatRateAt('2026-04-15')).toBe('2026-04-14');
  });

  test('is a gap when no rate was imported from the week before', () => {
    expect(vatRateAt('2026-04-02')).toBe('FX_RATE');
    expect(vatRateAt('2026-04-22')).toBe('FX_RATE');
  });
});
