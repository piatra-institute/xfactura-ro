import type { Issue, JsonValue } from '../../kernel';
import { formatMoney } from '../../money';
import { questionIssue, type QuestionKindId } from '../../questions/kinds';
import type { LocalDate } from '../../time';
import { lei as leiText, roAmount, roDate } from '../texts';
import {
  commonVehicleCost,
  dueToAuthority,
  namesVehicle,
  suggestsVehicleCost,
  vehicleSubject,
} from '../vehicles';
import { isTreasury, type LedgerEntry, type LedgerItem } from './journal';
import { classifyMarked, natureOf, type NatureCatalogue } from './natures';

/*
 * What the accounts of single-entry books leave open for the income tax of a PFA, II or IF: a
 * cost whose amount the law limits by a fact nobody stated. The register asks and is not final
 * until a person answers; it never settles a doubt by the account someone picked.
 */

export interface DoubtEntry extends LedgerEntry {
  /** What the entry's document, statement or description says. */
  texts: readonly string[];
  /** Those of the texts that are the payee's name or the bank's codes, not the payer's words. */
  aside?: readonly string[];
  /** Whether the bank paid it to an account opened at the State Treasury. */
  toTreasury: boolean;
  /** The largest price of one unit among its document's lines, as an expense (the whole line
   * when it gives no quantity), or null when no line is known. */
  largestUnit: bigint | null;
  /** What a person said about the entry: not a vehicle's, the accounts on which it paid a tax of
   * the business, and whether the purchase is a fixed asset. */
  notVehicle?: boolean;
  /** What was said of all the costs that look like a vehicle's speaks for its date and leaves it
   * out, so it is asked about alone. */
  apart?: boolean;
  business?: readonly string[];
  asset?: boolean;
  /** What a person said of the year's purchases, when their question showed this one and their
   * answer reaches its day: whether any is a fixed asset. */
  yearAsset?: boolean;
}

export interface DoubtItem extends LedgerItem {
  /** Whether a treatment that computes the business's own liability opened it (payroll, VAT). */
  computed: boolean;
}

export interface Doubt {
  concern: 'use' | 'vehicle' | 'payment' | 'asset';
  issue: Issue;
}

/** Contributions and income tax by the account they are booked or owed on. */
const contributionAccounts = /^(645|646|6458|431|436|437|444|446|447)/;
/** Fees of the bank, never what the payment was for. */
const bankFee = /^627/;
/** What a payment order says when it pays the holder's own contributions or income tax. */
const ownWords =
  /\b(cas|cass|d ?212|declaratia unica|impozit(ul)? pe venit|impozit venit|contributi\w*|asigurari sociale|asigurari de sanatate)\b/;
/** Accounts a fixed asset is booked on when it is taken for a consumable: materials and small
 * inventory. Fuel, goods for resale, rents and services are none. */
const consumable = /^(6021|6023|6024|6028|603|604)/;
const folded = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const lei = (bani: bigint) => formatMoney(bani, 'RON');
const deductible = (kind: string | undefined) => kind === 'expense' || kind === 'limited';

/**
 * The doubts of a year's entries (payments, the charges they settle and the expense reports):
 *
 * - `use`: a vehicle's cost whose use nobody stated for its date (art. 68 alin. (7) lit. k));
 * - `vehicle`: the costs that look like a vehicle's and name none, one question for all of them
 *   that are surely one's (`commonVehicleCost`: fuel, insurance, tolls, parking, repairs), whatever
 *   their accounts and number; a cost that only may be one's is asked about alone;
 * - `payment`: a payment, by the business or by the holder for it, booked as a deductible expense
 *   that may be the holder's own CAS, CASS or income tax (alin. (7) lit. c); art. 118 alin. (2)
 *   lit. b)): one on a contribution's account, that says so, or, when no vehicle explains it, one
 *   to the Treasury or on 635. A town hall is paid into a Treasury account too, so the account is a
 *   question and never an answer. Whether a tax of the business is also a vehicle's comes after it;
 * - `asset`: a purchase taken for a consumable (alin. (7) lit. h)) at or above the value of art. 28
 *   alin. (2) lit. b) on its date, a vehicle's or not. The purchases of dates whose value `threshold` does not know
 *   (null) are one question a year, which names those it shows (`shown`); each is asked about once a person says one is an asset.
 */
export function pitDoubts(
  entries: readonly DoubtEntry[],
  items: ReadonlyMap<string, DoubtItem>,
  catalogue: NatureCatalogue,
  threshold: (date: LocalDate) => bigint | null,
): Doubt[] {
  const doubts: Doubt[] = [];
  /** What one question covers: the costs without a vehicle, and a year's purchases that no value
   * can be compared with. */
  type Together = {
    bani: bigint;
    largest: bigint;
    date: LocalDate;
    last: LocalDate;
    accounts: Set<string>;
    seqs: Set<number>;
    entries: { entryId: string; date: LocalDate; account: string; amount: string }[];
  };
  const named = (accounts: Set<string>) => [...accounts].sort().join(', ').slice(0, 200);
  let unplaced: Together | undefined;
  const years = new Map<string, Together>();
  const together = (
    held: Together | undefined,
    { id, date, seq }: Pick<DoubtEntry, 'id' | 'date' | 'seq'>,
    about: readonly { account: string; bani: bigint }[],
  ): Together => {
    const bani = about.reduce((sum, cost) => sum + cost.bani, 0n);
    return {
      bani: (held?.bani ?? 0n) + bani,
      largest: held && held.largest > bani ? held.largest : bani,
      date: held && held.date < date ? held.date : date,
      last: held && held.last > date ? held.last : date,
      accounts: new Set([...(held?.accounts ?? []), ...about.map((cost) => cost.account)]),
      seqs: new Set([...(held?.seqs ?? []), seq]),
      entries: [
        ...(held?.entries ?? []),
        {
          entryId: id,
          date,
          account: named(new Set(about.map((cost) => cost.account))),
          amount: lei(bani),
        },
      ],
    };
  };
  const uses = new Set<string>();
  for (const entry of entries) {
    // The holder paying for the business is a payment of the business.
    const paid = entry.lines.some(
      (line) => isTreasury(line.account) || line.account.startsWith('4551'),
    );
    const costs = entry.lines.flatMap((line) => {
      if (isTreasury(line.account)) return [];
      const item = line.openItem ? items.get(line.openItem) : undefined;
      if (item?.documentId) return [];
      const account = item?.controlAccount ?? line.account;
      const flow = line.side === 'C' ? line.bani : -line.bani;
      const nature = classifyMarked(catalogue, account, flow, line.mark);
      return flow < 0n && deductible(natureOf(nature)?.kind)
        ? [{ account, bani: -flow, nature, mark: line.mark, item }]
        : [];
    });
    type Cost = (typeof costs)[number];
    const ask = (
      concern: Doubt['concern'],
      code: string,
      kind: QuestionKindId,
      about: readonly Cost[],
      message: (amount: string, account: string) => string,
    ) => {
      if (!about.length) return;
      const amount = lei(about.reduce((sum, cost) => sum + cost.bani, 0n));
      const account = [...new Set(about.map((cost) => cost.account))].join(', ').slice(0, 200);
      const params: { [key: string]: JsonValue } = { account, amount, date: entry.date };
      doubts.push({
        concern,
        issue: questionIssue(code, message(roAmount(amount), account), {
          kind,
          subject: { kind: 'entry', id: entry.id },
          params,
        }),
      });
    };

    for (const cost of costs) {
      const vehicle = cost.mark?.vehicle;
      if (!vehicle || vehicle.use !== null || uses.has(vehicle.plate)) continue;
      if (!['expense.full', 'expense.vehicle'].includes(cost.nature)) continue;
      uses.add(vehicle.plate);
      doubts.push({
        concern: 'use',
        issue: questionIssue(
          'PIT_VEHICLE_USE',
          `Cheltuielile vehiculului ${vehicle.plate} se deduc integral doar dacă este folosit exclusiv în activitate, cu foaie de parcurs, sau dacă se află între excepțiile legii; altfel jumătate din ele nu se deduc (Codul fiscal art. 68 alin. (7) lit. k)). Nu este înregistrat cum era folosit la ${roDate(entry.date)}.`,
          {
            kind: 'vehicle.use',
            subject: vehicleSubject(vehicle.plate),
            params: { date: entry.date },
          },
        ),
      });
    }
    const common = (cost: Cost) =>
      commonVehicleCost(cost.account, entry.texts, entry.toTreasury, entry.aside);
    const due = (cost: Cost) => dueToAuthority(cost.account, entry.toTreasury);
    const like = costs.filter(
      (cost) =>
        !entry.notVehicle &&
        !cost.mark?.notVehicle &&
        cost.nature === 'expense.full' &&
        !cost.mark?.vehicle &&
        suggestsVehicleCost(cost.account, entry.texts) &&
        (!due(cost) || common(cost) || namesVehicle(entry.texts)),
    );
    // A vehicle's tax or toll paid to the Treasury is the vehicle's, not the holder's own.
    const ofVehicle = (cost: Cost) =>
      Boolean(cost.mark?.vehicle) || (like.includes(cost) && common(cost));
    const owners = paid
      ? costs.filter(
          (cost) =>
            !cost.item?.computed &&
            !entry.business?.includes(cost.account) &&
            !bankFee.test(cost.account) &&
            (contributionAccounts.test(cost.account) ||
              (due(cost) && !ofVehicle(cost)) ||
              entry.texts.some((text) => ownWords.test(folded(text)))),
        )
      : [];
    const least = threshold(entry.date);
    const assets =
      entry.asset === false
        ? []
        : costs.filter(
            (cost) =>
              ['expense.full', 'expense.vehicle'].includes(cost.nature) &&
              consumable.test(cost.account) &&
              (least === null ||
                (cost.bani >= least && (entry.largestUnit === null || entry.largestUnit >= least))),
          );
    const shared = entry.apart ? [] : like.filter(common);
    if (shared.length) unplaced = together(unplaced, entry, shared);
    ask(
      'payment',
      'PIT_OWNER_PAYMENT',
      'pit.payment',
      owners,
      (amount, account) =>
        `Plata de ${amount} lei din ${roDate(entry.date)}, înregistrată ca o cheltuială (contul ${account}), poate fi a contribuțiilor sau a impozitului pe venit ale titularului, care nu sunt cheltuieli ale activității (Codul fiscal art. 68 alin. (7) lit. c); CAS și CASS se deduc prin declarația unică, art. 118 alin. (2) lit. b)).`,
    );
    ask(
      'vehicle',
      'PIT_VEHICLE_UNNAMED',
      'pit.vehicle',
      // Whether it is an asset comes first: a machine of 9,000 lei is asked about once.
      like.filter((cost) => !shared.includes(cost) && !(least !== null && assets.includes(cost))),
      (amount, account) =>
        `Cheltuiala de ${amount} lei din ${roDate(entry.date)} (contul ${account}) pare să privească un vehicul, dar vehiculul nu este indicat: jumătate din ea nu se deduce dacă vehiculul nu este folosit exclusiv în activitate (Codul fiscal art. 68 alin. (7) lit. k)).`,
    );
    if (entry.asset !== false) {
      const about = assets;
      if (entry.asset && about.length)
        doubts.push({
          concern: 'asset',
          issue: {
            code: 'PIT_ASSET_EXPENSED',
            severity: 'block',
            message: `Achiziția de ${leiText(about.reduce((sum, cost) => sum + cost.bani, 0n))} lei din ${roDate(entry.date)} (contul ${[...new Set(about.map((cost) => cost.account))].join(', ')}) este un mijloc fix, după răspunsul primit, dar este înregistrată ca o cheltuială: stornați înregistrarea, refaceți-o pe un cont de imobilizări (21x) și întocmiți fișa mijlocului fix.`,
            details: { entryId: entry.id },
          },
        });
      else if (least === null && entry.yearAsset === undefined) {
        const income = entry.date.slice(0, 4);
        if (about.length) years.set(income, together(years.get(income), entry, about));
      } else if (least !== null || entry.yearAsset)
        ask('asset', 'PIT_ASSET_EXPENSE', 'pit.asset', about, (amount, account) =>
          least === null
            ? `Achiziția de ${amount} lei din ${roDate(entry.date)} (contul ${account}) poate fi un mijloc fix: aplicația nu are, pentru acea dată, valoarea de la care un bun folosit peste un an se amortizează (Codul fiscal art. 28 alin. (2) lit. b)), așa că nu o poate compara. Costul unui mijloc fix se deduce prin amortizare, nu la plată (art. 68 alin. (7) lit. h)).`
            : `Achiziția de ${amount} lei din ${roDate(entry.date)} (contul ${account}) atinge valoarea de ${leiText(least)} lei de la care un bun folosit peste un an este mijloc fix (Codul fiscal art. 28 alin. (2) lit. b)): costul lui se deduce prin amortizare, nu la plată (art. 68 alin. (7) lit. h)).`,
        );
    }
  }
  if (unplaced) {
    const { bani, date, entries: about } = unplaced;
    const listed = 200;
    const account = named(unplaced.accounts);
    doubts.push({
      concern: 'vehicle',
      issue: questionIssue(
        'PIT_VEHICLE_UNNAMED',
        `Cheltuielile de ${leiText(bani)} lei (conturile ${account}, prima din ${roDate(date)}) par să privească un vehicul, dar vehiculul nu este indicat: jumătate din ele nu se deduce dacă vehiculul nu este folosit exclusiv în activitate (Codul fiscal art. 68 alin. (7) lit. k)).`,
        {
          kind: 'pit.vehicle',
          subject: { kind: 'company', id: 'company' },
          params: {
            account,
            amount: lei(bani),
            date,
            covers: 'costs',
            entries: about.slice(0, listed),
            ...(about.length > listed ? { more: about.length - listed } : {}),
          },
        },
      ),
    });
  }
  for (const [income, { bani, largest, date, last, accounts, seqs }] of years)
    doubts.push({
      concern: 'asset',
      issue: questionIssue(
        'PIT_ASSET_EXPENSE',
        `Achizițiile înregistrate drept cheltuieli ${last === date ? `la ${roDate(date)}` : `între ${roDate(date)} și ${roDate(last)}`} (conturile ${named(accounts)}, în total ${leiText(bani)} lei, cea mai mare de ${leiText(largest)} lei) pot cuprinde mijloace fixe: aplicația nu are, pentru aceste date, valoarea de la care un bun folosit peste un an se amortizează (Codul fiscal art. 28 alin. (2) lit. b)), așa că nu le poate compara. Costul unui mijloc fix se deduce prin amortizare, nu la plată (art. 68 alin. (7) lit. h)).`,
        {
          kind: 'pit.asset',
          subject: { kind: 'year', id: income },
          params: {
            account: named(accounts),
            amount: lei(bani),
            date,
            covers: 'year',
            largest: lei(largest),
            last,
            shown: [...seqs].sort((a, b) => a - b),
          },
        },
      ),
    });
  return doubts;
}
