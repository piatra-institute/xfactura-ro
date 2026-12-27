import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { Database } from '../packages/xfactura-api/source/engine/db/database';
import { createAuth } from '../packages/xfactura-api/source/engine/http/auth';
import { e2eClock, e2ePorts } from '../playwright.config';

const directory = await mkdtemp(join(tmpdir(), 'xfactura-browser-'));
const databaseUrl = `file:${join(directory, 'books.db')}`;
const authSecret = randomBytes(32).toString('hex');
const publicUrl = `http://localhost:${e2ePorts.web}`;
const db = new Database(databaseUrl);
try {
  await db.migrate();
  const auth = createAuth(db, { publicUrl, authSecret }, true);
  // One person per spec and browser project, so login rate limits and data never collide.
  for (const spec of ['accounting', 'bank'])
    for (const project of ['desktop', 'mobile']) {
      const name = `${spec}-${project}`;
      await auth.api.signUpEmail({
        body: { email: `${name}@example.test`, name, password: 'synthetic-browser-password' },
      });
    }
} finally {
  await db.close();
}

const tsconfig = join(directory, 'tsconfig.json');
await writeFile(
  tsconfig,
  JSON.stringify({
    extends: resolve('packages/xfactura-web/tsconfig.json'),
    include: [resolve('packages/xfactura-web/**/*.ts'), resolve('packages/xfactura-web/**/*.tsx')],
  }),
);
const baseEnv: Record<string, string> = {
  ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
  ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
  ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
  NODE_ENV: 'development',
};
const engineEnv: Record<string, string> = {
  ...baseEnv,
  DATABASE_URL: databaseUrl,
  ACCOUNTING_AUTH_SECRET: authSecret,
  ACCOUNTING_PUBLIC_URL: publicUrl,
  ACCOUNTING_SIGN_IN_LIMIT: '1000',
  ACCOUNTING_CLOCK: e2eClock,
  ACCOUNTING_OBJECT_DIR: join(directory, 'objects'),
};
/** The engine with the income tax values of 2024, which only its tests have. */
const preload = ['--preload', resolve('scripts/testing/e2e-rules-preload.ts')];
const children = [
  Bun.spawn(
    [process.execPath, '--no-env-file', ...preload, 'packages/xfactura-api/source/index.ts'],
    {
      env: { ...engineEnv, PORT: String(e2ePorts.api) },
      stdout: 'inherit',
      stderr: 'inherit',
    },
  ),
  Bun.spawn(
    [
      process.execPath,
      '--no-env-file',
      ...preload,
      'packages/xfactura-api/source/engine/worker.ts',
    ],
    {
      env: engineEnv,
      stdout: 'inherit',
      stderr: 'inherit',
    },
  ),
  Bun.spawn(
    [
      process.execPath,
      '--no-env-file',
      'run',
      '--cwd',
      'packages/xfactura-web',
      'dev',
      '--port',
      String(e2ePorts.web),
    ],
    {
      env: {
        ...baseEnv,
        PORT: String(e2ePorts.web),
        ACCOUNTING_API_URL: `http://127.0.0.1:${e2ePorts.api}`,
        NEXT_DIST_DIR: '.next-e2e',
        NEXT_TSCONFIG_PATH: tsconfig,
        __NEXT_PROCESSED_ENV: 'true',
        NEXT_PUBLIC_IN_PRODUCTION: '',
        NEXT_PUBLIC_GOOGLE_LOGIN: '',
        NEXT_PUBLIC_STRIPE_KEY: '',
        NEXT_PUBLIC_API_DOMAIN: '',
        NEXT_PUBLIC_AI_DOMAIN: '',
        NEXT_PUBLIC_X_DOMAIN: '',
      },
      stdout: 'inherit',
      stderr: 'inherit',
    },
  ),
];
const stop = () => children.forEach((child) => child.kill());
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
try {
  await Promise.race(children.map((child) => child.exited));
} finally {
  stop();
  await Promise.all(children.map((child) => child.exited));
  await rm(directory, { recursive: true, force: true });
}
