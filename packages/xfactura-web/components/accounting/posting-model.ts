/*
 * What the two steps a person starts from a screen, „Regularizare TVA” and „Stornare”, know without
 * a screen: where a VAT period stands from its settlements, and what a refused request says. Every
 * amount is the engine's.
 */

import type { ProposalRead } from './effect-view';
import { questionInPlace, type AskInput } from './pfa-model';

/** An issue of a treatment's evaluation, or a refusal of the request, which has no severity;
 * `path` names the input it is about. */
export type Refusal = { code?: string; message: string; path?: string; details?: unknown };

/** The result of `proposals.preview` as these screens read it. */
export type PreviewRead = {
  /** The proposal that already holds this input, which proposing it again returns. */
  held?: { id: string; status: string } | null;
  issues: (Refusal & { severity: 'block' | 'ack' | 'info' })[];
  blocking: boolean;
};

/** Whether what is asked was already booked: proposing it again would only return that entry. */
export const isBooked = (preview: PreviewRead) => preview.held?.status === 'posted';
/** What is said of the proposal just made: a posting policy of the company may book it at once. */
export const madeNotice = (status: string) =>
  status === 'posted'
    ? 'Înregistrarea a fost contabilizată automat, conform politicii aprobate.'
    : 'Propunerea a fost pregătită pentru verificare.';

/** What stops a proposal: its blocking issues, each message once. */
export function blockingIssues(preview: PreviewRead): Refusal[] {
  const found = new Map<string, Refusal>();
  if (preview.blocking)
    for (const issue of preview.issues)
      if (issue.severity === 'block' && !found.has(issue.message)) found.set(issue.message, issue);
  return [...found.values()];
}

/** The questions refusals name that are answered beside them, each once. */
export function refusalQuestions(refusals: readonly Refusal[]): AskInput[] {
  const found = new Map<string, AskInput>();
  for (const { details } of refusals) {
    const question = questionInPlace(details);
    if (question)
      found.set(
        `${question.kind}|${question.subject.id}|${String(question.params.period ?? '')}`,
        question,
      );
  }
  return [...found.values()];
}

/** The proposal that already holds what was asked, when a refusal names it. */
export function heldProposal(refusal: Refusal): string | null {
  if (refusal.code !== 'SUBJECT_EXISTS') return null;
  const { proposalId } = (refusal.details ?? {}) as { proposalId?: unknown };
  return typeof proposalId === 'string' ? proposalId : null;
}

/** Whether a proposal still waits for a decision or for its posting. */
export const isOpen = ({ status }: Pick<ProposalRead, 'status'>) =>
  status !== 'posted' && status !== 'withdrawn';

/** The start of the subjects of a VAT period's settlements: `vat.settle:<period>:<round>`. */
export const settlementSubject = (period: string) => `vat.settle:${period}:`;
/** The subject of an entry's reversal. */
export const reversalSubject = (entryId: string) => `reverse:${entryId}`;
const roundOf = (subject: string) => Number(subject.split(':')[2]) || 1;

/** An entry another entry is linked to by a reversal, as `ledger.entry` names it. */
export type LinkedEntry = { entryId: string; number: number; date: string };
/** A posted entry as `ledger.entry` reads it, by what these screens need. */
export type BookedEntry = {
  id: string;
  number: number;
  date: string;
  reverses: LinkedEntry | null;
  reversedBy: LinkedEntry[];
};

export type Settlement = { proposal: ProposalRead; entry: BookedEntry };
export type SettlementState = {
  /** The proposals that wait for a person. */
  open: ProposalRead[];
  /** The posted settlements no reversal took back, by their round. */
  standing: Settlement[];
  /** The round a new settlement takes: the one after the last that stands. */
  round: number;
};

/** Where a VAT period stands, from its settlements and the entries of those posted. */
export function settlementState(
  proposals: readonly ProposalRead[],
  entries: readonly BookedEntry[],
): SettlementState {
  const booked = new Map(entries.map((entry) => [entry.id, entry]));
  const standing = proposals
    .flatMap((proposal): Settlement[] => {
      const entry = proposal.entry ? booked.get(proposal.entry.id) : undefined;
      return entry && !entry.reversedBy.length ? [{ proposal, entry }] : [];
    })
    .toSorted((a, b) => roundOf(a.proposal.subject) - roundOf(b.proposal.subject));
  return {
    open: proposals.filter(isOpen),
    standing,
    round: 1 + (standing.length ? roundOf(standing.at(-1)!.proposal.subject) : 0),
  };
}

/** The input that asks whether the period holds VAT booked after its last settlement: the same
 * settlement, one round later. Null when this person is not given the settlement's input. */
export function laterRound(state: SettlementState): Record<string, unknown> | null {
  const last = state.standing.at(-1)?.proposal;
  return last?.input && !last.redacted
    ? { ...last.input, round: state.round, offsetCarried: false }
    : null;
}

/** Whether the engine finds VAT left to settle in the period. */
export const hasVatLeft = (preview: PreviewRead) =>
  !preview.issues.some(({ code }) => code === 'NOTHING_TO_SETTLE');

/** The day offered for a settlement: the period's last one, or today while it still runs, which
 * the engine refuses with its reason. */
export const settlementDay = (end: string, today: string) => (today < end ? today : end);

/** The one partner that is ANAF by its name; null when none or several are, for a person to
 * choose: another public institution may be a client. */
export function taxAuthorityOf(institutions: readonly { id: string; name: string }[]) {
  const found = institutions.filter(({ name }) =>
    /\banaf\b|administr\S* fiscal/.test(
      name.normalize('NFD').replace(/\p{M}/gu, '').replaceAll('.', '').toLowerCase(),
    ),
  );
  return found.length === 1 ? found[0]!.id : null;
}
