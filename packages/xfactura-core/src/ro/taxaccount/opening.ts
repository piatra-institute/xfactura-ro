import { z } from 'zod';
import {
  type Effect,
  type Issue,
  type JsonValue,
  type LineSpec,
  type Loaded,
  type OpenItemSpec,
  type OpenItemState,
  type Treatment,
} from '../../kernel';
import { formatMoney, LEDGER_CURRENCY, parseMoney } from '../../money';
import { questionIssue } from '../../questions/kinds';
import { RuleGapError, type RuleContext } from '../../rules';
import { isLocalDate, monthEnd, monthStart, type LocalDate, type Month } from '../../time';
import { obligationDue, type ObligationKind } from '../obligations';
import { dueGap } from '../treatments/due';
import { payrollPaymentPeriod, type PayrollPeriod } from '../payroll/quarterly';
import {
  carriedForward,
  fineTag,
  isItemizedOpening,
  leiText,
  obligationTag,
  parseTag,
  refundRequested,
  taxOpeningCorrection,
  taxOpeningTreatment,
  taxTypeLabels,
  taxTypes,
  undistributedTag,
  vatPaidAheadTag,
  type ObligationCatalogue,
  type TaxAccounts,
  type TaxType,
} from './obligations';

/*
 * The balances owed to and by the state that the books open with, itemized by obligation and
 * period (`tax.opening`). The general opening carries the outgoing trial balance unchanged, one
 * item per account; this treatment moves each such balance onto one item per obligation, on the
 * same account, so the accounts' balances stay the trial balance's and nothing is counted twice.
 * An obligation owed and a sum overpaid on one account are two rows, never their difference, and
 * a period is only ever the one stated: what nobody can itemize stays on the opening's item and
 * is asked. An itemization that proves wrong once the opening can no longer change is corrected by
 * `tax.correctOpening`: an ordinary entry on the same account that keeps an obligation and a
 * period on what it moves.
 */

const date = z
  .string()
  .refine(isLocalDate, 'Dată calendaristică invalidă.')
  .transform((value) => value as LocalDate);
const amount = z
  .string()
  .regex(/^(0|[1-9]\d{0,15})(\.\d{1,2})?$/, 'Folosiți o sumă pozitivă cu cel mult două zecimale.');
const block = (code: string, message: string, path?: string, details?: JsonValue): Issue => ({
  code,
  severity: 'block',
  message,
  ...(path === undefined ? {} : { path }),
  ...(details === undefined ? {} : { details }),
});
const lei = (bani: bigint) => formatMoney(bani, LEDGER_CURRENCY);

/** What an itemized part of an opening balance is. */
export const taxOpeningKinds = [
  /** What a return declared and is still owed. */
  'principal',
  /** A difference an inspection's decision established, still owed. */
  'assessment',
  /** Paid beyond what was owed, on the tax's own account (a debit balance). */
  'overpaid',
  /** Accessories and fines a decision established (4481). */
  'interest',
  'late_penalty',
  'nondeclaration_penalty',
  'fine',
  /** VAT to recover (4424): carried into the next return, or asked back by the return that
   * declared it (Codul fiscal art. 303 alin. (7)). */
  carriedForward,
  refundRequested,
  /** A payment to the state not distributed yet (4482): to the single account, or VAT paid ahead
   * (`type: vat`), which has an account of its own. */
  'undistributed',
] as const;
export type TaxOpeningKind = (typeof taxOpeningKinds)[number];

const accessoryKinds: readonly TaxOpeningKind[] = [
  'interest',
  'late_penalty',
  'nondeclaration_penalty',
  'fine',
];
const claimKinds: readonly TaxOpeningKind[] = [carriedForward, refundRequested];
/** The kinds that are the company's money at the state: a debit on their account. */
const debitKinds: readonly TaxOpeningKind[] = [...claimKinds, 'overpaid', 'undistributed'];
/** Dated by their decision or, for a claim, not at all: the kinds without a return's deadline. */
const decided: readonly TaxOpeningKind[] = [...accessoryKinds, 'assessment'];

const kindLabels: Record<TaxOpeningKind, string> = {
  principal: 'obligație principală',
  assessment: 'diferență stabilită prin decizie',
  overpaid: 'sumă plătită în plus',
  interest: 'dobânzi',
  late_penalty: 'penalități de întârziere',
  nondeclaration_penalty: 'penalități de nedeclarare',
  fine: 'amendă',
  carried_forward: 'TVA de recuperat, reportată',
  refund_requested: 'TVA cu rambursare solicitată',
  undistributed: 'plată nedistribuită',
};

const rowInput = z
  .object({
    kind: z.enum(taxOpeningKinds),
    /** The tax; `other` for one the tax account does not know (a local tax, an old fund). Not
     * stated for a fine or for a payment to the single account not distributed; `vat` for VAT paid
     * ahead (4482). */
    type: z.enum([...taxTypes, 'other']).optional(),
    /** The period the obligation was declared for: a month (2025-12), a quarter (2025-Q4) or a
     * year (2025). */
    period: z
      .string()
      .regex(/^\d{4}(-(0[1-9]|1[0-2]|Q[1-4]))?$/)
      .optional(),
    amount,
    /** Its due date, where the engine cannot compute it from the return's deadline: a decision's,
     * an extended or an unknown deadline's. */
    dueDate: date.optional(),
    /** What it is, for a tax of type `other`. */
    label: z.string().trim().min(3).max(200).optional(),
    /** The return, decision or statement showing it, when not the reconciliation's own file. */
    evidenceId: z.uuid().optional(),
  })
  .strict();

export const taxOpeningInput = z
  .object({
    /** The day the books open: the first of their first financial year. */
    date,
    /** The reconciliation of the balances with the returns, decisions and payments. */
    evidenceId: z.uuid(),
    /** The general opening whose balances are itemized. */
    openingEntryId: z.uuid(),
    /** A later round itemizes what an earlier one left unknown. */
    round: z.number().int().min(1).max(99).default(1),
    items: z
      .array(
        z
          .object({
            /** The item the general opening created for the account's balance. */
            openItem: z.uuid(),
            rows: z.array(rowInput).min(1).max(500),
          })
          .strict(),
      )
      .min(1)
      .max(200),
  })
  .strict();
export type TaxOpeningInput = z.infer<typeof taxOpeningInput>;
type Items = TaxOpeningInput['items'];
type Row = Items[number]['rows'][number];

export const taxOpeningCorrectionInput = z
  .object({
    /** The day the correction is booked on, in a month still open. */
    date,
    /** What shows the right obligation or period: the return, the decision, the statement. */
    evidenceId: z.uuid(),
    reason: z.string().trim().min(10).max(1000),
    /** Another correction dated the same day. */
    round: z.number().int().min(1).max(99).default(1),
    items: z
      .array(
        z
          .object({
            /** The itemized obligation that is wrong. */
            openItem: z.uuid(),
            /** What it really is. What the rows leave out stays as it was itemized. */
            rows: z.array(rowInput).min(1).max(500),
          })
          .strict(),
      )
      .min(1)
      .max(200),
  })
  .strict();
export type TaxOpeningCorrectionInput = z.infer<typeof taxOpeningCorrectionInput>;

/** The first and last months of a stated period. */
function monthsOf(period: string): { first: Month; last: Month } {
  const year = period.slice(0, 4);
  const quarter = /-Q([1-4])$/.exec(period);
  if (quarter) {
    const last = Number(quarter[1]) * 3;
    return {
      first: `${year}-${String(last - 2).padStart(2, '0')}` as Month,
      last: `${year}-${String(last).padStart(2, '0')}` as Month,
    };
  }
  return period.length === 4
    ? { first: `${year}-01` as Month, last: `${year}-12` as Month }
    : { first: period as Month, last: period as Month };
}

type Span = 'month' | 'quarter' | 'year';
const spanOf = (period: string): Span =>
  period.length === 4 ? 'year' : period.includes('Q') ? 'quarter' : 'month';
/** The periods each tax is declared for. */
const spans: Record<TaxType, readonly Span[]> = {
  vat: ['month', 'quarter'],
  profit: ['quarter', 'year'],
  micro: ['quarter'],
  // Each month of a quarterly D112 is declared apart (Codul fiscal art. 147 alin. (4)).
  salary_tax: ['month'],
  cas: ['month'],
  cass: ['month'],
  cam: ['month'],
  dividend_tax: ['month'],
  interest_tax: ['month'],
  rent_tax: ['month'],
  ip_tax: ['month'],
  nonresident_dividend_tax: ['month'],
  nonresident_interest_tax: ['month'],
  nonresident_royalty_tax: ['month'],
  nonresident_commission_tax: ['month'],
  nonresident_services_tax: ['month'],
};
const spanNames: Record<Span, string> = {
  month: 'o lună (2025-12)',
  quarter: 'un trimestru (2025-Q4)',
  year: 'un an (2025)',
};

/** The D112 period recorded for a month's own year, as the payroll reads it; null when no fact
 * of that year says. */
function payrollPeriodOf(loaded: Loaded, month: string): PayrollPeriod | null {
  let period: PayrollPeriod | null = null;
  for (const fact of loaded.profile)
    if (
      fact.axis === 'payroll.period' &&
      fact.effectiveFrom >= `${month.slice(0, 4)}-01-01` &&
      fact.effectiveFrom <= monthEnd(month as Month)
    )
      period = fact.value as PayrollPeriod;
  return period;
}

/** The deadline a principal obligation is due by, as the return that declares it gives it: null
 * when the books or the register cannot tell, and the date is then the person's to state. A deadline
 * the register does not have goes to `issues`: the proposal rests on its absence. */
function computedDue(
  type: TaxType,
  period: string,
  loaded: Loaded,
  rules: RuleContext,
  issues: Issue[],
): LocalDate | null {
  let kind: ObligationKind;
  let counted = period;
  switch (type) {
    case 'vat':
      kind = 'D300';
      break;
    case 'profit':
      kind = spanOf(period) === 'year' ? 'D101' : 'D100.profit';
      break;
    case 'micro':
      kind = 'D100.micro';
      break;
    case 'dividend_tax':
      kind = 'D100.dividends';
      break;
    case 'ip_tax':
      kind = 'D112';
      break;
    case 'salary_tax':
    case 'cas':
    case 'cass':
    case 'cam': {
      const filing = payrollPeriodOf(loaded, period);
      if (!filing) return null;
      const paid = payrollPaymentPeriod(period, filing);
      kind = paid.deadline;
      counted = paid.counted;
      break;
    }
    // Due on the day it was withheld (Codul fiscal art. 97 alin. (2)), which a month does not say.
    case 'interest_tax':
      return null;
    default:
      kind = 'D100.withholding';
  }
  const months = monthsOf(counted);
  try {
    return obligationDue(
      kind,
      { start: monthStart(months.first), end: monthEnd(months.last) },
      rules,
    ).due;
  } catch (error) {
    if (!(error instanceof RuleGapError)) throw error;
    issues.push(
      dueGap(error, `${taxTypeLabels[type]} ${period}`, 'scadența este cea indicată de o persoană'),
    );
    return null;
  }
}

/** The kinds an account's balance may be made of. */
function kindsOf(account: string, accounts: TaxAccounts): readonly TaxOpeningKind[] {
  if (account === accounts.accessories) return accessoryKinds;
  if (account === accounts.undistributed) return ['undistributed'];
  if (accounts.refundable.includes(account)) return claimKinds;
  return ['principal', 'assessment', 'overpaid'];
}

/** The taxes an account may hold. */
function typesOf(account: string, catalogue: ObligationCatalogue, accounts: TaxAccounts) {
  if (accounts.refundable.includes(account)) return ['vat'];
  if (account === accounts.accessories) return [...taxTypes, 'other'];
  const own = catalogue.principal[account];
  if (own) return [own.type];
  return [
    ...new Set(Object.values(catalogue.byTreatment[account] ?? {}).map((entry) => entry.type)),
    'other',
  ];
}

const rowName = (row: Pick<Row, 'type' | 'kind' | 'period' | 'label'>) =>
  [
    row.type && row.type !== 'other' ? taxTypeLabels[row.type] : row.label,
    kindLabels[row.kind],
    row.period,
  ]
    .filter(Boolean)
    .join(', ');

const tagOf = (row: Row) =>
  row.kind === 'fine'
    ? fineTag
    : row.kind === 'undistributed'
      ? row.type === 'vat'
        ? vatPaidAheadTag
        : undistributedTag
      : obligationTag(row.type ?? 'other', row.period ?? '', row.kind);

/** Whether an item is an opening balance towards the state that nobody itemized and that can be:
 * one in a currency (the Union scheme's VAT) is outside the tax account in lei and its returns. */
export const isUnitemizedOpening = (item: Pick<OpenItemState, 'kind' | 'origin' | 'currency'>) =>
  isGeneralOpening(item) && item.currency === LEDGER_CURRENCY;

/** Whether an item is a balance towards the state opened by the general opening. */
export const isGeneralOpening = (item: Pick<OpenItemState, 'kind' | 'origin'>) =>
  (item.kind === 'tax.payable' || item.kind === 'tax.receivable') &&
  item.origin?.treatmentId === 'ledger.general' &&
  /^opening:\d{4}-\d{2}-\d{2}$/.test(item.origin.subject);

/** The question an unitemized balance is asked by. */
export const taxOpeningQuestion = (openItem: string, account: string, balance: bigint) => ({
  kind: 'tax.opening' as const,
  subject: { kind: 'openItem', id: openItem },
  params: {
    account,
    amount: lei(balance < 0n ? -balance : balance),
    side: balance < 0n ? ('owed' as const) : ('recoverable' as const),
  },
});

/** The rows' own checks, each refusal at its field. */
function rowIssues(
  row: Row,
  path: string,
  account: string,
  opening: LocalDate,
  catalogue: ObligationCatalogue,
  accounts: TaxAccounts,
): Issue[] {
  const kinds = kindsOf(account, accounts);
  if (!kinds.includes(row.kind))
    return [
      block(
        'TAX_OPENING_KIND',
        `Pe contul ${account} se preiau numai: ${kinds.map((kind) => kindLabels[kind]).join(', ')}.`,
        `${path}.kind`,
      ),
    ];
  const issues: Issue[] = [];
  if (parseMoney(row.amount, LEDGER_CURRENCY) === 0n)
    issues.push(
      block('TAX_OPENING_AMOUNT', 'Indicați o sumă mai mare decât zero.', `${path}.amount`),
    );
  const untyped = row.kind === 'fine' || row.kind === 'undistributed';
  if (untyped) {
    const paidAhead = row.kind === 'undistributed' && row.type === 'vat';
    if ((row.type && !paidAhead) || row.period)
      issues.push(
        block(
          'TAX_OPENING_TYPE',
          row.kind === 'undistributed'
            ? 'Pentru o plată nedistribuită nu se indică perioada, iar tipul se indică doar pentru TVA plătită în avans: fără tip, suma este din contul unic.'
            : 'Pentru amendă nu se indică tipul obligației și nici perioada.',
          path,
        ),
      );
  } else {
    const types = typesOf(account, catalogue, accounts);
    if (!row.type || !types.includes(row.type))
      issues.push(
        block(
          'TAX_OPENING_TYPE',
          `Indicați tipul obligației din contul ${account}: ${types
            .map((type) => (type === 'other' ? 'altă obligație' : taxTypeLabels[type as TaxType]))
            .join('; ')}.`,
          `${path}.type`,
        ),
      );
    if (row.type === 'other' && !row.label)
      issues.push(block('TAX_OPENING_LABEL', 'Indicați denumirea obligației.', `${path}.label`));
    if (!row.period)
      issues.push(
        block(
          'TAX_OPENING_PERIOD',
          `Indicați perioada pentru care s-a declarat suma (${rowName(row)}). Dacă nu o cunoașteți, scoateți rândul: suma rămâne nedefalcată pe obligații și perioade până la clarificare.`,
          `${path}.period`,
        ),
      );
    else {
      const allowed = row.type && row.type !== 'other' ? spans[row.type] : null;
      if (allowed && !allowed.includes(spanOf(row.period)))
        issues.push(
          block(
            'TAX_OPENING_PERIOD',
            `${taxTypeLabels[row.type as TaxType]}: perioada este ${allowed.map((span) => spanNames[span]).join(' sau ')}.`,
            `${path}.period`,
          ),
        );
      else if (monthEnd(monthsOf(row.period).last) >= opening)
        issues.push(
          block(
            'TAX_OPENING_PERIOD',
            `Perioada ${row.period} nu se încheie înainte de ${opening}: obligațiile ei se înregistrează în registrele curente.`,
            `${path}.period`,
          ),
        );
    }
  }
  if (row.dueDate && debitKinds.includes(row.kind))
    issues.push(
      block(
        'TAX_OPENING_DUE',
        'O sumă de recuperat de la stat nu are scadență.',
        `${path}.dueDate`,
      ),
    );
  return issues;
}

/** What the itemization reads of the register, or the gap that stops it. */
function itemizationRules(rules: RuleContext, day: LocalDate) {
  try {
    return {
      catalogue: rules.param<ObligationCatalogue>('ro.taxaccount.obligations', 'payment_date', day),
      accounts: rules.param<TaxAccounts>(
        'ro.taxaccount.accounts',
        'accounting_transaction_date',
        day,
      ),
    };
  } catch (error) {
    if (!(error instanceof RuleGapError)) throw error;
    return block('RULE_GAP', error.message, undefined, { ...error.gap });
  }
}

/** The standing postings outside the opening that settled part of an opening balance. */
const settlementsOf = (item: OpenItemState, loaded: Loaded) => {
  const posted = (item.history ?? []).flatMap((id) => loaded.entries.get(id) ?? []);
  const reversed = new Set(posted.flatMap((entry) => entry.reverses ?? []));
  return posted.filter(
    (entry) =>
      entry.journalCode !== 'DESCHIDERE' && entry.reverses === undefined && !reversed.has(entry.id),
  );
};

const magnitude = (bani: bigint) => (bani < 0n ? -bani : bani);

/** What tells an itemized obligation from another: the partner, the account, what it is and, for a
 * tax of type `other`, its name. */
const itemizedKey = (item: OpenItemState) => {
  const tag = item.origin?.tag;
  if (!tag) return null;
  const key = `${item.partyId}|${item.controlAccount}|${tag}`;
  return parseTag(tag)?.type === 'other' ? `${key}|${nameKey(item.origin?.memo ?? '')}` : key;
};

/** A row's name as compared: two taxes of type `other` differ by it. */
const nameKey = (name: string) => name.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

interface Itemized {
  issues: Issue[];
  gaps: Issue[];
  lines: LineSpec[];
  openItems: OpenItemSpec[];
  rows: JsonValue[];
  /** Each row's obligation, as `itemizedKey` reads one. */
  keys: { key: string; name: string }[];
  /** Due dates a person stated that the engine did not compute the same. */
  stated: JsonValue[];
  /** The sources whose gross debt grows, in bani: before, what is now owed, and what is stated as
   * overpaid beside it. */
  grown: { source: OpenItemState; before: bigint; after: bigint; at: string }[];
  /** What stays on each source item, signed. */
  remainders: { source: OpenItemState; bani: bigint; at: string }[];
}

/**
 * Moves the sources' balances onto one item per obligation, on the same accounts. `opening` is
 * the day the books open, `refusal` why an item cannot be a source, `held` the obligations
 * already itemized, which no row may state again.
 */
function itemize(
  items: Items,
  loaded: Loaded,
  rules: RuleContext,
  taxes: { catalogue: ObligationCatalogue; accounts: TaxAccounts },
  opening: LocalDate,
  refusal: (item: OpenItemState | undefined) => Issue | null,
  held: ReadonlySet<string>,
): Itemized {
  const { catalogue, accounts } = taxes;
  const issues: Issue[] = [];
  const lines: LineSpec[] = [];
  const openItems: OpenItemSpec[] = [];
  const stated: JsonValue[] = [];
  // The deadlines looked for and not in the register: they stop nothing.
  const gaps: Issue[] = [];
  const itemized: JsonValue[] = [];
  const keys: Itemized['keys'] = [];
  const remainders: Itemized['remainders'] = [];
  const grown: Itemized['grown'] = [];
  const seen = new Set<string>();
  items.forEach((group, index) => {
    const at = `items.${index}`;
    const source = loaded.openItems.get(group.openItem);
    const refused = refusal(source);
    if (!source || refused) {
      issues.push({ ...refused!, path: `${at}.openItem` });
      return;
    }
    if (seen.has(source.id)) {
      issues.push(
        block(
          'TAX_OPENING_ITEM',
          'Poziția apare de două ori: puneți toate rândurile ei la un loc.',
          `${at}.openItem`,
        ),
      );
      return;
    }
    seen.add(source.id);
    if (loaded.parties.get(source.partyId)?.kind !== 'ro_public_institution') {
      issues.push(
        block(
          'TAX_AUTHORITY',
          `Soldul contului ${source.controlAccount} este deschis pe un partener care nu este instituție publică. Stornați nota de deschidere și deschideți soldul pe autoritatea fiscală.`,
          `${at}.openItem`,
        ),
      );
      return;
    }
    if (source.currency !== LEDGER_CURRENCY) {
      issues.push(
        block('CURRENCY', 'Obligațiile față de stat se preiau în lei.', `${at}.openItem`),
      );
      return;
    }
    const account = source.controlAccount.split('.')[0]!;
    let net = 0n;
    let owed = 0n;
    group.rows.forEach((row, number) => {
      const path = `${at}.rows.${number}`;
      const problems = rowIssues(row, path, account, opening, catalogue, accounts);
      if (row.evidenceId && !loaded.evidence.has(row.evidenceId))
        problems.push(
          block(
            'EVIDENCE',
            'Documentul justificativ al sumei nu este disponibil.',
            `${path}.evidenceId`,
          ),
        );
      const tag = tagOf(row);
      // Two taxes of type `other` differ by their names, two fines by nothing the books keep.
      const key = `${source.partyId}|${source.controlAccount}|${tag}`;
      const named = row.type === 'other' ? `${key}|${nameKey(rowName(row))}` : key;
      if (row.kind !== 'fine' && row.kind !== 'undistributed') {
        if (seen.has(named) || held.has(named))
          problems.push(
            block(
              'TAX_OPENING_DUPLICATE',
              `${rowName(row)}: obligația este deja preluată. Indicați-o o singură dată, cu suma totală.`,
              path,
            ),
          );
        seen.add(named);
        keys.push({ key: named, name: rowName(row) });
      }
      if (problems.length) {
        issues.push(...problems);
        return;
      }
      const bani = parseMoney(row.amount, LEDGER_CURRENCY);
      const debit = debitKinds.includes(row.kind);
      let due = row.dueDate ?? null;
      if (!debit) {
        const computed =
          row.kind === 'principal' && row.type && row.type !== 'other' && row.period
            ? computedDue(row.type, row.period, loaded, rules, gaps)
            : null;
        if (!due && !computed) {
          issues.push(
            block(
              'TAX_OPENING_DUE',
              decided.includes(row.kind)
                ? `${rowName(row)}: indicați termenul de plată din decizie.`
                : `${rowName(row)}: scadența nu se poate calcula din registre. Indicați-o din declarație.`,
              `${path}.dueDate`,
            ),
          );
          return;
        }
        if (due && due !== computed)
          stated.push({ row: rowName(row), stated: due, computed: computed });
        due ??= computed;
      }
      const ref = `tax-${index}-${number}`;
      net += debit ? bani : -bani;
      if (!debit) owed += bani;
      openItems.push({
        ref,
        kind: source.kind,
        controlAccount: source.controlAccount,
        partyId: source.partyId,
        currency: LEDGER_CURRENCY,
        normalSide: source.normalSide,
        // A sum overpaid is a debit on the tax's own account.
        mayReverse: row.kind === 'overpaid',
        ...(due ? { dueDate: due } : {}),
      });
      lines.push({
        account: source.controlAccount,
        side: debit ? 'D' : 'C',
        bani,
        openItem: ref,
        partyId: source.partyId,
        analytics: { item: tag },
        memo: rowName(row).slice(0, 500),
      });
      itemized.push({
        openItem: source.id,
        account: source.controlAccount,
        type: row.type ?? null,
        kind: row.kind,
        period: row.period ?? null,
        due,
        amount: lei(bani),
      });
    });
    const remainder = source.balanceBani - net;
    if (remainder !== 0n && remainder > 0n !== source.balanceBani > 0n) {
      issues.push(
        block(
          'TAX_OPENING_EXCEEDS',
          `Contul ${source.controlAccount}: sumele defalcate (${leiText(net < 0n ? -net : net)}) depășesc soldul preluat rămas (${leiText(source.balanceBani < 0n ? -source.balanceBani : source.balanceBani)}).`,
          `${at}.rows`,
        ),
      );
      return;
    }
    // Sums against the balance (overpaid on a debt) with too little on its own side would leave
    // on it a debt larger than it was, which no row states.
    if (magnitude(remainder) > magnitude(source.balanceBani)) {
      issues.push(
        block(
          'TAX_OPENING_UNSTATED',
          `Contul ${source.controlAccount}: după aceste rânduri ar rămâne ${leiText(magnitude(remainder))}, mai mult decât soldul preluat (${leiText(magnitude(source.balanceBani))}). Indicați și obligația din care s-a plătit în plus, cu suma ei întreagă.`,
          `${at}.rows`,
        ),
      );
      return;
    }
    const before = source.balanceBani < 0n ? -source.balanceBani : 0n;
    const after = owed + (remainder < 0n ? -remainder : 0n);
    if (after > before) grown.push({ source, before, after, at });
    if (net !== 0n) {
      const amount = net < 0n ? -net : net;
      const tag = isItemizedOpening(source) ? source.origin?.tag : null;
      lines.push({
        account: source.controlAccount,
        openItem: source.id,
        partyId: source.partyId,
        // The opening's own balance moves within the opening. A correction, dated in a current
        // month, takes back in red what the obligation was opened with, so the account's
        // turnover does not grow, and stays under the obligation it leaves.
        ...(tag
          ? { side: net < 0n ? 'C' : 'D', bani: -amount, analytics: { item: tag } }
          : { side: net < 0n ? 'D' : 'C', bani: amount }),
        memo: 'Sold preluat, defalcat pe obligații și perioade',
      });
    }
    if (remainder !== 0n) remainders.push({ source, bani: remainder, at });
  });
  return { issues, gaps, lines, openItems, rows: itemized, keys, stated, grown, remainders };
}

const statedDue = (rows: JsonValue[]): Issue[] =>
  rows.length
    ? [
        {
          code: 'TAX_OPENING_DUE_STATED',
          severity: 'ack',
          message:
            'Confirmați scadențele indicate manual: nu se pot calcula din registre sau diferă de termenul legal calculat.',
          details: { rows },
        },
      ]
    : [];

const clauses = [
  'L207/2015:art.163(2)-(5)',
  'L207/2015:art.165(1),(3)',
  'OPANAF551/2021:anexa',
  'OMFP1802/2014:conturi.442',
  'OMFP1802/2014:conturi.448',
];
const evidenceOf = (input: { evidenceId: string; items: Items }) => [
  ...new Set([
    input.evidenceId,
    ...input.items.flatMap((item) => item.rows.flatMap((row) => row.evidenceId ?? [])),
  ]),
];

export const taxOpening: Treatment<TaxOpeningInput> = {
  id: taxOpeningTreatment,
  version: 1,
  description:
    'Preluarea obligațiilor fiscale la deschidere: soldurile datorate statului sau de recuperat, pe tip de obligație și perioadă.',
  input: taxOpeningInput,
  agent: true,
  summary:
    'Itemizes the opening balances owed to or by the state by obligation and period, on the same accounts. What cannot be itemized is left out and stays a question: never net two obligations or guess a period.',
  toolset: 'tax',
  dataClasses: ['books', 'tax'],
  subject: (input) => `opening:${input.date}:tax:${input.round}`,
  plan: (input) => ({
    evidence: evidenceOf(input),
    openItems: [{ ids: input.items.map((item) => item.openItem), origins: true, history: true }],
    generalOpening: { date: input.date, citedEntryId: input.openingEntryId },
    entries: [input.openingEntryId],
    profile: true,
  }),
  // The authorities, and every item they already hold on these accounts: an obligation itemized
  // by an earlier round is not itemized again. The postings on the items: what settled them.
  followUp(input, loaded) {
    const items = input.items.flatMap((item) => loaded.openItems.get(item.openItem) ?? []);
    const parties = [...new Set(items.map((item) => item.partyId))].sort();
    if (!parties.length) return null;
    const accounts = [...new Set(items.map((item) => item.controlAccount))].sort();
    const history = items.flatMap((item) => item.history ?? []);
    return {
      parties,
      entries: [...new Set(history)].filter((id) => id !== input.openingEntryId).sort(),
      openItems: parties.map((partyId) => ({ partyId, accounts, origins: true })),
    };
  },
  evaluate(input, loaded, rules) {
    const issues: Issue[] = [];
    if (!loaded.evidence.has(input.evidenceId))
      issues.push(
        block('EVIDENCE', 'Situația de preluare a obligațiilor nu este disponibilă.', 'evidenceId'),
      );
    if (loaded.generalOpening?.entryId !== input.openingEntryId)
      issues.push(
        block(
          'TAX_OPENING_ENTRY',
          loaded.generalOpening?.citedEntryReversed
            ? 'Nota generală de deschidere indicată a fost stornată. Indicați nota generală de deschidere în vigoare.'
            : 'Indicați nota generală de deschidere în vigoare, contabilizată la aceeași dată.',
          'openingEntryId',
        ),
      );
    if (issues.length) return { effect: null, issues };
    const taxes = itemizationRules(rules, input.date);
    if ('code' in taxes) return { effect: null, issues: [taxes] };
    // What an earlier round itemized and still stands, paid since or not.
    const held = new Set(
      [...loaded.openItems.values()].flatMap((item) => {
        const key = itemizedKey(item);
        return isItemizedOpening(item) && key && !item.origin?.reversed ? [key] : [];
      }),
    );
    const result = itemize(
      input.items,
      loaded,
      rules,
      taxes,
      input.date,
      (item) => {
        if (!item || item.originEntryId !== input.openingEntryId || !isGeneralOpening(item))
          return block(
            'TAX_OPENING_ITEM',
            'Indicați o poziție deschisă de nota generală de deschidere pe un cont de datorii sau creanțe fiscale.',
          );
        // A payment made before the balance was itemized settled no known obligation: distributed
        // again after it, it follows the legal order.
        const settled = settlementsOf(item, loaded);
        return settled.length
          ? block(
              'TAX_OPENING_SETTLED',
              `Contul ${item.controlAccount}: soldul preluat a fost stins, integral sau parțial, prin ${settled.map((entry) => `nota nr. ${entry.number} din ${entry.date}`).join(', ')}. Stornați ce l-a stins, defalcați soldul pe obligații și perioade, apoi înregistrați din nou operațiunea: plata se distribuie atunci pe obligații, în ordinea legală.`,
              undefined,
              { entryIds: settled.map((entry) => entry.id) },
            )
          : null;
      },
      held,
    );
    issues.push(...result.issues);
    if (issues.length) return { effect: null, issues: [...issues, ...result.gaps] };
    issues.push(
      ...result.gaps,
      ...statedDue(result.stated),
      ...result.remainders.map(({ source, bani, at }) =>
        questionIssue(
          'TAX_OPENING_REMAINDER',
          `Contul ${source.controlAccount}: ${leiText(bani < 0n ? -bani : bani)} rămân nedefalcați pe obligații și perioade. Suma nu primește perioadă și nu intră în decontul de TVA până la clarificare.`,
          taxOpeningQuestion(source.id, source.controlAccount, bani),
          'ack',
          at,
        ),
      ),
    );
    const description = 'Preluarea obligațiilor fiscale la deschidere, pe obligații și perioade';
    const effect: Effect = {
      schema: 'effect@1',
      date: input.date,
      journalClass: 'general',
      journalCode: 'DESCHIDERE',
      description,
      lines: result.lines,
      openItems: result.openItems,
      taxEntries: [],
      schedules: [],
      explanation: {
        summary: description,
        details: {
          openingEntryId: input.openingEntryId,
          evidenceId: input.evidenceId,
          round: input.round,
          rows: result.rows,
          clauses,
        },
      },
    };
    return { effect, issues };
  },
};

/**
 * Corrects an itemized opening obligation whose type or period proves wrong: what it still owes
 * (or is owed) moves onto the right one, on the same account, by an ordinary entry. The opening,
 * and the reconciliation it was activated on, stay as they were.
 */
export const correctTaxOpening: Treatment<TaxOpeningCorrectionInput> = {
  id: taxOpeningCorrection,
  version: 1,
  description:
    'Corectarea obligației sau a perioadei cu care a fost preluat la deschidere un sold fiscal, printr-o notă curentă.',
  input: taxOpeningCorrectionInput,
  agent: true,
  summary:
    'Moves what an itemized opening tax balance still holds onto the right obligation and period, same account, by an ordinary entry: use it once the opening is fixed. Never netted, never guessed.',
  toolset: 'tax',
  dataClasses: ['books', 'tax'],
  subject: (input) => `tax.correctOpening:${input.date}:${input.round}`,
  plan: (input) => ({
    evidence: evidenceOf(input),
    openItems: [{ ids: input.items.map((item) => item.openItem), origins: true }],
    profile: true,
  }),
  followUp(input, loaded) {
    // The authorities, and the obligations they already hold on these accounts.
    const items = input.items.flatMap((item) => loaded.openItems.get(item.openItem) ?? []);
    const parties = [...new Set(items.map((item) => item.partyId))].sort();
    if (!parties.length) return null;
    const accounts = [...new Set(items.map((item) => item.controlAccount))].sort();
    return {
      parties,
      openItems: parties.map((partyId) => ({ partyId, accounts, origins: true })),
    };
  },
  evaluate(input, loaded, rules) {
    const issues: Issue[] = [];
    if (!loaded.evidence.has(input.evidenceId))
      issues.push(
        block(
          'EVIDENCE',
          'Documentul care arată obligația corectă nu este disponibil.',
          'evidenceId',
        ),
      );
    // The books open on the first day of their first financial year.
    const opening = loaded.years
      .filter((year) => year.kind === 'financial')
      .map((year) => year.from)
      .sort()[0];
    if (!opening || input.date < opening)
      issues.push(block('DATE', 'Data corecției precedă deschiderea registrelor.', 'date'));
    if (!opening || issues.length) return { effect: null, issues };
    const taxes = itemizationRules(rules, input.date);
    if ('code' in taxes) return { effect: null, issues: [taxes] };
    const result = itemize(
      input.items,
      loaded,
      rules,
      taxes,
      opening,
      (item) =>
        !item || !isItemizedOpening(item)
          ? block(
              'TAX_OPENING_ITEM',
              'Indicați o obligație preluată la deschidere, defalcată pe tip și perioadă.',
            )
          : item.balanceBani === 0n
            ? block(
                'TAX_OPENING_ITEM',
                'Obligația nu mai are sold. Dacă a fost stinsă printr-o plată sau o compensare, stornați întâi acea notă, corectați obligația, apoi înregistrați din nou operațiunea.',
              )
            : null,
      new Set(),
    );
    issues.push(...result.issues);
    if (issues.length) return { effect: null, issues: [...issues, ...result.gaps] };
    const description = 'Corectarea obligațiilor fiscale preluate la deschidere';
    const effect: Effect = {
      schema: 'effect@1',
      date: input.date,
      journalClass: 'general',
      journalCode: 'DIVERSE',
      description,
      lines: result.lines,
      openItems: result.openItems,
      taxEntries: [],
      schedules: [],
      explanation: {
        summary: `${description}: ${input.reason}`.slice(0, 500),
        details: {
          evidenceId: input.evidenceId,
          reason: input.reason,
          round: input.round,
          rows: result.rows,
          clauses,
        },
      },
    };
    // Rows onto an obligation another item already holds: the two add up, each on its own item.
    const sources = new Set(input.items.map((item) => item.openItem));
    const moved = new Map(result.keys.map(({ key, name }) => [key, name] as const));
    const doubled = [...loaded.openItems.values()].filter((item) => {
      const key = itemizedKey(item);
      return (
        isItemizedOpening(item) &&
        !item.origin?.reversed &&
        !sources.has(item.id) &&
        !!key &&
        moved.has(key)
      );
    });
    issues.push(
      ...result.gaps,
      ...statedDue(result.stated),
      ...doubled.map((item) => ({
        code: 'TAX_OPENING_HELD',
        severity: 'ack' as const,
        message: `${moved.get(itemizedKey(item)!)}: aceeași obligație este deja preluată, cu un sold de ${leiText(magnitude(item.balanceBani))}. Suma corectată se adaugă la ea, ca poziție separată. Confirmați că nu este aceeași sumă.`,
        details: { openItem: item.id },
      })),
      ...result.grown.map(({ source, before, after, at }) => ({
        code: 'TAX_OPENING_GROWN',
        severity: 'ack' as const,
        message: `Contul ${source.controlAccount}: datoria crește de la ${leiText(before)} la ${leiText(after)}, iar diferența apare ca sumă plătită în plus. Confirmați ambele sume.`,
        path: `${at}.rows`,
      })),
      ...result.remainders.map(({ source, bani, at }) => ({
        code: 'TAX_OPENING_STAYS',
        severity: 'ack' as const,
        message: `Contul ${source.controlAccount}: ${leiText(magnitude(bani))} rămân pe obligația inițială (${source.origin?.memo ?? 'fără denumire'}). Confirmați că numai restul era greșit.`,
        path: at,
      })),
    );
    return { effect, issues };
  },
};
