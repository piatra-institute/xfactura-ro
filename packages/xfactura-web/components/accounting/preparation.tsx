'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ProposalView } from 'xfactura-api/contracts';
import { ApiError } from './api';
import type { EvidenceChoice } from './evidence-field';
import { FindingText } from './finding-text';
import {
  blockingIssues,
  heldProposal,
  isBooked,
  madeNotice,
  refusalQuestions,
  type PreviewRead,
  type Refusal,
} from './posting-model';
import { AskInPlace } from './question-answer';
import { WorkDetails } from './work-details';
import { useWorkspace } from './workspace';

const refusalOf = (reason: unknown): Refusal =>
  reason instanceof ApiError
    ? { code: reason.code, message: reason.message, details: reason.details }
    : { message: reason instanceof Error ? reason.message : 'Propunerea nu a putut fi pregătită.' };

/** The form's own request, as it stands when it is called and only while the form is on screen: an
 * answer kept late sends what is in the fields then, and nothing once the person gave up. */
export function useCurrent(request: () => void) {
  const current = useRef<(() => void) | null>(null);
  useEffect(() => {
    current.current = request;
    return () => {
      current.current = null;
    };
  });
  return () => current.current?.();
}

/** Keeps the focus with the form while a request sent again is awaited: the question just answered
 * leaves the page with it. A person already in one of its fields stays there. */
export function keepFocus(form: HTMLFormElement | null) {
  if (form && !form.contains(document.activeElement)) form.focus();
}

/**
 * Prepares a proposal of a treatment as the engine evaluates it now: one that would be blocked is
 * not proposed, and what stops it is kept in `refusals`.
 */
export function usePreparation(treatment: string) {
  const { invoke, act, refresh } = useWorkspace();
  const [busy, setBusy] = useState(false);
  const [refusals, setRefusals] = useState<Refusal[]>([]);
  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  /** Whether the proposal was made, from the input that cites the document chosen. A file is kept
   * first, once, and then stands among the documents. */
  const prepare = async (
    document: EvidenceChoice,
    input: (evidenceId: string | null) => Record<string, unknown>,
    /** Receives the proposal made, or the one that already holds what was asked, before the
     * screens are read again. */
    onMade?: (proposalId: string) => void,
  ) => {
    const refused = (reason: unknown) => {
      const refusal = refusalOf(reason);
      setRefusals([refusal]);
      const held = heldProposal(refusal);
      if (held) onMade?.(held);
      // Someone else proposed it meanwhile: their proposal is read and shown.
      if (reason instanceof ApiError && reason.code === 'SUBJECT_EXISTS') refresh();
    };
    setBusy(true);
    setRefusals([]);
    try {
      const sent = !!document.file;
      const given = input(await document.resolve());
      if (sent) refresh();
      const preview = await invoke<PreviewRead>('proposals.preview', { treatment, input: given });
      // „Renunță” while the engine evaluated it: nothing is proposed.
      if (!shown.current) return false;
      if (preview.blocking) {
        setRefusals(blockingIssues(preview));
        return false;
      }
      // The same request again would return the proposal it made, booked since: nothing is prepared.
      if (isBooked(preview)) {
        setRefusals([{ message: 'Înregistrarea este deja în registre, cu aceleași date.' }]);
        return false;
      }
      return await act(
        async () => {
          const made = await invoke<ProposalView>(`${treatment}.propose`, given);
          onMade?.(made.id);
          return made;
        },
        (made) => madeNotice((made as ProposalView).status),
        refused,
      );
    } catch (reason) {
      refused(reason);
      return false;
    } finally {
      setBusy(false);
    }
  };
  return {
    busy,
    refusals,
    clear: () => setRefusals([]),
    /** The person changed an input: what the engine said about it no longer holds. */
    changed: (path: string) => setRefusals((said) => said.filter((one) => one.path !== path)),
    prepare,
  };
}

/** The problems of a form's own fields, each shown beside its field until the field is changed. */
export function useFieldProblems<Field extends string>() {
  const [problems, setProblems] = useState<Partial<Record<Field, string>>>({});
  const [refused, setRefused] = useState(0);
  const form = useRef<HTMLFormElement>(null);
  // A form not sent takes the person to its first field with a problem, which is then read out.
  useLayoutEffect(() => {
    if (refused)
      form.current
        ?.querySelector<HTMLElement>('.acc-field[data-invalid] :is(input, button)')
        ?.focus();
  }, [refused]);
  return {
    form,
    /** What a field shows; `aria`: the browser does not hold the form back for it. */
    of: (field: Field) => ({
      isInvalid: !!problems[field],
      errorMessage: problems[field],
      validationBehavior: 'aria' as const,
    }),
    /** Keeps the problems found; whether there are none. */
    check: (found: Partial<Record<Field, string | false>>) => {
      const kept = Object.fromEntries(Object.entries(found).filter(([, problem]) => problem));
      setProblems(kept as Partial<Record<Field, string>>);
      const none = !Object.keys(kept).length;
      if (!none) setRefused((count) => count + 1);
      return none;
    },
    changed: (field: Field) => setProblems((shown) => ({ ...shown, [field]: undefined })),
  };
}

/** What stops a proposal, in the engine's words, with its questions answered here. */
export function Refusals({
  refusals,
  onAnswered,
}: {
  refusals: readonly Refusal[];
  onAnswered: () => void;
}) {
  if (!refusals.length) return null;
  const codes = refusals.flatMap(({ code }) => code ?? []);
  return (
    <div className="acc-filing-note">
      <div role="alert">
        {refusals.map(({ message }) => (
          <FindingText key={message} message={message} blocks />
        ))}
      </div>
      {refusalQuestions(refusals).map((question) => (
        <AskInPlace
          key={`${question.kind}|${question.subject.id}`}
          question={question}
          onAnswered={onAnswered}
        />
      ))}
      {codes.length ? <WorkDetails value={{}} technical={{ code: codes.join(', ') }} /> : null}
    </div>
  );
}
