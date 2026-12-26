import { describe, expect, test } from 'bun:test';
import { procedureDefinitions, procedureVersions } from '../src/ro/procedure';
import { calculatePay, payrollDefinitions, payrollVersions } from '../src/ro/payroll';
import {
  calendarDays,
  differencesCarried,
  sickDifference,
  sickIndemnity,
  sickLeaveDefinitions,
  sickLeaveVersions,
  type SickBase,
  type SickCertificate,
  type SickEpisode,
} from '../src/ro/payroll/sick-leave';
import { ParameterRegister, RuleContext } from '../src/rules';
import type { LocalDate, Month } from '../src/time';

const rules = () =>
  new RuleContext(
    new ParameterRegister(
      [...payrollDefinitions, ...sickLeaveDefinitions, ...procedureDefinitions],
      [...payrollVersions, ...sickLeaveVersions, ...procedureVersions],
    ),
    'preview',
  );
const certificate = (from: string, to: string, extra: Partial<SickCertificate> = {}) => ({
  series: 'CCMAM',
  number: '1001',
  code: '01',
  issued: from as LocalDate,
  from: from as LocalDate,
  to: to as LocalDate,
  continuation: false,
  hospitalized: false,
  ...extra,
});
// Six months at 4,050 lei over the 121 working days of January to June 2026.
const base = { income: 6n * 405_000n, days: 121 };
const fresh = {};
/** The indemnity of a certificate, by default the only one of its episode. */
const indemnityOf = (
  item: SickCertificate,
  income: SickBase,
  episode: Partial<SickEpisode>,
  context: RuleContext,
) =>
  sickIndemnity(
    item,
    income,
    { from: item.from, days: calendarDays(item.from, item.to), reduced: false, ...episode },
    context,
  );

describe('sick leave for ordinary illness', () => {
  test('the first working day is not paid; the employer pays the working days of calendar days 2 to 6', () => {
    const { result, issues } = indemnityOf(
      certificate('2026-09-07', '2026-09-11'),
      base,
      fresh,
      rules(),
    );
    expect(issues).toEqual([]);
    // 24,300 / 121 = 200.826…, truncated to 200.82; 55% for up to 7 days; 4 paid days.
    expect(result).toMatchObject({
      days: 5,
      unpaidDays: 1,
      employerDays: 4,
      fundDays: 0,
      dailyAverage: 20_082n,
      percent: '55',
      employer: 44_200n,
      fund: 0n,
    });
  });

  test('a longer certificate: 65%, the fund pays after the employer’s calendar days', () => {
    const { result } = indemnityOf(certificate('2026-09-07', '2026-09-20'), base, fresh, rules());
    expect(result).toMatchObject({
      days: 10,
      unpaidDays: 1,
      employerDays: 4,
      fundDays: 5,
      percent: '65',
      employer: 52_200n,
      fund: 65_300n,
    });
  });

  test('the employer’s window is of calendar days: a weekend or a holiday consumes it', () => {
    const days = (from: string, to: string, extra: Partial<SickCertificate> = {}) => {
      const { result } = indemnityOf(certificate(from, to, extra), base, fresh, rules());
      return [result!.unpaidDays, result!.employerDays, result!.fundDays];
    };
    // Wednesday 9 September: days 2 to 6 are Thursday to Monday, three of them working.
    expect(days('2026-09-09', '2026-09-15')).toEqual([1, 3, 1]);
    // Friday: Saturday to Wednesday.
    expect(days('2026-09-11', '2026-09-18')).toEqual([1, 3, 2]);
    // Hospitalized, no day lost: days 1 to 5, Wednesday to Sunday.
    expect(days('2026-09-09', '2026-09-15', { hospitalized: true })).toEqual([0, 3, 2]);
    // Norms art. 31, example 1, with the days the engine's calendar gives: 1 and 2 January are
    // holidays, so of days 1 to 5 of January 2026 only the 5th is working.
    expect(days('2026-01-01', '2026-01-12')).toEqual([0, 1, 3]);
    // A work accident: the first three calendar days of incapacity (Legea nr. 346/2002 art. 34).
    expect(days('2026-10-09', '2026-10-16', { code: '03' })).toEqual([0, 1, 5]);
  });

  test('the percentage is the whole episode’s; what it adds to a paid certificate is a difference', () => {
    const first = certificate('2026-09-07', '2026-09-11');
    const alone = indemnityOf(first, base, fresh, rules()).result!;
    expect(alone).toMatchObject({ percent: '55', employer: 44_200n });
    // Prolonged to 18 September: 12 days, 65% from the first.
    const prolonged = indemnityOf(first, base, { days: 12 }, rules()).result!;
    expect(prolonged).toMatchObject({ percent: '65', employer: 52_200n });
    expect(sickDifference(alone, '65')).toEqual({ employer: 8_000n, fund: 0n });
    expect(indemnityOf(first, base, { days: 16 }, rules()).result!.percent).toBe('75');
    // Paid with the next month from July 2026 (art. 17 alin. (1^2)).
    const issued = '2026-07-01' as LocalDate;
    expect(differencesCarried(rules(), '2026-07' as Month, issued)).toBe(true);
    expect(differencesCarried(rules(), '2026-06' as Month, '2026-06-01' as LocalDate)).toBe(false);
  });

  test('who loses no day, by the certificate’s date', () => {
    const lost = (from: string, to: string, extra: Partial<SickCertificate>) =>
      indemnityOf(certificate(from, to, extra), base, fresh, rules()).result!.unpaidDays;
    // The exceptions are for leaves granted from 1 June 2026 (OUG nr. 91/2025 art. VI alin. (4)).
    for (const extra of [
      { hospitalized: true },
      { nationalProgramme: true },
      { code: '08' },
      { code: '15' },
      { code: '17' },
    ]) {
      expect(lost('2026-05-04', '2026-05-08', extra)).toBe(1);
      expect(lost('2026-06-02', '2026-06-05', extra)).toBe(0);
    }
    // A work accident is Legea nr. 346/2002's: never reduced.
    expect(lost('2026-05-04', '2026-05-08', { code: '03' })).toBe(0);
  });

  test('severe burns of a work accident: 100%; not of an ordinary illness', () => {
    const burns = { severeBurns: true };
    expect(
      indemnityOf(
        certificate('2026-10-05', '2026-10-09', { code: '03', ...burns }),
        base,
        fresh,
        rules(),
      ).result!.percent,
    ).toBe('100');
    expect(
      indemnityOf(certificate('2026-10-05', '2026-10-09', burns), base, fresh, rules()).issues[0]!
        .code,
    ).toBe('SICK_BURNS');
  });

  test('a continuation is not reduced again and stays in the episode’s window', () => {
    const { result } = indemnityOf(
      certificate('2026-09-14', '2026-09-18', { continuation: true }),
      base,
      {
        from: '2026-09-07' as LocalDate,
        days: 12,
        reduced: true,
        employerThrough: '2026-09-12' as LocalDate,
      },
      rules(),
    );
    expect(result).toMatchObject({ unpaidDays: 0, employerDays: 0, fundDays: 5, percent: '65' });
  });

  test('an episode begun on days off leaves its day to the certificate that continues it', () => {
    // Saturday 31 October; then as if the episode were one certificate, Sunday to Friday.
    const saturday = indemnityOf(certificate('2026-10-31', '2026-10-31'), base, fresh, rules());
    expect(saturday.result).toMatchObject({ days: 0, unpaidDays: 0, owed: true });
    const episode = { from: '2026-10-31' as LocalDate, days: 7, owedBy: '01' };
    const next = (extra: Partial<SickCertificate>, more: object = {}) =>
      indemnityOf(
        certificate('2026-11-01', '2026-11-06', { continuation: true, ...extra }),
        base,
        { ...episode, ...more },
        rules(),
      );
    expect(next({}).result).toMatchObject({ unpaidDays: 1, employerDays: 3, fundDays: 1 });
    expect(next({}, { owedBy: undefined }).result).toMatchObject({ unpaidDays: 0 });
    expect(next({ hospitalized: true }).result).toMatchObject({ unpaidDays: 0, owed: false });
    // Another code: the norms take the day from the initial certificate, so it is asked.
    expect(next({ code: '06' }).issues.map((issue) => issue.code)).toEqual(['SICK_LOST_DAY']);
    expect(next({ code: '06' }, { lostDayDecided: false }).result).toMatchObject({
      unpaidDays: 0,
      lostDayOpen: true,
    });
    // The programme is asked first: its patient loses no day, and only another's is then asked.
    const asked = (extra: Partial<SickCertificate>) =>
      next({ code: '14', ...extra }).issues.map((issue) => issue.code);
    expect(asked({})).toEqual(['SICK_PROGRAMME']);
    expect(asked({ nationalProgramme: true })).toEqual([]);
    expect(asked({ nationalProgramme: false })).toEqual(['SICK_LOST_DAY']);
    // Nothing to decide where no day would be lost, or the law settles it.
    for (const extra of [
      {},
      { code: '08' },
      { code: '06', hospitalized: true },
      { code: '14', nationalProgramme: true },
    ])
      expect(next(extra).result!.lostDayOpen).toBe(false);
    // One issued in January owes none.
    expect(
      indemnityOf(certificate('2026-01-31', '2026-01-31'), base, fresh, rules()).result,
    ).toMatchObject({ days: 0, owed: false });
  });

  test('the codes hold through June 2027, the horizon they were read to', () => {
    const codes = (day: string) => () =>
      rules().param('ro.sick.codes', 'medical_certificate_issue_date', day as LocalDate);
    expect(codes('2027-06-30')).not.toThrow();
    expect(codes('2027-07-01')).toThrow();
  });

  test('issued in January 2026, before OUG 91/2025 art. II: no day lost, the employer pays the first five', () => {
    // 12–23 January: 10 working days at 65%; 5 by the employer, 5 by the fund.
    const { result, issues } = indemnityOf(
      certificate('2026-01-12', '2026-01-23'),
      base,
      fresh,
      rules(),
    );
    expect(issues).toEqual([]);
    expect(result).toMatchObject({
      days: 10,
      unpaidDays: 0,
      employerDays: 5,
      fundDays: 5,
      percent: '65',
      employer: 65_300n,
      fund: 65_300n,
    });
    // Issued in January, it keeps every day even when it starts in February (the D112
    // structure's exception); one issued on 2 February loses its first.
    const february = certificate('2026-02-02', '2026-02-06');
    expect(
      indemnityOf({ ...february, issued: '2026-01-30' as LocalDate }, base, fresh, rules()).result,
    ).toMatchObject({ unpaidDays: 0, employerDays: 5 });
    expect(indemnityOf(february, base, fresh, rules()).result).toMatchObject({
      unpaidDays: 1,
      employerDays: 4,
    });
    // Maternity and a work accident in January, at their codes' percentages.
    expect(
      indemnityOf(certificate('2026-01-01', '2026-01-31', { code: '08' }), base, fresh, rules())
        .result,
    ).toMatchObject({ days: 18, unpaidDays: 0, employerDays: 0, fundDays: 18, percent: '85' });
    expect(
      indemnityOf(certificate('2026-01-19', '2026-01-30', { code: '03' }), base, fresh, rules())
        .result,
    ).toMatchObject({ days: 10, unpaidDays: 0, employerDays: 3, fundDays: 7, percent: '80' });
  });

  test('a hospitalized patient loses no day', () => {
    const { result } = indemnityOf(
      certificate('2026-09-07', '2026-09-11', { hospitalized: true }),
      base,
      fresh,
      rules(),
    );
    expect(result).toMatchObject({ unpaidDays: 0, employerDays: 5 });
  });

  test('what the texts leave open is an issue, never an amount', () => {
    const codes = (cert: SickCertificate) =>
      indemnityOf(cert, base, fresh, rules()).issues.map((issue) => issue.code);
    expect(codes(certificate('2026-09-01', '2026-09-15'))).toEqual(['SICK_TIER']);
    expect(codes(certificate('2026-09-07', '2026-09-11', { code: '10' }))).toEqual(['SICK_CODE']);
    expect(codes(certificate('2026-09-28', '2026-10-02'))).toEqual(['SICK_DATES']);
    expect(codes(certificate('2025-12-08', '2025-12-12'))).toEqual(['RULE_GAP']);
    expect(
      indemnityOf(certificate('2026-09-07', '2026-09-11'), { income: 0n, days: 0 }, fresh, rules())
        .issues[0]?.code,
    ).toBe('SICK_BASE');
  });

  test('in the payroll: taxed, in the CAS and CASS bases, and the fund’s part out of CAM', () => {
    const sick = { employer: 65_300n, fund: 52_200n };
    // September 2026 has 22 working days; 10 were on sick leave.
    const { result, issues } = calculatePay(
      {
        month: '2026-09' as Month,
        baseSalary: 600_000n,
        dailyHours: 8,
        mainJob: true,
        workingDays: 22,
        activeDays: 12,
        items: [
          { kind: 'salary', amount: 327_273n, label: 'Salariu de bază' },
          { kind: 'sick_employer', amount: sick.employer, label: 'Concediu medical (angajator)' },
          { kind: 'sick_fund', amount: sick.fund, label: 'Concediu medical (FNUASS)' },
        ],
        dependents: 0,
        under26: false,
        childrenInSchool: 0,
        unionDues: 0n,
        minimumExemption: null,
      },
      rules(),
    );
    expect(issues).toEqual([]);
    const cash = 327_273n + sick.employer + sick.fund;
    expect(result).toMatchObject({
      cash,
      casBase: cash,
      cassBase: cash,
      camBase: cash - sick.fund,
      sickEmployer: sick.employer,
      sickFund: sick.fund,
      casEmployer: 0n,
    });
  });
});
