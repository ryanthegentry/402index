import type { PaymentRequest } from '../settlement/index.js';
import type { Candidate } from '../quote.js';
import type { ResolveDnsFn } from '../vendors/safe-fetch.js';
import {
  createVendorRegistry,
  type UpstreamRateLimiter,
  type VendorCache,
  type VendorRegistry
} from '../vendors/registry.js';
import type { ZeroCogsApiKeys } from '../vendors/zero-cogs/index.js';
import { createDirectL402Route } from './direct-l402.js';
import { createDirectMppRoute } from './direct-mpp.js';
import { createDirectX402Route } from './direct-x402.js';
import { createL402SpaceRoute } from './l402space.js';
import { createSaasResellerRoute } from './saas-reseller.js';
import type { DirectProbeResult } from './safe-direct-fetch.js';

// The route answers "who quotes the price, and where do I redeem"; the
// adapter answers "how do I pay". Direct-L402 and gateway-L402 are two routes
// over one adapter; direct-x402 and direct-mpp ride Base USDC and Tempo USDC.e.

const STRIPPED_PAYMENT_HEADERS = new Set([
  'authorization',
  'payment-signature',
  'x-payment',
  'payment-authorization'
]);

export type StructuredParams = Record<string, unknown> | unknown[];

export interface UpstreamRequest {
  url: string;
  method: string;
  body?: string;
  headers?: Record<string, string>;
  idempotencyKey?: string;
  rawInput?: string;
  params?: StructuredParams;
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
  cogsUsd?: number;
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
  principal?: string;
}

export interface BuildRoutesOptions {
  vendorRegistry?: VendorRegistry;
  vendorKeys?: Record<string, string>;
  privacyTenantSalt?: string;
  privacyTenantEpoch?: string;
  openMeteoCommercialApiKey?: string;
  zeroCogsKeys?: ZeroCogsApiKeys;
  fetchImpl?: typeof fetch;
  resolveDns?: ResolveDnsFn;
  cache?: VendorCache;
  rateLimiter?: UpstreamRateLimiter;
  nowMs?: () => number;
}

export interface RouteQuoteContext {
  fetchImpl: typeof fetch;
  directProbe?: () => Promise<DirectProbeResult>;
  nowMs?: () => number;
  timeoutMs?: number;
  excludedHost?: string | null;
}

export interface Route {
  name: string;
  supports(candidate: Candidate): boolean;
  quote(candidate: Candidate, req: UpstreamRequest, ctx: RouteQuoteContext): Promise<RouteQuote>;
  redeem(
    job: RedeemJob,
    settlement: { proof: string },
    opts: { timeoutMs: number; fetchImpl: typeof fetch; excludedHost?: string | null }
  ): Promise<Response>;
}

const FACTORIES: Record<string, (opts?: BuildRoutesOptions) => Route> = {
  'direct-l402': (opts) => createDirectL402Route({ resolveDns: opts?.resolveDns }),
  'direct-x402': (opts) => createDirectX402Route({ resolveDns: opts?.resolveDns }),
  'direct-mpp': (opts) => createDirectMppRoute({ resolveDns: opts?.resolveDns }),
  'l402space': (opts) => createL402SpaceRoute({ resolveDns: opts?.resolveDns }),
  'saas-reseller': (opts) =>
    createSaasResellerRoute({
      registry: opts?.vendorRegistry ?? createVendorRegistry(),
      vendorKeys: opts?.vendorKeys,
      privacyTenantSalt: opts?.privacyTenantSalt,
      privacyTenantEpoch: opts?.privacyTenantEpoch,
      openMeteoCommercialApiKey: opts?.openMeteoCommercialApiKey,
      zeroCogsKeys: opts?.zeroCogsKeys,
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

export function mergeQuoteHeaders(
  reqHeaders: Record<string, string> | undefined,
  hasBody: boolean
): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  if (reqHeaders) {
    for (const [k, v] of Object.entries(reqHeaders)) {
      if (typeof v !== 'string') continue;
      const lower = k.toLowerCase();
      if (STRIPPED_PAYMENT_HEADERS.has(lower) || lower === 'idempotency-key') continue;
      if (hasBody && lower === 'content-type') continue;
      out[k] = v;
    }
  }
  if (hasBody) {
    out['content-type'] = 'application/json';
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function buildRedeemQuoteHeaders(
  reqHeaders: Record<string, string> | undefined,
  idempotencyKey: string | undefined
): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  if (reqHeaders) {
    for (const [k, v] of Object.entries(reqHeaders)) {
      if (typeof v !== 'string') continue;
      const lower = k.toLowerCase();
      if (STRIPPED_PAYMENT_HEADERS.has(lower) || lower === 'idempotency-key') continue;
      out[k] = v;
    }
  }
  if (typeof idempotencyKey === 'string' && idempotencyKey.trim().length > 0) {
    out['Idempotency-Key'] = idempotencyKey.trim();
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function mergePaymentRedeemHeaders(
  jobHeaders: Record<string, string> | null | undefined,
  paymentHeaders: Record<string, string>,
  hasBody: boolean
): Record<string, string> {
  const out: Record<string, string> = {};
  if (jobHeaders) {
    for (const [k, v] of Object.entries(jobHeaders)) {
      if (typeof v !== 'string') continue;
      const lower = k.toLowerCase();
      if (STRIPPED_PAYMENT_HEADERS.has(lower)) continue;
      if (hasBody && lower === 'content-type') continue;
      out[k] = v;
    }
  }
  return {
    ...out,
    ...paymentHeaders,
    ...(hasBody ? { 'content-type': 'application/json' } : {})
  };
}

export function mergeRedeemHeaders(
  jobHeaders: Record<string, string> | null | undefined,
  credential: string,
  proof: string,
  hasBody: boolean
): Record<string, string> {
  return mergePaymentRedeemHeaders(
    jobHeaders,
    { Authorization: `L402 ${credential}:${proof}` },
    hasBody
  );
}
