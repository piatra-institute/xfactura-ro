import { expect, test } from 'bun:test';
import { findingBlocks } from '../../components/accounting/finding-blocks';

test('an engine message is laid out by its lines', () => {
  expect(
    findingBlocks(
      'Soldul nu se știe. Rândul 38 pornește de la el.\nRegistrele au TVA:\n- documentul nr. 1\n- documentul nr. 2\nDacă da:\n1. Completați.\n2. Pregătiți.\nDacă nu:\nNu confirmați.\n1. Stornați.',
    ),
  ).toEqual([
    { kind: 'lead', sentence: 'Soldul nu se știe.', rest: 'Rândul 38 pornește de la el.' },
    { kind: 'text', text: 'Registrele au TVA:' },
    { kind: 'list', items: ['documentul nr. 1', 'documentul nr. 2'] },
    { kind: 'case', text: 'Dacă da:' },
    { kind: 'steps', start: 1, items: ['Completați.', 'Pregătiți.'] },
    { kind: 'case', text: 'Dacă nu:' },
    { kind: 'text', text: 'Nu confirmați.' },
    { kind: 'steps', start: 1, items: ['Stornați.'] },
  ]);
});

test('an abbreviation or a sum does not end the first sentence', () => {
  const message = 'Nota nr. 5 din 08.01.2026 are 210.00 lei (art. 303 alin. (7)) fără perioadă.';
  expect(findingBlocks(message)).toEqual([{ kind: 'lead', sentence: message, rest: '' }]);
});

test('an abbreviation before a capital letter does not end it either', () => {
  for (const sentence of [
    'Documentul nr. S1 din 08.01.2026 nu are TVA.',
    'Clientul S.C. Exemplu nu are cod (art. III, lit. B).',
  ])
    expect(findingBlocks(`${sentence} Completați.`)).toEqual([
      { kind: 'lead', sentence, rest: 'Completați.' },
    ]);
});

test('identical lines of a list are both kept', () => {
  expect(findingBlocks('Sunt două.\n- la fel\n- la fel')[1]).toEqual({
    kind: 'list',
    items: ['la fel', 'la fel'],
  });
});
