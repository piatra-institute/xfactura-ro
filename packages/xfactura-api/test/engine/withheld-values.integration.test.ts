import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { hashOf } from 'xfactura-core/hash';
import { dispositions, documentLinks, documents, parties } from '../../source/engine/db/schema';
import type { ActionView } from '../../source/engine/kernel/actions';
import type { Actor } from '../../source/engine/kernel/commands';
import { wireError } from '../../source/engine/kernel/errors';
import type { ProposalView } from '../../source/engine/kernel/views';
import type { WorkItem } from '../../source/engine/kernel/work';
import { camt, camtEntry, iban } from './fixtures/bank';
import { invoiceXml } from './fixtures/invoice';
import { journal, scenario, type Scenario } from './scenario';

// What the engine withholds in one place it gives away in no other: a CNP written in a document's
// number, a reference or a partner's name, and one person's pay, to the two readers who may not
// read them, a viewer and an agent whose grant covers neither personal nor payroll data.
// No assertion prints a CNP: each compares a boolean or a masked value.

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

/** A synthetic CNP with a valid control digit. */
function cnpOf(body: string) {
  const weights = [2, 7, 9, 1, 4, 6, 3, 5, 8, 2, 7, 9];
  const control =
    weights.reduce((sum, weight, index) => sum + weight * Number(body[index]), 0) % 11;
  return `${body}${control === 10 ? 1 : control}`;
}
const cnp = cnpOf('180010140001');
const stranger = cnpOf('180010140002');
const mask = '*'.repeat(13);
const holds = (value: unknown, text = cnp) => JSON.stringify(value).includes(text);

type Item = { id: string; document: string | null; position: { document: { number: string } } };

async function company() {
  const s = await scenario({ clock: () => Date.UTC(2026, 10, 10, 10) });
  open.push(s);
  for (const [axis, value] of [
    ['entity.form', 'srl'],
    ['vat.status', 'normal_vat'],
    ['vat.period', 'monthly'],
  ])
    await s.invoke(s.owner, 'profile.record', { axis, value, effectiveFrom: '2026-01-01' });
  /** An agent of the reviewer's: its reads cover books, evidence and tax data only. */
  const agentOf = async (scopes: string[]) => {
    const { token } = await s.invoke<{ token: string }>(s.reviewer, 'agents.issue', {
      name: 'Asistent',
      expiresAt: s.expiresIn(7),
      scopes,
    });
    return s.engine.agents.authenticate(token, s.company.id);
  };
  const note = (await s.evidence('nota.pdf')).id;
  const receive = async (number: string, extra: Parameters<typeof invoiceXml>[0] = {}) => {
    const { id } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: 'factura.xml',
      mediaType: 'application/xml',
      base64: Buffer.from(
        invoiceXml({ direction: 'sale', number, date: '2026-10-05', ...extra }),
      ).toString('base64'),
    });
    return s.invoke<{ id: string }>(s.owner, 'invoices.import', { evidenceId: id });
  };
  const sell = async (number: string, extra: Parameters<typeof invoiceXml>[0] = {}) => {
    const document = await receive(number, extra);
    const proposal = await s.book('invoices.recognize', {
      documentId: document.id,
      account: '704',
    });
    return { document, proposal };
  };
  return { s, agentOf, note, receive, sell };
}

const cash = (amount = '10.00') => [
  { account: '5311', side: 'D' as const, amount },
  { account: '581', side: 'C' as const, amount },
];

describe('the worklist', () => {
  async function salary() {
    const { s, agentOf } = await company();
    await s.invoke(s.owner, 'payroll.employees.record', {
      lastName: 'Popescu',
      firstName: 'Ana',
      cnp,
      healthFund: 'RO-GL',
    });
    await s.invoke(s.owner, 'treasury.createAccount', {
      kind: 'bank',
      name: 'Cont curent',
      iban,
      currency: 'RON',
      ledgerAccount: '5121',
      openedOn: '2026-01-01',
    });
    const statement = camt({
      id: 'N',
      from: '2026-10-01',
      to: '2026-10-31',
      opening: '50000.00',
      closing: '46765.44',
      entries: camtEntry({
        amount: '3234.56',
        bankRef: 'S1',
        date: '2026-10-10',
        text: 'Salariu octombrie Popescu Ana',
      }),
    });
    const { id } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: 'extras.xml',
      mediaType: 'application/xml',
      base64: Buffer.from(statement).toString('base64'),
    });
    await s.invoke(s.owner, 'bank.import', { evidenceId: id, financialYearId: s.year.id });
    return { s, agent: await agentOf(['work.list', 'work.get', 'work.dispose', 'evidence.list']) };
  }

  test('a fingerprint cannot be recomputed from a guess at what is withheld', async () => {
    const { s, agent } = await salary();
    const waiting = async (actor: Actor) =>
      (await s.work(actor, { kinds: ['bank.unexplained'] }))[0]!;
    const full = await waiting(s.owner);
    expect(full.details.amountMinor).toBe('-323456');
    // The hash of exactly what the owner reads: a reader who guessed all of it learns nothing.
    const guessed = hashOf({
      kind: full.kind,
      subject: full.subject,
      details: full.details,
    });
    expect(full.fingerprint).not.toBe(guessed);
    for (const actor of [s.viewer, agent]) {
      const shown = await waiting(actor);
      expect(shown.details.amountMinor).toBeNull();
      expect(shown.fingerprint).toBe(full.fingerprint);
      expect(holds([shown, await s.invoke(actor, 'work.get', { id: shown.id })], guessed)).toBe(
        false,
      );
    }
  });

  test('the same facts have another fingerprint in another company', async () => {
    const { s } = await company();
    const { identities } = s.engine.commands;
    const hash = hashOf({ any: 'facts' });
    expect(identities!.ofWork(s.company.id, hash)).not.toBe(identities!.ofWork(randomUUID(), hash));
  });

  test('what a person set aside before fingerprints were keyed stays aside, and its old form is never returned', async () => {
    const { s, agentOf, receive } = await company();
    const agent = await agentOf(['work.list', 'work.get', 'documents.get']);
    const waiting = (actor: Actor) => s.work(actor, { kinds: ['document.unproposed'] });
    const about = async (id: string) =>
      (await waiting(s.owner)).find((found) => found.subject.id === id)!;
    const plain = (item: WorkItem) =>
      hashOf({ kind: item.kind, subject: item.subject, details: item.details });
    const document = await receive('V 1');
    const item = await about(document.id);
    // As the engine recorded it before: the plain hash.
    await s.db.write((tx) =>
      tx.insert(dispositions).values({
        id: randomUUID(),
        companyId: s.company.id,
        subjectKind: 'document',
        subjectId: document.id,
        disposition: 'no_booking',
        reason: 'Factură înregistrată în alt program.',
        fingerprint: plain(item),
        createdBy: s.owner.actorId,
      }),
    );
    for (const actor of [s.owner, s.viewer, agent]) {
      expect(await waiting(actor)).toEqual([]);
      const read = await s.invoke<{ state: string; disposition: { fingerprint: string } }>(
        actor,
        'work.get',
        { id: item.id },
      );
      expect(read.state).toBe('disposed');
      expect(read.disposition.fingerprint).toBe(item.fingerprint);
      expect(holds(read, plain(item))).toBe(false);
    }
    // Set aside now, by the fingerprint read; the plain hash is no fingerprint.
    const other = await about((await receive('V 2')).id);
    const decision = {
      id: other.id,
      disposition: 'no_booking',
      reason: 'Factură înregistrată în alt program.',
    };
    const refused = await s.refused(
      s.invoke(s.owner, 'work.dispose', { ...decision, fingerprint: plain(other) }),
    );
    expect(refused).toMatchObject({ code: 'STALE', details: { fingerprint: other.fingerprint } });
    const done = await s.invoke<{ fingerprint: string }>(s.owner, 'work.dispose', {
      ...decision,
      fingerprint: other.fingerprint,
    });
    expect(done.fingerprint).toBe(other.fingerprint);
    expect(await waiting(s.owner)).toEqual([]);
  });
});

describe('proposals', () => {
  test('a payment of pay is named by its own id, not by the reference typed for it', async () => {
    const { s, agentOf, note } = await company();
    const agent = await agentOf(['proposals.list', 'proposals.get']);
    const paid = await s.propose(
      'ledger.general',
      journal(
        note,
        [
          { account: '421', side: 'D', amount: '1234.56' },
          { account: '5311', side: 'C', amount: '1234.56' },
        ],
        { reference: `Popescu Ana ${cnp}`, date: '2026-10-05' },
      ),
    );
    expect(paid.subject === `journal:general:Popescu Ana ${cnp}`).toBe(true);
    for (const actor of [s.viewer, agent]) {
      const views = [
        ...(await s.list<ProposalView>(actor, 'proposals.list', { withInput: true })),
        await s.invoke<ProposalView>(actor, 'proposals.get', { id: paid.id }),
      ];
      expect(views.map((view) => view.subject)).toEqual([
        `proposal:${paid.id}`,
        `proposal:${paid.id}`,
      ]);
      expect(holds(views) || holds(views, 'Popescu')).toBe(false);
    }
    // In a batch's preview, where each member carries its subject.
    const batch = await s.invoke<ActionView>(s.owner, 'proposals.batch.request', {
      members: [
        {
          proposalId: paid.id,
          version: paid.version,
          effectHash: paid.effectHash,
        },
      ],
    });
    expect(holds(batch)).toBe(true);
    const shown = await s.invoke(s.viewer, 'actions.get', { id: batch.id });
    expect(holds(shown) || holds(shown, 'Popescu')).toBe(false);
    const [own] = await s.list<ProposalView>(s.owner, 'proposals.list', { withInput: true });
    expect(own!.subject === paid.subject).toBe(true);
    expect(holds(own!.input)).toBe(true);
  });

  test('a reference with a CNP is refused to who may not read it, held by another proposal or not', async () => {
    const { s, agentOf, note } = await company();
    const agent = await agentOf(['proposals.preview', 'ledger.general.propose', 'proposals.list']);
    const input = (reference: string) =>
      journal(note, cash(), { reference, date: '2026-10-05', description: 'Alta' });
    for (const reference of [`R ${cnp}`, `nr1${cnp}`])
      await s.propose('ledger.general', { ...input(reference), description: 'Prima' });
    const tried = async (reference: string) => [
      await s.refused(
        s.invoke(agent, 'proposals.preview', {
          treatment: 'ledger.general',
          input: input(reference),
        }),
      ),
      await s.refused(s.propose('ledger.general', input(reference), agent)),
    ];
    const known = await tried(`R ${cnp}`);
    expect(known.map((error) => error?.code)).toEqual(['PERSONAL_DATA', 'PERSONAL_DATA']);
    expect(holds(known)).toBe(false);
    for (const reference of [`R ${stranger}`, `nr1${cnp}`, `nr1${stranger}`])
      expect(await tried(reference)).toEqual(known);
    // A reference without one is proposed as before; a person's own conflict is told to them.
    expect((await s.propose('ledger.general', input('R 1'), agent)).status).toBe('proposed');
    expect((await s.refused(s.propose('ledger.general', input(`R ${cnp}`))))?.code).toBe(
      'SUBJECT_EXISTS',
    );
  });
});

describe('a document whose number holds a CNP', () => {
  const scopes = [
    'openItems.list',
    'openItems.get',
    'documents.list',
    'documents.get',
    'vat.journal',
    'proposals.list',
    'work.list',
    'ledger.entry',
    'ledger.journal',
    'migration.reconcile',
  ];

  test('is shown masked wherever it is read, and whole to who may read it', async () => {
    const { s, agentOf, receive, sell } = await company();
    const agent = await agentOf(scopes);
    const { document, proposal } = await sell(`F ${cnp}`);
    // One nobody booked, for the worklist.
    await receive(`G ${cnp}`, { date: '2026-10-06' });
    const read = async (actor: Actor) => ({
      items: await s.list<Item>(actor, 'openItems.list'),
      documents: await s.list<{ id: string; number: string }>(actor, 'documents.list'),
      document: await s.invoke<{ number: string; body: { number: string } }>(
        actor,
        'documents.get',
        { id: document.id },
      ),
      vat: await s.invoke<{ rows: { document: string }[] }>(actor, 'vat.journal', {
        direction: 'output',
        from: '2026-10',
        to: '2026-10',
      }),
      proposals: await s.list(actor, 'proposals.list', { withInput: true }),
      work: await s.work(actor, { kinds: ['document.unproposed'] }),
      entry: await s.invoke(actor, 'ledger.entry', { entryId: proposal.entry!.id }),
      journal: await s.invoke(actor, 'ledger.journal', { from: '2026-10-01', to: '2026-10-31' }),
    });
    const own = await read(s.owner);
    for (const [name, value] of Object.entries(own))
      expect([name, holds(value)]).toEqual([name, true]);
    for (const actor of [s.viewer, agent]) {
      const shown = await read(actor);
      for (const [name, value] of Object.entries(shown))
        expect([name, holds(value)]).toEqual([name, false]);
      expect(shown.items[0]!.document).toBe(`F ${mask}`);
      expect(shown.items[0]!.position.document.number).toBe(`F ${mask}`);
      expect(shown.documents[0]!.number).toBe(`F ${mask}`);
      expect([shown.document.number, shown.document.body.number]).toEqual([
        `F ${mask}`,
        `F ${mask}`,
      ]);
      expect(shown.vat.rows[0]!.document).toBe(`F ${mask}`);
    }
  });

  test('no register, list or review gives it', async () => {
    const { s, agentOf, receive, sell } = await company();
    // The invoices' partner, recorded before names were kept without the CNPs they print.
    await s.db.write((tx) =>
      tx.insert(parties).values({
        id: randomUUID(),
        companyId: s.company.id,
        kind: 'ro_legal_entity',
        country: 'RO',
        taxId: '87654321',
        name: `Exemplu Ion PFA ${cnp}`,
        createdBy: s.owner.actorId,
      }),
    );
    await sell(`F ${cnp}`);
    await receive(`G ${cnp}`, { date: '2026-10-06' });
    await receive(`H ${cnp}`, { direction: 'purchase', date: '2026-10-06' });
    const agent = await agentOf(['toolset:books']);
    const months = { from: '2026-10', to: '2026-10' };
    const days = { from: '2026-10-01', to: '2026-10-31' };
    const inputs: Record<string, unknown> = {
      'determinations.evaluate': { year: 2026 },
      'etransport.list': months,
      'inventory.compare': { date: '2026-10-31' },
      'intrastat.data': { month: '2026-10', flow: 'dispatches' },
      'ledger.generalLedger': { month: '2026-10' },
      'ledger.inventoryRegister': { date: '2026-10-31' },
      'ledger.journal': days,
      'obligations.calendar': months,
      'periods.preview': { month: '2026-10' },
      'profit.register': { year: 2026 },
      'vat.journal': { direction: 'output', ...months },
      'vat.proRata.compute': { year: 2026 },
      'vat.registration': { year: 2026 },
      'work.list': { kinds: ['document.unproposed', 'close.finding'], limit: 200 },
      'yearend.review': { financialYearId: s.year.id },
    };
    const reads = s.engine.operations
      .grantable()
      .filter((operation) => operation.effect === 'read');
    const giving = async (actor: Actor) => {
      const found: string[] = [];
      for (const { id } of reads) {
        const value = await s.invoke(actor, id, inputs[id] ?? {}).catch(() => undefined);
        if (holds(value ?? null)) found.push(id);
      }
      return found.sort();
    };
    const own = await giving(s.owner);
    // Those that quote the number to the owner: the sweep reads what it means to.
    expect(own).toEqual(
      expect.arrayContaining(['documents.list', 'openItems.list', 'parties.list', 'work.list']),
    );
    expect(await giving(s.viewer)).toEqual([]);
    expect(await giving(agent)).toEqual([]);
  });

  test('its partner’s CNP glued to other digits is masked too', async () => {
    const { s, agentOf, sell } = await company();
    const agent = await agentOf(scopes);
    const { document } = await sell(`9${cnp}7`, { counterparty: cnp });
    for (const actor of [s.viewer, agent]) {
      const [item] = await s.list<Item>(actor, 'openItems.list');
      expect(item!.document).toBe(`9${mask}7`);
      const read = await s.invoke<{ number: string }>(actor, 'documents.get', { id: document.id });
      expect(read.number).toBe(`9${mask}7`);
      expect(holds([read, await s.list(actor, 'documents.list')])).toBe(false);
    }
  });

  test('is searched by the number shown, so that a prefix does not spell it', async () => {
    const { s, agentOf, sell } = await company();
    const agent = await agentOf(scopes);
    await sell(`F ${cnp}`);
    await sell('F 17');
    const found = async (actor: Actor, documentNumberPrefix: string, more = {}) =>
      (await s.list<Item>(actor, 'openItems.list', { documentNumberPrefix, ...more })).length;
    for (const actor of [s.viewer, agent]) {
      expect(await found(actor, 'F ')).toBe(2);
      expect(await found(actor, 'F 1')).toBe(1);
      expect(await found(actor, `F ${cnp.slice(0, 2)}`)).toBe(0);
      expect(await found(actor, `F ${cnp}`)).toBe(0);
      expect(await found(actor, `F ${mask}`)).toBe(1);
      expect(await found(actor, 'F ', { limit: 1 })).toBe(1);
    }
    expect(await found(s.owner, 'F 1')).toBe(2);
    expect(await found(s.owner, `F ${cnp}`)).toBe(1);
  });

  test('is masked in the opening’s reconciliation, which compares no CNP for who may not read it', async () => {
    const { s, agentOf, note, receive } = await company();
    const agent = await agentOf(scopes);
    const client = await s.party('Client Exemplu SRL', '87654321');
    const document = await receive(`F ${cnp}`, { date: '2025-12-05' });
    await s.book(
      'ledger.general',
      journal(
        note,
        [
          { account: '4111', side: 'D', amount: '121.00', partyId: client.id, newItem: 'f' },
          { account: '1012', side: 'C', amount: '121.00' },
        ],
        {
          purpose: 'opening',
          date: '2026-01-01',
          newItems: [
            {
              ref: 'f',
              partyId: client.id,
              documentId: document.id,
            },
          ],
        },
      ),
    );
    const figures = (number: string) => ({
      receivables: {
        evidenceId: note,
        rows: [
          {
            account: '4111',
            partyId: client.id,
            document: number,
            currency: 'RON',
            balance: '100.00',
          },
        ],
      },
    });
    const reconcile = (actor: Actor, number = 'ALTA') =>
      s.invoke(actor, 'migration.reconcile', figures(number));
    expect(holds(await reconcile(s.owner))).toBe(true);
    expect(await s.refused(reconcile(s.owner, `F ${cnp}`))).toBeUndefined();
    for (const actor of [s.viewer, agent]) {
      const shown = await reconcile(actor);
      expect([holds(shown), holds(shown, mask)]).toEqual([false, true]);
      const refused = await s.refused(reconcile(actor, `F ${cnp}`));
      expect(refused?.code).toBe('PERSONAL_DATA');
      expect(await s.refused(reconcile(actor, `F ${stranger}`))).toEqual(refused);
    }
  });
});

describe('copies of a document that differ', () => {
  test('state the number without the CNP it holds', async () => {
    const { s, agentOf, receive } = await company();
    const root = await receive(`C-${cnp}`);
    const copy = randomUUID();
    await s.db.write(async (tx) => {
      const [row] = await tx.select().from(documents).where(eq(documents.id, root.id));
      await tx.insert(documents).values({
        ...row!,
        id: copy,
        number: 'C-7',
        bodyHash: randomUUID(),
        sourceKey: `copy:${copy}`,
      });
      await tx.insert(documentLinks).values({
        companyId: s.company.id,
        fromId: copy,
        toId: root.id,
        kind: 'same_as',
        createdBy: s.owner.actorId,
      });
    });
    const agent = await agentOf(['work.list', 'documents.list']);
    const differ = async (actor: Actor) =>
      (await s.work(actor, { kinds: ['document.originsDiffer'] })).filter(
        (item) => item.subject.id === root.id,
      );
    for (const actor of [s.viewer, agent]) {
      const found = await differ(actor);
      expect(found).toHaveLength(1);
      expect(JSON.stringify(found)).toContain(mask);
      expect(holds(found)).toBe(false);
    }
    const [own] = await differ(s.owner);
    expect(JSON.stringify(own!.details)).toContain(cnp);
  });
});

describe('partners', () => {
  test('are listed in the order of the names shown', async () => {
    const { s } = await company();
    const names = [`Ion ${cnp}`, 'Ion 10', 'Ion Vlad'];
    await s.db.write((tx) =>
      tx.insert(parties).values(
        names.map((name) => ({
          id: randomUUID(),
          companyId: s.company.id,
          kind: 'ro_individual' as const,
          country: 'RO',
          name,
          createdBy: s.owner.actorId,
        })),
      ),
    );
    const listed = async (actor: Actor) =>
      (await s.list<{ name: string }>(actor, 'parties.list')).map((party) => party.name);
    expect(await listed(s.viewer)).toEqual([`Ion ${mask}`, 'Ion 10', 'Ion Vlad']);
    expect((await listed(s.owner)).map((name) => holds(name))).toEqual([false, true, false]);
  });

  test('an agent without personal data does not learn whose a guessed CNP is', async () => {
    const { s, agentOf } = await company();
    const agent = await agentOf(['parties.create', 'parties.list']);
    const employee = await s.invoke<{ partyId: string }>(s.owner, 'payroll.employees.record', {
      lastName: 'Popescu',
      firstName: 'Dan',
      cnp,
      healthFund: 'RO-GL',
    });
    const create = (actor: Actor, kind: string, taxId?: string, name = 'Ghicit') =>
      s.invoke<{ id: string; name: string }>(actor, 'parties.create', {
        kind,
        country: 'RO',
        name,
        ...(taxId ? { taxId } : {}),
      });
    const known = await s.refused(create(agent, 'ro_individual', cnp));
    expect(known).toMatchObject({
      code: 'PERSONAL_DATA',
      details: { missing: ['personal'], reason: 'grant' },
    });
    expect(holds(known)).toBe(false);
    for (const [kind, code] of [
      ['ro_individual', stranger],
      ['ro_individual', '1234567890123'],
      ['ro_legal_entity', cnp],
      ['ro_legal_entity', `RO ${stranger}`],
    ] as const)
      expect(await s.refused(create(agent, kind, code))).toEqual(known);
    // Without a CNP, and a company by its code, as before; a person is told of the duplicate.
    expect((await create(agent, 'ro_individual')).name).toBe('Ghicit');
    expect((await create(agent, 'ro_legal_entity', '87654321')).name).toBe('Ghicit');
    expect(await s.refused(create(s.owner, 'ro_individual', cnp))).toMatchObject({
      code: 'PARTY_EXISTS',
      details: { partyId: employee.partyId },
    });
  });

  test('a CNP in a name is not recorded, and one recorded before is masked', async () => {
    const { s, agentOf } = await company();
    const agent = await agentOf(['parties.create', 'parties.list', 'parties.get']);
    const create = (name: string) =>
      s.invoke<{ id: string; name: string }>(s.owner, 'parties.create', {
        kind: 'ro_individual',
        country: 'RO',
        name,
      });
    expect((await create(`Ion Exemplu, CNP ${cnp}`)).name).toBe('Ion Exemplu');
    expect((await s.refused(create(cnp)))?.code).toBe('PARTY_NAME');
    const id = randomUUID();
    await s.db.write((tx) =>
      tx.insert(parties).values({
        id,
        companyId: s.company.id,
        kind: 'ro_individual',
        country: 'RO',
        name: `Dan ${cnp}`,
        createdBy: s.owner.actorId,
      }),
    );
    // A labelled code, kept as a company's before the engine read such codes.
    await s.db.write((tx) =>
      tx.insert(parties).values({
        id: randomUUID(),
        companyId: s.company.id,
        kind: 'ro_legal_entity',
        country: 'RO',
        taxId: `CNP${cnp}`,
        name: 'Vechi',
        createdBy: s.owner.actorId,
      }),
    );
    for (const actor of [s.viewer, agent])
      expect(holds(await s.list(actor, 'parties.list'))).toBe(false);
    const read = async (actor: Actor) => [
      (await s.list<{ id: string; name: string }>(actor, 'parties.list')).find(
        (party) => party.id === id,
      )!.name,
      (await s.invoke<{ name: string }>(actor, 'parties.get', { partyId: id })).name,
    ];
    for (const actor of [s.viewer, agent])
      expect(await read(actor)).toEqual([`Dan ${mask}`, `Dan ${mask}`]);
    expect((await read(s.owner)).every((name) => name === `Dan ${cnp}`)).toBe(true);
  });

  test('a CNP given as a company’s code leaves no trace in the answer or the log', async () => {
    const { s } = await company();
    const logged = spyOn(console, 'error').mockImplementation(() => {});
    try {
      let raw: unknown;
      await s
        .invoke(s.owner, 'parties.create', {
          kind: 'ro_legal_entity',
          country: 'RO',
          taxId: cnp,
          name: 'Exemplu SRL',
        })
        .catch((error: unknown) => (raw = error));
      // What REST and MCP answer.
      const wire = wireError(raw);
      expect(wire.status).toBe(409);
      expect(holds(wire)).toBe(false);
      expect(holds(logged.mock.calls)).toBe(false);
    } finally {
      logged.mockRestore();
    }
  });
});

test('a file kept already returns the name its caller sent', async () => {
  const { s, agentOf } = await company();
  const agent = await agentOf(['evidence.record']);
  const file = (filename: string) => ({
    filename,
    mediaType: 'application/pdf',
    base64: Buffer.from('document sintetic').toString('base64'),
  });
  type Kept = { id: string; filename: string };
  const first = await s.invoke<Kept>(s.owner, 'evidence.record', file('concediu Popescu Dan.pdf'));
  const again = await s.invoke<Kept>(agent, 'evidence.record', file('x.pdf'));
  expect(again).toEqual({ ...first, filename: 'x.pdf' });
  const [listed] = (await s.list<Kept>(s.owner, 'evidence.list')).filter(
    (item) => item.id === first.id,
  );
  expect(listed!.filename).toBe('concediu Popescu Dan.pdf');
});
