import { config, DEFAULT_SIGN_IN_LIMIT } from './config';
import { Database } from './db/database';
import { LocalObjectStore } from './adapters/object-store';
import { Engine } from './engine';
import { AnafKits, DukIntegrator, saftKitId } from './adapters/declaration-validator';
import { AnafTaxpayers } from './adapters/anaf-taxpayers';
import { ViesService } from './adapters/vies';
import { BnrService } from './adapters/bnr';

/**
 * The engine as configured for this installation: its database, object store, ANAF's validator
 * kits, the ANAF OAuth application and ANAF's public registers. The API and the worker both build
 * it here, so queued work runs with exactly the adapters requests have.
 */
export async function createEngine(options: ReturnType<typeof config> = config()) {
  if (options.clock)
    console.warn(
      `Accounting engine clock is fixed at ${new Date(options.clock()).toISOString()}; test-only override.`,
    );
  if (options.signInLimit > DEFAULT_SIGN_IN_LIMIT)
    console.warn(
      `Accounting sign-in rate limit is raised to ${options.signInLimit} attempts per minute (default ${DEFAULT_SIGN_IN_LIMIT}); test-only override.`,
    );
  const db = new Database(options.databaseUrl, options.authToken);
  await db.initialize();
  const objects = new LocalObjectStore(options.objectDir);
  // D406 runs on ANAF's SAF-T kit, every other declaration on the general one.
  const kits = {
    ...(DukIntegrator.available(options.anafValidatorDir)
      ? { general: new DukIntegrator(options.anafValidatorDir) }
      : {}),
    ...(DukIntegrator.available(options.anafSaftValidatorDir)
      ? { saft: new DukIntegrator(options.anafSaftValidatorDir, saftKitId) }
      : {}),
  };
  const engine = new Engine(db, objects, options.authSecret, {
    ...(kits.general || kits.saft ? { declarationValidator: new AnafKits(kits) } : {}),
    ...(options.anaf ? { anaf: options.anaf } : {}),
    ...(options.clock ? { clock: options.clock } : {}),
    // ANAF's public registers of taxpayers need no credentials.
    taxpayers: new AnafTaxpayers(),
    // VIES on-the-Web needs no credentials either; it is called only when a person asks.
    vies: new ViesService(),
    // BNR's rates are public; the worker asks for them only for a company whose daily import a
    // person turned on.
    bnr: new BnrService(),
  });
  return { db, objects, engine, options };
}
