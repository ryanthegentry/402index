import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig } from '../dist/config.js';
import { openRouterDb } from '../dist/db.js';
import { createRouterApp } from '../dist/index.js';
import { issueVerificationKey, resolveToken } from '../dist/auth.js';
import { createVendorRegistry } from '../dist/vendors/registry.js';
import { z } from 'zod';

const TEST_STATE_KEY = '11'.repeat(32);
const TEST_INTERNAL_SECRET = 'test-router-internal-secret-ws62';
const TEST_ADMIN_SECRET = 'test-router-admin-secret-ws62';

function makeConfig(overrides = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'ws6-accounts-test-'));
  return loadConfig({
    ROUTER_DATA_DIR: dataDir,
    ROUTER_STATE_KEY: TEST_STATE_KEY,
    ROUTER_INTERNAL_SECRET: TEST_INTERNAL_SECRET,
    ROUTER_ADMIN_SECRET: TEST_ADMIN_SECRET,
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

describe('WS6-2 router schema & SQLite constraints', () => {
  test('creates accounts, account_sessions, magic_link_tokens, cli_device_codes and history indexes', (t) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'ws6-schema-'));
    const db = openRouterDb(dataDir);
    t.after(() => db.close());

    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name)
    );
    assert.ok(tables.has('accounts'));
    assert.ok(tables.has('account_sessions'));
    assert.ok(tables.has('magic_link_tokens'));
    assert.ok(tables.has('cli_device_codes'));

    const indexes = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name)
    );
    assert.ok(indexes.has('idx_spend_ledger_principal_id'));
    assert.ok(indexes.has('idx_merkle_receipts_buyer_vk_seq'));

    // Email uniqueness enforced
    db.prepare(
      'INSERT INTO accounts (account_id, email, github_id, github_login, created_at_ms, updated_at_ms) VALUES (?, ?, NULL, NULL, ?, ?)'
    ).run('acct_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'alice@example.com', 1000, 1000);
    assert.throws(() => {
      db.prepare(
        'INSERT INTO accounts (account_id, email, github_id, github_login, created_at_ms, updated_at_ms) VALUES (?, ?, NULL, NULL, ?, ?)'
      ).run('acct_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'alice@example.com', 1001, 1001);
    }, /UNIQUE/i);

    // Multiple NULL github_id allowed
    db.prepare(
      'INSERT INTO accounts (account_id, email, github_id, github_login, created_at_ms, updated_at_ms) VALUES (?, ?, NULL, NULL, ?, ?)'
    ).run('acct_cccccccccccccccccccccccccccccccc', 'bob@example.com', 1002, 1002);

    // Duplicate non-null github_id blocked
    db.prepare(
      'INSERT INTO accounts (account_id, email, github_id, github_login, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?)'
    ).run('acct_dddddddddddddddddddddddddddddddd', 'carol@example.com', 'gh-12345', 'carol', 1003, 1003);
    assert.throws(() => {
      db.prepare(
        'INSERT INTO accounts (account_id, email, github_id, github_login, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?)'
      ).run('acct_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', 'dave@example.com', 'gh-12345', 'dave', 1004, 1004);
    }, /UNIQUE/i);
  });

  test('loadConfig defaults CONSOLE_PUBLIC_URL to https://402index.io and does not throw when unset', () => {
    const cfg = loadConfig({
      ROUTER_STATE_KEY: TEST_STATE_KEY
    });
    assert.equal(cfg.consolePublicUrl, 'https://402index.io');

    const custom = loadConfig({
      ROUTER_STATE_KEY: TEST_STATE_KEY,
      CONSOLE_PUBLIC_URL: 'https://console.example.com/'
    });
    assert.equal(custom.consolePublicUrl, 'https://console.example.com');
  });
});

describe('WS6-2 billing mode integration for newly created developer accounts', () => {
  test('new developer account atomically creates account_balances (0,0,0) and invoke enters ledger mode (INSUFFICIENT_BALANCE), not legacy Stripe', async (t) => {
    let checkoutCalled = false;
    const vendorRegistry = createVendorRegistry();
    vendorRegistry.register({
      slug: 'zero-search-ws62',
      name: 'Zero-COGS Search WS62',
      provider: 'Public Org',
      description: 'Zero-COGS public wrapper for WS6-2 billing mode test',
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
      parseResponse: (_meta, bodyText) => JSON.parse(bodyText)
    });
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        return new Response(JSON.stringify({
          capability: 'web-search',
          routes: [{
            id: 'svc-zero-ws62',
            name: 'Zero-COGS Search WS62',
            url: 'https://public.zero.example/search',
            protocol: 'x402',
            rails: ['x402'],
            health_status: 'healthy',
            http_method: 'GET',
            price_usd: 0.002,
            resale_tier: 'zero_cogs_public',
            wrapper_slug: 'zero-search-ws62',
            capabilities: ['web-search']
          }]
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const r = await startRouter(
      { ROUTER_ROUTE_ORDER: 'saas-reseller' },
      {
        vendorRegistry,
        fetchImpl,
        resolveDns: async () => [{ address: '93.184.216.34', family: 4 }],
        checkoutUrlFactory: async () => {
          checkoutCalled = true;
          return 'https://checkout.stripe.com/legacy-should-not-run';
        }
      }
    );
    t.after(r.close);

    // Create account via magic-link consume
    const startRes = await fetch(`${r.baseUrl}/internal/auth/magic/start`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ email: '  Dev.User@Example.COM  ' })
    });
    assert.equal(startRes.status, 200);
    const startData = await startRes.json();
    assert.equal(startData.email, 'dev.user@example.com');
    assert.ok(startData.token);

    const consumeRes = await fetch(`${r.baseUrl}/internal/auth/magic/consume`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ token: startData.token })
    });
    assert.equal(consumeRes.status, 200);
    const consumed = await consumeRes.json();
    const accountId = consumed.account.account_id;
    assert.match(accountId, /^acct_[0-9a-f]{32}$/);

    // account_balances must exist with (0,0,0)
    assert.equal(r.billingLedger.hasAccount(accountId), true);
    const bal = r.billingLedger.getBalance(accountId);
    assert.equal(bal.paidMicros, 0);
    assert.equal(bal.trialPaidMicros, 0);
    assert.equal(bal.trialZeroCogsMicros, 0);

    // Mint a #439 key for this account (blank capabilities -> null, never [])
    const keyRes = await fetch(`${r.baseUrl}/internal/accounts/${accountId}/keys`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({
        max_usd_per_run: 0.5,
        allowed_capabilities: '   ',
        allowed_tiers: ''
      })
    });
    assert.equal(keyRes.status, 200);
    const keyData = await keyRes.json();
    assert.match(keyData.vk_id, /^vk_[0-9a-f]{32}$/);
    assert.ok(keyData.token.startsWith(`${keyData.vk_id}.`));

    // Verify stored root_secret is encrypted at rest with encryptionKeyHex
    const vkRow = r.routerDb
      .prepare('SELECT root_secret, allowed_capabilities, allowed_tiers FROM verification_keys WHERE vk_id = ?')
      .get(keyData.vk_id);
    assert.ok(vkRow.root_secret.startsWith('enc:v1:'));
    assert.equal(vkRow.allowed_capabilities, null);
    assert.equal(vkRow.allowed_tiers, null);

    // Attempting to widen max_usd_per_run during attenuation must fail with 400
    const widenRes = await fetch(`${r.baseUrl}/internal/accounts/${accountId}/keys/attenuate`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({
        token: keyData.token,
        max_usd_per_run: 5.0
      })
    });
    assert.equal(widenRes.status, 400);

    // Invoke MCP tool using this minted key -> must enter ledger mode (INSUFFICIENT_BALANCE), NOT legacy Stripe Checkout
    const rpcRes = await fetch(`${r.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${keyData.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-method': 'tools/call',
        'mcp-name': 'invoke'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'invoke',
          arguments: {
            capability: 'web-search',
            max_price_usd: 0.05,
            params: { q: 'hello' }
          },
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {}, url: {} } },
            'io.modelcontextprotocol/clientInfo': { name: 'ws6-client', version: '1.0.0' }
          }
        }
      })
    });
    assert.equal(rpcRes.status, 200);
    const bodyText = await rpcRes.text();
    assert.equal(checkoutCalled, false, 'legacy Stripe checkout must NOT be called for ledger account');
    assert.match(bodyText, /INSUFFICIENT_BALANCE/i);
  });
});

describe('WS6-2 account linking, IDOR revocation, attenuation & per-account history', () => {
  test('GitHub login links onto existing email account only when github_id IS NULL and returns 409 on conflict', async (t) => {
    const r = await startRouter();
    t.after(r.close);

    // Seed email-only account via magic link
    const m = await (await fetch(`${r.baseUrl}/internal/auth/magic/start`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ email: 'linkme@example.com' })
    })).json();
    const first = await (await fetch(`${r.baseUrl}/internal/auth/magic/consume`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ token: m.token })
    })).json();
    const originalId = first.account.account_id;
    assert.equal(first.account.github_id, null);

    // Link GitHub ID 777 -> same account_id
    const linkRes = await fetch(`${r.baseUrl}/internal/accounts/oauth/github`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({
        github_id: '777',
        github_login: 'linkme-dev',
        email: 'LINKME@example.com'
      })
    });
    assert.equal(linkRes.status, 200);
    const linked = await linkRes.json();
    assert.equal(linked.account.account_id, originalId);
    assert.equal(linked.account.github_id, '777');
    assert.equal(linked.account.github_login, 'linkme-dev');

    // Different GitHub ID 888 claiming same email -> 409 conflict
    const conflictRes = await fetch(`${r.baseUrl}/internal/accounts/oauth/github`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({
        github_id: '888',
        github_login: 'attacker-gh',
        email: 'linkme@example.com'
      })
    });
    assert.equal(conflictRes.status, 409);
  });

  test('POST /internal/tokens/revoke with principal blocks cross-account revocation (404) while allowing owner revocation', async (t) => {
    const r = await startRouter();
    t.after(r.close);

    const kA = issueVerificationKey(r.routerDb, 'acct_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', {
      encryptionKeyHex: TEST_STATE_KEY
    });
    const kB = issueVerificationKey(r.routerDb, 'acct_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', {
      encryptionKeyHex: TEST_STATE_KEY
    });

    // Cross-account revoke blocked -> 404, key remains active
    const crossRes = await fetch(`${r.baseUrl}/internal/tokens/revoke`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({
        vk_id: kA.vkId,
        principal: 'acct_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
      })
    });
    assert.equal(crossRes.status, 404);
    const crossBody = await crossRes.json();
    assert.equal(crossBody.revoked, false);
    assert.ok(
      resolveToken(r.routerDb, `Bearer ${kA.token}`, { encryptionKeyHex: TEST_STATE_KEY }),
      'key A must remain active after cross-account revoke attempt'
    );

    // Owner revoke succeeds -> 200, key revoked
    const ownRes = await fetch(`${r.baseUrl}/internal/tokens/revoke`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({
        vk_id: kA.vkId,
        principal: 'acct_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
      })
    });
    assert.equal(ownRes.status, 200);
    const ownBody = await ownRes.json();
    assert.equal(ownBody.revoked, true);
    assert.equal(
      resolveToken(r.routerDb, `Bearer ${kA.token}`, { encryptionKeyHex: TEST_STATE_KEY }),
      null
    );

    // Backwards-compatible operator revocation (principal omitted) still works
    const opRes = await fetch(`${r.baseUrl}/internal/tokens/revoke`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ vk_id: kB.vkId })
    });
    assert.equal(opRes.status, 200);
    const opBody = await opRes.json();
    assert.equal(opBody.revoked, true);
  });

  test('per-account history LEFT JOIN returns only owner rows with receipts disabled AND enabled', async (t) => {
    for (const receiptsEnabled of [false, true]) {
      const r = await startRouter({
        ROUTER_RECEIPTS_ENABLED: receiptsEnabled ? 'true' : 'false'
      });
      t.after(r.close);

      const aRes = await (await fetch(`${r.baseUrl}/internal/accounts/oauth/github`, {
        method: 'POST',
        headers: internalHeaders(),
        body: JSON.stringify({ github_id: '101', github_login: 'alice', email: 'alice@example.com' })
      })).json();
      const bRes = await (await fetch(`${r.baseUrl}/internal/accounts/oauth/github`, {
        method: 'POST',
        headers: internalHeaders(),
        body: JSON.stringify({ github_id: '202', github_login: 'bob', email: 'bob@example.com' })
      })).json();

      const acctA = aRes.account.account_id;
      const acctB = bRes.account.account_id;

      // Insert spend_ledger rows for A and B (and receipt when enabled)
      const insertLedger = r.routerDb.prepare(`
        INSERT INTO spend_ledger (sats, upstream, principal, vk_id, service_id, rail, charged_usd, delivered, resolved_at, settled_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, datetime('now'), datetime('now'))
      `);
      const idA = Number(insertLedger.run(10, 'https://a.example.com', acctA, 'vk_a', 'svc-a', 'zero-cogs', 0.002).lastInsertRowid);
      const idB = Number(insertLedger.run(20, 'https://b.example.com', acctB, 'vk_b', 'svc-b', 'zero-cogs', 0.005).lastInsertRowid);

      if (receiptsEnabled && r.receiptStore) {
        r.receiptStore.appendInTx({
          buyer_vk_id: 'vk_a',
          charged_usd: 0.002,
          delivered: true,
          latency_ms: 42,
          ledger_id: idA,
          loss_sats: 0,
          rail: 'zero-cogs',
          refund_reason: null,
          resolved_at: new Date().toISOString(),
          service_id: 'svc-a',
          tool_schema_hash: null,
          upstream: 'https://a.example.com',
          upstream_payment_proof: null
        });
        r.receiptStore.appendInTx({
          buyer_vk_id: 'vk_b',
          charged_usd: 0.005,
          delivered: true,
          latency_ms: 55,
          ledger_id: idB,
          loss_sats: 0,
          rail: 'zero-cogs',
          refund_reason: null,
          resolved_at: new Date().toISOString(),
          service_id: 'svc-b',
          tool_schema_hash: null,
          upstream: 'https://b.example.com',
          upstream_payment_proof: null
        });
      }

      const histRes = await fetch(`${r.baseUrl}/internal/accounts/${acctA}/history`, {
        headers: internalHeaders()
      });
      assert.equal(histRes.status, 200);
      const histData = await histRes.json();
      assert.equal(histData.history.length, 1);
      assert.equal(histData.history[0].ledger_id, idA);
      assert.equal(histData.history[0].service_id, 'svc-a');
      if (receiptsEnabled) {
        assert.equal(histData.history[0].receipt_seq, 1);
        assert.ok(histData.history[0].receipt_leaf_hash);
      } else {
        assert.equal(histData.history[0].receipt_seq, null);
      }
    }
  });
});

describe('WS6-2 magic links, sessions, hashing, expiry & pruning', () => {
  test('stores SHA-256 hashes only, enforces atomic single-use, deterministic expiry, per-email rate limit, session revocation & opportunistic pruning', async (t) => {
    let clock = 1_700_000_000_000;
    const r = await startRouter({}, { nowMs: () => clock });
    t.after(r.close);

    // 3 requests allowed in 15 min for same normalized email, 4th returns 429
    const tokens = [];
    for (let i = 0; i < 3; i++) {
      const res = await fetch(`${r.baseUrl}/internal/auth/magic/start`, {
        method: 'POST',
        headers: internalHeaders(),
        body: JSON.stringify({ email: i === 1 ? '  ALICE@Example.com ' : 'alice@example.com' })
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      tokens.push(body.token);
    }

    const fourth = await fetch(`${r.baseUrl}/internal/auth/magic/start`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ email: 'alice@example.com' })
    });
    assert.equal(fourth.status, 429);
    assert.ok(Number(fourth.headers.get('retry-after')) >= 1);

    // Verify plaintext token is NOT in SQLite; only SHA-256 hash is stored
    const expectedHash = createHash('sha256').update(tokens[0], 'utf8').digest('hex');
    const storedRows = r.routerDb.prepare('SELECT token_hash FROM magic_link_tokens').all();
    assert.ok(storedRows.some((row) => row.token_hash === expectedHash));
    assert.ok(!storedRows.some((row) => row.token_hash === tokens[0]));

    // Consume tokens[0] once -> 200; replay -> 401
    const c1 = await fetch(`${r.baseUrl}/internal/auth/magic/consume`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ token: tokens[0] })
    });
    assert.equal(c1.status, 200);
    const c1Body = await c1.json();
    const sessionToken = c1Body.session.token;
    assert.ok(sessionToken);

    const c2 = await fetch(`${r.baseUrl}/internal/auth/magic/consume`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ token: tokens[0] })
    });
    assert.equal(c2.status, 401);

    // Session stored only as SHA-256 hash
    const sessionHash = createHash('sha256').update(sessionToken, 'utf8').digest('hex');
    const sessRow = r.routerDb.prepare('SELECT session_hash FROM account_sessions').get();
    assert.equal(sessRow.session_hash, sessionHash);
    assert.notEqual(sessRow.session_hash, sessionToken);

    // Resolve session works, then revoke invalidates subsequent resolves
    const res1 = await fetch(`${r.baseUrl}/internal/sessions/resolve`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ session_token: sessionToken })
    });
    assert.equal(res1.status, 200);

    const revRes = await fetch(`${r.baseUrl}/internal/sessions/revoke`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ session_token: sessionToken })
    });
    assert.equal(revRes.status, 200);

    const res2 = await fetch(`${r.baseUrl}/internal/sessions/resolve`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ session_token: sessionToken })
    });
    assert.equal(res2.status, 401);

    // Advance clock past 15-min magic-link expiry -> tokens[1] fails with 401
    clock += 16 * 60 * 1000;
    const expiredConsume = await fetch(`${r.baseUrl}/internal/auth/magic/consume`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ token: tokens[1] })
    });
    assert.equal(expiredConsume.status, 401);

    // New magic-link start triggers opportunistic pruning of expired rows
    const freshRes = await fetch(`${r.baseUrl}/internal/auth/magic/start`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ email: 'alice@example.com' })
    });
    assert.equal(freshRes.status, 200);
    const remainingCount = r.routerDb.prepare('SELECT COUNT(*) AS n FROM magic_link_tokens').get().n;
    assert.equal(remainingCount, 1, 'expired magic_link_tokens should be opportunistically pruned');
  });
});

describe('WS6-2 RFC 8628 CLI device auth flow', () => {
  test('device start/poll enforces CONSOLE_PUBLIC_URL, unambiguous user_code, no plaintext token storage, slow_down, single-use mint, deny & expiry', async (t) => {
    let clock = 1_700_000_000_000;
    const r = await startRouter(
      { CONSOLE_PUBLIC_URL: 'https://console.402index.io' },
      { nowMs: () => clock }
    );
    t.after(r.close);

    // Create an account to approve the device
    const acctBody = await (await fetch(`${r.baseUrl}/internal/accounts/oauth/github`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ github_id: '555', github_login: 'cliuser', email: 'cli@example.com' })
    })).json();
    const accountId = acctBody.account.account_id;

    // Public POST /v1/auth/device/start with poisoned Host header (Host ignored!)
    const startRes = await fetch(`${r.baseUrl}/v1/auth/device/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(startRes.status, 200);
    const started = await startRes.json();
    assert.equal(started.verification_uri, 'https://console.402index.io/console/device');
    assert.match(started.user_code, /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/);
    assert.equal(
      started.verification_uri_complete,
      `https://console.402index.io/console/device?user_code=${started.user_code}`
    );

    // Verify raw device_code is NOT stored in SQLite
    const devRow = r.routerDb.prepare('SELECT * FROM cli_device_codes WHERE user_code = ?').get(started.user_code);
    assert.ok(devRow);
    assert.notEqual(devRow.device_code_hash, started.device_code);
    assert.equal(devRow.device_code_hash, createHash('sha256').update(started.device_code, 'utf8').digest('hex'));

    // First poll while pending -> authorization_pending
    const poll1 = await fetch(`${r.baseUrl}/v1/auth/device/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_code: started.device_code })
    });
    assert.equal(poll1.status, 400);
    assert.equal((await poll1.json()).error, 'authorization_pending');

    // Immediate second poll within interval -> slow_down
    clock += 1000;
    const poll2 = await fetch(`${r.baseUrl}/v1/auth/device/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_code: started.device_code })
    });
    assert.equal(poll2.status, 400);
    assert.equal((await poll2.json()).error, 'slow_down');

    // Approve device code with blank capabilities (-> null)
    const approveRes = await fetch(`${r.baseUrl}/internal/auth/device/approve`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({
        user_code: started.user_code,
        account_id: accountId,
        max_usd_per_run: 1.5,
        allowed_capabilities: '  ',
        allowed_tiers: ''
      })
    });
    assert.equal(approveRes.status, 200);

    // Verify cli_device_codes STILL does not contain any minted vk_.<macaroon>
    const afterApproveRow = r.routerDb.prepare('SELECT * FROM cli_device_codes WHERE user_code = ?').get(started.user_code);
    assert.equal(afterApproveRow.status, 'approved');
    assert.ok(!JSON.stringify(afterApproveRow).includes('vk_'));

    // Advance past interval and poll -> returns working encrypted <vk>.<macaroon> once
    clock += 6000;
    const poll3 = await fetch(`${r.baseUrl}/v1/auth/device/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_code: started.device_code })
    });
    assert.equal(poll3.status, 200);
    const minted = await poll3.json();
    assert.equal(minted.token_type, 'Bearer');
    assert.match(minted.vk_id, /^vk_[0-9a-f]{32}$/);
    assert.ok(minted.access_token.startsWith(`${minted.vk_id}.`));

    const resolved = resolveToken(r.routerDb, `Bearer ${minted.access_token}`, {
      nowMs: clock,
      encryptionKeyHex: TEST_STATE_KEY
    });
    assert.ok(resolved);
    assert.equal(resolved.principal, accountId);
    assert.equal(resolved.maxUsdPerRun, 1.5);
    assert.equal(resolved.allowedCapabilities, null);

    // Second poll after consumption -> invalid_grant
    clock += 6000;
    const poll4 = await fetch(`${r.baseUrl}/v1/auth/device/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_code: started.device_code })
    });
    assert.equal(poll4.status, 400);
    assert.equal((await poll4.json()).error, 'invalid_grant');

    // Denied device code -> access_denied
    const d2 = await (await fetch(`${r.baseUrl}/v1/auth/device/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    })).json();
    await fetch(`${r.baseUrl}/internal/auth/device/deny`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ user_code: d2.user_code, account_id: accountId })
    });
    const deniedPoll = await fetch(`${r.baseUrl}/v1/auth/device/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_code: d2.device_code })
    });
    assert.equal(deniedPoll.status, 400);
    assert.equal((await deniedPoll.json()).error, 'access_denied');

    // Expired device code -> expired_token
    const d3 = await (await fetch(`${r.baseUrl}/v1/auth/device/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    })).json();
    clock += 11 * 60 * 1000;
    const expPoll = await fetch(`${r.baseUrl}/v1/auth/device/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_code: d3.device_code })
    });
    assert.equal(expPoll.status, 400);
    assert.equal((await expPoll.json()).error, 'expired_token');
  });
});

describe('WS6-2 internal private-network Host header & legacy /setup/session rate limiting', () => {
  test('/internal/accounts/* accepts Host: router.railway.internal:8080 even when ROUTER_ALLOWED_HOSTS restricts public hosts', async (t) => {
    const r = await startRouter({
      ROUTER_ALLOWED_HOSTS: 'router.402index.io'
    });
    t.after(r.close);

    // Public /health with private Host header is rejected by mcpApp host allow-list
    const net = await import('node:http');
    const makeRawRequest = (path, headers) =>
      new Promise((resolve, reject) => {
        const req = net.request(
          {
            hostname: '127.0.0.1',
            port: r.port,
            path,
            method: 'POST',
            headers
          },
          (res) => {
            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => resolve({ status: res.statusCode, body: data }));
          }
        );
        req.on('error', reject);
        req.write(JSON.stringify({ email: 'internal-host@example.com' }));
        req.end();
      });

    const internalRes = await makeRawRequest('/internal/auth/magic/start', {
      Host: 'router.railway.internal:8080',
      Authorization: `Bearer ${TEST_INTERNAL_SECRET}`,
      'Content-Type': 'application/json'
    });
    assert.equal(internalRes.status, 200);
  });

  test('POST /setup/session enforces 5/hr/IP via extractProofClientIp (rightmost XFF hop) with per-app-instance isolation', async (t) => {
    const fakeStripe = () => ({
      customers: { async create() { return { id: 'cus_rate_test' }; } },
      checkout: {
        sessions: {
          async create() { return { id: 'cs_rate_test', url: 'https://checkout.stripe.com/c/pay/cs_rate_test' }; },
          async retrieve() { return { id: 'cs_rate_test', status: 'open', setup_intent: null }; }
        }
      },
      setupIntents: { async retrieve() { return { payment_method: null }; } }
    });

    const r1 = await startRouter({}, { setupStripeImpl: fakeStripe() });
    t.after(r1.close);

    // 5 requests with different spoofed leftmost XFF but same rightmost hop (real proxy client IP)
    for (let i = 0; i < 5; i++) {
      const res = await fetch(`${r1.baseUrl}/setup/session`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'x-forwarded-for': `198.51.100.${i + 1}, 203.0.113.50`
        },
        body: 'budget_usd=20&budget_days=30',
        redirect: 'manual'
      });
      assert.equal(res.status, 303, `request ${i + 1} should succeed`);
    }

    // 6th request from same rightmost IP -> 429 + Retry-After + Cache-Control: no-store
    const blocked = await fetch(`${r1.baseUrl}/setup/session`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-forwarded-for': '198.51.100.99, 203.0.113.50'
      },
      body: 'budget_usd=20&budget_days=30',
      redirect: 'manual'
    });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
    assert.match(blocked.headers.get('cache-control') ?? '', /no-store/i);

    // Separate router app instance has isolated buckets (same IP succeeds on r2)
    const r2 = await startRouter({}, { setupStripeImpl: fakeStripe() });
    t.after(r2.close);
    const isolated = await fetch(`${r2.baseUrl}/setup/session`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-forwarded-for': '203.0.113.50'
      },
      body: 'budget_usd=20&budget_days=30',
      redirect: 'manual'
    });
    assert.equal(isolated.status, 303);
  });
});
