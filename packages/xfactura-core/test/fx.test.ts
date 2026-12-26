import { describe, expect, test } from 'bun:test';
import type { FxRate, ProfileFact } from '../src/kernel';
import { selectRate, type RatePurpose } from '../src/ro/fx';
import { roRegister } from '../src/ro/register';
import { emptyLoaded } from '../src/ro/reviews/specs/world';
import { RuleContext } from '../src/rules';
import type { LocalDate } from '../src/time';

// Synthetic euro rates around the end of a month: Friday 27, Monday 30 and Tuesday 31 March 2026.
const rates: FxRate[] = [
  ['2026-03-31', '5.0300'],
  ['2026-03-30', '5.0200'],
  ['2026-03-27', '5.0100'],
].map(([day, rate]) => ({
  id: `BNR/EUR/${day}/1`,
  source: 'BNR',
  currency: 'EUR',
  date: day as LocalDate,
  rate: rate!,
  multiplier: 1,
}));

const rateAt = (day: string, purpose: RatePurpose, profile: ProfileFact[] = [], held = rates) => {
  const selected = selectRate(
    { ...emptyLoaded(profile), fxRates: new Map([['EUR', held]]) },
    new RuleContext(roRegister(), 'preview'),
    'EUR',
    day as LocalDate,
    purpose,
  );
  return 'code' in selected ? `${selected.code}: ${selected.message}` : selected.rate;
};

describe('the BNR rate an amount in a currency is booked at', () => {
  test('an operation: the last banking day before it, on the month’s last day too', () => {
    // OMFP nr. 1.802/2014 pct. 304 alin. (1), pct. 325 alin. (2) lit. a).
    expect(rateAt('2026-03-31', 'accounting')).toBe('5.0200');
    expect(rateAt('2026-03-30', 'accounting')).toBe('5.0100');
    expect(rateAt('2026-03-29', 'accounting')).toBe('5.0100');
    expect(rateAt('2026-03-27', 'accounting')).toStartWith('FX_RATE');
    // Single-entry books: the same (OMFP nr. 170/2015 cap. III pct. 18).
    const pfa = [
      { axis: 'entity.form', value: 'pfa', effectiveFrom: '2026-01-01' as LocalDate },
    ] satisfies ProfileFact[];
    expect(rateAt('2026-03-31', 'accounting', pfa)).toBe('5.0200');
  });

  test('the balances at a month’s end: the month’s own last banking day', () => {
    // Pct. 304 alin. (3), pct. 325 alin. (1) and (2) lit. b).
    expect(rateAt('2026-03-31', 'closing')).toBe('5.0300');
  });

  test('the VAT base: the rate of the banking day before the tax point, as the books', () => {
    // Codul fiscal art. 290 alin. (2) and norme pct. 35 alin. (1).
    expect(rateAt('2026-03-31', 'vat')).toBe('5.0200');
    expect(rateAt('2026-03-30', 'vat')).toBe('5.0100');
  });

  test('a banking day not imported is named, and no older rate stands in for it', () => {
    const missing = (day: string, held: string[], purpose: RatePurpose = 'accounting') =>
      rateAt(
        day,
        purpose,
        [],
        held.map((date) => ({ ...rates[0]!, id: `BNR/EUR/${date}/1`, date: date as LocalDate })),
      );
    expect(missing('2027-03-10', ['2027-03-08'])).toBe(
      'FX_RATE: Lipsește cursul BNR din ultima zi bancară dinaintea datei de 10.03.2027 (09.03.2027, EUR). Importați cursurile BNR: fișierul lor anual aduce dintr-odată toate zilele lipsă din acel an.',
    );
    expect(missing('2027-03-10', ['2027-03-09'])).toBe('5.0300');
    // The month's end is a Sunday: Friday's rate, not Thursday's.
    expect(missing('2027-02-28', ['2027-02-25'], 'closing')).toContain(
      'din ultima zi bancară de până la 28.02.2027 (26.02.2027, EUR)',
    );
    expect(missing('2027-03-31', ['2027-03-30'], 'closing')).toContain('BNR din 31.03.2027 (EUR)');
    // No rate is published from Christmas Day to the weekend's end, nor on 1 and 2 January.
    expect(missing('2026-12-28', ['2026-12-24'])).toBe('5.0300');
    expect(missing('2027-01-04', ['2026-12-31'])).toBe('5.0300');
    // Orthodox Easter 2027, from Good Friday (30 April) to Monday 3 May.
    expect(missing('2027-05-04', ['2027-04-29'])).toBe('5.0300');
    expect(missing('2027-05-04', ['2027-04-28'])).toContain('(29.04.2027, EUR)');
  });

  test('a finance lease: the day the financing is granted, else the banking day before', () => {
    // Pct. 321 alin. (1).
    expect(rateAt('2026-03-30', 'lease')).toBe('5.0200');
    expect(rateAt('2026-03-29', 'lease')).toBe('5.0100');
  });
});
