import { join } from 'node:path';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import {
  hostHeaderValidation,
  localhostHostValidation,
  localhostOriginValidation
} from '@modelcontextprotocol/express';
import { toNodeHandler } from '@modelcontextprotocol/node';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type { Database } from 'better-sqlite3';
import { loadConfig, type RouterConfig } from './config.js';
import { openRouterDb } from './db.js';
import { createGuards } from './guards.js';
import { createLedger } from './ledger.js';
import { createReceiptStore, type ReceiptStore } from './receipts.js';
import { createCredentials } from './credentials.js';
import { createBillingLedger, type BillingLedger } from './billing/ledger.js';
import {
  createTrialFaucet,
  type TrialSetupIntentStripeLike
} from './billing/trial-faucet.js';
import {
  assertStripeBootSafety,
  createStripePlansService,
  isStripeBillingActive,
  StripeBillingError,
  type StripeBillingLike,
  type StripePlansService
} from './billing/stripe-plans.js';
import { createStripeWebhooksRouter } from './routes/stripe-webhooks.js';
import {
  assertX402TopupBootSafety,
  createX402TopupRouter,
  type X402FacilitatorClient,
  type X402TopupRateLimitConfig
} from './routes/x402-topup.js';
import {
  assertZapriteBootSafety,
  createZapriteService,
  ZapriteBillingError,
  type ZapriteClient
} from './billing/zaprite.js';
import {
  createZapriteTopupRouter,
  createZapriteWebhooksRouter,
  type ZapriteRateLimitConfig
} from './routes/zaprite-topup.js';
import {
  createRestV1Router,
  extractAttributionHeaders,
  type RestV1RateLimitConfig
} from './routes/rest-v1.js';
import {
  createBetaPublicRouter,
  createBetaRedeemService,
  type BetaRateLimitConfig
} from './routes/beta-redeem.js';
import { createSaasResellerRoute } from './routes/saas-reseller.js';
import {
  buildRegistry,
  createAdapterRegistry,
  type SettlementAdapter,
  type AdapterRegistry
} from './settlement/index.js';
import {
  createBreezSparkSettlement,
  MAX_ADMIN_INVOICE_SATS,
  MAX_INVOICE_DESCRIPTION_LEN,
  type BreezSparkSettlementAdapter
} from './settlement/breez-spark.js';
import type { TempoClientInput } from './settlement/mpp-tempo.js';
import { createPrivySignerProvider } from './settlement/privy-signer.js';
import type { SignerProvider } from './settlement/signer.js';
import { buildRoutes } from './routes/index.js';
import { CANONICAL_CAPABILITIES, type VendorRegistry } from './vendors/registry.js';
import {
  createDefaultZeroCogsRegistry,
  serializeZeroCogsCatalog
} from './vendors/zero-cogs/index.js';
import { registerPaidGreenWrappers } from './vendors/paid-green/index.js';
import type { ResolveDnsFn } from './vendors/safe-fetch.js';
import { btcUsdRate } from './btcprice.js';
import { attributionContext, type InvokeDeps } from './tools/invoke.js';
import { registerMetaRouterTools } from './mcp-meta.js';
import {
  authContext,
  resolveToken,
  revokeTokenByHash,
  revokeVerificationKey,
  revokeVerificationKeyForPrincipal
} from './auth.js';
import { AccountsError, assertValidAccountId, createAccountsService } from './accounts.js';
import { createRedisClient, type RedisClient } from './redis-client.js';
import {
  HARD_MAX_DAILY_USD,
  RedisSpendCapStore,
  SqliteSpendCapStore,
  validateKillSwitchScope,
  type SpendCapStore
} from './spend-caps.js';
import { startRecoverySchedule } from './recovery.js';
import {
  createAccessLogMiddleware,
  recordRequestTelemetry,
  reenterRequestTelemetryMiddleware
} from './access-log.js';
import {
  EMPTY_PUBLIC_BACKUP_STATUS,
  constantTimeSecretEqual,
  createBackupController,
  sanitizeBackupText,
  secretEnvFromConfig,
  type BackupControllerOverrides
} from './backup.js';

export interface RouterOverrides {
  billingLedger?: BillingLedger;
  // single-adapter override, wrapped in a registry; test doubles may be partial
  adapter?: Partial<SettlementAdapter> & { name: string; minSats: number };
  breezSpark?: BreezSparkSettlementAdapter | null;
  breezDisconnectTimeoutMs?: number;
  registry?: AdapterRegistry;
  fetchImpl?: typeof fetch;
  btcUsd?: () => Promise<number>;
  redeemTimeoutMs?: number;
  failoverBudgetMs?: number;
  trialStripeImpl?: TrialSetupIntentStripeLike;
  stripeBillingImpl?: StripeBillingLike;
  x402Facilitator?: X402FacilitatorClient;
  zapriteClient?: ZapriteClient;
  backup?: BackupControllerOverrides;
  nowMs?: () => number;
  spendCapStore?: SpendCapStore;
  redisClient?: RedisClient;
  catalogRateLimit?: { maxRequests: number; windowMs: number; maxBuckets?: number };
  receiptKeysRateLimit?: { maxRequests: number; windowMs: number; maxBuckets?: number };
  deviceStartRateLimit?: { maxRequests: number; windowMs: number; maxBuckets?: number };
  devicePollRateLimit?: { maxRequests: number; windowMs: number; maxBuckets?: number };
  x402TopupRateLimit?: X402TopupRateLimitConfig;
  zapriteTopupRateLimit?: ZapriteRateLimitConfig;
  zapriteWebhookRateLimit?: ZapriteRateLimitConfig;
  restV1RateLimit?: RestV1RateLimitConfig;
  accountCreateRateLimit?: RestV1RateLimitConfig;
  betaRedeemRateLimit?: BetaRateLimitConfig;
  idempotencyInFlightLeaseMs?: number;
  mcpRateLimit?: RestV1RateLimitConfig;
  mcpDiscoverTimeoutMs?: number;
  vendorRegistry?: VendorRegistry;
  resolveDns?: ResolveDnsFn;
  signerProvider?: SignerProvider;
  tempoClient?: TempoClientInput;
  accessLogEnabled?: boolean;
  accessLogSink?: (line: string) => void;
}

function isPrivateOrLoopbackIp(rawIp: string | undefined): boolean {
  if (!rawIp || typeof rawIp !== 'string') return false;
  const trimmed = rawIp.trim().toLowerCase();
  if (!trimmed) return false;
  if (trimmed === '::1') return true;
  if (/^f[cd][0-9a-f]{0,2}:/i.test(trimmed)) return true; // IPv6 ULA fc00::/7
  if (/^fe[89ab][0-9a-f]:/i.test(trimmed)) return true; // IPv6 link-local fe80::/10
  const ipv4 = trimmed.startsWith('::ffff:') ? trimmed.slice('::ffff:'.length) : trimmed;
  if (/^127\./.test(ipv4)) return true;
  if (/^10\./.test(ipv4)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ipv4)) return true;
  if (/^192\.168\./.test(ipv4)) return true;
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ipv4)) return true; // CGNAT 100.64.0.0/10
  return false;
}

function extractProofClientIp(req: Request): string {
  const remoteAddr = req.socket?.remoteAddress || 'unknown';
  if (isPrivateOrLoopbackIp(remoteAddr)) {
    const xff = req.headers['x-forwarded-for'];
    const raw = Array.isArray(xff) ? xff.join(',') : typeof xff === 'string' ? xff : '';
    if (raw.trim().length > 0) {
      const parts = raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (parts.length > 0) {
        return parts[parts.length - 1].toLowerCase().slice(0, 128);
      }
    }
  }
  return remoteAddr.toLowerCase().slice(0, 128);
}

function registryFor(
  config: RouterConfig,
  overrides: RouterOverrides,
  breezSpark: BreezSparkSettlementAdapter | null
): AdapterRegistry {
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
      ...(a.quoteFeeSats ? { quoteFeeSats: a.quoteFeeSats } : {}),
      payInvoice: a.payInvoice ?? fallbackPayInvoice,
      pay: a.pay ?? ((req, opts) => (a.payInvoice ?? fallbackPayInvoice)(req.raw, opts))
    };
    const registry = createAdapterRegistry({ pinned: normalized.name });
    registry.register(normalized);
    return registry;
  }
  const signerProvider = overrides.signerProvider ?? createPrivySignerProvider(config.privy);
  const hasConfiguredSigner =
    overrides.signerProvider !== undefined ||
    signerProvider.isConfigured('base') ||
    signerProvider.isConfigured('tempo');
  return buildRegistry({
    settlementAdapter: config.settlementAdapter,
    breez: config.breez,
    breezSpark,
    ...(hasConfiguredSigner ? { signerProvider } : {}),
    tempoRpcUrl: config.tempoRpcUrl,
    tempoClient: overrides.tempoClient,
    vendorKeys: config.vendorKeys
  });
}

export function buildServer(deps: InvokeDeps): McpServer {
  const server = new McpServer({ name: '402index-router', version: '0.2.0' });
  registerMetaRouterTools(server, deps);
  return server;
}

export function createRouterApp(
  config: RouterConfig = loadConfig(),
  overrides: RouterOverrides = {}
): {
  app: Express;
  shutdown: () => Promise<void>;
  routerDb: Database;
  spendCapStore: SpendCapStore;
  billingLedger: BillingLedger;
  stripePlans: StripePlansService;
  receiptStore: ReceiptStore | null;
} {
  assertStripeBootSafety(config);
  assertX402TopupBootSafety(config);
  assertZapriteBootSafety(config);
  const routerDb = openRouterDb(config.dataDir);
  const currentNowMs = () => (overrides.nowMs ? overrides.nowMs() : Date.now());
  const billingLedger =
    overrides.billingLedger ??
    createBillingLedger(routerDb, {
      trialDailyCogsCapMicros: config.trialDailyCogsCapMicros
    });
  if (
    overrides.billingLedger ||
    routerDb.prepare("SELECT 1 FROM billing_reservations WHERE status = 'pending' LIMIT 1").get()
  ) {
    billingLedger.reapExpiredReservations(currentNowMs());
  }
  const consoleOrigin = new URL(config.consolePublicUrl).origin;
  const receiptStore: ReceiptStore | null = config.receiptsEnabled
    ? createReceiptStore(routerDb, {
        signingKey: config.receiptSigningKey,
        keysUrl: `${consoleOrigin}/.well-known/402index-receipt-keys.json`
      })
    : null;
  const spendCapStoreConfig = {
    maxDailyRefundCount: config.maxDailyRefundCount,
    maxDailyRefundUsd: config.maxDailyRefundUsd,
    reservationTtlMs: config.reservationTtlMs
  };
  const spendCapStore: SpendCapStore =
    overrides.spendCapStore ??
    (overrides.redisClient
      ? new RedisSpendCapStore(overrides.redisClient, spendCapStoreConfig)
      : config.redisUrl
        ? new RedisSpendCapStore(createRedisClient(config.redisUrl), spendCapStoreConfig)
        : new SqliteSpendCapStore(routerDb, spendCapStoreConfig));

  const vendorRegistry =
    overrides.vendorRegistry ??
    (() => {
      const reg = createDefaultZeroCogsRegistry(
        config.zeroCogsKeys ?? { openMeteoCommercialApiKey: config.openMeteoCommercialApiKey }
      );
      registerPaidGreenWrappers(reg, {
        vendorKeys: config.vendorKeys,
        privacyTenantSalt: config.privacyTenantSalt,
        doclingBaseUrl: config.doclingBaseUrl
      });
      return reg;
    })();

  const stripePlans = createStripePlansService(routerDb, {
    config,
    billingLedger,
    spendCapStore,
    stripeImpl: overrides.stripeBillingImpl,
    nowMs: overrides.nowMs
  });
  const zapriteService = createZapriteService(routerDb, {
    config,
    billingLedger,
    spendCapStore,
    stripePlans,
    zapriteClient: overrides.zapriteClient,
    fetchImpl: overrides.fetchImpl,
    resolveDns: overrides.resolveDns,
    nowMs: overrides.nowMs
  });
  const overageRetryScheduler =
    isStripeBillingActive(config) &&
    config.stripePriceOverage.length > 0 &&
    config.stripeOverageRetryIntervalMs > 0
      ? stripePlans.startOverageRetryScheduler(config.stripeOverageRetryIntervalMs)
      : null;

  const breezSpark: BreezSparkSettlementAdapter | null =
    overrides.breezSpark !== undefined
      ? overrides.breezSpark
      : !overrides.registry &&
          !overrides.adapter &&
          config.settlementAdapter !== 'mock' &&
          config.breez.configured
        ? createBreezSparkSettlement({
            apiKey: config.breez.apiKey,
            mnemonic: config.breez.mnemonic,
            storageDir: config.breez.storageDir,
            maxFeeSats: config.breez.maxFeeSats,
            maxFeeBps: config.breez.maxFeeBps,
            nowMs: overrides.nowMs
          })
        : null;

  const deps: InvokeDeps = {
    config,
    routerDb,
    spendCapStore,
    billingLedger,
    stripePlans,
    guards: createGuards(routerDb, { maxSatsPerJob: config.maxSatsPerJob, maxTotalSats: config.maxTotalSats }),
    ledger: createLedger(routerDb, { receiptStore }),
    credentials: createCredentials(routerDb),
    registry: registryFor(config, overrides, breezSpark),
    routes: buildRoutes(config.routeOrder, {
      vendorRegistry,
      vendorKeys: config.vendorKeys,
      privacyTenantSalt: config.privacyTenantSalt,
      privacyTenantEpoch: config.privacyTenantEpoch,
      openMeteoCommercialApiKey: config.openMeteoCommercialApiKey,
      zeroCogsKeys: config.zeroCogsKeys,
      fetchImpl: overrides.fetchImpl,
      resolveDns: overrides.resolveDns,
      nowMs: overrides.nowMs
    }),
    fetchImpl: overrides.fetchImpl ?? fetch,
    btcUsd: overrides.btcUsd ?? (() => btcUsdRate()),
    redeemTimeoutMs: overrides.redeemTimeoutMs,
    failoverBudgetMs: overrides.failoverBudgetMs,
    nowMs: overrides.nowMs,
    resolveDns: overrides.resolveDns
  };
  const saasResellerRoute =
    deps.routes.find((r) => r.name === 'saas-reseller') ??
    createSaasResellerRoute({
      registry: vendorRegistry,
      vendorKeys: config.vendorKeys,
      privacyTenantSalt: config.privacyTenantSalt,
      privacyTenantEpoch: config.privacyTenantEpoch,
      openMeteoCommercialApiKey: config.openMeteoCommercialApiKey,
      zeroCogsKeys: config.zeroCogsKeys,
      fetchImpl: overrides.fetchImpl,
      resolveDns: overrides.resolveDns,
      nowMs: overrides.nowMs
    });
  deps.vendorRegistry = vendorRegistry;
  deps.saasResellerRoute = saasResellerRoute;
  deps.receiptStore = receiptStore;
  deps.mcpDiscoverTimeoutMs = overrides.mcpDiscoverTimeoutMs ?? config.mcpDiscoverTimeoutMs;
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

  // Outer Express app mounts /webhooks/stripe (raw body) and /internal/* ahead of
  // createMcpExpressApp's express.json() and hostHeaderValidation middleware.
  const app = express();
  const effectiveAccessLogEnabled = overrides.accessLogEnabled ?? config.accessLogEnabled;

  app.use(
    createStripeWebhooksRouter({
      db: routerDb,
      config,
      billingLedger,
      spendCapStore,
      stripePlans,
      nowMs: overrides.nowMs
    })
  );

  if (effectiveAccessLogEnabled) {
    app.use(
      createAccessLogMiddleware({
        config,
        sink: overrides.accessLogSink,
        nowMs: overrides.nowMs
      })
    );
  }

  app.use(
    '/webhooks/zaprite',
    createZapriteWebhooksRouter({
      config,
      zapriteService,
      rateLimit: overrides.zapriteWebhookRateLimit,
      nowMs: overrides.nowMs
    })
  );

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

  const backupSecretEnv = secretEnvFromConfig(config);

  const requireInternalControlAuth = (req: Request, res: Response, next: NextFunction): void => {
    res.setHeader('Cache-Control', 'no-store');
    const adminSecret = config.adminSecret.trim();
    const internalSecret = config.internalSecret.trim();
    if (adminSecret.length === 0 && internalSecret.length === 0) {
      res.status(503).json({ ok: false, error: 'Internal control endpoints not configured' });
      return;
    }
    const authHeader = req.headers.authorization;
    const bearerMatch = typeof authHeader === 'string' ? /^Bearer\s+(.+)$/i.exec(authHeader.trim()) : null;
    const candidate = bearerMatch ? bearerMatch[1].trim() : '';
    const authed =
      candidate.length > 0 &&
      ((adminSecret.length > 0 && constantTimeSecretEqual(candidate, adminSecret)) ||
        (internalSecret.length > 0 && constantTimeSecretEqual(candidate, internalSecret)));
    if (!authed) {
      res.status(401).json({ ok: false, error: 'Unauthorized' });
      return;
    }
    next();
  };

  const internalJsonParser = express.json({ limit: '16kb' });
  const internalJsonErrorHandler = (err: unknown, _req: Request, res: Response, next: NextFunction): void => {
    if (!err) {
      next();
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    const e = err as { type?: string; status?: number; message?: string };
    if (e?.type === 'entity.too.large' || e?.status === 413) {
      res.status(413).json({ ok: false, error: 'Request body too large' });
      return;
    }
    if (err instanceof SyntaxError || e?.type === 'entity.parse.failed' || e?.status === 400) {
      res.status(400).json({ ok: false, error: 'Invalid JSON body' });
      return;
    }
    const msg = sanitizeBackupText(e?.message || String(err), backupSecretEnv);
    res.status(500).json({ ok: false, error: msg });
  };

  const hasInvalidQueryParams = (req: Request): boolean => {
    const qIdx = req.originalUrl.indexOf('?');
    if (qIdx !== -1) {
      const rawQuery = req.originalUrl.slice(qIdx + 1);
      const seen = new Set<string>();
      for (const [k] of new URLSearchParams(rawQuery)) {
        if (k.includes('[') || k.includes(']') || seen.has(k)) return true;
        seen.add(k);
      }
    }
    for (const [k, v] of Object.entries(req.query)) {
      if (k.includes('[') || k.includes(']') || typeof v !== 'string') return true;
    }
    return false;
  };

  const VK_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
  const HEX64_RE = /^[0-9a-f]{64}$/i;

  app.get('/internal/kill-switch', requireInternalControlAuth, async (req, res) => {
    try {
      if (hasInvalidQueryParams(req)) {
        res.status(400).json({ ok: false, error: 'Invalid query parameter' });
        return;
      }
      let includeInactive = false;
      if (req.query.include_inactive !== undefined) {
        if (req.query.include_inactive === 'true') includeInactive = true;
        else if (req.query.include_inactive === 'false') includeInactive = false;
        else {
          res.status(400).json({ ok: false, error: 'Invalid include_inactive parameter' });
          return;
        }
      }
      const killSwitches = await spendCapStore.listKillSwitches({ includeInactive });
      res.json({ ok: true, kill_switches: killSwitches });
    } catch (err) {
      if (res.headersSent || res.writableEnded) return;
      res.status(500).json({ ok: false, error: sanitizeBackupText((err as Error)?.message || String(err), backupSecretEnv) });
    }
  });

  app.post('/internal/kill-switch', requireInternalControlAuth, internalJsonParser, internalJsonErrorHandler, async (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown> | null;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ ok: false, error: 'Request body must be a JSON object' });
        return;
      }
      let scope: string;
      try {
        scope = validateKillSwitchScope(body.scope);
      } catch (err) {
        res.status(400).json({ ok: false, error: (err as Error).message });
        return;
      }
      if (typeof body.active !== 'boolean') {
        res.status(400).json({ ok: false, error: 'active must be a boolean' });
        return;
      }
      if (body.reason !== undefined && body.reason !== null && (typeof body.reason !== 'string' || body.reason.length > 500)) {
        res.status(400).json({ ok: false, error: 'reason must be a string <= 500 chars' });
        return;
      }
      if (body.actor !== undefined && body.actor !== null && (typeof body.actor !== 'string' || body.actor.length > 128)) {
        res.status(400).json({ ok: false, error: 'actor must be a string <= 128 chars' });
        return;
      }
      const record = await spendCapStore.setKillSwitch({
        scope,
        active: body.active,
        reason: typeof body.reason === 'string' ? body.reason : null,
        actor: typeof body.actor === 'string' ? body.actor : null,
        nowMs: currentNowMs()
      });
      res.json({ ok: true, kill_switch: record });
    } catch (err) {
      if (res.headersSent || res.writableEnded) return;
      res.status(500).json({ ok: false, error: sanitizeBackupText((err as Error)?.message || String(err), backupSecretEnv) });
    }
  });

  app.get('/internal/spend-caps', requireInternalControlAuth, async (req, res) => {
    try {
      if (hasInvalidQueryParams(req)) {
        res.status(400).json({ ok: false, error: 'Invalid query parameter' });
        return;
      }
      let principal: string | undefined;
      if (req.query.principal !== undefined) {
        const raw = req.query.principal as string;
        if (raw.trim().length === 0 || raw.trim() !== raw || raw.length > 256) {
          res.status(400).json({ ok: false, error: 'Invalid principal parameter' });
          return;
        }
        principal = raw;
      }
      let vkId: string | undefined;
      if (req.query.vk_id !== undefined) {
        const raw = req.query.vk_id as string;
        if (!VK_ID_RE.test(raw) || raw.startsWith('402r_')) {
          res.status(400).json({ ok: false, error: 'Invalid vk_id parameter' });
          return;
        }
        vkId = raw;
      }
      let limit = 50;
      if (req.query.limit !== undefined) {
        const raw = req.query.limit as string;
        if (!/^\d+$/.test(raw)) {
          res.status(400).json({ ok: false, error: 'Invalid limit parameter' });
          return;
        }
        const parsed = Number(raw);
        if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 200) {
          res.status(400).json({ ok: false, error: 'limit must be between 1 and 200' });
          return;
        }
        limit = parsed;
      }
      const summary = await spendCapStore.getSpendSummary({
        principal,
        vkId,
        nowMs: currentNowMs(),
        limit
      });
      res.json({
        ok: true,
        hard_max_daily_usd: HARD_MAX_DAILY_USD,
        config: {
          max_daily_refund_count: config.maxDailyRefundCount,
          max_daily_refund_usd: config.maxDailyRefundUsd,
          reservation_ttl_ms: config.reservationTtlMs,
          backend: summary.backend
        },
        as_of_ms: summary.as_of_ms,
        ...(summary.principal_summary ? { principal_summary: summary.principal_summary } : {}),
        ...(summary.vk_summary ? { vk_summary: summary.vk_summary } : {}),
        ...(summary.totals ? { totals: summary.totals } : {}),
        ...(summary.principals ? { principals: summary.principals } : {}),
        active_kill_switches: summary.active_kill_switches
      });
    } catch (err) {
      if (res.headersSent || res.writableEnded) return;
      res.status(500).json({ ok: false, error: sanitizeBackupText((err as Error)?.message || String(err), backupSecretEnv) });
    }
  });

  app.post('/internal/tokens/revoke', requireInternalControlAuth, internalJsonParser, internalJsonErrorHandler, async (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown> | null;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ ok: false, error: 'Request body must be a JSON object' });
        return;
      }
      const hasVk = body.vk_id !== undefined && body.vk_id !== null;
      const hasHash = body.token_hash !== undefined && body.token_hash !== null;
      if (hasVk === hasHash) {
        res.status(400).json({ ok: false, error: 'Exactly one of vk_id or token_hash is required' });
        return;
      }
      let scopedPrincipal: string | null = null;
      if (body.principal !== undefined && body.principal !== null) {
        if (
          typeof body.principal !== 'string' ||
          body.principal.trim().length === 0 ||
          body.principal.trim() !== body.principal ||
          body.principal.length > 256
        ) {
          res.status(400).json({ ok: false, error: 'Invalid principal' });
          return;
        }
        scopedPrincipal = body.principal;
      }
      if (hasVk) {
        if (typeof body.vk_id !== 'string' || !VK_ID_RE.test(body.vk_id) || body.vk_id.startsWith('402r_')) {
          res.status(400).json({ ok: false, error: 'Invalid vk_id' });
          return;
        }
        if (scopedPrincipal !== null) {
          const revoked = revokeVerificationKeyForPrincipal(routerDb, body.vk_id, scopedPrincipal);
          if (!revoked) {
            res.status(404).json({
              ok: false,
              target: 'vk_id',
              id: body.vk_id,
              revoked: false,
              error: 'Verification key not found for principal or already revoked'
            });
            return;
          }
          res.json({ ok: true, target: 'vk_id', id: body.vk_id, revoked: true });
          return;
        }
        const revoked = revokeVerificationKey(routerDb, body.vk_id);
        res.json({ ok: true, target: 'vk_id', id: body.vk_id, revoked });
        return;
      }
      if (typeof body.token_hash !== 'string' || !HEX64_RE.test(body.token_hash)) {
        res.status(400).json({ ok: false, error: 'token_hash must be a 64-character hex string' });
        return;
      }
      const normalizedHash = body.token_hash.toLowerCase();
      if (scopedPrincipal !== null) {
        const resUpdate = routerDb
          .prepare(
            "UPDATE tokens SET revoked_at = datetime('now') WHERE token_hash = ? AND principal = ? AND revoked_at IS NULL"
          )
          .run(normalizedHash, scopedPrincipal);
        if (resUpdate.changes === 0) {
          res.status(404).json({
            ok: false,
            target: 'token_hash',
            id: `${normalizedHash.slice(0, 8)}...`,
            revoked: false,
            error: 'Token not found for principal or already revoked'
          });
          return;
        }
        res.json({ ok: true, target: 'token_hash', id: `${normalizedHash.slice(0, 8)}...`, revoked: true });
        return;
      }
      const revoked = revokeTokenByHash(routerDb, normalizedHash);
      res.json({ ok: true, target: 'token_hash', id: `${normalizedHash.slice(0, 8)}...`, revoked });
    } catch (err) {
      if (res.headersSent || res.writableEnded) return;
      res.status(500).json({ ok: false, error: sanitizeBackupText((err as Error)?.message || String(err), backupSecretEnv) });
    }
  });

  app.get('/internal/receipts/root', requireInternalControlAuth, (req, res) => {
    try {
      if (hasInvalidQueryParams(req)) {
        res.status(400).json({ ok: false, error: 'Invalid query parameter' });
        return;
      }
      if (!receiptStore) {
        res.json({
          ok: true,
          enabled: false,
          count: 0,
          latest_seq: null,
          tree_root: null,
          public_key_id: null,
          recent_receipts: []
        });
        return;
      }
      const summary = receiptStore.getRootSummary(20);
      res.json({
        ok: true,
        enabled: true,
        ...summary
      });
    } catch (err) {
      if (res.headersSent || res.writableEnded) return;
      res.status(500).json({ ok: false, error: sanitizeBackupText((err as Error)?.message || String(err), backupSecretEnv) });
    }
  });

  const trialFaucet = createTrialFaucet(routerDb, {
    billingLedger,
    stripeLiveBillingEnabled: config.stripeLiveBillingEnabled,
    stripeSecretKey: config.stripeSecretKey,
    stripeImpl: overrides.trialStripeImpl,
    trialDailyCogsCapUsd: config.trialDailyCogsCapUsd,
    trialDedupPepper: config.trialDedupPepper,
    nowMs: overrides.nowMs
  });

  const accountsService = createAccountsService(routerDb, {
    encryptionKeyHex: config.stateKeyHex,
    consolePublicUrl: config.consolePublicUrl,
    billingLedger,
    trialFaucet,
    trialDedupPepper: config.trialDedupPepper,
    stripeLiveBillingEnabled: config.stripeLiveBillingEnabled,
    defaultPrivacyTier: config.defaultPrivacyTier,
    nowMs: overrides.nowMs
  });

  const betaRedeemService = createBetaRedeemService({
    db: routerDb,
    config,
    billingLedger,
    nowMs: overrides.nowMs
  });

  const handleAccountsError = (res: Response, err: unknown): void => {
    if (res.headersSent || res.writableEnded) return;
    if (err instanceof AccountsError) {
      if (err.retryAfterSec !== undefined) {
        res.setHeader('Retry-After', String(err.retryAfterSec));
      }
      res.status(err.status).json({ ok: false, code: err.code, error: err.message });
      return;
    }
    res.status(500).json({
      ok: false,
      error: sanitizeBackupText((err as Error)?.message || String(err), backupSecretEnv)
    });
  };

  app.post('/internal/beta/invites', requireInternalControlAuth, internalJsonParser, internalJsonErrorHandler, (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : {};
      const result = betaRedeemService.mintInvites({
        count: body.count,
        credit_micros: body.credit_micros,
        max_price_micros: body.max_price_micros,
        excluded_host: body.excluded_host,
        expires_in_days: body.expires_in_days,
        expires_at_ms: body.expires_at_ms
      });
      if (!result.ok) {
        res.status(result.status).json({ ok: false, code: result.code, error: result.error });
        return;
      }
      res.status(201).json(result);
    } catch (err) {
      handleAccountsError(res, err);
    }
  });

  app.post('/internal/beta/redeem', requireInternalControlAuth, internalJsonParser, internalJsonErrorHandler, (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const body = req.body as Record<string, unknown> | null;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ ok: false, code: 'INVALID_INPUT', error: 'Request body must be a JSON object' });
        return;
      }
      const result = betaRedeemService.redeemInviteCode({
        code: body.code,
        createSession: Boolean(body.create_session)
      });
      if (!result.ok) {
        res.status(result.status).json({ ok: false, code: result.code, error: result.error });
        return;
      }
      res.status(result.status).json(result);
    } catch (err) {
      handleAccountsError(res, err);
    }
  });

  app.post('/internal/beta/redeem-domain', requireInternalControlAuth, internalJsonParser, internalJsonErrorHandler, (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const body = req.body as Record<string, unknown> | null;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ ok: false, code: 'INVALID_INPUT', error: 'Request body must be a JSON object' });
        return;
      }
      const result = betaRedeemService.redeemProviderDomain({
        domain: body.domain,
        createSession: Boolean(body.create_session)
      });
      if (!result.ok) {
        res.status(result.status).json({ ok: false, code: result.code, error: result.error });
        return;
      }
      res.status(result.status).json(result);
    } catch (err) {
      handleAccountsError(res, err);
    }
  });

  app.post('/internal/accounts/create', requireInternalControlAuth, internalJsonParser, internalJsonErrorHandler, (_req: Request, res: Response) => {
    try {
      const result = accountsService.createAnonymousAccount({ createSession: true });
      res.json({ ok: true, ...result });
    } catch (err) {
      handleAccountsError(res, err);
    }
  });

  app.post('/internal/accounts/auth/token', requireInternalControlAuth, internalJsonParser, internalJsonErrorHandler, (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown> | null;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ ok: false, error: 'Request body must be a JSON object' });
        return;
      }
      const rawToken = body.account_token ?? body.token;
      const result = accountsService.loginWithAccountToken(rawToken);
      res.json({ ok: true, ...result });
    } catch (err) {
      handleAccountsError(res, err);
    }
  });

  app.post('/internal/accounts/trial/github', requireInternalControlAuth, internalJsonParser, internalJsonErrorHandler, (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown> | null;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ ok: false, error: 'Request body must be a JSON object' });
        return;
      }
      const result = accountsService.claimEphemeralGithubTrial(body);
      if (!result.ok) {
        res.status(result.status).json({
          ok: false,
          code: result.code,
          error: result.error
        });
        return;
      }
      res.json(result);
    } catch (err) {
      handleAccountsError(res, err);
    }
  });

  app.post('/internal/accounts/:accountId/trial/claim', requireInternalControlAuth, internalJsonParser, internalJsonErrorHandler, async (req: Request, res: Response) => {
    try {
      const accountId = assertValidAccountId(String(req.params.accountId));
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : {};
      const result = await trialFaucet.claimTrial(accountId, {
        method: body.method,
        setup_intent_id: body.setup_intent_id
      });
      if (!result.ok) {
        res.status(result.status).json({
          ok: false,
          code: result.code,
          error: result.error
        });
        return;
      }
      const account = accountsService.getAccountById(accountId);
      res.json({
        ok: true,
        granted: result.granted,
        idempotent: result.idempotent,
        grant: result.grant,
        balance: result.balance,
        ...(account ? { account } : {})
      });
    } catch (err) {
      handleAccountsError(res, err);
    }
  });

  const handleStripeBillingError = (res: Response, err: unknown): void => {
    if (res.headersSent || res.writableEnded) return;
    if (err instanceof StripeBillingError) {
      res.status(err.status).json({ ok: false, code: err.code, error: err.message });
      return;
    }
    handleAccountsError(res, err);
  };

  app.post(
    '/internal/accounts/:accountId/billing/checkout',
    requireInternalControlAuth,
    internalJsonParser,
    internalJsonErrorHandler,
    async (req: Request, res: Response) => {
      try {
        const accountId = assertValidAccountId(String(req.params.accountId));
        const body =
          req.body && typeof req.body === 'object' && !Array.isArray(req.body)
            ? (req.body as Record<string, unknown>)
            : {};
        const result = await stripePlans.createCheckoutSession({
          accountId,
          kind: body.kind,
          itemId: body.item_id
        });
        res.json({ ok: true, ...result });
      } catch (err) {
        handleStripeBillingError(res, err);
      }
    }
  );

  app.post(
    '/internal/accounts/:accountId/billing/portal',
    requireInternalControlAuth,
    internalJsonParser,
    internalJsonErrorHandler,
    async (req: Request, res: Response) => {
      try {
        const accountId = assertValidAccountId(String(req.params.accountId));
        const result = await stripePlans.createPortalSession({ accountId });
        res.json({ ok: true, ...result });
      } catch (err) {
        handleStripeBillingError(res, err);
      }
    }
  );

  const handleZapriteInternalError = (res: Response, err: unknown): void => {
    if (res.headersSent || res.writableEnded) return;
    if (err instanceof ZapriteBillingError) {
      res.status(err.status).json({
        ok: false,
        code: err.code,
        error: err.code,
        detail: sanitizeBackupText(err.message, backupSecretEnv)
      });
      return;
    }
    handleAccountsError(res, err);
  };

  app.post(
    '/internal/accounts/:accountId/billing/zaprite/order',
    requireInternalControlAuth,
    internalJsonParser,
    internalJsonErrorHandler,
    async (req: Request, res: Response) => {
      try {
        if (config.zapriteTopupEnabled !== true) {
          res.status(403).json({ ok: false, error: 'FEATURE_DISABLED' });
          return;
        }
        const accountId = assertValidAccountId(String(req.params.accountId));
        const killStatus = await spendCapStore.isKilled({ principal: accountId, vkId: null });
        if (killStatus.killed) {
          res.status(403).json({ ok: false, error: 'ACCOUNT_KILLED' });
          return;
        }
        const rawIdem = req.headers['idempotency-key'];
        if (Array.isArray(rawIdem)) {
          res.status(400).json({ ok: false, error: 'INVALID_IDEMPOTENCY_KEY' });
          return;
        }
        const result = await zapriteService.createTopupOrder({
          accountId,
          body: req.body,
          idempotencyKey: rawIdem
        });
        if (result.replayed) {
          res.setHeader('Idempotency-Replayed', 'true');
          res.status(200).json({ ok: true, ...result.order, replayed: true });
          return;
        }
        res.status(201).json({
          ok: true,
          ...result.order,
          ...(result.quote !== undefined ? { quote: result.quote } : {}),
          replayed: false
        });
      } catch (err) {
        handleZapriteInternalError(res, err);
      }
    }
  );

  app.get(
    '/internal/accounts/:accountId/billing/zaprite/orders/:orderId',
    requireInternalControlAuth,
    async (req: Request, res: Response) => {
      try {
        if (config.zapriteTopupEnabled !== true) {
          res.status(403).json({ ok: false, error: 'FEATURE_DISABLED' });
          return;
        }
        const accountId = assertValidAccountId(String(req.params.accountId));
        const result = await zapriteService.getTopupOrder({
          accountId,
          orderId: String(req.params.orderId ?? ''),
          bypassCooldown: false
        });
        if (!result) {
          res.status(404).json({ ok: false, error: 'ORDER_NOT_FOUND' });
          return;
        }
        res.status(200).json({
          ok: true,
          ...result.order,
          balance: result.balance
        });
      } catch (err) {
        handleZapriteInternalError(res, err);
      }
    }
  );

  app.get('/internal/accounts/:accountId', requireInternalControlAuth, async (req: Request, res: Response) => {
    try {
      if (hasInvalidQueryParams(req)) {
        res.status(400).json({ ok: false, error: 'Invalid query parameter' });
        return;
      }
      let historyLimit = 50;
      if (req.query.history_limit !== undefined) {
        const raw = req.query.history_limit as string;
        if (!/^\d+$/.test(raw)) {
          res.status(400).json({ ok: false, error: 'Invalid history_limit parameter' });
          return;
        }
        historyLimit = Math.min(200, Math.max(1, Number(raw)));
      }
      const accountId = String(req.params.accountId);
      const data = accountsService.getAccountDashboard(accountId, historyLimit);
      const billing = await stripePlans.getAccountBillingSummary(accountId);
      res.json({ ok: true, ...data, billing });
    } catch (err) {
      handleAccountsError(res, err);
    }
  });

  app.get('/internal/accounts/:accountId/keys', requireInternalControlAuth, (req: Request, res: Response) => {
    try {
      const keys = accountsService.listKeys(String(req.params.accountId));
      res.json({ ok: true, keys });
    } catch (err) {
      handleAccountsError(res, err);
    }
  });

  app.post('/internal/accounts/:accountId/keys', requireInternalControlAuth, internalJsonParser, internalJsonErrorHandler, (req: Request, res: Response) => {
    try {
      const body = (req.body && typeof req.body === 'object' && !Array.isArray(req.body))
        ? (req.body as Record<string, unknown>)
        : {};
      const issued = accountsService.mintKey(String(req.params.accountId), {
        max_usd_per_run: body.max_usd_per_run,
        max_usd_daily: body.max_usd_daily,
        expires_at: body.expires_at,
        allowed_capabilities: body.allowed_capabilities,
        allowed_tiers: body.allowed_tiers,
        privacy_tier: body.privacy_tier
      });
      res.json({ ok: true, ...issued });
    } catch (err) {
      handleAccountsError(res, err);
    }
  });

  app.post('/internal/accounts/:accountId/keys/attenuate', requireInternalControlAuth, internalJsonParser, internalJsonErrorHandler, (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown> | null;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ ok: false, error: 'Request body must be a JSON object' });
        return;
      }
      const result = accountsService.attenuateKey(String(req.params.accountId), {
        token: body.token,
        max_usd_per_run: body.max_usd_per_run,
        max_usd_daily: body.max_usd_daily,
        expires_at: body.expires_at,
        allowed_capabilities: body.allowed_capabilities,
        allowed_tiers: body.allowed_tiers,
        privacy_tier: body.privacy_tier
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      handleAccountsError(res, err);
    }
  });

  app.post('/internal/accounts/:accountId/keys/:vkId/rotate', requireInternalControlAuth, (req: Request, res: Response) => {
    try {
      const result = accountsService.rotateKey(String(req.params.accountId), String(req.params.vkId));
      res.json({ ok: true, ...result });
    } catch (err) {
      handleAccountsError(res, err);
    }
  });

  app.post('/internal/accounts/:accountId/keys/:vkId/revoke', requireInternalControlAuth, (req: Request, res: Response) => {
    try {
      const result = accountsService.revokeKey(String(req.params.accountId), String(req.params.vkId));
      res.json({ ok: true, ...result });
    } catch (err) {
      handleAccountsError(res, err);
    }
  });

  app.get('/internal/accounts/:accountId/history', requireInternalControlAuth, (req: Request, res: Response) => {
    try {
      if (hasInvalidQueryParams(req)) {
        res.status(400).json({ ok: false, error: 'Invalid query parameter' });
        return;
      }
      let limit = 50;
      if (req.query.limit !== undefined) {
        const raw = req.query.limit as string;
        if (!/^\d+$/.test(raw)) {
          res.status(400).json({ ok: false, error: 'Invalid limit parameter' });
          return;
        }
        limit = Math.min(200, Math.max(1, Number(raw)));
      }
      const history = accountsService.getAccountHistory(String(req.params.accountId), limit);
      res.json({ ok: true, history });
    } catch (err) {
      handleAccountsError(res, err);
    }
  });

  app.post('/internal/sessions', requireInternalControlAuth, internalJsonParser, internalJsonErrorHandler, (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown> | null;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ ok: false, error: 'Request body must be a JSON object' });
        return;
      }
      const result = accountsService.createSession(String(body.account_id ?? ''));
      res.json({ ok: true, ...result });
    } catch (err) {
      handleAccountsError(res, err);
    }
  });

  app.post('/internal/sessions/resolve', requireInternalControlAuth, internalJsonParser, internalJsonErrorHandler, (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown> | null;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ ok: false, error: 'Request body must be a JSON object' });
        return;
      }
      const result = accountsService.resolveSession(body.session_token);
      res.json({ ok: true, ...result });
    } catch (err) {
      handleAccountsError(res, err);
    }
  });

  app.post('/internal/sessions/revoke', requireInternalControlAuth, internalJsonParser, internalJsonErrorHandler, (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown> | null;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ ok: false, error: 'Request body must be a JSON object' });
        return;
      }
      const revoked = accountsService.revokeSession(body.session_token);
      res.json({ ok: true, revoked });
    } catch (err) {
      handleAccountsError(res, err);
    }
  });

  app.post('/internal/auth/device/start', requireInternalControlAuth, internalJsonParser, internalJsonErrorHandler, (_req: Request, res: Response) => {
    try {
      const result = accountsService.startDeviceAuth();
      res.json(result);
    } catch (err) {
      handleAccountsError(res, err);
    }
  });

  app.get('/internal/auth/device/lookup', requireInternalControlAuth, (req: Request, res: Response) => {
    try {
      if (hasInvalidQueryParams(req)) {
        res.status(400).json({ ok: false, error: 'Invalid query parameter' });
        return;
      }
      const device = accountsService.lookupDeviceByUserCode(req.query.user_code);
      if (!device) {
        res.status(404).json({ ok: false, error: 'Device code not found' });
        return;
      }
      res.json({ ok: true, device });
    } catch (err) {
      handleAccountsError(res, err);
    }
  });

  app.post('/internal/auth/device/approve', requireInternalControlAuth, internalJsonParser, internalJsonErrorHandler, (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown> | null;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ ok: false, error: 'Request body must be a JSON object' });
        return;
      }
      const result = accountsService.approveDeviceAuth({
        user_code: body.user_code,
        account_id: body.account_id,
        max_usd_per_run: body.max_usd_per_run,
        max_usd_daily: body.max_usd_daily,
        expires_at: body.expires_at,
        allowed_capabilities: body.allowed_capabilities,
        allowed_tiers: body.allowed_tiers,
        privacy_tier: body.privacy_tier
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      handleAccountsError(res, err);
    }
  });

  app.post('/internal/auth/device/deny', requireInternalControlAuth, internalJsonParser, internalJsonErrorHandler, (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown> | null;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ ok: false, error: 'Request body must be a JSON object' });
        return;
      }
      const result = accountsService.denyDeviceAuth({
        user_code: body.user_code,
        account_id: body.account_id
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      handleAccountsError(res, err);
    }
  });

  app.post('/internal/auth/device/poll', requireInternalControlAuth, internalJsonParser, internalJsonErrorHandler, (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown> | null;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ error: 'invalid_request', error_description: 'Request body must be a JSON object' });
        return;
      }
      const outcome = accountsService.pollDeviceAuth(body.device_code);
      if (!outcome.ok) {
        res.status(400).json({
          error: outcome.error,
          error_description: outcome.error_description,
          ...(outcome.interval !== undefined ? { interval: outcome.interval } : {})
        });
        return;
      }
      res.json(outcome);
    } catch (err) {
      handleAccountsError(res, err);
    }
  });

  // App-wide host validation is the DNS-rebinding/allow-list layer:
  // localhost-only by default, or the ROUTER_ALLOWED_HOSTS hostnames when
  // configured. It covers /health and /setup as well as /mcp. Localhost Origin
  // validation applies only to non-CORS surfaces so /mcp, /v1/*, and
  // /.well-known/* can serve explicit CORS preflights and headers cleanly.
  const mcpApp = express();
  mcpApp.use(express.json());
  if (effectiveAccessLogEnabled) {
    mcpApp.use(reenterRequestTelemetryMiddleware);
  }
  const isLoopbackBind = ['127.0.0.1', 'localhost', '::1'].includes(config.bindHost);
  if (config.allowedHosts.length > 0) {
    mcpApp.use(hostHeaderValidation(config.allowedHosts));
  } else if (isLoopbackBind) {
    mcpApp.use(localhostHostValidation());
  }
  if (isLoopbackBind) {
    const localOriginGuard = localhostOriginValidation();
    mcpApp.use((req: Request, res: Response, next: NextFunction): void => {
      const p = req.path;
      if (
        p === '/mcp' ||
        p.startsWith('/mcp/') ||
        p === '/v1' ||
        p.startsWith('/v1/') ||
        p === '/.well-known' ||
        p.startsWith('/.well-known/')
      ) {
        next();
        return;
      }
      localOriginGuard(req, res, next);
    });
  }
  const mcpWwwAuthenticate = `Bearer resource_metadata="${consoleOrigin}/.well-known/oauth-protected-resource"`;

  const applyApiCorsHeaders = (req: Request, res: Response): void => {
    if (config.corsAllowedOrigins.length === 0) {
      res.setHeader('Access-Control-Allow-Origin', '*');
    } else {
      res.vary('Origin');
      const origin = req.headers.origin;
      if (
        typeof origin === 'string' &&
        origin !== 'null' &&
        config.corsAllowedOrigins.includes(origin)
      ) {
        res.setHeader('Access-Control-Allow-Origin', origin);
      }
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Authorization, Content-Type, MCP-Protocol-Version, MCP-Session-Id, MCP-Method, MCP-Name, Last-Event-ID, Idempotency-Key, PAYMENT-SIGNATURE, X-PAYMENT, X-402-Referer, X-402-Title'
    );
    res.setHeader(
      'Access-Control-Expose-Headers',
      'MCP-Session-Id, MCP-Protocol-Version, WWW-Authenticate, Retry-After, PAYMENT-REQUIRED, PAYMENT-RESPONSE, Idempotency-Replayed'
    );
  };

  const apiCorsMiddleware = (req: Request, res: Response, next: NextFunction): void => {
    applyApiCorsHeaders(req, res);
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Max-Age', '86400');
      res.setHeader('Cache-Control', 'no-store');
      res.status(204).end();
      return;
    }
    next();
  };

  // Express 5-safe prefix CORS middleware ahead of /mcp, /v1/auth/device/*, x402TopupRouter, and restV1Router
  mcpApp.use('/mcp', apiCorsMiddleware);
  mcpApp.use('/v1', apiCorsMiddleware);

  const createFixedWindowRateLimiter = (opts: { maxRequests: number; windowMs: number; maxBuckets?: number }) => {
    const maxBuckets = opts.maxBuckets ?? 10_000;
    const buckets = new Map<string, { count: number; resetAt: number }>();
    return (req: Request, res: Response): boolean => {
      const now = currentNowMs();
      const clientIp = extractProofClientIp(req);
      let bucket = buckets.get(clientIp);
      if (!bucket || now >= bucket.resetAt) {
        if (!bucket && buckets.size >= maxBuckets) {
          for (const [k, b] of buckets) {
            if (now >= b.resetAt) buckets.delete(k);
          }
          if (buckets.size >= maxBuckets) {
            const oldest = buckets.keys().next().value;
            if (oldest !== undefined) buckets.delete(oldest);
          }
        }
        bucket = { count: 1, resetAt: now + opts.windowMs };
        buckets.set(clientIp, bucket);
        return true;
      }
      if (bucket.count >= opts.maxRequests) {
        const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
        res.setHeader('Retry-After', String(retryAfterSec));
        res.setHeader('Cache-Control', 'no-store');
        res.status(429).json({ ok: false, error: 'Too many requests' });
        return false;
      }
      bucket.count += 1;
      return true;
    };
  };

  const checkReceiptKeysRateLimit = createFixedWindowRateLimiter({
    maxRequests: overrides.receiptKeysRateLimit?.maxRequests ?? 120,
    windowMs: overrides.receiptKeysRateLimit?.windowMs ?? 60_000,
    maxBuckets: overrides.receiptKeysRateLimit?.maxBuckets ?? 10_000
  });

  // Express 5-safe RFC 9728 /.well-known metadata + compact JSON 404 sub-router
  const wellKnownRouter = express.Router();
  const prmMetadata = {
    resource: `${consoleOrigin}/mcp`,
    bearer_methods_supported: ['header'],
    resource_documentation: `${consoleOrigin}/api-docs`,
    scopes_supported: ['discover', 'invoke', 'account:read', 'receipts:read']
  };
  wellKnownRouter.use((_req: Request, res: Response, next: NextFunction): void => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    next();
  });
  for (const metaPath of ['/oauth-protected-resource', '/oauth-protected-resource/mcp']) {
    wellKnownRouter.options(metaPath, (_req: Request, res: Response): void => {
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
      res.setHeader('Access-Control-Max-Age', '86400');
      res.setHeader('Cache-Control', 'no-store');
      res.status(204).end();
    });
    wellKnownRouter.get(metaPath, (_req: Request, res: Response): void => {
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.status(200).json(prmMetadata);
    });
  }
  wellKnownRouter.all('/402index-receipt-keys.json', (req: Request, res: Response, next: NextFunction): void => {
    if (req.path !== '/402index-receipt-keys.json' || req.baseUrl !== '/.well-known') {
      next();
      return;
    }
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
      res.setHeader('Access-Control-Max-Age', '86400');
      res.setHeader('Cache-Control', 'no-store');
      res.status(204).end();
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD, OPTIONS');
      res.setHeader('Cache-Control', 'no-store');
      res.status(405).json({ ok: false, error: 'Method Not Allowed' });
      return;
    }
    if (!checkReceiptKeysRateLimit(req, res)) return;
    try {
      const doc = receiptStore ? receiptStore.getKeysDocument() : { keys: [], latest_sth: null };
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
      res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
      res.status(200).json(doc);
    } catch (err) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(500).json({
        ok: false,
        error: sanitizeBackupText((err as Error)?.message || String(err), backupSecretEnv)
      });
    }
  });
  wellKnownRouter.use((_req: Request, res: Response): void => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(404).json({ error: 'Not found' });
  });
  mcpApp.use('/.well-known', wellKnownRouter);

  const nodeHandler = toNodeHandler(handler);
  const mcpRateCfg: RestV1RateLimitConfig = {
    maxRequests: overrides.mcpRateLimit?.maxRequests ?? 120,
    windowMs: overrides.mcpRateLimit?.windowMs ?? 60_000,
    maxBuckets: overrides.mcpRateLimit?.maxBuckets ?? 10_000
  };
  const mcpAuthIpRateCfg: RestV1RateLimitConfig = {
    maxRequests: overrides.mcpRateLimit?.authIpMaxRequests ?? config.authIpRateLimitMax,
    windowMs: mcpRateCfg.windowMs,
    maxBuckets: mcpRateCfg.maxBuckets
  };
  const createBoundedKeyLimiter = (cfg: RestV1RateLimitConfig) => {
    const maxBuckets = cfg.maxBuckets ?? 10_000;
    const buckets = new Map<string, { count: number; resetAt: number }>();
    return {
      peek(key: string, nowMs: number): { allowed: true } | { allowed: false; retryAfterSec: number } {
        const bucket = buckets.get(key);
        if (!bucket || nowMs >= bucket.resetAt) {
          return { allowed: true };
        }
        if (bucket.count >= cfg.maxRequests) {
          const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - nowMs) / 1000));
          return { allowed: false, retryAfterSec };
        }
        return { allowed: true };
      },
      check(key: string, nowMs: number): { allowed: true } | { allowed: false; retryAfterSec: number } {
        let bucket = buckets.get(key);
        if (!bucket || nowMs >= bucket.resetAt) {
          if (!bucket && buckets.size >= maxBuckets) {
            for (const [k, b] of buckets) {
              if (nowMs >= b.resetAt) buckets.delete(k);
            }
            if (buckets.size >= maxBuckets) {
              const oldest = buckets.keys().next().value;
              if (oldest !== undefined) buckets.delete(oldest);
            }
          }
          bucket = { count: 1, resetAt: nowMs + cfg.windowMs };
          buckets.set(key, bucket);
          return { allowed: true };
        }
        if (bucket.count >= cfg.maxRequests) {
          const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - nowMs) / 1000));
          return { allowed: false, retryAfterSec };
        }
        bucket.count += 1;
        return { allowed: true };
      }
    };
  };
  const mcpUnauthIpLimiter = createBoundedKeyLimiter(mcpRateCfg);
  const mcpAuthIpLimiter = createBoundedKeyLimiter(mcpAuthIpRateCfg);
  const mcpKeyLimiter = createBoundedKeyLimiter(mcpRateCfg);
  const mcpAccountLimiter = createBoundedKeyLimiter(mcpRateCfg);
  const stmtGetMcpAccountFrozen = routerDb.prepare(
    'SELECT frozen_at_ms FROM accounts WHERE account_id = ?'
  );

  // express.json() has already drained the stream; hand the parsed body over explicitly.
  // With auth required, the bearer token names the principal (D3) and the
  // AsyncLocalStorage context carries it into the tool handler.
  mcpApp.all('/mcp', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const origWriteHead = res.writeHead.bind(res);
    res.writeHead = ((statusCode: number, ...rest: unknown[]) => {
      const last = rest[rest.length - 1];
      if (last && typeof last === 'object' && !Array.isArray(last)) {
        const hdrs = { ...(last as Record<string, unknown>) };
        for (const k of Object.keys(hdrs)) {
          if (k.toLowerCase() === 'cache-control') delete hdrs[k];
        }
        hdrs['cache-control'] = 'no-store';
        rest[rest.length - 1] = hdrs;
      } else {
        res.setHeader('Cache-Control', 'no-store');
      }
      return (origWriteHead as (...args: unknown[]) => Response)(statusCode, ...rest);
    }) as typeof res.writeHead;
    const nowMs = currentNowMs();
    const clientIp = extractProofClientIp(req);
    const authHeader = req.headers.authorization;
    const hasBearerShape = typeof authHeader === 'string' && /^Bearer\s+\S+/i.test(authHeader.trim());

    if (!hasBearerShape) {
      const unauthRl = mcpUnauthIpLimiter.check(clientIp, nowMs);
      if (!unauthRl.allowed) {
        recordRequestTelemetry({ errorCode: 'RATE_LIMITED' }, res);
        res.setHeader('Retry-After', String(unauthRl.retryAfterSec));
        res.status(429).json({ ok: false, error: 'RATE_LIMITED' });
        return;
      }
      if (config.authMode === 'required') {
        recordRequestTelemetry({ errorCode: 'UNAUTHORIZED' }, res);
        res.setHeader('WWW-Authenticate', mcpWwwAuthenticate);
        res.status(401).json({ error: 'unauthorized: a valid bearer token is required' });
        return;
      }
      nodeHandler(req, res, req.body);
      return;
    }

    const authPeek = mcpAuthIpLimiter.peek(clientIp, nowMs);
    if (!authPeek.allowed) {
      recordRequestTelemetry({ errorCode: 'RATE_LIMITED' }, res);
      res.setHeader('Retry-After', String(authPeek.retryAfterSec));
      res.status(429).json({ ok: false, error: 'RATE_LIMITED' });
      return;
    }

    const rawBearerMatch = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    const rawBearerToken = rawBearerMatch ? rawBearerMatch[1].trim() : '';
    if (rawBearerToken.startsWith('402a_')) {
      const unauthRl = mcpUnauthIpLimiter.check(clientIp, nowMs);
      if (!unauthRl.allowed) {
        recordRequestTelemetry({ errorCode: 'RATE_LIMITED' }, res);
        res.setHeader('Retry-After', String(unauthRl.retryAfterSec));
        res.status(429).json({ ok: false, error: 'RATE_LIMITED' });
        return;
      }
      recordRequestTelemetry({ errorCode: 'UNAUTHORIZED' }, res);
      res.setHeader('WWW-Authenticate', mcpWwwAuthenticate);
      res.status(401).json({ ok: false, error: 'UNAUTHORIZED' });
      return;
    }

    let auth = null;
    try {
      auth = resolveToken(routerDb, authHeader, {
        ...(overrides.nowMs ? { nowMs } : {}),
        encryptionKeyHex: config.stateKeyHex
      });
    } catch {
      auth = null;
    }

    if (!auth) {
      const unauthRl = mcpUnauthIpLimiter.check(clientIp, nowMs);
      if (!unauthRl.allowed) {
        recordRequestTelemetry({ errorCode: 'RATE_LIMITED' }, res);
        res.setHeader('Retry-After', String(unauthRl.retryAfterSec));
        res.status(429).json({ ok: false, error: 'RATE_LIMITED' });
        return;
      }
      if (config.authMode === 'required') {
        recordRequestTelemetry({ errorCode: 'UNAUTHORIZED' }, res);
        res.setHeader('WWW-Authenticate', mcpWwwAuthenticate);
        res.status(401).json({ error: 'unauthorized: a valid bearer token is required' });
        return;
      }
      nodeHandler(req, res, req.body);
      return;
    }

    const authIpRl = mcpAuthIpLimiter.check(clientIp, nowMs);
    if (!authIpRl.allowed) {
      recordRequestTelemetry({ errorCode: 'RATE_LIMITED' }, res);
      res.setHeader('Retry-After', String(authIpRl.retryAfterSec));
      res.status(429).json({ ok: false, error: 'RATE_LIMITED' });
      return;
    }

    const accountRow = stmtGetMcpAccountFrozen.get(auth.principal) as
      | { frozen_at_ms: number | null }
      | undefined;
    if (accountRow && accountRow.frozen_at_ms !== null) {
      recordRequestTelemetry({ errorCode: 'ACCOUNT_FROZEN' }, res);
      res.status(403).json({ ok: false, error: 'ACCOUNT_FROZEN' });
      return;
    }
    const keyBucketId = auth.vkId ?? auth.tokenHash ?? auth.principal;
    const keyRl = mcpKeyLimiter.check(keyBucketId, nowMs);
    if (!keyRl.allowed) {
      recordRequestTelemetry({ errorCode: 'RATE_LIMITED' }, res);
      res.setHeader('Retry-After', String(keyRl.retryAfterSec));
      res.status(429).json({ ok: false, error: 'RATE_LIMITED' });
      return;
    }
    const acctRl = mcpAccountLimiter.check(auth.principal, nowMs);
    if (!acctRl.allowed) {
      recordRequestTelemetry({ errorCode: 'RATE_LIMITED' }, res);
      res.setHeader('Retry-After', String(acctRl.retryAfterSec));
      res.status(429).json({ ok: false, error: 'RATE_LIMITED' });
      return;
    }
    const attribution =
      auth.privacyTier === 'green'
        ? { appReferer: null, appTitle: null }
        : extractAttributionHeaders(req.headers);
    attributionContext.run(attribution, () =>
      authContext.run(auth!, () => nodeHandler(req, res, req.body))
    );
  });

  const backup = createBackupController({
    db: routerDb,
    config,
    dbPath: join(config.dataDir, 'router.db'),
    ...(overrides.backup ?? {})
  });
  backup.start();

  mcpApp.get('/health', (_req, res) => {
    let backupStatus = { ...EMPTY_PUBLIC_BACKUP_STATUS };
    try {
      backupStatus = backup.getPublicStatus();
    } catch {
      backupStatus = { ...EMPTY_PUBLIC_BACKUP_STATUS };
    }
    res.json({ status: 'ok', uptime: process.uptime(), backup: backupStatus });
  });

  const catalogCanonicalCapabilities = new Set<string>(CANONICAL_CAPABILITIES);
  const catalogRateMaxRequests = overrides.catalogRateLimit?.maxRequests ?? 60;
  const catalogRateWindowMs = overrides.catalogRateLimit?.windowMs ?? 60_000;
  const catalogRateMaxBuckets = overrides.catalogRateLimit?.maxBuckets ?? 10_000;
  const catalogRateBuckets = new Map<string, { count: number; resetAt: number }>();

  mcpApp.get('/zero-cogs/catalog', (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');

    const now = currentNowMs();
    const clientIp = extractProofClientIp(req);
    let bucket = catalogRateBuckets.get(clientIp);
    if (!bucket || now >= bucket.resetAt) {
      if (!bucket && catalogRateBuckets.size >= catalogRateMaxBuckets) {
        for (const [k, b] of catalogRateBuckets) {
          if (now >= b.resetAt) catalogRateBuckets.delete(k);
        }
        if (catalogRateBuckets.size >= catalogRateMaxBuckets) {
          const oldest = catalogRateBuckets.keys().next().value;
          if (oldest !== undefined) catalogRateBuckets.delete(oldest);
        }
      }
      bucket = { count: 1, resetAt: now + catalogRateWindowMs };
      catalogRateBuckets.set(clientIp, bucket);
    } else {
      if (bucket.count >= catalogRateMaxRequests) {
        const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
        res.setHeader('Retry-After', String(retryAfterSec));
        res.status(429).json({ ok: false, error: 'Too many requests' });
        return;
      }
      bucket.count += 1;
    }

    const internalSecret = config.internalSecret.trim();
    const adminSecret = config.adminSecret.trim();
    const authHeader = req.headers.authorization;
    const bearerMatch =
      typeof authHeader === 'string' ? /^Bearer\s+(.+)$/i.exec(authHeader.trim()) : null;
    const candidate = bearerMatch ? bearerMatch[1].trim() : '';
    const authed =
      res.locals.verifiedInternalProxy === true ||
      (candidate.length > 0 &&
        ((internalSecret.length > 0 && constantTimeSecretEqual(candidate, internalSecret)) ||
          (adminSecret.length > 0 && constantTimeSecretEqual(candidate, adminSecret))));
    if (!authed) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      res.status(401).json({ ok: false, error: 'Unauthorized' });
      return;
    }

    const queryKeys = Object.keys(req.query);
    if (hasInvalidQueryParams(req) || queryKeys.some((k) => k !== 'capability')) {
      res.status(400).json({ ok: false, error: 'Invalid query parameter' });
      return;
    }

    let capability: string | undefined;
    if (req.query.capability !== undefined) {
      const rawCapability = req.query.capability;
      if (typeof rawCapability !== 'string' || !catalogCanonicalCapabilities.has(rawCapability)) {
        res.status(400).json({ ok: false, error: 'Invalid capability parameter' });
        return;
      }
      capability = rawCapability;
    }

    res.status(200).json(serializeZeroCogsCatalog(vendorRegistry, capability ? { capability } : undefined));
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

  const requireAdminLightningAuth = (req: Request, res: express.Response): boolean => {
    res.setHeader('Cache-Control', 'no-store');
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
    return true;
  };

  mcpApp.get('/admin/lightning/balance', async (req, res) => {
    if (!requireAdminLightningAuth(req, res)) return;
    const activeBreez = config.settlementAdapter !== 'mock' ? breezSpark : null;
    if (!activeBreez) {
      res.status(200).json({
        ok: true,
        configured: false,
        adapter: 'breez-spark',
        balance_sats: null
      });
      return;
    }
    try {
      const { balanceSats } = await activeBreez.getBalance();
      if (res.headersSent || res.writableEnded) return;
      res.status(200).json({
        ok: true,
        configured: true,
        adapter: 'breez-spark',
        balance_sats: balanceSats
      });
    } catch (err) {
      if (res.headersSent || res.writableEnded) return;
      const error = sanitizeBackupText((err as Error)?.message || String(err), backupSecretEnv);
      res.status(500).json({ ok: false, error });
    }
  });

  const ADMIN_INVOICE_CONTROL_RE = /[\u0000-\u001F\u007F]/;

  mcpApp.post('/admin/lightning/invoice', async (req, res) => {
    if (!requireAdminLightningAuth(req, res)) return;
    const activeBreez = config.settlementAdapter !== 'mock' ? breezSpark : null;
    if (!activeBreez) {
      res.status(503).json({ ok: false, error: 'LIGHTNING_NOT_CONFIGURED' });
      return;
    }
    const body = req.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ ok: false, error: 'Request body must be a JSON object' });
      return;
    }
    const amountSats = body.amount_sats;
    if (
      typeof amountSats !== 'number' ||
      !Number.isSafeInteger(amountSats) ||
      amountSats < 1 ||
      amountSats > MAX_ADMIN_INVOICE_SATS
    ) {
      res.status(400).json({
        ok: false,
        error: `amount_sats must be an integer between 1 and ${MAX_ADMIN_INVOICE_SATS}`
      });
      return;
    }
    let description: string | undefined;
    if (body.description !== undefined) {
      if (
        typeof body.description !== 'string' ||
        body.description.length > MAX_INVOICE_DESCRIPTION_LEN ||
        ADMIN_INVOICE_CONTROL_RE.test(body.description)
      ) {
        res.status(400).json({
          ok: false,
          error: `description must be printable text <= ${MAX_INVOICE_DESCRIPTION_LEN} chars`
        });
        return;
      }
      description = body.description;
    }
    try {
      const inv = await activeBreez.createInvoice({
        amountSats,
        ...(description !== undefined ? { description } : {})
      });
      if (res.headersSent || res.writableEnded) return;
      res.status(200).json({
        ok: true,
        adapter: 'breez-spark',
        invoice: inv.invoice,
        amount_sats: inv.amountSats,
        payment_hash: inv.paymentHash,
        expires_at: inv.expiresAt,
        fee_sats: inv.feeSats
      });
    } catch (err) {
      if (res.headersSent || res.writableEnded) return;
      const error = sanitizeBackupText((err as Error)?.message || String(err), backupSecretEnv);
      res.status(500).json({ ok: false, error });
    }
  });

  const checkDeviceStartRateLimit = createFixedWindowRateLimiter({
    maxRequests: overrides.deviceStartRateLimit?.maxRequests ?? 20,
    windowMs: overrides.deviceStartRateLimit?.windowMs ?? 15 * 60_000,
    maxBuckets: overrides.deviceStartRateLimit?.maxBuckets ?? 10_000
  });
  const checkDevicePollRateLimit = createFixedWindowRateLimiter({
    maxRequests: overrides.devicePollRateLimit?.maxRequests ?? 120,
    windowMs: overrides.devicePollRateLimit?.windowMs ?? 15 * 60_000,
    maxBuckets: overrides.devicePollRateLimit?.maxBuckets ?? 10_000
  });

  mcpApp.post('/v1/auth/device/start', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!checkDeviceStartRateLimit(req, res)) return;
    try {
      res.json(accountsService.startDeviceAuth());
    } catch (err) {
      handleAccountsError(res, err);
    }
  });

  mcpApp.post('/v1/auth/device/poll', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!checkDevicePollRateLimit(req, res)) return;
    try {
      const body = req.body as Record<string, unknown> | null;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ error: 'invalid_request', error_description: 'Request body must be a JSON object' });
        return;
      }
      const outcome = accountsService.pollDeviceAuth(body.device_code);
      if (!outcome.ok) {
        res.status(400).json({
          error: outcome.error,
          error_description: outcome.error_description,
          ...(outcome.interval !== undefined ? { interval: outcome.interval } : {})
        });
        return;
      }
      res.json(outcome);
    } catch (err) {
      handleAccountsError(res, err);
    }
  });

  mcpApp.use(
    createX402TopupRouter({
      db: routerDb,
      config,
      billingLedger,
      spendCapStore,
      stripePlans,
      accountsService,
      facilitator: overrides.x402Facilitator,
      fetchImpl: overrides.fetchImpl,
      resolveDns: overrides.resolveDns,
      rateLimit: overrides.x402TopupRateLimit,
      nowMs: overrides.nowMs
    })
  );

  mcpApp.use(
    createZapriteTopupRouter({
      db: routerDb,
      config,
      spendCapStore,
      accountsService,
      zapriteService,
      rateLimit: overrides.zapriteTopupRateLimit,
      nowMs: overrides.nowMs
    })
  );

  mcpApp.use(
    createBetaPublicRouter({
      betaService: betaRedeemService,
      rateLimit: overrides.betaRedeemRateLimit,
      nowMs: overrides.nowMs
    })
  );

  mcpApp.use(
    createRestV1Router({
      db: routerDb,
      config,
      invokeDeps: deps,
      billingLedger,
      spendCapStore,
      receiptStore,
      vendorRegistry,
      accountsService,
      stripePlans,
      saasResellerRoute,
      rateLimit: overrides.restV1RateLimit,
      accountCreateRateLimit: overrides.accountCreateRateLimit,
      idempotencyInFlightLeaseMs: overrides.idempotencyInFlightLeaseMs,
      nowMs: overrides.nowMs
    })
  );

  // 4-argument JSON error handler on mcpApp: converts body-parse errors to 400/413 JSON
  mcpApp.use((err: unknown, req: Request, res: Response, next: NextFunction): void => {
    if (!err) {
      next();
      return;
    }
    const reqPath = req.path;
    if (
      reqPath === '/v1' ||
      reqPath.startsWith('/v1/') ||
      reqPath === '/mcp' ||
      reqPath.startsWith('/mcp/')
    ) {
      applyApiCorsHeaders(req, res);
    }
    res.setHeader('Cache-Control', 'no-store');
    const e = err as { type?: string; status?: number; message?: string };
    if (e?.type === 'entity.too.large' || e?.status === 413) {
      recordRequestTelemetry({ errorCode: 'PAYLOAD_TOO_LARGE' }, res);
      res.status(413).json({ ok: false, error: 'Request body too large' });
      return;
    }
    if (err instanceof SyntaxError || e?.type === 'entity.parse.failed' || e?.status === 400) {
      recordRequestTelemetry({ errorCode: 'INVALID_JSON' }, res);
      res.status(400).json({ ok: false, error: 'Invalid JSON body' });
      return;
    }
    const msg = sanitizeBackupText(e?.message || String(err), backupSecretEnv);
    recordRequestTelemetry({ errorCode: 'INTERNAL_ERROR', errorSummary: msg }, res);
    res.status(500).json({ ok: false, error: msg });
  });

  // Narrow pre-mcpApp bridge for authenticated 402index -> router private mesh hops on
  // /v1/*, /mcp*, /health, and /zero-cogs/catalog, plus Railway's private/loopback
  // GET/HEAD /health readiness probe (Host: healthcheck.railway.app). Always strips
  // x-402-internal-proxy-secret and stores verification on res.locals.verifiedInternalProxy
  // independently of allowedHosts. ONLY rewrites Host to allowedHosts[0] when checks pass.
  app.use((req: Request, res: Response, next: NextFunction): void => {
    const rawProxySecret = req.headers['x-402-internal-proxy-secret'];
    delete req.headers['x-402-internal-proxy-secret'];

    const expectedInternal = config.internalSecret.trim();
    const isPrivateClient = isPrivateOrLoopbackIp(req.socket?.remoteAddress);
    const verifiedInternalProxy =
      expectedInternal.length > 0 &&
      isPrivateClient &&
      typeof rawProxySecret === 'string' &&
      rawProxySecret.trim().length > 0 &&
      constantTimeSecretEqual(rawProxySecret.trim(), expectedInternal);
    res.locals.verifiedInternalProxy = verifiedInternalProxy;

    const isMeshHostRewriteSurface =
      req.path === '/v1' ||
      req.path.startsWith('/v1/') ||
      req.path === '/mcp' ||
      req.path.startsWith('/mcp/') ||
      req.path === '/health' ||
      req.path === '/zero-cogs/catalog' ||
      req.path === '/.well-known/402index-receipt-keys.json';

    const isRailwayHealthcheckProbe =
      isPrivateClient &&
      (req.method === 'GET' || req.method === 'HEAD') &&
      req.path === '/health' &&
      typeof req.headers.host === 'string' &&
      /^healthcheck\.railway\.app(?::\d+)?$/i.test(req.headers.host.trim());

    if (
      config.allowedHosts.length > 0 &&
      ((verifiedInternalProxy && isMeshHostRewriteSurface) || isRailwayHealthcheckProbe)
    ) {
      req.headers.host = config.allowedHosts[0];
    }
    next();
  });

  app.use(mcpApp);
  return {
    app,
    routerDb,
    spendCapStore,
    billingLedger,
    stripePlans,
    receiptStore,
    shutdown: async () => {
      backup.stop();
      recovery?.stop();
      await overageRetryScheduler?.stop();
      await handler.close();
      await spendCapStore.close();
      if (breezSpark) {
        const disconnectTimeoutMs = overrides.breezDisconnectTimeoutMs ?? 5_000;
        const disconnectPromise = breezSpark.disconnect().catch((err) => {
          console.warn(
            `[router] breezSpark.disconnect() failed during shutdown: ${sanitizeBackupText((err as Error)?.message || String(err), backupSecretEnv)}`
          );
        });
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            disconnectPromise,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, disconnectTimeoutMs);
              timer.unref?.();
            })
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      }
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
