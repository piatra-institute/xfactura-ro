import type { Page } from '@playwright/test';
import { expect, test } from './support/test';
import type { Question } from '../../packages/xfactura-web/components/accounting/questions';
import { chooseMonth, dateField, monthField, typeDate } from './support/shell';
import { held, mockWorklist } from './support/worklist';

/** A form of the component page, its submit button and what it last submitted. */
function sample(page: Page, title: string) {
  const form = page.getByRole('form', { name: title, exact: true });
  return {
    form,
    submit: () => form.getByRole('button', { name: 'Trimite', exact: true }).click(),
    sent: form.getByRole('status', { name: 'Valori trimise' }),
  };
}

test.beforeEach(async ({ page }) => {
  await page.goto('/contabilitate/componente');
  await expect(page.getByRole('heading', { level: 1, name: 'Componente' })).toBeVisible();
});

test('a date field submits the day its text shows, or nothing, and completes nothing', async ({
  page,
}) => {
  const { form, submit, sent } = sample(page, 'Date');
  const required = dateField(form, 'Data obligatorie');
  await expect(required).toHaveAttribute('placeholder', 'zz.ll.aaaa');
  await expect(required).toHaveAttribute('inputmode', 'numeric');
  await submit();
  await expect(form.getByText('Completează data.', { exact: true })).toBeVisible();
  await expect(sent).toHaveText('');
  // Part of a date, a two-digit year and a pasted ISO date are refused as they are shown:
  // nothing is completed or guessed.
  for (const typed of ['17.11', '17.11.26', '2026-11-17']) {
    await required.fill(typed);
    await submit();
    await expect(form.getByText('Scrie data ca 17.11.2026.', { exact: true })).toBeVisible();
    await expect(required).toHaveValue(typed);
    await expect(sent).toHaveText('');
  }
  // A whole date pasted with other separators, or as its eight digits, shows with dots.
  for (const pasted of ['17/11/2026', '17112026']) {
    await required.fill(pasted);
    await expect(required).toHaveValue('17.11.2026');
  }
  await typeDate(form, 'Data obligatorie', '17.11.2026');
  // The optional date, emptied, submits empty.
  await dateField(form, 'Data opțională').fill('');
  await submit();
  await expect(sent).toHaveText(JSON.stringify({ required: '2026-11-17', optional: '' }));
  // A day written without its zeros, between spaces, is the same day, shown as it is read.
  await required.fill(' 5.1.2026 ');
  await submit();
  await expect(sent).toHaveText(JSON.stringify({ required: '2026-01-05', optional: '' }));
  await expect(required).toHaveValue('05.01.2026');
});

test('a day that does not exist stays as typed and is refused, after focus leaves too', async ({
  page,
}) => {
  const { form, submit, sent } = sample(page, 'Date');
  const required = dateField(form, 'Data obligatorie');
  const reason = 'Ziua scrisă nu există în calendar; verifică data.';
  await typeDate(form, 'Data obligatorie', '31.01.2026');
  // The month changed under a 31st: the draft stays, refused, and no other day is submitted.
  await required.fill('31.02.2026');
  await submit();
  await expect(required).toHaveValue('31.02.2026');
  await expect(form.getByText(reason, { exact: true })).toBeVisible();
  await expect(sent).toHaveText('');
  // 29 February exists in a leap year only.
  await required.fill('29.02.2026');
  await submit();
  await expect(form.getByText(reason, { exact: true })).toBeVisible();
  await expect(sent).toHaveText('');
  await typeDate(form, 'Data obligatorie', '29.02.2028');
  await submit();
  await expect(sent).toHaveText(JSON.stringify({ required: '2028-02-29', optional: '2026-11-17' }));
});

test('the dots the field puts as digits are typed are deleted with the digit before them', async ({
  page,
}, info) => {
  test.skip(info.project.name !== 'desktop', 'Deleting from a keyboard.');
  const { form, submit, sent } = sample(page, 'Date');
  const required = dateField(form, 'Data obligatorie');
  await required.click();
  await page.keyboard.type('17');
  await expect(required).toHaveValue('17.');
  // Backspace on the dot the field put goes through it, never stops on it.
  await page.keyboard.press('Backspace');
  await expect(required).toHaveValue('1');
  await page.keyboard.type('711');
  await expect(required).toHaveValue('17.11.');
  await page.keyboard.press('Backspace');
  await expect(required).toHaveValue('17.1');
  await page.keyboard.type('12026');
  await expect(required).toHaveValue('17.11.2026');
  // Inside the text, an edit is left as typed: nothing moves under the caret.
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Backspace');
  await expect(required).toHaveValue('1.11.2026');
  await page.keyboard.type('8');
  await expect(required).toHaveValue('18.11.2026');
  await submit();
  await expect(sent).toHaveText(JSON.stringify({ required: '2026-11-18', optional: '2026-11-17' }));
});

test('a refused date is marked invalid, described by its reason and takes focus', async ({
  page,
}) => {
  const { form, submit } = sample(page, 'Date');
  const required = dateField(form, 'Data obligatorie');
  await required.fill('17.11');
  await submit();
  const reason = 'Scrie data ca 17.11.2026.';
  await expect(form.getByText(reason, { exact: true })).toBeVisible();
  await expect(required).toBeFocused();
  await expect(required).toHaveAttribute('aria-invalid', 'true');
  await expect(required).toHaveAccessibleDescription(reason);
  // Corrected, the field is no longer marked.
  await required.fill('17.11.2026');
  await expect(required).not.toHaveAttribute('aria-invalid', 'true');
});

test.describe('with the browser in English', () => {
  test.use({ locale: 'en-US' });

  test('a date outside its bounds is refused in Romanian, with the bound', async ({ page }) => {
    const { form, submit, sent } = sample(page, 'Dată în afara limitelor');
    await expect(
      form.getByText('Alege o dată începând cu 01.01.2027.', { exact: true }),
    ).toBeVisible();
    await expect(form.getByText(/Value must/)).toHaveCount(0);
    await submit();
    await expect(sent).toHaveText('');
    await typeDate(form, 'Data de dinainte', '05.01.2027');
    await submit();
    await expect(sent).toHaveText(JSON.stringify({ early: '2027-01-05' }));
  });
});

test('answer dates and months cannot be edited while the answer is being saved', async ({
  page,
}) => {
  const question = (id: string, kind: string, prompt: string): Question => ({
    id,
    kind,
    subject: { kind: 'vehicle', id: 'B123XFA' },
    params: {},
    prompt,
    status: 'open',
    askedBy: 'person',
    agentId: null,
    createdAt: '2026-01-01T09:00:00Z',
    due: null,
    answer: null,
  });
  const vehicle = question(
    'vehicle',
    'vehicle.use',
    'Vehiculul B123XFA este folosit exclusiv pentru activitatea economică?',
  );
  const deferral = question('deferral', 'deferral.schedule', 'Ce perioadă acoperă suma?');
  let hold = held();
  const answers: Record<string, unknown>[] = [];
  await mockWorklist(
    page,
    async (operation, input) => {
      if (operation === 'questions.list')
        return { body: { items: [vehicle, deferral], next: null } };
      if (operation === 'questions.answer') {
        answers.push(input);
        await hold.promise;
        return { body: vehicle };
      }
      return { body: { items: [], next: null } };
    },
    {
      'capabilities.list': {
        capabilities: ['questions.list', 'questions.answer', 'proposals.list'].map((id) => ({
          id,
        })),
      },
    },
  );
  await page.goto('/contabilitate?company=company&view=questions&question=vehicle');
  await page
    .getByRole('combobox', { name: 'Folosirea vehiculului', exact: true })
    .selectOption('mixed');
  await typeDate(page, 'De la', '03.01.2026');
  await page.getByRole('button', { name: 'Păstrează răspunsul', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Se păstrează…', exact: true })).toBeVisible();
  // While the answer is saved, the date takes neither focus nor text.
  await expect(dateField(page, 'De la')).toBeDisabled();
  hold.release();
  await expect(page.getByRole('button', { name: 'Se păstrează…', exact: true })).toHaveCount(0);

  // A month answer is held the same way.
  hold = held();
  await page.goto('/contabilitate?company=company&view=questions&question=deferral');
  await chooseMonth(page, 'Prima lună', '2026-03');
  await page.getByLabel('Număr de luni', { exact: true }).fill('12');
  await page.getByRole('button', { name: 'Păstrează răspunsul', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Se păstrează…', exact: true })).toBeVisible();
  await expect(monthField(page, 'Prima lună').getByRole('button')).toBeDisabled();
  hold.release();
  expect(answers.at(-1)).toMatchObject({ value: { from: '2026-03', months: 12 } });
});

test('a month field refuses a value outside its bounds, set before or after', async ({ page }) => {
  const early = sample(page, 'Lună în afara limitelor');
  await expect(
    early.form.getByText('Alege o lună începând cu ianuarie 2027.', { exact: true }),
  ).toBeVisible();
  await early.submit();
  await expect(early.sent).toHaveText('');
  await chooseMonth(early.form, 'Luna de dinainte', '2027-03');
  await early.submit();
  await expect(early.sent).toHaveText(JSON.stringify({ early: '2027-03' }));

  const bounded = sample(page, 'Luni');
  await bounded.submit();
  await expect(bounded.sent).toHaveText(JSON.stringify({ bounded: '2026-11' }));
  await bounded.form.getByRole('button', { name: 'Începe limita în 2027', exact: true }).click();
  await expect(
    bounded.form.getByText('Alege o lună între ianuarie 2027 și decembrie 2027.', { exact: true }),
  ).toBeVisible();
  await expect(bounded.form.getByRole('group', { name: 'Luna limitată' })).toHaveAttribute(
    'data-invalid',
    'true',
  );
  await bounded.form.getByRole('button', { name: 'Trimite', exact: true }).click();
  // The earlier submission stays: this one was refused.
  await expect(bounded.sent).toHaveText(JSON.stringify({ bounded: '2026-11' }));
});

test('a money field refuses an empty required amount and text that is not one', async ({
  page,
}) => {
  const { form, submit, sent } = sample(page, 'Sume');
  await submit();
  await expect(form.getByText('Completează suma.', { exact: true })).toBeVisible();
  await expect(sent).toHaveText('');
  const amount = form.getByLabel('Sumă obligatorie', { exact: true });
  await amount.fill('1.2.3');
  await amount.blur();
  await expect(
    form.getByText('Scrie suma ca 1.234,56, cu cel mult două zecimale.', { exact: true }),
  ).toBeVisible();
  await submit();
  await expect(sent).toHaveText('');
  await amount.fill('1.234,5');
  const yen = form.getByLabel('Sumă în yeni', { exact: true });
  await yen.fill('12,5');
  await yen.blur();
  await expect(
    form.getByText('Scrie suma ca 1.234, fără zecimale.', { exact: true }),
  ).toBeVisible();
  await submit();
  await expect(sent).toHaveText('');
  await yen.fill('1.234');
  await submit();
  // JPY has no minor unit, so no `.00`; the disabled amount is not submitted.
  await expect(sent).toHaveText(JSON.stringify({ amount: '1234.50', yen: '1234' }));
  await expect(amount).toHaveValue('1.234,50');
});

test('a combobox filters its options by code and by name as they are typed', async ({ page }) => {
  const { form, submit, sent } = sample(page, 'Conturi');
  const input = form.getByRole('combobox', { name: 'Cont', exact: true });
  await input.click();
  await input.fill('411');
  await expect(page.getByRole('option')).toHaveText(['4111Clienți']);
  await input.fill('furn');
  await expect(page.getByRole('option')).toHaveText(['401Furnizori']);
  await input.fill('banci lei');
  await expect(page.getByRole('option')).toHaveText(['5121Conturi la bănci în lei']);
  // On a touch screen the list is revealed once no on-screen keyboard is moving.
  await expect(page.locator('.acc-listbox-popover')).toHaveCSS('opacity', '1');
  await page.getByRole('option').click();
  await submit();
  await expect(sent).toHaveText(JSON.stringify({ account: '5121', kind: 'general' }));
});
