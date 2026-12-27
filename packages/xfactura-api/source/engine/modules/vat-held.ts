import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { hashOf } from 'xfactura-core/hash';
import type { Loaded, ReadSetEntry } from 'xfactura-core/kernel';
import { formatMoney } from 'xfactura-core/money';
import { vatPeriodStanding } from 'xfactura-core/ro/vat-regularization';
import { addMonths, type LocalDate, type Month } from 'xfactura-core/time';
import type { Transaction } from '../db/database';
import { lines, taxEntries } from '../db/schema';
import type { DeclarationProblem } from './declarations';
import { standing } from './questions';
import type { OutsideVat } from '../kernel/outside-vat';
import { periodName } from '../kernel/work-names';

/*
 * The VAT the books hold on 4427 and 4426, by the period its entries carry. An entry keeps the
 * period `vat.period` gave it when it was booked, so a change of that fact can leave VAT in a
 * period that is not the company's own: no return declares it and `vat.settle` refuses it.
 */

/** A period with VAT not closed into 4423 or 4424. */
export interface HeldVat {
  period: string;
  output: bigint;
  input: bigint;
  /**
   * `own`: the company's period on its last day, which its return declares and `vat.settle`
   * closes. `cut`: in force only in its first months (a quarter, once the periods are monthly).
   * `never`: in force in none of them (a month, once the whole quarter is the period).
   */
  standing: 'own' | 'cut' | 'never';
  /** The last month it was in force; its own last one when it never was. */
  end: Month;
}

/** What each VAT period still holds, as `vat.settle` reads it: the tax entries' amounts net of the
 * settlement lines tagged with the period. */
export async function heldVat(
  tx: Transaction,
  companyId: string,
  company: () => Promise<Loaded>,
): Promise<HeldVat[]> {
  const open = new Map<string, { output: bigint; input: bigint }>();
  const add = (period: string, direction: 'output' | 'input', bani: bigint) => {
    const sums = open.get(period) ?? { output: 0n, input: 0n };
    sums[direction] += bani;
    open.set(period, sums);
  };
  for (const row of await tx
    .select({
      period: taxEntries.taxPeriod,
      direction: taxEntries.direction,
      bani: sql<bigint>`sum(${taxEntries.ledgerBani})`.mapWith(BigInt),
    })
    .from(taxEntries)
    .where(
      and(
        eq(taxEntries.companyId, companyId),
        eq(taxEntries.tax, 'VAT'),
        isNotNull(taxEntries.taxPeriod),
        // VAT not yet chargeable or deductible waits on 4428.
        isNotNull(taxEntries.exigibility),
      ),
    )
    .groupBy(taxEntries.taxPeriod, taxEntries.direction))
    add(row.period!, row.direction, row.bani);
  for (const row of await tx
    .select({
      period: lines.taxSettlementPeriod,
      account: lines.account,
      // Debits of 4427 and credits of 4426 clear the period.
      bani: sql<bigint>`sum(case when (${lines.side} = 'D') = (${lines.account} = '4427')
        then -${lines.bani} else ${lines.bani} end)`.mapWith(BigInt),
    })
    .from(lines)
    .where(
      and(
        eq(lines.companyId, companyId),
        eq(lines.taxSettlementTax, 'VAT'),
        isNotNull(lines.taxSettlementPeriod),
        inArray(lines.account, ['4426', '4427']),
      ),
    )
    .groupBy(lines.taxSettlementPeriod, lines.account))
    add(row.period!, row.account === '4427' ? 'output' : 'input', row.bani);
  const held = [...open].filter(([, sums]) => sums.output !== 0n || sums.input !== 0n);
  if (!held.length) return [];
  const loaded = await company();
  return held
    .map(([period, sums]): HeldVat => {
      const { standing, end } = vatPeriodStanding(loaded, period);
      return { period, ...sums, standing, end: end.slice(0, 7) as Month };
    })
    .sort((a, b) => (a.period < b.period ? -1 : 1));
}

/**
 * What of a held period no return filed outside declares: the VAT of the operations outside the
 * days those returns cover, and never more than what the period still holds. Null when nothing is.
 */
async function undeclared(
  tx: Transaction,
  companyId: string,
  item: HeldVat,
  filed: readonly OutsideVat[],
): Promise<HeldVat | null> {
  // One without its figures is compared with nothing here: a person still answers for its VAT.
  const covered = filed
    .filter((row) => row.compared)
    .flatMap((row) => row.declares)
    .filter((range) => range.period === item.period);
  if (!covered.length) return item;
  if (covered.some((range) => range.days === null)) return null;
  const rest = { output: 0n, input: 0n };
  for (const row of await tx
    .select({
      direction: taxEntries.direction,
      taxPoint: taxEntries.taxPoint,
      bani: sql<bigint>`sum(${taxEntries.ledgerBani})`.mapWith(BigInt),
    })
    .from(taxEntries)
    .where(
      and(
        eq(taxEntries.companyId, companyId),
        eq(taxEntries.tax, 'VAT'),
        eq(taxEntries.taxPeriod, item.period),
        isNotNull(taxEntries.exigibility),
      ),
    )
    .groupBy(taxEntries.direction, taxEntries.taxPoint))
    if (!covered.some(({ days }) => row.taxPoint >= days!.from && row.taxPoint <= days!.to))
      rest[row.direction] += row.bani;
  const output = item.output === 0n ? 0n : rest.output;
  const input = item.input === 0n ? 0n : rest.input;
  return output === 0n && input === 0n ? null : { ...item, output, input };
}

const lei = (bani: bigint) => `${formatMoney(bani, 'RON')} lei`;

/** What a period holds beyond the part no return declares, never more than it holds. */
function within(held: bigint, left = 0n) {
  const rest = held - left;
  if (held > 0n) return rest < 0n ? 0n : rest > held ? held : rest;
  return rest > 0n ? 0n : rest < held ? held : rest;
}

/**
 * The VAT a return leaves out although it became due by the return's end: what the books hold in
 * periods that are not the company's own and no return filed outside declares (`outsideVat` compares
 * that one with its return). A quarter that never was one is due from its first month, whose return
 * already misses it. `declared`: the part of those periods, to pay less to deduct, that the returns
 * filed outside did declare and the books have not settled.
 */
export async function vatOutsideReturns(
  tx: Transaction,
  companyId: string,
  loaded: Loaded,
  end: LocalDate,
  /** The returns filed outside before this one, whose VAT is compared with theirs. */
  filed: readonly OutsideVat[],
) {
  const due = (await heldVat(tx, companyId, () => Promise.resolve(loaded))).filter((item) => {
    const from =
      item.standing === 'never' && item.period.includes('Q') ? addMonths(item.end, -2) : item.end;
    return item.standing !== 'own' && from <= end.slice(0, 7);
  });
  const outside: HeldVat[] = [];
  const declared: { period: string; bani: bigint }[] = [];
  for (const item of due) {
    const left = await undeclared(tx, companyId, item, filed);
    if (left) outside.push(left);
    const bani = within(item.output, left?.output) - within(item.input, left?.input);
    if (bani !== 0n) declared.push({ period: item.period, bani });
  }
  const periods = outside.map(({ period, output, input }) => ({
    period,
    output: formatMoney(output, 'RON'),
    input: formatMoney(input, 'RON'),
  }));
  // Only when there is some: the inputs of every other return stay as they are.
  const reads: ReadSetEntry[] = outside.length
    ? [{ kind: 'taxPeriod', id: 'VAT|outside', version: hashOf(periods) }]
    : [];
  return { outside, declared, periods, reads };
}

/**
 * How that VAT is declared, which only a person can say: no operation moves it into the return (a
 * reversal is booked in its own period, not in the one it corrects). The return waits for the
 * answer to a question naming the periods and their amounts, asked again when either changes.
 */
export async function outsideProblem(
  tx: Transaction,
  companyId: string,
  outside: readonly HeldVat[],
): Promise<DeclarationProblem | null> {
  if (!outside.length) return null;
  const named = outside
    .slice(0, 3)
    .map(
      (item) =>
        `${periodName(item.period)} (colectată ${lei(item.output)}, deductibilă ${lei(item.input)})`,
    );
  const rest = outside.slice(3);
  const total = (side: 'output' | 'input') => lei(rest.reduce((sum, item) => sum + item[side], 0n));
  const list = [
    ...named,
    ...(rest.length
      ? [
          `alte ${rest.length} perioade (colectată ${total('output')}, deductibilă ${total('input')})`,
        ]
      : []),
  ].join('; ');
  const question = {
    kind: 'choice',
    subject: { kind: 'company' as const, id: 'vat.outside' },
    params: {
      question: `În registre există TVA nedecontată în perioade care nu sunt perioade fiscale ale companiei: ${list}. Deconturile întocmite aici nu o cuprind. Cum se declară?`,
      options: [
        { value: 'declared', label: 'A fost deja declarată separat' },
        { value: 'separately', label: 'O declar separat, în afara aplicației' },
      ],
    },
  };
  if ((await standing(tx, companyId, question)).answered) return null;
  return {
    code: 'D300_VAT_OUTSIDE',
    message: `Decontul nu cuprinde TVA din perioade care nu sunt perioade fiscale ale companiei: ${list}. O persoană trebuie să spună cum se declară (questions.ask, cu parametrii din detaliile problemei).`,
    details: { question },
  };
}
