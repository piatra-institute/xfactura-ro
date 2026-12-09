import type { Download, Locator, Page } from '@playwright/test';
import { resolveParameter, type ParameterDefinition } from '../../packages/xfactura-core/src/rules';
import { vatDefinitions, vatVersions } from '../../packages/xfactura-core/src/ro/vat';
import { bucharestDate } from '../../packages/xfactura-core/src/time';
import { expect, test } from './support/test';

async function contents(download: Download) {
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

test('existing invoicer retains imported data and generates JSON, PDF and XML in the browser', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const seller = {
    vatNumber: '12345678',
    vatPayer: false,
    name: 'Furnizor Fixture SRL',
    address: 'Strada Exemplu 1',
    city: 'Cluj-Napoca',
    county: 'Cluj',
    country: 'România',
  };
  const buyer = {
    ...seller,
    vatNumber: '87654321',
    name: 'Client Fixture SRL',
    address: 'Strada Exemplu 2',
  };
  const invoice = {
    id: 'invoice-fixture',
    seller,
    buyer,
    metadata: {
      number: 'REG-001',
      currency: 'RON',
      issueDate: Date.UTC(2026, 9, 1),
      dueDate: Date.UTC(2026, 9, 31),
    },
    products: [
      { name: 'Serviciu fixture', price: 100, quantity: 1, vatRate: 0, vatIncluded: false },
    ],
  };
  // A Bucharest address without a sector cannot be a valid e-Factura.
  const unplaced = {
    ...invoice,
    id: 'invoice-unplaced',
    buyer: { ...buyer, county: 'București', city: 'București' },
    metadata: { ...invoice.metadata, number: 'REG-002' },
  };
  const fixture = {
    defaultSeller: seller.vatNumber,
    companies: { [seller.vatNumber]: seller, [buyer.vatNumber]: buyer },
    invoices: { [invoice.id]: invoice, [unplaced.id]: unplaced },
    inventory: {},
  };
  const requests: string[] = [];
  page.on('request', (request) => requests.push(request.url()));
  await page.goto('/');
  await page.getByRole('button', { name: 'setări', exact: true }).click();
  await Promise.all([
    page.waitForEvent('load'),
    page.locator('input[type="file"][accept=".json"]').setInputFiles({
      name: 'import.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(fixture)),
    }),
  ]);
  await page.getByRole('button', { name: 'setări', exact: true }).click();
  const [jsonDownload] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'export', exact: true }).click(),
  ]);
  const exported = JSON.parse((await contents(jsonDownload)).toString());
  expect(exported.invoices).toEqual(fixture.invoices);
  expect(exported.companies).toEqual(fixture.companies);
  await page.getByRole('button', { name: 'înapoi', exact: true }).click();
  await page.getByRole('button', { name: 'facturi', exact: true }).click();
  const row = page.locator('.scrollable-view > div').filter({ hasText: 'REG-001' });
  await expect(row).toHaveCount(1);
  await row.getByRole('button', { name: 'editare', exact: true }).click();
  const editor = page
    .locator('.scrollable-view')
    .filter({ has: page.getByText('editare factură', { exact: true }) });
  await expect(editor.getByRole('button', { name: 'export pdf', exact: true })).toBeEnabled();
  const [pdf] = await Promise.all([
    page.waitForEvent('download'),
    editor.getByRole('button', { name: 'export pdf', exact: true }).click(),
  ]);
  expect((await contents(pdf)).subarray(0, 5).toString()).toBe('%PDF-');
  const [xml] = await Promise.all([
    page.waitForEvent('download'),
    editor.getByRole('button', { name: 'generare efactura', exact: true }).click(),
  ]);
  const xmlText = (await contents(xml)).toString();
  expect(xmlText).toContain('<cbc:ID>REG-001</cbc:ID>');
  expect(xmlText).toContain('urn:oasis:names:specification:ubl:schema:xsd:Invoice-2');
  expect(xmlText).toContain('Furnizor Fixture SRL');
  expect(xmlText).toContain('<cbc:IssueDate>2026-10-01</cbc:IssueDate>');
  expect(xmlText).toContain('<cbc:CountrySubentity>RO-CJ</cbc:CountrySubentity>');
  // A seller without a VAT code invoices outside the scope of VAT (category O).
  expect(xmlText).toMatch(/<cac:ClassifiedTaxCategory>\s*<cbc:ID>O<\/cbc:ID>/);
  expect(requests.filter((url) => url.includes('/api/einvoice'))).toEqual([]);

  await editor.getByRole('button', { name: 'înapoi', exact: true }).click();
  const unplacedRow = page.locator('.scrollable-view > div').filter({ hasText: 'REG-002' });
  await unplacedRow.getByRole('button', { name: 'editare', exact: true }).click();
  await editor.getByRole('button', { name: 'generare efactura', exact: true }).click();
  await expect(editor.getByRole('alert')).toContainText('Pentru București');
  expect(errors).toEqual([]);
});

/** The time the browser's clock is held at: invoices issued "today" are dated 2 November 2026. */
const today = new Date('2026-11-02T10:00:00Z');

/** The standard rate the register gives for that day, as a new line shows it. */
function registerRate() {
  const definition = vatDefinitions.find(
    (item) => item.key === 'ro.vat.rate',
  ) as ParameterDefinition<string>;
  const resolution = resolveParameter(definition, vatVersions, {
    axis: 'vat_chargeability_date',
    date: bucharestDate(today.getTime()),
    scope: { category: 'S' },
    mode: 'preview',
  });
  return resolution.ok ? resolution.value : '';
}

/** The totals the screen shows under the lines, as decimal text. */
async function screenTotals(page: Page, scope: Locator) {
  const shown = async (label: string) => {
    const text = await scope
      .locator('dl > div')
      .filter({ has: page.getByText(label, { exact: true }) })
      .locator('dd')
      .innerText();
    return text.replace(/[^\d,-]/g, '').replace(',', '.');
  };
  return [await shown('total fără TVA'), await shown('total TVA'), await shown('total')];
}

/** The same totals in the e-Factura: BT-109, BT-110 and BT-115. */
function xmlTotals(xml: string) {
  const amount = (name: string) =>
    new RegExp(`<cbc:${name} currencyID="RON">([-\\d.]+)<`).exec(xml)?.[1];
  return [amount('TaxExclusiveAmount'), amount('TaxAmount'), amount('PayableAmount')];
}

test('a stored date that is no date is refused at its field, for the PDF and the e-Factura', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const downloads: Download[] = [];
  page.on('download', (download) => downloads.push(download));
  await page.clock.setFixedTime(today);
  const seller = {
    vatNumber: 'RO12345678',
    vatPayer: true,
    name: 'Furnizor Fixture SRL',
    address: 'Strada Exemplu 1',
    city: 'Cluj-Napoca',
    county: 'Cluj',
    country: 'România',
  };
  const stored = (id: string, number: string, metadata: Record<string, unknown>) => ({
    id,
    seller,
    buyer: { ...seller, vatNumber: 'RO87654321', name: 'Client Fixture SRL' },
    metadata: {
      number,
      currency: 'RON',
      issueDate: Date.UTC(2026, 9, 1, 9),
      dueDate: Date.UTC(2026, 9, 31, 9),
      ...metadata,
    },
    products: [
      { name: 'Serviciu fixture', price: 100, quantity: 1, vatRate: 21, vatIncluded: false },
    ],
  });
  // An instant of 1970, which no Romanian calendar date the e-Factura writes stands for.
  const invoices = [
    stored('bad-issue', 'NOD-001', { issueDate: 1 }),
    stored('bad-due', 'NOD-002', { dueDate: 1 }),
    stored('bad-corrected', 'NOD-003', {
      correctedInvoices: [{ number: 'NOD-000', issueDate: 1 }],
    }),
    // Values a stored record may hold that are no date either, not the absence of one.
    stored('zero-issue', 'NOD-004', { issueDate: 0, dueDate: null }),
    // A record whose corrected invoices are no list, and one whose list holds a null entry.
    stored('no-list', 'NOD-005', { correctedInvoices: {} }),
    stored('null-entry', 'NOD-006', {
      correctedInvoices: [null, { number: 'NOD-000', issueDate: 1 }],
    }),
  ];
  await page.goto('/');
  await page.getByRole('button', { name: 'setări', exact: true }).click();
  await Promise.all([
    page.waitForEvent('load'),
    page.locator('input[type="file"][accept=".json"]').setInputFiles({
      name: 'import.json',
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          defaultSeller: seller.vatNumber,
          companies: {},
          invoices: Object.fromEntries(invoices.map((item) => [item.id, item])),
          inventory: {},
        }),
      ),
    }),
  ]);
  await page.getByRole('button', { name: 'facturi', exact: true }).click();
  const editor = page
    .locator('.scrollable-view')
    .filter({ has: page.getByText('editare factură', { exact: true }) });
  const edit = async (number: string) => {
    await page
      .locator('.scrollable-view > div')
      .filter({ hasText: number })
      .getByRole('button', { name: 'editare', exact: true })
      .click();
    await expect(editor.locator('input[name="număr"]')).toHaveValue(number);
  };
  const pdf = editor.getByRole('button', { name: 'export pdf', exact: true });
  const xml = editor.getByRole('button', { name: 'generare efactura', exact: true });
  /** Both exports are refused with the message under the field, and nowhere else. */
  const refusedAt = async (field: Locator, message: string) => {
    for (const button of [pdf, xml]) {
      await button.click();
      await expect(field).toHaveAccessibleDescription(message);
      await expect(editor.getByRole('alert')).toHaveText([message]);
    }
  };

  await edit('NOD-001');
  const issue = editor.locator('input[name="emitere"]');
  // The field shows no day rather than the one the calendar opens on.
  await expect(issue).toHaveValue('');
  await refusedAt(issue, 'Data emiterii nu este validă: alegeți-o din calendar.');
  // A day picked ends the refusal, and the PDF is written.
  await issue.click();
  await editor.getByRole('button', { name: '20', exact: true }).click();
  await expect(issue).toHaveValue('20 noiembrie 2026');
  await expect(editor.getByRole('alert')).toHaveCount(0);
  const [written] = await Promise.all([page.waitForEvent('download'), pdf.click()]);
  expect((await contents(written)).subarray(0, 5).toString()).toBe('%PDF-');
  await editor.getByRole('button', { name: 'înapoi', exact: true }).click();

  await edit('NOD-002');
  const due = editor.locator('input[name="scadență"]');
  await expect(due).toHaveValue('');
  await refusedAt(due, 'Data scadenței nu este validă: alegeți-o din calendar.');
  await editor.getByRole('button', { name: 'înapoi', exact: true }).click();

  await edit('NOD-003');
  const correctedDate = editor.getByLabel('emisă la', { exact: true });
  await expect(correctedDate).toHaveValue('');
  await refusedAt(
    correctedDate,
    'Data facturii corectate NOD-000 nu este validă: completați-o din nou.',
  );
  await editor.getByRole('button', { name: 'înapoi', exact: true }).click();

  // A stored 0 or null shows an empty field, not today, the day the calendar opens on.
  await edit('NOD-004');
  await expect(issue).toHaveValue('');
  await expect(due).toHaveValue('');
  await refusedAt(issue, 'Data emiterii nu este validă: alegeți-o din calendar.');
  await editor.getByRole('button', { name: 'înapoi', exact: true }).click();

  // The editor opens, names no corrected invoice, and writes the PDF and the e-Factura.
  await edit('NOD-005');
  await expect(correctedDate).toHaveCount(0);
  const [plain] = await Promise.all([page.waitForEvent('download'), pdf.click()]);
  expect((await contents(plain)).subarray(0, 5).toString()).toBe('%PDF-');
  const [einvoice] = await Promise.all([page.waitForEvent('download'), xml.click()]);
  expect((await contents(einvoice)).toString()).not.toContain('BillingReference');
  await editor.getByRole('button', { name: 'înapoi', exact: true }).click();

  // The null entry names no invoice: the one row is the reference, refused at its date.
  await edit('NOD-006');
  await expect(correctedDate).toHaveCount(1);
  await refusedAt(
    correctedDate,
    'Data facturii corectate NOD-000 nu este validă: completați-o din nou.',
  );

  // Only the PDF written after the day was picked, and the PDF and e-Factura of the record
  // without a list.
  expect(downloads).toHaveLength(3);
  expect(errors).toEqual([]);
});

test.describe('in a browser whose timezone is UTC', () => {
  // The original invoice's instant is 1 October in Romania and still 30 September in UTC: every
  // date shown and written must be the Romanian one.
  test.use({ timezoneId: 'UTC' });

  test('a storno names the invoice it corrects, and the screen shows the e-Factura amounts', async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.clock.setFixedTime(today);
    const seller = {
      vatNumber: 'RO12345678',
      vatPayer: true,
      name: 'Furnizor Fixture SRL',
      address: 'Strada Exemplu 1',
      city: 'Cluj-Napoca',
      county: 'Cluj',
      country: 'România',
    };
    const buyer = {
      ...seller,
      vatNumber: 'RO87654321',
      name: 'Client Fixture SRL',
      address: 'Strada Exemplu 2',
    };
    // Three lines of 0.1 × 3 at 21% with 10% off: each line's VAT rounded and summed, as the
    // screen once added them, is 0.18; the e-Factura's VAT on the 0.81 total is 0.17.
    const line = (name: string) => ({
      name,
      price: 0.1,
      quantity: 3,
      vatRate: 21,
      vatIncluded: false,
      allowance: { amount: 10, reason: 'Discount', fixedAmount: false },
    });
    const original = {
      id: 'invoice-original',
      seller,
      buyer,
      metadata: {
        number: 'STO-001',
        currency: 'RON',
        issueDate: Date.UTC(2026, 8, 30, 22, 30),
        dueDate: Date.UTC(2026, 9, 31, 9),
      },
      products: [line('Lucrare A'), line('Lucrare B'), line('Lucrare C')],
    };
    const fixture = {
      defaultSeller: seller.vatNumber,
      companies: {},
      invoices: { [original.id]: original },
      inventory: {},
    };
    await page.goto('/');
    await page.getByRole('button', { name: 'setări', exact: true }).click();
    await Promise.all([
      page.waitForEvent('load'),
      page.locator('input[type="file"][accept=".json"]').setInputFiles({
        name: 'import.json',
        mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify(fixture)),
      }),
    ]);

    // A new line starts at the register's standard rate for the issue date.
    await page.getByRole('button', { name: 'Închide meniul', exact: true }).click();
    const rates = page.locator('input[name="TVA %"]');
    await expect(rates).toHaveCount(1);
    await expect(rates.first()).toHaveValue(registerRate());
    // Each line's amount is core's: 1 × 1.005 is 1.01 in decimals (1.00 in floating point),
    // with 0.21 VAT.
    const prices = page.locator('input[name="preț"]');
    await prices.first().fill('1.005');
    await rates.first().fill('21');
    await expect(page.locator('input[name="total"]').first()).toHaveValue(/^1,22\sRON$/);
    await page.getByRole('button', { name: 'adăugare produs/serviciu', exact: true }).click();
    await expect(rates).toHaveCount(2);
    await expect(rates.nth(1)).toHaveValue(registerRate());
    // A quantity and an allowance typed with a minus keep it through "-" and "-0".
    const newQuantity = page.locator('input[name="cantitate"]').nth(1);
    await newQuantity.fill('');
    await newQuantity.pressSequentially('-0.5');
    await expect(newQuantity).toHaveValue('-0.5');
    await page.locator('li').nth(1).getByRole('button').click();
    await page.getByRole('button', { name: 'discount', exact: true }).click();
    const allowance = page.locator('input[name="valoare"]');
    await allowance.fill('');
    await allowance.pressSequentially('-0.5');
    await expect(allowance).toHaveValue('-0.5');

    // The stored invoice: the screen's totals are the XML's.
    await page.getByRole('button', { name: 'Deschide meniul', exact: true }).click();
    await page.getByRole('button', { name: 'facturi', exact: true }).click();
    const row = page.locator('.scrollable-view > div').filter({ hasText: 'STO-001' });
    await row.getByRole('button', { name: 'editare', exact: true }).click();
    const editor = page
      .locator('.scrollable-view')
      .filter({ has: page.getByText('editare factură', { exact: true }) });
    await expect(editor.getByRole('button', { name: 'stornează', exact: true })).toBeVisible();
    const shownOriginal = await screenTotals(page, editor);
    const [originalXml] = await Promise.all([
      page.waitForEvent('download'),
      editor.getByRole('button', { name: 'generare efactura', exact: true }).click(),
    ]);
    const originalText = (await contents(originalXml)).toString();
    expect(originalText).toContain('<cbc:IssueDate>2026-10-01</cbc:IssueDate>');
    expect(xmlTotals(originalText)).toEqual(['0.81', '0.17', '0.98']);
    expect(shownOriginal).toEqual(xmlTotals(originalText));
    // Enter in the buyer's county, its suggestions shown and none highlighted, keeps what was
    // typed; a highlighted one is chosen.
    const county = editor.locator('input[name="județ"]').nth(1);
    await county.fill('Gala');
    await expect(editor.getByRole('button', { name: 'Galați', exact: true })).toBeVisible();
    await county.press('Enter');
    await expect(county).toHaveValue('Gala');
    expect(errors).toEqual([]);
    await editor.getByText('metadata', { exact: true }).click();
    await county.click();
    await county.press('ArrowDown');
    await county.press('Enter');
    await expect(county).toHaveValue('Galați');

    // „Stornează” from the list opens the storno as the new invoice.
    await editor.getByRole('button', { name: 'înapoi', exact: true }).click();
    await row.getByRole('button', { name: 'stornează', exact: true }).click();
    const quantities = page.locator('input[name="cantitate"]');
    await expect(quantities).toHaveCount(3);
    for (const quantity of await quantities.all()) await expect(quantity).toHaveValue('-3');
    const correctedNumber = page.getByLabel('factură corectată', { exact: true });
    const correctedDate = page.getByLabel('emisă la', { exact: true });
    await expect(correctedNumber).toHaveValue('STO-001');
    await expect(correctedDate).toHaveValue('2026-10-01');
    await page.locator('input[name="număr"]').fill('STO-002');
    // A partial return, the minus typed by hand.
    await quantities.first().fill('');
    await quantities.first().pressSequentially('-2');
    await expect(quantities.first()).toHaveValue('-2');
    const shownStorno = await screenTotals(page, page.locator('body'));
    const [stornoXml] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'generare efactura', exact: true }).click(),
    ]);
    const stornoText = (await contents(stornoXml)).toString();
    expect(stornoText).toContain('<cbc:InvoiceTypeCode>380</cbc:InvoiceTypeCode>');
    expect(stornoText).toMatch(
      /<cac:BillingReference>\s*<cac:InvoiceDocumentReference>\s*<cbc:ID>STO-001<\/cbc:ID>\s*<cbc:IssueDate>2026-10-01<\/cbc:IssueDate>/,
    );
    expect(
      [...stornoText.matchAll(/<cbc:InvoicedQuantity unitCode="C62">([^<]+)</g)].map(
        (match) => match[1],
      ),
    ).toEqual(['-2', '-3', '-3']);
    expect(xmlTotals(stornoText)).toEqual(['-0.72', '-0.15', '-0.87']);
    expect(shownStorno).toEqual(xmlTotals(stornoText));
    const [stornoPdf] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'export pdf', exact: true }).click(),
    ]);
    expect((await contents(stornoPdf)).subarray(0, 5).toString()).toBe('%PDF-');

    // Without the corrected invoice, the negative invoice is refused at that field.
    await page
      .getByRole('button', { name: 'eliminare factură corectată STO-001', exact: true })
      .click();
    await page.getByRole('button', { name: 'generare efactura', exact: true }).click();
    const refusal = page.getByRole('alert').filter({ hasText: 'Totalul facturii' });
    await expect(refusal).toHaveText(
      'Totalul facturii este negativ: completați numărul și data facturii corectate.',
    );
    // Beside the control that fills it, not under the button.
    await expect(refusal.locator('xpath=preceding-sibling::button[1]')).toHaveText(
      'adăugare factură corectată',
    );
    // The number completes from the buyer's invoices in this browser, with their Romanian date;
    // Enter without a chosen suggestion keeps what was typed.
    await page.getByRole('button', { name: 'adăugare factură corectată', exact: true }).click();
    await expect(refusal).toHaveCount(0);
    await correctedNumber.fill('STO-00');
    await expect(
      page.getByRole('button', { name: 'STO-001 · 01.10.2026', exact: true }),
    ).toBeVisible();
    await correctedNumber.press('Enter');
    await expect(correctedNumber).toHaveValue('STO-00');
    // The suggestions come back when the field is focused again.
    await page.getByText('metadata', { exact: true }).click();
    await correctedNumber.click();
    await page.getByRole('button', { name: 'STO-001 · 01.10.2026', exact: true }).click();
    await expect(correctedNumber).toHaveValue('STO-001');
    await expect(correctedDate).toHaveValue('2026-10-01');
    // A negative invoice names the corrected invoice's date too: refused at the date field.
    await correctedDate.fill('');
    await page.getByRole('button', { name: 'generare efactura', exact: true }).click();
    await expect(correctedDate).toHaveAccessibleDescription(
      'Completați data facturii corectate STO-001.',
    );
    await expect(page.getByRole('alert').filter({ hasText: 'Completați data' })).toBeVisible();

    // A buyer whose code is a CNP, or the code of a person who gave none, is shown as a person.
    const buyerCode = page.locator('input[name="CUI"]').nth(1);
    await buyerCode.fill('RO1800101400016');
    await expect(page.getByText('CNP · cumpărător persoană fizică', { exact: true })).toBeVisible();
    await buyerCode.fill('RO0000000000000');
    await expect(
      page.getByText('CNP necomunicat · cumpărător persoană fizică', { exact: true }),
    ).toBeVisible();
    expect(errors).toEqual([]);
  });
});

// A calendar hands over the browser's local midnight of the day picked: east of Romania that
// instant is still the day before there. The day picked is the day written, and a stored instant
// opens on its Romanian day, whichever side of Romania the browser is.
for (const timezoneId of ['Asia/Tokyo', 'America/New_York'])
  test.describe(`in a browser whose timezone is ${timezoneId}`, () => {
    test.use({ timezoneId });

    test('a day picked in the calendar is the day the e-Factura writes', async ({ page }) => {
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.clock.setFixedTime(today);
      const seller = {
        vatNumber: 'RO12345678',
        vatPayer: true,
        name: 'Furnizor Fixture SRL',
        address: 'Strada Exemplu 1',
        city: 'Cluj-Napoca',
        county: 'Cluj',
        country: 'România',
      };
      // As an older build stored it: issued at 00:30 on 1 October in Romania (still 30 September
      // in New York), due at 20:30 on 31 October (already 1 November in Tokyo).
      const stored = {
        id: 'invoice-dated',
        seller,
        buyer: { ...seller, vatNumber: 'RO87654321', name: 'Client Fixture SRL' },
        metadata: {
          number: 'DAT-001',
          currency: 'RON',
          issueDate: Date.parse('2026-09-30T21:30:00Z'),
          dueDate: Date.parse('2026-10-31T18:30:00Z'),
        },
        products: [
          { name: 'Serviciu fixture', price: 100, quantity: 1, vatRate: 21, vatIncluded: false },
        ],
      };
      await page.goto('/');
      await page.getByRole('button', { name: 'setări', exact: true }).click();
      await Promise.all([
        page.waitForEvent('load'),
        page.locator('input[type="file"][accept=".json"]').setInputFiles({
          name: 'import.json',
          mimeType: 'application/json',
          buffer: Buffer.from(
            JSON.stringify({
              defaultSeller: seller.vatNumber,
              companies: {},
              invoices: { [stored.id]: stored },
              inventory: {},
            }),
          ),
        }),
      ]);
      await page.getByRole('button', { name: 'facturi', exact: true }).click();
      const row = page.locator('.scrollable-view > div').filter({ hasText: 'DAT-001' });
      await expect(row).toContainText('31.10.2026 · DAT-001');
      await row.getByRole('button', { name: 'editare', exact: true }).click();
      const editor = page
        .locator('.scrollable-view')
        .filter({ has: page.getByText('editare factură', { exact: true }) });
      const issue = editor.locator('input[name="emitere"]');
      const due = editor.locator('input[name="scadență"]');
      const xmlDates = async () => {
        const [xml] = await Promise.all([
          page.waitForEvent('download'),
          editor.getByRole('button', { name: 'generare efactura', exact: true }).click(),
        ]);
        const text = (await contents(xml)).toString();
        return [/<cbc:IssueDate>([^<]+)</.exec(text)?.[1], /<cbc:DueDate>([^<]+)</.exec(text)?.[1]];
      };

      // The stored invoice opens on its Romanian days.
      await expect(issue).toHaveValue('1 octombrie 2026');
      await expect(due).toHaveValue('31 octombrie 2026');
      expect(await xmlDates()).toEqual(['2026-10-01', '2026-10-31']);

      // Days the calendar shows once in October's grid.
      await issue.click();
      await editor.getByRole('button', { name: '20', exact: true }).click();
      await expect(issue).toHaveValue('20 octombrie 2026');
      await due.click();
      await editor.getByRole('button', { name: '27', exact: true }).click();
      await expect(due).toHaveValue('27 octombrie 2026');
      expect(await xmlDates()).toEqual(['2026-10-20', '2026-10-27']);

      await editor.getByRole('button', { name: 'salvare', exact: true }).click();
      await expect(row).toContainText('27.10.2026 · DAT-001');
      const saved = await page.evaluate(
        (id) =>
          (
            JSON.parse(localStorage.getItem('ZXFCT')!) as {
              state: {
                invoices: Record<string, { metadata: { issueDate: number; dueDate: number } }>;
              };
            }
          ).state.invoices[id]!.metadata,
        stored.id,
      );
      expect([bucharestDate(saved.issueDate), bucharestDate(saved.dueDate)]).toEqual([
        '2026-10-20',
        '2026-10-27',
      ]);
      expect(errors).toEqual([]);
    });
  });
