import type { Route } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { evidence } from './support/books';
import { signInWithCompany, viewer } from './support/session';
import { expectTheme, openSection } from './support/shell';
import { expect, test } from './support/test';

/** A synthetic CNP with a valid control digit. */
const cnp = '1800101400016';

test('a kept file is saved under its name, and one refused says why beside its link', async ({
  page,
  browser,
}, info) => {
  const name = `Fișiere ${info.project.name} SRL`;
  const errors = await signInWithCompany(page, info, 'accounting', name);
  await evidence(page, 'Notă internă ș.txt', 'Fără date personale');
  await evidence(page, 'extras.txt', `Plată Ion Exemplu CNP ${cnp}`);

  const guest = await viewer(page, browser, info, name);
  let opened = 0;
  guest.context().on('page', () => opened++);
  await openSection(guest, 'Documente');
  const files = guest.getByRole('region', { name: 'Fișiere păstrate', exact: true });
  const [saved] = await Promise.all([
    guest.waitForEvent('download'),
    files.getByRole('link', { name: 'Notă internă ș.txt', exact: true }).click(),
  ]);
  expect(saved.suggestedFilename()).toBe('Notă internă ș.txt');
  expect(await readFile(await saved.path(), 'utf8')).toBe('Fără date personale');
  await expect(files.getByRole('alert')).toHaveCount(0);

  const row = files.locator('tr').filter({ hasText: 'extras.txt' });
  await row.getByRole('link').click();
  await expect(row.getByRole('alert')).toHaveText(
    'Documentul conține date personale (o persoană fizică numită prin CNP), pe care un vizitator nu le poate citi; le pot citi proprietarii și revizorii.',
  );
  // The reason stands under the link, on a narrow screen too.
  const link = (await row.getByRole('link').boundingBox())!;
  const said = (await row.getByRole('alert').boundingBox())!;
  expect(said.y).toBeGreaterThanOrEqual(link.y + link.height - 1);
  expect(opened).toBe(0);
  expect(
    await guest.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
  ).toBe(true);
  for (const theme of ['light', 'dark'] as const) {
    await guest.emulateMedia({ colorScheme: theme });
    await expectTheme(guest, theme);
    await guest.evaluate(() => Promise.all(document.getAnimations().map((one) => one.finished)));
    await guest.screenshot({ path: info.outputPath(`refuzat-${theme}.png`), fullPage: true });
  }

  // The answer lost on the way: the next try starts afresh.
  await guest.route('**/evidence/*', (route: Route) => route.abort());
  await row.getByRole('link').click();
  await expect(row.getByRole('alert')).toHaveText(
    'Fișierul nu a putut fi descărcat. Încercați din nou.',
  );
  await guest.context().close();

  // The owner is given the same file.
  await page.reload();
  await openSection(page, 'Documente');
  const [whole] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('link', { name: 'extras.txt', exact: true }).click(),
  ]);
  expect(whole.suggestedFilename()).toBe('extras.txt');
  expect(errors).toEqual([]);
});
