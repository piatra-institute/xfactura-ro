import { afterEach, describe, expect, test } from 'bun:test';
import {
  copyFileSync,
  existsSync,
  readFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { roRegister } from '../../packages/xfactura-core/src/ro/register';
import type { Anchor, ReviewSpec } from '../../packages/xfactura-core/src/ro/reviews';
import {
  legalSources,
  type Clause,
  type LegalSource,
} from '../../packages/xfactura-core/src/ro/sources';
import {
  ParameterRegister,
  type ParameterDefinition,
  type ParameterVersion,
} from '../../packages/xfactura-core/src/rules';
import { parseLocalDate } from '../../packages/xfactura-core/src/time';
import { htmlText, locateSnapshot, sha256, sourcesDirectory } from '../review/snapshots';
import { clauseExtent, diffSource, formatSourceDiff, runCli } from './diff';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const tempDirs: string[] = [];

const makeTempRoot = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'xfactura-diff-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const baseDefinition = roRegister().definition('ro.vat.rate');

const syntheticDefinitions: ParameterDefinition[] = [
  {
    ...baseDefinition,
    key: 'ro.test.unchanged',
    scope: [],
    description: 'Unchanged test parameter',
  },
  { ...baseDefinition, key: 'ro.test.changed', scope: [], description: 'Changed test parameter' },
  {
    ...baseDefinition,
    key: 'ro.test.spec_only',
    scope: [],
    description: 'Spec-cited test parameter',
  },
];

const syntheticVersions: ParameterVersion[] = [
  {
    id: 'ro.test.unchanged/2026-01-01',
    key: 'ro.test.unchanged',
    scope: {},
    value: '10',
    from: parseLocalDate('2026-01-01'),
    to: null,
    reviewedThrough: parseLocalDate('2026-12-31'),
    knowledgeDate: null,
    status: 'extracted',
    clauses: ['TEST/Act:art.1'],
  },
  {
    id: 'ro.test.changed/2026-01-01',
    key: 'ro.test.changed',
    scope: {},
    value: '21',
    from: parseLocalDate('2026-01-01'),
    to: null,
    reviewedThrough: parseLocalDate('2026-12-31'),
    knowledgeDate: null,
    status: 'extracted',
    clauses: ['TEST/Act:art.2'],
  },
];

const syntheticSpecs: ReviewSpec[] = [
  {
    key: 'ro.test.spec_only',
    kind: 'mechanical',
    act: 'TEST/Act',
    minutes: 5,
    readings: { engine: 'A', alternative: 'B' },
    question: 'Q?',
    context: ['TEST/Act:art.3'],
    cases: [],
    gaps: [],
  },
];

const syntheticClauses: Record<string, Clause> = {
  'TEST/Act:art.1': {
    id: 'TEST/Act:art.1',
    source: 'TEST/Act',
    locator: 'art. 1',
    status: 'located',
    summary: 'Clause 1',
  },
  'TEST/Act:art.2': {
    id: 'TEST/Act:art.2',
    source: 'TEST/Act',
    locator: 'art. 2',
    status: 'located',
    summary: 'Clause 2',
  },
  'TEST/Act:art.3': {
    id: 'TEST/Act:art.3',
    source: 'TEST/Act',
    locator: 'art. 3',
    status: 'located',
    summary: 'Clause 3',
  },
};

const syntheticAnchors: Record<string, readonly Anchor[]> = {
  'TEST/Act:art.1': [{ from: 'Art. 1.', to: 'nemodificat.' }],
  'TEST/Act:art.2': [{ from: 'Art. 2.', to: 'baza.' }],
  'TEST/Act:art.3': [{ from: 'Art. 3.', to: 'eliminat.' }],
};

describe('diffSource', () => {
  test('reports unchanged, one-word changed, and missing clauses with exit code 1', () => {
    const dir = makeTempRoot();
    const actDir = path.join(dir, 'TEST_Act');
    mkdirSync(actDir, { recursive: true });

    const oldHtml = [
      '<p>Art. 1. Textul ramane nemodificat.</p>',
      '<p>Art. 2. Cota este 21% asupra baza.</p>',
      '<p>Art. 3. Paragraful va fi eliminat.</p>',
    ].join('\n');
    const newHtmlSame = [
      '<p>Art. 1.   Textul\nramane nemodificat.</p>',
      '<p>Art. 2. Cota este 21% asupra baza.</p>',
      '<p>Art. 3. Paragraful va fi eliminat.</p>',
    ].join('\n');
    const newHtmlChanged = [
      '<p>Art. 1. Textul ramane nemodificat.</p>',
      '<p>Art. 2. Cota este 22% asupra baza.</p>',
    ].join('\n');

    const oldHash = sha256(oldHtml);
    const sameHash = sha256(newHtmlSame);
    const changedHash = sha256(newHtmlChanged);

    writeFileSync(path.join(actDir, 'Act.htm'), oldHtml);
    writeFileSync(path.join(actDir, `Act.htm.${sameHash.slice(0, 12)}`), newHtmlSame);
    writeFileSync(path.join(actDir, `Act.htm.${changedHash.slice(0, 12)}`), newHtmlChanged);

    const sources: LegalSource[] = [
      {
        id: 'TEST/Act',
        kind: 'act',
        title: 'Synthetic Act',
        issuer: 'Test',
        publication: null,
        urls: ['https://example.test/Act.htm'],
        fetch: true,
        snapshots: [
          {
            url: 'https://example.test/Act.htm',
            sha256: oldHash,
            retrievedOn: '2026-11-01',
            mediaType: 'text/html',
          },
        ],
      },
    ];
    const register = new ParameterRegister(syntheticDefinitions, syntheticVersions);
    const clauseOf = (id: string) => syntheticClauses[id];

    const same = diffSource({
      sourceId: 'TEST/Act',
      oldRef: oldHash,
      newRef: sameHash.slice(0, 12),
      root: dir,
      sources,
      register,
      specs: syntheticSpecs,
      anchors: syntheticAnchors,
      clauseOf,
    });
    expect(same.exitCode).toBe(0);
    expect(same.clauses.map((c) => c.status)).toEqual(['unchanged', 'unchanged', 'unchanged']);

    const diff = diffSource({
      sourceId: 'TEST/Act',
      oldRef: oldHash,
      newRef: changedHash.slice(0, 12),
      root: dir,
      sources,
      register,
      specs: syntheticSpecs,
      anchors: syntheticAnchors,
      clauseOf,
    });
    expect(diff.exitCode).toBe(1);
    expect(diff.clauses).toEqual([
      {
        clause: 'TEST/Act:art.1',
        keys: ['ro.test.unchanged'],
        status: 'unchanged',
      },
      {
        clause: 'TEST/Act:art.2',
        keys: ['ro.test.changed'],
        status: 'changed',
        diff: 'Art. 2. Cota este [-21%-] {+22%+} asupra baza.',
      },
      {
        clause: 'TEST/Act:art.3',
        keys: ['ro.test.spec_only'],
        status: 'missing',
        reason: 'anchor not found: «Art. 3.»',
      },
    ]);
  });

  test('CLI accepts snapshot file paths and returns 0 when all cited clauses match, 1 on diff', () => {
    const dir = makeTempRoot();
    const oldFile = path.join(dir, 'old.html');
    const newSameFile = path.join(dir, 'new-same.html');
    const newChangedFile = path.join(dir, 'new-changed.html');

    writeFileSync(
      oldFile,
      '<p>Art. 1. Textul ramane nemodificat.</p><p>Art. 2. Cota este 21% asupra baza.</p><p>Art. 3. Paragraful va fi eliminat.</p>',
    );
    writeFileSync(
      newSameFile,
      '<p>Art. 1. Textul\nramane nemodificat.</p><p>Art. 2. Cota este 21% asupra baza.</p><p>Art. 3. Paragraful va fi eliminat.</p>',
    );
    writeFileSync(
      newChangedFile,
      '<p>Art. 1. Textul ramane nemodificat.</p><p>Art. 2. Cota este 22% asupra baza.</p><p>Art. 3. Paragraful va fi eliminat.</p>',
    );

    const sources: LegalSource[] = [
      {
        id: 'TEST/Act',
        kind: 'act',
        title: 'Synthetic Act',
        issuer: 'Test',
        publication: null,
        urls: ['https://example.test/Act.htm'],
        fetch: false,
        snapshots: [],
      },
    ];
    const overrides = {
      root: dir,
      sources,
      register: new ParameterRegister(syntheticDefinitions, syntheticVersions),
      specs: syntheticSpecs,
      anchors: syntheticAnchors,
      clauseOf: (id: string) => syntheticClauses[id],
    };

    expect(runCli(['TEST/Act', oldFile, newSameFile], overrides)).toBe(0);
    expect(runCli(['TEST/Act', oldFile, newChangedFile], overrides)).toBe(1);

    const spawn = Bun.spawnSync({
      cmd: [process.execPath, 'scripts/sources/diff.ts', 'TEST/Unknown', oldFile, newSameFile],
      cwd: repoRoot,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(spawn.exitCode).toBe(2);
    expect(spawn.stderr.toString()).toContain('Unknown source');
  });
});

// A clause runs to the next label of its own unit's kind or a higher one (`endedBy`): the labels of
// lower units, its own lists among them, stay inside.
describe('a clause ends at the next unit of its own kind or a higher one', () => {
  const sentence = 'Sumele se rotunjesc la 1 leu (RON).';
  for (const [id, first, inside, ends] of [
    [
      'TEST/Act:art.1',
      'Art. 1.',
      '(2) Alt alineat.\na) o literă;\n2. Un punct.\nRândul 2 - un rând.',
      [
        ['Art. 2.', 'Art. 2'],
        ['Articolul 2', 'Articolul 2'],
        ['ARTICOLUL 2', 'ARTICOLUL 2'],
        ['Articolul II', 'Articolul II'],
        ['CAPITOLUL II', 'CAPITOLUL II'],
      ],
    ],
    [
      'TEST/Act:art.1(1)',
      '(1)',
      'a) o literă;\n1. Un punct.',
      [
        ['(2)', '(2)'],
        ['Alin. 2', 'Alin. 2'],
        ['Art. 2', 'Art. 2'],
      ],
    ],
    [
      'TEST/Act:art.1(1)(a)',
      'a)',
      '1. un punct;\n2. alt punct;',
      [
        ['b)', 'b)'],
        ['(2)', '(2)'],
        ['Art. 2', 'Art. 2'],
      ],
    ],
    [
      'TEST/Act:art.1.pct.1',
      '1.',
      'a) o literă;\n(1) Un alineat al punctului.',
      [
        ['2.', '2.'],
        ['Pct. 2', 'Pct. 2'],
        ['Art. 2', 'Art. 2'],
      ],
    ],
    [
      'TEST/Act:pct.593(4)',
      '(4)',
      'a) o literă;',
      [
        ['(5)', '(5)'],
        ['594.', '594.'],
      ],
    ],
    [
      'TEST/Act:conturi.401',
      'Contul 401 "Furnizori"',
      '1. Un punct.\n(2) Un alineat.\na) o literă;',
      [
        ['Contul 403 "Efecte de plătit"', 'Contul 403'],
        ['GRUPA 41 "CLIENȚI"', 'GRUPA 41'],
      ],
    ],
    [
      'TEST/Act:rd.1',
      'Rândul 1 -',
      '1. Un punct.\n(2) Un alineat.',
      [
        ['Rândul 2 -', 'Rândul 2'],
        ['Rd.2 col.1', 'Rd.2 col.1'],
        ['Secțiunea 2', 'Secțiunea 2'],
      ],
    ],
  ] as const) {
    test(`${id.slice(id.indexOf(':') + 1)}`, () => {
      const anchors = [{ from: `${first} Sumele`, to: '1 leu (RON).' }];
      const own = `${first} ${sentence}\n${inside}`;
      for (const [boundary, label] of ends) {
        expect(clauseExtent(`${own}\n${boundary}\nText vecin.`, anchors, id)).toEqual({
          text: own,
          next: [label],
        });
        expect(clauseExtent(`${own}\n${boundary}\nText vecin schimbat.`, anchors, id)).toEqual({
          text: own,
          next: [label],
        });
      }
      // With no later label, keep the remainder: extra context is safer than a missed change.
      expect(clauseExtent(`${own}\nValoarea se modifică la 2 lei.`, anchors, id)).toEqual({
        text: `${own}\nValoarea se modifică la 2 lei.`,
        next: [''],
      });
    });
  }

  test('a piece whose unit the clause does not name ends at the next label of any kind', () => {
    const anchors = [{ from: 'Sumele se rotunjesc', to: '1 leu (RON).' }];
    for (const label of ['a)', '2.', '(2)', 'Rândul 2']) {
      expect(clauseExtent(`${sentence}\n${label} Text vecin.`, anchors, 'TEST/Act:anexa')).toEqual({
        text: sentence,
        next: [label],
      });
    }
  });

  test('a piece that starts above its cited unit still ends with that unit', () => {
    const text =
      '(3) Următoarele cheltuieli au deductibilitate limitată:\nc) perisabilitățile;\nd) cheltuielile sociale, până la 10 lei;\ne) alte cheltuieli;\n(4) Nu sunt deductibile.';
    const anchors = [{ from: '(3) Următoarele', to: 'până la 10 lei;' }];
    expect(clauseExtent(text, anchors, 'TEST/Act:art.25(3)(d)')).toMatchObject({ next: ['e)'] });
  });

  test('a list inside a numbered point ends at its last item: the next point is not its item', () => {
    const text =
      '39. Se aplică următoarele:\n1. primul caz;\n2. al doilea caz;\n40. Alt punct.\n41. Încă un punct.';
    const anchors = [{ from: '39. Se aplică', to: 'următoarele:' }];
    expect(clauseExtent(text, anchors, 'TEST/Act:art.7.pct.39')).toEqual({
      text: '39. Se aplică următoarele:\n1. primul caz;\n2. al doilea caz;',
      next: ['40.'],
      pastColon: 1,
    });
  });

  test('a letter suffix stays in the label, so a unit inserted before 5b or 7^2 changes it', () => {
    for (const [kind, before, inserted, label] of [
      [
        'art.5',
        'Articolul 5\nText A.\nArticolul 5b\nText B.',
        'Articolul 5a\nText nou.\n',
        'Articolul 5a',
      ],
      ['art.7', 'Art. 7\nText A.\nArt. 7^2\nText B.', 'Art. 7^1\nText nou.\n', 'Art. 7^1'],
      ['rd.5', 'Rândul 5 - Text A.\nRândul 5b - Text B.', 'Rândul 5a - Text nou.\n', 'Rândul 5a'],
      // A Roman number keeps its suffix too, flattened (`III1`) or not, and its dotted part.
      [
        'cap.III',
        'CAPITOLUL III\nText A.\nCAPITOLUL IV\nText B.',
        'CAPITOLUL III1 - Titlu nou\n',
        'CAPITOLUL III1',
      ],
      [
        'cap.IV',
        'Capitolul IV\nText A.\nCapitolul V\nText B.',
        'Capitolul IV^1 Titlu nou\n',
        'Capitolul IV^1',
      ],
      ['cap.V', 'CAPITOLUL V\nText A.\nCAPITOLUL VI\nText B.', 'CAPITOLUL Va\n', 'CAPITOLUL Va'],
      [
        'art.II',
        'Articolul II\nText A.\nArticolul III\nText B.',
        'Articolul II1\nText nou.\n',
        'Articolul II1',
      ],
      [
        'anexa.II.1',
        'Secțiunea II.1\nText A.\nSecțiunea II.3\nText B.',
        'Secțiunea II.2\nText nou.\n',
        'Secțiunea II.2',
      ],
    ] as const) {
      const anchors = [
        { from: before.slice(0, before.indexOf('Text A.')).replace('\n', ' ') + 'Text', to: 'A.' },
      ];
      const at = before.indexOf('Text A.\n') + 'Text A.\n'.length;
      const after = before.slice(0, at) + inserted + before.slice(at);
      const id = `TEST/Act:${kind}`;
      expect(clauseExtent(after, anchors, id)).toMatchObject({ next: [label] });
      expect(clauseExtent(before, anchors, id)).not.toMatchObject({ next: [label] });
    }
  });
});

// The reviewers' inputs: a label inside a sentence is a cross-reference, not the next unit, so a
// change after it is inside the extent, also where `pdftotext` wrapped the line right before it;
// a unit inserted right after the clause changes the label that ends it although the clause's own
// words do not change.
describe('numbered units start a line after a sentence', () => {
  const sources: LegalSource[] = [
    {
      id: 'TEST/Act',
      kind: 'act',
      title: 'Synthetic Act',
      issuer: 'Test',
      publication: null,
      urls: [],
      fetch: false,
      snapshots: [],
    },
  ];
  const compare = (
    oldText: string,
    newText: string,
    anchors: readonly Anchor[],
    id = 'TEST/Act:art.1',
    strict = false,
  ) => {
    const dir = makeTempRoot();
    const [oldFile, newFile] = [path.join(dir, 'old.txt'), path.join(dir, 'new.txt')];
    writeFileSync(oldFile, oldText);
    writeFileSync(newFile, newText);
    return diffSource({
      sourceId: 'TEST/Act',
      oldRef: oldFile,
      newRef: newFile,
      sources,
      register: new ParameterRegister(syntheticDefinitions, [
        { ...syntheticVersions[0]!, clauses: [id] },
      ]),
      specs: [],
      anchors: { [id]: anchors },
      clauseOf: (clauseId) =>
        clauseId === id ? { ...syntheticClauses['TEST/Act:art.1']!, id, locator: id } : undefined,
      strict,
    });
  };
  // One clause of each kind, with the sentence under test after its anchor and the next unit of
  // its own kind after that.
  const templates = {
    article: {
      id: 'TEST/Act:art.1',
      anchors: [{ from: 'Art. 1 Impozitele se rotunjesc', to: 'la 1 leu (RON).' }],
      own: 'Art. 1\nImpozitele se rotunjesc la 1 leu (RON).',
      after: '\nArt. 2\nText.',
      next: 'Art. 2',
    },
    paragraph: {
      id: 'TEST/Act:art.1(1)',
      anchors: [{ from: '(1) Impozitele se rotunjesc', to: 'la 1 leu (RON).' }],
      own: '(1) Impozitele se rotunjesc la 1 leu (RON).',
      after: '\n(2) Alt alineat.\nArt. 2\nText.',
      next: '(2)',
    },
    letter: {
      id: 'TEST/Act:art.1(1)(a)',
      anchors: [{ from: 'a) impozitele se rotunjesc', to: 'la 1 leu (RON).' }],
      own: 'a) impozitele se rotunjesc la 1 leu (RON).',
      after: '\nb) alt caz.\n(2) Alt alineat.',
      next: 'b)',
    },
    point: {
      id: 'TEST/Act:art.1.pct.1',
      anchors: [{ from: '1. Impozitele se rotunjesc', to: 'la 1 leu (RON).' }],
      own: '1. Impozitele se rotunjesc la 1 leu (RON).',
      after: '\n2. Alt punct.\nArt. 2\nText.',
      next: '2.',
    },
    row: {
      id: 'TEST/Act:rd.1',
      anchors: [{ from: 'Rândul 1 - impozitele se rotunjesc', to: 'la 1 leu (RON).' }],
      own: 'Rândul 1 - impozitele se rotunjesc la 1 leu (RON).',
      after: '\nRândul 2 - alt rând.',
      next: 'Rândul 2',
    },
    account: {
      id: 'TEST/Act:conturi.401',
      anchors: [{ from: 'Contul 401 "Furnizori" Impozitele se rotunjesc', to: 'la 1 leu (RON).' }],
      own: 'Contul 401 "Furnizori"\nImpozitele se rotunjesc la 1 leu (RON).',
      after: '\nContul 403 "Efecte de plătit"\nText.',
      next: 'Contul 403',
    },
  } as const;
  const lead: Record<string, string> = { article: 'Titlu.\n', letter: '(1) Se aplică:\n' };
  const textOf = (kind: keyof typeof templates, sentence: string) =>
    `${lead[kind] ?? 'Art. 1\n'}${templates[kind].own}${sentence}${templates[kind].after}`;

  // Each sentence holds a label of a kind that would end the clause, were it a unit.
  for (const [kind, name, sentence] of [
    ['paragraph', 'an inline alin. (2)', ' Prin excepție de la alin. (2), pragul este de 10 lei.'],
    ['paragraph', 'an inline (2005)', ' Conform Legii (2005) pragul 10 lei.'],
    ['paragraph', 'a wrapped alin.⏎(12)', ' Se aplică art. 314 alin.\n(12), pragul de 10 lei.'],
    ['paragraph', 'a wrapped al.⏎(3)', ' Se aplică art. 5 al.\n(3), pragul de 10 lei.'],
    ['paragraph', 'a wrapped -alin.⏎(3)', ' Se aplică alin. (1)-alin.\n(3), pragul de 10 lei.'],
    ['paragraph', 'a wrapped /alin.⏎(3)', ' Se aplică lit. b)/alin.\n(3), pragul de 10 lei.'],
    [
      'paragraph',
      'a closing quote⏎(4427)',
      ' Se compară "TVA colectată"\n(4427) cu taxa deductibilă, pragul de 10 lei.',
    ],
    [
      'paragraph',
      'an account (4426) starting a line mid-sentence',
      ' Se închide diferența dintre taxa deductibilă mai mare\n(4426) și taxa colectată (4427), pragul de 10 lei.',
    ],
    [
      'paragraph',
      'its own lettered list after a colon',
      ' Se aplică în următoarele cazuri:\na) valoarea este mai mică de 10 lei;\nb) altele;',
    ],
    [
      'paragraph',
      'Articolul 14a din Directiva',
      ' Se aplică bunurilor.\nArticolul 14a din Directiva 2006/112/CE nu se aplică sub pragul de 10 lei.',
    ],
    // A Roman number read short would leave a capital after the label: `Articolul II`, then `I`.
    [
      'article',
      'Notă ...⏎Articolul III din LEGEA',
      ' Se aplică bunurilor.\nNotă ...\nArticolul III din LEGEA nr. 141/2025 prevede pragul de 10 lei.',
    ],
    [
      'article',
      'Capitolul II din lege',
      ' Se aplică bunurilor.\nCapitolul II din lege se aplică sub pragul de 10 lei.',
    ],
    [
      'article',
      'Secțiunea II.1 din anexă',
      ' Se aplică bunurilor.\nSecțiunea II.1 din anexă prevede pragul de 10 lei.',
    ],
    [
      'article',
      'Secțiunea 1b din anexă',
      ' Se aplică bunurilor.\nSecțiunea 1b din anexă prevede pragul de 10 lei.',
    ],
    [
      'article',
      'Capitolul Va din lege',
      ' Se aplică bunurilor.\nCapitolul Va din lege se aplică sub pragul de 10 lei.',
    ],
    [
      'article',
      'CAPITOLUL IV^1 din Codul fiscal',
      ' Se aplică bunurilor.\nCAPITOLUL IV^1 din Codul fiscal prevede pragul de 10 lei.',
    ],
    [
      'article',
      'Art. 7^1 din lege',
      ' Se aplică bunurilor.\nArt. 7^1 din Legea nr. 70/2015 prevede pragul de 10 lei.',
    ],
    ['article', 'an inline art. 291', ' Se aplică art. 291, pragul de 10 lei.'],
    [
      'article',
      'a wrapped la⏎art. 287',
      ' Se aplică ajustările prevăzute la\nart. 287 din Codul fiscal, pragul de 10 lei.',
    ],
    [
      'article',
      'a wrapped cf.⏎art. 76 alin.',
      ' Venitul este scutit cf.\nart. 76 alin. (4^1) din Codul fiscal, pragul de 10 lei.',
    ],
    ['letter', 'a wrapped lit.⏎b)', ' Se aplică alin. (3) lit.\nb) și pragul de 10 lei.'],
    [
      'letter',
      'its own numbered list after a colon',
      ' Intră sub incidența limitei următoarele:\n1. ajutoarele;\n2. cadourile de până la 10 lei;',
    ],
    [
      'point',
      'a wrapped art.⏎287.',
      ' Se aplică ajustările de la art.\n287. Pragul este de 10 lei.',
    ],
    ['point', 'a wrapped pct.⏎3.', ' Se aplică normele de la pct.\n3. Pragul este de 10 lei.'],
    ['point', 'a wrapped nr.⏎2.', ' Se aplică pragul din anexa nr.\n2. Pragul este de 10 lei.'],
    ['point', 'a wrapped rd.⏎2.', ' Se adună sumele de la rd.\n2. Pragul este de 10 lei.'],
    [
      'point',
      'a wrapped ct.⏎653.',
      ' Se înregistrează în cheltuieli, ct.\n653. Pragul este de 10 lei.',
    ],
    ['point', 'a wrapped poz.⏎16.', ' Codul bugetar de la poz.\n16. Pragul este de 10 lei.'],
    ['point', 'a wrapped cf.⏎3.', ' Se aplică normele cf.\n3. Pragul este de 10 lei.'],
    ['point', 'a wrapped -pct.⏎4.', ' Se aplică pct. 1-pct.\n4. Pragul este de 10 lei.'],
    [
      'point',
      'alin. (1)⏎pct. 39',
      ' Se aplică art. 2 alin. (1)\npct. 39 din Legea nr. 273/2006, pragul de 10 lei.',
    ],
    [
      'point',
      'lit. a)⏎pct. 3',
      ' Se aplică alin. (1) lit. a)\npct. 3 din norme, pragul de 10 lei.',
    ],
    [
      'point',
      'a footnote 1) at a page break',
      ' Suma se rotunjește.\n1) Nota de subsol a paginii.\nla pragul de 10 lei.',
    ],
    ['point', 'a line starting 1.000', ' Pragul este de 10 lei.\n1.000 de bani fac 10 lei.'],
    [
      'account',
      'a wrapped în⏎Contul 151 "…"',
      ' Suma se reia din\nContul 151 "Provizioane"\nla sfârșitul exercițiului, pragul de 10 lei.',
    ],
    [
      'account',
      'a sentence starting Contul 704',
      ' Răspuns:\nContul 704 are sold debitor, pragul de 10 lei.',
    ],
    [
      'account',
      'a restatement wrapped after the name',
      ' Se închide lunar.\nContul 401 "Furnizori"\neste un cont de pasiv, peste pragul de 10 lei.',
    ],
    [
      'row',
      'a wrapped la⏎Rândul 24',
      ' Suma se preia la\nRândul 24 din decontul următor, pragul de 10 lei.',
    ],
    [
      'row',
      'Rândul 25 nu se completează',
      ' Se aplică tuturor.\nRândul 25 nu se completează sub pragul de 10 lei.',
    ],
    [
      'row',
      'Rândul 25.1 nu se completează',
      ' Se aplică tuturor.\nRândul 25.1 nu se completează sub pragul de 10 lei.',
    ],
    [
      'row',
      'a lowercase rândul 5',
      ' Corespondența este:\nrândul 5 devine 5/20, pragul de 10 lei.',
    ],
  ] as const)
    test(`a ${kind}: a change after ${name} is changed`, () => {
      const { id, anchors, own, next } = templates[kind];
      expect(clauseExtent(textOf(kind, sentence), anchors, id)).toEqual({
        text: `${own}${sentence}`,
        next: [next],
      });
      const changed = textOf(kind, sentence.replace('10', '9'));
      const result = compare(textOf(kind, sentence), changed, anchors, id);
      expect(result.exitCode).toBe(1);
      expect(result.clauses[0]).toMatchObject({ status: 'changed' });
      expect(result.clauses[0]?.diff).toContain('[-10-] {+9+}');
      expect(compare(textOf(kind, sentence), textOf(kind, sentence), anchors, id).exitCode).toBe(0);
    });

  // What ends a sentence before a label, and so lets it open a unit.
  for (const [kind, name, sentence] of [
    [
      'paragraph',
      'an amendment note closed by a parenthesis',
      '\n(la 01-01-2024, Alineatul (1) a fost modificat de Legea nr. 296/2023 )',
    ],
    ['paragraph', 'the link Norme metodologice on its own line', '\nNorme metodologice'],
    ['letter', 'the link Norme metodologice after the sentence', ' Norme metodologice'],
    ['paragraph', 'the + marker of legislatie.just.ro', ' Text fără punct\n+'],
    ['paragraph', 'the #M11 marker of a consolidated text', ' Text fără punct\n#M11'],
    ['row', 'a closing quote before a row', ' Se trec sumele din Secțiunea "Taxe"'],
    ['point', 'a closing quote after a full stop', '\n"(3) Venitul se rotunjește la 10 lei."'],
  ] as const)
    test(`a ${kind} ends at its next unit after ${name}`, () => {
      const { id, anchors, own, next } = templates[kind];
      expect(clauseExtent(textOf(kind, sentence), anchors, id)).toEqual({
        text: `${own}${sentence}`,
        next: [next],
      });
    });

  test('a heading or article in capitals opens a unit after any line', () => {
    const anchors = [{ from: 'Sunt scutite de taxă', to: 'în afara Uniunii Europene.' }];
    const text =
      'ART. 296\nSunt scutite de taxă serviciile prestate în afara Uniunii Europene.\nNorme metodologice de aplicare a art. 296 din Codul fiscal\nCAPITOLUL X - Regimul deducerilor\nART. 297 - Sfera de aplicare';
    expect(clauseExtent(text, anchors, 'TEST/Act:art.296')).toMatchObject({
      next: ['CAPITOLUL X'],
    });
    const glued =
      'Articolul 84\n(1) Impozitul se rotunjește la 1 leu.\n+\nArticolul 85Reguli privind impozitul';
    expect(
      clauseExtent(glued, [{ from: '(1) Impozitul', to: '1 leu.' }], 'TEST/Act:art.84'),
    ).toMatchObject({ next: ['Articolul 85'] });
    // A joined title may start with a letter of a Roman number: the number ends before it.
    for (const [heading, label] of [
      ['Titlul VIIICapitolul I Dispoziții generale', 'Titlul VIII'],
      ['Capitolul IIIContribuția de asigurări sociale', 'Capitolul III'],
    ] as const)
      expect(
        clauseExtent(
          glued.replace('Articolul 85Reguli privind impozitul', heading),
          [{ from: '(1) Impozitul', to: '1 leu.' }],
          'TEST/Act:art.84',
        ),
      ).toMatchObject({ next: [label] });
  });

  test('a paragraph (1^1) inserted right after the cited (1) is changed', () => {
    const standard = [{ from: '(1) Cota standard este', to: 'de 21%.' }];
    const id = 'TEST/Act:art.291(1)';
    const before = htmlText(
      '<p>Art. 291</p><p>(1) Cota standard este de 21%.</p><p>(2) Cota redusă.</p>',
    );
    const after = htmlText(
      '<p>Art. 291</p><p>(1) Cota standard este de 21%.</p><p>(1<sup>1</sup>) Prin excepție de la alin. (1), până la 31 decembrie 2027 cota standard este de 19%.</p><p>(2) Cota redusă.</p>',
    );
    expect(clauseExtent(before, standard, id)).toEqual({
      text: '(1) Cota standard este de 21%.',
      next: ['(2)'],
    });
    expect(clauseExtent(after, standard, id)).toEqual({
      text: '(1) Cota standard este de 21%.',
      next: ['(11)'],
    });
    const result = compare(before, after, standard, id);
    expect(result.exitCode).toBe(1);
    expect(result.clauses[0]).toMatchObject({
      status: 'changed',
      reason: 'the next numbered unit is «(11)», was «(2)»',
    });
  });

  test('a unit inserted after the second anchored piece is changed', () => {
    const pieces = [
      { from: '(1) Prima regulă', to: 'la 1 leu.' },
      { from: '(1) A doua regulă', to: 'la 2 lei.' },
    ];
    const text = (inserted: string) =>
      `Art. 1\n(1) Prima regulă se aplică la 1 leu.\n(2) Alt alineat.\nArt. 2\n(1) A doua regulă se aplică la 2 lei.\n${inserted}(2) Alt alineat.`;
    const inserted = '(1^1) Prin excepție, pragul este de 3 lei.\n';
    const result = compare(text(''), text(inserted), pieces, 'TEST/Act:art.1(1)');
    expect(result.exitCode).toBe(1);
    expect(result.clauses[0]).toMatchObject({
      status: 'changed',
      reason: 'the next numbered unit is «(2) | (1^1)», was «(2) | (2)»',
    });
  });

  // The reviewer's real cases, rebuilt on synthetic text: each list belongs to the clause whose
  // text introduces it, and a change in any of its items is a change of the clause.
  test('art.25(3)(b) with an item of its own list removed is changed', () => {
    const id = 'TEST/Act:art.25(3)(b)';
    const code = (item: string) =>
      [
        'Art. 25',
        '(3) Următoarele cheltuieli au deductibilitate limitată:',
        'a) cheltuielile de protocol, în limita unei cote de 2%;',
        'b) cheltuielile sociale, în limita unei cote de până la 5%. Intră sub incidența acestei limite următoarele:',
        `1. ajutoarele de înmormântare, ${item}ajutoarele pentru naștere;`,
        '2. cheltuielile pentru funcționarea grădinițelor;',
        'c) perisabilitățile, în limitele stabilite de autoritatea competentă;',
        '(4) Nu sunt deductibile:',
      ].join('\n');
    const anchors = [{ from: 'b) cheltuielile sociale', to: 'următoarele:' }];
    const extent = clauseExtent(code('ajutoarele pentru proteze, '), anchors, id);
    expect(extent).toMatchObject({ next: ['c)'] });
    expect(extent).not.toHaveProperty('pastColon');
    const result = compare(code('ajutoarele pentru proteze, '), code(''), anchors, id);
    expect(result.exitCode).toBe(1);
    expect(result.clauses[0]).toMatchObject({ status: 'changed' });
  });

  test("art.319(13) with lit. a)'s amount changed is changed", () => {
    const id = 'TEST/Act:art.319(13)';
    const code = (amount: number) =>
      [
        '(13) Factura simplificată se poate emite în următoarele situații:',
        `a) când valoarea facturii, inclusiv TVA, este mai mare de 100 euro, dar mai mică de ${amount} euro;`,
        'b) când natura operațiunii impune.',
        '(14) Alt alineat.',
      ].join('\n');
    const anchors = [{ from: '(13) Factura simplificată', to: 'următoarele situații:' }];
    expect(clauseExtent(code(400), anchors, id)).toMatchObject({ next: ['(14)'] });
    expect(compare(code(400), code(500), anchors, id).clauses[0]).toMatchObject({
      status: 'changed',
    });
  });

  // A guide's page, whose clause names no unit: the list a line ending in `:` introduces is held
  // to its last item, with its nested lists and the page header repeated between items; the next
  // label that does not continue a list ends it.
  test("a rates list's 11% item changed is changed, and the extent ends after the list", () => {
    const id = 'TEST/Act:cote';
    const guide = (item: string, rule = 'regimul special') =>
      [
        'Cotele de TVA (începând cu 01.08.2025):',
        'Cota standard de TVA este 21%.',
        'Cota redusă de TVA 5% se elimină.',
        'Cota redusă de TVA : 11% se aplică pentru următoarele operaţiuni :',
        `a) livrarea de medicamente de uz uman${item};`,
        'b) livrarea următoarelor bunuri: alimente, cu excepţia:',
        '1. băuturilor alcoolice;',
        '2. băuturilor nealcoolice;',
        'c) serviciile de alimentare cu apă;',
        'Cotele de TVA (începând cu 01.08.2025):',
        'd) livrarea de îngrăşăminte;',
        'Cota de 9% nu se mai aplică.',
        `1. Fermierii aplică ${rule}.`,
      ].join('\n');
    const anchors = [
      { from: 'Cotele de TVA (începând cu 01.08.2025): Cota standard', to: '5% se elimină.' },
    ];
    const extent = clauseExtent(guide(''), anchors, id);
    if (!('text' in extent)) throw new Error(extent.unavailable);
    expect(extent).toMatchObject({ next: ['1.'], pastColon: 2 });
    expect(extent.text).toEndWith('d) livrarea de îngrăşăminte;\nCota de 9% nu se mai aplică.');
    const result = compare(guide(''), guide(', cu excepția celor compensate'), anchors, id);
    expect(result.clauses[0]).toMatchObject({ status: 'changed' });
    expect(compare(guide(''), guide('', 'regimul general'), anchors, id).clauses[0]).toMatchObject({
      status: 'unchanged',
    });
  });

  test('OUG 91/2025\'s "în a 6-a zi" changed inside the list its anchor introduces is changed', () => {
    const id = 'TEST/Act:modificari-2026';
    const act = (day: number) =>
      [
        'Articolele II și VI din ORDONANȚA DE URGENȚĂ nr. 91/2025',
        'Articolul II',
        '(1) Pentru certificatele de concediu medical acordate între 1 februarie 2026 și 31 decembrie 2027, indemnizația se suportă după cum urmează:',
        `a) de către angajator, din ziua a doua până în a ${day}-a zi de incapacitate temporară de muncă;`,
        'b) din bugetul Fondului național unic de asigurări sociale de sănătate, începând cu ziua următoare.',
        '(2) Alt alineat.',
      ].join('\n');
    const anchors = [
      {
        from: 'Articolele II și VI din ORDONANȚA',
        to: 'între 1 februarie 2026 și 31 decembrie 2027',
      },
    ];
    expect(clauseExtent(act(6), anchors, id)).toMatchObject({ next: ['(2)'], pastColon: 1 });
    expect(compare(act(6), act(7), anchors, id).clauses[0]).toMatchObject({ status: 'changed' });
  });

  test('an amending act: a point runs past the quoted text it introduces to the next point', () => {
    const id = 'TEST/Act:art.I.pct.1';
    const act = (amount: number) =>
      [
        'Articolul I',
        'Legea nr. 1/2000 se modifică după cum urmează:',
        '1. La articolul 5, alineatul (3) se modifică și va avea următorul cuprins:',
        `"(3) Venitul se rotunjește la ${amount} lei."`,
        '2. La articolul 6, alineatul (1) se abrogă.',
        'Articolul II',
        'Text.',
      ].join('\n');
    const anchors = [{ from: '1. La articolul 5', to: 'următorul cuprins:' }];
    expect(clauseExtent(act(10), anchors, id)).toMatchObject({ next: ['2.'] });
    expect(compare(act(10), act(9), anchors, id).clauses[0]).toMatchObject({ status: 'changed' });
  });

  // The reviewer's OPANAF174/2026 amendment, rebuilt on synthetic text: `pdftotext` wraps Rândul
  // 24's last sentence right after `alin.`, and the references after it change.
  test('a form row ends at the next row, and a change after a wrapped alin. inside it is changed', () => {
    const id = 'TEST/Act:rd.24-25';
    const row = (n: number, rate: number, references: string) =>
      `Rândul ${n} - se trec datele din jurnalul de cumpărări pentru achizițiile taxabile cu cota de ${rate}%, pentru care exigibilitatea intervine în perioada de\nraportare.\nSe trec, de asemenea, și achizițiile cu cota de ${rate}% ale unei persoane impozabile cu regim special, în condițiile prevăzute la art. 314 alin.\n${references} din Codul fiscal.`;
    const cited = '(12), art. 315 alin. (14) sau art. 315^2 alin. (24)';
    const form = (row24: string, row26 = 5) =>
      [
        'Rândul 23 - se trec aceleași date ca la rândul 8.',
        row(24, 21, row24),
        row(25, 11, cited),
        `Rândul 26 - se trec datele pentru cota de ${row26}%.`,
        '2. Secțiunea a doua.',
      ].join('\n');
    const rows = [24, 25].map((n) => ({
      from: `Rândul ${n} - se trec datele din jurnalul de cumpărări`,
      to: 'pentru care exigibilitatea intervine în perioada de raportare.',
    }));
    const before = form(cited);
    const after = form('(12), art. 315 alin. (15) sau art. 315^2 alin. (25)');
    const extent = clauseExtent(before, rows, id);
    if (!('text' in extent)) throw new Error(extent.unavailable);
    expect(extent.next).toEqual(['Rândul 25', 'Rândul 26']);
    expect(extent.text).toContain(`art. 314 alin.\n${cited} din Codul fiscal.\n[…]\nRândul 25`);
    expect(extent.text).toEndWith(`art. 314 alin.\n${cited} din Codul fiscal.`);
    expect(compare(before, before, rows, id).exitCode).toBe(0);
    expect(compare(before, form(cited, 9), rows, id)).toMatchObject({
      exitCode: 0,
      clauses: [{ status: 'unchanged' }],
    });
    const result = compare(before, after, rows, id);
    expect(result.exitCode).toBe(1);
    expect(result.clauses[0]).toMatchObject({ status: 'changed' });
    expect(result.clauses[0]?.diff).toContain('alin. [-(14)-] {+(15)+} sau');
  });

  // OMFP1802/2014's chart of accounts: each account's text under its heading, which restates the
  // account in a sentence and cites other accounts in wrapped lines.
  test('an account clause ends at the next account heading', () => {
    const id = 'TEST/Act:conturi.4423';
    const chart = (inside = 10, below = 10) =>
      [
        'Contul 4423 "Taxa pe valoarea adăugată de plată"',
        'Cu ajutorul acestui cont se ține evidența taxei de plată.',
        'Contul 4423 "Taxa pe valoarea adăugată de plată" este un cont de pasiv.',
        'În creditul contului 4423 se înregistrează diferența dintre taxa colectată mai mare',
        `(4427) şi taxa deductibilă (4426), peste pragul de ${inside} lei.`,
        'Suma se reia din',
        'Contul 151 "Provizioane"',
        'la sfârșitul exercițiului.',
        'Soldul contului reprezintă taxa de plată.',
        'Contul 4424 "Taxa pe valoarea adăugată de',
        'recuperat"',
        `Cu ajutorul acestui cont se ține evidența taxei de recuperat, peste pragul de ${below} lei.`,
        'Contul 4424 "Taxa pe valoarea adăugată de recuperat" este un cont de activ.',
      ].join('\n');
    const account = [
      {
        from: 'Contul 4423 "Taxa pe valoarea adăugată de plată" Cu ajutorul acestui cont',
        to: 'evidența taxei de plată.',
      },
    ];
    const extent = clauseExtent(chart(), account, id);
    if (!('text' in extent)) throw new Error(extent.unavailable);
    expect(extent.next).toEqual(['Contul 4424']);
    expect(extent.text).toStartWith('Contul 4423');
    expect(extent.text).toEndWith('Soldul contului reprezintă taxa de plată.');
    expect(compare(chart(), chart(10, 9), account, id)).toMatchObject({
      exitCode: 0,
      clauses: [{ status: 'unchanged' }],
    });
    const inside = compare(chart(), chart(9, 10), account, id);
    expect(inside.exitCode).toBe(1);
    expect(inside.clauses[0]).toMatchObject({ status: 'changed' });
    expect(inside.clauses[0]?.diff).toContain('pragul de [-10-] {+9+} lei.');
  });

  test('an account heading: a plain name, a name over three lines, a group, a colon before it', () => {
    const id = 'TEST/Act:conturi.4423';
    const anchors = [{ from: 'Contul 4423', to: 'evidența taxei de plată.' }];
    const chart = (...next: string[]) =>
      [
        'Contul 4423 "Taxa de plată"',
        'Cu ajutorul acestui cont se ține evidența taxei de plată.',
        ...next,
        'Text.',
      ].join('\n');
    for (const [lines, label, pastColon] of [
      [['Contul 4424 Taxa pe valoarea adăugată de recuperat'], 'Contul 4424', 0],
      [['Contul 4424 "Taxa pe valoarea', 'adăugată de', 'recuperat"'], 'Contul 4424', 0],
      [
        ['GRUPA 45 "GRUP ŞI ACŢIONARI"', 'Din grupa 45 fac parte:', 'Contul 451 "Decontări"'],
        'GRUPA 45',
        0,
      ],
      [
        [
          'Din grupa 45 fac parte:',
          'Contul 451 "Decontări"',
          'Text 451.',
          'Contul 453 "Decontări asociate"',
        ],
        'Contul 453',
        1,
      ],
    ] as const) {
      const extent = clauseExtent(chart(...lines), anchors, id);
      expect(extent).toEqual({
        text: chart(...lines).slice(0, chart(...lines).indexOf(`\n${label}`)),
        next: [label],
        ...(pastColon ? { pastColon } : {}),
      });
    }
  });

  test('anchors that fail in both snapshots are unavailable: counted, exit 0, strict fails', () => {
    const lost = [{ from: 'Un text care nu există', to: 'nicăieri.' }];
    const text = 'Art. 1\n(1) Impozitele se rotunjesc la 1 leu (RON).\n';
    const result = compare(text, text, lost);
    expect(result.exitCode).toBe(0);
    expect(result.clauses[0]).toMatchObject({ status: 'unavailable' });
    expect(result.clauses[0]?.reason).toStartWith('old: anchor not found');
    expect(formatSourceDiff(result)).toContain('0 missing, 0 unanchored, 1 unavailable');
    expect(compare(text, text, lost, undefined, true).exitCode).toBe(1);
    // Lost only in the new snapshot, the clause is missing: that is a change to look at.
    const gone = compare(`${text}Un text care nu există nicăieri.\n`, text, lost);
    expect(gone.exitCode).toBe(1);
    expect(gone.clauses[0]).toMatchObject({ status: 'missing' });
  });
});

// Read from .sources/ (never written); without the snapshots this test is skipped, never passed.
const snapshots = existsSync(sourcesDirectory) ? test : test.skip;

snapshots('the appended-sentence regression on a temporary copy of OUG59/2005', () => {
  const source = legalSources.find((item) => item.id === 'OUG59/2005')!;
  const located = locateSnapshot(source.id, source.snapshots[0]!);
  if ('unavailable' in located) throw new Error(located.unavailable);
  const dir = makeTempRoot();
  const oldFile = path.join(dir, 'old.html');
  const newFile = path.join(dir, 'new.html');
  copyFileSync(located.path, oldFile);
  const oldHtml = readFileSync(oldFile, 'utf8');
  const anchor = 'care se întregesc la 1 leu (RON).';
  expect(oldHtml.split(anchor).length).toBe(2);
  writeFileSync(
    newFile,
    oldHtml.replace(anchor, `${anchor}<span>Valoarea se modifică la 2 lei.</span>`),
  );
  expect(diffSource({ sourceId: source.id, oldRef: oldFile, newRef: oldFile }).exitCode).toBe(0);
  const result = diffSource({ sourceId: source.id, oldRef: oldFile, newRef: newFile });
  expect(result.exitCode).toBe(1);
  const clause = result.clauses.find((item) => item.clause === 'OUG59/2005:art.1(1)');
  expect(clause).toMatchObject({ status: 'changed' });
  // The span joins the sentence to the anchor's last word once its markup is stripped.
  expect(clause?.diff).toContain('{+(RON).Valoarea se modifică la 2 lei.+}');
  expect(sha256(readFileSync(located.path))).toBe(source.snapshots[0]!.sha256);
});

test('unanchored is counted apart, strict fails, and withdrawn-only clauses are excluded', () => {
  const dir = makeTempRoot();
  const oldFile = path.join(dir, 'old.html');
  const newFile = path.join(dir, 'new.html');
  const text =
    '<p>Art. 1. Textul ramane nemodificat.</p><p>Art. 2. Cota este 21% asupra baza.</p><p>Art. 3. Paragraful va fi eliminat.</p><p>Art. 4. Valoare veche.</p>';
  writeFileSync(oldFile, text);
  writeFileSync(newFile, text.replace('Valoare veche.', 'Valoare nouă.'));
  const sources: LegalSource[] = [
    {
      id: 'TEST/Act',
      kind: 'act',
      title: 'Synthetic Act',
      issuer: 'Test',
      publication: null,
      urls: [],
      fetch: false,
      snapshots: [],
    },
  ];
  const register = new ParameterRegister(syntheticDefinitions, [
    ...syntheticVersions,
    {
      ...syntheticVersions[0]!,
      id: 'ro.test.unchanged/2025-01-01',
      from: parseLocalDate('2025-01-01'),
      to: parseLocalDate('2025-12-31'),
      withdrawn: true,
      clauses: ['TEST/Act:art.4'],
    },
  ]);
  const { 'TEST/Act:art.2': omitted, ...anchors } = syntheticAnchors;
  expect(omitted).toBeDefined();
  const overrides = {
    sources,
    register,
    specs: syntheticSpecs,
    anchors: { ...anchors, 'TEST/Act:art.4': [{ from: 'Art. 4.', to: '.' }] },
    clauseOf: (id: string) =>
      id === 'TEST/Act:art.4'
        ? { ...syntheticClauses['TEST/Act:art.1']!, id }
        : syntheticClauses[id],
  };
  const result = diffSource({
    ...overrides,
    sourceId: 'TEST/Act',
    oldRef: oldFile,
    newRef: newFile,
  });
  expect(result.exitCode).toBe(0);
  expect(result.clauses.find((item) => item.clause === 'TEST/Act:art.2')?.status).toBe(
    'unanchored',
  );
  expect(result.clauses.some((item) => item.clause === 'TEST/Act:art.4')).toBe(false);
  expect(formatSourceDiff(result)).toContain('1 unanchored');
  expect(runCli(['--strict', 'TEST/Act', oldFile, newFile], overrides)).toBe(1);
});

test('appended text is changed through both snapshot reference paths on a synthetic copy', () => {
  const dir = makeTempRoot();
  const actDir = path.join(dir, 'TEST_Act');
  mkdirSync(actDir);
  const old = '<p>Art. 1. Textul ramane nemodificat.</p><p>(2) Text vecin.</p>';
  const next = old.replace(
    'nemodificat.',
    'nemodificat.<span>Valoarea se modifică la 2 lei.</span>',
  );
  const oldFile = path.join(actDir, 'Act.htm');
  const newFile = path.join(actDir, `Act.htm.${sha256(next).slice(0, 12)}`);
  writeFileSync(oldFile, old);
  writeFileSync(newFile, next);
  const source: LegalSource = {
    id: 'TEST/Act',
    kind: 'act',
    title: 'Synthetic Act',
    issuer: 'Test',
    publication: null,
    urls: ['https://example.test/Act.htm'],
    fetch: false,
    snapshots: [
      {
        url: 'https://example.test/Act.htm',
        sha256: sha256(old),
        retrievedOn: '2026-11-01',
        mediaType: 'text/html',
      },
    ],
  };
  for (const [oldRef, newRef] of [
    [oldFile, newFile],
    [sha256(old), sha256(next).slice(0, 12)],
  ]) {
    const result = diffSource({
      sourceId: source.id,
      oldRef: oldRef!,
      newRef: newRef!,
      root: dir,
      sources: [source],
      register: new ParameterRegister(syntheticDefinitions, [syntheticVersions[0]!]),
      specs: [],
      anchors: syntheticAnchors,
      clauseOf: (id) => syntheticClauses[id],
    });
    expect(result.exitCode).toBe(1);
    expect(result.clauses[0]?.status).toBe('changed');
  }
});
