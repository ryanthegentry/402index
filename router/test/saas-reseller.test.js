import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { z } from 'zod';

import { CANONICAL_CAPABILITIES as ROOT_CANONICAL_CAPABILITIES } from '../../src/ops/decide.js';
import {
  CANONICAL_CAPABILITIES,
  VendorError,
  createVendorRegistry,
  createVendorCache,
  createUpstreamRateLimiter,
  buildCacheKey
} from '../dist/vendors/registry.js';
import {
  DEFAULT_USER_AGENT,
  isPrivateIp,
  validateBaseUrl,
  validateUpstreamUrl,
  safeFetch
} from '../dist/vendors/safe-fetch.js';
import { buildRegistry, SettlementError } from '../dist/settlement/index.js';
import { createZeroCogsSettlement } from '../dist/settlement/zero-cogs.js';
import { buildRoutes } from '../dist/routes/index.js';
import { createSaasResellerRoute } from '../dist/routes/saas-reseller.js';
import {
  computeToolSchemaHash,
  deriveUpstreamPaymentProof,
  verifyReceiptProof
} from '../dist/receipts.js';
import { openRouterDb } from '../dist/db.js';
import { createLedger } from '../dist/ledger.js';
import { createCredentials, retryUnredeemed } from '../dist/credentials.js';
import { loadConfig } from '../dist/config.js';
import { createRouterApp } from '../dist/index.js';
import { createDefaultZeroCogsRegistry } from '../dist/vendors/zero-cogs/index.js';
import { registerPaidGreenWrappers } from '../dist/vendors/paid-green/index.js';
import { fakeBilling, callInvoke } from './helpers/invoke-harness.js';

const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];
const STATE_KEY = 'cd'.repeat(32);

function makeWrapperSpec(overrides = {}) {
  return {
    slug: 'sec-edgar-company',
    name: 'SEC EDGAR Company Facts',
    description: 'Public SEC EDGAR company facts wrapper',
    capability: 'financial-filings',
    upstreamBaseUrl: 'https://data.sec.gov',
    httpMethod: 'GET',
    paramsSchema: z.object({
      cik: z.string().regex(/^\d{1,10}$/, 'CIK must be 1-10 digits')
    }),
    inputSchema: {
      type: 'object',
      properties: { cik: { type: 'string' } },
      required: ['cik']
    },
    priceUsd: 0.02,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    rateLimit: {
      requestsPerSecond: 10,
      burst: 5,
      maxWaitMs: 500,
      maxQueueDepth: 8
    },
    cacheTtlMs: 60_000,
    buildRequest: ({ cik }) => ({
      url: `https://data.sec.gov/api/xbrl/companyfacts/CIK${cik.padStart(10, '0')}.json`,
      headers: { Accept: 'application/json' }
    }),
    parseResponse: (_res, bodyText) => {
      const parsed = JSON.parse(bodyText);
      return { entityName: parsed.entityName, cik: parsed.cik };
    },
    ...overrides
  };
}

// =========================================================================
// 1. Capability Parity & Vendor Registry
// =========================================================================

describe('1. CANONICAL_CAPABILITIES parity & VendorRegistry validation', () => {
  test('router CANONICAL_CAPABILITIES matches root src/ops/decide.js 30-slug allowlist verbatim', () => {
    assert.equal(CANONICAL_CAPABILITIES.length, 30);
    assert.deepEqual([...CANONICAL_CAPABILITIES], [...ROOT_CANONICAL_CAPABILITIES]);
    assert.ok(Object.isFrozen(CANONICAL_CAPABILITIES));
  });

  test('registers valid wrappers, retrieves by slug/list/capability, and rejects duplicates', () => {
    const registry = createVendorRegistry();
    const specA = makeWrapperSpec({ slug: 'sec-edgar-facts', capability: 'financial-filings' });
    const specB = makeWrapperSpec({
      slug: 'noaa-forecast',
      name: 'NOAA Weather Forecast',
      capability: 'weather-geo',
      upstreamBaseUrl: 'https://api.weather.gov',
      buildRequest: ({ cik }) => ({ url: `https://api.weather.gov/points/${cik}` })
    });

    registry.register(specA);
    registry.register(specB);

    assert.equal(registry.get('sec-edgar-facts')?.slug, 'sec-edgar-facts');
    assert.equal(registry.get('nonexistent'), undefined);
    assert.equal(registry.list().length, 2);
    assert.deepEqual(
      registry.findByCapability('financial-filings').map((s) => s.slug),
      ['sec-edgar-facts']
    );
    assert.deepEqual(
      registry.findByCapability('weather-geo').map((s) => s.slug),
      ['noaa-forecast']
    );
    assert.deepEqual(registry.findByCapability('web-search'), []);

    assert.throws(
      () => registry.register(makeWrapperSpec({ slug: 'sec-edgar-facts' })),
      (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR' && /duplicate/i.test(err.message)
    );
  });

  test('rejects invalid slugs, capabilities, pricing, cogs, resaleTier, and unsafe base URLs', () => {
    const registry = createVendorRegistry();
    const badSpecs = [
      ['uppercase slug', { slug: 'BadSlug' }],
      ['underscore slug', { slug: 'bad_slug' }],
      ['too-long slug (65 chars)', { slug: 'a'.repeat(65) }],
      ['empty slug', { slug: '' }],
      ['non-canonical capability', { capability: 'made-up-cap' }],
      ['zero priceUsd', { priceUsd: 0 }],
      ['negative priceUsd', { priceUsd: -0.01 }],
      ['NaN priceUsd', { priceUsd: Number.NaN }],
      ['non-zero cogsUsd', { cogsUsd: 0.01 }],
      ['wrong resaleTier', { resaleTier: 'open_l402' }],
      ['http base URL', { upstreamBaseUrl: 'http://data.sec.gov' }],
      ['userinfo in base URL', { upstreamBaseUrl: 'https://user:pass@data.sec.gov' }],
      ['localhost base URL', { upstreamBaseUrl: 'https://localhost/api' }],
      ['.localhost base URL', { upstreamBaseUrl: 'https://api.localhost' }],
      ['.local base URL', { upstreamBaseUrl: 'https://printer.local' }],
      ['.internal base URL', { upstreamBaseUrl: 'https://router.railway.internal' }],
      ['private IPv4 literal', { upstreamBaseUrl: 'https://169.254.169.254' }],
      ['loopback IPv4 literal', { upstreamBaseUrl: 'https://127.0.0.1' }],
      ['private IPv6 literal', { upstreamBaseUrl: 'https://[::1]' }],
      ['NAT64 IPv6 literal', { upstreamBaseUrl: 'https://[64:ff9b::1]' }],
      ['IPv4-mapped IPv6 literal', { upstreamBaseUrl: 'https://[::ffff:7f00:1]' }]
    ];

    for (const [label, patch] of badSpecs) {
      assert.throws(
        () => registry.register(makeWrapperSpec({ slug: `valid-${Math.random().toString(36).slice(2, 8)}`, ...patch })),
        (err) => err instanceof VendorError,
        `Expected registry.register() to reject: ${label}`
      );
    }

    // 64-char slug is allowed
    const slug64 = 'a'.repeat(64);
    registry.register(makeWrapperSpec({ slug: slug64 }));
    assert.equal(registry.get(slug64)?.slug, slug64);
  });

  test('validates wrapper params via Zod v4 safeParse and exposes error.issues on failure', async () => {
    const registry = createVendorRegistry();
    const spec = makeWrapperSpec();
    registry.register(spec);

    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS });
    const candidate = {
      id: spec.slug,
      name: spec.name,
      url: spec.upstreamBaseUrl,
      priceSats: 0,
      latencyMs: 50,
      httpMethod: 'GET',
      score: 1,
      fallback: false,
      degradedRoutes: [],
      belowCatalogFloor: false,
      resaleTier: 'zero_cogs_public',
      wrapperSlug: spec.slug
    };

    await assert.rejects(
      () =>
        route.quote(
          candidate,
          { url: spec.upstreamBaseUrl, method: 'GET', rawInput: JSON.stringify({ cik: 'NOT-DIGITS' }) },
          { fetchImpl: async () => { throw new Error('must not fetch'); } }
        ),
      (err) =>
        err instanceof VendorError &&
        err.code === 'VALIDATION_ERROR' &&
        Array.isArray(err.details) &&
        err.details.length > 0 &&
        typeof err.details[0].message === 'string'
    );
  });
});

// =========================================================================
// 2. SSRF Guard, DNS Rebinding, Redirects, Streaming MaxBytes & Timeout
// =========================================================================

describe('2. SSRF guard, DNS rebinding, redirects, streaming cap & timeouts', () => {
  test('isPrivateIp blocks all private/reserved IPv4 and IPv6 ranges and allows public IPs', () => {
    const blocked = [
      '10.0.0.1',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.1',
      '127.0.0.1',
      '169.254.169.254',
      '0.0.0.0',
      '0.1.2.3',
      '100.64.0.1',
      '100.127.255.254',
      '224.0.0.1',
      '239.255.255.250',
      '240.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      '::127.0.0.1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:7f00:1',
      '::ffff:a9fe:a9fe',
      '64:ff9b::1',
      '64:ff9b:1::1',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'fec0::1',
      'ff02::1',
      '2001:db8::1',
      '',
      'not-an-ip'
    ];
    for (const ip of blocked) {
      assert.equal(isPrivateIp(ip), true, `Expected isPrivateIp("${ip}") to be true`);
    }

    const allowed = [
      '93.184.216.34',
      '8.8.8.8',
      '1.1.1.1',
      '172.32.0.1',
      '100.128.0.1',
      '2606:2800:220:1:248:1893:25c8:1946',
      '2001:4860:4860::8888'
    ];
    for (const ip of allowed) {
      assert.equal(isPrivateIp(ip), false, `Expected isPrivateIp("${ip}") to be false`);
    }
  });

  test('blocks DNS rebinding, empty DNS results, DNS failures, and origin-escape BEFORE calling fetchImpl', async () => {
    let fetchCalls = 0;
    const neverFetch = async () => {
      fetchCalls += 1;
      return new Response('should not happen', { status: 200 });
    };

    // DNS resolves to cloud metadata IP
    await assert.rejects(
      () =>
        safeFetch('https://data.sec.gov/api/test', {
          baseUrl: 'https://data.sec.gov',
          fetchImpl: neverFetch,
          resolveDns: async () => [{ address: '169.254.169.254', family: 4 }]
        }),
      (err) => err instanceof VendorError && err.code === 'SSRF_BLOCKED'
    );

    // DNS returns one public IP and one private IPv6 -> must fail closed
    await assert.rejects(
      () =>
        safeFetch('https://data.sec.gov/api/test', {
          baseUrl: 'https://data.sec.gov',
          fetchImpl: neverFetch,
          resolveDns: async () => [
            { address: '93.184.216.34', family: 4 },
            { address: 'fd00::1', family: 6 }
          ]
        }),
      (err) => err instanceof VendorError && err.code === 'SSRF_BLOCKED'
    );

    // DNS returns empty array -> fail closed
    await assert.rejects(
      () =>
        safeFetch('https://data.sec.gov/api/test', {
          baseUrl: 'https://data.sec.gov',
          fetchImpl: neverFetch,
          resolveDns: async () => []
        }),
      (err) => err instanceof VendorError && err.code === 'SSRF_BLOCKED'
    );

    // DNS throws -> fail closed
    await assert.rejects(
      () =>
        safeFetch('https://data.sec.gov/api/test', {
          baseUrl: 'https://data.sec.gov',
          fetchImpl: neverFetch,
          resolveDns: async () => {
            throw new Error('ENOTFOUND');
          }
        }),
      (err) => err instanceof VendorError && err.code === 'SSRF_BLOCKED'
    );

    // Origin escape attempts (e.g. buildRequest returning protocol-relative or alternate origin)
    for (const escaped of [
      'https://169.254.169.254/latest/meta-data',
      'http://data.sec.gov/api/test',
      'https://user:pass@data.sec.gov/api/test',
      'https://evil.example.com/api/test',
      'https://data.sec.gov:8443/api/test',
      '//169.254.169.254/latest/meta-data'
    ]) {
      await assert.rejects(
        () =>
          validateUpstreamUrl(escaped, 'https://data.sec.gov', {
            resolveDns: PUBLIC_DNS
          }),
        (err) => err instanceof VendorError && err.code === 'SSRF_BLOCKED',
        `Expected origin escape to be blocked: ${escaped}`
      );
    }

    assert.equal(fetchCalls, 0, 'fetchImpl must never be called when SSRF validation fails');
  });

  test('blocks 3xx redirects by default and re-validates every hop when maxRedirects > 0 (capped <= 3)', async () => {
    const seenRedirects = [];
    const redirectFetch = async (url, init) => {
      seenRedirects.push({ url: String(url), redirect: init.redirect, ua: init.headers?.['User-Agent'] });
      if (String(url).endsWith('/start')) {
        return new Response('', { status: 302, headers: { location: '/hop1' } });
      }
      if (String(url).endsWith('/hop1')) {
        return new Response('', { status: 302, headers: { location: 'https://169.254.169.254/meta' } });
      }
      return new Response('{"ok":true}', { status: 200 });
    };

    // Default maxRedirects=0 fails closed on 302
    await assert.rejects(
      () =>
        safeFetch('https://data.sec.gov/start', {
          baseUrl: 'https://data.sec.gov',
          fetchImpl: redirectFetch,
          resolveDns: PUBLIC_DNS
        }),
      (err) => err instanceof VendorError && err.code === 'SSRF_BLOCKED'
    );
    assert.equal(seenRedirects[0].redirect, 'manual');
    assert.equal(seenRedirects[0].ua, DEFAULT_USER_AGENT);

    // maxRedirects=2 follows same-origin hop1, then blocks cross-origin hop2 to metadata IP
    await assert.rejects(
      () =>
        safeFetch('https://data.sec.gov/start', {
          baseUrl: 'https://data.sec.gov',
          maxRedirects: 2,
          fetchImpl: redirectFetch,
          resolveDns: PUBLIC_DNS
        }),
      (err) => err instanceof VendorError && err.code === 'SSRF_BLOCKED'
    );
    assert.equal(seenRedirects.some((r) => r.url.includes('169.254.169.254')), false);

    // maxRedirects > 3 is clamped to 3
    let hopCount = 0;
    const loopFetch = async (url) => {
      hopCount += 1;
      return new Response('', { status: 302, headers: { location: `/loop-${hopCount}` } });
    };
    await assert.rejects(
      () =>
        safeFetch('https://data.sec.gov/loop-0', {
          baseUrl: 'https://data.sec.gov',
          maxRedirects: 10,
          fetchImpl: loopFetch,
          resolveDns: PUBLIC_DNS
        }),
      (err) => err instanceof VendorError && err.code === 'SSRF_BLOCKED'
    );
    assert.equal(hopCount, 4, 'initial request + max 3 redirect hops = 4 calls');
  });

  test('enforces upfront Content-Length check and streaming maxBytes (including multi-byte UTF-8) with reader cancellation', async () => {
    // 1. Upfront Content-Length fast rejection
    let streamPulled = false;
    let streamCancelled = false;
    const clFetch = async () =>
      new Response(
        new ReadableStream(
          {
            pull() {
              streamPulled = true;
            },
            cancel() {
              streamCancelled = true;
            }
          },
          { highWaterMark: 0 }
        ),
        {
          status: 200,
          headers: { 'content-length': String(3 * 1024 * 1024) }
        }
      );

    await assert.rejects(
      () =>
        safeFetch('https://data.sec.gov/big', {
          baseUrl: 'https://data.sec.gov',
          fetchImpl: clFetch,
          resolveDns: PUBLIC_DNS
        }),
      (err) => err instanceof VendorError && err.code === 'RESPONSE_TOO_LARGE'
    );
    assert.equal(streamPulled, false, 'Content-Length check must reject before pulling stream');
    assert.equal(streamCancelled, true, 'Content-Length rejection must cancel underlying body');

    // 2. Multi-chunk streaming overflow without Content-Length (> 2 MiB) cancels reader & aborts
    let cancelled = false;
    let signalAborted = false;
    let chunksSent = 0;
    const bigStreamFetch = async (_url, init) => {
      init.signal.addEventListener('abort', () => {
        signalAborted = true;
      });
      const chunk = new Uint8Array(600 * 1024).fill(0x61); // 600 KiB each; 4th chunk = 2.4 MiB > 2 MiB
      return new Response(
        new ReadableStream(
          {
            pull(controller) {
              chunksSent += 1;
              controller.enqueue(chunk);
            },
            cancel() {
              cancelled = true;
            }
          },
          { highWaterMark: 0 }
        ),
        { status: 200 }
      );
    };

    await assert.rejects(
      () =>
        safeFetch('https://data.sec.gov/stream', {
          baseUrl: 'https://data.sec.gov',
          fetchImpl: bigStreamFetch,
          resolveDns: PUBLIC_DNS
        }),
      (err) => err instanceof VendorError && err.code === 'RESPONSE_TOO_LARGE'
    );
    assert.equal(cancelled, true, 'reader must be cancelled on overflow');
    assert.equal(signalAborted, true, 'AbortController must abort on overflow');
    assert.ok(chunksSent <= 4, `should stop as soon as cap exceeded, sent ${chunksSent} chunks`);

    // 3. Multi-byte UTF-8 exact byteLength accounting (e.g. 4-byte emoji exceeds 10 bytes even though 3 chars)
    const utf8Fetch = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('😀😀😀')); // 12 bytes, 3 codepoints
            controller.close();
          }
        }),
        { status: 200 }
      );
    await assert.rejects(
      () =>
        safeFetch('https://data.sec.gov/utf8', {
          baseUrl: 'https://data.sec.gov',
          maxBytes: 10,
          fetchImpl: utf8Fetch,
          resolveDns: PUBLIC_DNS
        }),
      (err) => err instanceof VendorError && err.code === 'RESPONSE_TOO_LARGE'
    );
  });

  test('enforces AbortController timeout across slow streaming body reads', async () => {
    let readerCancelled = false;
    const slowBodyFetch = async () =>
      new Response(
        new ReadableStream({
          pull() {
            return new Promise(() => {}); // hangs forever after headers
          },
          cancel() {
            readerCancelled = true;
          }
        }),
        { status: 200 }
      );

    // Keep the event loop alive while the unref'd safeFetch timeout fires against the synthetic stream
    const keepAlive = setTimeout(() => {}, 1000);
    try {
      await assert.rejects(
        () =>
          safeFetch('https://data.sec.gov/slow', {
            baseUrl: 'https://data.sec.gov',
            timeoutMs: 60,
            fetchImpl: slowBodyFetch,
            resolveDns: PUBLIC_DNS
          }),
        (err) => err instanceof VendorError && err.code === 'UPSTREAM_TIMEOUT'
      );
      assert.equal(readerCancelled, true, 'timed-out streaming body must cancel reader');
    } finally {
      clearTimeout(keepAlive);
    }
  });
});

// =========================================================================
// 3. Rate Limiter & Bounded LRU Cache
// =========================================================================

describe('3. Hostname-shared rate limiter & dual-bounded LRU cache', () => {
  test('two wrappers on the same upstream host share one rate-limit bucket, cache hits bypass limiter, and overflow fails fast with RATE_LIMITED', async () => {
    const limiter = createUpstreamRateLimiter();
    const cache = createVendorCache({ maxEntries: 10, maxTotalBytes: 1024 * 1024 });
    const registry = createVendorRegistry();

    // Two distinct wrappers sharing host data.sec.gov with tight burst=1, rps=2, maxWaitMs=50
    const tightLimit = { requestsPerSecond: 2, burst: 1, maxWaitMs: 50, maxQueueDepth: 2 };
    registry.register(
      makeWrapperSpec({
        slug: 'sec-wrapper-a',
        rateLimit: tightLimit,
        cacheTtlMs: 60_000,
        buildRequest: ({ cik }) => ({ url: `https://data.sec.gov/a/${cik}` })
      })
    );
    registry.register(
      makeWrapperSpec({
        slug: 'sec-wrapper-b',
        rateLimit: tightLimit,
        cacheTtlMs: 60_000,
        buildRequest: ({ cik }) => ({ url: `https://data.sec.gov/b/${cik}` })
      })
    );

    let fetchCount = 0;
    const okFetch = async () => {
      fetchCount += 1;
      return new Response(JSON.stringify({ entityName: 'Acme', cik: '1' }), { status: 200 });
    };

    const route = createSaasResellerRoute({
      registry,
      resolveDns: PUBLIC_DNS,
      cache,
      rateLimiter: limiter
    });

    // 1st call via wrapper A consumes the single token on bucket "data.sec.gov"
    const res1 = await route.redeem(
      { redeem_url: 'https://data.sec.gov/a/1', http_method: 'GET', body: null, credential: 'sec-wrapper-a' },
      { proof: 'zero-cogs:sec-wrapper-a:' + '0'.repeat(64) },
      { timeoutMs: 5000, fetchImpl: okFetch }
    );
    assert.equal(res1.status, 200);
    assert.equal(fetchCount, 1);

    // Cache hit for wrapper A MUST bypass the rate limiter completely even though bucket is empty
    const resCached = await route.redeem(
      { redeem_url: 'https://data.sec.gov/a/1', http_method: 'GET', body: null, credential: 'sec-wrapper-a' },
      { proof: 'zero-cogs:sec-wrapper-a:' + '0'.repeat(64) },
      { timeoutMs: 5000, fetchImpl: okFetch }
    );
    assert.equal(resCached.status, 200);
    assert.equal(fetchCount, 1, 'cache hit must not call fetchImpl');

    // Immediate call via wrapper B (different wrapper, SAME host data.sec.gov) hits shared empty bucket
    // Required wait is 500ms > maxWaitMs 50ms -> fails fast with RATE_LIMITED
    const t0 = Date.now();
    await assert.rejects(
      () =>
        route.redeem(
          { redeem_url: 'https://data.sec.gov/b/2', http_method: 'GET', body: null, credential: 'sec-wrapper-b' },
          { proof: 'zero-cogs:sec-wrapper-b:' + '0'.repeat(64) },
          { timeoutMs: 5000, fetchImpl: okFetch }
        ),
      (err) => err instanceof VendorError && err.code === 'RATE_LIMITED'
    );
    assert.ok(Date.now() - t0 < 200, 'RATE_LIMITED must fail fast without waiting');
  });

  test('LRU cache enforces maxEntries, maxTotalBytes, POST body separation, clone isolation, and TTL expiry', () => {
    let fakeNow = 1_000_000;
    const cache = createVendorCache({
      maxEntries: 2,
      maxTotalBytes: 400,
      nowMs: () => fakeNow
    });

    // Canonical key: query param order & JSON body key order normalize; different POST bodies separate
    const k1 = buildCacheKey({
      slug: 'w',
      method: 'POST',
      url: 'https://api.example.com/v1?b=2&a=1',
      body: '{"z":1,"a":2}'
    });
    const k1Same = buildCacheKey({
      slug: 'w',
      method: 'post',
      url: 'https://api.example.com/v1?a=1&b=2',
      body: '{"a":2,"z":1}'
    });
    const k2DiffBody = buildCacheKey({
      slug: 'w',
      method: 'POST',
      url: 'https://api.example.com/v1?a=1&b=2',
      body: '{"a":999,"z":1}'
    });
    assert.equal(k1, k1Same);
    assert.notEqual(k1, k2DiffBody);

    // Clone isolation
    const original = { nested: { val: 'clean' } };
    assert.equal(cache.set(k1, original, 10_000), true);
    original.nested.val = 'mutated-after-set';
    const hit1 = cache.get(k1);
    assert.deepEqual(hit1, { nested: { val: 'clean' } });
    hit1.nested.val = 'mutated-by-caller';
    assert.deepEqual(cache.get(k1), { nested: { val: 'clean' } });

    // Oversized single entry > maxTotalBytes refused
    assert.equal(cache.set('huge', { blob: 'x'.repeat(500) }, 10_000), false);
    assert.equal(cache.get('huge'), undefined);

    // maxEntries=2 LRU eviction (touch k1 so k2 is evicted when k3 arrives)
    assert.equal(cache.set(k2DiffBody, { v: 2 }, 10_000), true);
    assert.ok(cache.get(k1)); // refresh k1 as MRU
    assert.equal(cache.set('k3', { v: 3 }, 10_000), true);
    assert.equal(cache.get(k2DiffBody), undefined, 'LRU entry k2 must be evicted');
    assert.ok(cache.get(k1), 'MRU entry k1 must remain');
    assert.ok(cache.get('k3'));

    // maxTotalBytes eviction
    assert.equal(cache.set('k4', { pad: 'y'.repeat(180) }, 10_000), true);
    assert.ok(cache.stats().totalBytes <= 400);

    // TTL expiry
    fakeNow += 15_000;
    assert.equal(cache.get('k4'), undefined);
    assert.equal(cache.stats().entries, 0);
  });

  test('non-2xx responses throw sanitized UPSTREAM_HTTP_ERROR and parse throws PARSE_ERROR — neither is cached', async () => {
    const registry = createVendorRegistry();
    registry.register(makeWrapperSpec({ slug: 'err-wrapper', cacheTtlMs: 60_000 }));
    const cache = createVendorCache();
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS, cache });

    // Non-2xx with sensitive upstream body must NOT leak body into error message
    const secretBody = 'SENSITIVE_UPSTREAM_INTERNAL_TOKEN_XYZ_999';
    await assert.rejects(
      () =>
        route.redeem(
          { redeem_url: 'https://data.sec.gov/api/xbrl/companyfacts/CIK0000320193.json', http_method: 'GET', body: null, credential: 'err-wrapper' },
          { proof: 'zero-cogs:err-wrapper:' + '1'.repeat(64) },
          { timeoutMs: 5000, fetchImpl: async () => new Response(secretBody, { status: 502 }) }
        ),
      (err) =>
        err instanceof VendorError &&
        err.code === 'UPSTREAM_HTTP_ERROR' &&
        err.status === 502 &&
        !err.message.includes(secretBody)
    );
    assert.equal(cache.stats().entries, 0, 'non-2xx must never be cached');

    // Invalid JSON causing parseResponse throw -> PARSE_ERROR, never cached
    await assert.rejects(
      () =>
        route.redeem(
          { redeem_url: 'https://data.sec.gov/api/xbrl/companyfacts/CIK0000320193.json', http_method: 'GET', body: null, credential: 'err-wrapper' },
          { proof: 'zero-cogs:err-wrapper:' + '1'.repeat(64) },
          { timeoutMs: 5000, fetchImpl: async () => new Response('<html>not json</html>', { status: 200 }) }
        ),
      (err) => err instanceof VendorError && err.code === 'PARSE_ERROR'
    );
    assert.equal(cache.stats().entries, 0, 'parse errors must never be cached');
  });

  test('shouldCache validates at registration, gates cache writes on false, and fails open to HTTP 200 without caching on throw (#659)', async () => {
    const registry = createVendorRegistry();

    // (a) Non-function shouldCache rejected at registration time
    for (const bad of [true, 'true', 123, {}]) {
      assert.throws(
        () =>
          registry.register(
            makeWrapperSpec({
              slug: `bad-should-cache-${typeof bad}`,
              shouldCache: bad
            })
          ),
        (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR' && /shouldCache/i.test(err.message)
      );
    }

    // (b) shouldCache returning false prevents caching; returning true caches
    registry.register(
      makeWrapperSpec({
        slug: 'conditional-cache',
        cacheTtlMs: 60_000,
        parseResponse: (_res, bodyText) => JSON.parse(bodyText),
        shouldCache: (cached) => cached.items.length > 0
      })
    );

    // (c) throwing shouldCache still returns HTTP 200 MISS and skips caching
    registry.register(
      makeWrapperSpec({
        slug: 'throwing-should-cache',
        cacheTtlMs: 60_000,
        parseResponse: (_res, bodyText) => JSON.parse(bodyText),
        shouldCache: () => {
          throw new Error('predicate boom');
        }
      })
    );

    const cache = createVendorCache();
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS, cache });

    let emptyFetches = 0;
    const emptyFetch = async () => {
      emptyFetches += 1;
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    };
    const emptyJob = {
      redeem_url: 'https://data.sec.gov/api/xbrl/companyfacts/CIK0000000001.json',
      http_method: 'GET',
      body: null,
      credential: 'conditional-cache'
    };
    const emptyProof = { proof: 'zero-cogs:conditional-cache:' + 'a'.repeat(64) };

    const e1 = await route.redeem(emptyJob, emptyProof, { timeoutMs: 5000, fetchImpl: emptyFetch });
    assert.equal(e1.status, 200);
    assert.equal(e1.headers.get('x-402index-cache'), 'MISS');
    assert.deepEqual(await e1.json(), { items: [] });

    const e2 = await route.redeem(emptyJob, emptyProof, { timeoutMs: 5000, fetchImpl: emptyFetch });
    assert.equal(e2.status, 200);
    assert.equal(e2.headers.get('x-402index-cache'), 'MISS');
    assert.equal(emptyFetches, 2, 'shouldCache returning false must bypass cache and re-fetch upstream');
    assert.equal(cache.stats().entries, 0);

    // Non-empty payload returns true -> cached on second call
    let populatedFetches = 0;
    const populatedFetch = async () => {
      populatedFetches += 1;
      return new Response(JSON.stringify({ items: ['ok'] }), { status: 200 });
    };
    const p1 = await route.redeem(emptyJob, emptyProof, { timeoutMs: 5000, fetchImpl: populatedFetch });
    assert.equal(p1.headers.get('x-402index-cache'), 'MISS');
    const p2 = await route.redeem(emptyJob, emptyProof, { timeoutMs: 5000, fetchImpl: populatedFetch });
    assert.equal(p2.headers.get('x-402index-cache'), 'HIT');
    assert.deepEqual(await p2.json(), { items: ['ok'] });
    assert.equal(populatedFetches, 1);

    // Throwing shouldCache still returns HTTP 200 MISS and skips caching
    let throwFetches = 0;
    const throwFetch = async () => {
      throwFetches += 1;
      return new Response(JSON.stringify({ entityName: 'Safe', cik: '2' }), { status: 200 });
    };
    const throwJob = {
      redeem_url: 'https://data.sec.gov/api/xbrl/companyfacts/CIK0000000002.json',
      http_method: 'GET',
      body: null,
      credential: 'throwing-should-cache'
    };
    const throwProof = { proof: 'zero-cogs:throwing-should-cache:' + 'b'.repeat(64) };

    const t1 = await route.redeem(throwJob, throwProof, { timeoutMs: 5000, fetchImpl: throwFetch });
    assert.equal(t1.status, 200);
    assert.equal(t1.headers.get('x-402index-cache'), 'MISS');
    assert.deepEqual(await t1.json(), { entityName: 'Safe', cik: '2' });

    const t2 = await route.redeem(throwJob, throwProof, { timeoutMs: 5000, fetchImpl: throwFetch });
    assert.equal(t2.status, 200);
    assert.equal(t2.headers.get('x-402index-cache'), 'MISS');
    assert.equal(throwFetches, 2, 'throwing shouldCache must not cache the response');
  });
});

// =========================================================================
// 4. Zero-COGS Settlement Adapter & Receipts Compatibility
// =========================================================================

describe('4. ZeroCogsSettlementAdapter, realFloors preservation, and receipt proofs', () => {
  test('selects zero-cogs for reseller alongside live breez-spark without changing L402 realFloors or x402-stub', async () => {
    const registry = buildRegistry({
      settlementAdapter: 'breez-spark',
      breez: {
        apiKey: 'test-key',
        mnemonic: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
        storageDir: '/tmp/unused-saas-breez',
        maxFeeSats: 15,
        maxFeeBps: 500,
        configured: true
      }
    });

    const realFloors = registry
      .all()
      .filter((a) => a.movesRealFunds)
      .map((a) => a.minSats);
    assert.deepEqual(realFloors, [1], 'realFloors for L402 must remain 1 sat for breez-spark');

    const slug64 = 'a'.repeat(64);
    const resellerReq = {
      rail: 'reseller',
      network: 'zero-cogs',
      asset: 'USD',
      amount: '20000',
      amountSats: 0,
      amountUsd: 0.02,
      payTo: null,
      credential: slug64,
      raw: '{"method":"GET","slug":"' + slug64 + '","url":"https://data.sec.gov/api/test"}',
      expiresAt: null
    };

    const adapter = registry.select(resellerReq);
    assert.ok(adapter);
    assert.equal(adapter.name, 'zero-cogs');
    assert.equal(adapter.movesRealFunds, false);
    assert.equal(adapter.minSats, 0);

    const s1 = await adapter.pay(resellerReq, { maxSats: 2000 });
    const s2 = await adapter.pay(resellerReq, { maxSats: 2000 });
    const expectedHash = createHash('sha256').update(resellerReq.raw, 'utf8').digest('hex');
    const expectedProof = `zero-cogs:${slug64}:${expectedHash}`;

    assert.equal(s1.proof, expectedProof);
    assert.equal(s1.proof.length, 139);
    assert.equal(s1.proof, s2.proof, 'proof must be deterministic');
    assert.equal(s1.proofKind, 'zero-cogs');
    assert.equal(s1.paidSats, 0);
    assert.equal(s1.paidAmount, '0');
    assert.equal(s1.feeSats, 0);
    assert.equal(s1.preimage, '');

    // deriveUpstreamPaymentProof preserves 139-char zero-cogs proof verbatim
    const derived = deriveUpstreamPaymentProof({ proof: s1.proof, proofKind: s1.proofKind });
    assert.equal(derived, expectedProof);

    // x402 still selects x402-stub and throws RAIL_UNAVAILABLE
    const x402Adapter = registry.select({
      rail: 'x402',
      network: 'eip155:8453',
      asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      amount: '10000',
      amountSats: null,
      payTo: '0x1111111111111111111111111111111111111111',
      credential: '',
      raw: 'abc',
      expiresAt: null
    });
    assert.equal(x402Adapter?.name, 'x402-stub');
    assert.equal(x402Adapter?.movesRealFunds, false);

    // payInvoice on zero-cogs throws RAIL_UNAVAILABLE
    await assert.rejects(
      () => createZeroCogsSettlement().payInvoice('lnbc100n1...', { maxSats: 2000 }),
      (err) => err instanceof SettlementError && err.code === 'RAIL_UNAVAILABLE'
    );
  });

  test('computeToolSchemaHash keeps L402 hashes identical when inputSchema omitted and incorporates inputSchema when provided', () => {
    const base = {
      serviceId: 'svc-1',
      upstream: 'https://api.example.com/v1/chat',
      httpMethod: 'POST',
      route: 'direct-l402',
      capabilities: ['ai-inference'],
      supplyTier: 'tier1_curated'
    };
    const hWithout = computeToolSchemaHash(base);
    const hNull = computeToolSchemaHash({ ...base, inputSchema: null });
    const hWith = computeToolSchemaHash({
      ...base,
      inputSchema: { type: 'object', properties: { cik: { type: 'string' } } }
    });
    assert.equal(hWithout, hNull);
    assert.notEqual(hWithout, hWith);
  });

  test('direct-l402 and l402space routes decline zero_cogs_public candidates; default routeOrder includes all 5 rails', () => {
    const cfg = loadConfig({ ROUTER_STATE_KEY: STATE_KEY });
    assert.deepEqual(cfg.routeOrder, ['saas-reseller', 'direct-x402', 'direct-mpp', 'direct-l402', 'l402space']);

    const routes = buildRoutes(['direct-l402', 'l402space']);
    const zeroCogsCandidate = {
      id: 'sec-edgar-company',
      name: 'SEC EDGAR',
      url: 'https://data.sec.gov',
      priceSats: 0,
      latencyMs: 50,
      httpMethod: 'GET',
      score: 1,
      fallback: false,
      degradedRoutes: [],
      belowCatalogFloor: false,
      protocol: 'L402',
      rails: ['L402'],
      resaleTier: 'zero_cogs_public'
    };
    for (const r of routes) {
      assert.equal(r.supports(zeroCogsCandidate), false, `${r.name} must not support zero_cogs_public`);
    }
  });
});

// =========================================================================
// 5. End-to-End MCP Invoke, #439 Merkle Receipts & retryUnredeemed Safety
// =========================================================================

describe('5. End-to-end SaasResellerRoute MCP invoke, #439 Merkle receipts, and credential safety', () => {
  test('delivers via live (non-mock) settlement, emits verifiable #439 Ed25519 Merkle receipt, writes 0 paid_credentials, and sends no L402 Authorization header', async (t) => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const signingKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    const vendorRegistry = createVendorRegistry();
    const spec = makeWrapperSpec({
      slug: 'sec-edgar-company',
      buildRequest: ({ cik }) => ({
        url: `https://data.sec.gov/api/xbrl/companyfacts/CIK${cik.padStart(10, '0')}.json`,
        headers: { Accept: 'application/json', 'X-Wrapper-Tag': 'edgar-v1' }
      })
    });
    vendorRegistry.register(spec);

    const upstreamCalls = [];
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/financial-filings/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'sec-edgar-company',
                name: 'SEC EDGAR Company Facts',
                url: 'https://data.sec.gov',
                protocol: 'L402',
                rails: ['reseller'],
                capabilities: ['financial-filings'],
                supply_tier: 'tier1_curated',
                resale_tier: 'zero_cogs_public',
                wrapper_slug: 'sec-edgar-company',
                health_status: 'healthy',
                http_method: 'GET',
                price_usd: 0.02,
                price_sats: 0,
                latency_p50_ms: 80,
                lnget_compatible: false,
                authority_score: 0.95,
                delivery_verified: true,
                delivery_rate: 1.0,
                fallbacks: []
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.startsWith('https://data.sec.gov/')) {
        upstreamCalls.push({ url: u, method: init.method, headers: init.headers });
        return new Response(JSON.stringify({ entityName: 'Apple Inc.', cik: 320193 }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      throw new Error(`unexpected fetch URL: ${u}`);
    };

    const billing = fakeBilling();
    const dataDir = mkdtempSync(join(tmpdir(), 'reseller-e2e-'));
    const cfg = loadConfig({
      ROUTER_DATA_DIR: dataDir,
      ROUTER_STATE_KEY: STATE_KEY,
      SETTLEMENT_ADAPTER: 'breez-spark', // live non-mock settlement config!
      ROUTER_ROUTE_ORDER: 'saas-reseller,direct-l402',
      ROUTER_MAX_SATS_PER_JOB: '2000',
      ROUTER_MAX_TOTAL_SATS: '20000',
      ROUTER_RECEIPTS_ENABLED: 'true',
      ROUTER_RECEIPT_SIGNING_KEY: signingKey
    });

    const { app, shutdown, routerDb, receiptStore, billingLedger } = createRouterApp(cfg, {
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
      refId: 'seed:reseller-1'
    });

    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    t.after(async () => {
      await shutdown();
      await new Promise((resolve) => server.close(resolve));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    const args = {
      capability: 'financial-filings',
      input: JSON.stringify({ cik: '320193' }),
      max_price_usd: 1.0
    };

    // Cold call -> requests consent and persists pending_jobs with new columns
    const cold = await callInvoke(baseUrl, args);
    assert.equal(cold.result.resultType, 'input_required');
    const pendingRow = routerDb.prepare('SELECT asset, amount, amount_usd, headers_json, rail, route FROM pending_jobs').get();
    assert.equal(pendingRow.rail, 'reseller');
    assert.equal(pendingRow.route, 'saas-reseller');
    assert.equal(pendingRow.asset, 'USD');
    assert.equal(pendingRow.amount, '20000');
    assert.equal(pendingRow.amount_usd, 0.02);
    assert.deepEqual(JSON.parse(pendingRow.headers_json), { Accept: 'application/json', 'X-Wrapper-Tag': 'edgar-v1' });

    // Approve -> executes settlement + safeFetch redemption + capture + #439 receipt
    const done = await callInvoke(baseUrl, args, {
      inputResponses: { consent: { action: 'accept', content: { approve: true } } },
      requestState: cold.result.requestState
    });
    assert.ok(!done.result.isError, JSON.stringify(done.result).slice(0, 400));
    const parsedDelivery = JSON.parse(done.result.content[0].text);
    assert.deepEqual(parsedDelivery, { entityName: 'Apple Inc.', cik: 320193 });

    // Verify upstream call headers: custom header preserved, NO Authorization: L402
    assert.equal(upstreamCalls.length, 1);
    assert.equal(upstreamCalls[0].headers['X-Wrapper-Tag'], 'edgar-v1');
    const authHeader = upstreamCalls[0].headers.Authorization ?? upstreamCalls[0].headers.authorization;
    assert.equal(authHeader, undefined, 'must NEVER send Authorization: L402 to public upstream');

    // Verify spend_ledger row
    const ledgerRow = routerDb.prepare('SELECT * FROM spend_ledger ORDER BY id DESC LIMIT 1').get();
    assert.equal(ledgerRow.rail, 'reseller');
    assert.equal(ledgerRow.route, 'saas-reseller');
    assert.equal(ledgerRow.adapter, 'zero-cogs');
    assert.equal(ledgerRow.sats, 0);
    assert.equal(ledgerRow.settled_sats, 0);
    assert.equal(ledgerRow.fee_sats, 0);
    assert.equal(ledgerRow.delivered, 1);
    assert.equal(ledgerRow.loss_sats, 0);
    assert.match(ledgerRow.upstream_payment_proof, /^zero-cogs:sec-edgar-company:[0-9a-f]{64}$/);

    // Verify ZERO rows in paid_credentials
    const credCount = routerDb.prepare('SELECT COUNT(*) AS c FROM paid_credentials').get().c;
    assert.equal(credCount, 0, 'zero-COGS reseller calls must NEVER insert into paid_credentials');

    // Verify #439 Ed25519 Merkle receipt proof offline
    const receiptMeta = done.result._meta['io.402index/receipt'];
    assert.equal(receiptMeta.rail, 'reseller');
    assert.equal(receiptMeta.route, 'saas-reseller');
    assert.equal(receiptMeta.paid_sats, 0);
    assert.ok(receiptMeta.receipt?.receipt_seq >= 1);

    const proof = receiptStore.getProof(receiptMeta.receipt.receipt_seq);
    assert.ok(proof);
    assert.equal(verifyReceiptProof(proof).valid, true);
    assert.equal(proof.payload.upstream_payment_proof, ledgerRow.upstream_payment_proof);
    assert.equal(proof.payload.tool_schema_hash, ledgerRow.tool_schema_hash);
    assert.equal(proof.payload.tool_schema_hash, computeToolSchemaHash({
      serviceId: 'sec-edgar-company',
      upstream: 'https://data.sec.gov',
      httpMethod: 'GET',
      route: 'saas-reseller',
      capabilities: ['financial-filings'],
      supplyTier: 'tier1_curated',
      inputSchema: spec.inputSchema
    }));
    assert.equal(billingLedger.getBalance('wire-test-agent').paidMicros, 10_000_000 - 20_000);
  });

  test('voids billing hold on upstream failure without writing paid_credentials', async (t) => {
    const vendorRegistry = createVendorRegistry();
    vendorRegistry.register(makeWrapperSpec({ slug: 'sec-fail-test' }));

    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/financial-filings/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'sec-fail-test',
                name: 'SEC Fail Test',
                url: 'https://data.sec.gov',
                protocol: 'L402',
                rails: ['reseller'],
                capabilities: ['financial-filings'],
                supply_tier: 'tier1_curated',
                resale_tier: 'zero_cogs_public',
                health_status: 'healthy',
                http_method: 'GET',
                price_usd: 0.02,
                price_sats: 0,
                latency_p50_ms: 80,
                fallbacks: []
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.startsWith('https://data.sec.gov/')) {
        return new Response('upstream secret crash details', { status: 503 });
      }
      throw new Error(`unexpected fetch URL: ${u}`);
    };

    const billing = fakeBilling();
    const cfg = loadConfig({
      ROUTER_DATA_DIR: mkdtempSync(join(tmpdir(), 'reseller-fail-')),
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
      refId: 'seed:reseller-fail'
    });

    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    t.after(async () => {
      await shutdown();
      await new Promise((resolve) => server.close(resolve));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    const args = { capability: 'financial-filings', input: JSON.stringify({ cik: '320193' }), max_price_usd: 1.0 };
    const cold = await callInvoke(baseUrl, args);
    const failed = await callInvoke(baseUrl, args, {
      inputResponses: { consent: { action: 'accept', content: { approve: true } } },
      requestState: cold.result.requestState
    });

    assert.equal(failed.result.isError, true);
    assert.match(failed.result.content[0].text, /charged \$0/i);
    assert.equal(failed.result.content[0].text.includes('upstream secret crash details'), false);
    assert.equal(billingLedger.getBalance('wire-test-agent').paidMicros, 10_000_000);
    assert.equal(routerDb.prepare('SELECT COUNT(*) AS c FROM paid_credentials').get().c, 0);

    const ledgerRow = routerDb.prepare('SELECT delivered, loss_sats FROM spend_ledger ORDER BY id DESC LIMIT 1').get();
    assert.equal(ledgerRow.delivered, 0);
    assert.equal(ledgerRow.loss_sats, 0);
  });

  test('retryUnredeemed NEVER falls back to deps.routes[0] for unknown/missing routes (no L402 header leak)', async (t) => {
    const db = openRouterDb(mkdtempSync(join(tmpdir(), 'retry-safe-')));
    t.after(() => {
      if (db.open) db.close();
    });
    const ledger = createLedger(db);
    const creds = createCredentials(db);

    const credId = creds.record({
      ledgerId: null,
      serviceId: 'sec-edgar-company',
      upstream: 'https://data.sec.gov/api/xbrl/companyfacts/CIK0000320193.json',
      route: 'saas-reseller',
      redeemUrl: 'https://data.sec.gov/api/xbrl/companyfacts/CIK0000320193.json',
      httpMethod: 'GET',
      body: null,
      credential: 'sec-edgar-company',
      proof: 'zero-cogs:sec-edgar-company:' + 'a'.repeat(64),
      settledSats: 0
    });

    let fetchCalled = false;
    const fetchImpl = async () => {
      fetchCalled = true;
      return new Response('should never be called', { status: 200 });
    };

    // Only direct-l402 is configured; saas-reseller is NOT in routes
    const results = await retryUnredeemed({
      db,
      ledger,
      creds,
      routes: buildRoutes(['direct-l402']),
      fetchImpl,
      timeoutMs: 5000
    });

    assert.equal(fetchCalled, false, 'must NOT fall back to direct-l402 and leak L402 headers');
    assert.equal(results.length, 1);
    assert.equal(results[0].delivered, false);
    assert.match(results[0].detail, /saas-reseller/);
    const stored = creds.get(credId);
    assert.equal(stored.attempts, 1);
    assert.equal(stored.redeemed, 0);
  });
});

// =========================================================================
// 6. Quote-Time Secret Leak Guard & basic_pair Login Email Collision (#640)
// =========================================================================

describe('6. Quote-time secret leak guard & basic_pair login collision (#640)', () => {
  const DATAFORSEO_KEY = 'hello@402index.io:secretpass123456';
  const DATAFORSEO_B64 = Buffer.from(DATAFORSEO_KEY, 'utf8').toString('base64');

  const SIXTEEN_EMAIL_WRAPPERS = [
    ['sec-edgar-submissions', { cik: '320193' }],
    ['sec-edgar-company-facts', { cik: '320193' }],
    ['sec-edgar-fulltext-search', { q: 'revenue' }],
    ['sec-form4', { cik: '320193', accession_number: '0000320193-24-000123', document: 'form4.xml' }],
    ['sec-13f', { cik: '1067983', accession_number: '0000950123-24-000123', document: 'infotable.xml' }],
    ['sec-form-d', { cik: '320193', accession_number: '0000320193-24-000123', document: 'primary_doc.xml' }],
    ['pkg-crates', { crate_name: 'serde' }],
    ['noaa-weather', { mode: 'points', latitude: 30.2672, longitude: -97.7431 }],
    ['wikidata-entity', { entity_id: 'Q42' }],
    ['wikipedia-summary', { title: 'Bitcoin' }],
    ['pubmed-search', { query: 'bitcoin' }],
    ['pubmed-summary', { pmids: ['31452104'] }],
    ['openalex-works-search', { query: 'cryptography' }],
    ['openalex-work-by-doi', { doi: '10.1038/nature12373' }],
    ['crossref-doi-lookup', { doi: '10.1038/nature12373' }],
    ['unpaywall-doi', { doi: '10.1038/nature12373' }]
  ];

  function makeCandidateForSpec(spec) {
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
      resaleTier: spec.resaleTier,
      wrapperSlug: spec.slug
    };
  }

  test('all 16 hello@402index.io $0-COGS wrappers pass quote() under VENDOR_KEY_DATAFORSEO (zero-cogs-only and with paid-green registered)', async () => {
    const vendorKeys = { VENDOR_KEY_DATAFORSEO: DATAFORSEO_KEY };

    for (const withPaidGreen of [false, true]) {
      const registry = createDefaultZeroCogsRegistry();
      if (withPaidGreen) {
        registerPaidGreenWrappers(registry, { vendorKeys });
        assert.ok(registry.get('dataforseo-serp'), 'expected dataforseo-serp to be registered');
      }
      const route = createSaasResellerRoute({
        registry,
        vendorKeys,
        resolveDns: PUBLIC_DNS
      });

      assert.equal(SIXTEEN_EMAIL_WRAPPERS.length, 16);
      for (const [slug, params] of SIXTEEN_EMAIL_WRAPPERS) {
        const spec = registry.get(slug);
        assert.ok(spec, `expected wrapper "${slug}" to be registered`);
        const quote = await route.quote(
          makeCandidateForSpec(spec),
          { url: spec.upstreamBaseUrl, method: spec.httpMethod, rawInput: JSON.stringify(params) },
          { fetchImpl: async () => { throw new Error('must not fetch during quote'); } }
        );
        assert.equal(quote.route, 'saas-reseller', `quote failed for ${slug} (withPaidGreen=${withPaidGreen})`);
        assert.equal(quote.paymentRequest.credential, slug);
      }
    }
  });

  test('still rejects quote leaks of pair[1], full login:password, and base64 (raw and URL-encoded) in URL or headers', async () => {
    const vendorKeys = { VENDOR_KEY_DATAFORSEO: DATAFORSEO_KEY };
    const secrets = [
      ['pair[1] raw', 'secretpass123456'],
      ['pair[1] encoded', encodeURIComponent('secretpass123456')],
      ['full pair raw', DATAFORSEO_KEY],
      ['full pair encoded', encodeURIComponent(DATAFORSEO_KEY)],
      ['base64 raw', DATAFORSEO_B64],
      ['base64 encoded', encodeURIComponent(DATAFORSEO_B64)]
    ];

    for (const [label, leakedValue] of secrets) {
      for (const location of ['url', 'header']) {
        const registry = createVendorRegistry();
        const slug = 'leak-test-wrapper';
        registry.register(
          makeWrapperSpec({
            slug,
            paramsSchema: z.object({}),
            inputSchema: { type: 'object', properties: {} },
            buildRequest: () =>
              location === 'url'
                ? { url: `https://data.sec.gov/api/test?leak=${leakedValue}`, headers: { Accept: 'application/json' } }
                : { url: 'https://data.sec.gov/api/test', headers: { Accept: 'application/json', 'X-Leak': leakedValue } }
          })
        );
        const route = createSaasResellerRoute({ registry, vendorKeys, resolveDns: PUBLIC_DNS });
        const spec = registry.get(slug);
        await assert.rejects(
          () =>
            route.quote(
              makeCandidateForSpec(spec),
              { url: spec.upstreamBaseUrl, method: 'GET', rawInput: '{}' },
              { fetchImpl: async () => { throw new Error('must not fetch'); } }
            ),
          (err) =>
            err instanceof VendorError &&
            err.code === 'VALIDATION_ERROR' &&
            /must not embed credentials/i.test(err.message),
          `Expected quote() to reject ${label} leaked in ${location}`
        );
      }
    }
  });

  test('rejects pair[0] leaks for split_headers and goplus_token specs registered AFTER createSaasResellerRoute()', async () => {
    const vendorKeys = {
      VENDOR_KEY_TEST_SPLIT: 'app-id-secret:app-key-secret',
      VENDOR_KEY_TEST_GOPLUS: 'gp-id-secret:gp-key-secret'
    };
    const registry = createVendorRegistry();
    // Register one benign wrapper first and warm up the route cache BEFORE registering split_headers/goplus_token
    registry.register(
      makeWrapperSpec({
        slug: 'benign-zero-cogs',
        paramsSchema: z.object({}),
        inputSchema: { type: 'object', properties: {} },
        buildRequest: () => ({ url: 'https://data.sec.gov/api/benign', headers: { Accept: 'application/json' } })
      })
    );

    const route = createSaasResellerRoute({ registry, vendorKeys, resolveDns: PUBLIC_DNS });
    const benignSpec = registry.get('benign-zero-cogs');
    const warmQuote = await route.quote(
      makeCandidateForSpec(benignSpec),
      { url: benignSpec.upstreamBaseUrl, method: 'GET', rawInput: '{}' },
      { fetchImpl: async () => { throw new Error('must not fetch'); } }
    );
    assert.equal(warmQuote.paymentRequest.credential, 'benign-zero-cogs');

    // Now register split_headers and goplus_token specs AFTER createSaasResellerRoute()
    const postSpecs = [
      {
        slug: 'late-split-headers-url',
        wholesaleAuth: {
          mode: 'split_headers',
          envVar: 'VENDOR_KEY_TEST_SPLIT',
          headerNames: ['X-App-Id', 'X-App-Key']
        },
        buildRequest: () => ({
          url: 'https://data.sec.gov/api/split?id=app-id-secret',
          headers: { Accept: 'application/json' }
        })
      },
      {
        slug: 'late-split-headers-hdr',
        wholesaleAuth: {
          mode: 'split_headers',
          envVar: 'VENDOR_KEY_TEST_SPLIT',
          headerNames: ['X-App-Id', 'X-App-Key']
        },
        buildRequest: () => ({
          url: 'https://data.sec.gov/api/split',
          headers: { Accept: 'application/json', 'X-Debug': 'app-id-secret' }
        })
      },
      {
        slug: 'late-goplus-url',
        wholesaleAuth: {
          mode: 'goplus_token',
          envVar: 'VENDOR_KEY_TEST_GOPLUS',
          tokenUrl: 'https://api.gopluslabs.io/api/v1/token'
        },
        buildRequest: () => ({
          url: 'https://data.sec.gov/api/goplus?k=gp-id-secret',
          headers: { Accept: 'application/json' }
        })
      },
      {
        slug: 'late-goplus-hdr',
        wholesaleAuth: {
          mode: 'goplus_token',
          envVar: 'VENDOR_KEY_TEST_GOPLUS',
          tokenUrl: 'https://api.gopluslabs.io/api/v1/token'
        },
        buildRequest: () => ({
          url: 'https://data.sec.gov/api/goplus',
          headers: { Accept: 'application/json', 'X-Debug': 'gp-id-secret' }
        })
      }
    ];

    for (const def of postSpecs) {
      registry.register(
        makeWrapperSpec({
          slug: def.slug,
          resaleTier: 'commercial_wholesale',
          cogsUsd: 0.005,
          priceUsd: 0.02,
          wholesaleAuth: def.wholesaleAuth,
          paramsSchema: z.object({}),
          inputSchema: { type: 'object', properties: {} },
          buildRequest: def.buildRequest
        })
      );
      const spec = registry.get(def.slug);
      await assert.rejects(
        () =>
          route.quote(
            makeCandidateForSpec(spec),
            { url: spec.upstreamBaseUrl, method: 'GET', rawInput: '{}' },
            { fetchImpl: async () => { throw new Error('must not fetch'); } }
          ),
        (err) =>
          err instanceof VendorError &&
          err.code === 'VALIDATION_ERROR' &&
          /must not embed credentials/i.test(err.message),
        `Expected quote() to reject pair[0] leak for post-registered ${def.slug}`
      );
    }
  });

  test('rejects top-level array params with VendorError(VALIDATION_ERROR) on zero-arg-capable wrapper (mempool-fees) instead of coercing to {} (#647)', async () => {
    const registry = createDefaultZeroCogsRegistry();
    const spec = registry.get('mempool-fees');
    assert.ok(spec, 'mempool-fees wrapper must be registered');

    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS });
    const candidate = {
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
      resaleTier: spec.resaleTier,
      wrapperSlug: spec.slug
    };

    await assert.rejects(
      () =>
        route.quote(
          candidate,
          { url: spec.upstreamBaseUrl, method: spec.httpMethod, params: [{ token: 'eth' }] },
          { fetchImpl: async () => { throw new Error('must not fetch'); } }
        ),
      (err) =>
        err instanceof VendorError &&
        err.code === 'VALIDATION_ERROR' &&
        /array/i.test(err.message)
    );
  });
});
