import type { Candidate } from '../quote.js';
import { canonicalJson } from '../receipts.js';
import {
  DEFAULT_TIMEOUT_MS,
  VendorError,
  safeFetch,
  validateUpstreamUrl,
  type ResolveDnsFn
} from '../vendors/safe-fetch.js';
import {
  buildCacheKey,
  createUpstreamRateLimiter,
  createVendorCache,
  type UpstreamRateLimiter,
  type VendorCache,
  type VendorRegistry,
  type ZeroCogsWrapperSpec
} from '../vendors/registry.js';
import type { RedeemJob, Route, RouteQuote, UpstreamRequest } from './index.js';

export interface SaasResellerRouteOptions {
  registry: VendorRegistry;
  fetchImpl?: typeof fetch;
  resolveDns?: ResolveDnsFn;
  cache?: VendorCache;
  rateLimiter?: UpstreamRateLimiter;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function extractWrapperParams(req: UpstreamRequest): Record<string, unknown> {
  if (isPlainObject(req.params)) {
    return req.params;
  }
  if (typeof req.rawInput === 'string' && req.rawInput.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(req.rawInput);
      if (isPlainObject(parsed)) return parsed;
    } catch {
      // fall through to body / URL query params
    }
  }
  if (typeof req.body === 'string' && req.body.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(req.body);
      if (isPlainObject(parsed)) return parsed;
    } catch {
      // fall through to URL query params
    }
  }
  try {
    const parsedUrl = new URL(req.url);
    const out: Record<string, unknown> = {};
    for (const [k, v] of parsedUrl.searchParams.entries()) {
      out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function sanitizeHeaders(raw: Record<string, string> | null | undefined): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== 'string') continue;
    // Never transmit Authorization: L402 on public/government upstreams
    if (k.toLowerCase() === 'authorization' && /^\s*l402\b/i.test(v)) {
      continue;
    }
    out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function createSaasResellerRoute(options: SaasResellerRouteOptions): Route {
  const { registry, resolveDns } = options;
  const defaultFetchImpl = options.fetchImpl;
  const cache = options.cache ?? createVendorCache();
  const rateLimiter = options.rateLimiter ?? createUpstreamRateLimiter();

  function resolveWrapper(candidate: Candidate): ZeroCogsWrapperSpec | undefined {
    if (typeof candidate.wrapperSlug === 'string' && candidate.wrapperSlug.trim().length > 0) {
      const byWrapperSlug = registry.get(candidate.wrapperSlug.trim());
      if (byWrapperSlug) return byWrapperSlug;
    }
    if (
      candidate.resaleTier?.toLowerCase() === 'zero_cogs_public' &&
      typeof candidate.id === 'string' &&
      candidate.id.trim().length > 0
    ) {
      return registry.get(candidate.id.trim());
    }
    return undefined;
  }

  function allowedBaseUrls(spec: ZeroCogsWrapperSpec): string[] {
    return [spec.upstreamBaseUrl, ...(spec.allowedBaseUrls ?? [])];
  }

  return {
    name: 'saas-reseller',

    supports(candidate: Candidate): boolean {
      return resolveWrapper(candidate) !== undefined;
    },

    async quote(candidate: Candidate, req: UpstreamRequest): Promise<RouteQuote> {
      const spec = resolveWrapper(candidate);
      if (!spec) {
        throw new VendorError('UNKNOWN_WRAPPER', `No zero-COGS wrapper registered for candidate "${candidate.id}"`);
      }

      const rawParams = extractWrapperParams(req);
      const parsed = spec.paramsSchema.safeParse(rawParams);
      if (!parsed.success) {
        throw new VendorError('VALIDATION_ERROR', `Invalid parameters for wrapper "${spec.slug}"`, {
          details: parsed.error.issues
        });
      }

      const wrapperParams = isPlainObject(parsed.data) ? parsed.data : undefined;
      const built = spec.buildRequest(parsed.data);
      const method = (built.method ?? spec.httpMethod).toUpperCase();
      const validatedUrl = await validateUpstreamUrl(built.url, allowedBaseUrls(spec), { resolveDns });
      const headers = sanitizeHeaders(built.headers);

      const canonicalReqJson = canonicalJson({
        body: built.body ?? null,
        headers: headers ?? null,
        method,
        params: wrapperParams ?? null,
        slug: spec.slug,
        url: validatedUrl.toString()
      });

      return {
        route: 'saas-reseller',
        paymentRequest: {
          rail: 'reseller',
          network: 'zero-cogs',
          asset: 'USD',
          amount: String(Math.round(spec.priceUsd * 1_000_000)),
          amountSats: 0,
          amountUsd: spec.priceUsd,
          payTo: null,
          credential: spec.slug,
          raw: canonicalReqJson,
          expiresAt: null
        },
        redeemUrl: validatedUrl.toString(),
        httpMethod: method,
        body: built.body,
        headers,
        inputSchema: spec.inputSchema,
        ...(wrapperParams !== undefined ? { wrapperParams } : {}),
        credentialKind: 'token'
      };
    },

    async redeem(job: RedeemJob, _settlement, opts): Promise<Response> {
      const spec = registry.get(job.credential);
      if (!spec) {
        throw new VendorError('UNKNOWN_WRAPPER', `Unknown zero-COGS wrapper "${job.credential}"`);
      }

      const validatedUrl = await validateUpstreamUrl(job.redeem_url, allowedBaseUrls(spec), {
        resolveDns
      });
      const wrapperParams = isPlainObject(job.wrapper_params) ? job.wrapper_params : undefined;
      const cacheTtlMs = spec.cacheTtlMs ?? 0;
      const cacheKey = buildCacheKey({
        slug: spec.slug,
        method: job.http_method,
        url: validatedUrl.toString(),
        body: job.body,
        ...(wrapperParams !== undefined ? { params: wrapperParams } : {})
      });

      // Cache check MUST happen BEFORE rate limiting so cache hits bypass the limiter
      if (cacheTtlMs > 0) {
        const cached = cache.get(cacheKey);
        if (cached !== undefined) {
          return new Response(JSON.stringify(cached), {
            status: 200,
            headers: { 'content-type': 'application/json', 'x-402index-cache': 'HIT' }
          });
        }
      }

      const bucketKey = spec.rateLimit.bucketKey ?? validatedUrl.hostname.toLowerCase();
      await rateLimiter.acquire(bucketKey, spec.rateLimit);

      const wrapperTimeoutMs = spec.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const effectiveTimeoutMs =
        typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
          ? Math.min(opts.timeoutMs, wrapperTimeoutMs)
          : wrapperTimeoutMs;

      const res = await safeFetch(validatedUrl.toString(), {
        baseUrl: validatedUrl.origin,
        method: job.http_method,
        headers: sanitizeHeaders(job.headers),
        body: job.body ?? undefined,
        timeoutMs: effectiveTimeoutMs,
        maxBytes: spec.maxBytes,
        maxRedirects: spec.maxRedirects ?? 0,
        fetchImpl: opts.fetchImpl ?? defaultFetchImpl,
        resolveDns
      });

      if (!res.ok) {
        throw new VendorError('UPSTREAM_HTTP_ERROR', `Upstream returned HTTP ${res.status}`, {
          status: res.status
        });
      }

      let parsed: unknown;
      try {
        parsed = spec.parseResponse(
          { status: res.status, headers: res.headers, url: res.url },
          res.bodyText,
          wrapperParams
        );
      } catch (err) {
        if (err instanceof VendorError) throw err;
        throw new VendorError('PARSE_ERROR', `Failed to parse upstream response for "${spec.slug}"`);
      }

      if (cacheTtlMs > 0) {
        cache.set(cacheKey, parsed, cacheTtlMs);
      }

      return new Response(JSON.stringify(parsed), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-402index-cache': 'MISS' }
      });
    }
  };
}
