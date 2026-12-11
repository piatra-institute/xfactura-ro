// bun scripts/rules/formats.ts [--check FILE | --write FILE]
import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import {
  returnLayouts,
  type ReturnLayout,
} from '../../packages/xfactura-core/src/ro/declarations/formats';
import { replaceTable } from './rollover';

export const startMarker = '<!-- formats:start -->';
export const endMarker = '<!-- formats:end -->';

function evidence(layout: ReturnLayout): string {
  const found = layout.evidence;
  return 'kit' in found
    ? `${found.kit} (${found.source}, ${found.published}), SHA-256 ${found.sha256}${found.structure ? `; structure ${found.structure}` : ''}`
    : found.act;
}

/** The registry as a Markdown table, one row per layout; an empty cell is `·`. */
export function renderFormats(layouts: readonly ReturnLayout[] = returnLayouts): string {
  const header = ['Return', 'Namespace', 'Layout', 'From', 'Verified through', 'Evidence', 'Basis'];
  const escape = (value: string) =>
    (value.trim() || '·')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('\\', '\\\\')
      .replaceAll('|', '\\|')
      .replace(/\r?\n/g, '<br>');
  const records = [
    header,
    header.map(() => '---'),
    ...layouts.map((layout) => [
      layout.kind,
      layout.namespace,
      layout.layout,
      layout.from,
      layout.through,
      evidence(layout),
      layout.basis,
    ]),
  ];
  return (
    records
      .map((record, index) => `| ${(index === 1 ? record : record.map(escape)).join(' | ')} |`)
      .join('\n') + '\n'
  );
}

async function main() {
  const { values } = parseArgs({
    options: {
      check: { type: 'string' },
      write: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(
      'Usage: bun scripts/rules/formats.ts [--check FILE | --write FILE]\nPrints the layouts of the returns (core ro/declarations/formats.ts) as a Markdown table; --check and --write use the table between the formats markers.',
    );
    return;
  }
  if (values.check !== undefined && values.write !== undefined)
    throw new Error('Use either --check or --write.');
  const table = renderFormats();
  const markers = { start: startMarker, end: endMarker };
  const file = values.check ?? values.write;
  if (file !== undefined) {
    const document = await readFile(file, 'utf8');
    const updated = replaceTable(document, table, markers);
    if (values.check !== undefined) {
      if (updated !== document) {
        console.error(`Formats table differs in ${file}. Regenerate with --write ${file}.`);
        process.exitCode = 1;
        return;
      }
      console.error(`Formats table matches ${file}.`);
    } else if (updated !== document) await writeFile(file, updated);
  }
  if (values.check === undefined) process.stdout.write(table);
  const kinds = new Set(returnLayouts.map((layout) => layout.kind)).size;
  console.error(`${returnLayouts.length} layouts of ${kinds} returns.`);
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  });
}
