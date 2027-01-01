import { assertSafeUpstreamUrl, RequestBuildError } from '../request-builder.js';
import {
  buildAnonymizedUpstreamHeaders,
  UNIFORM_ROUTER_USER_AGENT
} from '../privacy/headers.js';
import type { ResolveDnsFn } from '../vendors/safe-fetch.js';
import type { UpstreamRequest } from './index.js';
import { mergeQuoteHeaders } from './index.js';

export const MAX_REDIRECT_HOPS = 5;
export const DEFAULT_QUOTE_TIMEOUT_MS = 15_000;
export const MAX_402_BODY_BYTES = 64 * 1024;

const CROSS_ORIGIN_SENSITIVE_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'payment-signature',
  'x-payment',
  'payment-authorization'
]);

export function normalizeHost(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.+$/, '');
}

export function isHostExcluded(hostname: string, excludedHost: string | null | undefined): boolean {
  if (!excludedHost) return false;
  const normExcluded = normalizeHost(excludedHost);
  if (!normExcluded) return false;
  const normHost = normalizeHost(hostname);
  if (!normHost) return false;
  return normHost === normExcluded || normHost.endsWith(`.${normExcluded}`);
}

export function isUrlExcluded(rawUrl: string, excludedHost: string | null | undefined): boolean {
  if (!excludedHost) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  return isHostExcluded(parsed.hostname, excludedHost);
}

export interface SafeDirectFetchOptions {
  method: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl: typeof fetch;
  resolveDns?: ResolveDnsFn;
  maxRedirects?: number;
  blockCrossOriginRedirects?: boolean;
  excludedHost?: string | null;
}

export interface DirectProbeResult {
  status: number;
  finalUrl: string;
  headers: Headers;
  bodyText: string;
}

export async function cancelBodyQuietly(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // ignore cleanup errors
  }
}

export async function readBoundedText(res: Response, maxBytes = MAX_402_BODY_BYTES): Promise<string> {
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`402 response body exceeded ${maxBytes} bytes`);
    }
    return text;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let completed = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        throw new Error(`402 response body exceeded ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    if (!completed) {
      try {
        await reader.cancel();
      } catch {
        // ignore cancel errors
      }
    }
    try {
      reader.releaseLock();
    } catch {
      // ignore release errors
    }
  }

  return Buffer.concat(chunks, totalBytes).toString('utf8');
}

export async function fetchWithSafeRedirects(
  initialUrl: string,
  opts: SafeDirectFetchOptions
): Promise<{ res: Response; finalUrl: string }> {
  let currentParsed = await assertSafeUpstreamUrl(initialUrl, { resolveDns: opts.resolveDns });
  if (opts.excludedHost && isHostExcluded(currentParsed.hostname, opts.excludedHost)) {
    throw new RequestBuildError(
      'SELF_ROUTING_BLOCKED',
      `Refused request to excluded host "${normalizeHost(currentParsed.hostname)}"`
    );
  }
  let currentUrl = initialUrl;
  let currentMethod = opts.method.toUpperCase();
  let currentBody = opts.body;
  let currentHeaders: Record<string, string> | undefined = buildAnonymizedUpstreamHeaders({
    routerHeaders: opts.headers,
    userAgent: UNIFORM_ROUTER_USER_AGENT
  });
  const signal =
    opts.signal ??
    (typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? AbortSignal.timeout(opts.timeoutMs)
      : undefined);

  const maxRedirects = opts.maxRedirects ?? MAX_REDIRECT_HOPS;

  for (let hop = 0; ; hop++) {
    const res = await opts.fetchImpl(currentUrl, {
      method: currentMethod,
      redirect: 'manual',
      ...(currentHeaders && Object.keys(currentHeaders).length > 0 ? { headers: currentHeaders } : {}),
      ...(currentBody !== undefined && currentMethod !== 'GET' && currentMethod !== 'HEAD'
        ? { body: currentBody }
        : {}),
      ...(signal ? { signal } : {})
    });

    if (res.status >= 300 && res.status < 400) {
      await cancelBodyQuietly(res);
      if (hop >= maxRedirects) {
        throw new RequestBuildError(
          'SSRF_BLOCKED',
          maxRedirects === 0
            ? 'Upstream redirects are not allowed'
            : `Exceeded maximum redirect hops (${maxRedirects})`
        );
      }
      const location = res.headers.get('location');
      if (!location || !location.trim()) {
        throw new RequestBuildError('SSRF_BLOCKED', 'Upstream redirect missing Location header');
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location.trim(), currentParsed);
      } catch {
        throw new RequestBuildError('SSRF_BLOCKED', 'Upstream redirect Location URL is invalid');
      }
      if (currentParsed.protocol === 'https:' && nextUrl.protocol === 'http:') {
        throw new RequestBuildError('SSRF_BLOCKED', 'Refused https to http redirect downgrade');
      }
      const validatedNext = await assertSafeUpstreamUrl(nextUrl.toString(), { resolveDns: opts.resolveDns });
      if (opts.excludedHost && isHostExcluded(validatedNext.hostname, opts.excludedHost)) {
        throw new RequestBuildError(
          'SELF_ROUTING_BLOCKED',
          `Refused redirect to excluded host "${normalizeHost(validatedNext.hostname)}"`
        );
      }

      if (validatedNext.origin !== currentParsed.origin) {
        if (opts.blockCrossOriginRedirects) {
          throw new RequestBuildError('SSRF_BLOCKED', 'Refused cross-origin redirect during payment redemption');
        }
        if (currentHeaders) {
          const stripped: Record<string, string> = {};
          for (const [k, v] of Object.entries(currentHeaders)) {
            if (CROSS_ORIGIN_SENSITIVE_HEADERS.has(k.toLowerCase())) continue;
            stripped[k] = v;
          }
          currentHeaders = stripped;
        }
      }

      if (res.status === 303) {
        currentMethod = 'GET';
        currentBody = undefined;
        if (currentHeaders) {
          const nextHeaders: Record<string, string> = {};
          for (const [k, v] of Object.entries(currentHeaders)) {
            if (k.toLowerCase() !== 'content-type') nextHeaders[k] = v;
          }
          currentHeaders = nextHeaders;
        }
      }

      currentParsed = validatedNext;
      currentUrl = validatedNext.toString();
      continue;
    }

    let finalUrl = currentUrl;
    if (typeof res.url === 'string' && res.url.trim().length > 0 && res.url !== currentUrl) {
      let reported: URL;
      try {
        reported = new URL(res.url);
      } catch {
        await cancelBodyQuietly(res);
        throw new RequestBuildError('SSRF_BLOCKED', 'Upstream response reported an invalid URL');
      }
      if (currentParsed.protocol === 'https:' && reported.protocol === 'http:') {
        await cancelBodyQuietly(res);
        throw new RequestBuildError('SSRF_BLOCKED', 'Refused https to http redirect downgrade');
      }
      const validatedReported = await assertSafeUpstreamUrl(res.url, { resolveDns: opts.resolveDns });
      if (opts.excludedHost && isHostExcluded(validatedReported.hostname, opts.excludedHost)) {
        await cancelBodyQuietly(res);
        throw new RequestBuildError(
          'SELF_ROUTING_BLOCKED',
          `Refused response from excluded host "${normalizeHost(validatedReported.hostname)}"`
        );
      }
      if (opts.blockCrossOriginRedirects && validatedReported.origin !== currentParsed.origin) {
        await cancelBodyQuietly(res);
        throw new RequestBuildError('SSRF_BLOCKED', 'Refused cross-origin redirect during payment redemption');
      }
      finalUrl = res.url;
    }

    return { res, finalUrl };
  }
}

export async function probeDirect402(
  req: UpstreamRequest,
  opts: {
    fetchImpl: typeof fetch;
    resolveDns?: ResolveDnsFn;
    timeoutMs?: number;
    excludedHost?: string | null;
  }
): Promise<DirectProbeResult> {
  const quoteHeaders = mergeQuoteHeaders(req.headers, Boolean(req.body));
  const { res, finalUrl } = await fetchWithSafeRedirects(req.url, {
    method: req.method,
    headers: quoteHeaders,
    body: req.body,
    timeoutMs: opts.timeoutMs ?? DEFAULT_QUOTE_TIMEOUT_MS,
    fetchImpl: opts.fetchImpl,
    resolveDns: opts.resolveDns,
    excludedHost: opts.excludedHost
  });
  if (res.status !== 402) {
    await cancelBodyQuietly(res);
    return {
      status: res.status,
      finalUrl,
      headers: res.headers,
      bodyText: ''
    };
  }
  const bodyText = await readBoundedText(res, MAX_402_BODY_BYTES);
  return {
    status: 402,
    finalUrl,
    headers: res.headers,
    bodyText
  };
}
