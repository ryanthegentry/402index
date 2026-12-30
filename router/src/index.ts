import { join } from 'node:path';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { createMcpExpressApp } from '@modelcontextprotocol/express';
import { toNodeHandler } from '@modelcontextprotocol/node';
import express, { type Express, type Request } from 'express';
import type { Database } from 'better-sqlite3';
import { loadConfig, type RouterConfig } from './config.js';
import { openRouterDb } from './db.js';
import { createGuards } from './guards.js';
import { createLedger } from './ledger.js';
import { createCredentials } from './credentials.js';
import { createBilling } from './billing/stripe.js';
import {
  buildRegistry,
  createAdapterRegistry,
  type SettlementAdapter,
  type AdapterRegistry
} from './settlement/index.js';
import { buildRoutes } from './routes/index.js';
import { btcUsdRate } from './btcprice.js';
import { createRegistration, type Registration } from './registration.js';
import { registerInvokeTool, type InvokeDeps } from './tools/invoke.js';
import { authContext, resolveToken } from './auth.js';
import { startRecoverySchedule } from './recovery.js';
import { createSetup, type SetupSurface } from './setup.js';
import {
  EMPTY_PUBLIC_BACKUP_STATUS,
  constantTimeSecretEqual,
  createBackupController,
  sanitizeBackupText,
  secretEnvFromConfig,
  type BackupControllerOverrides
} from './backup.js';

export interface RouterOverrides {
  billing?: InvokeDeps['billing'];
  // single-adapter override, wrapped in a registry; test doubles may be partial
  adapter?: Partial<SettlementAdapter> & { name: string; minSats: number };
  registry?: AdapterRegistry;
  fetchImpl?: typeof fetch;
  btcUsd?: () => Promise<number>;
  redeemTimeoutMs?: number;
  registration?: Registration;
  registrationStripeImpl?: Parameters<typeof createRegistration>[1]['stripeImpl'];
  checkoutUrlFactory?: (principal: string) => Promise<string>; // legacy test seam
  setupStripeImpl?: Parameters<typeof createSetup>[1]['stripeImpl'];
  backup?: BackupControllerOverrides;
  nowMs?: () => number;
}

function registryFor(config: RouterConfig, overrides: RouterOverrides): AdapterRegistry {
  if (overrides.registry) return overrides.registry;
  if (overrides.adapter) {
    // test doubles may implement only part of the surface; fill the rest
    const a = overrides.adapter;
    const fallbackPayInvoice: SettlementAdapter['payInvoice'] = async () => {
      throw new Error('adapter override has no payInvoice');
    };
    const normalized: SettlementAdapter = {
      name: a.name,
      minSats: a.minSats,
      rails: a.rails ?? ['l402'],
      networks: a.networks ?? ['*'],
      movesRealFunds: a.movesRealFunds ?? false,
      canSettle: a.canSettle ?? ((req) => req.rail === 'l402'),
      payInvoice: a.payInvoice ?? fallbackPayInvoice,
      pay: a.pay ?? ((req, opts) => (a.payInvoice ?? fallbackPayInvoice)(req.raw, opts))
    };
    const registry = createAdapterRegistry({ pinned: normalized.name });
    registry.register(normalized);
    return registry;
  }
  return buildRegistry(config);
}

export function buildServer(deps: InvokeDeps): McpServer {
  const server = new McpServer({ name: '402index-router', version: '0.2.0' });
  registerInvokeTool(server, deps);
  return server;
}

export function createRouterApp(
  config: RouterConfig = loadConfig(),
  overrides: RouterOverrides = {}
): { app: Express; shutdown: () => Promise<void>; routerDb: Database } {
  const routerDb = openRouterDb(config.dataDir);
  const deps: InvokeDeps = {
    config,
    routerDb,
    guards: createGuards(routerDb, { maxSatsPerJob: config.maxSatsPerJob, maxTotalSats: config.maxTotalSats }),
    ledger: createLedger(routerDb),
    credentials: createCredentials(routerDb),
    billing:
      overrides.billing ??
      (config.stripeSecretKey
        ? createBilling(config.stripeSecretKey)
        : {
            authorize: async () => {
              throw new Error('STRIPE_SECRET_KEY is not set — billing unavailable');
            },
            capture: async () => ({ status: 'unavailable' }),
            void: async () => ({ status: 'unavailable' })
          }),
    registry: registryFor(config, overrides),
    routes: buildRoutes(config.routeOrder),
    fetchImpl: overrides.fetchImpl ?? fetch,
    btcUsd: overrides.btcUsd ?? (() => btcUsdRate()),
    redeemTimeoutMs: overrides.redeemTimeoutMs,
    nowMs: overrides.nowMs,
    registration:
      overrides.registration ??
      (overrides.checkoutUrlFactory
        ? {
            checkoutUrlFor: overrides.checkoutUrlFactory,
            completeIfRegistered: async () => false,
            abandon: async () => {}
          }
        : overrides.registrationStripeImpl
          ? createRegistration(routerDb, { stripeImpl: overrides.registrationStripeImpl })
          : config.stripeSecretKey
            ? createRegistration(routerDb, { stripeSecretKey: config.stripeSecretKey })
            : undefined)
  };
  const recovery =
    config.retryIntervalMinutes > 0
      ? startRecoverySchedule({
          db: routerDb,
          ledger: deps.ledger,
          creds: deps.credentials,
          routes: deps.routes,
          fetchImpl: deps.fetchImpl,
          intervalMs: config.retryIntervalMinutes * 60_000,
          timeoutMs: deps.redeemTimeoutMs
        })
      : null;
  const handler = createMcpHandler(() => buildServer(deps), { legacy: config.legacyMode });

  // Outer Express app mounts /internal/outcomes ahead of createMcpExpressApp's
  // hostHeaderValidation middleware so Railway private-network pulls
  // (Host: router.railway.internal:<port>) succeed when ROUTER_ALLOWED_HOSTS
  // lists only the public hostname.
  const app = express();

  app.get('/internal/outcomes', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');

    const expectedSecret = config.internalSecret.trim();
    if (expectedSecret.length === 0) {
      res.status(503).json({ ok: false, error: 'Internal outcomes endpoint not configured' });
      return;
    }

    const authHeader = req.headers.authorization;
    const bearerMatch = typeof authHeader === 'string' ? /^Bearer\s+(.+)$/i.exec(authHeader.trim()) : null;
    const candidate = bearerMatch ? bearerMatch[1].trim() : '';
    if (!candidate || !constantTimeSecretEqual(candidate, expectedSecret)) {
      res.status(401).json({ ok: false, error: 'Unauthorized' });
      return;
    }

    // Reject bracketed object-like query params (e.g. ?since_seq[a]=1 or ?limit[a]=1)
    for (const key of Object.keys(req.query)) {
      if (key.startsWith('since_seq[') || key.startsWith('limit[')) {
        res.status(400).json({ ok: false, error: 'Invalid query parameter' });
        return;
      }
    }

    let sinceSeq = 0;
    if (req.query.since_seq !== undefined) {
      const raw = req.query.since_seq;
      if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
        res.status(400).json({ ok: false, error: 'Invalid since_seq parameter' });
        return;
      }
      const parsed = Number(raw);
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        res.status(400).json({ ok: false, error: 'Invalid since_seq parameter' });
        return;
      }
      sinceSeq = parsed;
    }

    let limit = 200;
    if (req.query.limit !== undefined) {
      const raw = req.query.limit;
      if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
        res.status(400).json({ ok: false, error: 'Invalid limit parameter' });
        return;
      }
      const parsed = Number(raw);
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        res.status(400).json({ ok: false, error: 'Invalid limit parameter' });
        return;
      }
      limit = Math.min(500, parsed);
    }

    res.json(deps.ledger.listResolvedSince(sinceSeq, limit));
  });

  // The SDK's app-wide host validation is the DNS-rebinding/allow-list layer:
  // localhost-only by default (its own default), the ROUTER_ALLOWED_HOSTS
  // hostnames when configured. It covers /health and /setup as well as /mcp —
  // which is also why the Railway healthchecker cannot probe this app unless
  // its Host header is on the list (DEPLOY.md).
  const mcpApp = createMcpExpressApp({
    host: config.bindHost,
    ...(config.allowedHosts.length > 0 ? { allowedHosts: config.allowedHosts } : {})
  });
  const nodeHandler = toNodeHandler(handler);
  // express.json() has already drained the stream; hand the parsed body over explicitly.
  // With auth required, the bearer token names the principal (D3) and the
  // AsyncLocalStorage context carries it into the tool handler.
  mcpApp.all('/mcp', (req, res) => {
    if (config.authMode === 'required') {
      let auth = null;
      try {
        auth = resolveToken(routerDb, req.headers.authorization, {
          ...(overrides.nowMs ? { nowMs: overrides.nowMs() } : {}),
          encryptionKeyHex: config.stateKeyHex
        });
      } catch {
        auth = null;
      }
      if (!auth) {
        res.status(401).json({ error: 'unauthorized: a valid bearer token is required' });
        return;
      }
      authContext.run(auth, () => nodeHandler(req, res, req.body));
      return;
    }
    nodeHandler(req, res, req.body);
  });

  const backup = createBackupController({
    db: routerDb,
    config,
    dbPath: join(config.dataDir, 'router.db'),
    ...(overrides.backup ?? {})
  });
  backup.start();
  const backupSecretEnv = secretEnvFromConfig(config);

  mcpApp.get('/health', (_req, res) => {
    let backupStatus = { ...EMPTY_PUBLIC_BACKUP_STATUS };
    try {
      backupStatus = backup.getPublicStatus();
    } catch {
      backupStatus = { ...EMPTY_PUBLIC_BACKUP_STATUS };
    }
    res.json({ status: 'ok', uptime: process.uptime(), backup: backupStatus });
  });

  const requireAdminBackupGuard = (req: Request, res: express.Response): boolean => {
    if (config.adminSecret.trim().length === 0) {
      res.status(503).json({ ok: false, error: 'Admin not configured' });
      return false;
    }
    const authHeader = req.headers.authorization;
    const bearerMatch = typeof authHeader === 'string' ? /^Bearer\s+(.+)$/i.exec(authHeader.trim()) : null;
    const candidate = bearerMatch ? bearerMatch[1].trim() : '';
    if (!candidate || !constantTimeSecretEqual(candidate, config.adminSecret)) {
      res.status(401).json({ ok: false, error: 'Unauthorized' });
      return false;
    }
    if (!config.backup.enabled) {
      res.status(503).json({ ok: false, error: 'Backup is disabled' });
      return false;
    }
    if (!config.backup.configured) {
      res.status(503).json({ ok: false, error: 'Backup enabled but not configured' });
      return false;
    }
    if (backup.isRunning()) {
      res.status(409).json({ ok: false, error: 'Backup or verification job already in progress' });
      return false;
    }
    return true;
  };

  mcpApp.post('/admin/backup', async (req, res) => {
    if (!requireAdminBackupGuard(req, res)) return;
    try {
      const result = await backup.runBackup();
      if (res.headersSent || res.writableEnded) return;
      if (result?.skipped) {
        if (result.reason === 'disabled') {
          res.status(503).json({ ok: false, error: 'Backup is disabled' });
          return;
        }
        res.status(409).json({ ok: false, error: 'Backup or verification job already in progress' });
        return;
      }
      if (!result?.ok) {
        const error = sanitizeBackupText(result?.error || 'Backup failed', backupSecretEnv);
        res.status(500).json({ ok: false, error });
        return;
      }
      res.json({
        ok: true,
        snapshot_id: result.snapshotId ?? null,
        bytes: result.bytes ?? null,
        lock_ms: result.lockHeldMs ?? null,
        duration_ms: result.durationMs ?? null,
        backup: backup.getPublicStatus()
      });
    } catch (err) {
      if (res.headersSent || res.writableEnded) return;
      const error = sanitizeBackupText((err as Error)?.message || String(err), backupSecretEnv);
      res.status(500).json({ ok: false, error });
    }
  });

  mcpApp.post('/admin/backup/verify', async (req, res) => {
    if (!requireAdminBackupGuard(req, res)) return;
    try {
      const result = await backup.runVerify();
      if (res.headersSent || res.writableEnded) return;
      if (result?.skipped) {
        if (result.reason === 'disabled') {
          res.status(503).json({ ok: false, error: 'Backup is disabled' });
          return;
        }
        res.status(409).json({ ok: false, error: 'Backup or verification job already in progress' });
        return;
      }
      if (!result?.ok) {
        const error = sanitizeBackupText(result?.error || 'Backup verification failed', backupSecretEnv);
        res.status(500).json({ ok: false, error });
        return;
      }
      res.json({
        ok: true,
        snapshot_count: result.snapshotCount ?? null,
        duration_ms: result.durationMs ?? null,
        backup: backup.getPublicStatus()
      });
    } catch (err) {
      if (res.headersSent || res.writableEnded) return;
      const error = sanitizeBackupText((err as Error)?.message || String(err), backupSecretEnv);
      res.status(500).json({ ok: false, error });
    }
  });

  // The setup surface is the only human-interactive page (D2/D9) and it is
  // deliberately unauthenticated — it is where tokens come from.
  const setup: SetupSurface | null = overrides.setupStripeImpl
    ? createSetup(routerDb, { stripeImpl: overrides.setupStripeImpl, publicUrl: config.publicUrl })
    : config.stripeSecretKey
      ? createSetup(routerDb, { stripeSecretKey: config.stripeSecretKey, publicUrl: config.publicUrl })
      : null;
  const reqBase = (req: Request) => `${req.protocol}://${req.get('host')}`;
  const UNAVAILABLE = 'setup unavailable: STRIPE_SECRET_KEY is not configured';
  mcpApp.get('/setup', (req, res) => {
    if (!setup) return void res.status(503).send(UNAVAILABLE);
    res.type('html').send(setup.page(reqBase(req)));
  });
  mcpApp.post('/setup/session', express.urlencoded({ extended: false }), async (req, res) => {
    if (!setup) return void res.status(503).send(UNAVAILABLE);
    try {
      const { url } = await setup.createSession((req.body ?? {}) as Record<string, unknown>, reqBase(req));
      res.redirect(303, url);
    } catch (err) {
      res.status(502).send(`setup failed: ${(err as Error).message}`);
    }
  });
  mcpApp.get('/setup/complete', async (req, res) => {
    if (!setup) return void res.status(503).send(UNAVAILABLE);
    const sessionId = String(req.query.session_id ?? '');
    if (!sessionId) return res.status(400).send('missing session_id');
    try {
      res.type('html').send(await setup.complete(sessionId, reqBase(req)));
    } catch (err) {
      res.status(502).send(`setup failed: ${(err as Error).message}`);
    }
  });

  app.use(mcpApp);
  return {
    app,
    routerDb,
    shutdown: async () => {
      backup.stop();
      recovery?.stop();
      await handler.close();
      if (routerDb.open) routerDb.close();
    }
  };
}

const isMain = process.argv[1] && import.meta.filename === process.argv[1];
if (isMain) {
  const config = loadConfig();
  const { app, shutdown } = createRouterApp(config);
  const server = app.listen(config.port, config.bindHost, () => {
    console.log(
      `402index router listening on http://${config.bindHost}:${config.port}/mcp ` +
        `(settlement: ${config.settlementAdapter}, routes: ${config.routeOrder.join(' → ')}, auth: ${config.authMode})`
    );
  });
  let shuttingDown = false;
  const handleSignal = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[router] Received ${signal}, shutting down...`);
    server.close(async () => {
      try {
        await shutdown();
      } catch (err) {
        console.error(`[router] Shutdown error: ${(err as Error).message}`);
      } finally {
        process.exit(0);
      }
    });
  };
  process.on('SIGTERM', () => handleSignal('SIGTERM'));
  process.on('SIGINT', () => handleSignal('SIGINT'));
}
