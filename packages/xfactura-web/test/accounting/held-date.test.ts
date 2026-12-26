import { describe, expect, mock, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ProposalRead } from '../../components/accounting/effect-view';

// The card reads the workspace; here it is a reviewer's, with nothing loaded.
let allowed = (_operation: string) => true;
mock.module('../../components/accounting/workspace', () => ({
  useWorkspace: () => ({
    can: (operation: string) => allowed(operation),
    invoke: async () => ({}),
    act: async () => true,
    refresh: () => {},
    version: 1,
  }),
  useLoad: () => ({ data: null, error: '' }),
  useList: () => ({ items: [], error: '' }),
}));
const { ProposalCard, heldDateRevision } = await import('../../components/accounting/review');

const proposal = (code: string, extra: Partial<ProposalRead> = {}) =>
  ({
    id: 'p1',
    version: 2,
    treatment: 'invoices.recognize',
    subject: 'document:d1',
    status: 'proposed',
    effect: null,
    effectHash: 'hash',
    rulesHash: 'hash',
    rules: { mode: 'preview', used: [] },
    readSet: [],
    issues: [
      {
        code,
        severity: 'ack',
        message: 'Indicați data primirii.',
        details: { recordedOn: '2026-11-03' },
      },
    ],
    input: { documentId: 'd1', account: '628' },
    ...extra,
  }) as unknown as ProposalRead;
const card = (value: ProposalRead) =>
  renderToStaticMarkup(createElement(ProposalCard, { proposal: value }));

describe('the day an invoice was received', () => {
  test('is stated on the warning that assumes it, beside its confirmation', () => {
    const html = card(proposal('HELD_DATE_ASSUMED'));
    expect(html).toContain('type="checkbox"');
    expect(html).toContain('name="heldOn"');
    expect(html).toContain('Data primirii facturii');
    expect(html).toContain('Folosește această dată');
  });

  test('is not asked by another warning, once approved, or where the input cannot be sent back', () => {
    expect(card(proposal('LATE_DEDUCTION'))).not.toContain('name="heldOn"');
    expect(card(proposal('HELD_DATE_ASSUMED', { status: 'approved' }))).not.toContain('heldOn');
    expect(card(proposal('HELD_DATE_ASSUMED', { input: null }))).not.toContain('name="heldOn"');
    allowed = (operation) => operation !== 'proposals.revise';
    expect(card(proposal('HELD_DATE_ASSUMED'))).not.toContain('name="heldOn"');
    allowed = () => true;
  });

  test('revises the version shown, keeping the rest of its input', () => {
    expect(heldDateRevision(proposal('HELD_DATE_ASSUMED'), '2026-11-02')).toEqual({
      proposalId: 'p1',
      version: 2,
      input: { documentId: 'd1', account: '628', heldOn: '2026-11-02' },
    });
    expect(heldDateRevision(proposal('HELD_DATE_ASSUMED', { input: null }), '2026-11-02')).toBe(
      null,
    );
  });
});
