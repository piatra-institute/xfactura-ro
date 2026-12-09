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
import { choose } from './support/entry';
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
    'Registrele s-au schimbat.',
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
/** An existing position, as `openItems.list` states it. */
const position = (id: string, document: string | null, changes: Record<string, unknown> = {}) => ({
  id,
  kind: 'payable',
  account: '401',
  partyId: supplier,
  party: 'Furnizor Sintetic SRL',
  document,
  currency: 'EUR',
  balance: '1000.00',
  balanceCurrency: '200.00',
  dueDate: '2026-11-30',
  ...changes,
});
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
  // The engine names a position the proposal opens by an id it derives; the person typed its
  // reference, which the proposal's input keeps.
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
  });
  const input = { newItems: [{ ref: 'avans-31', partyId: supplier, dueDate: '2026-12-31' }] };
  const proposals: Record<string, unknown> = {
    settle: reviewed('settle', effect('normal'), { input }),
    // The same effect but for one attribute of its tax entry, which no section names.
    special: reviewed('settle', effect('special'), { input }),
  };
  const positions = held();
  const approved: unknown[] = [];
  await mockWorklist(
    page,
    async (operation, input) => {
      if (operation === 'proposals.get') return { body: proposals[String(input.id)] };
      if (operation === 'parties.get')
        return { body: { id: supplier, name: 'Furnizor Sintetic SRL' } };
      if (operation === 'openItems.list') {
        await positions.promise;
        return {
          body: {
            items: [position('item-fc-1', 'FC-1'), position('item-fc-2', 'FC-2')],
            next: null,
          },
        };
      }
      if (operation === 'proposals.approve') approved.push(input);
      return { body: { items: [], next: null, asOfSeq: 1 } };
    },
    reviewCapabilities,
  );
  await page.goto('/contabilitate?company=company&view=registers&register=jurnal&entry=settle');
  const card = page.locator('.acc-review');
  const approve = card.getByRole('button', { name: 'Aprobă această versiune', exact: true });
  // Until the positions the lines settle are read, the version cannot be approved.
  await expect(card.getByRole('grid', { name: 'Efectul exact' })).toBeVisible();
  await expect(approve).toBeDisabled();
  positions.release();
  const row = (account: string) =>
    card
      .getByRole('grid', { name: 'Efectul exact' })
      .getByRole('row', { name: new RegExp(`^${account}`) });
  await expect(row('401')).toContainText('FC-1 · scadentă 30.11.2026');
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
});

test('a review whose partner, position or document cannot be read offers no decision; a loan schedule names its lender', async ({
  page,
}) => {
  const loan = 'item-loan';
  const proposals: Record<string, unknown> = {
    // A payment of a position the engine no longer lists.
    missing: reviewed('missing', {
      lines: [
        { account: '401', side: 'D', amount: '100.00', partyId: supplier, openItem: 'item-gone' },
        { account: '5121', side: 'C', amount: '100.00' },
      ],
    }),
    // A loan's schedule alone: no line names the lender.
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
      },
      { treatment: 'loans.schedule' },
    ),
    // A position opened without a readable input: no reference to show, only its due date.
    unnamed: reviewed(
      'unnamed',
      {
        lines: [
          {
            account: '462',
            side: 'C',
            amount: '300.00',
            partyId: supplier,
            openItem: derivedId('unnamed', 'openItem', 'secret'),
          },
          { account: '5121', side: 'D', amount: '300.00' },
        ],
        openItems: [
          {
            id: derivedId('unnamed', 'openItem', 'secret'),
            kind: 'payable',
            controlAccount: '462',
            partyId: supplier,
            currency: 'RON',
            normalSide: 'C',
            mayReverse: false,
            dueDate: '2026-12-31',
          },
        ],
      },
      { input: null },
    ),
  };
  await mockWorklist(
    page,
    (operation, input) => {
      if (operation === 'proposals.get') return { body: proposals[String(input.id)] };
      if (operation === 'parties.get') {
        if (input.partyId === 'party-lender')
          return { body: { id: 'party-lender', name: 'Banca Sintetică SA' } };
        return { body: { id: supplier, name: 'Furnizor Sintetic SRL' } };
      }
      if (operation === 'openItems.list')
        return {
          body: {
            items: [
              position(loan, null, {
                kind: 'loan.payable',
                account: '1682',
                partyId: 'party-lender',
                party: 'Banca Sintetică SA',
                currency: 'RON',
                dueDate: null,
              }),
            ],
            next: null,
          },
        };
      return { body: { items: [], next: null, asOfSeq: 1 } };
    },
    reviewCapabilities,
  );
  const card = page.locator('.acc-review');
  const approve = card.getByRole('button', { name: 'Aprobă această versiune', exact: true });
  await page.goto('/contabilitate?company=company&view=registers&register=jurnal&entry=missing');
  await expect(card.getByRole('row', { name: /^401/ })).toContainText('Nu s-a putut citi poziția.');
  await expect(card).toContainText('Decizia așteaptă detaliile care nu s-au putut citi.');
  await expect(approve).toBeDisabled();

  await page.goto('/contabilitate?company=company&view=registers&register=jurnal&entry=schedule');
  await expect(card.locator('.acc-review-schedule-title')).toHaveText(
    'Scadențe · Fără număr · Banca Sintetică SA',
  );
  await expect(card.locator('.acc-review-schedule-facts')).toHaveText(
    'Metodă annuity · Versiune 3',
  );
  await expect(approve).toBeEnabled();

  await page.goto('/contabilitate?company=company&view=registers&register=jurnal&entry=unnamed');
  await expect(card.getByRole('row', { name: /^462/ })).toContainText(
    'Poziție nouă · scadentă 31.12.2026',
  );
  expect(await card.innerText()).not.toContain(derivedId('unnamed', 'openItem', 'secret'));
  await expect(approve).toBeEnabled();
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
