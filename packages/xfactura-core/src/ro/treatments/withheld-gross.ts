import { z } from 'zod';
import type { Issue, LineSpec, Loaded, OpenItemState, PostedEntry } from '../../kernel';
import { RuleGapError } from '../../rules';
import { divRound, formatMoney, LEDGER_CURRENCY, parseMoney, parseScaled } from '../../money';
import type { LocalDate } from '../../time';

/*
 * What of an income owed on an open item is still to be taxed at source. The tax is owed once, on
 * the gross (Codul fiscal art. 43 alin. (3), 84^1, 97 alin. (2) and (7), 224), and withholding it
 * lowers the item, so the item's balance alone does not say what was taxed: the net left after a
 * withholding looks like income never taxed. The limit is the gross the item recorded less the
 * gross its standing withholdings taxed.
 *
 * Read from the item's posted entries (`OpenItemQuery.history`), each entry reversed left out
 * with its reversal:
 * - a withholding credits 446 and debits the item with the tax, and with the net when one note
 *   books both;
 * - a payment credits the bank or the cash, another person's open item (an offset) or the capital:
 *   it settles the income owed and does not change it;
 * - anything else changes the gross: the distribution, the contract's rent, the interest accrued or
 *   lowered (its expense moves by the same amount, whatever else the entry books), a credit note, the interim dividends regularized against the annual ones (457 = 463), which
 *   were taxed on their own item.
 *
 * The tax is in whole lei, so it does not tell its gross to the ban: a withholding notes the gross
 * on its line (`grossMemo`), and the limit is exact. For an entry without the note the gross is taken
 * back from the tax at its rate, at the least gross that rounds to that tax: the limit is then
 * approximate, up to half a leu of tax per entry in the payer's favour. When the rate of that date
 * is not known either, or the note withheld for several persons at once, its gross is asked
 * (`earlier`).
 */

/** The share of a gross the tax is, as a fraction. */
export interface TaxShare {
  numerator: bigint;
  denominator: bigint;
}

/** The share of the tax at `rate`%, on the gross less `expense`%. */
export const taxShare = (rate: string, expense = '0'): TaxShare => ({
  numerator: parseScaled(rate, 4) * (1_000_000n - parseScaled(expense, 4)),
  denominator: 1_000_000_000_000n,
});

const lei = (bani: bigint) => formatMoney(bani, LEDGER_CURRENCY);

/** The note of a withholding's line with the gross it taxed. */
export const grossMemo = (gross: bigint) => `Venit brut ${lei(gross)} lei`;
const recordedGross = (line: LineSpec) => {
  const match = /^Venit brut (\d+\.\d{2}) lei$/.exec(line.memo ?? '');
  return match ? parseMoney(match[1]!, LEDGER_CURRENCY) : null;
};

/** The least gross whose tax rounds to `tax` (whole lei, half up). */
function leastGross(tax: bigint, share: TaxShare): bigint {
  if (tax <= 50n || share.numerator === 0n) return 0n;
  const least = ((tax - 50n) * share.denominator) / share.numerator - 1n;
  return least > 0n ? least : 0n;
}

const root = (account: string) => account.split('.')[0]!;
/** The accounts that settle an income: the bank and the cash, and the capital it is turned into. */
const settling = /^(50|51[1-4]|53|54|58|101)/;
const signed = (lines: readonly LineSpec[]) =>
  lines.reduce((sum, line) => sum + (line.side === 'C' ? line.bani : -line.bani), 0n);

/** The entries that stand of an item's history, in posting order: neither reversed nor
 * reversals. */
function standingEntries(item: OpenItemState, loaded: Loaded): PostedEntry[] {
  const entries = (item.history ?? []).map((id) => {
    const entry = loaded.entries.get(id);
    if (!entry) throw new Error(`Entry ${id} of open item ${item.id} was not read.`);
    return entry;
  });
  const reversed = new Set(entries.flatMap((entry) => (entry.reverses ? [entry.reverses] : [])));
  return entries.filter((entry) => !entry.reverses && !reversed.has(entry.id));
}

const amount = z.string().regex(/^(0|[1-9]\d{0,15})(\.\d{1,2})?$/);

/** What the books cannot say of an income taxed before them, or before the gross was noted on the
 * withholding's line: stated by a person, with the document it comes from. */
export const beforehandFields = {
  /** For an item that comes from an opening entry: the part of the amount opened that is already
   * net of tax, zero when none of it was taxed. */
  opening: z.object({ net: amount, evidenceId: z.uuid() }).strict().optional(),
};
export const earlierFields = {
  /** For earlier withholdings on the item whose line does not note the gross: the gross they
   * taxed together. */
  earlier: z.object({ taxed: amount, evidenceId: z.uuid() }).strict().optional(),
};
export interface Beforehand {
  opening?: { net: string; evidenceId: string } | undefined;
  earlier?: { taxed: string; evidenceId: string } | undefined;
}
/** The documents behind the statements, to read them (`ReadPlan.evidence`). */
export const beforehandEvidence = (input: Beforehand) =>
  [input.opening, input.earlier].flatMap((stated) => (stated ? [stated.evidenceId] : []));

/** What an item's posted entries say of its gross. */
export interface TaxedGross {
  /** The gross recorded. */
  gross: bigint;
  /** The gross the standing withholdings taxed. */
  taxed: bigint;
  /** The tax they took. */
  withheld: bigint;
  /** What was paid, offset or turned into capital. */
  paid: bigint;
  /** The part of `withheld` whose line does not note the gross: `taxed` reads it back from the
   * tax, so it is the least it may be. */
  unnoted: bigint;
  /** The part of `unnoted` whose gross the tax does not tell: the rate of its date is not in the
   * register, or one note withheld for several persons. None of it is in `taxed`. */
  unread: bigint;
}

/** What an entry took off other items on the item's account. */
const loweredBeside = (item: OpenItemState, entry: PostedEntry) => {
  const account = entry.lines.find((line) => line.openItem === item.id)?.account ?? '';
  const others = entry.lines.filter(
    (line) => line.openItem && line.openItem !== item.id && root(line.account) === root(account),
  );
  const change = signed(others);
  return change < 0n ? -change : 0n;
};

/** A gross read back from its tax; null when the register has no rate for its date. */
function readGross(read: () => bigint): bigint | null {
  try {
    return read();
  } catch (error) {
    if (error instanceof RuleGapError) return null;
    throw error;
  }
}

/** The gross an item recorded, what its standing withholdings took and the gross they taxed. */
export function taxedGross(
  item: OpenItemState,
  loaded: Loaded,
  /** The share the tax of a withholding posted on a date was. */
  shareOn: (date: LocalDate) => TaxShare,
): TaxedGross {
  const books = { gross: 0n, taxed: 0n, withheld: 0n, paid: 0n, unnoted: 0n, unread: 0n };
  for (const entry of standingEntries(item, loaded)) {
    const own = entry.lines.filter((line) => line.openItem === item.id);
    const others = entry.lines.filter((line) => line.openItem !== item.id);
    const change = signed(own);
    const tax = signed(others.filter((line) => root(line.account) === '446'));
    if (entry.id === item.originEntryId) books.gross += change;
    else if (change < 0n && tax > 0n) {
      // A note may also pay the net, or a part of it, beside the tax.
      const noted = own.map(recordedGross).find((value) => value !== null);
      // Incomes of the same kind lowered by the same note: the tax is of all of them, each taken
      // here with its part of what they were lowered by.
      const beside = noted === undefined ? loweredBeside(item, entry) : 0n;
      const part = beside > 0n ? (tax * -change) / (beside - change) : tax;
      const withheld = part < -change ? part : -change;
      const gross =
        noted ?? (beside > 0n ? null : readGross(() => leastGross(withheld, shareOn(entry.date))));
      books.withheld += withheld;
      books.taxed += gross ?? 0n;
      if (noted === undefined) books.unnoted += withheld;
      if (gross === null) books.unread += withheld;
      books.paid += -change - withheld;
    } else if (
      others.some((line) => settling.test(line.account)) ||
      (change < 0n &&
        !others.some((line) => line.account.startsWith('6') && signed([line]) === -change) &&
        others.some((line) => line.side === 'C' && line.openItem && root(line.account) !== '463'))
    )
      books.paid -= change;
    else books.gross += change;
  }
  return books;
}

/**
 * The refusal of a gross above what is left to tax, or null. `gross` is what is paid now;
 * `added` is gross owed that the books do not hold yet (a loan's interest up to the payment).
 */
export function taxedTwice(
  item: OpenItemState,
  loaded: Loaded,
  gross: bigint,
  shareOn: (date: LocalDate) => TaxShare,
  options: {
    at: LocalDate;
    added?: (books: TaxedGross) => bigint;
    stated?: Beforehand;
    /** The rate of an earlier withholding is not known from its date: its gross is asked. */
    rateUnknown?: boolean;
  },
): Issue | null {
  const { stated = {} } = options;
  const refuse = (code: string, message: string, path: string): Issue => ({
    code,
    severity: 'block',
    path,
    message,
  });
  for (const [field, value] of Object.entries({ opening: stated.opening, earlier: stated.earlier }))
    if (value && !loaded.evidence.has(value.evidenceId))
      return refuse(
        'EVIDENCE',
        'Documentul justificativ nu este disponibil.',
        `${field}.evidenceId`,
      );
  const books = taxedGross(item, loaded, shareOn);
  const opened = loaded.entries.get(item.originEntryId)?.journalCode === 'DESCHIDERE';
  if (opened && !stated.opening)
    return refuse(
      'OPENING_NET',
      `Suma de ${lei(books.gross)} lei este preluată prin nota de deschidere, din care nu reiese dacă impozitul a fost deja reținut. Indicați, după evidența anterioară, ce parte din ea este deja netă de impozit (zero, dacă nu s-a reținut nimic), și atașați documentul.`,
      'opening',
    );
  const net = stated.opening ? parseMoney(stated.opening.net, LEDGER_CURRENCY) : 0n;
  if (stated.opening && (!opened || net > books.gross))
    return refuse(
      'OPENING_NET',
      opened
        ? `Partea netă de impozit nu poate depăși suma preluată la deschidere (${lei(books.gross)} lei).`
        : 'Suma nu este preluată prin nota de deschidere: impozitul reținut pentru ea se citește din registre.',
      'opening',
    );
  const asked = options.rateUnknown ? books.unnoted : books.unread;
  if (asked > 0n && !stated.earlier)
    return refuse(
      'EARLIER_GROSS',
      `Din această sumă s-a reținut deja impozit (${lei(asked)} lei), iar din nota contabilă nu se poate deduce venitul brut impozitat: cota de atunci nu este cunoscută sau aceeași notă a reținut impozitul pentru mai mulți beneficiari. Indicați venitul brut impozitat până acum pentru acest beneficiar și atașați documentul.`,
      'earlier',
    );
  if (stated.earlier && books.unnoted === 0n)
    return refuse(
      'EARLIER_GROSS',
      'Venitul brut impozitat până acum se citește din notele contabile ale reținerilor: nu se indică separat.',
      'earlier',
    );
  const taxed = stated.earlier
    ? // What the noted withholdings taxed, and what the person says of the others.
      taxedGross(item, loaded, () => taxShare('0')).taxed +
      parseMoney(stated.earlier.taxed, LEDGER_CURRENCY)
    : books.taxed;
  const approximate = books.unnoted > 0n && !stated.earlier;
  const owed = books.gross - net + (options.added?.({ ...books, taxed }) ?? 0n);
  const left = owed - taxed > 0n ? owed - taxed : 0n;
  const now = shareOn(options.at);
  // What the rounding of a gross read back leaves, at most the income of half a leu of tax (and the
  // two bani its division cuts), is not income.
  const rest = approximate && left > 2n ? left - 2n : approximate ? 0n : left;
  const settled =
    (books.withheld > 0n || net > 0n) &&
    now.numerator > 0n &&
    divRound(rest * now.numerator, now.denominator * 100n, 'halfAwayFromZero') === 0n;
  if (!settled && gross <= left) return null;
  return refuse(
    'ALREADY_WITHHELD',
    settled
      ? books.withheld > 0n
        ? `Impozitul a fost deja reținut pentru întreaga sumă brută (${lei(owed)} lei, impozit ${lei(books.withheld)} lei): suma rămasă este netul de plată și nu se mai impozitează.`
        : 'Suma preluată la deschidere este deja netă de impozit: suma rămasă este netul de plată și nu se mai impozitează.'
      : books.withheld > 0n
        ? `Din suma brută de ${lei(owed)} lei s-a reținut deja un impozit de ${lei(books.withheld)} lei: se mai pot impozita cel mult ${approximate ? 'aproximativ ' : ''}${lei(left)} lei${approximate ? ' (venitul brut impozitat până acum este dedus din impozit; pentru suma exactă indicați-l, cu documentul lui)' : ''}.`
        : `Suma brută plătită depășește suma datorată încă neimpozitată (${lei(owed)} lei).`,
    'gross',
  );
}
