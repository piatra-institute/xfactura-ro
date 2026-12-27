import { z } from 'zod';
import {
  accountCodePattern,
  financialYearOf,
  type DocumentRecord,
  type Effect,
  type Issue,
  type LineSpec,
  type OpenItemKind,
  type OpenItemSpec,
  type Side,
  type StockMoveSpec,
  type TaxEntrySpec,
  type Treatment,
  profileAt,
  vatPeriodOf,
} from '../../kernel';
import { isSupportedCurrency, LEDGER_CURRENCY, parseMoney } from '../../money';
import { isLocalDate, type LocalDate } from '../../time';
import { controlKindOf } from '../chart';
import { adjustmentCodes } from '../exempt/codes';
import { reverseStock } from '../stock/valuation';
import { roDate } from '../texts';
import { correctionPeriod } from '../vat-periods';
import { inSpecialReturn } from '../vat-regularization';

const date = z
  .string()
  .refine(isLocalDate, 'Dată calendaristică invalidă.')
  .transform((value) => value as LocalDate);
const signedAmount = z
  .string()
  .regex(/^-?(0|[1-9]\d{0,15})(\.\d{1,2})?$/, 'Folosiți o sumă cu cel mult două zecimale.');
const decimal = z.string().regex(/^(0|[1-9]\d{0,15})(\.\d{1,8})?$/);
const reference = z.string().trim().min(1).max(100);
const itemRef = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);

const block = (code: string, message: string, path?: string): Issue => ({
  code,
  severity: 'block',
  message,
  ...(path === undefined ? {} : { path }),
});

/**
 * The entry that already books a document, as a person finds it in the journals: by its number,
 * its journal and its date, as the kernel names entries elsewhere. Numbers restart per journal
 * class, so the journal is part of the reference. The identifiers stay in an issue's details.
 */
export const bookedBy = (booking: NonNullable<DocumentRecord['booking']>) =>
  `nota nr. ${booking.number} din jurnalul ${booking.journalCode}, din data de ${booking.date}`;

/** Kinds whose balance normally sits on the debit side. */
const debitKinds = new Set<OpenItemKind>([
  'receivable',
  'advance.paid',
  'accrual.receivable',
  'deferral.expense',
  'tax.receivable',
  'unapplied.payment',
]);

const lineInput = z
  .object({
    account: z.string().regex(accountCodePattern),
    side: z.enum(['D', 'C']),
    amount: signedAmount,
    partyId: z.uuid().optional(),
    /** An existing open item this line settles or adjusts. */
    openItem: z.uuid().optional(),
    /** A new open item, declared in `newItems`, this line creates. */
    newItem: itemRef.optional(),
    currency: z
      .object({
        code: z.string().regex(/^[A-Z]{3}$/),
        amount: signedAmount,
        rate: decimal,
        rateId: z.string().min(1).max(100),
      })
      .strict()
      .optional(),
    costCenter: z.string().trim().min(1).max(50).optional(),
    project: z.string().trim().min(1).max(50).optional(),
    memo: z.string().trim().min(1).max(500).optional(),
  })
  .strict()
  .refine((line) => !(line.openItem && line.newItem), 'O linie are o singură poziție deschisă.');

export const generalJournalInput = z
  .object({
    date,
    purpose: z.enum(['opening', 'general', 'adjustment']),
    reference,
    description: z.string().trim().min(3).max(1000),
    evidenceId: z.uuid(),
    lines: z.array(lineInput).min(2).max(2000),
    newItems: z
      .array(
        z
          .object({
            ref: itemRef,
            partyId: z.uuid(),
            /** The document whose balance an opening item carries. */
            documentId: z.uuid().optional(),
            dueDate: date.optional(),
            mayReverse: z.boolean().optional(),
          })
          .strict(),
      )
      .max(2000)
      .default([]),
  })
  .strict();
export type GeneralJournalInput = z.infer<typeof generalJournalInput>;

/**
 * An explicit journal entry: an opening position at the start of a financial year, a general
 * entry, or an adjustment. Lines on control accounts name the open item they create or settle,
 * so receivables, payables and other subledgers stay itemized by partner. It records no tax
 * entries: VAT and other taxes go through their own treatments.
 */
export const generalJournal: Treatment<GeneralJournalInput> = {
  id: 'ledger.general',
  version: 1,
  description:
    'Notă contabilă explicită: poziție de deschidere, înregistrare generală sau ajustare, cu documentul justificativ.',
  input: generalJournalInput,
  agent: true,
  summary:
    'Explicit journal entry (opening balance, general entry or adjustment) with its supporting document; opening items may retain their recorded documents.',
  subject: (input) =>
    input.purpose === 'opening'
      ? `opening:${input.date}`
      : `journal:${input.purpose}:${input.reference}`,
  plan: (input) => ({
    evidence: [input.evidenceId],
    openItems: [{ ids: input.lines.flatMap((line) => (line.openItem ? [line.openItem] : [])) }],
    parties: [...new Set(input.newItems.map((item) => item.partyId))],
    ...(input.newItems.some((item) => item.documentId)
      ? {
          documents: [...new Set(input.newItems.flatMap((item) => item.documentId ?? []))],
          documentBookings: [...new Set(input.newItems.flatMap((item) => item.documentId ?? []))],
        }
      : {}),
  }),
  evaluate(input, loaded) {
    const issues: Issue[] = [];
    if (!loaded.evidence.has(input.evidenceId))
      issues.push(block('EVIDENCE', 'Documentul justificativ nu este disponibil.', 'evidenceId'));
    if (input.purpose === 'opening' && financialYearOf(loaded, input.date)?.from !== input.date)
      issues.push(
        block(
          'OPENING_DATE',
          'Poziția de deschidere se înregistrează la începutul exercițiului.',
          'date',
        ),
      );
    // The ledger is continuous: a year after the first opens with its previous year's balances,
    // and an opening entry there would count them twice. The books open once, with their first
    // year (the database refuses it too, `inv:opening_first_year`).
    const earlier = loaded.years
      .filter((year) => year.kind === 'financial' && year.to < input.date)
      .sort((a, b) => (a.from < b.from ? -1 : 1))
      .at(-1);
    if (input.purpose === 'opening' && earlier)
      issues.push(
        block(
          'OPENING_EARLIER_YEAR',
          `Registrele țin exercițiul ${earlier.from} – ${earlier.to}: soldurile lui se preiau fără notă de deschidere. Nota de deschidere (DESCHIDERE) se înregistrează doar la începutul primului exercițiu al registrelor.`,
          'date',
        ),
      );

    const declared = new Map(input.newItems.map((item) => [item.ref, item]));
    for (const [index, item] of input.newItems.entries()) {
      if (!item.documentId) continue;
      const path = `newItems.${index}.documentId`;
      const document = loaded.documents.get(item.documentId);
      if (input.purpose !== 'opening')
        issues.push(
          block(
            'OPENING_DOCUMENT_ONLY',
            'O poziție nouă poate numi un document doar într-o notă de deschidere.',
            path,
          ),
        );
      if (!document)
        issues.push(block('DOCUMENT', 'Documentul poziției nu este disponibil.', path));
      else if (document.partyId !== item.partyId)
        issues.push(block('DOCUMENT_PARTY', 'Documentul poziției are alt partener.', path));
      if (document?.booking)
        issues.push({
          ...block(
            'DOCUMENT_BOOKED',
            `Documentul${document.number ? ` nr. ${document.number}` : ''} din ${document.docDate} este deja contabilizat prin ${bookedBy(document.booking)}.`,
            path,
          ),
          details: { documentId: document.id, entryId: document.booking.entryId },
        });
    }
    const created = new Map<string, OpenItemSpec>();
    const lines: LineSpec[] = input.lines.map((line, index) => {
      const path = `lines.${index}`;
      if (
        line.currency &&
        (!isSupportedCurrency(line.currency.code) || line.currency.code === LEDGER_CURRENCY)
      )
        issues.push(block('CURRENCY', 'Moneda liniei nu este acceptată.', `${path}.currency`));
      if (line.newItem) {
        const item = declared.get(line.newItem);
        const kind = controlKindOf(line.account);
        if (!item)
          issues.push(block('NEW_ITEM', 'Poziția nouă nu este declarată.', `${path}.newItem`));
        else if (!kind || kind === 'tax' || kind === 'retail')
          issues.push(
            block('NOT_CONTROL_ACCOUNT', `Contul ${line.account} nu are poziții deschise.`, path),
          );
        else if (!loaded.parties.has(item.partyId))
          issues.push(block('PARTY', 'Partenerul nu este disponibil.', `${path}.newItem`));
        else if (!created.has(item.ref))
          created.set(item.ref, {
            ref: item.ref,
            kind,
            controlAccount: line.account,
            partyId: item.partyId,
            currency: line.currency?.code ?? LEDGER_CURRENCY,
            normalSide: debitKinds.has(kind) ? 'D' : 'C',
            mayReverse: item.mayReverse ?? false,
            ...(item.dueDate ? { dueDate: item.dueDate } : {}),
            ...(item.documentId && input.purpose === 'opening'
              ? { documentId: item.documentId }
              : {}),
          });
      }
      const partyId =
        line.partyId ?? (line.newItem ? declared.get(line.newItem)?.partyId : undefined);
      const analytics = {
        ...(line.costCenter ? { costCenter: line.costCenter } : {}),
        ...(line.project ? { project: line.project } : {}),
      };
      return {
        account: line.account,
        side: line.side,
        bani: parseMoney(line.amount, LEDGER_CURRENCY),
        ...(line.currency && isSupportedCurrency(line.currency.code)
          ? {
              currency: {
                code: line.currency.code,
                minor: parseMoney(line.currency.amount, line.currency.code),
                rate: line.currency.rate,
                rateId: line.currency.rateId,
              },
            }
          : {}),
        ...(partyId ? { partyId } : {}),
        ...(line.openItem
          ? { openItem: line.openItem }
          : line.newItem
            ? { openItem: line.newItem }
            : {}),
        ...(Object.keys(analytics).length ? { analytics } : {}),
        ...(line.memo ? { memo: line.memo } : {}),
      };
    });
    const documents = new Set<string>();
    for (const [index, item] of input.newItems.entries()) {
      const kind = created.get(item.ref)?.kind;
      if (!item.documentId || !kind) continue;
      const group = loaded.documents.get(item.documentId)?.groupId ?? item.documentId;
      const key = `${kind}:${group}`;
      if (documents.has(key))
        issues.push(
          block(
            'DUPLICATE_DOCUMENT',
            'Același document nu poate deschide două poziții de același fel.',
            `newItems.${index}.documentId`,
          ),
        );
      documents.add(key);
    }
    const effect: Effect = {
      schema: 'effect@1',
      date: input.date,
      journalClass: 'general',
      journalCode: input.purpose === 'opening' ? 'DESCHIDERE' : 'DIVERSE',
      description: input.description,
      lines,
      openItems: [...created.values()],
      taxEntries: [],
      schedules: [],
      explanation: {
        summary: input.description,
        details: {
          purpose: input.purpose,
          reference: input.reference,
          evidenceId: input.evidenceId,
        },
      },
    };
    return { effect, issues };
  },
};

export const reversalInput = z
  .object({
    entryId: z.uuid(),
    date,
    reason: z.string().trim().min(10).max(1000),
    evidenceId: z.uuid(),
    /** Red storno repeats the lines with negative amounts; black storno swaps their sides.
     * When omitted, the company's recorded accounting policy (`policy.storno`) decides. */
    method: z.enum(['red', 'black']).optional(),
  })
  .strict();
export type ReversalInput = z.infer<typeof reversalInput>;

const opposite = (side: Side): Side => (side === 'D' ? 'C' : 'D');

/**
 * The tax-entry attributes that hold an amount or a count of their entry. They carry the entry's
 * sign, as its base and tax do: a credit note writes them negative, and a storno negates them, so
 * a reader sums them as written. `prorataTax`, `prorataDeducted`: a purchase's VAT under the
 * pro-rata and what it deducted (`invoices.recognize`, `invoices.credit`); `price`, `cost`,
 * `margin`: an item sold under the margin scheme (`margin.sale`); `sales`, `costs`, `margin`,
 * `trips`: a travel agency's period (`margin.travel`); `baseMinor`, `taxMinor`: a sale under the
 * Union scheme in its currency (`invoices.euConsumer`); `receipts`: a Z report's receipts.
 */
export const signedAttributes: ReadonlySet<string> = new Set([
  'prorataTax',
  'prorataDeducted',
  'price',
  'cost',
  'margin',
  'sales',
  'costs',
  'trips',
  'baseMinor',
  'taxMinor',
  'receipts',
]);

/** A signed attribute's value negated: a decimal number changes its sign; zero stays. */
const negatedAttribute = (value: string) =>
  !/^-?\d+(\.\d+)?$/.test(value) || /^-?0+(\.0+)?$/.test(value)
    ? value
    : value.startsWith('-')
      ? value.slice(1)
      : `-${value}`;

/** Whether a tax entry is a storno's mirror of another (`ledger.reverse` keys it so). */
export const isReversalTaxEntry = (entry: { key: string }) => entry.key.startsWith('reversal:');

/**
 * The tax entries of a ledger that stand within it: a storno's mirror entries left out, and the
 * entries they mirror (`originTaxEntry` is `<entry>:<key>`). Read for an entry that states a fact
 * rather than an amount (the definitive pro-rata of an ADJ-300), which its storno withdraws.
 */
export function standingTaxEntries<
  T extends { entryId: string; key: string; originTaxEntry: string | null },
>(entries: readonly T[]): T[] {
  const reversed = new Set(
    entries.flatMap((entry) =>
      isReversalTaxEntry(entry) && entry.originTaxEntry ? [entry.originTaxEntry] : [],
    ),
  );
  return entries.filter(
    (entry) => !isReversalTaxEntry(entry) && !reversed.has(`${entry.entryId}:${entry.key}`),
  );
}

/** Whether an entry's tax entries only record a definitive pro-rata (`vat.proRata` with nothing to
 * adjust): a memorandum its storno withdraws as one. */
const recordsProrata = (entries: readonly { code: string }[]) =>
  entries.length > 0 && entries.every((entry) => entry.code === adjustmentCodes.prorata);

/** A tax entry's attributes as its storno records them: the signed ones negated. */
export const reversedAttributes = (attributes: Readonly<Record<string, string>>) =>
  Object.fromEntries(
    Object.entries(attributes).map(([name, value]) => [
      name,
      signedAttributes.has(name) ? negatedAttribute(value) : value,
    ]),
  );

/** A tax entry's attributes for its storno in `period`: the day its invoice was held stays only
 * where the storno is declared with the entry it cancels, on the return's same row. */
function heldIn(tax: TaxEntrySpec, period: string): Readonly<Record<string, string>> {
  const { heldOn, ...rest } = tax.attributes;
  return heldOn !== undefined && correctionPeriod(period, tax.taxPeriod) === tax.taxPeriod
    ? tax.attributes
    : rest;
}

/**
 * Reverses a posted entry in full by storno. The original stays untouched; each line and tax
 * entry is mirrored, linked to its origin and reported in the period of the reversal. A
 * reversal that would push an already-settled open item past zero is refused.
 */
export const reversal: Treatment<ReversalInput> = {
  id: 'ledger.reverse',
  version: 1,
  description:
    'Stornarea integrală a unei înregistrări contabilizate, cu motivul și documentul justificativ.',
  input: reversalInput,
  agent: true,
  summary: 'Full reversal (storno) of a posted entry, with the reason and the supporting document.',
  subject: (input) => `reverse:${input.entryId}`,
  plan: (input) => ({
    evidence: [input.evidenceId],
    entries: [input.entryId],
    openItems: [{ touchedBy: input.entryId }],
    profile: true,
    // The stock positions its moves touched: a reversal returns their goods, or takes them out
    // again, so it reads what each layer holds now and held on each day since (`dated`).
    stock: { touchedBy: input.entryId, dated: true },
  }),
  evaluate(input, loaded, rules) {
    const issues: Issue[] = [];
    const entry = loaded.entries.get(input.entryId);
    if (!loaded.evidence.has(input.evidenceId))
      issues.push(block('EVIDENCE', 'Documentul justificativ nu este disponibil.', 'evidenceId'));
    if (!entry)
      return {
        effect: null,
        issues: [...issues, block('ENTRY', 'Înregistrarea nu este disponibilă.', 'entryId')],
      };
    if (input.date < entry.date)
      issues.push(
        block('REVERSAL_DATE', 'Stornarea nu poate precede înregistrarea inițială.', 'date'),
      );
    // A storno frees its entry's subject for a new booking; undoing it is that new booking, never
    // a storno of the storno (the database refuses one too, `inv:reversal_of_reversal`).
    if (entry.reverses !== undefined)
      issues.push(
        block(
          'REVERSAL_OF_REVERSAL',
          'O stornare nu se stornează: înregistrarea stornată se propune din nou, ca o propunere nouă.',
          'entryId',
        ),
      );
    const method = input.method ?? profileAt(loaded, 'policy.storno', input.date);
    if (method !== 'red' && method !== 'black')
      return {
        effect: null,
        issues: [
          ...issues,
          block(
            'POLICY_MISSING',
            'Alegeți metoda de stornare sau înregistrați politica contabilă a companiei.',
            'method',
          ),
        ],
      };
    const red = method === 'red';
    const lines: LineSpec[] = entry.lines.map((line) => ({
      ...line,
      side: red ? line.side : opposite(line.side),
      bani: red ? -line.bani : line.bani,
      ...(line.currency
        ? {
            currency: { ...line.currency, minor: red ? -line.currency.minor : line.currency.minor },
          }
        : {}),
    }));
    // The reversal is reported in its own VAT period, or in the entry's when that one is later;
    // the period it corrects stays recorded. VAT of the special return (D301) goes back out of the
    // return of its acquisition, which a rectifying one replaces: no later return takes it.
    const ownPeriod = vatPeriodOf(loaded, input.date);
    const taxEntries: TaxEntrySpec[] = entry.taxEntries.map((tax) => ({
      ...tax,
      key: `reversal:${tax.key}`,
      baseBani: -tax.baseBani,
      taxBani: -tax.taxBani,
      deductibleBani: -tax.deductibleBani,
      ledgerBani: -tax.ledgerBani,
      ...(inSpecialReturn(tax)
        ? {}
        : {
            taxPoint: input.date,
            exigibility: tax.exigibility === null ? null : input.date,
            taxPeriod: tax.taxPeriod === null ? null : correctionPeriod(ownPeriod, tax.taxPeriod),
          }),
      // Amounts and counts among its attributes carry its sign (`signedAttributes`).
      attributes: {
        ...reversedAttributes(heldIn(tax, ownPeriod)),
        ...(tax.taxPeriod ? { correctsTaxPeriod: tax.taxPeriod } : {}),
      },
      originTaxEntry: `${entry.id}:${tax.key}`,
      ...(tax.currency
        ? {
            currency: {
              ...tax.currency,
              baseMinor: -tax.currency.baseMinor,
              taxMinor: -tax.currency.taxMinor,
            },
          }
        : {}),
    }));
    // Its stock moves are mirrored too, on the same layers and lines, in red or black alike: a
    // receipt reversed takes its goods out of the lot again, an exit returns them to the lots it
    // consumed. A move between warehouses (a memo entry, without lines) is reversed as one. Goods
    // taken out are valued on the storno's date, as a return to the supplier (core ro/stock).
    let moves: StockMoveSpec[] = [];
    if (entry.stockMoves?.length) {
      const stock = reverseStock(loaded, rules, entry.stockMoves, input.date, lines);
      issues.push(...stock.issues);
      moves = stock.moves;
    }
    const effect: Effect = {
      schema: moves.length ? 'effect@2' : 'effect@1',
      date: input.date,
      journalClass:
        entry.journalClass === 'memo' &&
        (moves.length ||
          entry.journalCode === 'DESCHIDERE' ||
          // A profit tax computation, or a tax decision, that booked nothing.
          entry.journalCode === 'IMPOZITE' ||
          recordsProrata(entry.taxEntries))
          ? 'memo'
          : 'general',
      journalCode: entry.journalCode,
      description: `Stornare nota ${entry.number}: ${input.reason}`,
      lines,
      openItems: [],
      taxEntries,
      schedules: [],
      ...(moves.length ? { stockLayers: [], stockMoves: moves } : {}),
      explanation: {
        summary: `Stornarea integrală a notei ${entry.number} din ${roDate(entry.date)}.`,
        details: {
          entryId: entry.id,
          method,
          reason: input.reason,
          evidenceId: input.evidenceId,
        },
      },
    };
    return { effect, issues };
  },
};
