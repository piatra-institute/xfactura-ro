import { z } from 'zod';
import {
  accountCodePattern,
  isStockAccount,
  partyStatusKey,
  profileAt,
  vatPeriodOf,
  type DocumentRecord,
  type Effect,
  type Evaluation,
  type FxRate,
  type Issue,
  type JsonValue,
  type LineSpec,
  type Loaded,
  type OpenItemSpec,
  type OpenItemState,
  type PartyStatus,
  type PostedEntry,
  type ReadPlan,
  type TaxEntrySpec,
  type Treatment,
} from '../../kernel';
import {
  allocate,
  convertMinor,
  divRound,
  formatMoney,
  isSupportedCurrency,
  LEDGER_CURRENCY,
  parseMoney,
  parseScaled,
} from '../../money';
import { selectRate, type AdjustmentRate } from '../fx';
import { carryingRelease, INDEXED_LEASE_METHOD } from '../financing';
import { statedDue } from './due';
import { creditPartner } from './settlement';
import { correctionPeriod, periodName, vatPeriodEnd } from '../vat-periods';
import {
  cashVatClauses,
  creditSplit,
  deferredInvoice,
  isZeroAmounts,
  type CashVatAmounts,
  type CashVatParty,
} from '../cash-vat';
import { normalizePlate, questionIssue, type SupplyDateAnswer } from '../../questions/kinds';
import {
  exemptCodes,
  exemptionBases,
  exemptionBasisIds,
  isExemptCategory,
  prorataShare,
  provisionalProrata,
  reasonAgrees,
  type ExemptionBasisId,
} from '../exempt';
import { euVatPrefixes } from '../geo';
import { RuleGapError, type RuleContext } from '../../rules';
import { dayName, isLocalDate, type LocalDate } from '../../time';
import {
  invoiceDocumentSchema,
  referencedInvoices,
  type InvoiceDocument,
} from '../../ubl/invoice-document';
import {
  advanceDeductions,
  DISCOUNT_CLAUSES,
  earlyPaymentDiscounts,
  readsAsEarlyPayment,
  readsAsRebate,
  checkedCategories,
  listed,
  tieAdvanceDeductions,
  tieCreditLines,
  type AdvancePart,
  type AdvanceTie,
  type LineTie,
  type OpenAdvance,
} from './invoice-references';
import {
  invoiceStockInput,
  invoiceStockQuery,
  issueInvoiceStock,
  receiveInvoiceStock,
  returnFromPriorYear,
  returnInvoiceStock,
  type StockInvoiceLine,
  type StockResult,
} from '../stock/invoices';
import { ownVatPeriod } from '../vat-regularization';
import {
  isRetailGoodsAccount,
  receiveRetail,
  retailReceiptInput,
  retailReceiptQuery,
} from '../retail/retail';
import {
  answerCovers,
  suggestsVehicle,
  VEHICLE_CLAUSES,
  vehicleAnswer,
  vehicleDeduction,
  vehicleSubject,
} from '../vehicles';

/** Document kinds produced by importing an e-Factura invoice or credit note. */
export const invoiceKinds = {
  sale: 'invoice.issued',
  purchase: 'invoice.received',
  saleCredit: 'creditNote.issued',
  purchaseCredit: 'creditNote.received',
} as const;

/** Purchases recognized on an expense or on a fixed asset (intangible 20x, tangible 21x). */
const fixedAsset = /^2[01]/;
const purchaseAccount = /^(6|2[01])/;
const block = (code: string, message: string, path?: string): Issue => ({
  code,
  severity: 'block',
  message,
  ...(path === undefined ? {} : { path }),
});
const warn = (code: string, message: string): Issue => ({ code, severity: 'ack', message });
const ron = (value: string) => parseMoney(value, LEDGER_CURRENCY);
const date = (value: string) => value as LocalDate;

/** How a document's tax point was found: the supply's date (BT-72), the invoice issued before
 * the supply, the tax point it states (BT-7), or the issue date standing for a supply date the
 * document does not give. */
export type TaxPointBasis = 'supply' | 'invoice' | 'tax_point' | 'issue_date';

/**
 * When VAT on an invoice becomes chargeable, which is also the date its rate is read on (Codul
 * fiscal art. 282 alin. (1)–(2), art. 291 alin. (4)–(5)): the supply's date, the fapt generator
 * of art. 281, unless the invoice came first, or an advance the stated tax point (BT-7) records.
 * The document gives the supply's date in BT-72; without it, the stated tax point or, last, the
 * issue date stands for it. The invoicing period (BG-14) is not used: for a continuous supply the
 * fapt generator is the payment date in the contract or the invoice (art. 281 alin. (8)), for
 * another service its completion (alin. (12)), and the document does not say which it is.
 */
export function chargeabilityOf(
  body: Pick<InvoiceDocument, 'issueDate' | 'taxPointDate' | 'deliveryDate'>,
): { date: LocalDate; basis: TaxPointBasis; supplied: LocalDate | null } {
  const issued = date(body.issueDate);
  const stated = body.taxPointDate ? date(body.taxPointDate) : null;
  const supplied = body.deliveryDate ? date(body.deliveryDate) : null;
  if (!supplied)
    return { date: stated ?? issued, basis: stated ? 'tax_point' : 'issue_date', supplied };
  const earliest = [supplied, issued, ...(stated ? [stated] : [])].sort()[0]!;
  return {
    date: earliest,
    basis: earliest === supplied ? 'supply' : earliest === issued ? 'invoice' : 'tax_point',
    supplied,
  };
}

/** A document's tax point (`chargeabilityOf`). It is also the date a purchase's supplier status
 * is checked on. */
export const taxPointOf = (
  body: Pick<InvoiceDocument, 'issueDate' | 'taxPointDate' | 'deliveryDate'>,
) => chargeabilityOf(body).date;

const RATE_CLAUSES = [
  'ANAF/Cod-fiscal-consolidat:art.281(1)',
  'ANAF/Cod-fiscal-consolidat:art.282(1)',
  'ANAF/Cod-fiscal-consolidat:art.282(2)',
  'ANAF/Cod-fiscal-consolidat:art.291(4)-(6)',
];

/**
 * What the reviewer is told about the date an invoice's standard rate was read on: a stated tax
 * point later than the supply (art. 282 alin. (1)); the regularization of art. 291 alin. (6) when
 * the invoice or an advance came before a supply at another rate; and, without a supply date, a
 * change of the standard rate since the first day of the month before the issue date (or the
 * invoiced period's start), within which the supply may have taken place (art. 319 alin. (16)
 * has the invoice issued by the 15th of the next month).
 */
function chargeabilityIssues(
  body: InvoiceDocument,
  chargeable: ReturnType<typeof chargeabilityOf>,
  rules: RuleContext,
): Issue[] {
  if (!body.taxes.some((tax) => tax.category === 'S')) return [];
  const rateOn = (day: LocalDate) => {
    try {
      return rules.param<string>('ro.vat.rate', 'vat_chargeability_date', day, { category: 'S' });
    } catch (error) {
      if (error instanceof RuleGapError) return null;
      throw error;
    }
  };
  const issues: Issue[] = [];
  const { date: at, supplied } = chargeable;
  const now = rateOn(at);
  if (supplied && body.taxPointDate && body.taxPointDate > at)
    issues.push({
      ...warn(
        'TAX_POINT_DATES',
        `Factura înscrie data exigibilității ${body.taxPointDate} (BT-7), după ${supplied === at ? `data livrării sau a prestării, ${supplied} (BT-72)` : `emiterea ei, ${at}`}. TVA devine exigibilă la data faptului generator sau la emiterea facturii, dacă aceasta a fost emisă înainte (art. 282 alin. (1) și (2) din Codul fiscal): se înregistrează la ${at}, cu cota de atunci. Confirmați.`,
      ),
      details: { taxPoint: at, stated: body.taxPointDate, clauses: RATE_CLAUSES },
    });
  if (supplied && supplied > at) {
    const then = rateOn(supplied);
    if (now && then && then !== now)
      issues.push({
        ...warn(
          'RATE_REGULARIZATION',
          `TVA a devenit exigibilă la ${at}, înainte de livrare sau prestare (${supplied}), cu cota de ${now}%; la data livrării cota standard este ${then}%. Art. 291 alin. (6) din Codul fiscal cere regularizarea la cota de la data livrării: emiteți sau înregistrați factura de regularizare.`,
        ),
        details: { taxPoint: at, supplied, rates: [now, then], clauses: RATE_CLAUSES },
      });
  }
  if (chargeable.basis === 'issue_date') {
    const month = Number(at.slice(5, 7));
    const previous = date(
      month === 1
        ? `${Number(at.slice(0, 4)) - 1}-12-01`
        : `${at.slice(0, 5)}${String(month - 1).padStart(2, '0')}-01`,
    );
    const start = body.invoicePeriod?.start;
    const from = start && start < previous ? date(start) : previous;
    const before = rateOn(from);
    if (now && before && before !== now) {
      const period = body.invoicePeriod;
      issues.push({
        ...warn(
          'SUPPLY_DATE_ASSUMED',
          `Factura nu înscrie data livrării sau a prestării (BT-72), nici data exigibilității (BT-7): cota TVA este citită la data emiterii, ${at}, luată drept dată a livrării. Cota standard era ${before}% la ${from} și este ${now}% la ${at}. Dacă livrarea sau prestarea a avut loc înainte de schimbarea cotei, se aplică cota de la data ei, iar TVA este exigibilă la acea dată (art. 281, art. 282 alin. (1) și art. 291 alin. (4) din Codul fiscal), pe care factura trebuie să o înscrie.${period ? ` Factura privește perioada ${period.start ?? '…'}–${period.end ?? '…'} (BG-14): un serviciu încheiat la sfârșitul ei are faptul generator la acea dată (art. 281 alin. (12)); unul prestat continuu, la data de plată din contract sau, în lipsa ei, la emiterea facturii (art. 281 alin. (8)).` : ''} Confirmați data livrării.`,
        ),
        details: {
          taxPoint: at,
          from,
          rates: [before, now],
          clauses: [...RATE_CLAUSES, 'ANAF/Cod-fiscal-consolidat:art.281(8)'],
        },
      });
    }
  }
  return issues;
}

/**
 * A sale's invoice without the supply's date, for a customer whose work or goods of an earlier
 * month wait on 418: the accrual shows a supply already made, whose VAT belongs to its own month
 * (art. 282 alin. (1)), so the date is asked, not taken from the issue date. An invoice for a
 * period that begins after the accrual is for something else.
 */
function supplyIssues(
  invoice: Invoice,
  chargeable: ReturnType<typeof chargeabilityOf>,
  loaded: Loaded,
): Issue[] {
  if (invoice.direction !== 'sale' || chargeable.basis !== 'issue_date') return [];
  const month = chargeable.date.slice(0, 7);
  const start = invoice.body.invoicePeriod?.start;
  const accrued = [...loaded.openItems.values()]
    .filter(
      (item) =>
        item.kind === 'accrual.receivable' &&
        item.partyId === invoice.record.partyId &&
        item.balanceBani !== 0n &&
        item.origin !== undefined &&
        item.origin.date.slice(0, 7) < month &&
        !(start && start > item.origin.date),
    )
    .sort((a, b) => a.origin!.date.localeCompare(b.origin!.date) || a.id.localeCompare(b.id));
  if (!accrued.length) return [];
  const held = listed(
    accrued.map(
      (item) => `${formatMoney(item.balanceBani, LEDGER_CURRENCY)} lei din ${item.origin!.date}`,
    ),
  );
  const asked = questionIssue(
    'SUPPLY_DATE',
    `Factura nu înscrie data livrării sau a prestării (BT-72), iar clientul are deja venituri înregistrate prin contul 418, înainte de facturare: ${held}. TVA este exigibilă la data faptului generator, nu la data facturii (art. 282 alin. (1) din Codul fiscal). Indicați această dată, chiar dacă factura privește altă operațiune: data livrării sau a încheierii serviciului; pentru construcții-montaj, consultanță și alte servicii cu decontări succesive, data situației de lucrări sau a raportului ori, dacă așa prevede contractul, data acceptării (art. 281 alin. (7)); pentru chirii, utilități și alte livrări sau prestări continue, data de plată din contract sau, în lipsa ei, data facturii (art. 281 alin. (8)).`,
    {
      kind: 'supply.date',
      subject: { kind: 'document', id: invoice.record.id },
      params: { number: invoice.body.number, issueDate: invoice.body.issueDate },
    },
    'block',
    'serviceDate',
  );
  return [
    {
      ...asked,
      details: {
        ...(asked.details as Record<string, JsonValue>),
        openItems: accrued.map((item) => item.id),
        clauses: [...RATE_CLAUSES.slice(0, 2), 'ANAF/Cod-fiscal-consolidat:art.281(8)'],
      },
    },
  ];
}

/** A supply's date a person states, in another VAT period than the invoice's: the period its VAT
 * goes to is confirmed, since a slip in the date moves it in silence. */
function statedSupplyIssues(
  document: InvoiceDocument,
  body: InvoiceDocument,
  period: string,
  loaded: Loaded,
): Issue[] {
  const supplied = body.deliveryDate;
  if (!supplied || supplied === document.deliveryDate) return [];
  const own = vatPeriodOf(loaded, date(document.issueDate));
  if (vatPeriodOf(loaded, date(supplied)) === own) return [];
  return [
    {
      ...warn(
        'SUPPLY_PERIOD',
        `Data indicată pentru livrare sau prestare, ${supplied}, este în altă perioadă fiscală decât factura, emisă la ${document.issueDate} (perioada ${own}): TVA se colectează în perioada ${period}. Confirmați data.`,
      ),
      path: 'serviceDate',
      details: { supplied, period, issuePeriod: own, clauses: RATE_CLAUSES.slice(0, 2) },
    },
  ];
}

/** How the day the company came to hold a purchase's invoice is known: SPV's date of an e-Factura
 * (the day it could be downloaded, OUG nr. 120/2021 art. 4 alin. (7)), a person's, or the issue
 * date standing for it. */
export type HeldBasis = 'spv' | 'stated' | 'issue_date';

/**
 * The day a purchase's invoice was held, a condition of the deduction (Codul fiscal art. 299 alin.
 * (1) lit. a)). SPV's date is evidence a person does not override; without one, the day a person
 * states, which cannot be before the invoice was issued or after today.
 */
function heldOf(
  input: RecognitionInput,
  invoice: Invoice,
  today: LocalDate | undefined,
): { date: LocalDate; basis: HeldBasis; issues: Issue[] } {
  const issued = date(invoice.body.issueDate);
  const spv = invoice.record.receivedOn;
  const issues: Issue[] = [];
  if (input.heldOn !== undefined) {
    if (invoice.direction === 'sale')
      issues.push(
        block('HELD_DATE', 'Data primirii facturii se indică doar pentru o achiziție.', 'heldOn'),
      );
    else if (spv && input.heldOn !== spv)
      issues.push(
        block(
          'HELD_DATE',
          `Factura a fost disponibilă în SPV la ${spv}: aceasta este data primirii ei (art. 4 alin. (7) din OUG nr. 120/2021), nu ${input.heldOn}.`,
          'heldOn',
        ),
      );
    else if (input.heldOn < issued)
      issues.push(
        block(
          'HELD_DATE',
          `Factura este emisă la ${issued}: nu putea fi primită la ${input.heldOn}.`,
          'heldOn',
        ),
      );
    else if (today && input.heldOn > today)
      issues.push(
        block(
          'HELD_DATE',
          `Data primirii facturii, ${input.heldOn}, este în viitor: indicați o dată de cel mult ${today}.`,
          'heldOn',
        ),
      );
  }
  return spv
    ? { date: spv, basis: 'spv', issues }
    : input.heldOn !== undefined
      ? { date: date(input.heldOn), basis: 'stated', issues }
      : { date: issued, basis: 'issue_date', issues };
}

/** The clauses a deduction later than its tax point rests on. */
const LATE_DEDUCTION_CLAUSES = [
  'ANAF/Cod-fiscal-consolidat:art.299(1)(a)',
  'OPANAF174/2026:rd.33-34',
];

/** No deduction from a supplier entered in the register of inactive taxpayers. */
const INACTIVE_CLAUSE = 'ANAF/Cod-fiscal-consolidat:art.11(7)';
const inactiveExceptions = {
  forced_execution: 'bunuri cumpărate în procedura de executare silită',
  bankruptcy: 'achiziție de la un furnizor aflat în procedura falimentului (Legea nr. 85/2014)',
} as const;

export type Invoice = {
  record: DocumentRecord;
  body: InvoiceDocument;
  direction: 'sale' | 'purchase';
};

function invoiceOf(loaded: Loaded, id: string, credit: boolean): Invoice | Issue {
  const record = loaded.documents.get(id);
  if (!record) return block('DOCUMENT', 'Documentul nu este disponibil.', 'documentId');
  const kinds = credit
    ? [invoiceKinds.saleCredit, invoiceKinds.purchaseCredit]
    : [invoiceKinds.sale, invoiceKinds.purchase];
  if (!(kinds as readonly string[]).includes(record.kind))
    return block(
      'DOCUMENT_KIND',
      'Documentul nu este de tipul așteptat de acest tratament.',
      'documentId',
    );
  const direction =
    record.kind === invoiceKinds.sale || record.kind === invoiceKinds.saleCredit
      ? 'sale'
      : 'purchase';
  return { record, body: invoiceDocumentSchema.parse(record.body), direction };
}

/** A sale's document with the supply's date a person states, in the input or as the cited answer
 * to the question about it (`supply.date`), when the document gives none. */
function withSupply(
  input: RecognitionInput,
  kind: string,
  body: InvoiceDocument,
  loaded: Loaded,
): InvoiceDocument {
  if (kind !== invoiceKinds.sale || body.deliveryDate || body.taxPointDate) return body;
  const answer = [...loaded.answers.values()].find(
    (record) =>
      record.kind === 'supply.date' &&
      record.subject.kind === 'document' &&
      record.subject.id === input.documentId,
  );
  const supplied = input.serviceDate ?? (answer?.value as SupplyDateAnswer | undefined)?.suppliedOn;
  return supplied ? { ...body, deliveryDate: supplied } : body;
}

export const vatEntry = (
  invoice: Invoice,
  entry: Partial<TaxEntrySpec> &
    Pick<
      TaxEntrySpec,
      'baseBani' | 'taxBani' | 'deductibleBani' | 'ledgerBani' | 'taxPoint' | 'taxPeriod'
    >,
  code: string,
): TaxEntrySpec => ({
  key: 'vat',
  tax: 'VAT',
  code,
  direction: invoice.direction === 'sale' ? 'output' : 'input',
  exigibility: entry.taxPoint,
  documentId: invoice.record.id,
  ...(invoice.record.partyId ? { partyId: invoice.record.partyId } : {}),
  attributes: {
    documentType: invoice.body.documentType,
    number: invoice.body.number,
    counterpartyTaxId:
      invoice.direction === 'sale' ? invoice.body.customer.taxId : invoice.body.supplier.taxId,
    counterpartyCountry:
      invoice.direction === 'sale' ? invoice.body.customer.country : invoice.body.supplier.country,
  },
  ...entry,
});

/**
 * The amounts to book, in RON. A foreign-currency document is converted at the accounting rate
 * on its issue date; its VAT is the RON total the document states (BT-111), compared with the
 * BNR rate at the tax point.
 */
function amountsFor(invoice: Invoice, loaded: Loaded, rules: RuleContext, taxPoint: LocalDate) {
  const body = invoice.body;
  const issues: Issue[] = [];
  if (body.currency === LEDGER_CURRENCY) {
    const net = ron(body.totals.net);
    const tax = ron(body.totals.tax);
    return { issues, net, tax, gross: net + tax, base: net, fx: undefined };
  }
  if (!isSupportedCurrency(body.currency)) {
    issues.push(block('CURRENCY', `Moneda ${body.currency} nu este acceptată.`));
    return { issues };
  }
  if (body.vatCurrency !== LEDGER_CURRENCY || body.vatAccountingTotal === undefined)
    issues.push(
      block('VAT_CURRENCY', 'Factura în valută trebuie să indice TVA în lei (BT-6, BT-111).'),
    );
  const accounting = selectRate(loaded, rules, body.currency, date(body.issueDate), 'accounting');
  const vatRate = selectRate(loaded, rules, body.currency, taxPoint, 'vat');
  if ('code' in accounting) issues.push(accounting);
  else if ('code' in vatRate) issues.push(vatRate);
  if (issues.length || 'code' in accounting || 'code' in vatRate) return { issues };
  const minor = (value: string) => parseMoney(value, body.currency);
  const fx = {
    code: body.currency,
    net: minor(body.totals.net),
    tax: minor(body.totals.tax),
    gross: minor(body.totals.gross),
    accounting,
    vat: vatRate,
  };
  const quote = (rate: FxRate) => ({ rate: rate.rate, multiplier: rate.multiplier });
  const net = convertMinor(fx.net, fx.code, quote(accounting));
  const tax = ron(body.vatAccountingTotal!);
  const expected = convertMinor(fx.tax, fx.code, quote(vatRate));
  if (tax !== expected)
    issues.push(
      warn(
        'VAT_FX',
        `TVA în lei din document (${formatMoney(tax, LEDGER_CURRENCY)}) diferă de TVA la cursul BNR (${formatMoney(expected, LEDGER_CURRENCY)}).`,
      ),
    );
  return {
    issues,
    net,
    tax,
    gross: net + tax,
    base: convertMinor(fx.net, fx.code, quote(vatRate)),
    fx,
  };
}

/** An allocated amount: negative only for an advance deducted by the final invoice. */
const amountPattern = /^-?(0|[1-9]\d{0,15})(\.\d{1,2})?$/;

/** A road vehicle's registration as written (`B-123-XFA`); it is read without spaces or dashes,
 * as the `vehicle.use` question names it. */
export const registration = z
  .string()
  .trim()
  .min(2)
  .max(20)
  .refine((value) => /^[\p{L}\p{N}]{2,15}$/u.test(normalizePlate(value)), {
    message: 'Numărul de înmatriculare are doar litere și cifre, despărțite de spații sau cratime.',
  });

export const recognitionInput = z
  .object({
    documentId: z.uuid(),
    /** Every line on one account: revenue (70x) for a sale; expense (6xx) or fixed asset (20x,
     * 21x) for a purchase. */
    account: z.string().regex(accountCodePattern).optional(),
    /** Input VAT deduction for a purchase booked on one account; ignored for a sale. `limited`
     * deducts the register's share for vehicles not used only for the business (art. 298);
     * `prorata`, of a company with mixed operations, the provisional pro-rata of a purchase for
     * both kinds of operations (art. 300 alin. (5), (11)); `full` and `none` are then the
     * purchases destined only to operations with, or without, the right of deduction (alin. (3),
     * (4)). When not given it follows what the books know (`deductionOf`): none for a company not
     * registered for VAT, what the answer about the vehicle named allows, else full. */
    deduction: z.enum(['full', 'none', 'limited', 'prorata']).optional(),
    /** The road vehicle a purchase booked on one account concerns (its registration): what it
     * deducts follows the person's answer about the vehicle's use (`vehicle.use`, art. 298). */
    vehicle: registration.optional(),
    /**
     * Instead of `account`: each VAT category's taxable amount (BT-116) split over accounts, in
     * the document's currency. A category is `S-<rate>`, `O`, or an exempt one (`E`, `K`, `G`),
     * and its parts add up to its
     * amount; allowances and charges are inside it. An advance invoice puts its part on 419
     * (4091, 4092 for a purchase); the final invoice's negative line deducting it goes there too,
     * naming the advance it settles.
     */
    allocations: z
      .array(
        z
          .object({
            account: z.string().regex(accountCodePattern),
            vat: z.string().regex(/^(S-\d{1,2}(\.\d{1,2})?|O|E|K|G)$/),
            amount: z.string().regex(amountPattern),
            /** Input VAT deduction of this part, for a purchase; by default as `deduction` is. */
            deduction: z.enum(['full', 'none', 'limited', 'prorata']).optional(),
            /** The road vehicle this part of a purchase concerns (its registration). */
            vehicle: registration.optional(),
            /** The advance (its open item) a negative part on 419, 4091 or 4092 settles. */
            advance: z.uuid().optional(),
            /** On a part of a sale on 7583: the fixed asset sold (its card). */
            asset: z.uuid().optional(),
            /** The finance lease (its open item on 167) whose principal a part on 167 repays. */
            lease: z.uuid().optional(),
            /** That principal in the lease's currency, when the invoice is in another (a lease
             * in euro invoiced in lei). */
            principal: z
              .string()
              .regex(/^(0|[1-9]\d{0,15})(\.\d{1,2})?$/)
              .optional(),
            /** The expense account the VAT a lease part does not deduct is booked to. */
            vatExpense: z
              .string()
              .regex(/^6\d{2,5}$/)
              .optional(),
          })
          .strict(),
      )
      .min(1)
      .max(50)
      .optional(),
    /** The day the company came to hold a purchase's invoice, as a person knows it, when it did not
     * come through SPV (whose date the document carries); the issue date without it. The VAT is
     * deducted in the period of the later of this day and the tax point (Codul fiscal art. 299
     * alin. (1) lit. a), art. 301 alin. (2)). */
    heldOn: z
      .string()
      .refine((value): boolean => isLocalDate(value))
      .optional(),
    /** When the service was provided, if it differs from the tax point. On a sale whose invoice
     * gives neither the supply's date (BT-72) nor a tax point (BT-7) it is the supply's date, and
     * so the tax point's (Codul fiscal art. 281, art. 282 alin. (1)). */
    serviceDate: z
      .string()
      .refine((value): boolean => isLocalDate(value))
      .optional(),
    /** A purchase from a supplier inactive on its tax point deducts no VAT (Codul fiscal art. 11
     * alin. (7)) unless it is one of the article's exceptions: goods bought in a forced
     * execution, or a purchase from a supplier in bankruptcy (Legea nr. 85/2014). */
    inactiveException: z.enum(['forced_execution', 'bankruptcy']).optional(),
    /** A sale to a customer affiliated with the company (Codul fiscal art. 7 pct. 26) when the
     * invoice is issued: VAT on collection does not apply to it (art. 282 alin. (6) lit. d)). */
    affiliated: z.boolean().optional(),
    /** The legal basis of a sale's exempt category (E, K, G): it decides the right of deduction
     * and the D300 row (art. 292 rd. 15; art. 294–296 and 297 alin. (4) lit. d) rd. 14; an
     * intra-community supply rd. 1). The invoice's exemption reason (BT-120, BT-121) must agree. */
    exemption: z.enum(exemptionBasisIds).optional(),
    /** A rent or a supply of immovable property taxed by option (art. 292 alin. (3); norme pct. 57
     * alin. (3), pct. 58 alin. (3)): the notification filed with the tax authority, for a sale
     * invoiced with VAT. */
    optionEvidenceId: z.uuid().optional(),
    /** Goods the invoice moves in the stock register (G1): for a purchase, received into a
     * warehouse, its parts then on stock accounts (371, 30x, 381), each line an item, with the
     * reception's differences; for a sale, out of a warehouse at the policy's value (607). */
    stock: invoiceStockInput.optional(),
    /** Goods a purchase brings into a warehouse kept at retail price (G2, ro/retail): its parts
     * on the warehouse's goods accounts (`371.<code>-<rate>`) at cost, then the markup and the VAT
     * the sale price includes (the NIR at sale price). */
    retail: retailReceiptInput.optional(),
  })
  .strict()
  .refine((input) => (input.account === undefined) !== (input.allocations === undefined), {
    message: 'Indicați fie contul, fie repartizarea pe conturi (allocations).',
  })
  .refine((input) => !(input.stock && input.retail), {
    message:
      'Mărfurile intră fie în gestiunea pe articole (stock), fie în cea la preț cu amănuntul (retail).',
  })
  .refine((input) => input.vehicle === undefined || input.allocations === undefined, {
    message:
      'Cu repartizarea pe conturi, vehiculul se indică pe fiecare parte (allocations.vehicle).',
    path: ['vehicle'],
  });
export type RecognitionInput = z.infer<typeof recognitionInput>;

const categoryKey = (category: string, rate: string | null) =>
  category === 'S' ? `S-${rate}` : category;

/**
 * The VAT categories of a document as its breakdown (BG-23) gives them, each at a rate the rule
 * register has in force on the tax-point date, with the company's registration on that date.
 */
function vatCategories(invoice: Invoice, loaded: Loaded, rules: RuleContext, taxPoint: LocalDate) {
  const issues: Issue[] = [];
  const body = invoice.body;
  const status = profileAt(loaded, 'vat.status', taxPoint);
  if (!status)
    // An owner fact nobody recorded: a question for a reviewer, whose answer records the fact.
    issues.push(
      questionIssue(
        'DETERMINATION_MISSING',
        'Înregistrați regimul TVA al companiei pentru această dată.',
        {
          kind: 'profile.fact',
          subject: { kind: 'profile', id: 'vat.status' },
          params: { axis: 'vat.status', from: taxPoint },
        },
      ),
    );
  const categories = body.taxes.map((tax) => ({
    key: categoryKey(tax.category, tax.rate),
    category: tax.category,
    rate: tax.rate,
    base: tax.base,
    tax: tax.tax,
    /** The exemption reason the supplier gave (BT-121, else BT-120). */
    reason: tax.exemptionReason,
  }));
  const keys = new Set(categories.map((item) => item.key));
  if (
    keys.size !== categories.length ||
    body.lines.some((line) => !keys.has(categoryKey(line.vatCategory, line.vatRate)))
  )
    issues.push(
      block('TAX_BREAKDOWN', 'Liniile documentului nu corespund defalcării TVA pe categorii.'),
    );
  let standard: string | undefined;
  let reduced: string | null | undefined;
  for (const tax of categories) {
    if (tax.category === 'S') {
      standard ??= rules.param<string>('ro.vat.rate', 'vat_chargeability_date', taxPoint, {
        category: 'S',
      });
      if (tax.rate !== standard) {
        if (reduced === undefined) {
          reduced = reducedInvoiceVatRate(rules, taxPoint);
        }
        // The reduced rate applies only to the supplies of art. 291 alin. (2): the reviewer
        // confirms.
        issues.push(
          tax.rate === reduced
            ? warn(
                'REDUCED_RATE',
                `Cota redusă de ${reduced}% se aplică doar livrărilor și prestărilor de la art. 291 alin. (2) din Codul fiscal: confirmați că operațiunea se încadrează.`,
              )
            : block(
                'VAT_RATE',
                `Cota din document (${tax.rate}%) diferă de cotele în vigoare (${standard}%${reduced ? `, ${reduced}%` : ''}).`,
              ),
        );
      }
    } else if (isExemptCategory(tax.category)) {
      // Exempt (E), intra-community (K) and export (G) categories carry no VAT (BR-E-08,
      // BR-IC-08, BR-G-08). A purchase in K is an intra-community acquisition of goods, which
      // the buyer self-assesses (art. 307 alin. (1); D300 rd. 5 and 20): not covered yet.
      if (ron(tax.tax) !== 0n)
        issues.push(
          block('TAX_CATEGORY', `Categoria TVA ${tax.category} nu are TVA: factura înscrie TVA.`),
        );
      if (invoice.direction === 'purchase' && tax.category === 'K')
        issues.push(
          block(
            'INTRA_EU_GOODS',
            'Factura cu categoria K este o achiziție intracomunitară de bunuri: TVA se autolichidează de cumpărător (art. 307 alin. (1) din Codul fiscal; D300 rd. 5 și 20, D390 tip A), ceea ce nu este încă acoperit.',
          ),
        );
    } else if (tax.category !== 'O' || ron(tax.tax) !== 0n)
      issues.push(
        block('TAX_CATEGORY', `Categoria TVA ${tax.category} cere un tratament separat.`),
      );
    if (invoice.direction === 'sale') {
      if (status === 'normal_vat' && tax.category !== 'S' && !isExemptCategory(tax.category))
        issues.push(
          block(
            'TAX_CATEGORY',
            'Un plătitor de TVA facturează această operațiune cu TVA, sau ca scutită (E, K, G) cu temeiul scutirii.',
          ),
        );
      if (status === 'non_vat' && tax.category !== 'O')
        issues.push(block('TAX_CATEGORY', 'Un neplătitor de TVA nu colectează TVA.'));
    }
  }
  return { issues, status, categories };
}

export function reducedInvoiceVatRate(rules: RuleContext, taxPoint: LocalDate): string | null {
  try {
    return rules.param<string>('ro.vat.rate.reduced', 'vat_chargeability_date', taxPoint);
  } catch (error) {
    if (!(error instanceof RuleGapError)) throw error;
    return null;
  }
}

/** `total` split by `weights`, or zeros when the weights are all zero. */
const share = (total: bigint, weights: readonly bigint[]) =>
  weights.some((weight) => weight !== 0n) ? allocate(total, weights) : weights.map(() => 0n);
export { share as shareInvoiceVat };

type Deduction = 'full' | 'none' | 'limited' | 'prorata';

export const limitedVatShare = (rules: RuleContext, taxPoint: LocalDate) =>
  parseScaled(
    rules.param<string>('ro.vat.deduction.limited', 'vat_chargeability_date', taxPoint),
    4,
  );

export function deductInvoiceVat(
  vat: bigint,
  deduction: Deduction,
  limited: bigint,
  percent?: number,
) {
  switch (deduction) {
    case 'full':
      return vat;
    case 'limited':
      return divRound(vat * limited, 1_000_000n, 'halfAwayFromZero');
    case 'prorata':
      return prorataShare(vat, percent!);
    case 'none':
      return 0n;
  }
}

/**
 * Recognizes a domestic invoice: revenue and output VAT for a sale, expense or fixed asset and
 * deductible (or non-deductible) VAT for a purchase, with the receivable or payable as an open
 * item of the counterparty. VAT comes from the rule register at the tax-point date. An invoice
 * goes on one account, or its VAT categories are split over accounts (`allocations`), each part
 * with its own deduction: one tax entry per category, one line per part. A purchase reads ANAF's
 * status of a Romanian supplier on the tax point, when one was checked: from a supplier then
 * inactive, no part deducts VAT. A purchase deducts in the VAT period of the later of its tax point
 * and the day its invoice is held (`heldOf`), its rate and its supplier's status staying the tax
 * point's. Under VAT on collection (cashVatOf) the VAT, or the deduction,
 * waits on 4428 with no exigibility until the collection or payment releases it.
 */
export const invoiceRecognition: Treatment<RecognitionInput> = {
  id: 'invoices.recognize',
  version: 1,
  description:
    'Factură internă: venit, cheltuială sau imobilizare pe unul sau mai multe conturi, TVA pe cote și creanța sau datoria față de partener.',
  input: recognitionInput,
  agent: true,
  summary:
    'Domestic invoice: revenue, expense or asset lines, VAT by rate and the receivable or payable to the partner.',
  toolset: 'inbox',
  subject: (input) => `document:${input.documentId}`,
  plan: (input) => {
    const advances = (input.allocations ?? []).flatMap((part) =>
      part.advance ? [part.advance] : [],
    );
    const leases = (input.allocations ?? []).flatMap((part) => (part.lease ? [part.lease] : []));
    return {
      documents: [input.documentId],
      profile: true,
      ...(input.optionEvidenceId || input.retail
        ? {
            evidence: [
              ...(input.optionEvidenceId ? [input.optionEvidenceId] : []),
              ...(input.retail ? [input.retail.evidenceId] : []),
            ],
          }
        : {}),
      ...(input.allocations?.some((part) => part.asset) ? { assets: true } : {}),
      ...(input.stock ? { stock: invoiceStockQuery(input.stock) } : {}),
      ...(input.retail ? { stock: retailReceiptQuery(input.retail).stock! } : {}),
      ...(advances.length || leases.length
        ? {
            openItems: [
              // With what opened each, for the question that may list it.
              ...(advances.length ? [{ ids: advances, origins: true }] : []),
              ...(leases.length ? [{ ids: leases, schedules: true }] : []),
            ],
          }
        : {}),
    };
  },
  followUp(input, loaded) {
    const record = loaded.documents.get(input.documentId);
    const parsed = invoiceDocumentSchema.safeParse(record?.body);
    if (!record || !parsed.success) return null;
    const body = withSupply(input, record.kind, parsed.data, loaded);
    const plan: ReadPlan = {};
    // The rates up to the issue date (accounting) and up to the tax point (VAT), which a supply
    // date (BT-72) can put weeks earlier.
    if (body.currency !== LEDGER_CURRENCY)
      plan.fx = [...new Set([body.issueDate, taxPointOf(body)])].map((until) => ({
        currency: body.currency,
        until: date(until),
      }));
    // A lease in a currency the invoice is not in: its principal at the issue date's rate.
    const leaseCurrencies = [
      ...new Set(
        (input.allocations ?? []).flatMap((part) => {
          const lease = part.lease ? loaded.openItems.get(part.lease) : undefined;
          return lease && lease.currency !== LEDGER_CURRENCY && lease.currency !== body.currency
            ? [lease.currency]
            : [];
        }),
      ),
    ].sort();
    if (leaseCurrencies.length) {
      plan.fx = [
        ...(plan.fx ?? []),
        ...leaseCurrencies.map((currency) => ({ currency, until: date(body.issueDate) })),
      ];
      plan.profile = true;
    }
    if (record.kind === invoiceKinds.purchase && record.partyId && body.supplier.country === 'RO')
      plan.partyStatus = [{ partyId: record.partyId, date: taxPointOf(body) }];
    // A final invoice settling the advances its parts name, or deducting one its text speaks of:
    // the invoices the named advances came from, which the document must name, and the partner's
    // open advances, which a question lists.
    const advanceNamed = (input.allocations ?? []).some((part) => part.advance !== undefined);
    const named = (input.allocations ?? []).flatMap((part) => {
      const held = part.advance ? loaded.openItems.get(part.advance) : undefined;
      return held?.documentId ? [held.documentId] : [];
    });
    if (
      record.partyId &&
      (advanceNamed || advanceDeductions(body, []).some((deduction) => deduction.explicit))
    ) {
      plan.openItems = [
        {
          partyId: record.partyId,
          kind: record.kind === invoiceKinds.sale ? 'advance.received' : 'advance.paid',
          openOnly: true,
          origins: true,
        },
      ];
      if (named.length) plan.documents = [...new Set(named)].sort();
      // One settled with its VAT: how the entry that opened it held that VAT.
      const gross = (input.allocations ?? []).flatMap((part) => {
        const held = part.advance ? loaded.openItems.get(part.advance) : undefined;
        return held && part.deduction === 'none' && record.kind === invoiceKinds.purchase
          ? [held.originEntryId]
          : [];
      });
      if (gross.length) plan.entries = [...new Set(gross)].sort();
    }
    // Work accrued on 418 for the customer of an invoice that does not say when it was supplied.
    if (
      record.kind === invoiceKinds.sale &&
      record.partyId &&
      chargeabilityOf(body).basis === 'issue_date'
    )
      plan.openItems = [
        ...(plan.openItems ?? []),
        { partyId: record.partyId, kind: 'accrual.receivable', openOnly: true, origins: true },
      ];
    return plan.fx || plan.partyStatus || plan.openItems ? plan : null;
  },
  evaluate(input, loaded, rules) {
    const document = invoiceOf(loaded, input.documentId, false);
    if ('code' in document) return { effect: null, issues: [document] };
    const invoice = {
      ...document,
      body: withSupply(input, document.record.kind, document.body, loaded),
    };
    const { body, direction } = invoice;
    // The supply's date when the document states it (BT-72), else BT-7 or the issue date: it
    // gives the rate and the exigibility (art. 282 alin. (1), 291 alin. (4)), so a sale's VAT
    // period. A purchase deducts once its invoice is held too (`held`, below).
    const chargeable = chargeabilityOf(body);
    const taxPoint = chargeable.date;
    const pointPeriod = vatPeriodOf(loaded, taxPoint);
    const held = heldOf(input, invoice, loaded.today);
    const vat = vatCategories(invoice, loaded, rules, taxPoint);
    const amounts = amountsFor(invoice, loaded, rules, taxPoint);
    const issues = [
      ...vat.issues,
      ...chargeabilityIssues(body, chargeable, rules),
      ...supplyIssues(invoice, chargeable, loaded),
      ...statedSupplyIssues(document.body, body, pointPeriod, loaded),
      ...held.issues,
      ...amounts.issues,
    ];
    const parts: {
      account: string;
      vat: string;
      amount: string;
      deduction: 'full' | 'none' | 'limited' | 'prorata';
      vehicle?: string;
      advance?: string;
      asset?: string;
      lease?: string;
      principal?: string;
      vatExpense?: string;
    }[] = (
      input.allocations ??
      vat.categories.map((item) => ({
        account: input.account!,
        vat: item.key,
        amount: item.base,
        deduction: input.deduction,
        ...(input.vehicle === undefined ? {} : { vehicle: input.vehicle }),
      }))
    ).map((part) => ({
      ...part,
      deduction: deductionOf(part, loaded, vat.status, taxPoint),
    }));
    // A discount for paying early that a person called financial goes to 667 or 767 beside the
    // revenue or the cost, which then hold the price before it. Booked on one account, the engine
    // splits it; an allocation states it itself, as a negative part.
    const discountAccount = direction === 'sale' ? '667' : '767';
    const discountsOf = (except: ReadonlySet<string>, categories: ReadonlySet<string>) =>
      earlyPaymentDiscounts({
        documentId: invoice.record.id,
        body,
        deductions: advanceDeductions(body, []).filter(
          (deduction) =>
            !except.has(`${deduction.kind}:${deduction.ref}`) &&
            (readsAsEarlyPayment(deduction) || categories.has(deduction.key)),
        ),
        loaded,
        sale: direction === 'sale',
      });
    if (!input.allocations)
      for (const [key, minor] of discountsOf(new Set(), new Set()).minor) {
        const part = parts.find((item) => item.vat === key);
        if (!part) continue;
        part.amount = formatMoney(parseMoney(part.amount, body.currency) + minor, body.currency);
        parts.push({
          account: discountAccount,
          vat: key,
          amount: formatMoney(-minor, body.currency),
          deduction: part.deduction,
        });
      }
    // Advances: received from customers on 419, paid to suppliers on 4091 (stocks) or 4092
    // (services), each an open item of the partner.
    const advanceAccount = direction === 'sale' ? /^419$/ : /^409[12]$/;
    const advanceKind = direction === 'sale' ? 'advance.received' : 'advance.paid';
    const isAdvance = parts.map((part) => advanceAccount.test(part.account));
    const negative = parts.map((part) => part.amount.startsWith('-'));
    const isDiscount = parts.map(
      (part, p) => negative[p]! && part.account.split('.')[0] === discountAccount,
    );
    // A fixed asset sold: its price is revenue from transferring assets (7583), not turnover, and
    // its buyer a sundry debtor (461), OMFP 1802/2014's functions of 7583 and 461. The asset
    // leaves the books on its own (`assets.derecognize`).
    const isAssetSale = parts.map(
      (part) => direction === 'sale' && part.account.split('.')[0] === '7583',
    );
    parts.forEach((part, index) => {
      if (!isAssetSale[index] && !part.asset) return;
      const path = input.allocations ? `allocations.${index}` : 'account';
      const asset = part.asset ? loaded.assets.get(part.asset) : undefined;
      if (!isAssetSale[index])
        issues.push(
          block('ASSET', 'Mijlocul fix vândut se indică doar pe o parte din contul 7583.', path),
        );
      else if (!asset)
        issues.push(
          block(
            'ASSET',
            'Indicați mijlocul fix vândut, din registrul imobilizărilor: contul 7583 cuprinde doar prețul activelor cedate.',
            path,
          ),
        );
      else if (parts.some((other, j) => j < index && other.asset === part.asset))
        issues.push(block('ASSET', `Mijlocul fix ${asset.number} este indicat de două ori.`, path));
      else if (!asset.disposedOn)
        issues.push(
          warn(
            'ASSET_NOT_DISPOSED',
            `Mijlocul fix ${asset.number} (${asset.name}) nu este scos din evidență: înregistrați ieșirea lui prin vânzare și nota de scoatere din evidență, altfel rămâne în registru și se amortizează în continuare.`,
          ),
        );
    });
    if (isAssetSale.some(Boolean) && !isAssetSale.every(Boolean))
      issues.push(
        block(
          'ACCOUNT_MIX',
          'Prețul mijloacelor fixe vândute se încasează prin debitori diverși (461), iar celelalte vânzări prin clienți (4111): o factură care le cuprinde pe ambele nu este încă tratată.',
          'allocations',
        ),
      );
    // A finance lease's instalment: its principal repays the lease on 167, its interest is on 666,
    // and the lessor is held on 404 (OMFP 1802/2014, the functions of accounts 167, 404 and 666).
    const isLease = parts.map((part) => part.account.split('.')[0] === '167');
    const leases = parts.map((part) => (part.lease ? loaded.openItems.get(part.lease) : undefined));
    const leaseRates: (FxRate | undefined)[] = parts.map(() => undefined);
    parts.forEach((part, index) => {
      const path = input.allocations ? `allocations.${index}` : 'account';
      if (!isLease[index]) {
        if (part.lease || part.principal || part.vatExpense)
          issues.push(
            block(
              'LEASE',
              'Leasingul, principalul și contul TVA nedeductibile se indică doar pe o rată de capital (167).',
              path,
            ),
          );
        return;
      }
      const lease = leases[index];
      if (
        direction !== 'purchase' ||
        !lease ||
        lease.kind !== 'loan.payable' ||
        lease.controlAccount !== part.account ||
        lease.partyId !== invoice.record.partyId
      ) {
        issues.push(
          block(
            'LEASE',
            'Indicați leasingul financiar al acestui finanțator (lease), din același cont 167, a cărui rată de capital o facturează.',
            path,
          ),
        );
        return;
      }
      if (parts.some((other, j) => j < index && other.lease === part.lease))
        issues.push(block('LEASE', 'Rata de capital a unui leasing este o singură parte.', path));
      if (lease.currency === body.currency) {
        if (part.principal)
          issues.push(
            block(
              'LEASE_PRINCIPAL',
              'Rata de capital este chiar suma părții.',
              `${path}.principal`,
            ),
          );
        leaseRates[index] = amounts.fx?.accounting;
      } else if (lease.currency === LEDGER_CURRENCY)
        issues.push(block('LEASE_CURRENCY', 'Un leasing în lei se facturează în lei.', path));
      else if (!part.principal)
        issues.push(
          block(
            'LEASE_PRINCIPAL',
            `Indicați rata de capital în ${lease.currency} (principal).`,
            `${path}.principal`,
          ),
        );
      else {
        const selected = selectRate(
          loaded,
          rules,
          lease.currency,
          date(body.issueDate),
          'accounting',
        );
        if ('code' in selected) issues.push(selected);
        else leaseRates[index] = selected;
      }
      if ((part.deduction === 'full') === (part.vatExpense !== undefined))
        issues.push(
          block(
            'LEASE_VAT',
            part.deduction === 'full'
              ? 'Contul pentru TVA nedeductibilă se indică doar când rata nu deduce integral TVA.'
              : 'Indicați contul de cheltuieli în care trece TVA nededusă a ratei de capital (vatExpense, de exemplu 635).',
            `${path}.vatExpense`,
          ),
        );
    });
    parts.forEach((part, index) => {
      const path = input.allocations ? `allocations.${index}` : 'account';
      if (
        !isAdvance[index] &&
        !isLease[index] &&
        !isDiscount[index] &&
        !isAssetSale[index] &&
        (direction === 'sale'
          ? !part.account.startsWith('70')
          : !purchaseAccount.test(part.account) &&
            !(input.stock !== undefined && isStockAccount(part.account)) &&
            !(input.retail !== undefined && isRetailGoodsAccount(part.account)))
      )
        issues.push(
          block(
            'ACCOUNT',
            direction === 'sale'
              ? 'Folosiți un cont de venituri (70x), de avansuri (419) sau, pentru un mijloc fix vândut, contul 7583.'
              : 'Folosiți un cont de cheltuieli (6xx), de imobilizări (20x, 21x) sau de avansuri (4091, 4092).',
            input.allocations ? `allocations.${index}.account` : 'account',
          ),
        );
      if (negative[index] && !isAdvance[index] && !isDiscount[index])
        issues.push(
          block(
            'ALLOCATION',
            'Doar un avans (419, 4091, 4092) sau un scont (667 la vânzare, 767 la cumpărare) se scade cu o sumă negativă.',
            path,
          ),
        );
      if (isAdvance[index] && negative[index]) {
        const held = part.advance ? loaded.openItems.get(part.advance) : undefined;
        if (
          !held ||
          held.kind !== advanceKind ||
          held.partyId !== invoice.record.partyId ||
          held.controlAccount !== part.account
        )
          issues.push(
            block(
              'ADVANCE',
              'Indicați avansul acestui partener, din același cont, pe care îl regularizează linia (advance).',
              path,
            ),
          );
      } else if (part.advance)
        issues.push(
          block('ADVANCE', 'Avansul se indică doar pe linia negativă care îl regularizează.', path),
        );
      if (
        isAdvance[index] &&
        direction === 'purchase' &&
        part.deduction !== 'full' &&
        part.deduction !== 'none'
      )
        issues.push(
          block('ADVANCE', 'TVA aferentă unui avans plătit se deduce integral sau deloc.', path),
        );
    });
    if (amounts.fx && isDiscount.some(Boolean))
      issues.push(
        block(
          'DISCOUNT_CURRENCY',
          'Sconturile acordate pe facturi în valută nu pot fi înregistrate încă.',
        ),
      );
    if (amounts.fx && negative.some((is, p) => is && isAdvance[p]))
      issues.push(
        block('ADVANCE_CURRENCY', 'Regularizarea avansurilor în valută nu este încă suportată.'),
      );
    // A category deducting an advance deducts its VAT whole, or not at all: then the advance is
    // held with its VAT, as is everything else the company buys without deducting.
    for (const item of vat.categories) {
      const members = parts.filter((part) => part.vat === item.key);
      if (
        parts.some((part, p) => part.vat === item.key && negative[p] && isAdvance[p]) &&
        !members.every((part) => part.deduction === 'full') &&
        !(direction === 'purchase' && members.every((part) => part.deduction === 'none'))
      )
        issues.push(
          block(
            'ADVANCE',
            `Categoria ${item.key} scade un avans: toate părțile ei se înregistrează la fel, cu TVA dedusă integral sau cu TVA nededusă.`,
            'allocations',
          ),
        );
    }
    const assets = parts.filter((part) => fixedAsset.test(part.account)).length;
    if (
      direction === 'purchase' &&
      assets &&
      assets !== parts.length - isDiscount.filter(Boolean).length
    )
      issues.push(
        block(
          'ACCOUNT_MIX',
          'Imobilizările și cheltuielile de pe aceeași factură cer furnizori diferiți (404 și 401): înregistrați-le separat.',
          'allocations',
        ),
      );
    const docMinor = (value: string) => parseMoney(value, body.currency);
    if (input.allocations) {
      for (const part of input.allocations)
        if (!vat.categories.some((item) => item.key === part.vat))
          issues.push(
            block('ALLOCATION', `Factura nu are categoria TVA ${part.vat}.`, 'allocations'),
          );
      for (const item of vat.categories) {
        const allocated = input.allocations
          .filter((part) => part.vat === item.key)
          .reduce((sum, part) => sum + docMinor(part.amount), 0n);
        if (allocated !== docMinor(item.base))
          issues.push(
            block(
              'ALLOCATION',
              `Baza categoriei ${item.key} este ${item.base} ${body.currency}; repartizarea însumează ${formatMoney(allocated, body.currency)}.`,
              'allocations',
            ),
          );
      }
    }
    // The advances the document deducts, by a negative line or an allowance: each booked by a
    // negative part on the advance its invoice names, the document's amounts checked against its
    // own lines first.
    const advanceInvoice = (id: string | undefined) => {
      const held = id ? loaded.openItems.get(id) : undefined;
      const record = held?.documentId ? loaded.documents.get(held.documentId) : undefined;
      const parsed = record ? invoiceDocumentSchema.safeParse(record.body) : undefined;
      return {
        number: record?.number ?? null,
        keys: parsed?.success
          ? parsed.data.taxes.map((tax) => categoryKey(tax.category, tax.rate))
          : undefined,
      };
    };
    const absolute = (value: bigint) => (value < 0n ? -value : value);
    // What an advance holds in the document's currency, when that can be said without a rate.
    const holds = (held: OpenItemState) =>
      held.currency === body.currency
        ? absolute(held.balanceMinor)
        : body.currency === LEDGER_CURRENCY
          ? absolute(held.balanceBani)
          : undefined;
    // An advance settled without deducting is held with its VAT: what it charged, from the tax
    // entry that opened it (`undefined` for one carried in with an opening).
    const withVat = parts.map(
      (part, p) =>
        direction === 'purchase' && isAdvance[p]! && negative[p]! && part.deduction === 'none',
    );
    const charged = (part: (typeof parts)[number]) => {
      const held = part.advance ? loaded.openItems.get(part.advance) : undefined;
      return (
        held &&
        loaded.entries
          .get(held.originEntryId)
          ?.taxEntries.find(
            (tax) =>
              tax.documentId === held.documentId &&
              tax.direction === 'input' &&
              (tax.key === 'vat' || tax.key === `vat:${part.vat}`),
          )
      );
    };
    const advanceParts: AdvancePart[] = parts.flatMap((part, p) => {
      if (!isAdvance[p] || !negative[p]) return [];
      const held = part.advance ? loaded.openItems.get(part.advance) : undefined;
      const valid =
        held?.kind === advanceKind &&
        held.partyId === invoice.record.partyId &&
        held.controlAccount === part.account;
      const opened = valid ? advanceInvoice(part.advance) : undefined;
      const tax = valid && withVat[p] ? charged(part) : undefined;
      // How the advance holds its VAT must be how this invoice settles it: otherwise the VAT
      // stays on the advance's account, or is taken off it twice.
      if (valid && direction === 'purchase') {
        const document = held.documentId ? loaded.documents.get(held.documentId) : undefined;
        const invoiced = document ? invoiceDocumentSchema.safeParse(document.body) : undefined;
        const kept =
          invoiced?.success &&
          invoiced.data.currency === LEDGER_CURRENCY &&
          held.balanceBani > ron(invoiced.data.totals.net);
        if (withVat[p] ? tax && tax.deductibleBani !== 0n : kept)
          issues.push(
            block(
              'ADVANCE',
              withVat[p]
                ? `TVA avansului din factura ${opened?.number ?? ''} a fost dedusă: factura finală îl regularizează fără TVA, cu TVA dedusă integral.`
                : `Avansul din factura ${opened?.number ?? ''} este înregistrat cu TVA inclusă, pentru că TVA nu a fost dedusă: factura finală îl regularizează tot cu TVA inclusă, fără deducere.`,
              `allocations.${p}`,
            ),
          );
      }
      const balance = valid ? holds(held) : undefined;
      const open =
        !withVat[p] || balance === undefined
          ? balance
          : tax && divRound(balance * tax.baseBani, tax.baseBani + tax.taxBani, 'halfAwayFromZero');
      return [
        {
          index: p,
          vat: part.vat,
          minor: -docMinor(part.amount),
          ...(opened
            ? {
                advance: part.advance!,
                invoice: opened.number,
                ...(opened.keys ? { invoiceKeys: opened.keys } : {}),
                ...(open === undefined ? {} : { open }),
              }
            : {}),
        },
      ];
    });
    const deductions = advanceDeductions(
      body,
      advanceParts.flatMap((part) => (part.invoice ? [part.invoice] : [])),
    );
    let advanceTies: AdvanceTie[] = [];
    if (advanceParts.length || deductions.some((deduction) => deduction.explicit)) {
      const open: OpenAdvance[] = [...loaded.openItems.values()]
        .filter(
          (held) =>
            held.kind === advanceKind &&
            held.partyId === invoice.record.partyId &&
            advanceAccount.test(held.controlAccount) &&
            (held.balanceBani !== 0n || held.balanceMinor !== 0n),
        )
        .sort(
          (a, b) =>
            (a.origin?.date ?? '').localeCompare(b.origin?.date ?? '') || a.id.localeCompare(b.id),
        )
        .map((held) => {
          const balance = absolute(held.balanceBani);
          const number = held.origin?.documentNumber;
          // One held with its VAT does not tell its net amount, which the invoice deducts.
          const minor =
            withVat.some(Boolean) || (direction === 'purchase' && vat.status === 'non_vat')
              ? undefined
              : holds(held);
          return {
            id: held.id,
            label: `Avansul ${number ? `din factura ${number}, ` : ''}de ${formatMoney(balance, LEDGER_CURRENCY)} lei, în contul ${held.controlAccount}${held.origin ? `, din ${held.origin.date}` : ''}`,
            ...(minor === undefined ? {} : { minor }),
            ...(number ? { invoice: number } : {}),
          };
        });
      const tied = tieAdvanceDeductions({
        documentId: invoice.record.id,
        body,
        deductions,
        parts: advanceParts,
        open,
        loaded,
        sale: direction === 'sale',
        path: input.allocations ? 'allocations' : 'account',
      });
      // A deduction found to be a discount books as any invoice does, its amounts unchecked here.
      if (advanceParts.length || tied.issues.length || tied.ties.length)
        issues.push(...checkedCategories(body).issues);
      issues.push(...tied.issues);
      advanceTies = tied.ties;
    }
    // Asked once the deductions that settle advances are known.
    const discounts = issues.some((issue) => issue.code.startsWith('ADVANCE'))
      ? undefined
      : discountsOf(
          new Set(advanceTies.map((tie) => tie.deduction)),
          new Set(input.allocations ? parts.flatMap((p, i) => (isDiscount[i] ? [p.vat] : [])) : []),
        );
    if (discounts) issues.push(...discounts.issues);
    if (input.allocations && discounts && !discounts.issues.length)
      for (const { key } of vat.categories) {
        const booked = parts.reduce(
          (sum, part, p) => (isDiscount[p] && part.vat === key ? sum - docMinor(part.amount) : sum),
          0n,
        );
        const answered = discounts.minor.get(key) ?? 0n;
        if (booked !== answered)
          issues.push({
            ...block(
              'DISCOUNT_KIND',
              `Sconturile din categoria ${key} însumează ${formatMoney(answered, body.currency)} ${body.currency}: repartizați exact această sumă, cu minus, în contul ${discountAccount}, iar celelalte părți la prețul dinaintea scontului (repartizat acum: ${formatMoney(booked, body.currency)} ${body.currency}).`,
              'allocations',
            ),
            details: { clauses: DISCOUNT_CLAUSES },
          });
      }
    if (ron(body.totals.prepaid) !== 0n)
      issues.push(block('PREPAID', 'Facturile cu avans dedus cer tratamentul de avansuri.'));
    if (body.totals.rounding !== '0.00')
      issues.push(block('ROUNDING', 'Rotunjirea sumei de plată cere un tratament separat.'));
    const deducts =
      direction === 'purchase' &&
      parts.some(
        (part) =>
          part.deduction !== 'none' &&
          vat.categories.find((item) => item.key === part.vat)?.category === 'S',
      );
    if (deducts && vat.status === 'non_vat')
      issues.push(
        block(
          'DEDUCTION',
          'Un neplătitor de TVA nu deduce TVA.',
          input.allocations ? 'allocations' : 'deduction',
        ),
      );
    // A supplier entered as inactive in the register on the tax point: the purchase's VAT is not
    // deducted (nor, for profit tax, its expense), except in the article's two cases.
    const supplier =
      direction === 'purchase' && invoice.record.partyId
        ? loaded.partyStatus.get(partyStatusKey(invoice.record.partyId, taxPoint))
        : undefined;
    if (input.inactiveException && !supplier?.inactive)
      issues.push(
        block(
          'INACTIVE_EXCEPTION',
          'Excepția se indică doar pentru o achiziție de la un furnizor inactiv la data facturii, cu starea verificată la ANAF (parties.checkStatus).',
          'inactiveException',
        ),
      );
    else if (supplier?.inactive && (input.inactiveException || deducts)) {
      const cited = {
        clause: INACTIVE_CLAUSE,
        date: supplier.date,
        evidenceId: supplier.evidenceId,
      };
      issues.push(
        input.inactiveException
          ? {
              ...warn(
                'SUPPLIER_INACTIVE_EXCEPTION',
                `Furnizorul ${supplier.name} (CUI ${supplier.cui}) era inactiv la ${taxPoint}: TVA se deduce doar ca excepție de la art. 11 alin. (7) din Codul fiscal (${inactiveExceptions[input.inactiveException]}). Confirmați că achiziția se încadrează și păstrați documentul care o dovedește.`,
              ),
              details: { ...cited, exception: input.inactiveException },
            }
          : {
              ...block(
                'SUPPLIER_INACTIVE',
                `Furnizorul ${supplier.name} (CUI ${supplier.cui}) era înscris ca inactiv în Registrul contribuabililor inactivi/reactivați la ${taxPoint}${supplier.inactiveSince ? ` (inactiv din ${supplier.inactiveSince})` : ''}. Potrivit art. 11 alin. (7) din Codul fiscal, cheltuiala și TVA aferente achizițiilor de la un contribuabil inactiv nu se deduc: înregistrați factura fără deducere (deduction: none). Excepții: bunurile cumpărate în procedura de executare silită și achizițiile de la un furnizor aflat în procedura falimentului (Legea nr. 85/2014), indicate prin inactiveException.`,
                input.allocations ? 'allocations' : 'deduction',
              ),
              details: cited,
            },
      );
    }
    // Art. 298 limits a deduction: nothing to ask when the purchase deducts nothing anyway (a
    // non-payer, an inactive supplier outside the exceptions).
    const vehicles =
      vat.status === 'non_vat' || (supplier?.inactive && !input.inactiveException)
        ? { issues: [], decided: [] }
        : vehicleIssues(input, invoice, parts, vat.categories, isAdvance, loaded, taxPoint);
    issues.push(...vehicles.issues);
    const cash = cashVatOf(
      input,
      invoice,
      loaded,
      vat.status,
      supplier,
      // An advance whose VAT is not deducted has no deduction to defer.
      isAdvance.map(
        (advance, p) => advance && (direction === 'sale' || parts[p]!.deduction !== 'none'),
      ),
    );
    issues.push(...cash.issues);
    const exemption = exemptionIssues(input, invoice, vat.categories, loaded);
    issues.push(...exemption.issues);
    const prorata = prorataOf(input, invoice, parts, vat.categories, loaded, taxPoint, cash.party);
    issues.push(...prorata.issues);
    // The deduction right is used in the period its conditions are met (art. 301 alin. (2)): the
    // later of the tax point and the day the invoice is held. Under VAT on collection the VAT
    // waits for the payment too (art. 297 alin. (2) and (3)): the deferral is recorded in that
    // period, and a payment made before it releases the VAT there (`bookRelease`).
    const deductionDay = [taxPoint, held.date].sort()[1]!;
    const taxPeriod = direction === 'purchase' ? vatPeriodOf(loaded, deductionDay) : pointPeriod;
    const late = taxPeriod !== pointPeriod;
    if (
      late &&
      deductionDay.slice(0, 4) !== taxPoint.slice(0, 4) &&
      parts.some((part) => part.deduction === 'prorata')
    )
      issues.push(
        block(
          'PRORATA_LATE_YEAR',
          `TVA exigibilă la ${taxPoint} se deduce în ${taxPeriod}, în alt an: deducerea pe bază de pro rata între doi ani (art. 300 alin. (11) și (14) din Codul fiscal) nu este încă acoperită.`,
          input.allocations ? 'allocations' : 'deduction',
        ),
      );
    if (late && deducts) {
      const known = {
        spv: `este disponibilă în SPV de la ${held.date}`,
        stated: `a fost primită la ${held.date}`,
        issue_date: `este emisă la ${held.date}`,
      }[held.basis];
      const message = `TVA este exigibilă la ${taxPoint}, dar factura ${known}: ${cash.party ? `se deduce la plată (TVA la încasare), dar nu înainte de decontul perioadei ${taxPeriod}` : `se deduce în decontul perioadei ${taxPeriod}, nu în cel al perioadei ${pointPeriod}, la rândul de regularizări`} (art. 299 alin. (1) lit. a) și art. 301 alin. (2) din Codul fiscal). Cota rămâne cea de la data exigibilității.`;
      issues.push({
        ...(held.basis === 'stated'
          ? warn('LATE_DEDUCTION', `${message} Confirmați data primirii.`)
          : { code: 'LATE_DEDUCTION', severity: 'info' as const, message }),
        details: {
          taxPoint,
          heldOn: held.date,
          basis: held.basis,
          clauses: LATE_DEDUCTION_CLAUSES,
        },
      });
    }
    // Only the issue date stands for the day it was received, and the invoice reached the books
    // after that period ended: a person says when it was received.
    const recordedOn = invoice.record.recordedOn;
    const until = vatPeriodEnd(taxPeriod);
    if (deducts && held.basis === 'issue_date' && recordedOn && recordedOn > until)
      issues.push({
        ...warn(
          'HELD_DATE_ASSUMED',
          `Factura nu are o dată de primire din SPV și a fost adăugată în aplicație la ${recordedOn}, după încheierea perioadei ${taxPeriod}. TVA se deduce în perioada în care factura a fost primită (art. 299 alin. (1) lit. a) și art. 301 alin. (2) din Codul fiscal): indicați data primirii sau confirmați că a fost primită până la ${until}.`,
        ),
        path: 'heldOn',
        details: { recordedOn, taxPeriod, clauses: LATE_DEDUCTION_CLAUSES },
      });
    if (input.serviceDate && input.serviceDate.slice(0, 7) !== taxPoint.slice(0, 7))
      issues.push(
        warn(
          'SERVICE_PERIOD',
          'Serviciul aparține altei luni decât faptul generator; verificați dacă este necesară o regularizare.',
        ),
      );
    if (!invoice.record.partyId) issues.push(block('PARTY', 'Documentul nu are partener.'));
    if (issues.some((issue) => issue.severity === 'block')) return { effect: null, issues };

    const { tax, gross, fx } = amounts as Required<Omit<typeof amounts, 'fx'>> &
      Pick<typeof amounts, 'fx'>;
    const partyId = invoice.record.partyId!;
    // Each part's net and each category's base and VAT in lei: a foreign-currency document's
    // totals (amountsFor) split in proportion to its own amounts, so they add up exactly.
    const categories = vat.categories.map((item) => ({
      ...item,
      minorBase: docMinor(item.base),
      minorTax: docMinor(item.tax),
    }));
    const partMinor = parts.map((part) => docMinor(part.amount));
    const partNet = fx ? share(amounts.net!, partMinor) : partMinor;
    const categoryTax = fx
      ? share(
          tax,
          categories.map((item) => item.minorTax),
        )
      : categories.map((item) => item.minorTax);
    const categoryBase = fx
      ? share(
          amounts.base!,
          categories.map((item) => item.minorBase),
        )
      : categories.map((item) => item.minorBase);
    // Within a category, its VAT split over the parts in proportion to their net amounts: the
    // deductible share goes to 4426, the rest into the expense.
    const partTax = parts.map(() => 0n);
    const partTaxMinor = parts.map(() => 0n);
    categories.forEach((item, c) => {
      // A financial discount lowers the VAT base (art. 286 alin. (4) lit. a)): the other parts
      // bear the VAT that is left, 667 or 767 none.
      const members = parts.flatMap((part, p) =>
        part.vat === item.key && !isDiscount[p] ? [p] : [],
      );
      const weights = members.map((p) => partMinor[p]!);
      // A category that settles advances with their VAT: each takes off the VAT it was charged
      // (all it still holds, when settled whole), and the other parts bear the rest.
      if (members.some((p) => withVat[p])) {
        const left = new Map<string, bigint>();
        let rest = categoryTax[c]!;
        for (const p of members.filter((index) => withVat[index])) {
          const part = parts[p]!;
          const net = -partMinor[p]!;
          const from = charged(part);
          const own = from
            ? divRound(net * from.taxBani, from.baseBani, 'halfAwayFromZero')
            : divRound(net * ron(item.rate ?? '0'), 10_000n, 'halfAwayFromZero');
          const id = part.advance!;
          const balance = left.get(id) ?? loaded.openItems.get(id)!.balanceBani;
          const off = balance - net - own;
          const taken = off <= 1n && off >= -1n ? balance - net : own;
          left.set(id, balance - net - taken);
          partTax[p] = -taken;
          rest += taken;
        }
        const others = members.filter((index) => !withVat[index]);
        share(
          rest,
          others.map((p) => partMinor[p]!),
        ).forEach((value, i) => (partTax[others[i]!] = value));
        members.forEach((p) => (partTaxMinor[p] = partTax[p]!));
        return;
      }
      // A category deducting an advance has only deductible parts: its VAT is booked whole.
      if (weights.some((weight) => weight < 0n)) {
        partTax[members[0]!] = categoryTax[c]!;
        partTaxMinor[members[0]!] = item.minorTax;
        return;
      }
      share(categoryTax[c]!, weights).forEach((value, i) => (partTax[members[i]!] = value));
      share(item.minorTax, weights).forEach((value, i) => (partTaxMinor[members[i]!] = value));
    });
    // Every line of a foreign-currency document records its currency amount and rate.
    const line = (spec: LineSpec, minor?: bigint, rate?: FxRate): LineSpec =>
      fx && minor !== undefined
        ? {
            ...spec,
            currency: {
              code: fx.code,
              minor: spec.bani < 0n ? -minor : minor,
              rateId: (rate ?? fx.accounting).id,
              rate: (rate ?? fx.accounting).rate,
            },
          }
        : spec;
    const lines: LineSpec[] = [];
    const taxEntries: TaxEntrySpec[] = [];
    const item = {
      ref: 'counterparty',
      kind: direction === 'sale' ? ('receivable' as const) : ('payable' as const),
      // The buyer of a fixed asset is a sundry debtor (461), other customers are on 4111.
      // Suppliers of fixed assets, and lessors invoicing a finance lease, are held on 404, other
      // suppliers on 401.
      controlAccount:
        direction === 'sale'
          ? isAssetSale.some(Boolean)
            ? '461'
            : '4111'
          : assets || isLease.some(Boolean)
            ? '404'
            : '401',
      partyId,
      currency: fx?.code ?? LEDGER_CURRENCY,
      normalSide: direction === 'sale' ? ('D' as const) : ('C' as const),
      mayReverse: false,
      documentId: invoice.record.id,
      ...statedDue(body),
    };
    // What each part deducts of its VAT: all, none, or the register's share for vehicles not
    // used only for the business (Codul fiscal art. 298), half up to the ban; the rest stays in
    // the expense.
    const limited =
      direction === 'purchase' && parts.some((part) => part.deduction === 'limited')
        ? limitedVatShare(rules, taxPoint)
        : 0n;
    const portion = (amount: bigint, part: (typeof parts)[number]) =>
      direction === 'purchase'
        ? deductInvoiceVat(amount, part.deduction, limited, prorata.percent)
        : 0n;
    const deducted = parts.map((part, p) => portion(partTax[p]!, part));
    const deductedMinor = parts.map((part, p) => portion(partTaxMinor[p]!, part));
    if (direction === 'sale')
      lines.push(
        line(
          { account: item.controlAccount, side: 'D', bani: gross, openItem: item.ref, partyId },
          fx?.gross,
        ),
      );
    // A lease part repays principal in the lease's currency, releasing its carrying amount in
    // proportion (all of it when the lease is paid off); the difference from the invoice's lei is
    // an exchange difference, on 668 or 768 for a lease settled in lei at a currency's rate (the
    // functions of account 167). The VAT it does not deduct goes to an expense account.
    const leaseLines = (p: number): LineSpec[] => {
      const part = parts[p]!;
      const lease = leases[p]!;
      const rate = leaseRates[p];
      const foreign = lease.currency !== LEDGER_CURRENCY;
      const minor =
        lease.currency === body.currency
          ? partMinor[p]!
          : parseMoney(part.principal!, lease.currency);
      const release = foreign
        ? carryingRelease(lease.balanceBani, lease.balanceMinor, minor)
        : partNet[p]!;
      const result: LineSpec[] = [
        {
          account: part.account,
          side: 'D',
          bani: release,
          openItem: lease.id,
          partyId,
          ...(foreign && rate
            ? { currency: { code: lease.currency, minor, rateId: rate.id, rate: rate.rate } }
            : {}),
        },
      ];
      const kept = partTax[p]! - deducted[p]!;
      if (kept !== 0n)
        result.push(
          line(
            { account: part.vatExpense!, side: 'D', bani: kept },
            partTaxMinor[p]! - deductedMinor[p]!,
          ),
        );
      const difference = partNet[p]! - release;
      if (difference !== 0n) {
        const indexed = lease.schedule?.method === INDEXED_LEASE_METHOD;
        const loss = difference > 0n;
        result.push({
          account: loss ? (indexed ? '668' : '6651') : indexed ? '768' : '7651',
          side: loss ? 'D' : 'C',
          bani: loss ? difference : -difference,
          memo: 'Diferență de curs la rata de leasing',
        });
      }
      return result;
    };
    const advanceItems: OpenItemSpec[] = [];
    // The line each part is booked on, for the stock register's moves.
    const partLines: (number | undefined)[] = parts.map(() => undefined);
    parts.forEach((part, p) => {
      const kept = direction === 'purchase';
      // An advance invoiced opens the partner's advance; a negative part settles one.
      let advance: Pick<LineSpec, 'openItem' | 'partyId'> = {};
      if (isAdvance[p] && !negative[p]) {
        advanceItems.push({
          ref: `advance-${p}`,
          kind: advanceKind,
          controlAccount: part.account,
          partyId,
          currency: LEDGER_CURRENCY,
          normalSide: direction === 'sale' ? 'C' : 'D',
          mayReverse: false,
          documentId: invoice.record.id,
        });
        advance = { openItem: `advance-${p}`, partyId };
      } else if (isAdvance[p]) advance = { openItem: part.advance!, partyId };
      if (isLease[p]) {
        lines.push(...leaseLines(p));
        return;
      }
      if (isDiscount[p]) {
        lines.push({
          account: part.account,
          side: direction === 'sale' ? 'D' : 'C',
          bani: -partNet[p]!,
        });
        return;
      }
      partLines[p] = lines.length;
      lines.push(
        line(
          {
            account: part.account,
            side: direction === 'sale' ? 'C' : 'D',
            bani: partNet[p]! + (kept ? partTax[p]! - deducted[p]! : 0n),
            ...advance,
            ...(isAssetSale[p]
              ? { memo: `Vânzare mijloc fix ${loaded.assets.get(part.asset!)!.number}` }
              : {}),
          },
          partMinor[p]! + (kept ? partTaxMinor[p]! - deductedMinor[p]! : 0n),
        ),
      );
    });
    categories.forEach((category, c) => {
      // An exempt category is declared by its base (D300 rd. 1, 14, 15, 29), without VAT; so is a
      // purchase outside the scope of VAT (O: from a supplier not registered for VAT, D300 rd.
      // 29's "neimpozabilă sau supusă unui regim special de taxă", OPANAF nr. 174/2026), which
      // D394 lists as an acquisition N and D406 reports with the exempt purchases' code.
      const exempt = isExemptCategory(category.category);
      const outside = direction === 'purchase' && category.category === 'O';
      if (categoryTax[c] === 0n && !exempt && !outside) return;
      const members = parts.flatMap((part, p) => (part.vat === category.key ? [p] : []));
      const deductedTax = members.reduce((sum, p) => sum + deducted[p]!, 0n);
      const deductedTaxMinor = members.reduce((sum, p) => sum + deductedMinor[p]!, 0n);
      const ledger = direction === 'sale' ? categoryTax[c]! : deductedTax;
      // Under VAT on collection the VAT waits on 4428; a purchase defers only what it would
      // deduct (norme pct. 67 alin. (8)).
      const deferred = cash.party !== undefined && ledger !== 0n;
      if (ledger !== 0n)
        lines.push(
          line(
            {
              account: deferred ? '4428' : direction === 'sale' ? '4427' : '4426',
              side: direction === 'sale' ? 'C' : 'D',
              bani: ledger,
            },
            direction === 'sale' ? category.minorTax : deductedTaxMinor,
            fx?.vat,
          ),
        );
      const entry = vatEntry(
        invoice,
        {
          baseBani: categoryBase[c]!,
          taxBani: categoryTax[c]!,
          deductibleBani: direction === 'sale' ? 0n : deductedTax,
          ledgerBani: ledger,
          ...(ledger !== 0n ? { line: lines.length - 1 } : {}),
          taxPoint,
          ...(deferred ? { exigibility: null } : {}),
          taxPeriod,
          ...(fx
            ? {
                currency: {
                  code: fx.code,
                  baseMinor: category.minorBase,
                  taxMinor: category.minorTax,
                  rateId: fx.vat.id,
                  rate: fx.vat.rate,
                },
              }
            : {}),
        },
        exempt
          ? direction === 'sale'
            ? exemption.code!
            : exemptCodes.purchase
          : category.category === 'S'
            ? `S-${category.rate}`
            : 'O',
      );
      // A purchase part for both kinds of operations: the VAT the year-end adjustment takes to
      // the definitive pro-rata (art. 300 alin. (14)), and what the provisional deducted of it.
      const mixed = members.filter((p) => parts[p]!.deduction === 'prorata');
      taxEntries.push({
        ...entry,
        key: categories.length === 1 ? 'vat' : `vat:${category.key}`,
        attributes: {
          ...entry.attributes,
          ...(exempt || outside
            ? {
                category: category.category,
                ...(direction === 'sale' ? { exemption: input.exemption! } : {}),
                ...(category.reason ? { reason: category.reason } : {}),
              }
            : {}),
          ...(mixed.length && direction === 'purchase'
            ? {
                prorata: String(prorata.percent),
                prorataTax: String(mixed.reduce((sum, p) => sum + partTax[p]!, 0n)),
                prorataDeducted: String(mixed.reduce((sum, p) => sum + deducted[p]!, 0n)),
              }
            : {}),
          ...(input.optionEvidenceId && direction === 'sale' && category.category === 'S'
            ? { option: 'art.292(3)' }
            : {}),
          ...(cash.party && !exempt ? { cashVat: cash.party, invoice: invoice.record.id } : {}),
          // Capital goods supplied, which the pro-rata leaves out (art. 300 alin. (7) lit. a)).
          ...(isAssetSale.some(Boolean)
            ? { assets: members.map((p) => parts[p]!.asset!).join(' ') }
            : {}),
          // Declared after its tax point's period: D300 rd. 33 for the VAT it deducts.
          ...(late ? { heldOn: held.date } : {}),
        },
      });
    });
    if (direction === 'purchase')
      lines.push(
        line(
          { account: item.controlAccount, side: 'C', bani: gross, openItem: item.ref, partyId },
          fx?.gross,
        ),
      );
    // The goods it moves in the stock register (G1).
    let stock: StockResult | null = null;
    if (input.stock) {
      const invoiceLines: StockInvoiceLine[] = body.lines.map((row) => ({
        id: row.id,
        key: categoryKey(row.vatCategory, row.vatRate),
        net:
          parseMoney(row.net.replace(/^-/, ''), LEDGER_CURRENCY) *
          (row.net.startsWith('-') ? -1n : 1n),
      }));
      const context = {
        stock: input.stock,
        loaded,
        rules,
        date: date(body.issueDate),
        invoiceLines,
        lines,
      };
      stock =
        direction === 'purchase'
          ? fx &&
            input.stock.lines.some(
              (row) => row.received !== undefined && row.received !== row.quantity,
            )
            ? {
                issues: [
                  block(
                    'STOCK_DIFFERENCE_CURRENCY',
                    'Diferențele la recepția unei facturi în valută nu sunt acoperite: înregistrați factura cu cantitățile ei și diferența separat.',
                    'stock',
                  ),
                ],
                openItems: [],
                book: null,
                details: null,
              }
            : receiveInvoiceStock({
                ...context,
                partyId,
                documentId: invoice.record.id,
                parts: parts.map((part, p) => ({
                  account: part.account,
                  vat: part.vat,
                  line: partLines[p],
                })),
              })
          : issueInvoiceStock(context);
      issues.push(...stock.issues);
    }
    // Goods received into a warehouse at retail price (G2): the VAT their sale price includes
    // and the markup, on top of their cost.
    if (input.retail && direction !== 'purchase')
      issues.push(
        block(
          'RETAIL_SALE',
          'Mărfurile la preț cu amănuntul se vând prin rapoartele Z (retail.zReport).',
          'retail',
        ),
      );
    const retail =
      input.retail && direction === 'purchase' && !fx
        ? receiveRetail({ retail: input.retail, loaded, rules, date: date(body.issueDate), lines })
        : null;
    if (input.retail && fx)
      issues.push(
        block(
          'RETAIL_CURRENCY',
          'Recepția la preț cu amănuntul a unei facturi în valută nu este acoperită.',
          'retail',
        ),
      );
    if (retail) issues.push(...retail.issues);
    const effect: Effect = {
      schema: 'effect@1',
      date: date(body.issueDate),
      journalClass: 'general',
      journalCode: direction === 'sale' ? 'VANZARI' : 'CUMPARARI',
      description: `${direction === 'sale' ? 'Factură emisă' : 'Factură primită'} ${body.number}`,
      lines,
      openItems: [item, ...advanceItems, ...(stock?.openItems ?? [])],
      taxEntries,
      schedules: [],
      ...(stock?.book ? stock.book.effectPart() : {}),
      explanation: {
        summary: fx
          ? `${body.number} din ${body.issueDate}: ${body.totals.gross} ${fx.code} la cursul ${fx.accounting.rate} (${fx.accounting.date}); TVA ${formatMoney(tax, LEDGER_CURRENCY)} lei.`
          : `${body.number} din ${body.issueDate}: bază ${body.totals.net}, TVA ${body.totals.tax}, total ${body.totals.gross} lei.`,
        details: {
          taxPoint,
          ...(chargeable.supplied
            ? { supplyDate: chargeable.supplied, taxPointBasis: chargeable.basis }
            : {}),
          ...(late
            ? {
                held: { date: held.date, basis: held.basis, clauses: LATE_DEDUCTION_CLAUSES },
              }
            : {}),
          ...(categories.length === 1
            ? { category: categories[0]!.category, rate: categories[0]!.rate }
            : { categories: categories.map((category) => category.key) }),
          deduction:
            direction === 'purchase' && !input.allocations
              ? (input.deduction ?? parts[0]?.deduction ?? null)
              : null,
          ...(input.exemption
            ? {
                exemption: {
                  basis: input.exemption,
                  label: exemptionBases[input.exemption].label,
                  code: exemption.code ?? null,
                  clause: exemptionBases[input.exemption].clause,
                },
              }
            : {}),
          ...(prorata.percent !== undefined
            ? { prorata: { percent: prorata.percent, clauses: [EXEMPT_CLAUSES.provisional] } }
            : {}),
          ...(input.optionEvidenceId
            ? {
                option: { evidenceId: input.optionEvidenceId, clause: EXEMPT_CLAUSES.option },
              }
            : {}),
          ...(vehicles.decided.length
            ? { vehicles: vehicles.decided, vehicleClauses: VEHICLE_CLAUSES }
            : {}),
          ...(input.allocations
            ? {
                allocations: parts.map(
                  (part) =>
                    `${part.account} ${part.vat} ${part.amount}${direction === 'purchase' ? ` ${part.deduction}` : ''}`,
                ),
              }
            : {}),
          ...(discounts?.answers.length ? { discounts: discounts.answers } : {}),
          ...(advanceTies.length
            ? {
                advances: advanceTies.map((tie) => ({
                  deduction: tie.deduction,
                  advance: tie.advance,
                  by: tie.by,
                  ...(tie.answer ? { answer: tie.answer } : {}),
                })),
              }
            : {}),
          ...(stock ? { stock: stock.details } : {}),
          ...(retail ? { retail: retail.details } : {}),
          ...(supplier
            ? {
                supplierStatus: {
                  date: supplier.date,
                  inactive: supplier.inactive,
                  evidenceId: supplier.evidenceId,
                  ...(supplier.inactive ? { clause: INACTIVE_CLAUSE } : {}),
                  ...(input.inactiveException ? { exception: input.inactiveException } : {}),
                  ...(supplier.cashVat ? { cashVat: true } : {}),
                },
              }
            : {}),
          ...(cash.party
            ? {
                vatOnCollection: {
                  party: cash.party,
                  clauses: [
                    cashVatClauses.chargeability,
                    ...(cash.party !== 'own' ? [cashVatClauses.supplier] : []),
                    ...(direction === 'purchase' && cash.party !== 'supplier'
                      ? [cashVatClauses.own]
                      : []),
                  ],
                },
              }
            : input.affiliated
              ? { vatOnCollection: { excluded: 'affiliated', clauses: [cashVatClauses.scope] } }
              : {}),
        },
      },
    };
    return { effect, issues };
  },
};

/** What a vehicle's answer decided for an invoice, as the explanation shows it. */
type VehicleDecision = {
  vehicle: string;
  use: 'business_only' | 'mixed';
  from: string;
  exception: string | null;
  deduction: 'full' | 'limited';
  questionId: string;
  answerId: string;
  evidence: string[];
};

/**
 * What a purchase's part deducts of its VAT: what the input says, else what the books know. A
 * company not registered for VAT deducts none (art. 297 alin. (4) gives the right to the taxable
 * person registered); a vehicle's cost what the person's answer about its use allows (art. 298);
 * any other the whole. A default is checked as a stated deduction is.
 */
export function deductionOf<Deduction extends string>(
  part: { deduction?: Deduction | undefined; vehicle?: string | undefined },
  loaded: Loaded,
  status: string | null,
  taxPoint: LocalDate,
): Deduction | 'full' | 'none' | 'limited' {
  if (part.deduction !== undefined) return part.deduction;
  if (status === 'non_vat') return 'none';
  const found = part.vehicle ? vehicleAnswer(loaded, normalizePlate(part.vehicle)) : null;
  return found && answerCovers(found.value, taxPoint) ? vehicleDeduction(found.value) : 'full';
}

/**
 * Codul fiscal art. 298 on a purchase: a part about a road vehicle (`vehicle`) deducts what the
 * person's answer about that vehicle allows, cited in the proposal's basis (`vehicle.use`): in
 * full when it is used only for the business, shown by its log, or the article does not limit it
 * (over 3,500 kg or 9 seats, alin. (2); the uses of alin. (3) lit. b)–f)); else the limited
 * share. Without an answer that speaks for the tax point, the question is asked (`VEHICLE_USE`);
 * a deduction the answer does not allow is refused (`VEHICLE_DEDUCTION`). A part deducting the
 * limited share, or on an account that suggests a vehicle, without naming one, is confirmed by
 * the reviewer (`VEHICLE_UNNAMED`). Parts deducting nothing (`none`, or no VAT) need no answer.
 */
function vehicleIssues(
  input: RecognitionInput,
  invoice: Invoice,
  parts: readonly { account: string; vat: string; deduction: string; vehicle?: string }[],
  categories: readonly { key: string; category: string }[],
  isAdvance: readonly boolean[],
  loaded: Loaded,
  taxPoint: LocalDate,
): { issues: Issue[]; decided: VehicleDecision[] } {
  const issues: Issue[] = [];
  const decided: VehicleDecision[] = [];
  const at = (index: number, field: string) =>
    input.allocations ? `allocations.${index}.${field}` : field;
  if (invoice.direction === 'sale') {
    parts.forEach((part, index) => {
      if (part.vehicle)
        issues.push(
          block(
            'VEHICLE',
            'Vehiculul se indică doar pe o achiziție (art. 298 din Codul fiscal).',
            at(index, 'vehicle'),
          ),
        );
    });
    return { issues, decided };
  }
  const lines = invoice.body.lines.map((line) => line.description);
  const named = new Map<string, number[]>();
  const unnamed = new Set<string>();
  parts.forEach((part, index) => {
    const deducts =
      part.deduction !== 'none' &&
      categories.find((item) => item.key === part.vat)?.category === 'S';
    if (part.vehicle !== undefined && isAdvance[index]) {
      issues.push(
        block(
          'VEHICLE',
          'Limitarea deducerii pentru vehicule nu este încă suportată pe avansuri: un avans se înregistrează fără vehicul, cu TVA dedusă integral.',
          at(index, 'vehicle'),
        ),
      );
      return;
    }
    if (!deducts || isAdvance[index]) return;
    if (part.vehicle === undefined) {
      if (part.deduction === 'limited' || suggestsVehicle(part.account, lines))
        unnamed.add(part.account);
      return;
    }
    const plate = normalizePlate(part.vehicle);
    named.set(plate, [...(named.get(plate) ?? []), index]);
  });
  if (unnamed.size)
    issues.push({
      ...warn(
        'VEHICLE_UNNAMED',
        `Achiziția pare să privească un vehicul rutier (contul ${[...unnamed].join(', ')} sau liniile facturii), ori deduce TVA limitat, fără să numească vehiculul. Indicați numărul lui de înmatriculare (vehicle), ca deducerea să urmeze răspunsul despre folosirea lui (art. 298 din Codul fiscal), sau confirmați deducerea aleasă.`,
      ),
      details: { accounts: [...unnamed], clauses: VEHICLE_CLAUSES },
    });
  for (const [plate, indexes] of named) {
    const found = vehicleAnswer(loaded, plate);
    if (!found || !answerCovers(found.value, taxPoint)) {
      issues.push(
        questionIssue(
          'VEHICLE_USE',
          found
            ? `Răspunsul despre vehiculul ${plate} privește folosirea lui de la ${found.value.from}, după data exigibilității facturii (${taxPoint}): proprietarul spune cum era folosit la acea dată, iar propunerea se revizuiește citând răspunsul.`
            : `Achiziția privește vehiculul ${plate}: TVA se deduce integral doar dacă vehiculul este folosit exclusiv în scopul activității economice, cu foaia de parcurs, sau dacă art. 298 nu îl limitează (peste 3.500 kg sau 9 locuri, agenți de vânzări, transport cu plată, închiriere, mărfuri); altfel 50%. Întrebați proprietarul (vehicle.use) și revizuiți propunerea citând răspunsul.`,
          {
            kind: 'vehicle.use',
            subject: vehicleSubject(plate),
            params: { documentId: invoice.record.id, date: taxPoint },
          },
          'block',
          at(indexes[0]!, 'vehicle'),
        ),
      );
      continue;
    }
    const allowed = vehicleDeduction(found.value);
    const answer = { questionId: found.record.questionId, answerId: found.record.answerId };
    for (const index of indexes)
      if (parts[index]!.deduction !== allowed)
        issues.push({
          ...block(
            'VEHICLE_DEDUCTION',
            `După răspunsul despre vehiculul ${plate} (${found.value.exception ? `exceptat de la limitare: ${found.value.exception}` : found.value.use === 'business_only' ? 'folosit exclusiv în scopul activității economice' : 'folosit și în alte scopuri'}, de la ${found.value.from}), TVA se deduce ${allowed === 'full' ? 'integral (deduction: full)' : 'limitat, în proporția de la art. 298 (deduction: limited)'}.`,
            at(index, 'deduction'),
          ),
          details: { vehicle: plate, allowed, ...answer, clauses: VEHICLE_CLAUSES },
        });
    decided.push({
      vehicle: plate,
      use: found.value.use,
      from: found.value.from,
      exception: found.value.exception ?? null,
      deduction: allowed,
      ...answer,
      evidence: [
        found.record.evidenceId,
        ...(found.value.logEvidenceId ? [found.value.logEvidenceId] : []),
        ...(found.value.exceptionEvidenceId ? [found.value.exceptionEvidenceId] : []),
      ],
    });
  }
  return { issues, decided };
}

/** The registered clauses of exempt operations and the pro-rata. */
const EXEMPT_CLAUSES = {
  reason: 'ANAF/Cod-fiscal-consolidat:art.319(20)(l)',
  option: 'ANAF/Cod-fiscal-consolidat:norme.art.292.pct.57-59',
  prorata: 'ANAF/Cod-fiscal-consolidat:art.300(1)-(7)',
  provisional: 'ANAF/Cod-fiscal-consolidat:art.300(8)-(14)',
};

/**
 * A sale's exempt category and its legal basis (Codul fiscal art. 292, 294–296, 297 alin. (4)):
 * the basis is stated, allows the category, and the invoice's exemption reason agrees with it
 * (its VATEX code, BT-121); a reason given only as text is confirmed by the reviewer, as is an
 * exemption the books cannot prove by themselves (an export, an intra-community supply). An
 * intra-community supply needs the customer's VAT code of another member state (art. 294 alin.
 * (2) lit. a)). A purchase carries its supplier's reason through and names no basis.
 */
function exemptionIssues(
  input: RecognitionInput,
  invoice: Invoice,
  categories: readonly { key: string; category: string; reason: string | null }[],
  loaded: Loaded,
): { issues: Issue[]; code?: string } {
  const issues: Issue[] = [];
  const exempt = categories.filter((item) => isExemptCategory(item.category));
  if (invoice.direction === 'purchase') {
    if (input.exemption)
      issues.push(
        block(
          'EXEMPTION',
          'Temeiul scutirii se indică pentru o vânzare; o achiziție scutită păstrează motivul scutirii înscris de furnizor.',
          'exemption',
        ),
      );
    if (input.optionEvidenceId)
      issues.push(
        block(
          'OPTION',
          'Notificarea opțiunii de taxare se indică pentru o vânzare.',
          'optionEvidenceId',
        ),
      );
    return { issues };
  }
  if (input.optionEvidenceId) {
    if (!loaded.evidence.has(input.optionEvidenceId))
      issues.push(
        block(
          'EVIDENCE',
          'Notificarea opțiunii de taxare nu este disponibilă.',
          'optionEvidenceId',
        ),
      );
    if (!categories.some((item) => item.category === 'S'))
      issues.push(
        block(
          'OPTION',
          'Opțiunea de taxare (art. 292 alin. (3) din Codul fiscal) se aplică unei facturi cu TVA (categoria S); fără ea, închirierea sau livrarea bunului imobil este scutită (E).',
          'optionEvidenceId',
        ),
      );
  }
  if (!exempt.length) {
    if (input.exemption)
      issues.push(block('EXEMPTION', 'Factura nu are o categorie scutită (E, K, G).', 'exemption'));
    return { issues };
  }
  if (exempt.length > 1)
    issues.push(
      block(
        'EXEMPTION',
        `Factura are mai multe categorii scutite (${exempt.map((item) => item.key).join(', ')}): fiecare temei de scutire se facturează separat.`,
        'exemption',
      ),
    );
  if (!input.exemption) {
    issues.push(
      block(
        'EXEMPTION_BASIS',
        `Indicați temeiul scutirii (exemption): ${exemptionBasisIds.map((id) => `${id}, ${exemptionBases[id].label}`).join('; ')}. Temeiul decide dreptul de deducere (art. 297 alin. (4) din Codul fiscal) și rândul decontului.`,
        'exemption',
      ),
    );
    return { issues };
  }
  const id: ExemptionBasisId = input.exemption;
  const basis = exemptionBases[id];
  for (const item of exempt) {
    if (!(basis.categories as readonly string[]).includes(item.category))
      issues.push(
        block(
          'EXEMPTION_CATEGORY',
          `Temeiul ${id} se facturează cu categoria ${basis.categories.join(' sau ')}, nu ${item.category}.`,
          'exemption',
        ),
      );
    const agrees = reasonAgrees(id, item.reason);
    if (agrees === 'missing')
      issues.push(
        block(
          'EXEMPTION_REASON',
          'Factura nu înscrie motivul scutirii (BT-120 sau codul VATEX, BT-121): factura pentru o operațiune scutită cuprinde temeiul legal al scutirii (art. 319 alin. (20) lit. l) din Codul fiscal). Corectați factura.',
        ),
      );
    else if (agrees === 'contradicts' || agrees === 'other')
      issues.push({
        ...block(
          'EXEMPTION_REASON',
          `Codul motivului scutirii din factură (${item.reason}) nu corespunde temeiului ${id} (${basis.label}).`,
          'exemption',
        ),
        details: { reason: item.reason, basis: id, clause: basis.clause },
      });
    else if (agrees === 'text')
      issues.push({
        ...warn(
          'EXEMPTION_TEXT',
          `Factura înscrie motivul scutirii ca text („${item.reason}”), nu ca cod VATEX: confirmați că el arată temeiul ${id} (${basis.label}).`,
        ),
        details: { reason: item.reason, basis: id, clause: basis.clause },
      });
  }
  const proof: string | undefined = 'proof' in basis ? basis.proof : undefined;
  if (proof)
    issues.push({
      ...warn('EXEMPTION_PROOF', `${proof} Confirmați că documentele există.`),
      details: { basis: id, clause: basis.clause },
    });
  const customer = invoice.body.customer;
  if (id === 'art.294(2)(a)') {
    const prefix = euVatPrefixes[customer.country];
    const code = customer.taxId.toUpperCase().replace(/\s+/g, '');
    if (!prefix || customer.country === 'RO' || !code.startsWith(prefix))
      issues.push(
        block(
          'EXEMPTION_CUSTOMER',
          `Livrarea intracomunitară este scutită doar către o persoană care îi comunică furnizorului un cod de TVA atribuit de alt stat membru (art. 294 alin. (2) lit. a) din Codul fiscal); clientul ${customer.name} are ${code || 'niciun cod'} (${customer.country}).`,
        ),
      );
  }
  if (id === 'art.297(4)(d)' && (customer.country === 'RO' || euVatPrefixes[customer.country]))
    issues.push({
      ...warn(
        'EXEMPTION_PROOF',
        `Clientul ${customer.name} este stabilit în Uniunea Europeană (${customer.country}): dreptul de deducere al art. 297 alin. (4) lit. d) din Codul fiscal se păstrează doar dacă operațiunea este în legătură directă cu bunuri exportate. Confirmați.`,
      ),
      details: { basis: id, clause: basis.clause },
    });
  return { issues, code: basis.code };
}

/**
 * The provisional pro-rata a purchase part for both kinds of operations deducts (`prorata`,
 * Codul fiscal art. 300 alin. (5), (11)): the company's `vat.prorata` fact of the tax point's
 * year, asked when none is recorded. A special pro-rata and the option of alin. (20) are not
 * computed; nor is a pro-rata under VAT on collection (norme pct. 79 alin. (18)–(20)). A
 * company with a recorded pro-rata confirms each purchase allocated directly (alin. (3)–(4)).
 */
function prorataOf(
  input: RecognitionInput,
  invoice: Invoice,
  parts: readonly { vat: string; deduction: string }[],
  categories: readonly { key: string; category: string }[],
  loaded: Loaded,
  taxPoint: LocalDate,
  cashParty: CashVatParty | undefined,
): { issues: Issue[]; percent?: number } {
  const issues: Issue[] = [];
  const path = input.allocations ? 'allocations' : 'deduction';
  const taxed = (part: { vat: string }) =>
    categories.find((item) => item.key === part.vat)?.category === 'S';
  const wanted = parts.some((part) => part.deduction === 'prorata');
  if (invoice.direction === 'sale') return { issues };
  const provisional = provisionalProrata(loaded.profile, taxPoint);
  if (!wanted) {
    // A mixed company: a purchase allocated directly is confirmed by the reviewer.
    if (
      provisional.found &&
      provisional.fact.kind === 'percent' &&
      parts.some((part) => taxed(part) && part.deduction !== 'prorata')
    )
      issues.push({
        ...warn(
          'PRORATA_DIRECT',
          `Compania aplică pro rata (${provisional.fact.percent}% pentru ${taxPoint.slice(0, 4)}): o achiziție dedusă integral este destinată exclusiv operațiunilor cu drept de deducere (art. 300 alin. (3) din Codul fiscal), una nededusă exclusiv celor fără drept de deducere (alin. (4)). Confirmați destinația sau înregistrați-o cu deduction: prorata.`,
        ),
        details: { percent: provisional.fact.percent, clauses: [EXEMPT_CLAUSES.prorata] },
      });
    return { issues };
  }
  if (!provisional.found) {
    issues.push(
      questionIssue(
        'PRORATA_MISSING',
        provisional.reason === 'earlier_year'
          ? `Pro rata provizorie se comunică pentru fiecare an (art. 300 alin. (9) din Codul fiscal): cea înregistrată este din ${provisional.from}. Înregistrați pro rata provizorie a anului ${taxPoint.slice(0, 4)} (vat.prorata).`
          : `Achiziția este destinată ambelor feluri de operațiuni: TVA se deduce pe bază de pro rata (art. 300 alin. (5) din Codul fiscal). Înregistrați pro rata provizorie a anului (vat.prorata), cu comunicarea ei către organul fiscal.`,
        {
          kind: 'profile.fact',
          subject: { kind: 'profile', id: `vat.prorata/${taxPoint.slice(0, 4)}` },
          params: { axis: 'vat.prorata', from: `${taxPoint.slice(0, 4)}-01-01` },
        },
        'block',
        path,
      ),
    );
    return { issues };
  }
  if (provisional.fact.kind === 'special')
    issues.push(
      block(
        'PRORATA_SPECIAL',
        'Pro rata specială aprobată sau impusă de Ministerul Finanțelor (art. 300 alin. (16)–(18) din Codul fiscal), pe sectoare de activitate sau pe operațiunile din decizie, nu este încă acoperită.',
        path,
      ),
    );
  if (provisional.fact.kind === 'opted_out')
    issues.push(
      block(
        'PRORATA_OPTED_OUT',
        'Compania a optat să nu deducă TVA aferentă achizițiilor destinate ambelor feluri de operațiuni (art. 300 alin. (20) din Codul fiscal): înregistrați achiziția cu deduction: none.',
        path,
      ),
    );
  if (cashParty !== undefined)
    issues.push(
      block(
        'PRORATA_CASH_VAT',
        'Deducerea pe bază de pro rata a unei achiziții în sistemul TVA la încasare (norme pct. 79 alin. (18)–(20)) nu este încă acoperită.',
        path,
      ),
    );
  parts.forEach((part, index) => {
    if (part.deduction === 'prorata' && !taxed(part))
      issues.push(
        block(
          'PRORATA',
          `Partea ${part.vat} nu are TVA de dedus pe bază de pro rata.`,
          input.allocations ? `allocations.${index}.deduction` : 'deduction',
        ),
      );
  });
  return provisional.fact.kind === 'percent'
    ? { issues, percent: provisional.fact.percent }
    : { issues };
}

/**
 * Whether an invoice falls under VAT on collection, and what to tell the reviewer about it. The
 * company's own system is read on the earlier of the issue date and the tax point: an invoice
 * issued before the supply stays in the system it was issued in (art. 282 alin. (7)). A sale
 * under the system defers its VAT unless the customer is affiliated (alin. (6) lit. d)); the
 * other exclusions of alin. (6) (reverse charge, exempt supplies, special regimes) are categories
 * this treatment refuses anyway. A purchase defers its deduction when the company applies the
 * system (art. 297 alin. (3)) or the supplier does (alin. (2)): by the invoice's mention or by
 * ANAF's register on the tax point, which governs even without the mention (norme pct. 67
 * alin. (6)).
 */
function cashVatOf(
  input: RecognitionInput,
  invoice: Invoice,
  loaded: Loaded,
  status: string | null,
  supplier: PartyStatus | undefined,
  advances: boolean[],
): { party: CashVatParty | undefined; issues: Issue[] } {
  const issues: Issue[] = [];
  const { body, direction } = invoice;
  const systemDate = date([body.issueDate, taxPointOf(body)].sort()[0]!);
  const own = profileAt(loaded, 'vat.cash', systemDate) === 'yes';
  if (own && status !== 'normal_vat')
    issues.push(
      block(
        'CASH_VAT_STATUS',
        'Profilul companiei indică TVA la încasare, dar nu și înregistrarea în scopuri de TVA: sistemul îl aplică doar persoanele înregistrate (art. 282 alin. (3^1) din Codul fiscal).',
      ),
    );
  const mention = body.vatOnCollection === true;
  let party: CashVatParty | undefined;
  if (direction === 'sale') {
    if (input.affiliated && !own)
      issues.push(
        block(
          'AFFILIATED',
          `Compania nu aplică TVA la încasare la ${systemDate}: beneficiarul afiliat nu schimbă exigibilitatea.`,
          'affiliated',
        ),
      );
    // Exempt supplies stay under the general rules (art. 282 alin. (6) lit. b)): an invoice
    // without taxed lines is not under the system.
    const taxed = body.taxes.some((tax) => tax.category === 'S');
    party = own && !input.affiliated && taxed ? 'own' : undefined;
    if (party && !mention)
      issues.push(
        warn(
          'CASH_VAT_MENTION',
          'Compania aplică TVA la încasare, iar factura nu are mențiunea „TVA la încasare” (art. 319 alin. (20) lit. p) din Codul fiscal, în comentariul BT-22): corectați factura.',
        ),
      );
    if (input.affiliated && own && mention)
      issues.push(
        warn(
          'CASH_VAT_MENTION',
          'Vânzarea către un beneficiar afiliat urmează regulile generale de exigibilitate (art. 282 alin. (6) lit. d) din Codul fiscal), dar factura are mențiunea „TVA la încasare”: corectați factura.',
        ),
      );
  } else {
    if (input.affiliated)
      issues.push(
        block(
          'AFFILIATED',
          'Beneficiarul afiliat (art. 282 alin. (6) lit. d) din Codul fiscal) se indică doar pentru o vânzare.',
          'affiliated',
        ),
      );
    const registered = supplier?.cashVat === true;
    if (mention && supplier && !registered)
      issues.push(
        warn(
          'CASH_VAT_SUPPLIER',
          `Factura are mențiunea „TVA la încasare”, dar furnizorul ${supplier.name} (CUI ${supplier.cui}) nu era în Registrul persoanelor care aplică sistemul TVA la încasare la ${supplier.date}: deducerea se amână după mențiune (art. 297 alin. (2) din Codul fiscal). Verificați registrul.`,
        ),
      );
    const supplierApplies = mention || registered;
    party = own
      ? supplierApplies
        ? 'own+supplier'
        : 'own'
      : supplierApplies
        ? 'supplier'
        : undefined;
  }
  if (party && body.currency !== LEDGER_CURRENCY)
    issues.push(
      block(
        'CASH_VAT_CURRENCY',
        'Facturile în valută în sistemul TVA la încasare nu sunt încă tratate.',
      ),
    );
  if (party && advances.some(Boolean))
    issues.push(
      block(
        'CASH_VAT_ADVANCE',
        'Avansurile facturate sau deduse în sistemul TVA la încasare nu sunt încă tratate.',
        input.allocations ? 'allocations' : 'account',
      ),
    );
  return { party, issues };
}

export const creditInput = z
  .object({
    documentId: z.uuid(),
    /** The invoice the note corrects; with several, the first. Without it, the engine takes the
     * booked invoice the note's reference names, when exactly one is, and asks otherwise. */
    originalDocumentId: z.uuid().optional(),
    /** The other invoices a note correcting several corrects: each line is booked against the
     * invoice the document ties it to. */
    otherOriginalDocumentIds: z.array(z.uuid()).min(1).max(19).optional(),
    /** The revenue or expense account the original invoice used, for every line. */
    account: z.string().regex(accountCodePattern).optional(),
    /** A purchase's: the original's deduction. Without it, it is read from the VAT the original
     * deducted (`originalDeduction`); stated, it may not take back more. `prorata` at the
     * provisional pro-rata of the credit note's tax point, in the original's year. */
    deduction: z.enum(['full', 'none', 'limited', 'prorata']).optional(),
    /** Instead of `account`: each VAT category of the credit note split over the accounts the
     * original used, as positive amounts in the credit note's currency (lei for one in lei), each
     * part with the original's deduction, stated only where it cannot be read from the original:
     * one that deducted the VAT of some of its parts and not of others. */
    allocations: z
      .array(
        z
          .object({
            account: z.string().regex(accountCodePattern),
            vat: z.string().regex(/^(S-\d{1,2}(\.\d{1,2})?|O|E|K|G)$/),
            amount: z.string().regex(/^(0|[1-9]\d{0,15})(\.\d{1,2})?$/),
            deduction: z.enum(['full', 'none', 'limited', 'prorata']).optional(),
            /** On a note correcting several invoices, the invoice this part corrects (its
             * document); its categories' amounts are those of the lines tied to it. */
            original: z.uuid().optional(),
          })
          .strict(),
      )
      .min(1)
      .max(50)
      .optional(),
    /** Goods the credit note moves in the stock register (G1): returned to the supplier, out of
     * the lots its invoice created (or a price corrected on goods still held, quantity 0); or
     * returned by the customer, back at the cost they left at. */
    stock: invoiceStockInput.optional(),
    /** Why the note was issued: `event`, one of art. 287's (a price reduction, a return, a
     * cancellation), whose VAT is of the note's own period (art. 282 alin. (9)); `error`, the
     * invoice was wrong from the start (art. 330 alin. (1) lit. b)), so the note corrects what its
     * period's return declared. It only matters once that return is filed. */
    cause: z.enum(['event', 'error']).optional(),
  })
  .strict()
  .refine((input) => (input.account === undefined) !== (input.allocations === undefined), {
    message: 'Indicați fie contul, fie repartizarea pe conturi (allocations).',
  });
export type CreditInput = z.infer<typeof creditInput>;

/** The clauses of a credit note in a currency: its VAT at its invoice's rate, its books at the
 * rate of its own date, its partner's item released at its carrying amount. */
export const CREDIT_FX_CLAUSES = {
  vat: 'ANAF/Cod-fiscal-consolidat:art.282(9)',
  books: 'OMFP1802/2014:pct.319',
  difference: 'OMFP1802/2014:pct.322',
} as const;

/** What decides whether a credit note is its own period's or corrects an earlier one. */
export const CREDIT_CAUSE_CLAUSES = [
  'ANAF/Cod-fiscal-consolidat:art.282(9)',
  'ANAF/Cod-fiscal-consolidat:art.287',
  'ANAF/Cod-fiscal-consolidat:art.323(3)',
  'ANAF/Cod-fiscal-consolidat:art.330(1),(2)',
];

export const creditCauseText = (invoice: string, declaredIn: string) =>
  `TVA a facturii ${invoice} este cuprinsă în decontul depus pentru ${periodName(declaredIn)}. Nota de credit este tratată ca o reducere de preț, un retur sau o anulare de după livrare (Codul fiscal, art. 287): TVA se ajustează în perioada notei, la rândurile obișnuite. Confirmați sau, dacă factura era greșită de la început (art. 330 alin. (1) lit. b)), alegeți corectarea unei erori: TVA trece atunci la rândurile de regularizări.`;

/** The credit note's tax point: its own date (art. 282 alin. (9)), or the one it states (BT-7),
 * even if it repeats the original supply's date (BT-72). */
export const creditTaxPoint = (body: Pick<InvoiceDocument, 'issueDate' | 'taxPointDate'>) =>
  date(body.taxPointDate ?? body.issueDate);

/** The rate one of the base operation's lines or entries recorded, as the kernel loaded it; else
 * the rules' rate of the base operation's date, under the recorded id and value (a BNR revision
 * since then leaves the base operation's rate as it was). */
function baseOperationRate(
  recorded: { rateId: string; rate: string } | undefined,
  loaded: Loaded,
  rules: RuleContext,
  currency: string,
  at: LocalDate,
  purpose: 'accounting' | 'vat',
): FxRate | Issue {
  const known = recorded
    ? (loaded.fxRates.get(currency) ?? []).find((rate) => rate.id === recorded.rateId)
    : undefined;
  if (known) return known;
  const selected = selectRate(loaded, rules, currency, at, purpose);
  return recorded && !('code' in selected)
    ? { ...selected, id: recorded.rateId, rate: recorded.rate }
    : selected;
}

/**
 * The rate an adjustment of an operation in a currency converts its VAT base and VAT at, by the
 * rules (`ro.fx.adjustment.vat`): the rate its base operation's base was determined at, as that
 * operation's VAT entries record it (Codul fiscal art. 282 alin. (9); norme pct. 25 alin. (2)),
 * else the VAT rate of its own tax point. `original` is the base operation: its tax point and the
 * tax entries it booked. The base operation's dates must be among the rates loaded.
 */
export function adjustmentVatRate(
  loaded: Loaded,
  rules: RuleContext,
  currency: string,
  taxPoint: LocalDate,
  original: { taxPoint: LocalDate; entries: readonly TaxEntrySpec[] },
): FxRate | Issue {
  const reading = rules.param<AdjustmentRate>(
    'ro.fx.adjustment.vat',
    'vat_chargeability_date',
    taxPoint,
  );
  if (reading === 'event') return selectRate(loaded, rules, currency, taxPoint, 'vat');
  return baseOperationRate(
    original.entries.find((entry) => entry.currency?.code === currency)?.currency,
    loaded,
    rules,
    currency,
    original.taxPoint,
    'vat',
  );
}

/**
 * The VAT in lei (BT-111) of a credit note in a currency, as `invoices.credit` expects it: its VAT
 * in the currency at the rate of `adjustmentVatRate`, the one its invoice's base was determined at
 * (Codul fiscal art. 282 alin. (9), norme pct. 25 alin. (2); `ro.fx.adjustment.vat`). `sales.issue`
 * writes it so on the credit notes the company issues. The loaded rates must cover the note's tax
 * point and its invoice's (`creditTaxPoint`, `taxPointOf`), and the invoice's tax entries be given.
 */
export function creditVatInLei(
  loaded: Loaded,
  rules: RuleContext,
  credit: { currency: string; taxPoint: LocalDate; taxMinor: bigint },
  original: { taxPoint: LocalDate; entries: readonly TaxEntrySpec[] },
): { bani: bigint; rate: FxRate } | Issue {
  const rate = adjustmentVatRate(loaded, rules, credit.currency, credit.taxPoint, original);
  if ('code' in rate) return rate;
  return {
    bani: convertMinor(credit.taxMinor, credit.currency, {
      rate: rate.rate,
      multiplier: rate.multiplier,
    }),
    rate,
  };
}

/**
 * The rates of a credit note in a currency. `accounting` is the accounting rate of its date, at
 * which a refund beyond what its invoice still holds opens (OMFP 1802/2014 pct. 319). `vat`
 * converts its VAT base and VAT (`adjustmentVatRate`): its invoice's. `books` converts its revenue
 * or expense (`ro.fx.adjustment.books`): the accounting rate of its date, or its invoice's, as the
 * invoice's receivable or payable line records it.
 */
function creditRates(
  credit: Invoice,
  original: Invoice,
  originEntry: PostedEntry | undefined,
  itemId: string,
  originalEntries: readonly TaxEntrySpec[],
  loaded: Loaded,
  rules: RuleContext,
): { accounting: FxRate; vat: FxRate; books: FxRate; vatReading: AdjustmentRate } | Issue {
  const currency = credit.body.currency;
  const accounting = selectRate(loaded, rules, currency, date(credit.body.issueDate), 'accounting');
  if ('code' in accounting) return accounting;
  const vat = adjustmentVatRate(loaded, rules, currency, creditTaxPoint(credit.body), {
    taxPoint: taxPointOf(original.body),
    entries: originalEntries,
  });
  if ('code' in vat) return vat;
  const booksReading = rules.param<AdjustmentRate>(
    'ro.fx.adjustment.books',
    'accounting_transaction_date',
    date(credit.body.issueDate),
  );
  const books =
    booksReading === 'event'
      ? accounting
      : baseOperationRate(
          originEntry?.lines.find((line) => line.openItem === itemId && line.currency)?.currency,
          loaded,
          rules,
          currency,
          date(original.body.issueDate),
          'accounting',
        );
  if ('code' in books) return books;
  const vatReading = rules.param<AdjustmentRate>(
    'ro.fx.adjustment.vat',
    'vat_chargeability_date',
    creditTaxPoint(credit.body),
  );
  return { accounting, vat, books, vatReading };
}

/**
 * Recognizes a credit note (381, or a negative 380) against its original invoice: the original
 * accounts and VAT rates are reversed for the credited amounts in the credit note's own period,
 * and the original receivable or payable is reduced. Each VAT category of the credit note must be
 * one of the original's; a credit note on several categories splits them over accounts as the
 * original did. The receivable or payable is reduced by what it still holds, never past zero; the
 * rest is a refund of the partner (`creditPartner`). An original under VAT on collection has its
 * deferral reduced first; what exceeds it adjusts the chargeable VAT on the credit note's date,
 * for the reviewer to confirm (art. 282 alin. (10), norme pct. 32 alin. (2) and (5)).
 *
 * A credit note in a currency is in its invoice's. Its VAT base and VAT are converted at the rate
 * of its invoice's base, as the invoice's VAT entries record it (art. 282 alin. (9), norme pct. 25
 * alin. (2)), its VAT in lei the amount it states (BT-111), compared with that rate; its revenue or
 * expense at the accounting rate of its own date (OMFP 1802/2014 pct. 319); the receivable or
 * payable leaves at its carrying amount (the invoice's rate, or the last month-end
 * revaluation's), and a refund opens in the currency at the credit note's rate: what that leaves
 * is a realized exchange difference, on 6651 or 7651 (pct. 322).
 */
export const creditRecognition: Treatment<CreditInput> = {
  id: 'invoices.credit',
  version: 1,
  description:
    'Notă de credit sau factură storno legată de factura inițială, cu cotele TVA ale acesteia.',
  input: creditInput,
  agent: true,
  summary:
    "Credit note or storno invoice linked to its original invoice, with the original's VAT rates.",
  toolset: 'inbox',
  subject: (input) => `document:${input.documentId}`,
  plan: (input) => {
    const originals = originalsOf(input);
    return {
      documents: [input.documentId, ...originals],
      openItems: originals.map((documentId) => ({ documentId, history: true })),
      profile: true,
      ...(input.stock ? { stock: invoiceStockQuery(input.stock) } : {}),
    };
  },
  // The originals' entries, for the VAT they still defer under VAT on collection and the rates a
  // credit note in a currency takes from them; and that note's rates: of its date and tax point,
  // and of its invoices' dates, for a rate the invoices' entries do not record.
  followUp(input, loaded) {
    const originals = originalsOf(input);
    const entries = [...loaded.openItems.values()]
      .filter((item) => item.documentId !== null && originals.includes(item.documentId))
      .flatMap((item) => item.history ?? []);
    const plan: ReadPlan = entries.length ? { entries: [...new Set(entries)] } : {};
    const credit = invoiceDocumentSchema.safeParse(loaded.documents.get(input.documentId)?.body);
    const dates = originals.flatMap((id) => {
      const original = invoiceDocumentSchema.safeParse(loaded.documents.get(id)?.body);
      return original.success ? [original.data.issueDate, taxPointOf(original.data)] : [];
    });
    if (
      credit.success &&
      credit.data.currency !== LEDGER_CURRENCY &&
      isSupportedCurrency(credit.data.currency)
    )
      plan.fx = [...new Set([credit.data.issueDate, creditTaxPoint(credit.data), ...dates])]
        .sort()
        .map((until) => ({ currency: credit.data.currency, until: date(until) }));
    return plan.entries || plan.fx ? plan : null;
  },
  evaluate: (input, loaded, rules) =>
    input.otherOriginalDocumentIds
      ? creditSeveral(input, loaded, rules)
      : creditOne(input, loaded, rules),
};

/** The invoices a credit note's input names: the original, then any others. */
const originalsOf = (
  input: Pick<CreditInput, 'originalDocumentId' | 'otherOriginalDocumentIds'>,
) => [
  ...(input.originalDocumentId ? [input.originalDocumentId] : []),
  ...(input.otherOriginalDocumentIds ?? []),
];
/** An input whose original neither the caller nor the note's reference gave (`invoices.credit`). */
const originalMissing = (): Evaluation => ({
  effect: null,
  issues: [
    block(
      'CREDIT_ORIGINAL',
      'Indicați factura inițială pe care o corectează nota de credit.',
      'originalDocumentId',
    ),
  ],
});
/** Whether a person, asked which invoice the note corrects, chose this one, in an answer the
 * proposal cites. */
const originalChosen = (loaded: Loaded, documentId: string, originalId: string) =>
  [...loaded.answers.values()].some(
    (answer) =>
      answer.kind === 'choice' &&
      answer.subject.kind === 'document' &&
      answer.subject.id === documentId &&
      (answer.value as { value?: unknown } | null)?.value === originalId,
  );

/** The clauses of what a credit note takes back of a purchase's deduction. */
const CREDIT_DEDUCTION_CLAUSES = [
  'ANAF/Cod-fiscal-consolidat:art.304',
  'ANAF/Cod-fiscal-consolidat:norme.art.304.pct.78',
];

/** What a purchase deducted of a category's VAT, as its tax entry holds it: one way for the whole
 * category; `split` when its parts deducted differently, which the entry does not tell apart; or
 * `unknown`, for an original without a tax entry of that category in the books. */
type OriginalDeduction = {
  kind: Deduction | 'split' | 'unknown';
  /** Of the original (`tax`, `deducted`), and what earlier credit notes left of them. */
  tax: bigint;
  deducted: bigint;
  left: { tax: bigint; deducted: bigint };
  /** The provisional pro-rata it deducted at. */
  percent: number;
  /** How many credit notes already reduced it, each rounded on its own. */
  notes: number;
};

/**
 * How the original deducted the VAT of the category `key` (its tax entry's), from the entry that
 * booked it (`origin`), and what the credit notes booked on it since have taken back
 * (`loaded.entries`, reversed ones left out). A company outside VAT on the original's tax point
 * deducted nothing, whether or not the entry is in the books. Half of the VAT deducted is the
 * limited share only on an original with one cost line per category: with more, a part deducted
 * in full beside one not deducted could add up to it.
 */
function originalDeduction(
  original: Invoice,
  origin: PostedEntry | undefined,
  key: string,
  loaded: Loaded,
  outside: boolean,
  limited: () => bigint,
): OriginalDeduction {
  const entry = origin?.taxEntries.find(
    (tax) => tax.documentId === original.record.id && tax.key === key && tax.direction === 'input',
  );
  if (!entry || !origin) {
    const none = { tax: 0n, deducted: 0n };
    return { kind: outside ? 'none' : 'unknown', ...none, left: none, percent: 0, notes: 0 };
  }
  const booked = [...loaded.entries.values()].flatMap((posted) =>
    posted.taxEntries.map((tax) => ({ tax, id: `${posted.id}:${tax.key}` })),
  );
  const reversed = new Set(
    booked.flatMap(({ tax }) =>
      tax.key.startsWith('reversal:') && tax.originTaxEntry ? [tax.originTaxEntry] : [],
    ),
  );
  const earlier = booked.filter(
    ({ tax, id }) =>
      tax.originTaxEntry === `${original.record.id}:${key}` &&
      !tax.key.startsWith('reversal:') &&
      !reversed.has(id),
  );
  const { taxBani: tax, deductibleBani: deducted } = entry;
  const costs = origin.lines.filter(
    (line) => line.side === 'D' && !line.openItem && !/^442[68]/.test(line.account),
  ).length;
  const kind = (): OriginalDeduction['kind'] => {
    if (deducted === tax) return 'full';
    if (deducted === 0n) return 'none';
    if (entry.attributes.prorata !== undefined)
      return BigInt(entry.attributes.prorataTax ?? '0') === tax ? 'prorata' : 'split';
    return costs === origin.taxEntries.length &&
      deducted === deductInvoiceVat(tax, 'limited', limited())
      ? 'limited'
      : 'split';
  };
  return {
    kind: kind(),
    tax,
    deducted,
    left: {
      tax: earlier.reduce((sum, item) => sum + item.tax.taxBani, tax),
      deducted: earlier.reduce((sum, item) => sum + item.tax.deductibleBani, deducted),
    },
    percent: Number(entry.attributes.prorata ?? 0),
    notes: earlier.length,
  };
}

/** `invoices.credit` against one invoice. */
function creditOne(input: CreditInput, loaded: Loaded, rules: RuleContext): Evaluation {
  if (!input.originalDocumentId) return originalMissing();
  const credit = invoiceOf(loaded, input.documentId, true);
  const original = invoiceOf(loaded, input.originalDocumentId, false);
  if ('code' in credit || 'code' in original)
    return {
      effect: null,
      issues: ['code' in credit ? credit : [], 'code' in original ? original : []].flat(),
    };
  const issues: Issue[] = [];
  // A note correcting several invoices books each line against its own: refused here, so no
  // line is booked against an invoice it does not correct.
  const named = referencedInvoices(credit.body);
  if (named.length > 1)
    issues.push(
      block(
        'CREDIT_SEVERAL',
        `Nota de credit corectează mai multe facturi (${listed(named)}): indicați-le pe toate (originalDocumentId și otherOriginalDocumentIds), pentru ca fiecare linie să fie înregistrată pe factura pe care o corectează.`,
        'otherOriginalDocumentIds',
      ),
    );
  if (
    input.allocations?.some(
      (part) => part.original !== undefined && part.original !== input.originalDocumentId,
    )
  )
    issues.push(
      block(
        'ALLOCATION',
        'O parte a repartizării indică altă factură decât cea corectată (original).',
        'allocations',
      ),
    );
  const currency = credit.body.currency;
  const foreign = currency !== LEDGER_CURRENCY;
  if (currency !== original.body.currency)
    issues.push(
      block(
        'CURRENCY',
        `Nota de credit este în ${currency}, iar factura inițială în ${original.body.currency}: ea corectează factura în moneda acesteia.`,
        'originalDocumentId',
      ),
    );
  else if (!isSupportedCurrency(currency))
    issues.push(block('CURRENCY', `Moneda ${currency} nu este acceptată.`));
  if (
    foreign &&
    (credit.body.vatCurrency !== LEDGER_CURRENCY || credit.body.vatAccountingTotal === undefined)
  )
    issues.push(
      block(
        'VAT_CURRENCY',
        'Nota de credit în valută trebuie să indice TVA în lei (BT-6, BT-111).',
      ),
    );
  if (issues.some((issue) => issue.code === 'CURRENCY')) return { effect: null, issues };
  if (credit.direction !== original.direction || credit.record.partyId !== original.record.partyId)
    issues.push(
      block(
        'ORIGINAL',
        'Factura inițială are alt partener sau altă direcție.',
        'originalDocumentId',
      ),
    );
  const referenced =
    credit.body.originalInvoiceNumber ?? credit.body.invoiceReferences?.[0]?.number ?? null;
  // The same number may be another year's invoice: the date the note states says which.
  const statedOn = credit.body.originalInvoiceDate;
  const sameNumber = referenced === original.body.number;
  if (!sameNumber || (statedOn !== undefined && statedOn !== original.body.issueDate))
    issues.push(
      originalChosen(loaded, input.documentId, input.originalDocumentId)
        ? {
            code: 'REFERENCE_ANSWERED',
            severity: 'ack',
            message: sameNumber
              ? `Documentul menționează factura ${original.body.number} din ${dayName(statedOn!)}, iar cea corectată este din ${dayName(original.body.issueDate)}: legătura se bazează pe răspunsul dat la întrebare.`
              : `Documentul nu menționează factura ${original.body.number}: legătura se bazează pe răspunsul dat la întrebare.`,
            path: 'originalDocumentId',
          }
        : block(
            'REFERENCE',
            sameNumber
              ? `Documentul menționează factura ${original.body.number} din ${dayName(statedOn!)}, iar cea indicată este din ${dayName(original.body.issueDate)}.`
              : 'Documentul nu face referire la factura inițială indicată.',
            'originalDocumentId',
          ),
    );
  // The credit note's VAT is chargeable on its own date, the event's (art. 282 alin. (9)), even
  // if it repeats the original supply's date (BT-72); its rates are the original's, read on the
  // original's tax point, and so is its exchange rate.
  const taxPoint = creditTaxPoint(credit.body);
  const ownPeriod = vatPeriodOf(loaded, taxPoint);
  const originalTaxPoint = taxPointOf(original.body);
  const originalVat = vatCategories(original, loaded, rules, originalTaxPoint);
  issues.push(...originalVat.issues);
  const originalKeys = originalVat.categories.map((item) => item.key);
  // Amounts in the credit note's currency (lei for one in lei).
  const minor = (value: string) => parseMoney(value, currency);
  const categories = credit.body.taxes.map((tax) => ({
    key: categoryKey(tax.category, tax.rate),
    category: tax.category,
    rate: tax.rate,
    minorBase: minor(tax.base),
    minorTax: minor(tax.tax),
  }));
  if (
    categories.some((item) => !originalKeys.includes(item.key)) ||
    new Set(categories.map((item) => item.key)).size !== categories.length
  )
    issues.push(
      block(
        'VAT_RATE',
        'Nota de credit păstrează categoriile și cotele TVA ale facturii inițiale.',
      ),
    );
  const stated = input.allocations ?? [
    ...categories.map((item) => ({
      account: input.account!,
      vat: item.key,
      amount: formatMoney(item.minorBase, currency),
      deduction: input.deduction,
    })),
  ];
  if (input.allocations)
    for (const item of categories) {
      const allocated = input.allocations
        .filter((part) => part.vat === item.key)
        .reduce((sum, part) => sum + minor(part.amount), 0n);
      if (
        allocated !== item.minorBase ||
        input.allocations.some((part) => !categories.some((c) => c.key === part.vat))
      )
        issues.push(
          block(
            'ALLOCATION',
            `Baza categoriei ${item.key} este ${formatMoney(item.minorBase, currency)} ${foreign ? currency : 'lei'}; repartizarea însumează ${formatMoney(allocated, currency)}.`,
            'allocations',
          ),
        );
    }
  const item = [...loaded.openItems.values()].find(
    (open) => open.documentId === original.record.id,
  );
  if (!item)
    issues.push(
      block('ORIGINAL_OPEN_ITEM', 'Factura inițială nu este contabilizată.', 'originalDocumentId'),
    );
  else if (item.currency !== currency)
    issues.push(
      block(
        'ORIGINAL_OPEN_ITEM',
        `Creanța sau datoria facturii inițiale este în ${item.currency}, nu în ${currency}.`,
        'originalDocumentId',
      ),
    );
  // An original under VAT on collection: what it still defers (art. 282 alin. (10)).
  const deferral = item ? deferredInvoice(item, loaded) : null;
  if (deferral && 'code' in deferral) issues.push(deferral);
  // The system takes no invoice in a currency (`CASH_VAT_CURRENCY` at recognition), so none of
  // their credit notes either.
  if (deferral && !('code' in deferral) && foreign)
    issues.push(
      block(
        'CASH_VAT_CURRENCY',
        'Facturile în valută în sistemul TVA la încasare nu sunt încă tratate, nici notele lor de credit.',
      ),
    );
  // The original's own tax entries, by key: an exempt category's code (its basis) is the
  // original's, and so is the rate its base was converted at.
  const originalEntries = new Map(
    [...loaded.entries.values()]
      .flatMap((entry) => entry.taxEntries)
      .filter((entry) => entry.documentId === original.record.id)
      .map((entry) => [entry.key, entry]),
  );
  const rates =
    foreign && item && !issues.some((issue) => issue.severity === 'block')
      ? creditRates(
          credit,
          original,
          loaded.entries.get(item.originEntryId),
          item.id,
          [...originalEntries.values()],
          loaded,
          rules,
        )
      : null;
  if (rates && 'code' in rates) issues.push(rates);
  if (issues.some((issue) => issue.severity === 'block')) return { effect: null, issues };
  const fx = rates && !('code' in rates) ? rates : null;
  const deferring = deferral && !('code' in deferral) ? deferral : null;

  const purchase = credit.direction === 'purchase';
  // What the original deducted of each category's VAT: a credit note takes back only that (art.
  // 304 alin. (1) lit. b); norme pct. 78 alin. (5) lit. a)).
  const limitedOnce = () => limitedVatShare(rules, originalTaxPoint);
  const deductions = categories.map((category) =>
    purchase && category.category === 'S' && category.minorTax !== 0n
      ? originalDeduction(
          original,
          loaded.entries.get(item!.originEntryId),
          originalKeys.length === 1 ? 'vat' : `vat:${category.key}`,
          loaded,
          originalVat.status === 'non_vat',
          limitedOnce,
        )
      : null,
  );
  const parts = stated.map((part) => {
    const kind = deductions[categories.findIndex((category) => category.key === part.vat)]?.kind;
    const read = kind === 'split' || kind === 'unknown' ? undefined : kind;
    return { ...part, deduction: part.deduction ?? read ?? ('full' as const) };
  });
  categories.forEach((category, c) => {
    const found = deductions[c];
    if (
      (found?.kind === 'split' || found?.kind === 'unknown') &&
      stated.some((part) => part.vat === category.key && part.deduction === undefined)
    )
      issues.push({
        ...block(
          'CREDIT_DEDUCTION',
          found.kind === 'split'
            ? `Din TVA pe cota de ${category.rate}% a facturii ${original.body.number}, ${formatMoney(found.tax, LEDGER_CURRENCY)} lei, s-au dedus ${formatMoney(found.deducted, LEDGER_CURRENCY)} lei, diferit pe părțile ei: indicați pentru fiecare parte a notei de credit deducerea pe care a avut-o partea corectată.`
            : `TVA dedusă la factura ${original.body.number} nu este în registre: indicați cum a fost dedusă: integral, deloc, în proporție de 50% sau pe bază de pro rata.`,
          input.allocations ? 'allocations' : 'deduction',
        ),
        details: { clauses: CREDIT_DEDUCTION_CLAUSES },
      });
  });
  // A discount granted after the invoice has its own account, 609 or 709, unless it corrects the
  // cost of goods still held (OMFP 1802/2014 pct. 76): the note's words suggest one, a person
  // decides. 609 also enters a microenterprise's tax base (art. 53 alin. (2) lit. a)).
  const onPrice = stated.filter((part) => !/^(3|609|709|667|767|475|758)/.test(part.account));
  if (onPrice.length && readsAsRebate(credit.body))
    issues.push({
      ...warn(
        'DISCOUNT_ACCOUNT',
        purchase
          ? `Nota de credit ${credit.body.number} pare să acorde o reducere comercială ulterioară facturării. Pentru servicii și pentru bunuri care nu mai sunt în gestiune, reducerea se înregistrează în contul 609, iar pentru stocurile aflate încă în gestiune scade costul lor (OMFP 1802/2014 pct. 76). Confirmați contul ${listed([...new Set(onPrice.map((part) => part.account))])} doar dacă nota corectează prețul sau cantitatea facturată.`
          : `Nota de credit ${credit.body.number} pare să acorde o reducere comercială ulterioară facturării, care se înregistrează în contul 709 (OMFP 1802/2014 pct. 76). Confirmați contul ${listed([...new Set(onPrice.map((part) => part.account))])} doar dacă nota corectează prețul sau cantitatea facturată.`,
      ),
      details: { clauses: [DISCOUNT_CLAUSES[0]!] },
    });
  if (issues.some((issue) => issue.severity === 'block')) return { effect: null, issues };
  const partyId = credit.record.partyId!;
  const quote = (rate: FxRate) => ({ rate: rate.rate, multiplier: rate.multiplier });
  const grossMinor = minor(credit.body.totals.gross);
  // In lei: each part's net at the books' rate; each category's base at the VAT rate and its
  // VAT as the credit note states it in lei (BT-111), split in proportion to its own amounts.
  const partMinor = parts.map((part) => minor(part.amount));
  let netBani: bigint;
  let categoryBase: bigint[];
  let categoryTax: bigint[];
  if (fx) {
    netBani = convertMinor(minor(credit.body.totals.net), currency, quote(fx.books));
    const tax = ron(credit.body.vatAccountingTotal!);
    const expected = convertMinor(minor(credit.body.totals.tax), currency, quote(fx.vat));
    if (tax !== expected)
      issues.push({
        ...warn(
          'VAT_FX',
          fx.vatReading === 'base_operation'
            ? `TVA în lei din nota de credit (${formatMoney(tax, LEDGER_CURRENCY)}) diferă de TVA la cursul ${fx.vat.rate} din ${fx.vat.date} cu care s-a determinat baza facturii ${original.body.number} (${formatMoney(expected, LEDGER_CURRENCY)}): ajustarea bazei de impozitare se face la cursul operațiunii de bază (art. 282 alin. (9) din Codul fiscal, norme pct. 25 alin. (2)). Confirmați suma.`
            : `TVA în lei din nota de credit (${formatMoney(tax, LEDGER_CURRENCY)}) diferă de TVA la cursul BNR ${fx.vat.rate} din ${fx.vat.date}, al datei notei (${formatMoney(expected, LEDGER_CURRENCY)}). Confirmați suma.`,
        ),
        details: { rate: fx.vat.rate, rateId: fx.vat.id, clause: CREDIT_FX_CLAUSES.vat },
      });
    categoryBase = share(
      convertMinor(minor(credit.body.totals.net), currency, quote(fx.vat)),
      categories.map((category) => category.minorBase),
    );
    categoryTax = share(
      tax,
      categories.map((category) => category.minorTax),
    );
  } else {
    netBani = partMinor.reduce((sum, value) => sum + value, 0n);
    categoryBase = categories.map((category) => category.minorBase);
    categoryTax = categories.map((category) => category.minorTax);
  }
  const partNet = fx ? share(netBani, partMinor) : partMinor;
  const gross = fx
    ? netBani + categoryTax.reduce((sum, value) => sum + value, 0n)
    : ron(credit.body.totals.gross);
  // Each category's VAT split over its parts; a part reverses the deduction it had.
  const partTax = parts.map(() => 0n);
  const partTaxMinor = parts.map(() => 0n);
  categories.forEach((category, c) => {
    const members = parts.flatMap((part, p) => (part.vat === category.key ? [p] : []));
    const weights = members.map((p) => partMinor[p]!);
    share(categoryTax[c]!, weights).forEach((value, i) => (partTax[members[i]!] = value));
    share(category.minorTax, weights).forEach((value, i) => (partTaxMinor[members[i]!] = value));
  });
  const limited =
    purchase && parts.some((part) => part.deduction === 'limited')
      ? limitedVatShare(rules, originalTaxPoint)
      : 0n;
  // A credit note on a purchase for both kinds of operations reverses its deduction at the
  // provisional pro-rata of its own tax point, in the original's year; across years the
  // definitive pro-rata of the original's year would apply, which is not covered.
  let percent = 0;
  if (purchase && parts.some((part) => part.deduction === 'prorata')) {
    const provisional = provisionalProrata(loaded.profile, taxPoint);
    if (taxPoint.slice(0, 4) !== originalTaxPoint.slice(0, 4))
      return {
        effect: null,
        issues: [
          block(
            'PRORATA_CREDIT_YEAR',
            `Nota de credit (${taxPoint}) ajustează o achiziție din ${originalTaxPoint.slice(0, 4)} dedusă pe bază de pro rata: regularizarea cu pro rata definitivă a acelui an nu este încă acoperită.`,
          ),
        ],
      };
    if (!provisional.found || provisional.fact.kind !== 'percent')
      return {
        effect: null,
        issues: [
          block(
            'PRORATA_MISSING',
            'Pro rata provizorie a anului nu este înregistrată (vat.prorata) sau nu este un procent.',
          ),
        ],
      };
    percent = provisional.fact.percent;
  }
  const portion = (amount: bigint, part: (typeof parts)[number]) =>
    purchase ? deductInvoiceVat(amount, part.deduction, limited, percent) : 0n;
  const deducted = parts.map((part, p) => portion(partTax[p]!, part));
  // Each category's deduction taken back, against what the original deducted: at its own share
  // when it deducted one way, and never past what earlier credit notes left. Notes on parts of an
  // invoice round each on its own: the bani over go off the largest part, and the note that takes
  // the last of the VAT takes the last of the deduction.
  for (const [c, category] of categories.entries()) {
    const found = deductions[c];
    if (!found || found.kind === 'unknown') continue;
    const { kind, left } = found;
    const members = parts.flatMap((part, p) => (part.vat === category.key ? [p] : []));
    const taken = members.reduce((sum, p) => sum + deducted[p]!, 0n);
    const total = members.reduce((sum, p) => sum + partTax[p]!, 0n);
    const half = kind === 'limited' ? limitedOnce() : 0n;
    const own =
      kind === 'split'
        ? null
        : members.reduce(
            (sum, p) => sum + deductInvoiceVat(partTax[p]!, kind, half, found.percent),
            0n,
          );
    // A note in a currency states its VAT in lei itself: only the share is compared.
    const limits = [...(own === null ? [] : [own]), ...(foreign ? [] : [left.deducted])];
    const most = limits.reduce<bigint | null>(
      (least, value) => (least === null || value < least ? value : least),
      null,
    );
    const slack = BigInt(members.length + found.notes);
    if (taken !== 0n && most !== null && taken > most + slack) {
      issues.push({
        ...block(
          'CREDIT_DEDUCTION',
          `Nota de credit ar scoate din deducere ${formatMoney(taken, LEDGER_CURRENCY)} lei pe cota de ${category.rate}%, mai mult decât s-a dedus pentru partea corectată a facturii ${original.body.number}: cel mult ${formatMoney(most < 0n ? 0n : most, LEDGER_CURRENCY)} lei. Se ajustează doar TVA dedusă (art. 304 alin. (1) lit. b) din Codul fiscal, norme pct. 78 alin. (5) lit. a)); restul reduce cheltuiala.`,
          input.allocations ? 'allocations' : 'deduction',
        ),
        details: {
          tax: formatMoney(found.tax, LEDGER_CURRENCY),
          deducted: formatMoney(found.deducted, LEDGER_CURRENCY),
          left: formatMoney(left.deducted, LEDGER_CURRENCY),
          clauses: CREDIT_DEDUCTION_CLAUSES,
        },
      });
      continue;
    }
    // The least it must take back: its share or, of a split original, what the VAT it did not
    // deduct cannot cover.
    const least = own ?? (foreign ? 0n : total - (left.tax - left.deducted));
    if (taken + slack < least)
      issues.push({
        ...warn(
          'CREDIT_DEDUCTION_LESS',
          `Nota de credit scoate din deducere ${formatMoney(taken, LEDGER_CURRENCY)} lei pe cota de ${category.rate}%, deși pentru partea corectată a facturii ${original.body.number} s-au dedus ${formatMoney(least, LEDGER_CURRENCY)} lei. Confirmați că diferența a fost deja ajustată.`,
        ),
        details: { clauses: CREDIT_DEDUCTION_CLAUSES },
      });
    else if (!foreign && taken !== 0n) {
      const target = total === left.tax || taken > left.deducted ? left.deducted : taken;
      const difference = target - taken;
      if (difference !== 0n && difference <= slack && -difference <= slack) {
        const largest = members.reduce((a, b) => (deducted[b]! > deducted[a]! ? b : a));
        deducted[largest] = deducted[largest]! + difference;
      }
    }
  }
  if (issues.some((issue) => issue.severity === 'block')) return { effect: null, issues };
  const deductedMinor = parts.map((part, p) => portion(partTaxMinor[p]!, part));
  // A line of a credit note in a currency records its currency amount (negative, as its lei)
  // and the rate it was converted at.
  const line = (spec: LineSpec, amount: bigint, rate: FxRate | undefined): LineSpec =>
    fx && rate && amount !== 0n
      ? {
          ...spec,
          currency: {
            code: currency,
            minor: spec.bani < 0n ? -amount : amount,
            rateId: rate.id,
            rate: rate.rate,
          },
        }
      : spec;
  // Red storno: the original sides with negative amounts, so turnover stays correct. The
  // original's receivable or payable is reduced by what it still holds; beyond it (the invoice
  // collected or paid already), the customer is owed a refund (462) or the supplier owes one
  // (461), to pay back, collect or offset.
  const lines: LineSpec[] = [];
  const taxEntries: TaxEntrySpec[] = [];
  const partner = creditPartner({
    item: item!,
    loaded,
    purchase,
    bani: gross,
    minor: grossMinor,
    ...(fx ? { rate: fx.accounting } : {}),
    partyId,
  });
  const amountOf = (lei: bigint, inCurrency: bigint) =>
    foreign
      ? `${formatMoney(inCurrency, currency)} ${currency}`
      : `${formatMoney(lei, LEDGER_CURRENCY)} lei`;
  if (partner.refund)
    issues.push(
      warn(
        'CREDIT_REFUND',
        `Factura ${original.body.number} mai are deschiși ${amountOf(gross - partner.refund.bani, grossMinor - partner.refund.minor)}: restul notei de credit, ${amountOf(partner.refund.bani, partner.refund.minor)}, ${purchase ? 'îl datorează furnizorul (461 „Debitori diverși”)' : 'se datorează clientului (462 „Creditori diverși”)'}, de restituit sau de compensat (OMFP nr. 1.802/2014, funcțiunile conturilor ${purchase ? '461' : '462'}). Confirmați.`,
      ),
    );
  if (!purchase) lines.push(...partner.lines);
  const partLines: number[] = [];
  parts.forEach((part, p) => {
    partLines[p] = lines.length;
    const kept = purchase ? partTax[p]! - deducted[p]! : 0n;
    const keptMinor = purchase ? partTaxMinor[p]! - deductedMinor[p]! : 0n;
    lines.push(
      line(
        { account: part.account, side: purchase ? 'D' : 'C', bani: -(partNet[p]! + kept) },
        partMinor[p]! + keptMinor,
        fx?.books,
      ),
    );
  });
  const cashVat: { code: string; deferred: string; chargeable: string }[] = [];
  for (const [c, category] of categories.entries()) {
    const exempt = isExemptCategory(category.category);
    const outside = purchase && category.category === 'O';
    if (categoryTax[c] === 0n && !exempt && !outside) continue;
    const members = parts.flatMap((part, p) => (part.vat === category.key ? [p] : []));
    const deductedTax = members.reduce((sum, p) => sum + deducted[p]!, 0n);
    const deductedTaxMinor = members.reduce((sum, p) => sum + deductedMinor[p]!, 0n);
    const ledger = purchase ? deductedTax : categoryTax[c]!;
    const ledgerMinor = purchase ? deductedTaxMinor : category.minorTax;
    const originKey = originalKeys.length === 1 ? 'vat' : `vat:${category.key}`;
    const origin = originalEntries.get(originKey);
    const originCode = origin?.code;
    // Never before the VAT it corrects is declared: a note of October on an invoice deducted in
    // November is of November too, on the same row of the return.
    const taxPeriod = correctionPeriod(ownPeriod, origin?.taxPeriod);
    const heldOn = taxPeriod === ownPeriod ? undefined : origin?.attributes.heldOn;
    // A purchase outside the scope of VAT reduces its base where the original recorded one.
    if (outside && originCode !== 'O') continue;
    if (exempt && !originCode)
      return {
        effect: null,
        issues: [
          ...issues,
          block(
            'ORIGINAL_TAX_ENTRY',
            `Factura inițială nu are înregistrarea categoriei scutite ${category.key}.`,
            'originalDocumentId',
          ),
        ],
      };
    const code = exempt ? originCode! : category.category === 'S' ? `S-${category.rate}` : 'O';
    const mixed = members.filter((p) => parts[p]!.deduction === 'prorata');
    const mixedAttributes: Record<string, string> =
      purchase && mixed.length
        ? {
            prorata: String(percent),
            prorataTax: String(-mixed.reduce((sum, p) => sum + partTax[p]!, 0n)),
            prorataDeducted: String(-mixed.reduce((sum, p) => sum + deducted[p]!, 0n)),
          }
        : {};
    const key = categories.length === 1 ? 'vat' : `vat:${category.key}`;
    // Booked on `account` with the reduction `amounts` (positive), as a red storno; in a
    // currency, with its amounts in the currency at the VAT rate.
    const book = (
      account: string,
      amounts: CashVatAmounts,
      extra: Partial<TaxEntrySpec> = {},
    ): TaxEntrySpec => {
      if (amounts.ledger !== 0n)
        lines.push(
          line(
            { account, side: purchase ? 'D' : 'C', bani: -amounts.ledger },
            ledgerMinor,
            fx?.vat,
          ),
        );
      const entry = vatEntry(
        credit,
        {
          baseBani: -amounts.base,
          taxBani: -amounts.tax,
          deductibleBani: -amounts.deductible,
          ledgerBani: -amounts.ledger,
          taxPoint,
          taxPeriod,
          ...(amounts.ledger !== 0n ? { line: lines.length - 1 } : {}),
          originTaxEntry: `${original.record.id}:${originKey}`,
          ...(fx
            ? {
                currency: {
                  code: currency,
                  baseMinor: -category.minorBase,
                  taxMinor: -category.minorTax,
                  rateId: fx.vat.id,
                  rate: fx.vat.rate,
                },
              }
            : {}),
          ...extra,
        },
        code,
      );
      return {
        ...entry,
        key,
        attributes: {
          ...entry.attributes,
          ...mixedAttributes,
          ...(exempt || outside ? { category: category.category } : {}),
          ...(heldOn ? { heldOn } : {}),
          ...(input.cause === 'error' && origin?.taxPeriod && origin.exigibility !== null
            ? { correctsTaxPeriod: ownVatPeriod(origin) ?? origin.taxPeriod }
            : {}),
          // Capital goods returned, which the pro-rata leaves out as it left out their sale.
          ...(origin?.attributes.assets ? { assets: origin.attributes.assets } : {}),
        },
      };
    };
    const reduction = {
      base: categoryBase[c]!,
      tax: categoryTax[c]!,
      deductible: deductedTax,
      ledger,
    };
    const deferredCategory = deferring?.categories.find((item) => item.origin.code === code);
    if (!deferredCategory) {
      const entry = book(purchase ? '4426' : '4427', reduction);
      // A category of a deferred invoice that was not deferred still belongs to the invoice:
      // the credit note is a correction of it, not a settlement.
      taxEntries.push(
        deferring
          ? {
              ...entry,
              attributes: {
                ...entry.attributes,
                cashVat: deferring.categories[0]!.origin.attributes.cashVat!,
                invoice: original.record.id,
              },
            }
          : entry,
      );
      continue;
    }
    // Under VAT on collection the credit note takes its VAT off the original's deferral
    // first; what exceeds it adjusts the VAT already chargeable (art. 282 alin. (10)).
    const split = creditSplit(deferredCategory, reduction, gross === deferring!.balance);
    const attributes = {
      cashVat: deferredCategory.origin.attributes.cashVat!,
      invoice: original.record.id,
    };
    const deferredEntry = book('4428', split.deferred, { exigibility: null });
    taxEntries.push({
      ...deferredEntry,
      attributes: { ...deferredEntry.attributes, ...attributes },
    });
    if (!isZeroAmounts(split.chargeable)) {
      const chargeable = book(purchase ? '4426' : '4427', split.chargeable);
      taxEntries.push({
        ...chargeable,
        key: `${key}:chargeable`,
        attributes: { ...chargeable.attributes, ...attributes },
      });
    }
    cashVat.push({
      code,
      deferred: formatMoney(split.deferred.tax, LEDGER_CURRENCY),
      chargeable: formatMoney(split.chargeable.tax, LEDGER_CURRENCY),
    });
    if (split.chargeable.tax !== 0n)
      issues.push(
        split.chargeable.tax > 0n
          ? warn(
              'CASH_VAT_CREDIT',
              `TVA a notei de credit pe cota ${code} depășește cu ${formatMoney(split.chargeable.tax, LEDGER_CURRENCY)} lei TVA neexigibilă rămasă a facturii ${original.body.number}: diferența reduce TVA ${purchase ? 'dedusă' : 'colectată'} la data notei (art. 282 alin. (10) lit. a) pct. 2 din Codul fiscal). Dacă ajustarea este pentru falimentul beneficiarului (art. 287 lit. d)), se anulează doar TVA neexigibilă: confirmați.`,
            )
          : warn(
              'CASH_VAT_CREDIT',
              `Nota de credit stinge factura ${original.body.number}, iar ${formatMoney(-split.chargeable.tax, LEDGER_CURRENCY)} lei din TVA neexigibilă pe cota ${code} nu sunt acoperiți de ea: devin ${purchase ? 'deductibili' : 'exigibili'} la data notei. Confirmați.`,
            ),
      );
  }
  // The original's VAT is in a filed return: a note for an event of art. 287 is declared as the
  // note's own period's, one that corrects an error on the regularization rows. The note rarely
  // says which, so its approver does.
  const declared = [...originalEntries.values()].find(
    (entry) =>
      entry.exigibility !== null && entry.taxPeriod && loaded.vatFiled?.has(entry.taxPeriod),
  );
  if (declared && input.cause === undefined && !loaded.vatFiled?.has(ownPeriod))
    issues.push({
      ...warn('CREDIT_CAUSE', creditCauseText(original.body.number, declared.taxPeriod!)),
      path: 'cause',
      details: { taxPeriod: declared.taxPeriod, clauses: CREDIT_CAUSE_CLAUSES },
    });
  if (purchase) lines.push(...partner.lines);
  // The goods it moves in the stock register (G1): back to the supplier, or from the customer.
  // In a currency they move in lei at cost, not at a rate: from the customer at what the sale
  // took them out at, to the supplier at what its invoice's receipt brought them in at, which
  // the stock parts' lines then hold (`shift`).
  let stock: StockResult | null = null;
  let shift = 0n;
  if (input.stock) {
    const invoiceLines: StockInvoiceLine[] = credit.body.lines.map((row) => ({
      id: row.id,
      key: categoryKey(row.vatCategory, row.vatRate),
      net: parseMoney(row.net.replace(/^-/, ''), LEDGER_CURRENCY),
    }));
    const originEntry = loaded.entries.get(item!.originEntryId);
    const creditDate = date(credit.body.issueDate);
    if (
      (!purchase || foreign) &&
      (!originEntry || (!purchase && returnFromPriorYear(loaded, originEntry, creditDate)))
    )
      stock = {
        issues: [
          block(
            originEntry ? 'STOCK_RETURN_PRIOR_YEAR' : 'STOCK_RETURN_ORIGINAL',
            originEntry
              ? 'Returul unei vânzări din exercițiul precedent se corectează la data bilanțului prin 418 și 408 (OMFP 1802/2014 pct. 330), ceea ce gestiunea nu acoperă.'
              : `Înregistrarea ${purchase ? 'achiziției' : 'vânzării'} inițiale nu este disponibilă.`,
            'stock',
          ),
        ],
        openItems: [],
        book: null,
        details: null,
      };
    else if (purchase) {
      const returned = returnInvoiceStock({
        stock: input.stock,
        loaded,
        rules,
        date: creditDate,
        invoiceLines,
        parts: parts.map((part, p) => ({
          account: part.account,
          vat: part.vat,
          line: partLines[p],
        })),
        lines,
        originEntryId: item!.originEntryId,
        ...(fx ? { atCost: originEntry! } : {}),
      });
      stock = returned;
      shift = returned.shift;
    } else
      stock = issueInvoiceStock({
        stock: input.stock,
        loaded,
        rules,
        date: creditDate,
        invoiceLines,
        lines,
        original: originEntry!,
      });
    issues.push(...stock.issues);
  }
  // In a currency, the partner's item leaves at its carrying amount and the refund opens at
  // the credit note's rate, while its other lines are at the books' and the VAT rate, and its
  // goods at cost: what the partner's lines release beyond them is a realized exchange
  // difference (OMFP 1802/2014 pct. 322), a loss when a sale gives up more than it reverses, a
  // gain when a purchase is relieved of more.
  const difference = partner.excess + shift;
  if (difference !== 0n) {
    const loss = purchase ? difference < 0n : difference > 0n;
    lines.push({
      account: loss ? '6651' : '7651',
      side: loss ? 'D' : 'C',
      bani: difference < 0n ? -difference : difference,
      memo: 'Diferență de curs realizată',
    });
  }
  const effect: Effect = {
    schema: 'effect@1',
    date: date(credit.body.issueDate),
    journalClass: 'general',
    journalCode: credit.direction === 'sale' ? 'VANZARI' : 'CUMPARARI',
    description: `Notă de credit ${credit.body.number} pentru ${original.body.number}`,
    lines,
    openItems: partner.openItems,
    taxEntries,
    schedules: [],
    ...(stock?.book ? stock.book.effectPart() : {}),
    explanation: {
      summary: fx
        ? `${credit.body.number} reduce ${original.body.number} cu ${credit.body.totals.gross} ${currency}, la cota inițială: ${purchase ? 'cheltuiala' : 'venitul'} la cursul ${fx.books.rate} (${fx.books.date}), TVA ${formatMoney(
            categoryTax.reduce((sum, value) => sum + value, 0n),
            LEDGER_CURRENCY,
          )} lei la cursul ${fx.vat.rate}${fx.vatReading === 'base_operation' ? ' al facturii inițiale (art. 282 alin. (9))' : ''}, ${purchase ? 'datoria' : 'creanța'} la valoarea ei contabilă.`
        : `${credit.body.number} reduce ${original.body.number} cu ${credit.body.totals.gross} lei, la cota inițială.`,
      details: {
        originalDocumentId: original.record.id,
        taxPoint,
        ...(fx
          ? {
              fx: {
                currency,
                books: { rate: fx.books.rate, rateId: fx.books.id },
                vat: { rate: fx.vat.rate, rateId: fx.vat.id },
                accounting: { rate: fx.accounting.rate, rateId: fx.accounting.id },
                difference: formatMoney(difference, LEDGER_CURRENCY),
                clauses: [
                  CREDIT_FX_CLAUSES.vat,
                  CREDIT_FX_CLAUSES.books,
                  CREDIT_FX_CLAUSES.difference,
                ],
              },
            }
          : {}),
        ...(partner.refund
          ? {
              refund: {
                account: partner.refund.account,
                amount: formatMoney(partner.refund.bani, LEDGER_CURRENCY),
                ...(foreign
                  ? { currency, currencyAmount: formatMoney(partner.refund.minor, currency) }
                  : {}),
              },
            }
          : {}),
        ...(stock ? { stock: stock.details } : {}),
        ...(cashVat.length
          ? { vatOnCollection: { categories: cashVat, clause: cashVatClauses.corrections } }
          : {}),
      },
    },
  };
  return { effect, issues };
}

/**
 * `invoices.credit` for a note that corrects several invoices: each line tied to the invoice it
 * corrects (`tieCreditLines`), then each invoice's lines booked against it as a note of their own
 * would be, and the results put together in one entry. Each part's base in a category is the sum
 * of its lines; the category's VAT, checked against its base and rate, is split over the invoices
 * in proportion to their bases, so the parts add up to the document exactly. In lei only, without
 * goods and without allowances or charges on the note.
 */
function creditSeveral(input: CreditInput, loaded: Loaded, rules: RuleContext): Evaluation {
  if (!input.originalDocumentId) return originalMissing();
  const ids = originalsOf(input);
  const credit = invoiceOf(loaded, input.documentId, true);
  const found = ids.map((id) => invoiceOf(loaded, id, false));
  const missing = [credit, ...found].filter((item): item is Issue => 'code' in item);
  if (missing.length) return { effect: null, issues: missing };
  const note = credit as Invoice;
  const originals = found as Invoice[];
  const body = note.body;
  const issues: Issue[] = [];
  const numbers = originals.map((original) => original.body.number);
  if (new Set(ids).size !== ids.length || new Set(numbers).size !== numbers.length)
    issues.push(
      block(
        'ORIGINAL',
        'Fiecare factură corectată se indică o singură dată, iar facturile indicate trebuie să aibă numere diferite.',
        'otherOriginalDocumentIds',
      ),
    );
  if (body.currency !== LEDGER_CURRENCY)
    issues.push(
      block(
        'CREDIT_SEVERAL_CURRENCY',
        'O notă de credit care corectează mai multe facturi se înregistrează deocamdată doar în lei.',
      ),
    );
  if (input.stock)
    issues.push(
      block(
        'CREDIT_SEVERAL_STOCK',
        'Mărfurile returnate cu o notă de credit care corectează mai multe facturi nu sunt încă acoperite.',
        'stock',
      ),
    );
  if (body.documentAdjustments?.length)
    issues.push(
      block(
        'CREDIT_SEVERAL_ADJUSTMENT',
        'Nota de credit are reduceri sau majorări la nivelul documentului, care nu indică factura corectată: o asemenea notă nu este încă acoperită.',
      ),
    );
  // A line that adds to the invoice it corrects (a negative line on a credit note, a positive one
  // on a storno): its VAT cannot be shared out by the invoices' bases, and it is not yet covered.
  const adding = body.lines.filter((line) => line.net.startsWith('-')).map((line) => line.id);
  if (adding.length)
    issues.push(
      block(
        'CREDIT_SEVERAL_SIGN',
        adding.length > 1
          ? `Liniile ${listed(adding)} ale notei de credit măresc suma facturilor corectate în loc să o reducă: o notă care corectează mai multe facturi și are asemenea linii nu este încă acoperită.`
          : `Linia ${adding[0]} a notei de credit mărește suma facturii corectate în loc să o reducă: o notă care corectează mai multe facturi și are asemenea linii nu este încă acoperită.`,
      ),
    );
  const named = referencedInvoices(body);
  const unnamed = named.filter((number) => !numbers.includes(number));
  const extra = numbers.filter((number) => !named.includes(number));
  if (unnamed.length)
    issues.push(
      block(
        'REFERENCE',
        `Nota de credit corectează și ${unnamed.length > 1 ? 'facturile' : 'factura'} ${listed(unnamed)}, pe care nu ${unnamed.length > 1 ? 'le indicați' : 'o indicați'} (otherOriginalDocumentIds).`,
        'otherOriginalDocumentIds',
      ),
    );
  if (extra.length)
    issues.push(
      block(
        'REFERENCE',
        `Nota de credit nu face referire la ${extra.length > 1 ? 'facturile' : 'factura'} ${listed(extra)}.`,
        'otherOriginalDocumentIds',
      ),
    );
  if (issues.some((issue) => issue.severity === 'block')) return { effect: null, issues };
  const tied = tieCreditLines(
    { id: note.record.id, body },
    originals.map((original) => ({ id: original.record.id, body: original.body })),
    loaded,
  );
  issues.push(...tied.issues);
  const checked = checkedCategories(body);
  issues.push(...checked.issues);
  if (issues.some((issue) => issue.severity === 'block')) return { effect: null, issues };

  // Each invoice's base in each category, from its lines; the category's VAT shared by them.
  const minor = (value: string) => parseMoney(value, body.currency);
  const tieOf = new Map(tied.ties.map((tie) => [tie.line, tie]));
  const bases = originals.map((_, o) =>
    body.taxes.map((tax) =>
      body.lines
        .filter(
          (line) =>
            tieOf.get(line.id)!.original === o &&
            categoryKey(line.vatCategory, line.vatRate) === categoryKey(tax.category, tax.rate),
        )
        .reduce((sum, line) => sum + minor(line.net), 0n),
    ),
  );
  const taxes = body.taxes.map((tax, c) =>
    share(
      minor(tax.tax),
      originals.map((_, o) => bases[o]![c]!),
    ),
  );
  const results: { original: Invoice; lines: string[]; effect: Effect; only: string | null }[] = [];
  for (const [o, original] of originals.entries()) {
    const path = o === 0 ? 'originalDocumentId' : `otherOriginalDocumentIds.${o - 1}`;
    const lines = body.lines.filter((line) => tieOf.get(line.id)!.original === o);
    if (!lines.length) {
      issues.push(
        block(
          'ORIGINAL',
          `Nicio linie a notei de credit nu corectează factura ${original.body.number}.`,
          path,
        ),
      );
      continue;
    }
    const own = body.taxes.flatMap((tax, c) =>
      lines.some(
        (line) =>
          categoryKey(line.vatCategory, line.vatRate) === categoryKey(tax.category, tax.rate),
      )
        ? [
            {
              ...tax,
              base: formatMoney(bases[o]![c]!, body.currency),
              tax: formatMoney(taxes[c]![o]!, body.currency),
            },
          ]
        : [],
    );
    const net = own.reduce((sum, tax) => sum + minor(tax.base), 0n);
    const vat = own.reduce((sum, tax) => sum + minor(tax.tax), 0n);
    const amount = (value: bigint) => formatMoney(value, body.currency);
    const reference = body.invoiceReferences?.find(
      (item) => item.number === original.body.number,
    ) ?? { number: original.body.number, issueDate: null };
    // The note as it would read had it corrected this invoice alone.
    const part: InvoiceDocument = {
      ...body,
      ...(body.sourceInvoice
        ? {
            sourceInvoice: {
              ...body.sourceInvoice,
              lines: body.sourceInvoice.lines.filter((row) =>
                lines.some((line) => line.id === row.lineId),
              ),
            },
          }
        : {}),
      invoiceReferences: [reference],
      originalInvoiceNumber: original.body.number,
      lines: lines.map(({ invoiceReferences: _references, note: _note, ...line }) => line),
      taxes: own,
      totals: {
        lineNet: amount(net),
        net: amount(net),
        tax: amount(vat),
        gross: amount(net + vat),
        allowances: '0.00',
        charges: '0.00',
        prepaid: '0.00',
        rounding: '0.00',
        payable: amount(net + vat),
      },
    };
    const parts = input.allocations?.filter((item) => item.original === original.record.id);
    if (input.allocations && !parts!.length) {
      issues.push(
        block(
          'ALLOCATION',
          `Repartizarea nu are nicio parte pentru factura ${original.body.number} (original).`,
          'allocations',
        ),
      );
      continue;
    }
    const documents = new Map(loaded.documents);
    documents.set(note.record.id, { ...note.record, body: part as unknown as JsonValue });
    const evaluation = creditOne(
      {
        documentId: input.documentId,
        originalDocumentId: original.record.id,
        ...(input.deduction === undefined ? {} : { deduction: input.deduction }),
        ...(parts
          ? { allocations: parts.map(({ original: _original, ...item }) => item) }
          : { account: input.account! }),
      },
      { ...loaded, documents },
      rules,
    );
    issues.push(
      ...evaluation.issues.map((issue) => ({
        ...issue,
        message: `Factura ${original.body.number}: ${issue.message}`,
      })),
    );
    if (evaluation.effect)
      results.push({
        original,
        lines: lines.map((line) => line.id),
        effect: evaluation.effect,
        only: own.length === 1 ? categoryKey(own[0]!.category, own[0]!.rate) : null,
      });
  }
  if (input.allocations)
    input.allocations.forEach((item, index) => {
      if (!item.original || !ids.includes(item.original))
        issues.push(
          block(
            'ALLOCATION',
            'Pentru o notă de credit care corectează mai multe facturi, fiecare parte a repartizării trebuie să indice factura pe care o corectează (original).',
            `allocations.${index}.original`,
          ),
        );
    });
  if (issues.some((issue) => issue.severity === 'block') || results.length !== originals.length)
    return { effect: null, issues };

  // One entry: each invoice's lines, its open items' refs and its tax entries' keys made its own.
  const lines: LineSpec[] = [];
  const openItems: OpenItemSpec[] = [];
  const taxEntries: TaxEntrySpec[] = [];
  results.forEach(({ effect, only, lines: own }, o) => {
    const offset = lines.length;
    const refs = new Map(effect.openItems.map((item) => [item.ref, `${item.ref}-${o + 1}`]));
    lines.push(
      ...effect.lines.map((line) =>
        line.openItem && refs.has(line.openItem)
          ? { ...line, openItem: refs.get(line.openItem)! }
          : line,
      ),
    );
    openItems.push(...effect.openItems.map((item) => ({ ...item, ref: refs.get(item.ref)! })));
    // `vat` and `vat:chargeable` name the one category of a note on one; with several, the key
    // names its category already (`vat:S-21`).
    const rest = (key: string) =>
      key === 'vat' ? only! : key === 'vat:chargeable' ? `${only!}:chargeable` : key.slice(4);
    // Each entry names the note's lines booked against its invoice (`lines`, their ids as JSON),
    // so a report puts each line under its own invoice's entry and none by guess.
    taxEntries.push(
      ...effect.taxEntries.map((entry) => ({
        ...entry,
        key: `vat:${o + 1}:${rest(entry.key)}`,
        ...(entry.line !== undefined ? { line: entry.line + offset } : {}),
        attributes: { ...entry.attributes, lines: JSON.stringify(own) },
      })),
    );
  });
  const gross = (o: number) =>
    formatMoney(
      bases[o]!.reduce((sum, value) => sum + value, 0n) +
        taxes.reduce((sum, row) => sum + row[o]!, 0n),
      body.currency,
    );
  const effect: Effect = {
    schema: 'effect@1',
    date: date(body.issueDate),
    journalClass: 'general',
    journalCode: note.direction === 'sale' ? 'VANZARI' : 'CUMPARARI',
    description: `Notă de credit ${body.number} pentru ${listed(numbers)}`,
    lines,
    openItems,
    taxEntries,
    schedules: [],
    explanation: {
      summary: `${body.number} reduce ${listed(results.map(({ original }, o) => `${original.body.number} cu ${gross(o)} lei`))}, fiecare la cotele ei inițiale.`,
      details: {
        taxPoint: creditTaxPoint(body),
        originals: results.map(({ original, lines: own, effect: part }) => ({
          originalDocumentId: original.record.id,
          number: original.body.number,
          lines: own,
          details: part.explanation.details ?? null,
        })),
        lines: tied.ties.map((tie: LineTie) => ({
          line: tie.line,
          original: numbers[tie.original]!,
          by: tie.by,
          ...(tie.answer ? { answer: tie.answer } : {}),
        })),
      },
    },
  };
  return { effect, issues };
}
