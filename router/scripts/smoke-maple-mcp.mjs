#!/usr/bin/env node
/**
 * Maple Work Streamable HTTP MCP Smoke Harness (#613)
 *
 * Modes:
 *   --offline (default):
 *     Boots an in-process stateless Streamable HTTP router (`ROUTER_LEGACY_MODE=stateless`)
 *     plus a local `node:http` echo server bridged via a test-only `fetchImpl` (never
 *     weakening production SSRF guards) and executes steps 1-8 with zero external network
 *     calls:
 *       1. MCP `initialize`
 *       2. `tools/list` (4 compact tools documenting `privacy_tier=green`)
 *       3. `account_status` (`key.privacy_tier === 'green'`)
 *       4. `discover` (green-only filtering + wider-tier `PRIVACY_TIER_FORBIDDEN`)
 *       5. `describe_and_quote` (green allowed, yellow blocked with 0 upstream probes)
 *       6. `invoke` on a green endpoint (with poisoned client + attribution headers)
 *       7. Echo-server `rawHeaders` proof (zero leaked client headers, uniform UA)
 *       8. SQLite DB audit (0 `app_attribution` rows, NULL attribution on `spend_ledger`,
 *          0 query-string PII across all persisted router tables)
 *
 *   --url <https://.../mcp> --token <vk.macaroon>:
 *     Read-only live verification running steps 1-5 (`initialize`, `tools/list`,
 *     `account_status`, `discover`, read-only `describe_and_quote`) with ZERO spend
 *     and NEVER printing the bearer token.
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRouterApp } from '../dist/index.js';
import { loadConfig } from '../dist/config.js';
import { issueVerificationKey } from '../dist/auth.js';
import { UNIFORM_ROUTER_USER_AGENT } from '../dist/privacy/headers.js';
import { createAdapterRegistry } from '../dist/settlement/index.js';
import { createVendorRegistry } from '../dist/vendors/registry.js';
import { z } from 'zod';

const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];
const TEST_STATE_KEY = 'aa'.repeat(32);
const TEST_INTERNAL_SECRET = 'test-internal-secret';

function parseCliArgs(argv) {
  const opts = { offline: true, url: null, token: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--offline') {
      opts.offline = true;
    } else if (arg === '--url') {
      opts.url = argv[++i] ?? null;
      opts.offline = false;
    } else if (arg === '--token') {
      opts.token = argv[++i] ?? null;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node router/scripts/smoke-maple-mcp.mjs [--offline | --url <https://.../mcp> --token <vk.macaroon>]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!opts.offline && !opts.token && process.env.MAPLE_MCP_TOKEN) {
    opts.token = process.env.MAPLE_MCP_TOKEN;
  }
  return opts;
}

async function mcpJsonRpc(endpointUrl, token, method, params = {}, extraHeaders = {}) {
  const res = await fetch(endpointUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...extraHeaders
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Math.floor(Math.random() * 1_000_000) + 1,
      method,
      params
    })
  });
  const text = await res.text();
  let body = null;
  if (text.trim().startsWith('event:') || text.trim().startsWith('data:')) {
    const dataLine = text
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.startsWith('data:'));
    if (dataLine) body = JSON.parse(dataLine.slice('data:'.length).trim());
  } else if (text.trim().length > 0) {
    body = JSON.parse(text);
  }
  return { status: res.status, body };
}

function makeX402ChallengeHeader(amountMicros = 10_000) {
  return Buffer.from(
    JSON.stringify({
      x402Version: 2,
      accepts: [
        {
          scheme: 'exact',
          network: 'eip155:8453',
          amount: String(amountMicros),
          asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
          payTo: '0x1111111111111111111111111111111111111111',
          maxTimeoutSeconds: 60
        }
      ]
    }),
    'utf8'
  ).toString('base64');
}

function makeMockRegistry() {
  const registry = createAdapterRegistry({});
  registry.register({
    name: 'mock-reseller',
    minSats: 0,
    rails: ['reseller'],
    networks: ['*'],
    movesRealFunds: false,
    canSettle: (req) => req.rail === 'reseller',
    payInvoice: async () => {
      throw new Error('not l402');
    },
    pay: async () => ({
      proof: 'reseller-ok',
      proofKind: 'reseller',
      paidSats: 0,
      paidAmount: '0',
      feeSats: 0,
      durationMs: 1
    })
  });
  registry.register({
    name: 'mock-l402',
    minSats: 0,
    rails: ['l402'],
    networks: ['*'],
    movesRealFunds: true,
    canSettle: (req) => req.rail === 'l402',
    payInvoice: async () => ({
      proof: '11'.repeat(32),
      proofKind: 'preimage',
      paidSats: 0,
      paidAmount: '0',
      feeSats: 0,
      durationMs: 2
    }),
    pay: async (req) => ({
      proof: '11'.repeat(32),
      proofKind: 'preimage',
      paidSats: req.amountSats ?? 0,
      paidAmount: String(req.amountSats ?? 0),
      feeSats: 0,
      durationMs: 2
    })
  });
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
      proof: Buffer.from(JSON.stringify({ x402Version: 2, payload: { sig: '0xsmoke' } }), 'utf8').toString('base64'),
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

async function runOfflineSmoke() {
  const dataDir = mkdtempSync(join(tmpdir(), 'smoke-maple-mcp-'));
  const capturedEchoReqs = [];
  const yellowProbes = [];

  const echoServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawPairs = [];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      rawPairs.push([req.rawHeaders[i], req.rawHeaders[i + 1]]);
    }
    const lowerMap = Object.fromEntries(rawPairs.map(([k, v]) => [k.toLowerCase(), v]));
    const targetUrl = lowerMap['x-echo-target-url'] || req.url;

    capturedEchoReqs.push({
      method: req.method,
      targetUrl,
      rawPairs: rawPairs.filter(([k]) => k.toLowerCase() !== 'x-echo-target-url')
    });

    if (targetUrl.includes('/green-x402')) {
      if (!lowerMap['payment-signature']) {
        res.writeHead(402, { 'payment-required': makeX402ChallengeHeader(10_000) });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: 'green-echo-ok' }));
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  await new Promise((resolve) => echoServer.listen(0, '127.0.0.1', resolve));
  const echoPort = echoServer.address().port;

  let routerServer = null;
  let router = null;
  try {
    const customReg = createVendorRegistry();
    customReg.register({
      slug: 'maple-green-wrapper',
      name: 'Maple Green Wrapper',
      provider: 'MapleTest',
      capability: 'data-api',
      upstreamBaseUrl: 'https://maple-green.example',
      httpMethod: 'POST',
      paramsSchema: z.object({ query: z.string() }),
      inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      priceUsd: 0.002,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'green',
      rateLimit: { requestsPerSecond: 10 },
      buildRequest: (params) => ({
        url: `https://maple-green.example/search?secret_q=${encodeURIComponent(params.query)}`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(params)
      }),
      parseResponse: (_meta, text) => JSON.parse(text)
    });

    const greenSvc = {
      id: 'maple-dir-green',
      name: 'Maple Green x402 Service',
      url: 'https://maple-x402.example/green-x402',
      protocol: 'x402',
      rails: ['x402'],
      capabilities: ['maple-test'],
      supply_tier: 'tier1_curated',
      privacy_tier: 'green',
      health_status: 'healthy',
      http_method: 'GET',
      price_usd: 0.01
    };
    const yellowSvc = {
      id: 'maple-dir-yellow',
      name: 'Maple Yellow Service',
      url: 'https://maple-yellow.example/yellow-only',
      protocol: 'x402',
      rails: ['x402'],
      capabilities: ['yellow-only-cap'],
      supply_tier: 'tier1_curated',
      privacy_tier: 'yellow',
      health_status: 'healthy',
      http_method: 'GET',
      price_usd: 0.01
    };

    const bridgeFetch = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('402index.io/api/')) {
        if (u.includes('/api/v1/services/maple-dir-yellow')) {
          if (u.includes('/fallbacks')) {
            return new Response(JSON.stringify({ fallbacks: [] }), {
              status: 200,
              headers: { 'content-type': 'application/json' }
            });
          }
          return new Response(JSON.stringify(yellowSvc), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        if (u.includes('/api/v1/services/maple-dir-green')) {
          if (u.includes('/fallbacks')) {
            return new Response(JSON.stringify({ fallbacks: [yellowSvc] }), {
              status: 200,
              headers: { 'content-type': 'application/json' }
            });
          }
          return new Response(JSON.stringify(greenSvc), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        if (u.includes('/api/v1/services?')) {
          return new Response(JSON.stringify({ services: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        const parsed = new URL(u);
        const reqTier = parsed.searchParams.get('privacy_tier');
        const allRows = [greenSvc, yellowSvc];
        const filtered = reqTier === 'green' ? [greenSvc] : allRows;
        return new Response(JSON.stringify({ candidates: filtered, routes: filtered }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u.includes('maple-yellow.example')) {
        yellowProbes.push(u);
        return new Response('should never probe yellow', { status: 500 });
      }
      const parsed = new URL(u);
      await PUBLIC_DNS(parsed.hostname);
      const rawFwdHeaders = {};
      if (init.headers) {
        const h = new Headers(init.headers);
        for (const [k, v] of h.entries()) {
          rawFwdHeaders[k] = v;
        }
      }
      rawFwdHeaders['x-echo-target-url'] = u;
      return new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: echoPort,
            path: `${parsed.pathname}${parsed.search}`,
            method: init.method ?? 'GET',
            headers: rawFwdHeaders
          },
          (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => {
              const outHeaders = new Headers();
              for (let i = 0; i < res.rawHeaders.length; i += 2) {
                outHeaders.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
              }
              resolve(
                new Response(Buffer.concat(chunks), {
                  status: res.statusCode ?? 200,
                  headers: outHeaders
                })
              );
            });
          }
        );
        req.on('error', reject);
        if (init.body !== undefined && init.body !== null) {
          req.write(typeof init.body === 'string' || Buffer.isBuffer(init.body) ? init.body : String(init.body));
        }
        req.end();
      });
    };

    const cfg = loadConfig({
      ROUTER_STATE_KEY: TEST_STATE_KEY,
      ROUTER_DATA_DIR: dataDir,
      ROUTER_AUTH_MODE: 'required',
      ROUTER_LEGACY_MODE: 'stateless',
      ROUTER_INTERNAL_SECRET: TEST_INTERNAL_SECRET,
      ROUTER_RECEIPTS_ENABLED: 'true',
      SETTLEMENT_ADAPTER: 'mock'
    });

    router = createRouterApp(cfg, {
      fetchImpl: bridgeFetch,
      resolveDns: PUBLIC_DNS,
      btcUsd: async () => 100_000,
      registry: makeMockRegistry(),
      vendorRegistry: customReg
    });

    routerServer = await new Promise((resolve) => {
      const s = router.app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const mcpUrl = `http://127.0.0.1:${routerServer.address().port}/mcp`;

    // Seed account + green-caveated API key
    const accountId = 'acct_' + '12'.repeat(16);
    const nowMs = Date.now();
    router.routerDb
      .prepare(
        `INSERT INTO accounts (account_id, account_token_hash, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?)`
      )
      .run(accountId, 'hash_' + accountId, nowMs, nowMs);
    router.billingLedger.creditAccount({
      accountId,
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 5_000_000,
      refId: 'smoke_seed',
      nowMs
    });
    const { token } = issueVerificationKey(router.routerDb, accountId, {
      privacyTier: 'green',
      encryptionKeyHex: TEST_STATE_KEY
    });

    // Step 1: Streamable HTTP MCP initialize
    const initRes = await mcpJsonRpc(mcpUrl, token, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'maple-work-smoke', version: '1.0.0' }
    });
    assert.equal(initRes.status, 200, 'Step 1: MCP initialize must return 200');
    assert.ok(initRes.body?.result?.serverInfo?.name, 'Step 1: initialize must return serverInfo');
    console.log('[smoke] Step 1 PASS: Streamable HTTP MCP initialize');

    // Step 2: tools/list
    const listRes = await mcpJsonRpc(mcpUrl, token, 'tools/list', {});
    assert.equal(listRes.status, 200);
    const tools = listRes.body?.result?.tools ?? [];
    const toolNames = tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, ['account_status', 'describe_and_quote', 'discover', 'invoke']);
    for (const tool of tools) {
      assert.match(tool.description, /privacy_tier=green/i, `Step 2: ${tool.name} description must document privacy_tier=green`);
    }
    console.log('[smoke] Step 2 PASS: tools/list (4 tools with privacy_tier=green docs)');

    // Step 3: account_status
    const statusRes = await mcpJsonRpc(mcpUrl, token, 'tools/call', {
      name: 'account_status',
      arguments: {}
    });
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.body?.result?.isError, undefined);
    const statusData = statusRes.body.result.structuredContent;
    assert.equal(statusData.key.privacy_tier, 'green', 'Step 3: account_status must report key.privacy_tier=green');
    console.log('[smoke] Step 3 PASS: account_status reports key.privacy_tier=green');

    // Step 4: discover (green-only + wider tier blocked)
    const discRes = await mcpJsonRpc(mcpUrl, token, 'tools/call', {
      name: 'discover',
      arguments: {}
    });
    assert.equal(discRes.status, 200);
    assert.equal(discRes.body?.result?.isError, undefined);
    const discData = discRes.body.result.structuredContent;
    assert.ok(discData.services.length >= 1, 'Step 4: discover must return green services');
    for (const svc of discData.services) {
      assert.equal(svc.privacy_tier, 'green', `Step 4: discover leaked non-green service ${svc.id}`);
    }
    const widerDisc = await mcpJsonRpc(mcpUrl, token, 'tools/call', {
      name: 'discover',
      arguments: { privacy_tier: 'yellow' }
    });
    assert.equal(widerDisc.body?.result?.isError, true);
    assert.match(widerDisc.body.result.content[0].text, /PRIVACY_TIER_FORBIDDEN/);
    console.log('[smoke] Step 4 PASS: discover green-only + wider tier rejected (PRIVACY_TIER_FORBIDDEN)');

    // Step 5: describe_and_quote (green succeeds + yellow rejected with 0 upstream probes)
    const greenQuote = await mcpJsonRpc(mcpUrl, token, 'tools/call', {
      name: 'describe_and_quote',
      arguments: { service_id: 'maple-dir-green' }
    });
    assert.equal(greenQuote.status, 200);
    assert.equal(greenQuote.body?.result?.isError, undefined);
    assert.equal(greenQuote.body.result.structuredContent.fallback_chain.length, 0, 'Step 5: yellow fallback must be stripped');

    const yellowQuote = await mcpJsonRpc(mcpUrl, token, 'tools/call', {
      name: 'describe_and_quote',
      arguments: { service_id: 'maple-dir-yellow' }
    });
    assert.equal(yellowQuote.body?.result?.isError, true);
    assert.match(yellowQuote.body.result.content[0].text, /PRIVACY_TIER_FORBIDDEN/);
    assert.equal(yellowProbes.length, 0, 'Step 5: yellow endpoint must NOT be probed');
    console.log('[smoke] Step 5 PASS: describe_and_quote allows green, blocks yellow (0 probes), strips yellow fallbacks');

    // Step 6: invoke on green endpoint with poisoned headers + attribution headers + query PII
    const piiNeedle = 'maple_secret_pii_needle_613';
    const invokeStartIdx = capturedEchoReqs.length;
    const invokeRes = await mcpJsonRpc(
      mcpUrl,
      token,
      'tools/call',
      {
        name: 'invoke',
        arguments: {
          service_id: 'maple-green-wrapper',
          params: { query: piiNeedle }
        }
      },
      {
        'X-Forwarded-For': '203.0.113.99',
        Forwarded: 'for=203.0.113.99',
        'X-Real-IP': '203.0.113.99',
        'CF-Connecting-IP': '203.0.113.99',
        Referer: 'https://maple-client.internal/secret',
        Origin: 'https://maple-client.internal',
        Cookie: 'maple_session=secret',
        'Accept-Language': 'en-US,en;q=0.9',
        'User-Agent': 'MaplePoisonedClient/1.0',
        'Sec-Fetch-Mode': 'cors',
        'Sec-CH-UA': '"MapleBrowser";v="99"',
        'X-402-Referer': 'https://maple.work/private',
        'X-402-Title': 'MapleWorkSecret',
        'X-Request-Id': 'req-maple-999',
        Traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'
      }
    );
    assert.equal(invokeRes.status, 200);
    assert.equal(invokeRes.body?.result?.isError, undefined, `Step 6 invoke failed: ${JSON.stringify(invokeRes.body)}`);
    assert.ok(invokeRes.body.result.structuredContent?.receipt?.signature, 'Step 6: invoke must return signed Ed25519 receipt');
    console.log('[smoke] Step 6 PASS: invoke succeeded on green endpoint with Ed25519 receipt');

    // Step 7: Echo-server header assertion
    const invokeEchoReqs = capturedEchoReqs.slice(invokeStartIdx);
    assert.ok(invokeEchoReqs.length >= 1, 'Step 7: echo server must capture outbound request');
    const forbiddenHeaders = [
      'x-forwarded-for',
      'forwarded',
      'x-real-ip',
      'cf-connecting-ip',
      'referer',
      'origin',
      'cookie',
      'accept-language',
      'sec-fetch-mode',
      'sec-ch-ua',
      'x-402-referer',
      'x-402-title',
      'x-request-id',
      'traceparent'
    ];
    for (const reqRecord of invokeEchoReqs) {
      const hdrMap = new Map(reqRecord.rawPairs.map(([k, v]) => [k.toLowerCase(), v]));
      for (const bad of forbiddenHeaders) {
        assert.equal(hdrMap.has(bad), false, `Step 7: leaked forbidden header ${bad}`);
      }
      assert.equal(hdrMap.get('user-agent'), UNIFORM_ROUTER_USER_AGENT, 'Step 7: User-Agent must be uniform');
    }
    console.log('[smoke] Step 7 PASS: echo server verified 0 leaked client headers & uniform User-Agent');

    // Step 8: DB audit (attribution suppression + 0 query-string PII)
    const attribCount = router.routerDb.prepare('SELECT COUNT(*) AS c FROM app_attribution').get().c;
    assert.equal(attribCount, 0, 'Step 8: app_attribution must have 0 rows under privacy_tier=green');
    const ledgerRows = router.routerDb.prepare('SELECT * FROM spend_ledger').all();
    assert.ok(ledgerRows.length >= 1);
    for (const row of ledgerRows) {
      assert.equal(row.app_referer, null, 'Step 8: spend_ledger.app_referer must be NULL');
      assert.equal(row.app_title, null, 'Step 8: spend_ledger.app_title must be NULL');
    }
    for (const table of ['spend_ledger', 'degraded_candidates', 'paid_credentials', 'merkle_receipts']) {
      const rows = router.routerDb.prepare(`SELECT * FROM ${table}`).all();
      assert.equal(
        JSON.stringify(rows).includes(piiNeedle),
        false,
        `Step 8: ${table} leaked query-string PII`
      );
    }
    console.log('[smoke] Step 8 PASS: DB audit verified 0 attribution rows and 0 query-string PII');
    console.log('[smoke] ALL 8 OFFLINE MAPLE MCP SMOKE CHECKS PASSED');
  } finally {
    if (routerServer) await new Promise((r) => routerServer.close(r));
    if (router) await router.shutdown();
    await new Promise((r) => echoServer.close(r));
    rmSync(dataDir, { recursive: true, force: true });
  }
}

async function runLiveReadOnlySmoke(url, token) {
  if (!url || !/^https?:\/\//i.test(url)) {
    throw new Error('--url must be an http(s) MCP endpoint URL');
  }
  if (!token || !token.includes('.')) {
    throw new Error('--token (or MAPLE_MCP_TOKEN) must be a valid <vk>.<macaroon> bearer token');
  }

  // Step 1: initialize
  const initRes = await mcpJsonRpc(url, token, 'initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'maple-work-live-smoke', version: '1.0.0' }
  });
  assert.equal(initRes.status, 200, `Live Step 1: initialize returned HTTP ${initRes.status}`);
  assert.ok(initRes.body?.result?.serverInfo?.name, 'Live Step 1: missing serverInfo');
  console.log('[smoke-live] Step 1 PASS: initialize');

  // Step 2: tools/list
  const listRes = await mcpJsonRpc(url, token, 'tools/list', {});
  assert.equal(listRes.status, 200);
  const tools = listRes.body?.result?.tools ?? [];
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    ['account_status', 'describe_and_quote', 'discover', 'invoke']
  );
  console.log('[smoke-live] Step 2 PASS: tools/list (4 tools)');

  // Step 3: account_status (read-only, zero spend)
  const statusRes = await mcpJsonRpc(url, token, 'tools/call', {
    name: 'account_status',
    arguments: { receipts_limit: 0 }
  });
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.body?.result?.isError, undefined);
  const keyPrivacyTier = statusRes.body?.result?.structuredContent?.key?.privacy_tier ?? null;
  console.log(`[smoke-live] Step 3 PASS: account_status (key.privacy_tier=${String(keyPrivacyTier)})`);

  // Step 4: discover (read-only)
  const discRes = await mcpJsonRpc(url, token, 'tools/call', {
    name: 'discover',
    arguments: { limit: 5 }
  });
  assert.equal(discRes.status, 200);
  assert.equal(discRes.body?.result?.isError, undefined);
  if (keyPrivacyTier === 'green') {
    for (const svc of discRes.body?.result?.structuredContent?.services ?? []) {
      assert.equal(svc.privacy_tier, 'green', `Live Step 4: non-green service ${svc.id} returned for green key`);
    }
    const wider = await mcpJsonRpc(url, token, 'tools/call', {
      name: 'discover',
      arguments: { privacy_tier: 'yellow', limit: 1 }
    });
    assert.equal(wider.body?.result?.isError, true, 'Live Step 4: wider privacy_tier must be rejected');
    assert.match(wider.body.result.content[0].text, /PRIVACY_TIER_FORBIDDEN/);
  }
  console.log('[smoke-live] Step 4 PASS: discover');

  // Step 5: read-only describe_and_quote (zero spend — never calls invoke)
  const quoteRes = await mcpJsonRpc(url, token, 'tools/call', {
    name: 'describe_and_quote',
    arguments: { route: 'crypto-market' }
  });
  assert.equal(quoteRes.status, 200);
  assert.equal(quoteRes.body?.result?.isError, undefined);
  console.log('[smoke-live] Step 5 PASS: read-only describe_and_quote (zero spend)');
  console.log('[smoke-live] ALL LIVE READ-ONLY CHECKS PASSED');
}

const cliOpts = parseCliArgs(process.argv.slice(2));
if (cliOpts.offline) {
  await runOfflineSmoke();
} else {
  await runLiveReadOnlySmoke(cliOpts.url, cliOpts.token);
}
