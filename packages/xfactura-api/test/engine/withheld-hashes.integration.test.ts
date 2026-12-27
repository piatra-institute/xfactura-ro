import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { hashOf } from 'xfactura-core/hash';
import {
  approvals,
  artifactEvents,
  artifacts,
  audit,
  parties,
  proposalVersions,
} from '../../source/engine/db/schema';
import type { ActionView } from '../../source/engine/kernel/actions';
import type { Actor } from '../../source/engine/kernel/commands';
import { saveCheck } from '../../source/engine/kernel/proposals';
import type { ProposalView } from '../../source/engine/kernel/views';
import type { WorkItem } from '../../source/engine/kernel/work';
import { invoiceXml } from './fixtures/invoice';
import { journal, scenario, type Scenario } from './scenario';

// A plain hash of a withheld record tells it to whoever can guess the rest: the readers who may
// not read a person's pay or CNP, a viewer and an agent whose grant covers neither, are given a
// form keyed for the company, or none. Whoever acts with it, acts with what it was given.
// No assertion prints a CNP: each compares a boolean or a masked value.

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

const cnp = '1800101400016';
const mask = '*'.repeat(13);
const plainForm = /^[0-9a-f]{64}$/;
const books = [
  'actions.execute',
  'actions.get',
  'actions.list',
  'declarations.list',
  'events.since',
  'evidence.list',
  'evidence.record',
  'ledger.inventoryRegister',
  'ledger.post',
  'migration.reconcile',
  'proposals.batch.request',
  'proposals.get',
  'proposals.list',
  'work.get',
  'work.list',
];

type Named = { proposalId: string; version: number; effectHash: string };
const named = ({ id, version, effectHash }: ProposalView): Named => ({
  proposalId: id,
  version,
  effectHash,
});

async function company() {
  const s = await scenario({ clock: () => Date.UTC(2026, 10, 10, 10) });
  open.push(s);
  /** An agent of the reviewer's, by default one whose reads cover no personal nor payroll data. */
  const agentOf = async (scopes: string[] = books) => {
    const { token } = await s.invoke<{ token: string }>(s.reviewer, 'agents.issue', {
      name: 'Asistent',
      expiresAt: s.expiresIn(7),
      scopes,
    });
    return s.engine.agents.authenticate(token, s.company.id);
  };
  const note = (await s.evidence('nota.pdf')).id;
  const employee = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
    kind: 'ro_individual',
    country: 'RO',
    name: 'Angajat Sintetic',
  });
  const owed = await s.book(
    'ledger.general',
    journal(
      note,
      [
        { account: '641', side: 'D', amount: '6000.00' },
        { account: '421', side: 'C', amount: '3000.00', newItem: 'p1' },
        { account: '421', side: 'C', amount: '3000.00', newItem: 'p2' },
      ],
      {
        date: '2026-10-31',
        reference: 'NC-SALARII',
        newItems: ['p1', 'p2'].map((ref) => ({ ref, partyId: employee.id })),
      },
    ),
  );
  /** A payment of a part of one of the two salaries, proposed. */
  const pay = (amount: string, reference: 'P1' | 'P2', proposal?: ProposalView) => {
    const input = journal(
      note,
      [
        {
          account: '421',
          side: 'D',
          amount,
          openItem: owed.effect!.openItems[reference === 'P1' ? 0 : 1]!.id,
          partyId: employee.id,
        },
        { account: '581', side: 'C', amount },
      ],
      { date: '2026-11-05', reference },
    );
    return proposal
      ? s.revise('ledger.general', proposal, input)
      : s.propose('ledger.general', input);
  };
  return { s, agentOf, note, pay };
}

const view = (s: Scenario, actor: Actor, id: string) =>
  s.invoke<ProposalView>(actor, 'proposals.get', { id });

describe('the effect hash of a proposal', () => {
  test('is keyed for who may not read all it covers, alike in every read, and plain for the others', async () => {
    const { s, agentOf, pay } = await company();
    const paid = await pay('1000.00', 'P1');
    const [row] = await s.db.read((tx) =>
      tx.select().from(proposalVersions).where(eq(proposalVersions.proposalId, paid.id)),
    );
    // What a guess of the entry gives: its plain hash.
    expect(row!.effectHash).toBe(paid.effectHash);
    const forms = new Set<string>();
    for (const actor of [s.viewer, await agentOf()]) {
      const got = await view(s, actor, paid.id);
      expect(got.effectHash).toMatch(plainForm);
      expect(got.effectHash).not.toBe(paid.effectHash);
      forms.add(got.effectHash);
      const listed = await s.list<ProposalView>(actor, 'proposals.list');
      forms.add(listed.find((item) => item.id === paid.id)!.effectHash);
      const items = (await s.work<WorkItem>(actor, {})).filter(
        (item) => item.subject.id === paid.id,
      );
      expect(items).toHaveLength(1);
      forms.add((items[0]!.details as { effectHash: string }).effectHash);
      for (const step of items[0]!.next)
        if (step.inputHint.effectHash) forms.add(step.inputHint.effectHash as string);
      expect(JSON.stringify([got, listed, items]).includes(paid.effectHash)).toBe(false);
    }
    expect(forms.size).toBe(1);
    for (const actor of [s.owner, s.reviewer])
      expect((await view(s, actor, paid.id)).effectHash).toBe(paid.effectHash);
  });

  test('posts the approved proposal in either form, and no other proposal, version or company', async () => {
    const { s, agentOf, pay } = await company();
    const agent = await agentOf();
    const first = await pay('1000.00', 'P1');
    const other = await pay('1000.00', 'P2');
    const seen = await view(s, agent, first.id);
    const approved = await s.approve(first);
    await s.approve(other);
    const post = (proposal: ProposalView, effectHash: string) =>
      s.refused(s.invoke(agent, 'ledger.post', { ...named(proposal), effectHash }));
    // Another proposal's form.
    expect((await post(first, (await view(s, agent, other.id)).effectHash))!.code).toBe('STALE');
    expect((await post(other, seen.effectHash))!.code).toBe('STALE');
    // The same proposal's form in another company, of the same plain hash.
    const { hashes } = s.engine.commands;
    expect(hashes.ofProposal(s.company.id, first.id, 1, first.effectHash)).toBe(seen.effectHash);
    const foreign = hashes.ofProposal(randomUUID(), first.id, 1, first.effectHash);
    expect((await post(first, foreign))!.code).toBe('STALE');
    // Another version's form, and an action's of the same hash.
    const versioned = hashes.ofProposal(s.company.id, first.id, 2, first.effectHash);
    expect((await post(first, versioned))!.code).toBe('STALE');
    const action = hashes.ofAction(s.company.id, first.id, first.effectHash);
    expect((await post(first, action))!.code).toBe('STALE');

    const posted = await s.invoke<ProposalView>(agent, 'ledger.post', named(seen));
    expect(posted.status).toBe('posted');
    expect(posted.effectHash).toBe(seen.effectHash);
    const [approval] = await s.db.read((tx) =>
      tx.select().from(approvals).where(eq(approvals.proposalId, first.id)),
    );
    expect(approval!.effectHash).toBe(first.effectHash);
    expect(approved.effectHash).toBe(first.effectHash);
    // The plain form, handed over by a person, posts too.
    const plain = await s.invoke<ProposalView>(agent, 'ledger.post', named(other));
    expect(plain.status).toBe('posted');
  });

  test('a form given before a revision approves and posts nothing after it', async () => {
    const { s, agentOf, pay } = await company();
    const agent = await agentOf();
    const first = await pay('1000.00', 'P1');
    const seen = await view(s, agent, first.id);
    const revised = await pay('1100.00', 'P1', first);
    await s.approve(revised);
    const old = { ...named(revised), effectHash: seen.effectHash };
    expect((await s.refused(s.invoke(agent, 'ledger.post', old)))!.code).toBe('STALE');
    const approve = s.invoke(s.reviewer, 'proposals.approve', { ...old, acknowledge: [] });
    expect((await s.refused(approve))!.code).toBe('STALE');
    expect((await view(s, agent, first.id)).effectHash).not.toBe(seen.effectHash);
  });

  test('approves in the keyed form too, the approval bound to the plain one', async () => {
    const { s, pay } = await company();
    const paid = await pay('1000.00', 'P1');
    const keyed = await view(s, s.viewer, paid.id);
    await s.approve(keyed);
    const rows = await s.db.read((tx) =>
      tx.select().from(approvals).where(eq(approvals.proposalId, paid.id)),
    );
    expect(rows.map((row) => row.effectHash)).toEqual([paid.effectHash]);
    expect((await s.post(paid)).status).toBe('posted');
  });

  test('what a check found changed names no plain hash', async () => {
    const { s, agentOf, pay } = await company();
    const agent = await agentOf();
    const paid = await pay('2000.00', 'P1');
    const hashes = [paid.effectHash, 'd'.repeat(64)];
    await s.db.write((tx) =>
      saveCheck(tx, s.company.id, {
        proposalId: paid.id,
        version: 1,
        checkedSeq: 1_000_000,
        stale: true,
        changed: [
          { kind: 'effect', id: paid.id, before: hashes[0]!, after: null },
          // A payroll run's version is its lines' hash and its state.
          { kind: 'payrollRun', id: randomUUID(), before: `${hashes[1]}/open`, after: null },
        ],
      }),
    );
    const checked = (actor: Actor) => view(s, actor, paid.id);
    const own = JSON.stringify([await checked(s.owner), await s.work(s.owner, {})]);
    expect(hashes.every((hash) => own.includes(hash))).toBe(true);
    for (const actor of [s.viewer, agent]) {
      const text = JSON.stringify([await checked(actor), await s.work(actor, {})]);
      expect(hashes.filter((hash) => text.includes(hash))).toEqual([]);
    }
  });
});

describe('the preview hash of an action', () => {
  test('a batch of salaries is requested, approved and executed with the forms each was given', async () => {
    const { s, agentOf, pay } = await company();
    const agent = await agentOf();
    const paid = [await pay('1000.00', 'P1'), await pay('500.00', 'P2')];
    const members = [];
    for (const { id } of paid) members.push(named(await view(s, agent, id)));
    const requested = await s.invoke<ActionView>(agent, 'proposals.batch.request', { members });
    // The agent reads its members as it named them; a person, as the engine keeps them.
    expect(requested.input).toEqual({ members });
    const own = await s.invoke<ActionView>(s.owner, 'actions.get', { id: requested.id });
    expect(own.input).toEqual({ members: paid.map(named) });
    expect(own.previewHash).toBe(hashOf(own.preview));
    for (const actor of [s.viewer, agent]) {
      const shown = await s.invoke<ActionView>(actor, 'actions.get', { id: requested.id });
      expect(shown.previewHash).toBe(requested.previewHash);
      const text = JSON.stringify([
        shown,
        await s.list(actor, 'actions.list'),
        await s.work(actor, {}),
      ]);
      for (const hash of [own.previewHash, ...paid.map((item) => item.effectHash)])
        expect(text.includes(hash)).toBe(false);
    }
    // Another request's form is refused, this one's is taken.
    const another = await s.invoke<ActionView>(agent, 'proposals.batch.request', { members });
    const approve = (previewHash: string) =>
      s.invoke(s.reviewer, 'actions.approve', { id: requested.id, previewHash });
    expect((await s.refused(approve(another.previewHash)))!.code).toBe('STALE');
    await approve(requested.previewHash);
    const done = await s.invoke<ActionView>(agent, 'actions.execute', { id: requested.id });
    expect(done.status).toBe('executed');
    for (const { id } of paid) expect((await view(s, agent, id)).status).toBe('posted');
  });

  test('a batch member under another proposal’s form is a changed one', async () => {
    const { s, agentOf, pay } = await company();
    const agent = await agentOf();
    const [first, second] = [await pay('1000.00', 'P1'), await pay('500.00', 'P2')];
    const { effectHash } = await view(s, agent, second.id);
    const requested = await s.invoke<ActionView>(agent, 'proposals.batch.request', {
      members: [{ ...named(first), effectHash }],
    });
    expect((requested.preview as { members: { state: string }[] }).members[0]!.state).toBe(
      'changed',
    );
  });
});

test('the manifest of a migration is keyed for who may not read it all, and asked for by either form', async () => {
  const { s, agentOf, note } = await company();
  const agent = await agentOf([...books, 'migration.activate.request']);
  type Proof = { manifestHash: string };
  await s.book(
    'ledger.general',
    journal(
      note,
      [
        { account: '581', side: 'D', amount: '100.00' },
        { account: '1012', side: 'C', amount: '100.00' },
      ],
      { purpose: 'opening', date: '2026-01-01' },
    ),
  );
  const input = { receivables: { notApplicable: { evidenceId: note, reason: 'Fără creanțe.' } } };
  const reconcile = (actor: Actor) => s.invoke<Proof>(actor, 'migration.reconcile', input);
  const own = await reconcile(s.owner);
  const requested = async (actor: Actor, manifestHash: string) => {
    const action = await s.invoke<ActionView>(actor, 'migration.activate.request', {
      ...input,
      manifestHash,
    });
    const { preview, input: kept } = await s.invoke<ActionView>(s.owner, 'actions.get', {
      id: action.id,
    });
    expect((preview as Proof).manifestHash).toBe(own.manifestHash);
    return {
      kept: (kept as Proof).manifestHash,
      changed: (preview as { findings: { code: string }[] }).findings.some(
        (finding) => finding.code === 'MANIFEST_CHANGED',
      ),
      shown: JSON.stringify(action).includes(own.manifestHash),
    };
  };
  for (const actor of [s.viewer, agent]) {
    const shown = await reconcile(actor);
    expect(shown.manifestHash).toMatch(plainForm);
    expect(JSON.stringify(shown).includes(own.manifestHash)).toBe(false);
    expect(await requested(agent, shown.manifestHash)).toEqual({
      kept: own.manifestHash,
      changed: false,
      shown: false,
    });
  }
  expect((await requested(s.owner, own.manifestHash)).changed).toBe(false);
  expect((await requested(agent, 'a'.repeat(64))).changed).toBe(true);
});

describe('hashes that are left out', () => {
  test('the audit chain’s, to who may not read what a command may hold', async () => {
    const { s, agentOf } = await company();
    const rows = await s.db.read((tx) =>
      tx.select().from(audit).where(eq(audit.companyId, s.company.id)).orderBy(audit.seq),
    );
    type Event = { hash?: string | null; redacted?: true };
    const feed = (actor: Actor) => s.list<Event>(actor, 'events.since', { limit: 500 });
    const readers = [
      s.viewer,
      await agentOf(),
      // Personal data without pay.
      await agentOf(['events.since', 'evidence.list', 'proposals.list', 'parties.list']),
    ];
    for (const actor of readers) {
      const visible = (await feed(actor)).filter((event) => !event.redacted);
      expect(visible.length).toBeGreaterThan(0);
      expect(visible.every((event) => event.hash === null)).toBe(true);
    }
    const own = (await feed(s.owner)).map((event) => event.hash);
    expect(own).toEqual(expect.arrayContaining(rows.map((row) => row.hash)));
  });

  test('a return’s XML, to who may not read the return', async () => {
    const { s, agentOf } = await company();
    const xmlHash = 'b'.repeat(64);
    const add = async (kind: string) => {
      const id = randomUUID();
      const file = (await s.evidence(`${kind}.xml`)).id;
      await s.db.write(async (tx) => {
        await tx.insert(artifacts).values({
          id,
          companyId: s.company.id,
          kind,
          period: '2026-10',
          format: 'v1',
          inputHash: 'c'.repeat(64),
          evidenceId: file,
          xmlHash,
          createdBy: s.owner.actorId,
        });
        await tx.insert(artifactEvents).values({
          companyId: s.company.id,
          artifactId: id,
          seq: 1,
          state: 'prepared',
          createdBy: s.owner.actorId,
        } as typeof artifactEvents.$inferInsert);
      });
    };
    await add('D112');
    await add('D300');
    const read = async (actor: Actor) =>
      Object.fromEntries(
        (await s.list<{ kind: string; xmlHash: string | null }>(actor, 'declarations.list')).map(
          (item) => [item.kind, item.xmlHash],
        ),
      );
    for (const actor of [s.viewer, await agentOf()])
      expect(await read(actor)).toEqual({ D112: null, D300: xmlHash });
    expect(await read(s.owner)).toEqual({ D112: xmlHash, D300: xmlHash });
  });

  test('a file’s and its size, to who may not read the file', async () => {
    const { s, agentOf } = await company();
    // An invoice to a person: all of it but the CNP may be known.
    const { id } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: 'factura.xml',
      mediaType: 'application/xml',
      base64: Buffer.from(
        invoiceXml({ direction: 'sale', number: 'F 1', date: '2026-10-05', counterparty: cnp }),
      ).toString('base64'),
    });
    await s.invoke(s.owner, 'invoices.import', { evidenceId: id });
    type File = { id: string; hash: string | null; size: number | null; redacted?: true };
    const read = async (actor: Actor) =>
      (await s.list<File>(actor, 'evidence.list')).find((file) => file.id === id)!;
    for (const actor of [s.viewer, await agentOf()])
      expect(await read(actor)).toMatchObject({ hash: null, size: null, redacted: true });
    expect((await read(s.owner)).hash).toMatch(plainForm);
  });
});

test('no read gives a hash the engine keeps of what it withholds', async () => {
  const { s, agentOf, pay } = await company();
  const members = [named(await pay('1000.00', 'P1')), named(await pay('500.00', 'P2'))];
  await s.invoke(s.owner, 'proposals.batch.request', { members });
  await s.invoke(s.owner, 'periods.close.request', { month: '2026-10' });
  const inputs: Record<string, unknown> = {
    'ledger.journal': { from: '2026-10-01', to: '2026-11-30' },
    'migration.reconcile': {},
    'periods.preview': { month: '2026-10' },
    'work.list': { limit: 200 },
    'yearend.review': { financialYearId: s.year.id },
    'years.opening': { financialYearId: s.year.id },
  };
  const reads = s.engine.operations
    .grantable()
    .filter((operation) => operation.effect === 'read' && operation.id !== 'evidence.list');
  const hashesOf = async (actor: Actor) => {
    const found = new Map<string, string>();
    for (const { id } of reads) {
      const value = await s.invoke(actor, id, inputs[id] ?? {}).catch(() => undefined);
      // An item's fingerprint is keyed for every reader, and the rules' hash covers only the law's
      // parameters.
      const text = JSON.stringify(value ?? null, (key, item) =>
        ['fingerprint', 'rulesHash'].includes(key) ? undefined : item,
      );
      for (const hash of text.match(/(?<![\w:])[0-9a-f]{64}(?!\w)/g) ?? []) found.set(hash, id);
    }
    return found;
  };
  const own = await hashesOf(s.owner);
  expect(new Set(own.values()).size).toBeGreaterThanOrEqual(3);
  for (const actor of [s.viewer, await agentOf(['toolset:books', 'events.since'])]) {
    const shown = await hashesOf(actor);
    expect([...shown].filter(([hash]) => own.has(hash)).map(([, id]) => id)).toEqual([]);
  }
});

describe('what a masked value does when it is ordered or given back', () => {
  test('the inventory and the employees are in the order of the names shown', async () => {
    const { s, agentOf, note } = await company();
    const names = [`Ion ${cnp}`, 'Ion 10', 'Ion Vlad'];
    const ids = names.map(() => randomUUID());
    await s.db.write((tx) =>
      tx.insert(parties).values(
        names.map((name, index) => ({
          id: ids[index]!,
          companyId: s.company.id,
          kind: 'ro_legal_entity' as const,
          country: 'RO',
          name,
          createdBy: s.owner.actorId,
        })),
      ),
    );
    await s.book(
      'ledger.general',
      journal(
        note,
        [
          ...ids.map((partyId, index) => ({
            account: '4111',
            side: 'D' as const,
            amount: '10.00',
            partyId,
            newItem: `i${index}`,
          })),
          { account: '704', side: 'C' as const, amount: '30.00' },
        ],
        {
          date: '2026-10-05',
          reference: 'NC-INV',
          newItems: ids.map((partyId, index) => ({ ref: `i${index}`, partyId })),
        },
      ),
    );
    type Row = { account: string; items: { description: string }[] };
    const read = async (actor: Actor) =>
      (await s.list<Row>(actor, 'ledger.inventoryRegister', { date: '2026-10-31' }))
        .find((row) => row.account === '4111')!
        .items.map((item) => item.description);
    for (const actor of [s.viewer, await agentOf()])
      expect(await read(actor)).toEqual([`Ion ${mask}`, 'Ion 10', 'Ion Vlad']);
    expect((await read(s.owner)).map((name) => name.includes(cnp))).toEqual([false, true, false]);
  });

  test('a masked CNP is recorded neither as a partner’s name nor in a document', async () => {
    const { s, agentOf } = await company();
    const agent = await agentOf([
      'parties.create',
      'documents.record',
      'evidence.record',
      'evidence.list',
    ]);
    const partner = (actor: Actor) =>
      s.refused(
        s.invoke(actor, 'parties.create', {
          kind: 'ro_individual',
          country: 'RO',
          name: `Ion ${mask}`,
        }),
      );
    expect(await partner(agent)).toMatchObject({ code: 'MASKED_CNP' });
    expect(await partner(s.owner)).toBeUndefined();
    const { id } = await s.invoke<{ id: string }>(agent, 'evidence.record', {
      filename: 'bon.txt',
      mediaType: 'text/plain',
      base64: Buffer.from('Contract C-1').toString('base64'),
    });
    const contract = (number: string) =>
      s.refused(
        s.invoke(agent, 'documents.record', {
          evidenceId: id,
          kind: 'contract',
          body: {
            type: 'other',
            number,
            date: '2026-10-05',
            parties: [{ role: 'provider', name: 'Furnizor Exemplu SRL' }],
          },
          citations: {},
        }),
      );
    expect(await contract(`C-${mask}`)).toMatchObject({ code: 'MASKED_CNP' });
    expect((await contract('C-1'))?.code).not.toBe('MASKED_CNP');
  });

  test('thirteen digits are refused as what may be a CNP, not as one', async () => {
    const { s, agentOf, note } = await company();
    const agent = await agentOf(['ledger.general.propose']);
    const refusal = await s.refused(
      s.propose(
        'ledger.general',
        journal(
          note,
          [
            { account: '5311', side: 'D', amount: '10.00' },
            { account: '581', side: 'C', amount: '10.00' },
          ],
          { reference: `R ${cnp}`, date: '2026-10-05' },
        ),
        agent,
      ),
    );
    expect(refusal!.code).toBe('PERSONAL_DATA');
    expect(refusal!.message).toContain('conține 13 cifre care pot fi un CNP');
  });

  test('a file kept already returns its kept name to who may read it', async () => {
    const { s, agentOf } = await company();
    const file = (filename: string, text: string) => ({
      filename,
      mediaType: 'text/plain',
      base64: Buffer.from(text).toString('base64'),
    });
    const record = async (actor: Actor, filename: string, text: string) =>
      (await s.invoke<{ filename: string }>(actor, 'evidence.record', file(filename, text)))
        .filename;
    await record(s.owner, 'primul.txt', 'document');
    expect(await record(s.owner, 'al doilea.txt', 'document')).toBe('primul.txt');
    expect(await record(await agentOf(['evidence.record']), 'x.txt', 'document')).toBe('x.txt');
    expect(await record(await agentOf(), 'x.txt', 'document')).toBe('primul.txt');
    // A kept name that prints a CNP is personal, whatever the file holds.
    await record(s.owner, `cerere ${cnp}.txt`, 'altul');
    expect(await record(await agentOf(), 'y.txt', 'altul')).toBe('y.txt');
    const listed = await s.list<{ filename: string | null }>(await agentOf(), 'evidence.list');
    expect(JSON.stringify(listed).includes(cnp)).toBe(false);
  });
});
