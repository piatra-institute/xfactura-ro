import type { Locator, Page } from '@playwright/test';
import { e2eClock } from '../../playwright.config';
import type { ProposalView } from '../../packages/xfactura-api/source/engine/contracts';
import { invoiceXml } from '../../packages/xfactura-api/test/engine/fixtures/invoice';
import { capability, evidence } from './support/books';
import { approveInPlace, choose, select } from './support/entry';
import { signInWithCompany } from './support/session';
import { currentCompany, openSection, openTab, typeDate } from './support/shell';
import { expect, test } from './support/test';
import { held } from './support/worklist';

const cui = '18547290';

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

/**
 * A company registered for VAT by the month, with a document to cite and ANAF as a partner. The
 * engine proposes the settlement of a month that ended by itself, at a moment no test chooses: its
 * automation is paused from the start, and resumed where a test is about it.
 */
async function vatCompany(page: Page, from: string) {
  await capability(page, 'automation.pause', {
    scope: 'company',
    reason: 'Propunerile se pregătesc în test.',
  });
  const proof = await evidence(page, 'dovada.pdf', 'Document sintetic');
  for (const [axis, value] of Object.entries({
    'entity.form': 'srl',
    'vat.status': 'normal_vat',
    'vat.period': 'monthly',
    employer: 'no',
  }))
    await capability(page, 'profile.record', {
      axis,
      value,
      effectiveFrom: from,
      evidenceId: proof.id,
    });
  const authority = await capability<{ id: string }>(page, 'parties.create', {
    kind: 'ro_public_institution',
    country: 'RO',
    name: 'ANAF',
  });
  return { proof, authority };
}

/** A sale of 1000 lei and 210 lei VAT, posted. */
async function sale(page: Page, number: string, date: string, deliveryDate?: string) {
  const file = await evidence(
    page,
    `${number}.xml`,
    invoiceXml({
      direction: 'sale',
      company: cui,
      number,
      date,
      deliveryDate,
      net: '1000.00',
      tax: '210.00',
      gross: '1210.00',
    }),
    'application/xml',
  );
  const document = await capability<{ id: string }>(page, 'invoices.import', {
    evidenceId: file.id,
  });
  return post(
    page,
    await capability<ProposalView>(page, 'invoices.recognize.propose', {
      documentId: document.id,
      account: '704',
    }),
  );
}

/** August's VAT, settled by a person, so that the books owe tax to ANAF. The engine settles a month
 * by itself only with an institution they owe tax to, or one a person said is ANAF: until then it
 * asks and proposes nothing. */
async function augustSettled(page: Page, authorityId: string, evidenceId: string) {
  await sale(page, 'V-0', '2026-08-10');
  await post(
    page,
    await capability<ProposalView>(page, 'vat.settle.propose', {
      period: '2026-08',
      date: '2026-08-31',
      authorityId,
      evidenceId,
    }),
  );
}

/** A bank fee of 40 lei, posted by a general entry. */
const fee = async (page: Page, evidenceId: string) =>
  post(
    page,
    await capability<ProposalView>(page, 'ledger.general.propose', {
      date: '2026-11-03',
      purpose: 'general',
      reference: 'NC-1',
      description: 'Comision bancar',
      evidenceId,
      lines: [
        { account: '627', side: 'D', amount: '40.00' },
        { account: '5311', side: 'C', amount: '40.00' },
      ],
    }),
  );

const settlementOf = (page: Page, month: string) =>
  page.getByRole('region', { name: `Regularizare TVA · ${month}`, exact: true });

const noOverflow = async (page: Page) =>
  expect(
    await page.evaluate(() => window.document.documentElement.scrollWidth <= window.innerWidth),
  ).toBe(true);

/** The codes of the engine stay under „Detalii tehnice”. */
const noCodes = (scope: Locator) =>
  expect(scope.getByText(/\b[A-Z]{3,}_[A-Z_]+\b/).filter({ visible: true })).toHaveCount(0);

test('a month’s VAT is settled from its D300’s card, after a refusal that says why', async ({
  page,
}, info) => {
  const errors = await signInWithCompany(
    page,
    info,
    'accounting',
    `Regularizare ${info.project.name} SRL`,
    cui,
  );
  await vatCompany(page, '2026-01-01');
  await sale(page, 'V-1', '2026-10-05');
  const company = new URL(page.url()).searchParams.get('company');
  const card = `/contabilitate?company=${company}&view=deadlines&month=2026-10&return=D300%7C2026-10`;
  await page.goto(card);
  const settlement = page
    .locator('[data-return="D300|2026-10"]')
    .getByRole('region', { name: 'Regularizare TVA · octombrie 2026', exact: true });
  await expect(settlement).toContainText('Nu există o regularizare a TVA pentru octombrie 2026.');
  const start = settlement.getByRole('button', { name: 'Regularizează TVA', exact: true });
  await start.click();
  const form = settlement.getByRole('form', { name: 'Regularizare TVA', exact: true });
  await expect(form.getByRole('button', { name: /Organul fiscal$/ })).toContainText('ANAF');
  await choose(form, 'Document justificativ', 'dovada');

  // Before the month ends the engine refuses it, and nothing is proposed.
  await typeDate(form, 'Data înregistrării', '17.10.2026');
  const prepare = form.getByRole('button', { name: 'Pregătește regularizarea', exact: true });
  await prepare.click();
  await expect(settlement.getByRole('alert')).toContainText(
    'Regularizarea se face după încheierea perioadei (31.10.2026).',
  );
  await noCodes(settlement);
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath('settlement-refused.png'), fullPage: true });
  const proposals = () =>
    capability<{ items: ProposalView[] }>(page, 'proposals.list', {
      subject: 'vat.settle:2026-10:',
    });
  expect((await proposals()).items).toEqual([]);

  // On the month's last day it is prepared, reviewed and posted in the same place.
  // What was said of the date goes away with it.
  await typeDate(form, 'Data înregistrării', '31.10.2026');
  await expect(settlement.getByRole('alert')).toHaveCount(0);
  await prepare.click();
  const review = settlement.locator('.acc-proposal');
  await expect(review).toContainText('4427');
  await expect(review).toContainText('4423');
  await expect(review).toContainText('Regularizare TVA octombrie 2026 · 31.10.2026');
  await expect(form).toHaveCount(0);
  await expect(
    settlement.getByRole('heading', { name: 'Regularizare TVA', exact: true }),
  ).toHaveCount(1);
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath('settlement-proposed.png'), fullPage: true });
  await approveInPlace(settlement);

  // Already closed: the entry is named and nothing more is offered.
  await expect(settlement).toContainText(
    /TVA pentru octombrie 2026 este regularizată prin înregistrarea \d+ din 31\.10\.2026\./,
  );
  await expect(start).toHaveCount(0);
  await page.reload();
  await expect(settlement).toContainText('este regularizată prin');
  await expect(settlement).toHaveAttribute('aria-busy', 'false');
  await expect(start).toHaveCount(0);

  // VAT booked in the month after that is settled by another round.
  await sale(page, 'V-2', '2026-10-20');
  await page.reload();
  await expect(settlement).toContainText('În această perioadă a rămas TVA neregularizată.');
  await expect(start).toBeVisible();

  // The entry's own sheet is one link away.
  await settlement.getByRole('link', { name: /^înregistrarea \d+ din 31\.10\.2026$/ }).click();
  await expect(page).toHaveURL(/registerEntry=/);
  await expect(page.getByRole('region', { name: 'Stornare', exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test('the settlement the engine proposed while the form was open takes the form’s place', async ({
  page,
}, info) => {
  const errors = await signInWithCompany(
    page,
    info,
    'accounting',
    `Propusă între timp ${info.project.name} SRL`,
    cui,
  );
  const { proof, authority } = await vatCompany(page, '2026-01-01');
  await augustSettled(page, authority.id, proof.id);
  await sale(page, 'V-1', '2026-09-10');
  const company = new URL(page.url()).searchParams.get('company');
  await page.goto(
    `/contabilitate?company=${company}&view=deadlines&month=2026-09&return=D300%7C2026-09`,
  );
  const settlement = settlementOf(page, 'septembrie 2026');
  const start = settlement.getByRole('button', { name: 'Regularizează TVA', exact: true });
  await start.click();
  const form = settlement.getByRole('form', { name: 'Regularizare TVA', exact: true });
  await choose(form, 'Document justificativ', 'dovada');

  // The person's request waits while the engine prepares the same settlement.
  const asking = held();
  await page.route('**/capabilities/proposals.preview', async (route) => {
    await asking.promise;
    await route.continue();
  });
  const asked = page.waitForRequest('**/capabilities/proposals.preview');
  await form.getByRole('button', { name: 'Pregătește regularizarea', exact: true }).click();
  await asked;
  await capability(page, 'automation.resume', {
    scope: 'company',
    reason: 'Propunerile se pregătesc automat.',
  });
  // The run is over when it answers: the settlement waits for nothing, whichever run proposed it.
  const { waiting } = await capability<{ waiting: { subject: string; reasons: string[] }[] }>(
    page,
    'books.prepare',
  );
  expect(waiting.filter(({ subject }) => subject.startsWith('vat.settle:'))).toEqual([]);
  const proposals = async () =>
    (
      await capability<{ items: ProposalView[] }>(page, 'proposals.list', {
        subject: 'vat.settle:2026-09:',
      })
    ).items.map(({ status }) => status);
  await expect.poll(proposals).toEqual(['proposed']);
  asking.release();

  // The one proposal of the period is there to be reviewed, and no second one is offered.
  const review = settlement.locator('.acc-proposal');
  await expect(review).toHaveCount(1);
  await expect(review).toContainText('Propusă automat de xFactura');
  await expect(review).toContainText('4423');
  await expect(
    review.getByRole('button', { name: 'Aprobă această versiune', exact: true }),
  ).toBeVisible();
  await expect(form).toHaveCount(0);
  await expect(start).toHaveCount(0);
  await noOverflow(page);
  expect(await proposals()).toEqual(['proposed']);
  expect(errors).toEqual([]);
});

test('an entry is reversed from its sheet, and then links to its storno', async ({
  page,
}, info) => {
  const errors = await signInWithCompany(
    page,
    info,
    'accounting',
    `Stornare ${info.project.name} SRL`,
    cui,
  );
  const { proof } = await vatCompany(page, '2026-01-01');
  const booked = await fee(page, proof.id);
  const company = new URL(page.url()).searchParams.get('company');
  const sheet = (entryId: string) =>
    `/contabilitate?company=${company}&view=registers&registerEntry=${entryId}`;
  await page.goto(sheet(booked.entry!.id));
  const reversal = page.getByRole('region', { name: 'Stornare', exact: true });
  const start = reversal.getByRole('button', { name: 'Stornează înregistrarea', exact: true });
  await start.click();
  const form = reversal.getByRole('form', { name: 'Stornare', exact: true });
  await expect(form.getByRole('button', { name: /Metoda de stornare$/ })).toContainText(
    'Conform politicii contabile',
  );
  const prepare = form.getByRole('button', { name: 'Pregătește stornarea', exact: true });
  await prepare.click();
  // Each problem is said at its field, the first one takes the focus, and it goes away with the
  // correction of that field alone.
  const reason = form.getByRole('textbox', { name: 'Motivul stornării', exact: true });
  const document = form.getByRole('combobox', { name: 'Document justificativ', exact: true });
  const tooShort = 'Scrieți motivul stornării, în cel puțin 10 caractere.';
  await expect(reason).toBeFocused();
  await expect(reason).toHaveAccessibleDescription(tooShort);
  await expect(document).toHaveAccessibleDescription('Alegeți documentul justificativ.');
  await reason.fill('Comision înregistrat de două ori');
  await expect(form.getByText(tooShort, { exact: true })).toHaveCount(0);
  await expect(document).toHaveAccessibleDescription('Alegeți documentul justificativ.');
  await select(form, 'Metoda de stornare', 'Stornare în roșu');
  await choose(form, 'Document justificativ', 'dovada');
  await expect(form.getByText('Alegeți documentul justificativ.', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { level: 2 })).toContainText('· 03.11.2026');
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath('reversal-form.png'), fullPage: true });
  await prepare.click();
  await expect(reversal.locator('.acc-proposal')).toContainText('627');
  await noOverflow(page);
  await approveInPlace(reversal);

  // Already reversed: no button, and each entry links to the other.
  await expect(reversal).toContainText(/Înregistrarea a fost stornată prin înregistrarea \d+/);
  await expect(start).toHaveCount(0);
  await reversal.getByRole('link').click();
  await expect(reversal).toContainText(/Aceasta este o stornare: anulează înregistrarea \d+/);
  await expect(start).toHaveCount(0);
  await reversal.getByRole('link').click();
  await expect(page).toHaveURL(new RegExp(`registerEntry=${booked.entry!.id}`));
  expect(errors).toEqual([]);
});

test('a reversal the engine blocks is answered beside the refusal, then prepared', async ({
  page,
}, info) => {
  const errors = await signInWithCompany(
    page,
    info,
    'accounting',
    `Stornare blocată ${info.project.name} SRL`,
    cui,
  );
  const { proof, authority } = await vatCompany(page, '2025-01-01');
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
  const booked = await sale(page, 'S-1', '2026-01-08', '2025-12-20');
  const company = new URL(page.url()).searchParams.get('company');
  await page.goto(
    `/contabilitate?company=${company}&view=registers&registerEntry=${booked.entry!.id}`,
  );
  const reversal = page.getByRole('region', { name: 'Stornare', exact: true });
  await reversal.getByRole('button', { name: 'Stornează înregistrarea', exact: true }).click();
  const form = reversal.getByRole('form', { name: 'Stornare', exact: true });
  await typeDate(form, 'Data stornării', '20.01.2026');
  await select(form, 'Metoda de stornare', 'Stornare în roșu');
  await form
    .getByRole('textbox', { name: 'Motivul stornării', exact: true })
    .fill('TVA din decembrie nu era în decontul depus');
  await choose(form, 'Document justificativ', 'dovada');
  await form.getByRole('button', { name: 'Pregătește stornarea', exact: true }).click();

  // The return of December, filed before the books came here, is recorded in place.
  const refusal = reversal.locator('.acc-filing-note');
  await expect(refusal.getByRole('alert')).toContainText('decembrie 2025');
  await noCodes(refusal);
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath('reversal-refused.png'), fullPage: true });
  await refusal
    .getByRole('button', { name: /^Declarație depusă în afara aplicației · decembrie 2025$/i })
    .click();
  await refusal.getByLabel('Număr de înregistrare', { exact: true }).fill('INTERNT-2025-12');
  await typeDate(refusal, 'Data depunerii', '23.01.2026');
  await refusal
    .getByRole('combobox', { name: 'Document justificativ', exact: true })
    .selectOption({ label: 'dovada.pdf' });
  await refusal.getByLabel(/^TVA de plată/).fill('500');
  await refusal.getByLabel(/^Suma negativă/).fill('0');
  await refusal
    .getByRole('combobox', { name: 'S-a cerut rambursarea', exact: true })
    .selectOption({ label: 'Nu' });
  await refusal
    .getByRole('combobox', {
      name: 'Toate operațiunile din decont sunt deja înregistrate în xFactura',
      exact: true,
    })
    .selectOption({ label: 'Nu' });
  await refusal.getByRole('button', { name: 'Păstrează răspunsul', exact: true }).click();

  // The request goes on by itself, to the next question, with what the person typed kept.
  await refusal.getByRole('button', { name: /^Operațiune și decont depus/ }).click();
  await expect(form.getByRole('textbox', { name: 'Motivul stornării', exact: true })).toHaveValue(
    'TVA din decembrie nu era în decontul depus',
  );
  await refusal
    .getByRole('combobox', { name: 'Operațiunea este cuprinsă în decontul depus', exact: true })
    .selectOption({ label: 'Nu' });
  // The reason written while the answer is being kept is the one sent.
  const answering = held();
  await page.route('**/capabilities/questions.answer', async (route) => {
    await answering.promise;
    await route.continue();
  });
  await refusal.getByRole('button', { name: 'Păstrează răspunsul', exact: true }).click();
  await form
    .getByRole('textbox', { name: 'Motivul stornării', exact: true })
    .fill('Decontul din decembrie nu a cuprins factura');
  answering.release();
  // The question leaves the page with its answer; the person writing in the form stays there.
  await expect
    .poll(() => page.evaluate(() => window.document.activeElement === window.document.body))
    .toBe(false);
  await expect(reversal.locator('.acc-proposal')).toContainText('4427');
  await expect(reversal.locator('.acc-proposal')).toContainText(
    'Decontul din decembrie nu a cuprins factura',
  );
  await expect(form).toHaveCount(0);
  const { items } = await capability<{ items: ProposalView[] }>(page, 'proposals.list', {
    subject: `reverse:${booked.entry!.id}`,
  });
  expect(items.map(({ status }) => status)).toEqual(['proposed']);
  expect(errors).toEqual([]);
});

test('the month’s close check and a refused D300 lead to the settlement of the period', async ({
  page,
}, info) => {
  const errors = await signInWithCompany(
    page,
    info,
    'accounting',
    `Legături TVA ${info.project.name} SRL`,
    cui,
  );
  const { proof } = await vatCompany(page, '2026-01-01');
  await capability(page, 'sales.seller.record', {
    details: {
      name: 'Legături Sintetice SRL',
      vatId: `RO${cui}`,
      address: {
        lines: ['Str. Exemplului 10'],
        city: 'Galați',
        subdivision: 'RO-GL',
        country: 'RO',
      },
    },
  });
  await sale(page, 'V-1', '2026-09-10');
  const company = new URL(page.url()).searchParams.get('company');
  const settlement = settlementOf(page, 'septembrie 2026');
  const link = (scope: Page | Locator) =>
    scope.getByRole('link', { name: 'Regularizare TVA · septembrie 2026', exact: true });
  const start = settlement.getByRole('button', { name: 'Regularizează TVA', exact: true });

  // The check of the month names the period not settled.
  await openSection(page, 'Setări');
  await openTab(page, 'Exerciții și luni');
  await page.getByRole('button', { name: 'Verifică luna septembrie 2026', exact: true }).click();
  await link(page).click();
  await expect(page).toHaveURL(/return=D300(%7C|\|)2026-09/);
  await expect(start).toBeVisible();

  // September filed elsewhere and not settled here: October's return waits for it.
  const asked = await capability<{ id: string }>(page, 'questions.ask', {
    kind: 'obligation.filed',
    subject: { kind: 'obligation', id: 'D300/2026-09' },
    params: { kind: 'D300', period: '2026-09' },
  });
  await capability(page, 'questions.answer', {
    questionId: asked.id,
    value: {
      registrationNumber: 'INTERNT-2026-09',
      submittedOn: '2026-10-20',
      evidenceId: proof.id,
      payable: 210,
      negative: 0,
      refundRequested: false,
      booksComplete: true,
    },
  });
  await page.goto(
    `/contabilitate?company=${company}&view=deadlines&month=2026-10&return=D300%7C2026-10`,
  );
  const card = page.locator('[data-return="D300|2026-10"]');
  await card.getByLabel('Nume declarant', { exact: true }).fill('Popescu');
  await card.getByLabel('Prenume declarant', { exact: true }).fill('Ana');
  await card.getByLabel('Funcția declarantului', { exact: true }).fill('Administrator');
  await card.getByLabel('Cod CAEN', { exact: true }).fill('6201');
  await card.getByLabel('Bancă', { exact: true }).fill('Banca Exemplu');
  await card.getByLabel('Cont bancar', { exact: true }).fill('RO49AAAA1B31007593840000');
  await card.getByRole('button', { name: 'Pregătește declarația', exact: true }).click();
  await expect(card.locator('.acc-filing-note')).toContainText(
    'TVA din septembrie 2026 este declarată, dar nu este regularizată',
  );
  await link(card).click();
  await expect(page).toHaveURL(/return=D300(%7C|\|)2026-09/);
  await expect(start).toBeVisible();
  expect(errors).toEqual([]);
});

test('with two people required the proposer cannot approve, and a viewer is offered neither step', async ({
  page,
  browser,
}, info) => {
  const name = `Două persoane ${info.project.name} SRL`;
  const errors = await signInWithCompany(page, info, 'accounting', name, cui);
  const { proof, authority } = await vatCompany(page, '2026-01-01');
  await augustSettled(page, authority.id, proof.id);
  await sale(page, 'V-1', '2026-09-10');
  const october = await sale(page, 'V-2', '2026-10-05');
  const booked = await fee(page, proof.id);
  // From here on, whoever prepares does not approve.
  await capability(page, 'profile.record', {
    axis: 'controls.segregation',
    value: 'on',
    effectiveFrom: '2026-11-01',
    evidenceId: proof.id,
  });
  const company = new URL(page.url()).searchParams.get('company');
  const card = (period: string) =>
    `/contabilitate?company=${company}&view=deadlines&month=${period}&return=D300%7C${period}`;
  const sheet = (entryId: string) =>
    `/contabilitate?company=${company}&view=registers&registerEntry=${entryId}`;
  const startSettlement = (scope: Locator) =>
    scope.getByRole('button', { name: 'Regularizează TVA', exact: true });
  const startReversal = (scope: Page) =>
    scope.getByRole('button', { name: 'Stornează înregistrarea', exact: true });

  /** The proposer's approval is refused with its reason, and nothing changes. */
  const refusedToProposer = async (scope: Locator, subject: string) => {
    await scope.getByRole('button', { name: 'Aprobă această versiune', exact: true }).click();
    await expect(page.locator('.acc-feedback').getByRole('alert')).toHaveText(
      'Separarea atribuțiilor: versiunea se aprobă de altă persoană decât cea care a creat-o.',
    );
    await expect(scope.getByRole('button', { name: 'Contabilizează', exact: true })).toHaveCount(0);
    const { items } = await capability<{ items: ProposalView[] }>(page, 'proposals.list', {
      subject,
    });
    expect(items.map(({ status }) => status)).toEqual(['proposed']);
  };

  await page.goto(card('2026-10'));
  const settlement = settlementOf(page, 'octombrie 2026');
  await startSettlement(settlement).click();
  const settling = settlement.getByRole('form', { name: 'Regularizare TVA', exact: true });
  await choose(settling, 'Document justificativ', 'dovada');
  await settling.getByRole('button', { name: 'Pregătește regularizarea', exact: true }).click();
  await refusedToProposer(settlement, 'vat.settle:2026-10:');

  await page.goto(sheet(booked.entry!.id));
  const reversal = page.getByRole('region', { name: 'Stornare', exact: true });
  await startReversal(page).click();
  const reversing = reversal.getByRole('form', { name: 'Stornare', exact: true });
  await select(reversing, 'Metoda de stornare', 'Stornare în roșu');
  await reversing
    .getByRole('textbox', { name: 'Motivul stornării', exact: true })
    .fill('Comision înregistrat de două ori');
  await choose(reversing, 'Document justificativ', 'dovada');
  await reversing.getByRole('button', { name: 'Pregătește stornarea', exact: true }).click();
  await refusedToProposer(reversal, `reverse:${booked.entry!.id}`);

  // What the owner is offered where nothing is proposed yet.
  await page.goto(card('2026-09'));
  await expect(startSettlement(settlementOf(page, 'septembrie 2026'))).toBeVisible();
  await page.goto(sheet(october.entry!.id));
  await expect(startReversal(page)).toBeVisible();

  // A viewer, in a browser of their own, reads the same places without the steps, whether the
  // owner is offered the button (September) or a proposal to decide on (October).
  const email = `bank-${info.project.name}@example.test`;
  const { token } = await capability<{ token: string }>(page, 'company.invite', {
    email,
    role: 'viewer',
  });
  const { viewport, userAgent, deviceScaleFactor, isMobile, hasTouch } = info.project.use;
  const other = await browser.newContext({
    viewport,
    userAgent,
    deviceScaleFactor,
    isMobile,
    hasTouch,
  });
  await other.clock.setFixedTime(e2eClock);
  const guest = await other.newPage();
  await guest.goto(`/contabilitate#invite=${token}`);
  await guest.getByLabel('Email', { exact: true }).fill(email);
  await guest.getByLabel('Parolă', { exact: true }).fill('synthetic-browser-password');
  await guest.getByRole('button', { name: 'Intră în cont', exact: true }).click();
  await expect(currentCompany(guest)).toHaveText(name);
  await guest.goto(card('2026-09'));
  const read = settlementOf(guest, 'septembrie 2026');
  await expect(read).toContainText('Nu există o regularizare a TVA pentru septembrie 2026.');
  await expect(read).toHaveAttribute('aria-busy', 'false');
  await expect(read.getByRole('button')).toHaveCount(0);
  const steps = /^(Regularizează TVA|Aprobă această versiune|Retrage|Contabilizează)$/;
  await guest.goto(card('2026-10'));
  const proposed = settlementOf(guest, 'octombrie 2026');
  await expect(proposed.locator('.acc-proposal')).toContainText('4423');
  await expect(proposed).toHaveAttribute('aria-busy', 'false');
  await expect(proposed.getByRole('button', { name: steps })).toHaveCount(0);
  // What only an evaluation could tell is said to be unknown, not left out.
  await guest.goto(card('2026-08'));
  const done = settlementOf(guest, 'august 2026');
  await expect(done).toContainText('TVA pentru august 2026 este regularizată prin');
  await expect(done).toContainText(
    'Nu s-a putut verifica dacă au rămas operațiuni cu TVA neregularizate.',
  );
  await guest.goto(sheet(october.entry!.id));
  await expect(guest.getByRole('heading', { level: 2 })).toContainText('· 05.10.2026');
  // The sheet has finished reading once it names who proposed the entry.
  await expect(guest.getByText('Propusă de', { exact: true })).toBeVisible();
  await expect(startReversal(guest)).toHaveCount(0);
  await guest.goto(sheet(booked.entry!.id));
  const waiting = guest.getByRole('region', { name: 'Stornare', exact: true });
  await expect(waiting.locator('.acc-proposal')).toContainText('627');
  await expect(
    waiting.getByRole('button', { name: /^(Aprobă această versiune|Retrage|Contabilizează)$/ }),
  ).toHaveCount(0);
  await other.close();
  expect(errors).toEqual([]);
});
