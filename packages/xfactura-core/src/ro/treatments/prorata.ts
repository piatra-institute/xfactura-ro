import { z } from 'zod';
import {
  ownEntries,
  profileAt,
  vatPeriodOf,
  type AssetState,
  type Effect,
  type Issue,
  type LineSpec,
  type Loaded,
  type TaxEntrySpec,
  type TaxLedgerEntry,
  type Treatment,
} from '../../kernel';
import { formatMoney, parseMoney } from '../../money';
import { questionIssue } from '../../questions/kinds';
import { d300PrintedRow } from '../declarations/d300';
import { RuleGapError, type RuleContext } from '../../rules';
import { addDays, isLocalDate, parseLocalDate, type LocalDate } from '../../time';
import {
  accessoryBases,
  adjustmentCodes,
  definitiveProrata,
  exemptCodes,
  exemptWithDeduction,
  prorataAdjustments,
  prorataCapitalGoodAdjustment,
  prorataShare,
  provisionalProrata,
  type ExemptionBasisId,
  type MixedPurchases,
  type ProrataRule,
} from '../exempt';
import type { CapitalGoodsRule } from '../nonpayers/parameters';
import { immovableAsset, tangibleAsset } from '../nonpayers/regime';
import { assetPart, assetParts, assetPurchase } from './asset-parts';
import { invoiceKinds } from './invoices';
import { standingTaxEntries } from './ledger';

/*
 * The year-end adjustment of a taxable person with mixed operations (Codul fiscal art. 300 alin.
 * (8), (12), (14)–(15)): the definitive pro-rata of the year from the supplies its books hold, the
 * VAT of the year's purchases for both kinds of operations deducted again at it, less what the
 * provisional pro-rata deducted, and the yearly adjustment of capital goods deducted under the
 * pro-rata of an earlier year; booked in the year's last return (D300 rd. 34).
 */

const block = (code: string, message: string, path?: string): Issue => ({
  code,
  severity: 'block',
  message,
  ...(path === undefined ? {} : { path }),
});
const warn = (code: string, message: string): Issue => ({ code, severity: 'ack', message });
const lei = (bani: bigint) => formatMoney(bani, 'RON');
const day = z
  .string()
  .refine((value): boolean => isLocalDate(value))
  .transform((value) => parseLocalDate(value));
const amount = z.string().regex(/^(0|[1-9]\d{0,15})(\.\d{1,2})?$/);

export { invoiceParts } from './asset-parts';

/** Every VAT period of a year, monthly and quarterly: a booking's period followed the
 * `vat.period` fact at the time. */
export const yearPeriods = (year: number) => [
  ...Array.from({ length: 12 }, (_, month) => `${year}-${String(month + 1).padStart(2, '0')}`),
  ...[1, 2, 3, 4].map((quarter) => `${year}-Q${quarter}`),
];
const ledgerOf = (loaded: Loaded, periods: readonly string[]) =>
  periods.flatMap((item) => ownEntries(loaded, item));

function param<T>(
  rules: RuleContext,
  key: string,
  date: LocalDate,
  issues: Issue[],
): T | undefined {
  try {
    return rules.param<T>(key, 'vat_chargeability_date', date);
  } catch (error) {
    if (!(error instanceof RuleGapError)) throw error;
    issues.push(block('RULE_GAP', error.message));
    return undefined;
  }
}

/** A year's sale that art. 300 alin. (7) lit. a)–b) leaves out of the pro-rata: a capital good used
 * in the activity, or a supply to oneself (art. 270 alin. (4), (10), art. 271 alin. (4)); its
 * invoice or credit note, whole or, on an invoice that also sells something else, the part's
 * base without VAT, in lei. */
export const prorataExclusion = z
  .object({
    documentId: z.uuid(),
    kind: z.enum(['capital_good', 'self_supply']),
    amount: amount.optional(),
  })
  .strict();
/** The exclusions as `prorataYear` reads them: the part's base, or null for the whole document. */
export const exclusionsOf = (items: readonly z.infer<typeof prorataExclusion>[]) =>
  new Map(
    items.map((item) => [
      item.documentId,
      item.amount === undefined ? null : parseMoney(item.amount, 'RON'),
    ]),
  );

export const prorataInput = z
  .object({
    year: z.number().int().min(2016).max(2100),
    /** The posting date: in the year's last VAT period, or in the last return before a
     * cancellation of the registration in the year (art. 300 alin. (14) lit. b)). */
    date: day,
    /** The document presenting the computation, attached to the return (alin. (8)). */
    evidenceId: z.uuid(),
    /** The year's sales of capital goods used in the activity and supplies to oneself, left out of
     * both terms (alin. (7) lit. a)–b)). */
    excluded: z.array(prorataExclusion).max(500).default([]),
    /** The year's financial (exempt) or real-estate operations (exempt, or taxed by option) left
     * out of the computation as accessory to the main activity (alin. (7) lit. c); norme pct. 70
     * alin. (3)–(4)), with the analysis that shows the three conditions. */
    accessory: z.array(z.uuid()).max(500).default([]),
    accessoryEvidenceId: z.uuid().optional(),
    /** Sums from the state or local budgets financing exempt or out-of-scope operations, in lei
     * (alin. (6) lit. b), last sentence), with the decision granting them. */
    subsidies: amount.default('0'),
    subsidiesEvidenceId: z.uuid().optional(),
    /** Every capital good held at the year's end and acquired in an earlier year of its
     * adjustment period, with its acquisition invoice and the VAT period it was booked in: those
     * deducted under a pro-rata are adjusted to this year's (alin. (15)). */
    goods: z
      .array(z.object({ assetId: z.uuid(), documentId: z.uuid(), ...assetPart }).strict())
      .max(500)
      .default([]),
    /** The other capital goods of earlier years still in their adjustment period: not deducted
     * under a pro-rata (deducted in full or not at all by their destination, or bought without
     * VAT), which the reviewer confirms. */
    goodsWithoutProrata: z.array(z.uuid()).max(500).default([]),
  })
  .strict()
  .refine((input) => input.accessory.length === 0 || input.accessoryEvidenceId !== undefined, {
    message: 'Atașați analiza care arată că operațiunile sunt accesorii (norme pct. 70 alin. (4)).',
    path: ['accessoryEvidenceId'],
  })
  .refine(
    (input) => {
      const documents = [...input.excluded.map((item) => item.documentId), ...input.accessory];
      return new Set(documents).size === documents.length;
    },
    { message: 'O vânzare se exclude din calcul o singură dată.', path: ['excluded'] },
  )
  .refine((input) => input.subsidies === '0' || input.subsidiesEvidenceId !== undefined, {
    message: 'Atașați decizia de acordare a sumelor de la buget.',
    path: ['subsidiesEvidenceId'],
  });
export type ProrataInput = z.infer<typeof prorataInput>;

/** The day a cancellation of the registration recorded in the year takes effect, if any. */
function cancellationIn(loaded: Loaded, year: number): LocalDate | null {
  const found = loaded.profile.find(
    (fact) =>
      fact.axis === 'vat.status' &&
      fact.value === 'non_vat' &&
      fact.effectiveFrom.startsWith(String(year)) &&
      profileAt(loaded, 'vat.status', addDays(fact.effectiveFrom, -1)) === 'normal_vat',
  );
  return found?.effectiveFrom ?? null;
}

/** A document's supplies in the year, by their right of deduction. */
export interface ProrataDocument {
  withDeduction: bigint;
  withoutDeduction: bigint;
  /** Of those with the right of deduction, the ones abroad. */
  abroad: bigint;
  /** The legal basis of its supplies exempt without the right of deduction. */
  basis: string | undefined;
  number: string;
  partyId: string | null;
  /** What of it sold movable fixed assets its entries name (`assets`). */
  sold: Pick<ProrataDocument, 'withDeduction' | 'withoutDeduction' | 'abroad'> | null;
  /** Taxed by option (art. 292 alin. (3)): a real-estate operation. */
  option: boolean;
}

/** What the year's supplies and purchases hold, from its tax ledger. */
export interface ProrataYear {
  supplies: { withDeduction: bigint; withoutDeduction: bigint; excluded: bigint; abroad: bigint };
  purchases: MixedPurchases[];
  documents: Map<string, ProrataDocument>;
}

/**
 * The year's supplies by their right of deduction (alin. (6)) and its purchases for both kinds of
 * operations, from the tax entries whose tax point is in the year: taxable (S-…, and TI-L under
 * the domestic reverse charge), exempt with the
 * right of deduction (EX-294, EX-EXPORT, EX-IC) and abroad (EXP-…) in the numerator; exempt
 * without it (EX-292) in the denominator only. What alin. (7) leaves out is in neither: the
 * accessory documents (lit. c)) and those of capital goods or to oneself (lit. a)–b), `excluded`:
 * a document whole, or the part of its base given), and, of the documents not listed, the entries
 * that name the movable fixed assets they sold (`assets`), whatever else the invoice sells. A
 * release of VAT on collection is no operation; the invoice counts at its general-rule tax point
 * (alin. (19)).
 */
export function prorataYear(
  entries: readonly TaxLedgerEntry[],
  year: number,
  accessory: ReadonlySet<string>,
  excluded: ReadonlyMap<string, bigint | null> = new Map(),
  assets: ReadonlyMap<string, AssetState> = new Map(),
): ProrataYear {
  const supplies = { withDeduction: 0n, withoutDeduction: 0n, excluded: 0n, abroad: 0n };
  const purchases = new Map<string, MixedPurchases>();
  const documents = new Map<string, ProrataDocument>();
  const seen = new Set<string>();
  for (const entry of entries) {
    // A month and its quarter may both be read: each entry once.
    const id = `${entry.entryId}|${entry.taxNo}`;
    if (seen.has(id)) continue;
    seen.add(id);
    if (!entry.taxPoint.startsWith(String(year)) || entry.attributes.release) continue;
    // A storno of another year's supply or purchase (`correctsTaxPeriod`, ledger.reverse) is that
    // year's: it neither counts in this year's supplies nor takes this year's definitive pro-rata
    // (as a credit note across years would not, PRORATA_CREDIT_YEAR).
    const corrects = entry.attributes.correctsTaxPeriod;
    if (corrects && !corrects.startsWith(String(year))) continue;
    if (entry.direction === 'output') {
      // Taxable supplies, the domestic reverse charge's supplies (TI-L, art. 331) among them.
      const abroad = entry.code.startsWith('EXP-');
      const exempt = entry.code === exemptCodes.noDeduction;
      if (
        !abroad &&
        !exempt &&
        !entry.code.startsWith('S-') &&
        entry.code !== 'TI-L' &&
        !exemptWithDeduction.includes(entry.code)
      )
        continue;
      const parts: Pick<ProrataDocument, 'withDeduction' | 'withoutDeduction' | 'abroad'>[] = [
        supplies,
      ];
      if (entry.documentId) {
        const found: ProrataDocument = documents.get(entry.documentId) ?? {
          withDeduction: 0n,
          withoutDeduction: 0n,
          abroad: 0n,
          basis: undefined,
          number: entry.attributes.number ?? entry.documentId,
          partyId: entry.partyId,
          sold: null,
          option: false,
        };
        documents.set(entry.documentId, found);
        if (exempt) found.basis ??= entry.attributes.exemption;
        if (entry.attributes.option !== undefined) found.option = true;
        parts.push(found);
        if (sellsAssets(entry, assets))
          parts.push((found.sold ??= { withDeduction: 0n, withoutDeduction: 0n, abroad: 0n }));
      }
      for (const part of parts) {
        if (exempt) part.withoutDeduction += entry.baseBani;
        else part.withDeduction += entry.baseBani;
        if (abroad) part.abroad += entry.baseBani;
      }
      continue;
    }
    if (entry.attributes.prorata === undefined) continue;
    const group = purchases.get(entry.code) ?? { code: entry.code, vatBani: 0n, deductedBani: 0n };
    group.vatBani += BigInt(entry.attributes.prorataTax ?? '0');
    group.deductedBani += BigInt(entry.attributes.prorataDeducted ?? '0');
    purchases.set(entry.code, group);
  }
  // What alin. (7) leaves out: a document whole, or a part of one whose supplies are of one kind.
  const left = new Map<string, bigint | null>([...accessory].map((id) => [id, null]));
  for (const [id, bani] of excluded) left.set(id, bani);
  for (const [id, bani] of left) {
    const found = documents.get(id);
    if (!found) continue;
    const taxed = bani !== null && found.withDeduction !== 0n;
    // A credit note's part is what it takes back, so negative like its base.
    const part = found.withDeduction + found.withoutDeduction < 0n ? -(bani ?? 0n) : (bani ?? 0n);
    const without = bani === null ? found.withoutDeduction : taxed ? 0n : part;
    const withRight = bani === null ? found.withDeduction : taxed ? part : 0n;
    supplies.withDeduction -= withRight;
    supplies.withoutDeduction -= without;
    supplies.abroad -= bani === null ? found.abroad : found.abroad === 0n ? 0n : withRight;
    supplies.excluded += withRight + without;
  }
  for (const [id, { sold }] of documents) {
    if (!sold || left.has(id)) continue;
    supplies.withDeduction -= sold.withDeduction;
    supplies.withoutDeduction -= sold.withoutDeduction;
    supplies.abroad -= sold.abroad;
    supplies.excluded += sold.withDeduction + sold.withoutDeduction;
  }
  return {
    supplies,
    purchases: [...purchases.values()].sort((a, b) => a.code.localeCompare(b.code)),
    documents,
  };
}

/** An asset whose sale is a real-estate operation (norme pct. 70 alin. (3)): a building or land. */
const realEstate = (asset: AssetState) => immovableAsset(asset) || asset.account.startsWith('211');

/** Whether a sale's tax entry names the fixed assets it sold (`assets`, their ids), all of them
 * capital goods used in the activity (alin. (7) lit. a)). One that names a building or land is
 * not left out: lit. a) leaves it to lit. c), an accessory operation with its analysis. */
function sellsAssets(entry: TaxLedgerEntry, assets: ReadonlyMap<string, AssetState>): boolean {
  if (!entry.attributes.assets) return false;
  return entry.attributes.assets.split(' ').every((id) => {
    const asset = assets.get(id);
    return asset !== undefined && tangibleAsset(asset.account) && !realEstate(asset);
  });
}

/** The capital goods held at the year's end, put into use in an earlier year. */
const heldGoods = (assets: Iterable<AssetState>, year: number) =>
  [...assets].filter(
    (asset) =>
      tangibleAsset(asset.account) &&
      asset.commissionedOn < `${year}-01-01` &&
      (asset.disposedOn === null || asset.disposedOn > `${year}-12-31`),
  );
/** The years an asset's invoice is looked for in: that of its commissioning and the one before
 * (bought, then installed). */
const invoiceYears = (asset: AssetState) => {
  const year = Number(asset.commissionedOn.slice(0, 4));
  return [year - 1, year];
};

/** The years read for the listed goods: each one's year of acquisition and the ones since. */
const goodYears = (input: Pick<ProrataInput, 'goods' | 'year'>) => [
  ...new Set(
    input.goods.flatMap((good) => {
      const first = Number(good.taxPeriod.slice(0, 4));
      return Array.from({ length: Math.max(input.year - first, 1) }, (_, index) => first + index);
    }),
  ),
];

/** The definitive pro-rata of a year without its adjustment, when what all its supplies give is
 * its provisional pro-rata: the case in which there was nothing to adjust; null otherwise. */
function unadjustedDefinitive(loaded: Loaded, year: number): number | null {
  const provisional = provisionalProrata(loaded.profile, `${year}-12-31` as LocalDate);
  if (!provisional.found || provisional.fact.kind !== 'percent') return null;
  const entries = ledgerOf(loaded, yearPeriods(year));
  const { supplies } = prorataYear(entries, year, new Set(), new Map(), loaded.assets);
  const computed = definitiveProrata({ ...supplies, subsidies: 0n });
  return computed?.percent === provisional.fact.percent ? computed.percent : null;
}

/**
 * The year-end adjustment to the definitive pro-rata (`vat.proRata`): booked in the year's last
 * VAT period, Dr 4426 / Cr 7588 when the definitive deducts more, Dr 635 / Cr 4426 when less
 * (`ro.vat.prorata`), tax entries ADJ-300 by VAT code, D300 rd. 34; a memorandum with the
 * definitive pro-rata when it changes nothing.
 */
export const prorataAdjustment: Treatment<ProrataInput> = {
  id: 'vat.proRata',
  version: 1,
  description:
    'Ajustarea de la sfârșitul anului a taxei deduse pe bază de pro rata provizorie, la pro rata definitivă a anului (art. 300 alin. (8), (14)–(15) din Codul fiscal), înscrisă în decontul ultimei perioade fiscale a anului.',
  input: prorataInput,
  agent: true,
  summary:
    "Adjusts at year end the VAT a company with mixed operations deducted under its provisional pro-rata to the year's definitive pro-rata, in the year's last VAT return.",
  toolset: 'tax',
  dataClasses: ['books', 'tax'],
  subject: (input) => `vat.proRata:${input.year}`,
  plan: (input) => ({
    evidence: [
      input.evidenceId,
      ...(input.accessoryEvidenceId ? [input.accessoryEvidenceId] : []),
      ...(input.subsidiesEvidenceId ? [input.subsidiesEvidenceId] : []),
    ],
    profile: true,
    documents: [
      ...new Set([
        ...input.excluded.map((item) => item.documentId),
        ...input.accessory,
        ...input.goods.map((item) => item.documentId),
      ]),
    ],
    assets: true,
    taxPeriods: [
      ...new Set([
        ...yearPeriods(input.year),
        // Each good's acquisition period and its year's others: the last ones hold the year's
        // definitive pro-rata, all of them the supplies it came from. And the years since, one of
        // which may hold a storno of that adjustment.
        ...goodYears(input).flatMap(yearPeriods),
      ]),
    ].map((item) => ({ tax: 'VAT', period: item })),
  }),
  // The years an unlisted good may have been bought in: whether the books hold any purchase
  // deducted under a pro-rata then.
  followUp(input, loaded) {
    const listed = new Set([
      ...input.goods.map((good) => good.assetId),
      ...input.goodsWithoutProrata,
    ]);
    const years = new Set(
      heldGoods(loaded.assets.values(), input.year)
        .filter((asset) => !listed.has(asset.id))
        .flatMap(invoiceYears),
    );
    for (const read of [input.year, ...goodYears(input)]) years.delete(read);
    return years.size
      ? {
          taxPeriods: [...years]
            .sort()
            .flatMap(yearPeriods)
            .map((item) => ({ tax: 'VAT', period: item })),
        }
      : null;
  },
  evaluate(input, loaded, rules) {
    const issues: Issue[] = [];
    for (const id of [input.evidenceId, input.accessoryEvidenceId, input.subsidiesEvidenceId])
      if (id && !loaded.evidence.has(id))
        issues.push(block('EVIDENCE', 'Documentul justificativ nu este disponibil.', 'evidenceId'));
    const yearEnd = `${input.year}-12-31` as LocalDate;
    const cancelled = cancellationIn(loaded, input.year);
    const lastDay = cancelled ? addDays(cancelled, -1) : yearEnd;
    if (!input.date.startsWith(String(input.year)))
      issues.push(block('DATE', `Ajustarea se înregistrează în anul ${input.year}.`, 'date'));
    else if (vatPeriodOf(loaded, input.date) !== vatPeriodOf(loaded, lastDay))
      issues.push(
        block(
          'DATE',
          `Ajustarea se înscrie în decontul ultimei perioade fiscale a anului (${vatPeriodOf(loaded, lastDay)}${cancelled ? `, ultima înainte de anularea înregistrării din ${cancelled}` : ''}), art. 300 alin. (14) lit. b) din Codul fiscal.`,
          'date',
        ),
      );
    if (
      profileAt(loaded, 'vat.status', input.date > lastDay ? lastDay : input.date) !== 'normal_vat'
    )
      issues.push(
        block(
          'NOT_VAT_PAYER',
          'Pro rata o aplică persoanele înregistrate în scopuri de TVA.',
          'date',
        ),
      );
    const rule = param<ProrataRule>(rules, 'ro.vat.prorata', input.date, issues);
    const provisional = provisionalProrata(loaded.profile, lastDay);
    if (!provisional.found)
      issues.push(
        questionIssue(
          'PRORATA_MISSING',
          `Pro rata provizorie a anului ${input.year} nu este înregistrată (vat.prorata): ea se comunică organului fiscal până la 25 ianuarie (art. 300 alin. (9) din Codul fiscal).`,
          {
            kind: 'profile.fact',
            subject: { kind: 'profile', id: `vat.prorata/${input.year}` },
            params: { axis: 'vat.prorata', from: `${input.year}-01-01` },
          },
        ),
      );
    else if (provisional.fact.kind === 'special')
      issues.push(
        block(
          'PRORATA_SPECIAL',
          'Pro rata specială aprobată sau impusă de Ministerul Finanțelor (art. 300 alin. (16)–(18)) se calculează pe sectoare sau pe operațiunile deciziei: nu este încă acoperită.',
        ),
      );
    else if (provisional.fact.kind === 'opted_out')
      issues.push(
        block(
          'PRORATA_OPTED_OUT',
          'Compania a optat să nu deducă TVA aferentă achizițiilor destinate ambelor feluri de operațiuni (art. 300 alin. (20)): nu se ajustează nimic.',
        ),
      );
    const accessory = new Set(input.accessory);
    const yearEntries = ledgerOf(loaded, yearPeriods(input.year));
    const listedOut = exclusionsOf(input.excluded);
    const year = prorataYear(yearEntries, input.year, accessory, listedOut, loaded.assets);
    // With the sales whose entries name the assets sold.
    const exclusions = new Set([
      ...[...year.documents].filter(([, found]) => found.sold).map(([id]) => id),
      ...listedOut.keys(),
    ]);
    input.excluded.forEach((item, index) => {
      const record = loaded.documents.get(item.documentId);
      const found = year.documents.get(item.documentId);
      const path = `excluded.${index}`;
      if (
        !record ||
        (record.kind !== invoiceKinds.sale && record.kind !== invoiceKinds.saleCredit) ||
        !found
      ) {
        issues.push(
          block(
            'PRORATA_EXCLUDED',
            'Documentul indicat nu este o vânzare din anul ajustării.',
            path,
          ),
        );
        return;
      }
      // A building or land, by its exemption or by the assets its entry names; a financial
      // operation: lit. a) leaves them to lit. c).
      const immovables = yearEntries.some(
        (entry) =>
          entry.documentId === item.documentId &&
          (entry.attributes.assets ?? '').split(' ').some((id) => {
            const asset = loaded.assets.get(id);
            return asset !== undefined && realEstate(asset);
          }),
      );
      if (
        item.kind === 'capital_good' &&
        (immovables ||
          found.option ||
          (accessoryBases as readonly string[]).includes(found.basis ?? ''))
      ) {
        issues.push(
          block(
            'PRORATA_EXCLUDED',
            `Factura ${found.number} este o operațiune imobiliară sau financiar-bancară: nu se exclude ca vânzare a unui bun de capital, ci doar dacă este accesorie activității principale, cu analiza care arată condițiile îndeplinite (art. 300 alin. (7) lit. a) și c) din Codul fiscal, normele pct. 70 alin. (3) și (4)). Altfel rămâne în calcul.`,
            path,
          ),
        );
        return;
      }
      if (item.amount === undefined) return;
      const part = parseMoney(item.amount, 'RON');
      const signed = found.withDeduction + found.withoutDeduction;
      const base = signed < 0n ? -signed : signed;
      if (found.withDeduction !== 0n && found.withoutDeduction !== 0n)
        issues.push(
          block(
            'PRORATA_EXCLUDED',
            `Factura ${found.number} are operațiuni cu și fără drept de deducere: nu se poate exclude din calcul doar o parte din ea.`,
            path,
          ),
        );
      else if (part === 0n || part > base)
        issues.push(
          block(
            'PRORATA_EXCLUDED',
            `Partea exclusă (${lei(part)} lei) trebuie să fie mai mare decât zero și cel mult baza facturii ${found.number} (${lei(base)} lei).`,
            path,
          ),
        );
    });
    const sold = [...loaded.assets.values()].filter(
      (asset) =>
        tangibleAsset(asset.account) && asset.disposedOn?.startsWith(String(input.year)) === true,
    );
    if (exclusions.size || sold.length) {
      const names = (assets: readonly AssetState[]) =>
        assets.map((asset) => `${asset.number} ${asset.name}`).join(', ');
      const movable = sold.filter((asset) => !realEstate(asset));
      const immovable = sold.filter(realEstate);
      const numbers = [...exclusions].map((id) => year.documents.get(id)?.number ?? id).join(', ');
      issues.push({
        ...warn(
          'PRORATA_CAPITAL_GOODS',
          `${movable.length ? `Mijloace fixe scoase din funcțiune în ${input.year}: ${names(movable)}. ` : ''}${immovable.length ? `Clădiri și terenuri ieșite în ${input.year}: ${names(immovable)}; vânzarea lor se exclude doar ca operațiune accesorie (alin. (7) lit. c)). ` : ''}${numbers ? `Facturi excluse din calcul: ${numbers}.` : 'Nicio vânzare nu este exclusă din calcul.'} ${input.excluded.some((item) => item.kind === 'capital_good') ? 'Vânzarea unei clădiri sau a unui teren, inclusiv cu TVA (construcție nouă sau taxare prin opțiune), nu se exclude ca bun de capital, oricum ar fi denumit bunul în fișa lui, ci doar ca operațiune accesorie, cu analiza ei: confirmați că nicio factură exclusă ca bun de capital nu este una dintre acestea. ' : ''}Vânzarea bunurilor de capital folosite în activitate și livrările sau prestările către sine nu intră în pro rata (art. 300 alin. (7) lit. a) și b) din Codul fiscal). Confirmați că lista facturilor excluse este completă.`,
        ),
        path: 'excluded',
      });
    }
    // A credit note to the buyer of an excluded sale, still in the computation: the year's
    // entries do not say which invoice it reduces.
    const buyers = new Set(
      [...exclusions].flatMap((id) => {
        const found = year.documents.get(id);
        return found?.partyId && found.withDeduction + found.withoutDeduction > 0n
          ? [found.partyId]
          : [];
      }),
    );
    const notes = [...year.documents].filter(
      ([id, found]) =>
        found.partyId !== null &&
        buyers.has(found.partyId) &&
        !exclusions.has(id) &&
        !accessory.has(id) &&
        found.withDeduction + found.withoutDeduction < 0n,
    );
    if (notes.length)
      issues.push({
        ...warn(
          'PRORATA_EXCLUDED_CREDIT',
          `Clienții facturilor excluse au primit și note de credit rămase în calcul: ${notes.map(([, found]) => found.number).join(', ')}. Dacă o notă reduce o vânzare exclusă, excludeți-o și pe ea, altfel scade cifra de afaceri a celorlalte operațiuni. Confirmați.`,
        ),
        path: 'excluded',
      });
    for (const id of input.accessory) {
      const record = loaded.documents.get(id);
      const found = year.documents.get(id);
      if (!record || record.kind !== invoiceKinds.sale || !found)
        issues.push(
          block(
            'ACCESSORY',
            'Documentul indicat nu este o vânzare din anul ajustării.',
            'accessory',
          ),
        );
      // A taxed one is a real-estate operation under the option to tax, confirmed below.
      else if (
        found.withoutDeduction !== 0n &&
        !(accessoryBases as readonly string[]).includes(found.basis ?? '')
      )
        issues.push(
          block(
            'ACCESSORY',
            `Factura ${found.number} (${found.basis ?? 'fără temei'}) nu este o operațiune financiar-bancară sau imobiliară: doar acestea se exclud din calcul când sunt accesorii (art. 300 alin. (7) lit. c) din Codul fiscal).`,
            'accessory',
          ),
        );
    }
    if (input.accessory.length) {
      // Each as `prorataYear` left it out.
      const accessoryBani = [...accessory].reduce((sum, id) => {
        const found = year.documents.get(id);
        return sum + (found ? found.withDeduction + found.withoutDeduction : 0n);
      }, 0n);
      issues.push(
        warn(
          'PRORATA_ACCESSORY',
          `Operațiunile excluse ca accesorii (${lei(accessoryBani)} lei) sunt operațiuni imobiliare sau operațiuni financiar-bancare scutite și îndeplinesc cumulativ condițiile normelor pct. 70 alin. (4): resurse tehnice și personal limitate, nelegate direct de activitatea principală, achiziții și TVA aferente nesemnificative. Confirmați.`,
        ),
      );
    }
    if (year.supplies.abroad !== 0n)
      issues.push(
        warn(
          'PRORATA_ABROAD',
          `Operațiunile cu locul în străinătate (${lei(year.supplies.abroad)} lei) sunt la numărător: dau drept de deducere dacă ar fi taxabile în România (art. 297 alin. (4) lit. b) din Codul fiscal). Confirmați că nu sunt operațiuni care ar fi scutite.`,
        ),
      );
    const subsidies = parseMoney(input.subsidies, 'RON');
    const definitive = definitiveProrata({
      withDeduction: year.supplies.withDeduction,
      withoutDeduction: year.supplies.withoutDeduction,
      subsidies,
      excluded: year.supplies.excluded,
    });
    if (!definitive)
      issues.push(
        block(
          'PRORATA_NO_SUPPLIES',
          `Anul ${input.year} nu are livrări sau prestări: pro rata estimată se regularizează la sfârșitul primului an cu livrări (art. 300 alin. (10) lit. d) și alin. (13)), ceea ce nu este încă acoperit.`,
        ),
      );

    // Capital goods of earlier years deducted under a pro-rata (alin. (15)).
    const capital = param<CapitalGoodsRule>(rules, 'ro.vat.capital_goods', input.date, issues);
    const listed = new Set(input.goods.map((good) => good.assetId));
    const without = new Set(input.goodsWithoutProrata);
    const documented = new Set(input.goods.map((good) => good.documentId));
    const direct: string[] = [];
    const doubtful: string[] = [];
    for (const asset of heldGoods(loaded.assets.values(), input.year)) {
      if (listed.has(asset.id) || !capital) continue;
      const years = immovableAsset(asset) ? capital.immovable : capital.movable;
      if (Number(asset.commissionedOn.slice(0, 4)) + years <= input.year) continue;
      // A good nobody listed is doubtful only when a purchase of its time, of no listed good, was
      // deducted under a pro-rata; otherwise the books show none it could be.
      const mixed =
        !without.has(asset.id) &&
        ledgerOf(loaded, invoiceYears(asset).flatMap(yearPeriods)).some(
          (entry) =>
            entry.direction === 'input' &&
            entry.attributes.prorata !== undefined &&
            !documented.has(entry.documentId ?? ''),
        );
      (mixed ? doubtful : direct).push(`${asset.number} ${asset.name}`);
    }
    if (doubtful.length)
      issues.push(
        block(
          'CAPITAL_GOOD_UNLISTED',
          `Mijloace fixe din anii anteriori, încă în perioada de ajustare: ${doubtful.join(', ')}. În anii achiziției lor s-a dedus TVA și pe bază de pro rata: indicați factura de achiziție a celor deduse astfel și separat mijloacele fixe la care TVA nu s-a dedus pe bază de pro rata. Calculul pro ratei le propune pe amândouă din fișele mijloacelor fixe.`,
          'goods',
        ),
      );
    if (direct.length)
      issues.push({
        ...warn(
          'PRORATA_GOODS_DIRECT',
          `Nu se ajustează cu pro rata: ${direct.join(', ')}. Confirmați că TVA de la achiziția lor nu s-a dedus pe bază de pro rata; pentru un bun dedus astfel înainte de începerea registrelor, ajustarea anuală (art. 300 alin. (15) din Codul fiscal) nu este încă acoperită.`,
        ),
        path: 'goodsWithoutProrata',
      });
    for (const id of input.goodsWithoutProrata) {
      const asset = loaded.assets.get(id);
      if (!asset || !tangibleAsset(asset.account) || listed.has(id))
        issues.push(
          block(
            'ASSET',
            listed.has(id)
              ? 'Un mijloc fix se indică o singură dată: fie cu factura lui, dedusă pe bază de pro rata, fie printre cele nededuse astfel.'
              : 'Mijlocul fix nu este un activ corporal din registru.',
            'goodsWithoutProrata',
          ),
        );
    }
    const goodAdjustments: { code: string; bani: bigint; line: string; assetId: string }[] = [];
    if (listed.size !== input.goods.length)
      issues.push(block('GOODS', 'Un bun de capital se indică o singură dată.', 'goods'));
    const parts = assetParts(input.goods, loaded, rules, issues);
    for (const good of input.goods) {
      const asset = loaded.assets.get(good.assetId);
      if (!asset || !tangibleAsset(asset.account)) {
        issues.push(
          block('ASSET', 'Mijlocul fix nu este un activ corporal din registru.', 'goods'),
        );
        continue;
      }
      const acquisition = assetPurchase(loaded, good.documentId, good.taxPeriod);
      if (!acquisition.length) {
        issues.push(
          block(
            'ASSET_VAT',
            `Factura de achiziție a mijlocului fix ${asset.number} nu are TVA în perioada ${good.taxPeriod}.`,
            'goods',
          ),
        );
        continue;
      }
      const acquiredYear = Number(acquisition[0]!.taxPoint.slice(0, 4));
      if (acquiredYear >= input.year) {
        issues.push(
          block(
            'ASSET_YEAR',
            `Mijlocul fix ${asset.number} este achiziționat în ${acquiredYear}: ajustarea anului o cuprinde (art. 300 alin. (14)); separat se indică doar bunurile din anii anteriori.`,
            'goods',
          ),
        );
        continue;
      }
      const part = parts.get(asset.id);
      if (!part) continue; // refused above (ASSET_VAT_SHARE)
      if (!part.prorata) continue; // allocated directly: art. 305 alin. (4) lit. a)'s, not here
      const vat = part.vatBani;
      // The deduction at the definitive pro-rata of the acquisition's year, as its adjustment
      // that stands recorded it.
      const booked = standingTaxEntries(
        [...loaded.taxLedger.values()].flatMap((item) => item.entries),
      )
        .filter(
          (entry) =>
            entry.code === adjustmentCodes.prorata &&
            entry.attributes.year === String(acquiredYear),
        )
        .at(-1);
      // Without one, the year whose definitive pro-rata, from all its supplies, is the provisional
      // it deducted at: nothing was to adjust, so its deduction is the definitive one.
      const history = booked?.attributes.definitive
        ? Number(booked.attributes.definitive)
        : unadjustedDefinitive(loaded, acquiredYear);
      if (history !== null && !booked?.attributes.definitive)
        issues.push(
          warn(
            'PRORATA_GOOD_EQUAL',
            `Anul ${acquiredYear}, în care s-a achiziționat ${asset.number}, nu are ajustarea la pro rata definitivă în registre, iar pro rata calculată din toate vânzările lui este egală cu cea provizorie (${history}%). Confirmați că aceasta este pro rata definitivă a anului ${acquiredYear}.`,
          ),
        );
      if (history === null) {
        issues.push(
          block(
            'PRORATA_GOOD_HISTORY',
            `Pro rata definitivă a anului ${acquiredYear}, în care s-a achiziționat ${asset.number}, nu este înregistrată în registre: înregistrați întâi ajustarea anului ${acquiredYear}.`,
            'goods',
          ),
        );
        continue;
      }
      const years = immovableAsset(asset) ? capital?.immovable : capital?.movable;
      if (!years || acquiredYear + years <= input.year) continue;
      if (!definitive) continue;
      const adjustment = prorataCapitalGoodAdjustment(
        {
          assetId: asset.id,
          number: asset.number,
          vatBani: vat,
          deductedBani: prorataShare(vat, history),
          years,
        },
        definitive.percent,
      );
      goodAdjustments.push({ code: part.code, ...adjustment });
    }
    if (
      issues.some((issue) => issue.severity === 'block') ||
      !rule ||
      !definitive ||
      !provisional.found ||
      provisional.fact.kind !== 'percent'
    )
      return { effect: null, issues };

    const adjustments = prorataAdjustments(year.purchases, definitive.percent);
    const byCode = new Map<string, bigint>();
    for (const item of [...adjustments, ...goodAdjustments])
      byCode.set(item.code, (byCode.get(item.code) ?? 0n) + item.bani);
    const total = [...byCode.values()].reduce((sum, value) => sum + value, 0n);
    const taxPeriod = vatPeriodOf(loaded, input.date);
    const lines: LineSpec[] = [];
    const taxEntries: TaxEntrySpec[] = [];
    // With nothing to adjust, a memorandum: the definitive pro-rata is a fact of the year that its
    // return's header, the next years' capital goods (alin. (15)) and the worklist read.
    const nothing = [...byCode.values()].every((value) => value === 0n);
    const amounts: [string, bigint][] = nothing
      ? [[[...byCode.keys()].sort()[0] ?? '', 0n]]
      : [...byCode].filter(([, bani]) => bani !== 0n).sort(([a], [b]) => a.localeCompare(b));
    for (const [code, bani] of amounts) {
      if (bani > 0n) {
        lines.push({ account: '4426', side: 'D', bani });
        lines.push({ account: rule.income, side: 'C', bani });
      } else if (bani < 0n) {
        lines.push({ account: rule.expense, side: 'D', bani: -bani });
        lines.push({ account: '4426', side: 'C', bani: -bani });
      }
      taxEntries.push({
        key: code ? `vat:${code}` : 'vat',
        tax: 'VAT',
        code: adjustmentCodes.prorata,
        direction: 'input',
        baseBani: 0n,
        taxBani: bani,
        deductibleBani: bani,
        ledgerBani: bani,
        ...(nothing ? {} : { line: bani > 0n ? lines.length - 2 : lines.length - 1 }),
        taxPoint: input.date,
        exigibility: input.date,
        taxPeriod,
        attributes: {
          year: String(input.year),
          provisional: String(provisional.fact.percent),
          definitive: String(definitive.percent),
          ...(code ? { rate: code.replace(/^S-/, '') } : {}),
        },
      });
    }
    const effect: Effect = {
      schema: 'effect@1',
      date: input.date,
      journalClass: nothing ? 'memo' : 'general',
      journalCode: 'TVA',
      description: `Ajustarea TVA deduse la pro rata definitivă a anului ${input.year} (${definitive.percent}%)`,
      lines,
      openItems: [],
      taxEntries,
      schedules: [],
      explanation: {
        summary: nothing
          ? `Pro rata definitivă a anului ${input.year} este ${definitive.percent}% (provizorie ${provisional.fact.percent}%): nu este nimic de ajustat; se consemnează pro rata definitivă, fără notă contabilă.`
          : `Pro rata definitivă ${definitive.percent}% (provizorie ${provisional.fact.percent}%): ajustare ${lei(total < 0n ? -total : total)} lei ${total < 0n ? 'în favoarea bugetului' : 'în favoarea firmei'}, decontul ${taxPeriod}, rd. ${d300PrintedRow('R31_2', taxPeriod) ?? '34'} (art. 300 alin. (14) din Codul fiscal).`,
        details: {
          year: input.year,
          provisional: provisional.fact.percent,
          definitive: {
            percent: definitive.percent,
            exact: definitive.exact,
            numerator: lei(definitive.numerator),
            denominator: lei(definitive.denominator),
          },
          lines: [
            ...definitive.lines,
            ...adjustments.map((item) => item.line),
            ...goodAdjustments.map((item) => item.line),
          ],
          accessory: input.accessory,
          ...(exclusions.size
            ? {
                excluded: [
                  ...input.excluded.map(({ documentId, kind, amount: part }) => ({
                    documentId,
                    kind,
                    ...(part === undefined ? {} : { amount: part }),
                  })),
                  ...[...exclusions]
                    .filter((id) => !input.excluded.some((item) => item.documentId === id))
                    .map((documentId) => ({ documentId, kind: 'capital_good' })),
                ],
              }
            : {}),
        },
      },
    };
    return { effect, issues };
  },
};

/** The bases an accessory supply may have (art. 300 alin. (7) lit. c)). */
export const prorataAccessoryBases: readonly ExemptionBasisId[] = accessoryBases;
