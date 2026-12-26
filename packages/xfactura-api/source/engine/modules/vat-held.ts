import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { hashOf } from 'xfactura-core/hash';
import { vatPeriodOf, type Loaded, type ReadSetEntry } from 'xfactura-core/kernel';
import { formatMoney } from 'xfactura-core/money';
import { vatPeriodEnd } from 'xfactura-core/ro/treatments/vat-settlement';
import { addMonths, monthEnd, type LocalDate, type Month } from 'xfactura-core/time';
import type { Transaction } from '../db/database';
import { lines, taxEntries } from '../db/schema';
import type { DeclarationProblem } from './declarations';
import { standing } from './questions';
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
      const last = vatPeriodEnd(period).slice(0, 7) as Month;
      const months = period.includes('Q')
        ? [last, addMonths(last, -1), addMonths(last, -2)]
        : [last];
      const end = months.find((month) => vatPeriodOf(loaded, monthEnd(month)) === period);
      return {
        period,
        ...sums,
        standing: end === last ? 'own' : end ? 'cut' : 'never',
        end: end ?? last,
      };
    })
    .sort((a, b) => (a.period < b.period ? -1 : 1));
}

const lei = (bani: bigint) => `${formatMoney(bani, 'RON')} lei`;

/**
 * The VAT a return leaves out although it became due by the return's end: what the books hold in
 * periods that are not the company's own. A quarter that never was one is due from its first
 * month, whose return already misses it.
 */
export async function vatOutsideReturns(
  tx: Transaction,
  companyId: string,
  loaded: Loaded,
  end: LocalDate,
) {
  const outside = (await heldVat(tx, companyId, () => Promise.resolve(loaded))).filter((item) => {
    const from =
      item.standing === 'never' && item.period.includes('Q') ? addMonths(item.end, -2) : item.end;
    return item.standing !== 'own' && from <= end.slice(0, 7);
  });
  const periods = outside.map(({ period, output, input }) => ({
    period,
    output: formatMoney(output, 'RON'),
    input: formatMoney(input, 'RON'),
  }));
  // Only when there is some: the inputs of every other return stay as they are.
  const reads: ReadSetEntry[] = outside.length
    ? [{ kind: 'taxPeriod', id: 'VAT|outside', version: hashOf(periods) }]
    : [];
  return { outside, periods, reads };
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
