import { z } from 'zod';
import {
  financialYearOf,
  itemLinesKey,
  turnoverKey,
  type AccountTurnover,
  type Effect,
  type FiscalYear,
  type Issue,
  type LineSpec,
  type Loaded,
  type Treatment,
  type TurnoverQuery,
} from '../../kernel';
import { divRound, formatMoney, parseMoney } from '../../money';
import { addDays, isLocalDate, type LocalDate } from '../../time';

const block = (code: string, message: string, path?: string): Issue => ({
  code,
  severity: 'block',
  message,
  ...(path === undefined ? {} : { path }),
});
const localDate = z.string().refine((value): boolean => isLocalDate(value));
const always = '1900-01-01' as LocalDate;
const net = (rows: readonly AccountTurnover[], prefix: string) =>
  rows
    .filter((row) => row.account.startsWith(prefix))
    .reduce((sum, row) => sum + row.credit - row.debit, 0n);

const closingQuery = (yearEnd: string): TurnoverQuery => ({
  prefixes: ['6', '7'],
  from: `${yearEnd.slice(0, 4)}-01-01` as LocalDate,
  to: yearEnd as LocalDate,
});

/** What the year's closings brought to 121, by the application or by hand during the year: the
 * accounts as before them, less what is still open on them. */
const closedQueries = (yearEnd: string) => {
  const open = closingQuery(yearEnd);
  return { open, before: { ...open, beforeClosing: true } satisfies TurnoverQuery };
};
const closedOn121 = (loaded: Loaded, yearEnd: string, prefix = '') => {
  const { open, before } = closedQueries(yearEnd);
  return (
    net(loaded.turnover.get(turnoverKey(before)) ?? [], prefix) -
    net(loaded.turnover.get(turnoverKey(open)) ?? [], prefix)
  );
};

export const resultClosingInput = z
  .object({
    /** The last day of the financial year. */
    yearEnd: localDate,
    /** The closing note (nota contabilă de închidere). */
    evidenceId: z.uuid(),
  })
  .strict();
export type ResultClosingInput = z.infer<typeof resultClosingInput>;

/** The tag of the 121 lines a year's closing books its result on, which the legal reserve and the
 * transfer to retained earnings read. */
export const resultTag = (yearEnd: string) => `year-result:${yearEnd}`;

/**
 * The year's result: every expense (6xx) and revenue (7xx) account brought to zero against 121 on
 * the year's last day, in the closing journal, so the next year opens with none of them. 121 is
 * credited with class 7 and debited with class 6, each its own line (OMFP nr. 1.802/2014, the
 * function of account 121), and both carry the year's tag (`resultTag`). A later entry of the year
 * in classes 6 or 7 makes it stale.
 */
export const resultClosing: Treatment<ResultClosingInput> = {
  id: 'year.closeResult',
  version: 2,
  description:
    'Închiderea conturilor de cheltuieli și venituri în contul 121 la sfârșitul exercițiului.',
  input: resultClosingInput,
  agent: true,
  summary: 'Year-end closing of the expense and revenue accounts into account 121.',
  toolset: 'close',
  subject: (input) => `year-result:${input.yearEnd}`,
  plan: (input) => ({ evidence: [input.evidenceId], turnover: [closingQuery(input.yearEnd)] }),
  evaluate(input, loaded) {
    const issues: Issue[] = [];
    const year = financialYearOf(loaded, input.yearEnd as LocalDate);
    if (!year || year.to !== input.yearEnd)
      return {
        effect: null,
        issues: [
          block('YEAR_END', 'Data nu este ultima zi a unui exercițiu financiar.', 'yearEnd'),
        ],
      };
    // The closing reads the calendar year: a modified financial year is not supported yet.
    if (year.from !== closingQuery(input.yearEnd).from)
      return {
        effect: null,
        issues: [block('YEAR_START', 'Exercițiile financiare modificate nu sunt încă suportate.')],
      };
    if (!loaded.evidence.has(input.evidenceId))
      issues.push(block('EVIDENCE', 'Documentul justificativ nu este disponibil.', 'evidenceId'));
    const rows = (loaded.turnover.get(turnoverKey(closingQuery(input.yearEnd))) ?? []).filter(
      (row) => row.debit !== row.credit,
    );
    if (!rows.length)
      issues.push(
        block('NOTHING_TO_CLOSE', 'Conturile de cheltuieli și venituri sunt deja închise.'),
      );
    if (issues.length) return { effect: null, issues };

    const lines: LineSpec[] = rows.map((row) => {
      const balance = row.debit - row.credit;
      return {
        account: row.account,
        side: balance > 0n ? 'C' : 'D',
        bani: balance > 0n ? balance : -balance,
        // The year's profit tax, which the legal reserve's base adds back.
        ...(row.account.startsWith('691') ? { analytics: { item: resultTag(input.yearEnd) } } : {}),
      };
    });
    const result = rows.reduce((sum, row) => sum + row.credit - row.debit, 0n);
    for (const bani of [net(rows, '7'), net(rows, '6')])
      if (bani !== 0n)
        lines.push({
          account: '121',
          side: bani > 0n ? 'C' : 'D',
          bani: bani > 0n ? bani : -bani,
          analytics: { item: resultTag(input.yearEnd) },
        });
    const effect: Effect = {
      schema: 'effect@1',
      date: input.yearEnd as LocalDate,
      journalClass: 'general',
      journalCode: 'INCHIDERE',
      description: `Închiderea conturilor de venituri și cheltuieli ${year.from.slice(0, 4)}`,
      lines,
      openItems: [],
      taxEntries: [],
      schedules: [],
      explanation: {
        summary: `${result >= 0n ? 'Profit' : 'Pierdere'} ${formatMoney(result >= 0n ? result : -result, 'RON')} lei din ${rows.length} conturi.`,
        details: {
          year: year.from.slice(0, 4),
          revenue: formatMoney(net(rows, '7'), 'RON'),
          expenses: formatMoney(-net(rows, '6'), 'RON'),
          result: formatMoney(result, 'RON'),
        },
      },
    };
    return { effect, issues };
  },
};

export const legalReserveInput = z
  .object({
    yearEnd: localDate,
    /** The share of the year's profit set aside, in lei. */
    amount: z.string().regex(/^(0|[1-9]\d{0,15})(\.\d{1,2})?$/),
    evidenceId: z.uuid(),
  })
  .strict();
export type LegalReserveInput = z.infer<typeof legalReserveInput>;

const reserveBalances = (yearEnd: string): TurnoverQuery => ({
  prefixes: ['1012', '1061'],
  from: always,
  to: yearEnd as LocalDate,
});
// The year's profit tax, whose closing credits 691: read when the closing did not tag that line.
const taxTurnover = (yearEnd: string): TurnoverQuery => ({
  prefixes: ['691'],
  from: closingQuery(yearEnd).from,
  to: yearEnd as LocalDate,
});
// The lines of the year's closing (`year.closeResult`), tagged with the year: 121's, and the profit
// tax (691) it brought there. The year's own result is what all its closings brought (`closedOn121`),
// not what 121 moved in the year, which holds the previous year's result leaving it too
// (`year.transferResult`).
const resultLines = { prefixes: ['121', '691'] };
const resultOf = (loaded: Loaded, yearEnd: string) =>
  (loaded.itemLines.get(itemLinesKey(resultLines)) ?? []).filter(
    (row) => row.item === resultTag(yearEnd),
  );

/**
 * The legal reserve set aside from the year's profit on its last day (Dr 129 / Cr 1061): at least
 * 5% of the profit each year until the reserve reaches a fifth of the share capital (Legea nr.
 * 31/1990 art. 183 alin. (1)). The law does not say whether the profit is before or after income
 * tax, a question for the expert, so the amount is the company's. The minimum is read prudently,
 * on the profit before the profit tax, the base its deduction has (Codul fiscal art. 26 alin. (1)
 * lit. a)): a share below 5% of it (the result and the 691 that the year's closings brought to 121)
 * asks the reviewer to confirm it. The reserve comes out of the profit (OMFP nr.
 * 1.802/2014 pct. 419 alin. (2)), so it never exceeds it. What passes a fifth of the capital is no
 * longer the reserve the law asks for, nor deductible (Codul fiscal art. 26 alin. (1) lit. a)): the
 * reviewer confirms it.
 */
export const legalReserve: Treatment<LegalReserveInput> = {
  id: 'year.legalReserve',
  version: 2,
  description:
    'Constituirea rezervei legale din profitul exercițiului (art. 183 din Legea nr. 31/1990).',
  input: legalReserveInput,
  agent: true,
  summary: "Legal reserve set up from the year's profit (art. 183 of Law 31/1990).",
  toolset: 'close',
  subject: (input) => `legal-reserve:${input.yearEnd}`,
  plan: (input) => ({
    evidence: [input.evidenceId],
    turnover: [
      reserveBalances(input.yearEnd),
      taxTurnover(input.yearEnd),
      ...Object.values(closedQueries(input.yearEnd)),
    ],
    itemLines: resultLines,
  }),
  evaluate(input, loaded) {
    const issues: Issue[] = [];
    const year = financialYearOf(loaded, input.yearEnd as LocalDate);
    if (!year || year.to !== input.yearEnd)
      issues.push(
        block('YEAR_END', 'Data nu este ultima zi a unui exercițiu financiar.', 'yearEnd'),
      );
    if (!loaded.evidence.has(input.evidenceId))
      issues.push(block('EVIDENCE', 'Documentul justificativ nu este disponibil.', 'evidenceId'));
    // Closed: its closing stands, or, closed by hand, no account of classes 6 and 7 is open.
    const open = loaded.turnover.get(turnoverKey(closedQueries(input.yearEnd).open)) ?? [];
    const closed =
      net(resultOf(loaded, input.yearEnd), '121') !== 0n ||
      open.every((row) => row.debit === row.credit);
    const profit = closed ? closedOn121(loaded, input.yearEnd) : 0n;
    if (profit <= 0n)
      issues.push(
        block(
          'NO_PROFIT',
          'Exercițiul nu are profit închis în contul 121 (închideți întâi conturile de rezultat).',
        ),
      );
    const amount = parseMoney(input.amount, 'RON');
    if (amount <= 0n) issues.push(block('AMOUNT', 'Suma rezervei este zero.', 'amount'));
    if (profit > 0n && amount > profit)
      issues.push(
        block(
          'RESERVE_PROFIT',
          `Rezerva legală (${formatMoney(amount, 'RON')} lei) depășește profitul exercițiului (${formatMoney(profit, 'RON')} lei), din care se constituie.`,
          'amount',
        ),
      );
    if (issues.length) return { effect: null, issues };

    const rows = loaded.turnover.get(turnoverKey(reserveBalances(input.yearEnd))) ?? [];
    const capital = net(rows, '1012');
    const reserve = net(rows, '1061');
    const cap = divRound(capital, 5n, 'ceiling');
    // The closing credits 691 with the tax it brings into 121.
    const closed691 = resultOf(loaded, input.yearEnd).filter((row) =>
      row.account.startsWith('691'),
    );
    // A closing without that tag leaves the credit of 691, which holds the year's reductions of the
    // tax too: the minimum is then approximate.
    const credited = (loaded.turnover.get(turnoverKey(taxTurnover(input.yearEnd))) ?? []).reduce(
      (sum, row) => sum + row.credit,
      0n,
    );
    const approximate = !closed691.length && credited > 0n;
    const tax = approximate ? credited : -closedOn121(loaded, input.yearEnd, '691');
    const minimum = divRound((profit + tax) * 5n, 100n, 'ceiling');
    const acks: Issue[] =
      amount < minimum && reserve + amount < cap
        ? [
            {
              code: 'LEGAL_RESERVE',
              severity: 'ack',
              message: `Rezerva legală se constituie din cel puțin 5% din profit (${formatMoney(minimum, 'RON')} lei din profitul dinaintea impozitului pe profit) până la o cincime din capitalul social (${formatMoney(cap, 'RON')} lei): confirmați suma.${approximate ? ' Minimul este aproximativ: nota de închidere a exercițiului nu arată separat impozitul pe profit, luat aici din rulajul contului 691.' : ''}`,
            },
          ]
        : [];
    if (reserve + amount > cap)
      acks.push({
        code: 'LEGAL_RESERVE_CAP',
        severity: 'ack',
        message: `Rezerva legală ajunge la ${formatMoney(reserve + amount, 'RON')} lei și depășește o cincime din capitalul social (${formatMoney(cap, 'RON')} lei). Partea care trece de acest plafon nu este deductibilă (art. 26 alin. (1) lit. a) din Codul fiscal), iar alte rezerve se constituie în 1068, prin hotărârea asociaților: confirmați suma.`,
      });
    const effect: Effect = {
      schema: 'effect@1',
      date: input.yearEnd as LocalDate,
      journalClass: 'general',
      journalCode: 'INCHIDERE',
      description: `Rezerva legală ${year!.from.slice(0, 4)}`,
      lines: [
        { account: '129', side: 'D', bani: amount },
        { account: '1061', side: 'C', bani: amount },
      ],
      openItems: [],
      taxEntries: [],
      schedules: [],
      explanation: {
        summary: `Rezervă legală ${formatMoney(amount, 'RON')} lei din profitul de ${formatMoney(profit, 'RON')} lei; rezerva ajunge la ${formatMoney(reserve + amount, 'RON')} lei din plafonul de ${formatMoney(cap, 'RON')} lei.`,
        details: {
          profit: formatMoney(profit, 'RON'),
          capital: formatMoney(capital, 'RON'),
          clause: 'L31/1990:art.183',
        },
      },
    };
    return { effect, issues: acks };
  },
};

export const resultTransferInput = z
  .object({
    /** The closed year's last day. */
    yearEnd: localDate,
    /** The accounting note (nota contabilă) of the transfer. */
    evidenceId: z.uuid(),
  })
  .strict();
export type ResultTransferInput = z.infer<typeof resultTransferInput>;

const transferQueries = (yearEnd: string) => {
  const date = addDays(yearEnd as LocalDate, 1);
  return {
    date,
    // What the year left on 121 and 129, an opening entry dated on the next year's first day
    // included.
    balance: { prefixes: ['121', '129'], from: always, to: date } satisfies TurnoverQuery,
    // What earlier years had left on 121 as the year began.
    before: {
      prefixes: ['121'],
      from: always,
      to: `${yearEnd.slice(0, 4)}-01-01` as LocalDate,
    } satisfies TurnoverQuery,
    // What moved on them later in the next year, before its own closing on its last day.
    later: {
      prefixes: ['121', '129'],
      from: addDays(date, 1),
      to: addDays(`${date.slice(0, 4)}-12-31` as LocalDate, -1),
    } satisfies TurnoverQuery,
  };
};

/** What moves 121 and 129 during a financial year after the transferred one, its first day and its
 * own closing on the last one left out. */
const duringQuery = (year: FiscalYear): TurnoverQuery => ({
  prefixes: ['121', '129'],
  from: addDays(year.from, 1),
  to: addDays(year.to, -1),
});

/** What moves them during the first open year a late transfer is dated in, its first day included: a
 * result already carried by hand. */
const openYearQuery = (year: FiscalYear): TurnoverQuery => ({
  ...duringQuery(year),
  from: year.from,
});

/** The financial years from `first` on that are closed for good, in a row, and the day after them:
 * the first one the transfer can still be dated on. */
function lockedFrom(loaded: Loaded, first: LocalDate) {
  const locked: FiscalYear[] = [];
  let date = first;
  for (;;) {
    const year = financialYearOf(loaded, date);
    if (!year?.closed) return { locked, date };
    locked.push(year);
    date = addDays(year.to, 1);
  }
}

/** The reads a late transfer adds: the closed years after the first, and the open one. */
function lateQueries(loaded: Loaded, first: LocalDate): TurnoverQuery[] {
  const { locked, date } = lockedFrom(loaded, first);
  if (!locked.length) return [];
  const open = financialYearOf(loaded, date);
  return [...locked.slice(1).map(duringQuery), ...(open ? [openYearQuery(open)] : [])];
}

/**
 * The closed year's result leaves 121 on the first day of the next year (OMFP nr. 1.802/2014 pct.
 * 421 alin. (2) and 422 alin. (2)): the legal reserve already set aside (129) is cleared against
 * it, and the rest goes to retained earnings (1171), a loss too. The shareholders' decision comes
 * later and distributes from 1171 (`dividends.distribute`), so it neither dates nor justifies this
 * entry. When the next year is itself closed for good, it leaves on the first day of the first year
 * still open, and a person confirms it. One year only: a result of another year still on 121 is refused until it is transferred
 * in its turn.
 */
export const resultTransfer: Treatment<ResultTransferInput> = {
  id: 'year.transferResult',
  version: 2,
  description:
    'Preluarea rezultatului exercițiului încheiat în rezultatul reportat, la începutul exercițiului următor.',
  input: resultTransferInput,
  agent: true,
  summary:
    "The closed year's result carried from 121 (net of 129) to retained earnings (1171) on the first day of the next year.",
  toolset: 'close',
  subject: (input) => `year-transfer:${input.yearEnd}`,
  plan: (input) => {
    const { balance, before, later } = transferQueries(input.yearEnd);
    return {
      evidence: [input.evidenceId],
      turnover: [balance, before, later, ...Object.values(closedQueries(input.yearEnd))],
      itemLines: resultLines,
    };
  },
  followUp(input, loaded) {
    // The first year after is in the plan; the other closed ones are known only now.
    const turnover = lateQueries(loaded, transferQueries(input.yearEnd).date);
    return turnover.length ? { turnover } : null;
  },
  evaluate(input, loaded) {
    const issues: Issue[] = [];
    const { date: first, balance, before, later } = transferQueries(input.yearEnd);
    const { locked, date } = lockedFrom(loaded, first);
    if (financialYearOf(loaded, date)?.from !== date)
      issues.push(
        block(
          'YEAR_END',
          `Rezultatul se preia în prima zi a ${locked.length ? 'primului exercițiu deschis' : 'exercițiului următor'}, iar ${date} nu este prima zi a unui exercițiu financiar configurat.`,
          'yearEnd',
        ),
      );
    if (!loaded.evidence.has(input.evidenceId))
      issues.push(block('EVIDENCE', 'Documentul justificativ nu este disponibil.', 'evidenceId'));
    const rows = loaded.turnover.get(turnoverKey(balance)) ?? [];
    const result = net(rows, '121');
    const allocated = -net(rows, '129');
    const closed = resultOf(loaded, input.yearEnd);
    const own = closedOn121(loaded, input.yearEnd);
    const earlier = net(loaded.turnover.get(turnoverKey(before)) ?? [], '121');
    if (result === 0n && allocated === 0n)
      issues.push(
        block(
          'NOTHING_TO_TRANSFER',
          closed.length && earlier !== 0n && earlier === -own
            ? `Contul 121 are soldul zero la ${first} doar pentru că rezultatul exercițiului (${formatMoney(own, 'RON')} lei) se compensează cu cel rămas de la ${addDays(`${input.yearEnd.slice(0, 4)}-01-01` as LocalDate, -1)} (${formatMoney(earlier, 'RON')} lei). Preluați întâi rezultatul exercițiului anterior, la începutul exercițiului care i-a urmat.`
            : 'Contul 121 nu are rezultat de preluat.',
        ),
      );
    // The year began with an earlier result on 121, and the year's own, as its closing booked it, is
    // not all 121 holds: that earlier result is still there.
    else if (earlier !== 0n && closed.length && own !== result)
      issues.push(
        block(
          'OTHER_RESULT',
          `Contul 121 are la ${first} soldul de ${formatMoney(result, 'RON')} lei, dar închiderea exercițiului a adus ${formatMoney(own, 'RON')} lei: diferența este rezultatul altui exercițiu. Preluați întâi acel rezultat, la începutul exercițiului care i-a urmat.`,
        ),
      );
    if (issues.length) return { effect: null, issues };

    if (earlier !== 0n && !closed.length)
      issues.push({
        code: 'OTHER_RESULT',
        severity: 'ack',
        message: `Exercițiul a început cu soldul de ${formatMoney(earlier, 'RON')} lei în contul 121, iar rezultatul lui nu a fost închis cu nota de închidere a aplicației: confirmați că soldul de ${formatMoney(result, 'RON')} lei cuprinde doar rezultatul exercițiului încheiat la ${input.yearEnd}.`,
      });
    if (locked.length)
      issues.push({
        code: 'RESULT_LATE',
        severity: 'ack',
        message: `Exercițiul următor este închis definitiv (${locked.map((year) => `${year.from} – ${year.to}`).join(', ')}), așa că rezultatul exercițiului încheiat la ${input.yearEnd} se preia la ${date}, în prima zi a primului exercițiu deschis. În situațiile financiare ale exercițiilor închise el a rămas în contul 121: confirmați data preluării.`,
      });
    const moved = [later, ...lateQueries(loaded, first)].flatMap(
      (query) => loaded.turnover.get(turnoverKey(query)) ?? [],
    );
    if (net(moved, '121') !== 0n || net(moved, '129') !== 0n)
      issues.push({
        code: 'RESULT_MOVED',
        severity: 'ack',
        message: `Conturile 121 și 129 au și alte înregistrări după ${first}: confirmați că rezultatul exercițiului nu a fost deja preluat în 1171.`,
      });

    const lines: LineSpec[] = [];
    if (allocated !== 0n)
      lines.push(
        { account: '121', side: 'D', bani: allocated },
        { account: '129', side: 'C', bani: allocated },
      );
    const remaining = result - allocated;
    if (remaining > 0n)
      lines.push(
        { account: '121', side: 'D', bani: remaining },
        { account: '1171', side: 'C', bani: remaining },
      );
    if (remaining < 0n)
      lines.push(
        { account: '1171', side: 'D', bani: -remaining },
        { account: '121', side: 'C', bani: -remaining },
      );
    const effect: Effect = {
      schema: 'effect@1',
      date,
      journalClass: 'general',
      journalCode: 'DIVERSE',
      description: `Preluarea rezultatului exercițiului încheiat la ${input.yearEnd}`,
      lines,
      openItems: [],
      taxEntries: [],
      schedules: [],
      explanation: {
        summary: `Rezultat ${formatMoney(result, 'RON')} lei: ${formatMoney(allocated, 'RON')} lei repartizați la rezerve în exercițiu, ${formatMoney(remaining, 'RON')} lei în rezultatul reportat.`,
        details: { yearEnd: input.yearEnd, clause: 'OMFP1802/2014:pct.421(2),422(2)' },
      },
    };
    return { effect, issues };
  },
};
