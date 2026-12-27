import { plugin } from 'bun';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const observer = JSON.stringify(path.join(import.meta.dir, 'observe-rules.ts'));

/** Replace each seam once; an absent seam is an error so this proof cannot silently go empty. */
function seams(file: string, name: string, replacements: [string, string][], imports: string) {
  let text = readFileSync(file, 'utf8');
  for (const [from, to] of replacements) {
    if (text.split(from).length !== 2) throw new Error(`${name} observer seam changed`);
    text = text.replace(from, () => to);
  }
  return { contents: `import { ${imports} } from ${observer};\n${text}`, loader: 'ts' as const };
}

// Only the existing synthetic scenario helper and the worker's two loops are transformed: the
// scenario's register is observed and each invocation is attributed to its operation, each
// projector, consumer and job the worker runs to its name. All writers, rules and engine operations run
// unchanged.
plugin({
  name: 'synthetic rule read observer',
  setup(build) {
    build.onLoad({ filter: /\/test\/engine\/scenario\.ts$/ }, (args) =>
      seams(
        args.path,
        'Scenario',
        [
          [
            '...(options.register ? { register: options.register } : {}),',
            'register: observedRegister(options.register),',
          ],
          [
            'await engine\n      .invoke(actor, operation, key, input)\n',
            'await observeInvoke(() => engine.invoke(actor, operation, key, input), operation, input)\n',
          ],
        ],
        'observedRegister, observeInvoke',
      ),
    );
    build.onLoad({ filter: /\/engine\/kernel\/projectors\.ts$/ }, (args) =>
      seams(
        args.path,
        'Projector',
        [
          [
            'done = (await projector.project(companyId, events)) && done;',
            'done = (await observeRun(projector.name, () => projector.project(companyId, events))) && done;',
          ],
        ],
        'observeRun',
      ),
    );
    build.onLoad({ filter: /\/engine\/kernel\/jobs\.ts$/ }, (args) =>
      seams(
        args.path,
        'Job',
        [
          [
            'const result = await handler.run(job, lease);',
            'const result = await observeRun(handler.kind, () => handler.run(job, lease));',
          ],
          // A consumer that works by itself (`preparation`); the projectors inside `project` keep
          // their own names.
          [
            'if (await consumer.handle(companyId, events))',
            'if (await observeRun(consumer.name, () => consumer.handle(companyId, events)))',
          ],
        ],
        'observeRun',
      ),
    );
  },
});
