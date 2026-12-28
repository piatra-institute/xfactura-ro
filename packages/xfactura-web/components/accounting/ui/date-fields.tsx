'use client';

import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  Button as AriaButton,
  Dialog,
  DialogTrigger,
  FieldError,
  Input,
  Label,
  Popover,
  Text,
  TextField as AriaTextField,
} from 'react-aria-components';
import { formatDate, formatMonth, monthName } from '../format';
import { Button, IconButton } from './button';
import { FormValue, useFocusAfterRender } from './form-value';
import { icons } from './icons';
import { formally, formatDateTyping, monthProblem, readDate, writtenWhole } from './validation';

export type DateFieldProps = {
  label: string;
  /** The form field that carries the ISO date. */
  name?: string;
  /** An ISO date, `2026-11-17`; null when empty. */
  value?: string | null;
  defaultValue?: string;
  /** The ISO date the text now reads as, or null when it is empty or no date. */
  onChange?: (value: string | null) => void;
  minValue?: string;
  maxValue?: string;
  isRequired?: boolean;
  isDisabled?: boolean;
  description?: ReactNode;
  /** A problem found outside the field (by the engine), shown as the field's own. */
  errorMessage?: string;
  className?: string;
  /** Says what is wrong in the formal address (`formally`). */
  formal?: boolean;
};

/**
 * A day, typed and shown as 17.11.2026 in a plain text box, which puts the dots itself as the
 * digits are typed (`formatDateTyping`), so a numeric keypad without a dot key types a date. What
 * it submits, with its form and to `onChange`, is read from the text shown by `readDate` and from
 * nothing else: a day that does not exist, part of a date or a day outside the bounds submits
 * nothing and refuses the form, with its reason beside the field, until the person corrects it or
 * empties it.
 */
export function DateField({
  label,
  name,
  value,
  defaultValue,
  onChange,
  minValue,
  maxValue,
  isRequired,
  isDisabled,
  description,
  errorMessage,
  className,
  formal,
}: DateFieldProps) {
  const input = useRef<HTMLInputElement>(null);
  const controlled = value !== undefined;
  const [text, setText] = useState(() => {
    const initial = controlled ? value : defaultValue;
    return initial ? formatDate(initial) : '';
  });
  const [attempted, setAttempted] = useState(false);
  const bounds = { minValue, maxValue, isRequired };
  const reading = readDate(text, bounds);
  const iso = 'iso' in reading ? reading.iso : null;
  const refused = 'problem' in reading ? reading.problem : '';
  const problem = formal ? formally(refused) : refused;
  // A value set from outside shows when it names another day than the text reads as.
  const [given, setGiven] = useState(value);
  if (controlled && value !== given) {
    setGiven(value);
    if (value !== iso) setText(value ? formatDate(value) : '');
  }
  const focusInput = useFocusAfterRender(() => input.current);
  // A day written whole that is none (31.02.2026, or outside the bounds) is refused as it is
  // typed; part of a date once the form is sent. Leaving the field shows nothing new, so nothing
  // moves under the pointer on its way to a button.
  const shown = errorMessage || (problem && (attempted || writtenWhole(text)) ? problem : '');
  return (
    <AriaTextField
      className={['acc-field', 'acc-date-field', className].filter(Boolean).join(' ')}
      value={text}
      inputMode="numeric"
      autoComplete="off"
      isRequired={isRequired}
      isDisabled={isDisabled}
      isInvalid={!!shown}
      validationBehavior="aria"
      onChange={(typed) => {
        // Typed at the end, the text takes its dots as it is typed; edited inside, it stays.
        const field = input.current;
        const atEnd =
          !field || (field.selectionStart === typed.length && field.selectionEnd === typed.length);
        const next = formatDateTyping(text, typed, atEnd);
        setText(next);
        const read = readDate(next, bounds);
        const nextIso = 'iso' in read ? read.iso : null;
        if (nextIso !== iso) onChange?.(nextIso);
      }}
      onBlur={() => {
        // A day read from the text is shown as it was read: `5.1.2026` becomes `05.01.2026`.
        if (iso) setText(formatDate(iso));
      }}
    >
      <Label className="acc-field-label">{label}</Label>
      <Input ref={input} className="acc-input acc-date-input" placeholder="zz.ll.aaaa" />
      {description ? (
        <Text slot="description" className="acc-field-description">
          {description}
        </Text>
      ) : null}
      <FieldError className="acc-field-error">{shown}</FieldError>
      <FormValue
        name={name}
        value={iso ?? ''}
        problem={problem}
        isDisabled={isDisabled}
        onInvalid={(first) => {
          setAttempted(true);
          if (first) focusInput();
        }}
      />
    </AriaTextField>
  );
}

const pad = (month: number) => String(month).padStart(2, '0');

export type MonthFieldProps = {
  label: string;
  /** The form field that carries the month. */
  name?: string;
  /** A month, `2026-11`; null when none is chosen. */
  value?: string | null;
  defaultValue?: string;
  onChange?: (value: string | null) => void;
  /** The first and last months that may be chosen, `YYYY-MM`. */
  minValue?: string;
  maxValue?: string;
  isRequired?: boolean;
  isDisabled?: boolean;
  placeholder?: string;
  /** Offers to clear the choice, with this label. */
  clearLabel?: string;
  description?: ReactNode;
  className?: string;
};

/**
 * A month, shown by name („noiembrie 2026”) and chosen from a year of months. Its value is
 * `YYYY-MM`. Arrow keys move between months; Page Up and Page Down change the year. A value that
 * is not a month or lies outside the bounds, however it was set, refuses the form with its reason.
 */
export function MonthField({
  label,
  name,
  value,
  defaultValue,
  onChange,
  minValue,
  maxValue,
  isRequired,
  isDisabled,
  placeholder = 'Alege luna',
  clearLabel,
  description,
  className,
}: MonthFieldProps) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const controlled = value !== undefined;
  const [own, setOwn] = useState<string | null>(defaultValue ?? null);
  const current = controlled ? value : own;
  const [open, setOpen] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const focusTrigger = useFocusAfterRender(() => trigger.current);
  const problem = monthProblem(current, { minValue, maxValue, isRequired });
  // A wrong value is shown at once; a missing required one once the form is submitted.
  const shown = problem && (attempted || !!current) ? problem : '';
  const [year, setYear] = useState(() => Number((current ?? maxValue ?? '').slice(0, 4)) || 0);
  const firstYear = minValue ? Number(minValue.slice(0, 4)) : -Infinity;
  const lastYear = maxValue ? Number(maxValue.slice(0, 4)) : Infinity;
  const outside = (month: string) =>
    (!!minValue && month < minValue) || (!!maxValue && month > maxValue);
  const choose = (month: string | null) => {
    if (!controlled) setOwn(month);
    setOpen(false);
    if (month !== current) onChange?.(month);
  };
  const show = (isOpen: boolean) => {
    if (isOpen) {
      const today = new Date().getFullYear();
      const start = Number(current?.slice(0, 4)) || today;
      setYear(Math.min(Math.max(start, firstYear), lastYear));
    }
    setOpen(isOpen);
  };
  const focusable = (month: string) => !outside(month);
  const target =
    current && current.startsWith(`${year}-`)
      ? current
      : (Array.from({ length: 12 }, (_, index) => `${year}-${pad(index + 1)}`).find(focusable) ??
        null);
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const steps: Record<string, number> = {
      ArrowLeft: -1,
      ArrowRight: 1,
      ArrowUp: -3,
      ArrowDown: 3,
    };
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button')];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'PageUp' || event.key === 'PageDown') {
      event.preventDefault();
      const next = year + (event.key === 'PageUp' ? -1 : 1);
      if (next >= firstYear && next <= lastYear) setYear(next);
      return;
    }
    const step = steps[event.key];
    if (step === undefined || index < 0) return;
    event.preventDefault();
    buttons[Math.min(Math.max(index + step, 0), buttons.length - 1)]?.focus();
  };
  return (
    <div
      className={['acc-field', 'acc-month-field', className].filter(Boolean).join(' ')}
      role="group"
      aria-labelledby={`${id}-label`}
      aria-describedby={
        [description ? `${id}-description` : '', shown ? `${id}-problem` : '']
          .filter(Boolean)
          .join(' ') || undefined
      }
      data-invalid={shown ? true : undefined}
    >
      <span id={`${id}-label`} className="acc-field-label">
        {label}
      </span>
      <DialogTrigger isOpen={open} onOpenChange={show}>
        <AriaButton
          ref={trigger}
          isDisabled={isDisabled}
          className="acc-input acc-month-trigger"
          aria-labelledby={`${id}-label ${id}-value`}
          aria-describedby={shown ? `${id}-problem` : undefined}
          aria-invalid={shown ? true : undefined}
          data-empty={current ? undefined : true}
        >
          <span id={`${id}-value`}>{current ? formatMonth(current) : placeholder}</span>
          {icons.calendar}
        </AriaButton>
        <Popover className="acc-layer acc-popover acc-month-popover" placement="bottom start">
          <Dialog className="acc-month-dialog" aria-labelledby={`${id}-label`}>
            <div className="acc-month-header">
              <IconButton
                label="Anul anterior"
                icon={icons.chevronLeft}
                size="small"
                isDisabled={year <= firstYear}
                onPress={() => setYear((shown) => shown - 1)}
              />
              <span className="acc-month-year" aria-live="polite">
                {year}
              </span>
              <IconButton
                label="Anul următor"
                icon={icons.chevronRight}
                size="small"
                isDisabled={year >= lastYear}
                onPress={() => setYear((shown) => shown + 1)}
              />
            </div>
            <div className="acc-month-grid" onKeyDown={move}>
              {Array.from({ length: 12 }, (_, index) => {
                const month = `${year}-${pad(index + 1)}`;
                return (
                  <AriaButton
                    key={month}
                    className="acc-month-option"
                    aria-label={formatMonth(month)}
                    aria-pressed={month === current}
                    isDisabled={outside(month)}
                    autoFocus={month === target}
                    onPress={() => choose(month)}
                  >
                    {monthName(index + 1, true)}
                  </AriaButton>
                );
              })}
            </div>
            {clearLabel && current ? (
              <div className="acc-month-foot">
                <Button variant="quiet" size="small" onPress={() => choose(null)}>
                  {clearLabel}
                </Button>
              </div>
            ) : null}
          </Dialog>
        </Popover>
      </DialogTrigger>
      <FormValue
        name={name}
        value={current ?? ''}
        problem={problem}
        isDisabled={isDisabled}
        onInvalid={(first) => {
          setAttempted(true);
          if (first) focusTrigger();
        }}
      />
      {description ? (
        <p id={`${id}-description`} className="acc-field-description">
          {description}
        </p>
      ) : null}
      {shown ? (
        <p id={`${id}-problem`} className="acc-field-error">
          {shown}
        </p>
      ) : null}
    </div>
  );
}
