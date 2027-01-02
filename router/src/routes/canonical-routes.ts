import { z } from 'zod';
import type { Database } from 'better-sqlite3';
import { computeSpreadPriceMicros, satsToMicrosCeil } from '../billing/pricing.js';
import { loadActiveDegradedRoutes } from '../db.js';
import { fetchCandidates, isLocusProxyHost, QuoteError, type Candidate } from '../quote.js';
import { filterSettleableRouteNames } from '../settlement/index.js';
import { usdToMicros } from '../spend-caps.js';
import type { AuthPrincipal } from '../auth.js';
import type { PrivacyTier } from '../macaroon.js';
import type { VendorRegistry, VendorWrapperSpec } from '../vendors/registry.js';
import { DEFAULT_USER_AGENT, safeFetch } from '../vendors/safe-fetch.js';
import {
  computeWholesaleBuyerPriceMicros,
  isWholesaleSpecConfigured
} from '../vendors/paid-green/index.js';
import type { UpstreamRequest } from './index.js';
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

export const CANONICAL_ROUTE_CATALOG: readonly CanonicalRouteCatalogEntry[] = Object.freeze([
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

function rankNonLocusFirst(candidates: Candidate[]): Candidate[] {
  return [...candidates].sort((a, b) => Number(isLocusProxyHost(a.url)) - Number(isLocusProxyHost(b.url)));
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

function hasIncompatibleRequiredSchema(
  schema: Record<string, unknown> | null | undefined,
  supportedKeys: readonly string[]
): boolean {
  if (!schema || !isPlainObject(schema)) return false;
  const required = Array.isArray(schema.required)
    ? schema.required.filter((r): r is string => typeof r === 'string')
    : [];
  if (required.length === 0) return false;
  const allowed = new Set(supportedKeys.map((k) => k.toLowerCase()));
  return required.some((reqKey) => !allowed.has(reqKey.toLowerCase()));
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
    const ranked = attachFallbackChain(rankNonLocusFirst(privacyAllowed));
    const startPublishedDate = freshness
      ? new Date(ctx.nowMs - WEB_SEARCH_FRESHNESS_DELTA_MS[freshness]).toISOString()
      : undefined;
    const resolveCandidateRequest: CandidateRequestResolver = (candidate): UpstreamRequest | null => {
      if (matchesProvider(candidate, 'exa')) {
        if (
          hasIncompatibleRequiredSchema(candidate.inputSchema, [
            'query',
            'numResults',
            'contents',
            ...(startPublishedDate ? ['startPublishedDate'] : [])
          ])
        ) {
          return null;
        }
        return {
          url: candidate.url,
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            query,
            numResults: num_results,
            ...(startPublishedDate ? { startPublishedDate } : {}),
            contents: { highlights: { maxCharacters: 400 } }
          })
        };
      }
      if (matchesProvider(candidate, 'parallel')) {
        if (hasIncompatibleRequiredSchema(candidate.inputSchema, ['objective', 'max_results'])) {
          return null;
        }
        return {
          url: candidate.url,
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ objective: query, max_results: num_results })
        };
      }
      if (matchesProvider(candidate, 'brave')) {
        if (
          hasIncompatibleRequiredSchema(candidate.inputSchema, [
            'q',
            'count',
            ...(freshness ? ['freshness'] : [])
          ])
        ) {
          return null;
        }
        const u = new URL(candidate.url);
        u.searchParams.set('q', query);
        u.searchParams.set('count', String(num_results));
        if (freshness) u.searchParams.set('freshness', freshness);
        return {
          url: u.toString(),
          method: 'GET',
          headers: { accept: 'application/json' }
        };
      }
      if (hasIncompatibleRequiredSchema(candidate.inputSchema, ['query', 'q', 'num_results', 'count', 'limit', 'freshness'])) {
        return null;
      }
      const method = (candidate.httpMethod || 'POST').toUpperCase();
      if (method === 'GET') {
        const u = new URL(candidate.url);
        u.searchParams.set('q', query);
        u.searchParams.set('count', String(num_results));
        if (freshness) u.searchParams.set('freshness', freshness);
        return { url: u.toString(), method: 'GET', headers: { accept: 'application/json' } };
      }
      return {
        url: candidate.url,
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          query,
          num_results,
          ...(freshness ? { freshness } : {})
        })
      };
    };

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
    const ranked = attachFallbackChain(rankNonLocusFirst(privacyAllowed));
    const resolveCandidateRequest: CandidateRequestResolver = (candidate): UpstreamRequest | null => {
      if (matchesProvider(candidate, 'firecrawl')) {
        if (hasIncompatibleRequiredSchema(candidate.inputSchema, ['url', 'formats'])) {
          return null;
        }
        return {
          url: candidate.url,
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ url, formats: [format] })
        };
      }
      if (matchesProvider(candidate, 'apify')) {
        if (hasIncompatibleRequiredSchema(candidate.inputSchema, ['actorId', 'input'])) {
          return null;
        }
        return {
          url: candidate.url,
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            actorId: 'apify/website-content-crawler',
            input: { startUrls: [{ url }], maxCrawlPages: 1 }
          })
        };
      }
      if (matchesProvider(candidate, 'exa')) {
        if (hasIncompatibleRequiredSchema(candidate.inputSchema, ['urls', 'text'])) {
          return null;
        }
        return {
          url: candidate.url,
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            urls: [url],
            text: format === 'html' ? { includeHtmlTags: true } : true
          })
        };
      }
      if (matchesProvider(candidate, 'parallel')) {
        if (hasIncompatibleRequiredSchema(candidate.inputSchema, ['urls'])) {
          return null;
        }
        return {
          url: candidate.url,
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ urls: [url] })
        };
      }
      if (matchesProvider(candidate, 'tako')) {
        if (hasIncompatibleRequiredSchema(candidate.inputSchema, ['urls'])) {
          return null;
        }
        return {
          url: candidate.url,
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ urls: [url] })
        };
      }
      if (hasIncompatibleRequiredSchema(candidate.inputSchema, ['url', 'format', 'formats'])) {
        return null;
      }
      const method = (candidate.httpMethod || 'POST').toUpperCase();
      if (method === 'GET') {
        const u = new URL(candidate.url);
        u.searchParams.set('url', url);
        u.searchParams.set('format', format);
        return { url: u.toString(), method: 'GET', headers: { accept: 'application/json' } };
      }
      return {
        url: candidate.url,
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ url, format })
      };
    };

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
