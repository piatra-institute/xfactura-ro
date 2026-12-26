import type { Locator, Page } from '@playwright/test';
import { e2eClock } from '../../playwright.config';
import { expect, test } from './support/test';
import { signInWithCompany } from './support/session';
import {
  chooseOption,
  chooseTheme,
  dateField,
  expectTheme,
  openSection,
  openTab,
  selectButton,
  typeDate,
} from './support/shell';
import { held, openWorkRow, workItem, workRow } from './support/worklist';

const agent = (page: Page, name: string) =>
  page.locator('.acc-agent').filter({ has: page.getByRole('heading', { name, exact: true }) });

/** No part of the screen is wider than the window. */
const fits = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

/** Calls an operation as the agent does, outside the browser's session. */
const asAgent = (page: Page, token: string, company: string, operation: string, input = {}) =>
  page.request.post(`/api/accounting/v1/companies/${company}/capabilities/${operation}`, {
    headers: { Authorization: `Bearer ${token}`, 'Idempotency-Key': crypto.randomUUID() },
    data: input,
  });

async function issue(page: Page, name: string, access: string) {
  await page.getByLabel('Nume', { exact: true }).fill(name);
  await chooseOption(page.locator('.acc-agent-form'), 'Acces', access);
  await page.getByRole('button', { name: 'Emite accesul', exact: true }).click();
  const heading = page.getByRole('heading', { name: `Conectarea agentului ${name}`, exact: true });
  await expect(heading).toBeFocused();
  return page.getByRole('textbox', { name: 'Credențială', exact: true }).inputValue();
}

const copy = async (page: Page, button: Locator) => {
  await button.click();
  await expect(page.getByRole('button', { name: 'Copiat', exact: true }).first()).toBeVisible();
  return page.evaluate(() => navigator.clipboard.readText());
};

test('an agent is given an access shown once, connects with it over MCP and is revoked', async ({
  page,
}, info) => {
  const logged: string[] = [];
  page.on('console', (message) => logged.push(message.text()));
  const errors = await signInWithCompany(
    page,
    info,
    'accounting',
    `Agenți ${info.project.name} SRL`,
  );
  const company = new URL(page.url()).searchParams.get('company')!;
  await openSection(page, 'Setări');
  await openTab(page, 'Agenți');
  await expect(page.getByText('Niciun agent activ.', { exact: true })).toBeVisible();

  // The narrowest access is the one offered; a day the engine refuses is refused here.
  const form = page.locator('.acc-agent-form');
  await expect(selectButton(form, 'Acces')).toContainText('Doar citește');
  await expect(form).toContainText(
    'CNP-urile, salariile fiecărui angajat și datele medicale îi sunt ascunse.',
  );
  await expect(form).toContainText('Le poate afla totuși din fișierele încărcate');
  await expect(dateField(form, 'Valabil până la')).toHaveValue('17.12.2026');
  await dateField(form, 'Valabil până la').fill('16.02.2027');
  await page.getByLabel('Nume', { exact: true }).fill('Cititor');
  await page.getByRole('button', { name: 'Emite accesul', exact: true }).click();
  await expect(dateField(form, 'Valabil până la')).toBeFocused();
  await expect(page.locator('.acc-credential')).toHaveCount(0);
  await typeDate(form, 'Valabil până la', '14.02.2027');

  const token = await issue(page, 'Cititor', 'Doar citește');
  expect(token).toMatch(/^xfa_[0-9a-f]{64}$/);
  const address = await page.getByRole('textbox', { name: 'Adresă MCP' }).inputValue();
  expect(address).toBe(`${new URL(page.url()).origin}/api/accounting/v1/companies/${company}/mcp`);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  expect(await copy(page, button('Copiază credențiala'))).toBe(token);
  await button('Copiază configurația').click();
  await expect(button('Copiat')).toHaveCount(2);
  const configuration = JSON.parse(await page.evaluate(() => navigator.clipboard.readText()));
  const [server] = Object.values(configuration.mcpServers) as {
    url: string;
    headers: Record<string, string>;
  }[];
  // What the configuration says is enough to connect.
  const answer = await page.request.post(server!.url, {
    headers: { ...server!.headers, Accept: 'application/json, text/event-stream' },
    data: {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'browser-suite', version: '1' },
      },
    },
  });
  expect(answer.status()).toBe(200);
  expect(await answer.text()).toContain('serverInfo');
  expect((await asAgent(page, token, company, 'company.summary')).status()).toBe(200);
  const refused = await asAgent(page, token, company, 'parties.create', { name: 'Partener' });
  expect((await refused.json()).error.code).toBe('AGENT_SCOPE');

  const reader = agent(page, 'Cititor');
  await expect(reader).toContainText('Activ');
  await expect(reader).toContainText('Doar citește');
  await expect(reader).toContainText('14.02.2027, 23:59');
  await expect(reader).toContainText('Niciuna; citirile nu se înregistrează');
  await expect(reader).toContainText(`accounting-${info.project.name}`);
  await reader.getByText(/^Permisiuni \(\d+\)$/).click();
  await expect(reader).toContainText(
    'CNP-urile, salariile fiecărui angajat și datele medicale îi sunt ascunse.',
  );
  await expect(reader).toContainText('Le poate afla totuși din fișierele încărcate');
  await reader.getByText(/^Registre \(\d+\)$/).click();
  await expect(reader).toContainText('Balanța de verificare a unui exercițiu financiar.');

  // The credential is nowhere the browser keeps things, and leaving the screen drops it.
  const kept = await page.evaluate(() =>
    JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie, location.href]),
  );
  expect(kept).not.toContain('xfa_');
  expect(logged.join('\n')).not.toContain(token);
  expect(await fits(page)).toBe(true);
  await openTab(page, 'Export');
  await openTab(page, 'Agenți');
  await expect(reader).toBeVisible();
  await expect(page.locator('.acc-credential')).toHaveCount(0);
  expect(await page.content()).not.toContain(token);

  // The other two presets are issued as offered, and the list calls them what they are.
  await expect(form).toContainText('Consultă registrele');
  await chooseOption(form, 'Acces', 'Citește și propune');
  await expect(form).toContainText('Are acces la CNP-uri și salarii.');
  await expect(form).toContainText('Interoghează ANAF (inclusiv SPV) și VIES');
  const proposer = await issue(page, 'Asistent', 'Citește și propune');
  await expect(agent(page, 'Asistent')).toContainText('Citește și propune');
  // An access issued, the form offers the narrowest one again.
  await expect(selectButton(form, 'Acces')).toContainText('Doar citește');
  const post = await asAgent(page, proposer, company, 'ledger.post', {});
  expect((await post.json()).error.code).toBe('AGENT_SCOPE');
  await button('Am copiat, ascunde credențiala').click();
  await expect(page.locator('.acc-credential')).toHaveCount(0);
  await issue(page, 'De înlocuit', 'Doar citește');
  await expect(page.locator('.acc-credential')).toContainText('sau emiți alt acces');
  await issue(page, 'Contabil', 'Citește, propune și contabilizează');
  await expect(page.getByRole('heading', { name: /^Conectarea agentului/ })).toHaveCount(1);
  await expect(agent(page, 'Contabil')).toContainText('Citește, propune și contabilizează');
  await asAgent(page, proposer, company, 'automation.pause', {
    scope: 'company',
    reason: 'Oprire de probă a agentului.',
  });

  // Renouncing keeps the access; confirming ends it at once.
  const dialog = page.getByRole('dialog', { name: 'Revocă accesul agentului', exact: true });
  await button('Revocă accesul agentului Cititor').click();
  await dialog.getByRole('button', { name: 'Renunță', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect((await asAgent(page, token, company, 'company.summary')).status()).toBe(200);
  await button('Revocă accesul agentului Cititor').click();
  await dialog.getByRole('button', { name: 'Revocă', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Accesul agentului Cititor a fost revocat.');
  expect((await asAgent(page, token, company, 'company.summary')).status()).toBe(401);
  // The button that asked is gone with its row: the keyboard goes on from the list.
  await expect(page.getByRole('heading', { name: 'Agenți activi', exact: true })).toBeFocused();
  await expect(agent(page, 'Asistent')).not.toContainText('Niciuna; citirile');
  // The credential shown is another agent's and stays, until its own access is revoked.
  await expect(page.locator('.acc-credential')).toBeVisible();
  await button('Revocă accesul agentului Contabil').click();
  await dialog.getByRole('button', { name: 'Revocă', exact: true }).click();
  await expect(page.locator('.acc-credential')).toHaveCount(0);
  await page.getByText('Agenți fără acces (2)', { exact: true }).click();
  await expect(reader).toContainText('Revocat');
  await expect(reader.getByRole('button')).toHaveCount(0);
  await chooseTheme(page, 'Întunecat');
  await expectTheme(page, 'dark');
  expect(await fits(page)).toBe(true);

  // The agent stopped automatic posting: De verificat says so, and a person resumes it there.
  await openSection(page, 'De verificat');
  const automation = page.getByRole('region', { name: 'Contabilizare automată', exact: true });
  await expect(automation).toContainText('Oprită');
  await expect(automation).toContainText('Agent: Asistent');
  await automation.getByRole('button', { name: 'Reia', exact: true }).click();
  const resume = page.getByRole('dialog', { name: 'Reia contabilizarea automată', exact: true });
  await resume.getByLabel('Motiv', { exact: true }).fill('Totul este în regulă.');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('status')).toContainText('Contabilizarea automată a fost reluată.');
  await expect(automation).toContainText('Pornită');

  // Stopped by keyboard, once a reason is given.
  await automation.getByRole('button', { name: 'Oprește', exact: true }).press('Enter');
  const pause = page.getByRole('dialog', { name: 'Oprește contabilizarea automată', exact: true });
  await expect(pause.getByLabel('Motiv', { exact: true })).toBeFocused();
  await page.keyboard.type('scurt');
  await page.keyboard.press('Enter');
  await expect(pause).toContainText('Scrie motivul în cel puțin 10 caractere.');
  await page.keyboard.type(', apoi verific furnizorii');
  await page.keyboard.press('Enter');
  await expect(automation).toContainText('Oprită');

  // The pause is an item of the list too, and its own step resumes it.
  const item = page.locator('[data-work-kind="automation.paused"]').first();
  await item.locator('.acc-work-toggle').first().click();
  await item.getByLabel('Motivul reluării', { exact: true }).fill('Furnizorii sunt verificați.');
  await item.getByRole('button', { name: 'Reia automatizarea', exact: true }).click();
  await expect(automation).toContainText('Pornită');
  await expect(item).toHaveCount(0);
  expect(errors).toEqual([]);
});

const grantOf = (id: string, name: string, status = 'active') => ({
  id,
  name,
  scopes: ['work.list'],
  toolsets: [],
  expiresAt: '2026-12-17T21:59:59.999Z',
  revoked: status === 'revoked',
  status,
  lastCommandAt: null,
  createdBy: 'person',
});

type Answer = { status?: number; body: unknown };
const refusal = (message: string): Answer => ({
  status: 500,
  body: { error: { code: 'SYNTHETIC', message } },
});

/** The company as a person who may run `operations` reads it; `answer` gives what a test is about,
 * and nothing for the reads it leaves empty. */
async function company(
  page: Page,
  operations: string[],
  answer: (
    operation: string,
    input: Record<string, unknown>,
  ) => Answer | undefined | Promise<Answer | undefined>,
) {
  await page.route('**/api/accounting/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    const operation = pathname.split('/capabilities/')[1];
    const input = (route.request().postDataJSON() ?? {}) as Record<string, unknown>;
    const { status = 200, body } = !operation
      ? {
          body: pathname.endsWith('/session')
            ? { id: 'person', name: 'Persoană sintetică', email: 'viewer@example.test' }
            : [{ id: 'company', name: 'Verificare sintetică SRL', cui: '12345678' }],
        }
      : ((await answer(operation, input)) ??
        (operation === 'capabilities.list'
          ? { body: { capabilities: operations.map((id) => ({ id, dataClasses: [] })) } }
          : { body: { items: [], next: null, asOfSeq: 1 } }));
    await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  });
}

const agentsPage = '/contabilitate?company=company&view=settings&section=agents';
const automationOf = (page: Page) =>
  page.getByRole('region', { name: 'Contabilizare automată', exact: true });

test('a viewer is offered no agents, and may stop automatic posting but not resume it', async ({
  page,
}) => {
  const viewer = ['automation.status', 'automation.pause', 'work.list'];
  let paused = false;
  await company(page, viewer, (operation) => {
    if (operation === 'automation.pause') paused = true;
    const event = { by: 'person', agentId: null, at: e2eClock };
    if (operation === 'automation.status')
      return { body: { company: { paused, event: paused ? event : null } } };
    if (operation === 'agents.list')
      return { body: { items: [grantOf('grant', 'Cititor')], next: null } };
    return undefined;
  });
  await page.goto('/contabilitate?company=company&view=settings&section=members');
  await expect(page.getByRole('tab', { name: 'Membri', exact: true })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Agenți', exact: true })).toHaveCount(0);
  await page.goto(agentsPage);
  await expect(
    page.getByText('Accesul agenților este administrat de proprietar și de revizori.'),
  ).toBeVisible();
  await expect(page.locator('.acc-agent-form')).toHaveCount(0);
  // Reading the list gives neither control: each asks for its own operation.
  viewer.push('agents.list');
  await page.reload();
  await expect(agent(page, 'Cititor')).toContainText('Activ');
  await expect(page.getByRole('button', { name: /^Revocă/ })).toHaveCount(0);
  await expect(page.locator('.acc-agent-form')).toHaveCount(0);

  await openSection(page, 'De verificat');
  const automation = automationOf(page);
  await automation.getByRole('button', { name: 'Oprește', exact: true }).click();
  await page.getByLabel('Motiv', { exact: true }).fill('O notă pare greșită.');
  await page.getByRole('dialog').getByRole('button', { name: 'Oprește', exact: true }).click();
  await expect(automation).toContainText('Oprită');
  await expect(automation.getByRole('button')).toHaveCount(0);
});

test('who does not manage the company is told that the list holds only their own agents', async ({
  page,
}) => {
  const operations = ['agents.list', 'agents.issue', 'agents.revoke'];
  await company(page, operations, () => undefined);
  await page.goto(agentsPage);
  const own = page.getByText('Vezi numai agenții cărora le-ai emis tu accesul.');
  await expect(own).toBeVisible();
  await expect(page.getByText('Niciun agent activ cu acces emis de tine.')).toBeVisible();
  await expect(page.getByText('Niciun agent activ.', { exact: true })).toHaveCount(0);
  // The owner, who may revoke a member, reads every grant.
  operations.push('company.revoke');
  await page.reload();
  await expect(page.getByText('Niciun agent activ.', { exact: true })).toBeVisible();
  await expect(own).toHaveCount(0);
});

test('a revocation that ends after its dialog was left changes no other dialog', async ({
  page,
}) => {
  const first = held();
  const second = held();
  const revoked = new Set<string>();
  await company(
    page,
    ['agents.list', 'agents.revoke', 'company.revoke'],
    async (operation, input) => {
      if (operation === 'agents.list')
        return {
          body: {
            items: ['Unu', 'Doi', 'Trei'].map((name) =>
              grantOf(name, name, revoked.has(name) ? 'revoked' : 'active'),
            ),
            next: null,
          },
        };
      if (operation !== 'agents.revoke') return undefined;
      const id = String(input.id);
      await (id === 'Unu' ? first : second).promise;
      if (id === 'Doi') return refusal('Motorul nu răspunde.');
      revoked.add(id);
      return { body: { id, revoked: true } };
    },
  );
  await page.goto(agentsPage);
  const dialog = page.getByRole('dialog', { name: 'Revocă accesul agentului', exact: true });
  const ask = (name: string) =>
    page.getByRole('button', { name: `Revocă accesul agentului ${name}`, exact: true }).click();
  const confirm = dialog.getByRole('button', { name: 'Revocă', exact: true });
  const leave = dialog.getByRole('button', { name: 'Renunță', exact: true });
  await ask('Unu');
  await confirm.click();
  await leave.click();
  await ask('Doi');
  // The first one still being answered, the second can be confirmed.
  await expect(confirm).toBeEnabled();
  first.release();
  await expect(agent(page, 'Unu')).toHaveCount(0);
  await expect(dialog).toContainText('Doi pierde accesul');
  // A refusal that comes after its dialog was left is still told, and not in another's dialog.
  await confirm.click();
  await leave.click();
  await ask('Trei');
  second.release();
  const late = 'Accesul agentului Doi nu a fost revocat. Motorul nu răspunde.';
  await expect(page.getByText(late)).toHaveCount(1);
  await expect(dialog).toContainText('Trei pierde accesul');
  await expect(dialog).not.toContainText('Motorul nu răspunde.');
});

test('permissions that cannot be read end the loading and are read again on request', async ({
  page,
}) => {
  let failing = true;
  await company(page, ['agents.list', 'company.revoke'], (operation) =>
    failing && operation === 'capabilities.list' ? refusal('Motorul nu răspunde.') : undefined,
  );
  await page.goto(agentsPage);
  await expect(page.getByText('Permisiunile tale nu au putut fi citite.')).toBeVisible();
  await expect(page.getByText('Se încarcă agenții…')).toHaveCount(0);
  await expect(page.getByRole('alert').filter({ hasText: 'Motorul nu răspunde.' })).toBeVisible();
  failing = false;
  await page.getByRole('button', { name: 'Reîncearcă', exact: true }).click();
  await expect(page.getByText('Niciun agent activ.', { exact: true })).toBeVisible();
  await expect(page.getByText('Motorul nu răspunde.')).toHaveCount(0);
});

test('automation that cannot be read again says so beside the state it last had', async ({
  page,
}) => {
  let failing = false;
  await company(page, ['automation.status', 'automation.pause', 'work.list'], (operation) => {
    if (operation !== 'automation.status') return undefined;
    return failing
      ? refusal('Motorul nu răspunde.')
      : { body: { company: { paused: false, event: null } } };
  });
  await page.goto('/contabilitate?company=company&view=review');
  const automation = automationOf(page);
  await expect(automation).toContainText('Pornită');
  await expect(automation.getByRole('alert')).toHaveCount(0);
  failing = true;
  await page.getByRole('button', { name: 'Reîncarcă lista', exact: true }).click();
  await expect(automation.getByRole('alert')).toHaveText(
    'Starea nu a putut fi recitită. Motorul nu răspunde.',
  );
  await expect(automation).toContainText('Pornită');
  await expect(automation.getByRole('button', { name: 'Oprește', exact: true })).toBeDisabled();
});

test('resuming a policy or a template announces that one, not the whole automation', async ({
  page,
}) => {
  const resumed: unknown[] = [];
  const paused = (scope: string, id: string) =>
    workItem(`automation.paused:${scope}:${id}`, {
      kind: 'automation.paused',
      subject: { kind: scope, id },
      message: `Oprire ${scope}`,
      next: [
        {
          operation: 'automation.resume',
          by: 'human',
          allowed: true,
          complete: false,
          inputHint: { scope, id },
        },
      ],
    });
  const items = [paused('policy', 'policy-1'), paused('template', 'template-1')];
  await company(page, ['work.list', 'work.get', 'automation.resume'], (operation, input) => {
    if (operation === 'work.list')
      return { body: { items: input.by === 'human' ? [] : items, next: null, asOfSeq: 1 } };
    if (operation === 'work.get') {
      const item = items.find(({ id }) => id === input.id);
      return { body: { state: 'open', item, disposition: null } };
    }
    if (operation === 'automation.resume') resumed.push(input);
    return undefined;
  });
  await page.goto('/contabilitate?company=company&view=review');
  for (const [item, action, done] of [
    [items[0]!, 'Reia politica', 'Politica a fost reluată.'],
    [items[1]!, 'Reia șablonul', 'Șablonul a fost reluat.'],
  ] as const) {
    const row = workRow(page, item.id);
    await openWorkRow(row);
    await row.getByLabel('Motivul reluării', { exact: true }).fill('Verificat cu furnizorul.');
    await row.getByRole('button', { name: action, exact: true }).click();
    await expect(page.getByRole('status')).toHaveText(done);
  }
  expect(resumed).toEqual([
    { scope: 'policy', id: 'policy-1', reason: 'Verificat cu furnizorul.' },
    { scope: 'template', id: 'template-1', reason: 'Verificat cu furnizorul.' },
  ]);
});
