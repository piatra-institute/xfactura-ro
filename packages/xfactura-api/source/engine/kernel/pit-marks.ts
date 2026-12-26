import { and, asc, desc, eq, inArray, lte, or, sql } from 'drizzle-orm';
import { hashOf } from 'xfactura-core/hash';
import type { ReadSetEntry } from 'xfactura-core/kernel';
import { parseMoney } from 'xfactura-core/money';
import {
  questionKinds,
  normalizePlate,
  type VehicleUseAnswer,
} from 'xfactura-core/questions/kinds';
import {
  holderDetails,
  isTreasury,
  type HolderDetails,
  type LedgerEntry,
  type LedgerLine,
  type LineMark,
  type OwnerPurpose,
  type PitAssetAnswer,
  type PitCarAnswer,
  type PitOriginAnswer,
  type PitPaymentAnswer,
  type PitVehicleAnswer,
} from 'xfactura-core/ro/pit';
import {
  commonVehicleCost,
  namesAnotherVehicle,
  suggestsVehicleCost,
  vehicleUseOn,
} from 'xfactura-core/ro/vehicles';
import type { Transaction } from '../db/database';
import {
  assets,
  bankMovements,
  documents,
  entries,
  proposals,
  proposalVersions,
  questionAnswers,
  questions,
} from '../db/schema';

/*
 * What the books of a PFA, II or IF know about a posted line beyond its account: the vehicle its
 * proposal named, the use people stated for that vehicle, and what they said about the entry
 * itself or all the costs like it (`pit.vehicle`, `pit.payment`). The register of receipts and payments and the fiscal
 * register read the same marks, so they never disagree.
 */

const chunks = <T>(values: readonly T[], size = 500) =>
  Array.from({ length: Math.ceil(values.length / size) }, (_, index) =>
    values.slice(index * size, (index + 1) * size),
  );

/** What people said about booked entries and vehicles. */
export interface PitAnswers {
  /** Each vehicle's answers in the order given, every version: an earlier use still holds for
   * its dates. */
  uses: Map<string, VehicleUseAnswer[]>;
  vehicle: Map<string, PitVehicleAnswer>;
  /** What was said of all the costs that look like a vehicle's, every version: each holds from
   * its own day. */
  costs: PitVehicleAnswer[];
  /** With the accounts the question was about: the answer says nothing of the entry's others. */
  payment: Map<string, PitPaymentAnswer & { accounts: string[] }>;
  asset: Map<string, PitAssetAnswer>;
  /** What was said of a year's purchases, every version: each holds up to its own day, for the
   * entries its question showed (their posting numbers). */
  yearAssets: Map<string, (PitAssetAnswer & { shown: number[] })[]>;
  /** Who used each vehicle, every version, in the order given. */
  cars: Map<string, PitCarAnswer[]>;
  /** Where each fixed asset came from, by its id. */
  origins: Map<string, PitOriginAnswer['origin']>;
}

const answerKinds = [
  'vehicle.use',
  'pit.vehicle',
  'pit.payment',
  'pit.asset',
  'pit.car',
  'pit.origin',
];

export async function pitAnswers(tx: Transaction, companyId: string): Promise<PitAnswers> {
  const rows = await tx
    .select({
      kind: questions.kind,
      about: questions.subjectKind,
      subject: questions.subjectId,
      params: questions.params,
      value: questionAnswers.value,
    })
    .from(questionAnswers)
    .innerJoin(
      questions,
      and(
        eq(questions.companyId, questionAnswers.companyId),
        eq(questions.id, questionAnswers.questionId),
      ),
    )
    .where(and(eq(questionAnswers.companyId, companyId), inArray(questions.kind, answerKinds)))
    .orderBy(
      sql`coalesce(${questionAnswers.engineAt}, 0)`,
      asc(questionAnswers.questionId),
      asc(questionAnswers.seq),
    );
  const answers: PitAnswers = {
    uses: new Map(),
    vehicle: new Map(),
    costs: [],
    payment: new Map(),
    asset: new Map(),
    yearAssets: new Map(),
    cars: new Map(),
    origins: new Map(),
  };
  const append = <T>(map: Map<string, T[]>, key: string, value: T) =>
    void map.set(key, [...(map.get(key) ?? []), value]);
  for (const row of rows) {
    const value = JSON.parse(row.value) as unknown;
    if (row.kind === 'vehicle.use') {
      const parsed = questionKinds['vehicle.use'].answer({}).safeParse(value);
      if (!parsed.success) continue;
      append(answers.uses, normalizePlate(row.subject), parsed.data);
    } else if (row.kind === 'pit.vehicle') {
      if (row.about === 'company') answers.costs.push(value as PitVehicleAnswer);
      else answers.vehicle.set(row.subject, value as PitVehicleAnswer);
    } else if (row.kind === 'pit.payment') {
      const { account } = JSON.parse(row.params) as { account: string };
      answers.payment.set(row.subject, {
        ...(value as PitPaymentAnswer),
        accounts: account.split(', '),
      });
    } else if (row.kind === 'pit.car')
      append(answers.cars, normalizePlate(row.subject), value as PitCarAnswer);
    else if (row.kind === 'pit.origin')
      answers.origins.set(row.subject, (value as PitOriginAnswer).origin);
    else if (row.about === 'year') {
      const { shown = [] } = JSON.parse(row.params) as { shown?: number[] };
      append(answers.yearAssets, row.subject, { ...(value as PitAssetAnswer), shown });
    } else answers.asset.set(row.subject, value as PitAssetAnswer);
  }
  return answers;
}

/** The holder of a PFA or II as last stated (`pit.holder`), or null. */
export async function holderOf(tx: Transaction, companyId: string): Promise<HolderDetails | null> {
  const [row] = await tx
    .select({ value: questionAnswers.value })
    .from(questionAnswers)
    .innerJoin(
      questions,
      and(
        eq(questions.companyId, questionAnswers.companyId),
        eq(questions.id, questionAnswers.questionId),
      ),
    )
    .where(and(eq(questionAnswers.companyId, companyId), eq(questions.kind, 'pit.holder')))
    .orderBy(
      desc(sql`coalesce(${questionAnswers.engineAt}, 0)`),
      desc(questionAnswers.questionId),
      desc(questionAnswers.seq),
    )
    .limit(1);
  return row ? holderDetails.parse(JSON.parse(row.value)) : null;
}

/** What people stated that the income tax return of a year is computed from: an answer given
 * after it was prepared, or other data of the holder, makes it stale. Only what reaches the year
 * or an earlier one (whose losses it carries) counts: an answer about an entry or an asset of a
 * later year, or that starts later, changes nothing in it. */
export async function pitInputs(
  tx: Transaction,
  companyId: string,
  income: string,
): Promise<ReadSetEntry[]> {
  const answers = await pitAnswers(tx, companyId);
  const end = `${income}-12-31`;
  const reached = new Set<string>();
  for (const part of chunks([
    ...new Set([...answers.vehicle.keys(), ...answers.payment.keys(), ...answers.asset.keys()]),
  ]))
    for (const row of await tx
      .select({ id: entries.id })
      .from(entries)
      .where(
        and(eq(entries.companyId, companyId), inArray(entries.id, part), lte(entries.date, end)),
      ))
      reached.add(row.id);
  for (const part of chunks([...answers.origins.keys()]))
    for (const row of await tx
      .select({ id: assets.id })
      .from(assets)
      .where(
        and(
          eq(assets.companyId, companyId),
          inArray(assets.id, part),
          lte(assets.commissionedOn, end),
        ),
      ))
      reached.add(row.id);
  const sorted = <T>(map: ReadonlyMap<string, T>, keep: (key: string) => boolean) =>
    [...map].filter(([key]) => keep(key)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const about = <T>(map: ReadonlyMap<string, T>) => sorted(map, (id) => reached.has(id));
  const started = <T extends { from?: string }>(given: readonly T[]) =>
    given.filter((answer) => answer.from === undefined || answer.from <= end);
  const dated = <T extends { from?: string }>(map: ReadonlyMap<string, readonly T[]>) =>
    sorted(map, () => true).flatMap(([plate, given]) => {
      const held = started(given);
      return held.length ? [[plate, held] as const] : [];
    });
  return [
    {
      kind: 'profile',
      id: 'pit-answers',
      version: hashOf({
        uses: dated(answers.uses),
        cars: dated(answers.cars),
        costs: started(answers.costs),
        vehicle: about(answers.vehicle),
        payment: about(answers.payment),
        asset: about(answers.asset),
        origins: about(answers.origins),
        yearAssets: sorted(answers.yearAssets, (year) => year <= income),
      }),
    },
    { kind: 'profile', id: 'pit-holder', version: hashOf(await holderOf(tx, companyId)) },
  ];
}

/** What was last said, for a date, of all the costs that look like a vehicle's. */
export const costsAnswer = (given: readonly PitVehicleAnswer[], date: string) =>
  given
    .filter((answer) => answer.from !== undefined && answer.from <= date)
    .reduce<PitVehicleAnswer | undefined>(
      (held, answer) => (held && held.from! > answer.from! ? held : answer),
      undefined,
    );

/** What was last said of a year's purchases, up to a day that covers this one's, by an answer
 * whose question showed it: one booked since is not covered, whatever its date. */
export const yearAssetAnswer = (
  answers: PitAnswers,
  { date, seq }: Pick<LedgerEntry, 'date' | 'seq'>,
) =>
  (answers.yearAssets.get(date.slice(0, 4)) ?? [])
    .filter(
      (answer) => answer.until !== undefined && date <= answer.until && answer.shown.includes(seq),
    )
    .at(-1);

/** The part of an input that names accounts and vehicles, or what was paid for the holder. */
type Recognition = {
  account?: string;
  vehicle?: string;
  allocations?: { account: string; vehicle?: string }[];
  opens?: { account: string; purpose?: OwnerPurpose }[];
};

/** The plate each of an entry's lines was recognized with: a treatment books its parts in order,
 * one line each, so a part is the first line on its account no earlier part took. */
function namedVehicles(input: Recognition, lines: readonly LedgerLine[]): Map<number, string> {
  const named = new Map<number, string>();
  if (!input.allocations) {
    if (input.vehicle)
      for (const line of lines)
        if (line.account === input.account) named.set(line.lineNo, normalizePlate(input.vehicle));
    return named;
  }
  const taken = new Set<number>();
  for (const part of input.allocations) {
    const line = lines.find((item) => item.account === part.account && !taken.has(item.lineNo));
    if (!line) continue;
    taken.add(line.lineNo);
    if (part.vehicle) named.set(line.lineNo, normalizePlate(part.vehicle));
  }
  return named;
}

/** The lines that paid the holder's own contributions or income tax: a settlement books what it
 * opens in order, one line each, so the last lines on 4551 are the ones it opened. */
function ownerLines(input: Recognition, lines: readonly LedgerLine[]): Set<number> {
  const opened = (input.opens ?? []).filter((open) => open.account === '4551');
  const own = lines.filter((line) => line.account === '4551').slice(-opened.length || lines.length);
  return new Set(
    opened.flatMap((open, index) => (open.purpose && own[index] ? [own[index].lineNo] : [])),
  );
}

/** The natures a person's answer about a payment gives its lines; a payment of the business
 * keeps the nature of its account. */
const paidNature = {
  own_contributions: 'excluded.owner_taxes',
  own_income_tax: 'excluded.owner_taxes',
  penalty: 'excluded.fines',
  business_tax: undefined,
} as const;

/** The entries with their lines marked. */
export async function markEntries(
  tx: Transaction,
  companyId: string,
  found: LedgerEntry[],
): Promise<LedgerEntry[]> {
  if (!found.length) return found;
  const recognitions = new Map<string, Recognition>();
  for (const part of chunks(found.map((entry) => entry.id)))
    for (const row of await tx
      .select({ id: entries.id, input: proposalVersions.input })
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
          inArray(entries.id, part),
          or(
            and(
              inArray(proposals.treatmentId, ['invoices.recognize', 'receipts.recognize']),
              sql`instr(${proposalVersions.input}, '"vehicle"') > 0`,
            ),
            and(
              inArray(proposals.treatmentId, ['bank.settle', 'cash.record']),
              sql`instr(${proposalVersions.input}, '"purpose"') > 0`,
            ),
          ),
        ),
      ))
      recognitions.set(row.id, JSON.parse(row.input) as Recognition);
  const answers = await pitAnswers(tx, companyId);
  const texts = await entryTexts(
    tx,
    companyId,
    found.filter(
      (entry) =>
        answers.vehicle.get(entry.id)?.vehicle ||
        costsAnswer(answers.costs, entry.date) !== undefined,
    ),
  );
  return found.map((entry) => {
    const input = recognitions.get(entry.id);
    const vehicle = answers.vehicle.get(entry.id)?.vehicle;
    const paid = answers.payment.get(entry.id);
    // What was said of the entry itself comes first; a text that names another vehicle leaves it
    // to be asked about alone.
    const { texts: said = [], aside = [], toTreasury = false } = texts.get(entry.id) ?? {};
    const common = answers.vehicle.has(entry.id)
      ? undefined
      : costsAnswer(answers.costs, entry.date);
    const costs = common?.vehicle && namesAnotherVehicle(common.vehicle, said) ? undefined : common;
    if (!input && !vehicle && !paid && !costs) return entry;
    const owner = input ? ownerLines(input, entry.lines) : new Set<number>();
    const named = input ? namedVehicles(input, entry.lines) : new Map<number, string>();
    // The question was about the entry's lines that look like a vehicle's, so its answer is too.
    if (vehicle)
      for (const line of entry.lines)
        if (!named.has(line.lineNo) && suggestsVehicleCost(line.account, said))
          named.set(line.lineNo, normalizePlate(vehicle));
    const none = new Set<number>();
    if (costs)
      for (const line of entry.lines) {
        if (named.has(line.lineNo)) continue;
        // «No vehicle's» is said of the fuel; insurance or an inspection is asked about alone.
        if (!costs.vehicle) {
          if (line.account.startsWith('6022')) none.add(line.lineNo);
        } else if (
          suggestsVehicleCost(line.account, said) &&
          commonVehicleCost(line.account, said, toTreasury, aside)
        )
          named.set(line.lineNo, normalizePlate(costs.vehicle));
      }
    return {
      ...entry,
      lines: entry.lines.map((line) => {
        const plate = named.get(line.lineNo);
        const flow = line.side === 'C' ? line.bani : -line.bani;
        const nature =
          paid?.accounts.includes(line.account) && !isTreasury(line.account) && flow < 0n
            ? paidNature[paid.paid]
            : owner.has(line.lineNo)
              ? ('excluded.owner_taxes' as const)
              : undefined;
        const mark: LineMark = {
          ...(plate
            ? { vehicle: { plate, use: vehicleUseOn(answers.uses.get(plate) ?? [], entry.date) } }
            : {}),
          ...(none.has(line.lineNo) ? { notVehicle: true } : {}),
          ...(nature ? { nature } : {}),
        };
        return Object.keys(mark).length ? { ...line, mark } : line;
      }),
    };
  });
}

/** What an entry's document or statement says of it. */
export interface EntryTexts {
  texts: string[];
  /** Those of them that are the payee's name or the bank's codes, not the payer's words. */
  aside: string[];
  toTreasury: boolean;
  largestUnit: bigint | null;
}

const strings = (value: unknown): string[] =>
  typeof value === 'string'
    ? [value]
    : Array.isArray(value)
      ? value.flatMap(strings)
      : value && typeof value === 'object'
        ? Object.values(value).flatMap(strings)
        : [];
/** An account opened at the State Treasury (`RO12TREZ…`). */
const treasuryIban = /^RO\d{2}TREZ/i;
/** An amount of a document in bani, without its sign: only its size is compared. */
const bani = (amount: string) => parseMoney(amount.replace(/^-/, ''), 'RON');

/** A line's amount for one unit of its quantity, which has at most twelve decimals; the whole
 * line when it states none. */
function unitPrice(amount: bigint, quantity: string | undefined) {
  const match = /^-?(\d+)(?:\.(\d{1,12}))?$/.exec(quantity ?? '');
  const scale = 10n ** 12n;
  const scaled = match ? BigInt(match[1]!) * scale + BigInt((match[2] ?? '').padEnd(12, '0')) : 0n;
  return scaled > 0n ? (amount * scale) / scaled : amount;
}

/** The texts behind entries: the description, the lines of the document recognized, the bank's
 * details of the movement explained, and each line's memo. */
export async function entryTexts(
  tx: Transaction,
  companyId: string,
  found: readonly LedgerEntry[],
): Promise<Map<string, EntryTexts>> {
  const result = new Map<string, EntryTexts>();
  for (const entry of found)
    result.set(entry.id, {
      texts: [entry.description, ...entry.lines.flatMap((line) => line.memo ?? [])],
      aside: [],
      toTreasury: false,
      largestUnit: null,
    });
  const vatDeducted = new Set(
    found
      .filter((entry) => entry.lines.some((line) => /^(4426|4428)/.test(line.account)))
      .map((entry) => entry.id),
  );
  for (const part of chunks(found.map((entry) => entry.id))) {
    if (!part.length) continue;
    const rows = await tx
      .select({ id: entries.id, subject: proposals.subjectKey })
      .from(entries)
      .innerJoin(
        proposals,
        and(eq(proposals.companyId, entries.companyId), eq(proposals.id, entries.proposalId)),
      )
      .where(and(eq(entries.companyId, companyId), inArray(entries.id, part)));
    const about = (prefix: string) =>
      new Map(
        rows
          .filter((row) => row.subject.startsWith(prefix))
          .map((row) => [row.subject.slice(prefix.length), row.id]),
      );
    const byDocument = about('document:');
    if (byDocument.size)
      for (const row of await tx
        .select({ id: documents.id, body: documents.body })
        .from(documents)
        .where(
          and(eq(documents.companyId, companyId), inArray(documents.id, [...byDocument.keys()])),
        )) {
        const entryId = byDocument.get(row.id)!;
        const body = JSON.parse(row.body) as {
          lines?: {
            description?: string;
            quantity?: string;
            net?: string;
            gross?: string;
            vatRate?: string | null;
          }[];
        };
        const text = result.get(entryId)!;
        for (const line of body.lines ?? []) {
          if (line.description) text.texts.push(line.description);
          // A receipt's line is printed with VAT; an invoice's without, added when not deducted.
          const amount =
            line.net !== undefined
              ? vatDeducted.has(entryId)
                ? bani(line.net)
                : (bani(line.net) *
                    (10_000n + BigInt(Math.round(Number(line.vatRate ?? '0') * 100)))) /
                  10_000n
              : line.gross !== undefined
                ? bani(line.gross)
                : null;
          if (amount === null) continue;
          const unit = unitPrice(amount, line.quantity);
          if (text.largestUnit === null || unit > text.largestUnit) text.largestUnit = unit;
        }
      }
    const byMovement = about('movement:');
    if (byMovement.size)
      for (const row of await tx
        .select()
        .from(bankMovements)
        .where(
          and(
            eq(bankMovements.companyId, companyId),
            inArray(bankMovements.id, [...byMovement.keys()]),
          ),
        )) {
        const text = result.get(byMovement.get(row.id)!)!;
        const { remittance, ...codes } = JSON.parse(row.details) as Record<string, unknown>;
        text.aside.push(...strings(codes), row.counterparty ?? '');
        text.texts.push(...strings(remittance), ...text.aside);
        text.toTreasury = treasuryIban.test((row.counterpartyAccount ?? '').replace(/\s/g, ''));
      }
  }
  return result;
}
