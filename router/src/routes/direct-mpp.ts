import type { Route, RouteQuote, UpstreamRequest } from './index.js';
import { buildRedeemQuoteHeaders, mergePaymentRedeemHeaders } from './index.js';
import { fetchWithSafeRedirects, probeDirect402 } from './safe-direct-fetch.js';
import { isWaveASettleableCandidate, type Candidate } from '../quote.js';
import { parseMppChallenges } from '../challenge.js';
import type { ResolveDnsFn } from '../vendors/safe-fetch.js';

export interface DirectMppRouteOptions {
  resolveDns?: ResolveDnsFn;
}

function supportsMppOrDual(candidate: Candidate): boolean {
  const tier = candidate.resaleTier?.toLowerCase();
  if (tier === 'zero_cogs_public' || tier === 'commercial_wholesale') {
    return false;
  }
  if (!isWaveASettleableCandidate(candidate)) {
    return false;
  }
  if (Array.isArray(candidate.rails) && candidate.rails.length > 0) {
    return candidate.rails.some((r) => {
      if (typeof r !== 'string') return false;
      const lower = r.trim().toLowerCase();
      return lower === 'mpp' || lower === 'x402' || lower === 'both';
    });
  }
  if (typeof candidate.protocol === 'string' && candidate.protocol.trim().length > 0) {
    const proto = candidate.protocol.trim().toLowerCase();
    return proto === 'mpp' || proto === 'x402' || proto === 'both';
  }
  return false;
}

export function createDirectMppRoute(routeOpts?: DirectMppRouteOptions): Route {
  const resolveDns = routeOpts?.resolveDns;

  return {
    name: 'direct-mpp',
    supports: supportsMppOrDual,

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
        throw new Error(`direct-mpp quote: upstream answered ${probe.status}, not 402`);
      }

      const www = probe.headers.get('www-authenticate') ?? '';
      const challenges = parseMppChallenges(www);
      if (challenges.length === 0) {
        throw new Error('direct-mpp quote: no valid Tempo mainnet USDC.e MPP charge challenge in WWW-Authenticate');
      }
      const parsed = challenges[0];

      const redeemHeadersOut = buildRedeemQuoteHeaders(req.headers, req.idempotencyKey);
      return {
        route: 'direct-mpp',
        paymentRequest: {
          rail: 'mpp',
          network: parsed.network,
          asset: parsed.asset,
          amount: parsed.amount,
          amountSats: null,
          amountUsd: parsed.amountUsd,
          payTo: parsed.payTo,
          credential: parsed.credential,
          raw: parsed.raw,
          expiresAt: parsed.expiresAt
        },
        redeemUrl: probe.finalUrl,
        httpMethod: req.method,
        body: req.body,
        ...(redeemHeadersOut ? { headers: redeemHeadersOut } : {}),
        credentialKind: 'token'
      };
    },

    async redeem(job, settlement, opts): Promise<Response> {
      const customHeader = typeof job.credential === 'string' ? job.credential.trim() : '';
      const headerName = /^payment-authorization$/i.test(customHeader) ? customHeader : 'Authorization';
      const headers = mergePaymentRedeemHeaders(
        job.headers,
        { [headerName]: settlement.proof },
        Boolean(job.body)
      );
      const { res } = await fetchWithSafeRedirects(job.redeem_url, {
        method: job.http_method,
        headers,
        body: job.body ?? undefined,
        signal: AbortSignal.timeout(opts.timeoutMs),
        fetchImpl: opts.fetchImpl,
        resolveDns,
        blockCrossOriginRedirects: true,
        excludedHost: opts.excludedHost
      });
      return res;
    }
  };
}
