import { folded } from '../templates/templates';

/*
 * What the text of a bank movement names: invoices, companies, and what kind of money it says it
 * is. A number counts as an invoice's only where the text presents it as one; dates, accounts,
 * tax ids, contracts, addresses and amounts are set aside first, so that a part of them is never
 * read as a number. The text is only compared with the books, never followed.
 */

/** Where something stands in a read text. */
type Span = { from: number; to: number };

/** A document's number a text gives: its letters, if any, and its groups of digits. */
export interface Mention extends Span {
  /** The letters written with the number (`FV`), null when only the word for an invoice stands
   * before it. */
  series: string | null;
  digits: readonly string[];
}

/** A movement's text, folded, with what holds no document number set aside (`~`). */
export type Reading = string;

const months =
  '(?:ian|feb|mart|apr|mai|iun|iul|aug|sept|sep|oct|noi|nov|dec|ianuarie|februarie|martie|aprilie|iunie|iulie|august|septembrie|octombrie|noiembrie|decembrie)';
/** A word for an invoice, with the slips people make in it (`factra`, `fctura`, `fatura`). */
const invoiceWord = '(?:f[actur]{1,7}[a-z]{0,4}|fv|ff|inv|invoices?)';
const numberWord = '(?:nr|no|numar|numarul|seria|serie|fiscala|fiscale)';
/** What else is numbered: `contract nr. 12`, `comanda 55`, `card 1234`. */
const otherNumbered =
  '(?:pro[^a-z0-9]?form[a-z]*|ofert[a-z]*|deviz[a-z]*|contract[a-z]*|ctr|act(?:ul)? aditional|comand[a-z]*|cmd|dosar[a-z]*|polit[a-z]*|awb|bon|bonul|chitant[a-z]*|ordin[a-z]*|op|aviz[a-z]*|proces verbal|pv|card[a-z]*|terminal|tid|mid|rrn|stan|tranz[a-z]*|cod client|client|abonat|evid[a-z]*|cont|contul|cnp|tel|telefon)';
const day = '(?:0?[1-9]|[12]\\d|3[01])';
const month = '(?:0?[1-9]|1[0-2])';

const setAside = [
  // Accounts.
  /(?<![a-z0-9])[a-z]{2}\d{2}[a-z]{4}[a-z0-9]{10,24}(?![a-z0-9])/g,
  // Dates: `2026-10-05`, `05.10.2026`, `5/10/26`; months with their year.
  new RegExp(`(?<!\\d)(?<!\\d[-/.])(?:19|20)\\d{2}([-/.])${month}\\1${day}(?!\\d)`, 'g'),
  new RegExp(
    `(?<!\\d)${day}\\s?([-/.])\\s?${month}\\s?\\1\\s?(?:(?:19|20)\\d{2}|\\d{2})(?!\\d)`,
    'g',
  ),
  new RegExp(`(?<![a-z])${months}[^a-z0-9]{0,3}(?:19|20)\\d{2}(?!\\d)`, 'g'),
  /(?<=(?<![a-z])(?:din|anul)[ .]{1,2})(?:19|20)\d{2}(?![a-z0-9/-]|[.,]\d)/g,
  // A day and month alone where the text says it is a date: `din 2.10`, `9912/03.09`.
  new RegExp(`(?<=(?<![a-z])(?:din|dt|data)[ .]{1,2})${day}[./]${month}(?![\\d/-]|[.]\\d)`, 'g'),
  new RegExp(`(?<=\\d/)(?:0[1-9]|[12]\\d|3[01])\\.(?:0[1-9]|1[0-2])(?![\\d/-]|[.]\\d)`, 'g'),
  // Tax ids.
  /(?<![a-z0-9])(?:c\.?u\.?i|c\.?i\.?f|cod(?:ul)? fiscal)[^a-z0-9]*(?:ro)?\s?\d{2,10}(?!\d)/g,
  /(?<![a-z0-9])ro\s?\d{4,10}(?![a-z0-9])/g,
  new RegExp(
    `(?<![a-z0-9])${otherNumbered}[^a-z0-9~]*(?:(?:(?!${invoiceWord}(?![a-z]))[a-z]+[^a-z0-9~]+){1,4}(?=${numberWord}(?![a-z])))?(?:${numberWord}[^a-z0-9~]*)*(?!${invoiceWord}(?![a-z]))(?:[a-z]{1,6}[^a-z0-9~]?)?\\d[a-z0-9]*(?:[-/.][a-z0-9]+)*`,
    'g',
  ),
  // Addresses.
  /(?<![a-z0-9])(?:str|strada|bd|bdul|b-dul|bulevardul|calea|aleea|sos|soseaua|piata|intrarea)(?![a-z])(?:(?!f[actur]{2})[^\d~]){0,40}\d+[a-z]?(?![a-z0-9])/g,
  /(?<![a-z0-9])(?:bl|bloc|sc|scara|et|etaj|ap|apt|apartament|sector|sect)\.?\s?(?:[a-z]\s?)?\d+[a-z]?(?![a-z0-9])/g,
  // Amounts.
  /(?<![\d/.,-])\d+(?:[. ]\d{3})*,\d{2}(?![\d,])/g,
  /(?<![\d/.,-])\d+(?:[.,]\d{1,2})?\s?(?:lei|ron|eur|euro|usd)(?![a-z])/g,
];

/** Folds a text and sets aside what holds no document number. */
export function readingOf(text: string): Reading {
  let read = folded(text);
  for (const pattern of setAside) read = read.replace(pattern, (found) => '~'.repeat(found.length));
  return read;
}

/** Words that stand before a number without being an invoice's letters. */
const notSeries = new Set(
  'luna lunii lunile an anul din de la pe pt ptr pentru cu in val suma rest rata rate trim sem tva si and sau plus x'.split(
    ' ',
  ),
);
/** A number with its suffixes (`1001-2`, `1001/2025`, `1001/B`). */
const numbered = '\\d[a-z0-9]*(?:[-/.](?:\\d[a-z0-9]*|(?!si(?![a-z]))[a-z]{1,2}(?![a-z0-9])))*';
const token = new RegExp(
  `([a-z]{0,8})[^a-z0-9~]{0,3}(?:(?:nr|no)[^a-z0-9~]{0,3})?(${numbered})`,
  'y',
);
const groupsOf = (text: string) => text.match(/[a-z]+|\d+/g) ?? [];

/**
 * The document numbers a text gives: what follows a word for an invoice, a list of them included
 * (`facturile 101, 102 si 103`); a known letter series with a number (`FV-1003`); and a bare
 * number written like the partner's (`lengths`: as many digits).
 */
export function mentionsOf(
  read: Reading,
  series: ReadonlySet<string> = new Set(),
  lengths: ReadonlySet<number> = new Set(),
): Mention[] {
  const found: Mention[] = [];
  const add = (letters: string, number: string, from: number, to: number, lead: string | null) => {
    if (found.some((item) => item.from < to && from < item.to)) return;
    const groups = groupsOf(`${letters} ${number}`);
    const own = groups.filter((group) => !/\d/.test(group)).join('');
    found.push({
      from,
      to,
      series: own || (lead && /^(?:fv|ff)$/.test(lead) ? lead : null),
      digits: groups.filter((group) => /\d/.test(group)),
    });
  };
  const lead = new RegExp(`(?<![a-z0-9])(${invoiceWord}|${numberWord})(?![a-z])`, 'g');
  for (const start of read.matchAll(lead)) {
    let at = start.index + start[0].length;
    for (let first = true; ; first = false) {
      const between = new RegExp(
        `[^a-z0-9]*(?:(?:${numberWord}|${invoiceWord}|din|si|and)(?![a-z])[^a-z0-9]*)*`,
        'y',
      );
      between.lastIndex = at;
      const gap = between.exec(read)?.[0] ?? '';
      token.lastIndex = at + gap.length;
      const next = token.exec(read);
      if (!next || notSeries.has(next[1]!)) break;
      // After the first, another number belongs to the list only where the text joins them.
      if (!first && !/[,;+&]|(?<![a-z])(?:si|and|nr|f[actur]+[a-z]*)(?![a-z])/.test(gap)) {
        const last = found.at(-1)?.digits.at(-1);
        if (next[1] || next[2]!.length !== last?.length) break;
      }
      const from = at + gap.length;
      add(
        next[1]!,
        next[2]!,
        from,
        from + next[0].length,
        /(?<![a-z])f[fv](?![a-z])/.exec(gap)?.[0] ?? start[1]!,
      );
      at = from + next[0].length;
    }
  }
  for (const letters of series)
    for (const hit of read.matchAll(
      new RegExp(`(?<![a-z0-9])${letters}[^a-z0-9~]{0,3}(${numbered})`, 'g'),
    ))
      if (letters.length > 1 || /\d{3}/.test(hit[1]!))
        add(letters, hit[1]!, hit.index, hit.index + hit[0].length, null);
  for (const hit of read.matchAll(/(?<![a-z0-9])(?<![a-z0-9][-/.])\d+(?![a-z0-9])(?![-/.]\d)/g))
    if (lengths.has(hit[0].length) && !/^(?:19|20)\d{2}$/.test(hit[0]))
      add('', hit[0], hit.index, hit.index + hit[0].length, null);
  return found.sort((a, b) => a.from - b.from);
}

/**
 * Where a text gives a known number whole, whatever separators either writes (`FV-101`, `fv 101`):
 * never inside a longer or suffixed one (`1001-2`, `1001/2025`). A number of digits alone, which
 * could be anything, counts only where the text presents it as an invoice's (`mentions`), or from
 * five digits up, standing by itself.
 */
export function placesOf(read: Reading, mentions: readonly Mention[], number: string): Span[] {
  const groups = groupsOf(folded(number));
  const digits = groups.filter((group) => /\d/.test(group));
  if (!digits.length || !read.includes(digits.at(-1)!)) return [];
  const weak = digits.length === groups.length || digits.join('').length < 3;
  if (weak) {
    const letters = groups.filter((group) => !/\d/.test(group)).join('');
    const named = mentions.filter(
      (item) =>
        item.digits.join('/') === digits.join('/') &&
        (letters
          ? item.series === letters
          : item.series === null || item.series === 'fv' || item.series === 'ff'),
    );
    if (named.length || letters || digits.length > 1 || digits[0]!.length < 5) return named;
  }
  const body = groups.join('[^a-z0-9~]*');
  return [
    ...read.matchAll(
      new RegExp(
        `(?<![a-z0-9])(?<!\\d[-/.])${body}(?![a-z0-9])(?![-/.]\\d)(?![-/.][a-z]{1,2}(?![a-z0-9]))`,
        'g',
      ),
    ),
  ]
    .map((hit) => ({ from: hit.index, to: hit.index + hit[0].length }))
    .filter(
      (span) =>
        !weak ||
        !mentions.some(
          (item) =>
            overlaps(item, span) && (item.series !== null || item.digits.join('') !== digits[0]),
        ),
    );
}

export const overlaps = (a: Span, b: Span) => a.from < b.to && b.from < a.to;

/** Whether a text gives an invoice's number (`placesOf`). */
export function namesNumber(text: string, number: string): boolean {
  const read = readingOf(text);
  return placesOf(read, mentionsOf(read), number).length > 0;
}

/** Digits without their leading zeros. */
export const bare = (digits: string) => digits.replace(/^0+(?=\d)/, '');
/** Whether a number written without its letters or its leading zeros (`1003`) can be this one
 * (`FV-2026-0001003`): its last digits are the same. */
export function abbreviates(mention: Mention, number: string) {
  const last = groupsOf(folded(number))
    .filter((group) => /\d/.test(group))
    .at(-1);
  return (
    mention.series === null &&
    mention.digits.length === 1 &&
    last !== undefined &&
    bare(mention.digits[0]!) === bare(last)
  );
}

/** The letters a number begins with, when digits follow them. */
export function seriesOf(number: string) {
  const [first, second] = groupsOf(folded(number));
  return first && second && !/\d/.test(first) ? first : null;
}
/** How many digits its last group has, from three up. */
export function lengthOf(number: string) {
  const last = groupsOf(folded(number)).at(-1);
  return last && /^\d{3,}$/.test(last) ? last.length : null;
}

/** Whether a text speaks of an invoice at all, numbered or not. */
export const speaksOfInvoice = (text: string) =>
  new RegExp(`(?<![a-z0-9])${invoiceWord}(?![a-z])`).test(folded(text));

/** What kind of money a text says it is. */
export const says = {
  salary: (text: string) =>
    /(?<![a-z])(?:salari(?:u|ul|i|ile|ilor)|leaf[a-z]*|lichidare|drepturi (?:salariale|banesti))(?![a-z])/.test(
      folded(text),
    ),
  loan: (text: string) =>
    /(?<![a-z])(?:imprumut|impr(?:um)?(?![a-z])|creditare|aport|asociat|restit|rambursare)/.test(
      folded(text),
    ),
  /** A loan by name: `asociat` or `restituire` alone may be dividends or expenses. */
  lent: (text: string) =>
    /(?<![a-z])(?:imprumut|impr(?:um)?(?![a-z])|creditare)/.test(folded(text)),
  /** A document that is no invoice, though it gives a number and an amount like one. */
  proforma: (text: string) => /(?<![a-z])pro[^a-z0-9]?form/.test(folded(text)),
  /** An import's duties and VAT, owed to the customs authority. */
  customs: (text: string) =>
    /(?<![a-z])(?:vama(?:l[a-z]*)?|vamii|vamilor|mrn|dvi|import)(?![a-z])/.test(folded(text)),
  /** Banknotes, put in or taken out. */
  cash: (text: string) =>
    /(?<![a-z])(?:numerar|cash|atm|bancomat|depunere|retragere|ridicare|casier)/.test(folded(text)),
  /** A local budget's money: never ANAF's. */
  localTax: (text: string) =>
    /(?<![a-z])(?:primari|consiliul? local|buget(?:ul|ului)? local|amend|(?:impozit|taxa|imp)[a-z]* (?:pe |local )?(?:auto|cladir|teren|mijloa|local|salubri))/.test(
      folded(text),
    ),
  /** Money going back, or a document undone. */
  reversal: (text: string) =>
    /(?<![a-z])(?:retur|storn|anulat|anular|ramburs|restitui|refund|eronat|gresit)/.test(
      folded(text),
    ),
  /** Undone whatever it is: a loan repaid is no return of money paid by mistake. */
  undone: (text: string) =>
    /(?<![a-z])(?:retur|storn|anulat|anular|refund|eronat|gresit)/.test(folded(text)),
  /** Money that is not an invoice's: an advance, a deposit, interest, a penalty. */
  apart: (text: string) =>
    /(?<![a-z])(?:avans|acont|garanti|depozit|penalit|dobanz|dobanda|amend|popri)/.test(
      folded(text),
    ),
};

/** The tax ids a text prints: labelled (`CUI`, `RO…`), or bare digits that are a valid one. */
export function taxIdsIn(text: string, valid: (id: string) => boolean): Set<string> {
  const read = folded(text);
  const labelled = [
    ...read.matchAll(
      /(?<![a-z0-9])(?:c\.?u\.?i|c\.?i\.?f|cod(?:ul)? fiscal)[^a-z0-9]*(?:ro)?\s?(\d{2,10})(?!\d)/g,
    ),
    ...read.matchAll(/(?<![a-z0-9])ro\s?(\d{4,10})(?![a-z0-9])/g),
  ].map((hit) => hit[1]!);
  const plain = [...read.matchAll(/(?<![a-z0-9])(?<!\d[-/.,])\d{6,10}(?![a-z0-9])(?![-/.,]\d)/g)]
    .map((hit) => hit[0])
    .filter(valid);
  return new Set([...labelled, ...plain]);
}

/** A month, `YYYY-MM`; or its number alone (`-10`) where the text gives no year. */
export type Period = string;

/** What a text holds beside what was understood of it. */
export interface Remainder {
  /** The words and numbers nothing explains. */
  words: string[];
  /** The months it speaks of. */
  periods: Period[];
}

/** What may be set aside of one text, by what it is compared with. */
export interface Understood {
  /** The words that say nothing against the booking. */
  words: ReadonlySet<string>;
  /** Where the text gives the numbers of the invoices it pays. */
  spans?: readonly Span[];
  /** The names of who pays and who is paid. */
  names?: readonly (readonly string[])[];
  /** The tax ids of the same. */
  taxIds?: ReadonlySet<string>;
  /** The days the booking itself has: the movement's and the invoice's. */
  days?: readonly string[];
  /** The movement's amount, as a statement writes it (`1210.00`). */
  amount?: string;
  /** Beside an invoice's own number, or a loan's word, other days, contracts and customer codes
   * describe it. */
  numbered?: boolean;
  /** Only whole words, the booking's own days and what the text gives of it count: no beginning of a
   * name and no order number. */
  strict?: boolean;
}

/** The words of a text that may be learned: three letters or more. */
export const wordsIn = (text: string) =>
  folded(text).match(/(?<![a-z0-9])[a-z]{3,}(?![a-z0-9])/g) ?? [];

const set = (words: string) => new Set(words.split(/\s+/).filter(Boolean));
/** What payments say whatever they are for. */
const connecting =
  'nr numar numarul no din de la pe pt ptr pentru catre cu in si lei ron plata platii plati platile platilor platit platita platite platim platesc achit achitam achitat achitata achitate achitare achitarea lichidat multumim pl online virament viramentul viramente srl srld sa pfa ii if data';
/** The remainder of an invoice's payment that says nothing more: the payment, the invoice, goods. */
export const invoiceWords = set(
  `${connecting} ach incasare incasarea incasari incasat incasata incas cv cval contravaloare contravaloarea contravalorii marfa marfii marfuri marfurile marfurilor seria serie serii facturilor`,
);
/** Beside its number, also what an invoice's payment is usually described with. */
export const numberedWords = new Set([
  ...invoiceWords,
  ...set(
    'f rest partial partiala partiale integral integrala diferenta servicii serviciul serviciului serviciile serviciilor prestari produs produsul produse produsele produselor abonament abonamentul abonamentului abonamente luna lunii debitare directa scadenta scadent scad emisa fiscala fiscale aferenta',
  ),
]);
export const loanWords = set(
  `${connecting} imprumut imprumutul imprumutului impr imprum restituire restituirea restit creditare rambursare asociat asociati asoc asociatului rata partial partiala integral firma societate`,
);
export const salaryWords = set(
  `${connecting} salariu salariul salariului salarii salariile salar sal leafa lichidare luna lunii net`,
);
export const feeWords = set(
  `${connecting} com comis adm pos interbanc comision comisioane comisionul taxa taxe speze spezele administrare cont contului curent pachet lunar lunara luna op ordin interbancar interbancara intrabancar intrabancara bancar bancare bancara banca tranzactie tranzactii transfer incasare procesare extras sms internet banking card utilizare`,
);
export const interestWords = set(
  `${connecting} dobanda dobanzi dob creditoare cont contului curent disponibil disponibilitati depozit bonificata lunara luna`,
);

/** Words for another kind of money or document than the invoice whose number stands beside them:
 * they are never set down as merely unknown. A name, goods or a place may be. */
const another =
  /^(?:av|avs|bo|gir|girat|ces|comp|dif|disc|dob|maj|pen|popr|caut|ramb|spons|nir|curs|tert|terti|pf|prof|nu|fara|alt|alta|alte|altele|tva|cas|cass|cam|gbe|cec|usd|eur|euro|gbp|chf|huf|prim[ae]|tax[ae]|buna|parti|social[ae]?|comis|comisi.*|(?:dividend|decontu?r?i?$|diurn|bonus|tichet|vouch|popri|sponsor|donati|cotiz|impoz|contrib|credit|chiri|inchiri|compens|regulariz|dubl|gres|eron|discount|reducer|rabat|bonific|ofert|deviz|anticip|arvun|transa|cesiun|execut|despag|daun|ajutor|indemn|concedi|pensi|chenzin|cauti|retin|actiuni|capital|schimb|valut|numerar|cash|depun|retrag|ridic|bilet|incasso|factoring|scont|escont|penaliz|major|refuz|neaccept|litig|necuven|repet|corect|ajust|bacsis|premi).*)$/;
export const ofAnother = (word: string) => another.test(word);
/** Whether a word nobody understood may stand beside an invoice's number: no digits, which could be
 * another document's, unless they are a car's plate, and no word for another kind of money. */
export const ordinary = (word: string) =>
  /^(?:[a-z]+|[a-z]{1,2}\d{2,3}[a-z]{3})$/.test(word) && !ofAnother(word);

/** Whether two words are one slip apart: a letter missing, added, changed or swapped. */
function slip(a: string, b: string) {
  if (Math.abs(a.length - b.length) > 1) return false;
  let at = 0;
  while (at < a.length && a[at] === b[at]) at++;
  const [restA, restB] = [a.slice(at), b.slice(at)];
  return (
    restA.slice(1) === restB ||
    restA === restB.slice(1) ||
    restA.slice(1) === restB.slice(1) ||
    (restA[0] === restB[1] && restA[1] === restB[0] && restA.slice(2) === restB.slice(2))
  );
}
const isInvoiceWord = (word: string) =>
  /^(?:fact|fact?r?|fct|ft|fv|ff|inv|invoices?)$/.test(word) ||
  ['factura', 'facturi', 'facturii', 'facturile'].some((known) => slip(word, known));

const monthNumber = (name: string) =>
  ['ian', 'feb', 'mar', 'apr', 'mai', 'iun', 'iul', 'aug', 'sep', 'oct', 'noi', 'dec'].indexOf(
    name.slice(0, 3).replace('nov', 'noi'),
  ) + 1;
const two = (value: number | string) => String(value).padStart(2, '0');
const previousMonth = (day: string) => {
  const [year, at] = day.split('-').map(Number) as [number, number];
  return at === 1 ? `${year - 1}-12` : `${year}-${two(at - 1)}`;
};

/**
 * Reads a text whole: sets aside what is understood and returns what is left. A day is set aside
 * when it is one of the booking's own; a month always, and returned for the caller to compare;
 * anything else that nothing explains stays, whatever it is.
 */
export function remainderOf(text: string, bookingDate: string, known: Understood): Remainder {
  let read = folded(text);
  const drop = (pattern: RegExp, keep: (hit: RegExpMatchArray) => boolean = () => false) => {
    read = read.replace(pattern, (...found) => {
      const at = found.findIndex((item) => typeof item === 'number');
      return keep(found.slice(0, at) as unknown as RegExpMatchArray)
        ? (found[0] as string)
        : ' '.repeat((found[0] as string).length);
    });
  };
  // `Conform` says nothing only directly before the invoice.
  drop(new RegExp(`(?<![a-z])(?:cf|conf|conform)(?=[ .]{1,2}${invoiceWord}(?![a-z]))`, 'g'));
  for (const { from, to } of known.spans ?? [])
    read = read.slice(0, from) + ' '.repeat(to - from) + read.slice(to);
  drop(setAside[0]!);
  drop(/(?<![a-z])(?:s\.? ?r\.? ?l\.?(?: ?-? ?d\.?)?|s\. ?a\.?|c ?\/ ?v(?:al)?|c\.v\.)(?![a-z])/g);
  // Tax ids: whole, with their label.
  drop(
    /(?<![a-z0-9])(?:(?:c\.?u\.?i|c\.?i\.?f|cod(?:ul)? fiscal)[^a-z0-9]*)?(?:ro ?)?(\d{2,10})(?![a-z0-9])/g,
    (hit) => !known.taxIds?.has(hit[1]!),
  );
  drop(
    /(?<![\d/.,-])(\d+(?:[. ]\d{3})*|\d+)(?:[.,](\d{2}))?(?![\d/-]|[.,]\d)/g,
    (hit) => `${hit[1]!.replace(/\D/g, '')}.${hit[2] ?? '00'}` !== known.amount,
  );
  const ofBooking = (monthDay: string, year?: string) =>
    known.numbered ||
    !!known.days?.some((item) => item.slice(5) === monthDay && (!year || item.startsWith(year)));
  drop(
    new RegExp(`(?<!\\d)((?:19|20)\\d{2})[-/.](${month})[-/.](${day})(?!\\d)`, 'g'),
    (hit) => !ofBooking(`${two(hit[2]!)}-${two(hit[3]!)}`, hit[1]),
  );
  drop(
    new RegExp(
      `(?<!\\d)(?<!\\d[-/.])(${day})[-/.](${month})(?:[-/.]((?:19|20)?\\d{2}))?(?!\\d)(?![-/.]\\d)`,
      'g',
    ),
    (hit) => !ofBooking(`${two(hit[2]!)}-${two(hit[1]!)}`, hit[3] && `20${hit[3].slice(-2)}`),
  );
  drop(
    new RegExp(
      `(?<![\\d/.,-])(${day}) (${months}|nov)(?![a-z])(?: ((?:19|20)\\d{2})(?!\\d))?`,
      'g',
    ),
    (hit) => !ofBooking(`${two(monthNumber(hit[2]!))}-${two(hit[1]!)}`, hit[3]),
  );
  drop(/(?<![a-z])va multumim(?![a-z])/g);
  if (known.words === salaryWords) drop(/(?<![a-z])drepturi (?:salariale|banesti)(?![a-z])/g);
  // The bank's own order number.
  if (!known.strict)
    drop(/(?<![a-z0-9])(?:op|ordin(?: de)? plata)(?: ?nr\.?)? ?\d{1,10}(?![a-z0-9]|[-/.]\d)/g);
  // The year the invoice is given (`datedOtherwise` compares it).
  if (known.numbered || known.strict)
    drop(/(?<=(?<![a-z])(?:din|anul)[ .]{1,2})(?:19|20)\d{2}(?![a-z0-9/-]|[.,]\d)/g);
  if (known.numbered)
    drop(
      /(?<![a-z0-9])(?:contract[a-z]*|ctr|comand[a-z]*|cmd|aviz[a-z]*|mandat|ref|referinta|(?:cod )?(?:client|abonat)|cod)[^a-z0-9]*(?:(?:nr|no|cod)[^a-z0-9]*)?[a-z]{0,4}[-/]?\d[a-z0-9]*(?:[-/.]\d+)*(?![a-z0-9])/g,
    );

  const periods: Period[] = [];
  const period = (pattern: RegExp, of: (hit: RegExpMatchArray) => Period) =>
    drop(pattern, (hit) => {
      periods.push(of(hit));
      return false;
    });
  period(/(?<![a-z])(?:luna|lunii) (?:anterioara|trecuta|precedenta)(?![a-z])/g, () =>
    previousMonth(bookingDate),
  );
  period(new RegExp(`(?<![\\d/.-])(${month})[-/.]((?:19|20)\\d{2})(?![\\d/.-])`, 'g'), (hit) =>
    [hit[2], two(hit[1]!)].join('-'),
  );
  period(
    new RegExp(
      `(?<![a-z])(${months}|nov)(?![a-z])\\.?(?:[^a-z0-9]{0,3}((?:19|20)\\d{2})(?!\\d))?`,
      'g',
    ),
    (hit) => `${hit[2] ?? ''}-${two(monthNumber(hit[1]!))}`,
  );

  const names = (known.names ?? []).flat();
  // A shortened name: five letters or more, and never a word for another kind of money, which a
  // name may only happen to begin with (`comp.`, for `Compania de Apa`).
  const shortened = (word: string) =>
    !known.strict &&
    word.length >= 5 &&
    !ofAnother(word) &&
    names.some((name) => name.startsWith(word));
  const words = (read.match(/[a-z0-9]+/g) ?? []).filter(
    (word) =>
      !(
        // `rest.` is short for a refund as well as for the rest of an invoice.
        (known.words.has(word) && !(known.strict && word === 'rest')) ||
        ((known.words === invoiceWords || known.words === numberedWords) && isInvoiceWord(word)) ||
        names.includes(word) ||
        shortened(word)
      ),
  );
  return { words, periods };
}

/** Whether the months a text speaks of are the months of what it would settle, all of them. */
export function samePeriods(periods: readonly Period[], dates: readonly string[]) {
  const fits = (period: Period, date: string) =>
    period.startsWith('-') ? date.slice(4, 7) === period : date.slice(0, 7) === period;
  return (
    !periods.length ||
    (periods.every((period) => dates.some((date) => fits(period, date))) &&
      dates.every((date) => periods.some((period) => fits(period, date))))
  );
}

/** What a text gives of a date. */
type GivenDate = {
  year?: string | undefined;
  month?: string | undefined;
  day?: string | undefined;
};
const given = new RegExp(
  [
    `(?<y1>(?:19|20)\\d{2})[-/.](?<m1>${month})[-/.](?<d1>${day})(?!\\d)`,
    `(?<d2>${day}) ?[-/.] ?(?<m2>${month})(?: ?[-/.] ?(?<y2>(?:19|20)?\\d{2}))?(?![\\d/-]|[.,]\\d| ?(?:lei|ron|eur))`,
    `(?<d3>${day}) (?<n3>${months}|nov)(?![a-z])(?:[^a-z0-9]{0,3}(?<y3>(?:19|20)\\d{2})(?!\\d))?`,
    `(?<m4>${month})[-/.](?<y4>(?:19|20)\\d{2})(?![\\d/-])`,
    `(?<n5>${months}|nov)(?![a-z])(?:[^a-z0-9]{0,3}(?<y5>(?:19|20)\\d{2})(?!\\d))?`,
    `(?<y6>(?:19|20)\\d{2})(?![a-z0-9/-]|[.,]\\d)`,
  ].join('|'),
  'y',
);
function dateAt(read: string, at: number): GivenDate | null {
  given.lastIndex = at;
  const found = given.exec(read)?.groups;
  if (!found) return null;
  const pick = (letter: string) =>
    [1, 2, 3, 4, 5, 6].map((index) => found[`${letter}${index}`]).find(Boolean);
  const [year, name, number, of] = [pick('y'), pick('n'), pick('m'), pick('d')];
  return {
    year: year && (year.length === 2 ? `20${year}` : year),
    month: name ? two(monthNumber(name)) : number && two(number),
    day: of && two(of),
  };
}
const fits = (found: GivenDate, date: string) => {
  const [year, at, of] = date.split('-');
  return (
    (!found.year || found.year === year) &&
    (!found.month || found.month === at) &&
    (!found.day || found.day === of)
  );
};

/**
 * Whether a text dates the invoices it names otherwise than they are: a date, month or year
 * directly after a number (`FV-7 din 01.02.2025`, `FV-7/2025`), or a date a text gives with `din`,
 * `dt.` or a word for an invoice, unless it is a contract's or the payment's own. Dates tied to
 * nothing (`servicii 08.2026`) are not the invoice's.
 */
export function datedOtherwise(
  text: string,
  invoices: readonly (Span & { date: string })[],
  bookingDate: string,
): boolean {
  const read = folded(text);
  const lead = '(?:din|dt|data|emis[a-z]*|la|de|pe|in|luna|lunii|anul)(?![a-z])';
  const after = new RegExp(`[^a-z0-9]{0,3}(?:${lead}[^a-z0-9]{0,3})*`, 'y');
  for (const { to, date } of invoices) {
    after.lastIndex = to;
    const found = dateAt(read, to + (after.exec(read)?.[0].length ?? 0));
    if (found && !fits(found, date)) return true;
  }
  const spoken = new RegExp(
    `(?<![a-z0-9])(?:din|dt|data|${invoiceWord})(?![a-z])[^a-z0-9]{1,3}`,
    'g',
  );
  const elses = new RegExp(
    `(?<![a-z])${otherNumbered}[^a-z0-9]*(?:${numberWord}[^a-z0-9]*)?[a-z0-9/-]*[^a-z0-9]*$`,
  );
  return [...read.matchAll(spoken)].some((hit) => {
    const found = dateAt(read, hit.index + hit[0].length);
    if (!found || elses.test(read.slice(0, hit.index))) return false;
    // A month alone may be the one the services were given in.
    const said = found.day ? found : { year: found.year };
    return !fits(said, bookingDate) && !invoices.some(({ date }) => fits(said, date));
  });
}
