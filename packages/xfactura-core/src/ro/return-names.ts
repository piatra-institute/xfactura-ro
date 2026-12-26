/*
 * The returns and declarations by their Romanian names, for everything a person reads: the
 * worklist, the calendar and the questions. Without imports, so the web can use it.
 */

/** What each D700 (the declaration of the fiscal vector's changes) declares: a year may ask for
 * several, each its own return. */
export const d700Declares = {
  'D700.micro_entry': 'intrarea în sistemul micro',
  'D700.micro_exit': 'ieșirea din sistemul micro',
  'D700.micro_exit_january': 'ieșirea din sistemul micro de la 1 ianuarie',
  'D700.vat_quarterly': 'cifra de afaceri pentru TVA trimestrial',
  'D700.vat_quarterly_turnover': 'trecerea la TVA trimestrial după scăderea cifrei de afaceri',
  'D700.vat_monthly': 'trecerea la TVA lunar',
  'D700.vat_monthly_turnover': 'trecerea la TVA lunar din cauza cifrei de afaceri',
} as const;
export type D700Kind = keyof typeof d700Declares;
export const d700Kinds = Object.keys(d700Declares) as D700Kind[];

export const returnNames: Readonly<Record<string, string>> = {
  D300: 'Decontul de TVA (D300)',
  D394: 'Declarația informativă privind livrările și achizițiile (D394)',
  D390: 'Declarația recapitulativă privind operațiunile intracomunitare (D390)',
  D398: 'Decontul special de TVA pentru regimul UE (D398)',
  D301: 'Decontul special de TVA (D301)',
  D112: 'Declarația privind contribuțiile și impozitul pe salarii (D112)',
  D100: 'Declarația privind obligațiile de plată la bugetul de stat (D100)',
  D101: 'Declarația privind impozitul pe profit (D101)',
  D204: 'Declarația anuală de venit pentru asocieri (D204)',
  D205: 'Declarația informativă privind impozitul reținut la sursă (D205)',
  D207: 'Declarația informativă privind impozitul reținut nerezidenților (D207)',
  D212: 'Declarația unică (D212)',
  D406: 'Declarația informativă SAF-T (D406)',
  D700: 'Declarația de mențiuni (D700)',
  ...Object.fromEntries(
    Object.entries(d700Declares).map(([kind, declares]) => [
      kind,
      `Declarația de mențiuni (D700): ${declares}`,
    ]),
  ),
  D710: 'Declarația rectificativă (D710)',
  S1005: 'Situațiile financiare anuale pentru microentități (S1005)',
  S1003: 'Situațiile financiare anuale pentru entități mici (S1003)',
  S1046: 'Declarația de inactivitate (S1046)',
  'SF.halfyear': 'Raportarea contabilă semestrială (30 iunie)',
  'SF.large': 'Situațiile financiare anuale pentru entități mijlocii și mari',
  'Intrastat.arrivals': 'Declarația Intrastat pentru introduceri de bunuri',
  'Intrastat.dispatches': 'Declarația Intrastat pentru expedieri de bunuri',
};

export const returnName = (kind: string) => returnNames[kind] ?? kind;
