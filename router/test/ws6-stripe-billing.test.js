import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import Stripe from 'stripe';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig } from '../dist/config.js';
import { openRouterDb } from '../dist/db.js';
import { createRouterApp } from '../dist/index.js';
import { sanitizeBackupText, secretEnvFromConfig } from '../dist/backup.js';
import { issueToken } from '../dist/auth.js';
import {
  RedisSpendCapStore,
  SqliteSpendCapStore,
  LUA_SCRIPTS
} from '../dist/spend-caps.js';
import { createAdapterRegistry } from '../dist/settlement/index.js';
import {
  isLiveStripeKey,
  assertStripeBootSafety,
  STRIPE_MONTHLY_PLANS,
  STRIPE_CREDIT_PACKS,
  CLOSED_LOOP_DAILY_CAP_MICROS,
  STRIPE_OVERAGE_METER_UNIT
} from '../dist/billing/stripe-plans.js';

const TEST_STATE_KEY = '33'.repeat(32);
const TEST_INTERNAL_SECRET = 'test-router-internal-secret-ws64';
const TEST_ADMIN_SECRET = 'test-router-admin-secret-ws64';
const TEST_WEBHOOK_SECRET = 'test-stripe-webhook-signing-secret';
const SYNTHETIC_SK_LIVE = 'sk_live_local-only';
const SYNTHETIC_RK_LIVE = 'rk_live_local-only';
const SYNTHETIC_SK_TEST = 'sk_test_local-only';
const SYNTHETIC_RK_TEST = 'rk_test_local-only';

const BASE_NOW_MS = Date.UTC(2026, 6, 1, 12, 0, 0);

function makeConfig(overrides = {}) {
  const dataDir = overrides.ROUTER_DATA_DIR ?? mkdtempSync(join(tmpdir(), 'ws6-stripe-billing-'));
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
    ...overrides
  });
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

function assertLedgerReconciled(db, accountId) {
  const bal = db
    .prepare('SELECT paid_micros, trial_paid_micros, trial_zero_cogs_micros FROM account_balances WHERE account_id = ?')
    .get(accountId);
  assert.ok(bal, `expected account_balances row for ${accountId}`);
  assert.ok(bal.paid_micros >= 0, `paid_micros must be >= 0 (got ${bal.paid_micros})`);
  const rows = db
    .prepare(
      `SELECT bucket, COALESCE(SUM(amount_micros), 0) AS total
       FROM billing_ledger_entries
       WHERE account_id = ?
       GROUP BY bucket`
    )
    .all(accountId);
  const sums = { paid: 0, paid_trial: 0, zero_cogs_trial: 0 };
  for (const r of rows) sums[r.bucket] = r.total;
  assert.equal(bal.paid_micros, sums.paid, 'paid_micros must equal SUM(billing_ledger_entries)');
  assert.equal(bal.trial_paid_micros, sums.paid_trial, 'trial_paid_micros must equal SUM(billing_ledger_entries)');
  assert.equal(
    bal.trial_zero_cogs_micros,
    sums.zero_cogs_trial,
    'trial_zero_cogs_micros must equal SUM(billing_ledger_entries)'
  );
}

async function createAccount(baseUrl, { github_id, github_login, email }) {
  const res = await fetch(`${baseUrl}/internal/accounts/oauth/github`, {
    method: 'POST',
    headers: internalHeaders(),
    body: JSON.stringify({ github_id, github_login, email })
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

function makeStripeBillingDouble(opts = {}) {
  let customerSeq = 0;
  let sessionSeq = 0;
  const customersByIdem = new Map();
  const calls = {
    customersCreate: [],
    checkoutCreate: [],
    portalCreate: [],
    meterEventsCreate: [],
    chargesRetrieve: [],
    paymentIntentsRetrieve: []
  };
  const charges = new Map(Object.entries(opts.charges ?? {}));
  const paymentIntents = new Map(Object.entries(opts.paymentIntents ?? {}));
  let checkoutCreateImpl = opts.checkoutCreateImpl ?? null;
  let meterEventsCreateImpl = opts.meterEventsCreateImpl ?? null;
  const webhooksClient = new Stripe(SYNTHETIC_SK_TEST);

  return {
    calls,
    charges,
    paymentIntents,
    setCheckoutCreateImpl(fn) {
      checkoutCreateImpl = fn;
    },
    setMeterEventsCreateImpl(fn) {
      meterEventsCreateImpl = fn;
    },
    customers: {
      async create(params, reqOpts) {
        calls.customersCreate.push({ params, reqOpts });
        const idem = reqOpts?.idempotencyKey;
        if (idem && customersByIdem.has(idem)) {
          return customersByIdem.get(idem);
        }
        customerSeq += 1;
        const cust = { id: `cus_test_${customerSeq}`, email: params?.email ?? null, metadata: params?.metadata ?? {} };
        if (idem) customersByIdem.set(idem, cust);
        return cust;
      }
    },
    checkout: {
      sessions: {
        async create(params, reqOpts) {
          calls.checkoutCreate.push({ params, reqOpts });
          if (checkoutCreateImpl) return checkoutCreateImpl(params, reqOpts);
          sessionSeq += 1;
          const id = `cs_test_${sessionSeq}`;
          return {
            id,
            url: `https://checkout.stripe.com/c/pay/${id}`,
            expires_at: params.expires_at
          };
        }
      }
    },
    billingPortal: {
      sessions: {
        async create(params, reqOpts) {
          calls.portalCreate.push({ params, reqOpts });
          return {
            id: `bps_test_${calls.portalCreate.length}`,
            url: `https://billing.stripe.com/p/session/test_${calls.portalCreate.length}`
          };
        }
      }
    },
    billing: {
      meterEvents: {
        async create(params, reqOpts) {
          calls.meterEventsCreate.push({ params, reqOpts });
          if (meterEventsCreateImpl) return meterEventsCreateImpl(params, reqOpts);
          return { identifier: params.identifier, event_name: params.event_name };
        }
      }
    },
    charges: {
      async retrieve(id, reqOpts) {
        calls.chargesRetrieve.push({ id, reqOpts });
        const found = charges.get(id);
        if (!found) throw new Error(`No such charge: ${id}`);
        if (found instanceof Error) throw found;
        return found;
      }
    },
    paymentIntents: {
      async retrieve(id, reqOpts) {
        calls.paymentIntentsRetrieve.push({ id, reqOpts });
        const found = paymentIntents.get(id);
        if (!found) throw new Error(`No such payment_intent: ${id}`);
        if (found instanceof Error) throw found;
        return found;
      }
    },
    webhooks: webhooksClient.webhooks
  };
}

async function sendSignedWebhook(baseUrl, eventObj, { secret = TEST_WEBHOOK_SECRET, signature } = {}) {
  const payload = JSON.stringify(eventObj);
  const sig =
    signature !== undefined
      ? signature
      : Stripe.webhooks.generateTestHeaderString({ payload, secret });
  const headers = { 'Content-Type': 'application/json' };
  if (sig !== null) headers['stripe-signature'] = sig;
  const res = await fetch(`${baseUrl}/webhooks/stripe`, {
    method: 'POST',
    headers,
    body: payload
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, text, json };
}

function createInMemoryRedisClient(luaScripts, { failOnSetKillSwitch = false } = {}) {
  const hashes = new Map();
  const zsets = new Map();
  const sets = new Map();
  let killSwitchError = failOnSetKillSwitch ? new Error('Redis ECONNREFUSED') : null;

  const getHash = (k) => {
    let h = hashes.get(k);
    if (!h) {
      h = new Map();
      hashes.set(k, h);
    }
    return h;
  };
  const getZset = (k) => {
    let z = zsets.get(k);
    if (!z) {
      z = new Map();
      zsets.set(k, z);
    }
    return z;
  };
  const getSet = (k) => {
    let s = sets.get(k);
    if (!s) {
      s = new Set();
      sets.set(k, s);
    }
    return s;
  };
  const sumZsetGt = (zKey, hKey, minExclusive) => {
    const z = zsets.get(zKey);
    const h = hashes.get(hKey);
    if (!z || !h) return { count: 0, sum: 0 };
    let count = 0;
    let sum = 0;
    for (const [member, score] of z.entries()) {
      if (score > minExclusive) {
        count += 1;
        sum += Number(h.get(member) ?? 0);
      }
    }
    return { count, sum };
  };
  const checkKill = (ksKey, principal, vkId) => {
    const ks = hashes.get(ksKey);
    if (!ks) return null;
    if (ks.get('*') === '1') return '*';
    if (ks.get(`principal:${principal}`) === '1') return `principal:${principal}`;
    if (vkId && ks.get(`vk:${vkId}`) === '1') return `vk:${vkId}`;
    return null;
  };

  return {
    setKillSwitchError(err) {
      killSwitchError = err;
    },
    async eval(script, keys, args) {
      if (script === luaScripts.RESERVE_LUA) {
        const [ksKey, resKey, principalsKey, pPendingKey, pPendingAmtKey, pCommittedKey, pCommittedAmtKey] = keys;
        const [runId, principal, vkId, amountMicrosStr, , principalLimitStr, , , , nowMsStr, expiresAtMsStr, windowMsStr] = args;
        const killed = checkKill(ksKey, principal, vkId);
        if (killed) return ['ERR', 'KILL_SWITCH_ACTIVE', killed];
        const nowMs = Number(nowMsStr);
        const expiresAtMs = Number(expiresAtMsStr);
        const cutoff = nowMs - Number(windowMsStr);
        const amountMicros = Number(amountMicrosStr);
        const principalLimit = Number(principalLimitStr);
        const pPend = sumZsetGt(pPendingKey, pPendingAmtKey, nowMs);
        const pComm = sumZsetGt(pCommittedKey, pCommittedAmtKey, cutoff);
        if (pPend.sum + pComm.sum + amountMicros > principalLimit) {
          return ['ERR', 'DAILY_CAP_EXCEEDED', `principal:${pPend.sum + pComm.sum + amountMicros}:${principalLimit}`];
        }
        const h = getHash(resKey);
        h.set('principal', principal);
        h.set('vk_id', vkId);
        h.set('reserved_micros', String(amountMicros));
        h.set('status', 'pending');
        h.set('created_at_ms', String(nowMs));
        h.set('expires_at_ms', String(expiresAtMs));
        getSet(principalsKey).add(principal);
        getZset(pPendingKey).set(runId, expiresAtMs);
        getHash(pPendingAmtKey).set(runId, String(amountMicros));
        return ['OK', String(expiresAtMs)];
      }
      if (script === luaScripts.COMMIT_LUA) {
        const [resKey, principalsKey, pPendingKey, pPendingAmtKey, pCommittedKey, pCommittedAmtKey] = keys;
        const [runId, actualMicrosStr, nowMsStr] = args;
        const h = hashes.get(resKey);
        if (!h) return ['ERR', 'NOT_FOUND', 'missing'];
        const principal = h.get('principal');
        getZset(pPendingKey).delete(runId);
        getHash(pPendingAmtKey).delete(runId);
        getZset(pCommittedKey).set(runId, Number(nowMsStr));
        getHash(pCommittedAmtKey).set(runId, actualMicrosStr);
        getSet(principalsKey).add(principal);
        h.set('status', 'committed');
        h.set('actual_micros', actualMicrosStr);
        return ['OK', '0', actualMicrosStr];
      }
      if (script === luaScripts.SCOPE_STATS_LUA) {
        const [pendingKey, pendingAmtKey, committedKey, committedAmtKey, refundsKey, refundAmtKey] = keys;
        const nowMs = Number(args[0]);
        const cutoff = nowMs - Number(args[1]);
        const pend = sumZsetGt(pendingKey, pendingAmtKey, nowMs);
        const comm = sumZsetGt(committedKey, committedAmtKey, cutoff);
        const ref = sumZsetGt(refundsKey, refundAmtKey, cutoff);
        return [String(comm.sum), String(pend.sum), String(ref.count), String(ref.sum)];
      }
      if (script === luaScripts.PREFLIGHT_LUA) {
        const [ksKey] = keys;
        const [principal, vkId] = args;
        const killed = checkKill(ksKey, principal, vkId);
        if (killed) return ['ERR', 'KILL_SWITCH_ACTIVE', killed];
        return ['OK'];
      }
      if (script === luaScripts.REFUND_ABUSE_LUA) {
        return ['0', '0'];
      }
      if (script === luaScripts.RELEASE_LUA) {
        return ['OK', '1', '0'];
      }
      throw new Error('Unhandled Lua script in test double');
    },
    async hgetall(key) {
      const h = hashes.get(key);
      return h ? Object.fromEntries(h.entries()) : {};
    },
    async hset(key, field, value) {
      if (killSwitchError && key.includes(':ks')) throw killSwitchError;
      getHash(key).set(field, value);
      return 1;
    },
    async hdel(key, field) {
      const h = hashes.get(key);
      return h && h.delete(field) ? 1 : 0;
    },
    async smembers(key) {
      const s = sets.get(key);
      return s ? Array.from(s.values()) : [];
    },
    async close() {}
  };
}

function makeX402ChallengeHeader(amountMicros, payTo = '0x000000000000000000000000000000000000dEaD') {
  const payload = {
    x402Version: 2,
    accepts: [
      {
        scheme: 'exact',
        network: 'eip155:8453',
        asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        amount: String(amountMicros),
        payTo,
        maxTimeoutSeconds: 60
      }
    ]
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

function makeX402Registry() {
  const adapter = {
    name: 'test-x402',
    minSats: 0,
    rails: ['x402'],
    networks: ['eip155:8453'],
    movesRealFunds: true,
    canSettle: (req) => req.rail === 'x402',
    payInvoice: async () => {
      throw new Error('not l402');
    },
    pay: async (req) => ({
      proof: Buffer.from(JSON.stringify({ sig: '0xabc', amount: req.amount })).toString('base64'),
      proofKind: 'x402_payload',
      paidSats: 0,
      paidAmount: req.amount,
      feeSats: 0,
      durationMs: 2,
      txHash: '0x' + 'ab'.repeat(32)
    })
  };
  const reg = createAdapterRegistry();
  reg.register(adapter);
  return reg;
}

let rpcId = 100;
async function callInvokeMcp(baseUrl, token, args, { inputResponses, requestState } = {}) {
  rpcId += 1;
  const params = {
    name: 'invoke',
    arguments: args,
    _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {}, url: {} } },
      'io.modelcontextprotocol/clientInfo': { name: 'ws64-client', version: '1.0.0' }
    }
  };
  if (inputResponses) params.inputResponses = inputResponses;
  if (requestState) params.requestState = requestState;
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
      'mcp-method': 'tools/call',
      'mcp-name': 'invoke'
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method: 'tools/call', params })
  });
  const raw = await res.text();
  const ctype = res.headers.get('content-type') ?? '';
  let parsed;
  if (ctype.includes('text/event-stream')) {
    const dataLines = raw.split('\n').filter((l) => l.startsWith('data:'));
    parsed = JSON.parse(dataLines[dataLines.length - 1].slice(5));
  } else {
    parsed = JSON.parse(raw);
  }
  return { status: res.status, rpc: parsed, result: parsed.result };
}

describe('WS6-4.1 Fail-closed live-key boot guard, billing flags & /setup lockout', () => {
  test('isLiveStripeKey detects sk_live_* and rk_live_* case-insensitively after trim', () => {
    assert.equal(isLiveStripeKey(SYNTHETIC_SK_LIVE), true);
    assert.equal(isLiveStripeKey(SYNTHETIC_RK_LIVE), true);
    assert.equal(isLiveStripeKey(`  ${SYNTHETIC_SK_LIVE}  `), true);
    assert.equal(isLiveStripeKey(`  RK_LIVE_local-only  `), true);
    assert.equal(isLiveStripeKey(SYNTHETIC_SK_TEST), false);
    assert.equal(isLiveStripeKey(SYNTHETIC_RK_TEST), false);
    assert.equal(isLiveStripeKey(''), false);
    assert.equal(isLiveStripeKey(undefined), false);
  });

  test('loadConfig and createRouterApp refuse live keys unless BOTH STRIPE_LIVE_BILLING_ENABLED=true AND FINTECH_COUNSEL_SIGNED_OFF=true', async (t) => {
    for (const key of [SYNTHETIC_SK_LIVE, SYNTHETIC_RK_LIVE, `  ${SYNTHETIC_RK_LIVE} \n`]) {
      assert.throws(
        () => makeConfig({ STRIPE_SECRET_KEY: key }),
        /FINTECH_COUNSEL_SIGNED_OFF|STRIPE_LIVE_BILLING_ENABLED/i
      );
      assert.throws(
        () => makeConfig({ STRIPE_SECRET_KEY: key, STRIPE_LIVE_BILLING_ENABLED: 'true' }),
        /FINTECH_COUNSEL_SIGNED_OFF/i
      );
      assert.throws(
        () => makeConfig({ STRIPE_SECRET_KEY: key, FINTECH_COUNSEL_SIGNED_OFF: 'true' }),
        /STRIPE_LIVE_BILLING_ENABLED/i
      );
    }

    // Mutated config passed directly into createRouterApp must also fail closed
    const safeCfg = makeConfig({ STRIPE_SECRET_KEY: SYNTHETIC_SK_TEST });
    assert.throws(
      () => createRouterApp({ ...safeCfg, stripeSecretKey: `  ${SYNTHETIC_RK_LIVE}  ` }),
      /FINTECH_COUNSEL_SIGNED_OFF|STRIPE_LIVE_BILLING_ENABLED/i
    );

    // STRIPE_TEST_BILLING_ENABLED=true rejected in production, with live key, or with STRIPE_LIVE_BILLING_ENABLED=true
    assert.throws(
      () => makeConfig({ NODE_ENV: 'production', STRIPE_TEST_BILLING_ENABLED: 'true', STRIPE_SECRET_KEY: SYNTHETIC_SK_TEST }),
      /STRIPE_TEST_BILLING_ENABLED/i
    );
    assert.throws(
      () => makeConfig({ STRIPE_TEST_BILLING_ENABLED: 'true', STRIPE_SECRET_KEY: SYNTHETIC_SK_LIVE, STRIPE_LIVE_BILLING_ENABLED: 'true', FINTECH_COUNSEL_SIGNED_OFF: 'true' }),
      /STRIPE_TEST_BILLING_ENABLED/i
    );
    assert.throws(
      () => makeConfig({ STRIPE_TEST_BILLING_ENABLED: 'true', STRIPE_LIVE_BILLING_ENABLED: 'true', STRIPE_SECRET_KEY: SYNTHETIC_SK_TEST }),
      /STRIPE_TEST_BILLING_ENABLED/i
    );

    // Direct assertStripeBootSafety check
    assert.throws(() =>
      assertStripeBootSafety(
        {
          stripeSecretKey: SYNTHETIC_SK_TEST,
          stripeLiveBillingEnabled: false,
          fintechCounselSignedOff: false,
          stripeTestBillingEnabled: true
        },
        { NODE_ENV: 'production' }
      )
    );

    // sk_test_* and rk_test_* boot cleanly when all three flags are unset/false (live Railway parity)
    const rTest = await startRouter({ STRIPE_SECRET_KEY: `  ${SYNTHETIC_RK_TEST}  ` });
    t.after(rTest.close);
    assert.equal(rTest.config.stripeSecretKey, SYNTHETIC_RK_TEST);
    assert.equal(rTest.config.stripeLiveBillingEnabled, false);
    assert.equal(rTest.config.fintechCounselSignedOff, false);
    assert.equal(rTest.config.stripeTestBillingEnabled, false);

    // Billing checkout & portal return 403 BILLING_NOT_LIVE when disabled
    const { account } = await createAccount(rTest.baseUrl, {
      github_id: 'gh-disabled-1',
      github_login: 'dis1',
      email: 'dis1@example.com'
    });
    const chk = await fetch(`${rTest.baseUrl}/internal/accounts/${account.account_id}/billing/checkout`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ kind: 'credit_pack', item_id: 'pack_10' })
    });
    assert.equal(chk.status, 403);
    assert.equal((await chk.json()).code, 'BILLING_NOT_LIVE');

    const portal = await fetch(`${rTest.baseUrl}/internal/accounts/${account.account_id}/billing/portal`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({})
    });
    assert.equal(portal.status, 403);
    assert.equal((await portal.json()).code, 'BILLING_NOT_LIVE');

    // Legacy /setup is available in test mode, but MUST NOT be bound on live Stripe keys
    const setupTest = await fetch(`${rTest.baseUrl}/setup`);
    assert.equal(setupTest.status, 200);

    const rLive = await startRouter({
      STRIPE_SECRET_KEY: SYNTHETIC_RK_LIVE,
      STRIPE_LIVE_BILLING_ENABLED: 'true',
      FINTECH_COUNSEL_SIGNED_OFF: 'true'
    });
    t.after(rLive.close);
    const setupLive = await fetch(`${rLive.baseUrl}/setup`);
    assert.equal(setupLive.status, 404);
    const setupSessionLive = await fetch(`${rLive.baseUrl}/setup/session`, { method: 'POST' });
    assert.equal(setupSessionLive.status, 404);
    const setupCompleteLive = await fetch(`${rLive.baseUrl}/setup/complete?session_id=cs_1`);
    assert.equal(setupCompleteLive.status, 404);
  });
});

describe('WS6-4.2 Pre-WS6-4 SQLite in-place migration idempotency', () => {
  test('migrates pre-WS6-4 router.db in place without inline UNIQUE ALTER TABLE and is idempotent on re-open', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'ws64-migrate-'));
    const dbPath = join(dir, 'router.db');
    const preDb = new Database(dbPath);
    preDb.exec(`
      CREATE TABLE accounts (
        account_id TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        github_id TEXT,
        github_login TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE billing_ledger_entries (
        entry_id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        bucket TEXT NOT NULL,
        amount_micros INTEGER NOT NULL,
        ref_id TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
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
      INSERT INTO accounts (account_id, email, created_at_ms, updated_at_ms)
      VALUES ('acct_11111111111111111111111111111111', 'pre@example.com', 1000, 1000);
      INSERT INTO billing_ledger_entries (account_id, kind, bucket, amount_micros, ref_id, created_at)
      VALUES ('acct_11111111111111111111111111111111', 'credit_pack', 'paid', 10000000, 'pre:1', '2026-07-01 11:00:00');
    `);
    preDb.close();

    // First open runs migrations
    const db1 = openRouterDb(dir);
    t.after(() => { if (db1.open) db1.close(); });

    const acctCols = new Set(db1.prepare('PRAGMA table_info(accounts)').all().map((c) => c.name));
    assert.ok(acctCols.has('stripe_customer_id'));
    assert.ok(acctCols.has('frozen_at_ms'));
    assert.ok(acctCols.has('frozen_reason'));

    const ledgerCols = new Set(db1.prepare('PRAGMA table_info(billing_ledger_entries)').all().map((c) => c.name));
    assert.ok(ledgerCols.has('created_at_ms'));

    const pendingCols = new Set(db1.prepare('PRAGMA table_info(pending_jobs)').all().map((c) => c.name));
    assert.ok(pendingCols.has('overage_authorized_micros'));

    const tables = new Set(
      db1.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name)
    );
    for (const tbl of [
      'processed_stripe_events',
      'stripe_customers',
      'stripe_payment_refs',
      'stripe_checkout_sessions',
      'account_subscriptions',
      'stripe_overage_meter_events'
    ]) {
      assert.ok(tables.has(tbl), `missing table ${tbl}`);
    }

    // Partial unique index allows multiple NULL stripe_customer_id rows but rejects duplicates
    db1
      .prepare('INSERT INTO accounts (account_id, email, created_at_ms, updated_at_ms) VALUES (?, ?, 1000, 1000)')
      .run('acct_22222222222222222222222222222222', 'pre2@example.com');
    db1
      .prepare('UPDATE accounts SET stripe_customer_id = ? WHERE account_id = ?')
      .run('cus_unique_1', 'acct_11111111111111111111111111111111');
    assert.throws(() => {
      db1
        .prepare('UPDATE accounts SET stripe_customer_id = ? WHERE account_id = ?')
        .run('cus_unique_1', 'acct_22222222222222222222222222222222');
    });

    db1.close();

    // Second open is completely idempotent
    const db2 = openRouterDb(dir);
    t.after(() => { if (db2.open) db2.close(); });
    const row = db2
      .prepare('SELECT stripe_customer_id FROM accounts WHERE account_id = ?')
      .get('acct_11111111111111111111111111111111');
    assert.equal(row.stripe_customer_id, 'cus_unique_1');
  });
});

describe('WS6-4.3 Closed-loop $2,000/day & $2,000 stored-balance atomic cap (SQLite + Redis)', () => {
  test('enforces concurrent checkout caps, expires stale sessions, rolls back failed Stripe calls, and protects against out-of-band webhook over-cap', async (t) => {
    let nowMs = BASE_NOW_MS;
    const stripeDouble = makeStripeBillingDouble();
    const r = await startRouter(
      {
        STRIPE_SECRET_KEY: SYNTHETIC_SK_TEST,
        STRIPE_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
        STRIPE_TEST_BILLING_ENABLED: 'true'
      },
      { nowMs: () => nowMs, stripeBillingImpl: stripeDouble }
    );
    t.after(r.close);

    assert.equal(CLOSED_LOOP_DAILY_CAP_MICROS, 2_000_000_000);
    assert.equal(STRIPE_OVERAGE_METER_UNIT, 'micro_usd');
    assert.equal(STRIPE_MONTHLY_PLANS.starter.allowanceMicros, 25_000_000);
    assert.equal(STRIPE_MONTHLY_PLANS.builder.allowanceMicros, 100_000_000);
    assert.equal(STRIPE_MONTHLY_PLANS.scale.allowanceMicros, 500_000_000);
    assert.equal(STRIPE_CREDIT_PACKS.pack_10.amountMicros, 10_000_000);
    assert.equal(STRIPE_CREDIT_PACKS.pack_25.amountMicros, 25_000_000);
    assert.equal(STRIPE_CREDIT_PACKS.pack_100.amountMicros, 100_000_000);

    const { account } = await createAccount(r.baseUrl, {
      github_id: 'gh-cap-1',
      github_login: 'capdev',
      email: 'cap@example.com'
    });
    const acctId = account.account_id;

    // Portal returns 404 NO_STRIPE_CUSTOMER before any checkout creates a customer
    const noCustPortal = await fetch(`${r.baseUrl}/internal/accounts/${acctId}/billing/portal`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({})
    });
    assert.equal(noCustPortal.status, 404);
    assert.equal((await noCustPortal.json()).code, 'NO_STRIPE_CUSTOMER');

    // Seed $1,850 of rolling-24h invocation usage in SQLite SpendCapStore
    await r.spendCapStore.reserve({ principal: acctId, runId: 'usage-1', amountUsd: 1850, nowMs });
    await r.spendCapStore.commit({ runId: 'usage-1', actualUsd: 1850, nowMs: nowMs + 1 });

    // Fire 3 concurrent $100 credit_pack checkouts -> only 1 can fit ($1,850 + $100 <= $2,000; 2nd would hit $2,050)
    const results = await Promise.all(
      [0, 1, 2].map(() =>
        fetch(`${r.baseUrl}/internal/accounts/${acctId}/billing/checkout`, {
          method: 'POST',
          headers: internalHeaders(),
          body: JSON.stringify({ kind: 'credit_pack', item_id: 'pack_100' })
        }).then(async (res) => ({ status: res.status, body: await res.json() }))
      )
    );
    const okRes = results.filter((x) => x.status === 200);
    const capRes = results.filter((x) => x.status === 409 && x.body.code === 'DAILY_CLOSED_LOOP_CAP_EXCEEDED');
    assert.equal(okRes.length, 1, JSON.stringify(results));
    assert.equal(capRes.length, 2, JSON.stringify(results));

    // Verify server-side URLs + timeout <= 6000ms + idempotency key on customer create
    assert.equal(stripeDouble.calls.customersCreate[0].reqOpts.idempotencyKey, `customer-create:${acctId}`);
    assert.ok(stripeDouble.calls.checkoutCreate[0].params.success_url.startsWith('https://402index.io/console?notice=billing_success'));
    assert.equal(stripeDouble.calls.checkoutCreate[0].params.cancel_url, 'https://402index.io/console?notice=billing_canceled');
    assert.ok(stripeDouble.calls.checkoutCreate[0].reqOpts.timeout <= 6_000);

    // Portal now works with server-side return_url
    const portalOk = await fetch(`${r.baseUrl}/internal/accounts/${acctId}/billing/portal`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({})
    });
    assert.equal(portalOk.status, 200);
    assert.match((await portalOk.json()).url, /^https:\/\/billing\.stripe\.com\//);
    assert.equal(stripeDouble.calls.portalCreate[0].params.return_url, 'https://402index.io/console');
    assert.ok(stripeDouble.calls.portalCreate[0].reqOpts.timeout <= 6_000);

    // Expire open checkout via checkout.session.expired webhook -> frees $100 quota immediately
    const openSessionId = okRes[0].body.session_id;
    const expRes = await sendSignedWebhook(r.baseUrl, {
      id: 'evt_exp_1',
      type: 'checkout.session.expired',
      livemode: false,
      data: { object: { id: openSessionId, metadata: { account_id: acctId } } }
    });
    assert.equal(expRes.status, 200);

    // Now a failed Stripe checkout creation must mark 'failed' and free quota immediately
    stripeDouble.setCheckoutCreateImpl(async () => {
      throw new Error('Stripe transient 503');
    });
    const failedChk = await fetch(`${r.baseUrl}/internal/accounts/${acctId}/billing/checkout`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ kind: 'credit_pack', item_id: 'pack_100' })
    });
    assert.equal(failedChk.status, 502);

    // Restore Stripe checkout -> succeeds because failed reservation released quota
    stripeDouble.setCheckoutCreateImpl(null);
    const retryChk = await fetch(`${r.baseUrl}/internal/accounts/${acctId}/billing/checkout`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ kind: 'credit_pack', item_id: 'pack_100' })
    });
    assert.equal(retryChk.status, 200);

    // Advance clock past 30-min checkout TTL -> expires open reservation automatically
    nowMs += 1_800_001;
    const afterTtlChk = await fetch(`${r.baseUrl}/internal/accounts/${acctId}/billing/checkout`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ kind: 'credit_pack', item_id: 'pack_100' })
    });
    assert.equal(afterTtlChk.status, 200);

    // Stored-balance $2,000 cap test on a second account with $1,950 paid_micros (even with 0 usage in 24h)
    const { account: balAcct } = await createAccount(r.baseUrl, {
      github_id: 'gh-cap-bal',
      github_login: 'capbal',
      email: 'capbal@example.com'
    });
    r.billingLedger.creditAccount({
      accountId: balAcct.account_id,
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 1_950_000_000,
      refId: 'seed:old-pack',
      nowMs: nowMs - 48 * 3_600_000 // older than 24h so daily load is 0, only stored balance is $1,950
    });
    const overBal = await fetch(`${r.baseUrl}/internal/accounts/${balAcct.account_id}/billing/checkout`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ kind: 'credit_pack', item_id: 'pack_100' })
    });
    assert.equal(overBal.status, 409);
    assert.equal((await overBal.json()).code, 'CLOSED_LOOP_BALANCE_CAP_EXCEEDED');

    // Out-of-band webhook attempting to credit $100 over $2,000 stored balance -> over_cap_review, zero credit
    const oobWebhook = await sendSignedWebhook(r.baseUrl, {
      id: 'evt_oob_over_cap',
      type: 'checkout.session.completed',
      livemode: false,
      data: {
        object: {
          id: 'cs_oob_over_cap',
          mode: 'payment',
          payment_status: 'paid',
          currency: 'usd',
          amount_total: 10000,
          customer: 'cus_oob_1',
          metadata: { account_id: balAcct.account_id, kind: 'credit_pack', item_id: 'pack_100' }
        }
      }
    });
    assert.equal(oobWebhook.status, 200);
    assert.equal(r.billingLedger.getBalance(balAcct.account_id, { nowMs }).paidMicros, 1_950_000_000);
    const evtRow = r.routerDb
      .prepare('SELECT status FROM processed_stripe_events WHERE stripe_event_id = ?')
      .get('evt_oob_over_cap');
    assert.equal(evtRow.status, 'over_cap_review');
    assertLedgerReconciled(r.routerDb, balAcct.account_id);
  });

  test('reads exact usage micros from RedisSpendCapStore for $2,000/day cap', async (t) => {
    const nowMs = BASE_NOW_MS;
    const redisClient = createInMemoryRedisClient(LUA_SCRIPTS);
    const stripeDouble = makeStripeBillingDouble();
    const r = await startRouter(
      {
        STRIPE_SECRET_KEY: SYNTHETIC_SK_TEST,
        STRIPE_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
        STRIPE_TEST_BILLING_ENABLED: 'true'
      },
      { nowMs: () => nowMs, redisClient, stripeBillingImpl: stripeDouble }
    );
    t.after(r.close);

    assert.equal(r.spendCapStore.backend, 'redis');
    const { account } = await createAccount(r.baseUrl, {
      github_id: 'gh-redis-cap',
      github_login: 'rediscap',
      email: 'rediscap@example.com'
    });
    await r.spendCapStore.reserve({ principal: account.account_id, runId: 'r-usage-1', amountUsd: 1950, nowMs });
    await r.spendCapStore.commit({ runId: 'r-usage-1', actualUsd: 1950, nowMs: nowMs + 1 });

    const usage = await r.spendCapStore.getPrincipalUsageMicros(account.account_id, nowMs + 2);
    assert.deepEqual(usage, {
      committedMicros: 1_950_000_000,
      pendingMicros: 0,
      totalMicros: 1_950_000_000
    });

    const overCap = await fetch(`${r.baseUrl}/internal/accounts/${account.account_id}/billing/checkout`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ kind: 'credit_pack', item_id: 'pack_100' })
    });
    assert.equal(overCap.status, 409);
    assert.equal((await overCap.json()).code, 'DAILY_CLOSED_LOOP_CAP_EXCEEDED');

    // $25 pack still fits ($1,950 + $25 <= $2,000)
    const fits = await fetch(`${r.baseUrl}/internal/accounts/${account.account_id}/billing/checkout`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ kind: 'credit_pack', item_id: 'pack_25' })
    });
    assert.equal(fits.status, 200);
  });
});

describe('WS6-4.4 Raw-body Stripe webhooks, idempotency, credit packs & plan allowances', () => {
  test('verifies signatures, enforces livemode & webhook secret, credits packs & fixed plan_allowance without double-credit', async (t) => {
    // 1. Unset STRIPE_WEBHOOK_SECRET fails closed with 503
    const rNoSec = await startRouter({
      STRIPE_SECRET_KEY: SYNTHETIC_SK_TEST,
      STRIPE_TEST_BILLING_ENABLED: 'true'
    });
    t.after(rNoSec.close);
    const noSecRes = await sendSignedWebhook(rNoSec.baseUrl, { id: 'evt_nosec', type: 'checkout.session.completed', livemode: false, data: { object: {} } });
    assert.equal(noSecRes.status, 503);

    // 2. Active test-mode router with webhook secret + configured plan prices
    const stripeDouble = makeStripeBillingDouble();
    const r = await startRouter(
      {
        STRIPE_SECRET_KEY: SYNTHETIC_SK_TEST,
        STRIPE_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
        STRIPE_TEST_BILLING_ENABLED: 'true',
        STRIPE_PRICE_STARTER: 'price_starter_test',
        STRIPE_PRICE_BUILDER: 'price_builder_test',
        STRIPE_PRICE_SCALE: 'price_scale_test',
        STRIPE_PRICE_OVERAGE: 'price_overage_test'
      },
      { nowMs: () => BASE_NOW_MS, stripeBillingImpl: stripeDouble }
    );
    t.after(r.close);

    const { account } = await createAccount(r.baseUrl, {
      github_id: 'gh-wh-1',
      github_login: 'whdev',
      email: 'wh@example.com'
    });
    const acctId = account.account_id;

    // Missing signature -> 400
    const missingSig = await sendSignedWebhook(
      r.baseUrl,
      { id: 'evt_nosig', type: 'checkout.session.completed', livemode: false, data: { object: {} } },
      { signature: null }
    );
    assert.equal(missingSig.status, 400);

    // Bad signature -> 400
    const badSig = await sendSignedWebhook(
      r.baseUrl,
      { id: 'evt_badsig', type: 'checkout.session.completed', livemode: false, data: { object: {} } },
      { signature: 't=12345,v1=deadbeef' }
    );
    assert.equal(badSig.status, 400);

    // livemode mismatch (live event on test-mode router) -> 400
    const liveMismatch = await sendSignedWebhook(r.baseUrl, {
      id: 'evt_livemode_mismatch',
      type: 'checkout.session.completed',
      livemode: true,
      data: { object: { id: 'cs_live_1', mode: 'payment' } }
    });
    assert.equal(liveMismatch.status, 400);

    // Credit pack ($25) via checkout.session.completed -> credits exactly 25_000_000 micros
    const packChk = await fetch(`${r.baseUrl}/internal/accounts/${acctId}/billing/checkout`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ kind: 'credit_pack', item_id: 'pack_25' })
    }).then((res) => res.json());
    assert.equal(packChk.ok, true);

    const packEvent = {
      id: 'evt_pack_25_ok',
      type: 'checkout.session.completed',
      livemode: false,
      data: {
        object: {
          id: packChk.session_id,
          mode: 'payment',
          payment_status: 'paid',
          currency: 'usd',
          amount_total: 2500,
          customer: 'cus_test_1',
          payment_intent: 'pi_pack_25_1',
          metadata: { account_id: acctId, kind: 'credit_pack', item_id: 'pack_25' }
        }
      }
    };
    const wh1 = await sendSignedWebhook(r.baseUrl, packEvent);
    assert.equal(wh1.status, 200);
    assert.equal(r.billingLedger.getBalance(acctId, { nowMs: BASE_NOW_MS }).paidMicros, 25_000_000);

    // Replay same stripe_event_id -> 200, zero double-credit
    const wh1Dup = await sendSignedWebhook(r.baseUrl, packEvent);
    assert.equal(wh1Dup.status, 200);
    assert.equal(r.billingLedger.getBalance(acctId, { nowMs: BASE_NOW_MS }).paidMicros, 25_000_000);

    // Reject unpaid / wrong amount_total / subscription mode on checkout.session.completed
    await sendSignedWebhook(r.baseUrl, {
      id: 'evt_pack_unpaid',
      type: 'checkout.session.completed',
      livemode: false,
      data: {
        object: {
          id: 'cs_unpaid',
          mode: 'payment',
          payment_status: 'unpaid',
          currency: 'usd',
          amount_total: 1000,
          metadata: { account_id: acctId, kind: 'credit_pack', item_id: 'pack_10' }
        }
      }
    });
    await sendSignedWebhook(r.baseUrl, {
      id: 'evt_pack_wrong_amt',
      type: 'checkout.session.completed',
      livemode: false,
      data: {
        object: {
          id: 'cs_wrong_amt',
          mode: 'payment',
          payment_status: 'paid',
          currency: 'usd',
          amount_total: 999,
          metadata: { account_id: acctId, kind: 'credit_pack', item_id: 'pack_10' }
        }
      }
    });
    // Subscription checkout.session.completed MUST NOT credit ledger (only invoice.paid credits plan_allowance)
    await sendSignedWebhook(r.baseUrl, {
      id: 'evt_sub_checkout_completed',
      type: 'checkout.session.completed',
      livemode: false,
      data: {
        object: {
          id: 'cs_sub_builder_1',
          mode: 'subscription',
          payment_status: 'paid',
          currency: 'usd',
          amount_total: 10000,
          customer: 'cus_test_1',
          subscription: 'sub_builder_1',
          metadata: { account_id: acctId, kind: 'plan', item_id: 'builder', plan_id: 'builder' }
        }
      }
    });
    assert.equal(r.billingLedger.getBalance(acctId, { nowMs: BASE_NOW_MS }).paidMicros, 25_000_000);

    // invoice.paid for Builder ($100) + $37.50 overage (amount_paid = 13750 cents) -> credits ONLY fixed $100 allowance!
    const invRes = await sendSignedWebhook(r.baseUrl, {
      id: 'evt_inv_builder_1',
      type: 'invoice.paid',
      livemode: false,
      data: {
        object: {
          id: 'in_builder_1',
          status: 'paid',
          currency: 'usd',
          amount_paid: 13750,
          customer: 'cus_test_1',
          subscription: 'sub_builder_1',
          billing_reason: 'subscription_cycle',
          lines: {
            data: [
              { price: { id: 'price_builder_test' }, period: { end: Math.floor(BASE_NOW_MS / 1000) + 30 * 86400 } },
              { price: { id: 'price_overage_test' } }
            ]
          }
        }
      }
    });
    assert.equal(invRes.status, 200);
    assert.equal(r.billingLedger.getBalance(acctId, { nowMs: BASE_NOW_MS }).paidMicros, 125_000_000);

    // Mid-cycle proration (subscription_update), $0 coupon, and overage-only invoices MUST NOT double-credit allowance
    for (const [evId, invObj] of [
      [
        'evt_inv_proration_ignore',
        {
          id: 'in_proration_1',
          status: 'paid',
          currency: 'usd',
          amount_paid: 2500,
          customer: 'cus_test_1',
          subscription: 'sub_builder_1',
          billing_reason: 'subscription_update',
          lines: { data: [{ price: { id: 'price_builder_test' } }] }
        }
      ],
      [
        'evt_inv_zero_ignore',
        {
          id: 'in_zero_1',
          status: 'paid',
          currency: 'usd',
          amount_paid: 0,
          customer: 'cus_test_1',
          subscription: 'sub_builder_1',
          billing_reason: 'subscription_cycle',
          lines: { data: [{ price: { id: 'price_builder_test' } }] }
        }
      ],
      [
        'evt_inv_overage_only_ignore',
        {
          id: 'in_overage_only_1',
          status: 'paid',
          currency: 'usd',
          amount_paid: 1500,
          customer: 'cus_test_1',
          subscription: 'sub_builder_1',
          billing_reason: 'subscription_cycle',
          lines: { data: [{ price: { id: 'price_overage_test' } }] }
        }
      ]
    ]) {
      const ignoredRes = await sendSignedWebhook(r.baseUrl, {
        id: evId,
        type: 'invoice.paid',
        livemode: false,
        data: { object: invObj }
      });
      assert.equal(ignoredRes.status, 200);
      assert.equal(ignoredRes.json.ignored, true);
      assert.equal(r.billingLedger.getBalance(acctId, { nowMs: BASE_NOW_MS }).paidMicros, 125_000_000);
    }

    // customer.subscription.deleted updates status to canceled
    const delSub = await sendSignedWebhook(r.baseUrl, {
      id: 'evt_sub_del_1',
      type: 'customer.subscription.deleted',
      livemode: false,
      data: {
        object: {
          id: 'sub_builder_1',
          customer: 'cus_test_1',
          status: 'canceled',
          current_period_end: Math.floor(BASE_NOW_MS / 1000),
          items: { data: [{ price: { id: 'price_builder_test' } }] }
        }
      }
    });
    assert.equal(delSub.status, 200);
    const subRow = r.routerDb
      .prepare('SELECT status, plan_id FROM account_subscriptions WHERE subscription_id = ?')
      .get('sub_builder_1');
    assert.equal(subRow.status, 'canceled');
    assert.equal(subRow.plan_id, 'builder');

    assertLedgerReconciled(r.routerDb, acctId);
  });
});

describe('WS6-4.5 Dispute freeze (charge.dispute.created) & frozen-account enforcement', () => {
  test('fails 500 without marking processed on Redis kill-switch error; on success freezes account, revokes all credentials/sessions/devices, and blocks future actions', async (t) => {
    const redisClient = createInMemoryRedisClient(LUA_SCRIPTS, { failOnSetKillSwitch: true });
    const stripeDouble = makeStripeBillingDouble({
      charges: {
        ch_fallback_1: {
          id: 'ch_fallback_1',
          customer: 'cus_dispute_1',
          payment_intent: 'pi_fallback_1',
          metadata: {}
        }
      }
    });
    const r = await startRouter(
      {
        STRIPE_SECRET_KEY: SYNTHETIC_SK_TEST,
        STRIPE_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
        STRIPE_TEST_BILLING_ENABLED: 'true'
      },
      { nowMs: () => BASE_NOW_MS, redisClient, stripeBillingImpl: stripeDouble }
    );
    t.after(r.close);

    const login = await createAccount(r.baseUrl, {
      github_id: 'gh-dispute-1',
      github_login: 'disputedev',
      email: 'dispute@example.com'
    });
    const acctId = login.account.account_id;
    const sessionToken = login.session.token;

    // Persist durable stripe_customer_id mapping
    r.routerDb.prepare('UPDATE accounts SET stripe_customer_id = ? WHERE account_id = ?').run('cus_dispute_1', acctId);
    r.routerDb
      .prepare('INSERT INTO stripe_customers (stripe_customer_id, account_id, created_at_ms) VALUES (?, ?, ?)')
      .run('cus_dispute_1', acctId, BASE_NOW_MS);

    // Mint verification key, issue legacy 402r_ token, and approve a CLI device code
    const minted = await mintKey(r.baseUrl, acctId);
    const legacyTok = issueToken(r.routerDb, acctId);
    assert.ok(legacyTok.startsWith('402r_'));

    const devStart = await fetch(`${r.baseUrl}/internal/auth/device/start`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({})
    }).then((res) => res.json());
    const devApprove = await fetch(`${r.baseUrl}/internal/auth/device/approve`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ user_code: devStart.user_code, account_id: acctId })
    });
    assert.equal(devApprove.status, 200);

    // Dispute event resolves account via Charge fallback (dispute has only charge id, no metadata/customer)
    const disputeEvent = {
      id: 'evt_dispute_1',
      type: 'charge.dispute.created',
      livemode: false,
      data: {
        object: {
          id: 'dp_1',
          charge: 'ch_fallback_1',
          metadata: {}
        }
      }
    };

    // First attempt: Redis setKillSwitch fails -> MUST return 500 and NOT mark processed!
    const failRes = await sendSignedWebhook(r.baseUrl, disputeEvent);
    assert.equal(failRes.status, 500);
    assert.equal(
      r.routerDb.prepare('SELECT 1 FROM processed_stripe_events WHERE stripe_event_id = ?').get('evt_dispute_1'),
      undefined
    );

    // Recover Redis and retry exact same event -> 200 and full freeze!
    redisClient.setKillSwitchError(null);
    const okRes = await sendSignedWebhook(r.baseUrl, disputeEvent);
    assert.equal(okRes.status, 200);

    // Kill switch active
    const ks = await r.spendCapStore.isKilled({ principal: acctId });
    assert.equal(ks.killed, true);
    assert.equal(ks.scope, `principal:${acctId}`);

    // Account frozen
    const acctRow = r.routerDb.prepare('SELECT frozen_at_ms, frozen_reason FROM accounts WHERE account_id = ?').get(acctId);
    assert.ok(acctRow.frozen_at_ms !== null);
    assert.match(acctRow.frozen_reason, /stripe_dispute:dp_1/);

    // Verification key, legacy token, and session all revoked
    const vkRow = r.routerDb.prepare('SELECT revoked_at FROM verification_keys WHERE vk_id = ?').get(minted.vk_id);
    assert.ok(vkRow.revoked_at !== null);
    const tokRow = r.routerDb.prepare('SELECT revoked_at FROM tokens WHERE principal = ?').get(acctId);
    assert.ok(tokRow.revoked_at !== null);

    // Existing session rejected
    const resolveSess = await fetch(`${r.baseUrl}/internal/sessions/resolve`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ session_token: sessionToken })
    });
    assert.equal(resolveSess.status, 401);

    // New session rejected with 403 ACCOUNT_FROZEN
    const newSess = await fetch(`${r.baseUrl}/internal/sessions`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ account_id: acctId })
    });
    assert.equal(newSess.status, 403);
    assert.equal((await newSess.json()).code, 'ACCOUNT_FROZEN');

    // mintKey rejected with 403 ACCOUNT_FROZEN
    const mintFrozen = await fetch(`${r.baseUrl}/internal/accounts/${acctId}/keys`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({})
    });
    assert.equal(mintFrozen.status, 403);
    assert.equal((await mintFrozen.json()).code, 'ACCOUNT_FROZEN');

    // approveDeviceAuth rejected with 403 ACCOUNT_FROZEN
    const devStart2 = await fetch(`${r.baseUrl}/internal/auth/device/start`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({})
    }).then((res) => res.json());
    const approveFrozen = await fetch(`${r.baseUrl}/internal/auth/device/approve`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ user_code: devStart2.user_code, account_id: acctId })
    });
    assert.equal(approveFrozen.status, 403);
    assert.equal((await approveFrozen.json()).code, 'ACCOUNT_FROZEN');

    // Previously-approved device code was expired and cannot mint a key on poll
    const pollOld = await fetch(`${r.baseUrl}/internal/auth/device/poll`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ device_code: devStart.device_code })
    });
    assert.equal(pollOld.status, 400);

    // Checkout & Portal rejected with 403 ACCOUNT_FROZEN
    const chkFrozen = await fetch(`${r.baseUrl}/internal/accounts/${acctId}/billing/checkout`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ kind: 'credit_pack', item_id: 'pack_10' })
    });
    assert.equal(chkFrozen.status, 403);
    assert.equal((await chkFrozen.json()).code, 'ACCOUNT_FROZEN');

    const portalFrozen = await fetch(`${r.baseUrl}/internal/accounts/${acctId}/billing/portal`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({})
    });
    assert.equal(portalFrozen.status, 403);
    assert.equal((await portalFrozen.json()).code, 'ACCOUNT_FROZEN');
  });
});

describe('WS6-4.6 Metered overages through /mcp invoke & idempotent retry flush', () => {
  test('active subscriber executes with $0 or partial balance, charges $0 on delivery failure, persists balanced ledger pair and emits Stripe meterEvents outside tx with retry on failure', async (t) => {
    let upstreamMode = 'fail'; // 'fail' | 'ok'
    const stripeDouble = makeStripeBillingDouble();

    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/') && u.includes('/routes')) {
        return new Response(
          JSON.stringify({
            capability: 'web-search',
            routes: [
              {
                id: 'svc-overage-1',
                name: 'Overage Test API',
                url: 'https://overage-api.example/v1/query',
                protocol: 'x402',
                rails: ['x402'],
                health_status: 'healthy',
                http_method: 'GET',
                price_usd: 0.1,
                supply_tier: 'tier1_curated',
                resale_tier: 'open_x402',
                capabilities: ['web-search']
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.startsWith('https://overage-api.example/')) {
        const headers = new Headers(init.headers || {});
        const hasPayment = headers.has('payment-signature') || headers.has('x-payment');
        if (!hasPayment) {
          // 100_000 micros ($0.10) COGS -> 5% spread = 105_000 micros ($0.105) buyer price
          return new Response('Payment Required', {
            status: 402,
            headers: { 'payment-required': makeX402ChallengeHeader(100_000) }
          });
        }
        if (upstreamMode === 'fail') {
          return new Response('upstream failure', { status: 502 });
        }
        return new Response(JSON.stringify({ answer: 'delivered-via-overage' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      throw new Error(`unexpected fetch ${u}`);
    };

    const r = await startRouter(
      {
        STRIPE_SECRET_KEY: SYNTHETIC_SK_TEST,
        STRIPE_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
        STRIPE_TEST_BILLING_ENABLED: 'true',
        STRIPE_PRICE_OVERAGE: 'price_overage_ws64',
        STRIPE_OVERAGE_RETRY_INTERVAL_MS: '0',
        ROUTER_SPREAD_BPS: '500',
        STRIPE_OVERAGE_METER_EVENT_NAME: '402index_overage_micros'
      },
      {
        nowMs: () => BASE_NOW_MS,
        stripeBillingImpl: stripeDouble,
        fetchImpl,
        registry: makeX402Registry(),
        resolveDns: async () => [{ address: '93.184.216.34', family: 4 }]
      }
    );
    t.after(r.close);

    const { account } = await createAccount(r.baseUrl, {
      github_id: 'gh-overage-1',
      github_login: 'overagedev',
      email: 'overage@example.com'
    });
    const acctId = account.account_id;
    const key = await mintKey(r.baseUrl, acctId);

    // Give active subscription + $0.04 partial paid balance (less than $0.105 call) + standing mandate
    r.routerDb.prepare('UPDATE accounts SET stripe_customer_id = ? WHERE account_id = ?').run('cus_ovg_1', acctId);
    r.routerDb
      .prepare(
        `INSERT INTO account_subscriptions (subscription_id, account_id, stripe_customer_id, plan_id, status, updated_at_ms)
         VALUES ('sub_ovg_1', ?, 'cus_ovg_1', 'starter', 'active', ?)`
      )
      .run(acctId, BASE_NOW_MS);
    r.billingLedger.creditAccount({
      accountId: acctId,
      kind: 'plan_allowance',
      bucket: 'paid',
      amountMicros: 40_000,
      refId: 'seed:partial-paid',
      nowMs: BASE_NOW_MS
    });
    r.routerDb
      .prepare("INSERT INTO mandates (principal, budget_usd, spent_usd, expires_at) VALUES (?, 50, 0, datetime('now', '+7 days'))")
      .run(acctId);

    // 1. Failed upstream delivery -> $0 charged, partial paid balance fully restored, ZERO meter events, ZERO overage ledger rows
    upstreamMode = 'fail';
    const failedCall = await callInvokeMcp(r.baseUrl, key.token, {
      capability: 'web-search',
      max_price_usd: 0.5,
      params: { q: 'test' }
    });
    assert.equal(failedCall.result.isError, true);
    assert.equal(stripeDouble.calls.meterEventsCreate.length, 0);
    assert.equal(r.billingLedger.getBalance(acctId, { nowMs: BASE_NOW_MS }).paidMicros, 40_000);
    assert.equal(
      r.routerDb.prepare('SELECT COUNT(*) AS cnt FROM stripe_overage_meter_events WHERE account_id = ?').get(acctId).cnt,
      0
    );
    assert.equal(
      r.routerDb.prepare("SELECT COUNT(*) AS cnt FROM billing_ledger_entries WHERE account_id = ? AND kind = 'overage_meter'").get(acctId).cnt,
      0
    );
    assertLedgerReconciled(r.routerDb, acctId);

    // Clear degraded candidate so next call uses the same endpoint
    r.routerDb.prepare('DELETE FROM degraded_candidates').run();

    // 2. Delivered call with partial balance (40_000 covered + 65_000 overage) when Stripe meter call transiently fails:
    //    Response MUST still succeed, ledger MUST reconcile to 0 paid_micros, and row MUST remain 'failed' for retry!
    upstreamMode = 'ok';
    stripeDouble.setMeterEventsCreateImpl(async () => {
      throw new Error('Stripe meter API 503');
    });
    const deliveredPartial = await callInvokeMcp(r.baseUrl, key.token, {
      capability: 'web-search',
      max_price_usd: 0.5,
      params: { q: 'test-partial' }
    });
    assert.ok(!deliveredPartial.result.isError, JSON.stringify(deliveredPartial));
    assert.equal(r.billingLedger.getBalance(acctId, { nowMs: BASE_NOW_MS }).paidMicros, 0);
    assertLedgerReconciled(r.routerDb, acctId);

    const ovgRows1 = r.routerDb
      .prepare('SELECT * FROM stripe_overage_meter_events WHERE account_id = ?')
      .all(acctId);
    assert.equal(ovgRows1.length, 1);
    assert.equal(ovgRows1[0].amount_micros, 65_000);
    assert.equal(ovgRows1[0].status, 'failed');
    assert.equal(ovgRows1[0].attempts, 1);
    assert.equal(stripeDouble.calls.meterEventsCreate.length, 1);
    assert.equal(stripeDouble.calls.meterEventsCreate[0].params.identifier, `overage:${ovgRows1[0].run_id}`);
    assert.equal(stripeDouble.calls.meterEventsCreate[0].params.payload.value, '65000');
    assert.equal(stripeDouble.calls.meterEventsCreate[0].params.payload.stripe_customer_id, 'cus_ovg_1');

    // Flush retry once Stripe recovers -> marks 'reported' with exact same deterministic identifier
    stripeDouble.setMeterEventsCreateImpl(null);
    const flushRes = await r.stripePlans.flushPendingOverageEvents({ limit: 10, nowMs: BASE_NOW_MS + 5000 });
    assert.equal(flushRes.reported, 1);
    assert.equal(flushRes.failed, 0);
    const ovgAfterFlush = r.routerDb
      .prepare('SELECT status, attempts FROM stripe_overage_meter_events WHERE run_id = ?')
      .get(ovgRows1[0].run_id);
    assert.equal(ovgAfterFlush.status, 'reported');
    assert.equal(ovgAfterFlush.attempts, 2);

    // 3. Delivered call with $0 paid_micros (100% overage = 105_000 micros) across 2-RT consent round-trip
    // (exercising executeLegacyInvoke directly since MCP Path 3 now executes acct_* <vk>.<macaroon> cold calls 1-RT)
    r.routerDb.prepare('DELETE FROM mandates WHERE principal = ?').run(acctId);
    const { authContext, resolveToken } = await import('../dist/auth.js');
    const { executeLegacyInvoke } = await import('../dist/tools/invoke.js');
    const { createGuards } = await import('../dist/guards.js');
    const { createLedger } = await import('../dist/ledger.js');
    const { createCredentials } = await import('../dist/credentials.js');
    const { buildRoutes } = await import('../dist/routes/index.js');
    const resolvedAuth = resolveToken(r.routerDb, `Bearer ${key.token}`, {
      nowMs: BASE_NOW_MS,
      encryptionKeyHex: TEST_STATE_KEY
    });
    const legacyDeps = {
      config: r.config,
      routerDb: r.routerDb,
      spendCapStore: r.spendCapStore,
      billingLedger: r.billingLedger,
      stripePlans: r.stripePlans,
      guards: createGuards(r.routerDb, { maxSatsPerJob: r.config.maxSatsPerJob, maxTotalSats: r.config.maxTotalSats }),
      ledger: createLedger(r.routerDb, { receiptStore: r.receiptStore }),
      credentials: createCredentials(r.routerDb),
      billing: { authorize: async () => { throw new Error('unused'); }, capture: async () => ({ status: 'ok' }), void: async () => ({ status: 'ok' }) },
      registry: makeX402Registry(),
      routes: buildRoutes(['direct-x402'], { fetchImpl, resolveDns: async () => [{ address: '93.184.216.34', family: 4 }], nowMs: () => BASE_NOW_MS }),
      fetchImpl,
      btcUsd: async () => 100_000,
      nowMs: () => BASE_NOW_MS,
      resolveDns: async () => [{ address: '93.184.216.34', family: 4 }]
    };
    const zeroBalArgs = { capability: 'web-search', max_price_usd: 0.5, params: { q: 'test-zero-bal' } };
    const coldCall = await authContext.run(resolvedAuth, () =>
      executeLegacyInvoke(legacyDeps, zeroBalArgs, { mcpReq: {} })
    );
    assert.ok(coldCall.requestState, JSON.stringify(coldCall));
    const retryCall = await authContext.run(resolvedAuth, () =>
      executeLegacyInvoke(legacyDeps, zeroBalArgs, {
        mcpReq: {
          requestState: () => coldCall.requestState,
          inputResponses: { consent: { action: 'accept', content: { approve: true } } }
        }
      })
    );
    assert.ok(!retryCall.isError, JSON.stringify(retryCall));
    assert.equal(r.billingLedger.getBalance(acctId, { nowMs: BASE_NOW_MS }).paidMicros, 0);
    assertLedgerReconciled(r.routerDb, acctId);

    const ovgRows2 = r.routerDb
      .prepare('SELECT * FROM stripe_overage_meter_events WHERE account_id = ? ORDER BY created_at_ms ASC')
      .all(acctId);
    assert.equal(ovgRows2.length, 2);
    assert.equal(ovgRows2[1].amount_micros, 105_000);
    assert.equal(ovgRows2[1].status, 'reported');
  });
});

describe('WS6-4.7 Secret redaction for STRIPE_WEBHOOK_SECRET', () => {
  test('sanitizeBackupText redacts STRIPE_WEBHOOK_SECRET via secretEnvFromConfig', () => {
    const cfg = makeConfig({
      STRIPE_SECRET_KEY: SYNTHETIC_SK_TEST,
      STRIPE_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET
    });
    const secretEnv = secretEnvFromConfig(cfg);
    assert.equal(secretEnv.STRIPE_WEBHOOK_SECRET, TEST_WEBHOOK_SECRET);
    const scrubbed = sanitizeBackupText(
      `webhook failed with secret=${TEST_WEBHOOK_SECRET} and key=${SYNTHETIC_SK_TEST}`,
      secretEnv
    );
    assert.ok(!scrubbed.includes(TEST_WEBHOOK_SECRET));
    assert.ok(!scrubbed.includes(SYNTHETIC_SK_TEST));
    assert.match(scrubbed, /\[REDACTED\]/);
  });
});
