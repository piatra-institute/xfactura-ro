import { describe, expect, test } from 'bun:test';
import {
  agreementOn,
  axisFits,
  clearSession,
  coefficientInput,
  coefficientProblem,
  compareD212,
  d212Summary,
  formOf,
  holderLinks,
  issuesByWeight,
  issueStep,
  itemKinds,
  namesakesAmong,
  ownerMoneyChoices,
  ownerOpen,
  percentInput,
  rateInput,
  refusedItems,
  registerInput,
  sameName,
  typedItems,
  withItem,
  type RegisterItem,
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

test('the partner confirmed as the holder is forgotten at sign-out', () => {
  const key = holderLinks.key('ana', 'firma');
  expect(holderLinks.read(key)).toBeNull();
  holderLinks.write(key, { name: 'Popescu Ion', partyId: 'p' });
  expect(holderLinks.read(key)?.partyId).toBe('p');
  expect(holderLinks.read(holderLinks.key('dan', 'firma'))).toBeNull();
  expect(holderLinks.read(holderLinks.key('ana', 'alta'))).toBeNull();
  clearSession();
  expect(holderLinks.read(key)).toBeNull();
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

describe('the facts typed for the fiscal register', () => {
  const loss = (id: string, year: number, amount: string): RegisterItem => ({
    id,
    kind: 'loss',
    sourceId: 's1',
    year,
    amount,
    evidenceId: 'e1',
  });
  test('take the engine’s shape, without the form’s own fields', () => {
    expect(registerInput([])).toEqual({});
    expect(
      registerInput([
        loss('a', 2023, '10.00'),
        {
          id: 'b',
          kind: 'adjustment',
          sourceId: 's1',
          adjustment: 'in_kind',
          amount: '5.00',
          description: 'Marfă primită',
          evidenceId: 'e2',
        },
        { id: 'c', kind: 'account', match: '704', sourceId: 's1', evidenceId: 'e3' },
        { id: 'd', kind: 'shared', match: '626', shares: null, evidenceId: 'e4' },
        { id: 'f', kind: 'casIncome', amount: '100000.00' },
      ]),
    ).toEqual({
      openingLosses: [{ sourceId: 's1', year: 2023, amount: '10.00', evidenceId: 'e1' }],
      adjustments: [
        {
          sourceId: 's1',
          kind: 'in_kind',
          amount: '5.00',
          description: 'Marfă primită',
          evidenceId: 'e2',
        },
      ],
      attribution: {
        accounts: [{ match: '704', sourceId: 's1' }],
        shared: [{ match: '626', key: { kind: 'gross' }, evidenceId: 'e4' }],
        evidenceId: 'e3',
      },
      casIncome: '100000.00',
    });
  });
  test('the same fact typed again replaces the first', () => {
    const items = withItem(withItem([loss('a', 2023, '10.00')], loss('b', 2024, '1.00')), {
      ...loss('c', 2023, '20.00'),
    });
    expect(items.map((item) => item.id)).toEqual(['b', 'c']);
  });
  const account = (id: string, match: string, evidenceId: string): RegisterItem => ({
    id,
    kind: 'account',
    match,
    sourceId: 's1',
    evidenceId,
  });
  const property = (id: string, salaries: boolean): RegisterItem => ({
    id,
    kind: 'declared',
    income: 'intellectual_property',
    amount: '100.00',
    cassWithheld: '0',
    taxSettled: true,
    description: `Lucrarea ${id}`,
    evidenceId: 'e1',
    salaries,
    pension: false,
  });
  test('one document holds the attribution of every account, and one answer the salaries', () => {
    const items = withItem([account('a', '704', 'e1')], account('b', '628', 'e2'));
    expect(registerInput(items).attribution).toEqual({
      accounts: [
        { match: '704', sourceId: 's1' },
        { match: '628', sourceId: 's1' },
      ],
      shared: [],
      evidenceId: 'e2',
    });
    expect(items.map((item) => 'evidenceId' in item && item.evidenceId)).toEqual(['e2', 'e2']);
    const stated = withItem([property('a', false)], property('b', true));
    expect(stated.map((item) => item.kind === 'declared' && item.salaries)).toEqual([true, true]);
    expect(registerInput(stated).otherStatus).toEqual({ salaries: true, pension: false });
  });
  test('belong to one person, one company and one year, until the person signs out', () => {
    const key = typedItems.key('ana', 'firma', 2025);
    let told = 0;
    const stop = typedItems.subscribe(() => (told += 1));
    typedItems.write(key, [loss('a', 2023, '10.00')]);
    expect(typedItems.read(key)).toHaveLength(1);
    expect(typedItems.read(typedItems.key('dan', 'firma', 2025))).toEqual([]);
    expect(typedItems.read(typedItems.key('ana', 'alta', 2025))).toEqual([]);
    expect(typedItems.read(typedItems.key('ana', 'firma', 2026))).toEqual([]);
    typedItems.clear();
    expect(typedItems.read(key)).toEqual([]);
    expect(told).toBe(2);
    stop();
  });
  test('are found by the path the engine refuses', () => {
    const items: RegisterItem[] = [
      loss('a', 2023, '10.00'),
      { id: 'n', kind: 'norm', sourceId: 's1', norm: '1.00', evidenceId: 'e' },
      loss('b', 2024, '1.00'),
      account('c', '704', 'e'),
      { id: 'r', kind: 'rate', rate: '5.0415', evidenceId: 'e' },
    ];
    const ids = (...paths: string[]) => refusedItems(items, paths).map((item) => item.id);
    expect(ids('norms.0.increasePercent')).toEqual(['n']);
    expect(ids('openingLosses.1.amount', 'eurAnnualRate.rate')).toEqual(['b', 'r']);
    expect(ids('attribution.accounts.0.match')).toEqual(['c']);
    expect(ids('attribution.evidenceId')).toEqual(['c']);
    expect(ids('year', 'norms.4.norm', '')).toEqual([]);
  });
  test('are offered only where they can apply', () => {
    expect(itemKinds('pfa', 1, false)).not.toContain('norm');
    expect(itemKinds('pfa', 1, false)).not.toContain('shared');
    expect(itemKinds('pfa', 2, true)).toEqual(expect.arrayContaining(['norm', 'shared']));
    expect(itemKinds('if', 1, false)).not.toContain('declared');
  });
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
  test('is a fact, an asset, an entry or a screen, else none', () => {
    const step = (code: string, more = {}) => issueStep({ code, message: '', ...more });
    expect(step('PIT_NORM_MISSING')).toEqual({ kind: 'item', item: 'norm' });
    expect(step('PIT_EUR_RATE', { severity: 'block' })).toEqual({
      kind: 'item',
      item: 'previousRate',
    });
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
  expect(given.cassOtherUnlisted).toBe(false);
  expect(missing.cassOtherUnlisted).toBe(true);
  expect(prepared({ declared: [] }).cassOtherUnlisted).toBe(false);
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
