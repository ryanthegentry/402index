import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import type { Database } from 'better-sqlite3';
import { authContext, isCredentialRevoked, type AuthPrincipal } from './auth.js';
import { clearRequestTelemetryError, recordRequestTelemetry } from './access-log.js';
import { secretEnvFromConfig } from './backup.js';
import { createBillingLedger, type BillingLedger } from './billing/ledger.js';
import { DEFAULT_ZERO_COGS_FEE_MICROS, formatChargedUsd } from './billing/pricing.js';
import { DEFAULT_MCP_DISCOVER_TIMEOUT_MS, MAX_MCP_DISCOVER_TIMEOUT_MS } from './config.js';
import { loadActiveDegradedRoutes } from './db.js';
import {
  isHealthyEligibleCatalogRow,
  mergeDiscoverServices,
  scoreLocalDiscoverMatch,
  tokenizeDiscoverQuery,
  tokenizeDiscoverWords
} from './discover-helpers.js';
import { PRIVACY_TIER_RANK, type PrivacyTier } from './macaroon.js';
import { sanitizePrivacyErrorText } from './privacy/headers.js';
import { resolveApiBases, toCapabilitySlug, type Candidate } from './quote.js';
import {
  asNullableNumber,
  asNullableString,
  buildTelemetryFromRow,
  catalogRowToCandidate,
  fetchBoundedJson,
  fetchServiceWithFallbacks,
  isPlainObject,
  isTruthyFlag,
  isWaveASettleableCatalogRow,
  normalizeCapabilitiesList,
  normalizeRailsList,
  normalizeSupplyTier,
  parseBoundedInputSchema,
  validateServiceId
} from './service-lookup.js';
import type { ReceiptProofResponse } from './receipts.js';
import {
  buildZeroCogsCandidate,
  CANONICAL_ROUTE_CATALOG,
  CANONICAL_ROUTE_SLUGS,
  computeCatalogBuyerPriceUsd,
  computeWrapperBuyerPriceUsd,
  fetchCachedCapabilityRoutes,
  isCandidateSettleableOnActiveRoutes,
  isExactUrlFallbackForPrimary,
  planCanonicalRoute,
  rankNonLocusFirst,
  resolveCanonicalRouteCatalogEntries,
  resolveLazyBtcUsd,
  ZERO_COGS_CANONICAL_FALLBACKS,
  type CanonicalRouteCatalogEntry,
  type CanonicalRouteSlug,
  type CatalogBuyerPriceOptions
} from './routes/canonical-routes.js';
import type { Route } from './routes/index.js';
import { recordAppAttribution } from './routes/rest-v1.js';
import { createSaasResellerRoute } from './routes/saas-reseller.js';
import { filterSettleableRoutes } from './settlement/index.js';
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
const URL_SHAPED_CAPABILITY_RE = /(?:^[a-z][a-z0-9+.-]*:\/\/)|:\/\//i;

const DEFAULT_DISCOVER_TIMEOUT_MS = DEFAULT_MCP_DISCOVER_TIMEOUT_MS;
const DISCOVER_CACHE_TTL_MS = 30_000;
const DISCOVER_CACHE_STALE_TTL_MS = 600_000;
const DISCOVER_CACHE_MAX_ENTRIES = 256;

type DiscoverDegradedReason = 'directory_timeout' | 'directory_error';

const CURATED_VERIFIED_TIERS = new Set(['tier1_curated', 'curated', 'verified']);

interface DiscoverCacheEntry {
  rows: Record<string, unknown>[];
  freshUntil: number;
  staleUntil: number;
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

function getFreshCachedDiscoverRows(db: Database, urlKey: string, nowMs: number): Record<string, unknown>[] | null {
  const cache = getDiscoverCache(db);
  const entry = cache.get(urlKey);
  if (!entry) return null;
  if (nowMs < entry.freshUntil) return entry.rows;
  return null;
}

function getStaleCachedDiscoverRows(db: Database, urlKey: string, nowMs: number): Record<string, unknown>[] | null {
  const cache = getDiscoverCache(db);
  const entry = cache.get(urlKey);
  if (!entry) return null;
  if (nowMs >= entry.staleUntil) {
    cache.delete(urlKey);
    return null;
  }
  return entry.rows;
}

function setCachedDiscoverRows(db: Database, urlKey: string, rows: Record<string, unknown>[], nowMs: number): void {
  const cache = getDiscoverCache(db);
  if (cache.has(urlKey)) {
    cache.delete(urlKey);
  } else if (cache.size >= DISCOVER_CACHE_MAX_ENTRIES) {
    for (const [k, v] of cache) {
      if (nowMs >= v.staleUntil) cache.delete(k);
    }
    if (cache.size >= DISCOVER_CACHE_MAX_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  }
  cache.set(urlKey, {
    rows,
    freshUntil: nowMs + DISCOVER_CACHE_TTL_MS,
    staleUntil: nowMs + DISCOVER_CACHE_STALE_TTL_MS
  });
}

function isCuratedOrVerifiedRow(row: Record<string, unknown>): boolean {
  const tier = normalizeSupplyTier(row.supply_tier);
  if (tier && CURATED_VERIFIED_TIERS.has(tier)) return true;
  if (isTruthyFlag(row.verified) || isTruthyFlag(row.domain_verified) || isTruthyFlag(row.delivery_verified)) {
    return true;
  }
  return false;
}

function fallbackDescriptorFromRow(
  row: Record<string, unknown>,
  idx: number,
  priceOpts: CatalogBuyerPriceOptions = {}
) {
  const fallbackSource = asNullableString(row.fallback_source);
  return {
    id: asNullableString(row.id) ?? `fallback-${idx}`,
    name: asNullableString(row.name) ?? asNullableString(row.id) ?? 'unknown',
    url: asNullableString(row.url),
    protocol: asNullableString(row.protocol),
    price_usd: computeCatalogBuyerPriceUsd(row, priceOpts),
    hops: asNullableNumber(row.hops) ?? idx + 1,
    priority: asNullableNumber(row.priority) ?? idx + 1,
    ...(fallbackSource !== null ? { fallback_source: fallbackSource } : {})
  };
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

function fallbackDescriptorFromCandidate(
  c: Candidate,
  idx: number,
  priceOpts: CatalogBuyerPriceOptions = {}
) {
  return {
    id: c.id,
    name: c.name,
    url: c.url,
    protocol: c.protocol ?? c.rails?.[0] ?? null,
    price_usd: computeCatalogBuyerPriceUsd(c, priceOpts),
    hops: idx + 1,
    priority: idx + 1
  };
}

// =========================================================================
// Tool Input Schemas
// =========================================================================

const discoverInputSchema = z
  .object({
    q: z
      .string()
      .max(200)
      .optional()
      .describe('Free-text search query matching service names, providers, capabilities, or descriptions.'),
    capability: z
      .string()
      .max(128)
      .optional()
      .describe('Filter by capability slug (e.g., "web-search", "doc-parse", "onchain-data").'),
    protocol: z
      .enum(['l402', 'x402', 'mpp', 'reseller'])
      .optional()
      .describe('Filter by lowercase payment protocol ("l402", "x402", "mpp", or "reseller").'),
    privacy_tier: z
      .enum(['green', 'yellow', 'red'])
      .optional()
      .describe('Maximum allowed privacy tier ("green", "yellow", or "red"); cannot exceed key policy.'),
    max_price_usd: z
      .number()
      .finite()
      .min(0)
      .max(10_000)
      .optional()
      .describe('Maximum buyer price in USD per call (including router spread).'),
    include_unverified: z
      .boolean()
      .optional()
      .default(false)
      .describe('Include unverified healthy directory services alongside curated/verified listings.'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .default(15)
      .describe('Maximum number of services to return (1-50, default 15).')
  })
  .strict();

type DiscoverArgs = z.infer<typeof discoverInputSchema>;

const describeAndQuoteInputSchema = z
  .object({
    route: z
      .enum(CANONICAL_ROUTE_SLUGS)
      .optional()
      .describe('Canonical route slug to inspect and quote (provide exactly one of route, capability, or service_id).'),
    capability: z
      .string()
      .max(128)
      .optional()
      .describe('Capability slug to inspect and quote (provide exactly one of route, capability, or service_id).'),
    service_id: z
      .string()
      .max(128)
      .optional()
      .describe('Specific service ID or local wrapper slug to inspect and quote (provide exactly one of route, capability, or service_id).'),
    input: z
      .string()
      .optional()
      .describe('Optional raw string input for live quoting (mutually exclusive with params).'),
    params: z
      .union([z.record(z.string(), z.unknown()), z.array(z.unknown())])
      .optional()
      .describe('Optional structured JSON object or array parameters for live quoting (mutually exclusive with input).'),
    max_price_usd: z
      .number()
      .finite()
      .positive()
      .max(1000)
      .optional()
      .describe('Optional per-call USD price ceiling for live quoting (defaults to 1.0).')
  })
  .strict();

type DescribeAndQuoteArgs = z.infer<typeof describeAndQuoteInputSchema>;

const metaInvokeInputSchema = z
  .object({
    capability: z
      .string()
      .max(128)
      .optional()
      .describe('Capability slug or wrapper slug to invoke (provide exactly one of route, capability, or service_id).'),
    service_id: z
      .string()
      .max(128)
      .optional()
      .describe('Specific service ID or local wrapper slug to invoke directly (provide exactly one of route, capability, or service_id).'),
    route: z
      .enum(CANONICAL_ROUTE_SLUGS)
      .optional()
      .describe('Canonical route slug to invoke with normalized input/output (provide exactly one of route, capability, or service_id).'),
    input: z
      .string()
      .optional()
      .describe('Optional raw string payload for the upstream endpoint (mutually exclusive with params).'),
    params: z
      .union([z.record(z.string(), z.unknown()), z.array(z.unknown())])
      .optional()
      .describe('Optional structured JSON object or array parameters for the upstream endpoint (mutually exclusive with input).'),
    max_price_usd: z
      .number()
      .finite()
      .positive()
      .max(1000)
      .optional()
      .describe('Maximum buyer USD willing to pay for this call (defaults to 1.0).')
  })
  .strict();

type MetaInvokeArgs = z.infer<typeof metaInvokeInputSchema>;

const accountStatusInputSchema = z
  .object({
    receipts_limit: z
      .number()
      .int()
      .min(0)
      .max(100)
      .optional()
      .default(10)
      .describe('Number of recent tenant-scoped delivery receipts to return (0-100, default 10).'),
    before_seq: z
      .number()
      .int()
      .min(1)
      .max(Number.MAX_SAFE_INTEGER)
      .optional()
      .describe('Pagination cursor: return receipts with receipt_seq strictly less than this value.'),
    receipt_seq: z
      .number()
      .int()
      .min(1)
      .max(Number.MAX_SAFE_INTEGER)
      .optional()
      .describe('Specific receipt sequence number to retrieve with full Ed25519 and Merkle inclusion proof.')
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
  const effectiveRoutes: Route[] = [
    ...deps.routes,
    ...(deps.routes.some((r) => r.name === saasResellerRoute.name) ? [] : [saasResellerRoute])
  ];
  const getActiveRoutes = (): Route[] => filterSettleableRoutes(effectiveRoutes, deps.registry);
  const effectiveRouteNames = [
    ...new Set([...deps.routes.map((r) => r.name), saasResellerRoute.name])
  ];
  const rawDiscoverTimeoutMs = deps.mcpDiscoverTimeoutMs ?? deps.config.mcpDiscoverTimeoutMs;
  const discoverTimeoutMs =
    typeof rawDiscoverTimeoutMs === 'number' &&
    Number.isFinite(rawDiscoverTimeoutMs) &&
    rawDiscoverTimeoutMs > 0
      ? Math.min(MAX_MCP_DISCOVER_TIMEOUT_MS, rawDiscoverTimeoutMs)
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
      sl.fee_sats,
      sl.loss_sats,
      sl.latency_ms,
      sl.failure_reason,
      sl.resolved_at,
      sl.created_at,
      mr.seq AS receipt_seq,
      mr.leaf_hash
    FROM spend_ledger sl
    LEFT JOIN merkle_receipts mr ON mr.seq = sl.receipt_seq`;
  const stmtListRecentReceipts = deps.routerDb.prepare(
    `${recentReceiptsSelectCols}
     WHERE sl.principal = ?
     ORDER BY sl.receipt_seq DESC, sl.id DESC
     LIMIT ?`
  );
  const stmtListRecentReceiptsBeforeSeq = deps.routerDb.prepare(
    `${recentReceiptsSelectCols}
     WHERE sl.principal = ? AND sl.receipt_seq IS NOT NULL AND sl.receipt_seq < ?
     ORDER BY sl.receipt_seq DESC, sl.id DESC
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
  }): Promise<
    | { ok: true; rows: Record<string, unknown>[]; stale: boolean }
    | { ok: false; degradedReason: DiscoverDegradedReason; retryable: boolean }
  > {
    const { v1Base, v2Base } = resolveApiBases(deps.config.indexApiBase);
    const startWall = Date.now();
    const deadlineWall = startWall + params.timeoutMs;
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
    ): Promise<
      | { ok: true; rows: Record<string, unknown>[] }
      | {
          ok: false;
          status: number | null;
          isTransient: boolean;
          degradedReason: DiscoverDegradedReason;
        }
    > => {
      const cached = getFreshCachedDiscoverRows(deps.routerDb, url, currentNowMs());
      if (cached) return { ok: true, rows: cached };

      const remaining = deadlineWall - Date.now();
      const fetched = await fetchBoundedJson(deps.fetchImpl, url, remaining);
      if (!fetched.ok) {
        const isTransient =
          fetched.timedOut === true ||
          fetched.status === null ||
          fetched.status === 429 ||
          (fetched.status >= 500 && fetched.status <= 599);
        const degradedReason: DiscoverDegradedReason = fetched.timedOut
          ? 'directory_timeout'
          : 'directory_error';
        return { ok: false, status: fetched.status, isTransient, degradedReason };
      }
      if (!isPlainObject(fetched.body)) {
        return { ok: false, status: fetched.status, isTransient: false, degradedReason: 'directory_error' };
      }
      const rows = extract(fetched.body);
      if (!rows) {
        return { ok: false, status: fetched.status, isTransient: false, degradedReason: 'directory_error' };
      }
      setCachedDiscoverRows(deps.routerDb, url, rows, currentNowMs());
      return { ok: true, rows };
    };

    if (params.capabilitySlug) {
      const routesUrl = new URL(`${v1Base}/capabilities/${encodeURIComponent(params.capabilitySlug)}/routes`);
      routesUrl.searchParams.set('limit', limitParam);
      if (protoParam) routesUrl.searchParams.set('protocol', protoParam);
      if (maxPriceParam) routesUrl.searchParams.set('max_price_usd', maxPriceParam);
      if (privacyParam) routesUrl.searchParams.set('privacy_tier', privacyParam);
      const routesUrlStr = routesUrl.toString();

      const discoverUrl = new URL(`${v2Base}/discover`);
      discoverUrl.searchParams.set('capability', params.capabilitySlug);
      if (protoParam) discoverUrl.searchParams.set('protocol', protoParam);
      if (maxPriceParam) discoverUrl.searchParams.set('max_price_usd', maxPriceParam);
      if (privacyParam) discoverUrl.searchParams.set('privacy_tier', privacyParam);
      discoverUrl.searchParams.set('limit', limitParam);
      const discoverUrlStr = discoverUrl.toString();

      const routesRes = await readCachedOrFetch(routesUrlStr, (body) =>
        Array.isArray(body.routes) ? body.routes.filter(isPlainObject) : null
      );
      if (routesRes.ok && routesRes.rows.length > 0) {
        return { ok: true, rows: routesRes.rows, stale: false };
      }
      if (!routesRes.ok && routesRes.status !== 404) {
        if (routesRes.isTransient) {
          const staleNowMs = currentNowMs();
          const staleRoutes = getStaleCachedDiscoverRows(deps.routerDb, routesUrlStr, staleNowMs);
          if (staleRoutes && staleRoutes.length > 0) {
            return { ok: true, rows: staleRoutes, stale: true };
          }
          const staleDiscover = getStaleCachedDiscoverRows(deps.routerDb, discoverUrlStr, staleNowMs);
          if (staleDiscover) {
            return { ok: true, rows: staleDiscover, stale: true };
          }
          if (staleRoutes) {
            return { ok: true, rows: staleRoutes, stale: true };
          }
        }
        return {
          ok: false,
          degradedReason: routesRes.degradedReason,
          retryable: routesRes.isTransient
        };
      }

      const fallbackRes = await readCachedOrFetch(discoverUrlStr, (body) =>
        Array.isArray(body.candidates) ? body.candidates.filter(isPlainObject) : null
      );
      if (fallbackRes.ok) {
        return { ok: true, rows: fallbackRes.rows, stale: false };
      }
      if (fallbackRes.isTransient) {
        const staleDiscover = getStaleCachedDiscoverRows(deps.routerDb, discoverUrlStr, currentNowMs());
        if (staleDiscover) {
          return { ok: true, rows: staleDiscover, stale: true };
        }
      }
      return {
        ok: false,
        degradedReason: fallbackRes.degradedReason,
        retryable: fallbackRes.isTransient
      };
    }

    const discoverUrl = new URL(`${v2Base}/discover`);
    if (params.q) discoverUrl.searchParams.set('q', params.q);
    if (protoParam) discoverUrl.searchParams.set('protocol', protoParam);
    if (maxPriceParam) discoverUrl.searchParams.set('max_price_usd', maxPriceParam);
    if (privacyParam) discoverUrl.searchParams.set('privacy_tier', privacyParam);
    discoverUrl.searchParams.set('limit', limitParam);
    const discoverUrlStr = discoverUrl.toString();
    const discoverRes = await readCachedOrFetch(discoverUrlStr, (body) =>
      Array.isArray(body.candidates) ? body.candidates.filter(isPlainObject) : null
    );
    if (discoverRes.ok) {
      return { ok: true, rows: discoverRes.rows, stale: false };
    }
    if (discoverRes.isTransient) {
      const staleRows = getStaleCachedDiscoverRows(deps.routerDb, discoverUrlStr, currentNowMs());
      if (staleRows) {
        return { ok: true, rows: staleRows, stale: true };
      }
    }
    return {
      ok: false,
      degradedReason: discoverRes.degradedReason,
      retryable: discoverRes.isTransient
    };
  }

  const lookupServiceWithFallbacks = (
    serviceId: string,
    timeoutMs: number,
    privacyTier?: PrivacyTier | null
  ) =>
    fetchServiceWithFallbacks({
      serviceId,
      indexApiBase: deps.config.indexApiBase,
      fetchImpl: deps.fetchImpl,
      timeoutMs,
      privacyTier
    });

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
        'across l402, x402, mpp, and reseller protocols. Enforces API key caveats including privacy_tier=green ' +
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
      const discoverDeadlineWall = Date.now() + discoverTimeoutMs;
      const nowMs = currentNowMs();
      const activeRoutes = getActiveRoutes();

      // 1. Eligible in-process $0-COGS + active commercial wholesale wrappers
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
        price_sats: number | null;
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
            price_sats: null,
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

      // 2. Bounded upstream discovery (configurable timeout up to 5s, 512 KiB cap, 30s fresh / 10m stale cache) BEFORE resolving dynamic canonical routes
      const upstreamServices: DiscoveredServiceItem[] = [];
      const eligibleUpstreamRows: Record<string, unknown>[] = [];
      let rawUpstreamRows: Record<string, unknown>[] = [];
      let degraded = false;
      let stale = false;
      let degradedReason: DiscoverDegradedReason | undefined;
      let retryable: boolean | undefined;
      if (protocolFilter !== 'reseller') {
        try {
          const upstream = await fetchUpstreamDiscoverRows({
            capabilitySlug: capabilityFilter,
            q,
            protocol: protocolFilter || undefined,
            maxPriceUsd: effectiveMaxPrice,
            privacyTier: effectivePrivacyTier,
            timeoutMs: Math.max(0, discoverDeadlineWall - Date.now())
          });
          if (!upstream.ok) {
            degraded = true;
            degradedReason = upstream.degradedReason;
            retryable = upstream.retryable;
          } else {
            rawUpstreamRows = upstream.rows;
            stale = upstream.stale;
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
              if (!isWaveASettleableCatalogRow(row)) continue;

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

              seenUpstream.add(id);
              eligibleUpstreamRows.push(row);
            }
          }
        } catch {
          degraded = true;
          stale = false;
          degradedReason = 'directory_error';
          retryable = true;
        }
      }

      // 3. Dynamic canonical routes (reuse primary rows, enrich missing eligible directory routes within deadline)
      const directoryRowsByCapability = new Map<string, Record<string, unknown>[]>();
      for (const row of rawUpstreamRows) {
        const caps = normalizeCapabilitiesList(row.capabilities);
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
        const remainingEnrichMs = discoverDeadlineWall - Date.now();
        if (missingCaps.length > 0 && remainingEnrichMs > 0) {
          const enriched = await Promise.all(
            missingCaps.map(async (cap) => ({
              cap,
              rows: await fetchCachedCapabilityRoutes(deps.routerDb, {
                fetchImpl: deps.fetchImpl,
                indexApiBase: deps.config.indexApiBase,
                capability: cap,
                privacyTier: effectivePrivacyTier,
                timeoutMs: Math.max(0, discoverDeadlineWall - Date.now()),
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

      // Lazy, deadline-bounded btcUsd lookup only when an eligible settleable directory row needs it
      const settleableDirRowsForBtc: Record<string, unknown>[] = [];
      for (const [cap, rows] of directoryRowsByCapability) {
        for (const r of rows) {
          const candidatesToCheck = [
            r,
            ...(Array.isArray(r.fallbacks) ? r.fallbacks.filter(isPlainObject) : [])
          ];
          for (const item of candidatesToCheck) {
            if (!isHealthyEligibleCatalogRow(item)) continue;
            const cand = catalogRowToCandidate(item, deps.routerDb, nowMs);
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
        deps.btcUsd,
        [...eligibleUpstreamRows, ...settleableDirRowsForBtc],
        Math.max(0, discoverDeadlineWall - Date.now()),
        vendorRegistry
      );

      const discoverPriceOpts: CatalogBuyerPriceOptions = {
        spreadBps: deps.config.spreadBps,
        zeroCogsFeeMicros: deps.config.zeroCogsFeeMicros,
        btcUsd: btcUsdForPricing,
        vendorRegistry
      };
      for (const row of eligibleUpstreamRows) {
        const id = asNullableString(row.id)!;
        const caps = normalizeCapabilitiesList(row.capabilities);
        const supplyTier = normalizeSupplyTier(row.supply_tier);
        const proto = asNullableString(row.protocol) ?? 'unknown';
        const rails = normalizeRailsList(row);
        const buyerPriceUsd =
          computeCatalogBuyerPriceUsd(row, discoverPriceOpts) ?? asNullableNumber(row.price_usd);
        if (effectiveMaxPrice !== null && buyerPriceUsd !== null && buyerPriceUsd > effectiveMaxPrice) {
          continue;
        }
        const rawPriceSats = asNullableNumber(row.price_sats);
        const priceSats =
          rawPriceSats !== null && Number.isSafeInteger(rawPriceSats) && rawPriceSats >= 0
            ? rawPriceSats
            : null;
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
          price_usd: buyerPriceUsd,
          price_sats: priceSats,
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

      const resolvedCanonicalCatalog = resolveCanonicalRouteCatalogEntries({
        routerDb: deps.routerDb,
        vendorRegistry,
        vendorKeys: deps.config.vendorKeys,
        spreadBps: deps.config.spreadBps,
        zeroCogsFeeMicros: deps.config.zeroCogsFeeMicros,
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
          if (rem >= 5) {
            const localCap = qTokens.length >= 2 ? Math.min(5, Math.max(3, Math.floor(rem / 3))) : 3;
            const reservedLocal = Math.min(loc.length, localCap);
            const dirTake = Math.min(up.length, rem - reservedLocal);
            const localTake = Math.min(loc.length, rem - dirTake);
            return [...up.slice(0, dirTake), ...loc.slice(0, localTake)];
          }
          return [...up, ...loc].slice(0, rem);
        }
      });

      const payload = {
        canonical_routes: canonicalRoutes,
        services: sliced,
        total,
        degraded,
        ...(stale ? { stale: true } : {}),
        ...(degraded && degradedReason !== undefined ? { degraded_reason: degradedReason } : {}),
        ...(degraded && retryable !== undefined ? { retryable } : {})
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

      const firmQuoteFromResult = (qRes: {
        quotedMicros: number;
        cogsUsd: number;
        serviceId: string;
        upstream: string;
        rail: string;
        route: string;
        expiresAt: number | null;
        candidatesConsidered: number;
        quotedSats?: number;
        quotedFeeSats?: number;
      }): Record<string, unknown> => ({
        firm: true,
        quoted_usd: microsToUsd(qRes.quotedMicros),
        quoted_micros: qRes.quotedMicros,
        cogs_usd: qRes.cogsUsd,
        service_id: qRes.serviceId,
        upstream: qRes.upstream,
        rail: qRes.rail,
        route: qRes.route,
        expires_at: qRes.expiresAt,
        candidates_considered: qRes.candidatesConsidered,
        ...(qRes.quotedSats !== undefined ? { quoted_sats: qRes.quotedSats } : {}),
        ...(qRes.quotedFeeSats !== undefined ? { quoted_fee_sats: qRes.quotedFeeSats } : {})
      });

      const handleFailedQuote = (
        qRes: { code: string; error: string; details?: Record<string, unknown> },
        baseQuote: Record<string, unknown>
      ): { errorRes: ReturnType<typeof errResult> } | { quote: Record<string, unknown> } => {
        if (qRes.code === 'PRIVACY_TIER_FORBIDDEN') {
          return { errorRes: errResult(`${qRes.code}: ${qRes.error}`) };
        }
        if (args.params === undefined && args.input === undefined && qRes.code === 'VALIDATION_ERROR') {
          clearRequestTelemetryError();
          return {
            quote: {
              ...baseQuote,
              quote_reason: 'params_required'
            }
          };
        }
        recordRequestTelemetry({
          isInvokeError: true,
          errorCode: qRes.code,
          errorSummary: qRes.error
        });
        if (
          qRes.code === 'CANDIDATE_DEGRADED' ||
          (qRes.code === 'ALL_CANDIDATES_FAILED' &&
            (qRes.details?.['io.402index/error'] as { reason?: unknown } | undefined)?.reason !==
              'budget_exceeded')
        ) {
          degraded = true;
        }
        return {
          quote: {
            ...baseQuote,
            quote_error: qRes.code,
            quote_error_detail: sanitizePrivacyErrorText(qRes.error, secretEnv)
          }
        };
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

        const activeRoutes = getActiveRoutes();
        const dqDeadlineWall = Date.now() + discoverTimeoutMs;
        let telemetry = buildTelemetryFromRow(null);
        let fallbackChain: Record<string, unknown>[] = [];
        let btcUsdForPricing = 0;
        const directoryRowsByCapability = new Map<string, Record<string, unknown>[]>();
        const degradedModeAMatches: { serviceId: string; routes: string[] }[] = [];
        let modeAHasHealthyDirectoryCandidate = false;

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
            directoryRowsByCapability.set(entry.capabilities[0], upstream.rows);
            const rowByCandidate = new Map<Candidate, Record<string, unknown>>();
            const settleableCandidates: Candidate[] = [];
            const rowsForBtc: Record<string, unknown>[] = [];
            for (const r of upstream.rows) {
              if (!isHealthyEligibleCatalogRow(r) || !isWaveASettleableCatalogRow(r) || !isRowAllowedByPolicy(r)) {
                continue;
              }
              const cand = catalogRowToCandidate(r, deps.routerDb, nowMs);
              if (!cand) continue;
              const supporting = activeRoutes.filter((rt) => rt.supports(cand));
              if (supporting.length === 0) continue;
              if (!isCandidateSettleableOnActiveRoutes(cand, activeRoutes)) {
                const blockedRoutes = cand.degradedRoutes.includes('*')
                  ? ['*', ...supporting.map((rt) => rt.name)]
                  : supporting.map((rt) => rt.name);
                degradedModeAMatches.push({ serviceId: cand.id, routes: blockedRoutes });
                continue;
              }
              rowByCandidate.set(cand, r);
              settleableCandidates.push(cand);
              rowsForBtc.push(r);
            }
            modeAHasHealthyDirectoryCandidate = settleableCandidates.length > 0;
            const rankedCandidates = rankNonLocusFirst(settleableCandidates);
            const rankedRows = rankedCandidates.map((c) => rowByCandidate.get(c)!);
            if (rankedRows.length > 0) {
              const firstRow = rankedRows[0];
              telemetry = buildTelemetryFromRow(firstRow);
              const rawFbs = Array.isArray(firstRow.fallbacks)
                ? firstRow.fallbacks.filter((fb): fb is Record<string, unknown> => {
                    if (
                      !isPlainObject(fb) ||
                      !isHealthyEligibleCatalogRow(fb) ||
                      !isWaveASettleableCatalogRow(fb) ||
                      !isRowAllowedByPolicy(fb)
                    ) {
                      return false;
                    }
                    const fbCand = catalogRowToCandidate(fb, deps.routerDb, nowMs);
                    return fbCand !== null && isCandidateSettleableOnActiveRoutes(fbCand, activeRoutes);
                  })
                : [];
              btcUsdForPricing = await resolveLazyBtcUsd(
                deps.btcUsd,
                [...rowsForBtc, ...rawFbs],
                Math.max(0, dqDeadlineWall - Date.now()),
                vendorRegistry
              );
              const priceOpts: CatalogBuyerPriceOptions = {
                spreadBps: deps.config.spreadBps,
                zeroCogsFeeMicros: deps.config.zeroCogsFeeMicros,
                btcUsd: btcUsdForPricing,
                vendorRegistry
              };
              if (rawFbs.length > 0) {
                fallbackChain = rawFbs.map((fb, idx) => fallbackDescriptorFromRow(fb, idx, priceOpts));
              } else {
                fallbackChain = rankedRows.slice(1, 6).map((r, idx) => fallbackDescriptorFromRow(r, idx, priceOpts));
              }
            }
          }
        } else {
          const specs = zeroCogsSlugs
            .map((s) => vendorRegistry.get(s))
            .filter((s): s is VendorWrapperSpec => {
              if (!s) return false;
              if (!isWholesaleSpecConfigured(s, deps.config.vendorKeys)) return false;
              if (!checkCandidateCaveats(auth, [s.capability], 'tier1_curated', s.privacyTier).ok) return false;
              if (!isPrivacyTierAllowed(zeroPii, s.privacyTier)) return false;
              const deg = loadActiveDegradedRoutes(deps.routerDb, s.slug, nowMs);
              if (deg.includes('*') || deg.includes('saas-reseller')) {
                degradedModeAMatches.push({
                  serviceId: s.slug,
                  routes: deg.includes('*') ? ['*', 'saas-reseller'] : ['saas-reseller']
                });
                return false;
              }
              return true;
            });
          modeAHasHealthyDirectoryCandidate = specs.length > 0;
          fallbackChain = specs.map((s, idx) =>
            fallbackDescriptorFromSpec(s, idx, deps.config.spreadBps, deps.config.zeroCogsFeeMicros)
          );
        }

        const resolvedEntry = resolveCanonicalRouteCatalogEntries({
          routerDb: deps.routerDb,
          vendorRegistry,
          vendorKeys: deps.config.vendorKeys,
          spreadBps: deps.config.spreadBps,
          zeroCogsFeeMicros: deps.config.zeroCogsFeeMicros,
          btcUsd: btcUsdForPricing,
          auth,
          zeroPii,
          activeRoutes,
          nowMs,
          directoryRowsByCapability,
          slugs: [entry.slug]
        })[0];

        let effectiveMinPriceUsd = resolvedEntry.min_price_usd;
        let quote: Record<string, unknown> = {
          firm: false,
          min_price_usd: effectiveMinPriceUsd,
          protocols: resolvedEntry.protocols
        };

        const modeADegradedSummaryDetail =
          degradedModeAMatches.length > 0
            ? `CANDIDATE_DEGRADED: all matching routes are currently in degraded cooldown: ${degradedModeAMatches
                .slice(0, 5)
                .map((m) => `${m.serviceId} (${m.routes.join(', ')})`)
                .join('; ')}`
            : null;
        const modeAAllDegradedDetail = !modeAHasHealthyDirectoryCandidate ? modeADegradedSummaryDetail : null;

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
            if (plan.code === 'NO_CANDIDATES' && modeADegradedSummaryDetail !== null) {
              degraded = true;
              recordRequestTelemetry({
                isInvokeError: true,
                errorCode: 'CANDIDATE_DEGRADED',
                errorSummary: modeADegradedSummaryDetail
              });
              quote = {
                ...quote,
                quote_error: 'CANDIDATE_DEGRADED',
                quote_error_detail: sanitizePrivacyErrorText(modeADegradedSummaryDetail, secretEnv)
              };
            } else {
              degraded = true;
              recordRequestTelemetry({
                isInvokeError: true,
                errorCode: plan.code,
                errorSummary: plan.error
              });
              quote = {
                ...quote,
                quote_error: plan.code,
                quote_error_detail: sanitizePrivacyErrorText(plan.error, secretEnv)
              };
            }
          } else {
            const runnableCandidates: Candidate[] = [];
            for (const c of plan.candidatesOverride) {
              if (!checkCandidateCaveats(auth, c.capabilities, c.supplyTier, c.privacyTier).ok) continue;
              if (!isPrivacyTierAllowed(zeroPii, c.privacyTier)) continue;
              if (!isCandidateSettleableOnActiveRoutes(c, activeRoutes)) continue;
              const resolvedReq = await plan.resolveCandidateRequest(c);
              if (resolvedReq === null) continue;
              runnableCandidates.push(c);
            }
            if (btcUsdForPricing <= 0 && runnableCandidates.length > 0) {
              btcUsdForPricing = await resolveLazyBtcUsd(
                deps.btcUsd,
                runnableCandidates,
                Math.max(250, dqDeadlineWall - Date.now()),
                vendorRegistry
              );
            }
            const planPriceOpts: CatalogBuyerPriceOptions = {
              spreadBps: deps.config.spreadBps,
              zeroCogsFeeMicros: deps.config.zeroCogsFeeMicros,
              btcUsd: btcUsdForPricing,
              vendorRegistry
            };
            fallbackChain = runnableCandidates.map((c, idx) =>
              fallbackDescriptorFromCandidate(c, idx, planPriceOpts)
            );
            const runnablePrices = runnableCandidates
              .map((c) => computeCatalogBuyerPriceUsd(c, planPriceOpts))
              .filter((p): p is number => p !== null && Number.isFinite(p) && p > 0);
            if (runnablePrices.length > 0) {
              effectiveMinPriceUsd = Math.min(...runnablePrices);
              quote.min_price_usd = effectiveMinPriceUsd;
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
              quote = firmQuoteFromResult(qRes);
            } else {
              const effectiveQRes =
                qRes.code === 'NO_CANDIDATES' && modeADegradedSummaryDetail !== null
                  ? { code: 'CANDIDATE_DEGRADED', error: modeADegradedSummaryDetail }
                  : qRes;
              const handled = handleFailedQuote(effectiveQRes, {
                firm: false,
                min_price_usd: effectiveMinPriceUsd,
                protocols: resolvedEntry.protocols
              });
              if ('errorRes' in handled) return handled.errorRes;
              quote = handled.quote;
            }
          }
        } else if (modeAAllDegradedDetail !== null) {
          degraded = true;
          recordRequestTelemetry({
            isInvokeError: true,
            errorCode: 'CANDIDATE_DEGRADED',
            errorSummary: modeAAllDegradedDetail
          });
          quote = {
            ...quote,
            quote_error: 'CANDIDATE_DEGRADED',
            quote_error_detail: sanitizePrivacyErrorText(modeAAllDegradedDetail, secretEnv)
          };
        }

        const payload = {
          target: {
            kind: 'canonical_route',
            route: resolvedEntry.slug,
            path: resolvedEntry.path,
            name: resolvedEntry.name,
            description: resolvedEntry.description,
            capabilities: resolvedEntry.capabilities,
            supply_tier: resolvedEntry.supply_tier,
            protocols: resolvedEntry.protocols
          },
          input_schema: resolvedEntry.input_schema,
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
          if (!isWholesaleSpecConfigured(localSpec, deps.config.vendorKeys)) {
            return errResult(`SERVICE_UNAVAILABLE: service "${localSpec.slug}" is not configured`);
          }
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
          let quote: Record<string, unknown>;
          if (qRes.ok) {
            quote = firmQuoteFromResult(qRes);
          } else {
            const handled = handleFailedQuote(qRes, {
              firm: false,
              price_usd: microsToUsd(feeMicros),
              quoted_micros: feeMicros,
              protocol: 'reseller'
            });
            if ('errorRes' in handled) return handled.errorRes;
            quote = handled.quote;
          }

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
            fallback_chain: [],
            degraded
          };

          recordToolAttribution(auth, 'describe_and_quote', false, 0);
          return {
            content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
            structuredContent: payload
          };
        }

        const dqDeadlineWall = Date.now() + discoverTimeoutMs;
        const fetched = await lookupServiceWithFallbacks(serviceId, discoverTimeoutMs, auth?.privacyTier ?? null);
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

        const activeRoutes = getActiveRoutes();
        const filteredFallbacks = fetched.fallbacks.filter(
          (fb) =>
            isExactUrlFallbackForPrimary(candidate.url, fb) &&
            asNullableString(fb.id) !== candidate.id &&
            isHealthyEligibleCatalogRow(fb) &&
            isWaveASettleableCatalogRow(fb) &&
            isRowAllowedByPolicy(fb)
        );
        const btcUsdForPricing = await resolveLazyBtcUsd(
          deps.btcUsd,
          [fetched.row, ...filteredFallbacks],
          Math.max(0, dqDeadlineWall - Date.now()),
          vendorRegistry
        );
        const priceOpts: CatalogBuyerPriceOptions = {
          spreadBps: deps.config.spreadBps,
          zeroCogsFeeMicros: deps.config.zeroCogsFeeMicros,
          btcUsd: btcUsdForPricing,
          vendorRegistry
        };

        const shouldLiveQuote =
          args.params !== undefined ||
          args.input !== undefined ||
          (candidate.httpMethod || 'GET').toUpperCase() === 'GET';
        let quote: Record<string, unknown> = {
          firm: false,
          price_usd: computeCatalogBuyerPriceUsd(fetched.row, priceOpts),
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
            quote = firmQuoteFromResult(qRes);
          } else {
            const handled = handleFailedQuote(qRes, quote);
            if ('errorRes' in handled) return handled.errorRes;
            quote = handled.quote;
          }
        } else {
          const supportingRoutes = activeRoutes.filter((r) => r.supports(candidate));
          const activeSupportingRoutes = supportingRoutes.filter(
            (r) => !candidate.degradedRoutes.includes('*') && !candidate.degradedRoutes.includes(r.name)
          );
          if (supportingRoutes.length > 0 && activeSupportingRoutes.length === 0) {
            const blockedRoutes = candidate.degradedRoutes.includes('*')
              ? ['*', ...supportingRoutes.map((r) => r.name)]
              : supportingRoutes.map((r) => r.name);
            const detail = `CANDIDATE_DEGRADED: all matching routes are currently in degraded cooldown: ${candidate.id} (${blockedRoutes.join(', ')})`;
            degraded = true;
            recordRequestTelemetry({
              isInvokeError: true,
              errorCode: 'CANDIDATE_DEGRADED',
              errorSummary: detail
            });
            quote = {
              ...quote,
              quote_error: 'CANDIDATE_DEGRADED',
              quote_error_detail: sanitizePrivacyErrorText(detail, secretEnv)
            };
          } else {
            quote = {
              ...quote,
              quote_reason: 'params_required'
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
          fallback_chain: filteredFallbacks.map((fb, idx) => fallbackDescriptorFromRow(fb, idx, priceOpts)),
          degraded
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

      const activeRoutes = getActiveRoutes();
      const dqDeadlineWall = Date.now() + discoverTimeoutMs;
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
      const degradedDirectoryMatches: { serviceId: string; routes: string[] }[] = [];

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
          if (!isPrivacyTierAllowed(zeroPii, privacyTier)) return false;
          const cand = catalogRowToCandidate(r, deps.routerDb, nowMs);
          if (!cand) return false;
          const supporting = activeRoutes.filter((rt) => rt.supports(cand));
          if (supporting.length === 0) return false;
          if (isCandidateSettleableOnActiveRoutes(cand, activeRoutes)) return true;
          const blockedRoutes = cand.degradedRoutes.includes('*')
            ? ['*', ...supporting.map((rt) => rt.name)]
            : supporting.map((rt) => rt.name);
          degradedDirectoryMatches.push({ serviceId: cand.id, routes: blockedRoutes });
          return false;
        });
        if (eligibleRows.length > 0) {
          topRow = eligibleRows[0];
          inputSchema = parseBoundedInputSchema(topRow.input_schema);
          const rawFbs = Array.isArray(topRow.fallbacks)
            ? topRow.fallbacks.filter((fb): fb is Record<string, unknown> => {
                if (
                  !isPlainObject(fb) ||
                  !isHealthyEligibleCatalogRow(fb) ||
                  !isWaveASettleableCatalogRow(fb) ||
                  !isRowAllowedByPolicy(fb)
                ) {
                  return false;
                }
                const fbCand = catalogRowToCandidate(fb, deps.routerDb, nowMs);
                return fbCand !== null && isCandidateSettleableOnActiveRoutes(fbCand, activeRoutes);
              })
            : [];
          const selectedFallbackRows = rawFbs.length > 0 ? rawFbs : eligibleRows.slice(1, 6);
          const btcUsdForPricing = await resolveLazyBtcUsd(
            deps.btcUsd,
            [topRow, ...selectedFallbackRows],
            Math.max(0, dqDeadlineWall - Date.now()),
            vendorRegistry
          );
          const priceOpts: CatalogBuyerPriceOptions = {
            spreadBps: deps.config.spreadBps,
            zeroCogsFeeMicros: deps.config.zeroCogsFeeMicros,
            btcUsd: btcUsdForPricing,
            vendorRegistry
          };
          fallbackChain = selectedFallbackRows.map((fb, idx) =>
            fallbackDescriptorFromRow(fb, idx, priceOpts)
          );
          quote = {
            firm: false,
            price_usd: computeCatalogBuyerPriceUsd(topRow, priceOpts),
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
        if (degradedDirectoryMatches.length > 0) {
          const summary = degradedDirectoryMatches
            .slice(0, 5)
            .map((m) => `${m.serviceId} (${m.routes.join(', ')})`)
            .join('; ');
          const detail = `CANDIDATE_DEGRADED: all matching routes are currently in degraded cooldown: ${summary}`;
          degraded = true;
          recordRequestTelemetry({
            isInvokeError: true,
            errorCode: 'CANDIDATE_DEGRADED',
            errorSummary: detail
          });
          quote = {
            firm: false,
            quote_error: 'CANDIDATE_DEGRADED',
            quote_error_detail: sanitizePrivacyErrorText(detail, secretEnv)
          };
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
          quote = firmQuoteFromResult(qRes);
        } else {
          const handled = handleFailedQuote(qRes, quote);
          if ('errorRes' in handled) return handled.errorRes;
          quote = handled.quote;
        }
      } else if (topCandidate && !shouldLiveQuote) {
        quote = {
          ...quote,
          quote_reason: 'params_required'
        };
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
        const receiptMeta = {
          upstream: execResult.upstream,
          rail: execResult.rail,
          route: execResult.route,
          paid_sats: execResult.paidSats,
          ...(execResult.feeSats !== undefined ? { fee_sats: execResult.feeSats } : {}),
          charged_usd: execResult.chargedUsd,
          payment_intent: execResult.paymentIntent,
          latency_ms: execResult.latencyMs,
          candidates_considered: execResult.candidatesConsidered,
          mandated: false,
          stage_timings: execResult.stageTimings,
          ...(execResult.receipt ? { receipt: execResult.receipt } : {}),
          service_id: execResult.serviceId,
          canonical_route: canonicalSlug
        };
        const receipt = {
          ...receiptMeta,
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
            'io.402index/receipt': receiptMeta,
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
          const fetched = await lookupServiceWithFallbacks(serviceId, discoverTimeoutMs, authCheck.auth.privacyTier);
          if (!fetched.ok) {
            recordToolAttribution(authCheck.auth, 'invoke', false, 0);
            return errResult(`${fetched.code}: ${fetched.message}`);
          }
          const zeroPii = isZeroPiiAccount(deps.routerDb, authCheck.auth.principal);
          candidate = catalogRowToCandidate(fetched.row, deps.routerDb, nowMs);
          if (candidate && fetched.fallbacks.length > 0) {
            const fbCandidates: Candidate[] = [];
            for (const fbRow of fetched.fallbacks) {
              if (!isExactUrlFallbackForPrimary(candidate.url, fbRow)) continue;
              const fbCand = catalogRowToCandidate(fbRow, deps.routerDb, nowMs, true);
              if (
                fbCand &&
                fbCand.id !== candidate.id &&
                checkCandidateCaveats(authCheck.auth, fbCand.capabilities, fbCand.supplyTier, fbCand.privacyTier).ok &&
                isPrivacyTierAllowed(zeroPii, fbCand.privacyTier)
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

        const receiptMeta = {
          upstream: execResult.upstream,
          rail: execResult.rail,
          route: execResult.route,
          paid_sats: execResult.paidSats,
          ...(execResult.feeSats !== undefined ? { fee_sats: execResult.feeSats } : {}),
          charged_usd: execResult.chargedUsd,
          payment_intent: execResult.paymentIntent,
          latency_ms: execResult.latencyMs,
          candidates_considered: execResult.candidatesConsidered,
          mandated: false,
          stage_timings: execResult.stageTimings,
          ...(execResult.receipt ? { receipt: execResult.receipt } : {}),
          service_id: execResult.serviceId
        };
        const receipt = {
          ...receiptMeta,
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
            'io.402index/receipt': receiptMeta,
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

        const receiptMeta = {
          upstream: execResult.upstream,
          rail: execResult.rail,
          route: execResult.route,
          paid_sats: execResult.paidSats,
          ...(execResult.feeSats !== undefined ? { fee_sats: execResult.feeSats } : {}),
          charged_usd: execResult.chargedUsd,
          payment_intent: execResult.paymentIntent,
          latency_ms: execResult.latencyMs,
          candidates_considered: execResult.candidatesConsidered,
          mandated: false,
          stage_timings: execResult.stageTimings,
          ...(execResult.receipt ? { receipt: execResult.receipt } : {}),
          service_id: execResult.serviceId
        };
        const receipt = {
          ...receiptMeta,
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
            'io.402index/receipt': receiptMeta,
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
        'delivery receipts (up to 100 per page via before_seq; list rows omit per-row signature/tree_root/public_key_id), ' +
        'and full Ed25519/Merkle inclusion proofs via receipt_seq.',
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
              fee_sats: number | null;
              loss_sats: number;
              latency_ms: number | null;
              failure_reason: string | null;
              resolved_at: string | null;
              created_at: string;
              receipt_seq: number | null;
              leaf_hash: string | null;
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
        ...(row.rail === 'l402' && typeof row.fee_sats === 'number' ? { fee_sats: row.fee_sats } : {}),
        loss_sats: row.loss_sats,
        latency_ms: row.latency_ms,
        failure_reason: row.failure_reason,
        resolved_at: row.resolved_at,
        created_at: row.created_at,
        leaf_hash: row.leaf_hash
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
