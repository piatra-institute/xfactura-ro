// A company registered for VAT within a month files both returns for it: the special one (D301,
// Codul fiscal art. 324) for the services bought before the registration day, the D300 for the rest.
// Each return locks and opens the month for what it declares.
import { sql } from 'drizzle-orm';
import { afterAll, describe, expect, test } from 'bun:test';
import type { DeclarationValidator } from '../../source/engine/adapters/declaration-validator';
import { ensureInvariants } from '../../source/engine/db/invariants';
import type { ActionView } from '../../source/engine/kernel/actions';
import { wireError } from '../../source/engine/kernel/errors';
import type { ProposalView } from '../../source/engine/kernel/views';
import { iban } from './fixtures/bank';
import type { Artifact } from './fixtures/vat-carry';
import {
  regularizationBooks,
  summaryOf,
  type RegularizationBooks,
} from './fixtures/vat-regularization';

const open: { s: { dispose(): Promise<void> } }[] = [];
afterAll(async () => {
  await Promise.all(open.map(({ s }) => s.dispose()));
});
const accepts = {
  id: 'validator de test',
  validate: async () => ({ ok: true, messages: [] }),
  pdf: async () => ({ ok: false, messages: [] }),
} as unknown as DeclarationValidator;

/** Books of a company registered under art. 316 on 16 January 2026, or never. */
const start = async ({ registered = true, quarterly = false } = {}) => {
  const books = await regularizationBooks(false, accepts, {
    clock: () => Date.UTC(2026, 11, 20),
    quarterly,
  });
  open.push(books);
  await books.fact('tax.facilities', 'none', '2026-01-01');
  await books.fact('vat.status', 'non_vat', '2026-01-01');
  await books.fact('vat.eu', 'special', '2026-01-01');
  if (registered) await books.fact('vat.status', 'normal_vat', '2026-01-16');
  return books;
};
const foreign = {
  country: 'DE',
  counterparty: 'DE123456789',
  category: 'AE',
  rate: '0',
  net: '100.00',
  tax: '0.00',
  gross: '100.00',
};
/** A service bought from Germany: before the registration (100.00 + 21.00 lei of the D301), or
 * since it. */
const service = async (books: RegularizationBooks, number: string, date: string) => {
  const { id } = await books.document('purchase', number, date, foreign);
  return {
    documentId: id,
    account: '628',
    supply: 'services_general_rule',
    ...(date < '2026-01-16'
      ? { deduction: 'none', authorityId: books.authority.id }
      : { deduction: 'full' }),
  };
};
const special = async (books: RegularizationBooks, number: string, date = '2026-01-10') =>
  books.post('invoices.crossBorder', await service(books, number, date));
/** One of the D301 on any day, whatever the registration recorded since. */
const booked = async (books: RegularizationBooks, number: string, date: string) => {
  const { id } = await books.document('purchase', number, date, foreign);
  const posted = await books.post('invoices.crossBorder', {
    documentId: id,
    account: '628',
    supply: 'services_general_rule',
    deduction: 'none',
    authorityId: books.authority.id,
  });
  return { documentId: id, entry: posted.entry };
};
const sale = (books: RegularizationBooks, number: string, date = '2026-01-20') =>
  books.invoice('sale', number, date);
const d301 = ({ s }: RegularizationBooks, period = '2026-01', extra = {}) =>
  s.invoke<Artifact & { id: string }>(s.owner, 'declarations.prepare', {
    kind: 'D301',
    period,
    options: {
      declarant: { lastName: 'Popescu', firstName: 'Ana', role: 'Administrator' },
      bank: 'Banca Exemplu',
      account: iban,
    },
    ...extra,
  });
const payable = (artifact: Artifact) =>
  (summaryOf(artifact) as unknown as { payable: string }).payable;
const reopening = ({ s }: RegularizationBooks, artifactId: string) =>
  s.invoke<ActionView>(s.owner, 'declarations.reopen.request', {
    artifactId,
    reason: 'Corectare după autorizare',
  });
const reopened = async (books: RegularizationBooks, artifactId: string) => {
  const { s } = books;
  const view = await reopening(books, artifactId);
  await s.invoke(s.reviewer, 'actions.approve', { id: view.id, previewHash: view.previewHash });
  await s.invoke(s.reviewer, 'actions.execute', { id: view.id });
};
const issues = async ({ s }: RegularizationBooks, treatment: string, input: object) =>
  (await s.invoke<Pick<ProposalView, 'issues'>>(s.owner, 'proposals.preview', { treatment, input }))
    .issues;
/** What stops an entry of each return: a service of 12 January, and a sale of 21 January. */
const stopped = async (books: RegularizationBooks, name: string) => {
  const bought = await service(books, `DE-${name}`, '2026-01-12');
  const sold = await books.document('sale', `S-${name}`, '2026-01-21');
  const found = {
    D301: await issues(books, 'invoices.crossBorder', bought),
    D300: await issues(books, 'invoices.recognize', { documentId: sold.id, account: '704' }),
  };
  return Object.fromEntries(
    Object.entries(found).map(([kind, list]) => [
      kind,
      list.filter(({ severity }) => severity === 'block').map(({ code }) => code),
    ]),
  );
};
const locked = ['TAX_PERIOD_LOCKED'];
const events = ({ s }: RegularizationBooks) =>
  s.db.write((tx) =>
    tx.all<{ seq: number; of: string; kind: string }>(sql`
      select t.seq, a.kind as "of", t.kind from acc_tax_period_events t
      join acc_artifacts a on a.id = t.reference where t.period = '2026-01' order by t.seq`),
  );

describe('a D301 and a D300 of one month', () => {
  for (const first of ['D301', 'D300'] as const)
    test(`are both authorized, the ${first} first, each opened and replaced by itself`, async () => {
      const books = await start();
      await special(books, 'DE-1');
      await sale(books, 'S-1');
      const both = { D301: await d301(books), D300: await books.confirmed('2026-01') };
      expect(payable(both.D301)).toBe('21.00');
      expect(summaryOf(both.D300).rows).toMatchObject({ R9_2: 210 });
      expect(summaryOf(both.D300).rows.R7_2 ?? 0).toBe(0);
      const second = first === 'D301' ? 'D300' : 'D301';
      await books.authorize(both[first].id);
      expect(await stopped(books, 'one')).toEqual({ [first]: locked, [second]: [] } as never);
      await books.authorize(both[second].id);
      expect(await stopped(books, 'both')).toEqual({ D301: locked, D300: locked });

      await reopened(books, both[first].id);
      expect(await stopped(books, 'opened')).toEqual({ [first]: [], [second]: locked } as never);
      // Opened once, there is nothing more to open; the other one's lock is not this one's.
      const again = await reopening(books, both[first].id);
      expect(JSON.stringify(again.preview)).toContain('NOT_LOCKED');
      const replacement =
        first === 'D301'
          ? await d301(books, '2026-01', { supersedesId: both.D301.id })
          : await books.s.invoke<Artifact & { id: string }>(books.s.owner, 'declarations.prepare', {
              kind: 'D300',
              period: '2026-01',
              supersedesId: both.D300.id,
              options: {
                declarant: { lastName: 'Popescu', firstName: 'Ana', role: 'Administrator' },
                caen: '6201',
                bank: 'Banca Exemplu',
                account: iban,
                refundRequested: false,
              },
            });
      await books.authorize(replacement.id);
      expect(await stopped(books, 'replaced')).toEqual({ D301: locked, D300: locked });
      expect((await events(books)).map(({ seq, of, kind }) => [Number(seq), of, kind])).toEqual([
        [1, first, 'lock'],
        [2, second, 'lock'],
        [3, first, 'unlock'],
        [4, first, 'lock'],
      ]);
    });

  test('a service bought before the registration is posted once ANAF holds the D300', async () => {
    const books = await start();
    await special(books, 'DE-1');
    await sale(books, 'S-1');
    await books.accepted('2026-01');
    await books.settleVat('2026-01', '2026-01-31', books.evidenceId);
    // It stays with January's D301, and no D300 regularizes it.
    await special(books, 'DE-2', '2026-01-12');
    expect(payable(await d301(books))).toBe('42.00');
    const february = await books.confirmed('2026-02');
    expect(summaryOf(february).regularizations ?? []).toEqual([]);
    expect(summaryOf(february).rows.R8_2 ?? 0).toBe(0);
    // One bought since the registration is the D300's: February's, once January's is filed.
    await books.post('invoices.crossBorder', await service(books, 'DE-3', '2026-01-18'));
    expect(payable(await d301(books))).toBe('42.00');
    expect(summaryOf(await books.confirmed('2026-02')).rows.R8_2).toBe(21);
  });

  test('a storno follows its acquisition, even dated after the registration', async () => {
    const books = await start();
    const entryId = (await special(books, 'DE-1')).entry!.id;
    await special(books, 'DE-2', '2026-01-11');
    await sale(books, 'S-1');
    const storno = (date: string) => ({
      entryId,
      date,
      method: 'red',
      reason: 'Factură anulată',
      evidenceId: books.evidenceId,
    });
    const asked = async (date: string) =>
      (await issues(books, 'ledger.reverse', storno(date))).filter(
        ({ code }) => code === 'SPECIAL_RETURN_RECTIFICATION',
      );
    expect(await asked('2026-01-20')).toEqual([]);
    expect(await asked('2026-02-10')).toMatchObject([
      { severity: 'ack', details: { month: '2026-01' } },
    ]);
    const filed = await d301(books);
    await books.authorize(filed.id);
    expect(
      (await issues(books, 'ledger.reverse', storno('2026-01-20'))).map(({ code }) => code),
    ).toContain('TAX_PERIOD_LOCKED');
    await reopened(books, filed.id);
    await books.post('ledger.reverse', storno('2026-01-20'));
    expect(payable(await d301(books, '2026-01', { supersedesId: filed.id }))).toBe('21.00');
    expect(summaryOf(await books.confirmed('2026-01')).rows.R7_1 ?? 0).toBe(0);
  });

  const reversal = (books: RegularizationBooks, entryId: string, date: string) =>
    books.post('ledger.reverse', {
      entryId,
      date,
      method: 'red',
      reason: 'Factură înregistrată din greșeală',
      evidenceId: books.evidenceId,
    });
  const xmlOf = async ({ s }: RegularizationBooks, artifact: Artifact) => {
    const { base64 } = await s.invoke<{ base64: string }>(s.owner, 'evidence.get', {
      id: artifact.evidenceId,
    });
    return Buffer.from(base64, 'base64').toString('utf8');
  };
  const rectifying = async (books: RegularizationBooks, artifact: Artifact) =>
    /d_rec="(\d)"/.exec(await xmlOf(books, artifact))![1];
  /** ANAF's part of a filing, after the authorization. */
  const answered = async (books: RegularizationBooks, ...last: string[]) => {
    const artifact = await d301(books);
    await books.authorize(artifact.id);
    await books.step(artifact.id, ...books.filing, ...last);
    return artifact;
  };

  test('the one after a filed return is rectifying, the one after a return never held is not', async () => {
    const outcomes: Record<string, string | undefined> = {};
    for (const outcome of ['accepted', 'rejected', 'submitted', 'authorized', 'outside'] as const) {
      const books = await start();
      await special(books, 'DE-1');
      let supersedesId: string | undefined;
      if (outcome === 'outside') {
        const { s } = books;
        const { id } = await s.invoke<{ id: string }>(s.owner, 'questions.ask', {
          kind: 'obligation.filed',
          subject: { kind: 'obligation', id: 'D301/2026-01' },
          params: { kind: 'D301', period: '2026-01' },
        });
        const evidenceId = (await s.evidence('recipisa-d301.pdf')).id;
        await s.invoke(s.reviewer, 'questions.answer', {
          questionId: id,
          value: { registrationNumber: 'INTERNT-1', submittedOn: '2026-02-24', evidenceId },
        });
      } else if (outcome === 'authorized') {
        const first = await d301(books);
        await books.authorize(first.id);
        supersedesId = first.id;
      } else {
        const first = await answered(books, ...(outcome === 'submitted' ? [] : [outcome]));
        if (outcome !== 'submitted') supersedesId = first.id;
      }
      const next = await d301(books, '2026-01', supersedesId ? { supersedesId } : {});
      outcomes[outcome] = await rectifying(books, next);
      // A second correction still rectifies what ANAF holds.
      if (outcome === 'accepted')
        expect(
          await rectifying(books, await d301(books, '2026-01', { supersedesId: next.id })),
        ).toBe('1');
    }
    expect(outcomes).toEqual({
      accepted: '1',
      rejected: '0',
      submitted: '1',
      authorized: '0',
      outside: '1',
    });
  });

  test('one prepared as the first is not authorized once another was filed', async () => {
    const books = await start();
    await special(books, 'DE-1');
    const beside = await d301(books);
    const filed = await answered(books, 'accepted');
    await reopened(books, filed.id);
    const { s } = books;
    const request = await s.invoke<ActionView>(s.owner, 'declarations.authorize.request', {
      artifactId: beside.id,
    });
    expect(
      (request.preview as { findings: { code: string }[] }).findings.map(({ code }) => code),
    ).toEqual(['D301_RECTIFICATION']);
  });

  test('a storno of a later month lowers the return of the acquisition, and no other', async () => {
    for (const registered of [true, false]) {
      const books = await start({ registered });
      const entryId = (await special(books, 'DE-1')).entry!.id;
      const other = (await special(books, 'DE-2', '2026-01-11')).entry!.id;
      const filed = await answered(books, 'accepted');
      const blocked = await issues(books, 'ledger.reverse', {
        entryId,
        date: '2026-02-10',
        method: 'red',
        reason: 'Factură înregistrată din greșeală',
        evidenceId: books.evidenceId,
      });
      expect(blocked.map(({ code }) => code)).toContain('TAX_PERIOD_LOCKED');
      await reopened(books, filed.id);
      await reversal(books, entryId, '2026-02-10');
      const next = await d301(books, '2026-01', { supersedesId: filed.id });
      expect([payable(next), await rectifying(books, next)]).toEqual(['21.00', '1']);
      expect(await xmlOf(books, next)).not.toContain('nr_doc="DE-1"');
      const february = await books.s.refused(d301(books, '2026-02'));
      expect(JSON.stringify(february?.details)).toContain('D301_EMPTY');
      if (registered)
        expect(summaryOf(await books.prepare('D300', '2026-02')).rows.R7_1 ?? 0).toBe(0);
      // Nothing is left of the month: the return says so, as a rectifying one only.
      await books.authorize(next.id);
      await books.step(next.id, ...books.filing, 'accepted');
      await reopened(books, next.id);
      await reversal(books, other, '2026-03-10');
      const nothing = await d301(books, '2026-01', { supersedesId: next.id });
      expect([payable(nothing), await rectifying(books, nothing)]).toEqual(['0.00', '1']);
      expect(await xmlOf(books, nothing)).not.toContain('<sectiune');
    }
  });

  const noticesOf = (artifact: Artifact) =>
    (summaryOf(artifact).notices ?? []).map(({ code, message }) => `${code} ${message}`);
  const problemsOf = async (refusal: ReturnType<RegularizationBooks['s']['refused']>) =>
    ((await refusal)?.details as { problems: { code: string; message: string }[] }).problems;

  test('a storno once the registration ended is told of when a D300 held the service', async () => {
    const books = await start();
    const { entry } = await books.post(
      'invoices.crossBorder',
      await service(books, 'DE-9', '2026-01-20'),
    );
    await books.fact('vat.status', 'non_vat', '2026-02-01');
    await reversal(books, entry!.id, '2026-02-10');
    // February's own service is declared all the same.
    await booked(books, 'DE-10', '2026-02-12');
    const february = await d301(books, '2026-02');
    expect(payable(february)).toBe('21.00');
    expect(noticesOf(february)).toEqual([
      'D301_REVERSAL Factura DE-9 ținea de decontul de TVA (D300), nu de cel special, și este stornată la 10.02.2026, când firma nu mai este înregistrată în scopuri de TVA. Decontul special nu o cuprinde: întrebați organul fiscal cum se corectează decontul de TVA pentru ianuarie 2026.',
    ]);
  });

  test('a storno of a later month leaves that month’s own services declared', async () => {
    const books = await start({ registered: false });
    const entryId = (await special(books, 'DE-1')).entry!.id;
    await special(books, 'DE-2', '2026-01-11');
    const filed = await answered(books, 'accepted');
    await reopened(books, filed.id);
    await reversal(books, entryId, '2026-02-10');
    await booked(books, 'DE-3', '2026-02-12');
    expect(payable(await d301(books, '2026-02'))).toBe('21.00');
    expect(payable(await d301(books, '2026-01', { supersedesId: filed.id }))).toBe('21.00');
  });

  const codesOf = async (refusal: ReturnType<RegularizationBooks['s']['refused']>) =>
    (await problemsOf(refusal)).map(({ code }) => code);
  /** Both returns of January stop on the service, in these words. */
  const stopsBoth = async (books: RegularizationBooks, message: string, supersedes = {}) => {
    const [special] = await problemsOf(books.s.refused(d301(books, '2026-01', supersedes)));
    expect(special).toMatchObject({ code: 'SERVICE_OTHER_RETURN', message });
    expect(await books.problems('2026-01')).toContainEqual(
      expect.objectContaining({ code: 'SERVICE_OTHER_RETURN', message }),
    );
  };
  const payers = (documentId: string) => ({
    documentId,
    account: '628',
    supply: 'services_general_rule',
    deduction: 'full',
  });
  const specials = (books: RegularizationBooks, documentId: string) => ({
    ...payers(documentId),
    deduction: 'none',
    authorityId: books.authority.id,
  });

  for (const state of ['neither', 'authorized', 'filed'] as const)
    test(`a service booked as a payer’s before the registration: the D300 ${state}`, async () => {
      const books = await start();
      const { id } = await books.document('purchase', 'DE-7', '2026-01-17', foreign);
      const { entry } = await books.post('invoices.crossBorder', payers(id));
      const held = state === 'neither' ? undefined : await books.confirmed('2026-01');
      if (held) await books.authorize(held.id);
      if (state === 'filed') await books.step(held!.id, ...books.filing, 'accepted');
      // The registration corrected to the 20th.
      await books.fact('vat.status', 'non_vat', '2026-01-16');
      await books.fact('vat.status', 'normal_vat', '2026-01-20');
      await stopsBoth(
        books,
        `Serviciul din factura DE-7, cu TVA exigibilă la 17.01.2026, este înregistrat pentru decontul de TVA (D300), deși la acea dată firma nu era înregistrată în scopuri de TVA. El ține de decontul special (D301), fără deducere, și nu este cuprins acolo. ${
          state === 'filed'
            ? 'Decontul de TVA în care este cuprins este depus: stornați înregistrarea într-o zi în care firma este înregistrată în scopuri de TVA (începând cu 20.01.2026), ca stornarea să intre în primul decont nedepus, apoi înregistrați factura din nou.'
            : 'Stornați înregistrarea la data ei (17.01.2026), apoi înregistrați factura din nou.'
        } Dacă o oprește un decont autorizat, redeschideți întâi perioada lui. Dacă ați plătit furnizorul, stornați întâi plata.`,
      );
      if (state === 'authorized') await reopened(books, held!.id);
      if (state === 'filed') await books.settleVat('2026-01', '2026-01-31', books.evidenceId);
      await reversal(books, entry!.id, state === 'filed' ? '2026-01-20' : '2026-01-17');
      // Until it is booked again, the D301 says so, with other services or without any.
      expect((await problemsOf(books.s.refused(d301(books))))[0]!.message).toContain('DE-7');
      await booked(books, 'DE-6', '2026-01-12');
      expect(noticesOf(await d301(books)).join()).toContain('SERVICE_REVERSED');
      await books.post('invoices.crossBorder', specials(books, id));
      const right = await d301(books);
      expect([payable(right), noticesOf(right)]).toEqual(['42.00', []]);
      await books.authorize(right.id);
      if (state !== 'filed') {
        const again = await books.confirmed('2026-01');
        expect(noticesOf(again).join()).not.toContain('DE-7');
        await books.authorize(again.id);
      } else
        expect(summaryOf(await books.confirmed('2026-02')).rows).toMatchObject({
          R8_1: -100,
          R8_2: -21,
        });
    });

  for (const state of ['neither', 'authorized', 'filed', 'D300 filed', 'both filed'] as const)
    test(`a registration recorded afterwards from an earlier day: ${state}`, async () => {
      const books = await start();
      const { documentId, entry } = await booked(books, 'DE-8', '2026-01-10');
      const first = ['neither', 'D300 filed'].includes(state) ? undefined : await d301(books);
      if (first) await books.authorize(first.id);
      if (first && state !== 'authorized') await books.step(first.id, ...books.filing, 'accepted');
      const vat = state.endsWith('d') && /D300|both/.test(state);
      if (vat) {
        await books.accepted('2026-01');
        await books.settleVat('2026-01', '2026-01-31', books.evidenceId);
      }
      await books.fact('vat.status', 'normal_vat', '2026-01-08');
      const message =
        'Serviciul din factura DE-8, cu TVA exigibilă la 10.01.2026, este înregistrat pentru decontul special (D301), deși la acea dată firma era înregistrată în scopuri de TVA. El ține de decontul de TVA (D300), cu taxare inversă, și nu este cuprins acolo. Stornați înregistrarea la data ei (10.01.2026), apoi înregistrați factura din nou. Dacă o oprește un decont autorizat, redeschideți întâi perioada lui. Dacă ați plătit furnizorul sau TVA din decontul special, stornați întâi plata.';
      const supersedes = first ? { supersedesId: first.id } : {};
      await stopsBoth(books, message, supersedes);
      // The D300 that takes it: January's, or February's once January's is filed.
      const period = vat ? '2026-02' : '2026-01';
      expect((await books.problems(period)).map(({ code }) => code)).toContain(
        'SERVICE_OTHER_RETURN',
      );
      if (first) await reopened(books, first.id);
      await reversal(books, entry!.id, '2026-01-10');
      expect(noticesOf(await books.confirmed(period)).join()).toContain('SERVICE_REVERSED');
      await books.post('invoices.crossBorder', payers(documentId));
      const d300 = await books.confirmed(period);
      expect(noticesOf(d300).join()).not.toContain('DE-8');
      const { rows } = summaryOf(d300);
      expect(vat ? rows.R8_2 : rows.R7_2).toBe(21);
      await books.authorize(d300.id);
      if (first && state !== 'authorized') {
        const nothing = await d301(books, '2026-01', supersedes);
        expect([payable(nothing), await rectifying(books, nothing)]).toEqual(['0.00', '1']);
        await books.authorize(nothing.id);
      } else expect(await codesOf(books.s.refused(d301(books)))).toEqual(['D301_EMPTY']);
    });

  test('a filed D300 and no registration since: the storno is dated after its period', async () => {
    const books = await start();
    const { id } = await books.document('purchase', 'DE-7', '2026-01-20', foreign);
    const { entry } = await books.post('invoices.crossBorder', payers(id));
    await books.accepted('2026-01');
    await books.settleVat('2026-01', '2026-01-31', books.evidenceId);
    await books.fact('vat.status', 'non_vat', '2026-01-19');
    const [problem] = await problemsOf(books.s.refused(d301(books)));
    expect(problem!.message).toEndWith(
      'Decontul de TVA în care este cuprins este depus, iar firma nu mai este înregistrată în scopuri de TVA după acea dată: stornați înregistrarea după 31.01.2026, apoi înregistrați factura din nou. Dacă o oprește un decont autorizat, redeschideți întâi perioada lui. Dacă ați plătit furnizorul, stornați întâi plata. Niciun decont de TVA nu mai preia stornarea: întrebați organul fiscal cum se corectează decontul depus.',
    );
    const [said] = await issues(books, 'ledger.reverse', {
      entryId: entry!.id,
      date: '2026-02-01',
      method: 'red',
      reason: 'Factură înregistrată din greșeală',
      evidenceId: books.evidenceId,
    });
    expect(said!.message).toStartWith(
      'Decontul de TVA pentru 2026-01 este depus, iar la data stornării (01.02.2026) firma nu era înregistrată în scopuri de TVA: niciun decont nu preia corectarea (TVA colectată -21.00 lei, TVA dedusă -21.00 lei). Întrebați organul fiscal cum se corectează decontul depus.',
    );
    await reversal(books, entry!.id, '2026-02-01');
    await books.post('invoices.crossBorder', specials(books, id));
    const right = await d301(books);
    expect([payable(right), noticesOf(right)]).toEqual(['21.00', []]);
    await books.authorize(right.id);
  });

  for (const deduction of ['full', 'none'] as const)
    for (const filed of [true, false])
      test(`a service no D300 declared is reversed on its own date: ${deduction}, January ${filed ? 'filed' : 'open'}`, async () => {
        const books = await start();
        if (filed) {
          await books.accepted('2026-01');
          await books.settleVat('2026-01', '2026-01-31', books.evidenceId);
        }
        const day = filed ? '2026-01-19' : '2026-01-17';
        const own = filed ? '19.01.2026' : '17.01.2026';
        const { id } = await books.document('purchase', 'DE-7', day, foreign);
        const { entry } = await books.post('invoices.crossBorder', { ...payers(id), deduction });
        await books.fact('vat.status', 'non_vat', '2026-01-16');
        await books.fact('vat.status', 'normal_vat', '2026-01-25');
        const [problem] = await problemsOf(books.s.refused(d301(books)));
        expect(problem!.message).toContain(`Stornați înregistrarea la data ei (${own})`);
        const said = (date: string) =>
          issues(books, 'ledger.reverse', {
            entryId: entry!.id,
            date,
            method: 'red',
            reason: 'Factură înregistrată din greșeală',
            evidenceId: books.evidenceId,
          });
        expect(await said('2026-02-20')).toContainEqual(
          expect.objectContaining({
            code: 'SERVICE_NOT_DECLARED',
            severity: 'block',
            message: `Serviciul stornat nu este cuprins în niciun decont de TVA depus, iar la data lui firma nu era înregistrată în scopuri de TVA: datată la 20.02.2026, stornarea ar scădea din decontul de TVA o sumă pe care niciun decont nu a cuprins-o. Datați-o la ${own}, data înregistrării. Dacă luna aceea sau una de după ea este închisă, redeschideți-o întâi.`,
          }),
        );
        const right = await said(day);
        expect(right.map(({ code }) => code)).toEqual(filed ? ['VAT_REGULARIZED'] : []);
        if (filed)
          expect(right[0]!.message).toStartWith(
            'Decontul de TVA pentru 2026-01 este depus fără operațiunea stornată: datată la 19.01.2026, când firma nu era înregistrată în scopuri de TVA, stornarea nu schimbă niciun decont de TVA. În D394',
          );
        await reversal(books, entry!.id, day);
        await books.post('invoices.crossBorder', specials(books, id));
        expect(payable(await d301(books))).toBe('21.00');
        const { rows } = summaryOf(await books.confirmed(filed ? '2026-02' : '2026-01'));
        expect([rows.R7_2 ?? 0, rows.R8_2 ?? 0, rows.R23_2 ?? 0]).toEqual([0, 0, 0]);
      });

  test('a service no D300 declared, its month closed: reopened, it is reversed on its own date', async () => {
    const books = await start();
    const { s } = books;
    const { id } = await books.document('purchase', 'DE-7', '2026-01-17', foreign);
    const { entry } = await books.post('invoices.crossBorder', payers(id));
    await s.confirm('2026-01', 'STATEMENT_MISSING', 'Contul nu a avut mișcări în această lună.');
    await books.settleVat('2026-01', '2026-01-31', books.evidenceId);
    const closed = await s.closeApproved('2026-01');
    expect(closed.status).toBe('executed');
    await books.fact('vat.status', 'non_vat', '2026-01-16');
    await books.fact('vat.status', 'normal_vat', '2026-01-25');
    const blocks = async (date: string) =>
      (
        await issues(books, 'ledger.reverse', {
          entryId: entry!.id,
          date,
          method: 'red',
          reason: 'Factură înregistrată din greșeală',
          evidenceId: books.evidenceId,
        })
      )
        .filter(({ severity }) => severity === 'block')
        .map(({ code }) => code);
    expect(await blocks('2026-02-20')).toEqual(['SERVICE_NOT_DECLARED']);
    expect(await blocks('2026-01-17')).toEqual(['PERIOD_CLOSED']);
    const request = await s.invoke<ActionView>(s.owner, 'periods.reopen.request', {
      month: '2026-01',
      reason: 'Stornarea unui serviciu înregistrat greșit',
    });
    await s.invoke(s.reviewer, 'actions.approve', {
      id: request.id,
      previewHash: request.previewHash,
    });
    await s.invoke(s.reviewer, 'actions.execute', { id: request.id });
    expect(await blocks('2026-01-17')).toEqual([]);
    await reversal(books, entry!.id, '2026-01-17');
    await books.post('invoices.crossBorder', specials(books, id));
    expect(payable(await d301(books))).toBe('21.00');
  });

  for (const from of ['2026-02-01', '2026-01-25'])
    test(`an invoice of after the registration, moved to ${from}, for a service of before it: the storno is confirmed`, async () => {
      const books = await start();
      const { id } = await books.document('purchase', 'DE-7', '2026-02-03', {
        ...foreign,
        deliveryDate: '2026-01-17',
      });
      const { entry } = await books.post('invoices.crossBorder', payers(id));
      await books.fact('vat.status', 'non_vat', '2026-01-16');
      await books.fact('vat.status', 'normal_vat', from);
      const said = async (date: string) =>
        (
          await issues(books, 'ledger.reverse', {
            entryId: entry!.id,
            date,
            method: 'red',
            reason: 'Factură înregistrată din greșeală',
            evidenceId: books.evidenceId,
          })
        ).map(({ code, severity, message }) => `${code} ${severity} ${message}`);
      expect((await said('2026-01-17')).join()).toContain('REVERSAL_DATE block');
      for (const date of ['2026-02-03', '2026-02-20'])
        expect(await said(date)).toEqual([
          'SERVICE_NOT_DECLARED ack Serviciul stornat nu este cuprins în niciun decont de TVA depus, iar la data exigibilității lui (17.01.2026) firma nu era înregistrată în scopuri de TVA. La data înregistrării (03.02.2026) firma era însă înregistrată, deci nici stornarea la acea dată nu evită diferența: următorul decont de TVA va scădea o sumă pe care niciun decont nu a cuprins-o. Întrebați contabilul cum se corectează, apoi confirmați.',
        ]);
      const [problem] = await problemsOf(books.s.refused(d301(books)));
      expect(problem!.message).toContain('Stornați înregistrarea la data ei (03.02.2026)');
      await reversal(books, entry!.id, '2026-02-03');
      await books.post('invoices.crossBorder', specials(books, id));
      expect(payable(await d301(books))).toBe('21.00');
    });

  test('its own date is open whether the firm is registered again, later, or never', async () => {
    for (const again of ['2026-03-01', null]) {
      const books = await start();
      await books.accepted('2026-01');
      await books.settleVat('2026-01', '2026-01-31', books.evidenceId);
      const { id } = await books.document('purchase', 'DE-7', '2026-01-19', foreign);
      const { entry } = await books.post('invoices.crossBorder', payers(id));
      await books.fact('vat.status', 'non_vat', '2026-01-19');
      if (again) await books.fact('vat.status', 'normal_vat', again);
      const [problem] = await problemsOf(books.s.refused(d301(books)));
      expect(problem!.message).toContain('Stornați înregistrarea la data ei (19.01.2026)');
      await reversal(books, entry!.id, '2026-01-19');
      await books.post('invoices.crossBorder', specials(books, id));
      expect(payable(await d301(books))).toBe('21.00');
    }
  });

  test('returns prepared before the registration moved are not authorized', async () => {
    const books = await start();
    const { entry, documentId } = await booked(books, 'DE-8', '2026-01-10');
    const prepared = [await d301(books), await books.confirmed('2026-01')];
    await books.fact('vat.status', 'normal_vat', '2026-01-08');
    for (const { id } of prepared) {
      const request = await books.s.invoke<ActionView>(
        books.s.owner,
        'declarations.authorize.request',
        { artifactId: id },
      );
      expect(JSON.stringify(request.preview)).toContain('STALE');
    }
    await reversal(books, entry!.id, '2026-01-10');
    const right = await books.post('invoices.crossBorder', payers(documentId));
    // Taken out again once it was in the right return, nothing is left to remind of.
    await reversal(books, right.entry!.id, '2026-01-10');
    expect(noticesOf(await books.confirmed('2026-01')).join()).not.toContain('DE-8');
  });

  test('an empty return does not cancel one filed outside that the books lack', async () => {
    const books = await start({ registered: false });
    const { s } = books;
    const asked = await s.invoke<{ id: string }>(s.owner, 'questions.ask', {
      kind: 'obligation.filed',
      subject: { kind: 'obligation', id: 'D301/2026-01' },
      params: { kind: 'D301', period: '2026-01' },
    });
    await s.invoke(s.reviewer, 'questions.answer', {
      questionId: asked.id,
      value: {
        registrationNumber: 'INTERNT-400000001-2026',
        submittedOn: '2026-02-24',
        evidenceId: books.evidenceId,
      },
    });
    expect(await problemsOf(s.refused(d301(books)))).toEqual([
      {
        code: 'D301_EMPTY',
        message:
          'Decontul special pentru ianuarie 2026 este depus în afara xFactura, iar achizițiile din el nu sunt în registre: un decont rectificativ fără nicio achiziție ar anula ce ați declarat. Înregistrați întâi achizițiile din decontul depus.',
      },
    ]);
    // Booked, it is rectified; taken back too, down to nothing.
    const { entry } = await booked(books, 'DE-1', '2026-01-10');
    const again = await d301(books);
    expect(await rectifying(books, again)).toBe('1');
    expect(noticesOf(again)).toEqual([
      'D301_CONFORMITY_NOTICE Dacă rectificați ca urmare a unei notificări de conformare, nu folosiți acest decont: deocamdată, un astfel de decont rectificativ se completează și se depune cu formularul ANAF.',
    ]);
    await reversal(books, entry!.id, '2026-02-10');
    const nothing = await d301(books);
    expect([payable(nothing), await rectifying(books, nothing)]).toEqual(['0.00', '1']);
  });

  test('the storno of a service from outside the EU changes no D390', async () => {
    const books = await start({ registered: false });
    const said = async (number: string, extra: object) => {
      const { id } = await books.document('purchase', number, '2026-01-10', {
        ...foreign,
        ...extra,
      });
      const { entry } = await books.post('invoices.crossBorder', specials(books, id));
      const found = await issues(books, 'ledger.reverse', {
        entryId: entry!.id,
        date: '2026-02-10',
        method: 'red',
        reason: 'Factură înregistrată din greșeală',
        evidenceId: books.evidenceId,
      });
      return found.find(({ code }) => code === 'SPECIAL_RETURN_RECTIFICATION')!.message;
    };
    const sentence =
      ' Se schimbă și D390 pentru aceeași lună: dacă este depusă, depuneți una rectificativă.';
    expect(await said('DE-1', {})).toContain(sentence);
    expect(await said('US-1', { country: 'US', counterparty: 'US941234567' })).not.toContain(
      'D390',
    );
  });

  test('a storno dated outside VAT says that no D300 takes it, and how one does', async () => {
    for (const date of ['2026-01-17', '2026-02-10']) {
      const books = await start();
      const { id } = await books.document('purchase', 'DE-7', '2026-01-17', foreign);
      const { entry } = await books.post('invoices.crossBorder', payers(id));
      expect(summaryOf(await books.accepted('2026-01')).rows.R7_1).toBe(100);
      await books.settleVat('2026-01', '2026-01-31', books.evidenceId);
      await books.fact('vat.status', 'non_vat', '2026-01-16');
      await books.fact('vat.status', 'normal_vat', '2026-01-20');
      const [issue] = await issues(books, 'ledger.reverse', {
        entryId: entry!.id,
        date,
        method: 'red',
        reason: 'Factură înregistrată din greșeală',
        evidenceId: books.evidenceId,
      });
      const outside = date === '2026-01-17';
      expect(issue!.code).toBe('VAT_REGULARIZED');
      expect(issue!.message).toStartWith(
        outside
          ? 'Decontul de TVA pentru 2026-01 este depus, iar la data stornării (17.01.2026) firma nu era înregistrată în scopuri de TVA: niciun decont nu preia corectarea (TVA colectată -21.00 lei, TVA dedusă -21.00 lei). Ca să intre în decontul pentru 2026-02, la rândurile 8, 23, datați stornarea într-o zi din februarie 2026 în care firma este înregistrată.'
          : 'Decontul de TVA pentru 2026-01 este depus: corectarea intră în decontul pentru 2026-02, la rândurile 8, 23',
      );
      await reversal(books, entry!.id, date);
      await books.post('invoices.crossBorder', specials(books, id));
      expect(payable(await d301(books))).toBe('21.00');
      const { rows } = summaryOf(await books.confirmed('2026-02'));
      expect([rows.R8_1, rows.R8_2]).toEqual(outside ? [undefined, undefined] : [-100, -21]);
    }
  });

  test('VAT is chargeable on the day of an invoice issued before the service', async () => {
    const books = await start();
    for (const [number, extra, taxPoint] of [
      ['DE-20', { deliveryDate: '2026-01-18' }, undefined],
      ['DE-21', {}, '2026-01-18'],
    ] as const) {
      const { id } = await books.document('purchase', number, '2026-01-10', {
        ...foreign,
        ...extra,
      });
      await books.post('invoices.crossBorder', {
        documentId: id,
        account: '628',
        supply: 'services_general_rule',
        deduction: 'none',
        authorityId: books.authority.id,
        ...(taxPoint ? { taxPoint } : {}),
      });
    }
    expect(payable(await d301(books))).toBe('42.00');
  });

  test('a supplier’s credit note on a service of the special return is not booked', async () => {
    const books = await start({ registered: false });
    await special(books, 'DE-1');
    const [original] = await books.s.db.write((tx) =>
      tx.all<{ id: string }>(sql`select id from acc_documents where number = 'DE-1'`),
    );
    const note = await books.document('purchase', 'NC-1', '2026-02-10', {
      country: 'DE',
      counterparty: 'DE123456789',
      category: 'AE',
      rate: '0',
      net: '10.00',
      tax: '0.00',
      gross: '10.00',
      credit: true,
      originalNumber: 'DE-1',
      originalDate: '2026-01-10',
    });
    const found = await issues(books, 'invoices.credit', {
      documentId: note.id,
      originalDocumentId: original!.id,
      account: '628',
    });
    expect(found.filter(({ severity }) => severity === 'block').length).toBeGreaterThan(0);
  });

  test('a storno posted in its own month before is read in the acquisition’s', async () => {
    const books = await start({ registered: false });
    const entryId = (await special(books, 'DE-1')).entry!.id;
    await special(books, 'DE-2', '2026-01-11');
    const prepared = await d301(books);
    const { client } = books.s.db as unknown as { client: Parameters<typeof ensureInvariants>[0] };
    await reversal(books, entryId, '2026-02-10');
    for (const { name } of (
      await client.execute(
        "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'acc_tax_entries'",
      )
    ).rows as unknown as { name: string }[])
      await client.execute(`DROP TRIGGER ${name}`);
    await client.execute(`UPDATE acc_tax_entries SET tax_point = '2026-02-10',
      exigibility = '2026-02-10', tax_period = '2026-02' WHERE key LIKE 'reversal:%'`);
    expect(payable(await d301(books))).toBe('21.00');
    expect(await problemsOf(books.s.refused(d301(books, '2026-02')))).toEqual([
      {
        code: 'D301_OTHER_MONTH',
        message:
          'Stornarea înregistrată în februarie 2026 scoate o achiziție din decontul special pentru ianuarie 2026: pregătiți acel decont.',
      },
      expect.objectContaining({ code: 'D301_EMPTY' }),
    ]);
    const { s } = books;
    const calendar = await s.invoke<{ items: { kind: string; period: string }[] }>(
      s.owner,
      'obligations.calendar',
      { from: '2026-01', to: '2026-03' },
    );
    expect(
      calendar.items.filter(({ kind }) => kind === 'D301').map(({ period }) => period),
    ).toEqual(['2026-01']);
    const request = await s.invoke<ActionView>(s.owner, 'declarations.authorize.request', {
      artifactId: prepared.id,
    });
    expect(JSON.stringify(request.preview)).toContain('STALE');
  });

  test('a quarterly payer files the D301 of the month it registered in', async () => {
    const books = await start({ quarterly: true });
    await special(books, 'DE-1');
    await books.authorize((await d301(books)).id);
    expect(await stopped(books, 'quarter')).toEqual({ D301: locked, D300: [] });
  });

  test('a month with one kind only is locked as before', async () => {
    const outside = await start({ registered: false });
    await special(outside, 'DE-1');
    const only = await d301(outside);
    await outside.authorize(only.id);
    const bought = await service(outside, 'DE-2', '2026-01-12');
    const [issue] = (await issues(outside, 'invoices.crossBorder', bought)).filter(
      ({ code }) => code === 'TAX_PERIOD_LOCKED',
    );
    expect(issue!.message).toStartWith(
      'Decontul special de TVA (D301) pentru ianuarie 2026 este autorizat în xFactura',
    );
    await reopened(outside, only.id);
    await outside.post('invoices.crossBorder', bought);
    expect(payable(await d301(outside))).toBe('42.00');
  });

  test('a second return of a kind is refused in words until the first is opened', async () => {
    const books = await start();
    await special(books, 'DE-1');
    const [one, two] = [await d301(books), await d301(books)];
    await books.authorize(one.id);
    const refused = await books.authorize(two.id).then(
      () => null,
      (error: unknown) => wireError(error),
    );
    expect(refused).toMatchObject({ status: 422, error: { code: 'TAX_PERIOD_LOCKED' } });
    expect(refused!.error.message).toStartWith('Perioada fiscală este blocată de o declarație');
  });

  test('the locks of an existing database keep their meaning under the renewed triggers', async () => {
    const books = await start();
    await special(books, 'DE-1');
    await sale(books, 'S-1');
    const both = { D301: await d301(books), D300: await books.confirmed('2026-01') };
    const { client } = books.s.db as unknown as { client: Parameters<typeof ensureInvariants>[0] };
    // The trigger as it was: one lock of the period, of either return.
    await client.execute('DROP TRIGGER inv_tax_period_event_guard');
    await client.execute(`CREATE TRIGGER inv_tax_period_event_guard
      BEFORE INSERT ON acc_tax_period_events
      WHEN COALESCE((SELECT kind FROM acc_tax_period_events WHERE company_id = NEW.company_id
        AND tax = NEW.tax AND period = NEW.period ORDER BY seq DESC LIMIT 1), 'unlock') = NEW.kind
      BEGIN SELECT RAISE(ABORT, 'inv:tax_period_sequence'); END`);
    await client.execute(
      "UPDATE acc_invariants SET checksum = 'old' WHERE name = 'inv_tax_period_event_guard'",
    );
    await books.authorize(both.D301.id);
    await reopened(books, both.D301.id);
    await books.authorize(both.D300.id);
    await ensureInvariants(client);
    expect(await stopped(books, 'renewed')).toEqual({ D301: [], D300: locked });
    const replacement = await d301(books, '2026-01', { supersedesId: both.D301.id });
    await books.authorize(replacement.id);
    expect(await stopped(books, 'after')).toEqual({ D301: locked, D300: locked });
  });
});
