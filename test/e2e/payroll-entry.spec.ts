import type { Locator, Page, Request } from '@playwright/test';
import { e2eClock } from '../../playwright.config';
import { capability, evidence } from './support/books';
import { approveInPlace, choose, select } from './support/entry';
import { signInWithCompany } from './support/session';
import { chooseTheme, currentCompany, openSection, openTab, typeDate } from './support/shell';
import { expect, test } from './support/test';

/** A synthetic CNP: its first twelve digits, then the control digit. */
function cnp(digits: string) {
  const sum = [...digits].reduce(
    (total, digit, index) => total + Number(digit) * Number('279146358279'[index]),
    0,
  );
  return `${digits}${sum % 11 === 10 ? 1 : sum % 11}`;
}
const anaCnp = cnp('290050112345');
const ionCnp = cnp('188020312345');
const ana = 'Exemplu Ana';
const ion = 'Model Ion';

test.use({ actionTimeout: 15000 });

const noOverflow = async (page: Page) =>
  expect(
    await page.evaluate(() => window.document.documentElement.scrollWidth <= window.innerWidth),
  ).toBe(true);

/** An SRL that employs, with ANAF as a partner and a document to cite. */
async function employerCompany(page: Page, employer: 'yes' | 'no' = 'yes') {
  // The engine proposes some entries by itself, at a moment no test chooses.
  await capability(page, 'automation.pause', {
    scope: 'company',
    reason: 'Propunerile se pregătesc în test.',
  });
  const proof = await evidence(page, 'dovada.pdf', 'Document sintetic');
  for (const [axis, value] of Object.entries({ 'entity.form': 'srl', employer }))
    await capability(page, 'profile.record', {
      axis,
      value,
      effectiveFrom: '2026-01-01',
      evidenceId: proof.id,
    });
  await capability(page, 'parties.create', {
    kind: 'ro_public_institution',
    country: 'RO',
    name: 'ANAF',
  });
  return proof;
}

const openPayroll = async (page: Page, month = '2026-10') => {
  await page.reload();
  await openSection(page, 'Registre');
  await openTab(page, 'Salarii');
  const url = new URL(page.url());
  url.searchParams.set('registerMonth', month);
  await page.goto(url.pathname + url.search);
  await expect(page.getByRole('heading', { level: 2, name: 'Salarii', exact: true })).toBeVisible();
};

async function addEmployee(page: Page, [last, first]: [string, string], code: string) {
  await page.getByRole('button', { name: 'Adaugă un salariat', exact: true }).click();
  const form = page.getByRole('form', { name: 'Salariat nou', exact: true });
  await expect(form.getByRole('textbox', { name: 'Nume', exact: true })).toBeFocused();
  await form.getByRole('textbox', { name: 'Nume', exact: true }).fill(last);
  await form.getByRole('textbox', { name: 'Prenume', exact: true }).fill(first);
  await form.getByRole('textbox', { name: 'CNP', exact: true }).fill(code);
  await choose(form, 'Casa de asigurări de sănătate', 'CAS Galați');
  await form.getByRole('button', { name: 'Înregistrează salariatul', exact: true }).click();
  return form;
}

async function fillContract(
  form: Locator,
  { number, start, salary }: { number: string; start: string; salary: string },
) {
  await form.getByRole('textbox', { name: 'Numărul contractului', exact: true }).fill(number);
  await typeDate(form, 'Data începerii', start);
  await form.getByRole('textbox', { name: 'Salariul de bază lunar', exact: true }).fill(salary);
  await form.getByRole('textbox', { name: 'Ore pe zi', exact: true }).fill('8');
  await select(form, 'Funcția de bază', 'Da');
  await form.getByRole('textbox', { name: 'Codul ocupației (COR)', exact: true }).fill('251201');
  await form.getByRole('textbox', { name: 'Persoane în întreținere', exact: true }).fill('0');
  await form.getByRole('textbox', { name: 'Copii înscriși la școală', exact: true }).fill('0');
  await form.getByRole('button', { name: 'Înregistrează contractul', exact: true }).click();
  await expect(form).toHaveCount(0);
}

const monthOf = (page: Page, month = 'octombrie 2026') =>
  page.getByRole('region', { name: `Salariile lunii ${month}`, exact: true });
/** A person's row in the month's result. */
const resultOf = (page: Page, name: string) =>
  monthOf(page)
    .locator('.acc-register-table tbody tr')
    .filter({ has: page.locator('td[data-label="Salariat"]', { hasText: name }) });
const cellOf = (row: Locator, label: string) => row.locator(`td[data-label="${label}"]`);

/** Answers a question of the month that nobody had anything to declare to. */
async function answerNone(page: Page, title: string) {
  await monthOf(page).getByRole('button', { name: title, exact: true }).click();
  const question = page.getByRole('region', { name: title, exact: true });
  await question.getByRole('button', { name: 'Păstrează răspunsul', exact: true }).click();
  // The answer is on the page, and the question keeps the focus, to be answered anew.
  await expect(question.getByRole('button', { name: title, exact: true })).toBeFocused();
}

/** Hires a person through the engine, where a test is not about the forms. */
async function hire(page: Page, [lastName, firstName]: [string, string], code: string) {
  const employee = await capability<{ id: string }>(page, 'payroll.employees.record', {
    lastName,
    firstName,
    cnp: code,
    healthFund: 'RO-GL',
  });
  await capability(page, 'payroll.contracts.record', {
    employeeId: employee.id,
    number: `CIM-${lastName}`,
    startDate: '2026-01-05',
    effectiveFrom: '2026-01-05',
    baseSalary: '6000',
    dailyHours: 8,
    mainJob: true,
    occupation: '251201',
  });
  return employee;
}

test('a month’s payroll goes from the first employee to its booking and its correction', async ({
  page,
}, info) => {
  test.setTimeout(240000);
  const said: string[] = [];
  const addresses: string[] = [];
  page.on('console', (message) => said.push(message.text()));
  page.on('request', (request: Request) => addresses.push(request.url()));
  const errors = await signInWithCompany(
    page,
    info,
    'accounting',
    `Salarii ${info.project.name} SRL`,
  );
  await employerCompany(page);
  await openPayroll(page);
  const shot = (name: string) =>
    page.screenshot({ path: info.outputPath(`${name}.png`), fullPage: true });

  // 1 and 2: the employees and their contracts.
  await expect(page.getByText('Nu există salariați înregistrați.', { exact: true })).toBeVisible();
  const refused = await addEmployee(page, ['Exemplu', 'Ana'], '2900501123450');
  await expect(refused).toContainText('CNP-ul nu este corect. Verificați cele 13 cifre.');
  await shot('salariat-refuzat');
  await refused.getByRole('textbox', { name: 'CNP', exact: true }).fill(anaCnp);
  await refused.getByRole('textbox', { name: 'CNP', exact: true }).press('Enter');
  const anaContract = page.getByRole('form', { name: `Contract nou · ${ana}`, exact: true });
  await expect(anaContract).toBeVisible();
  await shot('contract-nou');
  await fillContract(anaContract, { number: 'CIM-1', start: '05.01.2026', salary: '6000' });
  // The same person again: the refusal does not repeat the CNP.
  const twice = await addEmployee(page, ['Exemplu', 'Ana'], anaCnp);
  await expect(twice.getByRole('alert')).toBeVisible();
  await expect(twice.getByRole('alert')).not.toContainText(anaCnp);
  await twice.getByRole('button', { name: 'Renunță', exact: true }).click();
  await addEmployee(page, ['Model', 'Ion'], ionCnp);
  await fillContract(page.getByRole('form', { name: `Contract nou · ${ion}`, exact: true }), {
    number: 'CIM-2',
    start: '05.01.2026',
    salary: '5000',
  });
  // Later terms, from a day on.
  await page
    .getByRole('button', { name: `Modifică contractul: ${ion}, contractul CIM-2`, exact: true })
    .click();
  const change = page.getByRole('form', { name: `Modifică contractul CIM-2 · ${ion}` });
  await typeDate(change, 'Modificarea se aplică din', '01.10.2026');
  await change.getByRole('textbox', { name: 'Salariul de bază lunar', exact: true }).fill('5500');
  await change.getByRole('button', { name: 'Înregistrează modificarea', exact: true }).click();
  await expect(change).toHaveCount(0);
  const people = page.getByRole('region', { name: 'Salariați și contracte', exact: true });
  await expect(people).toContainText('5.500,00');
  await people.getByText('Condiții anterioare', { exact: true }).click();
  await expect(people.locator('details')).toContainText('din 05.01.2026: 5.000,00');
  await noOverflow(page);
  await shot('salariati');

  // 3: the month's questions; the month is not computed without them.
  const month = monthOf(page);
  await month.getByRole('button', { name: 'Calculează salariile', exact: true }).click();
  await expect(month.getByRole('alert')).toContainText('Răspundeți la întrebarea despre absențe.');
  await month.getByRole('button', { name: 'Absențe · octombrie 2026', exact: true }).click();
  const absences = page.getByRole('region', { name: 'Absențe · octombrie 2026', exact: true });
  await absences.getByRole('button', { name: 'Adaugă o absență', exact: true }).click();
  const row = absences.getByRole('group', { name: 'Absența 1' });
  await expect(row.getByRole('combobox', { name: 'Salariat', exact: true })).toBeFocused();
  await row.getByRole('combobox', { name: 'Salariat', exact: true }).selectOption({ label: ion });
  await row
    .getByRole('combobox', { name: 'Felul absenței', exact: true })
    .selectOption({ label: 'Concediu fără plată' });
  await typeDate(row, 'Prima zi', '05.10.2026');
  await typeDate(row, 'Ultima zi', '06.10.2026');
  await shot('absente');
  await absences.getByRole('button', { name: 'Păstrează răspunsul', exact: true }).click();
  await expect(month).toContainText(`${ion}: concediu fără plată`);
  await answerNone(page, 'Avantaje în natură · octombrie 2026');
  await expect(month).toContainText('Niciun salariat nu a primit avantaje în natură.');
  await expect(month).toContainText('Salariatul a avut concediu fără plată');
  await month.getByRole('button', { name: `Completează luna: ${ion}, contractul CIM-2` }).click();
  const entry = page.getByRole('form', { name: `${ion} · contractul CIM-2 · octombrie 2026` });
  await entry.getByRole('textbox', { name: 'Zile active (opțional)', exact: true }).fill('20');
  await entry.getByRole('button', { name: 'Păstrează pentru calcul', exact: true }).click();
  await expect(entry).toHaveCount(0);

  // 4: the computation, first with a problem that leads back to the month's form.
  await month.getByRole('button', { name: 'Calculează salariile', exact: true }).click();
  await expect(month.getByRole('heading', { name: 'Rezultatul calculului' })).toBeFocused();
  await expect(cellOf(resultOf(page, ion), 'Rezultat')).toHaveText('Necalculat');
  await expect(cellOf(resultOf(page, ana), 'Brut în bani')).toHaveText('6.000,00');
  const problems = month.getByRole('list', { name: 'Probleme de rezolvat', exact: true });
  await expect(problems).toContainText('completați sumele lunii');
  await expect(month).toContainText('se poate înregistra după rezolvarea problemelor');
  await noOverflow(page);
  await shot('cu-probleme');
  await problems.getByRole('button', { name: /^Completează luna: / }).click();
  await expect(entry).toContainText('completați sumele lunii');
  await entry.getByRole('button', { name: 'Adaugă o sumă', exact: true }).click();
  await select(entry, 'Felul sumei', 'Salariu de bază');
  await entry.getByRole('textbox', { name: 'Suma brută', exact: true }).fill('5000');
  await shot('datele-lunii');
  await entry.getByRole('button', { name: 'Păstrează pentru calcul', exact: true }).click();
  await month.getByRole('button', { name: 'Calculează din nou', exact: true }).click();
  await expect(cellOf(resultOf(page, ion), 'Brut în bani')).toHaveText('5.000,00');
  await expect(problems).toHaveCount(0);

  // 5: the booking. A computation made again after the proposal leaves the proposal behind.
  const booking = month.getByRole('form', { name: 'Înregistrarea statului de plată' });
  await booking.getByRole('button', { name: 'Pregătește înregistrarea', exact: true }).click();
  await expect(month.locator('.acc-proposal')).toContainText('641');
  // A press within 0.6 s of the last computation is taken for the second of a double click.
  await page.waitForTimeout(700);
  await month.getByRole('button', { name: 'Calculează din nou', exact: true }).click();
  await expect(month).toContainText('nu mai poate fi înregistrată: calculul a fost înlocuit');
  await expect(month.locator('.acc-proposal')).toHaveCount(0);
  await shot('calcul-inlocuit');
  await booking.getByRole('button', { name: 'Actualizează propunerea', exact: true }).click();
  await expect(month.locator('.acc-proposal')).toContainText('11.000,00');
  await noOverflow(page);
  await shot('propunere');
  await approveInPlace(month);
  await expect(month).toContainText('Salariile lunii octombrie 2026 sunt înregistrate prin');
  await expect(month.getByRole('link', { name: 'D112', exact: true })).toHaveAttribute(
    'href',
    /return=D112%7C2026-10/,
  );
  await expect(month.getByRole('link', { name: 'Bancă', exact: true })).toHaveAttribute(
    'href',
    /view=bank/,
  );
  const runs = page.getByRole('region', { name: 'State de plată', exact: true });
  await expect(runs.locator('tbody tr').first()).toContainText('Înregistrat');
  await expect(runs).toContainText('Înlocuit de un calcul nou');
  await shot('inregistrat');

  // A month already booked is computed again only as a correction, which is booked by itself.
  await openPayroll(page);
  await expect(month).toContainText('date preluate din statul de plată înregistrat');
  // A month booked as it was stated asks nothing and warns of nothing.
  await expect(month).not.toContainText('Salariatul a avut concediu fără plată');
  await expect(month.locator('.acc-error')).toHaveCount(0);
  await expect(month.getByText('nu mai corespund')).toHaveCount(0);
  await shot('vizita-noua');
  await month.getByRole('button', { name: `Completează luna: ${ion}, contractul CIM-2` }).click();
  await expect(
    entry.getByRole('textbox', { name: 'Zile active (opțional)', exact: true }),
  ).toHaveValue('20');
  await entry.getByRole('textbox', { name: 'Suma brută', exact: true }).fill('5200');
  await entry.getByRole('button', { name: 'Păstrează pentru calcul', exact: true }).click();
  await select(month, 'Motivul corecției', 'O eroare găsită după înregistrare');
  await choose(month, 'Documentul corecției', 'dovada');
  await month.getByRole('button', { name: 'Calculează corecția', exact: true }).click();
  await expect(
    month.getByRole('heading', { name: 'Rezultatul calculului, corecția nr. 1', exact: true }),
  ).toBeFocused();
  await expect(month).toContainText('s-a făcut un calcul nou, neînregistrat');
  await expect(cellOf(resultOf(page, ion), 'Brut în bani')).toHaveText('5.200,00');
  await expect(cellOf(resultOf(page, ana), 'Net în calculul precedent')).toHaveText(
    await cellOf(resultOf(page, ana), 'Net').innerText(),
  );
  await noOverflow(page);
  await shot('corectie');
  await booking.getByRole('button', { name: 'Pregătește înregistrarea', exact: true }).click();
  await expect(month.locator('.acc-proposal')).toContainText('200,00');
  // More than the base salary gives for the days worked: the reviewer confirms both figures.
  const confirmed = month.getByRole('checkbox', { name: /5\.200,00 lei.*5\.000,00 lei/ });
  await expect(
    month.getByRole('button', { name: 'Aprobă această versiune', exact: true }),
  ).toBeDisabled();
  await confirmed.check();
  await approveInPlace(month);
  await expect(month).toContainText('Corecția nr. 1 a lunii octombrie 2026');
  await expect(month).not.toContainText('neînregistrat.');
  await expect(runs).toContainText('Înregistrat, apoi corectat');
  await chooseTheme(page, 'Întunecat');
  await noOverflow(page);
  await shot('corectie-inregistrata-intunecat');
  await chooseTheme(page, 'Sistem');

  // The CNPs were typed once: on no screen, in no address and in no message since.
  for (const code of [anaCnp, ionCnp]) {
    expect(await page.content()).not.toContain(code);
    expect(addresses.join('\n')).not.toContain(code);
    expect(said.join('\n')).not.toContain(code);
  }
  expect(errors).toEqual([]);
});

test('a certificate is entered with the answer it belongs to, and its CNP is not shown again', async ({
  page,
}, info) => {
  test.setTimeout(120000);
  const errors = await signInWithCompany(
    page,
    info,
    'accounting',
    `Certificat ${info.project.name} SRL`,
  );
  await employerCompany(page);
  await hire(page, ['Exemplu', 'Ana'], anaCnp);
  await openPayroll(page);
  const month = monthOf(page);
  await month.getByRole('button', { name: 'Absențe · octombrie 2026', exact: true }).click();
  const absences = page.getByRole('region', { name: 'Absențe · octombrie 2026', exact: true });
  await absences.getByRole('button', { name: 'Adaugă o absență', exact: true }).click();
  const row = absences.getByRole('group', { name: 'Absența 1' });
  await row.getByRole('combobox', { name: 'Salariat', exact: true }).selectOption({ label: ana });
  await row
    .getByRole('combobox', { name: 'Felul absenței', exact: true })
    .selectOption({ label: 'Concediu medical' });
  await typeDate(row, 'Prima zi', '12.10.2026');
  await typeDate(row, 'Ultima zi', '16.10.2026');
  await row.getByRole('textbox', { name: /^Codul de indemnizație/ }).fill('09');
  await row
    .getByRole('combobox', { name: /^Certificatul medical/ })
    .selectOption({ label: 'dovada.pdf' });
  await absences.getByRole('button', { name: 'Păstrează răspunsul', exact: true }).click();
  await answerNone(page, 'Avantaje în natură · octombrie 2026');
  await month.getByRole('button', { name: 'Calculează salariile', exact: true }).click();
  await expect(month).toContainText('Completați datele certificatului medical.');
  await month.getByRole('button', { name: /^Completează luna/ }).click();
  const entry = page.getByRole('form', { name: `${ana} · contractul CIM-Exemplu` });
  await entry.getByRole('textbox', { name: 'Seria', exact: true }).fill('CCMAA');
  await entry.getByRole('textbox', { name: 'Numărul', exact: true }).fill('1234567');
  await typeDate(entry, 'Data acordării', '12.10.2026');
  await select(entry, 'Cine l-a eliberat', 'Medicul de familie');
  await entry.getByRole('textbox', { name: 'Codul de diagnostic', exact: true }).fill('465');
  await select(entry, 'Internare în spital', 'Nu');
  const child = cnp('522010112345');
  await entry.getByRole('textbox', { name: 'CNP-ul copilului', exact: true }).fill(child);
  await page.screenshot({ path: info.outputPath('certificat.png'), fullPage: true });
  await entry.getByRole('button', { name: 'Păstrează pentru calcul', exact: true }).click();
  await month.getByRole('button', { name: 'Calculează salariile', exact: true }).click();
  // Without six months of payroll in the books, the engine asks for the base.
  const problems = month.getByRole('list', { name: 'Probleme de rezolvat', exact: true });
  await expect(problems).toContainText('completați baza din adeverința de stagiu');
  await problems.getByRole('button', { name: /^Completează luna: / }).click();
  // The child's CNP is held, and not shown again.
  await expect(entry.getByRole('textbox', { name: 'CNP-ul copilului', exact: true })).toHaveValue(
    '',
  );
  await expect(entry).toContainText('CNP-ul a fost introdus.');
  await entry
    .getByRole('textbox', { name: 'Venituri asigurate (opțional)', exact: true })
    .fill('36000');
  await entry.getByRole('textbox', { name: 'Zile de stagiu (opțional)', exact: true }).fill('126');
  await entry.getByRole('button', { name: 'Păstrează pentru calcul', exact: true }).click();
  await month.getByRole('button', { name: 'Calculează din nou', exact: true }).click();
  await expect(problems).toHaveCount(0);
  await expect(cellOf(resultOf(page, ana), 'Net')).not.toHaveText('0,00');
  // Once computed, the screen holds neither the CNP nor the diagnosis, and asks for nothing.
  await expect(month).toContainText('date preluate din ultimul calcul');
  await expect(month).not.toContainText('Completați datele certificatului medical.');
  await month.getByRole('button', { name: /^Completează luna/ }).click();
  await expect(entry.getByRole('textbox', { name: 'Seria', exact: true })).toHaveValue('CCMAA');
  await expect(
    entry.getByRole('textbox', { name: 'Codul de diagnostic', exact: true }),
  ).toHaveValue('');
  await expect(entry).not.toContainText('CNP-ul a fost introdus.');
  await noOverflow(page);
  expect(await page.content()).not.toContain(child);
  expect(errors).toEqual([]);
});

test('a refused booking names the next step, and a member without the right sees no payroll', async ({
  page,
  browser,
}, info) => {
  test.setTimeout(120000);
  const name = `Refuz salarii ${info.project.name} SRL`;
  const errors = await signInWithCompany(page, info, 'accounting', name);
  await employerCompany(page, 'no');
  await hire(page, ['Exemplu', 'Ana'], anaCnp);
  await openPayroll(page);
  const month = monthOf(page);
  await answerNone(page, 'Absențe · octombrie 2026');
  await answerNone(page, 'Avantaje în natură · octombrie 2026');
  await month.getByRole('button', { name: 'Calculează salariile', exact: true }).click();
  await month.getByRole('button', { name: 'Pregătește înregistrarea', exact: true }).click();
  await expect(month).toContainText('Compania nu este înregistrată ca angajator.');
  await expect(month.locator('.acc-proposal')).toHaveCount(0);
  const next = month.getByRole('link', { name: 'Completează datele companiei', exact: true });
  await next.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath('refuz.png'), fullPage: true });
  await expect(next).toHaveAttribute('href', /view=settings/);

  const email = `bank-${info.project.name}@example.test`;
  const { token } = await capability<{ token: string }>(page, 'company.invite', {
    email,
    role: 'viewer',
  });
  const address = page.url();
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
  const asked: string[] = [];
  guest.on('request', (request) => asked.push(request.url()));
  await guest.goto(`/contabilitate#invite=${token}`);
  await guest.getByLabel('Email', { exact: true }).fill(email);
  await guest.getByLabel('Parolă', { exact: true }).fill('synthetic-browser-password');
  await guest.getByRole('button', { name: 'Intră în cont', exact: true }).click();
  await expect(currentCompany(guest)).toHaveText(name);
  // The owner's own address: another register opens, and no payroll is even asked for.
  await guest.goto(address);
  await expect(guest.getByRole('tab', { name: 'Registrul jurnal', exact: true })).toBeVisible();
  await expect(guest.getByRole('tab', { name: 'Salarii', exact: true })).toHaveCount(0);
  await expect(guest.locator('.acc-content')).not.toContainText(ana);
  expect(asked.filter((url) => url.includes('/payroll.'))).toEqual([]);
  await other.close();
  expect(errors).toEqual([]);
});

/** The month of a company with one employee, both questions answered with nothing to declare. */
async function answeredMonth(page: Page) {
  const proof = await employerCompany(page);
  const employee = await hire(page, ['Exemplu', 'Ana'], anaCnp);
  for (const kind of ['absences', 'benefits'] as const) await answerAs(page, kind, []);
  await openPayroll(page);
  return { proof, employee, month: monthOf(page) };
}
/** Answers through the engine, as another person would meanwhile. */
async function answerAs(page: Page, kind: 'absences' | 'benefits', rows: unknown[]) {
  const company = new URL(page.url()).searchParams.get('company');
  const { id } = await capability<{ id: string }>(page, 'questions.ask', {
    kind: `payroll.${kind}`,
    subject: { kind: 'company', id: company },
    params: { month: '2026-10' },
  });
  await capability(page, 'questions.answer', { questionId: id, value: { [kind]: rows } });
}
/** Fills one absence of Ana's in the question open on the page. */
async function fillAbsence(page: Page, kind: string, from: string, to: string) {
  const question = page.getByRole('region', { name: 'Absențe · octombrie 2026', exact: true });
  await question.getByRole('button', { name: 'Adaugă o absență', exact: true }).click();
  const row = question.getByRole('group', { name: 'Absența 1' });
  await row.getByRole('combobox', { name: 'Salariat', exact: true }).selectOption({ label: ana });
  await row
    .getByRole('combobox', { name: 'Felul absenței', exact: true })
    .selectOption({ label: kind });
  await typeDate(row, 'Prima zi', from);
  await typeDate(row, 'Ultima zi', to);
  return question;
}
/** Shows another month without reading the page anew, as the month's field does. */
const showMonth = (page: Page, month: string) =>
  page.evaluate((to) => {
    const url = new URL(window.location.href);
    url.searchParams.set('registerMonth', to);
    window.history.pushState(null, '', url);
  }, month);
const openAbsences = (page: Page) =>
  monthOf(page).getByRole('button', { name: 'Absențe · octombrie 2026', exact: true }).click();
const keepAnswer = (question: Locator) =>
  question.getByRole('button', { name: 'Păstrează răspunsul', exact: true }).click();

test('what is stated after the computation, or after the approval, stops the booking', async ({
  page,
}, info) => {
  test.setTimeout(180000);
  const errors = await signInWithCompany(
    page,
    info,
    'accounting',
    `Declarate ${info.project.name} SRL`,
  );
  const { month } = await answeredMonth(page);
  let computations = 0;
  page.on('request', (request) => {
    if (request.url().includes('/payroll.runs.prepare')) computations += 1;
  });
  await month.getByRole('button', { name: 'Calculează salariile', exact: true }).dblclick();
  await expect(cellOf(resultOf(page, ana), 'Brut în bani')).toHaveText('6.000,00');
  expect(computations).toBe(1);
  const booking = month.getByRole('form', { name: 'Înregistrarea statului de plată' });
  await expect(booking).toBeVisible();

  // An absence of another month is refused at the answer, in Romanian.
  await openAbsences(page);
  const question = await fillAbsence(page, 'Concediu fără plată', '02.11.2026', '06.11.2026');
  await keepAnswer(question);
  await expect(question.getByRole('alert')).toContainText('Absența nu are nicio zi în luna');
  const row = question.getByRole('group', { name: 'Absența 1' });
  await typeDate(row, 'Prima zi', '05.10.2026');
  await typeDate(row, 'Ultima zi', '16.10.2026');
  await keepAnswer(question);

  // Computed before the leave was stated: it is not proposed.
  const differs = month.getByRole('region', { name: 'Diferențe față de statul de plată' });
  await expect(differs).toContainText('Verificați datele și calculați din nou');
  await expect(booking).toHaveCount(0);
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath('diferit.png'), fullPage: true });

  // The leave taken back, the computation is right again: it is approved, and then stated anew.
  await openAbsences(page);
  await question.getByRole('button', { name: 'Elimină: Absența 1', exact: true }).click();
  await keepAnswer(question);
  await expect(differs).toHaveCount(0);
  await booking.getByRole('button', { name: 'Pregătește înregistrarea', exact: true }).click();
  await month.getByRole('button', { name: 'Aprobă această versiune', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Versiunea a fost aprobată.');
  await openAbsences(page);
  await keepAnswer(await fillAbsence(page, 'Concediu fără plată', '05.10.2026', '16.10.2026'));
  await expect(differs).toBeVisible();
  await expect(
    month.getByRole('button', { name: 'Contabilizează', exact: true, disabled: false }),
  ).toHaveCount(0);
  const [approved] = await capability<{
    items: { id: string; version: number; effectHash: string }[];
  }>(page, 'proposals.list', {}).then(({ items }) => items);
  const company = new URL(page.url()).searchParams.get('company');
  const posted = await page.request.post(
    `/api/accounting/v1/companies/${company}/capabilities/ledger.post`,
    {
      headers: { Origin: new URL(page.url()).origin, 'Idempotency-Key': crypto.randomUUID() },
      data: {
        proposalId: approved!.id,
        version: approved!.version,
        effectHash: approved!.effectHash,
      },
    },
  );
  expect(((await posted.json()) as { error: { code: string } }).error.code).toBe('STALE');
  await page.screenshot({ path: info.outputPath('aprobat-apoi-declarat.png'), fullPage: true });
  expect(errors).toEqual([]);
});

test('what is typed for a month stays through another tab, another month and an answer', async ({
  page,
}, info) => {
  test.setTimeout(180000);
  const errors = await signInWithCompany(
    page,
    info,
    'accounting',
    `Nesalvate ${info.project.name} SRL`,
  );
  const { month } = await answeredMonth(page);
  await month.getByRole('button', { name: /^Completează luna/ }).click();
  const entry = page.getByRole('form', { name: `${ana} · contractul CIM-Exemplu` });
  const active = entry.getByRole('textbox', { name: 'Zile active (opțional)', exact: true });
  await active.fill('20');
  await entry.getByRole('button', { name: 'Adaugă o sumă', exact: true }).click();
  await select(entry, 'Felul sumei', 'Salariu de bază');
  const amount = entry.getByRole('textbox', { name: 'Suma brută', exact: true });
  // An amount below zero is refused at the field, in Romanian.
  await amount.fill('-500');
  await entry.getByRole('button', { name: 'Păstrează pentru calcul', exact: true }).click();
  await expect(entry).toContainText('Suma nu poate fi negativă.');
  await amount.fill('5400');

  // An answer given while the form is open leaves it as it was.
  await openAbsences(page);
  await keepAnswer(await fillAbsence(page, 'Concediu fără plată', '05.10.2026', '06.10.2026'));
  await expect(month).toContainText(`${ana}: concediu fără plată`);
  await expect(active).toHaveValue('20');
  await expect(amount).toHaveValue('5.400,00');

  // Another tab, then another month; an answer being written is found again too.
  await openAbsences(page);
  const row = page.getByRole('group', { name: 'Absența 1' });
  await typeDate(row, 'Ultima zi', '07.10.2026');
  await openTab(page, 'Registrul jurnal');
  await openTab(page, 'Salarii');
  await expect(active).toHaveValue('20');
  await expect(amount).toHaveValue('5.400,00');
  await expect(row.getByRole('textbox', { name: 'Ultima zi', exact: true })).toHaveValue(
    '07.10.2026',
  );
  await entry.getByRole('button', { name: 'Păstrează pentru calcul', exact: true }).click();
  await expect(entry).toHaveCount(0);
  await openSection(page, 'Acasă');
  await openSection(page, 'Registre');
  await openTab(page, 'Salarii');
  await showMonth(page, '2026-09');
  await expect(monthOf(page, 'septembrie 2026')).toBeVisible();
  await showMonth(page, '2026-10');
  await expect(month).toContainText('Date completate pentru această lună');

  // Somebody else answers meanwhile: the answer open here does not replace theirs unseen.
  await answerAs(page, 'absences', []);
  const question = page.getByRole('region', { name: 'Absențe · octombrie 2026', exact: true });
  await keepAnswer(question);
  await expect(question.getByRole('alert')).toContainText('Altcineva a răspuns între timp');
  await page.screenshot({ path: info.outputPath('raspuns-schimbat.png'), fullPage: true });
  await question.getByRole('button', { name: 'Deschide răspunsul păstrat', exact: true }).click();
  await expect(question.getByRole('group', { name: 'Absența 1' })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('a correction starts from the booked data, and a later change asks for one', async ({
  page,
}, info) => {
  test.setTimeout(180000);
  const errors = await signInWithCompany(
    page,
    info,
    'accounting',
    `Corectie ${info.project.name} SRL`,
  );
  const { month, employee } = await answeredMonth(page);
  await month.getByRole('button', { name: /^Completează luna/ }).click();
  const entry = page.getByRole('form', { name: `${ana} · contractul CIM-Exemplu` });
  for (const [index, [kind, value]] of [
    ['Salariu de bază', '6000'],
    ['Primă sau spor', '500'],
  ].entries()) {
    await entry.getByRole('button', { name: 'Adaugă o sumă', exact: true }).click();
    const item = entry.getByRole('group', { name: `Suma ${index + 1}` });
    await select(item, 'Felul sumei', kind!);
    await item.getByRole('textbox', { name: 'Suma brută', exact: true }).fill(value!);
  }
  await entry.getByRole('button', { name: 'Păstrează pentru calcul', exact: true }).click();
  await month.getByRole('button', { name: 'Calculează salariile', exact: true }).click();
  await month.getByRole('button', { name: 'Pregătește înregistrarea', exact: true }).click();
  await approveInPlace(month);

  // The contract's terms change after the booking: the month says it differs from the books.
  await openPayroll(page);
  await expect(month).toContainText('date preluate din statul de plată înregistrat');
  const differs = month.getByRole('region', { name: 'Diferențe față de salariile înregistrate' });
  await expect(differs).toHaveCount(0);
  const contracts = await capability<{ items: { contractId: string }[] }>(
    page,
    'payroll.contracts.list',
  );
  await capability(page, 'payroll.contracts.record', {
    contractId: contracts.items[0]!.contractId,
    employeeId: employee.id,
    number: 'CIM-Exemplu',
    startDate: '2026-01-05',
    effectiveFrom: '2026-10-01',
    baseSalary: '7000',
    dailyHours: 8,
    mainJob: true,
    occupation: '251201',
  });
  await openPayroll(page);
  await expect(differs).toContainText('calculați o corecție');
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath('de-corectat.png'), fullPage: true });
  await chooseTheme(page, 'Întunecat');
  await page.screenshot({ path: info.outputPath('de-corectat-intunecat.png'), fullPage: true });
  await chooseTheme(page, 'Sistem');
  await differs.getByRole('button', { name: 'Corectează luna', exact: true }).click();
  await select(month, 'Motivul corecției', 'O eroare găsită după înregistrare');
  await choose(month, 'Documentul corecției', 'dovada');
  // The amounts taken from the booked run hold the earlier salary: not computed unseen.
  await month.getByRole('button', { name: 'Calculează corecția', exact: true }).click();
  await expect(month).toContainText('Contractul prevede acum 7.000,00');
  await month.getByRole('button', { name: /^Completează luna/ }).click();
  await entry
    .getByRole('group', { name: 'Suma 1' })
    .getByRole('textbox', { name: 'Suma brută', exact: true })
    .fill('7000');
  await entry.getByRole('button', { name: 'Păstrează pentru calcul', exact: true }).click();
  await month.getByRole('button', { name: 'Calculează corecția', exact: true }).click();
  // The bonus of the booked run is in the correction, though nobody typed it again.
  await expect(cellOf(resultOf(page, ana), 'Brut în bani')).toHaveText('7.500,00');
  expect(errors).toEqual([]);
});

/** Enters the active days and the base salary of Ana's month, and keeps them for the computation. */
async function enterMonth(page: Page, days: string, salary: string) {
  await monthOf(page)
    .getByRole('button', { name: /^Completează luna/ })
    .click();
  const entry = page.getByRole('form', { name: `${ana} · contractul CIM-Exemplu` });
  await entry.getByRole('textbox', { name: 'Zile active (opțional)', exact: true }).fill(days);
  await entry.getByRole('button', { name: 'Adaugă o sumă', exact: true }).click();
  await select(entry, 'Felul sumei', 'Salariu de bază');
  await entry.getByRole('textbox', { name: 'Suma brută', exact: true }).fill(salary);
  await entry.getByRole('button', { name: 'Păstrează pentru calcul', exact: true }).click();
}

test('an absence taken back after the booking stays announced until the month is right', async ({
  page,
}, info) => {
  test.setTimeout(180000);
  const errors = await signInWithCompany(
    page,
    info,
    'accounting',
    `Retrasa ${info.project.name} SRL`,
  );
  const { month, employee } = await answeredMonth(page);
  await answerAs(page, 'absences', [
    { employeeId: employee.id, kind: 'unpaid', from: '2026-10-05', to: '2026-10-16' },
  ]);
  await openPayroll(page);
  await enterMonth(page, '12', '3273');
  await month.getByRole('button', { name: 'Calculează salariile', exact: true }).click();
  await month.getByRole('button', { name: 'Pregătește înregistrarea', exact: true }).click();
  await approveInPlace(month);

  // A correction that changes nothing: the engine says so, and the booking is not offered again.
  await select(month, 'Motivul corecției', 'O eroare găsită după înregistrare');
  await choose(month, 'Documentul corecției', 'dovada');
  await month.getByRole('button', { name: 'Calculează corecția', exact: true }).click();
  const propose = month.getByRole('button', { name: 'Pregătește înregistrarea', exact: true });
  await propose.click();
  await expect(month).toContainText('nu este nimic de înregistrat');
  await expect(propose).toHaveCount(0);

  await answerAs(page, 'absences', []);
  await openPayroll(page);
  const differs = month.getByRole('region', { name: /^Diferențe față de/ });
  await expect(differs).toContainText('numai 12 zile active');
  // Computed again from the same days: the warning stays, and there is nothing to book.
  await select(month, 'Motivul corecției', 'O eroare găsită după înregistrare');
  await choose(month, 'Documentul corecției', 'dovada');
  await month.getByRole('button', { name: 'Calculează corecția', exact: true }).click();
  await expect(month.getByRole('heading', { name: /^Rezultatul calculului/ })).toBeFocused();
  await expect(differs).toContainText('numai 12 zile active');
  await expect(propose).toHaveCount(0);
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath('absenta-retrasa.png'), fullPage: true });
  expect(errors).toEqual([]);
});

test('a raise after the computation is not paid at the earlier salary', async ({ page }, info) => {
  test.setTimeout(180000);
  const errors = await signInWithCompany(
    page,
    info,
    'accounting',
    `Majorare ${info.project.name} SRL`,
  );
  const { month } = await answeredMonth(page);
  await answerAs(page, 'absences', [
    {
      employeeId: (await capability<{ items: { id: string }[] }>(page, 'payroll.employees.list'))
        .items[0]!.id,
      kind: 'unpaid',
      from: '2026-10-05',
      to: '2026-10-06',
    },
  ]);
  await openPayroll(page);
  await enterMonth(page, '20', '5455');
  await month.getByRole('button', { name: 'Calculează salariile', exact: true }).click();
  await expect(cellOf(resultOf(page, ana), 'Brut în bani')).toHaveText('5.455,00');
  // Kept again without computing, then the contract changes on the same screen.
  await month.getByRole('button', { name: /^Completează luna/ }).click();
  const entry = page.getByRole('form', { name: `${ana} · contractul CIM-Exemplu · octombrie` });
  const keep = entry.getByRole('button', { name: 'Păstrează pentru calcul', exact: true });
  await keep.click();
  await page.getByRole('button', { name: /^Modifică contractul: / }).click();
  const change = page.getByRole('form', { name: /^Modifică contractul CIM-Exemplu/ });
  await typeDate(change, 'Modificarea se aplică din', '01.10.2026');
  await change.getByRole('textbox', { name: 'Salariul de bază lunar', exact: true }).fill('7000');
  await change.getByRole('button', { name: 'Înregistrează modificarea', exact: true }).click();
  await expect(change).toHaveCount(0);
  await month.getByRole('button', { name: 'Calculează din nou', exact: true }).click();
  await expect(month).toContainText('Contractul prevede acum 7.000,00');
  await expect(
    month.getByRole('button', { name: 'Pregătește înregistrarea', exact: true }),
  ).toHaveCount(0);

  // The person insists on the amount: the engine names both figures before the approval.
  await month.getByRole('button', { name: /^Completează luna/ }).click();
  await keep.click();
  await month.getByRole('button', { name: 'Calculează din nou', exact: true }).click();
  const differs = month.getByRole('region', { name: 'Diferențe față de statul de plată' });
  await expect(differs).toContainText('5.455,00 lei');
  await expect(differs).toContainText('6.364,00 lei');
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath('majorare.png'), fullPage: true });
  expect(errors).toEqual([]);
});
