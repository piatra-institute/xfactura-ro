import { plugin } from 'bun';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const rules = JSON.stringify(
  path.resolve(import.meta.dir, '../../packages/xfactura-api/test/engine/fixtures/pit-register.ts'),
);
const seam = 'this.register = options.register ?? defaultRegister();';

// The browser suite's engine alone gets the income tax values of 2024 the engine's own tests use
// (`pitFixtures`, test data and no legal values): 2024 is the one year whose D212 ANAF's validator
// checks, so the one whose authorization can be gone through whole. The rest runs unchanged.
plugin({
  name: 'browser suite rules',
  setup(build) {
    build.onLoad({ filter: /\/source\/engine\/engine\.ts$/ }, (args) => {
      const text = readFileSync(args.path, 'utf8');
      if (text.split(seam).length !== 2) throw new Error('The engine register seam changed.');
      return {
        contents: `import { pitFixtures } from ${rules};\n${text.replace(
          seam,
          'this.register = options.register ?? pitFixtures(2024);',
        )}`,
        loader: 'ts' as const,
      };
    });
  },
});
