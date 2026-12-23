import { z } from 'zod';
import {
  accountCodePattern,
  financialYearOf,
  partyStatusKey,
  profileAt,
  turnoverKey,
  vatPeriodOf,
  type Issue,
  type LineSpec,
  type Loaded,
  type OpenItemSpec,
  type TaxEntrySpec,
  type Treatment,
} from '../../kernel';
import { formatMoney, LEDGER_CURRENCY, parseMoney } from '../../money';
import { questionIssue } from '../../questions/kinds';
import type { RuleContext } from '../../rules';
import { addDays, isLocalDate, type LocalDate } from '../../time';
import { invoiceDocumentSchema, type InvoiceDocument } from '../../ubl/invoice-document';
import {
  carriedCashVat,
  cashVatAfterCredit,
  cashVatClauses,
  type CashVatAmounts,
  type CashVatParty,
} from '../cash-vat';
import { controlKindOf } from '../chart';
import { booksSystemOf } from '../entity';
import {
  creditTaxPoint,
  deductInvoiceVat,
  invoiceKinds,
  limitedVatShare,
  reducedInvoiceVatRate,
  shareInvoiceVat,
  taxPointOf,
  vatEntry,
  type Invoice,
} from './invoices';
import { bookedBy } from './ledger';

const date = z
  .string()
  .refine(isLocalDate, 'Dată calendaristică invalidă.')
  .transform((value) => value as LocalDate);
const amount = z
  .string()
  .regex(/^(0|[1-9]\d{0,15})(\.\d{1,2})?$/, 'Folosiți o sumă cu cel mult două zecimale.');
const account = z.string().regex(accountCodePattern);
const ron = (value: string) => parseMoney(value, LEDGER_CURRENCY);
const block = (code: string, message: string, path?: string): Issue => ({
  code,
  severity: 'block',
  message,
  ...(path ? { path } : {}),
});

const deduction = z.enum(['full', 'none', 'limited']);
const deductionFields = {
  deduction: deduction.optional(),
  allocations: z
    .array(
      z
        .object({
          account,
          vat: z.string().regex(/^S-\d{1,2}(\.\d{1,2})?$/),
          amount,
          deduction: deduction.default('full'),
        })
        .strict(),
    )
    .min(1)
    .max(50)
    .optional(),
};
const creditDetail = z
  .object({ outstandingBefore: amount.optional(), ...deductionFields })
  .strict();
const invoiceInput = z
  .object({
    documentId: z.uuid(),
    partyId: z.uuid(),
    outstanding: amount,
    controlAccount: account.optional(),
    dueDate: date.optional(),
    affiliated: z.boolean().optional(),
    credits: z.array(z.uuid()).max(100).optional(),
    creditDetails: z.record(z.uuid(), creditDetail).optional(),
    ...deductionFields,
  })
  .strict();

const carryInput = z
  .object({
    date,
    evidenceId: z.uuid(),
    openingEntryId: z.uuid(),
    counterAccount: account,
    invoices: z.array(invoiceInput).max(2000).default([]),
    unitemized: z
      .array(
        z
          .object({
            side: z.enum(['D', 'C']),
            amount,
            evidenceId: z.uuid().optional(),
          })
          .strict(),
      )
      .max(200)
      .default([]),
  })
  .strict()
  .refine(
    (input) => input.invoices.length + input.unitemized.length > 0,
    'Indicați cel puțin o factură sau un sold neindividualizat.',
  );
type CarryInput = z.infer<typeof carryInput>;
type InvoiceInput = z.infer<typeof invoiceInput>;
type DeductionInput = Pick<InvoiceInput, 'deduction' | 'allocations'>;

const openingDay = (day: LocalDate) => ({ prefixes: [], from: day, to: day });
const laterDays = (day: LocalDate) => ({
  prefixes: [],
  from: addDays(day, 1),
  to: '9999-12-31' as LocalDate,
});
const debitSigned = (lines: readonly LineSpec[]) =>
  lines.reduce((sum, line) => sum + (line.side === 'D' ? line.bani : -line.bani), 0n);

export function vatCarryEvidenceName(
  filename: string | null,
  mediaType: string | null,
  at: string,
) {
  return filename?.trim() || `Document justificativ${mediaType ? ` (${mediaType})` : ''} din ${at}`;
}

function openingIssue(input: CarryInput, loaded: Loaded, carryBalance: bigint): Issue | null {
  const entry = loaded.entries.get(input.openingEntryId);
  const opening = loaded.generalOpening;
  if (opening?.citedEntryReversed)
    return block(
      'VAT_CARRY_OPENING',
      'Nota generală de deschidere indicată a fost stornată. Indicați nota generală de deschidere în vigoare.',
      'openingEntryId',
    );
  if (
    opening?.entryId !== input.openingEntryId ||
    !entry ||
    entry.date !== input.date ||
    entry.journalCode !== 'DESCHIDERE' ||
    entry.reverses ||
    entry.taxEntries.length
  )
    return block(
      'VAT_CARRY_OPENING',
      'Indicați nota generală de deschidere în vigoare, contabilizată la aceeași dată.',
      'openingEntryId',
    );

  // Posted entries are never removed: only new books can post the carry before their first
  // ordinary entry.
  const ordinary = opening.ordinaryEntry;
  if (ordinary)
    return block(
      'VAT_CARRY_AFTER_POSTING',
      `Preluarea TVA trebuia contabilizată înaintea primei înregistrări curente (nota nr. ${ordinary.number} din jurnalul ${ordinary.journalCode}, din data de ${ordinary.date}). În această companie nu mai poate fi contabilizată: reconstituiți registrele de la deschidere într-o companie nouă și contabilizați preluarea TVA înaintea oricărei înregistrări curente.`,
      'openingEntryId',
    );

  const day = (loaded.turnover.get(turnoverKey(openingDay(input.date))) ?? []).filter(
    (row) => row.debit !== row.credit,
  );
  const later = loaded.turnover.get(turnoverKey(laterDays(input.date))) ?? [];
  const expected = new Map<string, bigint>();
  for (const line of entry.lines) {
    const net = (expected.get(line.account) ?? 0n) + (line.side === 'D' ? line.bani : -line.bani);
    if (net === 0n) expected.delete(line.account);
    else expected.set(line.account, net);
  }
  if (
    later.some((row) => row.debit !== row.credit) ||
    day.length !== expected.size ||
    day.some((row) => expected.get(row.account) !== row.debit - row.credit)
  )
    return block(
      'VAT_CARRY_AFTER_POSTING',
      'Soldurile pe conturi nu corespund notei generale în vigoare la data deschiderii. Verificați datele stornărilor.',
      'openingEntryId',
    );
  if ((expected.get(input.counterAccount) ?? 0n) !== carryBalance)
    return block(
      'VAT_CARRY_COUNTER_BALANCE',
      `Soldul contului ${input.counterAccount} din nota de deschidere nu se închide cu preluarea TVA. Verificați balanța și situația de preluare.`,
      'counterAccount',
    );
  return null;
}

function readInvoice(loaded: Loaded, row: InvoiceInput, path: string): Invoice | Issue {
  const record = loaded.documents.get(row.documentId);
  const parsed = invoiceDocumentSchema.safeParse(record?.body);
  if (!record) return block('DOCUMENT', 'Documentul facturii nu este disponibil.', path);
  if (
    (record.kind !== invoiceKinds.sale && record.kind !== invoiceKinds.purchase) ||
    !parsed.success ||
    parsed.data.documentType !== 'invoice'
  )
    return block('DOCUMENT_KIND', 'Documentul trebuie să fie o factură înregistrată.', path);
  if (record.partyId !== row.partyId)
    return block('DOCUMENT_PARTY', 'Factura este înregistrată pentru alt partener.', path);
  if (record.booking)
    return {
      ...block(
        'DOCUMENT_BOOKED',
        `Factura ${parsed.data.number} din ${parsed.data.issueDate} este deja contabilizată prin ${bookedBy(record.booking)}.`,
        path,
      ),
      details: { documentId: record.id, entryId: record.booking.entryId },
    };
  return {
    record,
    body: parsed.data,
    direction: record.kind === invoiceKinds.sale ? 'sale' : 'purchase',
  };
}

const profileNames = {
  'vat.status': 'Regimul de TVA',
  'vat.cash': 'Sistemul TVA la încasare',
  'vat.period': 'Perioada fiscală de TVA',
};

function missingProfile(
  axis: keyof typeof profileNames,
  at: LocalDate,
  context: string,
  path: string,
) {
  return questionIssue(
    'VAT_CARRY_PROFILE',
    `Înregistrați în profil „${profileNames[axis]}” pentru data ${at}. ${context}`,
    { kind: 'profile.fact', subject: { kind: 'profile', id: axis }, params: { axis, from: at } },
    'block',
    path,
  );
}

function deferredParty(
  invoice: Invoice,
  row: InvoiceInput,
  loaded: Loaded,
  taxPoint: LocalDate,
  path: string,
): CashVatParty | Issue {
  const { body, direction } = invoice;
  const systemDate = body.issueDate < taxPoint ? (body.issueDate as LocalDate) : taxPoint;
  const factMissing = (axis: 'vat.status' | 'vat.cash' | 'vat.period', at: LocalDate) =>
    missingProfile(
      axis,
      at,
      `Completarea profilului este necesară pentru factura ${body.number}.`,
      path,
    );
  const status = profileAt(loaded, 'vat.status', taxPoint);
  if (!status) return factMissing('vat.status', taxPoint);
  if (status !== 'normal_vat')
    return block(
      'VAT_CARRY_STATUS',
      'Compania nu era înregistrată normal în scopuri de TVA la data fiscală a facturii.',
      path,
    );
  const own = profileAt(loaded, 'vat.cash', systemDate);
  if (own !== 'yes' && own !== 'no') return factMissing('vat.cash', systemDate);
  const period = profileAt(loaded, 'vat.period', taxPoint);
  if (period !== 'monthly' && period !== 'quarterly') return factMissing('vat.period', taxPoint);

  if (direction === 'sale') {
    return own === 'yes' && !row.affiliated
      ? 'own'
      : block(
          'VAT_CARRY_REGIME',
          'Vânzarea nu se încadrează în sistemul TVA la încasare la data facturii.',
          path,
        );
  }
  const supplier = loaded.partyStatus.get(partyStatusKey(row.partyId, taxPoint));
  if (supplier?.inactive)
    return block(
      'SUPPLIER_INACTIVE',
      'Furnizorul era inactiv la data fiscală a facturii. Preluarea TVA cu o excepție la deducere nu este acoperită.',
      path,
    );
  const supplierApplies = body.vatOnCollection === true || supplier?.cashVat === true;
  if (!supplierApplies && own === 'no')
    return block(
      'VAT_CARRY_REGIME',
      'Achiziția nu are temei documentat pentru amânarea deducerii TVA.',
      path,
    );
  return own === 'yes' ? (supplierApplies ? 'own+supplier' : 'own') : 'supplier';
}

function deductibleByRate(
  body: InvoiceDocument,
  input: DeductionInput,
  rules: RuleContext,
  taxPoint: LocalDate,
  path: string,
): Map<string, bigint> | Issue {
  const { deduction, allocations } = input;
  const issue = block(
    'VAT_CARRY_DEDUCTION',
    'Indicați metoda de deducere documentată sau repartizarea bazei facturii pe conturi și cote.',
    path,
  );
  if ((deduction === undefined) === (allocations === undefined)) return issue;
  const parts =
    allocations ??
    body.taxes.map((tax) => ({
      vat: `S-${tax.rate}`,
      amount: tax.base,
      deduction: deduction!,
    }));
  if (parts.some((part) => !body.taxes.some((tax) => part.vat === `S-${tax.rate}`))) return issue;
  const limitedShare = parts.some((part) => part.deduction === 'limited')
    ? limitedVatShare(rules, taxPoint)
    : 0n;
  const deductible = new Map<string, bigint>();
  for (const tax of body.taxes) {
    const members = parts.filter((part) => part.vat === `S-${tax.rate}`);
    const weights = members.map((part) => ron(part.amount));
    if (weights.reduce((sum, weight) => sum + weight, 0n) !== ron(tax.base)) return issue;
    const vat = shareInvoiceVat(ron(tax.tax), weights);
    deductible.set(
      tax.rate!,
      members.reduce(
        (sum, part, index) => sum + deductInvoiceVat(vat[index]!, part.deduction, limitedShare),
        0n,
      ),
    );
  }
  return deductible;
}

function creditAnchor(
  invoice: Invoice,
  row: InvoiceInput,
  input: CarryInput,
  loaded: Loaded,
  rules: RuleContext,
  initial: Map<string, CashVatAmounts>,
  gross: bigint,
  outstanding: bigint,
  path: string,
) {
  const credits = row.credits ?? [];
  const details = row.creditDetails ?? {};
  if (Object.keys(details).some((id) => !credits.includes(id)))
    return block(
      'VAT_CARRY_CREDIT',
      `Factura ${invoice.body.number} are detalii pentru un document de corecție care lipsește din lista de preluare.`,
      `${path}.creditDetails`,
    );
  const groups = new Set<string>();
  const sale = invoice.direction === 'sale';
  const amounts = new Map(initial);
  let balance = gross;
  let missingBalances = false;
  let credited = 0n;
  for (const [index, id] of credits.entries()) {
    const creditPath = `${path}.credits.${index}`;
    const invalid = (message: string) => block('VAT_CARRY_CREDIT', message, creditPath);
    const record = loaded.documents.get(id);
    if (!record)
      return invalid(`Documentul de corecție de la poziția ${index + 1} nu este disponibil.`);
    const parsed = invoiceDocumentSchema.safeParse(record.body);
    const documentName = record.number ?? `din ${record.docDate}`;
    if (
      !parsed.success ||
      parsed.data.documentType !== 'credit_note' ||
      (record.kind !== invoiceKinds.saleCredit && record.kind !== invoiceKinds.purchaseCredit)
    )
      return invalid(
        `Documentul ${documentName} trebuie să fie o notă de credit sau o factură storno.`,
      );
    const credit = parsed.data;
    const name = `${credit.sourceInvoice ? 'Factura storno' : 'Nota de credit'} ${credit.number}`;
    const group = record.groupId ?? id;
    if (groups.has(group)) return invalid(`${name} apare de mai multe ori în lista de preluare.`);
    groups.add(group);
    if (record.booking)
      return invalid(
        `${name} din ${credit.issueDate} este deja contabilizată prin ${bookedBy(record.booking)}.`,
      );
    if (record.kind !== (sale ? invoiceKinds.saleCredit : invoiceKinds.purchaseCredit))
      return invalid(`${name} are alt sens de tranzacție decât factura ${invoice.body.number}.`);
    if (record.partyId !== row.partyId)
      return invalid(
        `${name} este înregistrată pentru alt partener decât factura ${invoice.body.number}.`,
      );
    if (credit.currency !== invoice.body.currency)
      return invalid(
        `${name} este în ${credit.currency}, iar factura ${invoice.body.number} este în ${invoice.body.currency}.`,
      );
    const reference = credit.invoiceReferences?.[0];
    if ((credit.invoiceReferences?.length ?? 0) > 1)
      return invalid(
        `${name} face referire la mai multe facturi. Preluați separat corecțiile documentate pentru o singură factură.`,
      );
    if (
      (credit.originalInvoiceNumber ?? reference?.number) !== invoice.body.number ||
      (reference?.issueDate && reference.issueDate !== invoice.body.issueDate)
    )
      return invalid(
        `${name} nu face referire la factura ${invoice.body.number} din ${invoice.body.issueDate}.`,
      );
    if (
      credit.issueDate < invoice.body.issueDate ||
      credit.issueDate >= input.date ||
      creditTaxPoint(credit) >= input.date
    )
      return invalid(
        `${name} trebuie să corecteze factura după emiterea ei și înainte de deschiderea registrelor la ${input.date}.`,
      );

    const creditGross = ron(credit.totals.gross);
    const before =
      details[id]?.outstandingBefore === undefined ? balance : ron(details[id].outstandingBefore);
    missingBalances ||= details[id]?.outstandingBefore === undefined;
    const lei = (bani: bigint) => `${formatMoney(bani, LEDGER_CURRENCY)} lei`;
    if (creditGross <= 0n)
      return invalid(`${name} trebuie să aibă o valoare de corecție pozitivă.`);
    if (before > balance)
      return invalid(
        `${name} are un sold anterior indicat de ${lei(before)}, care depășește soldul disponibil de ${lei(balance)}.`,
      );
    if (before - creditGross < outstanding)
      return invalid(
        `${name} reduce soldul de ${lei(before)} sub soldul preluat de ${lei(outstanding)}.`,
      );
    if (credit.taxes.reduce((sum, tax) => sum + ron(tax.base) + ron(tax.tax), 0n) !== creditGross)
      return invalid(
        `${name} are un total de ${lei(creditGross)} care diferă de suma bazelor și a TVA pe cote.`,
      );
    const rates = new Set<string>();
    for (const tax of credit.taxes) {
      if (tax.category !== 'S')
        return invalid(
          `${name} are categoria TVA ${tax.category}, care nu se preia pentru această factură.`,
        );
      if (!tax.rate) return invalid(`${name} nu indică procentul cotei de TVA.`);
      if (!initial.has(tax.rate))
        return invalid(
          `${name} are cota de TVA de ${tax.rate}%, absentă din factura ${invoice.body.number}.`,
        );
      if (rates.has(tax.rate)) return invalid(`${name} repetă cota de TVA de ${tax.rate}%.`);
      rates.add(tax.rate);
    }
    const detail = details[id];
    let deductible = new Map<string, bigint>();
    if (!sale) {
      const result = deductibleByRate(
        credit,
        detail?.deduction || detail?.allocations ? detail : { deduction: row.deduction },
        rules,
        taxPointOf(invoice.body),
        `${path}.creditDetails.${id}`,
      );
      if ('code' in result) return result;
      deductible = result;
    } else if (detail?.deduction || detail?.allocations) {
      return block(
        'VAT_CARRY_DEDUCTION',
        'Deducerea TVA se indică numai pentru achiziții.',
        `${path}.creditDetails.${id}`,
      );
    }

    // Settlements since the previous anchor reduce all categories before this credit resets it.
    for (const [rate, value] of amounts)
      amounts.set(rate, carriedCashVat(value, balance, before).remaining);
    for (const tax of credit.taxes) {
      const rate = tax.rate!;
      if (initial.get(rate)!.ledger === 0n) continue;
      const vat = ron(tax.tax);
      const deduction = deductible.get(rate) ?? 0n;
      const reduction = {
        base: ron(tax.base),
        tax: vat,
        deductible: deduction,
        ledger: sale ? vat : deduction,
      };
      amounts.set(rate, cashVatAfterCredit(amounts.get(rate)!, reduction));
    }
    balance = before - creditGross;
    credited += creditGross;
  }
  return { amounts, balance, missingBalances, credited };
}

function invoiceCarry(
  invoice: Invoice,
  row: InvoiceInput,
  input: CarryInput,
  loaded: Loaded,
  rules: RuleContext,
  index: number,
) {
  const path = `invoices.${index}`;
  const { body, direction } = invoice;
  const taxPoint = taxPointOf(body);
  const sale = direction === 'sale';
  const side = sale ? 'D' : 'C';
  const counterparty = sale ? body.customer : body.supplier;
  const controlAccount = row.controlAccount ?? (sale ? '4111' : '401');
  if (sale ? !/^4111(\.|$)/.test(controlAccount) : !/^40[14](\.|$)/.test(controlAccount))
    return block(
      'VAT_CARRY_CONTROL',
      'Alegeți contul de clienți 4111 sau contul de furnizori 401/404, după tipul facturii.',
      `${path}.controlAccount`,
    );
  if (taxPoint >= input.date || body.issueDate >= input.date)
    return block(
      'VAT_CARRY_INVOICE_DATE',
      'Factura și data ei fiscală trebuie să preceadă deschiderea.',
      `${path}.documentId`,
    );
  if (
    body.currency !== LEDGER_CURRENCY ||
    counterparty.country !== 'RO' ||
    ron(body.totals.prepaid) !== 0n ||
    ron(body.totals.rounding) !== 0n ||
    body.invoiceTypeCode === '386' ||
    body.taxes.some((tax) => tax.category !== 'S' || tax.rate === null)
  )
    return block(
      'VAT_CARRY_UNSUPPORTED',
      'Preluarea acoperă facturi interne în lei, numai cu categorii TVA S, fără avansuri sau sume de plată rotunjite.',
      path,
    );

  const gross = ron(body.totals.gross);
  const outstanding = ron(row.outstanding);
  if (outstanding <= 0n || outstanding > gross)
    return block(
      'VAT_CARRY_OUTSTANDING',
      'Soldul facturii trebuie să fie pozitiv și nu poate depăși totalul facturii.',
      `${path}.outstanding`,
    );
  const cashVat = deferredParty(invoice, row, loaded, taxPoint, path);
  if (typeof cashVat !== 'string') return cashVat;

  const rates = new Set(body.taxes.map((tax) => tax.rate!));
  const breakdown = body.taxes.reduce((sum, tax) => sum + ron(tax.base) + ron(tax.tax), 0n);
  if (
    rates.size !== body.taxes.length ||
    breakdown !== gross ||
    body.taxes.some((tax) => ron(tax.base) < 0n || ron(tax.tax) < 0n) ||
    body.lines.some(
      (line) =>
        line.vatCategory !== 'S' ||
        !line.vatRate ||
        !rates.has(line.vatRate) ||
        line.net.startsWith('-'),
    )
  )
    return block(
      'VAT_CARRY_BREAKDOWN',
      'Defalcarea TVA și liniile trebuie să corespundă totalului facturii și să aibă câte o poziție pe cotă.',
      path,
    );

  if (sale && (row.deduction !== undefined || row.allocations !== undefined))
    return block('VAT_CARRY_DEDUCTION', 'Deducerea TVA se indică numai pentru achiziții.', path);
  const deductible = sale
    ? new Map<string, bigint>()
    : deductibleByRate(body, row, rules, taxPoint, path);
  if ('code' in deductible) return deductible;

  const issues: Issue[] = [];
  const taxes: TaxEntrySpec[] = [];
  const taxPeriod = vatPeriodOf(loaded, taxPoint);
  const standard = rules.param<string>('ro.vat.rate', 'vat_chargeability_date', taxPoint, {
    category: 'S',
  });
  const reduced = [...rates].some((rate) => rate !== standard)
    ? reducedInvoiceVatRate(rules, taxPoint)
    : null;
  const initial = new Map<string, CashVatAmounts>();
  for (const tax of body.taxes) {
    const rate = tax.rate!;
    if (rate !== standard && rate !== reduced)
      return block(
        'VAT_RATE',
        `Cota din document (${rate}%) diferă de cotele în vigoare (${standard}%${reduced ? `, ${reduced}%` : ''}).`,
        path,
      );
    if (rate === reduced)
      issues.push({
        code: 'REDUCED_RATE',
        severity: 'ack',
        path,
        message: `Confirmați încadrarea facturii ${body.number} la cota redusă de ${rate}% (art. 291 alin. (2) din Codul fiscal).`,
      });
    const vat = ron(tax.tax);
    const deduction = deductible.get(rate) ?? 0n;
    initial.set(rate, {
      base: ron(tax.base),
      tax: vat,
      deductible: deduction,
      ledger: sale ? vat : deduction,
    });
  }
  if (![...initial.values()].some((tax) => tax.ledger > 0n))
    return block('VAT_CARRY_NO_DEFERRAL', 'Factura nu are TVA care poate fi amânată.', path);
  const anchor = creditAnchor(
    invoice,
    row,
    input,
    loaded,
    rules,
    initial,
    gross,
    outstanding,
    path,
  );
  if ('code' in anchor) return anchor;
  if (gross - anchor.credited > outstanding && (!row.credits?.length || anchor.missingBalances))
    issues.push({
      code: 'VAT_CARRY_SETTLEMENTS_ONLY',
      severity: 'ack',
      path: `${path}.outstanding`,
      message: row.credits?.length
        ? `Confirmați că diferența rămasă la factura ${body.number} provine numai din încasări sau plăți și că soldurile înaintea notelor de credit corespund situației de preluare.`
        : `Confirmați că diferența dintre totalul facturii ${body.number} și soldul preluat provine numai din încasări sau plăți.`,
    });
  for (const [rate, tax] of anchor.amounts) {
    if (initial.get(rate)!.ledger === 0n) continue;
    const { remaining, attributes } = carriedCashVat(tax, anchor.balance, outstanding);
    // Keep the category even if a tiny outstanding balance rounds its remaining amounts to zero.
    const entry = vatEntry(
      invoice,
      {
        baseBani: remaining.base,
        taxBani: remaining.tax,
        deductibleBani: remaining.deductible,
        ledgerBani: remaining.ledger,
        taxPoint,
        exigibility: null,
        taxPeriod,
      },
      `S-${rate}`,
    );
    taxes.push({
      ...entry,
      key: `vat:${index}:S-${rate}`,
      attributes: {
        ...entry.attributes,
        invoice: row.documentId,
        cashVat,
        carried: 'opening',
        ...attributes,
      },
    });
  }

  const ref = `vat-${index}`;
  const dueDate = row.dueDate ?? (body.dueDate as LocalDate | undefined);
  const item: OpenItemSpec = {
    ref,
    kind: sale ? 'receivable' : 'payable',
    controlAccount,
    partyId: row.partyId,
    currency: LEDGER_CURRENCY,
    normalSide: side,
    mayReverse: false,
    documentId: row.documentId,
    ...(dueDate ? { dueDate } : {}),
  };
  const line: LineSpec = {
    account: controlAccount,
    side,
    bani: outstanding,
    partyId: row.partyId,
    openItem: ref,
  };
  return { item, line, taxes, issues };
}

export const vatCarryDeferred: Treatment<CarryInput> = {
  id: 'vat.carryDeferred',
  version: 1,
  input: carryInput,
  description:
    'Preluarea în deschidere a facturilor cu TVA la încasare și a soldurilor neindividualizate din contul 4428.',
  summary:
    'Carries cash-VAT invoices and legacy 4428 balances against the general opening, before retail or other ordinary entries.',
  agent: true,
  toolset: 'tax',
  dataClasses: ['books', 'evidence', 'tax'],
  subject: (input) => `opening:${input.date}:vat`,
  plan: (input) => {
    const documents = [
      ...new Set(input.invoices.flatMap((row) => [row.documentId, ...(row.credits ?? [])])),
    ];
    return {
      entries: [input.openingEntryId],
      evidence: [
        ...new Set([input.evidenceId, ...input.unitemized.flatMap((row) => row.evidenceId ?? [])]),
      ],
      documents,
      documentBookings: documents,
      generalOpening: { date: input.date, citedEntryId: input.openingEntryId },
      profile: true,
      turnover: [openingDay(input.date), laterDays(input.date)],
    };
  },
  followUp(input, loaded) {
    const partyStatus = input.invoices.flatMap((row) => {
      const document = loaded.documents.get(row.documentId);
      if (document?.kind !== invoiceKinds.purchase || document.partyId !== row.partyId) return [];
      const parsed = invoiceDocumentSchema.safeParse(document.body);
      return parsed.success ? [{ partyId: row.partyId, date: taxPointOf(parsed.data) }] : [];
    });
    return partyStatus.length ? { partyStatus } : null;
  },
  evaluate(input, loaded, rules) {
    const issues: Issue[] = [];
    if (!loaded.evidence.has(input.evidenceId))
      issues.push(
        block('EVIDENCE', 'Documentul justificativ al preluării nu este disponibil.', 'evidenceId'),
      );
    if (financialYearOf(loaded, input.date)?.from !== input.date)
      issues.push(
        block('OPENING_DATE', 'Preluarea TVA se înregistrează în prima zi a exercițiului.', 'date'),
      );
    else if (loaded.years.some((year) => year.kind === 'financial' && year.to < input.date))
      issues.push(
        block(
          'OPENING_EARLIER_YEAR',
          'Registrele țin deja un exercițiu anterior. Soldurile se reportează fără o notă de deschidere.',
          'date',
        ),
      );
    else {
      const period = profileAt(loaded, 'vat.period', input.date);
      if (period !== 'monthly' && period !== 'quarterly')
        issues.push(
          missingProfile(
            'vat.period',
            input.date,
            'Completarea profilului este necesară pentru preluarea TVA.',
            'date',
          ),
        );
      else if (
        !input.date.endsWith('-01') ||
        (period === 'quarterly' && (Number(input.date.slice(5, 7)) - 1) % 3 !== 0)
      )
        issues.push(
          block(
            'VAT_CARRY_PERIOD_START',
            'Data deschiderii trebuie să fie prima zi a perioadei fiscale de TVA.',
            'date',
          ),
        );
    }
    if (booksSystemOf(loaded.profile, input.date) === 'single')
      issues.push(
        block(
          'SINGLE_ENTRY_EXCLUDED',
          'Preluarea soldului contului 4428 cere contabilitate în partidă dublă.',
        ),
      );
    if (controlKindOf(input.counterAccount))
      issues.push(
        block(
          'VAT_CARRY_COUNTER_ACCOUNT',
          'Contul de legătură trebuie să fie un cont fără control de poziții sau de taxe.',
          'counterAccount',
        ),
      );
    if (issues.length) return { effect: null, issues };

    const lines: LineSpec[] = [];
    const openItems: OpenItemSpec[] = [];
    const taxEntries: TaxEntrySpec[] = [];
    const documents = new Set<string>();
    for (const [index, row] of input.invoices.entries()) {
      const path = `invoices.${index}.documentId`;
      const group = loaded.documents.get(row.documentId)?.groupId ?? row.documentId;
      if (documents.has(group)) {
        issues.push(
          block('DUPLICATE_DOCUMENT', 'Aceeași factură nu poate fi preluată de două ori.', path),
        );
        continue;
      }
      documents.add(group);
      const invoice = readInvoice(loaded, row, path);
      const result =
        'code' in invoice ? invoice : invoiceCarry(invoice, row, input, loaded, rules, index);
      if ('code' in result) {
        issues.push(result);
        continue;
      }
      issues.push(...result.issues);
      openItems.push(result.item);
      lines.push(result.line);
      for (const tax of result.taxes) {
        if (tax.ledgerBani !== 0n) {
          tax.line = lines.length;
          lines.push({
            account: '4428',
            side: tax.direction === 'output' ? 'C' : 'D',
            bani: tax.ledgerBani,
          });
        }
        taxEntries.push(tax);
      }
    }
    for (const [index, row] of input.unitemized.entries()) {
      const path = `unitemized.${index}`;
      const evidenceId = row.evidenceId ?? input.evidenceId;
      const evidence = loaded.evidence.get(evidenceId);
      const bani = ron(row.amount);
      if (!evidence) {
        issues.push(
          block('EVIDENCE', 'Documentul justificativ al soldului nu este disponibil.', path),
        );
        continue;
      }
      if (bani <= 0n) {
        issues.push(
          block(
            'VAT_CARRY_UNITEMIZED_AMOUNT',
            'Suma soldului neindividualizat trebuie să fie pozitivă.',
            path,
          ),
        );
        continue;
      }
      taxEntries.push({
        key: `unitemized:${index}`,
        tax: 'VAT',
        code: 'VAT-CARRY-UNITEMIZED',
        direction: row.side === 'D' ? 'input' : 'output',
        baseBani: 0n,
        taxBani: bani,
        deductibleBani: 0n,
        ledgerBani: bani,
        taxPoint: input.date,
        exigibility: null,
        taxPeriod: null,
        line: lines.length,
        attributes: { carried: 'opening', evidenceId },
      });
      lines.push({ account: '4428', side: row.side, bani });
      issues.push({
        code: 'VAT_CARRIED_UNITEMIZED',
        severity: 'ack',
        path,
        message: `Confirmați soldul neindividualizat din contul 4428, justificat prin „${vatCarryEvidenceName(evidence.filename, evidence.mediaType, input.date)}”. Suma nu va fi declarată în nicio declarație până la regularizare.`,
        details: { evidenceId },
      });
    }
    if (issues.some((issue) => issue.severity === 'block')) return { effect: null, issues };
    const balance = debitSigned(lines);
    const opening = openingIssue(input, loaded, balance);
    if (opening) return { effect: null, issues: [...issues, opening] };
    if (balance !== 0n)
      lines.push({
        account: input.counterAccount,
        side: balance > 0n ? 'C' : 'D',
        bani: balance > 0n ? balance : -balance,
      });

    const description = 'Preluarea soldurilor de TVA neexigibilă la deschidere';
    return {
      effect: {
        schema: 'effect@1',
        date: input.date,
        journalClass: 'general',
        journalCode: 'DESCHIDERE',
        description,
        lines,
        taxEntries,
        openItems,
        schedules: [],
        explanation: {
          summary: description,
          details: {
            evidenceId: input.evidenceId,
            openingEntryId: input.openingEntryId,
            counterAccount: input.counterAccount,
            clauses: [
              cashVatClauses.scope,
              cashVatClauses.transition,
              cashVatClauses.share,
              cashVatClauses.supplier,
              cashVatClauses.own,
            ],
          },
        },
      },
      issues,
    };
  },
};
