import { describe, expect, test } from 'bun:test';
import { sourceSubject, statedKindIds, statedKinds, type StatedKind } from 'xfactura-core/ro/pit';
import {
  coefficientInput,
  coefficientProblem,
  entriesOf,
  entryKinds,
  entrySlots,
  factAbout,
  factKindOf,
  factSubject,
  lastRemoved,
  noneAnswers,
  noneLabels,
  normProblem,
  percentInput,
  rateInput,
  removable,
  replacedBy,
  singleEntry,
  slotLabel,
  withEntry,
  withLosses,
  withoutEntry,
  type EntryKind,
  type FactEntry,
} from '../../components/accounting/pit-facts';
import { questionLabels } from '../../components/accounting/question-schema';

const [source, other, member, document, second] = [1, 2, 3, 4, 5].map(
  (digit) => `00000000-0000-4000-8000-00000000000${digit}`,
) as [string, string, string, string, string];

test('percents and rates are read with a Romanian comma, and nothing else', () => {
  expect(percentInput('33,5 %')).toBe('33.5');
  expect(percentInput('100')).toBe('100');
  expect(percentInput('100,00')).toBe('100.00');
  for (const text of ['101', '100,5', '05', '00', '-1', '1,234', '']) {
    expect(percentInput(text)).toBeNull();
  }
  expect(rateInput('5,0415')).toBe('5.0415');
  expect(rateInput('5')).toBeNull();
});

test('a coefficient is below 100 and stands beside its criterion', () => {
  expect(coefficientInput('12,5%')).toBe('12.5');
  expect(coefficientInput('0')).toBe('0');
  for (const text of ['05', '00', '100', '100,00', '12,345', 'zece', ''])
    expect(coefficientInput(text)).toBeNull();
  expect(coefficientProblem('majorare', '', '')).toBeNull();
  expect(coefficientProblem('majorare', '10', '01')).toBeNull();
  expect(coefficientProblem('majorare', '05', '01')).toContain('procentul majorării');
  expect(coefficientProblem('reducere', '10', '')).toBe('Alege criteriul reducerii.');
  expect(coefficientProblem('reducere', '', '02')).toBe('Completează procentul reducerii.');
});

test('a norm is not set after its year, and a minimum wage is an amount', () => {
  expect(normProblem(2025, '', '')).toBeNull();
  expect(normProblem(2025, '2025-12-31', '4050.00')).toBeNull();
  expect(normProblem(2025, '2026-01-01', '')).toContain('2025');
  expect(normProblem(2025, '', '0.00')).toContain('Salariul minim');
});

/** One of each entry, as the forms state it. */
const samples: Record<EntryKind, FactEntry> = {
  norm: {
    kind: 'norm',
    value: {
      norm: '50000.00',
      increasePercent: '10',
      increaseCriterion: '01',
      setOn: '2024-12-10',
      minimumWage: { amount: '3700.00', evidenceId: second },
      evidenceId: document,
    },
  },
  gross: { kind: 'gross', value: { amount: '90000.00', evidenceId: document } },
  rate: { kind: 'rate', value: { rate: '5.0415', evidenceId: document } },
  loss: { kind: 'loss', value: { year: 2023, amount: '10000.00' }, evidenceId: document },
  noLoss: { kind: 'noLoss', evidenceId: document },
  adjustment: {
    kind: 'adjustment',
    value: {
      sourceId: source,
      kind: 'in_kind',
      amount: '5.00',
      description: 'Marfă primită',
      evidenceId: document,
    },
  },
  account: { kind: 'account', value: { match: '704', sourceId: source }, evidenceId: document },
  shared: {
    kind: 'shared',
    value: {
      match: '626',
      key: {
        kind: 'fixed',
        shares: [
          { sourceId: source, percent: '60' },
          { sourceId: other, percent: '40' },
        ],
      },
      evidenceId: document,
    },
  },
  declared: {
    kind: 'declared',
    value: {
      kind: 'intellectual_property',
      amount: '100.00',
      cassWithheld: '0',
      taxSettled: true,
      description: 'Un curs',
      evidenceId: document,
    },
    status: { salaries: true, pension: false },
  },
  other: { kind: 'other', value: { amount: '7.00', evidenceId: document } },
  choices: { kind: 'choices', value: { casIncome: '60000.00', cassOption: { situation: 'B' } } },
  member: {
    kind: 'member',
    value: { casStatus: 'liable', casOption: false, cassException: 'none', casIncome: '9.00' },
  },
};
const taken = (kind: StatedKind, value: unknown) =>
  statedKinds[kind].answer({}).safeParse(value).success;

describe('every fact of a year', () => {
  test('has a name, and its forms state answers the engine takes and reads back the same', () => {
    for (const kind of statedKindIds) {
      expect([kind, questionLabels[kind]]).not.toContain(undefined);
      for (const entry of entryKinds[kind]) {
        expect(factKindOf(entry)).toBe(kind);
        const value = withEntry(kind, null, samples[entry]);
        expect([entry, taken(kind, value)]).toEqual([entry, true]);
        expect(entriesOf(kind, value)).toEqual([samples[entry]]);
      }
    }
  });
  test('is about a year, an activity or a member, spelled as the engine does', () => {
    const about = {
      kind: 'pit.losses',
      year: 2024,
      sourceId: source,
      partyId: member,
    } as const;
    expect<object>(factSubject(about)).toEqual(sourceSubject(2024, source, member));
    for (const kind of statedKindIds)
      expect(statedKinds[kind].subjects).toContain(
        factSubject({ kind, year: 2025, sourceId: null, partyId: null }).kind as never,
      );
    expect(factAbout({ kind: 'pit.losses', subject: factSubject(about) })).toEqual(about);
    expect(factAbout({ kind: 'pit.car', subject: { kind: 'vehicle', id: 'x' } })).toBeNull();
    expect(factAbout({ kind: 'pit.norm', subject: { kind: 'year', id: 'x' } })).toBeNull();
  });
  test('that there is none of is an answer too', () => {
    for (const [kind, none] of Object.entries(noneAnswers)) {
      expect(taken(kind as StatedKind, none.value)).toBe(true);
      expect(entriesOf(kind as StatedKind, none.value)).toEqual([]);
      expect(noneLabels[kind as StatedKind]).toBeTruthy();
    }
  });
});

describe('an entry', () => {
  const loss = (year: number, amount: string, evidenceId = document): FactEntry => ({
    kind: 'loss',
    value: { year, amount },
    evidenceId,
  });
  const losses = withEntry(
    'pit.losses',
    withEntry('pit.losses', null, loss(2022, '1.00')),
    loss(2023, '2.00', second),
  );
  test('joins the others, or takes the place of the one about the same thing', () => {
    expect(losses).toEqual({
      losses: [
        { year: 2022, amount: '1.00' },
        { year: 2023, amount: '2.00' },
      ],
      evidenceId: second,
    });
    expect(withEntry('pit.losses', losses, loss(2022, '3.00'))).toMatchObject({
      losses: [
        { year: 2023, amount: '2.00' },
        { year: 2022, amount: '3.00' },
      ],
    });
    // An account is one activity's or shared, never both.
    const shared = withEntry(
      'pit.attribution',
      withEntry('pit.attribution', null, samples.account),
      {
        kind: 'shared',
        value: { match: '704', key: { kind: 'gross' }, evidenceId: second },
      },
    );
    expect(shared).toMatchObject({
      accounts: [],
      shared: [{ match: '704' }],
      evidenceId: document,
    });
    expect(withEntry('pit.losses', losses, samples.noLoss)).toEqual({
      losses: [],
      evidenceId: document,
    });
  });
  test('is corrected in its place, unless someone changed it in between', () => {
    expect(withEntry('pit.losses', losses, loss(2021, '9.00'), loss(2022, '1.00', second))).toEqual(
      {
        losses: [
          { year: 2021, amount: '9.00' },
          { year: 2023, amount: '2.00' },
        ],
        evidenceId: document,
      },
    );
    expect(
      withEntry('pit.losses', losses, loss(2021, '9.00'), loss(2022, '7.00', second)),
    ).toBeNull();
    expect(withEntry('pit.norm', null, samples.norm, samples.norm)).toBeNull();
  });
  test('says what it takes the place of before it does', () => {
    const [first, last] = [loss(2022, '1.00', second), loss(2023, '2.00', second)];
    expect(replacedBy('pit.losses', null, first)).toEqual([]);
    expect(replacedBy('pit.losses', losses, loss(2021, '9.00'))).toEqual([]);
    expect(replacedBy('pit.losses', losses, loss(2022, '9.00'))).toEqual([first]);
    // A correction in its own place replaces nothing else; moved onto another year, that one goes.
    expect(replacedBy('pit.losses', losses, loss(2022, '9.00'), first)).toEqual([]);
    expect(replacedBy('pit.losses', losses, loss(2023, '9.00'), first)).toEqual([last]);
    const other = (amount: string): FactEntry => ({
      kind: 'other',
      value: { amount, evidenceId: document },
    });
    const income = withEntry('pit.income', null, other('10000.00'));
    expect(replacedBy('pit.income', income, other('5000.00'))).toEqual([other('10000.00')]);
    expect(replacedBy('pit.income', income, samples.declared)).toEqual([]);
    const accounts = withEntry('pit.attribution', null, samples.account);
    expect(
      replacedBy('pit.attribution', accounts, {
        kind: 'shared',
        value: { match: '704', key: { kind: 'gross' }, evidenceId: second },
      }),
    ).toEqual([samples.account]);
  });
  test('of losses takes along those of the books the list does not name', () => {
    const books = [
      { year: 2023, amount: '7.00' },
      { year: 2024, amount: '8.00' },
    ];
    const value = withLosses(losses, books, document);
    expect(value).toEqual({
      losses: [
        { year: 2022, amount: '1.00' },
        { year: 2023, amount: '2.00' },
        { year: 2024, amount: '8.00' },
      ],
      evidenceId: document,
    });
    expect(taken('pit.losses', value)).toBe(true);
  });
  test('that is the last says what stays recorded without it', () => {
    expect(lastRemoved('pit.losses', 2024)).toContain(
      'la sfârșitul anului 2024 nu mai era nicio pierdere de recuperat',
    );
    for (const kind of ['pit.adjustments', 'pit.income', 'pit.choices'] as const)
      expect(lastRemoved(kind, 2025)).toContain('nu mai apare niciun avertisment');
    for (const kind of statedKindIds)
      if (entryKinds[kind].some(removable))
        expect(lastRemoved(kind, 2025)).not.toContain('undefined');
  });
  test('taken out leaves the others, and an answer the engine takes', () => {
    const without = withoutEntry('pit.losses', losses, loss(2022, '1.00', second));
    expect(without).toEqual({ losses: [{ year: 2023, amount: '2.00' }], evidenceId: second });
    expect(withoutEntry('pit.losses', without, loss(2022, '1.00', second))).toBeNull();
    for (const kind of statedKindIds)
      for (const entry of entryKinds[kind].filter(removable)) {
        const value = withoutEntry(kind, withEntry(kind, null, samples[entry]), samples[entry]);
        expect([entry, taken(kind, value)]).toEqual([entry, true]);
      }
  });
  test('of intellectual property says once whether there were salaries or a pension', () => {
    const declared = samples.declared as Extract<FactEntry, { kind: 'declared' }>;
    const again: FactEntry = {
      ...declared,
      value: { ...declared.value, description: 'Alt curs' },
      status: { salaries: false, pension: true },
    };
    const income = withEntry('pit.income', withEntry('pit.income', null, declared), again);
    expect(income).toMatchObject({ status: { salaries: false, pension: true } });
    expect(entriesOf('pit.income', income).map((entry) => 'status' in entry)).toEqual([true, true]);
    const rent: FactEntry = { kind: 'declared', value: { ...declared.value, kind: 'rent' } };
    expect(withEntry('pit.income', null, rent)).not.toHaveProperty('status');
  });
});

test('a year’s register offers only what can apply to it, each for its own year', () => {
  const kinds = (...args: Parameters<typeof entrySlots>) =>
    entrySlots(...args).map(({ kind }) => kind);
  expect(kinds('pfa', 2025, 1, false)).not.toContain('norm');
  expect(kinds('pfa', 2025, 1, false)).not.toContain('shared');
  expect(kinds('pfa', 2025, 2, true)).toEqual(expect.arrayContaining(['norm', 'shared', 'gross']));
  expect(kinds('pfa', 2025, 1, false)).not.toContain('member');
  expect(kinds('if', 2025, 1, false)).toContain('member');
  expect(kinds('if', 2025, 1, false)).not.toContain('declared');
  // The losses to recover are those left at the end of the year before.
  const slots = entrySlots('pfa', 2025, 1, true);
  expect(slots.find(({ kind }) => kind === 'loss')?.year).toBe(2024);
  expect(slots.filter(({ kind }) => kind === 'rate').map(slotLabel)).toEqual([
    'Cursul mediu BNR 2025',
    'Cursul mediu BNR 2024',
  ]);
  for (const kind of ['norm', 'rate', 'gross', 'member'] as const)
    expect([singleEntry(factKindOf(kind)), removable(kind)]).toEqual([true, false]);
});
