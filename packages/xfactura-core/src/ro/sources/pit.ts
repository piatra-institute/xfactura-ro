import type { Clause, LegalSource } from './index';

/*
 * The sources of the income tax of individuals with independent income that the register's main
 * list does not hold: the dated deductions of OUG nr. 8/2026 (registered in `profit.ts`), the list
 * of art. 68 alin. (5) as it stood for the income of 2025, and Legea nr. 202/2026, whose text was
 * read on the legislative portal and whose copy is still to be registered.
 */

export const pitSources: readonly LegalSource[] = [
  {
    id: 'L202/2026',
    kind: 'act',
    title: 'Legea nr. 202/2026 privind conturile de economii și de investiții',
    issuer: 'Parlamentul României',
    publication: 'Monitorul Oficial nr. 865 din 15 octombrie 2026',
    urls: ['https://legislatie.just.ro/Public/DetaliiDocument/315218'],
    fetch: false,
    snapshots: [],
  },
];

export const pitClauses: readonly Clause[] = [
  {
    id: 'OUG8/2026:art.6.pct.27-28',
    source: 'OUG8/2026',
    locator: 'art. 6 pct. 27 și 28 (art. 68 alin. (5) lit. g^1), g^2) și s))',
    status: 'located',
    summary:
      'Introduce deducerea, în limita a 400 euro anual pe persoană fiecare, a contribuțiilor la pensii ocupaționale, a celor la produse paneuropene de pensii personale și a sumelor plătite pentru acțiuni, obligațiuni și titluri de participare ETF.',
  },
  {
    id: 'OUG8/2026:art.10(6)-(10)',
    source: 'OUG8/2026',
    locator: 'art. 10 alin. (6), (7), (9) și (10)',
    status: 'located',
    summary:
      'Deducerile noi se aplică veniturilor din 2026, pentru sumele plătite începând cu 1 martie 2026; la pensiile facultative, plățile din ianuarie și februarie 2026 intră în aceeași limită de 400 euro.',
  },
  {
    id: 'LJR/Cod-fiscal-2025:art.68(5)',
    source: 'LJR/Cod-fiscal-2025',
    locator: 'art. 68 alin. (5) lit. g), h), p) și r), în forma aplicabilă veniturilor din 2025',
    status: 'located',
    summary:
      'Limitele în euro ale anului 2025: 400 euro pentru pensii facultative, 400 euro pentru asigurări de sănătate, 4.000 euro pentru cotizații la asociații profesionale și 100 euro pentru abonamente sportive; pensiile ocupaționale, PEPP și investițiile nu sunt în listă.',
  },
  {
    id: 'L202/2026:art.19.pct.2',
    source: 'L202/2026',
    locator:
      'art. 3, art. 5 alin. (2), art. 7 alin. (1) lit. c), art. 18, art. 19 pct. 2 (art. 68 alin. (4^3) din Codul fiscal) și art. 20 (citite pe portalul legislativ)',
    status: 'pending',
    summary:
      'Contribuțiile plătite în conturile de economii și de investiții CEID sunt cheltuieli deductibile, fără un plafon anual, numai cele făcute începând cu 1 ianuarie 2027 (art. 18 și 20) și în condițiile legii: contul este de tip CEID (art. 3), contribuțiile se fac până la deschiderea drepturilor de pensie, cel târziu până la 65 de ani (art. 5 alin. (2)), iar furnizorul eliberează un document justificativ (art. 7 alin. (1) lit. c)).',
  },
];
