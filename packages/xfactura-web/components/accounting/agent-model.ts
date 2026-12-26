import {
  toolsets,
  type AgentAccess,
  type AgentPreset,
  type GrantableOperation,
  type Toolset,
} from 'xfactura-core/kernel';
import { companyPath } from './api';

/** A grant as `agents.list` gives it: never its credential. */
export type AgentGrant = {
  id: string;
  name: string;
  scopes: string[];
  toolsets: string[];
  expiresAt: string;
  revoked: boolean;
  status: 'active' | 'revoked' | 'expired' | 'ended';
  lastCommandAt: string | null;
  createdBy: string;
};

export const accessLabels: Record<AgentAccess['level'], string> = {
  read: 'Doar citește',
  propose: 'Citește și propune',
  act: 'Citește, propune și contabilizează',
  other: 'Permisiuni alese individual',
};

/** What an agent that proposes does without waiting for anyone. */
const alone =
  'Înregistrează singur parteneri, articole, mijloace fixe, documente și extrase bancare. Interoghează ANAF (inclusiv SPV) și VIES și poate opri contabilizarea automată, fără aprobare.';

export const presetHints: Record<AgentPreset, string> = {
  read: 'Consultă registrele, documentele și declarațiile.',
  propose: `${alone} Pregătește propuneri și declarații. O propunere se contabilizează după aprobarea unei persoane sau printr-o politică aprobată.`,
  act: `${alone} Pregătește propuneri și declarații, contabilizează propunerile aprobate și execută acțiunile aprobate. Tot singur poate închide comenzi de producție și consemna răspunsul ANAF la declarații.`,
};

/**
 * What of people's data the access opens. The engine withholds what it has classified (a sealed
 * CNP, a payroll run, a certificate, a file such a record uses); an original file no record has
 * classified, a bank statement included, and free text are read whatever they say, and the payroll
 * totals of a company with one employee are that person's pay.
 */
export function privacyNote({ sees, files, texts }: AgentAccess) {
  const kinds = [
    { name: 'CNP-uri', all: 'CNP-urile', seen: sees.personal },
    { name: 'salarii', all: 'salariile fiecărui angajat', seen: sees.payroll },
    { name: 'date medicale', all: 'datele medicale', seen: sees.health },
  ];
  const seen = kinds.filter((kind) => kind.seen).map((kind) => kind.name);
  const hidden = kinds.filter((kind) => !kind.seen).map((kind) => kind.all);
  const ways = [
    ...(files
      ? ['din fișierele încărcate (de exemplu extrase bancare sau documente neprelucrate)']
      : []),
    ...(texts ? ['din explicațiile plăților și din alte texte libere'] : []),
    ...(texts && !sees.payroll
      ? ['dacă firma are un singur angajat, din totalurile de salarii']
      : []),
  ];
  return [
    ...(seen.length ? [`Are acces la ${listed(seen, 'și')}.`] : []),
    ...(hidden.length
      ? [
          `În ecranele și rapoartele xFactura, ${listed(hidden, 'și')} îi sunt ascunse.`,
          ...(ways.length ? [`Le poate afla totuși ${ways.join('; ')}.`] : []),
        ]
      : files
        ? ['Poate citi și documentele încă neprelucrate, orice ar conține.']
        : []),
  ].join(' ');
}
const listed = (items: string[], word: string) =>
  items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} ${word} ${items.at(-1)}`;

const toolsetLabels: Record<Toolset, string> = {
  inbox: 'Documente',
  bank: 'Bancă și casă',
  books: 'Registre',
  review: 'Propuneri și verificare',
  close: 'Închideri',
  tax: 'Taxe și declarații',
  payroll: 'Salarii',
  admin: 'Administrare',
  reference: 'Date de referință',
};

/** A grant's operations by the work they serve, in the engine's order; one the reader does not
 * know keeps its identifier. */
export function operationGroups(
  scopes: readonly string[],
  operations: readonly (GrantableOperation & { description: string })[],
) {
  const held = new Set(scopes);
  const known = new Set(operations.map((operation) => operation.id));
  const groups: { label: string; operations: { id: string; description: string }[] }[] =
    toolsets.map((toolset) => ({
      label: toolsetLabels[toolset],
      operations: operations
        .filter((operation) => operation.toolset === toolset && held.has(operation.id))
        .map(({ id, description }) => ({ id, description })),
    }));
  groups.push({
    label: 'Alte operațiuni',
    operations: scopes.filter((id) => !known.has(id)).map((id) => ({ id, description: id })),
  });
  return groups.filter((group) => group.operations.length);
}

/** Where an agent of the company connects. */
export const mcpAddress = (origin: string, companyId: string) =>
  `${origin}${companyPath(companyId)}/mcp`;

/** The configuration most MCP clients read, ready to paste: one server per company. */
export const mcpConfiguration = (address: string, cui: string, token: string) =>
  JSON.stringify(
    {
      mcpServers: {
        [`xfactura-${cui}`]: {
          type: 'http',
          url: address,
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    },
    null,
    2,
  );

/** The shortest reason the engine keeps for a pause or a resume. */
export const shortestReason = 10;
export const reasonProblem = (reason: string) =>
  reason.trim().length < shortestReason
    ? `Scrie motivul în cel puțin ${shortestReason} caractere.`
    : '';
