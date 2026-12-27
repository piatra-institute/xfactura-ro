import { existsSync } from 'node:fs';
import type { Locator, Page, TestInfo } from '@playwright/test';
import { e2eClock } from '../../playwright.config';
import { camt, camtEntry, iban } from '../../packages/xfactura-api/test/engine/fixtures/bank';
import type { ProposalView } from '../../packages/xfactura-api/source/engine/contracts';
import { capability, evidence } from './support/books';
import { approveInPlace, choose, select } from './support/entry';
import { signInWithCompany } from './support/session';
import {
  chooseOption,
  chooseYear,
  createCompany,
  currentCompany,
  expectTheme,
  openSection,
  openTab,
  typeDate,
} from './support/shell';
import { expect, test } from './support/test';

// A step of this long year that finds nothing to press fails at once, not at the test's end.
test.use({ actionTimeout: 15_000 });

/** Keeps the screen as a person sees it in both themes, for review beside the run's results. */
async function shown(page: Page, info: TestInfo, name: string) {
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    await expectTheme(page, colorScheme);
    await page.screenshot({
      path: info.outputPath(`${name}-${colorScheme}.png`),
      fullPage: true,
      animations: 'disabled',
    });
  }
  await page.emulateMedia({ colorScheme: 'light' });
}

/** Answers the setup's question with one of the engine's labels. */
async function answer(page: Page, choice: string) {
  const setup = page.locator('.acc-setup');
  const button = setup.getByRole('button', { name: choice, exact: true });
  await button.click();
  await expect(button).toHaveCount(0);
}

/** Records an activity of the holder, from the first day of the year. */
async function recordActivity(
  page: Page,
  {
    name = 'Consultanță',
    caen = '7022',
    method = 'Sistem real, obligatoriu',
    another = false,
    authorizedOn = '20.12.2024',
  } = {},
) {
  await expect(page).toHaveURL(/section=activity/);
  await page
    .getByRole('button', { name: another ? 'Activitate nouă' : 'Adaugă activitatea', exact: true })
    .click();
  const form = page.getByRole('form', { name: 'Activitate nouă' });
  await form.getByRole('textbox', { name: 'Denumirea activității' }).fill(name);
  await form.getByRole('textbox', { name: 'Cod CAEN' }).fill(caen);
  await form.getByRole('textbox', { name: 'Sediu' }).fill('Cluj-Napoca');
  await form.getByRole('textbox', { name: 'Județ (prescurtat)' }).fill('CJ');
  await form.getByRole('textbox', { name: 'Autorizație, număr' }).fill('F12/345/2025');
  await typeDate(form, 'Autorizație, data', authorizedOn);
  await select(form, 'Mod de impunere', method);
  await choose(form, 'Document', 'certificat.pdf');
  await form.getByRole('button', { name: 'Salvează activitatea', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Activitatea a fost înregistrată.');
  await expect(form).toHaveCount(0);
}

/** Records the holder, with their CNP. */
async function recordHolder(page: Page) {
  const form = page.getByRole('form', { name: 'Titular', exact: true });
  await form.getByRole('textbox', { name: 'Nume', exact: true }).fill('Popescu');
  await form.getByRole('textbox', { name: 'Prenume', exact: true }).fill('Ion');
  await form.getByRole('textbox', { name: 'CNP', exact: true }).fill('2800911170044');
  await form
    .getByRole('textbox', { name: 'Domiciliul fiscal' })
    .fill('Str. Exemplu 1, Cluj-Napoca');
  await form.getByRole('button', { name: 'Salvează titularul', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Titularul a fost înregistrat.');
}

type Movement = { id: string; amount: string };
/** Explains a movement by an account, approves it and posts it, through the public operations. */
async function settle(page: Page, amount: string, account: string) {
  const { items } = await capability<{ items: Movement[] }>(page, 'bank.movements', {});
  const proposal = await capability<ProposalView>(page, 'bank.settle.propose', {
    movementId: items.find((item) => item.amount === amount)!.id,
    lines: [{ account, amount: amount.replace('-', '') }],
  });
  const binding = {
    proposalId: proposal.id,
    version: proposal.version,
    effectHash: proposal.effectHash,
  };
  await capability(page, 'proposals.approve', {
    ...binding,
    acknowledge: proposal.issues
      .filter((issue) => issue.severity === 'ack')
      .map((issue) => issue.code),
  });
  await capability(page, 'ledger.post', binding);
}

test('a PFA takes its year from setup to the D212', async ({ page }, info) => {
  test.setTimeout(240_000);
  const name = `Popescu Ion PFA ${info.project.name}`;
  const errors = await signInWithCompany(page, info, 'accounting', name, '12345674');
  await evidence(page, 'certificat.pdf', 'Certificat sintetic de înregistrare');

  // Setup: what an SRL answers about its tax and its size is not asked; the holder's CAS and CASS are.
  const setup = page.locator('.acc-setup');
  await answer(page, 'Persoană fizică autorizată (PFA)');
  await answer(page, 'Neplătitor de TVA');
  await answer(page, 'Fără salariați');
  await answer(page, 'Numai servicii');
  await answer(page, 'Niciunul');
  await expect(setup.getByRole('heading', { level: 2 })).toContainText('CAS');
  await answer(page, 'Datorează CAS');
  await answer(page, 'Fără opțiune');
  await answer(page, 'Fără excepție de la CASS minimă');

  // It goes on to the holder and the activities.
  await expect(page).toHaveURL(/section=activity/);
  await page.reload();
  await expect(page.getByRole('form', { name: 'Titular', exact: true })).toBeVisible();
  await shown(page, info, '1-titular-gol');
  await recordHolder(page);
  await recordActivity(page);
  await expect(page.getByRole('heading', { level: 3, name: 'Consultanță' })).toBeVisible();
  // The CNP is written once and is not shown back.
  await expect(page.locator('main')).not.toContainText('2800911170044');
  await shown(page, info, '2-titular');

  // The bank: money the holder put in is explained as theirs.
  await capability(page, 'treasury.createAccount', {
    kind: 'bank',
    name: 'Cont curent',
    iban,
    currency: 'RON',
    ledgerAccount: '5121',
    openedOn: '2026-01-01',
  });
  const { items: years } = await capability<{ items: { id: string }[] }>(page, 'years.list');
  const file = await evidence(
    page,
    'extras.xml',
    camt({
      opening: '0.00',
      closing: '9200.00',
      entries: [
        { amount: '5000.00', text: 'Aport titular', direction: 'CRDT' as const },
        { amount: '11000.00', text: 'Încasare servicii', direction: 'CRDT' as const },
        { amount: '6500.00', text: 'Monitoare' },
        { amount: '300.00', text: 'Combustibil' },
      ]
        .map((entry, index) =>
          camtEntry({ ...entry, bankRef: `PFA-${index}`, date: `2026-10-0${index + 5}` }),
        )
        .join(''),
    }),
    'application/xml',
  );
  await capability(page, 'bank.import', { evidenceId: file.id, financialYearId: years[0]!.id });
  await settle(page, '11000.00', '704');
  await settle(page, '-6500.00', '604');
  await settle(page, '-300.00', '6022');
  await openSection(page, 'Bancă');
  await page.getByRole('button', { name: /^Explică .*5\.000,00/ }).click();
  const explanation = page.getByRole('form', { name: /^Explicația mișcării/ });
  await select(explanation, 'Banii titularului', 'Bani puși de titular');
  await expect(explanation.getByRole('combobox', { name: 'Titular', exact: true })).toHaveValue(
    'Popescu Ion',
  );
  await expect(explanation.getByRole('textbox', { name: 'Suma titularului' })).toHaveValue(
    '5.000,00',
  );
  await shown(page, info, '3-banii-titularului');
  await explanation.getByRole('button', { name: 'Pregătește explicația', exact: true }).click();
  await approveInPlace(page.locator('.acc-review'));

  // The registers of single-entry books, and only those.
  await openSection(page, 'Registre');
  const tabs = page.getByRole('tab');
  await expect(tabs.first()).toHaveText('Încasări și plăți');
  await expect(page.getByRole('tab', { name: 'Balanța', exact: true })).toHaveCount(0);
  await expect(page.locator('.acc-cash-journal tbody tr')).toHaveCount(4);
  await expect(page.locator('.acc-cash-journal')).toContainText('11.000,00');
  await shown(page, info, '4-incasari-plati');
  await openTab(page, 'Registrul-inventar');
  await expect(page.getByRole('heading', { level: 2, name: 'Registrul-inventar' })).toBeVisible();
  await expect(page.locator('td[data-label="Total activ"]')).toHaveText('9.200,00');
  await shown(page, info, '5-inventar');
  await openTab(page, 'Evidența fiscală');
  await expect(page.getByText('Incomplet', { exact: true })).toBeVisible();
  await shown(page, info, '6-evidenta-fiscala');

  // What keeps the year open is asked and answered from the register.
  await page
    .locator('[data-issue="PIT_ASSET_EXPENSE"]')
    .getByRole('button', { name: 'Răspunde', exact: true })
    .click();
  await expect(
    page.getByRole('heading', { level: 1, name: 'Întrebări', exact: true }),
  ).toBeVisible();
  const asked = page.getByRole('article').filter({ hasText: 'Mijloc fix sau cheltuială' });
  await expect(asked.getByRole('button', { name: 'Păstrează răspunsul' })).toBeVisible();
  await shown(page, info, '7-intrebare');
  await asked.getByLabel('Este mijloc fix').selectOption({ label: 'Nu' });
  await asked.getByLabel('Ce s-a cumpărat').fill('Două monitoare a câte 3.250 lei');
  await asked.getByRole('button', { name: 'Păstrează răspunsul', exact: true }).click();
  await expect(page.getByRole('status').first()).toContainText('Răspunsul a fost păstrat');

  // Facts from outside the books are typed once and count in the register.
  await openSection(page, 'Registre');
  await openTab(page, 'Evidența fiscală');
  await expect(page.locator('[data-issue="PIT_VEHICLE_UNNAMED"]')).toBeVisible();
  await expect(page.locator('[data-issue="PIT_ASSET_EXPENSE"]')).toHaveCount(0);
  await page.getByRole('button', { name: 'Adaugă', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Din afara registrelor' });
  await expect(dialog).toBeVisible();
  await shown(page, info, '8-din-afara');
  await page.keyboard.press('Escape');

  // A fixed asset gets its card and its fiscal basis from the same register.
  await openTab(page, 'Mijloace fixe');
  await page.getByRole('button', { name: 'Mijloc fix nou', exact: true }).click();
  const card = page.getByRole('form', { name: 'Mijloc fix nou' });
  await card.getByRole('textbox', { name: 'Număr de inventar' }).fill('MF-1');
  await card.getByRole('textbox', { name: 'Denumire', exact: true }).fill('Laptop');
  await card.getByRole('textbox', { name: 'Cod de clasificare' }).fill('2.2.9');
  await card.getByRole('textbox', { name: 'Valoare de intrare' }).fill('7.260,00');
  await choose(card, 'Cont', '2131');
  await choose(card, 'Cont de amortizare', '2813');
  await card.getByRole('textbox', { name: 'Durată contabilă (luni)' }).fill('36');
  await card.getByRole('textbox', { name: 'Durată fiscală (luni)' }).fill('36');
  await typeDate(card, 'Punere în funcțiune', '20.03.2026');
  await choose(card, 'Proces-verbal de punere în funcțiune', 'certificat.pdf');
  await shown(page, info, '12-mijloc-fix');
  await card.getByRole('button', { name: 'Salvează mijlocul fix', exact: true }).click();
  await expect(page.getByRole('status').first()).toContainText('Mijlocul fix a fost înregistrat.');
  await page
    .getByRole('button', { name: /Laptop|MF-1/ })
    .first()
    .click();
  const basis = page.getByRole('form', { name: 'Baza fiscală' });
  await select(basis, 'Metodă de amortizare fiscală', 'Liniară');
  await select(basis, 'Este autoturism', 'Nu');
  await choose(basis, 'Document', 'certificat.pdf');
  await shown(page, info, '13-baza-fiscala');
  await basis.getByRole('button', { name: 'Salvează baza fiscală', exact: true }).click();
  await expect(page.getByRole('status').first()).toContainText('Baza fiscală a fost înregistrată.');
  // The outcome stays on the screen it was taken on.
  await openTab(page, 'Evidența fiscală');
  await expect(page.getByText('Baza fiscală a fost înregistrată.', { exact: true })).toHaveCount(0);

  // The D212 of 2026: ANAF has published no layout, said plainly; a filing elsewhere is recorded.
  await page.getByRole('link', { name: 'Declarația unică', exact: true }).click();
  await expect(page.getByText('Depunerea la ANAF', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Pregătește declarația' })).toHaveCount(0);
  await shown(page, info, '9-d212');

  await openSection(page, 'Acasă');
  await expect(page.locator('main')).not.toContainText(/dividend|121|micro/i);
  // Acasă offers the question about the fuel to the holder, who needs no agent to ask it.
  await expect(
    page.locator('.acc-home-work').getByRole('button', { name: 'Răspunde', exact: true }).first(),
  ).toBeVisible();
  await shown(page, info, '10-acasa');

  await openSection(page, 'Setări');
  await openTab(page, 'Preluări zilnice');
  await expect(page.getByRole('heading', { name: 'Cursurile BNR' })).toBeVisible();
  await shown(page, info, '11-preluari');
  expect(errors).toEqual([]);
});

/** The setup's answers a PFA's return of 2025 needs. */
const pfaOf2025 = {
  'entity.form': 'pfa',
  'vat.status': 'non_vat',
  'vat.eu': 'none',
  employer: 'no',
  'activity.goods': 'no',
  'regime.excluded': 'none',
  'cas.status': 'liable',
  'cass.exception': 'none',
};

/** The setup's answers a year's return needs, and one movement in October: a receipt of 60.000 lei
 * unless another is given. */
async function yearOf(
  page: Page,
  facts: Record<string, string>,
  { year = '2025', amount = '60000.00', account = '704' } = {},
) {
  const paid = amount.startsWith('-');
  for (const [axis, value] of Object.entries(facts))
    await capability(page, 'profile.record', { axis, value, effectiveFrom: `${year}-01-01` });
  await evidence(page, 'certificat.pdf', 'Certificat sintetic de înregistrare');
  await evidence(page, 'recipisa.pdf', 'Recipisă sintetică');
  await capability(page, 'treasury.createAccount', {
    kind: 'bank',
    name: 'Cont curent',
    iban,
    currency: 'RON',
    ledgerAccount: '5121',
    openedOn: `${year}-01-01`,
  });
  const { items: years } = await capability<{ items: { id: string }[] }>(page, 'years.list');
  const file = await evidence(
    page,
    'extras.xml',
    camt({
      from: `${year}-10-01`,
      to: `${year}-10-31`,
      opening: paid ? amount.slice(1) : '0.00',
      closing: paid ? '0.00' : amount,
      entries: camtEntry({
        amount: amount.replace('-', ''),
        text: paid ? 'Comision bancar' : 'Încasare servicii',
        direction: paid ? 'DBIT' : 'CRDT',
        bankRef: 'Y25-1',
        date: `${year}-10-06`,
      }),
    }),
    'application/xml',
  );
  await capability(page, 'bank.import', { evidenceId: file.id, financialYearId: years[0]!.id });
  await settle(page, amount, account);
  await page.reload();
  await openSection(page, 'Setări');
  await openTab(
    page,
    facts['entity.form'] === 'if' ? 'Membrii IF și activități' : 'Titular și activități',
  );
}

test('the D212 of 2025 is prepared, corrected and recorded as filed', async ({ page }, info) => {
  test.setTimeout(240_000);
  const suffix = info.project.name;
  const errors = await signInWithCompany(page, info, 'accounting', `Întâi PFA ${suffix}`);
  await createCompany(page, `Anul 2025 PFA ${suffix}`, '12345674', '2025');
  await yearOf(page, pfaOf2025);
  await recordHolder(page);
  await recordActivity(page);
  await openSection(page, 'Registre');
  await openTab(page, 'Evidența fiscală');
  await shown(page, info, '20-evidenta-2025');
  await page.getByRole('link', { name: 'Declarația unică', exact: true }).click();
  const form = page.getByRole('form', { name: 'Declarația unică' });
  await expect(form.getByRole('combobox', { name: 'Titular', exact: true })).toHaveValue(
    'Popescu Ion',
  );
  await shown(page, info, '21-d212-de-pregatit');
  await form.getByRole('button', { name: 'Pregătește declarația', exact: true }).click();
  await expect(page.getByRole('status').first()).toContainText('Declarația a fost pregătită.');
  await expect(page.getByRole('link', { name: 'D212-2025.xml', exact: true })).toBeVisible();
  await shown(page, info, '22-d212-pregatita');

  // A loss declared before the books changes the return; the new version stands beside the first.
  await page.getByText('Pregătește o versiune nouă', { exact: true }).click();
  await page.getByRole('button', { name: 'Adaugă', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Din afara registrelor' });
  await select(dialog, 'Ce adaugi', 'Pierdere din anii anteriori');
  await dialog.getByRole('textbox', { name: 'Anul pierderii', exact: true }).fill('2023');
  await dialog.getByRole('textbox', { name: 'Sumă', exact: true }).fill('10.000,00');
  await choose(dialog, 'Document', 'certificat.pdf');
  await dialog.getByRole('button', { name: 'Adaugă', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.acc-register-item-list')).toContainText('din 2023');
  await form.getByRole('button', { name: 'Pregătește versiunea nouă', exact: true }).click();
  await expect(page.getByRole('status').first()).toContainText('Noua versiune');
  await expect(page.locator('td[data-label="Versiunea anterioară"]').first()).toBeVisible();
  await expect(page.getByText('schimbat', { exact: true }).first()).toBeVisible();
  await shown(page, info, '23-d212-comparata');

  const filing = page.getByRole('form', { name: 'Depunerea la ANAF' });
  await filing.getByRole('textbox', { name: 'Număr de înregistrare' }).fill('INTERNT-1-2026');
  await typeDate(filing, 'Data depunerii', '20.05.2026');
  await choose(filing, 'Recipisa', 'recipisa.pdf');
  await filing.getByRole('button', { name: 'Înregistrează depunerea', exact: true }).click();
  await expect(page.getByRole('status').first()).toContainText('Depunerea a fost înregistrată.');
  await expect(page.getByText('INTERNT-1-2026', { exact: true })).toBeVisible();
  await shown(page, info, '24-d212-depusa');

  // What the filed return used is not said otherwise: the engine refuses, in its own words.
  const { items: activities } = await capability<{ items: { sourceId: string }[] }>(
    page,
    'pfa.sources.list',
  );
  const losses = await openQuestion(page, 'pit.losses', `2025/${activities[0]!.sourceId}`, {});
  await losses.getByRole('button', { name: 'Pierdere din anii anteriori', exact: true }).click();
  await dialog.getByRole('textbox', { name: 'Anul pierderii', exact: true }).fill('2025');
  await dialog.getByRole('textbox', { name: 'Sumă', exact: true }).fill('500,00');
  await choose(dialog, 'Document', 'certificat.pdf');
  await dialog.getByRole('button', { name: 'Adaugă', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText(
    'Declarația unică depusă pentru 2025 cuprinde altceva',
  );
  await shown(page, info, '25-pierdere-refuzata');
  await dialog.getByRole('button', { name: 'Renunță', exact: true }).click();
  await expect(losses.locator('.acc-register-item-list')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('each member of an IF has a D212 of their own', async ({ page }, info) => {
  test.setTimeout(240_000);
  const suffix = info.project.name;
  const errors = await signInWithCompany(page, info, 'accounting', `Întâi IF ${suffix}`);
  await createCompany(page, `Familia Ionescu IF ${suffix}`, '12345674', '2025');
  await yearOf(page, {
    'entity.form': 'if',
    'vat.status': 'non_vat',
    'vat.eu': 'none',
    employer: 'no',
    'activity.goods': 'no',
    'regime.excluded': 'none',
  });
  // A question from before the members were recorded, which does not say whose return it is about.
  const nameless = await capability<{ id: string }>(page, 'questions.ask', {
    kind: 'obligation.filed',
    subject: { kind: 'obligation', id: 'D212/2025' },
    params: { kind: 'D212', period: '2025' },
  });
  const agreement = page.getByRole('form', { name: 'Acordul de constituire' });
  const people = [
    ['Ionescu Ana', '2800911170044', '60'],
    ['Ionescu Dan', '2800911170052', '40'],
  ] as const;
  for (const [index, [name, cnp, quota]] of people.entries()) {
    const member = agreement.locator('.acc-activity-member').nth(index);
    await member.getByRole('textbox', { name: 'Nume și prenume' }).fill(name);
    await member.getByRole('textbox', { name: 'CNP' }).fill(cnp);
    await member.getByRole('textbox', { name: 'Cota (%)' }).fill(quota);
  }
  await typeDate(agreement, 'De la', '01.01.2025');
  await choose(agreement, 'Acord de constituire', 'certificat.pdf');
  await shown(page, info, '30-membri');
  await agreement.getByRole('button', { name: 'Salvează membrii', exact: true }).click();
  await expect(page.getByRole('cell', { name: 'Ionescu Dan' })).toBeVisible();
  await expect(page.locator('main')).not.toContainText('2800911170052');
  await recordActivity(page);
  await openSection(page, 'Registre');
  await expect(page.getByRole('tab', { name: 'Salarii', exact: true })).toHaveCount(0);
  await openTab(page, 'Evidența fiscală');
  await expect(page.getByRole('heading', { name: 'Partea fiecărui membru' })).toBeVisible();
  await shown(page, info, '31-evidenta-if');
  await page.getByRole('link', { name: 'Declarația unică', exact: true }).click();
  await expect(page.getByRole('form', { name: 'Declarația unică, Ionescu Ana' })).toBeVisible();
  const form = page.getByRole('form', { name: 'Declarația unică, Ionescu Dan' });
  await form.getByRole('textbox', { name: 'Nume', exact: true }).fill('Ionescu');
  await form.getByRole('textbox', { name: 'Prenume', exact: true }).fill('Dan');
  await form.getByRole('textbox', { name: 'Domiciliul fiscal' }).fill('Str. Exemplu 2, Cluj');
  await form.getByRole('textbox', { name: 'Acordul înregistrat la ANAF, număr' }).fill('15');
  await typeDate(form, 'Acordul înregistrat la ANAF, data', '10.01.2025');
  // The member's situation is stated for the year, not with the return.
  const prepare = form.getByRole('button', { name: 'Pregătește declarația', exact: true });
  await prepare.click();
  await expect(form.getByRole('alert')).toHaveText('Adaugă situația membrului pentru CAS și CASS.');
  const dan = page.getByRole('region', { name: /^Parcursul declarației.*Ionescu Dan$/ });
  const situation = dan.getByRole('button', {
    name: 'Situația membrului pentru CAS și CASS',
    exact: true,
  });
  await situation.click();
  const stated = page.getByRole('dialog', { name: 'Din afara registrelor' });
  await select(stated, 'Situația pentru CAS', 'Datorează CAS');
  await select(stated, 'CASS minimă', 'Fără excepție de la CASS minimă');
  await stated.getByRole('button', { name: 'Adaugă', exact: true }).click();
  await expect(stated).toHaveCount(0);
  await expect(situation).toHaveCount(0);
  await expect(dan.locator('.acc-register-item-list')).toContainText('Ionescu Dan · Datorează CAS');
  await shown(page, info, '32-d212-membri');
  await prepare.click();
  await expect(page.getByRole('status').first()).toContainText('Declarația a fost pregătită.');
  await expect(page.getByRole('link', { name: 'D212-2025.xml', exact: true })).toHaveCount(1);
  await shown(page, info, '33-d212-membru-pregatita');

  // Each member's filing is their own.
  const filing = page.getByRole('form', { name: 'Depunerea la ANAF, Ionescu Dan', exact: true });
  await filing.getByRole('textbox', { name: 'Număr de înregistrare' }).fill('INTERNT-2-2026');
  await typeDate(filing, 'Data depunerii', '20.05.2026');
  await choose(filing, 'Recipisa', 'recipisa.pdf');
  await filing.getByRole('button', { name: 'Înregistrează depunerea', exact: true }).click();
  await expect(page.getByText('Depusă: Ionescu Dan', { exact: true })).toBeVisible();
  await expect(page.getByText('Nedepusă: Ionescu Ana', { exact: true })).toBeVisible();
  await shown(page, info, '33b-depunerile-membrilor');

  // The question that names no member is only withdrawn.
  const old = await openQuestionById(page, nameless.id);
  await expect(old).toContainText('nu spune despre declarația cărui membru');
  await expect(old.getByRole('button', { name: 'Păstrează răspunsul' })).toHaveCount(0);
  await old.getByLabel('Motivul retragerii').fill('Se înregistrează pentru fiecare membru');
  await old.getByRole('button', { name: 'Retrage întrebarea fără răspuns', exact: true }).click();
  await expect(old.getByText('Retrasă', { exact: true })).toBeVisible();

  // The car question names the members to choose from.
  const car = await openQuestion(page, 'pit.car', 'CJ02DEF', { date: '2025-10-06' });
  await car
    .getByRole('combobox', { name: 'Este autoturism', exact: true })
    .selectOption({ label: 'Da' });
  await car
    .getByRole('combobox', { name: 'Cine îl folosește', exact: true })
    .selectOption({ label: 'Titularul sau un membru al întreprinderii familiale' });
  await car
    .getByRole('combobox', { name: /^Membrul care îl folosește/ })
    .selectOption({ label: 'Ionescu Dan' });
  await typeDate(car, 'De la', '01.01.2025');
  await shown(page, info, '34-autoturism-membru');
  await answerQuestion(page, car);
  expect(errors).toEqual([]);
});

test('a CNP that could not be kept the first time is kept for the same person', async ({
  page,
}, info) => {
  const errors = await signInWithCompany(
    page,
    info,
    'accounting',
    `CNP PFA ${info.project.name}`,
    '12345674',
  );
  await capability(page, 'profile.record', {
    axis: 'entity.form',
    value: 'pfa',
    effectiveFrom: '2026-01-01',
  });
  await page.reload();
  await openSection(page, 'Setări');
  await openTab(page, 'Titular și activități');
  let created = 0;
  page.on('request', (request) => {
    if (request.url().endsWith('/capabilities/parties.create')) created += 1;
  });
  let failed = false;
  await page.route('**/capabilities/parties.recordCnp', async (route) => {
    if (failed) return route.continue();
    failed = true;
    return route.fulfill({
      status: 503,
      json: { error: { code: 'UNAVAILABLE', message: 'Serviciul nu răspunde.' } },
    });
  });
  const form = page.getByRole('form', { name: 'Titular', exact: true });
  await form.getByRole('textbox', { name: 'Nume', exact: true }).fill('Popescu');
  await form.getByRole('textbox', { name: 'Prenume', exact: true }).fill('Ion');
  const number = form.getByRole('textbox', { name: 'CNP', exact: true });
  await expect(number).toHaveAccessibleDescription(
    'După înregistrare, CNP-ul nu mai poate fi schimbat.',
  );
  await number.fill('2800911170044');
  await form.getByRole('textbox', { name: 'Domiciliul fiscal' }).fill('Str. Exemplu 1, Cluj');
  const save = form.getByRole('button', { name: 'Salvează titularul', exact: true });
  await save.click();
  await expect(form.getByRole('alert')).toHaveText(
    'Titularul a fost înregistrat, dar CNP-ul nu. Serviciul nu răspunde.',
  );
  await save.click();
  await expect(page.getByRole('status')).toContainText('Titularul a fost înregistrat.');
  await expect(form).toHaveCount(0);
  expect(created).toBe(1);
  const { items } = await capability<{ items: { name: string }[] }>(page, 'parties.list');
  expect(items.filter((party) => party.name === 'Popescu Ion')).toHaveLength(1);

  // The CNP is said to be kept, never shown, and asked for no more, by whoever opens the page.
  await page.reload();
  const holder = page.getByRole('region', { name: 'Titular', exact: true });
  await expect(holder).toContainText('CNPÎnregistrat');
  await expect(holder).not.toContainText('2800911170044');
  await expect(page.getByRole('button', { name: 'Adaugă CNP-ul', exact: true })).toHaveCount(0);
  // Which partner the holder is can still be changed.
  await expect(page.getByRole('button', { name: 'Schimbă partenerul', exact: true })).toBeVisible();
  expect(created).toBe(1);
  expect(errors).toEqual([]);
});

test('a customer with the holder’s name is not taken for the holder', async ({ page }, info) => {
  const errors = await signInWithCompany(
    page,
    info,
    'accounting',
    `Omonim PFA ${info.project.name}`,
    '12345674',
  );
  const customer = await capability<{ id: string }>(page, 'parties.create', {
    kind: 'ro_individual',
    country: 'RO',
    name: 'POPESCU ION',
  });
  await capability(page, 'profile.record', {
    axis: 'entity.form',
    value: 'pfa',
    effectiveFrom: '2026-01-01',
  });
  await page.reload();
  await openSection(page, 'Setări');
  await openTab(page, 'Titular și activități');
  const sealed: string[] = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/capabilities/parties.recordCnp'))
      sealed.push((request.postDataJSON() as { partyId: string }).partyId);
  });
  const form = page.getByRole('form', { name: 'Titular', exact: true });
  await form.getByRole('textbox', { name: 'Nume', exact: true }).fill('Popescu');
  await form.getByRole('textbox', { name: 'Prenume', exact: true }).fill('Ion');
  await form.getByRole('textbox', { name: 'CNP', exact: true }).fill('2800911170044');
  await form.getByRole('textbox', { name: 'Domiciliul fiscal' }).fill('Str. Exemplu 1, Cluj');
  const question = 'Există deja un partener cu acest nume. Este titularul?';
  const asked = form.getByRole('group', { name: question, exact: true });
  const yes = asked.getByRole('radio', { name: 'Da, este titularul', exact: true });
  const no = asked.getByRole('radio', { name: 'Nu, altă persoană', exact: true });
  await expect(yes).not.toBeChecked();
  await expect(no).not.toBeChecked();
  await shown(page, info, '3b-omonim');
  const save = form.getByRole('button', { name: 'Salvează titularul', exact: true });
  await save.click();
  await expect(form.getByRole('alert')).toHaveText(
    'Alege dacă partenerul cu acest nume este titularul.',
  );
  expect(sealed).toEqual([]);

  // The wrong one is chosen first, without a CNP: the partner can still be changed.
  await yes.check();
  await form.getByRole('textbox', { name: 'CNP (dacă nu este înregistrat)', exact: true }).fill('');
  await save.click();
  await expect(page.getByRole('status')).toContainText('Titularul a fost înregistrat.');
  await expect(form).toHaveCount(0);
  await page.getByRole('button', { name: 'Schimbă partenerul', exact: true }).click();
  const change = page.getByRole('form', { name: 'CNP', exact: true });
  await expect(change.getByRole('radio', { checked: true })).toHaveCount(0);
  await change.getByRole('radio', { name: 'Nu, altă persoană', exact: true }).check();
  await change
    .getByRole('textbox', { name: 'CNP-ul titularului', exact: true })
    .fill('2800911170044');
  await shown(page, info, '3c-alt-partener');
  await change.getByRole('button', { name: 'Salvează partenerul', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('CNP-ul a fost înregistrat.');
  await expect(change).toHaveCount(0);

  // The CNP is on the new partner; the customer has none, so one can still be recorded there.
  const { items } = await capability<{ items: { id: string; name: string }[] }>(
    page,
    'parties.list',
  );
  const holder = items.find((party) => party.name === 'Popescu Ion')!;
  expect(holder.id).not.toBe(customer.id);
  expect(sealed).toEqual([holder.id]);
  await capability(page, 'parties.recordCnp', { partyId: customer.id, cnp: '2800911170052' });

  // Opened again, the page knows which partner is the holder, and asks no more.
  await page.reload();
  await expect(page.getByRole('region', { name: 'Titular', exact: true })).toContainText(
    'CNPÎnregistrat',
  );
  await expect(page.getByRole('button', { name: 'Schimbă partenerul', exact: true })).toBeVisible();
  const kept = await capability<{ holder: { partyId: string } }>(page, 'pfa.holder');
  expect(kept.holder.partyId).toBe(holder.id);
  expect(errors).toEqual([]);
});

/** Opens the form of a fact from outside the books and chooses what it states. */
async function outsideFact(page: Page, kind: string) {
  await page.getByRole('button', { name: 'Adaugă', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Din afara registrelor' });
  if (!(await dialog.getByRole('button', { name: `${kind} Ce adaugi`, exact: true }).isVisible()))
    await select(dialog, 'Ce adaugi', kind);
  return dialog;
}
async function addFact(dialog: Locator, document = 'Document') {
  // Typing the same text again changes nothing, so the list would not open.
  const field = dialog.getByRole('combobox', { name: document, exact: true });
  if ((await field.inputValue()) !== 'certificat.pdf')
    await choose(dialog, document, 'certificat.pdf');
  await dialog.getByRole('button', { name: 'Adaugă', exact: true }).click();
  await expect(dialog).toHaveCount(0);
}

test('an activity on a norm takes its norm from the decision the person cites', async ({
  page,
}, info) => {
  test.setTimeout(180_000);
  const suffix = info.project.name;
  const errors = await signInWithCompany(page, info, 'accounting', `Întâi normă ${suffix}`);
  await createCompany(page, `Croitorie PFA ${suffix}`, '12345674', '2025');
  await yearOf(page, pfaOf2025);
  await recordHolder(page);
  await recordActivity(page, { name: 'Croitorie', caen: '9529', method: 'Normă de venit' });
  await openSection(page, 'Registre');
  await openTab(page, 'Evidența fiscală');
  const missing = page.locator('[data-issue="PIT_NORM_MISSING"]');
  await expect(missing).toBeVisible();
  const dialog = await outsideFact(page, 'Norma de venit');
  await dialog.getByRole('textbox', { name: 'Norma anuală', exact: true }).fill('50.000,00');
  // A percent the engine would refuse, and one without its criterion, stay in the form.
  await choose(dialog, 'Document', 'certificat.pdf');
  const increase = dialog.getByRole('textbox', { name: 'Majorare (%)', exact: true });
  const add = dialog.getByRole('button', { name: 'Adaugă', exact: true });
  await select(dialog, 'Criteriul majorării', 'Criteriul 01');
  for (const refused of ['05', '100']) {
    await increase.fill(refused);
    await add.click();
    await expect(dialog.getByRole('alert')).toHaveText('Scrie procentul majorării ca 10 sau 12,5.');
  }
  await increase.fill('10');
  await select(dialog, 'Criteriul majorării', 'Fără criteriu');
  await add.click();
  await expect(dialog.getByRole('alert')).toHaveText('Alege criteriul majorării.');
  await select(dialog, 'Criteriul majorării', 'Criteriul 01');
  await typeDate(dialog, 'Data deciziei DGRFP', '10.01.2026');
  await add.click();
  await expect(dialog.getByRole('alert')).toHaveText(
    'Data deciziei DGRFP nu poate fi după sfârșitul anului 2025.',
  );
  await typeDate(dialog, 'Data deciziei DGRFP', '10.12.2024');
  await shown(page, info, '40-norma');
  await addFact(dialog);
  await expect(missing).toHaveCount(0);
  await expect(page.locator('.acc-register-item-list')).toContainText('majorare 10%');
  const source = page
    .locator('.acc-year-register > section')
    .filter({ has: page.getByRole('heading', { name: 'Croitorie · CAEN 9529' }) });
  await expect(source.locator('dl')).toContainText('Venit net din normă55.000,00 RON');
  await shown(page, info, '41-evidenta-norma');

  // The norm is the company's, not the page's: it is there after a reload, and is corrected.
  await page.reload();
  const items = page.locator('.acc-register-item-list');
  await expect(items).toContainText('50.000,00');
  await expect(missing).toHaveCount(0);
  await items.getByRole('button', { name: /^Corectează: Norma de venit/ }).click();
  await expect(dialog.getByRole('textbox', { name: 'Majorare (%)', exact: true })).toHaveValue(
    '10',
  );
  await dialog.getByRole('textbox', { name: 'Norma anuală', exact: true }).fill('60.000,00');
  await shown(page, info, '45-corectura');
  await dialog.getByRole('button', { name: 'Salvează corectura', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(items).toContainText('60.000,00');
  await expect(items).not.toContainText('50.000,00');
  await expect(source.locator('dl')).toContainText('Venit net din normă66.000,00 RON');

  // One the engine refuses stays in the form with its reason, and the register as it was.
  await page.route('**/capabilities/questions.answer', (route) =>
    route.fulfill({
      status: 422,
      json: { error: { code: 'INPUT', message: 'Datele nu sunt valide.' } },
    }),
  );
  const chosen = await outsideFact(page, 'Opțiunile pentru CAS și CASS');
  await chosen
    .getByRole('textbox', { name: 'Venitul ales pentru CAS (opțional)', exact: true })
    .fill('60.000,00');
  await chosen.getByRole('button', { name: 'Adaugă', exact: true }).click();
  await expect(chosen.getByRole('alert')).toHaveText('Datele nu sunt valide.');
  await chosen.getByRole('button', { name: 'Renunță', exact: true }).click();
  await expect(items).not.toContainText('Opțiunile pentru CAS și CASS');
  await expect(page.getByRole('main').getByRole('alert')).toHaveCount(0);
  await expect(source).toBeVisible();
  expect(errors).toEqual([]);
});

test('two activities share the books by account, and income from elsewhere counts for CASS', async ({
  page,
  browser,
}, info) => {
  test.setTimeout(180_000);
  const suffix = info.project.name;
  const errors = await signInWithCompany(page, info, 'accounting', `Întâi două ${suffix}`);
  await createCompany(page, `Două activități PFA ${suffix}`, '12345674', '2025');
  await yearOf(page, pfaOf2025);
  await recordHolder(page);
  await recordActivity(page);
  await recordActivity(page, { name: 'Traduceri', caen: '7430', another: true });
  await openSection(page, 'Registre');
  await openTab(page, 'Evidența fiscală');
  const unattributed = page.locator('[data-issue="PIT_SOURCE_UNATTRIBUTED"]');
  await expect(unattributed.first()).toBeVisible();
  let dialog = await outsideFact(page, 'Contul unei activități');
  await select(dialog, 'Activitatea', 'Traduceri');
  await choose(dialog, 'Cont', '704');
  await shown(page, info, '42-contul-activitatii');
  await addFact(dialog, 'Documentul repartizării pe activități');
  await expect(unattributed).toHaveCount(0);
  const translations = page
    .locator('.acc-year-register > section')
    .filter({ has: page.getByRole('heading', { name: 'Traduceri · CAEN 7430' }) });
  await expect(translations).toContainText('60.000,00');

  dialog = await outsideFact(page, 'Alt venit al titularului');
  await select(dialog, 'Felul venitului', 'Chirii');
  await dialog.getByRole('textbox', { name: 'Sumă', exact: true }).fill('30.000,00');
  await select(dialog, 'Impozit reținut integral la sursă', 'Da');
  await dialog.getByRole('textbox', { name: 'CASS reținută', exact: true }).fill('1.000,00');
  await dialog.getByRole('textbox', { name: 'Descriere', exact: true }).fill('Apartament');
  await shown(page, info, '43-alt-venit');
  await addFact(dialog);
  await expect(page.locator('.acc-register-item-list')).toContainText('Chirii · Apartament');
  await expect(
    page.locator('td[data-label="Obligația"]', { hasText: 'CASS pentru alte venituri' }),
  ).toBeVisible();
  const owed = page
    .locator('tr')
    .filter({ has: page.locator('td', { hasText: 'CASS pentru alte venituri' }) });
  await expect(owed.locator('td[data-label="Datorat"]')).toHaveText('2.430,00');
  await expect(owed.locator('td[data-label="Reținut"]')).toHaveText('1.000,00');
  await expect(owed.locator('td[data-label="Diferență de plată"]')).toHaveText('1.430,00');
  await shown(page, info, '44-evidenta-doua');

  // Changing what is added keeps the amount and the document already given.
  dialog = await outsideFact(page, 'Pierdere din anii anteriori');
  await dialog.getByRole('textbox', { name: 'Sumă', exact: true }).fill('500,00');
  await choose(dialog, 'Document', 'certificat.pdf');
  await select(dialog, 'Ce adaugi', 'Ajustare');
  await expect(dialog.getByRole('textbox', { name: 'Sumă', exact: true })).toHaveValue('500,00');
  await expect(dialog.getByRole('combobox', { name: 'Document', exact: true })).toHaveValue(
    'certificat.pdf',
  );
  await dialog.getByRole('button', { name: 'Renunță', exact: true }).click();

  await expect(page.getByText('Complet', { exact: true })).toBeVisible();

  // Someone who may only look finds that the income was stated, not what it is.
  const invited = `bank-${suffix}@example.test`;
  await openSection(page, 'Setări');
  await openTab(page, 'Membri');
  await page.getByLabel('Email', { exact: true }).fill(invited);
  await chooseOption(page.locator('.acc-invite-form'), 'Rol', 'Vizitator');
  await page.getByRole('button', { name: 'Invită', exact: true }).click();
  const address = await page
    .getByRole('textbox', { name: `Link de invitație pentru ${invited}` })
    .inputValue();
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
  await guest.goto(address);
  await guest.getByLabel('Email', { exact: true }).fill(invited);
  await guest.getByLabel('Parolă', { exact: true }).fill('synthetic-browser-password');
  await guest.getByRole('button', { name: 'Intră în cont', exact: true }).click();
  await expect(currentCompany(guest)).toHaveText(`Două activități PFA ${suffix}`);
  await openSection(guest, 'Registre');
  await openTab(guest, 'Evidența fiscală');
  const seen = guest.locator('.acc-register-item-list');
  await expect(seen).toContainText('Alte venituri ale titularului');
  await expect(seen).toContainText('ascuns');
  await expect(seen.getByRole('button')).toHaveCount(0);
  await expect(guest.locator('main')).not.toContainText('Apartament');
  await expect(guest.getByText('Complet fără partea titularului', { exact: true })).toBeVisible();
  const hidden = guest
    .locator('tr')
    .filter({ has: guest.locator('td', { hasText: 'CASS pentru alte venituri' }) });
  await expect(hidden.locator('td[data-label="Datorat"]')).toHaveText('ascuns');
  const due = guest.locator('td[data-label="Datorat"]');
  await expect(due).toHaveText(['ascuns', 'ascuns', 'ascuns', 'ascuns']);
  await shown(guest, info, '46-vizitator');
  await other.close();
  expect(errors).toEqual([]);
});

test('of two people with the holder’s name none is chosen in advance, and a CNP kept stays', async ({
  page,
}, info) => {
  const errors = await signInWithCompany(
    page,
    info,
    'accounting',
    `Doi omonimi PFA ${info.project.name}`,
    '12345674',
  );
  const person = () =>
    capability<{ id: string }>(page, 'parties.create', {
      kind: 'ro_individual',
      country: 'RO',
      name: 'Popescu Ion',
    });
  const people = [await person(), await person()];
  await capability(page, 'profile.record', {
    axis: 'entity.form',
    value: 'pfa',
    effectiveFrom: '2026-01-01',
  });
  await page.reload();
  await openSection(page, 'Setări');
  await openTab(page, 'Titular și activități');
  const form = page.getByRole('form', { name: 'Titular', exact: true });
  await form.getByRole('textbox', { name: 'Nume', exact: true }).fill('Popescu');
  await form.getByRole('textbox', { name: 'Prenume', exact: true }).fill('Ion');
  await form.getByRole('textbox', { name: 'Domiciliul fiscal' }).fill('Str. Exemplu 1, Cluj');
  const asked = form.getByRole('group', { name: /Există deja mai mulți parteneri cu acest nume/ });
  await expect(asked.getByRole('radio')).toHaveCount(3);
  await expect(asked.getByRole('radio', { checked: true })).toHaveCount(0);
  await expect(asked).toContainText('nu pot fi deosebiți aici');
  await shown(page, info, '3d-doi-omonimi');

  // Each has a CNP by now, recorded elsewhere: the one chosen keeps it.
  for (const [index, cnp] of ['2800911170044', '2800911170052'].entries())
    await capability(page, 'parties.recordCnp', { partyId: people[index]!.id, cnp });
  await page.reload();
  await form.getByRole('textbox', { name: 'Nume', exact: true }).fill('Popescu');
  await form.getByRole('textbox', { name: 'Prenume', exact: true }).fill('Ion');
  await form.getByRole('textbox', { name: 'Domiciliul fiscal' }).fill('Str. Exemplu 1, Cluj');
  await expect(asked.getByRole('radio', { checked: true })).toHaveCount(0);
  await asked.getByRole('radio').first().check();
  await form
    .getByRole('textbox', { name: 'CNP (dacă nu este înregistrat)', exact: true })
    .fill('1781105170030');
  await form.getByRole('button', { name: 'Salvează titularul', exact: true }).click();
  await expect(page.getByRole('status')).toContainText(
    'CNP-ul era deja înregistrat și a rămas neschimbat.',
  );
  const { holder } = await capability<{ holder: { partyId: string; cnpRecorded: boolean } }>(
    page,
    'pfa.holder',
  );
  expect(people.map(({ id }) => id)).toContain(holder.partyId);
  expect(holder.cnpRecorded).toBe(true);
  expect(errors).toEqual([]);
});

/** ANAF's own validator of the D212, which the development tools install. */
const officialValidator =
  existsSync('.validators/anaf-saft/duk_SAFT_an_luna/dist/lib/D212Validator.jar') &&
  !!process.env.PATH?.split(':').some((folder) => existsSync(`${folder}/java`));

test('an answer to a notice brings a new preview, and only that one is approved', async ({
  page,
}, info) => {
  test.skip(!officialValidator, 'ANAF’s D212 validator or Java is not installed.');
  test.setTimeout(240_000);
  const suffix = info.project.name;
  const errors = await signInWithCompany(page, info, 'accounting', `Întâi 2024 ${suffix}`);
  await createCompany(page, `Anul 2024 PFA ${suffix}`, '12345674', '2024');
  await yearOf(page, pfaOf2025, { year: '2024' });
  await recordHolder(page);
  await recordActivity(page, { authorizedOn: '20.12.2023' });
  await openSection(page, 'Registre');
  await openTab(page, 'Evidența fiscală');
  await page.getByRole('link', { name: 'Declarația unică', exact: true }).click();
  const form = page.getByRole('form', { name: 'Declarația unică' });
  await form.getByRole('button', { name: 'Pregătește declarația', exact: true }).click();
  const ask = page.getByRole('button', { name: 'Cere previzualizarea autorizării', exact: true });
  await ask.click({ timeout: 60_000 });
  const notices = page.getByRole('list', { name: 'De știut înainte de autorizare' });
  const notice = (text: string) => notices.locator('.acc-notice', { hasText: text });
  const approve = page.getByRole('button', { name: 'Aprobă autorizarea acestui XML', exact: true });
  await expect(notices.locator('.acc-notice')).toHaveCount(3);
  await expect(approve).toBeEnabled();
  await expect(
    notice('alte venituri').getByRole('button', { name: 'Nu există', exact: true }),
  ).toBeVisible();
  await shown(page, info, '60-nespus');

  type Asked = { id: string; previewHash: string; status: string };
  const requests = async () =>
    (await capability<{ items: Asked[] }>(page, 'actions.list', { limit: 200 })).items;
  const [first] = await requests();
  await notice('nu trec prin încasări').getByRole('button', { name: 'Nu există' }).click();
  // The new preview takes the old one's place, without the notice that was answered.
  await expect(notices.locator('.acc-notice')).toHaveCount(2);
  await expect(notice('nu trec prin încasări')).toHaveCount(0);
  await expect(approve).toBeEnabled();
  expect(await requests()).toHaveLength(2);
  // The old one is refused, as it says what no longer holds.
  const company = new URL(page.url()).searchParams.get('company')!;
  const refused = await page.request.post(
    `/api/accounting/v1/companies/${company}/capabilities/actions.approve`,
    {
      headers: { Origin: new URL(page.url()).origin, 'Idempotency-Key': crypto.randomUUID() },
      data: { id: first!.id, previewHash: first!.previewHash },
    },
  );
  expect(refused.status()).toBe(409);
  expect(await refused.json()).toMatchObject({ error: { code: 'STALE' } });

  // An income changes the return itself: it is prepared again before any approval.
  await notice('alte venituri')
    .getByRole('button', { name: 'Alt venit al titularului', exact: true })
    .click();
  const dialog = page.getByRole('dialog', { name: 'Din afara registrelor' });
  await select(dialog, 'Felul venitului', 'Dividende');
  await dialog.getByRole('textbox', { name: 'Sumă', exact: true }).fill('10.000,00');
  await select(dialog, 'Impozit reținut integral la sursă', 'Da');
  await dialog.getByRole('textbox', { name: 'Descriere', exact: true }).fill('Dividende 2024');
  await addFact(dialog);
  await expect(
    page.getByText('Declarația nu mai corespunde datelor înregistrate.', { exact: false }),
  ).toBeVisible();
  await expect(approve).toBeDisabled();
  await shown(page, info, '61-de-pregatit-din-nou');
  // The structure of 2024 has no place for that income here, so it is taken back as none.
  await page.getByText('Pregătește o versiune nouă', { exact: true }).click();
  await page.getByRole('button', { name: /^Scoate: Alt venit al titularului/ }).click();
  const last = page.getByRole('dialog', { name: 'Scoți ultima înregistrare?' });
  await expect(last).toContainText('în 2024 titularul nu a avut alte venituri');
  await last.getByRole('button', { name: 'Scoate și declară că nu există', exact: true }).click();
  await expect(last).toHaveCount(0);

  // A base chosen for CAS changes the return too, and the new version carries it.
  await notice('CASS prin opțiune')
    .getByRole('button', { name: 'Opțiunile pentru CAS și CASS', exact: true })
    .click();
  await dialog
    .getByRole('textbox', { name: 'Venitul ales pentru CAS (opțional)', exact: true })
    .fill('50.000,00');
  await dialog.getByRole('button', { name: 'Adaugă', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(notices).toHaveCount(0);
  await expect(approve).toBeDisabled();
  await form.getByRole('button', { name: 'Pregătește versiunea nouă', exact: true }).click();
  await expect(page.locator('td[data-label="Versiunea anterioară"]').first()).toBeVisible({
    timeout: 60_000,
  });

  await ask.click();
  await expect(approve).toBeEnabled();
  await approve.click();
  await expect(page.getByRole('status').first()).toContainText(
    'Previzualizarea exactă a fost aprobată.',
  );
  await page.getByRole('button', { name: 'Autorizează declarația', exact: true }).click();
  await expect(page.getByRole('status').first()).toContainText(
    'Declarația a fost autorizată pe XML-ul verificat.',
  );
  const { items: returns } = await capability<{ items: { state: string }[] }>(
    page,
    'declarations.list',
  );
  expect(returns.map((item) => item.state).sort()).toEqual(['authorized', 'superseded']);
  await shown(page, info, '62-autorizata');
  expect(errors).toEqual([]);
});

test('the list of losses keeps those of the books, says what it replaces and asks before the last goes', async ({
  page,
}, info) => {
  test.setTimeout(180_000);
  const suffix = info.project.name;
  const errors = await signInWithCompany(page, info, 'accounting', `Întâi pierderi ${suffix}`);
  await createCompany(page, `Pierderi PFA ${suffix}`, '12345674', '2025');
  await yearOf(page, pfaOf2025, { year: '2025', amount: '-4000.00', account: '627' });
  await recordHolder(page);
  await recordActivity(page, { authorizedOn: '20.12.2024' });
  await capability(page, 'years.create', {
    kind: 'financial',
    label: '2026',
    from: '2026-01-01',
    to: '2026-12-31',
  });
  await page.reload();
  await openSection(page, 'Registre');
  await openTab(page, 'Evidența fiscală');
  await chooseYear(page, '2026');
  const main = page.locator('.acc-year-register');
  await expect(main.locator('dl').first()).toContainText('Pierderi reportate4.000,00 RON');

  let dialog = await outsideFact(page, 'Pierdere din anii anteriori');
  await expect(dialog).toContainText('Scrie toate pierderile rămase la sfârșitul anului 2025');
  await expect(dialog).toContainText('pierdere din 2025 · 4.000,00 RON');
  await dialog.getByRole('textbox', { name: 'Anul pierderii', exact: true }).fill('2023');
  await dialog.getByRole('textbox', { name: 'Sumă', exact: true }).fill('10.000,00');
  await dialog.getByRole('button', { name: 'Adaugă-le în listă', exact: true }).click();
  await shown(page, info, '70-pierderi');
  await addFact(dialog);
  const items = page.locator('.acc-register-item-list');
  await expect(items).toContainText('din 2023');
  await expect(items).toContainText('din 2025');
  await expect(main.locator('dl').first()).toContainText('Pierderi reportate14.000,00 RON');

  // A second loss of one year takes the first's place only after that is said.
  dialog = await outsideFact(page, 'Pierdere din anii anteriori');
  await dialog.getByRole('textbox', { name: 'Anul pierderii', exact: true }).fill('2023');
  await dialog.getByRole('textbox', { name: 'Sumă', exact: true }).fill('6.000,00');
  await dialog.getByRole('button', { name: 'Adaugă', exact: true }).click();
  await expect(dialog).toContainText('Înlocuiește ce este înregistrat: din 2023 · 10.000,00 RON');
  await shown(page, info, '71-inlocuieste');
  await dialog.getByRole('button', { name: 'Înlocuiește', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(items).toContainText('6.000,00');
  await expect(items).not.toContainText('10.000,00');

  // One of two is taken out at once; the last one is asked about.
  await items.getByRole('button', { name: /^Scoate: .*din 2023/ }).click();
  await expect(items).not.toContainText('din 2023');
  await items.getByRole('button', { name: /^Scoate: .*din 2025/ }).click();
  const last = page.getByRole('dialog', { name: 'Scoți ultima înregistrare?' });
  await expect(last).toContainText(
    'rămâne declarat că la sfârșitul anului 2025 nu mai era nicio pierdere de recuperat',
  );
  await shown(page, info, '72-ultima');
  await last.getByRole('button', { name: 'Renunță', exact: true }).click();
  await expect(items).toContainText('din 2025');
  await items.getByRole('button', { name: /^Scoate: .*din 2025/ }).click();
  await last.getByRole('button', { name: 'Scoate și declară că nu există', exact: true }).click();
  await expect(items).toContainText('Nicio pierdere de recuperat');

  // The other activities are one total: a second one says what it replaces.
  const others = 'Toate celelalte activități independente';
  dialog = await outsideFact(page, others);
  await expect(dialog).toContainText('Scrie totalul pentru toate celelalte activități');
  await dialog.getByRole('textbox', { name: 'Venitul total', exact: true }).fill('10.000,00');
  await addFact(dialog);
  dialog = await outsideFact(page, others);
  await expect(dialog).toContainText('Înlocuiește ce este înregistrat: 10.000,00 RON');
  await dialog.getByRole('button', { name: 'Renunță', exact: true }).click();
  expect(errors).toEqual([]);
});

const subjectKinds: Record<string, string> = { 'pit.car': 'vehicle', 'pit.losses': 'sourceYear' };
/** Asks a question as the engine or an agent would, and opens it. */
async function openQuestion(page: Page, kind: string, id: string, params: object) {
  const question = await capability<{ id: string }>(page, 'questions.ask', {
    kind,
    subject: { kind: subjectKinds[kind] ?? 'year', id },
    params,
  });
  return openQuestionById(page, question.id);
}
async function openQuestionById(page: Page, id: string) {
  const url = new URL(page.url());
  url.search = new URLSearchParams({
    company: url.searchParams.get('company')!,
    view: 'questions',
    question: id,
  }).toString();
  await page.goto(url.toString());
  return page.locator(`[data-question-id="${id}"]`);
}
async function answerQuestion(page: Page, card: Locator) {
  await card.getByRole('button', { name: 'Păstrează răspunsul', exact: true }).click();
  await expect(page.getByRole('status').first()).toContainText('Răspunsul a fost păstrat');
  await expect(card.getByRole('heading', { name: 'Răspuns păstrat', exact: true })).toBeVisible();
}

test('figures of an earlier year, the user of a car and a year of purchases are answered', async ({
  page,
}, info) => {
  test.setTimeout(180_000);
  const suffix = info.project.name;
  const errors = await signInWithCompany(page, info, 'accounting', `Întrebări PFA ${suffix}`);
  await capability(page, 'profile.record', {
    axis: 'entity.form',
    value: 'pfa',
    effectiveFrom: '2026-01-01',
  });
  await evidence(page, 'certificat.pdf', 'Certificat sintetic');

  const figures = await openQuestion(page, 'year.figures', '2025', {
    year: 2025,
    figures: ['totalRevenue', 'averageEmployees', 'euGoodsAcquisitions'],
  });
  // The figures are asked by their names, not by the engine's codes.
  await expect(figures).toContainText('veniturile totale; numărul mediu de salariați');
  await figures.getByLabel('Venituri totale', { exact: true }).fill('120.000,50');
  await figures.getByLabel('Număr mediu de salariați', { exact: true }).fill('0');
  await figures
    .getByRole('combobox', { name: 'Achiziții de bunuri din alte state UE', exact: true })
    .selectOption({ label: 'Nu' });
  await figures
    .getByRole('listbox', { name: 'Documente justificative', exact: true })
    .selectOption({ label: 'certificat.pdf' });
  await shown(page, info, '50-cifre-2025');
  await answerQuestion(page, figures);

  // The holder uses it or an employee does: a PFA has no members to choose from.
  const car = await openQuestion(page, 'pit.car', 'CJ01ABC', {});
  await expect(car.getByRole('combobox', { name: /^Membrul care îl folosește/ })).toHaveCount(0);
  await car
    .getByRole('combobox', { name: 'Este autoturism', exact: true })
    .selectOption({ label: 'Da' });
  await car
    .getByRole('combobox', { name: 'Cine îl folosește', exact: true })
    .selectOption({ label: 'Titularul sau un membru al întreprinderii familiale' });
  await typeDate(car, 'De la', '01.01.2026');
  await shown(page, info, '51-autoturism');
  await answerQuestion(page, car);

  // Two purchases of the year; the question speaks for the first alone, and shows it alone.
  await capability(page, 'treasury.createAccount', {
    kind: 'bank',
    name: 'Cont curent',
    iban,
    currency: 'RON',
    ledgerAccount: '5121',
    openedOn: '2026-01-01',
  });
  const { items: years } = await capability<{ items: { id: string }[] }>(page, 'years.list');
  const statement = await evidence(
    page,
    'extras.xml',
    camt({
      opening: '2000.00',
      closing: '800.00',
      entries: [
        { amount: '900.00', text: 'Scaun de birou', date: '2026-10-05' },
        { amount: '300.00', text: 'Tastatura', date: '2026-10-06' },
      ]
        .map((entry, index) => camtEntry({ ...entry, bankRef: `AN-${index}` }))
        .join(''),
    }),
    'application/xml',
  );
  await capability(page, 'bank.import', {
    evidenceId: statement.id,
    financialYearId: years[0]!.id,
  });
  await settle(page, '-900.00', '604');
  await settle(page, '-300.00', '604');
  const { entries } = await capability<{ entries: { seq: number; date: string }[] }>(
    page,
    'ledger.journal',
    { from: '2026-01-01', to: '2026-12-31' },
  );
  const chair = entries.find((entry) => entry.date === '2026-10-05')!;
  const purchases = await openQuestion(page, 'pit.asset', '2026', {
    account: '604',
    amount: '900.00',
    date: '2026-10-05',
    covers: 'year',
    largest: '900.00',
    last: '2026-10-05',
    shown: [chair.seq],
  });
  const list = purchases.getByRole('table', { name: 'Achizițiile întrebate' });
  await expect(list.locator('tbody tr')).toHaveCount(1);
  await expect(list).toContainText('05.10.2026');
  await expect(list).toContainText('900,00');
  await purchases
    .getByRole('combobox', { name: 'Este mijloc fix', exact: true })
    .selectOption({ label: 'Nu' });
  await purchases.getByLabel('Ce s-a cumpărat', { exact: true }).fill('Un scaun de birou');
  await typeDate(purchases, 'Verificat până la', '05.10.2026');
  await shown(page, info, '52-achizitiile-anului');
  await answerQuestion(page, purchases);
  expect(errors).toEqual([]);
});

test('a daily run is turned on and off; one that cannot run says why', async ({ page }, info) => {
  const errors = await signInWithCompany(
    page,
    info,
    'accounting',
    `Preluări ${info.project.name} SRL`,
  );
  // BNR's run reads its site at once, so the browser sees the engine's answers without the run.
  let enabled = false;
  const runs = () =>
    ['spv.sync', 'fx.importBnr'].map((kind) => {
      const on = enabled && kind === 'fx.importBnr';
      return {
        kind,
        enabled: on,
        by: null,
        nextRunAt: on ? '2026-11-18T13:00:00.000Z' : null,
        paused: false,
        running: false,
        lastSuccess: on ? { at: '2026-11-17T10:00:00.000Z' } : null,
        lastFailure: null,
        failing: false,
      };
    });
  const asked: unknown[] = [];
  await page.route('**/capabilities/automation.schedules.*', async (route) => {
    const operation = route.request().url().split('/capabilities/')[1];
    const input = route.request().postDataJSON() as { kind?: string };
    if (operation === 'automation.schedules.list')
      return route.fulfill({ json: { items: runs() } });
    // The SPV's goes to the engine, which has no connection to it here.
    if (input.kind === 'spv.sync') return route.continue();
    asked.push([operation, input]);
    enabled = operation === 'automation.schedules.enable';
    return route.fulfill({ json: runs()[1] });
  });
  await openSection(page, 'Setări');
  await openTab(page, 'Preluări zilnice');
  const bnr = page.locator('[data-run="fx.importBnr"]');
  await expect(bnr).toContainText('Oprită');
  await bnr.getByRole('button', { name: 'Pornește: Cursurile BNR', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Preluarea zilnică a fost pornită.');
  await expect(bnr).toContainText('Pornită');
  await expect(bnr).toContainText('18.11.2026, 15:00');
  const spv = page.locator('[data-run="spv.sync"]');
  await spv.getByRole('button', { name: 'Pornește: Mesajele SPV', exact: true }).click();
  await expect(spv.getByRole('alert')).toHaveText('Conexiunea cu SPV nu este configurată.');
  await expect(spv).toContainText('Oprită');
  await shown(page, info, '53-preluari');
  await bnr.getByRole('button', { name: 'Oprește: Cursurile BNR', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Preluarea zilnică a fost oprită.');
  await expect(bnr).toContainText('Oprită');
  expect(asked).toEqual([
    ['automation.schedules.enable', { kind: 'fx.importBnr' }],
    ['automation.schedules.disable', { kind: 'fx.importBnr' }],
  ]);
  expect(errors).toEqual([]);
});
