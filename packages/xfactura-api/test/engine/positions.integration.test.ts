import type { InStatement, ResultSet, TransactionMode } from '@libsql/client';
import { afterAll, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { createdPositions } from '../../source/engine/kernel/position-reads';
import type { BookedPosition, ProposalRead } from '../../source/engine/kernel/views';
import { journal, scenario, type Scenario } from './scenario';

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

function observeStatements(
  s: Scenario,
  onExecute: (statement: InStatement, result: ResultSet) => void,
) {
  const transaction = s.db.client.transaction.bind(s.db.client);
  return spyOn(s.db.client, 'transaction').mockImplementation(async (mode?: TransactionMode) => {
    const tx = await transaction(mode);
    const execute = tx.execute.bind(tx);
    tx.execute = async (statement) => {
      const result = await execute(statement);
      onExecute(statement, result);
      return result;
    };
    return tx;
  });
}

test('a foreign position is unreadable even when a shown effect names it', async () => {
  const s = await scenario();
  open.push(s);
  const party = await s.party('Client Sintetic SRL', '87654321');
  const booking = await s.book(
    'ledger.general',
    journal(
      (await s.evidence()).id,
      [
        { account: '4111', side: 'D', amount: '1.00', newItem: 'sale' },
        { account: '704', side: 'C', amount: '1.00' },
      ],
      { newItems: [{ ref: 'sale', partyId: party.id }] },
    ),
  );
  const id = booking.effect!.openItems[0]!.id;
  const other = await s.engine.companies.create(s.owner.actorId, randomUUID(), {
    name: 'Other Synthetic SRL',
    cui: '98765432',
    year: 2026,
  });
  const actor = { ...s.owner, companyId: other.id };
  const evidence = await s.invoke<{ id: string }>(actor, 'evidence.record', {
    filename: 'foreign-position.pdf',
    mediaType: 'application/pdf',
    base64: Buffer.from('Synthetic evidence').toString('base64'),
  });
  const proposal = await s.propose(
    'ledger.general',
    journal(evidence.id, [
      { account: '5121', side: 'D', amount: '1.00' },
      { account: '4111', side: 'C', amount: '1.00', openItem: id },
    ]),
    actor,
  );
  expect(proposal.status).toBe('blocked');
  const read = await s.invoke<ProposalRead>(actor, 'proposals.get', { id: proposal.id });
  expect(read.effect?.lines[1]?.openItem).toBe(id);
  expect((await s.refused(s.invoke(actor, 'openItems.get', { id })))?.code).toBe('NOT_FOUND');
  expect(read.effect?.positions).toEqual({ [id]: { id, unavailable: true } });
});

test('a blocked journal keeps unresolved refs in lines without listing them as positions', async () => {
  const s = await scenario();
  open.push(s);
  const refs = ['x', randomUUID()];
  const input = journal((await s.evidence()).id, [
    ...refs.map((newItem) => ({ account: '4111', side: 'D' as const, amount: '1.00', newItem })),
    { account: '704', side: 'C', amount: '2.00' },
  ]);
  const preview = await s.invoke<{ effect: ProposalRead['effect'] }>(s.owner, 'proposals.preview', {
    treatment: 'ledger.general',
    input,
  });
  const proposal = await s.propose('ledger.general', input);
  expect(proposal.status).toBe('blocked');
  const saved = await s.invoke<ProposalRead>(s.owner, 'proposals.get', { id: proposal.id });
  for (const effect of [preview.effect, saved.effect]) {
    expect(effect?.lines.slice(0, 2).map((line) => line.openItem)).toEqual(refs);
    expect(effect?.positions).toEqual({});
  }
});

test('a blocked non-personnel line reveals only the id of a personnel position without pay access', async () => {
  const s = await scenario();
  open.push(s);
  const employee = await s.party('Angajat Sintetic', '87654321');
  const evidenceId = (await s.evidence()).id;
  const payroll = await s.book(
    'ledger.general',
    journal(
      evidenceId,
      [
        { account: '641', side: 'D', amount: '1234.56' },
        { account: '421', side: 'C', amount: '1234.56', newItem: 'pay' },
      ],
      { newItems: [{ ref: 'pay', partyId: employee.id }] },
    ),
  );
  const id = payroll.effect!.openItems[0]!.id;
  const { token } = await s.invoke<{ token: string }>(s.reviewer, 'agents.issue', {
    name: 'Cititor sintetic',
    scopes: ['openItems.get', 'ledger.general.propose', 'proposals.get', 'proposals.preview'],
    expiresAt: s.expiresIn(7),
  });
  const agent = await s.engine.agents.authenticate(token, s.company.id);
  const input = journal(evidenceId, [
    { account: '5121', side: 'D', amount: '1.00' },
    { account: '4111', side: 'C', amount: '1.00', openItem: id },
  ]);
  const blocked = await s.propose('ledger.general', input, agent);
  expect(blocked.status).toBe('blocked');
  expect(blocked.issues).toContainEqual(expect.objectContaining({ code: 'OPEN_ITEM_ACCOUNT' }));
  const owner = await s.invoke<ProposalRead>(s.owner, 'proposals.get', { id: blocked.id });
  expect(owner.effect?.positions[id]).toMatchObject({
    party: { name: 'Angajat Sintetic' },
    balance: '-1234.56',
  });

  for (const actor of [agent, s.viewer]) {
    const read = await s.invoke<ProposalRead>(actor, 'proposals.get', { id: blocked.id });
    expect(read.effect?.lines).toContainEqual(
      expect.objectContaining({ account: '4111', openItem: id }),
    );
    expect(read.effect?.positions).toEqual({ [id]: { id, unavailable: true } });
  }
  const preview = await s.invoke<{ effect: ProposalRead['effect'] }>(agent, 'proposals.preview', {
    treatment: 'ledger.general',
    input,
  });
  expect(preview.effect?.positions).toEqual({ [id]: { id, unavailable: true } });
});

test('the same sealed party identity appears in positions and a schedule-only effect', async () => {
  const s = await scenario();
  open.push(s);
  const cnp = '2850722170021';
  const { id: partyId } = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
    kind: 'ro_individual',
    country: 'RO',
    name: 'Asociat Sintetic',
    taxId: cnp,
  });
  await s.invoke(s.owner, 'parties.recordCnp', { partyId, cnp });
  const { id: evidenceId } = await s.evidence('balanta-deschidere.pdf');
  const ref = `client-${cnp}`;
  const opening = await s.book(
    'ledger.general',
    journal(
      evidenceId,
      [
        { account: '5121', side: 'D', amount: '1000.00' },
        { account: '4551', side: 'C', amount: '1000.00', newItem: ref },
      ],
      {
        date: '2026-01-01',
        purpose: 'opening',
        reference: `OPENING-LOAN ${cnp}`,
        newItems: [{ ref, partyId }],
      },
    ),
  );
  const id = opening.effect!.openItems[0]!.id;
  const input = {
    openItem: id,
    date: '2026-02-01',
    start: '2026-01-01',
    evidenceId: (await s.evidence('contract.pdf')).id,
    instalments: [{ due: '2027-01-01', principal: '1000.00' }],
  };
  const schedule = await s.propose('loans.schedule', input);
  expect(schedule.issues).toEqual([]);
  const grant = await s.invoke<{ token: string }>(s.reviewer, 'agents.issue', {
    name: 'Cititor sintetic',
    scopes: ['openItems.list', 'openItems.get', 'parties.get', 'proposals.get', 'ledger.entry'],
    expiresAt: s.expiresIn(7),
  });
  const agent = await s.engine.agents.authenticate(grant.token, s.company.id);

  for (const actor of [s.owner, agent]) {
    const {
      id: partner,
      name,
      taxId,
    } = await s.invoke<BookedPosition['party']>(actor, 'parties.get', { partyId });
    expect(taxId).toBeTruthy();
    expect(taxId).not.toBe(cnp);
    if (actor === agent) expect(taxId).toBe('*************');
    const position = await s.invoke<BookedPosition>(actor, 'openItems.get', { id });
    expect(position.party).toEqual({ id: partner, name, taxId });
    expect(position.document).toBeNull();
    expect(position.origin).toMatchObject({
      entryId: opening.entry!.id,
      reference: `OPENING-LOAN ${actor === agent ? '*************' : cnp}`,
    });
    const created = await s.invoke<ProposalRead>(actor, 'proposals.get', { id: opening.id });
    expect(created.effect?.positions[id]).toEqual({
      ...position,
      created: true,
      ref: actor === agent ? 'client-*************' : ref,
    });
    const [listed] = await s.list<{ position: BookedPosition }>(actor, 'openItems.list', {
      partyId,
    });
    expect(listed?.position).toEqual(position);
    const read = await s.invoke<ProposalRead>(actor, 'proposals.get', { id: schedule.id });
    expect(read.effect?.lines).toEqual([]);
    expect(read.effect?.schedules.map((item) => item.openItem)).toEqual([id]);
    // A position the effect only schedules carries the ref its opening entry typed for it.
    expect(read.effect?.positions).toEqual({
      [id]: { ...position, ref: actor === agent ? 'client-*************' : ref },
    });
    const entry = await s.invoke<{ positions: Record<string, BookedPosition> }>(
      actor,
      'ledger.entry',
      { entryId: opening.entry!.id },
    );
    expect(entry.positions).toEqual({ [id]: position });
  }
  const preview = await s.invoke<{ effect: ProposalRead['effect'] }>(s.owner, 'proposals.preview', {
    treatment: 'loans.schedule',
    input,
  });
  expect(preview.effect?.positions[id]).toMatchObject({ id, party: { id: partyId } });
});

test('proposal and entry grants leave named positions unavailable without openItems.get', async () => {
  const s = await scenario();
  open.push(s);
  const party = await s.party('Client Sintetic SRL', '87654321');
  const proposal = await s.propose(
    'ledger.general',
    journal(
      (await s.evidence()).id,
      [
        { account: '4111', side: 'D', amount: '1.00', newItem: 'sale' },
        { account: '704', side: 'C', amount: '1.00' },
      ],
      { newItems: [{ ref: 'sale', partyId: party.id }] },
    ),
  );
  const id = proposal.effect!.openItems[0]!.id;
  const agentFor = async (operation: string) => {
    const { token } = await s.invoke<{ token: string }>(s.reviewer, 'agents.issue', {
      name: operation,
      scopes: [operation],
      expiresAt: s.expiresIn(7),
    });
    return s.engine.agents.authenticate(token, s.company.id);
  };
  const proposalReader = await agentFor('proposals.get');
  const readProposal = () =>
    s.invoke<ProposalRead>(proposalReader, 'proposals.get', { id: proposal.id });
  const unavailable = { [id]: { id, unavailable: true } } as const;
  expect((await readProposal()).effect?.positions).toEqual(unavailable);
  expect((await s.refused(s.invoke(proposalReader, 'openItems.get', { id })))?.code).toBe(
    'AGENT_SCOPE',
  );

  const posted = await s.post(await s.approve(proposal));
  expect((await readProposal()).effect?.positions).toEqual(unavailable);
  const entryReader = await agentFor('ledger.entry');
  const entry = await s.invoke<{ lines: { openItem: string | null }[]; positions: unknown }>(
    entryReader,
    'ledger.entry',
    { entryId: posted.entry!.id },
  );
  expect(entry.lines.map((line) => line.openItem)).toContain(id);
  expect(entry.positions).toEqual(unavailable);
});

test('the origin of a position opened alongside a salary payment hides the payment reference from a viewer', async () => {
  const s = await scenario();
  open.push(s);
  const party = await s.party('Client Sintetic SRL', '87654321');
  const evidenceId = (await s.evidence()).id;
  const payroll = await s.book(
    'ledger.general',
    journal(
      evidenceId,
      [
        { account: '641', side: 'D', amount: '1.00' },
        { account: '421', side: 'C', amount: '1.00', newItem: 'pay' },
      ],
      { newItems: [{ ref: 'pay', partyId: party.id }] },
    ),
  );
  const reference = 'SALARY-PAYMENT-1';
  const payment = await s.book(
    'ledger.general',
    journal(
      evidenceId,
      [
        {
          account: '421',
          side: 'D',
          amount: '1.00',
          openItem: payroll.effect!.openItems[0]!.id,
          partyId: party.id,
        },
        { account: '4111', side: 'D', amount: '1.00', newItem: 'sale' },
        { account: '5121', side: 'C', amount: '2.00' },
      ],
      { reference, newItems: [{ ref: 'sale', partyId: party.id }] },
    ),
  );
  const id = payment.effect!.openItems[0]!.id;
  const owner = await s.invoke<BookedPosition>(s.owner, 'openItems.get', { id });
  const viewer = await s.invoke<BookedPosition>(s.viewer, 'openItems.get', { id });
  expect(owner.origin).toMatchObject({ entryId: payment.entry!.id, reference });
  expect(viewer).toEqual({ ...owner, origin: { ...owner.origin!, reference: null } });
  // Nor does a proposal settling it; the ref typed for the client's position is given, as it
  // names no pay.
  const receipt = await s.propose(
    'ledger.general',
    journal(evidenceId, [
      { account: '5121', side: 'D', amount: '1.00' },
      { account: '4111', side: 'C', amount: '1.00', openItem: id },
    ]),
  );
  const settled = async (actor: typeof s.owner) =>
    (await s.invoke<ProposalRead>(actor, 'proposals.get', { id: receipt.id })).effect?.positions[
      id
    ];
  expect(await settled(s.owner)).toMatchObject({ ref: 'sale' });
  expect(await settled(s.viewer)).toEqual({ ...viewer, ref: 'sale' });
});

test('a payment of either of two items one opening entry opened names its own ref, masked for a viewer, beside salaries owed', async () => {
  const s = await scenario();
  open.push(s);
  const party = await s.party('Client Sintetic SRL', '87654321');
  const cnp = '2850722170021';
  const refs = ['fc-12', `fc-17-${cnp}`];
  const evidenceId = (await s.evidence('balanta-deschidere.pdf')).id;
  // An opening balance of the bank, two client invoices and salaries owed: by its lines, a
  // salary payment, whose reference a reader without pay access does not get.
  const opening = await s.book(
    'ledger.general',
    journal(
      evidenceId,
      [
        { account: '5121', side: 'D', amount: '1000.00' },
        ...refs.map((newItem) => ({
          account: '4111',
          side: 'D' as const,
          amount: '100.00',
          newItem,
        })),
        { account: '421', side: 'C', amount: '300.00', newItem: 'sal-1' },
        { account: '1012', side: 'C', amount: '900.00' },
      ],
      {
        date: '2026-01-01',
        purpose: 'opening',
        reference: 'SOLD-INITIAL',
        newItems: [...refs, 'sal-1'].map((ref) => ({ ref, partyId: party.id })),
      },
    ),
  );
  const opened = (account: string) =>
    opening.effect!.lines.filter((line) => line.account === account).map((line) => line.openItem!);
  const ids = opened('4111');
  expect(ids).toHaveLength(2);
  const read = async (actor: typeof s.owner, id: string) =>
    (await s.invoke<ProposalRead>(actor, 'proposals.get', { id })).effect!.positions;
  for (const [index, id] of ids.entries()) {
    const payment = await s.propose(
      'ledger.general',
      journal(evidenceId, [
        { account: '5121', side: 'D', amount: '100.00' },
        { account: '4111', side: 'C', amount: '100.00', openItem: id },
      ]),
    );
    expect(payment.status).toBe('proposed');
    // The ref is read with the entry's reference, in the same statement.
    const statements: string[] = [];
    const observed = observeStatements(s, (statement) => {
      const sql = typeof statement === 'string' ? statement : statement.sql;
      if (sql.includes("'$.newItems'")) statements.push(sql);
    });
    let owner: NonNullable<ProposalRead['effect']>['positions'];
    let viewer: typeof owner;
    try {
      owner = await read(s.owner, payment.id);
      viewer = await read(s.viewer, payment.id);
    } finally {
      observed.mockRestore();
    }
    expect(statements).toHaveLength(2);
    for (const sql of statements) expect(sql).toContain("'$.reference'");
    expect(Object.keys(owner)).toEqual([id]);
    // Both positions share the entry, its reference and the absence of a document: the ref
    // typed for each is what tells them apart.
    expect(owner[id]).toMatchObject({
      document: null,
      origin: { entryId: opening.entry!.id, reference: 'SOLD-INITIAL' },
      ref: refs[index],
    });
    // The viewer gets the client's ref, masked, though not the salary entry's reference.
    const position = owner[id] as BookedPosition;
    expect(viewer).toEqual({
      [id]: {
        ...position,
        origin: { ...position.origin!, reference: null },
        ref: ['fc-12', 'fc-17-*************'][index],
      },
    });
    const listed = await s.list<ProposalRead>(s.owner, 'proposals.list');
    expect(listed.find((item) => item.id === payment.id)?.effect?.positions).toEqual(owner);
  }
  // The salaries owed: their ref for the owner, and nothing of them for the viewer.
  const [salary] = opened('421');
  const pay = await s.propose(
    'ledger.general',
    journal(evidenceId, [
      { account: '421', side: 'D', amount: '300.00', openItem: salary, partyId: party.id },
      { account: '5121', side: 'C', amount: '300.00' },
    ]),
  );
  expect((await read(s.owner, pay.id))[salary!]).toMatchObject({ ref: 'sal-1' });
  const hidden = await s.invoke<ProposalRead>(s.viewer, 'proposals.get', { id: pay.id });
  expect(JSON.stringify(hidden)).not.toContain('sal-1');

  // Only a proposal's read names a booked position by its ref: the reads of open items and of the
  // opening entry give none, to the owner (the salaries owed included) or to the viewer.
  const readers: [typeof s.owner, string[]][] = [
    [s.owner, [...ids, salary!]],
    [s.viewer, ids],
  ];
  for (const [actor, expected] of readers) {
    const got = await Promise.all(
      expected.map((id) => s.invoke<BookedPosition>(actor, 'openItems.get', { id })),
    );
    const listed = await s.list<{ position: BookedPosition }>(actor, 'openItems.list', {
      partyId: party.id,
      openOnly: false,
    });
    const entry = await s.invoke<{ positions?: Record<string, BookedPosition> }>(
      actor,
      'ledger.entry',
      { entryId: opening.entry!.id },
    );
    for (const positions of [
      got,
      listed.map((item) => item.position),
      Object.values(entry.positions ?? {}),
    ]) {
      expect(positions.map((position) => position.id).sort()).toEqual([...expected].sort());
      for (const position of positions) expect(position).not.toHaveProperty('ref');
      for (const ref of ['fc-12', 'fc-17', 'sal-1'])
        expect(JSON.stringify(positions)).not.toContain(ref);
    }
  }
});

// A ref `nr1<CNP>` reached a viewer and an agent in clear: thirteen digits glued to another digit
// were read as part of a longer number, the CNP of the person the position names included.
test('a ref, a reference, a description or a memo printing the CNP of an individual its entry names, glued or in any groups, is masked in every read, with any other that may be one; an entry naming no person keeps its numbers', async () => {
  const s = await scenario();
  open.push(s);
  // Synthetic CNPs with valid control digits: the partner's, and two of no partner.
  const cnp = '2850722170021';
  const other = '1800101400016';
  const guarantor = '2700615123450';
  const { id: partyId } = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
    kind: 'ro_individual',
    country: 'RO',
    name: 'Asociat Sintetic',
    taxId: cnp,
  });
  const company = await s.party('Client Sintetic SRL', '87654321');
  // The person's ref glued to her CNP and to thirteen digits of no one's inside a longer number;
  // the company's, to the latter; the entry's reference, her CNP glued and in groups no CNP is
  // written in; its description and a line's memo, her CNP glued, and the description a CNP of no
  // partner, as a text prints one.
  const refs = [`nr1${cnp}-4${other}7`, `cont-4${other}7`];
  const grouped = (code: string) =>
    [code.slice(0, 3), code.slice(3, 7), code.slice(7, 10), code.slice(10)].join(' ');
  const evidenceId = (await s.evidence('balanta-deschidere.pdf')).id;
  const opening = await s.book(
    'ledger.general',
    journal(
      evidenceId,
      [
        { account: '5121', side: 'D', amount: '300.00', memo: `chitanța nr1${cnp}` },
        { account: '4111', side: 'D', amount: '100.00', newItem: refs[0] },
        { account: '4111', side: 'D', amount: '200.00', newItem: refs[1] },
        { account: '1012', side: 'C', amount: '600.00' },
      ],
      {
        date: '2026-01-01',
        purpose: 'opening',
        reference: `SI-nr1${cnp} ${grouped(cnp)}`,
        description: `Sold inițial nr1${cnp}-4${other}7, garant ${guarantor}`,
        newItems: [
          { ref: refs[0]!, partyId },
          { ref: refs[1]!, partyId: company.id },
        ],
      },
    ),
  );
  const ids = opening.effect!.openItems.map((item) => item.id);
  // The payment's reference, her CNP glued: a general entry's subject holds it.
  const payment = await s.propose(
    'ledger.general',
    journal(
      evidenceId,
      [
        { account: '5121', side: 'D', amount: '300.00' },
        ...ids.map((openItem, index) => ({
          account: '4111',
          side: 'C' as const,
          amount: ['100.00', '200.00'][index]!,
          openItem,
        })),
      ],
      { reference: `PL-nr1${cnp}` },
    ),
  );
  const grant = await s.invoke<{ token: string }>(s.reviewer, 'agents.issue', {
    name: 'Cititor sintetic',
    scopes: [
      'openItems.get',
      'openItems.list',
      'proposals.get',
      'proposals.list',
      'ledger.entry',
      'ledger.journal',
    ],
    expiresAt: s.expiresIn(7),
  });
  const agent = await s.engine.agents.authenticate(grant.token, s.company.id);
  // Her CNP in any grouping, glued included. Thirteen other digits that may be a CNP are masked with
  // hers where a person is named, so that hers is not told from a guess; the company's ref names
  // no one and keeps them.
  const hers = new RegExp([...cnp].join('[\\s.-]*'));
  const entryId = opening.entry!.id;
  for (const actor of [s.owner, s.viewer, agent]) {
    const masked = actor !== s.owner;
    const hidden = masked ? '*************' : cnp;
    // The entry's reference, read with either position: the company's names no one, but the entry
    // names the person.
    for (const id of ids)
      expect(
        (await s.invoke<BookedPosition>(actor, 'openItems.get', { id })).origin?.reference ===
          `SI-nr1${hidden} ${masked ? hidden : grouped(cnp)}`,
      ).toBe(true);
    // Every place a read gives the entries' texts: a proposal's subject, its effect (its
    // description, its explanation), its input (the description, the reference, the lines' new
    // items and memos, the new items' refs), the list's, the entry's and the journal's
    // (description, document number, memos).
    const reads = {
      get: await s.invoke(actor, 'proposals.get', { id: opening.id }),
      payment: await s.invoke(actor, 'proposals.get', { id: payment.id }),
      list: await s.invoke(actor, 'proposals.list', { withInput: true }),
      entry: await s.invoke(actor, 'ledger.entry', { entryId }),
      journal: await s.invoke(actor, 'ledger.journal', { from: '2026-01-01', to: '2026-12-31' }),
    };
    for (const [read, value] of Object.entries(reads))
      expect([read, hers.test(JSON.stringify(value))]).toEqual([read, !masked]);
    type Booked = {
      id: string;
      description: string;
      document: { number: string };
      lines: { memo?: string | null }[];
    };
    const journaled = (reads.journal as { entries: Booked[] }).entries.find(
      (item) => item.id === entryId,
    )!;
    // Booleans, so that no failure prints a CNP.
    const beside = masked ? hidden : other;
    const description = `Sold inițial nr1${hidden}-4${beside}7, garant ${masked ? hidden : guarantor}`;
    const reference = `SI-nr1${hidden} ${masked ? hidden : grouped(cnp)}`;
    for (const entry of [reads.entry as Booked, journaled])
      expect([
        entry.description === description,
        entry.document.number === reference,
        entry.lines[0]!.memo === `chitanța nr1${hidden}`,
      ]).toEqual([true, true, true]);
    const { effect, input } = reads.get as ProposalRead & { input?: Record<string, unknown> };
    expect([
      effect?.description === description,
      input?.description === description,
      input?.reference === reference,
    ]).toEqual([true, true, true]);
    // The refs, as the opening created them, its texts one record that names her, and as the
    // payment names them, each a record of its own.
    for (const [proposal, company] of [
      [opening.id, `cont-4${beside}7`],
      [payment.id, refs[1]],
    ] as const) {
      const shown = [`nr1${hidden}-4${beside}7`, company];
      const { effect } = await s.invoke<ProposalRead>(actor, 'proposals.get', { id: proposal });
      expect(
        ids.map((id) => (effect?.positions[id] as { ref?: string }).ref === shown[ids.indexOf(id)]),
      ).toEqual([true, true]);
    }
  }
});

// An agent that revised from the input `proposals.get` masked for it wrote `*************` into the
// proposal (its description; its reference named another subject), and the worklist's revise step
// gave that input in clear to a viewer and an agent.
test('a proposal given back with a masked CNP by a caller without personal data is refused, and the worklist shows its input masked', async () => {
  const s = await scenario();
  open.push(s);
  // Synthetic CNPs with a valid control digit: the partner's, and a guarantor's no record names.
  const cnp = '2850722170021';
  const guarantor = '2700615123450';
  const spaced = `${guarantor.slice(0, 4)} ${guarantor.slice(4, 8)} ${guarantor.slice(8)}`;
  const { id: partyId } = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
    kind: 'ro_individual',
    country: 'RO',
    name: 'Asociat Sintetic',
    taxId: cnp,
  });
  const evidenceId = (await s.evidence('nota.pdf')).id;
  const sold = await s.book(
    'ledger.general',
    journal(
      evidenceId,
      [
        { account: '4111', side: 'D', amount: '100.00', newItem: 'sold-asociat' },
        { account: '704', side: 'C', amount: '100.00' },
      ],
      { date: '2026-03-01', newItems: [{ ref: 'sold-asociat', partyId }] },
    ),
  );
  const position = sold.effect!.openItems[0]!.id;
  // A collection of hers that prints her CNP glued in its description and its reference, and the
  // guarantor's in groups, gone stale once another collection settled the position.
  const collection = await s.propose(
    'ledger.general',
    journal(
      evidenceId,
      [
        { account: '5121', side: 'D', amount: '40.00' },
        { account: '4111', side: 'C', amount: '40.00', openItem: position },
      ],
      {
        date: '2026-03-20',
        reference: `INC-nr1${cnp}`,
        description: `Încasare asociat nr1${cnp}, garant ${spaced}`,
      },
    ),
  );
  await s.book(
    'ledger.general',
    journal(evidenceId, [
      { account: '5311', side: 'D', amount: '100.00' },
      { account: '4111', side: 'C', amount: '100.00', openItem: position },
    ]),
  );
  await s.invoke(s.owner, 'proposals.get', { id: collection.id, recheck: true });
  const grant = await s.invoke<{ token: string }>(s.reviewer, 'agents.issue', {
    name: 'Agent sintetic',
    scopes: [
      'proposals.get',
      'proposals.propose',
      'proposals.revise',
      'ledger.general.propose',
      'ledger.general.revise',
      'work.list',
      'work.get',
    ],
    expiresAt: s.expiresIn(7),
  });
  const agent = await s.engine.agents.authenticate(grant.token, s.company.id);
  // Whether a read prints either CNP, in any groups (a boolean, so that no failure prints it).
  const printed = (read: unknown) =>
    [cnp, guarantor].some((code) =>
      new RegExp([...code].join('[\\s.-]*')).test(JSON.stringify(read)),
    );
  type Item = {
    id: string;
    subject: { id: string };
    next: { operation: string; inputHint: { input?: unknown } }[];
  };
  // The revise step's input, in the list and by the item, as `proposals.get` shows it.
  for (const actor of [s.owner, s.viewer, agent]) {
    const masked = actor !== s.owner;
    const item = (await s.work<Item>(actor)).find((found) => found.subject.id === collection.id)!;
    const single = await s.invoke<{ item: Item | null }>(actor, 'work.get', { id: item.id });
    for (const read of [item, single.item!]) {
      const input = read.next.find((step) => step.operation === 'proposals.revise')!.inputHint
        .input as { description: string; reference: string };
      expect([
        printed(read),
        input.description ===
          (masked
            ? 'Încasare asociat nr1*************, garant *************'
            : `Încasare asociat nr1${cnp}, garant ${spaced}`),
        input.reference === `INC-nr1${masked ? '*************' : cnp}`,
      ]).toEqual([!masked, true, true]);
    }
  }
  // The agent gives back what it read, in a revision or a proposal of its own: refused before
  // anything is recorded.
  const read = await s.invoke<{ version: number; input: Record<string, unknown> }>(
    agent,
    'proposals.get',
    { id: collection.id },
  );
  const refusals = [
    await s.refused(
      s.invoke(agent, 'proposals.revise', {
        proposalId: collection.id,
        version: read.version,
        input: { ...read.input, date: '2026-03-21' },
      }),
    ),
    await s.refused(
      s.invoke(agent, 'proposals.revise', {
        proposalId: collection.id,
        version: read.version,
        input: { ...read.input, reference: `INC-${randomUUID().slice(0, 8)}` },
      }),
    ),
    await s.refused(
      s.invoke(agent, 'proposals.propose', {
        treatment: 'ledger.general',
        input: { ...read.input, reference: `INC-${randomUUID().slice(0, 8)}` },
      }),
    ),
  ];
  expect(refusals.map((refusal) => [refusal?.code, refusal?.message, refusal?.details])).toEqual(
    Array(3).fill([
      'MASKED_CNP',
      'Propunerea conține un CNP mascat, pe care nu îl puteți vedea. Doar cineva cu acces la datele personale o poate propune sau revizui.',
      { missing: ['personal'], reason: 'grant' },
    ]),
  );
  const kept = await s.invoke<{ version: number; input: Record<string, unknown> }>(
    s.owner,
    'proposals.get',
    { id: collection.id },
  );
  expect([kept.version, JSON.stringify(kept.input).includes('*************')]).toEqual([
    read.version,
    false,
  ]);
  // Someone who may read personal data writes what they mean, asterisks included.
  const revised = await s.invoke<{ version: number }>(s.owner, 'proposals.revise', {
    proposalId: collection.id,
    version: kept.version,
    input: { ...kept.input, description: 'Încasare asociat, chitanța *************' },
  });
  expect(revised.version).toBe(kept.version + 1);
});

// A cost centre glued to a named person's CNP and a reversal's reason printing a stranger's reached
// a viewer and an agent in clear: a cost centre, a project and a reason are texts.
test('a cost centre, a project and a reversal’s reason are read as texts, the CNP of a person the record names glued to other digits too', async () => {
  const s = await scenario();
  open.push(s);
  // Synthetic CNPs with a valid control digit: the partner's, and a stranger's no record names.
  const cnp = '2850722170021';
  const stranger = withCheckDigit('196031512345');
  const { id: partyId } = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
    kind: 'ro_individual',
    country: 'RO',
    name: 'Asociat Sintetic',
    taxId: cnp,
  });
  const evidenceId = (await s.evidence('nota.pdf')).id;
  const owed = await s.book(
    'ledger.general',
    journal(
      evidenceId,
      [
        {
          account: '628',
          side: 'D',
          amount: '10.00',
          costCenter: `cc nr1${cnp}`,
          project: `pr ${stranger}`,
        },
        { account: '462', side: 'C', amount: '10.00', newItem: 'servicii' },
      ],
      { date: '2026-10-01', newItems: [{ ref: 'servicii', partyId }] },
    ),
  );
  const reversal = await s.propose('ledger.reverse', {
    entryId: owed.entry!.id,
    date: '2026-10-17',
    reason: `Anulare servicii nr1${cnp}, terț ${stranger}`,
    evidenceId,
    method: 'red',
  });
  // A reversal of her payment blocked without its method: no effect names her, its input's entry
  // does.
  const paid = await s.book(
    'ledger.general',
    journal(evidenceId, [
      {
        account: '462',
        side: 'D',
        amount: '10.00',
        openItem: owed.effect!.openItems[0]!.id,
      },
      { account: '5121', side: 'C', amount: '10.00' },
    ]),
  );
  const blocked = await s.propose('ledger.reverse', {
    entryId: paid.entry!.id,
    date: '2026-10-18',
    reason: `Anulare plată nr1${cnp}`,
    evidenceId,
  });
  // General entries blocked unbalanced, one naming her on a line, one settling her item: a
  // general entry keeps its effect, which names her.
  const unbalanced = (line: { partyId: string } | { openItem: string }, reference: string) =>
    s.propose(
      'ledger.general',
      journal(
        evidenceId,
        [
          { account: '462', side: 'D', amount: '10.00', ...line },
          { account: '5121', side: 'C', amount: '9.00' },
        ],
        { date: '2026-10-19', reference, description: `Plată nr1${cnp}` },
      ),
    );
  const naming = await unbalanced({ partyId }, 'PL-1');
  const settling = await unbalanced({ openItem: owed.effect!.openItems[0]!.id }, 'PL-2');
  const grant = await s.invoke<{ token: string }>(s.reviewer, 'agents.issue', {
    name: 'Agent sintetic',
    scopes: ['proposals.get', 'ledger.journal', 'work.list', 'work.get'],
    expiresAt: s.expiresIn(7),
  });
  const agent = await s.engine.agents.authenticate(grant.token, s.company.id);
  // Whether a read prints either CNP, in any groups (a boolean, so that no failure prints it).
  const printed = (read: unknown) =>
    [cnp, stranger].some((code) =>
      new RegExp([...code].join('[\\s.-]*')).test(JSON.stringify(read)),
    );
  type Read = {
    effect: {
      lines: { analytics?: { costCenter?: string; project?: string } }[];
      explanation?: { details?: { reason?: string } };
    } | null;
    input: { reason?: string; lines?: { costCenter?: string; project?: string }[] };
  };
  type Journal = {
    entries: { lines: { analytics?: { costCenter?: string; project?: string } }[] }[];
  };
  for (const actor of [s.owner, s.viewer, agent]) {
    const masked = actor !== s.owner;
    const general = await s.invoke<Read>(actor, 'proposals.get', { id: owed.id });
    const reversed = await s.invoke<Read>(actor, 'proposals.get', { id: reversal.id });
    const stopped = await s.invoke<Read>(actor, 'proposals.get', { id: blocked.id });
    const descriptions = await Promise.all(
      [naming, settling].map(
        async ({ id }) =>
          (await s.invoke<{ input: { description: string } }>(actor, 'proposals.get', { id })).input
            .description,
      ),
    );
    const booked = await s.invoke<Journal>(actor, 'ledger.journal', {
      from: '2026-10-01',
      to: '2026-10-31',
    });
    const items = await s.work<{ subject: { id: string } }>(actor);
    const analytics = masked
      ? { costCenter: 'cc nr1*************', project: 'pr *************' }
      : { costCenter: `cc nr1${cnp}`, project: `pr ${stranger}` };
    const reason = masked
      ? 'Anulare servicii nr1*************, terț *************'
      : `Anulare servicii nr1${cnp}, terț ${stranger}`;
    expect([
      printed([general, reversed, stopped, descriptions, booked, items]),
      descriptions.every(
        (description) => description === (masked ? 'Plată nr1*************' : `Plată nr1${cnp}`),
      ),
      stopped.effect === null,
      stopped.input.reason ===
        (masked ? 'Anulare plată nr1*************' : `Anulare plată nr1${cnp}`),
      general.effect!.lines[0]!.analytics?.costCenter === analytics.costCenter,
      general.effect!.lines[0]!.analytics?.project === analytics.project,
      general.input.lines![0]!.costCenter === analytics.costCenter,
      booked.entries[0]!.lines[0]!.analytics?.costCenter === analytics.costCenter,
      booked.entries[0]!.lines[0]!.analytics?.project === analytics.project,
      reversed.effect!.explanation?.details?.reason === reason,
      reversed.input.reason === reason,
    ]).toEqual([!masked, true, true, true, true, true, true, true, true, true, true]);
  }
});

// An agent that may preview a general entry naming a person printed guesses at her CNP, glued to
// other digits, and learned which one the preview masked. Every number that may be a CNP is masked
// in a record that names a person, hers or not.
test('a proposal naming a person masks every number that may be a CNP, so that no guess at hers stands out', async () => {
  const s = await scenario();
  open.push(s);
  // Synthetic CNPs with a valid control digit: hers, guesses at it (the third is hers) and other
  // numbers holding a birth date.
  const cnp = withCheckDigit('285072217002');
  const guesses = ['285072217001', '285072217003', '285072217002', '285072217004'].map(
    withCheckDigit,
  );
  const others = Array.from({ length: 13 }, (_, index) =>
    withCheckDigit(`1900101${String(10_000 + index)}`.slice(0, 12)),
  );
  const { id: person } = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
    kind: 'ro_individual',
    country: 'RO',
    name: 'Asociat Sintetic',
    taxId: cnp,
  });
  const evidenceId = (await s.evidence('nota.pdf')).id;
  const grant = await s.invoke<{ token: string }>(s.reviewer, 'agents.issue', {
    name: 'Agent sintetic',
    scopes: ['proposals.preview', 'ledger.general.propose'],
    expiresAt: s.expiresIn(7),
  });
  const agent = await s.engine.agents.authenticate(grant.token, s.company.id);
  // A preview whose memo prints these, and whose new items, hers, are named by these refs.
  const previewed = (memo: string, refs = ['oracol']) =>
    s.invoke<{ effect: { lines: { memo?: string }[] } | null }>(agent, 'proposals.preview', {
      treatment: 'ledger.general',
      input: journal(
        evidenceId,
        [
          { account: '628', side: 'D', amount: `${10 * refs.length}.00`, memo },
          ...refs.map((ref) => ({
            account: '462',
            side: 'C' as const,
            amount: '10.00',
            newItem: ref,
          })),
        ],
        {
          date: '2026-10-16',
          description: 'Servicii',
          newItems: refs.map((ref) => ({ ref, partyId: person })),
        },
      ),
    });
  const preview = async (memo: string) => (await previewed(memo)).effect!.lines[0]!.memo!;
  const glued = (codes: readonly string[]) => codes.map((code) => `nr1${code}`).join(' ');
  // Booleans and counts, so that no failure prints a CNP.
  const masks = (text: string) => text.split('*************').length - 1;
  // One guess, right or wrong, reads the same, and so does any other number that may be a CNP.
  const each = await Promise.all(guesses.map((guess) => preview(`avans nr1${guess}, contract 7`)));
  expect([new Set(each).size, each[0] === 'avans nr1*************, contract 7']).toEqual([1, true]);
  const many = await preview(glued([...guesses, ...others]));
  expect([[...guesses, ...others].some((code) => many.includes(code)), masks(many)]).toEqual([
    false,
    17,
  ]);
  // A long number that holds no birth date is no one's CNP, and stands.
  expect(await preview('factura 20260000123456')).toBe('factura 20260000123456');
  // The refs of the items a preview creates count too.
  const refs = await previewed(
    glued(others),
    guesses.map((guess) => `nr1${guess}`),
  );
  expect(guesses.some((guess) => JSON.stringify(refs).includes(guess))).toBe(false);
});

test('the open item list leaves out personnel positions for a viewer', async () => {
  const s = await scenario();
  open.push(s);
  const party = await s.party('Angajat Sintetic', '87654321');
  const payroll = await s.book(
    'ledger.general',
    journal(
      (await s.evidence()).id,
      [
        { account: '641', side: 'D', amount: '1.00' },
        { account: '421', side: 'C', amount: '1.00', newItem: 'pay' },
      ],
      { newItems: [{ ref: 'pay', partyId: party.id }] },
    ),
  );
  const id = payroll.effect!.openItems[0]!.id;
  const list = (actor: typeof s.owner) =>
    s.list<{ id: string }>(actor, 'openItems.list', { openOnly: false });
  expect((await list(s.owner)).map((item) => item.id)).toEqual([id]);
  expect(await list(s.viewer)).toEqual([]);
});

test('created position lookup limits personnel positions to readers with pay access', async () => {
  const s = await scenario();
  open.push(s);
  const party = await s.party('Client Sintetic SRL', '87654321');
  const ordinary = {
    id: randomUUID(),
    kind: 'receivable',
    controlAccount: '4111',
    partyId: party.id,
    currency: 'RON',
    normalSide: 'D' as const,
    mayReverse: false,
  };
  const pay = {
    ...ordinary,
    id: randomUUID(),
    kind: 'payable',
    controlAccount: '421',
    normalSide: 'C' as const,
  };
  const read = (access: boolean) =>
    s.db.read((tx) =>
      createdPositions(tx, s.owner, { pay: access, personal: access }, [ordinary, pay]),
    );
  expect([...(await read(false)).keys()]).toEqual([ordinary.id]);
  expect([...(await read(true)).keys()]).toEqual([ordinary.id, pay.id]);
});

test('proposal list reads one position input per proposal at its current version in one statement', async () => {
  const s = await scenario();
  open.push(s);
  const party = await s.party('Client Sintetic SRL', '87654321');
  const evidenceId = (await s.evidence()).id;
  const input = (reference: string, ref: string) =>
    journal(
      evidenceId,
      [
        { account: '4111', side: 'D', amount: '1.00', newItem: ref },
        { account: '704', side: 'C', amount: '1.00' },
      ],
      { reference, newItems: [{ ref, partyId: party.id }] },
    );
  const initial = await s.propose('ledger.general', input('NC-REVISED', 'old'));
  const revised = await s.revise('ledger.general', initial, input('NC-REVISED', 'current'));
  const other = await s.propose('ledger.general', input('NC-OTHER', 'other'));

  const rowsPerInputRead: number[] = [];
  const observed = observeStatements(s, (_, result) => {
    // The position lookup selects input without the effect. The list omits the public input.
    if (result.columns.includes('input_json') && !result.columns.includes('effect_json'))
      rowsPerInputRead.push(result.rows.length);
  });
  try {
    const listed = await s.list<ProposalRead>(s.owner, 'proposals.list');
    expect(rowsPerInputRead).toEqual([2]);
    for (const [proposal, ref] of [
      [revised, 'current'],
      [other, 'other'],
    ] as const) {
      const read = listed.find((item) => item.id === proposal.id);
      const id = proposal.effect!.openItems[0]!.id;
      expect(read?.version).toBe(proposal.version);
      expect(read?.effect?.positions[id]).toMatchObject({ ref });
    }
  } finally {
    observed.mockRestore();
  }
});

test('a page of 100 positions takes the same number of SQL statements as a page of one', async () => {
  const s = await scenario();
  open.push(s);
  const customer = await s.party('Client Sintetic SRL', '87654321');
  const supplier = await s.party('Alt Client Sintetic SRL', '98765432');
  const evidenceId = (await s.evidence()).id;
  for (const count of [50, 51]) {
    const newItems = Array.from({ length: count }, (_, index) => ({
      ref: `sale-${index}`,
      partyId: customer.id,
    }));
    await s.book(
      'ledger.general',
      journal(
        evidenceId,
        [
          ...newItems.map(({ ref }) => ({
            account: '4111',
            side: 'D' as const,
            amount: '1.00',
            newItem: ref,
          })),
          { account: '704', side: 'C', amount: `${count}.00` },
        ],
        { reference: `NC-MULTI-${count}`, newItems },
      ),
    );
  }
  const other = await s.book(
    'ledger.general',
    journal(
      evidenceId,
      [
        { account: '4111', side: 'D', amount: '1.00', newItem: 'other' },
        { account: '704', side: 'C', amount: '1.00' },
      ],
      { reference: 'NC-OTHER', newItems: [{ ref: 'other', partyId: supplier.id }] },
    ),
  );
  const otherId = other.effect!.openItems[0]!.id;
  await s.book(
    'ledger.general',
    journal(
      evidenceId,
      [
        { account: '5121', side: 'D', amount: '1.00' },
        { account: '4111', side: 'C', amount: '1.00', openItem: otherId },
      ],
      { reference: 'NC-SETTLED' },
    ),
  );

  const list = (input: object, actor = s.owner) =>
    s.invoke<{ items: { id: string; position: BookedPosition }[]; next: string | null }>(
      actor,
      'openItems.list',
      input,
    );
  let count = 0;
  const observed = observeStatements(s, () => count++);
  try {
    for (const actor of [s.owner, s.viewer]) {
      count = 0;
      const one = await list({ limit: 1 }, actor);
      const statements = count;
      expect(statements).toBeGreaterThan(0);
      count = 0;
      const full = await list({ limit: 100 }, actor);
      expect(count).toBe(statements);
      expect(full.items).toHaveLength(100);
      expect(full.items[0]).toEqual(one.items[0]!);
      expect(full.next).toBe(full.items.at(-1)!.id);
      const last = await list({ limit: 100, after: full.next }, actor);
      expect(last.items).toHaveLength(1);
      expect(last.next).toBeNull();
      expect([...full.items, ...last.items]).toEqual((await list({}, actor)).items);
    }
  } finally {
    observed.mockRestore();
  }
  expect((await list({ partyId: customer.id, kind: 'receivable' })).items).toHaveLength(101);
  expect((await list({ partyId: customer.id, kind: 'payable' })).items).toEqual([]);
  expect((await list({ partyId: supplier.id })).items).toEqual([]);
  expect(
    (await list({ partyId: supplier.id, openOnly: false })).items.map((item) => item.id),
  ).toEqual([otherId]);
});

test('listing 2,000 positions from one entry reads its reference once in a bounded number of statements', async () => {
  const s = await scenario();
  open.push(s);
  const party = await s.party('Client Sintetic SRL', '87654321');
  const reference = 'OPENING-MANY';
  const lines = Array.from({ length: 1_000 }, (_, index) => [
    { account: '4111', side: 'D' as const, amount: '1.00', newItem: `receivable-${index}` },
    { account: '401', side: 'C' as const, amount: '1.00', newItem: `payable-${index}` },
  ]).flat();
  const opening = await s.book(
    'ledger.general',
    journal((await s.evidence()).id, lines, {
      date: '2026-01-01',
      purpose: 'opening',
      reference,
      newItems: lines.map(({ newItem }) => ({ ref: newItem, partyId: party.id })),
    }),
  );
  expect(opening.effect?.openItems).toHaveLength(2_000);

  let statements = 0;
  let referenceRows = 0;
  const observed = observeStatements(s, (statement, result) => {
    statements++;
    const sql = typeof statement === 'string' ? statement : statement.sql;
    // The reference extraction must run over entry rows, even in a list without a page limit.
    if (sql.includes("'$.reference'")) referenceRows += result.rows.length;
  });
  try {
    const one = await s.list<{ position: BookedPosition }>(s.viewer, 'openItems.list', {
      limit: 1,
    });
    expect(one).toHaveLength(1);
    const baseline = statements;
    expect(baseline).toBeLessThanOrEqual(6);
    statements = 0;
    referenceRows = 0;
    const all = await s.list<{ position: BookedPosition }>(s.viewer, 'openItems.list');
    expect(all).toHaveLength(2_000);
    expect(statements).toBe(baseline);
    expect(referenceRows).toBe(1);
    expect(new Set(all.map(({ position }) => position.origin?.entryId))).toEqual(
      new Set([opening.entry!.id]),
    );
    expect(new Set(all.map(({ position }) => position.origin?.reference))).toEqual(
      new Set([reference]),
    );
    referenceRows = 0;
    const read = await s.invoke<ProposalRead>(s.owner, 'proposals.get', { id: opening.id });
    expect(Object.keys(read.effect!.positions)).toHaveLength(2_000);
    expect(referenceRows).toBe(1);
  } finally {
    observed.mockRestore();
  }
});

/** A synthetic CNP: these twelve digits and their control digit. */
function withCheckDigit(body: string) {
  const weights = [2, 7, 9, 1, 4, 6, 3, 5, 8, 2, 7, 9];
  const rest = weights.reduce((sum, weight, index) => sum + weight * Number(body[index]), 0) % 11;
  return `${body}${rest === 10 ? 1 : rest}`;
}
