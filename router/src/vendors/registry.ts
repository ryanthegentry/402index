import type { z } from 'zod';
import { canonicalJson } from '../receipts.js';
import {
  MAX_ALLOWED_REDIRECTS,
  VendorError,
  validateBaseUrl,
  validateInternalBaseUrl,
  type VendorErrorCode
} from './safe-fetch.js';

export { VendorError, type VendorErrorCode };

// Exact 30-slug parity copy of root src/ops/decide.js CANONICAL_CAPABILITIES
// (kept local to router/src/ so router/ builds in isolation under router/Dockerfile).
export const CANONICAL_CAPABILITIES = Object.freeze([
  'web-search',
  'web-scraping',
  'cloud-browser',
  'financial-filings',
  'onchain-data',
  'agent-email',
  'voice-speech',
  'media-gen',
  'code-sandbox',
  'enrichment',
  'doc-parse',
  'compliance-kyb',
  'ai-inference',
  'finance-pricing',
  'data-api',
  'utilities',
  'weather-geo',
  'protocol-tooling',
  'token-security',
  'compliance-payments',
  'domain-intel',
  'fact-verification',
  'web-seo-audit',
  'ai-security',
  'compliance-sanctions',
  'social-news',
  'web-monitoring',
  'text-nlp',
  'sms-phone',
  'prediction-markets'
] as const);

export type CanonicalCapability = (typeof CANONICAL_CAPABILITIES)[number];

const CANONICAL_CAPABILITY_SET = new Set<string>(CANONICAL_CAPABILITIES);
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ALLOWED_HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE']);
export const VENDOR_KEY_ENV_RE = /^VENDOR_KEY_[A-Z0-9_]+$/;
const RFC7230_HEADER_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const QUERY_PARAM_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const CONTROL_CHAR_RE = /[\r\n\u0000-\u001F\u007F]/;
const FORBIDDEN_WHOLESALE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
  'cookie'
]);

export type ResaleTier = 'zero_cogs_public' | 'commercial_wholesale';
export type PrivacyTier = 'green' | 'yellow' | 'red';

const PRIVACY_TIER_SET = new Set<string>(['green', 'yellow', 'red']);

export function normalizePrivacyTier(raw: unknown): PrivacyTier | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return PRIVACY_TIER_SET.has(trimmed) ? (trimmed as PrivacyTier) : null;
}

/**
 * Enforces runtime privacy_tier isolation for zero-PII accounts (`stripe_customer_id IS NULL`).
 * Zero-PII accounts block `'yellow'` and `'red'` candidates while permitting `'green'` and untagged `null`.
 * Accounts with a non-empty `stripe_customer_id` permit all tiers.
 */
export function isPrivacyTierAllowed(
  isZeroPiiAccount: boolean,
  candidatePrivacyTier: PrivacyTier | string | null | undefined
): boolean {
  if (!isZeroPiiAccount) return true;
  const normalized = normalizePrivacyTier(candidatePrivacyTier);
  return normalized !== 'yellow' && normalized !== 'red';
}

export interface OAuth2ClientCredentialsConfig {
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  safetyMarginMs?: number;
}

export type WholesaleAuthConfig =
  | { mode?: 'header'; envVar: string; headerName: string; scheme?: string }
  | { mode: 'basic_pair'; envVar: string }
  | { mode: 'split_headers'; envVar: string; headerNames: readonly [string, string] }
  | { mode: 'query_param'; envVar: string; paramName: string }
  | { mode: 'goplus_token'; envVar: string; tokenUrl: string; safetyMarginMs?: number };

export function splitPairSecret(raw: string | undefined): [string, string] | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;
  const idx = trimmed.indexOf(':');
  if (idx <= 0 || idx >= trimmed.length - 1) return null;
  const left = trimmed.slice(0, idx);
  const right = trimmed.slice(idx + 1);
  if (left.trim().length === 0 || right.trim().length === 0) return null;
  return [left, right];
}

export function isWholesaleKeyValidForAuth(
  auth: WholesaleAuthConfig,
  rawKey: string | undefined
): boolean {
  if (typeof rawKey !== 'string') return false;
  const trimmed = rawKey.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return false;
  const mode = auth.mode ?? 'header';
  if (mode === 'basic_pair' || mode === 'split_headers') {
    return splitPairSecret(trimmed) !== null;
  }
  if (mode === 'goplus_token' && trimmed.includes(':')) {
    return splitPairSecret(trimmed) !== null;
  }
  return true;
}

export function vendorKeyEnvName(slug: string): string {
  if (typeof slug !== 'string' || !SLUG_RE.test(slug.trim())) {
    throw new VendorError('VALIDATION_ERROR', 'Wrapper slug must be lowercase kebab-case');
  }
  return `VENDOR_KEY_${slug.trim().toUpperCase().replace(/-/g, '_')}`;
}

export const DEFAULT_CACHE_MAX_ENTRIES = 1_000;
export const DEFAULT_CACHE_MAX_TOTAL_BYTES = 32 * 1024 * 1024; // 32 MiB
export const DEFAULT_RATE_LIMIT_MAX_WAIT_MS = 5_000;
export const DEFAULT_RATE_LIMIT_MAX_QUEUE_DEPTH = 16;

export interface WrapperRateLimitConfig {
  requestsPerSecond: number;
  burst?: number;
  minIntervalMs?: number;
  maxWaitMs?: number;
  maxQueueDepth?: number;
  maxConcurrency?: number;
  bucketKey?: string;
}

export interface BuiltUpstreamRequest {
  url: string;
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  headers?: Record<string, string>;
  body?: string;
}

export interface ParsedUpstreamResponseMeta {
  status: number;
  headers: Headers;
  url: string;
  bodyBytes?: Buffer;
}

export interface PrepareFetchContext {
  tenantHmac?: string;
}

export interface AsyncPollConfig {
  extractJobId: (response: ParsedUpstreamResponseMeta, bodyText: string) => string;
  buildPollPath: (jobId: string) => string;
  isComplete: (response: ParsedUpstreamResponseMeta, bodyText: string) => boolean;
  pollIntervalMs?: number;
  maxPolls?: number;
}

export interface WrapperDatasetCacheConfig<TParams = unknown, TResult = unknown> {
  ttlMs: number;
  parseDataset: (response: ParsedUpstreamResponseMeta, bodyText: string) => unknown;
  queryDataset: (dataset: unknown, params: TParams) => TResult;
}

export interface CallerUrlPreflightConfig {
  maxBytes: number;
  timeoutMs?: number;
  maxRedirects?: number;
  allowCrossOriginRedirects?: boolean;
}

export interface SecondaryFallbackRequest {
  url: string;
  headers?: Record<string, string>;
}

export interface SecondaryFallbackConfig<TParams = unknown, TCached = unknown> {
  allowedBaseUrls: readonly string[];
  rateLimit: WrapperRateLimitConfig;
  timeoutMs?: number;
  maxBytes?: number;
  degradedCacheTtlMs?: number;
  shouldFallback: (primary: TCached, params?: TParams) => boolean;
  buildRequest: (params?: TParams, primary?: TCached) => SecondaryFallbackRequest;
  mergeResponse: (
    primary: TCached,
    response: ParsedUpstreamResponseMeta,
    bodyText: string,
    params?: TParams
  ) => TCached;
}

export interface PostParseRedirectRequest {
  url: string;
  headers?: Record<string, string>;
}

export interface PostParseRedirectOutcome {
  url: string;
  status: number;
  location: string | null;
}

export interface PostParseRedirectsConfig<TParams = unknown, TCached = unknown> {
  allowedBaseUrls: readonly string[];
  rateLimit: WrapperRateLimitConfig;
  maxUrls?: number;
  maxConcurrency?: number;
  perRequestTimeoutMs?: number;
  totalBudgetMs?: number;
  degradedCacheTtlMs?: number;
  shouldRun: (primary: TCached, params?: TParams) => boolean;
  extractRequests: (primary: TCached, params?: TParams) => readonly PostParseRedirectRequest[];
  shouldShortCircuit?: (outcome: PostParseRedirectOutcome) => boolean;
  applyResults: (
    primary: TCached,
    outcomes: ReadonlyMap<string, PostParseRedirectOutcome>,
    params?: TParams
  ) => { result: TCached; degraded?: boolean };
}

export interface VendorWrapperSpec<TParams = unknown, TResult = unknown, TCached = TResult> {
  slug: string;
  name: string;
  provider?: string;
  description?: string;
  capability: CanonicalCapability;
  upstreamBaseUrl: string;
  allowedBaseUrls?: readonly string[];
  allowPrivateBaseUrl?: boolean;
  callerUrlFields?: readonly string[];
  callerUrlPreflight?: CallerUrlPreflightConfig;
  httpMethod: 'GET' | 'POST' | 'PUT' | 'DELETE';
  paramsSchema: z.ZodType<TParams>;
  inputSchema: Record<string, unknown>;
  priceUsd: number;
  cogsUsd: number;
  resaleTier: ResaleTier;
  privacyTier?: PrivacyTier;
  binaryResponse?: boolean;
  oauth2ClientCredentials?: OAuth2ClientCredentialsConfig;
  wholesaleAuth?: WholesaleAuthConfig;
  asyncPoll?: AsyncPollConfig;
  rateLimit: WrapperRateLimitConfig;
  cacheTtlMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  allowCrossOriginRedirects?: boolean;
  acceptedStatuses?: number[];
  timeoutMs?: number;
  buildRequest: (params: TParams) => BuiltUpstreamRequest;
  prepareFetch?: (
    req: BuiltUpstreamRequest,
    params?: TParams,
    ctx?: PrepareFetchContext
  ) => BuiltUpstreamRequest;
  parseResponse: (response: ParsedUpstreamResponseMeta, bodyText: string, params?: TParams) => TCached;
  shouldCache?: (cached: TCached) => boolean;
  postProcess?: (cached: TCached, params: TParams) => TResult;
  datasetCache?: WrapperDatasetCacheConfig<TParams, TResult>;
  secondaryFallback?: SecondaryFallbackConfig<TParams, TCached>;
  postParseRedirects?: PostParseRedirectsConfig<TParams, TCached>;
}

export type ZeroCogsWrapperSpec<TParams = unknown, TResult = unknown, TCached = TResult> =
  VendorWrapperSpec<TParams, TResult, TCached> & {
    cogsUsd: 0;
    resaleTier: 'zero_cogs_public';
  };

export interface VendorRegistry {
  register<TParams, TResult, TCached = TResult>(
    spec: VendorWrapperSpec<TParams, TResult, TCached>
  ): void;
  get(slug: string): VendorWrapperSpec | undefined;
  list(): VendorWrapperSpec[];
  findByCapability(capability: string): VendorWrapperSpec[];
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function validateRateLimitConfig(slug: string, fieldName: string, raw: unknown): void {
  if (!isPlainObject(raw)) {
    throw new VendorError('VALIDATION_ERROR', `Wrapper "${slug}": ${fieldName} must be an object`);
  }
  const rl = raw as Record<string, unknown>;
  if (
    typeof rl.requestsPerSecond !== 'number' ||
    !Number.isFinite(rl.requestsPerSecond) ||
    rl.requestsPerSecond <= 0
  ) {
    throw new VendorError(
      'VALIDATION_ERROR',
      `Wrapper "${slug}": ${fieldName}.requestsPerSecond must be a positive finite number`
    );
  }
  if (rl.burst !== undefined && (typeof rl.burst !== 'number' || !Number.isFinite(rl.burst) || rl.burst <= 0)) {
    throw new VendorError('VALIDATION_ERROR', `Wrapper "${slug}": ${fieldName}.burst must be positive`);
  }
  if (
    rl.minIntervalMs !== undefined &&
    (typeof rl.minIntervalMs !== 'number' || !Number.isFinite(rl.minIntervalMs) || rl.minIntervalMs < 0)
  ) {
    throw new VendorError('VALIDATION_ERROR', `Wrapper "${slug}": ${fieldName}.minIntervalMs must be >= 0`);
  }
  if (
    rl.maxWaitMs !== undefined &&
    (typeof rl.maxWaitMs !== 'number' || !Number.isFinite(rl.maxWaitMs) || rl.maxWaitMs < 0)
  ) {
    throw new VendorError('VALIDATION_ERROR', `Wrapper "${slug}": ${fieldName}.maxWaitMs must be >= 0`);
  }
  if (
    rl.maxQueueDepth !== undefined &&
    (typeof rl.maxQueueDepth !== 'number' || !Number.isInteger(rl.maxQueueDepth) || rl.maxQueueDepth < 0)
  ) {
    throw new VendorError(
      'VALIDATION_ERROR',
      `Wrapper "${slug}": ${fieldName}.maxQueueDepth must be a non-negative integer`
    );
  }
  if (
    rl.maxConcurrency !== undefined &&
    (typeof rl.maxConcurrency !== 'number' || !Number.isInteger(rl.maxConcurrency) || rl.maxConcurrency < 1)
  ) {
    throw new VendorError(
      'VALIDATION_ERROR',
      `Wrapper "${slug}": ${fieldName}.maxConcurrency must be a positive integer`
    );
  }
  if (rl.bucketKey !== undefined && (typeof rl.bucketKey !== 'string' || rl.bucketKey.trim().length === 0)) {
    throw new VendorError('VALIDATION_ERROR', `Wrapper "${slug}": ${fieldName}.bucketKey must be a non-empty string`);
  }
}

function validateWrapperSpec(spec: unknown): asserts spec is VendorWrapperSpec {
  if (!isPlainObject(spec)) {
    throw new VendorError('VALIDATION_ERROR', 'Wrapper spec must be a plain object');
  }
  const s = spec as Record<string, unknown>;

  if (
    typeof s.slug !== 'string' ||
    s.slug.length === 0 ||
    s.slug.length > 64 ||
    !SLUG_RE.test(s.slug)
  ) {
    throw new VendorError(
      'VALIDATION_ERROR',
      'Wrapper slug must be lowercase kebab-case and <= 64 chars'
    );
  }
  if (typeof s.name !== 'string' || s.name.trim().length === 0) {
    throw new VendorError('VALIDATION_ERROR', `Wrapper "${s.slug}": name must be a non-empty string`);
  }
  if (s.provider !== undefined && (typeof s.provider !== 'string' || s.provider.trim().length === 0)) {
    throw new VendorError(
      'VALIDATION_ERROR',
      `Wrapper "${s.slug}": provider must be a non-empty string when provided`
    );
  }
  if (typeof s.capability !== 'string' || !CANONICAL_CAPABILITY_SET.has(s.capability)) {
    throw new VendorError(
      'VALIDATION_ERROR',
      `Wrapper "${s.slug}": capability "${String(s.capability)}" is not in CANONICAL_CAPABILITIES`
    );
  }
  if (typeof s.httpMethod !== 'string' || !ALLOWED_HTTP_METHODS.has(s.httpMethod)) {
    throw new VendorError(
      'VALIDATION_ERROR',
      `Wrapper "${s.slug}": invalid httpMethod "${String(s.httpMethod)}"`
    );
  }
  if (typeof s.priceUsd !== 'number' || !Number.isFinite(s.priceUsd) || s.priceUsd <= 0) {
    throw new VendorError(
      'VALIDATION_ERROR',
      `Wrapper "${s.slug}": priceUsd must be a positive finite number`
    );
  }
  if (s.resaleTier !== 'zero_cogs_public' && s.resaleTier !== 'commercial_wholesale') {
    throw new VendorError(
      'VALIDATION_ERROR',
      `Wrapper "${s.slug}": resaleTier must be "zero_cogs_public" or "commercial_wholesale"`
    );
  }
  if (s.resaleTier === 'zero_cogs_public') {
    if (s.cogsUsd !== 0) {
      throw new VendorError('VALIDATION_ERROR', `Wrapper "${s.slug}": cogsUsd must be 0`);
    }
    if (s.wholesaleAuth !== undefined) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": wholesaleAuth is only permitted for commercial_wholesale wrappers`
      );
    }
  } else {
    if (
      typeof s.cogsUsd !== 'number' ||
      !Number.isFinite(s.cogsUsd) ||
      s.cogsUsd <= 0 ||
      s.cogsUsd > (s.priceUsd as number)
    ) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": commercial_wholesale cogsUsd must be > 0 and <= priceUsd`
      );
    }
    if (s.maxRedirects !== undefined && s.maxRedirects !== 0) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": commercial_wholesale maxRedirects must be 0`
      );
    }
    if (s.allowCrossOriginRedirects === true) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": commercial_wholesale allowCrossOriginRedirects must be false`
      );
    }
    if (!isPlainObject(s.wholesaleAuth)) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": commercial_wholesale requires wholesaleAuth config`
      );
    }
    const wa = s.wholesaleAuth as Record<string, unknown>;
    if (typeof wa.envVar !== 'string' || !VENDOR_KEY_ENV_RE.test(wa.envVar)) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": wholesaleAuth.envVar must match /^VENDOR_KEY_[A-Z0-9_]+$/`
      );
    }
    const authMode = wa.mode === undefined ? 'header' : wa.mode;
    if (authMode === 'header') {
      if (
        typeof wa.headerName !== 'string' ||
        !RFC7230_HEADER_TOKEN_RE.test(wa.headerName) ||
        FORBIDDEN_WHOLESALE_HEADERS.has(wa.headerName.toLowerCase())
      ) {
        throw new VendorError(
          'VALIDATION_ERROR',
          `Wrapper "${s.slug}": wholesaleAuth.headerName must be a valid non-hop-by-hop HTTP header token`
        );
      }
      if (
        wa.scheme !== undefined &&
        (typeof wa.scheme !== 'string' || wa.scheme.trim().length === 0 || CONTROL_CHAR_RE.test(wa.scheme))
      ) {
        throw new VendorError(
          'VALIDATION_ERROR',
          `Wrapper "${s.slug}": wholesaleAuth.scheme must be a non-empty string without control chars`
        );
      }
    } else if (authMode === 'basic_pair') {
      // No additional required fields
    } else if (authMode === 'split_headers') {
      if (
        !Array.isArray(wa.headerNames) ||
        wa.headerNames.length !== 2 ||
        !wa.headerNames.every(
          (h) =>
            typeof h === 'string' &&
            RFC7230_HEADER_TOKEN_RE.test(h) &&
            !FORBIDDEN_WHOLESALE_HEADERS.has(h.toLowerCase())
        ) ||
        wa.headerNames[0].toLowerCase() === wa.headerNames[1].toLowerCase()
      ) {
        throw new VendorError(
          'VALIDATION_ERROR',
          `Wrapper "${s.slug}": wholesaleAuth.headerNames must be 2 distinct valid non-hop-by-hop HTTP header tokens`
        );
      }
    } else if (authMode === 'query_param') {
      if (typeof wa.paramName !== 'string' || !QUERY_PARAM_NAME_RE.test(wa.paramName)) {
        throw new VendorError(
          'VALIDATION_ERROR',
          `Wrapper "${s.slug}": wholesaleAuth.paramName must match /^[A-Za-z0-9_.-]{1,64}$/`
        );
      }
    } else if (authMode === 'goplus_token') {
      validateBaseUrl(String(wa.tokenUrl ?? ''));
      if (
        wa.safetyMarginMs !== undefined &&
        (typeof wa.safetyMarginMs !== 'number' || !Number.isFinite(wa.safetyMarginMs) || wa.safetyMarginMs < 0)
      ) {
        throw new VendorError(
          'VALIDATION_ERROR',
          `Wrapper "${s.slug}": wholesaleAuth.safetyMarginMs must be a non-negative finite number`
        );
      }
    } else {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": unsupported wholesaleAuth.mode "${String(authMode)}"`
      );
    }
  }

  if (s.allowPrivateBaseUrl !== undefined && typeof s.allowPrivateBaseUrl !== 'boolean') {
    throw new VendorError(
      'VALIDATION_ERROR',
      `Wrapper "${s.slug}": allowPrivateBaseUrl must be a boolean`
    );
  }

  if (s.allowPrivateBaseUrl === true) {
    if (s.maxRedirects !== 0) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": allowPrivateBaseUrl requires maxRedirects === 0`
      );
    }
    if (s.allowCrossOriginRedirects === true) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": allowPrivateBaseUrl forbids allowCrossOriginRedirects`
      );
    }
    if (s.allowedBaseUrls !== undefined) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": allowPrivateBaseUrl requires allowedBaseUrls to be undefined`
      );
    }
    validateInternalBaseUrl(String(s.upstreamBaseUrl ?? ''));
  } else {
    // Validates https:, no userinfo, non-empty non-local/internal host, no private/reserved IP literals
    validateBaseUrl(String(s.upstreamBaseUrl ?? ''));
  }

  if (s.callerUrlFields !== undefined) {
    if (
      !Array.isArray(s.callerUrlFields) ||
      s.callerUrlFields.length === 0 ||
      !s.callerUrlFields.every((f) => typeof f === 'string' && f.trim().length > 0)
    ) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": callerUrlFields must be a non-empty array of non-empty field names`
      );
    }
  }

  if (s.callerUrlPreflight !== undefined) {
    if (!isPlainObject(s.callerUrlPreflight)) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": callerUrlPreflight must be a plain object`
      );
    }
    if (!Array.isArray(s.callerUrlFields) || s.callerUrlFields.length === 0) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": callerUrlPreflight requires callerUrlFields to be configured`
      );
    }
    const pf = s.callerUrlPreflight as Record<string, unknown>;
    if (typeof pf.maxBytes !== 'number' || !Number.isSafeInteger(pf.maxBytes) || pf.maxBytes <= 0) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": callerUrlPreflight.maxBytes must be a positive finite integer`
      );
    }
    if (
      pf.timeoutMs !== undefined &&
      (typeof pf.timeoutMs !== 'number' || !Number.isFinite(pf.timeoutMs) || pf.timeoutMs <= 0)
    ) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": callerUrlPreflight.timeoutMs must be a positive finite number`
      );
    }
    if (
      pf.maxRedirects !== undefined &&
      (typeof pf.maxRedirects !== 'number' ||
        !Number.isInteger(pf.maxRedirects) ||
        pf.maxRedirects < 0 ||
        pf.maxRedirects > MAX_ALLOWED_REDIRECTS)
    ) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": callerUrlPreflight.maxRedirects must be an integer in [0, ${MAX_ALLOWED_REDIRECTS}]`
      );
    }
    if (
      pf.allowCrossOriginRedirects !== undefined &&
      typeof pf.allowCrossOriginRedirects !== 'boolean'
    ) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": callerUrlPreflight.allowCrossOriginRedirects must be a boolean`
      );
    }
  }

  if (s.asyncPoll !== undefined) {
    if (!isPlainObject(s.asyncPoll)) {
      throw new VendorError('VALIDATION_ERROR', `Wrapper "${s.slug}": asyncPoll must be a plain object`);
    }
    const ap = s.asyncPoll as Record<string, unknown>;
    if (
      typeof ap.extractJobId !== 'function' ||
      typeof ap.buildPollPath !== 'function' ||
      typeof ap.isComplete !== 'function'
    ) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": asyncPoll requires extractJobId, buildPollPath, and isComplete functions`
      );
    }
    if (
      ap.pollIntervalMs !== undefined &&
      (typeof ap.pollIntervalMs !== 'number' || !Number.isFinite(ap.pollIntervalMs) || ap.pollIntervalMs <= 0)
    ) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": asyncPoll.pollIntervalMs must be a positive finite number`
      );
    }
    if (
      ap.maxPolls !== undefined &&
      (typeof ap.maxPolls !== 'number' || !Number.isInteger(ap.maxPolls) || ap.maxPolls < 1 || ap.maxPolls > 30)
    ) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": asyncPoll.maxPolls must be an integer in [1, 30]`
      );
    }
  }

  if (s.allowedBaseUrls !== undefined) {
    if (!Array.isArray(s.allowedBaseUrls) || s.allowedBaseUrls.length === 0) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": allowedBaseUrls must be a non-empty array of strings`
      );
    }
    for (const entry of s.allowedBaseUrls) {
      if (typeof entry !== 'string' || entry.trim().length === 0) {
        throw new VendorError(
          'VALIDATION_ERROR',
          `Wrapper "${s.slug}": every allowedBaseUrls entry must be a non-empty string`
        );
      }
      validateBaseUrl(entry);
    }
  }

  if (!s.paramsSchema || typeof (s.paramsSchema as { safeParse?: unknown }).safeParse !== 'function') {
    throw new VendorError(
      'VALIDATION_ERROR',
      `Wrapper "${s.slug}": paramsSchema must be a Zod schema with safeParse()`
    );
  }
  if (!isPlainObject(s.inputSchema)) {
    throw new VendorError(
      'VALIDATION_ERROR',
      `Wrapper "${s.slug}": inputSchema must be a plain object`
    );
  }
  if (typeof s.buildRequest !== 'function') {
    throw new VendorError('VALIDATION_ERROR', `Wrapper "${s.slug}": buildRequest must be a function`);
  }
  if (s.prepareFetch !== undefined && typeof s.prepareFetch !== 'function') {
    throw new VendorError('VALIDATION_ERROR', `Wrapper "${s.slug}": prepareFetch must be a function`);
  }
  if (typeof s.parseResponse !== 'function') {
    throw new VendorError('VALIDATION_ERROR', `Wrapper "${s.slug}": parseResponse must be a function`);
  }
  if (s.datasetCache !== undefined) {
    if (!isPlainObject(s.datasetCache)) {
      throw new VendorError('VALIDATION_ERROR', `Wrapper "${s.slug}": datasetCache must be a plain object`);
    }
    const dc = s.datasetCache as Record<string, unknown>;
    if (typeof dc.ttlMs !== 'number' || !Number.isFinite(dc.ttlMs) || dc.ttlMs <= 0) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": datasetCache.ttlMs must be a positive finite number`
      );
    }
    if (typeof dc.parseDataset !== 'function') {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": datasetCache.parseDataset must be a function`
      );
    }
    if (typeof dc.queryDataset !== 'function') {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": datasetCache.queryDataset must be a function`
      );
    }
  }

  validateRateLimitConfig(s.slug, 'rateLimit', s.rateLimit);

  if (s.secondaryFallback !== undefined) {
    if (!isPlainObject(s.secondaryFallback)) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": secondaryFallback must be a plain object`
      );
    }
    const fb = s.secondaryFallback as Record<string, unknown>;
    if (!Array.isArray(fb.allowedBaseUrls) || fb.allowedBaseUrls.length === 0) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": secondaryFallback.allowedBaseUrls must be a non-empty array of strings`
      );
    }
    for (const entry of fb.allowedBaseUrls) {
      if (typeof entry !== 'string' || entry.trim().length === 0) {
        throw new VendorError(
          'VALIDATION_ERROR',
          `Wrapper "${s.slug}": every secondaryFallback.allowedBaseUrls entry must be a non-empty string`
        );
      }
      validateBaseUrl(entry);
    }
    if (fb.allowPrivateBaseUrl !== undefined && fb.allowPrivateBaseUrl !== false) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": secondaryFallback.allowPrivateBaseUrl must be false or undefined`
      );
    }
    if (fb.maxRedirects !== undefined && fb.maxRedirects !== 0) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": secondaryFallback.maxRedirects must be 0 or undefined`
      );
    }
    if (fb.allowCrossOriginRedirects !== undefined && fb.allowCrossOriginRedirects !== false) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": secondaryFallback.allowCrossOriginRedirects must be false or undefined`
      );
    }
    validateRateLimitConfig(s.slug, 'secondaryFallback.rateLimit', fb.rateLimit);
    if (
      fb.timeoutMs !== undefined &&
      (typeof fb.timeoutMs !== 'number' ||
        !Number.isFinite(fb.timeoutMs) ||
        fb.timeoutMs <= 0 ||
        fb.timeoutMs > 10_000)
    ) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": secondaryFallback.timeoutMs must be a positive finite number <= 10000`
      );
    }
    if (
      fb.maxBytes !== undefined &&
      (typeof fb.maxBytes !== 'number' || !Number.isFinite(fb.maxBytes) || fb.maxBytes <= 0)
    ) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": secondaryFallback.maxBytes must be a positive finite number`
      );
    }
    if (
      fb.degradedCacheTtlMs !== undefined &&
      (typeof fb.degradedCacheTtlMs !== 'number' ||
        !Number.isFinite(fb.degradedCacheTtlMs) ||
        fb.degradedCacheTtlMs < 0)
    ) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": secondaryFallback.degradedCacheTtlMs must be a non-negative finite number`
      );
    }
    if (
      typeof fb.shouldFallback !== 'function' ||
      typeof fb.buildRequest !== 'function' ||
      typeof fb.mergeResponse !== 'function'
    ) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": secondaryFallback requires shouldFallback, buildRequest, and mergeResponse functions`
      );
    }
  }

  if (s.postParseRedirects !== undefined) {
    if (!isPlainObject(s.postParseRedirects)) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": postParseRedirects must be a plain object`
      );
    }
    const pr = s.postParseRedirects as Record<string, unknown>;
    if (!Array.isArray(pr.allowedBaseUrls) || pr.allowedBaseUrls.length === 0) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": postParseRedirects.allowedBaseUrls must be a non-empty array of strings`
      );
    }
    for (const entry of pr.allowedBaseUrls) {
      if (typeof entry !== 'string' || entry.trim().length === 0) {
        throw new VendorError(
          'VALIDATION_ERROR',
          `Wrapper "${s.slug}": every postParseRedirects.allowedBaseUrls entry must be a non-empty string`
        );
      }
      validateBaseUrl(entry);
    }
    if (pr.allowPrivateBaseUrl !== undefined && pr.allowPrivateBaseUrl !== false) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": postParseRedirects.allowPrivateBaseUrl must be false or undefined`
      );
    }
    if (pr.maxRedirects !== undefined && pr.maxRedirects !== 0) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": postParseRedirects.maxRedirects must be 0 or undefined`
      );
    }
    if (pr.allowCrossOriginRedirects !== undefined && pr.allowCrossOriginRedirects !== false) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": postParseRedirects.allowCrossOriginRedirects must be false or undefined`
      );
    }
    validateRateLimitConfig(s.slug, 'postParseRedirects.rateLimit', pr.rateLimit);
    const prRateLimit = pr.rateLimit as Record<string, unknown>;
    if (
      typeof prRateLimit.maxConcurrency !== 'number' ||
      !Number.isInteger(prRateLimit.maxConcurrency) ||
      prRateLimit.maxConcurrency < 1
    ) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": postParseRedirects.rateLimit.maxConcurrency must be a positive integer >= 1`
      );
    }
    if (
      pr.maxUrls !== undefined &&
      (typeof pr.maxUrls !== 'number' ||
        !Number.isInteger(pr.maxUrls) ||
        pr.maxUrls < 1 ||
        pr.maxUrls > 20)
    ) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": postParseRedirects.maxUrls must be an integer in [1, 20]`
      );
    }
    if (
      pr.maxConcurrency !== undefined &&
      (typeof pr.maxConcurrency !== 'number' ||
        !Number.isInteger(pr.maxConcurrency) ||
        pr.maxConcurrency < 1 ||
        pr.maxConcurrency > 5)
    ) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": postParseRedirects.maxConcurrency must be an integer in [1, 5]`
      );
    }
    if (
      pr.perRequestTimeoutMs !== undefined &&
      (typeof pr.perRequestTimeoutMs !== 'number' ||
        !Number.isFinite(pr.perRequestTimeoutMs) ||
        pr.perRequestTimeoutMs <= 0 ||
        pr.perRequestTimeoutMs > 2_000)
    ) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": postParseRedirects.perRequestTimeoutMs must be a positive finite number <= 2000`
      );
    }
    if (
      pr.totalBudgetMs !== undefined &&
      (typeof pr.totalBudgetMs !== 'number' ||
        !Number.isFinite(pr.totalBudgetMs) ||
        pr.totalBudgetMs <= 0 ||
        pr.totalBudgetMs > 6_000)
    ) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": postParseRedirects.totalBudgetMs must be a positive finite number <= 6000`
      );
    }
    if (
      pr.degradedCacheTtlMs !== undefined &&
      (typeof pr.degradedCacheTtlMs !== 'number' ||
        !Number.isFinite(pr.degradedCacheTtlMs) ||
        pr.degradedCacheTtlMs < 0)
    ) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": postParseRedirects.degradedCacheTtlMs must be a non-negative finite number`
      );
    }
    if (
      typeof pr.shouldRun !== 'function' ||
      typeof pr.extractRequests !== 'function' ||
      typeof pr.applyResults !== 'function'
    ) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": postParseRedirects requires shouldRun, extractRequests, and applyResults functions`
      );
    }
    if (pr.shouldShortCircuit !== undefined && typeof pr.shouldShortCircuit !== 'function') {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": postParseRedirects.shouldShortCircuit must be a function`
      );
    }
  }

  if (s.privacyTier !== undefined && (typeof s.privacyTier !== 'string' || !PRIVACY_TIER_SET.has(s.privacyTier))) {
    throw new VendorError('VALIDATION_ERROR', `Wrapper "${s.slug}": privacyTier must be "green", "yellow", or "red"`);
  }
  if (s.binaryResponse !== undefined && typeof s.binaryResponse !== 'boolean') {
    throw new VendorError('VALIDATION_ERROR', `Wrapper "${s.slug}": binaryResponse must be a boolean`);
  }
  if (s.oauth2ClientCredentials !== undefined) {
    if (!isPlainObject(s.oauth2ClientCredentials)) {
      throw new VendorError('VALIDATION_ERROR', `Wrapper "${s.slug}": oauth2ClientCredentials must be an object`);
    }
    const oa = s.oauth2ClientCredentials as Record<string, unknown>;
    validateBaseUrl(String(oa.tokenUrl ?? ''));
    if (
      typeof oa.clientId !== 'string' ||
      oa.clientId.trim().length === 0 ||
      CONTROL_CHAR_RE.test(oa.clientId)
    ) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": oauth2ClientCredentials.clientId must be a non-empty string without control chars`
      );
    }
    if (
      typeof oa.clientSecret !== 'string' ||
      oa.clientSecret.trim().length === 0 ||
      CONTROL_CHAR_RE.test(oa.clientSecret)
    ) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": oauth2ClientCredentials.clientSecret must be a non-empty string without control chars`
      );
    }
    if (
      oa.safetyMarginMs !== undefined &&
      (typeof oa.safetyMarginMs !== 'number' || !Number.isFinite(oa.safetyMarginMs) || oa.safetyMarginMs < 0)
    ) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": oauth2ClientCredentials.safetyMarginMs must be a non-negative finite number`
      );
    }
    if (s.maxRedirects !== undefined && s.maxRedirects !== 0) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": oauth2ClientCredentials requires maxRedirects to be unset or 0`
      );
    }
    if (s.allowCrossOriginRedirects === true) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": oauth2ClientCredentials forbids allowCrossOriginRedirects`
      );
    }
  }

  if (
    s.cacheTtlMs !== undefined &&
    (typeof s.cacheTtlMs !== 'number' || !Number.isFinite(s.cacheTtlMs) || s.cacheTtlMs < 0)
  ) {
    throw new VendorError('VALIDATION_ERROR', `Wrapper "${s.slug}": cacheTtlMs must be a non-negative finite number`);
  }
  if (
    s.maxBytes !== undefined &&
    (typeof s.maxBytes !== 'number' || !Number.isFinite(s.maxBytes) || s.maxBytes <= 0)
  ) {
    throw new VendorError('VALIDATION_ERROR', `Wrapper "${s.slug}": maxBytes must be a positive finite number`);
  }
  if (
    s.maxRedirects !== undefined &&
    (typeof s.maxRedirects !== 'number' ||
      !Number.isInteger(s.maxRedirects) ||
      s.maxRedirects < 0 ||
      s.maxRedirects > MAX_ALLOWED_REDIRECTS)
  ) {
    throw new VendorError(
      'VALIDATION_ERROR',
      `Wrapper "${s.slug}": maxRedirects must be an integer in [0, ${MAX_ALLOWED_REDIRECTS}]`
    );
  }
  if (s.allowCrossOriginRedirects !== undefined && typeof s.allowCrossOriginRedirects !== 'boolean') {
    throw new VendorError(
      'VALIDATION_ERROR',
      `Wrapper "${s.slug}": allowCrossOriginRedirects must be a boolean`
    );
  }
  if (s.allowCrossOriginRedirects === true && s.httpMethod !== 'GET') {
    throw new VendorError(
      'VALIDATION_ERROR',
      `Wrapper "${s.slug}": allowCrossOriginRedirects is only permitted when httpMethod is GET`
    );
  }
  if (s.acceptedStatuses !== undefined) {
    if (
      !Array.isArray(s.acceptedStatuses) ||
      !s.acceptedStatuses.every(
        (code) => typeof code === 'number' && Number.isInteger(code) && code >= 200 && code <= 599
      )
    ) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Wrapper "${s.slug}": acceptedStatuses must be an array of integer HTTP statuses in [200, 599]`
      );
    }
  }
  if (s.shouldCache !== undefined && typeof s.shouldCache !== 'function') {
    throw new VendorError(
      'VALIDATION_ERROR',
      `Wrapper "${s.slug}": shouldCache must be a function`
    );
  }
  if (s.postProcess !== undefined && typeof s.postProcess !== 'function') {
    throw new VendorError(
      'VALIDATION_ERROR',
      `Wrapper "${s.slug}": postProcess must be a function`
    );
  }
}

export function createVendorRegistry(): VendorRegistry {
  const specs = new Map<string, VendorWrapperSpec>();

  return {
    register<TParams, TResult, TCached = TResult>(
      spec: VendorWrapperSpec<TParams, TResult, TCached>
    ): void {
      validateWrapperSpec(spec);
      if (specs.has(spec.slug)) {
        throw new VendorError('VALIDATION_ERROR', `Duplicate wrapper slug "${spec.slug}"`);
      }
      const storedSpec =
        spec.resaleTier === 'zero_cogs_public'
          ? ({ ...spec, privacyTier: spec.privacyTier ?? 'green' } as VendorWrapperSpec)
          : (spec as VendorWrapperSpec);
      specs.set(spec.slug, storedSpec);
    },

    get(slug: string): VendorWrapperSpec | undefined {
      if (typeof slug !== 'string') return undefined;
      return specs.get(slug);
    },

    list(): VendorWrapperSpec[] {
      return [...specs.values()];
    },

    findByCapability(capability: string): VendorWrapperSpec[] {
      if (typeof capability !== 'string') return [];
      const target = capability.trim().toLowerCase();
      return [...specs.values()].filter((s) => s.capability === target);
    }
  };
}

// =========================================================================
// Per-Upstream Rate Limiter (FIFO Concurrency + Token Bucket + Min Interval)
// =========================================================================

interface ConcurrencyWaiter {
  active: boolean;
  grant: () => void;
  cleanup: () => void;
}

interface RateBucket {
  tokens: number;
  lastRefillMs: number;
  nextAvailableMs: number;
  lastDispatchedAtMs: number | null;
  queued: number;
  inFlight: number;
  concurrencyWaiters: ConcurrencyWaiter[];
}

export interface UpstreamRateLimiter {
  acquire(
    bucketKey: string,
    config: WrapperRateLimitConfig,
    opts?: { signal?: AbortSignal }
  ): Promise<() => void>;
}

const NOOP_RELEASE = (): void => {};

export function createUpstreamRateLimiter(opts?: { nowMs?: () => number }): UpstreamRateLimiter {
  const nowFn = opts?.nowMs ?? (() => Date.now());
  const buckets = new Map<string, RateBucket>();

  function makeConcurrencyRelease(bucket: RateBucket): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      while (bucket.concurrencyWaiters.length > 0) {
        const next = bucket.concurrencyWaiters.shift()!;
        if (next.active) {
          next.active = false;
          next.cleanup();
          // Direct ownership handoff: inFlight stays unchanged while next waiter takes the permit
          next.grant();
          return;
        }
      }
      bucket.inFlight = Math.max(0, bucket.inFlight - 1);
    };
  }

  return {
    async acquire(
      bucketKey: string,
      config: WrapperRateLimitConfig,
      acquireOpts?: { signal?: AbortSignal }
    ): Promise<() => void> {
      const signal = acquireOpts?.signal;
      if (signal?.aborted) {
        throw new VendorError('UPSTREAM_TIMEOUT', 'Rate-limit wait aborted');
      }

      const rps = config.requestsPerSecond;
      const burst = Math.max(1, config.burst ?? Math.floor(rps) ?? 1);
      const minIntervalMs = config.minIntervalMs ?? 0;
      const maxWaitMs = config.maxWaitMs ?? DEFAULT_RATE_LIMIT_MAX_WAIT_MS;
      const maxQueueDepth = config.maxQueueDepth ?? DEFAULT_RATE_LIMIT_MAX_QUEUE_DEPTH;
      const maxConcurrency =
        typeof config.maxConcurrency === 'number' &&
        Number.isInteger(config.maxConcurrency) &&
        config.maxConcurrency >= 1
          ? config.maxConcurrency
          : null;

      const startNow = nowFn();
      const deadlineMs = startNow + maxWaitMs;

      let bucket = buckets.get(bucketKey);
      if (!bucket) {
        bucket = {
          tokens: burst,
          lastRefillMs: startNow,
          nextAvailableMs: startNow,
          lastDispatchedAtMs: null,
          queued: 0,
          inFlight: 0,
          concurrencyWaiters: []
        };
        buckets.set(bucketKey, bucket);
      }

      let release: () => void = NOOP_RELEASE;

      // Stage 1: FIFO concurrency permit acquisition (bounded by maxQueueDepth, shared deadlineMs, signal)
      if (maxConcurrency !== null) {
        if (bucket.inFlight < maxConcurrency && bucket.concurrencyWaiters.length === 0) {
          bucket.inFlight += 1;
          release = makeConcurrencyRelease(bucket);
        } else {
          if (bucket.queued + bucket.concurrencyWaiters.length >= maxQueueDepth) {
            throw new VendorError(
              'RATE_LIMITED',
              `Upstream concurrency queue exceeded for bucket "${bucketKey}"`
            );
          }
          const remainingForConcurrency = Math.max(0, deadlineMs - nowFn());
          if (remainingForConcurrency <= 0) {
            throw new VendorError(
              'RATE_LIMITED',
              `Upstream concurrency limit exceeded for bucket "${bucketKey}"`
            );
          }

          await new Promise<void>((resolve, reject) => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const removeWaiter = () => {
              const idx = bucket!.concurrencyWaiters.indexOf(waiter);
              if (idx !== -1) bucket!.concurrencyWaiters.splice(idx, 1);
            };
            const cleanup = () => {
              if (timer !== undefined) {
                clearTimeout(timer);
                timer = undefined;
              }
              if (signal) {
                signal.removeEventListener('abort', onAbort);
              }
            };
            const onAbort = () => {
              if (!waiter.active) return;
              waiter.active = false;
              removeWaiter();
              cleanup();
              reject(new VendorError('UPSTREAM_TIMEOUT', 'Rate-limit wait aborted'));
            };
            const onTimeout = () => {
              if (!waiter.active) return;
              waiter.active = false;
              removeWaiter();
              cleanup();
              reject(
                new VendorError(
                  'RATE_LIMITED',
                  `Upstream concurrency limit exceeded for bucket "${bucketKey}"`
                )
              );
            };
            const waiter: ConcurrencyWaiter = {
              active: true,
              cleanup,
              grant: () => {
                resolve();
              }
            };
            bucket!.concurrencyWaiters.push(waiter);
            if (signal) {
              if (signal.aborted) {
                onAbort();
                return;
              }
              signal.addEventListener('abort', onAbort, { once: true });
            }
            timer = setTimeout(onTimeout, remainingForConcurrency);
          });

          release = makeConcurrencyRelease(bucket);
          if (signal?.aborted) {
            release();
            throw new VendorError('UPSTREAM_TIMEOUT', 'Rate-limit wait aborted');
          }
        }
      }

      // Stage 2: Token bucket + minIntervalMs against the shared remaining deadline
      try {
        const now = nowFn();
        const elapsedMs = Math.max(0, now - bucket.lastRefillMs);
        if (elapsedMs > 0) {
          bucket.tokens = Math.min(burst, bucket.tokens + (elapsedMs * rps) / 1000);
          bucket.lastRefillMs = now;
        }

        const tokenWaitMs =
          bucket.tokens >= 1 ? 0 : Math.ceil(((1 - bucket.tokens) / rps) * 1000);
        const intervalWaitMs = Math.max(0, bucket.nextAvailableMs - now);
        const waitMs = Math.max(tokenWaitMs, intervalWaitMs);

        if (waitMs === 0) {
          bucket.tokens -= 1;
          bucket.lastDispatchedAtMs = now;
          bucket.nextAvailableMs = minIntervalMs > 0 ? now + minIntervalMs : now;
          return release;
        }

        const remainingMs = Math.max(0, deadlineMs - now);
        if (bucket.queued >= maxQueueDepth || waitMs > remainingMs) {
          throw new VendorError(
            'RATE_LIMITED',
            `Upstream rate limit exceeded for bucket "${bucketKey}"`
          );
        }

        // Reserve slot eagerly so concurrent callers serialize cleanly
        const slotStepMs = minIntervalMs > 0 ? minIntervalMs : Math.ceil(1000 / rps);
        bucket.tokens -= 1;
        bucket.nextAvailableMs = Math.max(now, bucket.nextAvailableMs) + slotStepMs;
        bucket.queued += 1;

        try {
          await new Promise<void>((resolve, reject) => {
            let settled = false;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const finish = (err?: Error) => {
              if (settled) return;
              settled = true;
              if (timer !== undefined) {
                clearTimeout(timer);
                timer = undefined;
              }
              if (signal) {
                signal.removeEventListener('abort', onAbort);
              }
              if (err) {
                reject(err);
              } else {
                bucket!.lastDispatchedAtMs = nowFn();
                resolve();
              }
            };
            const onAbort = () => {
              // Refund reserved token and roll back nextAvailableMs without violating lastDispatchedAtMs + minIntervalMs
              bucket!.tokens = Math.min(burst, bucket!.tokens + 1);
              const minFloor =
                bucket!.lastDispatchedAtMs !== null && minIntervalMs > 0
                  ? bucket!.lastDispatchedAtMs + minIntervalMs
                  : 0;
              bucket!.nextAvailableMs = Math.max(minFloor, bucket!.nextAvailableMs - slotStepMs);
              finish(new VendorError('UPSTREAM_TIMEOUT', 'Rate-limit wait aborted'));
            };
            if (signal) {
              if (signal.aborted) {
                onAbort();
                return;
              }
              signal.addEventListener('abort', onAbort, { once: true });
            }
            timer = setTimeout(() => finish(), waitMs);
          });
        } finally {
          bucket.queued = Math.max(0, bucket.queued - 1);
        }

        return release;
      } catch (err) {
        release();
        throw err;
      }
    }
  };
}

// =========================================================================
// Dual-Bounded In-Memory LRU Cache (maxEntries + maxTotalBytes)
// =========================================================================

export function buildCacheKey(params: {
  slug: string;
  method: string;
  url: string;
  body?: string | null;
  params?: unknown;
}): string {
  const parsed = new URL(params.url);
  parsed.hash = '';
  const sortedEntries = [...parsed.searchParams.entries()].sort((a, b) =>
    a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1
  );
  parsed.search = '';
  for (const [k, v] of sortedEntries) {
    parsed.searchParams.append(k, v);
  }
  const normalizedUrl = parsed.toString();

  let canonicalBody = '';
  if (typeof params.body === 'string' && params.body.length > 0) {
    try {
      canonicalBody = canonicalJson(JSON.parse(params.body));
    } catch {
      canonicalBody = params.body;
    }
  }

  const tuple = [params.slug, params.method.toUpperCase(), normalizedUrl, canonicalBody];
  if (params.params !== undefined && params.params !== null) {
    tuple.push(canonicalJson(params.params));
  }
  return JSON.stringify(tuple);
}

interface CacheEntry {
  value: unknown;
  bytes: number;
  expiresAt: number;
}

export interface VendorCache {
  get<T = unknown>(key: string): T | undefined;
  set<T = unknown>(key: string, value: T, ttlMs: number): boolean;
  stats(): { entries: number; totalBytes: number; maxEntries: number; maxTotalBytes: number };
  clear(): void;
}

function cloneIsolated<T>(value: T): T {
  return structuredClone(value);
}

export function createVendorCache(opts?: {
  maxEntries?: number;
  maxTotalBytes?: number;
  nowMs?: () => number;
}): VendorCache {
  const maxEntries =
    typeof opts?.maxEntries === 'number' && Number.isInteger(opts.maxEntries) && opts.maxEntries > 0
      ? opts.maxEntries
      : DEFAULT_CACHE_MAX_ENTRIES;
  const maxTotalBytes =
    typeof opts?.maxTotalBytes === 'number' &&
    Number.isFinite(opts.maxTotalBytes) &&
    opts.maxTotalBytes > 0
      ? Math.floor(opts.maxTotalBytes)
      : DEFAULT_CACHE_MAX_TOTAL_BYTES;
  const nowFn = opts?.nowMs ?? (() => Date.now());

  const store = new Map<string, CacheEntry>();
  let totalBytes = 0;

  function deleteKey(key: string): void {
    const existing = store.get(key);
    if (!existing) return;
    store.delete(key);
    totalBytes = Math.max(0, totalBytes - existing.bytes);
  }

  function purgeExpired(now: number): void {
    for (const [k, entry] of store) {
      if (now >= entry.expiresAt) {
        deleteKey(k);
      }
    }
  }

  return {
    get<T = unknown>(key: string): T | undefined {
      const entry = store.get(key);
      if (!entry) return undefined;
      if (nowFn() >= entry.expiresAt) {
        deleteKey(key);
        return undefined;
      }
      // Refresh LRU order
      store.delete(key);
      store.set(key, entry);
      return cloneIsolated(entry.value) as T;
    },

    set<T = unknown>(key: string, value: T, ttlMs: number): boolean {
      if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
        return false;
      }
      const now = nowFn();
      const stored = cloneIsolated(value);
      const serialized = JSON.stringify(stored);
      const valueBytes = serialized === undefined ? 0 : Buffer.byteLength(serialized, 'utf8');
      const entryBytes = valueBytes + Buffer.byteLength(key, 'utf8');

      if (entryBytes > maxTotalBytes) {
        deleteKey(key);
        return false;
      }

      deleteKey(key);

      if (store.size >= maxEntries || totalBytes + entryBytes > maxTotalBytes) {
        purgeExpired(now);
      }

      while ((store.size >= maxEntries || totalBytes + entryBytes > maxTotalBytes) && store.size > 0) {
        const oldestKey = store.keys().next().value;
        if (oldestKey === undefined) break;
        deleteKey(oldestKey);
      }

      store.set(key, {
        value: stored,
        bytes: entryBytes,
        expiresAt: now + ttlMs
      });
      totalBytes += entryBytes;
      return true;
    },

    stats() {
      purgeExpired(nowFn());
      return {
        entries: store.size,
        totalBytes,
        maxEntries,
        maxTotalBytes
      };
    },

    clear(): void {
      store.clear();
      totalBytes = 0;
    }
  };
}
