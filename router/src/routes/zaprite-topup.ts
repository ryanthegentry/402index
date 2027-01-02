import { createHmac, timingSafeEqual } from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import type { Database } from 'better-sqlite3';
import type { RouterConfig } from '../config.js';
import type { SpendCapStore } from '../spend-caps.js';
import { AccountsError, type AccountsService } from '../accounts.js';
import { resolveToken } from '../auth.js';
import {
  constantTimeSecretEqual,
  sanitizeBackupText,
  secretEnvFromConfig
} from '../backup.js';
import {
  ZapriteBillingError,
  ZapriteOrderMismatchError,
  ZapriteUpstreamError,
  type ZapriteService
} from '../billing/zaprite.js';
import {
  recordRequestTelemetry,
  reenterRequestTelemetryMiddleware
} from '../access-log.js';

const ACCOUNT_ID_RE = /^acct_[0-9a-f]{32}$/;
const HEX64_RE = /^[0-9a-f]{64}$/i;

export interface ZapriteRateLimitConfig {
  maxRequests: number;
  windowMs: number;
  maxBuckets?: number;
}

export interface ZapriteWebhooksRouterDeps {
  config: RouterConfig;
  zapriteService: ZapriteService;
  rateLimit?: ZapriteRateLimitConfig;
  nowMs?: () => number;
}

export interface ZapriteTopupRouterDeps {
  db: Database;
  config: RouterConfig;
  spendCapStore: SpendCapStore;
  accountsService: AccountsService;
  zapriteService: ZapriteService;
  rateLimit?: ZapriteRateLimitConfig;
  nowMs?: () => number;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function asNonEmptyString(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isPrivateOrLoopbackIp(rawIp: string | undefined): boolean {
  if (!rawIp || typeof rawIp !== 'string') return false;
  const trimmed = rawIp.trim().toLowerCase();
  if (!trimmed) return false;
  if (trimmed === '::1') return true;
  if (/^f[cd][0-9a-f]{0,2}:/i.test(trimmed)) return true;
  if (/^fe[89ab][0-9a-f]:/i.test(trimmed)) return true;
  const ipv4 = trimmed.startsWith('::ffff:') ? trimmed.slice('::ffff:'.length) : trimmed;
  if (/^127\./.test(ipv4)) return true;
  if (/^10\./.test(ipv4)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ipv4)) return true;
  if (/^192\.168\./.test(ipv4)) return true;
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ipv4)) return true;
  return false;
}

function extractClientIp(req: Request): string {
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

interface KeyedFixedWindowLimiter {
  check(key: string, nowMs: number): { allowed: true } | { allowed: false; retryAfterSec: number };
}

function createKeyedFixedWindowLimiter(opts: ZapriteRateLimitConfig): KeyedFixedWindowLimiter {
  const maxRequests = opts.maxRequests;
  const windowMs = opts.windowMs;
  const maxBuckets = opts.maxBuckets ?? 10_000;
  const buckets = new Map<string, { count: number; resetAt: number }>();

  return {
    check(key: string, nowMs: number) {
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
        bucket = { count: 1, resetAt: nowMs + windowMs };
        buckets.set(key, bucket);
        return { allowed: true };
      }
      if (bucket.count >= maxRequests) {
        const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - nowMs) / 1000));
        return { allowed: false, retryAfterSec };
      }
      bucket.count += 1;
      return { allowed: true };
    }
  };
}

/**
 * Mount at `app.use('/webhooks/zaprite', createZapriteWebhooksRouter(...))`
 * on the outer Express app ahead of mcpApp. Express 5-safe with zero bare `*` wildcards.
 */
export function createZapriteWebhooksRouter(deps: ZapriteWebhooksRouterDeps): Router {
  const { config, zapriteService } = deps;
  const currentNowMs = () => (deps.nowMs ? deps.nowMs() : Date.now());
  const secretEnv = secretEnvFromConfig(config);

  const ipLimiter = createKeyedFixedWindowLimiter({
    maxRequests: deps.rateLimit?.maxRequests ?? 120,
    windowMs: deps.rateLimit?.windowMs ?? 60_000,
    maxBuckets: deps.rateLimit?.maxBuckets ?? 10_000
  });

  const router = express.Router();

  // Reject non-POST on /webhooks/zaprite and all subpaths with 405 + Allow: POST
  router.use((req: Request, res: Response, next: NextFunction): void => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      res.status(405).json({ ok: false, error: 'Method Not Allowed' });
      return;
    }
    next();
  });

  const rawBodyParser = express.raw({ type: 'application/json', limit: '64kb' });
  const rawBodyErrorHandler = (
    err: unknown,
    _req: Request,
    res: Response,
    next: NextFunction
  ): void => {
    if (!err) {
      next();
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    const e = err as { type?: string; status?: number };
    if (e?.type === 'entity.too.large' || e?.status === 413) {
      recordRequestTelemetry({ errorCode: 'PAYLOAD_TOO_LARGE' }, res);
      res.status(413).json({ ok: false, error: 'Webhook payload too large' });
      return;
    }
    recordRequestTelemetry({ errorCode: 'INVALID_WEBHOOK_PAYLOAD' }, res);
    res.status(400).json({ ok: false, error: 'Invalid webhook payload' });
  };

  router.post(
    '/:token',
    (req: Request, res: Response, next: NextFunction): void => {
      res.setHeader('Cache-Control', 'no-store');
      const expectedToken = config.zapriteWebhookToken.trim();
      if (config.zapriteTopupEnabled !== true || expectedToken.length === 0) {
        recordRequestTelemetry({ errorCode: 'FEATURE_DISABLED' }, res);
        res.status(503).json({ ok: false, error: 'Zaprite webhooks are not enabled' });
        return;
      }

      const nowMs = currentNowMs();
      const ipLimit = ipLimiter.check(extractClientIp(req), nowMs);
      if (!ipLimit.allowed) {
        recordRequestTelemetry({ errorCode: 'RATE_LIMITED' }, res);
        res.setHeader('Retry-After', String(ipLimit.retryAfterSec));
        res.status(429).json({ ok: false, error: 'RATE_LIMITED' });
        return;
      }

      const providedToken = typeof req.params.token === 'string' ? req.params.token : '';
      if (!providedToken || !constantTimeSecretEqual(providedToken, expectedToken)) {
        recordRequestTelemetry({ errorCode: 'UNAUTHORIZED' }, res);
        res.status(401).json({ ok: false, error: 'Unauthorized' });
        return;
      }

      next();
    },
    rawBodyParser,
    rawBodyErrorHandler,
    reenterRequestTelemetryMiddleware,
    async (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');

      if (!Buffer.isBuffer(req.body)) {
        recordRequestTelemetry({ errorCode: 'INVALID_WEBHOOK_PAYLOAD' }, res);
        res.status(400).json({ ok: false, error: 'Missing raw JSON webhook body' });
        return;
      }

      const hmacSecret = config.zapriteWebhookHmacSecret.trim();
      if (hmacSecret.length > 0) {
        const sigHeaderName = config.zapriteWebhookSignatureHeader.toLowerCase();
        const rawSig = req.headers[sigHeaderName];
        if (Array.isArray(rawSig) || typeof rawSig !== 'string') {
          recordRequestTelemetry({ errorCode: 'UNAUTHORIZED' }, res);
          res.status(401).json({ ok: false, error: 'Missing or invalid webhook signature' });
          return;
        }
        const trimmedSig = rawSig.trim().replace(/^sha256=/i, '');
        if (!HEX64_RE.test(trimmedSig)) {
          recordRequestTelemetry({ errorCode: 'UNAUTHORIZED' }, res);
          res.status(401).json({ ok: false, error: 'Invalid webhook signature format' });
          return;
        }
        const providedBuf = Buffer.from(trimmedSig, 'hex');
        const expectedBuf = createHmac('sha256', hmacSecret).update(req.body).digest();
        if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
          recordRequestTelemetry({ errorCode: 'UNAUTHORIZED' }, res);
          res.status(401).json({ ok: false, error: 'Invalid webhook signature' });
          return;
        }
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(req.body.toString('utf8'));
      } catch {
        recordRequestTelemetry({ errorCode: 'INVALID_JSON' }, res);
        res.status(400).json({ ok: false, error: 'Invalid JSON body' });
        return;
      }
      if (!isPlainObject(parsed)) {
        recordRequestTelemetry({ errorCode: 'INVALID_WEBHOOK_PAYLOAD' }, res);
        res.status(400).json({ ok: false, error: 'Webhook payload must be a JSON object' });
        return;
      }

      const eventType = asNonEmptyString(parsed.eventType);
      const orderId = asNonEmptyString(parsed.orderId);
      const orgId = asNonEmptyString(parsed.orgId);
      if (!eventType || !orderId || !orgId) {
        recordRequestTelemetry({ errorCode: 'INVALID_WEBHOOK_PAYLOAD' }, res);
        res.status(400).json({
          ok: false,
          error: 'Webhook payload must include non-empty eventType, orderId, and orgId'
        });
        return;
      }

      if (eventType !== 'order.change') {
        res.status(200).json({ ok: true, ignored: true });
        return;
      }
      if (config.zapriteOrgId && orgId !== config.zapriteOrgId) {
        res.status(200).json({ ok: true, ignored: true });
        return;
      }

      const row = zapriteService.findOrderByZapriteOrderId(orderId);
      if (!row) {
        res.status(200).json({ ok: true, ignored: true });
        return;
      }

      if (
        row.status === 'credited' ||
        row.status === 'over_cap_review' ||
        row.status === 'frozen_review'
      ) {
        res.status(200).json({ ok: true, duplicate: true, status: row.status });
        return;
      }

      try {
        const synced = await zapriteService.syncAndReconcileOrder(row, {
          bypassCooldown: true,
          nowMs: currentNowMs()
        });
        res.status(200).json({ ok: true, status: synced.order.status });
      } catch (err) {
        if (err instanceof ZapriteOrderMismatchError) {
          recordRequestTelemetry({ errorCode: 'ZAPRITE_ORDER_MISMATCH' }, res);
          res.status(200).json({ ok: true, ignored: true, error: 'ZAPRITE_ORDER_MISMATCH' });
          return;
        }
        if (err instanceof ZapriteUpstreamError) {
          recordRequestTelemetry({ errorCode: err.code }, res);
          res.status(err.status).json({
            ok: false,
            error: err.code,
            detail: sanitizeBackupText(err.message, secretEnv)
          });
          return;
        }
        recordRequestTelemetry({ errorCode: 'ZAPRITE_UPSTREAM_ERROR' }, res);
        res.status(502).json({
          ok: false,
          error: 'ZAPRITE_UPSTREAM_ERROR',
          detail: sanitizeBackupText((err as Error)?.message || String(err), secretEnv)
        });
      }
    }
  );

  // Express 5-safe catch-all for /webhooks/zaprite (missing token) or extra path segments
  router.use((_req: Request, res: Response): void => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(404).json({ ok: false, error: 'Not Found' });
  });

  return router;
}

interface AccountRow {
  account_id: string;
  frozen_at_ms: number | null;
}

export function createZapriteTopupRouter(deps: ZapriteTopupRouterDeps): Router {
  const { db, config, spendCapStore, accountsService, zapriteService } = deps;
  const currentNowMs = () => (deps.nowMs ? deps.nowMs() : Date.now());
  const secretEnv = secretEnvFromConfig(config);

  const rateLimitCfg: ZapriteRateLimitConfig = {
    maxRequests: deps.rateLimit?.maxRequests ?? 30,
    windowMs: deps.rateLimit?.windowMs ?? 60_000,
    maxBuckets: deps.rateLimit?.maxBuckets ?? 10_000
  };
  const ipLimiter = createKeyedFixedWindowLimiter(rateLimitCfg);
  const accountLimiter = createKeyedFixedWindowLimiter(rateLimitCfg);

  const stmtGetAccount = db.prepare(
    'SELECT account_id, frozen_at_ms FROM accounts WHERE account_id = ?'
  );

  async function authenticateRequest(
    req: Request,
    res: Response
  ): Promise<{ accountId: string; vkId: string | null; nowMs: number } | null> {
    res.setHeader('Cache-Control', 'no-store');

    if (config.zapriteTopupEnabled !== true) {
      recordRequestTelemetry({ errorCode: 'FEATURE_DISABLED' }, res);
      res.status(403).json({ ok: false, error: 'FEATURE_DISABLED' });
      return null;
    }

    const nowMs = currentNowMs();
    const ipLimit = ipLimiter.check(extractClientIp(req), nowMs);
    if (!ipLimit.allowed) {
      recordRequestTelemetry({ errorCode: 'RATE_LIMITED' }, res);
      res.setHeader('Retry-After', String(ipLimit.retryAfterSec));
      res.status(429).json({ ok: false, error: 'RATE_LIMITED' });
      return null;
    }

    // Strict Bearer auth permitting ONLY 402a_* master account tokens.
    // Valid delegated vk_*.<macaroon> tokens are verified first and rejected with 403 FORBIDDEN.
    const authHeader = req.headers.authorization;
    const bearerMatch =
      typeof authHeader === 'string' ? /^Bearer\s+(.+)$/i.exec(authHeader.trim()) : null;
    const rawToken = bearerMatch ? bearerMatch[1].trim() : '';
    if (!rawToken || rawToken.startsWith('402r_')) {
      recordRequestTelemetry({ errorCode: 'UNAUTHORIZED' }, res);
      res.setHeader('WWW-Authenticate', 'Bearer');
      res.status(401).json({ ok: false, error: 'UNAUTHORIZED' });
      return null;
    }

    let accountId: string;
    const vkId: string | null = null;

    if (rawToken.startsWith('402a_')) {
      try {
        const account = accountsService.authenticateAccountToken(rawToken);
        accountId = account.account_id;
      } catch (err) {
        if (err instanceof AccountsError && err.code === 'ACCOUNT_FROZEN') {
          recordRequestTelemetry({ errorCode: 'ACCOUNT_FROZEN' }, res);
          res.status(403).json({ ok: false, error: 'ACCOUNT_FROZEN' });
          return null;
        }
        recordRequestTelemetry({ errorCode: 'UNAUTHORIZED' }, res);
        res.setHeader('WWW-Authenticate', 'Bearer');
        res.status(401).json({ ok: false, error: 'UNAUTHORIZED' });
        return null;
      }
    } else if (rawToken.startsWith('vk_') && rawToken.includes('.')) {
      let resolved = null;
      try {
        resolved = resolveToken(db, `Bearer ${rawToken}`, {
          nowMs,
          encryptionKeyHex: config.stateKeyHex
        });
      } catch {
        resolved = null;
      }
      if (
        !resolved ||
        resolved.authKind !== 'vk_macaroon' ||
        !ACCOUNT_ID_RE.test(resolved.principal)
      ) {
        recordRequestTelemetry({ errorCode: 'UNAUTHORIZED' }, res);
        res.setHeader('WWW-Authenticate', 'Bearer');
        res.status(401).json({ ok: false, error: 'UNAUTHORIZED' });
        return null;
      }
      const acct = stmtGetAccount.get(resolved.principal) as AccountRow | undefined;
      if (!acct) {
        recordRequestTelemetry({ errorCode: 'UNAUTHORIZED' }, res);
        res.setHeader('WWW-Authenticate', 'Bearer');
        res.status(401).json({ ok: false, error: 'UNAUTHORIZED' });
        return null;
      }
      recordRequestTelemetry({ errorCode: 'FORBIDDEN' }, res);
      res.status(403).json({
        ok: false,
        error: 'FORBIDDEN',
        detail: 'Zaprite top-up requires a master account token (402a_); delegated vk_ keys are not permitted'
      });
      return null;
    } else {
      recordRequestTelemetry({ errorCode: 'UNAUTHORIZED' }, res);
      res.setHeader('WWW-Authenticate', 'Bearer');
      res.status(401).json({ ok: false, error: 'UNAUTHORIZED' });
      return null;
    }

    const acctLimit = accountLimiter.check(accountId, nowMs);
    if (!acctLimit.allowed) {
      recordRequestTelemetry({ errorCode: 'RATE_LIMITED' }, res);
      res.setHeader('Retry-After', String(acctLimit.retryAfterSec));
      res.status(429).json({ ok: false, error: 'RATE_LIMITED' });
      return null;
    }

    try {
      const killStatus = await spendCapStore.isKilled({ principal: accountId, vkId });
      if (killStatus.killed) {
        recordRequestTelemetry({ errorCode: 'ACCOUNT_KILLED' }, res);
        res.status(403).json({ ok: false, error: 'ACCOUNT_KILLED' });
        return null;
      }
    } catch (err) {
      recordRequestTelemetry({ errorCode: 'INTERNAL_ERROR' }, res);
      res.status(500).json({
        ok: false,
        error: sanitizeBackupText((err as Error)?.message || String(err), secretEnv)
      });
      return null;
    }

    return { accountId, vkId, nowMs };
  }

  function handleZapriteError(res: Response, err: unknown): void {
    if (res.headersSent || res.writableEnded) return;
    if (err instanceof ZapriteBillingError) {
      recordRequestTelemetry({ errorCode: err.code }, res);
      res.status(err.status).json({
        ok: false,
        error: err.code,
        detail: sanitizeBackupText(err.message, secretEnv)
      });
      return;
    }
    recordRequestTelemetry({ errorCode: 'INTERNAL_ERROR' }, res);
    res.status(500).json({
      ok: false,
      error: 'INTERNAL_ERROR',
      detail: sanitizeBackupText((err as Error)?.message || String(err), secretEnv)
    });
  }

  const router = express.Router();

  router.post('/v1/billing/topup/zaprite', async (req: Request, res: Response) => {
    const auth = await authenticateRequest(req, res);
    if (!auth) return;

    const rawIdem = req.headers['idempotency-key'];
    if (Array.isArray(rawIdem)) {
      recordRequestTelemetry({ errorCode: 'INVALID_IDEMPOTENCY_KEY' }, res);
      res.status(400).json({ ok: false, error: 'INVALID_IDEMPOTENCY_KEY' });
      return;
    }

    try {
      const result = await zapriteService.createTopupOrder({
        accountId: auth.accountId,
        body: req.body,
        idempotencyKey: rawIdem,
        nowMs: auth.nowMs
      });
      if (result.replayed) {
        res.setHeader('Idempotency-Replayed', 'true');
        res.status(200).json({
          ok: true,
          ...result.order,
          replayed: true
        });
        return;
      }
      res.status(201).json({
        ok: true,
        ...result.order,
        ...(result.quote !== undefined ? { quote: result.quote } : {}),
        replayed: false
      });
    } catch (err) {
      handleZapriteError(res, err);
    }
  });

  router.get('/v1/billing/topup/zaprite/:orderId', async (req: Request, res: Response) => {
    const auth = await authenticateRequest(req, res);
    if (!auth) return;

    try {
      const result = await zapriteService.getTopupOrder({
        accountId: auth.accountId,
        orderId: String(req.params.orderId ?? ''),
        bypassCooldown: false,
        nowMs: auth.nowMs
      });
      if (!result) {
        recordRequestTelemetry({ errorCode: 'ORDER_NOT_FOUND' }, res);
        res.status(404).json({ ok: false, error: 'ORDER_NOT_FOUND' });
        return;
      }
      res.status(200).json({
        ok: true,
        ...result.order,
        balance: result.balance
      });
    } catch (err) {
      handleZapriteError(res, err);
    }
  });

  return router;
}
