'use client';

import { useState, type MouseEvent, type ReactNode } from 'react';
import { ApiError, download, evidencePath, saveFile } from './api';
import { useWorkspace } from './workspace';

/**
 * A link that saves a kept file. The engine may refuse the file to this reader, which only opening
 * it tells (a CNP its text prints): its reason is then written under the link.
 */
export function EvidenceLink(props: { id: string; children: ReactNode }) {
  // What is said of a file goes with it when the link comes to name another.
  return <SavingLink key={props.id} {...props} />;
}

function SavingLink({ id, children }: { id: string; children: ReactNode }) {
  const { company } = useWorkspace();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function save(event: MouseEvent) {
    // A new tab, asked for with a key, is the browser's.
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const { blob, name } = await download(company.id, id);
      saveFile(blob, name);
    } catch (reason) {
      setError(
        reason instanceof ApiError
          ? reason.message
          : 'Fișierul nu a putut fi descărcat. Încercați din nou.',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <span>
      <a href={evidencePath(company.id, id)} aria-busy={busy} onClick={(event) => void save(event)}>
        {children}
      </a>
      {error ? (
        <span role="alert" className="acc-error acc-link-error">
          {error}
        </span>
      ) : null}
    </span>
  );
}
