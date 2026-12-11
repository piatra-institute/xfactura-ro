import { and, asc, desc, eq, gte, inArray, lte } from 'drizzle-orm';
import { z } from 'zod';
import type { Party } from 'xfactura-core/einvoice';
import { profileAt, vatPeriodOf, type ReadSetEntry } from 'xfactura-core/kernel';
import {
  checkD394,
  d394InvoiceCounts,
  d394Namespace,
  d394PartnerAbroad,
  d394Rates,
  d394RefundFlags,
  d394UnregisteredProductCodes,
  writeD394,
  type D394,
  type D394DocumentType,
  type D394Invoice,
  type D394InvoiceSeries,
  type D394Operation,
  type D394Partner,
  type D394Product,
  type D394Rate,
} from 'xfactura-core/ro/declarations/d394';
import { parseMoney } from 'xfactura-core/money';
import { supplierAppliesCashVat } from 'xfactura-core/ro/cash-vat';
import { counties, euVatPrefixes } from 'xfactura-core/ro/geo';
import { isValidCnp, isValidCui } from 'xfactura-core/ro/identifiers';
import { crossBorderCodes } from 'xfactura-core/ro/treatments/cross-border';
import { invoiceKinds } from 'xfactura-core/ro/treatments/invoices';
import { regimeCodes } from 'xfactura-core/ro/treatments/vat-registration';
import { adjustmentCodes, allExemptCodes, exemptCodes } from 'xfactura-core/ro/exempt';
import { payeeKinds } from 'xfactura-core/ro/treatments/withholding';
import { schemeCodes } from 'xfactura-core/ro/schemes';
import { vatPeriodEnd } from 'xfactura-core/ro/treatments/vat-settlement';
import { RuleGapError, type RuleContext } from 'xfactura-core/rules';
import type { LocalDate } from 'xfactura-core/time';
import { invoiceDocumentSchema } from 'xfactura-core/ubl/invoice-document';
import type { Transaction } from '../db/database';
import {
  artifactEvents,
  artifacts,
  companies,
  entries as ledgerEntries,
  issuedNumbers,
  partyCnps,
  partyVersions,
  proposals,
  proposalVersions,
  series,
} from '../db/schema';
import { entryStands } from '../kernel/ledger';
import { cnpNamedBy, cnpsOfCode, nameWithoutCnps, unnamedPerson } from '../kernel/personal';
import { loadState } from '../kernel/state';
import { periodStart, rounding, sellerDetails } from './d300';
import { receiptEntries, receiptSections, reverseChargeOperations } from './receipts';
import { cashRegisterSections } from './retail';
import { isD394SchemeEntry, schemeSections } from './schemes';
import { returnFormats, type ReturnFormats } from 'xfactura-core/ro/declarations/formats';
import { verifiedFormat, type DeclarationKind, type DeclarationProblem } from './declarations';
import { Sealer } from './payroll';

const text = (max: number) => z.string().trim().min(1).max(max);
const range = z
  .object({
    series: text(20).optional(),
    first: z.string().regex(/^\d{1,20}$/),
    last: z
      .string()
      .regex(/^\d{1,20}$/)
      .optional(),
  })
  .strict();

export const d394Options = z
  .object({
    caen: z.string().regex(/^\d{4}$/),
    phone: text(15),
    email: text(200).optional(),
    representative: z
      .object({ cif: text(13).optional(), name: text(200), role: text(100), address: text(1000) })
      .strict(),
    preparer: z.discriminatedUnion('kind', [
      z
        .object({ kind: z.literal('company'), cui: text(10), name: text(200), capacity: text(100) })
        .strict(),
      z
        .object({
          kind: z.literal('individual'),
          cnp: z.string().regex(/^\d{13}$/),
          name: text(200),
          capacity: text(100).optional(),
          position: text(100).optional(),
        })
        .strict(),
    ]),
    /** Consent to partners consulting the transactions conducted with the company. */
    consultation: z.boolean(),
    consultationChanged: z.boolean().optional(),
    /** Operations with affiliated persons in the period. */
    affiliates: z.boolean(),
    /** Invoices the company issued in the period outside the engine's series (for example with
     * the previous invoicer): their ranges, how many, and the storno invoices among them. */
    outsideSeries: z
      .object({
        allocated: z.array(range).min(1),
        issued: z.array(range).min(1),
        invoices: z.number().int().min(1),
        storno: z
          .array(
            z
              .object({ series: text(20).optional(), number: z.string().regex(/^\d{1,20}$/) })
              .strict(),
          )
          .default([]),
      })
      .strict()
      .optional(),
    /** The nature of what was bought (op11) from an individual or a partner without a code, not
     * registered for VAT, by the purchase document's id: its code in ANAF's nomenclature for
     * those partners (cereals by NC code, 22 waste, 23 timber, 32 land, 33 buildings, 34 other
     * goods, 35 services). Rent and intellectual property owed under a contract need none: they
     * are services (Codul fiscal art. 271 alin. (3) lit. a), b)). */
    natures: z.record(z.string(), z.enum(d394UnregisteredProductCodes)).optional(),
    /** The nature of the period's operations, required when its VAT return requests a refund. */
    refund: z
      .object(Object.fromEntries(d394RefundFlags.map(([flag]) => [flag, z.boolean()])))
      .strict()
      .optional(),
  })
  .strict();

const rateOf = (code: string) => {
  const rate = /^S-(\d+)$/.exec(code)?.[1];
  return rate && (d394Rates as readonly string[]).includes(rate) ? (rate as D394Rate) : null;
};
/** Codes reported elsewhere (D390, D300 rows 3 and 7): services across the border. Services
 * bought from outside the Union, whose VAT the company owes (art. 307 alin. (2)), are not in D390:
 * D394 lists them with partners of type 4 (`abroad`). */
/** Services across the border (RC, EXP), and goods across it (G3): intra-community acquisitions
 * (AIC, in D390) and imports (IMP, IMP-DEF, the customs declaration's), none an operation on the
 * national territory D394 lists (OPANAF nr. 3.769/2015 art. 1). */
const crossBorder = /^(RC|EXP|AIC|IMP)-/;
/** Exempt operations and adjustments: D394 lists the taxable operations on the national
 * territory and the acquisitions from persons not registered for VAT (OPANAF nr. 3.769/2015,
 * anexa nr. 2, secțiunea a 2-a), not exempt supplies nor the regularizations of rd. 34. */
const notListed: readonly string[] = [
  ...allExemptCodes,
  adjustmentCodes.prorata,
  adjustmentCodes.stock,
];

function statementPeriod(period: string): D394['period'] {
  const quarter = /^(\d{4})-Q([1-4])$/.exec(period);
  if (quarter) return { year: Number(quarter[1]), month: Number(quarter[2]) * 3 };
  return { year: Number(period.slice(0, 4)), month: Number(period.slice(5, 7)) };
}

/** Purchases that may be acquisitions from persons not registered for VAT (N): exempt ones,
 * those outside the scope of VAT (category O), items bought for resale under the margin scheme
 * (from a dealer registered for VAT they are AS, `schemeSections`) and a farmer's products under
 * the flat rate (V4). */
const unregisteredCodes: readonly string[] = [
  exemptCodes.purchase,
  'O',
  schemeCodes.goodsPurchase,
  schemeCodes.flatRate,
];

/** The rent and intellectual property owed to individuals under a contract (`payees.recognize`)
 * and posted in the period, as they stand. */
async function payeesOwed(tx: Transaction, companyId: string, from: string, to: string) {
  const rows = await tx
    .select({
      entryId: ledgerEntries.id,
      date: ledgerEntries.date,
      input: proposalVersions.input,
    })
    .from(ledgerEntries)
    .innerJoin(
      proposals,
      and(
        eq(proposals.companyId, ledgerEntries.companyId),
        eq(proposals.id, ledgerEntries.proposalId),
      ),
    )
    .innerJoin(
      proposalVersions,
      and(
        eq(proposalVersions.companyId, ledgerEntries.companyId),
        eq(proposalVersions.proposalId, ledgerEntries.proposalId),
        eq(proposalVersions.version, ledgerEntries.version),
      ),
    )
    .where(
      and(
        eq(ledgerEntries.companyId, companyId),
        eq(proposals.treatmentId, 'payees.recognize'),
        gte(ledgerEntries.date, from),
        lte(ledgerEntries.date, to),
        // A reversed posting no longer counts; the subject's new booking does.
        entryStands('"acc_entries"'),
      ),
    );
  return rows.flatMap((row) => {
    const input = JSON.parse(row.input) as {
      kind: (typeof payeeKinds)[number];
      partyId: string;
      evidenceId: string;
      amount: string;
    };
    return payeeKinds.includes(input.kind)
      ? [
          {
            entryId: row.entryId,
            date: row.date,
            partyId: input.partyId,
            evidenceId: input.evidenceId,
            bani: parseMoney(input.amount, 'RON'),
          },
        ]
      : [];
  });
}

/** The latest invoicing details of each party, for individuals identified by their address. */
async function latestDetails(tx: Transaction, companyId: string, partyId: string) {
  const [row] = await tx
    .select()
    .from(partyVersions)
    .where(and(eq(partyVersions.companyId, companyId), eq(partyVersions.partyId, partyId)))
    .orderBy(desc(partyVersions.version))
    .limit(1);
  return row;
}

/** Whether the period's VAT return, prepared in the engine, requests a refund. */
async function refundRequested(tx: Transaction, companyId: string, period: string) {
  const rows = await tx
    .select()
    .from(artifacts)
    .where(
      and(
        eq(artifacts.companyId, companyId),
        eq(artifacts.kind, 'D300'),
        eq(artifacts.period, period),
      ),
    )
    .orderBy(desc(artifacts.createdAt));
  for (const row of rows) {
    const steps = await tx
      .select()
      .from(artifactEvents)
      .where(and(eq(artifactEvents.companyId, companyId), eq(artifactEvents.artifactId, row.id)))
      .orderBy(asc(artifactEvents.seq));
    if (steps.some((step) => step.state === 'superseded')) continue;
    return Boolean(
      (JSON.parse(steps[0]!.detail ?? '{}') as { refundRequested?: boolean }).refundRequested,
    );
  }
  return null;
}

async function inputsOf(tx: Transaction, companyId: string, period: string) {
  const ledger = await loadState(tx, companyId, {
    taxPeriods: [{ tax: 'VAT', period }],
    profile: true,
  });
  // A change of regime (V1): only the days of the normal regime, and not the regularizations of a
  // late registration or of the capital goods, which are no invoices.
  const days = (ledger.loaded.taxLedger.get(`VAT|${period}`)?.entries ?? []).filter(
    (entry) =>
      entry.attributes.carried !== 'opening' &&
      !(Object.values(regimeCodes) as string[]).includes(entry.code) &&
      profileAt(ledger.loaded, 'vat.status', entry.taxPoint) === 'normal_vat',
  );
  const normal = days.filter((entry) => !crossBorder.test(entry.code));
  // Services bought from outside the Union with the VAT self-assessed: the collected entry holds
  // the VAT (the deducted one repeats it), as for the domestic reverse charge.
  const abroad = days.filter(
    (entry) => entry.code === crossBorderCodes.purchase.nonEu && entry.direction === 'output',
  );
  // Exempt purchases and purchases outside the scope of VAT: acquisitions N from a supplier not
  // registered for VAT, not listed from one registered.
  const unregistered = normal.filter(
    (entry) =>
      entry.direction === 'input' &&
      unregisteredCodes.includes(entry.code) &&
      !isD394SchemeEntry(entry),
  );
  const all = normal.filter(
    (entry) => !notListed.includes(entry.code) && !unregistered.includes(entry),
  );
  // Under VAT on collection, a collection or payment releases an invoice's VAT: the period's
  // releases are the VAT collected and deducted on payment, not operations of their own.
  const entries = all.filter((entry) => !entry.attributes.release);
  const releases = all.filter((entry) => entry.attributes.release && entry.exigibility !== null);
  const start = periodStart(period);
  const end = vatPeriodEnd(period);
  const issued = await tx
    .select({ number: issuedNumbers, series })
    .from(issuedNumbers)
    .innerJoin(
      series,
      and(eq(series.companyId, issuedNumbers.companyId), eq(series.id, issuedNumbers.seriesId)),
    )
    .where(
      and(
        eq(issuedNumbers.companyId, companyId),
        gte(issuedNumbers.issueDate, start),
        lte(issuedNumbers.issueDate, end),
      ),
    )
    .orderBy(asc(series.code), asc(issuedNumbers.number));
  // Rent and intellectual property owed to individuals in the period's days of the normal regime.
  const payees = (await payeesOwed(tx, companyId, start, end)).filter(
    (payee) => profileAt(ledger.loaded, 'vat.status', payee.date as LocalDate) === 'normal_vat',
  );
  const documentIds = [
    ...new Set([
      ...[...entries, ...unregistered, ...abroad].flatMap((entry) =>
        entry.documentId ? [entry.documentId] : [],
      ),
      ...issued.map((row) => row.number.documentId),
    ]),
  ];
  const partyIds = [
    ...new Set(
      [...entries, ...unregistered].flatMap((entry) => (entry.partyId ? [entry.partyId] : [])),
    ),
  ];
  const read = await loadState(tx, companyId, {
    documents: documentIds,
    parties: [...new Set([...partyIds, ...payees.map((payee) => payee.partyId)])],
    entries: payees.map((payee) => payee.entryId),
  });
  const payeeIds = [...new Set(payees.map((payee) => payee.partyId))];
  const cnps = new Map(
    payeeIds.length
      ? (
          await tx
            .select({ partyId: partyCnps.partyId, sealed: partyCnps.cnpSealed })
            .from(partyCnps)
            .where(and(eq(partyCnps.companyId, companyId), inArray(partyCnps.partyId, payeeIds)))
        ).map((row) => [row.partyId, row.sealed])
      : [],
  );
  const seller = await sellerDetails(tx, companyId);
  const details = new Map<string, Awaited<ReturnType<typeof latestDetails>>>();
  for (const partyId of partyIds) details.set(partyId, await latestDetails(tx, companyId, partyId));
  const inputs: ReadSetEntry[] = [
    ...ledger.readSet,
    ...read.readSet,
    ...[...details].flatMap(([id, row]) =>
      row ? [{ kind: 'party' as const, id: `details:${id}`, version: row.detailsHash }] : [],
    ),
    ...(seller ? [{ kind: 'party' as const, id: seller.partyId, version: seller.hash }] : []),
  ];
  return {
    loaded: ledger.loaded,
    entries,
    releases,
    unregistered,
    abroad,
    payees,
    cnps,
    parties: read.loaded.parties,
    documents: read.loaded.documents,
    details,
    issued,
    seller,
    inputs,
  };
}

/**
 * The informative statement of domestic supplies and acquisitions (D394) from the VAT ledger of
 * a tax period: each partner's invoices by type and rate, the invoice series the engine issued
 * and the storno invoices among them, and the company's identification. Under VAT on collection
 * the invoices are listed with their full amounts in the period they were issued or received,
 * and the VAT collected or deducted on payment goes to tvaCol, tvaDed and tvaDedAI.
 */
/** A party's name as the declaration and its problems write it: without the CNPs a Romanian
 * party's code is read as, however the document prints them, nor any other a name may print
 * (`nameWithoutCnps`); `Persoană fizică` when nothing else is left of it. */
const partyName = (party: { name: string; taxId: string; country: string }) =>
  nameWithoutCnps(party.name, party.country === 'RO' ? cnpsOfCode(party.taxId) : []) ||
  unnamedPerson;

export function d394Declaration(
  rules: (tx: Transaction, companyId: string) => Promise<RuleContext>,
  secret: string,
  formats: ReturnFormats = returnFormats,
): DeclarationKind {
  const sealer = new Sealer(secret);
  return {
    kind: 'D394',
    description:
      'Declarație informativă privind livrările și achizițiile pe teritoriul național (D394)',
    tax: null,
    period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2]|Q[1-4])$/),
    format: (period) =>
      verifiedFormat(
        formats,
        'D394',
        period,
        () => `D394 ${d394Namespace(statementPeriod(period))}`,
      ),
    options: d394Options,
    inputs: async (tx, companyId, period) => (await inputsOf(tx, companyId, period)).inputs,
    async prepare(tx, companyId, period, raw) {
      const options = d394Options.parse(raw);
      const problems: DeclarationProblem[] = [];
      const {
        loaded,
        entries,
        releases,
        unregistered,
        abroad,
        payees,
        cnps,
        parties,
        documents,
        details,
        issued,
        seller,
        inputs,
      } = await inputsOf(tx, companyId, period);
      const end = vatPeriodEnd(period);
      if (vatPeriodOf(loaded, end) !== period)
        problems.push({
          code: 'VAT_PERIOD',
          message: `Perioada fiscală a companiei pentru ${end} este ${vatPeriodOf(loaded, end)}, nu ${period}.`,
        });
      // Registered on some day of the period: the first period after a registration, the last
      // before a cancellation (art. 316 alin. (13)).
      const first = periodStart(period);
      if (
        profileAt(loaded, 'vat.status', first) !== 'normal_vat' &&
        !loaded.profile.some(
          (fact) =>
            fact.axis === 'vat.status' &&
            fact.value === 'normal_vat' &&
            fact.effectiveFrom >= first &&
            fact.effectiveFrom <= end,
        )
      )
        problems.push({
          code: 'NOT_VAT_PAYER',
          message: 'Declarația D394 o depun persoanele înregistrate în scopuri de TVA.',
        });
      const cashSystem = profileAt(loaded, 'vat.cash', end) === 'yes';
      if (!seller)
        problems.push({
          code: 'SELLER_DETAILS',
          message: 'Înregistrați datele de identificare ale companiei.',
        });
      const refund = await refundRequested(tx, companyId, period);
      if (refund === true && !options.refund)
        problems.push({
          code: 'D394_REFUND',
          message: 'Decontul perioadei solicită rambursarea: completați natura operațiunilor.',
        });
      if (refund !== true && options.refund)
        problems.push({
          code: 'D394_REFUND',
          message:
            'Natura operațiunilor se declară doar când decontul perioadei solicită rambursarea.',
        });
      const roundToLeu = await rounding(rules, tx, companyId, periodStart(period), problems);

      // Operations, grouped by type, rate and partner; credit notes reduce their group. Each
      // group keeps its documents' VAT: an invoice with operations at several rates counts once,
      // for the rate with the largest VAT (`d394InvoiceCounts`).
      const groups = new Map<
        string,
        {
          type: D394Operation['type'];
          rate: D394Rate;
          partner: D394Partner;
          documents: Map<string, bigint>;
          base: bigint;
          vat: bigint;
        }
      >();
      // Receipts (rezumat2), the domestic reverse charge (V, C) and the special schemes (LS, AS,
      // informatii) have sections of their own.
      const special = receiptEntries(entries.filter((entry) => !isD394SchemeEntry(entry)));
      const schemes = schemeSections(
        entries.filter(isD394SchemeEntry),
        (entry) => {
          const body = invoiceDocumentSchema.safeParse(
            entry.documentId ? documents.get(entry.documentId)?.body : undefined,
          );
          return body.success
            ? partyName(entry.direction === 'output' ? body.data.customer : body.data.supplier)
            : (entry.attributes.number ?? '');
        },
        (entry) => {
          const row = entry.partyId ? details.get(entry.partyId) : undefined;
          return row ? (JSON.parse(row.details) as Party) : undefined;
        },
        roundToLeu ?? ((bani) => bani / 100n),
        problems,
      );
      for (const entry of special.ordinary) {
        const rate = rateOf(entry.code);
        const document = entry.documentId ? documents.get(entry.documentId) : undefined;
        const body = invoiceDocumentSchema.safeParse(document?.body);
        if (!rate || !body.success || !entry.partyId) {
          problems.push({
            code: 'D394_OPERATION',
            message: `Operațiunea cu codul ${entry.code} nu are încă un loc în declarație sau nu are factură și partener.`,
          });
          continue;
        }
        const sale = entry.direction === 'output';
        const counterparty = sale ? body.data.customer : body.data.supplier;
        const counterpartyName = partyName(counterparty);
        // A person's CNP as the document writes it, with RO, a label, in groups or beside other
        // characters, is the CNP: the person the partner is (`partyFor`).
        const taxId =
          (counterparty.country === 'RO' ? cnpNamedBy(counterparty.taxId) : null) ??
          counterparty.taxId.toUpperCase().replace(/\s+/g, '');
        let partner: D394Partner;
        let key: string;
        if (counterparty.country === 'RO' && /^RO\d+$/.test(taxId) && isValidCui(taxId)) {
          partner = { kind: 'registered', cui: taxId.slice(2), name: counterpartyName };
          key = `1|${partner.cui}`;
        } else if (!sale) {
          problems.push({
            code: 'D394_SUPPLIER',
            message: `Furnizorul ${counterpartyName} a facturat TVA fără cod de înregistrare în scopuri de TVA.`,
          });
          continue;
        } else if (isValidCnp(taxId) || (counterparty.country === 'RO' && isValidCui(taxId))) {
          partner = { kind: 'unregistered', code: taxId, name: counterpartyName };
          key = `2|${taxId}`;
        } else if (counterparty.country !== 'RO' && taxId) {
          // A taxable person established abroad, not registered in Romania, by its code there
          // (OPANAF nr. 3.769/2015 anexa nr. 2 secțiunea 1 lit. E–F, secțiunea a 2-a pct. 3).
          const abroadPartner = d394PartnerAbroad(
            counterparty.country,
            taxId,
            counterpartyName,
            euVatPrefixes,
          )!;
          partner = abroadPartner;
          key = `${abroadPartner.region}|${abroadPartner.code}`;
        } else {
          // Without a code, the partner's address identifies it.
          const row = details.get(entry.partyId);
          const address = row ? (JSON.parse(row.details) as Party).address : undefined;
          if (!address || (address.country === 'RO' && !address.subdivision)) {
            problems.push({
              code: 'D394_ADDRESS',
              message: `Beneficiarul ${counterpartyName} nu are cod de identificare sau adresă cu județ.`,
            });
            continue;
          }
          partner = {
            kind: 'unregistered',
            name: counterpartyName,
            address: {
              country: address.country,
              ...(address.country === 'RO' && address.subdivision
                ? { county: address.subdivision }
                : {}),
              locality: address.city,
              street: address.lines.join(', '),
            },
          };
          key = `2|party:${entry.partyId}`;
        }
        // Acquisitions from a supplier applying VAT on collection are AI.
        const type = sale ? 'L' : supplierAppliesCashVat(entry.attributes.cashVat) ? 'AI' : 'A';
        const groupKey = `${type}|${rate}|${key}`;
        const group = groups.get(groupKey) ?? {
          type,
          rate,
          partner,
          documents: new Map<string, bigint>(),
          base: 0n,
          vat: 0n,
        };
        group.documents.set(
          entry.documentId!,
          (group.documents.get(entry.documentId!) ?? 0n) + entry.taxBani,
        );
        group.base += entry.baseBani;
        group.vat += entry.taxBani;
        groups.set(groupKey, group);
      }

      // Services bought from outside the Union (art. 307 alin. (2)): acquisitions C at the
      // standard rate of their tax point, with partners of type 4, without products (anexa nr. 2
      // secțiunea 1 lit. F pct. 8–10).
      const context = await rules(tx, companyId);
      for (const entry of abroad) {
        const body = invoiceDocumentSchema.safeParse(
          entry.documentId ? documents.get(entry.documentId)?.body : undefined,
        );
        const number = entry.attributes.number ?? entry.documentId;
        if (!body.success) {
          problems.push({
            code: 'D394_OPERATION',
            message: `Achiziția de servicii din afara Uniunii ${number} nu are factură.`,
          });
          continue;
        }
        const supplier = body.data.supplier;
        // The code RC-NONEU-SERV is booked only for a supplier outside the Union.
        const partner = d394PartnerAbroad(
          entry.attributes.counterpartyCountry ?? supplier.country,
          entry.attributes.counterpartyTaxId ?? supplier.taxId,
          partyName(supplier),
          euVatPrefixes,
        );
        if (!partner || partner.region !== 'nonEu') {
          problems.push({
            code: 'D394_PARTNER_CODE',
            message: `Prestatorul ${partyName(supplier)}, stabilit în afara Uniunii, se declară cu codul din registrul companiilor din țara lui (tip partener 4): factura ${number} nu îl are.`,
          });
          continue;
        }
        let rate: string;
        try {
          rate = context.param<string>('ro.vat.rate', 'vat_chargeability_date', entry.taxPoint, {
            category: 'S',
          });
        } catch (error) {
          if (!(error instanceof RuleGapError)) throw error;
          problems.push({ code: 'RULE_GAP', message: error.message });
          continue;
        }
        if (!(d394Rates as readonly string[]).includes(rate)) {
          problems.push({
            code: 'D394_RATE',
            message: `Cota ${rate} a achiziției ${number} nu se declară în D394.`,
          });
          continue;
        }
        const groupKey = `C|${rate}|nonEu|${partner.code}`;
        const group = groups.get(groupKey) ?? {
          type: 'C' as const,
          rate: rate as D394Rate,
          partner,
          documents: new Map<string, bigint>(),
          base: 0n,
          vat: 0n,
        };
        group.documents.set(
          entry.documentId!,
          (group.documents.get(entry.documentId!) ?? 0n) + entry.taxBani,
        );
        group.base += entry.baseBani;
        group.vat += entry.taxBani;
        groups.set(groupKey, group);
      }
      const counts = d394InvoiceCounts(
        [...groups.entries()].map(([key, group]) => ({
          key,
          rate: group.rate,
          documents: group.documents,
        })),
      );

      // Acquisitions from persons not registered for VAT (N; OPANAF nr. 3.769/2015 art. 1 and
      // anexa nr. 2 secțiunea a 2-a pct. 2, ANAF's structure of 15.09.2025): per partner and
      // document type, without VAT; an individual's (or a partner's without a code) with the
      // nature of what was bought (op11), which no other partner's carries (R233.4, R233.6).
      const acquisitions = new Map<
        string,
        {
          partner: D394Partner;
          document: D394DocumentType;
          documents: Set<string>;
          bani: bigint;
          /** By product code, for individuals and partners without a code. */
          natures: Map<D394Product['code'], { documents: Set<string>; bani: bigint }> | null;
        }
      >();
      const acquire = (
        key: string,
        partner: D394Partner,
        document: D394DocumentType,
        documentId: string,
        bani: bigint,
        nature: D394Product['code'] | null,
      ) => {
        const groupKey = `N|${document}|${key}`;
        const group = acquisitions.get(groupKey) ?? {
          partner,
          document,
          documents: new Set<string>(),
          bani: 0n,
          natures: nature ? new Map() : null,
        };
        group.documents.add(documentId);
        group.bani += bani;
        if (nature && group.natures) {
          const part = group.natures.get(nature) ?? { documents: new Set<string>(), bani: 0n };
          part.documents.add(documentId);
          part.bani += bani;
          group.natures.set(nature, part);
        }
        acquisitions.set(groupKey, group);
      };
      // Exempt purchases and those outside the scope of VAT (O), by invoice: from a supplier with
      // a valid RO VAT code they are not listed (the lists are of taxable operations).
      for (const entry of unregistered) {
        const document = entry.documentId ? documents.get(entry.documentId) : undefined;
        const body = invoiceDocumentSchema.safeParse(document?.body);
        if (!body.success || !entry.partyId) {
          problems.push({
            code: 'D394_OPERATION',
            message: `Achiziția cu codul ${entry.code} nu are factură și furnizor.`,
          });
          continue;
        }
        const supplier = body.data.supplier;
        const supplierName = partyName(supplier);
        const taxId =
          (supplier.country === 'RO' ? cnpNamedBy(supplier.taxId) : null) ??
          supplier.taxId.toUpperCase().replace(/\s+/g, '');
        const number = entry.attributes.number ?? body.data.number;
        // From a supplier established abroad: not listed. N is for persons not registered in
        // Romania (secțiunea 1 lit. D), and with non-established partners only the taxable
        // operations with the place in Romania whose VAT the beneficiary owes are declared (lit.
        // E–F pct. 10): an exempt or out-of-scope purchase is neither.
        if (supplier.country !== 'RO') continue;
        if (/^RO/.test(taxId)) {
          if (!isValidCui(taxId))
            problems.push({
              code: 'D394_SUPPLIER',
              message: `Codul de TVA ${taxId} al furnizorului ${supplierName} nu este valid.`,
            });
          continue;
        }
        // An item bought under the margin scheme is goods: other goods (34) unless stated.
        const nature =
          options.natures?.[entry.documentId!] ??
          (entry.code === schemeCodes.goodsPurchase ? '34' : null);
        let partner: D394Partner;
        let key: string;
        if (isValidCui(taxId) && !isValidCnp(taxId)) {
          partner = { kind: 'unregistered', code: taxId, name: supplierName };
          key = taxId;
        } else {
          if (!nature) {
            problems.push({
              code: 'D394_NATURE',
              message: `Declarați natura achiziției ${number} de la ${supplierName}, persoană fizică sau fără cod fiscal (opțiunea natures, după documentul ${entry.documentId}): cereale, deșeuri, masă lemnoasă, terenuri, construcții, alte bunuri sau servicii.`,
            });
            continue;
          }
          if (isValidCnp(taxId)) {
            partner = { kind: 'unregistered', code: taxId, name: supplierName };
            key = taxId;
          } else {
            const row = details.get(entry.partyId);
            const address = row ? (JSON.parse(row.details) as Party).address : undefined;
            if (!address || (address.country === 'RO' && !address.subdivision)) {
              problems.push({
                code: 'D394_ADDRESS',
                message: `Furnizorul ${supplierName} nu are cod de identificare sau adresă cu județ.`,
              });
              continue;
            }
            partner = {
              kind: 'unregistered',
              name: supplierName,
              address: {
                country: address.country,
                ...(address.country === 'RO' && address.subdivision
                  ? { county: address.subdivision }
                  : {}),
                locality: address.city,
                street: address.lines.join(', '),
              },
            };
            key = `party:${entry.partyId}`;
          }
        }
        acquire(key, partner, 'invoice', entry.documentId!, entry.baseBani, nature);
      }
      // Rent and intellectual property owed to an individual under a contract: services (Codul
      // fiscal art. 271 alin. (3) lit. a), b)), the contract the document; the individual is
      // identified by the CNP, recorded once and opened for the declaration only.
      for (const payee of payees) {
        const party = parties.get(payee.partyId);
        const sealed = cnps.get(payee.partyId);
        if (!party || !sealed) {
          problems.push({
            code: 'D394_CNP',
            message: `Înregistrați CNP-ul persoanei ${party?.name ?? payee.partyId} (parties.recordCnp): chiria sau drepturile datorate ei se declară cu tipul N.`,
          });
          continue;
        }
        const cnp = sealer.open(companyId, sealed);
        acquire(
          cnp,
          { kind: 'unregistered', code: cnp, name: party.name },
          'contract',
          payee.evidenceId,
          payee.bani,
          '35',
        );
      }
      const unregisteredOperations: D394Operation[] = roundToLeu
        ? [...acquisitions.values()].map(({ partner, document, documents: ids, bani, natures }) => {
            // An individual's nature by product: each document counted once, the value rounded
            // per product so that the products add up to the operation.
            const products = natures
              ? [...natures].map(([code, part]) => ({
                  code,
                  invoices: part.documents.size,
                  base: Number(roundToLeu(part.bani)),
                  vat: 0,
                }))
              : undefined;
            return {
              type: 'N' as const,
              rate: '0' as const,
              partner,
              invoices: ids.size,
              base: products
                ? products.reduce((sum, product) => sum + product.base, 0)
                : Number(roundToLeu(bani)),
              vat: 0,
              document,
              ...(products ? { products } : {}),
            };
          })
        : [];

      // Series and storno invoices: those the engine issued, plus those declared outside it.
      // An exempt invoice is in the VAT ledger too, though not listed (OPANAF nr. 3.769/2015).
      const recorded = new Set(
        [
          ...entries,
          ...(loaded.taxLedger.get(`VAT|${period}`)?.entries ?? []).filter((entry) =>
            allExemptCodes.includes(entry.code),
          ),
        ].map((entry) => entry.documentId),
      );
      const seriesRows = new Map<
        string,
        { prefix: string; width: number; first: number; numbers: number[] }
      >();
      const invoices: D394Invoice[] = [];
      for (const { number, series: row } of issued) {
        if (!recorded.has(number.documentId))
          problems.push({
            code: 'D394_UNPOSTED',
            message: `Factura ${row.prefix}${String(number.number).padStart(row.width, '0')} emisă în perioadă nu este înregistrată în jurnalul de TVA.`,
          });
        const item = seriesRows.get(row.id) ?? {
          prefix: row.prefix,
          width: row.width,
          first: row.firstNumber,
          numbers: [],
        };
        item.numbers.push(number.number);
        seriesRows.set(row.id, item);
        if (number.typeCode === '381')
          invoices.push({
            type: 'storno',
            series: row.prefix,
            number: String(number.number).padStart(row.width, '0'),
          });
      }
      const issuedDocuments = new Set(issued.map((row) => row.number.documentId));
      const outside = [...recorded].filter(
        (id) =>
          id &&
          !issuedDocuments.has(id) &&
          [invoiceKinds.sale, invoiceKinds.saleCredit].includes(documents.get(id)?.kind as never),
      );
      if (outside.length && !options.outsideSeries)
        problems.push({
          code: 'D394_SERIES',
          message: `${outside.length} facturi emise în perioadă nu provin din seriile din registre: declarați seriile și numărul lor.`,
        });
      const pad = (value: number, width: number) => String(value).padStart(width, '0');
      const seriesList: D394InvoiceSeries[] = [...seriesRows.values()].flatMap(
        ({ prefix, width, first, numbers }) => [
          { type: 'allocated' as const, series: prefix, first: pad(first, width) },
          {
            type: 'issued' as const,
            series: prefix,
            first: pad(Math.min(...numbers), width),
            last: pad(Math.max(...numbers), width),
          },
        ],
      );
      if (options.outsideSeries) {
        seriesList.push(
          ...options.outsideSeries.allocated.map((item) => ({
            type: 'allocated' as const,
            ...item,
          })),
          ...options.outsideSeries.issued.map((item) => ({ type: 'issued' as const, ...item })),
        );
        invoices.push(
          ...options.outsideSeries.storno.map((item) => ({ type: 'storno' as const, ...item })),
        );
      }
      // The VAT collected (tvaCol) and deducted (tvaDed, tvaDedAI) on the invoices collected or
      // paid in the period, by rate, from the releases of VAT on collection.
      const paid = { collected: new Map(), deductible: new Map(), supplier: new Map() } as Record<
        'collected' | 'deductible' | 'supplier',
        Map<D394Rate, bigint>
      >;
      for (const entry of releases) {
        const rate = rateOf(entry.code);
        if (!rate) {
          problems.push({
            code: 'D394_OPERATION',
            message: `TVA la încasare cu codul ${entry.code} nu are încă un loc în declarație.`,
          });
          continue;
        }
        const [target, bani] =
          entry.direction === 'output'
            ? [paid.collected, entry.taxBani]
            : supplierAppliesCashVat(entry.attributes.cashVat)
              ? [paid.supplier, entry.deductibleBani]
              : [paid.deductible, entry.deductibleBani];
        target.set(rate, (target.get(rate) ?? 0n) + bani);
      }
      if (!cashSystem && (paid.collected.size || paid.deductible.size))
        problems.push({
          code: 'D394_CASH_VAT_EXIT',
          message:
            'Compania nu aplică TVA la încasare la sfârșitul perioadei, dar încasează sau plătește facturi din perioada în care l-a aplicat (art. 282 alin. (7) lit. b) din Codul fiscal): cum se declară această TVA în D394 nu este încă stabilit.',
        });
      if (problems.length || !seller || !roundToLeu)
        return { xml: '', inputs, problems, summary: null };
      const byRate = (values: Map<D394Rate, bigint>) =>
        Object.fromEntries(
          [...values].map(([rate, bani]) => [rate, Number(roundToLeu(bani))]),
        ) as Partial<Record<D394Rate, number>>;

      const company = JSON.parse(seller.details) as Party;
      const [row] = await tx.select().from(companies).where(eq(companies.id, companyId));
      const address = company.address;
      const model: D394 = {
        period: statementPeriod(period),
        type: period.includes('Q') ? 'T' : 'L',
        company: {
          cui: row!.cui,
          caen: options.caen,
          name: company.name,
          address: [
            ...address.lines,
            address.city,
            address.subdivision
              ? (counties[address.subdivision] ?? address.subdivision)
              : undefined,
          ]
            .filter(Boolean)
            .join(', '),
          phone: options.phone,
          ...(options.email ? { email: options.email } : {}),
        },
        representative: options.representative,
        preparer: options.preparer,
        consultation: options.consultation,
        ...(options.consultationChanged !== undefined
          ? { consultationChanged: options.consultationChanged }
          : {}),
        affiliates: options.affiliates,
        operations: [
          ...[...groups.entries()].map(([key, { documents: _ids, base, vat, ...group }]) => ({
            ...group,
            invoices: counts.get(key) ?? 0,
            base: Number(roundToLeu(base)),
            vat: Number(roundToLeu(vat)),
          })),
          ...reverseChargeOperations(special.reverse, documents, roundToLeu, problems),
          ...schemes.operations,
          ...unregisteredOperations,
        ],
        simplified: receiptSections(special.receipts, roundToLeu, problems),
        // The cash registers' receipts (G2): op2 I1 by month, the receipts invoiced left out.
        cashRegisters: cashRegisterSections(special.registers, roundToLeu, problems),
        series: seriesList,
        issuedInvoices: {
          own: issued.length + (options.outsideSeries?.invoices ?? 0),
          byBeneficiaries: 0,
          byThirdParties: 0,
        },
        invoices,
        cashVatDeductible: byRate(paid.supplier),
        ...(cashSystem
          ? {
              vatOnCollection: {
                collected: byRate(paid.collected),
                deductible: byRate(paid.deductible),
              },
            }
          : {}),
        ...(options.refund ? { refund: options.refund as D394['refund'] } : {}),
        ...(Object.keys(schemes.margins).length ? { margins: schemes.margins } : {}),
      };
      problems.push(
        ...checkD394(model)
          .filter((check) => check.severity === 'error')
          .map(({ code, message }) => ({ code, message })),
      );
      return {
        xml: problems.length ? '' : writeD394(model),
        inputs,
        problems,
        summary: {
          period,
          partners: model.operations.length,
          operations: model.operations.map((operation) => ({
            type: operation.type,
            rate: operation.rate,
            partner:
              operation.partner.kind === 'registered'
                ? operation.partner.cui
                : operation.partner.kind === 'nonEstablished'
                  ? operation.partner.code
                  : operation.partner.name,
            invoices: operation.invoices,
            base: operation.base,
            vat: operation.vat,
          })),
          issuedInvoices: model.issuedInvoices.own,
          ...(model.vatOnCollection ? { vatOnCollection: model.vatOnCollection } : {}),
          ...(Object.keys(model.cashVatDeductible).length
            ? { cashVatDeductible: model.cashVatDeductible }
            : {}),
        },
      };
    },
  };
}
