import { describe, expect, mock, test } from 'bun:test';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// The link to a section reads the workspace and the router; here it is the section it opens.
mock.module('../../components/accounting/navigation', () => ({
  SectionLink: ({ section, children }: { section: string; children: ReactNode }) =>
    createElement('a', { href: `#${section}` }, children),
}));
const { ObligationGapNote } = await import('../../components/accounting/obligation-gap');

const note = (gap: string | null, waiting: number | null = null) =>
  renderToStaticMarkup(createElement(ObligationGapNote, { gap, waiting }));

describe('the deadline page’s note on what blocks a return', () => {
  const format =
    'Formatul ANAF al declarației D300 pentru ianuarie 2027 nu a fost încă verificat în xFactura; ultimul format verificat acoperă perioadele până la decembrie 2026 inclusiv.';
  const question = 'Lipsește regimul de TVA al firmei.';

  test('a FORMAT_GAP alone reads without its code and opens no questions: none settles it', () => {
    const html = note(`FORMAT_GAP: ${format}`);
    expect(html).toContain(format);
    expect(html).not.toContain('FORMAT_GAP');
    expect(html).not.toContain('Deschide Întrebări');
  });

  test('a gap a question settles opens Întrebări, with or without a FORMAT_GAP', () => {
    for (const gap of [question, `${question} FORMAT_GAP: ${format}`]) {
      const html = note(gap, 2);
      expect(html).toContain(question);
      expect(html).toContain('<a href="#questions">Deschide Întrebări</a>');
      expect(html).toContain('Regulile pentru 2 așteaptă verificarea expertului contabil.');
    }
    expect(note(`${question} FORMAT_GAP: ${format}`)).toContain(format);
  });

  test('a row without a gap has no note', () => {
    expect(note(null)).toBe('');
  });
});
