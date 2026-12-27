'use client';

import { useEffect, useRef } from 'react';
import { formatDateTime } from './format';

/** Parse only the engine's instant; the formatter supplies the Bucharest time-zone conversion. */
export function AccountingTime({ instant }: { instant: string }) {
  return <time dateTime={instant}>{formatDateTime(instant)}</time>;
}

/**
 * Moves the focus into a form as it opens and back to the button that opened it as it closes, in
 * the element the returned ref is on. `open` names what is open when several buttons open forms
 * there; the button says the same in `data-opener`.
 */
export function useFormFocus(open: string | boolean | null) {
  const area = useRef<HTMLElement>(null);
  const before = useRef(open);
  useEffect(() => {
    const closed = before.current;
    before.current = open;
    if (closed === open || !area.current) return;
    const within = (selector: string) =>
      [...area.current!.querySelectorAll<HTMLElement>(selector)].find(
        (element) =>
          element.tabIndex >= 0 &&
          !element.matches('[type=hidden], :disabled') &&
          !element.closest('[aria-hidden=true]'),
      );
    const target = open
      ? within('form :is(input, button, textarea)')
      : (within(`[data-opener="${CSS.escape(String(closed))}"]`) ?? within('button'));
    target?.focus();
  }, [open]);
  return area;
}

export function useOpenedHeading(open: boolean) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (open) heading.current?.focus();
  }, [open]);
  return heading;
}
