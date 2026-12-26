import { addDays, bucharestDate, type LocalDate } from '../time';
import { toolsets, type DataClass } from './contract';

/*
 * What a person lets an agent do, in three levels, and what a grant's operations amount to. A
 * preset only chooses among the scopes `agents.issue` already accepts (operation ids and
 * toolsets): the engine expands and checks them, and refuses any an agent may not hold.
 */

/** What an operation's contract (`capabilities.list`) says that decides who may hold it. */
export type GrantableOperation = {
  id: string;
  toolset: string;
  effect: string;
  dataClasses: readonly string[];
  reversible: boolean;
  agent: boolean;
};

/**
 * - `read`: reads the books, their documents and the returns, without the operations that declare
 *   personal data, pay or the company's connections. It still reads files (`evidence.read`),
 *   whatever they say, until a record that uses one gives it a class the grant does not cover;
 * - `propose`: also prepares what a person decides on and, on its own, records what binds nothing
 *   final (partners, items, assets, statements), asks ANAF and VIES, and pauses automatic posting;
 * - `act`: also posts and executes what a person approved, and the other final agent operations.
 */
export const agentPresets = ['read', 'propose', 'act'] as const;
export type AgentPreset = (typeof agentPresets)[number];

/** How many scopes `agents.issue` accepts at once. */
export const maximumScopes = 200;

/** Every grant has discovery, so none may name it. */
const discovery = 'capabilities.';
/** The administration an agent needs to earn autonomy, a person deciding each request, and the
 * brake any member may pull; imports, archives and exports stay out. */
const autonomy = ['automation.pause', 'policies.request', 'templates.request'];

const sensitive: readonly string[] = [
  'personal',
  'payroll',
  'health',
  'credentials',
] satisfies readonly DataClass[];

const drafts = (operation: GrantableOperation) =>
  operation.effect === 'read' || (operation.effect === 'prepare' && operation.reversible);

/**
 * The scopes a preset asks for, from the operations the issuer sees. A toolset is named whole when
 * the preset holds all of it, otherwise by operation; no operation that declares health data is in
 * one, which keeps out the records the engine classified so, not a file that merely tells of it.
 */
export function presetScopes(
  preset: AgentPreset,
  operations: readonly GrantableOperation[],
): string[] {
  const offered = operations.filter(
    (operation) =>
      operation.agent &&
      !operation.id.startsWith(discovery) &&
      !operation.dataClasses.includes('health'),
  );
  if (preset === 'read')
    return offered
      .filter(
        (operation) =>
          operation.effect === 'read' &&
          !operation.dataClasses.some((kind) => sensitive.includes(kind)),
      )
      .map((operation) => operation.id);
  return toolsets.flatMap((toolset) => {
    const members = offered.filter((operation) => operation.toolset === toolset);
    if (toolset === 'admin')
      return members.map((operation) => operation.id).filter((id) => autonomy.includes(id));
    const held = preset === 'act' ? members : members.filter(drafts);
    return held.length && held.length === members.length
      ? [`toolset:${toolset}`]
      : held.map((operation) => operation.id);
  });
}

/** What a grant's operations amount to. */
export type AgentAccess = {
  /** `other` when no preset describes it: an operation the reader does not know, or a final one
   * without `ledger.post`. */
  level: AgentPreset | 'other';
  /** The classes its reads cover together, which is how the engine decides whether it may see the
   * data it has classified. Text nobody classified (a file, a bank's description) is outside it. */
  sees: { personal: boolean; payroll: boolean; health: boolean };
  /** Whether it reads original files: one no record has classified, a bank statement included, is
   * read whole, whatever it contains. */
  files: boolean;
  /** Whether it reads the books, whose free text is masked for CNPs alone. */
  texts: boolean;
};

/** Reads a grant's stored operation ids (`agents.list`) against the operations' contracts. */
export function agentAccess(
  scopes: readonly string[],
  operations: readonly GrantableOperation[],
): AgentAccess {
  const known = new Map(operations.map((operation) => [operation.id, operation]));
  const held = scopes.flatMap((id) => known.get(id) ?? []);
  const covers = (kind: DataClass) =>
    held.some((operation) => operation.effect === 'read' && operation.dataClasses.includes(kind));
  const level =
    held.length !== scopes.length
      ? 'other'
      : held.every((operation) => operation.effect === 'read')
        ? 'read'
        : held.every(drafts)
          ? 'propose'
          : scopes.includes('ledger.post')
            ? 'act'
            : 'other';
  return {
    level,
    sees: {
      personal: covers('personal'),
      // A person's pay is read only with both classes.
      payroll: covers('payroll') && covers('personal'),
      health: held.some((operation) => operation.dataClasses.includes('health')),
    },
    files: scopes.includes('evidence.read'),
    texts: covers('books'),
  };
}

/** The longest the engine issues a grant for. */
const longestLife = 90 * 86_400_000;

/**
 * The latest day a grant issued at an instant may be valid through: its last instant is within the
 * engine's 90 days, which a clock change in between makes an hour shorter or longer in days.
 */
export function latestExpiryDay(now: number): LocalDate {
  const limit = now + longestLife;
  const day = bucharestDate(limit);
  return Date.parse(endOfDay(day)) <= limit ? day : addDays(day, -1);
}

/** The last instant of a day in Romania: when a grant valid until that day expires. */
export function endOfDay(day: LocalDate): string {
  // Midnight in Bucharest is 21:00 UTC in summer and 22:00 UTC in winter.
  const summer = Date.parse(`${day}T21:00:00Z`);
  const midnight = bucharestDate(summer) === addDays(day, 1) ? summer : summer + 3_600_000;
  return new Date(midnight - 1).toISOString();
}
