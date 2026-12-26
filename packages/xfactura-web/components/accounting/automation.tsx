'use client';

import { useState } from 'react';
import { reasonProblem } from './agent-model';
import { formatDateTime } from './format';
import { ActorName, RecordNames } from './record-names';
import { useAccountingData } from './use-data';
import { Button, Chip, Dialog, TextField } from './ui';
import { useWorkspace } from './workspace';

type Status = {
  company: { paused: boolean; event: { by: string; agentId: string | null; at: string } | null };
};
type Switch = 'pause' | 'resume';
const switches = {
  pause: {
    operation: 'automation.pause',
    title: 'Oprește contabilizarea automată',
    action: 'Oprește',
    done: 'Contabilizarea automată a fost oprită.',
    effect:
      'Nicio politică nu mai contabilizează până la reluare. Agenții își păstrează accesul: îl revoci din Setări, Agenți.',
  },
  resume: {
    operation: 'automation.resume',
    title: 'Reia contabilizarea automată',
    action: 'Reia',
    done: 'Contabilizarea automată a fost reluată.',
    effect: 'Politicile active contabilizează și propunerile în așteptare pe care le acoperă.',
  },
} as const;

/**
 * The company's automatic posting, above the work it leaves to people: whether it runs, and the
 * control the engine allows this person (anyone in the company stops it, a reviewer resumes it).
 * The reason of a pause is on its own item of the worklist.
 */
export function AutomationSwitch() {
  const { can } = useWorkspace();
  const readable = can('automation.status');
  const { data, error, unavailable } = useAccountingData<Status>('automation.status', {}, readable);
  const [asked, setAsked] = useState<Switch | null>(null);
  if (!readable) return null;
  if (!data)
    return error ? (
      <p role="alert" className="acc-error">
        {error}
      </p>
    ) : null;
  const { paused, event } = data.company;
  const next: Switch = paused ? 'resume' : 'pause';
  return (
    <section className="acc-automation" aria-label="Contabilizare automată">
      <span className="acc-automation-name">Contabilizare automată</span>
      <Chip tone={paused ? 'warning' : 'neutral'}>{paused ? 'Oprită' : 'Pornită'}</Chip>
      {paused && event ? (
        <span className="acc-automation-by">
          <RecordNames>
            <ActorName person={event.by} agent={event.agentId} />
          </RecordNames>
          , {formatDateTime(event.at)}
        </span>
      ) : null}
      {can(switches[next].operation) ? (
        <Button size="small" isDisabled={unavailable} onPress={() => setAsked(next)}>
          {switches[next].action}
        </Button>
      ) : null}
      {error ? (
        <p role="alert" className="acc-error">
          Starea nu a putut fi recitită. {error}
        </p>
      ) : null}
      {asked ? <SwitchDialog change={asked} onClose={() => setAsked(null)} /> : null}
    </section>
  );
}

function SwitchDialog({ change, onClose }: { change: Switch; onClose: () => void }) {
  const { invoke } = useWorkspace();
  const { operation, title, action, done, effect } = switches[change];
  const form = useReason(
    (reason) => invoke(operation, { scope: 'company', reason }),
    done,
    'Schimbarea nu a putut fi făcută.',
  );
  const submit = async () => {
    if (await form.submit()) onClose();
  };
  return (
    <Dialog
      title={title}
      isOpen
      onOpenChange={(open) => !open && onClose()}
      footer={
        <>
          <Button variant="quiet" onPress={onClose}>
            Renunță
          </Button>
          <Button
            variant={change === 'pause' ? 'danger' : 'primary'}
            isDisabled={form.busy}
            onPress={submit}
          >
            {action}
          </Button>
        </>
      }
    >
      <form
        className="acc-stack"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <p>{effect}</p>
        <TextField label="Motiv" autoFocus {...form.field} />
      </form>
    </Dialog>
  );
}

/** The reason the engine keeps with a pause or a resume, and the command it goes with. */
function useReason(run: (reason: string) => Promise<unknown>, done: string, failed: string) {
  const { act } = useWorkspace();
  const [reason, setReason] = useState('');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  return {
    busy,
    field: {
      value: reason,
      onChange: (value: string) => {
        setReason(value);
        setProblem('');
      },
      isRequired: true,
      maxLength: 1000,
      validationBehavior: 'aria' as const,
      isInvalid: !!problem,
      errorMessage: problem,
    },
    submit: async () => {
      if (busy) return false;
      const missing = reasonProblem(reason);
      setProblem(missing);
      if (missing) return false;
      setBusy(true);
      const changed = await act(
        () => run(reason.trim()),
        done,
        (refused) => setProblem(refused instanceof Error ? refused.message : failed),
      );
      setBusy(false);
      return changed;
    },
  };
}

/** What a resume names and announces: the scope it is for, never more. */
const resumed: Record<string, { action: string; done: string }> = {
  company: { action: 'Reia automatizarea', done: switches.resume.done },
  policy: { action: 'Reia politica', done: 'Politica a fost reluată.' },
  template: { action: 'Reia șablonul', done: 'Șablonul a fost reluat.' },
};

/** The worklist's step that lets a paused scope (the company, a policy or a template) post again. */
export function ResumeStep({ scope }: { scope: Record<string, unknown> }) {
  const { invoke } = useWorkspace();
  const { action, done } = resumed[String(scope.scope)] ?? {
    action: 'Reia',
    done: 'Reluarea a fost înregistrată.',
  };
  const form = useReason(
    (reason) => invoke('automation.resume', { ...scope, reason }),
    done,
    'Schimbarea nu a putut fi făcută.',
  );
  return (
    <form
      className="acc-work-dispose"
      onSubmit={(event) => {
        event.preventDefault();
        void form.submit();
      }}
    >
      <TextField label="Motivul reluării" {...form.field} />
      <Button type="submit" isDisabled={form.busy}>
        {action}
      </Button>
    </form>
  );
}
