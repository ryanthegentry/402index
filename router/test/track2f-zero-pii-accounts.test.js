import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { loadConfig } from '../dist/config.js';
import { openRouterDb } from '../dist/db.js';
import { createRouterApp } from '../dist/index.js';
import { createCredentials } from '../dist/credentials.js';
import { sanitizeBackupText, secretEnvFromConfig } from '../dist/backup.js';

const TEST_STATE_KEY = '33'.repeat(32);
const TEST_INTERNAL_SECRET = 'test-router-internal-secret-2fa1';
const TEST_ADMIN_SECRET = 'test-router-admin-secret-2fa1';
const TEST_PEPPER = 'test-trial-dedup-pepper-value-2fa1';
const SYNTHETIC_TEST_STRIPE_KEY = 'sk_test_local-only';
const SYNTHETIC_LIVE_STRIPE_KEY = 'sk_live_local-only';

const BASE_NOW_MS = Date.UTC(2026, 6, 1, 12, 0, 0);
const OLD_GH_ISO = new Date(BASE_NOW_MS - 60 * 24 * 60 * 60 * 1000).toISOString();
const NEW_GH_ISO = new Date(BASE_NOW_MS - 10 * 24 * 60 * 60 * 1000).toISOString();

function makeConfig(overrides = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'track2f-a1-'));
  return loadConfig({
    ROUTER_DATA_DIR: dataDir,
    ROUTER_STATE_KEY: TEST_STATE_KEY,
    ROUTER_INTERNAL_SECRET: TEST_INTERNAL_SECRET,
    ROUTER_ADMIN_SECRET: TEST_ADMIN_SECRET,
    TRIAL_DEDUP_PEPPER: TEST_PEPPER,
    SETTLEMENT_ADAPTER: 'mock',
    ROUTER_AUTH_MODE: 'required',
    ROUTER_LEGACY_MODE: 'stateless',
    ROUTER_ROUTE_ORDER: 'saas-reseller',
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

describe('Track 2F-A1.1: Zero-PII 7-col accounts, dropped legacy tables, peppered trial_grants & paid_credentials migration', () => {
  test('migrates legacy 19-col accounts, pre-WS6-4 6-col accounts, legacy trial_grants, drops legacy card/magic tables, and scrubs historical paid_credentials idempotently', (t) => {
    // Part A: Legacy 19-col accounts + legacy tables + legacy trial_grants + historical paid_credentials
    const dir19 = mkdtempSync(join(tmpdir(), 'track2f-mig19-'));
    const legacy19 = new Database(join(dir19, 'router.db'));
    legacy19.exec(`
      CREATE TABLE accounts (
        account_id TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        github_id TEXT,
        github_login TEXT,
        trial_granted_at_ms INTEGER,
        trial_grant_method TEXT,
        waitlist_status TEXT,
        waitlisted_at_ms INTEGER,
        github_created_at_ms INTEGER,
        github_public_repos INTEGER,
        github_public_gists INTEGER,
        github_has_public_events INTEGER,
        github_account_type TEXT,
        github_eligibility_checked_at_ms INTEGER,
        stripe_customer_id TEXT,
        frozen_at_ms INTEGER,
        frozen_reason TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX idx_accounts_email ON accounts (email);
      CREATE UNIQUE INDEX idx_accounts_github_id ON accounts (github_id) WHERE github_id IS NOT NULL;
      CREATE UNIQUE INDEX idx_accounts_stripe_customer_id ON accounts (stripe_customer_id) WHERE stripe_customer_id IS NOT NULL;

      CREATE TABLE trial_grants (
        grant_id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id TEXT NOT NULL UNIQUE,
        grant_method TEXT NOT NULL CHECK (grant_method IN ('github', 'stripe_setup_intent')),
        github_id TEXT,
        card_fingerprint TEXT,
        paid_trial_micros INTEGER NOT NULL CHECK (paid_trial_micros > 0),
        zero_cogs_trial_micros INTEGER NOT NULL CHECK (zero_cogs_trial_micros > 0),
        ref_id TEXT NOT NULL UNIQUE,
        granted_at_ms INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX idx_trial_grants_github_id ON trial_grants (github_id) WHERE github_id IS NOT NULL;
      CREATE UNIQUE INDEX idx_trial_grants_card_fingerprint ON trial_grants (card_fingerprint) WHERE card_fingerprint IS NOT NULL;

      CREATE TABLE magic_link_tokens (token_hash TEXT PRIMARY KEY, email TEXT NOT NULL, created_at_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL, used_at_ms INTEGER);
      CREATE TABLE cards (principal TEXT PRIMARY KEY, payment_method TEXT NOT NULL, customer TEXT, registered_at TEXT NOT NULL DEFAULT (datetime('now')));
      CREATE TABLE mandates (principal TEXT PRIMARY KEY, budget_usd REAL NOT NULL, spent_usd REAL NOT NULL DEFAULT 0, expires_at TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')));
      CREATE TABLE setup_sessions (session_id TEXT PRIMARY KEY, principal TEXT NOT NULL);
      CREATE TABLE pending_registrations (principal TEXT PRIMARY KEY, session_id TEXT NOT NULL, checkout_url TEXT NOT NULL);

      CREATE TABLE paid_credentials (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ledger_id INTEGER,
        service_id TEXT,
        upstream TEXT NOT NULL,
        route TEXT NOT NULL,
        redeem_url TEXT NOT NULL,
        http_method TEXT NOT NULL,
        body TEXT,
        headers_json TEXT,
        credential TEXT NOT NULL,
        proof TEXT NOT NULL,
        settled_sats INTEGER NOT NULL,
        redeemed INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        paid_at TEXT NOT NULL DEFAULT (datetime('now')),
        last_attempt_at TEXT,
        redeemed_at TEXT
      );
    `);

    legacy19
      .prepare(
        `INSERT INTO accounts (account_id, email, github_id, github_login, stripe_customer_id, frozen_at_ms, frozen_reason, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run('acct_11111111111111111111111111111111', 'alice@example.com', 'gh-1', 'alice', 'cus_legacy_1', null, null, 1000, 1001);
    legacy19
      .prepare(
        `INSERT INTO accounts (account_id, email, github_id, github_login, stripe_customer_id, frozen_at_ms, frozen_reason, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run('acct_22222222222222222222222222222222', 'bob@example.com', 'gh-2', 'bob', null, 2000, 'dispute', 1002, 2000);

    legacy19
      .prepare(
        `INSERT INTO trial_grants (account_id, grant_method, github_id, card_fingerprint, paid_trial_micros, zero_cogs_trial_micros, ref_id, granted_at_ms)
         VALUES (?, 'github', 'gh-1', NULL, 250000, 750000, 'trial_grant:acct_11111111111111111111111111111111', 1000)`
      )
      .run('acct_11111111111111111111111111111111');
    legacy19
      .prepare(
        `INSERT INTO trial_grants (account_id, grant_method, github_id, card_fingerprint, paid_trial_micros, zero_cogs_trial_micros, ref_id, granted_at_ms)
         VALUES (?, 'stripe_setup_intent', NULL, 'fp_raw_card', 250000, 750000, 'trial_grant:acct_22222222222222222222222222222222', 1005)`
      )
      .run('acct_22222222222222222222222222222222');

    // Historical paid_credentials: 1 recent redeemed with PII, 1 old (>7d) redeemed, 1 unredeemed
    legacy19
      .prepare(
        `INSERT INTO paid_credentials (ledger_id, service_id, upstream, route, redeem_url, http_method, body, headers_json, credential, proof, settled_sats, redeemed, redeemed_at)
         VALUES (1, 'svc-1', 'https://api.example/v1?secret=1#frag', 'direct-l402', 'https://api.example/v1?token=abc#h', 'POST', '{"prompt":"private"}', '{"x-custom":"secret"}', 'mac1', 'proof1', 100, 1, datetime('now', '-1 day'))`
      )
      .run();
    legacy19
      .prepare(
        `INSERT INTO paid_credentials (ledger_id, service_id, upstream, route, redeem_url, http_method, body, headers_json, credential, proof, settled_sats, redeemed, redeemed_at)
         VALUES (2, 'svc-1', 'https://api.example/old?q=1', 'direct-l402', 'https://api.example/old?q=1', 'POST', '{"old":true}', '{"x":"y"}', 'mac2', 'proof2', 100, 1, datetime('now', '-10 days'))`
      )
      .run();
    legacy19
      .prepare(
        `INSERT INTO paid_credentials (ledger_id, service_id, upstream, route, redeem_url, http_method, body, headers_json, credential, proof, settled_sats, redeemed, redeemed_at)
         VALUES (3, 'svc-1', 'https://api.example/live?q=keep', 'direct-l402', 'https://api.example/live?q=keep', 'POST', '{"keep":"unredeemed"}', '{"x":"keep"}', 'mac3', 'proof3', 100, 0, NULL)`
      )
      .run();
    legacy19.close();

    // Run migration twice for idempotency
    const dbOnce = openRouterDb(dir19);
    dbOnce.close();
    const db = openRouterDb(dir19);
    t.after(() => db.close());

    // Exact 7 zero-PII columns on accounts
    const acctCols = db.prepare('PRAGMA table_info(accounts)').all().map((c) => c.name);
    assert.deepEqual(acctCols, [
      'account_id',
      'account_token_hash',
      'stripe_customer_id',
      'frozen_at_ms',
      'frozen_reason',
      'created_at_ms',
      'updated_at_ms'
    ]);

    // Legacy tables dropped
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
    for (const gone of ['magic_link_tokens', 'cards', 'mandates', 'setup_sessions', 'pending_registrations']) {
      assert.equal(tables.has(gone), false, `table ${gone} must be dropped`);
    }

    // Legacy indexes dropped, stripe_customer_id index kept
    const indexes = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name));
    assert.ok(indexes.has('idx_accounts_stripe_customer_id'));
    assert.equal(indexes.has('idx_accounts_email'), false);
    assert.equal(indexes.has('idx_accounts_github_id'), false);
    assert.equal(indexes.has('idx_trial_grants_github_id'), false);
    assert.equal(indexes.has('idx_trial_grants_card_fingerprint'), false);
    assert.ok(indexes.has('idx_trial_grants_method'));
    assert.ok(indexes.has('idx_paid_credentials_redeemed_at'));

    // Pre-existing account rows preserved with NULL account_token_hash
    const accts = db.prepare('SELECT * FROM accounts ORDER BY account_id').all();
    assert.equal(accts.length, 2);
    assert.equal(accts[0].account_token_hash, null);
    assert.equal(accts[0].stripe_customer_id, 'cus_legacy_1');
    assert.equal(accts[1].account_token_hash, null);
    assert.equal(accts[1].frozen_at_ms, 2000);
    assert.equal(accts[1].frozen_reason, 'dispute');

    // trial_grants columns & preserved rows with NULL dedup_hmac + ready for #616 methods
    const tgCols = new Set(db.prepare('PRAGMA table_info(trial_grants)').all().map((c) => c.name));
    assert.equal(tgCols.has('github_id'), false);
    assert.equal(tgCols.has('card_fingerprint'), false);
    for (const required of [
      'dedup_hmac',
      'paid_trial_micros',
      'zero_cogs_trial_micros',
      'beta_paid_micros',
      'max_price_micros',
      'excluded_host'
    ]) {
      assert.ok(tgCols.has(required), `trial_grants missing column ${required}`);
    }
    const grants = db.prepare('SELECT * FROM trial_grants ORDER BY grant_id').all();
    assert.equal(grants.length, 2);
    assert.equal(grants[0].dedup_hmac, null);
    assert.equal(grants[1].dedup_hmac, null);
    assert.equal(grants[0].beta_paid_micros, 0);

    // CHECK constraint accepts beta_invite and provider_domain with 0 trial buckets
    db.prepare(
      `INSERT INTO trial_grants (account_id, grant_method, dedup_hmac, paid_trial_micros, zero_cogs_trial_micros, beta_paid_micros, max_price_micros, excluded_host, ref_id, granted_at_ms)
       VALUES ('acct_33333333333333333333333333333333', 'beta_invite', ?, 0, 0, 5000000, 250000, 'api.provider.example', 'beta_grant:1', 3000)`
    ).run('a'.repeat(64));
    db.prepare(
      `INSERT INTO trial_grants (account_id, grant_method, dedup_hmac, paid_trial_micros, zero_cogs_trial_micros, beta_paid_micros, max_price_micros, excluded_host, ref_id, granted_at_ms)
       VALUES ('acct_44444444444444444444444444444444', 'provider_domain', ?, 0, 0, 5000000, 250000, 'api.provider.example', 'beta_grant:2', 3001)`
    ).run('b'.repeat(64));

    // Historical paid_credentials scrubbed & >7d pruned, unredeemed untouched
    const creds = db.prepare('SELECT * FROM paid_credentials ORDER BY id').all();
    assert.equal(creds.length, 2, '10-day-old redeemed row pruned, 1d redeemed & unredeemed kept');
    assert.equal(creds[0].redeemed, 1);
    assert.equal(creds[0].body, null);
    assert.equal(creds[0].headers_json, null);
    assert.equal(creds[0].upstream, 'https://api.example/v1');
    assert.equal(creds[0].redeem_url, 'https://api.example/v1');
    assert.equal(creds[1].redeemed, 0);
    assert.equal(creds[1].body, '{"keep":"unredeemed"}');
    assert.equal(creds[1].headers_json, '{"x":"keep"}');
    assert.equal(creds[1].redeem_url, 'https://api.example/live?q=keep');

    // Part B: Pre-WS6-4 6-col accounts (no stripe_customer_id / frozen_at_ms / frozen_reason) migrates cleanly
    const dirPre = mkdtempSync(join(tmpdir(), 'track2f-mig6-'));
    const preDb = new Database(join(dirPre, 'router.db'));
    preDb.exec(`
      CREATE TABLE accounts (
        account_id TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        github_id TEXT,
        github_login TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX idx_accounts_email ON accounts (email);
    `);
    preDb
      .prepare('INSERT INTO accounts (account_id, email, github_id, github_login, created_at_ms, updated_at_ms) VALUES (?, ?, NULL, NULL, 500, 500)')
      .run('acct_55555555555555555555555555555555', 'pre@example.com');
    preDb.close();

    const migratedPre = openRouterDb(dirPre);
    t.after(() => migratedPre.close());
    const preRow = migratedPre.prepare('SELECT * FROM accounts').get();
    assert.equal(preRow.account_id, 'acct_55555555555555555555555555555555');
    assert.equal(preRow.account_token_hash, null);
    assert.equal(preRow.stripe_customer_id, null);
    assert.equal(preRow.frozen_at_ms, null);
  });
});

describe('Track 2F-A1.2: Boot safety with unset TRIAL_DEDUP_PEPPER & backup redaction', () => {
  test('router boots cleanly in NODE_ENV=production with TRIAL_DEDUP_PEPPER unset and fails closed 503 on trial claims', async (t) => {
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    t.after(() => {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
    });

    const r = await startRouter(
      {
        NODE_ENV: 'production',
        ROUTER_ACCESS_LOG: 'false',
        TRIAL_DEDUP_PEPPER: ''
      },
      { nowMs: () => BASE_NOW_MS }
    );
    t.after(r.close);

    // Ephemeral GitHub trial fails closed 503
    const ghRes = await fetch(`${r.baseUrl}/internal/accounts/trial/github`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({
        github_id: 'gh-prod-test',
        github_profile: {
          created_at: OLD_GH_ISO,
          public_repos: 5,
          public_gists: 0,
          has_public_events: true,
          type: 'User'
        }
      })
    });
    assert.equal(ghRes.status, 503);
    const ghJson = await ghRes.json();
    assert.equal(ghJson.code, 'TRIAL_DEDUP_NOT_CONFIGURED');
    assert.equal(r.routerDb.prepare('SELECT COUNT(*) AS n FROM accounts').get().n, 0);

    // SetupIntent trial claim also fails closed 503
    const created = await (await fetch(`${r.baseUrl}/internal/accounts/create`, {
      method: 'POST',
      headers: internalHeaders(),
      body: '{}'
    })).json();
    const claimRes = await fetch(`${r.baseUrl}/internal/accounts/${created.account.account_id}/trial/claim`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ method: 'stripe_setup_intent', setup_intent_id: 'seti_123' })
    });
    assert.equal(claimRes.status, 503);
    assert.equal((await claimRes.json()).code, 'TRIAL_DEDUP_NOT_CONFIGURED');
  });

  test('sanitizeBackupText redacts TRIAL_DEDUP_PEPPER, 402a_*, 402r_*, and vk_* tokens', () => {
    const cfg = makeConfig({ TRIAL_DEDUP_PEPPER: TEST_PEPPER });
    const env = secretEnvFromConfig(cfg);
    const raw =
      `pepper=${TEST_PEPPER} master=402a_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdef ` +
      `legacy=402r_0123456789abcdef0123456789abcdef0123456789abcdef ` +
      `vk=vk_0123456789abcdef0123456789abcdef.eyJpZCI6IjEifQ.sig`;
    const scrubbed = sanitizeBackupText(raw, env, 1000);
    assert.equal(scrubbed.includes(TEST_PEPPER), false);
    assert.equal(scrubbed.includes('402a_'), false);
    assert.equal(scrubbed.includes('402r_'), false);
    assert.equal(scrubbed.includes('vk_0123456789abcdef'), false);
  });
});

describe('Track 2F-A1.3: 402a_ Mullvad accounts, strict auth separation, rotation, no-email Stripe & rate limits', () => {
  test('POST /v1/accounts creates anonymous account with one-time 402a_*, enforces 10/15m IP rate limit, and retires legacy routes', async (t) => {
    let clock = BASE_NOW_MS;
    const r = await startRouter({}, { nowMs: () => clock });
    t.after(r.close);

    // Retired legacy routes return 404
    for (const [method, path] of [
      ['GET', '/setup'],
      ['POST', '/setup/session'],
      ['GET', '/setup/complete'],
      ['POST', '/internal/accounts/oauth/github'],
      ['POST', '/internal/auth/magic/start'],
      ['POST', '/internal/auth/magic/consume'],
      ['POST', '/internal/accounts/acct_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/waitlist']
    ]) {
      const res = await fetch(`${r.baseUrl}${path}`, {
        method,
        headers: path.startsWith('/internal/') ? internalHeaders() : {},
        ...(method === 'POST' ? { body: '{}' } : {})
      });
      assert.equal(res.status, 404, `retired route ${method} ${path} must return 404`);
    }

    // Create 10 accounts from same IP -> 201, 11th -> 429
    let firstAccount;
    for (let i = 0; i < 10; i++) {
      const res = await fetch(`${r.baseUrl}/v1/accounts`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-forwarded-for': '203.0.113.77'
        },
        body: '{}'
      });
      assert.equal(res.status, 201, `account creation #${i + 1} should succeed`);
      assert.match(res.headers.get('cache-control') ?? '', /no-store/i);
      const data = await res.json();
      assert.equal(data.ok, true);
      assert.match(data.account_id, /^acct_[0-9a-f]{32}$/);
      assert.match(data.account_token, /^402a_[A-Za-z0-9_-]{32,128}$/);
      if (i === 0) firstAccount = data;
    }

    const eleventh = await fetch(`${r.baseUrl}/v1/accounts`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-forwarded-for': '203.0.113.77'
      },
      body: '{}'
    });
    assert.equal(eleventh.status, 429);
    assert.ok(Number(eleventh.headers.get('retry-after')) >= 1);

    // Raw 402a_ token is NEVER stored in SQLite; only 64-hex SHA-256 hash
    const expectedHash = createHash('sha256').update(firstAccount.account_token, 'utf8').digest('hex');
    const row = r.routerDb.prepare('SELECT * FROM accounts WHERE account_id = ?').get(firstAccount.account_id);
    assert.equal(row.account_token_hash, expectedHash);
    assert.notEqual(row.account_token_hash, firstAccount.account_token);

    // POST /internal/accounts/auth/token issues 24h console session
    const authRes = await fetch(`${r.baseUrl}/internal/accounts/auth/token`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ account_token: firstAccount.account_token })
    });
    assert.equal(authRes.status, 200);
    const authData = await authRes.json();
    assert.equal(authData.account.account_id, firstAccount.account_id);
    assert.equal(authData.session.expires_at_ms - authData.session.created_at_ms, 24 * 60 * 60 * 1000);
  });

  test('enforces strict auth separation, key mint/rotate/attenuate/revoke, no-email Stripe checkout/portal, dual-auth balance/proof, and frozen 403', async (t) => {
    const stripeCustomersCreated = [];
    const stripeStub = {
      customers: {
        create: async (params) => {
          stripeCustomersCreated.push(params);
          return { id: 'cus_zero_pii_1' };
        }
      },
      checkout: {
        sessions: {
          create: async () => ({
            id: 'cs_test_zero_pii_1',
            url: 'https://checkout.stripe.com/c/pay/cs_test_zero_pii_1'
          })
        }
      },
      billingPortal: {
        sessions: {
          create: async () => ({
            id: 'bps_zero_pii_1',
            url: 'https://billing.stripe.com/session/bps_zero_pii_1'
          })
        }
      },
      billing: { meterEvents: { create: async () => ({}) } },
      charges: { retrieve: async () => ({ id: 'ch_1' }) },
      paymentIntents: { retrieve: async () => ({ id: 'pi_1' }) },
      webhooks: { constructEvent: () => { throw new Error('unused'); } }
    };

    const r = await startRouter(
      {
        STRIPE_TEST_BILLING_ENABLED: 'true',
        STRIPE_SECRET_KEY: SYNTHETIC_TEST_STRIPE_KEY,
        ROUTER_RECEIPTS_ENABLED: 'true',
        X402_TOPUP_ENABLED: 'true',
        X402_TOPUP_PAY_TO: '0x1111111111111111111111111111111111111111',
        X402_FACILITATOR_URL: 'https://facilitator.example'
      },
      {
        nowMs: () => BASE_NOW_MS,
        stripeBillingImpl: stripeStub
      }
    );
    t.after(r.close);

    // Create two accounts via POST /v1/accounts
    const accA = await (await fetch(`${r.baseUrl}/v1/accounts`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
    const accB = await (await fetch(`${r.baseUrl}/v1/accounts`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
    const masterA = accA.account_token;
    const masterB = accB.account_token;

    // Mint a bounded <vk>.<macaroon> via POST /v1/account/keys using 402a_*
    const futureExp = new Date(BASE_NOW_MS + 30 * 24 * 60 * 60 * 1000).toISOString();
    const mintRes = await fetch(`${r.baseUrl}/v1/account/keys`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${masterA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        max_usd_per_run: 2.5,
        max_usd_daily: 10,
        expires_at: futureExp,
        allowed_capabilities: ['web-search'],
        allowed_tiers: ['tier1_curated']
      })
    });
    assert.equal(mintRes.status, 201);
    assert.match(mintRes.headers.get('cache-control') ?? '', /no-store/i);
    const minted = await mintRes.json();
    assert.match(minted.vk_id, /^vk_[0-9a-f]{32}$/);
    const vkToken = minted.token;

    // Issue legacy 402r_ token for rejection checks
    const { issueToken } = await import('../dist/auth.js');
    const legacy402r = issueToken(r.routerDb, accA.account_id);

    // Management endpoints MUST reject <vk>.<macaroon> and 402r_* with 401
    for (const [method, path, body] of [
      ['GET', '/v1/account', null],
      ['GET', '/v1/account/keys', null],
      ['POST', '/v1/account/keys', {}],
      ['POST', `/v1/account/keys/${minted.vk_id}/rotate`, {}],
      ['POST', `/v1/account/keys/${minted.vk_id}/revoke`, {}],
      ['POST', '/v1/account/keys/attenuate', { token: vkToken, max_usd_per_run: 1 }],
      ['POST', '/v1/account/billing/checkout', { kind: 'credit_pack', item_id: 'pack_10' }],
      ['POST', '/v1/account/billing/portal', {}]
    ]) {
      for (const badToken of [vkToken, legacy402r]) {
        const res = await fetch(`${r.baseUrl}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${badToken}`,
            ...(body ? { 'Content-Type': 'application/json' } : {})
          },
          ...(body ? { body: JSON.stringify(body) } : {})
        });
        assert.equal(res.status, 401, `${method} ${path} must reject non-402a_ token with 401`);
      }
    }

    // Execution/agent endpoints MUST reject 402a_* with 401
    for (const [method, path, body] of [
      ['POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }],
      ['POST', '/v1/invoke', { capability: 'web-search', params: { query: 'test' } }],
      ['POST', '/v1/route/web-search', { query: 'test' }],
      ['POST', '/v1/quote', { capability: 'web-search', params: { query: 'test' } }],
      ['GET', '/v1/discover?q=search', null],
      ['POST', '/v1/billing/topup/x402', { pack_id: 'pack_10' }]
    ]) {
      const res = await fetch(`${r.baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${masterA}`,
          ...(body ? { 'Content-Type': 'application/json' } : {})
        },
        ...(body ? { body: JSON.stringify(body) } : {})
      });
      assert.equal(res.status, 401, `${method} ${path} must reject 402a_* with 401`);
    }

    // GET /v1/account and GET /v1/account/keys succeed with 402a_*
    const acctRes = await fetch(`${r.baseUrl}/v1/account`, {
      headers: { Authorization: `Bearer ${masterA}` }
    });
    assert.equal(acctRes.status, 200);
    const acctData = await acctRes.json();
    assert.equal(acctData.account.account_id, accA.account_id);
    assert.equal('account_token_hash' in acctData.account, false);
    assert.equal('email' in acctData.account, false);

    // POST /v1/account/keys/attenuate succeeds with 402a_*
    const attenRes = await fetch(`${r.baseUrl}/v1/account/keys/attenuate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${masterA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: vkToken, max_usd_per_run: 1.0 })
    });
    assert.equal(attenRes.status, 200);
    const attenData = await attenRes.json();
    assert.equal(attenData.effective.max_usd_per_run, 1.0);

    // Atomic POST /v1/account/keys/:vkId/rotate revokes old key and preserves all bounds on replacement
    const rotRes = await fetch(`${r.baseUrl}/v1/account/keys/${minted.vk_id}/rotate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${masterA}`, 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(rotRes.status, 200);
    const rotated = await rotRes.json();
    assert.notEqual(rotated.vk_id, minted.vk_id);
    assert.equal(rotated.max_usd_per_run, 2.5);
    assert.equal(rotated.max_usd_daily, 10);
    assert.equal(rotated.expires_at, futureExp);
    assert.deepEqual(rotated.allowed_capabilities, ['web-search']);
    assert.deepEqual(rotated.allowed_tiers, ['tier1_curated']);

    // Old key is revoked (401 on /v1/account/balance), new key works
    const oldBalRes = await fetch(`${r.baseUrl}/v1/account/balance`, {
      headers: { Authorization: `Bearer ${vkToken}` }
    });
    assert.equal(oldBalRes.status, 401);

    const newBalRes = await fetch(`${r.baseUrl}/v1/account/balance`, {
      headers: { Authorization: `Bearer ${rotated.token}` }
    });
    assert.equal(newBalRes.status, 200);
    const newBalData = await newBalRes.json();
    assert.equal(newBalData.key.vk_id, rotated.vk_id);

    // Read-only GET /v1/account/balance accepts 402a_* and returns key: null
    const masterBalRes = await fetch(`${r.baseUrl}/v1/account/balance`, {
      headers: { Authorization: `Bearer ${masterA}` }
    });
    assert.equal(masterBalRes.status, 200);
    const masterBalData = await masterBalRes.json();
    assert.equal(masterBalData.account_id, accA.account_id);
    assert.equal(masterBalData.key, null);
    assert.equal(masterBalData.balance.total_micros, 0);

    // Read-only GET /v1/receipts/:seq/proof accepts both 402a_* and <vk>.<macaroon> for owner, 404 for other tenant
    const ledgerId = Number(
      r.routerDb
        .prepare(
          `INSERT INTO spend_ledger (sats, upstream, principal, vk_id, service_id, rail, charged_usd, delivered, resolved_at, settled_at)
           VALUES (0, 'https://svc.example', ?, ?, 'svc-1', 'reseller', 0.002, 1, datetime('now'), datetime('now'))`
        )
        .run(accA.account_id, rotated.vk_id).lastInsertRowid
    );
    const appended = r.receiptStore.appendInTx({
      buyer_vk_id: rotated.vk_id,
      charged_usd: 0.002,
      delivered: true,
      latency_ms: 10,
      ledger_id: ledgerId,
      loss_sats: 0,
      rail: 'reseller',
      refund_reason: null,
      resolved_at: new Date(BASE_NOW_MS).toISOString(),
      service_id: 'svc-1',
      tool_schema_hash: null,
      upstream: 'https://svc.example',
      upstream_payment_proof: null
    });

    const proofByMaster = await fetch(`${r.baseUrl}/v1/receipts/${appended.receipt_seq}/proof`, {
      headers: { Authorization: `Bearer ${masterA}` }
    });
    assert.equal(proofByMaster.status, 200);
    const proofByVk = await fetch(`${r.baseUrl}/v1/receipts/${appended.receipt_seq}/proof`, {
      headers: { Authorization: `Bearer ${rotated.token}` }
    });
    assert.equal(proofByVk.status, 200);
    const proofByOther = await fetch(`${r.baseUrl}/v1/receipts/${appended.receipt_seq}/proof`, {
      headers: { Authorization: `Bearer ${masterB}` }
    });
    assert.equal(proofByOther.status, 404);

    // No-email Stripe Checkout & Portal via 402a_*
    const chkRes = await fetch(`${r.baseUrl}/v1/account/billing/checkout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${masterA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'credit_pack', item_id: 'pack_10' })
    });
    assert.equal(chkRes.status, 200);
    assert.equal(stripeCustomersCreated.length, 1);
    assert.deepEqual(stripeCustomersCreated[0], { metadata: { account_id: accA.account_id } });
    assert.equal('email' in stripeCustomersCreated[0], false);

    const portalRes = await fetch(`${r.baseUrl}/v1/account/billing/portal`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${masterA}`, 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(portalRes.status, 200);

    // Revoke rotated key via 402a_*
    const revRes = await fetch(`${r.baseUrl}/v1/account/keys/${rotated.vk_id}/revoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${masterA}` }
    });
    assert.equal(revRes.status, 200);

    // Frozen account -> 403 ACCOUNT_FROZEN on 402a_* management, balance, proof, and internal auth/token
    r.routerDb
      .prepare("UPDATE accounts SET frozen_at_ms = ?, frozen_reason = 'chargeback' WHERE account_id = ?")
      .run(BASE_NOW_MS, accA.account_id);

    for (const [method, path, headers, body] of [
      ['GET', '/v1/account', { Authorization: `Bearer ${masterA}` }, null],
      ['GET', '/v1/account/balance', { Authorization: `Bearer ${masterA}` }, null],
      ['GET', `/v1/receipts/${appended.receipt_seq}/proof`, { Authorization: `Bearer ${masterA}` }, null],
      ['POST', '/internal/accounts/auth/token', internalHeaders(), { account_token: masterA }]
    ]) {
      const res = await fetch(`${r.baseUrl}${path}`, {
        method,
        headers,
        ...(body ? { body: JSON.stringify(body) } : {})
      });
      assert.equal(res.status, 403, `frozen account must return 403 on ${method} ${path}`);
      const json = await res.json();
      assert.equal(json.code ?? json.error, 'ACCOUNT_FROZEN');
    }
  });
});

describe('Track 2F-A1.4: Ephemeral GitHub $1 trial & peppered HMAC-SHA256 dedup', () => {
  test('evaluates eligibility in RAM without DB writes on 403, atomically grants $1 split trial + 402a_ + key + 24h session with zero persisted GitHub PII, and deduplicates via HMAC-SHA256', async (t) => {
    const setupIntents = new Map();
    const stripeTrialStub = {
      setupIntents: {
        retrieve: async (id) => {
          const si = setupIntents.get(id);
          if (!si) throw new Error('missing');
          return si;
        }
      }
    };

    const r = await startRouter(
      {
        STRIPE_LIVE_BILLING_ENABLED: 'true',
        FINTECH_COUNSEL_SIGNED_OFF: 'true',
        STRIPE_SECRET_KEY: SYNTHETIC_LIVE_STRIPE_KEY,
        TRIAL_DEDUP_PEPPER: TEST_PEPPER
      },
      { nowMs: () => BASE_NOW_MS, trialStripeImpl: stripeTrialStub }
    );
    t.after(r.close);

    // 1. Ineligible GitHub accounts (<30d, Organization, zero activity) -> 403 and ZERO DB writes
    for (const [label, profile, expectedCode] of [
      ['too new', { created_at: NEW_GH_ISO, public_repos: 5, public_gists: 0, has_public_events: true, type: 'User' }, 'GITHUB_ACCOUNT_TOO_NEW'],
      ['org', { created_at: OLD_GH_ISO, public_repos: 5, public_gists: 0, has_public_events: true, type: 'Organization' }, 'GITHUB_ACCOUNT_TYPE_INELIGIBLE'],
      ['no activity', { created_at: OLD_GH_ISO, public_repos: 0, public_gists: 0, has_public_events: false, type: 'User' }, 'GITHUB_NO_PUBLIC_ACTIVITY']
    ]) {
      const res = await fetch(`${r.baseUrl}/internal/accounts/trial/github`, {
        method: 'POST',
        headers: internalHeaders(),
        body: JSON.stringify({ github_id: `gh-bad-${label}`, github_profile: profile })
      });
      assert.equal(res.status, 403, `${label} should return 403`);
      assert.equal((await res.json()).code, expectedCode);
    }
    assert.equal(r.routerDb.prepare('SELECT COUNT(*) AS n FROM accounts').get().n, 0);
    assert.equal(r.routerDb.prepare('SELECT COUNT(*) AS n FROM trial_grants').get().n, 0);
    assert.equal(r.routerDb.prepare('SELECT COUNT(*) AS n FROM account_sessions').get().n, 0);
    assert.equal(r.routerDb.prepare('SELECT COUNT(*) AS n FROM verification_keys').get().n, 0);

    // 2. Eligible GitHub account -> atomic zero-PII account + 402a_ + $1 split trial + key + 24h session
    const rawGhId = '987654321';
    const okRes = await fetch(`${r.baseUrl}/internal/accounts/trial/github`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({
        github_id: rawGhId,
        github_login: 'secret-handle-must-not-persist',
        email: 'secret-email@must-not-persist.example',
        github_profile: {
          created_at: OLD_GH_ISO,
          public_repos: 3,
          public_gists: 0,
          has_public_events: false,
          type: 'User'
        }
      })
    });
    assert.equal(okRes.status, 200);
    const data = await okRes.json();
    assert.equal(data.ok, true);
    assert.equal(data.granted, true);
    assert.match(data.account.account_id, /^acct_[0-9a-f]{32}$/);
    assert.match(data.account_token, /^402a_[A-Za-z0-9_-]{32,128}$/);
    assert.match(data.key.vk_id, /^vk_[0-9a-f]{32}$/);
    assert.ok(data.key.token.startsWith(`${data.key.vk_id}.`));
    assert.equal(data.session.expires_at_ms - data.session.created_at_ms, 24 * 60 * 60 * 1000);
    assert.equal(data.balance.trial_paid_micros, 250_000);
    assert.equal(data.balance.trial_zero_cogs_micros, 750_000);
    assert.equal(data.balance.total_micros, 1_000_000);

    // Verify exact peppered HMAC-SHA256 stored in trial_grants.dedup_hmac and ZERO GitHub PII anywhere in DB
    const expectedGhHmac = createHmac('sha256', TEST_PEPPER).update(`github:${rawGhId}`, 'utf8').digest('hex');
    const grantRow = r.routerDb.prepare('SELECT * FROM trial_grants WHERE account_id = ?').get(data.account.account_id);
    assert.equal(grantRow.dedup_hmac, expectedGhHmac);
    const allAcctsDump = JSON.stringify(r.routerDb.prepare('SELECT * FROM accounts').all());
    const allGrantsDump = JSON.stringify(r.routerDb.prepare('SELECT * FROM trial_grants').all());
    for (const forbidden of [rawGhId, 'secret-handle-must-not-persist', 'secret-email@must-not-persist.example']) {
      assert.equal(allAcctsDump.includes(forbidden), false);
      assert.equal(allGrantsDump.includes(forbidden), false);
    }

    // 3. Duplicate GitHub ID -> 409 without creating a second account
    const dupRes = await fetch(`${r.baseUrl}/internal/accounts/trial/github`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({
        github_id: rawGhId,
        github_profile: {
          created_at: OLD_GH_ISO,
          public_repos: 3,
          public_gists: 0,
          has_public_events: false,
          type: 'User'
        }
      })
    });
    assert.equal(dupRes.status, 409);
    assert.equal((await dupRes.json()).code, 'TRIAL_ALREADY_CLAIMED_GITHUB');
    assert.equal(r.routerDb.prepare('SELECT COUNT(*) AS n FROM accounts').get().n, 1);

    // 4. Stripe SetupIntent dedup hashes "stripe_setup_intent:" + card_fingerprint
    const anon1 = await (await fetch(`${r.baseUrl}/internal/accounts/create`, { method: 'POST', headers: internalHeaders(), body: '{}' })).json();
    const anon2 = await (await fetch(`${r.baseUrl}/internal/accounts/create`, { method: 'POST', headers: internalHeaders(), body: '{}' })).json();
    setupIntents.set('seti_a', {
      id: 'seti_a',
      livemode: true,
      status: 'succeeded',
      metadata: { account_id: anon1.account.account_id },
      payment_method: { id: 'pm_a', type: 'card', card: { fingerprint: 'fp_secret_123' } }
    });
    setupIntents.set('seti_b', {
      id: 'seti_b',
      livemode: true,
      status: 'succeeded',
      metadata: { account_id: anon2.account.account_id },
      payment_method: { id: 'pm_b', type: 'card', card: { fingerprint: 'fp_secret_123' } }
    });

    const si1 = await fetch(`${r.baseUrl}/internal/accounts/${anon1.account.account_id}/trial/claim`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ method: 'stripe_setup_intent', setup_intent_id: 'seti_a' })
    });
    assert.equal(si1.status, 200);
    const expectedCardHmac = createHmac('sha256', TEST_PEPPER)
      .update('stripe_setup_intent:fp_secret_123', 'utf8')
      .digest('hex');
    const cardGrant = r.routerDb.prepare('SELECT * FROM trial_grants WHERE account_id = ?').get(anon1.account.account_id);
    assert.equal(cardGrant.dedup_hmac, expectedCardHmac);
    assert.equal(JSON.stringify(cardGrant).includes('fp_secret_123'), false);

    const si2 = await fetch(`${r.baseUrl}/internal/accounts/${anon2.account.account_id}/trial/claim`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ method: 'stripe_setup_intent', setup_intent_id: 'seti_b' })
    });
    assert.equal(si2.status, 409);
    assert.equal((await si2.json()).code, 'TRIAL_ALREADY_CLAIMED_CARD');
  });
});

describe('Track 2F-A1.5: paid_credentials.markRedeemed() scrubbing & bounded 7-day pruning', () => {
  test('nulls body/headers_json, strips query/fragment on valid and malformed URLs without throwing, and prunes >7d redeemed rows in bounded LIMIT 100 batches', (t) => {
    const db = openRouterDb(mkdtempSync(join(tmpdir(), 'track2f-creds-')));
    t.after(() => db.close());
    const creds = createCredentials(db);

    // Seed 105 expired (>7d) redeemed rows to verify bounded LIMIT 100 batch pruning
    const insertOld = db.prepare(
      `INSERT INTO paid_credentials
        (ledger_id, service_id, upstream, route, redeem_url, http_method, body, headers_json, credential, proof, settled_sats, redeemed, redeemed_at)
       VALUES (?, 'svc-old', 'https://old.example/a', 'direct-l402', 'https://old.example/a', 'GET', NULL, NULL, 'm', 'p', 10, 1, datetime('now', '-8 days'))`
    );
    for (let i = 0; i < 105; i++) insertOld.run(i + 1);

    // Seed 1 valid-URL credential and 1 malformed-URL credential
    const idValid = creds.record({
      ledgerId: 500,
      serviceId: 'svc-valid',
      upstream: 'https://api.example.com/v1/search?q=sensitive&api_key=123#anchor',
      route: 'direct-l402',
      redeemUrl: 'https://l402.space/l402/https://api.example.com/v1/search?q=sensitive#frag',
      httpMethod: 'POST',
      body: '{"prompt":"sensitive customer prompt"}',
      headers: { 'x-customer-header': 'secret' },
      credential: 'mac_valid',
      proof: 'proof_valid',
      settledSats: 100
    });
    const idMalformed = creds.record({
      ledgerId: 501,
      serviceId: 'svc-badurl',
      upstream: 'not a valid url?secret=1#frag',
      route: 'direct-l402',
      redeemUrl: '://broken-url?token=xyz#hash',
      httpMethod: 'POST',
      body: '{"secret":true}',
      headers: { authorization: 'Bearer x' },
      credential: 'mac_bad',
      proof: 'proof_bad',
      settledSats: 50
    });

    // Mark first redeemed: scrubs row AND prunes exactly 100 of the 105 expired rows (leaving 5 expired + 2 live)
    creds.markRedeemed(idValid);
    const validRow = creds.get(idValid);
    assert.equal(validRow.redeemed, 1);
    assert.equal(validRow.body, null);
    assert.equal(validRow.headers_json, null);
    assert.equal(validRow.upstream, 'https://api.example.com/v1/search');
    assert.equal(validRow.redeem_url, 'https://l402.space/l402/https://api.example.com/v1/search');

    const remainingOldAfterFirst = db
      .prepare("SELECT COUNT(*) AS n FROM paid_credentials WHERE service_id = 'svc-old'")
      .get().n;
    assert.equal(remainingOldAfterFirst, 5, 'bounded LIMIT 100 batch prunes 100 rows per call');

    // Mark second redeemed: handles malformed URLs without throwing AND prunes remaining 5 expired rows
    creds.markRedeemed(idMalformed);
    const badRow = creds.get(idMalformed);
    assert.equal(badRow.redeemed, 1);
    assert.equal(badRow.body, null);
    assert.equal(badRow.headers_json, null);
    assert.equal(badRow.upstream, '[invalid-url]');
    assert.equal(badRow.redeem_url, '[invalid-url]');

    const remainingOldAfterSecond = db
      .prepare("SELECT COUNT(*) AS n FROM paid_credentials WHERE service_id = 'svc-old'")
      .get().n;
    assert.equal(remainingOldAfterSecond, 0);
  });
});
