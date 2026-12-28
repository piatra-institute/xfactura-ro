import { afterAll, describe, expect, test } from 'bun:test';
import { payrollRecognition } from 'xfactura-core/ro/treatments/payroll';
import { Sealer } from '../../source/engine/db/seal';
import type { ProposalView } from '../../source/engine/kernel/views';
import { openSick, payrollCalculation, type StoredSick } from '../../source/engine/modules/payroll';
import { scenario, secret, type Scenario } from './scenario';

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

type Issue = { code: string; message: string };
type Run = {
  id: string;
  round: number;
  lines: {
    cash: string;
    inKind: string;
    decided: { step: string; amount?: string; evidenceId: string }[];
    issues: Issue[];
  }[];
};
type Input = Record<string, unknown>;

const lines = (proposal: ProposalView) =>
  proposal.effect?.lines.map((line) => `${line.side} ${line.account} ${line.amount}`) ?? [];
const codes = (run: Run) => run.lines[0]!.issues.map((issue) => issue.code);

/** A certificate given on its first day. */
const certificate = (number: string, from: string, to: string, extra: Input = {}) => ({
  series: 'CCMAM',
  number,
  code: '01',
  issued: from,
  from,
  to,
  ...extra,
});
const after = (number: string) => ({ continues: { series: 'CCMAM', number } });

/** An employer of one person, whose sick leave is paid on 200.82 lei a day. */
async function employer(baseSalary = '6000') {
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
  const terms = (effectiveFrom: string, salary: string) =>
    s.invoke<{ contractId: string }>(s.owner, 'payroll.contracts.record', {
      employeeId: employee.id,
      number: 'CIM-1',
      startDate: '2026-01-01',
      effectiveFrom,
      dailyHours: 8,
      mainJob: true,
      occupation: '251201',
      baseSalary: salary,
      ...(effectiveFrom === '2026-01-01' ? {} : { contractId }),
    });
  let contractId = '';
  ({ contractId } = await terms('2026-01-01', baseSalary));
  const prepare = (month: string, entry: Input | null = null, extra: Input = {}) =>
    s.invoke<Run>(s.owner, 'payroll.runs.prepare', {
      month,
      ...(entry ? { entries: [{ contractId, ...entry }] } : {}),
      ...extra,
    });
  const sick = (month: string, certificates: Input[], entry: Input = {}, extra: Input = {}) =>
    prepare(
      month,
      { sickLeave: certificates, sickBase: { income: '24300', days: 121 }, ...entry },
      extra,
    );
  const recognize = (run: Run, month: string, extra: Input = {}) =>
    s.propose('payroll.recognize', {
      runId: run.id,
      month,
      round: run.round,
      authorityId: anaf.id,
      ...extra,
    });
  const post = async (run: Run, month: string, extra: Input = {}) => {
    const proposal = await recognize(run, month, extra);
    expect(proposal.issues.filter((issue) => issue.severity === 'block')).toEqual([]);
    return s.post(await s.approve(proposal));
  };
  const evidenceId = (await s.evidence('raspunsul-expertului.pdf')).id;
  const correction = { correction: { reason: 'error', evidenceId } };
  const outdated = async () =>
    (await s.work(s.owner, { kinds: ['payroll.due'] })).filter((item) =>
      item.subject.id.startsWith('recompute:'),
    );
  /** The certificates a run keeps, opened. */
  const kept = async (run: Run) => {
    const { rows } = await s.db.client.execute({
      sql: 'SELECT input_json FROM acc_payroll_lines WHERE run_id = ?',
      args: [run.id],
    });
    return openSick(
      new Sealer(secret),
      s.company.id,
      (JSON.parse(String(rows[0]!.input_json)) as { sick?: StoredSick[] }).sick,
    );
  };
  /** Books are append-only: a test that writes them as an earlier version did drops the guards. */
  const unguard = async (table: string) => {
    const { rows } = await s.db.client.execute({
      sql: "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?",
      args: [table],
    });
    for (const row of rows) await s.db.client.execute(`DROP TRIGGER "${String(row.name)}"`);
  };
  /** Makes a run what an earlier version of the calculation left: without the rules it names,
   * and with what `edit` changes of its input. */
  const age = async (run: Run, edit: (input: { sick?: unknown }) => void = () => {}) => {
    const { rows } = await s.db.client.execute({
      sql: 'SELECT input_json FROM acc_payroll_lines WHERE run_id = ?',
      args: [run.id],
    });
    const input = JSON.parse(String(rows[0]!.input_json)) as {
      sick?: unknown;
      calculation?: number;
    };
    delete input.calculation;
    edit(input);
    await unguard('acc_payroll_lines');
    await s.db.client.execute({
      sql: 'UPDATE acc_payroll_lines SET input_json = ? WHERE run_id = ?',
      args: [JSON.stringify(input), run.id],
    });
  };
  return {
    s,
    anaf,
    terms,
    contractId,
    prepare,
    sick,
    recognize,
    post,
    evidenceId,
    correction,
    outdated,
    kept,
    age,
    unguard,
  };
}

describe('sick leave prolonged into the next month', () => {
  test('June 2026 is not corrected for a continuation in July, which pays its difference', async () => {
    const { sick, post, kept, correction } = await employer();
    const june = [certificate('1', '2026-06-24', '2026-06-30')];
    const first = await sick('2026-06', june);
    await post(first, '2026-06');
    const refused = await sick(
      '2026-06',
      [{ ...june[0], prolongedTo: '2026-07-10' }],
      {},
      correction,
    );
    expect(codes(refused)).toEqual(['SICK_PROLONGED']);
    expect(refused.lines[0]!.issues[0]!.message).toContain('o lună dinainte de iunie 2026');
    // July pays it: June's 442 lei (331 the employer's, 110 FNUASS's) become 603 at 75%.
    const july = await sick('2026-07', [certificate('2', '2026-07-01', '2026-07-10', after('1'))]);
    expect(codes(july)).toEqual([]);
    expect((await kept(july))[0]!.recalculated).toEqual({ employer: '12100', fund: '4100' });
  }, 240_000);

  test('a continuation with another code does not lengthen the ordinary illness before it', async () => {
    const { sick, kept } = await employer();
    const first = certificate('1', '2026-09-07', '2026-09-11');
    const alone = await kept(await sick('2026-09', [first]));
    const run = await sick('2026-09', [
      first,
      certificate('2', '2026-09-12', '2026-09-20', { code: '06', ...after('1') }),
    ]);
    expect(codes(run)).toEqual([]);
    const both = await kept(run);
    expect([both[0]!.percent, both[0]!.employer]).toEqual(['55', alone[0]!.employer]);
    expect(alone[0]!.employer).toBe('44200');
    // One with code 01 does.
    const same = await kept(
      await sick('2026-09', [first, certificate('2', '2026-09-12', '2026-09-20', after('1'))]),
    );
    expect(same.map((item) => item.percent)).toEqual(['65', '65']);
  }, 240_000);

  test('an episode begun on a weekend loses its day in the next month', async () => {
    const { sick, post, kept, age } = await employer();
    const october = await sick('2026-10', [certificate('1', '2026-10-31', '2026-10-31')]);
    await post(october, '2026-10');
    const next = [certificate('2', '2026-11-01', '2026-11-06', after('1'))];
    const whole = { unpaidDays: 1, employerDays: 3, fundDays: 1 };
    const [november] = await kept(await sick('2026-11', next));
    expect(november).toMatchObject(whole);
    // The same from a certificate stored in the old shape, without the episode's first day, the
    // employer's last and the day owed.
    await age(october, (input) => {
      const [stored] = openSick(new Sealer(secret), open.at(-1)!.company.id, input.sick as never);
      const { from: _from, employerThrough: _through, ...episode } = stored!.episode;
      delete (episode as { owedBy?: string }).owedBy;
      delete (episode as { ordinaryFrom?: string }).ordinaryFrom;
      input.sick = [{ ...stored, episode }];
    });
    const [old] = await kept(await sick('2026-11', next));
    expect(old).toMatchObject(whole);
    expect(old!.episode).toMatchObject({
      from: '2026-10-31',
      employerThrough: '2026-11-05',
      ordinaryFrom: '2026-10-31',
    });
    // Issued in January 2026 it owes none; hospitalized from June, none either.
    const hospital = [
      certificate('1', '2026-11-07', '2026-11-08', { hospitalized: true }),
      certificate('2', '2026-11-09', '2026-11-13', after('1')),
    ];
    expect((await kept(await sick('2026-11', hospital)))[1]).toMatchObject({ unpaidDays: 0 });
  }, 240_000);

  test('an episode begun on a weekend in January 2026 loses no day in February', async () => {
    const { sick, post, kept } = await employer();
    await post(await sick('2026-01', [certificate('1', '2026-01-31', '2026-01-31')]), '2026-01');
    const run = await sick('2026-02', [certificate('2', '2026-02-01', '2026-02-06', after('1'))]);
    expect((await kept(run))[0]).toMatchObject({ unpaidDays: 0 });
  }, 240_000);

  test('a certificate continuing a refused one waits for it', async () => {
    const { sick } = await employer();
    const run = await sick('2026-10', [
      certificate('1', '2026-10-05', '2026-10-09', { code: '10' }),
      certificate('2', '2026-10-10', '2026-10-16', { code: '10', ...after('1') }),
    ]);
    expect(codes(run)).toEqual(['SICK_CODE', 'SICK_CONTINUES']);
    expect(run.lines[0]!.issues[1]!.message).toContain('oprit de o altă problemă');
  }, 240_000);
});

describe('what a person decides', () => {
  test('the percentage of an episode of 15 days: with its document, only where the law leaves it open', async () => {
    const { s, sick, kept, evidenceId } = await employer();
    const fifteen = [certificate('1', '2026-09-07', '2026-09-21')];
    const decide = (percent: string, certificates: Input[] = fifteen, id = evidenceId) =>
      sick('2026-09', certificates, {
        decided: {
          evidenceId: id,
          certificates: [{ series: 'CCMAM', number: '1', percent }],
        },
      });
    expect(codes(await sick('2026-09', fifteen))).toEqual(['SICK_TIER']);
    const run = await decide('65');
    expect(codes(run)).toEqual([]);
    expect(run.lines[0]!.decided).toEqual([{ step: 'sick.decided', evidenceId }]);
    expect((await kept(run))[0]).toMatchObject({
      percent: '65',
      decided: { percent: '65', evidenceId },
    });
    expect(codes(await decide('55'))).toEqual(['SICK_DECIDED']);
    // The law settles 5 days: a decision does not replace it.
    expect(codes(await decide('75', [certificate('1', '2026-09-07', '2026-09-11')]))).toEqual([
      'SICK_DECIDED',
    ]);
    expect(
      (await s.refused(decide('65', fifteen, '00000000-0000-4000-8000-000000000000')))?.code,
    ).toBe('EVIDENCE');
    // Its document is payroll and health data.
    const { items } = await s.invoke<{ items: { id: string; dataClasses?: string[] }[] }>(
      s.owner,
      'evidence.list',
      {},
    );
    expect(items.find((item) => item.id === evidenceId)?.dataClasses).toEqual(
      expect.arrayContaining(['payroll', 'personal', 'health']),
    );
  }, 240_000);

  test('a code 01 certificate continuing another code: asked, then as decided', async () => {
    const { sick, kept, evidenceId } = await employer();
    const chain = [
      certificate('1', '2026-09-07', '2026-09-11', { code: '06' }),
      certificate('2', '2026-09-12', '2026-09-18', after('1')),
    ];
    const asked = await sick('2026-09', chain);
    expect(codes(asked)).toEqual(['SICK_RECALCULATION']);
    const run = await sick('2026-09', chain, {
      decided: { evidenceId, certificates: [{ series: 'CCMAM', number: '2', percent: '55' }] },
    });
    expect(codes(run)).toEqual([]);
    expect((await kept(run))[1]).toMatchObject({ percent: '55', unpaidDays: 0 });
  }, 240_000);

  test('the day still owed when the continuation has another code', async () => {
    const { sick, kept, evidenceId } = await employer();
    const chain = [
      certificate('1', '2026-10-03', '2026-10-04'),
      certificate('2', '2026-10-05', '2026-10-09', { code: '06', ...after('1') }),
    ];
    expect(codes(await sick('2026-10', chain))).toEqual(['SICK_LOST_DAY']);
    const decide = (lostDay: boolean) =>
      sick('2026-10', chain, {
        decided: { evidenceId, certificates: [{ series: 'CCMAM', number: '2', lostDay }] },
      });
    expect((await kept(await decide(true)))[1]).toMatchObject({ unpaidDays: 1 });
    expect((await kept(await decide(false)))[1]).toMatchObject({ unpaidDays: 0 });
  }, 240_000);

  test('one episode does not carry two percentages in a month', async () => {
    const { sick, kept, evidenceId } = await employer();
    const chain = [
      certificate('1', '2026-11-05', '2026-11-09'),
      certificate('2', '2026-11-10', '2026-11-19', after('1')),
    ];
    const decide = (first: string, second: string) =>
      sick('2026-11', chain, {
        decided: {
          evidenceId,
          certificates: [
            { series: 'CCMAM', number: '1', percent: first },
            { series: 'CCMAM', number: '2', percent: second },
          ],
        },
      });
    for (const [first, second] of [
      ['65', '75'],
      ['75', '65'],
    ] as const) {
      const run = await decide(first, second);
      expect(codes(run)).toEqual(['SICK_DECIDED']);
      expect(run.lines[0]!.issues[0]!.message).toContain('același pentru tot episodul');
    }
    const run = await decide('75', '75');
    expect(codes(run)).toEqual([]);
    expect((await kept(run)).map((item) => item.percent)).toEqual(['75', '75']);
  }, 240_000);

  test('the lost day is decided only where the certificate would lose it', async () => {
    const { sick, evidenceId } = await employer();
    const given = (extra: Input) =>
      sick(
        '2026-10',
        [
          certificate('1', '2026-10-03', '2026-10-04'),
          certificate('2', '2026-10-05', '2026-10-09', { ...extra, ...after('1') }),
        ],
        {
          decided: { evidenceId, certificates: [{ series: 'CCMAM', number: '2', lostDay: true }] },
        },
      );
    for (const extra of [
      {},
      { code: '08' },
      { code: '06', hospitalized: true },
      { code: '14', nationalProgramme: true },
    ])
      expect(codes(await given(extra))).toEqual(['SICK_DECIDED']);
    expect(codes(await given({ code: '14' }))).toEqual(['SICK_PROGRAMME']);
    expect(codes(await given({ code: '14', nationalProgramme: false }))).toEqual([]);
  }, 240_000);

  test('a decision names what it decided, and is health data in a month with sick leave', async () => {
    const { s, prepare } = await employer('4325');
    const classes = async (id: string) =>
      (
        await s.invoke<{ items: { id: string; dataClasses?: string[] }[] }>(
          s.owner,
          'evidence.list',
          {},
        )
      ).items.find((item) => item.id === id)?.dataClasses;
    const [withLeave, without] = [
      (await s.evidence('scutire-octombrie.pdf')).id,
      (await s.evidence('scutire-noiembrie.pdf')).id,
    ];
    await prepare('2026-10', {
      sickLeave: [certificate('1', '2026-10-05', '2026-10-09')],
      sickBase: { income: '24300', days: 121 },
      decided: { evidenceId: withLeave, relief: '150' },
    });
    expect(await classes(withLeave)).toContain('health');
    await prepare('2026-11', { decided: { evidenceId: without, relief: '150' } });
    expect(await classes(without)).toContain('payroll');
    expect(await classes(without)).not.toContain('health');
    for (const extra of [{}, { certificates: [] }])
      await expect(
        prepare('2026-11', { decided: { evidenceId: without, ...extra } }),
      ).rejects.toThrow('nu doar documentul');
  }, 240_000);

  test('codes 12 to 14 ask whether the patient is in a national programme', async () => {
    const { sick, kept } = await employer();
    const given = (extra: Input) =>
      sick('2026-10', [certificate('1', '2026-10-05', '2026-10-09', { code: '14', ...extra })]);
    expect(codes(await given({}))).toEqual(['SICK_PROGRAMME']);
    expect((await kept(await given({ nationalProgramme: false })))[0]).toMatchObject({
      unpaidDays: 1,
    });
    expect((await kept(await given({ nationalProgramme: true })))[0]).toMatchObject({
      unpaidDays: 0,
    });
    expect((await kept(await given({ hospitalized: true })))[0]).toMatchObject({ unpaidDays: 0 });
  }, 240_000);

  test('the answer about a programme is shown to readers of the payroll only', async () => {
    const { s, sick } = await employer();
    type Answered = { lines: { answered: unknown[] }[] };
    const given = async (extra: Input) =>
      (await sick('2026-10', [
        certificate('1', '2026-10-05', '2026-10-09', { code: '14', ...extra }),
        certificate('2', '2026-10-10', '2026-10-16', { code: '14', ...extra, ...after('1') }),
      ])) as Run & Answered;
    for (const answer of [true, false]) {
      const run = await given({ nationalProgramme: answer });
      const full = ['1', '2'].map((number) => ({
        question: 'nationalProgramme',
        series: 'CCMAM',
        number,
        answer,
      }));
      expect(run.lines[0]!.answered).toEqual(full);
      const read = (actor: typeof s.owner) =>
        s.invoke<Answered>(actor, 'payroll.runs.get', { runId: run.id });
      expect((await read(s.owner)).lines[0]!.answered).toEqual(full);
      // A run is pay, which a viewer's role does not read: refused whole, the answer with it.
      for (const viewed of [read(s.viewer), s.list(s.viewer, 'payroll.runs.list', {})]) {
        const refusal = await s.refused(viewed);
        expect(refusal?.code).toBe('PAY_DATA');
        expect(JSON.stringify(refusal)).not.toMatch(/nationalProgramme|CCMAM|sealed/);
      }
    }
    // Nothing answered, nothing shown; what the command keeps for a retry is sealed.
    const unanswered = await given({ hospitalized: true });
    expect(unanswered.lines[0]!.answered).toEqual([]);
    const { rows: tables } = await s.db.client.execute(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%command%'",
    );
    expect(tables.length).toBeGreaterThan(0);
    for (const { name } of tables) {
      const { rows } = await s.db.client.execute(`SELECT * FROM "${String(name)}"`);
      expect(JSON.stringify(rows)).not.toMatch(/nationalProgramme|CCMAM/);
    }
  }, 240_000);

  test('the relief of a month in which the wage rises from the minimum', async () => {
    const { s, terms, prepare, evidenceId } = await employer('4325');
    await terms('2026-10-15', '4500');
    const paid = (amount: string, entry: Input = {}) =>
      prepare('2026-10', {
        items: [{ kind: 'salary', amount, label: 'Salariu de bază' }],
        ...entry,
      });
    expect(codes(await paid('4420'))).toEqual(['RELIEF_UNSETTLED']);
    // Over the ceiling the law gives none: nothing to decide.
    expect(codes(await paid('4601'))).toEqual([]);
    const run = await paid('4420', { decided: { evidenceId, relief: '95' } });
    expect(codes(run)).toEqual([]);
    expect(run.lines[0]!.decided).toEqual([{ step: 'relief', amount: '95.00', evidenceId }]);
    expect(codes(await paid('4420', { decided: { evidenceId, relief: '201' } }))).toEqual([
      'RELIEF_DECIDED',
    ]);
    expect(codes(await paid('4601', { decided: { evidenceId, relief: '95' } }))).toEqual([
      'RELIEF_DECIDED',
    ]);
    // An agent does not decide.
    const agent = { ...s.owner, agentId: '00000000-0000-4000-8000-000000000001' };
    const attempt = s.engine.payroll.prepareRun(agent, 'agent-decides', {
      month: '2026-10',
      entries: [{ contractId: evidenceId, decided: { evidenceId, relief: '95' } }],
    });
    const refusal = await s.refused(attempt);
    expect([refusal?.code, refusal?.message]).toEqual([
      'AGENT_SCOPE',
      expect.stringContaining('se completează de o persoană'),
    ]);
  }, 240_000);
});

describe('months computed with earlier rules', () => {
  test('the version of the calculation and the treatment’s are raised together', () => {
    // A new calculation makes the approved proposals of the old one stale only through the
    // treatment's version: raise both, then this pair. The treatment's alone is raised when the
    // recognition checks more of a run without paying it otherwise.
    expect({ treatment: payrollRecognition.version, calculation: payrollCalculation }).toEqual({
      treatment: 4,
      calculation: 2,
    });
  });

  test('a month right with code 14 stays off the worklist; an old one leaves it once answered', async () => {
    const { sick, post, recognize, outdated, correction, kept, age } = await employer();
    const chain = (extra: Input) => [
      certificate('1', '2026-10-05', '2026-10-09', { code: '14', ...extra }),
      certificate('2', '2026-10-10', '2026-10-16', { code: '14', ...extra, ...after('1') }),
    ];
    const run = await sick('2026-10', chain({ nationalProgramme: false }));
    await post(run, '2026-10');
    expect((await kept(run)).map((item) => item.nationalProgramme)).toEqual([false, false]);
    expect(await outdated()).toEqual([]);
    // Posted under earlier rules, which did not ask.
    await age(run, (input) => {
      input.sick = openSick(new Sealer(secret), open.at(-1)!.company.id, input.sick as never).map(
        ({ nationalProgramme: _unstated, ...item }) => item,
      );
    });
    const listed = await outdated();
    expect(listed.map((item) => item.period)).toEqual(['2026-10']);
    expect(listed[0]!.message).toContain('completați ce se cere');
    // Prepared again without the answer, it is still asked.
    expect(codes(await sick('2026-10', chain({}), {}, correction))).toContain('SICK_PROGRAMME');
    expect(await outdated()).toHaveLength(1);
    // Answered, but stopped by something else: not computed, so not settled.
    const stopped = await sick(
      '2026-10',
      chain({ nationalProgramme: false }),
      { activeDays: 23 },
      correction,
    );
    expect(codes(stopped)).toEqual(['DAYS']);
    expect(await outdated()).toHaveLength(1);
    // Nor by a correction that moves the certificate's days or changes its code.
    const [first, second] = chain({ nationalProgramme: false });
    for (const moved of [
      [{ ...first!, from: '2026-10-04' }, second!],
      [
        { ...first!, code: '13' },
        { ...second!, code: '13' },
      ],
    ]) {
      expect(codes(await sick('2026-10', moved, {}, correction))).toEqual([]);
      // Still the question, not a difference from another certificate's amounts.
      expect((await outdated())[0]!.message).toContain('completați ce se cere');
    }
    // "Yes": the day is owed, and the month stays until the correction is posted.
    await sick('2026-10', chain({ nationalProgramme: true }), {}, correction);
    expect((await outdated())[0]!.message).toContain('dă alte sume');
    // "No": the correction keeps the answer, with nothing to post.
    const no = await sick('2026-10', chain({ nationalProgramme: false }), {}, correction);
    expect(await outdated()).toEqual([]);
    const proposal = await recognize(no, '2026-10', { date: '2026-11-30', corrects: run.id });
    expect(proposal.issues.map((issue) => issue.code)).toContain('CORRECTION_EMPTY');
    // Replaced by one without the answer, the month is asked again.
    await sick('2026-10', chain({}), {}, correction);
    expect(await outdated()).toHaveLength(1);
    const yes = await sick('2026-10', chain({ nationalProgramme: true }), {}, correction);
    expect((await kept(yes))[0]).toMatchObject({ unpaidDays: 0 });
  }, 240_000);

  test('a prepared run is recomputed before it is recognized', async () => {
    const { s, anaf, prepare, recognize, age } = await employer();
    const run = await prepare('2026-10');
    await age(run);
    const refusal = await s.refused(recognize(run, '2026-10'));
    expect([refusal?.code, refusal?.message]).toEqual([
      'RUN_OUTDATED',
      expect.stringContaining('calculați-l din nou'),
    ]);
    // The generic operation, too.
    const generic = s.invoke(s.owner, 'proposals.propose', {
      treatment: 'payroll.recognize',
      input: { runId: run.id, month: '2026-10', round: 1, authorityId: anaf.id },
    });
    expect((await s.refused(generic))?.code).toBe('RUN_OUTDATED');
    expect((await recognize(await prepare('2026-10'), '2026-10')).issues).toEqual([]);
  }, 240_000);

  test('posted months that no longer agree are listed in order, without a person or their health', async () => {
    const { s, sick, prepare, post, age, outdated, correction, kept } = await employer();
    const february = await sick('2026-02', [certificate('1', '2026-02-02', '2026-02-06')]);
    await post(february, '2026-02');
    const march = await prepare('2026-03');
    await post(march, '2026-03');
    const april = await sick('2026-04', [certificate('2', '2026-04-20', '2026-04-24')]);
    await post(april, '2026-04');
    expect(await outdated()).toEqual([]);
    // February and April as posted under other rules; March was, with the same amounts.
    for (const run of [april, february]) {
      await age(run);
      await s.db.client.execute({
        sql: 'UPDATE acc_payroll_lines SET cas_bani = cas_bani + 100 WHERE run_id = ?',
        args: [run.id],
      });
    }
    await age(march);
    const listed = await outdated();
    expect(listed.map((item) => item.period)).toEqual(['2026-02', '2026-04']);
    expect(listed[1]!.message).toContain('Corectați întâi luna 2026-02.');
    for (const item of listed)
      expect(JSON.stringify(item)).not.toMatch(/Ene|medical|certificat|CCMAM|290050/i);
    const again = await sick(
      '2026-02',
      [certificate('1', '2026-02-02', '2026-02-06')],
      {},
      correction,
    );
    expect(await kept(again)).toHaveLength(1);
    await post(again, '2026-02', { date: '2026-12-31', corrects: february.id });
    expect((await outdated()).map((item) => item.period)).toEqual(['2026-04']);
  }, 240_000);

  test('a month whose certificates continue a corrected one is listed until it is corrected', async () => {
    const { sick, post, outdated, correction } = await employer();
    const july = [certificate('1', '2026-07-24', '2026-07-31')];
    const first = await sick('2026-07', july);
    await post(first, '2026-07');
    // 18 days: July's 65% becomes 75%, and August pays the difference.
    const next = [certificate('2', '2026-08-01', '2026-08-10', after('1'))];
    const august = await sick('2026-08', next);
    await post(august, '2026-08');
    expect(await outdated()).toEqual([]);
    const corrected = await sick(
      '2026-07',
      july,
      { sickBase: { income: '30000', days: 121 } },
      correction,
    );
    await post(corrected, '2026-07', { date: '2026-08-31', corrects: first.id });
    expect((await outdated()).map((item) => item.period)).toEqual(['2026-08']);
    const repaired = await sick('2026-08', next, {}, correction);
    await post(repaired, '2026-08', { date: '2026-08-31', corrects: august.id });
    expect(await outdated()).toEqual([]);
  }, 240_000);

  test('a benefit lowered by a correction leaves the account it was booked on', async () => {
    const { s, prepare, recognize, post, correction, evidenceId, unguard } = await employer();
    const paid = (value: string) => ({
      items: [{ kind: 'salary', amount: '6000', label: 'Salariu de bază' }],
      benefits: [{ kind: 'other', label: 'Abonament', value, basis: 'contract', evidenceId }],
    });
    const first = await prepare('2026-10', paid('300'));
    await post(first, '2026-10');
    const lower = await prepare('2026-10', paid('100'), correction);
    const correct = async () => {
      const proposal = await recognize(lower, '2026-10', {
        date: '2026-11-30',
        corrects: first.id,
      });
      await s.invoke(s.owner, 'proposals.withdraw', {
        proposalId: proposal.id,
        reason: 'Înlocuită de test',
      });
      return lines(proposal);
    };
    expect(await correct()).toEqual(expect.arrayContaining(['D 6421 -200.00', 'C 7588 -200.00']));
    // The month as booked before the benefits had their own account.
    await unguard('acc_lines');
    await s.db.client.execute("UPDATE acc_lines SET account = '641' WHERE account = '6421'");
    const from641 = await correct();
    expect(from641).toEqual(expect.arrayContaining(['D 641 -200.00', 'C 7588 -200.00']));
    expect(from641.some((line) => line.includes(' 6421 '))).toBe(false);
  }, 240_000);
});
