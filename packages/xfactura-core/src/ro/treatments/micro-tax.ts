import { z } from 'zod';
import {
  accountCodePattern,
  profileAt,
  turnoverKey,
  type AccountTurnover,
  type Effect,
  type Issue,
  type Loaded,
  type Treatment,
  type TurnoverQuery,
} from '../../kernel';
import { divRound, formatMoney, parseMoney, parseScaled } from '../../money';
import { RuleGapError, type RuleContext } from '../../rules';
import { addDays, isLocalDate, type LocalDate } from '../../time';
import { taxDue } from './due';
import { fxDifference, indexedDifferencesInput } from './indexed-differences';
import {
  closingQueries,
  closingRead,
  differenceLines,
  itemEntries,
  leftOutIssues,
  leftOutNotes,
  microRoundsTax,
  noteNames,
  noteQuestions,
  notesTotal,
  offeredPeriods,
  periodTax,
  roundsRead,
  statedPeriods,
  unstatedNotes,
  yearClosed,
} from './tax-rounds';

const block = (code: string, message: string, path?: string): Issue => ({
  code,
  severity: 'block',
  message,
  ...(path === undefined ? {} : { path }),
});
const ack = (code: string, message: string): Issue => ({ code, severity: 'ack', message });
const CLAUSE = 'ANAF/Cod-fiscal-consolidat';

/** Revenues art. 53 alin. (1) excludes by their nature, by the account that records them. */
const excludedAccounts: [prefix: string, letter: string][] = [
  ['711', 'a'],
  ['712', 'b'],
  ['721', 'c'],
  ['722', 'c'],
  ['725', 'c'],
  ['741', 'd'],
  ['7584', 'd'],
  ['765', 'h'],
];
/** Accounts whose revenues are excluded only in some cases (provision reversals once
 * non-deductible, compensation for damaged assets, FX-indexed financial revenue, dividends from
 * Romanian companies…): each needs a determination when it has revenue in the quarter. */
export const determinedAccounts = ['781', '786', '7581', '7588', '768', '761', '762'];
export const microLetters = ['e', 'f', 'g', 'i', 'k', 'l', 'm', 'n', 'o', 'p'] as const;
/** The account of revenue from selling assets (OMFP 1802/2014): fixed assets and land among them. */
const ASSET_SALES = '7583';
const lei = z.string().regex(/^(0|[1-9]\d{0,15})(\.\d{1,2})?$/);

export const microTaxInput = z
  .object({
    quarter: z.string().regex(/^\d{4}-Q[1-4]$/),
    /** The posting date, on or after the quarter's end. */
    date: z.string().refine((value): boolean => isLocalDate(value)),
    authorityId: z.uuid(),
    round: z.number().int().min(1).max(99).default(1),
    determinations: z
      .array(
        z
          .object({
            account: z.string().regex(accountCodePattern),
            /** The letter of art. 53 alin. (1) under which `excluded` leaves the base; null when
             * nothing on the account is excluded. */
            letter: z.enum(microLetters).nullable(),
            excluded: lei,
            evidenceId: z.uuid(),
          })
          .strict(),
      )
      .max(50)
      .default([]),
    /**
     * The fixed assets and land transferred (sold, contributed…) from the year's start to the
     * quarter's end, required once the year has revenue on 7583: art. 54 alin. (1) adds their
     * revenue to the turnover the limit is checked on when more than one asset of a subgroup of
     * the fixed-asset catalogue (HG nr. 2.139/2004), or more than one plot of land, was
     * transferred. The books do not say which assets a sale's revenue was for.
     */
    assetTransfers: z
      .object({
        /** Fixed assets transferred, by subgroup of the catalogue (`2.3`: means of transport),
         * with the revenue from them in lei. */
        subgroups: z
          .array(
            z
              .object({
                subgroup: z.string().regex(/^\d\.\d{1,2}$/),
                count: z.number().int().min(1).max(10_000),
                revenue: lei,
              })
              .strict(),
          )
          .max(30)
          .refine((items) => new Set(items.map((item) => item.subgroup)).size === items.length, {
            message: 'Fiecare subgrupă se indică o singură dată.',
          })
          .default([]),
        /** Plots of land transferred, with the revenue from them in lei. */
        land: z
          .object({ count: z.number().int().min(1).max(10_000), revenue: lei })
          .strict()
          .optional(),
        /** The sale contracts or invoices and the asset cards. */
        evidenceId: z.uuid(),
      })
      .strict()
      .optional(),
    /** For the quarter that adds the year's exchange difference (the fourth, or the last one of a
     * company that ceases to exist), required once 768 or 668 may change it: the part of them
     * that belongs to claims and debts settled by a currency's rate (art. 53 alin. (2) lit. b)). */
    indexedDifferences: indexedDifferencesInput.optional(),
    /** The company ceases to exist and this is the last quarter it is taxed for: the year's
     * exchange difference is taxed now (art. 53 alin. (2) lit. b)). */
    lastQuarter: z
      .object({
        /** The dissolution's or the striking off's document. */
        evidenceId: z.uuid(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine(
    (input) => !input.indexedDifferences || input.quarter.endsWith('Q4') || input.lastQuarter,
    {
      message:
        'Diferența de curs a anului se adaugă la baza impozabilă în trimestrul IV sau în ultimul trimestru al companiei care își încetează existența.',
      path: ['indexedDifferences'],
    },
  );
export type MicroTaxInput = z.infer<typeof microTaxInput>;

function quarterRange(quarter: string) {
  const year = Number(quarter.slice(0, 4));
  const index = Number(quarter.slice(6));
  const month = (n: number) => String(n).padStart(2, '0');
  const from = `${year}-${month(index * 3 - 2)}-01` as LocalDate;
  const to = addDays(
    `${index === 4 ? year + 1 : year}-${month(index === 4 ? 1 : index * 3 + 1)}-01` as LocalDate,
    -1,
  );
  return {
    year,
    index,
    from,
    to,
    yearStart: `${year}-01-01` as LocalDate,
    before: `${year - 1}-12-31` as LocalDate,
  };
}

const queries = (quarter: string) => {
  const range = quarterRange(quarter);
  // The accounts as before a closing by hand, month by month or by quarter.
  const books = { prefixes: ['6', '7'], to: range.to, beforeClosing: true as const };
  const inQuarter: TurnoverQuery = { ...books, from: range.from };
  const yearToDate: TurnoverQuery = { ...books, from: range.yearStart };
  return { range, inQuarter, yearToDate };
};

/** Net credit (revenue) or net debit (expense) of the accounts under `prefix`. */
const net = (rows: readonly AccountTurnover[], prefix: string, side: 'C' | 'D' = 'C') =>
  rows
    .filter((row) => row.account.startsWith(prefix))
    .reduce(
      (sum, row) => sum + (side === 'C' ? row.credit - row.debit : row.debit - row.credit),
      0n,
    );

/**
 * What the year's transfers of fixed assets and land add to the turnover the limit is checked on
 * (art. 54 alin. (1)): the fixed assets' revenue once more than one asset of the same subgroup of
 * the catalogue was transferred, and the land's once more than one plot was ("respectiv" pairs
 * each condition with its revenue). Assets from different subgroups are the reading the text
 * leaves open ("mai mult de un activ din oricare subgrupă"): their revenue is `disputed`, not
 * added. `assetSales` is the year's revenue on 7583.
 */
function assetTransfersOf(input: MicroTaxInput, assetSales: bigint) {
  const issues: Issue[] = [];
  const given = input.assetTransfers;
  if (!given) {
    if (assetSales !== 0n)
      issues.push(
        block(
          'MICRO_ASSET_TRANSFERS',
          `Anul are venituri din vânzarea activelor (${ASSET_SALES}: ${formatMoney(assetSales, 'RON')} lei). Art. 54 alin. (1) le adaugă la cifra de afaceri pentru verificarea plafonului când se transferă mai mult de un mijloc fix din aceeași subgrupă a Catalogului sau mai mult de un teren: indicați mijloacele fixe transferate de la începutul anului, pe subgrupe, și terenurile, cu veniturile din transferul lor (assetTransfers).`,
          'assetTransfers',
        ),
      );
    return { issues, added: 0n, disputed: 0n, count: 0 };
  }
  const assets = given.subgroups.reduce((sum, item) => sum + parseMoney(item.revenue, 'RON'), 0n);
  const land = given.land ? parseMoney(given.land.revenue, 'RON') : 0n;
  const count = given.subgroups.reduce((sum, item) => sum + item.count, 0);
  if (assets + land > assetSales)
    issues.push(
      block(
        'MICRO_ASSET_TRANSFERS',
        `Veniturile din transferuri (${formatMoney(assets + land, 'RON')} lei) depășesc veniturile anului din ${ASSET_SALES} (${formatMoney(assetSales, 'RON')} lei).`,
        'assetTransfers',
      ),
    );
  const sameSubgroup = given.subgroups.some((item) => item.count > 1);
  return {
    issues,
    added: (sameSubgroup ? assets : 0n) + ((given.land?.count ?? 0) > 1 ? land : 0n),
    disputed: !sameSubgroup && count > 1 ? assets : 0n,
    count,
  };
}

/**
 * What is wrong with the stated exclusions. Each leaves the base once: one per account and
 * letter, nothing of an account the law already excludes by its nature, and together at most the
 * revenue booked on that account itself. An account and its analytics are each stated with their
 * own.
 */
function exclusionIssues(input: MicroTaxInput, quarter: readonly AccountTurnover[]): Issue[] {
  const issues: Issue[] = [];
  const totals = new Map<string, bigint>();
  for (const [index, item] of input.determinations.entries()) {
    const path = `determinations.${index}`;
    const excluded = parseMoney(item.excluded, 'RON');
    const total = (totals.get(item.account) ?? 0n) + excluded;
    totals.set(item.account, total);
    const own = quarter
      .filter((row) => row.account === item.account)
      .reduce((sum, row) => sum + row.credit - row.debit, 0n);
    if (excluded !== 0n && (total > own || item.letter === null))
      issues.push(
        block(
          'MICRO_DETERMINATION',
          item.letter === null
            ? `Suma scăzută din contul ${item.account} nu are temei: indicați litera din art. 53 alin. (1).`
            : `Suma scăzută din contul ${item.account} (${formatMoney(total, 'RON')} lei) depășește veniturile înregistrate în trimestru chiar în acest cont (${formatMoney(own, 'RON')} lei); pentru conturile lui analitice sumele se indică separat.`,
          path,
        ),
      );
    const earlier = input.determinations.slice(0, index);
    if (earlier.some((other) => other.account === item.account && other.letter === item.letter))
      issues.push(
        block(
          'MICRO_DETERMINATION_TWICE',
          `Contul ${item.account} apare de două ori cu același temei: indicați suma scăzută o singură dată.`,
          path,
        ),
      );
    const nature = excludedAccounts.find(([prefix]) => item.account.startsWith(prefix));
    if (nature && excluded > 0n)
      issues.push(
        block(
          'MICRO_DETERMINATION_TWICE',
          `Veniturile din contul ${nature[0]} se scad deja din baza impozabilă (art. 53 alin. (1) lit. ${nature[1]})): nu le mai cuprindeți în suma scăzută din contul ${item.account}.`,
          path,
        ),
      );
  }
  return issues;
}

/** The most the year's exchange difference can add while the part of 768 and 668 settled by a
 * currency's rate is not stated: all the earlier quarters had on 768, which they may have left out
 * of their base. The quarter's own 768 already counts whole in it. */
const unstatedDifference = (
  year: readonly AccountTurnover[],
  quarter: readonly AccountTurnover[],
) => {
  const earlier = net(year, '768') - net(quarter, '768');
  return fxDifference(year, undefined).bani + (earlier > 0n ? earlier : 0n);
};

/**
 * The quarter's base: its revenues of any source, less those art. 53 alin. (1) excludes by their
 * nature and those the determinations take out, plus those its alin. (2) adds. Revenue from
 * selling fixed assets (7583) is not among the exclusions: it stays in the base. `fx` is the year's
 * exchange difference in the quarter that adds it, zero in the others.
 */
function baseOf(input: MicroTaxInput, quarter: readonly AccountTurnover[], fx: bigint) {
  const revenue = net(quarter, '7');
  const exclusions = excludedAccounts
    .map(([prefix, letter]) => ({ letter, account: prefix, bani: net(quarter, prefix) }))
    .filter((item) => item.bani !== 0n);
  const decided = input.determinations
    .filter((item) => item.letter)
    .map((item) => ({
      letter: item.letter!,
      account: item.account,
      bani: parseMoney(item.excluded, 'RON'),
    }));
  const discounts = net(quarter, '609');
  const additions = [
    ...(discounts > 0n ? [{ letter: 'a', account: '609', bani: discounts }] : []),
    ...(fx > 0n
      ? [
          {
            letter: 'b',
            account: input.indexedDifferences ? '765+768-665-668' : '765-665',
            bani: fx,
          },
        ]
      : []),
  ];
  const base =
    [...exclusions, ...decided].reduce((sum, item) => sum - item.bani, revenue) +
    additions.reduce((sum, item) => sum + item.bani, 0n);
  return { revenue, exclusions, decided, additions, base };
}

/** The tax is set in whole lei, half up at 50 bani (`half_up_leu`, OUG nr. 59/2005 art. 1
 * alin. (1)); no text rounds the base, which is taxed in lei and bani. */
const taxOf = (base: bigint, rate: string) =>
  base > 0n ? divRound(base * parseScaled(rate, 4), 100_000_000n, 'halfAwayFromZero') * 100n : 0n;

/**
 * The quarter's tax in bani by its base alone, whatever facts `tax.micro` would still ask for: the
 * assets the year transferred and the euro's rate do not change it, and revenue nobody determined
 * counts as taxed. Throws `RuleGapError` when a base is left and its rate is not known.
 */
export function microTaxOf(
  input: MicroTaxInput,
  loaded: Pick<Loaded, 'turnover'>,
  rules: RuleContext,
): bigint {
  const { range, inQuarter, yearToDate } = queries(input.quarter);
  const quarter = loaded.turnover.get(turnoverKey(inQuarter)) ?? [];
  const year = loaded.turnover.get(turnoverKey(yearToDate)) ?? [];
  const fx =
    range.index !== 4 && !input.lastQuarter
      ? 0n
      : input.indexedDifferences
        ? fxDifference(year, input.indexedDifferences).bani
        : unstatedDifference(year, quarter);
  const { base } = baseOf(input, quarter, fx);
  return base > 0n
    ? taxOf(base, rules.param<string>('ro.micro.rate', 'reporting_period_start', range.from))
    : 0n;
}

/**
 * The quarterly tax on a micro-enterprise's revenues (Codul fiscal title III): 1% of the
 * quarter's revenues of any source, less those art. 53 alin. (1) excludes and plus those its
 * alin. (2) adds, while the year's turnover stays within the limit. Books the tax (698 = 4418)
 * as owed to the tax authority. A later round computes the quarter again and books only the
 * difference from what its standing rounds booked, less tax included (`tax-rounds.ts`).
 */
export const microTax: Treatment<MicroTaxInput> = {
  id: 'tax.micro',
  version: 1,
  description: 'Impozitul pe veniturile microîntreprinderii pentru un trimestru.',
  input: microTaxInput,
  agent: true,
  summary: 'Micro-enterprise income tax for a quarter.',
  toolset: 'tax',
  dataClasses: ['books', 'tax'],
  subject: (input) => `micro:${input.quarter}:${input.round}`,
  plan: (input) => {
    const { range, inQuarter, yearToDate } = queries(input.quarter);
    return {
      turnover: [inQuarter, yearToDate, ...Object.values(closingQueries(range.year))],
      itemLines: closingRead,
      parties: [input.authorityId],
      evidence: [
        ...input.determinations.map((item) => item.evidenceId),
        ...(input.assetTransfers ? [input.assetTransfers.evidenceId] : []),
        ...(input.indexedDifferences ? [input.indexedDifferences.evidenceId] : []),
        ...(input.lastQuarter ? [input.lastQuarter.evidenceId] : []),
      ],
      profile: true,
      fx: [{ currency: 'EUR', until: range.before }],
      openItems: [roundsRead(microRoundsTax)],
    };
  },
  // The entries on the tax's items: the rounds, the notes of a person and the payments.
  followUp(_input, loaded) {
    const entries = itemEntries(loaded, microRoundsTax);
    return entries.length ? { entries } : null;
  },
  evaluate(input, loaded, rules) {
    const issues: Issue[] = [];
    const { range, inQuarter, yearToDate } = queries(input.quarter);
    if (input.date < range.to)
      issues.push(
        block(
          'TAX_DATE',
          `Impozitul se calculează după încheierea trimestrului (${range.to}).`,
          'date',
        ),
      );
    if (profileAt(loaded, 'income_tax', range.to) !== 'micro')
      issues.push(
        block(
          'NOT_MICRO',
          'Compania nu este înregistrată ca plătitoare de impozit pe veniturile microîntreprinderilor.',
        ),
      );
    if (loaded.parties.get(input.authorityId)?.kind !== 'ro_public_institution')
      issues.push(
        block(
          'AUTHORITY',
          'Partenerul trebuie să fie autoritatea fiscală (instituție publică).',
          'authorityId',
        ),
      );
    for (const [index, item] of input.determinations.entries())
      if (!loaded.evidence.has(item.evidenceId))
        issues.push(
          block(
            'EVIDENCE',
            'Documentul justificativ nu este disponibil.',
            `determinations.${index}.evidenceId`,
          ),
        );
    if (input.assetTransfers && !loaded.evidence.has(input.assetTransfers.evidenceId))
      issues.push(
        block(
          'EVIDENCE',
          'Documentul justificativ nu este disponibil.',
          'assetTransfers.evidenceId',
        ),
      );
    if (input.indexedDifferences && !loaded.evidence.has(input.indexedDifferences.evidenceId))
      issues.push(
        block(
          'EVIDENCE',
          'Documentul justificativ nu este disponibil.',
          'indexedDifferences.evidenceId',
        ),
      );
    if (input.lastQuarter && !loaded.evidence.has(input.lastQuarter.evidenceId))
      issues.push(
        block('EVIDENCE', 'Documentul justificativ nu este disponibil.', 'lastQuarter.evidenceId'),
      );
    // The year's taxes are computed before its result is closed.
    if (yearClosed(loaded, range.year, true))
      return {
        effect: null,
        issues: [
          ...issues,
          block(
            'YEAR_CLOSED',
            `Rezultatul anului ${range.year} este închis (121): impozitul trimestrelor lui se calculează înainte de închiderea conturilor de venituri și cheltuieli. Stornați întâi închiderea sau, după aprobarea situațiilor financiare, corectați eroarea pe rezultatul reportat (1174).`,
          ),
        ],
      };

    let rate: string;
    let limit: string;
    let rounding: string;
    try {
      rate = rules.param<string>('ro.micro.rate', 'reporting_period_start', range.from);
      limit = rules.param<string>(
        'ro.micro.revenue_limit_eur',
        'reporting_period_start',
        range.from,
      );
      rounding = rules.param<string>(
        'ro.declaration.rounding',
        'reporting_period_start',
        range.from,
      );
    } catch (error) {
      if (!(error instanceof RuleGapError)) throw error;
      return { effect: null, issues: [...issues, block('RULE_GAP', error.message)] };
    }
    if (rounding !== 'half_up_leu') throw new Error(`Unknown rounding ${rounding}.`);

    const quarter = loaded.turnover.get(turnoverKey(inQuarter)) ?? [];
    const year = loaded.turnover.get(turnoverKey(yearToDate)) ?? [];

    // The year's turnover (70x, net of 709, and the operating subsidies of the turnover, 7411: OMFP
    // nr. 1.802/2014 pct. 402 alin. (3), F20 rd. 01) against the limit, at the previous year-end
    // rate, with the revenue from transferring fixed assets or land when art. 54 alin. (1) adds it.
    const euro = loaded.fxRates.get('EUR')?.[0];
    const turnover = net(year, '70') + net(year, '7411');
    const transfers = assetTransfersOf(input, net(year, ASSET_SALES));
    issues.push(...transfers.issues);
    if (!euro) issues.push(block('FX_RATE', `Lipsește cursul EUR de la ${range.before}.`));
    else {
      const limitBani = divRound(
        BigInt(limit) * 100n * parseScaled(euro.rate, 4),
        10_000n * BigInt(euro.multiplier),
        'halfAwayFromZero',
      );
      const counted = turnover + transfers.added;
      if (counted > limitBani)
        issues.push(
          block(
            'MICRO_LIMIT',
            `Cifra de afaceri a anului (${formatMoney(turnover, 'RON')} lei)${transfers.added ? `, cu veniturile din transferul mijloacelor fixe și al terenurilor (${formatMoney(transfers.added, 'RON')} lei, art. 54 alin. (1)),` : ''} depășește ${limit} euro (${formatMoney(limitBani, 'RON')} lei): din acest trimestru se datorează impozit pe profit.`,
          ),
        );
      else if (transfers.disputed && counted + transfers.disputed > limitBani)
        issues.push({
          ...ack(
            'MICRO_LIMIT_READING',
            `S-au transferat în acest an ${transfers.count} mijloace fixe, câte unul din subgrupe diferite ale Catalogului. Art. 54 alin. (1) adaugă la cifra de afaceri veniturile din transfer când se transferă „mai mult de un activ din oricare subgrupă”: motorul citește „din aceeași subgrupă” și nu le adaugă. Citit ca „oricare două mijloace fixe”, cifra de afaceri cu veniturile din transfer (${formatMoney(counted + transfers.disputed, 'RON')} lei) depășește ${limit} euro (${formatMoney(limitBani, 'RON')} lei), iar din acest trimestru s-ar datora impozit pe profit. Lectura este o întrebare deschisă pentru expertul contabil: confirmați că o aplicați pe a motorului.`,
          ),
          details: {
            clause: `${CLAUSE}:art.54(1)`,
            readings: {
              engine: 'same_subgroup',
              alternative: 'any_subgroup',
            },
            revenue: formatMoney(transfers.disputed, 'RON'),
            limit: formatMoney(limitBani, 'RON'),
          },
        });
    }

    // Revenues the law excludes only in some cases must be determined, account by account.
    const determined = new Map(input.determinations.map((item) => [item.account, item]));
    for (const prefix of determinedAccounts)
      for (const row of quarter.filter((item) => item.account.startsWith(prefix)))
        if (row.credit - row.debit !== 0n && !determined.has(row.account))
          issues.push(
            block(
              'MICRO_DETERMINATION',
              `Veniturile din contul ${row.account} se scad din baza impozabilă doar în anumite cazuri (art. 53 alin. (1)): stabiliți cât se scade.`,
            ),
          );
    issues.push(...exclusionIssues(input, quarter));
    // The year's favourable exchange difference, taxed in the fourth quarter or in the last one.
    const fx =
      range.index === 4 || input.lastQuarter
        ? fxDifference(year, input.indexedDifferences, {
            excluded: input.determinations
              .filter((item) => item.letter === 'i' && item.account.startsWith('768'))
              .reduce((sum, item) => sum + parseMoney(item.excluded, 'RON'), 0n),
            revenue: net(quarter, '768'),
          })
        : { bani: 0n, issues: [] };
    issues.push(...fx.issues);
    issues.push(
      ack(
        'MICRO_EMPLOYEE',
        'Confirmați că microîntreprinderea a avut în trimestru cel puțin un salariat cu normă întreagă sau echivalent (art. 47 alin. (1) lit. g)).',
      ),
    );
    if (issues.some((issue) => issue.severity === 'block')) return { effect: null, issues };

    const { revenue, exclusions, decided, additions, base } = baseOf(input, quarter, fx.bani);
    const tax = taxOf(base, rate);
    const stated = statedPeriods(loaded, microRoundsTax);
    const { items, booked } = periodTax(loaded, microRoundsTax, input.quarter, stated);
    const difference = tax - booked;
    // Notes of a person on the tax, whose quarter nobody said. One dated in the quarter is named:
    // it may be of an earlier period, and this tax does not count it. With one made since, nothing
    // is left to book, without it or with it, or the difference waits for the answer.
    const since = { from: range.to };
    const notes = unstatedNotes(loaded, microRoundsTax, stated, since);
    const offered = offeredPeriods(loaded, microRoundsTax, [input.quarter]);
    const inside = { from: range.from, to: addDays(range.to, -1) };
    const leftOut = [
      ...unstatedNotes(loaded, microRoundsTax, stated, inside),
      ...leftOutNotes(loaded, microRoundsTax, stated, offered, { from: range.from }),
    ];
    if (difference === 0n)
      return {
        effect: null,
        issues: [
          ...issues,
          ...leftOutIssues(microRoundsTax, [...leftOut, ...notes]),
          booked === 0n
            ? block(
                'ZERO_TAX',
                `Impozitul trimestrului ${input.quarter} este zero: nu se înregistrează nimic (declarația se depune).`,
              )
            : block(
                'TAX_UNCHANGED',
                `Impozitul trimestrului ${input.quarter} este deja înregistrat (${formatMoney(booked, 'RON')} lei): noul calcul nu îl schimbă.`,
              ),
        ],
      };
    issues.push(...leftOutIssues(microRoundsTax, leftOut));
    if (notes.length && difference === notesTotal(notes))
      return {
        effect: null,
        issues: [
          ...issues,
          block(
            'TAX_UNCHANGED',
            `Impozitul trimestrului ${input.quarter} este deja înregistrat corect (${formatMoney(tax, 'RON')} lei), cu notele ${noteNames(notes)}: nu mai este nimic de înregistrat. Dacă ultima rundă înregistrată a dat altă sumă, D100 întreabă întâi ce trimestru corectează aceste note.`,
          ),
        ],
      };
    if (notes.length)
      return {
        effect: null,
        issues: [...issues, ...noteQuestions(microRoundsTax, notes, offered)],
      };

    const effect: Effect = {
      schema: 'effect@1',
      date: input.date as LocalDate,
      journalClass: 'general',
      journalCode: 'IMPOZITE',
      description: `Impozit pe veniturile microîntreprinderii ${input.quarter}${input.round > 1 ? ` (runda ${input.round})` : ''}`,
      ...differenceLines({
        difference,
        account: '4418',
        counter: '698',
        items,
        ref: 'micro',
        partyId: input.authorityId,
        // Due with the quarter's D100 (art. 56 alin. (1)).
        dueDate: taxDue('D100.micro', range.from.slice(0, 7), range.to.slice(0, 7), rules),
      }),
      taxEntries: [],
      schedules: [],
      explanation: {
        summary: `Venituri ${formatMoney(revenue, 'RON')} lei, bază ${formatMoney(base, 'RON')} lei, impozit ${rate}%: ${formatMoney(tax, 'RON')} lei${booked ? `, din care ${formatMoney(booked, 'RON')} lei înregistrați deja: ${difference > 0n ? 'de adăugat' : 'de scăzut'} ${formatMoney(difference > 0n ? difference : -difference, 'RON')} lei` : ''}.`,
        details: {
          quarter: input.quarter,
          revenue: formatMoney(revenue, 'RON'),
          exclusions: [...exclusions, ...decided].map((item) => ({
            letter: item.letter,
            account: item.account,
            amount: formatMoney(item.bani, 'RON'),
          })),
          additions: additions.map((item) => ({
            letter: item.letter,
            account: item.account,
            amount: formatMoney(item.bani, 'RON'),
          })),
          base: formatMoney(base, 'RON'),
          rate,
          rounding,
          ...(booked
            ? {
                tax: formatMoney(tax, 'RON'),
                booked: formatMoney(booked, 'RON'),
                difference: formatMoney(difference, 'RON'),
              }
            : {}),
          turnover: formatMoney(turnover, 'RON'),
          ...(input.assetTransfers
            ? {
                assetTransfers: {
                  subgroups: input.assetTransfers.subgroups,
                  ...(input.assetTransfers.land ? { land: input.assetTransfers.land } : {}),
                  addedToTurnover: formatMoney(transfers.added, 'RON'),
                  reading: 'same_subgroup',
                },
              }
            : {}),
          clauses: [
            `${CLAUSE}:art.51(1)`,
            `${CLAUSE}:art.53`,
            `${CLAUSE}:art.52(1),(5)`,
            ...(input.assetTransfers ? [`${CLAUSE}:art.54(1)`] : []),
            'OUG59/2005:art.1(1)',
          ],
        },
      },
    };
    return { effect, issues };
  },
};

/** A quarter's dates: its first and last day, the year's start and the previous year's end. */
export const microQuarterRange = (quarter: string) => quarterRange(quarter);
