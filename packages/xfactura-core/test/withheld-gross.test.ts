import { describe, expect, test } from 'bun:test';
import type { LineSpec, Loaded, OpenItemState, PostedEntry } from '../src/kernel';
import { emptyLoaded } from '../src/ro/reviews/specs/world';
import { interestWithholding, withholdingInput as interestInput } from '../src/ro/treatments/loans';
import {
  payeeTag,
  payeeWithholding,
  payeeWithholdingInput,
} from '../src/ro/treatments/withholding';
import { roRegister } from '../src/ro/register';
import { grossMemo, taxedGross, taxedTwice, taxShare } from '../src/ro/treatments/withheld-gross';
import { RuleContext, RuleGapError } from '../src/rules';
import type { LocalDate } from '../src/time';

/*
 * What of an income is still to be taxed at source, by hand: the gross the item recorded less the
 * gross its standing withholdings taxed. Amounts in lei, 16% unless said.
 */

const ITEM = 'item';
const DOCUMENT = 'document';
const at = '2026-12-31' as LocalDate;
const line = (
  side: 'D' | 'C',
  account: string,
  lei: number,
  extra: Partial<LineSpec> = {},
): LineSpec => ({ side, account, bani: BigInt(Math.round(lei * 100)), ...extra });
const own = (side: 'D' | 'C', lei: number, extra: Partial<LineSpec> = {}) =>
  line(side, '457', lei, { openItem: ITEM, ...extra });

/** An item with these entries in its history, the first the one that opened it. */
function books(entries: { lines: LineSpec[]; reverses?: string; journalCode?: string }[]) {
  const posted = entries.map((entry, index): PostedEntry => ({
    id: `e${index}`,
    number: index + 1,
    date: '2026-06-01' as LocalDate,
    journalCode: 'DIVERSE',
    description: '',
    taxEntries: [],
    ...entry,
  }));
  const loaded: Loaded = {
    ...emptyLoaded([]),
    entries: new Map(posted.map((entry) => [entry.id, entry])),
  };
  const item = {
    id: ITEM,
    originEntryId: 'e0',
    history: posted.map((entry) => entry.id),
  } as unknown as OpenItemState;
  return { item, loaded };
}
const share = () => taxShare('16');
type Options = Partial<Parameters<typeof taxedTwice>[4]>;
const check = (entries: Parameters<typeof books>[0], lei: number, options: Options = {}) => {
  const { item, loaded } = books(entries);
  (loaded.evidence as Map<string, unknown>).set(DOCUMENT, { id: DOCUMENT });
  return taxedTwice(item, loaded, BigInt(Math.round(lei * 100)), share, { at, ...options });
};
const message = (entries: Parameters<typeof books>[0], lei: number) =>
  check(entries, lei)?.message ?? '';
const owed = { lines: [line('D', '1171', 10000), own('C', 10000)] };
const tax = (lei: number, extra: Partial<LineSpec> = {}) => ({
  lines: [own('D', lei, extra), line('C', '446', lei, { openItem: 'tax' })],
});
const paid = (lei: number) => ({ lines: [own('D', lei), line('C', '5121', lei)] });

describe('income taxed at source once', () => {
  test('the net left after the whole gross was taxed is not income', () => {
    expect(check([owed], 10000)).toBeNull();
    expect(check([owed, tax(1600)], 8400)?.code).toBe('ALREADY_WITHHELD');
    expect(message([owed, tax(1600)], 1)).toContain('nu se mai impozitează');
    expect(check([owed, tax(1600), paid(5000)], 3400)?.code).toBe('ALREADY_WITHHELD');
  });

  test('partial payments tax the rest, to the last ban', () => {
    // 4,000 taxed and its net paid; 6,000 left, and not a leu of tax more.
    const partial = [owed, tax(640), paid(3360)];
    expect(check(partial, 6000)).toBeNull();
    expect(message(partial, 6010)).toContain('cel mult');
    // 4,000 taxed, its net not paid yet: the balance is 9,360, the untaxed gross 6,000.
    expect(check([owed, tax(640)], 6000)).toBeNull();
    expect(check([owed, tax(640)], 9360)?.code).toBe('ALREADY_WITHHELD');
    // 3,333.33 × 16% = 533.33 → 533 twice, then 3,333.34: rounding refuses none of them.
    expect(check([owed, tax(533), tax(533)], 3333.34)).toBeNull();
  });

  test('a reversed withholding taxed nothing, in black or in red', () => {
    const black = {
      reverses: 'e1',
      lines: [own('C', 1600), line('D', '446', 1600, { openItem: 'tax' })],
    };
    const red = {
      reverses: 'e1',
      lines: [own('D', -1600), line('C', '446', -1600, { openItem: 'tax' })],
    };
    for (const reversal of [black, red]) {
      expect(check([owed, tax(1600), reversal], 10000)).toBeNull();
      expect(check([owed, tax(1600), reversal, tax(1600)], 8400)?.code).toBe('ALREADY_WITHHELD');
    }
  });

  test('a regularization or a credit note lowers the income; a payment or an offset does not', () => {
    // 4,000 of interim dividends, taxed on 456, regularized: 6,000 left to tax.
    const interim = {
      lines: [own('D', 4000), line('C', '463', 4000, { openItem: 'interim' })],
    };
    expect(check([owed, interim, tax(960)], 5040)?.code).toBe('ALREADY_WITHHELD');
    expect(check([owed, interim], 6000)).toBeNull();
    const credit = { lines: [own('C', -4000), line('D', '628', -4000)] };
    expect(check([owed, credit, tax(960)], 5040)?.code).toBe('ALREADY_WITHHELD');
    const offset = {
      lines: [own('D', 2520), line('C', '4111', 2520, { openItem: 'claim' })],
    };
    expect(check([owed, tax(480), offset], 7000)).toBeNull();
    // A payment the bank returned adds nothing to tax.
    const returned = { lines: [line('D', '5121', 8400), own('C', 8400)] };
    expect(check([owed, tax(1600), paid(8400), returned], 8400)?.code).toBe('ALREADY_WITHHELD');
  });

  test('a dividend opened from another program: the person says what of it is already net', () => {
    const opening = {
      journalCode: 'DESCHIDERE',
      lines: [line('D', '5121', 10000), own('C', 10000)],
    };
    const net = (amount: string, evidenceId = DOCUMENT) => ({
      stated: { opening: { net: amount, evidenceId } },
    });
    expect(check([opening], 10000)?.code).toBe('OPENING_NET');
    expect(check([opening], 10000, net('0'))).toBeNull();
    // 1,600 of it is the net of 1,904.76 taxed before; 8,400 are still to tax.
    expect(check([opening], 8400, net('1600.00'))).toBeNull();
    expect(check([opening], 8400.01, net('1600.00'))?.code).toBe('ALREADY_WITHHELD');
    expect(check([opening], 1, net('10000.00'))?.message).toContain('netul de plată');
    expect(check([opening], 1, net('10000.01'))?.code).toBe('OPENING_NET');
    expect(check([opening], 1, net('0', 'missing'))?.code).toBe('EVIDENCE');
    // One the books recorded themselves is read from them.
    expect(check([owed], 10000, net('0'))?.code).toBe('OPENING_NET');
  });

  test('withholdings that note their gross leave the exact rest, however many', () => {
    const noted = (lei: number, gross: number) =>
      tax(lei, { memo: grossMemo(BigInt(gross * 100)) });
    // 20 × 500: 1,600 of tax and nothing left, where the tax alone reads 20 × 496.88.
    const parts = Array.from({ length: 20 }, () => noted(80, 500));
    expect(check([owed, ...parts], 1)?.message).toContain('netul de plată');
    expect(check([owed, ...parts.slice(1)], 500)).toBeNull();
    expect(check([owed, ...parts.slice(1)], 500.01)?.message).toContain('cel mult 500.00 lei.');
    // Read back from the tax, the limit says it is approximate.
    expect(message([owed, tax(640)], 7000)).toContain('cel mult aproximativ');
    // One leu left is not the net of what was taxed.
    expect(check([owed, noted(1600, 9990)], 10)).toBeNull();
    // Nothing withheld yet: a small dividend is not taken for the rest of a taxed one.
    const small = { lines: [line('D', '1171', 2), own('C', 2)] };
    expect(check([small], 2)).toBeNull();
    expect(message([small], 3)).not.toContain('netul de plată');
  });

  test('one note with the tax and the net pays the net and taxes only the tax’s gross', () => {
    const both = (memo?: string) => ({
      lines: [
        own('D', 4000, memo ? { memo } : {}),
        line('C', '446', 640, { openItem: 'tax' }),
        line('C', '5121', 3360),
      ],
    });
    for (const memo of [undefined, grossMemo(400_000n)]) {
      expect(check([owed, both(memo)], 6000)).toBeNull();
      const { item, loaded } = books([owed, both(memo)]);
      expect(taxedGross(item, loaded, share)).toMatchObject({
        gross: 1_000_000n,
        withheld: 64_000n,
        paid: 336_000n,
      });
    }
    // 446 also takes the tax of another: at most what the item lost is its own.
    const shared = {
      lines: [own('D', 640), line('D', '462', 200), line('C', '446', 840, { openItem: 'tax' })],
    };
    const { item, loaded } = books([owed, shared]);
    expect(taxedGross(item, loaded, share).withheld).toBe(64_000n);
  });

  test('interest lowered beside another loan’s accrual lowers the gross; an offset does not', () => {
    const accrued = { lines: [line('D', '666', 1000), own('C', 1000)] };
    const lowered = {
      lines: [
        line('D', '666', -200),
        own('C', -200),
        line('D', '666', 500),
        line('C', '4558', 500, { openItem: 'other' }),
      ],
    };
    expect(check([accrued, lowered], 1000)?.code).toBe('ALREADY_WITHHELD');
    expect(check([accrued, lowered], 800)).toBeNull();
    const capital = { lines: [own('D', 3360), line('C', '1012', 3360)] };
    expect(check([owed, tax(640), capital], 6000)).toBeNull();
  });

  test('the interim dividends’ exception is on 463, in the annual dividend as well', () => {
    // 4,000 regularized and 2,000 of the rest taxed (320): 4,000 left, not 6,000.
    const interim = { lines: [own('D', 4000), line('C', '463', 4000, { openItem: 'interim' })] };
    const taxed = tax(320, { memo: grossMemo(200_000n) });
    expect(check([owed, interim, taxed], 6000)?.code).toBe('ALREADY_WITHHELD');
    expect(check([owed, interim, taxed], 4000)).toBeNull();
  });

  test('an earlier withholding at an unknown rate is asked about', () => {
    const rateUnknown = { rateUnknown: true };
    const earlier = (taxed: string) => ({
      ...rateUnknown,
      stated: { earlier: { taxed, evidenceId: DOCUMENT } },
    });
    // 500 of tax: 3,125 at 16%, 10,000 at the 5% of a treaty.
    expect(check([owed, tax(500)], 6000, rateUnknown)?.code).toBe('EARLIER_GROSS');
    expect(check([owed, tax(500)], 6000, earlier('10000.00'))?.code).toBe('ALREADY_WITHHELD');
    expect(check([owed, tax(500)], 6000, earlier('4000.00'))).toBeNull();
    expect(check([owed, tax(500)], 6000.01, earlier('4000.00'))?.message).toContain(
      'cel mult 6000.00 lei.',
    );
    // Beside one that notes its gross: 4,000 stated and 2,000 noted.
    const beside = [owed, tax(500), tax(320, { memo: grossMemo(200_000n) })];
    expect(check(beside, 4000, earlier('4000.00'))).toBeNull();
    expect(check(beside, 4000.01, earlier('4000.00'))?.code).toBe('ALREADY_WITHHELD');
    // All of them note it, or none was made: nothing to state.
    const noted = tax(500, { memo: grossMemo(1_000_000n) });
    expect(check([owed, noted], 1, rateUnknown)?.code).toBe('ALREADY_WITHHELD');
    expect(check([owed, noted], 1, earlier('1.00'))?.code).toBe('EARLIER_GROSS');
  });

  test('a rate the register does not have for the earlier date is asked, not a gap', () => {
    const { item, loaded } = books([owed, tax(500)]);
    (loaded.evidence as Map<string, unknown>).set(DOCUMENT, { id: DOCUMENT });
    const rates = (date: LocalDate) => {
      if (date === at) return taxShare('16');
      throw new RuleGapError({ key: 'ro.rent.tax_rate', date, reason: 'NO_VERSION' } as never);
    };
    const run = (gross: bigint, stated = {}) =>
      taxedTwice(item, loaded, gross, rates, { at, stated });
    expect(run(600_000n)?.code).toBe('EARLIER_GROSS');
    const earlier = { earlier: { taxed: '4000.00', evidenceId: DOCUMENT } };
    expect(run(600_000n, earlier)).toBeNull();
    expect(run(600_001n, earlier)?.message).toContain('cel mult 6000.00 lei.');
  });

  test('rent and interest withheld in 2025 without their gross take the statement', () => {
    const person = '00000000-0000-4000-8000-0000000000b1';
    const authority = '00000000-0000-4000-8000-0000000000a1';
    const id = '00000000-0000-4000-8000-0000000000c1';
    const evidenceId = '00000000-0000-4000-8000-0000000000e1';
    /** 1,000 owed in 2025 on an account, 32 withheld from it by a note that says no gross. */
    const world = (account: string, expense: string, origin: Record<string, unknown>): Loaded => {
      const lines = [
        [line('D', expense, 1000), line('C', account, 1000, { openItem: id })],
        [line('D', account, 32, { openItem: id }), line('C', '446', 32, { openItem: 'tax' })],
      ];
      const loaded = emptyLoaded([]);
      return {
        ...loaded,
        evidence: new Map([[evidenceId, { id: evidenceId }]]),
        parties: new Map([
          [person, { id: person, kind: 'ro_individual', country: 'RO', name: 'P' }],
          [authority, { id: authority, kind: 'ro_public_institution', country: 'RO', name: 'A' }],
        ]),
        entries: new Map(
          lines.map((own, index) => [
            `e${index}`,
            {
              id: `e${index}`,
              number: index + 1,
              date: '2025-12-31',
              journalCode: 'DIVERSE',
              description: '',
              taxEntries: [],
              lines: own,
            },
          ]),
        ),
        openItems: new Map([
          [
            id,
            {
              id,
              controlAccount: account,
              partyId: person,
              currency: 'RON',
              normalSide: 'C',
              balanceBani: -96800n,
              originEntryId: 'e0',
              history: ['e0', 'e1'],
              origin,
            },
          ],
        ]),
      } as unknown as Loaded;
    };
    const input = (gross: string, taxed?: string) => ({
      openItem: id,
      date: '2026-01-20',
      gross,
      authorityId: authority,
      ...(taxed === undefined ? {} : { earlier: { taxed, evidenceId } }),
    });
    const rules = () => new RuleContext(roRegister(), 'preview');
    const rent = world('462', '612', {
      treatmentId: 'payees.recognize',
      subject: 'x',
      date: '2025-12-31',
      tag: payeeTag('rent'),
    });
    const interest = world('4558', '666', { treatmentId: 'loans.accrue', subject: 'x', tag: null });
    const runs = [
      (...args: Parameters<typeof input>) =>
        payeeWithholding.evaluate(payeeWithholdingInput.parse(input(...args)), rent, rules()),
      (...args: Parameters<typeof input>) =>
        interestWithholding.evaluate(interestInput.parse(input(...args)), interest, rules()),
    ];
    for (const run of runs) {
      expect(run('600.00').issues.map(({ code }) => code)).toEqual(['EARLIER_GROSS']);
      expect(run('600.00', '400.00').effect).not.toBeNull();
      expect(run('600.01', '400.00').issues.map(({ code }) => code)).toContain('ALREADY_WITHHELD');
    }
  });

  test('one note that withholds for two shareholders does not tell each one’s gross', () => {
    // 4,000 and 2,000 taxed together (960), and the net of both paid.
    const both = {
      lines: [
        own('D', 4000),
        line('D', '457', 2000, { openItem: 'other' }),
        line('C', '446', 960, { openItem: 'tax' }),
        line('C', '5121', 5040),
      ],
    };
    const asked = check([owed, both], 6000);
    expect(asked?.code).toBe('EARLIER_GROSS');
    // The item's part of the tax: 960 × 4,000 / 6,000.
    expect(asked?.message).toContain('(640.00 lei)');
    const stated = { stated: { earlier: { taxed: '4000.00', evidenceId: DOCUMENT } } };
    expect(check([owed, both], 6000, stated)).toBeNull();
    expect(check([owed, both], 6000.01, stated)?.message).toContain('un impozit de 640.00 lei');
  });

  test('a note on the line gives the gross taxed at another rate', () => {
    // 5% under a treaty on 10,000: read at 16% it would look like 3,125.
    const { item, loaded } = books([owed, tax(500, { memo: grossMemo(1_000_000n) })]);
    expect(taxedGross(item, loaded, share).taxed).toBe(1_000_000n);
    expect(taxedTwice(item, loaded, 687_000n, share, { at })?.code).toBe('ALREADY_WITHHELD');
  });

  test('the rent and intellectual property shares take the flat expenses off', () => {
    // 1,234.56 lei of rent: 987.65 net, 99 lei; the least gross with that tax is 1,231.25.
    const { item, loaded } = books([owed, tax(99)]);
    const taxed = taxedGross(item, loaded, () => taxShare('10', '20')).taxed;
    expect(taxed).toBeLessThanOrEqual(123_125n);
    expect(taxed).toBeGreaterThan(123_100n);
  });
});
