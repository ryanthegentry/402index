import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

import {
  CANONICAL_CAPABILITIES,
  createUpstreamRateLimiter,
  createVendorRegistry,
  isPrivacyTierAllowed
} from '../dist/vendors/registry.js';
import {
  isLinkLocalOrMetadataIp,
  probePublicCallerUrlSize,
  safeFetch,
  validateBaseUrl,
  validateInternalBaseUrl,
  validatePublicCallerUrl
} from '../dist/vendors/safe-fetch.js';
import {
  createDefaultZeroCogsRegistry,
  serializeZeroCogsCatalog
} from '../dist/vendors/zero-cogs/index.js';
import {
  registerPaidGreenWrappers,
  serializeWholesaleCatalog
} from '../dist/vendors/paid-green/index.js';
import { createSaasResellerRoute } from '../dist/routes/saas-reseller.js';
import { CANONICAL_ROUTE_CATALOG, CANONICAL_ROUTE_SLUGS } from '../dist/routes/canonical-routes.js';
import { loadConfig } from '../dist/config.js';
import { sanitizeBackupText, secretEnvFromConfig } from '../dist/backup.js';
import { createRouterApp } from '../dist/index.js';
import { createAccountsService } from '../dist/accounts.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PAID_GREEN_SRC_DIR = join(__dirname, '..', 'src', 'vendors', 'paid-green');
const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];
const STATE_KEY = 'dd'.repeat(32);
const CANONICAL_SET = new Set(CANONICAL_CAPABILITIES);
const TEST_TENANT_SALT = 'test-privacy-tenant-salt';

const ALL_WAVE3C_VENDOR_KEYS = {
  VENDOR_KEY_DATAFORSEO: 'test-dfs-login:test-dfs-pass',
  VENDOR_KEY_SERPER: 'test-serper-key',
  VENDOR_KEY_MISTRAL_OCR: 'test-mistral-key',
  VENDOR_KEY_REDUCTO: 'test-reducto-key',
  VENDOR_KEY_MATHPIX: 'test-mathpix-id:test-mathpix-key',
  VENDOR_KEY_EXA: 'test-exa-key',
  VENDOR_KEY_X_READ: 'test-x-token',
  VENDOR_KEY_MAPBOX: 'test-mapbox-token',
  VENDOR_KEY_GOOGLE_PLACES: 'test-places-key',
  VENDOR_KEY_PHOTOROOM: 'test-photoroom-key',
  VENDOR_KEY_DEEPGRAM: 'test-deepgram-key',
  VENDOR_KEY_ASSEMBLYAI: 'test-assemblyai-key',
  VENDOR_KEY_TWILIO_LOOKUP: 'test-twilio-sid:test-twilio-token',
  VENDOR_KEY_GOPLUS: 'test-goplus-key:test-goplus-secret'
};

const ALL_23_SLUGS = [
  'dataforseo-serp',
  'dataforseo-keywords',
  'dataforseo-backlinks',
  'dataforseo-onpage',
  'serper-search',
  'serper-news',
  'mistral-ocr',
  'reducto-parse',
  'mathpix-ocr',
  'docling-parse',
  'exa-answer',
  'exa-code-search',
  'x-search-recent',
  'x-post-lookup',
  'x-user-lookup',
  'mapbox-geocode',
  'google-places-search',
  'photoroom-remove-bg',
  'deepgram-transcribe',
  'assemblyai-transcribe',
  'twilio-lookup',
  'goplus-token-security',
  'goplus-address-security'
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
    resaleTier: spec.resaleTier,
    wrapperSlug: spec.slug,
    privacyTier: spec.privacyTier ?? null
  };
}

function withEventLoopKeepAlive(fn) {
  const keepAlive = setInterval(() => {}, 1_000);
  return Promise.resolve()
    .then(fn)
    .finally(() => clearInterval(keepAlive));
}

async function quoteAndRedeem(route, spec, params, opts = {}) {
  const quote = await route.quote(
    makeCandidate(spec),
    { url: spec.upstreamBaseUrl, method: spec.httpMethod, params },
    {}
  );
  const res = await route.redeem(
    {
      redeem_url: quote.redeemUrl,
      http_method: quote.httpMethod,
      body: quote.body ?? null,
      credential: spec.slug,
      headers: quote.headers ?? null,
      wrapper_params: quote.wrapperParams ?? null,
      params: quote.params ?? null,
      ...(opts.principal ? { principal: opts.principal } : {})
    },
    { proof: `reseller:${spec.slug}:${'0'.repeat(64)}` },
    { timeoutMs: opts.timeoutMs ?? 10_000, fetchImpl: opts.fetchImpl }
  );
  return { quote, res, data: await res.json() };
}

async function startRouterServer(configOverrides = {}, appOverrides = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'router-wave3c-'));
  const config = loadConfig({
    ROUTER_STATE_KEY: STATE_KEY,
    ROUTER_INTERNAL_SECRET: 'test-wave3c-internal-secret',
    ROUTER_DATA_DIR: dataDir,
    ROUTER_AUTH_MODE: 'required',
    ROUTER_BIND_HOST: '127.0.0.1',
    SETTLEMENT_ADAPTER: 'mock',
    ...configOverrides
  });
  const ctx = createRouterApp(config, {
    resolveDns: PUBLIC_DNS,
    btcUsd: async () => 100_000,
    ...appOverrides
  });
  const server = ctx.app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const accounts = createAccountsService(ctx.routerDb, {
    billingLedger: ctx.billingLedger,
    encryptionKeyHex: config.stateKeyHex,
    consolePublicUrl: config.consolePublicUrl
  });

  function createAccountWithKey({ stripeCustomerId = null, paidMicros = 50_000_000 } = {}) {
    const created = accounts.createAnonymousAccount({ createSession: false });
    const accountId = created.account.account_id;
    if (stripeCustomerId) {
      ctx.routerDb
        .prepare('UPDATE accounts SET stripe_customer_id = ? WHERE account_id = ?')
        .run(stripeCustomerId, accountId);
    }
    if (paidMicros > 0) {
      ctx.billingLedger.creditAccount({
        accountId,
        kind: 'credit_pack',
        bucket: 'paid',
        amountMicros: paidMicros,
        refId: `seed-${accountId}-${Math.random().toString(16).slice(2)}`,
        nowMs: Date.now()
      });
    }
    const minted = accounts.mintKey(accountId, { max_usd_per_run: 5, max_usd_daily: 50 });
    return { accountId, accountToken: created.account_token, apiKey: minted.token, vkId: minted.vk_id };
  }

  async function callMcp(apiKey, toolName, args) {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'mcp-method': 'tools/call',
        'mcp-name': toolName
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: toolName,
          arguments: args,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {}, url: {} } },
            'io.modelcontextprotocol/clientInfo': { name: 'wave3c-test-agent', version: '1.0.0' }
          }
        }
      })
    });
    const text = await res.text();
    let parsed = null;
    if (text.includes('data:')) {
      const dataLines = text
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trim())
        .filter(Boolean);
      if (dataLines.length > 0) parsed = JSON.parse(dataLines[dataLines.length - 1]);
    } else if (text.trim().startsWith('{')) {
      parsed = JSON.parse(text);
    }
    return { status: res.status, body: parsed, raw: text };
  }

  return {
    ...ctx,
    config,
    baseUrl,
    createAccountWithKey,
    callMcp,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      await ctx.shutdown();
    }
  };
}

// =========================================================================
// 1. Registry privacyTier Defaulting & Zero-PII Enforcement
// =========================================================================

describe('1. privacyTier defaulting & zero-PII enforcement across REST, failover & MCP', () => {
  test('VendorRegistry.register() defaults zero_cogs_public privacyTier to green without mutating frozen specs', () => {
    const reg = createVendorRegistry();
    const frozenSpec = Object.freeze({
      slug: 'frozen-zero-cogs',
      name: 'Frozen Zero COGS',
      capability: 'utilities',
      upstreamBaseUrl: 'https://api.example.org',
      httpMethod: 'GET',
      paramsSchema: z.object({}),
      inputSchema: { type: 'object', properties: {} },
      priceUsd: 0.005,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      rateLimit: { requestsPerSecond: 5 },
      buildRequest: () => ({ url: 'https://api.example.org/ping' }),
      parseResponse: (_r, text) => ({ text })
    });

    reg.register(frozenSpec);
    assert.equal(frozenSpec.privacyTier, undefined, 'original frozen spec must not be mutated');
    assert.equal(reg.get('frozen-zero-cogs')?.privacyTier, 'green');

    assert.equal(isPrivacyTierAllowed(true, 'green'), true);
    assert.equal(isPrivacyTierAllowed(true, null), true);
    assert.equal(isPrivacyTierAllowed(true, undefined), true);
    assert.equal(isPrivacyTierAllowed(true, 'yellow'), false);
    assert.equal(isPrivacyTierAllowed(true, 'red'), false);
    assert.equal(isPrivacyTierAllowed(false, 'yellow'), true);
    assert.equal(isPrivacyTierAllowed(false, 'red'), true);
  });

  test('Zero-PII accounts block yellow/red across /v1/discover, /v1/quote, /v1/invoke, failover & MCP while Stripe-linked accounts allow them', async (t) => {
    const reg = createVendorRegistry();
    const makeMockSpec = (slug, privacyTier) => ({
      slug,
      name: `Mock ${slug}`,
      provider: 'MockProvider',
      description: `Mock ${privacyTier} wrapper`,
      capability: 'utilities',
      upstreamBaseUrl: 'https://api.example.org',
      httpMethod: 'GET',
      paramsSchema: z.object({}),
      inputSchema: { type: 'object', properties: {} },
      priceUsd: 0.005,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier,
      rateLimit: { requestsPerSecond: 20 },
      buildRequest: () => ({ url: `https://api.example.org/${slug}` }),
      parseResponse: (_r, text) => JSON.parse(text)
    });
    reg.register(makeMockSpec('mock-green-tool', 'green'));
    reg.register(makeMockSpec('mock-yellow-tool', 'yellow'));
    reg.register(makeMockSpec('mock-red-tool', 'red'));

    let failoverHitYellow = false;
    const mockFetch = async (url) => {
      const u = String(url);
      if (u.includes('/api/v2/discover') || u.includes('/api/v1/capabilities/')) {
        const rows = [
          {
            id: 'dir-green',
            name: 'Dir Green',
            url: 'https://green.example.org/run',
            protocol: 'L402',
            rails: ['L402'],
            capabilities: ['utilities'],
            supply_tier: 'tier1_curated',
            privacy_tier: 'green',
            health_status: 'healthy',
            price_usd: 0.01,
            price_sats: 10,
            verified: true,
            fallbacks: [
              {
                id: 'dir-red-fb',
                name: 'Dir Red Fallback',
                url: 'https://red-fb.example.org/run',
                protocol: 'L402',
                rails: ['L402'],
                capabilities: ['utilities'],
                supply_tier: 'tier1_curated',
                privacy_tier: 'red',
                health_status: 'healthy',
                price_usd: 0.01,
                price_sats: 10
              }
            ]
          },
          {
            id: 'dir-null',
            name: 'Dir Untagged',
            url: 'https://null.example.org/run',
            protocol: 'L402',
            rails: ['L402'],
            capabilities: ['utilities'],
            supply_tier: 'tier1_curated',
            privacy_tier: null,
            health_status: 'healthy',
            price_usd: 0.01,
            price_sats: 10,
            verified: true
          },
          {
            id: 'dir-yellow',
            name: 'Dir Yellow',
            url: 'https://yellow.example.org/run',
            protocol: 'L402',
            rails: ['L402'],
            capabilities: ['utilities'],
            supply_tier: 'tier1_curated',
            privacy_tier: 'yellow',
            health_status: 'healthy',
            price_usd: 0.01,
            price_sats: 10,
            verified: true
          },
          {
            id: 'dir-red',
            name: 'Dir Red',
            url: 'https://red.example.org/run',
            protocol: 'L402',
            rails: ['L402'],
            capabilities: ['utilities'],
            supply_tier: 'tier1_curated',
            privacy_tier: 'red',
            health_status: 'healthy',
            price_usd: 0.01,
            price_sats: 10,
            verified: true
          }
        ];
        return new Response(
          JSON.stringify(u.includes('/routes') ? { routes: rows } : { candidates: rows }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/services/dir-red')) {
        return new Response(
          JSON.stringify({
            id: 'dir-red',
            name: 'Dir Red',
            url: 'https://red.example.org/run',
            protocol: 'L402',
            rails: ['L402'],
            capabilities: ['utilities'],
            supply_tier: 'tier1_curated',
            privacy_tier: 'red',
            health_status: 'healthy',
            price_usd: 0.01,
            price_sats: 10,
            verified: true
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/fallbacks')) {
        return new Response(JSON.stringify({ fallbacks: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u.includes('mock-yellow-tool')) {
        failoverHitYellow = true;
        return new Response(JSON.stringify({ ok: true, tier: 'yellow' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u.includes('mock-red-tool')) {
        return new Response(JSON.stringify({ ok: true, tier: 'red' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u.includes('mock-green-tool')) {
        return new Response(JSON.stringify({ ok: true, tier: 'green' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response('not found', { status: 404 });
    };

    const srv = await startRouterServer({}, { vendorRegistry: reg, fetchImpl: mockFetch });
    t.after(() => srv.close());

    const zeroPii = srv.createAccountWithKey({ stripeCustomerId: null });
    const stripeLinked = srv.createAccountWithKey({ stripeCustomerId: 'cus_test_123456' });

    // REST /v1/discover: zero-PII sees green & null, NOT yellow/red
    const dZero = await fetch(`${srv.baseUrl}/v1/discover?limit=50`, {
      headers: { Authorization: `Bearer ${zeroPii.apiKey}` }
    });
    assert.equal(dZero.status, 200);
    const dZeroJson = await dZero.json();
    const zeroIds = new Set(dZeroJson.services.map((s) => s.id));
    assert.ok(zeroIds.has('mock-green-tool'));
    assert.ok(zeroIds.has('dir-green'));
    assert.ok(zeroIds.has('dir-null'));
    assert.equal(zeroIds.has('mock-yellow-tool'), false);
    assert.equal(zeroIds.has('mock-red-tool'), false);
    assert.equal(zeroIds.has('dir-yellow'), false);
    assert.equal(zeroIds.has('dir-red'), false);

    // REST /v1/discover: Stripe-linked sees all including yellow & red
    const dStripe = await fetch(`${srv.baseUrl}/v1/discover?limit=50`, {
      headers: { Authorization: `Bearer ${stripeLinked.apiKey}` }
    });
    assert.equal(dStripe.status, 200);
    const dStripeJson = await dStripe.json();
    const stripeIds = new Set(dStripeJson.services.map((s) => s.id));
    assert.ok(stripeIds.has('mock-yellow-tool'));
    assert.ok(stripeIds.has('mock-red-tool'));
    assert.ok(stripeIds.has('dir-yellow'));
    assert.ok(stripeIds.has('dir-red'));

    // REST /v1/quote: zero-PII blocked with 403 PRIVACY_TIER_DENIED on yellow/red
    const qYellow = await fetch(`${srv.baseUrl}/v1/quote`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${zeroPii.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ capability: 'mock-yellow-tool', params: {} })
    });
    assert.equal(qYellow.status, 403);
    assert.equal((await qYellow.json()).error, 'PRIVACY_TIER_DENIED');

    // REST /v1/invoke: zero-PII blocked with 403 PRIVACY_TIER_DENIED on red, allowed on green
    const iRedZero = await fetch(`${srv.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${zeroPii.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ capability: 'mock-red-tool', params: {} })
    });
    assert.equal(iRedZero.status, 403);
    assert.equal((await iRedZero.json()).error, 'PRIVACY_TIER_DENIED');

    const iGreenZero = await fetch(`${srv.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${zeroPii.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ capability: 'mock-green-tool', params: {} })
    });
    assert.equal(iGreenZero.status, 200);

    // REST /v1/invoke: Stripe-linked allowed on red
    const iRedStripe = await fetch(`${srv.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stripeLinked.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ capability: 'mock-red-tool', params: {} })
    });
    assert.equal(iRedStripe.status, 200);

    // MCP discover, describe_and_quote, invoke: zero-PII blocked from yellow/red
    const mcpDisc = await srv.callMcp(zeroPii.apiKey, 'discover', { limit: 50 });
    assert.equal(mcpDisc.status, 200);
    const mcpIds = new Set(mcpDisc.body.result.structuredContent.services.map((s) => s.id));
    assert.ok(mcpIds.has('mock-green-tool'));
    assert.equal(mcpIds.has('mock-yellow-tool'), false);
    assert.equal(mcpIds.has('mock-red-tool'), false);
    assert.equal(mcpIds.has('dir-yellow'), false);
    assert.equal(mcpIds.has('dir-red'), false);

    const mcpDqRed = await srv.callMcp(zeroPii.apiKey, 'describe_and_quote', { service_id: 'mock-red-tool' });
    assert.equal(mcpDqRed.body.result.isError, true);
    assert.match(mcpDqRed.body.result.content[0].text, /PRIVACY_TIER_DENIED/);

    const mcpInvYellow = await srv.callMcp(zeroPii.apiKey, 'invoke', { service_id: 'mock-yellow-tool', params: {} });
    assert.equal(mcpInvYellow.body.result.isError, true);
    assert.match(mcpInvYellow.body.result.content[0].text, /PRIVACY_TIER_DENIED/);
    assert.equal(failoverHitYellow, false);
  });

  test('Failover loop skips yellow/red fallback candidates for zero-PII accounts', async (t) => {
    const reg = createVendorRegistry();
    reg.register({
      slug: 'fail-primary-green',
      name: 'Failing Green',
      capability: 'utilities',
      upstreamBaseUrl: 'https://api.example.org',
      httpMethod: 'GET',
      paramsSchema: z.object({}),
      inputSchema: { type: 'object', properties: {} },
      priceUsd: 0.005,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'green',
      rateLimit: { requestsPerSecond: 20 },
      buildRequest: () => ({ url: 'https://api.example.org/primary' }),
      parseResponse: (_r, text) => JSON.parse(text)
    });
    reg.register({
      slug: 'fb-yellow',
      name: 'Yellow Fallback',
      capability: 'utilities',
      upstreamBaseUrl: 'https://api.example.org',
      httpMethod: 'GET',
      paramsSchema: z.object({}),
      inputSchema: { type: 'object', properties: {} },
      priceUsd: 0.005,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'yellow',
      rateLimit: { requestsPerSecond: 20 },
      buildRequest: () => ({ url: 'https://api.example.org/yellow-fb' }),
      parseResponse: (_r, text) => JSON.parse(text)
    });

    let yellowCalled = false;
    const mockFetch = async (url) => {
      const u = String(url);
      if (u.includes('/primary')) return new Response('boom', { status: 500 });
      if (u.includes('/yellow-fb')) {
        yellowCalled = true;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response('not found', { status: 404 });
    };

    const srv = await startRouterServer({}, { vendorRegistry: reg, fetchImpl: mockFetch });
    t.after(() => srv.close());
    const zeroPii = srv.createAccountWithKey({ stripeCustomerId: null });

    const { executeDirectLedgerCall } = await import('../dist/tools/invoke.js');
    const { buildZeroCogsCandidate } = await import('../dist/routes/canonical-routes.js');
    const { createGuards } = await import('../dist/guards.js');
    const { createLedger } = await import('../dist/ledger.js');
    const { createCredentials } = await import('../dist/credentials.js');
    const { buildRegistry } = await import('../dist/settlement/index.js');
    const { buildRoutes } = await import('../dist/routes/index.js');

    const primaryCand = buildZeroCogsCandidate(reg.get('fail-primary-green'));
    primaryCand.fallbacks = [buildZeroCogsCandidate(reg.get('fb-yellow'))];
    const adapterReg = buildRegistry(srv.config);
    const routes = buildRoutes(['saas-reseller'], {
      vendorRegistry: reg,
      fetchImpl: mockFetch,
      resolveDns: PUBLIC_DNS
    });

    const result = await executeDirectLedgerCall(
      {
        config: srv.config,
        routerDb: srv.routerDb,
        guards: createGuards(srv.routerDb, { maxSatsPerJob: 2000, maxTotalSats: 20000 }),
        registry: adapterReg,
        routes,
        ledger: createLedger(srv.routerDb),
        credentials: createCredentials(srv.routerDb),
        fetchImpl: mockFetch,
        btcUsd: async () => 100_000,
        billingLedger: srv.billingLedger,
        spendCapStore: srv.spendCapStore,
        resolveDns: PUBLIC_DNS
      },
      {
        capability: 'utilities',
        params: {},
        maxPriceUsd: 1,
        auth: {
          principal: zeroPii.accountId,
          authKind: 'vk_macaroon',
          vkId: zeroPii.vkId,
          tokenHash: null,
          maxSatsPerJob: null,
          maxTotalSats: null,
          maxUsdPerRun: 5,
          maxUsdDaily: 50,
          expiresAt: null,
          expiresAtMs: null,
          allowedCapabilities: null,
          allowedTiers: null,
          reputationWeight: 0
        },
        candidatesOverride: [primaryCand]
      }
    );

    assert.equal(result.ok, false);
    assert.equal(yellowCalled, false, 'zero-PII failover must skip yellow fallback candidate');
  });
});

// =========================================================================
// 2. WholesaleAuthConfig Modes & Secret Redaction
// =========================================================================

describe('2. WholesaleAuthConfig modes (basic_pair, split_headers, query_param, goplus_token) & redaction', () => {
  test('basic_pair, split_headers, query_param, and goplus_token inject secrets strictly at redeem and scrub all forms', async () => {
    const reg = createVendorRegistry();
    const seenParseUrls = {};

    reg.register({
      slug: 'test-basic',
      name: 'Test Basic',
      capability: 'utilities',
      upstreamBaseUrl: 'https://basic.example.org',
      httpMethod: 'POST',
      paramsSchema: z.object({ q: z.string() }),
      inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
      priceUsd: 0.01,
      cogsUsd: 0.005,
      resaleTier: 'commercial_wholesale',
      privacyTier: 'green',
      wholesaleAuth: { mode: 'basic_pair', envVar: 'VENDOR_KEY_TEST_BASIC' },
      rateLimit: { requestsPerSecond: 20 },
      maxRedirects: 0,
      buildRequest: (p) => ({
        url: 'https://basic.example.org/v1/run',
        headers: { Authorization: 'Basic leaked-by-caller' },
        body: JSON.stringify(p)
      }),
      parseResponse: (_r, text) => JSON.parse(text)
    });

    reg.register({
      slug: 'test-split',
      name: 'Test Split',
      capability: 'utilities',
      upstreamBaseUrl: 'https://split.example.org',
      httpMethod: 'POST',
      paramsSchema: z.object({ q: z.string() }),
      inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
      priceUsd: 0.01,
      cogsUsd: 0.005,
      resaleTier: 'commercial_wholesale',
      privacyTier: 'green',
      wholesaleAuth: { mode: 'split_headers', envVar: 'VENDOR_KEY_TEST_SPLIT', headerNames: ['app_id', 'app_key'] },
      rateLimit: { requestsPerSecond: 20 },
      maxRedirects: 0,
      buildRequest: (p) => ({
        url: 'https://split.example.org/v1/run',
        headers: { app_id: 'fake', app_key: 'fake' },
        body: JSON.stringify(p)
      }),
      parseResponse: (_r, text) => JSON.parse(text)
    });

    reg.register({
      slug: 'test-query',
      name: 'Test Query',
      capability: 'utilities',
      upstreamBaseUrl: 'https://query.example.org',
      httpMethod: 'GET',
      paramsSchema: z.object({ q: z.string() }),
      inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
      priceUsd: 0.01,
      cogsUsd: 0.005,
      resaleTier: 'commercial_wholesale',
      privacyTier: 'green',
      wholesaleAuth: { mode: 'query_param', envVar: 'VENDOR_KEY_TEST_QUERY', paramName: 'access_token' },
      rateLimit: { requestsPerSecond: 20 },
      maxRedirects: 0,
      buildRequest: (p) => ({ url: `https://query.example.org/v1/search?q=${encodeURIComponent(p.q)}` }),
      parseResponse: (res, text) => {
        seenParseUrls.query = res.url;
        return JSON.parse(text);
      }
    });

    reg.register({
      slug: 'test-goplus',
      name: 'Test GoPlus',
      capability: 'token-security',
      upstreamBaseUrl: 'https://api.gopluslabs.io',
      httpMethod: 'GET',
      paramsSchema: z.object({ addr: z.string() }),
      inputSchema: { type: 'object', properties: { addr: { type: 'string' } } },
      priceUsd: 0.01,
      cogsUsd: 0.005,
      resaleTier: 'commercial_wholesale',
      privacyTier: 'green',
      wholesaleAuth: {
        mode: 'goplus_token',
        envVar: 'VENDOR_KEY_TEST_GOPLUS',
        tokenUrl: 'https://api.gopluslabs.io/api/v1/token'
      },
      rateLimit: { requestsPerSecond: 20 },
      maxRedirects: 0,
      buildRequest: (p) => ({ url: `https://api.gopluslabs.io/api/v1/address_security/${p.addr}` }),
      parseResponse: (_r, text) => JSON.parse(text)
    });

    const vendorKeys = {
      VENDOR_KEY_TEST_BASIC: 'myuser-basic:mypass-basic-secret',
      VENDOR_KEY_TEST_SPLIT: 'my-app-id-val:my-app-key-secret',
      VENDOR_KEY_TEST_QUERY: 'my-query-token-secret',
      VENDOR_KEY_TEST_GOPLUS: 'gp-app-key-123:gp-app-secret-456'
    };

    const captured = {};
    let goplusTokenCalls = 0;
    let goplusFail401Once = false;
    let currentNow = 1_700_000_000_000;

    const mockFetch = async (url, init) => {
      const u = String(url);
      if (u.startsWith('https://basic.example.org')) {
        captured.basic = init.headers;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (u.startsWith('https://split.example.org')) {
        captured.split = init.headers;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (u.startsWith('https://query.example.org')) {
        captured.queryUrl = u;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (u === 'https://api.gopluslabs.io/api/v1/token') {
        goplusTokenCalls += 1;
        const body = JSON.parse(init.body);
        const expectedSign = createHash('sha1')
          .update(`gp-app-key-123${body.time}gp-app-secret-456`)
          .digest('hex');
        assert.equal(body.app_key, 'gp-app-key-123');
        assert.equal(body.sign, expectedSign);
        await new Promise((r) => setTimeout(r, 15));
        return new Response(
          JSON.stringify({
            code: 1,
            result: { access_token: `gp-dynamic-tok-${goplusTokenCalls}`, expires_in: 3600 }
          }),
          { status: 200 }
        );
      }
      if (u.startsWith('https://api.gopluslabs.io/api/v1/address_security/')) {
        captured.goplusAuth = init.headers.Authorization;
        if (goplusFail401Once) {
          goplusFail401Once = false;
          return new Response('expired token', { status: 401 });
        }
        return new Response(JSON.stringify({ code: 1, result: { safe: true } }), { status: 200 });
      }
      return new Response('unexpected', { status: 500 });
    };

    const route = createSaasResellerRoute({
      registry: reg,
      vendorKeys,
      privacyTenantSalt: TEST_TENANT_SALT,
      fetchImpl: mockFetch,
      resolveDns: PUBLIC_DNS,
      nowMs: () => currentNow
    });

    // basic_pair
    const basicRes = await quoteAndRedeem(route, reg.get('test-basic'), { q: 'hi' });
    assert.equal(basicRes.quote.headers?.Authorization, undefined, 'basic_pair must strip auth in quote');
    const expectedB64 = Buffer.from('myuser-basic:mypass-basic-secret', 'utf8').toString('base64');
    assert.equal(captured.basic.Authorization, `Basic ${expectedB64}`);

    // split_headers
    const splitRes = await quoteAndRedeem(route, reg.get('test-split'), { q: 'hi' });
    assert.equal(splitRes.quote.headers?.app_id, undefined);
    assert.equal(splitRes.quote.headers?.app_key, undefined);
    assert.equal(captured.split.app_id, 'my-app-id-val');
    assert.equal(captured.split.app_key, 'my-app-key-secret');

    // query_param
    const queryRes = await quoteAndRedeem(route, reg.get('test-query'), { q: 'hello' });
    assert.equal(queryRes.quote.redeemUrl.includes('access_token'), false, 'query_param must not appear in quote');
    assert.ok(captured.queryUrl.includes('access_token=my-query-token-secret'));
    assert.equal(
      seenParseUrls.query.includes('access_token'),
      false,
      'parseResponse({ url }) must receive pre-auth safeUrlString'
    );

    // goplus_token single-flight + 401 cache invalidation
    const [gp1, gp2] = await Promise.all([
      quoteAndRedeem(route, reg.get('test-goplus'), { addr: '0x1111111111111111111111111111111111111111' }),
      quoteAndRedeem(route, reg.get('test-goplus'), { addr: '0x2222222222222222222222222222222222222222' })
    ]);
    assert.equal(gp1.data.code, 1);
    assert.equal(gp2.data.code, 1);
    assert.equal(goplusTokenCalls, 1, 'concurrent GoPlus calls must share single-flight token exchange');
    assert.equal(captured.goplusAuth, 'gp-dynamic-tok-1');

    // Force 401 -> invalidates cached token -> next call exchanges token #2
    goplusFail401Once = true;
    await assert.rejects(
      () => quoteAndRedeem(route, reg.get('test-goplus'), { addr: '0x3333333333333333333333333333333333333333' }),
      (err) => err.code === 'UPSTREAM_HTTP_ERROR' && err.status === 401
    );
    await quoteAndRedeem(route, reg.get('test-goplus'), { addr: '0x4444444444444444444444444444444444444444' });
    assert.equal(goplusTokenCalls, 2, '401 must invalidate cached GoPlus token');
    assert.equal(captured.goplusAuth, 'gp-dynamic-tok-2');

    // sanitizeBackupText redaction check for raw, base64, split halves, access_token=, and PRIVACY_TENANT_SALT
    const cfg = loadConfig({
      ROUTER_STATE_KEY: STATE_KEY,
      PRIVACY_TENANT_SALT: TEST_TENANT_SALT,
      ...vendorKeys
    });
    const secretEnv = secretEnvFromConfig(cfg);
    const leakyText = [
      `basic=${expectedB64}`,
      `left=myuser-basic right=mypass-basic-secret`,
      `split1=my-app-id-val split2=my-app-key-secret`,
      `url=https://api.mapbox.com/search?q=nyc&access_token=some-random-tok-999&token=other-tok-888`,
      `salt=${TEST_TENANT_SALT}`
    ].join(' ');
    const sanitized = sanitizeBackupText(leakyText, secretEnv, 2000);
    for (const forbidden of [
      expectedB64,
      'myuser-basic',
      'mypass-basic-secret',
      'my-app-id-val',
      'my-app-key-secret',
      'some-random-tok-999',
      'other-tok-888',
      TEST_TENANT_SALT
    ]) {
      assert.equal(sanitized.includes(forbidden), false, `sanitizeBackupText leaked "${forbidden}"`);
    }
  });
});

// =========================================================================
// 3. Key-Absent Graceful Skip, Key-Present Registration & Discovery Surfacing
// =========================================================================

describe('3. Key-absent skip, key-present 23-wrapper registration, discovery & ToS/env hygiene', () => {
  test('Zero keys configured registers 0 paid-green wrappers and leaves serializeZeroCogsCatalog at 77', () => {
    const reg = createDefaultZeroCogsRegistry();
    const before = reg.list().length;
    assert.equal(before, 77);

    registerPaidGreenWrappers(reg, { vendorKeys: {}, privacyTenantSalt: '', doclingBaseUrl: '' });
    assert.equal(reg.list().length, 77);
    assert.equal(serializeZeroCogsCatalog(reg).count, 77);
    assert.equal(serializeWholesaleCatalog(reg, {}).count, 0);

    // Malformed pair keys must also be skipped gracefully
    registerPaidGreenWrappers(reg, {
      vendorKeys: {
        VENDOR_KEY_DATAFORSEO: 'missing-colon-value',
        VENDOR_KEY_MATHPIX: ':missing-left',
        VENDOR_KEY_TWILIO_LOOKUP: 'missing-right:',
        VENDOR_KEY_EXA: 'test-exa-key-without-salt'
      },
      privacyTenantSalt: ''
    });
    assert.equal(reg.get('dataforseo-serp'), undefined);
    assert.equal(reg.get('mathpix-ocr'), undefined);
    assert.equal(reg.get('twilio-lookup'), undefined);
    assert.equal(reg.get('exa-answer'), undefined, 'Exa must fail closed when PRIVACY_TENANT_SALT is unset');
    assert.equal(reg.get('exa-code-search'), undefined);
  });

  test('All keys + salt + DOCLING_BASE_URL registers all 23 adapters with valid caps, margins & no process.env reads', () => {
    const reg = createVendorRegistry();
    registerPaidGreenWrappers(reg, {
      vendorKeys: ALL_WAVE3C_VENDOR_KEYS,
      privacyTenantSalt: TEST_TENANT_SALT,
      doclingBaseUrl: 'http://docling.railway.internal:5001'
    });

    const registered = reg.list();
    assert.equal(registered.length, 23);
    for (const slug of ALL_23_SLUGS) {
      const spec = reg.get(slug);
      assert.ok(spec, `Expected wrapper "${slug}" to be registered`);
      assert.equal(spec.privacyTier, 'green', `Wrapper "${slug}" must have privacyTier: "green"`);
      assert.ok(CANONICAL_SET.has(spec.capability), `Wrapper "${slug}" capability "${spec.capability}" must be canonical`);
      if (spec.resaleTier === 'commercial_wholesale') {
        assert.ok(
          spec.priceUsd >= spec.cogsUsd * 1.05 - 1e-9,
          `Wrapper "${slug}" priceUsd (${spec.priceUsd}) must be >= cogsUsd * 1.05 (${spec.cogsUsd * 1.05})`
        );
      }
    }

    // Sibling rateLimit.bucketKey sharing
    assert.equal(reg.get('dataforseo-serp').rateLimit.bucketKey, reg.get('dataforseo-keywords').rateLimit.bucketKey);
    assert.equal(reg.get('serper-search').rateLimit.bucketKey, reg.get('serper-news').rateLimit.bucketKey);
    assert.equal(reg.get('exa-answer').rateLimit.bucketKey, reg.get('exa-code-search').rateLimit.bucketKey);
    assert.equal(reg.get('x-search-recent').rateLimit.bucketKey, reg.get('x-post-lookup').rateLimit.bucketKey);
    assert.equal(reg.get('x-post-lookup').rateLimit.bucketKey, reg.get('x-user-lookup').rateLimit.bucketKey);
    assert.equal(reg.get('goplus-token-security').rateLimit.bucketKey, reg.get('goplus-address-security').rateLimit.bucketKey);

    // Zero process.env reads inside router/src/vendors/paid-green/
    const files = readdirSync(PAID_GREEN_SRC_DIR).filter((f) => f.endsWith('.ts'));
    for (const file of files) {
      const content = readFileSync(join(PAID_GREEN_SRC_DIR, file), 'utf8');
      assert.equal(
        /\bprocess\.env\b/.test(content),
        false,
        `Adapter file ${file} must never read process.env directly`
      );
    }
  });

  test('/v1/discover & MCP discover surface active wholesale wrappers (source: wholesale) while /zero-cogs/catalog excludes them', async (t) => {
    const srv = await startRouterServer(
      {
        VENDOR_KEY_SERPER: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_SERPER,
        PRIVACY_TENANT_SALT: TEST_TENANT_SALT,
        VENDOR_KEY_EXA: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_EXA,
        ROUTER_SPREAD_BPS: '1000'
      },
      {
        fetchImpl: async () =>
          new Response(JSON.stringify({ candidates: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          })
      }
    );
    t.after(() => srv.close());

    const acct = srv.createAccountWithKey();

    // /zero-cogs/catalog must strictly exclude commercial_wholesale
    const catRes = await fetch(`${srv.baseUrl}/zero-cogs/catalog`, {
      headers: { Authorization: `Bearer ${srv.config.internalSecret}` }
    });
    assert.equal(catRes.status, 200);
    const catJson = await catRes.json();
    assert.equal(catJson.count, 77);
    assert.equal(catJson.wrappers.some((w) => w.slug === 'serper-search'), false);

    // /v1/discover surfaces active wholesale wrappers with source: 'wholesale'
    const discRes = await fetch(`${srv.baseUrl}/v1/discover?protocol=reseller&q=serper&limit=50`, {
      headers: { Authorization: `Bearer ${acct.apiKey}` }
    });
    assert.equal(discRes.status, 200);
    const discJson = await discRes.json();
    const serper = discJson.services.find((s) => s.id === 'serper-search');
    assert.ok(serper, 'Expected serper-search in /v1/discover');
    assert.equal(serper.source, 'wholesale');
    assert.equal(serper.privacy_tier, 'green');

    // MCP discover surfaces active wholesale wrappers with source: 'wholesale'
    const mcpDisc = await srv.callMcp(acct.apiKey, 'discover', { protocol: 'reseller', q: 'exa', limit: 50 });
    assert.equal(mcpDisc.status, 200);
    const exa = mcpDisc.body.result.structuredContent.services.find((s) => s.id === 'exa-code-search');
    assert.ok(exa, 'Expected exa-code-search in MCP discover');
    assert.equal(exa.source, 'wholesale');
    assert.equal(exa.privacy_tier, 'green');
  });
});

// =========================================================================
// 4. All 23 Adapters Offline Behavior, Caps, Soft-Errors, Exa HMAC, AsyncPoll, Binary
// =========================================================================

describe('4. All 23 Wave 3C adapters offline tests, COGS caps, Exa HMAC, AssemblyAI asyncPoll, Photoroom binary', () => {
  test('All 23 adapters succeed offline with mocked fetch + DNS and enforce auth & soft-error rules', async () => {
    const reg = createVendorRegistry();
    registerPaidGreenWrappers(reg, {
      vendorKeys: ALL_WAVE3C_VENDOR_KEYS,
      privacyTenantSalt: TEST_TENANT_SALT,
      doclingBaseUrl: 'http://docling.railway.internal:5001',
      pollIntervalMs: 5
    });

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    let aaiPolls = 0;
    const seenRequests = new Map();

    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      seenRequests.set(u, { method: init.method, headers: init.headers, body: init.body });

      if (u.startsWith('https://api.dataforseo.com/v3/')) {
        return new Response(
          JSON.stringify({
            status_code: 20000,
            status_message: 'Ok.',
            tasks: [{ status_code: 20000, status_message: 'Ok.', result: [{ items: [{ title: 'SEO Result' }] }] }]
          }),
          { status: 200 }
        );
      }
      if (u.startsWith('https://google.serper.dev/search')) {
        return new Response(JSON.stringify({ organic: [{ title: 'Serper Hit', link: 'https://example.org' }] }), {
          status: 200
        });
      }
      if (u.startsWith('https://google.serper.dev/news')) {
        return new Response(JSON.stringify({ news: [{ title: 'Serper News', link: 'https://example.org/news' }] }), {
          status: 200
        });
      }
      if (u === 'https://api.mistral.ai/v1/ocr') {
        const parsed = JSON.parse(init.body);
        assert.equal(parsed.model, 'mistral-ocr-latest');
        return new Response(
          JSON.stringify({ pages: [{ index: 0, markdown: '# Mistral Page 1', tables: [] }] }),
          { status: 200 }
        );
      }
      if (u === 'https://platform.reducto.ai/parse') {
        return new Response(
          JSON.stringify({ result: { chunks: [{ content: '# Reducto Chunk', blocks: [] }] } }),
          { status: 200 }
        );
      }
      if (u === 'https://api.mathpix.com/v3/text') {
        return new Response(JSON.stringify({ text: 'E = mc^2', confidence: 0.99 }), { status: 200 });
      }
      if (u === 'http://docling.railway.internal:5001/v1/convert/source') {
        return new Response(
          JSON.stringify({ status: 'success', document: { md_content: '# Docling MD' } }),
          { status: 200 }
        );
      }
      if (u === 'https://api.exa.ai/answer') {
        return new Response(JSON.stringify({ answer: '42', citations: [] }), { status: 200 });
      }
      if (u === 'https://api.exa.ai/context') {
        return new Response(JSON.stringify({ response: 'const x = 1;', results: [{ url: 'https://docs.example.org' }] }), {
          status: 200
        });
      }
      if (u.startsWith('https://api.x.com/2/tweets/search/recent')) {
        assert.equal(init.method, 'GET');
        assert.equal(init.body, undefined);
        return new Response(JSON.stringify({ data: [{ id: '123', text: 'hello' }], meta: { result_count: 1 } }), {
          status: 200
        });
      }
      if (u.startsWith('https://api.x.com/2/tweets/12345')) {
        assert.equal(init.method, 'GET');
        return new Response(JSON.stringify({ data: { id: '12345', text: 'post text' } }), { status: 200 });
      }
      if (u.startsWith('https://api.x.com/2/users/by/username/satoshi')) {
        assert.equal(init.method, 'GET');
        return new Response(JSON.stringify({ data: { id: '99', username: 'satoshi', name: 'Satoshi' } }), {
          status: 200
        });
      }
      if (u.startsWith('https://api.mapbox.com/search/geocode/v6/forward')) {
        assert.ok(u.includes(`access_token=${ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_MAPBOX}`));
        return new Response(
          JSON.stringify({ type: 'FeatureCollection', features: [{ id: 'f1', properties: { full_address: 'Austin, TX' } }] }),
          { status: 200 }
        );
      }
      if (u === 'https://places.googleapis.com/v1/places:searchText') {
        assert.equal(init.headers['X-Goog-Api-Key'], ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_GOOGLE_PLACES);
        assert.ok(init.headers['X-Goog-FieldMask'] && !init.headers['X-Goog-FieldMask'].includes('*'));
        return new Response(
          JSON.stringify({ places: [{ id: 'p1', displayName: { text: 'Coffee Shop' } }] }),
          { status: 200 }
        );
      }
      if (u.startsWith('https://image-api.photoroom.com/v2/edit')) {
        return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      if (init.method === 'HEAD' && u === 'https://example.org/clip.mp3') {
        return new Response(null, { status: 200, headers: { 'content-length': String(1024 * 1024) } });
      }
      if (u.startsWith('https://api.deepgram.com/v1/listen')) {
        assert.equal(init.headers.Authorization, `Token ${ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_DEEPGRAM}`);
        return new Response(
          JSON.stringify({ results: { channels: [{ alternatives: [{ transcript: 'hello deepgram', confidence: 0.98 }] }] } }),
          { status: 200 }
        );
      }
      if (u === 'https://api.assemblyai.com/v2/transcript' && init.method === 'POST') {
        const body = JSON.parse(init.body);
        assert.equal(body.speech_model, 'universal');
        assert.equal(body.audio_end_at, 300_000);
        return new Response(JSON.stringify({ id: 'tr_abc123', status: 'queued' }), { status: 200 });
      }
      if (u === 'https://api.assemblyai.com/v2/transcript/tr_abc123' && init.method === 'GET') {
        aaiPolls += 1;
        if (aaiPolls < 2) {
          return new Response(JSON.stringify({ id: 'tr_abc123', status: 'processing' }), { status: 200 });
        }
        return new Response(
          JSON.stringify({ id: 'tr_abc123', status: 'completed', text: 'hello assemblyai', confidence: 0.95 }),
          { status: 200 }
        );
      }
      if (u.startsWith('https://lookups.twilio.com/v2/PhoneNumbers/')) {
        assert.equal(init.method, 'GET');
        assert.equal(init.body, undefined);
        assert.ok(u.includes('Fields=line_type_intelligence'));
        return new Response(
          JSON.stringify({ phone_number: '+14155552671', valid: true, line_type_intelligence: { type: 'mobile' } }),
          { status: 200 }
        );
      }
      if (u === 'https://api.gopluslabs.io/api/v1/token') {
        return new Response(
          JSON.stringify({ code: 1, result: { access_token: 'gp-tok-ok', expires_in: 3600 } }),
          { status: 200 }
        );
      }
      if (u.startsWith('https://api.gopluslabs.io/api/v1/token_security/')) {
        return new Response(JSON.stringify({ code: 1, result: { '0x1111': { is_honeypot: '0' } } }), {
          status: 200
        });
      }
      if (u.startsWith('https://api.gopluslabs.io/api/v1/address_security/')) {
        return new Response(JSON.stringify({ code: 1, result: { cybercrime: '0' } }), { status: 200 });
      }
      return new Response(`unexpected url: ${u}`, { status: 500 });
    };

    const route = createSaasResellerRoute({
      registry: reg,
      vendorKeys: ALL_WAVE3C_VENDOR_KEYS,
      privacyTenantSalt: TEST_TENANT_SALT,
      fetchImpl: mockFetch,
      resolveDns: async (host) =>
        host === 'docling.railway.internal'
          ? [{ address: 'fd12::5', family: 6 }]
          : [{ address: '93.184.216.34', family: 4 }]
    });

    const sampleParams = {
      'dataforseo-serp': { keyword: 'bitcoin lightning', depth: 10 },
      'dataforseo-keywords': { keywords: ['bitcoin', 'l402'] },
      'dataforseo-backlinks': { target: '402index.io' },
      'dataforseo-onpage': { url: 'https://402index.io/about' },
      'serper-search': { q: '402index', num: 5 },
      'serper-news': { q: 'bitcoin', num: 5 },
      'mistral-ocr': { document_url: 'https://example.org/doc.pdf', pages: [0, 1] },
      'reducto-parse': { document_url: 'https://example.org/doc.pdf', page_range: { start: 1, end: 2 } },
      'mathpix-ocr': { document_url: 'https://example.org/doc.pdf', page_ranges: '1-2' },
      'docling-parse': { document_url: 'https://example.org/doc.pdf', page_range: { start: 1, end: 5 } },
      'exa-answer': { query: 'What is L402?' },
      'exa-code-search': { query: 'node:test assert.rejects' },
      'x-search-recent': { query: 'bitcoin', max_results: 10 },
      'x-post-lookup': { tweet_id: '12345' },
      'x-user-lookup': { username: 'satoshi' },
      'mapbox-geocode': { q: 'Austin, TX' },
      'google-places-search': { textQuery: 'coffee Austin TX', maxResultCount: 5 },
      'photoroom-remove-bg': { image_url: 'https://example.org/cat.png' },
      'deepgram-transcribe': { audio_url: 'https://example.org/clip.mp3', model: 'nova-3' },
      'assemblyai-transcribe': { audio_url: 'https://example.org/clip.mp3' },
      'twilio-lookup': { phone_number: '+14155552671' },
      'goplus-token-security': { chain_id: '1', contract_address: '0x1111111111111111111111111111111111111111' },
      'goplus-address-security': { address: '0x2222222222222222222222222222222222222222', chain_id: '1' }
    };

    const principal = 'acct_0123456789abcdef0123456789abcdef';
    await withEventLoopKeepAlive(async () => {
      for (const slug of ALL_23_SLUGS) {
        const spec = reg.get(slug);
        const out = await quoteAndRedeem(route, spec, sampleParams[slug], { principal });
        assert.equal(out.res.status, 200, `Wrapper "${slug}" failed`);
        if (slug === 'photoroom-remove-bg') {
          assert.equal(out.data.image_base64, pngBytes.toString('base64'));
          assert.equal(out.data.content_type, 'image/png');
        }
        if (slug === 'assemblyai-transcribe') {
          assert.equal(out.data.text, 'hello assemblyai');
          assert.equal(aaiPolls, 2);
        }
      }
    });

    // Verify Exa sent domain-separated opaque HMAC userIdentifier (never raw account_id)
    const expectedHmac = `t_${createHmac('sha256', TEST_TENANT_SALT).update(`v1:exa-answer:0:${principal}`, 'utf8').digest('hex').slice(0, 32)}`;
    const exaAnswerBody = JSON.parse(seenRequests.get('https://api.exa.ai/answer').body);
    assert.equal(exaAnswerBody.userIdentifier, expectedHmac);
    assert.equal(JSON.stringify(exaAnswerBody).includes(principal), false);
  });

  test('Exa opaque HMAC flows on REST /v1/invoke and fails closed if principal/salt missing', async (t) => {
    let seenExaBody = null;
    const srv = await startRouterServer(
      {
        VENDOR_KEY_EXA: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_EXA,
        PRIVACY_TENANT_SALT: TEST_TENANT_SALT
      },
      {
        fetchImpl: async (url, init) => {
          if (String(url) === 'https://api.exa.ai/answer') {
            seenExaBody = JSON.parse(init.body);
            return new Response(JSON.stringify({ answer: 'Lightning + Macaroons', citations: [] }), {
              status: 200
            });
          }
          return new Response('not found', { status: 404 });
        }
      }
    );
    t.after(() => srv.close());

    const acct = srv.createAccountWithKey();
    const res = await fetch(`${srv.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${acct.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ capability: 'exa-answer', params: { query: 'L402 protocol' } })
    });
    assert.equal(res.status, 200);
    const expectedHmac = `t_${createHmac('sha256', TEST_TENANT_SALT).update(`v1:exa-answer:0:${acct.accountId}`, 'utf8').digest('hex').slice(0, 32)}`;
    assert.equal(seenExaBody?.userIdentifier, expectedHmac);
    assert.equal(JSON.stringify(seenExaBody).includes(acct.accountId), false);
  });

  test('AssemblyAI asyncPoll releases rate-limiter permit before polling and throws UPSTREAM_TIMEOUT / UPSTREAM_HTTP_ERROR ($0 charge)', async () => {
    const reg = createVendorRegistry();
    registerPaidGreenWrappers(reg, {
      vendorKeys: { VENDOR_KEY_ASSEMBLYAI: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_ASSEMBLYAI },
      pollIntervalMs: 15
    });
    const spec = reg.get('assemblyai-transcribe');
    // Force maxConcurrency: 1 on a custom limiter test to prove permit is released before poll sleeps
    const limiter = createUpstreamRateLimiter();
    let resolveFirstPollStarted;
    const firstPollStarted = new Promise((r) => {
      resolveFirstPollStarted = r;
    });
    let releaseFirstPoll;
    const firstPollGate = new Promise((r) => {
      releaseFirstPoll = r;
    });
    let secondSubmitRanDuringFirstPoll = false;
    let firstPollActive = false;
    let submitCount = 0;

    const mockFetch = async (url, init) => {
      const u = String(url);
      if (init.method === 'HEAD' && u.startsWith('https://example.org/')) {
        return new Response(null, { status: 200, headers: { 'content-length': String(1024 * 1024) } });
      }
      if (u === 'https://api.assemblyai.com/v2/transcript' && init.method === 'POST') {
        submitCount += 1;
        if (submitCount === 2 && firstPollActive) {
          secondSubmitRanDuringFirstPoll = true;
        }
        return new Response(JSON.stringify({ id: `tr_${submitCount}`, status: 'queued' }), { status: 200 });
      }
      if (u === 'https://api.assemblyai.com/v2/transcript/tr_1') {
        firstPollActive = true;
        resolveFirstPollStarted();
        await firstPollGate;
        firstPollActive = false;
        return new Response(JSON.stringify({ id: 'tr_1', status: 'completed', text: 'first' }), { status: 200 });
      }
      if (u === 'https://api.assemblyai.com/v2/transcript/tr_2') {
        return new Response(JSON.stringify({ id: 'tr_2', status: 'completed', text: 'second' }), { status: 200 });
      }
      return new Response('nope', { status: 404 });
    };

    // Clone spec with maxConcurrency: 1 & minIntervalMs: 0 to prove non-starving permit release
    const tightReg = createVendorRegistry();
    tightReg.register({
      ...spec,
      rateLimit: { ...spec.rateLimit, maxConcurrency: 1, minIntervalMs: 0, requestsPerSecond: 100, burst: 10 }
    });

    const route = createSaasResellerRoute({
      registry: tightReg,
      vendorKeys: { VENDOR_KEY_ASSEMBLYAI: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_ASSEMBLYAI },
      fetchImpl: mockFetch,
      resolveDns: PUBLIC_DNS,
      rateLimiter: limiter
    });

    await withEventLoopKeepAlive(async () => {
      const p1 = quoteAndRedeem(route, tightReg.get('assemblyai-transcribe'), {
        audio_url: 'https://example.org/a1.mp3'
      });
      await firstPollStarted;
      const r2 = await quoteAndRedeem(route, tightReg.get('assemblyai-transcribe'), {
        audio_url: 'https://example.org/a2.mp3'
      });
      releaseFirstPoll();
      const r1 = await p1;
      assert.equal(r1.data.text, 'first');
      assert.equal(r2.data.text, 'second');
      assert.equal(secondSubmitRanDuringFirstPoll, true, 'rate-limiter permit must be released before polling');

      // Error status -> UPSTREAM_HTTP_ERROR
      const errRoute = createSaasResellerRoute({
        registry: reg,
        vendorKeys: { VENDOR_KEY_ASSEMBLYAI: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_ASSEMBLYAI },
        fetchImpl: async (url, init) => {
          if (init.method === 'HEAD' && String(url).startsWith('https://example.org/')) {
            return new Response(null, { status: 200, headers: { 'content-length': String(1024 * 1024) } });
          }
          if (init.method === 'POST') {
            return new Response(JSON.stringify({ id: 'tr_err', status: 'queued' }), { status: 200 });
          }
          return new Response(JSON.stringify({ id: 'tr_err', status: 'error', error: 'bad audio' }), { status: 200 });
        },
        resolveDns: PUBLIC_DNS
      });
      await assert.rejects(
        () => quoteAndRedeem(errRoute, spec, { audio_url: 'https://example.org/bad.mp3' }),
        (err) => err.code === 'UPSTREAM_HTTP_ERROR'
      );

      // Timeout -> UPSTREAM_TIMEOUT
      const timeoutRoute = createSaasResellerRoute({
        registry: reg,
        vendorKeys: { VENDOR_KEY_ASSEMBLYAI: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_ASSEMBLYAI },
        fetchImpl: async (url, init) => {
          if (init.method === 'HEAD' && String(url).startsWith('https://example.org/')) {
            return new Response(null, { status: 200, headers: { 'content-length': String(1024 * 1024) } });
          }
          if (init.method === 'POST') {
            return new Response(JSON.stringify({ id: 'tr_slow', status: 'queued' }), { status: 200 });
          }
          return new Response(JSON.stringify({ id: 'tr_slow', status: 'processing' }), { status: 200 });
        },
        resolveDns: PUBLIC_DNS
      });
      await assert.rejects(
        () => quoteAndRedeem(timeoutRoute, spec, { audio_url: 'https://example.org/slow.mp3' }, { timeoutMs: 35 }),
        (err) => err.code === 'UPSTREAM_TIMEOUT'
      );
    });
  });

  test('Photoroom rejects >1.4 MiB binary payload and decodes UTF-8 non-image error responses', async () => {
    const reg = createVendorRegistry();
    registerPaidGreenWrappers(reg, {
      vendorKeys: { VENDOR_KEY_PHOTOROOM: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_PHOTOROOM }
    });
    const spec = reg.get('photoroom-remove-bg');

    // > 1.4 MiB rejected with RESPONSE_TOO_LARGE
    const bigBuf = Buffer.alloc(1_450_000, 0xaa);
    const bigRoute = createSaasResellerRoute({
      registry: reg,
      vendorKeys: { VENDOR_KEY_PHOTOROOM: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_PHOTOROOM },
      fetchImpl: async () => new Response(bigBuf, { status: 200, headers: { 'content-type': 'image/png' } }),
      resolveDns: PUBLIC_DNS
    });
    await assert.rejects(
      () => quoteAndRedeem(bigRoute, spec, { image_url: 'https://example.org/huge.png' }),
      (err) => err.code === 'RESPONSE_TOO_LARGE'
    );

    // Non-image content-type decoded from bodyBytes as UTF-8 and rejected with UPSTREAM_HTTP_ERROR
    const nonImageRoute = createSaasResellerRoute({
      registry: reg,
      vendorKeys: { VENDOR_KEY_PHOTOROOM: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_PHOTOROOM },
      fetchImpl: async () =>
        new Response(JSON.stringify({ detail: 'image unreadable' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        }),
      resolveDns: PUBLIC_DNS
    });
    await assert.rejects(
      () => quoteAndRedeem(nonImageRoute, spec, { image_url: 'https://example.org/notimg.png' }),
      (err) => err.code === 'UPSTREAM_HTTP_ERROR' && err.message.includes('image unreadable')
    );
  });

  test('Strict variable-COGS Zod bounds, path-traversal blocks, and HTTP 200 soft-error rejections', async () => {
    const reg = createVendorRegistry();
    registerPaidGreenWrappers(reg, {
      vendorKeys: ALL_WAVE3C_VENDOR_KEYS,
      privacyTenantSalt: TEST_TENANT_SALT,
      doclingBaseUrl: 'http://docling.railway.internal:5001'
    });

    const route = createSaasResellerRoute({
      registry: reg,
      vendorKeys: ALL_WAVE3C_VENDOR_KEYS,
      privacyTenantSalt: TEST_TENANT_SALT,
      fetchImpl: async () => new Response('{}', { status: 200 }),
      resolveDns: PUBLIC_DNS
    });

    const badParamCases = [
      ['mistral-ocr', { document_url: 'https://example.org/a.pdf', pages: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10] }],
      ['reducto-parse', { document_url: 'https://example.org/a.pdf', page_range: { start: 1, end: 11 } }],
      ['mathpix-ocr', { document_url: 'https://example.org/a.pdf', page_ranges: '1-11' }],
      ['docling-parse', { document_url: 'https://example.org/a.pdf', page_range: { start: 1, end: 21 } }],
      ['dataforseo-serp', { keyword: 'test', depth: 21 }],
      ['dataforseo-keywords', { keywords: Array.from({ length: 21 }, (_, i) => `k${i}`) }],
      ['serper-search', { q: 'test', num: 21 }],
      ['x-search-recent', { query: 'test', max_results: 5 }],
      ['x-search-recent', { query: 'test', max_results: 21 }],
      ['x-post-lookup', { tweet_id: '../users/1' }],
      ['x-user-lookup', { username: '../tweets/1' }],
      ['google-places-search', { textQuery: 'coffee', maxResultCount: 11 }],
      ['twilio-lookup', { phone_number: '+14155552671/../Messages' }],
      ['twilio-lookup', { phone_number: '+14155552671', fields: 'sim_swap' }],
      ['assemblyai-transcribe', { audio_url: 'https://example.org/a.mp3', audio_end_at: 300_001 }],
      ['deepgram-transcribe', { audio_url: 'https://example.org/a.mp3', model: 'whisper-large' }]
    ];

    for (const [slug, params] of badParamCases) {
      const spec = reg.get(slug);
      await assert.rejects(
        () => route.quote(makeCandidate(spec), { url: spec.upstreamBaseUrl, method: spec.httpMethod, params }, {}),
        (err) => err.code === 'VALIDATION_ERROR',
        `Expected VALIDATION_ERROR for ${slug} with ${JSON.stringify(params)}`
      );
    }

    // Vendor HTTP 200 soft-error envelopes must throw UPSTREAM_HTTP_ERROR (never VALIDATION_ERROR)
    const softErrors = [
      ['dataforseo-serp', { keyword: 'btc' }, { status_code: 40501, status_message: 'Insufficient balance' }],
      ['mathpix-ocr', { document_url: 'https://example.org/a.pdf' }, { error: 'Cannot process image', error_info: { id: 'err' } }],
      ['x-post-lookup', { tweet_id: '12345' }, { errors: [{ detail: 'Not found' }] }],
      ['goplus-address-security', { address: '0x1111111111111111111111111111111111111111' }, { code: 4029, message: 'Rate limited' }]
    ];

    for (const [slug, params, bodyObj] of softErrors) {
      const spec = reg.get(slug);
      const errRoute = createSaasResellerRoute({
        registry: reg,
        vendorKeys: ALL_WAVE3C_VENDOR_KEYS,
        privacyTenantSalt: TEST_TENANT_SALT,
        fetchImpl: async (u) => {
          if (String(u).includes('/api/v1/token')) {
            return new Response(JSON.stringify({ code: 1, result: { access_token: 'gp-t', expires_in: 3600 } }), {
              status: 200
            });
          }
          return new Response(JSON.stringify(bodyObj), { status: 200 });
        },
        resolveDns: PUBLIC_DNS
      });
      await assert.rejects(
        () => quoteAndRedeem(errRoute, spec, params),
        (err) => err.code === 'UPSTREAM_HTTP_ERROR' || err.code === 'PARSE_ERROR',
        `Expected UPSTREAM_HTTP_ERROR/PARSE_ERROR for soft error on ${slug}`
      );
    }
  });
});

// =========================================================================
// 5. Internal Docling SSRF Isolation & Caller URL Private-DNS Rejection
// =========================================================================

describe('5. Docling internal base URL isolation, metadata IP blocking & caller SSRF non-degradation', () => {
  test('validateBaseUrl stays strict while validateInternalBaseUrl allows railway.internal and blocks metadata IPs', async () => {
    assert.throws(() => validateBaseUrl('http://docling.railway.internal:5001'), (e) => e.code === 'SSRF_BLOCKED');
    const internal = validateInternalBaseUrl('http://docling.railway.internal:5001');
    assert.equal(internal.origin, 'http://docling.railway.internal:5001');

    assert.equal(isLinkLocalOrMetadataIp('169.254.169.254'), true);
    assert.equal(isLinkLocalOrMetadataIp('::ffff:169.254.169.254'), true);
    assert.equal(isLinkLocalOrMetadataIp('0.0.0.0'), true);
    assert.equal(isLinkLocalOrMetadataIp('fe80::1'), true);
    assert.equal(isLinkLocalOrMetadataIp('ff02::1'), true);
    assert.equal(isLinkLocalOrMetadataIp('::'), true);
    assert.equal(isLinkLocalOrMetadataIp('fd12::1'), false);
    assert.equal(isLinkLocalOrMetadataIp('10.0.0.5'), false);

    assert.throws(() => validateInternalBaseUrl('http://169.254.169.254/latest'), (e) => e.code === 'SSRF_BLOCKED');
    await assert.rejects(
      () =>
        safeFetch('http://docling.railway.internal:5001/v1/convert/source', {
          baseUrl: 'http://docling.railway.internal:5001',
          allowPrivateBaseUrl: true,
          resolveDns: async () => [{ address: '169.254.169.254', family: 4 }],
          fetchImpl: async () => new Response('nope', { status: 200 })
        }),
      (e) => e.code === 'SSRF_BLOCKED'
    );

    // Caller public URL validation rejects private DNS & http:
    await assert.rejects(
      () => validatePublicCallerUrl('http://example.org/doc.pdf', { resolveDns: PUBLIC_DNS }),
      (e) => e.code === 'SSRF_BLOCKED'
    );
    await assert.rejects(
      () =>
        validatePublicCallerUrl('https://rebind.example.org/doc.pdf', {
          resolveDns: async () => [{ address: '10.0.0.8', family: 4 }]
        }),
      (e) => e.code === 'SSRF_BLOCKED'
    );
  });

  test('Caller private-DNS document_url is blocked with SSRF_BLOCKED and does NOT degrade docling-parse', async (t) => {
    const srv = await startRouterServer(
      { DOCLING_BASE_URL: 'http://docling.railway.internal:5001' },
      {
        resolveDns: async (host) => {
          if (host === 'docling.railway.internal') return [{ address: 'fd12::9', family: 6 }];
          if (host === 'evil-private.example.org') return [{ address: '10.1.2.3', family: 4 }];
          return [{ address: '93.184.216.34', family: 4 }];
        },
        fetchImpl: async (u) => {
          if (String(u).startsWith('http://docling.railway.internal:5001/')) {
            return new Response(
              JSON.stringify({ status: 'success', document: { md_content: '# Healthy Docling' } }),
              { status: 200 }
            );
          }
          return new Response('not found', { status: 404 });
        }
      }
    );
    t.after(() => srv.close());

    const acct = srv.createAccountWithKey();

    // Private-DNS caller URL must fail without degrading docling-parse
    const badRes = await fetch(`${srv.baseUrl}/v1/route/doc-parse`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${acct.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ document_url: 'https://evil-private.example.org/secret.pdf' })
    });
    assert.notEqual(badRes.status, 200);
    const degradedCount = srv.routerDb
      .prepare('SELECT COUNT(*) AS c FROM degraded_candidates WHERE service_id = ?')
      .get('docling-parse').c;
    assert.equal(degradedCount, 0, 'caller SSRF must NOT degrade healthy docling-parse wrapper');

    // Subsequent valid public URL still succeeds immediately on docling-parse
    const okRes = await fetch(`${srv.baseUrl}/v1/route/doc-parse`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${acct.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ document_url: 'https://public.example.org/paper.pdf' })
    });
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.data.provider_slug, 'docling-parse');
    assert.equal(okJson.data.markdown, '# Healthy Docling');
  });
});

// =========================================================================
// 6. POST /v1/route/doc-parse 4-Provider Failover & $0 Failure Guarantee
// =========================================================================

describe('6. POST /v1/route/doc-parse 4-provider failover (402 -> 401 -> 200 soft-error -> 200) & $0 on all-fail', () => {
  test('CANONICAL_ROUTE_CATALOG includes doc-parse (6 routes) and returns 503 NO_CANDIDATES when no OCR backends configured', async (t) => {
    assert.equal(CANONICAL_ROUTE_SLUGS.length, 6);
    assert.ok(CANONICAL_ROUTE_CATALOG.some((c) => c.slug === 'doc-parse'));

    const srv = await startRouterServer({});
    t.after(() => srv.close());
    const acct = srv.createAccountWithKey();

    const res = await fetch(`${srv.baseUrl}/v1/route/doc-parse`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${acct.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ document_url: 'https://example.org/test.pdf' })
    });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error, 'NO_CANDIDATES');
  });

  test('4-provider failover traverses mistral-ocr (402) -> reducto-parse (401) -> mathpix-ocr (200 soft-error) -> docling-parse (200) and charges $0 when all 4 fail', async (t) => {
    let doclingShouldFail = false;
    const attempts = [];

    const srv = await startRouterServer(
      {
        VENDOR_KEY_MISTRAL_OCR: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_MISTRAL_OCR,
        VENDOR_KEY_REDUCTO: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_REDUCTO,
        VENDOR_KEY_MATHPIX: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_MATHPIX,
        DOCLING_BASE_URL: 'http://docling.railway.internal:5001',
        ROUTER_SPREAD_BPS: '1000'
      },
      {
        resolveDns: async (host) =>
          host === 'docling.railway.internal'
            ? [{ address: 'fd12::10', family: 6 }]
            : [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: async (url) => {
          const u = String(url);
          if (u === 'https://api.mistral.ai/v1/ocr') {
            attempts.push('mistral-ocr');
            return new Response(JSON.stringify({ error: 'credits exhausted' }), { status: 402 });
          }
          if (u === 'https://platform.reducto.ai/parse') {
            attempts.push('reducto-parse');
            return new Response(JSON.stringify({ error: 'key revoked' }), { status: 401 });
          }
          if (u === 'https://api.mathpix.com/v3/text') {
            attempts.push('mathpix-ocr');
            return new Response(JSON.stringify({ error: 'Upstream OCR soft error', error_info: { id: 'ocr_fail' } }), {
              status: 200
            });
          }
          if (u === 'http://docling.railway.internal:5001/v1/convert/source') {
            attempts.push('docling-parse');
            if (doclingShouldFail) {
              return new Response('docling unavailable', { status: 503 });
            }
            return new Response(
              JSON.stringify({
                status: 'success',
                document: {
                  md_content: '# Parsed Doc\n\nHello world',
                  pages: [{ page_no: 1, markdown: '# Parsed Doc\n\nHello world' }],
                  tables: [{ rows: [['A', 'B']] }]
                }
              }),
              { status: 200 }
            );
          }
          return new Response('unexpected', { status: 500 });
        }
      }
    );
    t.after(() => srv.close());

    const acct = srv.createAccountWithKey({ paidMicros: 1_000_000 });
    const balBefore = srv.billingLedger.getBalance(acct.accountId).paidMicros;

    const res = await fetch(`${srv.baseUrl}/v1/route/doc-parse`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${acct.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        document_url: 'https://example.org/quarterly.pdf',
        page_range: { start: 1, end: 3 }
      })
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.equal(json.route, 'doc-parse');
    assert.deepEqual(attempts, ['mistral-ocr', 'reducto-parse', 'mathpix-ocr', 'docling-parse']);
    assert.equal(json.provider.service_id, 'docling-parse');
    assert.equal(json.data.provider_slug, 'docling-parse');
    assert.equal(json.data.markdown, '# Parsed Doc\n\nHello world');
    assert.equal(json.data.page_count, 1);
    assert.equal(Array.isArray(json.data.pages), true);
    assert.equal(Array.isArray(json.data.tables), true);
    assert.equal(json.data.tables.length, 1);

    // Charged only docling-parse's price ($0.005 = 5000 micros)
    const balAfterWin = srv.billingLedger.getBalance(acct.accountId).paidMicros;
    assert.equal(balBefore - balAfterWin, 5_000);

    // Clear degraded state and test all-4-fail -> $0 charged
    srv.routerDb.prepare('DELETE FROM degraded_candidates').run();
    attempts.length = 0;
    doclingShouldFail = true;

    const failRes = await fetch(`${srv.baseUrl}/v1/route/doc-parse`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${acct.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ document_url: 'https://example.org/fail.pdf' })
    });
    assert.equal(failRes.status, 502);
    assert.deepEqual(attempts, ['mistral-ocr', 'reducto-parse', 'mathpix-ocr', 'docling-parse']);
    const balAfterAllFail = srv.billingLedger.getBalance(acct.accountId).paidMicros;
    assert.equal(balAfterAllFail, balAfterWin, 'buyer must be charged $0 when all 4 providers fail');
  });
});

// =========================================================================
// 7. Issue #658: COGS Page/Size Caps & Mistral OCR Markdown/Table Dedup
// =========================================================================

describe('7. Issue #658: doc-parse page defaults, mistral-ocr table/markdown dedup & audio pre-flight size caps', () => {
  test('doc-parse wrappers enforce bounded 10-page defaults when page params are omitted and explain flat-price limit on >10 pages', async () => {
    const reg = createVendorRegistry();
    registerPaidGreenWrappers(reg, {
      vendorKeys: {
        VENDOR_KEY_MISTRAL_OCR: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_MISTRAL_OCR,
        VENDOR_KEY_REDUCTO: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_REDUCTO,
        VENDOR_KEY_MATHPIX: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_MATHPIX
      }
    });

    let upstreamCalls = 0;
    const seenBodies = {};
    const mockFetch = async (url, init = {}) => {
      upstreamCalls += 1;
      const u = String(url);
      seenBodies[u] = JSON.parse(init.body);
      if (u === 'https://api.mistral.ai/v1/ocr') {
        return new Response(
          JSON.stringify({ pages: [{ index: 0, markdown: '# Page 1', tables: [] }] }),
          { status: 200 }
        );
      }
      if (u === 'https://platform.reducto.ai/parse') {
        return new Response(
          JSON.stringify({ result: { chunks: [{ content: '# Reducto', blocks: [] }] } }),
          { status: 200 }
        );
      }
      if (u === 'https://api.mathpix.com/v3/text') {
        return new Response(JSON.stringify({ text: 'Mathpix text' }), { status: 200 });
      }
      return new Response('unexpected', { status: 500 });
    };

    const route = createSaasResellerRoute({
      registry: reg,
      vendorKeys: {
        VENDOR_KEY_MISTRAL_OCR: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_MISTRAL_OCR,
        VENDOR_KEY_REDUCTO: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_REDUCTO,
        VENDOR_KEY_MATHPIX: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_MATHPIX
      },
      fetchImpl: mockFetch,
      resolveDns: PUBLIC_DNS
    });

    // Omitting pages/page_range/page_ranges sends bounded <= 10-page defaults
    await quoteAndRedeem(route, reg.get('mistral-ocr'), { document_url: 'https://example.org/200p.pdf' });
    assert.deepEqual(seenBodies['https://api.mistral.ai/v1/ocr'].pages, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.equal(seenBodies['https://api.mistral.ai/v1/ocr'].table_format, 'markdown');

    await quoteAndRedeem(route, reg.get('reducto-parse'), { document_url: 'https://example.org/200p.pdf' });
    assert.deepEqual(seenBodies['https://platform.reducto.ai/parse'].options, {
      page_range: { start: 1, end: 10 }
    });

    await quoteAndRedeem(route, reg.get('mathpix-ocr'), { document_url: 'https://example.org/200p.pdf' });
    assert.equal(seenBodies['https://api.mathpix.com/v3/text'].page_ranges, '1-10');

    // Passing >10 pages fails closed with VALIDATION_ERROR explaining the 10-page flat-price limit before upstream fetch
    const callsBeforeInvalid = upstreamCalls;
    for (const [slug, params] of [
      ['mistral-ocr', { document_url: 'https://example.org/200p.pdf', pages: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10] }],
      ['reducto-parse', { document_url: 'https://example.org/200p.pdf', page_range: { start: 1, end: 11 } }],
      ['mathpix-ocr', { document_url: 'https://example.org/200p.pdf', page_ranges: '1-11' }]
    ]) {
      const spec = reg.get(slug);
      await assert.rejects(
        () => route.quote(makeCandidate(spec), { url: spec.upstreamBaseUrl, method: spec.httpMethod, params }, {}),
        (err) => err.code === 'VALIDATION_ERROR' && /10/i.test(err.message) && /flat-price/i.test(err.message),
        `Expected caller-visible 10-page flat-price VALIDATION_ERROR message for ${slug}`
      );
    }
    assert.equal(upstreamCalls, callsBeforeInvalid, 'No upstream fetch may occur on >10-page validation failure');
  });

  test('mistral-ocr resolves table placeholders inline, deduplicates tables, omits pages[].markdown by default, and supports include_page_markdown opt-in (direct & /v1/route/doc-parse)', async (t) => {
    const mistralPayload = {
      pages: [
        {
          index: 0,
          markdown: '# Report\n\n[tbl-0.md](tbl-0.md)\n\nFooter',
          tables: [
            { id: 'tbl-0.md', content: '| Col A | Col B |\n| --- | --- |\n| 1 | 2 |', format: 'markdown' }
          ],
          dimensions: { dpi: 200, height: 2200, width: 1700 }
        },
        {
          index: 1,
          markdown: '## Page 2\n\nMore text',
          tables: [{ content: '| X | Y |\n| - | - |\n| 3 | 4 |', format: 'markdown' }]
        }
      ]
    };

    const srv = await startRouterServer(
      { VENDOR_KEY_MISTRAL_OCR: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_MISTRAL_OCR },
      {
        fetchImpl: async (url, init = {}) => {
          if (String(url) === 'https://api.mistral.ai/v1/ocr') {
            const body = JSON.parse(init.body);
            assert.equal(body.table_format, 'markdown');
            assert.deepEqual(body.pages, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
            return new Response(JSON.stringify(mistralPayload), { status: 200 });
          }
          return new Response('not found', { status: 404 });
        }
      }
    );
    t.after(() => srv.close());

    const acct = srv.createAccountWithKey();

    // 1. Direct wrapper invoke (default include_page_markdown: false)
    const directDefault = await fetch(`${srv.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${acct.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        capability: 'mistral-ocr',
        params: { document_url: 'https://example.org/tables.pdf' }
      })
    });
    assert.equal(directDefault.status, 200);
    const directDefaultJson = await directDefault.json();
    const d1 = directDefaultJson.result ?? directDefaultJson.data ?? directDefaultJson;
    assert.equal(d1.markdown.includes('[tbl-0.md](tbl-0.md)'), false, 'placeholder must be resolved inline');
    assert.ok(d1.markdown.includes('| Col A | Col B |'), 'inline table content must appear in top-level markdown');
    assert.ok(d1.markdown.includes('## Page 2\n\nMore text'));
    assert.equal(d1.tables.length, 2);
    assert.equal(d1.tables[0].id, 'tbl-0.md');
    assert.equal(d1.tables[0].page_index, 0);
    assert.equal(d1.tables[1].page_index, 1);
    assert.deepEqual(d1.pages[0], {
      index: 0,
      tables: ['tbl-0.md'],
      dimensions: { dpi: 200, height: 2200, width: 1700 }
    });
    assert.equal('markdown' in d1.pages[0], false, 'pages[].markdown must be omitted by default');
    assert.deepEqual(d1.pages[1], {
      index: 1,
      tables: ['table-1-0']
    });
    assert.equal('markdown' in d1.pages[1], false);

    // 2. Direct wrapper invoke with include_page_markdown: true
    const directWithPages = await fetch(`${srv.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${acct.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        capability: 'mistral-ocr',
        params: { document_url: 'https://example.org/tables.pdf', include_page_markdown: true }
      })
    });
    assert.equal(directWithPages.status, 200);
    const directWithPagesJson = await directWithPages.json();
    const d2 = directWithPagesJson.result ?? directWithPagesJson.data ?? directWithPagesJson;
    assert.ok(d2.pages[0].markdown.includes('| Col A | Col B |'));
    assert.equal(d2.pages[0].markdown.includes('[tbl-0.md](tbl-0.md)'), false);
    assert.equal(d2.pages[1].markdown, '## Page 2\n\nMore text');

    // 3. Canonical POST /v1/route/doc-parse with include_page_markdown: true
    const canonRes = await fetch(`${srv.baseUrl}/v1/route/doc-parse`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${acct.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        document_url: 'https://example.org/tables.pdf',
        include_page_markdown: true
      })
    });
    assert.equal(canonRes.status, 200);
    const canonJson = await canonRes.json();
    assert.equal(canonJson.data.provider_slug, 'mistral-ocr');
    assert.ok(canonJson.data.markdown.includes('| Col A | Col B |'));
    assert.ok(canonJson.data.pages[0].markdown.includes('| Col A | Col B |'));
    assert.deepEqual(canonJson.data.pages[0].tables, ['tbl-0.md']);
    assert.deepEqual(canonJson.data.pages[0].dimensions, { dpi: 200, height: 2200, width: 1700 });
    assert.equal(canonJson.data.tables.length, 2);
  });

  test('safeFetch HEAD and skipBody: true allow >2 MiB Content-Length and cancel unexpected bodies without buffering', async () => {
    let headCancelled = false;
    let getCancelled = false;

    const makeCancellableStream = (onCancel) =>
      new ReadableStream({
        pull(controller) {
          controller.enqueue(new Uint8Array(64));
        },
        cancel() {
          onCancel();
        }
      });

    const headRes = await safeFetch('https://cdn.example.org/audio.mp3', {
      baseUrl: 'https://cdn.example.org',
      method: 'HEAD',
      resolveDns: PUBLIC_DNS,
      fetchImpl: async () =>
        new Response(makeCancellableStream(() => { headCancelled = true; }), {
          status: 200,
          headers: { 'content-length': String(10 * 1024 * 1024) }
        })
    });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.byteLength, 0);
    assert.equal(headRes.bodyText, '');
    assert.equal(headRes.headers.get('content-length'), String(10 * 1024 * 1024));
    assert.equal(headCancelled, true, 'HEAD response body must be cancelled quietly');

    const skipRes = await safeFetch('https://cdn.example.org/audio.mp3', {
      baseUrl: 'https://cdn.example.org',
      method: 'GET',
      skipBody: true,
      resolveDns: PUBLIC_DNS,
      fetchImpl: async () =>
        new Response(makeCancellableStream(() => { getCancelled = true; }), {
          status: 200,
          headers: { 'content-length': String(10 * 1024 * 1024) }
        })
    });
    assert.equal(skipRes.status, 200);
    assert.equal(skipRes.byteLength, 0);
    assert.equal(skipRes.bodyText, '');
    assert.equal(getCancelled, true, 'skipBody: true response body must be cancelled quietly');
  });

  test('probePublicCallerUrlSize & route.quote preserve SSRF_BLOCKED on redirects and fail closed with VALIDATION_ERROR on invalid headers or exhausted shared deadline', async () => {
    assert.equal(typeof probePublicCallerUrlSize, 'function', 'probePublicCallerUrlSize must be exported');

    // Registry validation for callerUrlPreflight (and independence from wholesale maxRedirects lockdown)
    const testReg = createVendorRegistry();
    const baseSpec = {
      slug: 'preflight-check',
      name: 'Preflight Check',
      capability: 'voice-speech',
      upstreamBaseUrl: 'https://api.example.org',
      httpMethod: 'POST',
      paramsSchema: z.object({ audio_url: z.string() }),
      inputSchema: { type: 'object', properties: { audio_url: { type: 'string' } } },
      priceUsd: 0.01,
      cogsUsd: 0.005,
      resaleTier: 'commercial_wholesale',
      privacyTier: 'green',
      wholesaleAuth: { mode: 'header', envVar: 'VENDOR_KEY_TEST_PF', headerName: 'Authorization', scheme: 'Bearer' },
      rateLimit: { requestsPerSecond: 5 },
      maxRedirects: 0,
      buildRequest: () => ({ url: 'https://api.example.org/run', method: 'POST', body: '{}' }),
      parseResponse: (_r, text) => JSON.parse(text)
    };
    assert.throws(
      () => testReg.register({ ...baseSpec, callerUrlPreflight: { maxBytes: 1024 } }),
      (err) => err.code === 'VALIDATION_ERROR',
      'callerUrlPreflight without callerUrlFields must be rejected'
    );
    assert.throws(
      () => testReg.register({ ...baseSpec, callerUrlFields: ['audio_url'], callerUrlPreflight: { maxBytes: 0 } }),
      (err) => err.code === 'VALIDATION_ERROR'
    );
    assert.throws(
      () =>
        testReg.register({
          ...baseSpec,
          callerUrlFields: ['audio_url'],
          callerUrlPreflight: { maxBytes: 1024, maxRedirects: 4 }
        }),
      (err) => err.code === 'VALIDATION_ERROR'
    );
    assert.throws(
      () =>
        testReg.register({
          ...baseSpec,
          callerUrlFields: ['audio_url'],
          maxRedirects: 1,
          callerUrlPreflight: { maxBytes: 1024, maxRedirects: 3, allowCrossOriginRedirects: true }
        }),
      (err) => err.code === 'VALIDATION_ERROR',
      'commercial_wholesale maxRedirects must remain locked at 0 independent of callerUrlPreflight'
    );
    testReg.register({
      ...baseSpec,
      callerUrlFields: ['audio_url'],
      callerUrlPreflight: { maxBytes: 1024, timeoutMs: 5_000, maxRedirects: 3, allowCrossOriginRedirects: true }
    });
    assert.ok(testReg.get('preflight-check'));

    // 1. Redirect to private IP -> SSRF_BLOCKED
    await assert.rejects(
      () =>
        probePublicCallerUrlSize('https://public.example.org/clip.mp3', {
          maxBytes: 5 * 1024 * 1024,
          resolveDns: async (host) =>
            host === 'internal.example.org'
              ? [{ address: '10.0.0.1', family: 4 }]
              : [{ address: '93.184.216.34', family: 4 }],
          fetchImpl: async (url) => {
            if (String(url) === 'https://public.example.org/clip.mp3') {
              return new Response(null, {
                status: 302,
                headers: { location: 'https://internal.example.org/secret.mp3' }
              });
            }
            return new Response(null, { status: 200, headers: { 'content-length': '1024' } });
          }
        }),
      (err) => err.code === 'SSRF_BLOCKED'
    );

    // 2. Redirect to metadata IP literal -> SSRF_BLOCKED
    await assert.rejects(
      () =>
        probePublicCallerUrlSize('https://public.example.org/clip.mp3', {
          maxBytes: 5 * 1024 * 1024,
          resolveDns: PUBLIC_DNS,
          fetchImpl: async () =>
            new Response(null, {
              status: 302,
              headers: { location: 'https://169.254.169.254/latest/meta-data/' }
            })
        }),
      (err) => err.code === 'SSRF_BLOCKED'
    );

    // 3. Redirect to http:// -> SSRF_BLOCKED
    await assert.rejects(
      () =>
        probePublicCallerUrlSize('https://public.example.org/clip.mp3', {
          maxBytes: 5 * 1024 * 1024,
          resolveDns: PUBLIC_DNS,
          fetchImpl: async () =>
            new Response(null, {
              status: 302,
              headers: { location: 'http://public.example.org/clip.mp3' }
            })
        }),
      (err) => err.code === 'SSRF_BLOCKED'
    );

    // 4. Duplicate/malformed Content-Length -> VALIDATION_ERROR
    const dupHeaders = new Headers();
    dupHeaders.append('content-length', '1024');
    dupHeaders.append('content-length', '999999999');
    await assert.rejects(
      () =>
        probePublicCallerUrlSize('https://public.example.org/clip.mp3', {
          maxBytes: 5 * 1024 * 1024,
          resolveDns: PUBLIC_DNS,
          fetchImpl: async () => new Response(null, { status: 200, headers: dupHeaders })
        }),
      (err) => err.code === 'VALIDATION_ERROR'
    );

    // 5. Fallback GET 206 with Content-Range: bytes 0-0/* -> VALIDATION_ERROR
    await assert.rejects(
      () =>
        probePublicCallerUrlSize('https://public.example.org/clip.mp3', {
          maxBytes: 5 * 1024 * 1024,
          resolveDns: PUBLIC_DNS,
          fetchImpl: async (_url, init) => {
            if (init.method === 'HEAD') return new Response(null, { status: 405 });
            return new Response(null, {
              status: 206,
              headers: { 'content-range': 'bytes 0-0/*' }
            });
          }
        }),
      (err) => err.code === 'VALIDATION_ERROR'
    );

    // 6. Exhausted shared deadline across HEAD -> GET fallback -> VALIDATION_ERROR (without issuing GET)
    let getFallbackCalled = false;
    await assert.rejects(
      () =>
        probePublicCallerUrlSize('https://public.example.org/clip.mp3', {
          maxBytes: 5 * 1024 * 1024,
          timeoutMs: 30,
          resolveDns: PUBLIC_DNS,
          fetchImpl: async (_url, init) => {
            if (init.method === 'HEAD') {
              await new Promise((r) => setTimeout(r, 45));
              return new Response(null, { status: 405 });
            }
            getFallbackCalled = true;
            return new Response(null, { status: 206, headers: { 'content-range': 'bytes 0-0/1024' } });
          }
        }),
      (err) => err.code === 'VALIDATION_ERROR'
    );
    assert.equal(getFallbackCalled, false, 'GET fallback must not run when shared deadline is exhausted');

    // 7. route.quote() on deepgram-transcribe preserves SSRF_BLOCKED on redirect to private IP
    const reg = createVendorRegistry();
    registerPaidGreenWrappers(reg, {
      vendorKeys: { VENDOR_KEY_DEEPGRAM: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_DEEPGRAM }
    });
    const dgSpec = reg.get('deepgram-transcribe');
    const route = createSaasResellerRoute({
      registry: reg,
      vendorKeys: { VENDOR_KEY_DEEPGRAM: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_DEEPGRAM },
      resolveDns: PUBLIC_DNS
    });
    await assert.rejects(
      () =>
        route.quote(
          makeCandidate(dgSpec),
          { url: dgSpec.upstreamBaseUrl, method: dgSpec.httpMethod, params: { audio_url: 'https://public.example.org/a.mp3' } },
          {
            fetchImpl: async () =>
              new Response(null, {
                status: 302,
                headers: { location: 'https://169.254.169.254/latest' }
              })
          }
        ),
      (err) => err.code === 'SSRF_BLOCKED'
    );
  });

  test('Full-stack /v1/invoke enforces deepgram (5 MiB) & assemblyai (25 MiB) pre-flight size caps, 403/405 Range fallback, redirects, $0 charge, and zero degradation', async (t) => {
    let vendorCalls = 0;
    let probeHandler = async () =>
      new Response(null, { status: 200, headers: { 'content-length': String(1024 * 1024) } });

    const srv = await startRouterServer(
      {
        VENDOR_KEY_DEEPGRAM: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_DEEPGRAM,
        VENDOR_KEY_ASSEMBLYAI: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_ASSEMBLYAI
      },
      {
        resolveDns: async (host) => {
          if (host === 'private-hop.example.org') return [{ address: '10.0.0.1', family: 4 }];
          return [{ address: '93.184.216.34', family: 4 }];
        },
        fetchImpl: async (url, init = {}) => {
          const u = String(url);
          if (u.startsWith('https://api.deepgram.com/v1/listen')) {
            vendorCalls += 1;
            return new Response(
              JSON.stringify({
                results: { channels: [{ alternatives: [{ transcript: 'ok deepgram', confidence: 0.99 }] }] }
              }),
              { status: 200 }
            );
          }
          if (u === 'https://api.assemblyai.com/v2/transcript' && init.method === 'POST') {
            vendorCalls += 1;
            return new Response(
              JSON.stringify({ id: 'tr_ok', status: 'completed', text: 'ok assemblyai', confidence: 0.97 }),
              { status: 200 }
            );
          }
          return probeHandler(u, init);
        }
      }
    );
    t.after(() => srv.close());

    const acct = srv.createAccountWithKey({ paidMicros: 5_000_000 });
    const invokeAudio = (capability, audio_url) =>
      fetch(`${srv.baseUrl}/v1/invoke`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${acct.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ capability, params: { audio_url } })
      });
    const degradedRows = () =>
      srv.routerDb.prepare('SELECT COUNT(*) AS c FROM degraded_candidates').get().c;
    const balance = () => srv.billingLedger.getBalance(acct.accountId).paidMicros;

    // 1. 4 MiB passes deepgram (5 MiB cap) and 20 MiB passes assemblyai (25 MiB cap)
    probeHandler = async () =>
      new Response(null, { status: 200, headers: { 'content-length': String(4 * 1024 * 1024) } });
    const dgOk = await invokeAudio('deepgram-transcribe', 'https://audio.example.org/4mb.mp3');
    assert.equal(dgOk.status, 200);
    assert.equal(vendorCalls, 1);

    probeHandler = async () =>
      new Response(null, { status: 200, headers: { 'content-length': String(20 * 1024 * 1024) } });
    const aaiOk = await invokeAudio('assemblyai-transcribe', 'https://audio.example.org/20mb.mp3');
    assert.equal(aaiOk.status, 200);
    assert.equal(vendorCalls, 2);

    // 2. 6 MiB fails deepgram & 26 MiB fails assemblyai with HTTP 400 VALIDATION_ERROR, $0 charge, 0 vendor calls, 0 degradation
    const balStart = balance();
    const callsStart = vendorCalls;

    probeHandler = async () =>
      new Response(null, { status: 200, headers: { 'content-length': String(6 * 1024 * 1024) } });
    const dgBig = await invokeAudio('deepgram-transcribe', 'https://audio.example.org/6mb.mp3');
    assert.equal(dgBig.status, 400);
    assert.equal((await dgBig.json()).error, 'VALIDATION_ERROR');

    probeHandler = async () =>
      new Response(null, { status: 200, headers: { 'content-length': String(26 * 1024 * 1024) } });
    const aaiBig = await invokeAudio('assemblyai-transcribe', 'https://audio.example.org/26mb.mp3');
    assert.equal(aaiBig.status, 400);
    assert.equal((await aaiBig.json()).error, 'VALIDATION_ERROR');

    // 3. Missing Content-Length, zero Content-Length, HEAD 500, and HEAD timeout -> HTTP 400 VALIDATION_ERROR, $0 charge, 0 vendor calls, 0 degradation
    for (const handler of [
      async () => new Response(null, { status: 200 }),
      async () => new Response(null, { status: 200, headers: { 'content-length': '0' } }),
      async () => new Response(null, { status: 500 }),
      async () => {
        const err = new Error('timed out');
        err.name = 'TimeoutError';
        throw err;
      }
    ]) {
      probeHandler = handler;
      const failRes = await invokeAudio('deepgram-transcribe', 'https://audio.example.org/bad.mp3');
      assert.equal(failRes.status, 400);
      assert.equal((await failRes.json()).error, 'VALIDATION_ERROR');
    }

    assert.equal(balance(), balStart, '$0 balance deduction on pre-flight failures');
    assert.equal(vendorCalls, callsStart, '0 upstream vendor calls on pre-flight failures');
    assert.equal(degradedRows(), 0, '0 rows in degraded_candidates on caller URL pre-flight failures');

    // 4. HEAD 403/405 -> Range: bytes=0-0 GET fallback
    for (const headStatus of [403, 405]) {
      probeHandler = async (_u, init) => {
        if (init.method === 'HEAD') return new Response(null, { status: headStatus });
        assert.equal(init.method, 'GET');
        assert.equal(init.headers?.Range ?? init.headers?.range, 'bytes=0-0');
        return new Response(null, {
          status: 206,
          headers: { 'content-range': 'bytes 0-0/1048576' }
        });
      };
      const okFallback = await invokeAudio('deepgram-transcribe', 'https://audio.example.org/range-ok.mp3');
      assert.equal(okFallback.status, 200);
    }

    const balBeforeRangeFail = balance();
    const callsBeforeRangeFail = vendorCalls;
    for (const contentRange of [`bytes 0-0/${6 * 1024 * 1024}`, 'bytes 0-0/*']) {
      probeHandler = async (_u, init) => {
        if (init.method === 'HEAD') return new Response(null, { status: 405 });
        return new Response(null, { status: 206, headers: { 'content-range': contentRange } });
      };
      const rangeFail = await invokeAudio('deepgram-transcribe', 'https://audio.example.org/range-bad.mp3');
      assert.equal(rangeFail.status, 400);
      assert.equal((await rangeFail.json()).error, 'VALIDATION_ERROR');
    }
    assert.equal(balance(), balBeforeRangeFail);
    assert.equal(vendorCalls, callsBeforeRangeFail);
    assert.equal(degradedRows(), 0);

    // 5. HEAD redirect (302) to public HTTPS succeeds; redirect to private IP or http:// fails closed ($0, 0 vendor calls, 0 degradation)
    probeHandler = async (u) => {
      if (u === 'https://audio.example.org/redir.mp3') {
        return new Response(null, { status: 302, headers: { location: 'https://cdn.example.org/final.mp3' } });
      }
      return new Response(null, { status: 200, headers: { 'content-length': String(2 * 1024 * 1024) } });
    };
    const redirOk = await invokeAudio('deepgram-transcribe', 'https://audio.example.org/redir.mp3');
    assert.equal(redirOk.status, 200);

    const balBeforeSsrf = balance();
    const callsBeforeSsrf = vendorCalls;
    for (const badLoc of ['https://private-hop.example.org/secret.mp3', 'http://cdn.example.org/plain.mp3']) {
      probeHandler = async () => new Response(null, { status: 302, headers: { location: badLoc } });
      const badRedir = await invokeAudio('deepgram-transcribe', 'https://audio.example.org/bad-redir.mp3');
      assert.notEqual(badRedir.status, 200);
    }
    assert.equal(balance(), balBeforeSsrf);
    assert.equal(vendorCalls, callsBeforeSsrf);
    assert.equal(degradedRows(), 0);
  });

  test('redeem() re-runs callerUrlPreflight to block TOCTOU size growth and fails closed when params are missing', async () => {
    const reg = createVendorRegistry();
    registerPaidGreenWrappers(reg, {
      vendorKeys: { VENDOR_KEY_DEEPGRAM: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_DEEPGRAM }
    });
    const dgSpec = reg.get('deepgram-transcribe');

    let headCount = 0;
    let vendorCalled = false;
    const toctouFetch = async (url, init = {}) => {
      const u = String(url);
      if (init.method === 'HEAD') {
        headCount += 1;
        // Small during quote(), oversized during redeem()
        const size = headCount === 1 ? 1024 * 1024 : 6 * 1024 * 1024;
        return new Response(null, { status: 200, headers: { 'content-length': String(size) } });
      }
      if (u.startsWith('https://api.deepgram.com/v1/listen')) {
        vendorCalled = true;
        return new Response(JSON.stringify({ results: { channels: [{ alternatives: [{ transcript: 'oops' }] }] } }), {
          status: 200
        });
      }
      return new Response('unexpected', { status: 500 });
    };

    const route = createSaasResellerRoute({
      registry: reg,
      vendorKeys: { VENDOR_KEY_DEEPGRAM: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_DEEPGRAM },
      fetchImpl: toctouFetch,
      resolveDns: PUBLIC_DNS
    });

    const quote = await route.quote(
      makeCandidate(dgSpec),
      { url: dgSpec.upstreamBaseUrl, method: dgSpec.httpMethod, params: { audio_url: 'https://example.org/toctou.mp3' } },
      { fetchImpl: toctouFetch }
    );
    assert.equal(headCount, 1);

    await assert.rejects(
      () =>
        route.redeem(
          {
            redeem_url: quote.redeemUrl,
            http_method: quote.httpMethod,
            body: quote.body ?? null,
            credential: dgSpec.slug,
            headers: quote.headers ?? null,
            wrapper_params: quote.wrapperParams ?? null,
            params: quote.params ?? null
          },
          { proof: `reseller:${dgSpec.slug}:${'0'.repeat(64)}` },
          { timeoutMs: 10_000, fetchImpl: toctouFetch }
        ),
      (err) => err.code === 'VALIDATION_ERROR'
    );
    assert.equal(headCount, 2, 'redeem() must re-run callerUrlPreflight');
    assert.equal(vendorCalled, false, 'upstream vendor must not be called when TOCTOU pre-flight fails');

    // Missing params on a job whose wrapper configures callerUrlPreflight must fail closed with VALIDATION_ERROR
    await assert.rejects(
      () =>
        route.redeem(
          {
            redeem_url: quote.redeemUrl,
            http_method: quote.httpMethod,
            body: quote.body ?? null,
            credential: dgSpec.slug,
            headers: quote.headers ?? null,
            wrapper_params: null,
            params: null
          },
          { proof: `reseller:${dgSpec.slug}:${'0'.repeat(64)}` },
          { timeoutMs: 10_000, fetchImpl: toctouFetch }
        ),
      (err) => err.code === 'VALIDATION_ERROR'
    );
    assert.equal(vendorCalled, false);
  });
});

// =========================================================================
// 8. Issue #662: DataForSEO SERP Projection/URLs & X @username Expansion
// =========================================================================

describe('8. Issue #662 & #684: DataForSEO SERP resolve_goto_urls/local unwrap/pricing & X canonical url + @username expansion', () => {
  test('dataforseo-serp defaults resolve_goto_urls=false without raw, sets timeoutMs: 120_000, updates pricing/descriptions, projects compact items + ai_overview_text, and isolates cache by resolve_goto_urls and raw', async () => {
    const reg = createVendorRegistry();
    registerPaidGreenWrappers(reg, {
      vendorKeys: { VENDOR_KEY_DATAFORSEO: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_DATAFORSEO }
    });

    const serpSpec = reg.get('dataforseo-serp');
    const kwSpec = reg.get('dataforseo-keywords');
    assert.ok(serpSpec && kwSpec);
    assert.equal(serpSpec.priceUsd, 0.006);
    assert.equal(serpSpec.cogsUsd, 0.004);
    assert.equal(serpSpec.timeoutMs, 120_000);
    assert.doesNotMatch(serpSpec.description, /with resolved URLs/i);
    assert.match(serpSpec.description, /\/url/i);
    assert.match(serpSpec.description, /resolve_goto_urls/i);
    assert.equal(serpSpec.inputSchema.properties.resolve_goto_urls?.type, 'boolean');
    assert.equal(serpSpec.inputSchema.properties.resolve_goto_urls?.default, false);
    assert.match(serpSpec.inputSchema.properties.resolve_goto_urls?.description ?? '', /30.?60s/i);

    assert.equal(kwSpec.priceUsd, 0.11);
    assert.equal(kwSpec.cogsUsd, 0.09);
    assert.match(kwSpec.description, /\$0\.11/);
    assert.match(kwSpec.description, /20/);
    assert.match(kwSpec.description, /search_volume.*null|null.*search_volume/i);

    const seenBodies = [];
    const upstreamPayload = {
      status_code: 20000,
      status_message: 'Ok.',
      tasks: [
        {
          status_code: 20000,
          status_message: 'Ok.',
          result: [
            {
              keyword: 'bitcoin l402',
              se_results_count: 12345,
              items: [
                {
                  rank_group: 1,
                  rank_absolute: 1,
                  type: 'organic',
                  title: '402index',
                  url: 'https://402index.io',
                  domain: '402index.io',
                  breadcrumb: 'https://402index.io',
                  description: 'Directory of paid APIs',
                  markdown: 'should not become ai_overview_text on organic item',
                  rectangle: { x: 0, y: 0, width: 800, height: 120 },
                  links: [{ title: 'bloat', url: 'https://402index.io/about' }],
                  extended_snippet: 'extra bloat'
                },
                {
                  rank_group: 2,
                  rank_absolute: 2,
                  type: 'ai_overview',
                  title: 'AI Overview Direct',
                  url: null,
                  domain: null,
                  breadcrumb: null,
                  description: null,
                  markdown: 'Direct markdown overview'
                },
                {
                  rank_group: 3,
                  rank_absolute: 3,
                  type: 'ai_overview',
                  title: 'AI Overview Nested',
                  items: [
                    { markdown: 'Part 1 markdown', text: 'Part 1 fallback' },
                    { text: 'Part 2 text' },
                    { text: '   ' }
                  ]
                },
                null,
                'non-object-item'
              ]
            }
          ]
        }
      ]
    };

    const route = createSaasResellerRoute({
      registry: reg,
      vendorKeys: { VENDOR_KEY_DATAFORSEO: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_DATAFORSEO },
      fetchImpl: async (_url, init = {}) => {
        seenBodies.push(JSON.parse(init.body));
        return new Response(JSON.stringify(upstreamPayload), { status: 200 });
      },
      resolveDns: PUBLIC_DNS
    });

    // 1. Default compact mode omits resolve_goto_urls and raw
    const compact = await quoteAndRedeem(route, serpSpec, { keyword: 'bitcoin l402' });
    assert.equal('resolve_goto_urls' in seenBodies[0][0], false, 'resolve_goto_urls must be omitted by default');
    assert.equal('raw' in seenBodies[0][0], false, 'raw must never be forwarded in DataForSEO POST body');
    assert.equal(compact.data.items.length, 3, 'non-plain-object items must be ignored in compact projection');
    assert.deepEqual(compact.data.items[0], {
      rank_group: 1,
      rank_absolute: 1,
      type: 'organic',
      title: '402index',
      url: 'https://402index.io',
      domain: '402index.io',
      breadcrumb: 'https://402index.io',
      description: 'Directory of paid APIs',
      ai_overview_text: null
    });
    assert.equal(compact.data.items[1].ai_overview_text, 'Direct markdown overview');
    assert.equal(compact.data.items[2].ai_overview_text, 'Part 1 markdown\n\nPart 2 text');

    // 2. Explicit resolve_goto_urls: false shares cache with omitted default (no extra upstream fetch)
    const explicitFalse = await quoteAndRedeem(route, serpSpec, {
      keyword: 'bitcoin l402',
      resolve_goto_urls: false
    });
    assert.equal(seenBodies.length, 1, 'explicit resolve_goto_urls: false must share cache with default omitted');
    assert.equal(explicitFalse.res.headers.get('x-402index-cache'), 'HIT');

    // 3. Explicit resolve_goto_urls: true bypasses default cache and sends resolve_goto_urls: true upstream
    const optIn = await quoteAndRedeem(route, serpSpec, {
      keyword: 'bitcoin l402',
      resolve_goto_urls: true
    });
    assert.equal(seenBodies.length, 2, 'resolve_goto_urls: true must use a separate cache entry from default/false');
    assert.equal(optIn.res.headers.get('x-402index-cache'), 'MISS');
    assert.equal(seenBodies[1][0].resolve_goto_urls, true);
    assert.equal('raw' in seenBodies[1][0], false);

    // 4. Opt-in raw: true returns raw items and does not collide with compact cache
    const rawOut = await quoteAndRedeem(route, serpSpec, { keyword: 'bitcoin l402', raw: true });
    assert.equal(seenBodies.length, 3, 'raw: true must not return compact cached entry');
    assert.equal('resolve_goto_urls' in seenBodies[2][0], false);
    assert.equal('raw' in seenBodies[2][0], false);
    assert.deepEqual(rawOut.data.items[0].rectangle, { x: 0, y: 0, width: 800, height: 120 });
    assert.equal(rawOut.data.items[0].extended_snippet, 'extra bloat');
  });

  test('dataforseo-serp locally unwraps valid Google redirect URLs at 0ms and safely preserves unsafe/opaque/malformed URLs and raw: true items', async () => {
    const reg = createVendorRegistry();
    registerPaidGreenWrappers(reg, {
      vendorKeys: { VENDOR_KEY_DATAFORSEO: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_DATAFORSEO }
    });
    const serpSpec = reg.get('dataforseo-serp');

    const testItems = [
      // 0: standard google.com/url?q=
      {
        rank_group: 1,
        rank_absolute: 1,
        type: 'organic',
        title: 'Standard q',
        url: 'https://www.google.com/url?q=https%3A%2F%2Fexample.com%2Farticle',
        domain: 'www.google.com'
      },
      // 1: empty q= falling back to url= with :8443 port (domain must strip port)
      {
        rank_group: 2,
        rank_absolute: 2,
        type: 'organic',
        title: 'Fallback url with port',
        url: 'https://www.google.com/url?sa=t&rct=j&q=&esrc=s&url=https%3A%2F%2Fexample.org%3A8443%2Fdocs',
        domain: 'www.google.com'
      },
      // 2: regional Google ccTLD
      {
        rank_group: 3,
        rank_absolute: 3,
        type: 'organic',
        title: 'Regional UK',
        url: 'https://www.google.co.uk/url?q=https%3A%2F%2Fbbc.co.uk%2Fnews',
        domain: 'www.google.co.uk'
      },
      // 3: mobile regional Google host
      {
        rank_group: 4,
        rank_absolute: 4,
        type: 'organic',
        title: 'Mobile DE',
        url: 'https://m.google.de/url?url=https%3A%2F%2Fheise.de%2Ftech',
        domain: 'm.google.de'
      },
      // 4: /goto with explicit url query param
      {
        rank_group: 5,
        rank_absolute: 5,
        type: 'organic',
        title: 'Goto with query param',
        url: 'https://google.com/goto?url=https%3A%2F%2Fgoto.example.net%2Fpage',
        domain: 'google.com'
      },
      // 5: double-wrapped Google /url redirect (<=2 hops)
      {
        rank_group: 6,
        rank_absolute: 6,
        type: 'organic',
        title: 'Double wrapped',
        url: 'https://www.google.com/url?q=https%3A%2F%2Fm.google.de%2Furl%3Furl%3Dhttps%253A%252F%252Ffinal.example.net%252Fdeep',
        domain: 'www.google.com'
      },
      // 6: spoofed host (evilgoogle.com) -> untouched
      {
        rank_group: 7,
        rank_absolute: 7,
        type: 'organic',
        title: 'Spoofed host',
        url: 'https://evilgoogle.com/url?q=https://target.test',
        domain: 'evilgoogle.com'
      },
      // 7: opaque /goto/<token> -> untouched
      {
        rank_group: 8,
        rank_absolute: 8,
        type: 'organic',
        title: 'Opaque goto',
        url: 'https://www.google.com/goto/opaque-token',
        domain: 'www.google.com'
      },
      // 8: javascript: target -> untouched
      {
        rank_group: 9,
        rank_absolute: 9,
        type: 'organic',
        title: 'Javascript target',
        url: 'https://www.google.com/url?q=javascript%3Aalert(1)',
        domain: 'www.google.com'
      },
      // 9: data: target -> untouched
      {
        rank_group: 10,
        rank_absolute: 10,
        type: 'organic',
        title: 'Data target',
        url: 'https://www.google.com/url?q=data%3Atext%2Fhtml%2Chi',
        domain: 'www.google.com'
      },
      // 10: file: target -> untouched
      {
        rank_group: 11,
        rank_absolute: 11,
        type: 'organic',
        title: 'File target',
        url: 'https://www.google.com/url?q=file%3A%2F%2F%2Fetc%2Fpasswd',
        domain: 'www.google.com'
      },
      // 11: userinfo target -> untouched
      {
        rank_group: 12,
        rank_absolute: 12,
        type: 'organic',
        title: 'Userinfo target',
        url: 'https://www.google.com/url?q=https%3A%2F%2Fuser%3Apass%40example.com',
        domain: 'www.google.com'
      },
      // 12: relative target -> untouched
      {
        rank_group: 13,
        rank_absolute: 13,
        type: 'organic',
        title: 'Relative target',
        url: 'https://www.google.com/url?q=%2Fsearch%3Fq%3Dfoo',
        domain: 'www.google.com'
      },
      // 13: control char in outer URL -> untouched
      {
        rank_group: 14,
        rank_absolute: 14,
        type: 'organic',
        title: 'Outer control char',
        url: 'https://www.google.com/url?q=https%3A%2F%2Fexample.com\n',
        domain: 'www.google.com'
      },
      // 14: control char in target URL (trailing and interior) -> untouched
      {
        rank_group: 15,
        rank_absolute: 15,
        type: 'organic',
        title: 'Target control char trailing',
        url: 'https://www.google.com/url?q=https%3A%2F%2Fexample.com%2F%0a',
        domain: 'www.google.com'
      },
      {
        rank_group: 16,
        rank_absolute: 16,
        type: 'organic',
        title: 'Target control char interior',
        url: 'https://www.google.com/url?q=https%3A%2F%2Fexample.com%2Ffoo%0abar',
        domain: 'www.google.com'
      },
      // 16: malformed outer URL -> untouched without throwing
      {
        rank_group: 17,
        rank_absolute: 17,
        type: 'organic',
        title: 'Malformed outer',
        url: 'not a url',
        domain: 'orig.domain'
      }
    ];

    const route = createSaasResellerRoute({
      registry: reg,
      vendorKeys: { VENDOR_KEY_DATAFORSEO: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_DATAFORSEO },
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            status_code: 20000,
            status_message: 'Ok.',
            tasks: [
              {
                status_code: 20000,
                status_message: 'Ok.',
                result: [{ keyword: 'unwrap test', se_results_count: 16, items: testItems }]
              }
            ]
          }),
          { status: 200 }
        ),
      resolveDns: PUBLIC_DNS
    });

    const compact = await quoteAndRedeem(route, serpSpec, { keyword: 'unwrap test', depth: 20 });
    const items = compact.data.items;
    assert.equal(items.length, testItems.length);

    assert.equal(items[0].url, 'https://example.com/article');
    assert.equal(items[0].domain, 'example.com');

    assert.equal(items[1].url, 'https://example.org:8443/docs');
    assert.equal(items[1].domain, 'example.org');

    assert.equal(items[2].url, 'https://bbc.co.uk/news');
    assert.equal(items[2].domain, 'bbc.co.uk');

    assert.equal(items[3].url, 'https://heise.de/tech');
    assert.equal(items[3].domain, 'heise.de');

    assert.equal(items[4].url, 'https://goto.example.net/page');
    assert.equal(items[4].domain, 'goto.example.net');

    assert.equal(items[5].url, 'https://final.example.net/deep');
    assert.equal(items[5].domain, 'final.example.net');

    // All rejected/unsafe/malformed cases preserve original url and domain untouched
    for (let i = 6; i < testItems.length; i += 1) {
      assert.equal(items[i].url, testItems[i].url, `item[${i}] (${testItems[i].title}) url must remain untouched`);
      assert.equal(items[i].domain, testItems[i].domain, `item[${i}] (${testItems[i].title}) domain must remain untouched`);
    }

    // raw: true leaves wrapped URLs completely unmodified
    const rawOut = await quoteAndRedeem(route, serpSpec, { keyword: 'unwrap test', depth: 20, raw: true });
    assert.equal(rawOut.data.items[0].url, testItems[0].url);
    assert.equal(rawOut.data.items[0].domain, 'www.google.com');
  });

  test('x-search-recent and x-post-lookup enforce PAYG repricing, max_results=10 cap, author_id expansion, Map-safe enrichment, and canonical url on 64-bit snowflakes', async () => {
    const reg = createVendorRegistry();
    registerPaidGreenWrappers(reg, {
      vendorKeys: { VENDOR_KEY_X_READ: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_X_READ }
    });

    const searchSpec = reg.get('x-search-recent');
    const postSpec = reg.get('x-post-lookup');
    const userSpec = reg.get('x-user-lookup');
    assert.equal(searchSpec.priceUsd, 0.18);
    assert.equal(searchSpec.cogsUsd, 0.15);
    assert.equal(postSpec.priceUsd, 0.02);
    assert.equal(postSpec.cogsUsd, 0.015);

    const seenUrls = [];
    let responseMode = 'full';
    const route = createSaasResellerRoute({
      registry: reg,
      vendorKeys: { VENDOR_KEY_X_READ: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_X_READ },
      fetchImpl: async (url) => {
        const u = String(url);
        seenUrls.push(u);
        if (u.includes('/2/tweets/search/recent')) {
          if (responseMode === 'edge') {
            return new Response(
              JSON.stringify({
                data: [
                  { id: '1', text: 'no author' },
                  { id: '2', text: 'proto author', author_id: '__proto__' },
                  { id: '3', text: 'ctor author', author_id: 'constructor' },
                  null,
                  42
                ],
                includes: {
                  users: [
                    { id: '__proto__', username: 'evil_proto', name: 'Evil' },
                    { id: 'constructor', username: 'evil_ctor', name: 'Evil2' },
                    { id: '999', username: 'gooduser', name: 'Good User', verified: false, public_metrics: { followers_count: 10 } }
                  ]
                },
                meta: { result_count: 3 }
              }),
              { status: 200 }
            );
          }
          if (responseMode === 'no-includes') {
            return new Response(
              JSON.stringify({
                data: [{ id: '10', text: 'orphan tweet', author_id: '777' }]
              }),
              { status: 200 }
            );
          }
          if (responseMode === 'url-edge') {
            return new Response(
              JSON.stringify({
                data: [
                  {
                    id: '2139250708939788543',
                    text: 'snowflake with valid handle',
                    author_id: '42',
                    url: 'https://evil.example/spoofed'
                  },
                  {
                    id: '2139250708939788544',
                    text: 'snowflake with invalid handle',
                    author_id: '77'
                  },
                  {
                    id: '',
                    text: 'empty id with valid author',
                    author_id: '42',
                    url: 'https://evil.example/empty-id'
                  },
                  {
                    id: '../admin',
                    text: 'traversal id with valid author',
                    author_id: '42',
                    url: 'https://evil.example/traversal-id'
                  },
                  {
                    id: 12345,
                    text: 'numeric id with valid author',
                    author_id: '42',
                    url: 'https://evil.example/numeric-id'
                  },
                  {
                    text: 'missing id with valid author',
                    author_id: '42',
                    url: 'https://evil.example/missing-id'
                  }
                ],
                includes: {
                  users: [
                    { id: '42', username: 'satoshi', name: 'Satoshi Nakamoto' },
                    { id: '77', username: 'bad/handle', name: 'Bad Handle' }
                  ]
                },
                meta: { result_count: 6 }
              }),
              { status: 200 }
            );
          }
          return new Response(
            JSON.stringify({
              data: [
                { id: '2139250708939788543', text: 'hello bitcoin', author_id: '42' },
                { id: '2139250708939788549', text: 'unknown author', author_id: '99999' }
              ],
              includes: {
                users: [
                  {
                    id: '42',
                    username: 'satoshi',
                    name: 'Satoshi Nakamoto',
                    verified: true,
                    public_metrics: { followers_count: 1000 },
                    extra_field_ignored: 'bloat'
                  }
                ]
              },
              meta: { result_count: 2 }
            }),
            { status: 200 }
          );
        }
        if (u.includes('/2/tweets/2139250708939788543')) {
          return new Response(
            JSON.stringify({
              data: { id: '2139250708939788543', text: 'single post', author_id: '42' },
              includes: {
                users: [
                  {
                    id: '42',
                    username: 'satoshi',
                    name: 'Satoshi Nakamoto',
                    verified: true,
                    public_metrics: { followers_count: 1000 }
                  }
                ]
              }
            }),
            { status: 200 }
          );
        }
        return new Response('unexpected', { status: 500 });
      },
      resolveDns: PUBLIC_DNS
    });

    // Reject max_results: 11, >20-digit tweet_id, and >15-char username (input validation regexes unchanged)
    await assert.rejects(
      () =>
        route.quote(
          makeCandidate(searchSpec),
          { url: searchSpec.upstreamBaseUrl, method: 'GET', params: { query: 'btc', max_results: 11 } },
          {}
        ),
      (err) => err.code === 'VALIDATION_ERROR'
    );
    await assert.rejects(
      () =>
        route.quote(
          makeCandidate(postSpec),
          { url: postSpec.upstreamBaseUrl, method: 'GET', params: { tweet_id: '123456789012345678901' } },
          {}
        ),
      (err) => err.code === 'VALIDATION_ERROR'
    );
    await assert.rejects(
      () =>
        route.quote(
          makeCandidate(userSpec),
          { url: userSpec.upstreamBaseUrl, method: 'GET', params: { username: 'abcdefghijklmnop' } },
          {}
        ),
      (err) => err.code === 'VALIDATION_ERROR'
    );

    // 1. x-search-recent full enrichment + canonical url preserving exact 64-bit snowflake digits
    const sOut = await quoteAndRedeem(route, searchSpec, { query: 'btc', max_results: 10 });
    const sUrl = new URL(seenUrls[0]);
    assert.equal(sUrl.searchParams.get('expansions'), 'author_id');
    assert.equal(sUrl.searchParams.get('user.fields'), 'username,name,verified,public_metrics');
    assert.equal(sOut.data.data[0].id, '2139250708939788543');
    assert.equal(sOut.data.data[0].author_id, '42');
    assert.equal(sOut.data.data[0].author_username, 'satoshi');
    assert.equal(sOut.data.data[0].author_name, 'Satoshi Nakamoto');
    assert.equal(sOut.data.data[0].url, 'https://x.com/satoshi/status/2139250708939788543');
    assert.equal(sOut.data.data[1].id, '2139250708939788549');
    assert.equal(sOut.data.data[1].author_id, '99999');
    assert.equal(sOut.data.data[1].author_username, null);
    assert.equal(sOut.data.data[1].author_name, null);
    assert.equal(sOut.data.data[1].url, 'https://x.com/i/status/2139250708939788549');
    assert.deepEqual(sOut.data.users['42'], {
      id: '42',
      username: 'satoshi',
      name: 'Satoshi Nakamoto',
      verified: true,
      public_metrics: { followers_count: 1000 }
    });

    // 2. x-post-lookup full enrichment + canonical url
    const pOut = await quoteAndRedeem(route, postSpec, { tweet_id: '2139250708939788543' });
    const pUrl = new URL(seenUrls[1]);
    assert.equal(pUrl.searchParams.get('expansions'), 'author_id');
    assert.equal(pUrl.searchParams.get('user.fields'), 'username,name,verified,public_metrics');
    assert.equal(pOut.data.data.id, '2139250708939788543');
    assert.equal(pOut.data.data.author_id, '42');
    assert.equal(pOut.data.data.author_username, 'satoshi');
    assert.equal(pOut.data.data.author_name, 'Satoshi Nakamoto');
    assert.equal(pOut.data.data.url, 'https://x.com/satoshi/status/2139250708939788543');
    assert.equal(pOut.data.users['42'].username, 'satoshi');

    // 3. Edge cases: missing includes, missing author_id, non-object items, __proto__/constructor resistance
    responseMode = 'no-includes';
    const noIncOut = await quoteAndRedeem(route, searchSpec, { query: 'orphan' });
    assert.equal(noIncOut.data.data[0].author_username, null);
    assert.equal(noIncOut.data.data[0].author_name, null);
    assert.equal(noIncOut.data.data[0].url, 'https://x.com/i/status/10');
    assert.deepEqual(noIncOut.data.users, {});

    responseMode = 'edge';
    const edgeOut = await quoteAndRedeem(route, searchSpec, { query: 'proto-test' });
    assert.equal(edgeOut.data.data.length, 3);
    for (const tw of edgeOut.data.data) {
      assert.equal(tw.author_username, null);
      assert.equal(tw.author_name, null);
      assert.equal(tw.url, `https://x.com/i/status/${tw.id}`);
    }
    assert.deepEqual(Object.keys(edgeOut.data.users), ['999']);

    // 4. URL edge cases: invalid username fallback, invalid/missing/non-string tweet.id -> null & overwrites upstream url
    responseMode = 'url-edge';
    const urlEdgeOut = await quoteAndRedeem(route, searchSpec, { query: 'url-edge' });
    assert.equal(urlEdgeOut.data.data[0].url, 'https://x.com/satoshi/status/2139250708939788543');
    assert.equal(urlEdgeOut.data.data[1].url, 'https://x.com/i/status/2139250708939788544');
    assert.equal(urlEdgeOut.data.data[2].url, null);
    assert.equal(urlEdgeOut.data.data[3].url, null);
    assert.equal(urlEdgeOut.data.data[4].url, null);
    assert.equal(urlEdgeOut.data.data[5].url, null);
    assert.equal(urlEdgeOut.data.data[2].author_username, 'satoshi');
    assert.equal(urlEdgeOut.data.data[3].author_username, 'satoshi');
  });
});

// =========================================================================
// 9. Issue #694: Local bounded parallel resolution of opaque Google /goto SERP redirects
// =========================================================================

describe('9. Issue #694: safeFetch returnRedirectResponse, postParseRedirects validation, and dataforseo-serp /goto resolution', () => {
  function makeDataForSeoSerpPayload(items, keyword = 'bitcoin') {
    return {
      status_code: 20000,
      status_message: 'Ok.',
      tasks: [
        {
          status_code: 20000,
          status_message: 'Ok.',
          result: [{ keyword, se_results_count: items.length, items }]
        }
      ]
    };
  }

  function makeOrganicItem(rank, url, domain = 'google.com', title = `Result ${rank}`) {
    return {
      rank_group: rank,
      rank_absolute: rank,
      type: 'organic',
      title,
      url,
      domain,
      breadcrumb: domain,
      description: `Snippet ${rank}`
    };
  }

  test('safeFetch returnRedirectResponse returns body-cancelled 3xx when maxRedirects === 0/omitted, rejects non-zero maxRedirects, and keeps default fail-closed', async () => {
    let cancelCount = 0;
    let pullCount = 0;
    const makeRedirectRes = (location = 'https://target.example.org/landing') => {
      const stream = new ReadableStream(
        {
          pull(controller) {
            pullCount += 1;
            controller.enqueue(new TextEncoder().encode('should-not-buffer'));
            controller.close();
          },
          cancel() {
            cancelCount += 1;
          }
        },
        { highWaterMark: 0 }
      );
      return new Response(stream, { status: 302, headers: { location } });
    };

    // 1. returnRedirectResponse: true with explicit maxRedirects: 0 returns 302 + headers and cancels body
    const resExplicit = await safeFetch('https://www.google.com/goto?url=CAESabc', {
      baseUrl: 'https://www.google.com',
      method: 'GET',
      maxRedirects: 0,
      returnRedirectResponse: true,
      skipBody: true,
      resolveDns: PUBLIC_DNS,
      fetchImpl: async () => makeRedirectRes('https://example.org/resolved-1')
    });
    assert.equal(resExplicit.status, 302);
    assert.equal(resExplicit.ok, false);
    assert.equal(resExplicit.headers.get('location'), 'https://example.org/resolved-1');
    assert.equal(resExplicit.url, 'https://www.google.com/goto?url=CAESabc');
    assert.equal(resExplicit.bodyText, '');
    assert.equal(resExplicit.byteLength, 0);
    assert.equal(cancelCount, 1);

    // 2. returnRedirectResponse: true with omitted maxRedirects also returns 302 + headers and cancels body
    const resOmitted = await safeFetch('https://www.google.com/goto?url=CAESdef', {
      baseUrl: 'https://www.google.com',
      method: 'GET',
      returnRedirectResponse: true,
      resolveDns: PUBLIC_DNS,
      fetchImpl: async () => makeRedirectRes('https://example.org/resolved-2')
    });
    assert.equal(resOmitted.status, 302);
    assert.equal(resOmitted.ok, false);
    assert.equal(resOmitted.headers.get('location'), 'https://example.org/resolved-2');
    assert.equal(resOmitted.bodyText, '');
    assert.equal(resOmitted.byteLength, 0);
    assert.equal(cancelCount, 2);
    assert.equal(pullCount, 0, '3xx body stream must be cancelled without reading');

    // 3. returnRedirectResponse: true with maxRedirects: 1 throws VALIDATION_ERROR (even when allowPrivateBaseUrl: true)
    let calledOnInvalid = false;
    await assert.rejects(
      () =>
        safeFetch('https://www.google.com/goto?url=CAESabc', {
          baseUrl: 'https://www.google.com',
          maxRedirects: 1,
          returnRedirectResponse: true,
          resolveDns: PUBLIC_DNS,
          fetchImpl: async () => {
            calledOnInvalid = true;
            return makeRedirectRes();
          }
        }),
      (err) => err.code === 'VALIDATION_ERROR'
    );
    await assert.rejects(
      () =>
        safeFetch('http://internal.railway.internal/goto?url=CAESabc', {
          baseUrl: 'http://internal.railway.internal',
          allowPrivateBaseUrl: true,
          maxRedirects: 1,
          returnRedirectResponse: true,
          resolveDns: async () => [{ address: '10.0.0.5', family: 4 }],
          fetchImpl: async () => {
            calledOnInvalid = true;
            return makeRedirectRes();
          }
        }),
      (err) => err.code === 'VALIDATION_ERROR'
    );
    assert.equal(calledOnInvalid, false);

    // 4. Default (returnRedirectResponse omitted / false) remains strictly fail-closed with SSRF_BLOCKED
    await assert.rejects(
      () =>
        safeFetch('https://www.google.com/goto?url=CAESabc', {
          baseUrl: 'https://www.google.com',
          maxRedirects: 0,
          resolveDns: PUBLIC_DNS,
          fetchImpl: async () => makeRedirectRes()
        }),
      (err) => err.code === 'SSRF_BLOCKED'
    );
    await assert.rejects(
      () =>
        safeFetch('https://www.google.com/goto?url=CAESabc', {
          baseUrl: 'https://www.google.com',
          maxRedirects: 0,
          returnRedirectResponse: false,
          resolveDns: PUBLIC_DNS,
          fetchImpl: async () => makeRedirectRes()
        }),
      (err) => err.code === 'SSRF_BLOCKED'
    );
  });

  test('validateWrapperSpec locks down postParseRedirects configs and keeps postParseRedirects.allowedBaseUrls isolated from primary origins', async () => {
    const validHook = () => ({
      allowedBaseUrls: ['https://www.google.com'],
      rateLimit: { requestsPerSecond: 10, burst: 10, maxConcurrency: 5 },
      maxUrls: 20,
      maxConcurrency: 5,
      perRequestTimeoutMs: 2_000,
      totalBudgetMs: 6_000,
      degradedCacheTtlMs: 60_000,
      shouldRun: () => true,
      extractRequests: () => [],
      shouldShortCircuit: () => false,
      applyResults: (primary) => ({ result: primary, degraded: false })
    });

    const baseSpec = (slug, postParseRedirects) => ({
      slug,
      name: `Test ${slug}`,
      capability: 'web-seo-audit',
      upstreamBaseUrl: 'https://api.example.org',
      httpMethod: 'GET',
      paramsSchema: z.object({}).strict(),
      inputSchema: { type: 'object', additionalProperties: false, properties: {} },
      priceUsd: 0.01,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      rateLimit: { requestsPerSecond: 5, burst: 5 },
      buildRequest: () => ({ url: 'https://api.example.org/items' }),
      parseResponse: (_res, text) => JSON.parse(text),
      postParseRedirects
    });

    const invalidCases = [
      ['non-object null', null],
      ['non-object array', []],
      ['empty allowedBaseUrls', { ...validHook(), allowedBaseUrls: [] }],
      ['http allowedBaseUrls', { ...validHook(), allowedBaseUrls: ['http://www.google.com'] }],
      ['private IP allowedBaseUrls', { ...validHook(), allowedBaseUrls: ['https://127.0.0.1'] }],
      ['allowPrivateBaseUrl: true', { ...validHook(), allowPrivateBaseUrl: true }],
      ['maxRedirects: 1', { ...validHook(), maxRedirects: 1 }],
      ['allowCrossOriginRedirects: true', { ...validHook(), allowCrossOriginRedirects: true }],
      ['maxUrls: 0', { ...validHook(), maxUrls: 0 }],
      ['maxUrls: 21', { ...validHook(), maxUrls: 21 }],
      ['maxUrls float', { ...validHook(), maxUrls: 2.5 }],
      ['maxConcurrency: 0', { ...validHook(), maxConcurrency: 0 }],
      ['maxConcurrency: 6', { ...validHook(), maxConcurrency: 6 }],
      ['perRequestTimeoutMs: 0', { ...validHook(), perRequestTimeoutMs: 0 }],
      ['perRequestTimeoutMs: 2001', { ...validHook(), perRequestTimeoutMs: 2_001 }],
      ['totalBudgetMs: 0', { ...validHook(), totalBudgetMs: 0 }],
      ['totalBudgetMs: 6001', { ...validHook(), totalBudgetMs: 6_001 }],
      ['degradedCacheTtlMs: -1', { ...validHook(), degradedCacheTtlMs: -1 }],
      ['missing rateLimit.maxConcurrency', { ...validHook(), rateLimit: { requestsPerSecond: 10, burst: 10 } }],
      ['invalid rateLimit.maxConcurrency: 0', { ...validHook(), rateLimit: { requestsPerSecond: 10, maxConcurrency: 0 } }],
      ['non-function shouldShortCircuit', { ...validHook(), shouldShortCircuit: true }],
      ['missing shouldRun', { ...validHook(), shouldRun: undefined }],
      ['missing extractRequests', { ...validHook(), extractRequests: undefined }],
      ['missing applyResults', { ...validHook(), applyResults: undefined }]
    ];

    for (const [label, hook] of invalidCases) {
      const reg = createVendorRegistry();
      assert.throws(
        () => reg.register(baseSpec('bad-hook', hook)),
        (err) => err.code === 'VALIDATION_ERROR' || err.code === 'SSRF_BLOCKED',
        `Expected registration to reject ${label}`
      );
    }

    // Valid config registers cleanly, and postParseRedirects.allowedBaseUrls MUST NOT be accepted as primary origin
    const reg = createVendorRegistry();
    reg.register({
      ...baseSpec('good-hook-isolation', validHook()),
      buildRequest: () => ({ url: 'https://www.google.com/goto?url=CAESescape' })
    });
    const spec = reg.get('good-hook-isolation');
    const route = createSaasResellerRoute({
      registry: reg,
      resolveDns: PUBLIC_DNS,
      fetchImpl: async () => new Response('{}', { status: 200 })
    });

    await assert.rejects(
      () =>
        route.quote(
          makeCandidate(spec),
          { url: spec.upstreamBaseUrl, method: 'GET', params: {} },
          {}
        ),
      (err) => err.code === 'SSRF_BLOCKED',
      'quote() must reject postParseRedirects.allowedBaseUrls as a primary origin'
    );

    await assert.rejects(
      () =>
        route.redeem(
          {
            redeem_url: 'https://www.google.com/goto?url=CAESescape',
            http_method: 'GET',
            body: null,
            credential: spec.slug,
            headers: null,
            wrapper_params: {},
            params: {}
          },
          { proof: `reseller:${spec.slug}:${'0'.repeat(64)}` },
          { timeoutMs: 10_000 }
        ),
      (err) => err.code === 'SSRF_BLOCKED',
      'redeem() must reject postParseRedirects.allowedBaseUrls as a primary origin'
    );
  });

  test('dataforseo-serp resolves opaque /goto URLs, unwraps nested /url Location, deduplicates variants, enforces concurrency <= 5, and skips on raw/resolve_goto_urls', async () => {
    const reg = createVendorRegistry();
    registerPaidGreenWrappers(reg, {
      vendorKeys: { VENDOR_KEY_DATAFORSEO: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_DATAFORSEO }
    });
    const serpSpec = reg.get('dataforseo-serp');

    const gotoCalls = [];
    let inFlightGoto = 0;
    let peakInFlightGoto = 0;

    // 10 items: #1 & #2 & #3 are host/scheme/fragment variants of CAES_ONE; #4 resolves via nested /url; #5..#10 are 6 more unique tokens (8 unique total > 5 concurrency)
    const serpItems = [
      makeOrganicItem(1, 'https://google.com/goto?url=CAES_ONE&gsessionid=abc#frag1', 'google.com'),
      makeOrganicItem(2, 'http://m.google.co.uk/goto?url=CAES_ONE&gsessionid=abc#frag2', 'm.google.co.uk'),
      makeOrganicItem(3, 'https://www.google.com/goto?url=CAES_ONE&gsessionid=abc', 'www.google.com'),
      makeOrganicItem(4, 'https://google.com/goto?url=CAES_NESTED&gsessionid=xyz', 'google.com'),
      ...Array.from({ length: 6 }, (_, i) =>
        makeOrganicItem(5 + i, `https://google.com/goto?url=CAES_BATCH_${i}&gsessionid=b${i}`, 'google.com')
      )
    ];

    const route = createSaasResellerRoute({
      registry: reg,
      vendorKeys: { VENDOR_KEY_DATAFORSEO: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_DATAFORSEO },
      resolveDns: PUBLIC_DNS,
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        if (u.startsWith('https://api.dataforseo.com/')) {
          return new Response(JSON.stringify(makeDataForSeoSerpPayload(serpItems)), { status: 200 });
        }
        if (u.startsWith('https://www.google.com/goto?')) {
          inFlightGoto += 1;
          peakInFlightGoto = Math.max(peakInFlightGoto, inFlightGoto);
          gotoCalls.push({ url: u, method: init.method, redirect: init.redirect, headers: init.headers });
          await new Promise((r) => setTimeout(r, 15));
          inFlightGoto -= 1;

          const parsed = new URL(u);
          const tok = parsed.searchParams.get('url');
          if (tok === 'CAES_ONE') {
            return new Response(null, {
              status: 302,
              headers: { location: 'https://docs.example.org/bitcoin-guide' }
            });
          }
          if (tok === 'CAES_NESTED') {
            return new Response(null, {
              status: 302,
              headers: {
                location: 'https://www.google.com/url?q=https%3A%2F%2Ffinal.example.org%2Fpage'
              }
            });
          }
          return new Response(null, {
            status: 302,
            headers: { location: `https://site-${tok.toLowerCase()}.example.org/path` }
          });
        }
        return new Response('unexpected', { status: 500 });
      }
    });

    const out = await quoteAndRedeem(route, serpSpec, { keyword: 'bitcoin' });
    // 8 unique normalized URLs (3 variants of CAES_ONE deduped to 1)
    assert.equal(gotoCalls.length, 8);
    assert.ok(peakInFlightGoto >= 2 && peakInFlightGoto <= 5, `Expected peak concurrency in [2, 5], got ${peakInFlightGoto}`);
    assert.equal(
      gotoCalls[0].url,
      'https://www.google.com/goto?url=CAES_ONE&gsessionid=abc',
      'Must normalize to https://www.google.com/goto and strip #fragment'
    );
    for (const call of gotoCalls) {
      assert.equal(call.method, 'GET');
      assert.equal(call.redirect, 'manual');
      assert.equal(call.headers?.['User-Agent'], '402index-router/1.0');
      assert.equal(call.headers?.Authorization, undefined);
      assert.equal(call.headers?.authorization, undefined);
    }

    // All 3 deduped items resolved
    for (const idx of [0, 1, 2]) {
      assert.equal(out.data.items[idx].url, 'https://docs.example.org/bitcoin-guide');
      assert.equal(out.data.items[idx].domain, 'docs.example.org');
    }
    // Nested /url Location unwrapped
    assert.equal(out.data.items[3].url, 'https://final.example.org/page');
    assert.equal(out.data.items[3].domain, 'final.example.org');
    // Batch items resolved
    assert.equal(out.data.items[4].url, 'https://site-caes_batch_0.example.org/path');
    assert.equal(out.data.items[4].domain, 'site-caes_batch_0.example.org');

    // raw: true makes 0 local /goto fetches
    const callsBeforeRaw = gotoCalls.length;
    const rawOut = await quoteAndRedeem(route, serpSpec, { keyword: 'bitcoin', raw: true });
    assert.equal(gotoCalls.length, callsBeforeRaw, 'raw: true must make 0 local /goto fetches');
    assert.equal(rawOut.data.items[0].url, serpItems[0].url);

    // resolve_goto_urls: true makes 0 local /goto fetches
    const callsBeforeOptIn = gotoCalls.length;
    const optInOut = await quoteAndRedeem(route, serpSpec, { keyword: 'bitcoin', resolve_goto_urls: true });
    assert.equal(gotoCalls.length, callsBeforeOptIn, 'resolve_goto_urls: true must make 0 local /goto fetches');
    assert.equal(optInOut.data.items[0].url, serpItems[0].url);
  });

  test('dataforseo-serp rejects unsafe/malformed /goto candidates with 0 outbound fetches and fails open on unsafe Location headers', async () => {
    const reg = createVendorRegistry();
    registerPaidGreenWrappers(reg, {
      vendorKeys: { VENDOR_KEY_DATAFORSEO: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_DATAFORSEO }
    });
    const serpSpec = reg.get('dataforseo-serp');

    const unsafeCandidates = [
      makeOrganicItem(1, 'https://www.google.com/goto?url=javascript:alert(1)'),
      makeOrganicItem(2, 'https://www.google.com/goto?url=https://user:pass@example.org'),
      makeOrganicItem(3, 'https://www.google.com/goto?url=CAES1\n'),
      makeOrganicItem(4, 'https://www.google.com/goto?url=CAES1%0a'),
      makeOrganicItem(5, 'https://www.google.com:8443/goto?url=CAES1'),
      makeOrganicItem(6, `https://www.google.com/goto?url=CAES1&pad=${'a'.repeat(4100)}`),
      makeOrganicItem(7, 'https://evil.example.com/goto?url=CAES1', 'evil.example.com'),
      makeOrganicItem(8, 'https://www.google.com/goto/nested?url=CAES1'),
      makeOrganicItem(9, 'https://user:pass@www.google.com/goto?url=CAES1'),
      makeOrganicItem(10, 'https://www.google.com/goto?url=')
    ];

    let gotoFetchCount = 0;
    const routeUnsafeCandidates = createSaasResellerRoute({
      registry: reg,
      vendorKeys: { VENDOR_KEY_DATAFORSEO: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_DATAFORSEO },
      resolveDns: PUBLIC_DNS,
      fetchImpl: async (url) => {
        if (String(url).startsWith('https://api.dataforseo.com/')) {
          return new Response(JSON.stringify(makeDataForSeoSerpPayload(unsafeCandidates, 'unsafe-candidates')), {
            status: 200
          });
        }
        gotoFetchCount += 1;
        return new Response(null, { status: 302, headers: { location: 'https://should-not-run.example/' } });
      }
    });

    const out1 = await quoteAndRedeem(routeUnsafeCandidates, serpSpec, { keyword: 'unsafe-candidates' });
    assert.equal(gotoFetchCount, 0, 'Unsafe/malformed candidate /goto URLs must trigger 0 outbound fetches');
    for (let i = 0; i < unsafeCandidates.length; i += 1) {
      assert.equal(out1.data.items[i].url, unsafeCandidates[i].url);
      assert.equal(out1.data.items[i].domain, unsafeCandidates[i].domain);
    }

    // Now test unsafe Location headers returned by Google /goto (all must fail open & preserve original item)
    const unsafeLocations = [
      ['raw CRLF', 'https://example.org/crlf\r\nX-Injected: 1'],
      ['raw tab', '\thttps://example.org/tab'],
      ['relative path', '/relative/path'],
      ['javascript scheme', 'javascript:alert(1)'],
      ['userinfo', 'https://user:pass@example.org/secret'],
      ['metadata IP', 'http://169.254.169.254/latest/meta-data/'],
      ['loopback IP', 'http://127.0.0.1/admin'],
      ['nested /url metadata IP', 'https://www.google.com/url?q=http%3A%2F%2F169.254.169.254%2F'],
      ['consent interstitial', 'https://consent.google.com/m?continue=https://example.org'],
      ['accounts interstitial', 'https://accounts.google.com/ServiceLogin?continue=https://example.org'],
      ['sorry host', 'https://sorry.google.com/sorry/index?continue=https://example.org'],
      ['goto loop', 'https://www.google.com/goto?url=CAESloop'],
      ['un-unwrappable /url', 'https://www.google.com/url?foo=bar']
    ];

    // Keep sorry.google.com last since it triggers short-circuiting
    const orderedUnsafeLocations = [
      ...unsafeLocations.filter(([label]) => label !== 'sorry host'),
      unsafeLocations.find(([label]) => label === 'sorry host')
    ];
    const orderedLocItems = orderedUnsafeLocations.map(([label], i) =>
      makeOrganicItem(i + 1, `https://google.com/goto?url=CAES_LOC_${i}`, 'google.com', label)
    );

    let unsafeLocFetchCount = 0;
    const routeUnsafeLocs = createSaasResellerRoute({
      registry: reg,
      vendorKeys: { VENDOR_KEY_DATAFORSEO: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_DATAFORSEO },
      resolveDns: PUBLIC_DNS,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.startsWith('https://api.dataforseo.com/')) {
          return new Response(JSON.stringify(makeDataForSeoSerpPayload(orderedLocItems, 'unsafe-locs')), {
            status: 200
          });
        }
        unsafeLocFetchCount += 1;
        const tok = new URL(u).searchParams.get('url');
        const idx = Number(tok.replace('CAES_LOC_', ''));
        const rawLoc = orderedUnsafeLocations[idx][1];
        // Return lightweight Response-like object so raw \r\n / \t headers can be tested directly
        return {
          status: 302,
          ok: false,
          headers: {
            get(name) {
              return String(name).toLowerCase() === 'location' ? rawLoc : null;
            }
          },
          body: null
        };
      }
    });

    const out2 = await quoteAndRedeem(routeUnsafeLocs, serpSpec, { keyword: 'unsafe-locs' });
    assert.equal(unsafeLocFetchCount, orderedLocItems.length, 'All unsafe-Location candidates should be probed');
    for (let i = 0; i < orderedLocItems.length; i += 1) {
      assert.equal(
        out2.data.items[i].url,
        orderedLocItems[i].url,
        `Unsafe Location (${orderedUnsafeLocations[i][0]}) must preserve original URL`
      );
      assert.equal(out2.data.items[i].domain, 'google.com');
    }
  });

  test('postParseRedirects cancels non-3xx streaming bodies (skipBody: true), strips auth/wholesale/cookie/client headers, enforces maxUrls <= 20, and does not mutate on applyResults throw', async () => {
    let bodyCancelled = false;
    let bodyRead = false;
    const seenRedirectHeaders = [];
    let redirectFetchCount = 0;

    const reg = createVendorRegistry();
    reg.register({
      slug: 'custom-redirect-test',
      name: 'Custom Redirect Test',
      capability: 'web-seo-audit',
      upstreamBaseUrl: 'https://api.vendor.example',
      httpMethod: 'GET',
      paramsSchema: z.object({ mode: z.enum(['stream', 'truncate', 'throw']) }).strict(),
      inputSchema: { type: 'object', additionalProperties: false, properties: { mode: { type: 'string' } } },
      priceUsd: 0.02,
      cogsUsd: 0.01,
      resaleTier: 'commercial_wholesale',
      wholesaleAuth: { mode: 'header', envVar: 'VENDOR_KEY_CUSTOM_REDIR', headerName: 'X-Custom-Vendor-Key' },
      rateLimit: { requestsPerSecond: 10, burst: 10 },
      cacheTtlMs: 10 * 60_000,
      maxRedirects: 0,
      buildRequest: (params) => ({ url: `https://api.vendor.example/search?mode=${params.mode}` }),
      parseResponse: (_res, text) => JSON.parse(text),
      postParseRedirects: {
        allowedBaseUrls: ['https://www.google.com'],
        rateLimit: { bucketKey: 'custom-redir:google', requestsPerSecond: 50, burst: 50, maxConcurrency: 5 },
        maxUrls: 20,
        maxConcurrency: 5,
        perRequestTimeoutMs: 2_000,
        totalBudgetMs: 6_000,
        degradedCacheTtlMs: 60_000,
        shouldRun: () => true,
        extractRequests: (primary) =>
          primary.urls.map((url) => ({
            url,
            headers: {
              Authorization: 'Bearer leaked-token',
              'X-Custom-Vendor-Key': 'leaked-wholesale-key',
              Cookie: 'session=secret',
              'X-Forwarded-For': '1.2.3.4',
              'User-Agent': 'EvilClient/9.9',
              Accept: 'text/html'
            }
          })),
        applyResults: (primary, outcomes, params) => {
          if (params?.mode === 'throw') {
            throw new Error('applyResults exploded');
          }
          return {
            result: {
              ...primary,
              resolved: [...outcomes.entries()].map(([u, o]) => ({ u, loc: o.location }))
            },
            degraded: false
          };
        }
      }
    });

    const spec = reg.get('custom-redirect-test');
    let now = 1_000_000;
    const route = createSaasResellerRoute({
      registry: reg,
      vendorKeys: { VENDOR_KEY_CUSTOM_REDIR: 'test-custom-vendor-secret' },
      resolveDns: PUBLIC_DNS,
      nowMs: () => now,
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        if (u.startsWith('https://api.vendor.example/')) {
          const mode = new URL(u).searchParams.get('mode');
          if (mode === 'stream') {
            return new Response(JSON.stringify({ urls: ['https://www.google.com/goto?url=CAES_200'] }), { status: 200 });
          }
          if (mode === 'truncate') {
            const urls = Array.from({ length: 25 }, (_, i) => `https://www.google.com/goto?url=CAES_${i}`);
            return new Response(JSON.stringify({ urls }), { status: 200 });
          }
          return new Response(JSON.stringify({ urls: ['https://www.google.com/goto?url=CAES_THROW'], original: true }), {
            status: 200
          });
        }
        redirectFetchCount += 1;
        seenRedirectHeaders.push(init.headers ?? {});
        if (u.includes('CAES_200')) {
          const stream = new ReadableStream(
            {
              pull(controller) {
                bodyRead = true;
                controller.enqueue(new TextEncoder().encode('large html page'));
                controller.close();
              },
              cancel() {
                bodyCancelled = true;
              }
            },
            { highWaterMark: 0 }
          );
          return new Response(stream, { status: 200, headers: { 'content-type': 'text/html' } });
        }
        return new Response(null, { status: 302, headers: { location: 'https://ok.example.org/' } });
      }
    });

    // 1. Non-3xx 200 OK cancels streaming body without buffering + strips headers
    await quoteAndRedeem(route, spec, { mode: 'stream' });
    assert.equal(bodyCancelled, true, '200 OK streaming body must be cancelled via skipBody: true');
    assert.equal(bodyRead, false, '200 OK streaming body must not be buffered');
    const hdrs = seenRedirectHeaders[0];
    const lowerKeys = Object.keys(hdrs).map((k) => k.toLowerCase());
    assert.equal(lowerKeys.includes('authorization'), false);
    assert.equal(lowerKeys.includes('x-custom-vendor-key'), false);
    assert.equal(lowerKeys.includes('cookie'), false);
    assert.equal(lowerKeys.includes('x-forwarded-for'), false);
    assert.equal(hdrs['User-Agent'], '402index-router/1.0');

    // 2. Truncates 25 unique URLs to maxUrls === 20 and marks degraded TTL (expires after 60s)
    redirectFetchCount = 0;
    const truncOut = await quoteAndRedeem(route, spec, { mode: 'truncate' });
    assert.equal(redirectFetchCount, 20, 'maxUrls must cap fetches at 20');
    assert.equal(truncOut.data.resolved.length, 20);
    now += 61_000;
    const truncAfterDegradedTtl = await quoteAndRedeem(route, spec, { mode: 'truncate' });
    assert.equal(truncAfterDegradedTtl.res.headers.get('x-402index-cache'), 'MISS', 'Truncated result must use degradedCacheTtlMs');

    // 3. applyResults throw leaves primary parsed object intact and uses degraded TTL
    const throwOut = await quoteAndRedeem(route, spec, { mode: 'throw' });
    assert.equal(throwOut.data.original, true);
    assert.deepEqual(throwOut.data.urls, ['https://www.google.com/goto?url=CAES_THROW']);
    assert.equal('resolved' in throwOut.data, false);
  });

  test('dataforseo-serp short-circuits immediately on HTTP 429, absolute /sorry Location, and relative /sorry Location', async () => {
    const reg = createVendorRegistry();
    registerPaidGreenWrappers(reg, {
      vendorKeys: { VENDOR_KEY_DATAFORSEO: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_DATAFORSEO }
    });
    const serpSpec = reg.get('dataforseo-serp');

    const cases = [
      ['HTTP 429', () => new Response(null, { status: 429 })],
      [
        'absolute /sorry Location',
        () =>
          new Response(null, {
            status: 302,
            headers: { location: 'https://www.google.com/sorry/index?continue=https://www.google.com/goto' }
          })
      ],
      [
        'relative /sorry Location',
        () =>
          new Response(null, {
            status: 302,
            headers: { location: '/sorry/index?continue=https://www.google.com/goto' }
          })
      ]
    ];

    for (const [label, makeShortCircuitRes] of cases) {
      let gotoAttempts = 0;
      let abortedSiblings = 0;
      const items = Array.from({ length: 15 }, (_, i) =>
        makeOrganicItem(i + 1, `https://google.com/goto?url=CAES_SC_${i}`, 'google.com')
      );

      const route = createSaasResellerRoute({
        registry: reg,
        vendorKeys: { VENDOR_KEY_DATAFORSEO: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_DATAFORSEO },
        resolveDns: PUBLIC_DNS,
        fetchImpl: async (url, init = {}) => {
          const u = String(url);
          if (u.startsWith('https://api.dataforseo.com/')) {
            return new Response(JSON.stringify(makeDataForSeoSerpPayload(items, label)), { status: 200 });
          }
          gotoAttempts += 1;
          if (u.includes('CAES_SC_0')) {
            return makeShortCircuitRes();
          }
          // Sibling requests wait until aborted by budgetController.abort()
          return new Promise((_resolve, reject) => {
            if (init.signal?.aborted) {
              abortedSiblings += 1;
              const e = new Error('aborted');
              e.name = 'AbortError';
              reject(e);
              return;
            }
            init.signal?.addEventListener(
              'abort',
              () => {
                abortedSiblings += 1;
                const e = new Error('aborted');
                e.name = 'AbortError';
                reject(e);
              },
              { once: true }
            );
          });
        }
      });

      const out = await quoteAndRedeem(route, serpSpec, { keyword: label });
      assert.equal(out.res.status, 200, `${label}: primary 200 must succeed`);
      assert.ok(
        gotoAttempts <= 5,
        `${label}: short-circuit must prevent dispatching remaining items (got ${gotoAttempts} attempts for 15 items)`
      );
      assert.ok(abortedSiblings >= 1, `${label}: sibling in-flight requests must be aborted immediately`);
      assert.equal(out.data.items[0].url, items[0].url, `${label}: unresolved items preserved`);
    }
  });

  test('dataforseo-serp enforces cross-request rateLimit.maxConcurrency, expired redeemDeadlineMs, budget clamping, params === undefined, and degradedCacheTtlMs', async () => {
    const reg = createVendorRegistry();
    registerPaidGreenWrappers(reg, {
      vendorKeys: { VENDOR_KEY_DATAFORSEO: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_DATAFORSEO }
    });
    const serpSpec = reg.get('dataforseo-serp');

    // 1. Cross-request rateLimit.maxConcurrency <= 5 across two concurrent redeems
    let inFlightAcrossRequests = 0;
    let peakAcrossRequests = 0;
    const sharedLimiter = createUpstreamRateLimiter();
    const sharedRoute = createSaasResellerRoute({
      registry: reg,
      vendorKeys: { VENDOR_KEY_DATAFORSEO: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_DATAFORSEO },
      rateLimiter: sharedLimiter,
      resolveDns: PUBLIC_DNS,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.startsWith('https://api.dataforseo.com/')) {
          const items = Array.from({ length: 6 }, (_, i) =>
            makeOrganicItem(i + 1, `https://google.com/goto?url=CAES_CONC_${Math.random().toString(36).slice(2)}_${i}`)
          );
          return new Response(JSON.stringify(makeDataForSeoSerpPayload(items)), { status: 200 });
        }
        inFlightAcrossRequests += 1;
        peakAcrossRequests = Math.max(peakAcrossRequests, inFlightAcrossRequests);
        await new Promise((r) => setTimeout(r, 25));
        inFlightAcrossRequests -= 1;
        return new Response(null, { status: 302, headers: { location: 'https://ok.example.org/item' } });
      }
    });

    await Promise.all([
      quoteAndRedeem(sharedRoute, serpSpec, { keyword: 'concurrent-a' }),
      quoteAndRedeem(sharedRoute, serpSpec, { keyword: 'concurrent-b' })
    ]);
    assert.ok(
      peakAcrossRequests <= 5,
      `Cross-request rateLimit.maxConcurrency must cap combined in-flight <= 5, got ${peakAcrossRequests}`
    );

    // 2. Expired redeemDeadlineMs makes 0 DNS lookups and 0 fetch calls for /goto
    let fakeNow = 5_000_000;
    let googleDnsCalls = 0;
    let googleFetchCalls = 0;
    const expiredRoute = createSaasResellerRoute({
      registry: reg,
      vendorKeys: { VENDOR_KEY_DATAFORSEO: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_DATAFORSEO },
      nowMs: () => fakeNow,
      resolveDns: async (host) => {
        if (host === 'www.google.com') googleDnsCalls += 1;
        return [{ address: '93.184.216.34', family: 4 }];
      },
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.startsWith('https://api.dataforseo.com/')) {
          // Simulate primary call consuming entire timeout budget
          fakeNow += 15_000;
          return new Response(
            JSON.stringify(
              makeDataForSeoSerpPayload([makeOrganicItem(1, 'https://google.com/goto?url=CAES_EXPIRED')])
            ),
            { status: 200 }
          );
        }
        googleFetchCalls += 1;
        return new Response(null, { status: 302, headers: { location: 'https://should-not-run.example/' } });
      }
    });

    const expiredOut = await quoteAndRedeem(expiredRoute, serpSpec, { keyword: 'expired-budget' }, { timeoutMs: 10_000 });
    assert.equal(expiredOut.res.status, 200);
    assert.equal(googleDnsCalls, 0, 'Expired redeemDeadlineMs must make 0 DNS lookups for /goto');
    assert.equal(googleFetchCalls, 0, 'Expired redeemDeadlineMs must make 0 fetch calls for /goto');
    assert.equal(expiredOut.data.items[0].url, 'https://google.com/goto?url=CAES_EXPIRED');

    // 3. Budget clamping after DNS validation prevents timeoutMs <= 0 fallback to 15_000ms
    let clampNow = 6_000_000;
    let postDnsGoogleFetchCalls = 0;
    const clampRoute = createSaasResellerRoute({
      registry: reg,
      vendorKeys: { VENDOR_KEY_DATAFORSEO: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_DATAFORSEO },
      nowMs: () => clampNow,
      resolveDns: async (host) => {
        if (host === 'www.google.com') {
          // Simulate DNS lookup exhausting the remaining budget
          clampNow += 10_000;
        }
        return [{ address: '93.184.216.34', family: 4 }];
      },
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.startsWith('https://api.dataforseo.com/')) {
          return new Response(
            JSON.stringify(
              makeDataForSeoSerpPayload([makeOrganicItem(1, 'https://google.com/goto?url=CAES_CLAMP')])
            ),
            { status: 200 }
          );
        }
        postDnsGoogleFetchCalls += 1;
        return new Response(null, { status: 302, headers: { location: 'https://should-not-run.example/' } });
      }
    });

    const clampOut = await quoteAndRedeem(clampRoute, serpSpec, { keyword: 'clamp-after-dns' }, { timeoutMs: 5_000 });
    assert.equal(clampOut.res.status, 200);
    assert.equal(postDnsGoogleFetchCalls, 0, 'Zero remaining budget after DNS must bail without calling safeFetch');

    // 4. params === undefined safety + degradedCacheTtlMs (60_000ms) vs healthy TTL (10 * 60_000ms)
    let ttlNow = 7_000_000;
    let primaryFetches = 0;
    let shouldDegrade = false;
    const ttlRoute = createSaasResellerRoute({
      registry: reg,
      vendorKeys: { VENDOR_KEY_DATAFORSEO: ALL_WAVE3C_VENDOR_KEYS.VENDOR_KEY_DATAFORSEO },
      nowMs: () => ttlNow,
      resolveDns: PUBLIC_DNS,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.startsWith('https://api.dataforseo.com/')) {
          primaryFetches += 1;
          return new Response(
            JSON.stringify(
              makeDataForSeoSerpPayload([makeOrganicItem(1, 'https://google.com/goto?url=CAES_TTL')])
            ),
            { status: 200 }
          );
        }
        if (shouldDegrade) {
          return new Response(null, { status: 500 });
        }
        return new Response(null, { status: 302, headers: { location: 'https://healthy.example.org/doc' } });
      }
    });

    // Direct redeem with params: null & wrapper_params: null (params === undefined)
    const directQuote = await ttlRoute.quote(
      makeCandidate(serpSpec),
      { url: serpSpec.upstreamBaseUrl, method: serpSpec.httpMethod, params: { keyword: 'undef-params' } },
      {}
    );
    const directRes = await ttlRoute.redeem(
      {
        redeem_url: directQuote.redeemUrl,
        http_method: directQuote.httpMethod,
        body: directQuote.body ?? null,
        credential: serpSpec.slug,
        headers: directQuote.headers ?? null,
        wrapper_params: null,
        params: null
      },
      { proof: `reseller:${serpSpec.slug}:${'0'.repeat(64)}` },
      { timeoutMs: 10_000 }
    );
    const directData = await directRes.json();
    assert.equal(directData.items[0].url, 'https://healthy.example.org/doc');
    assert.equal(directData.items[0].domain, 'healthy.example.org');

    // Healthy resolution stays cached past 60s (10 * 60_000ms TTL)
    shouldDegrade = false;
    const healthyMiss = await quoteAndRedeem(ttlRoute, serpSpec, { keyword: 'ttl-healthy' });
    assert.equal(healthyMiss.res.headers.get('x-402index-cache'), 'MISS');
    assert.equal(healthyMiss.data.items[0].url, 'https://healthy.example.org/doc');
    ttlNow += 120_000;
    const healthyHit = await quoteAndRedeem(ttlRoute, serpSpec, { keyword: 'ttl-healthy' });
    assert.equal(healthyHit.res.headers.get('x-402index-cache'), 'HIT', 'Healthy result must stay cached past 60s');

    // Degraded resolution uses degradedCacheTtlMs === 60_000ms (HIT at +30s, MISS at +61s)
    shouldDegrade = true;
    const degradedMiss = await quoteAndRedeem(ttlRoute, serpSpec, { keyword: 'ttl-degraded' });
    assert.equal(degradedMiss.res.headers.get('x-402index-cache'), 'MISS');
    assert.equal(degradedMiss.data.items[0].url, 'https://google.com/goto?url=CAES_TTL');
    const fetchesAfterDegraded = primaryFetches;

    ttlNow += 30_000;
    const degradedHit = await quoteAndRedeem(ttlRoute, serpSpec, { keyword: 'ttl-degraded' });
    assert.equal(degradedHit.res.headers.get('x-402index-cache'), 'HIT', 'Degraded result should still be cached at +30s');
    assert.equal(primaryFetches, fetchesAfterDegraded);

    ttlNow += 31_000; // total +61s > 60_000ms degradedCacheTtlMs
    const degradedExpired = await quoteAndRedeem(ttlRoute, serpSpec, { keyword: 'ttl-degraded' });
    assert.equal(degradedExpired.res.headers.get('x-402index-cache'), 'MISS', 'Degraded result must expire after 60s');
    assert.equal(primaryFetches, fetchesAfterDegraded + 1);
  });
});
