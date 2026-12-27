import type { Page } from '@playwright/test';
import { expect, test } from './support/test';
import { writeFile } from 'node:fs/promises';
import { invoiceXml } from '../../packages/xfactura-api/test/engine/fixtures/invoice';
import { derivedId } from '../../packages/xfactura-core/src/hash';
import {
  approveAndPost,
  keep,
  openProposal,
  recordVatPayer,
  signInWithCompany,
} from './support/session';
import {
  chooseCompany,
  chooseOption,
  currentCompany,
  openSection,
  selectButton,
} from './support/shell';
import { choose, confirmReceived } from './support/entry';
import { held, mockWorklist, openWorkRow, workItem } from './support/worklist';
import type { WorkItem } from '../../packages/xfactura-web/components/accounting/work-model';

test('an unbooked document reaches approval and posting from the worklist', async ({
  page,
}, info) => {
  const observed: WorkItem[] = [];
  page.on('response', (response) => {
    if (response.url().endsWith('/capabilities/work.list') && response.ok())
      void response
        .json()
        .then((body: { items: WorkItem[] }) => {
          observed.push(...body.items);
        })
        .catch(() => {
          // Filter changes discard older responses; only completed bodies are diagnostic evidence.
        });
  });
  const errors = await signInWithCompany(
    page,
    info,
    'accounting',
    `Verificare ${info.project.name} SRL`,
  );
  await openSection(page, 'De verificat');
  await expect(page.locator('.acc-worklist')).toHaveAttribute('aria-busy', 'false');
  const more = page.getByRole('button', { name: 'Mai multe elemente', exact: true });
  for (let count = 0; count < 20 && (await more.isVisible()); count++) {
    await more.click();
    await expect(page.locator('.acc-worklist')).toHaveAttribute('aria-busy', 'false');
  }
  await expect(more).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('new-company-worklist.png'), fullPage: true });
  await keep(page, 'certificat-verificare.pdf', 'Certificat sintetic TVA');
  await recordVatPayer(page, 'certificat-verificare.pdf');
  await keep(page, 'LUCRU-1.xml', invoiceXml({ number: 'LUCRU-1' }), 'application/xml');
  await page
    .locator('tr', { hasText: 'LUCRU-1.xml' })
    .getByRole('button', { name: 'Factură e-Factura', exact: true })
    .click();
  await expect(page.getByRole('status')).toContainText('Documentul e-Factura a fost importat.');

  await openSection(page, 'De verificat');
  await chooseOption(page, 'Familie', 'Documente');
  await chooseOption(page, 'Severitate', 'Avertismente și blocante');
  await expect(page).toHaveURL(/family=documents/);
  await expect(page).toHaveURL(/severity=warn/);
  await page.reload();
  await expect(selectButton(page, 'Familie')).toContainText('Documente');
  await expect(selectButton(page, 'Severitate')).toContainText('Avertismente și blocante');
  const document = page.locator('[data-work-kind="document.unproposed"]', { hasText: 'LUCRU-1' });
  await expect(document).toBeVisible();
  await openWorkRow(document);
  await expect(document.getByText(/Așteaptă un agent/)).toBeVisible();
  await document.getByRole('link', { name: 'Deschide Documente', exact: true }).click();
  await page
    .getByRole('button', { name: 'Înregistrează Factură primită LUCRU-1', exact: true })
    .click();
  const booking = page.getByRole('form', { name: 'Înregistrarea Factură primită LUCRU-1' });
  await choose(booking, 'Cont de cheltuieli', '628');
  await booking.getByRole('button', { name: 'Pregătește înregistrarea', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('pregătită pentru verificare');

  const proposal = await openProposal(page);
  await expect(proposal.getByRole('link', { name: 'LUCRU-1.xml', exact: true })).toBeVisible();
  await expect(proposal.getByRole('heading', { name: 'Efectul exact', exact: true })).toBeVisible();
  // The effect is a dense table: the account code heads each row, amounts align right.
  const effect = proposal.getByRole('grid', { name: 'Efectul exact' });
  await expect(effect.getByRole('rowheader', { name: '628', exact: true })).toBeVisible();
  await expect(effect.getByRole('rowheader', { name: '4426', exact: true })).toHaveCSS(
    'white-space',
    'nowrap',
  );
  await expect(effect.getByRole('columnheader', { name: 'Debit', exact: true })).toHaveCSS(
    'text-align',
    'right',
  );
  await expect(proposal.getByRole('heading', { name: 'Factură', exact: true })).toHaveAttribute(
    'class',
    'acc-proposal-title',
  );
  await page.screenshot({ path: info.outputPath('invoice-review.png'), fullPage: true });
  // The effect's hash is the first of the technical details, before the effect's own fields.
  await expect(proposal.locator('.acc-technical code').first()).toHaveText(/^[a-f0-9]{64}$/);
  await confirmReceived(proposal, '2026-10-31');
  await approveAndPost(page);
  await expect(page.locator('[data-work-kind^="proposal."]')).toHaveCount(0);
  await chooseOption(page, 'Familie', 'Documente');
  await expect(document).toHaveCount(0);
  await expect(
    page.getByText('Niciun element pentru filtrele alese.', { exact: true }),
  ).toBeVisible();
  expect(errors).toEqual([]);
  // A cancelled request's response body may stay pending in Playwright. The diagnostic snapshot
  // includes completed reads; collecting it must not wait on requests the interface discarded.
  const snapshot = info.outputPath('engine-worklist.json');
  await writeFile(
    snapshot,
    JSON.stringify([...new Map(observed.map((item) => [item.id, item])).values()], null, 2),
  );
  await info.attach('engine-worklist.json', {
    path: snapshot,
    contentType: 'application/json',
  });
});

test('worklist pages prioritize people, explain access and require a dismissal reason', async ({
  page,
}, info) => {
  const agent = workItem('Extras de explicat', {
    kind: 'bank.unexplained',
    next: [
      {
        operation: 'proposals.propose',
        by: 'agent',
        allowed: true,
        complete: false,
        inputHint: { treatment: 'bank.settle', input: { movementId: 'movement' } },
      },
    ],
  });
  const denied = workItem('Plată cu acces restricționat', {
    next: [
      {
        operation: 'proposals.propose',
        by: 'agent',
        allowed: false,
        complete: false,
        inputHint: {},
        needs: ['payroll', 'personal', 'health'],
      },
    ],
  });
  const deniedPermission = workItem('Document fără drept de închidere', {
    next: [
      { operation: 'work.dispose', by: 'human', allowed: false, complete: false, inputHint: {} },
    ],
  });
  const decision = workItem('Document de clasat', {
    due: '2026-02-01',
    next: [
      {
        operation: 'work.dispose',
        by: 'human',
        allowed: true,
        complete: true,
        inputHint: {
          id: 'Document de clasat',
          fingerprint: 'a'.repeat(64),
          disposition: 'no_booking',
        },
      },
    ],
  });
  const action = workItem('Lună de închis', {
    kind: 'action.awaitingDecision',
    subject: { kind: 'action', id: 'close' },
    next: [
      {
        operation: 'actions.approve',
        by: 'human',
        allowed: true,
        complete: true,
        inputHint: { id: 'close', previewHash: 'b'.repeat(64) },
      },
    ],
  });
  const items = [denied, agent, decision, deniedPermission, action];
  const calls: { operation: string; input: Record<string, unknown>; key?: string }[] = [];
  let dismissed = false;
  let approved = false;
  await mockWorklist(page, (operation, input, key) => {
    calls.push({ operation, input, key });
    if (operation === 'work.list') {
      const next = input.after === 'page:2' ? 'page:3' : input.after ? null : 'page:2';
      const found =
        input.after === 'page:2'
          ? []
          : input.after === 'page:3'
            ? [action]
            : [denied, agent, decision, deniedPermission];
      return {
        body: {
          items: found.filter(
            (item) =>
              (!dismissed || item !== decision) &&
              (!approved || item !== action) &&
              (!input.kinds || (input.kinds as string[]).includes(item.kind)),
          ),
          next,
          asOfSeq: 1,
        },
      };
    }
    if (operation === 'work.get')
      return {
        body: {
          state: 'open',
          item: items.find((item) => item.id === input.id),
          disposition: null,
        },
      };
    if (operation === 'actions.get')
      return {
        body: {
          id: 'close',
          previewHash: 'b'.repeat(64),
          preview: {
            month: '2026-01',
            findings: [],
            balances: [{ account: '5121', closing: '1000.00' }],
          },
        },
      };
    if (operation === 'work.dispose') dismissed = true;
    if (operation === 'actions.approve') approved = true;
    return { body: {} };
  });
  await page.goto('/contabilitate?view=review');
  await expect(page.locator('.acc-work-title')).toHaveText([
    'Document de clasat',
    'Extras de explicat',
    'Plată cu acces restricționat',
    'Document fără drept de închidere',
  ]);
  await expect(
    page.getByRole('region', { name: 'De făcut de tine', exact: true }).locator('.acc-work-title'),
  ).toHaveText(['Document de clasat']);
  await expect(
    page.getByRole('region', { name: 'Așteaptă un agent', exact: true }).locator('.acc-work-title'),
  ).toHaveText(['Extras de explicat']);
  await expect(
    page.getByRole('region', { name: 'Necesită acces', exact: true }).locator('.acc-work-title'),
  ).toHaveText(['Plată cu acces restricționat', 'Document fără drept de închidere']);
  // A refused step says why in one line on its row, before the row is opened.
  await expect(
    page.getByText('Lipsește accesul la: date salariale, date personale, date de sănătate.'),
  ).toBeVisible();
  await expect(page.getByText('Lipsește permisiunea pentru „Închide cu motiv”.')).toBeVisible();
  const decisionRow = page.locator('.acc-work-row', { hasText: 'Document de clasat' });
  // Meta that has a value reads as dates and months; none of it is „nespecificat”.
  await expect(decisionRow.locator('.acc-work-facts')).toContainText('Termen 01.02.2026');
  await expect(decisionRow.locator('.acc-work-facts')).toContainText('ianuarie 2026');
  await expect(page.locator('.acc-work-row', { hasText: 'Extras de explicat' })).not.toContainText(
    'Termen',
  );
  await expect(page.getByText(/nespecificat/)).toHaveCount(0);
  await decisionRow.locator('.acc-work-toggle').focus();
  await page.keyboard.press('Enter');
  const dismiss = decisionRow.getByRole('button', { name: 'Închide cu motiv', exact: true });
  await dismiss.click();
  expect(calls.filter((call) => call.operation === 'work.dispose')).toHaveLength(0);
  await decisionRow.getByLabel('Motivul închiderii').fill('Nu necesită înregistrare contabilă.');
  await dismiss.click();
  await expect(decisionRow).toHaveCount(0);
  expect(calls.find((call) => call.operation === 'work.dispose')).toMatchObject({
    input: {
      id: decision.id,
      fingerprint: decision.fingerprint,
      disposition: 'no_booking',
      reason: 'Nu necesită înregistrare contabilă.',
    },
    key: expect.any(String),
  });
  await page.getByRole('button', { name: 'Mai multe elemente' }).click();
  await expect.poll(() => calls.some((call) => call.input.after === 'page:2')).toBe(true);
  await page.getByRole('button', { name: 'Mai multe elemente' }).click();
  const actionRow = page.locator('.acc-work-row', { hasText: 'Lună de închis' });
  // The row's own action opens the exact preview to approve.
  await actionRow.getByRole('button', { name: 'Aprobă', exact: true }).click();
  await expect(actionRow.getByRole('region')).toBeFocused();
  await expect(actionRow.getByText('1.000,00 RON', { exact: true })).toBeVisible();
  await actionRow.getByRole('button', { name: 'Aprobă această previzualizare' }).click();
  await expect(actionRow).toHaveCount(0);
  expect(calls.find((call) => call.operation === 'actions.approve')).toMatchObject({
    input: { id: 'close', previewHash: 'b'.repeat(64) },
    key: expect.any(String),
  });
  expect(calls.some((call) => call.operation === 'proposals.propose')).toBe(false);
  await chooseOption(page, 'Familie', 'Bancă');
  await expect(page.locator('.acc-work-title')).toHaveText(['Extras de explicat']);
  await chooseOption(page, 'Severitate', 'Doar blocante');
  await expect
    .poll(() =>
      calls.some((call) => call.operation === 'work.list' && call.input.severity === 'block'),
    )
    .toBe(true);
  await page.goBack();
  await expect(selectButton(page, 'Severitate')).toContainText('Toate');
  await expect(page.getByRole('link', { name: 'Adaugă documente' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.screenshot({ path: info.outputPath('worklist.png'), fullPage: true });
});

test('a stale approval reloads the exact version and acknowledgements before posting', async ({
  page,
}, info) => {
  let version = 1;
  let approved = false;
  let posted = false;
  const calls: { operation: string; input: Record<string, unknown> }[] = [];
  const hash = () => (version === 1 ? 'a' : 'b').repeat(64);
  const item = () =>
    workItem('proposal:one', {
      kind: approved ? 'proposal.approved' : 'proposal.awaitingApproval',
      subject: { kind: 'proposal', id: 'one' },
      message: 'Propunere de verificat',
      next: [
        {
          operation: approved ? 'ledger.post' : 'proposals.approve',
          by: approved ? 'agent' : 'human',
          allowed: true,
          complete: true,
          inputHint: { proposalId: 'one', version, effectHash: hash(), acknowledge: ['CHECK'] },
        },
      ],
    });
  await mockWorklist(page, (operation, input) => {
    calls.push({ operation, input });
    if (operation === 'work.list')
      return { body: { items: posted ? [] : [item()], next: null, asOfSeq: version } };
    if (operation === 'work.get')
      return {
        body: {
          state: posted ? 'resolved' : 'open',
          item: posted ? null : item(),
          disposition: null,
        },
      };
    if (operation === 'proposals.get')
      return {
        body: {
          id: 'one',
          treatment: 'ledger.general',
          subject: 'opening',
          status: approved ? 'approved' : 'proposed',
          version,
          effectHash: hash(),
          rules: { mode: 'preview', used: [] },
          issues: [
            { code: 'CHECK', severity: 'ack', message: 'Confirmă documentul justificativ.' },
          ],
          effect: {
            date: '2026-01-01',
            description: 'Sold inițial sintetic',
            lines: [
              { account: '5121', side: 'D', amount: '1000.00' },
              { account: '1012', side: 'C', amount: '1000.00' },
            ],
            taxEntries: [],
            explanation: { summary: 'Sold susținut de balanța de deschidere.' },
          },
          input: {},
        },
      };
    if (operation === 'proposals.approve' && version === 1) {
      version = 2;
      return {
        status: 409,
        body: {
          error: {
            code: 'STALE',
            message: 'Pozițiile citite de propunere s-au schimbat. Reîncărcați datele.',
          },
        },
      };
    }
    if (operation === 'proposals.approve') approved = true;
    if (operation === 'ledger.post') posted = true;
    return { body: {} };
  });
  await page.goto('/contabilitate?view=review');
  // The row's action opens the review of this exact version.
  await page.getByRole('button', { name: 'Aprobă', exact: true }).click();
  const approve = page.getByRole('button', { name: 'Aprobă această versiune', exact: true });
  await expect(approve).toBeDisabled();
  await page.getByRole('checkbox', { name: 'Confirmă documentul justificativ.' }).focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(
    page.getByRole('checkbox', { name: 'Confirmă documentul justificativ.' }),
  ).toBeFocused();
  await expect(page.locator('.acc-checklist label')).toHaveCSS('text-decoration-line', 'underline');
  // The review sits under its row's heading (h3), so its own title is an h4.
  await expect(page.getByRole('heading', { name: 'Notă contabilă', exact: true })).toHaveJSProperty(
    'tagName',
    'H4',
  );
  await expect(page.getByText('Sold inițial sintetic · 01.01.2026 · versiunea 1')).toBeVisible();
  await expect(
    page.getByRole('grid', { name: 'Efectul exact' }).getByRole('row', { name: /^5121/ }),
  ).toContainText('1.000,00 RON');
  await page.getByRole('checkbox', { name: 'Confirmă documentul justificativ.' }).check();
  await approve.click();
  await expect(page.locator('.accounting').getByRole('alert')).toContainText(
    'Pozițiile citite de propunere s-au schimbat.',
  );
  await expect(page.locator('.acc-review .acc-technical code').first()).toHaveText('b'.repeat(64));
  await expect(approve).toBeDisabled();
  expect(calls.filter((call) => call.operation === 'work.get').length).toBeGreaterThan(1);
  await page.getByRole('checkbox', { name: 'Confirmă documentul justificativ.' }).check();
  await page.screenshot({ path: info.outputPath('review.png'), fullPage: true });
  await approve.click();
  await page.getByRole('button', { name: 'Contabilizează', exact: true }).click();
  await expect(page.getByText('Nimic nu așteaptă verificare.', { exact: true })).toBeVisible();
  expect(
    calls.filter((call) => call.operation === 'proposals.approve').map((call) => call.input),
  ).toEqual([
    { proposalId: 'one', version: 1, effectHash: 'a'.repeat(64), acknowledge: ['CHECK'] },
    { proposalId: 'one', version: 2, effectHash: 'b'.repeat(64), acknowledge: ['CHECK'] },
  ]);
  expect(calls.find((call) => call.operation === 'ledger.post')?.input).toEqual({
    proposalId: 'one',
    version: 2,
    effectHash: 'b'.repeat(64),
  });
});

/** A proposal as `proposals.get` states it, its effect given in part. */
const reviewed = (
  id: string,
  effect: Record<string, unknown>,
  changes: Record<string, unknown> = {},
) => ({
  id,
  treatment: 'bank.settle',
  subject: `synthetic:${id}`,
  status: 'proposed',
  version: 1,
  effectHash: 'b'.repeat(64),
  rulesHash: 'c'.repeat(64),
  rules: { mode: 'posting', used: [] },
  issues: [],
  effect: {
    date: '2026-11-17',
    journalClass: 'general',
    journalCode: 'BANCA',
    description: 'Plată sintetică',
    lines: [],
    openItems: [],
    taxEntries: [],
    schedules: [],
    explanation: { summary: 'Synthetic payment.' },
    ...effect,
  },
  approval: null,
  entry: null,
  createdBy: 'person',
  agentId: null,
  check: null,
  basis: null,
  input: {},
  ...changes,
});

const supplier = 'party-supplier';
const supplierParty = { id: supplier, name: 'Furnizor Sintetic SRL', taxId: 'RO10000008' };
/** A position the effect settles, as the proposal names it in `effect.positions`. */
const position = (id: string, document: string | null, changes: Record<string, unknown> = {}) => ({
  id,
  kind: 'payable',
  controlAccount: '401',
  currency: 'EUR',
  normalSide: 'C',
  dueDate: '2026-11-30',
  balance: '-1000.00',
  balanceCurrency: '-200.00',
  party: supplierParty,
  document: document && {
    id: `document-${document}`,
    kind: 'invoice.received',
    number: document,
    date: '2026-11-01',
  },
  origin: {
    entryId: `entry-${id}`,
    journal: 'CUMPARARI',
    number: 3,
    date: '2026-11-02',
    reference: document,
  },
  ...changes,
});
/** A position the effect opens, as the proposal names it before posting. */
const created = (id: string, ref: string | null) => ({
  id,
  kind: 'payable',
  controlAccount: '462',
  currency: 'RON',
  normalSide: 'C',
  dueDate: '2026-12-31',
  party: supplierParty,
  document: null,
  origin: null,
  created: true,
  ref,
});
/** The reads that would only name a position or its partner, which the proposal already does. */
const namingReads = ['openItems.list', 'openItems.get', 'documents.get'];
const reviewCapabilities = {
  'capabilities.list': {
    capabilities: [
      'ledger.journal',
      'proposals.get',
      'proposals.approve',
      'ledger.post',
      'parties.get',
      'openItems.list',
      'documents.get',
    ].map((id) => ({ id })),
  },
};

test('a review names what the hash binds: the position each line settles or opens, its partner, the tax entry and the schedule', async ({
  page,
}) => {
  // The engine names a position the proposal opens by an id it derives, and the proposal's read
  // gives back the reference typed for it.
  const opened = derivedId('settle', 'openItem', 'avans-31');
  const effect = (regime: string) => ({
    lines: [
      {
        account: '401',
        side: 'D',
        amount: '1000.00',
        partyId: supplier,
        openItem: 'item-fc-1',
        currency: { code: 'EUR', amount: '200.00', rate: '5.0000', rateId: 'rate' },
      },
      {
        account: '5124',
        side: 'C',
        amount: '1000.00',
        currency: { code: 'EUR', amount: '200.00', rate: '5.0000', rateId: 'rate' },
      },
      {
        account: '4423',
        side: 'D',
        amount: '50.00',
        taxSettlement: { tax: 'VAT', period: '2026-10' },
      },
      { account: '462', side: 'C', amount: '300.00', partyId: supplier, openItem: opened },
    ],
    openItems: [
      {
        id: opened,
        kind: 'payable',
        controlAccount: '462',
        partyId: supplier,
        currency: 'RON',
        normalSide: 'C',
        mayReverse: false,
        dueDate: '2026-12-31',
      },
    ],
    taxEntries: [
      {
        key: 'vat',
        tax: 'VAT',
        code: 'S21',
        direction: 'input',
        base: '1000.00',
        amount: '210.00',
        deductible: '210.00',
        booked: '210.00',
        taxPoint: '2026-11-15',
        exigibility: '2026-11-17',
        taxPeriod: '2026-11',
        line: 0,
        attributes: { regime },
      },
    ],
    schedules: [
      {
        id: 'schedule',
        openItem: opened,
        version: 1,
        method: 'equal',
        rows: [
          { key: '2026-12', due: '2026-12-31', amount: '150.00', counterAccount: '471' },
          { key: '2027-01', due: '2027-01-31', amount: '150.00', counterAccount: '471' },
        ],
      },
    ],
    positions: {
      'item-fc-1': position('item-fc-1', 'FC-1'),
      [opened]: created(opened, 'avans-31'),
    },
  });
  const input = { newItems: [{ ref: 'avans-31', partyId: supplier, dueDate: '2026-12-31' }] };
  const proposals: Record<string, unknown> = {
    settle: reviewed('settle', effect('normal'), { input }),
    // The same effect but for one attribute of its tax entry, which no section names.
    special: reviewed('settle', effect('special'), { input }),
  };
  const approved: unknown[] = [];
  const calls: string[] = [];
  await mockWorklist(
    page,
    (operation, input) => {
      calls.push(operation);
      if (operation === 'proposals.get') return { body: proposals[String(input.id)] };
      if (operation === 'proposals.approve') approved.push(input);
      return { body: { items: [], next: null, asOfSeq: 1 } };
    },
    reviewCapabilities,
  );
  await page.goto('/contabilitate?company=company&view=registers&register=jurnal&entry=settle');
  const card = page.locator('.acc-review');
  const approve = card.getByRole('button', { name: 'Aprobă această versiune', exact: true });
  const row = (account: string) =>
    card
      .getByRole('grid', { name: 'Efectul exact' })
      .getByRole('row', { name: new RegExp(`^${account}`) });
  // The invoice a line settles, as the proposal names it: its number and date, the entry that
  // opened it and its due date, beside its partner.
  await expect(row('401')).toContainText(
    'FC-1 · 01.11.2026 · deschisă prin înregistrarea 3 din 02.11.2026 · scadentă 30.11.2026',
  );
  await expect(row('401')).toContainText('Furnizor Sintetic SRL');
  await expect(row('401')).toContainText('200,00 EUR · curs 5.0000');
  await expect(row('4423')).toContainText('Decontare TVA · octombrie 2026');
  // The position opened reads as the reference typed for it; the id the engine gave it does not
  // appear outside „Detalii tehnice”.
  await expect(row('462')).toContainText('Poziție nouă avans-31 · scadentă 31.12.2026');
  await expect(row('462')).toContainText('Furnizor Sintetic SRL');
  const technical = card.locator('.acc-technical');
  expect(await card.innerText()).not.toContain(opened);
  await expect(card.locator('.acc-review-tax')).toHaveText(
    'TVA deductibilă S21Bază 1.000,00 RON · TVA 210,00 RON · Deductibilă 210,00 RON · În cont 210,00 RON · Fapt generator 15.11.2026 · Exigibilitate 17.11.2026 · Perioadă noiembrie 2026 · Linia 1',
  );
  const schedule = card.locator('.acc-review-schedule');
  await expect(schedule.locator('.acc-review-schedule-title')).toHaveText(
    'Scadențe · Poziție nouă avans-31 · scadentă 31.12.2026 · Furnizor Sintetic SRL',
  );
  await expect(schedule.locator('.acc-review-schedule-facts')).toHaveText(
    'Metodă equal · Versiune 1',
  );
  await expect(schedule.locator('tbody tr')).toHaveText([
    'decembrie 202631.12.2026150,00 RON471',
    'ianuarie 202731.01.2027150,00 RON471',
  ]);
  await technical.getByText('Detalii tehnice', { exact: true }).click();
  await expect(technical).toContainText(opened);
  await expect(technical).toContainText('Atributeregimenormal');
  // What the proposal says of a position beyond its name is there too.
  await expect(technical).toContainText('Cod fiscalRO10000008');
  await expect(approve).toBeEnabled();
  await approve.click();
  await expect
    .poll(() => approved)
    .toEqual([{ proposalId: 'settle', version: 1, effectHash: 'b'.repeat(64), acknowledge: [] }]);

  // Another effect, different only where no section looks: the difference is under „Detalii
  // tehnice”.
  await page.goto('/contabilitate?company=company&view=registers&register=jurnal&entry=special');
  await expect(card.locator('.acc-review-tax')).toContainText('TVA deductibilă S21');
  await card.locator('.acc-technical').getByText('Detalii tehnice', { exact: true }).click();
  await expect(card.locator('.acc-technical')).toContainText('Atributeregimespecial');
  await expect(card.locator('.acc-technical')).not.toContainText('regimenormal');
  // Every position and partner came with the proposal: the card read none of them.
  expect(calls).toContain('proposals.get');
  expect(calls.filter((operation) => [...namingReads, 'parties.get'].includes(operation))).toEqual(
    [],
  );
});

test('a review keeps its effect table whole on either side of 1440 px, with the evidence beside it or above it, and stacks its heading and actions below 900 px', async ({
  page,
}, info) => {
  test.skip(info.project.name !== 'desktop', 'The widths are set on the desktop browser.');
  // A payment settling an invoice, beside a VAT settlement and a position it opens, with the
  // chart's names for the accounts and the invoice as evidence: ordinary data, a short partner
  // name and four-digit amounts.
  const effect = {
    lines: [
      { account: '401', side: 'D', amount: '6655.00', partyId: supplier, openItem: 'item-fc-1' },
      { account: '5124', side: 'C', amount: '6655.00' },
      {
        account: '4423',
        side: 'D',
        amount: '50.00',
        taxSettlement: { tax: 'VAT', period: '2026-10' },
      },
      { account: '462', side: 'C', amount: '300.00', partyId: supplier, openItem: 'item-avans' },
    ],
    positions: {
      'item-fc-1': position('item-fc-1', 'FC-1', {
        currency: 'RON',
        balance: '-6655.00',
        balanceCurrency: '-6655.00',
      }),
      'item-avans': created('item-avans', 'avans-31'),
    },
  };
  const accounts: Record<string, string> = {
    '401': 'Furnizori',
    '5124': 'Conturi la bănci în valută',
    '4423': 'TVA de plată',
    '462': 'Creditori diverși',
  };
  await mockWorklist(
    page,
    (operation, input) => {
      if (operation === 'proposals.get')
        return { body: reviewed('settle', effect, { input: { documentId: 'document-fc-1' } }) };
      if (operation === 'accounts.list') {
        const code = String(input.prefix);
        return { body: { items: [{ code, name: accounts[code] }], next: null } };
      }
      if (operation === 'documents.get')
        return {
          body: {
            number: 'FC-1',
            date: '2026-11-01',
            evidenceId: 'evidence-fc-1',
            currency: 'RON',
            totals: { net: '5500.00', tax: '1155.00', gross: '6655.00' },
          },
        };
      return { body: { items: [], next: null, asOfSeq: 1 } };
    },
    {
      'capabilities.list': {
        capabilities: [
          ...reviewCapabilities['capabilities.list'].capabilities,
          { id: 'accounts.list' },
        ],
      },
      'evidence.list': {
        items: [{ id: 'evidence-fc-1', filename: 'factura-fc-1-furnizor-sintetic-noiembrie.pdf' }],
        next: null,
      },
    },
  );
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/contabilitate?company=company&view=registers&register=jurnal&entry=settle');
  const card = page.locator('.acc-review');
  await expect(card.getByRole('row', { name: /^5124/ })).toContainText(
    'Conturi la bănci în valută',
  );
  await expect(card.getByRole('row', { name: /^462/ })).toContainText('Creditori diverși');
  await expect(card.locator('.acc-review-source')).toContainText('factura-fc-1');
  await expect(card.getByRole('button', { name: 'Aprobă această versiune' })).toBeEnabled();
  /** Where the card's parts sit at the viewport's current width. */
  const layout = () =>
    card.evaluate((card) => {
      const box = (selector: string) => card.querySelector(selector)!.getBoundingClientRect();
      const lines = (element: Element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
      };
      const [evidence, effect, whole] = [
        box('.acc-review-source'),
        box('.acc-review-effect'),
        card.getBoundingClientRect(),
      ];
      const frame = card.querySelector('.acc-review-effect .acc-table-frame')!;
      const partners = [...card.querySelectorAll('.acc-review-effect [role="gridcell"]')].filter(
        (cell) => cell.textContent === 'Furnizor Sintetic SRL',
      );
      const [title, status] = [...card.querySelector('.acc-review-heading')!.children].map((part) =>
        part.getBoundingClientRect(),
      );
      const actions = card.querySelector('.acc-actions')!;
      const [bar, first, last] = [
        actions,
        actions.firstElementChild!,
        actions.lastElementChild!,
      ].map((element) => element.getBoundingClientRect());
      return {
        evidence:
          evidence.top === effect.top && effect.left >= evidence.right
            ? 'beside'
            : effect.top >= evidence.bottom && Math.round(effect.width) === Math.round(whole.width)
              ? 'above'
              : 'elsewhere',
        tableScrolls: frame.scrollWidth > frame.clientWidth,
        partnerLines: partners.map(lines),
        heading: status!.top >= title!.bottom ? 'stacked' : 'one row',
        actions:
          Math.round(first!.left) === Math.round(bar!.left)
            ? 'start'
            : Math.round(last!.right) === Math.round(bar!.right)
              ? 'end'
              : 'elsewhere',
        pageScrolls: document.documentElement.scrollWidth > window.innerWidth,
      };
    });
  const atWidth = async (width: number) => {
    await page.setViewportSize({ width, height: 900 });
    return layout();
  };
  // From 1440 px the evidence sits beside the effect, which takes four fifths of the card: its
  // table does not scroll, and the partner's name takes at most two lines in each row naming it.
  const wide = await atWidth(1440);
  expect(wide).toMatchObject({
    evidence: 'beside',
    tableScrolls: false,
    heading: 'one row',
    actions: 'end',
    pageScrolls: false,
  });
  expect(wide.partnerLines).toHaveLength(2);
  expect(Math.max(...wide.partnerLines)).toBeLessThanOrEqual(2);
  // Just below, the evidence goes above the effect, which takes the card's width.
  const below = await atWidth(1439);
  expect(below).toMatchObject({ evidence: 'above', tableScrolls: false, pageScrolls: false });
  expect(below.partnerLines).toHaveLength(2);
  expect(Math.max(...below.partnerLines)).toBeLessThanOrEqual(2);
  // At 900 px the heading and the actions keep their wide arrangement; just below, the status
  // goes under the title and the actions to the start. The page never scrolls sideways: a table
  // too wide for a narrow card scrolls inside its frame.
  expect(await atWidth(900)).toMatchObject({
    evidence: 'above',
    heading: 'one row',
    actions: 'end',
    pageScrolls: false,
  });
  expect(await atWidth(899)).toMatchObject({
    evidence: 'above',
    heading: 'stacked',
    actions: 'start',
    pageScrolls: false,
  });
});

test('a review offers no decision on a position the proposal marks unavailable; a loan schedule names its lender; a reference reads as the proposal gives it', async ({
  page,
}) => {
  const loan = 'item-loan';
  const unnamed = derivedId('unnamed', 'openItem', 'secret');
  // A synthetic CNP in the reference typed for a position.
  const masked = derivedId('masked', 'openItem', 'avans 1900101000008');
  /** An effect that opens a position on 462 for the supplier, paid from the bank. */
  const opening = (id: string) => ({
    lines: [
      { account: '462', side: 'C', amount: '300.00', partyId: supplier, openItem: id },
      { account: '5121', side: 'D', amount: '300.00' },
    ],
    openItems: [
      {
        id,
        kind: 'payable',
        controlAccount: '462',
        partyId: supplier,
        currency: 'RON',
        normalSide: 'C',
        mayReverse: false,
        dueDate: '2026-12-31',
      },
    ],
  });
  // A payment of a position the proposal marks unavailable to this reader.
  const missing = {
    lines: [
      { account: '401', side: 'D', amount: '100.00', partyId: supplier, openItem: 'item-gone' },
      { account: '5121', side: 'C', amount: '100.00' },
    ],
    positions: { 'item-gone': { id: 'item-gone', unavailable: true } },
  };
  const proposals: Record<string, unknown> = {
    missing: reviewed('missing', missing),
    // The same, blocked for it: no decision, so nothing to say why it waits.
    blocked: reviewed('blocked', missing, {
      status: 'blocked',
      issues: [
        {
          code: 'OPEN_ITEM_ACCOUNT',
          severity: 'block',
          message: 'Poziția nu este pe contul liniei.',
          path: 'lines.0',
        },
      ],
    }),
    // A loan's schedule alone: no line names the lender; the proposal does.
    schedule: reviewed(
      'schedule',
      {
        description: 'Scadențarul împrumutului',
        schedules: [
          {
            id: 'schedule',
            openItem: loan,
            version: 3,
            method: 'annuity',
            rows: [{ key: '2026-12', due: '2026-12-31', amount: '1200.00', counterAccount: '666' }],
          },
        ],
        positions: {
          [loan]: position(loan, null, {
            kind: 'loan.payable',
            controlAccount: '1682',
            currency: 'RON',
            dueDate: null,
            party: { id: 'party-lender', name: 'Banca Sintetică SA', taxId: 'RO20000006' },
            origin: {
              entryId: 'entry-loan',
              journal: 'DIVERSE',
              number: 7,
              date: '2026-03-01',
              reference: null,
            },
          }),
        },
      },
      { treatment: 'loans.schedule' },
    ),
    // A position opened whose reference the proposal cannot recover: only its due date.
    unnamed: reviewed(
      'unnamed',
      { ...opening(unnamed), positions: { [unnamed]: created(unnamed, null) } },
      { input: null },
    ),
    // The proposal masks the CNP in the reference for this reader; the input keeps it whole.
    masked: reviewed(
      'masked',
      { ...opening(masked), positions: { [masked]: created(masked, 'avans *************') } },
      {
        treatment: 'ledger.general',
        input: {
          newItems: [{ ref: 'avans 1900101000008', partyId: supplier, dueDate: '2026-12-31' }],
        },
      },
    ),
  };
  // Receipts of two invoices one opening balance carried without documents: the proposal names
  // each by the ref typed for it, masked as it is for this reader.
  const typed = ['fc-12', 'fc-17-*************'];
  for (const [index, ref] of typed.entries()) {
    const id = `item-opening-${index}`;
    proposals[`opening-${index}`] = reviewed(`opening-${index}`, {
      lines: [
        { account: '5121', side: 'D', amount: '100.00' },
        { account: '4111', side: 'C', amount: '100.00', partyId: supplier, openItem: id },
      ],
      positions: {
        [id]: position(id, null, {
          kind: 'receivable',
          controlAccount: '4111',
          currency: 'RON',
          normalSide: 'D',
          dueDate: null,
          ref,
          origin: {
            entryId: 'entry-opening',
            journal: 'DESCHIDERE',
            number: 1,
            date: '2026-01-01',
            reference: 'SOLD-INITIAL',
          },
        }),
      },
    });
  }
  const calls: string[] = [];
  await mockWorklist(
    page,
    (operation, input) => {
      calls.push(operation);
      if (operation === 'proposals.get') return { body: proposals[String(input.id)] };
      if (operation === 'parties.get')
        return { body: { id: supplier, name: 'Furnizor Sintetic SRL' } };
      return { body: { items: [], next: null, asOfSeq: 1 } };
    },
    reviewCapabilities,
  );
  const card = page.locator('.acc-review');
  const approve = card.getByRole('button', { name: 'Aprobă această versiune', exact: true });
  await page.goto('/contabilitate?company=company&view=registers&register=jurnal&entry=missing');
  const settles = card.getByRole('row', { name: /^401/ });
  await expect(settles).toContainText('Poziție indisponibilă');
  // The line's own partner is still named: read, as the proposal names no position for it.
  await expect(settles).toContainText('Furnizor Sintetic SRL');
  // No read brings the position: the card says so where the decision would be, with no retry.
  await expect(card.locator('.acc-review-blocked')).toHaveText(
    'Nu aveți acces la una dintre pozițiile acestei propuneri.',
  );
  await expect(card.getByRole('button', { name: 'Reîncearcă' })).toHaveCount(0);
  await expect(approve).toBeDisabled();

  await page.goto('/contabilitate?company=company&view=registers&register=jurnal&entry=blocked');
  await expect(card).toContainText('Poziția nu este pe contul liniei.');
  await expect(card.getByRole('row', { name: /^401/ })).toContainText('Poziție indisponibilă');
  await expect(card.locator('.acc-review-blocked')).toHaveCount(0);
  await expect(approve).toHaveCount(0);

  await page.goto('/contabilitate?company=company&view=registers&register=jurnal&entry=schedule');
  await expect(card.locator('.acc-review-schedule-title')).toHaveText(
    'Scadențe · Deschisă prin înregistrarea 7 din 01.03.2026 · Banca Sintetică SA',
  );
  await expect(card.locator('.acc-review-schedule-facts')).toHaveText(
    'Metodă annuity · Versiune 3',
  );
  await expect(card.locator('.acc-review-schedule tbody tr')).toHaveText([
    'decembrie 202631.12.20261.200,00 RON666',
  ]);
  await expect(approve).toBeEnabled();

  await page.goto('/contabilitate?company=company&view=registers&register=jurnal&entry=unnamed');
  await expect(card.getByRole('row', { name: /^462/ })).toContainText(
    'Poziție nouă · scadentă 31.12.2026',
  );
  expect(await card.innerText()).not.toContain(unnamed);
  await expect(approve).toBeEnabled();

  await page.goto('/contabilitate?company=company&view=registers&register=jurnal&entry=masked');
  await expect(card.getByRole('row', { name: /^462/ })).toContainText(
    'Poziție nouă avans ************* · scadentă 31.12.2026',
  );
  await expect(approve).toBeEnabled();
  await card.locator('.acc-technical').getByText('Detalii tehnice', { exact: true }).click();
  expect(await card.innerText()).not.toContain('1900101000008');

  for (const [index, ref] of typed.entries()) {
    await page.goto(
      `/contabilitate?company=company&view=registers&register=jurnal&entry=opening-${index}`,
    );
    await expect(card.getByRole('row', { name: /^4111/ })).toContainText(
      `${ref} · deschisă prin înregistrarea 1 din 01.01.2026`,
    );
    await expect(approve).toBeEnabled();
  }
  expect(calls.filter((operation) => namingReads.includes(operation))).toEqual([]);
});

test('a review offers no decision while a line partner no position names is read, nor after its read fails, until it is read again', async ({
  page,
}) => {
  /** A payment of the supplier's invoice, with an exchange difference for the supplier and a
   * line of a partner no position names. */
  const payment = (id: string, partyId: string) =>
    reviewed(id, {
      lines: [
        { account: '401', side: 'D', amount: '1000.00', partyId: supplier, openItem: 'item-fc-1' },
        { account: '665', side: 'D', amount: '5.00', partyId: supplier },
        { account: '4111', side: 'C', amount: '1005.00', partyId },
      ],
      positions: { 'item-fc-1': position('item-fc-1', 'FC-1') },
    });
  const proposals: Record<string, unknown> = {
    held: payment('held', 'party-held'),
    failing: payment('failing', 'party-failing'),
  };
  const hold = held();
  let failing = true;
  const reads: string[] = [];
  await mockWorklist(
    page,
    async (operation, input) => {
      if (operation === 'proposals.get') return { body: proposals[String(input.id)] };
      if (operation === 'parties.get') {
        const id = String(input.partyId);
        reads.push(id);
        if (id === 'party-held') await hold.promise;
        if (id === 'party-failing' && failing)
          return { status: 500, body: { error: { code: 'INTERNAL', message: 'Eroare internă.' } } };
        return { body: { id, name: 'Client Sintetic SRL' } };
      }
      return { body: { items: [], next: null, asOfSeq: 1 } };
    },
    reviewCapabilities,
  );
  const card = page.locator('.acc-review');
  const approve = card.getByRole('button', { name: 'Aprobă această versiune', exact: true });
  const client = card.getByRole('row', { name: /^4111/ });
  await page.goto('/contabilitate?company=company&view=registers&register=jurnal&entry=held');
  await expect(card.getByRole('row', { name: /^665/ })).toContainText('Furnizor Sintetic SRL');
  await expect.poll(() => reads.includes('party-held')).toBe(true);
  // While the partner is read, no decision; nor any claim that something could not be read.
  await expect(approve).toBeDisabled();
  await expect(card.locator('.acc-review-blocked')).toHaveCount(0);
  hold.release();
  await expect(client).toContainText('Client Sintetic SRL');
  await expect(approve).toBeEnabled();

  await page.goto('/contabilitate?company=company&view=registers&register=jurnal&entry=failing');
  await expect(client).toContainText('Nu s-a putut citi partenerul.');
  await expect(approve).toBeDisabled();
  const hint = card.locator('.acc-review-blocked');
  await expect(hint).toHaveText('Decizia așteaptă detaliile care nu s-au putut citi. Reîncearcă');
  const failed = reads.length;
  failing = false;
  await hint.getByRole('button', { name: 'Reîncearcă' }).click();
  await expect(client).toContainText('Client Sintetic SRL');
  await expect(approve).toBeEnabled();
  await expect(hint).toHaveCount(0);
  expect(reads.slice(failed)).toContain('party-failing');
  // The supplier, whom a position names, was never read.
  expect([...new Set(reads)].sort()).toEqual(['party-failing', 'party-held']);
});

/** A proposal read again after the books changed, its new read held. */
async function staleReview(page: Page, capabilities: string[], documents = false) {
  const version = { current: 1, approvals: 0, parties: 0 };
  let reread: ReturnType<typeof held> | null = null;
  const proposal = () =>
    reviewed(
      'stale',
      {
        lines: [
          { account: '628', side: 'D', amount: '100.00', partyId: supplier },
          { account: '5121', side: 'C', amount: '100.00' },
        ],
      },
      { version: version.current, treatment: 'invoices.recognize' },
    );
  const release = () => reread?.release();
  await mockWorklist(
    page,
    async (operation) => {
      if (operation === 'proposals.get') {
        if (reread) await reread.promise;
        return { body: proposal() };
      }
      if (operation === 'parties.get') {
        version.parties += 1;
        return { body: { id: supplier, name: 'Furnizor Sintetic SRL' } };
      }
      if (operation === 'proposals.approve') {
        version.approvals += 1;
        if (version.approvals === 1) {
          // The books changed: the version is stale, and the next read is held.
          reread = held();
          version.current = 2;
          return {
            status: 409,
            body: { error: { code: 'STALE', message: 'Registrele s-au schimbat.' } },
          };
        }
        return { body: {} };
      }
      if (operation === 'documents.list' && documents)
        return {
          body: {
            items: [
              {
                id: 'document-1',
                kind: 'invoice.received',
                number: 'F-1',
                date: '2026-10-01',
                partyId: null,
                currency: 'RON',
                totals: { net: '100.00', tax: '21.00', gross: '121.00' },
                party: null,
                booked: false,
                entryId: null,
              },
            ],
            next: null,
          },
        };
      if (operation === 'invoices.recognize.propose') return { body: proposal() };
      return { body: { items: [], next: null, asOfSeq: 1 } };
    },
    {
      'capabilities.list': { capabilities: capabilities.map((id) => ({ id })) },
      'accounts.list': {
        items: [
          {
            code: '628',
            name: 'Alte cheltuieli',
            postable: true,
            controlKind: null,
            validFrom: '2015-01-01',
            validTo: null,
          },
        ],
        next: null,
      },
    },
  );
  return { version, release };
}

/** Approves a version the books have since changed, then waits until the card's references were
 * read again while the proposal itself is still being read: no decision is offered meanwhile. */
async function approveStale(
  page: Page,
  state: { version: { parties: number }; release: () => void },
) {
  const card = page.locator('.acc-review');
  const approve = card.getByRole('button', { name: 'Aprobă această versiune', exact: true });
  await expect(card).toContainText('versiunea 1');
  await expect(approve).toBeEnabled();
  const before = state.version.parties;
  await approve.click();
  await expect(page.locator('.accounting').getByRole('alert').first()).toContainText(
    'Registrele s-au schimbat.',
  );
  await expect.poll(() => state.version.parties).toBeGreaterThan(before);
  await expect(approve).toBeDisabled();
  await expect(card.getByRole('button', { name: 'Retrage', exact: true })).toBeDisabled();
  state.release();
  await expect(card).toContainText('versiunea 2');
  await expect(approve).toBeEnabled();
}

test('a proposal in the journal entry offers no decision while it is read again', async ({
  page,
}) => {
  const state = await staleReview(page, [
    'ledger.journal',
    'proposals.get',
    'proposals.approve',
    'proposals.withdraw',
    'parties.get',
  ]);
  await page.goto('/contabilitate?company=company&view=registers&register=jurnal&entry=stale');
  await approveStale(page, state);
});

test('a proposal in Documente offers no decision while it is read again', async ({ page }) => {
  const state = await staleReview(
    page,
    [
      'documents.list',
      'invoices.recognize.propose',
      'proposals.get',
      'proposals.approve',
      'proposals.withdraw',
      'parties.get',
      'accounts.list',
    ],
    true,
  );
  await page.goto('/contabilitate?company=company&view=documents');
  await page
    .getByRole('button', { name: 'Înregistrează Factură primită F-1', exact: true })
    .click();
  const booking = page.getByRole('form', { name: 'Înregistrarea Factură primită F-1' });
  await choose(booking, 'Cont de cheltuieli', '628');
  await booking.getByRole('button', { name: 'Pregătește înregistrarea', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('pregătită pentru verificare');
  await approveStale(page, state);
});

test('worklist loading, engine errors and empty state are explicit', async ({ page }) => {
  let release: () => void = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let fail = true;
  await mockWorklist(page, async (operation) => {
    if (operation === 'work.list') {
      await pending;
      return fail
        ? {
            status: 503,
            body: {
              error: {
                code: 'BUSY',
                message: 'Baza de date este ocupată. Reîncercați cu aceeași cheie.',
              },
            },
          }
        : { body: { items: [], next: null, asOfSeq: 1 } };
    }
    return { body: {} };
  });
  await page.goto('/contabilitate?view=review');
  await expect(page.getByText('Se încarcă lista…', { exact: true })).toBeVisible();
  release();
  await expect(page.locator('.accounting').getByRole('alert')).toHaveText(
    'Baza de date este ocupată. Reîncercați cu aceeași cheie.',
  );
  fail = false;
  await page.getByRole('button', { name: 'Reîncearcă' }).click();
  await expect(page.getByText('Nimic nu așteaptă verificare.', { exact: true })).toBeVisible();
});

test('browser history keeps the company and its worklist together', async ({ page }) => {
  const reads: string[] = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/capabilities/work.list')) reads.push(request.url());
  });
  await mockWorklist(page, () => ({ body: { items: [], next: null, asOfSeq: 1 } }));
  await page.route('**/api/accounting/v1/companies', (route) =>
    route.fulfill({
      json: [
        { id: 'company-a', name: 'Compania A SRL', cui: '12345678' },
        { id: 'company-b', name: 'Compania B SRL', cui: '87654321' },
      ],
    }),
  );
  await page.goto('/contabilitate?company=company-a&view=review');
  await expect(page.getByText('Nimic nu așteaptă verificare.')).toBeVisible();
  await openSection(page, 'Registre');
  await openSection(page, 'De verificat');
  // Each company is a link in the switcher: choosing one opens its Acasă as a new history entry.
  await chooseCompany(page, 'Compania B SRL');
  await expect(page).toHaveURL(/company=company-b/);
  await expect(page.getByRole('heading', { level: 1, name: 'Acasă', exact: true })).toBeVisible();
  await expect.poll(() => reads.length).toBeGreaterThan(0);
  await page.goBack();
  await expect(currentCompany(page)).toHaveText('Compania A SRL');
  await expect(page.getByText('Nimic nu așteaptă verificare.')).toBeVisible();
  await expect.poll(() => reads.at(-1)).toContain('/companies/company-a/');
  await page.goForward();
  await openSection(page, 'De verificat');
  await expect.poll(() => reads.at(-1)).toContain('/companies/company-b/');
  await page.goBack();
  await page.goBack();
  await expect(currentCompany(page)).toHaveText('Compania A SRL');
  await expect(
    page.getByRole('heading', { level: 1, name: 'De verificat', exact: true }),
  ).toBeVisible();
  await expect.poll(() => reads.at(-1)).toContain('/companies/company-a/');
});
