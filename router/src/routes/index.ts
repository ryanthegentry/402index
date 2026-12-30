import type { PaymentRequest } from '../settlement/index.js';
import type { Candidate } from '../quote.js';
import type { ResolveDnsFn } from '../vendors/safe-fetch.js';
import {
  createVendorRegistry,
  type UpstreamRateLimiter,
  type VendorCache,
  type VendorRegistry
} from '../vendors/registry.js';
import { createDirectL402Route } from './direct-l402.js';
import { createL402SpaceRoute } from './l402space.js';
import { createSaasResellerRoute } from './saas-reseller.js';

// The route answers "who quotes the price, and where do I redeem"; the
// adapter answers "how do I pay". Direct-L402 and gateway-L402 are two routes
// over one adapter; a future gateway-x402-out is one route over another.

export interface UpstreamRequest {
  url: string;
  method: string;
  body?: string;
  rawInput?: string;
  params?: Record<string, unknown>;
}

export interface RouteQuote {
  route: string;
  paymentRequest: PaymentRequest;
  redeemUrl: string;
  httpMethod: string;
  body?: string;
  headers?: Record<string, string>;
  params?: Record<string, unknown>;
  inputSchema?: Record<string, unknown>;
  wrapperParams?: Record<string, unknown>;
  credentialKind: 'macaroon' | 'token';
}

export interface RedeemJob {
  redeem_url: string;
  http_method: string;
  body: string | null;
  credential: string;
  headers?: Record<string, string> | null;
  wrapper_params?: Record<string, unknown> | null;
  params?: Record<string, unknown> | null;
}

export interface BuildRoutesOptions {
  vendorRegistry?: VendorRegistry;
  fetchImpl?: typeof fetch;
  resolveDns?: ResolveDnsFn;
  cache?: VendorCache;
  rateLimiter?: UpstreamRateLimiter;
  nowMs?: () => number;
}

export interface Route {
  name: string;
  supports(candidate: Candidate): boolean;
  quote(candidate: Candidate, req: UpstreamRequest, ctx: { fetchImpl: typeof fetch }): Promise<RouteQuote>;
  redeem(job: RedeemJob, settlement: { proof: string }, opts: { timeoutMs: number; fetchImpl: typeof fetch }): Promise<Response>;
}

const FACTORIES: Record<string, (opts?: BuildRoutesOptions) => Route> = {
  'direct-l402': () => createDirectL402Route(),
  'l402space': () => createL402SpaceRoute(),
  'saas-reseller': (opts) =>
    createSaasResellerRoute({
      registry: opts?.vendorRegistry ?? createVendorRegistry(),
      fetchImpl: opts?.fetchImpl,
      resolveDns: opts?.resolveDns,
      cache: opts?.cache,
      rateLimiter: opts?.rateLimiter,
      nowMs: opts?.nowMs
    })
};

export function buildRoutes(order: string[], opts?: BuildRoutesOptions): Route[] {
  return order.map((name) => {
    const factory = FACTORIES[name];
    if (!factory) throw new Error(`unknown route "${name}" in ROUTER_ROUTE_ORDER`);
    return factory(opts);
  });
}

export function redeemHeaders(credential: string, proof: string, hasBody: boolean): Record<string, string> {
  return {
    Authorization: `L402 ${credential}:${proof}`,
    ...(hasBody ? { 'content-type': 'application/json' } : {})
  };
}
