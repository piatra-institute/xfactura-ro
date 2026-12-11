import { describe, expect, test } from 'bun:test';
import {
  ReturnFormats,
  returnFormats,
  returnLayouts,
  type ReturnLayout,
} from '../src/ro/declarations/formats';

/** U+2014, which no generated text may hold. */
const emDash = String.fromCharCode(0x2014);

/**
 * Per return: its last period verified, the first one after it, and the `through` the gap names.
 * Written out rather than read from the registry: a later period written in the last layout (the
 * verified-through check dropped) fails each return's test.
 */
const edges: Record<string, [last: string, next: string, through: string][]> = {
  D100: [['2026-12', '2027-01', '2026-12']],
  D101: [['2025', '2026', '2025']],
  D112: [['2026-12', '2027-01', '2026-12']],
  D204: [['2025', '2026', '2025']],
  D205: [['2025', '2026', '2025']],
  D207: [['2025', '2026', '2025']],
  D212: [['2025', '2026', '2025']],
  D300: [
    ['2026-12', '2027-01', '2026-12'],
    ['2026-Q4', '2027-Q1', '2026-12'],
  ],
  D301: [['2026-12', '2027-01', '2026-12']],
  D390: [['2026-12', '2027-01', '2026-12']],
  D394: [
    ['2026-12', '2027-01', '2026-12'],
    ['2026-Q4', '2027-Q1', '2026-12'],
  ],
  D398: [['2026-Q4', '2027-Q1', '2026-Q4']],
  D406: [
    ['2026-12', '2027-01', '2026-12'],
    ['2026-Q4', '2027-Q1', '2026-12'],
    ['2025', '2026', '2025'],
    ['2026-12-C', '2027-01-C', '2026-12-C'],
    ['2026-Q4-C', '2027-Q1-C', '2026-12-C'],
  ],
  S1003: [['2025', '2026', '2025']],
  S1005: [['2025', '2026', '2025']],
  S1046: [['2025', '2026', '2025']],
};

describe('the layouts of the returns, each verified through a period', () => {
  test('every return the engine writes has its layouts, and only those', () => {
    expect([...new Set(returnLayouts.map((layout) => layout.kind))].sort()).toEqual(
      Object.keys(edges).sort(),
    );
  });

  for (const [kind, periods] of Object.entries(edges))
    test(`${kind}: its last verified period is written, the next one is a gap naming it`, () => {
      for (const [last, next, through] of periods) {
        expect([last, returnFormats.layout(kind, last)?.through]).toEqual([last, through]);
        expect([next, returnFormats.layout(kind, next)]).toEqual([next, null]);
        expect([next, returnFormats.verifiedThrough(kind, next)]).toEqual([next, through]);
        // Every later period too: a year on is no more verified than the next one.
        const later = next.replace(/^\d{4}/, (year) => String(Number(year) + 1));
        expect([later, returnFormats.verifiedThrough(kind, later)]).toEqual([later, through]);
      }
    });

  test('each layout covers its first and last period; before the first one there is none', () => {
    for (const layout of returnLayouts) {
      expect([layout.kind, layout.from, returnFormats.layout(layout.kind, layout.from)]).toEqual([
        layout.kind,
        layout.from,
        layout,
      ]);
      expect([
        layout.kind,
        layout.through,
        returnFormats.layout(layout.kind, layout.through),
      ]).toEqual([layout.kind, layout.through, layout]);
    }
    for (const [kind, before] of [
      ['D300', '2025-07'],
      ['D300', '2025-Q2'],
      ['D406', '2025-06'],
      ['D406', '2025-Q2'],
      ['D406', '2024'],
      ['D406', '2025-Q2-C'],
      ['D398', '2025-Q4'],
      ['D100', '2025-12'],
      ['D212', '2023'],
      ['S1005', '2024'],
    ] as const) {
      expect([kind, before, returnFormats.layout(kind, before)]).toEqual([kind, before, null]);
      expect([kind, before, returnFormats.verifiedThrough(kind, before)]).toEqual([
        kind,
        before,
        null,
      ]);
    }
  });

  test('a layout is bound to the end of the reporting period, and a later one replaces it', () => {
    const namespace = (period: string) => returnFormats.layout('D300', period)?.namespace;
    // ANAF's v11 is for 08/2025-12/2025: the third quarter of 2025 ends in it.
    expect(
      ['2025-08', '2025-Q3', '2025-12', '2025-Q4', '2026-01', '2026-Q1'].map(namespace),
    ).toEqual([
      'mfp:anaf:dgti:d300:declaratie:v11',
      'mfp:anaf:dgti:d300:declaratie:v11',
      'mfp:anaf:dgti:d300:declaratie:v11',
      'mfp:anaf:dgti:d300:declaratie:v11',
      'mfp:anaf:dgti:d300:declaratie:v12',
      'mfp:anaf:dgti:d300:declaratie:v12',
    ]);
    expect(returnFormats.layout('D112', '2026-06')?.through).toBe('2026-06');
    expect(returnFormats.layout('D112', '2026-07')?.through).toBe('2026-12');
    // D212: one layout for each income year.
    expect(returnFormats.layout('D212', '2024')?.evidence).toMatchObject({ source: 'anaf-saft' });
    expect(returnFormats.layout('D212', '2025')?.evidence).toEqual({
      act: "ANAF's web form D212 V-1.8.10 of 15.05.2026, without a validator",
    });
    // A notation the return does not use, or none, has no layout.
    for (const period of ['2026', '2026-13', '2026-Q5', '2026-C', '26-01', ''])
      expect([period, returnFormats.layout('D300', period)]).toEqual([period, null]);
    expect(returnFormats.layout('X999', '2026-01')).toBeNull();
    expect(returnFormats.verifiedThrough('X999', '2027-01')).toBeNull();
  });

  test('every layout names its namespace, its evidence and why it stops where it does, without an em dash', () => {
    for (const layout of returnLayouts) {
      expect([layout.kind, layout.namespace]).toEqual([
        layout.kind,
        expect.stringMatching(/^mfp:anaf:dgti:[a-z0-9_]+:declaratie:v\d+$/),
      ]);
      const evidence = layout.evidence;
      if ('kit' in evidence) {
        expect(evidence.sha256, layout.kind).toMatch(/^[0-9a-f]{64}$/);
        expect(evidence.published, layout.kind).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(evidence.kit, layout.kind).toMatch(/\.zip$/);
      } else expect(evidence.act.length, layout.kind).toBeGreaterThan(0);
      expect(layout.basis.length, layout.kind).toBeGreaterThan(0);
      expect(JSON.stringify(layout), layout.kind).not.toContain(emDash);
    }
  });

  test('a registry refuses layouts of a return that overlap or whose periods do not read', () => {
    const base: ReturnLayout = {
      kind: 'T1',
      namespace: 'test:v1',
      layout: 'test',
      from: '2026-01',
      through: '2026-06',
      evidence: { act: 'test' },
      basis: 'test',
    };
    expect(
      () => new ReturnFormats([base, { ...base, from: '2026-06', through: '2026-12' }]),
    ).toThrow('overlap');
    // Another notation, or another return, does not overlap.
    expect(
      () =>
        new ReturnFormats([
          base,
          { ...base, from: '2026', through: '2026' },
          { ...base, kind: 'T2' },
        ]),
    ).not.toThrow();
    for (const periods of [
      { from: '2026-07', through: '2026-06' },
      { from: '2026-01', through: '2026' },
      { from: '2026-13', through: '2026-12' },
    ])
      expect(() => new ReturnFormats([{ ...base, ...periods }])).toThrow('invalid periods');
  });
});
