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
import { createBillingLedger, LedgerError } from '../dist/billing/ledger.js';
import { sanitizeBackupText, secretEnvFromConfig } from '../dist/backup.js';
import { executeDirectLedgerCall } from '../dist/tools/invoke.js';
import { createDirectL402Route } from '../dist/routes/direct-l402.js';
import { createDirectX402Route } from '../dist/routes/direct-x402.js';
import { createDirectMppRoute } from '../dist/routes/direct-mpp.js';
import { createL402SpaceRoute } from '../dist/routes/l402space.js';
import { createAdapterRegistry } from '../dist/settlement/index.js';
import { createGuards } from '../dist/guards.js';
import { createLedger } from '../dist/ledger.js';
import { createCredentials } from '../dist/credentials.js';
import { createDefaultZeroCogsRegistry } from '../dist/vendors/zero-cogs/index.js';
import { createSaasResellerRoute } from '../dist/routes/saas-reseller.js';
import { issueVerificationKey } from '../dist/auth.js';
import { mintBetaInvites } from '../../scripts/ops/mint-beta-invites.mjs';

const TEST_STATE_KEY = '44'.repeat(32);
const TEST_INTERNAL_SECRET = 'test-router-internal-secret-2fb';
const TEST_ADMIN_SECRET = 'test-router-admin-secret-2fb';
const TEST_PEPPER = 'test-trial-dedup-pepper-value-2fb';
const BASE_NOW_MS = Date.UTC(2026, 7, 1, 12, 0, 0);
const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];

function makeConfig(overrides = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'track2f-b-'));
  return loadConfig({
    ROUTER_DATA_DIR: dataDir,
    ROUTER_STATE_KEY: TEST_STATE_KEY,
    ROUTER_INTERNAL_SECRET: TEST_INTERNAL_SECRET,
    ROUTER_ADMIN_SECRET: TEST_ADMIN_SECRET,
    TRIAL_DEDUP_PEPPER: TEST_PEPPER,
    SETTLEMENT_ADAPTER: 'mock',
    ROUTER_AUTH_MODE: 'required',
    ROUTER_LEGACY_MODE: 'stateless',
    ROUTER_ROUTE_ORDER: 'saas-reseller,direct-x402,direct-mpp,direct-l402,l402space',
    ...overrides
  });
}

async function startRouter(configOverrides = {}, appOverrides = {}) {
  const config = makeConfig(configOverrides);
  const instance = createRouterApp(config, {
    btcUsd: async () => 100_000,
    resolveDns: PUBLIC_DNS,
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

function internalHeaders(secret = TEST_INTERNAL_SECRET) {
  return {
    Authorization: `Bearer ${secret}`,
    'Content-Type': 'application/json'
  };
}

function makeFakeX402Header(amountMicros) {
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

function makeFakeMppHeader(amountMicros) {
  const reqB64 = Buffer.from(
    JSON.stringify({
      amount: String(amountMicros),
      currency: '0x20C000000000000000000000b9537d11c60E8b50',
      recipient: '0x2222222222222222222222222222222222222222',
      methodDetails: { chainId: 4217 }
    }),
    'utf8'
  ).toString('base64url');
  return `Payment id="mpp-beta-1", realm="api.example.com", method="tempo", intent="charge", request="${reqB64}"`;
}

function makeMultiRailRegistry() {
  const registry = createAdapterRegistry();
  const paidCalls = [];
  registry.register({
    name: 'mock-l402',
    minSats: 1,
    rails: ['l402'],
    networks: ['lightning'],
    movesRealFunds: true,
    canSettle: (req) => req.rail === 'l402',
    payInvoice: async (inv) => {
      paidCalls.push({ rail: 'l402', inv });
      return { proof: 'aa'.repeat(32), proofKind: 'preimage', paidSats: 100, feeSats: 0, adapter: 'mock-l402' };
    },
    pay: async (req) => {
      paidCalls.push({ rail: 'l402', req });
      return {
        proof: 'aa'.repeat(32),
        proofKind: 'preimage',
        paidSats: req.amountSats ?? 100,
        feeSats: 0,
        adapter: 'mock-l402'
      };
    }
  });
  registry.register({
    name: 'mock-x402',
    minSats: 0,
    rails: ['x402'],
    networks: ['eip155:8453'],
    movesRealFunds: true,
    canSettle: (req) => req.rail === 'x402',
    payInvoice: async () => {
      throw new Error('not l402');
    },
    pay: async (req) => {
      paidCalls.push({ rail: 'x402', req });
      return {
        proof: 'x402-sig-proof',
        proofKind: 'signature',
        paidSats: 0,
        feeSats: 0,
        adapter: 'mock-x402',
        txHash: '0x' + 'bb'.repeat(32)
      };
    }
  });
  registry.register({
    name: 'mock-mpp',
    minSats: 0,
    rails: ['mpp'],
    networks: ['tempo:4217'],
    movesRealFunds: true,
    canSettle: (req) => req.rail === 'mpp',
    payInvoice: async () => {
      throw new Error('not l402');
    },
    pay: async (req) => {
      paidCalls.push({ rail: 'mpp', req });
      return {
        proof: 'Payment mpp-proof',
        proofKind: 'signature',
        paidSats: 0,
        feeSats: 0,
        adapter: 'mock-mpp',
        txHash: '0x' + 'cc'.repeat(32)
      };
    }
  });
  registry.register({
    name: 'reseller-noop',
    minSats: 0,
    rails: ['reseller'],
    networks: ['*'],
    movesRealFunds: false,
    canSettle: (req) => req.rail === 'reseller',
    payInvoice: async () => {
      throw new Error('not l402');
    },
    pay: async (req) => {
      paidCalls.push({ rail: 'reseller', req });
      return { proof: 'reseller', proofKind: 'reseller', paidSats: 0, feeSats: 0, adapter: 'reseller-noop' };
    }
  });
  return { registry, paidCalls };
}

describe('Track 2F-B.1: Config, redaction, schema migration & beta_paid_micros ledger bucket', () => {
  test('config parses BETA_MAX_REDEMPTIONS (default 50, range 1..10000) and boots in production with TRIAL_DEDUP_PEPPER unset', async (t) => {
    const defCfg = makeConfig({ NODE_ENV: 'production', TRIAL_DEDUP_PEPPER: '' });
    assert.equal(defCfg.betaMaxRedemptions, 50);

    const customCfg = makeConfig({ BETA_MAX_REDEMPTIONS: '125' });
    assert.equal(customCfg.betaMaxRedemptions, 125);

    for (const bad of ['0', '-5', '10001', 'abc', '12.5']) {
      assert.throws(() => makeConfig({ BETA_MAX_REDEMPTIONS: bad }), /BETA_MAX_REDEMPTIONS/);
    }

    // Production boot with unset TRIAL_DEDUP_PEPPER succeeds, and beta claim endpoints fail closed 503
    const router = await startRouter({ NODE_ENV: 'production', ROUTER_ACCESS_LOG: 'false', TRIAL_DEDUP_PEPPER: '' });
    t.after(() => router.close());

    const pubRes = await fetch(`${router.baseUrl}/v1/beta/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'beta_abcdefghijklmnop123456' })
    });
    assert.equal(pubRes.status, 503);

    const intInviteRes = await fetch(`${router.baseUrl}/internal/beta/redeem`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ code: 'beta_abcdefghijklmnop123456' })
    });
    assert.equal(intInviteRes.status, 503);

    const intDomainRes = await fetch(`${router.baseUrl}/internal/beta/redeem-domain`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ domain: 'provider.example' })
    });
    assert.equal(intDomainRes.status, 503);
  });

  test('sanitizeBackupText redacts beta_* invite codes alongside 402a_*, vk_*, and TRIAL_DEDUP_PEPPER', () => {
    const cfg = makeConfig();
    const raw = `failed invite=beta_AbCdEf123456_-xyz token=402a_SecretAccountToken_99 pepper=${TEST_PEPPER}`;
    const cleaned = sanitizeBackupText(raw, secretEnvFromConfig(cfg));
    assert.ok(!cleaned.includes('beta_AbCdEf123456_-xyz'));
    assert.ok(!cleaned.includes('402a_SecretAccountToken_99'));
    assert.ok(!cleaned.includes(TEST_PEPPER));
  });

  test('idempotent transactional migration adds beta_paid_micros, rebuilds billing_ledger_entries & billing_reservations, preserves indexes, and updates pending_jobs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'track2f-b-mig-'));
    const legacy = new Database(join(dir, 'router.db'));
    legacy.exec(`
      CREATE TABLE account_balances (
        account_id TEXT PRIMARY KEY,
        paid_micros INTEGER NOT NULL DEFAULT 0 CHECK (paid_micros >= 0),
        trial_paid_micros INTEGER NOT NULL DEFAULT 0 CHECK (trial_paid_micros >= 0),
        trial_zero_cogs_micros INTEGER NOT NULL DEFAULT 0 CHECK (trial_zero_cogs_micros >= 0),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO account_balances (account_id, paid_micros, trial_paid_micros, trial_zero_cogs_micros)
        VALUES ('acct_legacy', 500000, 100000, 200000);

      CREATE TABLE billing_ledger_entries (
        entry_id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('trial_grant','plan_allowance','credit_pack','x402_topup','reserve','commit','release','overage_meter')),
        bucket TEXT NOT NULL CHECK (bucket IN ('paid','zero_cogs_trial','paid_trial')),
        amount_micros INTEGER NOT NULL,
        ref_id TEXT NOT NULL CHECK (length(trim(ref_id)) > 0),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        created_at_ms INTEGER
      );
      CREATE UNIQUE INDEX idx_billing_ledger_ref_kind_bucket ON billing_ledger_entries (ref_id, kind, bucket);
      CREATE INDEX idx_billing_ledger_account_time ON billing_ledger_entries (account_id, created_at, entry_id);
      CREATE INDEX idx_billing_ledger_ref ON billing_ledger_entries (ref_id);
      CREATE INDEX idx_billing_ledger_account_kind_time_ms ON billing_ledger_entries (account_id, kind, created_at_ms);
      INSERT INTO billing_ledger_entries (account_id, kind, bucket, amount_micros, ref_id, created_at_ms)
        VALUES ('acct_legacy', 'credit_pack', 'paid', 500000, 'legacy-ref-1', 1700000000000);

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
        allow_paid_trial INTEGER NOT NULL DEFAULT 1 CHECK (allow_paid_trial IN (0, 1)),
        trial_paid_committed_micros INTEGER,
        created_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        finalized_at_ms INTEGER,
        CHECK (paid_debited_micros + trial_paid_debited_micros + trial_zero_cogs_debited_micros = reserved_micros)
      );
      CREATE INDEX idx_billing_reservations_status_expires ON billing_reservations (status, expires_at_ms);
      CREATE INDEX idx_billing_reservations_account_status ON billing_reservations (account_id, status, expires_at_ms);
      CREATE INDEX idx_billing_reservations_trial_paid_time ON billing_reservations (status, created_at_ms, finalized_at_ms) WHERE trial_paid_debited_micros > 0;
      INSERT INTO billing_reservations (ref_id, account_id, status, reserved_micros, actual_micros, paid_debited_micros, trial_paid_debited_micros, trial_zero_cogs_debited_micros, allow_zero_cogs_trial, allow_paid_trial, trial_paid_committed_micros, created_at_ms, expires_at_ms, finalized_at_ms)
        VALUES ('res-legacy-1', 'acct_legacy', 'committed', 50000, 50000, 50000, 0, 0, 0, 0, 0, 1700000000000, 1700000300000, 1700000005000);
    `);
    legacy.close();

    // First migration
    const db1 = openRouterDb(dir);
    // Verify legacy rows preserved
    const bal = db1.prepare('SELECT * FROM account_balances WHERE account_id = ?').get('acct_legacy');
    assert.equal(bal.paid_micros, 500000);
    assert.equal(bal.beta_paid_micros, 0);

    const entry = db1.prepare('SELECT * FROM billing_ledger_entries WHERE ref_id = ?').get('legacy-ref-1');
    assert.equal(entry.amount_micros, 500000);

    const resRow = db1.prepare('SELECT * FROM billing_reservations WHERE ref_id = ?').get('res-legacy-1');
    assert.equal(resRow.beta_paid_debited_micros, 0);

    // Verify all 4 billing_ledger_entries indexes exist
    const bleIndexes = db1
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'billing_ledger_entries'")
      .all()
      .map((r) => r.name);
    for (const idx of [
      'idx_billing_ledger_ref_kind_bucket',
      'idx_billing_ledger_account_time',
      'idx_billing_ledger_ref',
      'idx_billing_ledger_account_kind_time_ms'
    ]) {
      assert.ok(bleIndexes.includes(idx), `missing index ${idx}`);
    }

    // Verify updated partial index on billing_reservations includes beta_paid_debited_micros > 0
    const brIdx = db1
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_billing_reservations_trial_paid_time'")
      .get();
    assert.ok(brIdx?.sql?.includes('beta_paid_debited_micros > 0'));

    // Verify pending_jobs has used_beta_paid
    const pjCols = db1.prepare('PRAGMA table_info(pending_jobs)').all().map((c) => c.name);
    assert.ok(pjCols.includes('used_beta_paid'));

    // Verify beta_grant / beta_paid inserts work
    const ledger = createBillingLedger(db1, { trialDailyCogsCapMicros: 25_000_000 });
    ledger.creditAccount({
      accountId: 'acct_legacy',
      kind: 'beta_grant',
      bucket: 'beta_paid',
      amountMicros: 5_000_000,
      refId: 'beta-grant-1',
      nowMs: BASE_NOW_MS
    });
    db1.close();

    // Second openRouterDb call is completely idempotent
    const db2 = openRouterDb(dir);
    const bal2 = db2.prepare('SELECT * FROM account_balances WHERE account_id = ?').get('acct_legacy');
    assert.equal(bal2.beta_paid_micros, 5_000_000);
    db2.close();
  });

  test('BillingLedger debits zero_cogs_trial -> paid_trial -> beta_paid -> paid, refunds in reverse, and enforces TRIAL_DAILY_COGS_CAP_USD across trial_paid + beta_paid', () => {
    const dir = mkdtempSync(join(tmpdir(), 'track2f-b-ledger-'));
    const db = openRouterDb(dir);
    const capMicros = 300_000; // $0.30/day cap
    const ledger = createBillingLedger(db, { trialDailyCogsCapMicros: capMicros });

    ledger.creditAccount({ accountId: 'acct_1', kind: 'trial_grant', bucket: 'zero_cogs_trial', amountMicros: 10_000, refId: 'c1', nowMs: BASE_NOW_MS });
    ledger.creditAccount({ accountId: 'acct_1', kind: 'trial_grant', bucket: 'paid_trial', amountMicros: 20_000, refId: 'c2', nowMs: BASE_NOW_MS });
    ledger.creditAccount({ accountId: 'acct_1', kind: 'beta_grant', bucket: 'beta_paid', amountMicros: 100_000, refId: 'c3', nowMs: BASE_NOW_MS });
    ledger.creditAccount({ accountId: 'acct_1', kind: 'credit_pack', bucket: 'paid', amountMicros: 50_000, refId: 'c4', nowMs: BASE_NOW_MS });

    // Reserve 160_000 across all 4 buckets: 10k zero + 20k paid_trial + 100k beta_paid + 30k paid
    const res1 = ledger.reserveFunds({
      accountId: 'acct_1',
      amountMicros: 160_000,
      refId: 'r1',
      allowZeroCogsTrial: true,
      allowPaidTrial: true,
      allowBetaPaid: true,
      ttlMs: 60_000,
      nowMs: BASE_NOW_MS
    });
    assert.equal(res1.trialZeroCogsDebitedMicros, 10_000);
    assert.equal(res1.trialPaidDebitedMicros, 20_000);
    assert.equal(res1.betaPaidDebitedMicros, 100_000);
    assert.equal(res1.paidDebitedMicros, 30_000);
    assert.equal(res1.usedZeroCogsTrial, true);
    assert.equal(res1.usedPaidTrial, true);
    assert.equal(res1.usedBetaPaid, true);

    // Pending cap status should count trial_paid (20k) + beta_paid (100k) = 120k
    let capStatus = ledger.getDailyPaidTrialCogsStatus({ nowMs: BASE_NOW_MS });
    assert.equal(capStatus.pendingMicros, 120_000);

    // Commit only 80_000 -> unused 80_000 refunded in reverse: paid (30k) -> beta_paid (50k) -> paid_trial (0) -> zero_cogs (0)
    ledger.commitReservation({ refId: 'r1', actualMicros: 80_000, nowMs: BASE_NOW_MS + 1_000 });
    const balAfter = ledger.getBalance('acct_1', { nowMs: BASE_NOW_MS + 1_000 });
    assert.equal(balAfter.paidMicros, 50_000);
    assert.equal(balAfter.betaPaidMicros, 50_000);
    assert.equal(balAfter.trialPaidMicros, 0);
    assert.equal(balAfter.trialZeroCogsMicros, 0);
    assert.equal(balAfter.totalMicros, 100_000);

    // Committed cap status should count trial_paid committed (20k) + beta_paid committed (50k) = 70k
    capStatus = ledger.getDailyPaidTrialCogsStatus({ nowMs: BASE_NOW_MS + 2_000 });
    assert.equal(capStatus.committedMicros, 70_000);

    // Failed hop COGS loss (180k) pushes daily total to 250k
    ledger.recordPaidTrialCogsLoss({ refId: 'loss-1', accountId: 'acct_1', cogsMicros: 180_000, nowMs: BASE_NOW_MS + 3_000 });
    capStatus = ledger.getDailyPaidTrialCogsStatus({ nowMs: BASE_NOW_MS + 3_000 });
    assert.equal(capStatus.usedMicros, 250_000);

    // New beta-only account attempting 60k exceeds 300k cap -> TRIAL_DAILY_COGS_CAP_REACHED
    ledger.creditAccount({ accountId: 'acct_beta', kind: 'beta_grant', bucket: 'beta_paid', amountMicros: 5_000_000, refId: 'cb1', nowMs: BASE_NOW_MS });
    assert.throws(
      () =>
        ledger.reserveFunds({
          accountId: 'acct_beta',
          amountMicros: 60_000,
          refId: 'r-cap-fail',
          allowZeroCogsTrial: false,
          allowPaidTrial: false,
          allowBetaPaid: true,
          ttlMs: 60_000,
          nowMs: BASE_NOW_MS + 4_000
        }),
      (err) => err instanceof LedgerError && err.code === 'TRIAL_DAILY_COGS_CAP_REACHED'
    );

    // Expired beta reservation gets reaped and frees cap room
    const expRes = ledger.reserveFunds({
      accountId: 'acct_beta',
      amountMicros: 50_000,
      refId: 'r-exp',
      allowZeroCogsTrial: false,
      allowPaidTrial: false,
      allowBetaPaid: true,
      ttlMs: 10_000,
      nowMs: BASE_NOW_MS + 4_000
    });
    assert.equal(expRes.betaPaidDebitedMicros, 50_000);
    assert.equal(ledger.getDailyPaidTrialCogsStatus({ nowMs: BASE_NOW_MS + 5_000 }).usedMicros, 300_000);
    // Past expiry -> reaped automatically
    assert.equal(ledger.getDailyPaidTrialCogsStatus({ nowMs: BASE_NOW_MS + 20_000 }).usedMicros, 250_000);
    assert.equal(ledger.getBalance('acct_beta', { nowMs: BASE_NOW_MS + 20_000 }).betaPaidMicros, 5_000_000);

    db.close();
  });
});

describe('Track 2F-B.2: Closed-beta redemption (Paths A & B), ops mint script, shared cap & balance exposure', () => {
  test('mint-beta-invites.mjs mints invites over HTTP, Path A redeems single-use + respects expiry/rate-limit, Path B enforces domain dedup, and BETA_MAX_REDEMPTIONS is atomic without burning unredeemed invites', async (t) => {
    let now = BASE_NOW_MS;
    const router = await startRouter(
      { BETA_MAX_REDEMPTIONS: '2' },
      { nowMs: () => now, betaRedeemRateLimit: { maxRequests: 10, windowMs: 15 * 60_000 } }
    );
    t.after(() => router.close());

    // Mint 2 invites via standalone ops helper over HTTP (never opens SQLite directly)
    const minted = await mintBetaInvites({
      count: 2,
      excludedHost: 'self-invite.example',
      expiresInDays: 7,
      env: {
        ROUTER_INTERNAL_URL: router.baseUrl,
        ROUTER_ADMIN_SECRET: TEST_ADMIN_SECRET
      }
    });
    assert.equal(minted.ok, true);
    assert.equal(minted.codes.length, 2);
    assert.match(minted.codes[0], /^beta_[A-Za-z0-9_-]+$/);

    // DB stores only code_hash, never plaintext code
    const rawCodeRow = router.routerDb
      .prepare('SELECT * FROM beta_invite_codes WHERE code_hash = ?')
      .get(createHash('sha256').update(minted.codes[0]).digest('hex'));
    assert.ok(rawCodeRow);
    assert.equal(rawCodeRow.excluded_host, 'self-invite.example');

    // Redeem invite #1 via public POST /v1/beta/redeem
    const redeem1Res = await fetch(`${router.baseUrl}/v1/beta/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: minted.codes[0] })
    });
    assert.equal(redeem1Res.status, 201);
    assert.equal(redeem1Res.headers.get('cache-control'), 'no-store');
    const redeem1 = await redeem1Res.json();
    assert.equal(redeem1.ok, true);
    assert.match(redeem1.account_token, /^402a_/);
    assert.match(redeem1.api_key, /^vk_[0-9a-f]+\./);
    assert.equal(redeem1.balance.beta_paid_micros, 5_000_000);
    assert.equal(redeem1.beta.excluded_host, 'self-invite.example');
    assert.equal(redeem1.beta.max_price_micros, 250_000);

    // Verify GET /v1/account/balance exposes beta_paid_usd & beta_paid_micros
    const balRes = await fetch(`${router.baseUrl}/v1/account/balance`, {
      headers: { Authorization: `Bearer ${redeem1.api_key}` }
    });
    assert.equal(balRes.status, 200);
    const balJson = await balRes.json();
    assert.equal(balJson.balance.beta_paid_micros, 5_000_000);
    assert.equal(balJson.balance.beta_paid_usd, 5);

    // Replaying invite #1 fails with 409
    const replayRes = await fetch(`${router.baseUrl}/v1/beta/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: minted.codes[0] })
    });
    assert.equal(replayRes.status, 409);

    // Redeem Path B domain via POST /internal/beta/redeem-domain (slot 2 of 2)
    const domRes = await fetch(`${router.baseUrl}/internal/beta/redeem-domain`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ domain: 'Provider.Example.', create_session: true })
    });
    assert.equal(domRes.status, 201);
    const domJson = await domRes.json();
    assert.equal(domJson.ok, true);
    assert.equal(domJson.balance.beta_paid_micros, 5_000_000);
    assert.equal(domJson.beta.excluded_host, 'provider.example');
    assert.ok(domJson.session?.token);

    // Duplicate domain fails with 409 (checked by HMAC(pepper, "provider_domain:" + domain))
    const domDupRes = await fetch(`${router.baseUrl}/internal/beta/redeem-domain`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ domain: 'provider.example' })
    });
    assert.equal(domDupRes.status, 409);

    // Expected HMAC format in trial_grants
    const expectedHmac = createHmac('sha256', TEST_PEPPER)
      .update('provider_domain:provider.example', 'utf8')
      .digest('hex');
    const grantRow = router.routerDb
      .prepare('SELECT * FROM trial_grants WHERE account_id = ?')
      .get(domJson.account_id);
    assert.equal(grantRow.dedup_hmac, expectedHmac);
    assert.equal(grantRow.grant_method, 'provider_domain');
    assert.equal(grantRow.excluded_host, 'provider.example');
    assert.equal(grantRow.max_price_micros, 250_000);

    // Invite #2 now hits BETA_MAX_REDEMPTIONS (2) -> 409 BETA_CAMPAIGN_CAP_REACHED WITHOUT burning invite #2
    const capRes = await fetch(`${router.baseUrl}/internal/beta/redeem`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ code: minted.codes[1], create_session: true })
    });
    assert.equal(capRes.status, 409);
    const capJson = await capRes.json();
    assert.equal(capJson.code, 'BETA_CAMPAIGN_CAP_REACHED');

    const invite2Row = router.routerDb
      .prepare('SELECT redeemed_at_ms, redeemed_account_id FROM beta_invite_codes WHERE code_hash = ?')
      .get(createHash('sha256').update(minted.codes[1]).digest('hex'));
    assert.equal(invite2Row.redeemed_at_ms, null, 'cap rejection must NOT burn unredeemed invite');
    assert.equal(invite2Row.redeemed_account_id, null);

    // Advance clock past 7-day expiry -> invite #2 returns 410 INVITE_EXPIRED
    now += 8 * 24 * 60 * 60 * 1000;
    const expRes = await fetch(`${router.baseUrl}/internal/beta/redeem`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ code: minted.codes[1] })
    });
    assert.equal(expRes.status, 410);

    // Public POST /v1/beta/redeem enforces 10/15m IP rate limit
    let got429 = false;
    for (let i = 0; i < 12; i++) {
      const r = await fetch(`${router.baseUrl}/v1/beta/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'beta_nonexistent_code_1234567890' })
      });
      if (r.status === 429) {
        got429 = true;
        break;
      }
    }
    assert.equal(got429, true, 'public /v1/beta/redeem must rate-limit at 10/15m');

    // MCP account_status exposes beta_paid_usd & beta_paid_micros
    const mcpRes = await fetch(`${router.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${redeem1.api_key}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'mcp-method': 'tools/call',
        'mcp-name': 'account_status'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'account_status', arguments: { receipts_limit: 0 } }
      })
    });
    assert.equal(mcpRes.status, 200);
    const mcpText = await mcpRes.text();
    const mcpPayload = mcpText.includes('data:')
      ? JSON.parse(mcpText.split('\n').filter((l) => l.startsWith('data:')).pop().slice(5))
      : JSON.parse(mcpText);
    const sc = mcpPayload.result.structuredContent;
    assert.equal(sc.balance.beta_paid_micros, 5_000_000);
    assert.equal(sc.balance.beta_paid_usd, 5);
  });
});

describe('Track 2F-B.3: Account-level $0.25/call cap & excluded_host guardrails (including redirects, failover, and key rotation)', () => {
  test('beta credits work across x402/MPP/L402/reseller including LLM/uncurated <= $0.25, reject > $0.25 with 403 BETA_PRICE_CAP_EXCEEDED, and allow > $0.25 once paid_micros added', async (t) => {
    let now = BASE_NOW_MS;
    const { registry } = makeMultiRailRegistry();
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      const headers = init.headers || {};
      if (u.startsWith('https://llm.thirdparty.example/v1/chat/completions')) {
        if (!headers['PAYMENT-SIGNATURE']) {
          return new Response(JSON.stringify({ error: 'payment required' }), {
            status: 402,
            headers: {
              'content-type': 'application/json',
              'payment-required': makeFakeX402Header(100_000) // $0.10 COGS -> $0.105 buyer (<= $0.25)
            }
          });
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: 'beta llm ok' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u.startsWith('https://expensive.thirdparty.example/v1/run')) {
        if (!headers['PAYMENT-SIGNATURE']) {
          return new Response(JSON.stringify({ error: 'payment required' }), {
            status: 402,
            headers: {
              'content-type': 'application/json',
              'payment-required': makeFakeX402Header(300_000) // $0.30 COGS (> $0.25)
            }
          });
        }
        return new Response(JSON.stringify({ ok: true, expensive: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u.startsWith('https://mpp.thirdparty.example/v1/tool')) {
        if (!headers.Authorization) {
          return new Response('', {
            status: 402,
            headers: { 'www-authenticate': makeFakeMppHeader(80_000) } // $0.08 COGS -> $0.084 buyer
          });
        }
        return new Response(JSON.stringify({ mpp: 'ok' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      throw new Error(`unexpected URL ${u}`);
    };

    const router = await startRouter(
      {},
      { registry, fetchImpl, nowMs: () => now }
    );
    t.after(() => router.close());

    // Redeem beta invite via internal endpoint
    const mintRes = await fetch(`${router.baseUrl}/internal/beta/invites`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ count: 1 })
    });
    const { codes } = await mintRes.json();
    const redeemRes = await fetch(`${router.baseUrl}/v1/beta/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: codes[0] })
    });
    const betaAcct = await redeemRes.json();

    const invokeDeps = {
      config: router.config,
      routerDb: router.routerDb,
      guards: createGuards(router.routerDb, { maxSatsPerJob: 2000, maxTotalSats: 20000 }),
      registry,
      routes: [
        createSaasResellerRoute({ registry: createDefaultZeroCogsRegistry(), fetchImpl, resolveDns: PUBLIC_DNS }),
        createDirectX402Route({ resolveDns: PUBLIC_DNS }),
        createDirectMppRoute({ resolveDns: PUBLIC_DNS }),
        createDirectL402Route({ resolveDns: PUBLIC_DNS }),
        createL402SpaceRoute({ resolveDns: PUBLIC_DNS })
      ],
      ledger: createLedger(router.routerDb, { receiptStore: null }),
      credentials: createCredentials(router.routerDb),
      fetchImpl,
      btcUsd: async () => 100_000,
      nowMs: () => now,
      spendCapStore: router.spendCapStore,
      billingLedger: router.billingLedger,
      resolveDns: PUBLIC_DNS
    };

    const auth = {
      principal: betaAcct.account_id,
      vkId: betaAcct.vk_id,
      authKind: 'vk_macaroon',
      maxSatsPerJob: null,
      maxTotalSats: null,
      maxUsdPerRun: null,
      maxUsdDaily: null,
      expiresAt: null,
      expiresAtMs: null,
      allowedCapabilities: null,
      allowedTiers: null,
      tokenHash: null
    };

    // 1. Non-curated LLM endpoint on x402 at $0.105 (would be blocked by $1 trial) SUCCEEDS with $5 beta credits
    const llmRes = await executeDirectLedgerCall(invokeDeps, {
      capability: 'ai-inference',
      params: { prompt: 'hello' },
      maxPriceUsd: 1.0,
      auth,
      candidatesOverride: [
        {
          id: 'svc-llm-x402',
          name: 'Uncurated LLM',
          url: 'https://llm.thirdparty.example/v1/chat/completions',
          priceSats: 0,
          latencyMs: 50,
          httpMethod: 'POST',
          score: 1,
          fallback: false,
          degradedRoutes: [],
          belowCatalogFloor: false,
          protocol: 'x402',
          rails: ['x402'],
          paymentNetwork: 'eip155:8453',
          paymentAsset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
          capabilities: ['ai-inference'],
          supplyTier: 'tier3_uncurated'
        }
      ]
    });
    assert.equal(llmRes.ok, true, llmRes.ok ? '' : llmRes.error);
    assert.equal(llmRes.chargedMicros, 105_000);

    // 2. MPP rail <= $0.25 SUCCEEDS
    const mppRes = await executeDirectLedgerCall(invokeDeps, {
      capability: 'data-api',
      params: {},
      maxPriceUsd: 1.0,
      auth,
      candidatesOverride: [
        {
          id: 'svc-mpp',
          name: 'MPP API',
          url: 'https://mpp.thirdparty.example/v1/tool',
          priceSats: 0,
          latencyMs: 50,
          httpMethod: 'GET',
          score: 1,
          fallback: false,
          degradedRoutes: [],
          belowCatalogFloor: false,
          protocol: 'mpp',
          rails: ['mpp'],
          paymentNetwork: 'eip155:4217',
          paymentAsset: '0x20C000000000000000000000b9537d11c60E8b50',
          mppIntent: 'charge',
          capabilities: ['data-api'],
          supplyTier: 'tier2_verified'
        }
      ]
    });
    assert.equal(mppRes.ok, true, mppRes.ok ? '' : mppRes.error);

    // 2b. $0-COGS reseller wrapper also debits beta_paid_micros seamlessly
    const zeroCogsFetch = async (url) => {
      if (String(url).includes('mempool.space')) {
        return new Response(JSON.stringify({ fastestFee: 10, halfHourFee: 8, hourFee: 5 }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      return fetchImpl(url);
    };
    const zeroCogsRegistry = createDefaultZeroCogsRegistry();
    const zeroCogsSpec = zeroCogsRegistry.get('mempool-fees');
    assert.ok(zeroCogsSpec);
    const zeroCogsDeps = {
      ...invokeDeps,
      fetchImpl: zeroCogsFetch,
      routes: [
        createSaasResellerRoute({ registry: zeroCogsRegistry, fetchImpl: zeroCogsFetch, resolveDns: PUBLIC_DNS }),
        ...invokeDeps.routes.slice(1)
      ]
    };
    const zeroRes = await executeDirectLedgerCall(zeroCogsDeps, {
      capability: 'mempool-fees',
      params: {},
      maxPriceUsd: 0.25,
      auth,
      candidatesOverride: [
        {
          id: zeroCogsSpec.slug,
          name: zeroCogsSpec.name,
          url: zeroCogsSpec.upstreamBaseUrl,
          priceSats: 0,
          latencyMs: 50,
          httpMethod: 'GET',
          score: 1,
          fallback: false,
          degradedRoutes: [],
          belowCatalogFloor: false,
          protocol: 'reseller',
          rails: ['reseller'],
          capabilities: [zeroCogsSpec.capability],
          supplyTier: 'tier1_curated',
          resaleTier: 'zero_cogs_public',
          wrapperSlug: zeroCogsSpec.slug
        }
      ]
    });
    assert.equal(zeroRes.ok, true, zeroRes.ok ? '' : zeroRes.error);

    // 3. Call > $0.25 on beta-only account -> 403 BETA_PRICE_CAP_EXCEEDED
    const expCand = [
      {
        id: 'svc-exp-x402',
        name: 'Expensive API',
        url: 'https://expensive.thirdparty.example/v1/run',
        priceSats: 0,
        latencyMs: 50,
        httpMethod: 'POST',
        score: 1,
        fallback: false,
        degradedRoutes: [],
        belowCatalogFloor: false,
        protocol: 'x402',
        rails: ['x402'],
        paymentNetwork: 'eip155:8453',
        paymentAsset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        capabilities: ['data-api'],
        supplyTier: 'tier1_curated'
      }
    ];
    const blockedExp = await executeDirectLedgerCall(invokeDeps, {
      capability: 'data-api',
      params: {},
      maxPriceUsd: 1.0,
      auth,
      candidatesOverride: expCand
    });
    assert.equal(blockedExp.ok, false);
    assert.equal(blockedExp.status, 403);
    assert.equal(blockedExp.code, 'BETA_PRICE_CAP_EXCEEDED');

    // 4. Add real paid_micros ($1.00) -> > $0.25 call now SUCCEEDS using paid_micros without touching beta_paid_micros
    const betaBefore = router.billingLedger.getBalance(betaAcct.account_id, { nowMs: now }).betaPaidMicros;
    router.billingLedger.creditAccount({
      accountId: betaAcct.account_id,
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 1_000_000,
      refId: 'topup-paid-1',
      nowMs: now
    });
    const allowedExp = await executeDirectLedgerCall(invokeDeps, {
      capability: 'data-api',
      params: {},
      maxPriceUsd: 1.0,
      auth,
      candidatesOverride: expCand
    });
    assert.equal(allowedExp.ok, true, allowedExp.ok ? '' : allowedExp.error);
    const balAfter = router.billingLedger.getBalance(betaAcct.account_id, { nowMs: now });
    assert.equal(balAfter.betaPaidMicros, betaBefore, 'beta_paid_micros must not be debited above $0.25/call');
    assert.equal(balAfter.paidMicros, 1_000_000 - 315_000);
  });

  test('excluded_host blocks exact host, *.excluded_host, trailing dots, 3xx redirects, and failover hops with 403 SELF_ROUTING_BLOCKED even after key mint/rotation via 402a_, without degrading candidate', async (t) => {
    let now = BASE_NOW_MS;
    const { registry, paidCalls } = makeMultiRailRegistry();
    const fetchCalls = [];
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      fetchCalls.push(u);
      const headers = init.headers || {};
      if (u.startsWith('https://redirector.example/go')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://sub.provider.example./v1/target' }
        });
      }
      if (u.startsWith('https://primary-fails.example/v1/tool')) {
        if (!headers['PAYMENT-SIGNATURE']) {
          return new Response('', {
            status: 402,
            headers: { 'payment-required': makeFakeX402Header(50_000) }
          });
        }
        return new Response('internal failure', { status: 500 });
      }
      if (u.includes('provider.example')) {
        if (!headers['PAYMENT-SIGNATURE']) {
          return new Response('', {
            status: 402,
            headers: { 'payment-required': makeFakeX402Header(50_000) }
          });
        }
        return new Response(JSON.stringify({ provider: 'ok' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      throw new Error(`unexpected URL ${u}`);
    };

    const router = await startRouter({}, { registry, fetchImpl, nowMs: () => now });
    t.after(() => router.close());

    // Claim domain beta account for provider.example
    const domRes = await fetch(`${router.baseUrl}/internal/beta/redeem-domain`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ domain: 'provider.example' })
    });
    const domAcct = await domRes.json();

    // Mint a brand new key AND rotate it using 402a_ account token to prove key rotation cannot bypass excluded_host
    const mintKeyRes = await fetch(`${router.baseUrl}/v1/account/keys`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${domAcct.account_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(mintKeyRes.status, 201);
    const mintedKey = await mintKeyRes.json();

    const rotKeyRes = await fetch(`${router.baseUrl}/v1/account/keys/${encodeURIComponent(mintedKey.vk_id)}/rotate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${domAcct.account_token}` }
    });
    assert.equal(rotKeyRes.status, 200);
    const rotatedKey = await rotKeyRes.json();

    const invokeDeps = {
      config: router.config,
      routerDb: router.routerDb,
      guards: createGuards(router.routerDb, { maxSatsPerJob: 2000, maxTotalSats: 20000 }),
      registry,
      routes: [
        createDirectX402Route({ resolveDns: PUBLIC_DNS }),
        createDirectL402Route({ resolveDns: PUBLIC_DNS })
      ],
      ledger: createLedger(router.routerDb, { receiptStore: null }),
      credentials: createCredentials(router.routerDb),
      fetchImpl,
      btcUsd: async () => 100_000,
      nowMs: () => now,
      spendCapStore: router.spendCapStore,
      billingLedger: router.billingLedger,
      resolveDns: PUBLIC_DNS
    };

    const rotatedAuth = {
      principal: domAcct.account_id,
      vkId: rotatedKey.vk_id,
      authKind: 'vk_macaroon',
      maxSatsPerJob: null,
      maxTotalSats: null,
      maxUsdPerRun: null,
      maxUsdDaily: null,
      expiresAt: null,
      expiresAtMs: null,
      allowedCapabilities: null,
      allowedTiers: null,
      tokenHash: null
    };

    const makeCand = (id, url, fallbacks) => ({
      id,
      name: id,
      url,
      priceSats: 0,
      latencyMs: 50,
      httpMethod: 'GET',
      score: 1,
      fallback: false,
      degradedRoutes: [],
      belowCatalogFloor: false,
      protocol: 'x402',
      rails: ['x402'],
      paymentNetwork: 'eip155:8453',
      paymentAsset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      capabilities: ['data-api'],
      supplyTier: 'tier1_curated',
      ...(fallbacks ? { fallbacks } : {})
    });

    // 1. Exact host, subdomain, trailing dot -> all 403 SELF_ROUTING_BLOCKED without probing or degrading
    for (const [id, url] of [
      ['svc-exact', 'https://provider.example/v1/tool'],
      ['svc-sub', 'https://api.provider.example/v1/tool'],
      ['svc-dot', 'https://provider.example./v1/tool'],
      ['svc-sub-dot', 'https://api.provider.example./v1/tool']
    ]) {
      const res = await executeDirectLedgerCall(invokeDeps, {
        capability: 'data-api',
        params: {},
        maxPriceUsd: 0.25,
        auth: rotatedAuth,
        candidatesOverride: [makeCand(id, url)]
      });
      assert.equal(res.ok, false);
      assert.equal(res.status, 403, `expected 403 for ${url}, got ${res.status} (${res.code})`);
      assert.equal(res.code, 'SELF_ROUTING_BLOCKED');
    }
    assert.equal(fetchCalls.length, 0, 'pre-probe check must block before any HTTP request');

    // 2. 3xx redirect to excluded host -> 403 SELF_ROUTING_BLOCKED without degrading redirector or settling
    const redirRes = await executeDirectLedgerCall(invokeDeps, {
      capability: 'data-api',
      params: {},
      maxPriceUsd: 0.25,
      auth: rotatedAuth,
      candidatesOverride: [makeCand('svc-redir', 'https://redirector.example/go')]
    });
    assert.equal(redirRes.ok, false);
    assert.equal(redirRes.status, 403);
    assert.equal(redirRes.code, 'SELF_ROUTING_BLOCKED');
    assert.equal(paidCalls.length, 0);
    const degradedRedir = router.routerDb
      .prepare('SELECT * FROM degraded_candidates WHERE service_id = ?')
      .all('svc-redir');
    assert.equal(degradedRedir.length, 0, 'SELF_ROUTING_BLOCKED must NOT degrade candidate for other buyers');

    // 3. Failover hop to excluded host -> failover NOT probed/settled, returns 403 SELF_ROUTING_BLOCKED, not degraded
    const fbTarget = makeCand('svc-fb-self', 'https://sub.provider.example/v1/fb');
    const failoverRes = await executeDirectLedgerCall(invokeDeps, {
      capability: 'data-api',
      params: {},
      maxPriceUsd: 0.25,
      auth: rotatedAuth,
      candidatesOverride: [makeCand('svc-primary-fail', 'https://primary-fails.example/v1/tool', [fbTarget])]
    });
    assert.equal(failoverRes.ok, false);
    assert.equal(failoverRes.status, 403);
    assert.equal(failoverRes.code, 'SELF_ROUTING_BLOCKED');
    assert.equal(fetchCalls.some((u) => u.includes('provider.example')), false, 'must never probe excluded failover host');
    assert.equal(
      router.routerDb.prepare('SELECT * FROM degraded_candidates WHERE service_id = ?').all('svc-fb-self').length,
      0
    );

    // 3b. Failed primary beta hop recorded COGS loss ($0.05) against TRIAL_DAILY_COGS_CAP_USD
    const lossStatus = router.billingLedger.getDailyPaidTrialCogsStatus({ nowMs: now });
    assert.equal(lossStatus.lossMicros, 50_000, 'failed beta hop must record COGS loss against daily cap');

    // 4. Another buyer (no excluded_host) can invoke https://provider.example/v1/tool cleanly
    const otherAcctId = 'acct_0123456789abcdef0123456789abcdef';
    router.billingLedger.creditAccount({
      accountId: otherAcctId,
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 1_000_000,
      refId: 'other-buyer-seed',
      nowMs: now
    });
    const otherKey = issueVerificationKey(router.routerDb, otherAcctId, {
      encryptionKeyHex: router.config.stateKeyHex
    });
    const otherRes = await executeDirectLedgerCall(invokeDeps, {
      capability: 'data-api',
      params: {},
      maxPriceUsd: 0.25,
      auth: { ...rotatedAuth, principal: otherAcctId, vkId: otherKey.vkId },
      candidatesOverride: [makeCand('svc-exact', 'https://provider.example/v1/tool')]
    });
    assert.equal(otherRes.ok, true, otherRes.ok ? '' : otherRes.error);
  });
});
