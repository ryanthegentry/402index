import { sanitizeBackupText } from '../backup.js';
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
  type BuiltUpstreamRequest,
  type UpstreamRateLimiter,
  type VendorCache,
  type VendorRegistry,
  type VendorWrapperSpec
} from '../vendors/registry.js';
import type { RedeemJob, Route, RouteQuote, UpstreamRequest } from './index.js';

export interface SaasResellerRouteOptions {
  registry: VendorRegistry;
  vendorKeys?: Record<string, string>;
  openMeteoCommercialApiKey?: string;
  fetchImpl?: typeof fetch;
  resolveDns?: ResolveDnsFn;
  cache?: VendorCache;
  rateLimiter?: UpstreamRateLimiter;
  nowMs?: () => number;
}

interface DatasetCacheEntry {
  dataset: unknown;
  expiresAt: number;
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

function sanitizeHeaders(
  raw: Record<string, string> | null | undefined,
  stripHeaderLower?: ReadonlySet<string>
): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== 'string') continue;
    const lower = k.toLowerCase();
    // Never transmit Authorization: L402 on reseller upstreams
    if (lower === 'authorization' && /^\s*l402\b/i.test(v)) {
      continue;
    }
    if (stripHeaderLower && stripHeaderLower.has(lower)) {
      continue;
    }
    out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function createSaasResellerRoute(options: SaasResellerRouteOptions): Route {
  const { registry, resolveDns } = options;
  const vendorKeys: Record<string, string> = { ...(options.vendorKeys ?? {}) };
  const openMeteoKey =
    typeof options.openMeteoCommercialApiKey === 'string'
      ? options.openMeteoCommercialApiKey.trim()
      : '';
  const redactionEnv: Record<string, string> = {
    ...vendorKeys,
    ...(openMeteoKey ? { OPEN_METEO_COMMERCIAL_API_KEY: openMeteoKey } : {})
  };
  const defaultFetchImpl = options.fetchImpl;
  const nowFn = options.nowMs ?? (() => Date.now());
  const cache = options.cache ?? createVendorCache({ nowMs: nowFn });
  const rateLimiter = options.rateLimiter ?? createUpstreamRateLimiter({ nowMs: nowFn });
  // Instance-scoped dataset cache + single-flight deduplication map (never module-global)
  const datasetStore = new Map<string, DatasetCacheEntry>();
  const datasetInFlight = new Map<string, Promise<unknown>>();

  function resolveWholesaleKey(spec: VendorWrapperSpec): string | null {
    if (spec.resaleTier !== 'commercial_wholesale') return null;
    const envVar = spec.wholesaleAuth?.envVar;
    if (!envVar) return null;
    const raw = vendorKeys[envVar];
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  function scrubError(err: unknown): never {
    if (err instanceof VendorError) {
      throw new VendorError(err.code, sanitizeBackupText(err.message, redactionEnv), {
        status: err.status,
        details: err.details
      });
    }
    const msg = sanitizeBackupText(err instanceof Error ? err.message : String(err), redactionEnv);
    throw new VendorError('UPSTREAM_HTTP_ERROR', msg);
  }

  function resolveWrapper(candidate: Candidate): VendorWrapperSpec | undefined {
    const candidateTier =
      typeof candidate.resaleTier === 'string' && candidate.resaleTier.trim().length > 0
        ? candidate.resaleTier.trim().toLowerCase()
        : null;

    let spec: VendorWrapperSpec | undefined;
    if (typeof candidate.wrapperSlug === 'string' && candidate.wrapperSlug.trim().length > 0) {
      spec = registry.get(candidate.wrapperSlug.trim());
    } else if (
      (candidateTier === 'zero_cogs_public' || candidateTier === 'commercial_wholesale') &&
      typeof candidate.id === 'string' &&
      candidate.id.trim().length > 0
    ) {
      spec = registry.get(candidate.id.trim());
    }

    if (!spec) return undefined;
    if (candidateTier !== null && candidateTier !== spec.resaleTier) {
      return undefined;
    }
    return spec;
  }

  function allowedBaseUrls(spec: VendorWrapperSpec): string[] {
    return [spec.upstreamBaseUrl, ...(spec.allowedBaseUrls ?? [])];
  }

  return {
    name: 'saas-reseller',

    supports(candidate: Candidate): boolean {
      const spec = resolveWrapper(candidate);
      if (!spec) return false;
      if (spec.resaleTier === 'commercial_wholesale') {
        return resolveWholesaleKey(spec) !== null;
      }
      return true;
    },

    async quote(candidate: Candidate, req: UpstreamRequest): Promise<RouteQuote> {
      const spec = resolveWrapper(candidate);
      if (!spec) {
        throw new VendorError('UNKNOWN_WRAPPER', `No reseller wrapper registered for candidate "${candidate.id}"`);
      }

      const isWholesale = spec.resaleTier === 'commercial_wholesale';
      let wholesaleKey: string | null = null;
      if (isWholesale) {
        wholesaleKey = resolveWholesaleKey(spec);
        if (!wholesaleKey) {
          throw new VendorError(
            'UNKNOWN_WRAPPER',
            `Wholesale vendor key is not configured for wrapper "${spec.slug}"`
          );
        }
      }

      try {
        const rawParams = extractWrapperParams(req);
        const parsed = spec.paramsSchema.safeParse(rawParams);
        if (!parsed.success) {
          throw new VendorError('VALIDATION_ERROR', `Invalid parameters for wrapper "${spec.slug}"`, {
            details: parsed.error.issues
          });
        }

        const wrapperParams = isPlainObject(parsed.data)
          ? (parsed.data as Record<string, unknown>)
          : undefined;
        const built = spec.buildRequest(parsed.data);
        const method = (built.method ?? spec.httpMethod).toUpperCase();
        const validatedUrl = await validateUpstreamUrl(built.url, allowedBaseUrls(spec), { resolveDns });
        const stripHeaders =
          isWholesale && spec.wholesaleAuth
            ? new Set([spec.wholesaleAuth.headerName.toLowerCase()])
            : undefined;
        const headers = sanitizeHeaders(built.headers, stripHeaders);

        const canonicalReqPayload: Record<string, unknown> = {
          body: built.body ?? null,
          headers: headers ?? null,
          method,
          params: wrapperParams ?? null,
          slug: spec.slug,
          url: validatedUrl.toString()
        };
        if (spec.postProcess) {
          canonicalReqPayload.params = parsed.data;
        }
        const canonicalReqJson = canonicalJson(canonicalReqPayload);

        // Defense in depth: ensure no vendor/commercial secret ever enters quote payload or URL
        const secretCandidates = [wholesaleKey, openMeteoKey].filter(
          (s): s is string => typeof s === 'string' && s.length > 0
        );
        for (const secretVal of secretCandidates) {
          const encodedKey = encodeURIComponent(secretVal);
          if (
            validatedUrl.toString().includes(secretVal) ||
            validatedUrl.toString().includes(encodedKey) ||
            canonicalReqJson.includes(secretVal) ||
            canonicalReqJson.includes(encodedKey)
          ) {
            throw new VendorError(
              'VALIDATION_ERROR',
              `Wrapper "${spec.slug}" must not embed credentials in quote URL or headers`
            );
          }
        }

        return {
          route: 'saas-reseller',
          paymentRequest: {
            rail: 'reseller',
            network: isWholesale ? 'commercial-wholesale' : 'zero-cogs',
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
          params: parsed.data as Record<string, unknown>,
          inputSchema: spec.inputSchema,
          cogsUsd: spec.cogsUsd,
          ...(wrapperParams !== undefined ? { wrapperParams } : {}),
          credentialKind: 'token'
        };
      } catch (err) {
        scrubError(err);
      }
    },

    async redeem(job: RedeemJob, _settlement, opts): Promise<Response> {
      const spec = registry.get(job.credential);
      if (!spec) {
        throw new VendorError('UNKNOWN_WRAPPER', `Unknown reseller wrapper "${job.credential}"`);
      }

      const isWholesale = spec.resaleTier === 'commercial_wholesale';
      let wholesaleKey: string | null = null;
      if (isWholesale) {
        wholesaleKey = resolveWholesaleKey(spec);
        if (!wholesaleKey || !spec.wholesaleAuth) {
          throw new VendorError(
            'UNKNOWN_WRAPPER',
            `Wholesale vendor key is not configured for wrapper "${spec.slug}"`
          );
        }
      }

      try {
        const rawJobParams = job.wrapper_params ?? job.params;
        let validatedParams: Record<string, unknown> | undefined;
        if (rawJobParams !== undefined && rawJobParams !== null) {
          const parsedParams = spec.paramsSchema.safeParse(rawJobParams);
          if (!parsedParams.success) {
            throw new VendorError('VALIDATION_ERROR', `Invalid parameters for wrapper "${spec.slug}"`, {
              details: parsedParams.error.issues
            });
          }
          validatedParams = isPlainObject(parsedParams.data)
            ? (parsedParams.data as Record<string, unknown>)
            : undefined;
        } else if (spec.postProcess) {
          const parsedParams = spec.paramsSchema.safeParse({});
          if (!parsedParams.success) {
            throw new VendorError('VALIDATION_ERROR', `Invalid parameters for wrapper "${spec.slug}"`, {
              details: parsedParams.error.issues
            });
          }
          validatedParams = isPlainObject(parsedParams.data)
            ? (parsedParams.data as Record<string, unknown>)
            : undefined;
        } else if (spec.datasetCache) {
          throw new VendorError('VALIDATION_ERROR', `Wrapper "${spec.slug}" requires validated parameters`);
        }

        const validatedUrl = await validateUpstreamUrl(job.redeem_url, allowedBaseUrls(spec), {
          resolveDns
        });
        const safeUrlString = validatedUrl.toString();
        const bucketKey = spec.rateLimit.bucketKey ?? validatedUrl.hostname.toLowerCase();
        const wrapperTimeoutMs = spec.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        const effectiveTimeoutMs =
          typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
            ? Math.min(opts.timeoutMs, wrapperTimeoutMs)
            : wrapperTimeoutMs;

        const stripHeaders =
          isWholesale && spec.wholesaleAuth
            ? new Set([spec.wholesaleAuth.headerName.toLowerCase()])
            : undefined;

        const executeUpstreamFetch = async () => {
          const baseHeaders = sanitizeHeaders(job.headers, stripHeaders);
          const baseReq: BuiltUpstreamRequest = {
            url: safeUrlString,
            method: job.http_method.toUpperCase() as BuiltUpstreamRequest['method'],
            headers: baseHeaders ? { ...baseHeaders } : undefined,
            body: job.body ?? undefined
          };
          const preparedReq = spec.prepareFetch
            ? spec.prepareFetch(baseReq, validatedParams)
            : baseReq;

          const finalHeaders = sanitizeHeaders(preparedReq.headers, stripHeaders) ?? {};
          if (isWholesale && spec.wholesaleAuth && wholesaleKey) {
            const authValue = spec.wholesaleAuth.scheme
              ? `${spec.wholesaleAuth.scheme.trim()} ${wholesaleKey}`
              : wholesaleKey;
            finalHeaders[spec.wholesaleAuth.headerName] = authValue;
          }

          return safeFetch(preparedReq.url, {
            baseUrl: validatedUrl.origin,
            method: preparedReq.method ?? job.http_method,
            headers: Object.keys(finalHeaders).length > 0 ? finalHeaders : undefined,
            body: preparedReq.body ?? undefined,
            timeoutMs: effectiveTimeoutMs,
            maxBytes: spec.maxBytes,
            maxRedirects: isWholesale ? 0 : (spec.maxRedirects ?? 0),
            allowCrossOriginRedirects: isWholesale ? false : spec.allowCrossOriginRedirects === true,
            fetchImpl: opts.fetchImpl ?? defaultFetchImpl,
            resolveDns
          });
        };

        // Shared static-dataset cache path (e.g. OFAC SDN CSV) with single-flight dedup
        if (spec.datasetCache) {
          const dc = spec.datasetCache;
          const datasetKey = buildCacheKey({
            slug: spec.slug,
            method: job.http_method,
            url: safeUrlString,
            body: job.body
          });

          const existing = datasetStore.get(datasetKey);
          if (existing) {
            if (nowFn() < existing.expiresAt) {
              let result: unknown;
              try {
                result = dc.queryDataset(existing.dataset, validatedParams);
              } catch {
                throw new VendorError('PARSE_ERROR', `Failed to query dataset for "${spec.slug}"`);
              }
              return new Response(JSON.stringify(result), {
                status: 200,
                headers: { 'content-type': 'application/json', 'x-402index-cache': 'HIT' }
              });
            }
            datasetStore.delete(datasetKey);
          }

          let inFlight = datasetInFlight.get(datasetKey);
          if (!inFlight) {
            const loadPromise = (async () => {
              await rateLimiter.acquire(bucketKey, spec.rateLimit);
              const res = await executeUpstreamFetch();
              if (!res.ok) {
                throw new VendorError('UPSTREAM_HTTP_ERROR', `Upstream returned HTTP ${res.status}`, {
                  status: res.status
                });
              }
              let dataset: unknown;
              try {
                dataset = dc.parseDataset(
                  { status: res.status, headers: res.headers, url: safeUrlString },
                  res.bodyText
                );
              } catch (err) {
                if (err instanceof VendorError) throw err;
                throw new VendorError('PARSE_ERROR', `Failed to parse upstream response for "${spec.slug}"`);
              }
              datasetStore.set(datasetKey, {
                dataset,
                expiresAt: nowFn() + dc.ttlMs
              });
              return dataset;
            })();
            const tracked = loadPromise.finally(() => {
              if (datasetInFlight.get(datasetKey) === tracked) {
                datasetInFlight.delete(datasetKey);
              }
            });
            datasetInFlight.set(datasetKey, tracked);
            inFlight = tracked;
          }

          const dataset = await inFlight;
          let result: unknown;
          try {
            result = dc.queryDataset(dataset, validatedParams);
          } catch {
            throw new VendorError('PARSE_ERROR', `Failed to query dataset for "${spec.slug}"`);
          }

          return new Response(JSON.stringify(result), {
            status: 200,
            headers: { 'content-type': 'application/json', 'x-402index-cache': 'MISS' }
          });
        }
        const cacheTtlMs = spec.cacheTtlMs ?? 0;
        const cacheKey = buildCacheKey({
          slug: spec.slug,
          method: job.http_method,
          url: safeUrlString,
          body: job.body,
          ...(validatedParams !== undefined && !spec.postProcess ? { params: validatedParams } : {})
        });

        // Cache check MUST happen BEFORE rate limiting so cache hits bypass the limiter
        if (cacheTtlMs > 0) {
          const cached = cache.get(cacheKey);
          if (cached !== undefined) {
            let output: unknown = cached;
            if (spec.postProcess) {
              try {
                output = spec.postProcess(cached, validatedParams);
              } catch {
                throw new VendorError('PARSE_ERROR', `Failed to post-process cached response for "${spec.slug}"`);
              }
            }
            return new Response(JSON.stringify(output), {
              status: 200,
              headers: { 'content-type': 'application/json', 'x-402index-cache': 'HIT' }
            });
          }
        }

        await rateLimiter.acquire(bucketKey, spec.rateLimit);

        const res = await executeUpstreamFetch();

        const statusAccepted = res.ok || (spec.acceptedStatuses?.includes(res.status) ?? false);
        if (!statusAccepted) {
          throw new VendorError('UPSTREAM_HTTP_ERROR', `Upstream returned HTTP ${res.status}`, {
            status: res.status
          });
        }

        let parsed: unknown;
        try {
          parsed = spec.parseResponse(
            { status: res.status, headers: res.headers, url: safeUrlString },
            res.bodyText,
            validatedParams
          );
        } catch (err) {
          if (err instanceof VendorError) throw err;
          throw new VendorError('PARSE_ERROR', `Failed to parse upstream response for "${spec.slug}"`);
        }

        // Never cache non-2xx accepted responses (e.g. 404 negative lookups)
        if (res.ok && cacheTtlMs > 0) {
          cache.set(cacheKey, parsed, cacheTtlMs);
        }

        let output: unknown = parsed;
        if (spec.postProcess) {
          try {
            output = spec.postProcess(parsed, validatedParams);
          } catch {
            throw new VendorError('PARSE_ERROR', `Failed to post-process upstream response for "${spec.slug}"`);
          }
        }

        return new Response(JSON.stringify(output), {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-402index-cache': 'MISS' }
        });
      } catch (err) {
        scrubError(err);
      }
    }
  };
}
