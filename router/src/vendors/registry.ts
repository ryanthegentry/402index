import type { z } from 'zod';
import { canonicalJson } from '../receipts.js';
import {
  MAX_ALLOWED_REDIRECTS,
  VendorError,
  validateBaseUrl,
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

export interface WholesaleAuthConfig {
  envVar: string;
  headerName: string;
  scheme?: string;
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
}

export interface WrapperDatasetCacheConfig<TParams = unknown, TResult = unknown> {
  ttlMs: number;
  parseDataset: (response: ParsedUpstreamResponseMeta, bodyText: string) => unknown;
  queryDataset: (dataset: unknown, params: TParams) => TResult;
}

export interface VendorWrapperSpec<TParams = unknown, TResult = unknown, TCached = TResult> {
  slug: string;
  name: string;
  provider?: string;
  description?: string;
  capability: CanonicalCapability;
  upstreamBaseUrl: string;
  allowedBaseUrls?: readonly string[];
  httpMethod: 'GET' | 'POST' | 'PUT' | 'DELETE';
  paramsSchema: z.ZodType<TParams>;
  inputSchema: Record<string, unknown>;
  priceUsd: number;
  cogsUsd: number;
  resaleTier: ResaleTier;
  wholesaleAuth?: WholesaleAuthConfig;
  rateLimit: WrapperRateLimitConfig;
  cacheTtlMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  allowCrossOriginRedirects?: boolean;
  acceptedStatuses?: number[];
  timeoutMs?: number;
  buildRequest: (params: TParams) => BuiltUpstreamRequest;
  prepareFetch?: (req: BuiltUpstreamRequest, params?: TParams) => BuiltUpstreamRequest;
  parseResponse: (response: ParsedUpstreamResponseMeta, bodyText: string, params?: TParams) => TCached;
  postProcess?: (cached: TCached, params: TParams) => TResult;
  datasetCache?: WrapperDatasetCacheConfig<TParams, TResult>;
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
  }

  // Validates https:, no userinfo, non-empty non-local/internal host, no private/reserved IP literals
  validateBaseUrl(String(s.upstreamBaseUrl ?? ''));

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

  if (!isPlainObject(s.rateLimit)) {
    throw new VendorError('VALIDATION_ERROR', `Wrapper "${s.slug}": rateLimit must be an object`);
  }
  const rl = s.rateLimit as Record<string, unknown>;
  if (
    typeof rl.requestsPerSecond !== 'number' ||
    !Number.isFinite(rl.requestsPerSecond) ||
    rl.requestsPerSecond <= 0
  ) {
    throw new VendorError(
      'VALIDATION_ERROR',
      `Wrapper "${s.slug}": rateLimit.requestsPerSecond must be a positive finite number`
    );
  }
  if (rl.burst !== undefined && (typeof rl.burst !== 'number' || !Number.isFinite(rl.burst) || rl.burst <= 0)) {
    throw new VendorError('VALIDATION_ERROR', `Wrapper "${s.slug}": rateLimit.burst must be positive`);
  }
  if (
    rl.minIntervalMs !== undefined &&
    (typeof rl.minIntervalMs !== 'number' || !Number.isFinite(rl.minIntervalMs) || rl.minIntervalMs < 0)
  ) {
    throw new VendorError('VALIDATION_ERROR', `Wrapper "${s.slug}": rateLimit.minIntervalMs must be >= 0`);
  }
  if (
    rl.maxWaitMs !== undefined &&
    (typeof rl.maxWaitMs !== 'number' || !Number.isFinite(rl.maxWaitMs) || rl.maxWaitMs < 0)
  ) {
    throw new VendorError('VALIDATION_ERROR', `Wrapper "${s.slug}": rateLimit.maxWaitMs must be >= 0`);
  }
  if (
    rl.maxQueueDepth !== undefined &&
    (typeof rl.maxQueueDepth !== 'number' || !Number.isInteger(rl.maxQueueDepth) || rl.maxQueueDepth < 0)
  ) {
    throw new VendorError('VALIDATION_ERROR', `Wrapper "${s.slug}": rateLimit.maxQueueDepth must be a non-negative integer`);
  }
  if (rl.bucketKey !== undefined && (typeof rl.bucketKey !== 'string' || rl.bucketKey.trim().length === 0)) {
    throw new VendorError('VALIDATION_ERROR', `Wrapper "${s.slug}": rateLimit.bucketKey must be a non-empty string`);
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
      specs.set(spec.slug, spec as VendorWrapperSpec);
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
// Per-Upstream Rate Limiter (Token Bucket + Min Interval + Bounded Queue)
// =========================================================================

interface RateBucket {
  tokens: number;
  lastRefillMs: number;
  nextAvailableMs: number;
  lastDispatchedAtMs: number | null;
  queued: number;
}

export interface UpstreamRateLimiter {
  acquire(
    bucketKey: string,
    config: WrapperRateLimitConfig,
    opts?: { signal?: AbortSignal }
  ): Promise<void>;
}

export function createUpstreamRateLimiter(opts?: { nowMs?: () => number }): UpstreamRateLimiter {
  const nowFn = opts?.nowMs ?? (() => Date.now());
  const buckets = new Map<string, RateBucket>();

  return {
    async acquire(
      bucketKey: string,
      config: WrapperRateLimitConfig,
      acquireOpts?: { signal?: AbortSignal }
    ): Promise<void> {
      const signal = acquireOpts?.signal;
      if (signal?.aborted) {
        throw new VendorError('UPSTREAM_TIMEOUT', 'Rate-limit wait aborted');
      }

      const rps = config.requestsPerSecond;
      const burst = Math.max(1, config.burst ?? Math.floor(rps) ?? 1);
      const minIntervalMs = config.minIntervalMs ?? 0;
      const maxWaitMs = config.maxWaitMs ?? DEFAULT_RATE_LIMIT_MAX_WAIT_MS;
      const maxQueueDepth = config.maxQueueDepth ?? DEFAULT_RATE_LIMIT_MAX_QUEUE_DEPTH;
      const now = nowFn();

      let bucket = buckets.get(bucketKey);
      if (!bucket) {
        bucket = {
          tokens: burst,
          lastRefillMs: now,
          nextAvailableMs: now,
          lastDispatchedAtMs: null,
          queued: 0
        };
        buckets.set(bucketKey, bucket);
      } else {
        const elapsedMs = Math.max(0, now - bucket.lastRefillMs);
        if (elapsedMs > 0) {
          bucket.tokens = Math.min(burst, bucket.tokens + (elapsedMs * rps) / 1000);
          bucket.lastRefillMs = now;
        }
      }

      const tokenWaitMs =
        bucket.tokens >= 1 ? 0 : Math.ceil(((1 - bucket.tokens) / rps) * 1000);
      const intervalWaitMs = Math.max(0, bucket.nextAvailableMs - now);
      const waitMs = Math.max(tokenWaitMs, intervalWaitMs);

      if (waitMs === 0) {
        bucket.tokens -= 1;
        bucket.lastDispatchedAtMs = now;
        bucket.nextAvailableMs = minIntervalMs > 0 ? now + minIntervalMs : now;
        return;
      }

      if (bucket.queued >= maxQueueDepth || waitMs > maxWaitMs) {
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
