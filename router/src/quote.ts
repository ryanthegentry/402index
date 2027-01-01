import type { Database } from 'better-sqlite3';
import { assertSafeUpstreamUrl } from './request-builder.js';
import { cancelBodyQuietly, fetchWithSafeRedirects } from './routes/safe-direct-fetch.js';
import { normalizePrivacyTier, type PrivacyTier } from './vendors/registry.js';
import { PRIVACY_TIER_RANK } from './macaroon.js';
import {
  buildAnonymizedUpstreamHeaders,
  sanitizePrivacyErrorText,
  UNIFORM_ROUTER_USER_AGENT
} from './privacy/headers.js';
import type { ResolveDnsFn } from './vendors/safe-fetch.js';
import { formatSqliteUtc } from './db.js';

// Candidate selection from the LIVE 402index.io API plus the firm quote from
// l402.space. The catalog price is only a pre-filter; the 402 challenge from
// the gateway is the authoritative price ("the quote in the challenge is
// authoritative — you never pay more than it states").
//
// Primary discovery uses v2 multi-rail, outcome-ranked endpoints:
//   1. GET ${v1Base}/capabilities/:slug/routes?limit=100 (with multi-hop fallbacks[])
//   2. GET ${v2Base}/discover?q=...&limit=100 (when slug is empty or routes yield 0 usable hits)
// On any v2 HTTP/network/timeout/schema error or empty v2 result, transparently
// degrades to legacy GET ${v1Base}/services?protocol=L402&health=healthy&exclude_templates=true.

const GATEWAY = 'https://l402.space/l402/';
const INDEX_API = 'https://402index.io/api/v1';
const PAGE_SIZE = 200;
const V2_LIMIT = 100;
const DEFAULT_V2_TIMEOUT_MS = 5000;
const MAX_CAPABILITY_SLUG_LENGTH = 64;
const MAX_INPUT_SCHEMA_BYTES = 32 * 1024;

export class QuoteError extends Error {
  code: 'NO_CHALLENGE' | 'INVALID_CHALLENGE' | 'NO_CANDIDATES';
  constructor(code: QuoteError['code'], message: string) {
    super(message);
    this.name = 'QuoteError';
    this.code = code;
  }
}

export interface Candidate {
  id: string;
  name: string;
  url: string;
  priceSats: number;
  priceUsd?: number | null;
  latencyMs: number | null;
  httpMethod: string;
  score: number;
  fallback: boolean;
  // routes this service is currently degraded on; the route ladder skips
  // them. A '*' row (v1 migration shape) drops the candidate entirely.
  degradedRoutes: string[];
  // the catalog price is below the settlement floor. Not an exclusion: catalog
  // prices are stale probe-time snapshots and are anti-correlated with the live
  // quote on some providers (llm402.ai advertises 357 and quotes 172; advertises
  // 177 and quotes 343). The floor is enforced against the firm quote instead.
  belowCatalogFloor: boolean;
  protocol?: string;
  rails?: string[];
  paymentNetwork?: string | null;
  paymentAsset?: string | null;
  mppIntent?: string | null;
  authorityScore?: number;
  deliveryRate?: number | null;
  deliveryVerified?: boolean;
  capabilities?: string[];
  supplyTier?: string | null;
  resaleTier?: string | null;
  privacyTier?: PrivacyTier | null;
  wrapperSlug?: string | null;
  inputSchema?: Record<string, unknown> | null;
  fallbacks?: Candidate[];
}

interface LiveServiceRow {
  id: string;
  name?: string;
  description?: string;
  url?: string;
  price_sats?: number | null;
  lnget_compatible?: number | null;
  latency_p50_ms?: number | null;
  http_method?: string | null;
  category?: string | null;
  capabilities?: string | null;
  supply_tier?: string | null;
  resale_tier?: string | null;
  privacy_tier?: string | null;
  wrapper_slug?: string | null;
  input_schema?: unknown;
}

interface V2CandidateRow {
  id?: string;
  name?: string;
  url?: string;
  protocol?: string;
  rails?: unknown;
  capabilities?: unknown;
  supply_tier?: string | null;
  resale_tier?: string | null;
  privacy_tier?: string | null;
  wrapper_slug?: string | null;
  input_schema?: unknown;
  health_status?: string;
  http_method?: string | null;
  price_usd?: number | null;
  price_sats?: number | null;
  payment_network?: string | null;
  payment_asset?: string | null;
  mpp_intent?: string | null;
  latency_p50_ms?: number | null;
  lnget_compatible?: boolean | number | null;
  authority_score?: number | null;
  delivery_verified?: boolean | null;
  delivery_rate?: number | null;
  fallbacks?: unknown;
  hops?: number;
  priority?: number;
}

export interface FetchCandidatesOptions {
  capability: string;
  maxPriceUsd: number;
  minSats: number;
  btcUsd: number;
  fetchImpl?: typeof fetch;
  apiBase?: string;
  // URLs proven to deliver end-to-end by hand; they bypass ONLY the
  // lnget_compatible filter and rank after every compatible candidate.
  provenFallbacks?: string[];
  // the configured route names; a candidate degraded on all of them (or on
  // '*') is dropped here instead of wasting a dead-candidate slot.
  routeNames?: string[];
  // Optional rail/protocol allow-list applied locally to v2 results.
  protocols?: string[];
  // Per-request timeout for v2 discovery endpoints before degrading to /services.
  v2TimeoutMs?: number;
  // Optional clock override (epoch ms) for deterministic degraded_candidates TTL checks.
  nowMs?: number;
  // Optional privacy_tier ceiling forwarded to 402index and enforced fail-closed locally.
  privacyTier?: PrivacyTier | null;
  // Optional bounded result limit (e.g. limit=1 for unfiltered existence checks).
  limit?: number;
}

function isCandidatePrivacyTierAllowed(
  required: PrivacyTier | null | undefined,
  candidateTier: PrivacyTier | null | undefined
): boolean {
  if (!required) return true;
  if (!candidateTier) return false;
  return PRIVACY_TIER_RANK[candidateTier] <= PRIVACY_TIER_RANK[required];
}

// Matches src/graph/rank.js:normalizeCapabilitySlug (returns '' instead of null).
export function toCapabilitySlug(capability: string): string {
  if (typeof capability !== 'string') return '';
  const trimmed = capability.trim().toLowerCase();
  if (!trimmed || trimmed === 'uncategorized') return '';

  let slug = trimmed.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!slug || slug === 'uncategorized') return '';

  if (slug.length > MAX_CAPABILITY_SLUG_LENGTH) {
    slug = slug.slice(0, MAX_CAPABILITY_SLUG_LENGTH).replace(/-+$/g, '');
  }
  return slug || '';
}

export function resolveApiBases(apiBase: string): { v1Base: string; v2Base: string } {
  const cleaned = apiBase.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new Error(`Invalid index API base URL: "${apiBase}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Index API base URL must use http: or https: (got "${parsed.protocol}")`);
  }
  if (cleaned.endsWith('/api/v1')) {
    const root = cleaned.slice(0, -'/api/v1'.length);
    return { v1Base: `${root}/api/v1`, v2Base: `${root}/api/v2` };
  }
  if (cleaned.endsWith('/api/v2')) {
    const root = cleaned.slice(0, -'/api/v2'.length);
    return { v1Base: `${root}/api/v1`, v2Base: `${root}/api/v2` };
  }
  if (cleaned.endsWith('/api')) {
    return { v1Base: `${cleaned}/v1`, v2Base: `${cleaned}/v2` };
  }
  return { v1Base: `${cleaned}/api/v1`, v2Base: `${cleaned}/api/v2` };
}

function normalizeRails(row: { rails?: unknown; protocol?: unknown }): string[] {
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

function normalizeLngetCompatible(val: unknown): boolean | null {
  if (val === true || val === 1) return true;
  if (val === false || val === 0) return false;
  return null;
}

function normalizeCandidateCapabilities(raw: unknown): string[] {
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

function normalizeSupplyTier(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function parseCandidateInputSchema(raw: unknown): Record<string, unknown> | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || Buffer.byteLength(trimmed, 'utf8') > MAX_INPUT_SCHEMA_BYTES) return null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    try {
      return Buffer.byteLength(JSON.stringify(raw), 'utf8') <= MAX_INPUT_SCHEMA_BYTES
        ? (raw as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return null;
}

function loadDegradedByService(routerDb: Database, nowMs?: number): Map<string, Set<string>> {
  const degradedBy = new Map<string, Set<string>>();
  const nowUtc = formatSqliteUtc(
    typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now()
  );
  for (const r of routerDb
    .prepare(
      `SELECT service_id, route FROM degraded_candidates
       WHERE (expires_at IS NOT NULL AND expires_at > ?)
          OR (expires_at IS NULL AND datetime(degraded_at, '+5 minutes') > ?)`
    )
    .all(nowUtc, nowUtc) as {
    service_id: string;
    route: string;
  }[]) {
    (degradedBy.get(r.service_id) ?? degradedBy.set(r.service_id, new Set()).get(r.service_id)!).add(r.route);
  }
  return degradedBy;
}

function isFullyDegraded(
  degradedRoutes: Set<string> | undefined,
  routeNames?: string[],
  isResellerTier = false
): boolean {
  if (!degradedRoutes) return false;
  if (degradedRoutes.has('*')) return true;
  if (!routeNames || routeNames.length === 0) return false;
  const applicable = isResellerTier
    ? routeNames.filter((name) => name === 'saas-reseller')
    : routeNames.filter((name) => name !== 'saas-reseller');
  if (applicable.length === 0) return false;
  return applicable.every((name) => degradedRoutes.has(name));
}

export function isLocusProxyHost(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === 'paywithlocus.com' || host.endsWith('.paywithlocus.com');
  } catch {
    return false;
  }
}

function isExemptFromL402Floor(
  routeNames: string[] | undefined,
  lowerRails: string[],
  resaleTier: string | null
): boolean {
  if (!routeNames || routeNames.length === 0) return false;
  const configured = new Set(routeNames);
  if ((resaleTier === 'zero_cogs_public' || resaleTier === 'commercial_wholesale') && configured.has('saas-reseller')) {
    return true;
  }
  const hasDirectX402 = configured.has('direct-x402');
  const hasDirectMpp = configured.has('direct-mpp');
  if (hasDirectX402 && lowerRails.some((r) => r === 'x402' || r === 'both')) {
    return true;
  }
  if (hasDirectMpp && lowerRails.some((r) => r === 'mpp')) {
    return true;
  }
  return false;
}

export interface WaveASettleabilityInput {
  resaleTier?: string | null;
  protocol?: string | null;
  rails?: readonly string[] | null;
  paymentNetwork?: string | null;
  paymentAsset?: string | null;
  mppIntent?: string | null;
}

const WAVE_A_MPP_TEMPO_NETWORKS = new Set(['tempo', 'eip155:4217']);
const WAVE_A_MPP_TEMPO_ASSETS = new Set([
  'usdc',
  'usdc.e',
  '0x20c000000000000000000000b9537d11c60e8b50'
]);
const WAVE_A_X402_BASE_NETWORKS = new Set(['base', 'eip155:8453']);
const WAVE_A_X402_BASE_ASSETS = new Set([
  'usdc',
  'usd coin',
  '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
]);

function normalizeOptionalString(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeLowerOptionalString(raw: unknown): string | null {
  const s = normalizeOptionalString(raw);
  return s ? s.toLowerCase() : null;
}

/**
 * Pure Wave-A settleability filter.
 * Keeps reseller tiers, unannotated candidates (no protocol/rails or null network/asset/intent),
 * and candidates with at least one rail settleable under Wave A:
 *   - l402: always settleable
 *   - mpp: intent null/charge, network null/tempo/eip155:4217, asset null/usdc/usdc.e/Tempo USDC.e address
 *   - x402: network null/base/eip155:8453, asset null/usdc/'usd coin'/Base USDC address
 */
export function isWaveASettleableCandidate(candidate: WaveASettleabilityInput): boolean {
  const tier = normalizeLowerOptionalString(candidate.resaleTier);
  if (tier === 'zero_cogs_public' || tier === 'commercial_wholesale') {
    return true;
  }

  const rails: string[] = [];
  if (Array.isArray(candidate.rails) && candidate.rails.length > 0) {
    for (const r of candidate.rails) {
      const lower = normalizeLowerOptionalString(r);
      if (!lower) continue;
      if (lower === 'both') {
        rails.push('l402', 'x402');
      } else {
        rails.push(lower);
      }
    }
  }
  if (rails.length === 0) {
    const proto = normalizeLowerOptionalString(candidate.protocol);
    if (proto === 'both') {
      rails.push('l402', 'x402');
    } else if (proto) {
      rails.push(proto);
    }
  }

  if (rails.length === 0) return true;

  const network = normalizeLowerOptionalString(candidate.paymentNetwork);
  const asset = normalizeLowerOptionalString(candidate.paymentAsset);
  const mppIntent = normalizeLowerOptionalString(candidate.mppIntent);

  for (const rail of rails) {
    if (rail === 'l402') return true;
    if (rail === 'mpp') {
      const intentOk = mppIntent === null || mppIntent === 'charge';
      const networkOk = network === null || WAVE_A_MPP_TEMPO_NETWORKS.has(network);
      const assetOk = asset === null || WAVE_A_MPP_TEMPO_ASSETS.has(asset);
      if (intentOk && networkOk && assetOk) return true;
    } else if (rail === 'x402') {
      const networkOk = network === null || WAVE_A_X402_BASE_NETWORKS.has(network);
      const assetOk = asset === null || WAVE_A_X402_BASE_ASSETS.has(asset);
      if (networkOk && assetOk) return true;
    }
  }

  return false;
}

export interface WaveACatalogRow {
  resale_tier?: unknown;
  protocol?: unknown;
  rails?: unknown;
  payment_network?: unknown;
  payment_asset?: unknown;
  mpp_intent?: unknown;
}

export function isWaveASettleableCatalogRow(row: WaveACatalogRow): boolean {
  return isWaveASettleableCandidate({
    resaleTier: normalizeSupplyTier(row.resale_tier),
    protocol: normalizeOptionalString(row.protocol),
    rails: normalizeRails(row),
    paymentNetwork: normalizeOptionalString(row.payment_network),
    paymentAsset: normalizeOptionalString(row.payment_asset),
    mppIntent: normalizeOptionalString(row.mpp_intent)
  });
}

function buildV2Candidate(
  row: V2CandidateRow,
  degradedBy: Map<string, Set<string>>,
  opts: FetchCandidatesOptions,
  fallbacks: Set<string>,
  wantedProtocols: Set<string> | null
): Candidate | null {
  if (!row || typeof row !== 'object' || typeof row.id !== 'string' || !row.id || typeof row.url !== 'string' || !row.url) {
    return null;
  }
  if (row.health_status !== 'healthy') return null;

  const privacyTier = normalizePrivacyTier(row.privacy_tier);
  if (!isCandidatePrivacyTierAllowed(opts.privacyTier, privacyTier)) return null;

  const resaleTier = normalizeSupplyTier(row.resale_tier);
  const isResellerTier = resaleTier === 'zero_cogs_public' || resaleTier === 'commercial_wholesale';
  const hasResellerRoute = Boolean(opts.routeNames?.includes('saas-reseller'));
  const rails = normalizeRails(row);
  if (wantedProtocols && wantedProtocols.size > 0) {
    const allowViaReseller = isResellerTier && hasResellerRoute;
    if (!allowViaReseller && !rails.some((r) => wantedProtocols.has(r.toLowerCase()))) return null;
  }

  const paymentNetwork = normalizeOptionalString(row.payment_network);
  const paymentAsset = normalizeOptionalString(row.payment_asset);
  const mppIntent = normalizeOptionalString(row.mpp_intent);
  if (
    !isWaveASettleableCandidate({
      resaleTier,
      protocol: typeof row.protocol === 'string' ? row.protocol : null,
      rails,
      paymentNetwork,
      paymentAsset,
      mppIntent
    })
  ) {
    return null;
  }

  const wrapperSlug =
    typeof row.wrapper_slug === 'string' && row.wrapper_slug.trim().length > 0
      ? row.wrapper_slug.trim()
      : null;
  const isFallback = fallbacks.has(row.url);
  const deliveryVerified = row.delivery_verified === true;
  const lngetCompatible = normalizeLngetCompatible(row.lnget_compatible);
  const lowerRails = rails.map((r) => r.toLowerCase());
  const isL402Only = lowerRails.length > 0 && lowerRails.every((r) => r === 'l402');
  const requiresDirectL402Only =
    wantedProtocols !== null && wantedProtocols.size === 1 && wantedProtocols.has('l402');
  const needsLngetCheck =
    !isResellerTier &&
    (isL402Only || (requiresDirectL402Only && lowerRails.includes('l402')));
  if (needsLngetCheck && !isFallback && !deliveryVerified && lngetCompatible !== true) {
    return null;
  }

  const priceUsd = typeof row.price_usd === 'number' && Number.isFinite(row.price_usd) ? row.price_usd : null;
  const rawPriceSats = typeof row.price_sats === 'number' && Number.isFinite(row.price_sats) ? row.price_sats : null;

  if (priceUsd !== null && priceUsd > opts.maxPriceUsd) return null;
  if (
    rawPriceSats !== null &&
    rawPriceSats > 0 &&
    opts.btcUsd > 0 &&
    (rawPriceSats / 1e8) * opts.btcUsd > opts.maxPriceUsd
  ) {
    return null;
  }

  let priceSats: number;
  if (rawPriceSats !== null) {
    priceSats = rawPriceSats;
  } else if (priceUsd !== null && priceUsd > 0 && opts.btcUsd > 0) {
    priceSats = Math.round((priceUsd / opts.btcUsd) * 1e8);
  } else {
    priceSats = 0;
  }

  const degradedRoutes = degradedBy.get(row.id);
  if (isFullyDegraded(degradedRoutes, opts.routeNames, isResellerTier)) return null;

  const authorityScore =
    typeof row.authority_score === 'number' && Number.isFinite(row.authority_score)
      ? row.authority_score
      : undefined;
  const deliveryRate =
    typeof row.delivery_rate === 'number' && Number.isFinite(row.delivery_rate) ? row.delivery_rate : null;
  const latencyMs =
    typeof row.latency_p50_ms === 'number' && Number.isFinite(row.latency_p50_ms) ? row.latency_p50_ms : null;
  const httpMethod =
    typeof row.http_method === 'string' && row.http_method.trim().length > 0 ? row.http_method : 'GET';

  const belowCatalogFloor = isExemptFromL402Floor(opts.routeNames, lowerRails, resaleTier)
    ? false
    : priceSats < opts.minSats;

  return {
    id: row.id,
    name: row.name ?? row.url,
    url: row.url,
    priceSats,
    ...(priceUsd !== null ? { priceUsd } : {}),
    latencyMs,
    httpMethod,
    score: authorityScore ?? 0,
    fallback: isFallback,
    degradedRoutes: degradedRoutes ? [...degradedRoutes] : [],
    belowCatalogFloor,
    protocol: typeof row.protocol === 'string' ? row.protocol : undefined,
    rails,
    ...(paymentNetwork !== null ? { paymentNetwork } : {}),
    ...(paymentAsset !== null ? { paymentAsset } : {}),
    ...(mppIntent !== null ? { mppIntent } : {}),
    authorityScore,
    deliveryRate,
    deliveryVerified,
    capabilities: normalizeCandidateCapabilities(row.capabilities),
    supplyTier: normalizeSupplyTier(row.supply_tier),
    privacyTier,
    inputSchema: parseCandidateInputSchema(row.input_schema),
    ...(resaleTier ? { resaleTier } : {}),
    ...(wrapperSlug ? { wrapperSlug } : {})
  };
}

function buildPerPrimaryFallbacks(
  primaryRow: V2CandidateRow,
  degradedBy: Map<string, Set<string>>,
  opts: FetchCandidatesOptions,
  fallbacks: Set<string>,
  wantedProtocols: Set<string> | null
): Candidate[] {
  if (!Array.isArray(primaryRow.fallbacks) || primaryRow.fallbacks.length === 0) return [];
  const fbById = new Map<string, { candidate: Candidate; hops: number; priority: number; encounter: number }>();
  let encounter = 0;

  for (const rawFb of primaryRow.fallbacks) {
    if (!rawFb || typeof rawFb !== 'object') continue;
    const fb = rawFb as V2CandidateRow;
    if (typeof fb.id !== 'string' || !fb.id || fb.id === primaryRow.id) continue;
    if (!('http_method' in fb)) continue;

    const candidate = buildV2Candidate(fb, degradedBy, opts, fallbacks, wantedProtocols);
    if (!candidate) continue;

    const hops = typeof fb.hops === 'number' && Number.isFinite(fb.hops) ? fb.hops : Number.MAX_SAFE_INTEGER;
    const priority =
      typeof fb.priority === 'number' && Number.isFinite(fb.priority) ? fb.priority : Number.MAX_SAFE_INTEGER;
    const existing = fbById.get(fb.id);
    if (!existing || hops < existing.hops || (hops === existing.hops && priority < existing.priority)) {
      fbById.set(fb.id, { candidate, hops, priority, encounter: existing ? existing.encounter : encounter });
    }
    encounter += 1;
  }

  return [...fbById.values()]
    .sort((a, b) => a.hops - b.hops || a.priority - b.priority || a.encounter - b.encounter)
    .map((entry) => entry.candidate);
}

function filterAndRankV2Rows(
  items: { row: V2CandidateRow; isHopFallback: boolean }[],
  degradedBy: Map<string, Set<string>>,
  opts: FetchCandidatesOptions,
  attachPrimaryFallbacks = false
): Candidate[] {
  const fallbacks = new Set(opts.provenFallbacks ?? []);
  const wantedProtocols =
    opts.protocols && opts.protocols.length > 0
      ? new Set(opts.protocols.map((p) => p.trim().toLowerCase()).filter(Boolean))
      : null;

  const ranked: {
    candidate: Candidate;
    isHopFallback: boolean;
    isLocusProxy: boolean;
    orderIndex: number;
  }[] = [];

  for (let i = 0; i < items.length; i++) {
    const { row, isHopFallback } = items[i];
    const candidate = buildV2Candidate(row, degradedBy, opts, fallbacks, wantedProtocols);
    if (!candidate) continue;

    if (attachPrimaryFallbacks && !isHopFallback) {
      const perPrimaryFbs = buildPerPrimaryFallbacks(row, degradedBy, opts, fallbacks, wantedProtocols);
      if (perPrimaryFbs.length > 0) {
        candidate.fallbacks = perPrimaryFbs;
      }
    }

    ranked.push({
      candidate,
      isHopFallback,
      isLocusProxy: isLocusProxyHost(candidate.url),
      orderIndex: i
    });
  }

  // Preserve server outcome-ranked order: provenFallbacks last, primaries ahead of hop-only fallbacks,
  // above-floor candidates ahead of belowCatalogFloor (< minSats) rows so sub-cent/unpriced entries
  // cannot exhaust MAX_DEAD_CANDIDATES, direct hosts ahead of *.paywithlocus.com proxy hosts,
  // then original server order index ASC. Never re-sort by raw authorityScore DESC.
  ranked.sort(
    (a, b) =>
      Number(a.candidate.fallback) - Number(b.candidate.fallback) ||
      Number(a.isHopFallback) - Number(b.isHopFallback) ||
      Number(a.candidate.belowCatalogFloor) - Number(b.candidate.belowCatalogFloor) ||
      Number(a.isLocusProxy) - Number(b.isLocusProxy) ||
      a.orderIndex - b.orderIndex
  );

  return ranked.map((entry) => entry.candidate);
}

function flattenCapabilityRoutes(routes: V2CandidateRow[]): { row: V2CandidateRow; isHopFallback: boolean }[] {
  const primaries: { row: V2CandidateRow; isHopFallback: boolean }[] = [];
  const primaryIds = new Set<string>();

  for (const route of routes) {
    if (!route || typeof route !== 'object' || typeof route.id !== 'string' || !route.id) continue;
    if (primaryIds.has(route.id)) continue;
    primaryIds.add(route.id);
    primaries.push({ row: route, isHopFallback: false });
  }

  const fbById = new Map<string, { row: V2CandidateRow; hops: number; priority: number; encounter: number }>();
  let encounter = 0;

  for (const { row: route } of primaries) {
    if (!Array.isArray(route.fallbacks)) continue;
    for (const rawFb of route.fallbacks) {
      if (!rawFb || typeof rawFb !== 'object') continue;
      const fb = rawFb as V2CandidateRow;
      if (typeof fb.id !== 'string' || !fb.id) continue;
      if (primaryIds.has(fb.id)) continue;
      // Protect against pre-rollout 402index servers whose FallbackCandidate omits http_method.
      if (!('http_method' in fb)) continue;

      const hops = typeof fb.hops === 'number' && Number.isFinite(fb.hops) ? fb.hops : Number.MAX_SAFE_INTEGER;
      const priority =
        typeof fb.priority === 'number' && Number.isFinite(fb.priority) ? fb.priority : Number.MAX_SAFE_INTEGER;
      const existing = fbById.get(fb.id);
      if (!existing || hops < existing.hops || (hops === existing.hops && priority < existing.priority)) {
        fbById.set(fb.id, { row: fb, hops, priority, encounter: existing ? existing.encounter : encounter });
      }
      encounter += 1;
    }
  }

  const sortedFallbacks = [...fbById.values()]
    .sort((a, b) => a.hops - b.hops || a.priority - b.priority || a.encounter - b.encounter)
    .map((entry) => ({ row: entry.row, isHopFallback: true }));

  return [...primaries, ...sortedFallbacks];
}

async function fetchV2Json(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false }> {
  let pathLabel = url;
  try {
    pathLabel = new URL(url).pathname;
  } catch {
    // keep raw label if unparseable
  }
  try {
    const res = await fetchImpl(url, {
      headers: buildAnonymizedUpstreamHeaders({
        headers: { Accept: 'application/json' },
        userAgent: UNIFORM_ROUTER_USER_AGENT
      }),
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) {
      console.warn(`[quote] v2 discovery ${pathLabel} returned HTTP ${res.status}; falling back`);
      return { ok: false };
    }
    const body: unknown = await res.json();
    if (!body || typeof body !== 'object') {
      console.warn(`[quote] v2 discovery ${pathLabel} returned non-object JSON; falling back`);
      return { ok: false };
    }
    return { ok: true, body: body as Record<string, unknown> };
  } catch (err) {
    const reason = sanitizePrivacyErrorText(err instanceof Error ? err.message : String(err));
    console.warn(`[quote] v2 discovery ${pathLabel} failed (${reason}); falling back`);
    return { ok: false };
  }
}

async function fetchCandidatesLegacy(
  v1Base: string,
  degradedBy: Map<string, Set<string>>,
  fetchImpl: typeof fetch,
  opts: FetchCandidatesOptions
): Promise<Candidate[]> {
  const pageSize =
    typeof opts.limit === 'number' && Number.isInteger(opts.limit) && opts.limit > 0
      ? Math.min(opts.limit, PAGE_SIZE)
      : PAGE_SIZE;
  const privacyQuery = opts.privacyTier ? `&privacy_tier=${encodeURIComponent(opts.privacyTier)}` : '';
  const rows: LiveServiceRow[] = [];
  for (let offset = 0; ; offset += pageSize) {
    const url = `${v1Base}/services?protocol=L402&health=healthy&exclude_templates=true${privacyQuery}&limit=${pageSize}&offset=${offset}`;
    const res = await fetchImpl(url, {
      headers: buildAnonymizedUpstreamHeaders({
        headers: { Accept: 'application/json' },
        userAgent: UNIFORM_ROUTER_USER_AGENT
      })
    });
    if (!res.ok) throw new QuoteError('NO_CANDIDATES', `live index API returned ${res.status}`);
    const page = (await res.json()) as { services?: LiveServiceRow[] };
    const pageRows = page.services ?? [];
    rows.push(...pageRows);
    if (pageRows.length < pageSize || (opts.limit !== undefined && rows.length >= opts.limit)) break;
  }

  const terms = opts.capability.toLowerCase().split(/[-_\s]+/).filter(Boolean);
  const candidates: Candidate[] = [];
  const fallbacks = new Set(opts.provenFallbacks ?? []);
  for (const row of rows) {
    const priceSats = row.price_sats ?? 0;
    if (!row.url) continue;
    const privacyTier = normalizePrivacyTier(row.privacy_tier);
    if (!isCandidatePrivacyTierAllowed(opts.privacyTier, privacyTier)) continue;
    const isFallback = fallbacks.has(row.url);
    if (row.lnget_compatible !== 1 && !isFallback) continue;
    if ((priceSats / 1e8) * opts.btcUsd > opts.maxPriceUsd) continue;
    const degradedRoutes = degradedBy.get(row.id);
    const legacyResaleTier = normalizeSupplyTier(row.resale_tier);
    const legacyIsReseller = legacyResaleTier === 'zero_cogs_public' || legacyResaleTier === 'commercial_wholesale';
    if (isFullyDegraded(degradedRoutes, opts.routeNames, legacyIsReseller)) continue;
    const haystack = [row.name, row.description, row.category, row.capabilities, row.url]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    const score = terms.filter((t) => haystack.includes(t)).length;
    if (score === 0) continue;
    candidates.push({
      id: row.id,
      name: row.name ?? row.url,
      url: row.url,
      priceSats,
      latencyMs: row.latency_p50_ms ?? null,
      httpMethod: row.http_method ?? 'GET',
      score,
      fallback: isFallback,
      degradedRoutes: degradedRoutes ? [...degradedRoutes] : [],
      belowCatalogFloor: priceSats < opts.minSats,
      capabilities: normalizeCandidateCapabilities(row.capabilities),
      supplyTier: normalizeSupplyTier(row.supply_tier),
      privacyTier: normalizePrivacyTier(row.privacy_tier),
      inputSchema: parseCandidateInputSchema(row.input_schema),
      ...(normalizeSupplyTier(row.resale_tier) ? { resaleTier: normalizeSupplyTier(row.resale_tier) } : {}),
      ...(typeof row.wrapper_slug === 'string' && row.wrapper_slug.trim().length > 0
        ? { wrapperSlug: row.wrapper_slug.trim() }
        : {})
    });
  }
  candidates.sort(
    (a, b) =>
      Number(a.fallback) - Number(b.fallback) ||
      b.score - a.score ||
      Number(a.belowCatalogFloor) - Number(b.belowCatalogFloor) ||
      (a.latencyMs ?? 99999) - (b.latencyMs ?? 99999)
  );
  return candidates;
}

export async function fetchCandidates(
  routerDb: Database,
  opts: FetchCandidatesOptions
): Promise<Candidate[]> {
  if (!opts.capability || opts.capability.trim() === '') return [];

  const fetchImpl = opts.fetchImpl ?? fetch;
  const { v1Base, v2Base } = resolveApiBases(opts.apiBase ?? INDEX_API);
  const v2TimeoutMs =
    typeof opts.v2TimeoutMs === 'number' && Number.isFinite(opts.v2TimeoutMs) && opts.v2TimeoutMs > 0
      ? opts.v2TimeoutMs
      : DEFAULT_V2_TIMEOUT_MS;
  const degradedBy = loadDegradedByService(routerDb, opts.nowMs);

  const effectiveLimit =
    typeof opts.limit === 'number' && Number.isInteger(opts.limit) && opts.limit > 0
      ? Math.min(opts.limit, V2_LIMIT)
      : V2_LIMIT;
  const privacyQuery = opts.privacyTier ? `&privacy_tier=${encodeURIComponent(opts.privacyTier)}` : '';

  const slug = toCapabilitySlug(opts.capability);
  let shouldTryDiscover = slug === '';

  if (slug !== '') {
    const routesUrl = `${v1Base}/capabilities/${encodeURIComponent(slug)}/routes?limit=${effectiveLimit}${privacyQuery}`;
    const routesRes = await fetchV2Json(fetchImpl, routesUrl, v2TimeoutMs);
    if (routesRes.ok && Array.isArray(routesRes.body.routes)) {
      const flattened = flattenCapabilityRoutes(routesRes.body.routes as V2CandidateRow[]);
      const picks = filterAndRankV2Rows(flattened, degradedBy, opts, true);
      if (picks.length > 0) return picks;
      shouldTryDiscover = true;
    }
    // On any non-2xx, timeout, network error, invalid JSON, or malformed shape,
    // skip /v2/discover and fall back directly to legacy /api/v1/services.
  }

  if (shouldTryDiscover) {
    const discoverUrl = `${v2Base}/discover?q=${encodeURIComponent(opts.capability.trim())}&limit=${effectiveLimit}${privacyQuery}`;
    const discoverRes = await fetchV2Json(fetchImpl, discoverUrl, v2TimeoutMs);
    if (discoverRes.ok && Array.isArray(discoverRes.body.candidates)) {
      const items = (discoverRes.body.candidates as V2CandidateRow[]).map((row) => ({
        row,
        isHopFallback: false
      }));
      const picks = filterAndRankV2Rows(items, degradedBy, opts, false);
      if (picks.length > 0) {
        // Attach up to 2 subsequent distinct-service_id healthy candidates as sibling fallbacks
        const snapshot = picks.map((c) => ({ ...c }));
        for (let i = 0; i < picks.length; i++) {
          const seen = new Set<string>([picks[i].id]);
          const siblings: Candidate[] = [];
          for (let j = i + 1; j < snapshot.length && siblings.length < 2; j++) {
            if (seen.has(snapshot[j].id)) continue;
            seen.add(snapshot[j].id);
            siblings.push(snapshot[j]);
          }
          if (siblings.length > 0) {
            picks[i].fallbacks = siblings;
          }
        }
        return picks;
      }
    }
  }

  return fetchCandidatesLegacy(v1Base, degradedBy, fetchImpl, opts);
}

export function wrapForGateway(upstreamUrl: string): string {
  return GATEWAY + encodeURIComponent(upstreamUrl);
}

export interface Quote {
  wrappedUrl: string;
  token: string;
  invoice: string;
  amountSats: number;
  priceUsd: number | null;
}

export async function fetchQuote(
  upstreamUrl: string,
  opts: {
    method?: string;
    body?: string;
    headers?: Record<string, string>;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    resolveDns?: ResolveDnsFn;
  } = {}
): Promise<Quote> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const wrappedUrl = wrapForGateway(upstreamUrl);
  await assertSafeUpstreamUrl(upstreamUrl, { resolveDns: opts.resolveDns });
  await assertSafeUpstreamUrl(wrappedUrl, { resolveDns: opts.resolveDns });
  const headers: Record<string, string> = {};
  if (opts.headers) {
    for (const [k, v] of Object.entries(opts.headers)) {
      if (typeof v !== 'string') continue;
      const lower = k.toLowerCase();
      if (lower === 'authorization' || lower === 'idempotency-key') continue;
      if (opts.body && lower === 'content-type') continue;
      headers[k] = v;
    }
  }
  if (opts.body) {
    headers['content-type'] = 'application/json';
  }
  const { res } = await fetchWithSafeRedirects(wrappedUrl, {
    method: opts.method ?? 'GET',
    ...(opts.body ? { body: opts.body } : {}),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? { timeoutMs: opts.timeoutMs }
      : {}),
    fetchImpl,
    resolveDns: opts.resolveDns,
    maxRedirects: 0,
    blockCrossOriginRedirects: true
  });
  if (res.status !== 402) {
    await cancelBodyQuietly(res);
    throw new QuoteError('NO_CHALLENGE', `expected 402 from gateway, got ${res.status}`);
  }
  const www = res.headers.get('www-authenticate') ?? '';
  const token = /token="([^"]+)"/.exec(www)?.[1];
  const invoice = /invoice="([^"]+)"/.exec(www)?.[1];
  let body: { amountSats?: number; priceUsd?: number } = {};
  try {
    body = (await res.json()) as typeof body;
  } catch {
    // header-only challenge; amountSats check below rejects it
  }
  if (!www.startsWith('L402') || !token || !invoice || typeof body.amountSats !== 'number') {
    throw new QuoteError('INVALID_CHALLENGE', `unparseable 402 challenge from gateway (header: ${www.slice(0, 40)}…)`);
  }
  return { wrappedUrl, token, invoice, amountSats: body.amountSats, priceUsd: body.priceUsd ?? null };
}
