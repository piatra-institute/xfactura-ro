import {
  turnoverKey,
  type AccountTurnover,
  type Issue,
  type Loaded,
  type TurnoverQuery,
} from '../../kernel';
import { formatMoney } from '../../money';
import { RuleGapError, type RuleContext } from '../../rules';
import { addDays, type LocalDate } from '../../time';

/*
 * The net assets of the books against half of the subscribed capital, below which Legea nr.
 * 31/1990 (as Legea nr. 239/2025 art. XXIV completed it) forbids dividends (art. 69^1 alin. (2),
 * (3)) and the repayment of the shareholders' loans (art. 67 alin. (2^4)). Net assets are the
 * assets less the liabilities, which is the balance of the equity accounts: capital and reserves
 * (10), retained earnings (117), the result and its distribution (12), gains and losses on own
 * shares (14), and classes 6 and 7 while the result is not closed on 121.
 */

/** The day the prohibitions came into force; a decision or a payment before it is not checked. */
export const netAssetsRuleFrom = '2025-12-18' as LocalDate;

/** The equity accounts' balances on `date`. */
export const equityQuery = (date: LocalDate): TurnoverQuery => ({
  prefixes: ['10', '117', '12', '14', '6', '7'],
  from: '1900-01-01' as LocalDate,
  to: date,
});

export interface NetAssets {
  date: LocalDate;
  /** The subscribed capital (1011 not paid in, 1012 paid in). */
  capital: bigint;
  net: bigint;
}

export function netAssetsOf(loaded: Loaded, date: LocalDate): NetAssets {
  const rows: readonly AccountTurnover[] =
    loaded.turnover.get(turnoverKey(equityQuery(date))) ?? [];
  const sum = (of: readonly AccountTurnover[]) =>
    of.reduce((total, row) => total + row.credit - row.debit, 0n);
  return {
    date,
    capital: sum(rows.filter((row) => /^101[12]/.test(row.account))),
    net: sum(rows),
  };
}

/** The last financial year's end before `date`: the one the annual statements are drawn up for. */
export function lastYearEnd(loaded: Loaded, date: LocalDate): LocalDate {
  const ended = loaded.years
    .filter((year) => year.kind === 'financial' && year.to < date)
    .map((year) => year.to)
    .sort();
  return ended.at(-1) ?? addDays(`${date.slice(0, 4)}-01-01` as LocalDate, -1);
}

/** The equity reads of annual statements ending on `end`: that day, and the next, on which books
 * taken over at the start of a year hold their opening entry. */
export const statementsQueries = (end: LocalDate): TurnoverQuery[] => [
  equityQuery(end),
  equityQuery(addDays(end, 1)),
];

/** The calendar year's end before `date`, which a plan reads before the company's years are
 * known. */
export const calendarYearEnd = (date: LocalDate): LocalDate =>
  addDays(`${date.slice(0, 4)}-01-01` as LocalDate, -1);

const monthIndex = (date: LocalDate) => Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7));

/**
 * The year ends whose statements may be the last approved on `date`, the latest first. The law
 * reads the approved statements, and a year's are approved by the end of the fifth month after it:
 * until 31 May they may still be the ones of the year before.
 */
const approvedEnds = (
  date: LocalDate,
  yearEndBefore: (date: LocalDate) => LocalDate,
): LocalDate[] => {
  const last = yearEndBefore(date);
  return monthIndex(date) - monthIndex(last) <= 5 ? [last, yearEndBefore(last)] : [last];
};
export const calendarApprovedEnds = (date: LocalDate) => approvedEnds(date, calendarYearEnd);
export const lastApprovedEnds = (loaded: Loaded, date: LocalDate) =>
  approvedEnds(date, (day) => lastYearEnd(loaded, day));

/** The net assets in statements ending on `end`, from the opening entry of books taken over the
 * day after; null when the books hold no capital by then. */
function statementsPosition(loaded: Loaded, end: LocalDate): NetAssets | null {
  const closing = netAssetsOf(loaded, end);
  if (closing.capital > 0n) return closing;
  const opening = netAssetsOf(loaded, addDays(end, 1));
  return opening.capital > 0n ? { ...opening, date: end } : null;
}

/** Net assets that cover the whole capital are below no share of it. */
const covered = (position: NetAssets) => position.net >= position.capital;

/** The share of the capital below which the law forbids, or the gap that leaves it unknown. */
function shareAt(rules: RuleContext, date: LocalDate): { percent: bigint } | { gap: string } {
  try {
    return {
      percent: BigInt(
        rules.param<string>('ro.company.net_assets_share', 'accounting_transaction_date', date),
      ),
    };
  } catch (error) {
    if (!(error instanceof RuleGapError)) throw error;
    return { gap: error.message };
  }
}

const below = (position: NetAssets, percent: bigint) =>
  position.net * 100n < position.capital * percent;

const figures = (position: NetAssets) =>
  `${formatMoney(position.net, 'RON')} lei la ${position.date}, față de un capital social subscris de ${formatMoney(position.capital, 'RON')} lei`;

/** The positions the books hold in the statements of `ends`. */
const known = (loaded: Loaded, ends: readonly LocalDate[]) =>
  ends.map((end) => statementsPosition(loaded, end)).filter((position) => position !== null);

/**
 * What a dividend decided on `date` reads after its plan (the statements of `ends` read there):
 * the equity on that day, only when the statements do not settle the question, so that a decision
 * approved together with the month's other entries does not depend on them.
 */
export function dividendNetAssetsReads(
  loaded: Loaded,
  ends: readonly LocalDate[],
  date: LocalDate,
): TurnoverQuery[] {
  if (date < netAssetsRuleFrom) return [];
  const positions = known(loaded, ends);
  return positions.length && positions.every(covered) ? [] : [equityQuery(date)];
}

/**
 * A dividend decided on `date` on the last approved statements, which end on one of `ends` (the
 * latest first): refused while the net assets are below half of the capital in every one of them
 * and still are on the day of the decision ("numai după reîntregirea activului net"). When only
 * one is below, a person confirms which statements are the last approved; so when the books hold no
 * capital at the statements' end (taken over later) and the decision day alone speaks.
 */
export function dividendNetAssets(
  loaded: Loaded,
  rules: RuleContext,
  ends: readonly LocalDate[],
  date: LocalDate,
): Issue[] {
  if (date < netAssetsRuleFrom) return [];
  const positions = known(loaded, ends);
  if (positions.length && positions.every(covered)) return [];
  const now = netAssetsOf(loaded, date);
  if (covered(now)) return [];
  const share = shareAt(rules, date);
  if ('gap' in share) return [{ code: 'RULE_GAP', severity: 'block', message: share.gap }];
  if (!below(now, share.percent)) return [];
  const law = 'Legea nr. 31/1990 art. 69^1 alin. (2) și (3)';
  if (!positions.length)
    return [
      {
        code: 'NET_ASSETS',
        severity: 'ack',
        message: `Activul net este sub jumătate din capital (${figures(now)}), iar evidența nu cuprinde situația de la ${ends[0]}. Dacă și situațiile financiare aprobate arată un activ net sub jumătate din capitalul subscris, dividendele nu se pot repartiza până la reîntregirea lui (${law}). Confirmați că situațiile aprobate permit repartizarea.`,
      },
    ];
  const low = positions.filter((position) => below(position, share.percent));
  if (!low.length) return [];
  if (low.length < ends.length)
    return [
      {
        code: 'NET_ASSETS',
        severity: 'ack',
        message: `Activul net este sub jumătate din capitalul social subscris (${low.map(figures).join('; ')}) și nu a fost reîntregit până la data hotărârii (${formatMoney(now.net, 'RON')} lei). Dacă ultimele situații financiare aprobate sunt cele de la ${low[0]!.date}, dividendele nu se pot repartiza până la reîntregirea lui (${law}). Confirmați că ultimele situații aprobate permit repartizarea.`,
      },
    ];
  return [
    {
      code: 'NET_ASSETS',
      severity: 'block',
      message: `Activul net este sub jumătate din capitalul social subscris (${low.map(figures).join('; ')}) și nu a fost reîntregit până la data hotărârii (${formatMoney(now.net, 'RON')} lei): dividendele nu se pot repartiza până la reîntregirea lui (${law}).`,
    },
  ];
}

/**
 * A loan repaid to a shareholder on `date`: a person confirms it when the net assets are below half
 * of the capital in statements that may be the last approved, or below the whole of it on a day
 * whose share the register does not hold. The payment already left the bank when it is booked, so
 * nothing here refuses it. The prohibition reads the approved annual statements alone, so a later
 * restoration does not lift it. Books that hold no capital at those years' ends (a company founded
 * since, or taken over during the year) are not checked.
 */
export function loanRepaymentNetAssets(
  loaded: Loaded,
  rules: RuleContext,
  date: LocalDate,
): Issue[] {
  if (date < netAssetsRuleFrom) return [];
  const short = known(loaded, lastApprovedEnds(loaded, date)).filter(
    (position) => !covered(position),
  );
  if (!short.length) return [];
  const share = shareAt(rules, date);
  const low = 'gap' in share ? short : short.filter((position) => below(position, share.percent));
  if (!low.length) return [];
  const law =
    'amenda este de la 10.000 la 200.000 lei, iar societatea și asociatul răspund solidar, în limita sumei restituite, pentru obligațiile bugetare restante administrate de organul fiscal central (alin. (2^5) și (2^6))';
  return [
    {
      code: 'SHAREHOLDER_LOAN_REPAYMENT',
      severity: 'ack',
      message:
        'gap' in share
          ? `Activul net este sub capitalul social (${low.map(figures).join('; ')}), iar limita legală nu este verificată pentru data de ${date}. Dacă în ultimele situații financiare anuale aprobate activul net este sub limită, împrumuturile primite de la asociați nu se pot restitui (Legea nr. 31/1990 art. 67 alin. (2^4)): ${law}. Confirmați că restituirea este permisă.`
          : `Activul net este sub jumătate din capital (${low.map(figures).join('; ')}). Dacă ultimele situații financiare anuale aprobate sunt cele de la ${low.map((position) => position.date).join(' sau ')}, împrumuturile primite de la asociați nu se pot restitui (Legea nr. 31/1990 art. 67 alin. (2^4)): ${law}. Confirmați că restituirea este permisă.`,
    },
  ];
}
