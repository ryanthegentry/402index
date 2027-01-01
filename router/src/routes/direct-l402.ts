import type { Route, RouteQuote, UpstreamRequest } from './index.js';
import { buildRedeemQuoteHeaders, mergeRedeemHeaders } from './index.js';
import { fetchWithSafeRedirects, probeDirect402 } from './safe-direct-fetch.js';
import type { Candidate } from '../quote.js';
import { parseL402Challenge } from '../challenge.js';
import type { ResolveDnsFn } from '../vendors/safe-fetch.js';

export interface DirectL402RouteOptions {
  resolveDns?: ResolveDnsFn;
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
      const tier = candidate.resaleTier?.toLowerCase();
      if (tier === 'zero_cogs_public' || tier === 'commercial_wholesale') {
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
      const probe = ctx.directProbe
        ? await ctx.directProbe()
        : await probeDirect402(req, {
            fetchImpl: ctx.fetchImpl,
            resolveDns,
            timeoutMs: ctx.timeoutMs,
            excludedHost: ctx.excludedHost
          });
      if (probe.status !== 402) {
        throw new Error(`direct quote: upstream answered ${probe.status}, not 402`);
      }
      const www = probe.headers.get('www-authenticate') ?? '';
      let body: unknown = null;
      if (probe.bodyText.trim().length > 0) {
        try {
          body = JSON.parse(probe.bodyText);
        } catch {
          body = null; // text or empty bodies are fine; the bolt11 carries the amount
        }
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
        redeemUrl: probe.finalUrl,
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
        resolveDns,
        excludedHost: opts.excludedHost
      });
      return res;
    }
  };
}
