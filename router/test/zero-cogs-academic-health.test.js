import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { z } from 'zod';

import {
  VendorError,
  createVendorCache,
  createVendorRegistry
} from '../dist/vendors/registry.js';
import { createSaasResellerRoute } from '../dist/routes/saas-reseller.js';
import { loadConfig } from '../dist/config.js';
import { createRouterApp } from '../dist/index.js';
import { fakeBilling, callInvoke } from './helpers/invoke-harness.js';
import { registerAcademicHealthWrappers } from '../dist/vendors/zero-cogs/academic-health.js';

const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];
const STATE_KEY = 'cd'.repeat(32);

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

async function quoteOnly(route, spec, params) {
  return route.quote(
    makeCandidate(spec),
    { url: spec.upstreamBaseUrl, method: spec.httpMethod, rawInput: JSON.stringify(params) },
    {
      fetchImpl: async () => {
        throw new Error('quote must not fetch');
      }
    }
  );
}

async function quoteAndRedeem(route, spec, params, fetchImpl) {
  const quote = await quoteOnly(route, spec, params);
  const res = await route.redeem(
    {
      redeem_url: quote.redeemUrl,
      http_method: quote.httpMethod,
      body: quote.body ?? null,
      credential: quote.paymentRequest.credential,
      headers: quote.headers ?? null,
      wrapper_params: quote.wrapperParams ?? null
    },
    { proof: `zero-cogs:${spec.slug}:${'0'.repeat(64)}` },
    { timeoutMs: 5000, fetchImpl }
  );
  const json = await res.json();
  return { quote, res, json };
}

// =========================================================================
// 1. Registration, Provider Validation & Conservative Rate Limits
// =========================================================================

describe('1. Wave 1D registration, provider validation & conservative keyless rate limits', () => {
  test('registers all 10 academic/biomedical wrappers with expected metadata and conservative rate limits', () => {
    const registry = createVendorRegistry();
    registerAcademicHealthWrappers(registry);

    const list = registry.list();
    assert.equal(list.length, 10);

    const expected = {
      'pubmed-search': {
        capability: 'fact-verification',
        provider: 'NCBI PubMed',
        bucketKey: 'eutils.ncbi.nlm.nih.gov',
        rps: 3,
        burst: 3,
        minIntervalMs: 350,
        maxWaitMs: 4000,
        maxQueueDepth: 8
      },
      'pubmed-summary': {
        capability: 'fact-verification',
        provider: 'NCBI PubMed',
        bucketKey: 'eutils.ncbi.nlm.nih.gov',
        rps: 3,
        burst: 3,
        minIntervalMs: 350,
        maxWaitMs: 4000,
        maxQueueDepth: 8
      },
      'arxiv-search': {
        capability: 'fact-verification',
        provider: 'arXiv',
        bucketKey: 'export.arxiv.org',
        rps: 1 / 3,
        burst: 1,
        minIntervalMs: 3000,
        maxWaitMs: 4000,
        maxQueueDepth: 4
      },
      'openalex-works-search': {
        capability: 'fact-verification',
        provider: 'OpenAlex',
        bucketKey: 'api.openalex.org',
        rps: 5,
        burst: 5,
        minIntervalMs: 200,
        maxWaitMs: 4000,
        maxQueueDepth: 8
      },
      'openalex-work-by-doi': {
        capability: 'fact-verification',
        provider: 'OpenAlex',
        bucketKey: 'api.openalex.org',
        rps: 5,
        burst: 5,
        minIntervalMs: 200,
        maxWaitMs: 4000,
        maxQueueDepth: 8
      },
      'crossref-doi-lookup': {
        capability: 'fact-verification',
        provider: 'Crossref',
        bucketKey: 'api.crossref.org',
        rps: 5,
        burst: 5,
        minIntervalMs: 200,
        maxWaitMs: 4000,
        maxQueueDepth: 8
      },
      'openfda-drug-events': {
        capability: 'data-api',
        provider: 'OpenFDA',
        bucketKey: 'api.fda.gov',
        rps: 0.6,
        burst: 2,
        minIntervalMs: 1500,
        maxWaitMs: 4000,
        maxQueueDepth: 8
      },
      'openfda-drug-labels': {
        capability: 'data-api',
        provider: 'OpenFDA',
        bucketKey: 'api.fda.gov',
        rps: 0.6,
        burst: 2,
        minIntervalMs: 1500,
        maxWaitMs: 4000,
        maxQueueDepth: 8
      },
      'who-gho-indicators': {
        capability: 'data-api',
        provider: 'WHO GHO',
        bucketKey: 'ghoapi.azureedge.net',
        rps: 2,
        burst: 3,
        minIntervalMs: 500,
        maxWaitMs: 4000,
        maxQueueDepth: 8
      },
      'who-gho-data': {
        capability: 'data-api',
        provider: 'WHO GHO',
        bucketKey: 'ghoapi.azureedge.net',
        rps: 2,
        burst: 3,
        minIntervalMs: 500,
        maxWaitMs: 4000,
        maxQueueDepth: 8
      }
    };

    for (const [slug, exp] of Object.entries(expected)) {
      const spec = registry.get(slug);
      assert.ok(spec, `Expected "${slug}" to be registered`);
      assert.equal(spec.capability, exp.capability);
      assert.equal(spec.provider, exp.provider);
      assert.equal(spec.cogsUsd, 0);
      assert.equal(spec.resaleTier, 'zero_cogs_public');
      assert.equal(spec.httpMethod, 'GET');
      assert.equal(spec.maxRedirects ?? 0, 0);
      assert.equal(spec.rateLimit.bucketKey, exp.bucketKey);
      assert.ok(Math.abs(spec.rateLimit.requestsPerSecond - exp.rps) < 1e-9);
      assert.equal(spec.rateLimit.burst, exp.burst);
      assert.equal(spec.rateLimit.minIntervalMs, exp.minIntervalMs);
      assert.equal(spec.rateLimit.maxWaitMs, exp.maxWaitMs);
      assert.equal(spec.rateLimit.maxQueueDepth, exp.maxQueueDepth);
    }

    assert.equal(registry.get('openfda-drug-labels').maxBytes, 8 * 1024 * 1024);
  });

  test('validateWrapperSpec allows omitted provider and rejects empty/whitespace/non-string provider', () => {
    const registry = createVendorRegistry();
    const baseSpec = {
      slug: 'provider-valid',
      name: 'Provider Valid',
      capability: 'fact-verification',
      upstreamBaseUrl: 'https://api.crossref.org',
      httpMethod: 'GET',
      paramsSchema: z.object({}),
      inputSchema: { type: 'object', properties: {} },
      priceUsd: 0.01,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      rateLimit: { requestsPerSecond: 1 },
      buildRequest: () => ({ url: 'https://api.crossref.org/works' }),
      parseResponse: (_r, text) => text
    };

    registry.register(baseSpec);
    registry.register({ ...baseSpec, slug: 'provider-explicit', provider: 'Crossref' });

    for (const badProvider of ['', '   ', 123, null, {}]) {
      assert.throws(
        () => registry.register({ ...baseSpec, slug: 'provider-bad', provider: badProvider }),
        (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR',
        `Expected provider=${JSON.stringify(badProvider)} to be rejected`
      );
    }
  });
});

// =========================================================================
// 2. Security & Input Validation Rejections
// =========================================================================

describe('2. Security & input validation rejections across Wave 1D', () => {
  test('DOI validators reject traversal, query, fragment, backslash, percent, control chars, bare dots, and >256 chars', async () => {
    const registry = createVendorRegistry();
    registerAcademicHealthWrappers(registry);
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS });

    const badDois = [
      '',
      'not-a-doi',
      '10.123/short-prefix',
      '10.1234/../../authors?filter=x#y',
      '10.1234/\\..\\..\\journals',
      '10.1234/foo//bar',
      '10.1234/foo/',
      '10.1234/./foo',
      '10.1234/foo/.',
      '10.1234/foo..bar',
      '10.1234/foo%2fbar',
      '10.1234/foo?mailto=evil',
      '10.1234/foo#section',
      '10.1234/foo bar',
      '10.1234/foo\x00bar',
      '10.1234/foo\nbar',
      `10.1234/${'a'.repeat(250)}`
    ];

    for (const slug of ['openalex-work-by-doi', 'crossref-doi-lookup']) {
      const spec = registry.get(slug);
      for (const doi of badDois) {
        await assert.rejects(
          () => quoteOnly(route, spec, { doi }),
          (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR',
          `Expected ${slug} to reject DOI ${JSON.stringify(doi)}`
        );
      }
    }
  });

  test('OData breakout, control chars, invalid WHO indicator codes, invalid PMIDs, and out-of-range limits are rejected', async () => {
    const registry = createVendorRegistry();
    registerAcademicHealthWrappers(registry);
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS });

    // who-gho-indicators: safely encodes OData breakout payload via URLSearchParams & escapes quotes
    const ghoIndSpec = registry.get('who-gho-indicators');
    const breakoutQuote = await quoteOnly(route, ghoIndSpec, {
      query: "O'Brien HIV&$top=999999#",
      limit: 5
    });
    const parsedGhoUrl = new URL(breakoutQuote.redeemUrl);
    assert.equal(parsedGhoUrl.origin, 'https://ghoapi.azureedge.net');
    assert.equal(parsedGhoUrl.pathname, '/api/Indicator');
    assert.equal(parsedGhoUrl.hash, '');
    assert.equal(parsedGhoUrl.searchParams.get('$top'), '5');
    assert.ok(parsedGhoUrl.searchParams.get('$filter').includes("o''brien hiv&$top=999999#"));
    assert.equal(parsedGhoUrl.searchParams.getAll('$top').length, 1);

    for (const bad of [
      { query: '' },
      { query: 'a'.repeat(201) },
      { query: 'HIV\x00test' },
      { query: 'HIV\ntest' },
      { query: 'HIV\x7ftest' },
      { query: 'HIV', limit: 0 },
      { query: 'HIV', limit: 101 }
    ]) {
      await assert.rejects(
        () => quoteOnly(route, ghoIndSpec, bad),
        (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR',
        `Expected who-gho-indicators to reject ${JSON.stringify(bad)}`
      );
    }

    // who-gho-data
    const ghoDataSpec = registry.get('who-gho-data');
    for (const bad of [
      { indicator_code: 'A' },
      { indicator_code: '../Indicator' },
      { indicator_code: 'WHOSIS-000001' },
      { indicator_code: 'WHOSIS/000001' },
      { indicator_code: 'A'.repeat(65) },
      { indicator_code: 'WHOSIS_000001', limit: 0 },
      { indicator_code: 'WHOSIS_000001', limit: 101 }
    ]) {
      await assert.rejects(
        () => quoteOnly(route, ghoDataSpec, bad),
        (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR',
        `Expected who-gho-data to reject ${JSON.stringify(bad)}`
      );
    }

    // pubmed-summary PMIDs
    const pmSumSpec = registry.get('pubmed-summary');
    const fiftyOneDuplicates = Array.from({ length: 51 }, () => '12345');
    for (const bad of [
      { pmids: '' },
      { pmids: [] },
      { pmids: '0' },
      { pmids: '00123' },
      { pmids: '123,,456' },
      { pmids: ',123' },
      { pmids: '123,' },
      { pmids: '123,abc' },
      { pmids: '12345678901234567' }, // 17 digits > 16
      { pmids: fiftyOneDuplicates },
      { pmids: fiftyOneDuplicates.join(',') }
    ]) {
      await assert.rejects(
        () => quoteOnly(route, pmSumSpec, bad),
        (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR',
        `Expected pubmed-summary to reject ${JSON.stringify(bad)}`
      );
    }

    // openfda-drug-events & openfda-drug-labels limits and control chars
    for (const slug of ['openfda-drug-events', 'openfda-drug-labels']) {
      const spec = registry.get(slug);
      for (const bad of [
        { query: '' },
        { query: 'a'.repeat(501) },
        { query: 'aspirin\x00' },
        { query: 'aspirin\r\n' },
        { query: 'aspirin', limit: 0 },
        { query: 'aspirin', limit: 26 }
      ]) {
        await assert.rejects(
          () => quoteOnly(route, spec, bad),
          (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR',
          `Expected ${slug} to reject ${JSON.stringify(bad)}`
        );
      }
    }

    // pubmed-search & arxiv-search
    for (const [slug, maxLimit] of [
      ['pubmed-search', 100],
      ['arxiv-search', 50]
    ]) {
      const spec = registry.get(slug);
      for (const bad of [
        { query: '' },
        { query: 'cancer\x00' },
        { query: 'cancer', limit: 0 },
        { query: 'cancer', limit: maxLimit + 1 }
      ]) {
        await assert.rejects(
          () => quoteOnly(route, spec, bad),
          (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR',
          `Expected ${slug} to reject ${JSON.stringify(bad)}`
        );
      }
    }
  });
});

// =========================================================================
// 3. NCBI_API_KEY Secret Isolation (Unit + Real SQLite pending_jobs)
// =========================================================================

describe('3. NCBI_API_KEY isolation across quote, SQLite pending_jobs, cache & redeem', () => {
  test('pubmed-search and pubmed-summary work keyless and attach NCBI_API_KEY only inside prepareFetch', async (t) => {
    const prevKey = process.env.NCBI_API_KEY;
    t.after(() => {
      if (prevKey === undefined) delete process.env.NCBI_API_KEY;
      else process.env.NCBI_API_KEY = prevKey;
    });

    const registry = createVendorRegistry();
    registerAcademicHealthWrappers(registry);
    const cache = createVendorCache();
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS, cache });

    // Keyless mode
    delete process.env.NCBI_API_KEY;
    const keylessUrls = [];
    const searchSpec = registry.get('pubmed-search');
    const keylessRes = await quoteAndRedeem(
      route,
      searchSpec,
      { query: 'crispr cas9', limit: 5 },
      async (url) => {
        keylessUrls.push(String(url));
        return new Response(
          JSON.stringify({
            esearchresult: {
              count: '2',
              retmax: '5',
              retstart: '0',
              querytranslation: 'crispr[All Fields] AND cas9[All Fields]',
              idlist: ['38000001', '38000002']
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
    );
    assert.equal(new URL(keylessUrls[0]).searchParams.get('api_key'), null);
    assert.equal(keylessRes.json.total, 2);
    assert.deepEqual(keylessRes.json.pmids, ['38000001', '38000002']);

    // With synthetic NCBI_API_KEY set
    const syntheticKey = 'test-ncbi-api-key-placeholder';
    process.env.NCBI_API_KEY = syntheticKey;

    const sumSpec = registry.get('pubmed-summary');
    const fetchedUrls = [];
    const sumRes = await quoteAndRedeem(
      route,
      sumSpec,
      { pmids: ['38000001', '999999999', '38000001'] },
      async (url) => {
        fetchedUrls.push(String(url));
        return new Response(
          JSON.stringify({
            result: {
              uids: ['38000001', '999999999'],
              '38000001': {
                uid: '38000001',
                title: 'CRISPR gene editing advances.',
                source: 'Nature',
                fulljournalname: 'Nature',
                pubdate: '2024 Jan',
                authors: [{ name: 'Doudna JA' }],
                articleids: [
                  { idtype: 'pubmed', value: '38000001' },
                  { idtype: 'doi', value: '10.1038/s41586-024-00001-1' },
                  { idtype: 'pmc', value: 'PMC1234567' }
                ],
                pubtype: ['Journal Article']
              },
              '999999999': {
                uid: '999999999',
                error: 'cannot get document summary'
              }
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
    );

    // Deduplicated to 2 unique PMIDs in redeemUrl
    assert.equal(new URL(sumRes.quote.redeemUrl).searchParams.get('id'), '38000001,999999999');
    assert.equal(sumRes.quote.redeemUrl.includes(syntheticKey), false);
    assert.equal(sumRes.quote.paymentRequest.raw.includes(syntheticKey), false);
    assert.equal(JSON.stringify(sumRes.quote).includes(syntheticKey), false);
    assert.equal(JSON.stringify(sumRes.json).includes(syntheticKey), false);
    assert.equal(new URL(fetchedUrls[0]).searchParams.get('api_key'), syntheticKey);

    // Cleanly separates per-PMID error from valid article summary
    assert.equal(sumRes.json.count, 1);
    assert.equal(sumRes.json.error_count, 1);
    assert.equal(sumRes.json.articles[0].pmid, '38000001');
    assert.equal(sumRes.json.articles[0].doi, '10.1038/s41586-024-00001-1');
    assert.equal(sumRes.json.articles[0].pmc_id, 'PMC1234567');
    assert.deepEqual(sumRes.json.articles[0].authors, ['Doudna JA']);
    assert.deepEqual(sumRes.json.errors, [
      { pmid: '999999999', error: 'cannot get document summary' }
    ]);
  });

  test('real SQLite openRouterDb() + createRouterApp() persists pending_jobs without ever storing NCBI_API_KEY', async (t) => {
    const prevKey = process.env.NCBI_API_KEY;
    const syntheticKey = 'test-ncbi-sqlite-secret-placeholder';
    process.env.NCBI_API_KEY = syntheticKey;
    t.after(() => {
      if (prevKey === undefined) delete process.env.NCBI_API_KEY;
      else process.env.NCBI_API_KEY = prevKey;
    });

    const vendorRegistry = createVendorRegistry();
    registerAcademicHealthWrappers(vendorRegistry);

    const seenUpstreamUrls = [];
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/fact-verification/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'pubmed-search',
                name: 'PubMed Literature Search',
                url: 'https://eutils.ncbi.nlm.nih.gov',
                protocol: 'L402',
                rails: ['reseller'],
                capabilities: ['fact-verification'],
                supply_tier: 'tier1_curated',
                resale_tier: 'zero_cogs_public',
                wrapper_slug: 'pubmed-search',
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
      if (u.startsWith('https://eutils.ncbi.nlm.nih.gov/')) {
        seenUpstreamUrls.push(u);
        return new Response(
          JSON.stringify({
            esearchresult: {
              count: '1',
              retmax: '5',
              retstart: '0',
              querytranslation: 'mrna[All Fields]',
              idlist: ['37000001']
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      throw new Error(`unexpected URL: ${u}`);
    };

    const cfg = loadConfig({
      ROUTER_DATA_DIR: mkdtempSync(join(tmpdir(), 'router-wave1d-ncbi-')),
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
      refId: 'seed:wave1d-ncbi'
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
      input: JSON.stringify({ query: 'mrna vaccine', limit: 5 }),
      max_price_usd: 1.0
    };
    const cold = await callInvoke(baseUrl, args);
    assert.equal(cold.result.resultType, 'input_required');

    // Inspect real SQLite pending_jobs table directly
    const pendingRows = routerDb.prepare('SELECT * FROM pending_jobs').all();
    assert.equal(pendingRows.length, 1);
    const pendingDump = JSON.stringify(pendingRows);
    assert.equal(pendingDump.includes(syntheticKey), false, 'NCBI_API_KEY must NEVER appear in SQLite pending_jobs');
    assert.equal(pendingRows[0].wrapped_url.includes('api_key'), false);

    // Complete consent -> redeem
    const done = await callInvoke(baseUrl, args, {
      inputResponses: { consent: { action: 'accept', content: { approve: true } } },
      requestState: cold.result.requestState
    });
    assert.ok(!done.result.isError, JSON.stringify(done.result).slice(0, 400));
    const responseText = done.result.content[0].text;
    assert.equal(responseText.includes(syntheticKey), false, 'NCBI_API_KEY must NEVER appear in response');
    const body = JSON.parse(responseText);
    assert.deepEqual(body.pmids, ['37000001']);

    assert.equal(seenUpstreamUrls.length, 1);
    assert.equal(new URL(seenUpstreamUrls[0]).searchParams.get('api_key'), syntheticKey);
  });
});

// =========================================================================
// 4. arXiv Atom XML Parser (O(n), Entities, CDATA, Reordered Links, Errors)
// =========================================================================

describe('4. arXiv Atom XML parser & error detection', () => {
  test('isolates feed metadata, parses reordered links, single-pass decodes entities & CDATA, rejects HTTP-200 errors, and runs linearly on 50KB unclosed <entry', async () => {
    const registry = createVendorRegistry();
    registerAcademicHealthWrappers(registry);
    const cache = createVendorCache();
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS, cache });
    const spec = registry.get('arxiv-search');

    const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <title>ArXiv Query: search_query=all:attention</title>
  <id>http://arxiv.org/api/feed-id</id>
  <updated>2024-06-01T00:00:00Z</updated>
  <opensearch:totalResults>42</opensearch:totalResults>
  <opensearch:startIndex>0</opensearch:startIndex>
  <opensearch:itemsPerPage>2</opensearch:itemsPerPage>
  <entry>
    <id>http://arxiv.org/abs/1706.03762v7</id>
    <updated>2023-08-02T00:41:18Z</updated>
    <published>2017-06-12T17:57:34Z</published>
    <title>Attention Is All You Need &amp;lt;Transformer&amp;gt; &#x03B1;&#8212;Test</title>
    <summary><![CDATA[Summary with literal &amp;lt;tags&amp;gt; and <raw> brackets.]]></summary>
    <author><name>Ashish Vaswani</name></author>
    <author><name>Noam Shazeer</name></author>
    <link href="https://arxiv.org/abs/1706.03762v7" rel="alternate" type="text/html"/>
    <link title="pdf" href="https://arxiv.org/pdf/1706.03762v7" rel="related" type="application/pdf"/>
    <arxiv:primary_category term="cs.CL" scheme="http://arxiv.org/schemas/atom"/>
    <category term="cs.CL" scheme="http://arxiv.org/schemas/atom"/>
    <category term="cs.LG" scheme="http://arxiv.org/schemas/atom"/>
    <arxiv:doi>10.48550/arXiv.1706.03762</arxiv:doi>
  </entry>
  <entry>
    <id>https://arxiv.org/abs/2401.00001v1</id>
    <title>&quot;Quotes&quot; &amp; &apos;Apostrophes&apos;</title>
    <summary>Second paper summary.</summary>
    <author><name>Jane Doe</name></author>
    <link rel="related" type="application/pdf" href="https://arxiv.org/pdf/2401.00001v1"/>
    <link type="text/html" rel="alternate" href="https://arxiv.org/abs/2401.00001v1"/>
    <category term="cs.AI"/>
  </entry>
</feed>`;

    const { json } = await quoteAndRedeem(
      route,
      spec,
      { query: 'all:attention', limit: 2 },
      async () => new Response(atomXml, { status: 200, headers: { 'content-type': 'application/atom+xml' } })
    );

    assert.equal(json.total, 42);
    assert.equal(json.offset, 0);
    assert.equal(json.returned, 2);
    assert.equal(json.papers.length, 2);

    const p0 = json.papers[0];
    assert.equal(p0.id, 'http://arxiv.org/abs/1706.03762v7');
    assert.equal(p0.arxiv_id, '1706.03762v7');
    // Single-pass entity decoding: &amp;lt; MUST become &lt;, NOT <
    assert.equal(p0.title, 'Attention Is All You Need &lt;Transformer&gt; \u03b1\u2014Test');
    // CDATA unwrapped verbatim without double-decoding
    assert.equal(p0.summary, 'Summary with literal &amp;lt;tags&amp;gt; and <raw> brackets.');
    assert.deepEqual(p0.authors, ['Ashish Vaswani', 'Noam Shazeer']);
    assert.equal(p0.pdf_url, 'https://arxiv.org/pdf/1706.03762v7');
    assert.equal(p0.url, 'https://arxiv.org/abs/1706.03762v7');
    assert.equal(p0.primary_category, 'cs.CL');
    assert.deepEqual(p0.categories, ['cs.CL', 'cs.LG']);
    assert.equal(p0.doi, '10.48550/arXiv.1706.03762');

    const p1 = json.papers[1];
    assert.equal(p1.title, '"Quotes" & \'Apostrophes\'');
    assert.equal(p1.pdf_url, 'https://arxiv.org/pdf/2401.00001v1');
    assert.equal(p1.url, 'https://arxiv.org/abs/2401.00001v1');

    // HTTP-200 arXiv error entry MUST throw UPSTREAM_HTTP_ERROR and NOT cache
    const entriesBeforeError = cache.stats().entries;
    for (const errPrefix of ['http://arxiv.org/api/errors#', 'https://arxiv.org/api/errors#']) {
      const errorFeed = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>${errPrefix}incorrect_id_format_for_bad</id>
    <title>Error</title>
    <summary>incorrect id format for bad</summary>
  </entry>
</feed>`;
      await assert.rejects(
        () =>
          quoteAndRedeem(
            route,
            spec,
            { query: `err:${errPrefix}` },
            async () => new Response(errorFeed, { status: 200 })
          ),
        (err) => err instanceof VendorError && err.code === 'UPSTREAM_HTTP_ERROR'
      );
    }
    assert.equal(cache.stats().entries, entriesBeforeError, 'arXiv error entries must NEVER be cached');

    // Adversarial 50KB unclosed <entry payload must complete in linear time (<200ms)
    const adversarialXml = `<feed>${'<entry><title>unclosed '.repeat(2200)}</feed>`;
    assert.ok(adversarialXml.length >= 50_000);
    const t0 = performance.now();
    const advResult = spec.parseResponse(
      { status: 200, headers: new Headers(), url: 'https://export.arxiv.org/api/query' },
      adversarialXml,
      { query: 'adv', limit: 10, offset: 0 }
    );
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 200, `Expected linear-time parse (<200ms), took ${elapsedMs}ms`);
    assert.deepEqual(advResult.papers, []);
  });
});

// =========================================================================
// 5. OpenFDA, OpenAlex, Crossref & WHO GHO Normalization + 404 Handling
// =========================================================================

describe('5. OpenFDA, OpenAlex, Crossref & WHO GHO normalization and 404 handling', () => {
  test('openfda-drug-events and openfda-drug-labels handle 404 NOT_FOUND (uncached), non-NOT_FOUND 404 errors, and SPL truncation', async () => {
    const registry = createVendorRegistry();
    registerAcademicHealthWrappers(registry);
    const cache = createVendorCache();
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS, cache });

    const eventsSpec = registry.get('openfda-drug-events');
    const labelsSpec = registry.get('openfda-drug-labels');

    // 404 NOT_FOUND (case-insensitive) -> empty results, NOT cached
    const nfRes = await quoteAndRedeem(
      route,
      eventsSpec,
      { query: 'patient.drug.medicinalproduct:"NONEXISTENTDRUG"', limit: 5 },
      async () =>
        new Response(
          JSON.stringify({ error: { code: 'not_found', message: 'No matches found!' } }),
          { status: 404, headers: { 'content-type': 'application/json' } }
        )
    );
    assert.deepEqual(nfRes.json, { total: 0, returned: 0, results: [] });
    assert.equal(cache.stats().entries, 0, '404 NOT_FOUND must NOT be cached');

    // Unexpected 404 payload -> throws UPSTREAM_HTTP_ERROR status 404
    await assert.rejects(
      () =>
        quoteAndRedeem(
          route,
          eventsSpec,
          { query: 'aspirin', limit: 5 },
          async () => new Response('<html>404 Gateway</html>', { status: 404 })
        ),
      (err) => err instanceof VendorError && err.code === 'UPSTREAM_HTTP_ERROR' && err.status === 404
    );
    await assert.rejects(
      () =>
        quoteAndRedeem(
          route,
          labelsSpec,
          { query: 'aspirin', limit: 5 },
          async () =>
            new Response(JSON.stringify({ error: { code: 'SERVER_ERROR' } }), { status: 404 })
        ),
      (err) => err instanceof VendorError && err.code === 'UPSTREAM_HTTP_ERROR' && err.status === 404
    );

    // 200 openfda-drug-events normalization
    const evRes = await quoteAndRedeem(
      route,
      eventsSpec,
      { query: 'patient.drug.medicinalproduct:"ASPIRIN"', limit: 1 },
      async () =>
        new Response(
          JSON.stringify({
            meta: { results: { total: 1200, skip: 0, limit: 1 } },
            results: [
              {
                safetyreportid: '10003300',
                receivedate: '20240115',
                serious: '1',
                seriousnessdeath: '0',
                occurcountry: 'US',
                patient: {
                  patientsex: '2',
                  reaction: [{ reactionmeddrapt: 'Headache' }, { reactionmeddrapt: 'Nausea' }],
                  drug: [
                    {
                      medicinalproduct: 'ASPIRIN',
                      drugcharacterization: '1',
                      openfda: { brand_name: ['BAYER ASPIRIN'], generic_name: ['ASPIRIN'] }
                    }
                  ]
                }
              }
            ]
          }),
          { status: 200 }
        )
    );
    assert.equal(evRes.json.total, 1200);
    assert.equal(evRes.json.returned, 1);
    assert.deepEqual(evRes.json.results[0].reactions, ['Headache', 'Nausea']);
    assert.equal(evRes.json.results[0].drugs[0].medicinalproduct, 'ASPIRIN');

    // 200 openfda-drug-labels projects & truncates large SPL narrative fields
    const hugeNarrative = 'WARNING TEXT '.repeat(4000); // > 50KB
    const lblRes = await quoteAndRedeem(
      route,
      labelsSpec,
      { query: 'openfda.brand_name:"ADVIL"', limit: 1 },
      async () =>
        new Response(
          JSON.stringify({
            meta: { results: { total: 3 } },
            results: [
              {
                id: 'lbl-1',
                set_id: 'set-1',
                effective_time: '20240201',
                openfda: {
                  brand_name: ['ADVIL'],
                  generic_name: ['IBUPROFEN'],
                  manufacturer_name: ['Haleon'],
                  product_type: ['HUMAN OTC DRUG'],
                  route: ['ORAL']
                },
                indications_and_usage: [hugeNarrative],
                warnings: [hugeNarrative],
                adverse_reactions: [hugeNarrative],
                boxed_warning: ['Short box warning']
              }
            ]
          }),
          { status: 200 }
        )
    );
    assert.equal(lblRes.json.total, 3);
    assert.equal(lblRes.json.returned, 1);
    const label = lblRes.json.results[0];
    assert.deepEqual(label.brand_names, ['ADVIL']);
    assert.ok(label.indications_and_usage.length <= 1000, 'indications_and_usage must be truncated');
    assert.ok(label.warnings.length <= 1000, 'warnings must be truncated');
    assert.ok(label.adverse_reactions.length <= 1000, 'adverse_reactions must be truncated');
    assert.equal(label.boxed_warning, 'Short box warning');
  });

  test('OpenAlex passes compact select= & mailto=, normalizes works, and returns uncached { found: false } on 404', async () => {
    const registry = createVendorRegistry();
    registerAcademicHealthWrappers(registry);
    const cache = createVendorCache();
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS, cache });

    const expectedSelect =
      'id,doi,title,publication_year,publication_date,cited_by_count,authorships,open_access,primary_location,type';

    // openalex-works-search
    const searchSpec = registry.get('openalex-works-search');
    const searchRes = await quoteAndRedeem(
      route,
      searchSpec,
      { query: 'transformer attention', limit: 5 },
      async (url) => {
        const u = new URL(String(url));
        assert.equal(u.searchParams.get('select'), expectedSelect);
        assert.equal(u.searchParams.get('mailto'), 'hello@402index.io');
        return new Response(
          JSON.stringify({
            meta: { count: 100, page: 1, per_page: 5 },
            results: [
              {
                id: 'https://openalex.org/W2626778328',
                doi: 'https://doi.org/10.48550/arxiv.1706.03762',
                title: 'Attention Is All You Need',
                type: 'preprint',
                publication_year: 2017,
                publication_date: '2017-06-12',
                cited_by_count: 120000,
                authorships: [{ author: { display_name: 'Ashish Vaswani' } }],
                open_access: { is_oa: true, oa_status: 'green', oa_url: 'https://arxiv.org/pdf/1706.03762' },
                primary_location: {
                  landing_page_url: 'https://arxiv.org/abs/1706.03762',
                  pdf_url: 'https://arxiv.org/pdf/1706.03762',
                  source: { display_name: 'arXiv' }
                }
              }
            ]
          }),
          { status: 200 }
        );
      }
    );
    assert.equal(searchRes.json.total, 100);
    assert.equal(searchRes.json.works[0].title, 'Attention Is All You Need');
    assert.deepEqual(searchRes.json.works[0].authors, ['Ashish Vaswani']);
    assert.equal(searchRes.json.works[0].venue, 'arXiv');

    // openalex-work-by-doi (multi-segment DOI encoding + 404 uncached)
    const doiSpec = registry.get('openalex-work-by-doi');
    const doiQuote = await quoteOnly(route, doiSpec, { doi: '10.1038/nature/12373' });
    const parsedDoiUrl = new URL(doiQuote.redeemUrl);
    assert.equal(parsedDoiUrl.origin, 'https://api.openalex.org');
    assert.equal(parsedDoiUrl.pathname, '/works/https://doi.org/10.1038/nature/12373');
    assert.equal(parsedDoiUrl.searchParams.get('select'), expectedSelect);
    assert.equal(parsedDoiUrl.searchParams.get('mailto'), 'hello@402index.io');

    const entriesBefore = cache.stats().entries;
    const notFoundRes = await quoteAndRedeem(
      route,
      doiSpec,
      { doi: '10.1038/does-not-exist' },
      async () => new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 })
    );
    assert.deepEqual(notFoundRes.json, {
      found: false,
      doi: '10.1038/does-not-exist',
      status_code: 404
    });
    assert.equal(cache.stats().entries, entriesBefore, 'OpenAlex 404 must NOT be cached');
  });

  test('crossref-doi-lookup encodes full DOI, handles institutional authors / empty title / partial date-parts, and 404', async () => {
    const registry = createVendorRegistry();
    registerAcademicHealthWrappers(registry);
    const cache = createVendorCache();
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS, cache });
    const spec = registry.get('crossref-doi-lookup');

    const okRes = await quoteAndRedeem(
      route,
      spec,
      { doi: '10.1056/NEJMoa2034577' },
      async (url) => {
        const u = new URL(String(url));
        assert.equal(u.origin, 'https://api.crossref.org');
        assert.equal(u.pathname, '/works/10.1056%2FNEJMoa2034577');
        assert.equal(u.searchParams.get('mailto'), 'hello@402index.io');
        return new Response(
          JSON.stringify({
            status: 'ok',
            message: {
              DOI: '10.1056/NEJMoa2034577',
              title: [],
              type: 'journal-article',
              publisher: 'NEJM',
              'container-title': ['New England Journal of Medicine'],
              author: [
                { name: 'WHO Solidarity Trial Consortium' },
                { given: 'Fernando', family: 'Polack', ORCID: 'https://orcid.org/0000-0001-0000-0000' }
              ],
              issued: { 'date-parts': [[2020, 12]] },
              'is-referenced-by-count': 5000,
              'reference-count': 30
            }
          }),
          { status: 200 }
        );
      }
    );

    assert.equal(okRes.json.found, true);
    assert.equal(okRes.json.title, null);
    assert.equal(okRes.json.issued_date, '2020-12');
    assert.equal(okRes.json.published_year, 2020);
    assert.equal(okRes.json.authors.length, 2);
    assert.equal(okRes.json.authors[0].name, 'WHO Solidarity Trial Consortium');
    assert.equal(okRes.json.authors[0].is_organization, true);
    assert.equal(okRes.json.authors[1].name, 'Fernando Polack');
    assert.equal(okRes.json.authors[1].is_organization, false);

    // Partial/null date-parts must not throw
    const nullDateRes = await quoteAndRedeem(
      route,
      spec,
      { doi: '10.1000/null-date' },
      async () =>
        new Response(
          JSON.stringify({
            message: {
              DOI: '10.1000/null-date',
              title: ['Null Date Paper'],
              issued: { 'date-parts': [[null]] }
            }
          }),
          { status: 200 }
        )
    );
    assert.equal(nullDateRes.json.issued_date, null);
    assert.equal(nullDateRes.json.published_year, null);

    // 404 returns { found: false, doi, status_code: 404 } and is NOT cached
    const entriesBefore = cache.stats().entries;
    const nfRes = await quoteAndRedeem(
      route,
      spec,
      { doi: '10.1000/missing-doi' },
      async () => new Response('Resource not found.', { status: 404 })
    );
    assert.deepEqual(nfRes.json, {
      found: false,
      doi: '10.1000/missing-doi',
      status_code: 404
    });
    assert.equal(cache.stats().entries, entriesBefore);
  });

  test('WHO GHO normalizes nullable fields without throwing and returns uncached { found: false } on 404', async () => {
    const registry = createVendorRegistry();
    registerAcademicHealthWrappers(registry);
    const cache = createVendorCache();
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS, cache });

    const indSpec = registry.get('who-gho-indicators');
    const indRes = await quoteAndRedeem(
      route,
      indSpec,
      { query: 'life expectancy', limit: 5 },
      async () =>
        new Response(
          JSON.stringify({
            value: [
              { IndicatorCode: 'WHOSIS_000001', IndicatorName: 'Life expectancy at birth (years)', Language: 'EN' }
            ]
          }),
          { status: 200 }
        )
    );
    assert.equal(indRes.json.count, 1);
    assert.equal(indRes.json.indicators[0].code, 'WHOSIS_000001');

    const dataSpec = registry.get('who-gho-data');
    const dataRes = await quoteAndRedeem(
      route,
      dataSpec,
      { indicator_code: 'WHOSIS_000001', country: 'usa', year: 2021, limit: 10 },
      async (url) => {
        const u = new URL(String(url));
        assert.equal(u.pathname, '/api/WHOSIS_000001');
        assert.equal(u.searchParams.get('$filter'), "SpatialDim eq 'USA' and TimeDim eq 2021");
        assert.equal(u.searchParams.get('$top'), '10');
        return new Response(
          JSON.stringify({
            value: [
              {
                Id: 101,
                IndicatorCode: 'WHOSIS_000001',
                SpatialDimType: 'COUNTRY',
                SpatialDim: 'USA',
                TimeDimType: 'YEAR',
                TimeDim: 2021,
                Dim1Type: 'SEX',
                Dim1: 'SEX_BTSX',
                Dim2Type: null,
                Dim2: null,
                NumericValue: 76.4,
                Value: '76.4',
                Low: 76.1,
                High: 76.7
              },
              {
                Id: 102,
                IndicatorCode: 'WHOSIS_000001',
                SpatialDimType: null,
                SpatialDim: null,
                TimeDimType: null,
                TimeDim: null,
                Dim1Type: null,
                Dim1: null,
                NumericValue: null,
                Value: null,
                Low: null,
                High: null
              }
            ]
          }),
          { status: 200 }
        );
      }
    );
    assert.equal(dataRes.json.found, true);
    assert.equal(dataRes.json.count, 2);
    assert.equal(dataRes.json.observations[0].numeric_value, 76.4);
    assert.equal(dataRes.json.observations[0].spatial_dim, 'USA');
    assert.equal(dataRes.json.observations[1].numeric_value, null);
    assert.equal(dataRes.json.observations[1].spatial_dim, null);
    assert.equal(dataRes.json.observations[1].time_dim, null);

    // 404 returns { found: false, indicator_code, status_code: 404 } and is NOT cached
    const entriesBefore = cache.stats().entries;
    const nfRes = await quoteAndRedeem(
      route,
      dataSpec,
      { indicator_code: 'NO_SUCH_IND' },
      async () => new Response('Not Found', { status: 404 })
    );
    assert.deepEqual(nfRes.json, {
      found: false,
      indicator_code: 'NO_SUCH_IND',
      status_code: 404
    });
    assert.equal(cache.stats().entries, entriesBefore);
  });
});
