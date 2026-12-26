import { z } from 'zod';
import {
  accountCodePattern,
  turnoverKey,
  type Effect,
  type Issue,
  type LineSpec,
  type OpenItemKind,
  type Treatment,
  type TurnoverQuery,
} from '../../kernel';
import { formatMoney, LEDGER_CURRENCY, parseMoney } from '../../money';
import {
  RuleGapError,
  type ParameterDefinition,
  type ParameterVersion,
  type RuleContext,
} from '../../rules';
import { isLocalDate, parseLocalDate, type LocalDate } from '../../time';
import { controlKindOf } from '../chart';
import { entityFormOf, individualForms } from '../entity';
import { holderBooks, ownerPurpose, purposeIssue } from '../pit/owner';
import { releaseSettled, settledInvoices } from './settlement';

const money = z.string().regex(/^(0|[1-9]\d{0,15})(\.\d{1,2})?$/);
const limit = money;

export const cashLimits = z
  .object({
    /** Cash received from or paid to one economic operator (company, PFA) in a day. */
    operator: limit,
    /** Cash paid to economic operators in a day, in total. */
    operatorsTotal: limit,
    /** Cash received from or paid to one individual in a day. */
    individual: limit,
    /** Cash for expenses (542): given to one person, or paid by one person from it, in a day. */
    advance: limit,
    /** Loans and other financing received from or repaid to an individual: none in cash, at any
     * amount. */
    individualLoans: z.enum(['forbidden']),
    /** The fine for a loan in cash: this percentage of the amount, at least this many lei. */
    loanFine: z.object({ percent: z.string().regex(/^[1-9]\d?$/), minimum: limit }).strict(),
    /** Cash in the cash desk at the end of a day. */
    ceiling: limit,
  })
  .strict();
export type CashLimits = z.infer<typeof cashLimits>;

export const cashDefinitions: ParameterDefinition[] = [
  {
    key: 'ro.cash.limits',
    axis: 'payment_date',
    continuity: 'block',
    scope: [],
    value: cashLimits,
    description:
      'Plafoanele operațiunilor în numerar (Legea nr. 70/2015): pe zi și persoană, plăți totale pe zi, avansuri spre decontare, numerarul din casierie la sfârșitul zilei; interdicția împrumuturilor în numerar cu persoane fizice și amenda pentru ele.',
  },
];

/** As ANAF's guide of July 2026 gives them, after OUG nr. 115/2023 art. LXIV: the values from 2026
 * only, earlier ones are a gap. */
export const cashVersions: ParameterVersion[] = [
  {
    id: 'ro.cash.limits/2026-01-01',
    key: 'ro.cash.limits',
    scope: {},
    value: {
      operator: '5000',
      operatorsTotal: '10000',
      individual: '10000',
      advance: '5000',
      individualLoans: 'forbidden',
      loanFine: { percent: '25', minimum: '500' },
      ceiling: '50000',
    },
    from: parseLocalDate('2026-01-01'),
    to: null,
    reviewedThrough: parseLocalDate('2027-06-30'),
    knowledgeDate: null,
    status: 'extracted',
    clauses: [
      'L70/2015:art.3(1)',
      'L70/2015:art.4',
      'L296/2023:art.LXIV',
      'OUG98/2023:art.I',
      'OUG115/2023:art.LXIV',
      'OUG115/2023:art.LXV',
      'ANAF/Ploiesti-ghid-numerar-2026:plafoane',
      'ANAF/Ploiesti-ghid-numerar-2026:imprumuturi',
    ],
  },
];

const block = (code: string, message: string, path?: string): Issue => ({
  code,
  severity: 'block',
  message,
  ...(path === undefined ? {} : { path }),
});
const ack = (code: string, message: string): Issue => ({ code, severity: 'ack', message });

/** Open items a cash movement starts: an advance to an employee or a person to account for it
 * (542), money an associate lends or pays for the company (4551), other debtors and creditors. */
const opened: Readonly<Record<string, { kind: OpenItemKind; side: 'D' | 'C' }>> = {
  '542': { kind: 'receivable', side: 'D' },
  '461': { kind: 'receivable', side: 'D' },
  '4551': { kind: 'payable', side: 'C' },
  '462': { kind: 'payable', side: 'C' },
};

/** Accounts that hold only loans and financing: an associate's money (4551), bank and other loans
 * received (162, 167), loans granted (2675). */
const loanAccounts = /^(4551|162|167|2675)/;
/** Accounts that hold a loan among other things: other debtors (461) and creditors (462). */
const mixedAccounts = /^46[12]/;
/** The treatments whose 461 and 462 items say what they are, never a loan: rent and intellectual
 * property owed to a person, the refund of a credit note, a shortage imputed to someone. */
const namedOrigins: ReadonlySet<string> = new Set([
  'payees.recognize',
  'invoices.credit',
  'invoices.euConsumer',
  'inventory.differences',
  'inventory.stock',
]);

export const cashInput = z
  .object({
    /** The cash account (531x). */
    account: z.string().regex(/^531\d?$/),
    date: z.string().refine((value): boolean => isLocalDate(value)),
    direction: z.enum(['receipt', 'payment']),
    /** The receipt (chitanță) or cash slip (dispoziție de plată/încasare) number. */
    number: z.string().trim().min(1).max(40),
    /** Who pays or is paid. */
    partyId: z.uuid(),
    /** The receipt or slip itself. */
    evidenceId: z.uuid(),
    /** Invoices and other open items the cash settles. */
    allocations: z
      .array(z.object({ openItem: z.uuid(), amount: money }).strict())
      .max(50)
      .default([]),
    /** A new open item of the person: an advance paid on 542, an associate's money received on
     * 4551, other debtors (461) and creditors (462). */
    opens: z
      .array(
        z
          .object({
            account: z.enum(['542', '461', '4551', '462']),
            amount: money,
            /** For a PFA, II or IF, what a payment on 4551 paid for the holder: their own CAS and
             * CASS, or their income tax; without it, a withdrawal. */
            purpose: ownerPurpose.optional(),
          })
          .strict(),
      )
      .max(5)
      .default([]),
    /** Amounts booked straight to accounts without partners. */
    lines: z
      .array(
        z
          .object({
            account: z.string().regex(accountCodePattern),
            amount: money,
            memo: z.string().trim().min(1).max(500).optional(),
          })
          .strict(),
      )
      .max(20)
      .default([]),
    description: z.string().trim().min(3).max(500).optional(),
  })
  .strict()
  .refine((input) => input.allocations.length + input.opens.length + input.lines.length > 0, {
    message: 'Explicați încasarea sau plata în numerar.',
  });
export type CashInput = z.infer<typeof cashInput>;

const always = '1900-01-01' as LocalDate;
const balanceQuery = (input: CashInput): TurnoverQuery => ({
  prefixes: [input.account],
  from: always,
  to: input.date as LocalDate,
});

/**
 * A cash receipt or payment in lei, by its receipt or slip: it settles open items, starts an
 * advance or an associate's account, or books to plain accounts, and is numbered in the cash
 * register (registrul de casă). An invoice under VAT on collection releases the VAT the cash
 * settles of it, on the receipt's date. The cash desk never goes negative. Legea nr. 70/2015's limits
 * are acknowledged, not refused, since the books record the cash that moved: a movement above one
 * person's daily limit, cash above the end-of-day ceiling, and any loan received from or repaid
 * to an individual, which the law allows only without cash (art. 4 alin. (4)). The owner of a PFA,
 * II or IF putting in or taking out their own money lends nothing: a person confirms it is them. A day's several movements are
 * not added up, per person or in total, and the law's exemptions (taxes, salaries, travel) are for
 * the reviewer.
 */
export const cashMovement: Treatment<CashInput> = {
  id: 'cash.record',
  version: 1,
  description:
    'Încasare sau plată în numerar, cu chitanța sau dispoziția ei, în registrul de casă.',
  input: cashInput,
  agent: true,
  summary: 'Cash receipt or payment with its receipt or voucher, in the cash register.',
  toolset: 'bank',
  // A receipt is numbered in the company's own series: one number at a desk is one receipt. A
  // payment's number may be the party's own receipt's, so two parties' payments may share one.
  subject: (input) =>
    input.direction === 'receipt'
      ? `cash:${input.account}:receipt:${input.number}`
      : `cash:${input.account}:payment:${input.partyId}:${input.number}`,
  // Before the party was part of a payment's subject: such a proposal holds the subject of its
  // own party.
  formerSubjects: (input) =>
    input.direction === 'payment' ? [`cash:${input.account}:payment:${input.number}`] : [],
  plan: (input) => ({
    evidence: [input.evidenceId],
    parties: [input.partyId],
    openItems: [
      {
        ids: input.allocations.map((allocation) => allocation.openItem),
        history: true,
        origins: true,
      },
    ],
    turnover: [balanceQuery(input)],
    profile: true,
  }),
  followUp: (input, loaded) =>
    settledInvoices(
      loaded,
      input.allocations.map((allocation) => allocation.openItem),
    ),
  evaluate(input, loaded, rules: RuleContext) {
    const issues: Issue[] = [];
    if (!loaded.evidence.has(input.evidenceId))
      issues.push(block('EVIDENCE', 'Chitanța sau dispoziția nu este disponibilă.', 'evidenceId'));
    const party = loaded.parties.get(input.partyId);
    if (!party) issues.push(block('PARTY', 'Partenerul nu există.', 'partyId'));
    const receipt = input.direction === 'receipt';
    const side = receipt ? 'C' : 'D';
    const lines: LineSpec[] = [];
    const settled: { openItem: string; bani: bigint; path: string }[] = [];
    let total = 0n;
    // What each account holds of the movement, for the limits that depend on what the cash is for.
    const moved: { account: string; bani: bigint; opens: boolean; named?: boolean }[] = [];
    input.allocations.forEach((allocation, index) => {
      const item = loaded.openItems.get(allocation.openItem);
      const bani = parseMoney(allocation.amount, LEDGER_CURRENCY);
      total += bani;
      if (!item) {
        issues.push(
          block('OPEN_ITEM', 'Poziția deschisă nu este disponibilă.', `allocations.${index}`),
        );
        return;
      }
      // An amount for later months (471, 472) is released by its schedule, never paid.
      if (item.kind === 'deferral.expense' || item.kind === 'deferral.revenue') {
        issues.push(
          block(
            'OPEN_ITEM_KIND',
            'O sumă în avans (471, 472) se reia prin deferrals.release, nu se decontează prin casă: alocați plata facturii (401, 4111).',
            `allocations.${index}`,
          ),
        );
        return;
      }
      // A receipt reduces a receivable, a payment a payable.
      settled.push({
        openItem: item.id,
        bani: side === item.normalSide ? -bani : bani,
        path: `allocations.${index}`,
      });
      if (item.currency !== LEDGER_CURRENCY)
        issues.push(
          block(
            'CURRENCY',
            'Numerarul în lei nu decontează o poziție în valută.',
            `allocations.${index}`,
          ),
        );
      moved.push({
        account: item.controlAccount,
        bani,
        opens: false,
        // Only while it is settled: money the other way is not what the item is for.
        named: side !== item.normalSide && namedOrigins.has(item.origin?.treatmentId ?? ''),
      });
      lines.push({
        account: item.controlAccount,
        side,
        bani,
        openItem: item.id,
        partyId: item.partyId,
      });
    });
    const openItems: Effect['openItems'] = [];
    input.opens.forEach((open, index) => {
      const bani = parseMoney(open.amount, LEDGER_CURRENCY);
      total += bani;
      // The holder of a PFA, II or IF takes money out as freely as they put it in.
      const holder = open.account === '4551' && holderBooks(loaded, input.date as LocalDate);
      const spec =
        holder && !receipt
          ? { kind: 'payable' as const, side: 'D' as const }
          : opened[open.account]!;
      issues.push(...purposeIssue(open, holder, !receipt, `opens.${index}`));
      // A payment starts what the person owes back (542, 461); a receipt what the company owes.
      if ((spec.side === 'D') !== !receipt)
        issues.push(
          block(
            'DIRECTION',
            `Contul ${open.account} se deschide printr-o ${spec.side === 'D' ? 'plată' : 'încasare'}.`,
            `opens.${index}`,
          ),
        );
      const ref = `opened-${index}`;
      openItems.push({
        ref,
        kind: spec.kind,
        controlAccount: open.account,
        partyId: input.partyId,
        currency: LEDGER_CURRENCY,
        normalSide: spec.side,
        mayReverse: false,
      });
      moved.push({ account: open.account, bani, opens: true });
      lines.push({ account: open.account, side, bani, openItem: ref, partyId: input.partyId });
    });
    input.lines.forEach((line, index) => {
      const bani = parseMoney(line.amount, LEDGER_CURRENCY);
      total += bani;
      if (controlKindOf(line.account))
        issues.push(
          block(
            'CONTROL_ACCOUNT',
            `Contul ${line.account} se decontează prin poziții deschise.`,
            `lines.${index}`,
          ),
        );
      moved.push({ account: line.account, bani, opens: false });
      lines.push({ account: line.account, side, bani, ...(line.memo ? { memo: line.memo } : {}) });
    });
    if (total <= 0n) issues.push(block('AMOUNT', 'Suma este zero.'));
    const balance = (loaded.turnover.get(turnoverKey(balanceQuery(input))) ?? []).reduce(
      (sum, row) => sum + row.debit - row.credit,
      0n,
    );
    const after = receipt ? balance + total : balance - total;
    if (after < 0n)
      issues.push(
        block(
          'CASH_NEGATIVE',
          `Casieria ar avea un sold negativ (${formatMoney(after, LEDGER_CURRENCY)} lei) la ${input.date}.`,
        ),
      );
    try {
      const limits = rules.param<CashLimits>(
        'ro.cash.limits',
        'payment_date',
        input.date as LocalDate,
      );
      const individual = party?.kind === 'ro_individual';
      const operator =
        party?.kind === 'ro_legal_entity' || party?.kind === 'ro_individual_enterprise';
      const cap = individual ? limits.individual : operator ? limits.operator : null;
      const sumOf = (pick: (item: (typeof moved)[number]) => boolean) =>
        moved.filter(pick).reduce((sum, item) => sum + item.bani, 0n);
      const lei = (bani: bigint) => formatMoney(bani, LEDGER_CURRENCY);
      // The owner's own money on 4551 in the books of a PFA, II or IF is no loan.
      const owned = individualForms.includes(entityFormOf(loaded.profile, input.date as LocalDate));
      const loans = individual
        ? sumOf(
            (item) =>
              loanAccounts.test(item.account) && !(owned && item.account.startsWith('4551')),
          )
        : 0n;
      const fine = limits.loanFine;
      const penalty = `amenda este de ${fine.percent}% din sumă, dar cel puțin ${fine.minimum} lei`;
      if (loans > 0n)
        issues.push(
          ack(
            'CASH_LOAN',
            `${receipt ? 'Încasarea' : 'Plata'} în numerar de ${lei(loans)} lei este un împrumut sau o altă finanțare între firmă și o persoană fizică: legea o permite numai prin bancă, indiferent de sumă (Legea nr. 70/2015 art. 4 alin. (4)); ${penalty}. Dacă banii nu s-au mișcat încă, folosiți un transfer bancar; dacă s-au mișcat, confirmați ca operațiunea să fie înregistrată așa cum a avut loc.`,
          ),
        );
      // Neither the profile nor the party says who the owner of a PFA, II or IF is.
      const own = individual && owned ? sumOf((item) => item.account.startsWith('4551')) : 0n;
      if (own > 0n)
        issues.push(
          ack(
            'CASH_OWNER',
            `${lei(own)} lei în numerar ${receipt ? 'de la' : 'către'} ${party!.name}, pe contul 4551: confirmați că este titularul, care își aduce sau își retrage banii proprii. De la altă persoană ar fi un împrumut, permis numai prin bancă, indiferent de sumă (Legea nr. 70/2015 art. 4 alin. (4)); ${penalty}.`,
          ),
        );
      const unnamed = moved.filter((item) => mixedAccounts.test(item.account) && !item.named);
      const mixed = individual ? unnamed.reduce((sum, item) => sum + item.bani, 0n) : 0n;
      const [debtors, creditors] = ['461', '462'].map((account) =>
        unnamed.some((item) => item.account.startsWith(account)),
      );
      const mixedNames = [
        ...(debtors ? ['debitori diverși (461)'] : []),
        ...(creditors ? ['creditori diverși (462)'] : []),
      ].join(' și ');
      if (mixed > 0n)
        issues.push(
          ack(
            'CASH_FINANCING',
            `${lei(mixed)} lei în numerar ${receipt ? 'de la' : 'către'} o persoană fizică, pe ${mixedNames}: confirmați că nu este un împrumut sau o altă finanțare, care se face numai prin bancă, indiferent de sumă (Legea nr. 70/2015 art. 4 alin. (4)); ${penalty}.`,
          ),
        );
      const advances = sumOf((item) => item.opens && item.account === '542');
      if (advances > parseMoney(limits.advance, LEDGER_CURRENCY))
        issues.push(
          ack(
            'CASH_LIMIT',
            `Avansul spre decontare în numerar de ${lei(advances)} lei depășește plafonul zilnic de ${limits.advance} lei de persoană (Legea nr. 70/2015 art. 3 alin. (1) și (4)): confirmați excepția (de exemplu, cheltuieli de deplasare în interes de serviciu, art. 5).`,
          ),
        );
      const capped = total - loans - advances;
      if (cap !== null && capped > parseMoney(cap, LEDGER_CURRENCY))
        issues.push(
          ack(
            'CASH_LIMIT',
            `${receipt ? 'Încasarea' : 'Plata'} în numerar de ${formatMoney(capped, LEDGER_CURRENCY)} lei depășește plafonul zilnic de ${cap} lei pentru o ${individual ? 'persoană fizică' : 'persoană juridică sau PFA'} (Legea nr. 70/2015): confirmați excepția.`,
          ),
        );
      if (after > parseMoney(limits.ceiling, LEDGER_CURRENCY))
        issues.push(
          ack(
            'CASH_CEILING',
            `Numerarul din casierie ar fi ${formatMoney(after, LEDGER_CURRENCY)} lei, peste plafonul de ${limits.ceiling} lei la sfârșitul zilei (excepție: salarii și plăți către persoane fizice, 3 zile lucrătoare).`,
          ),
        );
    } catch (error) {
      if (!(error instanceof RuleGapError)) throw error;
      issues.push(block('RULE_GAP', error.message));
    }
    if (issues.some((issue) => issue.severity === 'block')) return { effect: null, issues };

    const cash: LineSpec = {
      account: input.account,
      side: receipt ? 'D' : 'C',
      bani: total,
      memo: input.number,
    };
    // The VAT the settled invoices defer under VAT on collection, released on the receipt's date.
    const booked = [cash, ...lines];
    const release = releaseSettled(loaded, settled, input.date as LocalDate, booked);
    if (release.issues.length) return { effect: null, issues: [...issues, ...release.issues] };
    const effect: Effect = {
      schema: 'effect@1',
      date: input.date as LocalDate,
      journalClass: 'general',
      journalCode: 'CASA',
      description:
        input.description ??
        `${receipt ? 'Încasare' : 'Plată'} în numerar ${input.number}${party ? ` ${party.name}` : ''}`.slice(
          0,
          500,
        ),
      lines: booked,
      openItems,
      taxEntries: release.taxEntries,
      schedules: [],
      explanation: {
        summary: `${receipt ? 'Încasare' : 'Plată'} ${formatMoney(total, LEDGER_CURRENCY)} lei, ${input.number}; sold casierie ${formatMoney(after, LEDGER_CURRENCY)} lei.`,
        details: {
          number: input.number,
          balance: formatMoney(after, LEDGER_CURRENCY),
          ...(release.released.length ? { vatOnCollection: release.released } : {}),
        },
      },
    };
    return { effect, issues };
  },
};

export const expenseReportInput = z
  .object({
    /** The advance paid (its open item on 542). */
    advanceId: z.uuid(),
    date: z.string().refine((value): boolean => isLocalDate(value)),
    /** The expense report (decont de cheltuieli) with the receipts. */
    evidenceId: z.uuid(),
    /** What was spent, at the amounts paid, without a fiscal receipt document of its own: a
     * receipt is booked with `receipts.recognize` against the same advance. */
    expenses: z
      .array(
        z
          .object({
            account: z.string().regex(/^6\d{2,5}$/),
            amount: money,
            memo: z.string().trim().min(1).max(500).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(50),
  })
  .strict();
export type ExpenseReportInput = z.infer<typeof expenseReportInput>;

/**
 * The expense report of an advance for expenses (decont de avans, OMFP nr. 2.634/2015): the
 * receipts justify part of the advance, booked to expenses against 542; what is left is returned
 * in cash (a `cash.record` receipt settling the same advance). Spending more than the advance is
 * refused: the difference is paid to the person first, as a further advance. A fiscal receipt of
 * the report is booked on its own with `receipts.recognize` (`payment: advance`), which deducts
 * its VAT when it is a simplified invoice; this books what has no receipt document.
 */
export const expenseReport: Treatment<ExpenseReportInput> = {
  id: 'cash.expenseReport',
  version: 1,
  description: 'Decontul unui avans spre decontare (542): cheltuielile justificate cu documente.',
  input: expenseReportInput,
  agent: true,
  summary: 'Expense report settling a cash advance (542) with the documented expenses.',
  toolset: 'bank',
  subject: (input) => `expense-report:${input.evidenceId}`,
  plan: (input) => ({ evidence: [input.evidenceId], openItems: [{ ids: [input.advanceId] }] }),
  evaluate(input, loaded) {
    const issues: Issue[] = [];
    if (!loaded.evidence.has(input.evidenceId))
      issues.push(block('EVIDENCE', 'Decontul nu este disponibil.', 'evidenceId'));
    const advance = loaded.openItems.get(input.advanceId);
    if (!advance || advance.controlAccount !== '542')
      return {
        effect: null,
        issues: [block('ADVANCE', 'Poziția nu este un avans spre decontare (542).', 'advanceId')],
      };
    const total = input.expenses.reduce(
      (sum, expense) => sum + parseMoney(expense.amount, LEDGER_CURRENCY),
      0n,
    );
    if (total > advance.balanceBani)
      issues.push(
        block(
          'EXCESS',
          `Cheltuielile (${formatMoney(total, LEDGER_CURRENCY)} lei) depășesc avansul nedecontat (${formatMoney(advance.balanceBani, LEDGER_CURRENCY)} lei): plătiți întâi diferența ca avans.`,
        ),
      );
    if (issues.length) return { effect: null, issues };
    const effect: Effect = {
      schema: 'effect@1',
      date: input.date as LocalDate,
      journalClass: 'general',
      journalCode: 'DIVERSE',
      description: 'Decont de cheltuieli din avans',
      lines: [
        ...input.expenses.map((expense): LineSpec => ({
          account: expense.account,
          side: 'D',
          bani: parseMoney(expense.amount, LEDGER_CURRENCY),
          ...(expense.memo ? { memo: expense.memo } : {}),
        })),
        {
          account: '542',
          side: 'C',
          bani: total,
          openItem: advance.id,
          partyId: advance.partyId,
        },
      ],
      openItems: [],
      taxEntries: [],
      schedules: [],
      explanation: {
        summary: `${formatMoney(total, LEDGER_CURRENCY)} lei justificați din avansul de ${formatMoney(advance.balanceBani, LEDGER_CURRENCY)} lei.`,
        details: { advanceId: advance.id },
      },
    };
    return { effect, issues };
  },
};
