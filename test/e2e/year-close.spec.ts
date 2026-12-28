import type { Browser, Page, TestInfo } from '@playwright/test';
import { e2eClock } from '../../playwright.config';
import { camt, camtEntry, iban } from '../../packages/xfactura-api/test/engine/fixtures/bank';
import type { ProposalView } from '../../packages/xfactura-api/source/engine/contracts';
import { capability, evidence } from './support/books';
import { approveInPlace, choose, select } from './support/entry';
import { signInWithCompany } from './support/session';
import {
  createCompany,
  currentCompany,
  expectTheme,
  openSection,
  openTab,
  typeDate,
} from './support/shell';
import { expect, test } from './support/test';

/*
 * A year closed, and reopened, from Setări → Exerciții și luni. The steps are the engine's: the
 * books here are built through its operations, and what remains of 2025 is done on the screen.
 */

test.use({ actionTimeout: 15_000 });

/** Keeps the screen in both themes beside the run's results, and holds it to the window's width. */
async function shown(page: Page, info: TestInfo, name: string) {
  expect(
    await page.evaluate(() => window.document.documentElement.scrollWidth <= window.innerWidth),
  ).toBe(true);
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
  await capability(page, 'ledger.post', binding);
}

/** A company of 2025 with its facts and one receipt of 60.000 lei in October, on the bank
 * statement of the whole year. */
async function yearOf2025(page: Page, facts: Record<string, string>) {
  await capability(page, 'automation.pause', {
    scope: 'company',
    reason: 'Propunerile se pregătesc în test.',
  });
  for (const [axis, value] of Object.entries(facts))
    await capability(page, 'profile.record', { axis, value, effectiveFrom: '2025-01-01' });
  const proof = await evidence(page, 'lista-inventar.pdf', 'Listă de inventariere sintetică');
  await capability(page, 'treasury.createAccount', {
    kind: 'bank',
    name: 'Cont curent',
    iban,
    currency: 'RON',
    ledgerAccount: '5121',
    openedOn: '2025-01-01',
  });
  const { items: years } = await capability<{ items: { id: string }[] }>(page, 'years.list');
  const file = await evidence(
    page,
    'extras.xml',
    camt({
      from: '2025-01-01',
      to: '2025-12-31',
      opening: '0.00',
      closing: '60000.00',
      entries: camtEntry({
        amount: '60000.00',
        text: 'Încasare servicii',
        direction: 'CRDT',
        bankRef: 'Y25-1',
        date: '2025-10-06',
      }),
    }),
    'application/xml',
  );
  await capability(page, 'bank.import', { evidenceId: file.id, financialYearId: years[0]!.id });
  const { items } = await capability<{ items: { id: string }[] }>(page, 'bank.movements', {});
  await post(
    page,
    await capability<ProposalView>(page, 'bank.settle.propose', {
      movementId: items[0]!.id,
      lines: [{ account: '704', amount: '60000.00' }],
    }),
  );
  return { proof, yearId: years[0]!.id };
}

const pfa = {
  'entity.form': 'pfa',
  'vat.status': 'non_vat',
  'vat.eu': 'none',
  employer: 'no',
  'activity.goods': 'no',
  'regime.excluded': 'none',
  'cas.status': 'liable',
  'cass.exception': 'none',
};

async function openYear(page: Page) {
  await page.reload();
  await openSection(page, 'Setări');
  await openTab(page, 'Exerciții și luni');
  return page.getByRole('region', { name: 'Închiderea exercițiului 2025', exact: true });
}

/** Confirms, as a person does on De verificat, that no invoice waits in SPV, which these books are
 * not connected to: a month closes only then. */
async function confirmSpv(page: Page) {
  type Item = { id: string; fingerprint: string; message: string };
  const waiting: Item[] = [];
  let after: string | null = null;
  // A page may come back short of its limit, so every one is read.
  do {
    const list: { items: Item[]; next: string | null } = await capability(page, 'work.list', {
      limit: 200,
      ...(after ? { after } : {}),
    });
    waiting.push(...list.items);
    after = list.next;
  } while (after);
  const spv = waiting.filter(({ message }) =>
    message.startsWith('Mesajele din SPV nu au fost preluate'),
  );
  for (const { id, fingerprint } of spv)
    await capability(page, 'work.dispose', {
      id,
      fingerprint,
      disposition: 'dealt_with',
      reason: 'Facturile primite au fost verificate direct în SPV.',
    });
  return spv.length;
}

/** Checks a month, approves its close and closes it. */
async function closeMonth(page: Page, month: string) {
  await page.getByRole('button', { name: `Verifică luna ${month}`, exact: true }).click();
  const close = page.getByRole('region', { name: `Închiderea lunii ${month}`, exact: true });
  await close.getByRole('button', { name: 'Aprobă închiderea', exact: true }).click();
  await close.getByRole('button', { name: 'Închide luna', exact: true }).click();
  await expect(page.getByRole('status').first()).toContainText('Luna a fost închisă.');
}

/** Writes down the signed list: its decision, then what was counted. */
async function recordList(page: Page, counted: [label: RegExp, amount: string][]) {
  await page
    .getByRole('button', { name: 'Înregistrează lista de inventariere', exact: true })
    .click();
  const list = page.getByRole('form', { name: 'Lista de inventariere', exact: true });
  await choose(list, 'Lista semnată', 'lista-inventar.pdf');
  await list.getByRole('textbox', { name: 'Decizia de inventariere, număr' }).fill('3');
  await typeDate(list, 'Decizia de inventariere, data', '15.12.2025');
  await list.getByRole('textbox', { name: 'Cine a făcut inventarierea' }).fill('Popescu Ion');
  for (const [label, amount] of counted)
    await list.getByRole('textbox', { name: label }).fill(amount);
  return list;
}

test('a PFA closes 2025 step by step, opens 2026, and reopens the year with a reason', async ({
  page,
}, info) => {
  test.setTimeout(240_000);
  const suffix = info.project.name;
  const errors = await signInWithCompany(page, info, 'accounting', `Întâi închidere ${suffix}`);
  await createCompany(page, `Închidere PFA ${suffix}`, '12345674', '2025');
  await yearOf2025(page, pfa);
  const close = await openYear(page);
  const outcome = close.getByRole('group', { name: 'Rezultatul verificării', exact: true });
  const check = close.getByRole('button', {
    name: 'Verifică exercițiul pentru închidere',
    exact: true,
  });

  // What a PFA's year asks for: its inventory, and nothing of a company's result.
  await expect(close.locator('[data-check="inventory.lists"]')).toHaveCount(1);
  await expect(close.locator('[data-check="result"]')).toHaveCount(0);
  await expect(close).not.toContainText(/rezerv|dividend|121/i);
  for (const name of ['Registrul-inventar', 'Registrul de evidență fiscală', 'Declarația unică'])
    await expect(close.getByRole('link', { name, exact: true })).toBeVisible();
  await shown(page, info, '1-pfa-pasi');

  // Asked too early, the close is refused with the months still open.
  await check.click();
  await expect(outcome).toBeFocused();
  await expect(outcome.locator('[data-finding="MONTHS_OPEN"]')).toContainText('oct 2025, dec 2025');
  await expect(close.getByRole('button', { name: 'Aprobă închiderea' })).toHaveCount(0);
  await shown(page, info, '2-pfa-refuz');

  const list = await recordList(page, [[/^Cont curent, sold la 31\.12\.2025/, '60.000,00']]);
  await shown(page, info, '3-pfa-lista');
  await list.getByRole('button', { name: 'Înregistrează lista', exact: true }).click();
  // The form is gone with its finding: the focus stays with the year.
  await expect(close.getByRole('heading', { name: 'Închiderea exercițiului 2025' })).toBeFocused();
  await expect(page.getByRole('status').first()).toContainText('a fost înregistrată');
  await expect(close.locator('[data-check="inventory.lists"]')).toHaveCount(0);
  // The refusal was about the books before the list.
  await expect(outcome).toHaveCount(0);

  expect(await confirmSpv(page)).toBeGreaterThan(0);
  await closeMonth(page, 'octombrie 2025');
  await confirmSpv(page);
  await closeMonth(page, 'decembrie 2025');
  await check.click();
  const decision = close.getByRole('region', { name: 'Ce face închiderea exercițiului 2025' });
  await expect(decision).toContainText('nu se mai fac înregistrări cu dată din 2025');
  // The request outlives the page.
  await page.reload();
  await expect(decision).toBeVisible();
  await shown(page, info, '4-pfa-de-aprobat');

  // The list is corrected elsewhere meanwhile, with a mistyped balance: the approval is refused,
  // and is not offered again until the year is checked anew.
  const { lists } = await capability<{ lists: string[] }>(page, 'inventory.compare', {
    date: '2025-12-31',
  });
  const { body } = await capability<{ body: { bank: object[] } }>(page, 'documents.get', {
    id: lists[0],
  });
  await capability(page, 'documents.supersede', {
    documentId: lists[0],
    body: { ...body, bank: [{ ...body.bank[0], balance: '6000.00' }] },
  });
  await decision.getByRole('button', { name: 'Aprobă închiderea', exact: true }).click();
  const old = close.getByRole('group', { name: 'Cererea de închidere', exact: true });
  await expect(old).toContainText('nu mai este actuală');
  await expect(close.getByRole('button', { name: 'Aprobă închiderea' })).toHaveCount(0);
  const again = close.getByRole('button', { name: 'Verifică din nou exercițiul', exact: true });
  await expect(again).toHaveClass(/primary/);
  await shown(page, info, '4b-pfa-depasita');
  // A balance that differs from the list's is corrected where it is found.
  const balance = close.locator('[data-check="inventory.differences"]');
  await expect(balance).toContainText('6.000,00 lei');
  await balance
    .getByRole('button', { name: 'Corectează lista de inventariere', exact: true })
    .click();
  const mistyped = balance.getByRole('form', { name: 'Lista de inventariere', exact: true });
  await mistyped.getByRole('textbox', { name: /^Cont curent/ }).fill('60.000,00');
  await mistyped.getByRole('button', { name: 'Corectează lista', exact: true }).click();
  await expect(balance).toHaveCount(0);
  await again.click();
  await decision.getByRole('button', { name: 'Aprobă închiderea', exact: true }).click();
  await decision.getByRole('button', { name: 'Închide exercițiul', exact: true }).click();
  await expect(page.getByRole('status').first()).toContainText('Exercițiul 2025 a fost închis.');
  await expect(close.getByText('închis', { exact: true })).toBeVisible();

  await close.getByRole('button', { name: 'Deschide exercițiul 2026', exact: true }).click();
  await expect(close.locator('.acc-year-next')).toContainText(
    'este deschis, cu soldurile de la închiderea exercițiului 2025',
  );
  await shown(page, info, '5-pfa-inchis');

  // The registers of the year are one step away.
  await close.getByRole('link', { name: 'Registrul-inventar', exact: true }).click();
  await expect(page.getByRole('heading', { level: 2, name: 'Registrul-inventar' })).toBeVisible();
  await expect(page.locator('td[data-label="Total activ"]')).toHaveText('60.000,00');
  await page.goBack();

  // A mistaken close is undone with a reason, approved like the close.
  await close.getByRole('button', { name: 'Redeschide exercițiul', exact: true }).click();
  const reopening = close.getByRole('form', { name: 'Redeschiderea exercițiului 2025' });
  await reopening.getByRole('button', { name: 'Cere redeschiderea', exact: true }).click();
  await expect(reopening).toContainText('Scrieți motivul redeschiderii');
  await reopening
    .getByRole('textbox', { name: 'Motivul redeschiderii' })
    .fill('O încasare din decembrie lipsește');
  await reopening.getByRole('button', { name: 'Cere redeschiderea', exact: true }).click();
  await expect(close).toContainText('Motiv: O încasare din decembrie lipsește');
  await shown(page, info, '6-pfa-redeschidere');
  await close.getByRole('button', { name: 'Aprobă redeschiderea', exact: true }).click();
  await close.getByRole('button', { name: 'Redeschide exercițiul', exact: true }).click();
  await expect(page.getByRole('status').first()).toContainText('Exercițiul 2025 a fost redeschis.');
  await expect(close.getByText('deschis', { exact: true })).toBeVisible();
  await expect(check).toBeVisible();

  // Its months open one at a time, from the last.
  await close.getByRole('button', { name: 'Redeschide luna decembrie 2025', exact: true }).click();
  const month = close.getByRole('form', { name: 'Redeschiderea lunii decembrie 2025' });
  await month
    .getByRole('textbox', { name: 'Motivul redeschiderii' })
    .fill('O încasare din decembrie lipsește');
  await month.getByRole('button', { name: 'Cere redeschiderea', exact: true }).click();
  await close.getByRole('button', { name: 'Aprobă redeschiderea', exact: true }).click();
  await close.getByRole('button', { name: 'Redeschide luna decembrie 2025', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Verifică luna decembrie 2025', exact: true }),
  ).toBeVisible();
  await shown(page, info, '7-pfa-redeschis');
  expect(errors).toEqual([]);
});

test('an SRL is refused its close with every step shown, and does them to the result, the last', async ({
  page,
}, info) => {
  test.setTimeout(240_000);
  const suffix = info.project.name;
  const errors = await signInWithCompany(page, info, 'accounting', `Întâi SRL ${suffix}`);
  await createCompany(page, `Închidere SRL ${suffix}`, '18547290', '2025');
  const { proof } = await yearOf2025(page, {
    'entity.form': 'srl',
    'vat.status': 'non_vat',
    'vat.eu': 'none',
    employer: 'no',
    'activity.goods': 'no',
  });
  await post(
    page,
    await capability<ProposalView>(page, 'ledger.general.propose', {
      date: '2025-10-10',
      purpose: 'general',
      reference: 'NC-1',
      description: 'Venituri în numerar',
      evidenceId: proof.id,
      lines: [
        { account: '5311', side: 'D', amount: '500.00' },
        { account: '7588', side: 'C', amount: '500.00' },
      ],
    }),
  );
  const close = await openYear(page);
  const result = close.locator('[data-check="result"]');

  // The result waits for the rest, and says so in place of a button.
  await expect(result.last()).toContainText('Se face ultima');
  await expect(result.last().getByRole('button')).toHaveCount(0);
  await close
    .getByRole('button', { name: 'Verifică exercițiul pentru închidere', exact: true })
    .click();
  const outcome = close.getByRole('group', { name: 'Rezultatul verificării', exact: true });
  await expect(outcome).toContainText('Exercițiul nu poate fi închis încă.');
  await expect(outcome.locator('[data-finding="MONTHS_OPEN"]')).toBeVisible();
  await expect(close.getByRole('button', { name: 'Aprobă închiderea' })).toHaveCount(0);
  await shown(page, info, '10-srl-refuz');

  // 40 lei less in the cash desk than in the books: the list says it, the entry follows.
  const list = await recordList(page, [
    [/^Cont curent, sold la 31\.12\.2025/, '60.000,00'],
    [/^Cont 5311, sold la 31\.12\.2025/, '460,00'],
  ]);
  await list.getByRole('button', { name: 'Înregistrează lista', exact: true }).click();
  await expect(close.locator('[data-check="inventory.lists"]')).toHaveCount(0);
  const difference = close.locator('[data-check="inventory.differences"]');
  await difference.getByRole('button', { name: 'Diferențe de inventar', exact: true }).click();
  const booking = difference.getByRole('form', { name: 'Diferențe de inventar', exact: true });
  await choose(booking, 'Document justificativ', 'lista-inventar.pdf');
  // Who bears the shortage is the administrator's to say.
  await booking.getByRole('button', { name: 'Pregătește propunerea', exact: true }).click();
  await expect(booking).toContainText('Alegeți cine suportă lipsa.');
  await select(
    booking,
    'Lipsa de casă',
    'Imputată persoanei vinovate (contul 4282 pentru un salariat, 461 pentru altă persoană)',
  );
  await booking.getByRole('button', { name: 'Pregătește propunerea', exact: true }).click();
  await expect(booking).toContainText('Imputarea lipsei nu are încă un formular');
  await select(booking, 'Lipsa de casă', 'Neimputabilă, trecută pe cheltuieli (contul 6588)');
  await booking.getByRole('button', { name: 'Pregătește propunerea', exact: true }).click();
  // The engine holds no rule for 2025 to book it by: its refusal is shown and nothing is proposed.
  await expect(difference.getByRole('alert')).toContainText('Parametru legal indisponibil');
  await expect(difference.locator('.acc-proposal')).toHaveCount(0);
  await shown(page, info, '11-srl-diferenta');

  // The count was written down wrong: the list is corrected, and what it does not ask stays.
  await difference
    .getByRole('button', { name: 'Corectează lista de inventariere', exact: true })
    .click();
  const correction = page.getByRole('form', { name: 'Lista de inventariere', exact: true });
  await expect(
    correction.getByRole('textbox', { name: 'Decizia de inventariere, număr' }),
  ).toHaveValue('3');
  await correction.getByRole('textbox', { name: /^Cont 5311/ }).fill('500,00');
  await correction.getByRole('button', { name: 'Corectează lista', exact: true }).click();
  await expect(difference).toHaveCount(0);

  // No obligation to provide for, then the result, the last step.
  const provisions = close.locator('[data-check="provisions"]');
  await expect(provisions).toContainText('procese, garanții acordate clienților, restructurare');
  await provisions.getByRole('button').first().click();
  await provisions.getByLabel('Nu există astfel de obligații').selectOption({ label: 'Da' });
  await shown(page, info, '12-srl-provizioane');
  await provisions.getByRole('button', { name: 'Păstrează răspunsul', exact: true }).click();
  await expect(provisions).toHaveCount(0);
  await expect(close.getByRole('heading', { name: 'Închiderea exercițiului 2025' })).toBeFocused();
  await expect(close).toContainText('Obligații pentru provizioane la 31.12.2025: nu există');
  await expect(
    close.getByRole('link', { name: 'Corectează răspunsul', exact: true }),
  ).toBeVisible();
  // No reserve before there is a closed result to set it aside from.
  await expect(close.getByRole('button', { name: 'Rezerva legală', exact: true })).toHaveCount(0);
  await result.getByRole('button', { name: 'Închiderea rezultatului', exact: true }).click();
  const closing = result.getByRole('form', { name: 'Închiderea rezultatului', exact: true });
  await choose(closing, 'Document justificativ', 'lista-inventar.pdf');
  await closing.getByRole('button', { name: 'Pregătește propunerea', exact: true }).click();
  await expect(result.locator('.acc-proposal')).toContainText('60.500,00');
  await expect(result.locator('.acc-review-source')).toContainText('lista-inventar.pdf');
  await shown(page, info, '13-srl-rezultat');
  await approveInPlace(result);
  await expect(result).toHaveCount(0);
  await expect(close).toContainText('Nicio constatare la sfârșitul exercițiului.');
  await expect(close.getByRole('button', { name: 'Rezerva legală', exact: true })).toBeVisible();
  await shown(page, info, '14-srl-luni');
  expect(errors).toEqual([]);
});

test('an asset with only its card is a surplus only where a person says so', async ({
  page,
}, info) => {
  test.setTimeout(240_000);
  const suffix = info.project.name;
  const errors = await signInWithCompany(page, info, 'accounting', `Întâi plus ${suffix}`);
  await createCompany(page, `Plus SRL ${suffix}`, '18547290', '2025');
  const { proof } = await yearOf2025(page, {
    'entity.form': 'srl',
    'vat.status': 'non_vat',
    'vat.eu': 'none',
    employer: 'no',
    'activity.goods': 'no',
  });
  await post(
    page,
    await capability<ProposalView>(page, 'ledger.general.propose', {
      date: '2025-10-10',
      purpose: 'general',
      reference: 'NC-1',
      description: 'Venituri în numerar',
      evidenceId: proof.id,
      lines: [
        { account: '5311', side: 'D', amount: '500.00' },
        { account: '7588', side: 'C', amount: '500.00' },
      ],
    }),
  );
  const { id: assetId } = await capability<{ id: string }>(page, 'assets.register', {
    number: 'MF-9',
    name: 'Scaun',
    catalogCode: '2.2.9',
    account: '214',
    depreciationAccount: '2814',
    value: '500.00',
    lifeMonths: 36,
    fiscalLifeMonths: 36,
    commissionedOn: '2025-12-31',
    evidenceId: proof.id,
  });
  await capability(page, 'documents.record', {
    evidenceId: proof.id,
    kind: 'inventory.list',
    body: {
      title: 'Listă de inventariere',
      company: { name: `Plus SRL ${suffix}`, taxId: '18547290' },
      date: '2025-12-31',
      commission: { decision: '3', decisionDate: '2025-12-15', members: ['Popescu Ion'] },
      assets: [{ number: 'MF-9', name: 'Scaun', found: true, value: '500.00' }],
      cash: [{ account: '5311', currency: 'RON', counted: '460.00' }],
      bank: [{ account: '5121', currency: 'RON', balance: '60000.00' }],
    },
  });
  const close = await openYear(page);
  const surplus = close
    .locator('[data-check="inventory.differences"]')
    .filter({ hasText: 'MF-9 (contul 214' });
  await expect(surplus).toContainText('O achiziție recepționată până la această dată');
  await surplus.getByRole('button', { name: 'Diferențe de inventar', exact: true }).click();
  const form = surplus.getByRole('form', { name: 'Diferențe de inventar', exact: true });
  const named = form.getByRole('checkbox', { name: 'MF-9 este plus de inventar, nu o achiziție' });
  await expect(named).not.toBeChecked();
  await choose(form, 'Document justificativ', 'lista-inventar.pdf');
  await named.check();
  // The same entry books the missing cash: who bears it is asked from here too.
  const prepare = form.getByRole('button', { name: 'Pregătește propunerea', exact: true });
  await prepare.click();
  await expect(form).toContainText('Alegeți cine suportă lipsa.');
  await select(form, 'Lipsa de casă', 'Neimputabilă, trecută pe cheltuieli (contul 6588)');
  await shown(page, info, '40-plus-de-inventar');
  const sent = async () => {
    const request = page.waitForRequest(
      (one) => one.method() === 'POST' && !!one.postData()?.includes('"inventory.differences"'),
    );
    await prepare.click();
    return (await request).postData() ?? '';
  };
  expect(await sent()).toContain(assetId);
  await expect(surplus.getByRole('alert')).toContainText('Parametru legal indisponibil');
  await named.uncheck();
  expect(await sent()).not.toContain(assetId);
  expect(errors).toEqual([]);
});

/** Asks for a reviewed action, approves it and carries it out. */
async function carryOut(page: Page, operation: string, input: Record<string, unknown>) {
  const { id, previewHash } = await capability<{ id: string; previewHash: string }>(
    page,
    `${operation}.request`,
    input,
  );
  await capability(page, 'actions.approve', { id, previewHash });
  await capability(page, 'actions.execute', { id });
}

test('a year reopened for a late entry has its result reversed and closed again', async ({
  page,
}, info) => {
  test.setTimeout(300_000);
  const suffix = info.project.name;
  const errors = await signInWithCompany(page, info, 'accounting', `Întâi reluare ${suffix}`);
  await createCompany(page, `Reluare SRL ${suffix}`, '18547290', '2025');
  const { proof, yearId } = await yearOf2025(page, {
    'entity.form': 'srl',
    'vat.status': 'non_vat',
    'vat.eu': 'none',
    employer: 'no',
    'activity.goods': 'no',
  });
  await capability(page, 'documents.record', {
    evidenceId: proof.id,
    kind: 'inventory.list',
    body: {
      title: 'Listă de inventariere',
      company: { name: `Reluare SRL ${suffix}`, taxId: '18547290' },
      date: '2025-12-31',
      commission: { decision: '3', decisionDate: '2025-12-15', members: ['Popescu Ion'] },
      assets: [],
      bank: [{ account: '5121', currency: 'RON', balance: '60000.00' }],
    },
  });
  const question = await capability<{ id: string }>(page, 'questions.ask', {
    kind: 'provisions.review',
    subject: { kind: 'company', id: 'company' },
    params: { year: 2025 },
  });
  await capability(page, 'questions.answer', {
    questionId: question.id,
    value: { none: true, evidenceIds: [] },
  });
  await post(
    page,
    await capability<ProposalView>(page, 'year.closeResult.propose', {
      yearEnd: '2025-12-31',
      evidenceId: proof.id,
    }),
  );
  for (const month of ['2025-10', '2025-12']) {
    await confirmSpv(page);
    await carryOut(page, 'periods.close', { month });
  }
  await carryOut(page, 'years.close', { financialYearId: yearId });
  const reason = 'Un comision din decembrie lipsește';
  await carryOut(page, 'years.reopen', { financialYearId: yearId, reason });
  await carryOut(page, 'periods.reopen', { month: '2025-12', reason });
  await post(
    page,
    await capability<ProposalView>(page, 'ledger.general.propose', {
      date: '2025-12-20',
      purpose: 'general',
      reference: 'NC-9',
      description: 'Comision din decembrie',
      evidenceId: proof.id,
      lines: [
        { account: '628', side: 'D', amount: '100.00' },
        { account: '1012', side: 'C', amount: '100.00' },
      ],
    }),
  );

  // The closing that stands is named with the way to reverse it: nothing is prepared in vain.
  const close = await openYear(page);
  const result = close.locator('[data-check="result"]');
  await expect(result).toContainText('După închiderea rezultatului s-au mai înregistrat');
  await expect(result.getByRole('button')).toHaveCount(0);
  await shown(page, info, '30-reluare-stornare');
  await result.getByRole('list', { name: 'Note de stornat' }).getByRole('link').click();
  const reversal = page.getByRole('region', { name: 'Stornare', exact: true });
  await reversal.getByRole('button', { name: 'Stornează înregistrarea', exact: true }).click();
  // Dated like the entry, without being typed.
  await expect(reversal.getByRole('textbox', { name: 'Data stornării' })).toHaveValue('31.12.2025');
  await select(reversal, 'Metoda de stornare', 'Stornare în roșu');
  await reversal.getByRole('textbox', { name: 'Motivul stornării' }).fill(reason);
  await choose(reversal, 'Document justificativ', 'lista-inventar.pdf');
  await reversal.getByRole('button', { name: 'Pregătește stornarea', exact: true }).click();
  await approveInPlace(reversal);

  // The result is closed again, with the entry that came late.
  await openYear(page);
  await result.getByRole('button', { name: 'Închiderea rezultatului', exact: true }).click();
  const closing = result.getByRole('form', { name: 'Închiderea rezultatului', exact: true });
  await choose(closing, 'Document justificativ', 'lista-inventar.pdf');
  await closing.getByRole('button', { name: 'Pregătește propunerea', exact: true }).click();
  await approveInPlace(result);
  await expect(result).toHaveCount(0);
  await expect(close.getByRole('button', { name: 'Rezerva legală', exact: true })).toBeVisible();
  await confirmSpv(page);
  await closeMonth(page, 'decembrie 2025');
  await close
    .getByRole('button', { name: 'Verifică exercițiul pentru închidere', exact: true })
    .click();
  const decision = close.getByRole('region', { name: 'Ce face închiderea exercițiului 2025' });
  await decision.getByRole('button', { name: 'Aprobă închiderea', exact: true }).click();
  await decision.getByRole('button', { name: 'Închide exercițiul', exact: true }).click();
  await expect(close.getByText('închis', { exact: true })).toBeVisible();

  // January of the next year asks for the result, and is checked again once it is carried over.
  await close.getByRole('button', { name: 'Deschide exercițiul 2026', exact: true }).click();
  await close.locator('.acc-year-next').getByRole('link').click();
  await page.getByRole('button', { name: 'Verifică luna ianuarie 2026', exact: true }).click();
  const january = page.getByRole('region', { name: 'Închiderea lunii ianuarie 2026', exact: true });
  await expect(january).toContainText('Rezultatul exercițiului încheiat la 31.12.2025');
  const transfer = 'Preluarea rezultatului în rezultatul reportat';
  await january.getByRole('button', { name: transfer, exact: true }).click();
  await choose(january, 'Document justificativ', 'lista-inventar.pdf');
  await january.getByRole('button', { name: 'Pregătește propunerea', exact: true }).click();
  await expect(january.locator('.acc-proposal')).toBeVisible();
  await shown(page, info, '31-reluare-ianuarie');
  await approveInPlace(january);
  await expect(january).not.toContainText('Rezultatul exercițiului încheiat la 31.12.2025');
  expect(errors).toEqual([]);
});

/** Signs in the project's second person, invited as a viewer, in a browser of their own. */
async function viewer(page: Page, browser: Browser, info: TestInfo, company: string) {
  const email = `bank-${info.project.name}@example.test`;
  const { token } = await capability<{ token: string }>(page, 'company.invite', {
    email,
    role: 'viewer',
  });
  const { viewport, userAgent, deviceScaleFactor, isMobile, hasTouch } = info.project.use;
  const context = await browser.newContext({
    viewport,
    userAgent,
    deviceScaleFactor,
    isMobile,
    hasTouch,
  });
  await context.clock.setFixedTime(e2eClock);
  const guest = await context.newPage();
  await guest.goto(`/contabilitate#invite=${token}`);
  await guest.getByLabel('Email', { exact: true }).fill(email);
  await guest.getByLabel('Parolă', { exact: true }).fill('synthetic-browser-password');
  await guest.getByRole('button', { name: 'Intră în cont', exact: true }).click();
  await expect(currentCompany(guest)).toHaveText(company);
  // The person may belong to other companies too: a reload stays in the one they were invited to.
  await expect(guest).toHaveURL(/\?company=[0-9a-f-]{36}$/);
  return guest;
}

test('a viewer reads what the year still needs and is offered no step', async ({
  page,
  browser,
}, info) => {
  test.setTimeout(120_000);
  const suffix = info.project.name;
  const errors = await signInWithCompany(page, info, 'accounting', `Întâi cititor ${suffix}`);
  const name = `Închidere citită ${suffix}`;
  await createCompany(page, name, '12345674', '2025');
  await yearOf2025(page, pfa);
  const guest = await viewer(page, browser, info, name);
  const close = await openYear(guest);
  await expect(close.locator('[data-check="inventory.lists"]')).toHaveCount(1);
  await expect(close).toHaveAttribute('aria-busy', 'false');
  await expect(close.getByRole('button')).toHaveCount(0);
  await expect(close.getByRole('link', { name: 'Registrul-inventar', exact: true })).toBeVisible();
  await shown(guest, info, '20-cititor');
  await guest.context().close();
  expect(errors).toEqual([]);
});
