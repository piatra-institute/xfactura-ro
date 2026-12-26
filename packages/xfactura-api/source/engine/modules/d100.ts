import { and, eq, gte, lte } from 'drizzle-orm';
import { z } from 'zod';
import type { Party } from 'xfactura-core/einvoice';
import type { ReadSetEntry } from 'xfactura-core/kernel';
import {
  checkD100,
  d100Namespace,
  writeD100,
  d100WithheldCodes,
  type D100,
  type D100Obligation,
  type D100WithheldCode,
} from 'xfactura-core/ro/declarations/d100';
import type { TaxCorrectionAnswer } from 'xfactura-core/questions/kinds';
import { microQuarterRange } from 'xfactura-core/ro/treatments/micro-tax';
import {
  itemEntries,
  leftOutNotes,
  microRoundsTax,
  noteNames,
  noteQuestion,
  notesTotal,
  offeredPeriods,
  periodTax,
  profitRoundsTax,
  roundsRead,
  statedPeriod,
  unstatedNotes,
  type OutsideNote,
  type RoundsTax,
} from 'xfactura-core/ro/treatments/tax-rounds';
import { parseMoney } from 'xfactura-core/money';
import { addDays, type LocalDate } from 'xfactura-core/time';
import type { Withheld } from 'xfactura-core/ro/withholding';
import { counties } from 'xfactura-core/ro/geo';
import type { Transaction } from '../db/database';
import { companies, entries, lines, proposals, proposalVersions } from '../db/schema';
import { entryStands } from '../kernel/ledger';
import { loadState, mergeStates } from '../kernel/state';
import { sellerDetails } from './d300';
import { standing } from './questions';
import { returnFormats, type ReturnFormats } from 'xfactura-core/ro/declarations/formats';
import { verifiedFormat, type DeclarationKind, type DeclarationProblem } from './declarations';

export const d100Options = z
  .object({
    declarant: z
      .object({
        lastName: z.string().trim().min(1).max(75),
        firstName: z.string().trim().min(1).max(75),
        role: z.string().trim().min(1).max(50),
      })
      .strict(),
    phone: z.string().trim().min(1).max(15).optional(),
    email: z.string().trim().min(1).max(200).optional(),
    /** The fourth quarter's micro tax is due by 25 January (the structure) or 25 June (ANAF's
     * validator) of the next year: the company decides with its expert. */
    fourthQuarterDue: z.enum(['january', 'june']).optional(),
  })
  .strict();

/** Postings that stand of a treatment dated in a range, with the input and effect
 * they posted. */
async function posted(
  tx: Transaction,
  companyId: string,
  where: { treatmentId: string; from: string; to: string },
) {
  const rows = await tx
    .select({
      entryId: entries.id,
      date: entries.date,
      input: proposalVersions.input,
      effect: proposalVersions.effect,
    })
    .from(entries)
    .innerJoin(
      proposals,
      and(eq(proposals.companyId, entries.companyId), eq(proposals.id, entries.proposalId)),
    )
    .innerJoin(
      proposalVersions,
      and(
        eq(proposalVersions.companyId, entries.companyId),
        eq(proposalVersions.proposalId, entries.proposalId),
        eq(proposalVersions.version, entries.version),
      ),
    )
    .where(
      and(
        eq(entries.companyId, companyId),
        eq(proposals.treatmentId, where.treatmentId),
        gte(entries.date, where.from),
        lte(entries.date, where.to),
        // A reversed posting no longer counts; the subject's new booking does.
        entryStands('"acc_entries"'),
      ),
    );
  return rows.map((row) => ({
    entryId: row.entryId,
    date: row.date,
    input: JSON.parse(row.input) as Record<string, unknown>,
    effect: JSON.parse(row.effect ?? '{}') as {
      lines?: { account: string; side: 'D' | 'C'; bani: string }[];
      explanation?: { details?: Record<string, unknown> };
    },
  }));
}

type Posted = Awaited<ReturnType<typeof posted>>[number];

/** The tax a computation reached: what its details say when the period had something booked, or
 * the whole of what it booked. */
function computedTax(tax: RoundsTax, row: Posted): bigint {
  const details = row.effect.explanation?.details as
    { tax?: string; position?: { tax: { due: string } } } | undefined;
  if (details?.position) return BigInt(details.position.tax.due) * 100n;
  if (details?.tax) return parseMoney(details.tax, 'RON');
  return (row.effect.lines ?? [])
    .filter((line) => line.account.split('.')[0] === tax.counter)
    .reduce((sum, line) => sum + (line.side === 'D' ? 1n : -1n) * BigInt(line.bani), 0n);
}

/** The earlier quarters of the profit tax a computation counts from: one of them may have been
 * taxed by hand only. None for the micro tax, whose quarters stand alone. */
function regimeQuarters(last: Posted, quarter: string): string[] {
  const { position } = (last.effect.explanation?.details ?? {}) as {
    position?: { start: string };
  };
  if (!position) return [];
  const first = Math.ceil(Number(position.start.slice(5, 7)) / 3);
  return [1, 2, 3]
    .filter((index) => index >= first && index < Number(quarter.slice(6)))
    .map((index) => `${quarter.slice(0, 4)}-Q${index}`);
}

interface QuarterTax {
  bani: bigint;
  entries: string[];
  asked: OutsideNote[];
  /** The notes dated in the quarter whose period nobody said: this tax does not count them. */
  inside: OutsideNote[];
  leftOut: OutsideNote[];
  /** The periods an answer may name. */
  offered: string[];
}

/** The tax's items with the entries on them, and the period a person said each note is of: the
 * standing answer (`tax.correction`), none for a note nobody could place yet. */
export async function taxBooks(tx: Transaction, companyId: string, tax: RoundsTax) {
  const items = await loadState(tx, companyId, { openItems: [roundsRead(tax)] });
  const { loaded } = mergeStates(
    items,
    await loadState(tx, companyId, { entries: itemEntries(items.loaded, tax) }),
  );
  const stated = new Map<string, string | null>();
  for (const { entry } of unstatedNotes(loaded, tax, stated, always)) {
    const value = (
      await standing(tx, companyId, {
        kind: 'tax.correction',
        subject: { kind: 'entry', id: entry.id },
        params: { tax: tax.tax },
      })
    ).answered?.answer?.value;
    if (!value) continue;
    const period = statedPeriod(
      (typeof value === 'string' ? JSON.parse(value) : value) as TaxCorrectionAnswer,
    );
    if (period !== undefined) stated.set(entry.id, period);
  }
  return { loaded, stated };
}
const always = { from: '0001-01-01' as LocalDate };

/**
 * What the books hold as a quarter's tax: what its rounds and the notes a person said are of it
 * (`tax.correction`) booked together, and the entries that booked it; its payments are none of
 * them. Notes dated from the quarter's end on whose period nobody said count when they bring the
 * tax to the last computation; otherwise they are asked about, also when the rounds alone hold
 * that computation: a note may be the correction of a revenue recorded since. The notes of the
 * quarter itself nobody placed (`inside`), and those said to be of no computed period (`leftOut`),
 * are named.
 */
function quarterTax(
  { loaded, stated }: Awaited<ReturnType<typeof taxBooks>>,
  tax: RoundsTax,
  quarter: string,
  rounds: readonly Posted[],
): QuarterTax {
  const { from, to } = microQuarterRange(quarter);
  const { booked, entries } = periodTax(loaded, tax, quarter, stated);
  const last = rounds.reduce((a, b) => (Number(b.input.round) > Number(a.input.round) ? b : a));
  const notes = unstatedNotes(loaded, tax, stated, { from: to });
  const inside = unstatedNotes(loaded, tax, stated, { from, to: addDays(to, -1) });
  const offered = offeredPeriods(loaded, tax, [...regimeQuarters(last, quarter), quarter]);
  const leftOut = leftOutNotes(loaded, tax, stated, offered, { from });
  const missing = computedTax(tax, last) - booked;
  const right = notes.length > 0 && missing === notesTotal(notes);
  return {
    bani: right ? booked + missing : booked,
    entries: right ? [...new Set([...entries, ...notes.flatMap((note) => note.entries)])] : entries,
    asked: right ? [] : notes,
    inside,
    leftOut,
    offered,
  };
}

/** The quarters a note's date alone suggests: its own and the one before, whose tax is booked after
 * its end; and for the profit tax, the years those are of instead of a fourth quarter. */
function quartersNear(tax: RoundsTax, note: OutsideNote): string[] {
  const own =
    Number(note.entry.date.slice(0, 4)) * 4 +
    Math.ceil(Number(note.entry.date.slice(5, 7)) / 3) -
    1;
  return [own - 1, own].map((index) => {
    const [year, quarter] = [Math.floor(index / 4), (index % 4) + 1];
    return tax.tax === 'profit' && quarter === 4 ? `${year}` : `${year}-Q${quarter}`;
  });
}

/**
 * A quarter's tax without any computation: a person may have booked it by hand alone. The notes
 * said to be of the quarter are its tax; those dated from its start on whose period nobody said
 * are asked about, since one of them may be.
 */
function notedTax(
  { loaded, stated }: Awaited<ReturnType<typeof taxBooks>>,
  tax: RoundsTax,
  quarter: string,
): QuarterTax {
  const { from } = microQuarterRange(quarter);
  const { booked, entries } = periodTax(loaded, tax, quarter, stated);
  const asked = unstatedNotes(loaded, tax, stated, { from });
  return {
    bani: booked,
    entries,
    asked,
    inside: [],
    leftOut: leftOutNotes(loaded, tax, stated, [], { from }).filter(
      ({ entry }) => stated.get(entry.id) === null,
    ),
    offered: offeredPeriods(loaded, tax, [
      quarter,
      ...asked.flatMap((note) => quartersNear(tax, note)),
    ]),
  };
}

/** A person's note on a tax computed in rounds, and the question of its period. */
export interface UnstatedTaxNote {
  tax: RoundsTax;
  note: OutsideNote;
  question: ReturnType<typeof noteQuestion>;
}

/** The notes on the micro and the profit tax whose period nobody said, each once: those a
 * quarter's D100 waits for, those dated in a computed quarter, which its tax leaves out, and those
 * no computed quarter reaches. */
export async function unstatedTaxNotes(
  tx: Transaction,
  companyId: string,
): Promise<UnstatedTaxNote[]> {
  const found = new Map<string, UnstatedTaxNote>();
  for (const tax of [microRoundsTax, profitRoundsTax]) {
    const books = await taxBooks(tx, companyId, tax);
    const unstated = unstatedNotes(books.loaded, tax, books.stated, always);
    if (!unstated.length) continue;
    const quarters = new Map<string, Posted[]>();
    for (const row of await posted(tx, companyId, {
      treatmentId: tax.treatmentId,
      from: always.from,
      to: '9999-12-31',
    })) {
      const quarter = String(tax.tax === 'micro' ? row.input.quarter : row.input.period);
      if (/-Q[1-4]$/.test(quarter)) quarters.set(quarter, [...(quarters.get(quarter) ?? []), row]);
    }
    const held = [...quarters].map(([quarter, rounds]) => quarterTax(books, tax, quarter, rounds));
    const offered = [...new Set(held.flatMap((item) => item.offered))].sort();
    // A note that brings a quarter to its last computation is that quarter's: nothing to ask.
    const settled = new Set(held.flatMap((item) => item.entries));
    for (const note of [
      ...held.flatMap((item) => [...item.asked, ...item.inside]),
      ...unstated.filter((note) => !settled.has(note.entry.id)),
    ])
      if (!found.has(note.entry.id))
        found.set(note.entry.id, {
          tax,
          note,
          question: noteQuestion(
            tax,
            note,
            offeredPeriods(books.loaded, tax, [...offered, ...quartersNear(tax, note)]),
          ),
        });
  }
  return [...found.values()];
}

/** The obligations of a month from the books: the quarter's micro or profit tax in its last month,
 * and the dividend and interest tax withheld in the month. */
async function obligationsOf(tx: Transaction, companyId: string, month: string) {
  const [year, number] = [Number(month.slice(0, 4)), Number(month.slice(5, 7))];
  const end = `${month}-31`;
  const quarter = `${year}-Q${Math.ceil(number / 3)}`;
  const micro =
    number % 3 === 0
      ? (
          await posted(tx, companyId, {
            treatmentId: 'tax.micro',
            from: `${month}-01`,
            to: '9999-12-31',
          })
        ).filter((row) => row.input.quarter === quarter)
      : [];
  const dividends = await posted(tx, companyId, {
    treatmentId: 'dividends.withhold',
    from: `${month}-01`,
    to: end,
  });
  const interest = await posted(tx, companyId, {
    treatmentId: 'loans.withhold',
    from: `${month}-01`,
    to: end,
  });
  // Rent paid to individuals and non-residents' income (O1); intellectual property is D112's.
  const others = [
    ...(await posted(tx, companyId, {
      treatmentId: 'payees.withhold',
      from: `${month}-01`,
      to: end,
    })),
    ...(await posted(tx, companyId, {
      treatmentId: 'nonresidents.withhold',
      from: `${month}-01`,
      to: end,
    })),
  ];
  // The profit tax of quarters I–III, posted from the quarter's end within the year (memoranda
  // when nothing was due).
  const profit =
    number % 3 === 0 && number < 12
      ? (
          await posted(tx, companyId, {
            treatmentId: 'tax.profit',
            from: `${month}-01`,
            to: `${year}-12-31`,
          })
        ).filter((row) => row.input.period === quarter && !row.input.rectification)
      : [];
  // What the quarter's rounds, and a person's notes on the tax, booked together (nothing for a
  // memorandum).
  const held = async (tax: RoundsTax, rounds: readonly Posted[]): Promise<QuarterTax> =>
    rounds.length
      ? quarterTax(await taxBooks(tx, companyId, tax), tax, quarter, rounds)
      : notedTax(await taxBooks(tx, companyId, tax), tax, quarter);
  const none: QuarterTax = {
    bani: 0n,
    entries: [],
    asked: [],
    inside: [],
    leftOut: [],
    offered: [],
  };
  // Quarterly taxes are declared in the quarter's last month; the profit tax's fourth is the year's.
  const booked = {
    micro: number % 3 === 0 ? await held(microRoundsTax, micro) : none,
    profit: number % 3 === 0 && number < 12 ? await held(profitRoundsTax, profit) : none,
  };
  // The tax each withholding booked on 446.
  const taxes = new Map<string, bigint>();
  for (const row of [...dividends, ...interest]) {
    const [line] = await tx
      .select({ bani: lines.bani })
      .from(lines)
      .where(
        and(
          eq(lines.companyId, companyId),
          eq(lines.entryId, row.entryId),
          eq(lines.account, '446'),
        ),
      );
    taxes.set(row.entryId, line?.bani ?? 0n);
  }
  return { micro, dividends, interest, others, profit, booked, taxes };
}

/**
 * The declaration of obligations to the state budget (D100) for a month, from the books: the
 * micro-enterprise tax posted for the quarter, in its last month, the dividend tax withheld in
 * the month, for individuals (604) and companies (150), with, in December, the tax on dividends
 * left unpaid at year end, the tax withheld on interest paid to individuals (605), on rent paid to
 * individuals (628) and on non-residents' income (631–634, 636).
 */
export function d100Declaration(formats: ReturnFormats = returnFormats): DeclarationKind {
  return {
    kind: 'D100',
    description: 'Declarație privind obligațiile de plată la bugetul de stat (D100)',
    tax: null,
    period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
    format: (month) =>
      verifiedFormat(
        formats,
        'D100',
        month,
        () =>
          `D100 ${d100Namespace({ year: Number(month.slice(0, 4)), month: Number(month.slice(5, 7)) })}`,
      ),
    options: d100Options,
    async inputs(tx, companyId, month) {
      const { micro, dividends, interest, others, profit, booked } = await obligationsOf(
        tx,
        companyId,
        month,
      );
      const posted = [...micro, ...dividends, ...interest, ...others, ...profit];
      const { readSet } = await loadState(tx, companyId, {
        entries: [
          ...new Set([
            ...posted.map((row) => row.entryId),
            ...booked.micro.entries,
            ...booked.profit.entries,
          ]),
        ],
      });
      const seller = await sellerDetails(tx, companyId);
      const inputs: ReadSetEntry[] = [
        ...readSet,
        ...(seller ? [{ kind: 'party' as const, id: seller.partyId, version: seller.hash }] : []),
      ];
      return inputs;
    },
    async prepare(tx, companyId, month, raw) {
      const options = d100Options.parse(raw);
      const problems: DeclarationProblem[] = [];
      const inputs = await this.inputs(tx, companyId, month);
      const { micro, dividends, interest, others, profit, booked, taxes } = await obligationsOf(
        tx,
        companyId,
        month,
      );
      const seller = await sellerDetails(tx, companyId);
      if (!seller)
        problems.push({
          code: 'SELLER_DETAILS',
          message: 'Înregistrați datele de identificare ale companiei.',
        });
      for (const [tax, rounds, { asked, offered }] of [
        [microRoundsTax, micro, booked.micro],
        [profitRoundsTax, profit, booked.profit],
      ] as const)
        if (asked.length)
          problems.push({
            code: 'D100_CORRECTION',
            message: rounds.length
              ? `Pentru contabil: notele ${noteNames(asked)} au înregistrat impozit în contul ${tax.account} în afara calculelor aplicației, iar cu ele impozitul din registre diferă de ultimul calcul al trimestrului. Precizați întâi ce perioadă corectează fiecare.`
              : `Pentru contabil: notele ${noteNames(asked)} au înregistrat impozit în contul ${tax.account} în afara calculelor aplicației, iar pentru trimestrul încheiat în ${month} aplicația nu are niciun calcul (${tax.treatmentId}). Precizați întâi cărei perioade îi aparține impozitul din fiecare notă (întrebarea tax.correction): dacă aparține acestui trimestru, suma intră în declarație; dacă nu, rămâne în afara ei.`,
            details: { questions: asked.map((note) => noteQuestion(tax, note, offered)) },
          });
      // Notes on the tax not declared here: said to be of no computed period, or dated in the
      // quarter with their period unsaid.
      const leftOut = [booked.micro, booked.profit].flatMap((tax) => [
        ...tax.inside,
        ...tax.leftOut,
      ]);
      const december = month.endsWith('-12');
      const obligations: D100Obligation[] = [];
      if (micro.length || booked.micro.entries.length) {
        // The tax as posted (698 = 4418): what the quarter's rounds of `tax.micro` booked
        // together, in whole lei; zero when a later round took it all back.
        const tax = booked.micro.bani;
        if (tax < 0n || tax % 100n)
          problems.push({
            code: 'D100_MICRO',
            message:
              'Impozitul pe microîntreprinderi înregistrat este negativ sau are subdiviziuni de leu.',
          });
        if (december && !options.fourthQuarterDue)
          problems.push({
            code: 'D100_DUE',
            message:
              'Precizați termenul impozitului pe trimestrul IV (25 ianuarie, după structură, sau 25 iunie, după validatorul ANAF).',
          });
        obligations.push({
          kind: 'micro',
          tax: Number(tax / 100n),
          ...(december && options.fourthQuarterDue
            ? { fourthQuarterDue: options.fourthQuarterDue }
            : {}),
        });
      }
      // The profit tax of the quarter (103): what its computations booked, in whole lei.
      if (profit.length || booked.profit.entries.length) {
        const tax = booked.profit.bani;
        if (tax < 0n || tax % 100n)
          problems.push({
            code: 'D100_PROFIT',
            message:
              'Impozitul pe profit înregistrat pentru trimestru este negativ sau are subdiviziuni de leu.',
          });
        obligations.push({ kind: 'profit', tax: Number(tax / 100n) });
      }
      for (const beneficiary of ['individual', 'company'] as const) {
        const own = dividends.filter(
          (row) => row.effect.explanation?.details?.beneficiary === beneficiary,
        );
        if (!own.length) continue;
        const sum = (unpaid: boolean) =>
          own
            .filter((row) => Boolean(row.input.unpaidAtYearEnd) === unpaid)
            .reduce((total, row) => total + taxes.get(row.entryId)!, 0n);
        const withheld = sum(false);
        const unpaid = sum(true);
        if (withheld % 100n || unpaid % 100n)
          problems.push({
            code: 'D100_BANI',
            message: 'Impozitul pe dividende are subdiviziuni de leu.',
          });
        obligations.push({
          kind: 'dividends',
          beneficiary,
          withheld: Number(withheld / 100n),
          ...(unpaid ? { unpaidAtYearEnd: Number(unpaid / 100n) } : {}),
        });
      }
      // The tax withheld on interest paid to individuals in the month (605).
      if (interest.length) {
        const withheld = interest.reduce((total, row) => total + taxes.get(row.entryId)!, 0n);
        if (withheld % 100n)
          problems.push({
            code: 'D100_BANI',
            message: 'Impozitul pe dobânzi are subdiviziuni de leu.',
          });
        obligations.push({ kind: 'interest', withheld: Number(withheld / 100n) });
      }
      // The other taxes withheld at source, by their code: what each posting withheld.
      const byCode = new Map<D100WithheldCode, bigint>();
      for (const row of others) {
        const record = row.effect.explanation?.details?.withholding as Withheld | undefined;
        if (!record || BigInt(record.tax) === 0n) continue;
        if (!(d100WithheldCodes as readonly string[]).includes(record.type)) continue;
        const code = record.type as D100WithheldCode;
        byCode.set(code, (byCode.get(code) ?? 0n) + BigInt(record.tax));
      }
      for (const code of d100WithheldCodes) {
        const tax = byCode.get(code);
        if (tax === undefined) continue;
        if (tax % 100n)
          problems.push({
            code: 'D100_BANI',
            message: `Impozitul reținut la sursă (${code}) are subdiviziuni de leu.`,
          });
        obligations.push({ kind: 'withheld', code, withheld: Number(tax / 100n) });
      }
      if (!obligations.length && !booked.micro.asked.length && !booked.profit.asked.length)
        problems.push({
          code: 'D100_NOTHING',
          message: `Nicio obligație de declarat pentru ${month}.`,
        });
      if (problems.length || !seller) return { xml: '', inputs, problems, summary: null };

      const details = JSON.parse(seller.details) as Party;
      const [company] = await tx.select().from(companies).where(eq(companies.id, companyId));
      const address = details.address;
      const model: D100 = {
        period: { year: Number(month.slice(0, 4)), month: Number(month.slice(5, 7)) },
        afterReserveCancellation: false,
        dissolution: false,
        declarant: options.declarant,
        payer: {
          cui: company!.cui,
          name: details.name,
          address: [
            ...address.lines,
            address.city,
            address.subdivision ? counties[address.subdivision] : undefined,
          ]
            .filter(Boolean)
            .join(', '),
          ...(options.phone ? { phone: options.phone } : {}),
          ...(options.email ? { email: options.email } : {}),
        },
        obligations,
      };
      problems.push(
        ...checkD100(model)
          .filter((check) => check.severity === 'error')
          .map(({ code, message }) => ({ code, message })),
      );
      return {
        xml: problems.length ? '' : writeD100(model),
        inputs,
        problems,
        summary: {
          month,
          obligations: obligations.map((item) =>
            item.kind === 'other' || item.kind === 'withheld' ? item.code : item.kind,
          ),
          ...(leftOut.length ? { taxNotesLeftOut: noteNames(leftOut) } : {}),
        },
      };
    },
  };
}
