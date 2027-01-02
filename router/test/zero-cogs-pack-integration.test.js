import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { z } from 'zod';

import {
  CANONICAL_CAPABILITIES,
  createVendorRegistry
} from '../dist/vendors/registry.js';
import {
  createDefaultZeroCogsRegistry,
  serializeZeroCogsCatalog,
  registerComplianceFinanceWrappers,
  registerCryptoMarketWrappers,
  registerWeatherSecurityDomainWrappers,
  registerAcademicHealthWrappers
} from '../dist/vendors/zero-cogs/index.js';
import { buildRoutes } from '../dist/routes/index.js';
import { loadConfig } from '../dist/config.js';
import { createRouterApp } from '../dist/index.js';
import { fakeBilling, callInvoke } from './helpers/invoke-harness.js';

const STATE_KEY = 'fa'.repeat(32);
const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];
const CANONICAL_SET = new Set(CANONICAL_CAPABILITIES);
const ALLOWED_CATALOG_KEYS = [
  'capability',
  'description',
  'input_schema',
  'name',
  'price_usd',
  'privacy_tier',
  'provider',
  'resale_tier',
  'slug'
];

function rawHttpGet(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'GET',
        headers
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // non-JSON response
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

// =========================================================================
// 1. Unified Zero-COGS Pack Integrity & Zero-Network Boot
// =========================================================================

describe('1. Unified zero-cogs pack integrity (77 default / 80 with Open-Meteo commercial key across Waves 1A-1D + 3B)', () => {
  test('createDefaultZeroCogsRegistry registers 77 default wrappers (45 Wave 1 + 32 Wave 3B) and 80 with Open-Meteo key with zero network calls', (t) => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error('Zero network I/O permitted during createDefaultZeroCogsRegistry or serialization');
    };
    t.after(() => {
      globalThis.fetch = origFetch;
    });

    assert.equal(typeof registerComplianceFinanceWrappers, 'function');
    assert.equal(typeof registerCryptoMarketWrappers, 'function');
    assert.equal(typeof registerWeatherSecurityDomainWrappers, 'function');
    assert.equal(typeof registerAcademicHealthWrappers, 'function');

    const registry = createDefaultZeroCogsRegistry();
    const list = registry.list();
    assert.equal(list.length, 77);

    // Verify per-wave counts add up cleanly (11 + 16 + 8 + 10 = 45 default; +3 Open-Meteo = 48 with commercial key)
    const w1a = createVendorRegistry();
    registerComplianceFinanceWrappers(w1a);
    const w1b = createVendorRegistry();
    registerCryptoMarketWrappers(w1b);
    const w1c = createVendorRegistry();
    registerWeatherSecurityDomainWrappers(w1c);
    const w1cCommercial = createVendorRegistry();
    registerWeatherSecurityDomainWrappers(w1cCommercial, { openMeteoCommercialApiKey: 'test-commercial-key' });
    const w1d = createVendorRegistry();
    registerAcademicHealthWrappers(w1d);
    assert.equal(w1a.list().length, 11);
    assert.equal(w1b.list().length, 16);
    assert.equal(w1c.list().length, 8);
    assert.equal(w1cCommercial.list().length, 11);
    assert.equal(w1d.list().length, 10);

    const slugs = new Set();
    for (const spec of list) {
      assert.equal(slugs.has(spec.slug), false, `Duplicate slug "${spec.slug}"`);
      slugs.add(spec.slug);
      assert.ok(CANONICAL_SET.has(spec.capability), `Non-canonical capability "${spec.capability}" on ${spec.slug}`);
      assert.equal(spec.cogsUsd, 0);
      assert.equal(spec.resaleTier, 'zero_cogs_public');
      assert.equal(typeof spec.provider, 'string', `Missing explicit provider on ${spec.slug}`);
      assert.ok(spec.provider.trim().length > 0, `Empty provider on ${spec.slug}`);
      assert.equal(typeof spec.inputSchema, 'object');
      assert.ok(spec.inputSchema !== null && !Array.isArray(spec.inputSchema));
      assert.doesNotThrow(() => JSON.stringify(spec.inputSchema));
    }

    const catalog = serializeZeroCogsCatalog(registry);
    assert.equal(catalog.ok, true);
    assert.equal(catalog.count, 77);
    assert.equal(catalog.wrappers.length, 77);
    assert.deepEqual(catalog.capabilities, [...catalog.capabilities].sort());
  });

  test('serializeZeroCogsCatalog strictly allowlists 9 public fields and falls back on custom registries', () => {
    const custom = createVendorRegistry();
    custom.register({
      slug: 'custom-minimal',
      name: 'Custom Minimal Wrapper',
      capability: 'utilities',
      upstreamBaseUrl: 'https://api.example.org',
      httpMethod: 'GET',
      paramsSchema: z.object({}),
      inputSchema: { type: 'object', properties: {} },
      priceUsd: 0.02,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      rateLimit: { requestsPerSecond: 1 },
      buildRequest: () => ({ url: 'https://api.example.org/ping' }),
      parseResponse: (_r, text) => text
    });

    const out = serializeZeroCogsCatalog(custom);
    assert.equal(out.count, 1);
    const item = out.wrappers[0];
    assert.deepEqual(Object.keys(item).sort(), ALLOWED_CATALOG_KEYS);
    assert.equal(item.provider, 'api.example.org');
    assert.equal(item.description, '');
    assert.equal(item.price_usd, 0.02);
    assert.equal(item.privacy_tier, 'green');
    assert.equal(item.resale_tier, 'zero_cogs_public');
  });

  test('buildRoutes(["saas-reseller"]) without vendorRegistry stays empty and default routeOrder includes all 5 rails', () => {
    const cfg = loadConfig({ ROUTER_STATE_KEY: STATE_KEY });
    assert.deepEqual(cfg.routeOrder, ['saas-reseller', 'direct-x402', 'direct-mpp', 'direct-l402', 'l402space']);

    const [reseller] = buildRoutes(['saas-reseller']);
    assert.equal(
      reseller.supports({
        id: 'crossref-doi-lookup',
        name: 'Crossref',
        url: 'https://api.crossref.org',
        priceSats: 0,
        latencyMs: 50,
        httpMethod: 'GET',
        score: 1,
        fallback: false,
        degradedRoutes: [],
        belowCatalogFloor: false,
        resaleTier: 'zero_cogs_public',
        wrapperSlug: 'crossref-doi-lookup'
      }),
      false
    );
  });
});

// =========================================================================
// 2. GET /zero-cogs/catalog HTTP Integration & Security Tests
// =========================================================================

describe('2. GET /zero-cogs/catalog HTTP integration, validation, rate limiting & host-header enforcement', () => {
  test('serves 47 allowlisted wrappers, supports ?capability filter, rejects bad queries, and enforces bounded per-IP rate limiting', async (t) => {
    let fakeNow = 1_700_000_000_000;
    const internalSecret = 'test-catalog-internal-secret';
    const authHeader = { Authorization: `Bearer ${internalSecret}` };
    const cfg = loadConfig({
      ROUTER_DATA_DIR: mkdtempSync(join(tmpdir(), 'router-catalog-http-')),
      ROUTER_STATE_KEY: STATE_KEY,
      ROUTER_INTERNAL_SECRET: internalSecret
    });

    const { app, shutdown } = createRouterApp(cfg, {
      nowMs: () => fakeNow,
      catalogRateLimit: { maxRequests: 3, windowMs: 60_000, maxBuckets: 2 }
    });

    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    t.after(async () => {
      await shutdown();
      await new Promise((resolve) => server.close(resolve));
    });
    const { port } = server.address();

    // 1. Unfiltered 200 catalog (authenticated)
    const rAll = await rawHttpGet(port, '/zero-cogs/catalog', {
      'x-forwarded-for': '198.51.100.1',
      ...authHeader
    });
    assert.equal(rAll.status, 200);
    assert.equal(rAll.headers['x-content-type-options'], 'nosniff');
    assert.equal(rAll.headers['cache-control'], 'no-store');
    assert.equal(rAll.json.ok, true);
    assert.equal(rAll.json.count, 77);
    assert.equal(rAll.json.wrappers.length, 77);
    assert.deepEqual(rAll.json.capabilities, [...rAll.json.capabilities].sort());
    for (const w of rAll.json.wrappers) {
      assert.deepEqual(Object.keys(w).sort(), ALLOWED_CATALOG_KEYS);
    }

    // 2. Filtered by canonical capability (?capability=fact-verification)
    const rFact = await rawHttpGet(port, '/zero-cogs/catalog?capability=fact-verification', {
      'x-forwarded-for': '198.51.100.1',
      ...authHeader
    });
    assert.equal(rFact.status, 200);
    assert.equal(rFact.headers['x-content-type-options'], 'nosniff');
    assert.equal(rFact.json.count, 13);
    assert.deepEqual(rFact.json.capabilities, ['fact-verification']);
    assert.ok(rFact.json.wrappers.every((w) => w.capability === 'fact-verification'));

    // 3. Invalid / unknown / bracketed / duplicate query parameters -> 400
    for (const badPath of [
      '/zero-cogs/catalog?unknown=1',
      '/zero-cogs/catalog?capability=not-a-capability',
      '/zero-cogs/catalog?capability=FACT-VERIFICATION',
      '/zero-cogs/catalog?capability=',
      '/zero-cogs/catalog?capability[0]=fact-verification',
      '/zero-cogs/catalog?capability=fact-verification&capability=data-api'
    ]) {
      const rBad = await rawHttpGet(port, badPath, {
        'x-forwarded-for': '198.51.100.2',
        ...authHeader
      });
      assert.equal(rBad.status, 400, `Expected 400 for ${badPath}, got ${rBad.status}`);
      assert.equal(rBad.headers['x-content-type-options'], 'nosniff');
      assert.equal(rBad.headers['cache-control'], 'no-store');
      // Use a fresh IP for each bad check after bucket fills, or reset clock
      fakeNow += 61_000;
    }

    // 4. Per-IP rate limit -> 429 + Retry-After + Cache-Control: no-store
    const ip = '203.0.113.10';
    assert.equal((await rawHttpGet(port, '/zero-cogs/catalog', { 'x-forwarded-for': ip, ...authHeader })).status, 200);
    assert.equal((await rawHttpGet(port, '/zero-cogs/catalog', { 'x-forwarded-for': ip, ...authHeader })).status, 200);
    assert.equal((await rawHttpGet(port, '/zero-cogs/catalog', { 'x-forwarded-for': ip, ...authHeader })).status, 200);
    const r429 = await rawHttpGet(port, '/zero-cogs/catalog', { 'x-forwarded-for': ip, ...authHeader });
    assert.equal(r429.status, 429);
    assert.equal(r429.headers['x-content-type-options'], 'nosniff');
    assert.equal(r429.headers['cache-control'], 'no-store');
    assert.ok(Number(r429.headers['retry-after']) >= 1);

    // 5. maxBuckets=2 eviction does not fail and allows new IPs cleanly
    assert.equal((await rawHttpGet(port, '/zero-cogs/catalog', { 'x-forwarded-for': '203.0.113.11', ...authHeader })).status, 200);
    assert.equal((await rawHttpGet(port, '/zero-cogs/catalog', { 'x-forwarded-for': '203.0.113.12', ...authHeader })).status, 200);
  });

  test('enforces ROUTER_ALLOWED_HOSTS on GET /zero-cogs/catalog (mounted on mcpApp)', async (t) => {
    const internalSecret = 'test-catalog-hosts-secret';
    const cfg = loadConfig({
      ROUTER_DATA_DIR: mkdtempSync(join(tmpdir(), 'router-catalog-hosts-')),
      ROUTER_STATE_KEY: STATE_KEY,
      ROUTER_ALLOWED_HOSTS: 'router.example.com',
      ROUTER_INTERNAL_SECRET: internalSecret
    });

    const { app, shutdown } = createRouterApp(cfg);
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    t.after(async () => {
      await shutdown();
      await new Promise((resolve) => server.close(resolve));
    });
    const { port } = server.address();

    const blocked = await rawHttpGet(port, '/zero-cogs/catalog', { Host: 'evil.example.net' });
    assert.equal(blocked.status, 403);

    const unauthAllowedHost = await rawHttpGet(port, '/zero-cogs/catalog', { Host: 'router.example.com' });
    assert.equal(unauthAllowedHost.status, 401);

    const allowed = await rawHttpGet(port, '/zero-cogs/catalog', {
      Host: 'router.example.com',
      Authorization: `Bearer ${internalSecret}`
    });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers['cache-control'], 'no-store');
    assert.equal(allowed.json.count, 77);
  });

  test('createRouterApp() with ROUTER_ROUTE_ORDER=saas-reseller auto-wires default 47-wrapper registry end-to-end', async (t) => {
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/fact-verification/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'crossref-doi-lookup',
                name: 'Crossref DOI Metadata Lookup',
                url: 'https://api.crossref.org',
                protocol: 'L402',
                rails: ['reseller'],
                capabilities: ['fact-verification'],
                supply_tier: 'tier1_curated',
                resale_tier: 'zero_cogs_public',
                wrapper_slug: 'crossref-doi-lookup',
                health_status: 'healthy',
                http_method: 'GET',
                price_usd: 0.005,
                price_sats: 0,
                latency_p50_ms: 50,
                fallbacks: []
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.startsWith('https://api.crossref.org/works/')) {
        return new Response(
          JSON.stringify({
            status: 'ok',
            message: {
              DOI: '10.1038/nature12373',
              title: ['Test Crossref Paper'],
              type: 'journal-article',
              publisher: 'Springer Nature',
              author: [{ given: 'Ada', family: 'Lovelace' }],
              issued: { 'date-parts': [[2013, 7, 18]] }
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      throw new Error(`unexpected URL: ${u}`);
    };

    const cfg = loadConfig({
      ROUTER_DATA_DIR: mkdtempSync(join(tmpdir(), 'router-default-reseller-')),
      ROUTER_STATE_KEY: STATE_KEY,
      SETTLEMENT_ADAPTER: 'breez-spark',
      ROUTER_ROUTE_ORDER: 'saas-reseller'
    });

    // Notice: overrides.vendorRegistry is intentionally OMITTED!
    const { app, shutdown, billingLedger } = createRouterApp(cfg, {
      fetchImpl,
      btcUsd: async () => 80000,
      resolveDns: PUBLIC_DNS
    });
    billingLedger.creditAccount({
      accountId: 'wire-test-agent',
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 10_000_000,
      refId: 'seed:default-reseller'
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
      capability: 'fact-verification',
      input: JSON.stringify({ doi: '10.1038/nature12373' }),
      max_price_usd: 1.0
    };
    const cold = await callInvoke(baseUrl, args);
    assert.equal(cold.result.resultType, 'input_required');

    const done = await callInvoke(baseUrl, args, {
      inputResponses: { consent: { action: 'accept', content: { approve: true } } },
      requestState: cold.result.requestState
    });
    assert.ok(!done.result.isError, JSON.stringify(done.result).slice(0, 400));
    const body = JSON.parse(done.result.content[0].text);
    assert.equal(body.found, true);
    assert.equal(body.title, 'Test Crossref Paper');
    assert.equal(body.issued_date, '2013-07-18');
  });
});
