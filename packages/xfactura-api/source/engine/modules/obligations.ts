import { and, asc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { obligationDue, type ObligationKind } from 'xfactura-core/ro/obligations';
import type { ObligationFiledAnswer } from 'xfactura-core/questions/kinds';
import { isRuleGap, yearlyAxes, type ClosureObligation } from 'xfactura-core/ro/determinations';
import { RuleGapError, type RuleContext } from 'xfactura-core/rules';
import type { LocalDate } from 'xfactura-core/time';
import type { Transaction } from '../db/database';
import { artifactEvents, artifacts, questions } from '../db/schema';
import {
  causeFromQuestion,
  causeFromRule,
  dedupeCauses,
  returnName,
  type WorkCause,
} from '../kernel/work-names';
import { closureOf } from './determinations';
import { filedForAll, filedReturns } from './pit';
import { filingMembers } from './pit-stated';
import { standing as answered } from './questions';

const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
export const calendarInput = z
  .object({
    /** The first and last month whose periods end in the calendar. */
    from: month,
    to: month,
    /** The day the statuses are read on (overdue after the due date); today by default. */
    today: z.iso.date().optional(),
  })
  .strict()
  .refine((input) => input.from <= input.to, {
    message: 'Luna de început este după cea de sfârșit.',
  })
  .refine(
    (input) =>
      Number(input.to.slice(0, 4)) * 12 +
        Number(input.to.slice(5, 7)) -
        (Number(input.from.slice(0, 4)) * 12 + Number(input.from.slice(5, 7))) <
      36,
    { message: 'Calendarul cuprinde cel mult 36 de luni.' },
  );

export const obligationView = z.object({
  /** The return (the declaration kind it is prepared as). */
  kind: z.string(),
  /** Which deadline applies: D100 is due for the micro tax and for dividend tax alike. */
  deadline: z.string(),
  period: z.string(),
  start: z.string(),
  end: z.string(),
  nominal: z.string().nullable(),
  due: z.string().nullable(),
  status: z.enum([
    'due',
    'overdue',
    'prepared',
    'authorized',
    'filed',
    'accepted',
    'rejected',
    'blocked',
  ]),
  artifactId: z.string().nullable(),
  /** The parameter versions the deadline was read from, or why it could not be. */
  versions: z.array(z.string()),
  /** What is missing: why a blocked return is blocked; for a return the engine prepares that it
   * cannot write or file as written (not prepared yet, or rejected, while its period has no layout
   * verified; prepared or authorized in a format no longer verified for its period), also
   * `FORMAT_GAP: ` and why. */
  gap: z.string().nullable(),
  /** Official texts that disagree on the deadline: each reading with its date and clauses. The
   * due date is the earliest, until an expert contabil settles it. */
  conflict: z
    .array(
      z.object({
        due: z.string(),
        nominal: z.string(),
        clauses: z.array(z.string()),
        text: z.string(),
      }),
    )
    .nullable(),
  /** The closure rule that produced the return, the facts it read (with their basis) and the
   * clauses it cites (docs/CONFORMANCE.md). */
  basis: z.object({
    rule: z.string(),
    facts: z.array(z.string()),
    clauses: z.array(z.string()),
  }),
  /** For a return blocked by an unknown fact: the question to ask (NEEDS_EVIDENCE). */
  question: z
    .object({
      kind: z.string(),
      subject: z.object({ kind: z.string(), id: z.string() }),
      params: z.record(z.string(), z.unknown()),
    })
    .nullable(),
  /** What blocks it: the closure's needs (ids) or the cases not covered (UNSUPPORTED triggers). */
  blockers: z.array(z.string()),
  /** For a blocked return whose deadline's rule is not reviewed for its period yet (beyond the
   * register's horizon, before that year's rollover, docs/ROLLOVER.md): the year whose rules it
   * waits for. Whatever else it lacks (that year's VAT period, D406's start) waits on them too. */
  waiting: z.number().int().nullable(),
  /** The D212 of a family enterprise, which each member files for themselves: who they are, and
   * whether each one's is filed. The return is filed once all are; until then its status and
   * artifact are those of a member who still has to file. */
  members: z
    .array(
      z.object({
        partyId: z.string(),
        /** Null for an agent that may not read who the members are. */
        name: z.string().nullable(),
        filed: z.boolean(),
      }),
    )
    .optional(),
});
type ObligationView = z.infer<typeof obligationView>;

/**
 * A D112 as a caller who may not read health data reads it in the calendar: its due date and
 * status, never why it is due then. A quarterly employer's month is due monthly when an employee
 * was on sick leave or a contract ended in it or later in the quarter (art. 147 alin. (11)): the
 * deadline's rule (`D112` or `D112.quarterly`), its parameter versions and the readings of it
 * would tell it, so every D112 is named by its return alone, without them.
 */
export function d112WithoutHealth(item: ObligationView): ObligationView {
  return item.kind === 'D112' ? { ...item, deadline: 'D112', versions: [], conflict: null } : item;
}

const pad = (value: number) => String(value).padStart(2, '0');
const lastDay = (year: number, monthNumber: number) =>
  new Date(Date.UTC(year, monthNumber, 0)).toISOString().slice(0, 10) as LocalDate;

/** A period's first and last day ('2026-10', '2026-Q4', '2026'), or a single day ('2026-08-10'). */
function bounds(period: string): { start: LocalDate; end: LocalDate } {
  const quarter = /^(\d{4})-Q([1-4])$/.exec(period);
  if (quarter) {
    const [year, last] = [Number(quarter[1]), Number(quarter[2]) * 3];
    return { start: `${year}-${pad(last - 2)}-01` as LocalDate, end: lastDay(year, last) };
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(period))
    return { start: period as LocalDate, end: period as LocalDate };
  if (/^\d{4}$/.test(period))
    return { start: `${period}-01-01` as LocalDate, end: `${period}-12-31` as LocalDate };
  const [year, number] = [Number(period.slice(0, 4)), Number(period.slice(5, 7))];
  return { start: `${period}-01` as LocalDate, end: lastDay(year, number) };
}

/**
 * The returns a person recorded as filed outside the engine (`obligation.filed`, subject
 * `<return>/<period>`): D700 and INS's Intrastat, which the engine never prepares, and any other
 * return filed through ANAF's portal (a month whose format the engine does not write, a return
 * filed before the books moved here). Only the subjects asked are read.
 */
async function filedOutside(tx: Transaction, companyId: string, due: readonly ClosureObligation[]) {
  const asked = new Set(
    (
      await tx
        .selectDistinct({ subject: questions.subjectId })
        .from(questions)
        .where(and(eq(questions.companyId, companyId), eq(questions.kind, 'obligation.filed')))
    ).map((row) => row.subject),
  );
  const filed = new Set<string>();
  for (const item of due) {
    if (!asked.has(`${item.kind}/${item.period}`)) continue;
    const found = await answered(tx, companyId, {
      kind: 'obligation.filed',
      subject: { kind: 'obligation', id: `${item.kind}/${item.period}` },
      params: { kind: item.kind, period: item.period },
    });
    if (found.answered) filed.add(`${item.kind}|${item.period}`);
  }
  // An answer under `D700/<year>`, from before the year's D700s were told apart: it covers one
  // change of the income tax regime, the latest already begun on the day it was filed (the first,
  // when none was). An exit whose day nobody gave sorts last and never counts as begun: such an
  // answer covers it only as the year's one change.
  const undated = (item: ClosureObligation) =>
    item.kind === 'D700.micro_exit' && !item.deadlinePeriod;
  const begun = (item: ClosureObligation) =>
    undated(item)
      ? '9999-12-31'
      : item.kind === 'D700.micro_exit'
        ? item.deadlinePeriod!
        : bounds(item.period).start;
  const changes = due.filter((item) => item.kind.startsWith('D700.micro_'));
  for (const period of new Set(changes.map((item) => item.period))) {
    if (!asked.has(`D700/${period}`)) continue;
    const found = await answered(tx, companyId, {
      kind: 'obligation.filed',
      subject: { kind: 'obligation', id: `D700/${period}` },
      params: { kind: 'D700', period },
    });
    if (!found.answered) continue;
    const { submittedOn } = JSON.parse(found.answered.answer!.value) as ObligationFiledAnswer;
    const ofYear = changes.filter((item) => item.period === period);
    const open = ofYear
      .filter((item) => !filed.has(`${item.kind}|${item.period}`))
      .sort((a, b) => begun(a).localeCompare(begun(b)));
    const covered = open.filter((item) => begun(item) <= submittedOn).at(-1) ?? open[0];
    if (covered && (!undated(covered) || ofYear.length === 1))
      filed.add(`${covered.kind}|${covered.period}`);
  }
  return filed;
}

/** Whether a need's fact (`vat.period/2027`) is one the law decides for each year. */
const isYearly = (fact: string) => {
  const axis = /^(.+)\/\d{4}$/.exec(fact)?.[1];
  return (
    axis !== undefined &&
    (axis.startsWith('intrastat.') || yearlyAxes.some((yearly) => yearly === axis))
  );
};

/** A deadline, or null without its rule. */
function deadlineOf(
  kind: ObligationKind,
  period: { start: LocalDate; end: LocalDate },
  rules: RuleContext,
) {
  try {
    return obligationDue(kind, period, rules);
  } catch (error) {
    if (error instanceof RuleGapError) return null;
    throw error;
  }
}

/** The year and rule gap a blocked return waits for: its deadline's rule is beyond the
 * register's horizon for its period (that year's rules are not reviewed yet), or null. */
function waitingRuleFor(item: ClosureObligation, rules: RuleContext) {
  if (!item.deadline) return null;
  const { start, end } = bounds(item.period);
  try {
    obligationDue(
      item.deadline,
      item.deadlinePeriod ? bounds(item.deadlinePeriod) : { start, end },
      rules,
    );
    return null;
  } catch (error) {
    if (!(error instanceof RuleGapError) || error.gap.reason !== 'BEYOND_HORIZON') return null;
    return {
      year: Number(error.gap.date.slice(0, 4)),
      key: error.gap.key,
      reason: error.gap.reason,
    };
  }
}

/** A need of the obligation closure (NEEDS_EVIDENCE), with the returns it leaves blocked. */
export type ClosureNeedItem = {
  id: string;
  code: string;
  fact: string;
  message: string;
  question: {
    kind: string;
    subject: { kind: string; id: string };
    params: Record<string, unknown>;
  };
  /** The returns of the range it blocks, `<return>|<period>`, none due on another ground. */
  blocks: string[];
  /** The first day of the earliest period it blocks, or null when it blocks none. */
  blockedFrom: string | null;
  /** The year whose rules every return it blocks waits for, or null. */
  waiting: number | null;
  /** Structured rule cause when every blocked return waits for a rule beyond the horizon. */
  waitingRule?: { year: number; key: string; reason: string } | null;
};

/**
 * The closure's needs over a range of months (the worklist's `closure.need`): every fact or
 * determination it cannot read, whether or not a return of the range depends on it (the scope
 * facts, `activity.goods` or `regime.excluded`, decide no single return), with its question.
 */
export async function closureNeeds(
  tx: Transaction,
  companyId: string,
  range: { from: string; to: string },
  rules: RuleContext,
  today: string,
): Promise<ClosureNeedItem[]> {
  const closure = await closureOf(tx, companyId, range, rules, today as LocalDate);
  const key = (item: ClosureObligation) => `${item.kind}|${item.period}`;
  const applies = new Set(closure.obligations.filter((item) => item.state === 'applies').map(key));
  return closure.needs.map((need) => {
    const blocked = closure.obligations.filter(
      (item) =>
        item.state === 'needs_evidence' &&
        item.blockers.includes(need.id) &&
        !applies.has(key(item)),
    );
    const waits = blocked.map((item) => waitingRuleFor(item, rules));
    const allWaiting = waits.length > 0 && waits.every((entry) => entry !== null);
    const waiting = allWaiting ? Math.max(...waits.map((entry) => entry!.year)) : null;
    const waitingRule = allWaiting ? waits.find((entry) => entry!.year === waiting)! : null;
    return {
      id: need.id,
      code: need.code,
      fact: need.fact,
      message: need.message,
      question: {
        kind: need.question.kind,
        subject: need.question.subject,
        params: { ...need.question.params },
      },
      blocks: [...new Set(blocked.map(key))],
      blockedFrom:
        blocked
          .map((item) => bounds(item.period).start)
          .sort()
          .at(0) ?? null,
      waiting,
      waitingRule,
    };
  });
}

/** Why a return the engine prepares cannot be written for a period (its FORMAT_GAP, as
 * `declarations.prepare` refuses it), or, with the format a return was written in, why it cannot
 * be filed as written; null otherwise (`Declarations.formatGap`). */
export type FormatGaps = (kind: string, period: string, written?: string) => string | null;

/** A calendar row as the worklist reads it: with the causes of a blocked return, and the
 * FORMAT_GAP of one the engine cannot write or file as written; `formatRewrite` when the period
 * has a verified format, only not the one its return was written in, so a rectification is
 * written in it; `awaited` when only a yearly fact not confirmed or a rule not published blocks
 * it. */
export type WorkObligation = ObligationView & {
  awaited?: true;
  causes?: WorkCause[];
  formatGap?: string;
  formatRewrite?: true;
};

/** Where a return stands: its latest version not superseded. */
async function standing(tx: Transaction, companyId: string, kinds: string[]) {
  const rows = await tx
    .select({
      id: artifacts.id,
      kind: artifacts.kind,
      period: artifacts.period,
      format: artifacts.format,
    })
    .from(artifacts)
    .where(and(eq(artifacts.companyId, companyId), inArray(artifacts.kind, kinds)))
    .orderBy(asc(artifacts.createdAt));
  const result = new Map<string, { artifactId: string; state: string; format?: string }>();
  for (const row of rows) {
    const steps = await tx
      .select({ state: artifactEvents.state })
      .from(artifactEvents)
      .where(and(eq(artifactEvents.companyId, companyId), eq(artifactEvents.artifactId, row.id)))
      .orderBy(asc(artifactEvents.seq));
    const states = steps.map((step) => step.state);
    if (states.includes('superseded')) continue;
    result.set(`${row.kind}|${row.period}`, {
      artifactId: row.id,
      state: states.at(-1)!,
      format: row.format,
    });
  }
  return result;
}

/** Where each member of a family enterprise stands with their own D212 of a year: the latest
 * version of theirs not superseded, and whether it is filed, here or as a person recorded it for
 * them (`obligation.filed`, subject `D212/<year>/<partyId>`). Null for any other business. */
async function memberFilings(tx: Transaction, companyId: string, period: string) {
  const members = await filingMembers(tx, companyId, Number(period));
  if (!members) return null;
  const events = await tx
    .select({
      id: artifacts.id,
      format: artifacts.format,
      state: artifactEvents.state,
      detail: artifactEvents.detail,
    })
    .from(artifacts)
    .innerJoin(
      artifactEvents,
      and(
        eq(artifactEvents.companyId, artifacts.companyId),
        eq(artifactEvents.artifactId, artifacts.id),
      ),
    )
    .where(
      and(
        eq(artifacts.companyId, companyId),
        eq(artifacts.kind, 'D212'),
        eq(artifacts.period, period),
      ),
    )
    .orderBy(asc(artifacts.createdAt), asc(artifacts.id), asc(artifactEvents.seq));
  const standingOf = new Map<
    string,
    { artifactId: string; state: string; format: string; partyId?: string }
  >();
  for (const row of events) {
    const summary =
      row.state === 'prepared' && row.detail
        ? (JSON.parse(row.detail) as { member?: { partyId?: string } | null } | null)
        : null;
    const held = standingOf.get(row.id);
    const partyId = held?.partyId ?? summary?.member?.partyId;
    standingOf.set(row.id, {
      artifactId: row.id,
      state: held?.state === 'superseded' ? held.state : row.state,
      format: row.format,
      ...(partyId ? { partyId } : {}),
    });
  }
  const result = [];
  const all = await filedForAll(tx, companyId, Number(period));
  for (const { partyId, name } of members) {
    const own = [...standingOf.values()]
      .filter((item) => item.partyId === partyId && item.state !== 'superseded')
      .at(-1);
    const outside = await answered(tx, companyId, {
      kind: 'obligation.filed',
      subject: { kind: 'obligation', id: `D212/${period}/${partyId}` },
      params: { kind: 'D212', period, partyId },
    });
    result.push({
      partyId,
      name,
      artifact: own,
      filed:
        ['submitted', 'accepted'].includes(own?.state ?? '') ||
        Boolean(outside.answered) ||
        all ||
        (await filedReturns(tx, companyId, partyId)).has(Number(period)),
    });
  }
  return result;
}

const statusOf = (state: string): ObligationView['status'] =>
  ['prepared', 'validation_failed', 'validated_official'].includes(state)
    ? 'prepared'
    : ['authorized', 'exported_for_signing', 'signed_imported'].includes(state)
      ? 'authorized'
      : state === 'submitted'
        ? 'filed'
        : state === 'accepted' || state === 'rejected'
          ? state
          : 'prepared';

/**
 * The company's returns whose periods end in a range of months, each with its deadline and
 * where it stands. Which returns apply is the obligation closure's (`closureOf`, core
 * `ro/determinations/closure.ts`), from the recorded facts, the yearly determinations and the
 * books: a return whose applicability depends on a fact nobody recorded is `blocked`, naming the
 * question to ask; one the engine does not cover is `blocked` with the case (UNSUPPORTED). A
 * deadline the rule register does not source is `blocked` too, never guessed. A return not
 * prepared yet (or rejected) whose period has no layout verified (`formatGaps`) keeps its deadline
 * and status, and its `gap` says so; so does one prepared or authorized in a format no longer
 * verified for its period. The months before the company's first financial year list nothing.
 */
export async function obligationsCalendar(
  tx: Transaction,
  companyId: string,
  input: z.infer<typeof calendarInput>,
  rules: RuleContext,
  today: string,
  formatGaps?: FormatGaps,
): Promise<ObligationView[]> {
  return (await computeObligations(tx, companyId, input, rules, today, formatGaps)).map(
    ({ awaited: _awaited, causes: _causes, formatGap, formatRewrite: _rewrite, ...view }) =>
      formatGap
        ? { ...view, gap: [view.gap, `FORMAT_GAP: ${formatGap}`].filter(Boolean).join(' ') }
        : view,
  );
}

/** Obligations for the worklist, carrying structured causes for blocked returns and the
 * FORMAT_GAP of those the engine cannot write. */
export async function workObligations(
  tx: Transaction,
  companyId: string,
  input: { from: string; to: string },
  rules: RuleContext,
  today: string,
  formatGaps?: FormatGaps,
): Promise<WorkObligation[]> {
  return computeObligations(tx, companyId, input, rules, today, formatGaps);
}

async function computeObligations(
  tx: Transaction,
  companyId: string,
  input: { from: string; to: string },
  rules: RuleContext,
  today: string,
  formatGaps?: FormatGaps,
): Promise<WorkObligation[]> {
  const closure = await closureOf(
    tx,
    companyId,
    { from: input.from, to: input.to },
    rules,
    today as LocalDate,
  );
  const needs = new Map(closure.needs.map((need) => [need.id, need]));
  const unsupported = new Map(closure.unsupported.map((item) => [item.trigger, item]));
  // One row per return and period; a return due on one ground is due whatever else is unknown.
  const rank = { applies: 0, needs_evidence: 1, unsupported: 2 } as const;
  const chosen = new Map<string, (typeof closure.obligations)[number]>();
  for (const item of closure.obligations) {
    const key = `${item.kind}|${item.period}`;
    const known = chosen.get(key);
    if (!known || rank[item.state] < rank[known.state]) chosen.set(key, item);
  }
  const due = [...chosen.values()];
  const filed = await standing(tx, companyId, [...new Set(due.map((item) => item.kind))]);
  // A return filed outside the engine counts as filed once a person recorded it, unless the
  // engine's own filing of it stands.
  for (const key of await filedOutside(tx, companyId, due))
    if (!['submitted', 'accepted'].includes(filed.get(key)?.state ?? ''))
      filed.set(key, { artifactId: '', state: 'submitted' });
  // A family enterprise's D212 is one for each member: filed when all are.
  const members = new Map<string, NonNullable<ObligationView['members']>>();
  for (const item of due) {
    if (item.kind !== 'D212') continue;
    const own = await memberFilings(tx, companyId, item.period);
    if (!own) continue;
    const key = `${item.kind}|${item.period}`;
    members.set(
      key,
      own.map(({ partyId, name, filed }) => ({ partyId, name, filed })),
    );
    const open = own.filter((member) => !member.filed);
    const shown = open.length
      ? (
          open.find((member) => member.artifact?.state === 'rejected') ??
          open.find((member) => !member.artifact) ??
          open[0]!
        ).artifact
      : {
          artifactId: own.at(-1)!.artifact?.artifactId ?? '',
          state: own.every((member) => member.artifact?.state === 'accepted')
            ? 'accepted'
            : 'submitted',
        };
    if (shown) filed.set(key, shown);
    else filed.delete(key);
  }

  return (
    due
      .map((item): WorkObligation => {
        const { start, end } = bounds(item.period);
        const counted = item.deadlinePeriod ? bounds(item.deadlinePeriod) : { start, end };
        const artifact = filed.get(`${item.kind}|${item.period}`);
        const each = members.get(`${item.kind}|${item.period}`);
        const people = each ? { members: each } : {};
        const basis = { rule: item.rule, facts: item.facts, clauses: item.clauses };
        const uniqueBlockers = [...new Set(item.blockers)];
        const waitRule = artifact ? null : waitingRuleFor(item, rules);
        // A need of a yearly determination without a question to ask waits for its rule: the
        // return has no blocker then.
        const awaited =
          item.state !== 'applies' &&
          (item.deadline !== null || uniqueBlockers.length > 0) &&
          uniqueBlockers.every((id) => {
            const need = needs.get(id);
            return need
              ? need.code === 'DETERMINATION_MISSING' && isYearly(need.fact)
              : isRuleGap(unsupported.get(id)?.trigger);
          });
        // A D700 waiting for a confirmation keeps its deadline: a few days from the event, they run
        // whether or not anyone confirms it.
        const dated =
          item.state === 'needs_evidence' && item.kind.startsWith('D700.') && item.deadline
            ? deadlineOf(item.deadline, counted, rules)
            : null;
        const blocked = (
          gap: string,
          question: ObligationView['question'],
          causes: WorkCause[] = [],
        ): WorkObligation => ({
          kind: item.kind,
          deadline: item.deadline ?? item.kind,
          period: item.period,
          start,
          end,
          nominal: dated?.nominal ?? null,
          due: dated?.due ?? null,
          status: artifact ? statusOf(artifact.state) : 'blocked',
          artifactId: artifact?.artifactId || null,
          versions: dated?.versions ?? [],
          gap,
          conflict: null,
          basis,
          question,
          blockers: uniqueBlockers,
          waiting: waitRule?.year ?? null,
          ...people,
          ...(awaited ? { awaited } : {}),
          ...(causes.length ? { causes: dedupeCauses(causes) } : {}),
        });
        if (item.state === 'needs_evidence') {
          const first = uniqueBlockers.map((id) => needs.get(id)).find(Boolean);
          const causes: WorkCause[] = [];
          for (const id of uniqueBlockers) {
            const need = needs.get(id);
            if (need) {
              causes.push(causeFromQuestion(need.question, need.message));
              continue;
            }
            const missing = unsupported.get(id);
            if (missing && isRuleGap(missing.trigger))
              causes.push(
                causeFromRule(
                  missing.missingCapabilities[0] ?? item.deadline ?? 'ro',
                  'RULE_GAP',
                  missing.message,
                ),
              );
          }
          if (waitRule)
            causes.push(
              causeFromRule(
                waitRule.key,
                waitRule.reason,
                `Termenul pentru ${returnName(item.kind)} în ${waitRule.year} nu este verificat în registru.`,
              ),
            );
          const deduped = dedupeCauses(causes);
          return blocked(
            deduped.length
              ? deduped.map((cause) => cause.message).join(' ')
              : uniqueBlockers
                  .map((id) => needs.get(id)?.message ?? unsupported.get(id)?.message ?? id)
                  .join(' '),
            first ? { ...first.question, params: { ...first.question.params } } : null,
            deduped,
          );
        }
        if (item.state === 'unsupported' || !item.deadline) {
          const causes: WorkCause[] = [];
          for (const id of uniqueBlockers) {
            const missing = unsupported.get(id);
            if (missing && isRuleGap(missing.trigger))
              causes.push(
                causeFromRule(
                  missing.missingCapabilities[0] ?? item.deadline ?? 'ro',
                  'RULE_GAP',
                  missing.message,
                ),
              );
          }
          return blocked(
            `UNSUPPORTED: ${uniqueBlockers.map((id) => unsupported.get(id)?.message ?? needs.get(id)?.message ?? id).join(' ')}`,
            null,
            causes,
          );
        }
        try {
          const deadline = obligationDue(item.deadline as ObligationKind, counted, rules);
          return {
            kind: item.kind,
            deadline: item.deadline,
            period: item.period,
            start,
            end,
            nominal: deadline.nominal,
            due: deadline.due,
            status: artifact ? statusOf(artifact.state) : today > deadline.due ? 'overdue' : 'due',
            artifactId: artifact?.artifactId || null,
            versions: deadline.versions,
            gap: null,
            conflict:
              deadline.conflict?.map((reading) => ({
                due: reading.due,
                nominal: reading.nominal,
                clauses: reading.clauses,
                text: reading.text,
              })) ?? null,
            basis,
            question: null,
            blockers: [],
            waiting: null,
            ...people,
          };
        } catch (error) {
          if (!(error instanceof RuleGapError)) throw error;
          return {
            ...blocked(error.message, null, [
              causeFromRule(error.gap.key, error.gap.reason, error.message),
            ]),
            deadline: item.deadline,
            ...(['NO_VERSION', 'BEYOND_HORIZON'].includes(error.gap.reason)
              ? { awaited: true }
              : {}),
          };
        }
      })
      // A return the engine cannot write without a layout verified for its period stays due (or
      // blocked, or rejected) with its FORMAT_GAP, never skipped; one prepared or authorized in a
      // format no longer verified for its period carries it until it is rewritten or filed
      // outside the engine.
      .map((view): WorkObligation => {
        if (!formatGaps) return view;
        const written = ['prepared', 'authorized'].includes(view.status)
          ? filed.get(`${view.kind}|${view.period}`)?.format
          : undefined;
        const formatGap = written
          ? formatGaps(view.kind, view.period, written)
          : ['due', 'overdue', 'blocked', 'rejected'].includes(view.status)
            ? formatGaps(view.kind, view.period)
            : null;
        if (!formatGap) return view;
        const rewrite = written !== undefined && formatGaps(view.kind, view.period) === null;
        return { ...view, formatGap, ...(rewrite ? { formatRewrite: true as const } : {}) };
      })
      // By due date, the blocked ones (without a deadline) last; then by period and return.
      .sort(
        (a, b) =>
          (a.due ?? '9999').localeCompare(b.due ?? '9999') ||
          a.end.localeCompare(b.end) ||
          a.kind.localeCompare(b.kind),
      )
  );
}
