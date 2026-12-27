import { and, asc, desc, eq, gte, inArray, like, lte, notInArray, or, sql } from 'drizzle-orm';
import { hashOf } from 'xfactura-core/hash';
import { factInEffect, turnoverKey, type AccountTurnover, type Loaded } from 'xfactura-core/kernel';
import { LEDGER_CURRENCY, formatMoney } from 'xfactura-core/money';
import { booksSystemOf } from 'xfactura-core/ro/entity';
import { payRuleGap } from 'xfactura-core/ro/payroll';
import { assetDepreciation, depreciationAt } from 'xfactura-core/ro/treatments/assets';
import { invoiceKinds } from 'xfactura-core/ro/treatments/invoices';
import {
  determinedAccounts,
  microTax,
  microTaxOf,
  type MicroTaxInput,
} from 'xfactura-core/ro/treatments/micro-tax';
import { fxDifferenceAccounts } from 'xfactura-core/ro/treatments/indexed-differences';
import {
  microRoundsTax,
  notesTotal,
  periodTax,
  unstatedNotes,
} from 'xfactura-core/ro/treatments/tax-rounds';
import { RuleGapError, type RuleContext } from 'xfactura-core/rules';
import { addDays, addMonths, monthEnd, type LocalDate, type Month } from 'xfactura-core/time';
import type { Transaction } from '../db/database';
import {
  anafConnections,
  approvals,
  bankStatements,
  dispositions,
  documentLinks,
  documents,
  employmentTerms,
  entries,
  fiscalYears,
  lines,
  payrollLines,
  payrollRunEvents,
  payrollRuns,
  proposals,
  proposalVersions,
  spvSyncWindows,
  treasuryAccounts,
} from '../db/schema';
import { confirmedBefore } from '../kernel/close-acknowledgement';
import { documentBooked, holdsSubject, linesUnder } from '../kernel/ledger';
import { missingWorkSteps } from '../kernel/missing-work-steps';
import { closedMonths, type CloseCheck, type Finding, type FindingSteps } from '../kernel/periods';
import { payClasses } from '../kernel/personal';
import { standingEntries } from '../kernel/reversal-order';
import { groupLinkKinds } from '../kernel/sources';
import { beforeClosing, loadState } from '../kernel/state';
import {
  countLabel,
  documentKindName,
  parameterName,
  periodLabel,
  periodName,
  ruleGapReasonName,
  textLabel,
} from '../kernel/work-names';
import { taxBooks } from './d100';
import { postedRun } from './payroll';
import { bucharestMidnight, covered, MAX_WINDOW_MS, waitingMessages } from './spv';
import { heldVat } from './vat-held';
import type { ReviewItem } from './yearend';

/*
 * What a month's close would leave out: the work its records say is due and the books do not
 * hold. Each check names the document, contract or account and the operation that resolves it,
 * and never states the missing amount.
 *
 * What makes the books or a return wrong blocks: an e-Factura invoice not booked, a payroll, VAT,
 * micro or profit tax and depreciation not posted, a bank account whose days without a statement
 * the books nevertheless move, SPV messages ANAF still lists and nobody read. What a company may
 * legitimately not have waits for a person's confirmation with a reason (`Finding.acknowledge`):
 * SPV messages the engine did not read and no longer can, a statement of a dormant account, a tax
 * the engine does not compute or that the person's determinations may bring to zero, VAT of a
 * period cut short. What the records only hint at is a warning: an invoice known only from its
 * PDF, revenue without a tax regime, bank entries without a bank account.
 */

type Rules = (tx: Transaction, companyId: string) => Promise<RuleContext>;

/** What a close of `month` settles for good. */
interface Scope {
  /** `month` and the empty months it covers: since a close covers every earlier month, those after
   * the latest closed month and since the books' first day. An earlier open month with entries is
   * left out: it must be closed first (`EARLIER_OPEN`) and answers for itself. */
  months: Month[];
  /** The empty months just before those, closed since the last entry: such a close had nothing for
   * a person to vouch for, so the questions it left are asked by the next one with entries. */
  unasked: Month[];
  /** The latest closed month, when `months` follow it with none left between them. */
  after: Month | null;
}

async function scopeOf(tx: Transaction, companyId: string, month: Month): Promise<Scope> {
  const first = (await firstDay(tx, companyId))?.slice(0, 7) as Month | undefined;
  if (!first) return { months: [month], unasked: [], after: null };
  const closed = (await closedMonths(tx, companyId, { before: month })).at(-1)?.month as
    Month | undefined;
  const from = closed && closed >= first ? addMonths(closed, 1) : first;
  const used = new Set(
    (
      await tx
        .selectDistinct({ period: entries.period })
        .from(entries)
        .where(and(eq(entries.companyId, companyId), gte(entries.period, first)))
    ).map((row) => row.period),
  );
  const months: Month[] = [];
  for (let item = from; item < month; item = addMonths(item, 1))
    if (!used.has(item)) months.push(item);
  const unasked: Month[] = [];
  for (let item = addMonths(from, -1); item >= first && !used.has(item); item = addMonths(item, -1))
    unasked.unshift(item);
  return {
    months: [...months, month],
    unasked,
    after: closed && (months[0] ?? month) === from ? closed : null,
  };
}

/** The books' first day: the start of the first financial year. What is dated before it belongs
 * to the books kept elsewhere, whose balances the opening carries. */
async function firstDay(tx: Transaction, companyId: string) {
  const [first] = await tx
    .select({ from: sql<string | null>`min(${fiscalYears.from})` })
    .from(fiscalYears)
    .where(and(eq(fiscalYears.companyId, companyId), eq(fiscalYears.kind, 'financial')));
  return (first?.from ?? null) as LocalDate | null;
}

/** The posted entries that stand under a subject prefix, by subject. */
async function posted(tx: Transaction, companyId: string, prefix: string) {
  return new Map(
    (await standingEntries(tx, companyId, prefix)).map((entry) => [entry.subject, entry.id]),
  );
}

/** Whether the books hold an entry on accounts of classes 6 and 7 under `prefixes` between two
 * dates, their closing to 121 left aside. */
async function moved(
  tx: Transaction,
  companyId: string,
  prefixes: readonly string[],
  from: string,
  to: string,
) {
  const [entry] = await tx
    .select({ id: entries.id })
    .from(lines)
    .innerJoin(entries, and(eq(entries.companyId, lines.companyId), eq(entries.id, lines.entryId)))
    .where(
      and(
        linesUnder(companyId, prefixes),
        gte(entries.date, from),
        lte(entries.date, to),
        beforeClosing(companyId),
      ),
    )
    .limit(1);
  return !!entry;
}

/** The first few of a list, for a message. */
const listed = (names: string[], shown = 5) =>
  names.length > shown
    ? `${names.slice(0, shown).join(', ')} și încă ${names.length - shown}`
    : names.join(', ');

/** Days as the runs they make. */
function runsOf(days: readonly LocalDate[]) {
  const runs: { from: LocalDate; to: LocalDate }[] = [];
  for (const day of days) {
    const last = runs.at(-1);
    if (last && addDays(last.to, 1) === day) last.to = day;
    else runs.push({ from: day, to: day });
  }
  return runs;
}
const daysLabel = (days: readonly LocalDate[]) =>
  listed(runsOf(days).map((run) => (run.from === run.to ? run.from : `${run.from} – ${run.to}`)));

/** The months' days, from the books' first one. */
function* daysOf(months: readonly Month[], start: LocalDate | null) {
  for (const month of months)
    for (let day = `${month}-01` as LocalDate; day <= monthEnd(month); day = addDays(day, 1))
      if (!start || day >= start) yield day;
}

/** The calendar quarter a month is in. */
const vatQuarter = (month: Month) =>
  `${month.slice(0, 4)}-Q${Math.ceil(Number(month.slice(5, 7)) / 3)}`;

const spanName = (months: readonly Month[]) =>
  months.length > 1
    ? `perioada ${periodName(months[0]!)} – ${periodName(months.at(-1)!)}`
    : `luna ${periodName(months[0]!)}`;

const quarterOf = (month: Month) =>
  Number(month.slice(5, 7)) % 3 === 0
    ? `${month.slice(0, 4)}-Q${Number(month.slice(5, 7)) / 3}`
    : null;
/** The months from a year's first day to the end of `month`. */
const monthsBetween = (from: string, month: Month) =>
  (Number(month.slice(0, 4)) - Number(from.slice(0, 4))) * 12 +
  Number(month.slice(5, 7)) -
  Number(from.slice(5, 7)) +
  1;

// The micro tax's base is read without its partner and evidence, a person's to name: a stand-in
// takes their place in the input.
const standIn = '00000000-0000-4000-8000-000000000000';

/** The open proposals of the subjects, with what each waits for, and those of none. */
async function openProposals(tx: Transaction, companyId: string, subjects: readonly string[]) {
  const found = new Map<string, NonNullable<FindingSteps['proposals']>[number]>();
  if (!subjects.length) return found;
  const rows = await tx
    .select({
      subject: proposals.subjectKey,
      id: proposals.id,
      version: proposalVersions.version,
      effectHash: proposalVersions.effectHash,
      blocking: proposalVersions.blocking,
      approved: sql<number>`exists (select 1 from ${approvals} a
        where a.company_id = "acc_proposals"."company_id" and a.proposal_id = "acc_proposals"."id"
          and a.version = ${proposalVersions.version})`,
    })
    .from(proposals)
    .innerJoin(
      proposalVersions,
      and(
        eq(proposalVersions.companyId, proposals.companyId),
        eq(proposalVersions.proposalId, proposals.id),
      ),
    )
    .where(
      and(
        eq(proposals.companyId, companyId),
        inArray(proposals.subjectKey, [...subjects]),
        holdsSubject('"acc_proposals"'),
        sql`not exists (select 1 from ${entries} e
          where e.company_id = "acc_proposals"."company_id"
            and e.proposal_id = "acc_proposals"."id")`,
      ),
    )
    .orderBy(asc(proposalVersions.version));
  // The latest version decides.
  for (const row of rows)
    found.set(row.subject, {
      id: row.id,
      version: row.version,
      effectHash: row.effectHash,
      state: row.blocking ? 'blocked' : row.approved ? 'approved' : 'waiting',
    });
  return found;
}
const proposalStates = {
  waiting: 'propunerea așteaptă aprobarea',
  approved: 'propunerea este aprobată și necontabilizată',
  blocked: 'propunerea are probleme de rezolvat',
};

/**
 * Invoices dated in the months, received or sent, without a posted entry, unless a person decided
 * they need none (`work.dispose` with `no_booking`, on any copy of the document). One with an
 * electronic copy blocks; one known only from its PDF, a photo or another program is a warning:
 * its electronic original may be booked under another number, or it may not be the company's. A
 * document of a month already closed is not this close's: it stays on the worklist and in the
 * year-end's review.
 */
async function unbookedInvoices(
  tx: Transaction,
  companyId: string,
  { months }: Scope,
): Promise<Finding[]> {
  const kinds = sql.raw(groupLinkKinds.map((kind) => `'${kind}'`).join(', '));
  const start = await firstDay(tx, companyId);
  const root = sql`coalesce((select g.to_id from ${documentLinks} g
    where g.company_id = "acc_documents"."company_id" and g.from_id = "acc_documents"."id"
      and g.kind in (${kinds})), "acc_documents"."id")`;
  const rows = await tx
    .select({
      id: documents.id,
      root: sql<string>`${root}`,
      kind: documents.kind,
      number: documents.number,
      date: documents.docDate,
      month: sql<string>`substr(${documents.docDate}, 1, 7)`,
      authority: documents.authority,
    })
    .from(documents)
    .where(
      and(
        eq(documents.companyId, companyId),
        sql`${documents.kind} in ${Object.values(invoiceKinds)}`,
        gte(documents.docDate, start && start > `${months[0]}-01` ? start : `${months[0]}-01`),
        lte(documents.docDate, monthEnd(months.at(-1)!)),
        sql`not ${documentBooked(documents.companyId, documents.id, { postedOnly: true })}`,
        sql`not exists (select 1 from ${documentLinks} s
          where s.company_id = "acc_documents"."company_id" and s.to_id = "acc_documents"."id"
            and s.kind = 'supersedes')`,
        sql`not exists (select 1 from ${dispositions} d
          where d.company_id = "acc_documents"."company_id" and d.subject_kind = 'document'
            and d.disposition = 'no_booking' and (d.subject_id = ${root} or exists (
              select 1 from ${documentLinks} m where m.company_id = d.company_id
                and m.from_id = d.subject_id and m.to_id = ${root} and m.kind in (${kinds}))))`,
      ),
    )
    .orderBy(asc(documents.docDate), asc(documents.id));
  const missing = new Map<string, { row: (typeof rows)[number]; copies: string[]; xml: boolean }>();
  for (const row of rows) {
    if (!months.includes(row.month as Month)) continue;
    const group = missing.get(row.root) ?? { row, copies: [row.root], xml: false };
    if (!group.copies.includes(row.id)) group.copies.push(row.id);
    // Read from the SPV, uploaded as its XML, or issued by the company through the engine.
    if (['efactura', 'ubl_upload', 'issued'].includes(row.authority ?? '')) group.xml = true;
    missing.set(row.root, group);
  }
  if (!missing.size) return [];
  const open = await openProposals(
    tx,
    companyId,
    [...missing.values()].flatMap(({ copies }) => copies.map((id) => `document:${id}`)),
  );
  const about = (xml: boolean) => {
    const items = [...missing].filter(([, group]) => group.xml === xml);
    const states = items.map(([, { copies }]) =>
      copies.flatMap((id) => open.get(`document:${id}`) ?? []).at(0),
    );
    return {
      names: listed(
        items.map(([rootId, { row }], index) => {
          const state = states[index];
          return `${documentKindName(row.kind)} ${row.number ?? rootId} din ${row.date}${state ? ` (${proposalStates[state.state]})` : ''}`;
        }),
      ),
      count: items.length,
      items: items.map(([rootId]) => rootId),
      steps: {
        proposals: states.flatMap((state) => state ?? []),
        unproposed: states.some((state) => !state),
      },
    };
  };
  const [electronic, others] = [about(true), about(false)];
  return [
    ...(electronic.count
      ? [
          {
            code: 'EFACTURA_UNBOOKED',
            severity: 'block' as const,
            message: `Facturi electronice neînregistrate: ${electronic.names}. Înregistrați-le; dacă una nu trebuie înregistrată, o persoană o marchează astfel în lista de lucru, cu motivul.`,
            count: electronic.count,
            items: electronic.items,
            steps: electronic.steps,
          },
        ]
      : []),
    ...(others.count
      ? [
          {
            code: 'INVOICE_UNBOOKED',
            severity: 'warn' as const,
            message: `Facturi fără exemplar electronic, neînregistrate: ${others.names}. Verificați dacă originalul lor este în SPV și înregistrați-le sau marcați-le în lista de lucru ca documente care nu se înregistrează.`,
            count: others.count,
            items: others.items,
            steps: others.steps,
          },
        ]
      : []),
  ];
}

/**
 * The SPV messages of the months' days that no sync covers. Every taxable person established in
 * Romania receives its suppliers' invoices there (OUG nr. 120/2021 art. 10), whether or not it is
 * registered for VAT, so nothing else shows that the months' purchases are all in the books. Days
 * ANAF still lists are one reading away and block. For those it no longer lists, and for a company
 * that never connected, a person confirms how the invoices were brought in. A message ANAF listed
 * and did not deliver blocks until it is read or a person sets it aside (`waitingMessages`).
 */
async function spvUnread(
  tx: Transaction,
  companyId: string,
  { months }: Scope,
  now: number,
): Promise<Finding[]> {
  const windows = await tx
    .select({ from: spvSyncWindows.from, to: spvSyncWindows.to })
    .from(spvSyncWindows)
    .where(eq(spvSyncWindows.companyId, companyId));
  const starts = new Map<LocalDate, number>();
  const startOf = (day: LocalDate) => {
    const known = starts.get(day) ?? bucharestMidnight(day);
    starts.set(day, known);
    return known;
  };
  const isListed = (day: LocalDate) => startOf(day) >= now - MAX_WINDOW_MS;
  const listedDays = MAX_WINDOW_MS / 86_400_000;
  const month = months.at(-1)!;
  if (!windows.length) {
    const span = spanName(months);
    const [connected] = await tx
      .select({ seq: anafConnections.seq })
      .from(anafConnections)
      .where(eq(anafConnections.companyId, companyId))
      .limit(1);
    if (connected && isListed(monthEnd(month)))
      return [
        {
          code: 'SPV_NEVER_SYNCED',
          severity: 'block',
          message: `Compania este conectată la SPV, dar mesajele din ${span} nu au fost preluate: preluați-le din SPV.`,
        },
      ];
    return [
      {
        code: 'SPV_NEVER_SYNCED',
        severity: 'warn',
        acknowledge: true,
        facts: hashOf({ months: [...months], connected: !!connected }),
        message: connected
          ? `Mesajele SPV din ${span} nu au fost preluate, iar ANAF nu le mai afișează după ${listedDays} de zile: importați arhivele descărcate din SPV sau confirmați cum au fost verificate facturile primite.`
          : `Mesajele din SPV nu au fost preluate niciodată în aplicație, deci facturile primite prin e-Factura în ${span} pot lipsi din registre: conectați compania la SPV și preluați mesajele sau confirmați cum au fost verificate facturile primite.`,
      },
    ];
  }
  const days = [...daysOf(months, await firstDay(tx, companyId))].filter(
    (day) => !covered(windows, startOf(day), startOf(addDays(day, 1))),
  );
  const unread = days.filter(isListed);
  const gone = days.filter((day) => !isListed(day));
  const about = (list: readonly LocalDate[]) => {
    const [first, ...rest] = runsOf(list);
    return !rest.length && first!.from === first!.to
      ? `din ${daysLabel(list)}`
      : `din zilele ${daysLabel(list)}`;
  };
  const undelivered = (await waitingMessages(tx, companyId)).filter(
    ({ message, aside, read }) =>
      !aside &&
      !read &&
      message.createdAt >= startOf(`${months[0]!}-01` as LocalDate) &&
      message.createdAt < startOf(addDays(monthEnd(month), 1)),
  );
  return [
    ...(unread.length
      ? [
          {
            code: 'SPV_COVERAGE_GAP',
            severity: 'block' as const,
            message: `Mesajele SPV ${about(unread)} nu au fost preluate: preluați-le din SPV.`,
          },
        ]
      : undelivered.length
        ? [
            {
              code: 'SPV_COVERAGE_GAP',
              severity: 'block' as const,
              message: `ANAF nu a livrat toate mesajele SPV din ${spanName(months)}: vedeți lista de lucru.`,
            },
          ]
        : []),
    ...(gone.length
      ? [
          {
            code: 'SPV_COVERAGE_GAP',
            severity: 'warn' as const,
            acknowledge: true as const,
            facts: hashOf({ days: gone }),
            message: `Mesajele SPV ${about(gone)} nu au fost preluate, iar ANAF nu le mai afișează după ${listedDays} de zile: importați arhivele descărcate din SPV sau confirmați cum au fost verificate facturile primite.`,
          },
        ]
      : []),
  ];
}

/**
 * Days of the months without a statement, per bank account in use. Two statements whose balances
 * continue each other cover the days between them: some banks issue none for days without
 * movements. Days on which the books move the account need their statement; the quiet accounts' are
 * confirmed by a person, all at once. Entries on a bank ledger account no registered account keeps
 * have nothing to compare them with: a warning.
 */
async function missingStatements(
  tx: Transaction,
  companyId: string,
  { months }: Scope,
): Promise<Finding[]> {
  const accounts = await tx
    .select()
    .from(treasuryAccounts)
    .where(and(eq(treasuryAccounts.companyId, companyId), eq(treasuryAccounts.kind, 'bank')))
    .orderBy(asc(treasuryAccounts.name), asc(treasuryAccounts.id));
  const start = await firstDay(tx, companyId);
  const findings: Finding[] = [];
  const quiet: { id: string; name: string; days: LocalDate[] }[] = [];
  for (const account of accounts) {
    const statements = await tx
      .select()
      .from(bankStatements)
      .where(
        and(
          eq(bankStatements.companyId, companyId),
          eq(bankStatements.treasuryAccountId, account.id),
        ),
      )
      .orderBy(asc(bankStatements.from), asc(bankStatements.to));
    const held = statements.map((row) => ({ from: row.from, to: row.to }));
    for (let index = 1; index < statements.length; index++) {
      const [earlier, later] = [statements[index - 1]!, statements[index]!];
      if (earlier.closingMinor === later.openingMinor && earlier.to < later.from)
        held.push({ from: earlier.to, to: later.from });
    }
    const bare = [...daysOf(months, start)].filter(
      (day) => day >= account.openedOn && !held.some((span) => span.from <= day && day <= span.to),
    );
    if (!bare.length) continue;
    const gaps = runsOf(bare);
    // A revaluation changes the account's lei, not its money.
    const [entry] = await tx
      .select({ id: entries.id })
      .from(lines)
      .innerJoin(
        entries,
        and(eq(entries.companyId, lines.companyId), eq(entries.id, lines.entryId)),
      )
      .where(
        and(
          eq(lines.companyId, companyId),
          eq(lines.account, account.ledgerAccount),
          sql`${entries.journalCode} <> 'DESCHIDERE'`,
          sql`coalesce(${lines.currencyMinor}, ${lines.bani}) <> 0`,
          sql`(${sql.join(
            gaps.map((gap) => sql`${entries.date} between ${gap.from} and ${gap.to}`),
            sql` or `,
          )})`,
        ),
      )
      .limit(1);
    const name = `${account.name}${account.iban ? ` (${account.iban})` : ''}`;
    if (!entry) {
      quiet.push({ id: account.id, name, days: bare });
      continue;
    }
    findings.push({
      code: 'STATEMENT_MISSING',
      severity: 'block',
      message: `Contul bancar ${name} nu are extras de cont pentru ${daysLabel(bare)}, deși contul ${account.ledgerAccount} are înregistrări în aceste zile: importați extrasul.`,
      count: gaps.length,
      items: [account.id, ...gaps.map((gap) => `${gap.from}/${gap.to}`)],
    });
  }
  const [only, ...rest] = quiet;
  if (only)
    findings.push({
      code: 'STATEMENT_MISSING',
      severity: 'warn',
      acknowledge: true,
      facts: hashOf(quiet.map(({ id, days }) => ({ id, days }))),
      message: rest.length
        ? `Conturi bancare fără extras de cont: ${quiet.map((item) => `${item.name} pentru ${daysLabel(item.days)}`).join('; ')}. Importați extrasele sau confirmați că în aceste zile conturile nu au avut mișcări.`
        : `Contul bancar ${only.name} nu are extras de cont pentru ${daysLabel(only.days)}: importați extrasul sau confirmați că în aceste zile contul nu a avut mișcări.`,
      count: quiet.length,
      items: quiet.map((item) => item.id),
    });
  const kept = new Set(accounts.map((account) => account.ledgerAccount));
  const loose = (
    await tx
      .selectDistinct({ account: lines.account })
      .from(lines)
      .innerJoin(
        entries,
        and(eq(entries.companyId, lines.companyId), eq(entries.id, lines.entryId)),
      )
      .where(and(linesUnder(companyId, ['5121', '5124']), inArray(entries.period, [...months])))
      .orderBy(asc(lines.account))
  ).filter((row) => !kept.has(row.account));
  if (loose.length)
    findings.push({
      code: 'BANK_ACCOUNT_UNREGISTERED',
      severity: 'warn',
      message: `${loose.length > 1 ? `Conturile ${listed(loose.map((row) => row.account))} au` : `Contul ${loose[0]!.account} are`} înregistrări în ${spanName(months)}, dar în aplicație nu este configurat contul bancar corespunzător: configurați-l, ca extrasele lui să poată fi verificate.`,
      count: loose.length,
      items: loose.map((row) => row.account),
    });
  return findings;
}

/** The contracts a month's latest prepared payroll computed, without issues, to nothing: a month
 * wholly on unpaid leave or suspended. Such a run books nothing, so it is never posted and is
 * itself the answer. Read by the terms it was computed from: later ones ask again. */
async function unpaid(tx: Transaction, companyId: string, month: Month) {
  const [run] = await tx
    .select({ id: payrollRuns.id })
    .from(payrollRuns)
    .where(
      and(
        eq(payrollRuns.companyId, companyId),
        eq(payrollRuns.month, month),
        sql`(select v.state from ${payrollRunEvents} v
          where v.company_id = "acc_payroll_runs"."company_id"
            and v.run_id = "acc_payroll_runs"."id"
          order by v.seq desc limit 1) = 'prepared'`,
      ),
    )
    .orderBy(desc(payrollRuns.round))
    .limit(1);
  if (!run) return new Set<string>();
  const rows = await tx
    .select()
    .from(payrollLines)
    .where(and(eq(payrollLines.companyId, companyId), eq(payrollLines.runId, run.id)));
  return new Set(
    rows
      .filter(
        (row) =>
          !row.issues &&
          [
            row.cash,
            row.vouchers,
            row.cas,
            row.cass,
            row.casEmployer,
            row.cassEmployer,
            row.tax,
            row.unionDues,
            row.net,
            row.cam,
          ].every((amount) => amount === 0n),
      )
      .map((row) => `${row.contractId}/${row.termsSeq}`),
  );
}

/** The months whose posted payroll leaves out a contract running in them, by their latest terms
 * in force, as the run reads them, unless the month was computed to nothing for it (`unpaid`). */
async function missingPayroll(
  tx: Transaction,
  companyId: string,
  { months }: Scope,
  rules: RuleContext,
): Promise<Finding[]> {
  const terms = await tx
    .select()
    .from(employmentTerms)
    .where(eq(employmentTerms.companyId, companyId))
    .orderBy(asc(employmentTerms.contractId), asc(employmentTerms.seq));
  if (!terms.length) return [];
  const contracts = Map.groupBy(terms, (row) => row.contractId);
  const findings: Finding[] = [];
  for (const month of months) {
    const start = `${month}-01`;
    const end = monthEnd(month);
    const running = [...contracts.values()].flatMap((versions) => {
      const inForce = versions
        .filter((row) => row.effectiveFrom <= end)
        .sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? -1 : 1))
        .at(-1);
      return inForce &&
        inForce.startDate <= end &&
        (!inForce.endDate || inForce.endDate >= start) &&
        // A mandate without pay has nothing to run.
        !(inForce.kind === 'mandate' && inForce.baseSalaryBani === 0n)
        ? [inForce]
        : [];
    });
    if (!running.length) continue;
    const run = await postedRun(tx, companyId, month);
    const paid = new Set(
      run
        ? (
            await tx
              .select({ contractId: payrollLines.contractId })
              .from(payrollLines)
              .where(and(eq(payrollLines.companyId, companyId), eq(payrollLines.runId, run)))
          ).map((row) => row.contractId)
        : [],
    );
    const left = running.filter((row) => !paid.has(row.contractId));
    if (!left.length) continue;
    const nothing = await unpaid(tx, companyId, month);
    const missing = left.filter((row) => !nothing.has(`${row.contractId}/${row.seq}`));
    if (!missing.length) continue;
    const gap = payRuleGap(month, rules);
    const step = gap
      ? `statul de plată nu se poate calcula încă, fiindcă lipsește o regulă verificată: „${parameterName(gap.key, rules)}” (${ruleGapReasonName(gap.reason)})`
      : run
        ? 'corectați statul de plată al lunii și înregistrați corecția'
        : 'calculați și înregistrați statul de plată';
    findings.push({
      code: 'PAYROLL_MISSING',
      severity: 'block',
      period: month,
      message: `Contracte în vigoare în ${periodName(month)} fără stat de plată înregistrat: ${listed(missing.map((row) => `nr. ${row.number}`))}. Pentru ${missing.length === 1 ? 'el' : 'ele'}, ${step}.`,
      withheld: `Contracte în vigoare în ${periodName(month)} fără stat de plată înregistrat (${missing.length}): ${step}.`,
      count: missing.length,
      items: missing.map((row) => row.contractId),
    });
  }
  return findings;
}

/**
 * The VAT periods whose tax entries are not closed into 4423 or 4424, asked by the month they end
 * in, or by the first one after it when it is already closed (an entry or a change of the tax
 * period that came later). A company outside VAT has no such entries. `vat.settle` refuses a period
 * that is not the company's own on its last day (`HeldVat.standing`): a quarter cut short by
 * monthly periods, asked by the last month it was in force, or one the entries were booked in
 * before `vat.period` said otherwise. A person confirms how it was settled, once.
 */
async function unsettledVat(
  tx: Transaction,
  companyId: string,
  { months, after }: Scope,
): Promise<Finding[]> {
  const held = await heldVat(
    tx,
    companyId,
    async () => (await loadState(tx, companyId, { profile: true })).loaded,
  );
  if (!held.length) return [];
  const rounds = [...(await posted(tx, companyId, 'vat.settle:')).keys()];
  const findings: Finding[] = [];
  for (const { period, output, input, standing, end } of held) {
    if (!months.includes(end) && !(after && end <= after)) continue;
    const gap = 'conturile 4427 și 4426 nu sunt închise în 4423 sau 4424';
    if (standing === 'own') {
      const round =
        1 +
        Math.max(
          0,
          ...rounds
            .filter((subject) => subject.startsWith(`vat.settle:${period}:`))
            .map((subject) => Number(subject.split(':')[2])),
        );
      findings.push({
        code: 'VAT_UNSETTLED',
        severity: 'block',
        period,
        message:
          round > 1
            ? `TVA din ${periodName(period)} are operațiuni înregistrate după regularizare (${gap}): propuneți încă o regularizare a perioadei.`
            : `TVA colectată și deductibilă din ${periodName(period)} nu este regularizată (${gap}): propuneți regularizarea TVA a perioadei.`,
        ...(round > 1 ? { steps: { round } } : {}),
      });
      continue;
    }
    const finding: Finding = {
      code: 'VAT_UNSETTLED',
      severity: 'warn',
      acknowledge: true,
      period,
      facts: hashOf({ output: String(output), input: String(input) }),
      message: `TVA din ${periodName(period)} nu este regularizată (${gap}). ${
        standing === 'cut'
          ? 'Perioada fiscală a companiei s-a schimbat în acest interval, iar aplicația nu poate regulariza o perioadă întreruptă: regularizarea trebuie făcută de o persoană. Confirmați cum a fost făcută.'
          : `Operațiunile au fost înregistrate pe ${period.includes('Q') ? 'trimestru' : 'lună'} înainte ca perioada fiscală ${period.includes('Q') ? 'lunară' : 'trimestrială'} să fie trecută în aplicație și lipsesc din ${period.includes('Q') ? 'deconturile lunilor din trimestru' : `decontul pentru ${periodName(vatQuarter(end))}`}, iar aplicația nu poate muta TVA dintr-o perioadă în alta: declararea și regularizarea trebuie făcute de o persoană. Confirmați cum au fost făcute; pentru TVA cuprinsă deja într-un decont depus în afara aplicației, doar regularizarea.`
      }`,
    };
    if (
      !months.includes(end) &&
      (await confirmedBefore(tx, companyId, months[0]!, 'vat.settled', finding))
    )
      continue;
    findings.push(finding);
  }
  return findings;
}

/** Whether nothing is left to book. A missing rule leaves the work due. */
function settled(run: () => boolean) {
  try {
    return run();
  } catch (error) {
    if (error instanceof RuleGapError) return false;
    throw error;
  }
}

/** The quarter's micro tax by its base; null when its rate is not known, which leaves it due. */
function microTaxDue(input: MicroTaxInput, books: Pick<Loaded, 'turnover'>, rules: RuleContext) {
  try {
    return microTaxOf(input, books, rules);
  } catch (error) {
    if (error instanceof RuleGapError) return null;
    throw error;
  }
}

/** The year the profit tax is computed on at a date: the recorded fiscal year, else the financial
 * one; null when it is the calendar's, a first year begun or a last one ended within it included. */
async function otherYear(tx: Transaction, companyId: string, date: LocalDate) {
  const rows = await tx
    .select({ kind: fiscalYears.kind, from: fiscalYears.from, to: fiscalYears.to })
    .from(fiscalYears)
    .where(
      and(
        eq(fiscalYears.companyId, companyId),
        lte(fiscalYears.from, date),
        gte(fiscalYears.to, date),
      ),
    );
  const year = rows.find((row) => row.kind === 'fiscal') ?? rows[0];
  if (!year || (year.from.slice(0, 4) === year.to.slice(0, 4) && year.to.endsWith('-12-31')))
    return null;
  return year;
}

/** The profit tax's posted quarters and years: a later quarter's tax is cumulated from the year's
 * start and the year's settles it, so either leaves nothing of an earlier quarter to book. */
async function profitCovered(tx: Transaction, companyId: string, quarter: string) {
  const year = quarter.slice(0, 4);
  return [...(await posted(tx, companyId, `profit:${year}`)).keys()].some((subject) => {
    const period = subject.split(':')[1]!;
    return period === year || period >= quarter;
  });
}

/**
 * The quarters ended in the months without their income tax: a micro-enterprise's `tax.micro`,
 * unless the quarter's base leaves no tax (nothing is booked then), a profit payer's
 * `tax.profit`, once the year has revenue or expenses. The year's own profit tax is the
 * year-end's (`YEAR_END_REVIEW`): it follows the inventory and the impairments, months after
 * December must close. Revenue without a recorded regime, and a profit payer's year other than
 * the calendar's, whose quarters `tax.profit` does not compute, are warnings.
 */
async function missingIncomeTax(
  tx: Transaction,
  companyId: string,
  { months }: Scope,
  rules: RuleContext,
): Promise<Finding[]> {
  const { loaded: company } = await loadState(tx, companyId, { profile: true });
  const fact = (axis: string, date: LocalDate) =>
    factInEffect(company.profile, axis, date)?.value ?? null;
  const findings: Finding[] = [];
  const turnover = turnoverReader(tx, companyId, months);
  for (const month of months) {
    const end = monthEnd(month);
    if (booksSystemOf(company.profile, end) === 'single') continue;
    const regime = fact('income_tax', end);
    if (regime === 'profit') {
      const year = await otherYear(tx, companyId, end);
      if (year) {
        // The year's last quarter is its year-end's, as for a calendar year.
        const elapsed = monthsBetween(year.from, month);
        if (elapsed % 3 || end >= year.to) continue;
        if (await moved(tx, companyId, ['6', '7'], year.from, end))
          findings.push({
            code: 'PROFIT_TAX_OTHER_YEAR',
            severity: 'warn',
            period: month,
            message: `Anul fiscal al companiei (${year.from} – ${year.to}) nu este anul calendaristic, iar aplicația nu calculează impozitul pe profit pe trimestrele lui: stabiliți separat impozitul trimestrului încheiat la ${end}.`,
          });
        continue;
      }
    }
    const quarter = quarterOf(month);
    if (!quarter) continue;
    const start = `${addMonths(month, -2)}-01`;
    if (regime === null) {
      if (await moved(tx, companyId, ['7'], start, end))
        findings.push({
          code: 'INCOME_TAX_UNKNOWN',
          severity: 'warn',
          period: quarter,
          message: `Compania are venituri în ${periodName(quarter)}, dar nu este înregistrat dacă plătește impozit pe veniturile microîntreprinderilor sau impozit pe profit: înregistrați regimul, altfel aplicația nu poate urmări impozitul trimestrului.`,
        });
    } else if (regime === 'micro') {
      if ((await posted(tx, companyId, `micro:${quarter}:`)).size) continue;
      const input = microTax.input.parse({ quarter, date: end, authorityId: standIn });
      const [inQuarter, yearToDate] = microTax.plan(input).turnover!;
      // The year to date counts only in the fourth quarter (art. 53 alin. (2)).
      const yearRows = quarter.endsWith('Q4')
        ? await turnover(`${month.slice(0, 4)}-01` as Month, month)
        : [];
      const quarterRows = await turnover(addMonths(month, -2), month);
      const books = {
        turnover: new Map([
          [turnoverKey(yearToDate!), yearRows],
          [turnoverKey(inQuarter!), quarterRows],
        ]),
      };
      const most = microTaxDue(input, books, rules);
      if (most === 0n) continue;
      // A person's own notes may hold the tax: with the right one `tax.micro` books nothing.
      const { loaded, stated } = await taxBooks(tx, companyId, microRoundsTax);
      const { booked } = periodTax(loaded, microRoundsTax, quarter, stated);
      const noted =
        booked + notesTotal(unstatedNotes(loaded, microRoundsTax, stated, { from: end }));
      if (most !== null && (booked === most || noted === most)) continue;
      const revenue = quarterRevenue(quarterRows, yearRows);
      // Revenue a person may take out of the base: the tax may be zero, or what the notes hold,
      // and nothing can then be booked to show it.
      const least = revenue.open
        ? microTaxDue({ ...input, ...revenue.leastTaxed }, books, rules)
        : most;
      const byNotes =
        most !== null &&
        least !== null &&
        least < most &&
        [booked, noted].some((bani) => bani > 0n && bani >= least && bani < most);
      const undecided = least === 0n || byNotes;
      findings.push({
        code: 'MICRO_TAX_MISSING',
        period: quarter,
        ...(undecided
          ? {
              severity: 'warn' as const,
              acknowledge: true as const,
              facts: byNotes
                ? hashOf({ revenue: revenue.facts, booked: String(booked), noted: String(noted) })
                : revenue.facts,
            }
          : { severity: 'block' as const }),
        message: byNotes
          ? `Impozitul pe veniturile microîntreprinderii pentru ${periodName(quarter)} este înregistrat doar printr-o notă contabilă: propuneți calculul lui sau confirmați că suma din notă este cea corectă, după scăderea veniturilor neimpozabile (art. 53).`
          : `Impozitul pe veniturile microîntreprinderii pentru ${periodName(quarter)} nu este înregistrat: ${undecided ? 'propuneți calculul lui sau confirmați că toate veniturile trimestrului sunt neimpozabile (art. 53) și impozitul este zero' : 'propuneți calculul lui'}.`,
      });
    } else if (regime === 'profit' && !quarter.endsWith('Q4')) {
      if (await profitCovered(tx, companyId, quarter)) continue;
      const yearStart = `${quarter.slice(0, 4)}-01-01` as LocalDate;
      if (!(await moved(tx, companyId, ['6', '7'], yearStart, end))) continue;
      // The annual system with advance payments is not covered by `tax.profit`.
      const annual = fact('profit.system', end) === 'annual';
      findings.push({
        code: 'PROFIT_TAX_MISSING',
        period: quarter,
        ...(annual
          ? {
              severity: 'warn' as const,
              acknowledge: true as const,
              facts: turnoverFacts(await turnover(yearStart.slice(0, 7) as Month, month)),
            }
          : { severity: 'block' as const }),
        message: annual
          ? `Plata anticipată a impozitului pe profit pentru ${periodName(quarter)} nu este calculată de aplicație (sistemul anual cu plăți anticipate): înregistrați-o printr-o notă contabilă și confirmați, sau confirmați de ce nu se datorează.`
          : `Impozitul pe profit pentru ${periodName(quarter)} nu este înregistrat: propuneți calculul lui.`,
      });
    }
  }
  return findings;
}

/** The turnover of accounts, as a confirmation's facts: hashed, so that no amount is shown. */
const turnoverFacts = (rows: readonly AccountTurnover[]) =>
  hashOf(
    rows
      .filter((row) => row.credit !== row.debit)
      .map((row) => [row.account, String(row.credit - row.debit)])
      .sort(([a], [b]) => (a! < b! ? -1 : 1)),
  );

/**
 * The turnover of the revenue and expense accounts between two months, as `loadState` sums it. One
 * read, from the first months asked for to the last ones the checks look at, answers every quarter
 * after it: a quarter alone reads its own months, a year's review the year once. The entries come
 * first, found by month: a period's lines are fewer than all the lines on those accounts.
 */
function turnoverReader(tx: Transaction, companyId: string, months: readonly Month[]) {
  type Row = AccountTurnover & { period: string };
  let read: { from: Month; to: Month; rows: Row[] } | null = null;
  return async (from: Month, to: Month): Promise<AccountTurnover[]> => {
    if (!read || from < read.from || to > read.to) {
      const first = read && read.from < from ? read.from : from;
      const last = months.filter((month) => month.slice(0, 4) === to.slice(0, 4)).at(-1);
      const until = last && last > to ? last : to;
      const periods: Month[] = [];
      for (let month = first; month <= until; month = addMonths(month, 1)) periods.push(month);
      const side = (value: 'D' | 'C') =>
        sql<bigint>`sum(case when ${lines.side} = ${value} then ${lines.bani} else 0 end)`.mapWith(
          BigInt,
        );
      read = {
        from: first,
        to: until,
        rows: await tx
          .select({
            period: entries.period,
            account: lines.account,
            debit: side('D'),
            credit: side('C'),
          })
          .from(entries)
          // CROSS JOIN keeps SQLite from starting with the accounts' index.
          .crossJoin(lines)
          .where(
            and(
              eq(entries.companyId, companyId),
              inArray(entries.period, periods),
              eq(lines.companyId, entries.companyId),
              eq(lines.entryId, entries.id),
              // The unary plus leaves the accounts' index out: each entry's lines are read by it.
              sql`+${lines.account} >= '6' and +${lines.account} < '8'`,
              // A quarter closed to 121 by hand still had its revenue and expenses. Only the entries
              // on 121, read once by the accounts' index, are looked at line by line.
              or(
                and(
                  sql`${entries.journalCode} <> 'INCHIDERE'`,
                  notInArray(
                    entries.id,
                    tx
                      .select({ id: lines.entryId })
                      .from(lines)
                      .where(linesUnder(companyId, ['121'])),
                  ),
                ),
                beforeClosing(companyId),
              ),
            ),
          )
          .groupBy(entries.period, lines.account),
      };
    }
    const sums = new Map<string, AccountTurnover>();
    for (const { period, account, debit, credit } of read.rows) {
      if (period < from || period > to) continue;
      const sum = sums.get(account) ?? { account, debit: 0n, credit: 0n };
      sums.set(account, { account, debit: sum.debit + debit, credit: sum.credit + credit });
    }
    return [...sums.values()].sort((a, b) => (a.account < b.account ? -1 : 1));
  };
}

/** What a quarter's turnover holds for `tax.micro`: the revenue a confirmation is about, and the
 * answers to its questions that tax the least of it. */
function quarterRevenue(
  inQuarter: readonly AccountTurnover[],
  /** The year to date, in the fourth quarter only. */
  yearToDate: readonly AccountTurnover[],
) {
  const difference = yearToDate.filter((row) =>
    fxDifferenceAccounts.some((prefix) => row.account.startsWith(prefix)),
  );
  const expenses = difference
    .filter((row) => row.account.startsWith('668'))
    .reduce((sum, row) => sum + row.debit - row.credit, 0n);
  const excludable = inQuarter.flatMap((row) => {
    const net = row.credit - row.debit;
    return net !== 0n && determinedAccounts.some((prefix) => row.account.startsWith(prefix))
      ? [
          {
            account: row.account,
            letter: 'e' as const,
            excluded: formatMoney(net > 0n ? net : 0n, LEDGER_CURRENCY),
            evidenceId: standIn,
          },
        ]
      : [];
  });
  return {
    // In the fourth quarter the year's exchange differences join the base (art. 53 alin. (2)).
    facts: turnoverFacts([
      ...inQuarter.filter((row) => /^(7|609)/.test(row.account)),
      ...difference.map((row) => ({ ...row, account: `an ${row.account}` })),
    ]),
    /** Whether only a person knows how much of the revenue is taxed. */
    open: excludable.length > 0 || difference.some((row) => /^[76]68/.test(row.account)),
    leastTaxed: {
      determinations: excludable,
      ...(yearToDate.length
        ? {
            indexedDifferences: {
              revenue: '0',
              expenses: formatMoney(expenses > 0n ? expenses : 0n, LEDGER_CURRENCY),
              evidenceId: standIn,
            },
          }
        : {}),
    },
  };
}

/** Land has no useful life to spread its cost over (OMFP nr. 1802/2014): only what is built on it
 * (2112) is depreciated. */
const LAND = '2111';

/**
 * The months without the depreciation `assets.depreciate` would book, and those whose posted
 * depreciation leaves out an asset entered in the register afterwards: the treatment books a
 * month once, so that month's is reversed and booked again. Single-entry books hold none: their
 * fiscal register computes it (docs/PFA_II_IF.md).
 */
async function missingDepreciation(
  tx: Transaction,
  companyId: string,
  { months }: Scope,
  rules: RuleContext,
): Promise<Finding[]> {
  const { loaded } = await loadState(tx, companyId, { assets: true, profile: true });
  const assets = new Map([...loaded.assets].filter(([, asset]) => !asset.account.startsWith(LAND)));
  if (!assets.size) return [];
  const booked = await posted(tx, companyId, 'depreciation:');
  const monthsOf = (subjects: Iterable<string>) =>
    [...subjects].map((subject) => subject.split(':')[1] as Month).sort();
  const bookedMonths = monthsOf(booked.keys());
  // Months whose depreciation was reversed and not booked again.
  const reversed = monthsOf(
    (
      await tx
        .selectDistinct({ subject: proposals.subjectKey })
        .from(proposals)
        .innerJoin(
          entries,
          and(eq(entries.companyId, proposals.companyId), eq(entries.proposalId, proposals.id)),
        )
        .where(
          and(eq(proposals.companyId, companyId), like(proposals.subjectKey, 'depreciation:%')),
        )
    )
      .map(({ subject }) => subject)
      .filter((subject) => !booked.has(subject)),
  );
  const register: Loaded = { ...loaded, assets };
  const findings: Finding[] = [];
  for (const month of months) {
    if (booksSystemOf(loaded.profile, monthEnd(month)) === 'single') continue;
    const done = booked.has(`depreciation:${month}`);
    if (
      !done &&
      settled(() =>
        assetDepreciation
          .evaluate({ month }, register, rules)
          .issues.some((issue) => issue.code === 'NOTHING_TO_DEPRECIATE'),
      )
    )
      continue;
    // Behind what the months booked so far should have given it. The openings and takeovers of
    // assets in use before the books, and disposals, have their own rules in the treatment.
    const through = done ? monthEnd(month) : addDays(`${month}-01` as LocalDate, -1);
    const redone = new Set<Month>();
    const late = [...assets.values()].filter((asset) => {
      if (asset.takeover || asset.disposedOn) return false;
      if (loaded.assetTakeoverDate && asset.commissionedOn < loaded.assetTakeoverDate) return false;
      const from = addMonths(asset.commissionedOn.slice(0, 7) as Month, 1);
      const without = bookedMonths.filter((item) => item >= from);
      if (!without.some((item) => monthEnd(item) <= through)) return false;
      if (asset.depreciated >= depreciationAt(asset, through)) return false;
      for (const item of without) redone.add(item);
      return true;
    });
    if (done && !late.length) continue;
    // A month reversed under later ones that stand (books of before `REVERSAL_ORDER` refused it):
    // what they hold is not what the months before them should have given, so they are reversed too.
    const under = reversed.find((item) => item <= month && item < (bookedMonths.at(-1) ?? ''));
    if (under && (!done || late.length)) {
      const standing = bookedMonths.filter((item) => item > under);
      findings.push({
        code: 'DEPRECIATION_MISSING',
        severity: 'block',
        period: month,
        message: `Amortizarea pentru ${periodName(under)} a fost stornată, iar cea pentru ${listed(standing.map(periodName))} a rămas înregistrată: ${standing.length === 1 ? 'stornați-o și pe aceasta' : 'stornați și aceste luni, de la ultima la prima'}, apoi înregistrați din nou lunile, în ordine; dacă o lună este închisă, redeschideți-o întâi.`,
        steps: {
          again: under,
          reverse: standing.toReversed().map((item) => booked.get(`depreciation:${item}`)!),
        },
      });
      continue;
    }
    const again = [...redone].sort();
    findings.push({
      code: 'DEPRECIATION_MISSING',
      severity: 'block',
      period: month,
      message: late.length
        ? `Amortizarea pentru ${listed(again.map(periodName))} a fost înregistrată înainte ca ${late.length === 1 ? `mijlocul fix ${late[0]!.number} să fie trecut` : `mijloacele fixe ${listed(late.map((asset) => asset.number))} să fie trecute`} în registru: ${again.length === 1 ? 'stornați-o și înregistrați-o din nou; dacă luna este închisă, redeschideți-o întâi' : 'stornați lunile, de la ultima la prima, și înregistrați-le din nou în ordine; dacă o lună este închisă, redeschideți-o întâi'}.`
        : `Amortizarea mijloacelor fixe pentru ${periodName(month)} nu este înregistrată: propuneți amortizarea lunii.`,
      ...(late.length
        ? {
            items: late.map((asset) => asset.id),
            steps: {
              again: again[0]!,
              reverse: again.toReversed().map((item) => booked.get(`depreciation:${item}`)!),
            },
          }
        : {}),
    });
  }
  return findings;
}

type Check = (
  tx: Transaction,
  companyId: string,
  scope: Scope,
  rules: RuleContext,
) => Promise<Finding[]>;

/**
 * A check of the months a close settles. A month covered by a later close, or closed itself, has
 * nothing left to settle. A close with no entry since the last one has nothing for a person to
 * vouch for: the next one with entries asks then, for the months it covers and for the empty ones
 * closed before it (`Scope.unasked`), whose own work held their close.
 */
const settling =
  (check: Check, rules: Rules): CloseCheck['run'] =>
  async (tx, companyId, input) => {
    const month = input as Month;
    if ((await closedMonths(tx, companyId, { after: addMonths(month, -1) })).length) return [];
    const scope = await scopeOf(tx, companyId, month);
    const context = await rules(tx, companyId);
    const found = await check(tx, companyId, scope, context);
    if (!scope.unasked.length && !found.some((finding) => finding.acknowledge)) return found;
    const work = found.filter((finding) => !finding.acknowledge);
    const [entered] = await tx
      .select({ id: entries.id })
      .from(entries)
      .where(and(eq(entries.companyId, companyId), inArray(entries.period, scope.months)))
      .limit(1);
    if (!entered) return work;
    if (!scope.unasked.length) return found;
    const wide = { ...scope, months: [...scope.unasked, ...scope.months] };
    return [
      ...work,
      ...(await check(tx, companyId, wide, context)).filter((finding) => finding.acknowledge),
    ];
  };

/** The month close's checks of the work the period still misses. */
export function missingWorkChecks(rules: Rules, clock: () => number): CloseCheck[] {
  return [
    { id: 'documents.booked', run: settling(unbookedInvoices, rules) },
    {
      id: 'spv.coverage',
      run: settling((tx, companyId, scope) => spvUnread(tx, companyId, scope, clock()), rules),
    },
    { id: 'bank.coverage', run: settling(missingStatements, rules) },
    { id: 'payroll.posted', run: settling(missingPayroll, rules) },
    { id: 'vat.settled', run: settling(unsettledVat, rules) },
    { id: 'tax.income', run: settling(missingIncomeTax, rules) },
    { id: 'assets.depreciation', run: settling(missingDepreciation, rules) },
  ];
}

/**
 * The same work missing anywhere in a financial year, for its review (`yearend.review`), which
 * the year close requires. Only what blocks, since what a person confirmed when closing the months
 * is not asked again, and VAT left in a period the engine cannot settle, a warning until its
 * balance is gone: a confirmation closes the month, not the account. The year's invoices and
 * movements are the review's own (`cutoff`).
 */
export async function missingOverYear(
  tx: Transaction,
  companyId: string,
  year: { from: string; to: string },
  rules: RuleContext,
): Promise<ReviewItem[]> {
  const months: Month[] = [];
  for (
    let month = year.from.slice(0, 7) as Month;
    month <= year.to.slice(0, 7);
    month = addMonths(month, 1)
  )
    months.push(month);
  const scope: Scope = { months, unasked: [], after: null };
  const found = [
    ...(await missingStatements(tx, companyId, scope)),
    ...(await missingPayroll(tx, companyId, scope, rules)),
    ...(await unsettledVat(tx, companyId, scope)),
    ...(await missingIncomeTax(tx, companyId, scope, rules)),
    ...(await missingDepreciation(tx, companyId, scope, rules)),
  ].filter((finding) => finding.severity === 'block' || finding.code === 'VAT_UNSETTLED');
  return found.map((finding): ReviewItem => {
    const about = finding.period ?? finding.items?.[0] ?? '';
    const details = {
      code: finding.code,
      ...(finding.period === undefined ? {} : { period: finding.period }),
      ...(finding.count === undefined ? {} : { count: finding.count }),
      ...(finding.items ? { items: finding.items.slice(0, 20) } : {}),
    };
    return {
      id: `work.missing|${finding.code}|${about}`,
      check: 'work.missing',
      severity: finding.severity === 'block' ? 'block' : 'warn',
      message: finding.message,
      details,
      labels: {
        code: textLabel('Cod'),
        ...(finding.period === undefined ? {} : { period: periodLabel('Perioadă') }),
        ...(finding.count === undefined ? {} : { count: countLabel('Număr') }),
        ...(finding.items ? { items: textLabel('Elemente') } : {}),
      },
      next: missingWorkSteps[finding.code]?.(year.to.slice(0, 7), finding) ?? [],
      ...(finding.withheld
        ? { withheld: { classes: payClasses, message: finding.withheld, details } }
        : {}),
    };
  });
}
