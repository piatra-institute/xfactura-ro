/**
 * The place in an act a rule rests on, as a person cites it. The engine names a clause by the
 * act's register id and a locator (`ANAF/Cod-fiscal-consolidat:art.122(3)`); a page shows
 * `Codul fiscal, art. 122 alin. (3)` and keeps the id under „Detalii tehnice”.
 */

/** Acts known by their name rather than by their number. */
const names: Record<string, string> = {
  'ANAF/Cod-fiscal-consolidat': 'Codul fiscal',
  'LJR/Cod-fiscal-2025': 'Codul fiscal',
  'L227/2015': 'Codul fiscal',
  'L207/2015': 'Codul de procedură fiscală',
  'L82/1991': 'Legea contabilității nr. 82/1991',
};
const kinds: Record<string, string> = {
  L: 'Legea',
  OG: 'OG',
  OUG: 'OUG',
  HG: 'HG',
  OMF: 'OMF',
  OMFP: 'OMFP',
  OPANAF: 'OPANAF',
};

function act(id: string) {
  if (names[id]) return names[id];
  // `-A` marks the consolidated copy of an act, which is cited by the act's own number.
  const match = /^([A-Z]+)(\d+)\/(\d{4})(?:-[A-Z])?$/.exec(id);
  const kind = match ? kinds[match[1]!] : undefined;
  return kind ? `${kind} nr. ${match![2]}/${match![3]}` : null;
}

/** `(3)` is a paragraph, `(a)` a letter: `(1)(b)` → ` alin. (1) lit. b)`. */
const paragraphs = (text: string) =>
  text
    .replace(/\)-\(/g, ')–(')
    .replace(/((?:\(\d+(?:\^\d+)?\)–?)+)/g, ' alin. $1')
    .replace(/\(([a-z])\)/g, ' lit. $1)');

function place(locator: string) {
  const parts = locator.split(',').map((part) =>
    paragraphs(
      part
        .replace(/^norme\.?/, 'normele metodologice, ')
        // A second article of the same act leaves out the word: `art.28(7),29(1)`.
        .replace(/^(?=\d+(?:\^\d+)?\()/, 'art. ')
        .replace(/^anexa\s?(\w+)/, 'anexa nr. $1')
        .replace(/^art\.(?=\S)/, 'art. ')
        .replace(/, art\.(?=\S)/, ', art. ')
        .replace(/\.pct\.(?=\S)/, ' pct. ')
        .replace(/^pct\.(?=\S)/, 'pct. ')
        .replace(/(\d)-(?=\d)/g, '$1–'),
    ),
  );
  const text = parts.join(', ');
  // A locator of another form (a structure's field, an instruction) is not a place in words.
  return /^(normele metodologice, )?(art|pct|anexa)\b/.test(text) ? text : null;
}

/** The clause in words, or null where its id is not an article, a point or an annex of an act. */
export function clauseInWords(clause: string) {
  const [, id, locator] = /^([^:]+):(.+)$/.exec(clause) ?? [];
  if (!id || !locator) return null;
  const name = act(id);
  const where = place(locator);
  return name && where ? `${name}, ${where}` : null;
}

/** The clauses in words, each once, in the engine's order. */
export const clausesInWords = (clauses: readonly string[]) => [
  ...new Set(clauses.flatMap((clause) => clauseInWords(clause) ?? [])),
];
