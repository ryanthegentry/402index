import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Stripe from 'stripe';

import { loadConfig } from '../dist/config.js';
import { openRouterDb } from '../dist/db.js';
import { createRouterApp } from '../dist/index.js';
import { sanitizeBackupText, secretEnvFromConfig } from '../dist/backup.js';
import { issueToken, issueVerificationKey } from '../dist/auth.js';
import {
  BASE_USDC_ADDRESS,
  BASE_X402_NETWORK,
  extractX402SettlementTxHash,
  parseX402FromResponse
} from '../dist/challenge-x402.js';
import { createX402Settlement } from '../dist/settlement/x402.js';
import { createMockSignerProvider } from '../dist/settlement/signer.js';
import {
  CLOSED_LOOP_DAILY_CAP_MICROS,
  CLOSED_LOOP_MAX_BALANCE_MICROS,
  STRIPE_CREDIT_PACKS
} from '../dist/billing/stripe-plans.js';

const TEST_STATE_KEY = '44'.repeat(32);
const TEST_INTERNAL_SECRET = 'test-router-internal-secret-ws65';
const TEST_ADMIN_SECRET = 'test-router-admin-secret-ws65';
const TEST_WEBHOOK_SECRET = 'test-stripe-webhook-signing-secret-ws65';
const TEST_FACILITATOR_API_KEY = 'test-fac-key';
const SYNTHETIC_SK_TEST = 'sk_test_local-only';

// Checksummed non-zero EVM address (lowercase variant used for normalization tests)
const VALID_PAY_TO_LOWER = '0x85bdb78ad4c39565f767da6733a071f86baedb6b';
const VALID_PAY_TO_CHECKSUM = '0x85BdB78Ad4C39565F767da6733a071F86BAEDb6b';
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];
const PRIVATE_DNS = async () => [{ address: '10.0.0.42', family: 4 }];

const BASE_NOW_MS = Date.UTC(2026, 7, 1, 12, 0, 0);

function makeConfig(overrides = {}) {
  const dataDir = overrides.ROUTER_DATA_DIR ?? mkdtempSync(join(tmpdir(), 'ws6-x402-topup-'));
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
    const s = http.createServer({ maxHeaderSize: 64 * 1024 }, instance.app);
    s.listen(0, '127.0.0.1', () => resolve(s));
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

async function createAccount(baseUrl, _opts = {}) {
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

async function signChallengeFromResponse(res, { nowMs, maxUsd = 500 } = {}) {
  const bodyText = await res.text();
  const parsed = parseX402FromResponse({
    paymentRequiredHeader: res.headers.get('payment-required'),
    bodyText,
    networks: [BASE_X402_NETWORK],
    nowMs
  });
  const signer = createMockSignerProvider({
    basePrivateKey: `0x${'12'.repeat(32)}`
  });
  const adapter = createX402Settlement({ signer });
  const settled = await adapter.pay(parsed, { maxUsd, nowMs });
  return {
    parsed,
    bodyText,
    paymentSignature: settled.proof,
    payerAddress: await signer.getAddress('base')
  };
}

function makeStripeBillingDouble() {
  let customerSeq = 0;
  let sessionSeq = 0;
  const webhooksClient = new Stripe(SYNTHETIC_SK_TEST);
  return {
    customers: {
      async create() {
        customerSeq += 1;
        return { id: `cus_x402test_${customerSeq}` };
      }
    },
    checkout: {
      sessions: {
        async create(params) {
          sessionSeq += 1;
          const id = `cs_x402test_${sessionSeq}`;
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
        async create() {
          return { url: 'https://billing.stripe.com/p/session/test' };
        }
      }
    },
    billing: {
      meterEvents: {
        async create() {
          return { ok: true };
        }
      }
    },
    charges: {
      async retrieve(id) {
        return { id };
      }
    },
    paymentIntents: {
      async retrieve(id) {
        return { id };
      }
    },
    webhooks: webhooksClient.webhooks
  };
}

function signStripeWebhook(payloadObj, secret = TEST_WEBHOOK_SECRET) {
  const payload = JSON.stringify(payloadObj);
  const header = Stripe.webhooks.generateTestHeaderString({
    payload,
    secret
  });
  return { payload, header };
}

describe('WS6-5: Feature-flagged POST /v1/billing/topup/x402', () => {
  describe('1. Config & Boot Safety', () => {
    test('boots cleanly by default with zero X402_* env vars and without FINTECH_COUNSEL_SIGNED_OFF', () => {
      const cfg = makeConfig({ NODE_ENV: 'production' });
      assert.equal(cfg.x402TopupEnabled, false);
      assert.equal(cfg.x402TopupPayTo, '');
      assert.equal(cfg.x402FacilitatorUrl, '');
      assert.equal(cfg.x402FacilitatorApiKey, '');
    });

    test('rejects invalid non-boolean X402_TOPUP_ENABLED values', () => {
      assert.throws(() => makeConfig({ X402_TOPUP_ENABLED: 'yes' }), /X402_TOPUP_ENABLED/);
      assert.throws(() => makeConfig({ X402_TOPUP_ENABLED: '1' }), /X402_TOPUP_ENABLED/);
    });

    test('X402_TOPUP_ENABLED=true rejects missing, zero, or malformed X402_TOPUP_PAY_TO', () => {
      assert.throws(
        () =>
          makeConfig({
            X402_TOPUP_ENABLED: 'true',
            X402_FACILITATOR_URL: 'https://facilitator.example.com'
          }),
        /X402_TOPUP_PAY_TO/
      );
      assert.throws(
        () =>
          makeConfig({
            X402_TOPUP_ENABLED: 'true',
            X402_TOPUP_PAY_TO: ZERO_ADDRESS,
            X402_FACILITATOR_URL: 'https://facilitator.example.com'
          }),
        /X402_TOPUP_PAY_TO/
      );
      assert.throws(
        () =>
          makeConfig({
            X402_TOPUP_ENABLED: 'true',
            X402_TOPUP_PAY_TO: 'not-an-evm-address',
            X402_FACILITATOR_URL: 'https://facilitator.example.com'
          }),
        /X402_TOPUP_PAY_TO/
      );
    });

    test('X402_TOPUP_ENABLED=true rejects missing, invalid, or userinfo X402_FACILITATOR_URL', () => {
      assert.throws(
        () =>
          makeConfig({
            X402_TOPUP_ENABLED: 'true',
            X402_TOPUP_PAY_TO: VALID_PAY_TO_LOWER
          }),
        /X402_FACILITATOR_URL/
      );
      assert.throws(
        () =>
          makeConfig({
            X402_TOPUP_ENABLED: 'true',
            X402_TOPUP_PAY_TO: VALID_PAY_TO_LOWER,
            X402_FACILITATOR_URL: 'ftp://facilitator.example.com'
          }),
        /X402_FACILITATOR_URL/
      );
      assert.throws(
        () =>
          makeConfig({
            X402_TOPUP_ENABLED: 'true',
            X402_TOPUP_PAY_TO: VALID_PAY_TO_LOWER,
            X402_FACILITATOR_URL: 'https://user:pass@facilitator.example.com'
          }),
        /userinfo|X402_FACILITATOR_URL/i
      );
    });

    test('NODE_ENV=production enforces FINTECH_COUNSEL_SIGNED_OFF=true and HTTPS public facilitator URL', () => {
      // Missing counsel sign-off
      assert.throws(
        () =>
          makeConfig({
            NODE_ENV: 'production',
            X402_TOPUP_ENABLED: 'true',
            X402_TOPUP_PAY_TO: VALID_PAY_TO_LOWER,
            X402_FACILITATOR_URL: 'https://facilitator.example.com'
          }),
        /FINTECH_COUNSEL_SIGNED_OFF/
      );
      // HTTP facilitator in production
      assert.throws(
        () =>
          makeConfig({
            NODE_ENV: 'production',
            FINTECH_COUNSEL_SIGNED_OFF: 'true',
            X402_TOPUP_ENABLED: 'true',
            X402_TOPUP_PAY_TO: VALID_PAY_TO_LOWER,
            X402_FACILITATOR_URL: 'http://facilitator.example.com'
          }),
        /https|X402_FACILITATOR_URL/i
      );
      // Private IP facilitator in production
      assert.throws(
        () =>
          makeConfig({
            NODE_ENV: 'production',
            FINTECH_COUNSEL_SIGNED_OFF: 'true',
            X402_TOPUP_ENABLED: 'true',
            X402_TOPUP_PAY_TO: VALID_PAY_TO_LOWER,
            X402_FACILITATOR_URL: 'https://127.0.0.1:8443'
          }),
        /blocked|private|X402_FACILITATOR_URL/i
      );
      // Valid production config passes and normalizes payTo + strips trailing slashes
      const prodCfg = makeConfig({
        NODE_ENV: 'production',
        FINTECH_COUNSEL_SIGNED_OFF: 'true',
        X402_TOPUP_ENABLED: 'true',
        X402_TOPUP_PAY_TO: VALID_PAY_TO_LOWER,
        X402_FACILITATOR_URL: 'https://facilitator.example.com///',
        X402_FACILITATOR_API_KEY: `  ${TEST_FACILITATOR_API_KEY}  `
      });
      assert.equal(prodCfg.x402TopupEnabled, true);
      assert.equal(prodCfg.x402TopupPayTo, VALID_PAY_TO_CHECKSUM);
      assert.equal(prodCfg.x402FacilitatorUrl, 'https://facilitator.example.com');
      assert.equal(prodCfg.x402FacilitatorApiKey, TEST_FACILITATOR_API_KEY);
    });

    test('createRouterApp enforces assertX402TopupBootSafety even if config is mutated', () => {
      const cfg = makeConfig();
      cfg.x402TopupEnabled = true;
      cfg.x402TopupPayTo = ZERO_ADDRESS;
      cfg.x402FacilitatorUrl = 'https://facilitator.example.com';
      assert.throws(() => createRouterApp(cfg), /X402_TOPUP_PAY_TO/);
    });
  });

  describe('2. Default Disabled Route Short-Circuit', () => {
    test('returns 403 FEATURE_DISABLED with Cache-Control: no-store before auth, rate limit, or body validation', async () => {
      const router = await startRouter(
        {},
        { x402TopupRateLimit: { maxRequests: 1, windowMs: 60_000 } }
      );
      try {
        for (let i = 0; i < 3; i += 1) {
          const res = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pack_id: 'invalid_pack' })
          });
          assert.equal(res.status, 403);
          assert.equal(res.headers.get('cache-control'), 'no-store');
          assert.deepEqual(await res.json(), { ok: false, error: 'FEATURE_DISABLED' });
        }
      } finally {
        await router.close();
      }
    });
  });

  describe('3. Auth, Kill Switch & Pack Validation', () => {
    test('enforces strict Bearer auth regardless of ROUTER_AUTH_MODE, rejects cookies and 402r_*, accepts session and vk_macaroon, enforces frozen & kill switch', async () => {
      let nowMs = BASE_NOW_MS;
      const router = await startRouter(
        {
          ROUTER_AUTH_MODE: 'off',
          X402_TOPUP_ENABLED: 'true',
          X402_TOPUP_PAY_TO: VALID_PAY_TO_LOWER,
          X402_FACILITATOR_URL: 'https://facilitator.example.com'
        },
        {
          nowMs: () => nowMs
        }
      );
      try {
        const acct = await createAccount(router.baseUrl, {
          github_id: 'gh-x402-auth-1',
          github_login: 'x402auth1',
          email: 'x402auth1@example.com'
        });
        const sessionToken = acct.session.token;
        const accountId = acct.account.account_id;
        const minted = await mintKey(router.baseUrl, accountId);

        // Verify stored root_secret is AES-256-GCM encrypted
        const vkRow = router.routerDb
          .prepare('SELECT root_secret FROM verification_keys WHERE vk_id = ?')
          .get(minted.vk_id);
        assert.ok(vkRow.root_secret.startsWith('enc:v1:'));

        // Missing auth rejected even with ROUTER_AUTH_MODE=off
        const noAuthRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pack_id: 'pack_10' })
        });
        assert.equal(noAuthRes.status, 401);
        assert.equal(noAuthRes.headers.get('cache-control'), 'no-store');

        // Cookie-only auth rejected
        const cookieRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: `session=${sessionToken}`
          },
          body: JSON.stringify({ pack_id: 'pack_10' })
        });
        assert.equal(cookieRes.status, 401);

        // Legacy 402r_* token rejected
        const legacyToken = issueToken(router.routerDb, accountId);
        const legacyRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${legacyToken}`
          },
          body: JSON.stringify({ pack_id: 'pack_10' })
        });
        assert.equal(legacyRes.status, 401);

        // vk_macaroon for non-account principal rejected
        const nonAcctVk = issueVerificationKey(router.routerDb, 'legacy-principal-name', {
          encryptionKeyHex: TEST_STATE_KEY
        });
        const nonAcctRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${nonAcctVk.token}`
          },
          body: JSON.stringify({ pack_id: 'pack_10' })
        });
        assert.equal(nonAcctRes.status, 401);

        // Session token succeeds (returns 402 challenge)
        const sessRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${sessionToken}`
          },
          body: JSON.stringify({ pack_id: 'pack_10' })
        });
        assert.equal(sessRes.status, 402);

        // vk_macaroon token succeeds (returns 402 challenge)
        const vkRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${minted.token}`
          },
          body: JSON.stringify({ pack_id: 'pack_25' })
        });
        assert.equal(vkRes.status, 402);

        // Invalid pack_id / arbitrary amount rejected with 400 INVALID_PACK
        for (const badBody of [
          { pack_id: 'pack_50' },
          { pack_id: 'pack_10', amount_usd: 10 },
          { pack_id: 'pack_10', amount: '10000000' },
          { amount_micros: 10000000 },
          ['pack_10']
        ]) {
          const badRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${sessionToken}`
            },
            body: JSON.stringify(badBody)
          });
          assert.equal(badRes.status, 400, `expected 400 for ${JSON.stringify(badBody)}`);
          assert.deepEqual(await badRes.json(), { ok: false, error: 'INVALID_PACK' });
        }

        // Kill switch on vk blocks vk_macaroon but not session; principal kill switch blocks both
        await router.spendCapStore.setKillSwitch({
          scope: `vk:${minted.vk_id}`,
          active: true,
          reason: 'compromised_key',
          actor: 'test',
          nowMs
        });
        const killedVkRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${minted.token}`
          },
          body: JSON.stringify({ pack_id: 'pack_10' })
        });
        assert.equal(killedVkRes.status, 403);
        assert.deepEqual(await killedVkRes.json(), { ok: false, error: 'ACCOUNT_KILLED' });

        await router.spendCapStore.setKillSwitch({
          scope: `principal:${accountId}`,
          active: true,
          reason: 'abuse',
          actor: 'test',
          nowMs
        });
        const killedSessRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${sessionToken}`
          },
          body: JSON.stringify({ pack_id: 'pack_10' })
        });
        assert.equal(killedSessRes.status, 403);
        assert.deepEqual(await killedSessRes.json(), { ok: false, error: 'ACCOUNT_KILLED' });

        // Clear kill switch, then freeze account -> 403 ACCOUNT_FROZEN for both creds
        await router.spendCapStore.setKillSwitch({
          scope: `principal:${accountId}`,
          active: false,
          nowMs
        });
        await router.spendCapStore.setKillSwitch({
          scope: `vk:${minted.vk_id}`,
          active: false,
          nowMs
        });
        router.routerDb
          .prepare('UPDATE accounts SET frozen_at_ms = ?, frozen_reason = ? WHERE account_id = ?')
          .run(nowMs, 'manual_freeze', accountId);

        for (const cred of [sessionToken, minted.token]) {
          const frozenRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${cred}`
            },
            body: JSON.stringify({ pack_id: 'pack_10' })
          });
          assert.equal(frozenRes.status, 403);
          assert.deepEqual(await frozenRes.json(), { ok: false, error: 'ACCOUNT_FROZEN' });
        }
      } finally {
        await router.close();
      }
    });
  });

  describe('4. Full x402 v2 Round-Trip, Settlement & Ledger Reconciliation', () => {
    test('issues x402 v2 Base USDC challenge, settles via facilitator, credits ledger, returns PAYMENT-RESPONSE', async () => {
      let nowMs = BASE_NOW_MS;
      const settleCalls = [];
      const rawMixedTxHash = `0xAbCd${'eF01'.repeat(15)}`;
      const router = await startRouter(
        {
          X402_TOPUP_ENABLED: 'true',
          X402_TOPUP_PAY_TO: VALID_PAY_TO_LOWER,
          X402_FACILITATOR_URL: 'https://facilitator.example.com'
        },
        {
          nowMs: () => nowMs,
          x402Facilitator: {
            async settle(params) {
              settleCalls.push(params);
              return {
                success: true,
                transaction: rawMixedTxHash,
                network: BASE_X402_NETWORK,
                payer: params.paymentPayload.payload.authorization.from
              };
            }
          }
        }
      );

      try {
        const acct = await createAccount(router.baseUrl, {
          github_id: 'gh-x402-rt-1',
          github_login: 'x402rt1',
          email: 'x402rt1@example.com'
        });
        const sessionToken = acct.session.token;
        const accountId = acct.account.account_id;

        // 1. Unpaid 402 challenge
        const challengeRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${sessionToken}`
          },
          body: JSON.stringify({ pack_id: 'pack_25' })
        });
        assert.equal(challengeRes.status, 402);
        assert.equal(challengeRes.headers.get('cache-control'), 'no-store');
        assert.ok(challengeRes.headers.get('payment-required'));

        const { parsed, bodyText, paymentSignature, payerAddress } = await signChallengeFromResponse(
          challengeRes,
          { nowMs, maxUsd: 100 }
        );
        const bodyJson = JSON.parse(bodyText);
        assert.equal(bodyJson.x402Version, 2);
        assert.equal(parsed.network, BASE_X402_NETWORK);
        assert.equal(parsed.asset, BASE_USDC_ADDRESS);
        assert.equal(parsed.amount, String(STRIPE_CREDIT_PACKS.pack_25.amountMicros));
        assert.equal(parsed.payTo, VALID_PAY_TO_CHECKSUM);
        assert.deepEqual(parsed.extra, { name: 'USD Coin', version: '2' });

        // 2. Paid request with PAYMENT-SIGNATURE
        nowMs += 5_000;
        const paidRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${sessionToken}`,
            'PAYMENT-SIGNATURE': paymentSignature
          },
          body: JSON.stringify({ pack_id: 'pack_25' })
        });
        assert.equal(paidRes.status, 200);
        assert.equal(paidRes.headers.get('cache-control'), 'no-store');

        const txFromHeader = extractX402SettlementTxHash(paidRes.headers);
        assert.equal(txFromHeader, rawMixedTxHash.toLowerCase());

        const paidJson = await paidRes.json();
        assert.equal(paidJson.ok, true);
        assert.equal(paidJson.pack_id, 'pack_25');
        assert.equal(paidJson.amount_micros, 25_000_000);
        assert.equal(paidJson.tx_hash, rawMixedTxHash.toLowerCase());
        assert.equal(paidJson.network, BASE_X402_NETWORK);
        assert.equal(paidJson.asset, BASE_USDC_ADDRESS);
        assert.equal(paidJson.pay_to, VALID_PAY_TO_CHECKSUM);
        assert.equal(paidJson.payer, payerAddress);
        assert.equal(paidJson.balance.paid_micros, 25_000_000);

        // Verify facilitator received server-constructed paymentRequirements
        assert.equal(settleCalls.length, 1);
        assert.equal(settleCalls[0].x402Version, 2);
        assert.deepEqual(settleCalls[0].paymentRequirements, {
          scheme: 'exact',
          network: BASE_X402_NETWORK,
          asset: BASE_USDC_ADDRESS,
          amount: '25000000',
          payTo: VALID_PAY_TO_CHECKSUM,
          maxTimeoutSeconds: 300,
          extra: { name: 'USD Coin', version: '2' }
        });

        // Verify DB tables & deterministic timestamp
        const txRow = router.routerDb
          .prepare('SELECT * FROM x402_topup_txs WHERE tx_hash = ?')
          .get(rawMixedTxHash.toLowerCase());
        assert.ok(txRow);
        assert.equal(txRow.account_id, accountId);
        assert.equal(txRow.pack_id, 'pack_25');
        assert.equal(txRow.amount_micros, 25_000_000);
        assert.equal(txRow.status, 'credited');
        assert.equal(txRow.created_at_ms, nowMs);

        const ledgerRow = router.routerDb
          .prepare("SELECT * FROM billing_ledger_entries WHERE ref_id = ?")
          .get(`x402:topup:${rawMixedTxHash.toLowerCase()}`);
        assert.ok(ledgerRow);
        assert.equal(ledgerRow.kind, 'x402_topup');
        assert.equal(ledgerRow.bucket, 'paid');
        assert.equal(ledgerRow.amount_micros, 25_000_000);
        assert.equal(ledgerRow.created_at_ms, nowMs);

        assertLedgerReconciled(router.routerDb, accountId);
      } finally {
        await router.close();
      }
    });
  });

  describe('5. Tampering, Replay Resistance & SQLite CHECK Constraint', () => {
    test('rejects oversized/malformed/mismatched PAYMENT-SIGNATURE before facilitator, ignores tampered accepted extras, and blocks mixed-case same/cross-account replays', async () => {
      let nowMs = BASE_NOW_MS;
      const settleCalls = [];
      let nextSettleResult = null;
      const router = await startRouter(
        {
          X402_TOPUP_ENABLED: 'true',
          X402_TOPUP_PAY_TO: VALID_PAY_TO_CHECKSUM,
          X402_FACILITATOR_URL: 'https://facilitator.example.com'
        },
        {
          nowMs: () => nowMs,
          x402Facilitator: {
            async settle(params) {
              settleCalls.push(params);
              return nextSettleResult(params);
            }
          }
        }
      );

      try {
        const acctA = await createAccount(router.baseUrl, {
          github_id: 'gh-x402-tamp-a',
          github_login: 'x402tampa',
          email: 'x402tampa@example.com'
        });
        const acctB = await createAccount(router.baseUrl, {
          github_id: 'gh-x402-tamp-b',
          github_login: 'x402tampb',
          email: 'x402tampb@example.com'
        });
        const tokenA = acctA.session.token;
        const tokenB = acctB.session.token;

        // Direct SQLite CHECK constraint rejects uppercase tx_hash
        assert.throws(() => {
          router.routerDb
            .prepare(
              `INSERT INTO x402_topup_txs
                (tx_hash, account_id, pack_id, amount_micros, network, asset, pay_to, payer, status, created_at_ms)
               VALUES (?, ?, 'pack_10', 10000000, 'eip155:8453', ?, ?, NULL, 'credited', ?)`
            )
            .run(`0x${'AA'.repeat(32)}`, acctA.account.account_id, BASE_USDC_ADDRESS, VALID_PAY_TO_CHECKSUM, nowMs);
        }, /CHECK constraint failed/i);

        // Get valid signed payload for pack_10
        const chRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
          body: JSON.stringify({ pack_id: 'pack_10' })
        });
        assert.equal(chRes.status, 402);
        const { paymentSignature } = await signChallengeFromResponse(chRes, { nowMs });
        const validObj = JSON.parse(Buffer.from(paymentSignature, 'base64').toString('utf8'));
        const encode = (obj) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');

        // Oversized (> 16 KiB) & malformed headers
        const oversizedSig = 'A'.repeat(16 * 1024 + 10);
        for (const badHeader of [oversizedSig, '!!!not-base64!!!', '', Buffer.from('{bad json').toString('base64')]) {
          const r = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${tokenA}`,
              'PAYMENT-SIGNATURE': badHeader
            },
            body: JSON.stringify({ pack_id: 'pack_10' })
          });
          assert.equal(r.status, 400);
          assert.deepEqual(await r.json(), { ok: false, error: 'INVALID_PAYMENT_SIGNATURE' });
        }

        // Pre-validation rejects mismatched amount, payTo, asset, network, expired validBefore BEFORE facilitator
        const mutations = [
          (o) => { o.x402Version = 1; },
          (o) => { o.accepted.amount = '25000000'; },
          (o) => { o.payload.authorization.value = '25000000'; },
          (o) => { o.accepted.payTo = '0x1111111111111111111111111111111111111111'; },
          (o) => { o.payload.authorization.to = '0x1111111111111111111111111111111111111111'; },
          (o) => { o.accepted.asset = '0x1111111111111111111111111111111111111111'; },
          (o) => { o.accepted.network = 'eip155:1'; },
          (o) => { o.payload.authorization.validBefore = String(Math.floor(nowMs / 1000) - 1); },
          (o) => { o.payload.authorization.from = ZERO_ADDRESS; },
          (o) => { o.payload.authorization.nonce = '0x1234'; }
        ];
        for (const mutate of mutations) {
          const clone = structuredClone(validObj);
          mutate(clone);
          const r = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${tokenA}`,
              'PAYMENT-SIGNATURE': encode(clone)
            },
            body: JSON.stringify({ pack_id: 'pack_10' })
          });
          assert.equal(r.status, 400);
          assert.deepEqual(await r.json(), { ok: false, error: 'INVALID_PAYMENT_SIGNATURE' });
        }
        assert.equal(settleCalls.length, 0, 'facilitator must not be called on pre-validation failure');

        // Facilitator settlement rejection releases reservation and returns 402
        nextSettleResult = () => ({ success: false, errorReason: 'insufficient_funds' });
        const rejRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${tokenA}`,
            'PAYMENT-SIGNATURE': paymentSignature
          },
          body: JSON.stringify({ pack_id: 'pack_10' })
        });
        assert.equal(rejRes.status, 402);
        const pendingAfterRej = router.routerDb
          .prepare("SELECT COUNT(*) AS n FROM x402_topup_reservations WHERE status = 'pending'")
          .get().n;
        assert.equal(pendingAfterRej, 0);

        // Facilitator invalid tx_hash marks settlement uncertain, releases pending reservation, and returns 502
        const badTxChallenge = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
          body: JSON.stringify({ pack_id: 'pack_10' })
        });
        const { paymentSignature: badTxSig } = await signChallengeFromResponse(badTxChallenge, { nowMs });
        nextSettleResult = () => ({ success: true, transaction: '0xnotahash', network: BASE_X402_NETWORK });
        const badTxRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${tokenA}`,
            'PAYMENT-SIGNATURE': badTxSig
          },
          body: JSON.stringify({ pack_id: 'pack_10' })
        });
        assert.equal(badTxRes.status, 502);
        assert.equal(
          router.routerDb.prepare("SELECT COUNT(*) AS n FROM x402_topup_reservations WHERE status = 'pending'").get().n,
          0
        );

        // Tampered non-core accepted fields are ignored in server-constructed paymentRequirements
        const tamperedAccepted = structuredClone(validObj);
        tamperedAccepted.accepted.maxTimeoutSeconds = 999_999;
        tamperedAccepted.accepted.extra = { name: 'FakeCoin', version: '99' };
        tamperedAccepted.accepted.injected = 'evil';
        const txLower = `0x${'cd'.repeat(32)}`;
        nextSettleResult = () => ({ success: true, transaction: txLower, network: BASE_X402_NETWORK });
        const okRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${tokenA}`,
            'PAYMENT-SIGNATURE': encode(tamperedAccepted)
          },
          body: JSON.stringify({ pack_id: 'pack_10' })
        });
        assert.equal(okRes.status, 200);
        const lastCall = settleCalls[settleCalls.length - 1];
        assert.equal(lastCall.paymentRequirements.maxTimeoutSeconds, 300);
        assert.deepEqual(lastCall.paymentRequirements.extra, { name: 'USD Coin', version: '2' });
        assert.equal('injected' in lastCall.paymentRequirements, false);

        // Same-account mixed-case tx_hash replay (fresh nonce) -> 409 TX_ALREADY_CREDITED, zero double credit
        const replaySameChallenge = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
          body: JSON.stringify({ pack_id: 'pack_10' })
        });
        const { paymentSignature: replaySameSig } = await signChallengeFromResponse(replaySameChallenge, { nowMs });
        nextSettleResult = () => ({ success: true, transaction: `0x${'CD'.repeat(32)}`, network: BASE_X402_NETWORK });
        const replaySameRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${tokenA}`,
            'PAYMENT-SIGNATURE': replaySameSig
          },
          body: JSON.stringify({ pack_id: 'pack_10' })
        });
        assert.equal(replaySameRes.status, 409);
        assert.deepEqual(await replaySameRes.json(), { ok: false, error: 'TX_ALREADY_CREDITED' });
        assert.equal(router.billingLedger.getBalance(acctA.account.account_id, { nowMs }).paidMicros, 10_000_000);

        // Cross-account mixed-case tx_hash replay (fresh nonce) -> 409 TX_ALREADY_CREDITED, zero credit, no account_id leak
        const replayCrossChallenge = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenB}` },
          body: JSON.stringify({ pack_id: 'pack_10' })
        });
        const { paymentSignature: replayCrossSig } = await signChallengeFromResponse(replayCrossChallenge, { nowMs });
        const replayCrossRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${tokenB}`,
            'PAYMENT-SIGNATURE': replayCrossSig
          },
          body: JSON.stringify({ pack_id: 'pack_10' })
        });
        assert.equal(replayCrossRes.status, 409);
        const replayCrossText = await replayCrossRes.text();
        assert.deepEqual(JSON.parse(replayCrossText), { ok: false, error: 'TX_ALREADY_CREDITED' });
        assert.equal(replayCrossText.includes(acctA.account.account_id), false);
        assert.equal(router.billingLedger.getBalance(acctB.account.account_id, { nowMs }).paidMicros, 0);
        assertLedgerReconciled(router.routerDb, acctA.account.account_id);
        assertLedgerReconciled(router.routerDb, acctB.account.account_id);
      } finally {
        await router.close();
      }
    });
  });

  describe('6. Combined $2,000 Caps, Concurrency, Cross-Rail & Post-Settlement Races', () => {
    test('enforces rolling-24h cap across spendCapStore + Stripe + x402 and $2,000 stored-value balance cap across multi-day loads', async () => {
      let nowMs = BASE_NOW_MS;
      let txCounter = 0;
      const stripeDouble = makeStripeBillingDouble();
      const router = await startRouter(
        {
          STRIPE_TEST_BILLING_ENABLED: 'true',
          STRIPE_SECRET_KEY: SYNTHETIC_SK_TEST,
          STRIPE_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
          X402_TOPUP_ENABLED: 'true',
          X402_TOPUP_PAY_TO: VALID_PAY_TO_CHECKSUM,
          X402_FACILITATOR_URL: 'https://facilitator.example.com'
        },
        {
          nowMs: () => nowMs,
          stripeBillingImpl: stripeDouble,
          x402Facilitator: {
            async settle() {
              txCounter += 1;
              return {
                success: true,
                transaction: `0x${String(txCounter).padStart(64, '0')}`,
                network: BASE_X402_NETWORK
              };
            }
          }
        }
      );

      try {
        const acct = await createAccount(router.baseUrl, {
          github_id: 'gh-x402-caps-1',
          github_login: 'x402caps1',
          email: 'x402caps1@example.com'
        });
        const accountId = acct.account.account_id;
        const token = acct.session.token;

        // 1. Seed $1,000 Stripe credit_pack + $500 plan_allowance + $350 SpendCapStore usage + $100 open Stripe checkout = $1,950 used in rolling 24h
        router.billingLedger.creditAccount({
          accountId,
          kind: 'credit_pack',
          bucket: 'paid',
          amountMicros: 1_000_000_000,
          refId: 'stripe:checkout:seed_1',
          nowMs
        });
        router.billingLedger.creditAccount({
          accountId,
          kind: 'plan_allowance',
          bucket: 'paid',
          amountMicros: 500_000_000,
          refId: 'stripe:invoice:seed_2',
          nowMs
        });
        const spendRes = await router.spendCapStore.reserve({
          runId: 'run-cap-seed-1',
          principal: accountId,
          amountUsd: 350,
          nowMs
        });
        await router.spendCapStore.commit({
          runId: spendRes.runId,
          actualUsd: 350,
          nowMs
        });
        await router.stripePlans.createCheckoutSession({
          accountId,
          kind: 'credit_pack',
          itemId: 'pack_100',
          nowMs
        });

        // Remaining rolling 24h is $50 -> pack_100 rejected 409 DAILY_CLOSED_LOOP_CAP_EXCEEDED
        const overDaily = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ pack_id: 'pack_100' })
        });
        assert.equal(overDaily.status, 409);
        assert.deepEqual(await overDaily.json(), {
          ok: false,
          error: 'DAILY_CLOSED_LOOP_CAP_EXCEEDED'
        });

        // pack_25 ($25) succeeds
        const ch25 = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ pack_id: 'pack_25' })
        });
        assert.equal(ch25.status, 402);
        const { paymentSignature: sig25 } = await signChallengeFromResponse(ch25, { nowMs });
        const ok25 = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            'PAYMENT-SIGNATURE': sig25
          },
          body: JSON.stringify({ pack_id: 'pack_25' })
        });
        assert.equal(ok25.status, 200);

        // 2. Advance clock by 25 hours -> rolling-24h usage, open checkout & 24h session expire,
        //    paid balance is $1,525. Re-authenticate via 402a_ token and add $425 more -> $1,950 paid balance.
        nowMs += 25 * 60 * 60 * 1000;
        const day2LoginRes = await fetch(`${router.baseUrl}/internal/accounts/auth/token`, {
          method: 'POST',
          headers: internalHeaders(),
          body: JSON.stringify({ account_token: acct.account_token })
        });
        assert.equal(day2LoginRes.status, 200);
        const day2Token = (await day2LoginRes.json()).session.token;
        router.billingLedger.creditAccount({
          accountId,
          kind: 'credit_pack',
          bucket: 'paid',
          amountMicros: 425_000_000,
          refId: 'stripe:checkout:day2_1',
          nowMs
        });
        assert.equal(router.billingLedger.getBalance(accountId, { nowMs }).paidMicros, 1_950_000_000);

        // Rolling 24h is only $425, so daily cap has $1,575 room — but stored-value balance cap ($2,000) only has $50 room!
        const overBal = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${day2Token}` },
          body: JSON.stringify({ pack_id: 'pack_100' })
        });
        assert.equal(overBal.status, 409);
        assert.deepEqual(await overBal.json(), {
          ok: false,
          error: 'CLOSED_LOOP_BALANCE_CAP_EXCEEDED'
        });

        assert.equal(CLOSED_LOOP_DAILY_CAP_MICROS, 2_000_000_000);
        assert.equal(CLOSED_LOOP_MAX_BALANCE_MICROS, 2_000_000_000);
      } finally {
        await router.close();
      }
    });

    test('blocks concurrent parallel x402 top-ups and cross-rail Stripe Checkout past $2,000, and lazily expires stale x402 reservations', async () => {
      let nowMs = BASE_NOW_MS;
      let releaseSettle;
      let settleStarted;
      const settleStartedPromise = new Promise((resolve) => {
        settleStarted = resolve;
      });
      const settleGatePromise = new Promise((resolve) => {
        releaseSettle = resolve;
      });
      let txSeq = 0;

      const stripeDouble = makeStripeBillingDouble();
      const router = await startRouter(
        {
          STRIPE_TEST_BILLING_ENABLED: 'true',
          STRIPE_SECRET_KEY: SYNTHETIC_SK_TEST,
          STRIPE_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
          X402_TOPUP_ENABLED: 'true',
          X402_TOPUP_PAY_TO: VALID_PAY_TO_CHECKSUM,
          X402_FACILITATOR_URL: 'https://facilitator.example.com'
        },
        {
          nowMs: () => nowMs,
          stripeBillingImpl: stripeDouble,
          x402Facilitator: {
            async settle() {
              settleStarted();
              await settleGatePromise;
              txSeq += 1;
              return {
                success: true,
                transaction: `0x${'ab'.repeat(31)}${String(txSeq).padStart(2, '0')}`,
                network: BASE_X402_NETWORK
              };
            }
          }
        }
      );

      try {
        const acct = await createAccount(router.baseUrl, {
          github_id: 'gh-x402-conc-1',
          github_login: 'x402conc1',
          email: 'x402conc1@example.com'
        });
        const accountId = acct.account.account_id;
        const token = acct.session.token;

        // Seed $1,900 paid balance (only $100 remaining under cap)
        router.billingLedger.creditAccount({
          accountId,
          kind: 'credit_pack',
          bucket: 'paid',
          amountMicros: 1_900_000_000,
          refId: 'stripe:checkout:conc_seed',
          nowMs
        });

        const ch = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ pack_id: 'pack_100' })
        });
        assert.equal(ch.status, 402);
        const { paymentSignature: sig1 } = await signChallengeFromResponse(ch, { nowMs });

        // Launch first x402 $100 top-up (pauses inside facilitator /settle with pending reservation)
        const firstPromise = fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            'PAYMENT-SIGNATURE': sig1
          },
          body: JSON.stringify({ pack_id: 'pack_100' })
        });
        await settleStartedPromise;

        // While first is in-flight, billing summary subtracts pending x402 reservation from remaining_daily_cap_micros
        // while preserving open_checkout_loads_micros === 0
        const summary = await router.stripePlans.getAccountBillingSummary(accountId, nowMs);
        assert.equal(summary.open_checkout_loads_micros, 0);
        assert.equal(summary.remaining_daily_cap_micros, 0);

        // Concurrent second x402 top-up is rejected with 409
        const secondRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            'PAYMENT-SIGNATURE': sig1
          },
          body: JSON.stringify({ pack_id: 'pack_100' })
        });
        assert.equal(secondRes.status, 409);

        // Concurrent Stripe Checkout for $10 is ALSO rejected with 409!
        await assert.rejects(
          () =>
            router.stripePlans.createCheckoutSession({
              accountId,
              kind: 'credit_pack',
              itemId: 'pack_10',
              nowMs
            }),
          (err) => err.code === 'DAILY_CLOSED_LOOP_CAP_EXCEEDED' && err.status === 409
        );

        // Release first settlement -> completes 200
        releaseSettle();
        const firstRes = await firstPromise;
        assert.equal(firstRes.status, 200);
        assert.equal(router.billingLedger.getBalance(accountId, { nowMs }).paidMicros, 2_000_000_000);

        // Lazy expiry test: insert a stale pending x402 reservation directly on a fresh account
        const acct2 = await createAccount(router.baseUrl, {
          github_id: 'gh-x402-exp-1',
          github_login: 'x402exp1',
          email: 'x402exp1@example.com'
        });
        router.routerDb
          .prepare(
            `INSERT INTO x402_topup_reservations
              (reservation_id, account_id, pack_id, amount_micros, status, created_at_ms, expires_at_ms, completed_at_ms)
             VALUES ('x402res_stale_1', ?, 'pack_100', 100000000, 'pending', ?, ?, NULL)`
          )
          .run(acct2.account.account_id, nowMs, nowMs + 60_000);

        const sumBefore = await router.stripePlans.getAccountBillingSummary(acct2.account.account_id, nowMs);
        assert.equal(sumBefore.remaining_daily_cap_micros, 1_900_000_000);

        nowMs += 60_001;
        const sumAfter = await router.stripePlans.getAccountBillingSummary(acct2.account.account_id, nowMs);
        assert.equal(sumAfter.remaining_daily_cap_micros, 2_000_000_000);
        const staleRow = router.routerDb
          .prepare("SELECT status FROM x402_topup_reservations WHERE reservation_id = 'x402res_stale_1'")
          .get();
        assert.equal(staleRow.status, 'expired');
      } finally {
        await router.close();
      }
    });

    test('post-settlement out-of-band Stripe webhook cap push records over_cap_review without crediting ledger', async () => {
      let nowMs = BASE_NOW_MS;
      const stripeDouble = makeStripeBillingDouble();
      const txHash = `0x${'77'.repeat(32)}`;
      let onSettleHook;

      const router = await startRouter(
        {
          STRIPE_TEST_BILLING_ENABLED: 'true',
          STRIPE_SECRET_KEY: SYNTHETIC_SK_TEST,
          STRIPE_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
          X402_TOPUP_ENABLED: 'true',
          X402_TOPUP_PAY_TO: VALID_PAY_TO_CHECKSUM,
          X402_FACILITATOR_URL: 'https://facilitator.example.com'
        },
        {
          nowMs: () => nowMs,
          stripeBillingImpl: stripeDouble,
          x402Facilitator: {
            async settle() {
              if (onSettleHook) await onSettleHook();
              return { success: true, transaction: txHash, network: BASE_X402_NETWORK };
            }
          }
        }
      );

      try {
        const acct = await createAccount(router.baseUrl, {
          github_id: 'gh-x402-oob-1',
          github_login: 'x402oob1',
          email: 'x402oob1@example.com'
        });
        const accountId = acct.account.account_id;
        const token = acct.session.token;

        // Seed $1,850 paid balance -> $100 x402 pack fits at reservation time ($1,950 <= $2,000)
        router.billingLedger.creditAccount({
          accountId,
          kind: 'credit_pack',
          bucket: 'paid',
          amountMicros: 1_850_000_000,
          refId: 'stripe:checkout:oob_seed',
          nowMs
        });

        const ch = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ pack_id: 'pack_100' })
        });
        assert.equal(ch.status, 402);
        const { paymentSignature } = await signChallengeFromResponse(ch, { nowMs });

        // During /settle, an out-of-band credit arrives pushing balance to $1,950 (so +$100 > $2,000)
        onSettleHook = async () => {
          router.billingLedger.creditAccount({
            accountId,
            kind: 'credit_pack',
            bucket: 'paid',
            amountMicros: 100_000_000,
            refId: 'stripe:checkout:oob_race',
            nowMs
          });
        };

        const res = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            'PAYMENT-SIGNATURE': paymentSignature
          },
          body: JSON.stringify({ pack_id: 'pack_100' })
        });
        assert.equal(res.status, 409);
        const body = await res.json();
        assert.equal(body.ok, false);
        assert.equal(body.review_status, 'over_cap_review');
        assert.equal(body.tx_hash, txHash);

        const txRow = router.routerDb
          .prepare('SELECT status FROM x402_topup_txs WHERE tx_hash = ?')
          .get(txHash);
        assert.equal(txRow.status, 'over_cap_review');
        // Ledger NOT credited with x402_topup
        assert.equal(router.billingLedger.getBalance(accountId, { nowMs }).paidMicros, 1_950_000_000);
        assertLedgerReconciled(router.routerDb, accountId);
      } finally {
        await router.close();
      }
    });

    test('Stripe dispute freeze expires pending x402 reservations and post-settlement freeze records frozen_review without crediting ledger', async () => {
      let nowMs = BASE_NOW_MS;
      const stripeDouble = makeStripeBillingDouble();
      const txHash = `0x${'88'.repeat(32)}`;
      let onSettleHook;

      const router = await startRouter(
        {
          STRIPE_TEST_BILLING_ENABLED: 'true',
          STRIPE_SECRET_KEY: SYNTHETIC_SK_TEST,
          STRIPE_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
          X402_TOPUP_ENABLED: 'true',
          X402_TOPUP_PAY_TO: VALID_PAY_TO_CHECKSUM,
          X402_FACILITATOR_URL: 'https://facilitator.example.com'
        },
        {
          nowMs: () => nowMs,
          stripeBillingImpl: stripeDouble,
          x402Facilitator: {
            async settle() {
              if (onSettleHook) await onSettleHook();
              return { success: true, transaction: txHash, network: BASE_X402_NETWORK };
            }
          }
        }
      );

      try {
        const acct = await createAccount(router.baseUrl, {
          github_id: 'gh-x402-freeze-1',
          github_login: 'x402freeze1',
          email: 'x402freeze1@example.com'
        });
        const accountId = acct.account.account_id;
        const token = acct.session.token;

        const ch = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ pack_id: 'pack_10' })
        });
        assert.equal(ch.status, 402);
        const { paymentSignature } = await signChallengeFromResponse(ch, { nowMs });

        let sawExpiredDuringFreeze = false;
        onSettleHook = async () => {
          // Verify pending reservation exists before dispute webhook
          const before = router.routerDb
            .prepare("SELECT COUNT(*) AS n FROM x402_topup_reservations WHERE account_id = ? AND status = 'pending'")
            .get(accountId).n;
          assert.equal(before, 1);

          // Deliver Stripe charge.dispute.created webhook
          const evt = {
            id: 'evt_dispute_x402_1',
            type: 'charge.dispute.created',
            livemode: false,
            data: {
              object: {
                id: 'dp_x402_1',
                metadata: { account_id: accountId }
              }
            }
          };
          const { payload, header } = signStripeWebhook(evt);
          const whRes = await fetch(`${router.baseUrl}/webhooks/stripe`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Stripe-Signature': header },
            body: payload
          });
          assert.equal(whRes.status, 200);

          const expiredCount = router.routerDb
            .prepare("SELECT COUNT(*) AS n FROM x402_topup_reservations WHERE account_id = ? AND status = 'expired'")
            .get(accountId).n;
          sawExpiredDuringFreeze = expiredCount === 1;
        };

        const res = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            'PAYMENT-SIGNATURE': paymentSignature
          },
          body: JSON.stringify({ pack_id: 'pack_10' })
        });
        assert.equal(sawExpiredDuringFreeze, true, 'dispute webhook must expire pending x402 reservations');
        assert.equal(res.status, 403);
        assert.deepEqual(await res.json(), {
          ok: false,
          error: 'ACCOUNT_FROZEN',
          review_status: 'frozen_review',
          tx_hash: txHash
        });

        const txRow = router.routerDb
          .prepare('SELECT status FROM x402_topup_txs WHERE tx_hash = ?')
          .get(txHash);
        assert.equal(txRow.status, 'frozen_review');
        assert.equal(router.billingLedger.getBalance(accountId, { nowMs }).paidMicros, 0);
        assertLedgerReconciled(router.routerDb, accountId);
      } finally {
        await router.close();
      }
    });
  });

  describe('7. Facilitator HTTP Hardening, Secret Redaction & Rate Limiting', () => {
    test('sends Bearer X402_FACILITATOR_API_KEY, redacts it via sanitizeBackupText, blocks redirects/oversize/timeouts/production-SSRF, and enforces 429 rate limiting', async () => {
      let nowMs = BASE_NOW_MS;
      let fetchCalls = [];
      let fetchBehavior = null;

      const fakeFetch = async (url, init) => {
        fetchCalls.push({ url, init });
        return fetchBehavior(url, init);
      };

      const router = await startRouter(
        {
          X402_TOPUP_ENABLED: 'true',
          X402_TOPUP_PAY_TO: VALID_PAY_TO_CHECKSUM,
          X402_FACILITATOR_URL: 'https://facilitator.example.com',
          X402_FACILITATOR_API_KEY: TEST_FACILITATOR_API_KEY
        },
        {
          nowMs: () => nowMs,
          fetchImpl: fakeFetch,
          resolveDns: PUBLIC_DNS
        }
      );

      try {
        // Secret redaction check via backup.ts
        const redacted = sanitizeBackupText(
          `facilitator failed with key ${TEST_FACILITATOR_API_KEY}`,
          secretEnvFromConfig(router.config)
        );
        assert.equal(redacted.includes(TEST_FACILITATOR_API_KEY), false);
        assert.ok(redacted.includes('[REDACTED]'));

        const acct = await createAccount(router.baseUrl, {
          github_id: 'gh-x402-http-1',
          github_login: 'x402http1',
          email: 'x402http1@example.com'
        });
        const token = acct.session.token;

        const signFreshPack10 = async () => {
          const chRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ pack_id: 'pack_10' })
          });
          assert.equal(chRes.status, 402);
          return (await signChallengeFromResponse(chRes, { nowMs })).paymentSignature;
        };

        // 1. Happy path over HTTP client verifies Bearer auth header and URL
        const okSig = await signFreshPack10();
        const okTx = `0x${'99'.repeat(32)}`;
        fetchBehavior = async () =>
          new Response(JSON.stringify({ success: true, transaction: okTx, network: BASE_X402_NETWORK }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        const okRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            'PAYMENT-SIGNATURE': okSig
          },
          body: JSON.stringify({ pack_id: 'pack_10' })
        });
        assert.equal(okRes.status, 200);
        assert.equal(fetchCalls.length, 1);
        assert.equal(fetchCalls[0].url, 'https://facilitator.example.com/settle');
        assert.equal(fetchCalls[0].init.redirect, 'manual');
        const authHdr = fetchCalls[0].init.headers.Authorization ?? fetchCalls[0].init.headers.authorization;
        assert.equal(authHdr, `Bearer ${TEST_FACILITATOR_API_KEY}`);

        // 2. 3xx redirect blocked (502) and pending reservation released
        const redirSig = await signFreshPack10();
        fetchBehavior = async () =>
          new Response('', {
            status: 302,
            headers: { Location: 'https://evil.example.com/settle' }
          });
        const redirRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            'PAYMENT-SIGNATURE': redirSig
          },
          body: JSON.stringify({ pack_id: 'pack_10' })
        });
        assert.equal(redirRes.status, 502);

        // 3. Oversized (> 64 KiB) streaming response rejected (502) and stream canceled
        const bigSig = await signFreshPack10();
        let streamCanceled = false;
        fetchBehavior = async () => {
          let emitted = 0;
          const stream = new ReadableStream({
            pull(controller) {
              if (emitted >= 5) {
                controller.close();
                return;
              }
              emitted += 1;
              controller.enqueue(new Uint8Array(20 * 1024).fill(0x61));
            },
            cancel() {
              streamCanceled = true;
            }
          });
          return new Response(stream, {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        };
        const bigRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            'PAYMENT-SIGNATURE': bigSig
          },
          body: JSON.stringify({ pack_id: 'pack_10' })
        });
        assert.equal(bigRes.status, 502);
        assert.equal(streamCanceled, true, 'oversized facilitator response stream must be canceled');

        // 4. Error response containing API key is redacted
        const leakSig = await signFreshPack10();
        fetchBehavior = async () => {
          throw new Error(`upstream rejected secret ${TEST_FACILITATOR_API_KEY}`);
        };
        const leakRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            'PAYMENT-SIGNATURE': leakSig
          },
          body: JSON.stringify({ pack_id: 'pack_10' })
        });
        assert.equal(leakRes.status, 502);
        const leakText = await leakRes.text();
        assert.equal(leakText.includes(TEST_FACILITATOR_API_KEY), false);

        // 5. Timeout maps to 504
        const toSig = await signFreshPack10();
        fetchBehavior = async () => {
          const e = new Error('timed out');
          e.name = 'TimeoutError';
          throw e;
        };
        const toRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            'PAYMENT-SIGNATURE': toSig
          },
          body: JSON.stringify({ pack_id: 'pack_10' })
        });
        assert.equal(toRes.status, 504);

        assert.equal(
          router.routerDb.prepare("SELECT COUNT(*) AS n FROM x402_topup_reservations WHERE status = 'pending'").get().n,
          0
        );
      } finally {
        await router.close();
      }
    });

    test('blocks private DNS resolution in NODE_ENV=production via safeFetch before contacting facilitator', async () => {
      const prevNodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      let fetchInvoked = false;
      let router;
      try {
        router = await startRouter(
          {
            NODE_ENV: 'production',
            ROUTER_ACCESS_LOG: 'false',
            FINTECH_COUNSEL_SIGNED_OFF: 'true',
            X402_TOPUP_ENABLED: 'true',
            X402_TOPUP_PAY_TO: VALID_PAY_TO_CHECKSUM,
            X402_FACILITATOR_URL: 'https://facilitator.example.com'
          },
          {
            nowMs: () => BASE_NOW_MS,
            resolveDns: PRIVATE_DNS,
            fetchImpl: async () => {
              fetchInvoked = true;
              return new Response('{}', { status: 200 });
            }
          }
        );

        const acct = await createAccount(router.baseUrl, {
          github_id: 'gh-x402-ssrf-1',
          github_login: 'x402ssrf1',
          email: 'x402ssrf1@example.com'
        });
        const token = acct.session.token;

        const ch = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ pack_id: 'pack_10' })
        });
        assert.equal(ch.status, 402);
        const { paymentSignature } = await signChallengeFromResponse(ch, { nowMs: BASE_NOW_MS });

        const ssrfRes = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            'PAYMENT-SIGNATURE': paymentSignature
          },
          body: JSON.stringify({ pack_id: 'pack_10' })
        });
        assert.equal(ssrfRes.status, 502);
        assert.equal(fetchInvoked, false, 'fetchImpl must not be called when DNS resolves to private IP');
        assert.equal(
          router.routerDb.prepare("SELECT COUNT(*) AS n FROM x402_topup_reservations WHERE status = 'pending'").get().n,
          0
        );
      } finally {
        if (router) await router.close();
        if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = prevNodeEnv;
      }
    });

    test('enforces bounded fixed-window rate limiting with 429 and Retry-After', async () => {
      let nowMs = BASE_NOW_MS;
      const router = await startRouter(
        {
          X402_TOPUP_ENABLED: 'true',
          X402_TOPUP_PAY_TO: VALID_PAY_TO_CHECKSUM,
          X402_FACILITATOR_URL: 'https://facilitator.example.com'
        },
        {
          nowMs: () => nowMs,
          x402TopupRateLimit: { maxRequests: 2, windowMs: 60_000, maxBuckets: 100 }
        }
      );

      try {
        const acct = await createAccount(router.baseUrl, {
          github_id: 'gh-x402-rl-1',
          github_login: 'x402rl1',
          email: 'x402rl1@example.com'
        });
        const token = acct.session.token;

        // Per-IP limit: 2 allowed, 3rd returns 429 with Retry-After
        for (let i = 0; i < 2; i += 1) {
          const r = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
              'X-Forwarded-For': '203.0.113.10'
            },
            body: JSON.stringify({ pack_id: 'pack_10' })
          });
          assert.equal(r.status, 402);
        }
        const limitedIp = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            'X-Forwarded-For': '203.0.113.10'
          },
          body: JSON.stringify({ pack_id: 'pack_10' })
        });
        assert.equal(limitedIp.status, 429);
        assert.ok(Number(limitedIp.headers.get('retry-after')) >= 1);

        // Different IP for same account hits per-account limit (already used 2) -> 429
        const limitedAcct = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            'X-Forwarded-For': '203.0.113.11'
          },
          body: JSON.stringify({ pack_id: 'pack_10' })
        });
        assert.equal(limitedAcct.status, 429);
        assert.ok(Number(limitedAcct.headers.get('retry-after')) >= 1);

        // Advancing window resets both buckets
        nowMs += 60_001;
        const afterWindow = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            'X-Forwarded-For': '203.0.113.10'
          },
          body: JSON.stringify({ pack_id: 'pack_10' })
        });
        assert.equal(afterWindow.status, 402);
      } finally {
        await router.close();
      }
    });
  });
});
