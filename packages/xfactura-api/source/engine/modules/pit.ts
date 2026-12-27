import { and, asc, eq, gte, inArray, isNotNull, like, lte, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { DomainError, requireCondition } from 'xfactura-core/errors';
import { profileAt, type AssetState, type Issue, type JsonValue } from 'xfactura-core/kernel';
import { formatMoney, LEDGER_CURRENCY, parseMoney } from 'xfactura-core/money';
import { booksSystemOf, entityFormOf, individualForms } from 'xfactura-core/ro/entity';
import {
  adjustedNorm,
  adjustmentFact,
  amountFact,
  attributionFact,
  attributeSources,
  casDue,
  cassOtherDue,
  daysBetween,
  declaredFact,
  distributeByQuota,
  carsPerPerson,
  cassDue,
  chargeJournals,
  explain,
  classifyMarked,
  deductibleContributions,
  euroToBani,
  eurRateFact,
  incomeTax,
  isTreasury,
  journalRows,
  memberStatusFact,
  natureOf,
  normFact,
  offsetLosses,
  otherStatusFact,
  realSourceIncome,
  segmentsOf,
  sourceSubject,
  statedAmount as money,
  toLeu,
  yearSubject,
  type AmountFact,
  type Attribution,
  type CasRule,
  type CassOtherRule,
  type CassRule,
  type CasStatus,
  type LedgerEntry,
  type LedgerLine,
  type LimitedVehicle,
  type LossesFact,
  type LossRule,
  type LossVintage,
  type NatureCatalogue,
  type NatureCode,
  type NormaRule,
  type NormFact,
  type PitLimits,
  type RealSource,
  type Rounding,
  type Segment,
  type SourcePart,
  type SourcesRule,
  type StatedKind,
} from 'xfactura-core/ro/pit';
import type { NormCriterion } from 'xfactura-core/ro/declarations/d212';
import {
  assetDeduction,
  basisIssues,
  depreciationRulesOf,
  isFiscalBasis,
  type AssetDeduction,
  type DepreciationRules,
  type FiscalBasis,
  type SuperAccelerated,
} from 'xfactura-core/ro/profit';
import { lei as leiText, roAmount, roDate } from 'xfactura-core/ro/texts';
import { questionIssue, type QuestionSubject } from 'xfactura-core/questions/kinds';
import { RuleGapError, type RuleContext } from 'xfactura-core/rules';
import { addDays, monthEnd, type LocalDate, type Month } from 'xfactura-core/time';
import type { Transaction } from '../db/database';
import {
  artifactEvents,
  artifacts,
  assets,
  documents,
  entries,
  evidence,
  fiscalYears,
  incomeSources,
  lines,
  openItems,
  parties,
  proposals,
  questionAnswers,
  questions,
} from '../db/schema';
import { appendAudit, type Actor, type Commands } from '../kernel/commands';
import { entryStands } from '../kernel/ledger';
import type { CloseCheck } from '../kernel/periods';
import { hashOf } from 'xfactura-core/hash';
import { maskCnpText } from '../kernel/personal';
import { pitAnswers } from '../kernel/pit-marks';
import { statedFacts, type Stated } from '../kernel/pit-stated';
import {
  cashJournalOf,
  entriesOfItems,
  itemsOf,
  ledgerEntries,
  loadTreasuryLedger,
} from '../kernel/reports';
import { agreements, agreementsIn, quotaText } from './enterprise';
import { yearDoubts } from './pit-doubts';
import { loadState } from '../kernel/state';

const day = z.iso.date();
const lei = (bani: bigint) => formatMoney(bani, LEDGER_CURRENCY);
const block = (code: string, message: string): Issue => ({ code, severity: 'block', message });
const info = (code: string, message: string): Issue => ({ code, severity: 'info', message });
/** An issue with the question whose answer settles it. */
const asking = (
  issue: Issue,
  kind: StatedKind,
  subject: QuestionSubject,
  name?: string,
): Issue => ({
  ...issue,
  details: {
    ...(issue.details as Record<string, JsonValue> | undefined),
    question: { kind, subject: { ...subject }, params: name === undefined ? {} : { name } },
  },
});
/** The issues a year's fact settles, with its question. */
const askingYear = (issue: Issue, income: number): Issue =>
  issue.code === 'PIT_SOURCE_UNATTRIBUTED'
    ? asking(issue, 'pit.attribution', yearSubject(income))
    : issue.code === 'PIT_EUR_RATE'
      ? asking(issue, 'pit.eurRate', yearSubject(income))
      : issue;
const year = (date: string) => Number(date.slice(0, 4));

export const incomeSourceInput = z
  .object({
    /** A new version of this source; omitted for a new source. */
    sourceId: z.uuid().optional(),
    /** The date this version applies from: the start of activity for the first. */
    effectiveFrom: day,
    name: z.string().trim().min(2).max(200),
    caen: z.string().regex(/^\d{4}$/),
    place: z.string().trim().min(2).max(300),
    county: z.string().regex(/^[A-Z]{1,2}$/),
    authorization: z
      .object({ number: z.string().trim().min(1).max(60), date: day })
      .strict()
      .optional(),
    startedOn: day,
    suspension: z.object({ from: day, to: day.optional() }).strict().optional(),
    endedOn: day.optional(),
    /** A liberal profession (Codul fiscal art. 67 alin. (2)). */
    liberal: z.boolean(),
    method: z.enum(['sistem_real', 'norma']),
    /** For the real system: required by law, or opted for (art. 69^1). */
    realBasis: z.enum(['required', 'option']).optional(),
    /** The registration certificate, the authorization or the declaration of the option. */
    evidenceId: z.uuid(),
  })
  .strict()
  .refine((input) => (input.method === 'norma') === (input.realBasis === undefined), {
    message: 'Sistemul real se aplică prin lege (required) sau prin opțiune (option); norma nu.',
    path: ['realBasis'],
  })
  .refine((input) => !(input.liberal && input.method === 'norma'), {
    message:
      'Venitul net din profesii liberale nu se stabilește pe bază de normă (art. 69 alin. (1)).',
    path: ['method'],
  })
  .refine(
    (input) =>
      input.startedOn <= input.effectiveFrom &&
      (!input.endedOn || input.startedOn <= input.endedOn) &&
      (!input.suspension?.to || input.suspension.from <= input.suspension.to),
    { message: 'Datele activității nu sunt în ordine.', path: ['effectiveFrom'] },
  );

export type IncomeSourceRow = typeof incomeSources.$inferSelect;

/** Each source's versions, oldest first. */
async function sourceVersions(tx: Transaction, companyId: string) {
  const rows = await tx
    .select()
    .from(incomeSources)
    .where(eq(incomeSources.companyId, companyId))
    .orderBy(asc(incomeSources.sourceId), asc(incomeSources.seq));
  return Map.groupBy(rows, (row) => row.sourceId);
}

/** A source's version in force on a date, if it had started. */
const versionAt = (versions: readonly IncomeSourceRow[], date: string) =>
  versions.filter((row) => row.effectiveFrom <= date).at(-1);

/**
 * The income sources of a PFA, II or IF: activity, place, dates and how the net income is set,
 * versioned. The law's sequence is checked here first and by the database again: a change to a
 * norm or to the real system by option from 1 January only, and an option kept for its 2-year
 * periods (art. 69^1).
 */
export class IncomeSources {
  constructor(private readonly commands: Commands) {}

  record(actor: Actor, key: string, input: z.infer<typeof incomeSourceInput>) {
    return this.commands.run(actor, key, 'pfa.sources.record', input, 'review', async (tx) => {
      const { loaded } = await loadState(tx, actor.companyId, { profile: true });
      requireCondition(
        individualForms.includes(entityFormOf(loaded.profile, input.effectiveFrom as LocalDate)),
        'INCOME_SOURCE_FORM',
        'Sursele de venit se înregistrează pentru o PFA, II sau IF.',
      );
      const [file] = await tx
        .select({ id: evidence.id })
        .from(evidence)
        .where(and(eq(evidence.companyId, actor.companyId), eq(evidence.id, input.evidenceId)));
      requireCondition(file, 'EVIDENCE', 'Documentul justificativ nu este disponibil.', 404);
      const sourceId = input.sourceId ?? this.commands.ids();
      const previous = input.sourceId
        ? ((await sourceVersions(tx, actor.companyId)).get(input.sourceId) ?? [])
        : [];
      requireCondition(
        !input.sourceId || previous.length,
        'NOT_FOUND',
        'Sursa de venit nu există.',
        404,
      );
      const last = previous.at(-1);
      requireCondition(
        last ? input.effectiveFrom >= last.effectiveFrom : input.effectiveFrom === input.startedOn,
        'INCOME_SOURCE_DATE',
        last
          ? 'O versiune nouă se aplică cel mai devreme de la data celei anterioare.'
          : 'Prima versiune a sursei se aplică de la începerea activității.',
      );
      const changed =
        last && (last.method !== input.method || last.realBasis !== (input.realBasis ?? null));
      requireCondition(
        !changed || input.realBasis === 'required' || input.effectiveFrom.endsWith('-01-01'),
        'INCOME_SOURCE_METHOD_DATE',
        'Trecerea la normă sau, prin opțiune, la sistemul real se face de la 1 ianuarie (art. 69^1 din Codul fiscal).',
      );
      if (changed && input.method === 'norma' && last.realBasis === 'option') {
        const run = previous.slice(
          previous.findLastIndex(
            (row) => !(row.method === 'sistem_real' && row.realBasis === 'option'),
          ) + 1,
        );
        const opted = year(run[0]!.effectiveFrom);
        const elapsed = year(input.effectiveFrom) - opted;
        requireCondition(
          elapsed >= 2 && elapsed % 2 === 0,
          'INCOME_SOURCE_OPTION_LOCK',
          `Opțiunea pentru sistemul real din ${opted} este obligatorie 2 ani fiscali și se reînnoiește tacit (art. 69^1 alin. (2)): revenirea la normă este posibilă de la 1 ianuarie ${opted + (elapsed < 2 ? 2 : elapsed + 1)}.`,
        );
      }
      const seq = (last?.seq ?? 0) + 1;
      await tx.insert(incomeSources).values({
        companyId: actor.companyId,
        sourceId,
        seq,
        effectiveFrom: input.effectiveFrom,
        name: input.name,
        caen: input.caen,
        place: input.place,
        county: input.county,
        authorizationNumber: input.authorization?.number ?? null,
        authorizationDate: input.authorization?.date ?? null,
        startedOn: input.startedOn,
        suspendedFrom: input.suspension?.from ?? null,
        suspendedTo: input.suspension?.to ?? null,
        endedOn: input.endedOn ?? null,
        liberal: input.liberal,
        method: input.method,
        realBasis: input.realBasis ?? null,
        evidenceId: input.evidenceId,
        createdBy: actor.actorId,
      });
      await appendAudit(tx, {
        companyId: actor.companyId,
        actorId: actor.actorId,
        action: 'pfa.sources.recorded',
        body: { sourceId, seq },
      });
      return { sourceId, seq };
    });
  }

  list(actor: Actor) {
    return this.commands.read(actor, 'pfa.sources.list', async (tx) =>
      [...(await sourceVersions(tx, actor.companyId))].map(([sourceId, versions]) => ({
        sourceId,
        versions: versions.map((row) => ({
          seq: row.seq,
          effectiveFrom: row.effectiveFrom,
          name: row.name,
          caen: row.caen,
          place: row.place,
          county: row.county,
          authorization: row.authorizationNumber
            ? { number: row.authorizationNumber, date: row.authorizationDate }
            : null,
          startedOn: row.startedOn,
          suspension: row.suspendedFrom ? { from: row.suspendedFrom, to: row.suspendedTo } : null,
          endedOn: row.endedOn,
          liberal: row.liberal,
          method: row.method,
          realBasis: row.realBasis,
          evidenceId: row.evidenceId,
        })),
      })),
    );
  }
}

/** What the register needs besides the books. Each may be stated once, as a fact of the year (core
 * `ro/pit/stated.ts`), and is then read from there; one given here comes first. */
export const fiscalRegisterInput = z
  .object({
    year: z.number().int().min(2000).max(2100),
    /** BNR's average EUR rate of the year, from its publication: for the euro limits of art. 68
     * alin. (5) (norme pct. 7 alin. (6)) and the 25.000 euro threshold of art. 69 alin. (9). */
    eurAnnualRate: eurRateFact.optional(),
    /** The income chosen as the CAS base (art. 148 alin. (2)); the least the law allows when
     * omitted. */
    casIncome: money.optional(),
    /** The owner's net incomes and norms of other independent activities, outside these books,
     * counted for CAS and for the CASS of independent income (art. 148 alin. (3), art. 170 alin.
     * (1)). Intellectual property is `declaredIncome`: its CASS follows art. 170 alin. (2). */
    otherIncome: amountFact.optional(),
    /** Losses of a source as last declared: from years before these books, or of a year in them
     * the person takes as declared (zero for none). The years up to the latest declared one are
     * then not computed from the books. */
    openingLosses: z
      .array(
        amountFact
          .extend({ sourceId: z.uuid(), year: z.number().int().min(2000).max(2100) })
          .strict(),
      )
      .max(20)
      .default([]),
    /** Non-cash items the books do not hold. */
    adjustments: z.array(adjustmentFact).max(50).default([]),
    /** The norm of each source on a norm. */
    norms: z
      .array(normFact.extend({ sourceId: z.uuid() }).strict())
      .max(20)
      .default([]),
    /** BNR's average EUR rate of the previous year: a source on a norm whose gross income that
     * year exceeded 25.000 euro is in the real system from this year (art. 69 alin. (9)). */
    previousEurAnnualRate: eurRateFact.optional(),
    /** The previous year's gross income of a source on a norm, when these books do not hold that
     * year: from the fiscal register's income part or the declaration filed. */
    previousGross: z
      .array(amountFact.extend({ sourceId: z.uuid() }).strict())
      .max(20)
      .default([]),
    /** With several sources in the year, the register is kept per source (OMFP nr. 3.254/2017
     * art. 3 alin. (3)–(4), art. 4 alin. (1), art. 5 alin. (1)): the source of each account the
     * receipts, payments, fixed assets and expense reports are booked on (with its analytics, the
     * longest match winning), and, for accounts whose expenses serve several sources, the key the
     * person states for them (by gross income or by fixed shares), each with its document. */
    attribution: attributionFact.optional(),
    /** Income the person declares from outside these books, as declared: rent, investments
     * (interest, gains), dividends and intellectual property. It counts for the CASS of art. 170
     * alin. (2)–(3) and for the exception of art. 174 alin. (7) lit. b), never for the business's
     * income tax; intellectual property counts for CAS too (art. 148 alin. (1), (3)), unless the
     * person has salaries or a pension (`otherStatus`). Left out: from 2027, withdrawals from a CEI
     * account, which art. 155 alin. (1) lit. g) no longer names. A PFA's or an II's holder only: a
     * family enterprise has no such income. */
    declaredIncome: z.array(declaredFact).max(20).default([]),
    /** Whether the person had salaries or a pension in the year, whatever the amount: they owe no
     * CAS on intellectual property with salaries (art. 150 alin. (2)) and no CASS on it with either
     * (art. 154 alin. (1) lit. h^1)). Read only with such income, where the profile does not say. */
    otherStatus: otherStatusFact.optional(),
  })
  .strict();
export type FiscalRegisterInput = z.infer<typeof fiscalRegisterInput>;

/**
 * An input with what the year's facts state and it leaves out (`Stated`): an amount or a rate not
 * given, the norm, the gross income and the losses of each source not named, and the adjustments
 * and the declared income when none is given. A holder's own facts are not an enterprise's; a
 * member's losses are theirs (`partyId`).
 */
export function withStated(
  given: FiscalRegisterInput,
  stated: Stated,
  form: string,
  partyId: string | null = null,
) {
  const { year: income } = given;
  const own = form === 'if' ? undefined : stated.income(income);
  const told = new Set(given.openingLosses.map((item) => item.sourceId));
  const losses =
    form === 'if' && partyId === null
      ? []
      : stated.losses(income, partyId).filter((item) => !told.has(item.sourceId));
  const of = <T>(
    kind: 'pit.norm' | 'pit.gross',
    at: number,
    listed: readonly (T & { sourceId: string })[],
  ) =>
    stated.answers.flatMap((answer) =>
      answer.kind === kind &&
      answer.year === at &&
      !listed.some((item) => item.sourceId === answer.sourceId)
        ? [{ ...(answer.value as T), sourceId: answer.sourceId! }]
        : [],
    );
  // Looked for only when the call does not give it: what is not read makes no return stale.
  const maybe = <Key extends keyof FiscalRegisterInput>(
    key: Key,
    value: () => FiscalRegisterInput[Key] | undefined,
  ) => {
    const held = given[key] ?? value();
    return held === undefined ? {} : { [key]: held };
  };
  const input: FiscalRegisterInput = {
    ...given,
    ...maybe('eurAnnualRate', () => stated.eurRate(income)),
    // Only a norm reads the year before; the register counts them as read there.
    ...maybe('previousEurAnnualRate', () => stated.peekEurRate(income - 1)),
    ...maybe('attribution', () => stated.attribution(income)),
    ...maybe('otherIncome', () => own?.activities),
    ...maybe('otherStatus', () => own?.status),
    ...maybe('casIncome', () => (form === 'if' ? undefined : stated.choices(income)?.casIncome)),
    openingLosses: [
      ...given.openingLosses,
      ...losses.flatMap(({ sourceId, year: at, stated: { losses: left, evidenceId } }) => [
        ...left.map((item) => ({ ...item, sourceId, evidenceId })),
        // What is not named was recovered, or never lost: the years up to it are declared.
        ...(left.some((item) => item.year === at)
          ? []
          : [{ sourceId, year: at, amount: '0', evidenceId }]),
      ]),
    ],
    adjustments: given.adjustments.length ? given.adjustments : (stated.adjustments(income) ?? []),
    norms: [...given.norms, ...of<NormFact>('pit.norm', income, given.norms)],
    previousGross: [
      ...given.previousGross,
      ...of<AmountFact>('pit.gross', income - 1, given.previousGross),
    ],
    declaredIncome: given.declaredIncome.length ? given.declaredIncome : (own?.declared ?? []),
  };
  return { input, losses };
}

const adjustmentNatures: Record<
  FiscalRegisterInput['adjustments'][number]['kind'],
  { nature: NatureCode; sign: 1n | -1n; label: string }
> = {
  in_kind: { nature: 'income.activity', sign: 1n, label: 'Venituri în natură' },
  withdrawn_assets: {
    nature: 'income.asset_sale',
    sign: 1n,
    label: 'Bunuri ale afacerii trecute în patrimoniul personal (prețul pieței)',
  },
  forgiven_debts: { nature: 'income.activity', sign: 1n, label: 'Datorii anulate sau scutite' },
  undepreciated_sold: {
    nature: 'expense.full',
    sign: -1n,
    label: 'Valoarea rămasă neamortizată a bunurilor înstrăinate',
  },
};

/** Adjustments as parts of the register, each on its source. */
const adjustmentParts = (
  given: readonly Pick<
    FiscalRegisterInput['adjustments'][number],
    'sourceId' | 'kind' | 'amount'
  >[],
): SourcePart[] =>
  given.map((item) => {
    const kind = adjustmentNatures[item.kind];
    return {
      nature: kind.nature,
      account: '',
      flow: kind.sign * parseMoney(item.amount, LEDGER_CURRENCY),
      date: null,
      sourceId: item.sourceId,
    };
  });

interface YearParams {
  rate: string;
  rounding: Rounding;
  loss: LossRule;
  limits: PitLimits;
  /** Read only for a source taxed by norm: a year without its rule blocks only such sources. */
  norma: NormaRule | { gap: string };
  catalogue: NatureCatalogue;
  minimumWage: bigint;
  casRate: string;
  cas: CasRule;
  cassRate: string;
  cass: CassRule;
}

/** Every parameter of an income year, or the gap that prevents the year's computation. */
function yearParams(rules: RuleContext, income: number): YearParams {
  const at = `${income}-01-01` as LocalDate;
  const param = <T>(key: string) => rules.param<T>(key, 'fiscal_year_start', at);
  try {
    return {
      rate: param('ro.pit.rate'),
      rounding: {
        base: param('ro.pit.rounding'),
        amount: rules.param('ro.declaration.rounding', 'reporting_period_start', at),
      },
      loss: param('ro.pit.loss'),
      limits: param('ro.pit.limits'),
      norma: (() => {
        try {
          return param<NormaRule>('ro.pit.norma');
        } catch (error) {
          if (!(error instanceof RuleGapError)) throw error;
          return { gap: error.message };
        }
      })(),
      catalogue: param('ro.pit.natures'),
      minimumWage: parseMoney(param<string>('ro.min_wage.contributions'), LEDGER_CURRENCY),
      casRate: param('ro.cas.rate'),
      cas: param('ro.cas.independent'),
      cassRate: param('ro.cass.rate'),
      cass: param('ro.cass.independent'),
    };
  } catch (error) {
    if (!(error instanceof RuleGapError)) throw error;
    requireCondition(false, 'RULE_GAP', error.message, 422, { ...error.gap });
  }
}

/** An asset as the register's messages, questions and rows name it: whoever reads them may not read
 * a CNP someone wrote in its name. */
const cardName = (card: Pick<AssetState, 'number' | 'name'>) =>
  maskCnpText(`${card.number} ${card.name}`, true);

/**
 * Fiscal depreciation of the year. A self-employed person depreciates by art. 28 (art. 68 alin. (4)
 * lit. d); norme pct. 7 alin. (5) lit. n)), so each asset deducts what its fiscal basis gives
 * (`assets.recordFiscal`): its method, value and life, and the 1,500 lei a month of a passenger car
 * (art. 28 alin. (14)), which replaces for its depreciation the 50% of a vehicle's other costs
 * (norme pct. 7 alin. (7)). An asset without a recorded basis depreciates in a straight line over
 * its card's fiscal life, except a means of transport (2133): whether the limit binds it is a fact
 * nobody stated, so it blocks. What the holder brought from their personal property deducts
 * nothing (`assetOrigins`), and neither do land and goodwill, which are not depreciable (art. 28
 * alin. (4)): their cost counts when they are sold (art. 68 alin. (4) lit. k)). An asset disposed
 * of in the year leaves its undepreciated value, deductible within the sale price (norme pct. 7
 * alin. (5) lit. o)): reported for an adjustment.
 * A year in which a source changes between a norm and the real system (`changes`) is depreciated
 * in parts, each dated in its own days, so the months on a norm deduct nothing (norme pct. 8 alin.
 * (12) and (13)); a change within a month counts from the first whole month after it.
 */
async function fiscalDepreciation(
  tx: Transaction,
  companyId: string,
  rules: RuleContext,
  income: number,
  changes: readonly LocalDate[],
) {
  const items: SourcePart[] = [];
  const issues: Issue[] = [];
  const year = {
    from: `${income}-01-01` as LocalDate,
    to: `${income}-12-31` as LocalDate,
  };
  const periods: { from: LocalDate; to: LocalDate; date: LocalDate }[] = [];
  let from = year.from;
  for (const change of [...new Set(changes)].sort()) {
    const whole = change.endsWith('-01')
      ? change
      : addDays(monthEnd(change.slice(0, 7) as Month), 1);
    if (whole > from) periods.push({ from, to: addDays(whole, -1), date: addDays(change, -1) });
    from = whole;
  }
  if (from <= year.to) periods.push({ from, to: year.to, date: year.to });
  const { loaded } = await loadState(tx, companyId, { assets: true });
  const lives = new Map(
    (
      await tx
        .select({ id: assets.id, months: assets.fiscalLifeMonths })
        .from(assets)
        .where(eq(assets.companyId, companyId))
    ).map((row) => [row.id, row.months]),
  );
  const cards = [...loaded.assets.values()].sort((a, b) => a.number.localeCompare(b.number));
  const inUse = cards.filter(
    (card) =>
      !nonDepreciable.test(card.account) &&
      card.commissionedOn <= year.to &&
      !(card.disposedOn && card.disposedOn < year.from),
  );
  const origins = await assetOrigins(tx, companyId, inUse, cards);
  for (const card of inUse) {
    const origin = origins.get(card.id)!;
    if (origin !== 'purchased') {
      issues.push(
        questionIssue(
          origin === 'personal' ? 'PIT_ASSET_PERSONAL' : 'PIT_ASSET_ORIGIN',
          origin === 'personal'
            ? `${cardName(card)}: potrivit răspunsului primit, bunul provine din patrimoniul personal al titularului, așa că amortizarea lui nu se deduce (Codul fiscal art. 68 alin. (7) lit. k1)).`
            : `${cardName(card)}: din registre nu reiese dacă bunul a fost cumpărat pentru activitate sau provine din patrimoniul personal al titularului, caz în care amortizarea nu se deduce (Codul fiscal art. 68 alin. (7) lit. k1)). Până la răspuns nu se deduce nimic.`,
          {
            kind: 'pit.origin',
            subject: { kind: 'asset', id: card.id },
            params: {
              number: maskCnpText(card.number, true),
              name: maskCnpText(card.name, true),
              value: lei(card.value),
            },
          },
          origin === 'personal' ? 'info' : 'block',
        ),
      );
      continue;
    }
    if (!card.fiscal && card.account.startsWith('2133')) {
      issues.push({
        ...block(
          'PIT_ASSET_FISCAL',
          `${cardName(card)}: înregistrați regimul fiscal al mijlocului de transport, cu precizarea dacă este autoturism din categoria M1: amortizarea unui autoturism se deduce într-o limită lunară (Codul fiscal art. 28 alin. (14), aplicabil potrivit art. 68 alin. (4) lit. d)).`,
        ),
        details: { assetId: card.id },
      });
      continue;
    }
    try {
      let capped = 0n;
      for (const [index, period] of periods.entries()) {
        const { deduction, issues: found } = cardDeduction(
          card,
          lives.get(card.id)!,
          rules,
          period,
        );
        // The basis is judged alike in every part of the year: said once.
        if (!deduction || index === 0) issues.push(...found);
        if (!deduction) break;
        capped += deduction.capped;
        const depreciated = deduction.depreciation + deduction.full;
        if (depreciated > 0n)
          items.push({
            nature: 'expense.depreciation',
            account: card.account,
            flow: -depreciated,
            date: period.date,
            label: `Amortizare fiscală ${cardName(card)}${deduction.capped > 0n ? ` (${leiText(deduction.capped)} lei nu se deduc, peste plafonul autoturismelor, art. 28 alin. (14))` : ''}`,
          });
        if (deduction.disposal > 0n)
          issues.push(
            info(
              'PIT_ASSET_DISPOSED',
              `${cardName(card)} a ieșit din patrimoniu la ${roDate(card.disposedOn!)}: valoarea rămasă neamortizată de ${leiText(deduction.disposal)} lei se deduce în limita prețului de vânzare (norme pct. 7 alin. (5) lit. o)); introduceți-o ca ajustare.`,
            ),
          );
      }
      // The text leads to the limit with „după caz”: applied, said, and asked of the expert
      // (docs/PFA_II_IF.md §5).
      if (capped > 0n)
        issues.push(
          info(
            'PIT_CAR_LIMIT',
            `${cardName(card)}: ${leiText(capped)} lei nu se deduc, peste plafonul autoturismelor (Codul fiscal art. 28 alin. (14)). La el trimit, „după caz”, art. 68 alin. (4) lit. d) și normele (pct. 7 alin. (5) lit. n) și alin. (7)); plafonul s-a aplicat din prudență, iar expertul contabil îl confirmă.`,
          ),
        );
    } catch (error) {
      if (!(error instanceof RuleGapError)) throw error;
      issues.push(
        block(
          'RULE_GAP',
          `Amortizarea fiscală a ${cardName(card)} din ${income} nu se poate stabili: ${error.message}`,
        ),
      );
    }
  }
  // An asset booked without a card would lose its depreciation in silence.
  const booked = await tx
    .select({
      account: lines.account,
      bani: sql<bigint>`sum(case ${lines.side} when 'D' then ${lines.bani} else -${lines.bani} end)`.mapWith(
        BigInt,
      ),
    })
    .from(lines)
    .innerJoin(entries, and(eq(entries.companyId, lines.companyId), eq(entries.id, lines.entryId)))
    .where(
      and(
        eq(lines.companyId, companyId),
        or(like(lines.account, '20%'), like(lines.account, '21%')),
        lte(entries.date, year.to),
      ),
    )
    .groupBy(lines.account)
    .orderBy(asc(lines.account));
  for (const row of booked) {
    if (nonDepreciable.test(row.account)) continue;
    const carded = cards
      .filter(
        (card) => card.account === row.account && !(card.disposedOn && card.disposedOn <= year.to),
      )
      .reduce((sum, card) => sum + card.value, 0n);
    if (row.bani > carded)
      issues.push(
        block(
          'PIT_ASSETS_UNCARDED',
          `Contul ${row.account} are imobilizări de ${leiText(row.bani)} lei la ${roDate(year.to)}, iar fișele mijloacelor fixe însumează ${leiText(carded)} lei: înregistrați fișele lipsă, ca amortizarea lor să se deducă (Codul fiscal art. 28, art. 68 alin. (4) lit. d)).`,
        ),
      );
  }
  issues.push(...(await soldNonDepreciable(tx, companyId, year)));
  return { items, issues };
}

/** Land and goodwill: not depreciable (art. 28 alin. (4) lit. a) and c)). The improvements of a
 * land (2112) are (alin. (3) lit. f)). */
const nonDepreciable = /^(211(1|\.|$)|207(1|\.|$))/;

/** What left the books of land and goodwill in a year: its purchase price is deductible then, by
 * an adjustment the person gives. */
async function soldNonDepreciable(
  tx: Transaction,
  companyId: string,
  year: { from: LocalDate; to: LocalDate },
): Promise<Issue[]> {
  const rows = await tx
    .select({ account: lines.account, bani: lines.bani })
    .from(lines)
    .innerJoin(entries, and(eq(entries.companyId, lines.companyId), eq(entries.id, lines.entryId)))
    .where(
      and(
        eq(lines.companyId, companyId),
        eq(lines.side, 'C'),
        or(like(lines.account, '207%'), like(lines.account, '211%')),
        gte(entries.date, year.from),
        lte(entries.date, year.to),
        entryStands('"acc_entries"'),
      ),
    );
  const sold = new Map<string, bigint>();
  for (const row of rows)
    if (nonDepreciable.test(row.account) && row.bani > 0n)
      sold.set(row.account, (sold.get(row.account) ?? 0n) + row.bani);
  return [...sold].sort().map(([account, bani]) => ({
    ...info(
      'PIT_LAND_SOLD',
      `Din contul ${account} (${account.startsWith('207') ? 'fond comercial' : 'terenuri'}) au ieșit ${leiText(bani)} lei în ${year.from.slice(0, 4)}: aceste active nu se amortizează, iar prețul lor de cumpărare se deduce la înstrăinare (Codul fiscal art. 68 alin. (4) lit. k)). Introduceți-l ca ajustare.`,
    ),
    details: { account, amount: lei(bani), adjustment: 'undepreciated_sold' },
  }));
}

/**
 * Where each fixed asset came from, which decides whether its depreciation is deductible (art. 68
 * alin. (7) lit. k1)): what a person said (`pit.origin`), and only that makes it personal; else a
 * purchase by its card's invoice or receipt, or by the entries that booked it. Unknown, so asked,
 * for one booked against the holder's account (4551) or the capital (10x) without a supplier's
 * document: the holder may have bought it for the business with their own money, or brought it from
 * home. Unknown too for an asset of the opening balance, of entries that disagree or without any,
 * and while the account has an unknown entry that no card of its own value explains (two laptops
 * in one entry): any of the account's cards may then be the one it booked.
 */
async function assetOrigins(
  tx: Transaction,
  companyId: string,
  cards: readonly AssetState[],
  all: readonly AssetState[],
) {
  const origins = new Map<string, 'purchased' | 'personal' | 'unknown'>();
  if (!cards.length) return origins;
  const stated = (await pitAnswers(tx, companyId)).origins;
  const withDocument = new Set(
    (
      await tx
        .select({ id: assets.id })
        .from(assets)
        .innerJoin(
          documents,
          and(eq(documents.companyId, assets.companyId), eq(documents.id, assets.documentId)),
        )
        .where(
          and(
            eq(assets.companyId, companyId),
            or(like(documents.kind, 'invoice.%'), like(documents.kind, 'receipt%')),
          ),
        )
    ).map((row) => row.id),
  );
  const booked = new Map<string, { bani: bigint; origin: 'purchased' | 'unknown' }[]>();
  const accounts = [...new Set(cards.map((card) => card.account))];
  const rows = await tx
    .selectDistinct({ id: lines.entryId, subject: proposals.subjectKey })
    .from(lines)
    .innerJoin(entries, and(eq(entries.companyId, lines.companyId), eq(entries.id, lines.entryId)))
    .innerJoin(
      proposals,
      and(eq(proposals.companyId, entries.companyId), eq(proposals.id, entries.proposalId)),
    )
    .where(
      and(
        eq(lines.companyId, companyId),
        inArray(lines.account, accounts),
        eq(lines.side, 'D'),
        entryStands('"acc_entries"'),
      ),
    );
  const documented = new Set(
    rows.filter((row) => row.subject.startsWith('document:')).map((row) => row.id),
  );
  for (const entry of await ledgerEntries(
    tx,
    companyId,
    rows.map((row) => row.id),
  )) {
    const own = entry.lines.some(
      (line) => line.side === 'C' && line.bani > 0n && /^(4551|10)/.test(line.account),
    );
    const origin =
      entry.journalCode !== 'DESCHIDERE' && (documented.has(entry.id) || !own)
        ? 'purchased'
        : 'unknown';
    for (const line of entry.lines)
      if (line.side === 'D' && line.bani > 0n && accounts.includes(line.account))
        booked.set(line.account, [
          ...(booked.get(line.account) ?? []),
          { bani: line.bani, origin },
        ]);
  }
  /** The accounts with an unknown entry left over once each card takes one of its own value. */
  const unexplained = new Set(
    [...booked].flatMap(([account, items]) => {
      const values = all.filter((card) => card.account === account).map((card) => card.value);
      const count = (list: readonly bigint[], bani: bigint) =>
        list.filter((value) => value === bani).length;
      const entered = items.map((item) => item.bani);
      return items.some(
        (item) => item.origin === 'unknown' && count(entered, item.bani) > count(values, item.bani),
      )
        ? [account]
        : [];
    }),
  );
  for (const card of cards) {
    const said = stated.get(card.id);
    const entered = booked.get(card.account) ?? [];
    const same = entered.filter((item) => item.bani === card.value);
    const found = new Set((same.length ? same : entered).map((item) => item.origin));
    origins.set(
      card.id,
      said ??
        (withDocument.has(card.id) ||
        (found.size === 1 && found.has('purchased') && !unexplained.has(card.account))
          ? 'purchased'
          : 'unknown'),
    );
  }
  return origins;
}

/** The straight line reads none of art. 28's limits, so a year without them in the rule register
 * still depreciates. */
const straightLine: DepreciationRules = {
  degressive: [],
  degressiveMinYears: 0,
  acceleratedFirstYear: '0',
  m1MonthlyCap: '0',
  softwareMonths: 0,
};

/** What an asset deducts in a year by its recorded basis, or in a straight line over its card's
 * fiscal life, with what a person confirms of it; no deduction for a basis its method does not
 * admit. */
function cardDeduction(
  card: AssetState,
  fiscalLifeMonths: number,
  rules: RuleContext,
  year: { from: LocalDate; to: LocalDate },
): { deduction: AssetDeduction | null; issues: Issue[] } {
  if (!card.fiscal) {
    const linear: FiscalBasis = {
      version: 0,
      method: 'linear',
      value: card.value,
      lifeMonths: fiscalLifeMonths,
      firstYearPercent: null,
      m1: false,
      newAsset: false,
      evidenceId: '',
    };
    return { deduction: assetDeduction(card, linear, year, straightLine, '0'), issues: [] };
  }
  if (!isFiscalBasis(card.fiscal))
    return {
      deduction: null,
      issues: [
        block(
          'PIT_ASSET_FISCAL',
          `${cardName(card)}: metoda de amortizare fiscală înregistrată (${card.fiscal.method}) nu este cunoscută.`,
        ),
      ],
    };
  const basis = card.fiscal;
  const superAccelerated = () =>
    rules.param<SuperAccelerated>(
      'ro.profit.superaccelerated',
      'asset_commissioning_date',
      card.commissionedOn,
    );
  const depreciation = depreciationRulesOf(rules, `${year.from.slice(0, 4)}-01-01` as LocalDate);
  const issues = basisIssues(
    { ...card, number: maskCnpText(card.number, true) },
    basis,
    depreciation,
    {
      superAccelerated,
      threshold: () =>
        rules.param<string>(
          'ro.profit.asset_threshold',
          'asset_commissioning_date',
          card.commissionedOn,
        ),
    },
  );
  if (issues.some((issue) => issue.severity === 'block')) return { deduction: null, issues };
  const accelerated = basis.method === 'superaccelerated' ? superAccelerated() : null;
  const cap =
    accelerated?.kind === 'allowed' ? accelerated.firstYear : depreciation.acceleratedFirstYear;
  return { deduction: assetDeduction(card, basis, year, depreciation, cap), issues };
}

/**
 * Card takings in transit (5125) over the start or the end of a year. Within a year, the day a
 * card is accepted and the day the acquirer pays give the same income. Over its end the register
 * keeps the bank's day, as it does within the year: norme pct. 26 alin. (12) to art. 282 gives the
 * statement's date as a card payment's receipt, for VAT on collection, and is used by analogy
 * (Codul fiscal art. 68 alin. (2) lit. a) says only „sumele încasate”). The other reading is the
 * day of the Z report (OMFP nr. 170/2015 cap. III pct. 19). The note names both; the expert
 * confirms (docs/PFA_II_IF.md §5, question 20).
 */
async function cardsInTransit(tx: Transaction, companyId: string, income: number) {
  const issues: Issue[] = [];
  for (const date of [`${income - 1}-12-31`, `${income}-12-31`]) {
    const [row] = await tx
      .select({
        bani: sql<bigint>`coalesce(sum(case ${lines.side} when 'D' then ${lines.bani} else -${lines.bani} end), 0)`.mapWith(
          BigInt,
        ),
      })
      .from(lines)
      .innerJoin(
        entries,
        and(eq(entries.companyId, lines.companyId), eq(entries.id, lines.entryId)),
      )
      .where(
        and(eq(lines.companyId, companyId), like(lines.account, '5125%'), lte(entries.date, date)),
      );
    if (row && row.bani !== 0n)
      issues.push(
        info(
          'PIT_CARDS_YEAR_END',
          `Încasări cu cardul de ${leiText(row.bani)} lei erau în curs de decontare la ${roDate(date)} (contul 5125). Registrul le trece ca venit în ziua în care apar în extrasul de cont, deci în anul următor: așa stabilesc data încasării normele la art. 282 pct. 26 alin. (12) din Codul fiscal, o regulă de TVA aplicată aici prin analogie. După cealaltă interpretare, sunt venit în ziua raportului Z (OMFP nr. 170/2015 cap. III pct. 19). Expertul contabil confirmă interpretarea.`,
        ),
      );
  }
  return issues;
}

/**
 * What the books hold for a year besides receipts and payments: expense reports against an
 * advance (542) paid earlier in cash, deductible at the report; invoices the holder settled from
 * their own money (4551), and what they paid or collected for the business without an invoice,
 * deductible or taxable that day (Codul fiscal art. 68 alin. (2), (4) lit. b)); and
 * invoices settled without money (a compensation, a write-off), which the cash basis would miss.
 */
async function nonCashEntries(
  tx: Transaction,
  companyId: string,
  income: number,
  catalogue: NatureCatalogue,
) {
  const touched = await tx
    .selectDistinct({ entryId: lines.entryId, itemId: openItems.id })
    .from(lines)
    .innerJoin(entries, and(eq(entries.companyId, lines.companyId), eq(entries.id, lines.entryId)))
    .innerJoin(
      openItems,
      and(eq(openItems.companyId, lines.companyId), eq(openItems.id, lines.openItemId)),
    )
    .where(
      and(
        eq(lines.companyId, companyId),
        isNotNull(lines.openItemId),
        gte(entries.date, `${income}-01-01`),
        lte(entries.date, `${income}-12-31`),
      ),
    );
  const candidates = [...new Set(touched.map((row) => row.entryId))];
  const items: SourcePart[] = [];
  const issues: Issue[] = [];
  const read: LedgerEntry[] = [];
  const openItemsById = (
    await itemsOf(tx, companyId, [...new Set(touched.map((row) => row.itemId))])
  ).items;
  const itemEntries = await entriesOfItems(tx, companyId, openItemsById);
  const account = (line: LedgerLine) =>
    (line.openItem ? openItemsById.get(line.openItem)?.controlAccount : undefined) ?? line.account;
  for (const entry of await ledgerEntries(tx, companyId, candidates)) {
    if (entry.lines.some((line) => isTreasury(line.account))) continue;
    if ((chargeJournals as readonly string[]).includes(entry.journalCode)) continue;
    if (entry.journalCode === 'DESCHIDERE') continue;
    const onItems = entry.lines.filter((line) => line.openItem);
    const advance = onItems.some((line) => account(line).startsWith('542'));
    const document = onItems.some((line) => openItemsById.get(line.openItem!)?.documentId);
    // What the holder paid from their own money (or a customer paid to them), with an invoice or
    // without one, or an invoice paid from an advance: it is paid that day, though no account of
    // the business moved, and the holder's part is money put in or taken out.
    const holder = entry.lines.some((line) => account(line).startsWith('4551'));
    if (holder || (document && advance)) {
      read.push(entry, ...onItems.flatMap((line) => itemEntries.get(line.openItem!) ?? []));
      for (const part of explain(
        entry.lines,
        { items: openItemsById, itemEntries, catalogue },
        entry.date,
      )) {
        if (!natureOf(part.nature) && !part.account.startsWith('10'))
          issues.push(
            block(
              'PIT_NONCASH_SETTLEMENT',
              `O notă contabilă din ${roDate(entry.date)} trece ${leiText(part.flow < 0n ? -part.flow : part.flow)} lei prin contul titularului (4551) și contul ${part.account}, din care nu reiese dacă suma este venit sau cheltuială: refaceți nota pe contul de venituri sau de cheltuieli potrivit.`,
            ),
          );
        else if (!part.account.startsWith('542'))
          items.push({
            nature: part.nature,
            account: part.account,
            flow: part.flow,
            date: entry.date,
            label: `${holder ? 'Decontat de titular' : 'Decontat din avans'}, ${roDate(entry.date)}`,
            ...(part.vehicle ? { vehicle: part.vehicle } : {}),
            ...(part.chargedOn ? { chargedOn: part.chargedOn } : {}),
          });
      }
    } else if (advance) {
      read.push(entry);
      for (const line of entry.lines.filter((item) => !item.openItem)) {
        const flow = line.side === 'C' ? line.bani : -line.bani;
        items.push({
          nature: classifyMarked(catalogue, line.account, flow, line.mark),
          account: line.account,
          flow,
          date: entry.date,
          label: `Decont de cheltuieli, ${roDate(entry.date)}`,
          ...(line.mark?.vehicle ? { vehicle: line.mark.vehicle } : {}),
        });
      }
    } else if (document)
      issues.push(
        block(
          'PIT_NONCASH_SETTLEMENT',
          `O notă contabilă din ${roDate(entry.date)} stinge o factură fără încasare sau plată (compensare, anulare): venitul sau cheltuiala corespunzătoare nu apar în Registrul-jurnal; introduceți-le ca ajustări.`,
        ),
      );
  }
  return { items, issues, read, openItems: openItemsById };
}

const view = (lines: { nature: NatureCode; label: string; bani: bigint }[]) =>
  lines.map((line) => ({ nature: line.nature, label: line.label, amount: lei(line.bani) }));

/** A source in a year: its versions, the one at the year's end, and its methods over the year. */
type ActiveSource = {
  versions: IncomeSourceRow[];
  current: IncomeSourceRow;
  segments: Segment[];
};

/** The sources active at some point of a year. */
function activeIn(all: Map<string, IncomeSourceRow[]>, income: number): ActiveSource[] {
  const start = `${income}-01-01`;
  const end = `${income}-12-31`;
  return (
    [...all.values()]
      .map((versions) => ({ versions, current: versionAt(versions, end) ?? versions[0]! }))
      .filter(
        ({ current }) => current.startedOn <= end && (!current.endedOn || current.endedOn >= start),
      )
      .map((item) => ({ ...item, segments: segmentsOf(item.versions, income) }))
      // In a stable order, for the register and the D212's subsections: by start, then name.
      .sort(
        (a, b) =>
          a.current.startedOn.localeCompare(b.current.startedOn) ||
          a.current.name.localeCompare(b.current.name, 'ro') ||
          a.current.sourceId.localeCompare(b.current.sourceId),
      )
  );
}

const hasReal = (source: ActiveSource) =>
  source.segments.some((segment) => segment.method === 'sistem_real');
const normSegment = (source: ActiveSource) =>
  source.segments.find((segment) => segment.method === 'norma');

type Attributed = {
  result: RealSource;
  parts: SourcePart[];
  normGross: bigint;
  shared: { account: string; bani: bigint }[];
};

/**
 * A year's registers, per source: the Registrul-jurnal's natures with their dates, fiscal
 * depreciation and expense reports, and the non-cash items given (`extra`), split among the
 * sources (`attributeSources`); each source in the real system then gets its net income (art. 68).
 */
async function yearRegisters(
  tx: Transaction,
  companyId: string,
  rules: RuleContext,
  income: number,
  params: YearParams,
  sources: readonly ActiveSource[],
  extra: SourcePart[],
  eurRate: string | null,
  attribution: Attribution | null,
) {
  const { rows, ledger } = await cashJournalOf(tx, companyId, income, params.catalogue);
  const real = sources.some(hasReal);
  const depreciation = real
    ? await fiscalDepreciation(
        tx,
        companyId,
        rules,
        income,
        sources.flatMap((source) => source.segments.slice(1).map((segment) => segment.from)),
      )
    : { items: [], issues: [] };
  const reports = await nonCashEntries(tx, companyId, income, params.catalogue);
  const transit = real ? await cardsInTransit(tx, companyId, income) : [];
  const parts: SourcePart[] = [
    ...rows.flatMap((row) =>
      row.parts.map((part) => ({
        nature: part.nature,
        account: part.account,
        flow: part.flow,
        date: row.date,
        ...(part.vehicle ? { vehicle: part.vehicle } : {}),
        ...(part.chargedOn ? { chargedOn: part.chargedOn } : {}),
      })),
    ),
    ...depreciation.items,
    ...reports.items,
    ...extra,
  ];
  let rule: SourcesRule | null = null;
  if (sources.length > 1 && attribution?.shared.length)
    try {
      rule = rules.param<SourcesRule>(
        'ro.pit.sources',
        'fiscal_year_start',
        `${income}-01-01` as LocalDate,
      );
    } catch (error) {
      if (!(error instanceof RuleGapError)) throw error;
      requireCondition(false, 'RULE_GAP', error.message, 422, { ...error.gap });
    }
  const attributed = attributeSources({
    parts,
    sources: sources.map((source) => ({
      sourceId: source.current.sourceId,
      name: source.current.name,
      segments: source.segments,
    })),
    attribution,
    rule,
  });
  // Expenses change nothing on a norm, so their doubts are asked for the real system only.
  const doubts = real
    ? await yearDoubts(
        tx,
        companyId,
        rules,
        [...ledger.entries, ...[...ledger.itemEntries.values()].flat(), ...reports.read],
        new Map([...ledger.items, ...reports.openItems]),
        params.catalogue,
      )
    : [];
  const issues: Issue[] = [
    ...depreciation.issues,
    ...reports.issues,
    ...transit,
    ...attributed.issues.map((issue) => askingYear(issue, income)),
    ...doubts.map((doubt) => doubt.issue),
    ...(real
      ? carsPerPerson(
          limitedVehicles(parts),
          (await pitAnswers(tx, companyId)).cars,
          await personsOf(tx, companyId, income),
          income,
        )
      : []),
  ];
  const registers = new Map<string, Attributed>();
  let usesRate = false;
  for (const own of attributed.sources) {
    const source = sources.find((item) => item.current.sourceId === own.sourceId)!;
    if (!hasReal(source)) continue;
    const incomeAt = (rate: string | null) =>
      realSourceIncome(
        { parts: own.parts, nonCash: [] },
        { limits: params.limits, rounding: params.rounding, eurRate: rate, persons: 1 },
      );
    const result = incomeAt(eurRate);
    usesRate ||= incomeAt(null).issues.some((issue) => issue.code === 'PIT_EUR_RATE');
    for (const issue of result.issues)
      if (!issues.some((item) => item.code === issue.code && item.message === issue.message))
        issues.push(askingYear(issue, income));
    registers.set(own.sourceId, {
      result,
      parts: own.parts,
      normGross: own.normGross,
      shared: own.shared,
    });
  }
  const normGross = new Map(attributed.sources.map((own) => [own.sourceId, own.normGross]));
  // `usesRate`: whether an amount depends on the euro rate, given or not.
  return { registers, normGross, excluded: attributed.excluded, issues, rows, usesRate };
}

/** What only a person can state about a year, asked with the fact it becomes. */
type Named = Pick<IncomeSourceRow, 'sourceId' | 'name'>;
const normMissing = ({ sourceId, name }: Named, income: number) =>
  asking(
    block(
      'PIT_NORM_MISSING',
      `${name}: indicați norma de venit pe ${income} publicată de DGRFP pentru activitate și loc, cu documentul ei.`,
    ),
    'pit.norm',
    sourceSubject(income, sourceId),
    name,
  );
const previousGrossMissing = ({ sourceId, name }: Named, previous: number, rule: NormaRule) =>
  asking(
    block(
      'PIT_NORMA_PREVIOUS_GROSS',
      `${name}: registrele nu cuprind anul ${previous}, sau nu îl împart pe surse; indicați venitul brut al sursei din ${previous}, pentru pragul de ${roAmount(rule.realAboveEur)} euro (art. 69 alin. (9)).`,
    ),
    'pit.gross',
    sourceSubject(previous, sourceId),
    name,
  );
const previousRateMissing = ({ name }: Named, previous: number, rule: NormaRule) =>
  asking(
    block(
      'PIT_EUR_RATE',
      `${name}: pragul de ${roAmount(rule.realAboveEur)} euro pentru venitul brut din ${previous} (art. 69 alin. (9)) se verifică la cursul mediu BNR al anului ${previous}: indicați-l.`,
    ),
    'pit.eurRate',
    yearSubject(previous),
  );
const unattributed = (income: number) =>
  asking(
    block(
      'PIT_SOURCE_UNATTRIBUTED',
      `Mai multe surse de venit în ${income}: indicați, cu documentul ei, sursa fiecărui cont de venituri și cheltuieli, ca registrul să se țină pe fiecare sursă (OMFP nr. 3.254/2017 art. 3–5).`,
    ),
    'pit.attribution',
    yearSubject(income),
  );

/** An issue of a year, or of one member's part of it: their losses are personal data. `member` is
 * their place in the agreement, which tells their items apart without naming them. */
export type OpenIssue = Issue & { member?: number };

/** Why a norm is not the one of a year: the DGRFP publishes a year's norms before it starts (art.
 * 69 alin. (2) lit. b)); one published late is still of that year, one set after it is another's. */
export const lateNormText = (income: number, setOn: string) =>
  `Norma pentru ${income} nu poate fi stabilită la ${roDate(setOn)}, după ${roDate(`${income}-12-31`)}: direcția regională a finanțelor publice o publică înainte de începutul anului (art. 69 alin. (2) lit. b)). Verificați data deciziei.`;

/** What keeps a register blocked after its facts were stated or its returns filed. */
const factCodes = new Set([
  'PIT_NORM_SET_DATE',
  'PIT_NORM_WAGE',
  'PIT_NORM_FLOOR',
  'PIT_NORMA_REAL_REQUIRED',
  'PIT_IP_STATUS',
  'PIT_LOSS_CONTRADICTED',
  'PIT_PRIOR_YEAR',
  'PIT_FILED_DIFFERS',
]);

/** Those issues of a year, from its register as `pfa.fiscalRegister` computes it with the stated
 * facts, and for a family enterprise from each member's part of it. */
async function blockedByFacts(
  tx: Transaction,
  companyId: string,
  rules: RuleContext,
  income: number,
): Promise<OpenIssue[]> {
  const input = fiscalRegisterInput.parse({ year: income });
  const found: OpenIssue[] = [];
  try {
    const register = await fiscalRegister(tx, companyId, input, rules);
    found.push(...register.issues);
    // Whatever their situation: it changes their contributions, not their losses.
    for (const [index, { partyId }] of (register.enterprise?.members ?? []).entries())
      found.push(
        ...(
          await memberYear(tx, companyId, input, rules, partyId, {
            casStatus: 'liable',
            casOption: false,
            cassException: 'none',
          })
        ).issues.map((issue) => ({ ...issue, member: index + 1 })),
      );
  } catch (error) {
    // The register's own refusal is said where it is asked for.
    if (!(error instanceof DomainError)) throw error;
  }
  const seen = new Set<string>();
  return found.filter((issue) => {
    const key = `${issue.code}|${issue.message}`;
    if (issue.severity !== 'block' || !factCodes.has(issue.code) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** What a year's register waits on: the issues a person or an agent settles in the books
 * (`waiting`), and the facts only a person can state (its norms, the attribution of the accounts;
 * once the year `ended`, BNR's average rate where a limit needs it). */
export async function openRegisterIssues(
  tx: Transaction,
  companyId: string,
  rules: RuleContext,
  income: number,
  ended: boolean,
): Promise<OpenIssue[]> {
  const { loaded } = await loadState(tx, companyId, { profile: true });
  const end = `${income}-12-31` as LocalDate;
  if (
    !individualForms.includes(entityFormOf(loaded.profile, end)) ||
    booksSystemOf(loaded.profile, end) !== 'single'
  )
    return [];
  const active = activeIn(await sourceVersions(tx, companyId), income);
  if (!active.length) return [];
  const params = yearParams(rules, income);
  const stated = await statedFacts(tx, companyId);
  const facts: OpenIssue[] = [];
  // A year before the books has no return here: nothing is asked for it, only what the next reads.
  const booksFrom = (await firstBooksYear(tx, companyId)) ?? income;
  const kept = income >= booksFrom;
  const several = active.length > 1 && entityFormOf(loaded.profile, end) !== 'if';
  for (const source of kept ? active : []) {
    const norm = normSegment(source);
    if (!norm || 'gap' in params.norma) continue;
    const { sourceId, startedOn } = source.current;
    if (!stated.norm(income, sourceId)) facts.push(normMissing(source.current, income));
    if (startedOn >= `${income}-01-01` || norm.from !== `${income}-01-01`) continue;
    if (booksFrom > income - 1 && !stated.gross(income - 1, sourceId))
      facts.push(previousGrossMissing(source.current, income - 1, params.norma));
    if (!stated.eurRate(income - 1))
      facts.push(previousRateMissing(source.current, income - 1, params.norma));
  }
  // Several sources and no word on whose each account is; with a real one, the register below names
  // the accounts instead, once there are any.
  if (kept && several && !stated.attribution(income) && !active.some(hasReal))
    facts.push(unattributed(income));
  if (kept) facts.push(...(await blockedByFacts(tx, companyId, rules, income)));
  if (!active.some(hasReal)) return facts;
  // Which version of a return was filed, of any year up to this one whose loss may be carried: the
  // holder's, or each member's of a family enterprise.
  const unclear: Issue[] = [];
  const members = (await agreements(tx, companyId)).flatMap((agreement) => agreement.members);
  for (const partyId of new Set([null, ...members.map((member) => member.partyId)]))
    for (const [year, filed] of await filedReturns(tx, companyId, partyId))
      if (year <= income && filed.unclear) unclear.push(filed.unclear);
  const year = await yearRegisters(
    tx,
    companyId,
    rules,
    income,
    params,
    active,
    adjustmentParts(stated.adjustments(income) ?? []),
    stated.eurRate(income)?.rate ?? null,
    stated.attribution(income) ?? null,
  );
  return [
    ...unclear,
    ...facts,
    ...year.issues.filter(
      (issue) =>
        waiting.has(issue.code) ||
        (kept && several && issue.code === 'PIT_SOURCE_UNATTRIBUTED') ||
        (ended && issue.code === 'PIT_EUR_RATE'),
    ),
  ];
}

/** A member's part of each year's result, by their quota in the agreement in force that year. A year
 * without one agreement gives none, and `issues` says why. */
const memberShare = (
  all: Awaited<ReturnType<typeof agreements>>,
  partyId: string,
  issues: Issue[],
): Share => ({
  partyId,
  of(item) {
    const inYear = agreementsIn(all, `${item.year}-01-01`, `${item.year}-12-31`);
    const holder = inYear[0]?.members.findIndex((row) => row.partyId === partyId) ?? -1;
    if (inYear.length !== 1) {
      issues.push(
        block(
          'PIT_PRIOR_YEAR',
          `${inYear.length ? `Acordul întreprinderii familiale s-a schimbat în ${item.year}` : `Membrii întreprinderii familiale din ${item.year} nu sunt înregistrați`}: partea membrului din pierderea sau venitul net al acelui an nu se poate stabili.`,
        ),
      );
      return null;
    }
    if (holder < 0) return null;
    const quotas = inYear[0]!.members.map((row) => row.quotaBp);
    return {
      net: distributeByQuota(item.net, quotas)[holder]!,
      loss: distributeByQuota(item.loss, quotas)[holder]!,
    };
  },
});

/** The people whose cars count in a year: an IF's members, or the holder of a PFA or II. */
async function personsOf(tx: Transaction, companyId: string, income: number) {
  const inYear = agreementsIn(
    await agreements(tx, companyId),
    `${income}-01-01`,
    `${income}-12-31`,
  );
  return Math.max(1, ...inYear.map((agreement) => agreement.members.length));
}

/** The vehicles a year deducts at the limited share, each with the days of its costs: a cost paid
 * late is of its invoice's day. */
function limitedVehicles(parts: readonly SourcePart[]): LimitedVehicle[] {
  const costs = new Map<string, Set<LocalDate>>();
  for (const part of parts) {
    if (part.nature !== 'expense.vehicle' || !part.vehicle || !part.date) continue;
    const { plate } = part.vehicle;
    const days = costs.get(plate) ?? new Set();
    for (const day of part.chargedOn ?? [part.date]) days.add(day < part.date ? day : part.date);
    costs.set(plate, days);
  }
  return [...costs]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([plate, days]) => ({ plate, costs: [...days].sort() }));
}

/** The register's rows (OMFP nr. 3.254/2017 anexa nr. 1): the elements of the computation. */
function registerRows(result: RealSource) {
  const rows: { nr: string; element: string; value: string }[] = [];
  rows.push({ nr: '1', element: 'Venit brut', value: lei(result.totals.gross) });
  result.income.forEach((line, index) =>
    rows.push({ nr: `1.${index + 1}`, element: line.label, value: lei(line.bani) }),
  );
  rows.push({ nr: '2', element: 'Cheltuieli deductibile', value: lei(result.totals.deductible) });
  result.expenses.forEach((line, index) =>
    rows.push({
      nr: `2.${index + 1}`,
      element:
        line.limit && line.deductible !== line.bani
          ? `${line.label} (efectuate ${leiText(line.bani)} lei, deductibile în limita legii)`
          : line.label,
      value: lei(line.deductible),
    }),
  );
  rows.push(
    result.totals.loss > 0n
      ? { nr: '3', element: 'Pierdere netă anuală', value: lei(result.totals.loss) }
      : { nr: '3', element: 'Venit net anual', value: lei(result.totals.net) },
  );
  return rows;
}

/** The losses a source's owner declared from before these books, as vintages. */
const openingVintages = (input: FiscalRegisterInput, sourceId: string): LossVintage[] =>
  input.openingLosses
    .filter((item) => item.sourceId === sourceId && item.year < input.year)
    .map((item) => ({ year: item.year, bani: parseMoney(item.amount, LEDGER_CURRENCY) }));

/** The facts about expenses and assets a year's register waits on: nobody stated them yet. */
const waiting = new Set([
  'PIT_ASSET_FISCAL',
  'PIT_VEHICLE_USE',
  'PIT_VEHICLE_UNNAMED',
  'PIT_VEHICLE_PERSON',
  'PIT_VEHICLES_PER_PERSON',
  'PIT_OWNER_PAYMENT',
  'PIT_ASSET_EXPENSE',
  'PIT_ASSET_EXPENSED',
  'PIT_ASSETS_UNCARDED',
  'PIT_ASSET_ORIGIN',
]);

/** A person's part of a year's result: all of it for a PFA or an II, a member's share by quota for
 * an IF (null when they had none that year). */
type Share = {
  /** The member, whose own returns are the ones filed; null for a holder. */
  partyId: string | null;
  of(item: YearResult): Sums | null;
};
const holderShare: Share = { partyId: null, of: (item) => item };

/** The rules a year's losses are offset under, as a return's summary keeps them. */
export type LossTerms = Pick<YearParams, 'loss' | 'rounding'>;
export const lossTerms = (rules: RuleContext, income: number): LossTerms => {
  const { loss, rounding } = yearParams(rules, income);
  return { loss, rounding };
};

/** The losses after a year's net income or its own loss (art. 118 alin. (4)–(5)): the oldest is
 * offset first, and what no later year may recover is left out. */
const lossesAfter = (
  year: number,
  params: LossTerms,
  vintages: readonly LossVintage[],
  sums: Sums,
): LossVintage[] => [
  ...offsetLosses(year, sums.net, vintages, params.loss, params.rounding).remaining,
  ...(sums.loss > 0n ? [{ year, bani: sums.loss }] : []),
];

/** Why a year's rules cannot be read, without the register's keys. */
const missingRules = (income: number, error: DomainError) =>
  error.code === 'RULE_GAP'
    ? `Regulile fiscale pentru ${income} nu sunt în aplicație.`
    : error.message;

/** Losses by their year, as a message names them: also how two carries are compared. */
const lossesText = (items: readonly LossVintage[]) =>
  items.some((item) => item.bani > 0n)
    ? items
        .filter((item) => item.bani > 0n)
        .sort((a, b) => a.year - b.year)
        .map((item) => `${leiText(item.bani)} lei din ${item.year}`)
        .join(', ')
    : 'nicio pierdere';
const lossesView = (items: readonly LossVintage[]) =>
  items.map((item) => ({ year: item.year, amount: lei(item.bani) }));

/** The losses no later year recovers: those whose years ran out (art. 118 alin. (5) lit. c)), and
 * those left when their source closed, since only the same source's income recovers them (alin.
 * (4)). */
function endedLosses(
  source: IncomeSourceRow,
  income: number,
  { remaining, expired }: { remaining: readonly LossVintage[]; expired: readonly LossVintage[] },
): Issue[] {
  const closed = source.endedOn && source.endedOn <= `${income}-12-31` ? source.endedOn : null;
  return [
    ...(expired.length
      ? [
          info(
            'PIT_LOSS_EXPIRED',
            `${source.name}: ${lossesText(expired)} nu se mai recuperează după ${income}, pentru că s-au împlinit anii în care pierderea se putea reporta (art. 118 alin. (5) lit. c)).`,
          ),
        ]
      : []),
    ...(closed && remaining.length
      ? [
          info(
            'PIT_LOSS_SOURCE_CLOSED',
            `${source.name} s-a închis la ${roDate(closed)}: ${lossesText(remaining)} nu se mai recuperează, pentru că pierderea se compensează numai cu venitul net din aceeași sursă (art. 118 alin. (4)).`,
          ),
        ]
      : []),
  ];
}

/** A filed year whose carried losses are not the ones the years before it give now. */
interface CarryConflict {
  year: number;
  filed: readonly LossVintage[];
  computed: readonly LossVintage[];
}

/** The losses a real-system source carries into a year (art. 118 alin. (4)–(5)): those declared
 * (`openingLosses`; the years up to the latest one are taken as declared), then each earlier year
 * in these books, the person's part of it, offset in turn. A year that could not be computed is
 * said: any issue that keeps its own register from being final.
 *
 * After a year whose D212 was filed, the losses are the ones that return carries, by year; the
 * years before it no longer matter. It is computed all the same, with the adjustments, the
 * attribution and the rate the return was prepared with: when the books or the losses before it
 * give another carry now, the person says which one holds. A return prepared before its summary
 * kept its carry gives the year's net income or loss only. A year not filed is computed with what
 * was stated about it; without its own attribution or rate, this year's apply to it too. */
async function earlierLosses(
  tx: Transaction,
  companyId: string,
  rules: RuleContext,
  source: IncomeSourceRow,
  income: number,
  eurRate: string | null,
  attribution: Attribution | null,
  declared: readonly LossVintage[],
  person: Share,
  stated: Stated,
) {
  const from = Math.max(
    (await firstBooksYear(tx, companyId)) ?? income,
    Number(source.startedOn.slice(0, 4)),
    ...declared.map((item) => item.year + 1),
  );
  const all = await sourceVersions(tx, companyId);
  const filed = await filedReturns(tx, companyId, person.partyId);
  let vintages = declared.filter((item) => item.bani > 0n);
  let issues: Issue[] = [];
  /** The years without a figure since the last return filed: what follows them is incomplete. */
  let missing: Issue[] = [];
  /** That an earlier year gives no figure, which the losses a person states for it settle. */
  const lost = (earlier: number, message: string) => {
    const issue = asking(
      block('PIT_PRIOR_YEAR', message),
      'pit.losses',
      sourceSubject(earlier, source.sourceId, person.partyId),
      source.name,
    );
    missing.push(issue);
    issues.push(issue);
  };
  /** Goes on from what a filed return carries: nothing before it is missing any more. */
  const continueFrom = (carry: readonly LossVintage[]) => {
    vintages = carry.filter((item) => item.bani > 0n);
    issues = issues.filter((issue) => !missing.includes(issue));
    missing = [];
  };
  const notFinal = (earlier: number, kept: Sums, why: string) =>
    info(
      'PIT_PRIOR_YEAR_FILED',
      `Registrul din ${earlier} nu este definitiv, așa că pentru ${source.name} se reportează ce cuprinde declarația unică depusă pentru acel an: ${sumsText(kept)}. Registrul așteaptă: ${why}`,
    );
  const differs = (
    earlier: number,
    message: string,
    sums: { filed: Sums; computed: Sums },
    carried?: CarryConflict,
  ) =>
    asking(
      {
        ...block('PIT_FILED_DIFFERS', message),
        details: {
          ...filedDetails(earlier, sums.filed, sums.computed),
          ...(carried
            ? {
                carried: {
                  filed: lossesView(carried.filed),
                  computed: lossesView(carried.computed),
                },
              }
            : {}),
        },
      },
      'pit.losses',
      sourceSubject(earlier, source.sourceId, person.partyId),
      source.name,
    );
  for (let earlier = from; earlier < income; earlier++) {
    const returned = filed.get(earlier);
    const carry = returned?.carried.get(source.sourceId);
    let params: YearParams;
    try {
      params = yearParams(rules, earlier);
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      const then = returned && filedSums(returned, source.sourceId, person.partyId);
      if (carry && then) {
        if (returned.unclear) issues.push(returned.unclear);
        issues.push(notFinal(earlier, then, missingRules(earlier, error)));
        continueFrom(carry);
      } else
        lost(
          earlier,
          `Pierderea sau venitul net din ${earlier} nu se pot stabili, așa că pierderile reportate din acel an lipsesc din calcul. ${missingRules(earlier, error)} Dacă pierderea a fost declarată, indicați-o așa cum apare în declarație.`,
        );
      continue;
    }
    const active = activeIn(all, earlier);
    const own = active.find((item) => item.current.sourceId === source.sourceId);
    if (!own || !hasReal(own)) continue;
    if (returned?.unclear) issues.push(returned.unclear);
    const statedRate = stated.peekEurRate(earlier)?.rate;
    const year = await yearRegisters(
      tx,
      companyId,
      rules,
      earlier,
      params,
      active,
      adjustmentParts(returned?.adjustments ?? stated.adjustments(earlier) ?? []),
      returned?.eurRate ?? statedRate ?? eurRate,
      returned?.attribution ?? stated.attribution(earlier) ?? attribution,
    );
    if (!returned?.eurRate && year.usesRate) stated.note('pit.eurRate', earlier);
    const blocking = year.issues.filter((issue) => issue.severity === 'block');
    const then = returned ? filedSums(returned, source.sourceId, person.partyId) : null;
    // What the return would carry with its own figures, from the losses the years before it give
    // now. Unknown when it was given those losses and nobody gives them here.
    const comparable =
      !missing.length &&
      (declared.length > 0 || !returned?.told.some((item) => item.sourceId === source.sourceId));
    const expected =
      carry && then && comparable ? lossesAfter(earlier, params, vintages, then) : null;
    const conflict =
      carry && expected && lossesText(expected) !== lossesText(carry)
        ? { year: earlier, filed: carry, computed: expected }
        : null;
    const restated = (sums: Sums) =>
      differs(
        earlier,
        `Declarația unică depusă pentru ${earlier} reportează pentru ${source.name} ${lossesText(conflict!.filed)}, iar calculul de acum dă ${lossesText(conflict!.computed)}: pierderile din anii dinainte s-au schimbat după pregătirea ei. Se folosește ce cuprinde declarația. Dacă aceasta este corectă, confirmați pierderile din ea; dacă nu, depuneți o declarație rectificativă pentru ${earlier}, pregătită și înregistrată ca depusă aici.`,
        { filed: then!, computed: sums },
        conflict!,
      );
    if (blocking.length) {
      if (then && (carry || !returned!.unclear)) {
        issues.push(notFinal(earlier, then, blocking[0]!.message));
        if (conflict) issues.push(restated(then));
        if (carry) continueFrom(carry);
        else vintages = lossesAfter(earlier, params, vintages, then);
      } else
        lost(
          earlier,
          `Venitul net sau pierderea sursei ${source.name} din ${earlier} nu se pot stabili, așa că pierderile reportate din acel an lipsesc din calcul. Registrul din ${earlier} așteaptă: ${blocking[0]!.message}${blocking.length > 1 ? ` (și încă ${blocking.length - 1}).` : ''} Dacă pierderea a fost deja declarată, indicați-o așa cum apare în declarație.`,
        );
      continue;
    }
    const { net, loss } = year.registers.get(source.sourceId)!.result.totals;
    const part = person.of({ year: earlier, net, loss });
    if (!part) {
      if (carry) continueFrom(carry);
      continue;
    }
    const now = lossesAfter(earlier, params, vintages, part);
    if (returned) {
      // By source where the return says it: a norm of that year is given with its own return, so
      // the year's total is not known here.
      const bySource = person.partyId !== null || returned.sources.has(source.sourceId);
      const sums = bySource ? part : totalsOf(year.registers);
      const declaredThen = then ?? returned;
      if (sums.net !== declaredThen.net || sums.loss !== declaredThen.loss) {
        // Without its carry, any loss around the year may move.
        const moves =
          carry && comparable
            ? lossesText(now) !== lossesText(carry)
            : [
                sums.loss,
                declaredThen.loss,
                ...[...vintages, ...(carry ?? [])].map((v) => v.bani),
              ].some((bani) => bani > 0n);
        const both =
          carry && comparable ? { year: earlier, filed: carry, computed: now } : undefined;
        issues.push(
          moves
            ? differs(
                earlier,
                `Declarația unică depusă pentru ${earlier} cuprinde ${sumsText(declaredThen)}, iar registrul calculează acum ${sumsText(sums)}${returned.adjustments.length ? ', cu aceleași ajustări' : ''}: datele s-au schimbat după pregătirea declarației.${both ? ` Din declarație se reportează ${lossesText(both.filed)}, iar din registru ar rezulta ${lossesText(both.computed)}.` : ''} Pierderea care se reportează din ${earlier} o stabilește titularul: indicați-o împreună cu documentul din care rezultă (declarația depusă sau declarația rectificativă).`,
                { filed: declaredThen, computed: sums },
                both,
              )
            : filedDifference(earlier, declaredThen, sums, returned.adjustments.length > 0),
        );
      } else if (conflict) issues.push(restated(sums));
    }
    if (carry) continueFrom(carry);
    else vintages = now;
  }
  return { vintages, issues };
}

type Sums = { net: bigint; loss: bigint };
/** What a filed return declared of a source: its own figures, or the return's when it names none
 * (one prepared before the summary did). A member's are the return's: their share, while the
 * source's are the enterprise's. */
const filedSums = (filed: FiledReturn, sourceId: string, partyId: string | null): Sums | null =>
  partyId !== null ? filed : (filed.sources.get(sourceId) ?? (filed.sources.size ? null : filed));

/** The losses a person states for a source at the end of a year, a member's own with `partyId`. */
interface StatedLosses {
  sourceId: string;
  partyId: string | null;
  year: number;
  losses: LossesFact['losses'];
}

/** Why the losses stated for a year contradict the return filed here for it, or null. */
export function lossConflict(
  filed: FiledReturn | undefined,
  { sourceId, partyId, year: at, losses }: StatedLosses,
): string | null {
  if (!filed || filed.unclear) return null;
  const said = losses.map((item) => ({
    year: item.year,
    bani: parseMoney(item.amount, LEDGER_CURRENCY),
  }));
  const carried = filed.carried.get(sourceId);
  if (carried) return lossesText(carried) === lossesText(said) ? null : lossesText(carried);
  const own = filedSums(filed, sourceId, partyId);
  if (!own) return null;
  const bani = said.find((item) => item.year === at)?.bani ?? 0n;
  return bani === own.loss ? null : lossesText([{ year: at, bani: own.loss }]);
}
export const lossConflictText = (at: number, kept: string) =>
  `Declarația unică depusă pentru ${at} cuprinde altceva: din ea se reportează ${kept}. Pierderea se corectează printr-o declarație rectificativă pentru ${at}, pregătită și înregistrată ca depusă aici; până atunci se folosește cea din declarație.`;

/** Why the losses stated for a year would change what the next D212 filed here carries, or null:
 * that return read others, and only a rectifying one changes them. Offset again from the return's own
 * net income, under the rules it was prepared with (`FiledReturn.terms`), so that no rule is read to
 * take a person's answer. Not told here, but by the register of the years after it
 * (`PIT_FILED_DIFFERS`): a return prepared before its summary kept those rules, and one with a year
 * not filed between, whose result only the books give. */
export async function carryConflictText(
  tx: Transaction,
  companyId: string,
  { sourceId, partyId, year: at, losses }: StatedLosses,
): Promise<string | null> {
  const [next] = [...(await filedReturns(tx, companyId, partyId))]
    .filter(([income, filed]) => income > at && !filed.unclear && filed.carried.has(sourceId))
    .sort(([a], [b]) => a - b);
  if (!next) return null;
  const [year, filed] = next;
  const sums = filedSums(filed, sourceId, partyId);
  if (!filed.terms || !sums) return null;
  // One stated for a later year is the one read.
  const stated = await statedFacts(tx, companyId);
  if (stated.losses(year, partyId).some((item) => item.sourceId === sourceId && item.year > at))
    return null;
  const all = await sourceVersions(tx, companyId);
  const from = Math.max((await firstBooksYear(tx, companyId)) ?? year, at + 1);
  for (let between = from; between < year; between++)
    if (activeIn(all, between).some((item) => item.current.sourceId === sourceId && hasReal(item)))
      return null;
  const carried = filed.carried.get(sourceId)!;
  const vintages = losses
    .map((item) => ({ year: item.year, bani: parseMoney(item.amount, LEDGER_CURRENCY) }))
    .filter((item) => item.bani > 0n);
  const now = lossesText(lossesAfter(year, filed.terms, vintages, sums));
  return now === lossesText(carried)
    ? null
    : `Declarația unică depusă pentru ${year} reportează ${lossesText(carried)}, iar cu pierderile indicate acum pentru ${at} ar reporta ${now}. Pierderea se corectează printr-o declarație rectificativă pentru ${year}: indicați pierderile corecte la pregătirea ei și înregistrați-o ca depusă aici; până atunci se folosește cea din declarație.`;
}

/** The losses stated for a source that the person's return filed here since contradicts. */
async function statedLossIssues(
  tx: Transaction,
  companyId: string,
  partyId: string | null,
  losses: ReturnType<typeof withStated>['losses'],
): Promise<Issue[]> {
  if (!losses.length) return [];
  const filed = await filedReturns(tx, companyId, partyId);
  return losses.flatMap(({ sourceId, year: at, stated }) => {
    const kept = lossConflict(filed.get(at), {
      sourceId,
      partyId,
      year: at,
      losses: stated.losses,
    });
    return kept === null
      ? []
      : [
          asking(
            block('PIT_LOSS_CONTRADICTED', lossConflictText(at, kept)),
            'pit.losses',
            sourceSubject(at, sourceId, partyId),
          ),
        ];
  });
}

/** What a filed D212 declared, and what it was prepared with besides the books. */
export interface FiledReturn extends Sums {
  /** By source in the real system, where the return's summary names them. */
  sources: Map<string, Sums>;
  adjustments: Pick<FiscalRegisterInput['adjustments'][number], 'sourceId' | 'kind' | 'amount'>[];
  attribution: Attribution | null;
  eurRate: string | null;
  /** The losses each source carries after it, by their year; empty in a return prepared before
   * its summary kept them. */
  carried: Map<string, LossVintage[]>;
  /** The years whose losses it was given (`openingLosses`, `pit.losses`), by source. */
  told: { sourceId: string; year: number }[];
  /** The rules its losses were offset under; null in a return prepared before its summary kept
   * them. */
  terms: LossTerms | null;
  /** The question which of two versions was the one filed. */
  unclear?: Issue;
}
/** The part of a D212's summary (`d212.ts`) read here. */
interface ReturnSummary {
  member?: { partyId: string } | null;
  net?: string;
  loss?: string;
  sources?: {
    sourceId: string;
    net?: string | null;
    loss?: string | null;
    carried?: { year: number; amount: string }[] | null;
  }[];
  register?: {
    adjustments: FiledReturn['adjustments'];
    attribution: Attribution | null;
    eurRate: string | null;
    told?: FiledReturn['told'];
    terms?: LossTerms;
  };
}

/** One version of a year's D212, as prepared. */
interface ReturnVersion {
  id: string;
  /** Its place among the year's versions, from 1. */
  nr: number;
  createdAt: string;
  sent: string | undefined;
  filed: FiledReturn;
}

/** A filing a person recorded, with the version it was. */
interface RecordedFiling {
  submittedOn: string;
  number: string;
  at: string;
  version: ReturnVersion;
}

/**
 * What the D212 each year's holder, or a member (`partyId`), filed last declared: the latest
 * return sent through the engine, or, for a year a person recorded as filed elsewhere, the version
 * that stood when they recorded it. One prepared later was not the one filed. A number and a date
 * recorded before are the version they were recorded for then: a wrong record corrected back.
 * Another registration number for the same filing date, or a known number with another date, once a
 * newer version was prepared, is either a corrected record or a corrected return: which version was
 * filed is asked (`unclear`), and the earlier holds until a person says.
 */
export async function filedReturns(tx: Transaction, companyId: string, partyId: string | null) {
  const result = new Map<number, FiledReturn>();
  const rows = await tx
    .select({
      period: artifacts.period,
      id: artifacts.id,
      createdAt: artifacts.createdAt,
      state: artifactEvents.state,
      detail: artifactEvents.detail,
      at: artifactEvents.createdAt,
    })
    .from(artifacts)
    .innerJoin(
      artifactEvents,
      and(
        eq(artifactEvents.companyId, artifacts.companyId),
        eq(artifactEvents.artifactId, artifacts.id),
      ),
    )
    .where(and(eq(artifacts.companyId, companyId), eq(artifacts.kind, 'D212')))
    .orderBy(asc(artifacts.createdAt), asc(artifacts.id), asc(artifactEvents.seq));
  if (!rows.length) return result;
  const answered = await tx
    .select({
      kind: questions.kind,
      subject: questions.subjectId,
      params: questions.params,
      value: questionAnswers.value,
      at: questionAnswers.createdAt,
    })
    .from(questions)
    .innerJoin(
      questionAnswers,
      and(
        eq(questionAnswers.companyId, questions.companyId),
        eq(questionAnswers.questionId, questions.id),
      ),
    )
    .where(
      and(
        eq(questions.companyId, companyId),
        inArray(questions.kind, ['obligation.filed', 'choice']),
        eq(questions.subjectKind, 'obligation'),
        like(questions.subjectId, 'D212/%'),
      ),
    )
    .orderBy(asc(questionAnswers.createdAt), asc(questionAnswers.seq));
  const byId = new Map<string, typeof rows>();
  for (const row of rows) byId.set(row.id, [...(byId.get(row.id) ?? []), row]);
  const versions = new Map<string, ReturnVersion[]>();
  /** When the first return of another person was prepared, by year. */
  const firstOfOthers = new Map<string, string>();
  for (const steps of byId.values()) {
    const { id, period, createdAt } = steps[0]!;
    const detail = steps.find((step) => step.state === 'prepared')?.detail;
    const summary = detail ? (JSON.parse(detail) as ReturnSummary | null) : null;
    if (!summary?.net || !summary.loss) continue;
    if ((summary.member?.partyId ?? null) !== partyId) {
      if ((firstOfOthers.get(period) ?? createdAt) >= createdAt)
        firstOfOthers.set(period, createdAt);
      continue;
    }
    const sums = (net: string, loss: string): Sums => ({
      net: parseMoney(net, LEDGER_CURRENCY),
      loss: parseMoney(loss, LEDGER_CURRENCY),
    });
    const held = versions.get(period) ?? [];
    versions.set(period, [
      ...held,
      {
        id,
        nr: held.length + 1,
        createdAt,
        sent: steps.some((step) => step.state === 'rejected')
          ? undefined
          : steps.find((step) => step.state === 'submitted')?.at,
        filed: {
          ...sums(summary.net, summary.loss),
          sources: new Map(
            (summary.sources ?? []).flatMap((source) =>
              source.net && source.loss
                ? [[source.sourceId, sums(source.net, source.loss)] as const]
                : [],
            ),
          ),
          carried: new Map(
            (summary.sources ?? []).flatMap((source) =>
              source.carried
                ? [
                    [
                      source.sourceId,
                      source.carried.map((item) => ({
                        year: item.year,
                        bani: parseMoney(item.amount, LEDGER_CURRENCY),
                      })),
                    ] as const,
                  ]
                : [],
            ),
          ),
          adjustments: summary.register?.adjustments ?? [],
          attribution: summary.register?.attribution ?? null,
          eurRate: summary.register?.eurRate ?? null,
          told: summary.register?.told ?? [],
          terms: summary.register?.terms ?? null,
        },
      },
    ]);
  }
  for (const [period, prepared] of versions) {
    /** The version a person said this number was filed with, of these two, since it was recorded:
     * what they said of another number says nothing of it. */
    const chosen = (
      earlier: ReturnVersion,
      later: ReturnVersion,
      number: string,
      since: string,
    ): string | undefined =>
      answered
        .filter((row) => row.kind === 'choice' && row.at >= since)
        .filter((row) => {
          const { question, options } = JSON.parse(row.params) as {
            question: string;
            options: { value: string }[];
          };
          return (
            question === filedVersionQuestion(period, number) &&
            [earlier.id, later.id].every((id) => options.some((item) => item.value === id))
          );
        })
        .map((row) => (JSON.parse(row.value) as { value: string }).value)
        .at(-1);
    let recorded: RecordedFiling | undefined;
    let unclear: Issue | undefined;
    /** The version each number was last known to be, and each number with its date. */
    const known = new Map<string, ReturnVersion>();
    // A member's filing names them. One recorded before it did is theirs only while no other
    // member's return had been prepared: nobody can say whose it was otherwise.
    const others = partyId === null ? undefined : firstOfOthers.get(period);
    const theirs = (row: (typeof answered)[number]) =>
      row.subject === `D212/${period}/${partyId}` ||
      (row.subject === `D212/${period}` && (others === undefined || row.at < others));
    for (const row of answered) {
      if (row.kind !== 'obligation.filed' || !theirs(row)) continue;
      const { submittedOn, registrationNumber: number } = JSON.parse(row.value) as {
        submittedOn: string;
        registrationNumber: string;
      };
      const version = prepared.filter((item) => item.createdAt <= row.at).at(-1);
      if (!version) continue;
      const filing = JSON.stringify([number, submittedOn]);
      const again = known.get(filing);
      const sameDay = recorded?.submittedOn === submittedOn;
      if (sameDay && recorded!.number === number) continue;
      // The version it was before, where this record may only correct the other's number or date.
      const before = again ? undefined : sameDay ? recorded!.version : known.get(number);
      const said =
        before && before.id !== version.id ? chosen(before, version, number, row.at) : null;
      unclear =
        said === undefined
          ? filedVersionIssue(period, partyId, number, before!, version, sameDay)
          : undefined;
      recorded = {
        submittedOn,
        number,
        // A corrected number keeps its place among the returns sent since.
        at: sameDay && said !== version.id ? recorded!.at : row.at,
        version: again ?? (before && said !== version.id ? before : version),
      };
      if (said === undefined) continue;
      known.set(filing, recorded.version);
      known.set(number, recorded.version);
    }
    const candidates = [
      ...prepared.flatMap((version) => (version.sent ? [{ at: version.sent, version }] : [])),
      ...(recorded ? [recorded] : []),
    ].sort((a, b) => (a.at === b.at ? a.version.nr - b.version.nr : a.at < b.at ? -1 : 1));
    const last = candidates.at(-1);
    if (last)
      result.set(Number(period), {
        ...last.version.filed,
        ...(unclear && last === recorded ? { unclear } : {}),
      });
  }
  return result;
}

/** Whether a year's D212 of a family enterprise was recorded as filed without naming a member,
 * before any of them had one prepared here: nobody can say whose it was, so it stands for all. */
export async function filedForAll(tx: Transaction, companyId: string, income: number) {
  const [answer] = await tx
    .select({ at: questionAnswers.createdAt })
    .from(questions)
    .innerJoin(
      questionAnswers,
      and(
        eq(questionAnswers.companyId, questions.companyId),
        eq(questionAnswers.questionId, questions.id),
      ),
    )
    .where(
      and(
        eq(questions.companyId, companyId),
        eq(questions.kind, 'obligation.filed'),
        eq(questions.subjectKind, 'obligation'),
        eq(questions.subjectId, `D212/${income}`),
      ),
    )
    .orderBy(asc(questionAnswers.createdAt))
    .limit(1);
  if (!answer) return false;
  const [first] = await tx
    .select({ at: artifacts.createdAt })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.companyId, companyId),
        eq(artifacts.kind, 'D212'),
        eq(artifacts.period, String(income)),
      ),
    )
    .orderBy(asc(artifacts.createdAt))
    .limit(1);
  return !first || answer.at < first.at;
}

/**
 * The filed returns whose losses a year's return carries, as a version of what is read of each: a
 * person's own (`partyId` for a member), of the earlier years no source's loss was told for
 * (`told`, the years of `openingLosses`). Another registration number, or a version nobody filed,
 * changes none of it; a question about which version was filed does.
 */
export async function carriedFilings(
  tx: Transaction,
  companyId: string,
  income: number,
  partyId: string | null,
  told: readonly { sourceId: string; year: number }[],
) {
  const sources = [...(await sourceVersions(tx, companyId)).keys()];
  const filed = await filedReturns(tx, companyId, partyId);
  return [...filed]
    .filter(
      ([year]) =>
        year < income &&
        sources.some((id) => !told.some((item) => item.sourceId === id && item.year >= year)),
    )
    .sort(([a], [b]) => a - b)
    .map(
      ([
        year,
        { net, loss, sources: own, carried, adjustments, attribution, eurRate, unclear },
      ]) => ({
        year,
        version: hashOf({
          net: lei(net),
          loss: lei(loss),
          sources: [...own].map(([id, sums]) => [id, lei(sums.net), lei(sums.loss)]),
          adjustments,
          attribution,
          eurRate,
          unclear: unclear !== undefined,
          // Only where the return kept it, so that one prepared before it did reads the same.
          ...(carried.size
            ? { carried: [...carried].map(([id, items]) => [id, lossesView(items)]) }
            : {}),
        }),
      }),
    );
}

const filedVersionQuestion = (period: string, number: string) =>
  `Ce versiune a declarației unice pe ${period} are numărul de înregistrare ${maskCnpText(number, true)}?`;

/** Which of two versions a filing recorded again, with another number or another date, was. */
const filedVersionIssue = (
  period: string,
  partyId: string | null,
  number: string,
  earlier: ReturnVersion,
  later: ReturnVersion,
  sameDay: boolean,
): Issue =>
  questionIssue(
    'PIT_FILED_VERSION',
    `Pentru declarația unică pe ${period} s-a înregistrat, ${sameDay ? `la aceeași dată a depunerii, alt număr (${maskCnpText(number, true)})` : `pentru numărul ${maskCnpText(number, true)}, altă dată a depunerii`}, iar între timp s-a pregătit o versiune nouă: nu se știe dacă s-a corectat ${sameDay ? 'numărul' : 'data'} sau s-a depus versiunea nouă. Până la răspuns se folosește versiunea ${earlier.nr}, cu ${sumsText(earlier.filed)}.`,
    {
      kind: 'choice',
      subject: {
        kind: 'obligation',
        id: [
          'D212',
          period,
          maskCnpText(number, true),
          ...(partyId === null ? [] : [partyId]),
        ].join('/'),
      },
      params: {
        question: filedVersionQuestion(period, number),
        options: [earlier, later].map((version) => ({
          value: version.id,
          label: `Versiunea ${version.nr}, cu ${sumsText(version.filed)}`,
        })),
      },
    },
  );

const totalsOf = (registers: ReadonlyMap<string, Attributed>): Sums =>
  [...registers.values()].reduce(
    (sum, { result }) => ({
      net: sum.net + result.totals.net,
      loss: sum.loss + result.totals.loss,
    }),
    { net: 0n, loss: 0n },
  );
const sumsText = (sums: Sums) =>
  sums.loss > 0n
    ? `${sums.net > 0n ? `venit net de ${leiText(sums.net)} lei și ` : ''}pierdere de ${leiText(sums.loss)} lei`
    : `venit net de ${leiText(sums.net)} lei`;
const filedDetails = (income: number, filed: Sums, computed: Sums) => ({
  year: income,
  filed: { net: lei(filed.net), loss: lei(filed.loss) },
  computed: { net: lei(computed.net), loss: lei(computed.loss) },
});

/** That a year whose D212 was filed computes differently now, with the return's own adjustments
 * (`adjusted`) or those just given. Nothing changes the return. */
const filedDifference = (
  income: number,
  filed: Sums,
  computed: Sums,
  adjusted: boolean,
): Issue => ({
  ...info(
    'PIT_FILED_DIFFERS',
    `Declarația unică depusă pentru ${income} cuprinde ${sumsText(filed)}, iar registrul calculează acum ${sumsText(computed)}${adjusted ? ', cu aceleași ajustări' : ''}. Declarația depusă rămâne neschimbată: verificați ce s-a modificat și, dacă suma nouă este cea corectă, depuneți o declarație rectificativă.`,
  ),
  details: filedDetails(income, filed, computed),
});

type YearResult = { year: number; net: bigint; loss: bigint };

/** The first year these books hold: the first financial year's. */
export async function firstBooksYear(tx: Transaction, companyId: string) {
  const [first] = await tx
    .select({ from: fiscalYears.from })
    .from(fiscalYears)
    .where(and(eq(fiscalYears.companyId, companyId), eq(fiscalYears.kind, 'financial')))
    .orderBy(asc(fiscalYears.from))
    .limit(1);
  return first ? year(first.from) : null;
}

/** A source's gross income of a year, in bani: the income natures placed on it, under a norm or
 * in the real system. */
async function sourceGross(
  tx: Transaction,
  companyId: string,
  income: number,
  catalogue: NatureCatalogue,
  sourceId: string,
  attribution: Attribution | null,
) {
  const { rows } = await cashJournalOf(tx, companyId, income, catalogue);
  const active = activeIn(await sourceVersions(tx, companyId), income);
  const incomeParts = rows.flatMap((row) =>
    row.parts
      .filter((part) => natureOf(part.nature)?.kind === 'income')
      .map((part) => ({
        nature: part.nature,
        account: part.account,
        flow: part.flow,
        date: row.date,
      })),
  );
  if (active.length <= 1) return { gross: incomeParts.reduce((sum, part) => sum + part.flow, 0n) };
  const attributed = attributeSources({
    parts: incomeParts,
    sources: active.map((source) => ({
      sourceId: source.current.sourceId,
      name: source.current.name,
      segments: source.segments,
    })),
    attribution,
    rule: null,
  });
  if (attributed.issues.some((issue) => issue.code === 'PIT_SOURCE_UNATTRIBUTED')) return null;
  const own = attributed.sources.find((item) => item.sourceId === sourceId);
  return {
    gross: (own?.normGross ?? 0n) + (own?.parts ?? []).reduce((sum, part) => sum + part.flow, 0n),
  };
}

/** Days of activity within a period of the year (the year itself when not given), when less than
 * all of it (art. 69 alin. (5); norme pct. 8 alin. (8)–(10)), or null for the whole year. */
function activeDays(source: IncomeSourceRow, income: number, period?: Segment) {
  const start = `${income}-01-01`;
  const end = `${income}-12-31`;
  const first = period && period.from > start ? period.from : start;
  const last = period && period.to < end ? period.to : end;
  const from = source.startedOn > first ? source.startedOn : first;
  const to = source.endedOn && source.endedOn < last ? source.endedOn : last;
  let active = Math.max(0, daysBetween(from, to));
  if (source.suspendedFrom) {
    const sFrom = source.suspendedFrom > from ? source.suspendedFrom : from;
    const sTo = source.suspendedTo && source.suspendedTo < to ? source.suspendedTo : to;
    if (sFrom <= sTo) active -= daysBetween(sFrom, sTo);
  }
  return from === start && to === end && active === daysBetween(start, end) ? null : active;
}

/** Days of the period the activity was suspended, or null when it was not. */
function interruptedDays(source: IncomeSourceRow, income: number, period?: Segment) {
  const whole = activeDays({ ...source, suspendedFrom: null, suspendedTo: null }, income, period);
  const active = activeDays(source, income, period);
  const days =
    (whole ?? (income % 4 === 0 && (income % 100 !== 0 || income % 400 === 0) ? 366 : 365)) -
    (active ?? 0);
  return active === null || days <= 0 ? null : days;
}

/**
 * The Registrul de evidență fiscală of a year (OMFP nr. 3.254/2017) and the year's income tax and
 * contributions (Codul fiscal art. 68, 69, 118, 148, 170, 174) of a PFA, II or IF: from the
 * Registrul-jurnal's natures, fiscal depreciation, expense reports and the non-cash items given;
 * losses carried from the books' earlier years and those declared before them, per source. With
 * several sources, each amount is placed on its source by the attribution given, and an expense
 * common to them split by the key the person states; a source that moved from a norm to the real
 * system during the year has its norm for the days before and its books after (norme pct. 8 alin.
 * (13)). Income the person declares from outside the books (rent, investments, dividends) counts
 * for the CASS of art. 170 alin. (2)–(3), marked as declared. Blocking issues mean the figures are
 * not final.
 */
export async function fiscalRegister(
  tx: Transaction,
  companyId: string,
  given: FiscalRegisterInput,
  rules: RuleContext,
  /** The facts in force, for a caller that keeps which of them were read. */
  facts?: Stated,
) {
  const start = `${given.year}-01-01` as LocalDate;
  const end = `${given.year}-12-31` as LocalDate;
  const { loaded } = await loadState(tx, companyId, { profile: true });
  const form = entityFormOf(loaded.profile, end);
  requireCondition(
    !individualForms.includes(form) || booksSystemOf(loaded.profile, end) === 'single',
    'PFA_DOUBLE_ENTRY',
    'Opțiunea pentru partida dublă a unei PFA, II sau IF nu este acoperită: OUG nr. 44/2008 art. 15 prevede partida simplă, iar OMFP nr. 170/2015 art. 3 o admite „cu excepția cazurilor în care … alte acte normative prevăd expres” partida simplă; se decide de expertul contabil.',
  );
  requireCondition(
    individualForms.includes(form) && booksSystemOf(loaded.profile, end) === 'single',
    'SINGLE_ENTRY_ONLY',
    'Registrul de evidență fiscală se întocmește pentru o PFA, II sau IF în partidă simplă.',
  );
  requireCondition(
    form !== 'if' || !(given.declaredIncome.length || given.otherIncome || given.casIncome),
    'PIT_IF_PERSONAL_INCOME',
    'Veniturile din afara registrelor și venitul ales pentru CAS sunt ale fiecărui membru, nu ale întreprinderii familiale: scoateți-le din registru. Venitul ales se indică în situația membrului; un membru cu chirii, dividende, dobânzi, drepturi de proprietate intelectuală sau alte activități le declară, împreună cu venitul net distribuit din acest registru, în declarația unică din formularul ANAF.',
  );
  const stated = facts ?? (await statedFacts(tx, companyId));
  const { input, losses: statedLosses } = withStated(given, stated, form);
  const params = yearParams(rules, input.year);
  const issues: Issue[] = await statedLossIssues(tx, companyId, null, statedLosses);
  const named = [
    input.eurAnnualRate?.evidenceId,
    input.otherIncome?.evidenceId,
    ...input.openingLosses.map((item) => item.evidenceId),
    ...input.adjustments.map((item) => item.evidenceId),
    ...input.norms.flatMap((item) => [item.evidenceId, item.minimumWage?.evidenceId]),
    input.previousEurAnnualRate?.evidenceId,
    ...input.previousGross.map((item) => item.evidenceId),
    input.attribution?.evidenceId,
    ...(input.attribution?.shared ?? []).map((item) => item.evidenceId),
    ...input.declaredIncome.map((item) => item.evidenceId),
  ].filter((id): id is string => Boolean(id));
  if (named.length) {
    const found = await tx
      .select({ id: evidence.id })
      .from(evidence)
      .where(and(eq(evidence.companyId, companyId), inArray(evidence.id, named)));
    requireCondition(
      new Set(found.map((row) => row.id)).size === new Set(named).size,
      'EVIDENCE',
      'Un document justificativ indicat nu este disponibil.',
      404,
    );
  }

  const all = await sourceVersions(tx, companyId);
  const active = activeIn(all, input.year);
  requireCondition(
    active.length,
    'INCOME_SOURCE',
    `Nu există o sursă de venit activă în ${input.year}: înregistrați activitatea.`,
  );
  if (form === 'if' && active.length > 1)
    issues.push(
      block(
        'PIT_IF_SOURCES',
        'O întreprindere familială cu mai multe surse de venit în același an: distribuirea pe surse și D204 nu sunt încă disponibile.',
      ),
    );
  // Art. 69 alin. (7): a nomenclator activity alongside another independent activity is in the
  // real system; the norm's days may not overlap another source's real-system days.
  const mixed = active.some((source) => {
    const norm = normSegment(source);
    return (
      norm &&
      active.some(
        (other) =>
          other !== source &&
          other.segments.some(
            (segment) =>
              segment.method === 'sistem_real' &&
              segment.from <= norm.to &&
              segment.to >= norm.from &&
              other.current.startedOn <= norm.to &&
              (!other.current.endedOn || other.current.endedOn >= norm.from),
          ),
      )
    );
  });
  if (mixed)
    issues.push(
      block(
        'PIT_NORMA_MIXED',
        'O activitate din nomenclator desfășurată alături de o altă activitate independentă se impune în sistem real (art. 69 alin. (7)): înregistrați pentru sursa pe normă trecerea obligatorie la sistemul real de la data celeilalte activități (norme pct. 8 alin. (13)).',
      ),
    );
  if (active.length > 1 && !input.attribution) issues.push(unattributed(input.year));
  const eurRate = input.eurAnnualRate?.rate ?? null;
  const attribution = input.attribution ?? null;

  // The real-system sources: this year's registers, and the losses each source's earlier years
  // carry (art. 118 alin. (4): per source).
  const extra = adjustmentParts(input.adjustments).map((part, index) => {
    const { kind, description } = input.adjustments[index]!;
    return {
      ...part,
      label: `${adjustmentNatures[kind].label}: ${maskCnpText(description, true)}`,
    };
  });
  const year = await yearRegisters(
    tx,
    companyId,
    rules,
    input.year,
    params,
    active,
    extra,
    eurRate,
    attribution,
  );
  issues.push(...year.issues);
  const sources = [];
  let realNet = 0n;
  let recalculated = 0n;
  let norms = 0n;
  let normsTax = 0n;
  for (const source of active) {
    const { current } = source;
    const norm = normSegment(source);
    const own = year.registers.get(current.sourceId);
    let real: Record<string, unknown> | null = null;
    if (own) {
      // Losses: those declared before the books, then each earlier year of the books in turn. An
      // IF's losses are its members', each by quota: carried in each member's D212.
      let vintages: LossVintage[] = [];
      if (form !== 'if') {
        const earlier = await earlierLosses(
          tx,
          companyId,
          rules,
          current,
          input.year,
          eurRate,
          attribution,
          openingVintages(input, current.sourceId),
          holderShare,
          stated,
        );
        // Several sources may wait on the same earlier year.
        for (const issue of earlier.issues)
          if (!issues.some((item) => item.code === issue.code && item.message === issue.message))
            issues.push(issue);
        vintages = earlier.vintages;
      }
      const losses = offsetLosses(
        input.year,
        own.result.totals.net,
        vintages,
        params.loss,
        params.rounding,
      );
      const carried = [
        ...losses.remaining,
        ...(own.result.totals.loss ? [{ year: input.year, bani: own.result.totals.loss }] : []),
      ];
      if (form !== 'if')
        issues.push(
          ...endedLosses(current, input.year, { remaining: carried, expired: losses.expired }),
        );
      realNet += own.result.totals.net;
      recalculated += losses.recalculated;
      real = {
        register: {
          year: input.year,
          rectification: false,
          source: `${current.name} (CAEN ${current.caen}) – venituri din activități independente`,
          rows: registerRows(own.result),
        },
        income: view(own.result.income),
        expenses: own.result.expenses.map((line) => ({
          nature: line.nature,
          label: line.label,
          amount: lei(line.bani),
          deductible: lei(line.deductible),
          limit: line.limit,
        })),
        excluded: view(own.result.excluded),
        nonCash: own.parts
          .filter((part) => part.label)
          .map((part) => ({ nature: part.nature, label: part.label!, amount: lei(part.flow) })),
        shared: own.shared.map((item) => ({ account: item.account, amount: lei(item.bani) })),
        base: lei(own.result.base),
        totals: {
          gross: lei(own.result.totals.gross),
          deductible: lei(own.result.totals.deductible),
          net: lei(own.result.totals.net),
          loss: lei(own.result.totals.loss),
        },
        losses:
          form === 'if'
            ? null
            : {
                available: lei(losses.available),
                offset: lei(losses.offset),
                recalculated: lei(losses.recalculated),
                carried: carried.map((item) => ({ year: item.year, amount: lei(item.bani) })),
                expired: losses.expired.map((item) => ({
                  year: item.year,
                  amount: lei(item.bani),
                })),
              },
      };
    }

    // The norm (its days on a norm): the income part of the register, and the adjusted norm.
    let normView: Record<string, unknown> | null = null;
    let normRows: { nr: string; element: string; value: string }[] | null = null;
    if (norm) {
      stated.note('pit.norm', input.year, current.sourceId);
      const given = input.norms.find((item) => item.sourceId === current.sourceId);
      const gross = year.normGross.get(current.sourceId) ?? 0n;
      const normaRule = params.norma;
      if ('gap' in normaRule) requireCondition(false, 'RULE_GAP', normaRule.gap, 422);
      // Art. 69 alin. (9): gross income above 25.000 euro in the previous year (at that year's
      // BNR average rate) puts the source in the real system from this year.
      if (current.startedOn < start && norm.from === start) {
        const previous = input.year - 1;
        stated.note('pit.gross', previous, current.sourceId);
        stated.note('pit.eurRate', previous);
        const declared = input.previousGross.find((item) => item.sourceId === current.sourceId);
        let before: bigint | null = null;
        if (((await firstBooksYear(tx, companyId)) ?? input.year) <= previous) {
          let catalogue: NatureCatalogue;
          try {
            catalogue = rules.param<NatureCatalogue>(
              'ro.pit.natures',
              'fiscal_year_start',
              `${previous}-01-01` as LocalDate,
            );
          } catch (error) {
            if (!(error instanceof RuleGapError)) throw error;
            requireCondition(false, 'RULE_GAP', error.message, 422, { ...error.gap });
          }
          before =
            (
              await sourceGross(
                tx,
                companyId,
                previous,
                catalogue,
                current.sourceId,
                stated.attribution(previous) ?? attribution,
              )
            )?.gross ?? null;
        } else if (declared) before = parseMoney(declared.amount, LEDGER_CURRENCY);
        const rate = input.previousEurAnnualRate?.rate;
        if (before === null) issues.push(previousGrossMissing(current, previous, normaRule));
        else if (!rate) issues.push(previousRateMissing(current, previous, normaRule));
        else {
          const threshold = euroToBani(normaRule.realAboveEur, rate);
          if (before > threshold)
            issues.push(
              block(
                'PIT_NORMA_REAL_REQUIRED',
                `${current.name}: venitul brut din ${previous} (${leiText(before)} lei) a depășit ${roAmount(normaRule.realAboveEur)} euro (${leiText(threshold)} lei): din ${input.year} venitul net se stabilește în sistem real (art. 69 alin. (9)). Înregistrați trecerea obligatorie a sursei la sistemul real de la 1 ianuarie ${input.year}.`,
              ),
            );
        }
      }
      if (!given) issues.push(normMissing(current, input.year));
      else {
        // The floor (art. 69 alin. (3)): 12 minimum wages of 1 January of the income year, or,
        // before the income of 2026, of the day the DGRFP set the norm.
        let floor: bigint | null = null;
        if (given.setOn && given.setOn > end)
          issues.push(
            asking(
              block(
                'PIT_NORM_SET_DATE',
                `${current.name}: ${lateNormText(input.year, given.setOn)}`,
              ),
              'pit.norm',
              sourceSubject(input.year, current.sourceId),
              current.name,
            ),
          );
        else if (normaRule.floorWage === 'january_1')
          floor = params.minimumWage * BigInt(normaRule.floorWages);
        else if (!given.setOn)
          issues.push(
            asking(
              block(
                'PIT_NORM_SET_DATE',
                `${current.name}: pentru ${input.year}, norma este de cel puțin 12 salarii minime în vigoare la data stabilirii ei (art. 69 alin. (3) în forma de dinainte de Legea nr. 239/2025): indicați data deciziei DGRFP.`,
              ),
              'pit.norm',
              sourceSubject(input.year, current.sourceId),
              current.name,
            ),
          );
        else
          try {
            floor =
              parseMoney(
                rules.param<string>(
                  'ro.payroll.minimum_wage',
                  'payroll_month_start',
                  `${given.setOn.slice(0, 7)}-01` as LocalDate,
                ),
                LEDGER_CURRENCY,
              ) * BigInt(normaRule.floorWages);
          } catch (error) {
            if (!(error instanceof RuleGapError)) throw error;
            // A month the register does not hold: the person states that day's wage, with its act.
            if (given.minimumWage)
              floor =
                parseMoney(given.minimumWage.amount, LEDGER_CURRENCY) *
                BigInt(normaRule.floorWages);
            else
              issues.push(
                asking(
                  block(
                    'PIT_NORM_WAGE',
                    `${current.name}: norma a fost stabilită la ${roDate(given.setOn)}, iar aplicația nu are salariul minim în vigoare la acea dată. Indicați-l împreună cu hotărârea Guvernului care l-a stabilit: norma nu poate fi mai mică de ${normaRule.floorWages} salarii minime (art. 69 alin. (3)).`,
                  ),
                  'pit.norm',
                  sourceSubject(input.year, current.sourceId),
                  current.name,
                ),
              );
          }
        const days = activeDays(current, input.year, norm);
        const adjusted = adjustedNorm(
          {
            norm: parseMoney(given.norm, LEDGER_CURRENCY),
            increasePercent: given.increasePercent ?? null,
            reductionPercent: given.reductionPercent ?? null,
            activeDays: days,
            floor,
          },
          params.rounding,
        );
        issues.push(
          ...adjusted.issues.map((issue) =>
            issue.severity === 'block'
              ? asking(issue, 'pit.norm', sourceSubject(input.year, current.sourceId), current.name)
              : issue,
          ),
        );
        if (eurRate) {
          const threshold = euroToBani(normaRule.realAboveEur, eurRate);
          const yearGross = gross + (own ? own.result.gross : 0n);
          if (!own && yearGross > threshold)
            issues.push(
              info(
                'PIT_NORMA_THRESHOLD',
                `${current.name}: venitul brut de ${leiText(yearGross)} lei depășește ${roAmount(normaRule.realAboveEur)} euro (${leiText(threshold)} lei): din ${input.year + 1} venitul net se stabilește în sistem real (art. 69 alin. (9)).`,
              ),
            );
        } else if (!own)
          issues.push(
            askingYear(
              info(
                'PIT_EUR_RATE',
                `Pragul de ${roAmount(normaRule.realAboveEur)} euro al normei (art. 69 alin. (9)) se verifică la cursul mediu BNR al anului: indicați-l.`,
              ),
              input.year,
            ),
          );
        norms += adjusted.adjusted;
        const normTax = incomeTax(adjusted.adjusted, params.rate, params.rounding);
        normsTax += normTax;
        normRows = [
          { nr: '1', element: 'Venit brut', value: lei(toLeu(gross, params.rounding.base)) },
        ];
        normView = {
          norm: lei(parseMoney(given.norm, LEDGER_CURRENCY)),
          increasePercent: given.increasePercent ?? null,
          increaseCriterion: given.increaseCriterion ?? null,
          reductionPercent: given.reductionPercent ?? null,
          reductionCriterion: given.reductionCriterion ?? null,
          increase: lei(adjusted.increase),
          reduction: lei(adjusted.reduction),
          yearly: lei(adjusted.yearly),
          from: norm.from,
          to: norm.to,
          activeDays: days,
          interruptedDays: interruptedDays(current, input.year, norm),
          adjusted: lei(adjusted.adjusted),
          tax: lei(normTax),
        };
      }
      if (own && norm)
        issues.push(
          info(
            'PIT_METHOD_CHANGE',
            `${current.name}: venitul net al anului este fracțiunea din normă pentru ${roDate(norm.from)}–${roDate(norm.to)} plus venitul net din evidența contabilă de la ${roDate(addDays(norm.to, 1))} (norme pct. 8 alin. (13)).`,
          ),
        );
    }
    if (!real && !normRows) continue;
    sources.push({
      sourceId: current.sourceId,
      name: current.name,
      caen: current.caen,
      place: current.place,
      county: current.county,
      method: current.method,
      realBasis: current.realBasis,
      segments: source.segments,
      ...(real ?? {
        register: {
          year: input.year,
          rectification: false,
          source: `${current.name} (CAEN ${current.caen}) – venituri din activități independente, normă de venit`,
          rows: normRows,
        },
      }),
      ...(normView ? { norm: normView } : {}),
      ...(real && normRows ? { normRegister: normRows } : {}),
    } as SourceView);
  }

  // An IF: the agreement in force all year, and the net income or loss distributed to the
  // members by quota (art. 125 alin. (5)). Their contributions and tax are each member's, in their
  // own declaration (art. 122 alin. (4)); on a norm nothing is distributed (art. 125 alin. (1)
  // lit. c), (10)).
  if (form === 'if') {
    // Members are needed from the day the activity starts in the year.
    const activityFrom = active
      .map(({ current }) => (current.startedOn > start ? current.startedOn : start))
      .sort()[0]!;
    const enterprise = await enterpriseYear(tx, companyId, activityFrom, end, issues);
    const [source] = sources;
    const onNorm = active.some((item) => normSegment(item));
    const distribution =
      enterprise && active.length === 1 && source?.totals && !onNorm
        ? distribute(enterprise.members, source.totals)
        : null;
    if (onNorm)
      issues.push(
        info(
          'PIT_IF_NORMA',
          'Membrii unei întreprinderi familiale impuse pe bază de normă nu primesc venit distribuit și nu depun D204: norma se stabilește pentru fiecare membru (art. 69 alin. (3), art. 125 alin. (1) lit. c) și alin. (10)).',
        ),
      );
    return {
      year: input.year,
      final: !issues.some((issue) => issue.severity === 'block'),
      sources,
      excluded: view(year.excluded.map(excludedLine)),
      enterprise: enterprise && {
        version: enterprise.version,
        effectiveFrom: enterprise.effectiveFrom,
        evidenceId: enterprise.evidenceId,
        members: enterprise.members.map((member, index) => ({
          partyId: member.partyId,
          name: member.name,
          quota: quotaText(member.quotaBp),
          representative: member.representative,
          net: distribution ? lei(distribution.net[index]!) : null,
          loss: distribution ? lei(distribution.loss[index]!) : null,
        })),
      },
      declared: [],
      contributions: null,
      tax: null,
      issues,
      parameters: [...rules.used.keys()].sort(),
    };
  }

  // The year's return, when filed: compared with what it was prepared with, unless the caller gives
  // adjustments of their own, so what only the adjustments explain is no change of the books.
  const filed = (await filedReturns(tx, companyId, null)).get(input.year);
  if (filed) {
    // It moves the losses of the years after, not this year's figures.
    if (filed.unclear) issues.push({ ...filed.unclear, severity: 'info' });
    const shown = totalsOf(year.registers);
    shown.net += norms;
    const differs = (sums: Sums) => sums.net !== filed.net || sums.loss !== filed.loss;
    if (differs(shown)) {
      const adjusted = !input.adjustments.length && filed.adjustments.length > 0;
      let same = shown;
      if (adjusted) {
        same = totalsOf(
          (
            await yearRegisters(
              tx,
              companyId,
              rules,
              input.year,
              params,
              active,
              adjustmentParts(filed.adjustments),
              eurRate ?? filed.eurRate,
              attribution ?? filed.attribution,
            )
          ).registers,
        );
        same.net += norms;
      }
      issues.push(
        differs(same)
          ? filedDifference(input.year, filed, same, adjusted)
          : {
              ...info(
                'PIT_FILED_ADJUSTED',
                `Declarația unică depusă pentru ${input.year} cuprinde ${sumsText(filed)}, cu ajustările date la pregătirea ei. Registrul de aici este calculat fără ele: ${sumsText(shown)}. Pentru a-l vedea ca în declarație, dați aceleași ajustări.`,
              ),
              details: filedDetails(input.year, filed, shown),
            },
      );
    }
  }

  // The owner's contributions and the tax.
  const status = (profileAt(loaded, 'cas.status', end) ?? null) as CasStatus | null;
  const exception = profileAt(loaded, 'cass.exception', end);
  if (!status)
    issues.push(
      info(
        'CAS_STATUS_UNSTATED',
        'Nu este înregistrată situația titularului față de CAS: calculat ca asigurat în sistemul public (fără excepțiile de la art. 150).',
      ),
    );
  // Contributions to a CEID account stop when the pension rights open (Legea nr. 202/2026 art. 5
  // alin. (2)): one paid by a pensioner is not made as the law allows.
  const pensionerAt = (date: LocalDate) =>
    profileAt(loaded, 'cas.status', date) === 'pensioner' ||
    profileAt(loaded, 'cass.exception', date) === 'pension';
  const late = [...year.registers.values()]
    .flatMap((own) => own.parts)
    .filter((part) => part.nature === 'expense.ceid' && pensionerAt(part.date ?? end));
  const lateBani = -late.reduce((sum, part) => sum + part.flow, 0n);
  // Nothing is left to deduct when what was paid came back.
  if (lateBani > 0n)
    issues.push(
      block(
        'PIT_CEID_PENSIONER',
        `Contribuții CEID de ${leiText(lateBani)} lei sunt plătite când titularul era deja pensionar: contribuțiile se fac numai până la deschiderea drepturilor de pensie (Legea nr. 202/2026 art. 5 alin. (2)), deci nu sunt deductibile. Treceți-le pe un cont cu analiticul PERSONAL sau, dacă plata este anterioară pensionării, corectați data de la care se aplică situația titularului.`,
      ),
    );
  // A pension fact in effect on any day of the year, even one replaced before its end.
  const pensionInYear = [
    start,
    ...loaded.profile
      .map((fact) => fact.effectiveFrom)
      .filter((date) => date > start && date <= end),
  ].some(pensionerAt);
  const property = intellectualProperty(input, status, exception, pensionInYear);
  issues.push(
    ...property.issues.map((issue) =>
      issue.code === 'PIT_IP_STATUS' ? asking(issue, 'pit.income', yearSubject(input.year)) : issue,
    ),
  );
  // Art. 151 alin. (3): who becomes exempt in the year owes CAS for the months before, on a
  // threshold and a base recalculated for them; the status at the year's end does not say it.
  // Nothing is owed when even the whole year's gross income is below those months' threshold (one
  // month at least, as the texts leave open whether the month of the event counts).
  const activeFrom = active
    .map(({ current }) => (current.startedOn > start ? current.startedOn : start))
    .sort()[0] as LocalDate;
  if (
    status &&
    status !== 'liable' &&
    (profileAt(loaded, 'cas.status', activeFrom) ?? 'liable') === 'liable'
  ) {
    const since = loaded.profile
      .filter((fact) => fact.axis === 'cas.status' && fact.effectiveFrom <= end)
      .map((fact) => fact.effectiveFrom)
      .filter((date) => date > activeFrom && profileAt(loaded, 'cas.status', date) !== 'liable')
      .sort()[0]!;
    const months = Math.max(Number(since.slice(5, 7)) - 1, 1);
    const most =
      [...year.registers.values()].reduce((sum, own) => sum + own.result.gross, 0n) +
      norms +
      property.cas +
      (input.otherIncome ? parseMoney(input.otherIncome.amount, LEDGER_CURRENCY) : 0n);
    if (
      most >= params.minimumWage * BigInt(months) ||
      profileAt(loaded, 'cas.option', end) === 'yes'
    )
      issues.push(
        block(
          'CAS_STATUS_CHANGED',
          `Titularul a devenit exceptat de la CAS în cursul anului ${input.year}: pentru lunile anterioare, CAS se recalculează la cel puțin salariul minim înmulțit cu numărul acelor luni și nu se datorează dacă venitul lor este sub acest prag (art. 151 alin. (3)). Aplicația nu face acest calcul: stabiliți CAS împreună cu expertul contabil și depuneți declarația din formularul ANAF. Dacă excepția exista de la începutul anului, corectați data de la care se aplică.`,
        ),
      );
  }
  if (!exception)
    issues.push(
      info(
        'CASS_EXCEPTION_UNSTATED',
        'Nu este înregistrată situația titularului față de CASS minimă: calculat fără excepțiile de la art. 174 alin. (7)–(8).',
      ),
    );
  // Income declared from outside the books: CASS of art. 170 alin. (2)–(3) on their total.
  let other: CassOtherRule | null = null;
  if (input.declaredIncome.length)
    try {
      other = rules.param<CassOtherRule>('ro.cass.other', 'fiscal_year_start', start);
    } catch (error) {
      if (!(error instanceof RuleGapError)) throw error;
      requireCondition(false, 'RULE_GAP', error.message, 422, { ...error.gap });
    }
  const person = personTax(params, {
    realNet,
    recalculated,
    norms,
    normsTax,
    other: input.otherIncome ? parseMoney(input.otherIncome.amount, LEDGER_CURRENCY) : 0n,
    status: status ?? 'liable',
    intellectualProperty: property.cas,
    option: profileAt(loaded, 'cas.option', end) === 'yes',
    chosen: input.casIncome ? parseMoney(input.casIncome, LEDGER_CURRENCY) : null,
    exception: Boolean(exception && exception !== 'none'),
    declared: other
      ? {
          rule: other,
          amount: input.declaredIncome
            .filter((item) => item.kind !== 'intellectual_property')
            .reduce((sum, item) => sum + parseMoney(item.amount, LEDGER_CURRENCY), property.cass),
          withheld: input.declaredIncome.reduce(
            (sum, item) => sum + parseMoney(item.cassWithheld, LEDGER_CURRENCY),
            0n,
          ),
        }
      : null,
  });
  issues.push(...person.issues);
  return {
    year: input.year,
    final: !issues.some((issue) => issue.severity === 'block'),
    sources,
    excluded: view(year.excluded.map(excludedLine)),
    enterprise: null,
    declared: input.declaredIncome.map((item) => ({
      declared: true as const,
      kind: item.kind,
      amount: lei(parseMoney(item.amount, LEDGER_CURRENCY)),
      cassWithheld: lei(parseMoney(item.cassWithheld, LEDGER_CURRENCY)),
      taxSettled: item.taxSettled,
      description: maskCnpText(item.description, true),
      evidenceId: item.evidenceId,
    })),
    contributions: person.contributions,
    tax: person.tax,
    issues,
    parameters: [...rules.used.keys()].sort(),
  };
}

/**
 * The intellectual property declared that owes contributions: none of its CAS with salaries (art.
 * 150 alin. (2)), none of its CASS with salaries or a pension (art. 154 alin. (1) lit. h^1)),
 * whatever their amount. The profile says so only in part (`cass.exception` `salary` means at least
 * 6 minimum wages; `none` says there is no pension, unless a pension fact applied earlier in the
 * year, but not that there is no smaller salary): what it leaves open is asked, and until then the income counts and nothing is final.
 */
function intellectualProperty(
  input: FiscalRegisterInput,
  status: CasStatus | null,
  exception: string | null,
  pensionInYear: boolean,
) {
  const amount = input.declaredIncome
    .filter((item) => item.kind === 'intellectual_property')
    .reduce((sum, item) => sum + parseMoney(item.amount, LEDGER_CURRENCY), 0n);
  const issues: Issue[] = [];
  if (amount === 0n) return { cas: 0n, cass: 0n, issues };
  const stated = input.otherStatus;
  const facts = {
    salaries: exception === 'salary' ? true : null,
    pension:
      status === 'pensioner' || exception === 'pension'
        ? true
        : exception === 'none' && !pensionInYear
          ? false
          : null,
  };
  const salaries = facts.salaries ?? stated?.salaries ?? null;
  const pension = facts.pension ?? stated?.pension ?? null;
  if (
    stated &&
    ((facts.salaries !== null && facts.salaries !== stated.salaries) ||
      (facts.pension !== null && facts.pension !== stated.pension))
  )
    issues.push(
      block(
        'PIT_IP_STATUS',
        'Răspunsul despre salarii și pensie contrazice situația titularului din profil: corectați-l pe cel greșit.',
      ),
    );
  const exemptFromCas = Boolean(status && status !== 'liable');
  if (
    (salaries === null && !(exemptFromCas && pension)) ||
    (salaries === false && pension === null)
  )
    issues.push(
      block(
        'PIT_IP_STATUS',
        'Pentru veniturile din drepturi de proprietate intelectuală, indicați dacă titularul a avut în acest an salarii sau pensie, oricât de mici: cu salarii nu datorează CAS pe ele (art. 150 alin. (2)), iar cu salarii sau pensie nu datorează nici CASS (art. 154 alin. (1) lit. h^1)). Până la răspuns, contribuțiile sunt calculate ca și cum nu ar avea.',
      ),
    );
  else if (salaries || pension)
    issues.push(
      info(
        'PIT_IP_EXCLUDED',
        salaries
          ? 'Titularul are venituri din salarii: pentru drepturile de proprietate intelectuală nu datorează CAS (art. 150 alin. (2)) și nici CASS (art. 154 alin. (1) lit. h^1)). Legea nu spune dacă salariul trebuie să fi existat tot anul: dacă l-a avut numai o parte din an, confirmați cu expertul contabil.'
          : 'Titularul are venituri din pensii: pentru drepturile de proprietate intelectuală nu datorează CASS (art. 154 alin. (1) lit. h^1)). Legea nu spune dacă pensia trebuie să fi existat tot anul: dacă a început în cursul anului, confirmați cu expertul contabil.',
      ),
    );
  return { cas: salaries ? 0n : amount, cass: salaries || pension ? 0n : amount, issues };
}

/** A source of the register's result: its real-system part, its norm, or both. */
type SourceView = {
  sourceId: string;
  name: string;
  caen: string;
  place: string;
  county: string;
  method: 'sistem_real' | 'norma';
  realBasis: 'required' | 'option' | null;
  segments: Segment[];
  register: { year: number; rectification: boolean; source: string; rows: unknown[] };
  totals?: { gross: string; deductible: string; net: string; loss: string };
  losses?: {
    available: string;
    offset: string;
    recalculated: string;
    carried: { year: number; amount: string }[];
    expired: { year: number; amount: string }[];
  } | null;
  norm?: {
    norm: string;
    increasePercent: string | null;
    increaseCriterion: NormCriterion | null;
    reductionPercent: string | null;
    reductionCriterion: NormCriterion | null;
    increase: string;
    reduction: string;
    yearly: string;
    from: string;
    to: string;
    activeDays: number | null;
    interruptedDays: number | null;
    adjusted: string;
    tax: string;
  };
  normRegister?: { nr: string; element: string; value: string }[];
  [key: string]: unknown;
};

/** An amount no source takes, listed apart (assets, non-deductible items of shared accounts). */
const excludedLine = (part: SourcePart) => ({
  nature: part.nature,
  label: natureOf(part.nature)?.label ?? part.nature,
  bani: part.flow < 0n ? -part.flow : part.flow,
});

/**
 * A person's contributions and income tax for the year (art. 118, 148, 170, 174, 69^2): CAS and
 * CASS on the cumulated net incomes and norms, the share of each deducted from the real system's
 * recalculated net income, 10% on the taxable income and on each norm; and the CASS of the income
 * the person declares from outside the books (art. 170 alin. (2)–(3)), which also lifts the CASS
 * minimum of the independent income when due on at least 6 minimum wages (art. 174 alin. (7) lit.
 * b)).
 */
function personTax(
  params: YearParams,
  input: {
    realNet: bigint;
    recalculated: bigint;
    norms: bigint;
    /** The tax of each norm, added: every norm is its own subsection of the declaration. */
    normsTax: bigint;
    other: bigint;
    /** Counted for CAS with the independent income, never in its CASS (art. 170 alin. (1)–(2)). */
    intellectualProperty: bigint;
    status: CasStatus;
    option: boolean;
    chosen: bigint | null;
    exception: boolean;
    declared?: { rule: CassOtherRule; amount: bigint; withheld: bigint } | null;
  },
) {
  const cumulated = input.realNet + input.norms + input.other;
  const casCumulated = cumulated + input.intellectualProperty;
  const cas = casDue(
    { cumulated: casCumulated, status: input.status, option: input.option, chosen: input.chosen },
    {
      minimumWage: params.minimumWage,
      rate: params.casRate,
      rule: params.cas,
      rounding: params.rounding,
    },
  );
  const declared = input.declared
    ? cassOtherDue(
        { cumulated: input.declared.amount, withheld: input.declared.withheld },
        {
          minimumWage: params.minimumWage,
          rate: params.cassRate,
          rule: input.declared.rule,
          rounding: params.rounding,
        },
      )
    : null;
  const lifted = Boolean(
    declared && declared.base >= params.minimumWage * BigInt(params.cass.minimumWages),
  );
  const issues = [...cas.issues];
  if (lifted && !input.exception)
    issues.push(
      info(
        'CASS_EXCEPTION_DECLARED',
        'Veniturile declarate din afara registrelor datorează CASS la cel puțin 6 salarii minime: diferența până la CASS minimă pentru venitul din activități independente nu se datorează (art. 174 alin. (7) lit. b)).',
      ),
    );
  const cass = cassDue(
    { cumulated, exception: input.exception || lifted },
    {
      minimumWage: params.minimumWage,
      rate: params.cassRate,
      rule: params.cass,
      rounding: params.rounding,
    },
  );
  const deducted = deductibleContributions(
    {
      realNet: input.realNet,
      recalculated: input.recalculated,
      cas: { due: cas.due, cumulated: casCumulated },
      cass: { due: cass.due, minimumDifference: cass.minimumDifference, cumulated },
    },
    params.rounding,
  );
  const taxable = input.recalculated - deducted.cas - deducted.cass;
  const realTax = incomeTax(taxable, params.rate, params.rounding);
  return {
    issues,
    contributions: {
      minimumWage: lei(params.minimumWage),
      cumulated: lei(casCumulated),
      cas: {
        status: input.status,
        threshold: lei(cas.threshold),
        base: lei(cas.base),
        due: lei(cas.due),
        exempt: cas.exempt,
        deductible: lei(deducted.cas),
      },
      cass: {
        cumulated: lei(cumulated),
        base: lei(cass.base),
        cap: lei(cass.cap),
        due: lei(cass.due),
        minimumDifference: lei(cass.minimumDifference),
        deductible: lei(deducted.cass),
      },
      cassOther: declared && {
        declared: true as const,
        cumulated: lei(input.declared!.amount),
        band: declared.band,
        base: lei(declared.base),
        due: lei(declared.due),
        withheld: lei(input.declared!.withheld),
        plus: lei(declared.plus),
        minus: lei(declared.minus),
      },
    },
    tax: {
      recalculated: lei(input.recalculated),
      taxable: lei(taxable > 0n ? taxable : 0n),
      real: lei(realTax),
      norma: lei(input.normsTax),
      total: lei(realTax + input.normsTax),
    },
  };
}

/**
 * The family enterprise's members for an income year: the one agreement in force from the day the
 * activity starts in the year (`start`) to its end, complete (at least 2 members, quotas adding to
 * 100%, one representative). A change in the year or an incomplete agreement is a blocking issue,
 * and so null.
 */
async function enterpriseYear(
  tx: Transaction,
  companyId: string,
  start: string,
  end: string,
  issues: Issue[],
) {
  const inYear = agreementsIn(await agreements(tx, companyId), start, end);
  if (!inYear.length) {
    issues.push(
      block(
        'PIT_IF_MEMBERS',
        'Înregistrați membrii întreprinderii familiale, cu cotele și reprezentantul din acordul de constituire.',
      ),
    );
    return null;
  }
  if (inYear.length > 1 || inYear[0]!.effectiveFrom > start) {
    issues.push(
      block(
        'PIT_IF_MEMBERS_CHANGE',
        inYear.length > 1
          ? 'Acordul întreprinderii familiale s-a schimbat în cursul anului: distribuirea venitului pe perioade nu este încă disponibilă.'
          : `Activitatea începe la ${roDate(start)}, iar acordul de constituire se aplică din ${roDate(inYear[0]!.effectiveFrom)}: membrii nu sunt cunoscuți pentru tot anul.`,
      ),
    );
    if (inYear.length > 1) return null;
  }
  const [agreement] = inYear;
  const total = agreement!.members.reduce((sum, member) => sum + member.quotaBp, 0);
  if (
    agreement!.members.length < 2 ||
    total !== 10_000 ||
    agreement!.members.filter((member) => member.representative).length !== 1
  ) {
    issues.push(
      block(
        'PIT_IF_MEMBERS_INCOMPLETE',
        `Acordul în vigoare are ${agreement!.members.length} membri și cote de ${quotaText(total)}%: sunt necesari cel puțin 2 membri, cote de 100% și un reprezentant.`,
      ),
    );
    return null;
  }
  const names = new Map(
    (
      await tx
        .select({ id: parties.id, name: parties.name })
        .from(parties)
        .where(
          and(
            eq(parties.companyId, companyId),
            inArray(
              parties.id,
              agreement!.members.map((member) => member.partyId),
            ),
          ),
        )
    ).map((row) => [row.id, row.name]),
  );
  return {
    ...agreement!,
    members: agreement!.members.map((member) => ({
      ...member,
      name: names.get(member.partyId) ?? '',
    })),
  };
}

/** The net income or the loss in whole lei, distributed by the members' quotas. */
function distribute(
  members: readonly { quotaBp: number }[],
  totals: { net: string; loss: string },
) {
  const quotas = members.map((member) => member.quotaBp);
  return {
    net: distributeByQuota(parseMoney(totals.net, LEDGER_CURRENCY), quotas),
    loss: distributeByQuota(parseMoney(totals.loss, LEDGER_CURRENCY), quotas),
  };
}

export const memberStatusInput = memberStatusFact;

/**
 * A family enterprise member's year: the net income or loss distributed to them by quota from
 * the enterprise's register (art. 125 alin. (5)), their own losses carried (those declared before
 * the books, then their shares of the books' earlier years: art. 118 alin. (5), losses are
 * personal), and their contributions and tax on it, from the member's own situation. Only the
 * enterprise's income counts: a member's other income is declared with it and refused here.
 */
export async function memberYear(
  tx: Transaction,
  companyId: string,
  given: FiscalRegisterInput,
  rules: RuleContext,
  partyId: string,
  member: z.infer<typeof memberStatusInput>,
  facts?: Stated,
) {
  const stated = facts ?? (await statedFacts(tx, companyId));
  const { input, losses: statedLosses } = withStated(given, stated, 'if', partyId);
  const register = await fiscalRegister(tx, companyId, input, rules, stated);
  const issues: Issue[] = [
    ...register.issues,
    ...(await statedLossIssues(tx, companyId, partyId, statedLosses)),
  ];
  const members = register.enterprise?.members ?? [];
  const index = members.findIndex((item) => item.partyId === partyId);
  const share = members[index];
  const [source] = register.sources;
  if (register.enterprise && index < 0)
    issues.push(
      block(
        'PIT_IF_MEMBER',
        'Persoana nu este membru al întreprinderii familiale în acordul în vigoare în anul declarat.',
      ),
    );
  if (!share?.net || !share.loss || !source?.totals) return { register, share: null, issues };

  const params = yearParams(rules, input.year);
  const net = parseMoney(share.net, LEDGER_CURRENCY);
  const loss = parseMoney(share.loss, LEDGER_CURRENCY);
  // The member's losses: declared before the books, then their shares of the earlier years.
  const versions = (await sourceVersions(tx, companyId)).get(source.sourceId)!;
  const ofYear = memberShare(await agreements(tx, companyId), partyId, issues);
  const opening = openingVintages(input, source.sourceId);
  const earlier = await earlierLosses(
    tx,
    companyId,
    rules,
    versionAt(versions, `${input.year}-12-31`) ?? versions[0]!,
    input.year,
    input.eurAnnualRate?.rate ?? null,
    null,
    opening,
    ofYear,
    stated,
  );
  issues.push(...earlier.issues);
  const losses = offsetLosses(input.year, net, earlier.vintages, params.loss, params.rounding);
  const carried = [...losses.remaining, ...(loss ? [{ year: input.year, bani: loss }] : [])];
  const current = versionAt(versions, `${input.year}-12-31`) ?? versions[0]!;
  issues.push(...endedLosses(current, input.year, { remaining: carried, expired: losses.expired }));
  const person = personTax(params, {
    realNet: net,
    recalculated: losses.recalculated,
    norms: 0n,
    normsTax: 0n,
    other: 0n,
    intellectualProperty: 0n,
    status: member.casStatus,
    option: member.casOption,
    chosen: member.casIncome ? parseMoney(member.casIncome, LEDGER_CURRENCY) : null,
    exception: member.cassException !== 'none',
  });
  issues.push(...person.issues);
  return {
    register,
    share: {
      partyId,
      quota: share.quota,
      net,
      loss,
      losses: {
        available: lei(losses.available),
        offset: lei(losses.offset),
        recalculated: lei(losses.recalculated),
        carried: lossesView(carried),
        expired: losses.expired.map((item) => ({ year: item.year, amount: lei(item.bani) })),
      },
      contributions: person.contributions,
      tax: person.tax,
    },
    issues,
  };
}

/** On single-entry books a month closes once every receipt and payment has a nature. */
export const pitChecks = (
  rules: (tx: Transaction, companyId: string) => Promise<RuleContext>,
): CloseCheck[] => [
  {
    id: 'pfa.natures',
    async run(tx, companyId, month) {
      const end = monthEnd(month as Month);
      const { loaded } = await loadState(tx, companyId, { profile: true });
      if (booksSystemOf(loaded.profile, end) !== 'single') return [];
      let catalogue: NatureCatalogue;
      try {
        catalogue = (await rules(tx, companyId)).param<NatureCatalogue>(
          'ro.pit.natures',
          'fiscal_year_start',
          `${month.slice(0, 4)}-01-01` as LocalDate,
        );
      } catch (error) {
        if (!(error instanceof RuleGapError)) throw error;
        return [{ code: 'RULE_GAP', severity: 'block', message: error.message }];
      }
      const ledger = await loadTreasuryLedger(tx, companyId, `${month}-01`, end);
      const missing = journalRows({ ...ledger, catalogue }).filter((row) =>
        row.parts.some((part) => !natureOf(part.nature)),
      );
      return missing.length
        ? [
            {
              code: 'PFA_NATURE_MISSING',
              severity: 'block' as const,
              message: `${missing.length} încasări sau plăți din ${month} nu au o natură în Registrul-jurnal de încasări și plăți: clasificați conturile sau facturile lor.`,
              count: missing.length,
              items: [...new Set(missing.map((row) => row.entryId))].slice(0, 20),
            },
          ]
        : [];
    },
  },
];
