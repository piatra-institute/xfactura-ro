import { ReturnFormats, returnLayouts } from 'xfactura-core/ro/declarations/formats';

/** The annual returns whose writers take the year 2026, filed in 2027. */
const annual2026 = ['D101', 'D204', 'D205', 'D207', 'D406'];

/**
 * The registry with the annual layouts verified for 2025 stretched to the year 2026, for tests
 * that exercise those writers on the financial or income year 2026 (the year their books are
 * in). Not evidence: the engine refuses those years (FORMAT_GAP) until someone verifies ANAF's
 * package for them, and `formats.integration.test.ts` holds it to that.
 */
export const formatsThrough2026 = new ReturnFormats(
  returnLayouts.map((layout) =>
    annual2026.includes(layout.kind) && layout.through === '2025'
      ? {
          ...layout,
          through: '2026',
          basis: 'Tests only: the layout of 2025 assumed for 2026, which nobody has verified.',
        }
      : layout,
  ),
);
