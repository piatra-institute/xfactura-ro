import type { Page } from '@playwright/test';
import { expect, test } from './support/test';
import { approveInPlace, cell, choose, entryTotals, openJournalEntry } from './support/entry';
import { signInWithCompany } from './support/session';
import { dateField, openSection, typeDate } from './support/shell';
import { held, mockWorklist } from './support/worklist';

test('a balanced entry with a supplier line, a new partner and a new invoice, is proposed and posted', async ({
  page,
}, info) => {
  const errors = await signInWithCompany(
    page,
    info,
    'accounting',
    `Curățenie ${info.project.name} SRL`,
  );
  await openJournalEntry(page);
  await typeDate(page, 'Data', '16.11.2026');
  await page.getByRole('textbox', { name: 'Referință', exact: true }).fill('NC-12');
  await page
    .getByRole('textbox', { name: 'Explicație', exact: true })
    .fill('Servicii de curățenie, noiembrie');
  // The supporting document is uploaded in place and chosen.
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Încarcă documentul justificativ', exact: true }).click();
  await (
    await chooser
  ).setFiles({
    name: 'factura-fc-31.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-1.4 factura sintetică FC-31'),
  });
  await expect(page.getByRole('status')).toContainText('factura-fc-31.pdf a fost păstrat.');
  await expect(page.getByRole('combobox', { name: 'Document justificativ' })).toHaveValue(
    'factura-fc-31.pdf',
  );

  await choose(page, 'Cont, linia 1', '628');
  await cell(page, 'Debit', 1).fill('500,00');
  // The address survives a reload, and so does what was typed.
  await page.reload();
  await expect(page.getByRole('heading', { level: 2, name: 'Notă contabilă nouă' })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Referință', exact: true })).toHaveValue('NC-12');
  await expect(cell(page, 'Debit', 1)).toHaveValue('500,00');

  // A supplier's line names its partner, created in place, and the position it opens: the
  // engine keeps its reference and due date.
  await choose(page, 'Cont, linia 2', '401');
  await expect(cell(page, 'Partener', 2)).toBeVisible();
  await page.getByRole('button', { name: 'Partener nou, linia 2', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Partener nou' });
  await dialog
    .getByRole('textbox', { name: 'Denumire', exact: true })
    .fill('Curățenie Exemplu SRL');
  await dialog.getByRole('textbox', { name: 'CUI', exact: true }).fill('87654321');
  await dialog.getByRole('button', { name: 'Adaugă partenerul', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(cell(page, 'Partener', 2)).toHaveValue(/Curățenie Exemplu SRL/);
  await cell(page, 'Referință', 2).fill('FC-31');
  await typeDate(page, 'Scadență, linia 2', '30.11.2026');
  await cell(page, 'Credit', 2).fill('300,00');
  await cell(page, 'Explicație', 2).fill('Factura FC-31');

  // Unbalanced: the engine's preview states the difference, and the submit is refused.
  const totals = entryTotals(page);
  await expect(totals).toContainText('500,00');
  await expect(totals).toContainText('300,00');
  await expect(totals).toContainText('Diferență 200,00 RON');
  await expect(totals).toContainText('Totalul debit trebuie să fie egal cu totalul credit.');
  await page.getByRole('button', { name: 'Pregătește înregistrarea', exact: true }).click();
  const refusal = page.locator('.acc-entry-refusal');
  await expect(refusal).toHaveAttribute('role', 'alert');
  await expect(refusal).toContainText('Totalul debit trebuie să fie egal cu totalul credit.');
  await expect(page).toHaveURL(/entry=new/);

  await cell(page, 'Credit', 2).fill('500,00');
  await expect(totals).toContainText('Diferență 0,00 RON');
  await expect(refusal).toHaveCount(0);
  await page.getByRole('button', { name: 'Pregătește înregistrarea', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('pregătită pentru verificare');
  await expect(page).toHaveURL(/entry=[0-9a-f-]{36}/);
  const proposal = page.locator('.acc-review');
  await expect(proposal.getByRole('rowheader', { name: '628', exact: true })).toBeVisible();
  await expect(proposal.getByRole('rowheader', { name: '401', exact: true })).toBeVisible();
  // A line's explanation reads with its account, in the review's effect table, and the position
  // it opens by the reference typed for it, as the engine keeps it, with its due date.
  await expect(proposal.getByRole('row', { name: /^401/ })).toContainText('Factura FC-31');
  await expect(proposal.getByRole('row', { name: /^401/ })).toContainText(
    'Poziție nouă fc-31 · scadentă 30.11.2026',
  );
  await approveInPlace(proposal);
  await page.getByRole('link', { name: 'Deschide înregistrarea 1', exact: true }).click();
  await expect(page.getByRole('heading', { name: /^Înregistrarea 1 · / })).toBeVisible();
  await expect(page.locator('.acc-register-table')).toContainText('401');
  expect(errors).toEqual([]);
});

const account = (code: string, name: string, controlKind: string | null = null) => ({
  code,
  name,
  postable: true,
  controlKind,
  validFrom: '2015-01-01',
  validTo: null,
});

test('a VAT account is not offered, and lines are edited from the keyboard', async ({ page }) => {
  const previews: Record<string, unknown>[] = [];
  await mockWorklist(
    page,
    (operation, input) => {
      if (operation === 'proposals.preview') {
        previews.push(input.input as Record<string, unknown>);
        const lines = (input.input as { lines: unknown[] }).lines;
        return {
          body: {
            treatment: 'ledger.general',
            subject: 'journal:general:NC-1',
            effect: null,
            blocking: true,
            // The engine names the line an issue concerns by its place in the input.
            issues: [
              {
                code: 'ACCOUNT_DATE',
                severity: 'block',
                message: 'Contul 6022 nu este valabil la această dată.',
                path: `lines.${lines.length - 1}`,
              },
            ],
            // Deliberately not what the typed lines add up to: the screen shows the engine's.
            totals: [{ currency: 'RON', debit: '123456', credit: '98765', difference: '24691' }],
          },
        };
      }
      return { body: { items: [], next: null, asOfSeq: 1 } };
    },
    {
      'capabilities.list': {
        capabilities: [
          'ledger.journal',
          'ledger.general.propose',
          'proposals.preview',
          'accounts.list',
          'parties.list',
          'openItems.list',
        ].map((id) => ({ id })),
      },
      'evidence.list': {
        items: [
          {
            id: 'proof',
            filename: 'nota-sintetica.pdf',
            hash: 'a'.repeat(64),
            mediaType: 'application/pdf',
            size: 10,
            dataClasses: ['evidence'],
          },
        ],
        next: null,
      },
      'accounts.list': {
        items: [
          account('4423', 'TVA de plată', 'tax.payable'),
          account('4424', 'TVA de recuperat', 'tax.receivable'),
          account('4426', 'TVA deductibilă', 'tax'),
          account('4427', 'TVA colectată', 'tax'),
          account('5121', 'Conturi la bănci în lei'),
          account('6022', 'Cheltuieli privind combustibilii'),
        ],
        next: null,
      },
    },
  );
  await page.goto('/contabilitate?company=company&view=registers&register=jurnal&entry=new');
  await expect(page.getByRole('heading', { level: 2, name: 'Notă contabilă nouă' })).toBeVisible();

  // The VAT accounts are booked with their invoice: typing one offers nothing and points there.
  await cell(page, 'Cont', 1).fill('442');
  const listbox = page.getByRole('listbox');
  await expect(listbox.getByRole('option', { name: /^4423/ })).toBeVisible();
  await expect(listbox.getByRole('option', { name: /^4424/ })).toBeVisible();
  await expect(listbox.getByRole('option', { name: /^442[67]/ })).toHaveCount(0);
  await cell(page, 'Cont', 1).fill('4426');
  await expect(listbox.getByRole('option')).toHaveCount(0);
  const hint = page.getByText(
    'Contul 4426 nu se alege în nota contabilă: TVA se înregistrează odată cu factura, din',
  );
  await expect(hint).toBeVisible();
  await expect(page.getByRole('link', { name: 'Documente', exact: true }).last()).toHaveAttribute(
    'href',
    /view=documents/,
  );

  // Tab moves across a line's cells; Enter on its explanation goes on to a new line.
  await choose(page, 'Cont, linia 1', '5121');
  await expect(hint).toBeHidden();
  await page.keyboard.press('Tab');
  await expect(cell(page, 'Debit', 1)).toBeFocused();
  await page.keyboard.type('1000,00');
  await page.keyboard.press('Tab');
  await expect(cell(page, 'Credit', 1)).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(cell(page, 'Explicație', 1)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(cell(page, 'Cont', 2)).toBeFocused();
  await choose(page, 'Cont, linia 2', '6022');
  // Typing a credit empties the debit of the same line.
  await cell(page, 'Debit', 2).fill('5,00');
  await cell(page, 'Credit', 2).fill('1000,00');
  await expect(cell(page, 'Debit', 2)).toHaveValue('');
  await cell(page, 'Explicație', 2).press('Enter');
  await expect(cell(page, 'Cont', 3)).toBeFocused();
  // Removed from the keyboard, the last line gives the focus to the line before it.
  await page.getByRole('button', { name: 'Elimină linia 3', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(cell(page, 'Cont', 3)).toHaveCount(0);
  await expect(cell(page, 'Cont', 2)).toBeFocused();

  await page.getByRole('textbox', { name: 'Referință', exact: true }).fill('NC-1');
  await page.getByRole('textbox', { name: 'Explicație', exact: true }).fill('Notă sintetică');
  await choose(page, 'Document justificativ', 'nota', /nota-sintetica\.pdf/);
  // The engine's totals, as it states them, not as the lines add up, and its issue, beside the
  // line it concerns and on the control it names.
  const totals = entryTotals(page);
  await expect(totals.locator('.acc-entry-sum')).toHaveText(['1.234,56', '987,65']);
  await expect(totals).toContainText('Diferență 246,91 RON');
  const issue = page.getByText('Contul 6022 nu este valabil la această dată.');
  await expect(issue).toBeVisible();
  await expect(
    page.locator('tr', { has: issue }).locator('xpath=preceding-sibling::tr[1]'),
  ).toHaveAttribute('data-line', /.+/);
  await expect(page.locator('tr[data-line]').nth(1).locator('td[data-invalid]')).toHaveCount(1);
  await expect(cell(page, 'Cont', 2)).toHaveAttribute('aria-invalid', 'true');
  await expect(cell(page, 'Cont', 2)).toHaveAccessibleDescription(
    'Contul 6022 nu este valabil la această dată.',
  );
  await expect(cell(page, 'Cont', 1)).not.toHaveAttribute('aria-invalid', 'true');
  expect(previews.at(-1)).toMatchObject({
    reference: 'NC-1',
    evidenceId: 'proof',
    lines: [
      { account: '5121', side: 'D', amount: '1000.00' },
      { account: '6022', side: 'C', amount: '1000.00' },
    ],
  });
});

const party = (id: string, name: string) => ({
  id,
  kind: 'ro_legal_entity',
  country: 'RO',
  taxId: null,
  name,
});

/** A proposal of a journal entry as `proposals.get` states it. */
const proposalOf = (changes: Record<string, unknown> = {}) => ({
  id: 'proposal',
  treatment: 'ledger.general',
  subject: 'journal:general:NC-2',
  status: 'proposed',
  version: 1,
  effectHash: 'b'.repeat(64),
  rulesHash: 'c'.repeat(64),
  rules: { mode: 'preview', used: [] },
  issues: [],
  effect: {
    date: '2026-11-17',
    journalClass: 'general',
    journalCode: 'DIVERSE',
    description: 'Servicii sintetice',
    lines: [
      { account: '628', side: 'D', amount: '100.00' },
      { account: '628', side: 'C', amount: '100.00' },
    ],
    openItems: [],
    taxEntries: [],
    schedules: [],
    explanation: { summary: 'Servicii sintetice' },
  },
  approval: null,
  entry: null,
  createdBy: 'person',
  agentId: null,
  check: null,
  basis: null,
  input: { evidenceId: 'proof' },
  ...changes,
});

/** A journal entry against a mocked engine: a supplier's account, two partners, no open item. */
async function mockEntry(
  page: Page,
  handle: (operation: string, input: Record<string, unknown>) => unknown = () => undefined,
) {
  const previews: Record<string, unknown>[] = [];
  await mockWorklist(
    page,
    async (operation, input) => {
      const handled = await handle(operation, input);
      if (handled !== undefined) return { body: handled };
      if (operation === 'proposals.preview') {
        previews.push(input.input as Record<string, unknown>);
        return {
          body: {
            treatment: 'ledger.general',
            subject: 'journal:general:NC-2',
            effect: null,
            blocking: false,
            issues: [],
            totals: [{ currency: 'RON', debit: '10000', credit: '10000', difference: '0' }],
          },
        };
      }
      return { body: { items: [], next: null, asOfSeq: 1 } };
    },
    {
      'capabilities.list': {
        capabilities: [
          'ledger.journal',
          'ledger.general.propose',
          'proposals.preview',
          'proposals.get',
          'accounts.list',
          'parties.list',
          'openItems.list',
        ].map((id) => ({ id })),
      },
      'evidence.list': {
        items: [
          {
            id: 'proof',
            filename: 'nota-sintetica.pdf',
            hash: 'a'.repeat(64),
            mediaType: 'application/pdf',
            size: 10,
          },
        ],
        next: null,
      },
      'accounts.list': {
        items: [account('401', 'Furnizori', 'payable'), account('628', 'Alte cheltuieli')],
        next: null,
      },
      'parties.list': {
        items: [party('party-a', 'Furnizor A SRL'), party('party-b', 'Furnizor B SRL')],
        next: null,
      },
      'openItems.list': { items: [], next: null },
    },
  );
  await page.goto('/contabilitate?company=company&view=registers&register=jurnal&entry=new');
  await expect(page.getByRole('heading', { level: 2, name: 'Notă contabilă nouă' })).toBeVisible();
  return previews;
}

/** Fills the entry's header and a first line on 628. */
async function header(page: Page) {
  await typeDate(page, 'Data', '17.11.2026');
  await page.getByRole('textbox', { name: 'Referință', exact: true }).fill('NC-2');
  await page.getByRole('textbox', { name: 'Explicație', exact: true }).fill('Servicii sintetice');
  await choose(page, 'Document justificativ', 'nota', /nota-sintetica\.pdf/);
  await choose(page, 'Cont, linia 1', '628');
  await cell(page, 'Debit', 1).fill('100,00');
}

test('a new position on a supplier line keeps the due date it shows, and the partner changed drops both', async ({
  page,
}) => {
  const proposed: Record<string, unknown>[] = [];
  const previews = await mockEntry(page, (operation, input) => {
    if (operation === 'ledger.general.propose') {
      proposed.push(input);
      return proposalOf();
    }
    return operation === 'proposals.get' ? proposalOf() : undefined;
  });
  await header(page);
  // Emptying one of the last two lines from the keyboard keeps the focus on that line.
  await page.getByRole('button', { name: 'Elimină linia 2', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(cell(page, 'Cont', 2)).toHaveValue('');
  await expect(cell(page, 'Cont', 2)).toBeFocused();
  await choose(page, 'Cont, linia 2', '401');
  await choose(page, 'Partener, linia 2', 'Furnizor A', /^Furnizor A SRL/);
  // Without an open position for the partner, the line opens a new one: a reference and a due
  // date, which is all the engine keeps of it.
  await expect(cell(page, 'Poziție', 2)).toHaveCount(0);
  await cell(page, 'Referință', 2).fill('FC-31');
  await typeDate(page, 'Scadență, linia 2', '30.11.2026');
  await cell(page, 'Credit', 2).fill('100,00');
  await expect
    .poll(() => previews.at(-1)?.newItems)
    .toEqual([{ ref: 'fc-31', partyId: 'party-a', dueDate: '2026-11-30' }]);
  // Another partner is another position: the reference and the due date are emptied on screen as
  // in what is sent, never kept on screen alone.
  await choose(page, 'Partener, linia 2', 'Furnizor B', /^Furnizor B SRL/);
  await expect(cell(page, 'Referință', 2)).toHaveValue('');
  await expect(dateField(page, 'Scadență, linia 2')).toHaveValue('');
  await cell(page, 'Referință', 2).fill('FC-32');
  await expect
    .poll(() => previews.at(-1)?.newItems)
    .toEqual([{ ref: 'fc-32', partyId: 'party-b' }]);
  await typeDate(page, 'Scadență, linia 2', '15.12.2026');
  await expect
    .poll(() => previews.at(-1)?.newItems)
    .toEqual([{ ref: 'fc-32', partyId: 'party-b', dueDate: '2026-12-15' }]);
  // A due date that does not exist is refused where it is typed, and nothing is proposed.
  const missing = page.getByText('Ziua scrisă nu există în calendar; verifică data.', {
    exact: true,
  });
  await dateField(page, 'Scadență, linia 2').fill('31.11.2026');
  await page.getByRole('button', { name: 'Pregătește înregistrarea', exact: true }).click();
  await expect(missing).toBeVisible();
  await expect(dateField(page, 'Scadență, linia 2')).toBeFocused();
  expect(proposed).toEqual([]);
  // Back to the first partner: another position, whose due date starts empty, the refused draft
  // included, so it no longer stands in the way.
  await choose(page, 'Partener, linia 2', 'Furnizor A', /^Furnizor A SRL/);
  await expect(dateField(page, 'Scadență, linia 2')).toHaveValue('');
  await expect(missing).toHaveCount(0);
  await cell(page, 'Referință', 2).fill('FC-33');
  await page.getByRole('button', { name: 'Pregătește înregistrarea', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('pregătită pentru verificare');
  expect(proposed).toHaveLength(1);
  expect(proposed[0]!.newItems).toEqual([{ ref: 'fc-33', partyId: 'party-a' }]);
});

test('a proposal prepared after the person left does not bring them back to it', async ({
  page,
}) => {
  const proposing = held();
  const proposed: unknown[] = [];
  await mockEntry(page, async (operation, input) => {
    if (operation !== 'ledger.general.propose') return undefined;
    proposed.push(input);
    await proposing.promise;
    return { id: 'proposal', status: 'proposed', version: 1 };
  });
  await header(page);
  await choose(page, 'Cont, linia 2', '628');
  await cell(page, 'Credit', 2).fill('100,00');
  await expect(entryTotals(page)).toContainText('Diferență 0,00 RON');
  await page.getByRole('button', { name: 'Pregătește înregistrarea', exact: true }).click();
  await expect.poll(() => proposed.length).toBe(1);
  await openSection(page, 'Acasă');
  proposing.release();
  await expect(page.getByRole('status')).toContainText('pregătită pentru verificare');
  await expect(page.getByRole('heading', { level: 1, name: 'Acasă', exact: true })).toBeVisible();
  await expect(page).not.toHaveURL(/entry=/);
});

test('on a phone, the date of an entry typed as digits alone shows its dots and is the date proposed', async ({
  page,
}, info) => {
  test.skip(info.project.name !== 'mobile', 'The numeric keypad of a phone has no dot key.');
  const proposed: Record<string, unknown>[] = [];
  const proposal = proposalOf();
  await mockEntry(page, (operation, input) => {
    if (operation === 'ledger.general.propose') {
      proposed.push(input);
      return proposal;
    }
    return operation === 'proposals.get' ? proposal : undefined;
  });
  const date = dateField(page, 'Data');
  await date.fill('');
  await date.pressSequentially('17112026');
  await expect(date).toHaveValue('17.11.2026');
  await page.getByRole('textbox', { name: 'Referință', exact: true }).fill('NC-2');
  await page.getByRole('textbox', { name: 'Explicație', exact: true }).fill('Servicii sintetice');
  await choose(page, 'Document justificativ', 'nota', /nota-sintetica\.pdf/);
  await choose(page, 'Cont, linia 1', '628');
  await cell(page, 'Debit', 1).fill('100,00');
  await choose(page, 'Cont, linia 2', '628');
  await cell(page, 'Credit', 2).fill('100,00');
  await expect(entryTotals(page)).toContainText('Diferență 0,00 RON');
  await page.getByRole('button', { name: 'Pregătește înregistrarea', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('pregătită pentru verificare');
  expect(proposed).toEqual([expect.objectContaining({ date: '2026-11-17' })]);
});
