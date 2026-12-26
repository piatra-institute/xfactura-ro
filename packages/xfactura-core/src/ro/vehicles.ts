import type { AnswerRecord, Issue, Loaded } from '../kernel';
import {
  normalizePlate,
  questionIssue,
  questionKinds,
  type VehicleUseAnswer,
} from '../questions/kinds';
import type { LocalDate } from '../time';

/*
 * Road vehicles and the VAT their costs deduct (Codul fiscal art. 298, norme pct. 68). The
 * deduction of VAT on buying, leasing or renting a motorized road vehicle of at most 3,500 kg and
 * 9 seats, the driver's included, and on the costs directly attributable to it (repairs, upkeep,
 * lubricants, spare parts, fuel), is limited to the register's share (50%) unless the vehicle is
 * used only for the business, shown by its log (foaia de parcurs), or is one the article excepts.
 * Which it is, a person says once per vehicle (`vehicle.use`); the treatments read that answer
 * from the proposal's basis and never guess it.
 */

export const VEHICLE_CLAUSES = [
  'ANAF/Cod-fiscal-consolidat:art.298',
  'ANAF/Cod-fiscal-consolidat:norme.art.298.pct.68',
];

/** Accounts whose costs are a vehicle's by their nature: fuel (6022) and the vehicles
 * themselves (2133). */
const vehicleAccounts = /^(6022|2133)$/;
/** Accounts that hold a vehicle's costs among others, when the lines say a vehicle: repairs and
 * upkeep (611), rents and operating leases (612), spare parts (6024) and a finance lease's
 * principal (167). */
const sometimesVehicle = /^(611|612|6024|167)$/;
const vehicleWords =
  /\b(auto|autoturism\w*|autovehicul\w*|autoutilitar\w*|vehicul\w*|masin\w*|carburant\w*|combustibil\w*|motorin\w*|benzin\w*|anvelop\w*|itp|rovinieta)\b/;
/** Lower case, without diacritics. */
const folded = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
/** A Romanian registration as invoices print it: `B 123 ABC`, `CJ-12-ABC`. */
const plateLike = /\b[A-Z]{1,2}[ -]?\d{2,3}[ -]?[A-Z]{3}\b/;

/**
 * Whether a purchase on this account, with these lines, looks like a vehicle's cost: the account
 * alone for fuel and vehicles, the account and a word or a registration in the lines for the
 * accounts that hold other costs too.
 */
export function suggestsVehicle(account: string, lines: readonly string[]): boolean {
  const synthetic = account.split('.')[0]!;
  if (vehicleAccounts.test(synthetic)) return true;
  if (!sometimesVehicle.test(synthetic)) return false;
  return lines.some((line) => vehicleWords.test(folded(line)) || plateLike.test(line));
}

/** Accounts of a business's costs that may be a vehicle's, for the income tax of an individual:
 * wider than what art. 298 limits, since the limit takes every cost directly attributable to the
 * vehicle (norme pct. 7 alin. (7) of art. 68), its insurance, taxes and tolls included, and the
 * parking or fuel of a business trip (625). */
const attributable = /^(6022|6024|6028|603|604|611|612|613|625|628|635|658)/;
const attributableWords =
  /\b(rca|casco|rovinieta|rovigneta|vigneta|itp|taxa de pod|parcare|parking|spalatorie|vulcanizare|inspectie tehnica|benzinarie|peco)\b/;
/** The chains of filling stations, as a card payment names them on a statement. */
const fillingStations = /\b(omv|petrom|rompetrol|mol|lukoil|socar)\b/;

/** Whether a cost on this account, with these texts, looks like a vehicle's for the income tax
 * (Codul fiscal art. 68 alin. (7) lit. k)). */
export function suggestsVehicleCost(account: string, texts: readonly string[]): boolean {
  if (suggestsVehicle(account, texts)) return true;
  if (!attributable.test(account.split('.')[0]!)) return false;
  return texts.some(
    (text) =>
      vehicleWords.test(folded(text)) ||
      attributableWords.test(folded(text)) ||
      fillingStations.test(folded(text)) ||
      plateLike.test(text),
  );
}

/** The registrations a text names, county code first, in their one spelling. */
const registrations =
  /\b(?:B|AB|AR|AG|BC|BH|BN|BT|BR|BV|BZ|CL|CS|CJ|CT|CV|DB|DJ|GL|GR|GJ|HR|HD|IL|IS|IF|MM|MH|MS|NT|OT|PH|SJ|SM|SB|SV|TR|TM|TL|VS|VL|VN)[ -]?\d{2,3}[ -]?[A-Z]{3}\b/g;

/** Words that say a road vehicle and nothing else. A bare `masina` is a sewing machine too,
 * `combustibil` heats a house, and a laundry or a lift's inspection has the words of a car's. */
const explicitVehicle =
  /\b(auto|autoturism\w*|autovehicul\w*|autoutilitar\w*|vehicul\w*|carburant\w*|motorin\w*|benzin\w*|anvelop(?:a|e|ele|elor)|vulcanizare|itp|rca|casco|rovinieta|rovigneta|vigneta|taxa de pod|parcare|parking|peco)\b/;
/** A payment of a vehicle's tax or toll, as an order says it. */
const vehicleTax =
  /\b(?:impozit\w*|tax[ae])\s+(?:local[ea]?\s+|anual[ae]?\s+)?(?:pe\s+|pentru\s+|pt\s+|de\s+)?(?:mijloa?c\w* de transport|auto\w*|vehicul\w*|masin[ai]|pod|parcare)\b|\b(?:rovinieta|rovigneta|vigneta|parcare|parking|itp)\b/g;
/** The name of a local tax office, which says nothing of what was paid. */
const taxOffice =
  /\b(?:directia|serviciul|biroul|compartimentul)(?: \w+){0,2} (?:impozite|taxe) si (?:impozite|taxe)(?: locale)?\b/g;
/** What else a payment to an authority may be. */
const otherDues =
  /\b(impozit\w*|tax[ae]\w*|tva|cas|cass|cam|contribut\w*|asigurari|venit\w*|cladir\w*|teren\w*|chiri\w*|salubri\w*|gunoi\w*|amen[dz]\w*|penalit\w*|dobanz\w*|dobanda|majorar\w*|accesorii\w*|regulariz\w*|salari\w*|autoriz\w*|declarat\w*|d ?\d{3}|reclam\w*|publicit\w*)\b/;

/** Words that say how a tax was paid, not what else was paid with it. */
const plainWords =
  /^(plat[ai]|achitare|achitat|nr|numar|numarul|chitanta|bon|seria|op|ref|referinta|inmatriculare|an|anul|de|din|la|pe|pentru|pt|lei|ron)$/;

/**
 * Whether the texts of a payment name a vehicle's tax or toll and nothing else: beside it only a
 * registration, a year, a number or plain words of a payment may stand, since a word nobody
 * listed («diferența 2025», «rest plată casa») may be another due. `aside` holds the texts that
 * are the bank's or the payee's name, not what the payer wrote: they may not name another due,
 * and may say anything else.
 */
function onlyVehicleTax(texts: readonly string[], aside: readonly string[]): boolean {
  const rest = (text: string) =>
    folded(text.toUpperCase().replace(registrations, ' ')).replace(taxOffice, ' ');
  const taxes = (text: string) => rest(text).replace(vehicleTax, ' ');
  if (texts.some((text) => otherDues.test(taxes(text)))) return false;
  const written = texts.filter((text) => !aside.includes(text));
  return (
    written.some((text) => taxes(text) !== rest(text)) &&
    written.every((text) =>
      taxes(text)
        .split(/[^\p{L}\p{N}]+/u)
        .every((word) => !word || /\p{N}/u.test(word) || plainWords.test(word)),
    )
  );
}

/** A cost that may be an authority's due, the holder's own included: on 635, or paid to the
 * State Treasury. */
export const dueToAuthority = (account: string, toTreasury: boolean) =>
  toTreasury || account.startsWith('635');

/**
 * Whether what was said of all a vehicle's costs together may speak for this one: fuel on 6022,
 * and what the texts say in explicit vehicle words. A bare «mașină», or letters and digits that
 * only look like a registration, are asked about alone; so is a due to an authority, unless its
 * texts name only the vehicle's tax.
 */
export function commonVehicleCost(
  account: string,
  texts: readonly string[],
  toTreasury: boolean,
  aside: readonly string[] = [],
): boolean {
  if (dueToAuthority(account, toTreasury)) return onlyVehicleTax(texts, aside);
  if (account.startsWith('6022')) return true;
  return texts.some((text) => {
    const said = folded(text);
    return explicitVehicle.test(said) || fillingStations.test(said);
  });
}

/** Whether a due to an authority names a vehicle beside whatever else it pays: by a word, or a
 * registration of a county (`CUI RO 123 ABC` is none). */
export const namesVehicle = (texts: readonly string[]) =>
  texts.some(
    (text) =>
      vehicleWords.test(folded(text)) ||
      attributableWords.test(folded(text)) ||
      (text.match(registrations) ?? []).length > 0,
  );

/** Whether the texts name a registration and none is this vehicle's: what was said of all the
 * vehicle's costs does not speak for that one. */
export function namesAnotherVehicle(plate: string, texts: readonly string[]): boolean {
  const named = texts.flatMap((text) => text.match(registrations) ?? []).map(normalizePlate);
  return named.length > 0 && !named.includes(normalizePlate(plate));
}

/** The use that holds on a date among a vehicle's answers, oldest first: the one that starts
 * latest before it, a later answer replacing an earlier one for the same start. */
export function vehicleUseOn(
  answers: readonly VehicleUseAnswer[],
  date: LocalDate,
): 'limited' | 'full' | null {
  let held: VehicleUseAnswer | null = null;
  for (const answer of answers)
    if (answerCovers(answer, date) && (!held || answer.from >= held.from)) held = answer;
  return held ? vehicleDeduction(held) : null;
}

/** A registration in its one spelling, as the `vehicle.use` question names it. */
export const vehicleSubject = (plate: string) => ({ kind: 'vehicle', id: normalizePlate(plate) });

/** What a vehicle's VAT deducts, by the person's answer: in full when it is used only for the
 * business (with its log) or the article does not limit it, else the limited share. */
export function vehicleDeduction(answer: VehicleUseAnswer): 'full' | 'limited' {
  return answer.exception !== undefined || answer.use === 'business_only' ? 'full' : 'limited';
}

/** The answer about a vehicle the basis cites, read by its kind's schema, with the record that
 * holds it; the latest when the basis cites more than one. */
export function vehicleAnswer(
  loaded: Loaded,
  plate: string,
): { record: AnswerRecord; value: VehicleUseAnswer } | null {
  const kind = questionKinds['vehicle.use'];
  let found: { record: AnswerRecord; value: VehicleUseAnswer } | null = null;
  for (const record of loaded.answers.values()) {
    if (
      record.kind !== kind.id ||
      record.subject.kind !== 'vehicle' ||
      normalizePlate(record.subject.id) !== plate
    )
      continue;
    const parsed = kind.answer({}).safeParse(record.value);
    if (!parsed.success) continue;
    // The latest by the engine's time of the answer; the answer's id breaks a tie, so the
    // order the basis lists its questions in never decides.
    if (
      !found ||
      found.record.answeredAt < record.answeredAt ||
      (found.record.answeredAt === record.answeredAt && found.record.answerId < record.answerId)
    )
      found = { record, value: parsed.data };
  }
  return found;
}

/** Whether an answer speaks for a date: the use it states holds from its `from`. */
export const answerCovers = (answer: VehicleUseAnswer, date: LocalDate) => answer.from <= date;

/**
 * Art. 298 on goods bought across the border, whose whole invoice deducts one way: the vehicle
 * named deducts what the answer about it allows (`VEHICLE_USE` asks, `VEHICLE_DEDUCTION` refuses
 * another deduction); goods deducting the limited share, or that look like a vehicle or its
 * costs, without one named are confirmed by the reviewer (`VEHICLE_UNNAMED`). What deducts
 * nothing is not asked about.
 */
export function goodsVehicleIssues(args: {
  deduction: 'full' | 'none' | 'limited';
  vehicle: string | undefined;
  accounts: readonly string[];
  descriptions: readonly string[];
  documentId: string;
  taxPoint: LocalDate;
  loaded: Loaded;
}): Issue[] {
  const { deduction, taxPoint } = args;
  if (deduction === 'none') return [];
  const issues: Issue[] = [];
  if (deduction === 'limited' && args.accounts.length > 1)
    issues.push({
      code: 'LIMITED_WHOLE_INVOICE',
      severity: 'ack',
      message:
        'Deducerea limitată de la art. 298 din Codul fiscal se aplică întregii facturi, deci și bunurilor care nu privesc vehiculul: confirmați că toate părțile ei îl privesc.',
      details: { clauses: VEHICLE_CLAUSES },
    });
  if (args.vehicle === undefined) {
    const seen = args.accounts.filter((account) => suggestsVehicle(account, args.descriptions));
    if (deduction === 'limited' || seen.length)
      issues.push({
        code: 'VEHICLE_UNNAMED',
        severity: 'ack',
        message: `Factura pare să privească un vehicul rutier${seen.length ? ` (contul ${seen.join(', ')})` : ''} ori deduce TVA limitat, fără să numească vehiculul. Limitarea la 50% se aplică și achizițiilor intracomunitare și importurilor (art. 298 alin. (1) din Codul fiscal). Dacă vehiculul are număr de înmatriculare, indicați-l, ca deducerea să urmeze răspunsul despre folosirea lui. Pentru un vehicul abia cumpărat, încă neînmatriculat, sau pentru un utilaj care nu este vehicul rutier (de exemplu un stivuitor), confirmați deducerea aleasă (${deduction === 'limited' ? 'limitată' : 'integrală'}).`,
        path: 'vehicle',
        details: { accounts: [...new Set(seen)], clauses: VEHICLE_CLAUSES },
      });
    return issues;
  }
  const plate = normalizePlate(args.vehicle);
  const found = vehicleAnswer(args.loaded, plate);
  if (!found || !answerCovers(found.value, taxPoint))
    return [
      ...issues,
      questionIssue(
        'VEHICLE_USE',
        found
          ? `Răspunsul despre vehiculul ${plate} privește folosirea lui de la ${found.value.from}, după data exigibilității (${taxPoint}): proprietarul spune cum este folosit de la acea dată, iar propunerea se revizuiește citând răspunsul.`
          : `Achiziția privește vehiculul ${plate}: TVA se deduce integral doar dacă vehiculul este folosit exclusiv în scopul activității economice, cu foaia de parcurs, sau dacă art. 298 nu îl limitează; altfel 50%. Întrebați proprietarul și revizuiți propunerea citând răspunsul.`,
        {
          kind: 'vehicle.use',
          subject: vehicleSubject(plate),
          params: { documentId: args.documentId, date: taxPoint },
        },
        'block',
        'vehicle',
      ),
    ];
  const allowed = vehicleDeduction(found.value);
  if (deduction !== allowed)
    issues.push({
      code: 'VEHICLE_DEDUCTION',
      severity: 'block',
      message: `După răspunsul despre vehiculul ${plate}, TVA se deduce ${allowed === 'full' ? 'integral' : 'limitat, în proporția de la art. 298'}.`,
      path: 'deduction',
      details: {
        vehicle: plate,
        allowed,
        questionId: found.record.questionId,
        answerId: found.record.answerId,
        clauses: VEHICLE_CLAUSES,
      },
    });
  return issues;
}
