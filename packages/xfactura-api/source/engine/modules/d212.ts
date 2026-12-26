import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { DomainError } from 'xfactura-core/errors';
import { hashOf } from 'xfactura-core/hash';
import { profileAt, type ReadSetEntry } from 'xfactura-core/kernel';
import { formatMoney, LEDGER_CURRENCY, parseMoney } from 'xfactura-core/money';
import {
  checkD212,
  d212Format,
  writeD212,
  type D212,
  type D212Activity,
  type D212Norm,
  type NormCriterion,
} from 'xfactura-core/ro/declarations/d212';
import { entityFormOf } from 'xfactura-core/ro/entity';
import { dueInLei, percentOf, type CassOptionRule, type Rounding } from 'xfactura-core/ro/pit';
import { RuleGapError, type RuleContext } from 'xfactura-core/rules';
import type { LocalDate } from 'xfactura-core/time';
import type { Transaction } from '../db/database';
import { enterpriseMembers, incomeSources, parties, partyCnps } from '../db/schema';
import { loadState } from '../kernel/state';
import { returnFormats, type ReturnFormats } from 'xfactura-core/ro/declarations/formats';
import { verifiedFormat, type DeclarationKind, type DeclarationProblem } from './declarations';
import { holderDetails } from 'xfactura-core/ro/pit';
import { holderOf, pitInputs } from '../kernel/pit-marks';
import { Sealer } from './payroll';
import {
  carriedFilings,
  fiscalRegister,
  fiscalRegisterInput,
  memberStatusInput,
  memberYear,
} from './pit';

const always = '1900-01-01';

export const d212Options = z
  .object({
    /** The holder of the PFA or II: an individual partner whose CNP is recorded, sealed
     * (parties.recordCnp). */
    holderPartyId: z.uuid(),
    /** The holder as the return names them; by default as they were stated (`pit.holder`). */
    taxpayer: holderDetails.optional(),
    /** The account for refunds (cont_bancar). */
    iban: z.string().trim().min(15).max(34).optional(),
    /** What the fiscal register needs besides the books (pfa.fiscalRegister, without the year). */
    register: fiscalRegisterInput.omit({ year: true }).default({
      openingLosses: [],
      adjustments: [],
      norms: [],
      previousGross: [],
      declaredIncome: [],
    }),
    /** Chapter II: the option to pay CASS in the filing year (art. 180), after a loss (B) or a
     * zero net income (C) in the income year. */
    cassOption: z
      .object({ situation: z.enum(['B', 'C']) })
      .strict()
      .optional(),
    /** A rectifying return (with `supersedesId`): the chapters it rectifies, written in full. */
    rectifies: z.enum(['income', 'option', 'both']).optional(),
    /** A family enterprise's member (the holder): their own situation for CAS and CASS, which the
     * enterprise's profile does not hold. */
    member: memberStatusInput.optional(),
    /** A family enterprise's member: the acord de constituire as registered with the fiscal body
     * (the association contract of rd. 7), number and date. */
    association: z
      .object({ number: z.string().trim().min(1).max(50), date: z.iso.date() })
      .strict()
      .optional(),
  })
  .strict();
export type D212Options = z.infer<typeof d212Options>;

/** The income sources, every version: a new or changed source makes a prepared return stale. */
async function sourceRows(tx: Transaction, companyId: string) {
  return tx
    .select()
    .from(incomeSources)
    .where(eq(incomeSources.companyId, companyId))
    .orderBy(asc(incomeSources.sourceId), asc(incomeSources.seq));
}

/** Whose return it is and what it was told of the earlier years' losses: which filings of those
 * years it reads. */
interface Carried {
  partyId: string | null;
  told: { sourceId: string; year: number }[];
}
/** What a prepared return's summary keeps for its inputs to be read again. */
interface KeptInputs {
  member?: { partyId: string } | null;
  register?: { told?: Carried['told'] };
  filings?: ReadSetEntry[];
}
/** The entries of a read set that are filed returns of earlier years. */
const filingOf = /^d212-filed\/(\d{4})$/;
const isFiling = (entry: ReadSetEntry) => filingOf.test(entry.id);

async function inputsOf(tx: Transaction, companyId: string, year: string, carried: Carried) {
  // Every line up to the year's end (losses come from the earlier years), the profile, the
  // asset register for fiscal depreciation, the income sources, and what people stated.
  const { readSet } = await loadState(tx, companyId, {
    profile: true,
    assets: true,
    turnover: [
      {
        prefixes: ['1', '2', '3', '4', '5', '6', '7', '8', '9'],
        from: always as LocalDate,
        to: `${year}-12-31` as LocalDate,
      },
    ],
  });
  const sources = await sourceRows(tx, companyId);
  const members = await tx
    .select()
    .from(enterpriseMembers)
    .where(eq(enterpriseMembers.companyId, companyId))
    .orderBy(asc(enterpriseMembers.version), asc(enterpriseMembers.position));
  const inputs: ReadSetEntry[] = [
    ...readSet,
    { kind: 'profile', id: 'income-sources', version: hashOf(sources) },
    { kind: 'profile', id: 'enterprise-members', version: hashOf(members) },
    ...(await pitInputs(tx, companyId, year)),
    // The earlier years' filed returns, whose losses it carries.
    ...(await carriedFilings(tx, companyId, Number(year), carried.partyId, carried.told)).map(
      (item): ReadSetEntry => ({
        kind: 'profile',
        id: `d212-filed/${item.year}`,
        version: item.version,
      }),
    ),
  ];
  return inputs;
}

/** The income declared from outside the books, as the messages name it. */
const declaredIncomeNames = {
  rent: 'cedarea folosinței bunurilor',
  investment: 'investiții',
  dividends: 'dividende',
  intellectual_property: 'drepturi de proprietate intelectuală',
};

/** The register's issues that a return cannot leave open: the owner's status for CAS and CASS
 * decides what is due, and the register assumes it when unstated. */
const statusIssues = new Set(['CAS_STATUS_UNSTATED', 'CASS_EXCEPTION_UNSTATED']);

/**
 * The Declarația unică (D212) for an income year of a PFA's or an II's holder, or of a family
 * enterprise's member, from the fiscal register (pfa.fiscalRegister) and the profile; what the
 * books do not hold (the holder's identity, domicile and account, the CASS option, a member's own
 * situation for CAS and CASS and the registered association contract) comes from the options. Each
 * source of independent income in the books is a subsection: in the real system (cap11), or on a
 * norm (cap12, the place's norm and coefficients as the preparer gave them with the DGRFP's
 * publication). A member declares the net income or loss the enterprise distributed to them (art.
 * 122 alin. (4)), with their own losses carried and their own CAS and CASS. Income the person
 * declares from outside the books (rent, investments, dividends) is written, marked as declared in
 * the summary, only for its CASS (Section 3.2.2, web form). Refused, never guessed: other
 * independent income outside these books (`otherIncome`), declared income whose tax is not final
 * at source, a change of form in the year, a change of method within the year (computed by the
 * register; its presentation in the form is open), and an enterprise's members on a norm. The CNP
 * is opened from its seal for the XML only.
 *
 * The income of 2024 is written in ANAF's structure D212_A1.0.3 and validated by DUKIntegrator
 * (J13.0.1); the income of 2025 in the web form's structure, for which ANAF publishes no
 * validator (`officialValidation` false): such a return stops at `prepared`. The income of 2026
 * has no structure yet (`FORMAT_GAP`): ANAF had published none on 4 November 2026, and the
 * format registry verifies D212 through the income of 2025.
 */
export function d212Declaration(
  secret: string,
  rules: (tx: Transaction, companyId: string) => Promise<RuleContext>,
  formats: ReturnFormats = returnFormats,
): DeclarationKind {
  const sealer = new Sealer(secret);
  return {
    kind: 'D212',
    description:
      'Declarație unică privind impozitul pe venit și contribuțiile sociale datorate de persoanele fizice (D212)',
    tax: null,
    period: z.string().regex(/^\d{4}$/),
    format: (year) =>
      verifiedFormat(formats, 'D212', year, () => {
        const format = d212Format(Number(year));
        return format ? `D212 ${format.namespace} an_r ${format.anR} (${format.structure})` : null;
      }),
    officialValidation: (year) => d212Format(Number(year))?.validator !== null,
    options: d212Options,
    inputs: (tx, companyId, year, summary) => {
      const kept = (summary ?? {}) as unknown as KeptInputs;
      return inputsOf(tx, companyId, year, {
        partyId: kept.member?.partyId ?? null,
        told: kept.register?.told ?? [],
      });
    },
    changed: (inputs, summary) => {
      const then = ((summary ?? {}) as unknown as KeptInputs).filings ?? [];
      const now = inputs.filter(isFiling);
      const version = (list: readonly ReadSetEntry[], id: string) =>
        list.find((entry) => entry.id === id)?.version;
      const years = [...new Set([...then, ...now].map((entry) => entry.id))]
        .filter((id) => version(then, id) !== version(now, id))
        .map((id) => filingOf.exec(id)![1]!)
        .sort();
      return years.length
        ? {
            message: `Depunerea declarației unice pe ${years.join(', ')}, din care se reportează pierderea, a fost înregistrată sau corectată după pregătire`,
            without: [...inputs.filter((entry) => !isFiling(entry)), ...then],
          }
        : null;
    },
    async prepare(tx, companyId, year, raw) {
      const options = d212Options.parse(raw);
      const income = Number(year);
      const format = d212Format(income)!;
      const problems: DeclarationProblem[] = [];
      const told = options.register.openingLosses.map((item) => ({
        sourceId: item.sourceId,
        year: item.year,
      }));
      const { loaded } = await loadState(tx, companyId, { profile: true });
      const form = entityFormOf(loaded.profile, `${year}-12-31` as LocalDate);
      const inputs = await inputsOf(tx, companyId, year, {
        partyId: form === 'if' ? options.holderPartyId : null,
        told,
      });
      const fail = () => ({ xml: '', inputs, problems, summary: null });
      /** A register amount in whole lei: the declaration has no bani. */
      const lei = (amount: string, what: string) => {
        const bani = parseMoney(amount, LEDGER_CURRENCY);
        if (bani % 100n !== 0n)
          problems.push({
            code: 'D212_BANI',
            message: `${what} (${amount} lei) are subdiviziuni de leu: declarația are sume în lei întregi.`,
          });
        return Number(bani / 100n);
      };
      const start = `${year}-01-01` as LocalDate;
      const end = `${year}-12-31` as LocalDate;

      // Who files: a PFA's or an II's holder, or a family enterprise's member, the same form all
      // year.
      if (form !== 'pfa' && form !== 'ii' && form !== 'if')
        problems.push({
          code: 'D212_FORM',
          message:
            'Declarația unică se pregătește pentru titularul unei PFA sau II, ori pentru un membru al unei întreprinderi familiale (entity.form).',
        });
      // A change is a form recorded during the year after another one: the first form recorded
      // (a PFA registered in March) starts the activity, it does not change it.
      const formBefore = (date: string) =>
        loaded.profile
          .filter((fact) => fact.axis === 'entity.form' && fact.effectiveFrom < date)
          .at(-1);
      if (
        loaded.profile.some((fact) => {
          if (
            fact.axis !== 'entity.form' ||
            fact.effectiveFrom <= start ||
            fact.effectiveFrom > end
          )
            return false;
          const before = formBefore(fact.effectiveFrom);
          return before !== undefined && before.value !== fact.value;
        })
      )
        problems.push({
          code: 'D212_FORM_CHANGE',
          message: `Forma de exercitare s-a schimbat în ${year}: venitul net se stabilește pe perioade (instrucțiuni pct. 3.5.14), ceea ce nu este încă disponibil.`,
        });
      if (options.register.otherIncome)
        problems.push({
          code: 'D212_OTHER_INCOME',
          message:
            'Veniturile din afara acestor registre se declară în aceeași declarație, cu sursele lor; D212 se pregătește aici numai pentru venitul din registre.',
        });
      const member = form === 'if' ? options.member : undefined;
      if (form === 'if' && !options.member)
        problems.push({
          code: 'D212_MEMBER',
          message:
            'Indicați situația membrului față de CAS și CASS (member): profilul întreprinderii familiale nu o cuprinde, fiecare membru o are pe a sa.',
        });
      if (form === 'if' && !options.association)
        problems.push({
          code: 'D212_ASSOCIATION',
          message:
            'Indicați numărul și data sub care acordul de constituire (contractul de asociere) a fost înregistrat la organul fiscal (rd. 7).',
        });
      const taxpayer = options.taxpayer ?? (form === 'if' ? null : await holderOf(tx, companyId));
      if (!taxpayer) {
        problems.push({
          code: 'D212_HOLDER',
          message:
            'Indicați numele și domiciliul fiscal ale persoanei care depune declarația sau răspundeți la întrebarea despre titular.',
        });
        return fail();
      }
      if (problems.length) return fail();

      // The year's fiscal register, and for a member their share of it: the figures declared.
      const registerInput = { ...options.register, year: income };
      let register: Awaited<ReturnType<typeof fiscalRegister>>;
      let share: Awaited<ReturnType<typeof memberYear>>['share'] = null;
      let issues: Awaited<ReturnType<typeof fiscalRegister>>['issues'];
      try {
        const context = await rules(tx, companyId);
        if (member) {
          const result = await memberYear(
            tx,
            companyId,
            registerInput,
            context,
            options.holderPartyId,
            member,
          );
          ({ register, share, issues } = result);
        } else {
          register = await fiscalRegister(tx, companyId, registerInput, context);
          issues = register.issues;
        }
      } catch (error) {
        if (!(error instanceof DomainError)) throw error;
        problems.push({ code: error.code, message: error.message });
        return fail();
      }
      for (const issue of issues)
        if (issue.severity === 'block' || statusIssues.has(issue.code))
          problems.push({ code: issue.code, message: issue.message });
      const sources = register.sources;
      if (!sources.length || (member && sources.length !== 1))
        problems.push({
          code: 'D212_SOURCE',
          message: member
            ? 'Membrul unei întreprinderi familiale declară aici venitul distribuit dintr-o singură sursă.'
            : 'Nu există o sursă de venit din activități independente în anul declarat.',
        });
      else if (member && sources[0]!.norm)
        problems.push({
          code: 'D212_IF_NORMA',
          message:
            'Membrii unei întreprinderi familiale impuse pe bază de normă declară fiecare norma proprie, cu coeficienții săi (art. 69 alin. (3), norme pct. 8 alin. (5)); dacă norma membrului este norma întreagă a activității sau partea lui este o întrebare pentru expertul contabil: nu este încă disponibilă.',
        });
      for (const source of sources)
        if (source.norm && source.totals)
          problems.push({
            code: 'D212_METHOD_CHANGE',
            message: `${source.name}: norma până la ${source.norm.to} și sistemul real de la ${source.segments.at(-1)!.from} (norme pct. 8 alin. (13)) sunt calculate în registru; cum se declară cele două perioade ale aceleiași surse în D212 nu este încă stabilit (întrebare pentru expertul contabil).`,
          });
      // Income declared from outside the books: only its CASS (Section 3.2.2) is written; one whose
      // income tax is not final at source would need its own subsection, which is not written.
      const declaredIncome = register.declared;
      if (declaredIncome.some((item) => item.kind === 'intellectual_property'))
        problems.push({
          code: 'D212_INTELLECTUAL_PROPERTY',
          message:
            'Veniturile din drepturi de proprietate intelectuală au subsecțiunea lor în declarație, pe care aplicația nu o scrie; declarația se depune din formularul ANAF. Dacă impozitul lor a fost reținut integral la sursă și nu datorați CAS sau CASS pentru ele, este posibil să nu trebuiască înscrise în declarație: verificați cu expertul contabil și, în acest caz, scoateți-le din veniturile declarate.',
        });
      for (const item of declaredIncome.filter((entry) => !entry.taxSettled))
        problems.push({
          code: 'D212_DECLARED_TAX',
          message: `${item.description}: impozitul acestui venit (${declaredIncomeNames[item.kind]}) se stabilește în propria subsecțiune a declarației, pe care aplicația nu o scrie; declarația se depune pentru el din formularul ANAF.`,
        });
      const contributions = share ? share.contributions : register.contributions;
      const tax = share ? share.tax : register.tax;
      if (problems.length || !contributions || !tax) return fail();
      if (
        sources.some((source) =>
          source.norm ? false : !(share || (source.totals && source.losses)),
        )
      )
        return fail();

      // Each source's activity data in force at the year's end.
      const rows = await sourceRows(tx, companyId);
      const dataOf = (sourceId: string) => {
        const activity = rows
          .filter((row) => row.sourceId === sourceId && row.effectiveFrom <= end)
          .at(-1)!;
        if (!activity.authorizationNumber || !activity.authorizationDate)
          problems.push({
            code: 'D212_AUTHORIZATION',
            message: `${activity.name}: înregistrați numărul și data documentului de autorizare (pfa.sources.record).`,
          });
        const dates = {
          ...(activity.startedOn >= start ? { startedOn: activity.startedOn } : {}),
          ...(activity.endedOn && activity.endedOn <= end ? { endedOn: activity.endedOn } : {}),
          ...(activity.suspendedFrom &&
          activity.suspendedFrom >= start &&
          activity.suspendedFrom <= end
            ? { suspendedOn: activity.suspendedFrom }
            : {}),
        };
        return {
          activity,
          place: {
            caen: activity.caen,
            seat: activity.place,
            authorization: {
              number: activity.authorizationNumber ?? '',
              date: activity.authorizationDate ?? '',
            },
            ...dates,
          },
        };
      };

      // The holder's CNP, opened from its seal.
      const [holder] = await tx
        .select()
        .from(parties)
        .where(and(eq(parties.companyId, companyId), eq(parties.id, options.holderPartyId)));
      const [seal] = holder
        ? await tx
            .select({ cnpSealed: partyCnps.cnpSealed })
            .from(partyCnps)
            .where(and(eq(partyCnps.companyId, companyId), eq(partyCnps.partyId, holder.id)))
        : [];
      if (holder?.kind !== 'ro_individual' || !seal)
        problems.push({
          code: 'D212_CNP',
          message:
            'Indicați titularul ca partener persoană fizică, cu CNP-ul înregistrat (parties.recordCnp).',
        });

      // The declared net income and loss: the sources' net incomes and norms, cumulated, and
      // their losses; or the member's share.
      const declared = share
        ? {
            net: formatMoney(share.net, LEDGER_CURRENCY),
            loss: formatMoney(share.loss, LEDGER_CURRENCY),
          }
        : {
            net: formatMoney(
              sources.reduce(
                (sum, source) =>
                  sum +
                  parseMoney(source.totals?.net ?? '0', LEDGER_CURRENCY) +
                  parseMoney(source.norm?.adjusted ?? '0', LEDGER_CURRENCY),
                0n,
              ),
              LEDGER_CURRENCY,
            ),
            loss: formatMoney(
              sources.reduce(
                (sum, source) => sum + parseMoney(source.totals?.loss ?? '0', LEDGER_CURRENCY),
                0n,
              ),
              LEDGER_CURRENCY,
            ),
          };

      // Chapter II: the CASS of the option, on the filing year's minimum wage.
      let cassOption: D212['cassOption'];
      if (options.cassOption) {
        const net = lei(declared.net, 'Venitul net');
        const loss = lei(declared.loss, 'Pierderea');
        const situation = options.cassOption.situation;
        if (situation === 'B' ? loss === 0 : net !== 0 || loss !== 0)
          problems.push({
            code: 'D212_CASS_OPTION',
            message:
              situation === 'B'
                ? `Situația B (pierdere fiscală în anul anterior) cere o pierdere în ${year}.`
                : `Situația C (venit net anual zero în anul anterior) cere un venit net zero în ${year}.`,
          });
        // Art. 180 alin. (2): the option's wages at the minimum wage of 1 January of the year
        // opted for, the filing year.
        try {
          const context = await rules(tx, companyId);
          const at = `${format.anR}-01-01` as LocalDate;
          const wage = context.param<string>('ro.min_wage.contributions', 'fiscal_year_start', at);
          const rule = context.param<CassOptionRule>('ro.cass.option', 'fiscal_year_start', at);
          const rate = context.param<string>('ro.cass.rate', 'fiscal_year_start', at);
          const rounding = context.param<Rounding['amount']>(
            'ro.declaration.rounding',
            'reporting_period_start',
            at,
          );
          const base = parseMoney(wage, LEDGER_CURRENCY) * BigInt(rule.baseWages);
          cassOption = {
            situation,
            base: lei(formatMoney(base, LEDGER_CURRENCY), 'Baza CASS a opțiunii'),
            due: lei(
              formatMoney(dueInLei(percentOf(base, rate), rounding), LEDGER_CURRENCY),
              'CASS datorată prin opțiune',
            ),
          };
        } catch (error) {
          if (!(error instanceof RuleGapError)) throw error;
          problems.push({ code: 'RULE_GAP', message: error.message });
        }
      }

      // Each source: in the real system (Subsection 1), or on a norm (Subsection 2), whose
      // coefficients need their criteria.
      const activities: D212Activity[] = [];
      const norms: D212Norm[] = [];
      for (const source of sources) {
        const { place } = dataOf(source.sourceId);
        const normData = source.norm;
        if (normData) {
          const coefficient = (
            percent: string | null,
            criterion: NormCriterion | null,
            label: string,
          ) => {
            if (percent === null) return undefined;
            if (criterion === null) {
              problems.push({
                code: 'D212_NORMA_CRITERION',
                message: `Indicați criteriul (01–13) din care vine coeficientul de ${label} (increaseCriterion, reductionCriterion).`,
              });
              return undefined;
            }
            return { percent, criterion };
          };
          const increase = coefficient(
            normData.increasePercent,
            normData.increaseCriterion,
            'majorare',
          );
          const reduction = coefficient(
            normData.reductionPercent,
            normData.reductionCriterion,
            'reducere',
          );
          norms.push({
            association: false,
            ...place,
            ...(normData.activeDays !== null ? { activeDays: normData.activeDays } : {}),
            ...(normData.interruptedDays !== null
              ? { interruptedDays: normData.interruptedDays }
              : {}),
            norm: lei(normData.norm, 'Norma de venit'),
            ...(increase ? { increase } : {}),
            ...(reduction ? { reduction } : {}),
            adjusted: lei(normData.yearly, 'Norma ajustată'),
            net: lei(normData.adjusted, 'Venitul net anual din normă'),
            tax: lei(normData.tax, 'Impozitul pe normă'),
          });
        } else if (share)
          activities.push({
            ...place,
            association: {
              number: options.association!.number,
              date: options.association!.date,
              net: lei(declared.net, 'Venitul net distribuit'),
              loss: lei(declared.loss, 'Pierderea distribuită'),
            },
            carriedLosses: lei(share.losses.available, 'Pierderile reportate'),
            offsetLoss: lei(share.losses.offset, 'Pierderea compensată'),
          });
        else
          activities.push({
            ...place,
            gross: lei(source.totals!.gross, 'Venitul brut'),
            deductible: lei(source.totals!.deductible, 'Cheltuielile deductibile'),
            carriedLosses: lei(source.losses!.available, 'Pierderile reportate'),
            offsetLoss: lei(source.losses!.offset, 'Pierderea compensată'),
          });
      }
      // Section 3.2.2: what the person declared, as declared.
      const other = !share && register.contributions?.cassOther;
      const cassOther =
        other && declaredIncome.length
          ? {
              rent: lei(
                formatMoney(
                  declaredIncome
                    .filter((item) => item.kind === 'rent')
                    .reduce((sum, item) => sum + parseMoney(item.amount, LEDGER_CURRENCY), 0n),
                  LEDGER_CURRENCY,
                ),
                'Venitul declarat din cedarea folosinței bunurilor',
              ),
              investment: lei(
                formatMoney(
                  declaredIncome
                    .filter((item) => item.kind !== 'rent')
                    .reduce((sum, item) => sum + parseMoney(item.amount, LEDGER_CURRENCY), 0n),
                  LEDGER_CURRENCY,
                ),
                'Venitul declarat din investiții',
              ),
              base: lei(other.base, 'Baza CASS a veniturilor declarate'),
              due: lei(other.due, 'CASS pe veniturile declarate'),
              withheld: lei(other.withheld, 'CASS reținută pe veniturile declarate'),
            }
          : undefined;
      if (problems.length) return fail();

      const casDue = lei(contributions.cas.due, 'CAS datorată');
      const cassDue = lei(contributions.cass.due, 'CASS datorată');
      const model: D212 = {
        year: income,
        rectifies: {
          income: options.rectifies === 'income' || options.rectifies === 'both',
          option: options.rectifies === 'option' || options.rectifies === 'both',
        },
        taxpayer: {
          cnp: sealer.open(companyId, seal!.cnpSealed),
          lastName: taxpayer.lastName,
          ...(taxpayer.initial ? { initial: taxpayer.initial } : {}),
          firstName: taxpayer.firstName,
          address: taxpayer.address,
          ...(taxpayer.phone ? { phone: taxpayer.phone } : {}),
          ...(taxpayer.email ? { email: taxpayer.email } : {}),
          ...(options.iban ? { iban: options.iban } : {}),
        },
        ...(activities.length ? { activity: activities[0]! } : {}),
        ...(activities.length > 1 ? { activities: activities.slice(1) } : {}),
        ...(norms.length ? { norm: norms[0]! } : {}),
        ...(norms.length > 1 ? { norms: norms.slice(1) } : {}),
        ...(cassOther ? { cassOther } : {}),
        casStatus: contributions.cas.status,
        cas: casDue > 0 ? { base: lei(contributions.cas.base, 'Baza CAS'), due: casDue } : null,
        // The fact, or the income declared from outside the books owing CASS on at least 6 wages
        // (art. 174 alin. (7) lit. b), the register's CASS_EXCEPTION_DECLARED).
        cassException: member
          ? member.cassException !== 'none'
          : (profileAt(loaded, 'cass.exception', end) ?? 'none') !== 'none' ||
            issues.some((issue) => issue.code === 'CASS_EXCEPTION_DECLARED'),
        cass:
          cassDue > 0
            ? {
                base: lei(contributions.cass.base, 'Baza CASS'),
                due: cassDue,
                minimumDifference: lei(
                  contributions.cass.minimumDifference,
                  'Diferența până la CASS minimă',
                ),
              }
            : null,
        tax: {
          deductibleCas: lei(contributions.cas.deductible, 'CAS deductibilă'),
          deductibleCass: lei(contributions.cass.deductible, 'CASS deductibilă'),
          due: lei(tax.real, 'Impozitul'),
        },
        ...(cassOption ? { cassOption } : {}),
      };
      if (problems.length) return fail();
      const checks = checkD212(model);
      problems.push(
        ...checks
          .filter((check) => check.severity === 'error')
          .map(({ code, message }) => ({ code, message })),
      );
      return {
        xml: problems.length ? '' : writeD212(model),
        inputs,
        problems,
        summary: {
          year,
          anR: format.anR,
          structure: format.structure,
          validator: format.validator,
          sources: sources.map((source) => ({
            sourceId: source.sourceId,
            name: source.name,
            method: source.norm ? 'norma' : 'sistem_real',
            net: source.totals?.net ?? null,
            loss: source.totals?.loss ?? null,
          })),
          // What the register was computed with besides the books, so that the years after it read
          // what this return declared (`filedReturns`).
          register: {
            adjustments: options.register.adjustments.map(({ sourceId, kind, amount }) => ({
              sourceId,
              kind,
              amount,
            })),
            attribution: options.register.attribution ?? null,
            eurRate: options.register.eurAnnualRate?.rate ?? null,
            told,
          },
          filings: inputs.filter(isFiling).map(({ kind, id, version }) => ({ kind, id, version })),
          declared: declaredIncome,
          member: share ? { partyId: share.partyId, quota: share.quota } : null,
          net: declared.net,
          loss: declared.loss,
          cas: contributions.cas.due,
          cass: contributions.cass.due,
          tax: tax.total,
          cassOption: cassOption ? String(cassOption.due) : null,
          warnings: checks
            .filter((check) => check.severity === 'warning')
            .map(({ code, message }) => ({ code, message })),
          notes: issues
            .filter((issue) => issue.severity !== 'block' && !statusIssues.has(issue.code))
            .map(({ code, message }) => ({ code, message })),
        },
      };
    },
  };
}
