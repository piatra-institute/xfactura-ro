// Compares excerpts of every clause of a legal source cited by parameter versions or review
// specs between two snapshots (by file path or SHA-256 / 12-hex prefix in .sources/).
//   bun scripts/sources/diff.ts [--root <dir>] [--strict] <source id> <old sha256 or file> <new sha256 or file>
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { roRegister } from '../../packages/xfactura-core/src/ro/register';
import {
  clauseAnchors,
  reviewSpecs,
  type Anchor,
  type ReviewSpec,
} from '../../packages/xfactura-core/src/ro/reviews';
import {
  clause as registeredClause,
  legalSources,
  type Clause,
  type LegalSource,
} from '../../packages/xfactura-core/src/ro/sources';
import type { ParameterRegister } from '../../packages/xfactura-core/src/rules';
import { excerptOf, sha256, snapshotText, sourcesDirectory } from '../review/snapshots';

/** `unavailable`: the anchors fail in both snapshots, so nothing is compared; counted, exit 0. */
export type ClauseDiffStatus = 'unchanged' | 'changed' | 'missing' | 'unanchored' | 'unavailable';

export interface ClauseDiffResult {
  clause: string;
  keys: string[];
  status: ClauseDiffStatus;
  diff?: string;
  reason?: string;
}

export interface SourceDiffResult {
  sourceId: string;
  oldSnapshot: { path: string; sha256: string };
  newSnapshot: { path: string; sha256: string };
  clauses: ClauseDiffResult[];
  exitCode: 0 | 1;
}

export interface DiffSourceOptions {
  sourceId: string;
  oldRef: string;
  newRef: string;
  root?: string;
  strict?: boolean;
  sources?: readonly LegalSource[];
  register?: ParameterRegister;
  specs?: readonly ReviewSpec[];
  anchors?: Readonly<Record<string, readonly Anchor[]>>;
  clauseOf?: (id: string) => Clause | undefined;
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const collapseWhitespace = (text: string) => text.replace(/\s+/g, ' ').trim();

function sourceDirectory(root: string, sourceId: string) {
  return path.join(root, sourceId.replace(/[^\w.-]+/g, '_'));
}

function mediaTypeFromFilename(filePath: string): string | undefined {
  const base = path.basename(filePath).replace(/\.[0-9a-f]{12,64}$/i, '');
  const ext = path.extname(base).toLowerCase();
  switch (ext) {
    case '.html':
    case '.htm':
      return 'text/html';
    case '.pdf':
      return 'application/pdf';
    case '.xml':
      return 'application/xml';
    case '.xlsx':
      return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    case '.txt':
      return 'text/plain';
    default:
      return undefined;
  }
}

interface ResolvedSnapshot {
  path: string;
  sha256: string;
  mediaType: string;
  inRoot: boolean;
}

function resolveSnapshotRef(source: LegalSource, ref: string, root: string): ResolvedSnapshot {
  const resolveMediaType = (filePath: string, hash: string) =>
    source.snapshots.find((snapshot) => snapshot.sha256 === hash)?.mediaType ??
    mediaTypeFromFilename(filePath) ??
    source.snapshots[0]?.mediaType ??
    'text/html';

  if (existsSync(ref) && statSync(ref).isFile()) {
    const resolved = path.resolve(ref);
    const hash = sha256(readFileSync(resolved));
    const allowedDirs = [sourceDirectory(root, source.id), path.join(root, 'inbox')];
    const inRoot = allowedDirs.some((dir) => path.dirname(resolved) === path.resolve(dir));
    return {
      path: resolved,
      sha256: hash,
      mediaType: resolveMediaType(resolved, hash),
      inRoot,
    };
  }

  const normalized = ref.trim().toLowerCase();
  if (!/^[0-9a-f]{7,64}$/.test(normalized)) {
    throw new Error(`Snapshot not found as file or SHA-256 hex: ${ref}`);
  }

  const folders = [sourceDirectory(root, source.id), path.join(root, 'inbox')];
  const matches: Array<{ file: string; hash: string }> = [];
  for (const folder of folders) {
    if (!existsSync(folder)) continue;
    for (const name of readdirSync(folder).sort()) {
      const file = path.join(folder, name);
      if (!statSync(file).isFile()) continue;
      const hash = sha256(readFileSync(file));
      if (normalized.length === 64 ? hash === normalized : hash.startsWith(normalized)) {
        matches.push({ file, hash });
      }
    }
  }

  const uniqueHashes = [...new Set(matches.map((item) => item.hash))];
  if (!uniqueHashes.length) {
    throw new Error(`Snapshot not found for ${source.id} matching ${ref} in ${root}`);
  }
  if (uniqueHashes.length > 1) {
    throw new Error(`Ambiguous snapshot prefix for ${source.id}: ${ref}`);
  }
  const chosen = matches[0]!;
  return {
    path: chosen.file,
    sha256: chosen.hash,
    mediaType: resolveMediaType(chosen.file, chosen.hash),
    inRoot: true,
  };
}

/** Word-level diff of two whitespace-collapsed excerpts. */
export function diffWords(oldText: string, newText: string): string {
  const a = collapseWhitespace(oldText).split(' ').filter(Boolean);
  const b = collapseWhitespace(newText).split(' ').filter(Boolean);

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;

  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);

  type Op = { kind: 'eq' | 'del' | 'add'; words: string[] };
  const ops: Op[] = [];
  const pushOp = (kind: Op['kind'], word: string) => {
    const last = ops.at(-1);
    if (last && last.kind === kind) last.words.push(word);
    else ops.push({ kind, words: [word] });
  };

  for (let i = 0; i < prefix; i++) pushOp('eq', a[i]!);

  if (midA.length * midB.length > 4_000_000) {
    if (midA.length) ops.push({ kind: 'del', words: midA });
    if (midB.length) ops.push({ kind: 'add', words: midB });
  } else {
    const rows = midA.length + 1;
    const cols = midB.length + 1;
    const dp = new Uint32Array(rows * cols);
    for (let i = midA.length - 1; i >= 0; i--) {
      for (let j = midB.length - 1; j >= 0; j--) {
        dp[i * cols + j] =
          midA[i] === midB[j]
            ? dp[(i + 1) * cols + (j + 1)]! + 1
            : Math.max(dp[(i + 1) * cols + j]!, dp[i * cols + (j + 1)]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < midA.length && j < midB.length) {
      if (midA[i] === midB[j]) {
        pushOp('eq', midA[i]!);
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + (j + 1)]!) {
        pushOp('del', midA[i]!);
        i += 1;
      } else {
        pushOp('add', midB[j]!);
        j += 1;
      }
    }
    while (i < midA.length) {
      pushOp('del', midA[i]!);
      i += 1;
    }
    while (j < midB.length) {
      pushOp('add', midB[j]!);
      j += 1;
    }
  }

  for (let i = a.length - suffix; i < a.length; i++) pushOp('eq', a[i]!);

  const contextWords = 6;
  const segments: string[] = [];
  for (let idx = 0; idx < ops.length; idx++) {
    const op = ops[idx]!;
    if (op.kind === 'del') {
      segments.push(`[-${op.words.join(' ')}-]`);
    } else if (op.kind === 'add') {
      segments.push(`{+${op.words.join(' ')}+}`);
    } else {
      const hasBefore = idx > 0;
      const hasAfter = idx < ops.length - 1;
      if (!hasBefore && !hasAfter) {
        segments.push(op.words.join(' '));
      } else if (!hasBefore) {
        const shown =
          op.words.length > contextWords ? ['...', ...op.words.slice(-contextWords)] : op.words;
        segments.push(shown.join(' '));
      } else if (!hasAfter) {
        const shown =
          op.words.length > contextWords ? [...op.words.slice(0, contextWords), '...'] : op.words;
        segments.push(shown.join(' '));
      } else if (op.words.length > contextWords * 2) {
        segments.push(
          [...op.words.slice(0, contextWords), '...', ...op.words.slice(-contextWords)].join(' '),
        );
      } else {
        segments.push(op.words.join(' '));
      }
    }
  }
  return segments.join(' ');
}

function citedClausesForSource(
  sourceId: string,
  register: ParameterRegister,
  specs: readonly ReviewSpec[],
  clauseOf: (id: string) => Clause | undefined,
): Array<{ clause: Clause; keys: string[] }> {
  const byClause = new Map<string, { clause: Clause; keys: Set<string> }>();
  const record = (clauseId: string, key: string) => {
    const info = clauseOf(clauseId);
    if (!info || info.source !== sourceId) return;
    let entry = byClause.get(clauseId);
    if (!entry) {
      entry = { clause: info, keys: new Set() };
      byClause.set(clauseId, entry);
    }
    entry.keys.add(key);
  };

  for (const version of register.versions) {
    if (version.withdrawn) continue;
    for (const clauseId of version.clauses) record(clauseId, version.key);
  }
  for (const spec of specs) {
    for (const clauseId of spec.context) record(clauseId, spec.key);
  }

  return [...byClause.entries()]
    .sort(([a], [b]) => compare(a, b))
    .map(([, entry]) => ({
      clause: entry.clause,
      keys: [...entry.keys].sort(compare),
    }));
}

/**
 * The kinds of numbered unit a label opens. A heading (`CAPITOLUL`, `TITLUL`, `SECȚIUNEA`, and in
 * the chart of accounts `CLASA` and `GRUPA`) holds articles or accounts; an article holds paragraphs (`(2)`, `Alin. 2`); a paragraph holds lettered points
 * (`a)`). A numbered point (`2.`, `2)`, `Pct. 2`) can hold paragraphs (the norms' `pct. 70 (1)`) or
 * sit inside one (`art. 25 alin. (3) lit. b)`'s list), so only another numbered point, an article
 * or a heading ends it. An account's heading (`Contul 4423`) and a form's row (`Rândul 24`) are
 * their own structures, ended by the next of the same kind, an article or a heading.
 */
export type UnitKind = 'heading' | 'article' | 'account' | 'row' | 'paragraph' | 'letter' | 'point';
const endedBy: Record<UnitKind, readonly UnitKind[]> = {
  heading: ['heading'],
  article: ['heading', 'article'],
  account: ['heading', 'article', 'account'],
  row: ['heading', 'article', 'row'],
  paragraph: ['heading', 'article', 'account', 'row', 'paragraph'],
  letter: ['heading', 'article', 'account', 'row', 'paragraph', 'letter'],
  point: ['heading', 'article', 'account', 'row', 'point'],
};
const rank: Record<UnitKind, number> = {
  heading: 5,
  article: 4,
  account: 4,
  row: 4,
  paragraph: 3,
  letter: 2,
  point: 2,
};

/** An Arabic number read whole: `7^1` and `5.1` are never read as `7` and `5`. */
const number = String.raw`\d+(?:[.^]\d+)*(?![.^]?\d)`;
/** A Roman number with its suffix: `IV^1`, `III1` where a `<sup>` was flattened, `Va`. */
const roman = String.raw`[IVXLC]+(?:\^?\d+|[a-z](?!\p{L}))?`;
/** A heading's label is not followed by a lowercase word: `Articolul 14a din Directiva …` and
 * `Rândul 25 nu se completează …` are sentences. A capital may follow at once, where an HTML page
 * joins the label to its title (`Articolul 85Reguli …`, `Titlul VIIICapitolul I`). */
const notSentence = String.raw`(?![\p{Ll}\d])(?![ \t]+\p{Ll})`;
/** The same test on the whole number after a heading's or an article's word, before the shape
 * reads it. A Roman number cannot be read whole, as a joined title may start with one of its
 * letters, and read short it passes `notSentence` when a capital follows: `Articolul III din` would
 * be `Articolul II`, `Capitolul II din lege` would be `Capitolul I`, and `Capitolul V din lege` the
 * bare heading `Capitolul`. */
const sentenceAfterNumber = (lead: string) =>
  String.raw`(?!${lead}(?:${roman}(?:\.\d+)*|${number}[a-z]?)[ \t]+\p{Ll})`;
/** An account's name in quotes, wrapped onto two more lines at most, with its footnote mark. */
const accountName = String.raw`["«„][^"»”\n]*(?:\n[^"»”\n]*){0,2}["»”](?:\*\d+\))?`;
const unitShapes: Record<UnitKind, string> = {
  heading: String.raw`(?:CAPITOLUL|Capitolul|TITLUL|Titlul|SEC[ȚŢ]IUNEA|Sec[țţ]iunea|CLASA|Clasa|GRUPA|Grupa)${sentenceAfterNumber('[ \t]+')}(?:[ \t]+(?:${roman}|\d+)(?:\.\d+)*|[ \t]+a[ \t]+\d+-a)?${notSentence}`,
  // `Art. 2`, `ARTICOLUL 2`, `Articolul 5a`, `Art. 7^1` (the suffix stays in the label), and an
  // amending act's `Articolul III`.
  article: String.raw`(?:[Aa]rt(?:icolul)?|ART(?:ICOLUL)?)\.?\s+${sentenceAfterNumber('')}(?:${number}[a-z]?|${roman})${notSentence}`,
  // `Contul 4423` alone on its line, with its quoted name or a plain name from a capital, and
  // the next line not continuing a sentence: `Contul 4423 "…" este un cont de pasiv.` and
  // `Contul 704 are …` are sentences.
  account: String.raw`Contul[ \t]+\d{3,4}(?!\d)(?=(?:[ \t]*${accountName})?[ \t]*(?:\n(?![ \t]*\p{Ll})|$)|[ \t]+\p{Lu})`,
  // `Rândul 24 - …`, `Rândul 5a`, `Rând 3:`, and a form's own `Rd.9 col.1`.
  row: String.raw`(?:Rând(?:ul)?[ \t]+|Rd\.[ \t]*)${number}[a-z]?(?:[ \t]+col\.[ \t]*\d+)?${notSentence}`,
  paragraph: String.raw`\(${number}\)|(?:[Aa]lin(?:eatul)?|ALIN(?:EATUL)?)\.?\s+${number}`,
  // `a)`, `c^1)`, and `c1)` where a `<sup>` was flattened.
  letter: String.raw`[a-zA-Z](?:\^?\d+)?\)(?=\s)`,
  point: String.raw`${number}[.)](?=\s)|(?:[Pp]ct|PCT|[Pp]unctul|PUNCTUL)\.?\s+${number}`,
};
const unitKinds = Object.keys(unitShapes) as UnitKind[];
/** A label at the start of a line of the tidied text, by kind. Global, for `lastIndex`. */
const unitLabel = new RegExp(
  String.raw`\n[ \t]*(?:` +
    unitKinds.map((kind) => `(?<${kind}>${unitShapes[kind]})`).join('|') +
    ')',
  'gu',
);
/** The label that opens an anchor's text, which joins lines with spaces: an account's or a row's
 * heading without the shape of its line. */
const leadingShapes: Record<UnitKind, string> = {
  ...unitShapes,
  account: String.raw`Contul[ \t]+\d{3,4}(?!\d)`,
  row: String.raw`(?:Rând(?:ul)?[ \t]+|Rd\.[ \t]*)${number}[a-z]?(?![\p{L}\d])`,
};
const leadingLabel = new RegExp(
  '^(?:' + unitKinds.map((kind) => `(?<${kind}>${leadingShapes[kind]})`).join('|') + ')',
  'u',
);

const marker = /^(?:\+|#[A-Z]+\d*)$/;
const trailingLink = /(?<=[.:;!?)"”»])\s*Norme metodologice\s*$/;
/** A heading or article label in capitals, which no sentence wraps onto a line. */
const capitalHeading = /^(?:CAPITOLUL|TITLUL|SEC[ȚŢ]IUNEA|CLASA|GRUPA|ART\.|ARTICOLUL)/;
const abbreviation = /(?:^|[\s(\-–/])(?:art|alin|lit|pct|nr|al|rd|cf|ct|poz)\.$/i;
/** A reference closed at the end of a line: `alin. (1)`, `lit. a)`, `art. 2 alin. (1)-(3)`. */
const closedReference =
  /(?:^|[\s(\-–/])(art|alin|al|lit|pct)\.\s*(?:[\w^]+\s+)?\(?[\w^]+\)(?:\s*[-–,]\s*\(?[\w^]+\))*$/i;
const referenceKind: Record<string, UnitKind> = {
  art: 'article',
  alin: 'paragraph',
  al: 'paragraph',
  lit: 'letter',
  pct: 'point',
};

/**
 * Whether a label opens a unit, from the line before it: that line ends a sentence (`.`, `:`, `;`,
 * `!`, `?`) and not with an abbreviation (`art.`, `alin.`, `lit.`, `pct.`, `nr.`, `al.`, `rd.`,
 * `cf.`, `ct.`, `poz.`, also after `-` or `/`), so a reference that `pdftotext` wraps onto the
 * start of a line (`art. 314 alin.⏎(12)`) is not a unit. A closing quote ends a sentence after one
 * of those marks (an amending act's `… asociat."⏎7.`), else before an article, heading, account or
 * row only (`Secțiunea "…"⏎Rândul 20`, not `"TVA colectată"⏎(4427)`);
 * a closing parenthesis ends one unless it closes a reference and the label is of the same kind
 * or lower (`alin. (1)⏎pct. 39`), so an amendment note `(la 01-01-2024, … )` ends one. A point
 * `1)` counts only after `:` or `;`: elsewhere it is a footnote at a page break. A line that is
 * only a marker opens the next unit: `+` in legislatie.just.ro pages, `#M11` or `#B` in
 * consolidated texts. A heading or article in capitals (`CAPITOLUL X`, `ART. 297`) opens one after
 * any line but an abbreviation. The link `Norme metodologice` that ANAF's consolidated code puts
 * after a unit's last sentence, on its line or the next, is not part of the sentence.
 */
function opensUnit(previous: string, kind: UnitKind, label: string) {
  if (marker.test(previous) || capitalHeading.test(label)) return !abbreviation.test(previous);
  if (/^\d+\)$/.test(label)) return /[:;]$/.test(previous);
  if (/[.:;!?]$/.test(previous)) return !abbreviation.test(previous);
  if (/[.:;!?]["”»]$/.test(previous)) return true;
  if (/["”»]$/.test(previous)) return rank[kind] > rank.paragraph;
  if (previous.endsWith(')')) {
    const reference = closedReference.exec(previous);
    return !reference || rank[kind] > rank[referenceKind[reference[1]!.toLowerCase()]!];
  }
  return false;
}

type Unit = { index: number; label: string; kind: UnitKind; previous: string };
/** The labels that open a unit after `from`, in order. */
function* unitsAfter(text: string, from: number): Generator<Unit> {
  unitLabel.lastIndex = from;
  for (let match = unitLabel.exec(text); match; match = unitLabel.exec(text)) {
    const kind = unitKinds.find((name) => match!.groups![name] !== undefined)!;
    const label = match.groups![kind]!.replace(/\s+/g, ' ');
    const before = text
      .slice(Math.max(0, match.index - 2000), match.index)
      .replace(trailingLink, '');
    const previous = before.slice(before.lastIndexOf('\n') + 1).trim();
    if (opensUnit(previous, kind, label)) yield { index: match.index, label, kind, previous };
    unitLabel.lastIndex = match.index + 1;
  }
}

/** The units a clause's id names, deepest last: `art.25(3)(b)` names an article, a paragraph and a
 * lettered point; `norme.art.300.pct.70` an article and a numbered point. */
function citedKinds(clauseId: string): UnitKind[] {
  const locator = clauseId.slice(clauseId.lastIndexOf(':') + 1);
  const kinds: UnitKind[] = [];
  for (const match of locator.matchAll(
    /\bart\.|\bpct\.|\brd\.|\bcont(?:uri)?\.|\((?:\d[\w^]*)\)|\((?:[a-z][\w^]*)\)/g,
  )) {
    const token = match[0];
    kinds.push(
      token.startsWith('art')
        ? 'article'
        : token.startsWith('pct')
          ? 'point'
          : token.startsWith('rd')
            ? 'row'
            : token.startsWith('cont')
              ? 'account'
              : /^\(\d/.test(token)
                ? 'paragraph'
                : 'letter',
    );
  }
  return kinds;
}

/**
 * The kind of unit an anchored piece is cited at, and the kinds of label that end it: the deepest
 * unit the clause's id names (`art.25(3)(d)`'s lettered point, even for a piece that starts at
 * `(3)`), else the label the piece opens with (`Secțiunea II.7`, `Contul 4423`); without either,
 * none, and any label ends the piece. Besides the kinds that end its kind (`endedBy`), a unit the
 * id names above it ends it: the paragraph of `pct.593(4)` ends at the next point.
 */
function pieceKind(
  from: string,
  clauseId?: string,
): { kind: UnitKind; ends: ReadonlySet<UnitKind> } | undefined {
  const cited = clauseId === undefined ? [] : citedKinds(clauseId);
  const leading = leadingLabel.exec(from);
  const kind = cited.at(-1) ?? unitKinds.find((name) => leading?.groups![name] !== undefined);
  if (kind === undefined) return undefined;
  const above = cited.slice(0, cited.indexOf(kind));
  return { kind, ends: new Set([...endedBy[kind], ...above]) };
}

/** A list item's place in its list: `3.` and `(3)` are 3, `c)` is 3, `c^1)` and `(3^1)` just after.
 * An item continues a list when it comes after the last one seen and at most two places on, so
 * one item whose label is not seen (no sentence end before it) does not end the list. */
function listOrder(label: string) {
  const match = /^\(?(?:[A-Za-z]+\.?\s*)?(\d+|[a-zA-Z])(?:[.^]?(\d+))?/.exec(label);
  if (!match) return 0;
  const head = /\d/.test(match[1]!) ? Number(match[1]) : match[1]!.toLowerCase().charCodeAt(0) - 96;
  return head + Number(match[2] ?? 0) / 1000;
}
type List = { kind: UnitKind; at: number };
/** The kinds whose labels make lists: the others (`Contul 451` after `… fac parte:`) are not items. */
const listKinds: readonly UnitKind[] = ['paragraph', 'letter', 'point'];
/** The open list, innermost last, that the unit continues: the lists inside it are closed. */
function continuedList(lists: List[], unit: Unit) {
  const order = listOrder(unit.label);
  const depth = lists.findLastIndex(
    (list) => list.kind === unit.kind && order > list.at && order < Math.floor(list.at) + 3,
  );
  if (depth < 0) return false;
  lists.length = depth + 1;
  lists[depth]!.at = order;
  return true;
}

/**
 * Extend each anchored piece to the end of the unit it is cited at, even across HTML block
 * boundaries: to the next label of a kind that ends it (`endedBy`), so its own lists and lower
 * units stay inside. A piece whose unit is unknown ends at the next label of any kind. No piece
 * ends on a line that ends in `:`: the label after it is passed (`pastColon` counts these), and
 * when it opens a list (`1.`, `a)`, `(1)`), so are the items that continue that list (`b)`, `c)`,
 * …, see `continuedList`) and the lists their own colons open; the piece ends at the next label
 * of a kind that ends it after that.
 *
 * Each piece names the label that ends it (`next`, empty at the end of the text): a unit inserted
 * right after the clause changes that label even when the clause's own words do not change. With
 * no later label, keep the remainder: extra context is safer than a missed change.
 */
export function clauseExtent(text: string, anchors: readonly Anchor[], clauseId?: string) {
  const checked = excerptOf(text, anchors);
  if ('unavailable' in checked) return checked;
  const flat = text.replaceAll('\n', ' ');
  const labels: string[] = [];
  let pastColon = 0;
  const pieces = anchors.map((anchor) => {
    const start = flat.indexOf(anchor.from);
    const end = flat.indexOf(anchor.to, start) + anchor.to.length;
    const cited = pieceKind(anchor.from, clauseId);
    const lists: List[] = [];
    let next: Unit | undefined;
    for (const unit of unitsAfter(text, end)) {
      if (cited && !cited.ends.has(unit.kind)) continue;
      if (continuedList(lists, unit)) continue;
      if (unit.previous.endsWith(':')) {
        if (listKinds.includes(unit.kind))
          lists.push({ kind: unit.kind, at: listOrder(unit.label) });
        pastColon++;
        continue;
      }
      next = unit;
      break;
    }
    labels.push(next ? next.label : '');
    return text.slice(start, next ? next.index : text.length).trim();
  });
  return { text: pieces.join('\n[…]\n'), next: labels, ...(pastColon ? { pastColon } : {}) };
}

type Excerpt = { ok: true; text: string; next: string[] } | { ok: false; reason: string };
function extractExcerptsForSnapshot(
  snapshot: ResolvedSnapshot,
  clauses: readonly { clause: Clause; keys: string[] }[],
  anchors: Readonly<Record<string, readonly Anchor[]>>,
): Map<string, Excerpt> {
  const result = new Map<string, Excerpt>();
  if (!clauses.length) return result;

  const text = snapshotText(snapshot.path, snapshot.mediaType);
  if (typeof text !== 'string') {
    for (const { clause } of clauses) {
      result.set(clause.id, { ok: false, reason: text.unavailable });
    }
    return result;
  }
  for (const { clause } of clauses) {
    const list = anchors[clause.id];
    if (!list) {
      result.set(clause.id, { ok: false, reason: 'no anchor recorded for this clause' });
      continue;
    }
    const extracted = clauseExtent(text, list, clause.id);
    if ('text' in extracted)
      result.set(clause.id, { ok: true, text: extracted.text, next: extracted.next });
    else result.set(clause.id, { ok: false, reason: extracted.unavailable });
  }
  return result;
}

export function diffSource(options: DiffSourceOptions): SourceDiffResult {
  const root = options.root ?? sourcesDirectory;
  const sources = options.sources ?? legalSources;
  const register = options.register ?? roRegister();
  const specs = options.specs ?? reviewSpecs;
  const anchors = options.anchors ?? clauseAnchors;
  const clauseOf = options.clauseOf ?? registeredClause;

  const source = sources.find((item) => item.id === options.sourceId);
  if (!source) throw new Error(`Unknown source: ${options.sourceId}`);

  const oldSnap = resolveSnapshotRef(source, options.oldRef, root);
  const newSnap = resolveSnapshotRef(source, options.newRef, root);
  const cited = citedClausesForSource(source.id, register, specs, clauseOf);

  const oldExcerpts = extractExcerptsForSnapshot(oldSnap, cited, anchors);
  const newExcerpts = extractExcerptsForSnapshot(newSnap, cited, anchors);

  const clauses: ClauseDiffResult[] = cited.map(({ clause, keys }) => {
    if (!anchors[clause.id]?.length) {
      return {
        clause: clause.id,
        keys,
        status: 'unanchored',
        reason: 'no anchor recorded for this clause',
      };
    }
    const prev = oldExcerpts.get(clause.id)!;
    const next = newExcerpts.get(clause.id)!;
    // Anchors that fail in the old snapshot as well say nothing about the new one: the clause
    // cannot be compared here (an archive, a scan, an anchor to fix), which is not a change.
    if (!next.ok && !prev.ok)
      return {
        clause: clause.id,
        keys,
        status: 'unavailable',
        reason: `old: ${prev.reason}; new: ${next.reason}`,
      };
    if (!next.ok) return { clause: clause.id, keys, status: 'missing', reason: next.reason };
    if (!prev.ok) {
      return {
        clause: clause.id,
        keys,
        status: 'missing',
        reason: `old: ${prev.reason}`,
      };
    }
    if (collapseWhitespace(prev.text) === collapseWhitespace(next.text)) {
      const before = prev.next.join(' | '),
        after = next.next.join(' | ');
      if (before === after) return { clause: clause.id, keys, status: 'unchanged' };
      return {
        clause: clause.id,
        keys,
        status: 'changed',
        reason: `the next numbered unit is «${after || 'the end of the text'}», was «${before || 'the end of the text'}»`,
      };
    }
    return {
      clause: clause.id,
      keys,
      status: 'changed',
      diff: diffWords(prev.text, next.text),
    };
  });

  const hasProblem = clauses.some(
    (entry) =>
      entry.status === 'changed' ||
      entry.status === 'missing' ||
      (options.strict && (entry.status === 'unanchored' || entry.status === 'unavailable')),
  );
  return {
    sourceId: source.id,
    oldSnapshot: { path: oldSnap.path, sha256: oldSnap.sha256 },
    newSnapshot: { path: newSnap.path, sha256: newSnap.sha256 },
    clauses,
    exitCode: hasProblem ? 1 : 0,
  };
}

export function formatSourceDiff(result: SourceDiffResult): string {
  const lines: string[] = [];
  for (const item of result.clauses) {
    lines.push(`${item.status} ${item.clause} [keys: ${item.keys.join(', ')}]`);
    if (item.diff) lines.push(`  diff: ${item.diff}`);
    if (item.reason) lines.push(`  reason: ${item.reason}`);
  }
  const unchanged = result.clauses.filter((c) => c.status === 'unchanged').length;
  const changed = result.clauses.filter((c) => c.status === 'changed').length;
  const missing = result.clauses.filter((c) => c.status === 'missing').length;
  const unanchored = result.clauses.filter((c) => c.status === 'unanchored').length;
  const unavailable = result.clauses.filter((c) => c.status === 'unavailable').length;
  lines.push(
    `${result.sourceId}: ${result.clauses.length} cited clauses (${unchanged} unchanged, ${changed} changed, ${missing} missing, ${unanchored} unanchored, ${unavailable} unavailable)`,
  );
  return lines.join('\n') + '\n';
}

export function runCli(
  argv: readonly string[],
  overrides: Partial<Omit<DiffSourceOptions, 'sourceId' | 'oldRef' | 'newRef'>> = {},
): number {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      root: { type: 'string' },
      strict: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(
      'Usage: bun scripts/sources/diff.ts [--root <dir>] [--strict] <source id> <old sha256 or file> <new sha256 or file>',
    );
    return 0;
  }
  if (positionals.length !== 3) {
    console.error(
      'Usage: bun scripts/sources/diff.ts [--root <dir>] [--strict] <source id> <old sha256 or file> <new sha256 or file>',
    );
    return 2;
  }
  const [sourceId, oldRef, newRef] = positionals as [string, string, string];
  const result = diffSource({
    ...overrides,
    strict: values.strict ?? false,
    sourceId,
    oldRef,
    newRef,
    ...(values.root !== undefined ? { root: path.resolve(values.root) } : {}),
  });
  process.stdout.write(formatSourceDiff(result));
  return result.exitCode;
}

if (import.meta.main) {
  try {
    process.exit(runCli(process.argv.slice(2)));
  } catch (error: unknown) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
}
