/**
 * ANAF's layouts of the returns the engine writes: for each, the periods it is written for and
 * the last period someone verified it for against ANAF's published package. A return is written
 * only in a layout verified for its period. Past a layout's `through`, a period has no layout (a
 * FORMAT_GAP) until someone checks ANAF's package for it and extends `through` or adds the new
 * layout; the last layout is never assumed for a later period. Extending `through` is a reviewed
 * change, as a rule's is (docs/ROLLOVER.md, "Return layouts to pin").
 *
 * The registry only gates: each return's writer still picks the layout it writes. A row names the
 * namespace that writer writes for its periods, and the engine's formats.integration.test.ts
 * holds the two together at every row's first and last period: a new row needs the writer's
 * layout selection changed in the same change.
 *
 * Periods are written as each return names them: a month (`2026-01`), a quarter (`2026-Q1`), a
 * year (`2025`), and D406's on-demand stock file as its month or quarter with `-C`
 * (`2026-03-C`). A month or quarter is compared by its last month, as ANAF binds a layout to the
 * reporting period's end; a year by its December. A row covers the periods of its own notation
 * only: D406's monthly, annual and stock files are three rows.
 */

/** What a layout's `through` rests on. */
export type LayoutEvidence =
  /** ANAF's kit pinned in scripts/validators/sources.json (`source`, the folder it is installed
   * in under .validators/), the file ANAF publishes it as, its SHA-256 and the date on it; with
   * `structure`, ANAF's structure in .sources/ that carries the kit's layout to a period the kit
   * predates. */
  | { kit: string; source: string; sha256: string; published: string; structure?: string }
  /** No validator: the act or the published form that introduced the layout. */
  | { act: string };

export type ReturnLayout = {
  /** The return, as `declarations.prepare` names it. */
  kind: string;
  /** ANAF's namespace, as the writer puts it on the return's root element and in its format. */
  namespace: string;
  /** ANAF's layout: the structure, form or schema it follows. */
  layout: string;
  /** The first period written in it. */
  from: string;
  /** The last period it was verified for against ANAF's published package. */
  through: string;
  evidence: LayoutEvidence;
  /** Why `through` is that period. */
  basis: string;
};

type Notation = 'period' | 'year' | 'stock';

/** A period's notation and its last month (year × 12 + month − 1), or null when it is none of
 * the returns' notations. */
function parsePeriod(period: string): { notation: Notation; end: number } | null {
  const stock = period.endsWith('-C');
  const text = stock ? period.slice(0, -2) : period;
  const year = /^(\d{4})$/.exec(text);
  if (year) return stock ? null : { notation: 'year', end: Number(year[1]) * 12 + 11 };
  const month = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(text);
  if (month)
    return {
      notation: stock ? 'stock' : 'period',
      end: Number(month[1]) * 12 + Number(month[2]) - 1,
    };
  const quarter = /^(\d{4})-Q([1-4])$/.exec(text);
  if (quarter)
    return {
      notation: stock ? 'stock' : 'period',
      end: Number(quarter[1]) * 12 + Number(quarter[2]) * 3 - 1,
    };
  return null;
}

function bounds(layout: ReturnLayout) {
  const from = parsePeriod(layout.from);
  const through = parsePeriod(layout.through);
  if (!from || !through || from.notation !== through.notation || from.end > through.end)
    throw new Error(`The layout ${layout.kind} ${layout.layout} has invalid periods.`);
  return { notation: from.notation, from: from.end, through: through.end };
}

/** A registry of layouts: the pinned one is `returnFormats`. */
export class ReturnFormats {
  private readonly rows: {
    layout: ReturnLayout;
    notation: Notation;
    from: number;
    through: number;
  }[];

  constructor(readonly layouts: readonly ReturnLayout[]) {
    this.rows = layouts.map((layout) => ({ layout, ...bounds(layout) }));
    for (const [index, row] of this.rows.entries())
      for (const other of this.rows.slice(index + 1))
        if (
          row.layout.kind === other.layout.kind &&
          row.notation === other.notation &&
          row.from <= other.through &&
          other.from <= row.through
        )
          throw new Error(`The layouts of ${row.layout.kind} overlap.`);
  }

  /**
   * The layout a return is written in for a period: the latest layout begun by the period, if
   * someone verified it through the period; null otherwise (a FORMAT_GAP).
   */
  layout(kind: string, period: string): ReturnLayout | null {
    const parsed = parsePeriod(period);
    if (!parsed) return null;
    const begun = this.rows
      .filter(
        (row) =>
          row.layout.kind === kind && row.notation === parsed.notation && row.from <= parsed.end,
      )
      .sort((a, b) => b.from - a.from)[0];
    return begun && parsed.end <= begun.through ? begun.layout : null;
  }

  /**
   * For a period no layout covers: the last period verified before it, of the same notation, or
   * null when no layout of the return began before it (or one covers it).
   */
  verifiedThrough(kind: string, period: string): string | null {
    const parsed = parsePeriod(period);
    if (!parsed || this.layout(kind, period)) return null;
    const before = this.rows
      .filter(
        (row) =>
          row.layout.kind === kind && row.notation === parsed.notation && row.through < parsed.end,
      )
      .sort((a, b) => b.through - a.through)[0];
    return before?.layout.through ?? null;
  }
}

/** The SAF-T kit: D406's three files. */
const saftKit = {
  kit: 'duk_SAFT_an_luna_20260216.zip',
  source: 'anaf-saft',
  sha256: 'ad9ea1aca869c9a98094bf65de693a6eb3b45d3e0cf4580b64c973542d82ec06',
  published: '2026-02-16',
};
const d300Kit = {
  kit: 'D300Validator_11022026_2.zip',
  source: 'anaf',
  sha256: '95f58433495c57012a76ee4c773250e6100d54310896cef856bf988f6839b11c',
  published: '2026-02-11',
};
/** Why a monthly or quarterly layout stops at December 2026. */
const no2027Kit = 'No kit in .validators/ is dated for 2027: the last period of 2026.';

/**
 * The pinned layouts, by return. Monthly and quarterly returns are verified through the last
 * period of 2026: no kit in .validators/ is dated for 2027. An annual return is verified for the
 * financial or income year its kit is for, the year filed in 2026: the returns for 2026 are filed
 * in 2027, under packages nobody has checked yet.
 */
export const returnLayouts: readonly ReturnLayout[] = [
  {
    kind: 'D100',
    namespace: 'mfp:anaf:dgti:d100:declaratie:v2',
    layout: 'structure D100/D710 of 14.09.2026 (OPANAF 57/2026)',
    from: '2026-01',
    through: '2026-12',
    evidence: {
      kit: 'D100_14092026.zip',
      source: 'anaf',
      sha256: '92cc8156e3522abc0fef055236598908c2bade3c233f72ff9aaba394e455e24a',
      published: '2026-09-14',
    },
    basis: no2027Kit,
  },
  {
    kind: 'D101',
    namespace: 'mfp:anaf:dgti:d101:declaratie:v10',
    layout:
      "form of OPANAF 206/2025: FY2024 under the kit's validator J11.0.2 (parameter set 1), FY2025 under the structure of 26.01.2026 (structura_D101_2025_260126) and validator J11.0.4 (set 2)",
    from: '2024',
    through: '2025',
    evidence: {
      kit: 'D101_vJ1104.zip',
      source: 'anaf',
      sha256: '13932f36b1a2c60d6bdedf793e5df8ef00a7a0322a9de8c2fa2008e3c4627150',
      published: '2026-09-22',
    },
    basis:
      'The structure is for the financial year 2025, filed in 2026; FY2026 is filed by 25 June 2027 under the form then in force.',
  },
  {
    kind: 'D112',
    namespace: 'mfp:anaf:dgti:declaratie_unica:declaratie:v7',
    layout: 'structure D112_A7.2.6 of 30.03.2026 (salMin 4050, Suma300)',
    from: '2026-01',
    through: '2026-06',
    evidence: {
      kit: 'D112Validator_22042026.zip',
      source: 'anaf-d112-0126',
      sha256: '9e0c82bf9b5fe0b60db1550825403151be76c877edcf00a2b7b93f714342d83f',
      published: '2026-04-22',
    },
    basis: 'The months the structure is for: 07/2026 has its own.',
  },
  {
    kind: 'D112',
    namespace: 'mfp:anaf:dgti:declaratie_unica:declaratie:v7',
    layout: 'structure of 07.09.2026 (salMin 4325, Suma200)',
    from: '2026-07',
    through: '2026-12',
    evidence: {
      kit: 'D112_03112026.zip',
      source: 'anaf',
      sha256: 'da375ffa481bae8a67f4c55cd078b2c3c6efebed6fba55d784191b09f0c1f3fb',
      published: '2026-11-03',
    },
    basis: no2027Kit,
  },
  {
    kind: 'D204',
    namespace: 'mfp:anaf:dgti:d204:declaratie:v3',
    layout: 'structure of 15.01.2026 (an >= 2018), form of OPANAF 90/2022',
    from: '2022',
    through: '2025',
    evidence: {
      kit: 'D204_16012026.zip',
      source: 'anaf',
      sha256: '5679dd855e0142f066a3715101ed803e079f3dba2416d3f43ccf529bdd541aee',
      published: '2026-01-16',
    },
    basis: 'The kit is for the income of 2025, filed in 2026; the income of 2026 is filed in 2027.',
  },
  {
    kind: 'D205',
    namespace: 'mfp:anaf:dgti:d205:declaratie:v3',
    layout: 'structure of 12.02.2026 (structura_D205_2025_120226, OPANAF 102/2025)',
    from: '2025',
    through: '2025',
    evidence: {
      kit: 'D205_J905.zip',
      source: 'anaf',
      sha256: '248ef793db0185e336bff76641d7a3288c466a77a141b340c213d890e259b46e',
      published: '2026-02-24',
    },
    basis:
      'The structure is for the year 2025, filed in 2026; the writer also takes 2026, filed by the end of February 2027.',
  },
  {
    kind: 'D207',
    namespace: 'mfp:anaf:dgti:d207:declaratie:v2',
    layout: 'structure of 20.02.2026 (structura_D207_2025_200226, OPANAF 179/2022)',
    from: '2021',
    through: '2025',
    evidence: {
      kit: 'D207_20250220.zip',
      source: 'anaf',
      sha256: '15df23630b988e9dac5751ef5bbb6623bc5bb5e51c9d1c2b2e5a95a1cdb79338',
      published: '2025-02-20',
      structure: '.sources/ANAF_D207/structura_D207_2025_200226.pdf',
    },
    basis:
      'The kit predates the end of 2025; the structure of 20.02.2026 is for the year 2025, filed in 2026, and changes nothing since 03.01.2022 (an >= 2021). The year 2026 is filed by the end of February 2027.',
  },
  {
    kind: 'D212',
    namespace: 'mfp:anaf:dgti:d212:declaratie:v11',
    layout: 'structure D212_A1.0.3 of 01.08.2025 (an_r 2025)',
    from: '2024',
    through: '2024',
    evidence: {
      kit: 'D212Validator_01082025.zip',
      source: 'anaf-saft',
      sha256: '58abef98dd0e5147dfe8c6842014d04c9595841000f8a13a0113b6b78ca61f4d',
      published: '2025-08-01',
    },
    basis: 'The validator takes an_r 2025 only: the income of 2024.',
  },
  {
    kind: 'D212',
    namespace: 'mfp:anaf:dgti:d212:declaratie:v11',
    layout: "ANAF's web form V-1.8.10 of 15.05.2026 (an_r 2026)",
    from: '2025',
    through: '2025',
    evidence: { act: "ANAF's web form D212 V-1.8.10 of 15.05.2026, without a validator" },
    basis:
      'The form is for the income of 2025; ANAF had published no structure for the income of 2026 on 4 November 2026.',
  },
  {
    kind: 'D300',
    namespace: 'mfp:anaf:dgti:d300:declaratie:v11',
    layout: 'structure 12.0.0 (form of 08-12/2025)',
    from: '2025-08',
    through: '2025-12',
    evidence: d300Kit,
    basis: 'The validator requires v11 for 08/2025-12/2025 and v12 from 01/2026.',
  },
  {
    kind: 'D300',
    namespace: 'mfp:anaf:dgti:d300:declaratie:v12',
    layout: 'structure 12.0.0, form D300_A12.0.2',
    from: '2026-01',
    through: '2026-12',
    evidence: d300Kit,
    basis: no2027Kit,
  },
  {
    kind: 'D301',
    namespace: 'mfp:anaf:dgti:d301:declaratie:v1',
    layout: 'structure D301_A2.0.0 (OPANAF 592/2016)',
    from: '2016-01',
    through: '2026-12',
    evidence: {
      kit: 'D301_20201022.zip',
      source: 'anaf',
      sha256: '74e49372f802c2ac038a1bd66c2deda3ba45f0b970f5d07e45c66307956e0e13',
      published: '2020-10-22',
    },
    basis: `The kit ANAF's page still publishes. ${no2027Kit}`,
  },
  {
    kind: 'D390',
    namespace: 'mfp:anaf:dgti:d390:declaratie:v3',
    layout: 'structure D390 XML 2020',
    from: '2020-03',
    through: '2026-12',
    evidence: {
      kit: 'D390_20250625.zip',
      source: 'anaf',
      sha256: 'eb82f117da7dcf873d748a6a0ea61e41c1a9ca30485e61073b66a28689b63c25',
      published: '2025-06-25',
    },
    basis: no2027Kit,
  },
  {
    kind: 'D394',
    namespace: 'mfp:anaf:dgti:d394:declaratie:v5',
    layout: 'structure of 15.09.2025',
    from: '2025-08',
    through: '2026-12',
    evidence: {
      kit: 'D394_17092025.zip',
      source: 'anaf',
      sha256: '8a762aed61ff568561a6b42c8e464289eb43911d55dab57d04ade715c9e4fb37',
      published: '2025-09-17',
    },
    basis: no2027Kit,
  },
  {
    kind: 'D398',
    namespace: 'mfp:anaf:dgti:d398:declaratie:v1',
    layout: 'structure A1.0.10 of 04.09.2024',
    from: '2026-Q1',
    through: '2026-Q4',
    evidence: {
      kit: 'D398_20250429.zip',
      source: 'anaf-saft',
      sha256: '153bfceda25743e014d3464ef94a6ae7d42cb9db46d05af15d05305999497bba',
      published: '2025-04-29',
    },
    basis: no2027Kit,
  },
  {
    kind: 'D406',
    namespace: 'mfp:anaf:dgti:d406:declaratie:v1',
    layout:
      'L/T (monthly or quarterly), schema 2.4.9, definitions of 16.02.2026 (21% and 11% codes)',
    from: '2025-07',
    through: '2026-12',
    evidence: saftKit,
    basis: `The validator's 21% and 11% codes apply from 07/2025. ${no2027Kit}`,
  },
  {
    kind: 'D406',
    namespace: 'mfp:anaf:dgti:d406:declaratie:v1',
    layout: 'A (assets), schema 2.4.9',
    from: '2025',
    through: '2025',
    evidence: saftKit,
    basis:
      'The kit is for the financial year 2025, filed in 2026; FY2026 is filed in 2027 by the statements’ deadline.',
  },
  {
    kind: 'D406',
    namespace: 'mfp:anaf:dgti:d406:declaratie:v1',
    layout: 'C (stock, on demand), schema 2.4.9',
    from: '2025-07-C',
    through: '2026-12-C',
    evidence: saftKit,
    basis: no2027Kit,
  },
  {
    kind: 'S1003',
    namespace: 'mfp:anaf:dgti:s1003:declaratie:v15',
    layout: 'structure of 27.01.2026, schema s1003_20260210.xsd',
    from: '2025',
    through: '2025',
    evidence: {
      kit: 'S1003_20260210.zip',
      source: 'anaf',
      sha256: '2609b96ce111060504b8945ecf30263cc89a5c7ab4911354392da751570e7722',
      published: '2026-02-10',
    },
    basis: 'The kit is for the financial year 2025.',
  },
  {
    kind: 'S1005',
    namespace: 'mfp:anaf:dgti:s1005:declaratie:v15',
    layout: 'structure of 27.01.2026, schema s1005_20260715.xsd',
    from: '2025',
    through: '2025',
    evidence: {
      kit: 'S1005_20260317.zip',
      source: 'anaf',
      sha256: '3c9357f6206801bf16a8ef2f04d2c51aa923df7829c07f44f49d5789b7248857',
      published: '2026-03-17',
    },
    basis: 'The kit is for the financial year 2025.',
  },
  {
    kind: 'S1046',
    namespace: 'mfp:anaf:dgti:s1046:declaratie:v1',
    layout: 'structure A1.0.0 of 28.01.2016 (an >= 2015)',
    from: '2025',
    through: '2025',
    evidence: {
      kit: 'S1046_20160209.zip',
      source: 'anaf',
      sha256: '4ab0688b52c3151bc8acb9dfb459d2f3f9f3e9985a2523c9a3e401fafe82144e',
      published: '2016-02-09',
    },
    basis:
      "ANAF's page for the financial year 2025 publishes this kit; a later year's page is not read.",
  },
];

/** The pinned registry the engine reads. */
export const returnFormats = new ReturnFormats(returnLayouts);
