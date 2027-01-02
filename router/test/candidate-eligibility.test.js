import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import * as dbMod from '../dist/db.js';
import * as quoteMod from '../dist/quote.js';
import { loadConfig } from '../dist/config.js';
import { createRouterApp } from '../dist/index.js';
import { issueVerificationKey } from '../dist/auth.js';
import { planCanonicalRoute } from '../dist/routes/canonical-routes.js';
import { createDefaultZeroCogsRegistry } from '../dist/vendors/zero-cogs/index.js';
import { computeSpreadPriceMicros } from '../dist/billing/pricing.js';
import { createBillingLedger } from '../dist/billing/ledger.js';
import { createLedger } from '../dist/ledger.js';
import { createCredentials } from '../dist/credentials.js';
import { createAdapterRegistry } from '../dist/settlement/index.js';
import { createZeroCogsSettlement } from '../dist/settlement/zero-cogs.js';
import { buildRoutes } from '../dist/routes/index.js';
import { SqliteSpendCapStore } from '../dist/spend-caps.js';

const STATE_KEY = '63'.repeat(32);
const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];
const MIN = 60 * 1000;

function jsonRes(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...extraHeaders }
  });
}

function makeX402Header(amountMicros = 10_000) {
  const payload = {
    x402Version: 2,
    accepts: [
      {
        scheme: 'exact',
        network: 'eip155:8453',
        asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        amount: String(amountMicros),
        payTo: '0x1111111111111111111111111111111111111111',
        maxTimeoutSeconds: 60
      }
    ]
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

function makeCatalogRow(overrides = {}) {
  const protocol = 'protocol' in overrides ? overrides.protocol : 'x402';
  const rails = 'rails' in overrides ? overrides.rails : protocol ? [protocol] : undefined;
  return {
    id: overrides.id ?? 'svc-1',
    name: overrides.name ?? 'Service',
    url: overrides.url ?? 'https://api.example.com/v1',
    protocol,
    ...(rails !== undefined ? { rails } : {}),
    capabilities: overrides.capabilities ?? ['web-search'],
    supply_tier: overrides.supply_tier ?? 'tier1_curated',
    resale_tier: overrides.resale_tier ?? 'open_x402',
    privacy_tier: 'privacy_tier' in overrides ? overrides.privacy_tier : 'green',
    health_status: overrides.health_status ?? 'healthy',
    http_method: overrides.http_method ?? 'POST',
    price_usd: 'price_usd' in overrides ? overrides.price_usd : 0.01,
    price_sats: 'price_sats' in overrides ? overrides.price_sats : null,
    payment_network: 'payment_network' in overrides ? overrides.payment_network : 'Base',
    payment_asset: 'payment_asset' in overrides ? overrides.payment_asset : 'USDC',
    mpp_intent: 'mpp_intent' in overrides ? overrides.mpp_intent : null,
    lnget_compatible: 'lnget_compatible' in overrides ? overrides.lnget_compatible : true,
    delivery_verified: 'delivery_verified' in overrides ? overrides.delivery_verified : true,
    authority_score: overrides.authority_score ?? 0.8,
    input_schema: 'input_schema' in overrides ? overrides.input_schema : null,
    fallbacks: overrides.fallbacks ?? []
  };
}

let rpcSeq = 1;
async function callMcpTool(baseUrl, token, name, args) {
  rpcSeq += 1;
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
      'mcp-method': 'tools/call',
      'mcp-name': name
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: rpcSeq,
      method: 'tools/call',
      params: {
        name,
        arguments: args,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {}, url: {} } },
          'io.modelcontextprotocol/clientInfo': { name: 'eligibility-test-agent', version: '1.0.0' }
        }
      }
    })
  });
  const ctype = res.headers.get('content-type') ?? '';
  if (ctype.includes('text/event-stream')) {
    const text = await res.text();
    const dataLines = text.split('\n').filter((l) => l.startsWith('data:'));
    return JSON.parse(dataLines[dataLines.length - 1].slice(5));
  }
  return res.json();
}

function makePlanDeps(t, { fetchImpl, nowMs }) {
  const dir = mkdtempSync(join(tmpdir(), 'elig-plan-'));
  const routerDb = dbMod.openRouterDb(dir);
  t.after(() => {
    if (routerDb.open) routerDb.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const config = loadConfig({
    ROUTER_STATE_KEY: STATE_KEY,
    ROUTER_DATA_DIR: dir,
    ROUTER_AUTH_MODE: 'required',
    SETTLEMENT_ADAPTER: 'mock'
  });
  const registry = createAdapterRegistry();
  registry.register({
    name: 'mock-x402',
    rails: ['x402', 'l402', 'mpp'],
    movesRealFunds: true,
    minSats: 1,
    canSettle: () => true,
    pay: async () => ({ proof: 'mock-proof', paidSats: 0, feeSats: 0 })
  });
  registry.register(createZeroCogsSettlement());
  const deps = {
    config,
    routerDb,
    registry,
    routes: buildRoutes(['direct-x402', 'direct-mpp', 'direct-l402'], { resolveDns: PUBLIC_DNS }),
    ledger: createLedger(routerDb),
    creds: createCredentials(routerDb),
    billingLedger: createBillingLedger(routerDb),
    spendCapStore: new SqliteSpendCapStore(routerDb),
    fetchImpl,
    resolveDns: PUBLIC_DNS,
    btcUsd: async () => 100_000,
    nowMs: () => nowMs
  };
  return { deps, config, routerDb, vendorRegistry: createDefaultZeroCogsRegistry() };
}

async function startTestRouter(t, { fetchImpl, nowMsRef, vendorRegistry } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'elig-app-'));
  const cfg = loadConfig({
    ROUTER_STATE_KEY: STATE_KEY,
    ROUTER_DATA_DIR: dataDir,
    ROUTER_AUTH_MODE: 'required',
    SETTLEMENT_ADAPTER: 'mock'
  });
  const router = createRouterApp(cfg, {
    fetchImpl,
    resolveDns: PUBLIC_DNS,
    btcUsd: async () => 100_000,
    ...(nowMsRef ? { nowMs: () => nowMsRef.value } : {}),
    ...(vendorRegistry ? { vendorRegistry } : {})
  });
  const server = await new Promise((resolve) => {
    const s = router.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((r) => server.close(r));
    await router.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return { ...router, cfg, baseUrl };
}

function seedAccountAndKey(router, { accountId = 'acct_' + '36'.repeat(16), paidMicros = 5_000_000, nowMs = Date.now(), keyOpts = {} } = {}) {
  router.routerDb
    .prepare(
      `INSERT INTO accounts (account_id, account_token_hash, created_at_ms, updated_at_ms)
       VALUES (?, NULL, ?, ?)`
    )
    .run(accountId, nowMs, nowMs);
  if (paidMicros > 0) {
    router.billingLedger.creditAccount({
      accountId,
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: paidMicros,
      refId: `seed-${accountId}-${nowMs}`,
      nowMs
    });
  }
  const { vkId, token } = issueVerificationKey(router.routerDb, accountId, {
    encryptionKeyHex: router.cfg.stateKeyHex,
    ...keyOpts
  });
  return { accountId, vkId, token };
}

describe('Issue #636: Canonical route schema checks, safe URL parsing, and pre-filtering', () => {
  test('web-search excludes incompatible provider/generic/malformed-URL candidates before ranking, failover, and reserveFloorMicros', async (t) => {
    const nowMs = Date.UTC(2026, 9, 1, 12, 0, 0);
    const parallelResponses = makeCatalogRow({
      id: 'parallel-responses',
      name: 'Parallel Responses',
      url: 'https://api.parallel.ai/v1/responses',
      price_usd: 0.50,
      input_schema: { type: 'object', required: ['input'] }
    });
    const perplexityChat = makeCatalogRow({
      id: 'perplexity-chat',
      name: 'Perplexity Chat',
      url: 'https://api.perplexity.ai/chat/completions',
      price_usd: 0.60,
      input_schema: { type: 'object', required: ['messages'] }
    });
    const exaIncompatible = makeCatalogRow({
      id: 'exa-contents',
      name: 'Exa Contents',
      url: 'https://api.exa.ai/contents',
      price_usd: 0.45,
      input_schema: { type: 'object', required: ['urls'] }
    });
    const malformedBrave = makeCatalogRow({
      id: 'brave-malformed',
      name: 'Brave Broken',
      url: 'not a valid url',
      http_method: 'GET',
      price_usd: 0.70,
      input_schema: { type: 'object', required: ['q'] }
    });
    const malformedGenericGet = makeCatalogRow({
      id: 'generic-malformed',
      name: 'Generic Broken GET',
      url: '://broken-url',
      http_method: 'GET',
      price_usd: 0.75,
      input_schema: { type: 'object', required: ['q'] }
    });
    const exaSearch = makeCatalogRow({
      id: 'exa-search',
      name: 'Exa Search',
      url: 'https://api.exa.ai/search',
      price_usd: 0.02,
      input_schema: { type: 'object', required: ['query'] }
    });
    const parallelSearch = makeCatalogRow({
      id: 'parallel-search',
      name: 'Parallel Search',
      url: 'https://api.parallel.ai/v1beta/search',
      price_usd: 0.01,
      input_schema: { type: 'object', required: ['objective'] },
      fallbacks: [
        { ...parallelResponses, hops: 1, priority: 10 },
        { ...exaSearch, hops: 1, priority: 20 }
      ]
    });

    const { deps, config, vendorRegistry } = makePlanDeps(t, {
      nowMs,
      fetchImpl: async () =>
        jsonRes({
          capability: 'web-search',
          routes: [
            parallelResponses,
            perplexityChat,
            exaIncompatible,
            malformedBrave,
            malformedGenericGet,
            parallelSearch,
            exaSearch
          ]
        })
    });

    const plan = await planCanonicalRoute(
      'web-search',
      { query: 'bitcoin', num_results: 5 },
      {
        deps,
        vendorRegistry,
        routeNames: ['direct-x402', 'direct-mpp', 'direct-l402'],
        nowMs
      }
    );

    assert.equal(plan.ok, true);
    assert.deepEqual(
      plan.candidatesOverride.map((c) => c.id),
      ['parallel-search', 'exa-search'],
      'incompatible and malformed-URL candidates must be pre-filtered out of candidatesOverride'
    );
    assert.deepEqual(
      plan.candidatesOverride[0].fallbacks?.map((fb) => fb.id),
      ['exa-search'],
      'incompatible fallbacks must be stripped before attachFallbackChain'
    );

    const expectedFloor = computeSpreadPriceMicros(20_000 + 5 * 1_000, config.spreadBps);
    assert.equal(
      plan.reserveFloorMicros,
      expectedFloor,
      'reserveFloorMicros must reflect only compatible candidates ($0.02 + $0.005 Exa highlights headroom), not excluded $0.45-$0.75 rows'
    );

    const parallelReq = await plan.resolveCandidateRequest(plan.candidatesOverride[0]);
    assert.ok(parallelReq);
    assert.equal(parallelReq.method, 'POST');
    assert.deepEqual(JSON.parse(parallelReq.body), { objective: 'bitcoin', max_results: 5 });

    const exaReq = await plan.resolveCandidateRequest(plan.candidatesOverride[1]);
    assert.ok(exaReq);
    assert.equal(exaReq.method, 'POST');
    assert.deepEqual(JSON.parse(exaReq.body), {
      query: 'bitcoin',
      numResults: 5,
      contents: { highlights: { maxCharacters: 400 } }
    });

    assert.equal(
      await plan.resolveCandidateRequest({
        id: 'parallel-responses',
        name: 'Parallel Responses',
        url: 'https://api.parallel.ai/v1/responses',
        priceSats: 0,
        latencyMs: null,
        httpMethod: 'POST',
        score: 1,
        fallback: false,
        degradedRoutes: [],
        belowCatalogFloor: false,
        inputSchema: { type: 'object', required: ['input'] }
      }),
      null,
      'parallel-responses must return null directly without falling through'
    );
    assert.equal(
      await plan.resolveCandidateRequest({
        id: 'brave-malformed',
        name: 'Brave Broken',
        url: 'not a valid url',
        priceSats: 0,
        latencyMs: null,
        httpMethod: 'GET',
        score: 1,
        fallback: false,
        degradedRoutes: [],
        belowCatalogFloor: false,
        inputSchema: { type: 'object', required: ['q'] }
      }),
      null,
      'malformed Brave URL must return null rather than throwing'
    );
  });

  test('web-search Brave branch dynamically enforces freshness requirement based on request input', async (t) => {
    const nowMs = Date.UTC(2026, 9, 1, 12, 0, 0);
    const braveFreshRequired = makeCatalogRow({
      id: 'brave-fresh-only',
      name: 'Brave Fresh Search',
      url: 'https://api.search.brave.com/res/v1/web/search',
      http_method: 'GET',
      price_usd: 0.01,
      input_schema: { type: 'object', required: ['q', 'freshness'] }
    });
    const braveStandard = makeCatalogRow({
      id: 'brave-search',
      name: 'Brave Web Search',
      url: 'https://api.search.brave.com/res/v1/web/standard',
      http_method: 'GET',
      price_usd: 0.01,
      input_schema: { type: 'object', required: ['q'] }
    });

    const { deps, vendorRegistry } = makePlanDeps(t, {
      nowMs,
      fetchImpl: async () =>
        jsonRes({
          capability: 'web-search',
          routes: [braveFreshRequired, braveStandard]
        })
    });

    // Without freshness: brave-fresh-only must be skipped, brave-search retained
    const withoutFresh = await planCanonicalRoute(
      'web-search',
      { query: 'lightning network', num_results: 3 },
      { deps, vendorRegistry, routeNames: ['direct-x402'], nowMs }
    );
    assert.equal(withoutFresh.ok, true);
    assert.deepEqual(
      withoutFresh.candidatesOverride.map((c) => c.id),
      ['brave-search']
    );

    // With freshness: 'week': both retained and query params include freshness=week
    const withFresh = await planCanonicalRoute(
      'web-search',
      { query: 'lightning network', num_results: 3, freshness: 'week' },
      { deps, vendorRegistry, routeNames: ['direct-x402'], nowMs }
    );
    assert.equal(withFresh.ok, true);
    assert.deepEqual(
      withFresh.candidatesOverride.map((c) => c.id),
      ['brave-fresh-only', 'brave-search']
    );
    const req = await withFresh.resolveCandidateRequest(withFresh.candidatesOverride[0]);
    assert.ok(req);
    assert.equal(req.method, 'GET');
    const parsedUrl = new URL(req.url);
    assert.equal(parsedUrl.searchParams.get('q'), 'lightning network');
    assert.equal(parsedUrl.searchParams.get('count'), '3');
    assert.equal(parsedUrl.searchParams.get('freshness'), 'week');
  });

  test('web-scrape excludes incompatible multi-endpoint and unsupported-schema listings before scan/failover slots and preserves PRIVACY_TIER_FORBIDDEN', async (t) => {
    const nowMs = Date.UTC(2026, 9, 1, 12, 0, 0);
    const incompatibleRows = [
      makeCatalogRow({
        id: 'exa-research',
        name: 'Exa Research',
        url: 'https://api.exa.ai/research',
        capabilities: ['web-scraping'],
        price_usd: 0.40,
        input_schema: { type: 'object', required: ['instructions'] }
      }),
      makeCatalogRow({
        id: 'exa-answer-x402',
        name: 'Exa Answer x402',
        url: 'https://x402.exa.ai/answer',
        capabilities: ['web-scraping'],
        price_usd: 0.45,
        input_schema: { type: 'object', required: ['query'] }
      }),
      makeCatalogRow({
        id: 'parallel-task',
        name: 'Parallel Task',
        url: 'https://api.parallel.ai/v1/tasks/runs',
        capabilities: ['web-scraping'],
        price_usd: 0.50,
        input_schema: { type: 'object', required: ['processor'] }
      }),
      makeCatalogRow({
        id: 'tako-query',
        name: 'Tako Query',
        url: 'https://api.tako.so/query',
        capabilities: ['web-scraping'],
        price_usd: 0.55,
        input_schema: { type: 'object', required: ['query'] }
      }),
      makeCatalogRow({
        id: 'firecrawl-batch',
        name: 'Firecrawl Batch',
        url: 'https://api.firecrawl.dev/v1/batch/scrape',
        capabilities: ['web-scraping'],
        price_usd: 0.60,
        input_schema: { type: 'object', required: ['urls'] }
      }),
      makeCatalogRow({
        id: 'apify-dataset',
        name: 'Apify Dataset',
        url: 'https://api.apify.com/v2/datasets',
        capabilities: ['web-scraping'],
        price_usd: 0.65,
        input_schema: { type: 'object', required: ['datasetId'] }
      })
    ];
    const firecrawlScrape = makeCatalogRow({
      id: 'firecrawl-scrape',
      name: 'Firecrawl Scrape',
      url: 'https://api.firecrawl.dev/v1/scrape',
      capabilities: ['web-scraping'],
      price_usd: 0.01,
      input_schema: { type: 'object', required: ['url'] }
    });
    const apifyScrape = makeCatalogRow({
      id: 'apify-scrape',
      name: 'Apify Crawler',
      url: 'https://api.apify.com/v2/acts/run',
      capabilities: ['web-scraping'],
      price_usd: 0.02,
      input_schema: { type: 'object', required: ['actorId'] }
    });

    const { deps, config, vendorRegistry } = makePlanDeps(t, {
      nowMs,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes('privacy_tier=green')) {
          return jsonRes({
            capability: 'web-scraping',
            routes: [...incompatibleRows, firecrawlScrape, apifyScrape]
          });
        }
        return jsonRes({
          capability: 'web-scraping',
          routes: [...incompatibleRows, firecrawlScrape, apifyScrape]
        });
      }
    });

    const plan = await planCanonicalRoute(
      'web-scrape',
      { url: 'https://example.com', format: 'markdown' },
      { deps, vendorRegistry, routeNames: ['direct-x402'], nowMs }
    );
    assert.equal(plan.ok, true);
    assert.deepEqual(
      plan.candidatesOverride.map((c) => c.id),
      ['firecrawl-scrape', 'apify-scrape']
    );
    assert.deepEqual(
      plan.candidatesOverride[0].fallbacks?.map((fb) => fb.id),
      ['apify-scrape']
    );
    assert.equal(plan.reserveFloorMicros, computeSpreadPriceMicros(20_000, config.spreadBps));

    const fcReq = await plan.resolveCandidateRequest(plan.candidatesOverride[0]);
    assert.ok(fcReq);
    assert.deepEqual(JSON.parse(fcReq.body), { url: 'https://example.com', formats: ['markdown'] });

    const apReq = await plan.resolveCandidateRequest(plan.candidatesOverride[1]);
    assert.ok(apReq);
    assert.deepEqual(JSON.parse(apReq.body), {
      actorId: 'apify/website-content-crawler',
      input: { startUrls: [{ url: 'https://example.com' }], maxCrawlPages: 1 }
    });

    // End-to-end HTTP POST /v1/route/web-scrape reaches firecrawl-scrape despite 6 incompatible rows ahead of it
    const calledUrls = [];
    const router = await startTestRouter(t, {
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        calledUrls.push(u);
        if (u.includes('/api/v1/capabilities/web-scraping/routes')) {
          return jsonRes({
            capability: 'web-scraping',
            routes: [...incompatibleRows, firecrawlScrape, apifyScrape]
          });
        }
        if (u === 'https://api.firecrawl.dev/v1/scrape') {
          const paymentSig = init.headers?.['PAYMENT-SIGNATURE'] ?? init.headers?.['payment-signature'];
          if (!paymentSig) {
            return new Response('payment required', {
              status: 402,
              headers: { 'payment-required': makeX402Header(10_000) }
            });
          }
          return jsonRes({ data: { markdown: '# Hello Example', metadata: { title: 'Example' } } });
        }
        return jsonRes({ routes: [], services: [] });
      }
    });
    const acct = seedAccountAndKey(router, { accountId: 'acct_' + '37'.repeat(16) });
    const httpRes = await fetch(`${router.baseUrl}/v1/route/web-scrape`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${acct.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ url: 'https://example.com', format: 'markdown' })
    });
    assert.equal(httpRes.status, 200, await httpRes.clone().text());
    const body = await httpRes.json();
    assert.equal(body.ok, true);
    assert.equal(body.provider.service_id, 'firecrawl-scrape');
    assert.equal(body.data.markdown, '# Hello Example');
    assert.ok(
      !calledUrls.some((u) => u.includes('exa.ai') || u.includes('parallel.ai') || u.includes('tako.so') || u.includes('batch/scrape')),
      'must not probe any incompatible provider URL'
    );

    // Privacy tier forbidden precedence: when all fetched candidates are blocked by privacy_tier=red
    const { deps: ptDeps, vendorRegistry: ptReg } = makePlanDeps(t, {
      nowMs,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes('privacy_tier=green')) {
          return jsonRes({ capability: 'web-scraping', routes: [] });
        }
        return jsonRes({
          capability: 'web-scraping',
          routes: [
            makeCatalogRow({
              id: 'red-firecrawl',
              name: 'Firecrawl Red',
              url: 'https://api.firecrawl.dev/v1/scrape',
              capabilities: ['web-scraping'],
              privacy_tier: 'red',
              input_schema: { type: 'object', required: ['url'] }
            })
          ]
        });
      }
    });
    const ptPlan = await planCanonicalRoute(
      'web-scrape',
      { url: 'https://example.com' },
      {
        deps: ptDeps,
        vendorRegistry: ptReg,
        routeNames: ['direct-x402'],
        nowMs,
        auth: {
          principal: 'acct_' + '38'.repeat(16),
          authKind: 'vk_macaroon',
          vkId: 'vk_test',
          privacyTier: 'green',
          maxUsdPerRun: null,
          maxUsdDaily: null,
          allowedCapabilities: null,
          allowedTiers: null,
          expiresAt: null
        }
      }
    );
    assert.equal(ptPlan.ok, false);
    assert.equal(ptPlan.status, 403);
    assert.equal(ptPlan.code, 'PRIVACY_TIER_FORBIDDEN');
  });
});

describe('Issue #636: Wave-A settleability filtering on REST GET /v1/discover and MCP discover', () => {
  test('isWaveASettleableCatalogRow is exported from quote.js and classifies raw upstream rows accurately', () => {
    assert.equal(typeof quoteMod.isWaveASettleableCatalogRow, 'function');
    assert.equal(
      quoteMod.isWaveASettleableCatalogRow({ protocol: 'x402', payment_network: 'Solana', payment_asset: 'USDC' }),
      false
    );
    assert.equal(
      quoteMod.isWaveASettleableCatalogRow({ protocol: 'MPP', payment_network: 'Stripe', payment_asset: 'USD' }),
      false
    );
    assert.equal(
      quoteMod.isWaveASettleableCatalogRow({ protocol: 'MPP', payment_network: 'Tempo', payment_asset: 'OUSD' }),
      false
    );
    assert.equal(
      quoteMod.isWaveASettleableCatalogRow({
        protocol: 'MPP',
        payment_network: 'Tempo',
        payment_asset: 'USDC',
        mpp_intent: 'session'
      }),
      false
    );
    assert.equal(
      quoteMod.isWaveASettleableCatalogRow({ protocol: 'L402', payment_network: 'Lightning', payment_asset: 'BTC' }),
      true
    );
    assert.equal(
      quoteMod.isWaveASettleableCatalogRow({ protocol: 'x402', payment_network: 'Base', payment_asset: 'USDC' }),
      true
    );
    assert.equal(
      quoteMod.isWaveASettleableCatalogRow({
        protocol: 'MPP',
        payment_network: 'Tempo',
        payment_asset: 'USDC.e',
        mpp_intent: 'charge'
      }),
      true
    );
    assert.equal(
      quoteMod.isWaveASettleableCatalogRow({
        resale_tier: 'zero_cogs_public',
        protocol: 'MPP',
        payment_network: 'Stripe',
        payment_asset: 'USD'
      }),
      true
    );
    assert.equal(
      quoteMod.isWaveASettleableCatalogRow({ protocol: null, rails: undefined }),
      true,
      'unannotated rows (protocol: null, rails: undefined) must remain settleable'
    );
  });

  test('REST GET /v1/discover and MCP discover exclude Wave-A-unsettleable rows while retaining settleable, reseller, and unannotated rows', async (t) => {
    const upstreamRows = [
      // Unsettleable under Wave A
      makeCatalogRow({
        id: 'disc-solana-x402',
        name: 'Solana Search',
        protocol: 'x402',
        rails: ['x402'],
        payment_network: 'Solana',
        payment_asset: 'USDC'
      }),
      makeCatalogRow({
        id: 'disc-stripe-mpp',
        name: 'Stripe MPP Search',
        protocol: 'MPP',
        rails: ['MPP'],
        payment_network: 'Stripe',
        payment_asset: 'USD'
      }),
      makeCatalogRow({
        id: 'disc-tempo-ousd',
        name: 'Tempo OUSD Search',
        protocol: 'MPP',
        rails: ['MPP'],
        payment_network: 'Tempo',
        payment_asset: 'OUSD'
      }),
      makeCatalogRow({
        id: 'disc-tempo-session',
        name: 'Tempo Session Search',
        protocol: 'MPP',
        rails: ['MPP'],
        payment_network: 'Tempo',
        payment_asset: 'USDC',
        mpp_intent: 'session'
      }),
      // Settleable under Wave A
      makeCatalogRow({
        id: 'disc-l402',
        name: 'L402 Search',
        protocol: 'L402',
        rails: ['L402'],
        payment_network: 'Lightning',
        payment_asset: 'BTC'
      }),
      makeCatalogRow({
        id: 'disc-base-x402',
        name: 'Base x402 Search',
        protocol: 'x402',
        rails: ['x402'],
        payment_network: 'Base',
        payment_asset: 'USDC'
      }),
      makeCatalogRow({
        id: 'disc-tempo-charge',
        name: 'Tempo Charge Search',
        protocol: 'MPP',
        rails: ['MPP'],
        payment_network: 'Tempo',
        payment_asset: 'USDC.e',
        mpp_intent: 'charge'
      }),
      // Reseller row
      makeCatalogRow({
        id: 'disc-reseller',
        name: 'Reseller Search',
        protocol: 'MPP',
        rails: ['MPP'],
        payment_network: 'Stripe',
        payment_asset: 'USD',
        resale_tier: 'zero_cogs_public'
      }),
      // Unannotated row (protocol: null, rails: undefined)
      makeCatalogRow({
        id: 'disc-unannotated',
        name: 'Unannotated Search',
        protocol: null,
        rails: undefined,
        payment_network: null,
        payment_asset: null,
        mpp_intent: null
      })
    ];

    const router = await startTestRouter(t, {
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes('/api/v2/discover')) {
          return jsonRes({ candidates: upstreamRows });
        }
        return jsonRes({ routes: [], candidates: [], services: [] });
      }
    });
    const acct = seedAccountAndKey(router, { accountId: 'acct_' + '39'.repeat(16) });

    // 1. REST GET /v1/discover
    const restRes = await fetch(`${router.baseUrl}/v1/discover?capability=web-search&limit=25`, {
      headers: { Authorization: `Bearer ${acct.token}` }
    });
    assert.equal(restRes.status, 200);
    const restBody = await restRes.json();
    const restIds = restBody.services.filter((s) => s.source === 'directory').map((s) => s.id);
    assert.deepEqual(restIds, [
      'disc-l402',
      'disc-base-x402',
      'disc-tempo-charge',
      'disc-reseller',
      'disc-unannotated'
    ]);

    // 2. MCP discover
    const mcpRes = await callMcpTool(router.baseUrl, acct.token, 'discover', {
      capability: 'web-search',
      limit: 25
    });
    assert.equal(Boolean(mcpRes.result?.isError), false, JSON.stringify(mcpRes));
    const mcpBody = JSON.parse(mcpRes.result.content[0].text);
    const mcpIds = mcpBody.services.filter((s) => s.source === 'directory').map((s) => s.id);
    assert.deepEqual(mcpIds, [
      'disc-l402',
      'disc-base-x402',
      'disc-tempo-charge',
      'disc-reseller',
      'disc-unannotated'
    ]);
  });
});

describe('Issue #636: loadDegradedRoutesForService, REST $0-COGS backoff, and prepareJob wildcard route=*', () => {
  test('loadDegradedRoutesForService handles active, expired, legacy NULL expires_at, wildcard *, and default nowMs without deleting rows', (t) => {
    assert.equal(typeof dbMod.loadDegradedRoutesForService, 'function');
    const dir = mkdtempSync(join(tmpdir(), 'elig-deg-db-'));
    const db = dbMod.openRouterDb(dir);
    t.after(() => {
      if (db.open) db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const t0 = Date.UTC(2026, 9, 1, 12, 0, 0);

    // Active expires_at > now
    dbMod.recordDegradedCandidate(db, {
      serviceId: 'svc-active',
      route: 'saas-reseller',
      reason: 'upstream_502',
      nowMs: t0
    });
    assert.deepEqual(dbMod.loadDegradedRoutesForService(db, 'svc-active', t0 + 4 * MIN), ['saas-reseller']);

    // Expired expires_at <= now -> returns [] and MUST NOT delete the row
    assert.deepEqual(dbMod.loadDegradedRoutesForService(db, 'svc-active', t0 + 5 * MIN), []);
    assert.equal(
      db.prepare("SELECT COUNT(*) AS c FROM degraded_candidates WHERE service_id = 'svc-active'").get().c,
      1,
      'loadDegradedRoutesForService must not delete expired rows'
    );

    // Legacy expires_at IS NULL within and past +5 minutes
    db.prepare(
      'INSERT INTO degraded_candidates (service_id, route, reason, degraded_at, failure_count, expires_at) VALUES (?, ?, ?, ?, 1, NULL)'
    ).run('svc-legacy', 'direct-l402', 'legacy_err', dbMod.formatSqliteUtc(t0));
    assert.deepEqual(dbMod.loadDegradedRoutesForService(db, 'svc-legacy', t0 + 4 * MIN + 59_000), ['direct-l402']);
    assert.deepEqual(dbMod.loadDegradedRoutesForService(db, 'svc-legacy', t0 + 5 * MIN), []);
    assert.equal(
      db.prepare("SELECT COUNT(*) AS c FROM degraded_candidates WHERE service_id = 'svc-legacy'").get().c,
      1
    );

    // Wildcard route = '*'
    dbMod.recordDegradedCandidate(db, {
      serviceId: 'svc-wild',
      route: '*',
      reason: 'total_outage',
      nowMs: t0
    });
    assert.deepEqual(dbMod.loadDegradedRoutesForService(db, 'svc-wild', t0 + 1000), ['*']);

    // Default / non-finite nowMs uses Date.now()
    const liveNow = Date.now();
    dbMod.recordDegradedCandidate(db, {
      serviceId: 'svc-live-now',
      route: 'saas-reseller',
      reason: 'live_err',
      nowMs: liveNow
    });
    assert.deepEqual(dbMod.loadDegradedRoutesForService(db, 'svc-live-now'), ['saas-reseller']);
    assert.deepEqual(dbMod.loadDegradedRoutesForService(db, 'svc-live-now', Number.NaN), ['saas-reseller']);
  });

  test('REST POST /v1/invoke and POST /v1/quote honor saas-reseller and wildcard * degradations on direct-wrapper and capability-fallback paths, allow expired rows, and preserve caveat precedence', async (t) => {
    const nowRef = { value: Date.UTC(2026, 9, 2, 12, 0, 0) };
    let vendorFetchCount = 0;

    const router = await startTestRouter(t, {
      nowMsRef: nowRef,
      vendorRegistry: createDefaultZeroCogsRegistry(),
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes('/api/v1/capabilities/') || u.includes('/api/v2/discover') || u.includes('/api/v1/services')) {
          return jsonRes({ routes: [], candidates: [], services: [] });
        }
        if (u.startsWith('https://mempool.space/')) {
          vendorFetchCount += 1;
          return jsonRes({
            fastestFee: 12,
            halfHourFee: 10,
            hourFee: 8,
            economyFee: 5,
            minimumFee: 2
          });
        }
        if (u.startsWith('https://api.honeypot.is/')) {
          vendorFetchCount += 1;
          return jsonRes({
            token: { name: 'Token', symbol: 'TKN', decimals: 18 },
            summary: { risk: 'low', riskLevel: 1, flags: [] },
            honeypotResult: { isHoneypot: false },
            simulationResult: { buyTax: 0, sellTax: 0, transferTax: 0 }
          });
        }
        return jsonRes({}, 404);
      }
    });

    const fullAcct = seedAccountAndKey(router, {
      accountId: 'acct_' + '40'.repeat(16),
      nowMs: nowRef.value
    });
    const restrictedAcct = seedAccountAndKey(router, {
      accountId: 'acct_' + '41'.repeat(16),
      nowMs: nowRef.value,
      keyOpts: { allowedCapabilities: ['weather-geo'] }
    });

    const scenarios = [
      {
        label: 'direct-wrapper',
        serviceId: 'mempool-fees',
        body: { capability: 'mempool-fees', params: {} }
      },
      {
        label: 'capability-fallback',
        serviceId: 'honeypot-token-check',
        body: {
          capability: 'token-security',
          params: { address: '0x1111111111111111111111111111111111111111' }
        }
      }
    ];

    for (const scenario of scenarios) {
      for (const endpoint of ['/v1/quote', '/v1/invoke']) {
        // (a) Active route = 'saas-reseller' -> 503 CANDIDATE_DEGRADED, 0 vendor fetches
        router.routerDb.prepare('DELETE FROM degraded_candidates WHERE service_id = ?').run(scenario.serviceId);
        dbMod.recordDegradedCandidate(router.routerDb, {
          serviceId: scenario.serviceId,
          route: 'saas-reseller',
          reason: 'upstream_502',
          nowMs: nowRef.value
        });
        vendorFetchCount = 0;
        const resSaas = await fetch(`${router.baseUrl}${endpoint}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${fullAcct.token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(scenario.body)
        });
        assert.equal(resSaas.status, 503, `${scenario.label} ${endpoint} with saas-reseller degraded`);
        const bodySaas = await resSaas.json();
        assert.equal(bodySaas.error, 'CANDIDATE_DEGRADED');
        assert.equal(vendorFetchCount, 0, `${scenario.label} ${endpoint} must not fetch vendor while degraded`);

        // Caveat precedence check on degraded wrapper: 403 CAPABILITY_DENIED (not 503)
        if (scenario.label === 'direct-wrapper') {
          const resCaveat = await fetch(`${router.baseUrl}${endpoint}`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${restrictedAcct.token}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify(scenario.body)
          });
          assert.equal(resCaveat.status, 403, `${endpoint} must preserve caveat error precedence over degraded backoff`);
          const bodyCaveat = await resCaveat.json();
          assert.equal(bodyCaveat.error, 'CAPABILITY_DENIED');
        }

        // (b) Active wildcard route = '*' -> 503 CANDIDATE_DEGRADED, 0 vendor fetches
        router.routerDb.prepare('DELETE FROM degraded_candidates WHERE service_id = ?').run(scenario.serviceId);
        dbMod.recordDegradedCandidate(router.routerDb, {
          serviceId: scenario.serviceId,
          route: '*',
          reason: 'wildcard_outage',
          nowMs: nowRef.value
        });
        vendorFetchCount = 0;
        const resWild = await fetch(`${router.baseUrl}${endpoint}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${fullAcct.token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(scenario.body)
        });
        assert.equal(resWild.status, 503, `${scenario.label} ${endpoint} with route=* degraded`);
        const bodyWild = await resWild.json();
        assert.equal(bodyWild.error, 'CANDIDATE_DEGRADED');
        assert.equal(vendorFetchCount, 0, `${scenario.label} ${endpoint} must not fetch vendor while route=* degraded`);

        // (c) Expired degraded_candidates row -> 200 OK succeeds normally
        nowRef.value += 6 * MIN;
        vendorFetchCount = 0;
        const resExpired = await fetch(`${router.baseUrl}${endpoint}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${fullAcct.token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(scenario.body)
        });
        assert.equal(resExpired.status, 200, `${scenario.label} ${endpoint} after expiry: ${await resExpired.clone().text()}`);
        const bodyExpired = await resExpired.json();
        assert.equal(bodyExpired.ok, true);
        if (endpoint === '/v1/invoke') {
          assert.equal(bodyExpired.provider.service_id, scenario.serviceId);
          assert.equal(vendorFetchCount, 1);
        } else {
          assert.equal(bodyExpired.service_id, scenario.serviceId);
        }
      }
    }
  });
});
