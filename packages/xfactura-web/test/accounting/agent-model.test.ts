import { describe, expect, test } from 'bun:test';
import {
  mcpAddress,
  mcpConfiguration,
  operationGroups,
  presetHints,
  privacyNote,
  reasonProblem,
} from '../../components/accounting/agent-model';

const note = (personal: boolean, payroll: boolean, health: boolean, files = false, texts = false) =>
  privacyNote({ level: 'other', sees: { personal, payroll, health }, files, texts });

describe('what an agent’s access says', () => {
  test('names what stays hidden and every way it may still be learned', () => {
    const all =
      'În ecranele și rapoartele xFactura, CNP-urile, salariile fiecărui angajat și datele medicale îi sunt ascunse.';
    const health = 'În ecranele și rapoartele xFactura, datele medicale îi sunt ascunse.';
    const files = 'din fișierele încărcate (de exemplu extrase bancare sau documente neprelucrate)';
    const texts = 'din explicațiile plăților și din alte texte libere';
    const single = 'dacă firma are un singur angajat, din totalurile de salarii';
    expect(note(false, false, false)).toBe(all);
    expect(note(false, false, false, true, true)).toBe(
      `${all} Le poate afla totuși ${files}; ${texts}; ${single}.`,
    );
    expect(note(false, false, false, true, false)).toBe(`${all} Le poate afla totuși ${files}.`);
    expect(note(true, true, false, true, true)).toBe(
      `Are acces la CNP-uri și salarii. ${health} Le poate afla totuși ${files}; ${texts}.`,
    );
    expect(note(true, true, false, false, true)).toEndWith(`Le poate afla totuși ${texts}.`);
    expect(note(true, true, true, true, true)).toBe(
      'Are acces la CNP-uri, salarii și date medicale. Poate citi și documentele încă neprelucrate, orice ar conține.',
    );
  });

  test('the presets that propose say what the agent does without waiting for anyone', () => {
    for (const hint of [presetHints.propose, presetHints.act])
      for (const deed of [
        'singur parteneri, articole, mijloace fixe, documente și extrase bancare',
        'Interoghează ANAF (inclusiv SPV) și VIES',
        'poate opri contabilizarea automată, fără aprobare',
      ])
        expect(hint).toContain(deed);
    expect(presetHints.act).toContain('Tot singur poate închide comenzi de producție');
    expect(presetHints.read).not.toContain('singur');
  });

  test('groups the operations it holds by the work they serve and keeps an unknown one', () => {
    const operation = (id: string, toolset: string, description: string) => ({
      id,
      toolset,
      description,
      effect: 'read',
      dataClasses: [],
      reversible: true,
      agent: true,
    });
    expect(
      operationGroups(
        ['work.list', 'documents.list', 'gone.operation'],
        [
          operation('work.list', 'review', 'Lista de lucru.'),
          operation('documents.list', 'inbox', 'Documentele.'),
          operation('years.list', 'reference', 'Exercițiile.'),
        ],
      ).map((group) => [group.label, group.operations.map((item) => item.description)]),
    ).toEqual([
      ['Documente', ['Documentele.']],
      ['Propuneri și verificare', ['Lista de lucru.']],
      ['Alte operațiuni', ['gone.operation']],
    ]);
  });
});

test('the MCP configuration names the company’s own server, its address and the credential', () => {
  const address = mcpAddress('https://books.example.test', 'company-1');
  expect(address).toBe('https://books.example.test/api/accounting/v1/companies/company-1/mcp');
  expect(JSON.parse(mcpConfiguration(address, '12345678', 'xfa_synthetic'))).toEqual({
    mcpServers: {
      'xfactura-12345678': {
        type: 'http',
        url: address,
        headers: { Authorization: 'Bearer xfa_synthetic' },
      },
    },
  });
});

test('a pause needs a reason the engine keeps: spaces do not count', () => {
  expect(reasonProblem('  scurt    ')).toBe('Scrie motivul în cel puțin 10 caractere.');
  expect(reasonProblem('Verific un furnizor.')).toBe('');
});
