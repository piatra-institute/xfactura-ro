import { and, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import { financialYearOf, type Issue, type Loaded, type PostedEntry } from 'xfactura-core/kernel';
import { lei, roDate } from 'xfactura-core/ro/texts';
import { periodName } from 'xfactura-core/ro/vat-periods';
import type { Transaction } from '../db/database';
import { assets, entries, lines, proposals } from '../db/schema';
import { entryStands } from './ledger';

/*
 * What a storno must wait for, or leaves to be booked again, when the entries that depend on the
 * reversed one hold no open item or stock layer that would refuse it: work computed month after
 * month, the closing of a year, and the registers kept beside the ledger.
 */

export interface StandingEntry {
  subject: string;
  id: string;
  number: number;
  date: string;
}

/** The standing entries whose subject begins with `prefix`, the latest first. */
export async function standingEntries(
  tx: Transaction,
  companyId: string,
  prefix: string,
): Promise<StandingEntry[]> {
  return tx
    .select({
      subject: proposals.subjectKey,
      id: entries.id,
      number: entries.number,
      date: entries.date,
    })
    .from(proposals)
    .innerJoin(
      entries,
      and(eq(entries.companyId, proposals.companyId), eq(entries.proposalId, proposals.id)),
    )
    .where(
      and(
        eq(proposals.companyId, companyId),
        gte(proposals.subjectKey, prefix),
        sql`${proposals.subjectKey} < ${`${prefix}\uffff`}`,
        entryStands('"acc_entries"'),
      ),
    )
    .orderBy(desc(entries.date), desc(entries.seq));
}

const note = ({ number, date }: StandingEntry) => `nota nr. ${number} din ${roDate(date)}`;

/** Work booked month by month from what the ledger holds: a month taken back under a later one can
 * be booked again neither whole nor in its place. */
const monthly: Record<string, string> = {
  depreciation: 'Amortizarea',
  'deferrals-release': 'Reluarea sumelor în avans',
  'loans-accrue': 'Dobânda împrumuturilor',
};

/** The entries of a year's closing, in the order they are made. */
const yearSteps = [
  { prefix: 'year-result', name: 'închiderea conturilor de venituri și cheltuieli' },
  { prefix: 'legal-reserve', name: 'constituirea rezervei legale' },
  { prefix: 'year-transfer', name: 'preluarea rezultatului în contul 117' },
];

export async function reversalOrderIssues(
  tx: Transaction,
  companyId: string,
  {
    entry,
    subject,
    date,
    loaded,
  }: { entry: PostedEntry; subject: string; date: string; loaded: Loaded },
): Promise<Issue[]> {
  const [kind = '', key = ''] = subject.split(':');
  const issues: Issue[] = [];
  const after = (message: string, first: readonly StandingEntry[]) =>
    issues.push({
      code: 'REVERSAL_ORDER',
      severity: 'block',
      message,
      details: { entries: first.map(({ id }) => id) },
    });

  if (monthly[kind]) {
    const later = (await standingEntries(tx, companyId, `${kind}:`)).filter(
      (item) => item.subject.split(':')[1]! > key,
    );
    if (later.length)
      after(
        `${monthly[kind]} se calculează de la o lună la alta. Stornați întâi ${later.length === 1 ? 'luna următoare' : 'lunile următoare, în această ordine'}: ${later.map((item) => `${periodName(item.subject.split(':')[1]!)} (${note(item)})`).join(', ')}. Apoi stornați ${periodName(key)}.`,
        later,
      );
  }
  if (subject.startsWith('production:wip:')) {
    // It takes out of the register the work in progress of before its month. A costing booked since
    // brought more of it, which booking this again would take out too.
    const [month, costings, opened] = [
      subject.split(':')[2]!,
      await standingEntries(tx, companyId, 'production:cost:'),
      await standingEntries(tx, companyId, 'production:wip:'),
    ];
    const monthOf = (item: StandingEntry) => item.subject.split(':')[2]!;
    const later = [
      ...costings.filter((item) => monthOf(item) >= month),
      ...opened.filter((item) => monthOf(item) > month),
      // A month's costing is made on its last day, what it began with on its first.
    ].sort((a, b) => (a.date < b.date ? 1 : -1));
    if (later.length)
      after(
        `Producția în curs se calculează de la o lună la alta. Stornați întâi${later.length > 1 ? ', în această ordine' : ''}: ${later.map((item) => `${item.subject.startsWith('production:cost:') ? 'calculația' : 'reluarea producției în curs'} pentru ${periodName(monthOf(item))} (${note(item)})`).join(', ')}. Apoi stornați această înregistrare.`,
        later,
      );
  }
  if (kind === 'depreciation' || kind === 'impairment.assets') {
    // The assets it names, whose disposal cleared what it booked (28x, 29x).
    const named = new Set(
      entry.lines.flatMap((line) => line.analytics?.item?.replace(/^impairment:/, '') ?? []),
    );
    const removed = (await standingEntries(tx, companyId, 'asset-disposal:')).filter((item) =>
      named.has(item.subject.split(':')[1]!),
    );
    if (removed.length) {
      const cards = await tx
        .select({ id: assets.id, number: assets.number })
        .from(assets)
        .where(
          and(
            eq(assets.companyId, companyId),
            inArray(
              assets.id,
              removed.map((item) => item.subject.split(':')[1]!),
            ),
          ),
        );
      const numbers = new Map(cards.map((card) => [card.id, card.number]));
      after(
        `Stornați întâi scoaterea din evidență, care cuprinde această ${kind === 'depreciation' ? 'amortizare' : 'ajustare pentru depreciere'}: ${removed.map((item) => `${numbers.get(item.subject.split(':')[1]!)} (${note(item)})`).join(', ')}.`,
        removed,
      );
    }
  }

  const step = yearSteps.findIndex(({ prefix }) => prefix === kind);
  if (step >= 0) {
    const later: string[] = [];
    const first: StandingEntry[] = [];
    for (const { prefix, name } of yearSteps.slice(step + 1).reverse())
      for (const item of await standingEntries(tx, companyId, `${prefix}:${key}`)) {
        later.push(`${name} (${note(item)})`);
        first.push(item);
      }
    if (first.length)
      after(
        `Stornați întâi${first.length > 1 ? ', în această ordine' : ''}: ${later.join(', ')}. Apoi stornați această înregistrare.`,
        first,
      );
    const year = financialYearOf(loaded, entry.date);
    // The year's own balances are read at these dates: a storno dated later would leave them as
    // they were and carry the year's result into another one.
    if (year?.closed)
      issues.push({
        code: 'YEAR_CLOSED',
        severity: 'block',
        message: `Exercițiul ${year.to.slice(0, 4)} este închis. Dacă situațiile financiare nu au fost depuse, redeschideți exercițiul și lunile închise, apoi stornați la ${roDate(entry.date)}. Dacă au fost depuse, înregistrarea nu se mai stornează: eroarea se corectează în exercițiul curent, pe seama rezultatului reportat (contul 1174).`,
      });
    else if (date !== entry.date)
      issues.push({
        code: 'REVERSAL_YEAR_DATE',
        severity: 'block',
        message: `Înregistrarea ține de încheierea exercițiului și se stornează la data ei: ${roDate(entry.date)}.`,
        path: 'date',
      });
  } else {
    const year = kind === 'inventory' ? financialYearOf(loaded, entry.date) : undefined;
    // The differences of the annual inventory are booked again on its date: a storno dated later
    // would leave them in the year twice.
    if (year && !year.closed && entry.date === year.to && date !== entry.date)
      issues.push({
        code: 'REVERSAL_YEAR_DATE',
        severity: 'block',
        message: `Diferențele de inventariere se stornează la data la care au fost înregistrate: ${roDate(entry.date)}.`,
        path: 'date',
      });
    else issues.push(...priorYearIssues(entry, date, loaded));
  }
  if (kind === 'year-transfer') {
    // The profit it brought to 1171, once dividends were paid out of it.
    const brought = entry.lines.reduce(
      (sum, line) =>
        line.account.startsWith('1171') ? sum + (line.side === 'C' ? line.bani : -line.bani) : sum,
      0n,
    );
    const distributed = (await standingEntries(tx, companyId, 'dividends:')).filter(
      (item) => item.date >= entry.date,
    );
    if (brought > 0n && distributed.length && (await balance(tx, companyId, '1171')) > -brought)
      after(
        `Din rezultatul preluat prin această înregistrare s-au repartizat dividende. Stornați întâi repartizarea: ${distributed.map(note).join(', ')}.`,
        distributed,
      );
  }

  if (kind === 'payroll')
    issues.push({
      code: 'REVERSAL_PAYROLL',
      severity: 'ack',
      message: `După stornare, statul de plată pentru ${periodName(key)} trebuie înregistrat din nou. Până atunci, declarația 112 pentru această lună nu se poate pregăti.`,
    });
  if (kind === 'asset-disposal') {
    const [card] = await tx
      .select({ number: assets.number })
      .from(assets)
      .where(and(eq(assets.companyId, companyId), eq(assets.id, key)));
    issues.push({
      code: 'REVERSAL_ASSET_DISPOSED',
      severity: 'ack',
      message: `În registru, mijlocul fix ${card?.number ?? ''} rămâne scos din funcțiune. După stornare, înregistrați din nou scoaterea lui din evidență.`,
    });
  } else if (entry.journalCode !== 'DESCHIDERE')
    issues.push(...(await cardsLeftIssues(tx, companyId, entry)));
  return issues;
}

/** The storno of a past year's expenses or revenue dated in a later one, whose result it would
 * change: a past year's error goes on 1174 (`correction.priorYear`), an insignificant one on the
 * current result only where the approved policies allow it (OMFP nr. 1.802/2014 pct. 67). */
function priorYearIssues(entry: PostedEntry, date: string, loaded: Loaded): Issue[] {
  const year = financialYearOf(loaded, entry.date);
  if (!year || date <= year.to || !entry.lines.some((line) => /^[67]/.test(line.account)))
    return [];
  const name = year.to.slice(0, 4);
  return [
    {
      code: 'REVERSAL_PRIOR_YEAR',
      severity: 'ack',
      message: `Înregistrarea are cheltuieli sau venituri ale exercițiului ${name}, iar stornarea la ${roDate(date)} ar schimba rezultatul altui exercițiu. ${
        year.closed
          ? 'O eroare a unui exercițiu precedent se corectează pe seama rezultatului reportat (contul 1174).'
          : `Exercițiul ${name} este încă deschis: stornați la o dată din acel exercițiu. Dacă situațiile lui financiare au fost deja aprobate, eroarea se corectează pe seama rezultatului reportat (contul 1174).`
      } Confirmați stornarea la această dată numai dacă eroarea este nesemnificativă, iar politicile contabile aprobate permit corectarea ei pe seama contului de profit și pierdere.`,
    },
  ];
}

/** An account's balance, debit less credit, over every entry. */
async function balance(tx: Transaction, companyId: string, account: string) {
  const [row] = await tx
    .select({
      bani: sql<bigint>`coalesce(sum(case when ${lines.side} = 'D' then ${lines.bani} else -${lines.bani} end), 0)`.mapWith(
        BigInt,
      ),
    })
    .from(lines)
    .where(
      and(
        eq(lines.companyId, companyId),
        gte(lines.account, account),
        sql`${lines.account} < ${`${account}\uffff`}`,
      ),
    );
  return row!.bani;
}

/** The storno of what brought an asset into the books while its card stays in the register, which
 * goes on being depreciated: told by the account no longer holding its cards' value. */
async function cardsLeftIssues(
  tx: Transaction,
  companyId: string,
  entry: PostedEntry,
): Promise<Issue[]> {
  const brought = new Map<string, bigint>();
  for (const line of entry.lines)
    if (/^2[01]/.test(line.account))
      brought.set(
        line.account,
        (brought.get(line.account) ?? 0n) + (line.side === 'D' ? line.bani : -line.bani),
      );
  const issues: Issue[] = [];
  for (const [account, bani] of brought) {
    if (bani <= 0n) continue;
    const removed = new Set(
      (await standingEntries(tx, companyId, 'asset-disposal:')).map(
        (item) => item.subject.split(':')[1],
      ),
    );
    const cards = (
      await tx
        .select({ id: assets.id, number: assets.number, value: assets.valueBani })
        .from(assets)
        .where(and(eq(assets.companyId, companyId), eq(assets.account, account)))
        .orderBy(assets.number)
    ).filter((card) => !removed.has(card.id));
    const value = cards.reduce((sum, card) => sum + card.value, 0n);
    const held = await balance(tx, companyId, account);
    if (held < value || held - bani >= value) continue;
    issues.push({
      code: 'REVERSAL_ASSET_CARDS',
      severity: 'ack',
      message: `După stornare, contul ${account} rămâne cu ${lei(held - bani)} lei, iar mijloacele fixe din registru pe acest cont (${cards.map((card) => card.number).join(', ')}) au valoarea de ${lei(value)} lei. Stornarea nu schimbă registrul, iar amortizarea lor continuă: înregistrați din nou intrarea bunului.`,
      details: { account },
    });
  }
  return issues;
}
