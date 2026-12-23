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
