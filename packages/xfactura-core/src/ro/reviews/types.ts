import { z } from 'zod';
import type { ParameterRegister, ReviewStatus } from '../../rules';
import { isLocalDate } from '../../time';

export const PACKET_FORMAT = 'xfactura.review-packet@1';
export const RECORD_FORMAT = 'xfactura.review-record@1';
export const RENEWAL_FORMAT = 'xfactura.review-renewal@1';
export const RENEWAL_BODY_FORMAT = 'xfactura.review-renewal-body@1';

/**
 * Who reviewed: a partner accountant marks a reading `interpreted` (it unlocks shadow use); the
 * expert contabil signs it (it unlocks posting and filing).
 */
export type ReviewTier = 'interpreted' | 'signed';
export const tierRank: Record<ReviewTier, number> = { interpreted: 1, signed: 2 };

/** The tier of record a version's status needs; null for `extracted`, which needs none. */
export function tierFor(status: ReviewStatus): ReviewTier | null {
  return status === 'extracted' ? null : status === 'signed' ? 'signed' : 'interpreted';
}

/** A worked case's result under one reading, as the engine's code computed it. */
export interface CaseOutcome {
  summary: string;
  lines: string[];
}

export interface ReviewCase {
  title: string;
  /** The facts of the case, in Romanian. */
  facts: string;
  /** Runs the engine's code on the case under both readings. It may only use `register`, so a
   * changed value changes the outcomes and voids the reviews of them. */
  run(register: ParameterRegister): { engine: CaseOutcome; alternative: CaseOutcome };
}

/**
 * What a reviewer is asked about one parameter, written by a person from the cited clauses. The
 * packet generator never invents any of it.
 */
export interface ReviewSpec {
  key: string;
  /** `mechanical`: the value is read straight from a clause, and is batched with the act's other
   * rows; `interpretation`: the clause admits more than one reading, and gets its own packet. */
  kind: 'mechanical' | 'interpretation';
  /** The source whose packet batches a mechanical row. */
  act: string;
  /** Estimated minutes of the expert's time; the queue divides by it. */
  minutes: number;
  /** One sentence each, in Romanian. */
  readings: { engine: string; alternative: string };
  question: string;
  /** Registered clauses the readings rely on beyond those the versions cite. */
  context: readonly string[];
  /** Three to five. */
  cases: readonly ReviewCase[];
  /** What the readings could not source, said plainly. */
  gaps: readonly string[];
}

/** Where an excerpt of a clause starts and ends in its snapshot's text (whitespace collapsed). */
export interface Anchor {
  from: string;
  to: string;
}

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const localDate = z.string().refine((value) => isLocalDate(value), 'not a date');
const outcomeSchema = z.object({ summary: z.string(), lines: z.array(z.string()) }).strict();

export const packetItemSchema = z
  .object({
    key: z.string().min(1),
    description: z.string(),
    axis: z.string(),
    /** Everything about a version but its status: raising the status must not change it. */
    versions: z
      .array(
        z
          .object({
            id: z.string().min(1),
            scope: z.record(z.string(), z.string()),
            value: z.json(),
            from: localDate,
            to: localDate.nullable(),
            reviewedThrough: localDate.nullable(),
            knowledgeDate: localDate.nullable(),
            clauses: z.array(z.string()),
          })
          .strict(),
      )
      .min(1),
    sources: z.array(
      z
        .object({
          clause: z.string(),
          role: z.enum(['cited', 'context']),
          source: z.string(),
          title: z.string(),
          locator: z.string(),
          status: z.enum(['located', 'pending']),
          summary: z.string(),
          snapshots: z.array(z.object({ url: z.string(), sha256 }).strict()),
          /** Pin the excerpt together with the snapshot hash; null when none is recorded. */
          anchors: z.array(z.object({ from: z.string(), to: z.string() }).strict()).nullable(),
        })
        .strict(),
    ),
    readings: z.object({ engine: z.string(), alternative: z.string() }).strict(),
    cases: z
      .array(
        z
          .object({
            title: z.string(),
            facts: z.string(),
            engine: outcomeSchema,
            alternative: outcomeSchema,
          })
          .strict(),
      )
      .min(3)
      .max(5),
    question: z
      .object({
        text: z.string(),
        options: z.object({ A: z.string(), B: z.string(), C: z.string() }).strict(),
      })
      .strict(),
    scope: z
      .object({
        profiles: z.array(z.object({ id: z.string(), title: z.string() }).strict()),
        obligations: z.array(z.string()),
      })
      .strict(),
    gaps: z.array(z.string()),
  })
  .strict();
export type PacketItem = z.infer<typeof packetItemSchema>;

/** The canonical JSON whose SHA-256 is the packet hash. Nothing time- or file-dependent. */
export const reviewPacketSchema = z
  .object({
    format: z.literal(PACKET_FORMAT),
    id: z.string().regex(/^RP-[a-f0-9]{12}$/),
    items: z.array(packetItemSchema).min(1),
  })
  .strict();
export type ReviewPacket = z.infer<typeof reviewPacketSchema>;

const reviewerSchema = z
  .object({
    /** e.g. `expert contabil`, `contabil autorizat`. */
    role: z.string().min(1),
    /** Null when the reviewer did not agree to publish their identity in the repository; the
     * signed file, kept by the owner, still names them. */
    name: z.string().min(1).nullable(),
    ceccar: z.string().min(1).max(40).nullable(),
    identityPublished: z.boolean(),
  })
  .strict();

const fileSchema = z
  .object({
    sha256,
    /** Presence only: the qualified certificate is not verified by this tooling. */
    signature: z.enum(['present_not_verified', 'absent']),
    /** Whether the last signature's byte range ends at the end of the file (nothing was
     * appended after signing). Null without a signature. */
    coversWholeFile: z.boolean().nullable(),
  })
  .strict();

/** What the expert's tier and a reviewer's identity need, for a review and a renewal alike. */
function evidenceProblems(evidence: {
  tier: ReviewTier;
  reviewer: z.infer<typeof reviewerSchema>;
  file: z.infer<typeof fileSchema>;
}): string[] {
  const problems: string[] = [];
  if (evidence.tier === 'signed') {
    if (
      evidence.file.signature !== 'present_not_verified' ||
      evidence.file.coversWholeFile !== true
    )
      problems.push('a signed review needs a signature that covers the whole file');
    if (evidence.reviewer.identityPublished && !evidence.reviewer.ceccar)
      problems.push('the expert contabil is identified by a CECCAR membership number');
  }
  if (evidence.reviewer.identityPublished !== (evidence.reviewer.name !== null))
    problems.push('a published identity has a name; a withheld one has none');
  return problems;
}

export const reviewRecordSchema = z
  .object({
    format: z.literal(RECORD_FORMAT),
    packetId: z.string(),
    packetSha256: sha256,
    tier: z.enum(['interpreted', 'signed']),
    reviewer: reviewerSchema,
    /** The day of the signature, or of the review when the file is not signed. */
    date: localDate,
    decisions: z
      .array(
        z
          .object({
            key: z.string(),
            /** The form field the answer was read from. */
            field: z.string(),
            /** A: the engine's reading; B: the alternative; C: the reviewer's own (`text`). */
            choice: z.enum(['A', 'B', 'C']),
            text: z.string().optional(),
          })
          .strict(),
      )
      .min(1),
    file: fileSchema,
    /** The clause excerpts the reviewed file showed (they are outside the packet hash), one per
     * clause; `snapshotSha256` names the copy each was cut from (absent in records imported before
     * it was kept). A renewal keeps the review only where it finds the same excerpt hash, and
     * `scripts/rules/renewal.ts --check` cuts each shown excerpt again from the packet's copies. */
    excerpts: z.array(
      z
        .object({
          clause: z.string(),
          shown: z.boolean(),
          sha256: sha256.nullable(),
          snapshotSha256: sha256.nullable().optional(),
        })
        .strict(),
    ),
    packet: reviewPacketSchema,
  })
  .strict()
  .superRefine((record, context) => {
    const fail = (message: string) => context.addIssue({ code: 'custom', message });
    if (record.packet.id !== record.packetId) fail('packetId differs from the packet it holds');
    evidenceProblems(record).forEach(fail);
    if (new Set(record.excerpts.map((item) => item.clause)).size !== record.excerpts.length)
      fail('a clause appears twice in the excerpts');
    for (const decision of record.decisions)
      if ((decision.choice === 'C') !== (decision.text !== undefined && decision.text.length > 0))
        fail(`${decision.key}: free text goes with answer C, and only with it`);
  });
export type ReviewRecord = z.infer<typeof reviewRecordSchema>;

/** The last day a renewal made on `date` may extend a horizon to: 31 December of the next year. */
export const renewalCap = (date: string) => `${Number(date.slice(0, 4)) + 1}-12-31`;

/**
 * What a renewal attests, prepared by `scripts/rules/renewal.ts` and attached to the file the
 * reviewer signs as `renewal.json` (its canonical JSON), as a packet is: the clause excerpts read
 * again, each cut from a copy by today's anchors, and the review horizons extended.
 */
export const renewalBodySchema = z
  .object({
    format: z.literal(RENEWAL_BODY_FORMAT),
    /** Each version's review horizon (`reviewedThrough`) as the reviewer found it and as they
     * extended it. Empty when the renewal only reads excerpts again after a copy was added. */
    horizons: z.array(
      z.object({ version: z.string().min(1), from: localDate, to: localDate }).strict(),
    ),
    /** The excerpt hash rechecked: SHA-256 of the clause's excerpt, cut from the copy whose
     * SHA-256 is `snapshot`. */
    excerpts: z
      .array(z.object({ clause: z.string().min(1), snapshot: sha256, sha256 }).strict())
      .min(1),
  })
  .strict()
  .superRefine((body, context) => {
    const fail = (message: string) => context.addIssue({ code: 'custom', message });
    for (const horizon of body.horizons)
      if (horizon.to <= horizon.from)
        fail(
          `${horizon.version}: a renewal extends a horizon, from ${horizon.from} to a later day`,
        );
    if (new Set(body.horizons.map((item) => item.version)).size !== body.horizons.length)
      fail('a version appears twice in the horizons');
    if (new Set(body.excerpts.map((item) => item.clause)).size !== body.excerpts.length)
      fail('a clause appears twice in the excerpts');
  });
export type RenewalBody = z.infer<typeof renewalBodySchema>;

/**
 * A reviewer's renewal, one per rollover pass: the body they signed, bound by its hash
 * (`bodySha256`, the SHA-256 of `renewal.json`, checked by `reviewProblems`), with the evidence
 * the importer reads from the signed file. It keeps a review whose excerpt hashes it finds
 * unchanged; it never raises a status, and it changes nothing else a review judged.
 */
export const renewalRecordSchema = z
  .object({
    format: z.literal(RENEWAL_FORMAT),
    bodySha256: sha256,
    tier: z.enum(['interpreted', 'signed']),
    reviewer: reviewerSchema,
    /** The day of the signature, or of the renewal when the file is not signed. */
    date: localDate,
    /** The file the reviewer signed, carrying the body as `renewal.json`. */
    file: fileSchema,
    body: renewalBodySchema,
  })
  .strict()
  .superRefine((renewal, context) => {
    const fail = (message: string) => context.addIssue({ code: 'custom', message });
    evidenceProblems(renewal).forEach(fail);
    const cap = renewalCap(renewal.date);
    for (const horizon of renewal.body.horizons)
      if (horizon.to > cap)
        fail(`${horizon.version}: a renewal of ${renewal.date} extends no further than ${cap}`);
  });
export type RenewalRecord = z.infer<typeof renewalRecordSchema>;
