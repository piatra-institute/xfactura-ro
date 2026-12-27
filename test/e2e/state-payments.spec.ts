import type { Locator, Page } from '@playwright/test';
import { e2eClock } from '../../playwright.config';
import type { ProposalView } from '../../packages/xfactura-api/source/engine/contracts';
import { iban } from '../../packages/xfactura-api/test/engine/fixtures/bank';
import { pdfDocument, show } from '../../packages/xfactura-api/test/engine/fixtures/pdf';
import { capability, evidence } from './support/books';
import { approveInPlace, choose, select } from './support/entry';
import { signInWithCompany } from './support/session';
import { currentCompany, expectTheme, openSection, openTab, typeDate } from './support/shell';
import { expect, test } from './support/test';

// Synthetic company, bank statement and statement of the account. Expected amounts by hand from
// Codul de procedură fiscală art. 165 alin. (3) and (4): what is due first, the rest at its date.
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

type Line = { day: string; side: 'D' | 'C'; amount: string; ref: string; text: string };

/** An MT940 statement of November 2026 from 100,000 lei, with the movements given. */
function statement(movements: Line[]) {
  let balance = 10_000_000n;
  const rows = movements.map(({ day, side, amount, ref, text }) => {
    const bani = BigInt(amount.replace('.', ''));
    balance += side === 'C' ? bani : -bani;
    return `:61:2611${day}11${day}${side}${amount.replace('.', ',')}NTRFNONREF//${ref}\n:86:${text} ${ref}`;
  });
  const closing = `${balance / 100n},${String(balance % 100n).padStart(2, '0')}`;
  return `:20:NOV2026\n:25:${iban}\n:28C:001/001\n:60F:C261101RON100000,00\n${rows.join('\n')}\n:62F:C261116RON${closing}`;
}

/**
 * An SRL with ANAF as a partner, a bank account and the movements given. The engine proposes by
 * itself what it recognizes, at a moment no test chooses: its automation is paused.
 */
async function srl(page: Page, movements: Line[]) {
  await capability(page, 'automation.pause', {
    scope: 'company',
    reason: 'Propunerile se pregătesc în test.',
  });
  const proof = await evidence(page, 'dovada.pdf', 'Document sintetic');
  await capability(page, 'profile.record', {
    axis: 'entity.form',
    value: 'srl',
    effectiveFrom: '2026-01-01',
    evidenceId: proof.id,
  });
  const anaf = await capability<{ id: string }>(page, 'parties.create', {
    kind: 'ro_public_institution',
    country: 'RO',
    name: 'ANAF',
  });
  await capability(page, 'treasury.createAccount', {
    kind: 'bank',
    name: 'Cont curent',
    iban,
    currency: 'RON',
    ledgerAccount: '5121',
    openedOn: '2026-01-01',
  });
  const general = async (
    date: string,
    reference: string,
    lines: { account: string; side: 'D' | 'C'; amount: string; newItem?: string }[],
    more: Record<string, unknown> = {},
  ) =>
    post(
      page,
      await capability<ProposalView>(page, 'ledger.general.propose', {
        date,
        purpose: 'general',
        reference,
        description: 'Înregistrare sintetică',
        evidenceId: proof.id,
        lines,
        ...more,
      }),
    );
  await general(
    '2026-01-01',
    'DESCHIDERE',
    [
      { account: '5121', side: 'D', amount: '100000.00' },
      { account: '1012', side: 'C', amount: '100000.00' },
    ],
    { purpose: 'opening' },
  );
  /** An obligation to ANAF on an account, due on a day; without one, the books do not tell it. */
  const owe = (account: string, amount: string, dueDate?: string, date = '2026-10-31') =>
    general(
      date,
      `OBLIGATIE-${account}-${dueDate ?? 'FARA'}-${date}`,
      [
        { account: '6588', side: 'D', amount },
        { account, side: 'C', amount, newItem: 'o' },
      ],
      { newItems: [{ ref: 'o', partyId: anaf.id, dueDate }] },
    );
  const file = await evidence(page, 'extras.sta', statement(movements));
  const years = await capability<{ items: { id: string; kind: string }[] }>(page, 'years.list');
  await capability(page, 'bank.import', {
    evidenceId: file.id,
    financialYearId: years.items.find((year) => year.kind === 'financial')!.id,
  });
  return { anaf, owe };
}

const noFacilities = (page: Page) =>
  capability(page, 'profile.record', {
    axis: 'tax.facilities',
    value: 'none',
    effectiveFrom: '2026-01-01',
  });

const noOverflow = async (page: Page) =>
  expect(
    await page.evaluate(() => window.document.documentElement.scrollWidth <= window.innerWidth),
  ).toBe(true);

const obligations = (page: Page) => page.locator('tr[data-obligation]');
const claims = (page: Page) => page.locator('tr[data-claim]');
const movementRow = (page: Page, reference: string) =>
  page.locator('tr[data-movement]', { hasText: reference });
const distribution = (scope: Page | Locator) =>
  scope.getByRole('table', { name: 'Distribuirea pe obligații', exact: true }).locator('tbody tr');

const openMovements = async (page: Page) => {
  await openSection(page, 'Bancă');
  await openTab(page, 'Conturi și mișcări');
};
const openObligations = async (page: Page) => {
  await openSection(page, 'Bancă');
  await openTab(page, 'Obligații bugetare');
};

/** Opens a movement's explanation and says it is what the option names. */
async function explain(page: Page, reference: string, kind: string) {
  await movementRow(page, reference)
    .getByRole('button', { name: /^Explică / })
    .click();
  await select(page, 'Operațiunea', kind);
}

test('payments to the state are distributed over obligations, and the rest later', async ({
  page,
}, info) => {
  test.setTimeout(150_000);
  const errors = await signInWithCompany(
    page,
    info,
    'accounting',
    `Buget ${info.project.name} SRL`,
    cui,
  );
  const { owe } = await srl(page, [
    { day: '10', side: 'D', amount: '3000.00', ref: 'TAX-01', text: 'Plata contul unic' },
    { day: '12', side: 'D', amount: '1500.00', ref: 'TAX-02', text: 'Plata contul unic' },
    { day: '13', side: 'C', amount: '100.00', ref: 'TAX-03', text: 'Restituire' },
  ]);
  await owe('4315', '2000.00', '2026-11-25');
  await owe('444', '1000.00', '2026-10-26');
  await page.reload();

  // The overdue obligation is first, with the engine's own totals of the day.
  await openObligations(page);
  await expect(obligations(page)).toHaveCount(2);
  await expect(obligations(page).nth(0)).toContainText('Restantă');
  await expect(obligations(page).nth(0)).toContainText('26.10.2026');
  await expect(obligations(page).nth(1)).toContainText('2.000,00');
  await expect(obligations(page).nth(1)).not.toContainText('Restantă');
  await expect(page.locator('.acc-tax-totals')).toContainText('3.000,00');
  await expect(page.getByText('Plata se face din aplicația băncii.')).toBeVisible();
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath('obligatii.png'), fullPage: true });

  // Without the account it went to, nothing is sent; without the facilities, the engine refuses
  // and the missing fact is answered in place.
  await openMovements(page);
  await explain(page, 'TAX-01', 'Plată la buget');
  const payment = page.getByRole('form', { name: /^Plată la buget/ });
  await payment.getByRole('button', { name: 'Pregătește distribuirea', exact: true }).click();
  await expect(payment).toContainText('Alegeți contul în care s-a plătit.');
  await select(payment, 'Contul în care s-a plătit', 'Contul unic');
  await payment.getByRole('button', { name: 'Pregătește distribuirea', exact: true }).click();
  const fact = page.locator('[data-fact="tax.facilities"]');
  await expect(fact).toBeVisible();
  await expect(page.locator('.acc-content')).not.toContainText('profile.fact');
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath('refuz.png'), fullPage: true });
  await select(fact, 'Înlesnirile la plată sau insolvența', 'Fără înlesniri');
  await fact.getByRole('button', { name: 'Salvează', exact: true }).click();

  // The fact recorded, the payment is prepared by itself: 1.000 overdue, 2.000 due on 25.11.
  await expect(distribution(page)).toHaveCount(2);
  await expect(distribution(page).nth(0)).toContainText('1.000,00');
  await expect(distribution(page).nth(0)).toContainText('10.11.2026');
  await expect(distribution(page).nth(1)).toContainText('2.000,00');
  await expect(distribution(page).nth(1)).toContainText('25.11.2026');
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath('plata.png'), fullPage: true });
  await approveInPlace(page.locator('.acc-review'));
  await expect(movementRow(page, 'TAX-01')).toContainText('Explicată');

  // More than is owed: the rest is left undistributed, and said so.
  await owe('4315', '900.00', '2026-11-26');
  await page.reload();
  await explain(page, 'TAX-02', 'Plată la buget');
  await select(payment, 'Contul în care s-a plătit', 'Contul unic');
  await payment.getByRole('button', { name: 'Pregătește distribuirea', exact: true }).click();
  await expect(distribution(page)).toHaveCount(2);
  await expect(distribution(page).nth(0)).toContainText('900,00');
  await expect(distribution(page).nth(1)).toContainText('Sumă nedistribuită');
  await expect(distribution(page).nth(1)).toContainText('600,00');
  await approveInPlace(page.locator('.acc-review'));

  await openObligations(page);
  await expect(obligations(page)).toHaveCount(0);
  await expect(claims(page)).toHaveCount(1);
  await expect(claims(page)).toContainText('Plăți nedistribuite');
  await expect(claims(page)).toContainText('600,00');

  // Nothing to settle yet: the engine says so. Then an obligation due by the day takes its part.
  await page.getByRole('button', { name: 'Distribuie plățile', exact: true }).click();
  const form = page.getByRole('form', { name: 'Distribuirea plăților', exact: true });
  await form.getByRole('button', { name: 'Pregătește distribuirea', exact: true }).click();
  await expect(page.locator('.acc-refusals, [role="alert"]').first()).toBeVisible();
  await page.screenshot({ path: info.outputPath('nimic.png'), fullPage: true });
  await owe('444', '500.00', '2026-11-16');
  await page.reload();
  await expect(obligations(page)).toHaveCount(1);
  await page.getByRole('button', { name: 'Distribuie plățile', exact: true }).click();
  await form.getByRole('button', { name: 'Pregătește distribuirea', exact: true }).click();
  await expect(distribution(page)).toHaveCount(2);
  await expect(distribution(page).nth(0)).toContainText('500,00');
  await expect(distribution(page).nth(1)).toContainText('100,00');
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath('distribuire.png'), fullPage: true });
  await approveInPlace(page.locator('.acc-review'));
  await expect(obligations(page)).toHaveCount(0);
  await expect(claims(page)).toContainText('100,00');

  // The rest comes back from the state and settles the claim it equals.
  await openMovements(page);
  await explain(page, 'TAX-03', 'Restituire sau rambursare de la buget');
  await page
    .getByRole('form', { name: /^Restituire sau rambursare de la buget/ })
    .getByRole('button', { name: 'Pregătește înregistrarea', exact: true })
    .click();
  await approveInPlace(page.locator('.acc-review'));
  await openObligations(page);
  await expect(page.getByText(/^Nicio obligație de plată înregistrată la/)).toBeVisible();
  await expect(claims(page)).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('the statement of the account is compared, and a viewer is offered no step', async ({
  page,
  browser,
}, info) => {
  test.setTimeout(150_000);
  const name = `Fișă ${info.project.name} SRL`;
  const errors = await signInWithCompany(page, info, 'accounting', name, cui);
  const { anaf, owe } = await srl(page, [
    { day: '10', side: 'D', amount: '1200.00', ref: 'TAX-01', text: 'Plata contul unic' },
    { day: '12', side: 'D', amount: '50.00', ref: 'TAX-02', text: 'Plata contul unic' },
  ]);
  await noFacilities(page);
  await owe('444', '1000.00', '2026-10-26');
  const movements = await capability<{ items: { id: string; reference: string }[] }>(
    page,
    'bank.movements',
    {},
  );
  await post(
    page,
    await capability<ProposalView>(page, 'tax.pay.propose', {
      movementId: movements.items.find(({ reference }) => reference.includes('TAX-01'))!.id,
      authorityId: anaf.id,
      to: 'single',
    }),
  );
  await owe('4315', '700.00', '2026-11-16');
  await page.reload();
  await openObligations(page);
  await expect(obligations(page)).toHaveCount(1);
  await expect(page.getByRole('heading', { name: /^Fișa pe plătitor/ })).toHaveCount(0);

  const rows = [
    { label: 'Impozit pe salarii', obligation: 'salary_tax', balance: '0.00' },
    { label: 'Impozit pe profit', obligation: 'profit', balance: '1500.00' },
  ];
  const texts = [
    'SITUATIE SINTETICA',
    `CUI: ${cui}`,
    'Data: 16.11.2026',
    ...rows.map((row) => `${row.label}: ${row.balance}`),
  ];
  const file = await capability<{ id: string }>(page, 'evidence.record', {
    filename: 'fisa.pdf',
    mediaType: 'application/pdf',
    base64: Buffer.from(
      pdfDocument([
        { content: texts.map((text, index) => show(72, 780 - index * 20, text)).join('\n') },
      ]),
    ).toString('base64'),
  });
  const body = {
    title: 'Situație sintetică',
    taxpayer: { name, taxId: cui },
    asOf: '2026-11-16',
    rows,
  };
  // Read wrong at first, then corrected: the corrected one alone is compared.
  const wrong = await capability<{ id: string }>(page, 'documents.record', {
    evidenceId: file.id,
    kind: 'tax.statement',
    body: { ...body, rows: [rows[0], { ...rows[1], balance: '1400.00' }] },
  });
  await capability(page, 'documents.supersede', {
    documentId: wrong.id,
    body,
    citations: {
      asOf: { page: 1, line: 3, text: 'Data: 16.11.2026' },
      'taxpayer.taxId': { page: 1, line: 2, text: `CUI: ${cui}` },
      ...Object.fromEntries(
        rows.map((row, index) => [
          `rows.${index}.balance`,
          { page: 1, line: 4 + index, text: `${row.label}: ${row.balance}` },
        ]),
      ),
    },
  });
  await page.reload();
  const compared = page.getByRole('region', { name: 'Fișa pe plătitor la 16.11.2026' });
  const profit = compared.locator('tbody', { hasText: 'Impozit pe profit' });
  await expect(profit).toContainText('1.500,00');
  await expect(compared.getByRole('button', { name: /Fișa$/ })).toHaveCount(0);
  await expect(profit.locator('.acc-ledger-detail')).not.toBeEmpty();
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath('fisa.png'), fullPage: true });
  await page.emulateMedia({ colorScheme: 'dark' });
  await expectTheme(page, 'dark');
  // Colours change with a transition: the picture is taken after it.
  await page.evaluate(() => Promise.all(document.getAnimations().map((one) => one.finished)));
  await page.screenshot({ path: info.outputPath('fisa-dark.png'), fullPage: true });
  await page.emulateMedia({ colorScheme: 'light' });
  // The owner has the step the viewer below is not offered.
  await expect(page.getByRole('button', { name: 'Distribuie plățile', exact: true })).toBeVisible();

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
  await openObligations(guest);
  await expect(obligations(guest)).toHaveCount(1);
  await expect(claims(guest)).toContainText('200,00');
  await expect(guest.locator('section[aria-busy="true"]')).toHaveCount(0);
  await expect(guest.getByRole('button', { name: 'Distribuie plățile', exact: true })).toHaveCount(
    0,
  );
  await expect(guest.getByText('Plata se face din aplicația băncii.')).toHaveCount(0);
  await openMovements(guest);
  await expect(movementRow(guest, 'TAX-02')).toContainText('De explicat');
  await expect(guest.getByRole('button', { name: /^Explică / })).toHaveCount(0);
  await other.close();

  // By the statement, what is owed on the day of the distribution is offered, not on the day the
  // screen shows; an amount typed stays with its obligation when the basis changes.
  await owe('4315', '80.00', '2026-11-16', '2026-11-16');
  await page.reload();
  await typeDate(page, 'Situația la', '14.11.2026');
  await expect(page.locator('section[aria-busy="true"]')).toHaveCount(0);
  await page.getByRole('button', { name: 'Distribuie plățile', exact: true }).click();
  const form = page.getByRole('form', { name: 'Distribuirea plăților', exact: true });
  await select(form, 'Baza distribuirii', 'Fișa pe plătitor');
  await expect(form).toContainText('nu este scadentă la această dată');
  await typeDate(form, 'Data distribuirii', '16.11.2026');
  const settled = form.getByRole('textbox', { name: /sold 80,00/ });
  await settled.fill('30,00');
  await select(form, 'Baza distribuirii', 'Ordinea legală');
  await select(form, 'Baza distribuirii', 'Fișa pe plătitor');
  await expect(settled).toHaveValue('30,00');
  await choose(form, 'Document', 'fisa.pdf');
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath('dupa-fisa.png'), fullPage: true });
  await form.getByRole('button', { name: 'Pregătește distribuirea', exact: true }).click();
  await expect(distribution(page).first()).toContainText('30,00');
  await expect(distribution(page).first()).not.toContainText('indicată de plătitor');
  const card = page.locator('.acc-review');
  await expect(card).toContainText('fisa.pdf');
  await expect(card).not.toContainText('nu indică un document justificativ');
  await page.screenshot({ path: info.outputPath('dupa-fisa-propunere.png'), fullPage: true });
  expect(errors).toEqual([]);
});

test('VAT paid in excess settles later VAT alone, and is told apart from undistributed payments', async ({
  page,
}, info) => {
  test.setTimeout(120_000);
  const errors = await signInWithCompany(
    page,
    info,
    'accounting',
    `TVA ${info.project.name} SRL`,
    cui,
  );
  const { owe } = await srl(page, [
    { day: '10', side: 'D', amount: '500.00', ref: 'TAX-01', text: 'Plata TVA' },
  ]);
  await noFacilities(page);
  await owe('4423', '200.00', '2026-11-16');
  await page.reload();
  await openMovements(page);
  await explain(page, 'TAX-01', 'Plată la buget');
  const payment = page.getByRole('form', { name: /^Plată la buget/ });
  await select(payment, 'Contul în care s-a plătit', 'Cont distinct: Taxa pe valoarea adăugată');
  await payment.getByRole('button', { name: 'Pregătește distribuirea', exact: true }).click();
  await expect(distribution(page)).toHaveCount(2);
  await expect(distribution(page).nth(1)).toContainText('Sumă plătită în plus');
  await expect(page.locator('.acc-review')).toContainText('300,00 lei în contul distinct');
  await expect(page.locator('.acc-review')).not.toContainText('excessOf');
  await approveInPlace(page.locator('.acc-review'));

  // Salaries' contributions are due: the VAT is not offered for them.
  await owe('4315', '700.00', '2026-11-16');
  await page.reload();
  await openObligations(page);
  await expect(claims(page)).toContainText('Sumă plătită în plus: Taxa pe valoarea adăugată');
  const excess = page.getByRole('region', { name: /^Sumă plătită în plus: Taxa pe valoarea/ });
  await expect(excess).toContainText('Suma stinge numai obligații de același fel');
  await expect(excess.getByRole('button')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Distribuie plățile', exact: true })).toHaveCount(
    0,
  );
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath('tva-in-plus.png'), fullPage: true });

  await owe('4423', '1000.00', '2026-11-17');
  await page.reload();
  await excess.getByRole('button', { name: 'Stinge obligații', exact: true }).click();
  await expect(excess.getByRole('button', { name: /Baza distribuirii$/ })).toHaveCount(0);
  await excess.getByRole('button', { name: 'Pregătește distribuirea', exact: true }).click();
  await expect(distribution(excess)).toHaveCount(1);
  await expect(distribution(excess)).toContainText('300,00');
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath('tva-stinsa.png'), fullPage: true });
  await approveInPlace(page.locator('.acc-review'));
  await expect(claims(page)).toHaveCount(0);
  await expect(obligations(page).filter({ hasText: '4423' })).toContainText('700,00');
  await expect(obligations(page).filter({ hasText: '4315' })).toContainText('700,00');
  expect(errors).toEqual([]);
});

test('an obligation is named by its record number, and a due date the books lack is asked', async ({
  page,
}, info) => {
  const errors = await signInWithCompany(
    page,
    info,
    'accounting',
    `Evidență ${info.project.name} SRL`,
    cui,
  );
  const { owe } = await srl(page, [
    { day: '10', side: 'D', amount: '90.00', ref: 'TAX-01', text: 'Plata contul unic' },
  ]);
  await noFacilities(page);
  await owe('4481', '50.00', '2026-11-20');
  await owe('444', '40.00');
  await page.reload();
  await openObligations(page);
  await expect(obligations(page).last()).toContainText('Nu reiese din registre');
  await openMovements(page);
  await explain(page, 'TAX-01', 'Plată la buget');
  const payment = page.getByRole('form', { name: /^Plată la buget/ });
  await select(payment, 'Contul în care s-a plătit', 'Contul unic');
  const named = payment.getByRole('group', { name: /^Obligații indicate de plătitor/ });
  const amount = named.getByRole('textbox', { name: /^(?!Număr).*sold 50,00/ });
  await amount.fill('30,00');
  // Another account takes no named obligation; back in the single one, what is held is shown.
  await select(payment, 'Contul în care s-a plătit', 'Cont distinct: Taxa pe valoarea adăugată');
  await expect(named).toHaveCount(0);
  await select(payment, 'Contul în care s-a plătit', 'Contul unic');
  await expect(amount).toHaveValue('30,00');
  await amount.fill('50,00');
  await named
    .getByRole('textbox', { name: /^Număr de evidență a plății · .*sold 50,00/ })
    .fill('10024012026181126000000');
  await typeDate(
    payment.getByRole('group', { name: 'Scadențe care nu reies din registre' }),
    'Impozit pe veniturile din salarii și asimilate salariilor · sold 40,00 RON',
    '26.10.2026',
  );
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath('indicare.png'), fullPage: true });
  await payment.getByRole('button', { name: 'Pregătește distribuirea', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(distribution(page)).toHaveCount(2);
  // The proposal takes the form's place, and the focus with it.
  await expect(page.getByRole('group', { name: /^Propunerea pentru / })).toBeFocused();
  await expect(distribution(page).filter({ hasText: 'indicată de plătitor' })).toContainText(
    '50,00',
  );
  await expect(distribution(page).filter({ hasText: '40,00' })).toContainText('26.10.2026');
  expect(errors).toEqual([]);
});

test('single-entry books are offered no payment to the state', async ({ page }, info) => {
  const errors = await signInWithCompany(
    page,
    info,
    'accounting',
    `Titular ${info.project.name} PFA`,
    cui,
  );
  await capability(page, 'automation.pause', {
    scope: 'company',
    reason: 'Propunerile se pregătesc în test.',
  });
  await capability(page, 'profile.record', {
    axis: 'entity.form',
    value: 'pfa',
    effectiveFrom: '2026-01-01',
  });
  await capability(page, 'treasury.createAccount', {
    kind: 'bank',
    name: 'Cont curent',
    iban,
    currency: 'RON',
    ledgerAccount: '5121',
    openedOn: '2026-01-01',
  });
  const file = await evidence(
    page,
    'extras.sta',
    statement([{ day: '10', side: 'D', amount: '90.00', ref: 'TAX-01', text: 'Plata CAS' }]),
  );
  const years = await capability<{ items: { id: string; kind: string }[] }>(page, 'years.list');
  await capability(page, 'bank.import', {
    evidenceId: file.id,
    financialYearId: years.items[0]!.id,
  });
  await page.reload();
  await openObligations(page);
  await expect(
    page.getByText(/^Impozitul pe venit și contribuțiile datorate de titular/),
  ).toBeVisible();
  await expect(page.getByText('Plata se face din aplicația băncii.')).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('pfa.png'), fullPage: true });
  await openMovements(page);
  await movementRow(page, 'TAX-01')
    .getByRole('button', { name: /^Explică / })
    .click();
  await expect(page.getByRole('form', { name: /^Explicația mișcării/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /Operațiunea$/ })).toHaveCount(0);
  expect(errors).toEqual([]);
});
