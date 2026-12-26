import { and, desc, eq, sql } from 'drizzle-orm';
import type { AnswerRecord, Issue } from 'xfactura-core/kernel';
import { questionIssue } from 'xfactura-core/questions/kinds';
import type { CreditInput } from 'xfactura-core/ro/treatments/invoices';
import { dayName } from 'xfactura-core/time';
import { invoiceDocumentSchema, referencedInvoices } from 'xfactura-core/ubl/invoice-document';
import type { Transaction } from '../db/database';
import { documents, openItems } from '../db/schema';
import { entryStands } from './ledger';

/*
 * The invoice a credit note corrects, when who proposes it does not say: the partner's booked
 * invoice whose number (and date, when stated) the note's own reference names, when exactly one
 * does. Otherwise nobody guesses: the proposal is blocked by a question a person answers, which
 * offers the partner's booked invoices.
 */

type Credit = Pick<CreditInput, 'documentId' | 'originalDocumentId' | 'otherOriginalDocumentIds'>;
interface Booked {
  id: string;
  number: string | null;
  date: string;
}
/** The most invoices a question offers, beside «none of them». */
const offered = 19;

/** What a credit note references, and the partner's booked invoices it may correct, latest first:
 * those the books hold as a receivable or payable by an entry that stands. */
async function read(tx: Transaction, companyId: string, documentId: string) {
  const [note] = await tx
    .select()
    .from(documents)
    .where(and(eq(documents.companyId, companyId), eq(documents.id, documentId)));
  const kind = { 'creditNote.issued': 'invoice.issued', 'creditNote.received': 'invoice.received' }[
    note?.kind ?? ''
  ];
  const parsed = note && kind ? invoiceDocumentSchema.safeParse(JSON.parse(note.body)) : null;
  if (!note?.partyId || !kind || !parsed?.success) return null;
  const invoices: Booked[] = await tx
    .selectDistinct({ id: documents.id, number: documents.number, date: documents.docDate })
    .from(documents)
    .innerJoin(
      openItems,
      and(eq(openItems.companyId, documents.companyId), eq(openItems.documentId, documents.id)),
    )
    .where(
      and(
        eq(documents.companyId, companyId),
        eq(documents.partyId, note.partyId),
        eq(documents.kind, kind),
        sql`exists (select 1 from acc_entries origin where origin.company_id = ${openItems.companyId}
          and origin.id = ${openItems.originEntryId} and ${entryStands('origin')})`,
      ),
    )
    .orderBy(desc(documents.docDate), documents.id);
  return { note, kind, body: parsed.data, invoices };
}
type Read = NonNullable<Awaited<ReturnType<typeof read>>>;

/** The booked invoices of this number, and of the date the note states for it, if it states one. */
function named({ body, invoices }: Read, number: string) {
  const date =
    number === body.originalInvoiceNumber
      ? body.originalInvoiceDate
      : body.invoiceReferences?.find((item) => item.number === number)?.issueDate;
  return invoices.filter((item) => item.number === number && (!date || item.date === date));
}

/**
 * The input with the invoices the note corrects: as given; else each one its references name,
 * when every reference names exactly one; else the one a person chose in an answer the proposal
 * cites. Unchanged when none of these says it.
 */
export async function withOriginal<T extends Credit>(
  tx: Transaction,
  companyId: string,
  input: T,
  answers: Iterable<AnswerRecord>,
): Promise<T> {
  if (input.originalDocumentId || input.otherOriginalDocumentIds) return input;
  const credit = await read(tx, companyId, input.documentId);
  if (!credit) return input;
  const found = referencedInvoices(credit.body).map((number) => named(credit, number));
  if (found.length && found.every((matches) => matches.length === 1)) {
    const [first, ...others] = found.map(([match]) => match!.id);
    return {
      ...input,
      originalDocumentId: first,
      ...(others.length ? { otherOriginalDocumentIds: others } : {}),
    };
  }
  for (const answer of answers) {
    const chosen = (answer.value as { value?: unknown } | null)?.value;
    if (
      answer.kind === 'choice' &&
      answer.subject.kind === 'document' &&
      answer.subject.id === input.documentId &&
      credit.invoices.some((item) => item.id === chosen)
    )
      return { ...input, originalDocumentId: chosen as string };
  }
  return input;
}

/** Why the original is not known: what to book first, or the question that finds it. */
export async function originalIssue(
  tx: Transaction,
  companyId: string,
  documentId: string,
): Promise<Issue | null> {
  const credit = await read(tx, companyId, documentId);
  if (!credit) return null;
  const { note, kind, body, invoices } = credit;
  const references = referencedInvoices(body);
  const refused = (message: string): Issue => ({
    code: 'CREDIT_ORIGINAL',
    severity: 'block',
    message,
    path: 'originalDocumentId',
  });
  if (references.length > 1)
    return refused(
      `Nota de credit ${note.number} corectează facturile ${references.join(', ')}, care nu se regăsesc fiecare, o singură dată, printre facturile contabilizate ale partenerului: indicați-le (originalDocumentId și otherOriginalDocumentIds).`,
    );
  const [number] = references;
  const matches = number === undefined ? [] : named(credit, number);
  if (number !== undefined && !matches.length) {
    const [waiting] = await tx
      .select({ id: documents.id })
      .from(documents)
      .where(
        and(
          eq(documents.companyId, companyId),
          eq(documents.partyId, note.partyId!),
          eq(documents.kind, kind),
          eq(documents.number, number),
        ),
      )
      .limit(1);
    if (waiting && !invoices.some((item) => item.number === number))
      return refused(
        `Nota de credit ${note.number} corectează factura ${number}, care nu este contabilizată: înregistrați întâi factura.`,
      );
  }
  // The invoices of the number first, whatever date they have.
  const alike = invoices.filter((item) => item.number === number);
  const options = (
    matches.length ? matches : [...alike, ...invoices.filter((item) => !alike.includes(item))]
  ).slice(0, offered);
  if (!options.length)
    return refused(
      `Partenerul notei de credit ${note.number} nu are nicio factură contabilizată pe care nota să o corecteze: înregistrați întâi factura inițială.`,
    );
  const why =
    number === undefined
      ? 'nu menționează factura pe care o corectează'
      : matches.length
        ? `menționează factura ${number}, iar partenerul are mai multe facturi contabilizate cu acest număr`
        : alike.length
          ? `menționează factura ${number} din ${dayName(body.originalInvoiceDate!)}, iar în contabilitate ${alike.length > 1 ? 'facturile cu acest număr au altă dată' : 'factura cu acest număr are altă dată'}`
          : `menționează factura ${number}, care nu se regăsește printre facturile contabilizate ale partenerului`;
  const question = `Nota de credit ${note.number} din ${dayName(note.docDate)} ${why}. Ce factură corectează?`;
  return questionIssue('CREDIT_ORIGINAL', question, {
    kind: 'choice',
    subject: { kind: 'document', id: note.id },
    params: {
      question,
      options: [
        ...options.map((item) => ({
          value: item.id,
          label: `Factura ${item.number} din ${dayName(item.date)}`,
        })),
        { value: 'none', label: 'Niciuna dintre acestea' },
      ],
    },
  });
}
