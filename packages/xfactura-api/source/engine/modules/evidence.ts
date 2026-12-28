import { and, asc, eq, inArray, isNotNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { DomainError, requireCondition } from 'xfactura-core/errors';
import { hashOf } from 'xfactura-core/hash';
import type { DataClass } from 'xfactura-core/kernel';
import { answerClasses, questionKind, questionKindIds } from 'xfactura-core/questions/kinds';
import { isValidCnp } from 'xfactura-core/ro/identifiers';
import { retailVersions, type B2cRule } from 'xfactura-core/ro/retail';
import type { Transaction } from '../db/database';
import {
  artifactEvents,
  artifacts,
  bankMovements,
  bankStatements,
  commands,
  documents,
  employmentTerms,
  enterpriseMembers,
  evidence,
  garnishmentReleases,
  garnishments,
  parties,
  payrollLines,
  payrollRuns,
  questionAnswers,
  questions,
  regesRecords,
  spvMessages,
  type Role,
} from '../db/schema';
import { idSchema, roleAllows, type Actor, type Commands } from '../kernel/commands';
import { asksAboutCnp, maskCnpText, printsCnp, shownFilename } from '../kernel/personal';
import { evidenceUsed, legacyBenefits, q } from '../kernel/work';
import { answerMediaType } from '../db/invariants';
import { declarationClasses } from './declarations';
import { parseInvoiceArchive } from '../adapters/archive';
import { sha256, type ObjectStore } from '../adapters/object-store';
import {
  decodeText,
  evidenceFormats,
  imageSize,
  imageType,
  longLine,
  sniffFormat,
  textEncodings,
  textFileExtractor,
  textFileLines,
  visionImageTypes,
  type EvidenceFormat,
  type VisionImageType,
} from '../adapters/evidence-text';
import {
  extractPdfText,
  pdfTextExtractor,
  pdfTextLimits,
  pdfTextSettled,
  type PdfText,
} from '../adapters/pdf-text';
import { movementTexts } from './treasury';

export const evidenceInput = z
  .object({
    filename: z
      .string()
      .min(1)
      .max(240)
      .refine((name) => !/[\x00-\x1f]/.test(name), 'Numele documentului nu este valid.'),
    mediaType: z.string().min(1).max(150),
    base64: z.base64().max(Math.ceil((64 * 1024 * 1024 * 4) / 3)),
  })
  .strict();
export const evidenceView = z.object({
  id: z.string(),
  hash: z.string(),
  filename: z.string(),
  mediaType: z.string(),
  size: z.number(),
});

/** What `evidence.read` returns per call, at most; the inline limit SECURITY.md promises. */
export const evidenceReadLimit = 256 * 1024;
/** The least an agent may ask for: the envelope and one part of a line always fit. */
const evidenceReadMinimum = 8 * 1024;
/**
 * The largest image `evidence.read` returns (mode `image`), whose base64 is then at most 5 MiB:
 * the per-image limit of the common vision APIs, measured on the base64 (Anthropic's on Amazon
 * Bedrock and Google Cloud; its own API takes 10 MB). `maxBytes` does not apply to images.
 */
export const imageBase64Limit = 5 * 1024 * 1024;
export const imageByteLimit = (imageBase64Limit / 4) * 3;
/** The longest side a vision model accepts, in pixels. */
export const imagePixelLimit = 8000;

export const evidenceReadInput = z
  .object({
    id: z.uuid(),
    /** `meta`: what the file is and how to read it; `text`: its lines, page by page; `image`: a
     * photo or scan itself, base64, for the agent's own vision model. */
    mode: z.enum(['meta', 'text', 'image']),
    /** Only this page (from 1); without it, from the first page or the cursor on. */
    page: z.number().int().min(1).max(100_000).optional(),
    /** The previous call's `next`, to continue where it stopped. */
    cursor: z
      .string()
      .regex(/^\d{1,6}:\d{1,7}$/)
      .nullable()
      .optional(),
    /** The most bytes this call's JSON result may take. */
    maxBytes: z.number().int().min(evidenceReadMinimum).max(evidenceReadLimit).default(65_536),
  })
  .strict();

const readingFailure = z.object({
  reason: z.enum(['encrypted', 'corrupt', 'too_large', 'timeout', 'failed']),
  limit: z.enum(['input', 'pages', 'text', 'memory']).nullable(),
});
export const evidenceReading = evidenceView.extend({
  /** What the bytes are, whatever media type the file was declared with. */
  format: z.enum(evidenceFormats),
  encoding: z.enum(textEncodings).nullable(),
  /** Pages of a PDF; 1 for a text file or an image; null when unknown. */
  pageCount: z.number().nullable(),
  /** Whether the engine reads text in the file; when false, nothing here can be cited. */
  textLayer: z.boolean(),
  pagesWithoutText: z.array(z.number()),
  /** How to read it: `text` here, `vision` with the agent's own model (no OCR on the server),
   * or `unreadable` (see `failure` and `note`). */
  reading: z.enum(['text', 'vision', 'unreadable']),
  failure: readingFailure.nullable(),
  /** The text layer's version; line numbers, and citations to them, hold for it. */
  extractor: z.string().nullable(),
  /** What to do next, for agents, in English; null when the text reads whole. */
  note: z.string().nullable(),
  /** `text` mode: the lines of the pages read, numbered from 1 on each page. A line longer than
   * 1,000 characters comes in parts, each with the line's number. */
  pages: z
    .array(
      z.object({
        page: z.number(),
        lineCount: z.number(),
        lines: z.array(
          z.object({
            line: z.number(),
            text: z.string(),
            part: z.number().optional(),
            parts: z.number().optional(),
          }),
        ),
      }),
    )
    .optional(),
  /** `text` mode: the cursor of the rest, or null when this call reached the end. */
  next: z.string().nullable().optional(),
  /** `image` mode: the image, its type judged from its bytes, its size from its header (null
   * when the header does not say). Over MCP the bytes travel as an image content block instead
   * of `base64`. */
  image: z
    .object({
      mediaType: z.enum(visionImageTypes),
      width: z.number().nullable(),
      height: z.number().nullable(),
      bytes: z.number(),
      base64: z.string().optional(),
    })
    .optional(),
});
export type EvidenceReading = z.infer<typeof evidenceReading>;

/** A file's text layer: what `evidence.read` shows and what citations are checked against. */
const textLayer = z.object({
  format: z.enum(evidenceFormats),
  encoding: z.enum(textEncodings).nullable(),
  extractor: z.string().nullable(),
  pageCount: z.number().nullable(),
  /** `pages[p - 1][l - 1]` is line `l` of page `p`. */
  pages: z.array(z.array(z.string())),
  failure: readingFailure.nullable(),
});
export type TextLayer = z.infer<typeof textLayer>;

/** The cached text layer's kind: every reader's version, so that a new one derives it again. */
const textLayerKind = `text-layer.1.${textFileExtractor}.${pdfTextExtractor}`;
const textFileLimit = pdfTextLimits.inputBytes;

type EvidenceRecord = typeof evidence.$inferSelect;

/** A listed file: with its data classes, and `redacted` (no name) when the caller may not read
 * them, as `evidence.read` and `evidence.get` then refuse it. */
export const evidenceListItem = evidenceView.extend({
  filename: z.string().nullable(),
  /** Null for a redacted file the engine wrote, an answer or a return's XML: they would tell what
   * it says. */
  hash: z.string().nullable(),
  size: z.number().nullable(),
  /** What the file holds: `evidence`, and the classes of the records that use it (below). */
  dataClasses: z.array(z.string()),
  redacted: z.literal(true).optional(),
});

/** The payroll records that cite a file: an employment contract, a correction's document, a
 * garnishment order or its release, a REGES-ONLINE receipt. */
const payrollFiles = [
  [employmentTerms, employmentTerms.evidenceId],
  [payrollRuns, payrollRuns.correctionEvidenceId],
  [garnishments, garnishments.evidenceId],
  [garnishmentReleases, garnishmentReleases.evidenceId],
  [regesRecords, regesRecords.evidenceId],
] as const;

/** The codes the register gives, in any of its versions, a buyer who is a person without a tax
 * code (`ro.efactura.b2c`). Any version's, whatever the document's date: they only tell what a
 * file holds. */
const unidentifiedCodes = new Set(
  retailVersions
    .filter((version) => version.key === 'ro.efactura.b2c')
    .map((version) => (version.value as B2cRule).unidentified),
);

const invoicerImport = 'invoices.importInvoicer';
/** The hash `Commands.run` keeps for an import of the file: of the operation and its input. */
const importHash = (evidenceId: string) =>
  hashOf({ operation: invoicerImport, input: { evidenceId } });

/** A file and a document recorded from it, with the kind of the document's partner. */
type RecordedDocument = {
  evidenceId: string;
  id: string;
  bodyHash: string;
  partner: string | null;
};
/** The parties' codes in a document's body, whatever its kind. */
type RecordedBody = {
  customer?: { taxId?: unknown; country?: unknown };
  supplier?: { taxId?: unknown };
  seller?: { taxId?: unknown };
  buyerTaxId?: unknown;
};

/**
 * The files documents were recorded from, each with its document: the file a document reads, and,
 * of an e-Factura message, the archive it came in and the invoice's XML in it, kept under the name
 * ANAF gives it (the upload's index, all digits). That XML is the document's own file only when the
 * message recorded the document: the copy of a sale the books already held is its message's alone,
 * and one kept under another name is found by what it is when it is opened (`Evidence.copyOf`).
 */
async function recordedDocuments(
  tx: Pick<Transaction, 'select'>,
  companyId: string,
  ids?: readonly string[],
): Promise<RecordedDocument[]> {
  const archives = await tx
    .select({ id: spvMessages.evidenceId, documentId: spvMessages.documentId })
    .from(spvMessages)
    .where(
      and(
        eq(spvMessages.companyId, companyId),
        isNotNull(spvMessages.documentId),
        ids ? inArray(spvMessages.evidenceId, [...ids]) : isNotNull(spvMessages.evidenceId),
      ),
    );
  const members = await tx
    .select({ id: evidence.id, documentId: spvMessages.documentId })
    .from(evidence)
    .innerJoin(
      spvMessages,
      and(
        eq(spvMessages.companyId, evidence.companyId),
        eq(
          spvMessages.uploadId,
          sql`substr(${evidence.filename}, 1, length(${evidence.filename}) - 4)`,
        ),
        sql`${spvMessages.uploadId} not glob '*[^0-9]*'`,
        isNotNull(spvMessages.documentId),
      ),
    )
    .where(
      and(
        eq(evidence.companyId, companyId),
        eq(evidence.mediaType, 'application/xml'),
        sql`lower(${evidence.filename}) like '%.xml'`,
        ids ? inArray(evidence.id, [...ids]) : undefined,
      ),
    );
  const files = new Map<string, Set<string>>();
  for (const { id, documentId } of [...archives, ...members])
    files.set(documentId!, (files.get(documentId!) ?? new Set()).add(id!));
  const rows = await tx
    .select({
      id: documents.id,
      evidenceId: documents.evidenceId,
      bodyHash: documents.bodyHash,
      partner: parties.kind,
    })
    .from(documents)
    .leftJoin(
      parties,
      and(eq(parties.companyId, documents.companyId), eq(parties.id, documents.partyId)),
    )
    .where(
      and(
        eq(documents.companyId, companyId),
        ids
          ? or(inArray(documents.evidenceId, [...ids]), inArray(documents.id, [...files.keys()]))
          : undefined,
      ),
    );
  const wanted = ids && new Set(ids);
  return rows.flatMap((row) =>
    [...new Set([row.evidenceId, ...(files.get(row.id) ?? [])])].flatMap((file) =>
      file && (!wanted || wanted.has(file)) ? [{ ...row, evidenceId: file }] : [],
    ),
  );
}

/** Whether a code in a document's body is a person's: a CNP, or the one the register gives a
 * Romanian buyer who gave none. */
function namesIndividual({ customer, supplier, seller, buyerTaxId }: RecordedBody) {
  const digits = (code: unknown) =>
    typeof code === 'string' ? code.replace(/\s+/g, '').replace(/^RO/i, '') : '';
  return (
    [customer?.taxId, supplier?.taxId, buyerTaxId, seller?.taxId].some((code) =>
      isValidCnp(digits(code)),
    ) ||
    (customer?.country === 'RO' && unidentifiedCodes.has(digits(customer.taxId)))
  );
}

/**
 * Whether each document read so far holds a person's CNP or code, by its id and its body's hash.
 * A recorded document never changes, so it is read once: `evidence.list` asks about every document
 * of a company. Only the answer is kept, no text.
 */
const verdicts = new Map<string, boolean>();
const verdictLimit = 200_000;
const verdictKey = ({ id, bodyHash }: Pick<RecordedDocument, 'id' | 'bodyHash'>) =>
  `${id}:${bodyHash}`;

/** Those of these documents whose facts or citations name a person by code or print a CNP. */
async function personalDocuments(
  tx: Pick<Transaction, 'select'>,
  companyId: string,
  recorded: readonly RecordedDocument[],
): Promise<Set<string>> {
  const unread = [
    ...new Set(recorded.filter((row) => !verdicts.has(verdictKey(row))).map((row) => row.id)),
  ];
  const personal = new Set(
    recorded.filter((row) => verdicts.get(verdictKey(row))).map((row) => row.id),
  );
  for (let at = 0; at < unread.length; at += 500)
    for (const row of await tx
      .select({
        id: documents.id,
        bodyHash: documents.bodyHash,
        body: documents.body,
        citations: documents.citations,
      })
      .from(documents)
      .where(
        and(eq(documents.companyId, companyId), inArray(documents.id, unread.slice(at, at + 500))),
      )) {
      const body = JSON.parse(row.body) as RecordedBody;
      const held =
        namesIndividual(body) ||
        printsCnp([body, row.citations && (JSON.parse(row.citations) as unknown)]);
      if (held) personal.add(row.id);
      if (verdicts.size >= verdictLimit) verdicts.clear();
      verdicts.set(verdictKey(row), held);
    }
  return personal;
}

/** An article's codes and a line's own id in an e-Factura's XML, as `documentTexts` leaves them
 * out: thirteen digits there are an EAN. Only the code itself, never a comment beside it. */
const xmlCodes =
  /(<(?:[\w.-]+:)?(?:(?:Standard|Sellers|Buyers)ItemIdentification|(?:Invoice|CreditNote)Line)(?:\s[^<>]*)?>\s*<(?:[\w.-]+:)?ID(?:\s[^<>]*)?>|<(?:[\w.-]+:)?ItemClassificationCode(?:\s[^<>]*)?>)[^<]*/g;

/** An XML without what its reader does not see between two characters of a text: comments,
 * processing instructions, the bounds of CDATA sections. One pass, whatever a sender nests. */
function withoutUnseen(text: string) {
  const ends = { '<!--': '-->', '<?': '?>', '<![CDATA[': ']]>' } as const;
  let seen = '';
  let at = 0;
  for (const { 0: start, index } of text.matchAll(/<!--|<\?|<!\[CDATA\[/g)) {
    if (index < at) continue;
    const end = ends[start as keyof typeof ends];
    const close = text.indexOf(end, index + start.length);
    if (close < 0) break;
    seen += text.slice(at, index);
    if (start === '<![CDATA[') seen += text.slice(index + start.length, close);
    at = close + end.length;
  }
  return seen + text.slice(at);
}
/** An XML's text as its reader sees it, its characters written by number (`&#49;`) read. */
const xmlSeen = (text: string) =>
  withoutUnseen(text)
    .replace(xmlCodes, '$1')
    .replace(
      /&#(?:x0*([0-9a-f]{1,6})|0*(\d{1,7}));/gi,
      (written, hex?: string, decimal?: string) => {
        const code = hex === undefined ? Number(decimal) : parseInt(hex, 16);
        return code <= 0x10ffff ? String.fromCodePoint(code) : written;
      },
    );

/** An MT940 statement's own text, told by its fields (its reference, an entry, an entry's text): its
 * lines break at a width, also inside a number. */
const mt940Text = /^:(?:20|61|86):/m;
/** A camt.053 statement's own text, and where one text of a payment ends and the next starts. */
const camtText = /camt\.053/;
const nextText = /\s{0,40}<\/(?:[\w-]+:)?Ustrd>\s*<(?:[\w-]+:)?Ustrd>\s*/g;
/** A bank's text as its import joins it, a payment's texts one per line, without the empty lines an
 * MT940 may have; null for a text that is not a bank's. */
function bankText(text: string) {
  if (mt940Text.test(text)) return text.replace(/\n(?:[ \t]*\n)+/g, '\n');
  return camtText.test(text) ? text.replace(nextText, '\n') : null;
}
/** Whether a text prints a CNP as a text is read (`maskCnpText`), over two lines too in a bank's. */
const textPrintsCnp = (text: string) => {
  const bank = bankText(text);
  const read = bank ?? text;
  return maskCnpText(read, false, [], bank !== null) !== read;
};

/** Whether a file's lines print a CNP: an XML's as they are written, its comments included, and as
 * its reader sees them. */
const layerPrintsCnp = ({ format, pages }: TextLayer) =>
  pages.some((lines) => {
    const text = lines.join('\n');
    if (format !== 'xml') return textPrintsCnp(text);
    return (
      textPrintsCnp(text.replace(xmlCodes, '$1')) ||
      (/&#|<!|<\?/.test(text) && textPrintsCnp(xmlSeen(text)))
    );
  });

/** The invoice in each e-Factura archive opened so far, by their hashes; null without one. */
const archivedInvoices = new Map<string, string | null>();

/**
 * The data classes of files beyond `evidence`, from what uses them, so that files recorded before
 * classes existed have them too:
 * - a return's files (its XML, ANAF's PDF, the signed copy, ANAF's answers): the return's
 *   (`declarationClasses`): D112's `payroll` and `personal`, the CNPs of D205 and the others;
 * - a file a document reads whose counterparty is an individual: known by a CNP (a B2C invoice's
 *   XML, BT-47; a purchase from an individual; the invoicer's export), or a Romanian buyer who
 *   gave no code, written with the code `ro.efactura.b2c` gives such a person and known by name
 *   and address (an invoice issued with `b2c.identification: 'none'`; the invoicer's export):
 *   `personal`; so is a file a document reads whose partner is an individual, whatever field
 *   names them (a contract's party), or one whose facts or citations print a CNP in any text (a
 *   company's name, a line's description, `printsCnp`); an e-Factura message's archive and its XML
 *   hold what their invoice does (`recordedDocuments`). What only the file says, and no recorded
 *   fact, is found when it is opened (`Evidence.open`);
 * - a file `invoices.importInvoicer` has read: `personal`, whatever its records' outcomes, since
 *   an invoicer export is the seller's whole invoice history and may name individuals in any
 *   record (one already imported, in conflict, of another seller, or refused); a file the import
 *   refuses as a whole (`INVOICER_EXPORT`) leaves no command record and is not classed so;
 * - a file a payroll record cites, or the answer to a payroll question: `payroll`, `personal`;
 *   a run prepared before 5 November 2026 did not name its benefits' documents, so every file
 *   nothing uses, recorded by the latest such run, is taken for one (`legacyBenefits`);
 * - a family enterprise's members' agreement, with their CNPs: `personal`.
 */
export async function evidenceClasses(
  tx: Pick<Transaction, 'select'>,
  companyId: string,
  ids?: readonly string[],
): Promise<Map<string, DataClass[]>> {
  if (ids && !ids.length) return new Map();
  const classes = new Map<string, Set<DataClass>>();
  const add = (id: string | null, kinds: readonly DataClass[]) => {
    if (!id) return;
    const set = classes.get(id) ?? new Set<DataClass>();
    for (const kind of kinds) set.add(kind);
    classes.set(id, set);
  };
  const among = (column: Parameters<typeof isNotNull>[0]): SQL =>
    ids ? inArray(column, [...ids]) : isNotNull(column);
  for (const row of await tx
    .select({ id: artifacts.evidenceId, kind: artifacts.kind })
    .from(artifacts)
    .where(and(eq(artifacts.companyId, companyId), among(artifacts.evidenceId))))
    add(row.id, declarationClasses(row.kind));
  for (const row of await tx
    .select({ id: artifactEvents.evidenceId, kind: artifacts.kind })
    .from(artifactEvents)
    .innerJoin(
      artifacts,
      and(
        eq(artifacts.companyId, artifactEvents.companyId),
        eq(artifacts.id, artifactEvents.artifactId),
      ),
    )
    .where(and(eq(artifactEvents.companyId, companyId), among(artifactEvents.evidenceId))))
    add(row.id, declarationClasses(row.kind));
  for (const [table, column] of payrollFiles)
    for (const row of await tx
      .select({ id: column })
      .from(table)
      .where(and(eq(table.companyId, companyId), among(column))))
      add(row.id, ['payroll', 'personal']);
  // An answer holding data beyond the books (a month's benefits, its sick leave): its file and
  // the files it cites (the medical certificates, the benefits' documents) hold it too.
  const classed = questionKindIds.filter((id) => {
    const kind = questionKind(id);
    return id.startsWith('pit.') || kind?.dataClasses?.length || kind?.classesOf;
  });
  const wanted = ids ? new Set(ids) : null;
  for (const row of await tx
    .select({
      id: questionAnswers.evidenceId,
      kind: questions.kind,
      subjectKind: questions.subjectKind,
      subjectId: questions.subjectId,
      params: questions.params,
      value: questionAnswers.value,
    })
    .from(questionAnswers)
    .innerJoin(
      questions,
      and(
        eq(questions.companyId, questionAnswers.companyId),
        eq(questions.id, questionAnswers.questionId),
      ),
    )
    .where(and(eq(questionAnswers.companyId, companyId), inArray(questions.kind, classed)))) {
    const kind = questionKind(row.kind)!;
    const held = answerClasses(row.kind, { kind: row.subjectKind, id: row.subjectId });
    if (!held.length) {
      // A fact of the business whose texts print a CNP (`pit.adjustments`): its own file does too.
      const typed = `${row.params} ${row.value}`;
      if ((!wanted || wanted.has(row.id)) && maskCnpText(typed, true) !== typed)
        add(row.id, ['personal']);
      continue;
    }
    const cited = kind.evidence(JSON.parse(row.value) as never);
    for (const id of [row.id, ...cited]) if (!wanted || wanted.has(id)) add(id, held);
  }
  // The documents a payroll run's benefits in kind were valued from, and those of the decisions
  // a person gave it.
  for (const row of await tx
    .select({ id: sql<string>`b.value` })
    .from(payrollLines)
    .innerJoin(sql`json_each(${payrollLines.input}, '$.benefitEvidence') b`, sql`1`)
    .where(
      and(eq(payrollLines.companyId, companyId), ids ? inArray(sql`b.value`, [...ids]) : undefined),
    ))
    add(row.id, ['payroll', 'personal']);
  // The document of a person's decision about a medical certificate (`decided`).
  for (const row of await tx
    .select({ id: sql<string>`b.value` })
    .from(payrollLines)
    .innerJoin(sql`json_each(${payrollLines.input}, '$.sickEvidence') b`, sql`1`)
    .where(
      and(eq(payrollLines.companyId, companyId), ids ? inArray(sql`b.value`, [...ids]) : undefined),
    ))
    add(row.id, ['payroll', 'personal', 'health']);
  // A run prepared before 5 November 2026 did not name them (`legacyBenefits`): every file nothing
  // in the books uses, recorded by the latest such run, may be one, and is taken for one.
  const legacy = await legacyBenefits(tx, companyId);
  if (legacy)
    for (const row of await tx
      .select({ id: evidence.id })
      .from(evidence)
      .where(
        and(
          eq(evidence.companyId, companyId),
          ids ? inArray(evidence.id, [...ids]) : undefined,
          sql`${q(evidence.createdAt)} <= ${legacy}`,
          sql`${q(evidence.mediaType)} <> ${answerMediaType}`,
          sql`not (${sql.join(evidenceUsed, sql` or `)})`,
        ),
      ))
      add(row.id, ['payroll', 'personal']);
  for (const row of await tx
    .select({ id: enterpriseMembers.evidenceId })
    .from(enterpriseMembers)
    .where(and(eq(enterpriseMembers.companyId, companyId), among(enterpriseMembers.evidenceId))))
    add(row.id, ['personal']);
  const recorded = await recordedDocuments(tx, companyId, ids);
  const personal = await personalDocuments(tx, companyId, recorded);
  for (const row of recorded)
    // Whatever field names the person: a document whose partner is an individual (a contract's
    // party, a code written with a label, a buyer who gave no code).
    if (row.partner === 'ro_individual' || personal.has(row.id)) add(row.evidenceId, ['personal']);
  // Every file the invoicer's import has read, whatever became of its records: its command record
  // keeps the hash of the operation and its input, the file (`Commands.run`).
  const imports = new Set(
    (
      await tx
        .select({ hash: commands.hash })
        .from(commands)
        .where(
          and(
            eq(commands.companyId, companyId),
            eq(commands.operation, invoicerImport),
            ids ? inArray(commands.hash, ids.map(importHash)) : undefined,
          ),
        )
    ).map((row) => row.hash),
  );
  if (imports.size)
    for (const id of ids ??
      (
        await tx.select({ id: evidence.id }).from(evidence).where(eq(evidence.companyId, companyId))
      ).map((row) => row.id))
      if (imports.has(importHash(id))) add(id, ['personal']);
  return new Map([...classes].map(([id, set]) => [id, [...set].sort()]));
}

/** A data class as a refusal names it, in Romanian. */
const classNames: Record<DataClass, string> = {
  books: 'înregistrări contabile',
  evidence: 'documente originale',
  personal: 'date personale (o persoană fizică numită prin CNP)',
  payroll: 'date salariale',
  health: 'date de sănătate (concedii medicale, coduri de diagnostic)',
  tax: 'date fiscale',
  credentials: 'credențiale',
};

/** The classes a file is known to hold, and what stops the caller from reading the others: its
 * grant's reads or its role. */
type Held = { classes: DataClass[]; reason: 'role' | 'grant' };

/** What opening a file tells its caller (`Evidence.open`). */
type Given = 'description' | 'text' | 'whole';

/** Refuses a file for the classes the caller may not read. */
function withhold({ classes, reason }: Held, missing: readonly DataClass[]): never {
  throw new DomainError(
    'EVIDENCE_CLASS',
    `Documentul conține ${missing.map((kind) => classNames[kind]).join(', ')}, pe care ${
      reason === 'grant'
        ? `citirile numite de permisiunea acestui agent nu le acoperă: o permisiune care numește o citire a acestor clase îl citește (clasele: ${missing.join(', ')})`
        : 'un vizitator nu le poate citi; le pot citi proprietarii și revizorii'
    }.`,
    403,
    { dataClasses: [...new Set([...classes, ...missing])], missing, reason },
  );
}

/** Original source files: immutable, content-addressed and company-scoped. */
export class Evidence {
  /** Text layers being derived, so that concurrent reads of one file start one reader. */
  private readonly deriving = new Map<string, Promise<TextLayer>>();

  constructor(
    private readonly commands: Commands,
    private readonly objects: ObjectStore,
  ) {}

  async record(actor: Actor, key: string, input: z.infer<typeof evidenceInput>) {
    const bytes = Buffer.from(input.base64, 'base64');
    const hash = sha256(bytes);
    return this.commands.run(
      actor,
      key,
      'evidence.record',
      { hash, filename: input.filename, mediaType: input.mediaType },
      'write',
      async (tx) => {
        const [existing] = await tx
          .select()
          .from(evidence)
          .where(and(eq(evidence.companyId, actor.companyId), eq(evidence.hash, hash)));
        if (existing)
          return {
            id: existing.id,
            hash,
            filename: existing.filename,
            mediaType: existing.mediaType,
            size: existing.size,
          };
        await this.objects.put(actor.companyId, bytes, 64 * 1024 * 1024);
        const id = this.commands.ids();
        await tx.insert(evidence).values({
          id,
          companyId: actor.companyId,
          hash,
          filename: input.filename,
          mediaType: input.mediaType,
          size: bytes.length,
          createdBy: actor.actorId,
          engineAt: this.commands.clock(),
        });
        return {
          id,
          hash,
          filename: input.filename,
          mediaType: input.mediaType,
          size: bytes.length,
        };
      },
      // A file may be kept already under another name, which may name a person: only who may read
      // the file is given it (as `evidence.list` does), and any other the name it sent.
      async (tx, access, recorded) => {
        if (recorded.filename === input.filename) return recorded;
        const disclosable = await this.commands.disclosable(tx, actor, access.role);
        const held = await this.classesOf(tx, actor.companyId, recorded.id);
        if (disclosable(asksAboutCnp(recorded.filename) ? [...held, 'personal'] : held))
          return recorded;
        return { ...recorded, filename: input.filename };
      },
    );
  }

  /** Every file with its data classes; one the caller may not read keeps its place without its
   * name (`redacted`). */
  list(actor: Actor) {
    return this.commands.read(actor, 'evidence.list', async (tx, access) => {
      const rows = await tx
        .select({
          id: evidence.id,
          hash: evidence.hash,
          filename: evidence.filename,
          mediaType: evidence.mediaType,
          size: evidence.size,
        })
        .from(evidence)
        .where(eq(evidence.companyId, actor.companyId))
        .orderBy(asc(evidence.createdAt), asc(evidence.id));
      const classes = await evidenceClasses(tx, actor.companyId);
      const disclosable = await this.commands.disclosable(tx, actor, access.role);
      return rows.map((row): z.infer<typeof evidenceListItem> => {
        const held: DataClass[] = ['evidence', ...(classes.get(row.id) ?? [])];
        return disclosable(held)
          ? {
              ...row,
              filename: shownFilename(row.filename, disclosable(['personal'])),
              dataClasses: held,
            }
          : {
              ...row,
              filename: null,
              // They would tell what the file says to whoever can write the rest of it: an answer
              // and a return's XML hold little besides the figures withheld, a B2C invoice little
              // unknown besides the buyer's CNP.
              hash: null,
              size: null,
              dataClasses: held,
              redacted: true,
            };
      });
    });
  }

  /** The data classes a file holds. */
  private async classesOf(
    tx: Pick<Transaction, 'select'>,
    companyId: string,
    id: string,
  ): Promise<DataClass[]> {
    return ['evidence', ...((await evidenceClasses(tx, companyId, [id])).get(id) ?? [])];
  }

  /**
   * The files a caller asks for, each refused unless the caller may read what it holds, and what
   * `then` reads beside them. Whatever gives a caller a file's bytes or text, or the outcome of a
   * citation checked against it, which would tell what the file says, opens it here.
   *
   * Its data classes are checked first (`requireReadable`), then, outside the transaction, its
   * text (`requirePlainText`): a PDF may take seconds to read. `gives` is what the caller goes on
   * to tell: the `whole` file, its `text` or a citation's outcome, or only its `description`.
   *
   * `shown` is a file's name as the caller reads it (`shownFilename`); the rows hold it whole.
   * `layer` is a file's text layer, read once: the one checked is the one given, since a reading
   * that failed for a time (`timeout`, `failed`) may succeed the next time.
   */
  async open<T>(
    actor: Actor,
    operation: string,
    ids: readonly string[],
    then: (tx: Transaction, rows: EvidenceRecord[]) => Promise<T>,
    { gives = 'text' as Given, missing = 'EVIDENCE' as 'EVIDENCE' | 'NOT_FOUND' } = {},
  ): Promise<{
    result: T;
    shown: (record: EvidenceRecord) => string;
    layer: (record: EvidenceRecord) => Promise<TextLayer>;
  }> {
    const { result, unread, personal } = await this.commands.read(
      actor,
      operation,
      async (tx, access) => {
        const rows: EvidenceRecord[] = [];
        const unread: { row: EvidenceRecord; held: Held }[] = [];
        for (const id of new Set(ids)) {
          const [row] = await tx
            .select()
            .from(evidence)
            .where(and(eq(evidence.companyId, actor.companyId), eq(evidence.id, id)));
          requireCondition(
            row,
            missing,
            missing === 'EVIDENCE'
              ? 'Documentul justificativ nu este disponibil.'
              : 'Documentul nu este disponibil.',
            404,
            missing === 'EVIDENCE' ? { evidenceId: id } : undefined,
          );
          const held = await this.requireReadable(tx, actor, access.role, row);
          rows.push(row);
          if (held) unread.push({ row, held });
        }
        const disclosable = await this.commands.disclosable(tx, actor, access.role);
        return { result: await then(tx, rows), unread, personal: disclosable(['personal']) };
      },
    );
    const layers = new Map<string, Promise<TextLayer>>();
    const layer = (record: EvidenceRecord) => {
      const read = layers.get(record.id) ?? this.textLayer(actor.companyId, record);
      layers.set(record.id, read);
      return read;
    };
    for (const { row, held } of unread)
      await this.requirePlainText(actor, row, await layer(row), held, gives);
    return { result, shown: (record) => shownFilename(record.filename, personal), layer };
  }

  /**
   * The archive of an e-Factura message about a document already held, whose invoice is this very
   * file, kept before under a name of the caller's: told by its bytes, as no record names the two
   * together. An archive never changes, so each is opened once.
   */
  private async copyOf(tx: Pick<Transaction, 'select'>, record: EvidenceRecord) {
    if (!/xml|text|octet-stream/i.test(record.mediaType) && !/\.xml$/i.test(record.filename))
      return undefined;
    const archives = await tx
      .select({ id: evidence.id, hash: evidence.hash })
      .from(spvMessages)
      .innerJoin(
        evidence,
        and(eq(evidence.companyId, spvMessages.companyId), eq(evidence.id, spvMessages.evidenceId)),
      )
      .where(
        and(
          eq(spvMessages.companyId, record.companyId),
          isNotNull(spvMessages.documentId),
          inArray(spvMessages.kind, ['sent', 'received']),
          // The XML of a message that created its document is the document's own file.
          ne(spvMessages.outcome, 'created'),
        ),
      );
    for (const archive of archives) {
      let invoice = archivedInvoices.get(archive.hash);
      if (invoice === undefined) {
        const bytes = await this.objects.get(record.companyId, archive.hash);
        const members = await parseInvoiceArchive(bytes).catch(() => []);
        const member = members.find((item) => item.kind === 'invoice');
        invoice = member ? sha256(member.bytes) : null;
        if (archivedInvoices.size >= verdictLimit) archivedInvoices.clear();
        archivedInvoices.set(archive.hash, invoice);
      }
      if (invoice === record.hash) return archive.id;
    }
    return undefined;
  }

  /**
   * Refuses a file whose data classes the caller may not read (`Commands.disclosable`): a
   * return's XML with CNPs and diagnoses to an agent whose grant reads no payroll, or to a viewer.
   * Returns what the file holds when its text is still to be read for a CNP: the caller may not
   * read personal data, and a document was recorded from the file or the caller's role is a viewer's.
   */
  private async requireReadable(
    tx: Transaction,
    actor: Actor,
    role: Role,
    record: EvidenceRecord,
    id = record.id,
  ): Promise<Held | null> {
    const classes = await this.classesOf(tx, actor.companyId, id);
    const disclosable = await this.commands.disclosable(tx, actor, role);
    const readable = await this.commands.readable(tx, actor);
    if (!disclosable(classes)) {
      // Why, explicitly: the classes the caller may not read, and whether its grant or its role
      // stops it. A file an agent extracted becomes `personal` once the document it recorded names
      // an individual by CNP; it reads it again only if its grant covers `personal`.
      const missing = classes.filter((kind) => !disclosable([kind]));
      withhold(
        { classes, reason: missing.every((kind) => readable([kind])) ? 'role' : 'grant' },
        missing,
      );
    }
    if (disclosable(['personal'])) return null;
    if (!(await recordedDocuments(tx, actor.companyId, [id])).length) {
      const archive = await this.copyOf(tx, record);
      if (archive) return this.requireReadable(tx, actor, role, record, archive);
      // A file no document was recorded from (a bank statement, imported or not, a contract nobody
      // recorded, an e-Factura archive and its XML whose message recorded none) is given to an
      // agent of an owner or a reviewer as it is, so that it may import or record it. Whoever only
      // reads the books, and an agent of theirs, is refused one whose text prints a CNP.
      if (roleAllows(role, 'write')) return null;
      // What an import read, however the file writes it: the file is refused when one of its
      // movements is shown without a CNP.
      if (await this.movementsPrintCnp(tx, actor.companyId, id))
        withhold({ classes, reason: readable(['personal']) ? 'role' : 'grant' }, ['personal']);
    }
    return { classes, reason: readable(['personal']) ? 'role' : 'grant' };
  }

  /** Whether a movement of a statement imported from this file is masked where movements are listed
   * (`movementTexts`). */
  private async movementsPrintCnp(tx: Transaction, companyId: string, id: string) {
    const movements = await tx
      .select({
        id: bankMovements.id,
        reference: bankMovements.reference,
        counterparty: bankMovements.counterparty,
      })
      .from(bankMovements)
      .innerJoin(
        bankStatements,
        and(
          eq(bankStatements.companyId, bankMovements.companyId),
          eq(bankStatements.id, bankMovements.statementId),
        ),
      )
      .where(and(eq(bankStatements.companyId, companyId), eq(bankStatements.evidenceId, id)));
    const shown = await movementTexts(tx, companyId, { personal: false }, movements);
    return movements.some((movement) =>
      [movement.reference, movement.counterparty].some((text) => shown(movement.id, text) !== text),
    );
  }

  /**
   * Refuses a file whose text prints a CNP no recorded fact does: an invoice's note, which its
   * reading leaves out, a comment in its XML, a PDF's line nobody extracted. A photo, a scan or a
   * file of another format has no text here, and is given as it is. The whole of a PDF or a text
   * whose reading failed (`TextLayer.failure`) is refused, as nobody can tell what it prints, and
   * so is its text when the reading may succeed another time; its description is not.
   */
  private async requirePlainText(
    actor: Actor,
    record: EvidenceRecord,
    layer: TextLayer,
    held: Held,
    gives: Given,
  ) {
    const layers =
      gives === 'whole' && layer.format === 'binary'
        ? await archiveLayers(await this.objects.get(actor.companyId, record.hash))
        : [layer];
    if (layers.some(layerPrintsCnp)) withhold(held, ['personal']);
    const failures = layers.flatMap(({ failure }) => (failure ? [failure.reason] : []));
    const passing = (reason: string) => reason === 'timeout' || reason === 'failed';
    const unknown =
      (gives === 'whole' && failures.length > 0) || (gives === 'text' && failures.some(passing));
    requireCondition(
      !unknown,
      'EVIDENCE_CLASS',
      failures.every(passing)
        ? 'Textul documentului nu a putut fi citit acum, deci nu se poate ști dacă acesta conține un CNP. Încercați din nou mai târziu; până atunci, îl poate deschide doar cineva cu acces la datele personale.'
        : 'Textul documentului nu a putut fi citit, deci nu se poate ști dacă acesta conține un CNP. Îl poate deschide doar cineva cu acces la datele personale.',
      403,
      { dataClasses: held.classes, missing: ['personal'], reason: held.reason },
    );
  }

  /** The whole file, for people (`evidence.get`, the REST download): agents are refused, as
   * `evidence.get` is no agent operation; they read with `readText`. */
  async read(actor: Actor, id: string) {
    idSchema.parse(id);
    const { result, shown } = await this.open(
      actor,
      'evidence.get',
      [id],
      async (_, [record]) => ({
        record: record!,
        bytes: await this.objects.get(actor.companyId, record!.hash),
      }),
      { gives: 'whole', missing: 'NOT_FOUND' },
    );
    return { ...result, filename: shown(result.record) };
  }

  /** `evidence.read`: what a file is and how to read it, or its lines, page by page. */
  async readText(actor: Actor, input: z.infer<typeof evidenceReadInput>): Promise<EvidenceReading> {
    const {
      result: record,
      shown,
      layer: layerOf,
    } = await this.open(actor, 'evidence.read', [input.id], async (_, [row]) => row!, {
      gives: input.mode === 'text' ? 'text' : 'description',
      missing: 'NOT_FOUND',
    });
    // An image is refused before anything is derived from a file that is none.
    const image = input.mode === 'image' ? await this.image(actor.companyId, record) : undefined;
    // Outside the read transaction: a PDF may take seconds to read.
    const layer = await layerOf(record);
    const base = describeLayer(record, shown(record), layer);
    if (input.page !== undefined)
      requireCondition(
        base.pageCount !== null && input.page <= base.pageCount,
        'EVIDENCE_PAGE',
        'Pagina nu există în document.',
        422,
        { pageCount: base.pageCount },
      );
    if (image) return { ...base, image };
    if (input.mode === 'meta') return base;
    if (base.reading !== 'text') return { ...base, pages: [], next: null };
    return paginate(base, layer.pages, input);
  }

  /**
   * An image for the agent's own vision model: JPEG, PNG, GIF or WebP, at most `imageByteLimit`
   * bytes (5 MiB of base64) and `imagePixelLimit` pixels a side. Refused otherwise, saying what
   * to ask the person for.
   */
  private async image(companyId: string, record: EvidenceRecord) {
    const bytes = await this.objects.get(companyId, record.hash);
    const type = imageType(bytes);
    requireCondition(
      type !== null,
      'EVIDENCE_NOT_IMAGE',
      'Documentul nu este o imagine: citiți-l în modul text.',
      422,
      { format: sniffFormat(bytes, record.mediaType, record.filename) },
    );
    requireCondition(
      (visionImageTypes as readonly string[]).includes(type),
      'EVIDENCE_IMAGE_FORMAT',
      `Imaginile ${type.toUpperCase()} nu sunt citite de modelele de vedere: cereți o copie JPEG sau PNG.`,
      422,
      { format: type, accepted: [...visionImageTypes] },
    );
    const mediaType = type as VisionImageType;
    requireCondition(
      bytes.length <= imageByteLimit,
      'EVIDENCE_IMAGE_SIZE',
      `Imaginea are ${(bytes.length / 1024 / 1024).toFixed(1)} MiB; în base64 depășește 5 MiB, limita pe imagine a modelelor de vedere: cereți o copie mai mică.`,
      422,
      { size: bytes.length, limit: imageByteLimit },
    );
    const size = imageSize(bytes, mediaType);
    requireCondition(
      !size || (size.width <= imagePixelLimit && size.height <= imagePixelLimit),
      'EVIDENCE_IMAGE_DIMENSIONS',
      `Imaginea are ${size?.width} × ${size?.height} pixeli; modelele de vedere primesc cel mult ${imagePixelLimit} pe latură: cereți o copie redimensionată.`,
      422,
      { width: size?.width, height: size?.height, limit: imagePixelLimit },
    );
    return {
      mediaType,
      width: size?.width ?? null,
      height: size?.height ?? null,
      bytes: bytes.length,
      base64: Buffer.from(bytes).toString('base64'),
    };
  }

  /**
   * A file's text layer, derived once per reader version and kept beside the evidence. `record`
   * is the company's evidence row. What a caller asks for is read with the `layer` of `open`,
   * never here again: this is for a file the engine itself keeps and reads.
   */
  async textLayer(companyId: string, record: EvidenceRecord): Promise<TextLayer> {
    // A cache that cannot be read is a miss: the layer is derived again.
    const kept = await this.objects
      .getDerivative(companyId, record.hash, textLayerKind)
      .catch(() => undefined);
    if (kept) {
      try {
        const parsed = textLayer.safeParse(JSON.parse(Buffer.from(kept).toString('utf8')));
        if (parsed.success) return parsed.data;
      } catch {
        // Derive it again below.
      }
    }
    const key = `${companyId}/${record.hash}`;
    let pending = this.deriving.get(key);
    if (!pending) {
      pending = this.derive(companyId, record).finally(() => this.deriving.delete(key));
      this.deriving.set(key, pending);
    }
    return pending;
  }

  private async derive(companyId: string, record: EvidenceRecord): Promise<TextLayer> {
    const bytes = await this.objects.get(companyId, record.hash);
    const format = sniffFormat(bytes, record.mediaType, record.filename);
    const { layer, settled } =
      format === 'pdf' ? pdfLayer(await extractPdfText(bytes)) : fileLayer(bytes, format);
    // Kept only when the same bytes always give it; a cache failure never fails the read.
    if (settled)
      await this.objects
        .putDerivative(companyId, record.hash, textLayerKind, Buffer.from(JSON.stringify(layer)))
        .catch(() => {});
    return layer;
  }
}

const unread = (format: EvidenceFormat, failure: TextLayer['failure'] = null): TextLayer => ({
  format,
  encoding: null,
  extractor: null,
  pageCount: format === 'image' ? 1 : null,
  pages: [],
  failure,
});

function pdfLayer(result: PdfText): { layer: TextLayer; settled: boolean } {
  return {
    settled: pdfTextSettled(result),
    layer: result.ok
      ? {
          format: 'pdf',
          encoding: null,
          extractor: pdfTextExtractor,
          pageCount: result.pages.length,
          pages: result.pages,
          failure: null,
        }
      : {
          ...unread('pdf', { reason: result.reason, limit: result.limit ?? null }),
          pageCount: result.pageCount ?? null,
        },
  };
}

/** A text the engine composes to be checked, no file's own. */
const plainLayer = (lines: string[]): TextLayer => ({ ...unread('text'), pages: [lines] });

/** The text of what an e-Factura message's archive holds: its members' names, their texts and the
 * Ministry's signature, whose binary form is read as the characters it shows; none for any other
 * binary file. */
async function archiveLayers(bytes: Uint8Array): Promise<TextLayer[]> {
  const members = await parseInvoiceArchive(bytes).catch(() => []);
  const texts = await Promise.all(
    members.map(async (member) => {
      if (member.kind === 'attachment') return pdfLayer(await extractPdfText(member.bytes)).layer;
      return member.mediaType === 'application/xml'
        ? fileLayer(member.bytes, 'xml').layer
        : plainLayer([member.bytes.toString('latin1')]);
    }),
  );
  return [plainLayer(members.map((member) => member.path)), ...texts];
}

function fileLayer(
  bytes: Uint8Array,
  format: EvidenceFormat,
): { layer: TextLayer; settled: boolean } {
  if (format === 'image' || format === 'binary') return { layer: unread(format), settled: true };
  if (bytes.length > textFileLimit)
    return { layer: unread(format, { reason: 'too_large', limit: 'input' }), settled: true };
  const decoded = decodeText(bytes);
  if (!decoded) return { layer: unread('binary'), settled: true };
  return {
    settled: true,
    layer: {
      format,
      encoding: decoded.encoding,
      extractor: textFileExtractor,
      pageCount: 1,
      pages: [textFileLines(decoded.text, format)],
      failure: null,
    },
  };
}

const limitNotes: Record<string, string> = {
  input: `it is larger than ${pdfTextLimits.inputBytes / 1024 / 1024} MiB`,
  pages: `it has more than ${pdfTextLimits.pages} pages`,
  text: `it holds more than ${pdfTextLimits.textBytes / 1024 / 1024} MiB of text`,
  memory: 'reading it needs more memory than allowed',
};

/** What a file is and how an agent reads it, without its lines. */
function describeLayer(
  record: EvidenceRecord,
  filename: string,
  layer: TextLayer,
): EvidenceReading {
  const pagesWithoutText =
    layer.format === 'image'
      ? [1]
      : layer.format === 'pdf'
        ? layer.pages.flatMap((lines, index) => (lines.length ? [] : [index + 1]))
        : [];
  const textLayer =
    layer.failure === null &&
    (layer.format === 'pdf'
      ? layer.pages.some((lines) => lines.length > 0)
      : layer.extractor !== null);
  const reading = textLayer
    ? 'text'
    : layer.failure === null && (layer.format === 'pdf' || layer.format === 'image')
      ? 'vision'
      : 'unreadable';
  return {
    id: record.id,
    hash: record.hash,
    filename,
    mediaType: record.mediaType,
    size: record.size,
    format: layer.format,
    encoding: layer.encoding,
    pageCount: layer.pageCount,
    textLayer,
    pagesWithoutText,
    reading,
    failure: layer.failure,
    extractor: textLayer ? layer.extractor : null,
    note: noteOn(layer, reading, pagesWithoutText),
  };
}

function noteOn(layer: TextLayer, reading: string, pagesWithoutText: number[]): string | null {
  const vision = (what: string) =>
    `read ${what} with your own vision model, from a copy the person shares; the engine does no OCR.`;
  if (reading === 'text')
    return pagesWithoutText.length
      ? `Pages ${pagesWithoutText.join(', ')} have no text layer (scanned): ${vision('them')}`
      : null;
  if (reading === 'vision')
    return layer.format === 'image'
      ? `An image has no text layer: read it with mode "image" (JPEG, PNG, GIF or WebP, base64 up to 5 MiB) and your own vision model; the engine does no OCR.`
      : `This PDF has no text layer (a scan): ${vision('its pages')}`;
  switch (layer.failure?.reason) {
    case 'encrypted':
      return 'The PDF is password-protected: ask the person for an unprotected copy.';
    case 'corrupt':
      return 'The PDF cannot be parsed: ask the person for another copy.';
    case 'too_large':
      return `The file cannot be read here, as ${limitNotes[layer.failure.limit ?? 'input']}: ask the person for the pages that matter.`;
    case 'timeout':
      return `Reading the PDF took longer than ${pdfTextLimits.timeoutMs / 1000} s: try again later, or ask the person for a smaller copy.`;
    case 'failed':
      return 'The reader failed: try again later.';
    default:
      return 'The file is neither text, a PDF nor an image: it cannot be read here.';
  }
}

type ReadLine = { line: number; text: string; part?: number; parts?: number };

/** A page's lines as sent: lines longer than `longLine` characters in numbered parts. */
function segmentsOf(lines: string[]): ReadLine[] {
  return lines.flatMap((text, index) => {
    const characters = [...text];
    if (characters.length <= longLine) return [{ line: index + 1, text }];
    const parts = Math.ceil(characters.length / longLine);
    return Array.from({ length: parts }, (_, part) => ({
      line: index + 1,
      text: characters.slice(part * longLine, (part + 1) * longLine).join(''),
      part: part + 1,
      parts,
    }));
  });
}

const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/**
 * The lines from the page or cursor on, as many as fit: the result's JSON never exceeds
 * `maxBytes`. The cursor is `<page>:<part index on that page>`.
 */
function paginate(
  base: EvidenceReading,
  pages: string[][],
  input: z.infer<typeof evidenceReadInput>,
): EvidenceReading {
  const [cursorPage, cursorIndex] = input.cursor?.split(':').map(Number) ?? [];
  const first = input.page ?? cursorPage ?? 1;
  const last = input.page ?? pages.length;
  requireCondition(
    first >= 1 &&
      first <= Math.max(pages.length, 1) &&
      (cursorPage === undefined || cursorPage === first),
    'EVIDENCE_CURSOR',
    'Cursorul nu aparține acestei citiri.',
  );
  // The envelope with the longest cursor, so that the real one always fits.
  let size = bytesOf({ ...base, pages: [], next: '999999:9999999' });
  const read: NonNullable<EvidenceReading['pages']> = [];
  let next: string | null = null;
  pages: for (let page = first; page <= last; page++) {
    const segments = segmentsOf(pages[page - 1] ?? []);
    let index = page === first ? (cursorIndex ?? 0) : 0;
    requireCondition(
      index <= segments.length,
      'EVIDENCE_CURSOR',
      'Cursorul nu aparține acestei citiri.',
    );
    const entry = { page, lineCount: pages[page - 1]?.length ?? 0, lines: [] as ReadLine[] };
    const entrySize = bytesOf(entry) + (read.length ? 1 : 0);
    if (size + entrySize > input.maxBytes) {
      next = `${page}:${index}`;
      break;
    }
    size += entrySize;
    read.push(entry);
    for (; index < segments.length; index++) {
      const lineSize = bytesOf(segments[index]) + (entry.lines.length ? 1 : 0);
      if (size + lineSize > input.maxBytes) {
        next = `${page}:${index}`;
        // A page without a line read waits for the next call.
        if (!entry.lines.length) read.pop();
        break pages;
      }
      size += lineSize;
      entry.lines.push(segments[index]!);
    }
  }
  requireCondition(
    read.length > 0 || next === null,
    'EVIDENCE_READ_LIMIT',
    'Limita de citire este prea mică pentru acest document.',
  );
  return { ...base, pages: read, next };
}
