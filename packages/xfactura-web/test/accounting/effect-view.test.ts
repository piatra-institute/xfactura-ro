/// <reference types="bun" />
import { describe, expect, test } from 'bun:test';
import {
  presentEffect,
  unrendered,
  type EffectView,
} from '../../components/accounting/effect-view';

/** An effect with every field the effect view has, as `proposals.get` states it. */
const effect = (): EffectView => ({
  date: '2026-11-17',
  journalClass: 'general',
  journalCode: 'BANCA',
  description: 'Plată sintetică',
  lines: [
    {
      account: '401',
      side: 'D',
      amount: '1000.00',
      currency: { code: 'EUR', amount: '200.00', rate: '5.0000', rateId: 'rate-1' },
      partyId: 'party-1',
      openItem: 'item-1',
      analytics: { costCenter: 'CC-1' },
      memo: 'Plata FC-1',
    },
    {
      account: '4423',
      side: 'C',
      amount: '50.00',
      taxSettlement: { tax: 'VAT', period: '2026-10' },
      includes: ['4382'],
    },
  ],
  openItems: [
    {
      id: '9b2f6c1e-1d2a-8c3b-9d4e-5f6a7b8c9d0e',
      kind: 'loan.payable',
      controlAccount: '1682',
      partyId: 'party-2',
      currency: 'RON',
      normalSide: 'C',
      mayReverse: false,
      dueDate: '2027-11-17',
      documentId: 'document-1',
    },
  ],
  taxEntries: [
    {
      key: 'vat-1',
      tax: 'VAT',
      code: 'S21',
      direction: 'input',
      base: '1000.00',
      amount: '210.00',
      deductible: '210.00',
      booked: '210.00',
      taxPoint: '2026-11-15',
      exigibility: null,
      taxPeriod: null,
      line: 0,
      attributes: { regime: 'normal' },
    },
  ],
  schedules: [
    {
      id: 'schedule-1',
      openItem: '9b2f6c1e-1d2a-8c3b-9d4e-5f6a7b8c9d0e',
      version: 2,
      method: 'annuity',
      rows: [
        { key: '2026-12', due: '2026-12-31', amount: '150.00', counterAccount: '666' },
        { key: 'final', due: '2027-01-31', amount: '150.00', counterAccount: '1682' },
      ],
    },
  ],
  stockLayers: [
    {
      id: 'layer-1',
      item: 'item-a',
      warehouse: 'warehouse-a',
      account: '371',
      method: 'fifo',
      date: '2026-11-17',
      mayGoNegative: false,
    },
  ],
  stockMoves: [
    {
      item: 'item-a',
      warehouse: 'warehouse-a',
      account: '371',
      layer: 'layer-1',
      quantity: '12.500',
      amount: '125.00',
      line: 1,
    },
  ],
  explanation: { summary: 'Sold susținut.', details: { source: 'statement' } },
});

/** Every leaf of a value, by its path. */
function leaves(value: unknown, path = ''): string[] {
  if (value === null || typeof value !== 'object') return [path];
  return Object.entries(value).flatMap(([key, item]) =>
    leaves(item, path ? `${path}.${key}` : key),
  );
}

/** The value at a path of a tree `unrendered` returns, if it is there. */
function at(tree: unknown, path: string) {
  return path
    .split('.')
    .reduce<unknown>(
      (node, key) =>
        node && typeof node === 'object' ? (node as Record<string, unknown>)[key] : undefined,
      tree,
    );
}

describe('an effect presented', () => {
  test('every field is either shown by a named section or kept for „Detalii tehnice”', () => {
    const view = effect();
    const { shown } = presentEffect(view);
    const kept = unrendered(view, shown);
    const covered = (path: string) =>
      path.split('.').some((_, index, parts) => shown.has(parts.slice(0, index + 1).join('.')));
    for (const path of leaves(view)) {
      if (covered(path)) expect(at(kept, path)).toBeUndefined();
      else expect(at(kept, path)).toBe(at(view, path) as never);
    }
  });

  test('the named sections show the amounts, the tax entry and the schedule as people read them', () => {
    const presented = presentEffect(effect());
    expect(presented.lines[0]).toMatchObject({
      account: '401',
      debit: '1.000,00 RON',
      credit: null,
      currency: '200,00 EUR · curs 5.0000',
      memo: 'Plata FC-1',
      partyId: 'party-1',
      openItem: 'item-1',
    });
    expect(presented.lines[1]).toMatchObject({
      credit: '50,00 RON',
      settlement: 'Decontare TVA · octombrie 2026',
      includes: 'Cuprinde și 4382',
    });
    expect(presented.taxes).toEqual([
      {
        title: 'TVA deductibilă S21',
        facts: [
          { label: 'Bază', value: '1.000,00 RON' },
          { label: 'TVA', value: '210,00 RON' },
          { label: 'Deductibilă', value: '210,00 RON' },
          { label: 'În cont', value: '210,00 RON' },
          { label: 'Fapt generator', value: '15.11.2026' },
          { label: 'Exigibilitate', value: 'la încasare' },
          { label: 'Linia', value: '1' },
        ],
      },
    ]);
    expect(presented.schedules[0]).toEqual({
      openItem: '9b2f6c1e-1d2a-8c3b-9d4e-5f6a7b8c9d0e',
      facts: [
        { label: 'Metodă', value: 'annuity' },
        { label: 'Versiune', value: '2' },
      ],
      rows: [
        { key: 'decembrie 2026', due: '31.12.2026', amount: '150.00', counterAccount: '666' },
        { key: 'final', due: '31.01.2027', amount: '150.00', counterAccount: '1682' },
      ],
    });
    expect(presented.created[0]!.facts).toEqual([
      { label: 'Tip', value: 'Împrumut' },
      { label: 'Cont', value: '1682' },
      { label: 'Monedă', value: 'RON' },
      { label: 'Scadență', value: '17.11.2027' },
    ]);
    expect(presented.moves[0]).toContainEqual({ label: 'Cantitate', value: '12,500' });
  });

  test('identifiers and codes no section names are kept, and nothing a section shows', () => {
    const view = effect();
    const kept = unrendered(view, presentEffect(view).shown);
    expect(kept).toMatchObject({
      journalClass: 'general',
      journalCode: 'BANCA',
      lines: {
        '0': {
          currency: { rateId: 'rate-1' },
          partyId: 'party-1',
          openItem: 'item-1',
          analytics: { costCenter: 'CC-1' },
        },
      },
      openItems: { '0': { id: '9b2f6c1e-1d2a-8c3b-9d4e-5f6a7b8c9d0e', mayReverse: false } },
      taxEntries: { '0': { key: 'vat-1', attributes: { regime: 'normal' }, taxPeriod: null } },
      schedules: { '0': { id: 'schedule-1' } },
      explanation: { summary: 'Sold susținut.', details: { source: 'statement' } },
    });
    expect(at(kept, 'lines.0.amount')).toBeUndefined();
    expect(at(kept, 'lines.1.includes')).toBeUndefined();
    expect(at(kept, 'taxEntries.0.base')).toBeUndefined();
    expect(at(kept, 'schedules.0.rows')).toBeUndefined();
  });

  test('two effects that differ only in a field no section shows differ under „Detalii tehnice”', () => {
    const first = effect();
    const second = effect();
    second.taxEntries[0]!.attributes = { regime: 'special' };
    second.openItems[0]!.mayReverse = true;
    const keptFirst = unrendered(first, presentEffect(first).shown);
    const keptSecond = unrendered(second, presentEffect(second).shown);
    expect(presentEffect(first).taxes).toEqual(presentEffect(second).taxes);
    expect(at(keptFirst, 'taxEntries.0.attributes.regime')).toBe('normal');
    expect(at(keptSecond, 'taxEntries.0.attributes.regime')).toBe('special');
    expect(at(keptSecond, 'openItems.0.mayReverse')).toBe(true);
    expect(keptFirst).not.toEqual(keptSecond);
  });

  test('a schedule row whose key changes and nothing else is shown changed', () => {
    const first = effect();
    const second = effect();
    second.schedules[0]!.rows[0]!.key = '2026-11';
    expect(presentEffect(first).schedules[0]!.rows[0]!.key).toBe('decembrie 2026');
    expect(presentEffect(second).schedules[0]!.rows[0]!.key).toBe('noiembrie 2026');
  });

  test('an effect without schedules, positions or stock keeps nothing for them', () => {
    const view: EffectView = {
      ...effect(),
      openItems: [],
      schedules: [],
      taxEntries: [],
      stockLayers: undefined,
      stockMoves: undefined,
    };
    const kept = unrendered(view, presentEffect(view).shown) as Record<string, unknown>;
    expect(Object.keys(kept).sort()).toEqual([
      'explanation',
      'journalClass',
      'journalCode',
      'lines',
    ]);
    expect(unrendered({ a: 1 }, new Set(['a']))).toBeUndefined();
  });
});
