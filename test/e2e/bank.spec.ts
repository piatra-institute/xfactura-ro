import type { Page } from '@playwright/test';
import { expect, test } from './support/test';
import type { ProposalView } from '../../packages/xfactura-api/source/engine/contracts';
import { iban, mt940 } from '../../packages/xfactura-api/test/engine/fixtures/bank';
import { invoiceXml } from '../../packages/xfactura-api/test/engine/fixtures/invoice';
import { capability, evidence } from './support/books';
import { approveInPlace, choose, select, stateReceived } from './support/entry';
import { keep, signInWithCompany } from './support/session';
import { chooseMonth, dateField, openSection, typeDate } from './support/shell';
import { held, mockWorklist } from './support/worklist';

/** The company pays VAT from 2026, as its certificate says. */
async function vatPayer(page: Page) {
  const certificate = await evidence(page, 'certificat-tva.pdf', 'Certificat sintetic TVA');
  await capability(page, 'profile.record', {
    axis: 'vat.status',
    value: 'normal_vat',
    effectiveFrom: '2026-01-01',
    evidenceId: certificate.id,
  });
}

test('a document uploaded on Documente is imported and booked from its row', async ({
  page,
}, info) => {
  const errors = await signInWithCompany(page, info, 'bank', `Documente ${info.project.name} SRL`);
  await vatPayer(page);
  await keep(page, 'INV-1.xml', invoiceXml({ number: 'INV-1' }), 'application/xml');
  const file = page.locator('tr', { hasText: 'INV-1.xml' });
  // An XML file may be an invoice, a statement or BNR rates; a PDF is read by an agent.
  await expect(file.getByRole('button', { name: 'Cursuri BNR', exact: true })).toBeVisible();
  await expect(
    page.locator('tr', { hasText: 'certificat-tva.pdf' }).getByRole('button'),
  ).toHaveCount(0);
  await file.getByRole('button', { name: 'Factură e-Factura', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Documentul e-Factura a fost importat.');

  const documents = page.locator('.acc-documents-table');
  const row = documents.locator('tr[data-document]', { hasText: 'INV-1' });
  await expect(row).toContainText('01.10.2026');
  await expect(row).toContainText('Factură primită');
  await expect(row).toContainText('Companie 87654321');
  await expect(row).toContainText('121,00 RON');
  await select(page, 'Înregistrare', 'Neînregistrate');
  await expect(page).toHaveURL(/documentBooked=unbooked/);
  await expect(row).toBeVisible();

  await page
    .getByRole('button', { name: 'Înregistrează Factură primită INV-1', exact: true })
    .click();
  const booking = page.getByRole('form', { name: 'Înregistrarea Factură primită INV-1' });
  // The account is chosen by code or by name.
  await choose(booking, 'Cont de cheltuieli', 'serviciile executate', /^628/);
  await booking.getByRole('button', { name: 'Pregătește înregistrarea', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('pregătită pentru verificare');
  const proposal = documents.locator('.acc-review');
  await expect(proposal.getByRole('rowheader', { name: '4426', exact: true })).toBeVisible();
  await stateReceived(proposal, '2026-10-31', '03.10.2026');
  await approveInPlace(proposal);

  // Booked, it leaves the unbooked documents and links to its entry.
  await expect(
    page.getByText('Niciun document pentru filtrele alese.', { exact: true }),
  ).toBeVisible();
  await select(page, 'Înregistrare', 'Înregistrate');
  await expect(row).toContainText('Înregistrat');
  await chooseMonth(page, 'Luna', '2026-11');
  await expect(page).toHaveURL(/documentMonth=2026-11/);
  await expect(row).toHaveCount(0);
  await page.getByRole('button', { name: 'Arată toate documentele', exact: true }).click();
  await row
    .getByRole('link', { name: 'Deschide nota contabilă a documentului Factură primită INV-1' })
    .click();
  await expect(
    page.getByRole('heading', { level: 1, name: 'Registre', exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('heading', { name: /^Înregistrarea 1 · / })).toBeVisible();
  await expect(page.locator('.acc-register-table')).toContainText('628');
  expect(errors).toEqual([]);
});

test('a bank movement is explained against an open invoice', async ({ page }, info) => {
  const errors = await signInWithCompany(page, info, 'bank', `Banca ${info.project.name} SRL`);
  await vatPayer(page);
  const file = await evidence(
    page,
    'INV-1.xml',
    invoiceXml({ number: 'INV-1' }),
    'application/xml',
  );
  const document = await capability<{ id: string }>(page, 'invoices.import', {
    evidenceId: file.id,
  });
  const recognized = await capability<ProposalView>(page, 'invoices.recognize.propose', {
    documentId: document.id,
    account: '628',
    heldOn: '2026-10-01',
  });
  const binding = {
    proposalId: recognized.id,
    version: recognized.version,
    effectHash: recognized.effectHash,
  };
  await capability(page, 'proposals.approve', { ...binding, acknowledge: [] });
  await capability(page, 'ledger.post', binding);

  await openSection(page, 'Bancă');
  await page.getByRole('button', { name: 'Cont nou', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Cont nou' });
  await dialog.getByRole('textbox', { name: 'Denumire', exact: true }).fill('Cont curent');
  await dialog.getByRole('textbox', { name: 'IBAN', exact: true }).fill(iban);
  await expect(dialog.getByRole('combobox', { name: 'Cont contabil', exact: true })).toHaveValue(
    /^5121/,
  );
  await typeDate(dialog, 'Deschis la', '01.01.2026');
  await dialog.getByRole('button', { name: 'Configurează contul', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Contul a fost configurat.');
  await expect(dialog).toBeHidden();
  const account = page.getByRole('link', { name: /^Cont curent/ });
  await expect(account).toHaveAttribute('aria-current', 'true');
  await expect(account).toContainText('RO49 AAAA 1B31 0075 9384 0000');
  await expect(account).toContainText(/RON$/);

  await keep(page, 'extras.sta', mt940);
  await page
    .locator('tr', { hasText: 'extras.sta' })
    .getByRole('button', { name: 'Extras bancar', exact: true })
    .click();
  await expect(page.getByRole('status')).toContainText('Extrasul a fost importat.');

  // The engine itself proposes the bank's commission, shortly after the statement is imported.
  const [{ id: treasuryAccountId }] = (
    await capability<{ items: [{ id: string }] }>(page, 'treasury.accounts')
  ).items;
  await expect
    .poll(async () => {
      const { items } = await capability<{ items: { state: string }[] }>(page, 'bank.movements', {
        treasuryAccountId,
      });
      return items.map((movement) => movement.state).sort();
    })
    .toEqual(['proposed', 'unexplained', 'unexplained']);
  await openSection(page, 'Bancă');
  await expect(page.getByRole('button', { name: /Stare$/ })).toContainText('De explicat (2)');
  const movements = page.locator('.acc-movements-table');
  const payment = movements.locator('tr[data-movement]', { hasText: '−100,00 RON' });
  await expect(payment).toContainText('05.10.2026');
  await payment.getByRole('button', { name: /^Explică / }).click();
  const explanation = page.getByRole('form', { name: /^Explicația mișcării/ });
  await choose(explanation, 'Factură decontată', 'INV-1', /INV-1/);
  // The movement's own amount is offered as the part the invoice settles.
  await expect(
    explanation.getByRole('textbox', { name: 'Sumă decontată', exact: true }),
  ).toHaveValue('100,00');
  await explanation.getByRole('button', { name: 'Pregătește explicația', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('pregătită pentru verificare');
  const proposal = movements.locator('.acc-review');
  await expect(proposal.getByRole('rowheader', { name: '401', exact: true })).toBeVisible();
  await approveInPlace(proposal);
  await expect(payment).toContainText('Explicată');

  await select(page, 'Stare', 'Explicate (1)');
  await expect(page).toHaveURL(/movementState=settled/);
  await expect(movements.locator('tr[data-movement]')).toHaveCount(1);
  await expect(payment).toBeVisible();
  await select(page, 'Stare', 'În verificare (1)');
  await expect(payment).toHaveCount(0);
  await expect(movements.locator('tr[data-movement]')).toHaveCount(1);
  await expect(movements.locator('tr[data-movement]')).toContainText('−2,03 RON');
  await select(page, 'Stare', 'De explicat (1)');
  await expect(movements.locator('tr[data-movement]')).toHaveCount(1);
  await expect(movements.locator('tr[data-movement]')).toContainText('50,00 RON');
  expect(errors).toEqual([]);
});

const account = (code: string, name: string) => ({
  code,
  name,
  postable: true,
  controlKind: null,
  validFrom: '2015-01-01',
  validTo: null,
});

/** Bancă against a mocked engine, without accounts: „Cont nou” opened, its name and IBAN typed.
 * Returns the dialog and the inputs `treasury.createAccount` receives. */
async function newAccount(page: Page) {
  const created: Record<string, unknown>[] = [];
  await mockWorklist(
    page,
    (operation, input) => {
      if (operation === 'treasury.createAccount') {
        created.push(input);
        return { body: { id: 'account' } };
      }
      return { body: { items: [], next: null, asOfSeq: 1 } };
    },
    {
      'capabilities.list': {
        capabilities: ['treasury.accounts', 'treasury.createAccount', 'accounts.list'].map(
          (id) => ({ id }),
        ),
      },
      'accounts.list': { items: [account('5121', 'Conturi la bănci în lei')], next: null },
    },
  );
  await page.goto('/contabilitate?company=company&view=bank');
  await page.getByRole('button', { name: 'Cont nou', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Cont nou' });
  await dialog.getByRole('textbox', { name: 'Denumire', exact: true }).fill('Cont curent');
  await dialog.getByRole('textbox', { name: 'IBAN', exact: true }).fill(iban);
  await expect(dialog.getByRole('combobox', { name: 'Cont contabil', exact: true })).toHaveValue(
    /^5121/,
  );
  return { dialog, created };
}

test('a new account opens on the day its field shows; a day that does not exist is refused, not replaced', async ({
  page,
}) => {
  const { dialog, created } = await newAccount(page);
  // A day typed, then its month changed under a 31st: the field shows a day that does not exist,
  // and neither it nor the day shown before is sent.
  const opened = dateField(dialog, 'Deschis la');
  await typeDate(dialog, 'Deschis la', '31.01.2026');
  await opened.fill('31.02.2026');
  await dialog.getByRole('button', { name: 'Configurează contul', exact: true }).click();
  await expect(
    dialog.getByText('Ziua scrisă nu există în calendar; verifică data.', { exact: true }),
  ).toBeVisible();
  await expect(opened).toHaveValue('31.02.2026');
  await expect(opened).toBeFocused();
  expect(created).toEqual([]);
  await typeDate(dialog, 'Deschis la', '28.02.2026');
  await dialog.getByRole('button', { name: 'Configurează contul', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(created).toEqual([expect.objectContaining({ openedOn: '2026-02-28' })]);
});

test('on a phone, an opening day typed as digits alone shows its dots and is the day sent', async ({
  page,
}, info) => {
  test.skip(info.project.name !== 'mobile', 'The numeric keypad of a phone has no dot key.');
  const { dialog, created } = await newAccount(page);
  const opened = dateField(dialog, 'Deschis la');
  await opened.pressSequentially('28022026');
  await expect(opened).toHaveValue('28.02.2026');
  await dialog.getByRole('button', { name: 'Configurează contul', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(created).toEqual([expect.objectContaining({ openedOn: '2026-02-28' })]);
});

test('documents read past the first page by cursor are read again as they were, and a late page counts for nothing', async ({
  page,
}) => {
  // Three full pages of 500 and the start of a fourth.
  const documents = Array.from({ length: 1600 }, (_, index) => ({
    id: `document-${index + 1}`,
    kind: 'invoice.received',
    number: `F-${index + 1}`,
    date: '2026-10-01',
    partyId: null,
    currency: 'RON',
    totals: { net: '100.00', tax: '21.00', gross: '121.00' },
    party: null as { id: string; name: string } | null,
    booked: false,
    entryId: null,
  }));
  const proposal = {
    id: 'proposal',
    treatment: 'invoices.recognize',
    subject: 'document:synthetic',
    status: 'proposed',
    version: 1,
    effectHash: 'b'.repeat(64),
    rulesHash: 'c'.repeat(64),
    rules: { mode: 'preview', used: [] },
    issues: [],
    effect: {
      date: '2026-10-01',
      journalClass: 'general',
      journalCode: 'CUMPARARI',
      description: 'Factura sintetică',
      lines: [
        { account: '628', side: 'D', amount: '100.00' },
        { account: '5121', side: 'C', amount: '100.00' },
      ],
      openItems: [],
      taxEntries: [],
      schedules: [],
      explanation: { summary: 'Factura sintetică' },
    },
    approval: null,
    entry: null,
    createdBy: 'person',
    agentId: null,
    check: null,
    basis: null,
    input: {},
  };
  const cursors: unknown[] = [];
  let late: ReturnType<typeof held> | null = null;
  await mockWorklist(
    page,
    async (operation, input) => {
      if (operation === 'documents.list') {
        if (typeof input.after === 'string') {
          cursors.push(input.after);
          if (late) await late.promise;
        }
        const start = typeof input.after === 'string' ? Number(input.after) : 0;
        const items = documents.slice(start, start + Number(input.limit ?? 50));
        const end = start + items.length;
        return { body: { items, next: end < documents.length ? String(end) : null } };
      }
      if (operation === 'invoices.recognize.propose') {
        // The list read after the proposal names the partner: the row shown is the one re-read.
        documents[1499] = { ...documents[1499]!, party: { id: 'party', name: 'Furnizor SRL' } };
        return { body: proposal };
      }
      if (operation === 'proposals.get') return { body: proposal };
      return { body: { items: [], next: null, asOfSeq: 1 } };
    },
    {
      'capabilities.list': {
        capabilities: [
          'documents.list',
          'invoices.recognize.propose',
          'proposals.get',
          'accounts.list',
        ].map((id) => ({ id })),
      },
      'accounts.list': { items: [account('628', 'Alte cheltuieli')], next: null },
    },
  );
  await page.goto('/contabilitate?company=company&view=documents');
  const rows = page.locator('.acc-documents-table tr[data-document]');
  const more = page.getByRole('button', { name: 'Mai multe documente', exact: true });
  await expect(rows).toHaveCount(50);
  for (let count = 100; count <= 500; count += 50) {
    await more.click();
    await expect(rows).toHaveCount(count);
  }
  // Past 500, the next documents are read from the engine's cursor, a full page at a time.
  await more.click();
  await expect(rows).toHaveCount(1000);
  await more.click();
  await expect(rows).toHaveCount(1500);
  expect(cursors).toEqual(['500', '1000']);
  await page
    .getByRole('button', { name: 'Înregistrează Factură primită F-1500', exact: true })
    .click();
  const booking = page.getByRole('form', { name: 'Înregistrarea Factură primită F-1500' });
  await choose(booking, 'Cont de cheltuieli', '628');
  await booking.getByRole('button', { name: 'Pregătește înregistrarea', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('pregătită pentru verificare');
  // Read again after the proposal: the same three pages, no more, and the review stays.
  await expect(page.locator('tr[data-document="document-1500"]')).toContainText('Furnizor SRL');
  await expect(rows).toHaveCount(1500);
  expect(cursors).toEqual(['500', '1000', '500', '1000']);
  await expect(page.locator('.acc-documents-table .acc-review')).toBeVisible();

  // A page asked for, then the filter changed before it arrived: it is dropped and counts for
  // nothing when the new list is read again.
  late = held();
  await more.click();
  await expect.poll(() => cursors.length).toBe(5);
  await select(page, 'Înregistrare', 'Neînregistrate');
  await expect(page).toHaveURL(/documentBooked=unbooked/);
  await expect(rows).toHaveCount(50);
  late.release();
  late = null;
  await page
    .getByRole('button', { name: 'Înregistrează Factură primită F-1', exact: true })
    .click();
  const first = page.getByRole('form', { name: 'Înregistrarea Factură primită F-1' });
  await choose(first, 'Cont de cheltuieli', '628');
  await first.getByRole('button', { name: 'Pregătește înregistrarea', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('pregătită pentru verificare');
  await expect(page.locator('.acc-documents-table .acc-review')).toBeVisible();
  await expect(rows).toHaveCount(50);
  expect(cursors).toHaveLength(5);
});
