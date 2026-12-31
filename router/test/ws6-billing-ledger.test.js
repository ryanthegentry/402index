import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { Worker } from 'node:worker_threads';
import { z } from 'zod';

import { openRouterDb } from '../dist/db.js';
import { loadConfig } from '../dist/config.js';
import { createRouterApp } from '../dist/index.js';
import { mintState, verifyState, canonicalArgsDigest } from '../dist/state.js';
import { createVendorRegistry } from '../dist/vendors/registry.js';
import { BASE_USDC_ADDRESS, BASE_X402_NETWORK } from '../dist/challenge-x402.js';
import { TEMPO_USDC_E_ADDRESS } from '../dist/challenge.js';
import { createAdapterRegistry } from '../dist/settlement/index.js';
import { createWholesaleResellerSettlement, createZeroCogsSettlement } from '../dist/settlement/zero-cogs.js';
import {
  createBillingLedger,
  LedgerError
} from '../dist/billing/ledger.js';
import {
  DEFAULT_SPREAD_BPS,
  DEFAULT_ZERO_COGS_FEE_MICROS,
  computeSpreadPriceMicros,
  satsToMicrosCeil,
  priceQuoteMicros,
  formatChargedUsd
} from '../dist/billing/pricing.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fxSettlement = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'settlement.json'), 'utf8'));
const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];
const STATE_KEY = 'ab'.repeat(32);

function assertReconciled(db, accountId) {
  const bal = db
    .prepare('SELECT paid_micros, trial_paid_micros, trial_zero_cogs_micros FROM account_balances WHERE account_id = ?')
    .get(accountId);
  assert.ok(bal, `account_balances row must exist for ${accountId}`);

  const sums = db
    .prepare('SELECT bucket, COALESCE(SUM(amount_micros), 0) AS total FROM billing_ledger_entries WHERE account_id = ? GROUP BY bucket')
    .all(accountId);
  const byBucket = new Map(sums.map((r) => [r.bucket, r.total]));
  assert.equal(bal.paid_micros, byBucket.get('paid') ?? 0, `paid_micros must reconcile for ${accountId}`);
  assert.equal(bal.trial_paid_micros, byBucket.get('paid_trial') ?? 0, `trial_paid_micros must reconcile for ${accountId}`);
  assert.equal(
    bal.trial_zero_cogs_micros,
    byBucket.get('zero_cogs_trial') ?? 0,
    `trial_zero_cogs_micros must reconcile for ${accountId}`
  );
}

let rpcSeq = 0;
async function mcpInvoke(baseUrl, args, { principal = 'ledger-agent', inputResponses, requestState } = {}) {
  rpcSeq += 1;
  const params = {
    name: 'invoke',
    arguments: args,
    _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {}, url: {} } },
      'io.modelcontextprotocol/clientInfo': { name: principal, version: '1.0.0' }
    }
  };
  if (inputResponses) params.inputResponses = inputResponses;
  if (requestState) params.requestState = requestState;
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-method': 'tools/call',
      'mcp-name': 'invoke'
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcSeq, method: 'tools/call', params })
  });
  const ctype = res.headers.get('content-type') ?? '';
  if (ctype.includes('text/event-stream')) {
    const text = await res.text();
    const lines = text.split('\n').filter((l) => l.startsWith('data:'));
    return JSON.parse(lines[lines.length - 1].slice(5));
  }
  return res.json();
}

function makeZeroCogsSpec(overrides = {}) {
  return {
    slug: 'zero-search',
    name: 'Zero-COGS Search',
    provider: 'Public Org',
    description: 'Zero-COGS public wrapper',
    capability: 'web-search',
    upstreamBaseUrl: 'https://public.zero.example',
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
    rateLimit: { requestsPerSecond: 50, burst: 50 },
    buildRequest: ({ q }) => ({
      url: `https://public.zero.example/search?q=${encodeURIComponent(q)}`,
      headers: { Accept: 'application/json' }
    }),
    parseResponse: (_meta, bodyText) => JSON.parse(bodyText),
    ...overrides
  };
}

function makeWholesaleSpec(overrides = {}) {
  return {
    slug: 'wholesale-search',
    name: 'Wholesale Search',
    provider: 'Acme Wholesale',
    description: 'Commercial wholesale wrapper',
    capability: 'web-search',
    upstreamBaseUrl: 'https://wholesale.acme.example',
    httpMethod: 'GET',
    paramsSchema: z.object({ q: z.string().min(1) }),
    inputSchema: {
      type: 'object',
      properties: { q: { type: 'string' } },
      required: ['q']
    },
    priceUsd: 0.012,
    cogsUsd: 0.01,
    resaleTier: 'commercial_wholesale',
    wholesaleAuth: {
      envVar: 'VENDOR_KEY_WHOLESALE_SEARCH',
      headerName: 'X-Api-Key',
      scheme: 'Bearer'
    },
    rateLimit: { requestsPerSecond: 50, burst: 50 },
    buildRequest: ({ q }) => ({
      url: `https://wholesale.acme.example/search?q=${encodeURIComponent(q)}`,
      headers: { Accept: 'application/json' }
    }),
    parseResponse: (_meta, bodyText) => JSON.parse(bodyText),
    ...overrides
  };
}

function makeRecordingBilling() {
  const calls = { authorize: [], capture: [], void: [] };
  let n = 0;
  return {
    calls,
    async authorize(quotedUsd, opts = {}) {
      n += 1;
      const paymentIntentId = `pi_legacy_${n}`;
      const amountCents = Math.max(Math.round(quotedUsd * 100), 50);
      const chargedUsd = amountCents / 100;
      calls.authorize.push({ quotedUsd, chargedUsd, paymentIntentId, opts });
      return { paymentIntentId, status: 'requires_capture', amountCents, quotedUsd, chargedUsd };
    },
    async capture(id, opts) {
      calls.capture.push({ id, opts: opts ?? null });
      return { status: 'succeeded' };
    },
    async void(id) {
      calls.void.push(id);
      return { status: 'canceled' };
    }
  };
}

async function startLedgerApp(t, envOverrides = {}, routerOverrides = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'ws6-ledger-'));
  const config = loadConfig({
    ROUTER_DATA_DIR: dataDir,
    ROUTER_STATE_KEY: STATE_KEY,
    ROUTER_AUTH_MODE: 'off',
    ROUTER_ROUTE_ORDER: 'saas-reseller,direct-l402,direct-x402,direct-mpp',
    SETTLEMENT_ADAPTER: 'mock',
    ROUTER_MAX_SATS_PER_JOB: '5000',
    ROUTER_MAX_TOTAL_SATS: '50000',
    ...envOverrides
  });
  const { app, shutdown, routerDb, spendCapStore, billingLedger } = createRouterApp(config, {
    btcUsd: async () => 100_000,
    resolveDns: PUBLIC_DNS,
    ...routerOverrides
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(async () => {
    await shutdown();
    await new Promise((resolve) => server.close(resolve));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return { baseUrl, config, routerDb, spendCapStore, billingLedger, dataDir };
}

function grantMandate(routerDb, principal, budgetUsd) {
  routerDb
    .prepare(
      `INSERT INTO mandates (principal, budget_usd, spent_usd, expires_at)
       VALUES (?, ?, 0, datetime('now', '+7 days'))
       ON CONFLICT(principal) DO UPDATE SET budget_usd = excluded.budget_usd, spent_usd = 0`
    )
    .run(principal, budgetUsd);
}

// =========================================================================
// 1. SQLite Schema, Migrations, CHECK Constraints & Indexes
// =========================================================================

describe('1. SQLite ledger schema migrations, CHECK constraints, and covering indexes', () => {
  test('openRouterDb is idempotent, creates tables, indexes, and pending_jobs columns', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ws6-schema-'));
    const db1 = openRouterDb(dir);
    db1.close();
    const db = openRouterDb(dir);
    try {
      const pendingCols = new Set(db.prepare('PRAGMA table_info(pending_jobs)').all().map((c) => c.name));
      assert.ok(pendingCols.has('billing_mode'));
      assert.ok(pendingCols.has('reserved_micros'));
      assert.ok(pendingCols.has('used_zero_cogs_trial'));

      const ledgerIdx = db.prepare('PRAGMA index_list(billing_ledger_entries)').all();
      const idxNames = new Set(ledgerIdx.map((i) => i.name));
      assert.ok(idxNames.has('idx_billing_ledger_ref_kind_bucket'));
      assert.ok(idxNames.has('idx_billing_ledger_account_time'));
      assert.ok(idxNames.has('idx_billing_ledger_ref'));
      const uniqueIdx = ledgerIdx.find((i) => i.name === 'idx_billing_ledger_ref_kind_bucket');
      assert.equal(uniqueIdx.unique, 1);

      const resIdx = new Set(db.prepare('PRAGMA index_list(billing_reservations)').all().map((i) => i.name));
      assert.ok(resIdx.has('idx_billing_reservations_status_expires'));
      assert.ok(resIdx.has('idx_billing_reservations_account_status'));
    } finally {
      db.close();
    }
  });

  test('CHECK constraints reject negative balances, empty ref_id, invalid kind/bucket, and broken reservation sums', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ws6-checks-'));
    const db = openRouterDb(dir);
    try {
      assert.throws(() => {
        db.prepare('INSERT INTO account_balances (account_id, paid_micros) VALUES (?, ?)').run('acct-1', -1);
      }, /CHECK constraint/i);
      assert.throws(() => {
        db.prepare('INSERT INTO account_balances (account_id, trial_paid_micros) VALUES (?, ?)').run('acct-1', -5);
      }, /CHECK constraint/i);
      assert.throws(() => {
        db.prepare('INSERT INTO account_balances (account_id, trial_zero_cogs_micros) VALUES (?, ?)').run('acct-1', -10);
      }, /CHECK constraint/i);

      assert.throws(() => {
        db.prepare(
          'INSERT INTO billing_ledger_entries (account_id, kind, bucket, amount_micros, ref_id) VALUES (?, ?, ?, ?, ?)'
        ).run('acct-1', 'credit_pack', 'paid', 100, '   ');
      }, /CHECK constraint/i);
      assert.throws(() => {
        db.prepare(
          'INSERT INTO billing_ledger_entries (account_id, kind, bucket, amount_micros, ref_id) VALUES (?, ?, ?, ?, ?)'
        ).run('acct-1', 'bad_kind', 'paid', 100, 'ref-1');
      }, /CHECK constraint/i);
      assert.throws(() => {
        db.prepare(
          'INSERT INTO billing_ledger_entries (account_id, kind, bucket, amount_micros, ref_id) VALUES (?, ?, ?, ?, ?)'
        ).run('acct-1', 'credit_pack', 'bad_bucket', 100, 'ref-1');
      }, /CHECK constraint/i);

      // Broken debit sum != reserved_micros
      assert.throws(() => {
        db.prepare(
          `INSERT INTO billing_reservations
            (ref_id, account_id, status, reserved_micros, paid_debited_micros, trial_paid_debited_micros,
             trial_zero_cogs_debited_micros, allow_zero_cogs_trial, created_at_ms, expires_at_ms)
           VALUES (?, ?, 'pending', ?, ?, 0, 0, 0, 1000, 2000)`
        ).run('ref-bad-sum', 'acct-1', 100, 50);
      }, /CHECK constraint/i);

      // actual_micros > reserved_micros
      assert.throws(() => {
        db.prepare(
          `INSERT INTO billing_reservations
            (ref_id, account_id, status, reserved_micros, actual_micros, paid_debited_micros, trial_paid_debited_micros,
             trial_zero_cogs_debited_micros, allow_zero_cogs_trial, created_at_ms, expires_at_ms)
           VALUES (?, ?, 'committed', ?, ?, ?, 0, 0, 0, 1000, 2000)`
        ).run('ref-over-actual', 'acct-1', 100, 101, 100);
      }, /CHECK constraint/i);
    } finally {
      db.close();
    }
  });
});

// =========================================================================
// 2. Integer Spread Pricing Engine & Config/State Validation
// =========================================================================

describe('2. BigInt spread pricing engine, sub-cent L402 math, formatChargedUsd, config & state validation', () => {
  test('computeSpreadPriceMicros uses exact BigInt ceiling math and rejects invalid inputs', () => {
    assert.equal(DEFAULT_SPREAD_BPS, 500);
    assert.equal(DEFAULT_ZERO_COGS_FEE_MICROS, 2_000);
    assert.equal(computeSpreadPriceMicros(100, 500), 105);
    assert.equal(computeSpreadPriceMicros(1, 500), 2); // ceil(1.05) = 2
    assert.equal(computeSpreadPriceMicros(5_000, 500), 5_250);
    assert.equal(computeSpreadPriceMicros(1_000, 0), 1_000);
    assert.equal(computeSpreadPriceMicros(1_000, 10_000), 2_000);

    assert.throws(() => computeSpreadPriceMicros(0, 500));
    assert.throws(() => computeSpreadPriceMicros(-10, 500));
    assert.throws(() => computeSpreadPriceMicros(10.5, 500));
    assert.throws(() => computeSpreadPriceMicros(100, -1));
    assert.throws(() => computeSpreadPriceMicros(100, 10_001));
    assert.throws(() => computeSpreadPriceMicros(Number.MAX_SAFE_INTEGER, 500));
  });

  test('satsToMicrosCeil handles sub-cent L402 accurately and guarantees >= 1 micro', () => {
    assert.equal(satsToMicrosCeil(3, 100_000), 3_000);
    assert.equal(satsToMicrosCeil(1, 100_000), 1_000);
    assert.equal(satsToMicrosCeil(1, 50), 1); // sub-micro rounds UP to 1 micro
    assert.equal(satsToMicrosCeil(3, 66_666.67), 2_001);

    assert.throws(() => satsToMicrosCeil(0, 100_000));
    assert.throws(() => satsToMicrosCeil(-1, 100_000));
    assert.throws(() => satsToMicrosCeil(1.5, 100_000));
    assert.throws(() => satsToMicrosCeil(3, 0));
    assert.throws(() => satsToMicrosCeil(3, -100));
  });

  test('priceQuoteMicros handles zero-cogs, commercial-wholesale, x402, mpp, and l402 correctly', () => {
    // Track 1 zero-cogs preserves catalog price without double markup
    const z1 = priceQuoteMicros({
      paymentRequest: {
        rail: 'reseller',
        network: 'zero-cogs',
        asset: 'USD',
        amount: '3000',
        amountSats: 0,
        amountUsd: 0.003,
        payTo: null,
        credential: 'zero-search',
        raw: '{}',
        expiresAt: null
      },
      cogsUsd: 0,
      btcUsd: 100_000
    });
    assert.deepEqual(z1, { cogsMicros: 0, buyerPriceMicros: 3_000, allowZeroCogsTrial: true });

    // Track 1 zero-cogs falls back to zeroCogsFeeMicros when spec price is 0
    const z2 = priceQuoteMicros({
      paymentRequest: {
        rail: 'reseller',
        network: 'zero-cogs',
        asset: 'USD',
        amount: '0',
        amountSats: 0,
        amountUsd: 0,
        payTo: null,
        credential: 'zero-search',
        raw: '{}',
        expiresAt: null
      },
      cogsUsd: 0,
      btcUsd: 100_000,
      zeroCogsFeeMicros: 2_500
    });
    assert.deepEqual(z2, { cogsMicros: 0, buyerPriceMicros: 2_500, allowZeroCogsTrial: true });

    // Track 2 commercial wholesale preserves retail price above minResale without double markup
    const w1 = priceQuoteMicros({
      paymentRequest: {
        rail: 'reseller',
        network: 'commercial-wholesale',
        asset: 'USD',
        amount: '12000',
        amountSats: 0,
        amountUsd: 0.012,
        payTo: null,
        credential: 'wholesale-search',
        raw: '{}',
        expiresAt: null
      },
      cogsUsd: 0.01,
      btcUsd: 100_000,
      spreadBps: 500
    });
    assert.deepEqual(w1, { cogsMicros: 10_000, buyerPriceMicros: 12_000, allowZeroCogsTrial: false });

    // Track 2 commercial wholesale enforces minResale spread floor when retail price is too low
    const w2 = priceQuoteMicros({
      paymentRequest: {
        rail: 'reseller',
        network: 'commercial-wholesale',
        asset: 'USD',
        amount: '10100',
        amountSats: 0,
        amountUsd: 0.0101,
        payTo: null,
        credential: 'wholesale-search',
        raw: '{}',
        expiresAt: null
      },
      cogsUsd: 0.01,
      btcUsd: 100_000,
      spreadBps: 500
    });
    assert.deepEqual(w2, { cogsMicros: 10_000, buyerPriceMicros: 10_500, allowZeroCogsTrial: false });

    // x402 prefers exact 6-decimal integer amount
    const x1 = priceQuoteMicros({
      paymentRequest: {
        rail: 'x402',
        network: BASE_X402_NETWORK,
        asset: BASE_USDC_ADDRESS,
        amount: '5000',
        amountSats: null,
        amountUsd: 0.005,
        payTo: '0x0000000000000000000000000000000000000001',
        credential: 'x402-v2',
        raw: 'raw',
        expiresAt: null
      },
      btcUsd: 100_000,
      spreadBps: 500
    });
    assert.deepEqual(x1, { cogsMicros: 5_000, buyerPriceMicros: 5_250, allowZeroCogsTrial: false });

    // mpp
    const m1 = priceQuoteMicros({
      paymentRequest: {
        rail: 'mpp',
        network: 'eip155:4217',
        asset: TEMPO_USDC_E_ADDRESS,
        amount: '4000',
        amountSats: null,
        amountUsd: 0.004,
        payTo: '0x0000000000000000000000000000000000000001',
        credential: 'Authorization',
        raw: 'raw',
        expiresAt: null
      },
      btcUsd: 100_000,
      spreadBps: 500
    });
    assert.deepEqual(m1, { cogsMicros: 4_000, buyerPriceMicros: 4_200, allowZeroCogsTrial: false });

    // l402 sub-cent
    const l1 = priceQuoteMicros({
      paymentRequest: {
        rail: 'l402',
        network: 'lightning',
        asset: 'BTC',
        amount: '3',
        amountSats: 3,
        amountUsd: null,
        payTo: null,
        credential: 'tok',
        raw: 'lnbc...',
        expiresAt: null
      },
      btcUsd: 100_000,
      spreadBps: 500
    });
    assert.deepEqual(l1, { cogsMicros: 3_000, buyerPriceMicros: 3_150, allowZeroCogsTrial: false });
  });

  test('formatChargedUsd formats sub-cent precisely and preserves 2-decimal exact cents', () => {
    assert.equal(formatChargedUsd(0), '$0.00');
    assert.equal(formatChargedUsd(1), '$0.000001');
    assert.equal(formatChargedUsd(2_000), '$0.002');
    assert.equal(formatChargedUsd(5_250), '$0.00525');
    assert.equal(formatChargedUsd(10_000), '$0.01');
    assert.equal(formatChargedUsd(50_000), '$0.05');
    assert.equal(formatChargedUsd(50_500), '$0.0505');
    assert.equal(formatChargedUsd(500_000), '$0.50');
    assert.equal(formatChargedUsd(600_000), '$0.60');
    assert.equal(formatChargedUsd(1_000_000), '$1.00');
    assert.throws(() => formatChargedUsd(-1));
    assert.throws(() => formatChargedUsd(1.5));
  });

  test('config validates optional ROUTER_SPREAD_BPS and ROUTER_ZERO_COGS_FEE_MICROS', () => {
    const base = { ROUTER_STATE_KEY: STATE_KEY };
    const def = loadConfig(base);
    assert.equal(def.spreadBps, 500);
    assert.equal(def.zeroCogsFeeMicros, 2000);

    assert.equal(loadConfig({ ...base, ROUTER_SPREAD_BPS: '0' }).spreadBps, 0);
    assert.equal(loadConfig({ ...base, ROUTER_SPREAD_BPS: '10000' }).spreadBps, 10000);
    assert.equal(loadConfig({ ...base, ROUTER_ZERO_COGS_FEE_MICROS: '1' }).zeroCogsFeeMicros, 1);
    assert.equal(loadConfig({ ...base, ROUTER_ZERO_COGS_FEE_MICROS: '1000000' }).zeroCogsFeeMicros, 1000000);

    assert.throws(() => loadConfig({ ...base, ROUTER_SPREAD_BPS: '-1' }));
    assert.throws(() => loadConfig({ ...base, ROUTER_SPREAD_BPS: '10001' }));
    assert.throws(() => loadConfig({ ...base, ROUTER_SPREAD_BPS: '5.5' }));
    assert.throws(() => loadConfig({ ...base, ROUTER_ZERO_COGS_FEE_MICROS: '0' }));
    assert.throws(() => loadConfig({ ...base, ROUTER_ZERO_COGS_FEE_MICROS: '1000001' }));
  });

  test('state validates optional billingMode, reservedMicros, and usedZeroCogsTrial', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ws6-state-'));
    const db = openRouterDb(dir);
    try {
      const digest = canonicalArgsDigest({ capability: 'web-search', max_price_usd: 0.05 });
      const blob = mintState(STATE_KEY, {
        principal: 'alice',
        upstream: 'https://example.com',
        serviceId: 'svc-1',
        argsDigest: digest,
        quotedSats: 0,
        quotedUsd: 0.002,
        paymentIntentId: 'ledger:ref1',
        issuedAt: 1000,
        ttlSeconds: 90,
        nonce: 'ref1',
        billingMode: 'ledger',
        reservedMicros: 2_000,
        usedZeroCogsTrial: true
      });
      const verified = verifyState(STATE_KEY, db, blob, {
        principal: 'alice',
        argsDigest: digest,
        now: 1010
      });
      assert.equal(verified.billingMode, 'ledger');
      assert.equal(verified.reservedMicros, 2_000);
      assert.equal(verified.usedZeroCogsTrial, true);

      const badBlob = mintState(STATE_KEY, {
        principal: 'alice',
        upstream: 'https://example.com',
        serviceId: 'svc-1',
        argsDigest: digest,
        quotedSats: 0,
        quotedUsd: 0.002,
        paymentIntentId: 'ledger:ref2',
        issuedAt: 1000,
        ttlSeconds: 90,
        nonce: 'ref2',
        billingMode: 'invalid',
        reservedMicros: -5
      });
      assert.throws(() => verifyState(STATE_KEY, db, badBlob, { principal: 'alice', argsDigest: digest, now: 1010 }), /INTEGRITY|malformed/i);
    } finally {
      db.close();
    }
  });
});

// =========================================================================
// 3. Billing Ledger Unit Tests (Precedence, State Machine, Anti-Laundering, TTL)
// =========================================================================

describe('3. Atomic micro-dollar BillingLedger engine', () => {
  test('creditAccount idempotency, conflict detection, and bucket debit precedence', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ws6-unit-'));
    const db = openRouterDb(dir);
    try {
      const ledger = createBillingLedger(db);
      assert.equal(ledger.hasAccount('acct-a'), false);
      assert.equal(ledger.getBalance('acct-a'), null);

      const c1 = ledger.creditAccount({
        accountId: 'acct-a',
        kind: 'trial_grant',
        bucket: 'zero_cogs_trial',
        amountMicros: 3_000,
        refId: 'grant-zero-1'
      });
      assert.equal(c1.idempotent, false);
      assert.equal(ledger.hasAccount('acct-a'), true);

      // Identical retry is idempotent
      const c1Retry = ledger.creditAccount({
        accountId: 'acct-a',
        kind: 'trial_grant',
        bucket: 'zero_cogs_trial',
        amountMicros: 3_000,
        refId: 'grant-zero-1'
      });
      assert.equal(c1Retry.idempotent, true);

      // Mismatched amount throws IDEMPOTENCY_CONFLICT
      assert.throws(
        () =>
          ledger.creditAccount({
            accountId: 'acct-a',
            kind: 'trial_grant',
            bucket: 'zero_cogs_trial',
            amountMicros: 4_000,
            refId: 'grant-zero-1'
          }),
        (err) => err instanceof LedgerError && err.code === 'IDEMPOTENCY_CONFLICT'
      );

      // Real-COGS reserve MUST reject when only zero_cogs_trial has funds
      assert.throws(
        () =>
          ledger.reserveFunds({
            accountId: 'acct-a',
            amountMicros: 1_000,
            refId: 'res-real-cogs-fail',
            allowZeroCogsTrial: false,
            ttlMs: 60_000,
            nowMs: 1_000
          }),
        (err) => err instanceof LedgerError && err.code === 'INSUFFICIENT_BALANCE'
      );

      // Add paid_trial and paid buckets
      ledger.creditAccount({
        accountId: 'acct-a',
        kind: 'trial_grant',
        bucket: 'paid_trial',
        amountMicros: 4_000,
        refId: 'grant-paid-trial-1'
      });
      ledger.creditAccount({
        accountId: 'acct-a',
        kind: 'credit_pack',
        bucket: 'paid',
        amountMicros: 10_000,
        refId: 'pack-1'
      });

      // allowZeroCogsTrial: true debits zero_cogs_trial (3000) -> paid_trial (4000) -> paid (2000)
      const r1 = ledger.reserveFunds({
        accountId: 'acct-a',
        amountMicros: 9_000,
        refId: 'res-split-1',
        allowZeroCogsTrial: true,
        ttlMs: 60_000,
        nowMs: 1_000
      });
      assert.equal(r1.trialZeroCogsDebitedMicros, 3_000);
      assert.equal(r1.trialPaidDebitedMicros, 4_000);
      assert.equal(r1.paidDebitedMicros, 2_000);
      assert.equal(r1.usedZeroCogsTrial, true);
      assertReconciled(db, 'acct-a');

      // Partial refund commit (actual = 4_000, unused = 5_000) refunds in reverse order:
      // paid gets 2_000 (bounded by its debit!), paid_trial gets 3_000, zero_cogs_trial gets 0
      // ZERO trial credits laundered into paid!
      const commit1 = ledger.commitReservation({
        refId: 'res-split-1',
        actualMicros: 4_000,
        nowMs: 2_000
      });
      assert.equal(commit1.alreadyCommitted, false);
      assert.equal(commit1.refundedMicros, 5_000);
      const balAfter = ledger.getBalance('acct-a', { nowMs: 2_000 });
      assert.equal(balAfter.paidMicros, 10_000); // restored exactly to original 10_000, never > 10_000!
      assert.equal(balAfter.trialPaidMicros, 3_000);
      assert.equal(balAfter.trialZeroCogsMicros, 0);
      assertReconciled(db, 'acct-a');

      // Idempotent commit retry
      const commit1Retry = ledger.commitReservation({
        refId: 'res-split-1',
        actualMicros: 4_000,
        nowMs: 2_500
      });
      assert.equal(commit1Retry.alreadyCommitted, true);

      // Conflicting commit actualMicros
      assert.throws(
        () => ledger.commitReservation({ refId: 'res-split-1', actualMicros: 3_000, nowMs: 2_500 }),
        (err) => err instanceof LedgerError && err.code === 'IDEMPOTENCY_CONFLICT'
      );

      // Release after commit MUST throw RESERVATION_FINALIZED
      assert.throws(
        () => ledger.releaseReservation({ refId: 'res-split-1', nowMs: 2_500 }),
        (err) => err instanceof LedgerError && err.code === 'RESERVATION_FINALIZED'
      );
      assertReconciled(db, 'acct-a');
    } finally {
      db.close();
    }
  });

  test('state machine transitions, full commit audit row, release idempotency, extendReservation, and TTL reaping', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ws6-sm-'));
    const db = openRouterDb(dir);
    try {
      const ledger = createBillingLedger(db);
      ledger.creditAccount({
        accountId: 'acct-b',
        kind: 'credit_pack',
        bucket: 'paid',
        amountMicros: 20_000,
        refId: 'pack-b1'
      });

      // Full commit (unused === 0) appends one 0-micro commit entry
      ledger.reserveFunds({
        accountId: 'acct-b',
        amountMicros: 5_000,
        refId: 'res-full',
        allowZeroCogsTrial: false,
        ttlMs: 10_000,
        nowMs: 1_000
      });
      assert.throws(
        () => ledger.commitReservation({ refId: 'res-full', actualMicros: 5_001, nowMs: 2_000 }),
        (err) => err instanceof LedgerError && err.code === 'INVALID_AMOUNT'
      );
      ledger.commitReservation({ refId: 'res-full', actualMicros: 5_000, nowMs: 2_000 });
      const commitRows = db
        .prepare("SELECT * FROM billing_ledger_entries WHERE ref_id = 'res-full' AND kind = 'commit'")
        .all();
      assert.equal(commitRows.length, 1);
      assert.equal(commitRows[0].amount_micros, 0);
      assertReconciled(db, 'acct-b');

      // Release refunds 100%, repeated release is idempotent no-op, commit after release throws RESERVATION_FINALIZED
      ledger.reserveFunds({
        accountId: 'acct-b',
        amountMicros: 6_000,
        refId: 'res-rel',
        allowZeroCogsTrial: false,
        ttlMs: 10_000,
        nowMs: 3_000
      });
      const rel1 = ledger.releaseReservation({ refId: 'res-rel', nowMs: 3_500 });
      assert.equal(rel1.released, true);
      assert.equal(rel1.refundedMicros, 6_000);
      const rel2 = ledger.releaseReservation({ refId: 'res-rel', nowMs: 3_600 });
      assert.equal(rel2.released, false);
      assert.equal(rel2.refundedMicros, 0);
      assert.throws(
        () => ledger.commitReservation({ refId: 'res-rel', actualMicros: 1_000, nowMs: 3_700 }),
        (err) => err instanceof LedgerError && err.code === 'RESERVATION_FINALIZED'
      );
      assertReconciled(db, 'acct-b');

      // Extend unexpired reservation
      ledger.reserveFunds({
        accountId: 'acct-b',
        amountMicros: 4_000,
        refId: 'res-ext',
        allowZeroCogsTrial: false,
        ttlMs: 10_000,
        nowMs: 4_000
      });
      const ext = ledger.extendReservation({
        refId: 'res-ext',
        accountId: 'acct-b',
        ttlMs: 30_000,
        nowMs: 10_000
      });
      assert.equal(ext.expiresAtMs, 40_000);

      // Commit past extended expiry reaps to 'expired', restores balance persistently, and throws RESERVATION_EXPIRED
      assert.throws(
        () => ledger.commitReservation({ refId: 'res-ext', actualMicros: 4_000, nowMs: 40_000 }),
        (err) => err instanceof LedgerError && err.code === 'RESERVATION_EXPIRED'
      );
      const rowAfterExp = db.prepare("SELECT status FROM billing_reservations WHERE ref_id = 'res-ext'").get();
      assert.equal(rowAfterExp.status, 'expired');
      assert.equal(ledger.getBalance('acct-b', { nowMs: 40_000 }).paidMicros, 15_000);
      assertReconciled(db, 'acct-b');

      // Subsequent commit on already-expired row throws RESERVATION_FINALIZED; release is idempotent no-op
      assert.throws(
        () => ledger.commitReservation({ refId: 'res-ext', actualMicros: 4_000, nowMs: 41_000 }),
        (err) => err instanceof LedgerError && err.code === 'RESERVATION_FINALIZED'
      );
      assert.throws(
        () => ledger.extendReservation({ refId: 'res-ext', accountId: 'acct-b', ttlMs: 10_000, nowMs: 41_000 }),
        (err) => err instanceof LedgerError && err.code === 'RESERVATION_FINALIZED'
      );
      const relExp = ledger.releaseReservation({ refId: 'res-ext', nowMs: 41_000 });
      assert.equal(relExp.released, false);
      assert.equal(relExp.status, 'expired');

      // extendReservation on pending-but-expired row reaps persistently and throws RESERVATION_EXPIRED
      ledger.reserveFunds({
        accountId: 'acct-b',
        amountMicros: 2_000,
        refId: 'res-ext-exp',
        allowZeroCogsTrial: false,
        ttlMs: 5_000,
        nowMs: 50_000
      });
      assert.throws(
        () => ledger.extendReservation({ refId: 'res-ext-exp', accountId: 'acct-b', ttlMs: 10_000, nowMs: 55_000 }),
        (err) => err instanceof LedgerError && err.code === 'RESERVATION_EXPIRED'
      );
      assert.equal(db.prepare("SELECT status FROM billing_reservations WHERE ref_id = 'res-ext-exp'").get().status, 'expired');
      assert.equal(ledger.getBalance('acct-b', { nowMs: 55_000 }).paidMicros, 15_000);

      // reserveFunds idempotency on pending unexpired row + conflict on mismatch
      const rIdem1 = ledger.reserveFunds({
        accountId: 'acct-b',
        amountMicros: 1_000,
        refId: 'res-idem',
        allowZeroCogsTrial: false,
        ttlMs: 10_000,
        nowMs: 60_000
      });
      assert.equal(rIdem1.idempotent, false);
      const rIdem2 = ledger.reserveFunds({
        accountId: 'acct-b',
        amountMicros: 1_000,
        refId: 'res-idem',
        allowZeroCogsTrial: false,
        ttlMs: 10_000,
        nowMs: 61_000
      });
      assert.equal(rIdem2.idempotent, true);
      assert.throws(
        () =>
          ledger.reserveFunds({
            accountId: 'acct-b',
            amountMicros: 2_000,
            refId: 'res-idem',
            allowZeroCogsTrial: false,
            ttlMs: 10_000,
            nowMs: 61_000
          }),
        (err) => err instanceof LedgerError && err.code === 'IDEMPOTENCY_CONFLICT'
      );
      ledger.releaseReservation({ refId: 'res-idem', nowMs: 62_000 });

      // Overflow protection on creditAccount
      ledger.creditAccount({
        accountId: 'acct-overflow',
        kind: 'credit_pack',
        bucket: 'paid',
        amountMicros: Number.MAX_SAFE_INTEGER,
        refId: 'max-credit'
      });
      assert.throws(
        () =>
          ledger.creditAccount({
            accountId: 'acct-overflow',
            kind: 'credit_pack',
            bucket: 'paid',
            amountMicros: 1,
            refId: 'max-credit-plus-1'
          }),
        (err) => err instanceof LedgerError && err.code === 'INVALID_AMOUNT'
      );
      assertReconciled(db, 'acct-b');
      assertReconciled(db, 'acct-overflow');
    } finally {
      db.close();
    }
  });

  test('createRouterApp reaps expired ledger reservations on startup', async (t) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'ws6-startup-reap-'));
    const preDb = openRouterDb(dataDir);
    const preLedger = createBillingLedger(preDb);
    preLedger.creditAccount({
      accountId: 'boot-acct',
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 10_000,
      refId: 'boot-pack'
    });
    preLedger.reserveFunds({
      accountId: 'boot-acct',
      amountMicros: 4_000,
      refId: 'boot-exp-res',
      allowZeroCogsTrial: false,
      ttlMs: 1_000,
      nowMs: 1_000
    });
    preDb.close();

    const config = loadConfig({
      ROUTER_DATA_DIR: dataDir,
      ROUTER_STATE_KEY: STATE_KEY,
      ROUTER_AUTH_MODE: 'off',
      SETTLEMENT_ADAPTER: 'mock'
    });
    const { shutdown, routerDb, billingLedger } = createRouterApp(config, {
      nowMs: () => 5_000
    });
    t.after(async () => {
      await shutdown();
    });

    const row = routerDb.prepare("SELECT status FROM billing_reservations WHERE ref_id = 'boot-exp-res'").get();
    assert.equal(row.status, 'expired');
    assert.equal(billingLedger.getBalance('boot-acct', { nowMs: 5_000 }).paidMicros, 10_000);
    assertReconciled(routerDb, 'boot-acct');
  });
});

// =========================================================================
// 4. End-to-End /mcp invoke Integration (Cardless, Sub-cent, Multi-Rail, Failover)
// =========================================================================

describe('4. End-to-end /mcp invoke on cardless ledger accounts (no STRIPE_SECRET_KEY, no $0.50 floor)', () => {
  test('cardless ledger account executes sub-cent zero-cogs, wholesale, l402 (with feeSats absorbed), x402, and mpp', async (t) => {
    const vendorRegistry = createVendorRegistry();
    vendorRegistry.register(makeZeroCogsSpec({ priceUsd: 0.002 }));
    vendorRegistry.register(makeWholesaleSpec({ priceUsd: 0.012, cogsUsd: 0.01 }));

    const registry = createAdapterRegistry();
    registry.register(createZeroCogsSettlement());
    registry.register(createWholesaleResellerSettlement());
    registry.register({
      name: 'l402-test',
      rails: ['l402'],
      networks: ['lightning'],
      minSats: 1,
      movesRealFunds: true,
      canSettle: (req) => req.rail === 'l402',
      payInvoice: async () => ({
        proof: 'aa'.repeat(32),
        proofKind: 'preimage',
        paidSats: 3,
        paidAmount: '3',
        feeSats: 2,
        durationMs: 5,
        preimage: 'aa'.repeat(32)
      }),
      pay: async () => ({
        proof: 'aa'.repeat(32),
        proofKind: 'preimage',
        paidSats: 3,
        paidAmount: '3',
        feeSats: 2,
        durationMs: 5,
        preimage: 'aa'.repeat(32)
      })
    });
    registry.register({
      name: 'x402-test',
      rails: ['x402'],
      networks: [BASE_X402_NETWORK],
      minSats: 0,
      movesRealFunds: true,
      canSettle: (req) => req.rail === 'x402',
      payInvoice: async () => { throw new Error('unused'); },
      pay: async (req) => ({
        proof: 'x402-sig-proof',
        proofKind: 'txhash',
        txHash: '0x' + '11'.repeat(32),
        paidSats: 0,
        paidAmount: req.amount,
        feeSats: 0,
        durationMs: 5,
        preimage: ''
      })
    });
    registry.register({
      name: 'mpp-test',
      rails: ['mpp'],
      networks: ['eip155:4217'],
      minSats: 0,
      movesRealFunds: true,
      canSettle: (req) => req.rail === 'mpp',
      payInvoice: async () => { throw new Error('unused'); },
      pay: async (req) => ({
        proof: 'Payment test-mpp-credential',
        proofKind: 'txhash',
        txHash: '0x' + '22'.repeat(32),
        paidSats: 0,
        paidAmount: req.amount,
        feeSats: 0,
        durationMs: 5,
        preimage: ''
      })
    });

    const x402ChallengeB64 = Buffer.from(
      JSON.stringify({
        x402Version: 2,
        accepts: [
          {
            scheme: 'exact',
            network: BASE_X402_NETWORK,
            amount: '5000',
            asset: BASE_USDC_ADDRESS,
            payTo: '0x00000000000000000000000000000000000000aa',
            maxTimeoutSeconds: 60
          }
        ]
      })
    ).toString('base64');

    const mppRequestB64 = Buffer.from(
      JSON.stringify({
        amount: '4000',
        currency: TEMPO_USDC_E_ADDRESS,
        recipient: '0x00000000000000000000000000000000000000bb',
        methodDetails: { chainId: 4217 }
      })
    ).toString('base64url');

    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/zero-cap/routes')) {
        return new Response(JSON.stringify({
          capability: 'zero-cap',
          routes: [{
            id: 'svc-zero',
            name: 'Zero Search',
            url: 'https://public.zero.example/search',
            protocol: 'x402',
            rails: ['x402'],
            health_status: 'healthy',
            http_method: 'GET',
            price_usd: 0.002,
            resale_tier: 'zero_cogs_public',
            wrapper_slug: 'zero-search',
            capabilities: ['zero-cap']
          }]
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('/api/v1/capabilities/wholesale-cap/routes')) {
        return new Response(JSON.stringify({
          capability: 'wholesale-cap',
          routes: [{
            id: 'svc-wholesale',
            name: 'Wholesale Search',
            url: 'https://wholesale.acme.example/search',
            protocol: 'x402',
            rails: ['x402'],
            health_status: 'healthy',
            http_method: 'GET',
            price_usd: 0.012,
            resale_tier: 'commercial_wholesale',
            wrapper_slug: 'wholesale-search',
            capabilities: ['wholesale-cap']
          }]
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('/api/v1/capabilities/l402-cap/routes')) {
        return new Response(JSON.stringify({
          capability: 'l402-cap',
          routes: [{
            id: 'svc-l402',
            name: 'Micro L402',
            url: 'https://l402.micro.example/run',
            protocol: 'L402',
            rails: ['L402'],
            health_status: 'healthy',
            http_method: 'GET',
            price_sats: 3,
            lnget_compatible: 1,
            capabilities: ['l402-cap']
          }]
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('/api/v1/capabilities/x402-cap/routes')) {
        return new Response(JSON.stringify({
          capability: 'x402-cap',
          routes: [{
            id: 'svc-x402',
            name: 'Micro x402',
            url: 'https://x402.micro.example/run',
            protocol: 'x402',
            rails: ['x402'],
            health_status: 'healthy',
            http_method: 'GET',
            price_usd: 0.005,
            capabilities: ['x402-cap']
          }]
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('/api/v1/capabilities/mpp-cap/routes')) {
        return new Response(JSON.stringify({
          capability: 'mpp-cap',
          routes: [{
            id: 'svc-mpp',
            name: 'Micro MPP',
            url: 'https://mpp.micro.example/run',
            protocol: 'MPP',
            rails: ['MPP'],
            health_status: 'healthy',
            http_method: 'GET',
            price_usd: 0.004,
            capabilities: ['mpp-cap']
          }]
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.startsWith('https://public.zero.example/search')) {
        return new Response(JSON.stringify({ source: 'zero-cogs', ok: true }), {
          status: 200, headers: { 'content-type': 'application/json' }
        });
      }
      if (u.startsWith('https://wholesale.acme.example/search')) {
        return new Response(JSON.stringify({ source: 'wholesale', ok: true }), {
          status: 200, headers: { 'content-type': 'application/json' }
        });
      }
      if (u.startsWith('https://l402.micro.example/run')) {
        const auth = new Headers(init.headers).get('authorization') ?? '';
        if (auth.startsWith('L402 ')) {
          return new Response(JSON.stringify({ source: 'l402', ok: true }), {
            status: 200, headers: { 'content-type': 'application/json' }
          });
        }
        return new Response(JSON.stringify({ error: 'Payment required' }), {
          status: 402,
          headers: {
            'www-authenticate': `L402 macaroon="mac123", invoice="${fxSettlement.pingInvoice1sat}"`
          }
        });
      }
      if (u.startsWith('https://x402.micro.example/run')) {
        const sig = new Headers(init.headers).get('payment-signature') ?? '';
        if (sig) {
          return new Response(JSON.stringify({ source: 'x402', ok: true }), {
            status: 200, headers: { 'content-type': 'application/json' }
          });
        }
        return new Response(JSON.stringify({ error: 'Payment required' }), {
          status: 402,
          headers: { 'payment-required': x402ChallengeB64 }
        });
      }
      if (u.startsWith('https://mpp.micro.example/run')) {
        const auth = new Headers(init.headers).get('authorization') ?? '';
        if (auth.startsWith('Payment ')) {
          return new Response(JSON.stringify({ source: 'mpp', ok: true }), {
            status: 200, headers: { 'content-type': 'application/json' }
          });
        }
        return new Response(JSON.stringify({ error: 'Payment required' }), {
          status: 402,
          headers: {
            'www-authenticate': `Payment id="mpp-1", realm="mpp.micro.example", method="tempo", intent="charge", request="${mppRequestB64}"`
          }
        });
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    };

    const { baseUrl, routerDb, billingLedger } = await startLedgerApp(
      t,
      {
        STRIPE_SECRET_KEY: '',
        VENDOR_KEY_WHOLESALE_SEARCH: 'test-wholesale-api-key'
      },
      { vendorRegistry, registry, fetchImpl }
    );

    // Fund cardless account with ONLY zero_cogs_trial first
    billingLedger.creditAccount({
      accountId: 'cardless-agent',
      kind: 'trial_grant',
      bucket: 'zero_cogs_trial',
      amountMicros: 5_000,
      refId: 'init-zero'
    });
    grantMandate(routerDb, 'cardless-agent', 0.10);

    // 1) zero-cogs succeeds ($0.002) using zero_cogs_trial
    const rZero = await mcpInvoke(
      baseUrl,
      { capability: 'zero-cap', params: { q: 'hello' }, max_price_usd: 0.01 },
      { principal: 'cardless-agent' }
    );
    assert.ok(!rZero.result.isError, JSON.stringify(rZero));
    const recZero = rZero.result._meta['io.402index/receipt'];
    assert.equal(recZero.charged_usd, 0.002);
    assert.match(recZero.payment_intent, /^ledger:/);
    assert.match(rZero.result.content[1].text, /\$0\.002\b/);
    assert.equal(billingLedger.getBalance('cardless-agent').trialZeroCogsMicros, 3_000);

    // 2) wholesale fails with INSUFFICIENT_BALANCE because zero_cogs_trial cannot pay real COGS
    const rWhFail = await mcpInvoke(
      baseUrl,
      { capability: 'wholesale-cap', params: { q: 'hello' }, max_price_usd: 0.05 },
      { principal: 'cardless-agent' }
    );
    assert.equal(rWhFail.result.isError, true);
    assert.match(rWhFail.result.content[0].text, /INSUFFICIENT_BALANCE/);

    // Fund paid bucket ($0.05 = 50_000 micros)
    billingLedger.creditAccount({
      accountId: 'cardless-agent',
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 50_000,
      refId: 'init-paid'
    });

    // 3) wholesale succeeds ($0.012)
    const rWh = await mcpInvoke(
      baseUrl,
      { capability: 'wholesale-cap', params: { q: 'hello' }, max_price_usd: 0.05 },
      { principal: 'cardless-agent' }
    );
    assert.ok(!rWh.result.isError, JSON.stringify(rWh));
    assert.equal(rWh.result._meta['io.402index/receipt'].charged_usd, 0.012);
    assert.equal(billingLedger.getBalance('cardless-agent').paidMicros, 38_000);

    // 4) L402 1 sat @ $100k = 1_000 micros COGS -> 1_050 micros ($0.00105) buyer price; feeSats=2 absorbed in margin
    const rL402 = await mcpInvoke(
      baseUrl,
      { capability: 'l402-cap', input: 'ping', max_price_usd: 0.01 },
      { principal: 'cardless-agent' }
    );
    assert.ok(!rL402.result.isError, JSON.stringify(rL402));
    assert.equal(rL402.result._meta['io.402index/receipt'].charged_usd, 0.00105);
    assert.match(rL402.result.content[1].text, /\$0\.00105\b/);
    assert.equal(billingLedger.getBalance('cardless-agent').paidMicros, 36_950);
    const l402LedgerRow = routerDb
      .prepare("SELECT fee_sats, charged_usd, cogs_usd, payment_intent FROM spend_ledger WHERE rail = 'l402' ORDER BY id DESC LIMIT 1")
      .get();
    assert.equal(l402LedgerRow.fee_sats, 2);
    assert.equal(l402LedgerRow.charged_usd, 0.00105);
    assert.equal(l402LedgerRow.cogs_usd, 0.005); // (3 paidSats + 2 feeSats) @ $100k
    assert.match(l402LedgerRow.payment_intent, /^ledger:/);

    // 5) x402 ($0.005 -> $0.00525 with 5% spread): max_price_usd=0.005 rejects AFTER spread!
    const rX402Over = await mcpInvoke(
      baseUrl,
      { capability: 'x402-cap', input: 'ping', max_price_usd: 0.005 },
      { principal: 'cardless-agent' }
    );
    assert.equal(rX402Over.result.isError, true);
    assert.match(rX402Over.result.content[0].text, /ALL_CANDIDATES_FAILED/);
    assert.match(rX402Over.result.content[0].text, /\$0\.00525/);

    const rX402 = await mcpInvoke(
      baseUrl,
      { capability: 'x402-cap', input: 'ping', max_price_usd: 0.01 },
      { principal: 'cardless-agent' }
    );
    assert.ok(!rX402.result.isError, JSON.stringify(rX402));
    assert.equal(rX402.result._meta['io.402index/receipt'].charged_usd, 0.00525);
    assert.match(rX402.result.content[1].text, /\$0\.00525\b/);

    // 6) mpp ($0.004 -> $0.0042 with 5% spread)
    const rMpp = await mcpInvoke(
      baseUrl,
      { capability: 'mpp-cap', input: 'ping', max_price_usd: 0.01 },
      { principal: 'cardless-agent' }
    );
    assert.ok(!rMpp.result.isError, JSON.stringify(rMpp));
    assert.equal(rMpp.result._meta['io.402index/receipt'].charged_usd, 0.0042);
    assert.match(rMpp.result.content[1].text, /\$0\.0042\b/);

    assert.equal(billingLedger.getBalance('cardless-agent').paidMicros, 36_950 - 5_250 - 4_200);
    assertReconciled(routerDb, 'cardless-agent');
  });

  test('2-round-trip consent flow (approve, decline, expired TTL reap) and 1-round-trip integer mandate tracking', async (t) => {
    const vendorRegistry = createVendorRegistry();
    vendorRegistry.register(makeZeroCogsSpec({ priceUsd: 0.002 }));

    let now = Date.UTC(2026, 9, 1, 12, 0, 0);
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        return new Response(JSON.stringify({
          capability: 'web-search',
          routes: [{
            id: 'svc-zero',
            name: 'Zero Search',
            url: 'https://public.zero.example/search',
            protocol: 'x402',
            rails: ['x402'],
            health_status: 'healthy',
            http_method: 'GET',
            price_usd: 0.002,
            resale_tier: 'zero_cogs_public',
            wrapper_slug: 'zero-search',
            capabilities: ['web-search']
          }]
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200, headers: { 'content-type': 'application/json' }
      });
    };

    const { baseUrl, routerDb, billingLedger } = await startLedgerApp(
      t,
      { STRIPE_SECRET_KEY: '', ROUTER_STATE_TTL_SECONDS: '30' },
      { vendorRegistry, fetchImpl, nowMs: () => now }
    );

    billingLedger.creditAccount({
      accountId: 'consent-agent',
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 10_000,
      refId: 'pack-consent'
    });

    // 1) Decline consent -> releases 100%
    const c1 = await mcpInvoke(
      baseUrl,
      { capability: 'web-search', params: { q: 'decline' }, max_price_usd: 0.01 },
      { principal: 'consent-agent' }
    );
    assert.equal(c1.result.resultType, 'input_required');
    assert.match(c1.result.inputRequests.consent.params.message, /\$0\.002\b/);
    assert.equal(billingLedger.getBalance('consent-agent', { nowMs: now }).paidMicros, 8_000);

    const d1 = await mcpInvoke(
      baseUrl,
      { capability: 'web-search', params: { q: 'decline' }, max_price_usd: 0.01 },
      {
        principal: 'consent-agent',
        requestState: c1.result.requestState,
        inputResponses: { consent: { action: 'decline' } }
      }
    );
    assert.equal(d1.result.isError, true);
    assert.equal(billingLedger.getBalance('consent-agent', { nowMs: now }).paidMicros, 10_000);

    // 2) Expired requestState -> TTL reap restores 100%
    const c2 = await mcpInvoke(
      baseUrl,
      { capability: 'web-search', params: { q: 'expire' }, max_price_usd: 0.01 },
      { principal: 'consent-agent' }
    );
    assert.equal(billingLedger.getBalance('consent-agent', { nowMs: now }).paidMicros, 8_000);
    now += 35_000; // past 30s stateTtlSeconds
    const expRes = await mcpInvoke(
      baseUrl,
      { capability: 'web-search', params: { q: 'expire' }, max_price_usd: 0.01 },
      {
        principal: 'consent-agent',
        requestState: c2.result.requestState,
        inputResponses: { consent: { action: 'accept', content: { approve: true } } }
      }
    );
    assert.equal(expRes.result.isError, true);
    assert.match(expRes.result.content[0].text, /EXPIRED/);
    assert.equal(billingLedger.getBalance('consent-agent', { nowMs: now }).paidMicros, 10_000);

    // 3) Approve + grant standing mandate of $0.004 (2 calls total), then verify 2nd call is 1-RT and 3rd asks consent
    const c3 = await mcpInvoke(
      baseUrl,
      { capability: 'web-search', params: { q: 'approve' }, max_price_usd: 0.01 },
      { principal: 'consent-agent' }
    );
    const a3 = await mcpInvoke(
      baseUrl,
      { capability: 'web-search', params: { q: 'approve' }, max_price_usd: 0.01 },
      {
        principal: 'consent-agent',
        requestState: c3.result.requestState,
        inputResponses: {
          consent: { action: 'accept', content: { approve: true, standing_budget_usd: 0.004, standing_budget_days: 7 } }
        }
      }
    );
    assert.ok(!a3.result.isError, JSON.stringify(a3));
    assert.equal(billingLedger.getBalance('consent-agent', { nowMs: now }).paidMicros, 8_000);

    // 2nd call runs in 1-RT under mandate ($0.002 + $0.002 = $0.004 exact)
    const m2 = await mcpInvoke(
      baseUrl,
      { capability: 'web-search', params: { q: 'mandated-2' }, max_price_usd: 0.01 },
      { principal: 'consent-agent' }
    );
    assert.ok(!m2.result.isError, JSON.stringify(m2));
    assert.equal(m2.result._meta['io.402index/receipt'].mandated, true);
    assert.equal(billingLedger.getBalance('consent-agent', { nowMs: now }).paidMicros, 6_000);

    // 3rd call exceeds remaining $0.000 mandate -> asks consent again
    const m3 = await mcpInvoke(
      baseUrl,
      { capability: 'web-search', params: { q: 'over-mandate' }, max_price_usd: 0.01 },
      { principal: 'consent-agent' }
    );
    assert.equal(m3.result.resultType, 'input_required');
    // Decline to clean up
    await mcpInvoke(
      baseUrl,
      { capability: 'web-search', params: { q: 'over-mandate' }, max_price_usd: 0.01 },
      { principal: 'consent-agent', requestState: m3.result.requestState, inputResponses: { consent: { action: 'decline' } } }
    );
    assertReconciled(routerDb, 'consent-agent');
  });

  test('upstream 502 releases 100% AND records #439 refund_events triggering REFUND_ABUSE_CAP_EXCEEDED', async (t) => {
    const vendorRegistry = createVendorRegistry();
    vendorRegistry.register(makeZeroCogsSpec({ priceUsd: 0.002 }));

    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        return new Response(JSON.stringify({
          capability: 'web-search',
          routes: [{
            id: 'svc-zero-fail',
            name: 'Zero Search Fail',
            url: 'https://public.zero.example/search',
            protocol: 'x402',
            rails: ['x402'],
            health_status: 'healthy',
            http_method: 'GET',
            price_usd: 0.002,
            resale_tier: 'zero_cogs_public',
            wrapper_slug: 'zero-search',
            capabilities: ['web-search']
          }]
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('bad gateway', { status: 502 });
    };

    const { baseUrl, routerDb, billingLedger } = await startLedgerApp(
      t,
      { STRIPE_SECRET_KEY: '', ROUTER_MAX_DAILY_REFUND_COUNT: '2' },
      { vendorRegistry, fetchImpl }
    );

    billingLedger.creditAccount({
      accountId: 'refund-agent',
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 20_000,
      refId: 'pack-ref'
    });
    grantMandate(routerDb, 'refund-agent', 1);

    for (let i = 0; i < 2; i++) {
      // Clear degraded between iterations so we exercise 2 upstream failures
      routerDb.prepare('DELETE FROM degraded_candidates').run();
      const res = await mcpInvoke(
        baseUrl,
        { capability: 'web-search', params: { q: `fail-${i}` }, max_price_usd: 0.01 },
        { principal: 'refund-agent' }
      );
      assert.equal(res.result.isError, true);
      assert.match(res.result.content[0].text, /UPSTREAM_FAILED/);
      assert.equal(billingLedger.getBalance('refund-agent').paidMicros, 20_000);
    }

    const refundCount = routerDb
      .prepare("SELECT COUNT(*) AS cnt FROM refund_events WHERE principal = 'refund-agent'")
      .get().cnt;
    assert.equal(refundCount, 2);

    // 3rd call blocked by REFUND_ABUSE_CAP_EXCEEDED
    routerDb.prepare('DELETE FROM degraded_candidates').run();
    const blocked = await mcpInvoke(
      baseUrl,
      { capability: 'web-search', params: { q: 'blocked' }, max_price_usd: 0.01 },
      { principal: 'refund-agent' }
    );
    assert.equal(blocked.result.isError, true);
    assert.match(blocked.result.content[0].text, /REFUND_ABUSE_CAP_EXCEEDED/);
    assertReconciled(routerDb, 'refund-agent');
  });

  test('failover: paid primary refunds exact unused delta; zero_cogs_trial primary skips real-COGS fallbacks', async (t) => {
    const vendorRegistry = createVendorRegistry();
    vendorRegistry.register(makeWholesaleSpec({ slug: 'wh-primary', priceUsd: 0.02, cogsUsd: 0.015 }));
    vendorRegistry.register(makeZeroCogsSpec({ slug: 'zero-fb', priceUsd: 0.005 }));
    vendorRegistry.register(makeZeroCogsSpec({ slug: 'zero-primary', priceUsd: 0.005 }));
    vendorRegistry.register(makeWholesaleSpec({ slug: 'wh-fb', priceUsd: 0.004, cogsUsd: 0.003 }));

    let whFbCalled = 0;
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/paid-failover/routes')) {
        return new Response(JSON.stringify({
          capability: 'paid-failover',
          routes: [{
            id: 'svc-wh-primary',
            name: 'WH Primary',
            url: 'https://wholesale.acme.example/search',
            protocol: 'x402',
            rails: ['x402'],
            health_status: 'healthy',
            http_method: 'GET',
            price_usd: 0.02,
            resale_tier: 'commercial_wholesale',
            wrapper_slug: 'wh-primary',
            capabilities: ['paid-failover'],
            fallbacks: [{
              id: 'svc-zero-fb',
              name: 'Zero FB',
              url: 'https://public.zero.example/search',
              protocol: 'x402',
              rails: ['x402'],
              health_status: 'healthy',
              http_method: 'GET',
              price_usd: 0.005,
              resale_tier: 'zero_cogs_public',
              wrapper_slug: 'zero-fb',
              capabilities: ['paid-failover'],
              hops: 1,
              priority: 1
            }]
          }]
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('/api/v1/capabilities/trial-failover/routes')) {
        return new Response(JSON.stringify({
          capability: 'trial-failover',
          routes: [{
            id: 'svc-zero-primary',
            name: 'Zero Primary',
            url: 'https://public.zero.example/search',
            protocol: 'x402',
            rails: ['x402'],
            health_status: 'healthy',
            http_method: 'GET',
            price_usd: 0.005,
            resale_tier: 'zero_cogs_public',
            wrapper_slug: 'zero-primary',
            capabilities: ['trial-failover'],
            fallbacks: [{
              id: 'svc-wh-fb',
              name: 'WH FB',
              url: 'https://wholesale.acme.example/search',
              protocol: 'x402',
              rails: ['x402'],
              health_status: 'healthy',
              http_method: 'GET',
              price_usd: 0.004,
              resale_tier: 'commercial_wholesale',
              wrapper_slug: 'wh-fb',
              capabilities: ['trial-failover'],
              hops: 1,
              priority: 1
            }]
          }]
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.startsWith('https://wholesale.acme.example/search')) {
        if (u.includes('q=trial-guard')) {
          whFbCalled += 1;
          return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response('primary 502', { status: 502 });
      }
      if (u.startsWith('https://public.zero.example/search')) {
        if (u.includes('q=trial-guard')) {
          return new Response('zero primary 502', { status: 502 });
        }
        return new Response(JSON.stringify({ ok: true, from: 'zero-fb' }), {
          status: 200, headers: { 'content-type': 'application/json' }
        });
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    };

    const { baseUrl, routerDb, billingLedger } = await startLedgerApp(
      t,
      { STRIPE_SECRET_KEY: '', VENDOR_KEY_WHOLESALE_SEARCH: 'test-key-wh' },
      { vendorRegistry, fetchImpl }
    );

    // Case A: Paid primary ($0.02) fails over to cheaper $0.005 fallback -> refunds $0.015 to paid
    billingLedger.creditAccount({
      accountId: 'paid-fo-agent',
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 30_000,
      refId: 'pack-fo'
    });
    grantMandate(routerDb, 'paid-fo-agent', 1);

    const resA = await mcpInvoke(
      baseUrl,
      { capability: 'paid-failover', params: { q: 'hello' }, max_price_usd: 0.05 },
      { principal: 'paid-fo-agent' }
    );
    assert.ok(!resA.result.isError, JSON.stringify(resA));
    assert.equal(resA.result._meta['io.402index/receipt'].charged_usd, 0.005);
    assert.equal(billingLedger.getBalance('paid-fo-agent').paidMicros, 25_000);
    assertReconciled(routerDb, 'paid-fo-agent');

    // Case B: zero_cogs_trial-funded primary 502 MUST skip real-COGS wholesale fallback
    billingLedger.creditAccount({
      accountId: 'trial-fo-agent',
      kind: 'trial_grant',
      bucket: 'zero_cogs_trial',
      amountMicros: 10_000,
      refId: 'trial-fo'
    });
    grantMandate(routerDb, 'trial-fo-agent', 1);

    const resB = await mcpInvoke(
      baseUrl,
      { capability: 'trial-failover', params: { q: 'trial-guard' }, max_price_usd: 0.05 },
      { principal: 'trial-fo-agent' }
    );
    assert.equal(resB.result.isError, true);
    assert.match(resB.result.content[0].text, /UPSTREAM_FAILED/);
    assert.equal(whFbCalled, 0, 'real-COGS fallback MUST NOT be called when primary used zero_cogs_trial');
    assert.equal(billingLedger.getBalance('trial-fo-agent').trialZeroCogsMicros, 10_000);
    assertReconciled(routerDb, 'trial-fo-agent');
  });

  test('depleted ledger account with cards row returns INSUFFICIENT_BALANCE (0 Stripe calls); legacy principal keeps $0.50 Stripe path', async (t) => {
    const vendorRegistry = createVendorRegistry();
    vendorRegistry.register(makeZeroCogsSpec({ priceUsd: 0.002 }));

    const billing = makeRecordingBilling();
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        return new Response(JSON.stringify({
          capability: 'web-search',
          routes: [{
            id: 'svc-zero',
            name: 'Zero Search',
            url: 'https://public.zero.example/search',
            protocol: 'x402',
            rails: ['x402'],
            health_status: 'healthy',
            http_method: 'GET',
            price_usd: 0.002,
            resale_tier: 'zero_cogs_public',
            wrapper_slug: 'zero-search',
            capabilities: ['web-search']
          }]
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const { baseUrl, routerDb, billingLedger } = await startLedgerApp(
      t,
      {},
      { vendorRegistry, fetchImpl, billing }
    );

    // Ledger account with 0 balance AND a cards row
    routerDb.prepare('INSERT INTO account_balances (account_id, paid_micros) VALUES (?, 0)').run('depleted-ledger');
    routerDb.prepare('INSERT INTO cards (principal, payment_method) VALUES (?, ?)').run('depleted-ledger', 'pm_card_visa');
    grantMandate(routerDb, 'depleted-ledger', 5);

    const resDepleted = await mcpInvoke(
      baseUrl,
      { capability: 'web-search', params: { q: 'hi' }, max_price_usd: 1.0 },
      { principal: 'depleted-ledger' }
    );
    assert.equal(resDepleted.result.isError, true);
    assert.match(resDepleted.result.content[0].text, /INSUFFICIENT_BALANCE/);
    assert.equal(billing.calls.authorize.length, 0, 'must NOT fall back to Stripe cards');

    // Legacy account (no account_balances row, has cards row) keeps $0.50 floor
    routerDb.prepare('INSERT INTO cards (principal, payment_method) VALUES (?, ?)').run('legacy-user', 'pm_card_visa');
    grantMandate(routerDb, 'legacy-user', 5);

    const resLegacy = await mcpInvoke(
      baseUrl,
      { capability: 'web-search', params: { q: 'hi' }, max_price_usd: 1.0 },
      { principal: 'legacy-user' }
    );
    assert.ok(!resLegacy.result.isError, JSON.stringify(resLegacy));
    assert.equal(resLegacy.result._meta['io.402index/receipt'].charged_usd, 0.5);
    assert.equal(billing.calls.authorize.length, 1);
    assert.equal(billing.calls.capture.length, 1);
    assert.equal(billingLedger.hasAccount('legacy-user'), false);
  });

  test('failure-injection: compensating rollback between SpendCapStore and BillingLedger on reserve and extend errors', async (t) => {
    const vendorRegistry = createVendorRegistry();
    vendorRegistry.register(makeZeroCogsSpec({ priceUsd: 0.002 }));

    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        return new Response(JSON.stringify({
          capability: 'web-search',
          routes: [{
            id: 'svc-zero',
            name: 'Zero Search',
            url: 'https://public.zero.example/search',
            protocol: 'x402',
            rails: ['x402'],
            health_status: 'healthy',
            http_method: 'GET',
            price_usd: 0.002,
            resale_tier: 'zero_cogs_public',
            wrapper_slug: 'zero-search',
            capabilities: ['web-search']
          }]
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const { baseUrl, routerDb, spendCapStore, billingLedger } = await startLedgerApp(
      t,
      { STRIPE_SECRET_KEY: '' },
      { vendorRegistry, fetchImpl }
    );

    billingLedger.creditAccount({
      accountId: 'fi-agent',
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 20_000,
      refId: 'pack-fi'
    });

    // 1) Inject failure in billingLedger.reserveFunds -> spendCapStore reservation MUST be rolled back
    const origReserve = billingLedger.reserveFunds;
    billingLedger.reserveFunds = () => {
      throw new Error('injected-ledger-reserve-failure');
    };
    const r1 = await mcpInvoke(
      baseUrl,
      { capability: 'web-search', params: { q: 'fi1' }, max_price_usd: 0.01 },
      { principal: 'fi-agent' }
    );
    billingLedger.reserveFunds = origReserve;
    assert.ok(r1.error || r1.result?.isError);
    const pendingSpend1 = routerDb
      .prepare("SELECT COUNT(*) AS cnt FROM spend_reservations WHERE principal = 'fi-agent' AND status = 'pending'")
      .get().cnt;
    assert.equal(pendingSpend1, 0, 'spendCapStore reservation must be rolled back when ledger reserve fails');

    // 2) Inject failure in spendCapStore.extendReservation on retry -> billingLedger reservation MUST be released
    const c2 = await mcpInvoke(
      baseUrl,
      { capability: 'web-search', params: { q: 'fi2' }, max_price_usd: 0.01 },
      { principal: 'fi-agent' }
    );
    assert.equal(c2.result.resultType, 'input_required');
    assert.equal(billingLedger.getBalance('fi-agent').paidMicros, 18_000);

    const origExtendCap = spendCapStore.extendReservation.bind(spendCapStore);
    spendCapStore.extendReservation = async () => {
      throw new Error('injected-spendcap-extend-failure');
    };
    const r2 = await mcpInvoke(
      baseUrl,
      { capability: 'web-search', params: { q: 'fi2' }, max_price_usd: 0.01 },
      {
        principal: 'fi-agent',
        requestState: c2.result.requestState,
        inputResponses: { consent: { action: 'accept', content: { approve: true } } }
      }
    );
    spendCapStore.extendReservation = origExtendCap;
    assert.ok(r2.error || r2.result?.isError);
    assert.equal(billingLedger.getBalance('fi-agent').paidMicros, 20_000, 'ledger must be released when spendCap extend fails');

    // 3) Inject failure in billingLedger.extendReservation on retry -> spendCapStore reservation MUST be released
    const c3 = await mcpInvoke(
      baseUrl,
      { capability: 'web-search', params: { q: 'fi3' }, max_price_usd: 0.01 },
      { principal: 'fi-agent' }
    );
    assert.equal(c3.result.resultType, 'input_required');
    const origExtendLedger = billingLedger.extendReservation;
    billingLedger.extendReservation = () => {
      throw new Error('injected-ledger-extend-failure');
    };
    const r3 = await mcpInvoke(
      baseUrl,
      { capability: 'web-search', params: { q: 'fi3' }, max_price_usd: 0.01 },
      {
        principal: 'fi-agent',
        requestState: c3.result.requestState,
        inputResponses: { consent: { action: 'accept', content: { approve: true } } }
      }
    );
    billingLedger.extendReservation = origExtendLedger;
    assert.ok(r3.error || r3.result?.isError);
    const pendingSpend3 = routerDb
      .prepare("SELECT COUNT(*) AS cnt FROM spend_reservations WHERE principal = 'fi-agent' AND status = 'pending'")
      .get().cnt;
    assert.equal(pendingSpend3, 0, 'spendCapStore must be released when ledger extend fails');
    assert.equal(billingLedger.getBalance('fi-agent').paidMicros, 20_000);
    assertReconciled(routerDb, 'fi-agent');
  });
});

// =========================================================================
// 5. Real Concurrency & Multi-Connection SQLite Contention Tests
// =========================================================================

describe('5. Concurrency & multi-connection SQLite BEGIN IMMEDIATE contention', () => {
  test('barrier-synchronized 5 concurrent /mcp invokes against balance for 2: exactly 2 succeed, 3 fail INSUFFICIENT_BALANCE', async (t) => {
    const vendorRegistry = createVendorRegistry();
    vendorRegistry.register(makeZeroCogsSpec({ priceUsd: 0.005 }));

    let arrived = 0;
    let releaseBarrier;
    const barrier = new Promise((resolve) => {
      releaseBarrier = resolve;
    });

    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        arrived += 1;
        if (arrived >= 5) releaseBarrier();
        await barrier;
        return new Response(JSON.stringify({
          capability: 'web-search',
          routes: [{
            id: 'svc-zero',
            name: 'Zero Search',
            url: 'https://public.zero.example/search',
            protocol: 'x402',
            rails: ['x402'],
            health_status: 'healthy',
            http_method: 'GET',
            price_usd: 0.005,
            resale_tier: 'zero_cogs_public',
            wrapper_slug: 'zero-search',
            capabilities: ['web-search']
          }]
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const { baseUrl, routerDb, billingLedger } = await startLedgerApp(
      t,
      { STRIPE_SECRET_KEY: '' },
      { vendorRegistry, fetchImpl }
    );

    // Balance covers exactly 2 calls of $0.005 (10_000 micros) + 1_000 micros leftover
    billingLedger.creditAccount({
      accountId: 'race-agent',
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 11_000,
      refId: 'pack-race'
    });
    grantMandate(routerDb, 'race-agent', 1);

    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        mcpInvoke(
          baseUrl,
          { capability: 'web-search', params: { q: `race-${i}` }, max_price_usd: 0.05 },
          { principal: 'race-agent' }
        )
      )
    );

    const successes = results.filter((r) => !r.error && !r.result?.isError);
    const insuff = results.filter(
      (r) => r.result?.isError && /INSUFFICIENT_BALANCE/.test(r.result.content?.[0]?.text ?? '')
    );

    assert.equal(successes.length, 2, `expected exactly 2 successes, got ${successes.length}`);
    assert.equal(insuff.length, 3, `expected exactly 3 INSUFFICIENT_BALANCE, got ${insuff.length}`);
    const bal = billingLedger.getBalance('race-agent');
    assert.equal(bal.paidMicros, 1_000);
    assertReconciled(routerDb, 'race-agent');
  });

  test('multi-connection file-backed SQLite contention across parallel worker threads serializes cleanly via BEGIN IMMEDIATE with zero negative balances', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ws6-multiconn-'));
    const dbPath = join(dir, 'router.db');
    const db1 = openRouterDb(dir);

    try {
      const ledger1 = createBillingLedger(db1);
      // Fund 50_000 micros -> exactly 10 reservations of 5_000 can succeed across all concurrent threads
      ledger1.creditAccount({
        accountId: 'shared-acct',
        kind: 'credit_pack',
        bucket: 'paid',
        amountMicros: 50_000,
        refId: 'pack-shared'
      });

      const ledgerUrl = new URL('../dist/billing/ledger.js', import.meta.url).href;
      const workerCode = `
        import { parentPort, workerData } from 'node:worker_threads';
        import Database from 'better-sqlite3';
        import { createBillingLedger, LedgerError } from ${JSON.stringify(ledgerUrl)};

        const db = new Database(workerData.dbPath);
        db.pragma('busy_timeout = 5000');
        const ledger = createBillingLedger(db);
        let ok = 0;
        let insuff = 0;
        const errors = [];
        for (let i = 0; i < workerData.attempts; i++) {
          const refId = 'w-' + workerData.workerId + '-' + i;
          try {
            ledger.reserveFunds({
              accountId: 'shared-acct',
              amountMicros: 5000,
              refId,
              allowZeroCogsTrial: false,
              ttlMs: 60000,
              nowMs: 10000 + i
            });
            ledger.commitReservation({ refId, actualMicros: 5000, nowMs: 20000 + i });
            ok += 1;
          } catch (err) {
            if (err instanceof LedgerError && err.code === 'INSUFFICIENT_BALANCE') {
              insuff += 1;
            } else {
              errors.push(String(err));
            }
          }
        }
        db.close();
        parentPort.postMessage({ ok, insuff, errors });
      `;

      const spawnWorker = (workerId) =>
        new Promise((resolve, reject) => {
          const w = new Worker(workerCode, {
            eval: true,
            workerData: { dbPath, workerId, attempts: 12 }
          });
          w.once('message', resolve);
          w.once('error', reject);
        });

      const results = await Promise.all([spawnWorker(1), spawnWorker(2)]);
      for (const r of results) {
        assert.deepEqual(r.errors, [], `unexpected SQLite errors under contention: ${r.errors.join('; ')}`);
      }
      const totalOk = results.reduce((sum, r) => sum + r.ok, 0);
      const totalInsuff = results.reduce((sum, r) => sum + r.insuff, 0);
      assert.equal(totalOk, 10);
      assert.equal(totalInsuff, 14);

      const bal = ledger1.getBalance('shared-acct', { nowMs: 30_000 });
      assert.equal(bal.paidMicros, 0);
      assertReconciled(db1, 'shared-acct');
    } finally {
      db1.close();
    }
  });
});
