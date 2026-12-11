// Regenerate with: bun scripts/rules/derive-operation-keys.ts
// The import closure deliberately over-approximates reads, including conditional branches.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import * as prettier from 'prettier';
import ts from 'typescript';
import { roRegister } from '../../packages/xfactura-core/src/ro/register';

const root = path.resolve(import.meta.dir, '../..');
const tableFile = path.join(import.meta.dir, 'operation-keys.json');
const engine = 'packages/xfactura-api/source/engine/engine.ts';
const known = new Set(roRegister().keys());
export interface OperationKeys {
  forms: Record<string, string[]>;
  operations: Record<string, { keys: string[]; evidence: 'commands' | 'always' | 'payroll' }>;
}
function source(file: string) {
  return ts.createSourceFile(
    file,
    readFileSync(path.join(root, file), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
}
function resolve(file: string, specifier: string): string | undefined {
  const base = specifier.startsWith('.')
    ? path.resolve(root, path.dirname(file), specifier)
    : specifier.startsWith('xfactura-core/')
      ? path.join(root, 'packages/xfactura-core/src', specifier.slice('xfactura-core/'.length))
      : undefined;
  if (!base) return;
  for (const candidate of [base + '.ts', path.join(base, 'index.ts')])
    if (existsSync(candidate)) return path.relative(root, candidate);
}
function imports(file: string, node = source(file)) {
  const found = new Map<string, string>();
  for (const statement of node.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      statement.importClause?.isTypeOnly
    )
      continue;
    const target = resolve(file, statement.moduleSpecifier.text);
    if (!target) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings))
      for (const element of bindings.elements)
        if (!element.isTypeOnly) found.set(element.name.text, target);
    if (statement.importClause?.name) found.set(statement.importClause.name.text, target);
  }
  return found;
}
const closures = new Map<string, string[]>();
function keysFrom(files: Iterable<string>): string[] {
  const roots = [...files].sort();
  const cacheKey = roots.join('|');
  const cached = closures.get(cacheKey);
  if (cached) return cached;
  const visited = new Set<string>();
  const keys = new Set<string>();
  function visit(file: string) {
    if (visited.has(file)) return;
    visited.add(file);
    const node = source(file);
    // Only modules that accept/read a rule context can contribute reads. Parameter definition
    // files and unrelated persistence/presentation dependencies do not expand the key set. A
    // treatment's `evaluate(input, loaded, rules)` accepts one even when it never names its type
    // and only hands it to a helper (`ruleOf(rules, 'ro.vat.flat_rate.agriculture', ...)`).
    const reads = /\bRuleContext\b|\.param[<(]|\bevaluate\([^)]*\brules\b/.test(node.text);
    function strings(child: ts.Node) {
      if (
        (ts.isStringLiteral(child) || ts.isNoSubstitutionTemplateLiteral(child)) &&
        known.has(child.text)
      )
        keys.add(child.text);
      // A key assembled from parts (`ro.deadline.${name}`, `ro.${kind}.tax_rate`): every key
      // that has its fixed parts, in order.
      if (ts.isTemplateExpression(child) && child.head.text.startsWith('ro.')) {
        const parts = [child.head.text, ...child.templateSpans.map((span) => span.literal.text)];
        const escaped = parts.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        const pattern = new RegExp(`^${escaped.join('.+')}$`);
        for (const key of known) if (pattern.test(key)) keys.add(key);
      }
      ts.forEachChild(child, strings);
    }
    if (reads) strings(node);
    for (const target of reads ? imports(file, node).values() : []) {
      // Persistence and kernel plumbing do not call the supplied RuleContext. The callback
      // dependencies are listed at their injection sites below instead.
      if (/engine\/(kernel|db|adapters)\//.test(target)) continue;
      visit(target);
    }
    for (const statement of node.statements) {
      if (
        ts.isExportDeclaration(statement) &&
        !statement.isTypeOnly &&
        statement.moduleSpecifier &&
        ts.isStringLiteral(statement.moduleSpecifier)
      ) {
        const target = resolve(file, statement.moduleSpecifier.text);
        if (target) visit(target);
      }
    }
  }
  for (const file of roots) visit(file);
  const result = [...keys].sort();
  closures.set(cacheKey, result);
  return result;
}
/** The string a function (or a class's method) gives a property of what it returns: a
 * projector's `name`, a job's `kind`. */
function labelIn(file: string, label: string, fn: string, className?: string): string {
  const module = source(file);
  let found: string | undefined;
  function find(child: ts.Node) {
    if (
      ts.isPropertyAssignment(child) &&
      child.name.getText(module) === label &&
      ts.isStringLiteral(child.initializer)
    )
      found ??= child.initializer.text;
    ts.forEachChild(child, find);
  }
  for (const statement of module.statements) {
    if (!className && ts.isFunctionDeclaration(statement) && statement.name?.text === fn)
      find(statement);
    if (className && ts.isClassDeclaration(statement) && statement.name?.text === className)
      for (const member of statement.members)
        if (ts.isMethodDeclaration(member) && member.name.getText(module) === fn) find(member);
  }
  if (!found) throw new Error(`No ${label} in ${file}: ${fn}`);
  return found;
}
/** `this.<name>` */
function thisProperty(node: ts.Node): string | undefined {
  return ts.isPropertyAccessExpression(node) && node.expression.kind === ts.SyntaxKind.ThisKeyword
    ? node.name.text
    : undefined;
}
export function deriveOperationKeys(): OperationKeys {
  const node = source(engine);
  const imported = imports(engine, node);
  const properties = new Map<string, string[]>();
  // The class each property is built from, with the arguments it receives.
  const built = new Map<string, { file: string; name: string; args: readonly ts.Expression[] }>();
  // The treatments (`this.proposals.addTreatment(...)`), and the property that evaluates them.
  const treatments = new Set<string>();
  let evaluator: string | undefined;
  // What the worker runs: each projector (named by its `name`) and each job (by its `kind`).
  const workers: { label: 'name' | 'kind'; call: ts.CallExpression }[] = [];
  const evaluating = new Map<string, Set<string>>();
  /**
   * The methods of a property's class that can evaluate a treatment: the evaluator's own methods
   * that call `<treatment>.evaluate(...)`, a service's that call such a method of a service it
   * was given, and those that call either through `this.<method>(...)`.
   */
  function evaluatingMethods(property: string): Set<string> {
    const cached = evaluating.get(property);
    if (cached) return cached;
    const found = new Set<string>();
    evaluating.set(property, found);
    const info = built.get(property);
    if (!info) return found;
    const module = source(info.file);
    const declaration = module.statements.find(
      (statement): statement is ts.ClassDeclaration =>
        ts.isClassDeclaration(statement) && statement.name?.text === info.name,
    );
    if (!declaration) return found;
    const constructor = declaration.members.find(ts.isConstructorDeclaration);
    const fields = new Map<string, string>();
    constructor?.parameters.forEach((parameter, index) => {
      const argument = info.args[index];
      const service = argument && thisProperty(argument);
      if (service && ts.isIdentifier(parameter.name)) fields.set(parameter.name.text, service);
    });
    const calls = new Map<string, Set<string>>();
    for (const member of declaration.members) {
      if (!ts.isMethodDeclaration(member) || !member.body || !ts.isIdentifier(member.name))
        continue;
      const name = member.name.text;
      const own = new Set<string>();
      calls.set(name, own);
      function scan(child: ts.Node) {
        if (ts.isCallExpression(child) && ts.isPropertyAccessExpression(child.expression)) {
          const callee = child.expression;
          const method = callee.name.text;
          const self = thisProperty(callee);
          const field = thisProperty(callee.expression);
          if (self) own.add(self);
          else if (field && fields.has(field)) {
            if (evaluatingMethods(fields.get(field)!).has(method)) found.add(name);
          } else if (
            property === evaluator &&
            method === 'evaluate' &&
            ts.isIdentifier(callee.expression)
          )
            found.add(name);
        }
        ts.forEachChild(child, scan);
      }
      scan(member.body);
    }
    for (let grew = true; grew;) {
      grew = false;
      for (const [name, own] of calls)
        if (!found.has(name) && [...own].some((method) => found.has(method))) {
          found.add(name);
          grew = true;
        }
    }
    return found;
  }
  // Resolve constructor arguments and callback injection sites from the engine wiring. This
  // includes the close checks and the work detectors without a second handwritten module list.
  // A property's treatments count only where it can evaluate one: `this.proposals.preview(...)`
  // does, `this.proposals.ruleContext(...)` does not; a property passed on whole may.
  function dependencies(part: ts.Node): string[] {
    const files = new Set<string>();
    function visit(child: ts.Node) {
      if (ts.isIdentifier(child) && imported.has(child.text)) files.add(imported.get(child.text)!);
      const property = thisProperty(child);
      if (property) {
        for (const file of properties.get(property) ?? []) files.add(file);
        const parent = child.parent;
        const method =
          ts.isPropertyAccessExpression(parent) && parent.expression === child
            ? parent.name.text
            : undefined;
        const methods = evaluatingMethods(property);
        if (method !== undefined ? methods.has(method) : methods.size > 0)
          for (const file of treatments) files.add(file);
      }
      ts.forEachChild(child, visit);
    }
    visit(part);
    return [...files];
  }
  function wiring(child: ts.Node) {
    if (
      ts.isBinaryExpression(child) &&
      child.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(child.left) &&
      child.left.expression.kind === ts.SyntaxKind.ThisKeyword
    ) {
      const files = new Set<string>();
      if (ts.isNewExpression(child.right)) {
        const name = child.right.expression.getText(node);
        const target = imported.get(name);
        if (target) {
          files.add(target);
          built.set(child.left.name.text, {
            file: target,
            name,
            args: child.right.arguments ?? [],
          });
        }
        // A constructor's service arguments do not call each other's operations. Its injected
        // callback bodies do, so include those rather than all transitive service dependencies.
        function callbacks(part: ts.Node) {
          if (ts.isArrowFunction(part) || ts.isFunctionExpression(part)) {
            for (const file of dependencies(part)) files.add(file);
          } else ts.forEachChild(part, callbacks);
        }
        for (const argument of child.right.arguments ?? []) callbacks(argument);
      } else if (ts.isArrayLiteralExpression(child.right)) {
        for (const file of dependencies(child.right)) files.add(file);
      }
      properties.set(child.left.name.text, [...files]);
    }
    if (
      ts.isCallExpression(child) &&
      ts.isPropertyAccessExpression(child.expression) &&
      ts.isPropertyAccessExpression(child.expression.expression) &&
      child.expression.expression.expression.kind === ts.SyntaxKind.ThisKeyword
    ) {
      const property = child.expression.expression.name.text;
      // `add` installs operations, jobs and consumers into a property's own set.
      if (child.expression.name.text === 'add' && property === 'jobs')
        for (const job of child.arguments) {
          if (!ts.isCallExpression(job)) throw new Error(`Unexpected job: ${job.getText(node)}`);
          workers.push({ label: 'kind', call: job });
        }
      if (child.expression.name.text === 'add')
        properties.set(property, [
          ...new Set([
            ...(properties.get(property) ?? []),
            ...child.arguments.flatMap(dependencies),
          ]),
        ]);
      // `addTreatment` installs the treatments its property evaluates.
      if (child.expression.name.text === 'addTreatment') {
        if (evaluator && evaluator !== property)
          throw new Error(`Treatments added to both ${evaluator} and ${property}`);
        evaluator = property;
        for (const argument of child.arguments)
          for (const file of dependencies(argument)) treatments.add(file);
        evaluating.clear();
      }
    }
    // The worker's projectors (`projectConsumer([...])`), each named in its own module.
    if (
      ts.isCallExpression(child) &&
      ts.isIdentifier(child.expression) &&
      child.expression.text === 'projectConsumer' &&
      child.arguments[0] &&
      ts.isArrayLiteralExpression(child.arguments[0])
    )
      for (const element of child.arguments[0].elements) {
        if (!ts.isCallExpression(element))
          throw new Error(`Unexpected projector: ${element.getText(node)}`);
        workers.push({ label: 'name', call: element });
      }
    ts.forEachChild(child, wiring);
  }
  wiring(node);
  if (!evaluator || !treatments.size) throw new Error('No treatments found in the engine wiring');
  evaluating.clear();
  /** A property's files with those of the services its constructor received, transitively. */
  function withServices(property: string, seen = new Set<string>()): string[] {
    if (seen.has(property)) return [];
    seen.add(property);
    const services = (built.get(property)?.args ?? []).flatMap((argument) => {
      const service = thisProperty(argument);
      return service ? [service] : [];
    });
    return [
      ...(properties.get(property) ?? []),
      ...(evaluatingMethods(property).size ? treatments : []),
      ...services.flatMap((service) => withServices(service, seen)),
    ];
  }
  const forms: Record<string, string[]> = {};
  // Discover the writers actually installed in the engine, including rule-free writers.
  const declarationCall = /this\.declarations\.add\(([\s\S]*?)\.\.\.\(options\.declarations/.exec(
    node.text,
  )![1]!;
  for (const match of declarationCall.matchAll(/\b([a-z]\d+)Declaration\(/g)) {
    const name = match[1]!;
    const file = imported.get(`${name}Declaration`);
    if (!file) throw new Error(`Missing declaration import: ${name}`);
    forms[name.toUpperCase()] = keysFrom([file]);
  }
  const operations: OperationKeys['operations'] = {};
  function operationsIn(child: ts.Node) {
    if (ts.isObjectLiteralExpression(child)) {
      const props = new Map(
        child.properties
          .filter(ts.isPropertyAssignment)
          .map((p) => [p.name.getText(node), p.initializer]),
      );
      const id = props.get('id');
      const run = props.get('run');
      if (id && ts.isStringLiteral(id) && run && id.text !== 'declarations.prepare') {
        const keys = keysFrom(dependencies(run));
        if (keys.length) {
          const read = props.get('effect')?.getText(node) === "'read'";
          // A command is recorded under the invocation's idempotency key: a run that ignores the
          // key (`_key`), or one this reading cannot see, leaves no acc_commands row.
          const key =
            ts.isArrowFunction(run) || ts.isFunctionExpression(run)
              ? run.parameters[1]?.name.getText(node)
              : undefined;
          const recorded = !read && key !== undefined && !key.startsWith('_');
          operations[id.text] = {
            keys,
            evidence:
              id.text === 'payroll.runs.prepare' ? 'payroll' : recorded ? 'commands' : 'always',
          };
        }
      }
    }
    ts.forEachChild(child, operationsIn);
  }
  operationsIn(node);
  // A projector or a job runs in the worker and stores no rule it read: always included. It
  // reaches the services it is given and theirs (the predictions evaluate treatments through
  // `proposals`).
  for (const { label, call } of workers) {
    const callee = call.expression;
    const owner = ts.isPropertyAccessExpression(callee)
      ? thisProperty(callee.expression)
      : undefined;
    const info = owner ? built.get(owner) : undefined;
    const file = ts.isIdentifier(callee) ? imported.get(callee.text) : info?.file;
    if (!file) throw new Error(`Unresolved worker: ${call.getText(node)}`);
    const name = ts.isIdentifier(callee)
      ? labelIn(file, label, callee.text)
      : labelIn(file, label, (callee as ts.PropertyAccessExpression).name.text, info?.name);
    if (operations[name]) throw new Error(`A worker has an operation's name: ${name}`);
    const files = new Set(dependencies(call));
    function reached(part: ts.Node) {
      const property = thisProperty(part);
      if (property) for (const file of withServices(property)) files.add(file);
      ts.forEachChild(part, reached);
    }
    reached(call);
    const keys = keysFrom(files);
    if (keys.length) operations[name] = { keys, evidence: 'always' };
  }
  return {
    forms: Object.fromEntries(Object.entries(forms).sort()),
    operations: Object.fromEntries(Object.entries(operations).sort()),
  };
}
/** The table as it is checked in: formatted as `bun run format:check` expects. */
export async function formatOperationKeys(table: OperationKeys, file = tableFile) {
  return prettier.format(JSON.stringify(table, null, 2), {
    ...(await prettier.resolveConfig(file)),
    parser: 'json',
  });
}
if (import.meta.main) writeFileSync(tableFile, await formatOperationKeys(deriveOperationKeys()));
