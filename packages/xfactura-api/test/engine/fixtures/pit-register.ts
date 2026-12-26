import { ParameterRegister, type ParameterVersion } from 'xfactura-core/rules';
import { parseLocalDate } from 'xfactura-core/time';
import { defaultRegister } from '../../../source/engine/engine';

/**
 * The engine's register has no PIT values for 2024 or 2025 (§7.1): these test fixtures, marked
 * as such, give the year the 2026 rules with the minimum wage and CASS cap the D212 structure
 * for 2024 states (3,300 lei; 60 wages). They are test data, not sourced values. A register that
 * holds one year already is given as `base` for the next.
 */
export function pitFixtures(year: number, base = defaultRegister()) {
  const current = (key: string) =>
    base.versions.find((version) => version.key === key && version.from === '2026-01-01')!.value;
  const values: Record<string, ParameterVersion['value']> = {
    'ro.pit.rate': current('ro.pit.rate'),
    'ro.pit.rounding': current('ro.pit.rounding'),
    'ro.pit.loss': current('ro.pit.loss'),
    'ro.pit.limits': current('ro.pit.limits'),
    'ro.pit.norma': current('ro.pit.norma'),
    'ro.pit.natures': current('ro.pit.natures'),
    'ro.cas.rate': current('ro.cas.rate'),
    'ro.cas.independent': current('ro.cas.independent'),
    'ro.cass.rate': current('ro.cass.rate'),
    ...(year === 2024
      ? {
          'ro.min_wage.contributions': '3300',
          'ro.cass.independent': { minimumWages: 6, maximumWages: 60 },
        }
      : {}),
  };
  const version = (key: string, value: ParameterVersion['value'], at: number) => ({
    id: `test-fixture:${key}/${at}`,
    key,
    scope: {},
    value,
    from: parseLocalDate(`${at}-01-01`),
    to: parseLocalDate(`${at}-12-31`),
    reviewedThrough: null,
    knowledgeDate: null,
    status: 'extracted' as const,
    clauses: ['test fixture, not a legal value'],
  });
  // Only what the engine's register lacks for the year: its own versions are kept.
  const has = (key: string, at: number) =>
    base.versions.some(
      (item) =>
        item.key === key && item.from <= `${at}-01-01` && (item.to ?? '9999') >= `${at}-01-01`,
    );
  const added = [
    ...Object.entries(values)
      .filter(([key]) => !has(key, year))
      .map(([key, value]) => version(key, value, year)),
    // Chapter II of the 2024 return is the option for 2025: its CASS rate.
    ...(year === 2024 && !has('ro.cass.rate', 2025)
      ? [version('ro.cass.rate', current('ro.cass.rate'), 2025)]
      : []),
  ];
  const keys = [...new Set(base.versions.map((item) => item.key))];
  return new ParameterRegister(
    keys.map((key) => base.definition(key)),
    [...base.versions, ...added],
  );
}
