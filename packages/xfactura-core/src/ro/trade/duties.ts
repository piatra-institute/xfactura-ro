import type { Issue, JsonValue } from '../../kernel';
import { allocate, LEDGER_CURRENCY, parseMoney } from '../../money';
import type { InvoiceDocument } from '../../ubl/invoice-document';
import type { CustomsDeclaration } from './documents';

/*
 * What an import adds to each invoice line's cost beside its price: the duties, the other taxes
 * and the VAT not deducted, which the customs declaration states by its own lines (art. 289). Each
 * declared line's go to the goods on it, by their nets: the lines given, or the same number of
 * lines in the same order when their values agree and nothing else fits them. Otherwise they are
 * spread over the whole invoice by value, which the reviewer is told. A discount takes no duty: it
 * lowers the value of the goods of its group alike.
 */

type Declared = CustomsDeclaration['lines'][number];
type Pair = { line: string; declared: number };

const bani = (value: string) => parseMoney(value, LEDGER_CURRENCY);
const abs = (value: bigint) => (value < 0n ? -value : value);
const block = (message: string): Issue => ({
  code: 'DECLARATION_LINES',
  severity: 'block',
  message,
  path: 'declarationLines',
});

export interface DutyLines {
  /** What each invoice line's cost takes, by its id; null when spread by value. */
  costs: Map<string, bigint> | null;
  /** The declaration's line of each invoice line, for the explanation. */
  pairs: JsonValue | null;
  /** How they are allocated, for the reviewer. */
  how: string;
  /** Whether giving the lines would make the goods' cost exact. */
  asks: boolean;
  issues: Issue[];
}

const byValue: DutyLines = {
  costs: null,
  pairs: null,
  how: 'proporțional cu valoarea lor',
  asks: false,
  issues: [],
};

/** Whether two shares of their totals agree within 1% of the larger: the customs value holds the
 * freight and the office's rounding. */
function agrees(a: bigint, totalA: bigint, b: bigint, totalB: bigint) {
  const x = a * totalB;
  const y = b * totalA;
  return abs(x - y) * 100n <= (x > y ? x : y);
}

const charges = (line: Declared) => bani(line.duty) + bani(line.otherTaxes);
/** Whether two declared lines burden their goods alike: the charges in the same proportion to the
 * customs value, within one leu (the office rounds to the leu), and the same VAT rate. */
function sameBurden(a: Declared, b: Declared) {
  const x = bani(a.customsValue);
  const y = bani(b.customsValue);
  return abs(charges(a) * y - charges(b) * x) <= 100n * (x > y ? x : y) && a.vatRate === b.vatRate;
}

/** The pairs in the lines' order, when each invoice line fits its own declared line (the value,
 * the stock item's CN code) and no other that would burden it differently. */
function inOrder(
  body: InvoiceDocument,
  declared: readonly Declared[],
  nets: ReadonlyMap<string, bigint>,
  codes: ReadonlyMap<string, readonly string[]>,
): Pair[] | null {
  if (declared.length !== body.lines.length || nets.size !== body.lines.length) return null;
  const values = declared.map((line) => bani(line.customsValue));
  const total = values.reduce((sum, value) => sum + value, 0n);
  const net = [...nets.values()].reduce((sum, value) => sum + value, 0n);
  const paired = body.lines.every((line, index) => {
    const own = nets.get(line.id)!;
    const fits = (at: number) =>
      agrees(own, net, values[at]!, total) &&
      (codes.get(line.id) ?? []).every((code) => declared[at]!.commodity.startsWith(code));
    return (
      own > 0n &&
      fits(index) &&
      declared.every(
        (other, at) => at === index || sameBurden(declared[index]!, other) || !fits(at),
      )
    );
  });
  return paired ? body.lines.map((line, index) => ({ line: line.id, declared: index + 1 })) : null;
}

export function dutyLines(
  body: InvoiceDocument,
  declaration: CustomsDeclaration,
  given: readonly Pair[] | undefined,
  /** The import VAT not deducted. */
  undeducted: bigint,
  /** The CN codes of the stock items each invoice line is received as, by its id. */
  codes: ReadonlyMap<string, readonly string[]> = new Map(),
): DutyLines {
  const nets = new Map(body.lines.map((line) => [line.id, parseMoney(line.net, body.currency)]));
  const declared = declaration.lines;
  let pairs: Pair[];
  if (given) {
    const issues: Issue[] = [];
    const listed = given.map((pair) => pair.line);
    if (new Set(listed).size !== listed.length || listed.some((id) => !nets.has(id)))
      issues.push(block('Fiecare linie a facturii se indică o singură dată, cu numărul ei.'));
    declared.forEach((_, index) => {
      const on = given.filter((pair) => pair.declared === index + 1);
      if (!on.some((pair) => (nets.get(pair.line) ?? 0n) > 0n))
        issues.push(
          block(
            `Linia ${index + 1} a declarației vamale nu are nicio linie a facturii cu valoare.`,
          ),
        );
    });
    if (given.some((pair) => pair.declared > declared.length))
      issues.push(block(`Declarația vamală are ${declared.length} linii.`));
    if (issues.length) return { ...byValue, issues };
    pairs = [...given];
  } else {
    if (declared.length === 1 || body.lines.length === 1) return byValue;
    const found = inOrder(body, declared, nets, codes);
    if (!found)
      return {
        ...byValue,
        how: `proporțional cu valoarea lor, deși declarația vamală are ${declared.length} linii: din ordinea, valoarea și codul NC ale bunurilor nu reiese sigur ce linie a declarației îi corespunde fiecărei linii a facturii. Pentru costul exact al fiecărui bun, indicați corespondența dintre linii`,
        asks: true,
      };
    pairs = found;
  }
  const vat = undeducted
    ? allocate(
        undeducted,
        declared.map((line) => bani(line.vat ?? '0')),
      )
    : declared.map(() => 0n);
  const costs = new Map(body.lines.map((line) => [line.id, 0n]));
  declared.forEach((line, index) => {
    const on = pairs.filter((pair) => pair.declared === index + 1 && nets.get(pair.line)! > 0n);
    const shares = allocate(
      charges(line) + vat[index]!,
      on.map((pair) => nets.get(pair.line)!),
    );
    on.forEach((pair, i) => costs.set(pair.line, shares[i]!));
  });
  const few = (items: readonly string[]) =>
    `${items.slice(0, 10).join('; ')}${items.length > 10 ? '; …' : ''}`;
  const nameOf = (id: string) =>
    `${body.lines.find((item) => item.id === id)!.description} (linia ${id})`;
  const named = few(
    pairs.map(
      (pair) =>
        `${nameOf(pair.line)}: linia ${pair.declared}, ${declared[pair.declared - 1]!.description}`,
    ),
  );
  const without = body.lines.filter((line) => !pairs.some((pair) => pair.line === line.id));
  return {
    costs,
    pairs,
    how: `după liniile declarației vamale (${named}${without.length ? `; fără taxe vamale în cost: ${few(without.map((line) => nameOf(line.id)))}` : ''})`,
    asks: false,
    issues: [],
  };
}
