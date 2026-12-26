import { z } from 'zod';
import type { ParameterDefinition, ParameterVersion } from '../rules';
import { parseLocalDate as date } from '../time';

const code = (clause: string) => `ANAF/Cod-fiscal-consolidat:${clause}`;

export const dividendDefinitions: ParameterDefinition[] = [
  {
    key: 'ro.dividend.tax_rate',
    axis: 'distribution_decision_date',
    continuity: 'block',
    scope: ['beneficiary'],
    value: z.string().regex(/^(0|[1-9]\d{0,2})(\.\d{1,4})?$/),
    description:
      'Cota impozitului pe dividende reținut la plată, după beneficiar: persoană fizică sau persoană juridică română, ori nerezident (cota din Codul fiscal, înaintea celei dintr-o convenție).',
  },
  {
    key: 'ro.company.net_assets_share',
    axis: 'accounting_transaction_date',
    continuity: 'block',
    scope: [],
    value: z.string().regex(/^[1-9]\d?$/),
    description:
      'Procentul din capitalul social subscris sub care activul net oprește repartizarea dividendelor și restituirea împrumuturilor primite de la asociați.',
  },
];

// Read in ANAF's consolidated Fiscal Code: the 16% rates apply to dividends distributed from
// 2026-01-01 (Legea nr. 141/2025, art. VII); earlier distributions are a gap.
const rateVersions: ParameterVersion[] = (
  [
    ['individual', [code('art.97(7)')]],
    ['company', [code('art.43(2)')]],
    // A non-resident's dividends (art. 224 alin. (4) lit. b)): the domestic rate, before a
    // treaty's lower one (art. 230 alin. (1)).
    ['nonresident', [code('art.223(1)'), code('art.224(4)(b)'), code('art.224(5)')]],
  ] as const
).map(([beneficiary, clauses]) => ({
  id: `ro.dividend.tax_rate/${beneficiary}/2026-01-01`,
  key: 'ro.dividend.tax_rate',
  scope: { beneficiary },
  value: '16',
  from: date('2026-01-01'),
  to: null,
  reviewedThrough: date('2027-06-30'),
  knowledgeDate: null,
  status: 'extracted',
  clauses: [...clauses],
}));

// Legea nr. 239/2025 art. XXIV completed Legea nr. 31/1990; the act names no date of its own for
// that article, so it applies from the act's entry into force, three days after its publication:
// 18 December 2025, the date ANAF gives too (the guide of ANAF Brașov of 21 July 2026, ANAF's press
// release 461 of 13 May 2026). OUG nr. 52/2026 amends other articles of Legea nr. 239/2025 (XII,
// XIII); OUG nr. 54/2026 and Legea nr. 199/2026 do not touch it nor Legea nr. 31/1990.
export const dividendVersions: ParameterVersion[] = [
  ...rateVersions,
  {
    id: 'ro.company.net_assets_share/2025-12-18',
    key: 'ro.company.net_assets_share',
    scope: {},
    value: '50',
    from: date('2025-12-18'),
    to: null,
    reviewedThrough: date('2027-06-30'),
    knowledgeDate: null,
    status: 'extracted',
    clauses: ['L239/2025:art.XXIV.pct.1', 'L239/2025:art.XXIV.pct.2'],
  },
];
