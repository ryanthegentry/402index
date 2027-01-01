import type { Route, RouteQuote, UpstreamRequest } from './index.js';
import { buildRedeemQuoteHeaders, mergePaymentRedeemHeaders } from './index.js';
import { fetchWithSafeRedirects, probeDirect402 } from './safe-direct-fetch.js';
import { isWaveASettleableCandidate, type Candidate } from '../quote.js';
import { BASE_X402_NETWORK, parseX402FromResponse } from '../challenge-x402.js';
import type { ResolveDnsFn } from '../vendors/safe-fetch.js';

export interface DirectX402RouteOptions {
  resolveDns?: ResolveDnsFn;
}

function supportsX402OrDual(candidate: Candidate): boolean {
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
      return lower === 'x402' || lower === 'mpp' || lower === 'both';
    });
  }
  if (typeof candidate.protocol === 'string' && candidate.protocol.trim().length > 0) {
    const proto = candidate.protocol.trim().toLowerCase();
    return proto === 'x402' || proto === 'mpp' || proto === 'both';
  }
  return false;
}

export function createDirectX402Route(routeOpts?: DirectX402RouteOptions): Route {
  const resolveDns = routeOpts?.resolveDns;

  return {
    name: 'direct-x402',
    supports: supportsX402OrDual,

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
        throw new Error(`direct-x402 quote: upstream answered ${probe.status}, not 402`);
      }

      const parsed = parseX402FromResponse({
        paymentRequiredHeader: probe.headers.get('payment-required'),
        bodyText: probe.bodyText,
        networks: [BASE_X402_NETWORK],
        nowMs: ctx.nowMs?.()
      });

      const redeemHeadersOut = buildRedeemQuoteHeaders(req.headers, req.idempotencyKey);
      return {
        route: 'direct-x402',
        paymentRequest: {
          rail: 'x402',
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
      const headerName = job.credential === 'x402-v1' ? 'X-PAYMENT' : 'PAYMENT-SIGNATURE';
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
