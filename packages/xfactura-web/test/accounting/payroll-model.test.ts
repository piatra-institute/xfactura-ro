/// <reference types="bun" />
import { describe, expect, test } from 'bun:test';
import { runInput } from '../../../xfactura-api/source/engine/modules/payroll';
import type { ProposalRead } from '../../components/accounting/effect-view';
import {
  bookingStep,
  draftKeys,
  draftOf,
  emptyBenefit,
  emptyCertificate,
  emptyEntry,
  entryOf,
  entryProblems,
  issueStep,
  monthState,
  principalOf,
  roundName,
  runStatus,
  said,
  termsIn,
  withHeldCnps,
  withoutCnp,
  type Absence,
  type Benefit,
  type Contract,
  type EntryDraft,
  type Run,
  type RunEntry,
  type Terms,
} from '../../components/accounting/payroll-model';
import type { BookedEntry } from '../../components/accounting/posting-model';

const uuid = (last: number) => `7d1f6f7e-9d5c-4c6a-8f55-0b8a3c0d9e${String(last).padStart(2, '0')}`;
const ana = uuid(1);
const dan = uuid(2);
const contractId = uuid(3);
const evidenceId = uuid(4);

const terms = (given: Partial<Terms>): Terms => ({
  seq: 1,
  employeeId: ana,
  number: '1',
  startDate: '2026-02-01',
  endDate: null,
  effectiveFrom: '2026-02-01',
  baseSalary: '5000.00',
  dailyHours: 8,
  mainJob: true,
  occupation: '251201',
  dependents: 0,
  childrenInSchool: 0,
  unionDues: '0.00',
  minimumExemption: null,
  kind: 'employment',
  ...given,
});

describe('the contracts a month pays', () => {
  const versions = [
    terms({}),
    terms({ seq: 2, effectiveFrom: '2026-09-15', baseSalary: '6000.00', endDate: '2026-11-10' }),
  ];
  test('by the last version in force in the month, while the contract runs', () => {
    expect(termsIn({ versions }, '2026-01')).toBeNull();
    expect(termsIn({ versions }, '2026-08')!.baseSalary).toBe('5000.00');
    expect(termsIn({ versions }, '2026-09')!.baseSalary).toBe('6000.00');
    expect(termsIn({ versions }, '2026-11')!.seq).toBe(2);
    expect(termsIn({ versions }, '2026-12')).toBeNull();
  });
  test('certificates and benefits go on the contract of the main job', () => {
    const contract = (id: string) => ({ contractId: id }) as Contract;
    const active = [
      { contract: contract('a'), terms: terms({ mainJob: false }) },
      { contract: contract('b'), terms: terms({}) },
    ];
    expect(principalOf(active, ana)).toBe('b');
    expect(principalOf(active, dan)).toBeNull();
  });
});

describe('what people said of a month', () => {
  test('an employee’s own answer speaks for them beside the company’s', () => {
    const row = (employeeId: string, from: string): Absence => ({
      employeeId,
      kind: 'unpaid',
      from,
      to: '2026-10-30',
    });
    const own = {
      subject: { kind: 'employee', id: ana },
      at: '2026-11-02T09:00:00.000Z',
      rows: [row(ana, '2026-10-05')],
    };
    const everybody = {
      subject: { kind: 'company', id: 'c' },
      at: '2026-11-01T09:00:00.000Z',
      rows: [row(ana, '2026-10-26'), row(dan, '2026-10-28')],
    };
    for (const answers of [
      [own, everybody],
      [everybody, own],
    ])
      expect(
        said(answers, [ana, dan])
          .rows.map(({ from }) => from)
          .sort(),
      ).toEqual(['2026-10-05', '2026-10-28']);
    expect(said([{ ...own, rows: [] }, everybody], [ana, dan]).rows).toHaveLength(1);
    // Named by a later answer about the company, they are absent as it says; not named, their own holds.
    const later = { ...everybody, at: '2026-11-03T09:00:00.000Z' };
    const from = (answers: (typeof own)[]) =>
      said(answers, [ana, dan])
        .rows.map((one) => one.from)
        .sort();
    expect(from([{ ...own, rows: [] }, later])).toEqual(['2026-10-26', '2026-10-28']);
    expect(from([own, { ...later, rows: [] }])).toEqual(['2026-10-05']);
  });
  const absence: Absence = {
    employeeId: ana,
    kind: 'unpaid',
    from: '2026-10-05',
    to: '2026-10-06',
  };
  test('an answer about the company covers everybody, also when it says none', () => {
    const none = said(
      [{ subject: { kind: 'company', id: 'c' }, at: '2026-11-01T09:00:00.000Z', rows: [] }],
      [ana, dan],
    );
    expect(none).toEqual({ rows: [], complete: true, company: true });
  });
  test('answers about employees cover only them, and a row said twice counts once', () => {
    const one = {
      subject: { kind: 'employee', id: ana },
      at: '2026-11-01T09:00:00.000Z',
      rows: [absence],
    };
    expect(said([one], [ana, dan]).complete).toBe(false);
    const both = said(
      [
        one,
        {
          subject: { kind: 'employee', id: dan },
          at: '2026-11-01T09:00:00.000Z',
          rows: [{ ...absence }],
        },
      ],
      [ana, dan],
    );
    expect(both).toMatchObject({ complete: true, company: false });
    expect(both.rows).toHaveLength(1);
    expect(said([], []).complete).toBe(false);
  });
});

const medical: Absence = {
  employeeId: ana,
  kind: 'medical',
  from: '2026-10-12',
  to: '2026-10-16',
  code: '09',
  certificateEvidenceId: evidenceId,
};
const gift: Benefit = {
  employeeId: ana,
  kind: 'gift',
  description: 'Cadou de 1 iunie',
  value: '350.00',
  evidenceId,
};
const car: Benefit = { ...gift, kind: 'car', description: 'Autoturism', value: '90000.00' };
const keyOf = (row: Absence | Benefit) => draftKeys([row])[0]!;
const filled: EntryDraft = {
  ...emptyEntry,
  certificates: {
    [keyOf(medical)]: {
      ...emptyCertificate,
      series: ' CCMAA ',
      number: '123',
      issued: '2026-10-12',
      place: 'family_doctor',
      diagnosis: '465',
      hospitalized: 'no',
      careCnp: '5200101123457',
      // Of another code: not sent for this one.
      urgencyCode: '12',
      percent: '65',
    },
  },
  baseIncome: '30000.00',
  baseDays: 126,
  decisionEvidenceId: evidenceId,
  benefits: {
    [keyOf(gift)]: {
      ...emptyBenefit,
      occasion: 'june_1',
      recipient: 'child',
    },
    [keyOf(car)]: {
      ...emptyBenefit,
      valued: 'inputValue',
      passenger: 'yes',
      exclusiveBusiness: 'yes',
      mixed: 'yes',
      kmPersonal: 200,
      kmTotal: 1000,
    },
  },
};

describe('the entry a run takes', () => {
  test('a month that is the contract’s alone has none', () => {
    expect(entryOf(contractId, undefined, [], [])).toBeNull();
    expect(entryOf(contractId, emptyEntry, [], [])).toBeNull();
  });
  test('certificates, benefits and decisions travel as the engine takes them', () => {
    const entry = entryOf(contractId, filled, [medical], [gift, car]);
    const taken = runInput.safeParse({ month: '2026-10', entries: [entry] });
    expect(taken.error).toBeUndefined();
    expect(entry).toMatchObject({
      sickLeave: [{ series: 'CCMAA', code: '09', from: '2026-10-12', careCnp: '5200101123457' }],
      sickBase: { income: '30000.00', days: 126 },
      benefits: [
        { kind: 'gift', persons: [{ recipient: 'child', value: '350.00' }] },
        { kind: 'car', inputValue: '90000.00', km: { personal: 200, total: 1000 } },
      ],
      decided: { evidenceId, certificates: [{ series: 'CCMAA', number: '123', percent: '65' }] },
    });
    expect(JSON.stringify(entry)).not.toContain('urgencyCode');
  });
  test('every kind of benefit is one the engine takes', () => {
    for (const [benefit, facts] of [
      [{ ...gift, kind: 'housing' }, { conditions: 'yes' }],
      [{ ...gift, kind: 'insurance' }, { health: 'no' }],
      [{ ...gift, kind: 'other' }, { basis: 'Factura furnizorului' }],
      [car, { valued: 'rent', passenger: 'no', exclusiveBusiness: 'no', mixed: 'no' }],
    ] as [Benefit, object][]) {
      const draft = {
        ...emptyEntry,
        benefits: { [keyOf(benefit)]: { ...emptyBenefit, ...facts } },
      } as EntryDraft;
      const entry = entryOf(contractId, draft, [], [benefit]);
      expect(runInput.safeParse({ month: '2026-10', entries: [entry] }).error).toBeUndefined();
    }
  });
  test('days and amounts are sent as given', () => {
    const entry = entryOf(
      contractId,
      {
        ...emptyEntry,
        activeDays: 0,
        under26: 'no',
        items: [{ key: '1', kind: 'salary', amount: '2500.00', label: ' Salariu ' }],
      },
      [],
      [],
    );
    expect(entry).toEqual({
      contractId,
      activeDays: 0,
      under26: false,
      items: [{ kind: 'salary', amount: '2500.00', label: 'Salariu' }],
    });
  });
});

const messages = (...given: Parameters<typeof entryProblems>) =>
  entryProblems(...given).map(({ message }) => message);
describe('what a month still asks before it is computed', () => {
  test('nothing of a full month', () => {
    expect(messages(undefined, [], [], true)).toEqual([]);
  });
  test('the certificate, the benefit and the code an answer left out', () => {
    expect(messages(undefined, [medical], [gift], true)).toEqual([
      'Completați datele certificatului medical.',
      'Completați datele avantajului în natură.',
    ]);
    expect(messages(filled, [medical], [gift, car], true)).toEqual([]);
    // A row corrected in its answer keeps what was entered for it; another row has nothing yet.
    expect(messages(filled, [{ ...medical, to: '2026-10-15' }], [], true)).toEqual([]);
    expect(messages(filled, [{ ...medical, from: '2026-10-13' }], [], true)).toHaveLength(1);
    expect(messages(filled, [], [{ ...gift, value: '200.00' }], true)).toEqual([]);
    expect(messages(filled, [{ ...medical, code: undefined }], [], true)[0]).toContain(
      'codul de indemnizație',
    );
  });
  test('the days of an absence, on every contract of the employee', () => {
    const unpaid = { ...medical, kind: 'unpaid' as const };
    expect(messages(undefined, [unpaid], [], true)[0]).toContain('zilele active');
    expect(messages({ ...emptyEntry, activeDays: 17 }, [unpaid], [], true)).toEqual([]);
    expect(messages(undefined, [medical], [], false)[0]).toContain('celălalt contract');
    const other = { ...medical, kind: 'other' as const };
    expect(messages(undefined, [other], [], true)).toHaveLength(1);
    expect(messages({ ...emptyEntry, leaveDays: 3 }, [other], [], true)).toEqual([]);
    const free = { ...medical, kind: 'schedule' as const, days: 9 };
    expect(messages(undefined, [free], [], true)[0]).toContain('în afara programului');
    expect(messages({ ...emptyEntry, activeDays: 13 }, [free], [], true)).toEqual([]);
  });
  test('amounts that would replace the salary without naming it', () => {
    const bonus = { key: '1', kind: 'bonus', amount: '500.00', label: 'Primă' };
    const salary = { ...bonus, key: '2', kind: 'salary' };
    expect(messages({ ...emptyEntry, items: [bonus] }, [], [], true)[0]).toContain(
      'înlocuiesc salariul din contract',
    );
    expect(messages({ ...emptyEntry, items: [bonus, salary] }, [], [], true)).toEqual([]);
    expect(messages({ ...emptyEntry, leaveDays: 2, items: [salary] }, [], [], true)[0]).toContain(
      'indemnizația de concediu',
    );
  });
});

test('what is still to be entered is told from what cannot be right', () => {
  const bonus = { key: '1', kind: 'bonus', amount: '500.00', label: 'Primă' };
  expect(
    entryProblems({ ...emptyEntry, items: [bonus] }, [medical], [], true).map(({ kind }) => kind),
  ).toEqual(['missing', 'wrong']);
});

describe('a month started from an earlier computation', () => {
  test('sends the same data again, without what the engine does not give back', () => {
    const draft: EntryDraft = {
      ...filled,
      under26: 'no',
      items: [
        { key: '1', kind: 'salary', amount: '6000.00', label: 'Salariu' },
        { key: '2', kind: 'bonus', amount: '500.00', label: 'Primă' },
      ],
    };
    const sent = entryOf(contractId, draft, [medical], [gift, car])!;
    const kept = structuredClone(sent) as RunEntry;
    for (const certificate of kept.sickLeave ?? []) {
      delete (certificate as { diagnosis?: string }).diagnosis;
      delete (certificate as { careCnp?: string }).careCnp;
    }
    const found = draftOf(kept, [medical], [gift, car])!;
    expect(found.items.map(({ kind, amount }) => [kind, amount])).toEqual([
      ['salary', '6000.00'],
      ['bonus', '500.00'],
    ]);
    expect(messages(found, [medical], [gift, car], true)).toEqual([
      'Completați datele certificatului medical.',
    ]);
    const certificate = found.certificates[keyOf(medical)]!;
    certificate.diagnosis = '465';
    certificate.careCnp = '5200101123457';
    expect(entryOf(contractId, found, [medical], [gift, car])).toEqual(sent);
  });
  test('a month that was the contract’s alone starts empty', () => {
    expect(draftOf(null, [], [])).toBeNull();
  });
  test('a gift takes the value its answer has now', () => {
    const entry = entryOf(contractId, filled, [], [{ ...gift, value: '200.00' }]);
    expect(entry).toMatchObject({
      benefits: [{ persons: [{ recipient: 'child', value: '200.00' }] }],
    });
  });
});

test('two benefits said alike have forms of their own', () => {
  expect(new Set(draftKeys([gift, gift, car])).size).toBe(3);
});

test('a round is called by its correction', () => {
  expect([1, 2, 3].map(roundName)).toEqual(['statul inițial', 'corecția nr. 1', 'corecția nr. 2']);
});

test('each problem leads to the place that settles it', () => {
  expect(['PARTIAL_MONTH', 'SICK_BASE', 'YOUNG_TO_DECIDE'].map((code) => issueStep(code))).toEqual([
    'entry',
    'entry',
    'entry',
  ]);
  expect(['SICK_DATES', 'MANDATE_LEAVE'].map((code) => issueStep(code))).toEqual([
    'absences',
    'absences',
  ]);
  expect(issueStep('MANDATE_LEAVE', false)).toBe('entry');
  expect(issueStep('BENEFIT_EUR_RATE')).toBe('rates');
  expect(bookingStep(['RUN_TERMS'])).toBe('compute');
  expect(issueStep('BELOW_MINIMUM_WAGE')).toBe('contract');
  expect(issueStep('BENEFIT_CAR_REGIME')).toBe('profile');
  expect(['SICK_CODE', 'RULE_GAP'].map((code) => issueStep(code))).toEqual([null, null]);
  expect(bookingStep(['EMPLOYER'])).toBe('profile');
  expect(bookingStep([undefined, 'RUN_SUPERSEDED'])).toBe('compute');
  expect(bookingStep(['PERIOD'])).toBeNull();
});

test('a certificate’s CNP left empty is the one typed before', () => {
  const key = keyOf(medical);
  const emptied = (careCnp: string): EntryDraft => ({
    ...filled,
    certificates: { [key]: { ...filled.certificates[key]!, careCnp } },
  });
  expect(withHeldCnps(emptied(''), filled).certificates[key]!.careCnp).toBe('5200101123457');
  expect(withHeldCnps(emptied('1'), filled).certificates[key]!.careCnp).toBe('1');
  expect(withHeldCnps(emptied(''), undefined).certificates[key]!.careCnp).toBe('');
});

test('a CNP never stays in a message', () => {
  expect(withoutCnp('CNP 2900501123457 există deja.')).toBe('CNP ************* există deja.');
  expect(withoutCnp('Contul 12345678901234 rămâne.')).toBe('Contul 12345678901234 rămâne.');
});

describe('where a month stands', () => {
  const run = (id: string, round: number, given: Partial<Run> = {}): Run => ({
    id,
    month: '2026-10',
    round,
    corrects: null,
    workingDays: 22,
    state: 'prepared',
    issues: 0,
    lines: [],
    ...given,
  });
  const proposal = (runId: string, round: number, status: string, entryId?: string) =>
    ({
      id: `p-${runId}`,
      subject: `payroll:2026-10:${round}`,
      status,
      entry: entryId ? { id: entryId } : null,
      input: { runId },
    }) as unknown as ProposalRead;
  const entry = (id: string, reversed = false): BookedEntry => ({
    id,
    number: 1,
    date: '2026-10-31',
    reverses: null,
    reversedBy: reversed ? [{ entryId: `${id}-s`, number: 2, date: '2026-11-02' }] : [],
  });
  const old = run('r1', 1, { state: 'superseded' });

  test('a computation replaced before its booking leaves its proposal behind', () => {
    const state = monthState(
      '2026-10',
      [run('r2', 1), old, run('x', 1, { month: '2026-09' })],
      [proposal('r1', 1, 'evaluated')],
      [],
    );
    expect(state.current!.id).toBe('r2');
    expect(state.previous!.id).toBe('r1');
    expect(state.open).toEqual([]);
    expect(state.outdated.map(({ id }) => id)).toEqual(['p-r1']);
    expect(runStatus(old, state)).toBe('superseded');
    expect(runStatus(run('r2', 1), state)).toBe('computed');
    expect(runStatus(run('r2', 1, { issues: 1 }), state)).toBe('blocked');
  });
  test('a booked month is settled until it is computed again', () => {
    const first = run('r1', 1);
    const booked = [proposal('r1', 1, 'posted', 'e1')];
    const settled = monthState('2026-10', [first], booked, [entry('e1')]);
    expect(settled).toMatchObject({ settled: true, orphan: false });
    expect(runStatus(first, settled)).toBe('booked');
    const correction = run('r2', 2, { corrects: 'r1' });
    const again = monthState('2026-10', [correction, first], booked, [entry('e1')]);
    expect(again).toMatchObject({ settled: false, orphan: false });
    expect([again.current!.id, again.previous!.id]).toEqual(['r2', 'r1']);
    // Two made at one moment are told apart by their round, not by their place in the list.
    expect(monthState('2026-10', [first, correction], booked, [entry('e1')]).current!.id).toBe(
      'r2',
    );
    const both = monthState(
      '2026-10',
      [correction, first],
      [...booked, proposal('r2', 2, 'posted', 'e2')],
      [entry('e1'), entry('e2')],
    );
    expect(both.settled).toBe(true);
    expect([first, correction].map((one) => runStatus(one, both))).toEqual(['corrected', 'booked']);
  });
  test('a booking reversed no longer stands, nor does the correction made on it', () => {
    const posted = [proposal('r1', 1, 'posted', 'e1')];
    const state = monthState('2026-10', [run('r1', 1)], posted, [entry('e1', true)]);
    expect(state).toMatchObject({ booked: [], settled: false, orphan: false });
    const correction = monthState('2026-10', [run('r2', 2, { corrects: 'r1' })], posted, [
      entry('e1', true),
    ]);
    expect(correction.orphan).toBe(true);
  });
});
