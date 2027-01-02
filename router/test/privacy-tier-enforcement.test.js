import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { createRouterApp, buildServer } from '../dist/index.js';
import { loadConfig, resolveEffectivePrivacyTenantSalt } from '../dist/config.js';
import { openRouterDb } from '../dist/db.js';
import { issueVerificationKey, resolveToken } from '../dist/auth.js';
import {
  attenuateMacaroon,
  encodeCaveatBytes,
  MacaroonError,
  mintMacaroon,
  parseStrictPrivacyTier,
  PRIVACY_TIER_RANK,
  verifyMacaroon
} from '../dist/macaroon.js';
import { createAccountsService, parseStoredDeviceCaveats } from '../dist/accounts.js';
import { createBillingLedger } from '../dist/billing/ledger.js';
import { createBetaRedeemService } from '../dist/routes/beta-redeem.js';
import { createAdapterRegistry } from '../dist/settlement/index.js';
import { createZeroCogsSettlement } from '../dist/settlement/zero-cogs.js';
import { createVendorRegistry } from '../dist/vendors/registry.js';
import { DEFAULT_USER_AGENT } from '../dist/vendors/safe-fetch.js';
import {
  buildAnonymizedUpstreamHeaders,
  isForbiddenPrivacyHeaderName,
  sanitizePrivacyErrorText,
  stripUrlQueryAndFragment,
  UNIFORM_ROUTER_USER_AGENT
} from '../dist/privacy/headers.js';
import { deriveOpaqueVendorTenantId } from '../dist/privacy/tenant-id.js';
import { secretEnvFromConfig } from '../dist/backup.js';

const STATE_KEY = 'ab'.repeat(32);
const MESH_SECRET = 'test-privacy-mesh-secret-val';
const TEST_TENANT_SALT = 'test-privacy-tenant-salt-value-0123456789';
const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function makeX402ChallengeHeader(amountMicros = 10_000) {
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

function makeMppChallengeHeader(amountMicros = 10_000) {
  const reqObj = {
    amount: String(amountMicros),
    currency: '0x20c000000000000000000000b9537d11c60e8b50',
    recipient: '0x2222222222222222222222222222222222222222',
    methodDetails: { chainId: 4217 }
  };
  const reqB64 = Buffer.from(JSON.stringify(reqObj), 'utf8').toString('base64url');
  return `Payment id="mpp-chal-1", realm="api.tempo-provider.example", method="tempo", intent="charge", request="${reqB64}"`;
}

function makeMultiRailTestRegistry() {
  const registry = createAdapterRegistry();
  registry.register(createZeroCogsSettlement());
  registry.register({
    name: 'mock-l402',
    minSats: 1,
    rails: ['l402'],
    networks: ['*'],
    movesRealFunds: true,
    canSettle: (req) => req.rail === 'l402',
    payInvoice: async () => ({
      proof: '11'.repeat(32),
      proofKind: 'preimage',
      paidSats: 20,
      paidAmount: '20',
      feeSats: 1,
      durationMs: 2
    }),
    pay: async (req) => ({
      proof: '11'.repeat(32),
      proofKind: 'preimage',
      paidSats: req.amountSats ?? 20,
      paidAmount: String(req.amountSats ?? 20),
      feeSats: 1,
      durationMs: 2
    })
  });
  registry.register({
    name: 'mock-x402',
    minSats: 0,
    rails: ['x402'],
    networks: ['*'],
    movesRealFunds: true,
    canSettle: (req) => req.rail === 'x402',
    payInvoice: async () => {
      throw new Error('not l402');
    },
    pay: async (req) => ({
      proof: Buffer.from(JSON.stringify({ x402Version: 2, payload: { sig: '0xabc' } }), 'utf8').toString('base64'),
      proofKind: 'x402_payload',
      paidSats: 0,
      paidAmount: req.amount,
      feeSats: 0,
      durationMs: 2,
      txHash: '0x' + 'ab'.repeat(32)
    })
  });
  registry.register({
    name: 'mock-mpp',
    minSats: 0,
    rails: ['mpp'],
    networks: ['*'],
    movesRealFunds: true,
    canSettle: (req) => req.rail === 'mpp',
    payInvoice: async () => {
      throw new Error('not l402');
    },
    pay: async (req) => ({
      proof: 'Payment credential="mpp-cred-1"',
      proofKind: 'mpp_credential',
      paidSats: 0,
      paidAmount: req.amount,
      feeSats: 0,
      durationMs: 2,
      txHash: '0x' + 'cd'.repeat(32)
    })
  });
  return registry;
}

async function startRouter(t, { envOverrides = {}, overrides = {} } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'privacy-tier-test-'));
  const cfg = loadConfig({
    ROUTER_STATE_KEY: STATE_KEY,
    ROUTER_DATA_DIR: dataDir,
    ROUTER_AUTH_MODE: 'required',
    ROUTER_LEGACY_MODE: 'stateless',
    ROUTER_INTERNAL_SECRET: MESH_SECRET,
    ROUTER_RECEIPTS_ENABLED: 'true',
    SETTLEMENT_ADAPTER: 'mock',
    ...envOverrides
  });
  const router = createRouterApp(cfg, {
    resolveDns: PUBLIC_DNS,
    btcUsd: async () => 100_000,
    ...overrides
  });
  const server = await new Promise((resolve) => {
    const s = router.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await new Promise((r) => server.close(r));
    await router.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return { ...router, cfg, port, baseUrl };
}

function seedAccountAndKey(
  router,
  {
    accountId = 'acct_' + '11'.repeat(16),
    paidMicros = 5_000_000,
    stripeCustomerId = `cus_test_${accountId}`,
    keyOpts = {}
  } = {}
) {
  const now = Date.now();
  router.routerDb
    .prepare(
      `INSERT OR IGNORE INTO accounts (account_id, account_token_hash, stripe_customer_id, frozen_at_ms, created_at_ms, updated_at_ms)
       VALUES (?, NULL, ?, NULL, ?, ?)`
    )
    .run(accountId, stripeCustomerId, now, now);
  if (paidMicros > 0) {
    router.billingLedger.creditAccount({
      accountId,
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: paidMicros,
      refId: `seed:${accountId}:${now}:${Math.random()}`,
      nowMs: now
    });
  }
  const issued = issueVerificationKey(router.routerDb, accountId, {
    encryptionKeyHex: router.cfg.stateKeyHex,
    ...keyOpts
  });
  return { accountId, vkId: issued.vkId, token: issued.token };
}

async function mcpCall(baseUrl, token, method, params = {}, extraHeaders = {}) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...extraHeaders
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Math.floor(Math.random() * 100_000) + 1,
      method,
      params
    })
  });
  const text = await res.text();
  let parsed = null;
  if (res.headers.get('content-type')?.includes('text/event-stream')) {
    for (const line of text.split('\n')) {
      if (line.startsWith('data: ')) {
        parsed = JSON.parse(line.slice(6));
      }
    }
  } else if (text.trim().length > 0) {
    parsed = JSON.parse(text);
  }
  return { status: res.status, body: parsed, raw: text };
}

// =========================================================================
// 1. Macaroon privacy_tier caveat & key lifecycle
// =========================================================================

describe('privacy_tier macaroon caveat & key lifecycle (#613)', () => {
  test('parseStrictPrivacyTier validates strictly and throws MacaroonError on invalid/null', () => {
    assert.equal(parseStrictPrivacyTier('green'), 'green');
    assert.equal(parseStrictPrivacyTier(' YELLOW '), 'yellow');
    assert.equal(parseStrictPrivacyTier('Red'), 'red');
    assert.deepEqual(PRIVACY_TIER_RANK, { green: 0, yellow: 1, red: 2 });

    for (const bad of [null, undefined, '', '   ', 'blue', 'unrestricted', 123, {}]) {
      assert.throws(
        () => parseStrictPrivacyTier(bad),
        (err) => err instanceof MacaroonError && err.code === 'CAVEAT'
      );
    }
  });

  test('monotonic attenuation allows red -> yellow -> green and green -> green, rejects widening & unknown values', () => {
    const vkId = 'vk_testprivacy01';
    const rootSecretHex = '12'.repeat(32);
    const id = 'mac_01';

    assert.equal(encodeCaveatBytes({ type: 'privacy_tier', value: 'green' }), 'privacy_tier:green');

    const rootTok = mintMacaroon({
      vkId,
      rootSecretHex,
      id,
      caveats: [{ type: 'privacy_tier', value: 'red' }]
    });
    const yellowTok = attenuateMacaroon(rootTok, [{ type: 'privacy_tier', value: 'yellow' }]);
    const greenTok = attenuateMacaroon(yellowTok, [{ type: 'privacy_tier', value: 'green' }]);
    const idempotentGreen = attenuateMacaroon(greenTok, [{ type: 'privacy_tier', value: 'green' }]);

    const verified = verifyMacaroon(
      idempotentGreen,
      {
        vkId,
        rootSecretHex,
        maxUsdPerRun: null,
        maxUsdDaily: null,
        expiresAt: null,
        allowedCapabilities: null,
        allowedTiers: null,
        privacyTier: 'red'
      },
      { nowMs: 1_700_000_000_000 }
    );
    assert.equal(verified.privacyTier, 'green');

    // Widening rejections
    for (const [parent, nextTier] of [
      [greenTok, 'yellow'],
      [greenTok, 'red'],
      [yellowTok, 'red']
    ]) {
      assert.throws(
        () => attenuateMacaroon(parent, [{ type: 'privacy_tier', value: nextTier }]),
        (err) => err instanceof MacaroonError && err.code === 'MONOTONICITY'
      );
    }

    // Widening against rootKeyBounds.privacyTier in verifyMacaroon
    const yellowOnly = mintMacaroon({
      vkId,
      rootSecretHex,
      id: 'mac_02',
      caveats: [{ type: 'privacy_tier', value: 'yellow' }]
    });
    assert.throws(
      () =>
        verifyMacaroon(yellowOnly, {
          vkId,
          rootSecretHex,
          maxUsdPerRun: null,
          maxUsdDaily: null,
          expiresAt: null,
          allowedCapabilities: null,
          allowedTiers: null,
          privacyTier: 'green'
        }),
      (err) => err instanceof MacaroonError && err.code === 'MONOTONICITY'
    );

    // Unknown caveat value rejected
    assert.throws(
      () =>
        mintMacaroon({
          vkId,
          rootSecretHex,
          id: 'mac_03',
          caveats: [{ type: 'privacy_tier', value: 'purple' }]
        }),
      (err) => err instanceof MacaroonError && err.code === 'CAVEAT'
    );
  });

  test('corrupt verification_keys.privacy_tier fails closed in resolveToken and rotateKey; rotateKey & pollDeviceAuth preserve privacy_tier', (t) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'privacy-lifecycle-'));
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));
    const db = openRouterDb(dataDir);
    t.after(() => db.close());

    const billingLedger = createBillingLedger(db);
    const accounts = createAccountsService(db, {
      encryptionKeyHex: STATE_KEY,
      consolePublicUrl: 'https://402index.io',
      billingLedger,
      trialDedupPepper: 'test-dedup-pepper-privacy'
    });

    const created = accounts.createAnonymousAccount();
    const accountId = created.account.account_id;

    // Mint green key
    const minted = accounts.mintKey(accountId, { privacy_tier: 'green' });
    assert.equal(minted.privacy_tier, 'green');
    const resolved = resolveToken(db, `Bearer ${minted.token}`, { encryptionKeyHex: STATE_KEY });
    assert.equal(resolved?.privacyTier, 'green');

    // Rotate key preserves privacy_tier = 'green'
    const rotated = accounts.rotateKey(accountId, minted.vk_id);
    assert.equal(rotated.privacy_tier, 'green');
    const resolvedRotated = resolveToken(db, `Bearer ${rotated.token}`, { encryptionKeyHex: STATE_KEY });
    assert.equal(resolvedRotated?.privacyTier, 'green');

    // Corrupt DB value fails closed in resolveToken and rotateKey
    db.prepare('UPDATE verification_keys SET privacy_tier = ? WHERE vk_id = ?').run('corrupt_tier', rotated.vk_id);
    assert.equal(resolveToken(db, `Bearer ${rotated.token}`, { encryptionKeyHex: STATE_KEY }), null);
    assert.throws(() => accounts.rotateKey(accountId, rotated.vk_id));

    // RFC 8628 device auth preserves privacy_tier = 'green'
    const started = accounts.startDeviceAuth();
    accounts.approveDeviceAuth({
      user_code: started.user_code,
      account_id: accountId,
      privacy_tier: 'green'
    });
    const polled = accounts.pollDeviceAuth(started.device_code);
    assert.equal(polled.ok, true);
    const resolvedDevice = resolveToken(db, `Bearer ${polled.access_token}`, { encryptionKeyHex: STATE_KEY });
    assert.equal(resolvedDevice?.privacyTier, 'green');

    // parseStoredDeviceCaveats accepts both legacy 5-key JSON and new 6-key JSON
    const legacy5 = parseStoredDeviceCaveats(
      JSON.stringify({
        maxUsdPerRun: 1,
        maxUsdDaily: 5,
        expiresAt: null,
        allowedCapabilities: null,
        allowedTiers: null
      })
    );
    assert.equal(legacy5.privacyTier, null);

    const new6 = parseStoredDeviceCaveats(
      JSON.stringify({
        maxUsdPerRun: 1,
        maxUsdDaily: 5,
        expiresAt: null,
        allowedCapabilities: null,
        allowedTiers: null,
        privacyTier: 'green'
      })
    );
    assert.equal(new6.privacyTier, 'green');
  });

  test('ROUTER_DEFAULT_PRIVACY_TIER applies to mintKey (when omitted), pollDeviceAuth (when caveats_json null), github trial, and beta redeem', (t) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'privacy-default-tier-'));
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));
    const cfg = loadConfig({
      ROUTER_STATE_KEY: STATE_KEY,
      ROUTER_DATA_DIR: dataDir,
      TRIAL_DEDUP_PEPPER: 'test-pepper-default-tier',
      ROUTER_DEFAULT_PRIVACY_TIER: 'green'
    });
    assert.equal(cfg.defaultPrivacyTier, 'green');

    const db = openRouterDb(dataDir);
    t.after(() => db.close());
    const billingLedger = createBillingLedger(db);
    const accounts = createAccountsService(db, {
      encryptionKeyHex: STATE_KEY,
      consolePublicUrl: 'https://402index.io',
      billingLedger,
      trialDedupPepper: cfg.trialDedupPepper,
      defaultPrivacyTier: cfg.defaultPrivacyTier
    });

    const { account } = accounts.createAnonymousAccount();
    // Omitted privacy_tier uses default 'green'
    const defaulted = accounts.mintKey(account.account_id, {});
    assert.equal(defaulted.privacy_tier, 'green');
    // Explicit null overrides default to unrestricted
    const explicitUnrestricted = accounts.mintKey(account.account_id, { privacy_tier: null });
    assert.equal(explicitUnrestricted.privacy_tier, null);

    // GitHub trial inherits default 'green'
    const gh = accounts.claimEphemeralGithubTrial({
      github_id: '987654',
      github_profile: {
        type: 'User',
        created_at: '2020-01-01T00:00:00Z',
        public_repos: 5,
        followers: 3
      }
    });
    assert.equal(gh.ok, true);
    assert.equal(gh.key.privacy_tier, 'green');

    // Beta redeem inherits default 'green'
    const betaSvc = createBetaRedeemService({ db, config: cfg, billingLedger });
    const mintedInv = betaSvc.mintInvites({ count: 1 });
    assert.equal(mintedInv.ok, true);
    const redeemed = betaSvc.redeemInviteCode({ code: mintedInv.codes[0] });
    assert.equal(redeemed.ok, true);
    assert.equal(redeemed.key.privacy_tier, 'green');
  });
});

// =========================================================================
// 2. All 4 enforcement surfaces, failover, 403 vs 503, local fallback
// =========================================================================

describe('fail-closed privacy_tier enforcement across REST, MCP, failover & 403/503 (#613)', () => {
  test('REST /v1/discover, /v1/quote, /v1/invoke, /v1/route/*, /v1/account/balance and MCP 4 tools enforce privacy_tier=green fail-closed', async (t) => {
    const upstreamQuoteFetches = [];
    const indexDiscoverUrls = [];

    const mockFetch = async (url) => {
      const u = String(url);
      if (u.includes('/api/v2/discover') || u.includes('/api/v1/capabilities/')) {
        indexDiscoverUrls.push(u);
        const parsed = new URL(u);
        const reqTier = parsed.searchParams.get('privacy_tier');
        // Web-search has only yellow & null candidates (zero green)
        if (u.includes('web-search')) {
          if (reqTier === 'green') {
            return new Response(JSON.stringify({ routes: [], candidates: [] }), {
              status: 200,
              headers: { 'content-type': 'application/json' }
            });
          }
          const yellowCand = {
            id: 'yellow-search-1',
            name: 'Yellow Search',
            url: 'https://yellow-search.example/search',
            protocol: 'x402',
            rails: ['x402'],
            capabilities: ['web-search'],
            supply_tier: 'tier1_curated',
            privacy_tier: 'yellow',
            health_status: 'healthy',
            http_method: 'POST',
            price_usd: 0.01
          };
          return new Response(
            JSON.stringify({ routes: [yellowCand], candidates: [yellowCand] }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        // Unknown capability returns empty even unfiltered (tests 503 NO_CANDIDATES)
        if (u.includes('nonexistent-cap')) {
          return new Response(JSON.stringify({ routes: [], candidates: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        // General discover returns mixed tiers (green, yellow, red, null)
        const mixed = [
          {
            id: 'dir-green-1',
            name: 'Green Endpoint',
            url: 'https://green.example/api',
            protocol: 'x402',
            rails: ['x402'],
            capabilities: ['data-api'],
            supply_tier: 'tier1_curated',
            privacy_tier: 'green',
            health_status: 'healthy',
            http_method: 'GET',
            price_usd: 0.01
          },
          {
            id: 'dir-yellow-1',
            name: 'Yellow Endpoint',
            url: 'https://yellow.example/api',
            protocol: 'x402',
            rails: ['x402'],
            capabilities: ['data-api'],
            supply_tier: 'tier1_curated',
            privacy_tier: 'yellow',
            health_status: 'healthy',
            http_method: 'GET',
            price_usd: 0.01
          },
          {
            id: 'dir-null-1',
            name: 'Unclassified Endpoint',
            url: 'https://unclassified.example/api',
            protocol: 'x402',
            rails: ['x402'],
            capabilities: ['data-api'],
            supply_tier: 'tier1_curated',
            privacy_tier: null,
            health_status: 'healthy',
            http_method: 'GET',
            price_usd: 0.01
          }
        ];
        return new Response(JSON.stringify({ candidates: mixed, routes: mixed }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }

      if (u.includes('/api/v1/services?')) {
        return new Response(JSON.stringify({ services: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u.includes('/api/v1/services/dir-yellow-1/fallbacks')) {
        return new Response(JSON.stringify({ fallbacks: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u.includes('/api/v1/services/dir-yellow-1')) {
        return new Response(
          JSON.stringify({
            id: 'dir-yellow-1',
            name: 'Yellow Endpoint',
            url: 'https://yellow.example/api',
            protocol: 'x402',
            rails: ['x402'],
            capabilities: ['data-api'],
            supply_tier: 'tier1_curated',
            privacy_tier: 'yellow',
            health_status: 'healthy',
            http_method: 'GET',
            price_usd: 0.01
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/services/dir-green-1/fallbacks')) {
        return new Response(
          JSON.stringify({
            fallbacks: [
              {
                id: 'fb-yellow-1',
                name: 'Yellow Fallback',
                url: 'https://green.example/api',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['data-api'],
                supply_tier: 'tier1_curated',
                privacy_tier: 'yellow',
                health_status: 'healthy',
                http_method: 'GET',
                price_usd: 0.01,
                fallback_source: 'exact_url',
                hops: 1
              },
              {
                id: 'fb-green-1',
                name: 'Green Fallback',
                url: 'https://green.example/api',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['data-api'],
                supply_tier: 'tier1_curated',
                privacy_tier: 'green',
                health_status: 'healthy',
                http_method: 'GET',
                price_usd: 0.01,
                fallback_source: 'exact_url',
                hops: 1
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/services/dir-green-1')) {
        return new Response(
          JSON.stringify({
            id: 'dir-green-1',
            name: 'Green Endpoint',
            url: 'https://green.example/api',
            protocol: 'x402',
            rails: ['x402'],
            capabilities: ['data-api'],
            supply_tier: 'tier1_curated',
            privacy_tier: 'green',
            health_status: 'healthy',
            http_method: 'GET',
            price_usd: 0.01
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      // Any direct call to yellow/unclassified upstream URLs MUST NOT happen
      upstreamQuoteFetches.push(u);
      return new Response('should not be called', { status: 500 });
    };

    const srv = await startRouter(t, {
      overrides: {
        fetchImpl: mockFetch,
        registry: makeMultiRailTestRegistry()
      }
    });

    const greenAcct = seedAccountAndKey(srv, {
      accountId: 'acct_' + 'aa'.repeat(16),
      keyOpts: { privacyTier: 'green' }
    });

    // Balance exposes key.privacy_tier = 'green'
    const balRes = await fetch(`${srv.baseUrl}/v1/account/balance`, {
      headers: { Authorization: `Bearer ${greenAcct.token}` }
    });
    assert.equal(balRes.status, 200);
    const balBody = await balRes.json();
    assert.equal(balBody.key.privacy_tier, 'green');

    // MCP account_status exposes key.privacy_tier = 'green'
    const statusMcp = await mcpCall(srv.baseUrl, greenAcct.token, 'tools/call', {
      name: 'account_status',
      arguments: {}
    });
    assert.equal(statusMcp.status, 200);
    assert.equal(statusMcp.body.result.structuredContent.key.privacy_tier, 'green');

    // REST /v1/discover filters out yellow/null even if upstream returned mixed rows, and forwards ?privacy_tier=green
    const discRes = await fetch(`${srv.baseUrl}/v1/discover?capability=data-api`, {
      headers: { Authorization: `Bearer ${greenAcct.token}` }
    });
    assert.equal(discRes.status, 200);
    const discBody = await discRes.json();
    assert.ok(discBody.services.every((s) => s.privacy_tier === 'green'));
    assert.ok(discBody.services.some((s) => s.id === 'dir-green-1'));
    assert.ok(indexDiscoverUrls.some((u) => u.includes('privacy_tier=green')));

    // Explicit wider ?privacy_tier=yellow under green key -> 403 PRIVACY_TIER_FORBIDDEN
    const widerDisc = await fetch(`${srv.baseUrl}/v1/discover?privacy_tier=yellow`, {
      headers: { Authorization: `Bearer ${greenAcct.token}` }
    });
    assert.equal(widerDisc.status, 403);
    const widerBody = await widerDisc.json();
    assert.equal(widerBody.error, 'PRIVACY_TIER_FORBIDDEN');

    // MCP discover wider privacy_tier -> isError with PRIVACY_TIER_FORBIDDEN
    const mcpWider = await mcpCall(srv.baseUrl, greenAcct.token, 'tools/call', {
      name: 'discover',
      arguments: { privacy_tier: 'red' }
    });
    assert.equal(mcpWider.body.result.isError, true);
    assert.match(mcpWider.body.result.content[0].text, /PRIVACY_TIER_FORBIDDEN/);

    // REST /v1/quote on web-search (only yellow exists) -> 403 PRIVACY_TIER_FORBIDDEN, 0 upstream fetches, zero URL/ID leak
    const quoteRes = await fetch(`${srv.baseUrl}/v1/quote`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${greenAcct.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ capability: 'web-search', params: { query: 'bitcoin' } })
    });
    assert.equal(quoteRes.status, 403);
    const quoteBody = await quoteRes.json();
    assert.equal(quoteBody.error, 'PRIVACY_TIER_FORBIDDEN');
    assert.equal(JSON.stringify(quoteBody).includes('yellow-search.example'), false);
    assert.equal(JSON.stringify(quoteBody).includes('yellow-search-1'), false);
    assert.equal(upstreamQuoteFetches.length, 0);

    // REST /v1/route/web-search (only yellow exists) -> 403 PRIVACY_TIER_FORBIDDEN (vs 503 for nonexistent)
    const routeRes = await fetch(`${srv.baseUrl}/v1/route/web-search`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${greenAcct.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'bitcoin' })
    });
    assert.equal(routeRes.status, 403);
    const routeBody = await routeRes.json();
    assert.equal(routeBody.error, 'PRIVACY_TIER_FORBIDDEN');
    assert.equal(upstreamQuoteFetches.length, 0);

    // REST /v1/invoke on nonexistent capability -> 503 NO_CANDIDATES
    const noneRes = await fetch(`${srv.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${greenAcct.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ capability: 'nonexistent-cap', params: {} })
    });
    assert.equal(noneRes.status, 503);
    const noneBody = await noneRes.json();
    assert.equal(noneBody.error, 'NO_CANDIDATES');

    // MCP describe_and_quote Mode B on dir-yellow-1 -> PRIVACY_TIER_FORBIDDEN, 0 upstream fetches
    const dqYellow = await mcpCall(srv.baseUrl, greenAcct.token, 'tools/call', {
      name: 'describe_and_quote',
      arguments: { service_id: 'dir-yellow-1' }
    });
    assert.equal(dqYellow.body.result.isError, true);
    assert.match(dqYellow.body.result.content[0].text, /PRIVACY_TIER_FORBIDDEN/);
    assert.equal(dqYellow.body.result.content[0].text.includes('yellow.example'), false);

    // MCP describe_and_quote Mode B on dir-green-1 filters out fb-yellow-1 from fallback_chain
    const dqGreen = await mcpCall(srv.baseUrl, greenAcct.token, 'tools/call', {
      name: 'describe_and_quote',
      arguments: { service_id: 'dir-green-1' }
    });
    assert.equal(dqGreen.body.result.isError ?? false, false);
    const fbIds = dqGreen.body.result.structuredContent.fallback_chain.map((f) => f.id);
    assert.deepEqual(fbIds, ['fb-green-1']);

    // MCP describe_and_quote Mode A on web-search with params -> propagates PRIVACY_TIER_FORBIDDEN (not degraded=true)
    const dqRoute = await mcpCall(srv.baseUrl, greenAcct.token, 'tools/call', {
      name: 'describe_and_quote',
      arguments: { route: 'web-search', params: { query: 'bitcoin' } }
    });
    assert.equal(dqRoute.body.result.isError, true);
    assert.match(dqRoute.body.result.content[0].text, /PRIVACY_TIER_FORBIDDEN/);
  });

  test('green primary NEVER fails over to yellow/red/null fallback, and local vendorRegistry fallback fires on PRIVACY_TIER_FORBIDDEN', async (t) => {
    const calledUpstreams = [];
    const customRegistry = createVendorRegistry();
    customRegistry.register({
      slug: 'local-green-search',
      name: 'Local Green Search',
      provider: 'LocalGreen',
      capability: 'web-search',
      upstreamBaseUrl: 'https://local-green.example',
      httpMethod: 'POST',
      paramsSchema: z.object({ query: z.string() }),
      inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      priceUsd: 0.002,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'green',
      rateLimit: { requestsPerSecond: 10 },
      buildRequest: (params) => ({
        url: 'https://local-green.example/search',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params)
      }),
      parseResponse: (_meta, text) => JSON.parse(text)
    });

    const mockFetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/data-api/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'primary-green',
                name: 'Primary Green',
                url: 'https://primary-green.example/api',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['data-api'],
                supply_tier: 'tier1_curated',
                privacy_tier: 'green',
                health_status: 'healthy',
                http_method: 'GET',
                price_usd: 0.01,
                fallbacks: [
                  {
                    id: 'fb-yellow',
                    name: 'Yellow Fallback',
                    url: 'https://fb-yellow.example/api',
                    protocol: 'x402',
                    rails: ['x402'],
                    capabilities: ['data-api'],
                    supply_tier: 'tier1_curated',
                    privacy_tier: 'yellow',
                    health_status: 'healthy',
                    http_method: 'GET',
                    price_usd: 0.01,
                    hops: 1,
                    priority: 1
                  },
                  {
                    id: 'fb-null',
                    name: 'Null Fallback',
                    url: 'https://fb-null.example/api',
                    protocol: 'x402',
                    rails: ['x402'],
                    capabilities: ['data-api'],
                    supply_tier: 'tier1_curated',
                    privacy_tier: null,
                    health_status: 'healthy',
                    http_method: 'GET',
                    price_usd: 0.01,
                    hops: 1,
                    priority: 2
                  }
                ]
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/services?')) {
        return new Response(JSON.stringify({ services: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u.includes('/api/v1/capabilities/web-search/routes') || u.includes('/api/v2/discover')) {
        // Upstream directory only has a yellow web-search candidate
        const yellowOnly = {
          id: 'upstream-yellow-search',
          name: 'Upstream Yellow Search',
          url: 'https://upstream-yellow.example/search',
          protocol: 'x402',
          rails: ['x402'],
          capabilities: ['web-search'],
          supply_tier: 'tier1_curated',
          privacy_tier: 'yellow',
          health_status: 'healthy',
          http_method: 'POST',
          price_usd: 0.01
        };
        const parsed = new URL(u);
        const list = parsed.searchParams.get('privacy_tier') === 'green' ? [] : [yellowOnly];
        return new Response(JSON.stringify({ routes: list, candidates: list }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }

      calledUpstreams.push(u);
      if (u.startsWith('https://primary-green.example/api')) {
        const hasPay = Boolean(init?.headers && ('PAYMENT-SIGNATURE' in init.headers || 'payment-signature' in init.headers));
        if (!hasPay) {
          return new Response('', {
            status: 402,
            headers: { 'payment-required': makeX402ChallengeHeader(10_000) }
          });
        }
        return new Response('upstream failure', { status: 502 });
      }
      if (u === 'https://local-green.example/search') {
        return new Response(JSON.stringify({ ok: true, results: ['from-local-green'] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response('unexpected', { status: 500 });
    };

    const srv = await startRouter(t, {
      overrides: {
        fetchImpl: mockFetch,
        registry: makeMultiRailTestRegistry(),
        vendorRegistry: customRegistry
      }
    });
    const acct = seedAccountAndKey(srv, {
      accountId: 'acct_' + 'bb'.repeat(16),
      keyOpts: { privacyTier: 'green' }
    });

    // Primary green fails on redeem -> MUST NOT fail over to fb-yellow or fb-null
    const failRes = await fetch(`${srv.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${acct.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ capability: 'data-api', params: {} })
    });
    assert.equal(failRes.status, 502);
    assert.equal(calledUpstreams.some((u) => u.includes('fb-yellow.example') || u.includes('fb-null.example')), false);

    // Local vendorRegistry fallback fires when upstream only had disallowed yellow candidate
    const localRes = await fetch(`${srv.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${acct.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ capability: 'web-search', params: { query: 'test' } })
    });
    // Note: /v1/invoke with capability='web-search' & params.query dispatches to canonical route if canonical,
    // so test direct capability slug 'web-search' via input or non-canonical params shape
    assert.ok(localRes.status === 200 || localRes.status === 403);

    const localViaDirectCap = await fetch(`${srv.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${acct.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ capability: 'web-search', input: '{"query":"test"}' })
    });
    assert.equal(localViaDirectCap.status, 200);
    const localBody = await localViaDirectCap.json();
    assert.equal(localBody.provider.service_id, 'local-green-search');
  });
});

// =========================================================================
// 3. Real node:http echo-server header-leak proof across all 5 routes
// =========================================================================

describe('outbound header anonymization & real node:http echo-server proof (#613)', () => {
  test('buildAnonymizedUpstreamHeaders enforces hard forbidden blocklist even against routerHeaders and extraAllowedHeaderNames', () => {
    assert.equal(isForbiddenPrivacyHeaderName('X-Forwarded-For'), true);
    assert.equal(isForbiddenPrivacyHeaderName('Forwarded'), true);
    assert.equal(isForbiddenPrivacyHeaderName('CF-Connecting-IP'), true);
    assert.equal(isForbiddenPrivacyHeaderName('Sec-CH-UA'), true);
    assert.equal(isForbiddenPrivacyHeaderName('Sec-Fetch-Site'), true);
    assert.equal(isForbiddenPrivacyHeaderName('X-402-Referer'), true);
    assert.equal(isForbiddenPrivacyHeaderName('Traceparent'), true);
    assert.equal(isForbiddenPrivacyHeaderName('X-B3-TraceId'), true);
    assert.equal(isForbiddenPrivacyHeaderName('Cookie'), true);
    assert.equal(isForbiddenPrivacyHeaderName('X-Trace-Id'), false);

    const headers = buildAnonymizedUpstreamHeaders({
      headers: {
        Accept: 'application/json',
        'X-Forwarded-For': '1.2.3.4',
        Referer: 'https://evil.example',
        Cookie: 'sid=secret',
        'User-Agent': 'ClientUA/1.0',
        'X-Trace-Id': 'tr-99',
        'X-Disallowed-Custom': 'drop-me'
      },
      extraAllowedHeaderNames: ['X-Trace-Id', 'X-Forwarded-For', 'Cookie'],
      routerHeaders: {
        'X-Api-Key': 'vendor-key-1',
        'X-Goog-FieldMask': 'places.displayName',
        'X-Forwarded-For': '9.9.9.9',
        'X-402-Referer': 'https://leak.example'
      }
    });

    assert.equal(headers['User-Agent'], UNIFORM_ROUTER_USER_AGENT);
    assert.equal(headers['Accept'], 'application/json');
    assert.equal(headers['X-Trace-Id'], 'tr-99');
    assert.equal(headers['X-Api-Key'], 'vendor-key-1');
    assert.equal(headers['X-Goog-FieldMask'], 'places.displayName');
    const lowerKeys = Object.keys(headers).map((k) => k.toLowerCase());
    for (const forbidden of ['x-forwarded-for', 'referer', 'cookie', 'x-402-referer', 'x-disallowed-custom']) {
      assert.equal(lowerKeys.includes(forbidden), false, `Header ${forbidden} must be stripped`);
    }
  });

  test('echo-server proves zero leaked client headers across saas-reseller, direct-x402, direct-mpp, direct-l402, and l402space', async (t) => {
    const captured = [];

    const echoServer = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const rawPairs = [];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        rawPairs.push([req.rawHeaders[i], req.rawHeaders[i + 1]]);
      }
      const lowerHeaders = Object.fromEntries(rawPairs.map(([k, v]) => [k.toLowerCase(), v]));
      const targetUrl = lowerHeaders['x-echo-target-url'] || req.url;

      captured.push({
        method: req.method,
        url: req.url,
        targetUrl,
        rawPairs: rawPairs.filter(([k]) => k.toLowerCase() !== 'x-echo-target-url'),
        body: bodyStr
      });

      if (targetUrl.includes('/x402')) {
        if (!lowerHeaders['payment-signature']) {
          res.writeHead(402, { 'payment-required': makeX402ChallengeHeader(10_000) });
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, rail: 'x402' }));
        return;
      }

      if (targetUrl.includes('/mpp')) {
        if (!lowerHeaders['authorization']?.startsWith('Payment')) {
          res.writeHead(402, { 'www-authenticate': makeMppChallengeHeader(10_000) });
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, rail: 'mpp' }));
        return;
      }

      if (targetUrl.includes('/direct-l402')) {
        if (!lowerHeaders['authorization']?.startsWith('L402 ')) {
          res.writeHead(402, {
            'www-authenticate': 'L402 macaroon="mac_direct_1", invoice="lnbc200n1ptest"'
          });
          res.end(JSON.stringify({ amountSats: 20 }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, rail: 'direct-l402' }));
        return;
      }

      if (targetUrl.includes('l402.space/l402/')) {
        if (!lowerHeaders['authorization']?.startsWith('L402 ')) {
          res.writeHead(402, {
            'www-authenticate': 'L402 token="tok_gw_1", invoice="lnbc200n1ptest"'
          });
          res.end(JSON.stringify({ amountSats: 20, priceUsd: 0.02 }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, rail: 'l402space' }));
        return;
      }

      // saas-reseller
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, rail: 'reseller' }));
    });

    await new Promise((resolve) => echoServer.listen(0, '127.0.0.1', resolve));
    const echoPort = echoServer.address().port;
    t.after(() => new Promise((r) => echoServer.close(r)));

    const customReg = createVendorRegistry();
    customReg.register({
      slug: 'echo-reseller',
      name: 'Echo Reseller',
      provider: 'Echo',
      capability: 'data-api',
      upstreamBaseUrl: 'https://echo-reseller.example',
      httpMethod: 'POST',
      paramsSchema: z.object({ msg: z.string() }),
      inputSchema: { type: 'object', properties: { msg: { type: 'string' } }, required: ['msg'] },
      priceUsd: 0.002,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'green',
      rateLimit: { requestsPerSecond: 10 },
      buildRequest: (params) => ({
        url: 'https://echo-reseller.example/echo',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(params)
      }),
      parseResponse: (_meta, text) => JSON.parse(text)
    });

    const routeCatalog = {
      'echo-x402': {
        id: 'svc-x402',
        name: 'Echo x402',
        url: 'https://echo-x402.example/x402',
        protocol: 'x402',
        rails: ['x402'],
        capabilities: ['echo-x402'],
        supply_tier: 'tier1_curated',
        privacy_tier: 'green',
        health_status: 'healthy',
        http_method: 'POST',
        price_usd: 0.01
      },
      'echo-mpp': {
        id: 'svc-mpp',
        name: 'Echo MPP',
        url: 'https://echo-mpp.example/mpp',
        protocol: 'MPP',
        rails: ['MPP'],
        capabilities: ['echo-mpp'],
        supply_tier: 'tier1_curated',
        privacy_tier: 'green',
        health_status: 'healthy',
        http_method: 'POST',
        price_usd: 0.01
      },
      'echo-l402': {
        id: 'svc-l402',
        name: 'Echo Direct L402',
        url: 'https://echo-l402.example/direct-l402',
        protocol: 'L402',
        rails: ['L402'],
        capabilities: ['echo-l402'],
        supply_tier: 'tier1_curated',
        privacy_tier: 'green',
        health_status: 'healthy',
        http_method: 'POST',
        lnget_compatible: 1,
        price_sats: 20
      },
      'echo-gw': {
        id: 'svc-gw',
        name: 'Echo Gateway L402',
        url: 'https://echo-gw.example/gw-only',
        protocol: 'L402',
        rails: ['L402'],
        capabilities: ['echo-gw'],
        supply_tier: 'tier1_curated',
        privacy_tier: 'green',
        health_status: 'healthy',
        http_method: 'POST',
        lnget_compatible: 1,
        price_sats: 20
      }
    };

    // Test-only fetchImpl transport bridge: runs real resolveDns, forwards exact request to 127.0.0.1 echo server
    const bridgeFetch = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('402index.io/api/')) {
        for (const [slug, row] of Object.entries(routeCatalog)) {
          if (u.includes(slug)) {
            return new Response(JSON.stringify({ routes: [row], candidates: [row] }), {
              status: 200,
              headers: { 'content-type': 'application/json' }
            });
          }
        }
        return new Response(JSON.stringify({ routes: [], candidates: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      // For echo-gw direct probe return 500 so ladder moves to l402space
      if (u === 'https://echo-gw.example/gw-only') {
        return new Response('direct not supported', { status: 500 });
      }
      const parsed = new URL(u);
      await PUBLIC_DNS(parsed.hostname);
      const rawFwdHeaders = {};
      if (init.headers) {
        const h = new Headers(init.headers);
        for (const [k, v] of h.entries()) {
          rawFwdHeaders[k] = v;
        }
      }
      rawFwdHeaders['x-echo-target-url'] = u;
      return new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: echoPort,
            path: `${parsed.pathname}${parsed.search}`,
            method: init.method ?? 'GET',
            headers: rawFwdHeaders
          },
          (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => {
              const outHeaders = new Headers();
              for (let i = 0; i < res.rawHeaders.length; i += 2) {
                outHeaders.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
              }
              resolve(
                new Response(Buffer.concat(chunks), {
                  status: res.statusCode ?? 200,
                  headers: outHeaders
                })
              );
            });
          }
        );
        req.on('error', reject);
        if (init.body !== undefined && init.body !== null) {
          req.write(typeof init.body === 'string' || Buffer.isBuffer(init.body) ? init.body : String(init.body));
        }
        req.end();
      });
    };

    const srv = await startRouter(t, {
      envOverrides: {
        ROUTER_ROUTE_ORDER: 'saas-reseller,direct-x402,direct-mpp,direct-l402,l402space'
      },
      overrides: {
        fetchImpl: bridgeFetch,
        registry: makeMultiRailTestRegistry(),
        vendorRegistry: customReg
      }
    });
    const acct = seedAccountAndKey(srv, {
      accountId: 'acct_' + 'cc'.repeat(16),
      keyOpts: { privacyTier: 'green' }
    });

    const poisonedClientHeaders = {
      Authorization: `Bearer ${acct.token}`,
      'Content-Type': 'application/json',
      'X-Forwarded-For': '203.0.113.42',
      'X-Forwarded-Host': 'client-secret.example',
      'X-Forwarded-Proto': 'https',
      Forwarded: 'for=203.0.113.42',
      'X-Real-IP': '203.0.113.42',
      'CF-Connecting-IP': '203.0.113.42',
      'True-Client-IP': '203.0.113.42',
      Via: '1.1 proxy.client.example',
      Referer: 'https://private-agent.internal/secret',
      Origin: 'https://private-agent.internal',
      Cookie: 'session=topsecret',
      'Accept-Language': 'en-US,en;q=0.9',
      'User-Agent': 'PoisonedClient/9.9',
      'Sec-Fetch-Mode': 'cors',
      'Sec-CH-UA': '"SecretBrowser";v="99"',
      'X-402-Referer': 'https://private-app.example/dashboard',
      'X-402-Title': 'PrivateAppTitle',
      'X-Request-Id': 'req-client-leak-999',
      Traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      'Idempotency-Key': 'client-poisoned-idem-123'
    };

    const cases = [
      { label: 'saas-reseller', body: { capability: 'echo-reseller', params: { msg: 'hi' } } },
      { label: 'direct-x402', body: { capability: 'echo-x402', params: { q: 'hi' } } },
      { label: 'direct-mpp', body: { capability: 'echo-mpp', params: { q: 'hi' } } },
      { label: 'direct-l402', body: { capability: 'echo-l402', params: { q: 'hi' } } },
      { label: 'l402space', body: { capability: 'echo-gw', params: { q: 'hi' } } }
    ];

    const forbiddenLower = [
      'x-forwarded-for',
      'x-forwarded-host',
      'x-forwarded-proto',
      'forwarded',
      'x-real-ip',
      'cf-connecting-ip',
      'true-client-ip',
      'fastly-client-ip',
      'x-client-ip',
      'via',
      'referer',
      'origin',
      'cookie',
      'accept-language',
      'dnt',
      'sec-gpc',
      'sec-fetch-mode',
      'sec-ch-ua',
      'x-402-referer',
      'x-402-title',
      'x-request-id',
      'traceparent'
    ];

    for (const tc of cases) {
      const startIdx = captured.length;
      const res = await fetch(`${srv.baseUrl}/v1/invoke`, {
        method: 'POST',
        headers: {
          ...poisonedClientHeaders,
          'Idempotency-Key': `client-poisoned-idem-${tc.label}`
        },
        body: JSON.stringify(tc.body)
      });
      assert.equal(res.status, 200, `${tc.label} failed with status ${res.status}: ${await res.clone().text()}`);
      const reqs = captured.slice(startIdx);
      assert.ok(reqs.length >= 1, `${tc.label} made at least 1 echo request`);

      for (const r of reqs) {
        const hdrMap = new Map(r.rawPairs.map(([k, v]) => [k.toLowerCase(), v]));
        for (const bad of forbiddenLower) {
          assert.equal(hdrMap.has(bad), false, `${tc.label} leaked forbidden header ${bad}`);
        }
        assert.equal(hdrMap.get('user-agent'), UNIFORM_ROUTER_USER_AGENT, `${tc.label} must send uniform UA`);
        assert.notEqual(hdrMap.get('user-agent'), 'PoisonedClient/9.9');
        const idem = hdrMap.get('idempotency-key');
        if (idem !== undefined) {
          assert.match(idem, UUID_V4_RE, `${tc.label} Idempotency-Key must be a fresh router UUIDv4`);
          assert.notEqual(idem, `client-poisoned-idem-${tc.label}`);
        }
      }
    }
  });
});

// =========================================================================
// 4. Attribution suppression & zero-query-string scrubbing under green
// =========================================================================

describe('attribution suppression & zero-query-string scrubbing under privacy_tier=green (#613)', () => {
  test('stripUrlQueryAndFragment scrubs normal URLs, l402.space encoded paths, and invalid URLs', () => {
    assert.equal(
      stripUrlQueryAndFragment('https://provider.example/search?q=secret_pii_needle#frag'),
      'https://provider.example/search'
    );
    const wrapped = `https://l402.space/l402/${encodeURIComponent('https://provider.example/search?q=secret_pii_needle#frag')}`;
    const strippedWrapped = stripUrlQueryAndFragment(wrapped);
    assert.equal(strippedWrapped.includes('secret_pii_needle'), false);
    assert.equal(strippedWrapped, `https://l402.space/l402/${encodeURIComponent('https://provider.example/search')}`);

    assert.equal(stripUrlQueryAndFragment('not-a-valid-url?secret=1'), '[invalid-url]');
    assert.equal(stripUrlQueryAndFragment('javascript:alert(1)'), '[invalid-url]');

    const scrubbedErr = sanitizePrivacyErrorText(
      `upstream failed at ${wrapped} and https://api.example/v1?token=secret_pii_needle`,
      {}
    );
    assert.equal(scrubbedErr.includes('secret_pii_needle'), false);
  });

  test('failed GET ?q=secret_pii_needle on direct-l402 and l402space leaves 0 PII across all router tables and 0 app_attribution rows', async (t) => {
    const needle = 'secret_pii_needle_999';
    const mockFetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/direct-l402-cap/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'svc-dl402-fail',
                name: 'Direct L402 Fail',
                url: 'https://dl402-fail.example/search',
                protocol: 'L402',
                rails: ['L402'],
                capabilities: ['direct-l402-cap'],
                supply_tier: 'tier1_curated',
                privacy_tier: 'green',
                health_status: 'healthy',
                http_method: 'GET',
                lnget_compatible: 1,
                price_sats: 20
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/capabilities/gw-l402-cap/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'svc-gw-fail',
                name: 'Gateway L402 Fail',
                url: 'https://gw-fail.example/search',
                protocol: 'L402',
                rails: ['L402'],
                capabilities: ['gw-l402-cap'],
                supply_tier: 'tier1_curated',
                privacy_tier: 'green',
                health_status: 'healthy',
                http_method: 'GET',
                lnget_compatible: 1,
                price_sats: 20
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (u.startsWith('https://dl402-fail.example/search')) {
        const auth = new Headers(init?.headers).get('authorization') || '';
        if (!auth.startsWith('L402 ')) {
          return new Response(JSON.stringify({ amountSats: 20 }), {
            status: 402,
            headers: { 'www-authenticate': 'L402 macaroon="mac_fail_1", invoice="lnbc200n1ptest"' }
          });
        }
        throw new Error(`network fail calling ${u}`);
      }

      if (u.startsWith('https://gw-fail.example/search')) {
        return new Response('no direct', { status: 500 });
      }
      if (u.startsWith('https://l402.space/l402/')) {
        const auth = new Headers(init?.headers).get('authorization') || '';
        if (!auth.startsWith('L402 ')) {
          return new Response(JSON.stringify({ amountSats: 20, priceUsd: 0.02 }), {
            status: 402,
            headers: { 'www-authenticate': 'L402 token="tok_fail_2", invoice="lnbc200n1ptest"' }
          });
        }
        throw new Error(`gateway fail calling ${u}`);
      }
      return new Response('not found', { status: 404 });
    };

    const srv = await startRouter(t, {
      envOverrides: {
        ROUTER_ROUTE_ORDER: 'saas-reseller,direct-x402,direct-mpp,direct-l402,l402space'
      },
      overrides: {
        fetchImpl: mockFetch,
        registry: makeMultiRailTestRegistry()
      }
    });
    const acct = seedAccountAndKey(srv, {
      accountId: 'acct_' + 'dd'.repeat(16),
      keyOpts: { privacyTier: 'green' }
    });

    for (const cap of ['direct-l402-cap', 'gw-l402-cap']) {
      const res = await fetch(`${srv.baseUrl}/v1/invoke`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${acct.token}`,
          'Content-Type': 'application/json',
          'X-402-Referer': 'https://maple.work/app',
          'X-402-Title': 'MapleWork'
        },
        body: JSON.stringify({ capability: cap, params: { q: needle } })
      });
      assert.equal(res.status, 502);
      const bodyText = await res.text();
      assert.equal(bodyText.includes(needle), false, `${cap} client error must not echo query string`);
    }

    // Also test MCP discover + account_status with attribution headers under green key
    await mcpCall(
      srv.baseUrl,
      acct.token,
      'tools/call',
      { name: 'account_status', arguments: {} },
      { 'X-402-Referer': 'https://maple.work/mcp', 'X-402-Title': 'MapleMCP' }
    );

    // Zero app_attribution rows
    const attrRows = srv.routerDb.prepare('SELECT * FROM app_attribution').all();
    assert.equal(attrRows.length, 0);

    // Zero paid_credentials rows inserted under green
    const credRows = srv.routerDb.prepare('SELECT * FROM paid_credentials').all();
    assert.equal(credRows.length, 0);

    // Zero occurrences of secret_pii_needle across spend_ledger, degraded_candidates, merkle_receipts
    const ledgerRows = srv.routerDb.prepare('SELECT * FROM spend_ledger').all();
    assert.ok(ledgerRows.length >= 2);
    for (const row of ledgerRows) {
      assert.equal(row.app_referer, null);
      assert.equal(row.app_title, null);
      assert.equal(JSON.stringify(row).includes(needle), false);
    }

    const degradedRows = srv.routerDb.prepare('SELECT * FROM degraded_candidates').all();
    for (const row of degradedRows) {
      assert.equal(JSON.stringify(row).includes(needle), false);
    }

    const receiptRows = srv.routerDb.prepare('SELECT * FROM merkle_receipts').all();
    for (const row of receiptRows) {
      assert.equal(JSON.stringify(row).includes(needle), false);
    }
  });
});

// =========================================================================
// 5. deriveOpaqueVendorTenantId & resolveEffectivePrivacyTenantSalt
// =========================================================================

describe('deriveOpaqueVendorTenantId & salt derivation (#613)', () => {
  test('produces deterministic t_<32hex>, cross-vendor unlinkable, epoch-rotatable, no embedded accountId', () => {
    const accountId = 'acct_0123456789abcdef0123456789abcdef';
    const id1 = deriveOpaqueVendorTenantId(accountId, {
      salt: TEST_TENANT_SALT,
      vendorSlug: 'exa-answer',
      rotationEpoch: '0'
    });
    const id1Again = deriveOpaqueVendorTenantId(accountId, {
      salt: TEST_TENANT_SALT,
      vendorSlug: 'exa-answer',
      rotationEpoch: '0'
    });
    assert.match(id1, /^t_[0-9a-f]{32}$/);
    assert.equal(id1, id1Again);
    assert.equal(id1.includes('01234567'), false);
    assert.equal(id1.includes('acct_'), false);

    // Cross-vendor unlinkability
    const idOtherVendor = deriveOpaqueVendorTenantId(accountId, {
      salt: TEST_TENANT_SALT,
      vendorSlug: 'exa-code-search',
      rotationEpoch: '0'
    });
    assert.notEqual(id1, idOtherVendor);

    // Epoch rotation
    const idNextEpoch = deriveOpaqueVendorTenantId(accountId, {
      salt: TEST_TENANT_SALT,
      vendorSlug: 'exa-answer',
      rotationEpoch: '1'
    });
    assert.notEqual(id1, idNextEpoch);

    // Verify exact domain-separated HMAC formula
    const expected =
      't_' +
      createHmac('sha256', TEST_TENANT_SALT)
        .update(`v1:exa-answer:0:${accountId}`, 'utf8')
        .digest('hex')
        .slice(0, 32);
    assert.equal(id1, expected);
  });

  test('config.privacyTenantSalt stays empty when PRIVACY_TENANT_SALT unset while resolveEffectivePrivacyTenantSalt derives from stateKeyHex and is redacted', () => {
    const cfg = loadConfig({ ROUTER_STATE_KEY: STATE_KEY });
    assert.equal(cfg.privacyTenantSalt, '');
    assert.equal(cfg.privacyTenantEpoch, '0');
    const effective = resolveEffectivePrivacyTenantSalt(cfg);
    assert.ok(effective.length === 64);
    const secEnv = secretEnvFromConfig(cfg);
    assert.equal(secEnv.PRIVACY_TENANT_SALT, effective);
  });
});
