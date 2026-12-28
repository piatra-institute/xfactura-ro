import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import {
  artifactEvents,
  artifacts,
  type artifactStates,
  payrollLines,
} from '../../source/engine/db/schema';
import { hashOf } from 'xfactura-core/hash';
import { detectors } from 'xfactura-core/ro/payroll/agent';
import { DukIntegrator } from '../../source/engine/adapters/declaration-validator';
import { d112Declaration } from '../../source/engine/modules/d112';
import { scenario, secret, type Scenario } from './scenario';

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});
const dist = path.join(import.meta.dir, '../../../..', '.validators/anaf/dist');
const official = DukIntegrator.available(dist) && Bun.which('java') ? test : test.skip;
const cui = '18547290';

/** A synthetic CNP with a valid control digit. */
function cnp(body: string) {
  const weights = [2, 7, 9, 1, 4, 6, 3, 5, 8, 2, 7, 9];
  const control =
    weights.reduce((sum, weight, index) => sum + weight * Number(body[index]), 0) % 11;
  return `${body}${control === 10 ? 1 : control}`;
}

type Artifact = { id: string; state: string; steps: { state: string; detail: string | null }[] };

async function employer(validator?: DukIntegrator) {
  const s = await scenario({ cui, ...(validator ? { declarationValidator: validator } : {}) });
  open.push(s);
  for (const [axis, value] of [
    ['employer', 'yes'],
    ['policy.payroll.employer_share', '635'],
  ])
    await s.invoke(s.owner, 'profile.record', {
      axis,
      value,
      effectiveFrom: '2026-01-01',
      evidenceId: (await s.evidence(`${axis}.pdf`)).id,
    });
  await s.invoke(s.owner, 'sales.seller.record', {
    details: {
      name: 'Exemplu Servicii SRL',
      vatId: `RO${cui}`,
      address: { lines: ['Str. Lungă 10'], city: 'Galați', subdivision: 'RO-GL', country: 'RO' },
    },
  });
  const anaf = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
    kind: 'ro_public_institution',
    country: 'RO',
    name: 'ANAF',
  });
  const hire = async (name: [string, string], code: string, terms: Record<string, unknown>) => {
    const employee = await s.invoke<{ id: string }>(s.owner, 'payroll.employees.record', {
      lastName: name[0],
      firstName: name[1],
      cnp: code,
      healthFund: 'RO-GL',
    });
    return s.invoke<{ contractId: string }>(s.owner, 'payroll.contracts.record', {
      employeeId: employee.id,
      number: `CIM-${name[0]}`,
      startDate: '2025-02-15',
      effectiveFrom: '2025-02-15',
      dailyHours: 8,
      mainJob: true,
      occupation: '251201',
      ...terms,
    });
  };
  /** Posts the month's run, or a correction of it, a reviewer acknowledging what it asks. */
  const payroll = async (
    entries: unknown[] = [],
    {
      month = '2026-10',
      days = 22,
      corrects,
    }: { month?: string; days?: number; corrects?: string } = {},
  ) => {
    const run = await s.invoke<{ id: string; round: number }>(s.owner, 'payroll.runs.prepare', {
      month,
      workingDays: days,
      entries,
      ...(corrects
        ? { correction: { reason: 'error', evidenceId: (await s.evidence('nota.pdf')).id } }
        : {}),
    });
    const proposal = await s.propose('payroll.recognize', {
      runId: run.id,
      month,
      round: run.round,
      authorityId: anaf.id,
      ...(corrects ? { corrects, date: '2026-10-31' } : {}),
    });
    const asked = proposal.issues.filter(({ severity }) => severity === 'ack');
    await s.post(
      await s.approve(
        proposal,
        s.reviewer,
        asked.map(({ code }) => code),
      ),
    );
    return { runId: run.id, acknowledged: asked.map(({ code }) => code) };
  };
  const prepare = (more: Record<string, unknown> = {}, period = '2026-10') =>
    s.invoke<Artifact>(s.owner, 'declarations.prepare', {
      kind: 'D112',
      period,
      options: {
        declarant: { lastName: 'Popescu', firstName: 'Ana', role: 'Administrator' },
        caen: '6201',
        phone: '0236000000',
        ...more,
      },
    });
  return { s, anaf, hire, payroll, prepare };
}

describe('D112 from the books', () => {
  /** Ill 5–9 October and 19–28 October, on a base from the stage certificate. */
  const sickMonth = async (validator?: DukIntegrator) => {
    const scene = await employer(validator);
    // Above the minimum wage: a partial month on it leaves the relief to the expert.
    const { contractId } = await scene.hire(['Popescu', 'Ana'], cnp('290050117002'), {
      baseSalary: '5000',
    });
    const certificate = (number: string, from: string, to: string) => ({
      series: 'CCMAM',
      number,
      code: '01',
      issued: from,
      from,
      to,
      place: 'family_doctor',
      diagnosis: '101',
    });
    await scene.payroll([
      {
        contractId,
        sickLeave: [
          certificate('9', '2026-10-05', '2026-10-09'),
          certificate('10', '2026-10-19', '2026-10-28'),
        ],
        sickBase: { income: '24300', days: 121 },
      },
    ]);
    return { ...scene, prepared: await scene.prepare() };
  };

  test('declares the certificates the payroll paid, in sections B and D', async () => {
    const { s, prepared } = await sickMonth();
    expect(prepared.state).toBe('prepared');
    const xml = (
      await s.objects.get(s.company.id, (prepared as unknown as { xmlHash: string }).xmlHash)
    ).toString();
    // 24,300 / 121 = 200.826 lei a day: the payroll pays on 200.82, D112 states 200.83. 5–9
    // October: the first day unpaid, 4 by the employer at 55% (442 lei). 19–28 October: 8 working
    // days, the first unpaid, 4 by the employer (calendar days 2 to 6: 522) and 3 by FNUASS (392) at
    // 65%.
    expect(xml.match(/<asiguratD [^>]*\/>/g)).toEqual([
      '<asiguratD D_1="CCMAM" D_2="9" D_5="05.10.2026" D_6="05.10.2026" D_7="09.10.2026"' +
        ' D_9="01" D_9b="1" D_10="1" D_14a="5" D_14="4" D_15a="0" D_15="0" D_16a="5" D_16="4"' +
        ' D_17="24300" D_18="121" D_19="200.83" D_20="442" D_21="0" D_23="101" D_28="55"/>',
      '<asiguratD D_1="CCMAM" D_2="10" D_5="19.10.2026" D_6="19.10.2026" D_7="28.10.2026"' +
        ' D_9="01" D_9b="1" D_10="1" D_14a="5" D_14="4" D_15a="3" D_15="3" D_16a="8" D_16="7"' +
        ' D_17="24300" D_18="121" D_19="200.83" D_20="522" D_21="392" D_23="101" D_28="65"/>',
    ]);
    expect(xml).toContain('<asiguratB3 B3_1="11"');
    // 9 days worked and the 8 the employer pays for; the 2 unpaid and 3 FNUASS's are suspended.
    expect(xml).toContain('B1_6="136" B1_7="40"');
    expect(xml).toContain('C2_T6="392" C2_10="392" C2_140="392"');
    expect(xml).not.toContain('<asiguratA ');
    // The payroll keeps each certificate sealed whole, its diagnosis sealed within; only the
    // declaration opens them.
    const inputs = await s.engine.db.read((tx) =>
      tx
        .select({ input: payrollLines.input })
        .from(payrollLines)
        .where(eq(payrollLines.companyId, s.company.id)),
    );
    const kept = inputs.map((row) => row.input).join();
    expect(kept).toContain('"sick":[{"sealed":"v1.');
    expect(kept).not.toContain('"diagnosis');
    expect(kept).not.toContain('CCMAM');
  });

  test('refuses sick pay without certificates, and certificates D112 cannot describe', async () => {
    const manual = await employer();
    const { contractId } = await manual.hire(['Popescu', 'Ana'], cnp('290050117002'), {
      baseSalary: '5000',
    });
    await manual.payroll([
      {
        contractId,
        items: [
          { kind: 'salary', amount: '5000', label: 'Salariu de bază' },
          { kind: 'sick_employer', amount: '100', label: 'Concediu medical' },
        ],
      },
    ]);
    expect(JSON.stringify(await manual.s.refused(manual.prepare()))).toContain('D112_SICK_ITEMS');

    const unplaced = await employer();
    const ana = await unplaced.hire(['Popescu', 'Ana'], cnp('290050117002'), {
      baseSalary: '5000',
    });
    await unplaced.payroll([
      {
        contractId: ana.contractId,
        sickLeave: [
          {
            series: 'CCMAM',
            number: '9',
            code: '01',
            issued: '2026-10-05',
            from: '2026-10-05',
            to: '2026-10-09',
          },
        ],
        sickBase: { income: '24300', days: 121 },
      },
    ]);
    expect(JSON.stringify(await unplaced.s.refused(unplaced.prepare()))).toContain(
      'D112_SICK_CERTIFICATE',
    );
  });

  test('needs the month posted', async () => {
    const { s, hire, prepare } = await employer();
    await hire(['Popescu', 'Ana'], cnp('290050117002'), { baseSalary: '4325' });
    expect(JSON.stringify(await s.refused(prepare()))).toContain('D112_RUN');
  });

  official(
    "declares the month's posted payroll and passes ANAF's validator",
    async () => {
      const { hire, payroll, prepare } = await employer(new DukIntegrator(dist));
      await hire(['Popescu', 'Ana'], cnp('290050117002'), { baseSalary: '4325' });
      await hire(['Georgescu', 'Elena'], cnp('285072217002'), {
        baseSalary: '2500',
        dailyHours: 4,
      });
      await payroll();
      const prepared = await prepare();
      expect([prepared.state, prepared.steps.at(-1)?.detail ?? null]).toEqual([
        'validated_official',
        null,
      ]);
      expect(JSON.parse(prepared.steps[0]!.detail!)).toMatchObject({ insured: 2 });
    },
    120_000,
  );

  official(
    "declares a month with medical leave and passes ANAF's validator",
    async () => {
      const { prepared } = await sickMonth(new DukIntegrator(dist));
      expect([prepared.state, prepared.steps.at(-1)?.detail ?? null]).toEqual([
        'validated_official',
        null,
      ]);
    },
    120_000,
  );
});

describe('D112 for days not worked', () => {
  const item = (amount: string) => [{ kind: 'salary', amount, label: 'Salariu de bază' }];
  /** Ana's October 2026 beside a colleague's whole month: the absences stated, then the run. */
  const absent = async (
    terms: Record<string, unknown>,
    absences: Record<string, unknown>[] | null,
    entry: Record<string, unknown>,
    validator?: DukIntegrator,
    of: { month?: string; days?: number } = {},
  ) => {
    const scene = await employer(validator);
    const { s } = scene;
    const { contractId } = await scene.hire(['Popescu', 'Ana'], cnp('290050117002'), terms);
    await scene.hire(['Georgescu', 'Elena'], cnp('285072217002'), { baseSalary: '5000' });
    const { items: people } = await s.invoke<{ items: { id: string; name: string }[] }>(
      s.owner,
      'payroll.employees.list',
      {},
    );
    const ana = people.find(({ name }) => name.includes('Popescu'))!;
    const state = async (list: Record<string, unknown>[], month = of.month ?? '2026-10') => {
      const question = await s.invoke<{ id: string }>(s.owner, 'questions.ask', {
        kind: 'payroll.absences',
        subject: { kind: 'employee', id: ana.id },
        params: { month },
      });
      await s.invoke(s.owner, 'questions.answer', {
        questionId: question.id,
        value: { absences: list.map((value) => ({ employeeId: ana.id, ...value })) },
      });
    };
    if (absences) await state(absences);
    const { runId, acknowledged } = await scene.payroll([{ contractId, ...entry }], of);
    /** Ana's record in the declaration. */
    const declared = async () => {
      const prepared = (await scene.prepare({}, of.month)) as Artifact & { xmlHash: string };
      const xml = (await s.objects.get(s.company.id, prepared.xmlHash)).toString();
      const record = xml.split('<asigurat ').find((part) => part.includes('numeAsig="Popescu"'))!;
      const read = (...names: string[]) =>
        Object.fromEntries(
          names.map((name) => [name, record.match(new RegExp(` ${name}="([^"]*)"`))?.[1]]),
        );
      return { prepared, read };
    };
    /** What authorizing a prepared return finds, and what it only tells. */
    const authorizing = async (artifactId: string) =>
      (
        await s.invoke<{
          preview: {
            findings: { code: string }[];
            notices?: { code: string; message: string }[];
          };
        }>(s.owner, 'declarations.authorize.request', { artifactId })
      ).preview;
    return {
      ...scene,
      contractId,
      employeeId: ana.id,
      runId,
      acknowledged,
      state,
      declared,
      authorizing,
    };
  };
  const tenDays = [{ kind: 'unpaid', from: '2026-10-05', to: '2026-10-16' }];
  const passes = (prepared: Artifact) =>
    expect([prepared.state, prepared.steps.at(-1)?.detail ?? null]).toEqual([
      'validated_official',
      null,
    ]);
  const certificate = {
    series: 'CCMAM',
    number: '9',
    code: '01',
    issued: '2026-10-19',
    from: '2026-10-19',
    to: '2026-10-23',
    place: 'family_doctor',
    diagnosis: '101',
  };
  const cases = {
    /** 6.000 × 12 / 22: above the minimum for 12 days, (4.325 − 200) × 12 / 22 = 2.250. */
    'ten days': {
      terms: { baseSalary: '6000' },
      absences: tenDays,
      entry: { activeDays: 12, items: item('3273') },
      fields: { asigCI: '1', dataAng: '15.02.2025', dataSf: undefined, asigExc: undefined },
      work: { A_6: '96', A_7: '80', A_8: '12', A_13: '3273', A_14: '818', A_13P: '0' },
    },
    /** 2.500 × 12 / 22 = 1.364: the employer bears the CAS and CASS up to the limit of the 12
     * days the contract was active, 2.250, not of the whole month, 4.125. */
    'ten days, part-time': {
      terms: { baseSalary: '2500', dailyHours: 4 },
      absences: tenDays,
      entry: { activeDays: 12, items: item('1364') },
      fields: { asigCI: '1', dataSf: undefined, asigExc: '2' },
      work: {
        A_3: 'P4',
        A_6: '48',
        A_7: '40',
        A_8: '12',
        A_13: '1364',
        A_14: '341',
        A_13P: '2250',
        A_14P: '563',
        A_11P: '2250',
        A_12P: '225',
      },
    },
    'the whole month': {
      terms: { baseSalary: '6000' },
      absences: [{ kind: 'unpaid', from: '2026-10-01', to: '2026-10-31' }],
      entry: { activeDays: 0, items: [] },
      fields: {
        asigCI: '2',
        dataAng: '15.02.2025',
        dataSf: '30.09.2026',
        asigExc: undefined,
      },
      work: { A_6: '0', A_7: '176', A_8: '0', A_13: '0', A_13P: '0' },
    },
    'the whole month, part-time': {
      terms: { baseSalary: '2500', dailyHours: 4 },
      absences: [{ kind: 'unpaid', from: '2026-10-01', to: '2026-10-31' }],
      entry: { activeDays: 0, items: [] },
      fields: { asigCI: '2', dataSf: '30.09.2026', asigExc: undefined },
      work: { A_6: '0', A_7: '88', A_8: '0', A_13: '0', A_13P: '0' },
    },
  };

  for (const [name, { terms, absences, entry, fields, work }] of Object.entries(cases)) {
    test(`unpaid leave, ${name}: the hours suspended, on the days of the active contract`, async () => {
      const { declared } = await absent(terms, absences, entry);
      const { read } = await declared();
      expect(read(...Object.keys(fields))).toEqual(fields);
      expect(read(...Object.keys(work))).toEqual(work);
    });
    official(
      `unpaid leave, ${name}: passes ANAF's validator`,
      async () => {
        const { prepare } = await absent(terms, absences, entry, new DukIntegrator(dist));
        passes(await prepare());
      },
      120_000,
    );
  }

  /** Ill 19–23 October and, unless said otherwise, unpaid 5–16 October. */
  const both = async (
    validator?: DukIntegrator,
    terms: Record<string, unknown> = { baseSalary: '5000' },
    others: Record<string, unknown>[] = tenDays,
  ) => {
    const scene = await absent(
      terms,
      null,
      { activeDays: 7, sickLeave: [certificate], sickBase: { income: '24300', days: 121 } },
      validator,
    );
    await scene.state([
      ...others,
      {
        kind: 'medical',
        from: '2026-10-19',
        to: '2026-10-23',
        code: '01',
        certificateEvidenceId: (await scene.s.evidence('certificat.pdf')).id,
      },
    ]);
    return scene;
  };
  test('unpaid and medical leave in one month: each day counts once', async () => {
    const { read } = await (await both()).declared();
    expect(read('B1_6', 'B1_7', 'B1_15', 'B3_1')).toEqual({
      // 7 days worked and 4 the employer pays for; 10 of unpaid leave and the first sick day.
      B1_6: '88',
      B1_7: '88',
      B1_15: '7',
      B3_1: '4',
    });
  });
  official(
    "unpaid and medical leave in one month pass ANAF's validator",
    async () => passes(await (await both(new DukIntegrator(dist))).prepare()),
    120_000,
  );

  const problemsOf = async (scene: { s: Scenario; prepare: () => Promise<Artifact> }) =>
    ((await scene.s.refused(scene.prepare()))?.details as { problems: Record<string, unknown>[] })
      .problems;

  /** Monday, Wednesday and Friday, 4 hours: of the 9 free days of October, 7 outside the certificate. */
  const illThreeDays = (days: number, validator?: DukIntegrator) =>
    both(validator, { baseSalary: '10000', dailyHours: 4 }, [
      { kind: 'schedule', from: '2026-10-01', to: '2026-10-31', days },
      { kind: 'unpaid', from: '2026-10-12', to: '2026-10-16' },
    ]);
  test('sick leave, unpaid leave and days outside the schedule: counted once, and told', async () => {
    const scene = await illThreeDays(7);
    const { read, prepared } = await scene.declared();
    // 7 days worked and 4 the employer pays for; 3 of leave and the first sick day.
    expect(read('B1_6', 'B1_7')).toEqual({ B1_6: '44', B1_7: '16' });
    expect((await scene.authorizing(prepared.id)).notices).toMatchObject([
      {
        code: 'D112_SUSPENDED_DAYS',
        message: expect.stringContaining('trece 3 zile de suspendare'),
      },
    ]);
    expect(await problemsOf(await illThreeDays(10))).toMatchObject([
      { code: 'D112_ABSENCE_RUN', message: expect.stringContaining('fără cele cuprinse') },
    ]);
  });
  official(
    "sick leave, unpaid leave and days outside the schedule pass ANAF's validator",
    async () => passes(await (await illThreeDays(7, new DukIntegrator(dist))).prepare()),
    120_000,
  );

  test('days not worked stop the declaration only while nobody stated them', async () => {
    const scene = await absent({ baseSalary: '6000' }, null, {
      activeDays: 12,
      items: item('3273'),
    });
    expect(await problemsOf(scene)).toMatchObject([
      {
        code: 'D112_ABSENCE',
        health: true,
        message: expect.stringContaining('10 zile nelucrate nu sunt declarate'),
        details: {
          question: {
            kind: 'payroll.absences',
            subject: { kind: 'employee', id: scene.employeeId },
            params: { month: '2026-10' },
          },
        },
      },
    ]);
    await scene.state(tenDays);
    expect((await scene.prepare()).state).toBe('prepared');
  });

  /** One day away on 5 October, of 12.000 lei × 21 / 22: above the minimum with that day too. */
  const oneDay = { from: '2026-10-05', to: '2026-10-05' };
  const missing = { activeDays: 21, items: item('11455') };
  test('another absence is asked whether it suspended the contract, and declared by the answer', async () => {
    const scene = await absent({ baseSalary: '12000' }, [{ kind: 'other', ...oneDay }], missing);
    expect(await problemsOf(scene)).toMatchObject([
      {
        code: 'D112_SUSPENSION',
        health: true,
        message: expect.stringContaining('oncediul pentru creșterea copilului'),
        details: { question: { kind: 'payroll.absences', params: { month: '2026-10' } } },
      },
    ]);
    await scene.state([{ kind: 'other', ...oneDay, suspended: false }]);
    const active = await scene.declared();
    expect(active.read('A_6', 'A_7', 'A_8')).toEqual({ A_6: '168', A_7: '0', A_8: '21' });
    expect((await scene.authorizing(active.prepared.id)).notices).toBeUndefined();
    await scene.state([{ kind: 'other', ...oneDay, suspended: true }]);
    expect(
      (await scene.authorizing(active.prepared.id)).findings.map(({ code }) => code),
    ).toContain('STALE');
    const { read } = await scene.declared();
    expect(read('A_6', 'A_7', 'A_8')).toEqual({ A_6: '168', A_7: '8', A_8: '21' });
  });
  for (const suspended of [false, true])
    official(
      `a day of another absence ${suspended ? 'that suspended the contract' : 'with the contract active'} passes ANAF's validator`,
      async () => {
        const absences = [{ kind: 'other', ...oneDay, suspended }];
        const validator = new DukIntegrator(dist);
        passes(
          await (await absent({ baseSalary: '12000' }, absences, missing, validator)).prepare(),
        );
      },
      120_000,
    );

  test('a part-time contract’s missing days are asked the same way', async () => {
    const scene = await absent({ baseSalary: '6000', dailyHours: 4 }, null, {
      activeDays: 21,
      items: item('5727'),
    });
    expect(await problemsOf(scene)).toMatchObject([
      { code: 'D112_ABSENCE', message: expect.stringContaining('în afara programului de lucru') },
    ]);
    await scene.state([{ kind: 'other', ...oneDay }]);
    expect(await problemsOf(scene)).toMatchObject([{ code: 'D112_SUSPENSION' }]);
    await scene.state([{ kind: 'other', ...oneDay, suspended: false }]);
    const { read } = await scene.declared();
    expect(read('A_3', 'A_6', 'A_7')).toEqual({ A_3: 'P4', A_6: '84', A_7: '0' });
  });

  /** Three days a week: 13 of October's 22 working days, the other 9 free by the schedule. */
  const threeDays = { activeDays: 13, items: item('1773') };
  const free = { kind: 'schedule', from: '2026-10-01', to: '2026-10-31', days: 9 };
  const partTime = { baseSalary: '3000', dailyHours: 4 };
  test('days outside the schedule, acknowledged on the run: neither absence nor notice', async () => {
    const scene = await absent(partTime, [], threeDays);
    expect(scene.acknowledged).toContain('RUN_DAYS');
    const { read, prepared } = await scene.declared();
    expect(read('A_3', 'A_6', 'A_7', 'A_8')).toEqual({
      A_3: 'P4',
      A_6: '52',
      A_7: '0',
      A_8: '13',
    });
    expect((await scene.authorizing(prepared.id)).notices).toBeUndefined();
  });

  test('days outside the schedule of a run posted before any answer: asked, then told by their number', async () => {
    const scene = await absent(partTime, null, threeDays);
    expect((await problemsOf(scene)).map(({ code }) => code)).toEqual(['D112_ABSENCE']);
    // Nobody acknowledged the run's days beside this answer.
    await scene.state([]);
    expect((await problemsOf(scene)).map(({ code }) => code)).toEqual(['D112_ABSENCE']);
    await scene.state([free]);
    const { read, prepared } = await scene.declared();
    expect(read('A_6', 'A_7')).toEqual({ A_6: '52', A_7: '0' });
    expect((await scene.authorizing(prepared.id)).notices).toBeUndefined();
  });

  test('eight hours, three days a week: the answer opens the run and the declaration', async () => {
    const scene = await absent({ baseSalary: '6000' }, [free], {
      activeDays: 13,
      items: item('3545'),
    });
    expect(scene.acknowledged).toEqual([]);
    const { read, prepared } = await scene.declared();
    expect(read('A_3', 'A_6', 'A_7', 'A_8')).toEqual({
      A_3: 'N',
      A_6: '104',
      A_7: '0',
      A_8: '13',
    });
    expect((await scene.authorizing(prepared.id)).notices).toBeUndefined();
  });
  /** Two weeks of leave, six of the thirteen days of work, stated from the first day to the last. */
  const twoWeeks = [free, { kind: 'unpaid', from: '2026-10-05', to: '2026-10-16' }];
  const sevenDays = { activeDays: 7, items: item('955') };
  test('leave stated over days the schedule leaves free suspends only the days of work', async () => {
    const scene = await absent(partTime, twoWeeks, sevenDays);
    const { read, prepared } = await scene.declared();
    expect(read('A_6', 'A_7', 'A_8')).toEqual({ A_6: '28', A_7: '24', A_8: '7' });
    expect((await scene.authorizing(prepared.id)).notices).toBeUndefined();
    // Without the number of free days, which a reviewer only confirmed on the run: told, not known.
    const confirmed = await absent(partTime, twoWeeks.slice(1), sevenDays);
    expect(confirmed.acknowledged).toContain('RUN_DAYS');
    const other = await confirmed.declared();
    expect(other.read('A_7')).toEqual({ A_7: '40' });
    expect((await confirmed.authorizing(other.prepared.id)).notices).toMatchObject([
      { code: 'D112_SUSPENDED_DAYS' },
    ]);
  });
  official(
    "leave beside the schedule's free days passes ANAF's validator",
    async () => {
      const scene = await absent(partTime, twoWeeks, sevenDays, new DukIntegrator(dist));
      passes(await scene.prepare());
    },
    120_000,
  );
  official(
    "eight hours, three days a week, passes ANAF's validator",
    async () => {
      const entry = { activeDays: 13, items: item('3545') };
      const scene = await absent({ baseSalary: '6000' }, [free], entry, new DukIntegrator(dist));
      passes(await scene.prepare());
    },
    120_000,
  );

  test('a whole month away that neither suspended the contract nor was paid: named, for the accountant', async () => {
    const away = { kind: 'other', from: '2026-10-01', to: '2026-10-31', suspended: false };
    const scene = await absent({ baseSalary: '6000' }, [away], { activeDays: 0, items: [] });
    const problems = await problemsOf(scene);
    expect(problems).toMatchObject([{ code: 'D112_HOURS', health: true }]);
    expect(String(problems[0]!.message)).toMatch(/Popescu Ana.*2026-10.*expertul contabil/);
  });

  test('pay under the minimum with the days of an absence counted is told, and only then', async () => {
    // 4.500 × 21 / 22 = 4.295 lei, over 4.125 × 22 / 22; with 12 days, 2.455 lei, under it.
    const told = async (activeDays: number, amount: string, to: string) => {
      const scene = await absent(
        { baseSalary: '4500' },
        [{ kind: 'other', from: '2026-10-05', to, suspended: false }],
        { activeDays, items: item(amount) },
      );
      const { prepared } = await scene.declared();
      return (await scene.authorizing(prepared.id)).notices?.map(({ code }) => code) ?? [];
    };
    expect(await told(21, '4295', '2026-10-05')).toEqual([]);
    expect(await told(12, '2455', '2026-10-16')).toEqual(['D112_ABSENCE_MINIMUM']);
  });

  const october = [{ kind: 'other', from: '2026-10-01', to: '2026-10-31', suspended: true }];
  const nobody = { activeDays: 0, items: [] };
  test('child-raising leave is stated as another absence that suspends the contract', async () => {
    const scene = await absent({ baseSalary: '6000' }, october, nobody);
    const { read, prepared } = await scene.declared();
    expect(read('asigCI', 'dataSf', 'A_6', 'A_7')).toEqual({
      asigCI: '2',
      dataSf: '30.09.2026',
      A_6: '0',
      A_7: '176',
    });
    // The box declared by an unconfirmed reading is told to whoever authorizes, and stops nothing.
    const { findings, notices } = await scene.authorizing(prepared.id);
    expect(notices).toMatchObject([
      { code: 'D112_UNINSURED', message: expect.stringContaining('neconfirmată') },
    ]);
    expect(findings.map(({ code }) => code)).toEqual(['NOT_VALIDATED']);
    // A caller who may not read health data learns of no absence.
    const [view] = await scene.s.list<Artifact>(scene.s.viewer, 'declarations.list');
    expect(JSON.stringify(view)).not.toContain('D112_UNINSURED');
    const [action] = await scene.s.list<{ preview: unknown }>(scene.s.viewer, 'actions.list');
    expect(action!.preview).toMatchObject({ kind: 'D112' });
    expect(JSON.stringify(action)).not.toContain('D112_UNINSURED');
  });
  official(
    "child-raising leave passes ANAF's validator",
    async () =>
      passes(
        await (
          await absent({ baseSalary: '6000' }, october, nobody, new DukIntegrator(dist))
        ).prepare(),
      ),
    120_000,
  );

  /** From 20 October, 9 days of the month, 6.000 × 13 / 22. */
  const begun = [{ kind: 'unpaid', from: '2026-10-20', to: '2026-10-31' }];
  const november = [{ kind: 'unpaid', from: '2026-11-01', to: '2026-11-30' }];
  const file = async (
    s: Scenario,
    artifactId: string,
    steps: readonly (typeof artifactStates)[number][] = [
      'authorized',
      'exported_for_signing',
      'signed_imported',
      'submitted',
    ],
  ) => {
    await s.db.write(async (tx) => {
      const { length } = await tx
        .select({ seq: artifactEvents.seq })
        .from(artifactEvents)
        .where(eq(artifactEvents.artifactId, artifactId));
      for (const [index, state] of steps.entries())
        await tx.insert(artifactEvents).values({
          companyId: s.company.id,
          artifactId,
          seq: length + index + 1,
          state,
          createdBy: s.owner.actorId,
        } as typeof artifactEvents.$inferInsert);
    });
  };
  const differing = async (s: Scenario) =>
    (await s.work(s.owner, { kinds: ['payroll.due'] })).filter(
      ({ subject }) => subject.id === 'D112:2026-10',
    );
  test('a leave stated month by month: the month it began in is prepared again once the next is stated', async () => {
    const scene = await absent({ baseSalary: '6000' }, begun, {
      activeDays: 13,
      items: item('3545'),
    });
    const first = await scene.declared();
    expect(first.read('dataSf', 'A_7')).toEqual({ dataSf: undefined, A_7: '72' });
    const codes = async () =>
      (await scene.authorizing(first.prepared.id)).findings.map(({ code }) => code);
    // A few days more in November change nothing of October's return.
    await scene.state([{ kind: 'unpaid', from: '2026-11-01', to: '2026-11-03' }], '2026-11');
    expect(await codes()).toEqual(['NOT_VALIDATED']);
    await scene.state(november, '2026-11');
    expect(await codes()).toEqual(['NOT_VALIDATED', 'STALE']);
    const second = await scene.declared();
    expect(second.read('dataSf', 'A_7')).toEqual({ dataSf: '19.10.2026', A_7: '72' });
  });

  test('a filed return whose leave turned out to cover a whole month waits for its correction', async () => {
    const validator = {
      id: 'validator de test',
      validate: async () => ({ ok: true, messages: [] }),
      pdf: async () => ({ ok: false, messages: [] }),
    } as unknown as DukIntegrator;
    const entry = { activeDays: 13, items: item('3545') };
    const scene = await absent({ baseSalary: '6000' }, begun, entry, validator);
    await file(scene.s, (await scene.prepare()).id);
    expect(await differing(scene.s)).toEqual([]);
    await scene.state(november, '2026-11');
    const [found, ...others] = await differing(scene.s);
    expect(others).toEqual([]);
    expect(found).toMatchObject({
      severity: 'warn',
      period: '2026-10',
      next: [{ operation: 'declarations.prepare', inputHint: { options: { rectifying: true } } }],
    });
    // It names the month, not whose days they are.
    expect(JSON.stringify(found)).not.toContain('Popescu');
    // The return prepared is a draft until it is filed, and none once ANAF rejected it.
    const { id } = await scene.prepare({ rectifying: true });
    expect(await differing(scene.s)).toHaveLength(1);
    await file(scene.s, id);
    expect(await differing(scene.s)).toEqual([]);
    await file(scene.s, id, ['rejected']);
    expect(await differing(scene.s)).toHaveLength(1);
  });

  const accepting = () =>
    ({
      id: 'validator de test',
      validate: async () => ({ ok: true, messages: [] }),
      pdf: async () => ({ ok: false, messages: [] }),
    }) as unknown as DukIntegrator;
  /** October filed, its leave then told to go on through November. */
  const differs = async () => {
    const entry = { activeDays: 13, items: item('3545') };
    const scene = await absent({ baseSalary: '6000' }, begun, entry, accepting());
    await file(scene.s, (await scene.prepare()).id);
    await scene.state(november, '2026-11');
    expect(await differing(scene.s)).toHaveLength(1);
    return scene;
  };
  test('books back to the first figures after a correction was filed: compared with the last one filed', async () => {
    const scene = await differs();
    await file(scene.s, (await scene.prepare({ rectifying: true })).id);
    expect(await differing(scene.s)).toEqual([]);
    // The first return, and an older draft, declare it so; the one ANAF has last does not.
    await scene.state([], '2026-11');
    expect(await differing(scene.s)).toHaveLength(1);
  });

  test('a corrected run waits for its D112 until it is filed, not only prepared', async () => {
    const scene = await absent(
      { baseSalary: '6000' },
      tenDays,
      cases['ten days'].entry,
      accepting(),
    );
    await file(scene.s, (await scene.prepare()).id);
    await scene.payroll([{ contractId: scene.contractId, activeDays: 12, items: item('3400') }], {
      corrects: scene.runId,
    });
    expect(await differing(scene.s)).toMatchObject([{ severity: 'block' }]);
    const { id } = await scene.prepare({ rectifying: true });
    expect(await differing(scene.s)).toMatchObject([{ severity: 'block' }]);
    await file(scene.s, id);
    expect(await differing(scene.s)).toEqual([]);
  });

  const filedOutside = async (s: Scenario) => {
    const { id } = await s.invoke<{ id: string }>(s.owner, 'questions.ask', {
      kind: 'obligation.filed',
      subject: { kind: 'obligation', id: 'D112/2026-10' },
      params: { kind: 'D112', period: '2026-10' },
    });
    await s.invoke(s.owner, 'questions.answer', {
      questionId: id,
      value: {
        registrationNumber: 'INTERNT-123',
        submittedOn: '2026-11-20',
        evidenceId: (await s.evidence('recipisa.pdf')).id,
      },
    });
  };
  test('a D112 recorded as filed outside clears it; what is stated after asks to check its content', async () => {
    const scene = await differs();
    await filedOutside(scene.s);
    expect(await differing(scene.s)).toEqual([]);
    await scene.state([...begun, { kind: 'other', ...oneDay, suspended: false }]);
    await scene.state(begun);
    expect(await differing(scene.s)).toMatchObject([
      { severity: 'warn', message: expect.stringContaining('nu este cunoscut') },
    ]);
    // Recorded again once checked, or filed from here, it is settled.
    await filedOutside(scene.s);
    expect(await differing(scene.s)).toEqual([]);
  });

  test('the item is not shown, counted or found for a reader without health data', async () => {
    const { s } = await differs();
    const [item] = await differing(s);
    // Every page: one ends early on a slow machine.
    const month = async (actor: typeof s.owner) => {
      let [after, found]: [string | null, boolean] = [null, false];
      do {
        const page: { next: string | null } = await s.invoke(actor, 'work.list', {
          limit: 200,
          ...(after ? { after } : {}),
        });
        found ||= JSON.stringify(page).includes('D112:2026-10');
        after = page.next;
      } while (after);
      return found;
    };
    expect([await month(s.owner), await month(s.viewer)]).toEqual([true, false]);
    const state = async (actor: typeof s.owner) =>
      (await s.invoke<{ state: string }>(actor, 'work.get', { id: item!.id })).state;
    expect([await state(s.owner), await state(s.viewer)]).toEqual(['open', 'resolved']);
    // Nor does the detector's public summary say what the item is about.
    const summary = detectors.find(({ code }) => code === 'D112.differs')!.summary;
    expect(summary).not.toMatch(/leave|sick|absen|\baway\b/i);
  });

  /** June 2026 has 21 working days: the instructions before July are not among the sources. */
  const june = { month: '2026-06', days: 21 };
  test('before July 2026 the hours stay the days worked and all those of the certificates, told as unconfirmed', async () => {
    const dates = { issued: '2026-06-08', from: '2026-06-08', to: '2026-06-12' };
    const scene = await absent(
      { baseSalary: '5000' },
      null,
      { sickLeave: [{ ...certificate, ...dates }], sickBase: { income: '24300', days: 121 } },
      accepting(),
      june,
    );
    const { read, prepared } = await scene.declared();
    const days = Number(read('B1_15').B1_15);
    expect(read('B1_6', 'B1_7')).toEqual({ B1_6: `${days * 8}`, B1_7: '40' });
    const { notices } = await scene.authorizing(prepared.id);
    expect(notices?.map(({ code }) => code)).toEqual(['D112_HOURS_SPLIT']);
    expect(JSON.stringify([prepared, notices])).not.toContain('605/2026');
  });

  test('before July 2026, a filed return is not said to differ by a leave stated later', async () => {
    const scene = await absent(
      { baseSalary: '6000' },
      [{ kind: 'unpaid', from: '2026-06-22', to: '2026-06-30' }],
      { activeDays: 14, items: item('4000') },
      accepting(),
      june,
    );
    const first = await scene.declared();
    await file(scene.s, first.prepared.id);
    await scene.state([{ kind: 'unpaid', from: '2026-07-01', to: '2026-07-31' }], '2026-07');
    // The books do give another date than the one filed.
    const second = await scene.declared();
    expect([first.read('dataSf').dataSf, second.read('dataSf').dataSf]).toEqual([
      undefined,
      '19.06.2026',
    ]);
    const items = await scene.s.work(scene.s.owner, { kinds: ['payroll.due'] });
    expect(items.filter(({ subject }) => subject.id.startsWith('D112:'))).toEqual([]);
  });

  /** Ill a week of June, the rest of the month without a day worked. */
  const juneIdle = async (validator?: DukIntegrator) => {
    const sick = {
      ...certificate,
      issued: '2026-06-08',
      from: '2026-06-08',
      to: '2026-06-12',
    };
    const entry = {
      activeDays: 0,
      sickLeave: [sick],
      sickBase: { income: '24300', days: 121 },
    };
    return absent({ baseSalary: '5000' }, null, entry, validator, june);
  };
  /** On unpaid leave the whole of June. */
  const juneAway = async (validator?: DukIntegrator) =>
    absent(
      { baseSalary: '6000' },
      [{ kind: 'unpaid', from: '2026-06-01', to: '2026-06-30' }],
      { activeDays: 0, items: [] },
      validator,
      june,
    );
  test('before July 2026, a month the validator would refuse: the employer’s days worked, the leave suspended', async () => {
    const paid = await juneIdle();
    const sick = await paid.declared();
    expect(sick.read('B1_6', 'B1_7')).toEqual({ B1_6: '32', B1_7: '8' });
    expect((await paid.authorizing(sick.prepared.id)).notices).toMatchObject([
      { code: 'D112_HOURS_SPLIT', message: expect.stringContaining('trecute ca lucrate') },
    ]);
    const away = await juneAway();
    const { read, prepared } = await away.declared();
    expect(read('A_6', 'A_7')).toEqual({ A_6: '0', A_7: '168' });
    const { notices } = await away.authorizing(prepared.id);
    expect(notices?.find(({ code }) => code === 'D112_HOURS_SPLIT')?.message).toContain(
      'sunt trecute ca suspendate, pentru că',
    );
    // Beside days worked, leave enters neither field, and nobody is asked what the days were.
    const partly = await absent(
      { baseSalary: '6000' },
      null,
      { activeDays: 16, items: item('4571') },
      undefined,
      june,
    );
    const some = await partly.declared();
    expect(some.read('A_6', 'A_7')).toEqual({ A_6: '128', A_7: '0' });
    expect((await partly.authorizing(some.prepared.id)).notices).toMatchObject([
      { code: 'D112_HOURS_SPLIT', message: expect.stringContaining('nici ca suspendate') },
    ]);
    expect(JSON.stringify(notices)).not.toContain('605/2026');
  });
  for (const [name, scene] of [
    ['the employer’s sick days in a month without a day worked', juneIdle],
    ['a month of unpaid leave', juneAway],
  ] as const)
    official(
      `before July 2026, ${name} passes ANAF's validator`,
      async () => passes(await (await scene(new DukIntegrator(dist))).prepare({}, june.month)),
      120_000,
    );

  test('a leave of a month that covers no calendar month whole is declared without dates, and told', async () => {
    const scene = await absent(
      { baseSalary: '6000' },
      [{ kind: 'unpaid', from: '2026-10-12', to: '2026-11-20' }],
      { activeDays: 7, items: item('1909') },
    );
    const { read, prepared } = await scene.declared();
    expect(read('dataSf', 'A_7')).toEqual({ dataSf: undefined, A_7: '120' });
    expect((await scene.authorizing(prepared.id)).notices).toMatchObject([
      {
        code: 'D112_LEAVE_MONTH',
        message: expect.stringContaining('12.10.2026–20.11.2026'),
      },
    ]);
  });

  test('an answer changed since the run stops the declaration until one of them is corrected', async () => {
    const scene = await absent({ baseSalary: '6000' }, tenDays, {
      activeDays: 12,
      items: item('3273'),
    });
    expect((await scene.prepare()).state).toBe('prepared');
    await scene.state([{ kind: 'unpaid', from: '2026-10-05', to: '2026-10-20' }]);
    expect(await problemsOf(scene)).toMatchObject([
      {
        code: 'D112_ABSENCE_RUN',
        message: expect.stringMatching(/12 zile lucrătoare.*10 zile nelucrate/),
      },
    ]);
  });

  /** Ill 19–23 October, then on unpaid leave to the end of November. */
  const sickThenAway = async (validator?: DukIntegrator) => {
    const scene = await absent(
      { baseSalary: '5000' },
      null,
      { activeDays: 12, sickLeave: [certificate], sickBase: { income: '24300', days: 121 } },
      validator,
    );
    await scene.state([
      {
        kind: 'medical',
        from: '2026-10-19',
        to: '2026-10-23',
        code: '01',
        certificateEvidenceId: (await scene.s.evidence('certificat.pdf')).id,
      },
      { kind: 'unpaid', from: '2026-10-26', to: '2026-11-30' },
    ]);
    return scene;
  };
  test('sick leave right before the unpaid one: the insured leaves after it, and the reading is told', async () => {
    const scene = await sickThenAway();
    const { read, prepared } = await scene.declared();
    // 12 days worked and 4 paid by the employer; the first sick day and 5 of unpaid leave.
    expect(read('dataSf', 'B1_6', 'B1_7')).toEqual({
      dataSf: '23.10.2026',
      B1_6: '128',
      B1_7: '48',
    });
    expect((await scene.authorizing(prepared.id)).notices).toMatchObject([
      { code: 'D112_LEAVE_SICK' },
    ]);
  });
  official(
    "sick leave right before the unpaid one passes ANAF's validator",
    async () => passes(await (await sickThenAway(new DukIntegrator(dist))).prepare()),
    120_000,
  );

  /** Ill 5–9 October beside a month worked, or beside unpaid leave for the rest of it. */
  const ill = async (worked: boolean, validator?: DukIntegrator) => {
    const sick = { ...certificate, issued: '2026-10-05', from: '2026-10-05', to: '2026-10-09' };
    const scene = await absent(
      { baseSalary: '5000' },
      null,
      {
        ...(worked ? {} : { activeDays: 0 }),
        sickLeave: [sick],
        sickBase: { income: '24300', days: 121 },
      },
      validator,
    );
    if (!worked)
      await scene.state([
        {
          kind: 'medical',
          from: sick.from,
          to: sick.to,
          code: '01',
          certificateEvidenceId: (await scene.s.evidence('certificat.pdf')).id,
        },
        { kind: 'unpaid', from: '2026-10-01', to: '2026-10-02' },
        { kind: 'unpaid', from: '2026-10-12', to: '2026-10-31' },
      ]);
    return scene;
  };
  const shapes = [
    ['beside days worked', true, { B1_6: '168', B1_7: '8', B1_15: '17', B3_1: '4' }],
    ['in a month without a day worked', false, { B1_6: '32', B1_7: '144', B1_15: '0', B3_1: '4' }],
  ] as const;
  for (const [name, worked, fields] of shapes) {
    test(`the sick days the employer pays for are hours worked, ${name}`, async () => {
      const { read } = await (await ill(worked)).declared();
      expect(read(...Object.keys(fields))).toEqual(fields);
    });
    official(
      `sick days the employer pays for, ${name}, pass ANAF's validator`,
      async () => passes(await (await ill(worked, new DukIntegrator(dist))).prepare()),
      120_000,
    );
  }

  test('a D112 prepared when those days were declared suspended is stale, and once filed shown to differ', async () => {
    const scene = await ill(true, accepting());
    const { s } = scene;
    const [run] = await s.list<{ id: string }>(s.owner, 'payroll.runs.list');
    // As the engine recorded it then: neither its inputs nor its summary say how the days are
    // declared.
    const kind = d112Declaration(secret, () => Promise.reject(new Error('no rules are read')));
    const inputs = await s.db.read((tx) => kind.inputs(tx, s.company.id, '2026-10'));
    const then = inputs.filter(({ version }) => version !== 'worked');
    expect(inputs.length - then.length).toBe(1);
    const id = randomUUID();
    const evidenceId = (await s.evidence('D112.xml')).id;
    await s.db.write(async (tx) => {
      await tx.insert(artifacts).values({
        id,
        companyId: s.company.id,
        kind: 'D112',
        period: '2026-10',
        format: kind.format('2026-10')!,
        inputHash: hashOf(then),
        evidenceId,
        xmlHash: 'b'.repeat(64),
        createdBy: s.owner.actorId,
      });
      for (const [index, state] of (['prepared', 'validated_official'] as const).entries())
        await tx.insert(artifactEvents).values({
          companyId: s.company.id,
          artifactId: id,
          seq: index + 1,
          state,
          detail: index ? null : JSON.stringify({ month: '2026-10', insured: 2, runId: run!.id }),
          createdBy: s.owner.actorId,
        } as typeof artifactEvents.$inferInsert);
    });
    // Prepared only, it is prepared again; filed, it waits for its correction.
    expect((await scene.authorizing(id)).findings.map(({ code }) => code)).toEqual(['STALE']);
    expect(await differing(s)).toEqual([]);
    await file(s, id);
    expect(await differing(s)).toMatchObject([{ period: '2026-10', severity: 'warn' }]);
    const { id: rectifying } = await scene.prepare({ rectifying: true });
    expect(await differing(s)).toHaveLength(1);
    await file(s, rectifying);
    expect(await differing(s)).toEqual([]);
  });
});

describe('D112 for January 2026, in the structure of 01–06/2026', () => {
  const firstHalf = path.join(import.meta.dir, '../../../..', '.validators/anaf-d112-0126/dist');
  const both =
    DukIntegrator.available(dist) && DukIntegrator.available(firstHalf) && Bun.which('java')
      ? test
      : test.skip;

  /** Ill 12–23 January (code 01), on maternity leave all month (08), and after a work accident
   * the pension house confirmed 19–30 January (03), each on a base from a stage certificate. */
  const january = async (validator?: DukIntegrator) => {
    const scene = await employer(validator);
    const sick = await scene.hire(['Popescu', 'Ana'], cnp('290050117002'), { baseSalary: '6000' });
    const mother = await scene.hire(['Ionescu', 'Maria'], cnp('291030117002'), {
      baseSalary: '6000',
    });
    const injured = await scene.hire(['Georgescu', 'Ion'], cnp('185072217002'), {
      baseSalary: '6000',
    });
    const certificate = (number: string, code: string, from: string, to: string) => ({
      series: 'CCMAM',
      number,
      code,
      issued: from,
      from,
      to,
      place: 'ambulatory',
      diagnosis: '101',
    });
    const run = await scene.s.invoke<{
      id: string;
      issues: number;
      lines: { name: string; cash: string; cas: string; cass: string; tax: string }[];
    }>(scene.s.owner, 'payroll.runs.prepare', {
      month: '2026-01',
      entries: [
        {
          contractId: sick.contractId,
          sickLeave: [certificate('2001', '01', '2026-01-12', '2026-01-23')],
          sickBase: { income: '36000', days: 127 },
        },
        {
          contractId: mother.contractId,
          activeDays: 0,
          sickLeave: [
            { ...certificate('2002', '08', '2026-01-01', '2026-01-31'), diagnosis: '806' },
          ],
          sickBase: { income: '24300', days: 123 },
        },
        {
          contractId: injured.contractId,
          sickLeave: [
            {
              ...certificate('2003', '03', '2026-01-19', '2026-01-30'),
              place: 'hospital',
              diagnosis: 'S52',
              accidentConfirmed: true,
            },
          ],
          sickBase: { income: '6000', days: 18 },
        },
      ],
    });
    const recognized = await scene.s.propose('payroll.recognize', {
      runId: run.id,
      month: '2026-01',
      round: 1,
      authorityId: scene.anaf.id,
    });
    await scene.s.post(await scene.s.approve(recognized));
    const prepared = await scene.s.invoke<Artifact & { xmlHash: string }>(
      scene.s.owner,
      'declarations.prepare',
      {
        kind: 'D112',
        period: '2026-01',
        options: {
          declarant: { lastName: 'Popescu', firstName: 'Ana', role: 'Administrator' },
          caen: '6201',
          phone: '0236000000',
        },
      },
    );
    const xml = prepared.xmlHash
      ? (await scene.s.objects.get(scene.s.company.id, prepared.xmlHash)).toString()
      : '';
    return { ...scene, run, recognized, prepared, xml };
  };

  test('computes the month from the register of January 2026 and declares it without the fields 07/2026 added', async () => {
    const { run, recognized, prepared, xml } = await january();
    expect(run.issues).toBe(0);
    // Popescu: 283.46 lei a day × 65% (12 days), none lost (issued before 1 February): 5 days by
    // the employer (921 lei) and 5 by FNUASS (921 lei); 8 of the 18 days worked, 6,000 × 8 / 18.
    // Ionescu: 197.56 lei a day × 85% × 18 days = 3,023 lei, all from FNUASS, untaxed.
    // Georgescu: 333.33 lei a day × 80%: 3 days by the employer (800 lei), 7 by the state social
    // insurance budget (1,867 lei).
    expect(run.lines.map((line) => [line.name, line.cash])).toEqual([
      ['Georgescu Ion', '5334.00'],
      ['Ionescu Maria', '3023.00'],
      ['Popescu Ana', '4509.00'],
    ]);
    expect(
      recognized.effect?.lines.map((line) => `${line.side} ${line.account} ${line.amount}`),
    ).toEqual(expect.arrayContaining(['D 4382 5811.00']));
    expect(prepared.state).toBe('prepared');
    expect(xml.match(/<asiguratD [^>]*\/>/g)?.sort()).toEqual([
      '<asiguratD D_1="CCMAM" D_2="2001" D_5="12.01.2026" D_6="12.01.2026" D_7="23.01.2026"' +
        ' D_9="01" D_10="3" D_14="5" D_15="5" D_16="10" D_17="36000" D_18="127" D_19="283.46"' +
        ' D_20="921" D_21="921" D_23="101" D_28="65"/>',
      '<asiguratD D_1="CCMAM" D_2="2002" D_5="01.01.2026" D_6="01.01.2026" D_7="31.01.2026"' +
        ' D_9="08" D_10="3" D_14="0" D_15="18" D_16="18" D_17="24300" D_18="123" D_19="197.56"' +
        ' D_20="0" D_21="3023" D_23="806"/>',
    ]);
    for (const field of ['D_9b', 'D_14a', 'D_15a', 'D_16a', 'B3_7D', 'C2_155', 'C2_156'])
      expect([field, xml.includes(` ${field}=`)]).toEqual([field, false]);
    expect(xml).toContain('C2_31="1" C2_32="18" C2_34="18" C2_36="3023"');
    expect(xml).toContain('C2_T6="3944"');
    expect(xml).toMatch(/B3_8="10" B3_9="1867" B3_10="800" B3_11="2667"/);
    expect(xml).toContain('C3_11="1" C3_12="10" C3_13="2667" C3_14="1867"');
    expect(xml).toContain('C1_7="1867"');
  }, 120_000);

  both(
    "passes ANAF's J26.0.3, published for 01–06/2026, and the general kit's J27.0.8",
    async () => {
      const { prepared, xml } = await january(new DukIntegrator(dist));
      expect([prepared.state, prepared.steps.at(-1)?.detail ?? null]).toEqual([
        'validated_official',
        null,
      ]);
      expect(
        await new DukIntegrator(firstHalf).validate('D112', new TextEncoder().encode(xml)),
      ).toEqual({ ok: true, messages: [] });
    },
    120_000,
  );
});
