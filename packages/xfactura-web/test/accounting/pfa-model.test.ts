import { describe, expect, test } from 'bun:test';
import {
  agreementOn,
  axisFits,
  compareD212,
  d212Summary,
  formOf,
  issuesByWeight,
  issueStep,
  memberName,
  namesakesAmong,
  ownerMoneyChoices,
  ownerOpen,
  askingNotices,
  previewNotices,
  problemQuestions,
  questionInPlace,
  sameName,
} from '../../components/accounting/pfa-model';
import { registerTabs } from '../../components/accounting/registers';

const fact = (value: string | null, impliedDefault: string | null = null) => ({
  items: [
    {
      axis: 'entity.form',
      current: value ? { value } : null,
      impliedDefault: impliedDefault ? { value: impliedDefault } : null,
    },
  ],
});

test('the legal form is the profile’s, else a company', () => {
  expect(formOf(fact('if'))).toBe('if');
  expect(formOf(fact(null, 'srl'))).toBe('srl');
  expect(formOf({})).toBe('srl');
});

test('the setup asks each form only what it has', () => {
  expect(axisFits('income_tax', 'pfa')).toBe(false);
  expect(axisFits('income_tax', 'srl')).toBe(true);
  expect(axisFits('cas.status', 'ii')).toBe(true);
  expect(axisFits('cas.status', 'if')).toBe(false);
  // The calendar holds a D112 for each month until the employer question is answered.
  expect(axisFits('employer', 'if')).toBe(true);
});

test('single-entry books show their own registers and never a balance', () => {
  const ids = (form: 'srl' | 'pfa' | 'if') =>
    registerTabs(() => true, null, form).items.map((item) => item.id);
  expect(ids('pfa').slice(0, 3)).toEqual(['incasari', 'fiscal', 'inventar-pfa']);
  expect(ids('pfa')).not.toContain('balanta');
  expect(ids('pfa')).toContain('salarii');
  expect(ids('if')).not.toContain('salarii');
  expect(ids('srl')).toContain('balanta');
  expect(ids('srl')).not.toContain('incasari');
  expect(registerTabs(() => true, 'balanta', 'pfa').active).toBe('incasari');
  // Neither set while the form is not known.
  expect(registerTabs(() => true, 'balanta', null).items).toEqual([]);
  expect(registerTabs(() => true, 'balanta', null).active).toBeNull();
});

test('one name written two ways is a reason to ask', () => {
  expect(sameName('Popescu Ion', 'ION  POPESCU')).toBe(true);
  expect(sameName('Ștefan Ana-Maria', 'stefan maria ana')).toBe(true);
  expect(sameName('Popescu Ion', 'Popescu Ioan')).toBe(false);
  expect(sameName('', '')).toBe(false);
  const people = ['Popescu Ion', 'Ana Pop', 'POPESCU ION'].map((name, index) => ({
    id: String(index),
    name,
  }));
  expect([...namesakesAmong(people)]).toEqual(['0', '2']);
});

test('the agreement in force is the latest one that applies by the day', () => {
  const agreement = (version: number, effectiveFrom: string) => ({
    version,
    effectiveFrom,
    effectiveTo: null,
    evidenceId: 'e',
    members: [],
  });
  const all = [agreement(2, '2026-07-01'), agreement(1, '2025-01-01')];
  expect(agreementOn(all, '2026-06-30')?.version).toBe(1);
  expect(agreementOn(all, '2026-12-31')?.version).toBe(2);
  expect(agreementOn([], '2026-12-31')).toBeNull();
});

describe('the step that ends an issue', () => {
  const question = {
    kind: 'pit.asset',
    subject: { kind: 'entry', id: 'entry' },
    params: { account: '604' },
  };
  test('is the engine’s own question when it names one', () => {
    expect(issueStep({ code: 'PIT_ASSET_EXPENSE', message: '', details: { question } })).toEqual({
      kind: 'ask',
      question,
    });
  });
  test('is the form of a fact of the year, with the minimum wage when that is missing', () => {
    const norm = { kind: 'pit.norm', subject: { kind: 'sourceYear', id: '2025/s' }, params: {} };
    const step = (code: string) => issueStep({ code, message: '', details: { question: norm } });
    expect(step('PIT_NORM_MISSING')).toEqual({ kind: 'fact', question: norm, wage: false });
    expect(step('PIT_NORM_WAGE')).toEqual({ kind: 'fact', question: norm, wage: true });
  });
  test('is an adjustment, an asset, an entry or a screen, else none', () => {
    const step = (code: string, more = {}) => issueStep({ code, message: '', ...more });
    expect(step('PIT_LAND_SOLD')).toEqual({ kind: 'adjustment' });
    expect(step('PIT_ASSET_FISCAL', { details: { assetId: 'a' } })).toEqual({
      kind: 'asset',
      assetId: 'a',
    });
    expect(step('PFA_NATURE_MISSING', { entryId: 'e' })).toEqual({ kind: 'entry', entryId: 'e' });
    expect(step('CAS_STATUS_UNSTATED')).toEqual({ kind: 'section', section: 'settings' });
    expect(step('PIT_CAR_LIMIT')).toBeNull();
  });
  test('what blocks the year comes first', () => {
    const issues = [
      { code: 'A', severity: 'info', message: '' },
      { code: 'B', severity: 'block', message: '' },
    ];
    expect(issuesByWeight(issues).map((issue) => issue.code)).toEqual(['B', 'A']);
  });
});

test('two versions of a D212 are compared figure by figure', () => {
  const prepared = (tax: string, partyId?: string) =>
    d212Summary({
      steps: [
        {
          state: 'prepared',
          detail: JSON.stringify({
            validator: null,
            net: '60000.00',
            tax,
            member: partyId ? { partyId } : null,
            notes: [{ code: 'N', message: 'Notă' }],
          }),
        },
      ],
    })!;
  expect(prepared('1.00', 'p').partyId).toBe('p');
  expect(prepared('1.00').validator).toBe(false);
  expect(prepared('1.00').notes).toEqual([{ code: 'N', message: 'Notă' }]);
  const rows = compareD212(prepared('3185.00'), prepared('4185.00'));
  expect(rows.map((row) => [row.key, row.changed])).toEqual([
    ['net', false],
    ['tax', true],
  ]);
  expect(compareD212(prepared('1.00'), null).some((row) => row.changed)).toBe(false);
  expect(d212Summary({ steps: [{ state: 'prepared', detail: 'nu e JSON' }] })).toBeNull();
});

test('CASS on other income is listed where the engine gives it, and said to be missing elsewhere', () => {
  const prepared = (more: object) =>
    d212Summary({
      steps: [{ state: 'prepared', detail: JSON.stringify({ cass: '1.00', ...more }) }],
    })!;
  const declared = [{ kind: 'rent', amount: '30000.00' }];
  const given = prepared({ declared, cassOther: '2430.00' });
  const missing = prepared({ declared });
  expect(given.unlisted).not.toContain('cassOther');
  expect(missing.unlisted).toContain('cassOther');
  expect(prepared({ declared: [] }).unlisted).toEqual([]);
  expect(compareD212(given, null).find((row) => row.key === 'cassOther')).toMatchObject({
    label: 'CASS pentru alte venituri',
    after: '2430.00',
  });
  expect(compareD212(missing, null).some((row) => row.key === 'cassOther')).toBe(false);
  // Not listed before is not a change; not declared before is one.
  const changed = (earlier: typeof given) =>
    compareD212(given, earlier).find((row) => row.key === 'cassOther')?.changed;
  expect(changed(missing)).toBe(false);
  expect(changed(prepared({ declared: [] }))).toBe(true);
});

test('the CASS of other income is shown due, withheld, to pay and to recover', () => {
  const prepared = (more: object) =>
    d212Summary({
      steps: [
        {
          state: 'prepared',
          detail: JSON.stringify({ declared: [{ kind: 'rent' }], cassOther: '2430.00', ...more }),
        },
      ],
    })!;
  const rows = compareD212(
    prepared({
      cassOtherWithheld: '1000.00',
      cassOtherToPay: '1430.00',
      cassOtherToRecover: '0.00',
    }),
    prepared({ cassOtherWithheld: '900.00', cassOtherToPay: '1530.00' }),
  );
  expect(rows.map((row) => [row.key, row.after, row.changed])).toEqual([
    ['cassOther', '2430.00', false],
    ['cassOtherWithheld', '1000.00', true],
    ['cassOtherToPay', '1430.00', true],
    // The earlier summary was written before this figure was kept.
    ['cassOtherToRecover', '0.00', false],
  ]);
});

test('a figure withheld from this person is said to be hidden, and never compared', () => {
  const prepared = (more: object) =>
    d212Summary({
      steps: [{ state: 'prepared', detail: JSON.stringify({ net: '60000.00', ...more }) }],
    })!;
  const hidden = prepared({
    redacted: true,
    declared: [],
    cas: null,
    cass: null,
    tax: null,
    cassOption: null,
    cassOther: '2430.00',
    cassOtherWithheld: null,
    cassOtherToPay: null,
    cassOtherToRecover: null,
  });
  const open = prepared({ cas: '1.00', cass: '2.00', tax: '3.00', declared: [] });
  const rows = compareD212(hidden, open);
  const row = (key: string) => rows.find((item) => item.key === key);
  for (const key of ['cas', 'cass', 'tax'])
    expect(row(key)).toMatchObject({ after: 'ascuns', changed: false });
  for (const key of ['cassOtherWithheld', 'cassOtherToPay', 'cassOtherToRecover'])
    expect(row(key)?.after).toBe('ascuns');
  expect(row('net')).toMatchObject({ after: '60000.00', changed: false });
  // Whether there was an option, or other income, is withheld too: the engine says neither.
  expect(row('cassOption')?.after).toBe('ascuns');
  const nothing = prepared({ redacted: true, cas: null, cass: null, tax: null, declared: [] });
  const labels = compareD212(nothing, null).map((item) => [item.label, item.after]);
  expect(labels).toContainEqual(['CASS pentru alte venituri', 'ascuns']);
  expect(labels).toContainEqual(['CASS de recuperat pentru alte venituri', 'ascuns']);
  // With the option alone withheld, the contributions are read as they are.
  const option = compareD212(
    prepared({ redacted: true, cas: '1.00', cass: '2.00', tax: '3.00', cassOption: null }),
    null,
  );
  expect(option.map((item) => [item.key, item.after])).toEqual([
    ['net', '60000.00'],
    ['tax', '3.00'],
    ['cas', '1.00'],
    ['cass', '2.00'],
    ['cassOption', 'ascuns'],
  ]);
  expect(compareD212(open, hidden).some((item) => item.key === 'tax' && item.changed)).toBe(false);
});

test('a member whose name is withheld is told apart by their place', () => {
  expect(memberName('Ionescu Ana', 0)).toBe('Ionescu Ana');
  expect(memberName(null, 1)).toBe('Membrul 2 (nume ascuns)');
});

test('the notices of an authorization come apart, each with its question', () => {
  const question = {
    kind: 'pit.income',
    subject: { kind: 'year', id: '2024' },
    params: {},
  };
  const { notices, rest } = previewNotices({
    findings: [],
    notices: [
      {
        code: 'D212_UNSTATED',
        severity: 'info',
        message: 'Nimeni nu a spus',
        details: { question },
      },
      { code: 'X', message: 'Fără întrebare' },
    ],
  });
  expect(notices).toEqual([
    { message: 'Nimeni nu a spus', question },
    { message: 'Fără întrebare', question: null },
  ]);
  expect(rest).toEqual({ findings: [] });
  // What stops the authorization and is among the notices is shown once.
  const said = { code: 'X', message: 'Fără întrebare' };
  const other = { code: 'STALE', message: 'Altceva' };
  expect(previewNotices({ findings: [said, other], notices: [said] }).rest).toEqual({
    findings: [other],
  });
  expect(previewNotices({ findings: [said], notices: [said] }).rest).toEqual({});
  expect(previewNotices(null)).toEqual({ notices: [], rest: null });
});

test('a VAT return filed outside is asked about beside the refusal and the notice that name it', () => {
  const question = {
    kind: 'obligation.filed',
    subject: { kind: 'obligation', id: 'D300/2025-12' },
    params: { kind: 'D300', period: '2025-12' },
  };
  const problem = { code: 'OPENING_VAT_UNITEMIZED', message: 'Text', details: { question } };
  expect(problemQuestions({ problems: [problem, problem, { code: 'X' }] })).toEqual([question]);
  expect(problemQuestions(null)).toEqual([]);
  // A decision's payment has fields of its own on the form.
  expect(questionInPlace({ question: { ...question, kind: 'vat.decision' } })).toBeNull();
  const detail = JSON.stringify({ notices: [problem, { code: 'Y', message: 'Alt text' }] });
  expect(askingNotices({ steps: [{ state: 'prepared', detail }] })).toEqual([
    { message: 'Text', question },
  ]);
  expect(askingNotices({ steps: [{ state: 'prepared', detail: 'x' }] })).toEqual([]);
});

test('the owner’s money opens 4551, with a purpose only for what the business paid for them', () => {
  expect(ownerMoneyChoices(true)).toEqual(['contribution']);
  expect(ownerOpen('withdrawal', 'p', '5.00')).toEqual({
    account: '4551',
    partyId: 'p',
    amount: '5.00',
  });
  expect(ownerOpen('own_contributions', 'p', '5.00')).toMatchObject({
    purpose: 'own_contributions',
  });
});
