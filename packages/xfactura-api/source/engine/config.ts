import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_SIGN_IN_LIMIT = 10;

const ISO_INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|([+-])(\d{2}):(\d{2}))$/;

function parseIsoInstant(raw: string): number | null {
  const match = ISO_INSTANT.exec(raw);
  if (!match) return null;
  const instant = Date.parse(raw);
  if (!Number.isFinite(instant)) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  let offsetMinutes = 0;
  if (match[7] !== 'Z') {
    const offsetHours = Number(match[9]);
    const offsetMins = Number(match[10]);
    if (offsetHours > 23 || offsetMins > 59) return null;
    offsetMinutes = (match[8] === '+' ? 1 : -1) * (offsetHours * 60 + offsetMins);
  }
  const shifted = new Date(instant + offsetMinutes * 60_000);
  if (
    shifted.getUTCFullYear() !== year ||
    shifted.getUTCMonth() + 1 !== month ||
    shifted.getUTCDate() !== day ||
    shifted.getUTCHours() !== hour ||
    shifted.getUTCMinutes() !== minute ||
    shifted.getUTCSeconds() !== second
  ) {
    return null;
  }
  return instant;
}

export function assertNoLegacyDatabaseOverlap(): void {
  if (
    process.env.STRIPE_SECRET_KEY?.trim() &&
    process.env.DATABASE_URL?.trim() &&
    !process.env.LEGACY_DATABASE_URL?.trim()
  ) {
    throw new Error(
      'DATABASE_URL and STRIPE_SECRET_KEY are set without LEGACY_DATABASE_URL; refusing to point the accounting engine at the original invoicer database. Rename the original invoicer variables to LEGACY_DATABASE_URL and LEGACY_DATABASE_AUTH_TOKEN and set a separate DATABASE_URL for the accounting engine.',
    );
  }
}

export function config() {
  const root = fileURLToPath(new URL('../../../../', import.meta.url));
  assertNoLegacyDatabaseOverlap();
  const databaseUrl =
    process.env.DATABASE_URL ?? `file:${resolve(root, '.accounting/xfactura.db')}`;
  const authSecret = process.env.ACCOUNTING_AUTH_SECRET;
  if (!authSecret || authSecret.length < 32 || authSecret.startsWith('replace-with-'))
    throw new Error(
      'ACCOUNTING_AUTH_SECRET must contain at least 32 random characters. Run bun run setup.',
    );
  const rawPublicUrl = process.env.ACCOUNTING_PUBLIC_URL?.trim();
  const publicUrl = rawPublicUrl || 'http://localhost:3000';
  const url = new URL(publicUrl);
  const isLocalHost =
    Boolean(rawPublicUrl) && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
  const nodeEnv = process.env.NODE_ENV;
  const allowLocalOverrides = isLocalHost && (nodeEnv === 'development' || nodeEnv === 'test');

  const rawSignInLimit = process.env.ACCOUNTING_SIGN_IN_LIMIT?.trim();
  let signInLimit = DEFAULT_SIGN_IN_LIMIT;
  if (rawSignInLimit) {
    if (!/^\d+$/.test(rawSignInLimit) || Number(rawSignInLimit) < 1)
      throw new Error(
        `ACCOUNTING_SIGN_IN_LIMIT must be a positive integer (got "${rawSignInLimit}").`,
      );
    signInLimit = Number(rawSignInLimit);
  }
  if (signInLimit > DEFAULT_SIGN_IN_LIMIT && !allowLocalOverrides)
    throw new Error(
      `ACCOUNTING_SIGN_IN_LIMIT above ${DEFAULT_SIGN_IN_LIMIT} is allowed only when ACCOUNTING_PUBLIC_URL is explicitly set to localhost or 127.0.0.1 and NODE_ENV is development or test.`,
    );

  const rawClock = process.env.ACCOUNTING_CLOCK?.trim();
  let clock: (() => number) | undefined;
  if (rawClock) {
    if (!allowLocalOverrides)
      throw new Error(
        'ACCOUNTING_CLOCK is allowed only when ACCOUNTING_PUBLIC_URL is explicitly set to localhost or 127.0.0.1 and NODE_ENV is development or test.',
      );
    const instant = parseIsoInstant(rawClock);
    if (instant === null)
      throw new Error(
        `ACCOUNTING_CLOCK must be a valid ISO-8601 timestamp with timezone (got "${rawClock}").`,
      );
    clock = () => instant;
  }

  if (nodeEnv === 'production' && url.protocol !== 'https:' && url.hostname !== 'localhost')
    throw new Error('Production authentication requires HTTPS.');

  return {
    databaseUrl,
    authSecret,
    publicUrl,
    signInLimit,
    ...(clock ? { clock } : {}),
    mcpProxyHosts: (process.env.ACCOUNTING_MCP_PROXY_HOSTS ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean),
    authToken: process.env.DATABASE_AUTH_TOKEN,
    objectDir: resolve(process.env.ACCOUNTING_OBJECT_DIR ?? resolve(root, '.accounting/objects')),
    /** ANAF's DUKIntegrator with the declaration packages (`bun run validators:fetch`). */
    anafValidatorDir: resolve(
      process.env.ACCOUNTING_ANAF_VALIDATOR_DIR ?? resolve(root, '.validators/anaf/dist'),
    ),
    /** ANAF's SAF-T kit, the only one that validates D406 (`anaf-saft` in the validator sources). */
    anafSaftValidatorDir: resolve(
      process.env.ACCOUNTING_ANAF_SAFT_VALIDATOR_DIR ??
        resolve(root, '.validators/anaf-saft/duk_SAFT_an_luna/dist'),
    ),
    /** The application registered on ANAF's portal for OAuth; without it the SPV stays offline.
     * ANAF's test environment unless ACCOUNTING_ANAF_ENVIRONMENT is `prod`. */
    anaf:
      process.env.ACCOUNTING_ANAF_CLIENT_ID &&
      process.env.ACCOUNTING_ANAF_CLIENT_SECRET &&
      process.env.ACCOUNTING_ANAF_REDIRECT_URI
        ? {
            client: {
              clientId: process.env.ACCOUNTING_ANAF_CLIENT_ID,
              clientSecret: process.env.ACCOUNTING_ANAF_CLIENT_SECRET,
              redirectUri: process.env.ACCOUNTING_ANAF_REDIRECT_URI,
            },
            environment: (process.env.ACCOUNTING_ANAF_ENVIRONMENT === 'prod' ? 'prod' : 'test') as
              'prod' | 'test',
          }
        : null,
  };
}
