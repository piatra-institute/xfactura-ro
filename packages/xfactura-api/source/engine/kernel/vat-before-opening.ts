import { and, asc, eq, sql } from 'drizzle-orm';
import { formatMoney, parseMoney } from 'xfactura-core/money';
import { vatPeriodEnd } from 'xfactura-core/ro/treatments/vat-settlement';
import { periodName } from 'xfactura-core/ro/vat-periods';
import type { Transaction } from '../db/database';
import { entries, proposals } from '../db/schema';
import { entryStands } from './ledger';
import type { VatBeforeOpening, VatDocument } from './vat-returns';
import { treatmentName } from './work-names';

const ron = (bani: bigint) => formatMoney(bani, 'RON');
const bani = (amount: string) => parseMoney(amount, 'RON');

/** The day the books open: its standing opening entry's, whatever balances that one holds. */
export async function booksOpened(tx: Transaction, companyId: string): Promise<string | null> {
  const [row] = await tx
    .select({ date: entries.date })
    .from(entries)
    .innerJoin(
      proposals,
      and(eq(proposals.companyId, entries.companyId), eq(proposals.id, entries.proposalId)),
    )
    .where(
      and(
        eq(entries.companyId, companyId),
        eq(entries.journalCode, 'DESCHIDERE'),
        sql`${proposals.subjectKey} glob 'opening:*'`,
        entryStands('"acc_entries"'),
      ),
    )
    .orderBy(asc(entries.date))
    .limit(1);
  return row?.date ?? null;
}

/** The return of a period, as the question about one filed outside the engine names it. */
export const filedReturnQuestion = (period: string) => ({
  kind: 'obligation.filed',
  subject: { kind: 'obligation', id: `D300/${period}` },
  params: { kind: 'D300', period },
});

/**
 * The VAT of periods that ended before the opening, booked here, by document: the takeover did not
 * bring it, so what the return filed then declared of it is in the opening as well. A storno that
 * a later return declares took the document out of that later period, never out of its own: it is
 * told apart, with whether the document is booked again.
 */
export async function vatBeforeOpening(
  tx: Transaction,
  companyId: string,
  opened: string | null,
): Promise<VatBeforeOpening[]> {
  if (opened === null) return [];
  const rows = await tx.all<{
    period: string;
    own: string;
    document: string | null;
    number: string | null;
    date: string | null;
    description: string;
    vat: string;
    net: string;
    storno: number;
  }>(sql`
    select t.tax_period as period,
      coalesce(json_extract(t.attributes_json, '$.regularizes'),
        json_extract(t.attributes_json, '$.correctsTaxPeriod'), t.tax_period) as own,
      t.document_id as document, d.number, coalesce(d.doc_date, e.date) as date, e.description,
      cast(case t.direction when 'output' then t.ledger_bani else -t.ledger_bani end as text) as vat,
      cast(case t.direction when 'output' then t.base_bani else -t.base_bani end as text) as net,
      json_extract(t.attributes_json, '$.correctsTaxPeriod') is not null
        and substr(p.subject_key, 1, 8) = 'reverse:' as storno
    from acc_tax_entries t
    join acc_entries e on e.company_id = t.company_id and e.id = t.entry_id
    join acc_proposals p on p.company_id = e.company_id and p.id = e.proposal_id
    left join acc_documents d on d.company_id = t.company_id and d.id = t.document_id
    where t.company_id = ${companyId} and t.tax = 'VAT' and t.tax_period is not null
      and t.exigibility is not null
    order by coalesce(d.doc_date, e.date), d.number, e.seq`);
  const found = new Map<
    string,
    Map<string, { name: string; vat: bigint; net: bigint; later: bigint; reversed: boolean }>
  >();
  for (const row of rows) {
    if (vatPeriodEnd(row.own) >= opened) continue;
    const period = found.get(row.own) ?? new Map();
    found.set(row.own, period);
    const key = row.document ?? row.description;
    const item = period.get(key) ?? {
      name: row.document
        ? `documentul${row.number ? ` nr. ${row.number}` : ''} din ${roDay(row.date!)}`
        : `„${row.description}”`,
      vat: 0n,
      net: 0n,
      later: 0n,
      reversed: false,
    };
    period.set(key, item);
    if (row.period === row.own) {
      item.vat += BigInt(row.vat);
      item.net += BigInt(row.net);
    } else {
      item.later += BigInt(row.vat);
      if (row.storno) item.reversed = true;
    }
  }
  return [...found]
    .flatMap(([period, documents]): VatBeforeOpening[] => {
      const held = [...documents.values()].filter(({ vat }) => vat !== 0n);
      if (!held.length) return [];
      return [
        {
          period,
          amount: ron(held.reduce((sum, { vat }) => sum + vat, 0n)),
          documents: held.map(({ name, vat, net, later, reversed }) => ({
            name,
            net: ron(net),
            vat: ron(vat),
            ...(reversed ? { reversed: later === 0n ? 'booked_again' : 'out' } : {}),
          })),
        },
      ];
    })
    .sort((a, b) => vatPeriodEnd(a.period).localeCompare(vatPeriodEnd(b.period)));
}

/** What the accountant's notes already took out of the VAT accounts against revenue or expenses,
 * in bani, until a day: the VAT of before the opening they corrected. */
export async function vatCorrectedByNote(tx: Transaction, companyId: string, until: string) {
  const [row] = await tx.all<{ bani: string | null }>(sql`
    select cast(sum(case l.side when 'D' then l.bani else -l.bani end) as text) as bani
    from acc_lines l
    join acc_entries on acc_entries.company_id = l.company_id and acc_entries.id = l.entry_id
    join acc_proposals p
      on p.company_id = acc_entries.company_id and p.id = acc_entries.proposal_id
    where l.company_id = ${companyId} and p.treatment_id = 'ledger.general'
      and acc_entries.journal_code <> 'DESCHIDERE' and acc_entries.date <= ${until}
      and (l.account like '4423%' or l.account like '4424%') and ${entryStands('"acc_entries"')}
      and exists (select 1 from acc_lines o where o.company_id = l.company_id
        and o.entry_id = l.entry_id and (o.side = l.side) = ((o.bani > 0) = (l.bani > 0))
        and substr(o.account, 1, 1) in ('6', '7'))`);
  return BigInt(row?.bani ?? '0');
}

/** Whether the books hold in a period's VAT some of before the opening: a document of then booked
 * into the return of the period, which that return may have left out. */
export async function holdsVatBeforeOpening(
  tx: Transaction,
  companyId: string,
  period: string,
  opened: string | null,
): Promise<boolean> {
  if (opened === null) return false;
  const rows = await tx.all<{ own: string; vat: string }>(sql`
    select coalesce(json_extract(t.attributes_json, '$.regularizes'),
        json_extract(t.attributes_json, '$.correctsTaxPeriod')) as own,
      cast(sum(case t.direction when 'output' then t.ledger_bani else -t.ledger_bani end) as text)
        as vat
    from acc_tax_entries t
    where t.company_id = ${companyId} and t.tax = 'VAT' and t.tax_period = ${period}
      and t.exigibility is not null
    group by own`);
  return rows.some(
    ({ own, vat }) => own !== null && BigInt(vat) !== 0n && vatPeriodEnd(own) < opened,
  );
}

/**
 * What the debts settled here for periods that ended before the opening change of what is left of
 * the opening's own (4423): what is still open of them, less the VAT the opening already held and
 * no note took out. The payments and the notes count whichever of the two debts they were put on,
 * so no due date decides what the opening still owes. A note takes doubled VAT out with the revenue
 * or the expense on its own side: a debt cancelled to revenue, or the opening's entry, is none.
 */
export async function owedBesideOpening(
  tx: Transaction,
  companyId: string,
  opened: string | null,
): Promise<bigint> {
  if (opened === null) return 0n;
  const rows = await tx.all<{
    origin: string;
    subject: string;
    treatment: string;
    bani: string;
    result: number;
    money: number;
  }>(sql`
    select op.treatment_id as origin, op.subject_key as subject,
      coalesce(rp.treatment_id, p.treatment_id) as treatment,
      cast(case l.side when 'D' then l.bani else -l.bani end as text) as bani,
      exists (select 1 from acc_lines x where x.company_id = l.company_id
        and x.entry_id = l.entry_id and l.entry_id <> o.origin_entry_id
        and (x.side = l.side) = ((x.bani > 0) = (l.bani > 0))
        and substr(x.account, 1, 1) in ('6', '7')) as result,
      exists (select 1 from acc_lines x where x.company_id = l.company_id
        and x.entry_id = l.entry_id and (substr(x.account, 1, 1) = '5'
          or substr(x.account, 1, 4) in ('4424', '4481', '4482'))) as money
    from acc_open_items o
    join acc_lines l on l.company_id = o.company_id and l.open_item_id = o.id
    join acc_entries e on e.company_id = l.company_id and e.id = l.entry_id
    join acc_proposals p on p.company_id = e.company_id and p.id = e.proposal_id
    join acc_entries oe on oe.company_id = o.company_id and oe.id = o.origin_entry_id
    join acc_proposals op on op.company_id = oe.company_id and op.id = oe.proposal_id
    left join acc_entries re on p.treatment_id = 'ledger.reverse'
      and re.company_id = e.company_id and re.id = substr(p.subject_key, 9)
    left join acc_proposals rp on rp.company_id = re.company_id and rp.id = re.proposal_id
    where o.company_id = ${companyId} and o.currency = 'RON'
      and substr(o.control_account, 1, 4) = '4423'
      and (op.treatment_id = 'vat.settle' or oe.journal_code = 'DESCHIDERE')`);
  let open = 0n;
  let settled = 0n;
  let corrected = 0n;
  for (const row of rows) {
    const debt = BigInt(row.bani);
    const own = row.origin === 'vat.settle';
    if (own && vatPeriodEnd(row.subject.split(':')[1]!) >= opened) continue;
    if (own) open -= debt;
    if (own && row.treatment === 'vat.settle') settled -= debt;
    else if (row.treatment === 'ledger.general' && (row.result || (own && !row.money)))
      corrected += debt;
  }
  const doubled = settled - corrected;
  return open - (doubled > 0n ? doubled : 0n);
}

const roDay = (date: string) => date.split('-').reverse().join('.');
const words = (items: readonly string[]) =>
  items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} și ${items.at(-1)}`;
const numbered = (items: readonly string[]) =>
  items.map((item, at) => `${at + 1}. ${item[0]!.toUpperCase()}${item.slice(1)}.`);
const shown = 8;

/** The documents, one on a line. */
export const beforeOpeningList = (items: readonly VatBeforeOpening[]) => {
  const all = items.flatMap(({ period, documents }) =>
    documents.map(
      ({ name, vat, reversed }) =>
        `- ${name}${items.length > 1 ? ` (${periodName(period)})` : ''}: TVA ${vat} lei${
          reversed === 'out' ? ', stornat' : reversed ? ', stornat și înregistrat din nou' : ''
        }`,
    ),
  );
  return [
    ...all.slice(0, shown),
    ...(all.length > shown ? [`- și încă ${all.length - shown}`] : []),
  ].join('\n');
};

/**
 * The steps for VAT of before the opening, by whether the return filed then declared the documents:
 * the opening then holds their VAT already, and else no return does. `settled`: that return is
 * recorded and its VAT settled.
 */
export function beforeOpeningSteps(items: readonly VatBeforeOpening[], settled: boolean): string {
  const documents = items.flatMap((item) => item.documents);
  const name = words(items.map(({ period }) => periodName(period)));
  const many = documents.length > 1;
  const periods = items.length > 1;
  const total = (read: (item: VatDocument) => string) =>
    documents.reduce((sum, item) => sum + bani(read(item)), 0n);
  const vat = total((item) => item.vat);
  const net = total((item) => item.net);
  const recover = vat < 0n;
  const size = (value: bigint) => ron(value < 0n ? -value : value);
  const [the, of, was] = many
    ? ['documentele', 'documentelor', 'erau cuprinse']
    : ['documentul', 'documentului', 'era cuprins'];
  const returns = periods ? `deconturile depuse pentru ${name}` : `decontul depus pentru ${name}`;
  const answered = (complete: string) =>
    `${settled ? 'completați din nou' : 'completați'} mai jos depunerea decontului pentru ${name}${
      periods ? ', pe rând,' : ''
    } și răspundeți „${complete}” la „Toate operațiunile din decont sunt deja înregistrate în xFactura”`;
  const settle = `înregistrați „${treatmentName('vat.settle')}” pentru ${name}`;
  const [account, revenue, taken] = recover
    ? ['4424', 'contul de cheltuieli', '408']
    : ['4423', 'contul de venituri', '418'];
  const [first, second] = recover ? ['credit', 'debit'] : ['debit', 'credit'];
  // Two debts stand on the account: the note belongs to the settlement's, not to the opening's.
  const on = ` (pe poziția deschisă de „${treatmentName('vat.settle')}” pentru ${name}, nu pe cea preluată la deschidere; dacă aceasta este deja închisă de o plată, pe cea rămasă)`;
  const doubled = (only = false) =>
    `TVA apare de două ori, în decontul depus atunci și în înregistrarea de aici; corectați printr-o notă contabilă${
      only
        ? `, numai pentru documentele cuprinse în decont: ${account} în ${first} cu TVA${on}, ${revenue} în ${first} cu suma fără TVA și contul folosit la preluare (de regulă ${taken}) în ${second} cu totalul`
        : `: ${account} în ${first} cu ${size(vat)} lei${on}, ${revenue} în ${first} cu ${size(net)} lei (fără TVA) și contul folosit la preluare (de regulă ${taken}) în ${second} cu ${size(vat + net)} lei`
    }`;
  const again = 'pregătiți din nou decontul de față';
  const verify = `Verificați în ${recover ? 'jurnalul de cumpărări' : 'jurnalul de vânzări'} din programul vechi dacă ${the} ${was} în ${returns}.`;
  const unsettle = settled ? [`stornați regularizarea TVA pentru ${name}`] : [];
  const reversed = documents.filter((item) => item.reversed);
  if (reversed.length) {
    const out = reversed.some((item) => item.reversed === 'out');
    return [
      `${reversed.length > 1 ? 'Unele documente au fost stornate' : 'Un document a fost stornat'}, iar stornarea a scăzut TVA din decontul de față, nu din cel pentru ${name}.`,
      verify,
      'Dacă da:',
      ...numbered([
        ...(settled ? [] : [answered('Da')]),
        ...(out
          ? [
              `înregistrați din nou ${reversed.length > 1 ? 'documentele stornate' : 'documentul stornat'}, dacă vânzarea nu a fost anulată`,
            ]
          : []),
        ...(settled ? [] : [settle]),
        doubled(),
        again,
      ]),
      'Dacă nu:',
      'Nu confirmați diferența și nu depuneți decontul de față: TVA din document nu ar ajunge în niciun decont. Aplicația nu are încă o cale de a muta această TVA în decontul de față; cereți ajutorul contabilului.',
    ].join('\n');
  }
  return [
    verify,
    'Dacă da:',
    ...numbered([...(settled ? [] : [answered('Da'), settle]), doubled(), again]),
    ...(settled
      ? [
          `Dacă în loc de notă confirmați diferența, decontul de față este corect, dar pe ${account} rămân ${size(vat)} lei pe care compania ${recover ? 'nu îi are de recuperat' : 'nu îi datorează'}.`,
        ]
      : []),
    'Dacă nu:',
    ...(settled
      ? ['Nu confirmați diferența: TVA din document nu ar ajunge în niciun decont.']
      : []),
    ...numbered([
      answered('Nu'),
      ...unsettle,
      `stornați înregistrarea ${of}; la „Operațiunea este cuprinsă în decontul depus” răspundeți „Nu”`,
      `înregistrați din nou ${the}, iar TVA intră în primul decont nedepus`,
      again,
    ]),
    ...(many
      ? [
          'Dacă numai unele:',
          ...numbered([
            answered('Nu'),
            ...unsettle,
            'stornați și înregistrați din nou numai documentele care lipseau din decont; la „Operațiunea este cuprinsă în decontul depus” răspundeți „Nu”',
            settle,
            doubled(true),
            again,
          ]),
        ]
      : []),
  ].join('\n');
}
