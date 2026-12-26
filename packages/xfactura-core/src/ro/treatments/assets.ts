import { z } from 'zod';
import {
  financialYearOf,
  itemLinesKey,
  profileAt,
  type AssetState,
  type Effect,
  type Issue,
  type Loaded,
  type LineSpec,
  type Treatment,
} from '../../kernel';
import { divRound, formatMoney, parseMoney } from '../../money';
import { RuleGapError, type RuleContext } from '../../rules';
import { addDays, monthEnd, monthOf, monthStart, type LocalDate, type Month } from '../../time';
import {
  assetDeduction,
  basisIssues,
  depreciationRulesOf,
  firstYearCapOf,
  isFiscalBasis,
} from '../profit/depreciation';
import type { SuperAccelerated } from '../profit/parameters';
import type { ImpairmentAccounts } from '../yearend/parameters';

const block = (code: string, message: string, path?: string): Issue => ({
  code,
  severity: 'block',
  message,
  ...(path === undefined ? {} : { path }),
});

const policyMissing = (asset: AssetState) =>
  block(
    'POLICY_MISSING',
    `${asset.number}: înregistrați politica contabilă pentru luna scoaterii din funcțiune (policy.assets.disposal_month).`,
  );

export const depreciationInput = z
  .object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) })
  .strict();
export type DepreciationInput = z.infer<typeof depreciationInput>;

const monthIndex = (date: string) => Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1;

const rebuildOpening =
  'Reconstituiți registrele de la deschidere într-o companie nouă, cu toate fișele preluate înainte de prima înregistrare curentă.';

/** Whether the month an asset is disposed of is depreciated: the company's accounting policy. */
const disposalMonth = (loaded: Loaded, date: string) =>
  profileAt(loaded, 'policy.assets.disposal_month', date as LocalDate) as
    'included' | 'excluded' | null;

/** Straight-line depreciation booked by the end of the k-th month of use: the value in equal
 * monthly parts, each rounded so the parts add up, the last month reaching the full value. */
function straightLine(value: bigint, lifeMonths: number, months: number) {
  const k = BigInt(Math.max(0, Math.min(months, lifeMonths)));
  return divRound(value * k, BigInt(lifeMonths), 'halfAwayFromZero');
}

/** Depreciation starts in the month after commissioning. The cutover month is still to book. */
function elapsedAt(asset: Pick<AssetState, 'commissionedOn' | 'lifeMonths'>, cutover: LocalDate) {
  return Math.max(
    0,
    Math.min(asset.lifeMonths, monthIndex(cutover) - monthIndex(asset.commissionedOn) - 1),
  );
}

/** Cumulative book depreciation by the end of the month, or by the end of its preceding month. */
export function depreciationAt(
  asset: Pick<AssetState, 'value' | 'lifeMonths' | 'commissionedOn' | 'takeover'>,
  through: string,
  excludeMonth = false,
) {
  const months = monthIndex(through) - monthIndex(asset.commissionedOn) - (excludeMonth ? 1 : 0);
  const anchor = asset.takeover;
  if (!anchor) return straightLine(asset.value, asset.lifeMonths, months);
  const elapsed = elapsedAt(asset, anchor.date);
  if (anchor.depreciated === straightLine(asset.value, asset.lifeMonths, elapsed))
    return straightLine(asset.value, asset.lifeMonths, months);
  const remaining = asset.lifeMonths - elapsed;
  return remaining === 0
    ? anchor.depreciated
    : anchor.depreciated +
        straightLine(asset.value - anchor.depreciated, remaining, months - elapsed);
}

/** Recompute the outgoing fiscal position with the same deduction rules the profit tax uses. */
function fiscalTakeoverReview(
  assets: readonly AssetState[],
  cutover: LocalDate,
  rules: RuleContext,
): Issue[] {
  const issues: Issue[] = [];
  const details = [];
  const priorDay = addDays(cutover, -1);
  const priorMonthEnd = addDays(monthStart(monthOf(cutover)), -1);
  let depreciation: ReturnType<typeof depreciationRulesOf> | undefined;
  for (const asset of assets) {
    const basis = asset.fiscal;
    if (!basis || !isFiscalBasis(basis)) {
      issues.push(
        block(
          'ASSET_FISCAL',
          `${asset.number}: înregistrați întâi regimul fiscal al mijlocului fix (assets.recordFiscal).`,
        ),
      );
      continue;
    }
    depreciation ??= depreciationRulesOf(rules, `${cutover.slice(0, 4)}-01-01` as LocalDate);
    const superAccelerated = () =>
      rules.param<SuperAccelerated>(
        'ro.profit.superaccelerated',
        'asset_commissioning_date',
        asset.commissionedOn,
      );
    const problems = basisIssues(asset, basis, depreciation, {
      superAccelerated,
      threshold: () =>
        rules.param<string>(
          'ro.profit.asset_threshold',
          'asset_commissioning_date',
          asset.commissionedOn,
        ),
    });
    issues.push(...problems);
    if (problems.some((issue) => issue.severity === 'block')) continue;
    const cap = firstYearCapOf(basis, depreciation, superAccelerated);
    const deduction = assetDeduction(
      asset,
      basis,
      {
        from: asset.commissionedOn,
        to: basis.method.startsWith('full_') ? priorDay : priorMonthEnd,
      },
      depreciation,
      cap,
    );
    details.push({
      assetId: asset.id,
      number: asset.number,
      basis: {
        value: formatMoney(basis.value, 'RON'),
        method: basis.method,
        lifeMonths: basis.lifeMonths,
      },
      fiscalDepreciation: formatMoney(deduction.depreciation + deduction.full, 'RON'),
    });
  }
  return issues.some((issue) => issue.severity === 'block')
    ? issues
    : [
        ...issues,
        {
          code: 'ASSET_TAKEOVER_FISCAL',
          severity: 'ack',
          message:
            'Verificați baza fiscală și amortizarea fiscală recalculată de la punerea în funcțiune pentru fiecare mijloc fix. Confirmați că valorile corespund registrului fiscal predat.',
          details: { assets: details },
        },
      ];
}

export const assetTakeoverInput = z
  .object({
    date: z.iso.date().transform((value) => value as LocalDate),
    evidenceId: z.uuid(),
    assets: z
      .array(
        z
          .object({
            assetId: z.uuid(),
            depreciated: z.string().regex(/^(0|[1-9]\d{0,15})(\.\d{1,2})?$/),
            remainingMonths: z.number().int().min(0).max(1200),
          })
          .strict(),
      )
      .min(1)
      .max(5000),
  })
  .strict();
export type AssetTakeoverInput = z.infer<typeof assetTakeoverInput>;

/** Assigns depreciation already in the opening ledger to the existing fixed-asset cards. */
export const assetTakeover: Treatment<AssetTakeoverInput> = {
  id: 'assets.takeover',
  version: 1,
  description:
    'Preluarea amortizării cumulate din soldurile de deschidere în fișele mijloacelor fixe.',
  input: assetTakeoverInput,
  agent: true,
  summary:
    'Allocates opening accumulated depreciation to the fixed asset cards, leaving ledger balances unchanged.',
  toolset: 'books',
  dataClasses: ['books'],
  subject: ({ date }) => `opening:${date}:assets`,
  plan: ({ date, evidenceId }) => ({
    assets: true,
    profile: true,
    evidence: [evidenceId],
    assetOpening: { date },
  }),
  evaluate(input, loaded, rules) {
    const issues: Issue[] = [];
    if (!loaded.evidence.has(input.evidenceId))
      issues.push(
        block('EVIDENCE', 'Registrul mijloacelor fixe preluat nu este disponibil.', 'evidenceId'),
      );
    const year = financialYearOf(loaded, input.date);
    if (year?.from !== input.date)
      issues.push(
        block(
          'OPENING_DATE',
          'Preluarea se înregistrează în prima zi a exercițiului financiar.',
          'date',
        ),
      );
    else if (loaded.years.some((other) => other.kind === 'financial' && other.to < input.date))
      issues.push(
        block(
          'OPENING_EARLIER_YEAR',
          'Preluarea se înregistrează doar la începutul primului exercițiu financiar al registrelor.',
          'date',
        ),
      );
    const ordinary = loaded.assetOpening?.ordinaryEntry;
    if (ordinary)
      issues.push(
        block(
          'ASSET_TAKEOVER_LATE',
          `Preluarea mijloacelor fixe trebuia înregistrată înaintea notei nr. ${ordinary.number} din jurnalul ${ordinary.journalCode}, din data de ${ordinary.date}. ${rebuildOpening}`,
          'date',
        ),
      );
    if (
      !loaded.assetOpening?.entryId &&
      year?.from === input.date &&
      !issues.some((issue) => issue.path === 'date')
    )
      issues.push(
        block(
          'ASSET_TAKEOVER_OPENING',
          'Contabilizați întâi balanța de deschidere (ledger.general).',
          'date',
        ),
      );

    const lines: LineSpec[] = [];
    const cards = new Map<string, AssetState>();
    const taken = new Map<string, bigint>();
    const costs = new Map<string, bigint>();
    const review: Issue[] = [];
    const zeroDepreciationAssets: string[] = [];
    for (const [index, row] of input.assets.entries()) {
      const path = `assets.${index}`;
      const asset = loaded.assets.get(row.assetId);
      if (!asset) {
        issues.push(block('ASSET', 'Mijlocul fix nu există.', `${path}.assetId`));
        continue;
      }
      if (asset.takeover || cards.has(asset.id)) {
        issues.push(
          block(
            'ASSET_ALREADY_TAKEN_OVER',
            `${asset.number}: mijlocul fix figurează deja în preluare.`,
            `${path}.assetId`,
          ),
        );
        continue;
      }
      cards.set(asset.id, asset);
      if (asset.disposedOn)
        issues.push(
          block(
            'ASSET_DISPOSED',
            `${asset.number}: mijlocul fix a fost scos din funcțiune.`,
            `${path}.assetId`,
          ),
        );
      if (asset.commissionedOn >= input.date)
        issues.push(
          block(
            'ASSET_TAKEOVER_COMMISSIONED',
            `${asset.number}: punerea în funcțiune trebuie să preceadă data preluării.`,
            `${path}.assetId`,
          ),
        );
      const bani = parseMoney(row.depreciated, 'RON');
      if (bani > asset.value)
        issues.push(
          block(
            'ASSET_TAKEOVER_COST',
            `${asset.number}: amortizarea cumulată depășește valoarea de intrare.`,
            `${path}.depreciated`,
          ),
        );
      const remaining = asset.lifeMonths - elapsedAt(asset, input.date);
      if (row.remainingMonths !== remaining)
        issues.push(
          block(
            'ASSET_TAKEOVER_LIFE',
            `${asset.number}: fișa indică ${remaining} luni rămase la data preluării.`,
            `${path}.remainingMonths`,
          ),
        );
      if (remaining === 0 && bani < asset.value)
        issues.push(
          block(
            'ASSET_TAKEOVER_RESIDUAL',
            `${asset.number}: durata de utilizare s-a încheiat, dar valoarea nu este amortizată integral.`,
            `${path}.depreciated`,
          ),
        );
      const native = depreciationAt(asset, input.date, true);
      if (bani !== native) {
        const depreciated = formatMoney(bani, 'RON');
        const straightLine = formatMoney(native, 'RON');
        review.push({
          code: 'ASSET_TAKEOVER_SCHEDULE',
          severity: 'info',
          message: `${asset.number}: amortizarea cumulată preluată (${depreciated} lei) diferă de amortizarea liniară calculată până la preluare (${straightLine} lei).`,
          path: `${path}.depreciated`,
          details: { assetId: asset.id, depreciated, straightLine },
        });
      }
      if (asset.account.startsWith('21'))
        costs.set(asset.account, (costs.get(asset.account) ?? 0n) + asset.value);
      if (bani === 0n) {
        zeroDepreciationAssets.push(asset.id);
        continue;
      }
      const account = asset.depreciationAccount;
      taken.set(account, (taken.get(account) ?? 0n) + bani);
      lines.push(
        { account, side: 'D', bani },
        {
          account,
          side: 'C',
          bani,
          analytics: { item: asset.id },
          memo: `${asset.number} ${asset.name}`,
        },
      );
    }
    if (issues.length) return { effect: null, issues };
    for (const [account, bani] of taken) {
      const available = loaded.assetOpening?.untaggedDepreciation.get(account) ?? 0n;
      if (bani > available)
        issues.push(
          block(
            'ASSET_TAKEOVER_EXCEEDS',
            `Soldul curent fără mijloc fix al contului ${account} este de ${formatMoney(available, 'RON')} lei, iar suma cerută este de ${formatMoney(bani, 'RON')} lei.`,
            'assets',
          ),
        );
    }
    if (issues.length) return { effect: null, issues };
    for (const [account, bani] of costs) {
      const balance = loaded.assetOpening?.costBalances.get(account) ?? 0n;
      if (bani > balance) {
        const cost = formatMoney(bani, 'RON');
        const atCutover = formatMoney(balance, 'RON');
        review.push({
          code: 'ASSET_TAKEOVER_COST_BALANCE',
          severity: 'ack',
          message: `Confirmați diferența pentru contul ${account}. Valoarea de intrare din fișele preluate (${cost} lei) depășește soldul la data preluării (${atCutover} lei).`,
          details: { account, cost, balance: atCutover },
        });
      }
    }
    const fiscal =
      profileAt(loaded, 'income_tax', input.date) === 'profit'
        ? fiscalTakeoverReview([...cards.values()], input.date, rules)
        : [
            {
              code: 'ASSET_TAKEOVER_FISCAL',
              severity: 'ack' as const,
              message: 'Confirmați că valorile fiscale nu au fost reconciliate la preluare.',
            },
          ];
    if (fiscal.some((issue) => issue.severity === 'block')) return { effect: null, issues: fiscal };
    return {
      effect: {
        schema: 'effect@1',
        date: input.date,
        journalClass: lines.length ? 'general' : 'memo',
        journalCode: 'DESCHIDERE',
        description: 'Preluarea mijloacelor fixe',
        lines,
        openItems: [],
        taxEntries: [],
        schedules: [],
        explanation: {
          summary:
            input.assets.length === 1
              ? '1 mijloc fix preluat în registru.'
              : `${input.assets.length} mijloace fixe preluate în registru.`,
          details: { evidenceId: input.evidenceId, zeroDepreciationAssets },
        },
      },
      issues: [...review, ...fiscal],
    };
  },
};

/**
 * A month's straight-line depreciation of the fixed assets in the register (OMFP 1802/2014 pct.
 * 238): from the month after commissioning until the value is recovered, over the accounting
 * life. Each asset's line carries it as the item, so the ledger holds its accumulated
 * depreciation; a month missed or booked twice stops the next one.
 */
export const assetDepreciation: Treatment<DepreciationInput> = {
  id: 'assets.depreciate',
  version: 1,
  description: 'Amortizarea lunară, liniară, a mijloacelor fixe din registru.',
  input: depreciationInput,
  agent: true,
  summary: "The month's straight-line depreciation of the fixed assets in the register.",
  toolset: 'close',
  subject: (input) => `depreciation:${input.month}`,
  plan: () => ({ assets: true, profile: true }),
  evaluate(input, loaded) {
    const issues: Issue[] = [];
    const start = monthStart(input.month as Month);
    const end = monthEnd(input.month as Month);
    const due: { asset: AssetState; bani: bigint }[] = [];
    for (const asset of loaded.assets.values()) {
      if (asset.commissionedOn >= start) continue;
      if (asset.disposedOn && asset.disposedOn < start) continue;
      if (asset.disposedOn && asset.disposedOn <= end) {
        const policy = disposalMonth(loaded, asset.disposedOn);
        if (!policy) {
          issues.push(policyMissing(asset));
          continue;
        }
        if (policy === 'excluded') continue;
      }
      const k = monthIndex(start) - monthIndex(asset.commissionedOn);
      if (asset.takeover && asset.takeover.date > end) continue;
      const missingFromOpening =
        !asset.takeover &&
        loaded.assetTakeoverDate !== undefined &&
        loaded.assetTakeoverDate <= end &&
        asset.commissionedOn < loaded.assetTakeoverDate &&
        asset.depreciated === 0n &&
        depreciationAt(asset, loaded.assetTakeoverDate, true) > 0n;
      if (k > asset.lifeMonths && !missingFromOpening) continue;
      const before = depreciationAt(asset, start, true);
      if (asset.depreciated !== before) {
        issues.push(
          block(
            'DEPRECIATION_GAP',
            `${asset.number}: amortizarea înregistrată (${formatMoney(asset.depreciated, 'RON')} lei) nu este cea a lunilor anterioare (${formatMoney(before, 'RON')} lei).${missingFromOpening ? ` ${rebuildOpening}` : ''}`,
          ),
        );
        continue;
      }
      const bani = depreciationAt(asset, end) - before;
      if (bani > 0n) due.push({ asset, bani });
    }
    if (!issues.length && !due.length)
      issues.push(
        block('NOTHING_TO_DEPRECIATE', `Nicio imobilizare de amortizat în ${input.month}.`),
      );
    if (issues.length) return { effect: null, issues };

    const expense = new Map<string, bigint>();
    for (const { asset, bani } of due)
      expense.set(asset.expenseAccount, (expense.get(asset.expenseAccount) ?? 0n) + bani);
    const lines: LineSpec[] = [
      ...[...expense].map(([account, bani]): LineSpec => ({ account, side: 'D', bani })),
      ...due.map(({ asset, bani }): LineSpec => ({
        account: asset.depreciationAccount,
        side: 'C',
        bani,
        analytics: { item: asset.id },
        memo: `${asset.number} ${asset.name}`,
      })),
    ];
    const total = due.reduce((sum, item) => sum + item.bani, 0n);
    const effect: Effect = {
      schema: 'effect@1',
      date: end,
      journalClass: 'general',
      journalCode: 'AMORTIZARE',
      description: `Amortizare ${input.month}`,
      lines,
      openItems: [],
      taxEntries: [],
      schedules: [],
      explanation: {
        summary: `${due.length} mijloace fixe, amortizare ${formatMoney(total, 'RON')} lei.`,
        details: {
          month: input.month,
          assets: due.map(({ asset, bani }) => ({
            number: asset.number,
            amount: formatMoney(bani, 'RON'),
            accumulated: formatMoney(asset.depreciated + bani, 'RON'),
            value: formatMoney(asset.value, 'RON'),
          })),
          clauses: ['OMFP1802/2014:pct.238'],
        },
      },
    };
    return { effect, issues };
  },
};

const allowances = { prefixes: ['29'] };

export const derecognitionInput = z.object({ assetId: z.uuid() }).strict();
export type DerecognitionInput = z.infer<typeof derecognitionInput>;

/**
 * An asset disposed of leaves the books on its disposal date: its depreciation booked (28x) and
 * the value not yet recovered (6583) against its value (20x, 21x). Its depreciation must first
 * be booked through the disposal, as the company's policy for the disposal month says. The
 * impairment it still holds (29x, `impairment:<asset>`) goes to revenue in the same entry (OMFP
 * nr. 1.802/2014 pct. 95 alin. (3)). A sale's invoice is recognized on its own.
 */
export const assetDerecognition: Treatment<DerecognitionInput> = {
  id: 'assets.derecognize',
  version: 2,
  description: 'Scoaterea din evidență a unui mijloc fix cedat sau casat.',
  input: derecognitionInput,
  agent: true,
  summary: 'Derecognition of a fixed asset that was sold or scrapped.',
  subject: (input) => `asset-disposal:${input.assetId}`,
  plan: () => ({ assets: true, profile: true, itemLines: allowances }),
  evaluate(input, loaded, rules) {
    const asset = loaded.assets.get(input.assetId);
    if (!asset)
      return { effect: null, issues: [block('ASSET', 'Mijlocul fix nu există.', 'assetId')] };
    if (!asset.disposedOn)
      return {
        effect: null,
        issues: [
          block('NOT_DISPOSED', 'Înregistrați întâi scoaterea din funcțiune (assets.dispose).'),
        ],
      };
    const policy = disposalMonth(loaded, asset.disposedOn);
    if (!policy) return { effect: null, issues: [policyMissing(asset)] };
    const due = depreciationAt(asset, asset.disposedOn, policy === 'excluded');
    if (asset.depreciated !== due)
      return {
        effect: null,
        issues: [
          block(
            'DEPRECIATION_DUE',
            `${asset.number}: amortizarea până la scoaterea din funcțiune este ${formatMoney(due, 'RON')} lei, înregistrată ${formatMoney(asset.depreciated, 'RON')} lei.`,
          ),
        ],
      };
    const remaining = asset.value - asset.depreciated;
    const lines: LineSpec[] = [
      ...(asset.depreciated
        ? [
            {
              account: asset.depreciationAccount,
              side: 'D' as const,
              bani: asset.depreciated,
              analytics: { item: asset.id },
            },
          ]
        : []),
      ...(remaining ? [{ account: '6583', side: 'D' as const, bani: remaining }] : []),
      {
        account: asset.account,
        side: 'C',
        bani: asset.value,
        memo: `${asset.number} ${asset.name}`,
      },
    ];
    // The impairment held, on the account it was booked on.
    const impaired = (loaded.itemLines.get(itemLinesKey(allowances)) ?? [])
      .filter((row) => row.item === `impairment:${asset.id}` && row.credit > row.debit)
      .map((row) => ({ account: row.account, bani: row.credit - row.debit }));
    const released = impaired.reduce((sum, row) => sum + row.bani, 0n);
    if (released) {
      let revenue: string;
      try {
        revenue = rules.param<ImpairmentAccounts>(
          'ro.impairment.accounts',
          'accounting_transaction_date',
          asset.disposedOn,
        ).assets.revenue;
      } catch (error) {
        if (!(error instanceof RuleGapError)) throw error;
        return { effect: null, issues: [block('RULE_GAP', error.message)] };
      }
      lines.push(
        ...impaired.map(({ account, bani }): LineSpec => ({
          account,
          side: 'D',
          bani,
          analytics: { item: `impairment:${asset.id}` },
          memo: `${asset.number} ${asset.name}`,
        })),
        { account: revenue, side: 'C', bani: released },
      );
    }
    const effect: Effect = {
      schema: 'effect@1',
      date: asset.disposedOn,
      journalClass: 'general',
      journalCode: 'IMOBILIZARI',
      description: `Scoatere din evidență ${asset.number} ${asset.name}`,
      lines,
      openItems: [],
      taxEntries: [],
      schedules: [],
      explanation: {
        summary: `Valoare ${formatMoney(asset.value, 'RON')} lei, amortizată ${formatMoney(asset.depreciated, 'RON')} lei, rămasă ${formatMoney(remaining, 'RON')} lei.${released ? ` Ajustarea pentru depreciere de ${formatMoney(released, 'RON')} lei se reia la venituri.` : ''}`,
        details: {
          asset: asset.number,
          policy,
          ...(released
            ? { released: formatMoney(released, 'RON'), clauses: ['OMFP1802/2014:pct.95'] }
            : {}),
        },
      },
    };
    return { effect, issues: [] };
  },
};
