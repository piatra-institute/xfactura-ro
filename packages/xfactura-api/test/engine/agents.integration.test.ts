import { afterAll, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  agentAccess,
  agentPresets,
  endOfDay,
  latestExpiryDay,
  maximumScopes,
  presetScopes,
  type AgentPreset,
  type GrantableOperation,
  type Treatment,
} from 'xfactura-core/kernel';
import { actionDecisions, agentGrants, memberships } from '../../source/engine/db/schema';
import { Engine } from '../../source/engine/engine';
import type { ActionView } from '../../source/engine/kernel/actions';
import { addDays, type LocalDate } from 'xfactura-core/time';
import { iban } from './fixtures/bank';
import { scenario, secret, type Scenario } from './scenario';

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});
const fresh = async () => {
  const s = await scenario();
  open.push(s);
  return s;
};
const expiresAt = () => new Date(Date.now() + 7 * 86_400_000).toISOString();
const issue = (s: Scenario, scopes: string[]) =>
  s.invoke<{ id: string; token: string; scopes: string[]; toolsets: string[] }>(
    s.reviewer,
    'agents.issue',
    { name: 'Asistent', scopes, expiresAt: expiresAt() },
  );
const reviewIds = (s: Scenario) =>
  s.engine.operations
    .grantable()
    .filter((operation) => operation.toolset === 'review')
    .map((operation) => operation.id)
    .sort();

describe('toolset grants', () => {
  test('a toolset expands to its agent operations when issued, beside named operations', async () => {
    const s = await fresh();
    const grant = await issue(s, ['toolset:review', 'parties.list']);
    expect(grant.toolsets).toEqual(['review']);
    expect(grant.scopes).toEqual([...reviewIds(s), 'parties.list'].sort());
    // Approvals belong to people: a toolset never brings them in.
    expect(grant.scopes).toContain('ledger.post');
    expect(grant.scopes).not.toContain('proposals.approve');
    expect(grant.scopes).not.toContain('actions.approve');
    const [listed] = await s.list<{ id: string; scopes: string[]; toolsets: string[] }>(
      s.reviewer,
      'agents.list',
    );
    expect(listed).toMatchObject({ id: grant.id, toolsets: ['review'], scopes: grant.scopes });
    const agent = await s.engine.agents.authenticate(grant.token, s.company.id);
    expect((await s.list(agent, 'actions.list')).length).toBe(0);
    expect((await s.refused(s.invoke(agent, 'evidence.list')))?.code).toBe('AGENT_SCOPE');
  });

  test('an unknown toolset or one without agent operations is refused', async () => {
    const s = await fresh();
    const refusal = await s.refused(issue(s, ['toolset:review', 'toolset:sales', 'toolset:']));
    expect(refusal?.code).toBe('AGENT_SCOPE');
    expect(refusal?.details).toEqual({ unknown: ['toolset:sales', 'toolset:'] });
  });

  test('operations added to a toolset later are not granted by an earlier grant', async () => {
    const s = await fresh();
    const grant = await issue(s, ['toolset:review']);
    const stored = await s.db.read((tx) =>
      tx.select().from(agentGrants).where(eq(agentGrants.id, grant.id)),
    );
    expect(stored[0]).toMatchObject({ scopes: reviewIds(s), toolsets: ['review'] });
    // The catalogue grows: a new review treatment.
    const later: Treatment<{ reference: string }> = {
      id: 'test.later',
      version: 1,
      description: 'Tratament adăugat ulterior.',
      summary: 'A treatment added after the grant.',
      toolset: 'review',
      input: z.object({ reference: z.string() }).strict(),
      agent: true,
      subject: (input) => `test:${input.reference}`,
      plan: () => ({}),
      evaluate: () => ({ effect: null, issues: [] }),
    };
    const grown = new Engine(s.db, s.objects, secret, { treatments: [later] });
    expect(
      grown.operations
        .grantable()
        .filter((operation) => operation.toolset === 'review')
        .map((operation) => operation.id),
    ).toContain('test.later.propose');
    const agent = await grown.agents.authenticate(grant.token, s.company.id);
    const refusal = await s.refused(
      grown.invoke(agent, 'test.later.propose', 'later-propose-1', { reference: 'x' }),
    );
    expect(refusal?.code).toBe('AGENT_SCOPE');
    const { capabilities } = await grown.capabilities(agent);
    expect(capabilities.map((capability) => capability.id)).not.toContain('test.later.propose');
  });
});

describe('presets and the list of grants', () => {
  test('every preset is issued as asked and holds what its level says, never health data', async () => {
    const s = await fresh();
    const { capabilities } = await s.invoke<{ capabilities: GrantableOperation[] }>(
      s.reviewer,
      'capabilities.list',
    );
    const operations = new Map(s.engine.operations.all().map((item) => [item.id, item]));
    const held = new Map<string, string[]>();
    for (const preset of agentPresets) {
      const scopes = presetScopes(preset, capabilities);
      expect(scopes.length).toBeLessThanOrEqual(maximumScopes);
      const grant = await issue(s, scopes);
      held.set(preset, grant.scopes);
      const access = agentAccess(grant.scopes, capabilities);
      expect(access.level).toBe(preset);
      expect(access.sees).toEqual({
        personal: preset !== 'read',
        payroll: preset !== 'read',
        health: false,
      });
      for (const id of grant.scopes) {
        const operation = operations.get(id)!;
        expect(operation.agent).toBe(true);
        expect(operation.dataClasses).not.toContain('health');
        if (preset === 'read') expect(operation.effect).toBe('read');
        if (preset === 'propose') expect(operation.reversible).toBe(true);
      }
    }
    // Each level holds the one before it; only the last one posts what a person approved.
    expect(held.get('propose')).toEqual(expect.arrayContaining(held.get('read')!));
    expect(held.get('act')).toEqual(expect.arrayContaining(held.get('propose')!));
    expect(held.get('propose')).toContain('proposals.propose');
    expect(held.get('propose')).not.toContain('ledger.post');
    expect(held.get('act')).toEqual(expect.arrayContaining(['ledger.post', 'actions.execute']));
    for (const scopes of held.values())
      for (const id of ['exports.request', 'spv.importArchive', 'invoices.importInvoicer'])
        expect(scopes).not.toContain(id);
  });

  // What the interface says of an access (`agentAccess`, `privacyNote`) rests on this: the engine
  // withholds what it has classified, never what a file or a free text merely says, but for a
  // payment whose text says it is pay.
  test('no preset keeps a file’s own words from an agent, nor a bank’s text beyond its CNPs', async () => {
    const s = await fresh();
    const { capabilities } = await s.invoke<{ capabilities: GrantableOperation[] }>(
      s.reviewer,
      'capabilities.list',
    );
    const code = '2900501170024';
    const said = `Salariu Ionescu Maria ${code} concediu medical cod 05`;
    const settled = `Decont Popescu Ana ${code} bilet de trimitere`;
    const uploaded = await s.evidence('adeverinta.txt', `${said} 4200,00`);
    const statement = await s.evidence(
      'extras.sta',
      [
        ':20:OCT',
        `:25:${iban}`,
        ':28C:001/001',
        ':60F:C261001RON10000,00',
        ':61:2610151015D4200,00NTRFNONREF//PLATA-1',
        `:86:${said}`,
        ':61:2610161016D100,00NTRFNONREF//PLATA-2',
        `:86:${settled}`,
        ':62F:C261031RON5700,00',
      ].join('\n'),
    );
    await s.invoke(s.owner, 'treasury.createAccount', {
      kind: 'bank',
      name: 'Cont curent',
      iban,
      currency: 'RON',
      ledgerAccount: '5121',
      openedOn: '2026-01-01',
    });
    await s.invoke(s.owner, 'bank.import', {
      evidenceId: statement.id,
      financialYearId: s.year.id,
    });
    for (const preset of agentPresets) {
      const grant = await issue(s, presetScopes(preset, capabilities));
      expect(agentAccess(grant.scopes, capabilities).files).toBe(true);
      const agent = await s.engine.agents.authenticate(grant.token, s.company.id);
      const reads = async (operation: string, input: unknown) =>
        JSON.stringify(await s.invoke(agent, operation, input));
      // A file nothing uses yet, and a statement already imported: neither is classified.
      for (const file of [uploaded, statement])
        expect((await reads('evidence.read', { id: file.id, mode: 'text' })).includes(said)).toBe(
          true,
        );
      expect((await reads('evidence.list', {})).includes('adeverinta.txt')).toBe(true);
      const movements = await reads('bank.movements', {});
      expect(movements.includes('Popescu Ana')).toBe(true);
      expect(movements.includes('bilet de trimitere')).toBe(true);
      // A payment whose text says it is pay is one: only who may read pay sees whose.
      expect(movements.includes('Ionescu Maria')).toBe(preset !== 'read');
      expect(movements.includes('concediu medical')).toBe(preset !== 'read');
      expect(movements.includes(code)).toBe(preset !== 'read');
    }
    const without = presetScopes('read', capabilities).filter((id) => id !== 'evidence.read');
    expect(agentAccess(without, capabilities).files).toBe(false);
  });

  test('what is final or reaches outside in a preset is known by name: a new one is a decision', async () => {
    const s = await fresh();
    const { capabilities } = await s.invoke<{ capabilities: GrantableOperation[] }>(
      s.reviewer,
      'capabilities.list',
    );
    const held = async (preset: AgentPreset) => {
      const { scopes } = await issue(s, presetScopes(preset, capabilities));
      return s.engine.operations.all().filter((operation) => scopes.includes(operation.id));
    };
    const ids = (operations: { id: string }[]) => operations.map((operation) => operation.id);
    const [read, propose, act] = [await held('read'), await held('propose'), await held('act')];
    const external = ['parties.checkStatus', 'parties.checkVies', 'spv.refresh', 'spv.sync'];
    expect(ids(read.filter((operation) => operation.externalEffect))).toEqual([]);
    expect(ids(propose.filter((operation) => operation.externalEffect))).toEqual(external);
    expect(ids(act.filter((operation) => operation.externalEffect))).toEqual(external);
    expect(ids(propose.filter((operation) => !operation.reversible))).toEqual([]);
    expect(ids(act.filter((operation) => !operation.reversible))).toEqual([
      'actions.execute',
      'declarations.recordOutcome',
      'ledger.post',
      'production.orders.close',
    ]);
    // The records the presets' hints name, made without a person's decision.
    for (const id of [
      'parties.create',
      'stock.items.create',
      'assets.register',
      'bank.import',
      'automation.pause',
    ]) {
      expect(ids(propose)).toContain(id);
      expect(ids(read)).not.toContain(id);
    }
  });

  test('the engine issues through the latest day offered, across the October clock change', async () => {
    const now = Date.parse('2026-09-01T21:30:00Z');
    const s = await scenario({ clock: () => now });
    open.push(s);
    const until = (day: LocalDate) =>
      s.invoke(s.reviewer, 'agents.issue', {
        name: 'Asistent',
        scopes: ['proposals.list'],
        expiresAt: endOfDay(day),
      });
    const latest = latestExpiryDay(now);
    await until(latest);
    expect((await s.refused(until(addDays(latest, 1))))?.code).toBe('AGENT_EXPIRY');
  });

  test('the same command with the same key gives its credential back to the same person while it lives', async () => {
    const s = await fresh();
    const input = { name: 'Asistent', scopes: ['proposals.list'], expiresAt: expiresAt() };
    const key = 'issue-agent-0001';
    const once = (actor = s.reviewer) =>
      s.invoke<{ id: string; token: string }>(actor, 'agents.issue', input, key);
    const first = await once();
    const again = await once();
    expect(again.id).toBe(first.id);
    expect(again.token === first.token).toBe(true);
    const other = await once(s.owner);
    expect(other.id).not.toBe(first.id);
    expect(other.token === first.token).toBe(false);
    await s.invoke(s.reviewer, 'agents.revoke', { id: first.id });
    expect((await s.refused(once()))?.code).toBe('UNAUTHENTICATED');
  });

  test('the list says whether a credential works now and when it last ran a command', async () => {
    let now = Date.now();
    const s = await scenario({ clock: () => now });
    open.push(s);
    type Listed = { name: string; status: string; lastCommandAt: string | null };
    const list = async () =>
      new Map((await s.list<Listed>(s.owner, 'agents.list')).map((row) => [row.name, row]));
    const issued = async (name: string, days: number) =>
      s.invoke<{ id: string; token: string }>(s.reviewer, 'agents.issue', {
        name,
        scopes: ['proposals.list', 'automation.pause'],
        expiresAt: new Date(now + days * 86_400_000).toISOString(),
      });
    const short = await issued('Scurt', 1);
    const revoked = await issued('Revocat', 30);
    await issued('Lung', 30);
    const agent = await s.engine.agents.authenticate(short.token, s.company.id);
    // A read leaves no trace; a command does, on its own grant alone.
    await s.list(agent, 'proposals.list');
    expect((await list()).get('Scurt')).toMatchObject({ status: 'active', lastCommandAt: null });
    await s.invoke(agent, 'automation.pause', { scope: 'company', reason: 'Verificare de probă.' });
    expect((await list()).get('Scurt')!.lastCommandAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect((await list()).get('Lung')!.lastCommandAt).toBeNull();
    await s.invoke(s.owner, 'agents.revoke', { id: revoked.id });
    now += 2 * 86_400_000;
    const statuses = async () =>
      Object.fromEntries([...(await list()).values()].map((row) => [row.name, row.status]));
    expect(await statuses()).toEqual({ Scurt: 'expired', Revocat: 'revoked', Lung: 'active' });
    // The issuer leaves and comes back: their grants stay ended, as authorization has it.
    await s.invoke(s.owner, 'company.revoke', { userId: s.reviewer.actorId });
    expect((await list()).get('Lung')!.status).toBe('ended');
    await s.join(s.reviewer.actorId, 'reviewer');
    expect((await list()).get('Lung')!.status).toBe('ended');
    expect(JSON.stringify([...(await list()).values()])).not.toContain('xfa_');
    expect((await s.refused(s.invoke(s.viewer, 'agents.list')))?.code).toBe('FORBIDDEN');
  });
});

describe('capability discovery', () => {
  test('search finds only what the principal may use, by words or toolset', async () => {
    const s = await fresh();
    const grant = await issue(s, ['toolset:inbox', 'proposals.get']);
    const agent = await s.engine.agents.authenticate(grant.token, s.company.id);
    type Match = { id: string; summary: string; toolset: string; effect: string };
    const inbox = await s.list<Match>(agent, 'capabilities.search', { toolset: 'inbox' });
    expect(inbox.map((match) => match.id)).toContain('invoices.import');
    expect(inbox.every((match) => match.toolset === 'inbox')).toBe(true);
    // Every word must match; Romanian text matches without its diacritics.
    expect(
      (await s.list<Match>(agent, 'capabilities.search', { query: 'credit note' })).map(
        (match) => match.id,
      ),
    ).toEqual([
      'documents.list',
      'documents.record',
      'invoices.credit.propose',
      'invoices.credit.revise',
      'invoices.import',
    ]);
    expect(
      (await s.list<Match>(agent, 'capabilities.search', { query: 'factura e-Factura' })).map(
        (match) => match.id,
      ),
    ).toContain('invoices.import');
    // Outside the grant: the owner finds approvals, the agent does not.
    expect(await s.list(agent, 'capabilities.search', { query: 'approves' })).toEqual([]);
    expect(
      (await s.list<Match>(s.owner, 'capabilities.search', { query: 'approves' })).map(
        (match) => match.id,
      ),
    ).toEqual(['actions.approve', 'proposals.approve']);
    const viewer = await s.list<Match>(s.viewer, 'capabilities.search', {});
    // A viewer reads, and may stop automatic posting: any member pulls the brake.
    expect(viewer.filter((match) => match.effect !== 'read').map((match) => match.id)).toEqual([
      'automation.pause',
    ]);
    expect(viewer.map((match) => match.id)).not.toContain('evidence.record');
  });

  test('describe gives the contract of what the principal may use, and refuses the rest', async () => {
    const s = await fresh();
    const grant = await issue(s, ['proposals.list']);
    const agent = await s.engine.agents.authenticate(grant.token, s.company.id);
    const contract = await s.invoke<{
      id: string;
      toolset: string;
      risk: string;
      inputSchema: { properties: Record<string, unknown> };
      outputSchema: { type: string; properties: Record<string, unknown> };
    }>(agent, 'capabilities.describe', { id: 'proposals.list' });
    expect(contract).toMatchObject({ id: 'proposals.list', toolset: 'review', risk: 'low' });
    expect(Object.keys(contract.inputSchema.properties)).toEqual([
      'status',
      'subject',
      'after',
      'limit',
      'withInput',
    ]);
    expect(contract.outputSchema.type).toBe('object');
    expect(Object.keys(contract.outputSchema.properties)).toEqual(['items', 'next']);
    const outside = await s.refused(
      s.invoke(agent, 'capabilities.describe', { id: 'evidence.list' }),
    );
    expect(outside?.code).toBe('AGENT_SCOPE');
    const human = await s.refused(
      s.invoke(s.viewer, 'capabilities.describe', { id: 'proposals.approve' }),
    );
    expect(human?.code).toBe('FORBIDDEN');
    const missing = await s.refused(s.invoke(s.owner, 'capabilities.describe', { id: 'nope' }));
    expect(missing?.code).toBe('CAPABILITY_NOT_FOUND');
  });
});

describe('actions.list', () => {
  test('finds requests by status and kind, in request order, a page at a time', async () => {
    const s = await fresh();
    const january = await s.close('2026-01');
    const approved = await s.invoke<ActionView>(s.reviewer, 'actions.approve', {
      id: january.id,
      previewHash: january.previewHash,
    });
    expect(approved.status).toBe('approved');
    const ids = async (input: Record<string, unknown>) =>
      (await s.list<ActionView>(s.viewer, 'actions.list', input)).map((action) => action.id);
    expect(await ids({ status: 'approved' })).toEqual([january.id]);
    await s.invoke(s.reviewer, 'actions.execute', { id: january.id });
    const february = await s.close('2026-02');
    const march = await s.close('2026-03');
    expect(await ids({ status: 'requested' })).toEqual([february.id, march.id]);
    expect(await ids({ status: 'executed' })).toEqual([january.id]);
    expect(await ids({ status: 'approved' })).toEqual([]);
    expect(await ids({ kind: 'periods.close' })).toEqual([january.id, february.id, march.id]);
    expect(await ids({ kind: 'periods.reopen' })).toEqual([]);
    const first = await s.invoke<{ items: ActionView[]; next: string | null }>(
      s.viewer,
      'actions.list',
      { limit: 2 },
    );
    expect(first.items.map((action) => action.id)).toEqual([january.id, february.id]);
    expect(first.next).toBe(february.id);
    const second = await s.invoke<{ items: ActionView[]; next: string | null }>(
      s.viewer,
      'actions.list',
      { limit: 2, after: first.next },
    );
    expect(second).toMatchObject({ items: [{ id: march.id, status: 'requested' }], next: null });
  });
});

describe('agents never approve', () => {
  // The rule had no database backstop: approvals, decisions and policies recorded no agent, so a
  // code path that skipped the engine's refusal would have stored an agent's approval as its
  // issuer's. Each now records the acting agent, and the database refuses one.
  test('an approval, a decision or a policy made through a grant is refused, by the database too', async () => {
    const s = await fresh();
    const grant = await issue(s, ['toolset:review']);
    const agent = await s.engine.agents.authenticate(grant.token, s.company.id);
    const policy = {
      name: 'Cheltuieli mici',
      treatments: ['ledger.general'],
      rulesHashes: ['a'.repeat(64)],
      preconditions: [],
      validFrom: '2026-01-01',
      expiresAt: s.expiresIn(30),
    };
    const january = await s.close('2026-01');
    for (const [operation, input] of [
      ['policies.create', policy],
      ['actions.approve', { id: january.id, previewHash: january.previewHash }],
    ] as const)
      expect((await s.refused(s.invoke(agent, operation, input)))?.code).toBe('AGENT_SCOPE');
    // A path that skipped the engine's refusal records the agent, and the database refuses it.
    const [member] = await s.engine.db.read((tx) =>
      tx.select().from(memberships).where(eq(memberships.userId, s.reviewer.actorId)),
    );
    const bypass = await s.refused(
      s.engine.db.write((tx) =>
        s.engine.policies.insert(
          tx,
          s.company.id,
          policy,
          { userId: s.reviewer.actorId, epoch: member!.epoch },
          null,
          grant.id,
        ),
      ),
    );
    expect(bypass).toMatchObject({ details: { invariant: 'policy_person' } });
    // What a person approves records no agent.
    const approved = await s.invoke<ActionView>(s.reviewer, 'actions.approve', {
      id: january.id,
      previewHash: january.previewHash,
    });
    expect(approved.status).toBe('approved');
    const [decision] = await s.engine.db.read((tx) =>
      tx.select().from(actionDecisions).where(eq(actionDecisions.requestId, january.id)),
    );
    expect(decision).toMatchObject({ decidedBy: s.reviewer.actorId, agentId: null });
  });
});
