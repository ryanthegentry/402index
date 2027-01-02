import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  VendorError,
  buildCacheKey,
  createUpstreamRateLimiter,
  createVendorCache,
  createVendorRegistry
} from '../dist/vendors/registry.js';
import { validateUpstreamUrl } from '../dist/vendors/safe-fetch.js';
import { registerCryptoMarketWrappers } from '../dist/vendors/zero-cogs/crypto-markets.js';
import { createSaasResellerRoute } from '../dist/routes/saas-reseller.js';
import { loadConfig } from '../dist/config.js';
import { createRouterApp } from '../dist/index.js';
import { fakeBilling, callInvoke } from './helpers/invoke-harness.js';

const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];
const NOOP_RATE_LIMITER = { async acquire() {} };
const STATE_KEY = 'ef'.repeat(32);

const EXPECTED_WRAPPERS = [
  { slug: 'hyperliquid-mids', capability: 'finance-pricing', priceUsd: 0.005, cacheTtlMs: 5_000 },
  { slug: 'hyperliquid-perp-meta', capability: 'finance-pricing', priceUsd: 0.01, cacheTtlMs: 10_000 },
  { slug: 'hyperliquid-candles', capability: 'finance-pricing', priceUsd: 0.01, cacheTtlMs: 15_000 },
  { slug: 'polymarket-markets', capability: 'prediction-markets', priceUsd: 0.01, cacheTtlMs: 30_000 },
  { slug: 'polymarket-events', capability: 'prediction-markets', priceUsd: 0.01, cacheTtlMs: 30_000 },
  { slug: 'polymarket-orderbook', capability: 'prediction-markets', priceUsd: 0.005, cacheTtlMs: 5_000 },
  { slug: 'mempool-fees', capability: 'onchain-data', priceUsd: 0.005, cacheTtlMs: 15_000 },
  { slug: 'mempool-tx', capability: 'onchain-data', priceUsd: 0.005, cacheTtlMs: 30_000 },
  { slug: 'mempool-address', capability: 'onchain-data', priceUsd: 0.005, cacheTtlMs: 15_000 },
  { slug: 'evm-rpc-address', capability: 'onchain-data', priceUsd: 0.01, cacheTtlMs: 15_000 },
  { slug: 'blockscout-address', capability: 'onchain-data', priceUsd: 0.01, cacheTtlMs: 15_000 },
  { slug: 'blockscout-tx', capability: 'onchain-data', priceUsd: 0.01, cacheTtlMs: 30_000 },
  { slug: 'honeypot-token-check', capability: 'token-security', priceUsd: 0.02, cacheTtlMs: 60_000 },
  { slug: 'web3bio-profile', capability: 'domain-intel', priceUsd: 0.01, cacheTtlMs: 60_000 },
  { slug: 'ensdata-resolve', capability: 'domain-intel', priceUsd: 0.005, cacheTtlMs: 60_000 },
  { slug: 'lifi-quote', capability: 'onchain-data', priceUsd: 0.01, cacheTtlMs: 0 }
];

function makeCandidate(spec) {
  return {
    id: spec.slug,
    name: spec.name,
    url: spec.upstreamBaseUrl,
    priceSats: 0,
    latencyMs: 50,
    httpMethod: spec.httpMethod,
    score: 1,
    fallback: false,
    degradedRoutes: [],
    belowCatalogFloor: false,
    resaleTier: 'zero_cogs_public',
    wrapperSlug: spec.slug
  };
}

async function quoteAndRedeem(route, registry, slug, rawParams, fetchImpl, opts = {}) {
  const spec = registry.get(slug);
  assert.ok(spec, `Wrapper "${slug}" must be registered`);
  const candidate = makeCandidate(spec);
  const req = opts.asQueryParams
    ? {
        url: `${spec.upstreamBaseUrl}?${new URLSearchParams(rawParams).toString()}`,
        method: spec.httpMethod
      }
    : {
        url: spec.upstreamBaseUrl,
        method: spec.httpMethod,
        rawInput: JSON.stringify(rawParams)
      };

  const quote = await route.quote(candidate, req, { fetchImpl });
  const res = await route.redeem(
    {
      redeem_url: quote.redeemUrl,
      http_method: quote.httpMethod,
      body: quote.body ?? null,
      credential: quote.paymentRequest.credential,
      headers: quote.headers ?? null,
      wrapper_params: quote.wrapperParams ?? null
    },
    { proof: `zero-cogs:${slug}:${'0'.repeat(64)}` },
    { timeoutMs: 5_000, fetchImpl }
  );
  return { quote, res, data: await res.json() };
}

// =========================================================================
// 1. Registry Registration, Canonical Metadata & Core Multi-Origin/Cache APIs
// =========================================================================

describe('1. Wave 1B registration, metadata, multi-origin validation & buildCacheKey', () => {
  test('registerCryptoMarketWrappers registers all 16 slugs with canonical metadata and shared host rate limits', () => {
    const registry = createVendorRegistry();
    registerCryptoMarketWrappers(registry);

    const listed = registry.list();
    assert.equal(listed.length, 16);

    for (const expected of EXPECTED_WRAPPERS) {
      const spec = registry.get(expected.slug);
      assert.ok(spec, `Missing wrapper ${expected.slug}`);
      assert.equal(spec.capability, expected.capability);
      assert.equal(spec.priceUsd, expected.priceUsd);
      assert.equal(spec.cacheTtlMs, expected.cacheTtlMs);
      assert.equal(spec.cogsUsd, 0);
      assert.equal(spec.resaleTier, 'zero_cogs_public');
    }

    // Sibling wrappers sharing a host must share identical rateLimit configs
    assert.deepEqual(registry.get('hyperliquid-mids').rateLimit, registry.get('hyperliquid-perp-meta').rateLimit);
    assert.deepEqual(registry.get('hyperliquid-mids').rateLimit, registry.get('hyperliquid-candles').rateLimit);
    assert.deepEqual(registry.get('polymarket-markets').rateLimit, registry.get('polymarket-events').rateLimit);
    assert.deepEqual(registry.get('mempool-fees').rateLimit, registry.get('mempool-tx').rateLimit);
    assert.deepEqual(registry.get('mempool-fees').rateLimit, registry.get('mempool-address').rateLimit);
    assert.deepEqual(registry.get('blockscout-address').rateLimit, registry.get('blockscout-tx').rateLimit);
    assert.equal(registry.get('blockscout-address').rateLimit.bucketKey, undefined);
    assert.equal(registry.get('blockscout-tx').rateLimit.bucketKey, undefined);

    const evmRpc = registry.get('evm-rpc-address');
    assert.equal(evmRpc.name, 'Public EVM RPC Address Lookup');
    assert.equal(evmRpc.provider, 'Public EVM RPC');
    assert.equal(evmRpc.privacyTier, 'green');
    assert.equal(evmRpc.httpMethod, 'POST');
    assert.equal(evmRpc.maxRedirects, 0);
    assert.equal(evmRpc.allowCrossOriginRedirects, false);
    assert.equal(evmRpc.upstreamBaseUrl, 'https://ethereum-rpc.publicnode.com');
    assert.deepEqual(evmRpc.allowedBaseUrls, [
      'https://mainnet.base.org',
      'https://mainnet.optimism.io',
      'https://arb1.arbitrum.io',
      'https://polygon-bor-rpc.publicnode.com'
    ]);
    assert.equal(evmRpc.rateLimit.bucketKey, undefined);
  });

  test('validateUpstreamUrl supports multi-origin allowlist and registry rejects unsafe allowedBaseUrls', async () => {
    const allowed = ['https://eth.blockscout.com', 'https://base.blockscout.com'];
    const ok = await validateUpstreamUrl('https://base.blockscout.com/api/v2/addresses/0x1', allowed, {
      resolveDns: PUBLIC_DNS
    });
    assert.equal(ok.origin, 'https://base.blockscout.com');

    await assert.rejects(
      () => validateUpstreamUrl('https://evil.example.com/api/v2/addresses/0x1', allowed, { resolveDns: PUBLIC_DNS }),
      (err) => err instanceof VendorError && err.code === 'SSRF_BLOCKED'
    );

    await assert.rejects(
      () => validateUpstreamUrl('https://eth.blockscout.com/api', [], { resolveDns: PUBLIC_DNS }),
      (err) => err instanceof VendorError && err.code === 'SSRF_BLOCKED'
    );

    // Registry must validate allowedBaseUrls at register() time
    const registry = createVendorRegistry();
    registerCryptoMarketWrappers(registry);
    const validBase = registry.get('blockscout-address');
    const badRegistry = createVendorRegistry();
    assert.throws(
      () =>
        badRegistry.register({
          ...validBase,
          slug: 'bad-allowed-base',
          allowedBaseUrls: ['http://insecure.blockscout.com']
        }),
      (err) => err instanceof VendorError && err.code === 'SSRF_BLOCKED'
    );
    assert.throws(
      () =>
        badRegistry.register({
          ...validBase,
          slug: 'bad-empty-allowed',
          allowedBaseUrls: []
        }),
      (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR'
    );
  });

  test('buildCacheKey preserves 4-element tuple without params and separates by canonical params when provided', () => {
    const kNoParams = buildCacheKey({
      slug: 'hyperliquid-mids',
      method: 'POST',
      url: 'https://api.hyperliquid.xyz/info',
      body: '{"type":"allMids"}'
    });
    assert.equal(JSON.parse(kNoParams).length, 4);

    const kBtc = buildCacheKey({
      slug: 'hyperliquid-mids',
      method: 'POST',
      url: 'https://api.hyperliquid.xyz/info',
      body: '{"type":"allMids"}',
      params: { coin: 'BTC' }
    });
    const kEth = buildCacheKey({
      slug: 'hyperliquid-mids',
      method: 'POST',
      url: 'https://api.hyperliquid.xyz/info',
      body: '{"type":"allMids"}',
      params: { coin: 'ETH' }
    });
    const kAll = buildCacheKey({
      slug: 'hyperliquid-mids',
      method: 'POST',
      url: 'https://api.hyperliquid.xyz/info',
      body: '{"type":"allMids"}',
      params: {}
    });
    assert.equal(JSON.parse(kBtc).length, 5);
    assert.notEqual(kBtc, kEth);
    assert.notEqual(kBtc, kAll);
    assert.notEqual(kBtc, kNoParams);
  });
});

// =========================================================================
// 2. Blockscout V2 Multi-Chain SSRF, Per-Host Buckets & Wei Preservation
// =========================================================================

describe('2. Blockscout V2 multi-chain wrappers', () => {
  const VALID_ADDR = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';
  const VALID_TX = '0x' + 'ab'.repeat(32);

  test('all 5 Blockscout chains succeed end-to-end, preserve wei strings, and tolerate null to on contract creation', async () => {
    const registry = createVendorRegistry();
    registerCryptoMarketWrappers(registry);
    const seenBuckets = [];
    const route = createSaasResellerRoute({
      registry,
      resolveDns: PUBLIC_DNS,
      rateLimiter: {
        async acquire(bucketKey) {
          seenBuckets.push(bucketKey);
        }
      }
    });

    const seenUrls = [];
    const hugeWei = '12345678901234567890123456789012345678';
    const fetchImpl = async (url) => {
      const u = String(url);
      seenUrls.push(u);
      if (u.includes('/api/v2/addresses/')) {
        return new Response(
          JSON.stringify({
            hash: VALID_ADDR,
            name: 'Vitalik',
            coin_balance: hugeWei,
            exchange_rate: '3200.50',
            is_contract: false,
            is_verified: false,
            has_tokens: true,
            has_token_transfers: true,
            ens_domain_name: 'vitalik.eth',
            block_number_balance_updated_at: 21000000
          }),
          { status: 200 }
        );
      }
      if (u.includes('/api/v2/transactions/')) {
        return new Response(
          JSON.stringify({
            hash: VALID_TX,
            status: 'ok',
            result: 'success',
            method: null,
            block_number: 21000001,
            timestamp: '2026-01-01T00:00:00.000000Z',
            from: { hash: VALID_ADDR },
            to: null,
            created_contract: { hash: '0x' + '11'.repeat(20) },
            value: hugeWei,
            fee: { value: '2100000000000000000001' },
            gas_used: '210000',
            gas_limit: '300000',
            gas_price: '99999999999999999999',
            nonce: 42,
            confirmations: 10
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected URL: ${u}`);
    };

    const expectedHosts = {
      ethereum: 'eth.blockscout.com',
      base: 'base.blockscout.com',
      optimism: 'optimism.blockscout.com',
      arbitrum: 'arbitrum.blockscout.com',
      polygon: 'polygon.blockscout.com'
    };

    for (const [chain, host] of Object.entries(expectedHosts)) {
      const addrOut = await quoteAndRedeem(route, registry, 'blockscout-address', { chain, address: VALID_ADDR }, fetchImpl);
      assert.equal(addrOut.res.status, 200);
      assert.equal(new URL(addrOut.quote.redeemUrl).hostname, host);
      assert.equal(addrOut.data.coinBalanceWei, hugeWei);
      assert.equal(typeof addrOut.data.coinBalanceWei, 'string');
      assert.equal(addrOut.data.chain, chain);

      const txOut = await quoteAndRedeem(route, registry, 'blockscout-tx', { chain, txHash: VALID_TX }, fetchImpl);
      assert.equal(txOut.res.status, 200);
      assert.equal(new URL(txOut.quote.redeemUrl).hostname, host);
      assert.equal(txOut.data.to, null);
      assert.equal(txOut.data.createdContract, '0x' + '11'.repeat(20));
      assert.equal(txOut.data.valueWei, hugeWei);
      assert.equal(txOut.data.feeWei, '2100000000000000000001');
      assert.equal(txOut.data.gasPriceWei, '99999999999999999999');
    }
    assert.equal(seenUrls.length, 10);
    assert.deepEqual([...new Set(seenBuckets)], Object.values(expectedHosts));
  });

  test('isolates rate-limit buckets per Blockscout host, blocks cross-chain redirects, and rejects invalid/prototype chains', async () => {
    const registry = createVendorRegistry();
    registerCryptoMarketWrappers(registry);

    // Override blockscout-address rate limit in an isolated registry to test per-host bucket isolation
    const baseSpec = registry.get('blockscout-address');
    const tightRegistry = createVendorRegistry();
    tightRegistry.register({
      ...baseSpec,
      rateLimit: { requestsPerSecond: 1, burst: 1, minIntervalMs: 1000, maxWaitMs: 20, maxQueueDepth: 1 },
      cacheTtlMs: 0,
      maxRedirects: 2
    });
    const route = createSaasResellerRoute({
      registry: tightRegistry,
      resolveDns: PUBLIC_DNS,
      rateLimiter: createUpstreamRateLimiter()
    });

    const okFetch = async () => new Response(JSON.stringify({ hash: VALID_ADDR, coin_balance: '10' }), { status: 200 });

    // Exhaust eth.blockscout.com bucket
    await quoteAndRedeem(route, tightRegistry, 'blockscout-address', { chain: 'ethereum', address: VALID_ADDR }, okFetch);
    // Second ethereum call fails fast with RATE_LIMITED
    await assert.rejects(
      () => quoteAndRedeem(route, tightRegistry, 'blockscout-address', { chain: 'ethereum', address: VALID_ADDR }, okFetch),
      (err) => err instanceof VendorError && err.code === 'RATE_LIMITED'
    );
    // Immediate base.blockscout.com call succeeds because it has its own host bucket!
    const baseRes = await quoteAndRedeem(route, tightRegistry, 'blockscout-address', { chain: 'base', address: VALID_ADDR }, okFetch);
    assert.equal(baseRes.res.status, 200);

    // Cross-chain redirect from optimism.blockscout.com -> eth.blockscout.com MUST be blocked by safeFetch
    const crossRedirectFetch = async () =>
      new Response('', {
        status: 302,
        headers: { location: `https://eth.blockscout.com/api/v2/addresses/${VALID_ADDR}` }
      });
    await assert.rejects(
      () => quoteAndRedeem(route, tightRegistry, 'blockscout-address', { chain: 'optimism', address: VALID_ADDR }, crossRedirectFetch),
      (err) => err instanceof VendorError && err.code === 'SSRF_BLOCKED'
    );

    // Invalid / prototype chains must fail validation BEFORE fetchImpl
    let fetchCalls = 0;
    const neverFetch = async () => {
      fetchCalls += 1;
      return new Response('{}', { status: 200 });
    };
    for (const badChain of ['__proto__', 'constructor', 'toString', 'evil.com', 'solana', '']) {
      await assert.rejects(
        () => quoteAndRedeem(route, tightRegistry, 'blockscout-address', { chain: badChain, address: VALID_ADDR }, neverFetch),
        (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR'
      );
    }
    assert.equal(fetchCalls, 0);
  });
});

// =========================================================================
// 3. Hyperliquid Wrappers (Stateless Filtering, Cache Isolation, Candles)
// =========================================================================

describe('3. Hyperliquid wrappers (mids, perp-meta, candles)', () => {
  test('interleaved hyperliquid-mids calls preserve stateless cache isolation, exact/case-fallback matching, and clean POST body', async () => {
    const registry = createVendorRegistry();
    registerCryptoMarketWrappers(registry);
    const cache = createVendorCache();
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS, cache, rateLimiter: NOOP_RATE_LIMITER });

    const seenCalls = [];
    const midsPayload = { BTC: '95000.5', ETH: '3400.25', kPEPE: '0.01234', '@107': '18.75' };
    const fetchImpl = async (url, init) => {
      seenCalls.push({ url: String(url), method: init.method, headers: init.headers, body: init.body });
      return new Response(JSON.stringify(midsPayload), { status: 200 });
    };

    const btc1 = await quoteAndRedeem(route, registry, 'hyperliquid-mids', { coin: 'BTC' }, fetchImpl);
    const eth1 = await quoteAndRedeem(route, registry, 'hyperliquid-mids', { coin: 'ETH' }, fetchImpl);
    const pepe1 = await quoteAndRedeem(route, registry, 'hyperliquid-mids', { coin: 'kPEPE' }, fetchImpl);
    const spot1 = await quoteAndRedeem(route, registry, 'hyperliquid-mids', { coin: '@107' }, fetchImpl);
    const lowerBtc = await quoteAndRedeem(route, registry, 'hyperliquid-mids', { coin: 'btc' }, fetchImpl);
    const missing = await quoteAndRedeem(route, registry, 'hyperliquid-mids', { coin: 'UNKNOWN' }, fetchImpl);
    const protoAttempt = await quoteAndRedeem(route, registry, 'hyperliquid-mids', { coin: 'toString' }, fetchImpl);
    const all1 = await quoteAndRedeem(route, registry, 'hyperliquid-mids', { prompt: '' }, fetchImpl);

    assert.deepEqual(btc1.data, { coin: 'BTC', found: true, mid: '95000.5' });
    assert.deepEqual(eth1.data, { coin: 'ETH', found: true, mid: '3400.25' });
    assert.deepEqual(pepe1.data, { coin: 'kPEPE', found: true, mid: '0.01234' });
    assert.deepEqual(spot1.data, { coin: '@107', found: true, mid: '18.75' });
    assert.deepEqual(lowerBtc.data, { coin: 'BTC', found: true, mid: '95000.5' });
    assert.deepEqual(missing.data, { coin: 'UNKNOWN', found: false, mid: null });
    assert.deepEqual(protoAttempt.data, { coin: 'toString', found: false, mid: null });
    assert.equal(all1.data.count, 4);
    assert.equal(all1.data.mids.kPEPE, '0.01234');

    // Repeating BTC and ETH must hit cache without cross-coin contamination
    const callsBeforeRepeat = seenCalls.length;
    const btc2 = await quoteAndRedeem(route, registry, 'hyperliquid-mids', { coin: 'BTC' }, fetchImpl);
    const eth2 = await quoteAndRedeem(route, registry, 'hyperliquid-mids', { coin: 'ETH' }, fetchImpl);
    assert.equal(seenCalls.length, callsBeforeRepeat, 'repeated coin queries must be cache hits');
    assert.equal(btc2.res.headers.get('x-402index-cache'), 'HIT');
    assert.equal(eth2.res.headers.get('x-402index-cache'), 'HIT');
    assert.deepEqual(btc2.data, { coin: 'BTC', found: true, mid: '95000.5' });
    assert.deepEqual(eth2.data, { coin: 'ETH', found: true, mid: '3400.25' });

    // Every POST body must be clean { type: "allMids" } with Content-Type: application/json
    for (const c of seenCalls) {
      assert.equal(c.url, 'https://api.hyperliquid.xyz/info');
      assert.equal(c.method, 'POST');
      assert.equal(c.headers['Content-Type'], 'application/json');
      assert.deepEqual(JSON.parse(c.body), { type: 'allMids' });
    }
  });

  test('hyperliquid-perp-meta supports exact-first, case-insensitive fallback, unknown coin, and unfiltered calls with cache isolation', async () => {
    const registry = createVendorRegistry();
    registerCryptoMarketWrappers(registry);
    const cache = createVendorCache();
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS, cache, rateLimiter: NOOP_RATE_LIMITER });

    const seenBodies = [];
    const fixture = [
      {
        universe: [
          { name: 'BTC', szDecimals: 5, maxLeverage: 50 },
          { name: 'kPEPE', szDecimals: 0, maxLeverage: 10, onlyIsolated: true }
        ]
      },
      [
        { funding: '0.0000125', openInterest: '1234.5', markPx: '95000', oraclePx: '94995', midPx: '95000.5', prevDayPx: '93000', dayNtlVlm: '1000000000', premium: '0.0001' },
        { funding: '0.00002', openInterest: '500000', markPx: '0.0123', oraclePx: '0.0122', midPx: '0.01234', prevDayPx: '0.011', dayNtlVlm: '50000000', premium: '0.0002' }
      ]
    ];
    const fetchImpl = async (_url, init) => {
      seenBodies.push({ headers: init.headers, body: init.body });
      return new Response(JSON.stringify(fixture), { status: 200 });
    };

    const pepe = await quoteAndRedeem(route, registry, 'hyperliquid-perp-meta', { coin: 'kPEPE' }, fetchImpl);
    const btcLower = await quoteAndRedeem(route, registry, 'hyperliquid-perp-meta', { coin: 'btc' }, fetchImpl);
    const unknown = await quoteAndRedeem(route, registry, 'hyperliquid-perp-meta', { coin: 'NOPE' }, fetchImpl);
    const all = await quoteAndRedeem(route, registry, 'hyperliquid-perp-meta', { messages: [] }, fetchImpl);

    assert.equal(pepe.data.found, true);
    assert.equal(pepe.data.coin, 'kPEPE');
    assert.equal(pepe.data.asset.onlyIsolated, true);
    assert.equal(btcLower.data.found, true);
    assert.equal(btcLower.data.coin, 'BTC');
    assert.equal(btcLower.data.asset.funding, '0.0000125');
    assert.deepEqual(unknown.data, { coin: 'NOPE', found: false, asset: null });
    assert.equal(all.data.count, 2);

    for (const c of seenBodies) {
      assert.equal(c.headers['Content-Type'], 'application/json');
      assert.deepEqual(JSON.parse(c.body), { type: 'metaAndAssetCtxs' });
    }
  });

  test('hyperliquid-candles validates interval allowlist, startTime < endTime, and 5,000-candle range cap', async () => {
    const registry = createVendorRegistry();
    registerCryptoMarketWrappers(registry);
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS, rateLimiter: NOOP_RATE_LIMITER });

    let fetchCalls = 0;
    const fetchImpl = async (_url, init) => {
      fetchCalls += 1;
      assert.equal(init.headers['Content-Type'], 'application/json');
      const parsed = JSON.parse(init.body);
      assert.equal(parsed.type, 'candleSnapshot');
      assert.equal(parsed.req.coin, 'BTC');
      assert.equal(parsed.req.interval, '1h');
      return new Response(
        JSON.stringify([
          { t: 1700000000000, T: 1700003599999, s: 'BTC', i: '1h', o: '94000', h: '95500', l: '93800', c: '95000', v: '123.45', n: 420 }
        ]),
        { status: 200 }
      );
    };

    const startTime = 1700000000000;
    const okEnd = startTime + 10 * 3_600_000;
    const out = await quoteAndRedeem(
      route,
      registry,
      'hyperliquid-candles',
      { coin: 'BTC', interval: '1h', startTime: String(startTime), endTime: String(okEnd) },
      fetchImpl
    );
    assert.equal(out.data.count, 1);
    assert.equal(out.data.candles[0].close, '95000');
    assert.equal(fetchCalls, 1);

    // Reject invalid interval, inverted range, and >5,000 candles
    const badInputs = [
      { coin: 'BTC', interval: '2h', startTime, endTime: okEnd },
      { coin: 'BTC', interval: '1h', startTime: okEnd, endTime: startTime },
      { coin: 'BTC', interval: '1m', startTime, endTime: startTime + 5001 * 60_000 },
      { coin: 'BTC', interval: '1h', startTime: true, endTime: okEnd }
    ];
    for (const bad of badInputs) {
      await assert.rejects(
        () => quoteAndRedeem(route, registry, 'hyperliquid-candles', bad, fetchImpl),
        (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR'
      );
    }
    assert.equal(fetchCalls, 1);
  });
});

// =========================================================================
// 4. Polymarket Wrappers (Gamma + CLOB Orderbook)
// =========================================================================

describe('4. Polymarket Gamma & CLOB wrappers', () => {
  test('polymarket-orderbook computes bestBid=max and bestAsk=min on ascending bids / descending asks, handles empty sides, and enforces string token_id', async () => {
    const registry = createVendorRegistry();
    registerCryptoMarketWrappers(registry);
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS, rateLimiter: NOOP_RATE_LIMITER });

    const tokenId = '21742633143463906290569050155826241533067272736897614950488156847949938836455';
    const clobFetch = async (url) => {
      const u = new URL(String(url));
      assert.equal(u.pathname, '/book');
      assert.equal(u.searchParams.get('token_id'), tokenId);
      return new Response(
        JSON.stringify({
          market: '0xcond',
          asset_id: tokenId,
          timestamp: '1700000000',
          tick_size: '0.01',
          min_order_size: '5',
          // Polymarket CLOB live wire format: bids ascending (worst->best), asks descending (worst->best)
          bids: [
            { price: '0.10', size: '100' },
            { price: '0.45', size: '50' },
            { price: '0.62', size: '25' }
          ],
          asks: [
            { price: '0.95', size: '200' },
            { price: '0.70', size: '40' },
            { price: '0.65', size: '30' }
          ]
        }),
        { status: 200 }
      );
    };

    const book = await quoteAndRedeem(route, registry, 'polymarket-orderbook', { token_id: tokenId }, clobFetch);
    assert.equal(book.data.assetId, tokenId);
    assert.equal(book.data.bestBid, 0.62);
    assert.equal(book.data.bestAsk, 0.65);
    assert.equal(book.data.spread, 0.03);
    assert.equal(book.data.midpoint, 0.635);
    assert.deepEqual(
      book.data.topBids.map((b) => b.price),
      ['0.62', '0.45', '0.10']
    );
    assert.deepEqual(
      book.data.topAsks.map((a) => a.price),
      ['0.65', '0.70', '0.95']
    );

    // Empty sides return null (never ±Infinity / NaN)
    const emptyFetch = async () =>
      new Response(JSON.stringify({ market: '0xempty', asset_id: '999', bids: [], asks: [] }), { status: 200 });
    const empty = await quoteAndRedeem(route, registry, 'polymarket-orderbook', { token_id: '999' }, emptyFetch);
    assert.equal(empty.data.bestBid, null);
    assert.equal(empty.data.bestAsk, null);
    assert.equal(empty.data.spread, null);
    assert.equal(empty.data.midpoint, null);

    // JS number token_id MUST be rejected (prevents IEEE-754 precision loss)
    await assert.rejects(
      () => quoteAndRedeem(route, registry, 'polymarket-orderbook', { token_id: 12345 }, clobFetch),
      (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR'
    );
  });

  test('polymarket-markets and polymarket-events parse JSON-stringified + native-array outcomes and handle string query params safely', async () => {
    const registry = createVendorRegistry();
    registerCryptoMarketWrappers(registry);
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS, rateLimiter: NOOP_RATE_LIMITER });

    const seenUrls = [];
    const gammaFetch = async (url) => {
      const u = String(url);
      seenUrls.push(u);
      if (u.includes('/markets')) {
        return new Response(
          JSON.stringify([
            {
              id: 'm1',
              slug: 'btc-100k',
              question: 'BTC > $100k?',
              active: false,
              closed: true,
              outcomes: '["Yes","No"]',
              outcomePrices: '["0.75","0.25"]',
              clobTokenIds: '["1111111111111111111111111111111","2222222222222222222222222222222"]',
              volume: '1000000'
            },
            {
              id: 'm2',
              slug: 'eth-5k',
              question: 'ETH > $5k?',
              active: true,
              closed: false,
              outcomes: ['Yes', 'No'],
              outcomePrices: ['0.30', '0.70'],
              clobTokenIds: ['333', '444'],
              volume: '500000'
            }
          ]),
          { status: 200 }
        );
      }
      if (u.includes('/events')) {
        return new Response(
          JSON.stringify([
            {
              id: 'e1',
              slug: 'crypto-2026',
              title: 'Crypto 2026',
              active: true,
              closed: false,
              markets: [
                {
                  id: 'm1',
                  question: 'BTC > $100k?',
                  outcomes: '["Yes","No"]',
                  outcomePrices: '["0.75","0.25"]'
                }
              ]
            }
          ]),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected URL: ${u}`);
    };

    // Pass active: "false" and limit: "10" as query strings (never coerced to true!)
    const markets = await quoteAndRedeem(
      route,
      registry,
      'polymarket-markets',
      { active: 'false', limit: '10' },
      gammaFetch,
      { asQueryParams: true }
    );
    const parsedMarketsUrl = new URL(seenUrls[0]);
    assert.equal(parsedMarketsUrl.searchParams.get('active'), 'false');
    assert.equal(parsedMarketsUrl.searchParams.get('limit'), '10');
    assert.deepEqual(markets.data.markets[0].outcomes, ['Yes', 'No']);
    assert.deepEqual(markets.data.markets[0].outcomePrices, ['0.75', '0.25']);
    assert.deepEqual(markets.data.markets[1].outcomes, ['Yes', 'No']);
    assert.deepEqual(markets.data.markets[1].outcomePrices, ['0.30', '0.70']);

    const events = await quoteAndRedeem(route, registry, 'polymarket-events', { active: 'true', limit: '5' }, gammaFetch);
    assert.equal(events.data.count, 1);
    assert.deepEqual(events.data.events[0].markets[0].outcomes, ['Yes', 'No']);

    // Reject limit > 100, non-boolean strings, and float/boolean limits
    for (const bad of [{ limit: 101 }, { limit: '10.5' }, { limit: '' }, { limit: true }, { active: 'yes' }, { active: 1 }]) {
      await assert.rejects(
        () => quoteAndRedeem(route, registry, 'polymarket-markets', bad, gammaFetch),
        (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR'
      );
    }
  });
});

// =========================================================================
// 5. Mempool.space Wrappers
// =========================================================================

describe('5. Mempool.space wrappers (fees, tx, address)', () => {
  test('mempool-fees tolerates cold-call synthetic prompt param, mempool-tx summarizes without vin/vout dump, and mempool-address enforces Base58/single-case Bech32', async () => {
    const registry = createVendorRegistry();
    registerCryptoMarketWrappers(registry);
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS, rateLimiter: NOOP_RATE_LIMITER });

    const txidUpper = 'A'.repeat(64);
    const bech32Upper = 'BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4';
    const base58Addr = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';

    const mempoolFetch = async (url) => {
      const u = String(url);
      if (u === 'https://mempool.space/api/v1/fees/recommended') {
        return new Response(
          JSON.stringify({ fastestFee: 12, halfHourFee: 10, hourFee: 8, economyFee: 5, minimumFee: 2 }),
          { status: 200 }
        );
      }
      if (u === `https://mempool.space/api/tx/${txidUpper.toLowerCase()}`) {
        return new Response(
          JSON.stringify({
            txid: txidUpper.toLowerCase(),
            version: 2,
            locktime: 0,
            size: 225,
            weight: 570,
            fee: 1500,
            vin: [{ txid: '0'.repeat(64), vout: 0 }, { txid: '1'.repeat(64), vout: 1 }],
            vout: [{ value: 50000, scriptpubkey: '0014...' }, { value: 25000, scriptpubkey: '0014...' }],
            status: { confirmed: true, block_height: 880000, block_hash: 'f'.repeat(64), block_time: 1700000000 }
          }),
          { status: 200 }
        );
      }
      if (u.startsWith('https://mempool.space/api/address/')) {
        const addr = decodeURIComponent(u.slice('https://mempool.space/api/address/'.length));
        return new Response(
          JSON.stringify({
            address: addr,
            chain_stats: { funded_txo_count: 2, funded_txo_sum: 100000, spent_txo_count: 1, spent_txo_sum: 40000, tx_count: 2 },
            mempool_stats: { funded_txo_count: 1, funded_txo_sum: 5000, spent_txo_count: 0, spent_txo_sum: 0, tx_count: 1 }
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected mempool URL: ${u}`);
    };

    const fees = await quoteAndRedeem(route, registry, 'mempool-fees', { prompt: '' }, mempoolFetch);
    assert.equal(fees.data.fastestFee, 12);
    assert.equal(fees.data.unit, 'sat/vB');

    const tx = await quoteAndRedeem(route, registry, 'mempool-tx', { txid: txidUpper }, mempoolFetch);
    assert.equal(tx.data.txid, txidUpper.toLowerCase());
    assert.equal(tx.data.inputCount, 2);
    assert.equal(tx.data.outputCount, 2);
    assert.equal(tx.data.totalOutputSats, 75000);
    assert.equal(tx.data.fee, 1500);
    assert.equal('vin' in tx.data, false);
    assert.equal('vout' in tx.data, false);

    // Bech32 uppercase normalized lowercase; Base58 preserves case
    const bech32Out = await quoteAndRedeem(route, registry, 'mempool-address', { address: bech32Upper }, mempoolFetch);
    assert.equal(bech32Out.data.address, bech32Upper.toLowerCase());
    assert.equal(bech32Out.data.confirmedBalanceSats, 60000);
    assert.equal(bech32Out.data.totalBalanceSats, 65000);

    const base58Out = await quoteAndRedeem(route, registry, 'mempool-address', { address: base58Addr }, mempoolFetch);
    assert.equal(base58Out.data.address, base58Addr);

    // Mixed-case Bech32 and malformed txid/address MUST be rejected
    await assert.rejects(
      () => quoteAndRedeem(route, registry, 'mempool-address', { address: 'bc1Qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4' }, mempoolFetch),
      (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR'
    );
    await assert.rejects(
      () => quoteAndRedeem(route, registry, 'mempool-tx', { txid: 'not-64-hex' }, mempoolFetch),
      (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR'
    );
  });
});

// =========================================================================
// 6. Honeypot.is, Web3.bio, ENSData, and LI.FI Wrappers
// =========================================================================

describe('6. Honeypot.is, Web3.bio, ENSData, and LI.FI wrappers', () => {
  const VALID_ADDR = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';

  test('honeypot-token-check sends chainID (capital ID) and tolerates sparse simulationSuccess: false payload', async () => {
    const registry = createVendorRegistry();
    registerCryptoMarketWrappers(registry);
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS, rateLimiter: NOOP_RATE_LIMITER });

    let seenUrl = '';
    const fetchImpl = async (url) => {
      seenUrl = String(url);
      return new Response(
        JSON.stringify({
          token: { name: 'Mystery', symbol: 'MYS', decimals: 18 },
          simulationSuccess: false,
          simulationError: 'execution reverted',
          honeypotResult: null,
          simulationResult: null,
          summary: { risk: 'unknown', riskLevel: null, flags: [] }
        }),
        { status: 200 }
      );
    };

    const out = await quoteAndRedeem(
      route,
      registry,
      'honeypot-token-check',
      { address: VALID_ADDR, chainId: '8453' },
      fetchImpl
    );
    const u = new URL(seenUrl);
    assert.equal(u.pathname, '/v2/IsHoneypot');
    assert.equal(u.searchParams.get('chainID'), '8453');
    assert.equal(u.searchParams.get('chainId'), null);
    assert.equal(out.data.simulationSuccess, false);
    assert.equal(out.data.isHoneypot, null);
    assert.equal(out.data.taxes, null);
  });

  test('honeypot-token-check description and scopeNote disclose non-canonical contract limitation (#662)', async () => {
    const registry = createVendorRegistry();
    registerCryptoMarketWrappers(registry);
    const spec = registry.get('honeypot-token-check');
    assert.ok(spec);
    assert.match(spec.description, /swap mechanics|taxes/i);
    assert.match(spec.description, /canonical/i);
    assert.match(spec.description, /migrated|deprecated/i);

    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS, rateLimiter: NOOP_RATE_LIMITER });
    const out = await quoteAndRedeem(
      route,
      registry,
      'honeypot-token-check',
      { address: VALID_ADDR },
      async () =>
        new Response(
          JSON.stringify({
            token: { address: VALID_ADDR, name: 'Test', symbol: 'TST', decimals: 18 },
            simulationSuccess: true,
            honeypotResult: { isHoneypot: false },
            summary: { risk: 'low', riskLevel: 1, flags: [] }
          }),
          { status: 200 }
        )
    );
    assert.equal(typeof out.data.scopeNote, 'string');
    assert.match(out.data.scopeNote, /swap mechanics|taxes/i);
    assert.match(out.data.scopeNote, /canonical/i);
    assert.match(out.data.scopeNote, /migrated|deprecated/i);
  });

  test('web3bio-profile parses JSON array responses and rejects path traversal / injection inputs', async () => {
    const registry = createVendorRegistry();
    registerCryptoMarketWrappers(registry);
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS, rateLimiter: NOOP_RATE_LIMITER });

    let fetchCalls = 0;
    const fetchImpl = async (url) => {
      fetchCalls += 1;
      assert.equal(String(url), 'https://api.web3.bio/profile/farcaster%2Cdwr.eth');
      return new Response(
        JSON.stringify([
          {
            address: VALID_ADDR,
            identity: 'dwr.eth',
            platform: 'farcaster',
            displayName: 'Dan Romero',
            description: 'Co-founder Farcaster',
            links: { website: { link: 'https://farcaster.xyz' } }
          }
        ]),
        { status: 200 }
      );
    };

    const out = await quoteAndRedeem(route, registry, 'web3bio-profile', { identity: 'farcaster,dwr.eth' }, fetchImpl);
    assert.equal(out.data.count, 1);
    assert.equal(out.data.profiles[0].platform, 'farcaster');
    assert.equal(fetchCalls, 1);

    for (const bad of ['../etc/passwd', '%2e%2e/foo', 'vitalik.eth?a=1', 'vitalik.eth#frag', 'a/b', 'a\\b']) {
      await assert.rejects(
        () => quoteAndRedeem(route, registry, 'web3bio-profile', { identity: bad }, fetchImpl),
        (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR'
      );
    }
    assert.equal(fetchCalls, 1);
  });

  test('ensdata-resolve resolves valid .eth/0x, rejects root-path traversal, and maps HTTP 200 { error: true } to VendorError UPSTREAM_HTTP_ERROR 404', async () => {
    const registry = createVendorRegistry();
    registerCryptoMarketWrappers(registry);
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS, rateLimiter: NOOP_RATE_LIMITER });

    let fetchCalls = 0;
    const fetchImpl = async (url) => {
      fetchCalls += 1;
      const u = String(url);
      if (u === 'https://ensdata.net/vitalik.eth') {
        return new Response(
          JSON.stringify({
            ens: 'vitalik.eth',
            address: VALID_ADDR,
            avatar: 'https://euc.li/vitalik.eth',
            twitter: 'VitalikButerin'
          }),
          { status: 200 }
        );
      }
      if (u === `https://ensdata.net/${VALID_ADDR.toLowerCase()}`) {
        return new Response(
          JSON.stringify({
            ens_primary: 'vitalik.eth',
            address: VALID_ADDR
          }),
          { status: 200 }
        );
      }
      if (u === 'https://ensdata.net/nonexistent-name-xyz.eth') {
        return new Response(
          JSON.stringify({ error: true, status: 404, message: 'ENS name not found' }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected URL: ${u}`);
    };

    const ok = await quoteAndRedeem(route, registry, 'ensdata-resolve', { name: 'Vitalik.ETH' }, fetchImpl);
    assert.equal(ok.data.ens, 'vitalik.eth');
    assert.equal(ok.data.address, VALID_ADDR);

    const rev = await quoteAndRedeem(route, registry, 'ensdata-resolve', { name: VALID_ADDR }, fetchImpl);
    assert.equal(rev.data.ens, 'vitalik.eth');
    assert.equal(rev.data.query, VALID_ADDR.toLowerCase());

    // HTTP 200 { error: true } MUST throw VendorError('UPSTREAM_HTTP_ERROR', ..., { status: 404 }), NOT PARSE_ERROR
    await assert.rejects(
      () => quoteAndRedeem(route, registry, 'ensdata-resolve', { name: 'nonexistent-name-xyz.eth' }, fetchImpl),
      (err) => err instanceof VendorError && err.code === 'UPSTREAM_HTTP_ERROR' && err.status === 404
    );

    const callsBeforeBad = fetchCalls;
    for (const bad of ['media/foo', '..', 'foo..eth', 'singlelabel', 'vitalik.eth?x=1', 'vitalik.eth#a', 'vitalik%2f.eth']) {
      await assert.rejects(
        () => quoteAndRedeem(route, registry, 'ensdata-resolve', { name: bad }, fetchImpl),
        (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR'
      );
    }
    assert.equal(fetchCalls, callsBeforeBad);
  });

  test('lifi-quote preserves uint256 string amounts, omits transactionRequest calldata, rejects numeric fromAmount, and never caches (cacheTtlMs: 0)', async () => {
    const registry = createVendorRegistry();
    registerCryptoMarketWrappers(registry);
    const cache = createVendorCache();
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS, cache, rateLimiter: NOOP_RATE_LIMITER });

    const hugeAmount = '1234567890123456789012345678';
    const hugeOut = '9876543210987654321098765432';
    let fetchCalls = 0;
    const fetchImpl = async (url) => {
      fetchCalls += 1;
      const u = new URL(String(url));
      assert.equal(u.pathname, '/v1/quote');
      assert.equal(u.searchParams.get('fromAmount'), hugeAmount);
      return new Response(
        JSON.stringify({
          id: 'quote-1',
          type: 'lifi',
          tool: 'across',
          action: {
            fromChainId: 1,
            toChainId: 8453,
            fromToken: { address: '0x0000000000000000000000000000000000000000', symbol: 'ETH', decimals: 18 },
            toToken: { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', symbol: 'USDC', decimals: 6 },
            fromAmount: hugeAmount
          },
          estimate: {
            fromAmount: hugeAmount,
            toAmount: hugeOut,
            toAmountMin: '9876543210987654321098765000',
            fromAmountUSD: '100.00',
            toAmountUSD: '99.80',
            approvalAddress: VALID_ADDR,
            executionDuration: 12,
            gasCosts: [{ type: 'SEND', amount: '50000000000000000001', amountUSD: '1.25', token: { symbol: 'ETH' } }],
            feeCosts: [{ name: 'Bridge Fee', percentage: '0.001', amount: '10000000000000000002', amountUSD: '0.10', token: { symbol: 'ETH' } }]
          },
          transactionRequest: {
            data: '0x' + 'deadbeef'.repeat(500),
            to: VALID_ADDR,
            value: hugeAmount
          }
        }),
        { status: 200 }
      );
    };

    const params = {
      fromChain: '1',
      toChain: 8453,
      fromToken: 'ETH',
      toToken: 'USDC',
      fromAmount: hugeAmount,
      fromAddress: VALID_ADDR,
      slippage: '0.005'
    };

    const first = await quoteAndRedeem(route, registry, 'lifi-quote', params, fetchImpl);
    const second = await quoteAndRedeem(route, registry, 'lifi-quote', params, fetchImpl);
    assert.equal(fetchCalls, 2, 'lifi-quote has cacheTtlMs=0 so second call must hit fetchImpl');
    assert.equal(first.data.fromAmount, hugeAmount);
    assert.equal(first.data.toAmount, hugeOut);
    assert.equal(first.data.toAmountMin, '9876543210987654321098765000');
    assert.equal(first.data.gasCosts[0].amount, '50000000000000000001');
    assert.equal('transactionRequest' in first.data, false);
    assert.equal(second.data.tool, 'across');

    // Reject numeric fromAmount, leading zero, zero, and out-of-range slippage
    for (const badPatch of [
      { fromAmount: 1000000 },
      { fromAmount: '0' },
      { fromAmount: '01234' },
      { slippage: 0 },
      { slippage: 0.6 },
      { slippage: true }
    ]) {
      await assert.rejects(
        () => quoteAndRedeem(route, registry, 'lifi-quote', { ...params, ...badPatch }, fetchImpl),
        (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR'
      );
    }
  });

  test('sanitizes upstream 4xx/5xx errors without leaking body and throws PARSE_ERROR on malformed JSON', async () => {
    const registry = createVendorRegistry();
    registerCryptoMarketWrappers(registry);
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS, rateLimiter: NOOP_RATE_LIMITER });

    const secret = 'INTERNAL_SECRET_STACK_TRACE_42';
    await assert.rejects(
      () =>
        quoteAndRedeem(route, registry, 'mempool-fees', {}, async () => new Response(secret, { status: 500 })),
      (err) =>
        err instanceof VendorError &&
        err.code === 'UPSTREAM_HTTP_ERROR' &&
        err.status === 500 &&
        !err.message.includes(secret)
    );

    await assert.rejects(
      () =>
        quoteAndRedeem(route, registry, 'mempool-fees', {}, async () => new Response('not-json{{{', { status: 200 })),
      (err) => err instanceof VendorError && err.code === 'PARSE_ERROR'
    );
  });
});

// =========================================================================
// 7. Real-SQLite Integration: pending_jobs.wrapper_params_json & degraded_candidates
// =========================================================================

describe('7. Real-SQLite invoke integration (wrapper_params_json & non-degradation on 4xx/RATE_LIMITED)', () => {
  async function startTestRouter(t, { vendorRegistry, fetchImpl }) {
    const billing = fakeBilling();
    const dataDir = mkdtempSync(join(tmpdir(), 'wave1b-e2e-'));
    const cfg = loadConfig({
      ROUTER_DATA_DIR: dataDir,
      ROUTER_STATE_KEY: STATE_KEY,
      SETTLEMENT_ADAPTER: 'breez-spark',
      ROUTER_ROUTE_ORDER: 'saas-reseller',
      ROUTER_MAX_SATS_PER_JOB: '2000',
      ROUTER_MAX_TOTAL_SATS: '20000'
    });
    const { app, shutdown, routerDb, billingLedger } = createRouterApp(cfg, {
      fetchImpl,
      btcUsd: async () => 80000,
      vendorRegistry,
      resolveDns: PUBLIC_DNS
    });
    billingLedger.creditAccount({
      accountId: 'wire-test-agent',
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 10_000_000,
      refId: 'seed:wave1b'
    });

    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    t.after(async () => {
      await shutdown();
      await new Promise((resolve) => server.close(resolve));
    });
    return { baseUrl: `http://127.0.0.1:${server.address().port}`, routerDb, billing, billingLedger };
  }

  test('persists hyperliquid-mids coin filter in pending_jobs.wrapper_params_json across consent retry and delivers only ETH', async (t) => {
    const vendorRegistry = createVendorRegistry();
    registerCryptoMarketWrappers(vendorRegistry);

    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/finance-pricing/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'hyperliquid-mids',
                name: 'Hyperliquid Mid Prices',
                url: 'https://api.hyperliquid.xyz',
                protocol: 'L402',
                rails: ['reseller'],
                capabilities: ['finance-pricing'],
                supply_tier: 'tier1_curated',
                resale_tier: 'zero_cogs_public',
                wrapper_slug: 'hyperliquid-mids',
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.005,
                price_sats: 0,
                latency_p50_ms: 40,
                fallbacks: []
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u === 'https://api.hyperliquid.xyz/info') {
        return new Response(JSON.stringify({ BTC: '95000', ETH: '3450.75', SOL: '210' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      throw new Error(`Unexpected URL: ${u}`);
    };

    const { baseUrl, routerDb } = await startTestRouter(t, { vendorRegistry, fetchImpl });

    const args = {
      capability: 'finance-pricing',
      input: JSON.stringify({ coin: 'ETH' }),
      max_price_usd: 1.0
    };
    const cold = await callInvoke(baseUrl, args);
    assert.equal(cold.result.resultType, 'input_required');

    const pendingRow = routerDb.prepare('SELECT wrapper_params_json FROM pending_jobs').get();
    assert.deepEqual(JSON.parse(pendingRow.wrapper_params_json), { coin: 'ETH' });

    const done = await callInvoke(baseUrl, args, {
      inputResponses: { consent: { action: 'accept', content: { approve: true } } },
      requestState: cold.result.requestState
    });
    assert.ok(!done.result.isError, JSON.stringify(done.result).slice(0, 400));
    assert.deepEqual(JSON.parse(done.result.content[0].text), { coin: 'ETH', found: true, mid: '3450.75' });
  });

  test('caller-attributable 404 (ENSData HTTP 200 error:true) and RATE_LIMITED void hold without degrading, while 503 still degrades', async (t) => {
    const fullRegistry = createVendorRegistry();
    registerCryptoMarketWrappers(fullRegistry);

    // Clone ensdata-resolve with burst=1, maxWaitMs=1 so call #1 consumes the token (and hits 404)
    // and immediate call #2 triggers a real VendorError('RATE_LIMITED') from createUpstreamRateLimiter.
    // Also register mempool-tx to verify upstream 503 still marks (service_id, route) degraded.
    const vendorRegistry = createVendorRegistry();
    vendorRegistry.register({
      ...fullRegistry.get('ensdata-resolve'),
      rateLimit: { requestsPerSecond: 1, burst: 1, minIntervalMs: 5_000, maxWaitMs: 1, maxQueueDepth: 0 }
    });
    vendorRegistry.register(fullRegistry.get('mempool-tx'));

    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/domain-intel/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'ensdata-resolve',
                name: 'ENSData Resolve',
                url: 'https://ensdata.net',
                protocol: 'L402',
                rails: ['reseller'],
                capabilities: ['domain-intel'],
                supply_tier: 'tier1_curated',
                resale_tier: 'zero_cogs_public',
                wrapper_slug: 'ensdata-resolve',
                health_status: 'healthy',
                http_method: 'GET',
                price_usd: 0.005,
                price_sats: 0,
                latency_p50_ms: 40,
                fallbacks: []
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/capabilities/onchain-data/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'mempool-tx',
                name: 'Mempool Tx',
                url: 'https://mempool.space',
                protocol: 'L402',
                rails: ['reseller'],
                capabilities: ['onchain-data'],
                supply_tier: 'tier1_curated',
                resale_tier: 'zero_cogs_public',
                wrapper_slug: 'mempool-tx',
                health_status: 'healthy',
                http_method: 'GET',
                price_usd: 0.005,
                price_sats: 0,
                latency_p50_ms: 40,
                fallbacks: []
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.startsWith('https://ensdata.net/')) {
        return new Response(JSON.stringify({ error: true, message: 'not found' }), { status: 200 });
      }
      if (u.startsWith('https://mempool.space/api/tx/')) {
        if (u.endsWith('b'.repeat(64))) {
          return new Response('Transaction not found', { status: 404 });
        }
        if (u.endsWith('c'.repeat(64))) {
          return new Response('Too many requests', { status: 429 });
        }
        return new Response('service unavailable', { status: 503 });
      }
      throw new Error(`Unexpected URL: ${u}`);
    };

    const { baseUrl, routerDb, billingLedger } = await startTestRouter(t, { vendorRegistry, fetchImpl });

    const runOnce = async (capability, inputObj) => {
      const args = { capability, input: JSON.stringify(inputObj), max_price_usd: 1.0 };
      const cold = await callInvoke(baseUrl, args);
      assert.equal(cold.result.resultType, 'input_required');
      return callInvoke(baseUrl, args, {
        inputResponses: { consent: { action: 'accept', content: { approve: true } } },
        requestState: cold.result.requestState
      });
    };

    // 1. ENSData HTTP 200 { error: true } -> 404 -> reservation released, degraded_candidates stays empty
    const res404 = await runOnce('domain-intel', { name: 'does-not-exist.eth' });
    assert.equal(res404.result.isError, true);
    assert.match(res404.result.content[0].text, /charged \$0/i);
    assert.equal(billingLedger.getBalance('wire-test-agent').paidMicros, 10_000_000);
    assert.equal(routerDb.prepare('SELECT COUNT(*) AS c FROM degraded_candidates').get().c, 0);

    // 2. Immediate second call hits real RATE_LIMITED -> reservation released, degraded_candidates still empty
    const resRateLimited = await runOnce('domain-intel', { name: 'another-name.eth' });
    assert.equal(resRateLimited.result.isError, true);
    assert.match(resRateLimited.result.content[0].text, /rate limit/i);
    assert.match(resRateLimited.result.content[0].text, /charged \$0/i);
    assert.equal(billingLedger.getBalance('wire-test-agent').paidMicros, 10_000_000);
    assert.equal(routerDb.prepare('SELECT COUNT(*) AS c FROM degraded_candidates').get().c, 0);

    // 3. Real upstream HTTP 404 on mempool-tx -> reservation released, degraded_candidates still empty
    const resMempool404 = await runOnce('onchain-data', { txid: 'b'.repeat(64) });
    assert.equal(resMempool404.result.isError, true);
    assert.equal(billingLedger.getBalance('wire-test-agent').paidMicros, 10_000_000);
    assert.equal(routerDb.prepare('SELECT COUNT(*) AS c FROM degraded_candidates').get().c, 0);

    // 4. Upstream 503 on mempool-tx -> reservation released AND (service_id, route) IS marked degraded
    const res503 = await runOnce('onchain-data', { txid: 'a'.repeat(64) });
    assert.equal(res503.result.isError, true);
    assert.equal(billingLedger.getBalance('wire-test-agent').paidMicros, 10_000_000);
    const degraded = routerDb.prepare('SELECT service_id, route FROM degraded_candidates').all();
    assert.deepEqual(degraded, [{ service_id: 'mempool-tx', route: 'saas-reseller' }]);

    // 5. Upstream 429 does NOT globally degrade (service_id, route) so other chains/callers remain unaffected
    routerDb.prepare('DELETE FROM degraded_candidates').run();
    const res429 = await runOnce('onchain-data', { txid: 'c'.repeat(64) });
    assert.equal(res429.result.isError, true);
    assert.equal(billingLedger.getBalance('wire-test-agent').paidMicros, 10_000_000);
    assert.deepEqual(routerDb.prepare('SELECT service_id, route FROM degraded_candidates').all(), []);
  });
});

// =========================================================================
// 8. Public EVM RPC Address Lookup (evm-rpc-address)
// =========================================================================

describe('8. Public EVM RPC Address Lookup (evm-rpc-address)', () => {
  const VALID_ADDR = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';
  const EXPECTED_KEYS = [
    'blockNumberBalanceUpdatedAt',
    'chain',
    'coinBalanceWei',
    'ensDomainName',
    'exchangeRateUsd',
    'hasTokenTransfers',
    'hasTokens',
    'hash',
    'isContract',
    'isVerified',
    'name'
  ];

  test('sends single batched POST JSON-RPC across all 5 chains, converts uint256 hex wei, detects contracts without leaking bytecode, and returns exact 11-field shape', async () => {
    const registry = createVendorRegistry();
    registerCryptoMarketWrappers(registry);
    const seenBuckets = [];
    const route = createSaasResellerRoute({
      registry,
      resolveDns: PUBLIC_DNS,
      rateLimiter: {
        async acquire(bucketKey) {
          seenBuckets.push(bucketKey);
        }
      }
    });

    const maxUint256Hex = '0x' + 'f'.repeat(64);
    const maxUint256Dec =
      '115792089237316195423570985008687907853269984665640564039457584007913129639935';
    const fullBytecode = '0x608060405234801561001057600080fd5b50';

    const chainCases = [
      {
        chain: 'ethereum',
        expectedUrl: 'https://ethereum-rpc.publicnode.com/',
        expectedHost: 'ethereum-rpc.publicnode.com',
        balanceHex: '0x0',
        expectedWei: '0',
        codeHex: '0x',
        expectedIsContract: false
      },
      {
        chain: 'base',
        expectedUrl: 'https://mainnet.base.org/',
        expectedHost: 'mainnet.base.org',
        balanceHex: '0xde0b6b3a7640000',
        expectedWei: '1000000000000000000',
        codeHex: '0x0',
        expectedIsContract: false
      },
      {
        chain: 'optimism',
        expectedUrl: 'https://mainnet.optimism.io/',
        expectedHost: 'mainnet.optimism.io',
        balanceHex: maxUint256Hex,
        expectedWei: maxUint256Dec,
        codeHex: '0x00',
        expectedIsContract: true
      },
      {
        chain: 'arbitrum',
        expectedUrl: 'https://arb1.arbitrum.io/rpc',
        expectedHost: 'arb1.arbitrum.io',
        balanceHex: '0x152d02c7e14af6800000',
        expectedWei: '100000000000000000000000',
        codeHex: fullBytecode,
        expectedIsContract: true
      },
      {
        chain: 'polygon',
        expectedUrl: 'https://polygon-bor-rpc.publicnode.com/',
        expectedHost: 'polygon-bor-rpc.publicnode.com',
        balanceHex: '0x1',
        expectedWei: '1',
        codeHex: '0x',
        expectedIsContract: false
      }
    ];

    for (const tc of chainCases) {
      const seenRequests = [];
      const fetchImpl = async (url, init) => {
        seenRequests.push({ url: String(url), method: init.method, headers: init.headers, body: init.body });
        return new Response(
          JSON.stringify([
            { jsonrpc: '2.0', id: 1, result: tc.balanceHex },
            { jsonrpc: '2.0', id: 2, result: tc.codeHex }
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      };

      const out = await quoteAndRedeem(
        route,
        registry,
        'evm-rpc-address',
        { chain: tc.chain, address: VALID_ADDR },
        fetchImpl
      );
      assert.equal(out.res.status, 200);
      assert.equal(seenRequests.length, 1, `Expected single batched POST for ${tc.chain}`);
      assert.equal(seenRequests[0].url, tc.expectedUrl);
      assert.equal(seenRequests[0].method, 'POST');
      assert.equal(seenRequests[0].headers['Content-Type'], 'application/json');
      assert.deepEqual(JSON.parse(seenRequests[0].body), [
        { jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: [VALID_ADDR, 'latest'] },
        { jsonrpc: '2.0', id: 2, method: 'eth_getCode', params: [VALID_ADDR, 'latest'] }
      ]);

      assert.deepEqual(Object.keys(out.data).sort(), EXPECTED_KEYS);
      assert.deepEqual(out.data, {
        chain: tc.chain,
        hash: VALID_ADDR,
        name: null,
        coinBalanceWei: tc.expectedWei,
        exchangeRateUsd: null,
        isContract: tc.expectedIsContract,
        isVerified: null,
        hasTokens: null,
        hasTokenTransfers: null,
        ensDomainName: null,
        blockNumberBalanceUpdatedAt: null
      });
      assert.equal(JSON.stringify(out.data).includes(fullBytecode), false);
    }

    assert.deepEqual(seenBuckets, chainCases.map((c) => c.expectedHost));
  });

  test('matches batch items strictly by id (handles out-of-order [id: 2, id: 1] without swapping)', async () => {
    const registry = createVendorRegistry();
    registerCryptoMarketWrappers(registry);
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS, rateLimiter: NOOP_RATE_LIMITER });

    const fetchImpl = async () =>
      new Response(
        JSON.stringify([
          { jsonrpc: '2.0', id: 2, result: '0x60806040' },
          { jsonrpc: '2.0', id: 1, result: '0x2a' }
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );

    const out = await quoteAndRedeem(
      route,
      registry,
      'evm-rpc-address',
      { chain: 'ethereum', address: VALID_ADDR },
      fetchImpl
    );
    assert.equal(out.data.coinBalanceWei, '42');
    assert.equal(out.data.isContract, true);
  });

  test('classifies top-level and item-level JSON-RPC errors without leaking upstream text and rejects malformed payloads with PARSE_ERROR', async () => {
    const registry = createVendorRegistry();
    registerCryptoMarketWrappers(registry);
    const route = createSaasResellerRoute({
      registry,
      resolveDns: PUBLIC_DNS,
      cache: createVendorCache(),
      rateLimiter: NOOP_RATE_LIMITER
    });

    const leakSecret = 'SENSITIVE_RPC_NODE_INTERNAL_DETAIL_999';
    const callWithBody = (bodyObj) =>
      quoteAndRedeem(
        route,
        registry,
        'evm-rpc-address',
        { chain: 'ethereum', address: VALID_ADDR },
        async () =>
          new Response(typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          })
      );

    // 1. Top-level JSON-RPC rate-limit object (-32005) -> RATE_LIMITED
    await assert.rejects(
      () =>
        callWithBody({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32005, message: `limit exceeded ${leakSecret}` }
        }),
      (err) =>
        err instanceof VendorError &&
        err.code === 'RATE_LIMITED' &&
        !err.message.includes(leakSecret)
    );

    // 2. Top-level non-rate-limit JSON-RPC error object -> UPSTREAM_HTTP_ERROR 502 (never 400)
    await assert.rejects(
      () =>
        callWithBody({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: `Invalid Request ${leakSecret}` }
        }),
      (err) =>
        err instanceof VendorError &&
        err.code === 'UPSTREAM_HTTP_ERROR' &&
        err.status === 502 &&
        !err.message.includes(leakSecret)
    );

    // 3. Batch item rate-limit (-32029) and message-based ("Too many requests"), prioritized over other item error -> RATE_LIMITED
    await assert.rejects(
      () =>
        callWithBody([
          { jsonrpc: '2.0', id: 1, error: { code: -32000, message: `generic err ${leakSecret}` } },
          { jsonrpc: '2.0', id: 2, error: { code: -32029, message: `throttled ${leakSecret}` } }
        ]),
      (err) =>
        err instanceof VendorError &&
        err.code === 'RATE_LIMITED' &&
        !err.message.includes(leakSecret)
    );
    await assert.rejects(
      () =>
        callWithBody([
          { jsonrpc: '2.0', id: 1, result: '0x0' },
          { jsonrpc: '2.0', id: 2, error: { code: -32000, message: `Too many requests: ${leakSecret}` } }
        ]),
      (err) =>
        err instanceof VendorError &&
        err.code === 'RATE_LIMITED' &&
        !err.message.includes(leakSecret)
    );

    // 4. Partial batch item non-rate-limit error -> UPSTREAM_HTTP_ERROR 502 without leaking upstream text
    await assert.rejects(
      () =>
        callWithBody([
          { jsonrpc: '2.0', id: 1, result: '0x10' },
          { jsonrpc: '2.0', id: 2, error: { code: -32000, message: `execution error ${leakSecret}` } }
        ]),
      (err) =>
        err instanceof VendorError &&
        err.code === 'UPSTREAM_HTTP_ERROR' &&
        err.status === 502 &&
        !err.message.includes(leakSecret)
    );

    // 5. Duplicate/missing IDs, non-array, wrong-length, malformed/oversized hex balance, malformed bytecode -> PARSE_ERROR
    const badPayloads = [
      { jsonrpc: '2.0', result: '0x0' },
      [{ jsonrpc: '2.0', id: 1, result: '0x0' }],
      [
        { jsonrpc: '2.0', id: 1, result: '0x0' },
        { jsonrpc: '2.0', id: 2, result: '0x' },
        { jsonrpc: '2.0', id: 3, result: '0x' }
      ],
      [null, { jsonrpc: '2.0', id: 2, result: '0x' }],
      [
        { jsonrpc: '2.0', id: 1, result: '0x0' },
        { jsonrpc: '2.0', id: 1, result: '0x0' }
      ],
      [
        { jsonrpc: '2.0', id: 2, result: '0x' },
        { jsonrpc: '2.0', id: 2, result: '0x' }
      ],
      [
        { jsonrpc: '2.0', id: 1, result: '0x0' },
        { jsonrpc: '2.0', id: 3, result: '0x' }
      ],
      [
        { jsonrpc: '2.0', id: '1', result: '0x0' },
        { jsonrpc: '2.0', id: '2', result: '0x' }
      ],
      [
        { jsonrpc: '2.0', id: 1, result: '0x' },
        { jsonrpc: '2.0', id: 2, result: '0x' }
      ],
      [
        { jsonrpc: '2.0', id: 1, result: '100' },
        { jsonrpc: '2.0', id: 2, result: '0x' }
      ],
      [
        { jsonrpc: '2.0', id: 1, result: '0x' + 'f'.repeat(65) },
        { jsonrpc: '2.0', id: 2, result: '0x' }
      ],
      [
        { jsonrpc: '2.0', id: 1, result: '0x0' },
        { jsonrpc: '2.0', id: 2, result: '0x123' }
      ],
      [
        { jsonrpc: '2.0', id: 1, result: '0x0' },
        { jsonrpc: '2.0', id: 2, result: null }
      ]
    ];

    for (const bad of badPayloads) {
      await assert.rejects(
        () => callWithBody(bad),
        (err) => err instanceof VendorError && err.code === 'PARSE_ERROR',
        `Expected PARSE_ERROR for payload ${JSON.stringify(bad)}`
      );
    }
  });

  test('isolates rate-limit buckets per RPC host, blocks 302/307 redirects with SSRF_BLOCKED, and rejects invalid/prototype chains with 0 fetches', async () => {
    const registry = createVendorRegistry();
    registerCryptoMarketWrappers(registry);

    const baseSpec = registry.get('evm-rpc-address');
    const tightRegistry = createVendorRegistry();
    tightRegistry.register({
      ...baseSpec,
      rateLimit: { requestsPerSecond: 1, burst: 1, minIntervalMs: 1000, maxWaitMs: 20, maxQueueDepth: 1 },
      cacheTtlMs: 0
    });
    const route = createSaasResellerRoute({
      registry: tightRegistry,
      resolveDns: PUBLIC_DNS,
      rateLimiter: createUpstreamRateLimiter()
    });

    const okFetch = async () =>
      new Response(
        JSON.stringify([
          { jsonrpc: '2.0', id: 1, result: '0x5' },
          { jsonrpc: '2.0', id: 2, result: '0x' }
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );

    // Exhaust ethereum-rpc.publicnode.com bucket
    await quoteAndRedeem(route, tightRegistry, 'evm-rpc-address', { chain: 'ethereum', address: VALID_ADDR }, okFetch);
    await assert.rejects(
      () => quoteAndRedeem(route, tightRegistry, 'evm-rpc-address', { chain: 'ethereum', address: VALID_ADDR }, okFetch),
      (err) => err instanceof VendorError && err.code === 'RATE_LIMITED'
    );
    // Immediate base call on mainnet.base.org succeeds in its own host bucket
    const baseOut = await quoteAndRedeem(route, tightRegistry, 'evm-rpc-address', { chain: 'base', address: VALID_ADDR }, okFetch);
    assert.equal(baseOut.res.status, 200);
    assert.equal(baseOut.data.coinBalanceWei, '5');

    // 302 and 307 redirects MUST be rejected with SSRF_BLOCKED (maxRedirects: 0)
    for (const status of [302, 307]) {
      const chain = status === 302 ? 'optimism' : 'arbitrum';
      const redirectFetch = async () =>
        new Response('', {
          status,
          headers: { location: 'https://ethereum-rpc.publicnode.com/' }
        });
      await assert.rejects(
        () => quoteAndRedeem(route, tightRegistry, 'evm-rpc-address', { chain, address: VALID_ADDR }, redirectFetch),
        (err) => err instanceof VendorError && err.code === 'SSRF_BLOCKED'
      );
    }

    // Invalid / prototype chains fail validation BEFORE fetchImpl
    let fetchCalls = 0;
    const neverFetch = async () => {
      fetchCalls += 1;
      return new Response('[]', { status: 200 });
    };
    for (const badChain of ['__proto__', 'constructor', 'toString', 'solana', '']) {
      await assert.rejects(
        () => quoteAndRedeem(route, tightRegistry, 'evm-rpc-address', { chain: badChain, address: VALID_ADDR }, neverFetch),
        (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR'
      );
    }
    assert.equal(fetchCalls, 0);
  });
});
