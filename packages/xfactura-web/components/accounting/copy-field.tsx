'use client';

import { useState } from 'react';
import { Input, Label, TextArea, TextField } from 'react-aria-components';
import { Button } from './ui';

/** A value to take elsewhere: read-only, selected when focused, with a button that copies it. */
export function CopyField({
  label,
  value,
  action,
  rows,
}: {
  label: string;
  value: string;
  /** The button's name, which says what it copies. */
  action: string;
  /** More than one line, shown this tall. */
  rows?: number;
}) {
  const [outcome, setOutcome] = useState<'copied' | 'refused' | null>(null);
  return (
    <div className="acc-copy">
      <TextField className="acc-field" value={value} isReadOnly>
        <Label className="acc-field-label">{label}</Label>
        {rows ? (
          <TextArea
            className="acc-input acc-textarea"
            rows={rows}
            spellCheck={false}
            autoComplete="off"
            onFocus={(event) => event.currentTarget.select()}
          />
        ) : (
          <Input
            className="acc-input"
            spellCheck={false}
            autoComplete="off"
            onFocus={(event) => event.currentTarget.select()}
          />
        )}
      </TextField>
      <Button
        onPress={() =>
          navigator.clipboard.writeText(value).then(
            () => setOutcome('copied'),
            () => setOutcome('refused'),
          )
        }
      >
        {outcome === 'copied' ? 'Copiat' : action}
      </Button>
      {outcome === 'refused' ? (
        <p role="alert" className="acc-field-error">
          Browserul nu a permis copierea. Selectează textul și copiază-l.
        </p>
      ) : null}
    </div>
  );
}
