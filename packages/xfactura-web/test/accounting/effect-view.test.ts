/// <reference types="bun" />
import { describe, expect, test } from 'bun:test';
import {
  presentEffect,
  unrendered,
  type EffectView,
} from '../../components/accounting/effect-view';

const loan = '9b2f6c1e-1d2a-8c3b-9d4e-5f6a7b8c9d0e';
type Named = EffectView['positions'][string];
type Booked = Extract<Named, { balance: string }>;
type Created = Extract<Named, { created: true }>;

/** The entry that opened the position the payment settles. */
const origin = (): NonNullable<Booked['origin']> => ({
  entryId: 'entry-3',
  journal: 'CUMPARARI',
  number: 3,
  date: '2026-11-02',
  reference: 'FC-1',
});

/** The position the payment settles, as `proposals.get` names it. */
const settled = (): Booked => ({
  id: 'item-1',
  kind: 'payable',
  controlAccount: '401',
  currency: 'EUR',
  normalSide: 'C',
  dueDate: '2026-11-30',
  balance: '-1000.00',
  balanceCurrency: '-200.00',
  party: { id: 'party-1', name: 'Furnizor Sintetic SRL', taxId: 'RO10000008' },
  document: { id: 'document-2', kind: 'invoice.received', number: 'FC-1', date: '2026-11-01' },
  origin: origin(),
});

/** The loan the effect opens, as `proposals.get` names it before posting. */
const opened = (): Created => ({
  id: loan,
  kind: 'loan.payable',
  controlAccount: '1682',
  currency: 'RON',
  normalSide: 'C',
  dueDate: '2027-11-17',
  party: { id: 'party-2', name: 'Banca Sintetică SA', taxId: 'RO20000006' },
  document: { id: 'document-1', kind: 'contract', number: 'CTR-7', date: '2026-11-17' },
  origin: null,
  created: true,
  ref: 'imprumut-7',
});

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
  positions: { 'item-1': settled(), [loan]: opened() },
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
      label: 'Poziție nouă imprumut-7 · CTR-7 · 17.11.2026 · scadentă 17.11.2027',
      partner: 'Banca Sintetică SA',
      currency: 'RON',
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
    // What the proposal says of a position and the card shows nowhere: not its key, nor what
    // its line or `openItems` already state, nor its balances as read.
    expect(at(kept, 'positions')).toEqual({
      'item-1': {
        kind: 'payable',
        normalSide: 'C',
        party: { id: 'party-1', taxId: 'RO10000008' },
        document: { id: 'document-2', kind: 'invoice.received' },
        origin: { entryId: 'entry-3', journal: 'CUMPARARI' },
      },
      [loan]: { party: { taxId: 'RO20000006' }, document: { kind: 'contract' } },
    });
    expect(at(kept, 'lines.0.amount')).toBeUndefined();
    expect(at(kept, 'lines.1.includes')).toBeUndefined();
    expect(at(kept, 'taxEntries.0.base')).toBeUndefined();
    expect(at(kept, 'schedules.0.rows')).toBeUndefined();
  });

  test('a field of a position that differs from what its line or `openItems` states is kept', () => {
    const view = effect();
    view.positions['item-1'] = { ...settled(), controlAccount: '4011', currency: 'RON' };
    view.positions[loan] = {
      ...opened(),
      controlAccount: '1681',
      party: { ...opened().party, id: 'party-3' },
    };
    view.positions['item-1'].document!.number = 'FC-1/A';
    const kept = unrendered(view, presentEffect(view).shown);
    expect(at(kept, 'positions.item-1')).toMatchObject({
      controlAccount: '4011',
      currency: 'RON',
      origin: { reference: 'FC-1' },
    });
    expect(at(kept, `positions.${loan}`)).toMatchObject({
      controlAccount: '1681',
      party: { id: 'party-3' },
    });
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
      positions: {},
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

/** The effect with the position the payment settles stated otherwise. */
const settling = (changes: Partial<Booked>) => {
  const view = effect();
  view.positions['item-1'] = { ...settled(), ...changes };
  return view;
};

describe('the positions of an effect, as the proposal names them', () => {
  test('a position the effect settles reads as its document, the entry that opened it and its due date, beside its partner', () => {
    const presented = presentEffect(effect());
    expect(presented.lines[0]).toMatchObject({
      partyId: 'party-1',
      partner: 'Furnizor Sintetic SRL',
      openItem: 'item-1',
      position:
        'FC-1 · 01.11.2026 · deschisă prin înregistrarea 3 din 02.11.2026 · scadentă 30.11.2026',
    });
    expect(presented.unavailable).toBe(false);
    // Without a document: the reference of the entry that opened it, else that entry alone.
    const reference = settling({ document: null, origin: { ...origin(), reference: 'avans-9' } });
    expect(presentEffect(reference).lines[0]!.position).toBe(
      'avans-9 · deschisă prin înregistrarea 3 din 02.11.2026 · scadentă 30.11.2026',
    );
    const entry = settling({ document: null, origin: { ...origin(), reference: null } });
    expect(presentEffect(entry).lines[0]!.position).toBe(
      'Deschisă prin înregistrarea 3 din 02.11.2026 · scadentă 30.11.2026',
    );
    // An opening entry no longer standing leaves the position without either.
    const bare = settling({ document: null, origin: null, dueDate: null });
    expect(presentEffect(bare).lines[0]!.position).toBe('Fără număr');
    const kept = unrendered(bare, presentEffect(bare).shown);
    expect(at(kept, 'positions.item-1.document')).toBeUndefined();
    expect(at(kept, 'positions.item-1.origin')).toBeUndefined();
  });

  test('a line whose partner is not its position’s names both', () => {
    const view = effect();
    view.lines[0]!.partyId = 'party-9';
    expect(presentEffect(view).lines[0]).toMatchObject({
      partyId: 'party-9',
      partner: null,
      position:
        'FC-1 · 01.11.2026 · deschisă prin înregistrarea 3 din 02.11.2026 · scadentă 30.11.2026 · Furnizor Sintetic SRL',
    });
    // A line that names no partner takes its position’s.
    delete view.lines[0]!.partyId;
    expect(presentEffect(view).lines[0]).toMatchObject({
      partyId: null,
      partner: 'Furnizor Sintetic SRL',
    });
  });

  test('a line takes its partner’s name from any position of that partner, and only one no position names is left to read', () => {
    const view = effect();
    // An exchange difference for the supplier whose invoice the first line settles, a fee of the
    // bank whose loan the effect opens, and a partner no position names.
    view.lines.push(
      { account: '665', side: 'D', amount: '5.00', partyId: 'party-1' },
      { account: '627', side: 'D', amount: '2.00', partyId: 'party-2' },
      { account: '4111', side: 'C', amount: '7.00', partyId: 'party-9' },
    );
    view.lines[0]!.partyId = 'party-2';
    const lines = presentEffect(view).lines;
    expect(lines.slice(2).map((line) => [line.partyId, line.partner])).toEqual([
      ['party-1', 'Furnizor Sintetic SRL'],
      ['party-2', 'Banca Sintetică SA'],
      ['party-9', null],
    ]);
    // A line whose partner is not its position’s takes its own partner’s name, and keeps the
    // position’s beside the position.
    expect(lines[0]).toMatchObject({ partner: 'Banca Sintetică SA' });
    expect(lines[0]!.position).toMatch(/ · Furnizor Sintetic SRL$/);
  });

  test('a position the effect opens reads as the reference the proposal gives it, with its document and partner', () => {
    const presented = presentEffect(effect());
    expect(presented.created[0]).toMatchObject({
      id: loan,
      label: 'Poziție nouă imprumut-7 · CTR-7 · 17.11.2026 · scadentă 17.11.2027',
      partner: 'Banca Sintetică SA',
    });
    // A reference the proposal cannot recover is not guessed from anything else.
    const view = effect();
    view.positions[loan] = { ...opened(), ref: null };
    expect(presentEffect(view).created[0]!.label).toBe(
      'Poziție nouă · CTR-7 · 17.11.2026 · scadentă 17.11.2027',
    );
  });

  test('two positions one entry opened without a document read as the reference typed for each', () => {
    // An opening balance: two invoices of one client typed as `fc-12` and `fc-17-<CNP>`.
    const opening = { ...origin(), journal: 'DESCHIDERE', reference: 'SOLD-INITIAL' };
    const payment = (ref: string) =>
      settling({ document: null, dueDate: null, origin: opening, ref });
    const first = payment('fc-12');
    const second = payment('fc-17-*************');
    expect(presentEffect(first).lines[0]!.position).toBe(
      'fc-12 · deschisă prin înregistrarea 3 din 02.11.2026',
    );
    // A reference masked by the proposal stays masked.
    expect(presentEffect(second).lines[0]!.position).toBe(
      'fc-17-************* · deschisă prin înregistrarea 3 din 02.11.2026',
    );
    // The entry’s own reference, the same for both, stays under „Detalii tehnice”.
    const kept = unrendered(first, presentEffect(first).shown);
    expect(at(kept, 'positions.item-1.origin.reference')).toBe('SOLD-INITIAL');
    expect(at(kept, 'positions.item-1.ref')).toBeUndefined();
    // With a document, the reference follows it.
    expect(presentEffect(settling({ ref: 'fc-1' })).lines[0]!.position).toBe(
      'FC-1 · 01.11.2026 · fc-1 · deschisă prin înregistrarea 3 din 02.11.2026 · scadentă 30.11.2026',
    );
  });

  test('a masked reference stays masked', () => {
    const view = effect();
    view.positions[loan] = { ...opened(), ref: 'avans *************' };
    view.positions['item-1'] = {
      ...settled(),
      document: null,
      origin: { ...origin(), reference: 'Salariu *************' },
    };
    const presented = presentEffect(view);
    expect(presented.created[0]!.label).toBe(
      'Poziție nouă avans ************* · CTR-7 · 17.11.2026 · scadentă 17.11.2027',
    );
    expect(presented.lines[0]!.position).toBe(
      'Salariu ************* · deschisă prin înregistrarea 3 din 02.11.2026 · scadentă 30.11.2026',
    );
  });

  test('a position the proposal marks unavailable reads as such, and holds the decision', () => {
    const view = effect();
    view.positions['item-1'] = { id: 'item-1', unavailable: true };
    // A loan's schedule whose position the caller may not read: no partner, no currency.
    view.openItems = [];
    view.positions[loan] = { id: loan, unavailable: true };
    const presented = presentEffect(view);
    expect(presented.unavailable).toBe(true);
    expect(presented.lines[0]).toMatchObject({
      partyId: 'party-1',
      partner: null,
      position: 'Poziție indisponibilă',
    });
    expect(presented.schedules[0]).toMatchObject({
      label: 'Poziție indisponibilă',
      partner: null,
      currency: null,
    });
    const kept = unrendered(view, presented.shown);
    expect(at(kept, 'positions.item-1')).toEqual({ id: 'item-1' });
    // A position the read does not name at all (a blocked effect's unresolved reference) too.
    delete view.positions['item-1'];
    expect(presentEffect(view).lines[0]!.position).toBe('Poziție indisponibilă');
    expect(presentEffect({ ...view, positions: {} }).unavailable).toBe(true);
    expect(
      presentEffect({ ...effect(), lines: [], schedules: [], openItems: [] }).unavailable,
    ).toBe(false);
  });

  test('two effects that differ only in the position they settle differ on the card', () => {
    const first = effect();
    // Another invoice of the same partner, due the same day.
    const other = effect();
    other.lines[0]!.openItem = 'item-2';
    other.positions['item-2'] = {
      ...settled(),
      id: 'item-2',
      document: { id: 'document-4', kind: 'invoice.received', number: 'FC-2', date: '2026-11-01' },
    };
    // The same invoice, opened by another entry (booked again after a reversal).
    const again = effect();
    again.lines[0]!.openItem = 'item-3';
    again.positions['item-3'] = {
      ...settled(),
      id: 'item-3',
      origin: { ...origin(), entryId: 'entry-9', number: 9 },
    };
    const shown = [first, other, again].map((view) => presentEffect(view).lines[0]!.position);
    expect(new Set(shown).size).toBe(3);
  });
});
