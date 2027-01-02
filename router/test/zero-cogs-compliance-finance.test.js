import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { z } from 'zod';

import {
  VendorError,
  buildCacheKey,
  createUpstreamRateLimiter,
  createVendorCache,
  createVendorRegistry
} from '../dist/vendors/registry.js';
import { DEFAULT_USER_AGENT } from '../dist/vendors/safe-fetch.js';
import { buildRoutes } from '../dist/routes/index.js';
import { createSaasResellerRoute } from '../dist/routes/saas-reseller.js';
import { openRouterDb } from '../dist/db.js';
import { loadConfig } from '../dist/config.js';
import { createRouterApp } from '../dist/index.js';
import { fakeBilling, callInvoke } from './helpers/invoke-harness.js';
import { registerComplianceFinanceWrappers } from '../dist/vendors/zero-cogs/compliance-finance.js';

const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];
const STATE_KEY = 'ef'.repeat(32);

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
    capabilities: [spec.capability],
    supplyTier: 'tier1_curated',
    resaleTier: 'zero_cogs_public',
    wrapperSlug: spec.slug
  };
}

async function quoteAndRedeem(route, spec, params, fetchImpl) {
  const candidate = makeCandidate(spec);
  const quote = await route.quote(
    candidate,
    { url: spec.upstreamBaseUrl, method: spec.httpMethod, rawInput: JSON.stringify(params) },
    { fetchImpl }
  );
  const res = await route.redeem(
    {
      redeem_url: quote.redeemUrl,
      http_method: quote.httpMethod,
      body: quote.body ?? null,
      credential: quote.paymentRequest.credential,
      headers: quote.headers ?? null,
      params: quote.wrapperParams ?? null
    },
    { proof: `zero-cogs:${spec.slug}:${'0'.repeat(64)}` },
    { timeoutMs: 5000, fetchImpl }
  );
  const json = await res.json();
  return { quote, res, json };
}

// =========================================================================
// 1. Registration, Defaults & Registry Hook Validation
// =========================================================================

describe('1. Wave 1A registration, metadata & registry hook validation', () => {
  test('registers all 11 wrappers across the 6 canonical capabilities with cogsUsd=0 and zero_cogs_public', () => {
    const registry = createVendorRegistry();
    registerComplianceFinanceWrappers(registry);

    const list = registry.list();
    assert.equal(list.length, 11);

    const expectedBySlug = {
      'sec-edgar-submissions': { capability: 'financial-filings', priceUsd: 0.01, method: 'GET' },
      'sec-edgar-company-facts': { capability: 'financial-filings', priceUsd: 0.02, method: 'GET' },
      'sec-edgar-fulltext-search': { capability: 'financial-filings', priceUsd: 0.01, method: 'GET' },
      'fred-series-observations': { capability: 'finance-pricing', priceUsd: 0.005, method: 'GET' },
      'us-census-acs-query': { capability: 'data-api', priceUsd: 0.01, method: 'GET' },
      'gleif-lei-lookup': { capability: 'compliance-kyb', priceUsd: 0.005, method: 'GET' },
      'gleif-lei-search': { capability: 'compliance-kyb', priceUsd: 0.01, method: 'GET' },
      'eu-vies-vat-check': { capability: 'compliance-payments', priceUsd: 0.01, method: 'POST' },
      'openiban-validate': { capability: 'compliance-payments', priceUsd: 0.005, method: 'GET' },
      'fr-annuaire-entreprises': { capability: 'compliance-kyb', priceUsd: 0.01, method: 'GET' },
      'ofac-sdn-screen': { capability: 'compliance-sanctions', priceUsd: 0.01, method: 'GET' }
    };

    for (const [slug, exp] of Object.entries(expectedBySlug)) {
      const spec = registry.get(slug);
      assert.ok(spec, `Expected wrapper "${slug}" to be registered`);
      assert.equal(spec.capability, exp.capability);
      assert.equal(spec.priceUsd, exp.priceUsd);
      assert.equal(spec.httpMethod, exp.method);
      assert.equal(spec.cogsUsd, 0);
      assert.equal(spec.resaleTier, 'zero_cogs_public');
    }

    const capabilities = new Set(list.map((s) => s.capability));
    assert.deepEqual(
      [...capabilities].sort(),
      [
        'compliance-kyb',
        'compliance-payments',
        'compliance-sanctions',
        'data-api',
        'finance-pricing',
        'financial-filings'
      ]
    );
  });

  test('does NOT auto-register Wave 1A wrappers in default buildRoutes() and exposes 5-rail default ROUTER_ROUTE_ORDER', () => {
    const cfg = loadConfig({ ROUTER_STATE_KEY: STATE_KEY });
    assert.deepEqual(cfg.routeOrder, ['saas-reseller', 'direct-x402', 'direct-mpp', 'direct-l402', 'l402space']);

    const [resellerRoute] = buildRoutes(['saas-reseller']);
    assert.equal(
      resellerRoute.supports({
        id: 'sec-edgar-submissions',
        name: 'SEC',
        url: 'https://data.sec.gov',
        priceSats: 0,
        latencyMs: 50,
        httpMethod: 'GET',
        score: 1,
        fallback: false,
        degradedRoutes: [],
        belowCatalogFloor: false,
        resaleTier: 'zero_cogs_public',
        wrapperSlug: 'sec-edgar-submissions'
      }),
      false
    );
  });

  test('validates optional prepareFetch and datasetCache hooks and preserves 4-tuple buildCacheKey when params omitted', () => {
    const k4Omitted = buildCacheKey({ slug: 's', method: 'GET', url: 'https://data.sec.gov/a' });
    const k4Null = buildCacheKey({ slug: 's', method: 'GET', url: 'https://data.sec.gov/a', params: null });
    assert.equal(k4Omitted, k4Null);
    assert.equal(JSON.parse(k4Omitted).length, 4);

    const k5A = buildCacheKey({
      slug: 's',
      method: 'GET',
      url: 'https://data.sec.gov/a',
      params: { b: 2, a: 1 }
    });
    const k5B = buildCacheKey({
      slug: 's',
      method: 'GET',
      url: 'https://data.sec.gov/a',
      params: { a: 1, b: 2 }
    });
    const k5C = buildCacheKey({
      slug: 's',
      method: 'GET',
      url: 'https://data.sec.gov/a',
      params: { a: 1, b: 3 }
    });
    assert.equal(JSON.parse(k5A).length, 5);
    assert.equal(k5A, k5B);
    assert.notEqual(k5A, k5C);
    assert.notEqual(k4Omitted, k5A);

    const registry = createVendorRegistry();
    const baseSpec = {
      slug: 'hook-test',
      name: 'Hook Test',
      capability: 'data-api',
      upstreamBaseUrl: 'https://api.census.gov',
      httpMethod: 'GET',
      paramsSchema: z.object({}),
      inputSchema: { type: 'object' },
      priceUsd: 0.01,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      rateLimit: { requestsPerSecond: 2 },
      buildRequest: () => ({ url: 'https://api.census.gov/data' }),
      parseResponse: (_r, text) => text
    };

    assert.throws(
      () => registry.register({ ...baseSpec, slug: 'bad-pf', prepareFetch: 'not-a-fn' }),
      (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR'
    );
    assert.throws(
      () =>
        registry.register({
          ...baseSpec,
          slug: 'bad-dc-ttl',
          datasetCache: { ttlMs: 0, parseDataset: () => ({}), queryDataset: () => ({}) }
        }),
      (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR'
    );
    assert.throws(
      () =>
        registry.register({
          ...baseSpec,
          slug: 'bad-dc-parse',
          datasetCache: { ttlMs: 1000, parseDataset: 'nope', queryDataset: () => ({}) }
        }),
      (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR'
    );
    assert.throws(
      () =>
        registry.register({
          ...baseSpec,
          slug: 'bad-dc-query',
          datasetCache: { ttlMs: 1000, parseDataset: () => ({}), queryDataset: null }
        }),
      (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR'
    );
  });
});

// =========================================================================
// 2. SEC EDGAR Wrappers (3 wrappers + shared sec.gov rate limit)
// =========================================================================

describe('2. SEC EDGAR wrappers (submissions, company-facts, fulltext-search)', () => {
  test('sec-edgar-submissions pads CIK, rejects all-zeros, sends SEC User-Agent, filters forms & bounds limit', async () => {
    const registry = createVendorRegistry();
    registerComplianceFinanceWrappers(registry);
    const spec = registry.get('sec-edgar-submissions');
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS });

    // Rejects all-zero CIKs and invalid inputs
    for (const bad of [{ cik: '0' }, { cik: '0000000000' }, { cik: 'ABC' }, { cik: '12345678901' }, { cik: '320193', limit: 101 }]) {
      await assert.rejects(
        () =>
          route.quote(
            makeCandidate(spec),
            { url: spec.upstreamBaseUrl, method: 'GET', rawInput: JSON.stringify(bad) },
            { fetchImpl: async () => { throw new Error('must not fetch'); } }
          ),
        (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR',
        `Expected validation error for ${JSON.stringify(bad)}`
      );
    }

    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url: String(url), headers: init.headers });
      return new Response(
        JSON.stringify({
          cik: '320193',
          entityType: 'operating',
          sic: '3571',
          sicDescription: 'ELECTRONIC COMPUTERS',
          name: 'Apple Inc.',
          tickers: ['AAPL'],
          exchanges: ['Nasdaq'],
          ein: '942404110',
          fiscalYearEnd: '0928',
          stateOfIncorporation: 'CA',
          filings: {
            recent: {
              accessionNumber: ['0001-24-1', '0001-24-2', '0001-24-3'],
              form: ['10-K', '8-K', '10-Q'],
              filingDate: ['2024-11-01', '2024-10-15', '2024-08-02'],
              reportDate: ['2024-09-28', '2024-10-15', '2024-06-29'],
              primaryDocument: ['a.htm', 'b.htm', 'c.htm'],
              primaryDocDescription: ['10-K', '8-K', '10-Q']
            }
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    const { quote, json } = await quoteAndRedeem(
      route,
      spec,
      { cik: ' 320193 ', forms: '10-K, 10-Q', limit: 1 },
      fetchImpl
    );

    assert.equal(quote.redeemUrl, 'https://data.sec.gov/submissions/CIK0000320193.json');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers['User-Agent'], DEFAULT_USER_AGENT);
    assert.equal(calls[0].headers.Accept, 'application/json');

    assert.equal(json.cik, '0000320193');
    assert.equal(json.name, 'Apple Inc.');
    assert.equal(json.entityType, 'operating');
    assert.equal(json.sic, '3571');
    assert.equal(json.sicDescription, 'ELECTRONIC COMPUTERS');
    assert.deepEqual(json.tickers, ['AAPL']);
    assert.deepEqual(json.exchanges, ['Nasdaq']);
    assert.equal(json.ein, '942404110');
    assert.equal(json.fiscalYearEnd, '0928');
    assert.equal(json.stateOfIncorporation, 'CA');
    assert.equal(json.totalRecentFilings, 2);
    assert.equal(json.count, 1);
    assert.deepEqual(json.recentFilings, [
      {
        accessionNumber: '0001-24-1',
        form: '10-K',
        filingDate: '2024-11-01',
        reportDate: '2024-09-28',
        primaryDocument: 'a.htm',
        primaryDocDescription: '10-K',
        document_url: 'https://www.sec.gov/Archives/edgar/data/320193/0001241/a.htm',
        index_url: 'https://www.sec.gov/Archives/edgar/data/320193/0001241/0001-24-1-index.htm'
      }
    ]);
  });

  test('sec-edgar-company-facts targets companyconcept when taxonomy+tag given vs companyfacts otherwise, compacts output, and isolates cache by params', async () => {
    const registry = createVendorRegistry();
    registerComplianceFinanceWrappers(registry);
    const spec = registry.get('sec-edgar-company-facts');
    const cache = createVendorCache();
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS, cache });

    const seenUrls = [];
    const fetchImpl = async (url, init) => {
      seenUrls.push({ url: String(url), ua: init.headers['User-Agent'] });
      if (String(url).includes('/companyconcept/')) {
        return new Response(
          JSON.stringify({
            cik: 320193,
            entityName: 'Apple Inc.',
            taxonomy: 'us-gaap',
            tag: 'Revenues',
            label: 'Revenues',
            description: 'Total revenue',
            units: {
              USD: [
                { end: '2021-09-25', val: 365 },
                { end: '2022-09-24', val: 394 },
                { end: '2023-09-30', val: 383 }
              ]
            }
          }),
          { status: 200 }
        );
      }
      const points = Array.from({ length: 25 }, (_, i) => ({
        end: `20${String(10 + i).padStart(2, '0')}-09-30`,
        val: i + 1
      }));
      return new Response(
        JSON.stringify({
          cik: 320193,
          entityName: 'Apple Inc.',
          facts: {
            'us-gaap': {
              Revenues: { label: 'Revenues', description: 'Rev', units: { USD: points } },
              Assets: { label: 'Assets', description: 'Tot assets', units: { USD: points } }
            },
            dei: {
              EntityCommonStockSharesOutstanding: {
                label: 'Shares',
                description: 'Shares out',
                units: { shares: [{ end: '2024-09-30', val: 15000 }] }
              }
            }
          }
        }),
        { status: 200 }
      );
    };

    // 1. Both taxonomy & tag -> companyconcept endpoint, per-unit bounded to limit=2
    const conceptRes = await quoteAndRedeem(
      route,
      spec,
      { cik: '320193', taxonomy: 'us-gaap', tag: 'Revenues', limit: 2 },
      fetchImpl
    );
    assert.equal(
      conceptRes.quote.redeemUrl,
      'https://data.sec.gov/api/xbrl/companyconcept/CIK0000320193/us-gaap/Revenues.json'
    );
    assert.equal(seenUrls[0].ua, DEFAULT_USER_AGENT);
    assert.equal(conceptRes.json.factCount, 1);
    assert.equal(conceptRes.json.truncated, false);
    assert.equal(conceptRes.json.taxonomy, 'us-gaap');
    assert.equal(conceptRes.json.tag, 'Revenues');
    assert.equal(conceptRes.json.facts[0].units.USD.length, 2);
    assert.equal(conceptRes.json.facts[0].units.USD[1].end, '2023-09-30');

    // 2. Taxonomy only -> companyfacts endpoint, limit=1 truncates and caps per-unit points to 20
    const factsRes1 = await quoteAndRedeem(
      route,
      spec,
      { cik: '320193', taxonomy: 'us-gaap', limit: 1 },
      fetchImpl
    );
    assert.equal(
      factsRes1.quote.redeemUrl,
      'https://data.sec.gov/api/xbrl/companyfacts/CIK0000320193.json'
    );
    assert.equal(factsRes1.json.factCount, 1);
    assert.equal(factsRes1.json.truncated, true);
    assert.equal(factsRes1.json.facts[0].units.USD.length, 20);

    // 3. Different taxonomy on SAME companyfacts URL MUST NOT collide in VendorCache
    const factsRes2 = await quoteAndRedeem(
      route,
      spec,
      { cik: '320193', taxonomy: 'dei', limit: 5 },
      fetchImpl
    );
    assert.equal(factsRes2.res.headers.get('x-402index-cache'), 'MISS');
    assert.equal(factsRes2.json.taxonomy, 'dei');
    assert.equal(factsRes2.json.factCount, 1);
    assert.equal(factsRes2.json.facts[0].taxonomy, 'dei');
  });

  test('sec-edgar-fulltext-search builds URLSearchParams, normalizes hits, and shares sec.gov bucket with data.sec.gov', async () => {
    const registry = createVendorRegistry();
    registerComplianceFinanceWrappers(registry);
    const searchSpec = registry.get('sec-edgar-fulltext-search');
    const subSpec = registry.get('sec-edgar-submissions');

    assert.equal(searchSpec.rateLimit.bucketKey, 'sec.gov');
    assert.equal(subSpec.rateLimit.bucketKey, 'sec.gov');

    const seenBuckets = [];
    const trackingLimiter = {
      async acquire(bucketKey, cfg) {
        seenBuckets.push({ bucketKey, rps: cfg.requestsPerSecond });
      }
    };

    const route = createSaasResellerRoute({
      registry,
      resolveDns: PUBLIC_DNS,
      rateLimiter: trackingLimiter
    });

    const fetchImpl = async (url, init) => {
      const u = String(url);
      assert.equal(init.headers['User-Agent'], DEFAULT_USER_AGENT);
      if (u.startsWith('https://efts.sec.gov/')) {
        return new Response(
          JSON.stringify({
            hits: {
              total: { value: 2 },
              hits: [
                {
                  _id: 'acc-1:doc.htm',
                  _source: {
                    display_names: ['Apple Inc. (AAPL)'],
                    ciks: ['0000320193'],
                    form: '10-K',
                    file_date: '2024-11-01',
                    period_ending: '2024-09-28',
                    file_description: 'Annual report'
                  }
                },
                {
                  _id: 'acc-2:doc.htm',
                  _source: {
                    display_names: ['Other Corp'],
                    ciks: ['0000001234'],
                    form: '10-K',
                    file_date: '2024-10-01',
                    period_ending: '2024-08-31',
                    file_description: 'Annual report'
                  }
                }
              ]
            }
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ cik: '320193', name: 'Apple Inc.', filings: { recent: {} } }), {
        status: 200
      });
    };

    const { quote, json } = await quoteAndRedeem(
      route,
      searchSpec,
      { q: 'artificial intelligence', forms: ['10-K'], dateRange: 'custom', startdt: '2024-01-01', enddt: '2024-12-31', limit: 1 },
      fetchImpl
    );
    const parsedUrl = new URL(quote.redeemUrl);
    assert.equal(parsedUrl.origin, 'https://efts.sec.gov');
    assert.equal(parsedUrl.pathname, '/LATEST/search-index');
    assert.equal(parsedUrl.searchParams.get('q'), 'artificial intelligence');
    assert.equal(parsedUrl.searchParams.get('forms'), '10-K');
    assert.equal(parsedUrl.searchParams.get('dateRange'), 'custom');
    assert.equal(parsedUrl.searchParams.get('startdt'), '2024-01-01');
    assert.equal(parsedUrl.searchParams.get('enddt'), '2024-12-31');

    assert.equal(json.query, 'artificial intelligence');
    assert.equal(json.total, 2);
    assert.equal(json.count, 1);
    assert.deepEqual(json.hits[0], {
      id: 'acc-1:doc.htm',
      entityName: 'Apple Inc. (AAPL)',
      cik: '0000320193',
      form: '10-K',
      filedAt: '2024-11-01',
      periodEnding: '2024-09-28',
      fileDescription: 'Annual report'
    });

    await quoteAndRedeem(route, subSpec, { cik: '320193' }, fetchImpl);
    assert.deepEqual(
      seenBuckets.map((b) => b.bucketKey),
      ['sec.gov', 'sec.gov']
    );
  });
});

// =========================================================================
// 3. FRED & US Census Wrappers
// =========================================================================

describe('3. FRED & US Census wrappers', () => {
  test('fred-series-observations supports observation_date and DATE headers, filters missing values, isolates cache by date/limit, and rejects HTML', async () => {
    const registry = createVendorRegistry();
    registerComplianceFinanceWrappers(registry);
    const spec = registry.get('fred-series-observations');
    const cache = createVendorCache();
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS, cache });

    // Validation: invalid series_id, invalid calendar date, start_date > end_date
    for (const bad of [
      { series_id: 'BAD SERIES!' },
      { series_id: 'CPIAUCSL', start_date: '2024-02-30' },
      { series_id: 'CPIAUCSL', start_date: '2024-05-01', end_date: '2024-01-01' }
    ]) {
      await assert.rejects(
        () =>
          route.quote(
            makeCandidate(spec),
            { url: spec.upstreamBaseUrl, method: 'GET', rawInput: JSON.stringify(bad) },
            { fetchImpl: async () => { throw new Error('must not fetch'); } }
          ),
        (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR'
      );
    }

    const csvModern = [
      'observation_date,CPIAUCSL',
      '2024-01-01,308.417',
      '2024-02-01,.',
      '2024-03-01,312.332',
      '2024-04-01,313.548',
      '2024-05-01,314.069'
    ].join('\n');

    let fetchCount = 0;
    const fetchImpl = async (url) => {
      fetchCount += 1;
      const u = new URL(String(url));
      assert.equal(u.origin, 'https://fred.stlouisfed.org');
      assert.equal(u.pathname, '/graph/fredgraph.csv');
      assert.equal(u.searchParams.get('api_key'), null);
      if (u.searchParams.get('id') === 'OLD_HEADER') {
        return new Response('DATE,OLD_HEADER\r\n2023-01-01,1.5\r\n2023-02-01,\r\n2023-03-01,2.5\r\n', {
          status: 200
        });
      }
      if (u.searchParams.get('id') === 'NO_SUCH_SERIES') {
        return new Response('<!DOCTYPE html><html><body>Not Found</body></html>', { status: 200 });
      }
      return new Response(csvModern, { status: 200 });
    };

    const r1 = await quoteAndRedeem(
      route,
      spec,
      { series_id: 'CPIAUCSL', start_date: '2024-01-01', end_date: '2024-05-01', limit: 2 },
      fetchImpl
    );
    assert.equal(r1.json.series_id, 'CPIAUCSL');
    assert.equal(r1.json.count, 2);
    assert.deepEqual(r1.json.observations, [
      { date: '2024-04-01', value: 313.548 },
      { date: '2024-05-01', value: 314.069 }
    ]);

    // Different window on same series_id must NOT collide in cache
    const r2 = await quoteAndRedeem(
      route,
      spec,
      { series_id: 'CPIAUCSL', start_date: '2024-01-01', end_date: '2024-03-01', limit: 10 },
      fetchImpl
    );
    assert.equal(r2.res.headers.get('x-402index-cache'), 'MISS');
    assert.deepEqual(r2.json.observations, [
      { date: '2024-01-01', value: 308.417 },
      { date: '2024-03-01', value: 312.332 }
    ]);

    // Legacy DATE header works
    const rLegacy = await quoteAndRedeem(route, spec, { series_id: 'OLD_HEADER' }, fetchImpl);
    assert.deepEqual(rLegacy.json.observations, [
      { date: '2023-01-01', value: 1.5 },
      { date: '2023-03-01', value: 2.5 }
    ]);

    // HTML error page throws PARSE_ERROR and is NOT cached
    const entriesBefore = cache.stats().entries;
    await assert.rejects(
      () => quoteAndRedeem(route, spec, { series_id: 'NO_SUCH_SERIES' }, fetchImpl),
      (err) => err instanceof VendorError && err.code === 'PARSE_ERROR'
    );
    assert.equal(cache.stats().entries, entriesBefore);
    assert.equal(fetchCount, 4);
  });

  test('us-census-acs-query rejects path traversal, handles HTTP 204 and 200, and injects CENSUS_API_KEY ephemerally without leaking', async (t) => {
    const registry = createVendorRegistry();
    registerComplianceFinanceWrappers(registry);
    const spec = registry.get('us-census-acs-query');
    const cache = createVendorCache();
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS, cache });

    // Path traversal & invalid param rejections
    for (const bad of [
      { year: 2022, dataset: '../secret', vars: ['NAME'], for: 'state:*' },
      { year: 2022, dataset: 'acs%2f..', vars: ['NAME'], for: 'state:*' },
      { year: 2022, dataset: 'acs\\acs5', vars: ['NAME'], for: 'state:*' },
      { year: 2022, dataset: 'acs/acs5?x=1', vars: ['NAME'], for: 'state:*' },
      { year: 2022, dataset: 'acs/acs5#frag', vars: ['NAME'], for: 'state:*' },
      { year: 2022, dataset: 'acs//acs5', vars: ['NAME'], for: 'state:*' },
      { year: 2008, dataset: 'acs/acs5', vars: ['NAME'], for: 'state:*' },
      { year: 2022, dataset: 'acs/acs5', vars: [], for: 'state:*' }
    ]) {
      await assert.rejects(
        () =>
          route.quote(
            makeCandidate(spec),
            { url: spec.upstreamBaseUrl, method: 'GET', rawInput: JSON.stringify(bad) },
            { fetchImpl: async () => { throw new Error('must not fetch'); } }
          ),
        (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR',
        `Expected Census validation failure for ${JSON.stringify(bad)}`
      );
    }

    const prevKey = process.env.CENSUS_API_KEY;
    t.after(() => {
      if (prevKey === undefined) delete process.env.CENSUS_API_KEY;
      else process.env.CENSUS_API_KEY = prevKey;
    });

    // 1. Works with zero env vars set + HTTP 204 valid empty response
    delete process.env.CENSUS_API_KEY;
    const urlsNoKey = [];
    const res204 = await quoteAndRedeem(
      route,
      spec,
      { year: '2022', dataset: 'ACS/ACS5', vars: 'NAME,B01001_001E', for: 'county:*', in: 'state:06' },
      async (url) => {
        urlsNoKey.push(String(url));
        return new Response(null, { status: 204 });
      }
    );
    assert.equal(new URL(urlsNoKey[0]).searchParams.get('key'), null);
    assert.deepEqual(res204.json, {
      year: 2022,
      dataset: 'acs/acs5',
      variables: ['NAME', 'B01001_001E'],
      count: 0,
      rows: []
    });

    // 2. With synthetic CENSUS_API_KEY set: attached ephemerally ONLY inside fetchImpl, never leaked
    const syntheticKey = 'test-census-api-key-placeholder';
    process.env.CENSUS_API_KEY = syntheticKey;

    const seenFetchUrls = [];
    const res200 = await quoteAndRedeem(
      route,
      spec,
      { year: 2023, dataset: 'acs/acs5', vars: ['NAME', 'B01001_001E'], for: 'state:06' },
      async (url) => {
        seenFetchUrls.push(String(url));
        return new Response(
          JSON.stringify([
            ['NAME', 'B01001_001E', 'state'],
            ['California', '39029342', '06']
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
    );

    assert.equal(res200.quote.redeemUrl.includes(syntheticKey), false, 'key must NOT be in redeemUrl');
    assert.equal(res200.quote.paymentRequest.raw.includes(syntheticKey), false, 'key must NOT be in paymentRequest.raw');
    assert.equal(JSON.stringify(res200.quote.headers ?? {}).includes(syntheticKey), false);
    assert.equal(JSON.stringify(res200.quote.wrapperParams ?? {}).includes(syntheticKey), false);
    assert.equal(JSON.stringify(res200.json).includes(syntheticKey), false);
    assert.equal(new URL(seenFetchUrls[0]).searchParams.get('key'), syntheticKey, 'key MUST be sent ephemerally to fetchImpl');

    assert.deepEqual(res200.json, {
      year: 2023,
      dataset: 'acs/acs5',
      variables: ['NAME', 'B01001_001E', 'state'],
      count: 1,
      rows: [{ NAME: 'California', B01001_001E: '39029342', state: '06' }]
    });

    // Error thrown on upstream 500 must NOT contain the secret key
    await assert.rejects(
      () =>
        quoteAndRedeem(
          route,
          spec,
          { year: 2021, dataset: 'acs/acs5', vars: ['NAME'], for: 'state:48' },
          async () => new Response(`fail ${syntheticKey}`, { status: 500 })
        ),
      (err) => err instanceof VendorError && err.code === 'UPSTREAM_HTTP_ERROR' && !err.message.includes(syntheticKey)
    );
  });
});

// =========================================================================
// 4. GLEIF, EU VIES, OpenIBAN & French Annuaire Wrappers
// =========================================================================

describe('4. GLEIF, EU VIES, OpenIBAN & French Annuaire wrappers', () => {
  test('gleif-lei-lookup and gleif-lei-search normalize JSON:API payloads and share api.gleif.org rate limit bucket', async () => {
    const registry = createVendorRegistry();
    registerComplianceFinanceWrappers(registry);
    const lookupSpec = registry.get('gleif-lei-lookup');
    const searchSpec = registry.get('gleif-lei-search');

    assert.equal(lookupSpec.rateLimit.bucketKey, 'api.gleif.org');
    assert.equal(searchSpec.rateLimit.bucketKey, 'api.gleif.org');

    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS });

    await assert.rejects(
      () =>
        route.quote(
          makeCandidate(lookupSpec),
          { url: lookupSpec.upstreamBaseUrl, method: 'GET', rawInput: JSON.stringify({ lei: 'SHORT' }) },
          { fetchImpl: async () => { throw new Error('must not fetch'); } }
        ),
      (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR'
    );

    const leiRecord = {
      type: 'lei-records',
      id: 'HWUPKR0MPOU8FGXBT394',
      attributes: {
        lei: 'HWUPKR0MPOU8FGXBT394',
        entity: {
          legalName: { name: 'Apple Inc.' },
          status: 'ACTIVE',
          jurisdiction: 'US-CA',
          legalAddress: {
            addressLines: ['One Apple Park Way'],
            city: 'Cupertino',
            region: 'US-CA',
            country: 'US',
            postalCode: '95014'
          }
        },
        registration: {
          status: 'ISSUED',
          nextRenewalDate: '2026-11-18T00:00:00Z'
        },
        bic: ['APPLUS66XXX']
      }
    };

    const lookupRes = await quoteAndRedeem(
      route,
      lookupSpec,
      { lei: ' hwup kr0m pou8 fgxb t394 ' },
      async (url, init) => {
        assert.equal(String(url), 'https://api.gleif.org/api/v1/lei-records/HWUPKR0MPOU8FGXBT394');
        assert.equal(init.headers.Accept, 'application/vnd.api+json');
        return new Response(JSON.stringify({ data: leiRecord }), { status: 200 });
      }
    );
    assert.deepEqual(lookupRes.json, {
      lei: 'HWUPKR0MPOU8FGXBT394',
      legalName: 'Apple Inc.',
      status: 'ACTIVE',
      registrationStatus: 'ISSUED',
      jurisdiction: 'US-CA',
      country: 'US',
      legalAddress: {
        addressLines: ['One Apple Park Way'],
        city: 'Cupertino',
        region: 'US-CA',
        country: 'US',
        postalCode: '95014'
      },
      bic: ['APPLUS66XXX'],
      nextRenewalDate: '2026-11-18T00:00:00Z'
    });

    const searchRes = await quoteAndRedeem(
      route,
      searchSpec,
      { query: 'Apple Inc', limit: 5 },
      async (url) => {
        const u = new URL(String(url));
        assert.equal(u.searchParams.get('filter[entity.legalName]'), 'Apple Inc');
        assert.equal(u.searchParams.get('page[size]'), '5');
        return new Response(JSON.stringify({ data: [leiRecord] }), { status: 200 });
      }
    );
    assert.equal(searchRes.json.query, 'Apple Inc');
    assert.equal(searchRes.json.count, 1);
    assert.deepEqual(searchRes.json.records[0], {
      lei: 'HWUPKR0MPOU8FGXBT394',
      legalName: 'Apple Inc.',
      status: 'ACTIVE',
      registrationStatus: 'ISSUED',
      jurisdiction: 'US-CA',
      country: 'US',
      bic: ['APPLUS66XXX']
    });
  });

  test('eu-vies-vat-check enforces 28-prefix allowlist (EL/XI), normalizes "---" to null, and throws (never caches) on actionSucceed:false or errorWrappers', async () => {
    const registry = createVendorRegistry();
    registerComplianceFinanceWrappers(registry);
    const spec = registry.get('eu-vies-vat-check');
    const cache = createVendorCache();
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS, cache });

    // Rejects non-VIES country codes like GR (Greece uses EL) and US
    for (const bad of [
      { countryCode: 'GR', vatNumber: '123456789' },
      { countryCode: 'US', vatNumber: '123456789' },
      { countryCode: 'DE', vatNumber: '1' }
    ]) {
      await assert.rejects(
        () =>
          route.quote(
            makeCandidate(spec),
            { url: spec.upstreamBaseUrl, method: 'POST', rawInput: JSON.stringify(bad) },
            { fetchImpl: async () => { throw new Error('must not fetch'); } }
          ),
        (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR'
      );
    }

    // Accepts EL and XI, strips hyphens/spaces/dots from vatNumber, normalizes "---" to null
    const okRes = await quoteAndRedeem(
      route,
      spec,
      { countryCode: ' el ', vatNumber: ' 094-014.201 ' },
      async (url, init) => {
        assert.equal(String(url), 'https://ec.europa.eu/taxation_customs/vies/rest-api/check-vat-number');
        assert.equal(init.method, 'POST');
        assert.deepEqual(JSON.parse(init.body), { countryCode: 'EL', vatNumber: '094014201' });
        return new Response(
          JSON.stringify({
            valid: true,
            countryCode: 'EL',
            vatNumber: '094014201',
            name: '---',
            address: '   ',
            requestDate: '2026-12-30T10:00:00Z'
          }),
          { status: 200 }
        );
      }
    );
    assert.deepEqual(okRes.json, {
      valid: true,
      countryCode: 'EL',
      vatNumber: '094014201',
      name: null,
      address: null,
      requestDate: '2026-12-30T10:00:00Z'
    });

    // Northern Ireland XI accepted; actionSucceed: false, errorWrappers, and non-boolean valid MUST throw PARSE_ERROR and NEVER cache
    const entriesBefore = cache.stats().entries;
    for (const badPayload of [
      { actionSucceed: false, valid: false, errorWrappers: [{ error: 'MS_UNAVAILABLE' }] },
      { valid: false, errorWrappers: [{ error: 'MS_MAX_CONCURRENT_REQ' }] },
      { valid: 'true', countryCode: 'XI', vatNumber: '123456789' }
    ]) {
      await assert.rejects(
        () =>
          quoteAndRedeem(
            route,
            spec,
            { countryCode: 'XI', vatNumber: '123456789' },
            async () => new Response(JSON.stringify(badPayload), { status: 200 })
          ),
        (err) => err instanceof VendorError && err.code === 'PARSE_ERROR'
      );
    }
    assert.equal(cache.stats().entries, entriesBefore, 'VIES outage/malformed payloads must never be cached');
  });

  test('openiban-validate strips whitespace, validates IBAN format, and normalizes response', async () => {
    const registry = createVendorRegistry();
    registerComplianceFinanceWrappers(registry);
    const spec = registry.get('openiban-validate');
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS });

    await assert.rejects(
      () =>
        route.quote(
          makeCandidate(spec),
          { url: spec.upstreamBaseUrl, method: 'GET', rawInput: JSON.stringify({ iban: 'DEAB370400440532013000' }) },
          { fetchImpl: async () => { throw new Error('must not fetch'); } }
        ),
      (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR'
    );

    const res = await quoteAndRedeem(
      route,
      spec,
      { iban: ' de89 3704 0044 0532 0130 00 ' },
      async (url) => {
        const u = new URL(String(url));
        assert.equal(u.pathname, '/validate/DE89370400440532013000');
        assert.equal(u.searchParams.get('getBIC'), 'true');
        assert.equal(u.searchParams.get('validateBankCode'), 'true');
        return new Response(
          JSON.stringify({
            valid: true,
            iban: 'DE89370400440532013000',
            bankData: {
              bankCode: '37040044',
              name: 'Commerzbank',
              zip: '50447',
              city: 'Köln',
              bic: 'COBADEFFXXX'
            },
            messages: []
          }),
          { status: 200 }
        );
      }
    );
    assert.deepEqual(res.json, {
      valid: true,
      iban: 'DE89370400440532013000',
      bankData: {
        bankCode: '37040044',
        name: 'Commerzbank',
        zip: '50447',
        city: 'Köln',
        bic: 'COBADEFFXXX'
      },
      messages: []
    });

    // Invalid IBAN with empty bankData normalizes bankData to null
    const invalidRes = await quoteAndRedeem(
      route,
      spec,
      { iban: 'DE00000000000000000000' },
      async () =>
        new Response(
          JSON.stringify({
            valid: false,
            iban: 'DE00000000000000000000',
            bankData: {},
            messages: ['Validation failed']
          }),
          { status: 200 }
        )
    );
    assert.equal(invalidRes.json.valid, false);
    assert.equal(invalidRes.json.bankData, null);
    assert.deepEqual(invalidRes.json.messages, ['Validation failed']);
  });

  test('fr-annuaire-entreprises rejects limit > 25 and normalizes company results', async () => {
    const registry = createVendorRegistry();
    registerComplianceFinanceWrappers(registry);
    const spec = registry.get('fr-annuaire-entreprises');
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS });

    await assert.rejects(
      () =>
        route.quote(
          makeCandidate(spec),
          { url: spec.upstreamBaseUrl, method: 'GET', rawInput: JSON.stringify({ query: 'Danone', limit: 26 }) },
          { fetchImpl: async () => { throw new Error('must not fetch'); } }
        ),
      (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR'
    );

    const res = await quoteAndRedeem(
      route,
      spec,
      { query: 'Danone', limit: 5 },
      async (url) => {
        const u = new URL(String(url));
        assert.equal(u.pathname, '/search');
        assert.equal(u.searchParams.get('q'), 'Danone');
        assert.equal(u.searchParams.get('per_page'), '5');
        return new Response(
          JSON.stringify({
            total_results: 1,
            results: [
              {
                siren: '552032534',
                nom_complet: 'DANONE',
                etat_administratif: 'A',
                activite_principale: '70.10Z',
                siege: {
                  siret: '55203253400646',
                  adresse: '17 BOULEVARD HAUSSMANN 75009 PARIS',
                  code_postal: '75009',
                  libelle_commune: 'PARIS'
                }
              }
            ]
          }),
          { status: 200 }
        );
      }
    );
    assert.deepEqual(res.json, {
      query: 'Danone',
      totalResults: 1,
      count: 1,
      companies: [
        {
          siren: '552032534',
          siret: '55203253400646',
          legalName: 'DANONE',
          status: 'A',
          nafCode: '70.10Z',
          address: '17 BOULEVARD HAUSSMANN 75009 PARIS',
          postalCode: '75009',
          city: 'PARIS'
        }
      ]
    });
  });
});

// =========================================================================
// 5. OFAC SDN Screening, Single-Flight Deduplication & 6h Dataset Cache
// =========================================================================

describe('5. OFAC SDN screening, CSV parsing, single-flight dedup & 6h dataset cache', () => {
  const SAMPLE_SDN_CSV =
    [
      '36,"AEROCARIBBEAN AIRLINES","-0- ","CUBA","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- "',
      '173,"ANGLO-CARIBBEAN CO., LTD.","-0-","CUBA","-0-","-0-","-0-","-0-","-0-","-0-","-0-","-0-"',
      '200,"AL-QAIDA, ""THE BASE""","-0-","-0-","-0-","-0-","-0-","-0-","-0-","-0-","-0-","-0-"',
      '300,"MADURO MOROS, Nicolás","individual","VENEZUELA","President","-0-","-0-","-0-","-0-","-0-","-0-","-0-"',
      '400,"MV SANCTIONED VESSEL","vessel","IRAN","-0-","CALL1","Tanker","5000","3000","IR","-0-","-0-"'
    ].join('\r\n') + '\r\n\x1a';

  test('parses headerless 12-column CRLF CSV with quoted commas, "" escapes, \\x1a EOF, and "-0-" -> entity', async () => {
    const registry = createVendorRegistry();
    registerComplianceFinanceWrappers(registry);
    const spec = registry.get('ofac-sdn-screen');
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS });

    // Validation checks
    for (const bad of [{ name: 'A' }, { name: 'Valid Name', type: 'company' }, { name: 'Valid Name', limit: 51 }]) {
      await assert.rejects(
        () =>
          route.quote(
            makeCandidate(spec),
            { url: spec.upstreamBaseUrl, method: 'GET', rawInput: JSON.stringify(bad) },
            { fetchImpl: async () => { throw new Error('must not fetch'); } }
          ),
        (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR'
      );
    }

    const fetchedUrls = [];
    const fetchImpl = async (url) => {
      fetchedUrls.push(String(url));
      return new Response(SAMPLE_SDN_CSV, { status: 200, headers: { 'content-type': 'text/csv' } });
    };

    // Entity match where SDN_Type was "-0- "
    const rEntity = await quoteAndRedeem(
      route,
      spec,
      { name: 'Aerocaribbean Airlines', type: 'ENTITY' },
      fetchImpl
    );
    assert.equal(
      rEntity.quote.redeemUrl,
      'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.CSV'
    );
    assert.equal(fetchedUrls.length, 1);
    assert.equal(fetchedUrls[0], 'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.CSV');
    assert.equal(rEntity.json.matched, true);
    assert.equal(rEntity.json.match_count, 1);
    assert.deepEqual(rEntity.json.matches[0], {
      ent_num: '36',
      name: 'AEROCARIBBEAN AIRLINES',
      sdn_type: 'entity',
      program: 'CUBA',
      score: 1
    });

    // Escaped quotes + "-0-" program -> ""
    const rQuotes = await quoteAndRedeem(route, spec, { name: 'Al-Qaida, "The Base"' }, fetchImpl);
    assert.equal(rQuotes.json.matched, true);
    assert.equal(rQuotes.json.matches[0].ent_num, '200');
    assert.equal(rQuotes.json.matches[0].name, 'AL-QAIDA, "THE BASE"');
    assert.equal(rQuotes.json.matches[0].program, '');
    assert.equal(rQuotes.json.matches[0].sdn_type, 'entity');

    // NFKD diacritic & sorted-token match ("Nicolas Maduro Moros" vs "MADURO MOROS, Nicolás")
    const rIndiv = await quoteAndRedeem(
      route,
      spec,
      { name: 'Nicolas Maduro Moros', type: 'individual' },
      fetchImpl
    );
    assert.equal(rIndiv.json.matched, true);
    assert.equal(rIndiv.json.matches[0].ent_num, '300');
    assert.ok(rIndiv.json.matches[0].score >= 0.9);

    // No match returns clean empty list
    const rNone = await quoteAndRedeem(route, spec, { name: 'Totally Benign Widgets Inc' }, fetchImpl);
    assert.equal(rNone.json.matched, false);
    assert.equal(rNone.json.match_count, 0);
    assert.deepEqual(rNone.json.matches, []);
  });

  test('single-flight deduplicates concurrent queries, 6h cache hit bypasses rateLimiter & safeFetch, refreshes after 6h, and never caches failures', async () => {
    const registry = createVendorRegistry();
    registerComplianceFinanceWrappers(registry);
    const spec = registry.get('ofac-sdn-screen');

    let fakeNow = 10_000_000;
    let limiterAcquires = 0;
    const rateLimiter = {
      async acquire() {
        limiterAcquires += 1;
      }
    };

    const route = createSaasResellerRoute({
      registry,
      resolveDns: PUBLIC_DNS,
      rateLimiter,
      nowMs: () => fakeNow
    });

    // 1. Upstream failure (HTTP 500 or HTML) is NEVER cached
    let failMode = 'http500';
    let fetchCalls = 0;
    let releaseFetch;
    const fetchImpl = async () => {
      fetchCalls += 1;
      if (failMode === 'http500') return new Response('error', { status: 500 });
      if (failMode === 'html') return new Response('<html>maintenance</html>', { status: 200 });
      if (failMode === 'gated') {
        await new Promise((resolve) => {
          releaseFetch = resolve;
        });
      }
      return new Response(SAMPLE_SDN_CSV, { status: 200 });
    };

    await assert.rejects(
      () => quoteAndRedeem(route, spec, { name: 'Aerocaribbean' }, fetchImpl),
      (err) => err instanceof VendorError && err.code === 'UPSTREAM_HTTP_ERROR'
    );
    failMode = 'html';
    await assert.rejects(
      () => quoteAndRedeem(route, spec, { name: 'Aerocaribbean' }, fetchImpl),
      (err) => err instanceof VendorError && err.code === 'PARSE_ERROR'
    );
    assert.equal(fetchCalls, 2);

    // 2. Concurrent distinct-name calls -> single-flight deduplication (1 fetch, isolated results)
    failMode = 'gated';
    const p1 = quoteAndRedeem(route, spec, { name: 'Aerocaribbean Airlines' }, fetchImpl);
    const p2 = quoteAndRedeem(route, spec, { name: 'MV Sanctioned Vessel', type: 'vessel' }, fetchImpl);

    // Wait a tick so both reach single-flight barrier
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(fetchCalls, 3, '2 concurrent distinct-name callers must trigger only 1 fetchImpl call');
    assert.equal(limiterAcquires, 3, 'single-flight follower must not double-acquire rateLimiter');
    releaseFetch();

    const [res1, res2] = await Promise.all([p1, p2]);
    assert.equal(res1.json.matches[0].ent_num, '36');
    assert.equal(res2.json.matches[0].ent_num, '400');

    // 3. Subsequent call within 6h -> cache HIT bypassing rateLimiter and safeFetch
    const hitRes = await quoteAndRedeem(route, spec, { name: 'Anglo-Caribbean' }, fetchImpl);
    assert.equal(hitRes.res.headers.get('x-402index-cache'), 'HIT');
    assert.equal(hitRes.json.matches[0].ent_num, '173');
    assert.equal(fetchCalls, 3, 'cache hit must not call fetchImpl');
    assert.equal(limiterAcquires, 3, 'cache hit must bypass rateLimiter');

    // 4. Advance clock past 6h -> refreshes dataset
    failMode = 'ok';
    fakeNow += 6 * 60 * 60 * 1000 + 1;
    const refreshRes = await quoteAndRedeem(route, spec, { name: 'Aerocaribbean Airlines' }, fetchImpl);
    assert.equal(refreshRes.res.headers.get('x-402index-cache'), 'MISS');
    assert.equal(fetchCalls, 4);
    assert.equal(limiterAcquires, 4);

    // 5. Separate SaasResellerRoute instance has an isolated dataset cache (not module-global)
    const otherRoute = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS, rateLimiter });
    const otherRes = await quoteAndRedeem(otherRoute, spec, { name: 'Aerocaribbean Airlines' }, fetchImpl);
    assert.equal(otherRes.res.headers.get('x-402index-cache'), 'MISS');
    assert.equal(fetchCalls, 5);

    // 6. Calling redeem() without params on datasetCache wrapper throws VALIDATION_ERROR
    await assert.rejects(
      () =>
        route.redeem(
          {
            redeem_url: 'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.CSV',
            http_method: 'GET',
            body: null,
            credential: 'ofac-sdn-screen'
          },
          { proof: `zero-cogs:ofac-sdn-screen:${'0'.repeat(64)}` },
          { timeoutMs: 5000, fetchImpl }
        ),
      (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR'
    );
  });

  test('prepareFetch secret is never passed in parseResponse meta.url and upstream HTTP 429 is never cached', async () => {
    const registry = createVendorRegistry();
    let seenMetaUrl = null;
    const secretVal = 'test-ephemeral-header-secret';
    registry.register({
      slug: 'ephemeral-check',
      name: 'Ephemeral Check',
      capability: 'data-api',
      upstreamBaseUrl: 'https://api.census.gov',
      httpMethod: 'GET',
      priceUsd: 0.01,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      cacheTtlMs: 60_000,
      rateLimit: { requestsPerSecond: 10 },
      paramsSchema: z.object({ q: z.string() }),
      inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
      buildRequest: ({ q }) => ({ url: `https://api.census.gov/data?q=${encodeURIComponent(q)}` }),
      prepareFetch: (req) => {
        const u = new URL(req.url);
        u.searchParams.set('key', secretVal);
        return { ...req, url: u.toString() };
      },
      parseResponse: (meta, bodyText) => {
        seenMetaUrl = meta.url;
        return JSON.parse(bodyText);
      }
    });

    const cache = createVendorCache();
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS, cache });
    const spec = registry.get('ephemeral-check');

    // HTTP 429 throws UPSTREAM_HTTP_ERROR and is NOT cached
    await assert.rejects(
      () =>
        quoteAndRedeem(route, spec, { q: 'rate' }, async () => new Response('too many', { status: 429 })),
      (err) => err instanceof VendorError && err.code === 'UPSTREAM_HTTP_ERROR' && err.status === 429
    );
    assert.equal(cache.stats().entries, 0);

    // On 200, fetchImpl sees key=secretVal, but parseResponse meta.url does NOT
    let fetchedUrl = null;
    await quoteAndRedeem(route, spec, { q: 'ok' }, async (url) => {
      fetchedUrl = String(url);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    assert.equal(new URL(fetchedUrl).searchParams.get('key'), secretVal);
    assert.equal(seenMetaUrl.includes(secretVal), false, 'parseResponse meta.url must NOT contain secret');
  });

  test('ofac-sdn-screen follows cross-origin 302 redirect to HTTPS GovCloud S3 URL, serves cache HITs, and never leaks X-Amz-* or amazonaws.com (#640)', async () => {
    const registry = createVendorRegistry();
    registerComplianceFinanceWrappers(registry);
    const spec = registry.get('ofac-sdn-screen');
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS });

    const presignedUrl =
      'https://wc2h-sls-prod-public-published.s3.us-gov-west-1.amazonaws.com/Published/SDN.CSV?X-Amz-Signature=deadbeef';
    const fetchedUrls = [];
    const fetchImpl = async (url) => {
      const u = String(url);
      fetchedUrls.push(u);
      if (u === 'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.CSV') {
        return new Response('', { status: 302, headers: { location: presignedUrl } });
      }
      if (u === presignedUrl) {
        return new Response(SAMPLE_SDN_CSV, { status: 200, headers: { 'content-type': 'text/csv' } });
      }
      throw new Error(`unexpected URL: ${u}`);
    };

    const first = await quoteAndRedeem(
      route,
      spec,
      { name: 'Aerocaribbean Airlines', type: 'entity' },
      fetchImpl
    );
    assert.equal(first.res.status, 200);
    assert.equal(first.res.headers.get('x-402index-cache'), 'MISS');
    assert.equal(first.json.matched, true);
    assert.equal(first.json.match_count, 1);
    assert.equal(first.json.matches[0].ent_num, '36');
    assert.equal(first.json.matches[0].name, 'AEROCARIBBEAN AIRLINES');
    assert.equal(fetchedUrls.length, 2);
    assert.equal(fetchedUrls[1], presignedUrl);

    const serialized = JSON.stringify(first.json);
    assert.equal(serialized.includes('X-Amz-'), false, 'response JSON must not leak X-Amz-* query params');
    assert.equal(serialized.includes('amazonaws.com'), false, 'response JSON must not leak amazonaws.com');

    // Second query served from datasetCache with zero additional fetchImpl calls
    const second = await quoteAndRedeem(
      route,
      spec,
      { name: 'MV Sanctioned Vessel', type: 'vessel' },
      fetchImpl
    );
    assert.equal(second.res.status, 200);
    assert.equal(second.res.headers.get('x-402index-cache'), 'HIT');
    assert.equal(second.json.matched, true);
    assert.equal(second.json.matches[0].ent_num, '400');
    assert.equal(fetchedUrls.length, 2, 'cached query must make zero additional fetchImpl calls');
  });

  test('ofac-sdn-screen enforces SSRF_BLOCKED on http://, private/metadata IPs, DNS rebinding, and >2 redirect hops (#640)', async () => {
    const registry = createVendorRegistry();
    registerComplianceFinanceWrappers(registry);
    const spec = registry.get('ofac-sdn-screen');

    const cases = [
      {
        label: 'http:// redirect target',
        resolveDns: PUBLIC_DNS,
        fetchImpl: async () =>
          new Response('', {
            status: 302,
            headers: {
              location: 'http://wc2h-sls-prod-public-published.s3.us-gov-west-1.amazonaws.com/Published/SDN.CSV'
            }
          })
      },
      {
        label: 'metadata IP literal redirect target',
        resolveDns: PUBLIC_DNS,
        fetchImpl: async () =>
          new Response('', {
            status: 302,
            headers: { location: 'https://169.254.169.254/latest/meta-data/' }
          })
      },
      {
        label: 'DNS resolving redirect target to 10.0.0.1',
        resolveDns: async (hostname) =>
          hostname === 'sanctionslistservice.ofac.treas.gov'
            ? [{ address: '93.184.216.34', family: 4 }]
            : [{ address: '10.0.0.1', family: 4 }],
        fetchImpl: async () =>
          new Response('', {
            status: 302,
            headers: { location: 'https://evil-private.example.com/SDN.CSV' }
          })
      },
      {
        label: 'DNS resolving redirect target to 169.254.169.254',
        resolveDns: async (hostname) =>
          hostname === 'sanctionslistservice.ofac.treas.gov'
            ? [{ address: '93.184.216.34', family: 4 }]
            : [{ address: '169.254.169.254', family: 4 }],
        fetchImpl: async () =>
          new Response('', {
            status: 302,
            headers: { location: 'https://evil-meta.example.com/SDN.CSV' }
          })
      },
      {
        label: '3-hop redirect chain (> maxRedirects: 2)',
        resolveDns: PUBLIC_DNS,
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.endsWith('/SDN.CSV')) {
            return new Response('', { status: 302, headers: { location: 'https://hop1.example.com/step1' } });
          }
          if (u.endsWith('/step1')) {
            return new Response('', { status: 302, headers: { location: 'https://hop2.example.com/step2' } });
          }
          if (u.endsWith('/step2')) {
            return new Response('', { status: 302, headers: { location: 'https://hop3.example.com/step3' } });
          }
          return new Response(SAMPLE_SDN_CSV, { status: 200 });
        }
      }
    ];

    for (const c of cases) {
      const route = createSaasResellerRoute({ registry, resolveDns: c.resolveDns });
      await assert.rejects(
        () => quoteAndRedeem(route, spec, { name: 'Aerocaribbean Airlines' }, c.fetchImpl),
        (err) => err instanceof VendorError && err.code === 'SSRF_BLOCKED',
        `Expected SSRF_BLOCKED for ${c.label}`
      );
    }
  });
});

// =========================================================================
// 6. Real SQLite openRouterDb() Migration & createRouterApp() E2E Round-Trip
// =========================================================================

describe('6. Real SQLite pending_jobs.wrapper_params_json migration & createRouterApp() consent round-trip', () => {
  test('openRouterDb idempotently migrates pre-existing pending_jobs table lacking wrapper_params_json without losing rows', (t) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'router-params-mig-'));
    const dbPath = join(dataDir, 'router.db');

    // Create legacy DB without wrapper_params_json column
    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE pending_jobs (
        nonce TEXT PRIMARY KEY,
        invoice TEXT NOT NULL,
        token TEXT NOT NULL,
        wrapped_url TEXT NOT NULL,
        http_method TEXT NOT NULL,
        body TEXT,
        candidates_considered INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO pending_jobs (nonce, invoice, token, wrapped_url, http_method, body)
        VALUES ('legacy-nonce-1', 'inv', 'tok', 'https://example.com', 'GET', NULL);
    `);
    legacy.close();

    // First open migrates
    const db1 = openRouterDb(dataDir);
    const cols1 = db1.prepare('PRAGMA table_info(pending_jobs)').all().map((c) => c.name);
    assert.ok(cols1.includes('wrapper_params_json'), 'pending_jobs must gain wrapper_params_json column');
    const row = db1.prepare('SELECT nonce, wrapper_params_json FROM pending_jobs WHERE nonce = ?').get('legacy-nonce-1');
    assert.equal(row.nonce, 'legacy-nonce-1');
    assert.equal(row.wrapper_params_json, null);
    db1.close();

    // Second open is idempotent
    const db2 = openRouterDb(dataDir);
    t.after(() => {
      if (db2.open) db2.close();
    });
    const cols2 = db2.prepare('PRAGMA table_info(pending_jobs)').all().map((c) => c.name);
    assert.deepEqual(cols2, cols1);
  });

  test('createRouterApp() consent round-trip persists & restores wrapper_params_json for ofac-sdn-screen and us-census-acs-query without persisting CENSUS_API_KEY', async (t) => {
    const prevKey = process.env.CENSUS_API_KEY;
    const syntheticKey = 'test-census-sqlite-secret-placeholder';
    process.env.CENSUS_API_KEY = syntheticKey;
    t.after(() => {
      if (prevKey === undefined) delete process.env.CENSUS_API_KEY;
      else process.env.CENSUS_API_KEY = prevKey;
    });

    const vendorRegistry = createVendorRegistry();
    registerComplianceFinanceWrappers(vendorRegistry);

    const seenUpstreamUrls = [];
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/compliance-sanctions/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'ofac-sdn-screen',
                name: 'OFAC SDN Screening',
                url: 'https://sanctionslistservice.ofac.treas.gov',
                protocol: 'L402',
                rails: ['reseller'],
                capabilities: ['compliance-sanctions'],
                supply_tier: 'tier1_curated',
                resale_tier: 'zero_cogs_public',
                wrapper_slug: 'ofac-sdn-screen',
                health_status: 'healthy',
                http_method: 'GET',
                price_usd: 0.01,
                price_sats: 0,
                latency_p50_ms: 80,
                fallbacks: []
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/capabilities/data-api/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'us-census-acs-query',
                name: 'US Census ACS Query',
                url: 'https://api.census.gov',
                protocol: 'L402',
                rails: ['reseller'],
                capabilities: ['data-api'],
                supply_tier: 'tier1_curated',
                resale_tier: 'zero_cogs_public',
                wrapper_slug: 'us-census-acs-query',
                health_status: 'healthy',
                http_method: 'GET',
                price_usd: 0.01,
                price_sats: 0,
                latency_p50_ms: 80,
                fallbacks: []
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.startsWith('https://sanctionslistservice.ofac.treas.gov/')) {
        seenUpstreamUrls.push(u);
        return new Response(
          '36,"AEROCARIBBEAN AIRLINES","-0- ","CUBA","-0-","-0-","-0-","-0-","-0-","-0-","-0-","-0-"\r\n\x1a',
          { status: 200 }
        );
      }
      if (u.startsWith('https://api.census.gov/')) {
        seenUpstreamUrls.push(u);
        return new Response(
          JSON.stringify([
            ['NAME', 'B01001_001E', 'state'],
            ['Texas', '30029572', '48']
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      throw new Error(`unexpected URL: ${u}`);
    };

    const billing = fakeBilling();
    const cfg = loadConfig({
      ROUTER_DATA_DIR: mkdtempSync(join(tmpdir(), 'router-wave1a-e2e-')),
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
      refId: 'seed:wave1a-e2e'
    });

    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    t.after(async () => {
      await shutdown();
      await new Promise((resolve) => server.close(resolve));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    // A. OFAC SDN consent round trip
    const ofacArgs = {
      capability: 'compliance-sanctions',
      input: JSON.stringify({ name: 'Aerocaribbean Airlines', type: 'entity', limit: 5 }),
      max_price_usd: 1.0
    };
    const ofacCold = await callInvoke(baseUrl, ofacArgs);
    assert.equal(ofacCold.result.resultType, 'input_required');
    const ofacPending = routerDb.prepare('SELECT wrapped_url, wrapper_params_json FROM pending_jobs').get();
    assert.equal(
      ofacPending.wrapped_url,
      'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.CSV'
    );
    assert.deepEqual(JSON.parse(ofacPending.wrapper_params_json), {
      name: 'Aerocaribbean Airlines',
      type: 'entity',
      limit: 5
    });

    const ofacDone = await callInvoke(baseUrl, ofacArgs, {
      inputResponses: { consent: { action: 'accept', content: { approve: true } } },
      requestState: ofacCold.result.requestState
    });
    assert.ok(!ofacDone.result.isError, JSON.stringify(ofacDone.result).slice(0, 400));
    const ofacBody = JSON.parse(ofacDone.result.content[0].text);
    assert.equal(ofacBody.matched, true);
    assert.equal(ofacBody.matches[0].ent_num, '36');

    // B. US Census consent round trip — secret NEVER persisted in SQLite, sent ephemerally on retry
    const censusArgs = {
      capability: 'data-api',
      input: JSON.stringify({ year: 2022, dataset: 'acs/acs5', vars: ['NAME', 'B01001_001E'], for: 'state:48' }),
      max_price_usd: 1.0
    };
    const censusCold = await callInvoke(baseUrl, censusArgs);
    assert.equal(censusCold.result.resultType, 'input_required');
    const censusPending = routerDb.prepare('SELECT * FROM pending_jobs').get();
    assert.equal(JSON.stringify(censusPending).includes(syntheticKey), false, 'CENSUS_API_KEY must NEVER be stored in SQLite pending_jobs');
    assert.deepEqual(JSON.parse(censusPending.wrapper_params_json), {
      year: 2022,
      dataset: 'acs/acs5',
      vars: ['NAME', 'B01001_001E'],
      for: 'state:48'
    });

    const censusDone = await callInvoke(baseUrl, censusArgs, {
      inputResponses: { consent: { action: 'accept', content: { approve: true } } },
      requestState: censusCold.result.requestState
    });
    assert.ok(!censusDone.result.isError, JSON.stringify(censusDone.result).slice(0, 400));
    const censusBody = JSON.parse(censusDone.result.content[0].text);
    assert.equal(censusBody.count, 1);
    assert.equal(censusBody.rows[0].NAME, 'Texas');

    const censusFetchUrl = seenUpstreamUrls.find((u) => u.startsWith('https://api.census.gov/'));
    assert.ok(censusFetchUrl);
    assert.equal(new URL(censusFetchUrl).searchParams.get('key'), syntheticKey);
  });
});

// =========================================================================
// 7. Issue #657: OFAC Corporate-Suffix Scoring, SEC Filing URLs & XBRL 404
// =========================================================================

describe('7. Issue #657: OFAC core-token scoring, SEC EDGAR document_url/index_url, and companyconcept 404', () => {
  const ISSUE_657_SDN_CSV =
    [
      '101,"CONSTELLO INC.","-0-","IRAN","-0-","-0-","-0-","-0-","-0-","-0-","-0-","-0-"',
      '102,"VISHNU INC.","-0-","CYBER2","-0-","-0-","-0-","-0-","-0-","-0-","-0-","-0-"',
      '103,"OCEAN INC.","-0-","SDGT","-0-","-0-","-0-","-0-","-0-","-0-","-0-","-0-"',
      '104,"PATRIOT INC.","-0-","RUSSIA-EO14024","-0-","-0-","-0-","-0-","-0-","-0-","-0-","-0-"',
      '105,"CCC INC","-0-","CUBA","-0-","-0-","-0-","-0-","-0-","-0-","-0-","-0-"',
      '106,"LAZARUS GROUP","-0-","DPRK3","-0-","-0-","-0-","-0-","-0-","-0-","-0-","-0-"',
      '107,"TORNADO CASH","-0-","CYBER2","-0-","-0-","-0-","-0-","-0-","-0-","-0-","-0-"',
      '108,"SBERBANK OF RUSSIA","-0-","RUSSIA-EO14024","-0-","-0-","-0-","-0-","-0-","-0-","-0-","-0-"',
      '109,"PUBLIC JOINT STOCK COMPANY SBERBANK OF RUSSIA","-0-","RUSSIA-EO14024","-0-","-0-","-0-","-0-","-0-","-0-","-0-","-0-"',
      '110,"THE BANK","-0-","IRAN","-0-","-0-","-0-","-0-","-0-","-0-","-0-","-0-"',
      '111,"JOINT STOCK COMPANY STRATEGY PARTNERS GROUP","-0-","RUSSIA-EO14024","-0-","-0-","-0-","-0-","-0-","-0-","-0-","-0-"',
      '112,"EVORIT STRATEGY CONSULTING LLC-FZ","-0-","RUSSIA-EO14024","-0-","-0-","-0-","-0-","-0-","-0-","-0-","-0-"'
    ].join('\r\n') + '\r\n\x1a';

  test('ofac-sdn-screen strips corporate suffixes/stopwords, tiers potential_matches, guards fallback-only queries, and keeps true SDN hits', async () => {
    const registry = createVendorRegistry();
    registerComplianceFinanceWrappers(registry);
    const spec = registry.get('ofac-sdn-screen');
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS });

    // Precomputed core fields on parsed dataset records (and tokenSet removed)
    const parsedRecords = spec.datasetCache.parseDataset(
      { status: 200, headers: {}, url: 'https://sanctionslistservice.ofac.treas.gov/SDN.CSV' },
      ISSUE_657_SDN_CSV
    );
    const constelloRec = parsedRecords.find((r) => r.ent_num === '101');
    assert.ok(constelloRec);
    assert.equal(constelloRec.coreNormName, 'constello');
    assert.equal(constelloRec.paddedCoreNorm, ' constello ');
    assert.equal(constelloRec.coreSortedTokensStr, 'constello');
    assert.ok(constelloRec.coreTokenSet instanceof Set && constelloRec.coreTokenSet.has('constello'));
    assert.equal(constelloRec.usedFallback, false);
    assert.equal('tokenSet' in constelloRec, false);
    const theBankRec = parsedRecords.find((r) => r.ent_num === '110');
    assert.equal(theBankRec.usedFallback, true);
    const evoritRec = parsedRecords.find((r) => r.ent_num === '112');
    assert.ok(evoritRec);
    assert.equal(evoritRec.coreNormName, 'evorit strategy consulting');
    assert.equal(evoritRec.usedFallback, false);

    const fetchImpl = async () =>
      new Response(ISSUE_657_SDN_CSV, { status: 200, headers: { 'content-type': 'text/csv' } });

    const EXPECTED_MATCH_KEYS = ['ent_num', 'name', 'program', 'score', 'sdn_type'];

    // 1. Corporate-suffix-only queries MUST NOT false-positive
    for (const cleanName of ['Apple Inc', 'Stripe LLC']) {
      const r = await quoteAndRedeem(route, spec, { name: cleanName }, fetchImpl);
      assert.equal(r.json.matched, false, `Expected matched=false for ${cleanName}`);
      assert.equal(r.json.match_count, 0, `Expected match_count=0 for ${cleanName}`);
      assert.deepEqual(r.json.matches, [], `Expected matches=[] for ${cleanName}`);
      assert.deepEqual(r.json.potential_matches, [], `Expected potential_matches=[] for ${cleanName}`);
    }

    // 1b. Issue #683: 1-core-token query partially overlapping multi-core-token SDN records -> potential_matches, monotonically ranked
    const rStrategy = await quoteAndRedeem(route, spec, { name: 'Strategy Inc' }, fetchImpl);
    assert.equal(rStrategy.json.matched, false);
    assert.equal(rStrategy.json.match_count, 0);
    assert.deepEqual(rStrategy.json.matches, []);
    assert.equal(rStrategy.json.potential_matches.length, 2);
    for (const m of rStrategy.json.potential_matches) {
      assert.ok(m.score >= 0.45 && m.score <= 0.69, `Expected score in [0.45, 0.69], got ${m.score}`);
      assert.deepEqual(Object.keys(m).sort(), EXPECTED_MATCH_KEYS);
    }
    assert.equal(rStrategy.json.potential_matches[0].ent_num, '112');
    assert.equal(rStrategy.json.potential_matches[1].ent_num, '111');
    assert.ok(
      rStrategy.json.potential_matches[0].score > rStrategy.json.potential_matches[1].score,
      `Expected ent 112 (${rStrategy.json.potential_matches[0].score}) > ent 111 (${rStrategy.json.potential_matches[1].score})`
    );

    const rStrategyLimit1 = await quoteAndRedeem(route, spec, { name: 'Strategy Inc', limit: 1 }, fetchImpl);
    assert.equal(rStrategyLimit1.json.matched, false);
    assert.equal(rStrategyLimit1.json.potential_matches.length, 1);
    assert.equal(rStrategyLimit1.json.potential_matches[0].ent_num, '112');

    // 'fz' suffix stripping verification
    const rEvorit = await quoteAndRedeem(route, spec, { name: 'Evorit Strategy Consulting' }, fetchImpl);
    assert.equal(rEvorit.json.matched, true);
    assert.equal(rEvorit.json.matches[0].ent_num, '112');
    assert.equal(rEvorit.json.matches[0].score, 1);
    assert.deepEqual(Object.keys(rEvorit.json.matches[0]).sort(), EXPECTED_MATCH_KEYS);

    const rFzLlc = await quoteAndRedeem(route, spec, { name: 'FZ LLC' }, fetchImpl);
    assert.equal(rFzLlc.json.matched, false);
    assert.equal(rFzLlc.json.match_count, 0);
    assert.deepEqual(rFzLlc.json.matches, []);
    assert.deepEqual(rFzLlc.json.potential_matches, []);

    const rStrategyPartners = await quoteAndRedeem(route, spec, { name: 'Strategy Partners Group' }, fetchImpl);
    assert.equal(rStrategyPartners.json.matched, true);
    assert.equal(rStrategyPartners.json.matches[0].ent_num, '111');
    assert.ok(rStrategyPartners.json.matches[0].score >= 0.7);

    // 2. Multi-core-token query sharing only 1 core token with a 1-token SDN entry -> potential_matches <= 0.69
    const rOcean = await quoteAndRedeem(route, spec, { name: 'Blue Ocean Capital LLC' }, fetchImpl);
    assert.equal(rOcean.json.matched, false);
    assert.equal(rOcean.json.match_count, 0);
    assert.deepEqual(rOcean.json.matches, []);
    assert.equal(rOcean.json.potential_matches.length, 1);
    assert.equal(rOcean.json.potential_matches[0].name, 'OCEAN INC.');
    assert.ok(rOcean.json.potential_matches[0].score >= 0.45 && rOcean.json.potential_matches[0].score <= 0.69);

    const rPatriot = await quoteAndRedeem(route, spec, { name: 'Patriot Software Inc' }, fetchImpl);
    assert.equal(rPatriot.json.matched, false);
    assert.equal(rPatriot.json.match_count, 0);
    assert.deepEqual(rPatriot.json.matches, []);
    assert.equal(rPatriot.json.potential_matches.length, 1);
    assert.equal(rPatriot.json.potential_matches[0].name, 'PATRIOT INC.');
    assert.ok(rPatriot.json.potential_matches[0].score >= 0.45 && rPatriot.json.potential_matches[0].score <= 0.69);

    // potential_matches independently bounded by limit
    const rLimited = await quoteAndRedeem(route, spec, { name: 'Ocean Patriot Capital LLC', limit: 1 }, fetchImpl);
    assert.equal(rLimited.json.matched, false);
    assert.equal(rLimited.json.match_count, 0);
    assert.equal(rLimited.json.potential_matches.length, 1);

    // 3. Fallback-only queries do NOT fuzzy-match unrelated entries; exact "The Bank" matches "THE BANK" at score 1
    const rTrading = await quoteAndRedeem(route, spec, { name: 'Trading Group LLC' }, fetchImpl);
    assert.equal(rTrading.json.matched, false);
    assert.equal(rTrading.json.match_count, 0);
    assert.deepEqual(rTrading.json.matches, []);
    assert.deepEqual(rTrading.json.potential_matches, []);

    const rTheBank = await quoteAndRedeem(route, spec, { name: 'The Bank' }, fetchImpl);
    assert.equal(rTheBank.json.matched, true);
    assert.equal(rTheBank.json.match_count, 1);
    assert.equal(rTheBank.json.matches[0].ent_num, '110');
    assert.equal(rTheBank.json.matches[0].name, 'THE BANK');
    assert.equal(rTheBank.json.matches[0].score, 1);
    assert.deepEqual(rTheBank.json.potential_matches, []);

    // 4. Exact-core hits remain matched: true; single-core-token partial overlaps demote to potential_matches
    const rLazarus = await quoteAndRedeem(route, spec, { name: 'Lazarus' }, fetchImpl);
    assert.equal(rLazarus.json.matched, true);
    assert.equal(rLazarus.json.matches[0].name, 'LAZARUS GROUP');
    assert.equal(rLazarus.json.matches[0].score, 1);

    const rTornado = await quoteAndRedeem(route, spec, { name: 'Tornado' }, fetchImpl);
    assert.equal(rTornado.json.matched, false);
    assert.equal(rTornado.json.match_count, 0);
    assert.deepEqual(rTornado.json.matches, []);
    assert.equal(rTornado.json.potential_matches.length, 1);
    assert.equal(rTornado.json.potential_matches[0].name, 'TORNADO CASH');
    assert.ok(
      rTornado.json.potential_matches[0].score >= 0.45 && rTornado.json.potential_matches[0].score <= 0.69,
      `Expected score in [0.45, 0.69] for TORNADO CASH, got ${rTornado.json.potential_matches[0].score}`
    );

    const rSberbank = await quoteAndRedeem(route, spec, { name: 'Sberbank' }, fetchImpl);
    assert.equal(rSberbank.json.matched, false);
    assert.equal(rSberbank.json.match_count, 0);
    assert.deepEqual(rSberbank.json.matches, []);
    assert.equal(rSberbank.json.potential_matches.length, 2);
    assert.equal(rSberbank.json.potential_matches[0].name, 'SBERBANK OF RUSSIA');
    assert.equal(rSberbank.json.potential_matches[1].name, 'PUBLIC JOINT STOCK COMPANY SBERBANK OF RUSSIA');
    assert.ok(
      rSberbank.json.potential_matches[0].score > rSberbank.json.potential_matches[1].score,
      `Expected SBERBANK OF RUSSIA (${rSberbank.json.potential_matches[0].score}) > PJSC (${rSberbank.json.potential_matches[1].score})`
    );
    for (const m of rSberbank.json.potential_matches) {
      assert.ok(m.score >= 0.45 && m.score <= 0.69, `Expected 0.45 <= score <= 0.69 for ${m.name}, got ${m.score}`);
      assert.deepEqual(Object.keys(m).sort(), EXPECTED_MATCH_KEYS);
    }

    const rSberbankLimit1 = await quoteAndRedeem(route, spec, { name: 'Sberbank', limit: 1 }, fetchImpl);
    assert.equal(rSberbankLimit1.json.matched, false);
    assert.equal(rSberbankLimit1.json.potential_matches.length, 1);
    assert.equal(rSberbankLimit1.json.potential_matches[0].ent_num, '108');

    // Multi-word overlap >= 2 still matches both 108 (exact core) and 109 (partial multi-token)
    const rSberbankRussia = await quoteAndRedeem(route, spec, { name: 'Sberbank of Russia' }, fetchImpl);
    assert.equal(rSberbankRussia.json.matched, true);
    const sber108 = rSberbankRussia.json.matches.find((m) => m.ent_num === '108');
    const sber109 = rSberbankRussia.json.matches.find((m) => m.ent_num === '109');
    assert.ok(sber108, 'Expected ent 108 in matches for Sberbank of Russia');
    assert.equal(sber108.score, 1);
    assert.ok(sber109, 'Expected ent 109 in matches for Sberbank of Russia');
    assert.ok(sber109.score >= 0.7 && sber109.score < 1, `Expected 0.7 <= score < 1 for ent 109, got ${sber109.score}`);

    // Multi-word exact and reordered targets
    const rExact = await quoteAndRedeem(route, spec, { name: 'Tornado Cash' }, fetchImpl);
    assert.equal(rExact.json.matched, true);
    assert.equal(rExact.json.matches[0].score, 1);

    const rReordered = await quoteAndRedeem(route, spec, { name: 'Cash Tornado' }, fetchImpl);
    assert.equal(rReordered.json.matched, true);
    assert.equal(rReordered.json.matches[0].score, 0.95);

    const rCoreReordered = await quoteAndRedeem(route, spec, { name: 'Russia Sberbank' }, fetchImpl);
    assert.equal(rCoreReordered.json.matched, true);
    assert.equal(rCoreReordered.json.matches[0].ent_num, '108');
    assert.equal(rCoreReordered.json.matches[0].score, 0.95);
  });

  test('sec-edgar-submissions builds validated SEC Archives document_url and index_url and handles XSLT paths, null/unsafe primaryDocument, zero CIK, and omitted params', async () => {
    const registry = createVendorRegistry();
    registerComplianceFinanceWrappers(registry);
    const spec = registry.get('sec-edgar-submissions');
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS });

    const { json } = await quoteAndRedeem(
      route,
      spec,
      { cik: '320193', limit: 10 },
      async () =>
        new Response(
          JSON.stringify({
            cik: '0000320193',
            name: 'Apple Inc.',
            filings: {
              recent: {
                accessionNumber: [
                  '0000320193-24-000123',
                  '0000320193-24-000124',
                  '0000320193-24-000125',
                  '0000320193-24-000126',
                  '0000320193-24-000127',
                  '0000320193-24-000128',
                  '0000320193-24-000129',
                  'invalid-accession'
                ],
                form: ['10-K', '4', '8-K', '8-K', '8-K', '8-K', '8-K', '8-K'],
                filingDate: ['2024-11-01', '2024-10-20', '2024-10-15', '2024-10-14', '2024-10-13', '2024-10-12', '2024-10-11', '2024-10-10'],
                reportDate: ['2024-09-28', '2024-10-20', '2024-10-15', '2024-10-14', '2024-10-13', '2024-10-12', '2024-10-11', '2024-10-10'],
                primaryDocument: [
                  'aapl-20240928.htm',
                  'xslF345X05/wk-form4_1700000000.xml',
                  null,
                  '../secret.htm',
                  'a.htm?x=1',
                  'a.htm#frag',
                  'dir\\evil.htm',
                  'good.htm'
                ],
                primaryDocDescription: ['10-K', 'FORM 4', '8-K', 'bad1', 'bad2', 'bad3', 'bad4', 'badAcc']
              }
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
    );

    // 0. Standard filing
    assert.equal(
      json.recentFilings[0].document_url,
      'https://www.sec.gov/Archives/edgar/data/320193/000032019324000123/aapl-20240928.htm'
    );
    assert.equal(
      json.recentFilings[0].index_url,
      'https://www.sec.gov/Archives/edgar/data/320193/000032019324000123/0000320193-24-000123-index.htm'
    );

    // 1. XSLT subdirectory path preserves '/'
    assert.equal(
      json.recentFilings[1].document_url,
      'https://www.sec.gov/Archives/edgar/data/320193/000032019324000124/xslF345X05/wk-form4_1700000000.xml'
    );
    assert.equal(
      json.recentFilings[1].index_url,
      'https://www.sec.gov/Archives/edgar/data/320193/000032019324000124/0000320193-24-000124-index.htm'
    );

    // 2. primaryDocument: null -> document_url: null, valid index_url
    assert.equal(json.recentFilings[2].document_url, null);
    assert.equal(
      json.recentFilings[2].index_url,
      'https://www.sec.gov/Archives/edgar/data/320193/000032019324000125/0000320193-24-000125-index.htm'
    );

    // 3..6. Unsafe primaryDocument -> document_url: null, valid index_url
    for (const idx of [3, 4, 5, 6]) {
      assert.equal(json.recentFilings[idx].document_url, null, `expected null document_url at index ${idx}`);
      assert.ok(json.recentFilings[idx].index_url?.endsWith('-index.htm'), `expected valid index_url at index ${idx}`);
    }

    // 7. Invalid accessionNumber -> both null
    assert.equal(json.recentFilings[7].document_url, null);
    assert.equal(json.recentFilings[7].index_url, null);

    // Zero data.cik ("0") -> both null
    const zeroCikRes = await quoteAndRedeem(
      route,
      spec,
      { cik: '320193', limit: 5 },
      async () =>
        new Response(
          JSON.stringify({
            cik: '0',
            name: 'Zero CIK Co',
            filings: {
              recent: {
                accessionNumber: ['0000320193-24-000123'],
                form: ['10-K'],
                filingDate: ['2024-11-01'],
                reportDate: ['2024-09-28'],
                primaryDocument: ['a.htm'],
                primaryDocDescription: ['10-K']
              }
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
    );
    assert.equal(zeroCikRes.json.recentFilings[0].document_url, null);
    assert.equal(zeroCikRes.json.recentFilings[0].index_url, null);

    // Direct spec.parseResponse with missing data.cik and omitted params -> both null
    const directParsed = spec.parseResponse(
      { status: 200, headers: {}, url: 'https://data.sec.gov/submissions/CIK0000320193.json' },
      JSON.stringify({
        name: 'Missing CIK Co',
        filings: {
          recent: {
            accessionNumber: ['0000320193-24-000123'],
            form: ['10-K'],
            filingDate: ['2024-11-01'],
            reportDate: ['2024-09-28'],
            primaryDocument: ['a.htm'],
            primaryDocDescription: ['10-K']
          }
        }
      })
    );
    assert.equal(directParsed.recentFilings[0].document_url, null);
    assert.equal(directParsed.recentFilings[0].index_url, null);
  });

  test('sec-edgar-company-facts returns structured uncached 200 on /companyconcept/ 404 (XML body) and throws UPSTREAM_HTTP_ERROR 404 (uncached) on /companyfacts/ 404', async () => {
    const registry = createVendorRegistry();
    registerComplianceFinanceWrappers(registry);
    const spec = registry.get('sec-edgar-company-facts');
    const cache = createVendorCache();
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS, cache });

    let conceptFetches = 0;
    const conceptFetch = async () => {
      conceptFetches += 1;
      return new Response(
        '<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message></Error>',
        { status: 404, headers: { 'content-type': 'application/xml' } }
      );
    };

    const r1 = await quoteAndRedeem(
      route,
      spec,
      { cik: '320193', taxonomy: 'us-gaap', tag: 'NonExistentTag' },
      conceptFetch
    );
    assert.equal(r1.res.status, 200);
    assert.equal(r1.res.headers.get('x-402index-cache'), 'MISS');
    assert.deepEqual(r1.json, {
      found: false,
      cik: '0000320193',
      taxonomy: 'us-gaap',
      tag: 'NonExistentTag',
      message: 'Issuer does not report this taxonomy/tag; omit tag to list available tags.'
    });
    assert.equal(cache.stats().entries, 0, '404 /companyconcept/ response must NOT be cached');

    // Second identical call must re-fetch upstream (proving uncached)
    const r2 = await quoteAndRedeem(
      route,
      spec,
      { cik: '320193', taxonomy: 'us-gaap', tag: 'NonExistentTag' },
      conceptFetch
    );
    assert.equal(r2.res.status, 200);
    assert.equal(conceptFetches, 2);
    assert.equal(cache.stats().entries, 0);

    // /companyfacts/ HTTP 404 (without tag) MUST throw VendorError UPSTREAM_HTTP_ERROR 404 and NOT be cached
    await assert.rejects(
      () =>
        quoteAndRedeem(
          route,
          spec,
          { cik: '320193' },
          async () => new Response('<html>404 Not Found</html>', { status: 404 })
        ),
      (err) => err instanceof VendorError && err.code === 'UPSTREAM_HTTP_ERROR' && err.status === 404
    );
    assert.equal(cache.stats().entries, 0);
  });
});
