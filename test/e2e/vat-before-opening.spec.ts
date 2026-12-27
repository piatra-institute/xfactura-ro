import type { Locator, Page } from '@playwright/test';
import type { Declaration } from '../../packages/xfactura-web/components/accounting/deadlines';
import type { ProposalView } from '../../packages/xfactura-api/source/engine/contracts';
import { invoiceXml } from '../../packages/xfactura-api/test/engine/fixtures/invoice';
import { capability, evidence } from './support/books';
import { signInWithCompany } from './support/session';
import { typeDate } from './support/shell';
import { expect, test } from './support/test';
import { openWorkRow } from './support/worklist';

/** Approves with every warning confirmed, and posts. */
async function post(page: Page, proposal: ProposalView) {
  const binding = {
    proposalId: proposal.id,
    version: proposal.version,
    effectHash: proposal.effectHash,
  };
  await capability(page, 'proposals.approve', {
    ...binding,
    acknowledge: proposal.issues
      .filter((issue) => issue.severity === 'ack')
      .map(({ code }) => code),
  });
  return capability<ProposalView>(page, 'ledger.post', binding);
}

/** Fills in the return filed then, where the finding that asks for it is shown. */
async function recordFiling(scope: Locator, receipt: string) {
  await scope
    .getByRole('button', { name: /^Declarație depusă în afara aplicației · decembrie 2025$/i })
    .click();
  await scope.getByLabel('Număr de înregistrare', { exact: true }).fill('INTERNT-2025-12');
  await typeDate(scope, 'Data depunerii', '23.01.2026');
  await scope
    .getByRole('combobox', { name: 'Document justificativ', exact: true })
    .selectOption({ label: receipt });
  await scope.getByLabel(/^TVA de plată/).fill('500');
  await scope.getByLabel(/^Suma negativă/).fill('0');
  await scope
    .getByRole('combobox', { name: 'S-a cerut rambursarea', exact: true })
    .selectOption({ label: 'Nu' });
  await scope
    .getByRole('combobox', {
      name: 'Toate operațiunile din decont sunt deja înregistrate în xFactura',
      exact: true,
    })
    .selectOption({ label: 'Nu' });
  await scope.getByRole('button', { name: 'Păstrează răspunsul', exact: true }).click();
}

test('an invoice of before the opening that no return declared reaches January, answered where each refusal is shown', async ({
  page,
}, info) => {
  const errors = await signInWithCompany(
    page,
    info,
    'accounting',
    `Decembrie ${info.project.name} SRL`,
    '18547290',
  );
  const proof = await evidence(page, 'recipisa-decembrie.pdf', 'Recipisă sintetică');
  for (const [axis, value] of Object.entries({
    'entity.form': 'srl',
    'vat.status': 'normal_vat',
    'vat.period': 'monthly',
    employer: 'no',
  }))
    await capability(page, 'profile.record', {
      axis,
      value,
      effectiveFrom: '2025-01-01',
      evidenceId: proof.id,
    });
  await capability(page, 'sales.seller.record', {
    details: {
      name: 'Decembrie Sintetic SRL',
      vatId: 'RO18547290',
      address: {
        lines: ['Str. Exemplului 10'],
        city: 'Galați',
        subdivision: 'RO-GL',
        country: 'RO',
      },
    },
  });
  const authority = await capability<{ id: string }>(page, 'parties.create', {
    kind: 'ro_public_institution',
    country: 'RO',
    name: 'ANAF',
  });
  await post(
    page,
    await capability<ProposalView>(page, 'ledger.general.propose', {
      date: '2026-01-01',
      purpose: 'opening',
      reference: 'DESCHIDERE',
      description: 'Solduri preluate',
      evidenceId: proof.id,
      lines: [
        { account: '5121', side: 'D', amount: '50000.00' },
        { account: '4423', side: 'C', amount: '500.00', newItem: 'vat' },
        { account: '1012', side: 'C', amount: '49500.00' },
      ],
      newItems: [{ ref: 'vat', partyId: authority.id, dueDate: '2026-01-26' }],
    }),
  );
  const file = await evidence(
    page,
    'S-1.xml',
    invoiceXml({
      direction: 'sale',
      company: '18547290',
      number: 'S-1',
      date: '2026-01-08',
      deliveryDate: '2025-12-20',
      net: '1000.00',
      tax: '210.00',
      gross: '1210.00',
    }),
    'application/xml',
  );
  const document = await capability<{ id: string }>(page, 'invoices.import', {
    evidenceId: file.id,
  });
  const booking = { documentId: document.id, account: '704' };
  const sale = await post(
    page,
    await capability<ProposalView>(page, 'invoices.recognize.propose', booking),
  );

  // January is refused with the document and the steps, and the return of December is recorded there.
  const company = new URL(page.url()).searchParams.get('company');
  await page.goto(
    `/contabilitate?company=${company}&view=deadlines&month=2026-01&return=D300%7C2026-01`,
  );
  const card = page.locator('[data-return="D300|2026-01"]');
  await card.getByLabel('Nume declarant', { exact: true }).fill('Popescu');
  await card.getByLabel('Prenume declarant', { exact: true }).fill('Ana');
  await card.getByLabel('Funcția declarantului', { exact: true }).fill('Administrator');
  await card.getByLabel('Cod CAEN', { exact: true }).fill('6201');
  await card.getByLabel('Bancă', { exact: true }).fill('Banca Exemplu');
  await card.getByLabel('Cont bancar', { exact: true }).fill('RO49AAAA1B31007593840000');
  const prepare = card.getByRole('button', { name: 'Pregătește declarația', exact: true });
  await prepare.click();
  const refusal = card.locator('.acc-filing-note').filter({ hasText: 'documentul nr. S-1' });
  await expect(refusal).toContainText('documentul nr. S-1 din 08.01.2026: TVA 210.00 lei');
  await expect(refusal).toContainText('Dacă nu:');
  await expect(page.locator('.acc-feedback', { hasText: 'Decontul' })).toHaveText(
    'Decontul pentru ianuarie 2026 nu s-a putut pregăti. Vedeți mai jos ce lipsește.',
  );
  // What a person reads: the refusal once, without its code, each case with its steps.
  const shown = (text: string | RegExp) => page.getByText(text).filter({ visible: true });
  await expect(shown('documentul nr. S-1 din 08.01.2026')).toHaveCount(1);
  await expect(shown(/\b[A-Z]{3,}_[A-Z_]+\b/)).toHaveCount(0);
  await expect(refusal.locator('.acc-finding .acc-error')).toHaveText(
    'Nu se știe soldul decontului pentru decembrie 2025: completați mai jos depunerea lui.',
  );
  await expect(refusal.getByRole('heading', { name: 'Dacă da:', exact: true })).toBeVisible();
  await expect(refusal.getByRole('heading', { name: 'Dacă nu:', exact: true })).toBeVisible();
  await expect(refusal.locator('.acc-finding > ol')).toHaveCount(2);
  // Nothing runs past the page or its box.
  expect(
    await page.evaluate(() => window.document.documentElement.scrollWidth <= window.innerWidth),
  ).toBe(true);
  const box = (await refusal.boundingBox())!;
  const button = (await refusal
    .getByRole('button', { name: /^Declarație depusă în afara aplicației/ })
    .boundingBox())!;
  expect(button.x + button.width).toBeLessThanOrEqual(box.x + box.width);
  await page.screenshot({ path: info.outputPath('december-refusal.png'), fullPage: true });
  await recordFiling(refusal, 'recipisa-decembrie.pdf');
  await expect(refusal.getByText('Răspunsul a fost păstrat.', { exact: true })).toBeVisible();

  // The storno asks whether December held the operation; answered beside it, it goes on.
  const storno = await capability<ProposalView>(page, 'ledger.reverse.propose', {
    entryId: sale.entry!.id,
    date: '2026-01-20',
    method: 'red',
    reason: 'TVA din decembrie nu era în decontul depus',
    evidenceId: proof.id,
  });
  expect(storno.status).toBe('blocked');
  await page.goto(`/contabilitate?company=${company}&view=review`);
  const row = page.locator(`[data-work-id$="proposal:${storno.id}"]`);
  const cause = page.locator('.acc-work-cause').filter({ has: row });
  if (await cause.count()) await openWorkRow(cause.first());
  await openWorkRow(row);
  const review = row.locator('.acc-review');
  await review.getByRole('button', { name: /^Operațiune și decont depus/ }).click();
  await review
    .getByRole('combobox', { name: 'Operațiunea este cuprinsă în decontul depus', exact: true })
    .selectOption({ label: 'Nu' });
  await review.getByRole('button', { name: 'Păstrează răspunsul', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Propunerea a fost evaluată din nou');
  const accepted = await capability<ProposalView>(page, 'proposals.get', { id: storno.id });
  expect(accepted.status).toBe('proposed');
  await post(page, accepted);
  await post(page, await capability<ProposalView>(page, 'invoices.recognize.propose', booking));

  // January now carries the invoice's VAT, once the person confirms it.
  await page.goto(
    `/contabilitate?company=${company}&view=deadlines&month=2026-01&return=D300%7C2026-01`,
  );
  await card.getByLabel('Nume declarant', { exact: true }).fill('Popescu');
  await card.getByLabel('Prenume declarant', { exact: true }).fill('Ana');
  await card.getByLabel('Funcția declarantului', { exact: true }).fill('Administrator');
  await card.getByLabel('Cod CAEN', { exact: true }).fill('6201');
  await card.getByLabel('Bancă', { exact: true }).fill('Banca Exemplu');
  await card.getByLabel('Cont bancar', { exact: true }).fill('RO49AAAA1B31007593840000');
  await prepare.click();
  await card.getByLabel(/^Am verificat operațiunile din perioade deja declarate/).check();
  await prepare.click();
  await expect(card.locator('[data-declaration-state="prepared"]')).toBeVisible();
  const { items } = await capability<{ items: Declaration[] }>(page, 'declarations.list');
  const january = items.find((item) => item.kind === 'D300' && item.period === '2026-01')!;
  const summary = JSON.parse(january.steps[0]!.detail!) as { balances: Record<string, number> };
  expect(summary.balances.R41_2).toBe(710);
  expect(errors).toEqual([]);
});
