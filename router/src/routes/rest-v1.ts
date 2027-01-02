import { createHash, randomBytes } from 'node:crypto';
import express, { type Request, type Response, type Router } from 'express';
import type { Database } from 'better-sqlite3';
import type { RouterConfig } from '../config.js';
import type { SpendCapStore } from '../spend-caps.js';
import type { BillingLedger } from '../billing/ledger.js';
import { StripeBillingError, type StripePlansService } from '../billing/stripe-plans.js';
import { AccountsError, type AccountsService } from '../accounts.js';
import type { ReceiptStore } from '../receipts.js';
import { canonicalJson } from '../receipts.js';
import { authContext, resolveToken, type AuthPrincipal } from '../auth.js';
import { loadActiveDegradedRoutes } from '../db.js';
import { recordRequestTelemetry } from '../access-log.js';
import { secretEnvFromConfig } from '../backup.js';
import { PRIVACY_TIER_RANK, parseStrictPrivacyTier, type PrivacyTier } from '../macaroon.js';
import {
  buildAnonymizedUpstreamHeaders,
  sanitizePrivacyErrorText,
  stripUrlQueryAndFragment,
  UNIFORM_ROUTER_USER_AGENT
} from '../privacy/headers.js';
import { microsToUsd } from '../spend-caps.js';
import { isWaveASettleableCatalogRow, resolveApiBases, toCapabilitySlug, type Candidate } from '../quote.js';
import {
  isExcludedCatalogRow,
  isHealthyEligibleCatalogRow,
  mergeDiscoverServices,
  scoreLocalDiscoverMatch,
  tokenizeDiscoverQuery,
  tokenizeDiscoverWords
} from '../discover-helpers.js';
import {
  catalogRowToCandidate,
  fetchServiceWithFallbacks,
  validateServiceId
} from '../service-lookup.js';
import {
  isPrivacyTierAllowed,
  normalizePrivacyTier,
  type VendorRegistry
} from '../vendors/registry.js';
import { serializeZeroCogsCatalog } from '../vendors/zero-cogs/index.js';
import { isWholesaleSpecConfigured, serializeWholesaleCatalog } from '../vendors/paid-green/index.js';
import { createSaasResellerRoute } from './saas-reseller.js';
import type { Route } from './index.js';
import {
  attributionContext,
  checkCandidateCaveats,
  executeDirectLedgerCall,
  isZeroPiiAccount,
  parseErrorCodeAndStatus,
  parseResponseData,
  quoteDirectCandidates,
  type AttributionInfo,
  type InvokeDeps
} from '../tools/invoke.js';
import {
  buildZeroCogsCandidate,
  CANONICAL_ROUTE_CATALOG,
  fetchCachedCapabilityRoutes,
  isCandidateSettleableOnActiveRoutes,
  isCanonicalRouteSlug,
  isExactUrlFallbackForPrimary,
  planCanonicalRoute,
  resolveCanonicalRouteCatalogEntries,
  resolveLazyBtcUsd,
  ZERO_COGS_CANONICAL_FALLBACKS,
  type CanonicalRouteCatalogEntry,
  type CanonicalRoutePlan,
  type CanonicalRouteSlug
} from './canonical-routes.js';
import { filterSettleableRoutes } from '../settlement/index.js';

export interface RestV1RateLimitConfig {
  maxRequests: number;
  authIpMaxRequests?: number;
  windowMs: number;
  maxBuckets?: number;
}

export interface RestV1RouterDeps {
  db: Database;
  config: RouterConfig;
  invokeDeps: InvokeDeps;
  billingLedger: BillingLedger;
  spendCapStore: SpendCapStore;
  receiptStore: ReceiptStore | null;
  vendorRegistry: VendorRegistry;
  accountsService: AccountsService;
  stripePlans: StripePlansService;
  saasResellerRoute?: Route;
  rateLimit?: RestV1RateLimitConfig;
  accountCreateRateLimit?: RestV1RateLimitConfig;
  idempotencyInFlightLeaseMs?: number;
  nowMs?: () => number;
}

const ACCOUNT_ID_RE = /^acct_[0-9a-f]{32}$/;
const IDEMPOTENCY_KEY_RE = /^[\x21-\x7E]{1,128}$/;
const URL_SHAPED_CAPABILITY_RE = /(?:^[a-z][a-z0-9+.-]*:\/\/)|:\/\//i;
const CONTROL_CHARS_RE = /[\r\n\u0000-\u001F\u007F]/g;
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
export const IDEMPOTENCY_IN_FLIGHT_LEASE_MS = 10 * 60 * 1000;
const ATTRIBUTION_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const ATTRIBUTION_MAX_ROWS = 100_000;
const DISCOVER_UPSTREAM_TIMEOUT_MS = 5_000;
const DISCOVER_UPSTREAM_MAX_BYTES = 512 * 1024;
const ALLOWED_DISCOVER_QUERY_KEYS = new Set(['q', 'capability', 'protocol', 'max_price_usd', 'limit', 'privacy_tier']);
const ALLOWED_DISCOVER_PROTOCOLS = new Set(['l402', 'x402', 'mpp', 'reseller']);

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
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

function createBoundedLimiter(cfg: RestV1RateLimitConfig) {
  const maxRequests = cfg.maxRequests;
  const windowMs = cfg.windowMs;
  const maxBuckets = cfg.maxBuckets ?? 10_000;
  const buckets = new Map<string, { count: number; resetAt: number }>();

  return {
    peek(key: string, nowMs: number): { allowed: true } | { allowed: false; retryAfterSec: number } {
      const bucket = buckets.get(key);
      if (!bucket || nowMs >= bucket.resetAt) {
        return { allowed: true };
      }
      if (bucket.count >= maxRequests) {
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

// =========================================================================
// Attribution Header Validation, Sanitization & Bounded SQLite Storage
// =========================================================================

export function sanitizeRefererHeader(raw: string | string[] | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 2048 || CONTROL_CHARS_RE.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (!parsed.origin || parsed.origin === 'null') return null;
  const normalized = `${parsed.origin}${parsed.pathname}`;
  return normalized.length > 256 ? normalized.slice(0, 256) : normalized;
}

export function sanitizeTitleHeader(raw: string | string[] | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(CONTROL_CHARS_RE, '')
    .replace(/[<>]/g, '')
    .trim();
  if (cleaned.length === 0) return null;
  return cleaned.length > 256 ? cleaned.slice(0, 256) : cleaned;
}

export function extractAttributionHeaders(headers: Request['headers']): AttributionInfo {
  return {
    appReferer: sanitizeRefererHeader(headers['x-402-referer']),
    appTitle: sanitizeTitleHeader(headers['x-402-title'])
  };
}

function formatUtcDay(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

export function recordAppAttribution(
  db: Database,
  params: {
    accountId: string;
    vkId: string | null;
    surface: 'rest' | 'mcp';
    route: string;
    attribution: AttributionInfo;
    delivered: boolean;
    chargedMicros: number;
    nowMs: number;
  }
): void {
  const referer = params.attribution.appReferer ?? '';
  const title = params.attribution.appTitle ?? '';
  if (!referer && !title) return;

  const dayUtc = formatUtcDay(params.nowMs);
  const vkId = params.vkId ?? '';
  const deliveredInc = params.delivered ? 1 : 0;
  const chargedInc =
    Number.isSafeInteger(params.chargedMicros) && params.chargedMicros > 0 ? params.chargedMicros : 0;

  try {
    db.prepare(
      `INSERT INTO app_attribution
         (day_utc, account_id, vk_id, surface, route, referer_origin_path, app_title,
          request_count, delivered_count, charged_micros, first_seen_at_ms, last_seen_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
       ON CONFLICT(day_utc, account_id, vk_id, surface, route, referer_origin_path, app_title)
       DO UPDATE SET
         request_count = app_attribution.request_count + 1,
         delivered_count = app_attribution.delivered_count + excluded.delivered_count,
         charged_micros = app_attribution.charged_micros + excluded.charged_micros,
         last_seen_at_ms = excluded.last_seen_at_ms`
    ).run(
      dayUtc,
      params.accountId,
      vkId,
      params.surface,
      params.route,
      referer,
      title,
      deliveredInc,
      chargedInc,
      params.nowMs,
      params.nowMs
    );

    // Inline bounded pruning (90-day retention + 100k row cap, zero background timers)
    const cutoffMs = params.nowMs - ATTRIBUTION_RETENTION_MS;
    db.prepare(
      `DELETE FROM app_attribution
       WHERE rowid IN (SELECT rowid FROM app_attribution WHERE last_seen_at_ms < ? LIMIT 200)`
    ).run(cutoffMs);
    const total = (db.prepare('SELECT COUNT(*) AS c FROM app_attribution').get() as { c: number }).c;
    if (total > ATTRIBUTION_MAX_ROWS) {
      db.prepare(
        `DELETE FROM app_attribution
         WHERE rowid IN (SELECT rowid FROM app_attribution ORDER BY last_seen_at_ms ASC LIMIT 200)`
      ).run();
    }
  } catch (err) {
    console.warn(`[rest-v1] app_attribution write skipped: ${(err as Error).message}`);
  }
}

// =========================================================================
// Bounded Upstream Discovery Fetch (5s timeout, 512 KiB cap)
// =========================================================================

async function fetchBoundedUpstreamDiscover(
  fetchImpl: typeof fetch,
  url: string
): Promise<{ ok: true; candidates: Record<string, unknown>[] } | { ok: false }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DISCOVER_UPSTREAM_TIMEOUT_MS);
  timer.unref?.();
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: buildAnonymizedUpstreamHeaders({
        headers: { Accept: 'application/json' },
        userAgent: UNIFORM_ROUTER_USER_AGENT
      }),
      redirect: 'manual',
      signal: controller.signal
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { ok: false };
    }
    const cl = res.headers.get('content-length');
    if (cl && Number.isFinite(Number(cl)) && Number(cl) > DISCOVER_UPSTREAM_MAX_BYTES) {
      await res.body?.cancel().catch(() => {});
      return { ok: false };
    }

    let text: string;
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = value instanceof Uint8Array ? value : Buffer.from(value);
          total += chunk.byteLength;
          if (total > DISCOVER_UPSTREAM_MAX_BYTES) {
            await reader.cancel().catch(() => {});
            return { ok: false };
          }
          chunks.push(chunk);
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }
      text = Buffer.concat(chunks).toString('utf8');
    } else {
      text = await res.text();
      if (Buffer.byteLength(text, 'utf8') > DISCOVER_UPSTREAM_MAX_BYTES) {
        return { ok: false };
      }
    }

    const parsed: unknown = JSON.parse(text);
    if (!isPlainObject(parsed) || !Array.isArray(parsed.candidates)) {
      return { ok: false };
    }
    return {
      ok: true,
      candidates: parsed.candidates.filter(isPlainObject)
    };
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

// =========================================================================
// Main REST v1 Router
// =========================================================================

interface AccountRow {
  account_id: string;
  frozen_at_ms: number | null;
  frozen_reason: string | null;
}

interface AuthedRestContext {
  auth: AuthPrincipal;
  accountId: string;
  vkId: string;
  attribution: AttributionInfo;
  nowMs: number;
}

interface AuthedReadContext {
  auth: AuthPrincipal | null;
  authKind: 'vk_macaroon' | 'account_token';
  accountId: string;
  vkId: string | null;
  attribution: AttributionInfo;
  nowMs: number;
}

interface AuthedAccountTokenContext {
  accountId: string;
  nowMs: number;
}

export function createRestV1Router(deps: RestV1RouterDeps): Router {
  const {
    db,
    config,
    invokeDeps,
    billingLedger,
    spendCapStore,
    receiptStore,
    vendorRegistry,
    accountsService,
    stripePlans
  } = deps;

  const currentNowMs = () => (deps.nowMs ? deps.nowMs() : Date.now());
  const secretEnv = secretEnvFromConfig(config);

  const saasResellerRoute: Route =
    deps.saasResellerRoute ??
    invokeDeps.routes.find((r) => r.name === 'saas-reseller') ??
    createSaasResellerRoute({
      registry: vendorRegistry,
      vendorKeys: config.vendorKeys,
      privacyTenantSalt: config.privacyTenantSalt,
      privacyTenantEpoch: config.privacyTenantEpoch,
      openMeteoCommercialApiKey: config.openMeteoCommercialApiKey,
      zeroCogsKeys: config.zeroCogsKeys,
      fetchImpl: invokeDeps.fetchImpl,
      resolveDns: invokeDeps.resolveDns,
      nowMs: deps.nowMs
    });

  const inFlightLeaseMs =
    typeof deps.idempotencyInFlightLeaseMs === 'number' &&
    Number.isSafeInteger(deps.idempotencyInFlightLeaseMs) &&
    deps.idempotencyInFlightLeaseMs > 0
      ? Math.min(IDEMPOTENCY_IN_FLIGHT_LEASE_MS, deps.idempotencyInFlightLeaseMs)
      : IDEMPOTENCY_IN_FLIGHT_LEASE_MS;

  const extraRoutes = [saasResellerRoute];
  const effectiveRoutes: Route[] = [
    ...invokeDeps.routes,
    ...(invokeDeps.routes.some((r) => r.name === saasResellerRoute.name) ? [] : [saasResellerRoute])
  ];
  const getActiveRoutes = (): Route[] => filterSettleableRoutes(effectiveRoutes, invokeDeps.registry);
  const effectiveRouteNames = [
    ...new Set([...invokeDeps.routes.map((r) => r.name), saasResellerRoute.name])
  ];

  const rateCfg: RestV1RateLimitConfig = {
    maxRequests: deps.rateLimit?.maxRequests ?? 120,
    windowMs: deps.rateLimit?.windowMs ?? 60_000,
    maxBuckets: deps.rateLimit?.maxBuckets ?? 10_000
  };
  const authIpRateCfg: RestV1RateLimitConfig = {
    maxRequests: deps.rateLimit?.authIpMaxRequests ?? config.authIpRateLimitMax,
    windowMs: rateCfg.windowMs,
    maxBuckets: rateCfg.maxBuckets
  };
  const unauthIpLimiter = createBoundedLimiter(rateCfg);
  const authIpLimiter = createBoundedLimiter(authIpRateCfg);
  const vkLimiter = createBoundedLimiter(rateCfg);
  const accountLimiter = createBoundedLimiter(rateCfg);
  const accountCreateIpLimiter = createBoundedLimiter({
    maxRequests: deps.accountCreateRateLimit?.maxRequests ?? 10,
    windowMs: deps.accountCreateRateLimit?.windowMs ?? 15 * 60_000,
    maxBuckets: deps.accountCreateRateLimit?.maxBuckets ?? 10_000
  });

  const stmtGetAccount = db.prepare(
    'SELECT account_id, frozen_at_ms, frozen_reason FROM accounts WHERE account_id = ?'
  );
  const stmtGetVkOwner = db.prepare(
    'SELECT principal FROM verification_keys WHERE vk_id = ?'
  );

  // Idempotency statements
  const stmtPruneIdem = db.prepare(
    `DELETE FROM rest_idempotency_keys
     WHERE rowid IN (SELECT rowid FROM rest_idempotency_keys WHERE expires_at_ms <= ? LIMIT 100)`
  );
  const stmtGetIdem = db.prepare(
    `SELECT request_hash, status, status_code, response_json, expires_at_ms
     FROM rest_idempotency_keys
     WHERE account_id = ? AND route = ? AND idempotency_key = ?`
  );
  const stmtDeleteIdem = db.prepare(
    `DELETE FROM rest_idempotency_keys
     WHERE account_id = ? AND route = ? AND idempotency_key = ?`
  );
  const stmtDeleteInFlightIdem = db.prepare(
    `DELETE FROM rest_idempotency_keys
     WHERE account_id = ? AND route = ? AND idempotency_key = ? AND status = 'in_flight' AND claim_token = ?`
  );
  const stmtInsertIdem = db.prepare(
    `INSERT INTO rest_idempotency_keys
       (account_id, route, idempotency_key, request_hash, status, status_code, response_json, claim_token, created_at_ms, expires_at_ms)
     VALUES (?, ?, ?, ?, 'in_flight', NULL, NULL, ?, ?, ?)`
  );
  const stmtRefreshIdemLease = db.prepare(
    `UPDATE rest_idempotency_keys
     SET expires_at_ms = MAX(expires_at_ms, ?)
     WHERE account_id = ? AND route = ? AND idempotency_key = ? AND status = 'in_flight' AND claim_token = ?`
  );
  const stmtCompleteIdem = db.prepare(
    `UPDATE rest_idempotency_keys
     SET status = 'completed', status_code = ?, response_json = ?, expires_at_ms = ?
     WHERE account_id = ? AND route = ? AND idempotency_key = ? AND status = 'in_flight' AND claim_token = ?`
  );

  type IdemClaimResult =
    | { outcome: 'proceed'; claimToken: string }
    | { outcome: 'replay'; statusCode: number; responseJson: string }
    | { outcome: 'conflict'; error: 'IDEMPOTENCY_CONFLICT' | 'IDEMPOTENCY_IN_FLIGHT' };

  const claimIdempotencyTx = db.transaction(
    (params: {
      accountId: string;
      route: string;
      key: string;
      requestHash: string;
      nowMs: number;
    }): IdemClaimResult => {
      stmtPruneIdem.run(params.nowMs);
      const existing = stmtGetIdem.get(params.accountId, params.route, params.key) as
        | {
            request_hash: string;
            status: 'in_flight' | 'completed';
            status_code: number | null;
            response_json: string | null;
            expires_at_ms: number;
          }
        | undefined;
      if (existing) {
        if (existing.expires_at_ms <= params.nowMs) {
          stmtDeleteIdem.run(params.accountId, params.route, params.key);
        } else {
          if (existing.request_hash !== params.requestHash) {
            return { outcome: 'conflict', error: 'IDEMPOTENCY_CONFLICT' };
          }
          if (existing.status === 'completed' && existing.status_code !== null) {
            if (existing.response_json !== null) {
              return {
                outcome: 'replay',
                statusCode: existing.status_code,
                responseJson: existing.response_json
              };
            }
            return {
              outcome: 'replay',
              statusCode: 200,
              responseJson: JSON.stringify({ ok: true, payload_redacted: true, data: null })
            };
          }
          return { outcome: 'conflict', error: 'IDEMPOTENCY_IN_FLIGHT' };
        }
      }
      const claimToken = randomBytes(16).toString('hex');
      stmtInsertIdem.run(
        params.accountId,
        params.route,
        params.key,
        params.requestHash,
        claimToken,
        params.nowMs,
        params.nowMs + inFlightLeaseMs
      );
      return { outcome: 'proceed', claimToken };
    }
  );

  function startIdemLeaseRefresh(accountId: string, route: string, key: string, claimToken: string): ReturnType<typeof setInterval> {
    const intervalMs = Math.max(1_000, Math.floor(inFlightLeaseMs / 2));
    const timer = setInterval(() => {
      try {
        if (db.open) {
          stmtRefreshIdemLease.run(currentNowMs() + inFlightLeaseMs, accountId, route, key, claimToken);
        }
      } catch {
        // ignore if DB closed during shutdown
      }
    }, intervalMs);
    timer.unref?.();
    return timer;
  }

  function sendUnauthorized(res: Response): null {
    recordRequestTelemetry({ errorCode: 'UNAUTHORIZED' }, res);
    res.setHeader('WWW-Authenticate', 'Bearer');
    res.status(401).json({ ok: false, error: 'UNAUTHORIZED' });
    return null;
  }

  async function authenticateRequest(req: Request, res: Response): Promise<AuthedRestContext | null> {
    res.setHeader('Cache-Control', 'no-store');
    const nowMs = currentNowMs();
    const clientIp = extractClientIp(req);

    const authHeader = req.headers.authorization;
    const hasBearerShape = typeof authHeader === 'string' && /^Bearer\s+\S+/i.test(authHeader.trim());

    // 1. Non-Bearer requests (missing auth, X-API-Key, cookies, etc.) charge unauthIpLimiter pre-auth
    if (!hasBearerShape) {
      const unauthCheck = unauthIpLimiter.check(clientIp, nowMs);
      if (!unauthCheck.allowed) {
        recordRequestTelemetry({ errorCode: 'RATE_LIMITED' }, res);
        res.setHeader('Retry-After', String(unauthCheck.retryAfterSec));
        res.status(429).json({ ok: false, error: 'RATE_LIMITED' });
        return null;
      }
      return sendUnauthorized(res);
    }

    // 2. Bearer-shaped requests: read-only peek on authIpLimiter before token verification
    const authPeek = authIpLimiter.peek(clientIp, nowMs);
    if (!authPeek.allowed) {
      recordRequestTelemetry({ errorCode: 'RATE_LIMITED' }, res);
      res.setHeader('Retry-After', String(authPeek.retryAfterSec));
      res.status(429).json({ ok: false, error: 'RATE_LIMITED' });
      return null;
    }

    // 3. Strict Bearer <vk>.<macaroon> auth regardless of ROUTER_AUTH_MODE (rejects cookies, 402a_*, and 402r_*)
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    const rawToken = match ? match[1].trim() : '';

    let resolved: AuthPrincipal | null = null;
    if (rawToken && !rawToken.startsWith('402r_') && !rawToken.startsWith('402a_') && rawToken.includes('.')) {
      try {
        resolved = resolveToken(db, `Bearer ${rawToken}`, {
          nowMs,
          encryptionKeyHex: config.stateKeyHex
        });
      } catch {
        resolved = null;
      }
    }

    const validPrincipal =
      resolved !== null &&
      resolved.authKind === 'vk_macaroon' &&
      Boolean(resolved.vkId) &&
      ACCOUNT_ID_RE.test(resolved.principal);

    const account = validPrincipal
      ? (stmtGetAccount.get(resolved!.principal) as AccountRow | undefined)
      : undefined;

    if (!validPrincipal || !account) {
      // Failed auth charges ONLY unauthIpLimiter (never authIpLimiter)
      const unauthCheck = unauthIpLimiter.check(clientIp, nowMs);
      if (!unauthCheck.allowed) {
        recordRequestTelemetry({ errorCode: 'RATE_LIMITED' }, res);
        res.setHeader('Retry-After', String(unauthCheck.retryAfterSec));
        res.status(429).json({ ok: false, error: 'RATE_LIMITED' });
        return null;
      }
      return sendUnauthorized(res);
    }

    // 4. Valid auth charges authIpLimiter (higher bounded NAT ceiling)
    const authIpCheck = authIpLimiter.check(clientIp, nowMs);
    if (!authIpCheck.allowed) {
      recordRequestTelemetry({ errorCode: 'RATE_LIMITED' }, res);
      res.setHeader('Retry-After', String(authIpCheck.retryAfterSec));
      res.status(429).json({ ok: false, error: 'RATE_LIMITED' });
      return null;
    }

    if (account.frozen_at_ms !== null) {
      recordRequestTelemetry({ errorCode: 'ACCOUNT_FROZEN' }, res);
      res.status(403).json({ ok: false, error: 'ACCOUNT_FROZEN' });
      return null;
    }

    // 5. Post-auth per-key and per-account rate limits
    const vkCheck = vkLimiter.check(resolved!.vkId!, nowMs);
    if (!vkCheck.allowed) {
      recordRequestTelemetry({ errorCode: 'RATE_LIMITED' }, res);
      res.setHeader('Retry-After', String(vkCheck.retryAfterSec));
      res.status(429).json({ ok: false, error: 'RATE_LIMITED' });
      return null;
    }
    const acctCheck = accountLimiter.check(account.account_id, nowMs);
    if (!acctCheck.allowed) {
      recordRequestTelemetry({ errorCode: 'RATE_LIMITED' }, res);
      res.setHeader('Retry-After', String(acctCheck.retryAfterSec));
      res.status(429).json({ ok: false, error: 'RATE_LIMITED' });
      return null;
    }

    // 6. Kill switch check
    try {
      const ks = await spendCapStore.isKilled({ principal: account.account_id, vkId: resolved!.vkId! });
      if (ks.killed) {
        recordRequestTelemetry({ errorCode: 'ACCOUNT_KILLED' }, res);
        res.status(403).json({ ok: false, error: 'ACCOUNT_KILLED' });
        return null;
      }
    } catch (err) {
      recordRequestTelemetry(
        { errorCode: 'INTERNAL_ERROR', errorSummary: (err as Error)?.message || String(err) },
        res
      );
      res.status(500).json({
        ok: false,
        error: sanitizePrivacyErrorText((err as Error)?.message || String(err), secretEnv)
      });
      return null;
    }

    // 7. Extract sanitized optional attribution strictly post-auth (suppressed under privacy_tier=green)
    const attribution: AttributionInfo =
      resolved!.privacyTier === 'green'
        ? { appReferer: null, appTitle: null }
        : extractAttributionHeaders(req.headers);

    return {
      auth: resolved!,
      accountId: account.account_id,
      vkId: resolved!.vkId!,
      attribution,
      nowMs
    };
  }

  async function authenticateAccountTokenRequest(
    req: Request,
    res: Response
  ): Promise<AuthedAccountTokenContext | null> {
    res.setHeader('Cache-Control', 'no-store');
    const nowMs = currentNowMs();
    const clientIp = extractClientIp(req);

    const authHeader = req.headers.authorization;
    const hasBearerShape = typeof authHeader === 'string' && /^Bearer\s+\S+/i.test(authHeader.trim());
    if (!hasBearerShape) {
      const unauthCheck = unauthIpLimiter.check(clientIp, nowMs);
      if (!unauthCheck.allowed) {
        recordRequestTelemetry({ errorCode: 'RATE_LIMITED' }, res);
        res.setHeader('Retry-After', String(unauthCheck.retryAfterSec));
        res.status(429).json({ ok: false, error: 'RATE_LIMITED' });
        return null;
      }
      return sendUnauthorized(res);
    }

    const authPeek = authIpLimiter.peek(clientIp, nowMs);
    if (!authPeek.allowed) {
      recordRequestTelemetry({ errorCode: 'RATE_LIMITED' }, res);
      res.setHeader('Retry-After', String(authPeek.retryAfterSec));
      res.status(429).json({ ok: false, error: 'RATE_LIMITED' });
      return null;
    }

    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    const rawToken = match ? match[1].trim() : '';
    if (!rawToken.startsWith('402a_')) {
      const unauthCheck = unauthIpLimiter.check(clientIp, nowMs);
      if (!unauthCheck.allowed) {
        recordRequestTelemetry({ errorCode: 'RATE_LIMITED' }, res);
        res.setHeader('Retry-After', String(unauthCheck.retryAfterSec));
        res.status(429).json({ ok: false, error: 'RATE_LIMITED' });
        return null;
      }
      return sendUnauthorized(res);
    }

    let accountId: string;
    try {
      const acct = accountsService.authenticateAccountToken(rawToken);
      accountId = acct.account_id;
    } catch (err) {
      if (err instanceof AccountsError && err.code === 'ACCOUNT_FROZEN') {
        const authIpCheck = authIpLimiter.check(clientIp, nowMs);
        if (!authIpCheck.allowed) {
          recordRequestTelemetry({ errorCode: 'RATE_LIMITED' }, res);
          res.setHeader('Retry-After', String(authIpCheck.retryAfterSec));
          res.status(429).json({ ok: false, error: 'RATE_LIMITED' });
          return null;
        }
        recordRequestTelemetry({ errorCode: 'ACCOUNT_FROZEN' }, res);
        res.status(403).json({ ok: false, error: 'ACCOUNT_FROZEN' });
        return null;
      }
      const unauthCheck = unauthIpLimiter.check(clientIp, nowMs);
      if (!unauthCheck.allowed) {
        recordRequestTelemetry({ errorCode: 'RATE_LIMITED' }, res);
        res.setHeader('Retry-After', String(unauthCheck.retryAfterSec));
        res.status(429).json({ ok: false, error: 'RATE_LIMITED' });
        return null;
      }
      return sendUnauthorized(res);
    }

    const authIpCheck = authIpLimiter.check(clientIp, nowMs);
    if (!authIpCheck.allowed) {
      recordRequestTelemetry({ errorCode: 'RATE_LIMITED' }, res);
      res.setHeader('Retry-After', String(authIpCheck.retryAfterSec));
      res.status(429).json({ ok: false, error: 'RATE_LIMITED' });
      return null;
    }

    const acctCheck = accountLimiter.check(accountId, nowMs);
    if (!acctCheck.allowed) {
      recordRequestTelemetry({ errorCode: 'RATE_LIMITED' }, res);
      res.setHeader('Retry-After', String(acctCheck.retryAfterSec));
      res.status(429).json({ ok: false, error: 'RATE_LIMITED' });
      return null;
    }

    try {
      const ks = await spendCapStore.isKilled({ principal: accountId, vkId: null });
      if (ks.killed) {
        recordRequestTelemetry({ errorCode: 'ACCOUNT_KILLED' }, res);
        res.status(403).json({ ok: false, error: 'ACCOUNT_KILLED' });
        return null;
      }
    } catch (err) {
      recordRequestTelemetry(
        { errorCode: 'INTERNAL_ERROR', errorSummary: (err as Error)?.message || String(err) },
        res
      );
      res.status(500).json({
        ok: false,
        error: sanitizePrivacyErrorText((err as Error)?.message || String(err), secretEnv)
      });
      return null;
    }

    return { accountId, nowMs };
  }

  async function authenticateReadRequest(req: Request, res: Response): Promise<AuthedReadContext | null> {
    const authHeader = req.headers.authorization;
    const match = typeof authHeader === 'string' ? /^Bearer\s+(.+)$/i.exec(authHeader.trim()) : null;
    const rawToken = match ? match[1].trim() : '';

    if (rawToken.startsWith('402a_')) {
      const masterCtx = await authenticateAccountTokenRequest(req, res);
      if (!masterCtx) return null;
      return {
        auth: null,
        authKind: 'account_token',
        accountId: masterCtx.accountId,
        vkId: null,
        attribution: extractAttributionHeaders(req.headers),
        nowMs: masterCtx.nowMs
      };
    }

    const vkCtx = await authenticateRequest(req, res);
    if (!vkCtx) return null;
    return {
      auth: vkCtx.auth,
      authKind: 'vk_macaroon',
      accountId: vkCtx.accountId,
      vkId: vkCtx.vkId,
      attribution: vkCtx.attribution,
      nowMs: vkCtx.nowMs
    };
  }

  function handleRestAccountError(res: Response, err: unknown): void {
    if (res.headersSent || res.writableEnded) return;
    if (err instanceof StripeBillingError) {
      recordRequestTelemetry({ errorCode: err.code, errorSummary: err.message }, res);
      res.status(err.status).json({ ok: false, code: err.code, error: err.message });
      return;
    }
    if (err instanceof AccountsError) {
      if (err.retryAfterSec !== undefined) {
        res.setHeader('Retry-After', String(err.retryAfterSec));
      }
      recordRequestTelemetry({ errorCode: err.code, errorSummary: err.message }, res);
      res.status(err.status).json({ ok: false, code: err.code, error: err.message });
      return;
    }
    recordRequestTelemetry(
      { errorCode: 'INTERNAL_ERROR', errorSummary: (err as Error)?.message || String(err) },
      res
    );
    res.status(500).json({
      ok: false,
      error: 'INTERNAL_ERROR',
      detail: sanitizePrivacyErrorText((err as Error)?.message || String(err), secretEnv)
    });
  }

  function parseOptionalIdempotencyKey(
    req: Request,
    res: Response
  ): { ok: true; key: string | null } | { ok: false } {
    const raw = req.headers['idempotency-key'];
    if (raw === undefined) return { ok: true, key: null };
    if (Array.isArray(raw)) {
      recordRequestTelemetry({ errorCode: 'INVALID_IDEMPOTENCY_KEY' }, res);
      res.status(400).json({ ok: false, error: 'INVALID_IDEMPOTENCY_KEY' });
      return { ok: false };
    }
    const trimmed = raw.trim();
    if (!IDEMPOTENCY_KEY_RE.test(trimmed)) {
      recordRequestTelemetry({ errorCode: 'INVALID_IDEMPOTENCY_KEY' }, res);
      res.status(400).json({ ok: false, error: 'INVALID_IDEMPOTENCY_KEY' });
      return { ok: false };
    }
    return { ok: true, key: trimmed };
  }

  function hasBadDiscoverQuery(req: Request): boolean {
    const qIdx = req.originalUrl.indexOf('?');
    if (qIdx !== -1) {
      const rawQuery = req.originalUrl.slice(qIdx + 1);
      const seen = new Set<string>();
      for (const [k] of new URLSearchParams(rawQuery)) {
        if (!ALLOWED_DISCOVER_QUERY_KEYS.has(k) || seen.has(k)) return true;
        seen.add(k);
      }
    }
    for (const [k, v] of Object.entries(req.query)) {
      if (!ALLOWED_DISCOVER_QUERY_KEYS.has(k) || typeof v !== 'string') return true;
    }
    return false;
  }

  async function resolveServiceIdCandidate(
    serviceId: string,
    ctx: AuthedRestContext
  ): Promise<
    | { ok: true; candidate: Candidate }
    | { ok: false; code: string; status: number; error: string }
  > {
    const nowMs = currentNowMs();
    const zeroPii = isZeroPiiAccount(db, ctx.accountId);
    const localSpec = vendorRegistry.get(serviceId);
    if (localSpec) {
      const caveat = checkCandidateCaveats(ctx.auth, [localSpec.capability], 'tier1_curated', localSpec.privacyTier);
      if (!caveat.ok) {
        const { code, status } = parseErrorCodeAndStatus(caveat.code);
        return { ok: false, code, status, error: `${caveat.code}: ${caveat.message}` };
      }
      if (!isPrivacyTierAllowed(zeroPii, localSpec.privacyTier)) {
        return {
          ok: false,
          code: 'PRIVACY_TIER_DENIED',
          status: 403,
          error: `PRIVACY_TIER_DENIED: service "${localSpec.slug}" privacy_tier "${localSpec.privacyTier}" is blocked for zero-PII accounts`
        };
      }
      return {
        ok: true,
        candidate: buildZeroCogsCandidate(localSpec, loadActiveDegradedRoutes(db, localSpec.slug, nowMs))
      };
    }

    const fetched = await fetchServiceWithFallbacks({
      serviceId,
      indexApiBase: config.indexApiBase,
      fetchImpl: invokeDeps.fetchImpl,
      timeoutMs: DISCOVER_UPSTREAM_TIMEOUT_MS,
      privacyTier: ctx.auth.privacyTier
    });
    if (!fetched.ok) {
      const { code, status } = parseErrorCodeAndStatus(fetched.code);
      return { ok: false, code, status, error: `${fetched.code}: ${fetched.message}` };
    }
    if (isExcludedCatalogRow(fetched.row)) {
      return {
        ok: false,
        code: 'SERVICE_UNAVAILABLE',
        status: 503,
        error: `SERVICE_UNAVAILABLE: service "${serviceId}" is quarantined, template, demo, or inactive`
      };
    }
    if (fetched.row.health_status !== 'healthy') {
      return {
        ok: false,
        code: 'SERVICE_UNHEALTHY',
        status: 503,
        error: `SERVICE_UNHEALTHY: service "${serviceId}" is not healthy`
      };
    }
    const candidate = catalogRowToCandidate(fetched.row, db, nowMs);
    if (!candidate) {
      return {
        ok: false,
        code: 'SERVICE_UNAVAILABLE',
        status: 503,
        error: `SERVICE_UNAVAILABLE: service "${serviceId}" is not eligible for invocation`
      };
    }
    const caveat = checkCandidateCaveats(ctx.auth, candidate.capabilities, candidate.supplyTier, candidate.privacyTier);
    if (!caveat.ok) {
      const { code, status } = parseErrorCodeAndStatus(caveat.code);
      return { ok: false, code, status, error: `${caveat.code}: ${caveat.message}` };
    }
    if (!isPrivacyTierAllowed(zeroPii, candidate.privacyTier)) {
      return {
        ok: false,
        code: 'PRIVACY_TIER_DENIED',
        status: 403,
        error: `PRIVACY_TIER_DENIED: service "${candidate.id}" privacy_tier "${candidate.privacyTier}" is blocked for zero-PII accounts`
      };
    }

    if (fetched.fallbacks.length > 0) {
      const fbCandidates: Candidate[] = [];
      for (const fbRow of fetched.fallbacks) {
        if (!isExactUrlFallbackForPrimary(candidate.url, fbRow)) continue;
        if (isExcludedCatalogRow(fbRow) || fbRow.health_status !== 'healthy') continue;
        const fbCand = catalogRowToCandidate(fbRow, db, nowMs, true);
        if (
          fbCand &&
          fbCand.id !== candidate.id &&
          checkCandidateCaveats(ctx.auth, fbCand.capabilities, fbCand.supplyTier, fbCand.privacyTier).ok &&
          isPrivacyTierAllowed(zeroPii, fbCand.privacyTier)
        ) {
          fbCandidates.push(fbCand);
        }
      }
      if (fbCandidates.length > 0) {
        candidate.fallbacks = fbCandidates;
      }
    }

    return { ok: true, candidate };
  }

  const router = express.Router();

  // =========================================================================
  // 1. POST /v1/invoke
  // =========================================================================
  router.post('/v1/invoke', async (req: Request, res: Response) => {
    const ctx = await authenticateRequest(req, res);
    if (!ctx) return;

    const body = req.body as unknown;
    if (!isPlainObject(body)) {
      recordRequestTelemetry({ errorCode: 'VALIDATION_ERROR' }, res);
      res.status(400).json({ ok: false, error: 'VALIDATION_ERROR', detail: 'Request body must be a JSON object' });
      return;
    }
    const hasCapability = body.capability !== undefined;
    const hasServiceId = body.service_id !== undefined;
    if (hasCapability === hasServiceId) {
      recordRequestTelemetry({ errorCode: 'VALIDATION_ERROR' }, res);
      res.status(400).json({
        ok: false,
        error: 'VALIDATION_ERROR',
        detail: 'provide exactly one of capability or service_id'
      });
      return;
    }
    let capability = '';
    let serviceId: string | null = null;
    if (hasCapability) {
      capability = typeof body.capability === 'string' ? body.capability.trim() : '';
      if (!capability || capability.length > 128 || URL_SHAPED_CAPABILITY_RE.test(capability)) {
        recordRequestTelemetry({ errorCode: 'VALIDATION_ERROR' }, res);
        res.status(400).json({
          ok: false,
          error: 'VALIDATION_ERROR',
          detail: 'capability must be a non-empty capability or wrapper slug (not a URL)'
        });
        return;
      }
    } else {
      if (typeof body.service_id !== 'string') {
        recordRequestTelemetry({ errorCode: 'VALIDATION_ERROR' }, res);
        res.status(400).json({
          ok: false,
          error: 'VALIDATION_ERROR',
          detail: 'service_id must be a non-empty string'
        });
        return;
      }
      const validId = validateServiceId(body.service_id);
      if (!validId.ok) {
        recordRequestTelemetry({ errorCode: 'VALIDATION_ERROR' }, res);
        res.status(400).json({
          ok: false,
          error: 'VALIDATION_ERROR',
          detail: validId.error
        });
        return;
      }
      serviceId = validId.value;
    }
    if (body.input !== undefined && typeof body.input !== 'string') {
      recordRequestTelemetry({ errorCode: 'VALIDATION_ERROR' }, res);
      res.status(400).json({ ok: false, error: 'VALIDATION_ERROR', detail: 'input must be a string' });
      return;
    }
    if (body.params !== undefined && !isPlainObject(body.params) && !Array.isArray(body.params)) {
      recordRequestTelemetry({ errorCode: 'VALIDATION_ERROR' }, res);
      res.status(400).json({ ok: false, error: 'VALIDATION_ERROR', detail: 'params must be a JSON object or array' });
      return;
    }
    if (body.input !== undefined && body.params !== undefined) {
      recordRequestTelemetry({ errorCode: 'VALIDATION_ERROR' }, res);
      res.status(400).json({ ok: false, error: 'VALIDATION_ERROR', detail: 'provide either input or params, not both' });
      return;
    }
    const inputVal = typeof body.input === 'string' ? body.input : undefined;
    const paramsVal: Record<string, unknown> | unknown[] | undefined =
      isPlainObject(body.params) || Array.isArray(body.params) ? body.params : undefined;
    const objParams = isPlainObject(paramsVal) ? paramsVal : null;
    const hasExplicitMaxPrice = body.max_price_usd !== undefined;
    let maxPriceUsd = 1.0;
    if (hasExplicitMaxPrice) {
      if (typeof body.max_price_usd !== 'number' || !Number.isFinite(body.max_price_usd) || body.max_price_usd <= 0 || body.max_price_usd > 1000) {
        recordRequestTelemetry({ errorCode: 'VALIDATION_ERROR' }, res);
        res.status(400).json({
          ok: false,
          error: 'VALIDATION_ERROR',
          detail: 'max_price_usd must be a positive number <= 1000'
        });
        return;
      }
      maxPriceUsd = body.max_price_usd;
    }

    // Resolve canonical slug dispatch (matching mcp-meta.ts) BEFORE claiming Idempotency-Key
    let canonicalSlug: CanonicalRouteSlug | null = null;
    if (hasCapability) {
      const lowerCap = capability.toLowerCase();
      if (lowerCap === 'company-filings' || lowerCap === 'compliance-check' || lowerCap === 'crypto-market') {
        canonicalSlug = lowerCap;
      } else if (lowerCap === 'web-search' && objParams && typeof objParams.query === 'string') {
        canonicalSlug = 'web-search';
      } else if (lowerCap === 'web-scrape' && objParams && typeof objParams.url === 'string') {
        canonicalSlug = 'web-scrape';
      } else if (lowerCap === 'doc-parse' && objParams && typeof objParams.document_url === 'string') {
        canonicalSlug = 'doc-parse';
      }
    }

    let canonicalPlan: CanonicalRoutePlan | null = null;
    let canonicalBody: Record<string, unknown> | null = null;
    if (canonicalSlug !== null) {
      recordRequestTelemetry({ routeOrService: canonicalSlug }, res);
      if (inputVal !== undefined) {
        recordRequestTelemetry({ errorCode: 'VALIDATION_ERROR' }, res);
        res.status(400).json({
          ok: false,
          error: 'VALIDATION_ERROR',
          detail: 'canonical routes require structured params, not raw input'
        });
        return;
      }
      if (Array.isArray(paramsVal)) {
        recordRequestTelemetry({ errorCode: 'VALIDATION_ERROR' }, res);
        res.status(400).json({
          ok: false,
          error: 'VALIDATION_ERROR',
          detail: 'canonical routes require a JSON object for params, not an array'
        });
        return;
      }
      const rawCanonicalParams = objParams ?? {};
      const paramMax =
        typeof rawCanonicalParams.max_price_usd === 'number' && Number.isFinite(rawCanonicalParams.max_price_usd)
          ? rawCanonicalParams.max_price_usd
          : undefined;
      canonicalBody = { ...rawCanonicalParams };
      if (hasExplicitMaxPrice) {
        canonicalBody.max_price_usd =
          paramMax !== undefined ? Math.min(maxPriceUsd, paramMax) : maxPriceUsd;
      }
      const planRes = await planCanonicalRoute(canonicalSlug, canonicalBody, {
        deps: invokeDeps,
        vendorRegistry,
        routeNames: effectiveRouteNames,
        auth: ctx.auth,
        nowMs: ctx.nowMs
      });
      if (!planRes.ok) {
        recordRequestTelemetry(
          { isInvokeError: true, errorCode: planRes.code, errorSummary: planRes.error },
          res
        );
        res.status(planRes.status).json({
          ok: false,
          error: planRes.code,
          detail: sanitizePrivacyErrorText(planRes.error, secretEnv)
        });
        return;
      }
      canonicalPlan = planRes;
    } else if (serviceId !== null) {
      recordRequestTelemetry({ routeOrService: serviceId }, res);
    } else {
      const matchedSpec = vendorRegistry.get(capability);
      if (matchedSpec) {
        recordRequestTelemetry({ routeOrService: matchedSpec.slug }, res);
      }
    }

    const idemParsed = parseOptionalIdempotencyKey(req, res);
    if (!idemParsed.ok) return;
    const idemKey = idemParsed.key;
    const idemRoute = 'POST /v1/invoke';
    let idemClaimToken: string | null = null;
    let idemLeaseTimer: ReturnType<typeof setInterval> | null = null;

    if (idemKey) {
      const requestHash = createHash('sha256')
        .update(canonicalJson({ route: idemRoute, body }), 'utf8')
        .digest('hex');
      const claim = claimIdempotencyTx.immediate({
        accountId: ctx.accountId,
        route: idemRoute,
        key: idemKey,
        requestHash,
        nowMs: ctx.nowMs
      });
      if (claim.outcome === 'replay') {
        res.setHeader('Idempotency-Replayed', 'true');
        res.status(claim.statusCode).type('application/json').send(claim.responseJson);
        return;
      }
      if (claim.outcome === 'conflict') {
        recordRequestTelemetry({ errorCode: claim.error }, res);
        res.status(409).json({ ok: false, error: claim.error });
        return;
      }
      idemClaimToken = claim.claimToken;
      idemLeaseTimer = startIdemLeaseRefresh(ctx.accountId, idemRoute, idemKey, idemClaimToken);
    }

    try {
      let effectiveCapability = capability;
      let resolvedServiceCandidate: Candidate | null = null;

      if (serviceId !== null) {
        const resolved = await resolveServiceIdCandidate(serviceId, ctx);
        if (!resolved.ok) {
          if (idemClaimToken && idemKey) {
            stmtDeleteInFlightIdem.run(ctx.accountId, idemRoute, idemKey, idemClaimToken);
            idemClaimToken = null;
          }
          recordAppAttribution(db, {
            accountId: ctx.accountId,
            vkId: ctx.vkId,
            surface: 'rest',
            route: '/v1/invoke',
            attribution: ctx.attribution,
            delivered: false,
            chargedMicros: 0,
            nowMs: currentNowMs()
          });
          recordRequestTelemetry(
            { isInvokeError: true, errorCode: resolved.code, errorSummary: resolved.error },
            res
          );
          res.status(resolved.status).json({
            ok: false,
            error: resolved.code,
            detail: sanitizePrivacyErrorText(resolved.error, secretEnv)
          });
          return;
        }
        resolvedServiceCandidate = resolved.candidate;
        effectiveCapability = resolved.candidate.capabilities?.[0] ?? serviceId;
      }

      const execResult = await authContext.run(ctx.auth, () =>
        attributionContext.run(ctx.attribution, async () => {
          if (canonicalPlan && canonicalBody) {
            return executeDirectLedgerCall(invokeDeps, {
              capability: canonicalPlan.capability,
              params: canonicalBody,
              maxPriceUsd: canonicalPlan.maxPriceUsd,
              auth: ctx.auth,
              candidatesOverride: canonicalPlan.candidatesOverride,
              resolveCandidateRequest: canonicalPlan.resolveCandidateRequest,
              reserveFloorMicros: canonicalPlan.reserveFloorMicros,
              maxFailoverHops: canonicalPlan.maxFailoverHops,
              extraRoutes,
              attribution: ctx.attribution
            });
          }
          if (resolvedServiceCandidate) {
            return executeDirectLedgerCall(invokeDeps, {
              capability: effectiveCapability,
              ...(inputVal !== undefined ? { input: inputVal } : {}),
              ...(paramsVal !== undefined ? { params: paramsVal } : {}),
              maxPriceUsd,
              auth: ctx.auth,
              candidatesOverride: [resolvedServiceCandidate],
              extraRoutes,
              attribution: ctx.attribution
            });
          }
          // Direct wrapper slug lookup on in-process registry, else live discovery
          const directSpec = vendorRegistry.get(capability);
          const candidatesOverride = directSpec
            ? [buildZeroCogsCandidate(directSpec, loadActiveDegradedRoutes(db, directSpec.slug, currentNowMs()))]
            : undefined;

          const res1 = await executeDirectLedgerCall(invokeDeps, {
            capability,
            ...(inputVal !== undefined ? { input: inputVal } : {}),
            ...(paramsVal !== undefined ? { params: paramsVal } : {}),
            maxPriceUsd,
            auth: ctx.auth,
            candidatesOverride,
            extraRoutes,
            attribution: ctx.attribution
          });
          if (
            !res1.ok &&
            (res1.code === 'NO_CANDIDATES' ||
              res1.code === 'PRIVACY_TIER_FORBIDDEN' ||
              res1.code === 'VALIDATION_ERROR') &&
            !candidatesOverride &&
            !Array.isArray(paramsVal)
          ) {
            const localSpecs = vendorRegistry
              .findByCapability(capability)
              .filter((s) => isWholesaleSpecConfigured(s, config.vendorKeys));
            let fallbackSpecs = localSpecs;
            if (res1.code === 'PRIVACY_TIER_FORBIDDEN') {
              fallbackSpecs = localSpecs.filter(
                (s) => checkCandidateCaveats(ctx.auth, [s.capability], 'tier1_curated', s.privacyTier).ok
              );
            } else if (res1.code === 'VALIDATION_ERROR') {
              const zeroPii = isZeroPiiAccount(db, ctx.auth.principal);
              fallbackSpecs = localSpecs.filter(
                (s) =>
                  checkCandidateCaveats(ctx.auth, [s.capability], 'tier1_curated', s.privacyTier).ok &&
                  isPrivacyTierAllowed(zeroPii, s.privacyTier)
              );
            }
            if (fallbackSpecs.length > 0) {
              const fallbackNowMs = currentNowMs();
              return executeDirectLedgerCall(invokeDeps, {
                capability,
                ...(inputVal !== undefined ? { input: inputVal } : {}),
                ...(paramsVal !== undefined ? { params: paramsVal } : {}),
                maxPriceUsd,
                auth: ctx.auth,
                candidatesOverride: fallbackSpecs.map((s) =>
                  buildZeroCogsCandidate(s, loadActiveDegradedRoutes(db, s.slug, fallbackNowMs))
                ),
                extraRoutes,
                attribution: ctx.attribution
              });
            }
          }
          return res1;
        })
      );

      recordAppAttribution(db, {
        accountId: ctx.accountId,
        vkId: ctx.vkId,
        surface: 'rest',
        route: '/v1/invoke',
        attribution: ctx.attribution,
        delivered: execResult.ok,
        chargedMicros: execResult.ok ? execResult.chargedMicros : 0,
        nowMs: currentNowMs()
      });

      if (!execResult.ok) {
        if (idemClaimToken && idemKey) {
          stmtDeleteInFlightIdem.run(ctx.accountId, idemRoute, idemKey, idemClaimToken);
          idemClaimToken = null;
        }
        recordRequestTelemetry(
          { isInvokeError: true, errorCode: execResult.code, errorSummary: execResult.error },
          res
        );
        res.status(execResult.status).json({
          ok: false,
          error: execResult.code,
          detail: sanitizePrivacyErrorText(execResult.error, secretEnv),
          ...(execResult.receipt ? { receipt: execResult.receipt } : {})
        });
        return;
      }

      const parsedData: unknown = canonicalPlan
        ? canonicalPlan.normalizeResponse(execResult.text, execResult.serviceId)
        : parseResponseData(execResult.text);

      const billingSummary = {
        charged_usd: execResult.chargedUsd,
        charged_micros: execResult.chargedMicros,
        paid_sats: execResult.paidSats,
        latency_ms: execResult.latencyMs
      };

      const payload: Record<string, unknown> = {
        ok: true,
        capability: effectiveCapability,
        provider: {
          service_id: execResult.serviceId,
          upstream: execResult.upstream,
          rail: execResult.rail,
          route: execResult.route
        },
        data: parsedData,
        raw_text: execResult.text,
        billing: billingSummary,
        ...(execResult.receipt ? { receipt: execResult.receipt } : {})
      };

      const jsonStr = JSON.stringify(payload);
      if (idemClaimToken && idemKey) {
        const storedJsonStr =
          ctx.auth.privacyTier === 'green'
            ? JSON.stringify({
                ok: true,
                capability: effectiveCapability,
                provider: {
                  service_id: execResult.serviceId,
                  upstream: stripUrlQueryAndFragment(execResult.upstream),
                  rail: execResult.rail,
                  route: execResult.route
                },
                data: null,
                payload_redacted: true,
                billing: billingSummary,
                ...(execResult.receipt ? { receipt: execResult.receipt } : {})
              })
            : jsonStr;
        stmtCompleteIdem.run(
          200,
          storedJsonStr,
          currentNowMs() + IDEMPOTENCY_TTL_MS,
          ctx.accountId,
          idemRoute,
          idemKey,
          idemClaimToken
        );
        idemClaimToken = null;
      }
      res.status(200).type('application/json').send(jsonStr);
    } catch (err) {
      if (idemClaimToken && idemKey) {
        try {
          stmtDeleteInFlightIdem.run(ctx.accountId, idemRoute, idemKey, idemClaimToken);
        } catch {
          // ignore
        }
      }
      if (res.headersSent || res.writableEnded) return;
      recordRequestTelemetry(
        { isInvokeError: true, errorCode: 'INTERNAL_ERROR', errorSummary: (err as Error)?.message || String(err) },
        res
      );
      res.status(500).json({
        ok: false,
        error: 'INTERNAL_ERROR',
        detail: sanitizePrivacyErrorText((err as Error)?.message || String(err), secretEnv)
      });
    } finally {
      if (idemLeaseTimer !== null) {
        clearInterval(idemLeaseTimer);
        idemLeaseTimer = null;
      }
    }
  });

  // =========================================================================
  // 2. POST /v1/route/:capability (5 Flagship Canonical Failover Routes)
  // =========================================================================
  router.post('/v1/route/:capability', async (req: Request, res: Response) => {
    const ctx = await authenticateRequest(req, res);
    if (!ctx) return;

    const rawSlug = String(req.params.capability || '').trim().toLowerCase();
    if (!isCanonicalRouteSlug(rawSlug)) {
      recordRequestTelemetry({ errorCode: 'UNKNOWN_CANONICAL_ROUTE' }, res);
      res.status(404).json({ ok: false, error: 'UNKNOWN_CANONICAL_ROUTE' });
      return;
    }
    recordRequestTelemetry({ routeOrService: rawSlug }, res);

    const plan = await planCanonicalRoute(rawSlug, req.body, {
      deps: invokeDeps,
      vendorRegistry,
      routeNames: effectiveRouteNames,
      auth: ctx.auth,
      nowMs: ctx.nowMs
    });
    if (!plan.ok) {
      recordRequestTelemetry(
        { isInvokeError: true, errorCode: plan.code, errorSummary: plan.error },
        res
      );
      res.status(plan.status).json({
        ok: false,
        error: plan.code,
        detail: sanitizePrivacyErrorText(plan.error, secretEnv)
      });
      return;
    }

    const idemParsed = parseOptionalIdempotencyKey(req, res);
    if (!idemParsed.ok) return;
    const idemKey = idemParsed.key;
    const idemRoute = `POST /v1/route/${rawSlug}`;
    let idemClaimToken: string | null = null;
    let idemLeaseTimer: ReturnType<typeof setInterval> | null = null;

    if (idemKey) {
      const requestHash = createHash('sha256')
        .update(canonicalJson({ route: idemRoute, body: req.body }), 'utf8')
        .digest('hex');
      const claim = claimIdempotencyTx.immediate({
        accountId: ctx.accountId,
        route: idemRoute,
        key: idemKey,
        requestHash,
        nowMs: ctx.nowMs
      });
      if (claim.outcome === 'replay') {
        res.setHeader('Idempotency-Replayed', 'true');
        res.status(claim.statusCode).type('application/json').send(claim.responseJson);
        return;
      }
      if (claim.outcome === 'conflict') {
        recordRequestTelemetry({ errorCode: claim.error }, res);
        res.status(409).json({ ok: false, error: claim.error });
        return;
      }
      idemClaimToken = claim.claimToken;
      idemLeaseTimer = startIdemLeaseRefresh(ctx.accountId, idemRoute, idemKey, idemClaimToken);
    }

    try {
      const execResult = await authContext.run(ctx.auth, () =>
        attributionContext.run(ctx.attribution, () =>
          executeDirectLedgerCall(invokeDeps, {
            capability: plan.capability,
            params: isPlainObject(req.body) ? req.body : {},
            maxPriceUsd: plan.maxPriceUsd,
            auth: ctx.auth,
            candidatesOverride: plan.candidatesOverride,
            resolveCandidateRequest: plan.resolveCandidateRequest,
            extraRoutes,
            reserveFloorMicros: plan.reserveFloorMicros,
            maxFailoverHops: plan.maxFailoverHops,
            attribution: ctx.attribution
          })
        )
      );

      recordAppAttribution(db, {
        accountId: ctx.accountId,
        vkId: ctx.vkId,
        surface: 'rest',
        route: `/v1/route/${rawSlug}`,
        attribution: ctx.attribution,
        delivered: execResult.ok,
        chargedMicros: execResult.ok ? execResult.chargedMicros : 0,
        nowMs: currentNowMs()
      });

      if (!execResult.ok) {
        if (idemClaimToken && idemKey) {
          stmtDeleteInFlightIdem.run(ctx.accountId, idemRoute, idemKey, idemClaimToken);
          idemClaimToken = null;
        }
        recordRequestTelemetry(
          { isInvokeError: true, errorCode: execResult.code, errorSummary: execResult.error },
          res
        );
        res.status(execResult.status).json({
          ok: false,
          error: execResult.code,
          detail: sanitizePrivacyErrorText(execResult.error, secretEnv),
          ...(execResult.receipt ? { receipt: execResult.receipt } : {})
        });
        return;
      }

      const normalizedData = plan.normalizeResponse(execResult.text, execResult.serviceId);
      const billingSummary = {
        charged_usd: execResult.chargedUsd,
        charged_micros: execResult.chargedMicros,
        paid_sats: execResult.paidSats,
        latency_ms: execResult.latencyMs
      };
      const payload: Record<string, unknown> = {
        ok: true,
        route: rawSlug,
        provider: {
          service_id: execResult.serviceId,
          upstream: execResult.upstream,
          rail: execResult.rail,
          route: execResult.route
        },
        data: normalizedData,
        billing: billingSummary,
        ...(execResult.receipt ? { receipt: execResult.receipt } : {})
      };

      const jsonStr = JSON.stringify(payload);
      if (idemClaimToken && idemKey) {
        const storedJsonStr =
          ctx.auth.privacyTier === 'green'
            ? JSON.stringify({
                ok: true,
                route: rawSlug,
                provider: {
                  service_id: execResult.serviceId,
                  upstream: stripUrlQueryAndFragment(execResult.upstream),
                  rail: execResult.rail,
                  route: execResult.route
                },
                data: null,
                payload_redacted: true,
                billing: billingSummary,
                ...(execResult.receipt ? { receipt: execResult.receipt } : {})
              })
            : jsonStr;
        stmtCompleteIdem.run(
          200,
          storedJsonStr,
          currentNowMs() + IDEMPOTENCY_TTL_MS,
          ctx.accountId,
          idemRoute,
          idemKey,
          idemClaimToken
        );
        idemClaimToken = null;
      }
      res.status(200).type('application/json').send(jsonStr);
    } catch (err) {
      if (idemClaimToken && idemKey) {
        try {
          stmtDeleteInFlightIdem.run(ctx.accountId, idemRoute, idemKey, idemClaimToken);
        } catch {
          // ignore
        }
      }
      if (res.headersSent || res.writableEnded) return;
      recordRequestTelemetry(
        { isInvokeError: true, errorCode: 'INTERNAL_ERROR', errorSummary: (err as Error)?.message || String(err) },
        res
      );
      res.status(500).json({
        ok: false,
        error: 'INTERNAL_ERROR',
        detail: sanitizePrivacyErrorText((err as Error)?.message || String(err), secretEnv)
      });
    } finally {
      if (idemLeaseTimer !== null) {
        clearInterval(idemLeaseTimer);
        idemLeaseTimer = null;
      }
    }
  });

  // =========================================================================
  // 3. GET /v1/discover
  // =========================================================================
  router.get('/v1/discover', async (req: Request, res: Response) => {
    const ctx = await authenticateRequest(req, res);
    if (!ctx) return;

    if (hasBadDiscoverQuery(req)) {
      res.status(400).json({ ok: false, error: 'INVALID_QUERY' });
      return;
    }

    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (q.length > 200) {
      res.status(400).json({ ok: false, error: 'INVALID_QUERY' });
      return;
    }
    const capabilityFilter = typeof req.query.capability === 'string' ? toCapabilitySlug(req.query.capability) : '';
    if (req.query.capability !== undefined && !capabilityFilter) {
      res.status(400).json({ ok: false, error: 'INVALID_QUERY' });
      return;
    }
    let protocolFilter = '';
    if (req.query.protocol !== undefined) {
      const p = String(req.query.protocol).trim().toLowerCase();
      if (!ALLOWED_DISCOVER_PROTOCOLS.has(p)) {
        res.status(400).json({ ok: false, error: 'INVALID_QUERY' });
        return;
      }
      protocolFilter = p;
    }
    let maxPriceFilter: number | null = null;
    if (req.query.max_price_usd !== undefined) {
      const n = Number(req.query.max_price_usd);
      if (!Number.isFinite(n) || n < 0 || n > 10_000) {
        res.status(400).json({ ok: false, error: 'INVALID_QUERY' });
        return;
      }
      maxPriceFilter = n;
    }
    let limit = 25;
    if (req.query.limit !== undefined) {
      const rawLim = String(req.query.limit);
      if (!/^\d+$/.test(rawLim)) {
        res.status(400).json({ ok: false, error: 'INVALID_QUERY' });
        return;
      }
      const parsedLim = Number(rawLim);
      if (!Number.isSafeInteger(parsedLim) || parsedLim < 1 || parsedLim > 100) {
        res.status(400).json({ ok: false, error: 'INVALID_QUERY' });
        return;
      }
      limit = parsedLim;
    }

    let requestedPrivacyTier: PrivacyTier | null = null;
    if (req.query.privacy_tier !== undefined) {
      try {
        requestedPrivacyTier = parseStrictPrivacyTier(req.query.privacy_tier);
      } catch {
        res.status(400).json({ ok: false, error: 'INVALID_QUERY' });
        return;
      }
      if (
        ctx.auth.privacyTier !== null &&
        PRIVACY_TIER_RANK[requestedPrivacyTier] > PRIVACY_TIER_RANK[ctx.auth.privacyTier]
      ) {
        res.status(403).json({
          ok: false,
          error: 'PRIVACY_TIER_FORBIDDEN',
          detail: 'requested privacy_tier exceeds key policy'
        });
        return;
      }
    }
    const effectivePrivacyTier: PrivacyTier | null = requestedPrivacyTier ?? ctx.auth.privacyTier ?? null;
    const effectiveDiscoverAuth: AuthPrincipal =
      effectivePrivacyTier !== ctx.auth.privacyTier
        ? { ...ctx.auth, privacyTier: effectivePrivacyTier }
        : ctx.auth;

    const effectiveMaxPrice =
      ctx.auth.maxUsdPerRun !== null && ctx.auth.maxUsdPerRun !== undefined
        ? maxPriceFilter !== null
          ? Math.min(maxPriceFilter, ctx.auth.maxUsdPerRun)
          : ctx.auth.maxUsdPerRun
        : maxPriceFilter;

    const qLower = q.toLowerCase();
    const qSlug = q ? toCapabilitySlug(q) : '';
    const qSeq = q ? tokenizeDiscoverWords(q) : [];
    const qTokens = q ? tokenizeDiscoverQuery(q) : [];
    const discoverDeadlineWall = Date.now() + DISCOVER_UPSTREAM_TIMEOUT_MS;
    const nowMs = currentNowMs();
    const activeRoutes = getActiveRoutes();

    // 1. Local $0-COGS + active commercial wholesale catalog (scored and kept separate from directory results)
    type RestDiscoverService = {
      id: string;
      name: string;
      provider: string | null;
      description: string;
      protocol: string;
      capabilities: string[];
      supply_tier: string | null;
      resale_tier: string | null;
      privacy_tier: PrivacyTier | null;
      price_usd: number | null;
      source: 'zero-cogs' | 'wholesale' | 'directory';
    };

    const zeroPii = isZeroPiiAccount(db, ctx.accountId);
    const localCatalog = serializeZeroCogsCatalog(vendorRegistry);
    const wholesaleCatalog = serializeWholesaleCatalog(vendorRegistry, config.vendorKeys, {
      spreadBps: config.spreadBps
    });
    const combinedLocal = [
      ...localCatalog.wrappers.map((w) => ({ w, source: 'zero-cogs' as const })),
      ...wholesaleCatalog.wrappers.map((w) => ({ w, source: 'wholesale' as const }))
    ];
    const localIds = new Set(combinedLocal.map(({ w }) => w.slug));
    const scoredLocalServices: { item: RestDiscoverService; score: number; idx: number }[] = [];

    for (let idx = 0; idx < combinedLocal.length; idx++) {
      const { w, source } = combinedLocal[idx];
      const caps = [w.capability];
      if (!checkCandidateCaveats(effectiveDiscoverAuth, caps, 'tier1_curated', w.privacy_tier).ok) continue;
      if (!isPrivacyTierAllowed(zeroPii, w.privacy_tier)) continue;
      if (capabilityFilter && w.capability !== capabilityFilter && w.slug !== capabilityFilter) continue;
      if (protocolFilter && protocolFilter !== 'reseller') continue;
      if (effectiveMaxPrice !== null && w.price_usd > effectiveMaxPrice) continue;
      const score = scoreLocalDiscoverMatch(qLower, qSlug, qSeq, qTokens, {
        slug: w.slug,
        capabilities: caps,
        fields: [w.name, w.provider, w.description]
      });
      if (score <= 0) continue;
      scoredLocalServices.push({
        item: {
          id: w.slug,
          name: w.name,
          provider: w.provider,
          description: w.description,
          protocol: 'reseller',
          capabilities: caps,
          supply_tier: 'tier1_curated',
          resale_tier: w.resale_tier,
          privacy_tier: w.privacy_tier,
          price_usd: w.price_usd,
          source
        },
        score,
        idx
      });
    }
    scoredLocalServices.sort((a, b) => b.score - a.score || a.idx - b.idx);

    // 2. Bounded upstream index discovery with headroom, hygiene filtering, and semantic preservation
    const upstreamServices: RestDiscoverService[] = [];
    let rawUpstreamRows: Record<string, unknown>[] = [];
    let degraded = false;
    if (protocolFilter !== 'reseller') {
      try {
        const { v2Base } = resolveApiBases(config.indexApiBase);
        const u = new URL(`${v2Base}/discover`);
        if (q) u.searchParams.set('q', q);
        if (capabilityFilter) u.searchParams.set('capability', capabilityFilter);
        if (protocolFilter) u.searchParams.set('protocol', protocolFilter);
        if (effectiveMaxPrice !== null) u.searchParams.set('max_price_usd', String(effectiveMaxPrice));
        if (effectivePrivacyTier) u.searchParams.set('privacy_tier', effectivePrivacyTier);
        const upstreamLimit = Math.min(100, Math.max(limit * 3, 50));
        u.searchParams.set('limit', String(upstreamLimit));
        const upstreamRes = await fetchBoundedUpstreamDiscover(invokeDeps.fetchImpl, u.toString());
        if (!upstreamRes.ok) {
          degraded = true;
        } else {
          rawUpstreamRows = upstreamRes.candidates;
          const seenUpstreamIds = new Set<string>();
          for (const row of upstreamRes.candidates) {
            const id = typeof row.id === 'string' ? row.id.trim() : '';
            const wrapperSlug = typeof row.wrapper_slug === 'string' ? row.wrapper_slug.trim() : '';
            if (
              !id ||
              localIds.has(id) ||
              (wrapperSlug.length > 0 && localIds.has(wrapperSlug)) ||
              seenUpstreamIds.has(id)
            ) {
              continue;
            }
            if (!isHealthyEligibleCatalogRow(row)) continue;
            if (!isWaveASettleableCatalogRow(row)) continue;
            const caps = Array.isArray(row.capabilities)
              ? row.capabilities.filter((c): c is string => typeof c === 'string').map(toCapabilitySlug).filter(Boolean)
              : [];
            const supplyTier = typeof row.supply_tier === 'string' ? row.supply_tier.trim().toLowerCase() : null;
            const privacyTier = normalizePrivacyTier(row.privacy_tier);
            if (!checkCandidateCaveats(effectiveDiscoverAuth, caps, supplyTier, privacyTier).ok) continue;
            if (!isPrivacyTierAllowed(zeroPii, privacyTier)) continue;
            if (capabilityFilter && !caps.includes(capabilityFilter)) continue;
            const proto = typeof row.protocol === 'string' ? row.protocol : 'unknown';
            const rails = Array.isArray(row.rails)
              ? row.rails.filter((r): r is string => typeof r === 'string').map((r) => r.toLowerCase())
              : [proto.toLowerCase()];
            if (protocolFilter && !rails.includes(protocolFilter) && proto.toLowerCase() !== protocolFilter) continue;
            const priceUsd = typeof row.price_usd === 'number' && Number.isFinite(row.price_usd) ? row.price_usd : null;
            if (effectiveMaxPrice !== null && priceUsd !== null && priceUsd > effectiveMaxPrice) continue;
            seenUpstreamIds.add(id);
            upstreamServices.push({
              id,
              name: typeof row.name === 'string' ? row.name : id,
              provider: typeof row.provider === 'string' ? row.provider : null,
              description: typeof row.description === 'string' ? row.description : '',
              protocol: proto,
              capabilities: caps,
              supply_tier: supplyTier,
              resale_tier: typeof row.resale_tier === 'string' ? row.resale_tier : null,
              privacy_tier: normalizePrivacyTier(row.privacy_tier),
              price_usd: priceUsd,
              source: 'directory'
            });
          }
        }
      } catch {
        degraded = true;
      }
    }

    // 3. Dynamic canonical routes (reuse primary rows, enrich missing eligible directory routes within capped deadline)
    const directoryRowsByCapability = new Map<string, Record<string, unknown>[]>();
    for (const row of rawUpstreamRows) {
      const caps = Array.isArray(row.capabilities)
        ? row.capabilities.filter((c): c is string => typeof c === 'string').map(toCapabilitySlug).filter(Boolean)
        : [];
      const matchedCaps =
        caps.length > 0
          ? caps.filter((c) => c === 'web-search' || c === 'web-scraping')
          : capabilityFilter === 'web-search' || capabilityFilter === 'web-scraping'
            ? [capabilityFilter]
            : [];
      for (const cap of matchedCaps) {
        const list = directoryRowsByCapability.get(cap) ?? [];
        list.push(row);
        directoryRowsByCapability.set(cap, list);
      }
    }

    if (protocolFilter !== 'reseller' && !degraded) {
      const missingCaps: string[] = [];
      for (const cr of CANONICAL_ROUTE_CATALOG) {
        if (ZERO_COGS_CANONICAL_FALLBACKS[cr.slug]) continue;
        if (!checkCandidateCaveats(effectiveDiscoverAuth, cr.capabilities, cr.supply_tier, cr.privacy_tier).ok) {
          continue;
        }
        if (capabilityFilter && !cr.capabilities.includes(capabilityFilter) && cr.slug !== capabilityFilter) {
          continue;
        }
        if (protocolFilter && !cr.protocols.some((p) => p.toLowerCase() === protocolFilter)) continue;
        const baseScore = scoreLocalDiscoverMatch(qLower, qSlug, qSeq, qTokens, {
          slug: cr.slug,
          capabilities: cr.capabilities,
          fields: [cr.name, cr.description]
        });
        if (baseScore <= 0) continue;
        const cap = cr.capabilities[0];
        if ((directoryRowsByCapability.get(cap)?.length ?? 0) === 0) {
          missingCaps.push(cap);
        }
      }
      const remainingEnrichMs = Math.min(Math.max(0, discoverDeadlineWall - Date.now()), 1_500);
      if (missingCaps.length > 0 && remainingEnrichMs > 0) {
        const enrichDeadlineWall = Date.now() + remainingEnrichMs;
        const enriched = await Promise.all(
          missingCaps.map(async (cap) => ({
            cap,
            rows: await fetchCachedCapabilityRoutes(db, {
              fetchImpl: invokeDeps.fetchImpl,
              indexApiBase: config.indexApiBase,
              capability: cap,
              privacyTier: effectivePrivacyTier,
              timeoutMs: Math.max(0, enrichDeadlineWall - Date.now()),
              nowMs
            })
          }))
        );
        for (const { cap, rows } of enriched) {
          if (rows) {
            directoryRowsByCapability.set(cap, rows);
          }
        }
      }
    }

    const settleableDirRowsForBtc: Record<string, unknown>[] = [];
    for (const [cap, rows] of directoryRowsByCapability) {
      for (const r of rows) {
        const candidatesToCheck = [
          r,
          ...(Array.isArray(r.fallbacks) ? r.fallbacks.filter(isPlainObject) : [])
        ];
        for (const item of candidatesToCheck) {
          if (!isHealthyEligibleCatalogRow(item)) continue;
          const cand = catalogRowToCandidate(item, db, nowMs);
          if (!cand) continue;
          if (Array.isArray(cand.capabilities) && cand.capabilities.length > 0 && !cand.capabilities.includes(cap)) {
            continue;
          }
          if (!checkCandidateCaveats(effectiveDiscoverAuth, cand.capabilities, cand.supplyTier, cand.privacyTier).ok) {
            continue;
          }
          if (!isPrivacyTierAllowed(zeroPii, cand.privacyTier)) continue;
          if (!isCandidateSettleableOnActiveRoutes(cand, activeRoutes)) continue;
          settleableDirRowsForBtc.push(item);
        }
      }
    }
    const btcUsdForPricing = await resolveLazyBtcUsd(
      invokeDeps.btcUsd,
      settleableDirRowsForBtc,
      Math.min(Math.max(0, discoverDeadlineWall - Date.now()), 1_500),
      vendorRegistry
    );

    const resolvedCanonicalCatalog = resolveCanonicalRouteCatalogEntries({
      routerDb: db,
      vendorRegistry,
      vendorKeys: config.vendorKeys,
      spreadBps: config.spreadBps,
      zeroCogsFeeMicros: config.zeroCogsFeeMicros,
      btcUsd: btcUsdForPricing,
      auth: effectiveDiscoverAuth,
      zeroPii,
      activeRoutes,
      nowMs,
      directoryRowsByCapability
    });

    const scoredCanonicalRoutes: { item: CanonicalRouteCatalogEntry; score: number; idx: number }[] = [];
    for (let idx = 0; idx < resolvedCanonicalCatalog.length; idx++) {
      const cr = resolvedCanonicalCatalog[idx];
      if (!checkCandidateCaveats(effectiveDiscoverAuth, cr.capabilities, cr.supply_tier, cr.privacy_tier).ok) continue;
      if (capabilityFilter && !cr.capabilities.includes(capabilityFilter) && cr.slug !== capabilityFilter) continue;
      if (protocolFilter && !cr.protocols.some((p) => p.toLowerCase() === protocolFilter)) continue;
      if (effectiveMaxPrice !== null && cr.min_price_usd > effectiveMaxPrice) continue;
      const score = scoreLocalDiscoverMatch(qLower, qSlug, qSeq, qTokens, {
        slug: cr.slug,
        capabilities: cr.capabilities,
        fields: [cr.name, cr.description]
      });
      if (score <= 0) continue;
      scoredCanonicalRoutes.push({ item: cr, score, idx });
    }
    scoredCanonicalRoutes.sort((a, b) => b.score - a.score || a.idx - b.idx);
    const canonicalRoutes = scoredCanonicalRoutes.map((s) => s.item);

    const total = scoredLocalServices.length + upstreamServices.length;
    const sliced = mergeDiscoverServices({
      upstream: upstreamServices,
      local: scoredLocalServices,
      limit,
      hasQuery: qSeq.length > 0,
      scoreUpstream: (item) =>
        scoreLocalDiscoverMatch(qLower, qSlug, qSeq, qTokens, {
          slug: item.id,
          capabilities: item.capabilities,
          fields: [item.name, item.provider, item.description]
        }),
      blendRest: (up, loc, rem) => {
        if (rem <= 0) return [];
        if (loc.length === 0) return up.slice(0, rem);
        if (up.length === 0) return loc.slice(0, rem);
        if (up.length + loc.length <= rem) return [...up, ...loc];
        const targetLocal = Math.min(
          loc.length,
          rem >= 3 ? Math.max(1, Math.floor(rem / 3)) : Math.floor(rem / 2)
        );
        const dirTake = Math.min(up.length, rem - targetLocal);
        const localTake = Math.min(loc.length, rem - dirTake);
        return [...up.slice(0, dirTake), ...loc.slice(0, localTake)];
      }
    });

    recordAppAttribution(db, {
      accountId: ctx.accountId,
      vkId: ctx.vkId,
      surface: 'rest',
      route: '/v1/discover',
      attribution: ctx.attribution,
      delivered: false,
      chargedMicros: 0,
      nowMs: currentNowMs()
    });

    res.status(200).json({
      ok: true,
      canonical_routes: canonicalRoutes,
      services: sliced,
      total,
      degraded
    });
  });

  // =========================================================================
  // 4. POST /v1/quote (firm quote probe — ZERO reservations or settlements)
  // =========================================================================
  router.post('/v1/quote', async (req: Request, res: Response) => {
    const ctx = await authenticateRequest(req, res);
    if (!ctx) return;

    const body = req.body as unknown;
    if (!isPlainObject(body)) {
      recordRequestTelemetry({ errorCode: 'VALIDATION_ERROR' }, res);
      res.status(400).json({ ok: false, error: 'VALIDATION_ERROR', detail: 'Request body must be a JSON object' });
      return;
    }
    const hasCapability = body.capability !== undefined;
    const hasServiceId = body.service_id !== undefined;
    if (hasCapability === hasServiceId) {
      recordRequestTelemetry({ errorCode: 'VALIDATION_ERROR' }, res);
      res.status(400).json({
        ok: false,
        error: 'VALIDATION_ERROR',
        detail: 'provide exactly one of capability or service_id'
      });
      return;
    }
    let capability = '';
    let serviceId: string | null = null;
    if (hasCapability) {
      capability = typeof body.capability === 'string' ? body.capability.trim() : '';
      if (!capability || capability.length > 128 || URL_SHAPED_CAPABILITY_RE.test(capability)) {
        recordRequestTelemetry({ errorCode: 'VALIDATION_ERROR' }, res);
        res.status(400).json({
          ok: false,
          error: 'VALIDATION_ERROR',
          detail: 'capability must be a non-empty canonical route, capability, or wrapper slug'
        });
        return;
      }
    } else {
      if (typeof body.service_id !== 'string') {
        recordRequestTelemetry({ errorCode: 'VALIDATION_ERROR' }, res);
        res.status(400).json({
          ok: false,
          error: 'VALIDATION_ERROR',
          detail: 'service_id must be a non-empty string'
        });
        return;
      }
      const validId = validateServiceId(body.service_id);
      if (!validId.ok) {
        recordRequestTelemetry({ errorCode: 'VALIDATION_ERROR' }, res);
        res.status(400).json({
          ok: false,
          error: 'VALIDATION_ERROR',
          detail: validId.error
        });
        return;
      }
      serviceId = validId.value;
    }
    if (body.input !== undefined && typeof body.input !== 'string') {
      recordRequestTelemetry({ errorCode: 'VALIDATION_ERROR' }, res);
      res.status(400).json({ ok: false, error: 'VALIDATION_ERROR', detail: 'input must be a string' });
      return;
    }
    if (body.params !== undefined && !isPlainObject(body.params) && !Array.isArray(body.params)) {
      recordRequestTelemetry({ errorCode: 'VALIDATION_ERROR' }, res);
      res.status(400).json({ ok: false, error: 'VALIDATION_ERROR', detail: 'params must be a JSON object or array' });
      return;
    }
    if (body.input !== undefined && body.params !== undefined) {
      recordRequestTelemetry({ errorCode: 'VALIDATION_ERROR' }, res);
      res.status(400).json({ ok: false, error: 'VALIDATION_ERROR', detail: 'provide either input or params, not both' });
      return;
    }
    const inputVal = typeof body.input === 'string' ? body.input : undefined;
    const paramsVal: Record<string, unknown> | unknown[] | undefined =
      isPlainObject(body.params) || Array.isArray(body.params) ? body.params : undefined;
    const objParams = isPlainObject(paramsVal) ? paramsVal : null;
    const hasExplicitMaxPrice = body.max_price_usd !== undefined;
    let maxPriceUsd = 1.0;
    if (hasExplicitMaxPrice) {
      if (typeof body.max_price_usd !== 'number' || !Number.isFinite(body.max_price_usd) || body.max_price_usd <= 0 || body.max_price_usd > 1000) {
        recordRequestTelemetry({ errorCode: 'VALIDATION_ERROR' }, res);
        res.status(400).json({
          ok: false,
          error: 'VALIDATION_ERROR',
          detail: 'max_price_usd must be a positive number <= 1000'
        });
        return;
      }
      maxPriceUsd = body.max_price_usd;
    }

    try {
      let effectiveCapability = capability;
      let quoteRes;

      if (serviceId !== null) {
        recordRequestTelemetry({ routeOrService: serviceId }, res);
        const resolved = await resolveServiceIdCandidate(serviceId, ctx);
        if (!resolved.ok) {
          recordAppAttribution(db, {
            accountId: ctx.accountId,
            vkId: ctx.vkId,
            surface: 'rest',
            route: '/v1/quote',
            attribution: ctx.attribution,
            delivered: false,
            chargedMicros: 0,
            nowMs: currentNowMs()
          });
          recordRequestTelemetry(
            { isInvokeError: true, errorCode: resolved.code, errorSummary: resolved.error },
            res
          );
          res.status(resolved.status).json({
            ok: false,
            error: resolved.code,
            detail: sanitizePrivacyErrorText(resolved.error, secretEnv)
          });
          return;
        }
        effectiveCapability = resolved.candidate.capabilities?.[0] ?? serviceId;
        quoteRes = await authContext.run(ctx.auth, () =>
          quoteDirectCandidates(invokeDeps, {
            capability: effectiveCapability,
            ...(inputVal !== undefined ? { input: inputVal } : {}),
            ...(paramsVal !== undefined ? { params: paramsVal } : {}),
            maxPriceUsd,
            auth: ctx.auth,
            candidatesOverride: [resolved.candidate],
            extraRoutes
          })
        );
      } else {
        const lowerCap = capability.toLowerCase();
        let canonicalSlug: CanonicalRouteSlug | null = null;
        if (lowerCap === 'company-filings' || lowerCap === 'compliance-check' || lowerCap === 'crypto-market') {
          canonicalSlug = lowerCap;
        } else if (lowerCap === 'web-search' && objParams && typeof objParams.query === 'string') {
          canonicalSlug = 'web-search';
        } else if (lowerCap === 'web-scrape' && objParams && typeof objParams.url === 'string') {
          canonicalSlug = 'web-scrape';
        } else if (lowerCap === 'doc-parse' && objParams && typeof objParams.document_url === 'string') {
          canonicalSlug = 'doc-parse';
        }

        if (canonicalSlug !== null) {
          recordRequestTelemetry({ routeOrService: canonicalSlug }, res);
          if (inputVal !== undefined) {
            recordRequestTelemetry({ errorCode: 'VALIDATION_ERROR' }, res);
            res.status(400).json({
              ok: false,
              error: 'VALIDATION_ERROR',
              detail: 'canonical routes require structured params, not raw input'
            });
            return;
          }
          if (Array.isArray(paramsVal)) {
            recordRequestTelemetry({ errorCode: 'VALIDATION_ERROR' }, res);
            res.status(400).json({
              ok: false,
              error: 'VALIDATION_ERROR',
              detail: 'canonical routes require a JSON object for params, not an array'
            });
            return;
          }
          const rawCanonicalParams = objParams ?? {};
          const paramMax =
            typeof rawCanonicalParams.max_price_usd === 'number' && Number.isFinite(rawCanonicalParams.max_price_usd)
              ? rawCanonicalParams.max_price_usd
              : undefined;
          const canonicalBody: Record<string, unknown> = { ...rawCanonicalParams };
          if (hasExplicitMaxPrice) {
            canonicalBody.max_price_usd =
              paramMax !== undefined ? Math.min(maxPriceUsd, paramMax) : maxPriceUsd;
          }
          const plan = await planCanonicalRoute(canonicalSlug, canonicalBody, {
            deps: invokeDeps,
            vendorRegistry,
            routeNames: effectiveRouteNames,
            auth: ctx.auth,
            nowMs: ctx.nowMs
          });
          if (!plan.ok) {
            recordRequestTelemetry(
              { isInvokeError: true, errorCode: plan.code, errorSummary: plan.error },
              res
            );
            res.status(plan.status).json({
              ok: false,
              error: plan.code,
              detail: sanitizePrivacyErrorText(plan.error, secretEnv)
            });
            return;
          }
          quoteRes = await authContext.run(ctx.auth, () =>
            quoteDirectCandidates(invokeDeps, {
              capability: plan.capability,
              params: canonicalBody,
              maxPriceUsd: plan.maxPriceUsd,
              auth: ctx.auth,
              candidatesOverride: plan.candidatesOverride,
              resolveCandidateRequest: plan.resolveCandidateRequest,
              extraRoutes
            })
          );
        } else {
          const directSpec = vendorRegistry.get(capability);
          if (directSpec) {
            recordRequestTelemetry({ routeOrService: directSpec.slug }, res);
          }
          const candidatesOverride = directSpec
            ? [buildZeroCogsCandidate(directSpec, loadActiveDegradedRoutes(db, directSpec.slug, currentNowMs()))]
            : undefined;
          quoteRes = await authContext.run(ctx.auth, async () => {
            const q1 = await quoteDirectCandidates(invokeDeps, {
              capability,
              ...(inputVal !== undefined ? { input: inputVal } : {}),
              ...(paramsVal !== undefined ? { params: paramsVal } : {}),
              maxPriceUsd,
              auth: ctx.auth,
              candidatesOverride,
              extraRoutes
            });
            if (
              !q1.ok &&
              (q1.code === 'NO_CANDIDATES' ||
                q1.code === 'PRIVACY_TIER_FORBIDDEN' ||
                q1.code === 'VALIDATION_ERROR') &&
              !candidatesOverride &&
              !Array.isArray(paramsVal)
            ) {
              const localSpecs = vendorRegistry
                .findByCapability(capability)
                .filter((s) => isWholesaleSpecConfigured(s, config.vendorKeys));
              let fallbackSpecs = localSpecs;
              if (q1.code === 'PRIVACY_TIER_FORBIDDEN') {
                fallbackSpecs = localSpecs.filter(
                  (s) => checkCandidateCaveats(ctx.auth, [s.capability], 'tier1_curated', s.privacyTier).ok
                );
              } else if (q1.code === 'VALIDATION_ERROR') {
                const zeroPii = isZeroPiiAccount(db, ctx.auth.principal);
                fallbackSpecs = localSpecs.filter(
                  (s) =>
                    checkCandidateCaveats(ctx.auth, [s.capability], 'tier1_curated', s.privacyTier).ok &&
                    isPrivacyTierAllowed(zeroPii, s.privacyTier)
                );
              }
              if (fallbackSpecs.length > 0) {
                const fallbackNowMs = currentNowMs();
                return quoteDirectCandidates(invokeDeps, {
                  capability,
                  ...(inputVal !== undefined ? { input: inputVal } : {}),
                  ...(paramsVal !== undefined ? { params: paramsVal } : {}),
                  maxPriceUsd,
                  auth: ctx.auth,
                  candidatesOverride: fallbackSpecs.map((s) =>
                    buildZeroCogsCandidate(s, loadActiveDegradedRoutes(db, s.slug, fallbackNowMs))
                  ),
                  extraRoutes
                });
              }
            }
            return q1;
          });
        }
      }

      recordAppAttribution(db, {
        accountId: ctx.accountId,
        vkId: ctx.vkId,
        surface: 'rest',
        route: '/v1/quote',
        attribution: ctx.attribution,
        delivered: false,
        chargedMicros: 0,
        nowMs: currentNowMs()
      });

      if (!quoteRes.ok) {
        recordRequestTelemetry(
          { isInvokeError: true, errorCode: quoteRes.code, errorSummary: quoteRes.error },
          res
        );
        res.status(quoteRes.status).json({
          ok: false,
          error: quoteRes.code,
          detail: sanitizePrivacyErrorText(quoteRes.error, secretEnv)
        });
        return;
      }

      res.status(200).json({
        ok: true,
        capability: effectiveCapability,
        service_id: quoteRes.serviceId,
        upstream: quoteRes.upstream,
        rail: quoteRes.rail,
        route: quoteRes.route,
        quoted_usd: quoteRes.quotedUsd,
        quoted_micros: quoteRes.quotedMicros,
        cogs_usd: quoteRes.cogsUsd,
        expires_at: quoteRes.expiresAt,
        candidates_considered: quoteRes.candidatesConsidered
      });
    } catch (err) {
      if (res.headersSent || res.writableEnded) return;
      recordRequestTelemetry(
        { isInvokeError: true, errorCode: 'INTERNAL_ERROR', errorSummary: (err as Error)?.message || String(err) },
        res
      );
      res.status(500).json({
        ok: false,
        error: 'INTERNAL_ERROR',
        detail: sanitizePrivacyErrorText((err as Error)?.message || String(err), secretEnv)
      });
    }
  });

  // =========================================================================
  // 5. GET /v1/account/balance (accepts both <vk>.<macaroon> and Bearer 402a_*)
  // =========================================================================
  router.get('/v1/account/balance', async (req: Request, res: Response) => {
    const ctx = await authenticateReadRequest(req, res);
    if (!ctx) return;

    const bal = billingLedger.getBalance(ctx.accountId, { nowMs: ctx.nowMs }) ?? {
      accountId: ctx.accountId,
      paidMicros: 0,
      betaPaidMicros: 0,
      trialPaidMicros: 0,
      trialZeroCogsMicros: 0,
      totalMicros: 0
    };

    recordAppAttribution(db, {
      accountId: ctx.accountId,
      vkId: ctx.vkId,
      surface: 'rest',
      route: '/v1/account/balance',
      attribution: ctx.attribution,
      delivered: false,
      chargedMicros: 0,
      nowMs: currentNowMs()
    });

    res.status(200).json({
      ok: true,
      account_id: ctx.accountId,
      balance: {
        paid_usd: microsToUsd(bal.paidMicros),
        beta_paid_usd: microsToUsd(bal.betaPaidMicros),
        trial_paid_usd: microsToUsd(bal.trialPaidMicros),
        trial_zero_cogs_usd: microsToUsd(bal.trialZeroCogsMicros),
        total_usd: microsToUsd(bal.totalMicros),
        paid_micros: bal.paidMicros,
        beta_paid_micros: bal.betaPaidMicros,
        trial_paid_micros: bal.trialPaidMicros,
        trial_zero_cogs_micros: bal.trialZeroCogsMicros,
        total_micros: bal.totalMicros
      },
      key:
        ctx.authKind === 'vk_macaroon' && ctx.auth && ctx.vkId
          ? {
              vk_id: ctx.vkId,
              max_usd_per_run: ctx.auth.maxUsdPerRun,
              max_usd_daily: ctx.auth.maxUsdDaily,
              expires_at: ctx.auth.expiresAt,
              allowed_capabilities: ctx.auth.allowedCapabilities,
              allowed_tiers: ctx.auth.allowedTiers,
              privacy_tier: ctx.auth.privacyTier
            }
          : null
    });
  });

  // =========================================================================
  // 6. GET /v1/receipts/:seq/proof (accepts both <vk>.<macaroon> and Bearer 402a_*)
  // =========================================================================
  router.get('/v1/receipts/:seq/proof', async (req: Request, res: Response) => {
    const ctx = await authenticateReadRequest(req, res);
    if (!ctx) return;

    if (!receiptStore) {
      res.status(503).json({ ok: false, error: 'Merkle receipts are disabled' });
      return;
    }

    const rawSeq = req.params.seq;
    if (typeof rawSeq !== 'string' || !/^[1-9]\d*$/.test(rawSeq)) {
      res.status(400).json({ ok: false, error: 'Invalid receipt sequence number' });
      return;
    }
    const seq = Number(rawSeq);
    if (!Number.isSafeInteger(seq)) {
      res.status(400).json({ ok: false, error: 'Invalid receipt sequence number' });
      return;
    }

    try {
      const result = receiptStore.getProofWithOwner(seq);
      if (!result || !result.buyerVkId) {
        res.status(404).json({ ok: false, error: 'Receipt not found' });
        return;
      }

      const ownerRow = stmtGetVkOwner.get(result.buyerVkId) as { principal: string } | undefined;
      if (!ownerRow || ownerRow.principal !== ctx.accountId) {
        res.status(404).json({ ok: false, error: 'Receipt not found' });
        return;
      }

      recordAppAttribution(db, {
        accountId: ctx.accountId,
        vkId: ctx.vkId,
        surface: 'rest',
        route: '/v1/receipts/:seq/proof',
        attribution: ctx.attribution,
        delivered: false,
        chargedMicros: 0,
        nowMs: currentNowMs()
      });

      res.status(200).json(result.proof);
    } catch (err) {
      if (res.headersSent || res.writableEnded) return;
      res.status(500).json({
        ok: false,
        error: sanitizePrivacyErrorText((err as Error)?.message || String(err), secretEnv)
      });
    }
  });

  // =========================================================================
  // 7. Public Mullvad Account Creation & 402a_ Account Management Endpoints
  // =========================================================================
  router.post('/v1/accounts', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const nowMs = currentNowMs();
    const clientIp = extractClientIp(req);
    const ipLimit = accountCreateIpLimiter.check(clientIp, nowMs);
    if (!ipLimit.allowed) {
      recordRequestTelemetry({ errorCode: 'RATE_LIMITED' }, res);
      res.setHeader('Retry-After', String(ipLimit.retryAfterSec));
      res.status(429).json({ ok: false, error: 'RATE_LIMITED' });
      return;
    }
    try {
      const created = accountsService.createAnonymousAccount({ createSession: false });
      res.status(201).json({
        ok: true,
        account_id: created.account.account_id,
        account_token: created.account_token,
        account: created.account,
        balance: created.balance
      });
    } catch (err) {
      handleRestAccountError(res, err);
    }
  });

  router.get('/v1/account', async (req: Request, res: Response) => {
    const ctx = await authenticateAccountTokenRequest(req, res);
    if (!ctx) return;

    let historyLimit = 50;
    if (req.query.history_limit !== undefined) {
      const raw = req.query.history_limit;
      if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
        res.status(400).json({ ok: false, error: 'INVALID_QUERY' });
        return;
      }
      historyLimit = Math.min(200, Math.max(1, Number(raw)));
    }

    try {
      const dashboard = accountsService.getAccountDashboard(ctx.accountId, historyLimit);
      const billing = await stripePlans.getAccountBillingSummary(ctx.accountId, ctx.nowMs);
      res.status(200).json({ ok: true, ...dashboard, billing });
    } catch (err) {
      handleRestAccountError(res, err);
    }
  });

  router.get('/v1/account/keys', async (req: Request, res: Response) => {
    const ctx = await authenticateAccountTokenRequest(req, res);
    if (!ctx) return;
    try {
      const keys = accountsService.listKeys(ctx.accountId);
      res.status(200).json({ ok: true, keys });
    } catch (err) {
      handleRestAccountError(res, err);
    }
  });

  router.post('/v1/account/keys', async (req: Request, res: Response) => {
    const ctx = await authenticateAccountTokenRequest(req, res);
    if (!ctx) return;
    try {
      const body = isPlainObject(req.body) ? req.body : {};
      const issued = accountsService.mintKey(ctx.accountId, {
        max_usd_per_run: body.max_usd_per_run,
        max_usd_daily: body.max_usd_daily,
        expires_at: body.expires_at,
        allowed_capabilities: body.allowed_capabilities,
        allowed_tiers: body.allowed_tiers,
        privacy_tier: body.privacy_tier
      });
      res.status(201).json({ ok: true, ...issued });
    } catch (err) {
      handleRestAccountError(res, err);
    }
  });

  router.post('/v1/account/keys/attenuate', async (req: Request, res: Response) => {
    const ctx = await authenticateAccountTokenRequest(req, res);
    if (!ctx) return;
    if (!isPlainObject(req.body)) {
      recordRequestTelemetry({ errorCode: 'VALIDATION_ERROR' }, res);
      res.status(400).json({ ok: false, error: 'VALIDATION_ERROR', detail: 'Request body must be a JSON object' });
      return;
    }
    try {
      const result = accountsService.attenuateKey(ctx.accountId, {
        token: req.body.token,
        max_usd_per_run: req.body.max_usd_per_run,
        max_usd_daily: req.body.max_usd_daily,
        expires_at: req.body.expires_at,
        allowed_capabilities: req.body.allowed_capabilities,
        allowed_tiers: req.body.allowed_tiers,
        privacy_tier: req.body.privacy_tier
      });
      res.status(200).json({ ok: true, ...result });
    } catch (err) {
      handleRestAccountError(res, err);
    }
  });

  router.post('/v1/account/keys/:vkId/rotate', async (req: Request, res: Response) => {
    const ctx = await authenticateAccountTokenRequest(req, res);
    if (!ctx) return;
    try {
      const result = accountsService.rotateKey(ctx.accountId, String(req.params.vkId));
      res.status(200).json({ ok: true, ...result });
    } catch (err) {
      handleRestAccountError(res, err);
    }
  });

  router.post('/v1/account/keys/:vkId/revoke', async (req: Request, res: Response) => {
    const ctx = await authenticateAccountTokenRequest(req, res);
    if (!ctx) return;
    try {
      const result = accountsService.revokeKey(ctx.accountId, String(req.params.vkId));
      res.status(200).json({ ok: true, ...result });
    } catch (err) {
      handleRestAccountError(res, err);
    }
  });

  router.post('/v1/account/billing/checkout', async (req: Request, res: Response) => {
    const ctx = await authenticateAccountTokenRequest(req, res);
    if (!ctx) return;
    const body = isPlainObject(req.body) ? req.body : {};
    try {
      const result = await stripePlans.createCheckoutSession({
        accountId: ctx.accountId,
        kind: body.kind,
        itemId: body.item_id
      });
      res.status(200).json({ ok: true, ...result });
    } catch (err) {
      handleRestAccountError(res, err);
    }
  });

  router.post('/v1/account/billing/portal', async (req: Request, res: Response) => {
    const ctx = await authenticateAccountTokenRequest(req, res);
    if (!ctx) return;
    try {
      const result = await stripePlans.createPortalSession({ accountId: ctx.accountId });
      res.status(200).json({ ok: true, ...result });
    } catch (err) {
      handleRestAccountError(res, err);
    }
  });

  return router;
}
