import express from 'express';
import cookieParser from 'cookie-parser';
import multer from 'multer';
import home from './handlers/home';
import { mountAccounting } from './engine';
import { assertNoLegacyDatabaseOverlap } from './engine/config';

assertNoLegacyDatabaseOverlap();
const app = express();
// Web Request handlers receive the original body, before Express's JSON parser.
const accounting = process.env.ACCOUNTING_AUTH_SECRET ? await mountAccounting(app) : null;
// Existing Turso/Google/Stripe deployments can retain the original endpoints.
const legacyUrl = process.env.LEGACY_DATABASE_URL?.trim();
const legacyToken = process.env.LEGACY_DATABASE_AUTH_TOKEN?.trim();
const stripeKey = process.env.STRIPE_SECRET_KEY?.trim();
const stripeWebhookSecret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
const databaseToken = process.env.DATABASE_AUTH_TOKEN?.trim();
const legacyRemoteWithoutToken = Boolean(
  legacyUrl && !legacyUrl.startsWith('file:') && legacyUrl !== ':memory:' && !legacyToken,
);
const legacy = Boolean(legacyUrl && stripeKey);
let invoicer: 'on' | 'off' | 'misconfigured' = 'off';
if (stripeKey && !legacyUrl) {
  invoicer = 'misconfigured';
  console.warn(
    'STRIPE_SECRET_KEY is set without LEGACY_DATABASE_URL; original invoicer endpoints are off. Set LEGACY_DATABASE_URL and LEGACY_DATABASE_AUTH_TOKEN.',
  );
} else if (legacyUrl && !stripeKey) {
  invoicer = 'misconfigured';
  console.warn(
    'LEGACY_DATABASE_URL is set without STRIPE_SECRET_KEY; original invoicer endpoints are off. Set STRIPE_SECRET_KEY (and LEGACY_DATABASE_AUTH_TOKEN for a remote database).',
  );
} else if (legacy) {
  if (legacyRemoteWithoutToken) {
    invoicer = 'misconfigured';
    console.warn(
      databaseToken
        ? 'LEGACY_DATABASE_URL is remote without LEGACY_DATABASE_AUTH_TOKEN; DATABASE_AUTH_TOKEN no longer authenticates the original invoicer. Set LEGACY_DATABASE_AUTH_TOKEN.'
        : 'LEGACY_DATABASE_URL is remote without LEGACY_DATABASE_AUTH_TOKEN; original invoicer database queries will fail without it. Set LEGACY_DATABASE_AUTH_TOKEN.',
    );
  }
  if (!stripeWebhookSecret) {
    invoicer = 'misconfigured';
    console.warn(
      'STRIPE_SECRET_KEY is set without STRIPE_WEBHOOK_SECRET; /stripe-webhook is off and paid acts will not be credited. Set STRIPE_WEBHOOK_SECRET.',
    );
  }
  if (!legacyRemoteWithoutToken && stripeWebhookSecret) {
    invoicer = 'on';
  }
}
app.get('/health', async (_request, response) => {
  try {
    if (accounting) await accounting.client.execute('SELECT 1');
    response.json({ status: 'ok', accounting: !!accounting, invoicer });
  } catch {
    response.status(503).json({ status: 'unavailable' });
  }
});
// Stripe signs the raw body, so the legacy webhook is registered before the JSON parser.
if (legacy && stripeWebhookSecret) {
  const stripeWebhook = await import('./handlers/stripeWebhook');
  app.post('/stripe-webhook', stripeWebhook.rawBody, stripeWebhook.default);
}
app.use(express.json());
app.use(cookieParser());
app.use(express.static('public'));
app.get('/', home);

if (legacy) {
  const handlers = await import('./handlers');
  app.use((request, response, next) => {
    const origin = request.get('origin');
    const allowed = (process.env.LEGACY_ALLOWED_ORIGINS ?? 'https://xfactura.ro').split(',');
    if (origin && allowed.includes(origin)) {
      response.header('Access-Control-Allow-Origin', origin);
      response.header('Access-Control-Allow-Credentials', 'true');
      response.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      response.header('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    }
    if (request.method === 'OPTIONS') {
      response.sendStatus(204);
      return;
    }
    next();
  });
  const upload = multer({ storage: multer.memoryStorage() });
  app.post('/get-user', handlers.getUser);
  app.post('/company-details', handlers.companyDetails);
  app.post('/logout', handlers.logout);
  app.post('/google-login', handlers.googleLogin);
  app.post('/google-upload-database', upload.single('file'), handlers.googleUploadDatabase);
  app.get('/stripe-checkout-sessions', handlers.checkoutSessions);
  app.post('/stripe-checkout-sessions', handlers.checkoutSessions);
  app.post('/process-intelligent-act', handlers.processIntelligentAct);
  app.post('/store-prompt', handlers.storePrompt);
}
const port = Number(process.env.PORT ?? 8089);
const server = app.listen(port, '0.0.0.0', () => console.log(`xFactura API listening on ${port}.`));
// The process exits once closed: keep-alive sockets from the web proxy would otherwise hold the
// server open, and under `bun --watch` a finished script keeps the process waiting for changes.
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  server.close();
  server.closeAllConnections();
  if (accounting) await accounting.close();
  process.exit(0);
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
