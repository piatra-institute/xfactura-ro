import { describe, expect, test } from 'bun:test';
import { questionKinds, type VehicleUseAnswer } from '../src/questions/kinds';
import {
  defaultCatalogue,
  carsPerPerson,
  journalRows,
  pitDoubts,
  type DoubtEntry,
  type DoubtItem,
  type LedgerLine,
  type LineMark,
  type PitCarAnswer,
} from '../src/ro/pit';
import {
  commonVehicleCost,
  namesAnotherVehicle,
  suggestsVehicleCost,
  vehicleUseOn,
} from '../src/ro/vehicles';
import type { LocalDate } from '../src/time';

const day = (value: string) => value as LocalDate;
const line = (
  account: string,
  side: 'D' | 'C',
  lei: number,
  more: { openItem?: string; mark?: LineMark } = {},
): Omit<LedgerLine, 'lineNo'> => ({
  account,
  side,
  bani: BigInt(Math.round(lei * 100)),
  openItem: more.openItem ?? null,
  memo: null,
  currency: null,
  ...(more.mark ? { mark: more.mark } : {}),
});
let seq = 0;
const entry = (
  journalCode: string,
  lines: Omit<LedgerLine, 'lineNo'>[],
  more: Partial<DoubtEntry> = {},
): DoubtEntry => ({
  id: `e${++seq}`,
  seq,
  date: day('2026-05-10'),
  journalCode,
  description: 'Notă',
  lines: lines.map((item, index) => ({ ...item, lineNo: index + 1 })),
  texts: [],
  toTreasury: false,
  largestUnit: null,
  ...more,
});
const item = (id: string, controlAccount: string, more: Partial<DoubtItem> = {}): DoubtItem => ({
  id,
  controlAccount,
  documentId: null,
  computed: false,
  ...more,
});
/** The issues, with no purchase reaching the value of a fixed asset unless one is given. */
const asked = (
  entries: DoubtEntry[],
  items: DoubtItem[] = [],
  threshold: bigint | null = 10n ** 12n,
) =>
  pitDoubts(
    entries,
    new Map(items.map((row) => [row.id, row])),
    defaultCatalogue,
    () => threshold,
  ).map((doubt) => doubt.issue);
const doubts = (...given: Parameters<typeof asked>) => asked(...given).map((issue) => issue.code);
const payment = (account: string, more: Partial<DoubtEntry> = {}) =>
  entry('BANCA', [line(account, 'D', 1000), line('5121', 'C', 1000)], more);

describe('the holder’s own contributions and tax (art. 68 alin. (7) lit. c), art. 118 alin. (2))', () => {
  test('a payment on a contribution account, to the Treasury, or that says so is asked about', () => {
    for (const account of ['6451', '646', '6458', '4315', '444', '446', '447'])
      expect(doubts([payment(account)])).toEqual(['PIT_OWNER_PAYMENT']);
    // Nothing else explains a payment on 635: `ANAF impozit`, `GHISEUL.RO`.
    expect(doubts([payment('635')])).toEqual(['PIT_OWNER_PAYMENT']);
    expect(doubts([payment('635', { business: ['635'] })])).toEqual([]);
    const car: LineMark = { vehicle: { plate: 'CJ12ABC', use: 'limited' } };
    expect(
      doubts([entry('BANCA', [line('635', 'D', 90, { mark: car }), line('5121', 'C', 90)])]),
    ).toEqual([]);
    // Paid by the holder for the business, it is asked about too.
    expect(doubts([entry('GENERAL', [line('635', 'D', 90), line('4551', 'C', 90)])])).toEqual([
      'PIT_OWNER_PAYMENT',
    ]);
    expect(doubts([payment('635', { toTreasury: true })])).toEqual(['PIT_OWNER_PAYMENT']);
    expect(doubts([payment('628', { texts: ['Plata CASS 2026'] })])).toEqual(['PIT_OWNER_PAYMENT']);
    expect(doubts([payment('628', { texts: ['Impozit pe venit D212'] })])).toEqual([
      'PIT_OWNER_PAYMENT',
    ]);
    // The bank's fee in the same movement is no part of the question, nor is another account.
    const both = (business: string[]) =>
      entry('BANCA', [line('635', 'D', 700), line('627', 'D', 5), line('5121', 'C', 705)], {
        toTreasury: true,
        business,
      });
    expect(asked([both([])])[0]!.details).toMatchObject({
      question: { params: { account: '635', amount: '700.00' } },
    });
    expect(doubts([both(['627'])])).toEqual(['PIT_OWNER_PAYMENT']);
    // Words that only contain "cas" are none.
    expect(doubts([payment('604', { texts: ['Articole de casă'] })])).toEqual([]);
  });

  test('what payroll computed is the business’s; an opening balance or a manual one is asked', () => {
    const pay = () =>
      entry('BANCA', [line('4315', 'D', 1250, { openItem: 'i1' }), line('5121', 'C', 1250)], {
        toTreasury: true,
      });
    expect(doubts([pay()], [item('i1', '4315', { computed: true })])).toEqual([]);
    expect(doubts([pay()], [item('i1', '4315')])).toEqual(['PIT_OWNER_PAYMENT']);
    expect(doubts([{ ...pay(), business: ['4315'] }], [item('i1', '4315')])).toEqual([]);
  });

  test('a stated nature moves the payment out of the expenses, and never the VAT paid with it', () => {
    const mark: LineMark = { nature: 'excluded.owner_taxes' };
    const [row] = journalRows({
      entries: [
        entry('BANCA', [
          line('635', 'D', 700, { mark }),
          line('4423', 'D', 300, { mark }),
          line('5121', 'C', 1000),
        ]),
      ],
      items: new Map(),
      itemEntries: new Map(),
      catalogue: defaultCatalogue,
    });
    expect(row!.parts).toEqual([
      { nature: 'excluded.owner_taxes', account: '635', flow: -70000n },
      { nature: 'vat', account: '4423', flow: -30000n },
    ]);
  });
});

describe('a vehicle’s costs (art. 68 alin. (7) lit. k))', () => {
  const vehicle = (use: 'limited' | 'full' | null, plate = 'CJ12ABC'): LineMark => ({
    vehicle: { plate, use },
  });

  test('the use nobody stated is asked once a vehicle; a cost that names none is asked too', () => {
    expect(
      doubts([
        entry('CUMPARARI', [line('6022', 'D', 100, { mark: vehicle(null) })]),
        entry('CUMPARARI', [line('611', 'D', 100, { mark: vehicle(null) })]),
        entry('CUMPARARI', [line('6022', 'D', 100, { mark: vehicle('limited') })]),
      ]),
    ).toEqual(['PIT_VEHICLE_USE']);
    expect(doubts([entry('CUMPARARI', [line('6022', 'D', 100)])])).toEqual(['PIT_VEHICLE_UNNAMED']);
    expect(
      doubts([entry('CUMPARARI', [line('613', 'D', 900)], { texts: ['Poliță RCA CJ 12 ABC'] })]),
    ).toEqual(['PIT_VEHICLE_UNNAMED']);
    expect(doubts([entry('CUMPARARI', [line('6022', 'D', 100)], { notVehicle: true })])).toEqual(
      [],
    );
    // An analytic of limited costs is already at half.
    expect(doubts([entry('CUMPARARI', [line('6022.VEH50', 'D', 100)])])).toEqual([]);
    // All of a vehicle's costs are one question, whatever their accounts and number.
    const costs = () => [
      ...[100, 200, 300].map((lei) =>
        entry('BANCA', [line('6022', 'D', lei), line('5121', 'C', lei)]),
      ),
      entry('BANCA', [line('613', 'D', 900), line('5121', 'C', 900)], { texts: ['RCA'] }),
      entry('BANCA', [line('628', 'D', 200), line('5121', 'C', 200)], { texts: ['ITP'] }),
      entry('BANCA', [line('611', 'D', 700), line('5121', 'C', 700)], { texts: ['Service auto'] }),
    ];
    const together = asked(costs());
    expect(together).toHaveLength(1);
    expect(together[0]!.details).toMatchObject({
      question: {
        subject: { kind: 'company', id: 'company' },
        params: {
          account: '6022, 611, 613, 628',
          amount: '2400.00',
          covers: 'costs',
          // The entries it is about, so a person sees what they answer for.
          entries: [
            { account: '6022', amount: '100.00' },
            { account: '6022', amount: '200.00' },
            { account: '6022', amount: '300.00' },
            { account: '613', amount: '900.00' },
            { account: '628', amount: '200.00' },
            { account: '611', amount: '700.00' },
          ],
        },
      },
    });
    // What the common answer leaves out is asked about by itself.
    expect(
      asked([entry('BANCA', [line('613', 'D', 900)], { texts: ['RCA'], apart: true })])[0]!.details,
    ).toMatchObject({ question: { subject: { kind: 'entry' } } });
    expect(
      doubts([entry('BANCA', [line('6022', 'D', 9, { mark: { notVehicle: true } })])]),
    ).toEqual([]);
    for (const [account, text] of [
      ['604', 'OMV 4312 CLUJ'],
      ['628', 'ROMPETROL 12'],
      ['604', 'MOL ROMANIA 21'],
      ['625', 'Parcare aeroport'],
    ] as const)
      expect(suggestsVehicleCost(account, [text])).toBe(true);
    expect(suggestsVehicleCost('604', ['Molid pentru rafturi'])).toBe(false);
    expect(suggestsVehicleCost('613', ['Asigurare de răspundere civilă'])).toBe(false);
    expect(suggestsVehicleCost('635', ['Taxa de pod Giurgeni'])).toBe(true);
  });

  test('a tax or a toll of a vehicle paid to the Treasury is one question, not two', () => {
    const tax = (more: Partial<DoubtEntry> = {}) =>
      payment('635', { toTreasury: true, texts: ['Impozit auto CJ01VAN'], ...more });
    expect(doubts([tax()])).toEqual(['PIT_VEHICLE_UNNAMED']);
    const van: LineMark = { vehicle: { plate: 'CJ01VAN', use: 'limited' } };
    expect(
      doubts([
        entry('BANCA', [line('635', 'D', 310, { mark: van }), line('5121', 'C', 310)], {
          toTreasury: true,
        }),
      ]),
    ).toEqual([]);
    // Said to be no vehicle's, it may still be the holder's own.
    expect(doubts([tax({ notVehicle: true })])).toEqual(['PIT_OWNER_PAYMENT']);
    expect(doubts([tax({ texts: ['CASS si impozit auto'] })])).toEqual([
      'PIT_OWNER_PAYMENT',
      'PIT_VEHICLE_UNNAMED',
    ]);
  });

  test('the common answer speaks for fuel and explicit vehicle words only', () => {
    for (const [account, text, treasury] of [
      ['6022', 'Bon 12', false],
      ['611', 'Service auto revizie', false],
      ['613', 'Poliță RCA', false],
      ['604', 'OMV 4312 CLUJ', false],
      ['635', 'Impozit auto CJ01VAN', true],
      ['635', 'Impozit pe mijloacele de transport 2026', true],
      ['635', 'Directia de impozite si taxe locale, impozit auto', true],
      ['635', 'Taxe locale auto', true],
      ['635', 'Rovinieta', false],
      ['635', 'Plată impozit auto CJ 01 VAN pe anul 2026, chitanța nr. 1234', true],
    ] as const)
      expect([text, commonVehicleCost(account, [text], treasury)]).toEqual([text, true]);
    for (const [account, text, treasury] of [
      ['603', 'Mașină de cusut', false],
      ['611', 'Reparație mașină de cusut', false],
      ['604', 'Lot AB 123 XYZ', false],
      ['635', 'ANAF CUI RO 123 ABC', true],
      ['635', 'Impozit auto si impozit', true],
      ['635', 'Impozit auto, impozit cladire', true],
      ['635', 'CASS si impozit auto', true],
      ['635', 'Taxe locale, impozit auto', true],
      ['635', 'Taxe locale auto, diferenta 2025', true],
      ['635', 'Taxe locale auto CJ 01 VAN + rest plata casa', true],
      ['628', 'Amenda parcare', true],
    ] as const)
      expect([text, commonVehicleCost(account, [text], treasury)]).toEqual([text, false]);
    // The payee's name and the bank's codes are not the payer's words, but may name another due.
    const paid = (payee: string) =>
      commonVehicleCost('635', ['Impozit auto', 'PMNT/ICDT', payee], true, ['PMNT/ICDT', payee]);
    expect(paid('Primaria Cluj-Napoca')).toBe(true);
    expect(paid('Bugetul asigurarilor, CASS')).toBe(false);
    // Asked alone, beside the one question of the fuel, whose amount it does not enter.
    const issues = asked([
      entry('BANCA', [line('6022', 'D', 200), line('5121', 'C', 200)]),
      entry('BANCA', [line('611', 'D', 700), line('5121', 'C', 700)], {
        texts: ['Reparatie masina de cusut'],
      }),
    ]);
    expect(issues.map((issue) => issue.details)).toMatchObject([
      { question: { subject: { kind: 'entry' }, params: { amount: '700.00' } } },
      { question: { subject: { kind: 'company' }, params: { amount: '200.00' } } },
    ]);
    // A payment of the business that names a vehicle among other taxes is asked about after it.
    const mixed = payment('635', { toTreasury: true, texts: ['Impozit auto si impozit'] });
    expect(doubts([mixed])).toEqual(['PIT_OWNER_PAYMENT', 'PIT_VEHICLE_UNNAMED']);
    expect(doubts([{ ...mixed, business: ['635'] }])).toEqual(['PIT_VEHICLE_UNNAMED']);
    const plateLike = payment('635', { toTreasury: true, texts: ['ANAF CUI RO 123 ABC'] });
    expect(doubts([plateLike])).toEqual(['PIT_OWNER_PAYMENT']);
  });

  test('a text that names another registration is not covered by what was said of one', () => {
    expect(namesAnotherVehicle('CJ-01-VAN', ['Impozit CJ 01 VAN'])).toBe(false);
    expect(namesAnotherVehicle('CJ01VAN', ['RCA B-123-ABC'])).toBe(true);
    expect(namesAnotherVehicle('CJ01VAN', ['RCA'])).toBe(false);
    // Not a county: a card slip's words.
    expect(namesAnotherVehicle('CJ01VAN', ['NR 123 LEI'])).toBe(false);
  });

  test('invoices of one vehicle paid together keep the day of each', () => {
    const charge = (id: string, date: string) =>
      entry(
        'CUMPARARI',
        [
          line('6022', 'D', 100, { mark: vehicle('limited') }),
          line('401', 'C', 100, { openItem: id }),
        ],
        { date: day(date) },
      );
    const [row] = journalRows({
      entries: [
        entry(
          'BANCA',
          [
            line('401', 'D', 100, { openItem: 'i1' }),
            line('401', 'D', 100, { openItem: 'i2' }),
            line('6022', 'D', 50, { mark: vehicle('limited') }),
            line('5121', 'C', 250),
          ],
          { date: day('2026-08-25') },
        ),
      ],
      items: new Map(
        ['i1', 'i2'].map((id) => [id, { id, controlAccount: '401', documentId: `d-${id}` }]),
      ),
      itemEntries: new Map([
        ['i1', [charge('i1', '2026-02-10')]],
        ['i2', [charge('i2', '2026-08-20')]],
      ]),
      catalogue: defaultCatalogue,
    });
    expect(row!.parts).toMatchObject([
      { flow: -25000n, chargedOn: ['2026-02-10', '2026-08-20', '2026-08-25'] },
    ]);
  });

  test('the use that holds is the one stated for the cost’s date, a correction replacing it', () => {
    const answers = [
      { use: 'mixed', from: '2026-01-01' },
      { use: 'business_only', from: '2026-06-01', logEvidenceId: 'x' },
    ] as VehicleUseAnswer[];
    expect(vehicleUseOn(answers, day('2025-12-31'))).toBeNull();
    expect(vehicleUseOn(answers, day('2026-05-31'))).toBe('limited');
    expect(vehicleUseOn(answers, day('2026-06-01'))).toBe('full');
    const corrected = [...answers, { use: 'mixed', from: '2026-06-01' }] as VehicleUseAnswer[];
    expect(vehicleUseOn(corrected, day('2026-06-01'))).toBe('limited');
  });

  test('an invoice’s vehicles stay apart on one account, and a credit note reduces its vehicle', () => {
    const mixed = entry('CUMPARARI', [
      line('6022', 'D', 300, { mark: vehicle('limited') }),
      line('6022', 'D', 100, { mark: vehicle('full', 'CJ99XYZ') }),
      line('401', 'C', 400, { openItem: 'i1' }),
    ]);
    const paid = (lei: number) =>
      entry('BANCA', [line('401', 'D', lei, { openItem: 'i1' }), line('5121', 'C', lei)]);
    const rows = (charges: DoubtEntry[], lei: number) =>
      journalRows({
        entries: [paid(lei)],
        items: new Map([['i1', { id: 'i1', controlAccount: '401', documentId: 'd1' }]]),
        itemEntries: new Map([['i1', charges]]),
        catalogue: defaultCatalogue,
      })[0]!.parts.map((part) => [part.nature, part.vehicle?.plate, part.flow]);
    expect(rows([mixed], 200)).toEqual([
      ['expense.vehicle', 'CJ12ABC', -15000n],
      ['expense.full', 'CJ99XYZ', -5000n],
    ]);
    const single = entry('CUMPARARI', [
      line('6022', 'D', 300, { mark: vehicle('limited') }),
      line('401', 'C', 300, { openItem: 'i1' }),
    ]);
    const credit = entry('CUMPARARI', [
      line('6022', 'D', -100),
      line('401', 'C', -100, { openItem: 'i1' }),
    ]);
    expect(rows([single, credit], 200)).toEqual([['expense.vehicle', 'CJ12ABC', -20000n]]);
  });
});

describe('a fixed asset taken for a consumable (art. 28 alin. (2) lit. b), art. 68 alin. (7) lit. h))', () => {
  const threshold = 500_000n;
  const bought = (lei: number, more: Partial<DoubtEntry> = {}, account = '604') =>
    entry('CUMPARARI', [line(account, 'D', lei), line('401', 'C', lei)], more);

  test('a purchase at or above the value is asked about, unless no line of it reaches it', () => {
    expect(doubts([bought(5000)], [], threshold)).toEqual(['PIT_ASSET_EXPENSE']);
    expect(doubts([bought(4999.99)], [], threshold)).toEqual([]);
    expect(doubts([bought(9000, { largestUnit: 300_000n })], [], threshold)).toEqual([]);
    expect(doubts([bought(9000, {}, '612')], [], threshold)).toEqual([]);
    // Dates without a value in the register are one question a year, never compared and never
    // passed; each purchase is asked about once a person says one of them is an asset.
    const year = asked([bought(300), bought(8000), bought(40)], [], null);
    expect(year.map((issue) => issue.code)).toEqual(['PIT_ASSET_EXPENSE']);
    expect(year[0]!.details).toMatchObject({
      question: {
        subject: { kind: 'year', id: '2026' },
        params: { covers: 'year', amount: '8340.00', largest: '8000.00', last: '2026-05-10' },
      },
    });
    expect(doubts([bought(300), bought(40, { asset: false })], [], null)).toHaveLength(1);
    expect(doubts([bought(300, { yearAsset: false })], [], null)).toEqual([]);
    const each = [bought(300, { yearAsset: true }), bought(40, { yearAsset: true })];
    expect(asked(each, [], null).map((issue) => issue.details)).toMatchObject(
      each.map((entry) => ({ question: { subject: { kind: 'entry', id: entry.id } } })),
    );
    expect(doubts([bought(300, { asset: false })], [], null)).toEqual([]);
    // A value the register has is compared, whatever was said of the year.
    expect(doubts([bought(9000, { yearAsset: false })], [], threshold)).toEqual([
      'PIT_ASSET_EXPENSE',
    ]);
    expect(doubts([bought(9000, {}, '612')], [], null)).toEqual([]);
  });

  test('a vehicle’s mark does not clear it', () => {
    const mark: LineMark = { vehicle: { plate: 'CJ12ABC', use: 'limited' } };
    const parts = entry('CUMPARARI', [line('6024', 'D', 9000, { mark }), line('401', 'C', 9000)]);
    expect(doubts([parts], [], threshold)).toEqual(['PIT_ASSET_EXPENSE']);
    // Nobody is asked whose vehicle a machine is before they say whether it is an asset.
    const machine = bought(9000, { texts: ['Masina de cusut'] }, '603');
    expect(doubts([machine], [], threshold)).toEqual(['PIT_ASSET_EXPENSE']);
    expect(doubts([{ ...machine, asset: false }], [], threshold)).toEqual(['PIT_VEHICLE_UNNAMED']);
  });

  test('the answer settles it, or leaves the entry to be booked again', () => {
    expect(doubts([bought(9000, { asset: false })], [], threshold)).toEqual([]);
    const [issue] = asked(
      [bought(9000, { asset: true, description: 'Plată GEORGESCU ELENA' })],
      [],
      threshold,
    );
    expect(issue!.code).toBe('PIT_ASSET_EXPENSED');
    // The bank's text stays out of what an agent without personal access reads.
    expect(JSON.stringify(issue)).not.toContain('GEORGESCU');
  });
});

describe('one car a person (art. 68 alin. (5) lit. j))', () => {
  const vehicle = (plate: string, firstCost: string) => ({
    plate,
    costs: [day(firstCost)],
  });
  const car = (from: string, more: Partial<PitCarAnswer> = {}): PitCarAnswer => ({
    passengerCar: true,
    user: 'owner',
    from,
    ...more,
  });
  const two = [vehicle('A', '2026-02-01'), vehicle('B', '2026-06-10')];
  const run = (given: Record<string, PitCarAnswer[]>, persons = 1, vehicles = two) =>
    carsPerPerson(vehicles, new Map(Object.entries(given)), persons, 2026).map((issue) => [
      issue.code,
      ...[
        (issue.details as { question?: { subject: { id: string } } }).question?.subject.id,
      ].filter(Boolean),
    ]);

  test('one vehicle asks nothing, and with more each unknown one is asked about', () => {
    expect(run({}, 1, [two[0]!])).toEqual([]);
    expect(run({}, 2, [two[0]!])).toEqual([]);
    // Two members may share one car and one of them use both: a car for each says nothing.
    expect(run({}, 2)).toEqual([
      ['PIT_VEHICLE_PERSON', 'A'],
      ['PIT_VEHICLE_PERSON', 'B'],
    ]);
    expect(run({})).toEqual([
      ['PIT_VEHICLE_PERSON', 'A'],
      ['PIT_VEHICLE_PERSON', 'B'],
    ]);
    // A new car is insured before it is used: its answer starts after its first cost.
    const A = [car('2020-01-01', { until: '2026-06-20' })];
    expect(run({ A, B: [car('2026-06-20')] })).toEqual([]);
    // An answer about another year describes nothing in this one.
    expect(run({ A: [car('2020-01-01')], B: [car('2027-01-01')] })).toEqual([
      ['PIT_VEHICLE_PERSON', 'B'],
    ]);
    expect(
      run({ A: [car('2020-01-01')], B: [car('2020-01-01', { until: '2025-06-01' })] }),
    ).toEqual([['PIT_VEHICLE_PERSON', 'B']]);
    // Once every other one is a van or an employee's, one car is left and nobody has two.
    expect(run({ B: [car('2020-01-01', { passengerCar: false })] })).toEqual([]);
  });

  test('the period of use decides, not the days the costs were paid', () => {
    const A = [car('2025-01-01', { until: '2026-06-10' })];
    expect(run({ A, B: [car('2026-06-10')] })).toEqual([]);
    expect(run({ A, B: [car('2026-06-01')] })).toEqual([['PIT_VEHICLES_PER_PERSON']]);
    // Two cars at once, though their costs were paid on different days.
    expect(run({ A: [car('2026-01-01')], B: [car('2026-01-01')] })).toEqual([
      ['PIT_VEHICLES_PER_PERSON'],
    ]);
    // A later use of the same car ends the earlier one.
    expect(
      run({
        A: [car('2026-01-01'), car('2026-05-01', { user: 'employee' })],
        B: [car('2026-05-01')],
      }),
    ).toEqual([]);
    // The last answer given holds for the days it covers: a correction from an earlier day
    // replaces what was said, and one with an end leaves the rest as it was.
    expect(
      run({
        A: [car('2026-05-01'), car('2026-01-01', { passengerCar: false })],
        B: [car('2026-01-01')],
      }),
    ).toEqual([]);
    const lent = [car('2026-01-01'), car('2026-05-01', { user: 'employee', until: '2026-07-01' })];
    expect(run({ A: lent, B: [car('2026-05-01', { until: '2026-07-01' })] })).toEqual([]);
    expect(run({ A: lent, B: [car('2026-05-01', { until: '2026-07-02' })] })).toEqual([
      ['PIT_VEHICLES_PER_PERSON'],
    ]);
  });

  test('a cost on a day no answer reaches is asked about', () => {
    const lent = [car('2026-01-01', { user: 'employee', until: '2026-06-30' })];
    const A = [car('2026-01-01')];
    const costs = (...days: string[]) => [two[0]!, { plate: 'B', costs: days.map(day) }];
    expect(run({ A, B: lent }, 1, costs('2026-06-10'))).toEqual([]);
    expect(run({ A, B: lent }, 1, costs('2026-06-10', '2026-09-10'))).toEqual([
      ['PIT_VEHICLE_PERSON', 'B'],
    ]);
    // The day asked about is the one nobody described.
    const [issue] = carsPerPerson(
      costs('2026-06-10', '2026-09-10'),
      new Map(Object.entries({ A, B: lent })),
      1,
      2026,
    );
    expect(issue!.details).toMatchObject({ question: { params: { date: '2026-09-10' } } });
    // A late invoice of the use that ended, or a new use, settles it.
    const late = [{ ...lent[0]!, costsUntil: day('2026-09-10') }];
    expect(run({ A, B: late }, 1, costs('2026-06-10', '2026-09-10'))).toEqual([]);
    expect(
      run({ A, B: [...lent, car('2026-07-01')] }, 1, costs('2026-06-10', '2026-09-10')),
    ).toEqual([['PIT_VEHICLES_PER_PERSON']]);
    // The late cost is of the year the use ended, or of a December invoice's 15 January.
    const allowed = (until: string, costsUntil: string) =>
      questionKinds['pit.car']
        .answer({})
        .safeParse({ passengerCar: true, user: 'owner', from: '2026-01-01', until, costsUntil })
        .success;
    expect(allowed('2026-06-30', '2026-12-31')).toBe(true);
    expect(allowed('2026-06-30', '2027-01-01')).toBe(false);
    expect(allowed('2026-12-20', '2027-01-15')).toBe(true);
    expect(allowed('2026-12-20', '2027-01-16')).toBe(false);
    // Shortly before the first use it is a new car's insurance; earlier it is asked about.
    const from = [car('2026-06-20', { user: 'employee' })];
    expect(run({ A, B: from }, 1, costs('2026-05-20'))).toEqual([]);
    expect(run({ A, B: from }, 1, costs('2026-05-19'))).toEqual([['PIT_VEHICLE_PERSON', 'B']]);
  });

  test('a van and an employee’s car take nobody’s place; a member has one of their own', () => {
    expect(
      run({ A: [car('2026-01-01')], B: [car('2026-01-01', { passengerCar: false })] }),
    ).toEqual([]);
    expect(run({ A: [car('2026-01-01')], B: [car('2026-01-01', { user: 'employee' })] })).toEqual(
      [],
    );
    const members = (second: number) => ({
      A: [car('2026-01-01', { member: 1 })],
      B: [car('2026-01-01', { member: second })],
    });
    expect(run(members(2), 2)).toEqual([]);
    expect(run(members(1), 2)).toEqual([['PIT_VEHICLES_PER_PERSON']]);
  });
});
