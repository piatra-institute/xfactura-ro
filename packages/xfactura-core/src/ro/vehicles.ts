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
