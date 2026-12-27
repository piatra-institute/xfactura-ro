'use client';

import { useState } from 'react';
import { followLink, useAccountingNavigation, useStillShown } from './navigation';
import {
  activityLabel,
  issuesByWeight,
  issueStep,
  itemKindLabels,
  type AskInput,
  type RegisterIssue,
  type RegisterItemKind,
} from './pfa-model';
import { failure } from './register-common';
import { Button, Chip, LinkButton } from './ui';
import { useWorkspace } from './workspace';

/**
 * Asks a question the engine named and opens it to be answered. The engine gives back the one
 * already open on the same subject, so pressing twice asks once.
 */
export function AskButton({
  question,
  label = 'Răspunde',
  variant = 'secondary',
}: {
  question: AskInput;
  label?: string;
  variant?: 'primary' | 'secondary';
}) {
  const { can, invoke, act } = useWorkspace();
  const { href } = useAccountingNavigation();
  const stillShown = useStillShown({ year: true });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  if (!can('questions.ask')) return null;
  const ask = async () => {
    setBusy(true);
    setProblem('');
    const here = stillShown();
    const asked: { id?: string } = {};
    await act(
      async () => {
        asked.id = (await invoke<{ id: string }>('questions.ask', question)).id;
      },
      '',
      (reason) => {
        const held = (reason as { details?: { questionId?: unknown } }).details?.questionId;
        if (typeof held === 'string') asked.id = held;
        else setProblem(failure(reason, 'Întrebarea nu a putut fi deschisă.'));
      },
    );
    setBusy(false);
    // Asked, then left: the question stays open, and the person where they went.
    if (asked.id && here())
      window.history.pushState(
        null,
        '',
        href('questions', { question: asked.id, questionStatus: null, questionKind: null }),
      );
  };
  return (
    <>
      <Button size="small" variant={variant} isDisabled={busy} onPress={ask}>
        {label}
      </Button>
      {problem ? (
        <p role="alert" className="acc-error">
          {problem}
        </p>
      ) : null}
    </>
  );
}

/** What keeps a year open first, then what the engine only says, each with the step that ends it. */
export function RegisterIssues({
  issues,
  onItem,
}: {
  issues: readonly RegisterIssue[];
  /** Opens the form of a fact typed for the register; without it such a step is a link there. */
  onItem?: (kind: RegisterItemKind) => void;
}) {
  if (!issues.length) return null;
  return (
    <ul className="acc-register-issues" aria-label="De rezolvat">
      {issuesByWeight(issues).map((issue, index) => (
        <li key={`${issue.code}:${index}`} data-issue={issue.code}>
          {issue.severity === 'block' ? <Chip tone="danger">Blocant</Chip> : <Chip>Informare</Chip>}
          <p>{issue.message}</p>
          <IssueAction issue={issue} onItem={onItem} />
        </li>
      ))}
    </ul>
  );
}

function IssueAction({
  issue,
  onItem,
}: {
  issue: RegisterIssue;
  onItem?: (kind: RegisterItemKind) => void;
}) {
  const { form } = useWorkspace();
  const { href } = useAccountingNavigation();
  const step = issueStep(issue);
  if (!step) return null;
  if (step.kind === 'ask') return <AskButton question={step.question} />;
  if (step.kind === 'item')
    return onItem ? (
      <Button size="small" onPress={() => onItem(step.item)}>
        {itemKindLabels[step.item]}
      </Button>
    ) : (
      <LinkButton size="small" href={href('registers', { register: 'fiscal' })}>
        {itemKindLabels[step.item]}
      </LinkButton>
    );
  if (step.kind === 'entry')
    return (
      <a
        href={href('registers', { registerEntry: step.entryId, registerEntryDate: null })}
        onClick={followLink}
      >
        Nota contabilă
      </a>
    );
  if (step.kind === 'asset')
    return (
      <LinkButton
        size="small"
        href={href('registers', { register: 'mijloace', registerAsset: step.assetId || null })}
      >
        Mijloace fixe
      </LinkButton>
    );
  return (
    <LinkButton size="small" href={href(step.section)}>
      {step.section === 'activity' ? activityLabel(form) : 'Datele companiei'}
    </LinkButton>
  );
}
