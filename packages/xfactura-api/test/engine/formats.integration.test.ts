import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import { ReturnFormats, returnLayouts } from 'xfactura-core/ro/declarations/formats';
import type { DeclarationValidator } from '../../source/engine/adapters/declaration-validator';
import { Engine } from '../../source/engine/engine';
import { d112Declaration } from '../../source/engine/modules/d112';
import { d205Declaration } from '../../source/engine/modules/d205';
import { d406Declaration } from '../../source/engine/modules/d406';
import type { Actor } from '../../source/engine/kernel/commands';
import type { ActionView } from '../../source/engine/kernel/actions';
import { formatsThrough2026 } from './fixtures/formats';
import { journal, scenario, secret, type Scenario } from './scenario';

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

/** D406's namespace and layout, which its periodic, assets and stock files share. */
const d406Layout =
  'mfp:anaf:dgti:d406:declaratie:v1 (Ro_SAFT_Schema_v249_2025, RO_SAFT_SchemaDefCod_16.02.2026)';

/** The FORMAT_GAP past the last period verified, as a person reads it. */
const gapOf = (subject: string, period: string, through: string) =>
  `Formatul ANAF al ${subject} pentru ${period} nu a fost încă verificat în xFactura; ultimul format verificat acoperă perioadele până la ${through} inclusiv.`;

type Edge = {
  kind: string;
  /** The last period verified, and the format `declarations.prepare` writes it in. */
  last: string;
  format: string;
  /** What preparing the last period with no options is refused with, past the format check: the
   * options' VALIDATION; for D398 and D406, which need none here, what their writers read next
   * (the D398 registration, the company's VAT period or regime). */
  refused: string;
  /** The first period after it, and the gap's text for it. */
  next: string;
  gap: string;
};

/**
 * Per return and notation: its edge. Explicit periods and texts: the test reads neither the clock
 * nor the registry it checks.
 */
const edges: Edge[] = [
  {
    kind: 'D100',
    last: '2026-12',
    format: 'D100 mfp:anaf:dgti:d100:declaratie:v2',
    refused: 'VALIDATION',
    next: '2027-01',
    gap: gapOf('declarației D100', 'ianuarie 2027', 'decembrie 2026'),
  },
  {
    kind: 'D101',
    last: '2025',
    format: 'D101 mfp:anaf:dgti:d101:declaratie:v10',
    refused: 'VALIDATION',
    next: '2026',
    gap: gapOf('declarației D101', '2026', '2025'),
  },
  {
    kind: 'D112',
    last: '2026-12',
    format: 'D112 mfp:anaf:dgti:declaratie_unica:declaratie:v7 (structura_D112_0726_070926)',
    refused: 'VALIDATION',
    next: '2027-01',
    gap: gapOf('declarației D112', 'ianuarie 2027', 'decembrie 2026'),
  },
  {
    kind: 'D204',
    last: '2025',
    format:
      'D204 mfp:anaf:dgti:d204:declaratie:v3 an 2025 (D204 declaratie:v3, structura 15.01.2026)',
    refused: 'VALIDATION',
    next: '2026',
    gap: gapOf('declarației D204', '2026', '2025'),
  },
  {
    kind: 'D205',
    last: '2025',
    format: 'D205 mfp:anaf:dgti:d205:declaratie:v3',
    refused: 'VALIDATION',
    next: '2026',
    gap: gapOf('declarației D205', '2026', '2025'),
  },
  {
    kind: 'D207',
    last: '2025',
    format: 'D207 mfp:anaf:dgti:d207:declaratie:v2',
    refused: 'VALIDATION',
    next: '2026',
    gap: gapOf('declarației D207', '2026', '2025'),
  },
  {
    kind: 'D212',
    last: '2025',
    format:
      'D212 mfp:anaf:dgti:d212:declaratie:v11 an_r 2026 (formularul web V-1.8.10 / 15.05.2026)',
    refused: 'VALIDATION',
    next: '2026',
    gap: gapOf('declarației D212', '2026', '2025'),
  },
  {
    kind: 'D300',
    last: '2026-12',
    format: 'D300 mfp:anaf:dgti:d300:declaratie:v12',
    refused: 'VALIDATION',
    next: '2027-01',
    gap: gapOf('declarației D300', 'ianuarie 2027', 'decembrie 2026'),
  },
  {
    kind: 'D300',
    last: '2026-Q4',
    format: 'D300 mfp:anaf:dgti:d300:declaratie:v12',
    refused: 'VALIDATION',
    next: '2027-Q1',
    gap: gapOf('declarației D300', 'trimestrul I 2027', 'decembrie 2026'),
  },
  {
    kind: 'D301',
    last: '2026-12',
    format: 'D301 mfp:anaf:dgti:d301:declaratie:v1',
    refused: 'VALIDATION',
    next: '2027-01',
    gap: gapOf('declarației D301', 'ianuarie 2027', 'decembrie 2026'),
  },
  {
    kind: 'D390',
    last: '2026-12',
    format: 'D390 mfp:anaf:dgti:d390:declaratie:v3',
    refused: 'VALIDATION',
    next: '2027-01',
    gap: gapOf('declarației D390', 'ianuarie 2027', 'decembrie 2026'),
  },
  {
    kind: 'D394',
    last: '2026-12',
    format: 'D394 mfp:anaf:dgti:d394:declaratie:v5',
    refused: 'VALIDATION',
    next: '2027-01',
    gap: gapOf('declarației D394', 'ianuarie 2027', 'decembrie 2026'),
  },
  {
    kind: 'D394',
    last: '2026-Q4',
    format: 'D394 mfp:anaf:dgti:d394:declaratie:v5',
    refused: 'VALIDATION',
    next: '2027-Q1',
    gap: gapOf('declarației D394', 'trimestrul I 2027', 'decembrie 2026'),
  },
  {
    kind: 'D398',
    last: '2026-Q4',
    format: 'D398 mfp:anaf:dgti:d398:declaratie:v1 (A1.0.10)',
    refused: 'D398_NOT_REGISTERED',
    next: '2027-Q1',
    gap: gapOf('declarației D398', 'trimestrul I 2027', 'trimestrul IV 2026'),
  },
  {
    kind: 'D406',
    last: '2026-12',
    format: `D406 ${d406Layout}`,
    refused: 'VAT_PERIOD',
    next: '2027-01',
    gap: gapOf('declarației D406', 'ianuarie 2027', 'decembrie 2026'),
  },
  {
    kind: 'D406',
    last: '2026-Q4',
    format: `D406 ${d406Layout}`,
    refused: 'VAT_PERIOD',
    next: '2027-Q1',
    gap: gapOf('declarației D406', 'trimestrul I 2027', 'decembrie 2026'),
  },
  {
    kind: 'D406',
    last: '2025',
    format: `D406 A ${d406Layout}`,
    refused: 'D406_VAT_REGIME',
    next: '2026',
    gap: gapOf('fișierului D406 de active', '2026', '2025'),
  },
  {
    kind: 'D406',
    last: '2026-12-C',
    format: `D406 C ${d406Layout}`,
    refused: 'D406_VAT_REGIME',
    next: '2027-01-C',
    gap: gapOf('fișierului D406 de stocuri', 'ianuarie 2027', 'decembrie 2026'),
  },
  {
    kind: 'S1003',
    last: '2025',
    format: 'S1003 mfp:anaf:dgti:s1003:declaratie:v15',
    refused: 'VALIDATION',
    next: '2026',
    gap: gapOf('situațiilor financiare (S1003)', '2026', '2025'),
  },
  {
    kind: 'S1005',
    last: '2025',
    format: 'S1005 mfp:anaf:dgti:s1005:declaratie:v15',
    refused: 'VALIDATION',
    next: '2026',
    gap: gapOf('situațiilor financiare (S1005)', '2026', '2025'),
  },
  {
    kind: 'S1046',
    last: '2025',
    format: 'S1046 mfp:anaf:dgti:s1046:declaratie:v1',
    refused: 'VALIDATION',
    next: '2026',
    gap: gapOf('declarației S1046', '2026', '2025'),
  },
];

/** The period just before another, in its notation (a month, a quarter, a year, `-C`). */
function before(period: string): string {
  const stock = period.endsWith('-C');
  const bare = stock ? period.slice(0, -2) : period;
  const [year, part] = bare.split('-') as [string, string | undefined];
  const previous = !part
    ? String(Number(year) - 1)
    : part.startsWith('Q')
      ? part === 'Q1'
        ? `${Number(year) - 1}-Q4`
        : `${year}-Q${Number(part.slice(1)) - 1}`
      : part === '01'
        ? `${Number(year) - 1}-12`
        : `${year}-${String(Number(part) - 1).padStart(2, '0')}`;
  return stock ? `${previous}-C` : previous;
}

/** A period's notation: a year, a month or quarter, or D406's stock file. */
const notation = (period: string) =>
  period.endsWith('-C') ? 'stock' : /^\d{4}$/.test(period) ? 'year' : 'period';

describe('a return is written only in a layout verified for its period', () => {
  let s: Scenario;
  beforeAll(async () => {
    // Books from 2025: every last verified period is in them.
    s = await scenario({ year: 2025 });
    open.push(s);
  });
  const prepare = (kind: string, period: string) =>
    s.refused(s.invoke(s.owner, 'declarations.prepare', { kind, period, options: {} }));

  test('every return of the registry has its edge here', () => {
    expect([...new Set(edges.map(({ kind }) => kind))].sort()).toEqual(
      [...new Set(returnLayouts.map(({ kind }) => kind))].sort(),
    );
  });

  test('every row names the namespace its writer writes, at its first and its last period', () => {
    for (const row of returnLayouts) {
      for (const period of [row.from, row.through])
        expect([
          row.kind,
          period,
          s.engine.declarations.formatOf(row.kind, period)?.split(' ').includes(row.namespace),
        ]).toEqual([row.kind, period, true]);
      // Before the first row of a return and notation, nothing is written.
      const earlier = returnLayouts.some(
        (other) =>
          other.kind === row.kind &&
          notation(other.from) === notation(row.from) &&
          other.from < row.from,
      );
      if (!earlier)
        expect([
          row.kind,
          before(row.from),
          s.engine.declarations.formatOf(row.kind, before(row.from)),
        ]).toEqual([row.kind, before(row.from), null]);
    }
  });

  for (const { kind, last, format, refused, next, gap } of edges)
    test(`${kind}: ${last} is written as before; ${next} is a FORMAT_GAP naming the last period`, async () => {
      // The last period verified: its format, and preparing it goes on to read the options.
      expect(s.engine.declarations.formatOf(kind, last)).toBe(format);
      expect(s.engine.declarations.formatGap(kind, last)).toBeNull();
      expect((await prepare(kind, last))?.code).toBe(refused);
      // The next one: no format, refused before any option is read, naming both periods.
      expect(s.engine.declarations.formatOf(kind, next)).toBeNull();
      expect(s.engine.declarations.formatGap(kind, next)).toBe(gap);
      expect(await prepare(kind, next)).toMatchObject({ code: 'FORMAT_GAP', message: gap });
    });

  test('a period before the first layout is no gap to verify: its format is not available', async () => {
    const unavailable =
      'Formatul ANAF al declarației D300 pentru iulie 2025 nu este disponibil în xFactura.';
    expect(s.engine.declarations.formatGap('D300', '2025-07')).toBe(unavailable);
    expect(await prepare('D300', '2025-07')).toMatchObject({
      code: 'FORMAT_GAP',
      message: unavailable,
    });
    // A kind the engine does not prepare, or a period not in its notation, is no format gap; nor
    // is a stock file asked for a year.
    expect(s.engine.declarations.formatGap('X999', '2027-01')).toBeNull();
    expect(s.engine.declarations.formatGap('D300', '2027')).toBeNull();
    expect(s.engine.declarations.formatGap('D406', '2026-C')).toBeNull();
    expect((await prepare('D406', '2026-C'))?.code).toBe('VALIDATION');
  });

  test('a return written in a format no longer the one verified for its period is a gap too', () => {
    // As written before every format named its namespace, or (D112, D406) before it named the
    // structure too: the same layout, no gap, for a period each covers.
    const v7 = 'D112 mfp:anaf:dgti:declaratie_unica:declaratie:v7';
    for (const [kind, period, written] of [
      ['D301', '2026-12', 'D301 v1'],
      ['D390', '2026-12', 'D390 v3'],
      ['D398', '2026-Q4', 'D398 A1.0.10'],
      ['D112', '2026-03', v7],
      ['D112', '2026-06', v7],
      ['D112', '2026-07', v7],
      ['D112', '2026-09', v7],
      ['D406', '2026-12', 'D406 mfp:anaf:dgti:d406:declaratie:v1'],
      ['D406', '2026-Q4', 'D406 mfp:anaf:dgti:d406:declaratie:v1'],
      ['D406', '2025', 'D406 A mfp:anaf:dgti:d406:declaratie:v1'],
      ['D406', '2026-12-C', 'D406 C mfp:anaf:dgti:d406:declaratie:v1'],
    ] as const)
      expect([kind, period, s.engine.declarations.formatGap(kind, period, written)]).toEqual([
        kind,
        period,
        null,
      ]);
    // The first structure's last month and the second's first: each is stale in the other.
    expect(
      s.engine.declarations.formatGap('D112', '2026-07', `${v7} (structura_D112_0126_300326)`),
    ).not.toBeNull();
    expect(
      s.engine.declarations.formatGap('D112', '2026-06', `${v7} (structura_D112_0726_070926)`),
    ).not.toBeNull();
    // D112's two structures of 2026 share the namespace: a September return written in the first
    // half's structure is stale.
    expect(
      s.engine.declarations.formatGap('D112', '2026-09', `${v7} (structura_D112_0126_300326)`),
    ).toBe(
      'Declarația D112 pentru septembrie 2026 a fost pregătită într-un format ANAF care nu mai este cel verificat în xFactura pentru această perioadă; pregătiți-o din nou.',
    );
    expect(
      s.engine.declarations.formatGap('D300', '2026-12', 'D300 mfp:anaf:dgti:d300:declaratie:v12'),
    ).toBeNull();
    expect(
      s.engine.declarations.formatGap('D300', '2026-12', 'D300 mfp:anaf:dgti:d300:declaratie:v11'),
    ).toBe(
      'Declarația D300 pentru decembrie 2026 a fost pregătită într-un format ANAF care nu mai este cel verificat în xFactura pentru această perioadă; pregătiți-o din nou.',
    );
    expect(
      s.engine.declarations.formatGap('S1005', '2025', 'S1005 mfp:anaf:dgti:s1005:declaratie:v14'),
    ).toBe(
      'Situațiile financiare (S1005) pentru 2025 au fost pregătite într-un format ANAF care nu mai este cel verificat în xFactura pentru această perioadă; pregătiți-le din nou.',
    );
    // Past the last period verified, whatever it was written in, the gap is the period's.
    expect(
      s.engine.declarations.formatGap('D300', '2027-01', 'D300 mfp:anaf:dgti:d300:declaratie:v12'),
    ).toBe(gapOf('declarației D300', 'ianuarie 2027', 'decembrie 2026'));
  });

  test('a new layout in the same namespace makes the returns written before it stale', () => {
    // Writers of a later D112 structure from October 2026, and of a later SAF-T schema, that
    // keep their namespaces (v7, v1).
    const unread = () => Promise.reject(new Error('Regulile nu se citesc aici.'));
    const d112 = d112Declaration(secret, unread);
    const d406 = d406Declaration(s.objects, unread, secret);
    const v7 = 'D112 mfp:anaf:dgti:declaratie_unica:declaratie:v7';
    const newer = new Engine(s.db, s.objects, secret, {
      declarations: [
        {
          ...d112,
          format: (month) =>
            month < '2026-10' ? d112.format(month) : `${v7} (structura_D112_1026_051026)`,
        },
        {
          ...d406,
          format: () =>
            'D406 mfp:anaf:dgti:d406:declaratie:v1 (Ro_SAFT_Schema_v250_2026, RO_SAFT_SchemaDefCod_01.10.2026)',
        },
      ],
    });
    const stale = (kind: string, period: string) =>
      `Declarația ${kind} pentru ${period} a fost pregătită într-un format ANAF care nu mai este cel verificat în xFactura pentru această perioadă; pregătiți-o din nou.`;
    // October's D112, written in the namespace alone or in the structure of July, is stale;
    // September's is not.
    for (const written of [v7, `${v7} (structura_D112_0726_070926)`])
      expect(newer.declarations.formatGap('D112', '2026-10', written)).toBe(
        stale('D112', 'octombrie 2026'),
      );
    expect(newer.declarations.formatGap('D112', '2026-09', v7)).toBeNull();
    // D406 written before the format named its schema, or in the schema before.
    for (const written of ['D406 mfp:anaf:dgti:d406:declaratie:v1', `D406 ${d406Layout}`])
      expect(newer.declarations.formatGap('D406', '2026-12', written)).toBe(
        stale('D406', 'decembrie 2026'),
      );
  });

  test('a layout stretched past its writer’s periods is a gap, not an error', async () => {
    // The registry as a careless rollover could leave it: D112's structure of July 2026 through
    // 2027, which its writer refuses (it knows the structures of 2026 only), and D212's web form
    // of the income of 2025 through 2026, for which its writer has none.
    const stretched = new ReturnFormats(
      returnLayouts.map((row) =>
        row.kind === 'D112' && row.through === '2026-12'
          ? { ...row, through: '2027-12' }
          : row.kind === 'D212' && row.through === '2025'
            ? { ...row, through: '2026' }
            : row,
      ),
    );
    const t = await scenario({ clock: () => Date.UTC(2026, 10, 10, 10), formats: stretched });
    open.push(t);
    for (const [axis, value] of Object.entries({
      'entity.form': 'pfa',
      'books.system': 'single',
      'vat.status': 'non_vat',
      employer: 'yes',
      'payroll.period': 'monthly',
    }))
      await t.invoke(t.owner, 'profile.record', {
        axis,
        value,
        effectiveFrom: '2026-01-01',
        evidenceId: (await t.evidence(`${axis}.pdf`)).id,
      });
    const unavailable = (kind: string, period: string) =>
      `Formatul ANAF al declarației ${kind} pentru ${period} nu este disponibil în xFactura.`;
    const rows = await t.list<Obligation>(t.owner, 'obligations.calendar', {
      from: '2026-12',
      to: '2027-01',
      today: '2026-11-10',
    });
    for (const [kind, period, text] of [
      ['D112', '2027-01', unavailable('D112', 'ianuarie 2027')],
      ['D212', '2026', unavailable('D212', '2026')],
    ] as const) {
      // After what else the row waits on, if anything (D112's period of 2027, not yet verified).
      const row = rows.find((item) => item.kind === kind && item.period === period);
      expect(row?.gap, kind).toEndWith(`FORMAT_GAP: ${text}`);
      expect(t.engine.declarations.formatGap(kind, period)).toBe(text);
      expect(
        await t.refused(t.invoke(t.owner, 'declarations.prepare', { kind, period, options: {} })),
      ).toMatchObject({ code: 'FORMAT_GAP', message: text });
    }
    const items = (
      await t.invoke<{ items: WorkItem[] }>(t.owner, 'work.list', {
        kinds: ['obligation.due'],
        limit: 200,
      })
    ).items;
    expect(items.find((item) => item.subject.id === 'D112|2027-01')!.message).toEndWith(
      ` ${unavailable('D112', 'ianuarie 2027')}`,
    );
  });
});

type Obligation = {
  kind: string;
  period: string;
  due: string | null;
  status: string;
  gap: string | null;
};
type WorkItem = {
  kind: string;
  subject: { id: string };
  severity: string;
  message: string;
  details: { status: string; gap: string | null };
  next: { operation: string; by: string }[];
};

/** A company with its books from 2026, and its facts from then; the engine's day is 10 November
 * 2026 unless given. */
async function company(facts: Record<string, string>, now = Date.UTC(2026, 10, 10, 10)) {
  const s = await scenario({ clock: () => now });
  open.push(s);
  for (const [axis, value] of Object.entries(facts))
    await s.invoke(s.owner, 'profile.record', {
      axis,
      value,
      effectiveFrom: '2026-01-01',
      evidenceId: (await s.evidence(`${axis}.pdf`)).id,
    });
  const calendar = (from: string, to: string, today: string) =>
    s.list<Obligation>(s.owner, 'obligations.calendar', { from, to, today });
  const work = async () =>
    (
      await s.invoke<{ items: WorkItem[] }>(s.owner, 'work.list', {
        kinds: ['obligation.due'],
        limit: 200,
      })
    ).items;
  return { s, calendar, work };
}

describe('the returns of 2027 and of FY2026 stay on the calendar and the worklist, as gaps', () => {
  test('a VAT payer and employer: January 2027’s returns name the gap; December’s have none', async () => {
    const { calendar, work } = await company({
      'entity.form': 'srl',
      'vat.status': 'normal_vat',
      'vat.period': 'monthly',
      employer: 'yes',
      'payroll.period': 'monthly',
      income_tax: 'micro',
    });
    const january2027 = (kind: string) =>
      gapOf(`declarației ${kind}`, 'ianuarie 2027', 'decembrie 2026');
    const rows = await calendar('2026-12', '2027-01', '2026-11-10');
    const january = rows.filter((row) => row.period === '2027-01');
    // Every return of January 2027 is listed (the micro tax's D100 is quarterly), with what it
    // waits on and its FORMAT_GAP.
    expect(january.map((row) => row.kind).sort()).toEqual(['D112', 'D300', 'D394', 'D406']);
    for (const row of january) {
      expect([row.kind, row.status]).toEqual([row.kind, 'blocked']);
      expect(row.gap, row.kind).toEndWith(`FORMAT_GAP: ${january2027(row.kind)}`);
    }
    // December 2026's are written as before: due, without a gap.
    const december = rows.filter((row) => row.period === '2026-12');
    expect(december.length).toBeGreaterThan(0);
    for (const row of december) expect([row.kind, row.gap]).toEqual([row.kind, null]);

    // The worklist reads them the same: each of January 2027 says why it cannot be written.
    const items = (await work()).filter((item) => item.subject.id.endsWith('|2027-01'));
    expect(items.map((item) => item.subject.id).sort()).toEqual(
      january.map((row) => `${row.kind}|2027-01`).sort(),
    );
    for (const item of items) {
      const kind = item.subject.id.split('|')[0]!;
      expect(item.message).toEndWith(` ${january2027(kind)}`);
      expect(item.details.gap).toContain(`FORMAT_GAP: ${january2027(kind)}`);
    }
  });

  test('outside VAT: the statements and the quarter of 2027 are due, each with its FORMAT_GAP', async () => {
    const { calendar, work } = await company({
      'entity.form': 'srl',
      'vat.status': 'non_vat',
      'vat.eu': 'none',
      employer: 'no',
      income_tax: 'micro',
      'size.category': 'micro',
    });
    const statementsGap = gapOf('situațiilor financiare (S1005)', '2026', '2025');
    const rows = await calendar('2026-10', '2027-03', '2026-11-10');
    const of = (kind: string, period: string) =>
      rows.find((row) => row.kind === kind && row.period === period);
    // FY2026's statements, filed in 2027: due, in no verified layout.
    expect(of('S1005', '2026')).toMatchObject({
      status: 'due',
      due: '2027-05-31',
      gap: `FORMAT_GAP: ${statementsGap}`,
    });
    // The quarter of 2026 is written; the first of 2027 is listed with its gap.
    expect(of('D406', '2026-Q4')).toMatchObject({ status: 'due', gap: null });
    expect(of('D406', '2027-Q1')?.gap).toEndWith(
      `FORMAT_GAP: ${gapOf('declarației D406', 'trimestrul I 2027', 'decembrie 2026')}`,
    );
    // On the worklist, the statements are due with their gap: preparing them would be refused, so
    // the step is to record a filing made outside the engine.
    const statements = (await work()).find((item) => item.subject.id === 'S1005|2026');
    expect(statements).toMatchObject({
      details: { status: 'due', gap: `FORMAT_GAP: ${statementsGap}` },
    });
    expect(statements!.message).toEndWith(` ${statementsGap}`);
    expect(statements!.next.map((step) => step.operation)).toEqual([
      'questions.ask',
      'questions.answer',
    ]);
  });

  test('the statements of FY2026: their answers are information, the format not verified', async () => {
    const { s } = await company(
      { 'entity.form': 'srl', 'size.category': 'micro' },
      Date.UTC(2027, 0, 5, 10),
    );
    const items = (
      await s.invoke<{ items: (WorkItem & { details: { format: boolean } })[] }>(
        s.owner,
        'work.list',
        { kinds: ['annual.input'], limit: 200 },
      )
    ).items;
    const statements = items.find((item) => item.subject.id === 'S1005|2026');
    expect(statements).toMatchObject({ severity: 'info', details: { format: false } });
    expect(statements!.message).toContain(
      'Formatul ANAF al situațiilor financiare pentru 2026 nu a fost încă verificat în xFactura; ele se pot întocmi după verificare.',
    );
  });
});

describe('a return prepared before its period lost its verified layout', () => {
  /** A synthetic CNP with a valid control digit. */
  const cnp = (body: string) => {
    const weights = [2, 7, 9, 1, 4, 6, 3, 5, 8, 2, 7, 9];
    const control =
      weights.reduce((sum, weight, index) => sum + weight * Number(body[index]), 0) % 11;
    return `${body}${control === 10 ? 1 : control}`;
  };
  /** A PDF of the return with its XML attached, as ANAF's tool makes it; `signed`, with the
   * signature dictionary a signer's update appends. */
  const pdfOf = async (xml: Uint8Array, signed: boolean) => {
    const document = await PDFDocument.create();
    document.addPage();
    await document.attach(xml, 'd205.xml');
    return Buffer.concat([
      await document.save(),
      Buffer.from(
        signed ? '\n99 0 obj\n<< /Type /Sig /ByteRange [0 0 0 0] >>\nendobj\n%%EOF\n' : '',
      ),
    ]);
  };
  /** ANAF's validator accepting every return, and its tool making the PDF to sign. */
  const accepting: DeclarationValidator = {
    id: 'validator de test',
    validate: async () => ({ ok: true, messages: [] }),
    pdf: async (_kind, xml) => ({ ok: true, messages: [], pdf: await pdfOf(xml, false) }),
  };
  const clock = () => Date.UTC(2027, 0, 15, 10);

  test('is not validated, authorized or exported; the calendar and the worklist offer the filing outside the engine', async () => {
    // The D205 of 2026, prepared while a registry verified the layout of 2025 for it too.
    const s = await scenario({
      cui: '18547290',
      clock,
      formats: formatsThrough2026,
      declarationValidator: accepting,
    });
    open.push(s);
    await s.invoke(s.owner, 'sales.seller.record', {
      details: {
        name: 'Exemplu Servicii SRL',
        vatId: 'RO18547290',
        address: { lines: ['Str. Lungă 10'], city: 'Galați', subdivision: 'RO-GL', country: 'RO' },
      },
    });
    await s.book(
      'ledger.general',
      journal(
        (await s.evidence('balanta-deschidere.pdf')).id,
        [
          { account: '5121', side: 'D', amount: '100000.00' },
          { account: '1171', side: 'C', amount: '100000.00' },
        ],
        { date: '2026-01-01', purpose: 'opening' },
      ),
    );
    const party = (kind: string, name: string) =>
      s.invoke<{ id: string }>(s.owner, 'parties.create', { kind, country: 'RO', name });
    const anaf = await party('ro_public_institution', 'ANAF');
    const person = await party('ro_individual', 'Popescu Ana');
    await s.invoke(s.owner, 'parties.recordCnp', { partyId: person.id, cnp: cnp('285072217002') });
    const distributed = await s.post(
      await s.approve(
        await s.propose('dividends.distribute', {
          date: '2026-05-20',
          evidenceId: (await s.evidence('hotarare-aga.pdf')).id,
          shareholders: [{ partyId: person.id, amount: '30000.00' }],
        }),
      ),
    );
    await s.post(
      await s.approve(
        await s.propose('dividends.withhold', {
          distributionEntryId: distributed.entry!.id,
          openItem: distributed.effect!.openItems[0]!.id,
          date: '2026-06-10',
          gross: '30000.00',
          authorityId: anaf.id,
        }),
      ),
    );
    const d205 = await s.invoke<{ id: string; state: string; evidenceId: string }>(
      s.owner,
      'declarations.prepare',
      {
        kind: 'D205',
        period: '2026',
        options: {
          declarant: { lastName: 'Popescu', firstName: 'Ana', role: 'Administrator' },
          paidAs: 'gross',
        },
      },
    );
    expect(d205.state).toBe('validated_official');
    const artifactId = d205.id;

    // The same books, the engine on the registry as it stands: no layout verified for 2026.
    const later = new Engine(s.db, s.objects, secret, { clock, declarationValidator: accepting });
    const gap = gapOf('declarației D205', '2026', '2025');
    const views = (engine: Engine) => {
      const run = <T>(actor: Actor, operation: string, input: unknown) =>
        engine.invoke(actor, operation, randomUUID(), input) as Promise<T>;
      return {
        run,
        row: async () =>
          (
            await run<{ items: Obligation[] }>(s.owner, 'obligations.calendar', {
              from: '2026-01',
              to: '2026-12',
              today: '2027-01-15',
            })
          ).items.find((row) => row.kind === 'D205' && row.period === '2026'),
        item: async () =>
          (
            await run<{ items: WorkItem[] }>(s.owner, 'work.list', {
              kinds: ['obligation.due'],
              limit: 200,
            })
          ).items.find((item) => item.subject.id === 'D205|2026'),
      };
    };
    const now = views(later);
    const before = views(s.engine);
    const refusal = async (engine: Engine, operation: string) => {
      const error = await s.refused(
        engine.invoke(s.owner, operation, randomUUID(), { artifactId }),
      );
      return error && { code: error.code, message: error.message };
    };
    const filedOutside = ['questions.ask', 'questions.answer'];

    // Prepared: validating it is refused with the gap; its authorization is blocked by it.
    expect(await refusal(later, 'declarations.validate')).toEqual({
      code: 'FORMAT_GAP',
      message: gap,
    });
    const request = await now.run<ActionView>(s.owner, 'declarations.authorize.request', {
      artifactId,
    });
    expect((request.preview as { findings: unknown[] }).findings).toEqual([
      { code: 'FORMAT_GAP', message: gap },
    ]);
    expect(
      (
        await s.refused(
          later.invoke(s.reviewer, 'actions.approve', randomUUID(), {
            id: request.id,
            previewHash: request.previewHash,
          }),
        )
      )?.code,
    ).toBeDefined();
    // Its PDF is refused for the format before its missing authorization.
    expect(await refusal(later, 'declarations.pdf')).toEqual({ code: 'FORMAT_GAP', message: gap });
    expect(await now.row()).toMatchObject({ status: 'prepared', gap: `FORMAT_GAP: ${gap}` });
    const prepared = await now.item();
    expect(prepared!.message).toEndWith(` ${gap}`);
    expect(prepared!.next.map((step) => step.operation)).toEqual(filedOutside);
    // Under the registry it was prepared in, the same return has no gap.
    expect(await before.row()).toMatchObject({ status: 'prepared', gap: null });
    expect((await before.item())!.next.map((step) => step.operation)).toEqual([
      'declarations.validate',
      'declarations.authorize.request',
    ]);

    // A newer registry verifies another layout for 2026, which a newer writer writes: the period
    // has a verified format, only not the one the return was written in. Validating it and
    // authorizing it are refused for that.
    const newer = new Engine(s.db, s.objects, secret, {
      clock,
      declarationValidator: accepting,
      formats: formatsThrough2026,
      declarations: [
        {
          ...d205Declaration(secret, formatsThrough2026),
          format: () => 'D205 mfp:anaf:dgti:d205:declaratie:v4',
        },
      ],
    });
    const next = views(newer);
    const replaced =
      'Declarația D205 pentru 2026 a fost pregătită într-un format ANAF care nu mai este cel verificat în xFactura pentru această perioadă; pregătiți-o din nou.';
    expect(await refusal(newer, 'declarations.validate')).toEqual({
      code: 'FORMAT_GAP',
      message: replaced,
    });
    const stale = await next.run<ActionView>(s.owner, 'declarations.authorize.request', {
      artifactId,
    });
    expect((stale.preview as { findings: unknown[] }).findings).toEqual([
      { code: 'FORMAT_GAP', message: replaced },
    ]);

    // Authorized under the registry it was prepared in; the books reopened refuse its PDF the
    // same way.
    const authorize = await before.run<ActionView>(s.owner, 'declarations.authorize.request', {
      artifactId,
    });
    await before.run(s.reviewer, 'actions.approve', {
      id: authorize.id,
      previewHash: authorize.previewHash,
    });
    await before.run(s.reviewer, 'actions.execute', { id: authorize.id });
    // There its PDF passes the format: ANAF's tool makes it, to be signed.
    expect(
      (await before.run<{ state: string }>(s.owner, 'declarations.pdf', { artifactId })).state,
    ).toBe('exported_for_signing');
    expect(await refusal(later, 'declarations.pdf')).toEqual({ code: 'FORMAT_GAP', message: gap });
    expect(await now.row()).toMatchObject({ status: 'authorized', gap: `FORMAT_GAP: ${gap}` });
    expect((await now.item())!.next.map((step) => step.operation)).toEqual(filedOutside);

    // Under the newer registry it is rewritten in the layout verified now, or its filing outside
    // recorded.
    expect(await refusal(newer, 'declarations.pdf')).toEqual({
      code: 'FORMAT_GAP',
      message: replaced,
    });
    expect(await next.row()).toMatchObject({
      status: 'authorized',
      gap: `FORMAT_GAP: ${replaced}`,
    });
    const rewrite = await next.item();
    expect(rewrite!.next.map((step) => step.operation)).toEqual([
      'declarations.prepare',
      ...filedOutside,
    ]);
    expect(rewrite!.next[0]).toMatchObject({
      inputHint: { kind: 'D205', period: '2026', supersedesId: artifactId },
    });

    // Signed and filed under the registry it was prepared in: a filed return carries no
    // FORMAT_GAP under any registry, its format being the one ANAF took.
    const xml = (await s.engine.evidence.read(s.owner, d205.evidenceId)).bytes;
    const signed = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: 'd205-semnat.pdf',
      mediaType: 'application/pdf',
      base64: Buffer.from(await pdfOf(xml, true)).toString('base64'),
    });
    await s.invoke(s.owner, 'declarations.importSigned', { artifactId, evidenceId: signed.id });
    await s.invoke(s.owner, 'declarations.recordSubmission', {
      artifactId,
      registrationNumber: 'INTERNT-123456789-2027',
      submittedOn: '2027-01-14',
      receiptEvidenceId: (await s.evidence('recipisa.pdf')).id,
    });
    for (const view of [now, next])
      expect(await view.row()).toMatchObject({ status: 'filed', gap: null });

    // Rejected by ANAF: as the registry stands, no layout is verified for 2026, so the return
    // takes its period's gap and only its filing outside the engine is offered, not a rewrite
    // `prepare` would refuse. Where a layout is verified for 2026, it is rewritten as usual.
    await s.invoke(s.owner, 'declarations.recordOutcome', {
      artifactId,
      outcome: 'rejected',
      evidenceId: (await s.evidence('respingere.pdf')).id,
    });
    expect(await now.row()).toMatchObject({ status: 'rejected', gap: `FORMAT_GAP: ${gap}` });
    const rejected = await now.item();
    expect(rejected!.message).toEndWith(` ${gap}`);
    expect(rejected!.next.map((step) => step.operation)).toEqual(filedOutside);
    expect(await next.row()).toMatchObject({ status: 'rejected', gap: null });
  });
});
