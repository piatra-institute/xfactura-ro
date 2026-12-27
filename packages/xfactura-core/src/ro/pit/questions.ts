import { z } from 'zod';
import { addDays, type LocalDate } from '../../time';
import type { QuestionKind } from '../../questions/kinds';
import { roAmount, roDate } from '../texts';

/*
 * What a PFA, II or IF is asked (agent-ready, `pit/agent.ts`): who its holder is (`pit.holder`),
 * whose vehicle a cost is (of one entry, or of all the costs that look like a vehicle's), who uses
 * a vehicle and when, what a payment that may be the holder's own tax paid, whether a purchase (or
 * any of a year whose value the rules lack) is a fixed asset, and where a fixed asset came from. Each decides an amount of the net income
 * (Codul fiscal art. 68), so the fiscal register is not final while one it asked is open
 * (`pit/doubts.ts`, `pit/cars.ts`). An answer holds until the person changes it.
 */

const day = z.iso.date();
/** The doubtful amount, as the prompt names it. */
export const entryParams = z
  .object({
    account: z.string().max(200),
    amount: z.string().regex(/^(0|[1-9]\d{0,15})(\.\d{1,2})?$/),
    date: day,
  })
  .strict();
export type EntryParams = z.infer<typeof entryParams>;
const note = z.string().trim().min(3).max(500);

/** The doubtful amount of one entry, or of every cost that looks like a vehicle's. */
const vehicleParams = entryParams
  .extend({
    covers: z.literal('costs').optional(),
    /** The costs a question about all of them (`covers: costs`) is about, in the order booked: the
     * first 200, and how many more there are. Its answer covers later ones too. */
    entries: z
      .array(
        z
          .object({
            entryId: z.uuid(),
            date: day,
            account: z.string().max(200),
            amount: entryParams.shape.amount,
          })
          .strict(),
      )
      .max(200)
      .optional(),
    more: z.number().int().positive().optional(),
  })
  .strict();
export type VehicleParams = z.infer<typeof vehicleParams>;

const vehicleFields = z
  .object({
    /** The vehicle's registration. */
    vehicle: z
      .string()
      .trim()
      .min(2)
      .max(20)
      .regex(/^[\p{L}\p{N}\s-]+$/u)
      .optional(),
    /** Or why it is no road vehicle's cost. */
    note: note.optional(),
  })
  .strict();
const vehicleOrNote = {
  message:
    'Indicați numărul de înmatriculare al vehiculului sau explicați de ce cheltuiala nu privește un vehicul.',
  path: ['vehicle'],
};
const one = (value: { vehicle?: string | undefined; note?: string | undefined }) =>
  (value.vehicle === undefined) !== (value.note === undefined);
const entryVehicle = vehicleFields.refine(one, vehicleOrNote);
/** The costs are the vehicle's from a day on: an earlier year keeps its own answer. */
const costsVehicle = vehicleFields.extend({ from: day }).strict().refine(one, vehicleOrNote);
export type PitVehicleAnswer = z.infer<typeof vehicleFields> & { from?: string };

export const pitVehicle: QuestionKind<VehicleParams, PitVehicleAnswer> = {
  id: 'pit.vehicle',
  summary:
    "Which road vehicle a cost booked without one is for (its registration), or why it is no vehicle's: half of a vehicle's costs are not deductible unless it is used only for the business (Codul fiscal art. 68 alin. (7) lit. k)). Asked once of the company (`covers: costs`, with the `entries` it is about) about all the costs that look like a vehicle's, from a day on: fuel, insurance, inspection, tolls, parking, tax, repairs. One entry is asked about alone when its texts name another registration, or only suggest a vehicle (a bare «mașină», what merely looks like a registration, a payment to an authority that names more than the vehicle's tax), or when the common answer says the fuel is no vehicle's and the entry is no fuel; an entry's own answer comes first.",
  holds: 'untilChanged',
  subjects: ['entry', 'company'],
  params: vehicleParams,
  answer: (params) => (params.covers === 'costs' ? costsVehicle : entryVehicle),
  prompt: (_subject, params) =>
    params.covers === 'costs'
      ? `Pentru ce vehicul sunt cheltuielile de ${roAmount(params.amount)} lei care par să privească un vehicul (conturile ${params.account}, prima din ${roDate(params.date)})? Indicați numărul de înmatriculare și ziua de la care răspunsul este valabil: el acoperă, de la acea zi, carburantul, asigurarea, ITP-ul, rovinieta, parcarea, impozitul auto și reparațiile auto, până îl schimbați. Se întreabă separat o cheltuială pe care scrie alt număr de înmatriculare, una despre care documentul spune doar „mașină” și o plată către stat sau primărie care nu cuprinde numai impozitul auto. Dacă nu este vorba de un vehicul, explicați la ce folosește carburantul; celelalte cheltuieli se întreabă apoi pe rând. Dacă vehiculul nu este folosit exclusiv în activitate, jumătate din cheltuieli nu se deduc (Codul fiscal art. 68 alin. (7) lit. k)).`
      : `Cheltuiala de ${roAmount(params.amount)} lei din ${roDate(params.date)} (contul ${params.account}) pare să privească un vehicul. Pentru ce vehicul s-a făcut? Indicați numărul de înmatriculare; dacă nu privește un vehicul, explicați ce s-a cumpărat. Dacă vehiculul nu este folosit exclusiv în activitate, jumătate din cheltuială nu se deduce (Codul fiscal art. 68 alin. (7) lit. k)).`,
  evidence: () => [],
};

/** What a payment that may be the holder's own contributions or tax paid. */
export const paymentNatures = [
  /** The holder's CAS and CASS (art. 118 alin. (2) lit. b): deducted once, by the return). */
  'own_contributions',
  /** The holder's income tax (art. 68 alin. (7) lit. c)). */
  'own_income_tax',
  /** Interest and penalties owed to an authority (art. 68 alin. (7) lit. f)). */
  'penalty',
  /** A tax or a contribution of the business: a local tax, the contributions for employees. */
  'business_tax',
] as const;
const paymentAnswer = z.object({ paid: z.enum(paymentNatures) }).strict();
export type PitPaymentAnswer = z.infer<typeof paymentAnswer>;

export const pitPayment: QuestionKind<EntryParams, PitPaymentAnswer> = {
  id: 'pit.payment',
  summary:
    "What a payment booked as an expense paid, when it may be the holder's own CAS, CASS or income tax: those never reduce the net income through an expense account (Codul fiscal art. 68 alin. (7) lit. c), art. 118 alin. (2) lit. b)).",
  holds: 'untilChanged',
  subjects: ['entry'],
  params: entryParams,
  answer: () => paymentAnswer,
  prompt: (_subject, params) =>
    `Ce s-a achitat prin plata de ${roAmount(params.amount)} lei din ${roDate(params.date)} (contul ${params.account}): contribuțiile proprii ale titularului (CAS, CASS), impozitul pe venit al titularului, dobânzi sau penalități ori un impozit sau o contribuție a afacerii (de exemplu impozitul pe clădiri sau contribuțiile pentru salariați)? Contribuțiile și impozitul titularului nu sunt cheltuieli ale activității; CAS și CASS se deduc o singură dată, prin declarația unică (Codul fiscal art. 118 alin. (2) lit. b)).`,
  evidence: () => [],
};

/** The doubtful purchase, or every purchase of a year on dates whose value the rules lack. */
const assetParams = entryParams
  .extend({
    covers: z.literal('year').optional(),
    /** The largest of a year's purchases, and the day of the last one. */
    largest: entryParams.shape.amount.optional(),
    last: day.optional(),
    /** The posting numbers of a year's purchases the question is about: its answer speaks for no
     * other, so one booked later is asked about again, whatever its date. */
    shown: z.array(z.number().int().positive()).max(20_000).optional(),
  })
  .strict();
export type AssetParams = z.infer<typeof assetParams>;

const assetAnswer = z
  .object({
    /** Whether it is a depreciable fixed asset. */
    asset: z.boolean(),
    /** What was bought: several items each under the value, a service, goods used within a year. */
    note,
  })
  .strict();
export type PitAssetAnswer = z.infer<typeof assetAnswer> & { until?: string };
/** The year's purchases the question showed are answered up to a day: a later one is asked about. */
const yearAssetAnswer = assetAnswer.extend({ until: day }).strict();

export const pitAsset: QuestionKind<AssetParams, PitAssetAnswer> = {
  id: 'pit.asset',
  summary:
    'Whether a purchase booked as an expense is a fixed asset (at or above the value of art. 28 alin. (2) lit. b), used over a year): its cost is then recovered by depreciation, not when paid (Codul fiscal art. 28 alin. (2), art. 68 alin. (7) lit. h)). Asked about each purchase at or above that value. For the dates whose value the rule register does not hold it is asked once about the purchases of the year booked so far (`covers: year`, `shown`), up to a day; those booked after the question are a question of their own. When one of them is a fixed asset, each is then asked about.',
  holds: 'untilChanged',
  subjects: ['entry', 'year'],
  about: (params) => (params.covers === 'year' ? (params.shown ?? []).join(',') : ''),
  params: assetParams,
  answer: (params) => (params.covers === 'year' ? yearAssetAnswer : assetAnswer),
  prompt: (_subject, params) =>
    params.covers === 'year'
      ? `Este vreuna dintre achizițiile înregistrate drept cheltuieli ${params.last === params.date ? `la ${roDate(params.date)}` : `între ${roDate(params.date)} și ${roDate(params.last!)}`} (conturile ${params.account}, în total ${roAmount(params.amount)} lei, cea mai mare de ${roAmount(params.largest!)} lei) un mijloc fix: un bun folosit mai mult de un an, cu o valoare cel puțin egală cu cea stabilită de lege la data achiziției? Aplicația nu are această valoare pentru perioada respectivă. Costul unui mijloc fix se recuperează prin amortizare, nu la plată (Codul fiscal art. 28 alin. (2) și art. 68 alin. (7) lit. h)). Dacă nu este niciuna, explicați ce s-a cumpărat și indicați ziua până la care ați verificat. Dacă este vreuna, achizițiile se întreabă apoi pe rând.`
      : `Achiziția de ${roAmount(params.amount)} lei din ${roDate(params.date)} (contul ${params.account}) poate fi un mijloc fix: un bun folosit mai mult de un an, cu o valoare cel puțin egală cu cea stabilită de lege. Este? Dacă da, costul lui se recuperează prin amortizare, nu la plată (Codul fiscal art. 28 alin. (2) și art. 68 alin. (7) lit. h)). Dacă nu, explicați ce s-a cumpărat.`,
  evidence: () => [],
};

/** The last day a cost of a use that ended may be of: the end of that year, or, for a December
 * use, the 15th of January, by when its invoice had to be issued (art. 319 alin. (16)). */
const lastCostDay = (until: string) =>
  until.slice(5, 7) === '12'
    ? addDays(`${until.slice(0, 4)}-12-31` as LocalDate, 15)
    : `${until.slice(0, 4)}-12-31`;
const carAnswer = z
  .object({
    /** A passenger car (autoturism); a van, a truck or a motorcycle is none. */
    passengerCar: z.boolean(),
    /** Who uses it: the holder or a member, or an employee. */
    user: z.enum(['owner', 'employee']),
    /** The member's number in the agreement of a family enterprise. */
    member: z.number().int().min(1).max(50).optional(),
    from: day,
    /** The last day of this use; left out while it lasts. */
    until: day.optional(),
    /** The last day a cost of this use was booked for, when one came after the use ended (a late
     * invoice): the vehicle itself was not used until then. */
    costsUntil: day.optional(),
  })
  .strict()
  .refine((value) => value.until === undefined || value.until >= value.from, {
    message: 'Ziua în care încetează folosirea nu poate fi înaintea celei în care începe.',
    path: ['until'],
  })
  .refine(
    (value) =>
      value.costsUntil === undefined ||
      (value.until !== undefined && value.costsUntil >= value.until),
    {
      message:
        'Ziua ultimei cheltuieli întârziate se indică numai după încetarea folosirii și nu poate fi înaintea ei.',
      path: ['costsUntil'],
    },
  )
  .refine(
    (value) =>
      value.costsUntil === undefined ||
      value.until === undefined ||
      value.costsUntil <= lastCostDay(value.until),
    {
      message:
        'Cheltuielile întârziate se pot indica cel mult până la sfârșitul anului în care a încetat folosirea sau, dacă a încetat în decembrie, până la 15 ianuarie.',
      path: ['costsUntil'],
    },
  );
export type PitCarAnswer = z.infer<typeof carAnswer>;

export const pitCar: QuestionKind<{ date?: string | undefined }, PitCarAnswer> = {
  id: 'pit.car',
  summary:
    'Who uses a vehicle, whether it is a passenger car, and from when to when: the running costs of passenger cars the holder or a member uses are deductible, at the limited share, for at most one car a person (Codul fiscal art. 68 alin. (5) lit. j)). Asked when a year has several such vehicles and one person may use two of them, in a family enterprise too, and again for a cost after the last day described (`costsUntil` when it is a late invoice of a use that ended: at most the end of that year, or 15 January for a use that ended in December); every answer is kept, and the last one given holds for the days it covers.',
  holds: 'untilChanged',
  subjects: ['vehicle'],
  // As `vehicle.use` spells a registration; that kind's module imports this one.
  normalize: (plate) => plate.toUpperCase().replace(/[\s-]+/g, ''),
  params: z.object({ date: day.optional() }).strict(),
  answer: () => carAnswer,
  prompt: (subject) =>
    `Cine folosește vehiculul ${subject.id}, este autoturism și de când până când? Cheltuielile autoturismelor folosite de titular sau de un membru al întreprinderii familiale sunt deductibile limitat pentru cel mult un autoturism de persoană (Codul fiscal art. 68 alin. (5) lit. j)). La o întreprindere familială, indicați și care membru îl folosește. Dacă folosirea a încetat, dar o cheltuială a ei a venit mai târziu, indicați și ziua acelei cheltuieli.`,
  evidence: () => [],
};

const originAnswer = z.object({ origin: z.enum(['purchased', 'personal']) }).strict();
export type PitOriginAnswer = z.infer<typeof originAnswer>;

export const pitOrigin: QuestionKind<
  { number: string; name: string; value: string },
  PitOriginAnswer
> = {
  id: 'pit.origin',
  summary:
    "Whether a fixed asset was bought or made for the business (with the holder's own money too), or comes from the holder's personal property, asked when the books show no supplier's document or payment of the business for it: the depreciation of personal property used in the business is not deductible (Codul fiscal art. 68 alin. (7) lit. k1)).",
  holds: 'untilChanged',
  subjects: ['asset'],
  params: z
    .object({
      number: z.string().max(200),
      name: z.string().max(500),
      value: entryParams.shape.amount,
    })
    .strict(),
  answer: () => originAnswer,
  prompt: (_subject, params) =>
    `De unde provine mijlocul fix ${params.number} ${params.name}, de ${roAmount(params.value)} lei: a fost cumpărat sau realizat pentru activitate (chiar dacă l-a plătit titularul din banii lui) ori era deja în patrimoniul personal al titularului? Amortizarea bunurilor din patrimoniul personal nu se deduce (Codul fiscal art. 68 alin. (7) lit. k1)).`,
  evidence: () => [],
};

/** The holder as the D212 names them; the CNP is recorded apart, sealed (`parties.recordCnp`). */
export const holderDetails = z
  .object({
    lastName: z.string().trim().min(1).max(100),
    /** The initial of the father's first name, when the holder uses one. */
    initial: z.string().trim().min(1).max(3).optional(),
    firstName: z.string().trim().min(1).max(100),
    /** The fiscal domicile (adresa_c): the holder's, not the activity's seat. */
    address: z.string().trim().min(3).max(200),
    phone: z.string().trim().min(1).max(15).optional(),
    email: z.string().trim().min(1).max(200).optional(),
  })
  .strict();
export type HolderDetails = z.infer<typeof holderDetails>;

/** The holder as a person states them: with the partner record that holds their CNP. */
export const holderAnswer = holderDetails.extend({ partyId: z.uuid().optional() }).strict();
export type HolderAnswer = z.infer<typeof holderAnswer>;

export const pitHolder: QuestionKind<Record<string, never>, HolderAnswer> = {
  id: 'pit.holder',
  summary:
    "Who holds the PFA or II: the name and the fiscal domicile their D212 declares. The return takes them from the answer; the CNP is never asked here (parties.recordCnp seals it on the holder's partner record, which `partyId` names; `pfa.holder` reads both back).",
  holds: 'untilChanged',
  subjects: ['company'],
  params: z.object({}).strict(),
  answer: () => holderAnswer,
  prompt: () =>
    'Cine este titularul? Indicați numele, prenumele și domiciliul fiscal, așa cum apar în declarația unică. CNP-ul nu se scrie aici: se înregistrează separat, criptat, în fișa partenerului.',
  evidence: () => [],
  dataClasses: ['personal'],
};
