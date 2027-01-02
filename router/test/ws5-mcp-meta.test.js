import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { createRouterApp, buildServer } from '../dist/index.js';
import { loadConfig } from '../dist/config.js';
import { issueToken, issueVerificationKey, revokeVerificationKey } from '../dist/auth.js';
import { verifyReceiptProof } from '../dist/receipts.js';
import { createAdapterRegistry } from '../dist/settlement/index.js';
import {
  createWholesaleResellerSettlement,
  createZeroCogsSettlement
} from '../dist/settlement/zero-cogs.js';
import { createVendorRegistry } from '../dist/vendors/registry.js';
import {
  CANONICAL_ROUTE_CATALOG,
  computeCatalogBuyerPriceUsd,
  itemNeedsBtcUsd
} from '../dist/routes/canonical-routes.js';
import { openRouterDb, recordDegradedCandidate } from '../dist/db.js';
import { createGuards } from '../dist/guards.js';
import { createLedger } from '../dist/ledger.js';
import { createCredentials } from '../dist/credentials.js';
import { buildRoutes } from '../dist/routes/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const STATE_KEY = 'ef'.repeat(32);
const MESH_SECRET = 'test-ws5-mcp-meta-mesh-secret';
const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];

function makeX402ChallengeHeader(amountMicros = 10_000) {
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

function makeTestRegistry() {
  const registry = createAdapterRegistry();
  registry.register(createZeroCogsSettlement());
  registry.register({
    name: 'mock-x402',
    minSats: 0,
    rails: ['x402'],
    networks: ['*'],
    movesRealFunds: true,
    canSettle: (req) => req.rail === 'x402',
    payInvoice: async () => {
      throw new Error('not l402');
    },
    pay: async (req) => ({
      proof: Buffer.from(JSON.stringify({ x402Version: 2, payload: { sig: '0xabc' } }), 'utf8').toString('base64'),
      proofKind: 'x402_payload',
      paidSats: 0,
      paidAmount: req.amount,
      feeSats: 0,
      durationMs: 2,
      txHash: '0x' + 'ab'.repeat(32)
    })
  });
  return registry;
}

async function startTestRouter(t, { envOverrides = {}, overrides = {} } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'ws5-mcp-meta-'));
  const cfg = loadConfig({
    ROUTER_STATE_KEY: STATE_KEY,
    ROUTER_DATA_DIR: dataDir,
    ROUTER_AUTH_MODE: 'off',
    ROUTER_INTERNAL_SECRET: MESH_SECRET,
    ROUTER_RECEIPTS_ENABLED: 'true',
    SETTLEMENT_ADAPTER: 'mock',
    ...envOverrides
  });
  const router = createRouterApp(cfg, {
    resolveDns: PUBLIC_DNS,
    btcUsd: async () => 100_000,
    ...overrides
  });
  const server = await new Promise((resolve) => {
    const s = router.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await new Promise((r) => server.close(r));
    await router.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return { ...router, cfg, port, baseUrl };
}

function seedAccountAndKey(
  router,
  {
    accountId = 'acct_' + 'aa'.repeat(16),
    paidMicros = 5_000_000,
    trialPaidMicros = 0,
    trialZeroCogsMicros = 0,
    frozenAtMs = null,
    stripeCustomerId = `cus_secret_${accountId}`,
    keyOpts = {}
  } = {}
) {
  const now = Date.now();
  router.routerDb
    .prepare(
      `INSERT INTO accounts (account_id, account_token_hash, stripe_customer_id, frozen_at_ms, created_at_ms, updated_at_ms)
       VALUES (?, NULL, ?, ?, ?, ?)`
    )
    .run(accountId, stripeCustomerId, frozenAtMs, now, now);
  if (paidMicros > 0) {
    router.billingLedger.creditAccount({
      accountId,
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: paidMicros,
      refId: `seed-paid-${accountId}-${now}`,
      nowMs: now
    });
  }
  if (trialPaidMicros > 0) {
    router.billingLedger.creditAccount({
      accountId,
      kind: 'trial_grant',
      bucket: 'paid_trial',
      amountMicros: trialPaidMicros,
      refId: `seed-trial-paid-${accountId}-${now}`,
      nowMs: now
    });
  }
  if (trialZeroCogsMicros > 0) {
    router.billingLedger.creditAccount({
      accountId,
      kind: 'trial_grant',
      bucket: 'zero_cogs_trial',
      amountMicros: trialZeroCogsMicros,
      refId: `seed-trial-zero-${accountId}-${now}`,
      nowMs: now
    });
  }
  const { vkId, token } = issueVerificationKey(router.routerDb, accountId, {
    encryptionKeyHex: router.cfg.stateKeyHex,
    ...keyOpts
  });
  return { accountId, vkId, token };
}

let rpcSeq = 1;
async function parseMcpResponse(res) {
  const ctype = res.headers.get('content-type') ?? '';
  if (ctype.includes('text/event-stream')) {
    const text = await res.text();
    const dataLines = text.split('\n').filter((l) => l.startsWith('data:'));
    return JSON.parse(dataLines[dataLines.length - 1].slice(5));
  }
  return res.json();
}

async function mcp2026ListTools(baseUrl, { token, headers = {} } = {}) {
  rpcSeq += 1;
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-method': 'tools/list',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: rpcSeq,
      method: 'tools/list',
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {}, url: {} } },
          'io.modelcontextprotocol/clientInfo': { name: 'meta-test-agent', version: '1.0.0' }
        }
      }
    })
  });
  return { status: res.status, headers: res.headers, body: await parseMcpResponse(res) };
}

async function mcp2026CallTool(baseUrl, name, args = {}, { token, headers = {}, requestState, inputResponses } = {}) {
  rpcSeq += 1;
  const params = {
    name,
    arguments: args,
    _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {}, url: {} } },
      'io.modelcontextprotocol/clientInfo': { name: 'meta-test-agent', version: '1.0.0' }
    }
  };
  if (requestState !== undefined) params.requestState = requestState;
  if (inputResponses !== undefined) params.inputResponses = inputResponses;
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-method': 'tools/call',
      'mcp-name': name,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: rpcSeq,
      method: 'tools/call',
      params
    })
  });
  return { status: res.status, headers: res.headers, body: await parseMcpResponse(res) };
}

async function mcp2025Request(baseUrl, method, params = {}, { token, headers = {} } = {}) {
  rpcSeq += 1;
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-11-25',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: rpcSeq,
      method,
      params
    })
  });
  return { status: res.status, headers: res.headers, body: await parseMcpResponse(res) };
}

describe('WS5-2 4-Tool Stateless Meta-Router MCP (/mcp)', () => {
  test('tools/list returns exactly 4 tools with exact annotations on both 2026-07-28 and 2025-11-25 wire shapes, and preserves legacy buildServer(deps)', async (t) => {
    const r2026 = await startTestRouter(t, { envOverrides: { ROUTER_LEGACY_MODE: 'reject' } });
    assert.equal(r2026.cfg.legacyMode, 'reject');

    const listed2026 = await mcp2026ListTools(r2026.baseUrl);
    assert.equal(listed2026.status, 200);
    assert.equal(listed2026.headers.get('cache-control'), 'no-store');
    const tools2026 = listed2026.body.result.tools;
    assert.equal(tools2026.length, 4);
    assert.deepEqual(
      tools2026.map((x) => x.name).sort(),
      ['account_status', 'describe_and_quote', 'discover', 'invoke']
    );

    const byName = Object.fromEntries(tools2026.map((x) => [x.name, x]));
    assert.deepEqual(byName.discover.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    });
    assert.deepEqual(byName.describe_and_quote.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    });
    assert.deepEqual(byName.invoke.annotations, {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true
    });
    assert.deepEqual(byName.account_status.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    });

    // 2025-11-25 stateless compatibility
    const r2025 = await startTestRouter(t, { envOverrides: { ROUTER_LEGACY_MODE: 'stateless' } });
    const listed2025 = await mcp2025Request(r2025.baseUrl, 'tools/list', {});
    assert.equal(listed2025.status, 200);
    assert.equal(listed2025.headers.get('cache-control'), 'no-store');
    const tools2025 = listed2025.body.result.tools;
    assert.equal(tools2025.length, 4);
    assert.deepEqual(
      tools2025.map((x) => x.name).sort(),
      ['account_status', 'describe_and_quote', 'discover', 'invoke']
    );

    // Canonical route catalog exports input_schema on every entry
    assert.equal(CANONICAL_ROUTE_CATALOG.length, 6);
    for (const entry of CANONICAL_ROUTE_CATALOG) {
      assert.ok(entry.input_schema && entry.input_schema.type === 'object', `${entry.slug} must export input_schema`);
    }

    // Legacy buildServer(deps) without vendorRegistry / saasResellerRoute / receiptStore succeeds
    const legacyDir = mkdtempSync(join(tmpdir(), 'ws5-legacy-buildserver-'));
    const legacyDb = openRouterDb(legacyDir);
    t.after(() => {
      if (legacyDb.open) legacyDb.close();
      rmSync(legacyDir, { recursive: true, force: true });
    });
    const legacyCfg = loadConfig({ ROUTER_STATE_KEY: STATE_KEY, ROUTER_DATA_DIR: legacyDir, ROUTER_AUTH_MODE: 'off' });
    const legacySrv = buildServer({
      config: legacyCfg,
      routerDb: legacyDb,
      guards: createGuards(legacyDb, { maxSatsPerJob: 2000, maxTotalSats: 20000 }),
      ledger: createLedger(legacyDb),
      credentials: createCredentials(legacyDb),
      billing: {
        authorize: async () => ({ paymentIntentId: 'pi_1', chargedUsd: 0.5 }),
        capture: async () => ({ status: 'succeeded' }),
        void: async () => ({ status: 'canceled' })
      },
      registry: makeTestRegistry(),
      routes: buildRoutes(['l402space']),
      fetchImpl: fetch,
      btcUsd: async () => 100_000
    });
    assert.ok(legacySrv);
  });

  test('discover filters curated+verified by default, excludes quarantined/template/demo, enforces caveats before slicing, surfaces canonical routes & $0-COGS wrappers, and degrades cleanly on timeout & 402/429', async (t) => {
    let upstreamMode = 'normal';
    const seenUrls = [];
    const fetchImpl = async (url, init) => {
      const u = String(url);
      seenUrls.push(u);
      if (upstreamMode === 'slow') {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        });
      }
      if (upstreamMode === '402') {
        return new Response(JSON.stringify({ error: 'payment required' }), { status: 402 });
      }
      if (upstreamMode === '429') {
        return new Response(JSON.stringify({ error: 'rate limited' }), { status: 429 });
      }
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'svc-quarantined',
                name: 'Quarantined Search',
                url: 'https://bad.example/q',
                protocol: 'x402',
                capabilities: ['web-search'],
                supply_tier: 'quarantined',
                verified: true,
                price_usd: 0.005,
                health_status: 'healthy'
              },
              {
                id: 'svc-template',
                name: 'Template Search',
                url: 'https://tpl.example/q',
                protocol: 'x402',
                capabilities: ['web-search'],
                supply_tier: 'template',
                is_template: true,
                verified: true,
                price_usd: 0.005,
                health_status: 'healthy'
              },
              {
                id: 'svc-demo',
                name: 'Demo Search',
                url: 'https://demo.example/q',
                protocol: 'x402',
                capabilities: ['web-search'],
                supply_tier: 'verified',
                is_demo: true,
                price_usd: 0.005,
                health_status: 'healthy'
              },
              {
                id: 'svc-unverified',
                name: 'Unverified Search',
                url: 'https://unv.example/q',
                protocol: 'x402',
                capabilities: ['web-search'],
                supply_tier: 'standard',
                verified: false,
                domain_verified: false,
                delivery_verified: false,
                price_usd: 0.005,
                health_status: 'healthy'
              },
              {
                id: 'svc-expensive-curated',
                name: 'Expensive Curated Search',
                url: 'https://exp.example/q',
                protocol: 'x402',
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                price_usd: 0.5,
                health_status: 'healthy'
              },
              {
                id: 'svc-verified-ok-1',
                name: 'Verified Search 1',
                url: 'https://v1.example/q',
                protocol: 'x402',
                capabilities: ['web-search'],
                supply_tier: 'verified',
                domain_verified: true,
                delivery_verified: true,
                delivery_rate: 0.98,
                latency_p50_ms: 140,
                price_usd: 0.01,
                health_status: 'healthy'
              },
              {
                id: 'svc-curated-ok-2',
                name: 'Curated Search 2',
                url: 'https://v2.example/q',
                protocol: 'MPP',
                capabilities: ['web-search'],
                supply_tier: 'curated',
                price_usd: 0.015,
                health_status: 'healthy'
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              id: 'svc-dir-verified',
              name: 'Dir Verified API',
              url: 'https://dir.example/api',
              protocol: 'x402',
              capabilities: ['data-api'],
              supply_tier: 'verified',
              verified: true,
              price_usd: 0.01,
              health_status: 'healthy'
            },
            {
              id: 'svc-dir-standard',
              name: 'Dir Standard Unverified',
              url: 'https://std.example/api',
              protocol: 'x402',
              capabilities: ['data-api'],
              supply_tier: 'standard',
              price_usd: 0.01,
              health_status: 'healthy'
            }
          ]
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    const router = await startTestRouter(t, {
      envOverrides: {
        ROUTER_AUTH_MODE: 'required',
        ROUTER_INDEX_API_BASE: 'https://catalog.test/api/v1'
      },
      overrides: { fetchImpl, mcpDiscoverTimeoutMs: 120 }
    });

    const user = seedAccountAndKey(router, {
      accountId: 'acct_' + '10'.repeat(16),
      email: 'disc@example.com',
      keyOpts: { maxUsdPerRun: 0.05 }
    });

    // 1. Default curated+verified filtering + maxUsdPerRun caveat applied BEFORE slicing to limit=2
    const r1 = await mcp2026CallTool(
      router.baseUrl,
      'discover',
      { capability: 'web-search', limit: 2 },
      { token: user.token }
    );
    assert.equal(r1.status, 200);
    assert.ok(!r1.body.result.isError, JSON.stringify(r1.body));
    const sc1 = r1.body.result.structuredContent;
    assert.equal(sc1.degraded, false);
    assert.equal(sc1.services.length, 2, 'must filter out bad/expensive rows before slicing to limit=2');
    assert.deepEqual(
      sc1.services.map((s) => s.id),
      ['svc-verified-ok-1', 'svc-curated-ok-2']
    );
    assert.ok(sc1.canonical_routes.some((cr) => cr.slug === 'web-search' && cr.input_schema?.type === 'object'));
    assert.ok(seenUrls.some((u) => u.startsWith('https://catalog.test/api/v1/capabilities/web-search/routes?limit=100')));

    // 2. include_unverified: true still excludes quarantined, template, and demo, while keeping standard
    const r2 = await mcp2026CallTool(
      router.baseUrl,
      'discover',
      { capability: 'web-search', include_unverified: true, limit: 10 },
      { token: user.token }
    );
    const ids2 = r2.body.result.structuredContent.services.map((s) => s.id);
    assert.ok(ids2.includes('svc-unverified'));
    assert.ok(!ids2.includes('svc-quarantined'));
    assert.ok(!ids2.includes('svc-template'));
    assert.ok(!ids2.includes('svc-demo'));
    assert.ok(!ids2.includes('svc-expensive-curated'), 'maxUsdPerRun=0.05 caveat must still exclude $0.50');

    // 3. No capability filter surfaces all 6 canonical routes + $0-COGS wrappers
    const rAll = await mcp2026CallTool(router.baseUrl, 'discover', { limit: 20 }, { token: user.token });
    const scAll = rAll.body.result.structuredContent;
    assert.equal(scAll.canonical_routes.length, 6);
    assert.ok(scAll.services.some((s) => s.source === 'zero-cogs'));
    assert.ok(scAll.services.some((s) => s.id === 'svc-dir-verified'));
    assert.ok(!scAll.services.some((s) => s.id === 'svc-dir-standard'));

    // 4. Timeout <1.5s degrades cleanly to canonical routes + $0-COGS wrappers
    upstreamMode = 'slow';
    const t0 = Date.now();
    const rSlow = await mcp2026CallTool(router.baseUrl, 'discover', { q: 'hyperliquid' }, { token: user.token });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1000, `discover must time out quickly, took ${elapsed}ms`);
    assert.equal(rSlow.body.result.structuredContent.degraded, true);
    assert.ok(rSlow.body.result.structuredContent.services.some((s) => s.id.startsWith('hyperliquid-')));

    // 5. HTTP 402 and 429 degrade cleanly
    for (const mode of ['402', '429']) {
      upstreamMode = mode;
      const rDeg = await mcp2026CallTool(
        router.baseUrl,
        'discover',
        { q: 'mempool', capability: 'onchain-data' },
        { token: user.token }
      );
      assert.equal(rDeg.body.result.structuredContent.degraded, true);
      assert.ok(rDeg.body.result.structuredContent.canonical_routes.some((cr) => cr.slug === 'crypto-market'));
    }
  });

  test('describe_and_quote returns input_schema, buyer USD quote, telemetry, and fallback_chain with ZERO SQLite mutations even on upstream 500 quote failure', async (t) => {
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'svc-exa-fail',
                name: 'Exa 500 Search',
                url: 'https://exa-fail.example/search',
                protocol: 'x402',
                rails: ['x402'],
                http_method: 'POST',
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                health_status: 'healthy',
                price_usd: 0.01,
                delivery_verified: true,
                delivery_rate: 0.96,
                outcomes_count: 50,
                loss_sats: 0,
                latency_p50_ms: 210,
                reliability_score: 98,
                input_schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
                fallbacks: [
                  {
                    id: 'svc-parallel-ok',
                    name: 'Parallel Search',
                    url: 'https://parallel-ok.example/search',
                    protocol: 'x402',
                    rails: ['x402'],
                    http_method: 'POST',
                    capabilities: ['web-search'],
                    supply_tier: 'tier1_curated',
                    health_status: 'healthy',
                    price_usd: 0.02,
                    hops: 1,
                    priority: 1
                  }
                ]
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.startsWith('https://exa-fail.example/search')) {
        return new Response('internal error', { status: 500 });
      }
      if (u.startsWith('https://parallel-ok.example/search')) {
        return new Response(JSON.stringify({ error: 'payment required' }), {
          status: 402,
          headers: { 'payment-required': makeX402ChallengeHeader(20_000) }
        });
      }
      if (u.includes('/api/v1/services/svc-exa-fail/fallbacks')) {
        return new Response(
          JSON.stringify({
            service_id: 'svc-exa-fail',
            fallbacks: [{ id: 'svc-parallel-ok', name: 'Parallel Search', url: 'https://exa-fail.example/search', health_status: 'healthy', fallback_source: 'exact_url', hops: 1 }]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/services/svc-exa-fail')) {
        return new Response(
          JSON.stringify({
            id: 'svc-exa-fail',
            name: 'Exa 500 Search',
            url: 'https://exa-fail.example/search',
            protocol: 'x402',
            http_method: 'POST',
            capabilities: JSON.stringify(['web-search']),
            supply_tier: 'tier1_curated',
            health_status: 'healthy',
            price_usd: 0.01,
            latency_p50_ms: 210,
            reliability_score: 98,
            input_schema: JSON.stringify({ type: 'object', properties: { query: { type: 'string' } }, required: ['query'] })
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    };

    const router = await startTestRouter(t, {
      envOverrides: {
        ROUTER_AUTH_MODE: 'required',
        ROUTER_ROUTE_ORDER: 'direct-x402',
        ROUTER_INDEX_API_BASE: 'https://catalog.test/api/v1'
      },
      overrides: { fetchImpl, registry: makeTestRegistry() }
    });
    const user = seedAccountAndKey(router, { accountId: 'acct_' + '20'.repeat(16), email: 'quote@example.com' });

    // 1. Canonical route web-search with concrete params -> Exa 500s on quote, Parallel quotes firm $0.021 (5% spread)
    const q1 = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { route: 'web-search', params: { query: 'bitcoin lightning' } },
      { token: user.token }
    );
    assert.equal(q1.status, 200);
    assert.ok(!q1.body.result.isError, JSON.stringify(q1.body));
    const sc1 = q1.body.result.structuredContent;
    assert.ok(sc1.input_schema && sc1.input_schema.properties.query);
    assert.equal(sc1.quote.firm, true);
    assert.equal(sc1.quote.quoted_usd, 0.021);
    assert.equal(sc1.telemetry.delivery_verified, true);
    assert.equal(sc1.telemetry.outcomes_count, 50);
    assert.ok(Array.isArray(sc1.fallback_chain) && sc1.fallback_chain.length >= 1);

    // 2. Direct service_id quote on svc-exa-fail which returns 500 -> MUST NOT write to degraded_candidates!
    const q2 = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { service_id: 'svc-exa-fail', params: { query: 'fail500' } },
      { token: user.token }
    );
    assert.equal(q2.status, 200);
    assert.ok(!q2.body.result.isError, JSON.stringify(q2.body));
    assert.ok(q2.body.result.structuredContent.fallback_chain.some((f) => f.id === 'svc-parallel-ok'));

    // 3. $0-COGS wrapper describe_and_quote works with live firm quote and zero mutations
    const q3 = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { service_id: 'mempool-fees' },
      { token: user.token }
    );
    assert.equal(q3.status, 200);
    assert.ok(!q3.body.result.isError, JSON.stringify(q3.body));
    assert.equal(q3.body.result.structuredContent.quote.firm, true);
    assert.ok(q3.body.result.structuredContent.quote.quoted_usd > 0);

    // Verify ZERO SQLite mutations across all protected tables
    for (const table of [
      'degraded_candidates',
      'billing_reservations',
      'spend_reservations',
      'spend_ledger',
      'merkle_receipts',
      'pending_jobs'
    ]) {
      const count = router.routerDb.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c;
      assert.equal(count, 0, `describe_and_quote must NEVER write to ${table} (got ${count})`);
    }
  });

  test('invoke executes canonical routes (zero-COGS with default ROUTER_ROUTE_ORDER and paid web-search) and validated service_id with #439 receipts, and rejects unsafe/bad service_id inputs', async (t) => {
    const fetchImpl = async (url, init) => {
      const u = String(url);
      // Hyperliquid mids ($0-COGS crypto-market)
      if (u === 'https://api.hyperliquid.xyz/info') {
        return new Response(JSON.stringify({ BTC: '95432.5', ETH: '3456.7' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      // SEC EDGAR fulltext search ($0-COGS company-filings)
      if (u.startsWith('https://efts.sec.gov/LATEST/search-index')) {
        return new Response(
          JSON.stringify({
            hits: {
              hits: [
                {
                  _id: '0000320193-26-000001',
                  _source: {
                    display_names: ['Apple Inc. (AAPL) (CIK 0000320193)'],
                    ciks: ['0000320193'],
                    form: '10-K',
                    file_date: '2026-10-30',
                    file_description: 'Annual report'
                  }
                }
              ]
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      // Paid web-search routes
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'svc-exa-live',
                name: 'Exa Search',
                url: 'https://exa-live.example/search',
                protocol: 'x402',
                rails: ['x402'],
                http_method: 'POST',
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                health_status: 'healthy',
                price_usd: 0.01
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u === 'https://exa-live.example/search') {
        const hasPay = Boolean(init?.headers && new Headers(init.headers).get('payment-signature'));
        if (!hasPay) {
          return new Response(JSON.stringify({ error: 'payment required' }), {
            status: 402,
            headers: { 'payment-required': makeX402ChallengeHeader(10_000) }
          });
        }
        return new Response(
          JSON.stringify({
            results: [{ title: 'Lightning Network', url: 'https://lightning.network', snippet: 'Fast BTC payments' }]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      // Direct service_id lookup cases
      if (u.includes('/api/v1/services/svc-direct-good/fallbacks')) {
        return new Response(JSON.stringify({ service_id: 'svc-direct-good', fallbacks: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u.includes('/api/v1/services/svc-direct-good')) {
        return new Response(
          JSON.stringify({
            id: 'svc-direct-good',
            name: 'Direct Good API',
            url: 'https://direct-good.example/data',
            protocol: 'x402',
            http_method: 'POST',
            capabilities: JSON.stringify(['data-api']),
            supply_tier: 'tier1_curated',
            health_status: 'healthy',
            price_usd: 0.01
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u === 'https://direct-good.example/data') {
        const hasPay = Boolean(init?.headers && new Headers(init.headers).get('payment-signature'));
        if (!hasPay) {
          return new Response(JSON.stringify({ error: 'payment required' }), {
            status: 402,
            headers: { 'payment-required': makeX402ChallengeHeader(10_000) }
          });
        }
        return new Response(JSON.stringify({ answer: 42 }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u.includes('/api/v1/services/svc-bad-template')) {
        return new Response(
          JSON.stringify({
            id: 'svc-bad-template',
            url: 'https://tpl.example/x',
            protocol: 'x402',
            is_template: 1,
            health_status: 'healthy'
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/services/svc-bad-quarantined')) {
        return new Response(
          JSON.stringify({
            id: 'svc-bad-quarantined',
            url: 'https://q.example/x',
            protocol: 'x402',
            supply_tier: 'quarantined',
            health_status: 'healthy'
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/services/svc-bad-down')) {
        return new Response(
          JSON.stringify({
            id: 'svc-bad-down',
            url: 'https://down.example/x',
            protocol: 'x402',
            supply_tier: 'tier1_curated',
            health_status: 'down'
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    };

    // Note: ROUTER_ROUTE_ORDER is intentionally UNSET (defaults to direct-l402,l402space) for zero-COGS test!
    const zeroRouter = await startTestRouter(t, {
      envOverrides: {
        ROUTER_AUTH_MODE: 'required',
        ROUTER_INDEX_API_BASE: 'https://catalog.test/api/v1'
      },
      overrides: { fetchImpl, registry: makeTestRegistry() }
    });
    const zeroUser = seedAccountAndKey(zeroRouter, { accountId: 'acct_' + '30'.repeat(16), email: 'zero@example.com' });

    // 1. Zero-COGS canonical route crypto-market with ROUTER_ROUTE_ORDER unset!
    const cmRes = await mcp2026CallTool(
      zeroRouter.baseUrl,
      'invoke',
      { route: 'crypto-market', params: { symbol: 'BTC', metric: 'price' } },
      { token: zeroUser.token }
    );
    assert.equal(cmRes.status, 200);
    assert.ok(!cmRes.body.result.isError, JSON.stringify(cmRes.body));
    const cmSc = cmRes.body.result.structuredContent;
    const cmMeta = cmRes.body.result._meta['io.402index/receipt'];
    assert.equal(cmSc.canonical_route, 'crypto-market');
    assert.equal(Object.hasOwn(cmSc, 'data'), true);
    assert.equal(cmSc.data.price_usd, 95432.5);
    assert.equal(Object.hasOwn(cmMeta, 'data'), false, 'Path 1 _meta receipt must omit data');
    const { data: _cmData, ...cmScWithoutData } = cmSc;
    assert.deepEqual(cmMeta, cmScWithoutData);
    assert.ok(cmSc.receipt && cmSc.receipt.receipt_seq >= 1);
    const cmProof = zeroRouter.receiptStore.getProof(cmSc.receipt.receipt_seq);
    assert.equal(verifyReceiptProof(cmProof).valid, true);

    // 2. Zero-COGS canonical route company-filings via capability alias
    const cfRes = await mcp2026CallTool(
      zeroRouter.baseUrl,
      'invoke',
      { capability: 'company-filings', params: { ticker_or_lei: 'AAPL' } },
      { token: zeroUser.token }
    );
    assert.equal(cfRes.status, 200);
    assert.ok(!cfRes.body.result.isError, JSON.stringify(cfRes.body));
    assert.equal(cfRes.body.result.structuredContent.canonical_route, 'company-filings');
    assert.ok(cfRes.body.result.structuredContent.data.filings.length === 1);

    // 3. Paid web-search canonical route + service_id execution on x402 router
    const paidRouter = await startTestRouter(t, {
      envOverrides: {
        ROUTER_AUTH_MODE: 'required',
        ROUTER_ROUTE_ORDER: 'direct-x402,direct-l402',
        ROUTER_INDEX_API_BASE: 'https://catalog.test/api/v1'
      },
      overrides: { fetchImpl, registry: makeTestRegistry() }
    });
    const paidUser = seedAccountAndKey(paidRouter, { accountId: 'acct_' + '31'.repeat(16), email: 'paid@example.com' });
    const limitedUser = seedAccountAndKey(paidRouter, {
      accountId: 'acct_' + '32'.repeat(16),
      email: 'limited@example.com',
      keyOpts: { allowedCapabilities: ['web-search'] }
    });

    const wsRes = await mcp2026CallTool(
      paidRouter.baseUrl,
      'invoke',
      { capability: 'web-search', params: { query: 'lightning' } },
      { token: paidUser.token }
    );
    assert.equal(wsRes.status, 200);
    assert.ok(!wsRes.body.result.isError, JSON.stringify(wsRes.body));
    assert.equal(wsRes.body.result.structuredContent.canonical_route, 'web-search');
    assert.equal(wsRes.body.result.structuredContent.data.results[0].title, 'Lightning Network');
    const wsProof = paidRouter.receiptStore.getProof(wsRes.body.result.structuredContent.receipt.receipt_seq);
    assert.equal(verifyReceiptProof(wsProof).valid, true);

    // 4. Valid service_id execution
    const sidRes = await mcp2026CallTool(
      paidRouter.baseUrl,
      'invoke',
      { service_id: 'svc-direct-good', params: { q: 'hi' } },
      { token: paidUser.token }
    );
    assert.equal(sidRes.status, 200);
    assert.ok(!sidRes.body.result.isError, JSON.stringify(sidRes.body));
    assert.equal(sidRes.body.result.structuredContent.service_id, 'svc-direct-good');
    assert.match(sidRes.body.result.content[0].text, /42/);
    const sidProof = paidRouter.receiptStore.getProof(sidRes.body.result.structuredContent.receipt.receipt_seq);
    assert.equal(verifyReceiptProof(sidProof).valid, true);

    // 5. Reject traversal, template, quarantined, down, and caveat-violating service_id inputs
    for (const badId of ['../secret', 'foo/bar', 'foo?x=1', 'http://evil.com', 'svc..bad', 'svc%2fbad']) {
      const rBad = await mcp2026CallTool(
        paidRouter.baseUrl,
        'invoke',
        { service_id: badId, params: {} },
        { token: paidUser.token }
      );
      assert.equal(rBad.body.result.isError, true, `must reject unsafe service_id "${badId}"`);
      assert.match(rBad.body.result.content[0].text, /VALIDATION_ERROR/);
    }
    for (const badSvc of ['svc-bad-template', 'svc-bad-quarantined', 'svc-bad-down']) {
      const rBad = await mcp2026CallTool(
        paidRouter.baseUrl,
        'invoke',
        { service_id: badSvc, params: {} },
        { token: paidUser.token }
      );
      assert.equal(rBad.body.result.isError, true, `must reject ${badSvc}`);
    }
    // Caveat-violating service_id (limitedUser only allows web-search, svc-direct-good is data-api)
    const rCaveat = await mcp2026CallTool(
      paidRouter.baseUrl,
      'invoke',
      { service_id: 'svc-direct-good', params: {} },
      { token: limitedUser.token }
    );
    assert.equal(rCaveat.body.result.isError, true);
    assert.match(rCaveat.body.result.content[0].text, /CAPABILITY_DENIED/);
  });

  test('account_status returns micro-formatted balances, live spend-cap state, strictly tenant-scoped receipts, zero PII/secrets, and fails closed on missing/legacy auth', async (t) => {
    const fetchImpl = async (url) => {
      if (String(url) === 'https://api.hyperliquid.xyz/info') {
        return new Response(JSON.stringify({ BTC: '95000' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response('not found', { status: 404 });
    };

    const router = await startTestRouter(t, {
      envOverrides: { ROUTER_AUTH_MODE: 'off' },
      overrides: { fetchImpl, registry: makeTestRegistry() }
    });

    const tenantA = seedAccountAndKey(router, {
      accountId: 'acct_' + '41'.repeat(16),
      email: 'alice-pii@example.com',
      stripeCustomerId: 'cus_secret_alice_999',
      paidMicros: 2_500_000,
      trialPaidMicros: 500_000,
      trialZeroCogsMicros: 250_000,
      keyOpts: { maxUsdPerRun: 0.5, maxUsdDaily: 5.0, allowedCapabilities: ['finance-pricing'] }
    });
    const tenantB = seedAccountAndKey(router, {
      accountId: 'acct_' + '42'.repeat(16),
      email: 'bob-pii@example.com',
      stripeCustomerId: 'cus_secret_bob_888',
      paidMicros: 1_000_000
    });
    const legacy402Token = issueToken(router.routerDb, tenantA.accountId);

    // Execute one call as Tenant A and one call as Tenant B to generate distinct receipts
    const aCall = await mcp2026CallTool(
      router.baseUrl,
      'invoke',
      { route: 'crypto-market', params: { symbol: 'BTC' } },
      { token: tenantA.token }
    );
    assert.ok(!aCall.body.result.isError);
    const bCall = await mcp2026CallTool(
      router.baseUrl,
      'invoke',
      { route: 'crypto-market', params: { symbol: 'BTC' } },
      { token: tenantB.token }
    );
    assert.ok(!bCall.body.result.isError);
    const bReceiptSeq = bCall.body.result.structuredContent.receipt.receipt_seq;

    // 1. Missing auth fails closed even when ROUTER_AUTH_MODE=off
    const unauthed = await mcp2026CallTool(router.baseUrl, 'account_status', {});
    assert.equal(unauthed.body.result.isError, true);
    assert.match(unauthed.body.result.content[0].text, /AUTH_REQUIRED/);

    // 2. Legacy 402r_ token fails closed
    const legacyRes = await mcp2026CallTool(router.baseUrl, 'account_status', {}, { token: legacy402Token });
    assert.equal(legacyRes.body.result.isError, true);
    assert.match(legacyRes.body.result.content[0].text, /AUTH_REQUIRED/);

    // 3. Valid <vk>.<macaroon> for Tenant A returns exact balances, spend-caps, and ONLY Tenant A's receipts
    const statusA = await mcp2026CallTool(
      router.baseUrl,
      'account_status',
      { receipts_limit: 10 },
      { token: tenantA.token }
    );
    assert.equal(statusA.status, 200);
    assert.ok(!statusA.body.result.isError, JSON.stringify(statusA.body));
    const scA = statusA.body.result.structuredContent;
    assert.equal(scA.account_id, tenantA.accountId);
    assert.equal(scA.balance.paid_usd, 2.5);
    assert.equal(scA.balance.trial_paid_usd, 0.5);
    assert.equal(scA.balance.trial_zero_cogs_usd, 0.245);
    assert.equal(scA.balance.trial_zero_cogs_micros, 245_000);
    assert.equal(scA.key.vk_id, tenantA.vkId);
    assert.equal(scA.key.max_usd_per_run, 0.5);
    assert.equal(scA.key.max_usd_daily, 5.0);
    assert.ok(scA.spend_caps && scA.spend_caps.principal.committed_24h_usd > 0);
    assert.equal(scA.recent_receipts.length, 1);
    assert.equal(scA.recent_receipts[0].buyer_vk_id, tenantA.vkId);
    assert.notEqual(scA.recent_receipts[0].receipt_seq, bReceiptSeq);

    // Zero PII or secrets leaked in response text or structuredContent
    const serialized = JSON.stringify(statusA.body);
    assert.equal(serialized.includes('alice-pii@example.com'), false);
    assert.equal(serialized.includes('cus_secret_alice_999'), false);
    assert.equal(serialized.includes(tenantA.token), false);
    assert.equal(serialized.includes('root_secret'), false);
    assert.equal(serialized.includes('token_hash'), false);
  });

  test('enforces /mcp per-IP/per-key/per-account rate limits (429 + Retry-After + no-store), frozen 403, killed rejection on all 4 tools, and attribution only on tools/call', async (t) => {
    let now = 1_750_000_000_000;
    const router = await startTestRouter(t, {
      envOverrides: { ROUTER_AUTH_MODE: 'required' },
      overrides: {
        nowMs: () => now,
        mcpRateLimit: { maxRequests: 4, windowMs: 60_000 },
        fetchImpl: async () => new Response(JSON.stringify({ candidates: [] }), { status: 200 })
      }
    });

    const active = seedAccountAndKey(router, { accountId: 'acct_' + '51'.repeat(16), email: 'act@example.com' });
    const frozen = seedAccountAndKey(router, {
      accountId: 'acct_' + '52'.repeat(16),
      email: 'frz@example.com',
      frozenAtMs: now - 1000
    });
    const killed = seedAccountAndKey(router, { accountId: 'acct_' + '53'.repeat(16), email: 'kil@example.com' });
    await router.spendCapStore.setKillSwitch({
      scope: `principal:${killed.accountId}`,
      active: true,
      reason: 'ops-stop',
      actor: 'ops',
      nowMs: now
    });

    // 1. Frozen account gets HTTP 403 + Cache-Control: no-store
    const rFrozen = await mcp2026ListTools(router.baseUrl, {
      token: frozen.token,
      headers: { 'x-forwarded-for': '203.0.113.10' }
    });
    assert.equal(rFrozen.status, 403);
    assert.equal(rFrozen.headers.get('cache-control'), 'no-store');
    assert.equal(rFrozen.body.error, 'ACCOUNT_FROZEN');

    // 2. Attribution NOT recorded on tools/list, ONLY recorded on tools/call
    const attrHeaders = {
      'x-forwarded-for': '203.0.113.11',
      'x-402-referer': 'https://agent.example/app',
      'x-402-title': 'Meta Test App'
    };
    const rList = await mcp2026ListTools(router.baseUrl, { token: active.token, headers: attrHeaders });
    assert.equal(rList.status, 200);
    const attrAfterList = router.routerDb.prepare('SELECT COUNT(*) AS c FROM app_attribution').get().c;
    assert.equal(attrAfterList, 0, 'tools/list must NOT write app_attribution');

    const rCall = await mcp2026CallTool(router.baseUrl, 'account_status', {}, { token: active.token, headers: attrHeaders });
    assert.equal(rCall.status, 200);
    assert.ok(!rCall.body.result.isError);
    const attrRows = router.routerDb
      .prepare('SELECT surface, route, referer_origin_path, app_title, request_count FROM app_attribution')
      .all();
    assert.equal(attrRows.length, 1);
    assert.equal(attrRows[0].surface, 'mcp');
    assert.equal(attrRows[0].route, '/mcp/account_status');
    assert.equal(attrRows[0].referer_origin_path, 'https://agent.example/app');
    assert.equal(attrRows[0].app_title, 'Meta Test App');

    // 3. Killed principal rejected across all 4 tools
    for (const [tool, toolArgs] of [
      ['discover', {}],
      ['describe_and_quote', { route: 'crypto-market' }],
      ['invoke', { route: 'crypto-market', params: { symbol: 'BTC' } }],
      ['account_status', {}]
    ]) {
      const rKilled = await mcp2026CallTool(router.baseUrl, tool, toolArgs, {
        token: killed.token,
        headers: { 'x-forwarded-for': `203.0.113.${20 + tool.length}` }
      });
      assert.equal(rKilled.status, 200);
      assert.equal(rKilled.body.result.isError, true, `killed principal must be rejected on ${tool}`);
      assert.match(rKilled.body.result.content[0].text, /KILL_SWITCH_ACTIVE/);
    }

    // 4. Per-IP rate limit (4 allowed, 5th returns 429 + Retry-After + Cache-Control: no-store)
    const ip = '203.0.113.99';
    for (let i = 0; i < 4; i++) {
      const res = await mcp2026ListTools(router.baseUrl, { headers: { 'x-forwarded-for': ip } });
      assert.equal(res.status, 401); // pre-auth IP limiter allows, auth fails 401
    }
    const r429Ip = await mcp2026ListTools(router.baseUrl, { headers: { 'x-forwarded-for': ip } });
    assert.equal(r429Ip.status, 429);
    assert.equal(r429Ip.headers.get('cache-control'), 'no-store');
    assert.ok(Number(r429Ip.headers.get('retry-after')) >= 1);

    // 5. Per-key/per-account rate limit across distinct IPs
    const keyUser = seedAccountAndKey(router, { accountId: 'acct_' + '54'.repeat(16), email: 'rl@example.com' });
    for (let i = 0; i < 4; i++) {
      const res = await mcp2026ListTools(router.baseUrl, {
        token: keyUser.token,
        headers: { 'x-forwarded-for': `203.0.113.${110 + i}` }
      });
      assert.equal(res.status, 200);
    }
    const r429Key = await mcp2026ListTools(router.baseUrl, {
      token: keyUser.token,
      headers: { 'x-forwarded-for': '203.0.113.199' }
    });
    assert.equal(r429Key.status, 429);
    assert.equal(r429Key.headers.get('cache-control'), 'no-store');
    assert.ok(Number(r429Key.headers.get('retry-after')) >= 1);

    // 6. Revoked key rejected on read-only tools
    assert.equal(revokeVerificationKey(router.routerDb, active.vkId), true);
    const rRevoked = await mcp2026CallTool(
      router.baseUrl,
      'discover',
      {},
      { token: active.token, headers: { 'x-forwarded-for': '203.0.113.210' } }
    );
    assert.equal(rRevoked.status, 401);
  });

  test('offline zod validation of router/server.json Official MCP Registry remote manifest', () => {
    const routerServerJsonPath = join(__dirname, '..', 'server.json');
    const mcpServerJsonPath = join(__dirname, '..', '..', 'mcp-server', 'server.json');
    const manifest = JSON.parse(readFileSync(routerServerJsonPath, 'utf8'));
    const npmManifest = JSON.parse(readFileSync(mcpServerJsonPath, 'utf8'));

    const headerSchema = z
      .object({
        name: z.string().min(1),
        description: z.string().min(1).max(500),
        isRequired: z.boolean().optional(),
        isSecret: z.boolean().optional()
      })
      .strict();

    const remoteSchema = z
      .object({
        type: z.literal('streamable-http'),
        url: z.string().url(),
        headers: z.array(headerSchema).min(1)
      })
      .strict();

    const serverJsonSchema = z
      .object({
        $schema: z.literal('https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json'),
        name: z.string().regex(/^[a-z0-9.-]+\/[a-z0-9._-]+$/),
        title: z.string().min(1).max(100).optional(),
        description: z.string().min(1).max(100),
        repository: z
          .object({
            url: z.string().url(),
            source: z.literal('github'),
            subfolder: z.literal('router')
          })
          .strict(),
        version: z.string().regex(/^\d+\.\d+\.\d+/),
        remotes: z.array(remoteSchema).min(1)
      })
      .strict();

    const parsed = serverJsonSchema.parse(manifest);
    assert.equal(parsed.name, 'io.github.ryanthegentry/402index-router');
    assert.notEqual(parsed.name, npmManifest.name, 'router/server.json name must not collide with mcp-server/server.json');
    assert.equal(parsed.remotes[0].type, 'streamable-http');
    assert.equal(parsed.remotes[0].url, 'https://402index.io/mcp');
    const authHeader = parsed.remotes[0].headers.find((h) => h.name === 'Authorization');
    assert.ok(authHeader, 'Authorization header must be declared');
    assert.equal(authHeader.isRequired, true);
    assert.equal(authHeader.isSecret, true);
  });

  test('executeDirectLedgerCall records degraded_candidates backoff on quote-stage 5xx while read-only describe_and_quote does not', async (t) => {
    const fetchImpl = async (url) => {
      const s = String(url);
      if (s.includes('/api/v1/services/svc-broken-quote/fallbacks')) {
        return new Response(JSON.stringify({ service_id: 'svc-broken-quote', fallbacks: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (s.includes('/api/v1/services/svc-broken-quote')) {
        return new Response(
          JSON.stringify({
            id: 'svc-broken-quote',
            name: 'Broken Quote Upstream',
            url: 'https://broken.example.com/api',
            http_method: 'POST',
            protocol: 'x402',
            health_status: 'healthy',
            supply_tier: 'tier1_curated',
            capabilities: JSON.stringify(['data-api']),
            price_usd: 0.01
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (s.startsWith('https://broken.example.com/api')) {
        return new Response('upstream unavailable', { status: 503 });
      }
      return new Response('not found', { status: 404 });
    };

    const router = await startTestRouter(t, {
      envOverrides: {
        ROUTER_AUTH_MODE: 'required',
        ROUTER_ROUTE_ORDER: 'direct-x402',
        ROUTER_INDEX_API_BASE: 'https://catalog.test/api/v1'
      },
      overrides: { fetchImpl, registry: makeTestRegistry() }
    });
    const user = seedAccountAndKey(router, {
      accountId: 'acct_' + '55'.repeat(16),
      email: 'degrade-test@example.com',
      paidMicros: 5_000_000
    });

    // 1. Read-only describe_and_quote must NOT mutate degraded_candidates
    const dqRes = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { service_id: 'svc-broken-quote', params: { q: 'test' } },
      { token: user.token }
    );
    assert.equal(dqRes.status, 200);
    assert.equal(
      router.routerDb.prepare('SELECT COUNT(*) AS n FROM degraded_candidates WHERE service_id = ?').get('svc-broken-quote').n,
      0,
      'describe_and_quote must stay read-only and never degrade candidates'
    );

    // 2. Live invoke (executeDirectLedgerCall) MUST record degraded_candidates on quote-stage 503
    const invRes = await mcp2026CallTool(
      router.baseUrl,
      'invoke',
      { service_id: 'svc-broken-quote', params: { q: 'test' } },
      { token: user.token }
    );
    assert.equal(invRes.status, 200);
    assert.equal(invRes.body.result.isError, true);
    assert.ok(
      router.routerDb.prepare('SELECT COUNT(*) AS n FROM degraded_candidates WHERE service_id = ?').get('svc-broken-quote').n >= 1,
      'executeDirectLedgerCall must record quote-stage 5xx in degraded_candidates'
    );
  });

  test('invoke Paths 2 (service_id) and 3 (capability) populate structuredContent.data matching _meta across JSON, falsy JSON, and plain text', async (t) => {
    let nextBody = JSON.stringify({ answer: 42 });
    let nextContentType = 'application/json';
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.includes('/api/v1/services/svc-data-check/fallbacks')) {
        return new Response(JSON.stringify({ service_id: 'svc-data-check', fallbacks: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u.includes('/api/v1/services/svc-data-check')) {
        return new Response(
          JSON.stringify({
            id: 'svc-data-check',
            name: 'Data Check API',
            url: 'https://data-check.example/run',
            protocol: 'x402',
            http_method: 'POST',
            capabilities: JSON.stringify(['custom-data']),
            supply_tier: 'tier1_curated',
            health_status: 'healthy',
            price_usd: 0.01
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/capabilities/custom-data/routes') || u.includes('/api/v2/discover')) {
        const row = {
          id: 'svc-data-check',
          name: 'Data Check API',
          url: 'https://data-check.example/run',
          protocol: 'x402',
          rails: ['x402'],
          http_method: 'POST',
          capabilities: ['custom-data'],
          supply_tier: 'tier1_curated',
          health_status: 'healthy',
          price_usd: 0.01
        };
        return new Response(JSON.stringify({ routes: [row], candidates: [row] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u === 'https://data-check.example/run') {
        const hasPay = Boolean(init?.headers && new Headers(init.headers).get('payment-signature'));
        if (!hasPay) {
          return new Response(JSON.stringify({ error: 'payment required' }), {
            status: 402,
            headers: { 'payment-required': makeX402ChallengeHeader(10_000) }
          });
        }
        return new Response(nextBody, {
          status: 200,
          headers: { 'content-type': nextContentType }
        });
      }
      return new Response('not found', { status: 404 });
    };

    const router = await startTestRouter(t, {
      envOverrides: {
        ROUTER_AUTH_MODE: 'required',
        ROUTER_ROUTE_ORDER: 'direct-x402',
        ROUTER_INDEX_API_BASE: 'https://catalog.test/api/v1'
      },
      overrides: { fetchImpl, registry: makeTestRegistry() }
    });
    const user = seedAccountAndKey(router, {
      accountId: 'acct_' + '61'.repeat(16),
      paidMicros: 50_000_000
    });

    const cases = [
      { label: 'json-object', body: JSON.stringify({ answer: 42, ok: true }), contentType: 'application/json', expected: { answer: 42, ok: true } },
      { label: 'json-array', body: JSON.stringify([1, 'two', true]), contentType: 'application/json', expected: [1, 'two', true] },
      { label: 'json-null', body: 'null', contentType: 'application/json', expected: null },
      { label: 'json-false', body: 'false', contentType: 'application/json', expected: false },
      { label: 'json-zero', body: '0', contentType: 'application/json', expected: 0 },
      { label: 'json-empty-string', body: '""', contentType: 'application/json', expected: '' },
      { label: 'plain-text', body: 'plain text payload', contentType: 'text/plain', expected: 'plain text payload' }
    ];

    for (const c of cases) {
      nextBody = c.body;
      nextContentType = c.contentType;

      // Path 2: direct service_id
      const p2 = await mcp2026CallTool(
        router.baseUrl,
        'invoke',
        { service_id: 'svc-data-check', params: { case: c.label } },
        { token: user.token }
      );
      assert.equal(p2.status, 200);
      assert.ok(!p2.body.result.isError, `Path 2 ${c.label}: ${JSON.stringify(p2.body)}`);
      const sc2 = p2.body.result.structuredContent;
      const meta2 = p2.body.result._meta['io.402index/receipt'];
      assert.equal(sc2.service_id, 'svc-data-check');
      assert.equal(Object.hasOwn(sc2, 'data'), true, `Path 2 ${c.label} must include data`);
      assert.deepEqual(sc2.data, c.expected, `Path 2 ${c.label} data mismatch`);
      assert.equal(Object.hasOwn(meta2, 'data'), false, `Path 2 ${c.label} _meta must omit data`);
      const { data: _d2, ...sc2WithoutData } = sc2;
      assert.deepEqual(meta2, sc2WithoutData, `Path 2 ${c.label} _meta metadata parity`);
      assert.equal(p2.body.result.content[0].text, c.body, `Path 2 ${c.label} content[0].text verbatim`);

      // Path 3: account-backed capability
      const p3 = await mcp2026CallTool(
        router.baseUrl,
        'invoke',
        { capability: 'custom-data', params: { case: c.label } },
        { token: user.token }
      );
      assert.equal(p3.status, 200);
      assert.ok(!p3.body.result.isError, `Path 3 ${c.label}: ${JSON.stringify(p3.body)}`);
      const sc3 = p3.body.result.structuredContent;
      const meta3 = p3.body.result._meta['io.402index/receipt'];
      assert.equal(sc3.service_id, 'svc-data-check');
      assert.equal(Object.hasOwn(sc3, 'data'), true, `Path 3 ${c.label} must include data`);
      assert.deepEqual(sc3.data, c.expected, `Path 3 ${c.label} data mismatch`);
      assert.equal(Object.hasOwn(meta3, 'data'), false, `Path 3 ${c.label} _meta must omit data`);
      const { data: _d3, ...sc3WithoutData } = sc3;
      assert.deepEqual(meta3, sc3WithoutData, `Path 3 ${c.label} _meta metadata parity`);
      assert.equal(p3.body.result.content[0].text, c.body, `Path 3 ${c.label} content[0].text verbatim`);
    }
  });

  test('discover uses word-boundary scoring for "X API", deduplicates rejected local wrappers by id/wrapper_slug, rejects cross-field phrases, and preserves semantic upstream hits on single-word queries', async (t) => {
    const fetchImpl = async (url) => {
      const u = new URL(String(url));
      if (u.pathname.includes('/api/v2/discover')) {
        const q = u.searchParams.get('q') ?? '';
        if (q === 'X API') {
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  id: 'svc-forex-api',
                  name: 'Forex API',
                  provider: 'FX Data',
                  description: 'Real-time currency exchange rates via Forex API',
                  url: 'https://forex.example/rates',
                  protocol: 'x402',
                  capabilities: ['finance-pricing'],
                  supply_tier: 'verified',
                  verified: true,
                  price_usd: 0.01,
                  health_status: 'healthy'
                },
                {
                  id: 'svc-index-api',
                  name: 'Index API',
                  provider: 'Index Provider',
                  description: 'Market index snapshots via Index API',
                  url: 'https://index.example/feed',
                  protocol: 'x402',
                  capabilities: ['finance-pricing'],
                  supply_tier: 'verified',
                  verified: true,
                  price_usd: 0.01,
                  health_status: 'healthy'
                },
                {
                  id: 'svc-cross-field-x',
                  name: 'Project X',
                  provider: 'Demo Corp',
                  description: 'API for unrelated demos',
                  url: 'https://cross.example/demo',
                  protocol: 'x402',
                  capabilities: ['utilities'],
                  supply_tier: 'verified',
                  verified: true,
                  price_usd: 0.01,
                  health_status: 'healthy'
                },
                {
                  id: 'wayback-cdx',
                  name: 'Wayback Machine CDX Snapshot Index',
                  provider: 'Internet Archive Wayback Machine',
                  description: 'Query historical web capture timestamps from the Wayback Machine CDX API.',
                  url: 'https://web.archive.org/cdx',
                  protocol: 'reseller',
                  capabilities: ['web-monitoring'],
                  supply_tier: 'tier1_curated',
                  verified: true,
                  price_usd: 0.01,
                  health_status: 'healthy'
                },
                {
                  id: 'svc-dir-wayback-dup',
                  wrapper_slug: 'wayback-cdx',
                  name: 'Wayback Machine CDX Directory Row',
                  provider: 'Internet Archive',
                  description: 'Directory mirror of Wayback Machine CDX API.',
                  url: 'https://web.archive.org/cdx-dup',
                  protocol: 'reseller',
                  capabilities: ['web-monitoring'],
                  supply_tier: 'tier1_curated',
                  verified: true,
                  price_usd: 0.01,
                  health_status: 'healthy'
                }
              ]
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (q === 'search') {
          const candidates = Array.from({ length: 15 }, (_, i) => ({
            id: `svc-semantic-${i + 1}`,
            name: `Vector Finder ${i + 1}`,
            provider: 'Semantic Labs',
            description: `Neural retrieval engine number ${i + 1}`,
            url: `https://semantic-${i + 1}.example/query`,
            protocol: 'x402',
            capabilities: ['retrieval'],
            supply_tier: 'verified',
            verified: true,
            price_usd: 0.01,
            health_status: 'healthy'
          }));
          return new Response(JSON.stringify({ candidates }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
      }
      return new Response(JSON.stringify({ candidates: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    };

    const router = await startTestRouter(t, {
      envOverrides: {
        ROUTER_AUTH_MODE: 'required',
        ROUTER_INDEX_API_BASE: 'https://catalog.test/api/v1',
        VENDOR_KEY_X_READ: 'test-x-read-token'
      },
      overrides: { fetchImpl }
    });
    const user = seedAccountAndKey(router, { accountId: 'acct_' + '62'.repeat(16) });

    // 1. Multi-word "X API" query
    const rX = await mcp2026CallTool(router.baseUrl, 'discover', { q: 'X API', limit: 15 }, { token: user.token });
    assert.equal(rX.status, 200);
    assert.ok(!rX.body.result.isError, JSON.stringify(rX.body));
    const scX = rX.body.result.structuredContent;
    const idsX = scX.services.map((s) => s.id);
    assert.deepEqual(
      idsX.slice(0, 3),
      ['x-search-recent', 'x-post-lookup', 'x-user-lookup'],
      `X wrappers must rank top 3 ahead of non-X/cross-field rows, got: ${JSON.stringify(idsX)}`
    );
    assert.equal(idsX.includes('wayback-cdx'), false, 'wayback-cdx must be excluded');
    assert.equal(idsX.includes('svc-dir-wayback-dup'), false, 'upstream row with local wrapper_slug must be deduplicated');
    assert.equal(
      scX.canonical_routes.some((cr) => cr.slug === 'web-scrape'),
      false,
      'web-scrape must be excluded from canonical_routes for "X API"'
    );
    assert.ok(idsX.includes('svc-forex-api'), 'semantic upstream hits must not be dropped');
    assert.ok(idsX.includes('svc-index-api'), 'semantic upstream hits must not be dropped');
    assert.ok(
      idsX.indexOf('x-user-lookup') < idsX.indexOf('svc-cross-field-x'),
      'cross-field "Project X" / "API" must not get phrase bonus ahead of X wrappers'
    );

    // 2. Single-word "search" query with limit=15 must NOT crowd out semantic upstream directory hits
    const rSearch = await mcp2026CallTool(
      router.baseUrl,
      'discover',
      { q: 'search', limit: 15 },
      { token: user.token }
    );
    assert.equal(rSearch.status, 200);
    assert.ok(!rSearch.body.result.isError, JSON.stringify(rSearch.body));
    const idsSearch = rSearch.body.result.structuredContent.services.map((s) => s.id);
    assert.equal(idsSearch.length, 15);
    const semanticCount = idsSearch.filter((id) => id.startsWith('svc-semantic-')).length;
    assert.ok(
      semanticCount >= 12,
      `single-word local matches must not crowd out semantic upstream results (got ${semanticCount}/15 semantic: ${JSON.stringify(idsSearch)})`
    );
  });

  test('discover and describe_and_quote (Modes A, B, C) exclude degraded, down, unhealthy, unknown, missing health_status, and quarantined rows while preserving include_unverified for healthy rows', async (t) => {
    const unhealthyFixtures = [
      { id: 'svc-degraded', health_status: 'degraded', supply_tier: 'verified', verified: true },
      { id: 'svc-down', health_status: 'down', supply_tier: 'verified', verified: true },
      { id: 'svc-unhealthy', health_status: 'unhealthy', supply_tier: 'verified', verified: true },
      { id: 'svc-unknown', health_status: 'unknown', supply_tier: 'verified', verified: true },
      { id: 'svc-null-health', health_status: null, supply_tier: 'verified', verified: true },
      { id: 'svc-missing-health', supply_tier: 'verified', verified: true },
      { id: 'svc-quarantined', health_status: 'healthy', supply_tier: 'quarantined', verified: true }
    ].map((f, idx) => ({
      name: `Bad Service ${idx}`,
      url: `https://bad-${idx}.example/search`,
      protocol: 'x402',
      rails: ['x402'],
      http_method: 'POST',
      capabilities: ['web-search'],
      price_usd: 0.01,
      outcomes_count: 999,
      delivery_verified: true,
      ...f
    }));

    const healthyFallback = {
      id: 'svc-healthy-fb',
      name: 'Healthy Fallback',
      url: 'https://healthy-primary.example/search',
      protocol: 'x402',
      rails: ['x402'],
      http_method: 'POST',
      capabilities: ['web-search'],
      supply_tier: 'tier1_curated',
      verified: true,
      health_status: 'healthy',
      price_usd: 0.02,
      fallback_source: 'exact_url',
      hops: 1,
      priority: 1
    };

    const healthyPrimary = {
      id: 'svc-healthy-primary',
      name: 'Healthy Primary',
      url: 'https://healthy-primary.example/search',
      protocol: 'x402',
      rails: ['x402'],
      http_method: 'POST',
      capabilities: ['web-search'],
      supply_tier: 'tier1_curated',
      verified: true,
      health_status: 'healthy',
      price_usd: 0.01,
      delivery_verified: true,
      outcomes_count: 42,
      latency_p50_ms: 120,
      fallbacks: [...unhealthyFixtures, healthyFallback]
    };

    const healthyUnverified = {
      id: 'svc-healthy-unverified',
      name: 'Healthy Unverified',
      url: 'https://healthy-unverified.example/search',
      protocol: 'x402',
      rails: ['x402'],
      http_method: 'POST',
      capabilities: ['web-search'],
      supply_tier: 'standard',
      verified: false,
      health_status: 'healthy',
      price_usd: 0.01
    };

    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        return new Response(
          JSON.stringify({
            routes: [...unhealthyFixtures, healthyPrimary, healthyUnverified]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/services/svc-healthy-primary/fallbacks')) {
        return new Response(
          JSON.stringify({
            service_id: 'svc-healthy-primary',
            fallbacks: [...unhealthyFixtures, healthyFallback]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/services/svc-healthy-primary')) {
        return new Response(JSON.stringify(healthyPrimary), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({ candidates: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    };

    const router = await startTestRouter(t, {
      envOverrides: {
        ROUTER_AUTH_MODE: 'required',
        ROUTER_ROUTE_ORDER: 'direct-x402',
        ROUTER_INDEX_API_BASE: 'https://catalog.test/api/v1'
      },
      overrides: { fetchImpl, registry: makeTestRegistry() }
    });
    const user = seedAccountAndKey(router, { accountId: 'acct_' + '63'.repeat(16) });
    const badIds = new Set(unhealthyFixtures.map((f) => f.id));

    // 1. discover with include_unverified: true excludes all unhealthy/excluded rows while keeping healthy unverified
    const dRes = await mcp2026CallTool(
      router.baseUrl,
      'discover',
      { capability: 'web-search', include_unverified: true, limit: 20 },
      { token: user.token }
    );
    assert.equal(dRes.status, 200);
    assert.ok(!dRes.body.result.isError, JSON.stringify(dRes.body));
    const dIds = dRes.body.result.structuredContent.services.map((s) => s.id);
    assert.deepEqual(dIds, ['svc-healthy-primary', 'svc-healthy-unverified']);

    // 2. describe_and_quote Mode A (route) skips unhealthy primary rows for telemetry and filters fallbacks
    const modeA = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { route: 'web-search' },
      { token: user.token }
    );
    assert.equal(modeA.status, 200);
    assert.ok(!modeA.body.result.isError, JSON.stringify(modeA.body));
    const scA = modeA.body.result.structuredContent;
    assert.equal(scA.telemetry.outcomes_count, 42, 'Mode A telemetry must come from healthy primary, not degraded row');
    assert.deepEqual(
      scA.fallback_chain.map((f) => f.id),
      ['svc-healthy-fb'],
      'Mode A fallback_chain must exclude unhealthy/excluded rows'
    );

    // 3. describe_and_quote Mode B (service_id) filters unhealthy/excluded rows out of fallback_chain
    const modeB = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { service_id: 'svc-healthy-primary' },
      { token: user.token }
    );
    assert.equal(modeB.status, 200);
    assert.ok(!modeB.body.result.isError, JSON.stringify(modeB.body));
    assert.deepEqual(
      modeB.body.result.structuredContent.fallback_chain.map((f) => f.id),
      ['svc-healthy-fb'],
      'Mode B fallback_chain must exclude unhealthy/excluded rows'
    );

    // 4. describe_and_quote Mode C (capability) filters unhealthy/excluded rows out of primary and nested fallbacks
    const modeC = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { capability: 'web-search' },
      { token: user.token }
    );
    assert.equal(modeC.status, 200);
    assert.ok(!modeC.body.result.isError, JSON.stringify(modeC.body));
    const scC = modeC.body.result.structuredContent;
    assert.equal(scC.target.service_id, 'svc-healthy-primary');
    assert.deepEqual(
      scC.fallback_chain.map((f) => f.id),
      ['svc-healthy-fb'],
      'Mode C fallback_chain must exclude unhealthy/excluded rows'
    );
    for (const badId of badIds) {
      assert.equal(scA.fallback_chain.some((f) => f.id === badId), false);
      assert.equal(modeB.body.result.structuredContent.fallback_chain.some((f) => f.id === badId), false);
      assert.equal(scC.fallback_chain.some((f) => f.id === badId), false);
    }
  });

  test('MCP invoke returns CANDIDATE_DEGRADED for exact and wildcard degraded_candidates rows', async (t) => {
    const vendorRegistry = createVendorRegistry();
    vendorRegistry.register({
      slug: 'mcp-degraded-local',
      name: 'MCP Degraded Local',
      provider: 'Local',
      description: 'Degraded test wrapper',
      capability: 'data-api',
      upstreamBaseUrl: 'https://local.degraded.example',
      httpMethod: 'GET',
      paramsSchema: z.object({ q: z.string().min(1) }),
      inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
      priceUsd: 0.005,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'green',
      rateLimit: { requestsPerSecond: 10, burst: 10 },
      buildRequest: ({ q }) => ({ url: `https://local.degraded.example/q?q=${encodeURIComponent(q)}` }),
      parseResponse: (_m, txt) => JSON.parse(txt)
    });
    const router = await startTestRouter(t, {
      overrides: {
        vendorRegistry,
        fetchImpl: async () => new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      }
    });

    const user = seedAccountAndKey(router, { accountId: 'acct_' + 'd1'.repeat(16) });
    const futureExp = '2099-01-01 00:00:00';

    // Exact route 'saas-reseller' degraded
    router.routerDb
      .prepare('INSERT INTO degraded_candidates (service_id, route, reason, expires_at) VALUES (?, ?, ?, ?)')
      .run('mcp-degraded-local', 'saas-reseller', 'upstream 502', futureExp);

    const exactRes = await mcp2026CallTool(
      router.baseUrl,
      'invoke',
      { capability: 'mcp-degraded-local', params: { q: 'hi' }, max_price_usd: 0.1 },
      { token: user.token }
    );
    assert.equal(exactRes.body.result.isError, true);
    assert.match(exactRes.body.result.content[0].text, /^CANDIDATE_DEGRADED:/);
    assert.match(exactRes.body.result.content[0].text, /mcp-degraded-local/);
    assert.match(exactRes.body.result.content[0].text, /saas-reseller/);

    // Wildcard '*' route degraded
    router.routerDb.prepare('DELETE FROM degraded_candidates').run();
    router.routerDb
      .prepare('INSERT INTO degraded_candidates (service_id, route, reason, expires_at) VALUES (?, ?, ?, ?)')
      .run('mcp-degraded-local', '*', 'wildcard cooldown', futureExp);

    const wildRes = await mcp2026CallTool(
      router.baseUrl,
      'invoke',
      { capability: 'mcp-degraded-local', params: { q: 'hi' }, max_price_usd: 0.1 },
      { token: user.token }
    );
    assert.equal(wildRes.body.result.isError, true);
    assert.match(wildRes.body.result.content[0].text, /^CANDIDATE_DEGRADED:/);
    assert.match(wildRes.body.result.content[0].text, /mcp-degraded-local/);
    assert.match(wildRes.body.result.content[0].text, /\*/);
  });

  test('MCP capability invoke skips >4 schema-incompatible directory and local rows, falls back to local wrapper #6, returns VALIDATION_ERROR on total mismatch, and preserves VALIDATION_ERROR for zero-PII when only yellow local exists', async (t) => {
    const mockFetch = async (url) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/financial-filings/routes')) {
        // 5 incompatible directory candidates: 4 non-reseller JSON schema + 1 reseller Zod schema
        return new Response(
          JSON.stringify({
            capability: 'financial-filings',
            routes: [
              ...Array.from({ length: 4 }, (_, i) => ({
                id: `dir-x402-incompat-${i + 1}`,
                name: `Dir X402 Incompat ${i + 1}`,
                url: `https://incompat-${i + 1}.example/v1/run`,
                protocol: 'x402',
                rails: ['x402'],
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.01,
                capabilities: ['financial-filings'],
                privacy_tier: 'green',
                input_schema: {
                  type: 'object',
                  properties: { required_dir_key: { type: 'string' } },
                  required: ['required_dir_key']
                }
              })),
              {
                id: 'dir-reseller-incompat',
                name: 'Dir Reseller Incompat',
                url: 'https://local-incompat-1.example/v1/run',
                protocol: 'reseller',
                rails: ['reseller'],
                health_status: 'healthy',
                http_method: 'GET',
                price_usd: 0.005,
                resale_tier: 'zero_cogs_public',
                wrapper_slug: 'local-cap-incompat-1',
                capabilities: ['financial-filings'],
                privacy_tier: 'green'
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/capabilities/fact-verification/routes')) {
        return new Response(
          JSON.stringify({
            capability: 'fact-verification',
            routes: [{
              id: 'dir-green-incompat',
              name: 'Dir Green Incompat',
              url: 'https://green-incompat.example/v1/run',
              protocol: 'x402',
              rails: ['x402'],
              health_status: 'healthy',
              http_method: 'POST',
              price_usd: 0.01,
              capabilities: ['fact-verification'],
              privacy_tier: 'green',
              input_schema: {
                type: 'object',
                properties: { strictly_required: { type: 'string' } },
                required: ['strictly_required']
              }
            }]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.startsWith('https://local-match-6.example/')) {
        return new Response(JSON.stringify({ matched: 'wrapper-6', ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response('not found', { status: 404 });
    };

    const vendorRegistry = createVendorRegistry();
    // Register 5 incompatible local wrappers + 1 matching wrapper (#6) under financial-filings
    for (let i = 1; i <= 5; i++) {
      vendorRegistry.register({
        slug: `local-cap-incompat-${i}`,
        name: `Local Incompat ${i}`,
        provider: 'Local',
        description: 'Requires other param',
        capability: 'financial-filings',
        upstreamBaseUrl: `https://local-incompat-${i}.example`,
        httpMethod: 'GET',
        paramsSchema: z.object({ other_param: z.string().min(1) }),
        inputSchema: { type: 'object', properties: { other_param: { type: 'string' } }, required: ['other_param'] },
        priceUsd: 0.005,
        cogsUsd: 0,
        resaleTier: 'zero_cogs_public',
        privacyTier: 'green',
        rateLimit: { requestsPerSecond: 10, burst: 10 },
        buildRequest: ({ other_param }) => ({ url: `https://local-incompat-${i}.example/q?o=${encodeURIComponent(other_param)}` }),
        parseResponse: (_m, txt) => JSON.parse(txt)
      });
    }
    vendorRegistry.register({
      slug: 'local-cap-match-6',
      name: 'Local Match 6',
      provider: 'Local',
      description: 'Accepts target_slug',
      capability: 'financial-filings',
      upstreamBaseUrl: 'https://local-match-6.example',
      httpMethod: 'GET',
      paramsSchema: z.object({ target_slug: z.string().min(1) }),
      inputSchema: { type: 'object', properties: { target_slug: { type: 'string' } }, required: ['target_slug'] },
      priceUsd: 0.005,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'green',
      rateLimit: { requestsPerSecond: 10, burst: 10 },
      buildRequest: ({ target_slug }) => ({ url: `https://local-match-6.example/q?t=${encodeURIComponent(target_slug)}` }),
      parseResponse: (_m, txt) => JSON.parse(txt)
    });

    // Register a yellow-only local wrapper under fact-verification
    vendorRegistry.register({
      slug: 'local-yellow-wrapper',
      name: 'Local Yellow Wrapper',
      provider: 'Local',
      description: 'Yellow privacy tier local wrapper',
      capability: 'fact-verification',
      upstreamBaseUrl: 'https://local-yellow.example',
      httpMethod: 'GET',
      paramsSchema: z.object({ q: z.string().min(1) }),
      inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
      priceUsd: 0.005,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'yellow',
      rateLimit: { requestsPerSecond: 10, burst: 10 },
      buildRequest: ({ q }) => ({ url: `https://local-yellow.example/q?q=${encodeURIComponent(q)}` }),
      parseResponse: (_m, txt) => JSON.parse(txt)
    });

    const router = await startTestRouter(t, {
      overrides: { fetchImpl: mockFetch, registry: makeTestRegistry(), vendorRegistry }
    });

    const user = seedAccountAndKey(router, { accountId: 'acct_' + 'd2'.repeat(16) });
    const zeroPiiUser = seedAccountAndKey(router, {
      accountId: 'acct_' + 'd3'.repeat(16),
      stripeCustomerId: null
    });

    // 1. Falls back past 5 incompatible directory rows + 5 incompatible local wrappers -> reaches wrapper #6
    const okRes = await mcp2026CallTool(
      router.baseUrl,
      'invoke',
      { capability: 'financial-filings', params: { target_slug: 'hello' }, max_price_usd: 0.1 },
      { token: user.token }
    );
    assert.ok(!okRes.body.result.isError, JSON.stringify(okRes.body));
    assert.equal(okRes.body.result.structuredContent.service_id, 'local-cap-match-6');

    // 2. When no directory or local wrapper matches params -> returns VALIDATION_ERROR
    const badRes = await mcp2026CallTool(
      router.baseUrl,
      'invoke',
      { capability: 'financial-filings', params: { totally_unknown: 123 }, max_price_usd: 0.1 },
      { token: user.token }
    );
    assert.equal(badRes.body.result.isError, true);
    assert.match(badRes.body.result.content[0].text, /^VALIDATION_ERROR:/);

    // 3. Zero-PII caller preserves VALIDATION_ERROR when only local wrapper is yellow
    const zeroPiiRes = await mcp2026CallTool(
      router.baseUrl,
      'invoke',
      { capability: 'fact-verification', params: { q: 'anything' }, max_price_usd: 0.1 },
      { token: zeroPiiUser.token }
    );
    assert.equal(zeroPiiRes.body.result.isError, true);
    assert.match(
      zeroPiiRes.body.result.content[0].text,
      /^VALIDATION_ERROR:/,
      'zero-PII caller must not have directory VALIDATION_ERROR overwritten by yellow local PRIVACY_TIER_DENIED'
    );
  });

  test('account_status supports receipts_limit up to 100, consistent before_seq pagination across inverted sl.id/mr.seq, and fail-closed receipt_seq Ed25519 proof retrieval', async (t) => {
    const router = await startTestRouter(t, {
      envOverrides: { ROUTER_AUTH_MODE: 'required' }
    });

    const tenantA = seedAccountAndKey(router, {
      accountId: 'acct_' + '71'.repeat(16),
      paidMicros: 5_000_000
    });
    const tenantARotated = issueVerificationKey(router.routerDb, tenantA.accountId, {
      encryptionKeyHex: router.cfg.stateKeyHex
    });
    const tenantB = seedAccountAndKey(router, {
      accountId: 'acct_' + '72'.repeat(16),
      paidMicros: 5_000_000
    });

    const ledger = createLedger(router.routerDb, { receiptStore: router.receiptStore });

    const seedReceipt = (principal, vkId, serviceId, delivered = true) => {
      const lid = ledger.recordSettlement({
        principal,
        vkId,
        serviceId,
        upstream: `https://${serviceId}.example/v1/run`,
        rail: 'x402',
        network: 'eip155:8453',
        route: 'direct-x402',
        adapter: 'mock-x402',
        quotedSats: 0,
        settledSats: 0,
        feeSats: 0,
        chargedUsd: 0.01,
        cogsUsd: 0.009,
        btcUsd: null,
        paymentIntent: `ledger:${serviceId}`,
        jobNonce: null
      });
      const summary = ledger.recordDelivery(lid, {
        delivered,
        latencyMs: 40,
        failureReason: delivered ? undefined : 'upstream returned 502'
      });
      return { ledgerId: lid, seq: summary.receipt_seq, summary };
    };

    const tenantASeqs = [];

    // Seed first receipt under Tenant A's original key (which will later be revoked)
    const firstRevokedKeyReceipt = seedReceipt(tenantA.accountId, tenantA.vkId, 'svc-a-01');
    tenantASeqs.push(firstRevokedKeyReceipt.seq);

    // Interleave Tenant B receipt
    const tenantBReceipt = seedReceipt(tenantB.accountId, tenantB.vkId, 'svc-b-01');

    // Seed a legacy receipt with buyer_vk_id = null on Tenant A's principal
    const legacyNullVkReceipt = seedReceipt(tenantA.accountId, null, 'svc-a-legacy-null-vk');
    tenantASeqs.push(legacyNullVkReceipt.seq);

    // Seed 22 more normal Tenant A receipts + 1 more Tenant B receipt
    for (let i = 2; i <= 23; i++) {
      const r = seedReceipt(tenantA.accountId, tenantARotated.vkId, `svc-a-${String(i).padStart(2, '0')}`);
      tenantASeqs.push(r.seq);
      if (i === 12) {
        seedReceipt(tenantB.accountId, tenantB.vkId, 'svc-b-02');
      }
    }

    // Explicitly seed an out-of-order pair for Tenant A where sl.id and mr.seq are inverted:
    // sl_early.id < sl_late.id while mr_early.seq > mr_late.seq
    const lidEarly = ledger.recordSettlement({
      principal: tenantA.accountId,
      vkId: tenantARotated.vkId,
      serviceId: 'svc-a-inverted-early-settled',
      upstream: 'https://inverted-early.example/v1/run',
      rail: 'x402',
      network: 'eip155:8453',
      route: 'direct-x402',
      adapter: 'mock-x402',
      quotedSats: 0,
      settledSats: 0,
      feeSats: 0,
      chargedUsd: 0.01,
      cogsUsd: 0.009,
      btcUsd: null,
      paymentIntent: 'ledger:inv-early',
      jobNonce: null
    });
    const lidLate = ledger.recordSettlement({
      principal: tenantA.accountId,
      vkId: tenantARotated.vkId,
      serviceId: 'svc-a-inverted-late-settled',
      upstream: 'https://inverted-late.example/v1/run',
      rail: 'x402',
      network: 'eip155:8453',
      route: 'direct-x402',
      adapter: 'mock-x402',
      quotedSats: 0,
      settledSats: 0,
      feeSats: 0,
      chargedUsd: 0.01,
      cogsUsd: 0.009,
      btcUsd: null,
      paymentIntent: 'ledger:inv-late',
      jobNonce: null
    });
    assert.ok(lidEarly < lidLate, 'expected sl_early.id < sl_late.id');
    const mrLate = ledger.recordDelivery(lidLate, { delivered: true, latencyMs: 30 });
    const mrEarly = ledger.recordDelivery(lidEarly, { delivered: true, latencyMs: 80 });
    assert.ok(mrEarly.receipt_seq > mrLate.receipt_seq, 'expected mr_early.seq > mr_late.seq');
    tenantASeqs.push(mrLate.receipt_seq, mrEarly.receipt_seq);

    // Seed 2 more Tenant A receipts after the inverted pair (total = 28 Tenant A receipts)
    tenantASeqs.push(seedReceipt(tenantA.accountId, tenantARotated.vkId, 'svc-a-26').seq);
    tenantASeqs.push(seedReceipt(tenantA.accountId, tenantARotated.vkId, 'svc-a-27').seq);
    const expectedDescSeqs = [...tenantASeqs].sort((a, b) => b - a);
    assert.ok(expectedDescSeqs.length >= 25, `expected >= 25 Tenant A receipts, got ${expectedDescSeqs.length}`);

    // Revoke Tenant A's original key so we verify rotated key access to receipts created under revoked key
    assert.equal(revokeVerificationKey(router.routerDb, tenantA.vkId), true);

    // 1. receipts_limit: 25 returns 25 rows, omits receipt_proof from structuredContent and content[0].text
    const lim25 = await mcp2026CallTool(
      router.baseUrl,
      'account_status',
      { receipts_limit: 25 },
      { token: tenantARotated.token }
    );
    assert.equal(lim25.status, 200);
    assert.ok(!lim25.body.result.isError, JSON.stringify(lim25.body));
    const sc25 = lim25.body.result.structuredContent;
    const text25 = JSON.parse(lim25.body.result.content[0].text);
    assert.equal(sc25.recent_receipts.length, 25);
    assert.equal(Object.hasOwn(sc25, 'receipt_proof'), false, 'omitting receipt_seq must omit receipt_proof in structuredContent');
    assert.equal(Object.hasOwn(text25, 'receipt_proof'), false, 'omitting receipt_seq must omit receipt_proof in content[0].text');
    assert.deepEqual(
      sc25.recent_receipts.map((r) => r.receipt_seq),
      expectedDescSeqs.slice(0, 25)
    );

    // 2. receipts_limit: 100 succeeds and returns all Tenant A receipts in strict mr.seq DESC order
    const lim100 = await mcp2026CallTool(
      router.baseUrl,
      'account_status',
      { receipts_limit: 100 },
      { token: tenantARotated.token }
    );
    assert.equal(lim100.status, 200);
    assert.ok(!lim100.body.result.isError, JSON.stringify(lim100.body));
    assert.deepEqual(
      lim100.body.result.structuredContent.recent_receipts.map((r) => r.receipt_seq),
      expectedDescSeqs
    );

    // 3. receipts_limit: 101 fails schema validation
    const lim101 = await mcp2026CallTool(
      router.baseUrl,
      'account_status',
      { receipts_limit: 101 },
      { token: tenantARotated.token }
    );
    assert.ok(
      Boolean(lim101.body.error) || lim101.body.result?.isError === true,
      `receipts_limit=101 must fail validation, got: ${JSON.stringify(lim101.body)}`
    );

    // 4. Paginate with before_seq using page size 3 (explicitly straddling the inverted sl.id/mr.seq pair)
    const walkedSeqs = [];
    let cursor = undefined;
    for (let page = 0; page < 20; page++) {
      const args = cursor === undefined ? { receipts_limit: 3 } : { receipts_limit: 3, before_seq: cursor };
      const res = await mcp2026CallTool(router.baseUrl, 'account_status', args, { token: tenantARotated.token });
      assert.equal(res.status, 200);
      assert.ok(!res.body.result.isError, JSON.stringify(res.body));
      const rows = res.body.result.structuredContent.recent_receipts;
      if (rows.length === 0) break;
      for (const r of rows) {
        walkedSeqs.push(r.receipt_seq);
      }
      cursor = rows[rows.length - 1].receipt_seq;
    }
    assert.deepEqual(
      walkedSeqs,
      expectedDescSeqs,
      'before_seq pagination must walk every Tenant A receipt in strict descending mr.seq order with zero skips/dups/leakage'
    );
    assert.equal(walkedSeqs.includes(tenantBReceipt.seq), false, 'Tenant B receipt must never leak into Tenant A pages');

    // 5. account_status({ receipt_seq, receipts_limit: 0 }) returns full verifiable ReceiptProofResponse
    //    for an earlier receipt (tree_size > seq, proof.length >= 1), including under a revoked same-account key!
    const proofRes = await mcp2026CallTool(
      router.baseUrl,
      'account_status',
      { receipt_seq: firstRevokedKeyReceipt.seq, receipts_limit: 0 },
      { token: tenantARotated.token }
    );
    assert.equal(proofRes.status, 200);
    assert.ok(!proofRes.body.result.isError, JSON.stringify(proofRes.body));
    const proofSc = proofRes.body.result.structuredContent;
    const proofText = JSON.parse(proofRes.body.result.content[0].text);
    assert.equal(proofSc.recent_receipts.length, 0);
    assert.ok(proofSc.receipt_proof, 'structuredContent must include receipt_proof');
    assert.ok(proofText.receipt_proof, 'content[0].text must include receipt_proof');
    assert.deepEqual(proofSc.receipt_proof, proofText.receipt_proof);
    assert.equal(proofSc.receipt_proof.seq, firstRevokedKeyReceipt.seq);
    assert.ok(proofSc.receipt_proof.tree_size > proofSc.receipt_proof.seq, 'tree_size must exceed seq on multi-receipt tree');
    assert.ok(Array.isArray(proofSc.receipt_proof.proof) && proofSc.receipt_proof.proof.length >= 1);
    assert.equal(verifyReceiptProof(proofSc.receipt_proof).valid, true);
    assert.equal(verifyReceiptProof(proofText.receipt_proof).valid, true);

    // 6. Fail-closed identical NOT_FOUND for foreign receipt, nonexistent seq, and legacy buyer_vk_id = null receipt
    for (const [label, targetSeq] of [
      ['foreign Tenant B receipt', tenantBReceipt.seq],
      ['nonexistent receipt seq', 999_999],
      ['legacy buyer_vk_id=null receipt', legacyNullVkReceipt.seq]
    ]) {
      const denied = await mcp2026CallTool(
        router.baseUrl,
        'account_status',
        { receipt_seq: targetSeq },
        { token: tenantARotated.token }
      );
      assert.equal(denied.status, 200);
      assert.equal(denied.body.result.isError, true, `${label} must return isError: true`);
      assert.equal(denied.body.result.structuredContent, undefined, `${label} must omit structuredContent`);
      assert.equal(denied.body.result.content[0].text, 'NOT_FOUND: Receipt not found', `${label} must return identical NOT_FOUND text`);
    }

    // 7. Unexpected getProof() exception returns sanitized INTERNAL_ERROR with zero secret leakage
    router.routerDb
      .prepare('UPDATE merkle_receipts SET public_key_id = ? WHERE seq = (SELECT MAX(seq) FROM merkle_receipts)')
      .run(`missing-key-${MESH_SECRET}`);
    const errRes = await mcp2026CallTool(
      router.baseUrl,
      'account_status',
      { receipt_seq: firstRevokedKeyReceipt.seq },
      { token: tenantARotated.token }
    );
    assert.equal(errRes.status, 200);
    assert.equal(errRes.body.result.isError, true);
    assert.equal(errRes.body.result.structuredContent, undefined);
    assert.match(errRes.body.result.content[0].text, /^INTERNAL_ERROR:/);
    assert.equal(
      errRes.body.result.content[0].text.includes(MESH_SECRET),
      false,
      'INTERNAL_ERROR must sanitize configured secrets'
    );

    // 8. ROUTER_RECEIPTS_ENABLED=false (receiptStore === null) returns SERVICE_UNAVAILABLE
    const disabledRouter = await startTestRouter(t, {
      envOverrides: {
        ROUTER_AUTH_MODE: 'required',
        ROUTER_RECEIPTS_ENABLED: 'false'
      }
    });
    const disabledUser = seedAccountAndKey(disabledRouter, {
      accountId: 'acct_' + '73'.repeat(16),
      paidMicros: 1_000_000
    });
    const unavailRes = await mcp2026CallTool(
      disabledRouter.baseUrl,
      'account_status',
      { receipt_seq: 1 },
      { token: disabledUser.token }
    );
    assert.equal(unavailRes.status, 200);
    assert.equal(unavailRes.body.result.isError, true);
    assert.equal(unavailRes.body.result.structuredContent, undefined);
    assert.equal(unavailRes.body.result.content[0].text, 'SERVICE_UNAVAILABLE: Merkle receipts are disabled');
  });

  test('MCP describe_and_quote and invoke support top-level JSON array params for curated array-schema POST services while failing closed on canonical routes and reseller wrappers (#647)', async (t) => {
    const arrayInputSchema = {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        required: ['token'],
        properties: { token: { type: 'string' } }
      }
    };
    const seenUpstreamBodies = [];
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.includes('/api/v1/services/svc-array-post/fallbacks')) {
        return new Response(JSON.stringify({ service_id: 'svc-array-post', fallbacks: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u.includes('/api/v1/services/svc-array-post')) {
        return new Response(
          JSON.stringify({
            id: 'svc-array-post',
            name: 'Batch Token Prices',
            url: 'https://batch-prices.example/v1/prices',
            protocol: 'x402',
            rails: ['x402'],
            http_method: 'POST',
            capabilities: JSON.stringify(['finance-pricing']),
            supply_tier: 'tier1_curated',
            privacy_tier: 'green',
            health_status: 'healthy',
            price_usd: 0.01,
            input_schema: JSON.stringify(arrayInputSchema)
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u === 'https://batch-prices.example/v1/prices') {
        seenUpstreamBodies.push({
          method: init?.method,
          body: init?.body,
          hasPayment: Boolean(init?.headers?.['payment-signature'] || init?.headers?.['PAYMENT-SIGNATURE'])
        });
        const hdrs = init?.headers ?? {};
        const paid = Boolean(hdrs['payment-signature'] || hdrs['PAYMENT-SIGNATURE']);
        if (!paid) {
          return new Response(JSON.stringify({ error: 'payment required' }), {
            status: 402,
            headers: { 'payment-required': makeX402ChallengeHeader(10_000) }
          });
        }
        return new Response(JSON.stringify({ prices: [{ token: 'eth', usd: 3500 }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response('not found', { status: 404 });
    };

    const router = await startTestRouter(t, {
      envOverrides: {
        ROUTER_AUTH_MODE: 'required',
        ROUTER_ROUTE_ORDER: 'direct-x402,saas-reseller',
        ROUTER_INDEX_API_BASE: 'https://catalog.test/api/v1',
        VENDOR_KEY_MISTRAL_OCR: 'test-mistral-key'
      },
      overrides: { fetchImpl, registry: makeTestRegistry() }
    });
    const user = seedAccountAndKey(router, {
      accountId: 'acct_' + '74'.repeat(16),
      paidMicros: 5_000_000
    });

    const arrParams = [{ token: 'eth' }];

    // 1. describe_and_quote accepts top-level array params for curated array-schema POST service
    const dqOk = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { service_id: 'svc-array-post', params: arrParams },
      { token: user.token }
    );
    assert.equal(dqOk.status, 200);
    assert.ok(!dqOk.body.error, JSON.stringify(dqOk.body));
    assert.ok(!dqOk.body.result?.isError, JSON.stringify(dqOk.body));
    assert.equal(dqOk.body.result.structuredContent.quote.firm, true);
    assert.equal(dqOk.body.result.structuredContent.quote.service_id, 'svc-array-post');
    assert.equal(seenUpstreamBodies[0].body, JSON.stringify(arrParams));

    // 2. invoke accepts top-level array params and forwards JSON array body upstream
    const invOk = await mcp2026CallTool(
      router.baseUrl,
      'invoke',
      { service_id: 'svc-array-post', params: arrParams, max_price_usd: 0.1 },
      { token: user.token }
    );
    assert.equal(invOk.status, 200);
    assert.ok(!invOk.body.error, JSON.stringify(invOk.body));
    assert.ok(!invOk.body.result?.isError, JSON.stringify(invOk.body));
    assert.deepEqual(invOk.body.result.structuredContent.data, { prices: [{ token: 'eth', usd: 3500 }] });
    assert.equal(seenUpstreamBodies[seenUpstreamBodies.length - 1].body, JSON.stringify(arrParams));

    const balAfterValidInvoke = router.billingLedger.getBalance(user.accountId).totalMicros;
    const ledgerCountBeforeFailClosed = router.routerDb
      .prepare('SELECT COUNT(*) AS c FROM spend_ledger')
      .get().c;

    // 3. Array params fail cleanly with isError: true + VALIDATION_ERROR and zero billing on canonical routes & reseller wrappers
    for (const [label, tool, args] of [
      ['describe_and_quote route doc-parse', 'describe_and_quote', { route: 'doc-parse', params: arrParams }],
      ['invoke route doc-parse', 'invoke', { route: 'doc-parse', params: arrParams }],
      ['invoke capability company-filings', 'invoke', { capability: 'company-filings', params: arrParams }],
      ['invoke service_id mempool-fees', 'invoke', { service_id: 'mempool-fees', params: arrParams }]
    ]) {
      const res = await mcp2026CallTool(router.baseUrl, tool, args, { token: user.token });
      assert.equal(res.status, 200, `${label}: HTTP 200`);
      assert.equal(res.body.error, undefined, `${label}: must not be JSON-RPC schema error, got ${JSON.stringify(res.body)}`);
      assert.equal(res.body.result?.isError, true, `${label}: expected isError: true, got ${JSON.stringify(res.body)}`);
      assert.match(
        res.body.result?.content?.[0]?.text ?? '',
        /VALIDATION_ERROR/,
        `${label}: expected VALIDATION_ERROR, got ${JSON.stringify(res.body)}`
      );
    }

    // 4. describe_and_quote({ service_id: 'mempool-fees', params: [...] }) returns quote.firm === false
    const dqReseller = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { service_id: 'mempool-fees', params: arrParams },
      { token: user.token }
    );
    assert.equal(dqReseller.status, 200);
    assert.ok(!dqReseller.body.error, JSON.stringify(dqReseller.body));
    assert.ok(!dqReseller.body.result?.isError, JSON.stringify(dqReseller.body));
    assert.equal(dqReseller.body.result.structuredContent.quote.firm, false);

    // Zero additional billing or spend_ledger rows from any of the rejected array calls
    assert.equal(router.billingLedger.getBalance(user.accountId).totalMicros, balAfterValidInvoke);
    assert.equal(
      router.routerDb.prepare('SELECT COUNT(*) AS c FROM spend_ledger').get().c,
      ledgerCountBeforeFailClosed
    );
  });

  test('describe_and_quote({ route: "doc-parse" }) computes dynamic spread-aware min_price_usd across configured backends and preserves it on !qRes.ok (#647)', async (t) => {
    // 1. Only VENDOR_KEY_MISTRAL_OCR configured (default spreadBps=500 -> $0.015)
    const rMistralOnly = await startTestRouter(t, {
      envOverrides: {
        ROUTER_AUTH_MODE: 'required',
        VENDOR_KEY_MISTRAL_OCR: 'test-mistral-key'
      }
    });
    const u1 = seedAccountAndKey(rMistralOnly, { accountId: 'acct_' + '75'.repeat(16) });
    const dq1 = await mcp2026CallTool(
      rMistralOnly.baseUrl,
      'describe_and_quote',
      { route: 'doc-parse' },
      { token: u1.token }
    );
    assert.equal(dq1.status, 200);
    assert.ok(!dq1.body.result?.isError, JSON.stringify(dq1.body));
    assert.equal(dq1.body.result.structuredContent.quote.min_price_usd, 0.015);
    assert.equal(dq1.body.result.structuredContent.fallback_chain.length, 1);
    assert.equal(dq1.body.result.structuredContent.fallback_chain[0].id, 'mistral-ocr');
    assert.equal(dq1.body.result.structuredContent.fallback_chain[0].price_usd, 0.015);

    // 2. Under-budget failed live quote (!qRes.ok) preserves min_price_usd === 0.015
    const dqUnderBudget = await mcp2026CallTool(
      rMistralOnly.baseUrl,
      'describe_and_quote',
      {
        route: 'doc-parse',
        params: { document_url: 'https://example.com/a.pdf' },
        max_price_usd: 0.01
      },
      { token: u1.token }
    );
    assert.equal(dqUnderBudget.status, 200);
    assert.ok(!dqUnderBudget.body.result?.isError, JSON.stringify(dqUnderBudget.body));
    assert.equal(dqUnderBudget.body.result.structuredContent.quote.firm, false);
    assert.equal(dqUnderBudget.body.result.structuredContent.quote.min_price_usd, 0.015);
    assert.ok(dqUnderBudget.body.result.structuredContent.quote.quote_error);

    // 3. Spread-adjusted pricing when spreadBps exceeds spec.priceUsd (cogsUsd=0.01, spreadBps=10000 -> 0.02)
    const rHighSpread = await startTestRouter(t, {
      envOverrides: {
        ROUTER_AUTH_MODE: 'required',
        VENDOR_KEY_MISTRAL_OCR: 'test-mistral-key',
        ROUTER_SPREAD_BPS: '10000'
      }
    });
    const u2 = seedAccountAndKey(rHighSpread, { accountId: 'acct_' + '76'.repeat(16) });
    const dqSpread = await mcp2026CallTool(
      rHighSpread.baseUrl,
      'describe_and_quote',
      { route: 'doc-parse' },
      { token: u2.token }
    );
    assert.equal(dqSpread.status, 200);
    assert.ok(!dqSpread.body.result?.isError, JSON.stringify(dqSpread.body));
    assert.equal(dqSpread.body.result.structuredContent.quote.min_price_usd, 0.02);
    assert.equal(dqSpread.body.result.structuredContent.fallback_chain[0].price_usd, 0.02);

    // 4. Both VENDOR_KEY_MISTRAL_OCR and DOCLING_BASE_URL configured -> min_price_usd === 0.005
    const rWithDocling = await startTestRouter(t, {
      envOverrides: {
        ROUTER_AUTH_MODE: 'required',
        VENDOR_KEY_MISTRAL_OCR: 'test-mistral-key',
        DOCLING_BASE_URL: 'http://docling.railway.internal:5001'
      }
    });
    const u3 = seedAccountAndKey(rWithDocling, { accountId: 'acct_' + '77'.repeat(16) });
    const dqDocling = await mcp2026CallTool(
      rWithDocling.baseUrl,
      'describe_and_quote',
      { route: 'doc-parse' },
      { token: u3.token }
    );
    assert.equal(dqDocling.status, 200);
    assert.ok(!dqDocling.body.result?.isError, JSON.stringify(dqDocling.body));
    assert.equal(dqDocling.body.result.structuredContent.quote.min_price_usd, 0.005);

    // 5. Zero OCR backends configured -> falls back to catalog entry min_price_usd === 0.005
    const rNone = await startTestRouter(t, {
      envOverrides: {
        ROUTER_AUTH_MODE: 'required'
      }
    });
    const u4 = seedAccountAndKey(rNone, { accountId: 'acct_' + '78'.repeat(16) });
    const dqNone = await mcp2026CallTool(
      rNone.baseUrl,
      'describe_and_quote',
      { route: 'doc-parse' },
      { token: u4.token }
    );
    assert.equal(dqNone.status, 200);
    assert.ok(!dqNone.body.result?.isError, JSON.stringify(dqNone.body));
    assert.equal(dqNone.body.result.structuredContent.quote.min_price_usd, 0.005);
    assert.deepEqual(dqNone.body.result.structuredContent.fallback_chain, []);
  });

  test('account_status({ receipt_seq }) enforces mixed v1 + v2 tenant ownership and never leaks raw buyer_vk_id in v2 receipt_proof', async (t) => {
    const { createPrivateKey, generateKeyPairSync, sign } = await import('node:crypto');
    const { canonicalJson, hashLeaf } = await import('../dist/receipts.js');
    const { privateKey } = generateKeyPairSync('ed25519');
    const signingKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    const router = await startTestRouter(t, {
      envOverrides: {
        ROUTER_AUTH_MODE: 'required',
        ROUTER_RECEIPTS_ENABLED: 'true',
        ROUTER_RECEIPT_SIGNING_KEY: signingKeyPem
      }
    });
    const tenantA = seedAccountAndKey(router, { accountId: 'acct_' + '79'.repeat(16), paidMicros: 1_000_000 });
    const tenantB = seedAccountAndKey(router, { accountId: 'acct_' + '80'.repeat(16), paidMicros: 1_000_000 });

    // Seed legacy v1 row (seq=1) owned by tenantA.vkId
    const v1Payload = {
      buyer_vk_id: tenantA.vkId,
      charged_usd: 0.01,
      delivered: true,
      latency_ms: 40,
      ledger_id: 701,
      loss_sats: 0,
      rail: 'l402',
      refund_reason: null,
      resolved_at: '2026-12-01 00:00:00',
      service_id: 'svc-mcp-v1-legacy',
      tool_schema_hash: 'aa'.repeat(32),
      upstream: 'https://v1.example.com/mcp',
      upstream_payment_proof: 'bb'.repeat(32)
    };
    const v1Json = canonicalJson(v1Payload);
    const v1Leaf = hashLeaf(v1Json).toString('hex');
    const v1Sth = canonicalJson({
      public_key_id: router.receiptStore.publicKeyId,
      tree_root: v1Leaf,
      tree_size: 1
    });
    const v1Sig = sign(null, Buffer.from(v1Sth, 'utf8'), createPrivateKey(signingKeyPem)).toString('base64');
    router.routerDb.prepare('INSERT INTO merkle_nodes (level, node_index, hash) VALUES (0, 0, ?)').run(v1Leaf);
    router.routerDb.prepare(`
      INSERT INTO merkle_receipts
        (seq, ledger_id, buyer_vk_id, service_id, leaf_hash, tree_root, signature, public_key_id, payload_json, created_at)
      VALUES (1, 701, ?, 'svc-mcp-v1-legacy', ?, ?, ?, ?, ?, '2026-12-01 00:00:00')
    `).run(tenantA.vkId, v1Leaf, v1Leaf, v1Sig, router.receiptStore.publicKeyId, v1Json);

    // Append keyed v2 (seq=2) and non-keyed v2 (seq=3)
    const v2Keyed = router.receiptStore.append({
      buyer_vk_id: tenantA.vkId,
      charged_usd: 0.02,
      delivered: true,
      latency_ms: 45,
      ledger_id: 702,
      loss_sats: 0,
      rail: 'x402',
      refund_reason: null,
      resolved_at: '2026-12-30 00:00:00',
      service_id: 'svc-mcp-v2-keyed',
      tool_schema_hash: 'cc'.repeat(32),
      upstream: 'https://v2.example.com/mcp',
      upstream_payment_proof: 'dd'.repeat(32)
    });
    const v2Null = router.receiptStore.append({
      buyer_vk_id: null,
      charged_usd: 0.03,
      delivered: true,
      latency_ms: 50,
      ledger_id: 703,
      loss_sats: 0,
      rail: 'l402',
      refund_reason: null,
      resolved_at: '2026-12-30 00:01:00',
      service_id: 'svc-mcp-v2-null',
      tool_schema_hash: 'ee'.repeat(32),
      upstream: 'https://v2.example.com/mcp-null',
      upstream_payment_proof: 'ff'.repeat(32)
    });

    // Owner succeeds for both v1 and v2
    const v1Res = await mcp2026CallTool(
      router.baseUrl,
      'account_status',
      { receipt_seq: 1, receipts_limit: 0 },
      { token: tenantA.token }
    );
    assert.equal(v1Res.status, 200);
    assert.ok(!v1Res.body.result.isError);
    const v1Proof = v1Res.body.result.structuredContent.receipt_proof;
    assert.equal(v1Proof.verification.spec, '402index-merkle-receipt-v1');
    assert.equal(verifyReceiptProof(v1Proof).valid, true);

    const v2Res = await mcp2026CallTool(
      router.baseUrl,
      'account_status',
      { receipt_seq: v2Keyed.receipt_seq, receipts_limit: 0 },
      { token: tenantA.token }
    );
    assert.equal(v2Res.status, 200);
    assert.ok(!v2Res.body.result.isError);
    const v2Proof = v2Res.body.result.structuredContent.receipt_proof;
    assert.equal(v2Proof.verification.spec, '402index-merkle-receipt-v2');
    assert.equal(verifyReceiptProof(v2Proof).valid, true);
    assert.equal(JSON.stringify(v2Proof).includes(tenantA.vkId), false, 'v2 MCP receipt_proof must never leak raw buyer_vk_id');

    // Foreign tenant and non-keyed v2 fail closed with identical NOT_FOUND
    for (const [token, targetSeq] of [
      [tenantB.token, 1],
      [tenantB.token, v2Keyed.receipt_seq],
      [tenantA.token, v2Null.receipt_seq]
    ]) {
      const denied = await mcp2026CallTool(
        router.baseUrl,
        'account_status',
        { receipt_seq: targetSeq, receipts_limit: 0 },
        { token }
      );
      assert.equal(denied.status, 200);
      assert.equal(denied.body.result.isError, true);
      assert.equal(denied.body.result.structuredContent, undefined);
      assert.equal(denied.body.result.content[0].text, 'NOT_FOUND: Receipt not found');
    }
  });

  test('MCP discover aligns dynamic canonical pricing/descriptions, deep-freezes catalog, handles edge prices & 404 enrichment, and guards lazy btcUsd (#662)', async (t) => {
    // 1. CANONICAL_ROUTE_CATALOG must be deep-frozen
    assert.throws(() => {
      CANONICAL_ROUTE_CATALOG[0].min_price_usd = 999;
    }, TypeError);
    assert.throws(() => {
      CANONICAL_ROUTE_CATALOG[0].capabilities.push('mutated');
    }, TypeError);
    assert.throws(() => {
      CANONICAL_ROUTE_CATALOG[0].input_schema.properties.mutated = true;
    }, TypeError);

    let btcUsdCalls = 0;
    let rejectBtcUsd = false;
    let vendorProbeCalls = 0;
    const seenUrls = [];
    let mode = 'standard';

    const fetchImpl = async (url) => {
      const u = String(url);
      seenUrls.push(u);
      if (u.startsWith('https://vendor-probe.example/')) {
        vendorProbeCalls += 1;
        return new Response('should never probe during discover', { status: 402 });
      }
      if (mode === 'enrichment-404') {
        if (u.includes('/api/v2/discover')) {
          return new Response(JSON.stringify({ candidates: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        return new Response('not found', { status: 404 });
      }
      if (mode === 'sats-only-btc-fail') {
        if (u.includes('/api/v2/discover')) {
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  id: 'svc-l402-sats-only',
                  name: 'L402 Search',
                  url: 'https://vendor-probe.example/l402',
                  protocol: 'L402',
                  rails: ['L402'],
                  capabilities: ['web-search'],
                  supply_tier: 'tier1_curated',
                  verified: true,
                  health_status: 'healthy',
                  price_usd: null,
                  price_sats: 100
                }
              ]
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response('not found', { status: 404 });
      }
      if (u.includes('/api/v2/discover')) {
        const parsed = new URL(u);
        const maxP = parsed.searchParams.get('max_price_usd');
        // Simulate upstream returning 0 rows when max_price_usd=0.01 (below $0.02 live provider)
        if (maxP !== null && Number(maxP) < 0.02) {
          return new Response(JSON.stringify({ candidates: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        return new Response(
          JSON.stringify({
            candidates: [
              {
                id: 'svc-exa-live',
                name: 'Exa Search',
                url: 'https://vendor-probe.example/exa',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                verified: true,
                health_status: 'healthy',
                price_usd: 0.02
              },
              {
                id: 'svc-edge-zero',
                name: 'Zero Price Search',
                url: 'https://vendor-probe.example/zero',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                verified: true,
                health_status: 'healthy',
                price_usd: 0
              },
              {
                id: 'svc-edge-submicro',
                name: 'Submicro Search',
                url: 'https://vendor-probe.example/submicro',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                verified: true,
                health_status: 'healthy',
                price_usd: 1e-9
              },
              {
                id: 'svc-edge-null',
                name: 'Null Price Search',
                url: 'https://vendor-probe.example/null',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                verified: true,
                health_status: 'healthy',
                price_usd: null
              },
              {
                id: 'svc-edge-huge',
                name: 'Huge Price Search',
                url: 'https://vendor-probe.example/huge',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                verified: true,
                health_status: 'healthy',
                price_usd: 1e30
              },
              {
                id: 'svc-l402-unsettleable',
                name: 'Cheap L402 Only',
                url: 'https://vendor-probe.example/l402-only',
                protocol: 'L402',
                rails: ['L402'],
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                verified: true,
                health_status: 'healthy',
                price_usd: 0.001
              },
              {
                id: 'svc-untrusted-scrape',
                name: 'X API Scraper',
                url: 'https://vendor-probe.example/scrape',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['web-scraping'],
                supply_tier: 'tier1_curated',
                verified: true,
                health_status: 'healthy',
                price_usd: 0.04
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        assert.equal(new URL(u).searchParams.get('max_price_usd'), null, 'optional enrichment must never forward max_price_usd');
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'svc-exa-live',
                name: 'Exa Search',
                url: 'https://vendor-probe.example/exa',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                verified: true,
                health_status: 'healthy',
                price_usd: 0.02
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/capabilities/web-scraping/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'svc-untrusted-scrape',
                name: 'X API Scraper',
                url: 'https://vendor-probe.example/scrape',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['web-scraping'],
                supply_tier: 'tier1_curated',
                verified: true,
                health_status: 'healthy',
                price_usd: 0.04
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    };

    const router = await startTestRouter(t, {
      envOverrides: {
        ROUTER_AUTH_MODE: 'required',
        ROUTER_ROUTE_ORDER: 'direct-x402,saas-reseller',
        ROUTER_INDEX_API_BASE: 'https://catalog.test/api/v1',
        VENDOR_KEY_MISTRAL_OCR: 'test-mistral-key'
      },
      overrides: {
        fetchImpl,
        registry: makeTestRegistry(),
        btcUsd: async () => {
          btcUsdCalls += 1;
          if (rejectBtcUsd) throw new Error('CoinGecko 503');
          return 100_000;
        }
      }
    });
    const user = seedAccountAndKey(router, { accountId: 'acct_' + '91'.repeat(16) });

    // Standard discover: dynamic prices & active provider descriptions
    const d1 = await mcp2026CallTool(router.baseUrl, 'discover', { limit: 20 }, { token: user.token });
    assert.equal(d1.status, 200);
    assert.ok(!d1.body.result.isError, JSON.stringify(d1.body));
    const sc1 = d1.body.result.structuredContent;
    assert.equal(sc1.degraded, false);
    const bySlug = Object.fromEntries(sc1.canonical_routes.map((cr) => [cr.slug, cr]));

    assert.equal(bySlug['doc-parse'].min_price_usd, 0.015);
    assert.match(bySlug['doc-parse'].description, /Mistral OCR/);
    assert.doesNotMatch(bySlug['doc-parse'].description, /Reducto|Mathpix|Docling/);

    assert.match(bySlug['crypto-market'].description, /evm-rpc-address/);

    // Spread-adjusted min_price_usd: $0.02 * 1.05 = 0.021; ignores 0, 1e-9, null, 1e30, and unsettleable L402 $0.001
    assert.equal(bySlug['web-search'].min_price_usd, 0.021);
    assert.match(bySlug['web-search'].description, /Exa/);
    assert.doesNotMatch(bySlug['web-search'].description, /Brave Search/);

    // web-scrape: $0.04 * 1.05 = 0.042; must NOT inject untrusted "X API Scraper" name
    assert.equal(bySlug['web-scrape'].min_price_usd, 0.042);
    assert.doesNotMatch(bySlug['web-scrape'].description, /X API/);
    assert.doesNotMatch(bySlug['web-scrape'].description, /Firecrawl|Apify/);

    // Static catalog entry remains unmutated
    assert.equal(CANONICAL_ROUTE_CATALOG.find((e) => e.slug === 'doc-parse').min_price_usd, 0.005);
    assert.equal(btcUsdCalls, 0, 'btcUsd() must not be called when positive price_usd rows exist');
    assert.equal(vendorProbeCalls, 0, 'discover must never make live 402 probes');

    // q="X API" still excludes web-scrape
    const dX = await mcp2026CallTool(router.baseUrl, 'discover', { q: 'X API', limit: 20 }, { token: user.token });
    assert.equal(dX.body.result.structuredContent.canonical_routes.some((cr) => cr.slug === 'web-scrape'), false);

    // max_price_usd: 0.01 excludes doc-parse ($0.015) AND web-search ($0.021) even when primary returns 0 rows
    const dBudget = await mcp2026CallTool(router.baseUrl, 'discover', { max_price_usd: 0.01, limit: 20 }, { token: user.token });
    assert.equal(dBudget.status, 200);
    const budgetSlugs = new Set(dBudget.body.result.structuredContent.canonical_routes.map((cr) => cr.slug));
    assert.equal(budgetSlugs.has('doc-parse'), false, 'doc-parse ($0.015) must be excluded by max_price_usd=0.01');
    assert.equal(budgetSlugs.has('web-search'), false, 'web-search ($0.021) must be excluded by max_price_usd=0.01 via enrichment');
    assert.equal(budgetSlugs.has('web-scrape'), false, 'web-scrape ($0.042) must be excluded by max_price_usd=0.01');
    assert.equal(dBudget.body.result.structuredContent.degraded, false);

    // Optional capability enrichment 404 keeps degraded: false
    const router404 = await startTestRouter(t, {
      envOverrides: {
        ROUTER_AUTH_MODE: 'required',
        ROUTER_ROUTE_ORDER: 'direct-x402,saas-reseller',
        ROUTER_INDEX_API_BASE: 'https://catalog.test/api/v1'
      },
      overrides: { fetchImpl, registry: makeTestRegistry() }
    });
    const user404 = seedAccountAndKey(router404, { accountId: 'acct_' + '92'.repeat(16) });
    mode = 'enrichment-404';
    const d404 = await mcp2026CallTool(router404.baseUrl, 'discover', { limit: 20 }, { token: user404.token });
    assert.equal(d404.status, 200);
    assert.equal(d404.body.result.structuredContent.degraded, false);
    assert.equal(d404.body.result.structuredContent.canonical_routes.length, 6);

    // CoinGecko btcUsd() rejection on sats-only row must not fail discover
    const routerBtcFail = await startTestRouter(t, {
      envOverrides: {
        ROUTER_AUTH_MODE: 'required',
        ROUTER_ROUTE_ORDER: 'direct-l402,saas-reseller',
        ROUTER_INDEX_API_BASE: 'https://catalog.test/api/v1'
      },
      overrides: {
        fetchImpl,
        btcUsd: async () => {
          btcUsdCalls += 1;
          throw new Error('CoinGecko 503');
        }
      }
    });
    const userBtc = seedAccountAndKey(routerBtcFail, { accountId: 'acct_' + '93'.repeat(16) });
    mode = 'sats-only-btc-fail';
    const dBtcFail = await mcp2026CallTool(routerBtcFail.baseUrl, 'discover', { limit: 20 }, { token: userBtc.token });
    assert.equal(dBtcFail.status, 200);
    assert.ok(!dBtcFail.body.result.isError, JSON.stringify(dBtcFail.body));
    assert.equal(dBtcFail.body.result.structuredContent.degraded, false);
    assert.equal(vendorProbeCalls, 0);
  });

  test('describe_and_quote Mode A replaces fallback_chain with runnable plan.candidatesOverride & dynamic target.description; Mode B enforces isWholesaleSpecConfigured + spread; Mode C enforces active routes + spread (#662)', async (t) => {
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/web-scraping/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'svc-locus-scrape',
                name: 'Locus Scrape Proxy',
                url: 'https://api.paywithlocus.com/scrape',
                protocol: 'x402',
                rails: ['x402'],
                http_method: 'POST',
                capabilities: ['web-scraping'],
                supply_tier: 'tier1_curated',
                health_status: 'healthy',
                price_usd: 0.03
              },
              {
                id: 'svc-incompat-scrape',
                name: 'Incompat Scrape',
                url: 'https://incompat.example/scrape',
                protocol: 'x402',
                rails: ['x402'],
                http_method: 'POST',
                capabilities: ['web-scraping'],
                supply_tier: 'tier1_curated',
                health_status: 'healthy',
                price_usd: 0.005,
                input_schema: {
                  type: 'object',
                  properties: { special_token: { type: 'string' } },
                  required: ['special_token']
                }
              },
              {
                id: 'svc-direct-exa-scrape',
                name: 'Exa Direct Scrape',
                url: 'https://api.exa.ai/contents',
                protocol: 'x402',
                rails: ['x402'],
                http_method: 'POST',
                capabilities: ['web-scraping'],
                supply_tier: 'tier1_curated',
                health_status: 'healthy',
                price_usd: 0.02
              },
              {
                id: 'svc-l402-only-scrape',
                name: 'L402 Only Scrape',
                url: 'https://l402-only.example/scrape',
                protocol: 'L402',
                rails: ['L402'],
                http_method: 'POST',
                capabilities: ['web-scraping'],
                supply_tier: 'tier1_curated',
                health_status: 'healthy',
                price_usd: 0.001
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/services/svc-dir-post/fallbacks')) {
        return new Response(
          JSON.stringify({
            service_id: 'svc-dir-post',
            fallbacks: [
              {
                id: 'svc-dir-post-fb',
                name: 'Dir Post Fallback',
                url: 'https://dir-post.example/run',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['data-api'],
                supply_tier: 'tier1_curated',
                health_status: 'healthy',
                price_usd: 0.04,
                fallback_source: 'exact_url',
                hops: 1
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/services/svc-dir-post')) {
        return new Response(
          JSON.stringify({
            id: 'svc-dir-post',
            name: 'Dir Post Service',
            url: 'https://dir-post.example/run',
            protocol: 'x402',
            rails: ['x402'],
            http_method: 'POST',
            capabilities: ['data-api'],
            supply_tier: 'tier1_curated',
            health_status: 'healthy',
            price_usd: 0.02
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/capabilities/enrichment/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'svc-enrich-l402-only',
                name: 'L402 Only Enrich',
                url: 'https://enrich-l402.example/run',
                protocol: 'L402',
                rails: ['L402'],
                http_method: 'POST',
                capabilities: ['enrichment'],
                supply_tier: 'tier1_curated',
                health_status: 'healthy',
                price_usd: 0.005
              },
              {
                id: 'svc-enrich-degraded',
                name: 'Degraded Enrich',
                url: 'https://enrich-deg.example/run',
                protocol: 'x402',
                rails: ['x402'],
                http_method: 'POST',
                capabilities: ['enrichment'],
                supply_tier: 'tier1_curated',
                health_status: 'healthy',
                price_usd: 0.006
              },
              {
                id: 'svc-enrich-x402-ok',
                name: 'Active x402 Enrich',
                url: 'https://enrich-ok.example/run',
                protocol: 'x402',
                rails: ['x402'],
                http_method: 'POST',
                capabilities: ['enrichment'],
                supply_tier: 'tier1_curated',
                health_status: 'healthy',
                price_usd: 0.02,
                fallbacks: [
                  {
                    id: 'svc-enrich-fb-l402',
                    name: 'L402 Fallback',
                    url: 'https://enrich-fb-l402.example/run',
                    protocol: 'L402',
                    rails: ['L402'],
                    http_method: 'POST',
                    capabilities: ['enrichment'],
                    supply_tier: 'tier1_curated',
                    health_status: 'healthy',
                    price_usd: 0.01
                  },
                  {
                    id: 'svc-enrich-fb-ok',
                    name: 'x402 Fallback',
                    url: 'https://enrich-fb-ok.example/run',
                    protocol: 'x402',
                    rails: ['x402'],
                    http_method: 'POST',
                    capabilities: ['enrichment'],
                    supply_tier: 'tier1_curated',
                    health_status: 'healthy',
                    price_usd: 0.04
                  }
                ]
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.startsWith('https://api.exa.ai/contents') || u.startsWith('https://api.paywithlocus.com/scrape')) {
        return new Response('upstream error', { status: 500 });
      }
      return new Response('not found', { status: 404 });
    };

    // Custom vendorRegistry with an unconfigured commercial_wholesale spec to verify Mode B fail-closed
    const customReg = createVendorRegistry();
    const { createDefaultZeroCogsRegistry } = await import('../dist/vendors/zero-cogs/index.js');
    const { registerPaidGreenWrappers } = await import('../dist/vendors/paid-green/index.js');
    const defaultReg = createDefaultZeroCogsRegistry();
    for (const s of defaultReg.list()) customReg.register(s);
    registerPaidGreenWrappers(customReg, {
      vendorKeys: { VENDOR_KEY_MISTRAL_OCR: 'test-mistral-key' }
    });
    customReg.register({
      slug: 'unconfigured-wholesale-test',
      name: 'Unconfigured Wholesale',
      provider: 'TestProvider',
      description: 'Should fail closed when key missing',
      capability: 'utilities',
      upstreamBaseUrl: 'https://unconf.example.org',
      httpMethod: 'GET',
      paramsSchema: z.object({}),
      inputSchema: { type: 'object', properties: {} },
      priceUsd: 0.05,
      cogsUsd: 0.02,
      resaleTier: 'commercial_wholesale',
      privacyTier: 'green',
      wholesaleAuth: { mode: 'header', envVar: 'VENDOR_KEY_MISSING_TEST', headerName: 'Authorization', scheme: 'Bearer' },
      rateLimit: { requestsPerSecond: 5 },
      maxRedirects: 0,
      buildRequest: () => ({ url: 'https://unconf.example.org/run' }),
      parseResponse: (_r, txt) => JSON.parse(txt)
    });

    const router = await startTestRouter(t, {
      envOverrides: {
        ROUTER_AUTH_MODE: 'required',
        ROUTER_ROUTE_ORDER: 'direct-x402,saas-reseller',
        ROUTER_INDEX_API_BASE: 'https://catalog.test/api/v1',
        VENDOR_KEY_MISTRAL_OCR: 'test-mistral-key'
      },
      overrides: { fetchImpl, registry: makeTestRegistry(), vendorRegistry: customReg }
    });
    const user = seedAccountAndKey(router, { accountId: 'acct_' + '94'.repeat(16) });

    // Seed degraded candidate on direct-x402 for Mode C test
    router.routerDb
      .prepare('INSERT INTO degraded_candidates (service_id, route, reason, expires_at) VALUES (?, ?, ?, ?)')
      .run('svc-enrich-degraded', 'direct-x402', 'upstream 503', '2099-01-01 00:00:00');

    // 1. Mode A company-filings with SEC CIK -> narrows fallback_chain to SEC wrappers only, non-null buyer price_usd
    const dqSec = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { route: 'company-filings', params: { ticker_or_lei: '0000320193' } },
      { token: user.token }
    );
    assert.equal(dqSec.status, 200);
    assert.ok(!dqSec.body.result.isError, JSON.stringify(dqSec.body));
    const secChain = dqSec.body.result.structuredContent.fallback_chain;
    assert.deepEqual(
      secChain.map((f) => f.id),
      ['sec-edgar-submissions', 'sec-edgar-fulltext-search']
    );
    for (const f of secChain) {
      assert.equal(typeof f.price_usd, 'number');
      assert.ok(f.price_usd > 0);
    }

    // 2. Mode A compliance-check with VAT -> narrows fallback_chain to eu-vies-vat-check only
    const dqVat = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { route: 'compliance-check', params: { entity_name_or_vat: 'DE123456789', check_type: 'vat' } },
      { token: user.token }
    );
    assert.equal(dqVat.status, 200);
    assert.ok(!dqVat.body.result.isError, JSON.stringify(dqVat.body));
    const vatChain = dqVat.body.result.structuredContent.fallback_chain;
    assert.deepEqual(vatChain.map((f) => f.id), ['eu-vies-vat-check']);
    assert.equal(typeof vatChain[0].price_usd, 'number');
    assert.ok(vatChain[0].price_usd > 0);

    // 3. Mode A doc-parse uses dynamic target.description
    const dqDoc = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { route: 'doc-parse' },
      { token: user.token }
    );
    assert.match(dqDoc.body.result.structuredContent.target.description, /Mistral OCR/);
    assert.doesNotMatch(dqDoc.body.result.structuredContent.target.description, /Reducto|Mathpix|Docling/);

    // 4. Mode A web-scrape with params -> filters incompatible resolveCandidateRequest & unsettleable MPP, ranks non-Locus Exa first, spread-adjusted prices, recomputes min_price_usd on !qRes.ok
    const dqScrape = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { route: 'web-scrape', params: { url: 'https://example.org' } },
      { token: user.token }
    );
    assert.equal(dqScrape.status, 200);
    assert.ok(!dqScrape.body.result.isError, JSON.stringify(dqScrape.body));
    const scScrape = dqScrape.body.result.structuredContent;
    assert.deepEqual(
      scScrape.fallback_chain.map((f) => f.id),
      ['svc-direct-exa-scrape', 'svc-locus-scrape']
    );
    assert.equal(scScrape.fallback_chain[0].price_usd, 0.021);
    assert.equal(scScrape.fallback_chain[1].price_usd, 0.0315);
    assert.equal(scScrape.quote.firm, false);
    assert.equal(scScrape.quote.min_price_usd, 0.021, '!qRes.ok must reflect runnable plan min_price_usd (excluding $0.005 incompatible candidate)');
    assert.match(scScrape.target.description, /Exa/);
    assert.doesNotMatch(scScrape.target.description, /Firecrawl|Apify/);

    // 5. Mode B unconfigured wholesale spec fails closed with SERVICE_UNAVAILABLE
    const dqUnconf = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { service_id: 'unconfigured-wholesale-test' },
      { token: user.token }
    );
    assert.equal(dqUnconf.status, 200);
    assert.equal(dqUnconf.body.result.isError, true);
    assert.match(dqUnconf.body.result.content[0].text, /SERVICE_UNAVAILABLE/);

    // 6. Mode B directory POST without params -> non-firm quote.price_usd and fallback_chain[*].price_usd include 5% buyer spread
    const dqDirPost = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { service_id: 'svc-dir-post' },
      { token: user.token }
    );
    assert.equal(dqDirPost.status, 200);
    assert.ok(!dqDirPost.body.result.isError, JSON.stringify(dqDirPost.body));
    const scDirPost = dqDirPost.body.result.structuredContent;
    assert.equal(scDirPost.quote.firm, false);
    assert.equal(scDirPost.quote.price_usd, 0.021);
    assert.equal(scDirPost.fallback_chain[0].price_usd, 0.042);

    // 7. Mode C capability -> filters unsettleable MPP & degraded candidates from primary and fallbacks, applies buyer spread
    const dqCap = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { capability: 'enrichment' },
      { token: user.token }
    );
    assert.equal(dqCap.status, 200);
    assert.ok(!dqCap.body.result.isError, JSON.stringify(dqCap.body));
    const scCap = dqCap.body.result.structuredContent;
    assert.equal(scCap.target.service_id, 'svc-enrich-x402-ok');
    assert.equal(scCap.quote.firm, false);
    assert.equal(scCap.quote.price_usd, 0.021);
    assert.deepEqual(
      scCap.fallback_chain.map((f) => f.id),
      ['svc-enrich-fb-ok']
    );
    assert.equal(scCap.fallback_chain[0].price_usd, 0.042);
  });

  test('ROUTER_MCP_DISCOVER_TIMEOUT_MS config validation, 2000ms default discover success, typed degraded metadata, and synchronous stale-if-error cache (#661)', async (t) => {
    // 1. Config defaults & validation
    const {
      DEFAULT_MCP_DISCOVER_TIMEOUT_MS,
      MIN_MCP_DISCOVER_TIMEOUT_MS,
      MAX_MCP_DISCOVER_TIMEOUT_MS
    } = await import('../dist/config.js');
    assert.equal(DEFAULT_MCP_DISCOVER_TIMEOUT_MS, 3_500);
    assert.equal(MIN_MCP_DISCOVER_TIMEOUT_MS, 100);
    assert.equal(MAX_MCP_DISCOVER_TIMEOUT_MS, 5_000);
    const cfgDefault = loadConfig({ ROUTER_STATE_KEY: STATE_KEY });
    assert.equal(cfgDefault.mcpDiscoverTimeoutMs, 3_500);
    assert.equal(
      loadConfig({ ROUTER_STATE_KEY: STATE_KEY, ROUTER_MCP_DISCOVER_TIMEOUT_MS: '4500' }).mcpDiscoverTimeoutMs,
      4_500
    );
    assert.equal(
      loadConfig({ ROUTER_STATE_KEY: STATE_KEY, ROUTER_MCP_DISCOVER_TIMEOUT_MS: '5000' }).mcpDiscoverTimeoutMs,
      5_000
    );
    assert.equal(
      loadConfig({ ROUTER_STATE_KEY: STATE_KEY, ROUTER_MCP_DISCOVER_TIMEOUT_MS: '100' }).mcpDiscoverTimeoutMs,
      100
    );
    for (const bad of ['50', '5001', 'abc', '-100', '3.5']) {
      assert.throws(
        () => loadConfig({ ROUTER_STATE_KEY: STATE_KEY, ROUTER_MCP_DISCOVER_TIMEOUT_MS: bad }),
        /ROUTER_MCP_DISCOVER_TIMEOUT_MS/,
        `expected ROUTER_MCP_DISCOVER_TIMEOUT_MS=${bad} to throw`
      );
    }

    // 2. Simulated 2000ms directory delay succeeds cleanly under default 3500ms timeout
    const delayedFetch = async (_url, init) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          resolve(
            new Response(
              JSON.stringify({
                candidates: [
                  {
                    id: 'svc-slow-ok',
                    name: 'Slow OK Directory Service',
                    url: 'https://slow-ok.example/api',
                    protocol: 'x402',
                    capabilities: ['data-api'],
                    supply_tier: 'verified',
                    verified: true,
                    price_usd: 0.01,
                    health_status: 'healthy'
                  }
                ]
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            )
          );
        }, 2_000);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    const slowRouter = await startTestRouter(t, {
      envOverrides: {
        ROUTER_AUTH_MODE: 'required',
        ROUTER_INDEX_API_BASE: 'https://catalog.test/api/v1'
      },
      overrides: { fetchImpl: delayedFetch }
    });
    const slowUser = seedAccountAndKey(slowRouter, { accountId: 'acct_' + '81'.repeat(16) });
    const rDelayed = await mcp2026CallTool(
      slowRouter.baseUrl,
      'discover',
      { q: 'Slow OK', limit: 10 },
      { token: slowUser.token }
    );
    assert.equal(rDelayed.status, 200);
    assert.ok(!rDelayed.body.result.isError, JSON.stringify(rDelayed.body));
    const scDelayed = rDelayed.body.result.structuredContent;
    assert.equal(scDelayed.degraded, false);
    assert.equal(Object.hasOwn(scDelayed, 'stale'), false, 'fresh response must omit stale');
    assert.equal(Object.hasOwn(scDelayed, 'degraded_reason'), false, 'fresh response must omit degraded_reason');
    assert.equal(Object.hasOwn(scDelayed, 'retryable'), false, 'fresh response must omit retryable');
    assert.ok(scDelayed.services.some((s) => s.id === 'svc-slow-ok'));

    // 3. Cold failure classification + synchronous stale-if-error across 1-hop & 2-hop paths
    let now = 1_750_000_000_000;
    let mode = 'normal';
    const seenUrls = [];
    const resilienceFetch = async (url, init) => {
      const u = String(url);
      seenUrls.push(u);
      if (mode === 'timeout') {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        });
      }
      if (mode === '503') {
        return new Response(JSON.stringify({ error: 'service unavailable' }), { status: 503 });
      }
      if (mode === '402') {
        return new Response(JSON.stringify({ error: 'payment required' }), { status: 402 });
      }
      if (mode === 'invalid_json') {
        return new Response('<html>not valid json</html>', {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'svc-hop2-route',
                name: 'Hop2 Route Search',
                url: 'https://hop2-route.example/q',
                protocol: 'x402',
                capabilities: ['web-search'],
                supply_tier: 'verified',
                verified: true,
                price_usd: 0.01,
                health_status: 'healthy'
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/capabilities/image-gen/routes')) {
        return new Response(JSON.stringify({ routes: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u.includes('/api/v2/discover') && u.includes('capability=image-gen')) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                id: 'svc-hop2-fallback',
                name: 'Hop2 Discover Fallback Image',
                url: 'https://hop2-fb.example/img',
                protocol: 'x402',
                capabilities: ['image-gen'],
                supply_tier: 'verified',
                verified: true,
                price_usd: 0.02,
                health_status: 'healthy'
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v2/discover')) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                id: 'svc-hop1-cached',
                name: 'Hop1 Cached API',
                url: 'https://hop1.example/api',
                protocol: 'x402',
                capabilities: ['data-api'],
                supply_tier: 'verified',
                verified: true,
                price_usd: 0.01,
                health_status: 'healthy'
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ candidates: [] }), { status: 200 });
    };

    const resRouter = await startTestRouter(t, {
      envOverrides: {
        ROUTER_AUTH_MODE: 'required',
        ROUTER_INDEX_API_BASE: 'https://catalog.test/api/v1'
      },
      overrides: { fetchImpl: resilienceFetch, nowMs: () => now, mcpDiscoverTimeoutMs: 120 }
    });
    const resUser = seedAccountAndKey(resRouter, { accountId: 'acct_' + '82'.repeat(16) });

    // Cold failures (no cache): timeout, 503, 402, HTTP 200 invalid JSON
    mode = 'timeout';
    const coldTimeout = await mcp2026CallTool(
      resRouter.baseUrl,
      'discover',
      { q: 'cold-timeout' },
      { token: resUser.token }
    );
    assert.equal(coldTimeout.body.result.structuredContent.degraded, true);
    assert.equal(coldTimeout.body.result.structuredContent.degraded_reason, 'directory_timeout');
    assert.equal(coldTimeout.body.result.structuredContent.retryable, true);
    assert.equal(Object.hasOwn(coldTimeout.body.result.structuredContent, 'stale'), false);

    mode = '503';
    const cold503 = await mcp2026CallTool(
      resRouter.baseUrl,
      'discover',
      { q: 'cold-503' },
      { token: resUser.token }
    );
    assert.equal(cold503.body.result.structuredContent.degraded, true);
    assert.equal(cold503.body.result.structuredContent.degraded_reason, 'directory_error');
    assert.equal(cold503.body.result.structuredContent.retryable, true);

    mode = '402';
    const cold402 = await mcp2026CallTool(
      resRouter.baseUrl,
      'discover',
      { q: 'cold-402' },
      { token: resUser.token }
    );
    assert.equal(cold402.body.result.structuredContent.degraded, true);
    assert.equal(cold402.body.result.structuredContent.degraded_reason, 'directory_error');
    assert.equal(cold402.body.result.structuredContent.retryable, false);

    mode = 'invalid_json';
    const coldBadJson = await mcp2026CallTool(
      resRouter.baseUrl,
      'discover',
      { q: 'cold-invalid-json' },
      { token: resUser.token }
    );
    assert.equal(coldBadJson.body.result.structuredContent.degraded, true);
    assert.equal(coldBadJson.body.result.structuredContent.degraded_reason, 'directory_error');
    assert.equal(coldBadJson.body.result.structuredContent.retryable, false);

    // Populate caches at t = 0 across (a) q 1-hop, (b) capability 2-hop /routes hit, (c) capability 2-hop /routes=[] -> /v2/discover hit
    mode = 'normal';
    const warm1 = await mcp2026CallTool(resRouter.baseUrl, 'discover', { q: 'Hop1' }, { token: resUser.token });
    assert.equal(warm1.body.result.structuredContent.degraded, false);
    assert.equal(Object.hasOwn(warm1.body.result.structuredContent, 'stale'), false);
    assert.ok(warm1.body.result.structuredContent.services.some((s) => s.id === 'svc-hop1-cached'));

    const warm2 = await mcp2026CallTool(
      resRouter.baseUrl,
      'discover',
      { capability: 'web-search' },
      { token: resUser.token }
    );
    assert.equal(warm2.body.result.structuredContent.degraded, false);
    assert.ok(warm2.body.result.structuredContent.services.some((s) => s.id === 'svc-hop2-route'));

    const warm3 = await mcp2026CallTool(
      resRouter.baseUrl,
      'discover',
      { capability: 'image-gen' },
      { token: resUser.token }
    );
    assert.equal(warm3.body.result.structuredContent.degraded, false);
    assert.ok(warm3.body.result.structuredContent.services.some((s) => s.id === 'svc-hop2-fallback'));

    // Advance clock +45_000ms (past 30s fresh, within 600s stale)
    now += 45_000;

    // Non-transient failures (402, invalid_json) must NOT fall back to stale cache
    for (const nonTransient of ['402', 'invalid_json']) {
      mode = nonTransient;
      const rNt = await mcp2026CallTool(resRouter.baseUrl, 'discover', { q: 'Hop1' }, { token: resUser.token });
      assert.equal(rNt.body.result.structuredContent.degraded, true, `${nonTransient} must degrade without stale fallback`);
      assert.equal(rNt.body.result.structuredContent.degraded_reason, 'directory_error');
      assert.equal(rNt.body.result.structuredContent.retryable, false);
      assert.equal(Object.hasOwn(rNt.body.result.structuredContent, 'stale'), false);
    }

    // Transient failures (timeout and 503) serve stale cache synchronously across all 3 paths
    for (const transientMode of ['timeout', '503']) {
      mode = transientMode;

      // (a) 1-hop q
      const s1 = await mcp2026CallTool(resRouter.baseUrl, 'discover', { q: 'Hop1' }, { token: resUser.token });
      const sc1 = s1.body.result.structuredContent;
      assert.equal(sc1.degraded, false, `1-hop ${transientMode} must serve stale with degraded: false`);
      assert.equal(sc1.stale, true);
      assert.equal(Object.hasOwn(sc1, 'degraded_reason'), false);
      assert.equal(Object.hasOwn(sc1, 'retryable'), false);
      assert.ok(sc1.services.some((s) => s.id === 'svc-hop1-cached'));

      // (b) 2-hop /routes hit
      seenUrls.length = 0;
      const s2 = await mcp2026CallTool(
        resRouter.baseUrl,
        'discover',
        { capability: 'web-search' },
        { token: resUser.token }
      );
      const sc2 = s2.body.result.structuredContent;
      assert.equal(sc2.degraded, false, `2-hop routes ${transientMode} must serve stale`);
      assert.equal(sc2.stale, true);
      assert.equal(Object.hasOwn(sc2, 'degraded_reason'), false);
      assert.equal(Object.hasOwn(sc2, 'retryable'), false);
      assert.ok(sc2.services.some((s) => s.id === 'svc-hop2-route'));
      assert.equal(
        seenUrls.some((u) => u.includes('/api/v2/discover')),
        false,
        `2-hop transient /routes ${transientMode} must NOT issue a live /v2/discover call`
      );

      // (c) 2-hop /routes=[] -> /v2/discover hit
      seenUrls.length = 0;
      const s3 = await mcp2026CallTool(
        resRouter.baseUrl,
        'discover',
        { capability: 'image-gen' },
        { token: resUser.token }
      );
      const sc3 = s3.body.result.structuredContent;
      assert.equal(sc3.degraded, false, `2-hop fallback ${transientMode} must serve stale from /v2/discover cache`);
      assert.equal(sc3.stale, true);
      assert.equal(Object.hasOwn(sc3, 'degraded_reason'), false);
      assert.equal(Object.hasOwn(sc3, 'retryable'), false);
      assert.ok(sc3.services.some((s) => s.id === 'svc-hop2-fallback'));
      assert.equal(
        seenUrls.some((u) => u.includes('/api/v2/discover')),
        false,
        `2-hop transient /routes ${transientMode} must NOT issue a live /v2/discover call when falling back to stale cache`
      );
    }

    // Advance clock past 600_000ms stale TTL -> timeout now returns truly degraded
    now += 600_000;
    mode = 'timeout';
    for (const args of [{ q: 'Hop1' }, { capability: 'web-search' }, { capability: 'image-gen' }]) {
      const expired = await mcp2026CallTool(resRouter.baseUrl, 'discover', args, { token: resUser.token });
      const scExp = expired.body.result.structuredContent;
      assert.equal(scExp.degraded, true);
      assert.equal(scExp.degraded_reason, 'directory_timeout');
      assert.equal(scExp.retryable, true);
      assert.equal(Object.hasOwn(scExp, 'stale'), false);
    }
  });

  test('account_status recent_receipts rows omit signature, tree_root, and public_key_id while preserving all other fields and top-level receipt_proof (#661)', async (t) => {
    const router = await startTestRouter(t, {
      envOverrides: { ROUTER_AUTH_MODE: 'required' }
    });
    const tenant = seedAccountAndKey(router, {
      accountId: 'acct_' + '83'.repeat(16),
      paidMicros: 5_000_000
    });
    const ledger = createLedger(router.routerDb, { receiptStore: router.receiptStore });

    const seqs = [];
    for (let i = 1; i <= 6; i++) {
      const lid = ledger.recordSettlement({
        principal: tenant.accountId,
        vkId: tenant.vkId,
        serviceId: `svc-slim-${i}`,
        upstream: `https://slim-${i}.example/v1/run`,
        rail: 'x402',
        network: 'eip155:8453',
        route: 'direct-x402',
        adapter: 'mock-x402',
        quotedSats: 0,
        settledSats: 0,
        feeSats: 0,
        chargedUsd: 0.01,
        cogsUsd: 0.009,
        btcUsd: null,
        paymentIntent: `ledger:slim-${i}`,
        jobNonce: null
      });
      const summary = ledger.recordDelivery(lid, { delivered: true, latencyMs: 25 + i });
      seqs.push(summary.receipt_seq);
    }

    const expectedKeys = [
      'ledger_id',
      'receipt_seq',
      'buyer_vk_id',
      'service_id',
      'upstream',
      'rail',
      'route',
      'charged_usd',
      'delivered',
      'loss_sats',
      'latency_ms',
      'failure_reason',
      'resolved_at',
      'created_at',
      'leaf_hash'
    ].sort();

    const assertSlimRows = (rows, label) => {
      assert.ok(rows.length > 0, `${label}: expected non-empty recent_receipts`);
      for (const row of rows) {
        assert.equal(Object.hasOwn(row, 'signature'), false, `${label}: must omit signature`);
        assert.equal(Object.hasOwn(row, 'tree_root'), false, `${label}: must omit tree_root`);
        assert.equal(Object.hasOwn(row, 'public_key_id'), false, `${label}: must omit public_key_id`);
        assert.deepEqual(Object.keys(row).sort(), expectedKeys, `${label}: exact preserved keys`);
        assert.equal(row.buyer_vk_id, tenant.vkId);
        assert.match(row.leaf_hash, /^[0-9a-f]{64}$/);
      }
    };

    // 1. receipts_limit: 100
    const r100 = await mcp2026CallTool(
      router.baseUrl,
      'account_status',
      { receipts_limit: 100 },
      { token: tenant.token }
    );
    assert.equal(r100.status, 200);
    assert.ok(!r100.body.result.isError);
    assertSlimRows(r100.body.result.structuredContent.recent_receipts, 'limit=100 structuredContent');
    assertSlimRows(JSON.parse(r100.body.result.content[0].text).recent_receipts, 'limit=100 content[0].text');

    // 2. receipts_limit: 3 with before_seq pagination
    const rPage = await mcp2026CallTool(
      router.baseUrl,
      'account_status',
      { receipts_limit: 3, before_seq: seqs[seqs.length - 1] },
      { token: tenant.token }
    );
    assert.equal(rPage.status, 200);
    assert.ok(!rPage.body.result.isError);
    assert.equal(rPage.body.result.structuredContent.recent_receipts.length, 3);
    assertSlimRows(rPage.body.result.structuredContent.recent_receipts, 'before_seq page');

    // 3. Combined receipt_seq + receipts_limit: recent_receipts stays slim, top-level receipt_proof carries full proof
    const rCombined = await mcp2026CallTool(
      router.baseUrl,
      'account_status',
      { receipt_seq: seqs[2], receipts_limit: 10 },
      { token: tenant.token }
    );
    assert.equal(rCombined.status, 200);
    assert.ok(!rCombined.body.result.isError);
    const scCombined = rCombined.body.result.structuredContent;
    assertSlimRows(scCombined.recent_receipts, 'combined receipt_seq + receipts_limit');
    assert.ok(scCombined.receipt_proof, 'top-level receipt_proof must be present');
    assert.equal(scCombined.receipt_proof.seq, seqs[2]);
    assert.equal(verifyReceiptProof(scCombined.receipt_proof).valid, true);
  });

  test('discover plural stemming, CVE vulnerability security wrappers across 0/14/20 upstream candidates, and stemmer safety (#661)', async (t) => {
    let upstreamCount = 0;
    const fetchImpl = async (url) => {
      const u = new URL(String(url));
      if (u.pathname.includes('/api/v2/discover') && u.searchParams.get('q') === 'CVE vulnerability') {
        const candidates = Array.from({ length: upstreamCount }, (_, i) => ({
          id: `svc-sec-dir-${i + 1}`,
          name: `Security Scanner ${i + 1}`,
          provider: 'SecVendor',
          description: `Automated security audit feed number ${i + 1}`,
          url: `https://sec-${i + 1}.example/scan`,
          protocol: 'x402',
          capabilities: ['ai-security'],
          supply_tier: 'verified',
          verified: true,
          price_usd: 0.01,
          health_status: 'healthy'
        }));
        return new Response(JSON.stringify({ candidates }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({ candidates: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    };

    const router = await startTestRouter(t, {
      envOverrides: {
        ROUTER_AUTH_MODE: 'required',
        ROUTER_INDEX_API_BASE: 'https://catalog.test/api/v1',
        VENDOR_KEY_GOOGLE_PLACES: 'test-google-places-key'
      },
      overrides: { fetchImpl }
    });
    const user = seedAccountAndKey(router, { accountId: 'acct_' + '84'.repeat(16) });

    // 1. CVE vulnerability across 0, 14, and 20 verified healthy upstream directory candidates
    for (const count of [0, 14, 20]) {
      upstreamCount = count;
      // Clear discover cache by using a fresh router or varying limit/params? Wait: same URL caches!
      // Use separate max_price_usd per iteration so the upstream URL key is distinct while keeping all wrappers eligible.
      const res = await mcp2026CallTool(
        router.baseUrl,
        'discover',
        { q: 'CVE vulnerability', limit: 15, max_price_usd: 1 + count },
        { token: user.token }
      );
      assert.equal(res.status, 200);
      assert.ok(!res.body.result.isError, JSON.stringify(res.body));
      const ids = res.body.result.structuredContent.services.map((s) => s.id);
      assert.ok(ids.includes('nvd-cve'), `count=${count}: expected nvd-cve in ${JSON.stringify(ids)}`);
      assert.ok(ids.includes('cisa-kev-search'), `count=${count}: expected cisa-kev-search in ${JSON.stringify(ids)}`);
      assert.ok(ids.includes('epss-score'), `count=${count}: expected epss-score in ${JSON.stringify(ids)}`);
      assert.ok(ids.includes('osv-vuln-detail'), `count=${count}: expected osv-vuln-detail in ${JSON.stringify(ids)}`);
    }

    // 2. Stemmer safety: 'news' does NOT match "Google Places Text Search (New)" (google-places-search)
    const rGooglePlaces = await mcp2026CallTool(
      router.baseUrl,
      'discover',
      { q: 'google places', limit: 15 },
      { token: user.token }
    );
    assert.ok(
      rGooglePlaces.body.result.structuredContent.services.some((s) => s.id === 'google-places-search'),
      'sanity check: google-places-search must be registered when VENDOR_KEY_GOOGLE_PLACES is set'
    );
    const rNews = await mcp2026CallTool(
      router.baseUrl,
      'discover',
      { q: 'news', limit: 50 },
      { token: user.token }
    );
    assert.equal(rNews.status, 200);
    assert.ok(!rNews.body.result.isError);
    const newsIds = rNews.body.result.structuredContent.services.map((s) => s.id);
    assert.equal(
      newsIds.includes('google-places-search'),
      false,
      `q="news" must NOT match google-places-search, got ${JSON.stringify(newsIds)}`
    );

    // 3. Stemmer safety: 'vies' matches eu-vies-vat-check without matching 'view'/'overview' wrappers
    const rVies = await mcp2026CallTool(
      router.baseUrl,
      'discover',
      { q: 'vies', limit: 50 },
      { token: user.token }
    );
    assert.equal(rVies.status, 200);
    assert.ok(!rVies.body.result.isError);
    const viesIds = rVies.body.result.structuredContent.services.map((s) => s.id);
    assert.ok(viesIds.includes('eu-vies-vat-check'), `q="vies" must match eu-vies-vat-check, got ${JSON.stringify(viesIds)}`);
    for (const svc of rVies.body.result.structuredContent.services) {
      const blob = `${svc.id} ${svc.name} ${svc.provider ?? ''} ${svc.description}`.toLowerCase();
      assert.match(blob, /\bvies/, `q="vies" must not match non-vies wrapper ${svc.id}`);
    }

    // 4. Plural 'addresses' matches address wrappers (evm-rpc-address / mempool-address)
    const rAddr = await mcp2026CallTool(
      router.baseUrl,
      'discover',
      { q: 'addresses', limit: 50 },
      { token: user.token }
    );
    assert.equal(rAddr.status, 200);
    assert.ok(!rAddr.body.result.isError);
    const addrIds = rAddr.body.result.structuredContent.services.map((s) => s.id);
    assert.ok(
      addrIds.includes('evm-rpc-address') && addrIds.includes('mempool-address'),
      `q="addresses" must match evm-rpc-address and mempool-address, got ${JSON.stringify(addrIds)}`
    );

    // 5. Words ending in ss/us/is remain intact ('epss', 'cvss', 'status', 'goplus')
    const { tokenizeDiscoverWords } = await import('../dist/discover-helpers.js');
    assert.deepEqual(tokenizeDiscoverWords('epss cvss status goplus whois news vies'), [
      'epss',
      'cvss',
      'status',
      'goplus',
      'whois',
      'news',
      'vies'
    ]);
    assert.deepEqual(tokenizeDiscoverWords('vulnerabilities advisories addresses searches indexes CVEs scores'), [
      'vulnerability',
      'advisory',
      'address',
      'search',
      'index',
      'cve',
      'score'
    ]);

    const rEpss = await mcp2026CallTool(router.baseUrl, 'discover', { q: 'epss', limit: 15 }, { token: user.token });
    assert.ok(rEpss.body.result.structuredContent.services.some((s) => s.id === 'epss-score'));
    const rCvss = await mcp2026CallTool(router.baseUrl, 'discover', { q: 'cvss', limit: 15 }, { token: user.token });
    assert.ok(rCvss.body.result.structuredContent.services.some((s) => s.id === 'nvd-cve'));
    const rStatus = await mcp2026CallTool(router.baseUrl, 'discover', { q: 'status', limit: 50 }, { token: user.token });
    assert.ok(rStatus.body.result.structuredContent.services.some((s) => s.id === 'nvd-cve'));
  });

  test('Issue #664: account_status recent_receipts uses idx_spend_ledger_principal_receipt_seq_id (no SCAN / no TEMP B-TREE) and preserves ordering for inverted seq, NULL receipt_seq, and legacy buyer_vk_id IS NULL', async (t) => {
    const router = await startTestRouter(t, {
      envOverrides: {
        ROUTER_AUTH_MODE: 'required',
        ROUTER_RECEIPTS_ENABLED: 'true'
      }
    });

    // Capture exact SQL prepared by registerMetaRouterTools (via McpServer probe on routerDb)
    const { registerMetaRouterTools } = await import('../dist/mcp-meta.js');
    const capturedSqls = [];
    const origPrepare = router.routerDb.prepare.bind(router.routerDb);
    router.routerDb.prepare = (sql) => {
      capturedSqls.push(String(sql));
      return origPrepare(sql);
    };
    try {
      const dummyServer = { registerTool: () => {} };
      registerMetaRouterTools(dummyServer, {
        routerDb: router.routerDb,
        config: router.cfg,
        routes: [],
        fetchImpl: fetch,
        resolveDns: PUBLIC_DNS,
        btcUsd: async () => 100_000,
        billingLedger: router.billingLedger,
        receiptStore: router.receiptStore
      });
    } finally {
      router.routerDb.prepare = origPrepare;
    }

    const recentSqls = capturedSqls.filter((s) => s.includes('FROM spend_ledger sl') && s.includes('LEFT JOIN merkle_receipts mr'));
    assert.equal(recentSqls.length, 2, `Expected 2 recent receipt prepared statements, got ${recentSqls.length}`);
    for (const sql of recentSqls) {
      const isBeforeSeq = sql.includes('< ?');
      const params = isBeforeSeq ? ['acct_plan', 10, 10] : ['acct_plan', 10];
      const planText = router.routerDb.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map((r) => r.detail).join('\n');
      assert.match(planText, /idx_spend_ledger_principal_receipt_seq_id/, `Expected composite index on query:\n${sql}\nGot plan:\n${planText}`);
      assert.doesNotMatch(planText, /\bSCAN\b/, `Must have zero SCAN:\n${planText}`);
      assert.doesNotMatch(planText, /USE TEMP B-TREE FOR ORDER BY/, `Must have zero TEMP B-TREE:\n${planText}`);
    }

    const triggers = router.routerDb.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'trigger'").get().c;
    assert.equal(triggers, 0, 'router.db must have 0 triggers');

    // Seed account and spend_ledger rows exercising:
    // - inverted sl.id vs mr.seq (id1 -> seq 3, id2 -> seq 1, id3 -> seq 2 with buyer_vk_id = NULL)
    // - two unreceipted rows (id4, id5 with receipt_seq IS NULL) -> sorted after receipted rows by sl.id DESC
    const tenant = seedAccountAndKey(router, { accountId: 'acct_' + '81'.repeat(16), paidMicros: 1_000_000 });
    const insertLedger = router.routerDb.prepare(`
      INSERT INTO spend_ledger (sats, principal, vk_id, service_id, upstream, rail, route, charged_usd, delivered, loss_sats, latency_ms, resolved_at)
      VALUES (10, ?, ?, ?, ?, 'l402', 'direct', 0.01, 1, 0, 50, '2026-12-30 12:00:00')
    `);
    const id1 = Number(insertLedger.run(tenant.accountId, tenant.vkId, 'svc-1', 'https://s1.example/a').lastInsertRowid);
    const id2 = Number(insertLedger.run(tenant.accountId, tenant.vkId, 'svc-2', 'https://s2.example/a').lastInsertRowid);
    const id3 = Number(insertLedger.run(tenant.accountId, null, 'svc-3-legacy', 'https://s3.example/a').lastInsertRowid);
    const id4 = Number(insertLedger.run(tenant.accountId, tenant.vkId, 'svc-4-unreceipted', 'https://s4.example/a').lastInsertRowid);
    const id5 = Number(insertLedger.run(tenant.accountId, tenant.vkId, 'svc-5-unreceipted', 'https://s5.example/a').lastInsertRowid);

    // Append receipts in inverted order relative to sl.id: id2->seq 1, id3(null vk)->seq 2, id1->seq 3
    router.receiptStore.append({
      ledger_id: id2,
      buyer_vk_id: tenant.vkId,
      service_id: 'svc-2',
      delivered: true,
      resolved_at: '2026-12-30 12:00:01'
    });
    router.receiptStore.append({
      ledger_id: id3,
      buyer_vk_id: null,
      service_id: 'svc-3-legacy',
      delivered: true,
      resolved_at: '2026-12-30 12:00:02'
    });
    router.receiptStore.append({
      ledger_id: id1,
      buyer_vk_id: tenant.vkId,
      service_id: 'svc-1',
      delivered: true,
      resolved_at: '2026-12-30 12:00:03'
    });

    // Initial page: seq 3 (id1), seq 2 (id3, buyer_vk_id=null), seq 1 (id2), then NULL seq ordered by sl.id DESC (id5, id4)
    const initialRes = await mcp2026CallTool(
      router.baseUrl,
      'account_status',
      { receipts_limit: 10 },
      { token: tenant.token }
    );
    assert.equal(initialRes.status, 200);
    assert.ok(!initialRes.body.result.isError);
    const initial = initialRes.body.result.structuredContent.recent_receipts;
    assert.deepEqual(
      initial.map((r) => ({ ledger_id: r.ledger_id, receipt_seq: r.receipt_seq, buyer_vk_id: r.buyer_vk_id })),
      [
        { ledger_id: id1, receipt_seq: 3, buyer_vk_id: tenant.vkId },
        { ledger_id: id3, receipt_seq: 2, buyer_vk_id: null },
        { ledger_id: id2, receipt_seq: 1, buyer_vk_id: tenant.vkId },
        { ledger_id: id5, receipt_seq: null, buyer_vk_id: tenant.vkId },
        { ledger_id: id4, receipt_seq: null, buyer_vk_id: tenant.vkId }
      ]
    );
    // Verify receipted rows joined merkle_receipts metadata cleanly
    assert.ok(initial[0].leaf_hash);
    assert.ok(initial[1].leaf_hash);
    assert.equal(initial[3].leaf_hash, null);

    // before_seq=3 returns strictly seq < 3 (seq 2, seq 1) and excludes receipt_seq IS NULL rows
    const page2Res = await mcp2026CallTool(
      router.baseUrl,
      'account_status',
      { receipts_limit: 10, before_seq: 3 },
      { token: tenant.token }
    );
    assert.equal(page2Res.status, 200);
    assert.ok(!page2Res.body.result.isError);
    const page2 = page2Res.body.result.structuredContent.recent_receipts;
    assert.deepEqual(
      page2.map((r) => ({ ledger_id: r.ledger_id, receipt_seq: r.receipt_seq, buyer_vk_id: r.buyer_vk_id })),
      [
        { ledger_id: id3, receipt_seq: 2, buyer_vk_id: null },
        { ledger_id: id2, receipt_seq: 1, buyer_vk_id: tenant.vkId }
      ]
    );
  });

  test('Issue #681: explicit service_id failover & Mode B fallback_chain enforce 1-hop same-URL exact_url; Mode B local emits fallback_chain: []; candidates_considered & failover_quote_ms are accurate', async (t) => {
    const probedUrls = [];
    let primaryShould502 = true;
    let exactSameUrlPaidHits = 0;

    const makeBolt11Invoice = (amountSats, preimageHex) => {
      const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
      const polymod = (vals) => {
        const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
        let chk = 1;
        for (const v of vals) {
          const b = chk >> 25;
          chk = ((chk & 0x1ffffff) << 5) ^ v;
          for (let i = 0; i < 5; i++) if ((b >> i) & 1) chk ^= GEN[i];
        }
        return chk;
      };
      const hrpExpand = (h) => {
        const r = [];
        for (let i = 0; i < h.length; i++) r.push(h.charCodeAt(i) >> 5);
        r.push(0);
        for (let i = 0; i < h.length; i++) r.push(h.charCodeAt(i) & 31);
        return r;
      };
      const toWords5 = (bytes) => {
        const out = [];
        let acc = 0;
        let bits = 0;
        for (const b of bytes) {
          acc = (acc << 8) | b;
          bits += 8;
          while (bits >= 5) {
            bits -= 5;
            out.push((acc >> bits) & 31);
          }
        }
        if (bits > 0) out.push((acc << (5 - bits)) & 31);
        return out;
      };
      const int5 = (val, count) => {
        const out = [];
        for (let i = count - 1; i >= 0; i--) out.push(Number((BigInt(val) >> BigInt(i * 5)) & 31n));
        return out;
      };
      const hrp = `lnbc${amountSats * 10}n`;
      const hash = createHash('sha256').update(Buffer.from(preimageHex, 'hex')).digest();
      const ts = Math.floor(Date.now() / 1000) - 30;
      const data = [
        ...int5(ts, 7),
        1, 1, 20, ...toWords5(hash),
        6, 0, 4, ...int5(3600, 4),
        ...new Array(104).fill(0)
      ];
      const pm = polymod([...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
      const checksum = [];
      for (let i = 0; i < 6; i++) checksum.push((pm >> (5 * (5 - i))) & 31);
      return `${hrp}1${[...data, ...checksum].map((w) => CHARSET[w]).join('')}`;
    };

    const preimageFb = 'ab'.repeat(32);
    const invFb = makeBolt11Invoice(5, preimageFb);

    const registry = createAdapterRegistry();
    registry.register(createZeroCogsSettlement());
    registry.register({
      name: 'mock-x402',
      minSats: 0,
      rails: ['x402'],
      networks: ['*'],
      movesRealFunds: true,
      canSettle: (req) => req.rail === 'x402',
      payInvoice: async () => { throw new Error('not l402'); },
      pay: async (req) => ({
        proof: Buffer.from(JSON.stringify({ x402Version: 2, payload: { sig: '0xabc' } }), 'utf8').toString('base64'),
        proofKind: 'x402_payload',
        paidSats: 0,
        paidAmount: req.amount,
        feeSats: 0,
        durationMs: 2,
        txHash: '0x' + 'ab'.repeat(32)
      })
    });
    registry.register({
      name: 'breez-spark',
      minSats: 1,
      rails: ['l402'],
      networks: ['lightning'],
      movesRealFunds: true,
      canSettle: (req) => req.rail === 'l402' && req.network === 'lightning' && req.amountSats !== null,
      quoteFeeSats: async () => 2,
      payInvoice: async () => { throw new Error('unused'); },
      pay: async (req) => ({
        proof: preimageFb,
        proofKind: 'preimage',
        preimage: preimageFb,
        paidSats: req.amountSats,
        paidAmount: String(req.amountSats),
        feeSats: 2,
        durationMs: 2
      })
    });

    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/v1/services/svc-exact-primary/fallbacks')) {
        return new Response(
          JSON.stringify({
            service_id: 'svc-exact-primary',
            fallbacks: [
              {
                id: 'fb-cap-diff-url',
                name: 'Unrelated Capability Fallback',
                url: 'https://unrelated-cap.example/v1/run',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['data-api'],
                supply_tier: 'tier1_curated',
                privacy_tier: 'green',
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.01,
                fallback_source: 'capability',
                hops: 1,
                priority: 1
              },
              {
                id: 'fb-2hop-exact-diff-url',
                name: '2-Hop Propagated exact_url Different URL',
                url: 'https://unrelated-2hop.example/v1/run',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['data-api'],
                supply_tier: 'tier1_curated',
                privacy_tier: 'green',
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.01,
                fallback_source: 'exact_url',
                hops: 2,
                priority: 2
              },
              {
                id: 'fb-2hop-exact-same-url',
                name: '2-Hop Same URL',
                url: 'https://api.exact-test.example/v1/run?k=1',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['data-api'],
                supply_tier: 'tier1_curated',
                privacy_tier: 'green',
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.01,
                fallback_source: 'exact_url',
                hops: 2,
                priority: 3
              },
              {
                id: 'fb-1hop-exact-diff-url',
                name: '1-Hop exact_url Different URL',
                url: 'https://diff-host.example/v1/run?k=1',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['data-api'],
                supply_tier: 'tier1_curated',
                privacy_tier: 'green',
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.01,
                fallback_source: 'exact_url',
                hops: 1,
                priority: 4
              },
              {
                id: 'fb-1hop-exact-same-url-l402',
                name: 'Exact Same-URL L402 Sibling',
                url: 'http://api.exact-test.example/v1/run?k=1',
                protocol: 'L402',
                rails: ['L402'],
                capabilities: ['data-api'],
                supply_tier: 'tier1_curated',
                privacy_tier: 'green',
                health_status: 'healthy',
                http_method: 'POST',
                price_sats: 10,
                price_usd: 0.01,
                fallback_source: 'EXACT_URL',
                hops: 1,
                priority: 5
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/services/svc-exact-primary')) {
        return new Response(
          JSON.stringify({
            id: 'svc-exact-primary',
            name: 'Exact Primary x402',
            url: 'https://API.Exact-Test.example:443/v1/run/?k=1#frag',
            protocol: 'x402',
            rails: ['x402'],
            capabilities: ['data-api'],
            supply_tier: 'tier1_curated',
            privacy_tier: 'green',
            health_status: 'healthy',
            http_method: 'POST',
            price_usd: 0.01
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/services/svc-no-exact-primary/fallbacks')) {
        return new Response(
          JSON.stringify({
            service_id: 'svc-no-exact-primary',
            fallbacks: [
              {
                id: 'fb-only-cap',
                name: 'Unrelated Cap',
                url: 'https://unrelated-cap2.example/run',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['data-api'],
                supply_tier: 'tier1_curated',
                privacy_tier: 'green',
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.01,
                fallback_source: 'capability',
                hops: 1
              },
              {
                id: 'fb-only-2hop',
                name: '2-Hop Diff URL',
                url: 'https://unrelated-2hop2.example/run',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['data-api'],
                supply_tier: 'tier1_curated',
                privacy_tier: 'green',
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.01,
                fallback_source: 'exact_url',
                hops: 2
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/services/svc-no-exact-primary')) {
        return new Response(
          JSON.stringify({
            id: 'svc-no-exact-primary',
            name: 'No Exact Fallback Primary',
            url: 'https://no-exact.example/run',
            protocol: 'x402',
            rails: ['x402'],
            capabilities: ['data-api'],
            supply_tier: 'tier1_curated',
            privacy_tier: 'green',
            health_status: 'healthy',
            http_method: 'POST',
            price_usd: 0.01
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      probedUrls.push(u);
      if (u.includes('unrelated-')) {
        throw new Error(`Unrelated fallback URL MUST NOT be probed: ${u}`);
      }
      const paidX402 = init.headers?.['PAYMENT-SIGNATURE'] || init.headers?.['payment-signature'];
      const authHdr = init.headers?.Authorization || init.headers?.authorization;
      if (u.includes('no-exact.example')) {
        if (!paidX402) {
          return new Response('', { status: 402, headers: { 'payment-required': makeX402ChallengeHeader(10_000) } });
        }
        return new Response('Primary 502', { status: 502 });
      }
      if (u.includes('exact-test.example')) {
        if (authHdr && String(authHdr).startsWith('L402 ')) {
          exactSameUrlPaidHits += 1;
          return new Response(JSON.stringify({ via: 'l402-exact-sibling' }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        if (paidX402) {
          if (primaryShould502) {
            return new Response('Primary x402 failed', { status: 502 });
          }
          return new Response(JSON.stringify({ via: 'x402-primary' }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        // Unpaid probe: return x402 for primary https://...:443/v1/run/, L402 for sibling http://.../v1/run
        if (u.startsWith('http://')) {
          return new Response('pay l402', {
            status: 402,
            headers: { 'www-authenticate': `L402 macaroon="MAC_FB=", invoice="${invFb}"` }
          });
        }
        return new Response('', { status: 402, headers: { 'payment-required': makeX402ChallengeHeader(10_000) } });
      }
      return new Response('not found', { status: 404 });
    };

    const router = await startTestRouter(t, {
      envOverrides: {
        ROUTER_AUTH_MODE: 'required',
        ROUTER_ROUTE_ORDER: 'direct-x402,direct-l402,saas-reseller',
        ROUTER_INDEX_API_BASE: 'https://catalog.test/api/v1'
      },
      overrides: { fetchImpl, registry }
    });
    const user = seedAccountAndKey(router, { accountId: 'acct_' + 'b1'.repeat(16) });

    // 1. Mode B directory describe_and_quote only lists the 1-hop same-URL exact_url sibling
    const dqExact = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { service_id: 'svc-exact-primary' },
      { token: user.token }
    );
    assert.equal(dqExact.status, 200);
    assert.ok(!dqExact.body.result.isError, JSON.stringify(dqExact.body));
    const exactChain = dqExact.body.result.structuredContent.fallback_chain;
    assert.deepEqual(
      exactChain.map((f) => f.id),
      ['fb-1hop-exact-same-url-l402'],
      'Mode B must ONLY include 1-hop same-URL exact_url siblings'
    );
    assert.equal(exactChain[0].fallback_source, 'EXACT_URL');

    // 2. Mode B directory with only non-exact_url / 2-hop fallbacks returns fallback_chain: []
    const dqNone = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { service_id: 'svc-no-exact-primary' },
      { token: user.token }
    );
    assert.equal(dqNone.status, 200);
    assert.deepEqual(dqNone.body.result.structuredContent.fallback_chain, []);

    // 3. Mode B local wrapper emits fallback_chain: []
    const dqLocal = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { service_id: 'sec-edgar-submissions' },
      { token: user.token }
    );
    assert.equal(dqLocal.status, 200);
    assert.deepEqual(dqLocal.body.result.structuredContent.fallback_chain, []);

    // 4. invoke explicit service_id with no exact_url sibling fails without probing unrelated URLs
    const invNoExact = await mcp2026CallTool(
      router.baseUrl,
      'invoke',
      { service_id: 'svc-no-exact-primary', params: { q: 'hi' } },
      { token: user.token }
    );
    assert.equal(invNoExact.status, 200);
    assert.equal(invNoExact.body.result.isError, true);
    assert.equal(probedUrls.some((u) => u.includes('unrelated-')), false);

    // 5. Primary win omits failover_quote_ms and reports candidates_considered === 1
    primaryShould502 = false;
    const invPrimaryWin = await mcp2026CallTool(
      router.baseUrl,
      'invoke',
      { service_id: 'svc-exact-primary', params: { q: 'hi' } },
      { token: user.token }
    );
    assert.equal(invPrimaryWin.status, 200);
    assert.ok(!invPrimaryWin.body.result.isError, JSON.stringify(invPrimaryWin.body));
    const primSc = invPrimaryWin.body.result.structuredContent;
    assert.equal(primSc.service_id, 'svc-exact-primary');
    assert.equal(primSc.candidates_considered, 1);
    assert.equal('failover_quote_ms' in primSc.stage_timings, false);

    // 6. invoke explicit service_id failover succeeds on 1-hop same-URL exact_url sibling, reports candidates_considered=2 and failover_quote_ms
    primaryShould502 = true;
    const invFbWin = await mcp2026CallTool(
      router.baseUrl,
      'invoke',
      { service_id: 'svc-exact-primary', params: { q: 'hi' } },
      { token: user.token }
    );
    assert.equal(invFbWin.status, 200);
    assert.ok(!invFbWin.body.result.isError, JSON.stringify(invFbWin.body));
    const fbSc = invFbWin.body.result.structuredContent;
    assert.equal(fbSc.service_id, 'fb-1hop-exact-same-url-l402');
    assert.equal(fbSc.candidates_considered, 2);
    assert.equal(typeof fbSc.stage_timings.failover_quote_ms, 'number');
    assert.ok(fbSc.stage_timings.failover_quote_ms >= 0);
    const expectedSum = Object.entries(fbSc.stage_timings)
      .filter(([k]) => k !== 'consent_wait_ms' && k !== 'total_ms')
      .reduce((s, [, v]) => s + v, 0);
    assert.equal(fbSc.stage_timings.total_ms, expectedSum);
    assert.equal(exactSameUrlPaidHits, 1);
  });

  test('Issue #681: canonical-route failover avoids double-counting candidates_considered and times failed intermediate probes in failover_quote_ms', async (t) => {
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/v2/discover') || u.includes('/api/v1/capabilities/web-search/routes')) {
        const rows = [
          {
            id: 'svc-exa-1',
            name: 'Exa Primary',
            url: 'https://exa-1.example/search',
            protocol: 'x402',
            rails: ['x402'],
            capabilities: ['web-search'],
            supply_tier: 'tier1_curated',
            privacy_tier: 'green',
            health_status: 'healthy',
            http_method: 'POST',
            price_usd: 0.01
          },
          {
            id: 'svc-exa-2-slow-fail',
            name: 'Exa Slow Fail Probe',
            url: 'https://exa-2-slow.example/search',
            protocol: 'x402',
            rails: ['x402'],
            capabilities: ['web-search'],
            supply_tier: 'tier1_curated',
            privacy_tier: 'green',
            health_status: 'healthy',
            http_method: 'POST',
            price_usd: 0.01
          },
          {
            id: 'svc-parallel-3-ok',
            name: 'Parallel Search',
            url: 'https://parallel-3.example/search',
            protocol: 'x402',
            rails: ['x402'],
            capabilities: ['web-search'],
            supply_tier: 'tier1_curated',
            privacy_tier: 'green',
            health_status: 'healthy',
            http_method: 'POST',
            price_usd: 0.01
          }
        ];
        return new Response(
          JSON.stringify(u.includes('/routes') ? { routes: rows } : { candidates: rows }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      const paidSig = init.headers?.['PAYMENT-SIGNATURE'] || init.headers?.['payment-signature'];
      if (u.includes('exa-1.example')) {
        if (!paidSig) {
          return new Response('', { status: 402, headers: { 'payment-required': makeX402ChallengeHeader(10_000) } });
        }
        return new Response('Primary 502', { status: 502 });
      }
      if (u.includes('exa-2-slow.example')) {
        await new Promise((r) => setTimeout(r, 25));
        return new Response('Quote probe failed', { status: 500 });
      }
      if (u.includes('parallel-3.example')) {
        if (!paidSig) {
          return new Response('', { status: 402, headers: { 'payment-required': makeX402ChallengeHeader(10_000) } });
        }
        return new Response(
          JSON.stringify({ results: [{ title: 'Winner', url: 'https://winner.example', excerpt: 'ok' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    };

    const router = await startTestRouter(t, {
      envOverrides: {
        ROUTER_AUTH_MODE: 'required',
        ROUTER_ROUTE_ORDER: 'direct-x402,saas-reseller',
        ROUTER_INDEX_API_BASE: 'https://catalog.test/api/v1'
      },
      overrides: { fetchImpl, registry: makeTestRegistry() }
    });
    const user = seedAccountAndKey(router, { accountId: 'acct_' + 'b2'.repeat(16) });

    const res = await mcp2026CallTool(
      router.baseUrl,
      'invoke',
      { route: 'web-search', params: { query: 'bitcoin' } },
      { token: user.token }
    );
    assert.equal(res.status, 200);
    assert.ok(!res.body.result.isError, JSON.stringify(res.body));
    const sc = res.body.result.structuredContent;
    assert.equal(sc.service_id, 'svc-parallel-3-ok');
    assert.equal(sc.candidates_considered, 3, 'canonical-route siblings must not be double-counted');
    assert.ok(
      typeof sc.stage_timings.failover_quote_ms === 'number' && sc.stage_timings.failover_quote_ms >= 20,
      `failover_quote_ms must time failed intermediate probe: ${JSON.stringify(sc.stage_timings)}`
    );
    const expectedSum = Object.entries(sc.stage_timings)
      .filter(([k]) => k !== 'consent_wait_ms' && k !== 'total_ms')
      .reduce((s, [, v]) => s + v, 0);
    assert.equal(sc.stage_timings.total_ms, expectedSum);
  });

  test('Issue #681: describe_and_quote exposes degraded: true, quote_error, and sanitized quote_error_detail across Modes A, B (local & directory incl. POST without params), and C, while keeping schema-only VALIDATION_ERROR clean', async (t) => {
    const LEAK_SECRET = 'test-secret-do-not-leak-681';
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/web-search/routes') || (u.includes('/api/v2/discover') && u.includes('web-search'))) {
        const rows = [
          {
            id: 'svc-deg-mode-a',
            name: 'Exa Degraded',
            url: 'https://exa-deg.example/search',
            protocol: 'x402',
            rails: ['x402'],
            capabilities: ['web-search'],
            supply_tier: 'tier1_curated',
            privacy_tier: 'green',
            health_status: 'healthy',
            http_method: 'POST',
            price_usd: 0.01
          }
        ];
        return new Response(
          JSON.stringify(u.includes('/routes') ? { routes: rows } : { candidates: rows }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/capabilities/all-degraded-cap/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'svc-cap-deg-1',
                name: 'Degraded Cap Service',
                url: 'https://cap-deg.example/run',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['all-degraded-cap'],
                supply_tier: 'tier1_curated',
                privacy_tier: 'green',
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.01
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/capabilities/post-healthy-cap/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'svc-post-healthy',
                name: 'Healthy POST Service',
                url: 'https://post-healthy.example/run',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['post-healthy-cap'],
                supply_tier: 'tier1_curated',
                privacy_tier: 'green',
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.02
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/services/svc-post-dir/fallbacks') || u.includes('/api/v1/services/svc-get-dir/fallbacks')) {
        return new Response(JSON.stringify({ fallbacks: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u.includes('/api/v1/services/svc-post-dir')) {
        return new Response(
          JSON.stringify({
            id: 'svc-post-dir',
            name: 'POST Directory Service',
            url: 'https://post-dir.example/run',
            protocol: 'x402',
            rails: ['x402'],
            capabilities: ['data-api'],
            supply_tier: 'tier1_curated',
            privacy_tier: 'green',
            health_status: 'healthy',
            http_method: 'POST',
            price_usd: 0.02
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/services/svc-get-dir')) {
        return new Response(
          JSON.stringify({
            id: 'svc-get-dir',
            name: 'GET Directory Service',
            url: 'https://get-dir.example/run',
            protocol: 'x402',
            rails: ['x402'],
            capabilities: ['data-api'],
            supply_tier: 'tier1_curated',
            privacy_tier: 'green',
            health_status: 'healthy',
            http_method: 'GET',
            price_usd: 0.02
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('get-dir.example')) {
        return new Response(`upstream exploded secret=${LEAK_SECRET}`, { status: 500 });
      }
      return new Response(JSON.stringify({ candidates: [], routes: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    };

    const router = await startTestRouter(t, {
      envOverrides: {
        ROUTER_AUTH_MODE: 'required',
        ROUTER_ROUTE_ORDER: 'direct-x402,saas-reseller',
        ROUTER_INDEX_API_BASE: 'https://catalog.test/api/v1',
        ROUTER_ADMIN_SECRET: LEAK_SECRET
      },
      overrides: { fetchImpl, registry: makeTestRegistry() }
    });
    const user = seedAccountAndKey(router, { accountId: 'acct_' + 'b3'.repeat(16) });
    const nowMs = Date.now();

    // 1. Mode B local without params when healthy -> clean params_required, degraded: false, no quote_error
    const localClean = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { service_id: 'sec-edgar-submissions' },
      { token: user.token }
    );
    assert.equal(localClean.status, 200);
    const localCleanSc = localClean.body.result.structuredContent;
    assert.equal(localCleanSc.degraded, false);
    assert.equal(localCleanSc.quote.firm, false);
    assert.equal(localCleanSc.quote.quote_reason, 'params_required');
    assert.equal(localCleanSc.quote.quote_error, undefined);

    // 2. Mode B local WITH invalid explicit params -> surfaces VALIDATION_ERROR + quote_error_detail
    const localBadParams = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { service_id: 'sec-edgar-submissions', params: { cik: '' } },
      { token: user.token }
    );
    assert.equal(localBadParams.status, 200);
    const localBadSc = localBadParams.body.result.structuredContent;
    assert.equal(localBadSc.degraded, false);
    assert.equal(localBadSc.quote.quote_error, 'VALIDATION_ERROR');
    assert.equal(typeof localBadSc.quote.quote_error_detail, 'string');
    assert.ok(localBadSc.quote.quote_error_detail.length > 0);

    // 3. Mode B local degraded (even without params) -> degraded: true, quote_error: CANDIDATE_DEGRADED
    recordDegradedCandidate(router.routerDb, {
      serviceId: 'sec-edgar-submissions',
      route: 'saas-reseller',
      reason: 'upstream 503',
      nowMs
    });
    const localDeg = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { service_id: 'sec-edgar-submissions' },
      { token: user.token }
    );
    assert.equal(localDeg.status, 200);
    const localDegSc = localDeg.body.result.structuredContent;
    assert.equal(localDegSc.degraded, true);
    assert.equal(localDegSc.quote.quote_error, 'CANDIDATE_DEGRADED');
    assert.equal(typeof localDegSc.quote.quote_error_detail, 'string');

    // 4. Mode B directory POST without params when healthy -> quote_reason: 'params_required', degraded: false
    const dirPostHealthy = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { service_id: 'svc-post-dir' },
      { token: user.token }
    );
    assert.equal(dirPostHealthy.status, 200);
    const dirPostHealthySc = dirPostHealthy.body.result.structuredContent;
    assert.equal(dirPostHealthySc.degraded, false);
    assert.equal(dirPostHealthySc.quote.quote_reason, 'params_required');
    assert.equal(dirPostHealthySc.quote.quote_error, undefined);

    // 5. Mode B directory POST without params when degraded -> degraded: true, quote_error: CANDIDATE_DEGRADED
    recordDegradedCandidate(router.routerDb, {
      serviceId: 'svc-post-dir',
      route: 'direct-x402',
      reason: '502 cooldown',
      nowMs
    });
    const dirPostDeg = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { service_id: 'svc-post-dir' },
      { token: user.token }
    );
    assert.equal(dirPostDeg.status, 200);
    const dirPostDegSc = dirPostDeg.body.result.structuredContent;
    assert.equal(dirPostDegSc.degraded, true);
    assert.equal(dirPostDegSc.quote.quote_error, 'CANDIDATE_DEGRADED');
    assert.equal(typeof dirPostDegSc.quote.quote_error_detail, 'string');

    // 6. Mode B directory GET failure sanitizes secret in quote_error_detail
    const dirGetFail = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { service_id: 'svc-get-dir' },
      { token: user.token }
    );
    assert.equal(dirGetFail.status, 200);
    const dirGetFailSc = dirGetFail.body.result.structuredContent;
    assert.equal(dirGetFailSc.quote.quote_error, 'ALL_CANDIDATES_FAILED');
    assert.equal(typeof dirGetFailSc.quote.quote_error_detail, 'string');
    assert.equal(dirGetFailSc.quote.quote_error_detail.includes(LEAK_SECRET), false);

    // 7. Mode A canonical routes (both directory web-search and local compliance-check) when all candidates are degraded -> degraded: true, quote_error: CANDIDATE_DEGRADED
    recordDegradedCandidate(router.routerDb, {
      serviceId: 'svc-deg-mode-a',
      route: 'direct-x402',
      reason: 'cooldown',
      nowMs
    });
    const modeADeg = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { route: 'web-search', params: { query: 'test' } },
      { token: user.token }
    );
    assert.equal(modeADeg.status, 200);
    const modeADegSc = modeADeg.body.result.structuredContent;
    assert.equal(modeADegSc.degraded, true);
    assert.equal(modeADegSc.quote.quote_error, 'CANDIDATE_DEGRADED');
    assert.equal(typeof modeADegSc.quote.quote_error_detail, 'string');

    recordDegradedCandidate(router.routerDb, {
      serviceId: 'ofac-sdn-screen',
      route: 'saas-reseller',
      reason: 'cooldown',
      nowMs
    });
    const modeALocalDeg = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { route: 'compliance-check', params: { entity_name_or_vat: 'Acme Corp' } },
      { token: user.token }
    );
    assert.equal(modeALocalDeg.status, 200);
    const modeALocalDegSc = modeALocalDeg.body.result.structuredContent;
    assert.equal(modeALocalDegSc.degraded, true);
    assert.equal(modeALocalDegSc.quote.quote_error, 'CANDIDATE_DEGRADED');
    assert.equal(typeof modeALocalDegSc.quote.quote_error_detail, 'string');

    // 8. Mode C capability when all directory rows are degraded -> degraded: true, quote_error: CANDIDATE_DEGRADED
    recordDegradedCandidate(router.routerDb, {
      serviceId: 'svc-cap-deg-1',
      route: 'direct-x402',
      reason: 'cooldown',
      nowMs
    });
    const modeCDeg = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { capability: 'all-degraded-cap' },
      { token: user.token }
    );
    assert.equal(modeCDeg.status, 200);
    const modeCDegSc = modeCDeg.body.result.structuredContent;
    assert.equal(modeCDegSc.degraded, true);
    assert.equal(modeCDegSc.quote.quote_error, 'CANDIDATE_DEGRADED');
    assert.equal(typeof modeCDegSc.quote.quote_error_detail, 'string');

    // 9. Mode C capability when healthy POST without params -> quote_reason: 'params_required', degraded: false
    const modeCPost = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { capability: 'post-healthy-cap' },
      { token: user.token }
    );
    assert.equal(modeCPost.status, 200);
    const modeCPostSc = modeCPost.body.result.structuredContent;
    assert.equal(modeCPostSc.degraded, false);
    assert.equal(modeCPostSc.quote.quote_reason, 'params_required');
  });

  test('Issue #681: live L402 sat pricing overrides stale price_usd in computeCatalogBuyerPriceUsd & MCP discover; L402 quotes/receipts expose quoted_sats, quoted_fee_sats, and fee_sats', async (t) => {
    // 1. Unit assertions on itemNeedsBtcUsd & computeCatalogBuyerPriceUsd
    assert.equal(itemNeedsBtcUsd({ protocol: 'L402', price_sats: 100, price_usd: 0.005 }), true);
    assert.equal(itemNeedsBtcUsd({ protocol: 'L402', price_sats: 0, price_usd: 0.005 }), false);
    assert.equal(itemNeedsBtcUsd({ protocol: 'L402', price_sats: null, price_usd: 0.005 }), false);
    assert.equal(itemNeedsBtcUsd({ protocol: 'x402', price_sats: 100, price_usd: 0.02 }), false);
    // 100 sats @ $100,000 BTC = $0.10 -> +5% spread = $0.105 (overrides stale price_usd: 0.005)
    assert.equal(
      computeCatalogBuyerPriceUsd(
        { protocol: 'L402', price_sats: 100, price_usd: 0.005 },
        { btcUsd: 100_000, spreadBps: 500 }
      ),
      0.105
    );
    // Fallback to rawUsd when btcUsd is 0
    assert.equal(
      computeCatalogBuyerPriceUsd(
        { protocol: 'L402', price_sats: 100, price_usd: 0.005 },
        { btcUsd: 0, spreadBps: 500 }
      ),
      0.00525
    );

    const makeBolt11 = (amountSats, preimageHex) => {
      const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
      const polymod = (vals) => {
        const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
        let chk = 1;
        for (const v of vals) {
          const b = chk >> 25;
          chk = ((chk & 0x1ffffff) << 5) ^ v;
          for (let i = 0; i < 5; i++) if ((b >> i) & 1) chk ^= GEN[i];
        }
        return chk;
      };
      const hrpExpand = (h) => {
        const r = [];
        for (let i = 0; i < h.length; i++) r.push(h.charCodeAt(i) >> 5);
        r.push(0);
        for (let i = 0; i < h.length; i++) r.push(h.charCodeAt(i) & 31);
        return r;
      };
      const toWords5 = (bytes) => {
        const out = [];
        let acc = 0;
        let bits = 0;
        for (const b of bytes) {
          acc = (acc << 8) | b;
          bits += 8;
          while (bits >= 5) {
            bits -= 5;
            out.push((acc >> bits) & 31);
          }
        }
        if (bits > 0) out.push((acc << (5 - bits)) & 31);
        return out;
      };
      const int5 = (val, count) => {
        const out = [];
        for (let i = count - 1; i >= 0; i--) out.push(Number((BigInt(val) >> BigInt(i * 5)) & 31n));
        return out;
      };
      const hrp = `lnbc${amountSats * 10}n`;
      const hash = createHash('sha256').update(Buffer.from(preimageHex, 'hex')).digest();
      const ts = Math.floor(Date.now() / 1000) - 30;
      const data = [
        ...int5(ts, 7),
        1, 1, 20, ...toWords5(hash),
        6, 0, 4, ...int5(3600, 4),
        ...new Array(104).fill(0)
      ];
      const pm = polymod([...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
      const checksum = [];
      for (let i = 0; i < 6; i++) checksum.push((pm >> (5 * (5 - i))) & 31);
      return `${hrp}1${[...data, ...checksum].map((w) => CHARSET[w]).join('')}`;
    };

    const preimage = 'cc'.repeat(32);
    const inv100 = makeBolt11(100, preimage);

    const registry = createAdapterRegistry();
    registry.register(createZeroCogsSettlement());
    registry.register({
      name: 'mock-x402',
      minSats: 0,
      rails: ['x402'],
      networks: ['*'],
      movesRealFunds: true,
      canSettle: (req) => req.rail === 'x402',
      payInvoice: async () => { throw new Error('not l402'); },
      pay: async (req) => ({
        proof: Buffer.from(JSON.stringify({ x402Version: 2, payload: { sig: '0xabc' } }), 'utf8').toString('base64'),
        proofKind: 'x402_payload',
        paidSats: 0,
        paidAmount: req.amount,
        feeSats: 0,
        durationMs: 2,
        txHash: '0x' + 'ab'.repeat(32)
      })
    });
    registry.register({
      name: 'breez-spark',
      minSats: 1,
      rails: ['l402'],
      networks: ['lightning'],
      movesRealFunds: true,
      canSettle: (req) => req.rail === 'l402' && req.network === 'lightning' && req.amountSats !== null,
      quoteFeeSats: async () => 4,
      payInvoice: async () => { throw new Error('unused'); },
      pay: async (req) => ({
        proof: preimage,
        proofKind: 'preimage',
        preimage,
        paidSats: req.amountSats,
        paidAmount: String(req.amountSats),
        feeSats: 4,
        durationMs: 2
      })
    });

    const l402Row = {
      id: 'svc-l402-live',
      name: 'L402 Live Sats API',
      url: 'https://l402-live.example/data',
      protocol: 'L402',
      rails: ['L402'],
      capabilities: ['sat-pricing'],
      supply_tier: 'tier1_curated',
      privacy_tier: 'green',
      verified: true,
      health_status: 'healthy',
      http_method: 'GET',
      price_sats: 100,
      price_usd: 0.005
    };
    const x402Row = {
      id: 'svc-x402-live',
      name: 'x402 Live API',
      url: 'https://x402-live.example/data',
      protocol: 'x402',
      rails: ['x402'],
      capabilities: ['sat-pricing'],
      supply_tier: 'tier1_curated',
      privacy_tier: 'green',
      verified: true,
      health_status: 'healthy',
      http_method: 'GET',
      price_usd: 0.02
    };

    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/sat-pricing/routes')) {
        return new Response(JSON.stringify({ routes: [l402Row, x402Row] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u.includes('/api/v2/discover')) {
        return new Response(JSON.stringify({ candidates: [l402Row, x402Row] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u.includes('/api/v1/services/svc-l402-live/fallbacks') || u.includes('/api/v1/services/svc-x402-live/fallbacks')) {
        return new Response(JSON.stringify({ fallbacks: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u.includes('/api/v1/services/svc-l402-live')) {
        return new Response(JSON.stringify(l402Row), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('/api/v1/services/svc-x402-live')) {
        return new Response(JSON.stringify(x402Row), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      const authHdr = init.headers?.Authorization || init.headers?.authorization;
      const paidX402 = init.headers?.['PAYMENT-SIGNATURE'] || init.headers?.['payment-signature'];
      if (u.includes('l402-live.example')) {
        if (authHdr && String(authHdr).startsWith('L402 ')) {
          return new Response(JSON.stringify({ paid: 'l402' }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        return new Response('pay l402', {
          status: 402,
          headers: { 'www-authenticate': `L402 macaroon="MAC_LIVE=", invoice="${inv100}"` }
        });
      }
      if (u.includes('x402-live.example')) {
        if (paidX402) {
          return new Response(JSON.stringify({ paid: 'x402' }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        return new Response('', { status: 402, headers: { 'payment-required': makeX402ChallengeHeader(20_000) } });
      }
      return new Response(JSON.stringify({ routes: [], candidates: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    };

    let btcFail = false;
    let btcCalls = 0;
    const router = await startTestRouter(t, {
      envOverrides: {
        ROUTER_AUTH_MODE: 'required',
        ROUTER_ROUTE_ORDER: 'direct-x402,direct-l402,saas-reseller',
        ROUTER_INDEX_API_BASE: 'https://catalog.test/api/v1'
      },
      overrides: {
        fetchImpl,
        registry,
        btcUsd: async () => {
          btcCalls += 1;
          if (btcFail) throw new Error('CoinGecko down');
          return 100_000;
        }
      }
    });
    const user = seedAccountAndKey(router, { accountId: 'acct_' + 'b4'.repeat(16) });

    // 2. discover surfaces price_sats & live buyer price_usd (0.105) and applies max_price_usd against live buyer price
    const discAll = await mcp2026CallTool(
      router.baseUrl,
      'discover',
      { capability: 'sat-pricing', limit: 20 },
      { token: user.token }
    );
    assert.equal(discAll.status, 200);
    assert.ok(!discAll.body.result.isError, JSON.stringify(discAll.body));
    assert.equal(btcCalls, 1, 'discover must resolve btcUsd in a single call');
    const byId = Object.fromEntries(discAll.body.result.structuredContent.services.map((s) => [s.id, s]));
    assert.equal(byId['svc-l402-live'].price_sats, 100);
    assert.equal(byId['svc-l402-live'].price_usd, 0.105);
    assert.equal(byId['svc-x402-live'].price_sats, null);
    assert.equal(byId['svc-x402-live'].price_usd, 0.021);

    // Local wrapper has price_sats: null
    const discLocal = await mcp2026CallTool(
      router.baseUrl,
      'discover',
      { protocol: 'reseller', limit: 5 },
      { token: user.token }
    );
    assert.equal(discLocal.status, 200);
    assert.ok(discLocal.body.result.structuredContent.services.length > 0);
    assert.equal(discLocal.body.result.structuredContent.services[0].price_sats, null);

    // max_price_usd: 0.05 filters out svc-l402-live ($0.105) even though stale price_usd was $0.005
    const discBudget = await mcp2026CallTool(
      router.baseUrl,
      'discover',
      { capability: 'sat-pricing', max_price_usd: 0.05, limit: 20 },
      { token: user.token }
    );
    assert.equal(discBudget.status, 200);
    const budgetIds = discBudget.body.result.structuredContent.services.map((s) => s.id);
    assert.deepEqual(budgetIds, ['svc-x402-live']);

    // btcUsd failure falls back to rawUsd without failing discover
    btcFail = true;
    const discBtcFail = await mcp2026CallTool(
      router.baseUrl,
      'discover',
      { capability: 'sat-pricing', max_price_usd: 0.5, limit: 20 },
      { token: user.token }
    );
    assert.equal(discBtcFail.status, 200);
    assert.ok(!discBtcFail.body.result.isError);
    assert.equal(discBtcFail.body.result.structuredContent.degraded, false);
    const failById = Object.fromEntries(discBtcFail.body.result.structuredContent.services.map((s) => [s.id, s]));
    assert.equal(failById['svc-l402-live'].price_usd, 0.00525);
    btcFail = false;

    // 3. L402 describe_and_quote exposes quoted_sats & quoted_fee_sats; x402 omits both
    const dqL402 = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { service_id: 'svc-l402-live' },
      { token: user.token }
    );
    assert.equal(dqL402.status, 200);
    const qL402 = dqL402.body.result.structuredContent.quote;
    assert.equal(qL402.firm, true);
    assert.equal(qL402.quoted_sats, 100);
    assert.equal(qL402.quoted_fee_sats, 4);

    const dqX402 = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { service_id: 'svc-x402-live' },
      { token: user.token }
    );
    assert.equal(dqX402.status, 200);
    const qX402 = dqX402.body.result.structuredContent.quote;
    assert.equal(qX402.firm, true);
    assert.equal('quoted_sats' in qX402, false);
    assert.equal('quoted_fee_sats' in qX402, false);

    // 4. L402 invoke exposes fee_sats (validated by receiptSchema outputSchema); x402 omits fee_sats
    const invL402 = await mcp2026CallTool(
      router.baseUrl,
      'invoke',
      { service_id: 'svc-l402-live' },
      { token: user.token }
    );
    assert.equal(invL402.status, 200);
    assert.ok(!invL402.body.result.isError, JSON.stringify(invL402.body));
    assert.equal(invL402.body.result.structuredContent.fee_sats, 4);
    assert.equal(invL402.body.result._meta['io.402index/receipt'].fee_sats, 4);

    const invX402 = await mcp2026CallTool(
      router.baseUrl,
      'invoke',
      { service_id: 'svc-x402-live' },
      { token: user.token }
    );
    assert.equal(invX402.status, 200);
    assert.ok(!invX402.body.result.isError, JSON.stringify(invX402.body));
    assert.equal('fee_sats' in invX402.body.result.structuredContent, false);
    assert.equal('fee_sats' in invX402.body.result._meta['io.402index/receipt'], false);
  });

  test('Issue #681: MCP tools/list emits non-empty inputSchema property descriptions on all 4 tools and lowercase protocols in discover description', async (t) => {
    const router = await startTestRouter(t, {
      envOverrides: { ROUTER_AUTH_MODE: 'off' }
    });
    const listRes = await mcp2026ListTools(router.baseUrl);
    assert.equal(listRes.status, 200);
    const tools = listRes.body.result.tools;
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
    for (const toolName of ['discover', 'describe_and_quote', 'invoke', 'account_status']) {
      const tool = byName[toolName];
      assert.ok(tool, `missing tool ${toolName}`);
      const props = tool.inputSchema?.properties ?? {};
      const keys = Object.keys(props);
      assert.ok(keys.length > 0, `${toolName} must declare inputSchema properties`);
      for (const field of keys) {
        assert.equal(
          typeof props[field].description,
          'string',
          `${toolName}.inputSchema.properties.${field} must have a string description`
        );
        assert.ok(
          props[field].description.trim().length > 0,
          `${toolName}.inputSchema.properties.${field} description must be non-empty`
        );
      }
    }
    assert.match(byName.discover.description, /l402, x402, mpp, and reseller/);
    assert.doesNotMatch(byName.discover.description, /L402, x402, MPP/);
  });

  test('Issue #696: describe_and_quote sets degraded:true on non-budget ALL_CANDIDATES_FAILED (NO_PATH_FOUND, upstream 502) and degraded:false on pure under-budget ALL_CANDIDATES_FAILED (reseller & single-rail x402 with dual routes active)', async (t) => {
    const LEAK_SECRET = 'test-issue-696-secret-sentinel';
    const makeBolt11 = (amountSats, preimageHex) => {
      const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
      const polymod = (vals) => {
        const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
        let chk = 1;
        for (const v of vals) {
          const b = chk >> 25;
          chk = ((chk & 0x1ffffff) << 5) ^ v;
          for (let i = 0; i < 5; i++) if ((b >> i) & 1) chk ^= GEN[i];
        }
        return chk;
      };
      const hrpExpand = (h) => {
        const r = [];
        for (let i = 0; i < h.length; i++) r.push(h.charCodeAt(i) >> 5);
        r.push(0);
        for (let i = 0; i < h.length; i++) r.push(h.charCodeAt(i) & 31);
        return r;
      };
      const toWords5 = (bytes) => {
        const out = [];
        let acc = 0;
        let bits = 0;
        for (const b of bytes) {
          acc = (acc << 8) | b;
          bits += 8;
          while (bits >= 5) {
            bits -= 5;
            out.push((acc >> bits) & 31);
          }
        }
        if (bits > 0) out.push((acc << (5 - bits)) & 31);
        return out;
      };
      const int5 = (val, count) => {
        const out = [];
        for (let i = count - 1; i >= 0; i--) out.push(Number((BigInt(val) >> BigInt(i * 5)) & 31n));
        return out;
      };
      const hrp = `lnbc${amountSats * 10}n`;
      const hash = createHash('sha256').update(Buffer.from(preimageHex, 'hex')).digest();
      const ts = Math.floor(Date.now() / 1000) - 30;
      const data = [
        ...int5(ts, 7),
        1, 1, 20, ...toWords5(hash),
        6, 0, 4, ...int5(3600, 4),
        ...new Array(104).fill(0)
      ];
      const pm = polymod([...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
      const checksum = [];
      for (let i = 0; i < 6; i++) checksum.push((pm >> (5 * (5 - i))) & 31);
      return `${hrp}1${[...data, ...checksum].map((w) => CHARSET[w]).join('')}`;
    };

    const inv50 = makeBolt11(50, 'dd'.repeat(32));
    const registry = createAdapterRegistry();
    registry.register(createZeroCogsSettlement());
    registry.register(createWholesaleResellerSettlement());
    registry.register({
      name: 'mock-x402',
      minSats: 0,
      rails: ['x402'],
      networks: ['*'],
      movesRealFunds: true,
      canSettle: (req) => req.rail === 'x402',
      payInvoice: async () => { throw new Error('unused'); },
      pay: async (req) => ({
        proof: Buffer.from(JSON.stringify({ x402Version: 2, payload: { sig: '0xabc' } }), 'utf8').toString('base64'),
        proofKind: 'x402_payload',
        paidSats: 0,
        paidAmount: req.amount,
        feeSats: 0,
        durationMs: 2
      })
    });
    registry.register({
      name: 'mock-mpp',
      minSats: 0,
      rails: ['mpp'],
      networks: ['*'],
      movesRealFunds: true,
      canSettle: (req) => req.rail === 'mpp',
      payInvoice: async () => { throw new Error('unused'); },
      pay: async (req) => ({
        proof: 'Payment mock',
        proofKind: 'mpp_credential',
        paidSats: 0,
        paidAmount: req.amount,
        feeSats: 0,
        durationMs: 2
      })
    });
    registry.register({
      name: 'breez-spark',
      minSats: 1,
      rails: ['l402'],
      networks: ['lightning'],
      movesRealFunds: true,
      canSettle: (req) => req.rail === 'l402' && req.network === 'lightning' && req.amountSats !== null,
      quoteFeeSats: async () => {
        throw new Error(`breez-spark prepareSendPayment failed: NO_PATH_FOUND secret=${LEAK_SECRET}`);
      },
      payInvoice: async () => { throw new Error('unused'); },
      pay: async () => { throw new Error('unused'); }
    });

    const l402Unroutable = {
      id: 'svc-ln-nopath',
      name: 'Unroutable L402',
      url: 'https://ln-nopath.example/v1/run',
      protocol: 'L402',
      rails: ['L402'],
      capabilities: ['ln-test'],
      supply_tier: 'tier1_curated',
      privacy_tier: 'green',
      health_status: 'healthy',
      http_method: 'GET',
      price_sats: 50
    };
    const upstream502 = {
      id: 'svc-upstream-502',
      name: 'Upstream 502 API',
      url: 'https://broken-502.example/v1/run',
      protocol: 'x402',
      rails: ['x402'],
      capabilities: ['err-test'],
      supply_tier: 'tier1_curated',
      privacy_tier: 'green',
      health_status: 'healthy',
      http_method: 'GET',
      price_usd: 0.01
    };
    const x402Expensive = {
      id: 'svc-x402-budget',
      name: 'Priced x402 API',
      url: 'https://priced-x402.example/v1/run',
      protocol: 'x402',
      rails: ['x402'],
      capabilities: ['budget-test'],
      supply_tier: 'tier1_curated',
      privacy_tier: 'green',
      health_status: 'healthy',
      http_method: 'GET',
      price_usd: 0.05
    };

    const byId = {
      [l402Unroutable.id]: l402Unroutable,
      [upstream502.id]: upstream502,
      [x402Expensive.id]: x402Expensive
    };

    const fetchImpl = async (url) => {
      const u = String(url);
      for (const [id, row] of Object.entries(byId)) {
        if (u.includes(`/api/v1/services/${id}/fallbacks`)) {
          return new Response(JSON.stringify({ service_id: id, fallbacks: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        if (u.includes(`/api/v1/services/${id}`)) {
          return new Response(JSON.stringify(row), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
      }
      if (u.includes('ln-nopath.example')) {
        return new Response('pay', {
          status: 402,
          headers: { 'www-authenticate': `L402 macaroon="MAC_NP=", invoice="${inv50}"` }
        });
      }
      if (u.includes('broken-502.example')) {
        return new Response('bad gateway', { status: 502 });
      }
      if (u.includes('priced-x402.example')) {
        // Single-rail x402 (no MPP header) returning $0.05 firm quote
        return new Response('', {
          status: 402,
          headers: { 'payment-required': makeX402ChallengeHeader(50_000) }
        });
      }
      return new Response(JSON.stringify({ routes: [], candidates: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    };

    const router = await startTestRouter(t, {
      envOverrides: {
        ROUTER_AUTH_MODE: 'required',
        ROUTER_ROUTE_ORDER: 'saas-reseller,direct-x402,direct-mpp,direct-l402',
        ROUTER_INDEX_API_BASE: 'https://catalog.test/api/v1',
        ROUTER_ADMIN_SECRET: LEAK_SECRET,
        VENDOR_KEY_MISTRAL_OCR: 'test-mistral-ocr-key'
      },
      overrides: { fetchImpl, registry }
    });
    const user = seedAccountAndKey(router, { accountId: 'acct_' + 'e1'.repeat(16) });

    // (a1) LN NO_PATH_FOUND -> ALL_CANDIDATES_FAILED with degraded: true and sanitized quote_error_detail
    const lnRes = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { service_id: l402Unroutable.id },
      { token: user.token }
    );
    assert.equal(lnRes.status, 200);
    const lnSc = lnRes.body.result.structuredContent;
    assert.equal(lnSc.degraded, true, 'LN NO_PATH_FOUND ALL_CANDIDATES_FAILED must set degraded: true');
    assert.equal(lnSc.quote.quote_error, 'ALL_CANDIDATES_FAILED');
    assert.equal(typeof lnSc.quote.quote_error_detail, 'string');
    assert.match(lnSc.quote.quote_error_detail, /NO_PATH_FOUND/);
    assert.equal(lnSc.quote.quote_error_detail.includes(LEAK_SECRET), false);

    // (a2) Upstream 502 -> ALL_CANDIDATES_FAILED with degraded: true + quote_error_detail
    const err502Res = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { service_id: upstream502.id },
      { token: user.token }
    );
    assert.equal(err502Res.status, 200);
    const err502Sc = err502Res.body.result.structuredContent;
    assert.equal(err502Sc.degraded, true, 'upstream 502 ALL_CANDIDATES_FAILED must set degraded: true');
    assert.equal(err502Sc.quote.quote_error, 'ALL_CANDIDATES_FAILED');
    assert.equal(typeof err502Sc.quote.quote_error_detail, 'string');

    // (b1) Pure under-budget rejection on reseller canonical route doc-parse -> degraded: false
    const resellerBudgetRes = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { route: 'doc-parse', params: { document_url: 'https://example.com/doc.pdf' }, max_price_usd: 0.0001 },
      { token: user.token }
    );
    assert.equal(resellerBudgetRes.status, 200);
    const resellerBudgetSc = resellerBudgetRes.body.result.structuredContent;
    assert.equal(resellerBudgetSc.quote.quote_error, 'ALL_CANDIDATES_FAILED');
    assert.equal(resellerBudgetSc.degraded, false, 'under-budget doc-parse must keep degraded: false');

    // (b2) Pure under-budget rejection on single-rail x402 endpoint with BOTH direct-x402 and direct-mpp active -> degraded: false
    const x402BudgetRes = await mcp2026CallTool(
      router.baseUrl,
      'describe_and_quote',
      { service_id: x402Expensive.id, max_price_usd: 0.001 },
      { token: user.token }
    );
    assert.equal(x402BudgetRes.status, 200);
    const x402BudgetSc = x402BudgetRes.body.result.structuredContent;
    assert.equal(x402BudgetSc.quote.quote_error, 'ALL_CANDIDATES_FAILED');
    assert.equal(
      x402BudgetSc.degraded,
      false,
      'under-budget single-rail x402 endpoint with direct-x402+direct-mpp active must keep degraded: false'
    );
  });

  test('Issue #696: account_status recent_receipts exposes numeric fee_sats (0 and >0) on L402 rows and omits it on NULL-fee L402 and non-L402 rows across initial and before_seq pages', async (t) => {
    const router = await startTestRouter(t, {
      envOverrides: { ROUTER_AUTH_MODE: 'required' }
    });
    const tenant = seedAccountAndKey(router, {
      accountId: 'acct_' + 'e2'.repeat(16),
      paidMicros: 5_000_000
    });
    const ledger = createLedger(router.routerDb, { receiptStore: router.receiptStore });

    const seedRow = ({ serviceId, rail, network, route, adapter, feeSats }) => {
      const lid = ledger.recordSettlement({
        principal: tenant.accountId,
        vkId: tenant.vkId,
        serviceId,
        upstream: `https://${serviceId}.example/v1/run`,
        rail,
        network,
        route,
        adapter,
        quotedSats: rail === 'l402' ? 100 : 0,
        settledSats: rail === 'l402' ? 100 : 0,
        feeSats,
        chargedUsd: 0.01,
        cogsUsd: 0.009,
        btcUsd: rail === 'l402' ? 100_000 : null,
        paymentIntent: `ledger:${serviceId}`,
        jobNonce: null
      });
      if (feeSats === null) {
        router.routerDb.prepare('UPDATE spend_ledger SET fee_sats = NULL WHERE id = ?').run(lid);
      }
      const summary = ledger.recordDelivery(lid, { delivered: true, latencyMs: 30 });
      return { ledgerId: lid, seq: summary.receipt_seq };
    };

    // Seed 6 rows across rails so pagination with receipts_limit: 3 spans both pages
    const rReseller = seedRow({ serviceId: 'svc-fee-reseller', rail: 'reseller', network: 'zero-cogs', route: 'saas-reseller', adapter: 'zero-cogs', feeSats: 0 });
    const rMpp = seedRow({ serviceId: 'svc-fee-mpp', rail: 'mpp', network: 'tempo', route: 'direct-mpp', adapter: 'mpp-tempo', feeSats: 0 });
    const rX402 = seedRow({ serviceId: 'svc-fee-x402', rail: 'x402', network: 'eip155:8453', route: 'direct-x402', adapter: 'x402-base', feeSats: 0 });
    const rL402Null = seedRow({ serviceId: 'svc-fee-l402-null', rail: 'l402', network: 'lightning', route: 'direct-l402', adapter: 'breez-spark', feeSats: null });
    const rL402Zero = seedRow({ serviceId: 'svc-fee-l402-zero', rail: 'l402', network: 'lightning', route: 'direct-l402', adapter: 'breez-spark', feeSats: 0 });
    const rL402Pos = seedRow({ serviceId: 'svc-fee-l402-pos', rail: 'l402', network: 'lightning', route: 'direct-l402', adapter: 'breez-spark', feeSats: 4 });

    // Page 1 (initial): 3 newest rows -> rL402Pos (fee_sats: 4), rL402Zero (fee_sats: 0), rL402Null (omitted)
    const page1 = await mcp2026CallTool(
      router.baseUrl,
      'account_status',
      { receipts_limit: 3 },
      { token: tenant.token }
    );
    assert.equal(page1.status, 200);
    assert.ok(!page1.body.result.isError);
    const p1Rows = page1.body.result.structuredContent.recent_receipts;
    assert.deepEqual(
      p1Rows.map((r) => r.service_id),
      ['svc-fee-l402-pos', 'svc-fee-l402-zero', 'svc-fee-l402-null']
    );
    assert.equal(p1Rows[0].fee_sats, 4);
    assert.equal(p1Rows[1].fee_sats, 0);
    assert.equal(Object.hasOwn(p1Rows[2], 'fee_sats'), false, 'NULL-fee L402 row must omit fee_sats');

    // Page 2 (before_seq): remaining 3 non-L402 rows -> all omit fee_sats
    const page2 = await mcp2026CallTool(
      router.baseUrl,
      'account_status',
      { receipts_limit: 3, before_seq: rL402Null.seq },
      { token: tenant.token }
    );
    assert.equal(page2.status, 200);
    assert.ok(!page2.body.result.isError);
    const p2Rows = page2.body.result.structuredContent.recent_receipts;
    assert.deepEqual(
      p2Rows.map((r) => r.service_id),
      ['svc-fee-x402', 'svc-fee-mpp', 'svc-fee-reseller']
    );
    for (const row of p2Rows) {
      assert.equal(Object.hasOwn(row, 'fee_sats'), false, `non-L402 rail ${row.rail} must omit fee_sats`);
    }

    // Verify before_seq page starting after rL402Pos also preserves numeric fee_sats: 0 on L402
    const pageMid = await mcp2026CallTool(
      router.baseUrl,
      'account_status',
      { receipts_limit: 2, before_seq: rL402Pos.seq },
      { token: tenant.token }
    );
    assert.equal(pageMid.status, 200);
    const midRows = pageMid.body.result.structuredContent.recent_receipts;
    assert.equal(midRows[0].receipt_seq, rL402Zero.seq);
    assert.equal(midRows[0].fee_sats, 0);
    assert.equal(midRows[1].receipt_seq, rL402Null.seq);
    assert.equal(Object.hasOwn(midRows[1], 'fee_sats'), false);
    assert.ok(rReseller.seq < rMpp.seq && rMpp.seq < rX402.seq);
  });
});
