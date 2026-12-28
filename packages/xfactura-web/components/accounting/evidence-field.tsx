'use client';

import { useState } from 'react';
import { FileTrigger } from 'react-aria-components';
import { Button, ComboBox, IconButton, icons } from './ui';
import { useWorkspace, type Evidence } from './workspace';

/** A person's own statement, which the engine keeps as the evidence of a fact without a document. */
export const statementType = 'application/vnd.xfactura.answer+json';

/** The documents a fact may cite: kept files, not the statements the engine keeps itself. */
export const documentsOf = (evidence: readonly Evidence[]) =>
  evidence.filter((file) => file.mediaType !== statementType && file.filename);

/** The document a form cites: one already kept, or a file sent when the form is. */
export function useEvidenceChoice(initial: string | null = null, initialFile: File | null = null) {
  const { upload } = useWorkspace();
  const [documentId, setDocumentId] = useState<string | null>(initial);
  const [file, setFile] = useState<File | null>(initialFile);
  return {
    documentId,
    file,
    chosen: !!file || !!documentId,
    chooseDocument: setDocumentId,
    chooseFile: (chosen: File | null) => {
      setFile(chosen);
      if (chosen) setDocumentId(null);
    },
    /** The evidence id; a file is kept first, once, so a refused form sent again cites the same. */
    resolve: async () => {
      if (!file) return documentId;
      const { id } = await upload(file);
      setFile(null);
      setDocumentId(id);
      return id;
    },
  };
}
export type EvidenceChoice = ReturnType<typeof useEvidenceChoice>;

/** A kept document by name, or a file to keep; two cells of the form's grid. */
export function EvidenceField({
  choice,
  label = 'Document',
  placeholder = 'Fără document',
  problem,
  onChange,
}: {
  choice: EvidenceChoice;
  label?: string;
  placeholder?: string;
  /** What is wrong with the choice, shown beside it, as the field's own properties. */
  problem?: { isInvalid: boolean; errorMessage?: string; validationBehavior: 'aria' };
  /** The person chose a document or a file, or gave one up. */
  onChange?: () => void;
}) {
  const { evidence } = useWorkspace();
  const { file } = choice;
  return (
    <>
      <ComboBox
        label={label}
        options={documentsOf(evidence).map((kept) => ({ id: kept.id, name: kept.filename }))}
        value={file ? null : choice.documentId}
        onChange={(id) => {
          choice.chooseDocument(id);
          onChange?.();
        }}
        placeholder={placeholder}
        emptyMessage="Niciun document păstrat"
        isDisabled={!!file}
        {...problem}
      />
      <div className="acc-fact-upload">
        {file ? (
          <span className="acc-fact-file">
            {icons.documents}
            <span>{file.name}</span>
            <IconButton
              label="Renunță la fișier"
              icon={icons.close}
              size="small"
              onPress={() => choice.chooseFile(null)}
            />
          </span>
        ) : (
          <FileTrigger
            onSelect={(files) => {
              choice.chooseFile(files?.[0] ?? null);
              onChange?.();
            }}
          >
            <Button size="small" variant="quiet">
              {icons.plus}
              Încarcă un fișier
            </Button>
          </FileTrigger>
        )}
      </div>
    </>
  );
}
