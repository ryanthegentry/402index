import { z } from 'zod';
import type { Database } from 'better-sqlite3';
import {
  computeSpreadPriceMicros,
  DEFAULT_ZERO_COGS_FEE_MICROS,
  satsToMicrosCeil
} from '../billing/pricing.js';
import { loadActiveDegradedRoutes } from '../db.js';
import { isHealthyEligibleCatalogRow } from '../discover-helpers.js';
import {
  buildAnonymizedUpstreamHeaders,
  UNIFORM_ROUTER_USER_AGENT
} from '../privacy/headers.js';
import {
  fetchCandidates,
  isLocusProxyHost,
  isWaveASettleableCandidate,
  QuoteError,
  resolveApiBases,
  toCapabilitySlug,
  type Candidate
} from '../quote.js';
import { filterSettleableRouteNames } from '../settlement/index.js';
import { microsToUsd, usdToMicros } from '../spend-caps.js';
import type { AuthPrincipal } from '../auth.js';
import type { PrivacyTier } from '../macaroon.js';
import {
  isPrivacyTierAllowed,
  normalizePrivacyTier,
  type VendorRegistry,
  type VendorWrapperSpec
} from '../vendors/registry.js';
import { DEFAULT_USER_AGENT, safeFetch } from '../vendors/safe-fetch.js';
import {
  computeWholesaleBuyerPriceMicros,
  isWholesaleSpecConfigured
} from '../vendors/paid-green/index.js';
import { RequestBuildError, validateJsonSchema } from '../request-builder.js';
import type { Route, UpstreamRequest } from './index.js';
import {
  checkCandidateCaveats,
  type CandidateRequestResolver,
  type InvokeDeps
} from '../tools/invoke.js';

export const CANONICAL_ROUTE_SLUGS = [
  'web-search',
  'web-scrape',
  'company-filings',
  'compliance-check',
  'crypto-market',
  'doc-parse'
] as const;

export type CanonicalRouteSlug = (typeof CANONICAL_ROUTE_SLUGS)[number];

const CANONICAL_ROUTE_SET = new Set<string>(CANONICAL_ROUTE_SLUGS);

export function isCanonicalRouteSlug(slug: string): slug is CanonicalRouteSlug {
  return CANONICAL_ROUTE_SET.has(slug);
}

export interface CanonicalRouteCatalogEntry {
  slug: CanonicalRouteSlug;
  path: string;
  name: string;
  description: string;
  capabilities: string[];
  supply_tier: 'tier1_curated';
  privacy_tier: PrivacyTier;
  protocols: string[];
  min_price_usd: number;
  input_schema: Record<string, unknown>;
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      deepFreeze(item);
    }
  } else {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return Object.freeze(value);
}

export const ZERO_COGS_CANONICAL_FALLBACKS: Readonly<
  Partial<Record<CanonicalRouteSlug, readonly string[]>>
> = deepFreeze({
  'company-filings': [
    'sec-edgar-submissions',
    'sec-edgar-fulltext-search',
    'gleif-lei-lookup',
    'gleif-lei-search',
    'fr-annuaire-entreprises'
  ],
  'compliance-check': ['ofac-sdn-screen', 'eu-vies-vat-check', 'cisa-kev-search'],
  'crypto-market': [
    'hyperliquid-mids',
    'hyperliquid-perp-meta',
    'hyperliquid-candles',
    'mempool-fees',
    'mempool-address',
    'evm-rpc-address',
    'blockscout-address'
  ],
  'doc-parse': ['mistral-ocr', 'reducto-parse', 'mathpix-ocr', 'docling-parse']
});

export const CANONICAL_ROUTE_CATALOG: readonly CanonicalRouteCatalogEntry[] = deepFreeze([
  {
    slug: 'web-search',
    path: '/v1/route/web-search',
    name: 'Normalized Web Search',
    description: 'Normalized web search across Exa, Parallel, Brave Search, and compatible web-search fallbacks with automatic failover.',
    capabilities: ['web-search'],
    supply_tier: 'tier1_curated',
    privacy_tier: 'green',
    protocols: ['x402', 'MPP', 'L402'],
    min_price_usd: 0.005,
    input_schema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 500, description: 'Search query string' },
        num_results: { type: 'integer', minimum: 1, maximum: 20, default: 10 },
        freshness: { type: 'string', enum: ['day', 'week', 'month', 'year'] },
        max_price_usd: { type: 'number', exclusiveMinimum: 0, maximum: 1000 }
      }
    }
  },
  {
    slug: 'web-scrape',
    path: '/v1/route/web-scrape',
    name: 'Normalized Web Scrape',
    description: 'Normalized webpage scraping to markdown/text/html across Firecrawl, Apify, and compatible web-scraping fallbacks.',
    capabilities: ['web-scraping'],
    supply_tier: 'tier1_curated',
    privacy_tier: 'green',
    protocols: ['x402', 'MPP', 'L402'],
    min_price_usd: 0.01,
    input_schema: {
      type: 'object',
      additionalProperties: false,
      required: ['url'],
      properties: {
        url: { type: 'string', format: 'uri', minLength: 1, maxLength: 2048, description: 'HTTP/HTTPS URL to scrape' },
        format: { type: 'string', enum: ['markdown', 'text', 'html'], default: 'markdown' },
        max_price_usd: { type: 'number', exclusiveMinimum: 0, maximum: 1000 }
      }
    }
  },
  {
    slug: 'company-filings',
    path: '/v1/route/company-filings',
    name: 'Normalized Company Filings & Registry',
    description: 'Company filings and legal entity records across SEC EDGAR, GLEIF LEI, and France Annuaire des Entreprises.',
    capabilities: ['financial-filings', 'compliance-kyb'],
    supply_tier: 'tier1_curated',
    privacy_tier: 'green',
    protocols: ['reseller'],
    min_price_usd: 0.005,
    input_schema: {
      type: 'object',
      additionalProperties: false,
      required: ['ticker_or_lei'],
      properties: {
        ticker_or_lei: {
          type: 'string',
          minLength: 1,
          maxLength: 200,
          description: 'Ticker symbol, SEC CIK, 20-char LEI, or company name'
        },
        filing_type: { type: 'string', minLength: 1, maxLength: 20 },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 },
        max_price_usd: { type: 'number', exclusiveMinimum: 0, maximum: 1000 }
      }
    }
  },
  {
    slug: 'compliance-check',
    path: '/v1/route/compliance-check',
    name: 'Normalized Compliance Check',
    description: 'Sanctions screening, EU/XI VIES VAT validation, and CISA KEV vulnerability checks via OFAC SDN, EU VIES, and CISA KEV.',
    capabilities: ['compliance-sanctions', 'compliance-payments', 'ai-security'],
    supply_tier: 'tier1_curated',
    privacy_tier: 'green',
    protocols: ['reseller'],
    min_price_usd: 0.01,
    input_schema: {
      type: 'object',
      additionalProperties: false,
      required: ['entity_name_or_vat'],
      properties: {
        entity_name_or_vat: {
          type: 'string',
          minLength: 2,
          maxLength: 200,
          description: 'Entity name, EU/XI VAT number, or CVE identifier'
        },
        jurisdiction: { type: 'string', minLength: 2, maxLength: 16 },
        check_type: { type: 'string', enum: ['auto', 'sanctions', 'vat', 'kev'], default: 'auto' },
        max_price_usd: { type: 'number', exclusiveMinimum: 0, maximum: 1000 }
      }
    }
  },
  {
    slug: 'crypto-market',
    path: '/v1/route/crypto-market',
    name: 'Normalized Crypto Market & On-Chain Data',
    description: 'Crypto spot/perp prices, funding, candles, Bitcoin fees, and BTC/EVM address balances via Hyperliquid, Mempool.space, and Blockscout.',
    capabilities: ['finance-pricing', 'onchain-data'],
    supply_tier: 'tier1_curated',
    privacy_tier: 'green',
    protocols: ['reseller'],
    min_price_usd: 0.005,
    input_schema: {
      type: 'object',
      additionalProperties: false,
      required: ['symbol'],
      properties: {
        symbol: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: 'Market coin symbol (e.g. BTC), 0x EVM address, or Bitcoin address'
        },
        metric: { type: 'string', enum: ['price', 'perp', 'candles', 'fees', 'address'] },
        chain: { type: 'string', enum: ['ethereum', 'base', 'optimism', 'arbitrum', 'polygon'] },
        interval: { type: 'string', enum: ['1m', '5m', '15m', '1h', '4h', '1d'] },
        start_time_ms: { type: 'integer', minimum: 1 },
        end_time_ms: { type: 'integer', minimum: 1 },
        max_price_usd: { type: 'number', exclusiveMinimum: 0, maximum: 1000 }
      }
    }
  },
  {
    slug: 'doc-parse',
    path: '/v1/route/doc-parse',
    name: 'Normalized Document OCR & Parsing',
    description: 'Normalized PDF/image OCR and document parsing to markdown, pages, and tables across Mistral OCR, Reducto, Mathpix, and Docling with automatic failover.',
    capabilities: ['doc-parse'],
    supply_tier: 'tier1_curated',
    privacy_tier: 'green',
    protocols: ['reseller'],
    min_price_usd: 0.005,
    input_schema: {
      type: 'object',
      additionalProperties: false,
      required: ['document_url'],
      properties: {
        document_url: {
          type: 'string',
          format: 'uri',
          minLength: 1,
          maxLength: 2048,
          description: 'Public HTTPS URL of PDF or image document to parse'
        },
        page_range: {
          type: 'object',
          additionalProperties: false,
          required: ['start', 'end'],
          properties: {
            start: { type: 'integer', minimum: 1 },
            end: { type: 'integer', minimum: 1 }
          },
          description:
            'Optional 1-indexed page range (max 10 pages across commercial OCR providers; defaults to pages 1-10 when omitted)'
        },
        include_page_markdown: {
          type: 'boolean',
          default: false,
          description:
            'Optional: include resolved per-page markdown inside pages[] when using Mistral OCR (omitted by default)'
        },
        max_price_usd: { type: 'number', exclusiveMinimum: 0, maximum: 1000 }
      }
    }
  }
]);

const DEFAULT_CANONICAL_MAX_PRICE_USD = 1.0;

const EU_VIES_COUNTRIES = new Set([
  'AT', 'BE', 'BG', 'CY', 'CZ', 'DE', 'DK', 'EE', 'EL', 'ES', 'FI', 'FR',
  'HR', 'HU', 'IE', 'IT', 'LT', 'LU', 'LV', 'MT', 'NL', 'PL', 'PT', 'RO',
  'SE', 'SI', 'SK', 'XI'
]);

const LEI_RE = /^[0-9A-Z]{18}\d{2}$/;
const CIK_RE = /^\d{1,10}$/;
const ALL_ZEROS_RE = /^0+$/;
const TICKER_RE = /^[A-Za-z]{1,5}(?:[.-][A-Za-z]{1,2})?$/;

const SEC_TICKERS_URL = 'https://www.sec.gov/files/company_tickers.json';
const SEC_TICKERS_BASE_URL = 'https://www.sec.gov';
const SEC_TICKERS_TTL_MS = 24 * 60 * 60 * 1000;
const SEC_TICKERS_RETRY_BACKOFF_MS = 60_000;
const SEC_TICKERS_TIMEOUT_MS = 5_000;
const SEC_TICKERS_MAX_BYTES = 4 * 1024 * 1024;

const WEB_SEARCH_FRESHNESS_DELTA_MS: Readonly<Record<'day' | 'week' | 'month' | 'year', number>> = Object.freeze({
  day: 86_400_000,
  week: 7 * 86_400_000,
  month: 30 * 86_400_000,
  year: 365 * 86_400_000
});

const PROVIDER_HOST_ALIASES = new Map<string, readonly string[]>([
  ['parallel', ['parallelmpp.dev']]
]);

interface SecTickerCacheState {
  map: Map<string, string> | null;
  fetchedAtMs: number;
  retryAfterMs: number | null;
  inFlight: Promise<Map<string, string> | null> | null;
}

const secTickerCacheByDb = new WeakMap<Database, SecTickerCacheState>();

function normalizeTickerSymbol(raw: string): string {
  return raw.trim().toUpperCase().replace(/\./g, '-');
}

function parseSecTickerMap(rawText: string): Map<string, string> | null {
  const parsed = parseJsonSafe(rawText);
  const entries = Array.isArray(parsed)
    ? parsed
    : isPlainObject(parsed)
      ? Object.values(parsed)
      : null;
  if (!entries) return null;

  const map = new Map<string, string>();
  for (const item of entries) {
    if (!isPlainObject(item)) continue;
    if (typeof item.ticker !== 'string') continue;
    const normTicker = normalizeTickerSymbol(item.ticker);
    if (!normTicker || map.has(normTicker)) continue;

    let rawCik: string | null = null;
    if (typeof item.cik_str === 'number') {
      if (Number.isSafeInteger(item.cik_str) && item.cik_str > 0) {
        rawCik = String(item.cik_str);
      }
    } else if (typeof item.cik_str === 'string') {
      const trimmed = item.cik_str.trim();
      if (trimmed.length > 0) {
        rawCik = trimmed;
      }
    }
    if (!rawCik || !CIK_RE.test(rawCik) || ALL_ZEROS_RE.test(rawCik)) continue;
    map.set(normTicker, rawCik.padStart(10, '0'));
  }

  return map.size > 0 ? map : null;
}

async function resolveSecTickerToCik(
  rawTicker: string,
  ctx: {
    deps: InvokeDeps;
    nowMs: number;
  }
): Promise<string | null> {
  const normTicker = normalizeTickerSymbol(rawTicker);
  if (!normTicker) return null;

  let state = secTickerCacheByDb.get(ctx.deps.routerDb);
  if (!state) {
    state = {
      map: null,
      fetchedAtMs: 0,
      retryAfterMs: null,
      inFlight: null
    };
    secTickerCacheByDb.set(ctx.deps.routerDb, state);
  }

  if (state.map !== null && ctx.nowMs - state.fetchedAtMs < SEC_TICKERS_TTL_MS) {
    return state.map.get(normTicker) ?? null;
  }

  if (state.retryAfterMs !== null && ctx.nowMs < state.retryAfterMs) {
    return state.map?.get(normTicker) ?? null;
  }

  if (!state.inFlight) {
    const cacheState = state;
    const refreshNowMs = ctx.nowMs;
    cacheState.inFlight = (async (): Promise<Map<string, string> | null> => {
      try {
        const res = await safeFetch(SEC_TICKERS_URL, {
          baseUrl: SEC_TICKERS_BASE_URL,
          method: 'GET',
          headers: { Accept: 'application/json' },
          userAgent: DEFAULT_USER_AGENT,
          fetchImpl: ctx.deps.fetchImpl,
          resolveDns: ctx.deps.resolveDns,
          maxRedirects: 0,
          allowCrossOriginRedirects: false,
          timeoutMs: SEC_TICKERS_TIMEOUT_MS,
          maxBytes: SEC_TICKERS_MAX_BYTES
        });
        if (!res.ok) {
          cacheState.retryAfterMs = refreshNowMs + SEC_TICKERS_RETRY_BACKOFF_MS;
          return cacheState.map;
        }
        const parsedMap = parseSecTickerMap(res.bodyText);
        if (!parsedMap) {
          cacheState.retryAfterMs = refreshNowMs + SEC_TICKERS_RETRY_BACKOFF_MS;
          return cacheState.map;
        }
        cacheState.map = parsedMap;
        cacheState.fetchedAtMs = refreshNowMs;
        cacheState.retryAfterMs = null;
        return cacheState.map;
      } catch {
        cacheState.retryAfterMs = refreshNowMs + SEC_TICKERS_RETRY_BACKOFF_MS;
        return cacheState.map;
      } finally {
        cacheState.inFlight = null;
      }
    })();
  }

  const resolvedMap = await state.inFlight;
  return resolvedMap?.get(normTicker) ?? null;
}
const CVE_RE = /^CVE-\d{4}-\d{4,}$/i;
const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const BTC_BASE58_RE = /^[13][a-km-zA-HJ-NP-Z1-9]{25,34}$/;
const BTC_BECH32_RE =
  /^(?:bc1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{25,87}|BC1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{25,87})$/;
const HYPERLIQUID_COIN_RE = /^@?[A-Za-z0-9_-]{1,31}$/;
const VAT_BODY_RE = /^[0-9A-Z]{2,15}$/;
const CONTROL_CHAR_RE = /[\r\n\u0000-\u001F\u007F]/;

const HYPERLIQUID_INTERVAL_MS: Record<'1m' | '5m' | '15m' | '1h' | '4h' | '1d', number> = {
  '1m': 60_000,
  '5m': 300_000,
  '15m': 900_000,
  '1h': 3_600_000,
  '4h': 14_400_000,
  '1d': 86_400_000
};

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function asNullableString(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asNullableNumber(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim().length > 0) {
    const n = Number(val.trim());
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function parseJsonSafe(rawText: string): unknown {
  try {
    return JSON.parse(rawText);
  } catch {
    return null;
  }
}

export function buildZeroCogsCandidate(
  spec: VendorWrapperSpec,
  degradedRoutes: string[] = []
): Candidate {
  return {
    id: spec.slug,
    name: spec.name,
    url: spec.upstreamBaseUrl,
    priceSats: 0,
    latencyMs: null,
    httpMethod: spec.httpMethod,
    score: 1,
    fallback: false,
    degradedRoutes,
    belowCatalogFloor: false,
    protocol: 'reseller',
    rails: ['reseller'],
    capabilities: [spec.capability],
    supplyTier: 'tier1_curated',
    resaleTier: spec.resaleTier,
    privacyTier: spec.privacyTier ?? null,
    wrapperSlug: spec.slug,
    inputSchema: spec.inputSchema
  };
}

function attachFallbackChain(candidates: Candidate[]): Candidate[] {
  if (candidates.length <= 1) return candidates;
  const snapshots = candidates.map((c) => ({ ...c, fallbacks: undefined }));
  return candidates.map((c, idx) => {
    const seen = new Set<string>([c.id]);
    const merged: Candidate[] = [];
    for (const existing of c.fallbacks ?? []) {
      if (!seen.has(existing.id)) {
        seen.add(existing.id);
        merged.push(existing);
      }
    }
    for (let j = idx + 1; j < snapshots.length; j++) {
      if (!seen.has(snapshots[j].id)) {
        seen.add(snapshots[j].id);
        merged.push(snapshots[j]);
      }
    }
    return merged.length > 0 ? { ...c, fallbacks: merged } : c;
  });
}

export function rankNonLocusFirst(candidates: Candidate[]): Candidate[] {
  return [...candidates].sort((a, b) => Number(isLocusProxyHost(a.url)) - Number(isLocusProxyHost(b.url)));
}

export function normalizeEndpointUrlForExactMatch(rawUrl: string): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  parsed.protocol = 'https:';
  if (parsed.port === '443') parsed.port = '';
  parsed.hostname = parsed.hostname.toLowerCase();
  const strippedPath = parsed.pathname.replace(/\/+$/, '');
  parsed.pathname = strippedPath.length > 0 ? strippedPath : '/';
  parsed.hash = '';
  return parsed.toString();
}

export function isExactUrlFallbackForPrimary(
  primaryUrl: string,
  fbRow: Record<string, unknown>
): boolean {
  if (!isPlainObject(fbRow)) return false;
  if (
    typeof fbRow.fallback_source !== 'string' ||
    fbRow.fallback_source.trim().toLowerCase() !== 'exact_url'
  ) {
    return false;
  }
  if (fbRow.hops !== undefined && fbRow.hops !== null && fbRow.hops !== 1) {
    return false;
  }
  if (typeof fbRow.url !== 'string') return false;
  const normPrimary = normalizeEndpointUrlForExactMatch(primaryUrl);
  const normFb = normalizeEndpointUrlForExactMatch(fbRow.url);
  return normPrimary !== null && normFb !== null && normPrimary === normFb;
}

// =========================================================================
// Shared Dynamic Canonical Catalog, Enrichment Cache & Buyer Spread Pricing
// =========================================================================

const CAPABILITY_ROUTES_CACHE_TTL_MS = 30_000;
const CAPABILITY_ROUTES_CACHE_MAX_ENTRIES = 64;
const CAPABILITY_ROUTES_MAX_BYTES = 512 * 1024;
const MAX_CATALOG_INPUT_SCHEMA_BYTES = 32 * 1024;

interface CapabilityRoutesCacheEntry {
  rows: Record<string, unknown>[];
  expiresAt: number;
}

const capabilityRoutesCachesByDb = new WeakMap<Database, Map<string, CapabilityRoutesCacheEntry>>();

function getCapabilityRoutesCache(db: Database): Map<string, CapabilityRoutesCacheEntry> {
  let cache = capabilityRoutesCachesByDb.get(db);
  if (!cache) {
    cache = new Map();
    capabilityRoutesCachesByDb.set(db, cache);
  }
  return cache;
}

function isTruthyCatalogFlag(val: unknown): boolean {
  return val === true || val === 1;
}

function normalizeCatalogCapabilities(raw: unknown): string[] {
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

function normalizeCatalogRails(row: Record<string, unknown>): string[] {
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

function normalizeCatalogTier(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function parseCatalogBoundedInputSchema(raw: unknown): Record<string, unknown> | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || Buffer.byteLength(trimmed, 'utf8') > MAX_CATALOG_INPUT_SCHEMA_BYTES) return null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return isPlainObject(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  if (isPlainObject(raw)) {
    try {
      return Buffer.byteLength(JSON.stringify(raw), 'utf8') <= MAX_CATALOG_INPUT_SCHEMA_BYTES ? raw : null;
    } catch {
      return null;
    }
  }
  return null;
}

export function catalogRowToCandidate(
  row: Record<string, unknown>,
  db: Database,
  nowMs: number,
  fallback = false
): Candidate | null {
  const id = asNullableString(row.id);
  const url = asNullableString(row.url);
  if (!id || !url) return null;
  if (!isHealthyEligibleCatalogRow(row)) return null;

  const rails = normalizeCatalogRails(row);
  const priceSats = Math.max(0, Math.trunc(asNullableNumber(row.price_sats) ?? 0));
  const priceUsd = asNullableNumber(row.price_usd);
  const degradedRoutes = loadActiveDegradedRoutes(db, id, nowMs);
  const resaleTier = normalizeCatalogTier(row.resale_tier);
  const wrapperSlug = asNullableString(row.wrapper_slug);
  const paymentNetwork = asNullableString(row.payment_network);
  const paymentAsset = asNullableString(row.payment_asset);
  const mppIntent = asNullableString(row.mpp_intent);

  const candidate: Candidate = {
    id,
    name: asNullableString(row.name) ?? url,
    url,
    priceSats,
    priceUsd,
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
    deliveryVerified: isTruthyCatalogFlag(row.delivery_verified),
    capabilities: normalizeCatalogCapabilities(row.capabilities),
    supplyTier: normalizeCatalogTier(row.supply_tier),
    privacyTier: normalizePrivacyTier(row.privacy_tier),
    inputSchema: parseCatalogBoundedInputSchema(row.input_schema),
    ...(resaleTier ? { resaleTier } : {}),
    ...(wrapperSlug ? { wrapperSlug } : {})
  };
  if (!isWaveASettleableCandidate(candidate)) return null;
  return candidate;
}

export function computeWrapperBuyerPriceUsd(
  spec: VendorWrapperSpec,
  spreadBps?: number,
  zeroCogsFeeMicros: number = DEFAULT_ZERO_COGS_FEE_MICROS
): number {
  if (spec.resaleTier === 'commercial_wholesale') {
    return microsToUsd(computeWholesaleBuyerPriceMicros(spec, spreadBps));
  }
  return microsToUsd(usdToMicros(spec.priceUsd, { allowZero: true }) || zeroCogsFeeMicros);
}

export interface CatalogBuyerPriceOptions {
  spreadBps?: number;
  zeroCogsFeeMicros?: number;
  btcUsd?: number;
  vendorRegistry?: VendorRegistry;
}

export function computeCatalogBuyerPriceUsd(
  item: Record<string, unknown> | Candidate,
  opts: CatalogBuyerPriceOptions = {}
): number | null {
  const rec = item as Record<string, unknown>;
  const wrapperSlug = asNullableString(rec.wrapperSlug) ?? asNullableString(rec.wrapper_slug);
  const protocol = asNullableString(rec.protocol)?.toLowerCase() ?? '';
  const id = asNullableString(rec.id);

  if (opts.vendorRegistry) {
    const spec =
      (wrapperSlug ? opts.vendorRegistry.get(wrapperSlug) : undefined) ??
      (protocol === 'reseller' && id ? opts.vendorRegistry.get(id) : undefined);
    if (spec) {
      return computeWrapperBuyerPriceUsd(spec, opts.spreadBps, opts.zeroCogsFeeMicros);
    }
  }

  const rawUsd = rec.price_usd !== undefined ? rec.price_usd : rec.priceUsd;
  const rawSats = rec.price_sats !== undefined ? rec.price_sats : rec.priceSats;
  const hasPositiveUsd = typeof rawUsd === 'number' && Number.isFinite(rawUsd) && rawUsd > 0;
  const hasPositiveSats = typeof rawSats === 'number' && Number.isSafeInteger(rawSats) && rawSats > 0;
  const hasLiveBtcUsd = typeof opts.btcUsd === 'number' && Number.isFinite(opts.btcUsd) && opts.btcUsd > 0;

  try {
    let baseMicros = 0;
    if (protocol === 'l402') {
      if (hasPositiveSats && hasLiveBtcUsd) {
        baseMicros = satsToMicrosCeil(rawSats, opts.btcUsd!);
      } else if (hasPositiveUsd) {
        baseMicros = usdToMicros(rawUsd, { allowZero: true });
      }
    } else if (hasPositiveUsd) {
      baseMicros = usdToMicros(rawUsd, { allowZero: true });
    } else if (hasPositiveSats && hasLiveBtcUsd) {
      baseMicros = satsToMicrosCeil(rawSats, opts.btcUsd!);
    }
    if (baseMicros <= 0) return null;
    return microsToUsd(computeSpreadPriceMicros(baseMicros, opts.spreadBps));
  } catch {
    return null;
  }
}

export function isCandidateSettleableOnActiveRoutes(
  candidate: Candidate,
  activeRoutes: readonly Route[]
): boolean {
  if (candidate.degradedRoutes.includes('*')) return false;
  return activeRoutes.some(
    (r) => !candidate.degradedRoutes.includes(r.name) && r.supports(candidate)
  );
}

export function itemNeedsBtcUsd(
  item: Record<string, unknown> | Candidate,
  vendorRegistry?: VendorRegistry
): boolean {
  const rec = item as Record<string, unknown>;
  const protocol = asNullableString(rec.protocol)?.toLowerCase() ?? '';
  if (vendorRegistry) {
    const wrapperSlug = asNullableString(rec.wrapperSlug) ?? asNullableString(rec.wrapper_slug);
    const id = asNullableString(rec.id);
    if (
      (wrapperSlug && vendorRegistry.get(wrapperSlug)) ||
      (protocol === 'reseller' && id && vendorRegistry.get(id))
    ) {
      return false;
    }
  }
  const rawSats = rec.price_sats !== undefined ? rec.price_sats : rec.priceSats;
  const hasPositiveSats = typeof rawSats === 'number' && Number.isSafeInteger(rawSats) && rawSats > 0;
  if (protocol === 'l402') {
    return hasPositiveSats;
  }
  const rawUsd = rec.price_usd !== undefined ? rec.price_usd : rec.priceUsd;
  if (typeof rawUsd === 'number' && Number.isFinite(rawUsd) && rawUsd > 0) {
    return false;
  }
  return hasPositiveSats;
}

export async function resolveLazyBtcUsd(
  btcUsdFn: () => Promise<number>,
  items: readonly (Record<string, unknown> | Candidate)[],
  timeoutMs: number,
  vendorRegistry?: VendorRegistry
): Promise<number> {
  if (timeoutMs <= 0) return 0;
  let needed = false;
  for (const item of items) {
    if (itemNeedsBtcUsd(item, vendorRegistry)) {
      needed = true;
      break;
    }
    const fbs = (item as Record<string, unknown>).fallbacks;
    if (Array.isArray(fbs)) {
      for (const fb of fbs) {
        if (isPlainObject(fb) && itemNeedsBtcUsd(fb, vendorRegistry)) {
          needed = true;
          break;
        }
      }
      if (needed) break;
    }
  }
  if (!needed) return 0;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const btcPromise = Promise.resolve()
      .then(() => btcUsdFn())
      .catch(() => 0);
    const timeoutPromise = new Promise<number>((resolve) => {
      timer = setTimeout(() => resolve(0), timeoutMs);
      timer.unref?.();
    });
    const val = await Promise.race([btcPromise, timeoutPromise]);
    return typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : 0;
  } catch {
    return 0;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function fetchCachedCapabilityRoutes(
  db: Database,
  opts: {
    fetchImpl: typeof fetch;
    indexApiBase: string;
    capability: string;
    privacyTier?: PrivacyTier | null;
    timeoutMs: number;
    nowMs?: number;
  }
): Promise<Record<string, unknown>[] | null> {
  try {
    const nowMs = opts.nowMs ?? Date.now();
    const { v1Base } = resolveApiBases(opts.indexApiBase);
    const urlObj = new URL(`${v1Base}/capabilities/${encodeURIComponent(opts.capability)}/routes`);
    urlObj.searchParams.set('limit', '100');
    if (opts.privacyTier) urlObj.searchParams.set('privacy_tier', opts.privacyTier);
    const urlKey = urlObj.toString();

    const cache = getCapabilityRoutesCache(db);
    const cached = cache.get(urlKey);
    if (cached) {
      if (nowMs < cached.expiresAt) return cached.rows;
      cache.delete(urlKey);
    }

    if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0) return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
    timer.unref?.();
    try {
      const res = await opts.fetchImpl(urlKey, {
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
        return null;
      }
      const cl = res.headers.get('content-length');
      if (cl && Number.isFinite(Number(cl)) && Number(cl) > CAPABILITY_ROUTES_MAX_BYTES) {
        await res.body?.cancel().catch(() => {});
        return null;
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
            if (total > CAPABILITY_ROUTES_MAX_BYTES) {
              await reader.cancel().catch(() => {});
              return null;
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
        if (Buffer.byteLength(text, 'utf8') > CAPABILITY_ROUTES_MAX_BYTES) {
          return null;
        }
      }

      const parsed: unknown = JSON.parse(text);
      if (!isPlainObject(parsed) || !Array.isArray(parsed.routes)) return null;
      const rows = parsed.routes.filter(isPlainObject);

      if (!cache.has(urlKey) && cache.size >= CAPABILITY_ROUTES_CACHE_MAX_ENTRIES) {
        for (const [k, v] of cache) {
          if (nowMs >= v.expiresAt) cache.delete(k);
        }
        if (cache.size >= CAPABILITY_ROUTES_CACHE_MAX_ENTRIES) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
      }
      cache.set(urlKey, { rows, expiresAt: nowMs + CAPABILITY_ROUTES_CACHE_TTL_MS });
      return rows;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

const RESELLER_PROVIDER_LABELS: Readonly<Record<string, string>> = Object.freeze({
  'sec-edgar-submissions': 'SEC EDGAR',
  'sec-edgar-fulltext-search': 'SEC EDGAR',
  'gleif-lei-lookup': 'GLEIF LEI',
  'gleif-lei-search': 'GLEIF LEI',
  'fr-annuaire-entreprises': 'France Annuaire des Entreprises',
  'ofac-sdn-screen': 'OFAC SDN',
  'eu-vies-vat-check': 'EU VIES',
  'cisa-kev-search': 'CISA KEV',
  'hyperliquid-mids': 'Hyperliquid',
  'hyperliquid-perp-meta': 'Hyperliquid',
  'hyperliquid-candles': 'Hyperliquid',
  'mempool-fees': 'Mempool.space',
  'mempool-address': 'Mempool.space',
  'evm-rpc-address': 'Public EVM RPC (evm-rpc-address)',
  'blockscout-address': 'Blockscout',
  'mistral-ocr': 'Mistral OCR',
  'reducto-parse': 'Reducto',
  'mathpix-ocr': 'Mathpix',
  'docling-parse': 'Docling'
});

const DIRECTORY_PROVIDER_ALLOWLIST: Readonly<
  Partial<Record<CanonicalRouteSlug, readonly (readonly [string, string])[]>>
> = Object.freeze({
  'web-search': [
    ['exa', 'Exa'],
    ['parallel', 'Parallel'],
    ['brave', 'Brave Search']
  ],
  'web-scrape': [
    ['firecrawl', 'Firecrawl'],
    ['apify', 'Apify'],
    ['exa', 'Exa'],
    ['parallel', 'Parallel'],
    ['tako', 'Tako']
  ]
});

function formatProviderDisplayList(labels: readonly string[]): string {
  if (labels.length === 0) return '';
  if (labels.length === 1) return labels[0];
  if (labels.length === 2) return `${labels[0]} and ${labels[1]}`;
  return `${labels.slice(0, -1).join(', ')}, and ${labels[labels.length - 1]}`;
}

function renderResellerRouteDescription(slug: CanonicalRouteSlug, labels: readonly string[]): string {
  const formatted = formatProviderDisplayList(labels);
  if (slug === 'company-filings') {
    return formatted
      ? `Company filings and legal entity records across ${formatted}.`
      : 'Company filings and legal entity records with automatic provider failover.';
  }
  if (slug === 'compliance-check') {
    return formatted
      ? `Sanctions screening, VAT validation, and vulnerability checks via ${formatted}.`
      : 'Sanctions screening, VAT validation, and vulnerability checks.';
  }
  if (slug === 'crypto-market') {
    return formatted
      ? `Crypto spot/perp prices, funding, candles, Bitcoin fees, and BTC/EVM address balances via ${formatted}.`
      : 'Crypto spot/perp prices, funding, candles, Bitcoin fees, and BTC/EVM address balances.';
  }
  if (slug === 'doc-parse') {
    if (labels.length === 0) {
      return 'Normalized PDF/image OCR and document parsing to markdown, pages, and tables.';
    }
    if (labels.length === 1) {
      return `Normalized PDF/image OCR and document parsing to markdown, pages, and tables via ${formatted}.`;
    }
    return `Normalized PDF/image OCR and document parsing to markdown, pages, and tables across ${formatted} with automatic failover.`;
  }
  return '';
}

function renderDirectoryRouteDescription(slug: CanonicalRouteSlug, labels: readonly string[]): string {
  const formatted = formatProviderDisplayList(labels);
  if (slug === 'web-search') {
    return formatted
      ? `Normalized web search across ${formatted} and compatible web-search fallbacks with automatic failover.`
      : 'Normalized web search across active web-search providers with automatic failover.';
  }
  if (slug === 'web-scrape') {
    return formatted
      ? `Normalized webpage scraping to markdown/text/html across ${formatted} and compatible web-scraping fallbacks.`
      : 'Normalized webpage scraping to markdown/text/html across active web-scraping providers with automatic failover.';
  }
  return '';
}

export interface ResolveCanonicalCatalogOptions {
  routerDb: Database;
  vendorRegistry: VendorRegistry;
  vendorKeys?: Record<string, string>;
  spreadBps?: number;
  zeroCogsFeeMicros?: number;
  btcUsd?: number;
  auth?: AuthPrincipal;
  zeroPii?: boolean;
  activeRoutes: readonly Route[];
  nowMs: number;
  directoryRowsByCapability?:
    | ReadonlyMap<string, readonly Record<string, unknown>[]>
    | Readonly<Record<string, readonly Record<string, unknown>[]>>;
  slugs?: readonly CanonicalRouteSlug[];
}

export function resolveCanonicalRouteCatalogEntries(
  opts: ResolveCanonicalCatalogOptions
): CanonicalRouteCatalogEntry[] {
  const slugFilter = opts.slugs ? new Set<CanonicalRouteSlug>(opts.slugs) : null;
  const zeroPii = opts.zeroPii === true;
  const priceOpts: CatalogBuyerPriceOptions = {
    spreadBps: opts.spreadBps,
    zeroCogsFeeMicros: opts.zeroCogsFeeMicros,
    btcUsd: opts.btcUsd ?? 0,
    vendorRegistry: opts.vendorRegistry
  };

  const getDirRows = (cap: string): readonly Record<string, unknown>[] => {
    if (!opts.directoryRowsByCapability) return [];
    if (opts.directoryRowsByCapability instanceof Map) {
      return opts.directoryRowsByCapability.get(cap) ?? [];
    }
    const rec = opts.directoryRowsByCapability as Record<string, readonly Record<string, unknown>[]>;
    return Object.prototype.hasOwnProperty.call(rec, cap) ? (rec[cap] ?? []) : [];
  };

  const out: CanonicalRouteCatalogEntry[] = [];
  for (const entry of CANONICAL_ROUTE_CATALOG) {
    if (slugFilter && !slugFilter.has(entry.slug)) continue;

    let minPriceUsd = entry.min_price_usd;
    let description = entry.description;
    const resellerSlugs = ZERO_COGS_CANONICAL_FALLBACKS[entry.slug];

    if (resellerSlugs) {
      const prices: number[] = [];
      const labels: string[] = [];
      const seenLabels = new Set<string>();

      for (const wSlug of resellerSlugs) {
        const spec = opts.vendorRegistry.get(wSlug);
        if (!spec) continue;
        if (!isWholesaleSpecConfigured(spec, opts.vendorKeys)) continue;
        if (!checkCandidateCaveats(opts.auth, [spec.capability], 'tier1_curated', spec.privacyTier).ok) {
          continue;
        }
        if (!isPrivacyTierAllowed(zeroPii, spec.privacyTier)) continue;
        const degraded = loadActiveDegradedRoutes(opts.routerDb, spec.slug, opts.nowMs);
        if (degraded.includes('*') || degraded.includes('saas-reseller')) continue;

        const price = computeWrapperBuyerPriceUsd(spec, opts.spreadBps, opts.zeroCogsFeeMicros);
        if (Number.isFinite(price) && price > 0) {
          prices.push(price);
        }
        const label = RESELLER_PROVIDER_LABELS[spec.slug];
        if (label && !seenLabels.has(label)) {
          seenLabels.add(label);
          labels.push(label);
        }
      }

      if (prices.length > 0) {
        minPriceUsd = Math.min(...prices);
      }
      description = renderResellerRouteDescription(entry.slug, labels);
    } else {
      const primaryCap = entry.capabilities[0];
      const rawRows = getDirRows(primaryCap);
      const flatRows: Record<string, unknown>[] = [];
      const seenIds = new Set<string>();

      const pushRow = (r: Record<string, unknown>) => {
        const id = asNullableString(r.id);
        if (!id || seenIds.has(id)) return;
        seenIds.add(id);
        flatRows.push(r);
      };
      for (const r of rawRows) {
        pushRow(r);
        if (Array.isArray(r.fallbacks)) {
          for (const fb of r.fallbacks) {
            if (isPlainObject(fb)) pushRow(fb);
          }
        }
      }

      const settleableCandidates: Candidate[] = [];
      const prices: number[] = [];

      for (const r of flatRows) {
        if (!isHealthyEligibleCatalogRow(r)) continue;
        const cand = catalogRowToCandidate(r, opts.routerDb, opts.nowMs);
        if (!cand) continue;
        if (
          Array.isArray(cand.capabilities) &&
          cand.capabilities.length > 0 &&
          !cand.capabilities.includes(primaryCap)
        ) {
          continue;
        }
        if (!checkCandidateCaveats(opts.auth, cand.capabilities, cand.supplyTier, cand.privacyTier).ok) {
          continue;
        }
        if (!isPrivacyTierAllowed(zeroPii, cand.privacyTier)) continue;
        if (!isCandidateSettleableOnActiveRoutes(cand, opts.activeRoutes)) continue;

        settleableCandidates.push(cand);
        const buyerPrice = computeCatalogBuyerPriceUsd(r, priceOpts);
        if (buyerPrice !== null && Number.isFinite(buyerPrice) && buyerPrice > 0) {
          prices.push(buyerPrice);
        }
      }

      if (prices.length > 0) {
        minPriceUsd = Math.min(...prices);
      }

      const allowlist = DIRECTORY_PROVIDER_ALLOWLIST[entry.slug] ?? [];
      const labels: string[] = [];
      for (const [keyword, label] of allowlist) {
        if (settleableCandidates.some((c) => matchesProvider(c, keyword))) {
          labels.push(label);
        }
      }
      description = renderDirectoryRouteDescription(entry.slug, labels);
    }

    out.push({
      ...entry,
      capabilities: [...entry.capabilities],
      protocols: [...entry.protocols],
      input_schema: structuredClone(entry.input_schema),
      min_price_usd: minPriceUsd,
      description
    });
  }

  return out;
}

function parseEuVat(
  rawInput: string,
  jurisdiction?: string,
  requireDigit = true
): { countryCode: string; vatNumber: string } | null {
  const compact = rawInput.trim().replace(/[\s.-]+/g, '').toUpperCase();
  if (compact.length >= 4) {
    const prefix = compact.slice(0, 2);
    const body = compact.slice(2);
    if (
      EU_VIES_COUNTRIES.has(prefix) &&
      VAT_BODY_RE.test(body) &&
      (!requireDigit || /\d/.test(body))
    ) {
      return { countryCode: prefix, vatNumber: body };
    }
  }
  if (jurisdiction) {
    const cc = jurisdiction.trim().toUpperCase();
    if (EU_VIES_COUNTRIES.has(cc) && VAT_BODY_RE.test(compact) && (!requireDigit || /\d/.test(compact))) {
      return { countryCode: cc, vatNumber: compact };
    }
  }
  return null;
}

// =========================================================================
// Request Validation Schemas for the 5 Canonical Routes
// =========================================================================

const maxPriceOptional = z.number().finite().positive().max(1000).optional();

const webSearchBodySchema = z
  .object({
    query: z
      .string()
      .transform((s) => s.trim())
      .refine((s) => s.length >= 1 && s.length <= 500, 'query must be 1-500 characters'),
    num_results: z.number().int().min(1).max(20).optional().default(10),
    freshness: z.enum(['day', 'week', 'month', 'year']).optional(),
    max_price_usd: maxPriceOptional
  })
  .strict();

const webScrapeBodySchema = z
  .object({
    url: z
      .string()
      .transform((s) => s.trim())
      .refine((s) => s.length >= 1 && s.length <= 2048 && !CONTROL_CHAR_RE.test(s), 'url must be valid http/https URL')
      .refine((s) => {
        try {
          const parsed = new URL(s);
          return parsed.protocol === 'http:' || parsed.protocol === 'https:';
        } catch {
          return false;
        }
      }, 'url must use http: or https: scheme'),
    format: z.enum(['markdown', 'text', 'html']).optional().default('markdown'),
    max_price_usd: maxPriceOptional
  })
  .strict();

const companyFilingsBodySchema = z
  .object({
    ticker_or_lei: z
      .string()
      .transform((s) => s.trim())
      .refine((s) => s.length >= 1 && s.length <= 200, 'ticker_or_lei must be 1-200 characters'),
    filing_type: z
      .string()
      .transform((s) => s.trim())
      .refine((s) => s.length >= 1 && s.length <= 20, 'filing_type must be 1-20 characters')
      .optional(),
    limit: z.number().int().min(1).max(50).optional().default(10),
    max_price_usd: maxPriceOptional
  })
  .strict();

const complianceCheckBodySchema = z
  .object({
    entity_name_or_vat: z
      .string()
      .transform((s) => s.trim())
      .refine((s) => s.length >= 2 && s.length <= 200, 'entity_name_or_vat must be 2-200 characters'),
    jurisdiction: z
      .string()
      .transform((s) => s.trim())
      .refine((s) => s.length >= 2 && s.length <= 16, 'jurisdiction must be 2-16 characters')
      .optional(),
    check_type: z.enum(['auto', 'sanctions', 'vat', 'kev']).optional().default('auto'),
    max_price_usd: maxPriceOptional
  })
  .strict();

const cryptoMarketBodySchema = z
  .object({
    symbol: z
      .string()
      .transform((s) => s.trim())
      .refine((s) => s.length >= 1 && s.length <= 128, 'symbol must be 1-128 characters'),
    metric: z.enum(['price', 'perp', 'candles', 'fees', 'address']).optional(),
    chain: z.enum(['ethereum', 'base', 'optimism', 'arbitrum', 'polygon']).optional(),
    interval: z.enum(['1m', '5m', '15m', '1h', '4h', '1d']).optional(),
    start_time_ms: z.number().int().positive().optional(),
    end_time_ms: z.number().int().positive().optional(),
    max_price_usd: maxPriceOptional
  })
  .strict();

const docParseBodySchema = z
  .object({
    document_url: z
      .string()
      .transform((s) => s.trim())
      .refine(
        (s) => s.length >= 1 && s.length <= 2048 && !CONTROL_CHAR_RE.test(s),
        'document_url must be a valid https: URL'
      )
      .refine((s) => {
        try {
          const parsed = new URL(s);
          return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
        } catch {
          return false;
        }
      }, 'document_url must use https: scheme without userinfo'),
    page_range: z
      .object({
        start: z.number().int().min(1).max(10_000),
        end: z.number().int().min(1).max(10_000)
      })
      .strict()
      .refine((r) => r.end >= r.start, 'page_range.end must be >= page_range.start')
      .refine((r) => r.end - r.start + 1 <= 10, 'page_range span must be <= 10 pages')
      .optional(),
    include_page_markdown: z.boolean().optional(),
    max_price_usd: maxPriceOptional
  })
  .strict();

// =========================================================================
// Provider Request Translators & Response Normalizers
// =========================================================================

export function matchesProvider(candidate: Candidate, keyword: string): boolean {
  const target = keyword.trim().toLowerCase();
  if (!target) return false;
  try {
    const hostname = new URL(candidate.url).hostname.toLowerCase().replace(/\.+$/, '');
    const hostLabels = hostname.split('.');
    if (hostLabels.includes(target)) return true;
    const aliases = PROVIDER_HOST_ALIASES.get(target);
    if (aliases && aliases.some((alias) => hostname === alias || hostname.endsWith(`.${alias}`))) {
      return true;
    }
  } catch {
    // ignore unparseable URL
  }
  const idTokens = (candidate.id || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (idTokens.includes(target)) return true;
  const nameTokens = (candidate.name || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (nameTokens.includes(target)) return true;
  return false;
}

function parseCandidateUrl(rawUrl: string): URL | null {
  try {
    return new URL(rawUrl);
  } catch {
    return null;
  }
}

function hasIncompatibleRequiredSchema(
  schema: Record<string, unknown> | null | undefined,
  emittedPayload: Record<string, unknown>
): boolean {
  if (!schema || !isPlainObject(schema)) return false;
  const required = Array.isArray(schema.required)
    ? schema.required.filter((r): r is string => typeof r === 'string')
    : [];
  if (required.length > 0) {
    const allowed = new Set(Object.keys(emittedPayload).map((k) => k.toLowerCase()));
    if (required.some((reqKey) => !allowed.has(reqKey.toLowerCase()))) {
      return true;
    }
  }
  const projected: Record<string, unknown> = {};
  let hasProjectedKeyword = false;
  for (const keyword of ['minProperties', 'anyOf', 'oneOf'] as const) {
    if (Object.prototype.hasOwnProperty.call(schema, keyword) && schema[keyword] !== undefined) {
      projected[keyword] = schema[keyword];
      hasProjectedKeyword = true;
    }
  }
  if (hasProjectedKeyword) {
    try {
      validateJsonSchema(emittedPayload, projected, '$');
    } catch (err) {
      if (err instanceof RequestBuildError) return true;
      throw err;
    }
  }
  return false;
}

function normalizeWebSearchResponse(rawText: string, query: string) {
  const parsed = parseJsonSafe(rawText);
  let rawItems: unknown[] = [];
  if (isPlainObject(parsed)) {
    if (Array.isArray(parsed.results)) {
      rawItems = parsed.results;
    } else if (isPlainObject(parsed.web) && Array.isArray(parsed.web.results)) {
      rawItems = parsed.web.results;
    } else if (Array.isArray(parsed.items)) {
      rawItems = parsed.items;
    } else if (Array.isArray(parsed.data)) {
      rawItems = parsed.data;
    }
  } else if (Array.isArray(parsed)) {
    rawItems = parsed;
  }

  const results = rawItems
    .filter(isPlainObject)
    .map((item) => {
      const title = asNullableString(item.title) ?? asNullableString(item.name) ?? '';
      const url = asNullableString(item.url) ?? asNullableString(item.link) ?? '';
      let snippet =
        asNullableString(item.snippet) ??
        asNullableString(item.description) ??
        asNullableString(item.text) ??
        asNullableString(item.content) ??
        '';
      if (!snippet && Array.isArray(item.excerpts)) {
        snippet = item.excerpts.filter((x): x is string => typeof x === 'string').join(' ').trim();
      }
      if (!snippet && Array.isArray(item.highlights)) {
        snippet = item.highlights
          .filter((x): x is string => typeof x === 'string')
          .map((x) => x.trim())
          .filter(Boolean)
          .join(' … ');
      }
      const publishedAt =
        asNullableString(item.published_at) ??
        asNullableString(item.publishedDate) ??
        asNullableString(item.publish_date) ??
        asNullableString(item.page_age) ??
        asNullableString(item.age) ??
        null;
      return {
        title,
        url,
        snippet,
        published_at: publishedAt
      };
    });

  return {
    query,
    results
  };
}

function normalizeWebScrapeResponse(rawText: string, requestedUrl: string) {
  const parsed = parseJsonSafe(rawText);
  const isEmptyResultsEnvelope =
    isPlainObject(parsed) && Array.isArray(parsed.results) && parsed.results.length === 0;

  let target: Record<string, unknown> | null = null;
  if (Array.isArray(parsed) && parsed.length > 0 && isPlainObject(parsed[0])) {
    target = parsed[0];
  } else if (isPlainObject(parsed) && !isEmptyResultsEnvelope) {
    if (Array.isArray(parsed.results) && parsed.results.length > 0 && isPlainObject(parsed.results[0])) {
      target = parsed.results[0];
    } else if (isPlainObject(parsed.data)) {
      target = parsed.data;
    } else {
      target = parsed;
    }
  }

  const metaObj = target && isPlainObject(target.metadata) ? target.metadata : {};
  const contentObj = target && isPlainObject(target.content) ? target.content : null;
  const joinedExcerpts =
    target && Array.isArray(target.excerpts)
      ? asNullableString(
          target.excerpts
            .filter((x): x is string => typeof x === 'string')
            .map((x) => x.trim())
            .filter(Boolean)
            .join('\n\n')
        )
      : null;

  const markdown =
    (target &&
      (asNullableString(target.markdown) ??
        asNullableString(target.full_content) ??
        asNullableString(target.text) ??
        asNullableString(target.content) ??
        (contentObj ? asNullableString(contentObj.text) : null) ??
        joinedExcerpts ??
        asNullableString(target.html))) ??
    (isEmptyResultsEnvelope ? '' : rawText);

  const sourceUrl =
    asNullableString(metaObj.source_url) ??
    asNullableString(metaObj.sourceURL) ??
    (target ? asNullableString(target.url) : null) ??
    requestedUrl;

  let status: number;
  if (isEmptyResultsEnvelope) {
    const firstStatus =
      Array.isArray(parsed.statuses) && parsed.statuses.length > 0 && isPlainObject(parsed.statuses[0])
        ? parsed.statuses[0]
        : null;
    const statusErr = firstStatus && isPlainObject(firstStatus.error) ? firstStatus.error : null;
    status = (statusErr ? asNullableNumber(statusErr.httpStatusCode) : null) ?? 200;
  } else {
    status =
      asNullableNumber(metaObj.statusCode) ??
      asNullableNumber(metaObj.status) ??
      (target ? asNullableNumber(target.status) : null) ??
      200;
  }

  return {
    url: requestedUrl,
    markdown,
    metadata: {
      title:
        asNullableString(metaObj.title) ??
        (target ? asNullableString(target.title) : null) ??
        (contentObj ? asNullableString(contentObj.title) : null),
      description:
        asNullableString(metaObj.description) ?? (target ? asNullableString(target.description) : null),
      source_url: sourceUrl
    },
    status
  };
}

function normalizeCompanyFilingsResponse(
  rawText: string,
  winningSlug: string,
  query: string,
  effectiveCik: string | null = null
) {
  const parsed = parseJsonSafe(rawText);
  const obj = isPlainObject(parsed) ? parsed : {};
  const isCik = CIK_RE.test(query) && !ALL_ZEROS_RE.test(query);
  const isLei = LEI_RE.test(query.replace(/\s+/g, '').toUpperCase());

  if (winningSlug === 'sec-edgar-submissions') {
    const rawFilings = Array.isArray(obj.recentFilings) ? obj.recentFilings : [];
    const entityName = asNullableString(obj.name);
    return {
      query,
      provider_slug: winningSlug,
      entity: {
        name: entityName,
        identifier: asNullableString(obj.cik) ?? effectiveCik ?? (isCik ? query.padStart(10, '0') : query),
        identifier_type: 'cik' as const,
        jurisdiction: asNullableString(obj.stateOfIncorporation) ?? 'US',
        status: null
      },
      filings: rawFilings.filter(isPlainObject).map((f) => ({
        form: asNullableString(f.form),
        filed_at: asNullableString(f.filingDate),
        accession_number: asNullableString(f.accessionNumber),
        description: asNullableString(f.primaryDocDescription) ?? asNullableString(f.primaryDocument),
        primary_document: asNullableString(f.primaryDocument),
        document_url: asNullableString(f.document_url),
        index_url: asNullableString(f.index_url),
        entity_name: entityName
      }))
    };
  }

  if (winningSlug === 'sec-edgar-fulltext-search') {
    const rawHits = Array.isArray(obj.hits) ? obj.hits : [];
    const first = rawHits.find(isPlainObject) ?? null;
    const idType = isCik
      ? ('cik' as const)
      : isLei
        ? ('lei' as const)
        : /^[A-Z]{1,5}$/.test(query)
          ? ('ticker' as const)
          : ('query' as const);
    return {
      query,
      provider_slug: winningSlug,
      entity: {
        name: first ? asNullableString(first.entityName) : null,
        identifier: (first ? asNullableString(first.cik) : null) ?? query,
        identifier_type: idType,
        jurisdiction: 'US',
        status: null
      },
      filings: rawHits.filter(isPlainObject).map((h) => ({
        form: asNullableString(h.form),
        filed_at: asNullableString(h.filedAt),
        accession_number: asNullableString(h.id),
        description: asNullableString(h.fileDescription),
        primary_document: null,
        document_url: null,
        index_url: null,
        entity_name: asNullableString(h.entityName)
      }))
    };
  }

  if (winningSlug === 'gleif-lei-lookup') {
    return {
      query,
      provider_slug: winningSlug,
      entity: {
        name: asNullableString(obj.legalName),
        identifier: asNullableString(obj.lei) ?? query.toUpperCase(),
        identifier_type: 'lei' as const,
        jurisdiction: asNullableString(obj.jurisdiction) ?? asNullableString(obj.country),
        status: asNullableString(obj.status) ?? asNullableString(obj.registrationStatus)
      },
      filings: []
    };
  }

  if (winningSlug === 'gleif-lei-search') {
    const records = Array.isArray(obj.records) ? obj.records : [];
    const first = records.find(isPlainObject) ?? null;
    return {
      query,
      provider_slug: winningSlug,
      entity: {
        name: first ? asNullableString(first.legalName) : null,
        identifier: first ? asNullableString(first.lei) : null,
        identifier_type: 'lei' as const,
        jurisdiction: first ? (asNullableString(first.jurisdiction) ?? asNullableString(first.country)) : null,
        status: first ? (asNullableString(first.status) ?? asNullableString(first.registrationStatus)) : null
      },
      filings: []
    };
  }

  // fr-annuaire-entreprises
  const companies = Array.isArray(obj.companies) ? obj.companies : [];
  const first = companies.find(isPlainObject) ?? null;
  return {
    query,
    provider_slug: winningSlug,
    entity: {
      name: first ? asNullableString(first.legalName) : null,
      identifier: first ? asNullableString(first.siren) : null,
      identifier_type: 'siren' as const,
      jurisdiction: 'FR',
      status: first ? asNullableString(first.status) : null
    },
    filings: []
  };
}

function normalizeComplianceCheckResponse(
  rawText: string,
  winningSlug: string,
  query: string
) {
  const parsed = parseJsonSafe(rawText);
  const obj = isPlainObject(parsed) ? parsed : {};

  if (winningSlug === 'eu-vies-vat-check') {
    const valid = typeof obj.valid === 'boolean' ? obj.valid : false;
    const cc = asNullableString(obj.countryCode) ?? '';
    const vn = asNullableString(obj.vatNumber) ?? '';
    return {
      query,
      check_type: 'vat' as const,
      provider_slug: winningSlug,
      matched: valid,
      valid,
      matches: valid
        ? [
            {
              id: `${cc}${vn}` || null,
              name: asNullableString(obj.name),
              category: 'vat',
              status: 'valid',
              details: {
                country_code: cc || null,
                vat_number: vn || null,
                address: asNullableString(obj.address),
                request_date: asNullableString(obj.requestDate)
              }
            }
          ]
        : [],
      potential_matches: []
    };
  }

  if (winningSlug === 'cisa-kev-search') {
    const vulns = Array.isArray(obj.vulnerabilities) ? obj.vulnerabilities.filter(isPlainObject) : [];
    return {
      query,
      check_type: 'kev' as const,
      provider_slug: winningSlug,
      matched: vulns.length > 0,
      valid: null,
      matches: vulns.map((v) => ({
        id: asNullableString(v.cve_id),
        name: asNullableString(v.vulnerability_name) ?? asNullableString(v.product),
        category: asNullableString(v.vendor),
        status: v.known_ransomware_campaign_use === true ? 'ransomware_known' : 'listed',
        details: {
          vendor: asNullableString(v.vendor),
          product: asNullableString(v.product),
          date_added: asNullableString(v.date_added),
          due_date: asNullableString(v.due_date),
          short_description: asNullableString(v.short_description)
        }
      })),
      potential_matches: []
    };
  }

  // ofac-sdn-screen
  const rawMatches = Array.isArray(obj.matches) ? obj.matches.filter(isPlainObject) : [];
  const rawPotentialMatches = Array.isArray(obj.potential_matches)
    ? obj.potential_matches.filter(isPlainObject)
    : [];
  const mapOfacMatch = (m: Record<string, unknown>) => ({
    id: asNullableString(m.ent_num),
    name: asNullableString(m.name),
    category: asNullableString(m.sdn_type),
    status: asNullableString(m.program),
    details: {
      program: asNullableString(m.program),
      score: asNullableNumber(m.score)
    }
  });
  return {
    query,
    check_type: 'sanctions' as const,
    provider_slug: winningSlug,
    matched: typeof obj.matched === 'boolean' ? obj.matched : rawMatches.length > 0,
    valid: null,
    matches: rawMatches.map(mapOfacMatch),
    potential_matches: rawPotentialMatches.map(mapOfacMatch)
  };
}

function normalizeCryptoMarketResponse(
  rawText: string,
  winningSlug: string,
  symbol: string,
  metric: string
) {
  const parsed = parseJsonSafe(rawText);
  const raw = isPlainObject(parsed) ? parsed : {};

  if (winningSlug === 'hyperliquid-mids') {
    return {
      symbol,
      metric,
      provider_slug: winningSlug,
      price_usd: asNullableNumber(raw.mid),
      funding_rate: null,
      open_interest: null,
      fee_rates_sat_vb: null,
      balance: null,
      candles: null,
      raw
    };
  }

  if (winningSlug === 'hyperliquid-perp-meta') {
    const asset = isPlainObject(raw.asset) ? raw.asset : {};
    return {
      symbol,
      metric,
      provider_slug: winningSlug,
      price_usd: asNullableNumber(asset.markPx) ?? asNullableNumber(asset.midPx) ?? asNullableNumber(asset.oraclePx),
      funding_rate: asNullableNumber(asset.funding),
      open_interest: asNullableNumber(asset.openInterest),
      fee_rates_sat_vb: null,
      balance: null,
      candles: null,
      raw
    };
  }

  if (winningSlug === 'hyperliquid-candles') {
    const candles = Array.isArray(raw.candles) ? raw.candles.filter(isPlainObject) : [];
    const last = candles.length > 0 ? candles[candles.length - 1] : null;
    return {
      symbol,
      metric,
      provider_slug: winningSlug,
      price_usd: last ? asNullableNumber(last.close) : null,
      funding_rate: null,
      open_interest: null,
      fee_rates_sat_vb: null,
      balance: null,
      candles,
      raw
    };
  }

  if (winningSlug === 'mempool-fees') {
    return {
      symbol,
      metric,
      provider_slug: winningSlug,
      price_usd: null,
      funding_rate: null,
      open_interest: null,
      fee_rates_sat_vb: {
        fastest: asNullableNumber(raw.fastestFee),
        half_hour: asNullableNumber(raw.halfHourFee),
        hour: asNullableNumber(raw.hourFee),
        economy: asNullableNumber(raw.economyFee),
        minimum: asNullableNumber(raw.minimumFee)
      },
      balance: null,
      candles: null,
      raw
    };
  }

  if (winningSlug === 'evm-rpc-address' || winningSlug === 'blockscout-address') {
    return {
      symbol,
      metric,
      provider_slug: winningSlug,
      price_usd: asNullableNumber(raw.exchangeRateUsd),
      funding_rate: null,
      open_interest: null,
      fee_rates_sat_vb: null,
      balance: {
        confirmed: asNullableString(raw.coinBalanceWei),
        unit: 'wei',
        chain: asNullableString(raw.chain)
      },
      candles: null,
      raw
    };
  }

  // mempool-address
  const confirmedSats = asNullableNumber(raw.confirmedBalanceSats);
  return {
    symbol,
    metric,
    provider_slug: winningSlug,
    price_usd: null,
    funding_rate: null,
    open_interest: null,
    fee_rates_sat_vb: null,
    balance: {
      confirmed: confirmedSats !== null ? String(confirmedSats) : null,
      unit: 'sats',
      chain: 'bitcoin'
    },
    candles: null,
    raw
  };
}

function normalizeDocParseResponse(rawText: string, winningSlug: string) {
  const parsed = parseJsonSafe(rawText);
  const obj = isPlainObject(parsed) ? parsed : {};
  const markdown = typeof obj.markdown === 'string' ? obj.markdown : '';
  const pages = Array.isArray(obj.pages) ? obj.pages : [];
  const tables = Array.isArray(obj.tables) ? obj.tables : [];
  const pageCount =
    typeof obj.page_count === 'number' && Number.isFinite(obj.page_count) && obj.page_count >= 0
      ? Math.trunc(obj.page_count)
      : pages.length;
  return {
    markdown,
    pages,
    tables,
    provider_slug: typeof obj.provider_slug === 'string' && obj.provider_slug ? obj.provider_slug : winningSlug,
    page_count: pageCount
  };
}

// =========================================================================
// Main Canonical Route Planner
// =========================================================================

export interface CanonicalRoutePlan {
  ok: true;
  routeSlug: CanonicalRouteSlug;
  capability: string;
  maxPriceUsd: number;
  candidatesOverride: Candidate[];
  resolveCandidateRequest: CandidateRequestResolver;
  reserveFloorMicros?: number;
  maxFailoverHops?: number;
  normalizeResponse: (rawText: string, winningServiceId: string) => Record<string, unknown>;
}

export type CanonicalRoutePlanResult =
  | CanonicalRoutePlan
  | { ok: false; status: number; code: string; error: string };

function computeCatalogReserveFloorMicros(
  ranked: Candidate[],
  maxPriceUsd: number,
  btcUsd: number,
  spreadBps: number,
  extraBaseMicros?: (candidate: Candidate) => number
): number {
  const maxPriceMicros = usdToMicros(maxPriceUsd);
  let maxCatalogMicros = 0;
  const inspectCandidate = (c: Candidate) => {
    let baseMicros = 0;
    if (typeof c.priceUsd === 'number' && Number.isFinite(c.priceUsd) && c.priceUsd > 0) {
      baseMicros = usdToMicros(c.priceUsd, { allowZero: true });
    } else if (
      typeof c.priceSats === 'number' &&
      Number.isSafeInteger(c.priceSats) &&
      c.priceSats > 0 &&
      btcUsd > 0
    ) {
      baseMicros = satsToMicrosCeil(c.priceSats, btcUsd);
    }
    if (baseMicros > 0) {
      const extra = extraBaseMicros ? Math.max(0, Math.trunc(extraBaseMicros(c))) : 0;
      const withSpread = computeSpreadPriceMicros(baseMicros + extra, spreadBps);
      if (withSpread > maxCatalogMicros) maxCatalogMicros = withSpread;
    }
  };
  for (const c of ranked) {
    inspectCandidate(c);
    if (Array.isArray(c.fallbacks)) {
      for (const fb of c.fallbacks) {
        inspectCandidate(fb);
      }
    }
  }
  if (maxCatalogMicros > 0) {
    return Math.min(maxCatalogMicros, maxPriceMicros);
  }
  return Math.min(maxPriceMicros, usdToMicros(DEFAULT_CANONICAL_MAX_PRICE_USD));
}

export async function planCanonicalRoute(
  slug: CanonicalRouteSlug,
  rawBody: unknown,
  ctx: {
    deps: InvokeDeps;
    vendorRegistry: VendorRegistry;
    routeNames: string[];
    nowMs: number;
    auth?: AuthPrincipal;
  }
): Promise<CanonicalRoutePlanResult> {
  if (!isPlainObject(rawBody)) {
    return { ok: false, status: 400, code: 'VALIDATION_ERROR', error: 'Request body must be a JSON object' };
  }

  const buildZeroCogsPlan = (
    capability: string,
    maxPriceUsd: number,
    orderedSlugs: string[],
    paramsForSlug: (wrapperSlug: string) => Record<string, unknown> | null,
    normalizeResponse: (rawText: string, winningServiceId: string) => Record<string, unknown>,
    planOpts?: { maxFailoverHops?: number }
  ): CanonicalRoutePlanResult => {
    const candidates: Candidate[] = [];
    let maxChainMicros = 0;
    let privacyBlockedCount = 0;
    for (const wSlug of orderedSlugs) {
      const spec = ctx.vendorRegistry.get(wSlug);
      if (!spec) continue;
      if (!isWholesaleSpecConfigured(spec, ctx.deps.config.vendorKeys)) continue;
      const mapped = paramsForSlug(wSlug);
      if (!mapped) continue;
      if (ctx.auth?.privacyTier) {
        const ptCheck = checkCandidateCaveats(
          ctx.auth,
          [spec.capability],
          'tier1_curated',
          spec.privacyTier ?? null
        );
        if (!ptCheck.ok && ptCheck.code === 'PRIVACY_TIER_FORBIDDEN') {
          privacyBlockedCount += 1;
          continue;
        }
      }
      const degraded = loadActiveDegradedRoutes(ctx.deps.routerDb, spec.slug, ctx.nowMs);
      if (degraded.includes('*') || degraded.includes('saas-reseller')) continue;
      candidates.push(buildZeroCogsCandidate(spec, degraded));
      const specMicros =
        spec.resaleTier === 'commercial_wholesale'
          ? computeWholesaleBuyerPriceMicros(spec, ctx.deps.config.spreadBps)
          : usdToMicros(spec.priceUsd, { allowZero: true }) || ctx.deps.config.zeroCogsFeeMicros;
      if (specMicros > maxChainMicros) maxChainMicros = specMicros;
    }
    if (candidates.length === 0) {
      if (privacyBlockedCount > 0) {
        return {
          ok: false,
          status: 403,
          code: 'PRIVACY_TIER_FORBIDDEN',
          error: 'candidate does not satisfy key privacy_tier policy'
        };
      }
      return {
        ok: false,
        status: 503,
        code: 'NO_CANDIDATES',
        error: `No healthy providers available for canonical route "${slug}"`
      };
    }
    const chained = attachFallbackChain(candidates);
    const resolveCandidateRequest: CandidateRequestResolver = (candidate): UpstreamRequest | null => {
      const spec = ctx.vendorRegistry.get(candidate.wrapperSlug ?? candidate.id);
      if (!spec) return null;
      const mapped = paramsForSlug(spec.slug);
      if (!mapped) return null;
      return {
        url: spec.upstreamBaseUrl,
        method: spec.httpMethod,
        params: mapped
      };
    };
    return {
      ok: true,
      routeSlug: slug,
      capability,
      maxPriceUsd,
      candidatesOverride: chained,
      resolveCandidateRequest,
      reserveFloorMicros: maxChainMicros > 0 ? maxChainMicros : undefined,
      ...(planOpts?.maxFailoverHops !== undefined ? { maxFailoverHops: planOpts.maxFailoverHops } : {}),
      normalizeResponse
    };
  };

  // 1. POST /v1/route/web-search
  if (slug === 'web-search') {
    const parsed = webSearchBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        code: 'VALIDATION_ERROR',
        error: parsed.error.issues.map((i) => i.message).join('; ')
      };
    }
    const { query, num_results, freshness, max_price_usd } = parsed.data;
    const maxPriceUsd = max_price_usd ?? DEFAULT_CANONICAL_MAX_PRICE_USD;
    const btcUsd = await ctx.deps.btcUsd();
    const realFloors = ctx.deps.registry
      .all()
      .filter((a) => a.movesRealFunds && a.rails.includes('l402'))
      .map((a) => a.minSats);
    let fetched: Candidate[];
    try {
      fetched = await fetchCandidates(ctx.deps.routerDb, {
        capability: 'web-search',
        maxPriceUsd,
        minSats: realFloors.length > 0 ? Math.min(...realFloors) : 0,
        btcUsd,
        fetchImpl: ctx.deps.fetchImpl,
        apiBase: ctx.deps.config.indexApiBase,
        provenFallbacks: ctx.deps.config.provenFallbacks,
        routeNames: filterSettleableRouteNames(ctx.routeNames, ctx.deps.registry),
        nowMs: ctx.nowMs,
        privacyTier: ctx.auth?.privacyTier ?? null
      });
    } catch (err) {
      if (err instanceof QuoteError) {
        fetched = [];
      } else {
        throw err;
      }
    }
    const privacyAllowed = ctx.auth?.privacyTier
      ? fetched
          .filter((c) => checkCandidateCaveats(ctx.auth, c.capabilities, c.supplyTier, c.privacyTier).ok)
          .map((c) => ({
            ...c,
            fallbacks: c.fallbacks?.filter(
              (fb) => checkCandidateCaveats(ctx.auth, fb.capabilities, fb.supplyTier, fb.privacyTier).ok
            )
          }))
      : fetched;
    if (privacyAllowed.length === 0 && ctx.auth?.privacyTier) {
      let unfiltered: Candidate[] = [];
      try {
        unfiltered = await fetchCandidates(ctx.deps.routerDb, {
          capability: 'web-search',
          maxPriceUsd,
          minSats: realFloors.length > 0 ? Math.min(...realFloors) : 0,
          btcUsd,
          fetchImpl: ctx.deps.fetchImpl,
          apiBase: ctx.deps.config.indexApiBase,
          provenFallbacks: ctx.deps.config.provenFallbacks,
          routeNames: filterSettleableRouteNames(ctx.routeNames, ctx.deps.registry),
          nowMs: ctx.nowMs,
          privacyTier: null,
          limit: 1
        });
      } catch (err) {
        if (!(err instanceof QuoteError)) throw err;
      }
      if (unfiltered.length > 0) {
        return {
          ok: false,
          status: 403,
          code: 'PRIVACY_TIER_FORBIDDEN',
          error: 'candidate does not satisfy key privacy_tier policy'
        };
      }
      return {
        ok: false,
        status: 503,
        code: 'NO_CANDIDATES',
        error: `No healthy providers available for canonical route "${slug}"`
      };
    }
    const startPublishedDate = freshness
      ? new Date(ctx.nowMs - WEB_SEARCH_FRESHNESS_DELTA_MS[freshness]).toISOString()
      : undefined;
    const resolveCandidateRequest: CandidateRequestResolver = (candidate): UpstreamRequest | null => {
      const parsedUrl = parseCandidateUrl(candidate.url);
      if (!parsedUrl) return null;
      if (matchesProvider(candidate, 'exa')) {
        const emittedPayload = {
          query,
          numResults: num_results,
          ...(startPublishedDate ? { startPublishedDate } : {}),
          contents: { highlights: { maxCharacters: 400 } }
        };
        if (hasIncompatibleRequiredSchema(candidate.inputSchema, emittedPayload)) {
          return null;
        }
        return {
          url: candidate.url,
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(emittedPayload)
        };
      }
      if (matchesProvider(candidate, 'parallel')) {
        const emittedPayload = { objective: query, max_results: num_results };
        if (hasIncompatibleRequiredSchema(candidate.inputSchema, emittedPayload)) {
          return null;
        }
        return {
          url: candidate.url,
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(emittedPayload)
        };
      }
      if (matchesProvider(candidate, 'brave')) {
        const emittedPayload = {
          q: query,
          count: num_results,
          ...(freshness ? { freshness } : {})
        };
        if (hasIncompatibleRequiredSchema(candidate.inputSchema, emittedPayload)) {
          return null;
        }
        parsedUrl.searchParams.set('q', query);
        parsedUrl.searchParams.set('count', String(num_results));
        if (freshness) parsedUrl.searchParams.set('freshness', freshness);
        return {
          url: parsedUrl.toString(),
          method: 'GET',
          headers: { accept: 'application/json' }
        };
      }
      const method = (candidate.httpMethod?.trim() || 'POST').toUpperCase();
      if (method !== 'GET' && method !== 'POST') {
        return null;
      }
      if (method === 'GET') {
        const emittedPayload = {
          q: query,
          count: num_results,
          ...(freshness ? { freshness } : {})
        };
        if (hasIncompatibleRequiredSchema(candidate.inputSchema, emittedPayload)) {
          return null;
        }
        parsedUrl.searchParams.set('q', query);
        parsedUrl.searchParams.set('count', String(num_results));
        if (freshness) parsedUrl.searchParams.set('freshness', freshness);
        return { url: parsedUrl.toString(), method: 'GET', headers: { accept: 'application/json' } };
      }
      const emittedPayload = {
        query,
        num_results,
        ...(freshness ? { freshness } : {})
      };
      if (hasIncompatibleRequiredSchema(candidate.inputSchema, emittedPayload)) {
        return null;
      }
      return {
        url: candidate.url,
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(emittedPayload)
      };
    };
    const compatibleCandidates = privacyAllowed
      .filter((c) => resolveCandidateRequest(c) !== null)
      .map((c) => ({
        ...c,
        ...(c.fallbacks
          ? { fallbacks: c.fallbacks.filter((fb) => resolveCandidateRequest(fb) !== null) }
          : {})
      }));
    const ranked = attachFallbackChain(rankNonLocusFirst(compatibleCandidates));

    return {
      ok: true,
      routeSlug: 'web-search',
      capability: 'web-search',
      maxPriceUsd,
      candidatesOverride: ranked,
      resolveCandidateRequest,
      reserveFloorMicros: computeCatalogReserveFloorMicros(
        ranked,
        maxPriceUsd,
        btcUsd,
        ctx.deps.config.spreadBps,
        (candidate) => (matchesProvider(candidate, 'exa') ? num_results * 1_000 : 0)
      ),
      normalizeResponse: (rawText) => normalizeWebSearchResponse(rawText, query)
    };
  }

  // 2. POST /v1/route/web-scrape
  if (slug === 'web-scrape') {
    const parsed = webScrapeBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        code: 'VALIDATION_ERROR',
        error: parsed.error.issues.map((i) => i.message).join('; ')
      };
    }
    const { url, format, max_price_usd } = parsed.data;
    const maxPriceUsd = max_price_usd ?? DEFAULT_CANONICAL_MAX_PRICE_USD;
    const btcUsd = await ctx.deps.btcUsd();
    const realFloors = ctx.deps.registry
      .all()
      .filter((a) => a.movesRealFunds && a.rails.includes('l402'))
      .map((a) => a.minSats);
    let fetched: Candidate[];
    try {
      fetched = await fetchCandidates(ctx.deps.routerDb, {
        capability: 'web-scraping',
        maxPriceUsd,
        minSats: realFloors.length > 0 ? Math.min(...realFloors) : 0,
        btcUsd,
        fetchImpl: ctx.deps.fetchImpl,
        apiBase: ctx.deps.config.indexApiBase,
        provenFallbacks: ctx.deps.config.provenFallbacks,
        routeNames: filterSettleableRouteNames(ctx.routeNames, ctx.deps.registry),
        nowMs: ctx.nowMs,
        privacyTier: ctx.auth?.privacyTier ?? null
      });
    } catch (err) {
      if (err instanceof QuoteError) {
        fetched = [];
      } else {
        throw err;
      }
    }
    const privacyAllowed = ctx.auth?.privacyTier
      ? fetched
          .filter((c) => checkCandidateCaveats(ctx.auth, c.capabilities, c.supplyTier, c.privacyTier).ok)
          .map((c) => ({
            ...c,
            fallbacks: c.fallbacks?.filter(
              (fb) => checkCandidateCaveats(ctx.auth, fb.capabilities, fb.supplyTier, fb.privacyTier).ok
            )
          }))
      : fetched;
    if (privacyAllowed.length === 0 && ctx.auth?.privacyTier) {
      let unfiltered: Candidate[] = [];
      try {
        unfiltered = await fetchCandidates(ctx.deps.routerDb, {
          capability: 'web-scraping',
          maxPriceUsd,
          minSats: realFloors.length > 0 ? Math.min(...realFloors) : 0,
          btcUsd,
          fetchImpl: ctx.deps.fetchImpl,
          apiBase: ctx.deps.config.indexApiBase,
          provenFallbacks: ctx.deps.config.provenFallbacks,
          routeNames: filterSettleableRouteNames(ctx.routeNames, ctx.deps.registry),
          nowMs: ctx.nowMs,
          privacyTier: null,
          limit: 1
        });
      } catch (err) {
        if (!(err instanceof QuoteError)) throw err;
      }
      if (unfiltered.length > 0) {
        return {
          ok: false,
          status: 403,
          code: 'PRIVACY_TIER_FORBIDDEN',
          error: 'candidate does not satisfy key privacy_tier policy'
        };
      }
      return {
        ok: false,
        status: 503,
        code: 'NO_CANDIDATES',
        error: `No healthy providers available for canonical route "${slug}"`
      };
    }
    const resolveCandidateRequest: CandidateRequestResolver = (candidate): UpstreamRequest | null => {
      const parsedUrl = parseCandidateUrl(candidate.url);
      if (!parsedUrl) return null;
      if (matchesProvider(candidate, 'firecrawl')) {
        const emittedPayload = { url, formats: [format] };
        if (hasIncompatibleRequiredSchema(candidate.inputSchema, emittedPayload)) {
          return null;
        }
        return {
          url: candidate.url,
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(emittedPayload)
        };
      }
      if (matchesProvider(candidate, 'apify')) {
        const emittedPayload = {
          actorId: 'apify/website-content-crawler',
          input: { startUrls: [{ url }], maxCrawlPages: 1 }
        };
        if (hasIncompatibleRequiredSchema(candidate.inputSchema, emittedPayload)) {
          return null;
        }
        return {
          url: candidate.url,
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(emittedPayload)
        };
      }
      if (matchesProvider(candidate, 'exa')) {
        const emittedPayload = {
          urls: [url],
          text: format === 'html' ? { includeHtmlTags: true } : true
        };
        if (hasIncompatibleRequiredSchema(candidate.inputSchema, emittedPayload)) {
          return null;
        }
        return {
          url: candidate.url,
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(emittedPayload)
        };
      }
      if (matchesProvider(candidate, 'parallel')) {
        const emittedPayload = { urls: [url] };
        if (hasIncompatibleRequiredSchema(candidate.inputSchema, emittedPayload)) {
          return null;
        }
        return {
          url: candidate.url,
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(emittedPayload)
        };
      }
      if (matchesProvider(candidate, 'tako')) {
        const emittedPayload = { urls: [url] };
        if (hasIncompatibleRequiredSchema(candidate.inputSchema, emittedPayload)) {
          return null;
        }
        return {
          url: candidate.url,
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(emittedPayload)
        };
      }
      const method = (candidate.httpMethod?.trim() || 'POST').toUpperCase();
      if (method !== 'GET' && method !== 'POST') {
        return null;
      }
      const emittedPayload = { url, format };
      if (hasIncompatibleRequiredSchema(candidate.inputSchema, emittedPayload)) {
        return null;
      }
      if (method === 'GET') {
        parsedUrl.searchParams.set('url', url);
        parsedUrl.searchParams.set('format', format);
        return { url: parsedUrl.toString(), method: 'GET', headers: { accept: 'application/json' } };
      }
      return {
        url: candidate.url,
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(emittedPayload)
      };
    };
    const compatibleCandidates = privacyAllowed
      .filter((c) => resolveCandidateRequest(c) !== null)
      .map((c) => ({
        ...c,
        ...(c.fallbacks
          ? { fallbacks: c.fallbacks.filter((fb) => resolveCandidateRequest(fb) !== null) }
          : {})
      }));
    const ranked = attachFallbackChain(rankNonLocusFirst(compatibleCandidates));

    return {
      ok: true,
      routeSlug: 'web-scrape',
      capability: 'web-scraping',
      maxPriceUsd,
      candidatesOverride: ranked,
      resolveCandidateRequest,
      reserveFloorMicros: computeCatalogReserveFloorMicros(
        ranked,
        maxPriceUsd,
        btcUsd,
        ctx.deps.config.spreadBps
      ),
      normalizeResponse: (rawText) => normalizeWebScrapeResponse(rawText, url)
    };
  }

  // 3. POST /v1/route/company-filings
  if (slug === 'company-filings') {
    const parsed = companyFilingsBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        code: 'VALIDATION_ERROR',
        error: parsed.error.issues.map((i) => i.message).join('; ')
      };
    }
    const { ticker_or_lei, filing_type, limit, max_price_usd } = parsed.data;
    const maxPriceUsd = max_price_usd ?? DEFAULT_CANONICAL_MAX_PRICE_USD;
    const compactLei = ticker_or_lei.replace(/\s+/g, '').toUpperCase();
    const isLei = LEI_RE.test(compactLei);
    const isCik = CIK_RE.test(ticker_or_lei) && !ALL_ZEROS_RE.test(ticker_or_lei);

    if (isLei && Boolean(filing_type)) {
      return {
        ok: false,
        status: 400,
        code: 'VALIDATION_ERROR',
        error: 'filing_type is not supported with a 20-character LEI; supply a ticker, SEC CIK, or company name'
      };
    }

    let resolvedCik: string | null = null;
    if (!isLei && !isCik && TICKER_RE.test(ticker_or_lei)) {
      resolvedCik = await resolveSecTickerToCik(ticker_or_lei, ctx);
    }

    const effectiveCik = isCik ? ticker_or_lei.padStart(10, '0') : resolvedCik;

    const chain = isLei
      ? ['gleif-lei-lookup', 'gleif-lei-search']
      : effectiveCik
        ? ['sec-edgar-submissions', 'sec-edgar-fulltext-search']
        : filing_type
          ? ['sec-edgar-fulltext-search']
          : ['sec-edgar-fulltext-search', 'gleif-lei-search', 'fr-annuaire-entreprises'];

    return buildZeroCogsPlan(
      'financial-filings',
      maxPriceUsd,
      chain,
      (wrapperSlug) => {
        if (wrapperSlug === 'gleif-lei-lookup') {
          return isLei ? { lei: compactLei } : null;
        }
        if (wrapperSlug === 'gleif-lei-search') {
          return { query: ticker_or_lei, limit };
        }
        if (wrapperSlug === 'sec-edgar-submissions') {
          return effectiveCik
            ? { cik: effectiveCik, ...(filing_type ? { forms: filing_type } : {}), limit }
            : null;
        }
        if (wrapperSlug === 'sec-edgar-fulltext-search') {
          return { q: ticker_or_lei, ...(filing_type ? { forms: filing_type } : {}), limit };
        }
        if (wrapperSlug === 'fr-annuaire-entreprises') {
          return { query: ticker_or_lei, limit: Math.min(limit, 25) };
        }
        return null;
      },
      (rawText, winningServiceId) =>
        normalizeCompanyFilingsResponse(rawText, winningServiceId, ticker_or_lei, effectiveCik)
    );
  }

  // 4. POST /v1/route/compliance-check
  if (slug === 'compliance-check') {
    const parsed = complianceCheckBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        code: 'VALIDATION_ERROR',
        error: parsed.error.issues.map((i) => i.message).join('; ')
      };
    }
    const { entity_name_or_vat, jurisdiction, check_type, max_price_usd } = parsed.data;
    const maxPriceUsd = max_price_usd ?? DEFAULT_CANONICAL_MAX_PRICE_USD;
    const parsedVat = parseEuVat(entity_name_or_vat, jurisdiction, check_type === 'auto');
    const isCve = CVE_RE.test(entity_name_or_vat);

    let chain: string[];
    let domainCapability: string;
    if (check_type === 'vat') {
      if (!parsedVat) {
        return {
          ok: false,
          status: 400,
          code: 'VALIDATION_ERROR',
          error: 'Invalid EU/XI VAT number format for check_type="vat"'
        };
      }
      chain = ['eu-vies-vat-check'];
      domainCapability = 'compliance-payments';
    } else if (check_type === 'kev') {
      chain = ['cisa-kev-search'];
      domainCapability = 'ai-security';
    } else if (check_type === 'sanctions') {
      chain = ['ofac-sdn-screen'];
      domainCapability = 'compliance-sanctions';
    } else {
      // auto mode — strict domain isolation, zero cross-domain failover
      if (parsedVat) {
        chain = ['eu-vies-vat-check'];
        domainCapability = 'compliance-payments';
      } else if (isCve) {
        chain = ['cisa-kev-search'];
        domainCapability = 'ai-security';
      } else {
        chain = ['ofac-sdn-screen'];
        domainCapability = 'compliance-sanctions';
      }
    }

    return buildZeroCogsPlan(
      domainCapability,
      maxPriceUsd,
      chain,
      (wrapperSlug) => {
        if (wrapperSlug === 'eu-vies-vat-check') {
          return parsedVat ? { countryCode: parsedVat.countryCode, vatNumber: parsedVat.vatNumber } : null;
        }
        if (wrapperSlug === 'ofac-sdn-screen') {
          return { name: entity_name_or_vat };
        }
        if (wrapperSlug === 'cisa-kev-search') {
          if (isCve) return { cve_id: entity_name_or_vat.toUpperCase() };
          return { vendor: entity_name_or_vat.slice(0, 100) };
        }
        return null;
      },
      (rawText, winningServiceId) =>
        normalizeComplianceCheckResponse(rawText, winningServiceId, entity_name_or_vat)
    );
  }

  // 5. POST /v1/route/doc-parse
  if (slug === 'doc-parse') {
    const parsed = docParseBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        code: 'VALIDATION_ERROR',
        error: parsed.error.issues.map((i) => i.message).join('; ')
      };
    }
    const { document_url, page_range, include_page_markdown, max_price_usd } = parsed.data;
    const maxPriceUsd = max_price_usd ?? DEFAULT_CANONICAL_MAX_PRICE_USD;
    const chain = ['mistral-ocr', 'reducto-parse', 'mathpix-ocr', 'docling-parse'];
    return buildZeroCogsPlan(
      'doc-parse',
      maxPriceUsd,
      chain,
      (wrapperSlug) => {
        if (wrapperSlug === 'mistral-ocr') {
          return {
            document_url,
            ...(page_range
              ? {
                  pages: Array.from(
                    { length: page_range.end - page_range.start + 1 },
                    (_, i) => page_range.start - 1 + i
                  )
                }
              : {}),
            ...(include_page_markdown !== undefined ? { include_page_markdown } : {})
          };
        }
        if (wrapperSlug === 'reducto-parse' || wrapperSlug === 'docling-parse') {
          return {
            document_url,
            ...(page_range ? { page_range } : {})
          };
        }
        if (wrapperSlug === 'mathpix-ocr') {
          return {
            document_url,
            ...(page_range ? { page_ranges: `${page_range.start}-${page_range.end}` } : {})
          };
        }
        return null;
      },
      (rawText, winningServiceId) => normalizeDocParseResponse(rawText, winningServiceId),
      { maxFailoverHops: 3 }
    );
  }

  // 6. POST /v1/route/crypto-market
  const parsed = cryptoMarketBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'VALIDATION_ERROR',
      error: parsed.error.issues.map((i) => i.message).join('; ')
    };
  }
  const { symbol, metric: rawMetric, chain, interval, start_time_ms, end_time_ms, max_price_usd } = parsed.data;
  const maxPriceUsd = max_price_usd ?? DEFAULT_CANONICAL_MAX_PRICE_USD;
  const isEvmAddr = EVM_ADDRESS_RE.test(symbol);
  const isBtcAddr = BTC_BASE58_RE.test(symbol) || BTC_BECH32_RE.test(symbol);
  const metric = rawMetric ?? (isEvmAddr || isBtcAddr ? 'address' : 'price');

  if (metric === 'address') {
    if (!isEvmAddr && !isBtcAddr) {
      return {
        ok: false,
        status: 400,
        code: 'VALIDATION_ERROR',
        error: 'symbol must be a valid 0x EVM address or Bitcoin address when metric="address"'
      };
    }
    const addrSlugs = isEvmAddr ? ['evm-rpc-address', 'blockscout-address'] : ['mempool-address'];
    return buildZeroCogsPlan(
      'onchain-data',
      maxPriceUsd,
      addrSlugs,
      (wSlug) => {
        if (wSlug === 'evm-rpc-address' || wSlug === 'blockscout-address') {
          return { chain: chain ?? 'ethereum', address: symbol };
        }
        if (wSlug === 'mempool-address') return { address: symbol };
        return null;
      },
      (rawText, winningServiceId) =>
        normalizeCryptoMarketResponse(rawText, winningServiceId, symbol, 'address')
    );
  }

  if (metric === 'fees') {
    return buildZeroCogsPlan(
      'onchain-data',
      maxPriceUsd,
      ['mempool-fees'],
      (wSlug) => (wSlug === 'mempool-fees' ? {} : null),
      (rawText, winningServiceId) =>
        normalizeCryptoMarketResponse(rawText, winningServiceId, symbol, 'fees')
    );
  }

  // price, perp, candles all require a valid Hyperliquid coin symbol
  if (!HYPERLIQUID_COIN_RE.test(symbol)) {
    return {
      ok: false,
      status: 400,
      code: 'VALIDATION_ERROR',
      error: `symbol "${symbol}" is not a valid Hyperliquid market symbol for metric="${metric}"`
    };
  }

  if (metric === 'candles') {
    const effInterval = interval ?? '1h';
    const intervalMs = HYPERLIQUID_INTERVAL_MS[effInterval];
    const effEnd = end_time_ms ?? ctx.nowMs;
    const effStart = start_time_ms ?? Math.max(1, effEnd - 24 * intervalMs);
    if (effEnd <= effStart || (effEnd - effStart) / intervalMs > 5_000) {
      return {
        ok: false,
        status: 400,
        code: 'VALIDATION_ERROR',
        error: 'Invalid candle time range (end_time_ms must exceed start_time_ms and span <= 5000 candles)'
      };
    }
    return buildZeroCogsPlan(
      'finance-pricing',
      maxPriceUsd,
      ['hyperliquid-candles'],
      (wSlug) =>
        wSlug === 'hyperliquid-candles'
          ? { coin: symbol, interval: effInterval, startTime: effStart, endTime: effEnd }
          : null,
      (rawText, winningServiceId) =>
        normalizeCryptoMarketResponse(rawText, winningServiceId, symbol, 'candles')
    );
  }

  const hlChain =
    metric === 'perp'
      ? ['hyperliquid-perp-meta', 'hyperliquid-mids']
      : ['hyperliquid-mids', 'hyperliquid-perp-meta'];

  return buildZeroCogsPlan(
    'finance-pricing',
    maxPriceUsd,
    hlChain,
    (wSlug) => (wSlug === 'hyperliquid-mids' || wSlug === 'hyperliquid-perp-meta' ? { coin: symbol } : null),
    (rawText, winningServiceId) =>
      normalizeCryptoMarketResponse(rawText, winningServiceId, symbol, metric)
  );
}
