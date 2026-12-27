'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { useAgreements, usePersonOptions } from './activity';
import { formatPeriod } from './format';
import { agreementOn, memberName, type AskInput } from './pfa-model';
import { answerVariants, enteredAnswer, questionLabels } from './question-schema';
import { failure } from './register-common';
import { Button, DateField, MoneyField, MonthField } from './ui';
import { useAccountingData } from './use-data';
import { useWorkspace } from './workspace';

/** A question an engine finding names, asked and answered where the finding is shown. */
export function AskInPlace({
  question,
  onAnswered,
}: {
  question: AskInput;
  /** After the answer is kept. */
  onAnswered?: () => void;
}) {
  const { can, invoke, act } = useWorkspace();
  const [asked, setAsked] = useState<string | null>(null);
  const [kept, setKept] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const variants = answerVariants(question.kind, question.params);
  if (!variants || !can('questions.ask') || !can('questions.answer')) return null;
  const { period } = question.params;
  const title = `${questionLabels[question.kind] ?? 'Întrebare pentru o persoană'}${
    typeof period === 'string' ? ` · ${formatPeriod(period)}` : ''
  }`;
  const ask = async () => {
    setBusy(true);
    setProblem('');
    setKept(false);
    try {
      setAsked((await invoke<{ id: string }>('questions.ask', question)).id);
    } catch (reason) {
      const held = (reason as { details?: { questionId?: unknown } }).details?.questionId;
      if (typeof held === 'string') setAsked(held);
      else setProblem(failure(reason, 'Întrebarea nu a putut fi deschisă.'));
    }
    setBusy(false);
  };
  const answer = async (value: Record<string, unknown>) => {
    setBusy(true);
    setProblem('');
    const saved = await act(
      () => invoke('questions.answer', { questionId: asked, value }),
      'Răspunsul a fost păstrat ca document justificativ.',
      (reason) => setProblem(failure(reason, 'Răspunsul nu a putut fi păstrat.')),
    );
    setBusy(false);
    if (!saved) return;
    setAsked(null);
    setKept(true);
    onAnswered?.();
  };
  return (
    <section className="acc-ask-in-place" aria-label={title}>
      {asked ? (
        <>
          <h4>{title}</h4>
          <AnswerForm
            kind={question.kind}
            variants={variants}
            busy={busy}
            answer={answer}
            error={problem}
            person=""
          />
          {variants.some((variant) =>
            variant.fields.some((field) => ['evidence', 'evidenceIds'].includes(field.type)),
          ) ? (
            <UploadAnswerEvidence disabled={busy} />
          ) : null}
        </>
      ) : (
        <>
          {kept ? <p role="status">Răspunsul a fost păstrat.</p> : null}
          <Button size="small" isDisabled={busy} onPress={ask}>
            {title}
          </Button>
          {problem ? (
            <p role="alert" className="acc-error">
              {problem}
            </p>
          ) : null}
        </>
      )}
    </section>
  );
}

export function AnswerForm({
  kind,
  variants,
  busy,
  answer,
  error,
  person,
}: {
  kind: string;
  variants: NonNullable<ReturnType<typeof answerVariants>>;
  busy: boolean;
  answer: (value: Record<string, unknown>) => Promise<void>;
  error: string;
  /** The partner the answer replaced names, kept unless another is chosen. */
  person: string;
}) {
  const { evidence, can, form, year } = useWorkspace();
  const errorId = useId();
  const errorRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (error) errorRef.current?.focus();
  }, [error]);
  const [variant, setVariant] = useState('0');
  // Only a family enterprise has members to choose from, by their place in its agreement.
  const members = kind === 'pit.car' && form === 'if';
  const agreements = useAgreements(members);
  // The agreement is the one in force on the day the use starts, once that day is written.
  const [from, setFrom] = useState<string | null>(null);
  const agreement = agreementOn(agreements.data ?? [], from ?? year?.to ?? '');
  const fields = variants[Number(variant)]!.fields.filter(
    (field) => kind !== 'pit.car' || field.name !== 'member' || members,
  );
  const facts = useAccountingData<
    { id: string; axis: string; value: string; effectiveFrom: string }[]
  >('profile.read', {}, fields.some((field) => field.type === 'fact') && can('profile.read'), true);
  const people = usePersonOptions(fields.some((field) => field.type === 'person'));
  const items = useAccountingData<{ id: string; name: string }[]>(
    'stock.items.list',
    {},
    fields.some((field) => field.type === 'item') && can('stock.items.list'),
    true,
  );
  return (
    <form
      className="acc-form"
      aria-describedby={error ? errorId : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        void answer(enteredAnswer(fields, new FormData(event.currentTarget)));
      }}
    >
      <fieldset disabled={busy}>
        <legend className="acc-hint">
          Fiecare valoare este trimisă motorului așa cum o introduci.
        </legend>
        {variants.length > 1 ? (
          <label>
            Felul răspunsului
            <select value={variant} onChange={(event) => setVariant(event.target.value)}>
              {variants.map((choice, index) => (
                <option key={index} value={index}>
                  {choice.label}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <div className="acc-form-grid" key={variant}>
          {fields.map((field) => {
            const options =
              members && field.name === 'member'
                ? (agreement?.members ?? []).map((member, index) => ({
                    value: String(index + 1),
                    label: memberName(member.name, index),
                  }))
                : field.type === 'evidence' || field.type === 'evidenceIds'
                  ? evidence.map((file) => ({ value: file.id, label: file.filename }))
                  : field.type === 'fact'
                    ? (facts.data ?? []).map((fact) => ({
                        value: fact.id,
                        label: `${fact.axis} · ${fact.value} · ${fact.effectiveFrom}`,
                      }))
                    : field.type === 'item'
                      ? (items.data ?? []).map((item) => ({ value: item.id, label: item.name }))
                      : field.type === 'person'
                        ? people.map(({ id, name }) => ({ value: id, label: name }))
                        : field.options;
            const label = `${field.label}${!field.required ? ` (${field.condition ?? 'opțional'})` : ''}`;
            if (field.type === 'date')
              return (
                <DateField
                  key={field.name}
                  label={label}
                  name={field.name}
                  isRequired={field.required}
                  isDisabled={busy}
                  onChange={members && field.name === 'from' ? setFrom : undefined}
                />
              );
            if (field.type === 'money')
              return (
                <MoneyField
                  key={field.name}
                  label={label}
                  name={field.name}
                  isRequired={field.required}
                  isDisabled={busy}
                />
              );
            if (field.type === 'month')
              return (
                <MonthField
                  key={field.name}
                  label={label}
                  name={field.name}
                  isRequired={field.required}
                  isDisabled={busy}
                />
              );
            return (
              <label key={field.name}>
                {label}
                {options ? (
                  <select
                    key={
                      field.type === 'person'
                        ? `people:${people.length}`
                        : field.name === 'member'
                          ? agreement?.version
                          : undefined
                    }
                    name={field.name}
                    required={field.required}
                    multiple={field.type === 'evidenceIds'}
                    defaultValue={
                      field.type === 'evidenceIds' ? [] : field.type === 'person' ? person : ''
                    }
                  >
                    {field.type !== 'evidenceIds' ? <option value="">Alege</option> : null}
                    {options.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    name={field.name}
                    type={field.type === 'integer' ? 'number' : field.type}
                    inputMode={field.decimal ? 'decimal' : undefined}
                    className={field.decimal ? 'acc-decimal-input' : undefined}
                    required={field.required}
                    minLength={field.minLength}
                    maxLength={field.maxLength}
                    min={field.min}
                    max={field.max}
                    step={field.type === 'integer' ? 1 : undefined}
                  />
                )}
              </label>
            );
          })}
        </div>
        {facts.error || items.error ? (
          <p role="alert" className="acc-error">
            {facts.error || items.error}
          </p>
        ) : null}
        <button type="submit">{busy ? 'Se păstrează…' : 'Păstrează răspunsul'}</button>
      </fieldset>
      {error ? (
        <p
          id={errorId}
          ref={errorRef}
          tabIndex={-1}
          role="alert"
          className="acc-error acc-form-error"
        >
          {error}
        </p>
      ) : null}
    </form>
  );
}

export function UploadAnswerEvidence({ disabled }: { disabled: boolean }) {
  const { upload, act } = useWorkspace();
  const [busy, setBusy] = useState(false);
  return (
    <details className="acc-disclosure">
      <summary>Păstrează un document pentru răspuns</summary>
      <form
        className="acc-form"
        onSubmit={async (event) => {
          event.preventDefault();
          const file = new FormData(event.currentTarget).get('file');
          if (!(file instanceof File)) return;
          setBusy(true);
          await act(
            () => upload(file),
            'Documentul a fost păstrat. Alege-l în câmpul răspunsului.',
          );
          setBusy(false);
        }}
      >
        <label>
          Document pentru răspuns
          <input type="file" name="file" required />
        </label>
        <button disabled={disabled || busy}>Păstrează documentul pentru răspuns</button>
      </form>
    </details>
  );
}
