import { z } from 'zod';
import type { ParameterDefinition, ParameterVersion } from '../rules';
import { parseLocalDate as date, type LocalDate } from '../time';
import { d300Rows, type D300Row } from './declarations/d300';

export const etvaDefinitions: ParameterDefinition[] = [
  {
    key: 'ro.etva.significance',
    axis: 'reporting_period_start',
    continuity: 'block',
    scope: [],
    value: z.union([
      z.object({ percent: z.string().regex(/^\d{1,3}$/), lei: z.string().regex(/^\d+$/) }).strict(),
      z.object({ applies: z.literal(false) }).strict(),
    ]),
    description:
      'Pragul diferențelor semnificative dintre decont și decontul precompletat RO e-TVA: procent și sumă, cumulativ; `applies: false` de când notificarea de conformare a fost abrogată.',
  },
];

/** The threshold of a VAT period, or that the law has none any more. */
export type EtvaRule = { percent: string; lei: string } | { applies: false };

export const etvaVersions: ParameterVersion[] = [
  // The first text's 1,000 lei; OUG nr. 87/2024 made it 5,000 within the week.
  {
    id: 'ro.etva.significance/2024-07-01',
    key: 'ro.etva.significance',
    scope: {},
    value: { percent: '20', lei: '1000' },
    from: date('2024-07-01'),
    to: null,
    reviewedThrough: date('2026-12-31'),
    knowledgeDate: date('2024-06-21'),
    status: 'extracted',
    withdrawn: true,
    clauses: ['OUG70/2024:art.5', 'OUG89/2025:art.XII-XIII'],
  },
  {
    id: 'ro.etva.significance/5000/2024-07-01',
    key: 'ro.etva.significance',
    scope: {},
    value: { percent: '20', lei: '5000' },
    from: date('2024-07-01'),
    to: date('2026-01-31'),
    reviewedThrough: null,
    knowledgeDate: date('2024-06-28'),
    status: 'extracted',
    clauses: ['OUG87/2024:art.III.2', 'OUG70/2024:art.5', 'OUG89/2025:art.XII-XIII'],
  },
  // Art. 5 is repealed from 9 March 2026. Its notice came by the 5th of the month after the
  // return's deadline: January 2026 is the last month it could reach (5 March), February the
  // first without one.
  {
    id: 'ro.etva.significance/none/2026-02-01',
    key: 'ro.etva.significance',
    scope: {},
    value: { applies: false },
    from: date('2026-02-01'),
    to: null,
    reviewedThrough: date('2027-06-30'),
    knowledgeDate: date('2026-03-09'),
    status: 'extracted',
    clauses: ['OUG13/2026:art.IV'],
  },
];

/** Who applied VAT on collection had neither the threshold nor its notice: OUG nr. 87/2024 brought
 * them in for them on 1 August 2025, OG nr. 22/2025 suspended them from its publication, 29 August,
 * and OUG nr. 89/2025 went on until the repeal. Between the two only the notice of June 2025's
 * return could come, by 5 August. */
export const etvaCashVatClauses = [
  'OUG87/2024:art.III.13',
  'OG22/2025:art.V(2)',
  'OUG89/2025:art.XII-XIII',
] as const;

/** Whether the threshold reaches a company on VAT on collection for the period ending on `end`. */
export const etvaReachesCashVat = (end: LocalDate): boolean => end.slice(0, 7) === '2025-06';

export type EtvaRow = {
  /** The D300 row as printed, and the element compared: its VAT, or its value without VAT. */
  row: string | undefined;
  element: string;
  declared: number;
  prefilled: number;
  difference: number;
  /** Null where the law sets no threshold. */
  significant: boolean | null;
};

/** Rows compared: the VAT column of each output and input row, or its value where it has no
 * VAT; regularization rows are left out (OUG nr. 70/2024 art. 5 alin. (2)–(3)). */
const compared = (() => {
  const rows = d300Rows as readonly D300Row[];
  const vat = new Set(
    rows.filter((row) => row.column === 2).map((row) => row.element.replace(/_2$/, '')),
  );
  return rows.filter(
    (row) =>
      (row.section === 'output' || row.section === 'input') &&
      !/^Regulariz/i.test(row.label) &&
      (row.column === 2 || (row.column === 1 && !vat.has(row.element.replace(/_1$/, '')))),
  );
})();

/**
 * Compares a VAT return's rows with the pre-filled return RO e-TVA (whole lei). Without a rule in
 * force (`applies: false`) only the differences are given. Under the threshold, a row differs
 * significantly when the difference reaches both the percentage, of the pre-filled amount, and
 * the amount in lei. Which amount the percentage is taken of the ordinance does not say; the
 * pre-filled one is this engine's reading, for the expert's review.
 */
export function etvaDifferences(
  declared: Readonly<Record<string, number>>,
  prefilled: Readonly<Record<string, number>>,
  rule: EtvaRule,
  period: { year: number; month: number },
): EtvaRow[] {
  const threshold =
    'applies' in rule ? null : { percent: BigInt(rule.percent), lei: BigInt(rule.lei) };
  return compared
    .filter((row) => (declared[row.element] ?? 0) !== 0 || (prefilled[row.element] ?? 0) !== 0)
    .map((row) => {
      const ours = declared[row.element] ?? 0;
      const theirs = prefilled[row.element] ?? 0;
      const difference = ours - theirs;
      const magnitude = BigInt(Math.abs(difference));
      const significant =
        threshold &&
        magnitude >= threshold.lei &&
        magnitude * 100n >= threshold.percent * BigInt(Math.abs(theirs));
      return {
        row: period.year === 2025 && row.row2025 ? row.row2025 : row.row,
        element: row.element,
        declared: ours,
        prefilled: theirs,
        difference,
        significant,
      };
    });
}
