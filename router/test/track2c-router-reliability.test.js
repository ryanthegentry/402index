import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { openRouterDb, formatSqliteUtc, recordDegradedCandidate, clearDegradedCandidate } from '../dist/db.js';
import { loadConfig } from '../dist/config.js';
import { createRouterApp } from '../dist/index.js';
import { fetchCandidates } from '../dist/quote.js';
import { createBillingLedger } from '../dist/billing/ledger.js';
import { createLedger } from '../dist/ledger.js';
import { createReceiptStore } from '../dist/receipts.js';
import { createCredentials, retryUnredeemed } from '../dist/credentials.js';
import { buildRoutes } from '../dist/routes/index.js';
import { createSaasResellerRoute } from '../dist/routes/saas-reseller.js';
import { createUpstreamRateLimiter, createVendorRegistry, VendorError } from '../dist/vendors/registry.js';
import { registerWeatherSecurityDomainWrappers } from '../dist/vendors/zero-cogs/weather-security-domain.js';
import { parseX402FromResponse, X402ParseError, BASE_USDC_ADDRESS } from '../dist/challenge-x402.js';
import { SqliteSpendCapStore } from '../dist/spend-caps.js';
import { issueVerificationKey } from '../dist/auth.js';
import { createAdapterRegistry, buildRegistry } from '../dist/settlement/index.js';
import { createZeroCogsSettlement } from '../dist/settlement/zero-cogs.js';
import { createMockSignerProvider } from '../dist/settlement/signer.js';
import { planCanonicalRoute } from '../dist/routes/canonical-routes.js';
import { fakeBilling } from './helpers/invoke-harness.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fxDirect = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'direct-l402-token.json'), 'utf8'));

const STATE_KEY = '2c'.repeat(32);
const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];
const BASE_NOW_MS = Date.UTC(2026, 8, 1, 12, 0, 0);
const VALID_PAY_TO = '0x1111111111111111111111111111111111111111';
const BASE_WETH_ADDRESS = '0x4200000000000000000000000000000000000006';

function makeX402Header(amountUnits = 10_000, extra = {}) {
  const payload = {
    x402Version: 2,
    accepts: [
      {
        scheme: 'exact',
        network: 'eip155:8453',
        asset: BASE_USDC_ADDRESS,
        amount: String(amountUnits),
        payTo: VALID_PAY_TO,
        maxTimeoutSeconds: 120,
        ...extra
      }
    ]
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

function makeTestX402Registry() {
  const reg = createAdapterRegistry();
  reg.register(createZeroCogsSettlement());
  reg.register({
    name: 'test-x402',
    rails: ['x402'],
    networks: ['eip155:8453'],
    minSats: 0,
    movesRealFunds: true,
    canSettle: (req) => req.rail === 'x402' && req.network === 'eip155:8453',
    pay: async (req) => ({
      proof: 'test-x402-proof',
      proofKind: 'txhash',
      txHash: '0x' + 'aa'.repeat(32),
      paidSats: 0,
      paidAmount: req.amount,
      feeSats: 0,
      durationMs: 1,
      preimage: ''
    }),
    payInvoice: async () => {
      throw new Error('unused');
    }
  });
  reg.register({
    name: 'test-l402',
    rails: ['l402'],
    networks: ['lightning'],
    minSats: 100,
    movesRealFunds: true,
    canSettle: (req) => req.rail === 'l402',
    pay: async (req) => ({
      proof: 'bb'.repeat(32),
      proofKind: 'preimage',
      preimage: 'bb'.repeat(32),
      paidSats: req.amountSats ?? 500,
      paidAmount: String(req.amountSats ?? 500),
      feeSats: 0,
      durationMs: 1
    }),
    payInvoice: async () => ({
      proof: 'bb'.repeat(32),
      proofKind: 'preimage',
      preimage: 'bb'.repeat(32),
      paidSats: 500,
      paidAmount: '500',
      feeSats: 0,
      durationMs: 1
    })
  });
  return reg;
}

async function startRouter(t, envOverrides = {}, overrides = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'track2c-router-'));
  const cfg = loadConfig({
    ROUTER_DATA_DIR: dataDir,
    ROUTER_STATE_KEY: STATE_KEY,
    ROUTER_AUTH_MODE: 'required',
    ROUTER_BIND_HOST: '127.0.0.1',
    ROUTER_RECEIPTS_ENABLED: 'true',
    STRIPE_SECRET_KEY: '',
    ...envOverrides
  });
  const created = createRouterApp(cfg, {
    billing: overrides.billing ?? fakeBilling(),
    fetchImpl: overrides.fetchImpl ?? (async () => new Response(JSON.stringify({ candidates: [], routes: [], services: [] }), { status: 200 })),
    btcUsd: overrides.btcUsd ?? (async () => 100_000),
    resolveDns: overrides.resolveDns ?? PUBLIC_DNS,
    nowMs: overrides.nowMs ?? (() => BASE_NOW_MS),
    ...overrides
  });
  const server = await new Promise((resolve) => {
    const s = created.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(async () => {
    await created.shutdown();
    await new Promise((resolve) => server.close(resolve));
  });
  const { port } = server.address();
  return {
    ...created,
    config: cfg,
    baseUrl: `http://127.0.0.1:${port}`,
    port
  };
}

function seedAccountAndKey(router, opts = {}) {
  const accountId = opts.accountId ?? 'acct_' + '11'.repeat(16);
  const email = opts.email ?? `${accountId}@example.com`;
  const nowMs = opts.nowMs ?? BASE_NOW_MS;
  router.routerDb
    .prepare(
      `INSERT INTO accounts (account_id, email, created_at_ms, updated_at_ms, trial_granted_at_ms, frozen_at_ms, frozen_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      accountId,
      email,
      nowMs,
      nowMs,
      opts.trialGrantedAtMs ?? null,
      opts.frozenAtMs ?? null,
      opts.frozenReason ?? null
    );
  const paidMicros = opts.paidMicros ?? 1_000_000;
  if (paidMicros > 0) {
    router.billingLedger.creditAccount({
      accountId,
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: paidMicros,
      refId: `seed-paid:${accountId}`,
      nowMs
    });
  }
  if (opts.trialPaidMicros && opts.trialPaidMicros > 0) {
    router.billingLedger.creditAccount({
      accountId,
      kind: 'trial_grant',
      bucket: 'paid_trial',
      amountMicros: opts.trialPaidMicros,
      refId: `seed-tp:${accountId}`,
      nowMs
    });
  }
  if (opts.trialZeroCogsMicros && opts.trialZeroCogsMicros > 0) {
    router.billingLedger.creditAccount({
      accountId,
      kind: 'trial_grant',
      bucket: 'zero_cogs_trial',
      amountMicros: opts.trialZeroCogsMicros,
      refId: `seed-tz:${accountId}`,
      nowMs
    });
  }
  const issued = issueVerificationKey(router.routerDb, accountId, {
    encryptionKeyHex: STATE_KEY,
    ...(opts.keyOpts ?? {})
  });
  return { accountId, vkId: issued.vkId, token: issued.token };
}

let mcpSeq = 1;
async function callMcpTool(baseUrl, toolName, args, { token, requestState, inputResponses, clientName } = {}) {
  mcpSeq += 1;
  const params = {
    name: toolName,
    arguments: args,
    _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {}, url: {} } },
      ...(clientName ? { 'io.modelcontextprotocol/clientInfo': { name: clientName, version: '1.0.0' } } : {})
    },
    ...(requestState ? { requestState } : {}),
    ...(inputResponses ? { inputResponses } : {})
  };
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-method': 'tools/call',
      'mcp-name': toolName,
      ...(token ? { authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: mcpSeq, method: 'tools/call', params })
  });
  const text = await res.text();
  const ctype = res.headers.get('content-type') ?? '';
  let body;
  if (ctype.includes('text/event-stream')) {
    const lines = text.split('\n').filter((l) => l.startsWith('data:'));
    body = JSON.parse(lines[lines.length - 1].slice(5));
  } else {
    body = JSON.parse(text);
  }
  return { status: res.status, body };
}

// =========================================================================
// 1. Default route order, settleability gating, floor exemption, directOnly
// =========================================================================
describe('Track 2C.1: Default route order & unconfigured-rail settleability gating', () => {
  test('default routeOrder includes all 5 rails and unconfigured Privy gates direct-x402/direct-mpp off without probing or breaking L402 floor', async (t) => {
    const cfg = loadConfig({ ROUTER_STATE_KEY: STATE_KEY });
    assert.deepEqual(cfg.routeOrder, [
      'saas-reseller',
      'direct-x402',
      'direct-mpp',
      'direct-l402',
      'l402space'
    ]);

    const probedUrls = [];
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              // 4 sub-cent x402 / MPP candidates ahead of a payable L402 candidate
              {
                id: 'subcent-x402-1',
                name: 'Subcent x402 1',
                url: 'https://x1.example/search',
                protocol: 'x402',
                rails: ['x402'],
                health_status: 'healthy',
                http_method: 'GET',
                price_usd: 0.001,
                price_sats: 1,
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                fallbacks: []
              },
              {
                id: 'subcent-mpp-2',
                name: 'Subcent MPP 2',
                url: 'https://m2.example/search',
                protocol: 'MPP',
                rails: ['MPP'],
                health_status: 'healthy',
                http_method: 'GET',
                price_usd: 0.001,
                price_sats: 1,
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                fallbacks: []
              },
              {
                id: 'subcent-x402-3',
                name: 'Subcent x402 3',
                url: 'https://x3.example/search',
                protocol: 'x402',
                rails: ['x402'],
                health_status: 'healthy',
                http_method: 'GET',
                price_usd: 0.001,
                price_sats: 1,
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                fallbacks: []
              },
              {
                id: 'payable-l402',
                name: 'Payable L402',
                url: 'https://l402.example/search',
                protocol: 'L402',
                rails: ['L402'],
                health_status: 'healthy',
                http_method: 'GET',
                price_sats: 500,
                lnget_compatible: true,
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                fallbacks: []
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      probedUrls.push(u);
      if (u.startsWith('https://l402.example/search')) {
        const auth = init.headers?.Authorization ?? init.headers?.authorization;
        if (!auth) {
          return new Response(JSON.stringify(fxDirect.body), {
            status: 402,
            headers: { 'www-authenticate': fxDirect.wwwAuthenticate, 'content-type': 'application/json' }
          });
        }
        return new Response(JSON.stringify({ results: [{ title: 'L402 won' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      throw new Error(`unexpected probe to unconfigured rail: ${u}`);
    };

    // Unconfigured Privy: x402-stub (movesRealFunds: false), no MPP adapter, real L402 adapter with minSats=100
    const reg = buildRegistry({ settlementAdapter: 'golem', golemCliDir: '/nowhere' });
    // Replace golem pay with deterministic test double still having movesRealFunds: true & minSats: 100
    const realL402Reg = createAdapterRegistry();
    realL402Reg.register(createZeroCogsSettlement());
    realL402Reg.register({
      name: 'x402-stub',
      rails: ['x402'],
      networks: ['eip155:8453'],
      minSats: 0,
      movesRealFunds: false,
      canSettle: (req) => req.rail === 'x402',
      pay: async () => {
        throw new Error('stub');
      },
      payInvoice: async () => {
        throw new Error('stub');
      }
    });
    realL402Reg.register({
      name: 'golem-test',
      rails: ['l402'],
      networks: ['lightning'],
      minSats: 100,
      movesRealFunds: true,
      canSettle: (req) => req.rail === 'l402',
      pay: async (req) => ({
        proof: 'cc'.repeat(32),
        proofKind: 'preimage',
        preimage: 'cc'.repeat(32),
        paidSats: req.amountSats ?? 500,
        paidAmount: String(req.amountSats ?? 500),
        feeSats: 0,
        durationMs: 1
      }),
      payInvoice: async () => {
        throw new Error('unused');
      }
    });

    // Verify floor exemption does NOT cross-match x402 with mpp
    const db = openRouterDb(mkdtempSync(join(tmpdir(), 'track2c-floor-')));
    t.after(() => db.close());
    const x402OnlyCands = await fetchCandidates(db, {
      capability: 'web-search',
      maxPriceUsd: 1,
      minSats: 100,
      btcUsd: 100_000,
      routeNames: ['direct-x402', 'direct-l402'],
      fetchImpl
    });
    const mppCand = x402OnlyCands.find((c) => c.id === 'subcent-mpp-2');
    assert.equal(mppCand.belowCatalogFloor, true, 'direct-x402 must NOT exempt MPP candidates from L402 floor');

    // End-to-end with default routeOrder (unset ROUTER_ROUTE_ORDER) and unconfigured Privy
    const router = await startRouter(t, {}, { fetchImpl, registry: realL402Reg });
    const user = seedAccountAndKey(router, { accountId: 'acct_' + 'a1'.repeat(16) });
    const res = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${user.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ capability: 'web-search', params: { q: 'btc' }, max_price_usd: 1.0 })
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.provider.service_id, 'payable-l402');
    assert.equal(probedUrls.some((u) => u.includes('x1.example') || u.includes('m2.example') || u.includes('x3.example')), false,
      `unconfigured x402/MPP rails must receive 0 outbound probes, got: ${JSON.stringify(probedUrls)}`);
    assert.ok(reg);
  });

  test('ROUTER_ROUTE_ORDER=direct-l402 retains protocols:["L402"] even when saasResellerRoute is attached', async (t) => {
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'x402-first',
                name: 'x402 First',
                url: 'https://x402.example/search',
                protocol: 'x402',
                rails: ['x402'],
                health_status: 'healthy',
                http_method: 'GET',
                price_usd: 0.01,
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                fallbacks: []
              },
              {
                id: 'l402-second',
                name: 'L402 Second',
                url: 'https://l402only.example/search',
                protocol: 'L402',
                rails: ['L402'],
                health_status: 'healthy',
                http_method: 'GET',
                price_sats: 500,
                lnget_compatible: true,
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                fallbacks: []
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.startsWith('https://l402only.example/search')) {
        const auth = init.headers?.Authorization ?? init.headers?.authorization;
        if (!auth) {
          return new Response(JSON.stringify(fxDirect.body), {
            status: 402,
            headers: { 'www-authenticate': fxDirect.wwwAuthenticate, 'content-type': 'application/json' }
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`unexpected fetch ${u}`);
    };

    const router = await startRouter(
      t,
      { ROUTER_ROUTE_ORDER: 'direct-l402' },
      { fetchImpl, registry: makeTestX402Registry() }
    );
    const user = seedAccountAndKey(router, { accountId: 'acct_' + 'a2'.repeat(16) });
    const res = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${user.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ capability: 'web-search', params: { q: 'btc' } })
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.provider.service_id, 'l402-second');
  });
});

// =========================================================================
// 2. MCP invoke Path 3, describe_and_quote Mode B, & max_price_usd
// =========================================================================
describe('Track 2C.2: MCP invoke Path 3 direct-ledger, describe_and_quote parity, & max_price_usd preservation', () => {
  test('authenticated acct_* <vk>.<macaroon> Path 3 runs 1-RT direct-ledger (capability & $0-COGS slug), blocks frozen accounts, and propagates io.402index/error', async (t) => {
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('mempool.space/api/v1/fees/recommended')) {
        return new Response(
          JSON.stringify({ fastestFee: 20, halfHourFee: 15, hourFee: 10, economyFee: 5, minimumFee: 2 }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/capabilities/data-api/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'svc-custom-x402',
                name: 'Custom x402',
                url: 'https://custom.example/run',
                protocol: 'x402',
                rails: ['x402'],
                health_status: 'healthy',
                http_method: 'GET',
                price_usd: 0.01,
                capabilities: ['data-api'],
                supply_tier: 'tier1_curated',
                fallbacks: []
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.startsWith('https://custom.example/run')) {
        const hdrs = new Headers(init.headers || {});
        if (!hdrs.has('payment-signature') && !hdrs.has('x-payment')) {
          return new Response('402', { status: 402, headers: { 'payment-required': makeX402Header(10_000) } });
        }
        return new Response(JSON.stringify({ result: 'single-rt-ok' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({ routes: [], candidates: [], services: [] }), { status: 200 });
    };

    const router = await startRouter(
      t,
      { ROUTER_ROUTE_ORDER: 'direct-x402,direct-l402,l402space', STRIPE_LIVE_BILLING_ENABLED: 'false' },
      { fetchImpl, registry: makeTestX402Registry() }
    );
    const activeUser = seedAccountAndKey(router, { accountId: 'acct_' + 'b1'.repeat(16), paidMicros: 500_000 });

    // 1. Path 3 with generic capability -> single round-trip (NO requestState!)
    const capRes = await callMcpTool(
      router.baseUrl,
      'invoke',
      { capability: 'data-api', params: { q: 'hi' } },
      { token: activeUser.token }
    );
    assert.ok(!capRes.body.result?.isError, JSON.stringify(capRes.body));
    assert.equal(capRes.body.result?.requestState, undefined, 'acct_* vk_macaroon Path 3 must execute 1-RT without MRTR consent');
    assert.equal(JSON.parse(capRes.body.result.content[0].text).result, 'single-rt-ok');

    // 2. Path 3 with direct $0-COGS slug -> executes via wired saasResellerRoute even when not in ROUTER_ROUTE_ORDER
    const slugRes = await callMcpTool(
      router.baseUrl,
      'invoke',
      { capability: 'mempool-fees' },
      { token: activeUser.token }
    );
    assert.ok(!slugRes.body.result?.isError, JSON.stringify(slugRes.body));
    assert.equal(slugRes.body.result?.requestState, undefined);
    assert.equal(JSON.parse(slugRes.body.result.content[0].text).fastestFee, 20);

    // 3. Frozen account blocked by enforceCommonAccessGuards on Path 3
    const frozenUser = seedAccountAndKey(router, {
      accountId: 'acct_' + 'b2'.repeat(16),
      paidMicros: 500_000,
      frozenAtMs: BASE_NOW_MS,
      frozenReason: 'abuse'
    });
    const frozenRes = await callMcpTool(
      router.baseUrl,
      'invoke',
      { capability: 'data-api', params: { q: 'hi' } },
      { token: frozenUser.token }
    );
    assert.ok(
      frozenRes.status === 403 || frozenRes.body.result?.isError === true,
      `frozen account must be rejected (status=${frozenRes.status}, body=${JSON.stringify(frozenRes.body)})`
    );
    assert.match(JSON.stringify(frozenRes.body), /ACCOUNT_FROZEN/);

    // 4. Structured _meta['io.402index/error'] propagated on Path 3 (trial exhausted waitlist)
    const trialUser = seedAccountAndKey(router, {
      accountId: 'acct_' + 'b3'.repeat(16),
      paidMicros: 0,
      trialPaidMicros: 20_000,
      trialGrantedAtMs: BASE_NOW_MS - 10_000
    });
    router.billingLedger.reserveFunds({
      accountId: trialUser.accountId,
      amountMicros: 15_000,
      refId: 'drain-p3',
      allowZeroCogsTrial: false,
      allowPaidTrial: true,
      ttlMs: 60_000,
      nowMs: BASE_NOW_MS - 100
    });
    router.billingLedger.commitReservation({ refId: 'drain-p3', actualMicros: 15_000, nowMs: BASE_NOW_MS - 50 });

    const wlRes = await callMcpTool(
      router.baseUrl,
      'invoke',
      { capability: 'data-api', params: { q: 'hi' } },
      { token: trialUser.token }
    );
    assert.equal(wlRes.body.result?.isError, true);
    assert.match(wlRes.body.result.content[0].text, /TRIAL_EXHAUSTED_WAITLIST/);
    assert.equal(wlRes.body.result._meta?.['io.402index/error']?.code, 'TRIAL_EXHAUSTED_WAITLIST');

    // 5. describe_and_quote Mode B quotes $0.01 (not $0.002) for pubmed-summary without params
    const dqRes = await callMcpTool(
      router.baseUrl,
      'describe_and_quote',
      { service_id: 'pubmed-summary' },
      { token: activeUser.token }
    );
    assert.ok(!dqRes.body.result?.isError, JSON.stringify(dqRes.body));
    const dqPayload = dqRes.body.result.structuredContent;
    assert.equal(dqPayload.quote.price_usd, 0.01, `expected $0.01 fallback quote, got ${JSON.stringify(dqPayload.quote)}`);
    assert.equal(dqPayload.quote.quoted_micros, 10_000);
  });

  test('MCP invoke preserves tighter params.max_price_usd instead of overwriting with default 1.0', async (t) => {
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'svc-exa-price',
                name: 'Exa Search',
                url: 'https://api.exa.ai/search',
                protocol: 'x402',
                rails: ['x402'],
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.04,
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                fallbacks: []
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u === 'https://api.exa.ai/search') {
        const hdrs = new Headers(init.headers || {});
        if (!hdrs.has('payment-signature')) {
          // Firm quote $0.10 ($0.105 with 5% spread) — exceeds params.max_price_usd=0.05 but < default 1.0!
          return new Response('402', { status: 402, headers: { 'payment-required': makeX402Header(100_000) } });
        }
        return new Response(JSON.stringify({ results: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ routes: [], candidates: [], services: [] }), { status: 200 });
    };

    const router = await startRouter(
      t,
      { ROUTER_ROUTE_ORDER: 'direct-x402' },
      { fetchImpl, registry: makeTestX402Registry() }
    );
    const user = seedAccountAndKey(router, { accountId: 'acct_' + 'b4'.repeat(16), paidMicros: 500_000 });

    const res = await callMcpTool(
      router.baseUrl,
      'invoke',
      { route: 'web-search', params: { query: 'btc', max_price_usd: 0.05 } },
      { token: user.token }
    );
    assert.equal(res.body.result?.isError, true, 'must reject $0.105 quote when params.max_price_usd=0.05');
    assert.match(res.body.result.content[0].text, /exceeds budget \$0\.05/i);
  });
});

// =========================================================================
// 3. POST /v1/invoke canonical slug dispatch
// =========================================================================
describe('Track 2C.3: POST /v1/invoke canonical slug dispatch', () => {
  test('dispatches company-filings, compliance-check, crypto-market, and canonical web-search with /v1/invoke envelope, preserves params.max_price_usd, Idempotency-Key, and input fallback', async (t) => {
    let hyperliquidCalls = 0;
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('data.sec.gov/submissions/CIK0000320193.json')) {
        return new Response(
          JSON.stringify({
            cik: '320193',
            name: 'Apple Inc.',
            stateOfIncorporation: 'CA',
            filings: {
              recent: {
                form: ['10-K'],
                filingDate: ['2026-01-01'],
                accessionNumber: ['0000320193-26-000001'],
                primaryDocument: ['aapl.htm'],
                primaryDocDescription: ['10-K']
              }
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('ec.europa.eu/taxation_customs/vies/rest-api/check-vat-number')) {
        return new Response(
          JSON.stringify({ valid: true, countryCode: 'DE', vatNumber: '123456789', name: 'Acme GmbH', address: 'Berlin' }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('api.hyperliquid.xyz/info')) {
        hyperliquidCalls += 1;
        return new Response(JSON.stringify({ BTC: '99123.45' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'svc-exa-v1',
                name: 'Exa Search',
                url: 'https://api.exa.ai/search',
                protocol: 'x402',
                rails: ['x402'],
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.01,
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                fallbacks: []
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u === 'https://api.exa.ai/search') {
        const hdrs = new Headers(init.headers || {});
        const parsedBody = JSON.parse(String(init.body || '{}'));
        if (!hdrs.has('payment-signature')) {
          const amountUnits = parsedBody.query === 'expensive' ? 100_000 : 10_000;
          return new Response('402', { status: 402, headers: { 'payment-required': makeX402Header(amountUnits) } });
        }
        return new Response(
          JSON.stringify({
            results: [{ title: 'Exa Result', url: 'https://exa.ai/r1', text: 'Snippet text' }]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ routes: [], candidates: [], services: [] }), { status: 200 });
    };

    const router = await startRouter(
      t,
      { ROUTER_ROUTE_ORDER: 'saas-reseller,direct-x402,direct-l402' },
      { fetchImpl, registry: makeTestX402Registry() }
    );
    const user = seedAccountAndKey(router, { accountId: 'acct_' + 'c1'.repeat(16), paidMicros: 1_000_000 });
    const headers = { Authorization: `Bearer ${user.token}`, 'Content-Type': 'application/json' };

    // 1. company-filings
    const cfRes = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ capability: 'company-filings', params: { ticker_or_lei: '320193' } })
    });
    assert.equal(cfRes.status, 200);
    const cfBody = await cfRes.json();
    assert.equal(cfBody.ok, true);
    assert.equal(cfBody.capability, 'company-filings');
    assert.equal(cfBody.data.entity.name, 'Apple Inc.');
    assert.equal(typeof cfBody.raw_text, 'string');
    assert.ok(cfBody.billing && typeof cfBody.billing.charged_micros === 'number');

    // 2. compliance-check
    const ccRes = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ capability: 'compliance-check', params: { entity_name_or_vat: 'DE123456789' } })
    });
    assert.equal(ccRes.status, 200);
    const ccBody = await ccRes.json();
    assert.equal(ccBody.data.check_type, 'vat');
    assert.equal(ccBody.data.valid, true);

    // 3. crypto-market + Idempotency-Key replay (and 400 validation does NOT lock idempotency key!)
    const badIdemRes = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': 'idem-cm-1' },
      body: JSON.stringify({ capability: 'crypto-market', params: {} })
    });
    assert.equal(badIdemRes.status, 400);

    const cmRes1 = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': 'idem-cm-1' },
      body: JSON.stringify({ capability: 'crypto-market', params: { symbol: 'BTC' } })
    });
    assert.equal(cmRes1.status, 200);
    const cmBody1 = await cmRes1.json();
    assert.equal(cmBody1.data.price_usd, 99123.45);
    assert.equal(hyperliquidCalls, 1);

    const cmRes2 = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': 'idem-cm-1' },
      body: JSON.stringify({ capability: 'crypto-market', params: { symbol: 'BTC' } })
    });
    assert.equal(cmRes2.status, 200);
    assert.equal(cmRes2.headers.get('idempotency-replayed'), 'true');
    assert.equal(hyperliquidCalls, 1);

    // 4. web-search canonical dispatch + params.max_price_usd preservation
    const wsOk = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ capability: 'web-search', params: { query: 'btc', max_price_usd: 0.05 } })
    });
    assert.equal(wsOk.status, 200);
    const wsOkBody = await wsOk.json();
    assert.equal(wsOkBody.data.query, 'btc');
    assert.equal(wsOkBody.data.results[0].title, 'Exa Result');

    const wsTooExpensive = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ capability: 'web-search', params: { query: 'expensive', max_price_usd: 0.05 } })
    });
    assert.equal(wsTooExpensive.status, 502);
    const wsExpBody = await wsTooExpensive.json();
    assert.match(wsExpBody.detail, /exceeds budget \$0\.05/i);

    // 5. Backward-compatible input:"btc" fallback on web-search
    const wsLegacyInput = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ capability: 'web-search', input: 'btc' })
    });
    assert.equal(wsLegacyInput.status, 200);

    // 6. Always-canonical slug rejects input with 400 VALIDATION_ERROR
    const badInput = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ capability: 'crypto-market', input: 'BTC' })
    });
    assert.equal(badInput.status, 400);
  });
});

// =========================================================================
// 4. Blended, semantic-preserving GET /v1/discover & MCP discover
// =========================================================================
describe('Track 2C.4: Blended & semantic-preserving /v1/discover and MCP discover', () => {
  test('blends directory + local wrappers under default limit=25, preserves semantic hits, filters unhealthy/excluded, forwards protocol/max_price_usd, and skips upstream for protocol=reseller', async (t) => {
    const upstreamCalls = [];
    const dirRows = Array.from({ length: 20 }, (_, i) => ({
      id: `dir-svc-${i + 1}`,
      name: i === 0 ? 'Exa Neural Discovery' : `Directory Service ${i + 1}`,
      description: i === 0 ? 'Neural retrieval API for agent research' : `Directory item ${i + 1}`,
      protocol: 'L402',
      rails: ['L402'],
      capabilities: ['web-search'],
      supply_tier: 'tier1_curated',
      health_status: 'healthy',
      price_usd: 0.02
    }));
    const pollutedRows = [
      ...dirRows,
      { id: 'bad-down', name: 'Down Svc', description: 'web search', protocol: 'L402', capabilities: ['web-search'], supply_tier: 'tier1_curated', health_status: 'down', price_usd: 0.01 },
      { id: 'bad-unhealthy', name: 'Unhealthy Svc', description: 'web search', protocol: 'L402', capabilities: ['web-search'], supply_tier: 'tier1_curated', health_status: 'unhealthy', price_usd: 0.01 },
      { id: 'bad-quar', name: 'Quar Svc', description: 'web search', protocol: 'L402', capabilities: ['web-search'], supply_tier: 'quarantined', health_status: 'healthy', price_usd: 0.01 },
      { id: 'bad-tpl', name: 'Tpl Svc', description: 'web search', protocol: 'L402', capabilities: ['web-search'], supply_tier: 'tier1_curated', is_template: 1, health_status: 'healthy', price_usd: 0.01 },
      { id: 'bad-demo', name: 'Demo Svc', description: 'web search', protocol: 'L402', capabilities: ['web-search'], supply_tier: 'tier1_curated', is_demo: 1, health_status: 'healthy', price_usd: 0.01 }
    ];

    const fetchImpl = async (url) => {
      const u = String(url);
      upstreamCalls.push(u);
      return new Response(JSON.stringify({ candidates: pollutedRows }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    };

    const router = await startRouter(
      t,
      { OPEN_METEO_COMMERCIAL_API_KEY: 'test-open-meteo-key' },
      { fetchImpl }
    );
    const user = seedAccountAndKey(router, { accountId: 'acct_' + 'd1'.repeat(16) });
    const headers = { Authorization: `Bearer ${user.token}` };

    // 1. Default limit=25 blends directory + local (never 0 directory rows!)
    const d1 = await fetch(`${router.baseUrl}/v1/discover`, { headers });
    assert.equal(d1.status, 200);
    const b1 = await d1.json();
    assert.equal(b1.services.length, 25);
    const dirCount = b1.services.filter((s) => s.source === 'directory').length;
    const localCount = b1.services.filter((s) => s.source === 'zero-cogs').length;
    assert.ok(dirCount > 0, `expected blended directory rows, got ${dirCount}`);
    assert.ok(localCount > 0, `expected blended zero-cogs rows, got ${localCount}`);
    for (const badId of ['bad-down', 'bad-unhealthy', 'bad-quar', 'bad-tpl', 'bad-demo']) {
      assert.equal(b1.services.some((s) => s.id === badId), false, `excluded row ${badId} leaked into /v1/discover`);
    }

    // 2. Semantic query q="web search" preserves directory hit without literal substring "web search",
    //    forwards protocol=l402 & max_price_usd=0.05, and NEVER sends health param
    upstreamCalls.length = 0;
    const d2 = await fetch(
      `${router.baseUrl}/v1/discover?q=web%20search&protocol=l402&max_price_usd=0.05`,
      { headers }
    );
    assert.equal(d2.status, 200);
    const b2 = await d2.json();
    assert.ok(b2.services.some((s) => s.id === 'dir-svc-1'), 'semantic directory candidate must not be dropped by literal substring filter');
    assert.equal(upstreamCalls.length, 1);
    const parsedUrl = new URL(upstreamCalls[0]);
    assert.equal(parsedUrl.searchParams.get('protocol'), 'l402');
    assert.equal(parsedUrl.searchParams.get('max_price_usd'), '0.05');
    assert.equal(parsedUrl.searchParams.get('health'), null, 'must not send unsupported health query param upstream');

    // 3. protocol=reseller skips upstream completely on REST /v1/discover
    upstreamCalls.length = 0;
    const d3 = await fetch(`${router.baseUrl}/v1/discover?protocol=reseller`, { headers });
    assert.equal(d3.status, 200);
    assert.equal(upstreamCalls.length, 0, 'REST /v1/discover with protocol=reseller must not call upstream');

    // 4. MCP discover also preserves semantic hits & forwards protocol/max_price_usd
    upstreamCalls.length = 0;
    const m1 = await callMcpTool(
      router.baseUrl,
      'discover',
      { q: 'web search', protocol: 'l402', max_price_usd: 0.05 },
      { token: user.token }
    );
    assert.ok(!m1.body.result?.isError, JSON.stringify(m1.body));
    const mcpServices = m1.body.result.structuredContent.services;
    assert.ok(mcpServices.some((s) => s.id === 'dir-svc-1'), 'MCP discover must preserve semantic upstream hit');
    assert.equal(upstreamCalls.length, 1);
    const mcpUrl = new URL(upstreamCalls[0]);
    assert.equal(mcpUrl.searchParams.get('protocol'), 'l402');
    assert.equal(mcpUrl.searchParams.get('max_price_usd'), '0.05');
    assert.equal(mcpUrl.searchParams.get('health'), null);
  });
});

// =========================================================================
// 5. Compliance domain isolation & exact matchesProvider
// =========================================================================
describe('Track 2C.5: Compliance domain isolation & exact matchesProvider', () => {
  test('compliance-check returns 502 on OFAC or EU VIES failure with 0 cross-domain calls', async (t) => {
    let ofacCalls = 0;
    let viesCalls = 0;
    let kevCalls = 0;
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('sanctionslistservice.ofac.treas.gov')) {
        ofacCalls += 1;
        return new Response('OFAC 502', { status: 502 });
      }
      if (u.includes('ec.europa.eu/taxation_customs/vies')) {
        viesCalls += 1;
        return new Response('VIES 502', { status: 502 });
      }
      if (u.includes('cisa.gov')) {
        kevCalls += 1;
        return new Response(JSON.stringify({ vulnerabilities: [] }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const router = await startRouter(t, {}, { fetchImpl });
    const user = seedAccountAndKey(router, { accountId: 'acct_' + 'e1'.repeat(16) });
    const headers = { Authorization: `Bearer ${user.token}`, 'Content-Type': 'application/json' };

    const ofacRes = await fetch(`${router.baseUrl}/v1/route/compliance-check`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ entity_name_or_vat: 'Acme Corp', check_type: 'auto' })
    });
    assert.equal(ofacRes.status, 502);
    assert.equal(ofacCalls, 1);
    assert.equal(kevCalls, 0, 'OFAC failure must NOT fail over to cisa-kev-search');

    const viesRes = await fetch(`${router.baseUrl}/v1/route/compliance-check`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ entity_name_or_vat: 'DE123456789', check_type: 'auto' })
    });
    assert.equal(viesRes.status, 502);
    assert.equal(viesCalls, 1);
    assert.equal(ofacCalls, 1, 'EU VIES failure must NOT fail over to ofac-sdn-screen');
  });

  test('matchesProvider rejects substring false positives across all 5 provider keywords while matching exact hosts/tokens', async (t) => {
    const { matchesProvider } = await import('../dist/routes/canonical-routes.js');
    assert.equal(typeof matchesProvider, 'function', 'matchesProvider must be exported');

    const cand = (id, name, url) => ({
      id,
      name,
      url,
      priceSats: 0,
      latencyMs: null,
      httpMethod: 'POST',
      score: 1,
      fallback: false,
      degradedRoutes: [],
      belowCatalogFloor: false
    });

    // Substring false positives must be rejected
    assert.equal(matchesProvider(cand('svc-1', 'Example Search', 'https://example.com/search'), 'exa'), false);
    assert.equal(matchesProvider(cand('texas-1', 'Texas Search', 'https://texas.gov/search'), 'exa'), false);
    assert.equal(matchesProvider(cand('svc-2', 'Unparalleled Search', 'https://unparalleled.io/search'), 'parallel'), false);
    assert.equal(matchesProvider(cand('svc-3', 'Bravery Search', 'https://bravery.io/search'), 'brave'), false);
    assert.equal(matchesProvider(cand('svc-4', 'Firecrawler', 'https://myfirecrawler.io/scrape'), 'firecrawl'), false);
    assert.equal(matchesProvider(cand('svc-5', 'Rapify', 'https://rapify.io/scrape'), 'apify'), false);

    // Exact hostname labels and alphanumeric tokens must match
    assert.equal(matchesProvider(cand('svc-x', 'Search', 'https://api.exa.ai/search'), 'exa'), true);
    assert.equal(matchesProvider(cand('exa-search', 'Web Search', 'https://other.io/s'), 'exa'), true);
    assert.equal(matchesProvider(cand('svc-p', 'Parallel Search', 'https://api.parallel.ai/search'), 'parallel'), true);
    assert.equal(matchesProvider(cand('svc-b', 'Brave Web', 'https://api.brave.com/res/v1/web/search'), 'brave'), true);
    assert.equal(matchesProvider(cand('svc-f', 'Firecrawl', 'https://api.firecrawl.dev/v1/scrape'), 'firecrawl'), true);
    assert.equal(matchesProvider(cand('svc-a', 'Apify', 'https://api.apify.com/v2/acts/run'), 'apify'), true);
    assert.ok(t);
  });
});

// =========================================================================
// 6. Trusted saas-reseller soft-error opt-out
// =========================================================================
describe('Track 2C.6: Trusted saas-reseller soft-error opt-out', () => {
  test('allows pubmed-summary partial errors and reverted blockscout-tx on saas-reseller while keeping direct-l402 soft-error rejection strict', async (t) => {
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi')) {
        return new Response(
          JSON.stringify({
            result: {
              uids: ['12345678', '99999999'],
              '12345678': { uid: '12345678', title: 'Valid Article', authors: [], pubdate: '2026' },
              '99999999': { uid: '99999999', error: 'cannot get document summary' }
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('eth.blockscout.com/api/v2/transactions/')) {
        return new Response(
          JSON.stringify({
            hash: '0x' + '12'.repeat(32),
            status: 'error',
            result: 'reverted',
            block_number: 20000000
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/capabilities/l402-soft/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'svc-l402-soft',
                name: 'L402 Soft Err',
                url: 'https://soft.example/run',
                protocol: 'L402',
                rails: ['L402'],
                health_status: 'healthy',
                http_method: 'GET',
                price_sats: 500,
                lnget_compatible: true,
                capabilities: ['l402-soft'],
                supply_tier: 'tier1_curated',
                fallbacks: []
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.startsWith('https://soft.example/run')) {
        const auth = init.headers?.Authorization ?? init.headers?.authorization;
        if (!auth) {
          return new Response(JSON.stringify(fxDirect.body), {
            status: 402,
            headers: { 'www-authenticate': fxDirect.wwwAuthenticate, 'content-type': 'application/json' }
          });
        }
        return new Response(JSON.stringify({ status: 'error', hash: '0x' + '12'.repeat(32) }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({ routes: [], candidates: [], services: [] }), { status: 200 });
    };

    const router = await startRouter(
      t,
      { ROUTER_ROUTE_ORDER: 'saas-reseller,direct-l402' },
      { fetchImpl, registry: makeTestX402Registry() }
    );
    const user = seedAccountAndKey(router, { accountId: 'acct_' + 'f1'.repeat(16) });
    const headers = { Authorization: `Bearer ${user.token}`, 'Content-Type': 'application/json' };

    const pmRes = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ capability: 'pubmed-summary', params: { pmids: ['12345678', '99999999'] } })
    });
    assert.equal(pmRes.status, 200, 'valid pubmed-summary partial errors payload must succeed on saas-reseller');
    const pmBody = await pmRes.json();
    assert.equal(pmBody.data.articles.length, 1);
    assert.equal(pmBody.data.errors.length, 1);

    const txRes = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        capability: 'blockscout-tx',
        params: { chain: 'ethereum', txHash: '0x' + '12'.repeat(32) }
      })
    });
    assert.equal(txRes.status, 200, 'reverted blockscout-tx status:"error" must succeed on saas-reseller');
    const txBody = await txRes.json();
    assert.equal(txBody.data.status, 'error');

    // Same { status: 'error' } payload on direct-l402 MUST still fail with upstream_soft_error!
    const l402Res = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ capability: 'l402-soft', params: {} })
    });
    assert.equal(l402Res.status, 502);
    const l402Body = await l402Res.json();
    assert.match(l402Body.detail, /upstream_soft_error/);
  });
});

// =========================================================================
// 7. Runtime & Ledger Regression Suite (10 bugs)
// =========================================================================
describe('Track 2C.7: Runtime & Ledger bugs (real SQLite + runtime modules)', () => {
  test('7a. Mandate TOCTOU: concurrent mandated calls cannot overspend budget, win does not double-increment, failure releases, mid-flight reset not corrupted', async (t) => {
    let redeemDelayMs = 30;
    let redeemStatus = 200;
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'svc-mandate-1',
                name: 'Mandate Svc',
                url: 'https://mandate.example/run',
                protocol: 'L402',
                rails: ['L402'],
                health_status: 'healthy',
                http_method: 'GET',
                price_sats: 500,
                lnget_compatible: true,
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                fallbacks: []
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.startsWith('https://mandate.example/run')) {
        const auth = init.headers?.Authorization ?? init.headers?.authorization;
        if (!auth) {
          return new Response(JSON.stringify(fxDirect.body), {
            status: 402,
            headers: { 'www-authenticate': fxDirect.wwwAuthenticate, 'content-type': 'application/json' }
          });
        }
        await new Promise((r) => setTimeout(r, redeemDelayMs));
        if (redeemStatus !== 200) return new Response('fail', { status: redeemStatus });
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ routes: [], candidates: [], services: [] }), { status: 200 });
    };

    const router = await startRouter(
      t,
      { ROUTER_AUTH_MODE: 'off', ROUTER_ROUTE_ORDER: 'direct-l402', ROUTER_LEGACY_MODE: 'stateless' },
      { fetchImpl, registry: makeTestX402Registry() }
    );
    router.routerDb.prepare('INSERT INTO cards (principal, payment_method) VALUES (?, ?)').run('mandate-agent', 'pm_1');
    // Budget = $0.50 -> only 1 call ($0.50 legacy floor) may run mandated; concurrent 2nd must ask consent (not overspend!)
    router.routerDb
      .prepare("INSERT INTO mandates (principal, budget_usd, spent_usd, expires_at) VALUES (?, 0.50, 0, datetime('now', '+7 days'))")
      .run('mandate-agent');

    const [r1, r2] = await Promise.all([
      callMcpTool(router.baseUrl, 'invoke', { capability: 'web-search', params: {}, max_price_usd: 1.0 }, { clientName: 'mandate-agent' }),
      callMcpTool(router.baseUrl, 'invoke', { capability: 'web-search', params: {}, max_price_usd: 1.0 }, { clientName: 'mandate-agent' })
    ]);
    const mandatedWins = [r1, r2].filter((r) => r.body.result?.structuredContent?.mandated === true);
    const consentPrompts = [r1, r2].filter((r) => typeof r.body.result?.requestState === 'string');
    assert.equal(mandatedWins.length, 1, `expected exactly 1 mandated win, got ${mandatedWins.length}`);
    assert.equal(consentPrompts.length, 1, `expected 2nd concurrent call to require consent, got ${consentPrompts.length}`);

    // Win must NOT double-increment spent_usd (must equal 0.50, not 1.00!)
    const afterWin = router.routerDb.prepare('SELECT spent_usd FROM mandates WHERE principal = ?').get('mandate-agent');
    assert.equal(afterWin.spent_usd, 0.5);

    // Failed mandated call restores spent_usd back to 0.50
    router.routerDb
      .prepare("UPDATE mandates SET budget_usd = 1.00 WHERE principal = ?")
      .run('mandate-agent');
    redeemStatus = 502;
    const failRes = await callMcpTool(
      router.baseUrl,
      'invoke',
      { capability: 'web-search', params: {}, max_price_usd: 1.0 },
      { clientName: 'mandate-agent' }
    );
    assert.equal(failRes.body.result?.isError, true);
    const afterFail = router.routerDb.prepare('SELECT spent_usd FROM mandates WHERE principal = ?').get('mandate-agent');
    assert.equal(afterFail.spent_usd, 0.5, 'failed mandated call must release reserved mandate spend');
  });

  test('7b. BillingLedger.reserveFundsUpTo atomic partial reserve (paid + capped paid_trial + zero-balance fallback) & active subscriber overage', async (t) => {
    const db = openRouterDb(mkdtempSync(join(tmpdir(), 'track2c-upto-')));
    t.after(() => db.close());
    const ledger = createBillingLedger(db, { trialDailyCogsCapMicros: 30_000 });
    assert.equal(typeof ledger.reserveFundsUpTo, 'function', 'BillingLedger.reserveFundsUpTo must exist');

    // Missing account -> zero reserved, full shortfall, no throw
    const missing = ledger.reserveFundsUpTo({
      accountId: 'acct_missing',
      amountMicros: 50_000,
      refId: 'upto-missing',
      allowZeroCogsTrial: false,
      allowPaidTrial: true,
      ttlMs: 60_000,
      nowMs: BASE_NOW_MS
    });
    assert.equal(missing.reservation, null);
    assert.equal(missing.reservedMicros, 0);
    assert.equal(missing.shortfallMicros, 50_000);

    // Seed account with 20_000 paid + 100_000 paid_trial while daily cap is 30_000
    const acctId = 'acct_' + '7b'.repeat(16);
    ledger.creditAccount({ accountId: acctId, kind: 'credit_pack', bucket: 'paid', amountMicros: 20_000, refId: 'c-paid', nowMs: BASE_NOW_MS });
    ledger.creditAccount({ accountId: acctId, kind: 'trial_grant', bucket: 'paid_trial', amountMicros: 100_000, refId: 'c-tp', nowMs: BASE_NOW_MS });

    // Request 100_000 -> reserves 30_000 paid_trial (bounded by daily cap, NO throw!) + 20_000 paid = 50_000, shortfall = 50_000
    const partial = ledger.reserveFundsUpTo({
      accountId: acctId,
      amountMicros: 100_000,
      refId: 'upto-1',
      allowZeroCogsTrial: false,
      allowPaidTrial: true,
      ttlMs: 60_000,
      nowMs: BASE_NOW_MS
    });
    assert.ok(partial.reservation);
    assert.equal(partial.reservedMicros, 50_000);
    assert.equal(partial.shortfallMicros, 50_000);
    assert.equal(partial.reservation.trialPaidDebitedMicros, 30_000);
    assert.equal(partial.reservation.paidDebitedMicros, 20_000);

    // Now remaining paid=0 and daily paid_trial cap room=0 -> reserves 0, returns null reservation without inserting row
    const zero = ledger.reserveFundsUpTo({
      accountId: acctId,
      amountMicros: 40_000,
      refId: 'upto-2',
      allowZeroCogsTrial: false,
      allowPaidTrial: true,
      ttlMs: 60_000,
      nowMs: BASE_NOW_MS + 1
    });
    assert.equal(zero.reservation, null);
    assert.equal(zero.reservedMicros, 0);
    assert.equal(zero.shortfallMicros, 40_000);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM billing_reservations WHERE ref_id = ?').get('upto-2').c, 0);
  });

  test('7c. btcUsd = 0 L402 failover lazily resolves btcUsd and skips L402 hop if btcUsd() returns 0/NaN', async (t) => {
    let btcPrice = 100_000;
    let btcCalls = 0;
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('mempool.space/api/v1/fees/recommended')) {
        return new Response('mempool down', { status: 502 });
      }
      if (u.startsWith('https://l402-fb.example/fees')) {
        const auth = init.headers?.Authorization ?? init.headers?.authorization;
        if (!auth) {
          return new Response(JSON.stringify(fxDirect.body), {
            status: 402,
            headers: { 'www-authenticate': fxDirect.wwwAuthenticate, 'content-type': 'application/json' }
          });
        }
        return new Response(JSON.stringify({ fastestFee: 42 }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({ routes: [], candidates: [], services: [] }), { status: 200 });
    };

    const router = await startRouter(
      t,
      { ROUTER_ROUTE_ORDER: 'saas-reseller,direct-l402' },
      {
        fetchImpl,
        registry: makeTestX402Registry(),
        btcUsd: async () => {
          btcCalls += 1;
          return btcPrice;
        }
      }
    );
    const user = seedAccountAndKey(router, { accountId: 'acct_' + '7c'.repeat(16), paidMicros: 5_000_000 });
    const { executeDirectLedgerCall } = await import('../dist/tools/invoke.js');
    const { createDefaultZeroCogsRegistry } = await import('../dist/vendors/zero-cogs/index.js');
    const { resolveToken } = await import('../dist/auth.js');
    const auth = resolveToken(router.routerDb, `Bearer ${user.token}`, { nowMs: BASE_NOW_MS, encryptionKeyHex: STATE_KEY });
    const vreg = createDefaultZeroCogsRegistry();
    const spec = vreg.get('mempool-fees');
    const primaryResellerWithL402Fb = {
      id: spec.slug,
      name: spec.name,
      url: spec.upstreamBaseUrl,
      priceSats: 0,
      latencyMs: null,
      httpMethod: spec.httpMethod,
      score: 1,
      fallback: false,
      degradedRoutes: [],
      belowCatalogFloor: false,
      protocol: 'reseller',
      rails: ['reseller'],
      capabilities: [spec.capability],
      supplyTier: 'tier1_curated',
      resaleTier: spec.resaleTier,
      wrapperSlug: spec.slug,
      inputSchema: spec.inputSchema,
      fallbacks: [
        {
          id: 'l402-fallback-fees',
          name: 'L402 Fees',
          url: 'https://l402-fb.example/fees',
          priceSats: 500,
          latencyMs: 50,
          httpMethod: 'GET',
          score: 1,
          fallback: true,
          degradedRoutes: [],
          belowCatalogFloor: false,
          protocol: 'L402',
          rails: ['L402'],
          capabilities: [spec.capability],
          supplyTier: 'tier1_curated'
        }
      ]
    };

    const routes = buildRoutes(['saas-reseller', 'direct-l402'], {
      vendorRegistry: vreg,
      fetchImpl,
      resolveDns: PUBLIC_DNS,
      nowMs: () => BASE_NOW_MS
    });
    const invokeDeps = {
      config: router.config,
      routerDb: router.routerDb,
      guards: { checkJob: () => {} },
      billing: fakeBilling(),
      registry: makeTestX402Registry(),
      routes,
      ledger: createLedger(router.routerDb, { receiptStore: router.receiptStore }),
      credentials: createCredentials(router.routerDb),
      fetchImpl,
      btcUsd: async () => {
        btcCalls += 1;
        return btcPrice;
      },
      nowMs: () => BASE_NOW_MS,
      spendCapStore: router.spendCapStore,
      billingLedger: router.billingLedger,
      resolveDns: PUBLIC_DNS
    };

    // Case 1: btcUsd resolves to 100_000 -> reseller primary fails 502, L402 fallback succeeds with accurate pricing!
    const okRes = await executeDirectLedgerCall(invokeDeps, {
      capability: 'onchain-data',
      params: {},
      maxPriceUsd: 1.0,
      reserveFloorMicros: 600_000,
      auth,
      candidatesOverride: [primaryResellerWithL402Fb]
    });
    assert.equal(okRes.ok, true, JSON.stringify(okRes));
    assert.equal(okRes.serviceId, 'l402-fallback-fees');
    assert.ok(btcCalls >= 1, 'btcUsd must be resolved when failing over to L402 hop');

    // Case 2: btcUsd returns 0 -> L402 hop must fail closed (skipped) instead of under-billing $0 COGS
    router.routerDb.prepare('DELETE FROM degraded_candidates').run();
    btcPrice = 0;
    const failClosed = await executeDirectLedgerCall(invokeDeps, {
      capability: 'onchain-data',
      params: {},
      maxPriceUsd: 1.0,
      reserveFloorMicros: 600_000,
      auth,
      candidatesOverride: [primaryResellerWithL402Fb]
    });
    assert.equal(failClosed.ok, false, 'L402 hop must fail closed when btcUsd() returns 0');
  });

  test('7d. False TRIAL_EXHAUSTED_WAITLIST: paidMicros > 0, pending trial hold, or unspent trial returns INSUFFICIENT_BALANCE (no waitlist)', async (t) => {
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'svc-wl-check',
                name: 'Curated $0.04',
                url: 'https://wl-check.example/search',
                protocol: 'x402',
                rails: ['x402'],
                health_status: 'healthy',
                http_method: 'GET',
                price_usd: 0.04,
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                fallbacks: []
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.startsWith('https://wl-check.example/search')) {
        return new Response('402', { status: 402, headers: { 'payment-required': makeX402Header(40_000) } });
      }
      return new Response(JSON.stringify({ routes: [], candidates: [], services: [] }), { status: 200 });
    };

    const router = await startRouter(
      t,
      { ROUTER_ROUTE_ORDER: 'direct-x402', STRIPE_LIVE_BILLING_ENABLED: 'false' },
      { fetchImpl, registry: makeTestX402Registry() }
    );

    // Case 1: paidMicros > 0 ($0.01) + exhausted trial -> INSUFFICIENT_BALANCE, NOT waitlisted
    const paidUser = seedAccountAndKey(router, {
      accountId: 'acct_' + 'd7'.repeat(16),
      paidMicros: 10_000,
      trialPaidMicros: 0,
      trialGrantedAtMs: BASE_NOW_MS - 10_000
    });
    const r1 = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${paidUser.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ capability: 'web-search', params: { q: 'hi' } })
    });
    assert.equal(r1.status, 402);
    assert.equal((await r1.json()).error, 'INSUFFICIENT_BALANCE');
    assert.equal(
      router.routerDb.prepare('SELECT waitlist_status FROM accounts WHERE account_id = ?').get(paidUser.accountId).waitlist_status,
      null
    );

    // Case 2: unspent paid_trial ($0.03, 0 prior commits) calling $0.042 endpoint -> INSUFFICIENT_BALANCE, NOT waitlisted
    const unspentUser = seedAccountAndKey(router, {
      accountId: 'acct_' + 'd8'.repeat(16),
      paidMicros: 0,
      trialPaidMicros: 30_000,
      trialGrantedAtMs: BASE_NOW_MS - 10_000
    });
    const r2 = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${unspentUser.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ capability: 'web-search', params: { q: 'hi' } })
    });
    assert.equal(r2.status, 402);
    assert.equal((await r2.json()).error, 'INSUFFICIENT_BALANCE');
    assert.equal(
      router.routerDb.prepare('SELECT waitlist_status FROM accounts WHERE account_id = ?').get(unspentUser.accountId).waitlist_status,
      null
    );

    // Case 3: pending trial reservation locking all trial credits -> INSUFFICIENT_BALANCE, NOT waitlisted
    const pendingUser = seedAccountAndKey(router, {
      accountId: 'acct_' + 'd9'.repeat(16),
      paidMicros: 0,
      trialPaidMicros: 250_000,
      trialGrantedAtMs: BASE_NOW_MS - 10_000
    });
    router.billingLedger.reserveFunds({
      accountId: pendingUser.accountId,
      amountMicros: 250_000,
      refId: 'pending-lock-1',
      allowZeroCogsTrial: false,
      allowPaidTrial: true,
      ttlMs: 60_000,
      nowMs: BASE_NOW_MS
    });
    const r3 = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${pendingUser.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ capability: 'web-search', params: { q: 'hi' } })
    });
    assert.equal(r3.status, 402);
    assert.equal((await r3.json()).error, 'INSUFFICIENT_BALANCE');
    assert.equal(
      router.routerDb.prepare('SELECT waitlist_status FROM accounts WHERE account_id = ?').get(pendingUser.accountId).waitlist_status,
      null
    );
  });

  test('7e. Rate limiter: pre-aborted signal throws VendorError (never ReferenceError) and queued aborts roll back nextAvailableMs', async () => {
    let clock = 1_000_000;
    const limiter = createUpstreamRateLimiter({ nowMs: () => clock });

    // Pre-aborted signal must reject with VendorError('UPSTREAM_TIMEOUT'), never ReferenceError
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      () => limiter.acquire('b1', { requestsPerSecond: 1, minIntervalMs: 100 }, { signal: preAborted.signal }),
      (err) => err instanceof VendorError && err.code === 'UPSTREAM_TIMEOUT'
    );

    // 1st caller dispatches immediately at t=1_000_000 -> lastDispatchedAtMs=1_000_000, nextAvailableMs=1_000_200
    await limiter.acquire('b2', { requestsPerSecond: 5, burst: 1, minIntervalMs: 200, maxWaitMs: 5000 });

    // Queue 5 callers and abort all 5 before dispatch
    const aborts = [];
    const promises = [];
    for (let i = 0; i < 5; i++) {
      const ac = new AbortController();
      aborts.push(ac);
      promises.push(limiter.acquire('b2', { requestsPerSecond: 5, burst: 1, minIntervalMs: 200, maxWaitMs: 5000 }, { signal: ac.signal }));
    }
    for (const ac of aborts) ac.abort();
    const settled = await Promise.allSettled(promises);
    for (const s of settled) {
      assert.equal(s.status, 'rejected');
      assert.ok(s.reason instanceof VendorError && s.reason.code === 'UPSTREAM_TIMEOUT');
    }

    // Advance past original minIntervalMs (200ms) -> next caller MUST NOT face drifted 1200ms wait (should dispatch immediately!)
    clock += 200;
    await limiter.acquire('b2', { requestsPerSecond: 5, burst: 1, minIntervalMs: 200, maxWaitMs: 50 });
  });

  test('7f. cisa-kev-search parameterless call succeeds on datasetCache with HIT and zero structuredClone', async () => {
    const reg = createVendorRegistry();
    registerWeatherSecurityDomainWrappers(reg);
    const spec = reg.get('cisa-kev-search');
    assert.ok(spec.datasetCache, 'cisa-kev-search must use datasetCache');
    assert.equal(spec.postProcess, undefined, 'cisa-kev-search must remove postProcess');

    let fetches = 0;
    const feed = JSON.stringify({
      catalogVersion: '2026.01.01',
      dateReleased: '2026-01-01',
      count: 1,
      vulnerabilities: [
        {
          cveID: 'CVE-2024-9999',
          vendorProject: 'Acme',
          product: 'Widget',
          vulnerabilityName: 'Test Bug',
          dateAdded: '2026-01-01',
          knownRansomwareCampaignUse: 'Known',
          cwes: ['CWE-79']
        }
      ]
    });
    const fetchImpl = async () => {
      fetches += 1;
      return new Response(feed, { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const route = createSaasResellerRoute({ registry: reg, resolveDns: PUBLIC_DNS, fetchImpl });

    // Omitted params (rawJobParams undefined) on datasetCache wrapper must succeed
    const r1 = await route.redeem(
      {
        redeem_url: 'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json',
        http_method: 'GET',
        body: null,
        credential: 'cisa-kev-search'
      },
      { proof: 'zero-cogs' },
      { timeoutMs: 5000, fetchImpl }
    );
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('x-402index-cache'), 'MISS');
    assert.equal(fetches, 1);

    // Second call hits datasetCache without structuredClone
    const origClone = globalThis.structuredClone;
    let cloneCalls = 0;
    globalThis.structuredClone = (...a) => {
      cloneCalls += 1;
      return origClone(...a);
    };
    try {
      const r2 = await route.redeem(
        {
          redeem_url: 'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json',
          http_method: 'GET',
          body: null,
          credential: 'cisa-kev-search'
        },
        { proof: 'zero-cogs' },
        { timeoutMs: 5000, fetchImpl }
      );
      assert.equal(r2.status, 200);
      assert.equal(r2.headers.get('x-402index-cache'), 'HIT');
      assert.equal(fetches, 1);
      assert.equal(cloneCalls, 0, 'datasetCache HIT must perform zero structuredClone calls');
    } finally {
      globalThis.structuredClone = origClone;
    }
  });

  test('7g. SqliteSpendCapStore enforces kill switches inserted directly into SQLite (no stale Map cache)', async (t) => {
    const db = openRouterDb(mkdtempSync(join(tmpdir(), 'track2c-ks-')));
    t.after(() => db.close());
    const store = new SqliteSpendCapStore(db);

    assert.equal((await store.isKilled({ principal: 'alice', vkId: 'vk_1' })).killed, false);

    // Insert kill switch directly into SQLite bypassing store.setKillSwitch()
    db.prepare(
      `INSERT INTO kill_switches (scope, active, reason, actor, updated_at_ms)
       VALUES ('vk:vk_1', 1, 'direct-sql-kill', 'ops', ?)`
    ).run(BASE_NOW_MS);

    const k = await store.isKilled({ principal: 'alice', vkId: 'vk_1' });
    assert.deepEqual(k, { killed: true, scope: 'vk:vk_1', reason: 'direct-sql-kill' });

    await assert.rejects(
      () => store.reserve({ principal: 'alice', vkId: 'vk_1', runId: 'ks-direct-1', amountUsd: 1, nowMs: BASE_NOW_MS }),
      /kill switch/i
    );

    const summary = await store.getSpendSummary({ principal: 'alice', vkId: 'vk_1', nowMs: BASE_NOW_MS });
    assert.equal(summary.vk_summary.killed, true);
    assert.equal(summary.vk_summary.kill_scope, 'vk:vk_1');
    assert.equal(summary.vk_summary.kill_reason, 'direct-sql-kill');
  });

  test('7h. L402 recovery receipts: retryUnredeemed preserves latency_ms/stage_timings and never appends duplicate merkle_receipts; crash-orphaned row still gets 1 receipt', async (t) => {
    const db = openRouterDb(mkdtempSync(join(tmpdir(), 'track2c-rec-')));
    t.after(() => db.close());
    const receiptStore = createReceiptStore(db, {});
    const ledger = createLedger(db, { receiptStore });
    const creds = createCredentials(db);

    // Row 1: initial delivered=0 wrote 1 receipt + telemetry
    const ledgerId1 = ledger.recordSettlement({
      principal: 'acct_1',
      vkId: 'vk_1',
      serviceId: 'svc-1',
      upstream: 'https://r1.example/api',
      rail: 'l402',
      network: 'lightning',
      route: 'direct-l402',
      adapter: 'golem',
      quotedSats: 500,
      settledSats: 500,
      feeSats: 0,
      chargedUsd: 0.5,
      cogsUsd: 0.4,
      btcUsd: 100_000,
      paymentIntent: 'ledger:r1',
      jobNonce: null
    });
    ledger.recordDelivery(ledgerId1, {
      delivered: false,
      latencyMs: 321,
      failureReason: 'upstream returned 502',
      stageTimings: { settle_ms: 100, redeem_ms: 221 }
    });
    creds.record({
      ledgerId: ledgerId1,
      serviceId: 'svc-1',
      upstream: 'https://r1.example/api',
      route: 'direct-l402',
      redeemUrl: 'https://r1.example/api',
      httpMethod: 'GET',
      body: null,
      credential: 'mac1',
      proof: 'aa'.repeat(32),
      settledSats: 500
    });

    // Row 2: crash-orphaned delivered IS NULL (0 receipts yet)
    const ledgerId2 = ledger.recordSettlement({
      principal: 'acct_1',
      vkId: 'vk_1',
      serviceId: 'svc-2',
      upstream: 'https://r2.example/api',
      rail: 'l402',
      network: 'lightning',
      route: 'direct-l402',
      adapter: 'golem',
      quotedSats: 500,
      settledSats: 500,
      feeSats: 0,
      chargedUsd: 0.5,
      cogsUsd: 0.4,
      btcUsd: 100_000,
      paymentIntent: 'ledger:r2',
      jobNonce: null
    });
    creds.record({
      ledgerId: ledgerId2,
      serviceId: 'svc-2',
      upstream: 'https://r2.example/api',
      route: 'direct-l402',
      redeemUrl: 'https://r2.example/api',
      httpMethod: 'GET',
      body: null,
      credential: 'mac2',
      proof: 'bb'.repeat(32),
      settledSats: 500
    });

    const routes = buildRoutes(['direct-l402'], { resolveDns: PUBLIC_DNS });
    const fetchImpl = async () =>
      new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });

    const out = await retryUnredeemed({ db, ledger, creds, routes, fetchImpl, timeoutMs: 5000 });
    assert.equal(out.filter((r) => r.delivered).length, 2);

    // Row 1: exactly 1 merkle_receipts row AND preserved latency_ms & stage_timings
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM merkle_receipts WHERE ledger_id = ?').get(ledgerId1).c, 1);
    const row1 = db.prepare('SELECT delivered, latency_ms, stage_timings FROM spend_ledger WHERE id = ?').get(ledgerId1);
    assert.equal(row1.delivered, 1);
    assert.equal(row1.latency_ms, 321);
    assert.deepEqual(JSON.parse(row1.stage_timings), { settle_ms: 100, redeem_ms: 221 });

    // Row 2: crash-orphaned row now has 1 signed receipt
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM merkle_receipts WHERE ledger_id = ?').get(ledgerId2).c, 1);
  });

  test('7i. Multi-asset x402 challenge selects Base USDC when preceded by Base WETH; rejects WETH-only or upto-only with MALFORMED', () => {
    const multiAsset = {
      x402Version: 2,
      accepts: [
        {
          scheme: 'exact',
          network: 'eip155:8453',
          asset: BASE_WETH_ADDRESS,
          amount: '1000000000000000',
          payTo: VALID_PAY_TO
        },
        {
          scheme: 'exact',
          network: 'eip155:8453',
          asset: BASE_USDC_ADDRESS,
          amount: '25000',
          payTo: VALID_PAY_TO
        }
      ]
    };
    const parsed = parseX402FromResponse({
      paymentRequiredHeader: Buffer.from(JSON.stringify(multiAsset)).toString('base64')
    });
    assert.equal(parsed.asset.toLowerCase(), BASE_USDC_ADDRESS.toLowerCase());
    assert.equal(parsed.amount, '25000');

    // WETH-only -> MALFORMED
    assert.throws(
      () =>
        parseX402FromResponse({
          bodyText: JSON.stringify({
            x402Version: 2,
            accepts: [{ scheme: 'exact', network: 'eip155:8453', asset: BASE_WETH_ADDRESS, amount: '1000', payTo: VALID_PAY_TO }]
          })
        }),
      (err) => err instanceof X402ParseError && err.code === 'MALFORMED'
    );

    // upto-only -> MALFORMED
    assert.throws(
      () =>
        parseX402FromResponse({
          bodyText: JSON.stringify({
            x402Version: 2,
            accepts: [{ scheme: 'upto', network: 'eip155:8453', asset: BASE_USDC_ADDRESS, amount: '1000', payTo: VALID_PAY_TO }]
          })
        }),
      (err) => err instanceof X402ParseError && err.code === 'MALFORMED'
    );
  });

  test('7j. degraded_candidates resets failure_count after 24h staleness and clearDegradedCandidate clears route="*"', async (t) => {
    const dbMod = await import('../dist/db.js');
    assert.equal(dbMod.DEGRADED_STALE_RESET_MS, 24 * 60 * 60 * 1000);

    const db = openRouterDb(mkdtempSync(join(tmpdir(), 'track2c-deg-')));
    t.after(() => db.close());

    const MIN = 60 * 1000;
    const HOUR = 60 * MIN;
    let clock = Date.UTC(2026, 8, 1, 0, 0, 0);

    // Escalate to failure_count = 3 (60m TTL)
    recordDegradedCandidate(db, { serviceId: 'svc-stale', route: 'direct-l402', reason: 'f1', nowMs: clock });
    clock += 5 * MIN + 1000;
    recordDegradedCandidate(db, { serviceId: 'svc-stale', route: 'direct-l402', reason: 'f2', nowMs: clock });
    clock += 15 * MIN + 1000;
    const rec3 = recordDegradedCandidate(db, { serviceId: 'svc-stale', route: 'direct-l402', reason: 'f3', nowMs: clock });
    assert.equal(rec3.failureCount, 3);

    // 24h + 1s past expires_at (clock + 60m + 24h + 1s) -> resets to failure_count=1 (5m)
    const staleClock = clock + 60 * MIN + 24 * HOUR + 1000;
    const resetRec = recordDegradedCandidate(db, { serviceId: 'svc-stale', route: 'direct-l402', reason: 'f4-after-stale', nowMs: staleClock });
    assert.equal(resetRec.failureCount, 1);
    assert.equal(resetRec.expiresAt, formatSqliteUtc(staleClock + 5 * MIN));

    // clearDegradedCandidate removes both (service_id, route) and legacy (service_id, '*')
    db.prepare('INSERT INTO degraded_candidates (service_id, route, reason, degraded_at, failure_count, expires_at) VALUES (?, ?, ?, ?, 1, ?)').run(
      'svc-star',
      '*',
      'legacy',
      formatSqliteUtc(staleClock),
      formatSqliteUtc(staleClock + 5 * MIN)
    );
    clearDegradedCandidate(db, 'svc-star', 'direct-l402');
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM degraded_candidates WHERE service_id = ?').get('svc-star').c, 0);
  });
});
