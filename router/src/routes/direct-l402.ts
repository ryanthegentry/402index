import type { Route, RouteQuote, UpstreamRequest } from './index.js';
import { buildRedeemQuoteHeaders, mergeQuoteHeaders, mergeRedeemHeaders } from './index.js';
import type { Candidate } from '../quote.js';
import { parseL402Challenge } from '../challenge.js';
import { assertSafeUpstreamUrl, RequestBuildError } from '../request-builder.js';
import type { ResolveDnsFn } from '../vendors/safe-fetch.js';

const MAX_REDIRECT_HOPS = 5;

export interface DirectL402RouteOptions {
  resolveDns?: ResolveDnsFn;
}

async function cancelBodyQuietly(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // ignore cleanup errors
  }
}

async function fetchWithSafeRedirects(
  initialUrl: string,
  opts: {
    method: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
    fetchImpl: typeof fetch;
    resolveDns?: ResolveDnsFn;
  }
): Promise<{ res: Response; finalUrl: string }> {
  let currentParsed = await assertSafeUpstreamUrl(initialUrl, { resolveDns: opts.resolveDns });
  let currentUrl = initialUrl;
  let currentMethod = opts.method.toUpperCase();
  let currentBody = opts.body;
  let currentHeaders = opts.headers ? { ...opts.headers } : undefined;

  for (let hop = 0; ; hop++) {
    const res = await opts.fetchImpl(currentUrl, {
      method: currentMethod,
      redirect: 'manual',
      ...(currentHeaders && Object.keys(currentHeaders).length > 0 ? { headers: currentHeaders } : {}),
      ...(currentBody !== undefined && currentMethod !== 'GET' && currentMethod !== 'HEAD'
        ? { body: currentBody }
        : {}),
      ...(opts.signal ? { signal: opts.signal } : {})
    });

    if (res.status >= 300 && res.status < 400) {
      await cancelBodyQuietly(res);
      if (hop >= MAX_REDIRECT_HOPS) {
        throw new RequestBuildError('SSRF_BLOCKED', `Exceeded maximum redirect hops (${MAX_REDIRECT_HOPS})`);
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

      if (validatedNext.origin !== currentParsed.origin && currentHeaders) {
        const stripped: Record<string, string> = {};
        for (const [k, v] of Object.entries(currentHeaders)) {
          const lower = k.toLowerCase();
          if (lower === 'authorization' || lower === 'proxy-authorization' || lower === 'cookie') {
            continue;
          }
          stripped[k] = v;
        }
        currentHeaders = stripped;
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
        throw new RequestBuildError('SSRF_BLOCKED', 'Upstream response reported an invalid URL');
      }
      if (currentParsed.protocol === 'https:' && reported.protocol === 'http:') {
        throw new RequestBuildError('SSRF_BLOCKED', 'Refused https to http redirect downgrade');
      }
      await assertSafeUpstreamUrl(res.url, { resolveDns: opts.resolveDns });
      finalUrl = res.url;
    }

    return { res, finalUrl };
  }
}

// Quotes from the upstream's own 402 and redeems at the upstream — no gateway
// in the middle. 16% cheaper on the one pair measured, and the leg that keeps
// the delivery record ours. Redirects are handled manually with per-hop SSRF
// validation, https->http downgrade blocking, and cross-origin Authorization stripping.
export function createDirectL402Route(routeOpts?: DirectL402RouteOptions): Route {
  const resolveDns = routeOpts?.resolveDns;

  return {
    name: 'direct-l402',
    supports(candidate: Candidate): boolean {
      if (candidate.resaleTier?.toLowerCase() === 'zero_cogs_public') {
        return false;
      }
      if (Array.isArray(candidate.rails) && candidate.rails.length > 0) {
        return candidate.rails.some((r) => typeof r === 'string' && r.trim().toLowerCase() === 'l402');
      }
      if (typeof candidate.protocol === 'string' && candidate.protocol.trim().length > 0) {
        const proto = candidate.protocol.trim().toLowerCase();
        return proto === 'l402' || proto === 'both';
      }
      return true;
    },

    async quote(_candidate: Candidate, req: UpstreamRequest, ctx): Promise<RouteQuote> {
      const quoteHeaders = mergeQuoteHeaders(req.headers, Boolean(req.body));
      const { res, finalUrl } = await fetchWithSafeRedirects(req.url, {
        method: req.method,
        headers: quoteHeaders,
        body: req.body,
        fetchImpl: ctx.fetchImpl,
        resolveDns
      });
      if (res.status !== 402) {
        throw new Error(`direct quote: upstream answered ${res.status}, not 402`);
      }
      const www = res.headers.get('www-authenticate') ?? '';
      let body: unknown = null;
      try {
        body = await res.json();
      } catch {
        body = null; // text or empty bodies are fine; the bolt11 carries the amount
      }
      const parsed = parseL402Challenge(www, body);
      const redeemHeadersOut = buildRedeemQuoteHeaders(req.headers, req.idempotencyKey);
      return {
        route: 'direct-l402',
        paymentRequest: {
          rail: 'l402',
          network: 'lightning',
          asset: 'BTC',
          amount: String(parsed.amountSats),
          amountSats: parsed.amountSats,
          payTo: null,
          credential: parsed.credential,
          raw: parsed.invoice,
          expiresAt: parsed.expiresAt // epoch milliseconds
        },
        redeemUrl: finalUrl,
        httpMethod: req.method,
        body: req.body,
        ...(redeemHeadersOut ? { headers: redeemHeadersOut } : {}),
        credentialKind: parsed.credentialKind
      };
    },

    async redeem(job, settlement, opts): Promise<Response> {
      const headers = mergeRedeemHeaders(job.headers, job.credential, settlement.proof, Boolean(job.body));
      const { res } = await fetchWithSafeRedirects(job.redeem_url, {
        method: job.http_method,
        headers,
        body: job.body ?? undefined,
        signal: AbortSignal.timeout(opts.timeoutMs),
        fetchImpl: opts.fetchImpl,
        resolveDns
      });
      return res;
    }
  };
}
