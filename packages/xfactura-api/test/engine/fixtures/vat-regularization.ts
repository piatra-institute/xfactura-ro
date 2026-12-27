import { sql } from 'drizzle-orm';
import type { DeclarationValidator } from '../../../source/engine/adapters/declaration-validator';
import type { ActionView } from '../../../source/engine/kernel/actions';
import { camt, camtEntry, iban } from './bank';
import { january, vatBooks, type Artifact } from './vat-carry';
import type { XmlInput } from './invoice';

export const february = '2026-02';

/** Books opened on 1 January 2026 by a VAT payer, with one sale (V1) and one purchase (C1) of
 * January, each 1,000.00 + 210.00 lei. `cash`: under VAT on collection, both unpaid. `opening`: the
 * VAT carried in, owed (4423), to recover (4424) or paid to the state (4482), not itemized. */
export async function regularizationBooks(
  cash: boolean,
  validator?: DeclarationValidator,
  options: {
    quarterly?: boolean;
    opening?: { account: '4423' | '4424' | '4482'; amount: number; due?: string; results?: number };
    clock?: () => number;
  } = {},
) {
  const books = await vatBooks(2026, cash, validator, undefined, options.clock);
  if (options.quarterly) await books.fact('vat.period', 'quarterly', '2026-01-01');
  const { s } = books;
  const authority = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
    kind: 'ro_public_institution',
    country: 'RO',
    name: 'ANAF',
  });
  const { opening } = options;
  const owed = opening?.account === '4423' ? opening.amount : -(opening?.amount ?? 0);
  await books.opening(
    [
      { account: '5121', side: 'D', amount: '50000.00' },
      ...(opening
        ? [
            {
              account: opening.account,
              side: owed > 0 ? ('C' as const) : ('D' as const),
              amount: `${opening.amount}.00`,
              newItem: 'vat',
            },
          ]
        : []),
      // Expenses and revenue of the year so far, equal.
      ...(opening?.results
        ? [
            { account: '628', side: 'D' as const, amount: `${opening.results}.00` },
            { account: '704', side: 'C' as const, amount: `${opening.results}.00` },
          ]
        : []),
      { account: '1012', side: 'C', amount: `${50000 - owed}.00` },
    ],
    opening
      ? { newItems: [{ ref: 'vat', partyId: authority.id, dueDate: opening.due ?? '2026-01-26' }] }
      : undefined,
  );
  const document = (
    direction: 'sale' | 'purchase',
    number: string,
    date: string,
    extra: XmlInput = {},
  ) =>
    books.doc({
      direction,
      number,
      date,
      note: cash ? 'TVA la încasare' : undefined,
      net: '1000.00',
      tax: '210.00',
      gross: '1210.00',
      ...extra,
    });
  const account = { sale: '704', purchase: '628' };
  const invoice = async (
    direction: 'sale' | 'purchase',
    number: string,
    date: string,
    extra: XmlInput = {},
    input: Record<string, unknown> = {},
  ) => {
    const { id } = await document(direction, number, date, extra);
    const posted = await books.post('invoices.recognize', {
      documentId: id,
      account: account[direction],
      ...input,
    });
    return { documentId: id, ...posted };
  };
  const v1 = await invoice('sale', 'V1', '2026-01-10');
  const c1 = await invoice('purchase', 'C1', '2026-01-12');

  const prepare = (
    kind: 'D300' | 'D394' | 'D390' | 'D406',
    period: string,
    extra: Record<string, unknown> = {},
  ) =>
    s.invoke<Artifact & { id: string }>(s.owner, 'declarations.prepare', {
      kind,
      period,
      options: {
        ...(kind === 'D300'
          ? {
              declarant: { lastName: 'Popescu', firstName: 'Ana', role: 'Administrator' },
              caen: '6201',
              bank: 'Banca Exemplu',
              account: iban,
              refundRequested: false,
            }
          : kind === 'D390'
            ? { declarant: { lastName: 'Popescu', firstName: 'Ana', role: 'Administrator' } }
            : {}),
        ...extra,
      },
    });
  type Problem = { code: string; message: string; details?: { entries: string[]; items: unknown } };
  /** Why a return is not prepared. */
  const problems = async (period: string, extra: Record<string, unknown> = {}) => {
    const refused = await s.refused(prepare('D300', period, extra));
    return (refused?.details as { problems: Problem[] } | undefined)?.problems ?? [];
  };
  /** The D300 of a period with the regularizations it asks about confirmed. */
  const confirmed = async (period: string, extra: Record<string, unknown> = {}) => {
    const found = (await problems(period, extra)).find(
      (problem) => problem.code === 'VAT_REGULARIZATIONS',
    );
    return prepare('D300', period, {
      ...extra,
      ...(found ? { confirmedRegularizations: found.details!.entries } : {}),
    });
  };
  const authorize = async (artifactId: string) => {
    const request = await s.invoke<ActionView>(s.owner, 'declarations.authorize.request', {
      artifactId,
    });
    await s.invoke(s.reviewer, 'actions.approve', {
      id: request.id,
      previewHash: request.previewHash,
    });
    await s.invoke(s.reviewer, 'actions.execute', { id: request.id });
    return request;
  };
  /** The steps after the authorization, as the exports and ANAF's receipts would write them. */
  const step = async (artifactId: string, ...states: string[]) => {
    for (const state of states)
      await s.db.write((tx) =>
        tx.run(sql`insert into acc_artifact_events
          (company_id, artifact_id, seq, state, actor, detail, evidence_id, created_by)
          select company_id, artifact_id, max(seq) + 1, ${state}, 'INTERNT-1', null,
            (select evidence_id from acc_artifacts a where a.id = artifact_id), created_by
          from acc_artifact_events where artifact_id = ${artifactId}`),
      );
  };
  const filing = ['exported_for_signing', 'signed_imported', 'submitted'];
  /** A period's D300 prepared, authorized, submitted and accepted. */
  const accepted = async (period = january, extra: Record<string, unknown> = {}) => {
    const artifact = await confirmed(period, extra);
    await authorize(artifact.id);
    await step(artifact.id, ...filing, 'accepted');
    return artifact;
  };
  /** Records a D300 as filed outside xFactura. */
  const filedOutside = async (period: string, figures: Record<string, unknown>) => {
    const asked = await s.invoke<{ id: string }>(s.owner, 'questions.ask', {
      kind: 'obligation.filed',
      subject: { kind: 'obligation', id: `D300/${period}` },
      params: { kind: 'D300', period },
    });
    const answer = {
      registrationNumber: 'INTERNT-400000001-2026',
      submittedOn: '2026-02-24',
      evidenceId: (await s.evidence(`recipisa-d300-${period}.pdf`)).id,
      ...figures,
    };
    await s.invoke(s.reviewer, 'questions.answer', { questionId: asked.id, value: answer });
    return asked.id;
  };
  /** What a person says of an operation: whether the D300 filed outside for the period held it. */
  const content = async (documentId: string, period: string, held: boolean) => {
    const asked = await s.invoke<{ id: string }>(s.owner, 'questions.ask', {
      kind: 'vat.filedContent',
      subject: { kind: 'operation', id: `document:${documentId}` },
      params: { period },
    });
    await s.invoke(s.reviewer, 'questions.answer', { questionId: asked.id, value: { held } });
    return asked.id;
  };
  /** January's bank statement: V1 collected, C1 paid, a bank fee. */
  const statement = async () => {
    const { id } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: 'extras-ianuarie.xml',
      mediaType: 'application/xml',
      base64: Buffer.from(
        camt({
          opening: '50000.00',
          closing: '49900.00',
          from: '2026-01-01',
          to: '2026-01-31',
          entries: [
            camtEntry({
              amount: '1210.00',
              bankRef: 'IN',
              date: '2026-01-26',
              direction: 'CRDT',
              text: 'V1',
            }),
            camtEntry({ amount: '1210.00', bankRef: 'OUT', date: '2026-01-27', text: 'C1' }),
            camtEntry({ amount: '100.00', bankRef: 'FEE', date: '2026-01-28', text: 'comision' }),
          ].join(''),
        }),
      ).toString('base64'),
    });
    await s.invoke(s.owner, 'bank.import', { evidenceId: id, financialYearId: s.year.id });
    const movements = await s.list<{ id: string; bookingDate: string }>(s.owner, 'bank.movements');
    const at = (date: string) => movements.find((item) => item.bookingDate === date)!.id;
    const settle = async (date: string, number: string) =>
      books.post('bank.settle', {
        movementId: at(date),
        allocations: [{ openItem: (await books.lookup(number)).id, amount: '1210.00' }],
      });
    const collected = await settle('2026-01-26', 'V1');
    const paid = await settle('2026-01-27', 'C1');
    await books.post('bank.settle', {
      movementId: at('2026-01-28'),
      lines: [{ account: '627', amount: '100.00' }],
    });
    return { collected, paid };
  };
  const settleVat = (period: string, date: string, evidenceId: string) =>
    books.post('vat.settle', { period, date, authorityId: authority.id, evidenceId });
  return {
    ...books,
    authority,
    document,
    invoice,
    v1,
    c1,
    prepare,
    problems,
    confirmed,
    authorize,
    step,
    filing,
    accepted,
    filedOutside,
    content,
    statement,
    settleVat,
  };
}
export type RegularizationBooks = Awaited<ReturnType<typeof regularizationBooks>>;

/** What a prepared return's first step recorded. */
export const summaryOf = (artifact: Artifact) =>
  JSON.parse(artifact.steps[0]!.detail!) as {
    rows: Record<string, number | undefined>;
    balances: { R41_2: number; R42_2: number };
    notices?: { code: string; message: string }[];
    regularizations?: Record<string, unknown>[];
  };

/** Books of 2025 with a sale (V1: 2,000.00 + 380.00 lei) and a purchase (C1: 1,000.00 + 190.00
 * lei) at 19%, and what January 2026 declares of them: a tenth taken back by credit notes or, under
 * VAT on collection (`cash`), both invoices settled. */
export async function formerRateBooks(cash: boolean, validator?: DeclarationValidator) {
  const books = await vatBooks(2025, cash, validator);
  const { s } = books;
  await books.opening([
    { account: '5121', side: 'D', amount: '50000.00' },
    { account: '1012', side: 'C', amount: '50000.00' },
  ]);
  await s.invoke(s.owner, 'years.create', {
    kind: 'financial',
    label: '2026',
    from: '2026-01-01',
    to: '2026-12-31',
  });
  if (cash)
    await s.invoke(s.owner, 'treasury.createAccount', {
      kind: 'cash',
      name: 'Casierie',
      currency: 'RON',
      ledgerAccount: '5311',
      openedOn: '2025-01-01',
    });
  for (const [direction, original, net, tax, gross, account] of [
    ['sale', 'V1', '2000.00', '380.00', '2380.00', '704'],
    ['purchase', 'C1', '1000.00', '190.00', '1190.00', '628'],
  ] as const) {
    const common = { direction, rate: '19', note: cash ? 'TVA la încasare' : undefined };
    const invoice = await books.doc({
      ...common,
      number: original,
      date: '2025-07-10',
      net,
      tax,
      gross,
    });
    await books.post('invoices.recognize', { documentId: invoice.id, account });
    if (cash) {
      await books.cashEntry(
        direction === 'sale' ? 'receipt' : 'payment',
        original,
        gross,
        '2026-01-15',
      );
      continue;
    }
    const tenth = (amount: string) => (Number(amount) / 10).toFixed(2);
    const note = await books.doc({
      ...common,
      number: `NC-${original}`,
      date: '2026-01-15',
      credit: true,
      originalNumber: original,
      originalDate: '2025-07-10',
      net: tenth(net),
      tax: tenth(tax),
      gross: tenth(gross),
    });
    await books.post('invoices.credit', {
      documentId: note.id,
      originalDocumentId: invoice.id,
      account,
    });
  }
  return books;
}
