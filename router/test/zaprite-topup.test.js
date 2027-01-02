import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig, assertZapriteBootSafety } from '../dist/config.js';
import { openRouterDb } from '../dist/db.js';
import { createRouterApp } from '../dist/index.js';
import { sanitizeBackupText, secretEnvFromConfig } from '../dist/backup.js';
import {
  CLOSED_LOOP_DAILY_CAP_MICROS,
  CLOSED_LOOP_MAX_BALANCE_MICROS,
  ZAPRITE_CREDIT_PACKS
} from '../dist/billing/stripe-plans.js';
import {
  ZAPRITE_ORDER_TTL_MS,
  ZAPRITE_POLL_MIN_INTERVAL_MS,
  ZAPRITE_EXPIRED_POLL_GRACE_MS
} from '../dist/billing/zaprite.js';

const TEST_STATE_KEY = '44'.repeat(32);
const TEST_INTERNAL_SECRET = 'test-router-internal-secret-zaprite';
const TEST_ADMIN_SECRET = 'test-router-admin-secret-zaprite';
const TEST_ZAPRITE_API_KEY = 'test-zaprite-api-key-value-001';
const TEST_WEBHOOK_TOKEN = 'test_zaprite_webhook_token_1234567890abcd';
const TEST_WEBHOOK_HMAC = 'test-zaprite-webhook-hmac-secret-value';
const TEST_ORG_ID = 'org_zaprite_test_001';
const TEST_STRIPE_WEBHOOK_SECRET = 'test-stripe-webhook-secret-zaprite';

const BASE_NOW_MS = Date.UTC(2026, 6, 15, 12, 0, 0);

function makeConfig(overrides = {}, envOverrides = {}) {
  const dataDir = overrides.ROUTER_DATA_DIR ?? mkdtempSync(join(tmpdir(), 'zaprite-topup-'));
  return loadConfig({
    ROUTER_DATA_DIR: dataDir,
    ROUTER_STATE_KEY: TEST_STATE_KEY,
    ROUTER_INTERNAL_SECRET: TEST_INTERNAL_SECRET,
    ROUTER_ADMIN_SECRET: TEST_ADMIN_SECRET,
    SETTLEMENT_ADAPTER: 'mock',
    ROUTER_AUTH_MODE: 'required',
    ROUTER_LEGACY_MODE: 'stateless',
    ROUTER_ROUTE_ORDER: 'direct-x402',
    CONSOLE_PUBLIC_URL: 'https://402index.io',
    ZAPRITE_TOPUP_ENABLED: 'true',
    ZAPRITE_API_KEY: TEST_ZAPRITE_API_KEY,
    ZAPRITE_API_BASE: 'https://api.zaprite.com',
    ZAPRITE_WEBHOOK_TOKEN: TEST_WEBHOOK_TOKEN,
    ZAPRITE_ORG_ID: TEST_ORG_ID,
    ...overrides,
    ...envOverrides
  });
}

function makeZapriteDouble(opts = {}) {
  let seq = 0;
  const orders = new Map();
  const calls = { createOrder: [], getOrder: [], createQuote: [] };
  let createOrderImpl = opts.createOrderImpl ?? null;
  let getOrderImpl = opts.getOrderImpl ?? null;
  let createQuoteImpl = opts.createQuoteImpl ?? null;

  return {
    calls,
    orders,
    setCreateOrderImpl(fn) {
      createOrderImpl = fn;
    },
    setGetOrderImpl(fn) {
      getOrderImpl = fn;
    },
    setCreateQuoteImpl(fn) {
      createQuoteImpl = fn;
    },
    async createOrder(params) {
      calls.createOrder.push(params);
      if (createOrderImpl) return createOrderImpl(params);
      seq += 1;
      const id = `ord_zaprite_${String(seq).padStart(4, '0')}`;
      const access = `acc_${randomBytes(12).toString('hex')}`;
      const record = {
        id,
        orgId: opts.orgId ?? TEST_ORG_ID,
        externalUniqId: params.externalUniqId,
        status: 'PENDING',
        currency: params.currency,
        totalAmount: params.amount,
        checkoutUrl: `https://pay.zaprite.com/order/${id}#access=${access}`,
        metadata: params.metadata,
        paidAt: null,
        transactions: []
      };
      orders.set(id, record);
      return { ...record };
    },
    async getOrder(orderId) {
      calls.getOrder.push(orderId);
      if (getOrderImpl) return getOrderImpl(orderId);
      const rec = orders.get(orderId);
      if (!rec) {
        const err = new Error(`Order ${orderId} not found`);
        err.status = 404;
        throw err;
      }
      return { ...rec };
    },
    async createQuote(params) {
      calls.createQuote.push(params);
      if (createQuoteImpl) return createQuoteImpl(params);
      const method = (params.paymentMethod || 'lightning').toUpperCase();
      return {
        method,
        payment_url: method === 'BITCOIN' ? 'bitcoin:bc1qtestaddr?amount=0.00025' : 'lightning:lnbc250u1ptest',
        btc_amount_sats: 25_000,
        order_currency: 'USD'
      };
    }
  };
}

async function startRouter(configOverrides = {}, appOverrides = {}) {
  const config = makeConfig(configOverrides);
  const instance = createRouterApp(config, {
    btcUsd: async () => 100_000,
    ...appOverrides
  });
  const server = await new Promise((resolve) => {
    const s = instance.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  return {
    ...instance,
    config,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      await instance.shutdown();
      await new Promise((resolve) => server.close(resolve));
      rmSync(config.dataDir, { recursive: true, force: true });
    }
  };
}

function internalHeaders(extra = {}) {
  return {
    Authorization: `Bearer ${TEST_INTERNAL_SECRET}`,
    'Content-Type': 'application/json',
    ...extra
  };
}

async function createAccount(baseUrl) {
  const res = await fetch(`${baseUrl}/internal/accounts/create`, {
    method: 'POST',
    headers: internalHeaders(),
    body: JSON.stringify({})
  });
  const data = await res.json();
  assert.equal(res.status, 200, JSON.stringify(data));
  return data;
}

async function mintKey(baseUrl, accountId) {
  const res = await fetch(`${baseUrl}/internal/accounts/${accountId}/keys`, {
    method: 'POST',
    headers: internalHeaders(),
    body: JSON.stringify({})
  });
  const data = await res.json();
  assert.equal(res.status, 200, JSON.stringify(data));
  return data;
}

describe('Zaprite zero-PII top-up integration (#614)', () => {
  test('boot safety: clean prod boot disabled with ZAPRITE_WEBHOOK_TOKEN redacted; fail-closed enabled without FINTECH_COUNSEL_SIGNED_OFF', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'zaprite-boot-'));
    try {
      // Prod boot disabled with ZAPRITE_WEBHOOK_TOKEN set succeeds and redacts it
      const disabledCfg = loadConfig({
        NODE_ENV: 'production',
        ROUTER_DATA_DIR: dataDir,
        ROUTER_STATE_KEY: TEST_STATE_KEY,
        ROUTER_AUTH_MODE: 'required',
        ROUTER_BIND_HOST: '0.0.0.0',
        SETTLEMENT_ADAPTER: 'mock',
        ZAPRITE_TOPUP_ENABLED: 'false',
        ZAPRITE_API_KEY: TEST_ZAPRITE_API_KEY,
        ZAPRITE_WEBHOOK_TOKEN: TEST_WEBHOOK_TOKEN,
        ZAPRITE_WEBHOOK_HMAC_SECRET: TEST_WEBHOOK_HMAC
      });
      assert.equal(disabledCfg.zapriteTopupEnabled, false);
      assert.equal(disabledCfg.zapriteWebhookToken, TEST_WEBHOOK_TOKEN);
      assert.equal(disabledCfg.zapriteApiKey, TEST_ZAPRITE_API_KEY);
      assert.equal(disabledCfg.zapriteWebhookHmacSecret, TEST_WEBHOOK_HMAC);

      const secretEnv = secretEnvFromConfig(disabledCfg);
      const leaked = `POST /webhooks/zaprite/${TEST_WEBHOOK_TOKEN} key=${TEST_ZAPRITE_API_KEY} hmac=${TEST_WEBHOOK_HMAC} url=https://pay.zaprite.com/order/123#access=secretAccessTok99`;
      const sanitized = sanitizeBackupText(leaked, secretEnv);
      assert.ok(!sanitized.includes(TEST_WEBHOOK_TOKEN), 'webhook token must be redacted');
      assert.ok(!sanitized.includes(TEST_ZAPRITE_API_KEY), 'api key must be redacted');
      assert.ok(!sanitized.includes(TEST_WEBHOOK_HMAC), 'hmac secret must be redacted');
      assert.ok(!sanitized.includes('secretAccessTok99'), '#access= fragment must be redacted');
      assert.match(sanitized, /\/webhooks\/zaprite\/\[REDACTED\]/);
      assert.match(sanitized, /#access=\[REDACTED\]/);

      // Prod boot enabled WITHOUT FINTECH_COUNSEL_SIGNED_OFF succeeds when valid
      const enabledCfg = loadConfig({
        NODE_ENV: 'production',
        ROUTER_DATA_DIR: dataDir,
        ROUTER_STATE_KEY: TEST_STATE_KEY,
        ROUTER_AUTH_MODE: 'required',
        ROUTER_BIND_HOST: '0.0.0.0',
        SETTLEMENT_ADAPTER: 'mock',
        FINTECH_COUNSEL_SIGNED_OFF: 'false',
        ZAPRITE_TOPUP_ENABLED: 'true',
        ZAPRITE_API_KEY: TEST_ZAPRITE_API_KEY,
        ZAPRITE_WEBHOOK_TOKEN: TEST_WEBHOOK_TOKEN,
        ZAPRITE_API_BASE: 'https://api.zaprite.com'
      });
      assert.equal(enabledCfg.zapriteTopupEnabled, true);
      assert.equal(enabledCfg.zapriteMaxPackUsd, 500);

      // Fail-closed enabled checks
      assert.throws(() => assertZapriteBootSafety({
        ...enabledCfg,
        zapriteApiKey: ''
      }, { NODE_ENV: 'production' }), /ZAPRITE_API_KEY/i);

      // Too short webhook token in prod (<32 chars)
      assert.throws(() => assertZapriteBootSafety({
        ...enabledCfg,
        zapriteWebhookToken: 'short_token_123456'
      }, { NODE_ENV: 'production' }), /ZAPRITE_WEBHOOK_TOKEN/i);

      // Bad charset in webhook token
      assert.throws(() => assertZapriteBootSafety({
        ...enabledCfg,
        zapriteWebhookToken: 'bad/token?with=invalid&chars_1234567890'
      }, { NODE_ENV: 'production' }), /ZAPRITE_WEBHOOK_TOKEN/i);

      // Non-https or private ZAPRITE_API_BASE in prod
      assert.throws(() => assertZapriteBootSafety({
        ...enabledCfg,
        zapriteApiBase: 'http://api.zaprite.com'
      }, { NODE_ENV: 'production' }), /ZAPRITE_API_BASE/i);
      assert.throws(() => assertZapriteBootSafety({
        ...enabledCfg,
        zapriteApiBase: 'https://user:pass@api.zaprite.com'
      }, { NODE_ENV: 'production' }), /userinfo|ZAPRITE_API_BASE/i);

      // Out-of-range ZAPRITE_MAX_PACK_USD
      assert.throws(() => assertZapriteBootSafety({
        ...enabledCfg,
        zapriteMaxPackUsd: 4
      }, { NODE_ENV: 'production' }), /ZAPRITE_MAX_PACK_USD/i);
      assert.throws(() => assertZapriteBootSafety({
        ...enabledCfg,
        zapriteMaxPackUsd: 2001
      }, { NODE_ENV: 'production' }), /ZAPRITE_MAX_PACK_USD/i);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('feature disabled returns 403 FEATURE_DISABLED on public/internal and 503 on webhook', async () => {
    const r = await startRouter({
      ZAPRITE_TOPUP_ENABLED: 'false',
      ZAPRITE_API_KEY: '',
      ZAPRITE_WEBHOOK_TOKEN: TEST_WEBHOOK_TOKEN
    });
    try {
      const acct = await createAccount(r.baseUrl);

      const pubRes = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${acct.account_token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ pack_id: 'pack_10' })
      });
      assert.equal(pubRes.status, 403);
      assert.equal((await pubRes.json()).error, 'FEATURE_DISABLED');

      const intRes = await fetch(`${r.baseUrl}/internal/accounts/${acct.account.account_id}/billing/zaprite/order`, {
        method: 'POST',
        headers: internalHeaders(),
        body: JSON.stringify({ pack_id: 'pack_10' })
      });
      assert.equal(intRes.status, 403);
      assert.equal((await intRes.json()).error, 'FEATURE_DISABLED');

      const whRes = await fetch(`${r.baseUrl}/webhooks/zaprite/${TEST_WEBHOOK_TOKEN}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventType: 'order.change', orderId: 'ord_1', orgId: TEST_ORG_ID })
      });
      assert.equal(whRes.status, 503);
    } finally {
      await r.close();
    }
  });

  test('pre-migration billing_ledger_entries rebuild preserves rows & all 4 indexes and accepts zaprite_topup', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'zaprite-mig-'));
    try {
      const dbPath = join(dataDir, 'router.db');
      const legacy = new Database(dbPath);
      legacy.exec(`
        CREATE TABLE billing_ledger_entries (
          entry_id INTEGER PRIMARY KEY AUTOINCREMENT,
          account_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('trial_grant','beta_grant','plan_allowance','credit_pack','x402_topup','reserve','commit','release','overage_meter')),
          bucket TEXT NOT NULL CHECK (bucket IN ('paid','zero_cogs_trial','paid_trial','beta_paid')),
          amount_micros INTEGER NOT NULL,
          ref_id TEXT NOT NULL CHECK (length(trim(ref_id)) > 0),
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          created_at_ms INTEGER
        );
        INSERT INTO billing_ledger_entries (account_id, kind, bucket, amount_micros, ref_id, created_at_ms)
        VALUES ('acct_11111111111111111111111111111111', 'credit_pack', 'paid', 10000000, 'stripe:cs_1', 1700000000000);
      `);
      legacy.close();

      const migrated = openRouterDb(dataDir);
      try {
        const rows = migrated.prepare('SELECT * FROM billing_ledger_entries').all();
        assert.equal(rows.length, 1);
        assert.equal(rows[0].ref_id, 'stripe:cs_1');

        // Insert zaprite_topup succeeds
        migrated.prepare(
          `INSERT INTO billing_ledger_entries (account_id, kind, bucket, amount_micros, ref_id, created_at_ms)
           VALUES (?, 'zaprite_topup', 'paid', 5000000, 'zaprite:order:ord_1', ?)`
        ).run('acct_11111111111111111111111111111111', 1700000001000);

        const indexes = migrated
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'billing_ledger_entries'")
          .all()
          .map((r) => r.name);
        for (const expectedIdx of [
          'idx_billing_ledger_ref_kind_bucket',
          'idx_billing_ledger_account_time',
          'idx_billing_ledger_ref',
          'idx_billing_ledger_account_kind_time_ms'
        ]) {
          assert.ok(indexes.includes(expectedIdx), `Missing index ${expectedIdx}`);
        }
      } finally {
        migrated.close();
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('order creation: auth (402a_ master token), validation, zero-PII payload, idempotency, failure retry, mid-flight freeze, max 10 open orders', async () => {
    let nowMs = BASE_NOW_MS;
    const zDouble = makeZapriteDouble();
    const r = await startRouter(
      { ZAPRITE_MAX_PACK_USD: '500' },
      { zapriteClient: zDouble, nowMs: () => nowMs }
    );
    try {
      const acct = await createAccount(r.baseUrl);
      const accountId = acct.account.account_id;
      const key = await mintKey(r.baseUrl, accountId);

      // Reject cookie / 402r_ / raw session tokens
      for (const badHeader of [
        { Cookie: `c402_session=${acct.session.token}` },
        { Authorization: `Bearer ${acct.session.token}` },
        { Authorization: 'Bearer 402r_legacytoken123456' }
      ]) {
        const res = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...badHeader },
          body: JSON.stringify({ pack_id: 'pack_10' })
        });
        assert.equal(res.status, 401);
      }

      // Validation rejections: both pack_id + amount_usd, float, string, extra amount_cents, above max
      for (const badBody of [
        { pack_id: 'pack_10', amount_usd: 10 },
        { amount_usd: 10.5 },
        { amount_usd: '10' },
        { amount_usd: 4 },
        { amount_usd: 501 },
        { pack_id: 'pack_10', amount_cents: 1000 },
        { pack_id: 'pack_999' },
        {}
      ]) {
        const res = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${acct.account_token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(badBody)
        });
        assert.equal(res.status, 400, `Expected 400 for ${JSON.stringify(badBody)}`);
      }

      // Create with 402a_ token + Idempotency-Key + payment_method
      const res1 = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${acct.account_token}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': 'idem-order-1'
        },
        body: JSON.stringify({ pack_id: 'pack_25', payment_method: 'lightning' })
      });
      assert.equal(res1.status, 201);
      const data1 = await res1.json();
      assert.equal(data1.ok, true);
      assert.equal(data1.status, 'open');
      assert.equal(data1.amount_cents, 2500);
      assert.equal(data1.amount_micros, 25_000_000);
      assert.match(data1.checkout_url, /^https:\/\/pay\.zaprite\.com\/order\//);
      assert.equal(data1.quote.method, 'LIGHTNING');
      assert.equal(zDouble.calls.createOrder.length, 1);

      // Verify zero-PII outbound payload
      const sent = zDouble.calls.createOrder[0];
      assert.equal(sent.amount, 2500);
      assert.equal(sent.currency, 'USD');
      assert.equal(sent.sendReceiptToCustomer, false);
      assert.equal(sent.allowSavePaymentProfile, false);
      assert.equal(sent.customerData, undefined);
      assert.equal(sent.customerFields, undefined);
      assert.equal(sent.contactId, undefined);
      assert.equal(sent.backUrl, undefined);
      assert.equal(sent.metadata.account_id, accountId);

      // Idempotency replay -> 200 + Idempotency-Replayed: true + 0 duplicate outbound calls
      const replayRes = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${acct.account_token}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': 'idem-order-1'
        },
        body: JSON.stringify({ pack_id: 'pack_25' })
      });
      assert.equal(replayRes.status, 200);
      assert.equal(replayRes.headers.get('idempotency-replayed'), 'true');
      const replayData = await replayRes.json();
      assert.equal(replayData.reservation_id, data1.reservation_id);
      assert.equal(zDouble.calls.createOrder.length, 1);

      // Idempotency conflict (different amount_cents) -> 409 IDEMPOTENCY_CONFLICT
      const conflictRes = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${acct.account_token}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': 'idem-order-1'
        },
        body: JSON.stringify({ pack_id: 'pack_10' })
      });
      assert.equal(conflictRes.status, 409);
      assert.equal((await conflictRes.json()).error, 'IDEMPOTENCY_CONFLICT');

      // Pending-create idempotency: amount_cents conflict is checked BEFORE pending_create (409 IDEMPOTENCY_CONFLICT vs 409 IDEMPOTENCY_IN_FLIGHT)
      const inFlightId = `zptres_${'cc'.repeat(16)}`;
      r.routerDb.prepare(
        `INSERT INTO zaprite_topup_orders
          (reservation_id, external_uniq_id, zaprite_order_id, zaprite_org_id, account_id, idempotency_key,
           pack_id, amount_cents, amount_micros, currency, checkout_url, status, created_at_ms, expires_at_ms, updated_at_ms)
         VALUES (?, ?, NULL, NULL, ?, 'idem-inflight-1', 'pack_25', 2500, 25000000, 'USD', NULL, 'pending_create', ?, ?, ?)`
      ).run(inFlightId, `402zpt_${'cc'.repeat(16)}`, accountId, nowMs, nowMs + ZAPRITE_ORDER_TTL_MS, nowMs);

      const inFlightConflict = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${acct.account_token}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': 'idem-inflight-1'
        },
        body: JSON.stringify({ pack_id: 'pack_10' })
      });
      assert.equal(inFlightConflict.status, 409);
      assert.equal((await inFlightConflict.json()).error, 'IDEMPOTENCY_CONFLICT');

      const inFlightSame = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${acct.account_token}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': 'idem-inflight-1'
        },
        body: JSON.stringify({ pack_id: 'pack_25' })
      });
      assert.equal(inFlightSame.status, 409);
      assert.equal((await inFlightSame.json()).error, 'IDEMPOTENCY_IN_FLIGHT');

      // Clean up synthetic pending_create row so open-order count assertions remain exact
      r.routerDb.prepare('DELETE FROM zaprite_topup_orders WHERE reservation_id = ?').run(inFlightId);

      // Retry after 502 failure reuses Idempotency-Key without SQLITE_CONSTRAINT_UNIQUE
      zDouble.setCreateOrderImpl(async () => {
        const err = new Error('Zaprite gateway 502');
        err.status = 502;
        throw err;
      });
      const failRes = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${acct.account_token}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': 'idem-retry-after-502'
        },
        body: JSON.stringify({ amount_usd: 15, include_quote: true })
      });
      assert.equal(failRes.status, 502);

      zDouble.setCreateOrderImpl(null);
      const retryRes = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${acct.account_token}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': 'idem-retry-after-502'
        },
        body: JSON.stringify({ amount_usd: 15, include_quote: true })
      });
      assert.equal(retryRes.status, 201);
      const retryData = await retryRes.json();
      assert.equal(retryData.amount_cents, 1500);
      // include_quote: true omits paymentMethod in createQuote call
      const lastQuoteCall = zDouble.calls.createQuote[zDouble.calls.createQuote.length - 1];
      assert.equal(lastQuoteCall.paymentMethod, undefined);

      // Kill switch blocks order creation (public & internal)
      await r.spendCapStore.setKillSwitch({ scope: `principal:${accountId}`, active: true, reason: 'test', nowMs });
      const killedPub = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${acct.account_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pack_id: 'pack_5' })
      });
      assert.equal(killedPub.status, 403);
      assert.equal((await killedPub.json()).error, 'ACCOUNT_KILLED');

      const killedInt = await fetch(`${r.baseUrl}/internal/accounts/${accountId}/billing/zaprite/order`, {
        method: 'POST',
        headers: internalHeaders(),
        body: JSON.stringify({ pack_id: 'pack_5' })
      });
      assert.equal(killedInt.status, 403);
      assert.equal((await killedInt.json()).error, 'ACCOUNT_KILLED');
      await r.spendCapStore.setKillSwitch({ scope: `principal:${accountId}`, active: false, reason: 'unblock', nowMs });

      // Max 10 open orders enforcement (currently 2 open; create 8 more -> 10, 11th -> 429)
      for (let i = 0; i < 8; i++) {
        const res = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${acct.account_token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ pack_id: 'pack_5' })
        });
        assert.equal(res.status, 201);
      }
      const eleventh = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${acct.account_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pack_id: 'pack_5' })
      });
      assert.equal(eleventh.status, 429);
      assert.equal((await eleventh.json()).error, 'TOO_MANY_OPEN_ORDERS');

      // Mid-flight freeze (pending_create -> failed while createOrder is in-flight -> changes === 0 -> 403 ACCOUNT_FROZEN)
      const acct2 = await createAccount(r.baseUrl);
      zDouble.setCreateOrderImpl(async (params) => {
        // Simulate account freeze + pending_create marked failed while Zaprite call is in flight
        r.routerDb.prepare('UPDATE accounts SET frozen_at_ms = ? WHERE account_id = ?').run(nowMs, acct2.account.account_id);
        r.routerDb.prepare("UPDATE zaprite_topup_orders SET status = 'failed' WHERE account_id = ? AND status = 'pending_create'").run(acct2.account.account_id);
        return {
          id: 'ord_midflight_1',
          orgId: TEST_ORG_ID,
          externalUniqId: params.externalUniqId,
          status: 'PENDING',
          currency: 'USD',
          totalAmount: params.amount,
          checkoutUrl: 'https://pay.zaprite.com/order/ord_midflight_1#access=secretmid'
        };
      });
      const midFreezeRes = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${acct2.account_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pack_id: 'pack_5' })
      });
      assert.equal(midFreezeRes.status, 403);
      const midFreezeBody = await midFreezeRes.json();
      assert.equal(midFreezeBody.error, 'ACCOUNT_FROZEN');
      assert.equal(midFreezeBody.checkout_url, undefined);
    } finally {
      await r.close();
    }
  });

  test('HTTP quote adapter omits ZAPRITE_API_KEY when calling pay.zaprite.com and redacts #access= on error', async () => {
    const seenRequests = [];
    const mockFetch = async (url, init = {}) => {
      seenRequests.push({ url: String(url), method: init.method, headers: init.headers, body: init.body });
      if (String(url).includes('/v1/orders')) {
        const body = JSON.parse(init.body);
        return new Response(JSON.stringify({
          id: 'ord_http_1',
          orgId: TEST_ORG_ID,
          externalUniqId: body.externalUniqId,
          status: 'PENDING',
          currency: 'USD',
          totalAmount: body.amount,
          checkoutUrl: 'https://pay.zaprite.com/order/ord_http_1#access=topSecretAccessToken88'
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (String(url).includes('/api/public/checkout/create-quote')) {
        return new Response(JSON.stringify({
          method: 'LIGHTNING',
          paymentUrl: 'lightning:lnbc100u1phttp',
          btcAmount: 10_000
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('not found', { status: 404 });
    };

    const r = await startRouter({}, { fetchImpl: mockFetch });
    try {
      const acct = await createAccount(r.baseUrl);
      const res = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${acct.account_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pack_id: 'pack_10', payment_method: 'lightning' })
      });
      assert.equal(res.status, 201);
      const data = await res.json();
      assert.equal(data.quote.payment_url, 'lightning:lnbc100u1phttp');
      assert.equal(data.quote.btc_amount_sats, 10_000);
      assert.equal(data.quote.order_amount_cents, 1000);

      const quoteReq = seenRequests.find((q) => q.url.includes('/api/public/checkout/create-quote'));
      assert.ok(quoteReq, 'expected quote request');
      assert.equal(quoteReq.url, 'https://pay.zaprite.com/api/public/checkout/create-quote');
      const authHeader = quoteReq.headers?.Authorization ?? quoteReq.headers?.authorization;
      assert.equal(authHeader, undefined, 'pay.zaprite.com MUST NOT receive ZAPRITE_API_KEY');
      const quoteBody = JSON.parse(quoteReq.body);
      assert.equal(quoteBody.orderId, 'ord_http_1');
      assert.equal(quoteBody.orderAccess, 'topSecretAccessToken88');
      assert.equal(quoteBody.transactionMethod, 'LIGHTNING');
    } finally {
      await r.close();
    }
  });

  test('webhook security: 405, 404, bad token 401, HMAC validation, unknown orderId, mismatch, transient 5xx', async () => {
    const zDouble = makeZapriteDouble();
    const r = await startRouter(
      { ZAPRITE_WEBHOOK_HMAC_SECRET: TEST_WEBHOOK_HMAC },
      { zapriteClient: zDouble }
    );
    try {
      // Non-POST -> 405 with Allow: POST
      const getRes = await fetch(`${r.baseUrl}/webhooks/zaprite/${TEST_WEBHOOK_TOKEN}`, { method: 'GET' });
      assert.equal(getRes.status, 405);
      assert.equal(getRes.headers.get('allow'), 'POST');
      assert.equal(getRes.headers.get('cache-control'), 'no-store');

      // Extra subpath -> 404 JSON (does not fall through to mcpApp)
      const extraRes = await fetch(`${r.baseUrl}/webhooks/zaprite/${TEST_WEBHOOK_TOKEN}/extra`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
      });
      assert.equal(extraRes.status, 404);

      // Missing token -> 404 JSON
      const noTokRes = await fetch(`${r.baseUrl}/webhooks/zaprite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
      });
      assert.equal(noTokRes.status, 404);

      // Bad token -> 401
      const badTokRes = await fetch(`${r.baseUrl}/webhooks/zaprite/wrong_token_value_1234567890123456`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventType: 'order.change', orderId: 'ord_1', orgId: TEST_ORG_ID })
      });
      assert.equal(badTokRes.status, 401);

      const signBody = (bodyStr) => createHmac('sha256', TEST_WEBHOOK_HMAC).update(bodyStr, 'utf8').digest('hex');

      // Malformed non-hex HMAC -> 401
      const payload = JSON.stringify({ eventType: 'order.change', orderId: 'ord_unknown', orgId: TEST_ORG_ID });
      const badHmacRes = await fetch(`${r.baseUrl}/webhooks/zaprite/${TEST_WEBHOOK_TOKEN}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-zaprite-signature': 'sha256=zzzz_not_valid_hex_000000000000000000000000000000000000000000000'
        },
        body: payload
      });
      assert.equal(badHmacRes.status, 401);

      // Valid sha256= HMAC with unknown orderId -> 200 ignored, 0 outbound calls
      const unknownRes = await fetch(`${r.baseUrl}/webhooks/zaprite/${TEST_WEBHOOK_TOKEN}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-zaprite-signature': `sha256=${signBody(payload)}`
        },
        body: payload
      });
      assert.equal(unknownRes.status, 200);
      assert.deepEqual(await unknownRes.json(), { ok: true, ignored: true });
      assert.equal(zDouble.calls.getOrder.length, 0);

      // Valid raw hex HMAC with wrong orgId -> 200 ignored, 0 outbound calls
      const wrongOrgPayload = JSON.stringify({ eventType: 'order.change', orderId: 'ord_1', orgId: 'org_other' });
      const wrongOrgRes = await fetch(`${r.baseUrl}/webhooks/zaprite/${TEST_WEBHOOK_TOKEN}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-zaprite-signature': signBody(wrongOrgPayload)
        },
        body: wrongOrgPayload
      });
      assert.equal(wrongOrgRes.status, 200);
      assert.deepEqual(await wrongOrgRes.json(), { ok: true, ignored: true });
      assert.equal(zDouble.calls.getOrder.length, 0);

      // Create an order, then tamper totalAmount in GET /v1/orders -> ZAPRITE_ORDER_MISMATCH -> 200 ignored, $0 credited
      const acct = await createAccount(r.baseUrl);
      const createRes = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${acct.account_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pack_id: 'pack_10' })
      });
      const order = await createRes.json();
      const stored = zDouble.orders.get(order.zaprite_order_id);
      stored.totalAmount = 9999; // tampered
      stored.status = 'PAID';
      stored.paidAt = new Date().toISOString();
      stored.transactions = [{ status: 'CONFIRMED', method: 'LIGHTNING', id: 'tx_1' }];

      const whMismatchPayload = JSON.stringify({
        eventType: 'order.change',
        orderId: order.zaprite_order_id,
        orgId: TEST_ORG_ID
      });
      const mismatchRes = await fetch(`${r.baseUrl}/webhooks/zaprite/${TEST_WEBHOOK_TOKEN}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-zaprite-signature': signBody(whMismatchPayload) },
        body: whMismatchPayload
      });
      assert.equal(mismatchRes.status, 200);
      assert.equal((await mismatchRes.json()).error, 'ZAPRITE_ORDER_MISMATCH');
      assert.equal(r.billingLedger.getBalance(acct.account.account_id).paidMicros, 0);

      // Transient Zaprite 5xx on webhook -> 502
      stored.totalAmount = 1000;
      zDouble.setGetOrderImpl(async () => {
        const err = new Error('Zaprite 503');
        err.status = 503;
        throw err;
      });
      const transientRes = await fetch(`${r.baseUrl}/webhooks/zaprite/${TEST_WEBHOOK_TOKEN}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-zaprite-signature': signBody(whMismatchPayload) },
        body: whMismatchPayload
      });
      assert.equal(transientRes.status, 502);
    } finally {
      await r.close();
    }
  });

  test('lifecycle, OVERPAID strict amount_micros, late settlement after local expiry, concurrency, cross-tenant 404, cooldown vs webhook bypass', async () => {
    let nowMs = BASE_NOW_MS;
    const zDouble = makeZapriteDouble();
    const r = await startRouter({}, { zapriteClient: zDouble, nowMs: () => nowMs });
    try {
      const acctA = await createAccount(r.baseUrl);
      const acctB = await createAccount(r.baseUrl);

      // Create order for acctA ($25)
      const c1 = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${acctA.account_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pack_id: 'pack_25' })
      });
      const ord1 = await c1.json();

      // Cross-tenant GET -> 404
      const crossRes = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite/${ord1.reservation_id}`, {
        headers: { Authorization: `Bearer ${acctB.account_token}` }
      });
      assert.equal(crossRes.status, 404);

      // Poll within cooldown makes 0 outbound calls
      const beforeCalls = zDouble.calls.getOrder.length;
      const pollImmediate = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite/${ord1.reservation_id}`, {
        headers: { Authorization: `Bearer ${acctA.account_token}` }
      });
      assert.equal(pollImmediate.status, 200);
      assert.equal(zDouble.calls.getOrder.length, beforeCalls);

      // Advance past cooldown; PROCESSING and UNDERPAID never credit
      nowMs += ZAPRITE_POLL_MIN_INTERVAL_MS + 100;
      const rec1 = zDouble.orders.get(ord1.zaprite_order_id);
      rec1.status = 'PROCESSING';
      const pollProc = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite/${ord1.reservation_id}`, {
        headers: { Authorization: `Bearer ${acctA.account_token}` }
      });
      assert.equal((await pollProc.json()).status, 'processing');
      assert.equal(r.billingLedger.getBalance(acctA.account.account_id).paidMicros, 0);

      nowMs += ZAPRITE_POLL_MIN_INTERVAL_MS + 100;
      rec1.status = 'UNDERPAID';
      const pollUnder = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite/${ord1.reservation_id}`, {
        headers: { Authorization: `Bearer ${acctA.account_token}` }
      });
      assert.equal((await pollUnder.json()).status, 'underpaid');
      assert.equal(r.billingLedger.getBalance(acctA.account.account_id).paidMicros, 0);

      // PAID without CONFIRMED tx holds as processing and never credits
      nowMs += ZAPRITE_POLL_MIN_INTERVAL_MS + 100;
      rec1.status = 'PAID';
      rec1.paidAt = new Date(nowMs).toISOString();
      rec1.transactions = [{ status: 'PENDING', method: 'BITCOIN', id: 'btc_unconf' }];
      const pollUnconf = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite/${ord1.reservation_id}`, {
        headers: { Authorization: `Bearer ${acctA.account_token}` }
      });
      assert.equal((await pollUnconf.json()).status, 'processing');
      assert.equal(r.billingLedger.getBalance(acctA.account.account_id).paidMicros, 0);

      // OVERPAID with valid paidAt + CONFIRMED tx credits strictly amount_micros (25_000_000), concurrent webhook + poll credit strictly once
      rec1.status = 'OVERPAID';
      rec1.paidAt = new Date(nowMs).toISOString();
      rec1.transactions = [{ status: 'CONFIRMED', method: 'BITCOIN', id: 'btc_tx_1' }];
      nowMs += ZAPRITE_POLL_MIN_INTERVAL_MS + 100;

      const whBody = JSON.stringify({
        eventType: 'order.change',
        orderId: ord1.zaprite_order_id,
        orgId: TEST_ORG_ID
      });
      const [whRes, pollRes] = await Promise.all([
        fetch(`${r.baseUrl}/webhooks/zaprite/${TEST_WEBHOOK_TOKEN}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: whBody
        }),
        fetch(`${r.baseUrl}/v1/billing/topup/zaprite/${ord1.zaprite_order_id}`, {
          headers: { Authorization: `Bearer ${acctA.account_token}` }
        })
      ]);
      assert.equal(whRes.status, 200);
      assert.equal(pollRes.status, 200);
      assert.equal(r.billingLedger.getBalance(acctA.account.account_id).paidMicros, 25_000_000);
      const dbRow1 = r.routerDb.prepare('SELECT status, overpaid FROM zaprite_topup_orders WHERE reservation_id = ?').get(ord1.reservation_id);
      assert.equal(dbRow1.status, 'credited');
      assert.equal(dbRow1.overpaid, 1);

      // Late settlement arriving AFTER local 'expired' transition credits via webhook AND via <7d poll
      const c2 = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${acctA.account_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pack_id: 'pack_10' })
      });
      const ord2 = await c2.json();
      const c3 = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${acctA.account_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pack_id: 'pack_5' })
      });
      const ord3 = await c3.json();

      // Advance past TTL so both become locally expired
      nowMs += ZAPRITE_ORDER_TTL_MS + 1000;
      const rec2 = zDouble.orders.get(ord2.zaprite_order_id);
      const rec3 = zDouble.orders.get(ord3.zaprite_order_id);
      // Force local expiry via billing summary read
      await r.stripePlans.getAccountBillingSummary(acctA.account.account_id, nowMs);
      assert.equal(
        r.routerDb.prepare('SELECT status FROM zaprite_topup_orders WHERE reservation_id = ?').get(ord2.reservation_id).status,
        'expired'
      );

      // Late settlement for ord2 via webhook
      rec2.status = 'PAID';
      rec2.paidAt = new Date(nowMs).toISOString();
      rec2.transactions = [{ status: 'CONFIRMED', method: 'LIGHTNING', id: 'ln_late_2' }];
      const lateWh = await fetch(`${r.baseUrl}/webhooks/zaprite/${TEST_WEBHOOK_TOKEN}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventType: 'order.change', orderId: ord2.zaprite_order_id, orgId: TEST_ORG_ID })
      });
      assert.equal(lateWh.status, 200);
      assert.equal((await lateWh.json()).status, 'credited');
      assert.equal(r.billingLedger.getBalance(acctA.account.account_id).paidMicros, 35_000_000);

      // Late settlement for ord3 via <7d GET poll
      rec3.status = 'COMPLETE';
      rec3.paidAt = new Date(nowMs).toISOString();
      rec3.transactions = [{ status: 'CONFIRMED', method: 'BITCOIN', id: 'btc_late_3' }];
      const latePoll = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite/${ord3.reservation_id}`, {
        headers: { Authorization: `Bearer ${acctA.account_token}` }
      });
      assert.equal(latePoll.status, 200);
      assert.equal((await latePoll.json()).status, 'credited');
      assert.equal(r.billingLedger.getBalance(acctA.account.account_id).paidMicros, 40_000_000);

      // Explicit CANCELED releases cap before expires_at_ms
      const c4 = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${acctA.account_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pack_id: 'pack_100' })
      });
      const ord4 = await c4.json();
      assert.equal(
        (await r.stripePlans.getAccountBillingSummary(acctA.account.account_id, nowMs)).open_zaprite_topup_loads_micros,
        100_000_000
      );
      zDouble.orders.get(ord4.zaprite_order_id).status = 'CANCELED';
      const cancelWh = await fetch(`${r.baseUrl}/webhooks/zaprite/${TEST_WEBHOOK_TOKEN}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventType: 'order.change', orderId: ord4.zaprite_order_id, orgId: TEST_ORG_ID })
      });
      assert.equal((await cancelWh.json()).status, 'expired');
      assert.equal(
        (await r.stripePlans.getAccountBillingSummary(acctA.account.account_id, nowMs)).open_zaprite_topup_loads_micros,
        0
      );

      // Null-zaprite_order_id pending_create row poll makes 0 outbound calls
      const pendingResId = `zptres_${'aa'.repeat(16)}`;
      r.routerDb.prepare(
        `INSERT INTO zaprite_topup_orders
          (reservation_id, external_uniq_id, zaprite_order_id, zaprite_org_id, account_id, idempotency_key,
           pack_id, amount_cents, amount_micros, currency, checkout_url, status, created_at_ms, expires_at_ms, updated_at_ms)
         VALUES (?, ?, NULL, NULL, ?, NULL, 'pack_5', 500, 5000000, 'USD', NULL, 'pending_create', ?, ?, ?)`
      ).run(pendingResId, `402zpt_${'aa'.repeat(16)}`, acctA.account.account_id, nowMs, nowMs + ZAPRITE_ORDER_TTL_MS, nowMs);
      const callsBeforePending = zDouble.calls.getOrder.length;
      const pendingPoll = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite/${pendingResId}`, {
        headers: { Authorization: `Bearer ${acctA.account_token}` }
      });
      assert.equal(pendingPoll.status, 200);
      assert.equal((await pendingPoll.json()).status, 'pending_create');
      assert.equal(zDouble.calls.getOrder.length, callsBeforePending);
    } finally {
      await r.close();
    }
  });

  test('unified FinCEN $2,000/day & $2,000 balance caps across Stripe + x402 + Zaprite, over_cap_review, frozen_review, and Stripe dispute freeze', async () => {
    let nowMs = BASE_NOW_MS;
    const zDouble = makeZapriteDouble();
    const r = await startRouter(
      {
        ZAPRITE_MAX_PACK_USD: '2000',
        STRIPE_TEST_BILLING_ENABLED: 'true',
        STRIPE_SECRET_KEY: 'sk_test_local-only',
        STRIPE_WEBHOOK_SECRET: TEST_STRIPE_WEBHOOK_SECRET
      },
      { zapriteClient: zDouble, nowMs: () => nowMs }
    );
    try {
      const acct = await createAccount(r.baseUrl);
      const accountId = acct.account.account_id;

      // Credit $1,500 via Stripe credit_pack + $400 open x402 reservation => $1,900 used
      r.billingLedger.creditAccount({
        accountId,
        kind: 'credit_pack',
        bucket: 'paid',
        amountMicros: 1_500_000_000,
        refId: 'stripe:checkout:cs_cap_1',
        nowMs
      });
      r.routerDb.prepare(
        `INSERT INTO x402_topup_reservations
          (reservation_id, account_id, pack_id, amount_micros, status, created_at_ms, expires_at_ms, completed_at_ms)
         VALUES ('x402res_cap_1', ?, 'pack_100', 400000000, 'pending', ?, ?, NULL)`
      ).run(accountId, nowMs, nowMs + 60_000);

      // Requesting $150 Zaprite order exceeds $2,000 cap -> 409
      const overRes = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${acct.account_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount_usd: 150 })
      });
      assert.equal(overRes.status, 409);

      // Requesting $100 Zaprite order fits exact $2,000 cap -> 201
      const fitRes = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${acct.account_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pack_id: 'pack_100' })
      });
      assert.equal(fitRes.status, 201);
      const fitOrd = await fitRes.json();

      // Verify summary includes zaprite fields and leaves open_checkout_loads_micros Stripe-only
      const summary = await r.stripePlans.getAccountBillingSummary(accountId, nowMs);
      assert.equal(summary.zaprite_topup_enabled, true);
      assert.equal(summary.zaprite_max_pack_usd, 2000);
      assert.equal(summary.open_zaprite_topup_loads_micros, 100_000_000);
      assert.equal(summary.open_checkout_loads_micros, 0);
      assert.equal(summary.zaprite_credit_packs.length, Object.keys(ZAPRITE_CREDIT_PACKS).length);

      // Post-settlement over_cap_review: push completed loads over cap before webhook settles fitOrd
      r.billingLedger.creditAccount({
        accountId,
        kind: 'x402_topup',
        bucket: 'paid',
        amountMicros: 450_000_000,
        refId: 'x402:topup:0x' + '11'.repeat(32),
        nowMs
      });
      const recFit = zDouble.orders.get(fitOrd.zaprite_order_id);
      recFit.status = 'PAID';
      recFit.paidAt = new Date(nowMs).toISOString();
      recFit.transactions = [{ status: 'CONFIRMED', method: 'LIGHTNING', id: 'ln_overcap' }];
      const whOverCap = await fetch(`${r.baseUrl}/webhooks/zaprite/${TEST_WEBHOOK_TOKEN}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventType: 'order.change', orderId: fitOrd.zaprite_order_id, orgId: TEST_ORG_ID })
      });
      assert.equal(whOverCap.status, 200);
      assert.equal((await whOverCap.json()).status, 'over_cap_review');
      assert.equal(r.billingLedger.getBalance(accountId).paidMicros, 1_950_000_000);

      // Frozen review on settlement after account freeze
      const acct2 = await createAccount(r.baseUrl);
      const ord2 = await (await fetch(`${r.baseUrl}/v1/billing/topup/zaprite`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${acct2.account_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pack_id: 'pack_10' })
      })).json();
      r.routerDb.prepare('UPDATE accounts SET frozen_at_ms = ?, frozen_reason = ? WHERE account_id = ?')
        .run(nowMs, 'manual_freeze', acct2.account.account_id);
      const rec2 = zDouble.orders.get(ord2.zaprite_order_id);
      rec2.status = 'PAID';
      rec2.paidAt = new Date(nowMs).toISOString();
      rec2.transactions = [{ status: 'CONFIRMED', method: 'LIGHTNING', id: 'ln_frozen' }];
      const whFrozen = await fetch(`${r.baseUrl}/webhooks/zaprite/${TEST_WEBHOOK_TOKEN}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventType: 'order.change', orderId: ord2.zaprite_order_id, orgId: TEST_ORG_ID })
      });
      assert.equal(whFrozen.status, 200);
      assert.equal((await whFrozen.json()).status, 'frozen_review');
      assert.equal(r.billingLedger.getBalance(acct2.account.account_id).paidMicros, 0);

      // Stripe dispute freeze expires open Zaprite orders and fails pending_create orders
      const acct3 = await createAccount(r.baseUrl);
      const openOrd3 = await (await fetch(`${r.baseUrl}/v1/billing/topup/zaprite`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${acct3.account_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pack_id: 'pack_10' })
      })).json();
      const pendingOrd3Id = `zptres_${'bb'.repeat(16)}`;
      r.routerDb.prepare(
        `INSERT INTO zaprite_topup_orders
          (reservation_id, external_uniq_id, zaprite_order_id, zaprite_org_id, account_id, idempotency_key,
           pack_id, amount_cents, amount_micros, currency, checkout_url, status, created_at_ms, expires_at_ms, updated_at_ms)
         VALUES (?, ?, NULL, NULL, ?, NULL, 'pack_5', 500, 5000000, 'USD', 'https://pay.zaprite.com/order/x', 'pending_create', ?, ?, ?)`
      ).run(pendingOrd3Id, `402zpt_${'bb'.repeat(16)}`, acct3.account.account_id, nowMs, nowMs + ZAPRITE_ORDER_TTL_MS, nowMs);

      r.routerDb.prepare('INSERT INTO stripe_customers (stripe_customer_id, account_id, created_at_ms) VALUES (?, ?, ?)')
        .run('cus_dispute_3', acct3.account.account_id, nowMs);

      const stripe = r.stripePlans.getStripeClient();
      const disputePayload = JSON.stringify({
        id: 'evt_dispute_zaprite_3',
        object: 'event',
        type: 'charge.dispute.created',
        livemode: false,
        data: {
          object: {
            id: 'dp_zaprite_3',
            charge: 'ch_zaprite_3',
            metadata: { account_id: acct3.account.account_id }
          }
        }
      });
      const sig = stripe.webhooks.generateTestHeaderString({
        payload: disputePayload,
        secret: TEST_STRIPE_WEBHOOK_SECRET
      });
      const dispRes = await fetch(`${r.baseUrl}/webhooks/stripe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'stripe-signature': sig },
        body: disputePayload
      });
      assert.equal(dispRes.status, 200);

      const afterOpen = r.routerDb.prepare('SELECT status, checkout_url FROM zaprite_topup_orders WHERE reservation_id = ?').get(openOrd3.reservation_id);
      const afterPending = r.routerDb.prepare('SELECT status, checkout_url FROM zaprite_topup_orders WHERE reservation_id = ?').get(pendingOrd3Id);
      assert.equal(afterOpen.status, 'expired');
      assert.equal(afterOpen.checkout_url, null);
      assert.equal(afterPending.status, 'failed');
      assert.equal(afterPending.checkout_url, null);
    } finally {
      await r.close();
    }
  });

  test('Issue #663: Zaprite top-up rejects valid vk_ sub-keys with 403 before accountLimiter/frozen checks and returns 401 for invalid/expired/revoked vk_ tokens', async () => {
    let nowMs = BASE_NOW_MS;
    const zDouble = makeZapriteDouble();
    const r = await startRouter(
      {},
      {
        zapriteClient: zDouble,
        nowMs: () => nowMs,
        zapriteRateLimit: { maxRequests: 3, windowMs: 60_000 }
      }
    );
    try {
      const acct = await createAccount(r.baseUrl);
      const accountId = acct.account.account_id;
      const validKey = await mintKey(r.baseUrl, accountId);

      // Create one real order using 402a_ master token so GET /:orderId has a real order to target
      const created = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${acct.account_token}`,
          'Content-Type': 'application/json',
          'X-Forwarded-For': '198.51.100.1'
        },
        body: JSON.stringify({ pack_id: 'pack_10' })
      });
      assert.equal(created.status, 201);
      const ord = await created.json();
      const callsBefore = zDouble.calls.createOrder.length + zDouble.calls.getOrder.length;

      // 1. Valid vk_ sub-key receives 403 FORBIDDEN on POST and GET with 0 Zaprite calls
      const postVk = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${validKey.token}`,
          'Content-Type': 'application/json',
          'X-Forwarded-For': '198.51.100.2'
        },
        body: JSON.stringify({ pack_id: 'pack_10' })
      });
      assert.equal(postVk.status, 403);
      const postVkBody = await postVk.json();
      assert.equal(postVkBody.error, 'FORBIDDEN');
      assert.match(postVkBody.detail, /402a_/);

      const getVk = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite/${ord.reservation_id}`, {
        headers: {
          Authorization: `Bearer ${validKey.token}`,
          'X-Forwarded-For': '198.51.100.3'
        }
      });
      assert.equal(getVk.status, 403);
      const getVkBody = await getVk.json();
      assert.equal(getVkBody.error, 'FORBIDDEN');
      assert.match(getVkBody.detail, /402a_/);
      assert.equal(zDouble.calls.createOrder.length + zDouble.calls.getOrder.length, callsBefore);

      // 2. Burst of valid vk_ calls (> maxRequests=3 across distinct IPs) MUST NOT exhaust accountLimiter for 402a_
      for (let i = 0; i < 6; i++) {
        const burst = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${validKey.token}`,
            'Content-Type': 'application/json',
            'X-Forwarded-For': `198.51.100.${10 + i}`
          },
          body: JSON.stringify({ pack_id: 'pack_10' })
        });
        assert.equal(burst.status, 403);
      }

      // 402a_ master token still succeeds on POST (201) and GET (200)
      const masterPost = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${acct.account_token}`,
          'Content-Type': 'application/json',
          'X-Forwarded-For': '198.51.100.50'
        },
        body: JSON.stringify({ pack_id: 'pack_5' })
      });
      assert.equal(masterPost.status, 201);

      const masterGet = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite/${ord.reservation_id}`, {
        headers: {
          Authorization: `Bearer ${acct.account_token}`,
          'X-Forwarded-For': '198.51.100.51'
        }
      });
      assert.equal(masterGet.status, 200);

      // 3. Forged, expired, and revoked vk_ tokens MUST return 401 UNAUTHORIZED (not 403)
      const { issueVerificationKey, revokeVerificationKey } = await import('../dist/auth.js');
      const expired = issueVerificationKey(r.routerDb, accountId, {
        encryptionKeyHex: r.config.stateKeyHex,
        expiresAt: new Date(nowMs - 60_000).toISOString()
      });
      const revoked = issueVerificationKey(r.routerDb, accountId, {
        encryptionKeyHex: r.config.stateKeyHex
      });
      revokeVerificationKey(r.routerDb, revoked.vkId);

      for (const [label, tok] of [
        ['forged', 'vk_0123456789abcdef0123456789abcdef.forgedmacaroonpayload'],
        ['expired', expired.token],
        ['revoked', revoked.token]
      ]) {
        const res = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tok}`,
            'Content-Type': 'application/json',
            'X-Forwarded-For': `198.51.100.${label === 'forged' ? 60 : label === 'expired' ? 61 : 62}`
          },
          body: JSON.stringify({ pack_id: 'pack_10' })
        });
        assert.equal(res.status, 401, `${label} vk_ token must return 401`);
        assert.equal(res.headers.get('www-authenticate'), 'Bearer');
      }

      // 4. Valid vk_ on frozen account still returns 403 FORBIDDEN (not ACCOUNT_FROZEN)
      r.routerDb.prepare('UPDATE accounts SET frozen_at_ms = ? WHERE account_id = ?').run(nowMs, accountId);
      const frozenVk = await fetch(`${r.baseUrl}/v1/billing/topup/zaprite`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${validKey.token}`,
          'Content-Type': 'application/json',
          'X-Forwarded-For': '198.51.100.70'
        },
        body: JSON.stringify({ pack_id: 'pack_10' })
      });
      assert.equal(frozenVk.status, 403);
      assert.equal((await frozenVk.json()).error, 'FORBIDDEN');
    } finally {
      await r.close();
    }
  });
});
