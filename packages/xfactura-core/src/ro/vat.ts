import { z } from 'zod';
import type { ParameterDefinition, ParameterVersion } from '../rules';
import { parseLocalDate as date } from '../time';

const percent = z.string().regex(/^(0|[1-9]\d{0,2})(\.\d{1,4})?$/);
const lei = z.string().regex(/^[1-9]\d{0,15}$/);

export const vatDefinitions: ParameterDefinition[] = [
  {
    key: 'ro.vat.rate',
    axis: 'vat_chargeability_date',
    continuity: 'attest_allowed',
    scope: ['category'],
    value: percent,
    description: 'Cota TVA aplicabilă unei categorii de taxare (EN 16931 BT-151).',
  },
  {
    key: 'ro.vat.rate.reduced',
    axis: 'vat_chargeability_date',
    continuity: 'attest_allowed',
    scope: [],
    value: percent,
    description:
      'Cota redusă de TVA. Operațiunile cărora li se aplică sunt o clasificare separată, pe linie.',
  },
  {
    key: 'ro.vat.deduction.limited',
    axis: 'vat_chargeability_date',
    continuity: 'block',
    scope: [],
    value: percent,
    description:
      'Partea deductibilă a TVA pentru vehiculele rutiere motorizate care nu sunt utilizate exclusiv în scopul activității economice.',
  },
  {
    key: 'ro.vat.cash.ceiling',
    axis: 'reporting_period_start',
    continuity: 'block',
    scope: [],
    value: lei,
    description:
      'Plafonul cifrei de afaceri pentru aplicarea sistemului TVA la încasare, în lei, pentru anul calendaristic al perioadei.',
  },
];

// Every version is `extracted`: its clauses (src/ro/sources) say where the value comes from, and
// an expert contabil reviews it before it supports posting or filing.
export const vatVersions: ParameterVersion[] = [
  // Art. 291 alin. (1) as the Code was published (MO nr. 688 din 10 septembrie 2015): lit. a) 20%
  // for 2016, lit. b) 19% from 2017, unamended until Legea nr. 141/2025 replaced the paragraph.
  {
    id: 'ro.vat.rate/S/2016-01-01',
    key: 'ro.vat.rate',
    scope: { category: 'S' },
    value: '20',
    from: date('2016-01-01'),
    to: date('2016-12-31'),
    reviewedThrough: null,
    knowledgeDate: date('2015-09-10'),
    status: 'extracted',
    clauses: ['L227/2015:art.291(1)(a)'],
  },
  {
    id: 'ro.vat.rate/S/2017-01-01',
    key: 'ro.vat.rate',
    scope: { category: 'S' },
    value: '19',
    from: date('2017-01-01'),
    to: date('2023-12-31'),
    reviewedThrough: null,
    knowledgeDate: date('2015-09-10'),
    status: 'extracted',
    clauses: ['L227/2015:art.291(1)(b)'],
  },
  {
    id: 'ro.vat.rate/S/2024-01-01',
    key: 'ro.vat.rate',
    scope: { category: 'S' },
    value: '19',
    from: date('2024-01-01'),
    to: date('2025-07-31'),
    reviewedThrough: null,
    knowledgeDate: date('2015-09-10'),
    status: 'extracted',
    clauses: ['L227/2015:art.291(1)(b)', 'ANAF/Ploiesti-modificari-tva:cote'],
  },
  {
    id: 'ro.vat.rate/S/2025-08-01',
    key: 'ro.vat.rate',
    scope: { category: 'S' },
    value: '21',
    from: date('2025-08-01'),
    to: null,
    reviewedThrough: date('2027-06-30'),
    knowledgeDate: date('2025-07-25'),
    status: 'extracted',
    clauses: [
      'ANAF/Cod-fiscal-consolidat:art.291(1)',
      'L141/2025:rates',
      'ANAF/D300-12.0.0:rd.9',
      'ANAF/Ploiesti-modificari-tva:cote',
    ],
  },
  {
    id: 'ro.vat.rate/O/2024-01-01',
    key: 'ro.vat.rate',
    scope: { category: 'O' },
    value: '0',
    from: date('2024-01-01'),
    to: null,
    reviewedThrough: date('2027-06-30'),
    knowledgeDate: null,
    status: 'extracted',
    clauses: ['ANAF/ghid-coduri-facturi-2.9:O'],
  },
  {
    id: 'ro.vat.rate.reduced/2025-08-01',
    key: 'ro.vat.rate.reduced',
    scope: {},
    value: '11',
    from: date('2025-08-01'),
    to: null,
    reviewedThrough: date('2027-06-30'),
    knowledgeDate: null,
    status: 'extracted',
    clauses: [
      'ANAF/Cod-fiscal-consolidat:art.291(2)',
      'L199/2026:art.unic',
      'L141/2025:rates',
      'ANAF/D300-12.0.0:rd.10',
      'ANAF/Ploiesti-modificari-tva:cote',
    ],
  },
  {
    id: 'ro.vat.deduction.limited/2016-01-01',
    key: 'ro.vat.deduction.limited',
    scope: {},
    value: '50',
    from: date('2016-01-01'),
    to: null,
    reviewedThrough: date('2027-06-30'),
    knowledgeDate: null,
    status: 'extracted',
    clauses: ['ANAF/Cod-fiscal-consolidat:art.298', 'EU/2026-2495:art.1-2'],
  },
  // Art. 282 alin. (3) lit. a) before OUG nr. 8/2026: 4.500.000 lei from 1 January 2021 (Legea nr.
  // 296/2020 art. I pct. 158), as the portal's consolidated form notes. The ceiling of January and
  // February 2026, and of the year 2025, against which a taxpayer's turnover of 2025 is tested.
  {
    id: 'ro.vat.cash.ceiling/2021-01-01',
    key: 'ro.vat.cash.ceiling',
    scope: {},
    value: '4500000',
    from: date('2021-01-01'),
    to: date('2026-02-28'),
    reviewedThrough: null,
    knowledgeDate: date('2020-12-21'),
    status: 'extracted',
    clauses: ['LJR/Cod-fiscal-2025:art.282(3)(a)'],
  },
  {
    id: 'ro.vat.cash.ceiling/2026-03-01',
    key: 'ro.vat.cash.ceiling',
    scope: {},
    value: '5000000',
    from: date('2026-03-01'),
    to: date('2026-12-31'),
    reviewedThrough: null,
    knowledgeDate: null,
    status: 'extracted',
    clauses: ['ANAF/Cod-fiscal-consolidat:art.282(3)'],
  },
  {
    id: 'ro.vat.cash.ceiling/2027-01-01',
    key: 'ro.vat.cash.ceiling',
    scope: {},
    value: '5500000',
    from: date('2027-01-01'),
    to: null,
    reviewedThrough: date('2027-12-31'),
    knowledgeDate: null,
    status: 'extracted',
    clauses: ['ANAF/Cod-fiscal-consolidat:art.282(3)'],
  },
];
