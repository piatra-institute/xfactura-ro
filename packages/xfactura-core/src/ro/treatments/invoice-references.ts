import type { AnswerRecord, Issue, JsonValue, Loaded } from '../../kernel';
import { divRound, formatMoney, parseMoney, parseScaled } from '../../money';
import { questionIssue, questionKinds } from '../../questions/kinds';
import { namesInvoice, type InvoiceDocument } from '../../ubl/invoice-document';

/*
 * What a document says of the invoices it refers to: which original invoice each line of a credit
 * note corrects, which advance a final invoice deducts, and whether a discount for paying early is
 * a financial or a trade one. The document is read, never guessed:
 * a reference it gives, a number it writes, or a person's answer to the question the engine asks
 * when it gives neither.
 */

const block = (code: string, message: string, path?: string): Issue => ({
  code,
  severity: 'block',
  message,
  ...(path === undefined ? {} : { path }),
});

/** A VAT category as invoice allocations name it: `S-21`, `O`, `E`. */
export const vatKey = (category: string, rate: string | null) =>
  category === 'S' ? `S-${rate}` : category;

/** Numbers in Romanian enumeration: «A», «A și B», «A, B și C». */
export function listed(items: readonly string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} și ${items.at(-1)}`;
}

/** A text quoted in a question, cut to a length a question holds. */
const quoted = (text: string, max: number) =>
  `„${text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text}”`;

/**
 * The answer a person gave to a `choice` question about a document, asked in exactly these words,
 * when the proposal's basis cites it; the latest by the engine's time, the answer's id breaking a
 * tie.
 */
export function choiceAnswer(
  loaded: Loaded,
  documentId: string,
  question: string,
): { value: string; record: AnswerRecord } | null {
  let found: { value: string; record: AnswerRecord } | null = null;
  for (const record of loaded.answers.values()) {
    if (
      record.kind !== questionKinds.choice.id ||
      record.subject.kind !== 'document' ||
      record.subject.id !== documentId
    )
      continue;
    const params = record.params as { question?: unknown } | null;
    const value = record.value as { value?: unknown } | null;
    if (params?.question !== question || typeof value?.value !== 'string') continue;
    if (
      !found ||
      found.record.answeredAt < record.answeredAt ||
      (found.record.answeredAt === record.answeredAt && found.record.answerId < record.answerId)
    )
      found = { value: value.value, record };
  }
  return found;
}

/** A question with fixed options about a document, as a blocking issue. */
function choiceIssue(
  code: string,
  documentId: string,
  question: string,
  options: { value: string; label: string }[],
): Issue {
  return questionIssue(code, question, {
    kind: 'choice',
    subject: { kind: 'document', id: documentId },
    params: { question, options },
  });
}

/** A question no longer than the 500 characters a `choice` holds: the quoted text is cut first. */
function fitted(build: (quoteMax: number) => string): string {
  for (const max of [120, 60, 30]) {
    const text = build(max);
    if (text.length <= 500) return text;
  }
  return build(12).slice(0, 500);
}

export interface CreditOriginal {
  id: string;
  body: InvoiceDocument;
}

/** How a credit note's line was tied to the invoice it corrects. */
export type LineTie = {
  line: string;
  /** Index in the originals. */
  original: number;
  by: 'reference' | 'number' | 'content' | 'answer';
  answer?: { questionId: string; answerId: string };
};

const normalized = (text: string) => text.trim().replace(/\s+/g, ' ').toUpperCase();

/**
 * Ties each line of a credit note that corrects several invoices to the one it corrects, in this
 * order: what the line itself names (its own reference, or an invoice number its note or name
 * writes), when it names exactly one of them; else the one invoice that has a line of the same
 * description in the same VAT category; else the answer a person gave. A line that names several,
 * or none while its description is on several invoices or on none, is a question that says which.
 */
export function tieCreditLines(
  credit: CreditOriginal,
  originals: readonly CreditOriginal[],
  loaded: Loaded,
): { ties: LineTie[]; issues: Issue[] } {
  const ties: LineTie[] = [];
  const issues: Issue[] = [];
  const all = originals.map((_, index) => index);
  const numbers = (indexes: readonly number[]) =>
    listed(indexes.map((index) => originals[index]!.body.number));
  for (const line of credit.body.lines) {
    const named = new Set<number>();
    for (const reference of line.invoiceReferences ?? []) {
      const index = originals.findIndex((item) => item.body.number === reference.number);
      if (index >= 0) named.add(index);
    }
    originals.forEach((item, index) => {
      if ([line.note ?? '', line.description].some((text) => namesInvoice(text, item.body.number)))
        named.add(index);
    });
    if (named.size === 1) {
      const [original] = [...named];
      ties.push({
        line: line.id,
        original: original!,
        by: line.invoiceReferences?.some(
          (reference) => reference.number === originals[original!]!.body.number,
        )
          ? 'reference'
          : 'number',
      });
      continue;
    }
    const key = vatKey(line.vatCategory, line.vatRate);
    const described = all.filter((index) =>
      originals[index]!.body.lines.some(
        (other) =>
          vatKey(other.vatCategory, other.vatRate) === key &&
          normalized(other.description) === normalized(line.description),
      ),
    );
    if (!named.size && described.length === 1) {
      ties.push({ line: line.id, original: described[0]!, by: 'content' });
      continue;
    }
    const candidates = named.size
      ? [...named].sort((a, b) => a - b)
      : described.length
        ? described
        : all;
    const reason = named.size
      ? `linia menționează facturile ${numbers(candidates)}`
      : described.length
        ? `linia nu menționează factura pe care o corectează, iar descrierea ei apare pe facturile ${numbers(described)}`
        : `linia nu menționează factura pe care o corectează, iar descrierea ei nu apare pe niciuna dintre facturile ${numbers(all)}`;
    const question = fitted(
      (max) =>
        `Nota de credit ${credit.body.number}, linia ${line.id} (${quoted(line.description, max)}, ${line.net} ${credit.body.currency === 'RON' ? 'lei' : credit.body.currency}): ${reason}. Ce factură corectează această linie?`,
    );
    const answer = choiceAnswer(loaded, credit.id, question);
    const chosen = answer
      ? candidates.find((index) => originals[index]!.id === answer.value)
      : undefined;
    if (chosen !== undefined) {
      ties.push({
        line: line.id,
        original: chosen,
        by: 'answer',
        answer: { questionId: answer!.record.questionId, answerId: answer!.record.answerId },
      });
      continue;
    }
    issues.push(
      choiceIssue(
        'CREDIT_LINE_ORIGINAL',
        credit.id,
        question,
        candidates.map((index) => ({
          value: originals[index]!.id,
          label: `Factura ${originals[index]!.body.number} din ${originals[index]!.body.issueDate}`,
        })),
      ),
    );
  }
  return { ties, issues };
}

/**
 * A document's VAT categories checked against its own lines: each category's base is the sum of
 * its lines less its allowances plus its charges (a difference is refused), and its VAT, at its
 * rate, the base times the rate rounded half away from zero to the ban. EN 16931 tolerates a VAT
 * less than one unit of the currency away from it (BR-CO-17): such a difference is for the
 * reviewer to confirm, a larger one is refused. Amounts in the document's minor units.
 */
export function checkedCategories(body: InvoiceDocument): {
  issues: Issue[];
  categories: { key: string; base: bigint; tax: bigint; computed: bigint }[];
} {
  const minor = (value: string) => parseMoney(value, body.currency);
  const unit = body.currency === 'RON' ? 'lei' : body.currency;
  const issues: Issue[] = [];
  const categories = body.taxes.map((tax) => {
    const key = vatKey(tax.category, tax.rate);
    const lines = body.lines
      .filter((line) => vatKey(line.vatCategory, line.vatRate) === key)
      .reduce((sum, line) => sum + minor(line.net), 0n);
    const adjusted = (body.documentAdjustments ?? [])
      .filter((row) => vatKey(row.vatCategory, row.vatRate) === key)
      .reduce((sum, row) => sum + (row.charge ? minor(row.amount) : -minor(row.amount)), 0n);
    const base = minor(tax.base);
    if (lines + adjusted !== base)
      issues.push(
        block(
          'TAX_BREAKDOWN',
          `Baza categoriei ${key} din document (${tax.base} ${unit}) diferă de suma liniilor, reducerilor și majorărilor ei (${formatMoney(lines + adjusted, body.currency)} ${unit}).`,
        ),
      );
    const computed =
      tax.category === 'S' && tax.rate !== null
        ? divRound(base * parseScaled(tax.rate, 4), 1_000_000n, 'halfAwayFromZero')
        : 0n;
    const stated = minor(tax.tax);
    const gap = stated > computed ? stated - computed : computed - stated;
    const tolerance = parseMoney('1', body.currency);
    if (gap >= tolerance)
      issues.push(
        block(
          'TAX_BREAKDOWN',
          `TVA aferentă categoriei ${key} din document (${formatMoney(stated, body.currency)} ${unit}) diferă cu ${formatMoney(gap, body.currency)} ${unit} de TVA calculată din baza ei (${formatMoney(computed, body.currency)} ${unit}); standardul european admite o diferență mai mică de ${formatMoney(tolerance, body.currency)} ${unit} (BR-CO-17).`,
        ),
      );
    else if (gap > 0n)
      issues.push({
        code: 'VAT_COMPUTED',
        severity: 'ack',
        message: `TVA aferentă categoriei ${key} din document (${formatMoney(stated, body.currency)} ${unit}) diferă de TVA calculată din baza ei (${formatMoney(computed, body.currency)} ${unit}): se înregistrează TVA din document. Confirmați.`,
        details: { category: key, stated: tax.tax, computed: formatMoney(computed, body.currency) },
      });
    return { key, base, tax: stated, computed };
  });
  return { issues, categories };
}

/** A part of a final invoice that may deduct an advance: a negative line, or an allowance (BG-20).
 * `minor` is the deducted amount, positive. */
export interface AdvanceDeduction {
  kind: 'line' | 'allowance';
  /** The line's id, or the allowance's position (1-based). */
  ref: string;
  /** What the person reads: «linia 2 („Avans încasat”)», «reducerea „Avans V-AV1”». */
  label: string;
  text: string;
  key: string;
  minor: bigint;
  /** It speaks of an advance, or names the invoice of an advance the input names: a settlement,
   * unless the partner holds no open advance or the owner answers that it is a discount.
   * Otherwise (a discount, say) it is one only if parts book it so. */
  explicit: boolean;
}

// The word for an advance, whole or inflected («avansul», «avansurile»), never «avansat».
const advanceWord = /(^|[^\p{L}])avans(ul|ului|uri|urile|urilor)?(?!\p{L})/iu;

/**
 * What of a final invoice may deduct an advance: each negative line and each allowance, explicit
 * when its text speaks of an advance or names the invoice of one of `advanceInvoices`.
 */
export function advanceDeductions(
  body: InvoiceDocument,
  advanceInvoices: readonly string[],
): AdvanceDeduction[] {
  if (body.documentType !== 'invoice') return [];
  const minor = (value: string) => parseMoney(value.replace(/^-/, ''), body.currency);
  const explicit = (text: string) =>
    advanceWord.test(text) || advanceInvoices.some((number) => namesInvoice(text, number));
  return [
    ...body.lines.flatMap((line) => {
      const text = [line.description, line.note ?? ''].join(' ').trim();
      return line.net.startsWith('-')
        ? [
            {
              kind: 'line' as const,
              ref: line.id,
              label: `linia ${line.id} (${quoted(line.description, 80)})`,
              text,
              key: vatKey(line.vatCategory, line.vatRate),
              minor: minor(line.net),
              explicit: explicit(text),
            },
          ]
        : [];
    }),
    ...(body.documentAdjustments ?? []).flatMap((row, index) => {
      const text = [row.reason ?? '', row.reasonCode ?? ''].join(' ').trim();
      return row.charge
        ? []
        : [
            {
              kind: 'allowance' as const,
              ref: String(index + 1),
              label: `reducerea ${quoted(text, 80)}`,
              text,
              key: vatKey(row.vatCategory, row.vatRate),
              minor: minor(row.amount),
              explicit: explicit(text),
            },
          ];
    }),
  ];
}

// A discount for paying before the due date: «scont» says so alone. Another word for a discount
// says so only beside words for paying early, soon or in cash, and may still be a lower price:
// «Reducere pentru plata în avans» is either.
const discountForms = '(ul|ului|uri|urile|urilor)?';
const cashDiscount = new RegExp(
  `(^|[^\\p{L}])(s[ck]onto?${discountForms}|cash\\s+discount)(?!\\p{L})`,
  'iu',
);
const anyDiscount = new RegExp(
  `(^|[^\\p{L}])(discount${discountForms}|rabat${discountForms}|reducer(e|ea|i|ii|ile|ilor)|remiz[aăe]\\p{L}*|bonifica[tțţ]i\\p{L}*|rebate)(?!\\p{L})`,
  'iu',
);
// A number of days under 30: a longer one is the invoice's own term, and so is «în termen».
const soon =
  '([iî]n|la|p[aâ]n[aă]\\s+la)\\s+(termen\\s+de\\s+)?((primele|maxim(um)?|max\\.?|cel\\s+mult)\\s+)?[12]?\\d\\s+(de\\s+)?zile';
const byDay = 'p[aâ]n[aă]\\s+la\\s+(data\\s+de\\s+)?\\d{1,2}(?!\\d|\\s*(de\\s+)?zile)';
const payingEarly = [
  new RegExp(
    `(^|[^\\p{L}])(pl[aă]t(a|ă|e|ei|it|ită|ind|ire|irea)?|pl[aă][tțţ]i(i|le|lor|t|tă)?|achit\\p{L}*)(?!\\p{L}).{0,40}?(?<!\\p{L})([iî]n\\s+avans|anticipat\\p{L}*|[iî]nainte|mai\\s+devreme|prompt\\p{L}*|rapid\\p{L}*|imediat\\p{L}*|pe\\s+loc|cash|numerar|${soon}|${byDay})(?!\\p{L})`,
    'iu',
  ),
  /(^|[^\p{L}])(early|prompt)\s+payment(?!\p{L})/iu,
];
const tradeDiscount = /(^|[^\p{L}])comercial/iu;
/** Whether a deduction speaks of a discount for paying early: in one sentence, and not of a
 * trade discount («comercial») beside the invoice's term of payment. */
export const readsAsEarlyPayment = ({ text }: Pick<AdvanceDeduction, 'text'>) =>
  cashDiscount.test(text) ||
  text
    .split(/[.;!?]\s+(?=\p{Lu})|\n/u)
    .some(
      (sentence) =>
        anyDiscount.test(sentence) &&
        !tradeDiscount.test(sentence) &&
        payingEarly.some((words) => words.test(sentence)),
    );

// A trade discount granted after the invoice: «discount», «reducere», «risturn», «remiză»,
// «rabat», «bonus», «bonificație». Goods carry some of the words: a pipe reducer is a «reducere»
// (PVC 110/75; not «2 x 50 lei»), «rabatabil» folds, a «Bonus Pack» is a product.
const pipeReducer =
  '(?!\\s+((?!pre[tțţ]|comercial|valor)\\p{L}+\\s+){0,2}(pvc|ppr|pehd|inox|cupru|alam[aă]|font[aă]|o[tțţ]el|zincat\\p{L}*|fil[ie]t\\p{L}*|concentric\\p{L}*|excentric\\p{L}*|dn|ø|(?!\\d+\\s*[x×]\\s*\\d+([.,]\\d+)?\\s*(lei|ron|eur|euro|€|%))\\d+([.,]\\d+)?\\s*([x×/"”]|mm)))';
const rebateWords = new RegExp(
  `(^|[^\\p{L}])(discount${discountForms}|rabat${discountForms}|risturn\\p{L}*|remiz[aăe]\\p{L}*|bonifica[tțţ]i\\p{L}*|rebate|reducer(e|ea|i|ii|ile|ilor)(?!\\p{L})${pipeReducer}|bonus${discountForms}(?=\\s*($|[-:,;(%\\d]|(de|pentru|la|din|aferent|conform|cantitativ|comercial|anual|trimestrial|lunar|volum|v[aâ]nz[aă]ri|fidelitate|target)(?!\\p{L}))))(?!\\p{L})`,
  'iu',
);
/** Whether a credit note's lines speak of a discount, not of goods returned or an error. */
export const readsAsRebate = (body: Pick<InvoiceDocument, 'lines'>) =>
  body.lines.some((line) => rebateWords.test([line.description, line.note ?? ''].join(' ').trim()));

/** The clauses that tell the two kinds of discount apart. */
export const DISCOUNT_CLAUSES = ['OMFP1802/2014:pct.76', 'OMFP1802/2014:pct.77'];

/** The answers to `DISCOUNT_KIND`. */
const discountKinds = ['financial', 'trade', 'other'];

/**
 * Whether each of an invoice's discounts for paying early is a financial one (for paying before
 * the due date: 667 at the supplier, 767 at the buyer, OMFP 1802/2014 pct. 77) or a trade one (a
 * lower price, inside the revenue or the cost, pct. 76 alin. (1)), as a person answered; the
 * document does not say, so an unanswered one is a question (`DISCOUNT_KIND`). A person may also
 * answer that it is no discount (an advance or another regularization): like a trade one, it then
 * lowers the account the invoice books. `minor` is the financial discount per VAT category.
 */
export function earlyPaymentDiscounts(input: {
  documentId: string;
  body: InvoiceDocument;
  deductions: readonly AdvanceDeduction[];
  loaded: Loaded;
  sale: boolean;
}): {
  minor: Map<string, bigint>;
  answers: { deduction: string; value: string; questionId: string; answerId: string }[];
  issues: Issue[];
} {
  const { body, loaded } = input;
  const unit = body.currency === 'RON' ? 'lei' : body.currency;
  const minor = new Map<string, bigint>();
  const issues: Issue[] = [];
  const answers = input.deductions.flatMap((deduction) => {
    const question = fitted(
      () =>
        `Factura ${body.number}: ${deduction.label}, de ${formatMoney(deduction.minor, body.currency)} ${unit}, este un scont pentru plata înainte de scadență sau o reducere comercială, adică un preț mai mic convenit între părți?`,
    );
    const answer = choiceAnswer(loaded, input.documentId, question);
    if (!answer || !discountKinds.includes(answer.value)) {
      const issue = choiceIssue('DISCOUNT_KIND', input.documentId, question, [
        {
          value: 'financial',
          label: `Scont pentru plata înainte de scadență (contul ${input.sale ? '667' : '767'})`,
        },
        {
          value: 'trade',
          label: `Reducere comercială, scăzută din ${input.sale ? 'venit' : 'cost'}`,
        },
        { value: 'other', label: 'Nu este o reducere (avans sau altă regularizare)' },
      ]);
      issues.push({
        ...issue,
        details: { ...(issue.details as Record<string, JsonValue>), clauses: DISCOUNT_CLAUSES },
      });
      return [];
    }
    if (answer.value === 'financial')
      minor.set(deduction.key, (minor.get(deduction.key) ?? 0n) + deduction.minor);
    return [
      {
        deduction: `${deduction.kind}:${deduction.ref}`,
        value: answer.value,
        questionId: answer.record.questionId,
        answerId: answer.record.answerId,
      },
    ];
  });
  return { minor, answers, issues };
}

/** What identified the advance a deduction settles. */
export type AdvanceTie = {
  /** `line:<id>` or `allowance:<position>`. */
  deduction: string;
  advance: string;
  part: number;
  by: 'number' | 'reference' | 'answer';
  answer?: { questionId: string; answerId: string };
};

/** A negative part on an advance account, as `invoices.recognize` checks it. */
export interface AdvancePart {
  index: number;
  vat: string;
  /** The deducted amount, positive, in the document's minor units. */
  minor: bigint;
  /** The named advance, when it is the partner's open advance on the part's account. */
  advance?: string;
  /** The number of the invoice that opened it, when a document did. */
  invoice?: string | null;
  /** The VAT categories that invoice charged. */
  invoiceKeys?: readonly string[];
  /** What the advance holds before this invoice, in the document's minor units, when that is
   * known without a rate. */
  open?: bigint;
}

/** One of the partner's open advances, as a question offers it. */
export interface OpenAdvance {
  id: string;
  label: string;
  /** What it still holds, in the document's minor units, when that is known without a rate. */
  minor?: bigint;
  /** The number of the invoice that opened it, when one did. */
  invoice?: string;
}

/** The most advances a question offers: a `choice` holds 20 options, one of them «none». */
const offerLimit = 19;
/** The most parts tried together for one deduction (2^12 sets). */
const setLimit = 12;

/** The sets of `parts` whose amounts add up to `total`, smaller sets first. */
function partSets(parts: readonly AdvancePart[], total: bigint): AdvancePart[][] {
  const pool = parts.slice(0, setLimit);
  const sets: AdvancePart[][] = [];
  for (let mask = 1; mask < 1 << pool.length; mask += 1) {
    const set = pool.filter((_, at) => mask & (1 << at));
    if (set.reduce((sum, part) => sum + part.minor, 0n) === total) sets.push(set);
  }
  return sets.sort((a, b) => a.length - b.length);
}

/** «20 de avansuri», «19 avansuri»: Romanian puts «de» after a number ending in 20 to 99 or 00. */
const countOf = (count: number, noun: string) =>
  `${count} ${count % 100 === 0 || count % 100 >= 20 ? 'de ' : ''}${noun}`;

type Answer = { questionId: string; answerId: string };
type PartTie = { part: AdvancePart; by: AdvanceTie['by']; answer?: Answer };

/**
 * Ties each advance a final invoice deducts to the parts that book it: negative parts in its VAT
 * category whose amounts add up to its own. A single part is tied by the advance invoice's number
 * the deduction names (the line's name or note, the allowance's reason), or by the document's only
 * reference when the invoice books a single advance, or by a person's answer to a question listing
 * the partner's open advances (`ADVANCE_UNIDENTIFIED`). Several parts are tied by number only when
 * the deduction names every advance's invoice and each advance is settled in full; otherwise each
 * part the document does not identify is a question of its own. A question offers the advances
 * that still hold something once what this invoice already settles is taken off, and past 19 only
 * those that cover the amount, then only those that hold exactly it; past 19 still, it asks
 * whether the advance the input names is the one. A deduction that speaks of an advance while no
 * part books one is a price reduction, as any discount, when the partner holds no open advance;
 * refused, pointing to it, when it names the invoice of one; else a question whose «no» keeps it a
 * discount. A negative line or allowance that does not speak of one is a settlement only when
 * parts book it. A part no deduction shows is refused.
 */
export function tieAdvanceDeductions(input: {
  documentId: string;
  body: InvoiceDocument;
  deductions: readonly AdvanceDeduction[];
  parts: readonly AdvancePart[];
  /** The partner's open advances, for the question's options. */
  open: readonly OpenAdvance[];
  loaded: Loaded;
  sale: boolean;
  path: string;
}): { ties: AdvanceTie[]; issues: Issue[] } {
  const { body, deductions, parts, loaded } = input;
  const unit = body.currency === 'RON' ? 'lei' : body.currency;
  const accounts = input.sale ? '419' : '4091 sau 4092';
  const held = input.sale ? 'în contul 419' : 'în conturile 4091 și 4092';
  const references = [
    ...new Set([
      ...(body.originalInvoiceNumber ? [body.originalInvoiceNumber] : []),
      ...(body.invoiceReferences ?? []).map((reference) => reference.number),
    ]),
  ];
  const ties: AdvanceTie[] = [];
  const issues: Issue[] = [];
  const used = new Set<number>();
  // What this invoice already settles on each advance, by the parts tied so far.
  const tiedMinor = new Map<string, bigint>();
  const tiedOn = (advance: string) => tiedMinor.get(advance) ?? 0n;
  const money = (minor: bigint) => `${formatMoney(minor, body.currency)} ${unit}`;
  const amountOf = (deduction: AdvanceDeduction) => money(deduction.minor);
  const capital = (text: string) => text[0]!.toUpperCase() + text.slice(1);
  const lower = (text: string) => text[0]!.toLowerCase() + text.slice(1);
  const answerOf = (question: string) => choiceAnswer(loaded, input.documentId, question);
  const idsOf = (found: { record: AnswerRecord }): Answer => ({
    questionId: found.record.questionId,
    answerId: found.record.answerId,
  });
  const advanceLabel = (advance: string) =>
    lower(
      input.open.find((item) => item.id === advance)?.label ?? 'avansul indicat în repartizare',
    );
  // Asked without the advance the input names, so that an answer outlives a revision of it.
  const settling = (deduction: AdvanceDeduction) =>
    fitted(
      () =>
        `Factura ${body.number}: ${deduction.label}, de ${amountOf(deduction)}, regularizează un avans, dar nu menționează factura de avans. Ce avans regularizează?`,
    );
  const mentioning = (deduction: AdvanceDeduction) =>
    fitted(
      () =>
        `Factura ${body.number}: ${deduction.label}, de ${amountOf(deduction)}, pare să se refere la un avans, dar repartizarea nu o înregistrează ca regularizare a unui avans. Regularizează unul dintre avansurile deschise ale partenerului?`,
    );
  // Past 19 advances, whether the one the input names is it: the input's advance is the question.
  const confirming = (deduction: AdvanceDeduction, advance: string) =>
    fitted(
      () =>
        `Factura ${body.number}: ${deduction.label}, de ${amountOf(deduction)}, regularizează un avans, dar nu menționează factura de avans, iar avansurile deschise ale partenerului care o pot acoperi sunt prea multe pentru a fi oferite ca variante de răspuns. Regularizează ${advanceLabel(advance)}?`,
    );
  /** A part of a set the document does not identify, named by its amount, and by its place in
   * the allocation when another part of the set holds the same amount; `subject` closes the
   * amount's comma, before a verb. */
  const partName = (set: readonly AdvancePart[], part: AdvancePart, subject = false) =>
    set.some((other) => other !== part && other.minor === part.minor)
      ? `${part.index === 0 ? 'prima parte' : `partea a ${part.index + 1}-a`} din repartizare, de ${money(part.minor)}${subject ? ',' : ''}`
      : `partea de ${money(part.minor)} din repartizare`;
  const partQuestion = (
    deduction: AdvanceDeduction,
    set: readonly AdvancePart[],
    part: AdvancePart,
  ) =>
    fitted(
      () =>
        `Factura ${body.number}: ${deduction.label}, de ${amountOf(deduction)}, regularizează mai multe avansuri, dar documentul nu arată ce avans regularizează ${partName(set, part)}. Ce avans regularizează această parte?`,
    );
  const partConfirming = (
    deduction: AdvanceDeduction,
    set: readonly AdvancePart[],
    part: AdvancePart,
  ) =>
    fitted(
      () =>
        `Factura ${body.number}: ${deduction.label}, de ${amountOf(deduction)}, regularizează mai multe avansuri, dar documentul nu arată ce avans regularizează ${partName(set, part)}, iar avansurile deschise ale partenerului care o pot acoperi sunt prea multe pentru a fi oferite ca variante de răspuns. Această parte regularizează ${advanceLabel(part.advance!)}?`,
    );
  /**
   * The partner's open advances a question may offer for `amount`: those that still hold
   * something once what this invoice settles on each is taken off (`extra`, the other parts of a
   * set being identified, besides the parts tied), only those that cover it when `covering` or
   * past 19, then only those holding exactly it (and the input's advance, `current`). `many` when
   * more than a question holds remain.
   */
  const offer = (
    amount: bigint,
    covering: boolean,
    current: string | undefined,
    extra: (advance: string) => bigint,
  ): { items: OpenAdvance[] } | { many: true } | { empty: true } => {
    const left = (item: OpenAdvance) =>
      item.minor === undefined ? undefined : item.minor - tiedOn(item.id) - extra(item.id);
    let items = input.open.filter((item) => {
      const rest = left(item);
      return rest === undefined || rest > 0n;
    });
    if (covering || items.length > offerLimit)
      items = items.filter((item) => {
        const rest = left(item);
        return rest === undefined || rest >= amount;
      });
    if (items.length > offerLimit) {
      const exact = items.filter((item) => left(item) === amount);
      if (!exact.length || exact.length > offerLimit) return { many: true };
      const room = exact.length < offerLimit;
      items = items.filter(
        (item) => exact.includes(item) || (room && current !== undefined && item.id === current),
      );
    }
    return items.length ? { items } : { empty: true };
  };
  /** Why no advance can be offered: the partner holds none, or none covers the amount. */
  const nothingOpen = (amount: bigint) =>
    !input.open.length
      ? `partenerul nu are niciun avans deschis ${held}`
      : input.open.length === 1
        ? `singurul avans deschis al partenerului ${held} nu acoperă ${money(amount)}`
        : `niciunul dintre cele ${countOf(input.open.length, 'avansuri deschise')} ale partenerului ${held} nu acoperă ${money(amount)}`;
  const listing = (question: string, items: readonly OpenAdvance[], none: string) =>
    choiceIssue('ADVANCE_UNIDENTIFIED', input.documentId, question, [
      ...items.map((item) => ({ value: item.id, label: item.label })),
      { value: 'none', label: none },
    ]);
  const yesNo = (question: string, advance: string) =>
    choiceIssue('ADVANCE_UNIDENTIFIED', input.documentId, question, [
      { value: advance, label: 'Da' },
      { value: 'other', label: 'Nu, regularizează alt avans' },
    ]);
  const tie = (deduction: AdvanceDeduction, found: readonly PartTie[]) => {
    for (const { part, by, answer } of found) {
      used.add(part.index);
      tiedMinor.set(part.advance!, tiedOn(part.advance!) + part.minor);
      ties.push({
        deduction: `${deduction.kind}:${deduction.ref}`,
        advance: part.advance!,
        part: part.index,
        by,
        ...(answer ? { answer } : {}),
      });
      if (part.invoiceKeys && !part.invoiceKeys.includes(deduction.key))
        issues.push(
          block(
            'ADVANCE_RATE',
            `${capital(deduction.label)} regularizează avansul din factura ${part.invoice} în categoria ${deduction.key}, iar avansul a fost facturat în ${listed([...part.invoiceKeys])}: regularizarea unui avans la altă cotă decât cea la care a fost facturat nu este încă acoperită.`,
            `${input.path}.${part.index}`,
          ),
        );
    }
  };
  const tieAs = (
    deduction: AdvanceDeduction,
    set: readonly AdvancePart[],
    by: AdvanceTie['by'],
    answer?: Answer,
  ) =>
    tie(
      deduction,
      set.map((part) => ({ part, by, ...(answer ? { answer } : {}) })),
    );
  /** How each part of a set of several is identified, or null: by number when the deduction names
   * its advance's invoice and the set settles that advance in full, else by its own question. */
  const partTies = (deduction: AdvanceDeduction, set: readonly AdvancePart[]) =>
    set.map((part): PartTie | null => {
      const onAdvance = set
        .filter((other) => other.advance === part.advance)
        .reduce((sum, other) => sum + other.minor, 0n);
      if (
        part.invoice &&
        namesInvoice(deduction.text, part.invoice) &&
        part.open !== undefined &&
        onAdvance === part.open - tiedOn(part.advance!)
      )
        return { part, by: 'number' };
      const found =
        answerOf(partQuestion(deduction, set, part)) ??
        answerOf(partConfirming(deduction, set, part));
      return found && found.value === part.advance
        ? { part, by: 'answer', answer: idsOf(found) }
        : null;
    });
  /** Ties the deduction to one of `sets`, the parts the document or an answer identifies. */
  const identify = (deduction: AdvanceDeduction, sets: readonly AdvancePart[][]) => {
    // A part whose advance is not the partner's open one is refused by its own check.
    const valid = sets.filter((set) => set.every((part) => part.advance !== undefined));
    if (!valid.length) {
      for (const part of sets[0]!) used.add(part.index);
      return;
    }
    const question = settling(deduction);
    // The deduction's own question, or the one asked while no part booked it, either way round.
    const asked = answerOf(question) ?? answerOf(mentioning(deduction));
    // «Yes, an advance», answered while no part booked it, names none.
    const answer = asked && asked.value !== 'advance' ? asked : null;
    const single = valid.filter((set) => set.length === 1).map((set) => set[0]!);
    const several = valid.filter((set) => set.length > 1);
    const resolved = several.flatMap((set) => {
      const found = partTies(deduction, set);
      return found.every((item) => item !== null) ? [found as PartTie[]] : [];
    });
    const assignment = (found: readonly PartTie[]) =>
      found
        .map(({ part }) => part.advance)
        .sort()
        .join(' ');
    const agree = (found: readonly PartTie[][]) =>
      found.length > 0 && new Set(found.map(assignment)).size === 1;
    const named = single
      .filter((part) => part.invoice && namesInvoice(deduction.text, part.invoice))
      .map((part): PartTie[] => [{ part, by: 'number' }]);
    // Tied by number when every set the names identify assigns the same advances.
    const byNumber = [
      ...named,
      ...resolved.filter((found) => found.every((item) => item.by === 'number')),
    ];
    if (agree(byNumber)) return tie(deduction, byNumber[0]!);
    const byReference = single.filter(
      (part) =>
        part.invoice &&
        parts.length === 1 &&
        references.length === 1 &&
        references[0] === part.invoice,
    );
    if (byReference.length === 1) return tieAs(deduction, byReference, 'reference');
    const byAnswer = answer ? single.filter((part) => part.advance === answer.value) : [];
    if (byAnswer.length && new Set(byAnswer.map((part) => part.advance)).size === 1)
      return tieAs(deduction, [byAnswer[0]!], 'answer', idsOf(answer!));
    // Past 19 advances, the answer that the input's advance is the one.
    const confirmed = single.flatMap((part) => {
      const found = answerOf(confirming(deduction, part.advance!));
      return found ? [{ part, found }] : [];
    });
    const yes = confirmed.find(({ part, found }) => found.value === part.advance);
    if (yes) return tieAs(deduction, [yes.part], 'answer', idsOf(yes.found));
    // Several parts, each identified by the names or by its own answer, and no other set named.
    const identified = [...named, ...resolved];
    if (agree(identified)) return tie(deduction, identified[0]!);
    if (answer?.value === 'none') {
      for (const part of valid[0]!) used.add(part.index);
      issues.push(
        block(
          'ADVANCE_DEDUCTION',
          `Potrivit răspunsului, ${deduction.label} nu regularizează niciun avans deschis: suma ei nu se repartizează în contul avansului.`,
          input.path,
        ),
      );
      return;
    }
    if (single.length) {
      for (const part of valid[0]!) used.add(part.index);
      if (answer)
        issues.push(
          block(
            'ADVANCE_REFERENCE',
            `Potrivit răspunsului, ${deduction.label} regularizează alt avans decât cel indicat în repartizare: indicați avansul ales (allocations[].advance).`,
            input.path,
          ),
        );
      else if (confirmed.length)
        issues.push(
          block(
            'ADVANCE_REFERENCE',
            `Potrivit răspunsului, ${deduction.label} nu regularizează avansul indicat în repartizare: indicați avansul pe care îl regularizează (allocations[].advance).`,
            input.path,
          ),
        );
      else {
        const current = single[0]!.advance!;
        const offered = offer(deduction.minor, false, current, () => 0n);
        issues.push(
          'items' in offered
            ? listing(question, offered.items, 'Niciunul dintre aceste avansuri')
            : 'many' in offered
              ? yesNo(confirming(deduction, current), current)
              : block(
                  'ADVANCE_UNIDENTIFIED',
                  `${capital(deduction.label)} regularizează un avans, dar nu menționează factura de avans, iar ${nothingOpen(deduction.minor)}.`,
                  input.path,
                ),
        );
      }
      return;
    }
    // Several parts the document does not fully identify: a question for each part it leaves out,
    // on the set it identifies most of.
    const scored = several.map((set) => ({ set, found: partTies(deduction, set) }));
    const { set, found } = scored.reduce((best, item) =>
      item.found.filter(Boolean).length > best.found.filter(Boolean).length ? item : best,
    );
    for (const part of set) used.add(part.index);
    set.forEach((part, at) => {
      if (found[at]) return;
      const picked = answerOf(partQuestion(deduction, set, part));
      const confirmedPart = answerOf(partConfirming(deduction, set, part));
      const name = partName(set, part);
      const subject = partName(set, part, true);
      if (picked?.value === 'none')
        issues.push(
          block(
            'ADVANCE_DEDUCTION',
            `Potrivit răspunsului, ${subject} nu regularizează niciun avans deschis: suma ei nu se repartizează în contul avansului.`,
            `${input.path}.${part.index}`,
          ),
        );
      else if (picked)
        issues.push(
          block(
            'ADVANCE_REFERENCE',
            `Potrivit răspunsului, ${subject} regularizează alt avans decât cel indicat pentru ea: indicați avansul ales (allocations[].advance).`,
            `${input.path}.${part.index}`,
          ),
        );
      else if (confirmedPart)
        issues.push(
          block(
            'ADVANCE_REFERENCE',
            `Potrivit răspunsului, ${subject} nu regularizează avansul indicat pentru ea: indicați avansul pe care îl regularizează (allocations[].advance).`,
            `${input.path}.${part.index}`,
          ),
        );
      else {
        // The other parts of the set, identified already, settle their advances first.
        const extra = (advance: string) =>
          set.reduce(
            (sum, other, o) =>
              other !== part && found[o] && other.advance === advance ? sum + other.minor : sum,
            0n,
          );
        const offered = offer(part.minor, true, part.advance, extra);
        issues.push(
          'items' in offered
            ? listing(
                partQuestion(deduction, set, part),
                offered.items,
                'Niciunul dintre aceste avansuri',
              )
            : 'many' in offered
              ? yesNo(partConfirming(deduction, set, part), part.advance!)
              : block(
                  'ADVANCE_UNIDENTIFIED',
                  `${capital(deduction.label)} regularizează mai multe avansuri, dar documentul nu arată ce avans regularizează ${name}, iar ${nothingOpen(part.minor)}.`,
                  `${input.path}.${part.index}`,
                ),
        );
      }
    });
  };
  /** An explicit deduction no part books: a settlement the input left out, or a discount. */
  const unbooked = (deduction: AdvanceDeduction) => {
    if (parts.some((part) => !used.has(part.index) && part.vat === deduction.key)) {
      issues.push(
        block(
          'ADVANCE_DEDUCTION',
          `${capital(deduction.label)} regularizează ${amountOf(deduction)} în categoria ${deduction.key}: repartizați aceeași sumă cu minus în contul avansului (${accounts}) și indicați avansul pe care îl regularizează (allocations[].advance).`,
          input.path,
        ),
      );
      return;
    }
    // No advance open: nothing to settle, so it is a reduction of the price, as on any invoice.
    if (!input.open.length) return;
    const named = input.open.filter(
      (item) => item.invoice && namesInvoice(deduction.text, item.invoice),
    );
    if (named.length === 1) {
      const advance = named[0]!;
      // Settled in full by the invoice's other deductions: booking more on it cannot be right.
      const settled = advance.minor !== undefined && advance.minor - tiedOn(advance.id) <= 0n;
      issues.push(
        block(
          'ADVANCE_DEDUCTION',
          settled
            ? `${capital(deduction.label)}, de ${amountOf(deduction)}, regularizează avansul din factura ${advance.invoice}, dar această factură regularizează deja integral avansul, de ${money(advance.minor!)}.`
            : `${capital(deduction.label)} regularizează avansul din factura ${advance.invoice}: repartizați suma de ${amountOf(deduction)} cu minus în contul avansului (${accounts}) și indicați acest avans (allocations[].advance).`,
          input.path,
        ),
      );
      return;
    }
    const question = mentioning(deduction);
    const answer = answerOf(question) ?? answerOf(settling(deduction));
    if (answer?.value === 'none') return;
    const offered = offer(deduction.minor, false, undefined, () => 0n);
    // Every open advance is settled in full by the invoice's other deductions: a yes or no, whose
    // «yes» needs the advance invoice booked first.
    const spent = 'empty' in offered;
    if (
      answer &&
      (answer.value === 'advance' || input.open.some((item) => item.id === answer.value))
    ) {
      issues.push(
        block(
          'ADVANCE_DEDUCTION',
          spent
            ? `Potrivit răspunsului, ${deduction.label} regularizează un avans, dar această factură regularizează deja integral ${input.open.length === 1 ? `singurul avans deschis al partenerului ${held}` : `toate avansurile deschise ale partenerului ${held}`}: înregistrați mai întâi factura de avans.`
            : `Potrivit răspunsului, ${deduction.label} regularizează un avans: repartizați suma de ${amountOf(deduction)} cu minus în contul avansului (${accounts}) și indicați ${answer.value === 'advance' ? 'avansul pe care îl regularizează' : 'avansul ales'} (allocations[].advance).`,
          input.path,
        ),
      );
      return;
    }
    issues.push(
      'items' in offered
        ? listing(question, offered.items, 'Nu, este o reducere de preț')
        : choiceIssue('ADVANCE_UNIDENTIFIED', input.documentId, question, [
            { value: 'advance', label: 'Da, regularizează un avans' },
            { value: 'none', label: 'Nu, este o reducere de preț' },
          ]),
    );
  };
  const candidates = (deduction: AdvanceDeduction) =>
    partSets(
      parts.filter((part) => !used.has(part.index) && part.vat === deduction.key),
      deduction.minor,
    );
  // Those that name the invoice of a booked advance first, so that one that names none does not
  // take its parts.
  const names = (deduction: AdvanceDeduction) =>
    parts.some((part) => part.invoice && namesInvoice(deduction.text, part.invoice));
  const explicit = deductions.filter((item) => item.explicit);
  const left: AdvanceDeduction[] = [];
  for (const deduction of [...explicit.filter(names), ...explicit.filter((item) => !names(item))]) {
    const sets = candidates(deduction);
    if (sets.length) identify(deduction, sets);
    else left.push(deduction);
  }
  // A negative line or an allowance that does not speak of an advance, which parts book as one.
  for (const deduction of deductions.filter((item) => !item.explicit)) {
    const sets = candidates(deduction);
    if (sets.length) identify(deduction, sets);
  }
  for (const deduction of left) unbooked(deduction);
  for (const part of parts)
    if (!used.has(part.index))
      issues.push(
        block(
          'ADVANCE_DEDUCTION',
          `Factura nu regularizează un avans de ${money(part.minor)} în categoria ${part.vat}: partea din repartizare nu corespunde niciunei linii negative și niciunei reduceri de pe factură.`,
          `${input.path}.${part.index}`,
        ),
      );
  return { ties, issues };
}
