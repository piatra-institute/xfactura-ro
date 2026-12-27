import type { Effect, TaxEntrySpec } from '../kernel/effect';
import { factInEffect, vatPeriodOf, type Loaded } from '../kernel/treatment';
import { addDays, addMonths, monthEnd, type LocalDate, type Month } from '../time';
import { vatPeriodEnd, vatPeriodStart } from './vat-periods';

/*
 * VAT of a period whose return ANAF holds. No second D300 is filed for a period (Codul de
 * procedură fiscală art. 105 alin. (4)): what it left out, and what corrects it, goes in the first
 * later return, on its regularization rows (Codul fiscal art. 323 alin. (2) and (3), art. 301
 * alin. (2); OPANAF nr. 174/2026, rd. 2, 4, 6, 8, 16, 18, 28 and 33). The entry keeps its dates,
 * its `taxPeriod` is the period of the return that carries it, and `regularizes` names the period
 * it belongs to.
 */

/** The period a tax entry belongs to, whichever return carries it. */
export const ownVatPeriod = (entry: {
  taxPeriod: string | null;
  attributes: Readonly<Record<string, string>>;
}) => entry.attributes.regularizes ?? entry.taxPeriod;

/** The period whose informative return (D394) lists the operation: a credit note that corrects an
 * earlier period's VAT is still a document of its own month. */
export const listedVatPeriod = (entry: Parameters<typeof ownVatPeriod>[0]) =>
  entry.attributes.listedIn ?? ownVatPeriod(entry);

/** The day that places an entry in its own period: for a correction of a filed period, the tax
 * point of the entry it corrects. */
export const ownTaxPoint = (entry: {
  taxPoint: string;
  attributes: Readonly<Record<string, string>>;
}) => entry.attributes.regularizesOn ?? entry.taxPoint;

/** Whether the VAT was booked as the special return's (D301, Codul fiscal art. 324): owed by a buyer
 * not registered under art. 316 on the day of its acquisition. No D300 declares it or its storno. */
export const inSpecialReturn = (entry: { attributes: Readonly<Record<string, string>> }) =>
  entry.attributes.return === 'D301';

/** `final`: ANAF holds the period's D300, and the books hold all it declares; `open`: filed
 * outside the engine, and the books and the return do not hold the same operations yet, so each
 * one says whether the return held it; `waiting`: submitted, its answer not recorded yet;
 * `unknown`: filed outside without its figures; `differs`: filed outside and said to be all in the
 * books, whose VAT is another. A period absent is not filed. */
export type FilingState = 'final' | 'open' | 'waiting' | 'unknown' | 'differs';
export type VatFilings = ReadonlyMap<string, FilingState>;

/** Whether a return filed outside held an operation, as a person said; null while nobody did. */
export type FiledContent = 'held' | 'left_out' | null;

/**
 * Whether a period is the company's own on its last day (`own`), only in its first months (`cut`:
 * a quarter, once the periods are monthly) or in none of them (`never`: a month, once the whole
 * quarter is the period); and the last day it was in force, its own last one when it never was.
 */
export function vatPeriodStanding(
  loaded: Loaded,
  period: string,
): { standing: 'own' | 'cut' | 'never'; end: LocalDate } {
  const last = vatPeriodEnd(period);
  const month = last.slice(0, 7) as Month;
  const ends = period.includes('Q')
    ? [last, monthEnd(addMonths(month, -1)), monthEnd(addMonths(month, -2))]
    : [last];
  const end = ends.find((day) => vatPeriodOf(loaded, day) === period);
  return { standing: end === last ? 'own' : end ? 'cut' : 'never', end: end ?? last };
}

/** The VAT period after another, as the company's facts say. */
export const nextVatPeriod = (loaded: Loaded, period: string) =>
  vatPeriodOf(loaded, addDays(vatPeriodEnd(period), 1));

export interface Regularized {
  entry: TaxEntrySpec;
  /** The period it belongs to, and the one whose return carries it. */
  from: string;
  to: string;
  /** Whether it corrects an entry a filed return declared. */
  corrects: boolean;
  /** The storno of a collection's or payment's release (VAT on collection). */
  release: 'collection' | 'payment' | null;
}
export type RegularizationStop =
  /** Nobody said whether the return filed outside held the operation, or the one it reverses. */
  | { reason: 'content'; period: string; reversal: boolean }
  | { reason: 'waiting'; period: string }
  | { reason: 'unknown'; period: string }
  /** The return and books said to hold all of it differ: the person's answer is put right first. */
  | { reason: 'differs'; period: string; reversal: boolean }
  | { reason: 'no_return' | 'prorata_year'; period: string; to: string };

/** The tax entry another one corrects, among the entries loaded. */
function corrected(loaded: Loaded, origin: string | undefined) {
  if (!origin) return undefined;
  for (const entry of loaded.entries.values())
    for (const tax of entry.taxEntries)
      if (
        origin === `${entry.id}:${tax.key}` ||
        (tax.documentId && origin === `${tax.documentId}:${tax.key}`)
      )
        return tax;
  return undefined;
}

const isReversal = (entry: Pick<TaxEntrySpec, 'key'>) => entry.key.startsWith('reversal:');

/**
 * The period of a return filed outside whose content decides where an entry goes; null where no
 * statement does. A storno follows the entry it cancels: declared there, it corrects that return;
 * never declared, it cancels it in place. A later correction of an error corrects what the return
 * declared, as an ordinary one does.
 */
function contentPeriod(entry: TaxEntrySpec, from: string, passed: string, filings: VatFilings) {
  const corrects = entry.attributes.correctsTaxPeriod;
  if (isReversal(entry) && corrects !== undefined)
    return filings.get(corrects) === 'open' ? corrects : null;
  if (filings.get(from) !== 'open' || entry.attributes.regularizes !== undefined) return null;
  return corrects !== undefined && passed !== from ? null : from;
}

/**
 * The effect with the chargeable VAT of filed periods carried to the first return not filed.
 * VAT not chargeable yet keeps its period: no return declares it before its event. So does the
 * special return's, which no D300 regularizes. In a period filed outside whose books are not
 * complete (`open`), `content` says of each operation whether the return held it: held, it stays in
 * the period (`filedReturn`); left out, it is carried like any other. Such a period carries nobody
 * else's VAT.
 */
export function regularizeVat(
  effect: Effect,
  loaded: Loaded,
  filings: VatFilings,
  content: (period: string) => FiledContent = () => null,
): { effect: Effect; moved: Regularized[]; stop: RegularizationStop | null; held: string | null } {
  const moved: Regularized[] = [];
  let stop: RegularizationStop | null = null;
  let held: string | null = null;
  if (!filings.size) return { effect, moved, stop, held };
  // An operation that declares nothing (a purchase without deduction) asks nothing.
  const declares = effect.taxEntries.some(
    (entry) =>
      entry.tax === 'VAT' &&
      entry.exigibility !== null &&
      !inSpecialReturn(entry) &&
      (entry.direction === 'output' || entry.deductibleBani !== 0n),
  );
  const taxEntries = effect.taxEntries.map((entry): TaxEntrySpec => {
    const period = entry.taxPeriod;
    if (stop || entry.tax !== 'VAT' || period === null || entry.exigibility === null) return entry;
    if (inSpecialReturn(entry)) return entry;
    const { attributes } = entry;
    const corrects = attributes.correctsTaxPeriod;
    // A note dated in a filed period on an operation a later return declares stays with it.
    const dated = vatPeriodOf(loaded, entry.exigibility);
    const passed =
      attributes.heldOn === undefined && vatPeriodEnd(dated) < vatPeriodEnd(period)
        ? dated
        : period;
    const from =
      attributes.regularizes ??
      (corrects !== undefined && filings.has(corrects)
        ? corrects
        : filings.has(passed)
          ? passed
          : period);
    if (from === period && !filings.has(period) && corrects === undefined) return entry;
    const asked = contentPeriod(entry, from, passed, filings);
    if (asked === null && from === period && !filings.has(period)) return entry;
    if (asked !== null) {
      const said = declares
        ? (content(asked) ?? (attributes.filedReturn as FiledContent | undefined) ?? null)
        : 'held';
      if (said === null) {
        stop = { reason: 'content', period: asked, reversal: isReversal(entry) };
        return entry;
      }
      // Held, an operation stays; left out, its storno does.
      if ((said === 'held') !== isReversal(entry)) {
        held = asked;
        return { ...entry, taxPeriod: asked, attributes: { ...attributes, filedReturn: said } };
      }
    }
    let to = period;
    for (;;) {
      const state = filings.get(to) ?? null;
      // One filed outside is no later return's place, complete or not: it is passed over.
      if (state === 'waiting' || state === 'unknown') {
        stop = { reason: state, period: to };
        return entry;
      }
      if (state === null) break;
      to = nextVatPeriod(loaded, to);
    }
    const state = filings.get(from);
    if (state === 'waiting' || state === 'unknown') {
      stop = { reason: state, period: from };
      return entry;
    }
    if (state === 'differs' && declares) {
      stop = { reason: 'differs', period: from, reversal: isReversal(entry) };
      return entry;
    }
    if (to !== period) {
      const registered = (day: LocalDate) =>
        factInEffect(loaded.profile, 'vat.status', day)?.value !== 'non_vat';
      if (!registered(vatPeriodStart(to)) && !registered(vatPeriodEnd(to))) {
        stop = { reason: 'no_return', period, to };
        return entry;
      }
      if (
        entry.direction === 'input' &&
        attributes.prorata !== undefined &&
        to.slice(0, 4) !== period.slice(0, 4)
      ) {
        stop = { reason: 'prorata_year', period, to };
        return entry;
      }
    }
    const point =
      corrects !== undefined &&
      (from === corrects || from === attributes.regularizes) &&
      attributes.regularizesOn === undefined
        ? corrected(loaded, entry.originTaxEntry)
        : undefined;
    const { filedReturn: _, ...kept } = attributes;
    const placed: TaxEntrySpec = {
      ...entry,
      taxPeriod: to,
      attributes: {
        ...kept,
        regularizes: from,
        ...(point ? { regularizesOn: ownTaxPoint(point) } : {}),
        // A storno has no document of its own: it takes its entry out of the month it was in.
        ...(corrects !== undefined && !isReversal(entry) && passed !== from
          ? { listedIn: passed }
          : {}),
      },
    };
    moved.push({
      entry: placed,
      from,
      to,
      corrects: corrects !== undefined,
      release: isReversal(entry)
        ? ((attributes.release as Regularized['release'] | undefined) ?? null)
        : null,
    });
    return placed;
  });
  if (stop) return { effect, moved: [], stop, held: null };
  return moved.length || held !== null
    ? { effect: { ...effect, taxEntries }, moved, stop, held }
    : { effect, moved, stop, held };
}

export interface RegularizationRow {
  /** The printed row (2026 form), and its base and VAT elements. */
  row: string;
  base: 'R2_1' | 'R4_1' | 'R6_1' | 'R8_1' | 'R16_1' | 'R30_1' | 'R65_1' | null;
  vat: 'R6_2' | 'R8_2' | 'R16_2' | 'R30_2' | 'R44_2' | 'R65_2' | null;
}

/**
 * The regularization row that takes an operation of a period already declared (OPANAF nr.
 * 174/2026): rd. 2 for intra-community supplies of goods, rd. 4 for services supplied in the EU,
 * rd. 6 for intra-community acquisitions, rd. 8 for services bought in the EU, rd. 16 for what rd.
 * 9 to 12 collect, rd. 18 for distance sales taxed in Romania, rd. 28 for the flat-rate
 * compensation and rd. 33 for what rd. 24 to 26 deduct. Null where the form has none and its
 * ordinary row takes later regularizations too: rd. 3 and 7 ("precum şi orice alte regularizări
 * ulterioare"), 13 and 14 ("sau în perioade fiscale anterioare"), 15 and 29, and rd. 34's
 * adjustments. The self-assessed VAT of rd. 6 and 8 is repeated as deductible on rd. 21 and 23.
 */
export function regularizationRow(entry: {
  direction: 'output' | 'input';
  code: string;
  attributes: Readonly<Record<string, string>>;
}): RegularizationRow | null {
  const { code } = entry;
  if (entry.direction === 'input') {
    if (/^(S|IMP|TI-A)-\d/.test(code)) return { row: '33', base: 'R30_1', vat: 'R30_2' };
    if (code === 'FR-315') return { row: '28', base: null, vat: 'R44_2' };
    if (/^AIC-\d/.test(code)) return { row: '21', base: null, vat: 'R6_2' };
    if (code === 'RC-EU-SERV') return { row: '23', base: null, vat: 'R8_2' };
    return null;
  }
  if (entry.attributes.distance === 'origin') return { row: '18', base: 'R65_1', vat: 'R65_2' };
  if (/^(S|TI-A|MS-31[12])-\d/.test(code)) return { row: '16', base: 'R16_1', vat: 'R16_2' };
  if (/^AIC-\d/.test(code)) return { row: '6', base: 'R6_1', vat: 'R6_2' };
  if (code === 'RC-EU-SERV') return { row: '8', base: 'R8_1', vat: 'R8_2' };
  if (code === 'EXP-EU-SERV') return { row: '4', base: 'R4_1', vat: null };
  if (code === 'EX-IC') return { row: '2', base: 'R2_1', vat: null };
  return null;
}

/** The codes at a rate the 2026 form has no row for. */
const formerRates = /^(S|TI-A|IMP|MS-31[12])-(24|20|19|9|5)$/;

/**
 * Where a return of `year` takes VAT at a former rate, as the first part of the row's elements;
 * null for its ordinary rows. OPANAF nr. 174/2026, rd. 16: "ajustările bazei de impozitare
 * prevăzute la art. 287 din Codul fiscal pentru care exigibilitatea taxei intervine în perioada de
 * raportare [...], dar care au fost generate de operaţiuni pentru care cota de taxă pe valoarea
 * adăugată aplicată a fost de 24%, 20%, 19%, 9% sau 5%, operaţiuni pentru care exigibilitatea taxei
 * intervine în perioada de raportare, dar pentru care se aplică cota de 24%, 20%, 19%, 9% sau 5%";
 * rd. 33 says the same of what is deducted. Rd. 11 keeps "livrările de bunuri taxabile cu cota de
 * 9%, în conformitate cu prevederile art. III din Legea nr. 141/2025 [...], începând cu data de 1
 * august 2025" and their adjustments: from that day no other supply is taxed at 9%, so the day of
 * the supply tells them apart.
 */
export function formerRateRow(
  entry: {
    direction: 'output' | 'input';
    code: string;
    taxPoint: LocalDate;
    attributes: Readonly<Record<string, string>>;
  },
  year: number,
  /** The day of the supply a credit note adjusts; the entry's own without one. */
  adjusted?: string,
): 'R11' | 'R16' | 'R30' | null {
  if (!formerRates.test(entry.code)) return null;
  const corrects = entry.attributes.correctsTaxPeriod;
  const supplied = adjusted ?? (corrects ? vatPeriodStart(corrects) : entry.taxPoint);
  if (entry.direction === 'output' && entry.code === 'S-9' && supplied >= '2025-08-01')
    return 'R11';
  if (year < 2026) return null;
  return entry.direction === 'output' ? 'R16' : 'R30';
}
