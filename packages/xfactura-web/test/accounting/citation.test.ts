import { describe, expect, test } from 'bun:test';
import { clauseInWords, clausesInWords } from '../../components/accounting/citation';

describe('a clause in words', () => {
  test('names the act and the place in it', () => {
    for (const [clause, words] of [
      ['ANAF/Cod-fiscal-consolidat:art.122(3)', 'Codul fiscal, art. 122 alin. (3)'],
      ['ANAF/Cod-fiscal-consolidat:art.147(4)-(10)', 'Codul fiscal, art. 147 alin. (4)–(10)'],
      ['ANAF/Cod-fiscal-consolidat:art.84^1(3)-(6)', 'Codul fiscal, art. 84^1 alin. (3)–(6)'],
      ['L207/2015:art.75', 'Codul de procedură fiscală, art. 75'],
      [
        'L82/1991:art.28(7),29(1)',
        'Legea contabilității nr. 82/1991, art. 28 alin. (7), art. 29 alin. (1)',
      ],
      ['OPANAF1783/2021:anexa4.pct.1-4', 'OPANAF nr. 1783/2021, anexa nr. 4 pct. 1–4'],
      ['OMFP1802/2014:pct.12-13', 'OMFP nr. 1802/2014, pct. 12–13'],
      ['OPANAF3769/2015-A:art.8', 'OPANAF nr. 3769/2015, art. 8'],
      ['OUG153/2020:art.I(13)(b),art.VI', 'OUG nr. 153/2020, art. I alin. (13) lit. b), art. VI'],
      [
        'ANAF/Cod-fiscal-consolidat:norme.art.298.pct.68',
        'Codul fiscal, normele metodologice, art. 298 pct. 68',
      ],
    ] as const)
      expect(clauseInWords(clause)).toBe(words);
  });

  test('is left to the technical details when its id is not a place in an act', () => {
    expect(clauseInWords('INS/Intrastat:norme.obligati')).toBeNull();
    expect(clauseInWords('OPANAF2736/2025:instr.I.1')).toBeNull();
    expect(clauseInWords('Clauza sintetică')).toBeNull();
    expect(clausesInWords(['L207/2015:art.75', 'necunoscut', 'L207/2015:art.75'])).toEqual([
      'Codul de procedură fiscală, art. 75',
    ]);
  });
});
