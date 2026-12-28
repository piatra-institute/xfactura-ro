import { afterAll, describe, expect, test } from 'bun:test';
import type { Actor } from '../../source/engine/kernel/commands';
import type { ProposalView } from '../../source/engine/kernel/views';
import { scenario, type Scenario } from './scenario';

/*
 * A payroll run beside what is stated of its month: whatever is answered or changed after the
 * computation, or entered otherwise than answered, stops its recognition, and is named once the
 * month is posted.
 */

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

type Input = Record<string, unknown>;
type Mismatch = { code: string; severity: string; message: string; employeeId?: string };
type Run = {
  id: string;
  round: number;
  corrects: string | null;
  mismatches: Mismatch[];
  lines: { contractId: string; net: string; issues: Mismatch[]; entry: Input | null }[];
};
type Question = { id: string; answer: { id: string; value: unknown } | null };

const month = '2026-10';
const codes = (issues: readonly { code: string; severity: string }[]) =>
  issues.map((issue) => `${issue.severity} ${issue.code}`);

/** An employer whose October 2026 (22 working days) pays Ana Ene 6.000 lei. */
async function employer() {
  const s = await scenario();
  open.push(s);
  await s.invoke(s.owner, 'profile.record', {
    axis: 'employer',
    value: 'yes',
    effectiveFrom: '2026-01-01',
    evidenceId: (await s.evidence('angajator.pdf')).id,
  });
  const anaf = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
    kind: 'ro_public_institution',
    country: 'RO',
    name: 'ANAF',
  });
  const employee = await s.invoke<{ id: string }>(s.owner, 'payroll.employees.record', {
    lastName: 'Ene',
    firstName: 'Ana',
    cnp: '2900501123453',
    healthFund: 'RO-GL',
  });
  const terms = (effectiveFrom: string, baseSalary: string, extra: Input = {}) =>
    s.invoke<{ contractId: string }>(s.owner, 'payroll.contracts.record', {
      employeeId: employee.id,
      number: 'CIM-1',
      startDate: '2026-01-01',
      effectiveFrom,
      dailyHours: 8,
      mainJob: true,
      occupation: '251201',
      baseSalary,
      ...extra,
    });
  const { contractId } = await terms('2026-01-01', '6000');
  const raise = (effectiveFrom: string, baseSalary: string, extra: Input = {}) =>
    terms(effectiveFrom, baseSalary, { contractId, ...extra });
  const prepare = (entry: Input | null = null, extra: Input = {}) =>
    s.invoke<Run>(s.owner, 'payroll.runs.prepare', {
      month,
      ...(entry ? { entries: [{ contractId, ...entry }] } : {}),
      ...extra,
    });
  const input = (run: Run) => ({
    runId: run.id,
    month,
    round: run.round,
    authorityId: anaf.id,
    ...(run.corrects ? { corrects: run.corrects, date: '2026-10-31' } : {}),
  });
  const recognize = (run: Run) => s.propose('payroll.recognize', input(run));
  const ask = (kind: string, params: Input = { month }) =>
    s.invoke<Question>(s.owner, 'questions.ask', {
      kind,
      subject: { kind: 'company', id: s.company.id },
      params,
    });
  const answer = async (kind: string, value: unknown, extra: Input = {}) =>
    s.invoke<Question>(s.owner, 'questions.answer', {
      questionId: (await ask(kind)).id,
      value,
      ...extra,
    });
  const absent = (...absences: Input[]) =>
    answer('payroll.absences', {
      absences: absences.map((item) => ({ employeeId: employee.id, ...item })),
    });
  const unpaid = (from: string, to: string) => ({ kind: 'unpaid', from, to });
  const document = (await s.evidence('factura-cadou.pdf')).id;
  const gift = (value: string) => ({
    kind: 'gift',
    description: 'Cadou de ziua firmei',
    value,
    evidenceId: document,
  });
  const benefits = (...items: Input[]) =>
    answer('payroll.benefits', {
      benefits: items.map((item) => ({ employeeId: employee.id, ...item })),
    });
  /** The gift as the run takes it. */
  const given = (value: string) => ({
    benefits: [
      {
        kind: 'gift',
        label: 'Cadou de ziua firmei',
        occasion: 'other',
        persons: [{ recipient: 'employee', value }],
        evidenceId: document,
      },
    ],
  });
  const pay = (days: number, amount: string) => ({
    activeDays: days,
    items: [{ kind: 'salary', amount, label: 'Salariu de bază' }],
  });
  const post = async (run: Run) => {
    const proposal = await recognize(run);
    expect(codes(proposal.issues).filter((code) => code.startsWith('block'))).toEqual([]);
    return s.post(
      await s.approve(
        proposal,
        s.reviewer,
        proposal.issues.filter((item) => item.severity === 'ack').map((item) => item.code),
      ),
    );
  };
  const withdraw = (proposal: ProposalView) =>
    s.invoke(s.owner, 'proposals.withdraw', {
      proposalId: proposal.id,
      reason: 'Luna se calculează din nou.',
    });
  const read = (run: Run, actor: Actor = s.owner) =>
    s.invoke<Run>(actor, 'payroll.runs.get', { runId: run.id });
  const correction = {
    correction: { reason: 'error', evidenceId: (await s.evidence('nota-de-corectie.pdf')).id },
  };
  const restated = async () =>
    (await s.work(s.owner, { kinds: ['payroll.due'] })).filter((item) =>
      item.subject.id.startsWith('restated:'),
    );
  return {
    s,
    employee,
    contractId,
    raise,
    prepare,
    recognize,
    ask,
    answer,
    absent,
    unpaid,
    gift,
    benefits,
    given,
    pay,
    post,
    withdraw,
    read,
    correction,
    restated,
  };
}

/** What stops the recognition of a run. */
const blocks = (proposal: ProposalView) => {
  const found = proposal.issues.filter((item) => item.severity === 'block');
  expect(proposal.status).toBe(found.length ? 'blocked' : 'proposed');
  return found.map((item) => item.code);
};

describe('a run that no longer matches what is stated', () => {
  test('unpaid leave answered after the computation: refused until the month is computed again', async () => {
    const { s, prepare, recognize, absent, unpaid, pay, post, withdraw } = await employer();
    const run = await prepare();
    expect(run.mismatches).toEqual([]);
    await absent(unpaid('2026-10-05', '2026-10-16'));
    const refused = await recognize(run);
    expect(blocks(refused)).toEqual(['RUN_ABSENCES']);
    expect((await s.refused(s.approve(refused)))?.code).toBe('BLOCKING_ISSUES');
    const again = await prepare(pay(12, '3273.00'));
    expect(again.mismatches).toEqual([]);
    await withdraw(refused);
    expect((await post(again)).status).toBe('posted');
  });

  test('an answer or new terms after the approval make it stale: nothing is posted', async () => {
    for (const change of ['absence', 'benefit', 'terms'] as const) {
      const world = await employer();
      const { s, prepare, recognize, absent, unpaid, benefits, gift, raise, read } = world;
      const run = await prepare();
      const approved = await s.approve(await recognize(run));
      if (change === 'absence') await absent(unpaid('2026-10-05', '2026-10-16'));
      else if (change === 'benefit') await benefits(gift('500.00'));
      else await raise('2026-10-01', '7000');
      const refused = await s.refused(s.post(approved));
      expect(refused?.code).toBe('STALE');
      const code = { absence: 'RUN_ABSENCES', benefit: 'RUN_BENEFITS', terms: 'RUN_TERMS' }[change];
      expect(
        (refused?.details as { issues: { code: string }[] }).issues.map((item) => item.code),
      ).toEqual([code]);
      expect(codes((await read(run)).mismatches)).toEqual([`block ${code}`]);
    }
  });

  test('entered days that contradict the absence are refused, those it explains are not', async () => {
    const { prepare, recognize, absent, unpaid, pay, read } = await employer();
    await absent(unpaid('2026-10-05', '2026-10-16'));
    const whole = await prepare();
    expect((await read(whole)).mismatches).toEqual([
      expect.objectContaining({
        code: 'RUN_ABSENCES',
        severity: 'block',
        message:
          'Ene Ana, contractul CIM-1: statul de plată are 22 de zile active, dar absențele declarate pentru lună lasă cel mult 12 zile active.',
      }),
    ]);
    const refused = await recognize(whole);
    expect(blocks(refused)).toEqual(['RUN_ABSENCES']);
    // The proposal names no one: absences are health data, which its readers may not have.
    expect(JSON.stringify(refused.issues)).not.toContain('Ene');
    expect((await prepare(pay(12, '3273.00'))).mismatches).toEqual([]);
    // Fewer days than the absence explains: nothing stated accounts for the others.
    expect(codes((await prepare(pay(10, '2727.00'))).mismatches)).toEqual(['block RUN_ABSENCES']);
    // The whole salary for part of the month, or all of it but one leu: a reviewer confirms it.
    expect(codes((await prepare(pay(12, '6000.00'))).mismatches)).toEqual(['ack RUN_PAY']);
    expect(codes((await prepare(pay(12, '5999.00'))).mismatches)).toEqual(['ack RUN_PAY']);
  });

  test('another absence, which may be paid: a reviewer acknowledges the days', async () => {
    const { s, prepare, recognize, absent, pay, post, withdraw } = await employer();
    await absent({ kind: 'other', from: '2026-10-05', to: '2026-10-07' });
    const proposal = await recognize(await prepare());
    expect(codes(proposal.issues)).toEqual(['ack RUN_DAYS']);
    expect((await s.refused(s.approve(proposal)))?.code).toBeDefined();
    await s.approve(proposal, s.reviewer, ['RUN_DAYS']);
    await withdraw(proposal);
    expect((await post(await prepare(pay(19, '5182.00')))).status).toBe('posted');
  });

  test('an answer replaced with the same number of days on other dates', async () => {
    const { prepare, absent, unpaid, pay, read } = await employer();
    await absent(unpaid('2026-10-05', '2026-10-09'));
    const run = await prepare(pay(17, '4636.00'));
    expect(run.mismatches).toEqual([]);
    await absent(unpaid('2026-10-12', '2026-10-16'));
    expect((await read(run)).mismatches).toEqual([
      expect.objectContaining({
        code: 'RUN_ABSENCES',
        message: 'Ene Ana: absențele declarate pentru lună s-au modificat după calcul.',
      }),
    ]);
  });

  test('a benefit missing, of another value, or no longer stated', async () => {
    const { prepare, recognize, benefits, gift, given, read } = await employer();
    await benefits(gift('500.00'));
    const without = await prepare();
    expect(without.mismatches.map((item) => item.message)).toEqual([
      'Ene Ana: avantajul „Cadou de ziua firmei” (500,00 lei), declarat pentru lună, lipsește din statul de plată.',
    ]);
    expect(blocks(await recognize(without))).toEqual(['RUN_BENEFITS']);
    const run = await prepare(given('500.00'));
    expect(run.mismatches).toEqual([]);
    await benefits(gift('700.00'));
    expect((await read(run)).mismatches.map((item) => item.message)).toEqual([
      'Ene Ana: avantajul „Cadou de ziua firmei” este declarat cu valoarea de 700,00 lei, alta decât cea din statul de plată.',
    ]);
    await benefits();
    expect((await read(run)).mismatches.map((item) => item.message)).toEqual([
      'Ene Ana: avantajul „Cadou de ziua firmei” (500,00 lei) din statul de plată nu este printre cele declarate pentru lună.',
    ]);
  });

  test('terms changed for the month, not those that apply later', async () => {
    const { s, prepare, recognize, raise, read } = await employer();
    const run = await prepare();
    const proposal = await recognize(run);
    await raise('2026-11-01', '6500');
    expect((await read(run)).mismatches).toEqual([]);
    expect((await s.post(await s.approve(proposal))).status).toBe('posted');
    const other = await employer();
    const computed = await other.prepare();
    await other.raise('2026-10-01', '7000');
    const refused = await other.recognize(computed);
    expect(refused.issues.map((item) => item.message)).toEqual([
      'Ene Ana, contractul CIM-1: condițiile contractuale s-au modificat după calcul; salariul de bază este de 7.000,00 lei, nu de 6.000,00 lei. Calculați din nou salariile lunii.',
    ]);
    // A viewer reads that the terms changed, not whose nor to what.
    const [seen] = (
      await other.s.invoke<ProposalView>(other.s.viewer, 'proposals.get', {
        id: refused.id,
      })
    ).issues;
    expect(seen!.message).toBe(
      'Statul de plată nu corespunde condițiilor contractuale în vigoare. Calculați din nou salariile lunii.',
    );
  });

  test('sick leave: the certificates of the run against those answered, for a reader of health data', async () => {
    const { s, prepare, recognize, absent, read } = await employer();
    const certificate = (await s.evidence('certificat.pdf')).id;
    const leave = (from: string, to: string, code = '01') => ({
      kind: 'medical',
      from,
      to,
      code,
      certificateEvidenceId: certificate,
    });
    const sickLeave = [
      {
        series: 'CCMAM',
        number: '7',
        code: '01',
        issued: '2026-10-05',
        from: '2026-10-05',
        to: '2026-10-09',
      },
    ];
    const sickBase = { income: '24300', days: 121 };
    await absent(leave('2026-10-05', '2026-10-09'));
    const without = await prepare();
    const [missing] = without.mismatches;
    expect(missing).toMatchObject({
      code: 'RUN_ABSENCES',
      message:
        'Ene Ana: concediul medical 05.10.2026–09.10.2026 (cod 01), declarat pentru lună, nu se regăsește în statul de plată.',
    });
    expect(blocks(await recognize(without))).toEqual(['RUN_ABSENCES']);
    const run = await prepare({ sickLeave, sickBase });
    expect(run.lines[0]!.issues).toEqual([]);
    expect(run.mismatches).toEqual([]);
    await absent(leave('2026-10-05', '2026-10-09', '08'));
    expect(codes((await read(run)).mismatches)).toContain('block RUN_ABSENCES');
    // A run is pay: a viewer is refused it whole. The certificate is kept sealed.
    const refusal = await s.refused(read(run, s.viewer));
    expect(refusal?.code).toBe('PAY_DATA');
    expect(JSON.stringify(refusal)).not.toContain('CCMAM');
    const { rows } = await s.db.client.execute(
      'SELECT result AS text FROM acc_commands UNION ALL SELECT input_json FROM acc_payroll_lines',
    );
    expect(JSON.stringify(rows)).not.toContain('CCMAM');
  });

  test('an absence taken back or shortened: the days entered for it are refused, also computed again', async () => {
    const { s, prepare, recognize, absent, unpaid, pay, post, withdraw, correction, restated } =
      await employer();
    await absent(unpaid('2026-10-05', '2026-10-16'));
    await post(await prepare(pay(12, '3273.00')));
    await absent();
    expect((await restated()).length).toBe(1);
    // The same entry again: still wrong, and still on the worklist.
    const same = await prepare(pay(12, '3273.00'), correction);
    expect(same.mismatches).toEqual([
      expect.objectContaining({
        code: 'RUN_ABSENCES',
        severity: 'block',
        message:
          'Ene Ana, contractul CIM-1: statul de plată are numai 12 zile active, iar pentru lună s-a declarat că nu a absentat (22 de zile active). Dacă programul de lucru nu cuprinde toate zilele lucrătoare ale lunii, adăugați în răspunsul despre absențe zilele în afara programului.',
      }),
    ]);
    const refused = await recognize(same);
    expect(blocks(refused)).toEqual(['RUN_ABSENCES']);
    expect((await s.refused(s.approve(refused)))?.code).toBe('BLOCKING_ISSUES');
    expect((await restated()).length).toBe(1);
    await absent(unpaid('2026-10-05', '2026-10-09'));
    expect(codes((await prepare(pay(12, '3273.00'), correction)).mismatches)).toEqual([
      'block RUN_ABSENCES',
    ]);
    await absent();
    await withdraw(refused);
    await post(await prepare(null, correction));
    expect(await restated()).toEqual([]);
  });

  test('fewer days than the month where a cause is possible: a reviewer confirms them', async () => {
    const { prepare, absent, pay, raise } = await employer();
    await absent();
    // Its own calendar of 20 days, or part-time work, which may skip days of the week.
    const own = { workingDays: 20 };
    expect((await prepare(pay(20, '6000.00'), own)).mismatches).toEqual([]);
    expect(codes((await prepare(pay(18, '5400.00'), own)).mismatches)).toEqual(['ack RUN_DAYS']);
    await raise('2026-10-01', '6000', { dailyHours: 4 });
    expect(codes((await prepare(pay(12, '3273.00'))).mismatches)).toEqual(['ack RUN_DAYS']);
  });

  test('full days on fewer days a week: the answer says how many the schedule leaves free', async () => {
    const { prepare, absent, unpaid, pay, post } = await employer();
    const free = (days: number) => ({
      kind: 'schedule',
      from: '2026-10-01',
      to: '2026-10-31',
      days,
    });
    await absent();
    const three = pay(13, '3545.00');
    expect(codes((await prepare(three)).mismatches)).toEqual(['block RUN_ABSENCES']);
    // A day fewer than the run needs is still a day nobody told of.
    await absent(free(8));
    expect(codes((await prepare(three)).mismatches)).toEqual(['block RUN_ABSENCES']);
    await absent(free(9));
    expect((await prepare(three)).mismatches).toEqual([]);
    // Every day of the month paid as worked, although some are free: to confirm.
    expect(codes((await prepare()).mismatches)).toEqual(['ack RUN_DAYS']);
    // A week of leave has 3 days of work: 10 are left.
    await absent(free(9), unpaid('2026-10-05', '2026-10-09'));
    expect((await prepare(pay(10, '2727.00'))).mismatches).toEqual([]);
    await absent(free(9));
    expect((await post(await prepare(three))).status).toBe('posted');
  });

  test('the pay entered against the base salary in force: less for a whole month is refused', async () => {
    const { prepare, recognize, raise, pay } = await employer();
    await raise('2026-10-01', '7000');
    const partial = await prepare(pay(20, '5455.00'));
    expect(partial.mismatches).toEqual([
      expect.objectContaining({
        code: 'RUN_PAY',
        severity: 'ack',
        message:
          'Ene Ana, contractul CIM-1: salariul din statul de plată pentru zilele active este de 5.455,00 lei, iar după salariul de bază din contract ar fi de 6.364,00 lei. Confirmați suma.',
      }),
    ]);
    const proposal = await recognize(partial);
    expect(codes(proposal.issues)).toEqual(['ack RUN_PAY']);
    const whole = await prepare(pay(22, '6000.00'));
    expect(codes(whole.mismatches)).toEqual(['block RUN_PAY']);
    expect((await prepare(pay(20, '6364.00'))).mismatches).toEqual([]);
  });

  test('a raise after the booking: the same pay computed again leaves the month on the worklist', async () => {
    const { prepare, absent, unpaid, raise, pay, post, correction, restated } = await employer();
    await absent(unpaid('2026-10-05', '2026-10-06'));
    await post(await prepare(pay(20, '5455.00')));
    await raise('2026-10-01', '7000');
    expect((await restated()).length).toBe(1);
    const same = await prepare(pay(20, '5455.00'), correction);
    expect(codes(same.mismatches)).toEqual(['ack RUN_PAY']);
    expect((await restated()).length).toBe(1);
    await post(await prepare(pay(20, '6364.00'), correction));
    expect(await restated()).toEqual([]);
  });

  test('a viewer reads that the pay differs, not whose nor how much', async () => {
    const { s, prepare, recognize, raise, pay } = await employer();
    await raise('2026-10-01', '7000');
    const proposal = await recognize(await prepare(pay(20, '5455.00')));
    const seen = await s.invoke<ProposalView>(s.viewer, 'proposals.get', { id: proposal.id });
    expect(JSON.stringify(seen.issues)).not.toMatch(/Ene|5\.455|6\.364/);
    expect(codes(seen.issues)).toEqual(['ack RUN_PAY']);
  });

  test('terms changed within the month: each day by its own base salary', async () => {
    const { prepare, raise, pay } = await employer();
    // 10 working days at 6.000 and 12 at 7.000.
    await raise('2026-10-15', '7000');
    expect((await prepare(pay(22, '6545.00'))).mismatches).toEqual([]);
    expect(codes((await prepare(pay(22, '6000.00'))).mismatches)).toEqual(['block RUN_PAY']);
    // Which 20 days were worked is not known: any amount between the two salaries may be right.
    expect((await prepare(pay(20, '6000.00'))).mismatches).toEqual([]);
    expect(codes((await prepare(pay(20, '5000.00'))).mismatches)).toEqual(['ack RUN_PAY']);
  });

  test('annual leave: the days worked by the base salary, the leave by no less', async () => {
    const { prepare, absent } = await employer();
    expect((await prepare({ leaveDays: 5 })).mismatches).toEqual([]);
    const items = (salary: string, leave: string) => ({
      leaveDays: 5,
      items: [
        { kind: 'salary', amount: salary, label: 'Salariu de bază' },
        { kind: 'leave', amount: leave, label: 'Concediu de odihnă' },
      ],
    });
    expect((await prepare(items('4636.00', '1700.00'))).mismatches).toEqual([]);
    expect(codes((await prepare(items('4636.00', '1000.00'))).mismatches)).toEqual([
      'block RUN_PAY',
    ]);
    expect(codes((await prepare(items('5999.00', '1364.00'))).mismatches)).toEqual(['ack RUN_PAY']);
    // Leave stated as another absence, entered as leave of as many days: nothing to ask.
    await absent({ kind: 'other', from: '2026-10-05', to: '2026-10-09' });
    expect((await prepare({ leaveDays: 5 })).mismatches).toEqual([]);
    expect(codes((await prepare({ leaveDays: 4 })).mismatches)).toEqual(['ack RUN_DAYS']);
  });

  test('its own calendar: right days ask nothing, full pay beside unpaid leave does', async () => {
    const { prepare, absent, unpaid, pay } = await employer();
    await absent(unpaid('2026-10-05', '2026-10-16'));
    const own = { workingDays: 21 };
    expect((await prepare(pay(11, '3143.00'), own)).mismatches).toEqual([]);
    expect(codes((await prepare(pay(11, '6000.00'), own)).mismatches)).toEqual(['ack RUN_PAY']);
  });

  test('two contracts, the leave taken only from the small one: both are named', async () => {
    const { s, employee, contractId, absent, unpaid } = await employer();
    const { contractId: small } = await s.invoke<{ contractId: string }>(
      s.owner,
      'payroll.contracts.record',
      {
        employeeId: employee.id,
        number: 'CIM-2',
        startDate: '2026-01-01',
        effectiveFrom: '2026-01-01',
        dailyHours: 2,
        mainJob: false,
        occupation: '251201',
        baseSalary: '1500',
      },
    );
    await absent(unpaid('2026-10-05', '2026-10-16'));
    const item = (amount: string) => [{ kind: 'salary', amount, label: 'Salariu de bază' }];
    const run = await s.invoke<Run>(s.owner, 'payroll.runs.prepare', {
      month,
      entries: [
        { contractId, activeDays: 12, items: item('6000.00') },
        { contractId: small, activeDays: 12, items: item('818.00') },
      ],
    });
    expect(codes(run.mismatches)).toEqual(['ack RUN_PAY']);
    expect(run.mismatches[0]!.message).toContain('contractul CIM-1');
  });

  test('the answer about an employee holds beside a later one about the company', async () => {
    const { s, employee, absent, unpaid, prepare, pay, read } = await employer();
    const own = await s.invoke<Question>(s.owner, 'questions.ask', {
      kind: 'payroll.absences',
      subject: { kind: 'employee', id: employee.id },
      params: { month },
    });
    const say = (absences: Input[]) =>
      s.invoke(s.owner, 'questions.answer', { questionId: own.id, value: { absences } });
    await say([{ employeeId: employee.id, ...unpaid('2026-10-05', '2026-10-16') }]);
    await absent();
    expect(codes((await prepare()).mismatches)).toEqual(['block RUN_ABSENCES']);
    expect((await prepare(pay(12, '3273.00'))).mismatches).toEqual([]);
    // Their own question answered again replaces it.
    await say([]);
    const run = await prepare();
    expect(run.mismatches).toEqual([]);
    // A later one about the company that names them replaces theirs: the full month is refused.
    await absent(unpaid('2026-10-05', '2026-10-16'));
    expect(codes((await read(run)).mismatches)).toEqual(['block RUN_ABSENCES']);
    expect(codes((await prepare()).mismatches)).toEqual(['block RUN_ABSENCES']);
    expect((await prepare(pay(12, '3273.00'))).mismatches).toEqual([]);
  });

  test('no answer recorded: the run is recognized as computed', async () => {
    const { prepare, pay, given, post } = await employer();
    const run = await prepare({ ...pay(12, '3273.00'), ...given('500.00') });
    expect(run.mismatches).toEqual([]);
    expect((await post(run)).status).toBe('posted');
  });
});

describe('a posted month whose answers or terms changed', () => {
  test('is on the worklist until its correction is posted', async () => {
    const world = await employer();
    const { prepare, post, absent, unpaid, pay, read, correction, restated } = world;
    const run = await prepare();
    await absent();
    await post(run);
    expect(await restated()).toEqual([]);
    await absent(unpaid('2026-10-05', '2026-10-16'));
    expect(await restated()).toMatchObject([
      {
        kind: 'payroll.due',
        subject: { kind: 'payroll', id: 'restated:2026-10' },
        severity: 'warn',
        message:
          'Statul de plată înregistrat pentru 2026-10 nu mai corespunde contractelor sau celor declarate despre lună: pregătiți o corecție a lunii.',
        next: [{ operation: 'payroll.runs.prepare', by: 'human', inputHint: { month } }],
      },
    ]);
    const corrected = await prepare(pay(12, '3273.00'), correction);
    expect((await restated()).length).toBe(1);
    await post(corrected);
    expect(await restated()).toEqual([]);
    // The run it corrected is history: nothing to do about it.
    expect((await read(run)).mismatches).toEqual([]);
  });

  test('a correction that changes no amount settles it', async () => {
    const { prepare, post, raise, correction, restated } = await employer();
    await post(await prepare());
    await raise('2026-10-01', '6000');
    expect((await restated()).length).toBe(1);
    await prepare(null, correction);
    expect(await restated()).toEqual([]);
  });
});

test('a run keeps the entry it was computed from, for the next computation of the month', async () => {
  const { s, prepare, given, contractId } = await employer();
  const items = [
    { kind: 'salary', amount: '6000.00', label: 'Salariu de bază' },
    { kind: 'bonus', amount: '500.00', label: 'Primă' },
  ];
  const run = await prepare({ items, ...given('500.00') });
  expect(run.lines[0]!.entry).toEqual({ items, ...given('500.00') });
  expect((await prepare()).lines[0]!.entry).toBeNull();
  // What a certificate names of a diagnosis or of a child is not given back.
  const sick = await prepare({
    sickLeave: [
      {
        series: 'CCMAM',
        number: '8',
        code: '09',
        issued: '2026-10-05',
        from: '2026-10-05',
        to: '2026-10-06',
        diagnosis: 'J00',
        careCnp: '5200501123451',
      },
    ],
  });
  expect(sick.lines[0]!.entry).toMatchObject({ sickLeave: [{ series: 'CCMAM', number: '8' }] });
  expect(JSON.stringify(sick)).not.toMatch(/J00|5200501123451/);
  // A line that did not keep its entry gives the amounts it holds.
  await prepare({ items });
  const [line] = (
    await s.db.client.execute(
      'SELECT run_id, input_json FROM acc_payroll_lines ORDER BY rowid DESC LIMIT 1',
    )
  ).rows;
  const {
    given: _given,
    stated: _stated,
    ...older
  } = JSON.parse(String(line!.input_json)) as Input;
  await s.db.client.execute('DROP TRIGGER inv_acc_payroll_lines_no_update');
  await s.db.client.execute({
    sql: 'UPDATE acc_payroll_lines SET input_json = ? WHERE run_id = ? AND contract_id = ?',
    args: [JSON.stringify(older), String(line!.run_id), contractId],
  });
  const kept = await s.invoke<Run>(s.owner, 'payroll.runs.get', { runId: String(line!.run_id) });
  expect(kept.lines[0]!.entry).toEqual({ items });
  expect(kept.mismatches).toEqual([]);
});

describe('the answer about a month', () => {
  test('refuses an absence of another month, and a certificate over two', async () => {
    const { s, absent, unpaid } = await employer();
    const refused = await s.refused(absent(unpaid('2026-11-02', '2026-11-06')));
    expect(refused).toMatchObject({ code: 'VALIDATION' });
    expect(JSON.stringify(refused)).toContain('Absența nu are nicio zi în luna 10.2026.');
    const certificateEvidenceId = (await s.evidence('certificat.pdf')).id;
    expect(
      JSON.stringify(
        await s.refused(
          absent({
            kind: 'medical',
            from: '2026-10-28',
            to: '2026-11-03',
            code: '01',
            certificateEvidenceId,
          }),
        ),
      ),
    ).toContain('dintr-o singură lună');
    // A leave that goes on after the month is stated whole.
    expect((await absent(unpaid('2026-10-28', '2026-11-03'))).answer).not.toBeNull();
  });

  test('is not replaced unseen: another answer recorded since the one expected refuses it', async () => {
    const { s, ask, answer } = await employer();
    const question = await ask('payroll.absences');
    expect(question.answer).toBeNull();
    const value = { absences: [] };
    const first = await answer('payroll.absences', value, { expectedAnswerId: null });
    expect(
      (await s.refused(answer('payroll.absences', value, { expectedAnswerId: null })))?.code,
    ).toBe('ANSWER_CHANGED');
    const second = await answer('payroll.absences', value, {
      expectedAnswerId: first.answer!.id,
    });
    expect(second.answer!.id).not.toBe(first.answer!.id);
    // Without it the answer is recorded as before.
    expect((await answer('payroll.absences', value)).answer!.id).not.toBe(second.answer!.id);
  });
});
