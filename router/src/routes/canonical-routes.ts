import { z } from 'zod';
import { computeSpreadPriceMicros, satsToMicrosCeil } from '../billing/pricing.js';
import { loadDegradedRoutesForService } from '../db.js';
import { fetchCandidates, isLocusProxyHost, QuoteError, type Candidate } from '../quote.js';
import { filterSettleableRouteNames } from '../settlement/index.js';
import { usdToMicros } from '../spend-caps.js';
import type { AuthPrincipal } from '../auth.js';
import type { PrivacyTier } from '../macaroon.js';
import type { VendorRegistry, VendorWrapperSpec } from '../vendors/registry.js';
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
          description: 'Optional 1-indexed page range (max 10 pages across commercial OCR providers)'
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

const LEI_RE = /^[0-9A-Z]{20}$/;
const CIK_RE = /^\d{1,10}$/;
const ALL_ZEROS_RE = /^0+$/;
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

function parseCandidateUrl(rawUrl: string): URL | null {
  try {
    return new URL(rawUrl);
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
    const hostLabels = new URL(candidate.url).hostname.toLowerCase().split('.');
    if (hostLabels.includes(target)) return true;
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
        snippet = item.highlights.filter((x): x is string => typeof x === 'string').join(' ').trim();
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
  let target: Record<string, unknown> | null = null;
  if (Array.isArray(parsed) && parsed.length > 0 && isPlainObject(parsed[0])) {
    target = parsed[0];
  } else if (isPlainObject(parsed)) {
    target = isPlainObject(parsed.data) ? parsed.data : parsed;
  }

  const metaObj = target && isPlainObject(target.metadata) ? target.metadata : {};
  const markdown =
    (target &&
      (asNullableString(target.markdown) ??
        asNullableString(target.text) ??
        asNullableString(target.content) ??
        asNullableString(target.html))) ??
    rawText;
  const sourceUrl =
    asNullableString(metaObj.source_url) ??
    asNullableString(metaObj.sourceURL) ??
    (target ? asNullableString(target.url) : null) ??
    requestedUrl;
  const status =
    asNullableNumber(metaObj.statusCode) ??
    asNullableNumber(metaObj.status) ??
    (target ? asNullableNumber(target.status) : null) ??
    200;

  return {
    url: requestedUrl,
    markdown,
    metadata: {
      title: asNullableString(metaObj.title) ?? (target ? asNullableString(target.title) : null),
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
  query: string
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
        identifier: asNullableString(obj.cik) ?? query.padStart(10, '0'),
        identifier_type: 'cik' as const,
        jurisdiction: asNullableString(obj.stateOfIncorporation) ?? 'US',
        status: null
      },
      filings: rawFilings.filter(isPlainObject).map((f) => ({
        form: asNullableString(f.form),
        filed_at: asNullableString(f.filingDate),
        accession_number: asNullableString(f.accessionNumber),
        description: asNullableString(f.primaryDocDescription) ?? asNullableString(f.primaryDocument),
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
        : []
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
      }))
    };
  }

  // ofac-sdn-screen
  const rawMatches = Array.isArray(obj.matches) ? obj.matches.filter(isPlainObject) : [];
  return {
    query,
    check_type: 'sanctions' as const,
    provider_slug: winningSlug,
    matched: Boolean(obj.matched ?? rawMatches.length > 0),
    valid: null,
    matches: rawMatches.map((m) => ({
      id: asNullableString(m.ent_num),
      name: asNullableString(m.name),
      category: asNullableString(m.sdn_type),
      status: asNullableString(m.program),
      details: {
        program: asNullableString(m.program),
        score: asNullableNumber(m.score)
      }
    }))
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

  if (winningSlug === 'blockscout-address') {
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
  spreadBps: number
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
      const withSpread = computeSpreadPriceMicros(baseMicros, spreadBps);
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
      const degraded = loadDegradedRoutesForService(ctx.deps.routerDb, spec.slug, ctx.nowMs);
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
    const resolveCandidateRequest: CandidateRequestResolver = (candidate): UpstreamRequest | null => {
      const parsedUrl = parseCandidateUrl(candidate.url);
      if (!parsedUrl) return null;
      if (matchesProvider(candidate, 'exa')) {
        if (hasIncompatibleRequiredSchema(candidate.inputSchema, ['query', 'numResults'])) {
          return null;
        }
        return {
          url: candidate.url,
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ query, numResults: num_results })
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
        const braveKeys = freshness ? ['q', 'count', 'freshness'] : ['q', 'count'];
        if (hasIncompatibleRequiredSchema(candidate.inputSchema, braveKeys)) {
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
      if (hasIncompatibleRequiredSchema(candidate.inputSchema, ['query', 'q', 'num_results', 'count', 'limit', 'freshness'])) {
        return null;
      }
      const method = (candidate.httpMethod || 'POST').toUpperCase();
      if (method === 'GET') {
        parsedUrl.searchParams.set('q', query);
        parsedUrl.searchParams.set('count', String(num_results));
        if (freshness) parsedUrl.searchParams.set('freshness', freshness);
        return { url: parsedUrl.toString(), method: 'GET', headers: { accept: 'application/json' } };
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
        ctx.deps.config.spreadBps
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
      if (hasIncompatibleRequiredSchema(candidate.inputSchema, ['url', 'format', 'formats'])) {
        return null;
      }
      const method = (candidate.httpMethod || 'POST').toUpperCase();
      if (method === 'GET') {
        parsedUrl.searchParams.set('url', url);
        parsedUrl.searchParams.set('format', format);
        return { url: parsedUrl.toString(), method: 'GET', headers: { accept: 'application/json' } };
      }
      return {
        url: candidate.url,
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ url, format })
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

    const chain = isLei
      ? ['gleif-lei-lookup', 'gleif-lei-search', 'sec-edgar-fulltext-search']
      : isCik
        ? ['sec-edgar-submissions', 'sec-edgar-fulltext-search', 'gleif-lei-search']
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
          return isCik
            ? { cik: ticker_or_lei, ...(filing_type ? { forms: filing_type } : {}), limit }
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
        normalizeCompanyFilingsResponse(rawText, winningServiceId, ticker_or_lei)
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
    const { document_url, page_range, max_price_usd } = parsed.data;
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
              : {})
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
    const addrSlug = isEvmAddr ? 'blockscout-address' : 'mempool-address';
    return buildZeroCogsPlan(
      'onchain-data',
      maxPriceUsd,
      [addrSlug],
      (wSlug) => {
        if (wSlug === 'blockscout-address') return { chain: chain ?? 'ethereum', address: symbol };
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
