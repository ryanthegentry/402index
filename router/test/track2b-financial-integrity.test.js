import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { privateKeyToAccount } from 'viem/accounts';
import { createClient, custom } from 'viem';
import { tempo as tempoChain } from 'viem/tempo/chains';

import { loadConfig } from '../dist/config.js';
import { openRouterDb } from '../dist/db.js';
import { createRouterApp } from '../dist/index.js';
import { createBillingLedger } from '../dist/billing/ledger.js';
import { SqliteSpendCapStore, LUA_SCRIPTS, RedisSpendCapStore } from '../dist/spend-caps.js';
import { issueVerificationKey } from '../dist/auth.js';
import { createMockSignerProvider } from '../dist/settlement/signer.js';
import { createX402Settlement, BASE_USDC_ADDRESS } from '../dist/settlement/x402.js';
import { createMppTempoSettlement, TEMPO_CHAIN_ID, TEMPO_USDC_E_ADDRESS } from '../dist/settlement/mpp-tempo.js';
import { createGolemHttpSettlement } from '../dist/settlement/golem-http.js';
import { createGolemSettlement } from '../dist/settlement/golem.js';
import { SettlementError } from '../dist/settlement/index.js';
import { createDefaultZeroCogsRegistry } from '../dist/vendors/zero-cogs/index.js';
import { createVendorRegistry } from '../dist/vendors/registry.js';
import { createSaasResellerRoute } from '../dist/routes/saas-reseller.js';
import { sanitizeBackupText, secretEnvFromConfig } from '../dist/backup.js';
import * as academicHealth from '../dist/vendors/zero-cogs/academic-health.js';
import * as invokeModule from '../dist/tools/invoke.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fx402 = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'l402space-402.json'), 'utf8'));

const STATE_KEY = 'dd'.repeat(32);
const VALID_PAY_TO = '0x85BdB78Ad4C39565F767da6733a071F86BAEDb6b';
const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];
const TEST_SIGNER_KEY = `0x${'11'.repeat(31)}22`;
const TEST_SIGNER_ACCOUNT = privateKeyToAccount(TEST_SIGNER_KEY);
const SYNTHETIC_SK_TEST = 'sk_test_local-only';
const TEST_WEBHOOK_SECRET = 'test-track2b-webhook-signing-secret';
const BASE_NOW_MS = 1_750_000_000_000;

function b64Json(obj, { url = false } = {}) {
  const s = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
  return url ? s.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') : s;
}

function makeX402ChallengeHeader(amountMicros, maxTimeoutSeconds = 300) {
  return b64Json({
    x402Version: 2,
    resource: { url: 'https://api.example.com/v1/search' },
    accepts: [
      {
        scheme: 'exact',
        network: 'eip155:8453',
        asset: BASE_USDC_ADDRESS,
        amount: String(amountMicros),
        payTo: VALID_PAY_TO,
        maxTimeoutSeconds,
        extra: { name: 'USD Coin', version: '2' }
      }
    ]
  });
}

async function startRouter(t, envOverrides = {}, overrides = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'track2b-router-'));
  const cfg = loadConfig({
    ROUTER_DATA_DIR: dataDir,
    ROUTER_STATE_KEY: STATE_KEY,
    SETTLEMENT_ADAPTER: 'mock',
    ROUTER_AUTH_MODE: 'required',
    ...envOverrides
  });
  const appBundle = createRouterApp(cfg, {
    resolveDns: PUBLIC_DNS,
    ...overrides
  });
  const server = await new Promise((resolve) => {
    const s = appBundle.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  t.after(async () => {
    await appBundle.shutdown();
    await new Promise((resolve) => server.close(resolve));
  });
  return { ...appBundle, cfg, port, baseUrl: `http://127.0.0.1:${port}` };
}

function seedAccountAndKey(router, { accountId, paidMicros = 0, stripeCustomerId = null, frozenAtMs = null }) {
  const now = BASE_NOW_MS;
  router.routerDb
    .prepare(
      `INSERT INTO accounts (account_id, account_token_hash, stripe_customer_id, frozen_at_ms, created_at_ms, updated_at_ms)
       VALUES (?, NULL, ?, ?, ?, ?)`
    )
    .run(accountId, stripeCustomerId, frozenAtMs, now, now);
  router.routerDb
    .prepare(
      `INSERT OR IGNORE INTO account_balances (account_id, paid_micros, trial_paid_micros, trial_zero_cogs_micros)
       VALUES (?, 0, 0, 0)`
    )
    .run(accountId);
  if (paidMicros > 0) {
    router.billingLedger.creditAccount({
      accountId,
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: paidMicros,
      refId: `seed:${accountId}:${paidMicros}`,
      nowMs: now
    });
  }
  const { vkId, token } = issueVerificationKey(router.routerDb, accountId, {
    encryptionKeyHex: router.cfg.stateKeyHex
  });
  return { accountId, vkId, token };
}

async function signX402Topup({
  packAmountMicros,
  payTo = VALID_PAY_TO,
  nowMs = BASE_NOW_MS,
  validAfterSec,
  validBeforeSec,
  nonce = `0x${createHash('sha256').update(String(Math.random())).digest('hex')}`,
  account = TEST_SIGNER_ACCOUNT,
  domainOverride = null,
  fromOverride = null
}) {
  const nowSec = Math.floor(nowMs / 1000);
  const vAfter = BigInt(validAfterSec ?? nowSec - 30);
  const vBefore = BigInt(validBeforeSec ?? nowSec + 300);
  const domain = domainOverride ?? {
    name: 'USD Coin',
    version: '2',
    chainId: 8453,
    verifyingContract: BASE_USDC_ADDRESS
  };
  const from = fromOverride ?? account.address;
  const signature = await account.signTypedData({
    domain,
    types: {
      TransferWithAuthorization: [
        { name: 'from', type: 'address' },
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' },
        { name: 'validBefore', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' }
      ]
    },
    primaryType: 'TransferWithAuthorization',
    message: {
      from,
      to: payTo,
      value: BigInt(packAmountMicros),
      validAfter: vAfter,
      validBefore: vBefore,
      nonce
    }
  });
  const payloadObj = {
    x402Version: 2,
    accepted: {
      scheme: 'exact',
      network: 'eip155:8453',
      asset: BASE_USDC_ADDRESS,
      amount: String(packAmountMicros),
      payTo,
      maxTimeoutSeconds: 300,
      extra: { name: 'USD Coin', version: '2' }
    },
    payload: {
      signature,
      authorization: {
        from,
        to: payTo,
        value: String(packAmountMicros),
        validAfter: vAfter.toString(),
        validBefore: vBefore.toString(),
        nonce
      }
    }
  };
  return {
    nonce,
    from,
    signature,
    payloadObj,
    header: b64Json(payloadObj)
  };
}

function makeStripeSignature(rawBody, secret = TEST_WEBHOOK_SECRET, ts = Math.floor(BASE_NOW_MS / 1000)) {
  const sig = createHmac('sha256', secret).update(`${ts}.${rawBody}`, 'utf8').digest('hex');
  return `t=${ts},v1=${sig}`;
}

function makeStripeBillingDouble({ meterDelayMs = 0, onMeterCall } = {}) {
  const calls = { meterEventsCreate: [], checkoutCreate: [], customerCreate: [] };
  return {
    calls,
    customers: {
      async create(params) {
        calls.customerCreate.push(params);
        return { id: `cus_t2b_${calls.customerCreate.length}` };
      }
    },
    checkout: {
      sessions: {
        async create(params) {
          calls.checkoutCreate.push(params);
          return {
            id: `cs_test_t2b_${calls.checkoutCreate.length}`,
            url: `https://checkout.stripe.test/session/${calls.checkoutCreate.length}`
          };
        }
      }
    },
    billingPortal: {
      sessions: {
        async create() {
          return { url: 'https://billing.stripe.test/portal' };
        }
      }
    },
    billing: {
      meterEvents: {
        async create(params) {
          calls.meterEventsCreate.push(params);
          if (onMeterCall) await onMeterCall(params);
          if (meterDelayMs > 0) {
            await new Promise((r) => setTimeout(r, meterDelayMs));
          }
          return { identifier: params.identifier };
        }
      }
    },
    charges: { async retrieve() { return { id: 'ch_1' }; } },
    paymentIntents: { async retrieve() { return { id: 'pi_1' }; } },
    webhooks: {
      constructEvent(rawBody, sigHeader, secret) {
        const text = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
        const m = /t=(\d+),v1=([0-9a-f]+)/.exec(String(sigHeader));
        if (!m) throw new Error('invalid signature');
        const expected = createHmac('sha256', secret).update(`${m[1]}.${text}`, 'utf8').digest('hex');
        if (m[2] !== expected) throw new Error('signature mismatch');
        return JSON.parse(text);
      }
    }
  };
}

// =========================================================================
// 1. arXiv XML parser DoS & prototype pollution protection
// =========================================================================
describe('Track 2B.1: arXiv XML parseXmlAttributes loop bound & null-prototype output', () => {
  test('malformed quote/delimiter payloads terminate in < 50ms with Object.create(null) and <= 64 attrs', () => {
    assert.equal(typeof academicHealth.parseXmlAttributes, 'function', 'parseXmlAttributes must be exported');

    const reg = createVendorRegistry();
    academicHealth.registerAcademicHealthWrappers(reg);
    const arxiv = reg.get('arxiv-search');
    const many = Array.from({ length: 200 }, (_, i) => `attr${i}="v${i}"`).join(' ');
    const feedXml =
      `<feed><entry foo'bar>baz'="1"><id>https://arxiv.org/abs/2401.00001</id><title>Ok</title>` +
      `<link foo'bar>baz'="1" href="https://arxiv.org/pdf/2401.00001" type="application/pdf"/></entry></feed>`;

    const t0 = performance.now();
    const a1 = academicHealth.parseXmlAttributes(` foo'bar>baz'="1"`);
    const a2 = academicHealth.parseXmlAttributes('>>>===///');
    const a3 = academicHealth.parseXmlAttributes('__proto__="polluted" constructor="bad" href="https://arxiv.org/abs/1"');
    const a4 = academicHealth.parseXmlAttributes(many);
    const parsed = arxiv.parseResponse(
      { status: 200, headers: new Headers(), url: 'https://export.arxiv.org/api/query' },
      feedXml,
      { query: 'test', offset: 0 }
    );
    const elapsed = performance.now() - t0;

    assert.ok(elapsed < 50, `Expected < 50ms, took ${elapsed}ms`);
    assert.equal(Object.getPrototypeOf(a1), null);
    assert.equal(Object.getPrototypeOf(a2), null);
    assert.equal(Object.getPrototypeOf(a3), null);
    assert.equal(a3.href, 'https://arxiv.org/abs/1');
    assert.ok(Object.keys(a4).length <= 64, `Expected <= 64 attributes, got ${Object.keys(a4).length}`);
    assert.equal(parsed.returned, 1);
  });
});

// =========================================================================
// 2. Failover reservation headroom & refund accounting
// =========================================================================
describe('Track 2B.2: Failover headroom, spendCapStore shrink, overage headroom, handleRetry & refund accounting', () => {
  test('/v1/route/web-search and /v1/route/web-scrape reserve catalog headroom so pricier in-budget fallback succeeds (not OVER_MAX)', async (t) => {
    const signer = createMockSignerProvider();
    let nowMs = BASE_NOW_MS;
    const paidTargets = [];

    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/capabilities/web-search/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'search-cheap',
                name: 'Cheap Search',
                url: 'https://cheap-search.example/search',
                protocol: 'x402',
                rails: ['x402'],
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.01,
                authority_score: 90,
                delivery_verified: true,
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated'
              },
              {
                id: 'search-pricy',
                name: 'Pricier Search',
                url: 'https://pricier-search.example/search',
                protocol: 'x402',
                rails: ['x402'],
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.05,
                authority_score: 80,
                delivery_verified: true,
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated'
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/capabilities/web-scraping/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'scrape-cheap',
                name: 'Cheap Scrape',
                url: 'https://cheap-scrape.example/scrape',
                protocol: 'x402',
                rails: ['x402'],
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.01,
                authority_score: 90,
                delivery_verified: true,
                capabilities: ['web-scraping'],
                supply_tier: 'tier1_curated'
              },
              {
                id: 'scrape-pricy',
                name: 'Pricier Scrape',
                url: 'https://pricier-scrape.example/scrape',
                protocol: 'x402',
                rails: ['x402'],
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.05,
                authority_score: 80,
                delivery_verified: true,
                capabilities: ['web-scraping'],
                supply_tier: 'tier1_curated'
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      const hdrs = new Headers(init.headers || {});
      const hasPay = hdrs.has('payment-signature') || hdrs.has('x-payment');
      if (u.startsWith('https://cheap-search.example/') || u.startsWith('https://cheap-scrape.example/')) {
        if (!hasPay) {
          return new Response('Payment Required', {
            status: 402,
            headers: { 'payment-required': makeX402ChallengeHeader(10_000) }
          });
        }
        paidTargets.push(u);
        return new Response('upstream boom', { status: 502 });
      }
      if (u.startsWith('https://pricier-search.example/')) {
        if (!hasPay) {
          return new Response('Payment Required', {
            status: 402,
            headers: { 'payment-required': makeX402ChallengeHeader(50_000) }
          });
        }
        paidTargets.push(u);
        return new Response(JSON.stringify({ results: [{ title: 'Winner', url: 'https://example.org', snippet: 'ok' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u.startsWith('https://pricier-scrape.example/')) {
        if (!hasPay) {
          return new Response('Payment Required', {
            status: 402,
            headers: { 'payment-required': makeX402ChallengeHeader(50_000) }
          });
        }
        paidTargets.push(u);
        return new Response(JSON.stringify({ markdown: '# Scraped OK', title: 'OK' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      throw new Error(`unexpected fetch ${u}`);
    };

    const router = await startRouter(
      t,
      {
        ROUTER_ROUTE_ORDER: 'direct-x402,saas-reseller',
        ROUTER_SPREAD_BPS: '500'
      },
      {
        nowMs: () => nowMs,
        fetchImpl,
        signerProvider: signer
      }
    );

    const user = seedAccountAndKey(router, {
      accountId: 'acct_' + 'a1'.repeat(16),
      email: 'headroom@example.com',
      paidMicros: 500_000
    });

    const searchRes = await fetch(`${router.baseUrl}/v1/route/web-search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}` },
      body: JSON.stringify({ query: 'bitcoin', max_price_usd: 0.25 })
    });
    const searchJson = await searchRes.json();
    assert.equal(searchRes.status, 200, `web-search fallback failed: ${JSON.stringify(searchJson)}`);
    assert.equal(searchJson.provider.service_id, 'search-pricy');
    assert.equal(searchJson.billing.charged_micros, 52_500);

    const scrapeRes = await fetch(`${router.baseUrl}/v1/route/web-scrape`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}` },
      body: JSON.stringify({ url: 'https://example.org', max_price_usd: 0.25 })
    });
    const scrapeJson = await scrapeRes.json();
    assert.equal(scrapeRes.status, 200, `web-scrape fallback failed: ${JSON.stringify(scrapeJson)}`);
    assert.equal(scrapeJson.provider.service_id, 'scrape-pricy');
    assert.equal(scrapeJson.billing.charged_micros, 52_500);
    // Exact balance after 2x $0.0525 charges
    assert.equal(router.billingLedger.getBalance(user.accountId, { nowMs }).paidMicros, 500_000 - 105_000);
  });

  test('spendCapStore shrinks on primary-only fallback, overage subscriber keeps headroom, and all-hops-failed does not inflate refundedUsd', async (t) => {
    const signer = createMockSignerProvider();
    let nowMs = BASE_NOW_MS;
    const stripeDouble = makeStripeBillingDouble();
    let mode = 'primary-only-shrink';

    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/capabilities/web-search/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'svc-p1',
                name: 'Primary',
                url: 'https://p1.example/search',
                protocol: 'x402',
                rails: ['x402'],
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.01,
                authority_score: 90,
                delivery_verified: true,
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated'
              },
              {
                id: 'svc-fb1',
                name: 'Fallback',
                url: 'https://fb1.example/search',
                protocol: 'x402',
                rails: ['x402'],
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.05,
                authority_score: 80,
                delivery_verified: true,
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated'
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      const hdrs = new Headers(init.headers || {});
      const hasPay = hdrs.has('payment-signature') || hdrs.has('x-payment');
      if (u.startsWith('https://p1.example/')) {
        if (!hasPay) {
          return new Response('402', { status: 402, headers: { 'payment-required': makeX402ChallengeHeader(10_000) } });
        }
        if (mode === 'primary-only-shrink') {
          return new Response(JSON.stringify({ results: [{ title: 'P1', url: 'https://p1.example', snippet: 'ok' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        return new Response('fail p1', { status: 502 });
      }
      if (u.startsWith('https://fb1.example/')) {
        if (!hasPay) {
          return new Response('402', { status: 402, headers: { 'payment-required': makeX402ChallengeHeader(50_000) } });
        }
        if (mode === 'overage-headroom') {
          return new Response(JSON.stringify({ results: [{ title: 'FB1', url: 'https://fb1.example', snippet: 'ok' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        return new Response('fail fb1', { status: 502 });
      }
      throw new Error(`unexpected fetch ${u}`);
    };

    const router = await startRouter(
      t,
      {
        ROUTER_ROUTE_ORDER: 'direct-x402,saas-reseller',
        ROUTER_SPREAD_BPS: '500',
        STRIPE_SECRET_KEY: SYNTHETIC_SK_TEST,
        STRIPE_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
        STRIPE_TEST_BILLING_ENABLED: 'true',
        STRIPE_PRICE_OVERAGE: 'price_overage_test'
      },
      {
        nowMs: () => nowMs,
        fetchImpl,
        signerProvider: signer,
        stripeBillingImpl: stripeDouble
      }
    );

    // Sub-case A: non-subscriber with only $0.02 balance (enough for primary $0.0105, less than $0.0525 headroom)
    // spendCapStore must shrink from 52_500 down to 10_500 before settlement
    const shrinkUser = seedAccountAndKey(router, {
      accountId: 'acct_' + 'b1'.repeat(16),
      email: 'shrink@example.com',
      paidMicros: 20_000
    });
    const resA = await fetch(`${router.baseUrl}/v1/route/web-search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${shrinkUser.token}` },
      body: JSON.stringify({ query: 'shrink', max_price_usd: 0.25 })
    });
    assert.equal(resA.status, 200);
    const spendRowA = router.routerDb
      .prepare('SELECT reserved_micros, actual_micros FROM spend_reservations WHERE principal = ? ORDER BY created_at_ms DESC LIMIT 1')
      .get(shrinkUser.accountId);
    assert.equal(spendRowA.reserved_micros, 10_500, 'spendCapStore should shrink to primary-only 10_500');
    assert.equal(spendRowA.actual_micros, 10_500);

    // Sub-case B: active overage subscriber with $0.02 balance keeps failover headroom and succeeds on $0.0525 fallback
    mode = 'overage-headroom';
    const ovgUser = seedAccountAndKey(router, {
      accountId: 'acct_' + 'b2'.repeat(16),
      email: 'ovghead@example.com',
      paidMicros: 20_000,
      stripeCustomerId: 'cus_ovg_headroom'
    });
    router.routerDb
      .prepare(
        `INSERT INTO account_subscriptions (subscription_id, account_id, stripe_customer_id, plan_id, status, updated_at_ms)
         VALUES ('sub_ovg_head', ?, 'cus_ovg_headroom', 'starter', 'active', ?)`
      )
      .run(ovgUser.accountId, nowMs);

    const resB = await fetch(`${router.baseUrl}/v1/route/web-search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ovgUser.token}` },
      body: JSON.stringify({ query: 'overage-fb', max_price_usd: 0.25 })
    });
    const jsonB = await resB.json();
    assert.equal(resB.status, 200, `overage failover failed: ${JSON.stringify(jsonB)}`);
    assert.equal(jsonB.provider.service_id, 'svc-fb1');
    assert.equal(router.billingLedger.getBalance(ovgUser.accountId, { nowMs }).paidMicros, 0);
    const ovgRow = router.routerDb
      .prepare('SELECT amount_micros FROM stripe_overage_meter_events WHERE account_id = ?')
      .get(ovgUser.accountId);
    assert.equal(ovgRow.amount_micros, 52_500 - 20_000);

    // Sub-case C: all-hops-failed with huge max_price_usd (50) and no catalog price -> refundedUsd must be attempted hop (not $50)
    mode = 'all-fail';
    const failUser = seedAccountAndKey(router, {
      accountId: 'acct_' + 'b3'.repeat(16),
      email: 'allfail@example.com',
      paidMicros: 100_000_000
    });
    const resC = await fetch(`${router.baseUrl}/v1/route/web-search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${failUser.token}` },
      body: JSON.stringify({ query: 'allfail', max_price_usd: 50 })
    });
    assert.equal(resC.status, 502);
    const refundEvent = router.routerDb
      .prepare('SELECT refunded_micros FROM refund_events WHERE principal = ? ORDER BY id DESC LIMIT 1')
      .get(failUser.accountId);
    assert.ok(refundEvent, 'expected refund_events row');
    assert.ok(refundEvent.refunded_micros <= 52_500, `refunded_micros inflated to ${refundEvent.refunded_micros}`);
  });

  test('handleRetry preserves primary charged_usd on primary win even when reservedMicros includes failover headroom', async (t) => {
    const signer = createMockSignerProvider();
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/capabilities/web-search/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'retry-p1',
                name: 'Retry Primary',
                url: 'https://retry-p1.example/search',
                protocol: 'x402',
                rails: ['x402'],
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.01,
                authority_score: 90,
                delivery_verified: true,
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated'
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.startsWith('https://retry-p1.example/')) {
        const hdrs = new Headers(init.headers || {});
        if (!hdrs.has('payment-signature') && !hdrs.has('x-payment')) {
          return new Response('402', { status: 402, headers: { 'payment-required': makeX402ChallengeHeader(10_000) } });
        }
        return new Response(JSON.stringify({ answer: 'primary-won' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      throw new Error(`unexpected fetch ${u}`);
    };

    const router = await startRouter(
      t,
      {
        ROUTER_ROUTE_ORDER: 'direct-x402',
        ROUTER_SPREAD_BPS: '500',
        ROUTER_LEGACY_MODE: 'stateless'
      },
      {
        nowMs: () => BASE_NOW_MS,
        fetchImpl,
        signerProvider: signer
      }
    );

    const user = seedAccountAndKey(router, {
      accountId: 'acct_' + 'b9'.repeat(16),
      email: 'retrywin@example.com',
      paidMicros: 500_000
    });

    const callInvokeBearer = async (invokeArgs, extra = {}) => {
      const params = {
        name: 'invoke',
        arguments: invokeArgs,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': { elicitation: {} }
        },
        ...(extra.requestState ? { requestState: extra.requestState } : {}),
        ...(extra.inputResponses ? { inputResponses: extra.inputResponses } : {})
      };
      const res = await fetch(`${router.baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${user.token}`,
          'mcp-method': 'tools/call',
          'mcp-name': 'invoke'
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params })
      });
      const ctype = res.headers.get('content-type') ?? '';
      if (ctype.includes('text/event-stream')) {
        const text = await res.text();
        const dataLines = text.split('\n').filter((l) => l.startsWith('data:'));
        return JSON.parse(dataLines[dataLines.length - 1].slice(5));
      }
      return res.json();
    };

    // Exercise 2-RT handleColdCall -> pending_jobs -> handleRetry directly via executeLegacyInvoke
    // (MCP Path 3 now executes acct_* <vk>.<macaroon> cold calls single-round-trip per Track 2C)
    const { authContext, resolveToken } = await import('../dist/auth.js');
    const { createGuards } = await import('../dist/guards.js');
    const { createLedger } = await import('../dist/ledger.js');
    const { createCredentials } = await import('../dist/credentials.js');
    const { buildRoutes } = await import('../dist/routes/index.js');
    const { buildRegistry } = await import('../dist/settlement/index.js');
    const resolvedAuth = resolveToken(router.routerDb, `Bearer ${user.token}`, {
      nowMs: BASE_NOW_MS,
      encryptionKeyHex: STATE_KEY
    });
    const legacyDeps = {
      config: router.cfg,
      routerDb: router.routerDb,
      spendCapStore: router.spendCapStore,
      billingLedger: router.billingLedger,
      stripePlans: router.stripePlans,
      guards: createGuards(router.routerDb, { maxSatsPerJob: router.cfg.maxSatsPerJob, maxTotalSats: router.cfg.maxTotalSats }),
      ledger: createLedger(router.routerDb, { receiptStore: router.receiptStore }),
      credentials: createCredentials(router.routerDb),
      billing: { authorize: async () => { throw new Error('unused'); }, capture: async () => ({ status: 'ok' }), void: async () => ({ status: 'ok' }) },
      registry: buildRegistry({ ...router.cfg, signerProvider: signer }),
      routes: buildRoutes(['direct-x402'], { fetchImpl, resolveDns: PUBLIC_DNS, nowMs: () => BASE_NOW_MS }),
      fetchImpl,
      btcUsd: async () => 100_000,
      nowMs: () => BASE_NOW_MS,
      resolveDns: PUBLIC_DNS
    };

    const args = { capability: 'web-search', params: { q: 'retry' }, max_price_usd: 0.25 };
    const cold = await authContext.run(resolvedAuth, () =>
      invokeModule.executeLegacyInvoke(legacyDeps, args, { mcpReq: {} })
    );
    assert.ok(cold?.requestState, JSON.stringify(cold));

    // Simulate headroom reserved > primary charged_usd (0.0105) in billing_reservations & pending_jobs
    const pendingJob = router.routerDb.prepare('SELECT nonce FROM pending_jobs LIMIT 1').get();
    router.routerDb
      .prepare('UPDATE billing_reservations SET reserved_micros = 50000, paid_debited_micros = 50000 WHERE ref_id = ?')
      .run(pendingJob.nonce);
    router.routerDb
      .prepare('UPDATE account_balances SET paid_micros = paid_micros - (50000 - 10500) WHERE account_id = ?')
      .run(user.accountId);
    router.routerDb
      .prepare('UPDATE pending_jobs SET reserved_micros = 50000 WHERE nonce = ?')
      .run(pendingJob.nonce);

    const retry = await authContext.run(resolvedAuth, () =>
      invokeModule.executeLegacyInvoke(legacyDeps, args, {
        mcpReq: {
          requestState: () => cold.requestState,
          inputResponses: { consent: { action: 'accept', content: { approve: true } } }
        }
      })
    );
    assert.ok(!retry?.isError, JSON.stringify(retry));
    assert.equal(retry.structuredContent.charged_usd, 0.0105, 'primary win must charge primary price (0.0105), not reserved ceiling');
    // Balance refunded the difference (50_000 - 10_500 = 39_500) so final balance = 500_000 - 10_500
    assert.equal(router.billingLedger.getBalance(user.accountId, { nowMs: BASE_NOW_MS }).paidMicros, 500_000 - 10_500);
  });
});

// =========================================================================
// 3. execTtlMs >= 480s, monotonic extendReservation, and finalizeWin ordering
// =========================================================================
describe('Track 2B.3: Monotonic extendReservation, execTtlMs >= 480s, and post-charge finalizeWin resilience', () => {
  test('computeExecTtlMs >= 480_000ms and extendReservation is strictly monotonic in SQLite ledger, SQLite spendCapStore, and Redis Lua', async () => {
    assert.equal(typeof invokeModule.computeExecTtlMs, 'function', 'computeExecTtlMs must be exported');
    assert.equal(invokeModule.computeExecTtlMs({ config: { reservationTtlMs: 300_000 } }), 480_000);
    assert.equal(
      invokeModule.computeExecTtlMs({ config: { reservationTtlMs: 300_000 }, redeemTimeoutMs: 300_000, failoverBudgetMs: 400_000 }),
      580_000
    );

    const dataDir = mkdtempSync(join(tmpdir(), 'track2b-monotonic-'));
    const db = openRouterDb(dataDir);
    const ledger = createBillingLedger(db);
    const acctId = 'acct_' + 'c1'.repeat(16);
    ledger.creditAccount({ accountId: acctId, kind: 'credit_pack', bucket: 'paid', amountMicros: 1_000_000, refId: 'seed:mono', nowMs: BASE_NOW_MS });

    // SQLite billing ledger monotonic extend
    const res = ledger.reserveFunds({
      accountId: acctId,
      amountMicros: 100_000,
      refId: 'run-mono-1',
      allowZeroCogsTrial: false,
      ttlMs: 500_000,
      nowMs: BASE_NOW_MS
    });
    const extShorter = ledger.extendReservation({
      refId: 'run-mono-1',
      accountId: acctId,
      ttlMs: 60_000,
      nowMs: BASE_NOW_MS + 10_000
    });
    assert.equal(extShorter.expiresAtMs, res.expiresAtMs, 'ledger extendReservation must never shorten expiresAtMs');
    const dbRow = db.prepare('SELECT expires_at_ms FROM billing_reservations WHERE ref_id = ?').get('run-mono-1');
    assert.equal(dbRow.expires_at_ms, res.expiresAtMs);

    // SQLite spendCapStore monotonic extend
    const spendCaps = new SqliteSpendCapStore(db);
    const scRes = await spendCaps.reserve({
      principal: acctId,
      runId: 'sc-mono-1',
      amountUsd: 0.1,
      nowMs: BASE_NOW_MS,
      ttlMs: 500_000
    });
    const scShorter = await spendCaps.extendReservation({
      principal: acctId,
      runId: 'sc-mono-1',
      amountUsd: 0.05,
      nowMs: BASE_NOW_MS + 10_000,
      ttlMs: 60_000
    });
    assert.equal(scShorter.expiresAtMs, scRes.expiresAtMs, 'SQLite spendCapStore.extendReservation must return monotonic expiresAtMs');
    const scRow = db.prepare('SELECT expires_at_ms FROM spend_reservations WHERE run_id = ?').get('sc-mono-1');
    assert.equal(scRow.expires_at_ms, scRes.expiresAtMs);

    // Redis EXTEND_LUA script + RedisSpendCapStore monotonic return
    assert.match(LUA_SCRIPTS.EXTEND_LUA, /math\.max\(\s*expiresAtMs\s*,\s*newExpiresAtMs\s*\)/);
    const fakeRedisClient = {
      async eval() {
        return ['OK', String(BASE_NOW_MS + 500_000)];
      },
      async hgetall() { return {}; },
      async hset() { return 0; },
      async hdel() { return 0; },
      async smembers() { return []; },
      async close() {}
    };
    const redisStore = new RedisSpendCapStore(fakeRedisClient);
    const rExt = await redisStore.extendReservation({
      principal: acctId,
      runId: 'redis-mono-1',
      amountUsd: 0.05,
      nowMs: BASE_NOW_MS + 10_000,
      ttlMs: 60_000
    });
    assert.equal(rExt.expiresAtMs, BASE_NOW_MS + 500_000, 'RedisSpendCapStore.extendReservation must return Number(res[1])');

    db.close();
  });

  test('slow call past 360s does not expire ledger reservation before commit, and post-commit spendCapStore.commit failure returns 200 without calling release()', async (t) => {
    const signer = createMockSignerProvider();
    let nowMs = BASE_NOW_MS;
    let releaseCalls = 0;

    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/capabilities/web-search/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'slow-svc',
                name: 'Slow Service',
                url: 'https://slow.example/search',
                protocol: 'x402',
                rails: ['x402'],
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.01,
                authority_score: 90,
                delivery_verified: true,
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated'
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.startsWith('https://slow.example/')) {
        const hdrs = new Headers(init.headers || {});
        if (!hdrs.has('payment-signature') && !hdrs.has('x-payment')) {
          return new Response('402', { status: 402, headers: { 'payment-required': makeX402ChallengeHeader(10_000) } });
        }
        // Advance clock by 400s (> old 360s execTtlMs!) while redeeming
        nowMs += 400_000;
        return new Response(JSON.stringify({ results: [{ title: 'Slow OK', url: 'https://slow.example', snippet: 'done' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      throw new Error(`unexpected fetch ${u}`);
    };

    const dataDir = mkdtempSync(join(tmpdir(), 'track2b-finalize-'));
    const tempDb = openRouterDb(dataDir);
    const realSpendCapStore = new SqliteSpendCapStore(tempDb);
    const wrappedSpendCapStore = {
      backend: 'sqlite',
      preflight: (p) => realSpendCapStore.preflight(p),
      reserve: (p) => realSpendCapStore.reserve(p),
      extendReservation: (p) => realSpendCapStore.extendReservation(p),
      commit: async () => {
        throw new Error('simulated transient spendCapStore.commit outage');
      },
      release: async (p) => {
        releaseCalls += 1;
        return realSpendCapStore.release(p);
      },
      checkRefundAbuse: (p) => realSpendCapStore.checkRefundAbuse(p),
      isKilled: (p) => realSpendCapStore.isKilled(p),
      setKillSwitch: (p) => realSpendCapStore.setKillSwitch(p),
      listKillSwitches: (p) => realSpendCapStore.listKillSwitches(p),
      getPrincipalUsageMicros: (p, n) => realSpendCapStore.getPrincipalUsageMicros(p, n),
      getSpendSummary: (p) => realSpendCapStore.getSpendSummary(p),
      close: () => realSpendCapStore.close()
    };

    const router = await startRouter(
      t,
      {
        ROUTER_ROUTE_ORDER: 'direct-x402,saas-reseller',
        ROUTER_SPREAD_BPS: '500'
      },
      {
        nowMs: () => nowMs,
        fetchImpl,
        signerProvider: signer,
        spendCapStore: wrappedSpendCapStore
      }
    );
    t.after(() => { if (tempDb.open) tempDb.close(); });

    const user = seedAccountAndKey(router, {
      accountId: 'acct_' + 'c2'.repeat(16),
      email: 'slow@example.com',
      paidMicros: 100_000
    });

    const res = await fetch(`${router.baseUrl}/v1/route/web-search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}` },
      body: JSON.stringify({ query: 'slow', max_price_usd: 0.25 })
    });
    const body = await res.json();
    assert.equal(res.status, 200, `expected 200 despite spendCapStore.commit failure: ${JSON.stringify(body)}`);
    assert.equal(releaseCalls, 0, 'spendCapStore.release must NOT be called after billingFinalized');
    assert.equal(router.billingLedger.getBalance(user.accountId, { nowMs }).paidMicros, 100_000 - 10_500);
  });
});

// =========================================================================
// 4. x402-topup.ts local EIP-712 verification & durable settlement ledger
// =========================================================================
describe('Track 2B.4: x402-topup EIP-712 local verification, durable settlements, and FinCEN cap retention', () => {
  test('rejects forged signature & future validAfter before cap reservation; persists pending_settlement without raw sig; holds cap on timeout; exact $2,000 ceiling succeeds', async (t) => {
    let nowMs = BASE_NOW_MS;
    const settleCalls = [];
    let nextSettleBehavior = null;

    const router = await startRouter(
      t,
      {
        X402_TOPUP_ENABLED: 'true',
        X402_TOPUP_PAY_TO: VALID_PAY_TO,
        X402_FACILITATOR_URL: 'https://facilitator.example.com'
      },
      {
        nowMs: () => nowMs,
        x402Facilitator: {
          async settle(params) {
            settleCalls.push(params);
            return await nextSettleBehavior(params);
          }
        }
      }
    );

    const user = seedAccountAndKey(router, {
      accountId: 'acct_' + 'd1'.repeat(16),
      email: 'x402topup@example.com',
      paidMicros: 1_900_000_000 // $1,900
    });

    // 1. Forged signature (signed with wrong domain / wrong key) -> 400 before DB write or facilitator call
    const forged = await signX402Topup({
      packAmountMicros: 100_000_000,
      nowMs,
      domainOverride: { name: 'Fake Coin', version: '2', chainId: 8453, verifyingContract: BASE_USDC_ADDRESS }
    });
    const forgedRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${user.token}`,
        'PAYMENT-SIGNATURE': forged.header
      },
      body: JSON.stringify({ pack_id: 'pack_100' })
    });
    assert.equal(forgedRes.status, 400);
    assert.deepEqual(await forgedRes.json(), { ok: false, error: 'INVALID_PAYMENT_SIGNATURE' });
    assert.equal(settleCalls.length, 0);
    assert.equal(router.routerDb.prepare('SELECT COUNT(*) AS n FROM x402_topup_reservations').get().n, 0);
    assert.equal(router.routerDb.prepare('SELECT COUNT(*) AS n FROM x402_topup_settlements').get().n, 0);

    // 2. Future validAfter > nowSec + 60 -> 400 before DB write or facilitator call
    const futureValidAfter = await signX402Topup({
      packAmountMicros: 100_000_000,
      nowMs,
      validAfterSec: Math.floor(nowMs / 1000) + 120
    });
    const futureRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${user.token}`,
        'PAYMENT-SIGNATURE': futureValidAfter.header
      },
      body: JSON.stringify({ pack_id: 'pack_100' })
    });
    assert.equal(futureRes.status, 400);
    assert.equal(settleCalls.length, 0);
    assert.equal(router.routerDb.prepare('SELECT COUNT(*) AS n FROM x402_topup_settlements').get().n, 0);

    // 3. Exact $1,900 + $100 = $2,000 ceiling succeeds without self-double-counting;
    //    inside /settle, x402_topup_settlements row MUST exist with status='pending_settlement' and NO raw signature stored
    const exactOk = await signX402Topup({ packAmountMicros: 100_000_000, nowMs });
    let sawPendingRow = null;
    nextSettleBehavior = async () => {
      sawPendingRow = router.routerDb
        .prepare('SELECT * FROM x402_topup_settlements WHERE payer = ? AND nonce = ?')
        .get(exactOk.from.toLowerCase(), exactOk.nonce.toLowerCase());
      return { success: true, transaction: `0x${'ab'.repeat(32)}`, network: 'eip155:8453', payer: exactOk.from };
    };
    const exactRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${user.token}`,
        'PAYMENT-SIGNATURE': exactOk.header
      },
      body: JSON.stringify({ pack_id: 'pack_100' })
    });
    assert.equal(exactRes.status, 200, 'exact $1,900 + $100 = $2,000 must succeed without double-counting');
    assert.ok(sawPendingRow, 'x402_topup_settlements row must be written BEFORE facilitator /settle');
    assert.equal(sawPendingRow.status, 'pending_settlement');
    assert.equal(JSON.stringify(sawPendingRow).includes(exactOk.signature), false, 'raw signature must never be persisted');

    // 4. Timeout on fresh user with $1,900 balance (seeded >24h ago so stored-value balance cap is isolated) ->
    //    504, transitions to 'uncertain', duplicate nonce returns 409, and subsequent $100 pack is blocked by $2,000 cap!
    const user2 = seedAccountAndKey(router, {
      accountId: 'acct_' + 'd2'.repeat(16),
      email: 'x402timeout@example.com',
      paidMicros: 1_900_000_000
    });
    nowMs += 25 * 60 * 60 * 1000;
    const toSig = await signX402Topup({ packAmountMicros: 100_000_000, nowMs });
    nextSettleBehavior = async () => {
      const e = new Error('facilitator timed out');
      e.name = 'TimeoutError';
      throw e;
    };
    const toRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${user2.token}`,
        'PAYMENT-SIGNATURE': toSig.header
      },
      body: JSON.stringify({ pack_id: 'pack_100' })
    });
    assert.equal(toRes.status, 504);
    const uncertainRow = router.routerDb
      .prepare('SELECT status FROM x402_topup_settlements WHERE payer = ? AND nonce = ?')
      .get(toSig.from.toLowerCase(), toSig.nonce.toLowerCase());
    assert.equal(uncertainRow?.status, 'uncertain');
    assert.equal(
      router.routerDb.prepare("SELECT COUNT(*) AS n FROM x402_topup_reservations WHERE account_id = ? AND status = 'pending'").get(user2.accountId).n,
      0
    );

    // Retry same (payer, nonce) -> 409 without calling facilitator
    const callsBeforeDup = settleCalls.length;
    const dupRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${user2.token}`,
        'PAYMENT-SIGNATURE': toSig.header
      },
      body: JSON.stringify({ pack_id: 'pack_100' })
    });
    assert.equal(dupRes.status, 409);
    assert.equal(settleCalls.length, callsBeforeDup);

    // New nonce for $100 on user2 ($1,900 paid + $100 uncertain = $2,000) -> blocked with 409 cap exceeded!
    const overCapSig = await signX402Topup({ packAmountMicros: 100_000_000, nowMs });
    const overCapRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${user2.token}`,
        'PAYMENT-SIGNATURE': overCapSig.header
      },
      body: JSON.stringify({ pack_id: 'pack_100' })
    });
    assert.equal(overCapRes.status, 409);
    assert.equal((await overCapRes.json()).error, 'CLOSED_LOOP_BALANCE_CAP_EXCEEDED');

    // 5. Explicit { success: false } -> 'failed', cap released, and same nonce is retryable!
    const user3 = seedAccountAndKey(router, {
      accountId: 'acct_' + 'd3'.repeat(16),
      email: 'x402reject@example.com',
      paidMicros: 1_900_000_000
    });
    const rejSig = await signX402Topup({ packAmountMicros: 100_000_000, nowMs });
    nextSettleBehavior = async () => ({ success: false, errorReason: 'insufficient_funds' });
    const rejRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${user3.token}`,
        'PAYMENT-SIGNATURE': rejSig.header
      },
      body: JSON.stringify({ pack_id: 'pack_100' })
    });
    assert.equal(rejRes.status, 402);
    const failedRow = router.routerDb
      .prepare('SELECT status FROM x402_topup_settlements WHERE payer = ? AND nonce = ?')
      .get(rejSig.from.toLowerCase(), rejSig.nonce.toLowerCase());
    assert.equal(failedRow?.status, 'failed');

    // Retry same nonce now succeeds
    nextSettleBehavior = async () => ({ success: true, transaction: `0x${'ef'.repeat(32)}`, network: 'eip155:8453', payer: rejSig.from });
    const retryOk = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${user3.token}`,
        'PAYMENT-SIGNATURE': rejSig.header
      },
      body: JSON.stringify({ pack_id: 'pack_100' })
    });
    assert.equal(retryOk.status, 200);
  });
});

// =========================================================================
// 5. x402 <= 300s bound & push-rail SETTLEMENT_UNCERTAIN + USD failover loss cap
// =========================================================================
describe('Track 2B.5: x402 <= 300s cap, push-rail SETTLEMENT_UNCERTAIN, and ROUTER_MAX_FAILOVER_LOSS_USD', () => {
  test('settlement/x402.ts accepts 300s on sub-second timestamp and rejects > 300s / 0 / NaN before signing', async () => {
    let signCalls = 0;
    const baseSigner = createMockSignerProvider();
    const spySigner = {
      ...baseSigner,
      async signTypedData(chain, data) {
        signCalls += 1;
        return baseSigner.signTypedData(chain, data);
      }
    };
    const adapter = createX402Settlement({ signer: spySigner });
    const nowMs = 1_700_000_000_500;

    const makeReq = ({ maxTimeoutSeconds, expiresAt }) => ({
      rail: 'x402',
      network: 'eip155:8453',
      asset: BASE_USDC_ADDRESS,
      amount: '10000',
      amountSats: null,
      amountUsd: 0.01,
      payTo: VALID_PAY_TO,
      credential: 'x402-v2',
      raw: JSON.stringify({
        x402Version: 2,
        accepted: {
          scheme: 'exact',
          network: 'eip155:8453',
          asset: BASE_USDC_ADDRESS,
          amount: '10000',
          payTo: VALID_PAY_TO,
          ...(maxTimeoutSeconds !== undefined ? { maxTimeoutSeconds } : {})
        }
      }),
      expiresAt
    });

    // Valid 300s on non-zero ms timestamp succeeds and clamps validBefore <= nowSec + 300
    const okRes = await adapter.pay(makeReq({ maxTimeoutSeconds: 300, expiresAt: nowMs + 300_000 }), {
      maxSats: 0,
      maxUsd: 1,
      nowMs
    });
    assert.equal(signCalls, 1);
    const decoded = JSON.parse(Buffer.from(okRes.proof, 'base64').toString('utf8'));
    const validBefore = Number(decoded.payload.authorization.validBefore);
    assert.ok(validBefore - Math.floor(nowMs / 1000) <= 300);

    // Rejects > 300s, 0, non-number, NaN expiresAt, and req.expiresAt > nowMs + 300_000 WITHOUT signing
    const badCases = [
      { maxTimeoutSeconds: 301, expiresAt: null },
      { maxTimeoutSeconds: 0, expiresAt: null },
      { maxTimeoutSeconds: '300', expiresAt: null },
      { maxTimeoutSeconds: 300, expiresAt: Number.NaN },
      { maxTimeoutSeconds: 300, expiresAt: nowMs + 301_000 }
    ];
    for (const c of badCases) {
      await assert.rejects(
        () => adapter.pay(makeReq(c), { maxSats: 0, maxUsd: 1, nowMs }),
        (err) => err instanceof SettlementError && err.code === 'PAY_FAILED'
      );
    }
    assert.equal(signCalls, 1, 'signer.signTypedData must not be called for rejected timeout challenges');
  });

  test('mpp-tempo.ts, golem-http.ts, and golem.ts classify post-dispatch timeouts & 502/503/504 as SETTLEMENT_UNCERTAIN while ECONNREFUSED stays PAY_FAILED', async () => {
    // 1. mpp-tempo.ts withBoundedTimeout -> SETTLEMENT_UNCERTAIN
    const signer = createMockSignerProvider();
    const slowTempoClient = createClient({
      chain: tempoChain,
      transport: custom({
        async request() {
          await new Promise((r) => setTimeout(r, 200));
          return '0x1';
        }
      })
    });
    const mppAdapter = createMppTempoSettlement({
      signer,
      tempoClient: slowTempoClient,
      rpcTimeoutMs: 30
    });
    const mppReq = {
      rail: 'mpp',
      network: 'eip155:4217',
      asset: TEMPO_USDC_E_ADDRESS,
      amount: '10000',
      amountSats: null,
      amountUsd: 0.01,
      payTo: VALID_PAY_TO,
      credential: 'mpp-tempo',
      raw: JSON.stringify({
        id: 'chg-to',
        realm: 'test.example',
        method: 'tempo',
        intent: 'charge',
        request: {
          amount: '10000',
          currency: TEMPO_USDC_E_ADDRESS,
          recipient: VALID_PAY_TO,
          methodDetails: { chainId: TEMPO_CHAIN_ID, feePayer: false }
        }
      }),
      expiresAt: BASE_NOW_MS + 60_000
    };
    await assert.rejects(
      () => mppAdapter.pay(mppReq, { maxSats: 0, maxUsd: 1, nowMs: BASE_NOW_MS }),
      (err) => err instanceof SettlementError && err.code === 'SETTLEMENT_UNCERTAIN'
    );

    // mpp-tempo.ts viem TimeoutError -> SETTLEMENT_UNCERTAIN
    const errTempoClient = createClient({
      chain: tempoChain,
      transport: custom({
        async request() {
          const e = new Error('The request took too long to respond');
          e.name = 'TimeoutError';
          throw e;
        }
      })
    });
    const mppErrAdapter = createMppTempoSettlement({ signer, tempoClient: errTempoClient, rpcTimeoutMs: 5_000 });
    await assert.rejects(
      () => mppErrAdapter.pay(mppReq, { maxSats: 0, maxUsd: 1, nowMs: BASE_NOW_MS }),
      (err) => err instanceof SettlementError && err.code === 'SETTLEMENT_UNCERTAIN'
    );

    // 2. golem-http.ts TimeoutError, AbortError, 502/503/504 -> SETTLEMENT_UNCERTAIN; ECONNREFUSED -> PAY_FAILED
    const invoiceMatch = /invoice="([^"]+)"/.exec(fx402.wwwAuthenticate);
    assert.ok(invoiceMatch, 'expected invoice in l402space-402.json fixture');
    const invoice = invoiceMatch[1];
    const golemTimeout = createGolemHttpSettlement({
      baseUrl: 'https://golem.example',
      apiKey: 'test-key',
      fetchImpl: async () => {
        const e = new Error('timed out');
        e.name = 'TimeoutError';
        throw e;
      }
    });
    await assert.rejects(
      () => golemTimeout.payInvoice(invoice, { maxSats: 10_000 }),
      (err) => err instanceof SettlementError && err.code === 'SETTLEMENT_UNCERTAIN'
    );

    const golem504 = createGolemHttpSettlement({
      baseUrl: 'https://golem.example',
      apiKey: 'test-key',
      fetchImpl: async () => new Response('<html>504 Gateway Timeout</html>', { status: 504 })
    });
    await assert.rejects(
      () => golem504.payInvoice(invoice, { maxSats: 10_000 }),
      (err) => err instanceof SettlementError && err.code === 'SETTLEMENT_UNCERTAIN'
    );

    const golemRefused = createGolemHttpSettlement({
      baseUrl: 'https://golem.example',
      apiKey: 'test-key',
      fetchImpl: async () => {
        const cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
        const err = new TypeError('fetch failed');
        err.cause = cause;
        throw err;
      }
    });
    await assert.rejects(
      () => golemRefused.payInvoice(invoice, { maxSats: 10_000 }),
      (err) => err instanceof SettlementError && err.code === 'PAY_FAILED'
    );

    // 3. golem.ts CLI_TIMEOUT_MS -> SETTLEMENT_UNCERTAIN
    const fakeCliDir = mkdtempSync(join(tmpdir(), 'track2b-golem-cli-'));
    mkdirSync(join(fakeCliDir, 'dist', 'cli'), { recursive: true });
    writeFileSync(join(fakeCliDir, 'dist', 'cli', 'index.js'), 'setTimeout(() => {}, 10000);\n');
    const golemCli = createGolemSettlement({ golemCliDir: fakeCliDir, timeoutMs: 50 });
    await assert.rejects(
      () => golemCli.payInvoice(invoice, { maxSats: 10_000 }),
      (err) => err instanceof SettlementError && err.code === 'SETTLEMENT_UNCERTAIN'
    );
  });

  test('executeJob records spend_ledger + paid-trial COGS loss on SETTLEMENT_UNCERTAIN and halts failover past ROUTER_MAX_FAILOVER_LOSS_USD', async (t) => {
    let nowMs = BASE_NOW_MS;
    const payCalls = [];

    const uncertainAdapter = {
      name: 'x402-base',
      rails: ['x402'],
      networks: ['eip155:8453'],
      minSats: 0,
      movesRealFunds: true,
      canSettle: (req) => req.rail === 'x402',
      async pay(req) {
        payCalls.push(req.amountUsd);
        throw new SettlementError('SETTLEMENT_UNCERTAIN', 'push rail timed out after broadcast');
      },
      async payInvoice() {
        throw new SettlementError('RAIL_UNAVAILABLE', 'no');
      }
    };

    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('/capabilities/web-search/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'loss-hop-1',
                name: 'Hop 1',
                url: 'https://hop1.example/search',
                protocol: 'x402',
                rails: ['x402'],
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.02,
                authority_score: 90,
                delivery_verified: true,
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated'
              },
              {
                id: 'loss-hop-2',
                name: 'Hop 2',
                url: 'https://hop2.example/search',
                protocol: 'x402',
                rails: ['x402'],
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.02,
                authority_score: 80,
                delivery_verified: true,
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated'
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.startsWith('https://hop1.example/') || u.startsWith('https://hop2.example/')) {
        return new Response('402', { status: 402, headers: { 'payment-required': makeX402ChallengeHeader(20_000) } });
      }
      throw new Error(`unexpected fetch ${u}`);
    };

    const router = await startRouter(
      t,
      {
        ROUTER_ROUTE_ORDER: 'direct-x402,saas-reseller',
        ROUTER_MAX_FAILOVER_LOSS_USD: '0.03'
      },
      {
        nowMs: () => nowMs,
        fetchImpl,
        adapter: uncertainAdapter
      }
    );

    const user = seedAccountAndKey(router, {
      accountId: 'acct_' + 'e1'.repeat(16),
      email: 'loss@example.com'
    });
    // Fund via paid_trial so we verify trial_paid_cogs_losses is also recorded
    router.billingLedger.creditAccount({
      accountId: user.accountId,
      kind: 'trial_grant',
      bucket: 'paid_trial',
      amountMicros: 500_000,
      refId: 'trial:loss-test',
      nowMs
    });

    const res = await fetch(`${router.baseUrl}/v1/route/web-search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}` },
      body: JSON.stringify({ query: 'loss-cap', max_price_usd: 0.5 })
    });
    assert.equal(res.status, 502);
    // Hop 1 lost $0.02; Hop 2 ($0.02) would bring cumulative loss to $0.04 > $0.03 -> MUST NOT pay hop 2!
    assert.equal(payCalls.length, 1, `expected failover halted after 1 uncertain hop, got ${payCalls.length} pay calls`);

    const ledgerRows = router.routerDb
      .prepare('SELECT delivered, cogs_usd, loss_usd, failure_reason FROM spend_ledger WHERE principal = ?')
      .all(user.accountId);
    assert.equal(ledgerRows.length, 1);
    assert.equal(ledgerRows[0].delivered, 0);
    assert.ok(ledgerRows[0].cogs_usd >= 0.019);

    const trialLossRows = router.routerDb
      .prepare('SELECT cogs_micros FROM trial_paid_cogs_losses WHERE account_id = ?')
      .all(user.accountId);
    assert.equal(trialLossRows.length, 1);
    assert.equal(trialLossRows[0].cogs_micros, 20_000);
  });
});

// =========================================================================
// 6. Stripe overage gating, retry scheduler, FinCEN $2,000 cap, amount_paid floor, frozen webhooks
// =========================================================================
describe('Track 2B.6: Stripe overages, retry scheduler shutdown, FinCEN $2,000 cap, amount_paid floor & frozen webhooks', () => {
  test('unset STRIPE_PRICE_OVERAGE blocks overage draws; default retry interval is 60s only when active + price set; stop() interrupts mid-batch', async (t) => {
    // Config defaults
    const cfgInactive = loadConfig({ ROUTER_STATE_KEY: STATE_KEY });
    assert.equal(cfgInactive.stripeOverageRetryIntervalMs, 0);

    const cfgActiveNoPrice = loadConfig({
      ROUTER_STATE_KEY: STATE_KEY,
      STRIPE_TEST_BILLING_ENABLED: 'true',
      STRIPE_SECRET_KEY: SYNTHETIC_SK_TEST
    });
    assert.equal(cfgActiveNoPrice.stripeOverageRetryIntervalMs, 0);

    const cfgActiveWithPrice = loadConfig({
      ROUTER_STATE_KEY: STATE_KEY,
      STRIPE_TEST_BILLING_ENABLED: 'true',
      STRIPE_SECRET_KEY: SYNTHETIC_SK_TEST,
      STRIPE_PRICE_OVERAGE: 'price_overage_123'
    });
    assert.equal(cfgActiveWithPrice.stripeOverageRetryIntervalMs, 60_000);

    const cfgExplicitZero = loadConfig({
      ROUTER_STATE_KEY: STATE_KEY,
      STRIPE_TEST_BILLING_ENABLED: 'true',
      STRIPE_SECRET_KEY: SYNTHETIC_SK_TEST,
      STRIPE_PRICE_OVERAGE: 'price_overage_123',
      STRIPE_OVERAGE_RETRY_INTERVAL_MS: '0'
    });
    assert.equal(cfgExplicitZero.stripeOverageRetryIntervalMs, 0);

    // Unset STRIPE_PRICE_OVERAGE blocks $0-balance subscriber overage draw
    const routerNoPrice = await startRouter(t, {
      ROUTER_ROUTE_ORDER: 'saas-reseller',
      STRIPE_TEST_BILLING_ENABLED: 'true',
      STRIPE_SECRET_KEY: SYNTHETIC_SK_TEST
    });
    const subUser = seedAccountAndKey(routerNoPrice, {
      accountId: 'acct_' + 'f1'.repeat(16),
      email: 'noovgprice@example.com',
      paidMicros: 0,
      stripeCustomerId: 'cus_noovg'
    });
    routerNoPrice.routerDb
      .prepare(
        `INSERT INTO account_subscriptions (subscription_id, account_id, stripe_customer_id, plan_id, status, updated_at_ms)
         VALUES ('sub_noovg', ?, 'cus_noovg', 'starter', 'active', ?)`
      )
      .run(subUser.accountId, BASE_NOW_MS);

    assert.equal(routerNoPrice.stripePlans.getActiveSubscription(subUser.accountId), null);
    const blockedRes = await fetch(`${routerNoPrice.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${subUser.token}` },
      body: JSON.stringify({ capability: 'mempool-fees', params: {} })
    });
    assert.equal(blockedRes.status, 402);
    assert.equal((await blockedRes.json()).error, 'INSUFFICIENT_BALANCE');

    // flushPendingOverageEvents interrupts mid-batch when shouldStop() returns true
    let stopFlag = false;
    const stripeDouble = makeStripeBillingDouble({
      onMeterCall: async () => {
        stopFlag = true;
      }
    });
    const routerRetry = await startRouter(
      t,
      {
        STRIPE_TEST_BILLING_ENABLED: 'true',
        STRIPE_SECRET_KEY: SYNTHETIC_SK_TEST,
        STRIPE_PRICE_OVERAGE: 'price_overage_123',
        STRIPE_OVERAGE_RETRY_INTERVAL_MS: '0'
      },
      { stripeBillingImpl: stripeDouble, nowMs: () => BASE_NOW_MS }
    );
    const uRetry = seedAccountAndKey(routerRetry, {
      accountId: 'acct_' + 'f2'.repeat(16),
      email: 'retry@example.com',
      stripeCustomerId: 'cus_retry'
    });
    for (let i = 1; i <= 5; i++) {
      routerRetry.stripePlans.recordOveragePending({
        runId: `ovg-run-${i}`,
        accountId: uRetry.accountId,
        stripeCustomerId: 'cus_retry',
        amountMicros: 1000,
        nowMs: BASE_NOW_MS + i
      });
    }
    const flushRes = await routerRetry.stripePlans.flushPendingOverageEvents({
      limit: 50,
      nowMs: BASE_NOW_MS + 100,
      shouldStop: () => stopFlag
    });
    assert.equal(stripeDouble.calls.meterEventsCreate.length, 1, 'should stop after first row once shouldStop() flips true');
    assert.equal(flushRes.reported, 1);
  });

  test('pending billing_reservations count toward $2,000 cap; plan checkout & invoice.paid enforce $2,000 balance cap; underpaid invoice.paid ignored; all 4 webhooks reject frozen accounts with HTTP 200', async (t) => {
    let nowMs = BASE_NOW_MS;
    const stripeDouble = makeStripeBillingDouble();
    const router = await startRouter(
      t,
      {
        STRIPE_TEST_BILLING_ENABLED: 'true',
        STRIPE_SECRET_KEY: SYNTHETIC_SK_TEST,
        STRIPE_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
        STRIPE_PRICE_STARTER: 'price_starter_t2b',
        STRIPE_PRICE_SCALE: 'price_scale_t2b',
        STRIPE_PRICE_OVERAGE: 'price_overage_t2b',
        STRIPE_OVERAGE_RETRY_INTERVAL_MS: '0'
      },
      { stripeBillingImpl: stripeDouble, nowMs: () => nowMs }
    );

    // 1. Account with $1,800 paid balance + $300 pending billing reservation (so $1,500 available + $300 pending = $1,800)
    //    wait: if balance was $1,800 and $300 is reserved -> available paid_micros = $1,500, pending = $300 -> total paid = $1,800!
    //    Trying to load $500 scale plan ($1,800 + $500 = $2,300 > $2,000) MUST fail with CLOSED_LOOP_BALANCE_CAP_EXCEEDED!
    const capUser = seedAccountAndKey(router, {
      accountId: 'acct_' + 'f3'.repeat(16),
      email: 'pendingcap@example.com',
      paidMicros: 1_800_000_000,
      stripeCustomerId: 'cus_pendingcap'
    });
    // Advance clock > 24h so rolling-24h load cap is 0 and ONLY stored-value balance cap is tested
    nowMs += 25 * 60 * 60 * 1000;
    router.billingLedger.reserveFunds({
      accountId: capUser.accountId,
      amountMicros: 300_000_000,
      refId: 'pending-job-300',
      allowZeroCogsTrial: false,
      ttlMs: 300_000,
      nowMs
    });
    // Available paid_micros is now 1_500_000_000, pending paid_debited_micros is 300_000_000 -> total 1_800_000_000
    await assert.rejects(
      () =>
        router.stripePlans.createCheckoutSession({
          accountId: capUser.accountId,
          kind: 'plan',
          itemId: 'scale', // $500 -> 1,800 + 500 = 2,300 > 2,000!
          nowMs
        }),
      (err) => err.code === 'CLOSED_LOOP_BALANCE_CAP_EXCEEDED'
    );

    const postWebhook = async (eventObj) => {
      const raw = JSON.stringify({ livemode: false, ...eventObj });
      return fetch(`${router.baseUrl}/webhooks/stripe`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Stripe-Signature': makeStripeSignature(raw)
        },
        body: raw
      });
    };

    // 2. invoice.paid enforces CLOSED_LOOP_MAX_BALANCE_MICROS ($1,800 + $500 = $2,300 -> over_cap_review)
    const invOverCap = await postWebhook({
      id: 'evt_inv_over_balance',
      type: 'invoice.paid',
      data: {
        object: {
          id: 'in_over_balance',
          status: 'paid',
          currency: 'usd',
          amount_paid: 50000,
          billing_reason: 'subscription_cycle',
          customer: 'cus_pendingcap',
          subscription: 'sub_cap_scale',
          metadata: { account_id: capUser.accountId, plan_id: 'scale' }
        }
      }
    });
    assert.equal(invOverCap.status, 200);
    assert.equal((await invOverCap.json()).status, 'over_cap_review');

    // 3. Underpaid invoice.paid (< plan.amountCents) is ignored; bundled overage (> plan.amountCents) credits exact plan allowance
    const invUser = seedAccountAndKey(router, {
      accountId: 'acct_' + 'f4'.repeat(16),
      email: 'invfloor@example.com',
      paidMicros: 0,
      stripeCustomerId: 'cus_invfloor'
    });
    const underpaid = await postWebhook({
      id: 'evt_inv_underpaid',
      type: 'invoice.paid',
      data: {
        object: {
          id: 'in_underpaid',
          status: 'paid',
          currency: 'usd',
          amount_paid: 500, // $5 < $25 starter plan!
          billing_reason: 'subscription_create',
          customer: 'cus_invfloor',
          subscription: 'sub_invfloor',
          metadata: { account_id: invUser.accountId, plan_id: 'starter' }
        }
      }
    });
    assert.equal(underpaid.status, 200);
    assert.equal((await underpaid.json()).ignored, true);
    assert.equal(router.billingLedger.getBalance(invUser.accountId, { nowMs }).paidMicros, 0);

    const bundledOverage = await postWebhook({
      id: 'evt_inv_bundled',
      type: 'invoice.paid',
      data: {
        object: {
          id: 'in_bundled',
          status: 'paid',
          currency: 'usd',
          amount_paid: 3150, // $25 starter + $6.50 overage >= 2500
          billing_reason: 'subscription_cycle',
          customer: 'cus_invfloor',
          subscription: 'sub_invfloor',
          metadata: { account_id: invUser.accountId, plan_id: 'starter' }
        }
      }
    });
    assert.equal(bundledOverage.status, 200);
    assert.equal((await bundledOverage.json()).status, 'processed');
    assert.equal(router.billingLedger.getBalance(invUser.accountId, { nowMs }).paidMicros, 25_000_000);

    // 4. All 4 webhook transactions refuse crediting or upserting subscriptions for frozen accounts, return HTTP 200,
    //    record 'frozen_review' in processed_stripe_events, and never hit CHECK constraint errors
    const frozenUser = seedAccountAndKey(router, {
      accountId: 'acct_' + 'f5'.repeat(16),
      email: 'frozen@example.com',
      paidMicros: 0,
      stripeCustomerId: 'cus_frozen_wh',
      frozenAtMs: nowMs - 1000
    });
    router.routerDb
      .prepare(
        `INSERT INTO stripe_checkout_sessions
         (reservation_id, stripe_session_id, account_id, kind, item_id, amount_micros, status, created_at_ms, expires_at_ms)
         VALUES ('res_frz_1', 'cs_frz_pack', ?, 'credit_pack', 'pack_10', 10000000, 'open', ?, ?),
                ('res_frz_2', 'cs_frz_sub', ?, 'plan', 'starter', 25000000, 'open', ?, ?)`
      )
      .run(frozenUser.accountId, nowMs, nowMs + 60_000, frozenUser.accountId, nowMs, nowMs + 60_000);

    const frozenEvents = [
      {
        id: 'evt_frz_sub_chk',
        type: 'checkout.session.completed',
        data: {
          object: {
            id: 'cs_frz_sub',
            mode: 'subscription',
            customer: 'cus_frozen_wh',
            subscription: 'sub_frz_1',
            metadata: { account_id: frozenUser.accountId, plan_id: 'starter' }
          }
        }
      },
      {
        id: 'evt_frz_pack_chk',
        type: 'checkout.session.completed',
        data: {
          object: {
            id: 'cs_frz_pack',
            mode: 'payment',
            payment_status: 'paid',
            currency: 'usd',
            amount_total: 1000,
            customer: 'cus_frozen_wh',
            metadata: { account_id: frozenUser.accountId, pack_id: 'pack_10' }
          }
        }
      },
      {
        id: 'evt_frz_inv',
        type: 'invoice.paid',
        data: {
          object: {
            id: 'in_frz_1',
            status: 'paid',
            currency: 'usd',
            amount_paid: 2500,
            billing_reason: 'subscription_create',
            customer: 'cus_frozen_wh',
            subscription: 'sub_frz_1',
            metadata: { account_id: frozenUser.accountId, plan_id: 'starter' }
          }
        }
      },
      {
        id: 'evt_frz_sub_upd',
        type: 'customer.subscription.updated',
        data: {
          object: {
            id: 'sub_frz_1',
            customer: 'cus_frozen_wh',
            status: 'active',
            metadata: { account_id: frozenUser.accountId, plan_id: 'starter' }
          }
        }
      }
    ];

    for (const evt of frozenEvents) {
      const r = await postWebhook(evt);
      assert.equal(r.status, 200, `frozen webhook ${evt.id} must return 200`);
      const row = router.routerDb
        .prepare('SELECT status FROM processed_stripe_events WHERE stripe_event_id = ?')
        .get(evt.id);
      assert.equal(row?.status, 'frozen_review', `expected frozen_review for ${evt.id}`);
    }
    assert.equal(router.billingLedger.getBalance(frozenUser.accountId, { nowMs }).paidMicros, 0);
    assert.equal(
      router.routerDb.prepare('SELECT COUNT(*) AS n FROM account_subscriptions WHERE account_id = ?').get(frozenUser.accountId).n,
      0
    );
  });
});

// =========================================================================
// 7. Bounded 10-minute in_flight idempotency lease & claim_token ownership
// =========================================================================
describe('Track 2B.7: Bounded in_flight idempotency lease, 24h completion TTL, and claim_token guard', () => {
  test('in_flight lease expires <= 10m; completed refreshes TTL to 24h on /v1/invoke and /v1/route/:cap; stale worker cannot clobber newer claim', async (t) => {
    let nowMs = BASE_NOW_MS;
    let releaseFirstCall;
    let firstCallBlocked;
    let callCount = 0;

    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('mempool.space/api/v1/fees/recommended')) {
        callCount += 1;
        if (callCount === 1 && firstCallBlocked) {
          await new Promise((resolve) => {
            releaseFirstCall = resolve;
          });
        }
        return new Response(
          JSON.stringify({ fastestFee: 10 + callCount, halfHourFee: 8, hourFee: 6, economyFee: 4, minimumFee: 1 }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      throw new Error(`unexpected fetch ${u}`);
    };

    const router = await startRouter(
      t,
      { ROUTER_ROUTE_ORDER: 'saas-reseller' },
      { nowMs: () => nowMs, fetchImpl, idempotencyInFlightLeaseMs: 10_000 }
    );

    const user = seedAccountAndKey(router, {
      accountId: 'acct_' + '77'.repeat(16),
      email: 'idem@example.com',
      paidMicros: 500_000
    });

    // 1. Verify /v1/invoke sets 24h TTL on completion
    const okInvoke = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${user.token}`,
        'Idempotency-Key': 'idem-invoke-1'
      },
      body: JSON.stringify({ capability: 'mempool-fees', params: {} })
    });
    assert.equal(okInvoke.status, 200);
    const invokeRow = router.routerDb
      .prepare("SELECT status, expires_at_ms, claim_token FROM rest_idempotency_keys WHERE idempotency_key = 'idem-invoke-1'")
      .get();
    assert.equal(invokeRow.status, 'completed');
    assert.ok(invokeRow.claim_token && invokeRow.claim_token.length >= 16);
    assert.equal(invokeRow.expires_at_ms, nowMs + 24 * 60 * 60 * 1000);

    // 2. Verify /v1/route/crypto-market sets 24h TTL on completion
    const okRoute = await fetch(`${router.baseUrl}/v1/route/crypto-market`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${user.token}`,
        'Idempotency-Key': 'idem-route-1'
      },
      body: JSON.stringify({ symbol: 'BTC', metric: 'fees' })
    });
    assert.equal(okRoute.status, 200);
    const routeRow = router.routerDb
      .prepare("SELECT status, expires_at_ms FROM rest_idempotency_keys WHERE idempotency_key = 'idem-route-1'")
      .get();
    assert.equal(routeRow.status, 'completed');
    assert.equal(routeRow.expires_at_ms, nowMs + 24 * 60 * 60 * 1000);

    // 3. Stale in_flight worker cannot overwrite newer worker's claim after lease expiry
    //    Use a fresh non-cached query parameter (different wrapper endpoint) so worker 1 hits fetchImpl
    callCount = 0;
    firstCallBlocked = true;
    const routerRace = await startRouter(
      t,
      { ROUTER_ROUTE_ORDER: 'saas-reseller' },
      { nowMs: () => nowMs, fetchImpl, idempotencyInFlightLeaseMs: 10_000 }
    );
    const raceUser = seedAccountAndKey(routerRace, {
      accountId: 'acct_' + '78'.repeat(16),
      email: 'idemrace@example.com',
      paidMicros: 500_000
    });
    const req1Promise = fetch(`${routerRace.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${raceUser.token}`,
        'Idempotency-Key': 'idem-stale-race'
      },
      body: JSON.stringify({ capability: 'mempool-fees', params: {} })
    });

    // Wait until worker 1 is blocked inside fetchImpl
    for (let i = 0; i < 50 && !releaseFirstCall; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(releaseFirstCall, 'worker 1 should be in-flight');
    const inflightRow = routerRace.routerDb
      .prepare("SELECT status, expires_at_ms, claim_token FROM rest_idempotency_keys WHERE idempotency_key = 'idem-stale-race'")
      .get();
    assert.equal(inflightRow.status, 'in_flight');
    assert.ok(inflightRow.expires_at_ms <= nowMs + 10 * 60 * 1000, 'in_flight TTL must be <= 10 minutes');

    // Advance clock past lease expiry so worker 2 can reclaim and finish
    nowMs += 15_000;
    firstCallBlocked = false;
    const res2 = await fetch(`${routerRace.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${raceUser.token}`,
        'Idempotency-Key': 'idem-stale-race'
      },
      body: JSON.stringify({ capability: 'mempool-fees', params: {} })
    });
    assert.equal(res2.status, 200);
    const body2 = await res2.json();

    // Release stale worker 1 -> its completion MUST NOT overwrite worker 2's completed response
    releaseFirstCall();
    await req1Promise;

    const replay = await fetch(`${routerRace.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${raceUser.token}`,
        'Idempotency-Key': 'idem-stale-race'
      },
      body: JSON.stringify({ capability: 'mempool-fees', params: {} })
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.headers.get('idempotency-replayed'), 'true');
    assert.deepEqual(await replay.json(), body2);
  });
});

// =========================================================================
// 8. Open-Meteo commercial-ToS gate & secret redaction
// =========================================================================
describe('Track 2B.8: Open-Meteo commercial API key gate, prepareFetch injection & redaction', () => {
  test('omits all 3 Open-Meteo wrappers when OPEN_METEO_COMMERCIAL_API_KEY is unset (76 total); registers on customer-*.open-meteo.com with prepareFetch-only apikey & redaction when set', async () => {
    const defaultReg = createDefaultZeroCogsRegistry();
    assert.equal(defaultReg.list().length, 76);
    assert.equal(defaultReg.get('open-meteo-forecast'), undefined);
    assert.equal(defaultReg.get('open-meteo-geocode'), undefined);
    assert.equal(defaultReg.get('open-meteo-archive'), undefined);

    const commercialKey = 'test-open-meteo-commercial-key-999';
    const cfg = loadConfig({
      ROUTER_STATE_KEY: STATE_KEY,
      OPEN_METEO_COMMERCIAL_API_KEY: commercialKey
    });
    assert.equal(cfg.openMeteoCommercialApiKey, commercialKey);

    // backup.ts redacts OPEN_METEO_COMMERCIAL_API_KEY
    const redacted = sanitizeBackupText(`boom apikey=${commercialKey}`, secretEnvFromConfig(cfg));
    assert.equal(redacted.includes(commercialKey), false);
    assert.ok(redacted.includes('[REDACTED]'));

    const commercialReg = createDefaultZeroCogsRegistry({ openMeteoCommercialApiKey: commercialKey });
    assert.equal(commercialReg.list().length, 79);
    const forecast = commercialReg.get('open-meteo-forecast');
    const geocode = commercialReg.get('open-meteo-geocode');
    const archive = commercialReg.get('open-meteo-archive');
    assert.equal(forecast.upstreamBaseUrl, 'https://customer-api.open-meteo.com');
    assert.equal(geocode.upstreamBaseUrl, 'https://customer-geocoding-api.open-meteo.com');
    assert.equal(archive.upstreamBaseUrl, 'https://customer-archive-api.open-meteo.com');

    const seenUrls = [];
    const route = createSaasResellerRoute({
      registry: commercialReg,
      openMeteoCommercialApiKey: commercialKey,
      resolveDns: PUBLIC_DNS,
      fetchImpl: async (url) => {
        seenUrls.push(String(url));
        return new Response(
          JSON.stringify({ latitude: 30.27, longitude: -97.74, current: { temperature_2m: 22 } }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
    });

    const candidate = {
      id: forecast.slug,
      name: forecast.name,
      url: forecast.upstreamBaseUrl,
      priceSats: 0,
      latencyMs: 50,
      httpMethod: 'GET',
      score: 1,
      fallback: false,
      degradedRoutes: [],
      belowCatalogFloor: false,
      resaleTier: 'zero_cogs_public',
      wrapperSlug: forecast.slug
    };
    const quote = await route.quote(
      candidate,
      { url: forecast.upstreamBaseUrl, method: 'GET', params: { latitude: 30.27, longitude: -97.74 } },
      {}
    );
    assert.equal(quote.redeemUrl.includes(commercialKey), false, 'quote redeemUrl must NOT contain commercial key');
    assert.equal(quote.paymentRequest.raw.includes(commercialKey), false, 'quote raw must NOT contain commercial key');
    assert.ok(quote.redeemUrl.startsWith('https://customer-api.open-meteo.com/v1/forecast?'));

    const res = await route.redeem(
      {
        redeem_url: quote.redeemUrl,
        http_method: quote.httpMethod,
        body: null,
        credential: forecast.slug,
        headers: quote.headers ?? null,
        params: quote.params ?? null
      },
      { proof: 'zero-cogs:open-meteo-forecast:' + '0'.repeat(64) },
      { timeoutMs: 5000 }
    );
    assert.equal(res.status, 200);
    assert.equal(seenUrls.length, 1);
    assert.ok(seenUrls[0].includes(`apikey=${commercialKey}`), 'prepareFetch must inject apikey on outbound fetch');

    // Error containing commercialKey is redacted (never leaks in VendorError message)
    const errRoute = createSaasResellerRoute({
      registry: commercialReg,
      openMeteoCommercialApiKey: commercialKey,
      resolveDns: PUBLIC_DNS,
      fetchImpl: async () => {
        throw new Error(`upstream failed for apikey=${commercialKey}`);
      }
    });
    await assert.rejects(
      () =>
        errRoute.redeem(
          {
            redeem_url: quote.redeemUrl,
            http_method: quote.httpMethod,
            body: null,
            credential: forecast.slug,
            headers: quote.headers ?? null,
            params: quote.params ?? null
          },
          { proof: 'zero-cogs:open-meteo-forecast:' + '0'.repeat(64) },
          { timeoutMs: 5000 }
        ),
      (err) => !err.message.includes(commercialKey)
    );
    // Also verify quote() rejects if a custom wrapper attempts to leak openMeteoCommercialApiKey into buildRequest()
    const leakyReg = createDefaultZeroCogsRegistry({ openMeteoCommercialApiKey: commercialKey });
    const leakySpec = {
      ...leakyReg.get('open-meteo-forecast'),
      slug: 'open-meteo-leaky-test',
      buildRequest: () => ({
        url: `https://customer-api.open-meteo.com/v1/forecast?latitude=30&longitude=-97&apikey=${commercialKey}`,
        headers: { Accept: 'application/json' }
      })
    };
    leakyReg.register(leakySpec);
    const leakyRoute = createSaasResellerRoute({
      registry: leakyReg,
      openMeteoCommercialApiKey: commercialKey,
      resolveDns: PUBLIC_DNS
    });
    await assert.rejects(
      () =>
        leakyRoute.quote(
          { ...candidate, id: 'open-meteo-leaky-test', wrapperSlug: 'open-meteo-leaky-test' },
          { url: leakySpec.upstreamBaseUrl, method: 'GET', params: { latitude: 30, longitude: -97 } },
          {}
        ),
      (err) => !err.message.includes(commercialKey) && err.code === 'VALIDATION_ERROR'
    );
  });
});
