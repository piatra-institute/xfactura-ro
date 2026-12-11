import { expect } from 'bun:test';
import path from 'node:path';
import { scenario } from '../../packages/xfactura-api/test/engine/scenario';
import { roRegister } from '../../packages/xfactura-core/src/ro/register';
import { ParameterRegister } from '../../packages/xfactura-core/src/rules';
import { collectKeysUsed } from '../rules/keys-used';

/** A mandate at the main job and a retroactive correction extend the existing payroll corpus. */
export async function payrollRuleBranches(): Promise<string[]> {
  const base = roRegister();
  const reads = new Set<string>();
  const register = new ParameterRegister(
    base.keys().map((key) => base.definition(key)),
    base.versions,
    {
      onRead: (key) => {
        reads.add(key);
      },
    },
  );
  const s = await scenario({ register });
  try {
    for (const [axis, value] of [
      ['employer', 'yes'],
      ['policy.payroll.employer_share', '635'],
      ['income_tax', 'profit'],
    ])
      await s.invoke(s.owner, 'profile.record', {
        axis,
        value,
        effectiveFrom: '2026-01-01',
        evidenceId: (await s.evidence()).id,
      });
    const authority = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
      kind: 'ro_public_institution',
      country: 'RO',
      name: 'ANAF',
    });
    const body = '180072217002';
    const control =
      [2, 7, 9, 1, 4, 6, 3, 5, 8, 2, 7, 9].reduce(
        (sum, weight, i) => sum + weight * Number(body[i]),
        0,
      ) % 11;
    const employee = await s.invoke<{ id: string }>(s.owner, 'payroll.employees.record', {
      lastName: 'Sintetic',
      firstName: 'Exemplu',
      cnp: body + (control === 10 ? 1 : control),
      healthFund: 'RO-GL',
    });
    await s.invoke(s.owner, 'payroll.contracts.record', {
      employeeId: employee.id,
      kind: 'mandate',
      number: 'Mandat-sintetic',
      startDate: '2026-01-01',
      effectiveFrom: '2026-01-01',
      dailyHours: 8,
      mainJob: true,
      baseSalary: '3000',
      occupation: '112014',
    });
    reads.clear();
    const first = await s.invoke<{ id: string; round: number; issues: number }>(
      s.owner,
      'payroll.runs.prepare',
      { month: '2026-10', workingDays: 22 },
    );
    expect(first.issues).toBe(0);
    expect(reads.has('ro.payroll.mandate.deduction')).toBe(true);
    const observed = new Set(reads);
    await s.book('payroll.recognize', {
      runId: first.id,
      month: '2026-10',
      round: first.round,
      authorityId: authority.id,
    });
    reads.clear();
    const correction = await s.invoke<{ issues: number }>(s.owner, 'payroll.runs.prepare', {
      month: '2026-10',
      workingDays: 22,
      correction: { reason: 'retroactive', evidenceId: (await s.evidence()).id },
    });
    expect(correction.issues).toBe(0);
    expect(reads.has('ro.payroll.correction.retroactive')).toBe(true);
    for (const key of reads) observed.add(key);
    const report = collectKeysUsed({ dbPath: path.join(s.directory, 'books.db') });
    for (const key of observed)
      expect(report.keys.find((row) => row.key === key)?.table.payroll, key).toBe(2);
    return [...observed];
  } finally {
    await s.dispose();
  }
}
