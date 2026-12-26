import type { Anchor } from './types';

/** Where the individuals' income tax clauses start and end in their snapshots (see
 * `clauseAnchors`). */
export const pitAnchors: Readonly<Record<string, readonly Anchor[]>> = {
  'OUG8/2026:art.6.pct.27-28': [
    {
      from: 'g^1) contribuțiile la fonduri de pensii ocupaționale potrivit Legii nr. 1/2020',
      to: 'în limita echivalentului în lei a 400 euro anual pentru fiecare persoană',
    },
    {
      from: 's) sumele plătite în scopul personal al contribuabilului, pentru dobândirea de acțiuni, obligațiuni',
      to: 'fără a include costurile aferente tranzacției.',
    },
  ],
  'OUG8/2026:art.10(6)-(10)': [
    {
      from: '(6) Prevederile art. 6 pct. 26 și 27 se aplică începând cu veniturile aferente anului 2026.',
      to: 'începând cu data de 1 martie 2026.',
    },
    {
      from: '(9) În anul 2026, la verificarea încadrării în limita echivalentului în lei a 400 euro anual',
      to: 'în cazul pensiilor facultative.',
    },
  ],
  'LJR/Cod-fiscal-2025:art.68(5)': [
    {
      from: 'r) contravaloarea abonamentelor, plătite în scopul personal al contribuabilului',
      to: 'în limita echivalentului în lei a 100 euro anual pentru fiecare persoană',
    },
  ],
};
