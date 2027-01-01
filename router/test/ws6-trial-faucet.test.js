import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import { loadConfig } from '../dist/config.js';
import { openRouterDb } from '../dist/db.js';
import { createRouterApp } from '../dist/index.js';
import { createBillingLedger, LedgerError } from '../dist/billing/ledger.js';
import {
  TRIAL_PAID_GRANT_MICROS,
  TRIAL_ZERO_COGS_GRANT_MICROS,
  TRIAL_PAID_MAX_PRICE_MICROS,
  GITHUB_MIN_ACCOUNT_AGE_MS,
  isPaidTrialCandidateAllowed,
  evaluatePaidTrialEndpoint
} from '../dist/billing/trial-faucet.js';
import { createVendorRegistry } from '../dist/vendors/registry.js';
import { createAdapterRegistry } from '../dist/settlement/index.js';
import { createZeroCogsSettlement } from '../dist/settlement/zero-cogs.js';

const TEST_STATE_KEY = '22'.repeat(32);
const TEST_INTERNAL_SECRET = 'test-router-internal-secret-ws63';
const TEST_ADMIN_SECRET = 'test-router-admin-secret-ws63';
const TEST_TRIAL_PEPPER = 'test-trial-dedup-pepper-ws63';
const SYNTHETIC_LIVE_KEY = 'sk_live_local-only';
const SYNTHETIC_TEST_KEY = 'sk_test_local-only';

// Fixed deterministic UTC anchor: 2026-06-15T12:00:00.000Z
const BASE_NOW_MS = Date.UTC(2026, 5, 15, 12, 0, 0);
const OLD_GH_CREATED_ISO = new Date(BASE_NOW_MS - 45 * 24 * 60 * 60 * 1000).toISOString();
const NEW_GH_CREATED_ISO = new Date(BASE_NOW_MS - 10 * 24 * 60 * 60 * 1000).toISOString();
const FUTURE_GH_CREATED_ISO = new Date(BASE_NOW_MS + 2 * 24 * 60 * 60 * 1000).toISOString();

function makeConfig(overrides = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'ws6-trial-faucet-'));
  return loadConfig({
    ROUTER_DATA_DIR: dataDir,
    ROUTER_STATE_KEY: TEST_STATE_KEY,
    ROUTER_INTERNAL_SECRET: TEST_INTERNAL_SECRET,
    ROUTER_ADMIN_SECRET: TEST_ADMIN_SECRET,
    TRIAL_DEDUP_PEPPER: TEST_TRIAL_PEPPER,
    SETTLEMENT_ADAPTER: 'mock',
    ROUTER_AUTH_MODE: 'required',
    ROUTER_LEGACY_MODE: 'stateless',
    ROUTER_ROUTE_ORDER: 'saas-reseller,direct-x402',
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

function makeX402Adapter(onPay) {
  return {
    name: 'mock-x402',
    minSats: 0,
    rails: ['x402', 'mpp'],
    networks: ['*'],
    movesRealFunds: true,
    canSettle: (req) => req.rail === 'x402' || req.rail === 'mpp',
    payInvoice: async () => {
      throw new Error('payInvoice not used');
    },
    pay: async (req, opts) => {
      if (onPay) await onPay(req, opts);
      return {
        proof: 'mock-x402-proof-sig',
        proofKind: 'txhash',
        txHash: '0x' + 'ab'.repeat(32),
        paidSats: 0,
        feeSats: 0
      };
    }
  };
}

function makeTestRegistry(onPay) {
  const reg = createAdapterRegistry();
  reg.register(createZeroCogsSettlement());
  reg.register(makeX402Adapter(onPay));
  return reg;
}
function makeZeroCogsRegistry() {
  const reg = createVendorRegistry();
  reg.register({
    slug: 'zero-search-ws63',
    name: 'Zero-COGS Public Search',
    provider: 'Public Org',
    description: 'Track 1 zero-COGS search wrapper',
    capability: 'web-search',
    upstreamBaseUrl: 'https://public-zero.example',
    httpMethod: 'GET',
    paramsSchema: z.object({ q: z.string().min(1) }),
    inputSchema: {
      type: 'object',
      properties: { q: { type: 'string' } },
      required: ['q']
    },
    priceUsd: 0.002,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    rateLimit: { requestsPerSecond: 100, burst: 100 },
    buildRequest: ({ q }) => ({
      url: `https://public-zero.example/search?q=${encodeURIComponent(q)}`,
      headers: { Accept: 'application/json' }
    }),
    parseResponse: (_meta, bodyText) => JSON.parse(bodyText)
  });
  return reg;
}

async function parseMcpRpcResponse(res) {
  const text = await res.text();
  if (text.trim().startsWith('{')) return JSON.parse(text);
  const dataLines = text
    .split('\n')
    .filter((l) => l.startsWith('data:'))
    .map((l) => l.slice(5).trim())
    .filter(Boolean);
  assert.ok(dataLines.length > 0, `expected JSON or SSE payload, got: ${text}`);
  return JSON.parse(dataLines[dataLines.length - 1]);
}

async function callInvokeMcp(baseUrl, token, args, extraParams = {}) {
  const params = {
    name: 'invoke',
    arguments: args,
    _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {}, url: {} } },
      'io.modelcontextprotocol/clientInfo': { name: 'ws63-client', version: '1.0.0' }
    },
    ...extraParams
  };
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-method': 'tools/call',
      'mcp-name': 'invoke'
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params
    })
  });
  assert.equal(res.status, 200);
  const json = await parseMcpRpcResponse(res);
  return json.result ?? json;
}

async function claimGithubTrial(baseUrl, payload) {
  const res = await fetch(`${baseUrl}/internal/accounts/trial/github`, {
    method: 'POST',
    headers: internalHeaders(),
    body: JSON.stringify({
      github_id: payload.github_id,
      github_profile: payload.github_profile
    })
  });
  const data = await res.json();
  return { status: res.status, data };
}

async function createAnonymousAccount(baseUrl) {
  const res = await fetch(`${baseUrl}/internal/accounts/create`, {
    method: 'POST',
    headers: internalHeaders(),
    body: JSON.stringify({})
  });
  const data = await res.json();
  assert.equal(res.status, 200, JSON.stringify(data));
  return { status: res.status, data };
}

async function mintKey(baseUrl, accountId, bounds = {}) {
  const res = await fetch(`${baseUrl}/internal/accounts/${accountId}/keys`, {
    method: 'POST',
    headers: internalHeaders(),
    body: JSON.stringify(bounds)
  });
  assert.equal(res.status, 200);
  return res.json();
}

describe('WS6-3.1 Config parsing & Pre-WS6-3 SQLite migration', () => {
  test('loadConfig strictly parses STRIPE_LIVE_BILLING_ENABLED and TRIAL_DAILY_COGS_CAP_USD', () => {
    const defaults = loadConfig({ ROUTER_STATE_KEY: TEST_STATE_KEY });
    assert.equal(defaults.stripeLiveBillingEnabled, false);
    assert.equal(defaults.trialDailyCogsCapUsd, 25);
    assert.equal(defaults.trialDailyCogsCapMicros, 25_000_000);

    const enabled = loadConfig({
      ROUTER_STATE_KEY: TEST_STATE_KEY,
      STRIPE_LIVE_BILLING_ENABLED: 'true',
      TRIAL_DAILY_COGS_CAP_USD: '0'
    });
    assert.equal(enabled.stripeLiveBillingEnabled, true);
    assert.equal(enabled.trialDailyCogsCapUsd, 0);
    assert.equal(enabled.trialDailyCogsCapMicros, 0);

    const fifty = loadConfig({
      ROUTER_STATE_KEY: TEST_STATE_KEY,
      STRIPE_LIVE_BILLING_ENABLED: 'false',
      TRIAL_DAILY_COGS_CAP_USD: '50'
    });
    assert.equal(fifty.stripeLiveBillingEnabled, false);
    assert.equal(fifty.trialDailyCogsCapUsd, 50);
    assert.equal(fifty.trialDailyCogsCapMicros, 50_000_000);

    assert.throws(
      () => loadConfig({ ROUTER_STATE_KEY: TEST_STATE_KEY, STRIPE_LIVE_BILLING_ENABLED: 'yes' }),
      /STRIPE_LIVE_BILLING_ENABLED/
    );
    assert.throws(
      () => loadConfig({ ROUTER_STATE_KEY: TEST_STATE_KEY, TRIAL_DAILY_COGS_CAP_USD: '-1' }),
      /TRIAL_DAILY_COGS_CAP_USD/
    );
    assert.throws(
      () => loadConfig({ ROUTER_STATE_KEY: TEST_STATE_KEY, TRIAL_DAILY_COGS_CAP_USD: '50.01' }),
      /TRIAL_DAILY_COGS_CAP_USD/
    );
    assert.throws(
      () => loadConfig({ ROUTER_STATE_KEY: TEST_STATE_KEY, TRIAL_DAILY_COGS_CAP_USD: 'NaN' }),
      /TRIAL_DAILY_COGS_CAP_USD/
    );
  });

  test('openRouterDb idempotently migrates pre-WS6-3 accounts, billing_reservations, and pending_jobs tables', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'ws6-migrate-'));
    const dbPath = join(dir, 'router.db');

    // Create exact WS6-2 schema BEFORE WS6-3 columns/tables existed
    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE accounts (
        account_id TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        github_id TEXT,
        github_login TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE billing_reservations (
        ref_id TEXT PRIMARY KEY CHECK (length(trim(ref_id)) > 0),
        account_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending','committed','released','expired')),
        reserved_micros INTEGER NOT NULL CHECK (reserved_micros > 0),
        actual_micros INTEGER CHECK (actual_micros IS NULL OR (actual_micros >= 0 AND actual_micros <= reserved_micros)),
        paid_debited_micros INTEGER NOT NULL DEFAULT 0 CHECK (paid_debited_micros >= 0),
        trial_paid_debited_micros INTEGER NOT NULL DEFAULT 0 CHECK (trial_paid_debited_micros >= 0),
        trial_zero_cogs_debited_micros INTEGER NOT NULL DEFAULT 0 CHECK (trial_zero_cogs_debited_micros >= 0),
        allow_zero_cogs_trial INTEGER NOT NULL CHECK (allow_zero_cogs_trial IN (0, 1)),
        created_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        finalized_at_ms INTEGER,
        CHECK (paid_debited_micros + trial_paid_debited_micros + trial_zero_cogs_debited_micros = reserved_micros)
      );
      CREATE TABLE pending_jobs (
        nonce TEXT PRIMARY KEY,
        invoice TEXT NOT NULL,
        token TEXT NOT NULL,
        wrapped_url TEXT NOT NULL,
        http_method TEXT NOT NULL,
        body TEXT,
        candidates_considered INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        billing_mode TEXT,
        reserved_micros INTEGER,
        used_zero_cogs_trial INTEGER
      );
    `);
    legacy
      .prepare('INSERT INTO accounts (account_id, email, github_id, github_login, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?)')
      .run('acct_11111111111111111111111111111111', 'pre@example.com', 'gh-pre', 'preuser', 1000, 1000);
    legacy
      .prepare(
        `INSERT INTO billing_reservations
         (ref_id, account_id, status, reserved_micros, actual_micros, paid_debited_micros, trial_paid_debited_micros, trial_zero_cogs_debited_micros, allow_zero_cogs_trial, created_at_ms, expires_at_ms, finalized_at_ms)
         VALUES ('res-pre', 'acct_11111111111111111111111111111111', 'committed', 10000, 10000, 10000, 0, 0, 0, 1000, 5000, 2000)`
      )
      .run();
    legacy.close();

    const db1 = openRouterDb(dir);
    db1.close();
    // Re-open to verify idempotency
    const db = openRouterDb(dir);
    t.after(() => db.close());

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

    const resCols = new Set(db.prepare('PRAGMA table_info(billing_reservations)').all().map((c) => c.name));
    assert.ok(resCols.has('allow_paid_trial'));
    assert.ok(resCols.has('trial_paid_committed_micros'));

    const pjCols = new Set(db.prepare('PRAGMA table_info(pending_jobs)').all().map((c) => c.name));
    assert.ok(pjCols.has('used_paid_trial'));

    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
    assert.ok(tables.has('trial_grants'));
    assert.ok(tables.has('trial_paid_cogs_losses'));

    const tgCols = new Set(db.prepare('PRAGMA table_info(trial_grants)').all().map((c) => c.name));
    assert.ok(tgCols.has('dedup_hmac'));
    assert.ok(tgCols.has('beta_paid_micros'));
    assert.ok(tgCols.has('max_price_micros'));
    assert.ok(tgCols.has('excluded_host'));
    assert.equal(tgCols.has('github_id'), false);
    assert.equal(tgCols.has('card_fingerprint'), false);

    const indexes = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name));
    assert.ok(indexes.has('idx_trial_grants_method'));
    assert.ok(indexes.has('idx_billing_reservations_trial_paid_time'));
    assert.ok(indexes.has('idx_trial_paid_cogs_losses_time'));

    // Pre-existing row preserved with default allow_paid_trial = 1
    const preRes = db.prepare("SELECT allow_paid_trial FROM billing_reservations WHERE ref_id = 'res-pre'").get();
    assert.equal(preRes.allow_paid_trial, 1);

    // Unique dedup_hmac blocks duplicates while allowing NULL legacy migrated rows
    db.prepare(
      `INSERT INTO trial_grants (account_id, grant_method, dedup_hmac, paid_trial_micros, zero_cogs_trial_micros, ref_id, granted_at_ms)
       VALUES ('acct_a', 'github', ?, 250000, 750000, 'trial_grant:acct_a', 1000)`
    ).run('1'.repeat(64));
    assert.throws(() => {
      db.prepare(
        `INSERT INTO trial_grants (account_id, grant_method, dedup_hmac, paid_trial_micros, zero_cogs_trial_micros, ref_id, granted_at_ms)
         VALUES ('acct_b', 'github', ?, 250000, 750000, 'trial_grant:acct_b', 1001)`
      ).run('1'.repeat(64));
    }, /UNIQUE/i);

    db.prepare(
      `INSERT INTO trial_grants (account_id, grant_method, dedup_hmac, paid_trial_micros, zero_cogs_trial_micros, ref_id, granted_at_ms)
       VALUES ('acct_c', 'stripe_setup_intent', NULL, 250000, 750000, 'trial_grant:acct_c', 1002)`
    ).run();
    db.prepare(
      `INSERT INTO trial_grants (account_id, grant_method, dedup_hmac, paid_trial_micros, zero_cogs_trial_micros, ref_id, granted_at_ms)
       VALUES ('acct_d', 'stripe_setup_intent', NULL, 250000, 750000, 'trial_grant:acct_d', 1003)`
    ).run();
  });
});

describe('WS6-3.2 Ephemeral GitHub anti-Sybil eligibility, atomic split-bucket grant & concurrent claim race', () => {
  test('rejects <30d, zero-activity, missing/future created_at, and non-User GitHub accounts without writing DB rows; grants exact $0.25/$0.75 to eligible accounts', async (t) => {
    const r = await startRouter({}, { nowMs: () => BASE_NOW_MS });
    t.after(r.close);

    assert.equal(TRIAL_PAID_GRANT_MICROS, 250_000);
    assert.equal(TRIAL_ZERO_COGS_GRANT_MICROS, 750_000);
    assert.equal(TRIAL_PAID_MAX_PRICE_MICROS, 50_000);
    assert.equal(GITHUB_MIN_ACCOUNT_AGE_MS, 30 * 24 * 60 * 60 * 1000);

    // 1. Account < 30 days old -> 403 GITHUB_ACCOUNT_TOO_NEW, zero DB rows
    const young = await claimGithubTrial(r.baseUrl, {
      github_id: 'gh-young',
      github_profile: {
        created_at: NEW_GH_CREATED_ISO,
        public_repos: 5,
        public_gists: 0,
        has_public_events: true,
        type: 'User'
      }
    });
    assert.equal(young.status, 403);
    assert.equal(young.data.code, 'GITHUB_ACCOUNT_TOO_NEW');

    // 2. Zero activity (repos=0, gists=0, events=false) -> 403
    const empty = await claimGithubTrial(r.baseUrl, {
      github_id: 'gh-empty',
      github_profile: {
        created_at: OLD_GH_CREATED_ISO,
        public_repos: 0,
        public_gists: 0,
        has_public_events: false,
        type: 'User'
      }
    });
    assert.equal(empty.status, 403);

    // 3. Missing created_at -> 403
    const noDate = await claimGithubTrial(r.baseUrl, {
      github_id: 'gh-nodate',
      github_profile: {
        created_at: null,
        public_repos: 10,
        public_gists: 0,
        has_public_events: true,
        type: 'User'
      }
    });
    assert.equal(noDate.status, 403);

    // 4. Future created_at -> 403
    const future = await claimGithubTrial(r.baseUrl, {
      github_id: 'gh-future',
      github_profile: {
        created_at: FUTURE_GH_CREATED_ISO,
        public_repos: 10,
        public_gists: 0,
        has_public_events: true,
        type: 'User'
      }
    });
    assert.equal(future.status, 403);

    // 5. Non-User type (Organization) -> 403
    const org = await claimGithubTrial(r.baseUrl, {
      github_id: 'gh-org',
      github_profile: {
        created_at: OLD_GH_CREATED_ISO,
        public_repos: 10,
        public_gists: 0,
        has_public_events: true,
        type: 'Organization'
      }
    });
    assert.equal(org.status, 403);
    assert.equal(r.routerDb.prepare('SELECT COUNT(*) AS n FROM accounts').get().n, 0, 'ineligible claims must write zero DB rows');

    // 6. Eligible >=30d User with public_repos > 0 -> atomically creates zero-PII account + $0.25/$0.75 + 402a_ + initial key
    const eligRepos = await claimGithubTrial(r.baseUrl, {
      github_id: 'gh-elig-repos',
      github_profile: {
        created_at: OLD_GH_CREATED_ISO,
        public_repos: 2,
        public_gists: 0,
        has_public_events: false,
        type: 'User'
      }
    });
    assert.equal(eligRepos.status, 200);
    const acctId = eligRepos.data.account.account_id;
    assert.match(eligRepos.data.account_token, /^402a_/);
    assert.equal(eligRepos.data.balance.paid_micros, 0);
    assert.equal(eligRepos.data.balance.trial_paid_micros, 250_000);
    assert.equal(eligRepos.data.balance.trial_zero_cogs_micros, 750_000);
    assert.equal(eligRepos.data.balance.total_micros, 1_000_000);
    assertLedgerReconciled(r.routerDb, acctId);

    const ledgerRows = r.routerDb
      .prepare('SELECT kind, bucket, amount_micros, ref_id FROM billing_ledger_entries WHERE account_id = ? ORDER BY bucket ASC')
      .all(acctId);
    assert.equal(ledgerRows.length, 2);
    assert.deepEqual(ledgerRows, [
      { kind: 'trial_grant', bucket: 'paid_trial', amount_micros: 250_000, ref_id: `trial_grant:${acctId}` },
      { kind: 'trial_grant', bucket: 'zero_cogs_trial', amount_micros: 750_000, ref_id: `trial_grant:${acctId}` }
    ]);

    // 7. Eligible >=30d User with repos=0, gists=0, has_public_events=true -> granted!
    const eligEvents = await claimGithubTrial(r.baseUrl, {
      github_id: 'gh-elig-events',
      github_profile: {
        created_at: OLD_GH_CREATED_ISO,
        public_repos: 0,
        public_gists: 0,
        has_public_events: true,
        type: 'User'
      }
    });
    assert.equal(eligEvents.status, 200);
    assert.equal(eligEvents.data.balance.trial_paid_micros, 250_000);
    assert.equal(eligEvents.data.balance.trial_zero_cogs_micros, 750_000);
    assertLedgerReconciled(r.routerDb, eligEvents.data.account.account_id);

    // 8. Duplicate github_id is rejected via peppered dedup_hmac (409 TRIAL_ALREADY_CLAIMED_GITHUB) with zero new account rows
    const acctsBeforeDup = r.routerDb.prepare('SELECT COUNT(*) AS n FROM accounts').get().n;
    const dupGhClaim = await claimGithubTrial(r.baseUrl, {
      github_id: 'gh-elig-repos',
      github_profile: {
        created_at: OLD_GH_CREATED_ISO,
        public_repos: 5,
        public_gists: 0,
        has_public_events: true,
        type: 'User'
      }
    });
    assert.equal(dupGhClaim.status, 409);
    assert.equal(dupGhClaim.data.ok, false);
    assert.equal(dupGhClaim.data.code, 'TRIAL_ALREADY_CLAIMED_GITHUB');
    assert.equal(r.routerDb.prepare('SELECT COUNT(*) AS n FROM accounts').get().n, acctsBeforeDup);
  });

  test('concurrent ephemeral GitHub trial-claim race produces exactly one $1.00 grant with exact reconciliation', async (t) => {
    const r = await startRouter({}, { nowMs: () => BASE_NOW_MS });
    t.after(r.close);

    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        claimGithubTrial(r.baseUrl, {
          github_id: 'gh-race-1',
          github_profile: {
            created_at: OLD_GH_CREATED_ISO,
            public_repos: 3,
            public_gists: 0,
            has_public_events: true,
            type: 'User'
          }
        })
      )
    );
    const freshGrants = results.filter((x) => x.status === 200 && x.data.ok === true);
    const conflicts = results.filter((x) => x.status === 409 && x.data.code === 'TRIAL_ALREADY_CLAIMED_GITHUB');
    assert.equal(freshGrants.length, 1);
    assert.equal(conflicts.length, 7);

    const acctId = freshGrants[0].data.account.account_id;
    const bal = r.billingLedger.getBalance(acctId, { nowMs: BASE_NOW_MS });
    assert.equal(bal.trialPaidMicros, 250_000);
    assert.equal(bal.trialZeroCogsMicros, 750_000);
    assert.equal(bal.totalMicros, 1_000_000);
    assertLedgerReconciled(r.routerDb, acctId);
  });
});

describe('WS6-3.3 $0 Stripe SetupIntent security & peppered card_fingerprint dedup', () => {
  test('fails closed when STRIPE_LIVE_BILLING_ENABLED=false or sk_test_*, and enforces livemode, status, account_id, and peppered dedup_hmac when enabled', async (t) => {
    const setupIntents = new Map();
    const stripeStub = {
      setupIntents: {
        retrieve: async (id) => {
          const si = setupIntents.get(id);
          if (!si) throw new Error('No such setup_intent');
          return si;
        }
      }
    };

    // Case A: Live Stripe key without BOTH STRIPE_LIVE_BILLING_ENABLED=true AND FINTECH_COUNSEL_SIGNED_OFF=true
    // refuses to boot (WS6-4 fail-closed boot guard), and non-live mode rejects SetupIntent claims with 403.
    assert.throws(
      () => makeConfig({ STRIPE_LIVE_BILLING_ENABLED: 'false', STRIPE_SECRET_KEY: SYNTHETIC_LIVE_KEY }),
      /FINTECH_COUNSEL_SIGNED_OFF|STRIPE_LIVE_BILLING_ENABLED/i
    );
    assert.throws(
      () => makeConfig({ STRIPE_LIVE_BILLING_ENABLED: 'true', STRIPE_SECRET_KEY: SYNTHETIC_LIVE_KEY }),
      /FINTECH_COUNSEL_SIGNED_OFF/i
    );
    const rDisabled = await startRouter(
      { STRIPE_LIVE_BILLING_ENABLED: 'false', STRIPE_SECRET_KEY: SYNTHETIC_TEST_KEY },
      { nowMs: () => BASE_NOW_MS, trialStripeImpl: stripeStub }
    );
    t.after(rDisabled.close);

    const a1 = await createAnonymousAccount(rDisabled.baseUrl);
    const resDisabled = await fetch(`${rDisabled.baseUrl}/internal/accounts/${a1.data.account.account_id}/trial/claim`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ method: 'stripe_setup_intent', setup_intent_id: 'seti_live_1' })
    });
    assert.equal(resDisabled.status, 403);
    assert.equal((await resDisabled.json()).code, 'STRIPE_LIVE_BILLING_DISABLED');

    // Case B: STRIPE_LIVE_BILLING_ENABLED=true but sk_test_* -> rejected
    const rTestKey = await startRouter(
      { STRIPE_LIVE_BILLING_ENABLED: 'true', STRIPE_SECRET_KEY: SYNTHETIC_TEST_KEY },
      { nowMs: () => BASE_NOW_MS, trialStripeImpl: stripeStub }
    );
    t.after(rTestKey.close);

    const a2 = await createAnonymousAccount(rTestKey.baseUrl);
    const resTestKey = await fetch(`${rTestKey.baseUrl}/internal/accounts/${a2.data.account.account_id}/trial/claim`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ method: 'stripe_setup_intent', setup_intent_id: 'seti_live_1' })
    });
    assert.equal(resTestKey.status, 403);
    assert.equal((await resTestKey.json()).code, 'STRIPE_LIVE_BILLING_DISABLED');

    // Case C: Live enabled + counsel signed off + sk_live_*
    const rLive = await startRouter(
      {
        STRIPE_LIVE_BILLING_ENABLED: 'true',
        FINTECH_COUNSEL_SIGNED_OFF: 'true',
        STRIPE_SECRET_KEY: SYNTHETIC_LIVE_KEY
      },
      { nowMs: () => BASE_NOW_MS, trialStripeImpl: stripeStub }
    );
    t.after(rLive.close);

    const acct1 = (await createAnonymousAccount(rLive.baseUrl)).data.account.account_id;
    const acct2 = (await createAnonymousAccount(rLive.baseUrl)).data.account.account_id;

    // livemode: false rejected
    setupIntents.set('seti_testmode', {
      id: 'seti_testmode',
      livemode: false,
      status: 'succeeded',
      metadata: { account_id: acct1 },
      payment_method: { id: 'pm_1', type: 'card', card: { fingerprint: 'fp_shared_card' } }
    });
    const badLivemode = await fetch(`${rLive.baseUrl}/internal/accounts/${acct1}/trial/claim`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ method: 'stripe_setup_intent', setup_intent_id: 'seti_testmode' })
    });
    assert.equal(badLivemode.status, 403);
    assert.equal((await badLivemode.json()).code, 'STRIPE_TEST_MODE_REJECTED');

    // status !== 'succeeded' rejected
    setupIntents.set('seti_pending', {
      id: 'seti_pending',
      livemode: true,
      status: 'requires_payment_method',
      metadata: { account_id: acct1 },
      payment_method: { id: 'pm_1', type: 'card', card: { fingerprint: 'fp_shared_card' } }
    });
    const badStatus = await fetch(`${rLive.baseUrl}/internal/accounts/${acct1}/trial/claim`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ method: 'stripe_setup_intent', setup_intent_id: 'seti_pending' })
    });
    assert.equal(badStatus.status, 400);
    assert.equal((await badStatus.json()).code, 'SETUP_INTENT_NOT_SUCCEEDED');

    // Valid live succeeded SetupIntent grants $0.25 + $0.75
    setupIntents.set('seti_good_1', {
      id: 'seti_good_1',
      livemode: true,
      status: 'succeeded',
      metadata: { account_id: acct1 },
      payment_method: { id: 'pm_live_1', type: 'card', card: { fingerprint: 'fp_shared_card' } }
    });
    const goodRes = await fetch(`${rLive.baseUrl}/internal/accounts/${acct1}/trial/claim`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ method: 'stripe_setup_intent', setup_intent_id: 'seti_good_1' })
    });
    assert.equal(goodRes.status, 200);
    const goodJson = await goodRes.json();
    assert.equal(goodJson.ok, true);
    assert.equal(goodJson.granted, true);
    assert.equal(goodJson.balance.trial_paid_micros, 250_000);
    assert.equal(goodJson.balance.trial_zero_cogs_micros, 750_000);
    assertLedgerReconciled(rLive.routerDb, acct1);

    // Second account reusing same card.fingerprint is rejected (409 TRIAL_ALREADY_CLAIMED_CARD)
    setupIntents.set('seti_good_2', {
      id: 'seti_good_2',
      livemode: true,
      status: 'succeeded',
      metadata: { account_id: acct2 },
      payment_method: { id: 'pm_live_2', type: 'card', card: { fingerprint: 'fp_shared_card' } }
    });
    const dupCardRes = await fetch(`${rLive.baseUrl}/internal/accounts/${acct2}/trial/claim`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ method: 'stripe_setup_intent', setup_intent_id: 'seti_good_2' })
    });
    assert.equal(dupCardRes.status, 409);
    assert.equal((await dupCardRes.json()).code, 'TRIAL_ALREADY_CLAIMED_CARD');
    assert.equal(rLive.billingLedger.getBalance(acct2).totalMicros, 0);
  });
});

describe('WS6-3.4 Bucket routing, paid-trial allowlist, prepareJob filtering & paid coexistence', () => {
  test('static & firm-quote paid-trial policy rejects LLM/generative/uncurated/>$0.05 endpoints and allows curated <=$0.05', () => {
    assert.equal(
      isPaidTrialCandidateAllowed({
        url: 'https://exa.example.com/search',
        capabilities: ['web-search'],
        supplyTier: 'tier1_curated',
        resaleTier: 'open_x402'
      }).allowed,
      true
    );

    // Excluded endpoints
    const disallowed = [
      { url: 'https://perplexity.mpp.paywithlocus.com/perplexity/chat', capabilities: ['web-search'], supplyTier: 'tier1_curated' },
      { url: 'https://api.messari.io/ai/v2/chat/completions', capabilities: ['onchain-data'], supplyTier: 'tier1_curated' },
      { url: 'https://grok.mpp.paywithlocus.com/grok/x-search', capabilities: ['social-news', 'ai-inference'], supplyTier: 'tier1_curated' },
      { url: 'https://brave.mpp.paywithlocus.com/brave/answers', capabilities: ['web-search', 'fact-verification'], supplyTier: 'tier1_curated' },
      { url: 'https://parallelmpp.dev/api/responses', capabilities: ['web-search'], supplyTier: 'tier1_curated' },
      { url: 'https://blockrun.ai/api/v1/chat/completions', capabilities: ['ai-inference'], supplyTier: 'tier1_curated' },
      { url: 'https://openai.mpp.tempo.xyz/v1/images/generations', capabilities: ['media-gen'], supplyTier: 'tier1_curated' },
      { url: 'https://random-uncurated.example.com/search', capabilities: ['web-search'], supplyTier: 'tier2_open' }
    ];
    for (const c of disallowed) {
      assert.equal(isPaidTrialCandidateAllowed(c).allowed, false, `expected ${c.url} to be disallowed`);
    }

    // Firm price > $0.05 rejected even for curated allowlisted candidate
    const overCap = evaluatePaidTrialEndpoint({
      candidate: {
        url: 'https://exa.example.com/search',
        capabilities: ['web-search'],
        supplyTier: 'tier1_curated'
      },
      buyerPriceMicros: 50_001,
      cogsMicros: 48_000
    });
    assert.equal(overCap.allowed, false);
  });

  test('enforces strict disjoint trial buckets, TRIAL_ENDPOINT_NOT_ALLOWED (no waitlist), prepareJob skip, and paid+trial coexistence', async (t) => {
    let scenario = 'zero';
    const vendorRegistry = makeZeroCogsRegistry();

    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        if (scenario === 'zero') {
          return new Response(
            JSON.stringify({
              capability: 'web-search',
              routes: [
                {
                  id: 'svc-zero',
                  name: 'Zero Search',
                  url: 'https://public-zero.example/search',
                  protocol: 'x402',
                  rails: ['x402'],
                  health_status: 'healthy',
                  http_method: 'GET',
                  price_usd: 0.002,
                  resale_tier: 'zero_cogs_public',
                  wrapper_slug: 'zero-search-ws63',
                  capabilities: ['web-search']
                }
              ]
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (scenario === 'curated-ok') {
          return new Response(
            JSON.stringify({
              capability: 'web-search',
              routes: [
                {
                  id: 'svc-curated-ok',
                  name: 'Curated Search',
                  url: 'https://search-curated.example/v1/query',
                  protocol: 'x402',
                  rails: ['x402'],
                  health_status: 'healthy',
                  http_method: 'GET',
                  price_usd: 0.01,
                  supply_tier: 'tier1_curated',
                  resale_tier: 'open_x402',
                  capabilities: ['web-search']
                }
              ]
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (scenario === 'over-cap') {
          return new Response(
            JSON.stringify({
              capability: 'web-search',
              routes: [
                {
                  id: 'svc-over-cap',
                  name: 'Curated Expensive',
                  url: 'https://expensive-curated.example/v1/query',
                  protocol: 'x402',
                  rails: ['x402'],
                  health_status: 'healthy',
                  http_method: 'GET',
                  price_usd: 0.02, // stale low catalog price; firm quote is $0.08!
                  supply_tier: 'tier1_curated',
                  resale_tier: 'open_x402',
                  capabilities: ['web-search']
                }
              ]
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (scenario === 'llm-only') {
          return new Response(
            JSON.stringify({
              capability: 'web-search',
              routes: [
                {
                  id: 'svc-perplexity',
                  name: 'Perplexity Chat',
                  url: 'https://perplexity.mpp.paywithlocus.com/perplexity/chat',
                  protocol: 'x402',
                  rails: ['x402'],
                  health_status: 'healthy',
                  http_method: 'POST',
                  price_usd: 0.01,
                  supply_tier: 'tier1_curated',
                  resale_tier: 'open_x402',
                  capabilities: ['web-search']
                }
              ]
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (scenario === 'skip-to-eligible') {
          return new Response(
            JSON.stringify({
              capability: 'web-search',
              routes: [
                {
                  id: 'svc-perplexity-1',
                  name: 'Perplexity Chat',
                  url: 'https://perplexity.mpp.paywithlocus.com/perplexity/chat',
                  protocol: 'x402',
                  rails: ['x402'],
                  health_status: 'healthy',
                  http_method: 'POST',
                  price_usd: 0.01,
                  supply_tier: 'tier1_curated',
                  resale_tier: 'open_x402',
                  capabilities: ['web-search']
                },
                {
                  id: 'svc-curated-2',
                  name: 'Curated Search 2',
                  url: 'https://search-curated.example/v1/query',
                  protocol: 'x402',
                  rails: ['x402'],
                  health_status: 'healthy',
                  http_method: 'GET',
                  price_usd: 0.01,
                  supply_tier: 'tier1_curated',
                  resale_tier: 'open_x402',
                  capabilities: ['web-search']
                }
              ]
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
      }

      if (u.startsWith('https://public-zero.example/search')) {
        return new Response(JSON.stringify({ items: ['zero-ok'] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }

      const headers = new Headers(init.headers || {});
      const hasPayment = headers.has('payment-signature') || headers.has('x-payment');
      if (u.startsWith('https://search-curated.example/')) {
        if (!hasPayment) {
          return new Response('Payment Required', {
            status: 402,
            headers: { 'payment-required': makeX402ChallengeHeader(10_000) } // $0.01 COGS -> $0.0105 buyer <= $0.05
          });
        }
        return new Response(JSON.stringify({ result: 'curated-ok' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u.startsWith('https://expensive-curated.example/')) {
        if (!hasPayment) {
          return new Response('Payment Required', {
            status: 402,
            headers: { 'payment-required': makeX402ChallengeHeader(80_000) } // $0.08 > $0.05
          });
        }
        return new Response(JSON.stringify({ result: 'expensive-ok' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u.startsWith('https://perplexity.mpp.paywithlocus.com/')) {
        if (!hasPayment) {
          return new Response('Payment Required', {
            status: 402,
            headers: { 'payment-required': makeX402ChallengeHeader(10_000) }
          });
        }
        return new Response(JSON.stringify({ result: 'perplexity-ok' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      throw new Error(`unexpected fetch ${u}`);
    };

    const r = await startRouter(
      { ROUTER_ROUTE_ORDER: 'saas-reseller,direct-x402', ROUTER_SPREAD_BPS: '500' },
      {
        vendorRegistry,
        fetchImpl,
        registry: makeTestRegistry(),
        resolveDns: async () => [{ address: '93.184.216.34', family: 4 }],
        nowMs: () => BASE_NOW_MS
      }
    );
    t.after(r.close);

    // Eligible GitHub account gets $0.25 paid_trial + $0.75 zero_cogs_trial
    const login = await claimGithubTrial(r.baseUrl, {
      github_id: 'gh-bucket-routing',
      github_profile: { created_at: OLD_GH_CREATED_ISO, public_repos: 2, public_gists: 0, has_public_events: false, type: 'User' }
    });
    const acctId = login.data.account.account_id;
    const key = await mintKey(r.baseUrl, acctId);

    // 1. Track 1 zero_cogs_public debits ONLY trial_zero_cogs_micros ($0.002)
    scenario = 'zero';
    const resZero = await callInvokeMcp(r.baseUrl, key.token, {
      capability: 'web-search',
      max_price_usd: 0.05,
      params: { q: 'btc' }
    });
    assert.ok(!resZero.isError, JSON.stringify(resZero));
    let bal = r.billingLedger.getBalance(acctId, { nowMs: BASE_NOW_MS });
    assert.equal(bal.trialZeroCogsMicros, 748_000);
    assert.equal(bal.trialPaidMicros, 250_000);

    // 2. Curated <=$0.05 debits ONLY trial_paid_micros (10_500 micros)
    scenario = 'curated-ok';
    const resCurated = await callInvokeMcp(r.baseUrl, key.token, {
      capability: 'web-search',
      max_price_usd: 0.05,
      params: { q: 'btc' }
    });
    assert.ok(!resCurated.isError, JSON.stringify(resCurated));
    bal = r.billingLedger.getBalance(acctId, { nowMs: BASE_NOW_MS });
    assert.equal(bal.trialZeroCogsMicros, 748_000);
    assert.equal(bal.trialPaidMicros, 239_500);

    // 3. >$0.05 live firm quote -> TRIAL_ENDPOINT_NOT_ALLOWED
    scenario = 'over-cap';
    const resOver = await callInvokeMcp(r.baseUrl, key.token, {
      capability: 'web-search',
      max_price_usd: 0.5,
      params: { q: 'btc' }
    });
    assert.equal(resOver.isError, true);
    assert.match(resOver.content[0].text, /TRIAL_ENDPOINT_NOT_ALLOWED/);
    assert.equal(resOver._meta?.['io.402index/error']?.code, 'TRIAL_ENDPOINT_NOT_ALLOWED');

    // 4. Excluded LLM endpoint (perplexity-chat) -> TRIAL_ENDPOINT_NOT_ALLOWED
    scenario = 'llm-only';
    const resLlm = await callInvokeMcp(r.baseUrl, key.token, {
      capability: 'web-search',
      max_price_usd: 0.5,
      input: 'what is bitcoin'
    });
    assert.equal(resLlm.isError, true);
    assert.match(resLlm.content[0].text, /TRIAL_ENDPOINT_NOT_ALLOWED/);

    // 5. prepareJob skips disallowed candidate #1 (perplexity-chat) and succeeds on candidate #2 (curated <=$0.05)
    scenario = 'skip-to-eligible';
    const resSkip = await callInvokeMcp(r.baseUrl, key.token, {
      capability: 'web-search',
      max_price_usd: 0.05,
      params: { q: 'btc' }
    });
    assert.ok(!resSkip.isError, JSON.stringify(resSkip));
    bal = r.billingLedger.getBalance(acctId, { nowMs: BASE_NOW_MS });
    assert.equal(bal.trialPaidMicros, 229_000);

    // 6. Paid+trial coexistence: add $1.00 paid_micros; calling perplexity-chat debits ONLY paid_micros, NOT trial_paid_micros!
    r.billingLedger.creditAccount({
      accountId: acctId,
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 1_000_000,
      refId: 'pack-coexist-1'
    });
    scenario = 'llm-only';
    const resCoexist = await callInvokeMcp(r.baseUrl, key.token, {
      capability: 'web-search',
      max_price_usd: 0.5,
      input: 'what is bitcoin'
    });
    assert.ok(!resCoexist.isError, JSON.stringify(resCoexist));
    bal = r.billingLedger.getBalance(acctId, { nowMs: BASE_NOW_MS });
    assert.equal(bal.trialPaidMicros, 229_000, 'trial_paid_micros must remain untouched on disallowed LLM endpoint');
    assert.equal(bal.paidMicros, 1_000_000 - 10_500);
    assertLedgerReconciled(r.routerDb, acctId);
  });
});

describe('WS6-3.5 Failover guard for paid-trial calls (1-RT mandated & 2-RT consent retry)', () => {
  test('skips disallowed LLM and >$0.05 fallbacks and succeeds on allowlisted <=$0.05 fallback in both 1-RT and 2-RT flows', async (t) => {
    const probedUrls = [];
    const paidUrls = [];
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        return new Response(
          JSON.stringify({
            capability: 'web-search',
            routes: [
              {
                id: 'svc-primary-502',
                name: 'Primary Flaky',
                url: 'https://primary-flaky.example/v1/search',
                protocol: 'x402',
                rails: ['x402'],
                health_status: 'healthy',
                http_method: 'GET',
                price_usd: 0.03,
                supply_tier: 'tier1_curated',
                resale_tier: 'open_x402',
                capabilities: ['web-search'],
                fallbacks: [
                  {
                    id: 'svc-fb-llm',
                    name: 'Perplexity Fallback',
                    url: 'https://perplexity.mpp.paywithlocus.com/perplexity/chat',
                    protocol: 'x402',
                    rails: ['x402'],
                    health_status: 'healthy',
                    http_method: 'POST',
                    price_usd: 0.01,
                    supply_tier: 'tier1_curated',
                    resale_tier: 'open_x402',
                    capabilities: ['web-search']
                  },
                  {
                    id: 'svc-fb-expensive',
                    name: 'Expensive Fallback',
                    url: 'https://fb-expensive.example/v1/search',
                    protocol: 'x402',
                    rails: ['x402'],
                    health_status: 'healthy',
                    http_method: 'GET',
                    price_usd: 0.02,
                    supply_tier: 'tier1_curated',
                    resale_tier: 'open_x402',
                    capabilities: ['web-search']
                  },
                  {
                    id: 'svc-fb-good',
                    name: 'Good Curated Fallback',
                    url: 'https://fb-good.example/v1/search',
                    protocol: 'x402',
                    rails: ['x402'],
                    health_status: 'healthy',
                    http_method: 'GET',
                    price_usd: 0.02,
                    supply_tier: 'tier1_curated',
                    resale_tier: 'open_x402',
                    capabilities: ['web-search']
                  }
                ]
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      const headers = new Headers(init.headers || {});
      const hasPayment = headers.has('payment-signature') || headers.has('x-payment');
      if (!hasPayment) probedUrls.push(u);
      else paidUrls.push(u);

      if (u.startsWith('https://primary-flaky.example/')) {
        if (!hasPayment) {
          return new Response('Payment Required', {
            status: 402,
            headers: { 'payment-required': makeX402ChallengeHeader(30_000) } // $0.03 COGS -> $0.0315 buyer
          });
        }
        return new Response('Bad Gateway', { status: 502 });
      }
      if (u.startsWith('https://perplexity.mpp.paywithlocus.com/')) {
        throw new Error('disallowed LLM fallback must never be probed on paid-trial failover');
      }
      if (u.startsWith('https://fb-expensive.example/')) {
        if (!hasPayment) {
          return new Response('Payment Required', {
            status: 402,
            headers: { 'payment-required': makeX402ChallengeHeader(60_000) } // $0.06 > $0.05
          });
        }
        throw new Error('>$0.05 fallback must never be settled on paid-trial failover');
      }
      if (u.startsWith('https://fb-good.example/')) {
        if (!hasPayment) {
          return new Response('Payment Required', {
            status: 402,
            headers: { 'payment-required': makeX402ChallengeHeader(20_000) } // $0.02 COGS -> $0.021 buyer
          });
        }
        return new Response(JSON.stringify({ ok: true, from: 'fb-good' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      throw new Error(`unexpected URL ${u}`);
    };

    const r = await startRouter(
      { ROUTER_ROUTE_ORDER: 'direct-x402', ROUTER_SPREAD_BPS: '500', TRIAL_DAILY_COGS_CAP_USD: '25' },
      {
        fetchImpl,
        adapter: makeX402Adapter(),
        resolveDns: async () => [{ address: '93.184.216.34', family: 4 }],
        nowMs: () => BASE_NOW_MS
      }
    );
    t.after(r.close);

    // 1-RT direct-ledger flow
    const login1 = await claimGithubTrial(r.baseUrl, {
      github_id: 'gh-fo-1',
      github_profile: { created_at: OLD_GH_CREATED_ISO, public_repos: 1, public_gists: 0, has_public_events: false, type: 'User' }
    });
    const acct1 = login1.data.account.account_id;
    const key1 = await mintKey(r.baseUrl, acct1);

    const out1 = await callInvokeMcp(r.baseUrl, key1.token, {
      capability: 'web-search',
      max_price_usd: 0.1,
      params: { q: 'failover-1rt' }
    });
    assert.ok(!out1.isError, JSON.stringify(out1));
    assert.equal(out1.structuredContent.upstream, 'https://fb-good.example/v1/search');
    assert.ok(!probedUrls.some((u) => u.includes('perplexity')));
    assert.ok(!paidUrls.some((u) => u.includes('fb-expensive')));

    // Primary 502 loss must have been recorded in trial_paid_cogs_losses
    const losses = r.routerDb.prepare('SELECT cogs_micros FROM trial_paid_cogs_losses WHERE account_id = ?').all(acct1);
    assert.equal(losses.length, 1);
    assert.equal(losses[0].cogs_micros, 30_000);

    // Clear degraded state on primary so 2-RT test exercises the exact same failover chain
    r.routerDb.prepare('DELETE FROM degraded_candidates').run();

    // 2-RT consent-retried flow exercised via executeLegacyInvoke
    // (MCP Path 3 executes acct_* <vk>.<macaroon> cold calls 1-RT per Track 2C)
    const login2 = await claimGithubTrial(r.baseUrl, {
      github_id: 'gh-fo-2',
      github_profile: { created_at: OLD_GH_CREATED_ISO, public_repos: 1, public_gists: 0, has_public_events: false, type: 'User' }
    });
    const acct2 = login2.data.account.account_id;
    const key2 = await mintKey(r.baseUrl, acct2);

    const { authContext, resolveToken } = await import('../dist/auth.js');
    const { executeLegacyInvoke } = await import('../dist/tools/invoke.js');
    const { createGuards } = await import('../dist/guards.js');
    const { createLedger } = await import('../dist/ledger.js');
    const { createCredentials } = await import('../dist/credentials.js');
    const { buildRoutes } = await import('../dist/routes/index.js');
    const resolvedAuth2 = resolveToken(r.routerDb, `Bearer ${key2.token}`, {
      nowMs: BASE_NOW_MS,
      encryptionKeyHex: TEST_STATE_KEY
    });
    const legacyDeps2 = {
      config: r.config,
      routerDb: r.routerDb,
      spendCapStore: r.spendCapStore,
      billingLedger: r.billingLedger,
      stripePlans: r.stripePlans,
      guards: createGuards(r.routerDb, { maxSatsPerJob: r.config.maxSatsPerJob, maxTotalSats: r.config.maxTotalSats }),
      ledger: createLedger(r.routerDb, { receiptStore: r.receiptStore }),
      credentials: createCredentials(r.routerDb),
      billing: { authorize: async () => { throw new Error('unused'); }, capture: async () => ({ status: 'ok' }), void: async () => ({ status: 'ok' }) },
      registry: makeTestRegistry(),
      routes: buildRoutes(['direct-x402'], { fetchImpl, resolveDns: async () => [{ address: '93.184.216.34', family: 4 }], nowMs: () => BASE_NOW_MS }),
      fetchImpl,
      btcUsd: async () => 100_000,
      nowMs: () => BASE_NOW_MS,
      resolveDns: async () => [{ address: '93.184.216.34', family: 4 }]
    };

    const args2 = {
      capability: 'web-search',
      max_price_usd: 0.1,
      params: { q: 'failover-2rt' }
    };
    const coldRes = await authContext.run(resolvedAuth2, () =>
      executeLegacyInvoke(legacyDeps2, args2, { mcpReq: {} })
    );
    // Expect input_required with requestState
    const reqState = coldRes._meta?.['io.modelcontextprotocol/requestState'] ?? coldRes.requestState;
    assert.ok(typeof reqState === 'string' && reqState.length > 0, `expected requestState in 2-RT cold response: ${JSON.stringify(coldRes)}`);

    // Verify pending_jobs persisted used_paid_trial = 1
    const pj = r.routerDb.prepare('SELECT used_paid_trial FROM pending_jobs LIMIT 1').get();
    assert.equal(pj.used_paid_trial, 1);

    const retryRes = await authContext.run(resolvedAuth2, () =>
      executeLegacyInvoke(legacyDeps2, args2, {
        mcpReq: {
          requestState: () => reqState,
          inputResponses: {
            consent: { action: 'accept', content: { approve: true } }
          }
        }
      })
    );
    assert.ok(!retryRes.isError, JSON.stringify(retryRes));
    assert.equal(retryRes.structuredContent.upstream, 'https://fb-good.example/v1/search');
    assert.ok(!probedUrls.some((u) => u.includes('perplexity')));
    assert.ok(!paidUrls.some((u) => u.includes('fb-expensive')));
  });
});

describe('WS6-3.6 Global daily paid-COGS circuit breaker (TRIAL_DAILY_COGS_CAP_USD)', () => {
  test('enforces cap under concurrent calls, counts 502 losses to block failover overspend, keeps zero-COGS & paid working, resets at UTC midnight, and supports cap=0 kill switch', async (t) => {
    let clockMs = BASE_NOW_MS;
    let mode = 'normal';
    let fallbackSettledCount = 0;
    const vendorRegistry = makeZeroCogsRegistry();

    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        if (mode === 'zero') {
          return new Response(
            JSON.stringify({
              capability: 'web-search',
              routes: [
                {
                  id: 'svc-zero-cap',
                  name: 'Zero Search',
                  url: 'https://public-zero.example/search',
                  protocol: 'x402',
                  rails: ['x402'],
                  health_status: 'healthy',
                  http_method: 'GET',
                  price_usd: 0.002,
                  resale_tier: 'zero_cogs_public',
                  wrapper_slug: 'zero-search-ws63',
                  capabilities: ['web-search']
                }
              ]
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (mode === 'failover-502') {
          return new Response(
            JSON.stringify({
              capability: 'web-search',
              routes: [
                {
                  id: 'svc-cap-primary',
                  name: 'Primary 502',
                  url: 'https://cap-primary.example/v1/search',
                  protocol: 'x402',
                  rails: ['x402'],
                  health_status: 'healthy',
                  http_method: 'GET',
                  price_usd: 0.03,
                  supply_tier: 'tier1_curated',
                  resale_tier: 'open_x402',
                  capabilities: ['web-search'],
                  fallbacks: [
                    {
                      id: 'svc-cap-fb',
                      name: 'Fallback OK',
                      url: 'https://cap-fallback.example/v1/search',
                      protocol: 'x402',
                      rails: ['x402'],
                      health_status: 'healthy',
                      http_method: 'GET',
                      price_usd: 0.02,
                      supply_tier: 'tier1_curated',
                      resale_tier: 'open_x402',
                      capabilities: ['web-search']
                    }
                  ]
                }
              ]
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            capability: 'web-search',
            routes: [
              {
                id: 'svc-cap-normal',
                name: 'Curated $0.03',
                url: 'https://cap-normal.example/v1/search',
                protocol: 'x402',
                rails: ['x402'],
                health_status: 'healthy',
                http_method: 'GET',
                price_usd: 0.03,
                supply_tier: 'tier1_curated',
                resale_tier: 'open_x402',
                capabilities: ['web-search']
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (u.startsWith('https://public-zero.example/search')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      const headers = new Headers(init.headers || {});
      const hasPayment = headers.has('payment-signature') || headers.has('x-payment');
      if (u.startsWith('https://cap-normal.example/')) {
        if (!hasPayment) {
          return new Response('Payment Required', {
            status: 402,
            headers: { 'payment-required': makeX402ChallengeHeader(30_000) } // $0.03 COGS -> $0.0315 buyer
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.startsWith('https://cap-primary.example/')) {
        if (!hasPayment) {
          return new Response('Payment Required', {
            status: 402,
            headers: { 'payment-required': makeX402ChallengeHeader(30_000) }
          });
        }
        return new Response('Bad Gateway', { status: 502 });
      }
      if (u.startsWith('https://cap-fallback.example/')) {
        if (!hasPayment) {
          return new Response('Payment Required', {
            status: 402,
            headers: { 'payment-required': makeX402ChallengeHeader(20_000) }
          });
        }
        fallbackSettledCount += 1;
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`unexpected URL ${u}`);
    };

    const r = await startRouter(
      {
        ROUTER_ROUTE_ORDER: 'saas-reseller,direct-x402',
        ROUTER_SPREAD_BPS: '500',
        TRIAL_DAILY_COGS_CAP_USD: '0.05' // $0.05 cap -> only 1 x $0.0315 paid-trial call fits per UTC day
      },
      {
        vendorRegistry,
        fetchImpl,
        registry: makeTestRegistry(),
        resolveDns: async () => [{ address: '93.184.216.34', family: 4 }],
        nowMs: () => clockMs
      }
    );
    t.after(r.close);

    // Create 3 eligible GitHub trial accounts
    const accounts = [];
    for (let i = 0; i < 3; i++) {
      const login = await claimGithubTrial(r.baseUrl, {
        github_id: `gh-cap-${i}`,
        github_profile: { created_at: OLD_GH_CREATED_ISO, public_repos: 2, public_gists: 0, has_public_events: false, type: 'User' }
      });
      const acctId = login.data.account.account_id;
      const key = await mintKey(r.baseUrl, acctId);
      accounts.push({ acctId, token: key.token });
    }

    // 1. Concurrent paid-trial invokes hitting $0.05 cap -> exactly 1 succeeds, 2 halt with TRIAL_DAILY_COGS_CAP_REACHED
    mode = 'normal';
    const concurrentResults = await Promise.all(
      accounts.map((a, idx) =>
        callInvokeMcp(r.baseUrl, a.token, {
          capability: 'web-search',
          max_price_usd: 0.05,
          params: { q: `race-${idx}` }
        })
      )
    );
    const successes = concurrentResults.filter((res) => !res.isError);
    const capErrors = concurrentResults.filter(
      (res) => res.isError && res._meta?.['io.402index/error']?.code === 'TRIAL_DAILY_COGS_CAP_REACHED'
    );
    assert.equal(successes.length, 1);
    assert.equal(capErrors.length, 2);

    // 2. Track 1 zero-COGS call still succeeds while daily paid-COGS cap is tripped!
    mode = 'zero';
    const zeroWhileCapped = await callInvokeMcp(r.baseUrl, accounts[1].token, {
      capability: 'web-search',
      max_price_usd: 0.05,
      params: { q: 'zero-still-works' }
    });
    assert.ok(!zeroWhileCapped.isError, JSON.stringify(zeroWhileCapped));

    // 3. Paid_micros account call still succeeds while daily paid-COGS cap is tripped!
    r.billingLedger.creditAccount({
      accountId: accounts[2].acctId,
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 500_000,
      refId: 'paid-while-capped'
    });
    mode = 'normal';
    const paidWhileCapped = await callInvokeMcp(r.baseUrl, accounts[2].token, {
      capability: 'web-search',
      max_price_usd: 0.05,
      params: { q: 'paid-still-works' }
    });
    assert.ok(!paidWhileCapped.isError, JSON.stringify(paidWhileCapped));
    assert.equal(r.billingLedger.getBalance(accounts[2].acctId, { nowMs: clockMs }).paidMicros, 500_000 - 31_500);

    // 4. Advance clock past UTC midnight -> cap resets!
    clockMs = Date.UTC(2026, 5, 16, 0, 5, 0);
    // Settled-but-undelivered 502 hop counts toward daily cap and prevents failover overspend!
    // Primary reserves 31_500 + fails with 30_000 COGS loss -> used = 61_500 > 50_000 cap -> fallback MUST NOT settle!
    mode = 'failover-502';
    const fail502Res = await callInvokeMcp(r.baseUrl, accounts[0].token, {
      capability: 'web-search',
      max_price_usd: 0.05,
      params: { q: 'loss-blocks-failover' }
    });
    assert.equal(fail502Res.isError, true);
    assert.equal(fallbackSettledCount, 0, 'fallback hop must NOT settle once primary loss trips daily COGS cap');

    // 5. TRIAL_DAILY_COGS_CAP_USD=0 halts all paid-trial draws immediately
    const rZeroCap = await startRouter(
      { ROUTER_ROUTE_ORDER: 'direct-x402', TRIAL_DAILY_COGS_CAP_USD: '0' },
      {
        fetchImpl,
        adapter: makeX402Adapter(),
        resolveDns: async () => [{ address: '93.184.216.34', family: 4 }],
        nowMs: () => BASE_NOW_MS
      }
    );
    t.after(rZeroCap.close);
    const zLogin = await claimGithubTrial(rZeroCap.baseUrl, {
      github_id: 'gh-kill-switch',
      github_profile: { created_at: OLD_GH_CREATED_ISO, public_repos: 2, public_gists: 0, has_public_events: false, type: 'User' }
    });
    const zKey = await mintKey(rZeroCap.baseUrl, zLogin.data.account.account_id);
    mode = 'normal';
    const zRes = await callInvokeMcp(rZeroCap.baseUrl, zKey.token, {
      capability: 'web-search',
      max_price_usd: 0.05,
      params: { q: 'kill' }
    });
    assert.equal(zRes.isError, true);
    assert.equal(zRes._meta?.['io.402index/error']?.code, 'TRIAL_DAILY_COGS_CAP_REACHED');
  });
});

describe('WS6-3.7 Strict trial bucket exhaustion & waitlist retirement', () => {
  test('returns INSUFFICIENT_BALANCE on trial exhaustion, preserves bucket disjointness, and retires /waitlist (404)', async (t) => {
    const vendorRegistry = makeZeroCogsRegistry();
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        return new Response(
          JSON.stringify({
            capability: 'web-search',
            routes: [
              {
                id: 'svc-curated-wl',
                name: 'Curated $0.04',
                url: 'https://curated-wl.example/v1/search',
                protocol: 'x402',
                rails: ['x402'],
                health_status: 'healthy',
                http_method: 'GET',
                price_usd: 0.04,
                supply_tier: 'tier1_curated',
                resale_tier: 'open_x402',
                capabilities: ['web-search']
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      const headers = new Headers(init.headers || {});
      if (!headers.has('payment-signature') && !headers.has('x-payment')) {
        return new Response('Payment Required', {
          status: 402,
          headers: { 'payment-required': makeX402ChallengeHeader(40_000) } // $0.04 COGS -> $0.042 buyer
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const r = await startRouter(
      { ROUTER_ROUTE_ORDER: 'direct-x402', ROUTER_SPREAD_BPS: '500', STRIPE_LIVE_BILLING_ENABLED: 'false' },
      {
        vendorRegistry,
        fetchImpl,
        registry: makeTestRegistry(),
        resolveDns: async () => [{ address: '93.184.216.34', family: 4 }],
        nowMs: () => BASE_NOW_MS
      }
    );
    t.after(r.close);

    // 1. Granted trial account exhausts paid_trial bucket -> INSUFFICIENT_BALANCE (waitlist retired)
    const trialLogin = await claimGithubTrial(r.baseUrl, {
      github_id: 'gh-wl-trial',
      github_profile: { created_at: OLD_GH_CREATED_ISO, public_repos: 2, public_gists: 0, has_public_events: false, type: 'User' }
    });
    const trialAcct = trialLogin.data.account.account_id;
    const trialKey = await mintKey(r.baseUrl, trialAcct);

    // Drain paid_trial down to 10_000 micros (< 42_000 needed) via reserve+commit
    r.billingLedger.reserveFunds({
      accountId: trialAcct,
      amountMicros: 240_000,
      refId: 'drain-trial-paid',
      allowZeroCogsTrial: false,
      allowPaidTrial: true,
      ttlMs: 60_000,
      nowMs: BASE_NOW_MS
    });
    r.billingLedger.commitReservation({ refId: 'drain-trial-paid', actualMicros: 240_000, nowMs: BASE_NOW_MS + 1 });

    const exhaustRes = await callInvokeMcp(r.baseUrl, trialKey.token, {
      capability: 'web-search',
      max_price_usd: 0.05,
      params: { q: 'exhaust' }
    });
    assert.equal(exhaustRes.isError, true);
    assert.match(exhaustRes.content[0].text, /INSUFFICIENT_BALANCE/);

    // 2. Strict disjointness: exhausting zero_cogs_trial must NOT debit paid_trial
    const zeroOnlyLogin = await claimGithubTrial(r.baseUrl, {
      github_id: 'gh-wl-zero',
      github_profile: { created_at: OLD_GH_CREATED_ISO, public_repos: 2, public_gists: 0, has_public_events: false, type: 'User' }
    });
    const zeroOnlyAcct = zeroOnlyLogin.data.account.account_id;
    r.billingLedger.reserveFunds({
      accountId: zeroOnlyAcct,
      amountMicros: 750_000,
      refId: 'drain-zero-cogs',
      allowZeroCogsTrial: true,
      allowPaidTrial: false,
      ttlMs: 60_000,
      nowMs: BASE_NOW_MS
    });
    r.billingLedger.commitReservation({ refId: 'drain-zero-cogs', actualMicros: 750_000, nowMs: BASE_NOW_MS + 1 });
    assert.throws(
      () =>
        r.billingLedger.reserveFunds({
          accountId: zeroOnlyAcct,
          amountMicros: 2_000,
          refId: 'zero-must-not-debit-paid-trial',
          allowZeroCogsTrial: true,
          allowPaidTrial: false,
          ttlMs: 60_000,
          nowMs: BASE_NOW_MS + 2
        }),
      (err) => err instanceof LedgerError && err.code === 'INSUFFICIENT_BALANCE'
    );
    assert.equal(r.billingLedger.getBalance(zeroOnlyAcct, { nowMs: BASE_NOW_MS + 2 }).trialPaidMicros, 250_000);

    // 3. Retired POST /internal/accounts/:id/waitlist returns 404
    const wlRetired = await fetch(`${r.baseUrl}/internal/accounts/${trialAcct}/waitlist`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({})
    });
    assert.equal(wlRetired.status, 404);

    // 4. Dashboard includes stripe_live_billing_enabled = false and trial summary with zero PII fields
    const dashRes = await fetch(`${r.baseUrl}/internal/accounts/${trialAcct}`, {
      headers: internalHeaders()
    });
    assert.equal(dashRes.status, 200);
    const dashJson = await dashRes.json();
    assert.equal(dashJson.stripe_live_billing_enabled, false);
    assert.equal(dashJson.account.email, undefined);
    assert.equal(dashJson.account.github_id, undefined);
    assert.equal(dashJson.trial.granted, true);
    assert.equal(dashJson.trial.grant_method, 'github');
  });
});
