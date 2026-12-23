import { describe, expect, test } from 'bun:test';
import {
  citationProblems,
  clauses,
  legalSources,
  retrievalProblems,
  retrievalsOf,
  retrievedBy,
  unsourced,
  type LegalSource,
} from '../src/ro/sources';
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

describe('retrieval days', () => {
  const copy = {
    url: 'https://example.test/act.html',
    sha256: 'a'.repeat(64),
    retrievedOn: '2027-12-15',
    mediaType: 'text/html',
  };
  const fetchedTwice = { ...copy, retrievals: ['2026-12-20', '2027-12-15'] };

  test('a reading made on a day counts the last retrieval by then, never a later one', () => {
    expect(retrievalsOf(fetchedTwice)).toEqual(['2026-12-20', '2027-12-15']);
    expect(retrievedBy(fetchedTwice, '2026-12-30')).toBe('2026-12-20');
    expect(retrievedBy(fetchedTwice, '2027-12-15')).toBe('2027-12-15');
    expect(retrievedBy(fetchedTwice, '2026-12-19')).toBeNull();
    // Without its history, a copy is known only by its last retrieval.
    expect(retrievalsOf(copy)).toEqual(['2027-12-15']);
    expect(retrievedBy(copy, '2026-12-30')).toBeNull();
    expect(retrievalsOf({ ...copy, retrievedOn: null })).toEqual([]);
  });

  test('the register: every history is ordered, unrepeated and ends on retrievedOn', () => {
    expect(retrievalProblems(legalSources)).toEqual([]);
    const source = (snapshots: LegalSource['snapshots']): LegalSource => ({
      ...legalSources[0]!,
      id: 'TEST/act',
      snapshots,
    });
    expect(retrievalProblems([source([fetchedTwice])])).toEqual([]);
    const label = `TEST/act ${'a'.repeat(12)}`;
    expect(
      retrievalProblems([source([{ ...copy, retrievals: ['2027-12-15', '2026-12-20'] }])]),
    ).toEqual([
      `${label}: retrievals out of order or repeated`,
      `${label}: the last retrieval (2026-12-20) is not retrievedOn (2027-12-15)`,
    ]);
    expect(
      retrievalProblems([source([{ ...copy, retrievals: ['2027-12-15', '2027-12-15'] }])]),
    ).toEqual([`${label}: retrievals out of order or repeated`]);
    expect(retrievalProblems([source([{ ...copy, retrievals: ['2026-12-20'] }])])).toEqual([
      `${label}: the last retrieval (2026-12-20) is not retrievedOn (2027-12-15)`,
    ]);
    expect(
      retrievalProblems([source([{ ...copy, retrievals: ['20 December', '2027-12-15'] }])]),
    ).toEqual([`${label}: a retrieval is not a day`]);
    expect(retrievalProblems([source([{ ...copy, retrievedOn: '15.12.2027' }])])).toEqual([
      `${label}: retrievedOn 15.12.2027 is not a day`,
    ]);
  });
});
