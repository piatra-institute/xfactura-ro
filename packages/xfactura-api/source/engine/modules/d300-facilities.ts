import { and, eq, inArray } from 'drizzle-orm';
import { hashOf } from 'xfactura-core/hash';
import type { Loaded, ReadSetEntry } from 'xfactura-core/kernel';
import type { D300InputElement } from 'xfactura-core/ro/declarations/d300';
import {
  asksConfirmation,
  carriedFacilities,
  carriedInstruction,
  facilityBegan,
  isProceedings,
  leiInWords,
  theLei,
  negativeLeftOutFrom,
  type CarriedFacility,
  type VatCarriedAnswer,
} from 'xfactura-core/ro/declarations/questions';
import { roDate } from 'xfactura-core/ro/taxaccount';
import { vatPeriodEnd } from 'xfactura-core/ro/treatments/vat-settlement';
import { addMonths, type LocalDate, type Month } from 'xfactura-core/time';
import type { Transaction } from '../db/database';
import { questionAnswers, questions } from '../db/schema';
import {
  carriedAfterAll,
  confirmationDays,
  isFiled,
  standingVatReturns,
  type VatReturnSummary,
} from '../kernel/vat-returns';
import { periodName } from '../kernel/work-names';
import type { DeclarationProblem } from './declarations';
import { standing } from './questions';

/*
 * The previous return's balances under a payment facility or insolvency (OPANAF nr. 174/2026,
 * anexa nr. 2, rd. 38 and rd. 41), or in a procedure that prevents insolvency (Codul de procedură
 * fiscală, art. 167 alin. (13)). The company fact `tax.facilities` says that such a state began and
 * when; how much of the balance it covers, or when a restructuring was confirmed, only a person knows. The return waits for that
 * figure and its reason, and never carries the balance silently.
 */

type Rows = Partial<Record<D300InputElement, number>>;
/** What a return's summary keeps of a person's answer. */
type Stated = Partial<
  Record<
    | 'facility'
    | 'since'
    | 'unpaid'
    | 'leftOut'
    | 'negative'
    | 'negativeLeftOut'
    | 'enteredOn'
    | 'confirmedOn'
    | 'reason',
    string
  >
>;

const { insolvency: FIRST, restructuring: CONFIRMATION } = negativeLeftOutFrom;

/** The first day of a month or a quarter. */
const startOf = (period: string) =>
  `${addMonths(vatPeriodEnd(period).slice(0, 7) as Month, period.includes('Q') ? -2 : 0)}-01`;

/** The latest state that bears on the balances, in force on a day or begun since, with the day it
 * began. State aid to repay is recorded on the same axis and ends none of them. */
function facilityFrom(loaded: Pick<Loaded, 'profile'>, from: string) {
  const facts = loaded.profile.filter(
    (fact) => fact.axis === 'tax.facilities' && fact.value !== 'state_aid',
  );
  const before = facts.filter((fact) => fact.effectiveFrom <= from).at(-1);
  const last = [...(before ? [before] : []), ...facts.filter((fact) => fact.effectiveFrom > from)]
    .filter((fact) => (carriedFacilities as readonly string[]).includes(fact.value))
    .at(-1);
  return last && { facility: last.value as CarriedFacility, since: last.effectiveFrom };
}

/** The answers a return of the period takes its balances from, as inputs: one changed after the
 * return was prepared makes it stale. */
export async function carriedAnswers(
  tx: Transaction,
  companyId: string,
  period: string,
): Promise<ReadSetEntry[]> {
  const rows = await tx
    .select({ id: questions.id, value: questionAnswers.value, seq: questionAnswers.seq })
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
        inArray(questions.kind, ['vat.carried', 'vat.refund']),
        eq(questions.subjectKind, 'vatPeriod'),
        eq(questions.subjectId, period),
      ),
    )
    .orderBy(questions.id, questionAnswers.seq);
  // The latest answer of each question, by what it says: the same given again changes nothing.
  const latest = new Map(rows.map((row) => [row.id, hashOf(row.value)]));
  return [...latest].map(([id, version]) => ({ kind: 'answer' as const, id, version }));
}

/**
 * The rows a return carries (rd. 38, `R35_2`; rd. 41, `R38_2`) as a person states them, when a
 * facility or insolvency bears on them; a problem naming the question while nobody has.
 * - rd. 38 leaves out debt in the first return filed after the facility's approval or the tax
 *   authority's entry in the creditors' table. The day of the filing decides, so a state begun
 *   after the period counts too. Once an authorized return left the debt out, the later ones
 *   carry its own balance and do not ask; in proceedings, once one names the day of the entry.
 *   An answer in a return filed otherwise than it was prepared here settles nothing, nor one that
 *   leaves nothing out of a return whose period ended before the state began.
 * - rd. 41 leaves out the negative balance only in the period insolvency was opened in, and from
 *   8 August 2026 in the one a restructuring agreement was confirmed or a plan homologated in,
 *   the day a person gives; the returns after the one that names it do not ask again.
 */
export async function facilityBalances(
  tx: Transaction,
  companyId: string,
  loaded: Pick<Loaded, 'profile'>,
  period: { id: string; start: LocalDate; end: LocalDate },
  rows: Rows,
): Promise<{
  rows: Rows;
  problems: DeclarationProblem[];
  /** What the approver reads: the answer taken, or that nobody recorded whether there is a state. */
  notices: DeclarationProblem[];
  /** The answer as the return's summary keeps it: `leftOut`, the unpaid VAT not carried, and
   * `negativeLeftOut`, the negative balance not carried. */
  stated: Stated | null;
}> {
  if (period.start < FIRST) return { rows: {}, problems: [], notices: [], stated: null };
  const unpaid = rows.R35_2 ?? 0;
  const negative = rows.R38_2 ?? 0;
  const facts = loaded.profile.filter((fact) => fact.axis === 'tax.facilities');
  const insolvencies = facts.filter((fact) => fact.value === 'insolvency');
  // One ANAF rejected too: what it was answered with holds until its period is opened again.
  const returns = await standingVatReturns(tx, companyId, { rejected: true });
  // The days as the latest answers give them, by the period asked about.
  const days = await confirmationDays(tx, companyId, loaded.profile, returns);
  const others = returns
    .filter((row) => row.period !== period.id)
    .map((row) => ({
      ...row,
      summary: row.summary as Pick<VatReturnSummary, 'balances'> & {
        rows?: Rows;
        facility?: Stated;
      },
    }));

  const problems: DeclarationProblem[] = [];
  const notices: DeclarationProblem[] = [];
  /** Whether a return filed outside seems to carry the negative balance the one prepared here left
   * out. */
  const carriedOtherwise = (row: (typeof others)[number]) =>
    (row.summary.facility?.negativeLeftOut ?? '0') !== '0' && carriedAfterAll(row);
  /** A day learned after the return of its period carried a balance on rd. 41, which reached this
   * one through its own: that return is corrected first. */
  const learnedLate = (day: string, kind: 'insolvency' | 'restructuring') => {
    const from = kind === 'insolvency' ? FIRST : CONFIRMATION;
    const late = others.find(
      (row) =>
        startOf(row.period) >= FIRST &&
        startOf(row.period) < period.start &&
        startOf(row.period) <= day &&
        day <= vatPeriodEnd(row.period) &&
        from <= vatPeriodEnd(row.period) &&
        (carriedOtherwise(row) ||
          ((row.summary.rows?.R38_2 ?? 0) > 0 &&
            (kind === 'restructuring' || row.summary.facility?.negative === undefined))),
    );
    if (!late) return;
    const name = periodName(late.period);
    const words =
      kind === 'insolvency'
        ? {
            code: 'VAT_CARRIED_INSOLVENCY',
            happened: `Insolvența s-a deschis la ${roDate(day)}`,
            rule: 'În perioada deschiderii procedurii soldul nu se preia (OPANAF nr. 174/2026, anexa nr. 2).',
            before: 'dinaintea deschiderii procedurii (OPANAF nr. 174/2026, rd. 41)',
            first: '',
          }
        : {
            code: 'VAT_CARRIED_RESTRUCTURING',
            happened: `Acordul de restructurare s-a confirmat sau planul s-a omologat la ${roDate(day)}`,
            rule: 'În perioada confirmării sau a omologării soldul nu se preia (Codul de procedură fiscală, art. 167 alin. (13)).',
            before:
              'dinaintea confirmării sau a omologării (Codul de procedură fiscală, art. 167 alin. (13))',
            first: ' scrieți data confirmării în răspunsul pentru acea perioadă,',
          };
    const found = `${words.happened}, iar decontul de TVA pentru ${name}${
      carriedOtherwise(late)
        ? `, depus în afara xFactura, a preluat la rd. 41 ${theLei(late.summary.facility!.negativeLeftOut!)} din suma negativă a decontului precedent${late.underFacility ? '' : ', sumă pe care decontul pregătit aici nu o preluase'}.`
        : ` a preluat la rd. 41 ${late.summary.rows!.R38_2} lei, soldul sumei negative din decontul precedent.`
    } ${words.rule}`;
    // ANAF takes no second return for a period, so one filed stops nothing here.
    if (!isFiled(late.state))
      problems.push({
        code: words.code,
        message: `${found} Corectați întâi decontul pentru ${name}: redeschideți perioada fiscală,${words.first} apoi pregătiți-l din nou și autorizați-l.`,
        details: { period: late.period, artifactId: late.artifactId },
      });
    else if (negative > 0)
      notices.push({
        code: words.code,
        message: `${found} Rambursarea soldului se cere prin corectarea decontului perioadei ${words.before}. Pentru decontul pe ${name}, deja depus, stabiliți cu contabilul sau cu organul fiscal cum se corectează (Codul de procedură fiscală, art. 105 alin. (4)).`,
      });
  };
  for (const { effectiveFrom } of insolvencies) learnedLate(effectiveFrom, 'insolvency');

  // What a return filed outside the engine declared may differ from the answer it was prepared with,
  // unless it left out the same sums.
  const answered = others.filter(
    (row) => row.filedSums === 'leftOut' || (!row.filedOtherwise && row.filedSums !== 'carried'),
  );
  const state = facilityFrom(loaded, period.start);
  const settled =
    state !== undefined &&
    answered.some(
      ({ period: id, summary: { facility } }) =>
        facility?.facility === state.facility &&
        facility.since === state.since &&
        facility.unpaid !== undefined &&
        (facility.leftOut !== '0' || vatPeriodEnd(id) >= state.since) &&
        (!isProceedings(state.facility) || facility.enteredOn !== undefined),
    );
  const opened = insolvencies.find(
    (fact) => fact.effectiveFrom >= period.start && fact.effectiveFrom <= period.end,
  );
  const covered = unpaid > 0 && state !== undefined && !settled;
  const lost = negative > 0 && opened !== undefined;
  // The restructuring of the period, and the day of its confirmation as an earlier return has it.
  const restructuring = facts.findLast(
    (fact) =>
      fact.value === 'restructuring' &&
      fact.effectiveFrom <= period.end &&
      !facts.some(
        (next) =>
          next.value !== 'state_aid' &&
          next.effectiveFrom > fact.effectiveFrom &&
          next.effectiveFrom <= period.start,
      ),
  );
  // The day is a fact of the company's, whatever the return that names it was filed with.
  // A later answer to the same question corrects the one the return was prepared with.
  const dayOf = ({ period: id, summary: { facility } }: (typeof others)[number]) =>
    facility?.facility === 'restructuring' && facility.since === restructuring?.effectiveFrom
      ? days.has(id)
        ? (days.get(id)!.confirmedOn ?? undefined)
        : facility.confirmedOn
      : undefined;
  const confirmed = others.map(dayOf).find((day) => day !== undefined && day < period.start);
  if (confirmed) learnedLate(confirmed, 'restructuring');
  // A return that left the balance out for a day its own answer no longer gives.
  const changed = others.find((row) => {
    const stored = row.summary.facility;
    const within = (day: string | undefined) =>
      day !== undefined && day >= startOf(row.period) && day <= vatPeriodEnd(row.period);
    return (
      stored?.facility === 'restructuring' &&
      stored.since === restructuring?.effectiveFrom &&
      startOf(row.period) < period.start &&
      within(stored.confirmedOn) &&
      !carriedOtherwise(row) &&
      !within(dayOf(row))
    );
  });
  if (changed) {
    const name = periodName(changed.period);
    const found = `Decontul de TVA pentru ${name} nu a preluat ${leiInWords(changed.summary.facility!.negativeLeftOut!)} la rd. 41, pentru că acordul de restructurare se confirmase sau planul se omologase la ${roDate(changed.summary.facility!.confirmedOn!)}, iar răspunsul pentru ${name} nu mai dă această dată.`;
    if (isFiled(changed.state))
      notices.push({
        code: 'VAT_CARRIED_CHANGED',
        message: `${found} Decontul este deja depus: stabiliți cu contabilul sau cu organul fiscal cum se corectează (Codul de procedură fiscală, art. 105 alin. (4)).`,
      });
    else
      problems.push({
        code: 'VAT_CARRIED_CHANGED',
        message: `${found} Corectați întâi decontul pentru ${name}: redeschideți perioada fiscală, pregătiți-l din nou și autorizați-l.`,
        details: { period: changed.period, artifactId: changed.artifactId },
      });
  }
  const unconfirmed =
    negative > 0 &&
    !lost &&
    restructuring !== undefined &&
    confirmed === undefined &&
    period.end >= CONFIRMATION;
  if (unpaid > 0 && !state && !facts.some((fact) => fact.effectiveFrom <= period.end))
    notices.push({
      code: 'VAT_FACILITY_UNKNOWN',
      message: `Rândul 38 preia ${unpaid} lei, TVA neachitată din decontul precedent, dar nu este înregistrat dacă societatea are o eșalonare sau o amânare la plată ori este în insolvență sau într-o procedură de prevenire a insolvenței. În aceste situații, o parte din sumă poate să nu se preia (OPANAF nr. 174/2026, anexa nr. 2).`,
      details: {
        question: {
          kind: 'profile.fact',
          subject: { kind: 'profile', id: 'tax.facilities' },
          params: { axis: 'tax.facilities', from: period.start },
        },
      },
    });
  if (!covered && !lost && !unconfirmed) return { rows: {}, problems, notices, stated: null };

  const facility = lost
    ? { facility: 'insolvency' as const, since: opened.effectiveFrom }
    : unconfirmed
      ? { facility: 'restructuring' as const, since: restructuring.effectiveFrom }
      : state!;
  const params = {
    ...facility,
    ...(covered ? { unpaid: String(unpaid) } : {}),
    ...(lost || unconfirmed ? { negative: String(negative) } : {}),
  };
  const question = {
    kind: 'vat.carried',
    subject: { kind: 'vatPeriod', id: period.id },
    params,
  };
  const value = (await standing(tx, companyId, question)).answered?.answer?.value;
  if (value === undefined) {
    problems.push({
      code: 'VAT_CARRIED_FACILITY',
      message: `${carriedInstruction(params)} Decontul așteaptă răspunsul unei persoane: ${[
        ...(covered || lost ? ['ce sumă se preia și de ce'] : []),
        ...(unconfirmed ? ['data confirmării sau a omologării, dacă a avut loc'] : []),
      ].join('; ')}.`,
      details: { question },
    });
    return { rows: {}, problems, notices, stated: null };
  }
  const answer = (typeof value === 'string' ? JSON.parse(value) : value) as VatCarriedAnswer;
  // Answered „not yet” here, while the answer of another period gives a day of this one.
  if (unconfirmed && answer.confirmedOn === undefined) {
    const elsewhere = [...days.values()].find(
      (row): row is typeof row & { confirmedOn: string } =>
        row.period !== period.id &&
        row.since === facility.since &&
        row.confirmedOn !== null &&
        row.confirmedOn >= period.start &&
        row.confirmedOn <= period.end,
    );
    if (elsewhere) {
      problems.push({
        code: 'VAT_CARRIED_CONFIRMATION',
        message: `Răspunsul pentru ${periodName(elsewhere.period)} spune că acordul de restructurare s-a confirmat sau planul s-a omologat la ${roDate(elsewhere.confirmedOn)}, dar în răspunsul pentru ${periodName(period.id)} data lipsește, iar rd. 41 ar prelua ${negative} lei. Scrieți data în răspunsul pentru ${periodName(period.id)} sau, dacă este greșită, corectați-o în celălalt.`,
        details: { question },
      });
      return { rows: {}, problems, notices, stated: null };
    }
  }
  // Not carried into the period of the confirmation; carried whole into any other.
  const kept = !asksConfirmation(params)
    ? answer.negative
    : answer.confirmedOn !== undefined &&
        answer.confirmedOn >= period.start &&
        answer.confirmedOn <= period.end
      ? '0'
      : String(negative);
  if (answer.confirmedOn !== undefined) learnedLate(answer.confirmedOn, 'restructuring');
  const leftOut = answer.unpaid === undefined ? null : unpaid - Number(answer.unpaid);
  notices.push({
    code: 'VAT_CARRIED_STATED',
    message: [
      'Solduri preluate din decontul precedent, cum le-a indicat o persoană.',
      facilityBegan(facility.facility, facility.since),
      ...(answer.enteredOn === undefined
        ? []
        : [`Organul fiscal s-a înscris la masa credală la ${roDate(answer.enteredOn)}.`]),
      ...(leftOut === null
        ? []
        : [`Rândul 38: ${answer.unpaid} lei din ${unpaid} lei; nu se preiau ${leftOut} lei.`]),
      ...(asksConfirmation(params)
        ? [
            answer.confirmedOn === undefined
              ? 'Acordul sau planul de restructurare nu este încă confirmat ori omologat.'
              : `Acordul de restructurare s-a confirmat sau planul s-a omologat la ${roDate(answer.confirmedOn)}.`,
          ]
        : []),
      ...(kept === undefined
        ? []
        : [
            `Rândul 41: ${kept} lei din ${negative} lei; nu se preiau ${negative - Number(kept)} lei.`,
          ]),
      `Motivul: ${answer.reason}`,
    ].join(' '),
  });
  return {
    rows: {
      ...(answer.unpaid === undefined ? {} : { R35_2: Number(answer.unpaid) }),
      ...(kept === undefined ? {} : { R38_2: Number(kept) }),
    },
    problems,
    notices,
    stated: {
      ...facility,
      ...(answer.unpaid === undefined ? {} : { unpaid: answer.unpaid }),
      ...(leftOut === null ? {} : { leftOut: String(leftOut) }),
      ...(kept === undefined
        ? {}
        : { negative: kept, negativeLeftOut: String(negative - Number(kept)) }),
      ...(answer.enteredOn === undefined ? {} : { enteredOn: answer.enteredOn }),
      ...(answer.confirmedOn === undefined ? {} : { confirmedOn: answer.confirmedOn }),
      reason: answer.reason,
    },
  };
}
