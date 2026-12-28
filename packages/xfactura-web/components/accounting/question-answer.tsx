'use client';

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useAgreements, usePersonOptions } from './activity';
import { ApiError } from './api';
import { formatPeriod } from './format';
import { agreementOn, memberName, type AskInput } from './pfa-model';
import {
  answerVariants,
  enteredAnswer,
  questionLabels,
  rowName,
  type AnswerField,
} from './question-schema';
import { failure } from './register-common';
import { Button, DateField, IconButton, MoneyField, MonthField, icons } from './ui';
import { useAccountingData } from './use-data';
import { useWorkspace } from './workspace';

/** A question opened on the screen: the answer it had then, which a new one replaces (undefined
 * when it could not be read), and what its form starts from. */
type Asked = { id: string; answerId?: string | null; kept?: unknown };

/** Why an answer was refused: what the engine says of its values, without where they stand in the
 * request; a value it only calls malformed keeps the whole message. */
function refusalOf(reason: unknown) {
  const said =
    reason instanceof ApiError && reason.code === 'VALIDATION'
      ? reason.fields
          .map(({ message }) => message)
          .filter((message) => /^[A-ZȘȚĂÎÂ].*[ăâîșț]/.test(message))
      : [];
  return [...new Set(said)].join('\n') || failure(reason, 'Răspunsul nu a putut fi păstrat.');
}

/** A question an engine finding names, asked and answered where the finding is shown. */
export function AskInPlace({
  question,
  shown = false,
  request = 0,
  onAnswered,
}: {
  question: AskInput;
  /** Whether the screen shows the answer beside the question: it is not said to be kept again, and
   * the focus stays with the question, which can be answered anew. What was typed and not sent is
   * found again when the screen is opened anew. */
  shown?: boolean;
  /** Raised by the screen to open the question from elsewhere on it. */
  request?: number;
  /** After the answer is kept. */
  onAnswered?: () => void;
}) {
  const { can, invoke, act, unsent } = useWorkspace();
  const typedKey = `answer:${question.kind}|${question.subject.id}|${JSON.stringify(question.params)}`;
  const [asked, setAsked] = useState<Asked | null>(() =>
    shown ? ((unsent.get(typedKey) as Asked | undefined) ?? null) : null,
  );
  // Set when the form closes with nothing of it to keep: sent, given up, or read again.
  const settled = useRef(false);
  const sending = useRef(false);
  const [changed, setChanged] = useState(false);
  const [kept, setKept] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const area = useRef<HTMLElement>(null);
  useEffect(() => {
    if (kept && shown) area.current?.querySelector('button')?.focus();
  }, [kept, shown]);
  const requested = useRef(request);
  useEffect(() => {
    if (requested.current === request) return;
    requested.current = request;
    const form = area.current;
    form?.scrollIntoView({ block: 'center' });
    form?.querySelector<HTMLElement>('button, select, input:not([type="hidden"])')?.focus();
    if (!asked) form?.querySelector('button')?.click();
  }, [request, asked]);
  const variants = answerVariants(question.kind, question.params);
  if (!variants || !can('questions.ask') || !can('questions.answer')) return null;
  const period = question.params.period ?? question.params.month;
  const title = `${questionLabels[question.kind] ?? 'Întrebare pentru o persoană'}${
    typeof period === 'string' ? ` · ${formatPeriod(period)}` : ''
  }`;
  const ask = async () => {
    setBusy(true);
    setProblem('');
    setKept(false);
    setChanged(false);
    try {
      const { id, answer } = await invoke<{
        id: string;
        answer?: { id: string; value: unknown } | null;
      }>('questions.ask', question);
      // Another answer takes the place of the form open on the earlier one.
      settled.current = !!asked && asked.answerId !== (answer?.id ?? null);
      setAsked({ id, answerId: answer?.id ?? null, kept: answer?.value });
    } catch (reason) {
      const held = (reason as { details?: { questionId?: unknown } }).details?.questionId;
      if (typeof held === 'string') setAsked({ id: held });
      else setProblem(failure(reason, 'Întrebarea nu a putut fi deschisă.'));
    }
    setBusy(false);
  };
  const answer = async (value: Record<string, unknown>) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setProblem('');
    setChanged(false);
    const saved = await act(
      () =>
        invoke('questions.answer', {
          questionId: asked?.id,
          value,
          ...(asked?.answerId === undefined ? {} : { expectedAnswerId: asked.answerId }),
        }),
      'Răspunsul a fost păstrat ca document justificativ.',
      (reason) => {
        setProblem(refusalOf(reason));
        setChanged((reason as { code?: unknown }).code === 'ANSWER_CHANGED');
      },
    );
    sending.current = false;
    setBusy(false);
    if (!saved) return;
    settled.current = true;
    setAsked(null);
    setKept(true);
    onAnswered?.();
  };
  return (
    <section ref={area} className="acc-ask-in-place" aria-label={title}>
      {asked ? (
        <>
          <h4>{title}</h4>
          <AnswerForm
            key={asked.answerId ?? 'open'}
            kind={question.kind}
            variants={variants}
            busy={busy}
            answer={answer}
            error={problem}
            person=""
            kept={asked.kept}
            onCancel={
              shown
                ? () => {
                    settled.current = true;
                    setProblem('');
                    setChanged(false);
                    setAsked(null);
                  }
                : undefined
            }
            onClosed={(typed) => {
              if (settled.current) unsent.delete(typedKey);
              else if (shown) unsent.set(typedKey, { ...asked, kept: typed });
              settled.current = false;
            }}
          />
          {changed ? (
            <Button size="small" isDisabled={busy} onPress={ask}>
              Deschide răspunsul păstrat
            </Button>
          ) : null}
          {citesDocuments(variants) ? <UploadAnswerEvidence disabled={busy} /> : null}
        </>
      ) : (
        <>
          {kept && !shown ? <p role="status">Răspunsul a fost păstrat.</p> : null}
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

/** Whether an answer cites documents, itself or in one of its rows. */
export const citesDocuments = (variants: NonNullable<ReturnType<typeof answerVariants>>) =>
  variants
    .flatMap(({ fields }) => fields.flatMap((field) => [field, ...(field.rows?.fields ?? [])]))
    .some(({ type }) => type === 'evidence' || type === 'evidenceIds');

export function AnswerForm({
  kind,
  variants,
  busy,
  answer,
  error,
  person,
  kept,
  onCancel,
  onClosed,
}: {
  kind: string;
  variants: NonNullable<ReturnType<typeof answerVariants>>;
  busy: boolean;
  answer: (value: Record<string, unknown>) => Promise<void>;
  error: string;
  /** The partner the answer replaced names, kept unless another is chosen. */
  person: string;
  /** The answer replaced: the rows of its lists start from it. */
  kept?: unknown;
  onCancel?: () => void;
  /** What the form held when it went from the screen. */
  onClosed?: (typed: Record<string, unknown>) => void;
}) {
  const { evidence, can, form, year } = useWorkspace();
  const formRef = useRef<HTMLFormElement>(null);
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
  // Read before the form leaves the page, whichever way it does.
  const closed = useRef(() => {});
  useLayoutEffect(() => {
    closed.current = () => {
      if (formRef.current) onClosed?.(enteredAnswer(fields, new FormData(formRef.current)));
    };
  });
  useLayoutEffect(() => () => closed.current(), []);
  const facts = useAccountingData<
    { id: string; axis: string; value: string; effectiveFrom: string }[]
  >('profile.read', {}, fields.some((field) => field.type === 'fact') && can('profile.read'), true);
  const people = usePersonOptions(fields.some((field) => field.type === 'person'));
  const employees = useAccountingData<{ id: string; name: string }[]>(
    'payroll.employees.list',
    {},
    fields.some((field) => field.rows?.fields.some(({ type }) => type === 'employee')) &&
      can('payroll.employees.list'),
    true,
  );
  const items = useAccountingData<{ id: string; name: string }[]>(
    'stock.items.list',
    {},
    fields.some((field) => field.type === 'item') && can('stock.items.list'),
    true,
  );
  /** A value's control, under its name in the form, with the value it starts from. */
  const control = (field: AnswerField, name = field.name, start?: string) => {
    const options =
      members && field.name === 'member'
        ? (agreement?.members ?? []).map((member, index) => ({
            value: String(index + 1),
            label: memberName(member.name, index),
          }))
        : field.type === 'evidence' || field.type === 'evidenceIds'
          ? evidence.map((file) => ({ value: file.id, label: file.filename }))
          : field.type === 'employee'
            ? (employees.data ?? []).map(({ id, name }) => ({ value: id, label: name }))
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
          key={name}
          label={label}
          name={name}
          isRequired={field.required}
          isDisabled={busy}
          defaultValue={start}
          formal={kind.startsWith('payroll.')}
          onChange={members && field.name === 'from' ? setFrom : undefined}
        />
      );
    if (field.type === 'money')
      return (
        <MoneyField
          key={name}
          label={label}
          name={name}
          formal={kind.startsWith('payroll.')}
          nonNegative={kind.startsWith('payroll.')}
          isRequired={field.required}
          isDisabled={busy}
          defaultValue={start}
        />
      );
    if (field.type === 'month')
      return (
        <MonthField
          key={name}
          label={label}
          name={name}
          isRequired={field.required}
          isDisabled={busy}
          defaultValue={start}
        />
      );
    return (
      <label key={name}>
        {label}
        {options ? (
          <select
            key={
              field.type === 'person'
                ? `people:${people.length}`
                : field.type === 'employee'
                  ? `employees:${employees.data?.length ?? 0}`
                  : field.name === 'member'
                    ? agreement?.version
                    : undefined
            }
            name={name}
            required={field.required}
            multiple={field.type === 'evidenceIds'}
            defaultValue={
              field.type === 'evidenceIds' ? [] : (start ?? (field.type === 'person' ? person : ''))
            }
          >
            {field.type !== 'evidenceIds' ? <option value="">Alegeți</option> : null}
            {options.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        ) : (
          <input
            defaultValue={start}
            name={name}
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
  };
  return (
    <form
      ref={formRef}
      className="acc-form"
      aria-describedby={error ? errorId : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        void answer(enteredAnswer(fields, new FormData(event.currentTarget)));
      }}
    >
      <fieldset disabled={busy}>
        <legend className="acc-hint">Datele se păstrează exact așa cum le completați.</legend>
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
          {fields.map((field) =>
            field.rows ? (
              <AnswerRows
                key={field.name}
                list={field.name}
                rows={field.rows}
                max={field.max}
                kept={keptRows(kept, field.name)}
                control={control}
              />
            ) : (
              control(field)
            ),
          )}
        </div>
        {facts.error || items.error || employees.error ? (
          <p role="alert" className="acc-error">
            {facts.error || items.error || employees.error}
          </p>
        ) : null}
        <button type="submit">{busy ? 'Se păstrează…' : 'Păstrează răspunsul'}</button>
        {onCancel ? (
          <Button variant="quiet" onPress={onCancel}>
            Renunță
          </Button>
        ) : null}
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

/** The rows an answer already kept holds under a list's name, each value as the form shows it. */
function keptRows(kept: unknown, list: string): Record<string, string>[] {
  const rows = kept && typeof kept === 'object' ? (kept as Record<string, unknown>)[list] : null;
  return Array.isArray(rows)
    ? rows.map((row: Record<string, unknown>) =>
        Object.fromEntries(Object.entries(row).map(([name, value]) => [name, String(value)])),
      )
    : [];
}

/** A list answered row by row: none, or as many as the person adds. Each row's fields are named
 * after its key, which a hidden field of the list's own name holds. */
function AnswerRows({
  list,
  rows: { fields, one, add, none },
  max = Infinity,
  kept,
  control,
}: {
  list: string;
  rows: NonNullable<AnswerField['rows']>;
  max?: number;
  kept: Record<string, string>[];
  control: (field: AnswerField, name: string, start?: string) => ReactNode;
}) {
  const [rows, setRows] = useState(() =>
    kept.map((start, index) => ({ key: String(index + 1), start })),
  );
  const next = useRef(kept.length + 1);
  const area = useRef<HTMLDivElement>(null);
  const moved = useRef<string | null>(null);
  // The row just added takes the focus; with a row removed, the button that adds one.
  useEffect(() => {
    if (moved.current === null) return;
    area.current
      ?.querySelector<HTMLElement>(
        moved.current ? `[data-row="${moved.current}"] select` : '.acc-button--secondary',
      )
      ?.focus();
    moved.current = null;
  }, [rows]);
  return (
    <div ref={area} className="acc-answer-rows">
      {rows.length ? null : (
        <p className="acc-hint">Dacă nu adăugați nimic, răspunsul păstrat este: „{none}”</p>
      )}
      {rows.map(({ key, start }, index) => (
        <fieldset key={key} data-row={key}>
          <legend>
            {one} {index + 1}
          </legend>
          <input type="hidden" name={list} value={key} />
          <div className="acc-form-grid">
            {fields.map((field) =>
              control(field, `${rowName(list, key)}.${field.name}`, start[field.name]),
            )}
          </div>
          <IconButton
            className="acc-answer-remove"
            label={`Elimină: ${one} ${index + 1}`}
            icon={icons.close}
            size="small"
            onPress={() => {
              moved.current = '';
              setRows((shown) => shown.filter((row) => row.key !== key));
            }}
          />
        </fieldset>
      ))}
      <Button
        size="small"
        isDisabled={rows.length >= max}
        onPress={() => {
          const key = String(next.current++);
          moved.current = key;
          setRows((shown) => [...shown, { key, start: {} }]);
        }}
      >
        {icons.plus}
        {add}
      </Button>
    </div>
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
            'Documentul a fost păstrat. Alegeți-l în câmpul răspunsului.',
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
