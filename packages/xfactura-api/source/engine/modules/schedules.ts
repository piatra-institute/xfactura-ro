import { and, desc, eq, gt, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { requireCondition } from 'xfactura-core/errors';
import { derivedId } from 'xfactura-core/hash';
import { bucharestDate, dayName, daysBetween, type LocalDate } from 'xfactura-core/time';
import type { Transaction } from '../db/database';
import { jobs, schedules } from '../db/schema';
import { EFacturaRefused } from '../adapters/anaf-efactura';
import { BnrUnavailable, type BnrPort } from '../adapters/bnr';
import { EFacturaUnavailable } from '../adapters/efactura';
import { sha256 } from '../adapters/object-store';
import { pausedScopes } from '../kernel/automation';
import type { Actor, Commands } from '../kernel/commands';
import { Jobs, nextSlot, type ClaimedJob, type JobHandler, type Lease } from '../kernel/jobs';
import { maskCnpText } from '../kernel/personal';
import type { Detector, Draft, WorkStep } from '../kernel/work';
import { cleanIdentifierText, dateLabel, textLabel } from '../kernel/work-names';
import type { Evidence } from './evidence';
import { staleDays, type FxRates } from './fx';
import { deniedOf, newReading, type Spv } from './spv';

/*
 * What a company lets the worker do by itself each day: read its SPV messages and import BNR's
 * rates. Off until a person turns it on, and done under that person's authority, rechecked at
 * every run by the operations it calls (`spv.sync`, `evidence.record`, `fx.importBnr`), so it
 * books nothing and stops when they leave. A company's pause (`automation.pause`) stops it too.
 * A run that fails is not repeated before the next day, so a refusal of ANAF's is never answered
 * with more calls; what it did read is kept, and the next run goes on from there.
 */

export const scheduleKinds = ['spv.sync', 'fx.importBnr'] as const;
export type ScheduleKind = (typeof scheduleKinds)[number];

/** The hour of Bucharest each runs at: the messages of the day before by the morning; the rates
 * after BNR publishes them, a little after 13:00 on banking days. */
const hours: Record<ScheduleKind, number> = { 'spv.sync': 6, 'fx.importBnr': 15 };
const names: Record<ScheduleKind, string> = {
  'spv.sync': 'Citirea zilnică a mesajelor SPV',
  'fx.importBnr': 'Preluarea zilnică a cursurilor BNR',
};
const interrupted = 'Lucrarea a fost întreruptă de mai multe ori; se reia la următoarea rulare.';
const failed = 'Lucrarea s-a oprit din cauza unei erori interne; se reia la următoarea rulare.';
/** ANAF's and BNR's refusals are written for people. */
const readable = (error: unknown) =>
  error instanceof EFacturaRefused ||
  error instanceof EFacturaUnavailable ||
  error instanceof BnrUnavailable;
/** A banking day BNR's files did not hold is looked for in them again after this many days. */
const askAgainDays = 7;
/** A lease is renewed this often while a run waits on ANAF or BNR. */
const heartbeat = 15_000;

export const scheduleInput = z.object({ kind: z.enum(scheduleKinds) }).strict();
const runView = z.object({ at: z.string(), result: z.unknown() });
export const scheduleView = z.object({
  kind: z.enum(scheduleKinds),
  enabled: z.boolean(),
  /** Whose authority it runs under; null while it is off. */
  by: z.string().nullable(),
  nextRunAt: z.string().nullable(),
  /** A company's pause holds: its runs do nothing. */
  paused: z.boolean(),
  /** A run is queued or running. */
  running: z.boolean(),
  /** The last runs, by when they were queued. */
  lastSuccess: runView.nullable(),
  lastFailure: z.object({ at: z.string(), error: z.string() }).nullable(),
  /** The last run that did something failed: `schedule.failed` waits in the worklist. */
  failing: z.boolean(),
});
type View = z.infer<typeof scheduleView>;

const scheduleId = (companyId: string, kind: ScheduleKind) => derivedId('daily', companyId, kind);

const ruleOf = (kind: ScheduleKind) => ({ kind: 'daily' as const, hour: hours[kind] });
/** The next time Bucharest's clock shows the hour a kind runs at, on a day of 23 or 25 hours
 * too. */
export const nextRun = (kind: ScheduleKind, now: number) => nextSlot(ruleOf(kind), now, now);

const skipped = (result: unknown) =>
  typeof result === 'object' && result !== null && 'skipped' in result;

/** A kind's latest runs: the last that succeeded and the last that failed, leaving out those that
 * did nothing (a pause, turned off since). */
async function runsOf(tx: Transaction, companyId: string, kind: ScheduleKind) {
  const rows = await tx
    .select()
    .from(jobs)
    .where(and(eq(jobs.companyId, companyId), eq(jobs.kind, kind)))
    .orderBy(desc(jobs.createdAt), sql`rowid desc`)
    .limit(100);
  const ended = rows.filter(
    (row) => row.status === 'failed' || (row.status === 'done' && !skipped(row.result)),
  );
  return {
    running: rows.some((row) => row.status === 'pending' || row.status === 'running'),
    success: ended.find((row) => row.status === 'done'),
    failure: ended.find((row) => row.status === 'failed'),
    failing: ended[0]?.status === 'failed',
  };
}

const rowOf = async (tx: Transaction, companyId: string, kind: ScheduleKind) => {
  const [row] = await tx
    .select()
    .from(schedules)
    .where(and(eq(schedules.companyId, companyId), eq(schedules.id, scheduleId(companyId, kind))));
  return row;
};

const errorOf = (row: typeof jobs.$inferSelect) => row.error ?? 'Lucrarea a eșuat.';

export class Schedules {
  constructor(
    private readonly commands: Commands,
    private readonly sources: { spv: Spv; fx: FxRates; evidence: Evidence; bnr?: BnrPort },
    /** Wall-clock time, as the worker's (`Jobs`): when runs are due. */
    private readonly wall: () => number = Date.now,
  ) {}

  private async view(tx: Transaction, companyId: string, kind: ScheduleKind, mask: boolean) {
    const row = await rowOf(tx, companyId, kind);
    const runs = await runsOf(tx, companyId, kind);
    const view: View = {
      kind,
      enabled: row !== undefined,
      by: row?.actorId ?? null,
      nextRunAt: row ? new Date(row.nextRunAt).toISOString() : null,
      paused: (await pausedScopes(tx, companyId)).company,
      running: runs.running,
      lastSuccess: runs.success
        ? { at: runs.success.createdAt, result: runs.success.result }
        : null,
      lastFailure: runs.failure
        ? {
            at: runs.failure.createdAt,
            error: mask ? maskCnpText(errorOf(runs.failure), true) : errorOf(runs.failure),
          }
        : null,
      failing: row !== undefined && runs.failing,
    };
    return view;
  }

  list(actor: Actor) {
    return this.commands.read(actor, 'automation.schedules.list', async (tx, access) => {
      const personal = (await this.commands.disclosable(tx, actor, access.role))(['personal']);
      const items: View[] = [];
      for (const kind of scheduleKinds)
        items.push(await this.view(tx, actor.companyId, kind, !personal));
      return items;
    });
  }

  /** A person lets a daily run act under their authority: one now, then every day. Turning it on
   * again hands it to who does so. */
  enable(actor: Actor, key: string, input: z.infer<typeof scheduleInput>) {
    this.requirePerson(actor);
    requireCondition(
      input.kind === 'spv.sync' ? this.sources.spv.available : this.sources.bnr,
      input.kind === 'spv.sync' ? 'SPV_UNAVAILABLE' : 'BNR_UNAVAILABLE',
      input.kind === 'spv.sync'
        ? 'Conexiunea cu SPV nu este configurată.'
        : 'Preluarea cursurilor de la BNR nu este configurată.',
      503,
    );
    return this.commands.run(
      actor,
      key,
      'automation.schedules.enable',
      input,
      'write',
      async (tx) => {
        const { companyId, actorId } = actor;
        const id = scheduleId(companyId, input.kind);
        const now = this.wall();
        if (await rowOf(tx, companyId, input.kind))
          await tx
            .update(schedules)
            .set({ actorId, nextRunAt: nextRun(input.kind, now) })
            .where(and(eq(schedules.companyId, companyId), eq(schedules.id, id)));
        else
          await Jobs.schedule(tx, {
            id,
            companyId,
            actorId,
            kind: input.kind,
            rule: ruleOf(input.kind),
            params: {},
            firstRunAt: nextRun(input.kind, now),
          });
        if (!(await runsOf(tx, companyId, input.kind)).running)
          await Jobs.enqueue(tx, {
            id: this.commands.ids(),
            companyId,
            actorId,
            kind: input.kind,
            params: {},
          });
        return this.view(tx, companyId, input.kind, false);
      },
    );
  }

  disable(actor: Actor, key: string, input: z.infer<typeof scheduleInput>) {
    this.requirePerson(actor);
    return this.commands.run(
      actor,
      key,
      'automation.schedules.disable',
      input,
      'write',
      async (tx) => {
        await tx
          .delete(schedules)
          .where(
            and(
              eq(schedules.companyId, actor.companyId),
              eq(schedules.id, scheduleId(actor.companyId, input.kind)),
            ),
          );
        return this.view(tx, actor.companyId, input.kind, false);
      },
    );
  }

  private requirePerson(actor: Actor) {
    requireCondition(
      !actor.agentId,
      'AGENT_SCOPE',
      'Preluările zilnice le pornește și le oprește o persoană.',
      403,
    );
  }

  /** Why a run must do nothing now: turned off since it was queued, or the company's pause. */
  private stopped(companyId: string, kind: ScheduleKind) {
    return this.commands.db.read(async (tx) => {
      if (!(await rowOf(tx, companyId, kind))) return 'disabled' as const;
      return (await pausedScopes(tx, companyId)).company ? ('paused' as const) : null;
    });
  }

  /**
   * Holds a kind for a run, one at a time in a company: false while another run of it, under a
   * live lease, has it. A run marks its own job, in one write, so two workers cannot both have it.
   */
  private hold(job: ClaimedJob) {
    return this.commands.db.write(async (tx) => {
      const [other] = await tx
        .select({ id: jobs.id })
        .from(jobs)
        .where(
          and(
            eq(jobs.companyId, job.companyId),
            eq(jobs.kind, job.kind),
            eq(jobs.status, 'running'),
            ne(jobs.id, job.id),
            gt(jobs.leaseUntil, this.wall()),
            sql`${jobs.result} ->> '$.started' is not null`,
          ),
        )
        .limit(1);
      if (other) return false;
      await tx
        .update(jobs)
        .set({ result: { started: true } })
        .where(and(eq(jobs.companyId, job.companyId), eq(jobs.id, job.id)));
      return true;
    });
  }

  /** A run as its job stores it: skipped while another has its kind. */
  private async guarded(
    job: ClaimedJob,
    lease: Lease,
    run: (held: () => void) => Promise<unknown>,
  ) {
    if (!(await this.hold(job))) return { skipped: 'running' };
    return holding(lease, run);
  }

  private async readSpv(job: ClaimedJob, held: () => void) {
    const { companyId } = job;
    const actor: Actor = { actorId: job.actorId, companyId };
    const { parts, gap } = await this.sources.spv.due(companyId);
    const total = { listed: 0, recorded: 0, outcomes: {} as Record<string, number> };
    let undelivered: string[] = [];
    let read = 0;
    const reading = newReading();
    for (const { from, to } of parts) {
      // A pause in the middle of a long reading stops it at the part it is in.
      const stopped = await this.stopped(companyId, 'spv.sync');
      if (stopped && !read) return { skipped: stopped };
      if (stopped) break;
      held();
      const result = await this.sources.spv.sync(
        actor,
        derivedId('daily-spv', job.id, String(from), String(to)),
        { from: new Date(from).toISOString(), to: new Date(to).toISOString() },
        reading,
      );
      // What it read is kept; the next run goes on from here, the messages that failed last.
      if (reading.ended) throw reading.ended;
      read += 1;
      total.listed += result.listed;
      total.recorded += result.recorded;
      undelivered = result.undelivered;
      for (const [outcome, count] of Object.entries(result.outcomes))
        total.outcomes[outcome] = (total.outcomes[outcome] ?? 0) + count;
    }
    // Nothing was delivered and the messages asked for had no answer: ANAF may be down.
    if (reading.unsure)
      throw (
        deniedOf(reading) ??
        new EFacturaUnavailable('ANAF nu a livrat niciunul dintre mesajele SPV cerute.')
      );
    const iso = (at: number) => new Date(at).toISOString();
    return {
      from: iso(parts[0]!.from),
      to: iso(parts[read - 1]!.to),
      parts: read,
      ...total,
      ...(undelivered.length ? { undelivered: undelivered.length } : {}),
      ...(gap ? { gap: { from: iso(gap.from), to: iso(gap.to) } } : {}),
    };
  }

  private async readBnr(job: ClaimedJob, held: () => void) {
    const { companyId } = job;
    const stopped = await this.stopped(companyId, 'fx.importBnr');
    if (stopped) return { skipped: stopped };
    requireCondition(
      this.sources.bnr,
      'BNR_UNAVAILABLE',
      'Preluarea cursurilor de la BNR nu este configurată.',
      503,
    );
    const actor: Actor = { actorId: job.actorId, companyId };
    const { fx, evidence, bnr } = this.sources;
    const today = bucharestDate(this.commands.clock());
    // Who turned it on may still import, before anything is asked of BNR.
    const { since, unpublished } = await this.commands.db.read(async (tx) => {
      await this.commands.authorize(tx, actor, 'write', 'fx.importBnr');
      const { success } = await runsOf(tx, companyId, 'fx.importBnr');
      const unpublished = unpublishedOf(success?.result, today);
      return { ...(await fx.reach(tx, today, Object.keys(unpublished))), unpublished };
    });
    let filesReach = '';
    const total = { added: 0, revised: 0 };
    // Every day to today is known, from another company's import: BNR is not asked again.
    if (since === null || since < today)
      for (const { filename, bytes } of await bnr.files(since, today)) {
        held();
        const last = fx.lastDay(bytes);
        if (last > filesReach) filesReach = last;
        if (!(await this.commands.db.read((tx) => fx.adds(tx, bytes)))) continue;
        const hash = sha256(bytes);
        const kept = await evidence.record(actor, derivedId('daily-bnr', job.id, hash), {
          filename,
          mediaType: 'application/xml',
          base64: Buffer.from(bytes).toString('base64'),
        });
        const imported = await fx.importBnr(actor, derivedId('daily-bnr-import', job.id, hash), {
          evidenceId: kept.id,
        });
        total.added += imported.added;
        total.revised += imported.revised;
      }
    const { newest, missing } = await this.commands.db.read((tx) => fx.reach(tx, today));
    // Nothing for more than a week: the feed no longer says what BNR publishes.
    requireCondition(
      newest && daysBetween(newest, today) <= staleDays,
      'BNR_STALE',
      newest
        ? `Cel mai recent curs publicat de BNR este din ${dayName(newest)}: fișierul nu mai este actualizat.`
        : 'BNR nu a publicat niciun curs pentru anul acesta sau pentru cel trecut.',
    );
    // The files read hold every day BNR published after `since`: a banking day before their last
    // that is still missing had no rates.
    const asked = missing.filter((date) => (since === null || date > since) && date < filesReach);
    const kept = Object.fromEntries([
      ...missing.flatMap((date) => (unpublished[date] ? [[date, unpublished[date]]] : [])),
      ...asked.map((date) => [date, today]),
    ]) as Unpublished;
    return { newest, ...total, ...(Object.keys(kept).length ? { unpublished: kept } : {}) };
  }

  /** The daily reading of SPV, for the worker. */
  spvJob(): JobHandler {
    return {
      kind: 'spv.sync',
      interrupted,
      failed,
      readable,
      run: (job, lease) => this.guarded(job, lease, (held) => this.readSpv(job, held)),
    };
  }

  /** The daily import of BNR's rates, for the worker. */
  bnrJob(): JobHandler {
    return {
      kind: 'fx.importBnr',
      interrupted,
      failed,
      readable,
      run: (job, lease) => this.guarded(job, lease, (held) => this.readBnr(job, held)),
    };
  }

  /** The worklist's items: a daily run that fails, until one succeeds or it is turned off. What
   * a reading of SPV could no longer reach (`gap`) is the month's `SPV_COVERAGE_GAP`. */
  detector(): Detector {
    return {
      id: 'schedules',
      kinds: ['schedule.failed'],
      async list({ tx, companyId }, page) {
        const drafts: Draft[] = [];
        const steps = (kind: ScheduleKind): WorkStep[] => [
          { operation: 'automation.schedules.list', by: 'agent', inputHint: {} },
          { operation: 'automation.schedules.enable', by: 'human', inputHint: { kind } },
          { operation: 'automation.schedules.disable', by: 'human', inputHint: { kind } },
        ];
        for (const kind of scheduleKinds) {
          if (!(await rowOf(tx, companyId, kind))) continue;
          const { failure, success, failing } = await runsOf(tx, companyId, kind);
          if (!failing || !failure) continue;
          const error = errorOf(failure);
          drafts.push({
            kind: 'schedule.failed',
            subject: { kind: 'schedule', id: kind },
            severity: 'warn',
            due: null,
            period: null,
            message: `${names[kind]} a eșuat: ${cleanIdentifierText(error)}`,
            // Not the run's time: the same failure the next day is the same item.
            details: {
              schedule: kind,
              detail: error,
              lastSuccess: success?.createdAt.slice(0, 10) ?? null,
            },
            labels: {
              schedule: textLabel('Preluare zilnică'),
              detail: textLabel('Eroare'),
              lastSuccess: dateLabel('Ultima reușită'),
            },
            next: steps(kind),
            cursor: kind,
          });
        }
        const found = drafts
          .sort((a, b) => (a.cursor < b.cursor ? -1 : 1))
          .filter((item) =>
            page.only !== undefined
              ? item.subject.id === page.only
              : page.after === null || item.cursor > page.after,
          );
        const items = found.slice(0, page.limit);
        return { items, next: found.length > page.limit ? items.at(-1)!.cursor : null };
      },
    };
  }
}

/** The banking days on which BNR published nothing, each with the day its files last showed so. */
type Unpublished = Record<string, string>;
/** Those a run need not ask for: what the last one that succeeded learned, for a week. */
function unpublishedOf(result: unknown, today: LocalDate): Unpublished {
  const { unpublished = {} } = (result ?? {}) as { unpublished?: Unpublished };
  return Object.fromEntries(
    Object.entries(unpublished).filter(
      ([, asked]) => daysBetween(asked as LocalDate, today) < askAgainDays,
    ),
  );
}

/** Runs work that waits on another service while its lease is renewed beside it; `held` throws
 * once another worker has taken the job over. */
async function holding<T>(lease: Lease, work: (held: () => void) => Promise<T>) {
  let lost: unknown;
  const timer = setInterval(() => void lease.renew().catch((error) => (lost = error)), heartbeat);
  try {
    return await work(() => {
      if (lost) throw lost;
    });
  } finally {
    clearInterval(timer);
  }
}
