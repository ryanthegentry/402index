import type { Route, RouteQuote, UpstreamRequest } from './index.js';
import { buildRedeemQuoteHeaders, mergeQuoteHeaders, mergeRedeemHeaders } from './index.js';
import { fetchQuote, isWaveASettleableCandidate, type Candidate } from '../quote.js';
import type { ResolveDnsFn } from '../vendors/safe-fetch.js';
import { RequestBuildError } from '../request-builder.js';
import { fetchWithSafeRedirects, isUrlExcluded } from './safe-direct-fetch.js';

// The gateway route: l402.space wraps the upstream, re-quotes with its markup,
// and settles the upstream's own rail. Breadth (x402/MPP upstreams reachable
// over Lightning) at a measured 16% premium — and the delivery record accrues
// to the gateway, which is what the direct route exists to hedge.
export function createL402SpaceRoute(routeOpts?: { resolveDns?: ResolveDnsFn }): Route {
  const resolveDns = routeOpts?.resolveDns;
  return {
    name: 'l402space',
    supports: (candidate: Candidate) => {
      const tier = candidate.resaleTier?.toLowerCase();
      if (tier === 'zero_cogs_public' || tier === 'commercial_wholesale') {
        return false;
      }
      return isWaveASettleableCandidate(candidate);
    },

    async quote(_candidate: Candidate, req: UpstreamRequest, ctx): Promise<RouteQuote> {
      if (ctx.excludedHost && isUrlExcluded(req.url, ctx.excludedHost)) {
        throw new RequestBuildError('SELF_ROUTING_BLOCKED', 'Refused l402space quote for excluded host');
      }
      const quoteHeaders = mergeQuoteHeaders(req.headers, Boolean(req.body));
      const q = await fetchQuote(req.url, {
        method: req.method,
        body: req.body,
        headers: quoteHeaders,
        fetchImpl: ctx.fetchImpl,
        timeoutMs: ctx.timeoutMs,
        resolveDns
      });
      if (ctx.excludedHost && isUrlExcluded(q.wrappedUrl, ctx.excludedHost)) {
        throw new RequestBuildError('SELF_ROUTING_BLOCKED', 'Refused l402space wrapped URL on excluded host');
      }
      const redeemHeadersOut = buildRedeemQuoteHeaders(req.headers, req.idempotencyKey);
      return {
        route: 'l402space',
        paymentRequest: {
          rail: 'l402',
          network: 'lightning',
          asset: 'BTC',
          amount: String(q.amountSats),
          amountSats: q.amountSats,
          payTo: null,
          credential: q.token,
          raw: q.invoice,
          expiresAt: null
        },
        redeemUrl: q.wrappedUrl,
        httpMethod: req.method,
        body: req.body,
        ...(redeemHeadersOut ? { headers: redeemHeadersOut } : {}),
        credentialKind: 'token'
      };
    },

    async redeem(job, settlement, opts): Promise<Response> {
      const headers = mergeRedeemHeaders(
        job.headers,
        job.credential,
        settlement.proof,
        Boolean(job.body)
      );
      const { res } = await fetchWithSafeRedirects(job.redeem_url, {
        method: job.http_method,
        headers,
        body: job.body ?? undefined,
        signal: AbortSignal.timeout(opts.timeoutMs),
        fetchImpl: opts.fetchImpl,
        resolveDns,
        maxRedirects: 0,
        blockCrossOriginRedirects: true,
        excludedHost: opts.excludedHost
      });
      return res;
    }
  };
}
