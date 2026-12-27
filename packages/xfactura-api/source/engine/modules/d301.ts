import { and, eq, gte, inArray, lte, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Party } from 'xfactura-core/einvoice';
import { profileAt, type Loaded, type ReadSetEntry } from 'xfactura-core/kernel';
import { formatMoney } from 'xfactura-core/money';
import {
  checkD301,
  d301Currencies,
  d301Namespace,
  writeD301,
  type D301,
  type D301Line,
} from 'xfactura-core/ro/declarations/d301';
import { counties, euVatPrefixes } from 'xfactura-core/ro/geo';
import { roDate } from 'xfactura-core/ro/taxaccount';
import { periodName } from 'xfactura-core/ro/vat-periods';
import { crossBorderCodes } from 'xfactura-core/ro/treatments/cross-border';
import { inSpecialReturn } from 'xfactura-core/ro/vat-regularization';
import type { RuleContext } from 'xfactura-core/rules';
import { monthEnd, type LocalDate, type Month } from 'xfactura-core/time';
import type { Transaction } from '../db/database';
import { companies, documents, taxEntries } from '../db/schema';
import { loadState } from '../kernel/state';
import { misbookedServices, rectifiesFiled } from '../kernel/vat-returns';
import { rounding, sellerDetails } from './d300';
import { returnFormats, type ReturnFormats } from 'xfactura-core/ro/declarations/formats';
import { verifiedFormat, type DeclarationKind, type DeclarationProblem } from './declarations';

export const d301Options = z
  .object({
    declarant: z
      .object({
        lastName: z.string().trim().min(1).max(75),
        firstName: z.string().trim().min(1).max(75),
        role: z.string().trim().min(1).max(50),
      })
      .strict(),
    bank: z.string().trim().min(1).max(50),
    account: z.string().trim().min(1).max(50),
    phone: z.string().trim().min(1).max(15).optional(),
    email: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

const special: readonly string[] = [crossBorderCodes.purchase.eu, crossBorderCodes.purchase.nonEu];

/** Stornos of the special return's VAT whose tax point is in another month than the acquisition's,
 * with the acquisition's month, which they belong to. */
const displacedStornos = (tx: Transaction, companyId: string) =>
  tx.all<{ entryId: string; taxNo: number; month: string; at: string }>(sql`
    select r.entry_id as entryId, r.tax_no as taxNo, substr(o.tax_point, 1, 7) as month,
      substr(r.tax_point, 1, 7) as at
    from acc_tax_entries r
    join acc_tax_entries o on o.company_id = r.company_id
      and r.origin_tax_entry = o.entry_id || ':' || o.key
    where r.company_id = ${companyId} and r.tax = 'VAT' and r.direction = 'output'
      and r.key like 'reversal:%' and json_extract(r.attributes_json, '$.return') = 'D301'
      and substr(o.tax_point, 1, 7) <> substr(r.tax_point, 1, 7)
    order by r.entry_id, r.tax_no`);

/** The stornos of a month outside VAT that cancel a service a D300 held: no D301 corrects one. */
async function payerStornos(
  tx: Transaction,
  companyId: string,
  loaded: Loaded,
  month: string,
): Promise<DeclarationProblem[]> {
  const rows = await tx.all<{ number: string | null; at: LocalDate; origin: LocalDate }>(sql`
    select d.number, r.tax_point as at, o.tax_point as origin
    from acc_tax_entries r
    join acc_tax_entries o on o.company_id = r.company_id
      and r.origin_tax_entry = o.entry_id || ':' || o.key
    left join acc_documents d on d.company_id = o.company_id and d.id = o.document_id
    where r.company_id = ${companyId} and r.tax = 'VAT' and r.direction = 'output'
      and r.key like 'reversal:%' and substr(r.tax_point, 1, 7) = ${month}
      and r.code in (${special[0]}, ${special[1]})
      and json_extract(r.attributes_json, '$.return') is null
    order by r.entry_id`);
  const registered = (day: LocalDate) => profileAt(loaded, 'vat.status', day) === 'normal_vat';
  return rows
    .filter((row) => !registered(row.at) && registered(row.origin))
    .map((row) => ({
      code: 'D301_REVERSAL',
      message: `Factura ${row.number ?? 'fără număr'} ținea de decontul de TVA (D300), nu de cel special, și este stornată la ${roDate(row.at)}, când firma nu mai este înregistrată în scopuri de TVA. Decontul special nu o cuprinde: întrebați organul fiscal cum se corectează decontul de TVA pentru ${periodName(row.origin.slice(0, 7))}.`,
    }));
}

/**
 * The month's VAT owed outside VAT: the reverse-charge entries (RC-…, the output side) whose tax
 * point is in the month, booked as the special return's. Their tax period is the month, or its quarter for a booking made while a
 * `vat.period` fact said so: both are read as one input each, so an entry landing in either makes
 * the return stale.
 */
async function inputsOf(tx: Transaction, companyId: string, month: string) {
  const end = monthEnd(month as Month);
  const quarter = `${month.slice(0, 4)}-Q${Math.ceil(Number(month.slice(5, 7)) / 3)}`;
  const { loaded, readSet } = await loadState(tx, companyId, {
    taxPeriods: [
      { tax: 'VAT', period: month },
      { tax: 'VAT', period: quarter },
    ],
    profile: true,
  });
  const displaced = (await displacedStornos(tx, companyId)).map((row) => ({
    ...row,
    id: `${row.entryId}|${row.taxNo}`,
  }));
  const brought = displaced.filter((row) => row.month === month);
  const ids = [month, quarter].flatMap(
    (period) =>
      loaded.taxLedger
        .get(`VAT|${period}`)
        ?.entries.filter(
          (entry) =>
            entry.direction === 'output' &&
            special.includes(entry.code) &&
            entry.taxPoint >= `${month}-01` &&
            entry.taxPoint <= end &&
            inSpecialReturn(entry),
        )
        .map((entry) => `${entry.entryId}|${entry.taxNo}`)
        .filter((id) => !displaced.some((row) => row.id === id)) ?? [],
  );
  ids.push(...brought.map((row) => row.id));
  const rows = ids.length
    ? (
        await tx
          .select()
          .from(taxEntries)
          .where(
            and(
              eq(taxEntries.companyId, companyId),
              eq(taxEntries.tax, 'VAT'),
              eq(taxEntries.direction, 'output'),
              inArray(taxEntries.code, [...special]),
              or(
                and(gte(taxEntries.taxPoint, `${month}-01`), lte(taxEntries.taxPoint, end)),
                inArray(
                  taxEntries.entryId,
                  brought.map((row) => row.entryId),
                ),
              ),
            ),
          )
      ).filter((row) => ids.includes(`${row.entryId}|${row.taxNo}`))
    : [];
  const seller = await sellerDetails(tx, companyId);
  const inputs: ReadSetEntry[] = [
    ...readSet,
    ...brought.map(({ id }) => ({ kind: 'entry' as const, id, version: month })),
    ...(seller ? [{ kind: 'party' as const, id: seller.partyId, version: seller.hash }] : []),
  ];
  const elsewhere = [
    ...new Set(displaced.filter((row) => row.at === month).map((row) => row.month)),
  ].sort();
  return { loaded, rows, seller, inputs, end, elsewhere };
}

/**
 * The special VAT return (D301, OPANAF nr. 592/2016) of a month: the services bought from
 * suppliers not established in Romania by a company outside VAT, in section 4, and those from
 * suppliers established in the EU again in section 4.1. Each line is the supplier's invoice, its
 * value in its currency, the BNR rate at the chargeability the books used for VAT, and the base
 * and VAT rounded to whole lei by the register's rounding (the structure's baza =
 * round(val_valuta × curs_valutar, 0)). Authorizing it locks the month for the VAT it declares, not
 * for the D300's.
 */
export function d301Declaration(
  rules: (tx: Transaction, companyId: string) => Promise<RuleContext>,
  formats: ReturnFormats = returnFormats,
): DeclarationKind {
  return {
    kind: 'D301',
    description: 'Decont special de taxă pe valoarea adăugată (D301)',
    tax: 'VAT',
    period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
    format: (month) => verifiedFormat(formats, 'D301', month, () => `D301 ${d301Namespace}`),
    options: d301Options,
    inputs: async (tx, companyId, month) => (await inputsOf(tx, companyId, month)).inputs,
    async authorization(tx, companyId, { period, summary }) {
      const filed = await rectifiesFiled(tx, companyId, 'D301', period, { waiting: true });
      const said = (summary as { rectification?: boolean } | null)?.rectification ?? false;
      return filed === said
        ? []
        : [
            {
              code: 'D301_RECTIFICATION',
              message: filed
                ? `Decontul special pentru ${periodName(period)} a fost depus după pregătirea acestuia: pregătiți-l din nou, ca decont rectificativ.`
                : `Decontul special pentru ${periodName(period)} nu mai figurează ca depus: pregătiți-l din nou, ca prim decont al lunii.`,
            },
          ];
    },
    async prepare(tx, companyId, month, raw) {
      const options = d301Options.parse(raw);
      const problems: DeclarationProblem[] = [];
      const { loaded, rows, seller, inputs, end, elsewhere } = await inputsOf(tx, companyId, month);
      if (!seller)
        problems.push({
          code: 'SELLER_DETAILS',
          message: 'Înregistrați datele de identificare ale companiei.',
        });
      const misbooked = (await misbookedServices(tx, companyId, loaded.profile, end)).filter(
        ({ taxPoint }) => taxPoint >= `${month}-01`,
      );
      const told = (reversed: boolean) =>
        misbooked
          .filter((item) => item.reversed === reversed)
          .map(({ code, message }) => ({ code, message }));
      problems.push(...told(false));
      const notices = [...told(true), ...(await payerStornos(tx, companyId, loaded, month))];
      const roundToLeu = await rounding(rules, tx, companyId, `${month}-01` as LocalDate, problems);
      const numbers = rows.length
        ? new Map(
            (
              await tx
                .select({ id: documents.id, number: documents.number, date: documents.docDate })
                .from(documents)
                .where(
                  and(
                    eq(documents.companyId, companyId),
                    inArray(documents.id, [
                      ...new Set(rows.flatMap((row) => (row.documentId ? [row.documentId] : []))),
                    ]),
                  ),
                )
            ).map((row) => [row.id, row]),
          )
        : new Map();
      // One line per invoice: its reversal, whenever posted, takes it out.
      const byDocument = new Map<string, (typeof rows)[number][]>();
      for (const row of rows) {
        const key = row.documentId ?? `${row.entryId}|${row.taxNo}`;
        byDocument.set(key, [...(byDocument.get(key) ?? []), row]);
      }
      const lines: D301Line[] = [];
      for (const [documentId, items] of byDocument) {
        const base = items.reduce((sum, item) => sum + item.baseBani, 0n);
        const vat = items.reduce((sum, item) => sum + item.taxBani, 0n);
        if (base === 0n && vat === 0n) continue;
        if (base < 0n || vat < 0n) {
          problems.push({
            code: 'D301_NEGATIVE',
            message: `Factura ${numbers.get(documentId)?.number ?? documentId} are în ${periodName(month)} o valoare negativă, pe care decontul special nu o admite: întrebați organul fiscal cum se declară.`,
          });
          continue;
        }
        const first = items[0]!;
        const document = numbers.get(documentId);
        const attributes = JSON.parse(first.attributes) as Record<string, string>;
        const currency = first.currency ?? 'RON';
        if (!(d301Currencies as readonly string[]).includes(currency)) {
          problems.push({
            code: 'D301_CURRENCY',
            message: `Moneda ${currency} a facturii ${document?.number ?? documentId} nu este în lista declarației 301.`,
          });
          continue;
        }
        const minor = items.reduce((sum, item) => sum + (item.baseMinor ?? item.baseBani), 0n);
        const country = attributes.counterpartyCountry ?? '';
        const line: Omit<D301Line, 'section'> = {
          number: (document?.number ?? attributes.number ?? documentId).slice(0, 20),
          date: document?.date ?? first.taxPoint,
          currencyValue: formatMoney(minor, currency),
          currency,
          rate: first.fxRate ?? '1',
          baseBani: roundToLeu ? roundToLeu(base) * 100n : base,
          vatBani: roundToLeu ? roundToLeu(vat) * 100n : vat,
        };
        lines.push({ ...line, section: 4 });
        if (euVatPrefixes[country] !== undefined && country !== 'RO')
          lines.push({ ...line, section: 5 });
      }
      if (problems.length || !seller || !roundToLeu)
        return { xml: '', inputs, problems, summary: null };
      const details = JSON.parse(seller.details) as Party;
      const [company] = await tx.select().from(companies).where(eq(companies.id, companyId));
      const address = details.address;
      const model: D301 = {
        period: { year: Number(month.slice(0, 4)), month: Number(month.slice(5, 7)) },
        // The return filed first is corrected by one that ticks „Declarație rectificativă” (OPANAF nr.
        // 592/2016, anexa nr. 2 cap. III).
        rectification: await rectifiesFiled(tx, companyId, 'D301', month, { waiting: true }),
        afterReserveCancellation: 0,
        company: {
          cif: company!.cui,
          name: details.name,
          address: [
            ...address.lines,
            address.city,
            address.subdivision
              ? (counties[address.subdivision] ?? address.subdivision)
              : undefined,
          ]
            .filter(Boolean)
            .join(', '),
          ...(options.phone ? { phone: options.phone } : {}),
          ...(options.email ? { email: options.email } : {}),
          bank: options.bank,
          account: options.account,
        },
        // pers_inreg 2 for the holder of the art. 317 code, at the month's end.
        registeredArt317: profileAt(loaded, 'vat.eu', end) === 'special',
        declarant: options.declarant,
        lines,
      };
      // The structure of 04.12.2026 marks such a correction (`d_rec` 2 with `d_recN` 1); the pinned
      // schema and validator do not take it.
      if (model.rectification)
        notices.push({
          code: 'D301_CONFORMITY_NOTICE',
          message:
            'Dacă rectificați ca urmare a unei notificări de conformare, nu folosiți acest decont: deocamdată, un astfel de decont rectificativ se completează și se depune cu formularul ANAF.',
        });
      const checks = checkD301(model).map(({ code, message }) => ({ code, message }));
      // Without a line, no summary carries the reminder of what is still to book.
      const empty = checks.some(({ code }) => code === 'D301_EMPTY');
      if (empty)
        problems.push(
          ...elsewhere.map((origin) => ({
            code: 'D301_OTHER_MONTH',
            message: `Stornarea înregistrată în ${periodName(month)} scoate o achiziție din decontul special pentru ${periodName(origin)}: pregătiți acel decont.`,
          })),
          ...misbooked
            .filter(({ registered, reversed }) => reversed && !registered)
            .map(({ code, message }) => ({ code, message })),
        );
      problems.push(...checks);
      // One filed outside and absent from the books is not cancelled by an empty one.
      if (
        model.rectification &&
        !rows.length &&
        !(await rectifiesFiled(tx, companyId, 'D301', month, { waiting: true, here: true }))
      )
        problems.push({
          code: 'D301_EMPTY',
          message: `Decontul special pentru ${periodName(month)} este depus în afara xFactura, iar achizițiile din el nu sunt în registre: un decont rectificativ fără nicio achiziție ar anula ce ați declarat. Înregistrați întâi achizițiile din decontul depus.`,
        });
      const payable = lines
        .filter((line) => line.section !== 5)
        .reduce((sum, line) => sum + line.vatBani, 0n);
      return {
        xml: problems.length ? '' : writeD301(model),
        inputs,
        problems,
        summary: {
          month,
          registeredArt317: model.registeredArt317,
          ...(model.rectification ? { rectification: true } : {}),
          ...(notices.length ? { notices } : {}),
          lines: lines.map((line) => ({
            section: line.section === 5 ? '4.1' : String(line.section),
            number: line.number,
            date: line.date,
            value: `${line.currencyValue} ${line.currency}`,
            rate: line.rate,
            base: formatMoney(line.baseBani, 'RON'),
            vat: formatMoney(line.vatBani, 'RON'),
          })),
          payable: formatMoney(payable, 'RON'),
        },
      };
    },
  };
}
