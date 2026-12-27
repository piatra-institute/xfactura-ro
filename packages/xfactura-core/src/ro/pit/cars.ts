import type { Issue } from '../../kernel';
import { questionIssue } from '../../questions/kinds';
import { addDays, type LocalDate } from '../../time';
import { vehicleSubject } from '../vehicles';
import type { PitCarAnswer } from './questions';
import { roDate } from '../texts';

/*
 * One car a person (Codul fiscal art. 68 alin. (5) lit. j)): the running costs of the passenger
 * cars the holder or a member uses are deductible, within the share of alin. (7) lit. k), for at
 * most one car each. Who used which vehicle, and when, is a fact a person states (`pit.car`): the
 * days its costs were paid say nothing about it, since an invoice may come after the car is gone.
 * A cost on a day no answer reaches is asked about, so that it is never deducted in silence.
 * A van, or a car an employee uses, is held by the share alone.
 */

/** A vehicle whose costs are deducted at the limited share in a year. */
export interface LimitedVehicle {
  plate: string;
  /** The days of its costs deducted in the year: an invoice's own, however late it is paid. */
  costs: readonly LocalDate[];
}

/** How long before its first use a vehicle may have costs of it: the insurance and registration of
 * a new car. A choice of the engine, not a rule: an earlier cost is asked about. */
const daysBeforeUse = 31;

/** What holds for a vehicle on a day: the last answer given that covers it, so a correction needs
 * no more than the period it is about. The last day of use is left to the car that takes over. */
const answerOn = (answers: readonly PitCarAnswer[], day: string) =>
  answers
    .filter(
      (answer) =>
        answer.from <= day &&
        (answer.until === undefined || day < answer.until || answer.from === day),
    )
    .at(-1);

/**
 * What the limit of one car a person leaves open or refuses in a year. A vehicle is described when
 * an answer reaches each day of its costs; the first may come shortly before its use (the insurance
 * of a new car), and a late invoice after it, when the answer says so (`costsUntil`). While two
 * or more vehicles may be cars of the holder or the members, each one not described is asked
 * about, in an enterprise with a member for each too, since one may use both. Once all are
 * described, only cars used on the same day by fewer people than cars block.
 */
export function carsPerPerson(
  vehicles: readonly LimitedVehicle[],
  answers: ReadonlyMap<string, readonly PitCarAnswer[]>,
  persons: number,
  year: number,
): Issue[] {
  const given = (plate: string) => answers.get(plate) ?? [];
  // Who uses what changes only on these days.
  const days = [
    ...new Set([
      `${year}-01-01`,
      ...vehicles.flatMap(({ plate }) =>
        given(plate).flatMap((answer) => [answer.from, ...(answer.until ? [answer.until] : [])]),
      ),
    ]),
  ]
    .filter((day) => day.startsWith(`${year}-`))
    .sort();
  /** The passenger cars the holder or the members use on a day. */
  const used = (day: string) =>
    vehicles.flatMap(({ plate }) => {
      const answer = answerOn(given(plate), day);
      return answer?.passengerCar && answer.user === 'owner'
        ? [{ plate, member: answer.member }]
        : [];
    });
  /** The first day of a vehicle's costs that no answer reaches. */
  const unknown = ({ plate, costs }: LimitedVehicle) => {
    const answers = given(plate);
    const first = answers.map((answer) => answer.from).sort()[0];
    return [...costs]
      .sort()
      .find(
        (day) =>
          !answers.some(
            (answer) =>
              answer.from <= day &&
              (answer.until === undefined || day <= (answer.costsUntil ?? answer.until)),
          ) && !(first !== undefined && day < first && first <= addDays(day, daysBeforeUse)),
      );
  };
  const cars = new Set(days.flatMap((day) => used(day).map((use) => use.plate)));
  if (vehicles.filter((vehicle) => cars.has(vehicle.plate) || unknown(vehicle)).length > 1) {
    // Which member of an enterprise uses a car decides whether one has two.
    const unnamed = new Set(
      persons > 1
        ? days.flatMap((day) =>
            used(day).flatMap((use) => (use.member === undefined ? [use.plate] : [])),
          )
        : [],
    );
    const open = vehicles.filter((vehicle) => unnamed.has(vehicle.plate) || unknown(vehicle));
    if (open.length)
      return open.map((vehicle) => {
        const { plate } = vehicle;
        const date = unknown(vehicle) ?? [...vehicle.costs].sort()[0]!;
        return questionIssue(
          'PIT_VEHICLE_PERSON',
          `Se deduc cheltuieli pentru mai multe vehicule, iar pentru ${plate} nu se știe cine îl folosea la ${roDate(date)}, dacă este autoturism și în ce perioadă${persons > 1 ? ' (la o întreprindere familială, și care membru)' : ''}: cheltuielile autoturismelor folosite de titular sau de un membru sunt deductibile limitat pentru cel mult un autoturism de persoană (Codul fiscal art. 68 alin. (5) lit. j)).`,
          {
            kind: 'pit.car',
            subject: vehicleSubject(plate),
            params: { date },
          },
        );
      });
  }
  for (const day of days) {
    const together = used(day);
    const shared = together.filter(
      (use) =>
        together.length > persons ||
        (use.member !== undefined &&
          together.filter((other) => other.member === use.member).length > 1),
    );
    if (shared.length)
      return [
        {
          code: 'PIT_VEHICLES_PER_PERSON',
          severity: 'block',
          message: `La ${roDate(day)}, autoturismele ${shared
            .map((use) => use.plate)
            .sort()
            .join(
              ' și ',
            )} erau folosite în același timp de aceeași persoană sau de mai puține persoane decât autoturisme: cheltuielile sunt deductibile limitat pentru cel mult un autoturism de persoană (Codul fiscal art. 68 alin. (5) lit. j)). Corectați perioadele de folosire sau treceți cheltuielile celorlalte autoturisme pe un cont cu analiticul PERSONAL.`,
          details: { plates: shared.map((use) => use.plate).sort(), date: day },
        },
      ];
  }
  return [];
}
