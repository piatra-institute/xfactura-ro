export type FindingBlock =
  | { kind: 'lead'; sentence: string; rest: string }
  | { kind: 'text' | 'case'; text: string }
  | { kind: 'list'; items: string[] }
  | { kind: 'steps'; start: number; items: string[] };

/** An operation or an input the engine names in parentheses for an agent: `(tax.distribute,
 * statement)`, `(dueDates)`. „Întrebați (…)” asks an agent to put a question a person is asked by
 * the form itself. */
const forAgents =
  /\s\((?:designations|dueDates|statement|excessOf|offsetFrom|(?:tax|taxaccount|profile|documents)\.[a-zA-Z.]+)(?:,? (?:statement|excessOf|(?:tax|profile)\.[a-zA-Z.]+))*\)/g;
/** An engine message as a person reads it, without what it names for agents alone. */
export const plainMessage = (message: string) =>
  message.replace(/\sÎntrebați \(profile\.fact [a-z._]+\)\.?/g, '').replace(forAgents, '');

/** The first sentence of a line: up to a full stop before a capital letter, but not one of an
 * abbreviation („nr. S1”, „S.C. Exemplu”). */
const firstSentence =
  /^(.+?(?<!(?:^|[\s(])(?:nr|art|alin|lit|rd|pct|S\.C|S\.R\.L))[.!?])\s+(?=[„"(]?\p{Lu})/u;

/**
 * An engine message by its lines, which the engine writes as plain text: `- ` opens an item, `1. `
 * a step, and a line that ends in a colon after „Dacă” names a case.
 */
export function findingBlocks(message: string): FindingBlock[] {
  const [first = '', ...lines] = plainMessage(message)
    .split('\n')
    .filter((line) => line.trim());
  const sentence = firstSentence.exec(first)?.[1] ?? first;
  const blocks: FindingBlock[] = [
    { kind: 'lead', sentence, rest: first.slice(sentence.length).trim() },
  ];
  for (const line of lines) {
    const last = blocks.at(-1);
    const step = /^(\d+)\. (.+)$/.exec(line);
    if (step) {
      if (last?.kind === 'steps') last.items.push(step[2]!);
      else blocks.push({ kind: 'steps', start: Number(step[1]), items: [step[2]!] });
    } else if (line.startsWith('- ')) {
      if (last?.kind === 'list') last.items.push(line.slice(2));
      else blocks.push({ kind: 'list', items: [line.slice(2)] });
    } else blocks.push({ kind: /^Dacă .*:$/.test(line) ? 'case' : 'text', text: line });
  }
  return blocks;
}
