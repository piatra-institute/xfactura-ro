import type {
  Issue,
  LineSpec,
  Loaded,
  OpenItemSpec,
  OpenItemState,
  PostedEntry,
  TurnoverQuery,
} from '../../kernel';
import { itemLinesKey, turnoverKey } from '../../kernel';
import { formatMoney } from '../../money';
import { questionIssue, questionKinds, type TaxCorrectionAnswer } from '../../questions/kinds';
import type { LocalDate } from '../../time';
import { resultTag } from './year-end';

/*
 * The rounds of one period's tax (`micro:2026-Q1:2`, `profit:2026-Q1:2`). A later round computes
 * the whole tax again and books only the difference from what the books hold for the period, as a
 * payroll correction does: more tax opens an item of its own; less tax first lowers what the
 * period still owes, and what was already paid becomes an item to recover. Nothing posted
 * changes, so books that hold the whole tax twice are put right by a new round too.
 *
 * A person may correct the tax with a note of their own. On a round's item the line says the
 * period; on an item the note opened it does not, so the person is asked (`tax.correction`),
 * unless the note already brings the period's tax to what it should be, or nothing is left to
 * book without it. A note no computation counts is named.
 */

const root = (account: string) => account.split('.')[0]!;
const lei = (bani: bigint) => formatMoney(bani, 'RON');

/** A tax computed in rounds: its treatment, the account that owes it and its expense. */
export interface RoundsTax {
  tax: 'micro' | 'profit';
  treatmentId: string;
  account: string;
  counter: string;
}
export const microRoundsTax: RoundsTax = {
  tax: 'micro',
  treatmentId: 'tax.micro',
  account: '4418',
  counter: '698',
};
export const profitRoundsTax: RoundsTax = {
  tax: 'profit',
  treatmentId: 'tax.profit',
  account: '4411',
  counter: '691',
};

/** The read of the tax's items, whose entries follow (`itemEntries`). */
export const roundsRead = (tax: RoundsTax) => ({
  accounts: [tax.account],
  origins: true,
  history: true,
});

/** The entries on the tax's items, to read them (`ReadPlan.entries`). */
export const itemEntries = (loaded: Loaded, tax: RoundsTax) => [
  ...new Set(
    [...loaded.openItems.values()]
      .filter((item) => root(item.controlAccount) === tax.account)
      .flatMap((item) => item.history ?? []),
  ),
];

/** The items a period's rounds opened on the tax's account, in the order of the rounds. */
function roundItems(loaded: Loaded, tax: RoundsTax, period: string): OpenItemState[] {
  const prefix = `${tax.tax}:${period}:`;
  const round = (item: OpenItemState) => {
    const subject = item.origin?.treatmentId === tax.treatmentId ? item.origin.subject : '';
    return subject.startsWith(prefix) ? Number(subject.slice(prefix.length)) : NaN;
  };
  return [...loaded.openItems.values()]
    .filter((item) => Number.isInteger(round(item)))
    .sort((a, b) => round(a) - round(b));
}

/** A note that booked the tax on an item no round opened, and by how much it raised it. */
export interface OutsideNote {
  entry: PostedEntry;
  bani: bigint;
  /** The items it opened: what is booked on them later is of its period too. */
  items: ReadonlySet<string>;
  /** The entries that booked the tax there, itself included. */
  entries: readonly string[];
}

/** The standing notes that booked the tax (its account against its expense) on items no round of
 * it opened, with what was booked since on the items they opened. */
function outsideNotes(loaded: Loaded, tax: RoundsTax): OutsideNote[] {
  const notes = new Map<string, { bani: bigint; items: Set<string>; entries: Set<string> }>();
  const add = (note: PostedEntry, item: string, opened: boolean, booked: PostedEntry[]) => {
    const found = notes.get(note.id) ?? { bani: 0n, items: new Set(), entries: new Set() };
    found.bani += booked.reduce((sum, entry) => sum + taxOn(entry, tax, new Set([item])), 0n);
    if (opened) found.items.add(item);
    for (const entry of booked) found.entries.add(entry.id);
    notes.set(note.id, found);
  };
  for (const item of loaded.openItems.values()) {
    if (root(item.controlAccount) !== tax.account || item.origin?.treatmentId === tax.treatmentId)
      continue;
    const booked = [...new Set(item.history ?? [])]
      .map((id) => entryOf(loaded, tax, id))
      .filter((entry) => bookedTax(entry, tax) && entry.journalCode !== 'DESCHIDERE');
    const origin = booked.find((entry) => entry.id === item.originEntryId);
    if (origin) add(origin, item.id, true, booked);
    else {
      const reversed = new Set(booked.flatMap((entry) => entry.reverses ?? []));
      for (const entry of booked)
        if (!entry.reverses && !reversed.has(entry.id)) add(entry, item.id, false, [entry]);
    }
  }
  return [...notes]
    .filter(([, { bani }]) => bani !== 0n)
    .map(([id, { entries, ...note }]) => ({
      ...note,
      entry: entryOf(loaded, tax, id),
      entries: [...entries],
    }))
    .sort((x, y) => x.entry.number - y.entry.number);
}

function entryOf(loaded: Loaded, tax: RoundsTax, id: string) {
  const entry = loaded.entries.get(id);
  if (!entry) throw new Error(`Entry ${id} of the tax on ${tax.account} was not read.`);
  return entry;
}

/** Whether an entry booked the tax: one that carries its expense, so no payment. */
const bookedTax = (entry: PostedEntry, tax: RoundsTax) =>
  entry.lines.some((line) => root(line.account) === tax.counter);

/** The tax an entry booked on these items: credits less debits of the lines on them. */
function taxOn(entry: PostedEntry, tax: RoundsTax, items: ReadonlySet<string>): bigint {
  if (!bookedTax(entry, tax)) return 0n;
  return entry.lines
    .filter((line) => line.openItem && items.has(line.openItem))
    .reduce((sum, line) => sum + (line.side === 'C' ? line.bani : -line.bani), 0n);
}

/** What the books hold as a period's tax. */
export interface PeriodTax {
  /** Its items, in the order of the rounds, then those of the notes said to be of the period. */
  items: OpenItemState[];
  /** What the rounds and the notes of the period booked: a reversal takes back what it reverses. */
  booked: bigint;
  /** The entries that booked it. */
  entries: string[];
}

/** The period each note is of, as a person said (`tax.correction`): null for none of them. A note
 * nobody could place yet (`unknown`) is not in it. */
export type StatedPeriods = ReadonlyMap<string, string | null>;

export const statedPeriod = (answer: TaxCorrectionAnswer) =>
  'period' in answer ? answer.period : 'none' in answer ? null : undefined;

/** The latest cited answer about each note. */
export function statedPeriods(loaded: Loaded, tax: RoundsTax): StatedPeriods {
  const records = [...loaded.answers.values()]
    .filter(
      (record) =>
        record.kind === 'tax.correction' &&
        (record.params as { tax?: string } | null)?.tax === tax.tax,
    )
    .sort((a, b) => (`${a.answeredAt}|${a.answerId}` < `${b.answeredAt}|${b.answerId}` ? -1 : 1));
  const stated = new Map<string, string | null>();
  for (const record of records) {
    const parsed = questionKinds['tax.correction'].answer({ tax: tax.tax }).safeParse(record.value);
    if (!parsed.success) continue;
    const period = statedPeriod(parsed.data as TaxCorrectionAnswer);
    if (period === undefined) stated.delete(record.subject.id);
    else stated.set(record.subject.id, period);
  }
  return stated;
}

/** The periods a note may be said to correct: those with a computation on the tax's items, and
 * `known` (the one computed now, and computations that booked nothing). */
export const offeredPeriods = (
  loaded: Loaded,
  tax: RoundsTax,
  known: readonly string[],
): string[] => {
  const computed = [...loaded.openItems.values()].flatMap((item) =>
    item.origin?.treatmentId === tax.treatmentId
      ? (/^[a-z]+:(\d{4}(?:-Q\d)?):\d+$/.exec(item.origin.subject)?.[1] ?? [])
      : [],
  );
  return [...new Set([...computed, ...known])].sort();
};

export function periodTax(
  loaded: Loaded,
  tax: RoundsTax,
  period: string,
  stated: StatedPeriods,
): PeriodTax {
  const rounds = roundItems(loaded, tax, period);
  const ids = new Set(rounds.map((item) => item.id));
  const entries: string[] = [];
  let booked = 0n;
  for (const id of new Set(rounds.flatMap((item) => item.history ?? []))) {
    const entry = entryOf(loaded, tax, id);
    if (!bookedTax(entry, tax)) continue;
    booked += taxOn(entry, tax, ids);
    entries.push(id);
  }
  const own = outsideNotes(loaded, tax).filter(({ entry }) => stated.get(entry.id) === period);
  const opened = new Set(own.flatMap((note) => [...note.items]));
  return {
    items: [...rounds, ...[...loaded.openItems.values()].filter((item) => opened.has(item.id))],
    booked: booked + notesTotal(own),
    entries: [...new Set([...entries, ...own.flatMap((note) => note.entries)])],
  };
}

/** The notes dated in a range whose period nobody said. */
export const unstatedNotes = (
  loaded: Loaded,
  tax: RoundsTax,
  stated: StatedPeriods,
  range: { from: LocalDate; to?: LocalDate },
) =>
  outsideNotes(loaded, tax).filter(
    ({ entry }) =>
      !stated.has(entry.id) &&
      entry.date >= range.from &&
      (range.to === undefined || entry.date <= range.to),
  );

/** The notes dated in a range that a person said are of no period computed: no computation and no
 * D100 counts them. */
export const leftOutNotes = (
  loaded: Loaded,
  tax: RoundsTax,
  stated: StatedPeriods,
  offered: readonly string[],
  range: { from: LocalDate; to?: LocalDate },
) =>
  outsideNotes(loaded, tax).filter(({ entry }) => {
    const period = stated.get(entry.id);
    return (
      period !== undefined &&
      (period === null || !offered.includes(period)) &&
      entry.date >= range.from &&
      (range.to === undefined || entry.date <= range.to)
    );
  });

/** Names the notes a computation leaves out. */
export const leftOutIssues = (tax: RoundsTax, notes: readonly OutsideNote[]): Issue[] =>
  notes.length
    ? [
        {
          code: 'TAX_NOTES_LEFT_OUT',
          severity: 'info',
          message: `Calculul nu cuprinde impozitul înregistrat în contul ${tax.account} prin notele ${noteNames(notes)}.`,
        },
      ]
    : [];

export const notesTotal = (notes: readonly OutsideNote[]) =>
  notes.reduce((sum, note) => sum + note.bani, 0n);
export const noteNames = (notes: readonly OutsideNote[]) =>
  notes
    .map(({ entry, bani }) => `nr. ${entry.number} din ${entry.date} (${lei(bani)} lei)`)
    .join(', ');

/** The question of which period a note is of, among those `offeredPeriods` gives. */
export const noteQuestion = (tax: RoundsTax, note: OutsideNote, offered: readonly string[]) => ({
  kind: 'tax.correction' as const,
  subject: { kind: 'entry' as const, id: note.entry.id },
  params: {
    tax: tax.tax,
    number: note.entry.number,
    date: note.entry.date,
    amount: lei(note.bani),
    periods: [...offered],
  },
});

/** Asks the accountant which period each note is of. */
export const noteQuestions = (
  tax: RoundsTax,
  notes: readonly OutsideNote[],
  offered: readonly string[],
): Issue[] =>
  notes.map((note) =>
    questionIssue(
      'TAX_CORRECTION',
      `Pentru contabil: nota ${noteNames([note])} a înregistrat impozit în contul ${tax.account} în afara calculelor aplicației, iar din ea nu reiese perioada. Precizați ce perioadă corectează (${offered.join(', ')}) sau că nu corectează niciuna dintre ele; până atunci nu se înregistrează nicio diferență.`,
      noteQuestion(tax, note, offered),
    ),
  );

/** The read of what a year's closing booked on 121, tagged with the year (`resultTag`). */
export const closingRead = { prefixes: ['121'] };

/** The turnover a closing by hand is read from: classes 6 and 7 over the year, and in December
 * with its closing notes and without them. */
export const closingQueries = (year: number) => {
  const prefixes = ['6', '7'];
  const to = `${year}-12-31` as LocalDate;
  const december = { prefixes, from: `${year}-12-01` as LocalDate, to };
  return {
    year: { prefixes, from: `${year}-01-01` as LocalDate, to },
    december,
    decemberOpen: { ...december, beforeClosing: true },
  } satisfies Record<string, TurnoverQuery>;
};

/**
 * Whether a year's result was closed: its closing entry (`year.closeResult`) stands; or it was
 * closed by hand (`byHand`, once `closingQueries` were read): December has closing notes, and
 * every account of classes 6 and 7 is at zero over the year. Closings of earlier months alone
 * leave the year open: the taxes read their accounts as before them (`beforeClosing`).
 */
export function yearClosed(loaded: Loaded, year: number, byHand: boolean): boolean {
  const tagged = (loaded.itemLines.get(itemLinesKey(closingRead)) ?? []).filter(
    (row) => row.item === resultTag(`${year}-12-31`) && row.account.startsWith('121'),
  );
  if (tagged.reduce((sum, row) => sum + row.credit - row.debit, 0n) !== 0n) return true;
  if (!byHand) return false;
  const queries = closingQueries(year);
  const rows = (query: TurnoverQuery) => loaded.turnover.get(turnoverKey(query)) ?? [];
  if (rows(queries.year).some((row) => row.credit !== row.debit)) return false;
  const december = rows(queries.december);
  const open = new Map(rows(queries.decemberOpen).map((row) => [row.account, row]));
  const closedTo121 = december.some((row) => {
    const own = open.get(row.account);
    return row.debit !== (own?.debit ?? 0n) || row.credit !== (own?.credit ?? 0n);
  });
  // A result of zero closed in one note does not touch 121: the expenses are the revenue exactly.
  const moved = (prefix: string, side: 'debit' | 'credit') =>
    december
      .filter((row) => row.account.startsWith(prefix))
      .reduce((sum, row) => sum + row[side], 0n);
  const revenue = moved('7', 'debit');
  return closedTo121 || (revenue !== 0n && revenue === moved('6', 'credit'));
}

/** The lines and the open item of a difference: `difference` positive is tax owed, negative tax
 * to take back. `items` are the period's items as they stand, in the order of the
 * rounds that opened them. */
export function differenceLines(input: {
  difference: bigint;
  /** The tax's account (4418, 4411) and its expense (698, 691). */
  account: string;
  counter: string;
  items: readonly OpenItemState[];
  /** The ref of the item it opens, and the item without its side. */
  ref: string;
  partyId: string;
  dueDate: Pick<OpenItemSpec, 'dueDate'>;
}): { lines: LineSpec[]; openItems: OpenItemSpec[] } {
  const { difference, account, counter, ref, partyId } = input;
  const owed = difference > 0n;
  const side = owed ? 'C' : 'D';
  const total = owed ? difference : -difference;
  let left = total;
  const own: LineSpec[] = [];
  // Less tax is taken from what the period still owes, more tax from what it has to recover, the
  // latest round's item first.
  for (const item of [...input.items].reverse()) {
    if (root(item.controlAccount) !== account || !left) continue;
    const outstanding = owed ? item.balanceBani : -item.balanceBani;
    if (outstanding <= 0n) continue;
    const bani = outstanding < left ? outstanding : left;
    own.push({
      account: item.controlAccount,
      side,
      bani,
      openItem: item.id,
      partyId: item.partyId,
    });
    left -= bani;
  }
  if (left) own.push({ account, side, bani: left, openItem: ref, partyId });
  const expense: LineSpec = { account: counter, side: owed ? 'D' : 'C', bani: total };
  return {
    lines: owed ? [expense, ...own] : [...own, expense],
    openItems: left
      ? [
          {
            ref,
            kind: 'tax.payable',
            controlAccount: account,
            partyId,
            currency: 'RON',
            normalSide: side,
            mayReverse: false,
            ...input.dueDate,
          },
        ]
      : [],
  };
}
