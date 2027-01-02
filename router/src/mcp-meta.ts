import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import type { Database } from 'better-sqlite3';
import { authContext, isCredentialRevoked, type AuthPrincipal } from './auth.js';
import { clearRequestTelemetryError, recordRequestTelemetry } from './access-log.js';
import { secretEnvFromConfig } from './backup.js';
import { createBillingLedger, type BillingLedger } from './billing/ledger.js';
import { DEFAULT_ZERO_COGS_FEE_MICROS, formatChargedUsd } from './billing/pricing.js';
import { loadActiveDegradedRoutes } from './db.js';
import {
  isExcludedCatalogRow,
  isHealthyEligibleCatalogRow,
  mergeDiscoverServices,
  scoreLocalDiscoverMatch,
  tokenizeDiscoverQuery,
  tokenizeDiscoverWords
} from './discover-helpers.js';
import { PRIVACY_TIER_RANK, type PrivacyTier } from './macaroon.js';
import {
  buildAnonymizedUpstreamHeaders,
  sanitizePrivacyErrorText,
  UNIFORM_ROUTER_USER_AGENT
} from './privacy/headers.js';
import { isWaveASettleableCandidate, resolveApiBases, toCapabilitySlug, type Candidate } from './quote.js';
import type { ReceiptProofResponse } from './receipts.js';
import {
  buildZeroCogsCandidate,
  CANONICAL_ROUTE_CATALOG,
  CANONICAL_ROUTE_SLUGS,
  isCanonicalRouteSlug,
  planCanonicalRoute,
  type CanonicalRouteCatalogEntry,
  type CanonicalRouteSlug
} from './routes/canonical-routes.js';
import type { Route } from './routes/index.js';
import { recordAppAttribution } from './routes/rest-v1.js';
import { createSaasResellerRoute } from './routes/saas-reseller.js';
import { microsToUsd, SqliteSpendCapStore, usdToMicros, type SpendCapStore } from './spend-caps.js';
import {
  attributionContext,
  checkCandidateCaveats,
  errResult,
  executeDirectLedgerCall,
  executeLegacyInvoke,
  isTokenExpired,
  isZeroPiiAccount,
  killSwitchMessage,
  parseResponseData,
  principalOf,
  quoteDirectCandidates,
  receiptSchema,
  type AttributionInfo,
  type InvokeDeps,
  type McpReqSurface
} from './tools/invoke.js';
import {
  isPrivacyTierAllowed,
  normalizePrivacyTier,
  type VendorRegistry,
  type VendorWrapperSpec
} from './vendors/registry.js';
import { createDefaultZeroCogsRegistry, serializeZeroCogsCatalog } from './vendors/zero-cogs/index.js';
import {
  computeWholesaleBuyerPriceMicros,
  isWholesaleSpecConfigured,
  registerPaidGreenWrappers,
  serializeWholesaleCatalog
} from './vendors/paid-green/index.js';

const ACCOUNT_ID_RE = /^acct_[0-9a-f]{32}$/;
const SERVICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const FORBIDDEN_URL_SCHEME_RE = /^(?:https?|ftp|file|data|javascript|vbscript):/i;
const URL_SHAPED_CAPABILITY_RE = /(?:^[a-z][a-z0-9+.-]*:\/\/)|:\/\//i;

const DEFAULT_DISCOVER_TIMEOUT_MS = 1_400;
const UPSTREAM_MAX_BYTES = 512 * 1024;
const DISCOVER_CACHE_TTL_MS = 30_000;
const DISCOVER_CACHE_MAX_ENTRIES = 256;
const MAX_INPUT_SCHEMA_BYTES = 32 * 1024;

const CURATED_VERIFIED_TIERS = new Set(['tier1_curated', 'curated', 'verified']);

const ZERO_COGS_CANONICAL_FALLBACKS: Partial<Record<CanonicalRouteSlug, readonly string[]>> = {
  'company-filings': ['sec-edgar-submissions', 'sec-edgar-fulltext-search', 'gleif-lei-lookup', 'gleif-lei-search', 'fr-annuaire-entreprises'],
  'compliance-check': ['ofac-sdn-screen', 'eu-vies-vat-check', 'cisa-kev-search'],
  'crypto-market': ['hyperliquid-mids', 'hyperliquid-perp-meta', 'hyperliquid-candles', 'mempool-fees', 'mempool-address', 'evm-rpc-address', 'blockscout-address'],
  'doc-parse': ['mistral-ocr', 'reducto-parse', 'mathpix-ocr', 'docling-parse']
};

interface DiscoverCacheEntry {
  rows: Record<string, unknown>[];
  expiresAt: number;
}

const discoverCachesByDb = new WeakMap<Database, Map<string, DiscoverCacheEntry>>();

function getDiscoverCache(db: Database): Map<string, DiscoverCacheEntry> {
  let cache = discoverCachesByDb.get(db);
  if (!cache) {
    cache = new Map();
    discoverCachesByDb.set(db, cache);
  }
  return cache;
}

function getCachedDiscoverRows(db: Database, urlKey: string, nowMs: number): Record<string, unknown>[] | null {
  const cache = getDiscoverCache(db);
  const entry = cache.get(urlKey);
  if (!entry) return null;
  if (nowMs >= entry.expiresAt) {
    cache.delete(urlKey);
    return null;
  }
  return entry.rows;
}

function setCachedDiscoverRows(db: Database, urlKey: string, rows: Record<string, unknown>[], nowMs: number): void {
  const cache = getDiscoverCache(db);
  if (!cache.has(urlKey) && cache.size >= DISCOVER_CACHE_MAX_ENTRIES) {
    for (const [k, v] of cache) {
      if (nowMs >= v.expiresAt) cache.delete(k);
    }
    if (cache.size >= DISCOVER_CACHE_MAX_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  }
  cache.set(urlKey, { rows, expiresAt: nowMs + DISCOVER_CACHE_TTL_MS });
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function asNullableNumber(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  return null;
}

function asNullableString(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isTruthyFlag(val: unknown): boolean {
  return val === true || val === 1;
}

function normalizeCapabilitiesList(raw: unknown): string[] {
  let items: unknown[] = [];
  if (Array.isArray(raw)) {
    items = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (Array.isArray(parsed)) items = parsed;
      } catch {
        items = [];
      }
    } else if (trimmed.length > 0) {
      items = trimmed.split(',');
    }
  }
  const slugs = new Set<string>();
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const slug = toCapabilitySlug(item);
    if (slug) slugs.add(slug);
  }
  return [...slugs];
}

function normalizeRailsList(row: Record<string, unknown>): string[] {
  if (Array.isArray(row.rails) && row.rails.length > 0) {
    const out: string[] = [];
    for (const r of row.rails) {
      if (typeof r !== 'string') continue;
      const t = r.trim();
      if (!t) continue;
      if (t.toLowerCase() === 'both') {
        out.push('L402', 'x402');
      } else {
        out.push(t);
      }
    }
    if (out.length > 0) return out;
  }
  if (typeof row.protocol === 'string') {
    const p = row.protocol.trim();
    if (!p) return [];
    if (p.toLowerCase() === 'both') return ['L402', 'x402'];
    return [p];
  }
  return [];
}

function parseBoundedInputSchema(raw: unknown): Record<string, unknown> | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || Buffer.byteLength(trimmed, 'utf8') > MAX_INPUT_SCHEMA_BYTES) return null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return isPlainObject(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  if (isPlainObject(raw)) {
    try {
      return Buffer.byteLength(JSON.stringify(raw), 'utf8') <= MAX_INPUT_SCHEMA_BYTES ? raw : null;
    } catch {
      return null;
    }
  }
  return null;
}

function normalizeSupplyTier(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function isCuratedOrVerifiedRow(row: Record<string, unknown>): boolean {
  const tier = normalizeSupplyTier(row.supply_tier);
  if (tier && CURATED_VERIFIED_TIERS.has(tier)) return true;
  if (isTruthyFlag(row.verified) || isTruthyFlag(row.domain_verified) || isTruthyFlag(row.delivery_verified)) {
    return true;
  }
  return false;
}

function validateServiceId(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed !== raw ||
    !SERVICE_ID_RE.test(trimmed) ||
    trimmed.includes('..') ||
    FORBIDDEN_URL_SCHEME_RE.test(trimmed)
  ) {
    return {
      ok: false,
      error: 'VALIDATION_ERROR: service_id must match /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/ without traversal or URL schemes'
    };
  }
  return { ok: true, value: trimmed };
}

async function fetchBoundedJson(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number
): Promise<{ ok: true; status: number; body: unknown } | { ok: false; status: number | null; reason: string }> {
  if (timeoutMs <= 0) {
    return { ok: false, status: null, reason: 'timeout' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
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
    if (res.status < 200 || res.status >= 300) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, status: res.status, reason: `http_${res.status}` };
    }
    const cl = res.headers.get('content-length');
    if (cl && Number.isFinite(Number(cl)) && Number(cl) > UPSTREAM_MAX_BYTES) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, status: res.status, reason: 'body_too_large' };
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
          if (total > UPSTREAM_MAX_BYTES) {
            await reader.cancel().catch(() => {});
            return { ok: false, status: res.status, reason: 'body_too_large' };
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
      if (Buffer.byteLength(text, 'utf8') > UPSTREAM_MAX_BYTES) {
        return { ok: false, status: res.status, reason: 'body_too_large' };
      }
    }

    const parsed: unknown = JSON.parse(text);
    return { ok: true, status: res.status, body: parsed };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, status: null, reason: msg };
  } finally {
    clearTimeout(timer);
  }
}

function buildTelemetryFromRow(row: Record<string, unknown> | null): {
  delivery_verified: boolean | null;
  delivery_rate: number | null;
  outcomes_count: number;
  loss_sats: number;
  latency_p50_ms: number | null;
  reliability_score: number | null;
} {
  if (!row) {
    return {
      delivery_verified: null,
      delivery_rate: null,
      outcomes_count: 0,
      loss_sats: 0,
      latency_p50_ms: null,
      reliability_score: null
    };
  }
  const deliveryVerified =
    typeof row.delivery_verified === 'boolean'
      ? row.delivery_verified
      : row.delivery_verified === 1
        ? true
        : row.delivery_verified === 0
          ? false
          : null;
  return {
    delivery_verified: deliveryVerified,
    delivery_rate: asNullableNumber(row.delivery_rate),
    outcomes_count: Math.max(0, Math.trunc(asNullableNumber(row.outcomes_count) ?? 0)),
    loss_sats: Math.max(0, Math.trunc(asNullableNumber(row.loss_sats) ?? 0)),
    latency_p50_ms: asNullableNumber(row.latency_p50_ms),
    reliability_score: asNullableNumber(row.reliability_score)
  };
}

function isWaveASettleableCatalogRow(row: Record<string, unknown>): boolean {
  return isWaveASettleableCandidate({
    resaleTier: normalizeSupplyTier(row.resale_tier),
    protocol: asNullableString(row.protocol),
    rails: normalizeRailsList(row),
    paymentNetwork: asNullableString(row.payment_network),
    paymentAsset: asNullableString(row.payment_asset),
    mppIntent: asNullableString(row.mpp_intent)
  });
}

function catalogRowToCandidate(
  row: Record<string, unknown>,
  db: Database,
  nowMs: number,
  fallback = false
): Candidate | null {
  const id = asNullableString(row.id);
  const url = asNullableString(row.url);
  if (!id || !url) return null;
  if (!isHealthyEligibleCatalogRow(row)) return null;

  const rails = normalizeRailsList(row);
  const priceSats = Math.max(0, Math.trunc(asNullableNumber(row.price_sats) ?? 0));
  const degradedRoutes = loadActiveDegradedRoutes(db, id, nowMs);
  const resaleTier = normalizeSupplyTier(row.resale_tier);
  const wrapperSlug = asNullableString(row.wrapper_slug);
  const paymentNetwork = asNullableString(row.payment_network);
  const paymentAsset = asNullableString(row.payment_asset);
  const mppIntent = asNullableString(row.mpp_intent);

  const candidate: Candidate = {
    id,
    name: asNullableString(row.name) ?? url,
    url,
    priceSats,
    latencyMs: asNullableNumber(row.latency_p50_ms),
    httpMethod: asNullableString(row.http_method) ?? 'GET',
    score: asNullableNumber(row.authority_score) ?? 0,
    fallback,
    degradedRoutes,
    belowCatalogFloor: false,
    protocol: asNullableString(row.protocol) ?? undefined,
    rails,
    ...(paymentNetwork !== null ? { paymentNetwork } : {}),
    ...(paymentAsset !== null ? { paymentAsset } : {}),
    ...(mppIntent !== null ? { mppIntent } : {}),
    deliveryRate: asNullableNumber(row.delivery_rate),
    deliveryVerified: isTruthyFlag(row.delivery_verified),
    capabilities: normalizeCapabilitiesList(row.capabilities),
    supplyTier: normalizeSupplyTier(row.supply_tier),
    privacyTier: normalizePrivacyTier(row.privacy_tier),
    inputSchema: parseBoundedInputSchema(row.input_schema),
    ...(resaleTier ? { resaleTier } : {}),
    ...(wrapperSlug ? { wrapperSlug } : {})
  };
  if (!isWaveASettleableCandidate(candidate)) return null;
  return candidate;
}

function fallbackDescriptorFromRow(row: Record<string, unknown>, idx: number) {
  return {
    id: asNullableString(row.id) ?? `fallback-${idx}`,
    name: asNullableString(row.name) ?? asNullableString(row.id) ?? 'unknown',
    url: asNullableString(row.url),
    protocol: asNullableString(row.protocol),
    price_usd: asNullableNumber(row.price_usd),
    hops: asNullableNumber(row.hops) ?? idx + 1,
    priority: asNullableNumber(row.priority) ?? idx + 1
  };
}

function computeWrapperBuyerPriceUsd(
  spec: VendorWrapperSpec,
  spreadBps?: number,
  zeroCogsFeeMicros: number = DEFAULT_ZERO_COGS_FEE_MICROS
): number {
  if (spec.resaleTier === 'commercial_wholesale') {
    return microsToUsd(computeWholesaleBuyerPriceMicros(spec, spreadBps));
  }
  return microsToUsd(usdToMicros(spec.priceUsd, { allowZero: true }) || zeroCogsFeeMicros);
}

function fallbackDescriptorFromSpec(
  spec: VendorWrapperSpec,
  idx: number,
  spreadBps?: number,
  zeroCogsFeeMicros: number = DEFAULT_ZERO_COGS_FEE_MICROS
) {
  return {
    id: spec.slug,
    name: spec.name,
    url: spec.upstreamBaseUrl,
    protocol: 'reseller',
    price_usd: computeWrapperBuyerPriceUsd(spec, spreadBps, zeroCogsFeeMicros),
    hops: idx + 1,
    priority: idx + 1
  };
}

function fallbackDescriptorFromCandidate(c: Candidate, idx: number) {
  return {
    id: c.id,
    name: c.name,
    url: c.url,
    protocol: c.protocol ?? c.rails?.[0] ?? null,
    price_usd: null as number | null,
    hops: idx + 1,
    priority: idx + 1
  };
}

// =========================================================================
// Tool Input Schemas
// =========================================================================

const discoverInputSchema = z
  .object({
    q: z.string().max(200).optional(),
    capability: z.string().max(128).optional(),
    protocol: z.enum(['l402', 'x402', 'mpp', 'reseller']).optional(),
    privacy_tier: z.enum(['green', 'yellow', 'red']).optional(),
    max_price_usd: z.number().finite().min(0).max(10_000).optional(),
    include_unverified: z.boolean().optional().default(false),
    limit: z.number().int().min(1).max(50).optional().default(15)
  })
  .strict();

type DiscoverArgs = z.infer<typeof discoverInputSchema>;

const describeAndQuoteInputSchema = z
  .object({
    route: z.enum(CANONICAL_ROUTE_SLUGS).optional(),
    capability: z.string().max(128).optional(),
    service_id: z.string().max(128).optional(),
    input: z.string().optional(),
    params: z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())]).optional(),
    max_price_usd: z.number().finite().positive().max(1000).optional()
  })
  .strict();

type DescribeAndQuoteArgs = z.infer<typeof describeAndQuoteInputSchema>;

const metaInvokeInputSchema = z
  .object({
    capability: z.string().max(128).optional(),
    service_id: z.string().max(128).optional(),
    route: z.enum(CANONICAL_ROUTE_SLUGS).optional(),
    input: z.string().optional(),
    params: z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())]).optional(),
    max_price_usd: z.number().finite().positive().max(1000).optional()
  })
  .strict();

type MetaInvokeArgs = z.infer<typeof metaInvokeInputSchema>;

const accountStatusInputSchema = z
  .object({
    receipts_limit: z.number().int().min(0).max(100).optional().default(10),
    before_seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
    receipt_seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional()
  })
  .strict();

type AccountStatusArgs = z.infer<typeof accountStatusInputSchema>;

// =========================================================================
// Main Registration Entry Point
// =========================================================================

export function registerMetaRouterTools(server: McpServer, deps: InvokeDeps): void {
  const spendCapStore: SpendCapStore =
    deps.spendCapStore ??
    new SqliteSpendCapStore(deps.routerDb, {
      maxDailyRefundCount: deps.config.maxDailyRefundCount,
      maxDailyRefundUsd: deps.config.maxDailyRefundUsd,
      reservationTtlMs: deps.config.reservationTtlMs
    });
  const billingLedger: BillingLedger =
    deps.billingLedger ??
    createBillingLedger(deps.routerDb, {
      trialDailyCogsCapMicros: deps.config.trialDailyCogsCapMicros
    });
  const vendorRegistry: VendorRegistry =
    deps.vendorRegistry ??
    (() => {
      const reg = createDefaultZeroCogsRegistry(
        deps.config.zeroCogsKeys ?? { openMeteoCommercialApiKey: deps.config.openMeteoCommercialApiKey }
      );
      registerPaidGreenWrappers(reg, {
        vendorKeys: deps.config.vendorKeys,
        privacyTenantSalt: deps.config.privacyTenantSalt,
        doclingBaseUrl: deps.config.doclingBaseUrl
      });
      return reg;
    })();
  const saasResellerRoute: Route =
    deps.saasResellerRoute ??
    deps.routes.find((r) => r.name === 'saas-reseller') ??
    createSaasResellerRoute({
      registry: vendorRegistry,
      vendorKeys: deps.config.vendorKeys,
      privacyTenantSalt: deps.config.privacyTenantSalt,
      privacyTenantEpoch: deps.config.privacyTenantEpoch,
      openMeteoCommercialApiKey: deps.config.openMeteoCommercialApiKey,
      zeroCogsKeys: deps.config.zeroCogsKeys,
      fetchImpl: deps.fetchImpl,
      resolveDns: deps.resolveDns,
      nowMs: deps.nowMs
    });
  const extraRoutes = [saasResellerRoute];
  const effectiveRouteNames = [
    ...new Set([...deps.routes.map((r) => r.name), saasResellerRoute.name])
  ];
  const discoverTimeoutMs =
    typeof deps.mcpDiscoverTimeoutMs === 'number' &&
    Number.isFinite(deps.mcpDiscoverTimeoutMs) &&
    deps.mcpDiscoverTimeoutMs > 0
      ? Math.min(1_499, deps.mcpDiscoverTimeoutMs)
      : DEFAULT_DISCOVER_TIMEOUT_MS;

  const currentNowMs = () => (deps.nowMs ? deps.nowMs() : Date.now());
  const secretEnv = secretEnvFromConfig(deps.config);
  const stmtGetAccount = deps.routerDb.prepare(
    'SELECT account_id, frozen_at_ms FROM accounts WHERE account_id = ?'
  );
  const stmtGetVkOwner = deps.routerDb.prepare(
    'SELECT principal FROM verification_keys WHERE vk_id = ?'
  );
  const recentReceiptsSelectCols = `
    SELECT
      sl.id AS ledger_id,
      sl.vk_id AS buyer_vk_id,
      sl.service_id,
      sl.upstream,
      sl.rail,
      sl.route,
      sl.charged_usd,
      sl.delivered,
      sl.loss_sats,
      sl.latency_ms,
      sl.failure_reason,
      sl.resolved_at,
      sl.created_at,
      mr.seq AS receipt_seq,
      mr.leaf_hash,
      mr.tree_root,
      mr.signature,
      mr.public_key_id
    FROM spend_ledger sl
    LEFT JOIN merkle_receipts mr ON mr.ledger_id = sl.id`;
  const stmtListRecentReceipts = deps.routerDb.prepare(
    `${recentReceiptsSelectCols}
     WHERE sl.principal = ?
     ORDER BY mr.seq DESC, sl.id DESC
     LIMIT ?`
  );
  const stmtListRecentReceiptsBeforeSeq = deps.routerDb.prepare(
    `${recentReceiptsSelectCols}
     WHERE sl.principal = ? AND mr.seq IS NOT NULL AND mr.seq < ?
     ORDER BY mr.seq DESC, sl.id DESC
     LIMIT ?`
  );

  const effectiveDeps: InvokeDeps = {
    ...deps,
    spendCapStore,
    billingLedger,
    vendorRegistry,
    saasResellerRoute
  };

  function getAttribution(): AttributionInfo {
    return attributionContext.getStore() ?? { appReferer: null, appTitle: null };
  }

  function recordToolAttribution(
    auth: AuthPrincipal | undefined,
    toolName: string,
    delivered: boolean,
    chargedMicros: number
  ): void {
    if (!auth) return;
    if (auth.privacyTier === 'green') return;
    const attribution = getAttribution();
    if (!attribution.appReferer && !attribution.appTitle) return;
    recordAppAttribution(deps.routerDb, {
      accountId: auth.principal,
      vkId: auth.vkId,
      surface: 'mcp',
      route: `/mcp/${toolName}`,
      attribution,
      delivered,
      chargedMicros,
      nowMs: currentNowMs()
    });
  }

  async function enforceCommonAccessGuards(
    auth: AuthPrincipal | undefined,
    mcpReq: McpReqSurface
  ): Promise<ReturnType<typeof errResult> | null> {
    const nowMs = currentNowMs();
    if (isTokenExpired(auth, nowMs)) {
      return errResult('TOKEN_EXPIRED: delegated token has expired');
    }
    if (isCredentialRevoked(deps.routerDb, auth)) {
      return errResult('TOKEN_REVOKED: credential has been revoked');
    }
    if (auth?.principal) {
      const account = stmtGetAccount.get(auth.principal) as
        | { account_id: string; frozen_at_ms: number | null }
        | undefined;
      if (account && account.frozen_at_ms !== null) {
        return errResult('ACCOUNT_FROZEN: account is frozen');
      }
    }
    const principal = auth?.principal ?? principalOf(mcpReq);
    const ks = await spendCapStore.isKilled({ principal, vkId: auth?.vkId ?? null });
    if (ks.killed) {
      return errResult(killSwitchMessage(ks));
    }
    return null;
  }

  function requireLedgerVkAuth(
    auth: AuthPrincipal | undefined,
    requireAccountsRow: boolean
  ): { ok: true; auth: AuthPrincipal } | { ok: false; res: ReturnType<typeof errResult> } {
    if (!auth || auth.authKind !== 'vk_macaroon' || !auth.vkId) {
      return {
        ok: false,
        res: errResult('AUTH_REQUIRED: a valid <vk>.<macaroon> Bearer token is required')
      };
    }
    if (requireAccountsRow) {
      if (!ACCOUNT_ID_RE.test(auth.principal)) {
        return {
          ok: false,
          res: errResult('AUTH_REQUIRED: a valid account-backed <vk>.<macaroon> Bearer token is required')
        };
      }
      const account = stmtGetAccount.get(auth.principal) as
        | { account_id: string; frozen_at_ms: number | null }
        | undefined;
      if (!account) {
        return {
          ok: false,
          res: errResult('AUTH_REQUIRED: no active account found for this credential')
        };
      }
      if (account.frozen_at_ms !== null) {
        return {
          ok: false,
          res: errResult('ACCOUNT_FROZEN: account is frozen')
        };
      }
    } else {
      const account = stmtGetAccount.get(auth.principal) as
        | { account_id: string; frozen_at_ms: number | null }
        | undefined;
      if (account && account.frozen_at_ms !== null) {
        return {
          ok: false,
          res: errResult('ACCOUNT_FROZEN: account is frozen')
        };
      }
      if (!account && !billingLedger.hasAccount(auth.principal)) {
        return {
          ok: false,
          res: errResult('AUTH_REQUIRED: an active ledger account is required for this operation')
        };
      }
    }
    return { ok: true, auth };
  }

  async function fetchUpstreamDiscoverRows(params: {
    capabilitySlug: string;
    q: string;
    protocol?: string;
    maxPriceUsd?: number | null;
    privacyTier?: PrivacyTier | null;
    limit?: number;
    timeoutMs: number;
  }): Promise<{ ok: true; rows: Record<string, unknown>[] } | { ok: false }> {
    const { v1Base, v2Base } = resolveApiBases(deps.config.indexApiBase);
    const startWall = Date.now();
    const deadlineWall = startWall + params.timeoutMs;
    const nowMs = currentNowMs();
    const protoParam =
      params.protocol && params.protocol !== 'reseller' ? params.protocol : '';
    const maxPriceParam =
      typeof params.maxPriceUsd === 'number' && Number.isFinite(params.maxPriceUsd)
        ? String(params.maxPriceUsd)
        : '';
    const privacyParam = params.privacyTier ?? '';
    const limitParam = String(params.limit ?? 100);

    const readCachedOrFetch = async (
      url: string,
      extract: (body: Record<string, unknown>) => Record<string, unknown>[] | null
    ): Promise<{ ok: true; rows: Record<string, unknown>[] } | { ok: false; status: number | null }> => {
      const cached = getCachedDiscoverRows(deps.routerDb, url, nowMs);
      if (cached) return { ok: true, rows: cached };

      const remaining = deadlineWall - Date.now();
      const fetched = await fetchBoundedJson(deps.fetchImpl, url, remaining);
      if (!fetched.ok) return { ok: false, status: fetched.status };
      if (!isPlainObject(fetched.body)) return { ok: false, status: fetched.status };
      const rows = extract(fetched.body);
      if (!rows) return { ok: false, status: fetched.status };
      setCachedDiscoverRows(deps.routerDb, url, rows, nowMs);
      return { ok: true, rows };
    };

    if (params.capabilitySlug) {
      const routesUrl = new URL(`${v1Base}/capabilities/${encodeURIComponent(params.capabilitySlug)}/routes`);
      routesUrl.searchParams.set('limit', limitParam);
      if (protoParam) routesUrl.searchParams.set('protocol', protoParam);
      if (maxPriceParam) routesUrl.searchParams.set('max_price_usd', maxPriceParam);
      if (privacyParam) routesUrl.searchParams.set('privacy_tier', privacyParam);
      const routesRes = await readCachedOrFetch(routesUrl.toString(), (body) =>
        Array.isArray(body.routes) ? body.routes.filter(isPlainObject) : null
      );
      if (routesRes.ok && routesRes.rows.length > 0) {
        return { ok: true, rows: routesRes.rows };
      }
      // Fall back to /v2/discover only on empty routes or 404; immediately degrade on timeout/402/429/5xx
      const shouldFallback = (routesRes.ok && routesRes.rows.length === 0) || (!routesRes.ok && routesRes.status === 404);
      if (!shouldFallback) {
        return { ok: false };
      }
      const discoverUrl = new URL(`${v2Base}/discover`);
      discoverUrl.searchParams.set('capability', params.capabilitySlug);
      if (protoParam) discoverUrl.searchParams.set('protocol', protoParam);
      if (maxPriceParam) discoverUrl.searchParams.set('max_price_usd', maxPriceParam);
      if (privacyParam) discoverUrl.searchParams.set('privacy_tier', privacyParam);
      discoverUrl.searchParams.set('limit', limitParam);
      const fallbackRes = await readCachedOrFetch(discoverUrl.toString(), (body) =>
        Array.isArray(body.candidates) ? body.candidates.filter(isPlainObject) : null
      );
      return fallbackRes.ok ? { ok: true, rows: fallbackRes.rows } : { ok: false };
    }

    const discoverUrl = new URL(`${v2Base}/discover`);
    if (params.q) discoverUrl.searchParams.set('q', params.q);
    if (protoParam) discoverUrl.searchParams.set('protocol', protoParam);
    if (maxPriceParam) discoverUrl.searchParams.set('max_price_usd', maxPriceParam);
    if (privacyParam) discoverUrl.searchParams.set('privacy_tier', privacyParam);
    discoverUrl.searchParams.set('limit', limitParam);
    const discoverRes = await readCachedOrFetch(discoverUrl.toString(), (body) =>
      Array.isArray(body.candidates) ? body.candidates.filter(isPlainObject) : null
    );
    return discoverRes.ok ? { ok: true, rows: discoverRes.rows } : { ok: false };
  }

  async function fetchServiceWithFallbacks(
    serviceId: string,
    timeoutMs: number,
    privacyTier?: PrivacyTier | null
  ): Promise<
    | { ok: true; row: Record<string, unknown>; fallbacks: Record<string, unknown>[] }
    | { ok: false; code: string; message: string }
  > {
    const { v1Base } = resolveApiBases(deps.config.indexApiBase);
    const deadlineWall = Date.now() + timeoutMs;
    const svcUrl = `${v1Base}/services/${encodeURIComponent(serviceId)}`;
    const svcRes = await fetchBoundedJson(deps.fetchImpl, svcUrl, deadlineWall - Date.now());
    if (!svcRes.ok) {
      if (svcRes.status === 404) {
        return { ok: false, code: 'SERVICE_NOT_FOUND', message: `Service "${serviceId}" not found` };
      }
      return {
        ok: false,
        code: 'UPSTREAM_FAILED',
        message: `Failed to fetch service "${serviceId}" (${svcRes.reason})`
      };
    }
    if (!isPlainObject(svcRes.body)) {
      return { ok: false, code: 'UPSTREAM_FAILED', message: `Malformed service response for "${serviceId}"` };
    }
    const row = svcRes.body;
    if (isExcludedCatalogRow(row)) {
      return {
        ok: false,
        code: 'SERVICE_UNAVAILABLE',
        message: `Service "${serviceId}" is quarantined, template, demo, or inactive`
      };
    }
    if (row.health_status !== 'healthy') {
      return {
        ok: false,
        code: 'SERVICE_UNHEALTHY',
        message: `Service "${serviceId}" is not healthy (status: ${String(row.health_status ?? 'unknown')})`
      };
    }

    let fallbacks: Record<string, unknown>[] = [];
    const rem = deadlineWall - Date.now();
    if (rem > 25) {
      const fbUrl = new URL(`${v1Base}/services/${encodeURIComponent(serviceId)}/fallbacks`);
      fbUrl.searchParams.set('limit', '5');
      if (privacyTier) fbUrl.searchParams.set('privacy_tier', privacyTier);
      const fbRes = await fetchBoundedJson(deps.fetchImpl, fbUrl.toString(), rem);
      if (fbRes.ok && isPlainObject(fbRes.body) && Array.isArray(fbRes.body.fallbacks)) {
        fallbacks = fbRes.body.fallbacks.filter(isPlainObject);
      }
    }

    return { ok: true, row, fallbacks };
  }

  function makeReadOnlyQuoteAuth(auth: AuthPrincipal | undefined, mcpReq: McpReqSurface): AuthPrincipal {
    if (auth) return auth;
    return {
      principal: principalOf(mcpReq),
      authKind: 'legacy_402r',
      vkId: null,
      tokenHash: null,
      maxSatsPerJob: null,
      maxTotalSats: null,
      maxUsdPerRun: null,
      maxUsdDaily: null,
      expiresAt: null,
      expiresAtMs: null,
      allowedCapabilities: null,
      allowedTiers: null,
      privacyTier: null,
      reputationWeight: 0
    };
  }

  // =========================================================================
  // Tool 1: discover
  // =========================================================================
  server.registerTool(
    'discover',
    {
      description:
        'Discover curated, verified paid APIs, canonical /v1/route/* endpoints, and $0-COGS wrappers ' +
        'across L402, x402, MPP, and reseller protocols. Enforces API key caveats including privacy_tier=green ' +
        'zero-PII filtering and degrades cleanly on upstream timeout.',
      inputSchema: discoverInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false
      }
    },
    async (args: DiscoverArgs, ctx: unknown) => {
      const mcpReq = (ctx as { mcpReq?: McpReqSurface }).mcpReq ?? {};
      const auth = authContext.getStore();
      const guardErr = await enforceCommonAccessGuards(auth, mcpReq);
      if (guardErr) return guardErr;

      const q = typeof args.q === 'string' ? args.q.trim() : '';
      const qLower = q.toLowerCase();
      const capabilityFilter = typeof args.capability === 'string' ? toCapabilitySlug(args.capability) : '';
      if (args.capability !== undefined && !capabilityFilter) {
        return errResult('VALIDATION_ERROR: capability must be a valid non-empty capability slug');
      }
      const protocolFilter = args.protocol ?? '';
      const requestedPrivacyTier = args.privacy_tier ?? null;
      if (
        requestedPrivacyTier !== null &&
        auth?.privacyTier !== null &&
        auth?.privacyTier !== undefined &&
        PRIVACY_TIER_RANK[requestedPrivacyTier] > PRIVACY_TIER_RANK[auth.privacyTier]
      ) {
        return errResult('PRIVACY_TIER_FORBIDDEN: requested privacy_tier exceeds key policy');
      }
      const effectivePrivacyTier: PrivacyTier | null = requestedPrivacyTier ?? auth?.privacyTier ?? null;
      const effectiveDiscoverAuth: AuthPrincipal | undefined =
        effectivePrivacyTier !== null && effectivePrivacyTier !== (auth?.privacyTier ?? null)
          ? { ...makeReadOnlyQuoteAuth(auth, mcpReq), privacyTier: effectivePrivacyTier }
          : auth;

      const includeUnverified = args.include_unverified === true;
      const limit = args.limit;
      const effectiveMaxPrice =
        auth?.maxUsdPerRun !== null && auth?.maxUsdPerRun !== undefined
          ? args.max_price_usd !== undefined
            ? Math.min(args.max_price_usd, auth.maxUsdPerRun)
            : auth.maxUsdPerRun
          : args.max_price_usd ?? null;

      const qSlug = q ? toCapabilitySlug(q) : '';
      const qSeq = q ? tokenizeDiscoverWords(q) : [];
      const qTokens = q ? tokenizeDiscoverQuery(q) : [];

      // 1. Eligible canonical routes (always surfaced with input_schema)
      const scoredCanonicalRoutes: { item: CanonicalRouteCatalogEntry; score: number; idx: number }[] = [];
      for (let idx = 0; idx < CANONICAL_ROUTE_CATALOG.length; idx++) {
        const cr = CANONICAL_ROUTE_CATALOG[idx];
        if (!checkCandidateCaveats(effectiveDiscoverAuth, cr.capabilities, cr.supply_tier, cr.privacy_tier).ok) continue;
        if (capabilityFilter && !cr.capabilities.includes(capabilityFilter) && cr.slug !== capabilityFilter) {
          continue;
        }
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

      // 2. Eligible in-process $0-COGS + active commercial wholesale wrappers
      const zeroPii = isZeroPiiAccount(deps.routerDb, auth?.principal ?? principalOf(mcpReq));
      const localCatalog = serializeZeroCogsCatalog(vendorRegistry);
      const wholesaleCatalog = serializeWholesaleCatalog(vendorRegistry, deps.config.vendorKeys, {
        spreadBps: deps.config.spreadBps
      });
      type DiscoveredServiceItem = {
        id: string;
        name: string;
        provider: string | null;
        description: string;
        protocol: string;
        rails: string[];
        capabilities: string[];
        supply_tier: string | null;
        resale_tier: string | null;
        privacy_tier: PrivacyTier | null;
        price_usd: number | null;
        input_schema: Record<string, unknown> | null;
        delivery_verified: boolean | null;
        delivery_rate: number | null;
        latency_p50_ms: number | null;
        reliability_score: number | null;
        source: 'zero-cogs' | 'wholesale' | 'directory';
      };

      const combinedLocal = [
        ...localCatalog.wrappers.map((w) => ({ w, source: 'zero-cogs' as const })),
        ...wholesaleCatalog.wrappers.map((w) => ({ w, source: 'wholesale' as const }))
      ];
      const localIds = new Set(combinedLocal.map(({ w }) => w.slug));
      const scoredLocalServices: { item: DiscoveredServiceItem; score: number; idx: number }[] = [];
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
            rails: ['reseller'],
            capabilities: caps,
            supply_tier: 'tier1_curated',
            resale_tier: w.resale_tier,
            privacy_tier: w.privacy_tier,
            price_usd: w.price_usd,
            input_schema: w.input_schema,
            delivery_verified: null,
            delivery_rate: null,
            latency_p50_ms: null,
            reliability_score: null,
            source
          },
          score,
          idx
        });
      }
      scoredLocalServices.sort((a, b) => b.score - a.score || a.idx - b.idx);

      // 3. Bounded upstream discovery (<1.5s, 512 KiB cap, 30s cache)
      const upstreamServices: DiscoveredServiceItem[] = [];
      let degraded = false;
      if (protocolFilter !== 'reseller') {
        try {
          const upstream = await fetchUpstreamDiscoverRows({
            capabilitySlug: capabilityFilter,
            q,
            protocol: protocolFilter || undefined,
            maxPriceUsd: effectiveMaxPrice,
            privacyTier: effectivePrivacyTier,
            timeoutMs: discoverTimeoutMs
          });
          if (!upstream.ok) {
            degraded = true;
          } else {
            const seenUpstream = new Set<string>();
            for (const row of upstream.rows) {
              const id = asNullableString(row.id);
              const wrapperSlug = asNullableString(row.wrapper_slug);
              if (
                !id ||
                localIds.has(id) ||
                (wrapperSlug !== null && localIds.has(wrapperSlug)) ||
                seenUpstream.has(id)
              ) {
                continue;
              }
              if (!isHealthyEligibleCatalogRow(row)) continue;
              if (!includeUnverified && !isCuratedOrVerifiedRow(row)) continue;

              const caps = normalizeCapabilitiesList(row.capabilities);
              const supplyTier = normalizeSupplyTier(row.supply_tier);
              const privacyTier = normalizePrivacyTier(row.privacy_tier);
              if (!checkCandidateCaveats(effectiveDiscoverAuth, caps, supplyTier, privacyTier).ok) continue;
              if (!isPrivacyTierAllowed(zeroPii, privacyTier)) continue;
              if (capabilityFilter && caps.length > 0 && !caps.includes(capabilityFilter)) continue;

              const proto = asNullableString(row.protocol) ?? 'unknown';
              const rails = normalizeRailsList(row);
              const lowerRails = rails.map((r) => r.toLowerCase());
              if (protocolFilter && !lowerRails.includes(protocolFilter) && proto.toLowerCase() !== protocolFilter) {
                continue;
              }
              const priceUsd = asNullableNumber(row.price_usd);
              if (effectiveMaxPrice !== null && priceUsd !== null && priceUsd > effectiveMaxPrice) continue;

              seenUpstream.add(id);
              upstreamServices.push({
                id,
                name: asNullableString(row.name) ?? id,
                provider: asNullableString(row.provider),
                description: asNullableString(row.description) ?? '',
                protocol: proto,
                rails: rails.length > 0 ? rails : [proto],
                capabilities: caps,
                supply_tier: supplyTier,
                resale_tier: normalizeSupplyTier(row.resale_tier),
                privacy_tier: normalizePrivacyTier(row.privacy_tier),
                price_usd: priceUsd,
                input_schema: parseBoundedInputSchema(row.input_schema),
                delivery_verified:
                  typeof row.delivery_verified === 'boolean'
                    ? row.delivery_verified
                    : row.delivery_verified === 1
                      ? true
                      : null,
                delivery_rate: asNullableNumber(row.delivery_rate),
                latency_p50_ms: asNullableNumber(row.latency_p50_ms),
                reliability_score: asNullableNumber(row.reliability_score),
                source: 'directory'
              });
            }
          }
        } catch {
          degraded = true;
        }
      }

      // Apply limit strictly AFTER filtering; preserve both directory & $0-COGS visibility
      const total = upstreamServices.length + scoredLocalServices.length;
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
          if (up.length === 0) return loc.slice(0, rem);
          if (loc.length === 0) return up.slice(0, rem);
          if (up.length + loc.length <= rem) return [...up, ...loc];
          if (rem >= 5 && up.length >= rem) {
            const reservedLocal = Math.min(loc.length, 3);
            return [...up.slice(0, rem - reservedLocal), ...loc.slice(0, reservedLocal)];
          }
          return [...up, ...loc].slice(0, rem);
        }
      });

      const payload = {
        canonical_routes: canonicalRoutes,
        services: sliced,
        total,
        degraded
      };

      recordToolAttribution(auth, 'discover', false, 0);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
        structuredContent: payload
      };
    }
  );

  // =========================================================================
  // Tool 2: describe_and_quote
  // =========================================================================
  server.registerTool(
    'describe_and_quote',
    {
      description:
        'Inspect an endpoint, capability, or canonical route: returns its JSON input_schema, buyer USD quote, ' +
        'empirical delivery/loss telemetry, and ordered fallback chain with zero billing or database mutations. ' +
        'Enforces privacy_tier=green zero-PII caveats before probing upstreams.',
      inputSchema: describeAndQuoteInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false
      }
    },
    async (args: DescribeAndQuoteArgs, ctx: unknown) => {
      const mcpReq = (ctx as { mcpReq?: McpReqSurface }).mcpReq ?? {};
      const auth = authContext.getStore();
      const guardErr = await enforceCommonAccessGuards(auth, mcpReq);
      if (guardErr) return guardErr;

      const targetCount =
        Number(args.route !== undefined) +
        Number(args.capability !== undefined) +
        Number(args.service_id !== undefined);
      if (targetCount !== 1) {
        return errResult('VALIDATION_ERROR: provide exactly one of route, capability, or service_id');
      }
      if (args.input !== undefined && args.params !== undefined) {
        return errResult('VALIDATION_ERROR: provide either "input" or "params", not both');
      }

      const quoteAuth = makeReadOnlyQuoteAuth(auth, mcpReq);
      const zeroPii = isZeroPiiAccount(deps.routerDb, quoteAuth.principal);
      const maxPriceUsd = args.max_price_usd ?? 1.0;
      const nowMs = currentNowMs();
      let degraded = false;

      const isRowAllowedByPolicy = (row: Record<string, unknown>): boolean => {
        const caps = normalizeCapabilitiesList(row.capabilities);
        const tier = normalizeSupplyTier(row.supply_tier);
        const privacyTier = normalizePrivacyTier(row.privacy_tier);
        if (!checkCandidateCaveats(auth, caps, tier, privacyTier).ok) return false;
        return isPrivacyTierAllowed(zeroPii, privacyTier);
      };

      // Mode A: Canonical route
      if (args.route !== undefined) {
        recordRequestTelemetry({ routeOrService: args.route });
        const entry = CANONICAL_ROUTE_CATALOG.find((e) => e.slug === args.route) as CanonicalRouteCatalogEntry;
        const caveat = checkCandidateCaveats(auth, entry.capabilities, entry.supply_tier, entry.privacy_tier);
        if (!caveat.ok) return errResult(`${caveat.code}: ${caveat.message}`);
        if (args.params !== undefined && !isPlainObject(args.params)) {
          return errResult('VALIDATION_ERROR: canonical routes require a JSON object for params, not an array');
        }

        let telemetry = buildTelemetryFromRow(null);
        let fallbackChain: Record<string, unknown>[] = [];
        let effectiveMinPriceUsd = entry.min_price_usd;
        let quote: Record<string, unknown> = {
          firm: false,
          min_price_usd: effectiveMinPriceUsd,
          protocols: entry.protocols
        };

        const zeroCogsSlugs = ZERO_COGS_CANONICAL_FALLBACKS[entry.slug];
        if (!zeroCogsSlugs) {
          // Fetch capability telemetry + fallback chain from upstream catalog (<1.5s)
          const upstream = await fetchUpstreamDiscoverRows({
            capabilitySlug: entry.capabilities[0],
            q: '',
            privacyTier: auth?.privacyTier ?? null,
            timeoutMs: discoverTimeoutMs
          });
          if (!upstream.ok) {
            degraded = true;
          } else {
            const settleableRows = upstream.rows.filter(
              (r) => isHealthyEligibleCatalogRow(r) && isWaveASettleableCatalogRow(r) && isRowAllowedByPolicy(r)
            );
            if (settleableRows.length > 0) {
              const firstRow = settleableRows[0];
              telemetry = buildTelemetryFromRow(firstRow);
              const rawFbs = Array.isArray(firstRow.fallbacks)
                ? firstRow.fallbacks.filter(
                    (fb): fb is Record<string, unknown> =>
                      isPlainObject(fb) &&
                      isHealthyEligibleCatalogRow(fb) &&
                      isWaveASettleableCatalogRow(fb) &&
                      isRowAllowedByPolicy(fb)
                  )
                : [];
              if (rawFbs.length > 0) {
                fallbackChain = rawFbs.map((fb, idx) => fallbackDescriptorFromRow(fb, idx));
              } else {
                fallbackChain = settleableRows.slice(1, 6).map((r, idx) => fallbackDescriptorFromRow(r, idx));
              }
            }
          }
        } else {
          const specs = zeroCogsSlugs
            .map((s) => vendorRegistry.get(s))
            .filter(
              (s): s is VendorWrapperSpec =>
                Boolean(s) &&
                isWholesaleSpecConfigured(s!, deps.config.vendorKeys) &&
                checkCandidateCaveats(auth, [s!.capability], 'tier1_curated', s!.privacyTier).ok &&
                isPrivacyTierAllowed(zeroPii, s!.privacyTier)
            );
          fallbackChain = specs.map((s, idx) =>
            fallbackDescriptorFromSpec(s, idx, deps.config.spreadBps, deps.config.zeroCogsFeeMicros)
          );
          const specPrices = specs
            .map((s) => computeWrapperBuyerPriceUsd(s, deps.config.spreadBps, deps.config.zeroCogsFeeMicros))
            .filter((p) => Number.isFinite(p) && p > 0);
          if (specPrices.length > 0) {
            effectiveMinPriceUsd = Math.min(...specPrices);
            quote.min_price_usd = effectiveMinPriceUsd;
          }
        }

        if (args.params !== undefined) {
          const canonicalBody = {
            ...args.params,
            ...(args.max_price_usd !== undefined ? { max_price_usd: args.max_price_usd } : {})
          };
          const plan = await planCanonicalRoute(entry.slug, canonicalBody, {
            deps: effectiveDeps,
            vendorRegistry,
            routeNames: effectiveRouteNames,
            auth,
            nowMs
          });
          if (!plan.ok) {
            if (plan.code === 'VALIDATION_ERROR' || plan.code === 'PRIVACY_TIER_FORBIDDEN') {
              return errResult(`${plan.code}: ${plan.error}`);
            }
            degraded = true;
          } else {
            if (fallbackChain.length === 0 && plan.candidatesOverride.length > 0) {
              fallbackChain = plan.candidatesOverride.map((c, idx) => fallbackDescriptorFromCandidate(c, idx));
            }
            const qRes = await quoteDirectCandidates(effectiveDeps, {
              capability: plan.capability,
              params: canonicalBody,
              maxPriceUsd: plan.maxPriceUsd,
              auth: quoteAuth,
              candidatesOverride: plan.candidatesOverride,
              resolveCandidateRequest: plan.resolveCandidateRequest,
              extraRoutes,
              skipDegrade: true
            });
            if (qRes.ok) {
              quote = {
                firm: true,
                quoted_usd: microsToUsd(qRes.quotedMicros),
                quoted_micros: qRes.quotedMicros,
                cogs_usd: qRes.cogsUsd,
                service_id: qRes.serviceId,
                upstream: qRes.upstream,
                rail: qRes.rail,
                route: qRes.route,
                expires_at: qRes.expiresAt,
                candidates_considered: qRes.candidatesConsidered
              };
            } else if (qRes.code === 'PRIVACY_TIER_FORBIDDEN') {
              return errResult(`${qRes.code}: ${qRes.error}`);
            } else {
              recordRequestTelemetry({
                isInvokeError: true,
                errorCode: qRes.code,
                errorSummary: qRes.error
              });
              quote = {
                firm: false,
                min_price_usd: effectiveMinPriceUsd,
                protocols: entry.protocols,
                quote_error: qRes.code
              };
            }
          }
        }

        const payload = {
          target: {
            kind: 'canonical_route',
            route: entry.slug,
            path: entry.path,
            name: entry.name,
            description: entry.description,
            capabilities: entry.capabilities,
            supply_tier: entry.supply_tier,
            protocols: entry.protocols
          },
          input_schema: entry.input_schema,
          quote,
          telemetry,
          fallback_chain: fallbackChain,
          degraded
        };

        recordToolAttribution(auth, 'describe_and_quote', false, 0);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
          structuredContent: payload
        };
      }

      // Mode B: Direct service_id
      if (args.service_id !== undefined) {
        const validId = validateServiceId(args.service_id);
        if (!validId.ok) return errResult(validId.error);
        const serviceId = validId.value;
        recordRequestTelemetry({ routeOrService: serviceId });

        const localSpec = vendorRegistry.get(serviceId);
        if (localSpec) {
          const caveat = checkCandidateCaveats(auth, [localSpec.capability], 'tier1_curated', localSpec.privacyTier);
          if (!caveat.ok) return errResult(`${caveat.code}: ${caveat.message}`);
          if (!isPrivacyTierAllowed(zeroPii, localSpec.privacyTier)) {
            return errResult(
              `PRIVACY_TIER_DENIED: service "${localSpec.slug}" privacy_tier "${localSpec.privacyTier}" is blocked for zero-PII accounts`
            );
          }

          const candidate = buildZeroCogsCandidate(localSpec, loadActiveDegradedRoutes(deps.routerDb, localSpec.slug, nowMs));
          const qRes = await quoteDirectCandidates(effectiveDeps, {
            capability: localSpec.capability,
            ...(args.input !== undefined ? { input: args.input } : {}),
            ...(args.params !== undefined ? { params: args.params } : { params: {} }),
            maxPriceUsd,
            auth: quoteAuth,
            candidatesOverride: [candidate],
            extraRoutes,
            skipDegrade: true
          });

          const feeMicros =
            localSpec.resaleTier === 'commercial_wholesale'
              ? computeWholesaleBuyerPriceMicros(localSpec, deps.config.spreadBps)
              : usdToMicros(localSpec.priceUsd, { allowZero: true }) || deps.config.zeroCogsFeeMicros;
          if (!qRes.ok) {
            clearRequestTelemetryError();
          }
          const quote = qRes.ok
            ? {
                firm: true,
                quoted_usd: microsToUsd(qRes.quotedMicros),
                quoted_micros: qRes.quotedMicros,
                cogs_usd: qRes.cogsUsd,
                service_id: qRes.serviceId,
                upstream: qRes.upstream,
                rail: qRes.rail,
                route: qRes.route,
                expires_at: qRes.expiresAt,
                candidates_considered: qRes.candidatesConsidered
              }
            : {
                firm: false,
                price_usd: microsToUsd(feeMicros),
                quoted_micros: feeMicros,
                protocol: 'reseller'
              };

          const siblings = vendorRegistry
            .findByCapability(localSpec.capability)
            .filter(
              (s) =>
                s.slug !== localSpec.slug &&
                isWholesaleSpecConfigured(s, deps.config.vendorKeys) &&
                checkCandidateCaveats(auth, [s.capability], 'tier1_curated', s.privacyTier).ok &&
                isPrivacyTierAllowed(zeroPii, s.privacyTier)
            )
            .slice(0, 5)
            .map((s, idx) =>
              fallbackDescriptorFromSpec(s, idx, deps.config.spreadBps, deps.config.zeroCogsFeeMicros)
            );

          const payload = {
            target: {
              kind: 'service',
              service_id: localSpec.slug,
              name: localSpec.name,
              description: localSpec.description ?? '',
              capabilities: [localSpec.capability],
              protocol: 'reseller',
              supply_tier: 'tier1_curated',
              resale_tier: localSpec.resaleTier
            },
            input_schema: structuredClone(localSpec.inputSchema),
            quote,
            telemetry: buildTelemetryFromRow(null),
            fallback_chain: siblings,
            degraded: false
          };

          recordToolAttribution(auth, 'describe_and_quote', false, 0);
          return {
            content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
            structuredContent: payload
          };
        }

        const fetched = await fetchServiceWithFallbacks(serviceId, discoverTimeoutMs, auth?.privacyTier ?? null);
        if (!fetched.ok) return errResult(`${fetched.code}: ${fetched.message}`);

        const candidate = catalogRowToCandidate(fetched.row, deps.routerDb, nowMs);
        if (!candidate) {
          return errResult(`SERVICE_UNAVAILABLE: service "${serviceId}" is not eligible for invocation`);
        }
        const caveat = checkCandidateCaveats(auth, candidate.capabilities, candidate.supplyTier, candidate.privacyTier);
        if (!caveat.ok) return errResult(`${caveat.code}: ${caveat.message}`);
        if (!isPrivacyTierAllowed(zeroPii, candidate.privacyTier)) {
          return errResult(
            `PRIVACY_TIER_DENIED: service "${candidate.id}" privacy_tier "${candidate.privacyTier}" is blocked for zero-PII accounts`
          );
        }

        const shouldLiveQuote =
          args.params !== undefined ||
          args.input !== undefined ||
          (candidate.httpMethod || 'GET').toUpperCase() === 'GET';
        let quote: Record<string, unknown> = {
          firm: false,
          price_usd: asNullableNumber(fetched.row.price_usd),
          price_sats: asNullableNumber(fetched.row.price_sats),
          protocol: candidate.protocol ?? null
        };
        if (shouldLiveQuote) {
          const qRes = await quoteDirectCandidates(effectiveDeps, {
            capability: candidate.capabilities?.[0] ?? serviceId,
            ...(args.input !== undefined ? { input: args.input } : {}),
            ...(args.params !== undefined ? { params: args.params } : {}),
            maxPriceUsd,
            auth: quoteAuth,
            candidatesOverride: [candidate],
            extraRoutes,
            skipDegrade: true
          });
          if (qRes.ok) {
            quote = {
              firm: true,
              quoted_usd: microsToUsd(qRes.quotedMicros),
              quoted_micros: qRes.quotedMicros,
              cogs_usd: qRes.cogsUsd,
              service_id: qRes.serviceId,
              upstream: qRes.upstream,
              rail: qRes.rail,
              route: qRes.route,
              expires_at: qRes.expiresAt,
              candidates_considered: qRes.candidatesConsidered
            };
          } else if (qRes.code === 'PRIVACY_TIER_FORBIDDEN') {
            return errResult(`${qRes.code}: ${qRes.error}`);
          } else {
            recordRequestTelemetry({
              isInvokeError: true,
              errorCode: qRes.code,
              errorSummary: qRes.error
            });
            quote = {
              ...quote,
              quote_error: qRes.code
            };
          }
        }

        const payload = {
          target: {
            kind: 'service',
            service_id: candidate.id,
            name: candidate.name,
            url: candidate.url,
            capabilities: candidate.capabilities ?? [],
            protocol: candidate.protocol ?? null,
            supply_tier: candidate.supplyTier ?? null
          },
          input_schema: candidate.inputSchema ?? null,
          quote,
          telemetry: buildTelemetryFromRow(fetched.row),
          fallback_chain: fetched.fallbacks
            .filter((fb) => isHealthyEligibleCatalogRow(fb) && isWaveASettleableCatalogRow(fb) && isRowAllowedByPolicy(fb))
            .map((fb, idx) => fallbackDescriptorFromRow(fb, idx)),
          degraded: false
        };

        recordToolAttribution(auth, 'describe_and_quote', false, 0);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
          structuredContent: payload
        };
      }

      // Mode C: capability
      const rawCapability = args.capability!.trim();
      if (!rawCapability || URL_SHAPED_CAPABILITY_RE.test(rawCapability)) {
        return errResult('VALIDATION_ERROR: capability must be a non-empty capability slug, not a URL');
      }
      const capSlug = toCapabilitySlug(rawCapability);
      if (!capSlug) {
        return errResult('VALIDATION_ERROR: capability must be a valid capability slug');
      }

      const upstream = await fetchUpstreamDiscoverRows({
        capabilitySlug: capSlug,
        q: '',
        privacyTier: auth?.privacyTier ?? null,
        timeoutMs: discoverTimeoutMs
      });
      const localSpecs = vendorRegistry.findByCapability(capSlug);
      let topRow: Record<string, unknown> | null = null;
      let fallbackChain: Record<string, unknown>[] = [];
      let inputSchema: Record<string, unknown> | null = null;
      let quote: Record<string, unknown> = { firm: false };
      let hadPrivacyBlockedCandidate = false;

      if (!upstream.ok) {
        degraded = true;
      } else {
        const eligibleRows = upstream.rows.filter((r) => {
          if (!isHealthyEligibleCatalogRow(r)) return false;
          if (!isWaveASettleableCatalogRow(r)) return false;
          const caps = normalizeCapabilitiesList(r.capabilities);
          const tier = normalizeSupplyTier(r.supply_tier);
          const privacyTier = normalizePrivacyTier(r.privacy_tier);
          const caveat = checkCandidateCaveats(auth, caps, tier, privacyTier);
          if (!caveat.ok) {
            if (caveat.code === 'PRIVACY_TIER_FORBIDDEN') hadPrivacyBlockedCandidate = true;
            return false;
          }
          return isPrivacyTierAllowed(zeroPii, privacyTier);
        });
        if (eligibleRows.length > 0) {
          topRow = eligibleRows[0];
          inputSchema = parseBoundedInputSchema(topRow.input_schema);
          const rawFbs = Array.isArray(topRow.fallbacks)
            ? topRow.fallbacks.filter(
                (fb): fb is Record<string, unknown> =>
                  isPlainObject(fb) &&
                  isHealthyEligibleCatalogRow(fb) &&
                  isWaveASettleableCatalogRow(fb) &&
                  isRowAllowedByPolicy(fb)
              )
            : [];
          fallbackChain =
            rawFbs.length > 0
              ? rawFbs.map((fb, idx) => fallbackDescriptorFromRow(fb, idx))
              : eligibleRows.slice(1, 6).map((r, idx) => fallbackDescriptorFromRow(r, idx));
          quote = {
            firm: false,
            price_usd: asNullableNumber(topRow.price_usd),
            price_sats: asNullableNumber(topRow.price_sats),
            protocol: asNullableString(topRow.protocol)
          };
        }
      }

      const eligibleLocal =
        localSpecs.length > 0
          ? localSpecs.filter((s) => {
              if (!isWholesaleSpecConfigured(s, deps.config.vendorKeys)) return false;
              const caveat = checkCandidateCaveats(auth, [s.capability], 'tier1_curated', s.privacyTier);
              if (!caveat.ok) {
                if (caveat.code === 'PRIVACY_TIER_FORBIDDEN') hadPrivacyBlockedCandidate = true;
                return false;
              }
              return isPrivacyTierAllowed(zeroPii, s.privacyTier);
            })
          : [];

      if (!topRow && eligibleLocal.length === 0) {
        if (!hadPrivacyBlockedCandidate && auth?.privacyTier && upstream.ok && upstream.rows.length === 0) {
          const unfiltered = await fetchUpstreamDiscoverRows({
            capabilitySlug: capSlug,
            q: '',
            limit: 1,
            timeoutMs: discoverTimeoutMs
          });
          if (
            unfiltered.ok &&
            unfiltered.rows.some(
              (r) => isHealthyEligibleCatalogRow(r) && isWaveASettleableCatalogRow(r)
            )
          ) {
            hadPrivacyBlockedCandidate = true;
          }
        }
        if (hadPrivacyBlockedCandidate) {
          return errResult('PRIVACY_TIER_FORBIDDEN: candidate does not satisfy key privacy_tier policy');
        }
      }

      if (!topRow && eligibleLocal.length > 0) {
        inputSchema = structuredClone(eligibleLocal[0].inputSchema);
        fallbackChain = eligibleLocal
          .slice(1, 6)
          .map((s, idx) =>
            fallbackDescriptorFromSpec(s, idx, deps.config.spreadBps, deps.config.zeroCogsFeeMicros)
          );
        quote = {
          firm: false,
          price_usd: computeWrapperBuyerPriceUsd(
            eligibleLocal[0],
            deps.config.spreadBps,
            deps.config.zeroCogsFeeMicros
          ),
          protocol: 'reseller'
        };
      }

      const topCandidate = topRow ? catalogRowToCandidate(topRow, deps.routerDb, nowMs) : null;
      const fallbackLocalCandidates =
        !topCandidate && eligibleLocal.length > 0
          ? eligibleLocal.map((s) => buildZeroCogsCandidate(s, loadActiveDegradedRoutes(deps.routerDb, s.slug, nowMs)))
          : undefined;
      if (topCandidate) {
        recordRequestTelemetry({ routeOrService: topCandidate.id });
      } else if (eligibleLocal.length > 0) {
        recordRequestTelemetry({ routeOrService: eligibleLocal[0].slug });
      }
      const shouldLiveQuote =
        args.params !== undefined ||
        args.input !== undefined ||
        Boolean(fallbackLocalCandidates) ||
        Boolean(topCandidate && (topCandidate.httpMethod || 'GET').toUpperCase() === 'GET');

      if (shouldLiveQuote && (topCandidate || fallbackLocalCandidates)) {
        const qRes = await quoteDirectCandidates(effectiveDeps, {
          capability: capSlug,
          ...(args.input !== undefined ? { input: args.input } : {}),
          ...(args.params !== undefined ? { params: args.params } : {}),
          maxPriceUsd,
          auth: quoteAuth,
          candidatesOverride: topCandidate ? [topCandidate] : fallbackLocalCandidates,
          extraRoutes,
          skipDegrade: true
        });
        if (qRes.ok) {
          quote = {
            firm: true,
            quoted_usd: microsToUsd(qRes.quotedMicros),
            quoted_micros: qRes.quotedMicros,
            cogs_usd: qRes.cogsUsd,
            service_id: qRes.serviceId,
            upstream: qRes.upstream,
            rail: qRes.rail,
            route: qRes.route,
            expires_at: qRes.expiresAt,
            candidates_considered: qRes.candidatesConsidered
          };
        } else if (qRes.code === 'PRIVACY_TIER_FORBIDDEN') {
          return errResult(`${qRes.code}: ${qRes.error}`);
        } else {
          clearRequestTelemetryError();
        }
      }

      const payload = {
        target: {
          kind: 'capability',
          capability: capSlug,
          service_id: topCandidate?.id ?? eligibleLocal[0]?.slug ?? null
        },
        input_schema: inputSchema,
        quote,
        telemetry: buildTelemetryFromRow(topRow),
        fallback_chain: fallbackChain,
        degraded
      };

      recordToolAttribution(auth, 'describe_and_quote', false, 0);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
        structuredContent: payload
      };
    }
  );

  // =========================================================================
  // Tool 3: invoke
  // =========================================================================
  server.registerTool(
    'invoke',
    {
      description:
        'Acquire a capability, canonical route, or specific service_id: 402index quotes, pays the upstream ' +
        'provider on its own rail (L402, x402, MPP, or $0-COGS reseller), returns normalized/raw output, ' +
        'and signs an Ed25519 delivery receipt. Enforces privacy_tier=green zero-PII caveats and header ' +
        'anonymization before probing or paying; you are charged only when delivered.',
      inputSchema: metaInvokeInputSchema,
      outputSchema: receiptSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true
      }
    },
    async (args: MetaInvokeArgs, ctx: unknown) => {
      const mcpReq = (ctx as { mcpReq?: McpReqSurface }).mcpReq ?? {};
      const auth = authContext.getStore();
      const rawState = mcpReq.requestState?.<string>();

      const targetCount =
        Number(args.route !== undefined) +
        Number(args.capability !== undefined) +
        Number(args.service_id !== undefined);
      if (targetCount !== 1) {
        return errResult('VALIDATION_ERROR: provide exactly one of route, capability, or service_id');
      }
      if (args.input !== undefined && args.params !== undefined) {
        return errResult('VALIDATION_ERROR: provide either "input" or "params", not both');
      }

      // Determine canonical route dispatch (preserving 100% of existing MRTR/WS4/WS6 tests)
      let canonicalSlug: CanonicalRouteSlug | null = null;
      if (args.route !== undefined) {
        canonicalSlug = args.route;
      } else if (typeof rawState !== 'string' && typeof args.capability === 'string') {
        const lowerCap = args.capability.trim().toLowerCase();
        const objParams = isPlainObject(args.params) ? args.params : null;
        if (lowerCap === 'company-filings' || lowerCap === 'compliance-check' || lowerCap === 'crypto-market') {
          canonicalSlug = lowerCap;
        } else if (lowerCap === 'web-search' && typeof objParams?.query === 'string') {
          canonicalSlug = 'web-search';
        } else if (lowerCap === 'web-scrape' && typeof objParams?.url === 'string') {
          canonicalSlug = 'web-scrape';
        } else if (lowerCap === 'doc-parse' && typeof objParams?.document_url === 'string') {
          canonicalSlug = 'doc-parse';
        }
      }

      const execFailureToErrResult = (execResult: {
        error: string;
        details?: Record<string, unknown>;
        receipt?: unknown;
      }) => {
        const meta: Record<string, unknown> = {
          ...(execResult.details ?? {}),
          ...(execResult.receipt ? { 'io.402index/receipt': { receipt: execResult.receipt } } : {})
        };
        return errResult(execResult.error, Object.keys(meta).length > 0 ? meta : undefined);
      };

      // Path 1: Canonical route execution
      if (canonicalSlug !== null) {
        recordRequestTelemetry({ routeOrService: canonicalSlug });
        const guardErr = await enforceCommonAccessGuards(auth, mcpReq);
        if (guardErr) return guardErr;

        const authCheck = requireLedgerVkAuth(auth, false);
        if (!authCheck.ok) return authCheck.res;

        if (args.input !== undefined) {
          return errResult('VALIDATION_ERROR: canonical routes require structured params, not raw input');
        }
        if (args.params !== undefined && !isPlainObject(args.params)) {
          return errResult('VALIDATION_ERROR: canonical routes require a JSON object for params, not an array');
        }

        const rawParams: Record<string, unknown> = args.params ?? {};
        const paramMax =
          typeof rawParams.max_price_usd === 'number' && Number.isFinite(rawParams.max_price_usd)
            ? rawParams.max_price_usd
            : undefined;
        const canonicalBody: Record<string, unknown> = { ...rawParams };
        if (args.max_price_usd !== undefined) {
          canonicalBody.max_price_usd =
            paramMax !== undefined ? Math.min(args.max_price_usd, paramMax) : args.max_price_usd;
        }
        const plan = await planCanonicalRoute(canonicalSlug, canonicalBody, {
          deps: effectiveDeps,
          vendorRegistry,
          routeNames: effectiveRouteNames,
          auth: authCheck.auth,
          nowMs: currentNowMs()
        });
        if (!plan.ok) {
          recordToolAttribution(authCheck.auth, 'invoke', false, 0);
          return errResult(`${plan.code}: ${plan.error}`);
        }

        const attribution = getAttribution();
        const execResult = await executeDirectLedgerCall(effectiveDeps, {
          capability: plan.capability,
          params: canonicalBody,
          maxPriceUsd: plan.maxPriceUsd,
          auth: authCheck.auth,
          candidatesOverride: plan.candidatesOverride,
          resolveCandidateRequest: plan.resolveCandidateRequest,
          extraRoutes,
          reserveFloorMicros: plan.reserveFloorMicros,
          maxFailoverHops: plan.maxFailoverHops,
          attribution
        });

        recordToolAttribution(
          authCheck.auth,
          'invoke',
          execResult.ok,
          execResult.ok ? execResult.chargedMicros : 0
        );

        if (!execResult.ok) {
          return execFailureToErrResult(execResult);
        }

        const normalizedData = plan.normalizeResponse(execResult.text, execResult.serviceId);
        const receipt = {
          upstream: execResult.upstream,
          rail: execResult.rail,
          route: execResult.route,
          paid_sats: execResult.paidSats,
          charged_usd: execResult.chargedUsd,
          payment_intent: execResult.paymentIntent,
          latency_ms: execResult.latencyMs,
          candidates_considered: execResult.candidatesConsidered,
          mandated: false,
          stage_timings: execResult.stageTimings,
          ...(execResult.receipt ? { receipt: execResult.receipt } : {}),
          service_id: execResult.serviceId,
          canonical_route: canonicalSlug,
          data: normalizedData
        };
        const host = new URL(execResult.upstream).host;
        const receiptLine =
          `Receipt: charged ${formatChargedUsd(execResult.chargedMicros)} for ${execResult.paidSats} sats to ` +
          `${host} via ${execResult.route} (route ${canonicalSlug}) — delivered in ${(execResult.latencyMs / 1000).toFixed(1)}s.`;

        return {
          content: [
            { type: 'text' as const, text: JSON.stringify(normalizedData) },
            { type: 'text' as const, text: receiptLine }
          ],
          structuredContent: receipt,
          _meta: {
            'io.402index/receipt': receipt,
            'io.402index/serviceId': execResult.serviceId,
            'io.402index/chargedMicros': execResult.chargedMicros
          }
        };
      }

      const effectiveMaxPriceUsd = args.max_price_usd ?? 1.0;

      // Path 2: Direct service_id execution
      if (args.service_id !== undefined) {
        const validId = validateServiceId(args.service_id);
        if (!validId.ok) return errResult(validId.error);
        const serviceId = validId.value;
        recordRequestTelemetry({ routeOrService: serviceId });

        const guardErr = await enforceCommonAccessGuards(auth, mcpReq);
        if (guardErr) return guardErr;

        const authCheck = requireLedgerVkAuth(auth, false);
        if (!authCheck.ok) return authCheck.res;

        const nowMs = currentNowMs();
        let candidate: Candidate | null = null;
        const localSpec = vendorRegistry.get(serviceId);
        if (localSpec) {
          candidate = buildZeroCogsCandidate(localSpec, loadActiveDegradedRoutes(deps.routerDb, localSpec.slug, nowMs));
        } else {
          const fetched = await fetchServiceWithFallbacks(serviceId, discoverTimeoutMs, authCheck.auth.privacyTier);
          if (!fetched.ok) {
            recordToolAttribution(authCheck.auth, 'invoke', false, 0);
            return errResult(`${fetched.code}: ${fetched.message}`);
          }
          candidate = catalogRowToCandidate(fetched.row, deps.routerDb, nowMs);
          if (candidate && fetched.fallbacks.length > 0) {
            const fbCandidates: Candidate[] = [];
            for (const fbRow of fetched.fallbacks) {
              const fbCand = catalogRowToCandidate(fbRow, deps.routerDb, nowMs, true);
              if (
                fbCand &&
                fbCand.id !== candidate.id &&
                checkCandidateCaveats(authCheck.auth, fbCand.capabilities, fbCand.supplyTier, fbCand.privacyTier).ok
              ) {
                fbCandidates.push(fbCand);
              }
            }
            if (fbCandidates.length > 0) candidate.fallbacks = fbCandidates;
          }
        }

        if (!candidate) {
          recordToolAttribution(authCheck.auth, 'invoke', false, 0);
          return errResult(`SERVICE_UNAVAILABLE: service "${serviceId}" is not eligible for invocation`);
        }

        const attribution = getAttribution();
        const execResult = await executeDirectLedgerCall(effectiveDeps, {
          capability: candidate.capabilities?.[0] ?? serviceId,
          ...(args.input !== undefined ? { input: args.input } : {}),
          ...(args.params !== undefined ? { params: args.params } : {}),
          maxPriceUsd: effectiveMaxPriceUsd,
          auth: authCheck.auth,
          candidatesOverride: [candidate],
          extraRoutes,
          attribution
        });

        recordToolAttribution(
          authCheck.auth,
          'invoke',
          execResult.ok,
          execResult.ok ? execResult.chargedMicros : 0
        );

        if (!execResult.ok) {
          return execFailureToErrResult(execResult);
        }

        const receipt = {
          upstream: execResult.upstream,
          rail: execResult.rail,
          route: execResult.route,
          paid_sats: execResult.paidSats,
          charged_usd: execResult.chargedUsd,
          payment_intent: execResult.paymentIntent,
          latency_ms: execResult.latencyMs,
          candidates_considered: execResult.candidatesConsidered,
          mandated: false,
          stage_timings: execResult.stageTimings,
          ...(execResult.receipt ? { receipt: execResult.receipt } : {}),
          service_id: execResult.serviceId,
          data: parseResponseData(execResult.text)
        };
        const host = new URL(execResult.upstream).host;
        const receiptLine =
          `Receipt: charged ${formatChargedUsd(execResult.chargedMicros)} for ${execResult.paidSats} sats to ` +
          `${host} via ${execResult.route} — delivered in ${(execResult.latencyMs / 1000).toFixed(1)}s.`;

        return {
          content: [
            { type: 'text' as const, text: execResult.text },
            { type: 'text' as const, text: receiptLine }
          ],
          structuredContent: receipt,
          _meta: {
            'io.402index/receipt': receipt,
            'io.402index/serviceId': execResult.serviceId,
            'io.402index/chargedMicros': execResult.chargedMicros
          }
        };
      }

      // Path 3: Account-backed <vk>.<macaroon> cold calls run 1-RT direct ledger;
      // in-flight rawState retries & non-account/legacy-card callers stay on executeLegacyInvoke.
      if (
        typeof rawState !== 'string' &&
        auth?.authKind === 'vk_macaroon' &&
        auth.vkId &&
        ACCOUNT_ID_RE.test(auth.principal)
      ) {
        const guardErr = await enforceCommonAccessGuards(auth, mcpReq);
        if (guardErr) return guardErr;

        const authCheck = requireLedgerVkAuth(auth, false);
        if (!authCheck.ok) return authCheck.res;

        const rawCapability = typeof args.capability === 'string' ? args.capability.trim() : '';
        if (!rawCapability || rawCapability.length > 128 || URL_SHAPED_CAPABILITY_RE.test(rawCapability)) {
          return errResult('VALIDATION_ERROR: capability must be a non-empty capability or wrapper slug (not a URL)');
        }

        const nowMs = currentNowMs();
        const directSpec = vendorRegistry.get(rawCapability);
        if (directSpec) {
          recordRequestTelemetry({ routeOrService: directSpec.slug });
        }
        const candidatesOverride = directSpec
          ? [buildZeroCogsCandidate(directSpec, loadActiveDegradedRoutes(deps.routerDb, directSpec.slug, nowMs))]
          : undefined;
        const attribution = getAttribution();

        let execResult = await executeDirectLedgerCall(effectiveDeps, {
          capability: rawCapability,
          ...(args.input !== undefined ? { input: args.input } : {}),
          ...(args.params !== undefined ? { params: args.params } : {}),
          maxPriceUsd: effectiveMaxPriceUsd,
          auth: authCheck.auth,
          candidatesOverride,
          extraRoutes,
          attribution
        });
        if (
          !execResult.ok &&
          (execResult.code === 'NO_CANDIDATES' ||
            execResult.code === 'PRIVACY_TIER_FORBIDDEN' ||
            execResult.code === 'VALIDATION_ERROR') &&
          !candidatesOverride
        ) {
          const localSpecs = vendorRegistry
            .findByCapability(rawCapability)
            .filter((s) => isWholesaleSpecConfigured(s, deps.config.vendorKeys));
          let fallbackSpecs = localSpecs;
          if (execResult.code === 'PRIVACY_TIER_FORBIDDEN') {
            fallbackSpecs = localSpecs.filter(
              (s) => checkCandidateCaveats(authCheck.auth, [s.capability], 'tier1_curated', s.privacyTier).ok
            );
          } else if (execResult.code === 'VALIDATION_ERROR') {
            const zeroPii = isZeroPiiAccount(deps.routerDb, authCheck.auth.principal);
            fallbackSpecs = localSpecs.filter(
              (s) =>
                checkCandidateCaveats(authCheck.auth, [s.capability], 'tier1_curated', s.privacyTier).ok &&
                isPrivacyTierAllowed(zeroPii, s.privacyTier)
            );
          }
          if (fallbackSpecs.length > 0) {
            execResult = await executeDirectLedgerCall(effectiveDeps, {
              capability: rawCapability,
              ...(args.input !== undefined ? { input: args.input } : {}),
              ...(args.params !== undefined ? { params: args.params } : {}),
              maxPriceUsd: effectiveMaxPriceUsd,
              auth: authCheck.auth,
              candidatesOverride: fallbackSpecs.map((s) =>
                buildZeroCogsCandidate(s, loadActiveDegradedRoutes(deps.routerDb, s.slug, nowMs))
              ),
              extraRoutes,
              attribution
            });
          }
        }

        recordToolAttribution(
          authCheck.auth,
          'invoke',
          execResult.ok,
          execResult.ok ? execResult.chargedMicros : 0
        );

        if (!execResult.ok) {
          return execFailureToErrResult(execResult);
        }

        const receipt = {
          upstream: execResult.upstream,
          rail: execResult.rail,
          route: execResult.route,
          paid_sats: execResult.paidSats,
          charged_usd: execResult.chargedUsd,
          payment_intent: execResult.paymentIntent,
          latency_ms: execResult.latencyMs,
          candidates_considered: execResult.candidatesConsidered,
          mandated: false,
          stage_timings: execResult.stageTimings,
          ...(execResult.receipt ? { receipt: execResult.receipt } : {}),
          service_id: execResult.serviceId,
          data: parseResponseData(execResult.text)
        };
        const host = new URL(execResult.upstream).host;
        const receiptLine =
          `Receipt: charged ${formatChargedUsd(execResult.chargedMicros)} for ${execResult.paidSats} sats to ` +
          `${host} via ${execResult.route} — delivered in ${(execResult.latencyMs / 1000).toFixed(1)}s.`;

        return {
          content: [
            { type: 'text' as const, text: execResult.text },
            { type: 'text' as const, text: receiptLine }
          ],
          structuredContent: receipt,
          _meta: {
            'io.402index/receipt': receipt,
            'io.402index/serviceId': execResult.serviceId,
            'io.402index/chargedMicros': execResult.chargedMicros
          }
        };
      }

      const legacyArgs = {
        capability: args.capability!,
        ...(args.input !== undefined ? { input: args.input } : {}),
        ...(args.params !== undefined ? { params: args.params } : {}),
        max_price_usd: effectiveMaxPriceUsd
      };
      const legacyRes = await executeLegacyInvoke(effectiveDeps, legacyArgs, ctx);
      const isDelivered =
        legacyRes !== null &&
        typeof legacyRes === 'object' &&
        'structuredContent' in legacyRes &&
        Boolean((legacyRes as { structuredContent?: unknown }).structuredContent);
      const chargedMicrosMeta = isDelivered
        ? ((legacyRes as { _meta?: Record<string, unknown> })._meta?.['io.402index/chargedMicros'] as number | undefined)
        : 0;
      recordToolAttribution(
        auth,
        'invoke',
        isDelivered,
        typeof chargedMicrosMeta === 'number' && Number.isSafeInteger(chargedMicrosMeta) ? chargedMicrosMeta : 0
      );
      return legacyRes;
    }
  );

  // =========================================================================
  // Tool 4: account_status
  // =========================================================================
  server.registerTool(
    'account_status',
    {
      description:
        'Check your 402index account balances (paid, paid trial, zero-COGS trial), active API key caveats ' +
        '(including privacy_tier=green zero-PII enforcement), live 24h spend-cap state, recent tenant-scoped ' +
        'Ed25519 delivery receipts (up to 100 per page via before_seq), and optional Ed25519 Merkle inclusion ' +
        'proofs via receipt_seq.',
      inputSchema: accountStatusInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false
      }
    },
    async (args: AccountStatusArgs, ctx: unknown) => {
      const mcpReq = (ctx as { mcpReq?: McpReqSurface }).mcpReq ?? {};
      const auth = authContext.getStore();
      const guardErr = await enforceCommonAccessGuards(auth, mcpReq);
      if (guardErr) return guardErr;

      const authCheck = requireLedgerVkAuth(auth, true);
      if (!authCheck.ok) return authCheck.res;
      const verifiedAuth = authCheck.auth;

      let receiptProof: ReceiptProofResponse | undefined;
      if (args.receipt_seq !== undefined) {
        if (!deps.receiptStore) {
          return errResult('SERVICE_UNAVAILABLE: Merkle receipts are disabled');
        }
        let result: { proof: ReceiptProofResponse; buyerVkId: string | null } | null;
        try {
          result = deps.receiptStore.getProofWithOwner(args.receipt_seq);
        } catch (err) {
          return errResult(
            `INTERNAL_ERROR: ${sanitizePrivacyErrorText((err as Error)?.message || String(err), secretEnv)}`
          );
        }
        if (!result || !result.buyerVkId) {
          return errResult('NOT_FOUND: Receipt not found');
        }
        const ownerRow = stmtGetVkOwner.get(result.buyerVkId) as { principal: string } | undefined;
        if (!ownerRow || ownerRow.principal !== verifiedAuth.principal) {
          return errResult('NOT_FOUND: Receipt not found');
        }
        receiptProof = result.proof;
      }

      const nowMs = currentNowMs();

      const bal = billingLedger.getBalance(verifiedAuth.principal, { nowMs }) ?? {
        accountId: verifiedAuth.principal,
        paidMicros: 0,
        betaPaidMicros: 0,
        trialPaidMicros: 0,
        trialZeroCogsMicros: 0,
        totalMicros: 0
      };

      const spendSummary = await spendCapStore.getSpendSummary({
        principal: verifiedAuth.principal,
        vkId: verifiedAuth.vkId ?? undefined,
        nowMs
      });

      const receiptsLimit = Math.max(0, Math.min(100, Math.trunc(args.receipts_limit)));
      const recentReceiptRows =
        receiptsLimit > 0
          ? ((args.before_seq !== undefined
              ? stmtListRecentReceiptsBeforeSeq.all(verifiedAuth.principal, args.before_seq, receiptsLimit)
              : stmtListRecentReceipts.all(verifiedAuth.principal, receiptsLimit)) as {
              ledger_id: number;
              buyer_vk_id: string | null;
              service_id: string | null;
              upstream: string | null;
              rail: string | null;
              route: string | null;
              charged_usd: number | null;
              delivered: number | null;
              loss_sats: number;
              latency_ms: number | null;
              failure_reason: string | null;
              resolved_at: string | null;
              created_at: string;
              receipt_seq: number | null;
              leaf_hash: string | null;
              tree_root: string | null;
              signature: string | null;
              public_key_id: string | null;
            }[])
          : [];
      const recentReceipts = recentReceiptRows.map((row) => ({
        ledger_id: row.ledger_id,
        receipt_seq: row.receipt_seq,
        buyer_vk_id: row.buyer_vk_id,
        service_id: row.service_id,
        upstream: row.upstream,
        rail: row.rail,
        route: row.route,
        charged_usd: row.charged_usd,
        delivered: row.delivered === null ? null : row.delivered === 1,
        loss_sats: row.loss_sats,
        latency_ms: row.latency_ms,
        failure_reason: row.failure_reason,
        resolved_at: row.resolved_at,
        created_at: row.created_at,
        leaf_hash: row.leaf_hash,
        tree_root: row.tree_root,
        signature: row.signature,
        public_key_id: row.public_key_id
      }));

      const payload = {
        account_id: verifiedAuth.principal,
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
        key: {
          vk_id: verifiedAuth.vkId,
          max_usd_per_run: verifiedAuth.maxUsdPerRun,
          max_usd_daily: verifiedAuth.maxUsdDaily,
          expires_at: verifiedAuth.expiresAt,
          allowed_capabilities: verifiedAuth.allowedCapabilities,
          allowed_tiers: verifiedAuth.allowedTiers,
          privacy_tier: verifiedAuth.privacyTier
        },
        spend_caps: {
          hard_max_daily_usd: spendSummary.hard_max_daily_usd,
          as_of_ms: spendSummary.as_of_ms,
          principal: spendSummary.principal_summary ?? null,
          key: spendSummary.vk_summary ?? null
        },
        recent_receipts: recentReceipts,
        ...(receiptProof !== undefined ? { receipt_proof: receiptProof } : {})
      };

      recordToolAttribution(verifiedAuth, 'account_status', false, 0);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
        structuredContent: payload
      };
    }
  );
}
