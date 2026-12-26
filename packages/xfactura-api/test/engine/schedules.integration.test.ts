import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import * as inputsAgent from 'xfactura-core/ro/inputs/agent';
import { BnrService, bnrFiles, BNR_URL } from '../../source/engine/adapters/bnr';
import {
  EFacturaMessageLimited,
  EFacturaRateLimited,
  EFacturaRefused,
  EFacturaUnauthorized,
} from '../../source/engine/adapters/anaf-efactura';
import { evidence, fxRates, jobs, schedules, spvSyncWindows } from '../../source/engine/db/schema';
import { EFacturaUnavailable } from '../../source/engine/adapters/efactura';
import type { ActionView } from '../../source/engine/kernel/actions';
import type { Actor } from '../../source/engine/kernel/commands';
import { workKinds, type WorkItem } from '../../source/engine/kernel/work';
import { nextSlot } from '../../source/engine/kernel/jobs';
import { nextRun } from '../../source/engine/modules/schedules';
import { dueWindows } from '../../source/engine/modules/spv';
import { FakeBnr } from './fakes/bnr';
import { FakeEFactura } from './fakes/efactura';
import { invoiceXml } from './fixtures/invoice';
import { journal, scenario, type Scenario } from './scenario';

/*
 * The daily runs: SPV's messages and BNR's rates, turned on by a person and done by the worker.
 * ANAF and BNR are simulated; nothing here calls either.
 */

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

const day = 86_400_000;
const cui = '18547290';
type Kind = 'spv.sync' | 'fx.importBnr';
type Run = {
  kind: Kind;
  enabled: boolean;
  by: string | null;
  nextRunAt: string | null;
  paused: boolean;
  running: boolean;
  lastSuccess: { at: string; result: Record<string, unknown> } | null;
  lastFailure: { at: string; error: string } | null;
  failing: boolean;
};

async function setup() {
  const efactura = new FakeEFactura();
  const bnr = new FakeBnr();
  const s = await scenario({ cui, efactura, bnr, clock: () => efactura.now });
  open.push(s);
  /** What ANAF was asked to list, and refusals to script. */
  const asked: { from: number; to: number }[] = [];
  const fail: { at?: number; error?: Error } = {};
  /** The messages ANAF does not deliver, and every download asked for. */
  const withheld = new Map<string, Error>();
  const downloads: string[] = [];
  const download = efactura.download.bind(efactura);
  efactura.download = async (input) => {
    downloads.push(input.messageId);
    const error = withheld.get(input.messageId);
    if (error) throw error;
    return download(input);
  };
  /** The identifier of the message delivered last. */
  const last = async () =>
    (
      await list({ cif: cui, from: 0, to: efactura.now + day, page: 1 }).then(async ({ pages }) =>
        list({ cif: cui, from: 0, to: efactura.now + day, page: pages }),
      )
    ).messages.at(-1)!.id;
  const list = efactura.messages.bind(efactura);
  efactura.messages = async (input) => {
    if (input.page === 1) asked.push({ from: input.from, to: input.to });
    if (fail.error && asked.length >= (fail.at ?? 1)) throw fail.error;
    return list(input);
  };
  const enable = (kind: Kind, actor: Actor = s.owner) =>
    s.invoke<Run>(actor, 'automation.schedules.enable', { kind });
  const read = async (kind: Kind, actor: Actor = s.owner) =>
    (await s.list<Run>(actor, 'automation.schedules.list')).find((item) => item.kind === kind)!;
  /** The worker's jobs, until none is left. */
  const work = async () => {
    while (await s.engine.jobs.runOne());
  };
  /** The next slot comes: the schedule's own, brought to now. */
  const slot = async () => {
    await s.db.write((tx) => tx.update(schedules).set({ nextRunAt: Date.now() - 1000 }));
    const queued = await s.engine.jobs.enqueueDue();
    await work();
    return queued;
  };
  const items = (kind: string, actor: Actor = s.owner) =>
    s.work<WorkItem>(actor, { kinds: [kind] });
  const deliver = (number: string, date?: string) =>
    efactura.deliver(
      cui,
      invoiceXml({ company: cui, counterparty: '26000020', number, ...(date ? { date } : {}) }),
    );
  return {
    ...{ s, efactura, bnr, asked, fail, enable, read, work, slot, items, deliver },
    ...{ withheld, downloads, last, cui },
  };
}

type Finding = { code: string; severity: string; message: string; acknowledge?: boolean };
const findingsOf = (request: ActionView) => (request.preview as { findings: Finding[] }).findings;

/** An entry of March: a month without any asks a person for nothing. */
const entered = async (s: Scenario) =>
  s.book(
    'ledger.general',
    journal((await s.evidence('nota.pdf')).id, [
      { account: '628', side: 'D', amount: '1.00' },
      { account: '5311', side: 'C', amount: '1.00' },
    ]),
  );

/** A file of these rates imported by hand. */
async function importRates(s: Scenario, bnr: FakeBnr, today = '2026-03-10') {
  const [file] = await bnr.files(null, today);
  const { id } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
    filename: file!.filename,
    mediaType: 'application/xml',
    base64: Buffer.from(file!.bytes).toString('base64'),
  });
  return s.invoke(s.owner, 'fx.importBnr', { evidenceId: id });
}

describe('what a scheduled reading asks ANAF for', () => {
  const now = Date.parse('2026-08-01T06:00:00Z');
  const horizon = now - 60 * day + 3_600_000;

  test('the 60 days ANAF lists, in parts of ten that join, when nothing was read', () => {
    const { parts, gap } = dueWindows([], now);
    expect(gap).toBeNull();
    expect(parts[0]!.from).toBe(horizon);
    expect(parts.at(-1)!.to).toBe(now);
    for (const [index, part] of parts.entries()) {
      expect(part.to - part.from).toBeLessThanOrEqual(10 * day);
      if (index) expect(part.from).toBe(parts[index - 1]!.to);
    }
  });

  test('from the first instant left uncovered, a day earlier, and never past the horizon', () => {
    const at = (days: number) => now - days * day;
    // Read to three days ago.
    expect(dueWindows([{ from: horizon - day, to: at(3) }], now).parts).toEqual([
      { from: at(4), to: now },
    ]);
    // A hole twenty days ago is read again, whatever was read after it.
    expect(
      dueWindows(
        [
          { from: horizon - day, to: at(20) },
          { from: at(15), to: at(1) },
        ],
        now,
      ).parts[0]!.from,
    ).toBe(at(21));
    // Nothing for 70 days: what ANAF no longer lists is named.
    expect(dueWindows([{ from: at(90), to: at(70) }], now)).toMatchObject({
      gap: { from: at(70), to: horizon },
      parts: [{ from: horizon }, {}, {}, {}, {}, {}],
    });
  });
});

describe('the daily reading of SPV', () => {
  test('is off until a person turns it on, then imports what arrives, every day', async () => {
    const { s, efactura, asked, enable, read, work, slot, deliver } = await setup();
    deliver('F-1');
    await work();
    expect(await s.engine.jobs.enqueueDue()).toBe(0);
    expect(asked).toEqual([]);
    expect(await read('spv.sync')).toMatchObject({ enabled: false, by: null, nextRunAt: null });

    // Neither an agent, nor who may not write, turns it on.
    const grant = await s.invoke<{ id: string }>(s.owner, 'agents.issue', {
      name: 'Agent',
      scopes: ['toolset:inbox', 'toolset:reference'],
      expiresAt: s.expiresIn(7),
    });
    const agent: Actor = { ...s.owner, agentId: grant.id };
    expect((await s.refused(enable('spv.sync', agent)))?.code).toBeDefined();
    expect(
      (
        await s.refused(
          (async () => s.engine.schedules.enable(agent, 'cheie-agent-1', { kind: 'spv.sync' }))(),
        )
      )?.code,
    ).toBe('AGENT_SCOPE');
    expect((await s.refused(enable('spv.sync', s.viewer)))?.code).toBeDefined();
    expect(await s.db.read((tx) => tx.select().from(schedules))).toEqual([]);

    expect(await enable('spv.sync')).toMatchObject({
      enabled: true,
      by: s.owner.actorId,
      running: true,
    });
    await work();
    expect(await read('spv.sync', agent)).toMatchObject({
      running: false,
      failing: false,
      lastSuccess: { result: { listed: 1, recorded: 1, outcomes: { created: 1 } } },
    });
    expect(asked).toHaveLength(6);
    expect(asked.every(({ from, to }) => to - from <= 60 * day && to <= efactura.now)).toBe(true);

    efactura.advance(day);
    deliver('F-2');
    asked.length = 0;
    expect(await slot()).toBe(1);
    // One call for the day, overlapping the last; nothing recorded twice.
    expect(asked).toHaveLength(1);
    expect((await read('spv.sync')).lastSuccess!.result).toMatchObject({ recorded: 1, parts: 1 });
    expect(await s.list(s.owner, 'documents.list')).toHaveLength(2);
    // The slot is the day's: the worker does not queue it twice.
    expect(await s.engine.jobs.enqueueDue()).toBe(0);
  }, 60_000);

  test('a refusal stops the run, raises an item, and the next goes on from what was read', async () => {
    const { s, efactura, asked, fail, enable, read, work, slot, items, deliver } = await setup();
    deliver('F-1');
    fail.at = 4;
    fail.error = new EFacturaRateLimited('ANAF a refuzat apelul: prea multe apeluri.');
    await enable('spv.sync');
    await work();
    // Not asked again after the refusal, nor before the next day.
    expect(asked).toHaveLength(4);
    await work();
    expect(asked).toHaveLength(4);
    expect(await s.db.read((tx) => tx.select().from(spvSyncWindows))).toHaveLength(3);
    expect(await read('spv.sync')).toMatchObject({
      failing: true,
      lastSuccess: null,
      lastFailure: { error: 'ANAF a refuzat apelul: prea multe apeluri.' },
    });
    const [item] = await items('schedule.failed');
    expect(item).toMatchObject({
      severity: 'warn',
      message:
        'Citirea zilnică a mesajelor SPV a eșuat: ANAF a refuzat apelul: prea multe apeluri.',
    });

    const reached = asked[2]!.to;
    delete fail.error;
    asked.length = 0;
    efactura.advance(day);
    await slot();
    expect(asked[0]!.from).toBe(reached - day);
    expect(await read('spv.sync')).toMatchObject({ failing: false });
    expect(await items('schedule.failed')).toEqual([]);
    expect(await s.list(s.owner, 'documents.list')).toHaveLength(1);
  }, 60_000);

  test('a company’s pause stops it, also a run already queued; so does turning it off', async () => {
    const { s, asked, enable, read, work, slot } = await setup();
    await enable('spv.sync');
    await s.invoke(s.viewer, 'automation.pause', {
      scope: 'company',
      reason: 'Verificăm mesajele primite',
    });
    await work();
    expect(asked).toEqual([]);
    expect(await read('spv.sync')).toMatchObject({
      paused: true,
      running: false,
      failing: false,
      lastSuccess: null,
    });
    await s.invoke(s.reviewer, 'automation.resume', {
      scope: 'company',
      reason: 'Mesajele au fost verificate',
    });
    await slot();
    expect(asked).toHaveLength(6);

    await enable('spv.sync');
    await s.invoke(s.owner, 'automation.schedules.disable', { kind: 'spv.sync' });
    await work();
    expect(asked).toHaveLength(6);
    expect(await slot()).toBe(0);
    expect(await read('spv.sync')).toMatchObject({ enabled: false, failing: false });
  }, 60_000);

  test('runs under the person’s authority: once they leave, it fails until another takes it', async () => {
    const { s, asked, enable, read, work, slot, items } = await setup();
    await enable('spv.sync', s.reviewer);
    await work();
    const { length } = asked;
    await s.invoke(s.owner, 'company.revoke', { userId: s.reviewer.actorId });
    await slot();
    expect(asked).toHaveLength(length);
    expect(await items('schedule.failed')).toHaveLength(1);
    expect(await enable('spv.sync')).toMatchObject({ by: s.owner.actorId });
    await work();
    expect(await read('spv.sync')).toMatchObject({ failing: false });
    expect(await s.db.read((tx) => tx.select().from(schedules))).toHaveLength(1);
  }, 60_000);

  test('what ANAF no longer lists is named by the run, and holds the month’s close', async () => {
    const { s, efactura, enable, read, work, slot } = await setup();
    await enable('spv.sync');
    await work();
    const reached = new Date(efactura.now).toISOString();
    efactura.advance(75 * day);
    await slot();
    expect((await read('spv.sync')).lastSuccess!.result).toMatchObject({ gap: { from: reached } });
    await entered(s);
    const gap = async () =>
      findingsOf(await s.close('2026-03')).find((f) => f.code === 'SPV_COVERAGE_GAP')!;
    // No reading reaches those days any more, so the close waits for a person's word on them.
    expect(await gap()).toMatchObject({ severity: 'block', acknowledge: true });
    expect((await gap()).message).toContain('ANAF nu le mai afișează după 60 de zile');
    await s.confirm(
      '2026-03',
      'SPV_COVERAGE_GAP',
      'Facturile au fost verificate pe portalul ANAF.',
    );
    expect((await s.closeApproved('2026-03')).status).toBe('executed');
  }, 60_000);

  for (const way of ['set aside', 'imported'] as const)
    test(`a message ANAF does not deliver holds its month until it is ${way}`, async () => {
      const {
        s,
        efactura,
        cui: company,
        enable,
        work,
        slot,
        items,
        deliver,
        withheld,
        last,
      } = await setup();
      deliver('F-1', '2026-03-09');
      const id = await last();
      const archive = await efactura.download({ cif: company, messageId: id });
      withheld.set(id, new EFacturaRefused('Fișierul nu poate fi descărcat.'));
      await enable('spv.sync');
      await work();
      efactura.advance(25 * day);
      await slot();
      await entered(s);
      const undelivered = async () =>
        findingsOf(await s.close('2026-03')).filter((f) => f.message.includes('nu a livrat'));
      const [held, ...others] = await undelivered();
      expect(others).toEqual([]);
      expect(held).toMatchObject({ code: 'SPV_COVERAGE_GAP', severity: 'block' });
      // The message itself is what a person answers for, not the month's finding.
      expect(held).not.toHaveProperty('acknowledge');
      if (way === 'set aside') {
        const [item] = await items('spv.message');
        await s.invoke(s.owner, 'work.dispose', {
          id: item!.id,
          fingerprint: item!.fingerprint,
          disposition: 'dealt_with',
          reason: 'Factura a fost primită pe e-mail',
        });
      } else {
        const { id: evidenceId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
          filename: 'mesaj.zip',
          mediaType: 'application/zip',
          base64: Buffer.from(archive).toString('base64'),
        });
        await s.invoke(s.owner, 'spv.importArchive', { evidenceId });
        // Read, it is an invoice like the others: the month now waits for its booking.
        expect(findingsOf(await s.close('2026-03')).map((f) => f.code)).toContain(
          'EFACTURA_UNBOOKED',
        );
        await s.invoke(s.owner, 'profile.record', {
          axis: 'vat.status',
          value: 'non_vat',
          effectiveFrom: '2026-01-01',
          evidenceId,
        });
        const [document] = await s.list<{ id: string }>(s.owner, 'documents.list');
        await s.book('invoices.recognize', {
          documentId: document!.id,
          account: '628',
          deduction: 'none',
        });
      }
      expect(await undelivered()).toEqual([]);
      // The year's first days, before the first reading, are the owner's to answer for.
      await s.confirm('2026-03', 'SPV_COVERAGE_GAP', 'Facturile au fost verificate pe portal.');
      expect((await s.closeApproved('2026-03')).status).toBe('executed');
    }, 60_000);

  test('two runs at once are one: the other is skipped, and a reading by hand meets no key', async () => {
    const { s, efactura, enable, read, deliver, downloads } = await setup();
    deliver('F-1');
    await enable('spv.sync');
    await s.db.write((tx) => tx.update(schedules).set({ nextRunAt: Date.now() - 1000 }));
    expect(await s.engine.jobs.enqueueDue()).toBe(1);
    await Promise.all([s.engine.jobs.runOne(), s.engine.jobs.runOne()]);
    const results = (await s.db.read((tx) => tx.select().from(jobs))).map(
      (row) => [row.status, (row.result as { skipped?: string }).skipped] as const,
    );
    expect(results.toSorted()).toEqual(
      [
        ['done', 'running'],
        ['done', undefined],
      ].toSorted() as never,
    );
    expect(await read('spv.sync')).toMatchObject({ failing: false, lastFailure: null });
    expect(downloads).toHaveLength(1);

    // Two readings that both downloaded a message record it once.
    deliver('F-2');
    const window = {
      from: new Date(efactura.now - day).toISOString(),
      to: new Date(efactura.now).toISOString(),
    };
    const both = await Promise.all([
      s.invoke<{ recorded: number }>(s.owner, 'spv.sync', window),
      s.invoke<{ recorded: number }>(s.owner, 'spv.sync', window),
    ]);
    expect(downloads).toHaveLength(3);
    expect(both.map((item) => item.recorded).toSorted()).toEqual([0, 1]);
    expect(await s.list(s.owner, 'documents.list')).toHaveLength(2);
  }, 60_000);

  test('an unexpected error is told in words, never with the statement or its values', async () => {
    const { s, fail, enable, read, work, items } = await setup();
    const secret = 'insert into "acc_spv_messages" values (?) params: POPESCU ANA';
    fail.error = Object.assign(new Error(secret), { code: 'SQLITE_CONSTRAINT' });
    const logged: unknown[] = [];
    const log = console.error;
    console.error = (...parts: unknown[]) => void logged.push(...parts);
    try {
      await enable('spv.sync');
      await work();
    } finally {
      console.error = log;
    }
    const error = 'Lucrarea s-a oprit din cauza unei erori interne; se reia la următoarea rulare.';
    for (const actor of [s.owner, s.viewer]) {
      expect((await read('spv.sync', actor)).lastFailure).toMatchObject({ error });
      expect((await items('schedule.failed', actor))[0]!.message).toEndWith(error);
    }
    const [stored] = await s.db.read((tx) => tx.select().from(jobs));
    expect(JSON.stringify([stored, logged])).not.toContain('POPESCU');
    expect(JSON.stringify(logged)).toContain('SQLITE_CONSTRAINT');
  }, 60_000);

  test('a message ANAF does not deliver holds up no other, and is asked for until it comes', async () => {
    const { s, efactura, enable, read, work, slot, items, deliver, withheld, downloads, last } =
      await setup();
    deliver('F-1');
    const id = await last();
    withheld.set(id, new EFacturaRefused('Fișierul nu poate fi descărcat.'));
    deliver('F-2');
    await enable('spv.sync');
    await work();
    expect(await read('spv.sync')).toMatchObject({
      failing: false,
      lastSuccess: { result: { recorded: 1, undelivered: 1 } },
    });
    expect(await s.list(s.owner, 'documents.list')).toHaveLength(1);
    const [item, ...others] = await items('spv.message');
    expect(others).toEqual([]);
    expect(item).toMatchObject({ severity: 'warn', subject: { kind: 'spvMessage', id } });
    expect(item!.message).toBe(
      `ANAF nu livrează mesajul SPV ${id} din 10.03.2026 (factură primită): Fișierul nu poate fi descărcat. Mesajul este cerut din nou la citirile din zilele următoare.`,
    );

    // Once a day, by whoever reads; also after the 60 days ANAF lists it for.
    const tries = () => downloads.filter((item) => item === id).length;
    await slot();
    expect(tries()).toBe(1);
    for (let days = 0; days < 7; days++) {
      efactura.advance(10 * day);
      await slot();
    }
    expect(tries()).toBe(8);
    const { preview } = await s.close('2026-03');
    expect(JSON.stringify(preview)).toContain('ANAF nu a livrat toate mesajele SPV');
    withheld.clear();
    efactura.advance(day);
    await slot();
    expect(await s.list(s.owner, 'documents.list')).toHaveLength(2);
    expect(await items('spv.message')).toEqual([]);
    await slot();
    expect(tries()).toBe(9);
  }, 120_000);

  test('its archive downloaded by hand and imported, it waits no more', async () => {
    const {
      s,
      efactura,
      cui: company,
      enable,
      work,
      slot,
      items,
      deliver,
      withheld,
      downloads,
      last,
    } = await setup();
    deliver('F-1');
    const id = await last();
    const archive = await efactura.download({ cif: company, messageId: id });
    withheld.set(id, new EFacturaRefused('Fișierul nu poate fi descărcat.'));
    await enable('spv.sync');
    await work();
    expect(await items('spv.message')).toHaveLength(1);
    const { id: evidenceId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: 'mesaj.zip',
      mediaType: 'application/zip',
      base64: Buffer.from(archive).toString('base64'),
    });
    await s.invoke(s.owner, 'spv.importArchive', { evidenceId });
    expect(await items('spv.message')).toEqual([]);
    const before = downloads.length;
    efactura.advance(day);
    await slot();
    expect(downloads).toHaveLength(before);
    expect(await s.list(s.owner, 'documents.list')).toHaveLength(1);
  }, 60_000);

  test('a person sets such a message aside with a reason, and it is asked for no more', async () => {
    const { s, efactura, enable, work, slot, items, deliver, withheld, downloads, last } =
      await setup();
    deliver('F-1');
    withheld.set(await last(), new EFacturaRefused('Fișierul nu poate fi descărcat.'));
    await enable('spv.sync');
    await work();
    const [item] = await items('spv.message');
    await s.invoke(s.owner, 'work.dispose', {
      id: item!.id,
      fingerprint: item!.fingerprint,
      disposition: 'dealt_with',
      reason: 'Factura a fost primită pe e-mail',
    });
    expect(await items('spv.message')).toEqual([]);
    efactura.advance(day);
    await slot();
    expect(downloads).toHaveLength(1);
  }, 60_000);

  test('a message ANAF answers 5xx for waits like a refused one, and stops no later invoice', async () => {
    const { s, efactura, enable, read, work, slot, items, deliver, withheld, last } = await setup();
    deliver('F-1');
    const id = await last();
    withheld.set(id, new EFacturaUnavailable('ANAF a răspuns 500.'));
    deliver('F-2');
    await enable('spv.sync');
    await work();
    for (let days = 0; days < 10; days++) {
      efactura.advance(day);
      deliver(`N-${days}`);
      await slot();
    }
    expect(await read('spv.sync')).toMatchObject({ failing: false, lastFailure: null });
    expect(await s.list(s.owner, 'documents.list')).toHaveLength(11);
    expect((await items('spv.message')).map((item) => item.subject.id)).toEqual([id]);
    withheld.clear();
    efactura.advance(day);
    await slot();
    expect(await s.list(s.owner, 'documents.list')).toHaveLength(12);
    expect(await items('spv.message')).toEqual([]);
  }, 120_000);

  test('the downloads of one message used up, by ANAF’s count or ours, hold up no other', async () => {
    const { s, enable, read, work, items, deliver, withheld, last } = await setup();
    deliver('F-1');
    withheld.set(
      await last(),
      new EFacturaMessageLimited('S-au facut deja 10 descarcari de mesaj in cursul zilei'),
    );
    deliver('F-2');
    await enable('spv.sync');
    await work();
    expect(await read('spv.sync')).toMatchObject({ failing: false });
    expect(await s.list(s.owner, 'documents.list')).toHaveLength(1);
    expect((await items('spv.message'))[0]!.message).toContain(
      'S-au facut deja 10 descarcari de mesaj in cursul zilei. Mesajul este cerut',
    );
  }, 60_000);

  test('five unanswered messages at the head hold back the others a day, never for good', async () => {
    const { s, efactura, enable, read, work, slot, items, deliver, withheld, downloads, last } =
      await setup();
    const bad: string[] = [];
    for (let index = 0; index < 5; index++) {
      deliver(`B-${index}`);
      bad.push(await last());
      withheld.set(bad.at(-1)!, new EFacturaUnavailable('The operation timed out.'));
    }
    deliver('F-1');
    const documents = async () => (await s.list(s.owner, 'documents.list')).length;
    await enable('spv.sync');
    await work();
    // Three in a row: ANAF may be down. The run says so, not the messages.
    expect(downloads).toEqual(bad.slice(0, 3));
    expect(await read('spv.sync')).toMatchObject({
      failing: true,
      lastFailure: { error: 'The operation timed out.' },
    });
    expect(await items('spv.message')).toEqual([]);
    // The next day the two left and the invoice come first: ANAF delivers, so all five are named.
    efactura.advance(day);
    deliver('F-2');
    await slot();
    expect(await documents()).toBe(2);
    expect(await read('spv.sync')).toMatchObject({ failing: false });
    expect((await items('spv.message')).map((item) => item.subject.id).toSorted()).toEqual(
      bad.toSorted(),
    );
    expect((await items('spv.message'))[0]!.message).toContain('ANAF nu a răspuns. Mesajul');
    // From then on they are asked for after the new ones, in turn, and a day without new ones
    // is no failure.
    downloads.length = 0;
    for (let days = 0; days < 5; days++) {
      efactura.advance(day);
      if (days !== 2) deliver(`N-${days}`);
      await slot();
      expect(await read('spv.sync')).toMatchObject({ failing: false });
    }
    expect(await documents()).toBe(6);
    for (const id of bad)
      expect(downloads.filter((item) => item === id).length).toBeGreaterThanOrEqual(2);
    // One of them delivered at last is read when its turn comes.
    withheld.delete(bad[4]!);
    for (let days = 0; days < 2; days++) {
      efactura.advance(day);
      await slot();
    }
    expect(await documents()).toBe(7);
    expect(await items('spv.message')).toHaveLength(4);
  }, 120_000);

  test('unanswered messages between others end no run; once ANAF delivers, all left are named', async () => {
    const { s, efactura, enable, read, work, slot, items, deliver, withheld, downloads, last } =
      await setup();
    const send = async (pattern: string, name: string) => {
      for (const [index, kind] of [...pattern].entries()) {
        deliver(`${name}-${index}`);
        if (kind === 'x')
          withheld.set(await last(), new EFacturaUnavailable('ANAF a răspuns 500.'));
      }
    };
    await send('xx.xx.', 'A');
    await enable('spv.sync');
    await work();
    expect(await read('spv.sync')).toMatchObject({ failing: false });
    expect(downloads).toHaveLength(6);
    expect(await s.list(s.owner, 'documents.list')).toHaveLength(2);
    expect(await items('spv.message')).toHaveLength(4);
    // Six more at the head: two days of failed runs. The third delivers, and asks again for three
    // of those waiting; the others are named too.
    efactura.advance(day);
    await send('xxxxxx.', 'B');
    for (const failing of [true, true, false]) {
      await slot();
      expect(await read('spv.sync')).toMatchObject({ failing });
      expect(await items('spv.message')).toHaveLength(failing ? 4 : 10);
      efactura.advance(day);
    }
    expect(await s.list(s.owner, 'documents.list')).toHaveLength(3);
  }, 120_000);

  test('ANAF down for days is the run’s failure, not the messages’, and nothing is lost', async () => {
    const { s, efactura, enable, read, work, slot, items, deliver, withheld, last } = await setup();
    const fails = async (number: string) => {
      deliver(number);
      withheld.set(await last(), new EFacturaUnavailable('ANAF a răspuns 503.'));
    };
    await fails('F-0');
    const first = await last();
    for (let index = 1; index < 8; index++) await fails(`F-${index}`);
    await enable('spv.sync');
    await work();
    // The messages of each part wait their turn: from the third day those asked for on three days
    // are named beside the failed run, which goes on failing.
    for (let days = 0; days < 6; days++) {
      expect(await read('spv.sync')).toMatchObject({ failing: true, lastSuccess: null });
      expect(await items('schedule.failed')).toHaveLength(1);
      const named = (await items('spv.message')).map((item) => item.subject.id);
      expect(named.length).toBe(days < 2 ? 0 : days < 5 ? 3 : 4);
      if (named.length) expect(named).toContain(first);
      efactura.advance(day);
      await slot();
    }
    expect((await read('spv.sync')).lastFailure!.error).toBe(
      'ANAF nu a livrat niciunul dintre mesajele SPV cerute.',
    );
    // By hand, the same: the messages are listed as not delivered.
    const byHand = await s.invoke<{ undelivered: string[]; recorded: number }>(
      s.owner,
      'spv.sync',
      {
        from: new Date(efactura.now - day).toISOString(),
        to: new Date(efactura.now).toISOString(),
      },
    );
    expect([byHand.recorded, byHand.undelivered.length]).toEqual([0, 8]);
    // Back the same day: a reading does not wait for tomorrow to ask again.
    withheld.clear();
    await slot();
    expect(await read('spv.sync')).toMatchObject({ failing: false });
    expect(await s.list(s.owner, 'documents.list')).toHaveLength(8);
    expect(await items('spv.message')).toEqual([]);
  }, 120_000);

  // A 401 or 403 on one download ends no run: after the list was given it may be the message's own.
  test('a call limit or a missing authorization ends the run, which keeps what it read', async () => {
    for (const error of [
      new EFacturaRateLimited('ANAF a refuzat apelul: prea multe apeluri.'),
      new EFacturaUnauthorized('Autorizarea ANAF a expirat: reconectați compania la SPV.'),
    ]) {
      const { s, efactura, enable, read, work, slot, items, deliver, withheld, downloads, last } =
        await setup();
      deliver('F-1');
      deliver('F-2');
      withheld.set(await last(), error);
      deliver('F-3');
      await enable('spv.sync');
      await work();
      expect(await read('spv.sync')).toMatchObject({
        failing: true,
        lastSuccess: null,
        lastFailure: { error: error.message },
      });
      expect(await items('spv.message')).toEqual([]);
      expect(downloads).toHaveLength(2);
      expect(await s.list(s.owner, 'documents.list')).toHaveLength(1);
      // The five parts before the messages' own, which is read again.
      expect(await s.db.read((tx) => tx.select().from(spvSyncWindows))).toHaveLength(5);
      withheld.clear();
      efactura.advance(day);
      await slot();
      expect(downloads).toHaveLength(4);
      expect(await s.list(s.owner, 'documents.list')).toHaveLength(3);
    }
  }, 60_000);

  const denied =
    'ANAF refuză accesul la mesajele SPV ale companiei: verificați autorizarea în SPV.';

  test('a message ANAF answers 401 or 403 for waits, and stops no later invoice', async () => {
    for (const status of [401, 403]) {
      const { s, efactura, enable, read, work, slot, items, deliver, withheld, last } =
        await setup();
      deliver('F-1');
      const id = await last();
      withheld.set(id, new EFacturaRefused(`ANAF a răspuns ${status}: `, status));
      deliver('F-2');
      await enable('spv.sync');
      await work();
      for (let days = 0; days < 5; days++) {
        efactura.advance(day);
        if (days !== 2) deliver(`N-${days}`);
        await slot();
      }
      expect(await read('spv.sync')).toMatchObject({ failing: false, lastFailure: null });
      expect(await s.list(s.owner, 'documents.list')).toHaveLength(5);
      const [item, ...others] = await items('spv.message');
      expect([item!.subject.id, others]).toEqual([id, []]);
      expect(item!.message).toContain(`: ANAF a răspuns ${status}. Mesajul este cerut`);
    }
  }, 120_000);

  test('three refused accesses in a row end the run, which says so; a mix is no answer', async () => {
    const { s, efactura, enable, read, work, slot, items, deliver, withheld, last } = await setup();
    const refused = async (count: number) => {
      for (let index = 0; index < count; index++) {
        deliver(`R-${efactura.now}-${index}`);
        withheld.set(await last(), new EFacturaRefused('ANAF a răspuns 403: ', 403));
      }
    };
    const error = async () => (await read('spv.sync')).lastFailure!.error;
    await refused(3);
    await enable('spv.sync');
    await work();
    expect(await error()).toBe(denied);
    expect(await items('spv.message')).toEqual([]);
    // Nothing new to ask for: the three waiting are refused again.
    efactura.advance(day);
    await slot();
    expect(await read('spv.sync')).toMatchObject({ failing: true });
    expect(await error()).toBe(denied);
    expect(await items('spv.message')).toEqual([]);
    // By hand, the same.
    const byHand = () =>
      s.invoke<{ stopped?: string }>(s.owner, 'spv.sync', {
        from: new Date(efactura.now - day).toISOString(),
        to: new Date(efactura.now).toISOString(),
      });
    await refused(3);
    efactura.advance(60_000);
    expect((await byHand()).stopped).toBe(denied);
    // Two refused and one unanswered: ANAF did not answer.
    await refused(2);
    deliver('T-1');
    withheld.set(await last(), new EFacturaUnavailable('ANAF nu a răspuns.'));
    efactura.advance(60_000);
    expect((await byHand()).stopped).toBe('ANAF nu a răspuns.');
    withheld.clear();
    efactura.advance(day);
    await slot();
    expect(await read('spv.sync')).toMatchObject({ failing: false });
    expect(await s.list(s.owner, 'documents.list')).toHaveLength(9);
  }, 60_000);

  test('a refused access to the list ends the run and says so', async () => {
    const { fail, enable, read, work, deliver, downloads } = await setup();
    deliver('F-1');
    fail.error = new EFacturaRefused('ANAF a răspuns 401: ', 401);
    await enable('spv.sync');
    await work();
    expect(downloads).toEqual([]);
    expect(await read('spv.sync')).toMatchObject({ failing: true, lastFailure: { error: denied } });
  }, 60_000);

  test('a message asked for in vain on three days is named, and can be set aside', async () => {
    const { s, efactura, enable, read, work, slot, items, deliver, withheld, last } = await setup();
    for (let index = 0; index < 3; index++) {
      deliver(`F-${index}`);
      withheld.set(await last(), new EFacturaUnavailable('ANAF a răspuns 503.'));
    }
    await enable('spv.sync');
    await work();
    // More readings of one day are one day.
    for (let times = 0; times < 3; times++) await slot();
    expect(await items('spv.message')).toEqual([]);
    efactura.advance(day);
    await slot();
    expect(await items('spv.message')).toEqual([]);
    expect(await read('spv.sync')).toMatchObject({ failing: true });
    efactura.advance(day);
    await slot();
    const named = await items('spv.message');
    expect(named).toHaveLength(3);
    for (const item of named)
      await s.invoke(s.owner, 'work.dispose', {
        id: item.id,
        fingerprint: item.fingerprint,
        disposition: 'dealt_with',
        reason: 'Factura a fost primită pe e-mail',
      });
    expect(await items('spv.message')).toEqual([]);
    efactura.advance(day);
    await slot();
    expect(await read('spv.sync')).toMatchObject({ failing: false });
  }, 60_000);

  test('an internal error during a download is told in general, without its values', async () => {
    const { s, enable, read, work, deliver, withheld, last } = await setup();
    deliver('F-1');
    withheld.set(await last(), new Error('Failed query: select "access_sealed" params: SEALED'));
    const logged = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await enable('spv.sync');
      await work();
      expect(logged).toHaveBeenCalled();
      expect(JSON.stringify(logged.mock.calls)).not.toContain('SEALED');
    } finally {
      logged.mockRestore();
    }
    for (const actor of [s.owner, s.viewer])
      expect((await read('spv.sync', actor)).lastFailure!.error).toStartWith(
        'Lucrarea s-a oprit din cauza unei erori interne',
      );
  }, 60_000);

  test('a failure that quotes a CNP is read without it by who may not read personal data', async () => {
    const { s, fail, enable, read, work, items } = await setup();
    const cnp = '1800101400016';
    fail.error = new EFacturaRefused(`Cumpărătorul ${cnp} nu a fost găsit.`);
    await enable('spv.sync');
    await work();
    expect((await read('spv.sync')).lastFailure!.error).toContain(cnp);
    expect(JSON.stringify(await read('spv.sync', s.viewer))).not.toContain(cnp);
    expect(JSON.stringify(await items('schedule.failed', s.viewer))).not.toContain(cnp);
  }, 60_000);
});

describe('the daily import of BNR’s rates', () => {
  test('imports what is new through the usual path, and asks for nothing it knows', async () => {
    const { s, efactura, bnr, enable, read, work, slot } = await setup();
    bnr.publishDays('2025-01-02', '2026-03-06', '5.0900');
    bnr.publish('2026-03-09', '5.0901');
    bnr.publish('2026-03-10', '5.0912');
    await enable('fx.importBnr');
    await work();
    const rates = () =>
      s.list<{ date: string; rate: string }>(s.owner, 'fx.rates', {
        currency: 'EUR',
        from: '2026-03-09',
        to: '2026-03-31',
      });
    expect((await rates()).map((row) => [row.date, row.rate])).toEqual([
      ['2026-03-09', '5.0901'],
      ['2026-03-10', '5.0912'],
    ]);
    expect(await read('fx.importBnr')).toMatchObject({
      lastSuccess: { result: { revised: 0, newest: '2026-03-10' } },
    });
    // Today's are known: BNR is not asked again.
    await slot();
    expect(bnr.asked).toEqual([{ since: null, today: '2026-03-10' }]);
    // A day without new rates keeps no file.
    efactura.advance(day);
    await slot();
    expect(bnr.asked.at(-1)).toEqual({ since: '2026-03-10', today: '2026-03-11' });
    expect(await s.db.read((tx) => tx.select().from(evidence))).toHaveLength(1);
    expect(await s.work(s.owner, { kinds: ['evidence.unused'] })).toEqual([]);
    bnr.publish('2026-03-11', '5.0950');
    await slot();
    expect(await rates()).toHaveLength(3);
  }, 60_000);

  test('asks from the first banking day missing, whatever day is known after it', async () => {
    const { s, bnr, enable, work, slot } = await setup();
    const known = new FakeBnr();
    known.publishDays('2025-01-02', '2026-03-10', '5.0900');
    // One Wednesday; the holidays are no hole.
    known.days.delete('2026-02-11');
    for (const holiday of ['2025-04-18', '2025-12-25', '2026-01-02', '2026-01-06'])
      known.days.delete(holiday);
    await importRates(s, known);
    bnr.publishDays('2025-01-02', '2026-03-10', '5.0900');
    await enable('fx.importBnr');
    await work();
    expect(bnr.asked).toEqual([{ since: '2026-02-10', today: '2026-03-10' }]);
    const rates = await s.list(s.owner, 'fx.rates', {
      currency: 'EUR',
      from: '2026-02-11',
      to: '2026-02-11',
    });
    expect(rates).toHaveLength(1);
    await slot();
    expect(bnr.asked).toHaveLength(1);
  }, 60_000);

  test('a banking day BNR published nothing on is looked for once a week', async () => {
    const { efactura, bnr, enable, work, slot, read } = await setup();
    bnr.publishDays('2025-01-02', '2026-04-03', '5.0900');
    bnr.days.delete('2025-07-16');
    bnr.days.delete('2026-02-11');
    await enable('fx.importBnr');
    await work();
    expect((await read('fx.importBnr')).lastSuccess!.result).toMatchObject({
      unpublished: { '2025-07-16': '2026-03-10', '2026-02-11': '2026-03-10' },
    });
    const years = () => bnr.asked.filter(({ since }) => since === '2025-07-15').length;
    for (let days = 1; days < 7; days++) {
      efactura.advance(day);
      await slot();
    }
    expect(years()).toBe(0);
    // 17 March: a week later, both are looked for again, then not for another week.
    efactura.advance(day);
    await slot();
    expect(years()).toBe(1);
    for (let days = 1; days < 7; days++) {
      efactura.advance(day);
      await slot();
    }
    expect(years()).toBe(1);
    // BNR publishes one late: it is found at the next look, and the other still waits its week.
    bnr.publish('2026-02-11', '5.0911');
    efactura.advance(day);
    await slot();
    expect(years()).toBe(2);
    expect((await read('fx.importBnr')).lastSuccess!.result).toMatchObject({
      added: 2,
      unpublished: { '2025-07-16': '2026-03-24' },
    });
  }, 60_000);

  test('a rate of a day to come is refused, and one kept before stops nothing', async () => {
    const { s, bnr, enable, work, read } = await setup();
    const ahead = new FakeBnr();
    ahead.publish('2062-03-10', '5.0912');
    expect((await s.refused(importRates(s, ahead, '2062-03-10')))?.code).toBe('BNR_DATE');
    await s.db.write((tx) =>
      tx.insert(fxRates).values({
        source: 'BNR',
        currency: 'EUR',
        rateDate: '2062-03-10',
        revision: 1,
        rate: '5.0912',
        multiplier: 1,
        publishedAt: '2062-03-10',
        evidenceHash: '0'.repeat(64),
      }),
    );
    bnr.publishDays('2025-01-02', '2026-03-10', '5.0900');
    await enable('fx.importBnr');
    await work();
    expect(await read('fx.importBnr')).toMatchObject({
      failing: false,
      lastSuccess: { result: { newest: '2026-03-10' } },
    });
  }, 60_000);

  test('a feed that stopped a week ago is a failure, a holiday is not', async () => {
    const { efactura, bnr, enable, work, slot, read } = await setup();
    bnr.publishDays('2025-01-02', '2026-03-10', '5.0900');
    await enable('fx.importBnr');
    await work();
    efactura.advance(7 * day);
    await slot();
    expect(await read('fx.importBnr')).toMatchObject({ failing: false });
    efactura.advance(day);
    await slot();
    expect(await read('fx.importBnr')).toMatchObject({
      failing: true,
      lastFailure: {
        error:
          'Cel mai recent curs publicat de BNR este din 10.03.2026: fișierul nu mai este actualizat.',
      },
    });
  }, 60_000);

  test('a failure is an item until a run succeeds', async () => {
    const { bnr, enable, work, slot, items, read } = await setup();
    bnr.down = true;
    await enable('fx.importBnr');
    await work();
    expect((await items('schedule.failed')).map((item) => item.message)).toEqual([
      'Preluarea zilnică a cursurilor BNR a eșuat: BNR a răspuns 503.',
    ]);
    bnr.down = false;
    bnr.publishDays('2025-01-02', '2026-03-10', '5.0912');
    await slot();
    expect(await items('schedule.failed')).toEqual([]);
    expect(await read('fx.importBnr')).toMatchObject({
      failing: false,
      lastFailure: { error: 'BNR a răspuns 503.' },
    });
  }, 60_000);

  test('the files asked for: ten days when they reach back far enough, else the years', () => {
    expect(bnrFiles('2026-03-03' as never, '2026-03-10' as never)).toEqual([
      'nbrfxrates10days.xml',
    ]);
    expect(bnrFiles('2025-12-01' as never, '2026-03-10' as never)).toEqual([
      'files/xml/years/nbrfxrates2025.xml',
      'files/xml/years/nbrfxrates2026.xml',
    ]);
    expect(bnrFiles(null, '2026-03-10' as never)).toHaveLength(2);
  });

  test('the service refuses errors, and a year not yet begun is no error', async () => {
    const urls: string[] = [];
    const answer = (status: (url: string) => number) =>
      new BnrService({
        fetch: (async (url: string) => {
          urls.push(url);
          return new Response('<x/>', { status: status(url) });
        }) as unknown as typeof fetch,
      });
    const today = '2027-01-02' as never;
    expect(
      await answer((url) => (url.includes('2027') ? 404 : 200)).files(null, today),
    ).toHaveLength(1);
    expect(urls[0]).toBe(`${BNR_URL}/files/xml/years/nbrfxrates2026.xml`);
    // Past the first week, or for another year, it is.
    for (const [day, missing] of [
      ['2027-01-08', '2027'],
      ['2027-01-02', '2026'],
    ] as const)
      await expect(
        answer((url) => (url.includes(missing) ? 404 : 200)).files(null, day as never),
      ).rejects.toThrow('BNR a răspuns 404.');
    await expect(answer(() => 503).files(null, today)).rejects.toThrow('BNR a răspuns 503.');
  });
});

test('runs come at an hour of Bucharest, whatever the season', () => {
  const at = (iso: string) => new Date(nextRun('spv.sync', Date.parse(iso))).toISOString();
  expect(at('2026-01-10T12:00:00Z')).toBe('2026-01-11T04:00:00.000Z');
  expect(at('2026-07-10T01:00:00Z')).toBe('2026-07-10T03:00:00.000Z');
  // The days the clocks change, 29 March and 25 October 2026, and those after.
  expect(at('2026-03-28T12:00:00Z')).toBe('2026-03-29T03:00:00.000Z');
  expect(at('2026-10-24T12:00:00Z')).toBe('2026-10-25T04:00:00.000Z');
  const slot = Date.parse('2026-03-28T04:00:00Z');
  const next = nextSlot({ kind: 'daily', hour: 6 }, slot, slot + 1000);
  expect(new Date(next).toISOString()).toBe('2026-03-29T03:00:00.000Z');
});

test('a company without a connection to SPV cannot turn its reading on', async () => {
  const s = await scenario();
  open.push(s);
  expect(
    (await s.refused(s.invoke(s.owner, 'automation.schedules.enable', { kind: 'spv.sync' })))?.code,
  ).toBe('SPV_UNAVAILABLE');
  expect(await s.db.read((tx) => tx.select().from(jobs))).toEqual([]);
});

test('what the inputs’ guide for agents names exists', async () => {
  const s = await scenario();
  open.push(s);
  for (const { kind, next } of inputsAgent.detectors) {
    expect(workKinds as readonly string[]).toContain(kind);
    for (const { operation, by } of next)
      expect(s.engine.operations.find(operation)?.agent).toBe(by === 'agent');
  }
  for (const { evidenceFor } of inputsAgent.documentTypes)
    for (const id of evidenceFor) expect(s.engine.operations.find(`${id}.propose`)).toBeDefined();
});
