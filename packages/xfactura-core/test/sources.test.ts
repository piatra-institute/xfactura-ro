import { describe, expect, test } from 'bun:test';
import { citationProblems, clauses, legalSources, unsourced } from '../src/ro/sources';
import { fxVersions } from '../src/ro/fx';
import { dividendVersions } from '../src/ro/dividends';
import { etvaVersions } from '../src/ro/etva';
import { interestVersions } from '../src/ro/financing';
import { microVersions } from '../src/ro/micro';
import { payrollVersions } from '../src/ro/payroll';
import { pitVersions } from '../src/ro/pit';
import { procedureVersions } from '../src/ro/procedure';
import { vatVersions } from '../src/ro/vat';

const versions = [
  ...vatVersions,
  ...fxVersions,
  ...procedureVersions,
  ...payrollVersions,
  ...microVersions,
  ...dividendVersions,
  ...interestVersions,
  ...etvaVersions,
  ...pitVersions,
];

describe('source register', () => {
  test('every parameter version cites registered clauses, and located clauses have snapshots', () => {
    expect(citationProblems(versions)).toEqual([]);
  });

  test('identifiers are unique and every snapshot hash is a SHA-256', () => {
    expect(new Set(legalSources.map((source) => source.id)).size).toBe(legalSources.length);
    expect(new Set(clauses.map((item) => item.id)).size).toBe(clauses.length);
    for (const source of legalSources)
      for (const snapshot of source.snapshots) expect(snapshot.sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  test('reports the parameters still cited only to texts nobody has read', () => {
    // The accounting rate date of double-entry books cites a text not yet snapshotted; the VAT
    // rate date is read in art. 290 alin. (2) of ANAF's consolidated Code. The rounding of
    // declarations and payroll amounts is read in OUG nr. 59/2005 art. 1 alin. (1).
    expect(unsourced(versions).map((version) => version.id)).toEqual([
      'ro.fx.rate_date.accounting/2024-01-01',
    ]);
  });

  test('refuses an uncited version or an unknown clause', () => {
    const [sample] = vatVersions;
    expect(citationProblems([{ ...sample!, id: 'x', clauses: [] }])).toEqual(['x: cites nothing']);
    expect(citationProblems([{ ...sample!, id: 'y', clauses: ['nowhere'] }])).toEqual([
      'y: unknown clause nowhere',
    ]);
  });
});
