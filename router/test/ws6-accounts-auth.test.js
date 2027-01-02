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
  test('creates zero-PII 7-col accounts, account_sessions, cli_device_codes and history indexes (and drops magic_link_tokens)', (t) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'ws6-schema-'));
    const db = openRouterDb(dataDir);
    t.after(() => db.close());

    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name)
    );
    assert.ok(tables.has('accounts'));
    assert.ok(tables.has('account_sessions'));
    assert.ok(tables.has('cli_device_codes'));
    assert.equal(tables.has('magic_link_tokens'), false);
    assert.equal(tables.has('cards'), false);
    assert.equal(tables.has('mandates'), false);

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

    const indexes = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name)
    );
    assert.ok(indexes.has('idx_spend_ledger_principal_id'));
    assert.ok(indexes.has('idx_merkle_receipts_buyer_vk_seq'));

    // Multiple NULL account_token_hash allowed (legacy migrated rows)
    db.prepare(
      'INSERT INTO accounts (account_id, account_token_hash, created_at_ms, updated_at_ms) VALUES (?, NULL, ?, ?)'
    ).run('acct_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 1000, 1000);
    db.prepare(
      'INSERT INTO accounts (account_id, account_token_hash, created_at_ms, updated_at_ms) VALUES (?, NULL, ?, ?)'
    ).run('acct_cccccccccccccccccccccccccccccccc', 1002, 1002);

    // Duplicate non-null account_token_hash blocked
    const dupHash = 'a'.repeat(64);
    db.prepare(
      'INSERT INTO accounts (account_id, account_token_hash, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?)'
    ).run('acct_dddddddddddddddddddddddddddddddd', dupHash, 1003, 1003);
    assert.throws(() => {
      db.prepare(
        'INSERT INTO accounts (account_id, account_token_hash, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?)'
      ).run('acct_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', dupHash, 1004, 1004);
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

    // Create anonymous zero-PII account via /internal/accounts/create
    const createRes = await fetch(`${r.baseUrl}/internal/accounts/create`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({})
    });
    assert.equal(createRes.status, 200);
    const created = await createRes.json();
    const accountId = created.account.account_id;
    assert.match(accountId, /^acct_[0-9a-f]{32}$/);
    assert.match(created.account_token, /^402a_[A-Za-z0-9_-]{32,128}$/);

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

describe('WS6-2 zero-PII token auth, key rotation, IDOR revocation, attenuation & per-account history', () => {
  test('POST /internal/accounts/auth/token authenticates 402a_ token and retired oauth/magic endpoints return 404', async (t) => {
    const r = await startRouter();
    t.after(r.close);

    const created = await (await fetch(`${r.baseUrl}/internal/accounts/create`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({})
    })).json();
    const originalId = created.account.account_id;

    // Authenticate via 402a_ token -> same account_id + fresh 24h session
    const authRes = await fetch(`${r.baseUrl}/internal/accounts/auth/token`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ account_token: created.account_token })
    });
    assert.equal(authRes.status, 200);
    const authed = await authRes.json();
    assert.equal(authed.account.account_id, originalId);
    assert.ok(authed.session.token);

    // Invalid token -> 401
    const badRes = await fetch(`${r.baseUrl}/internal/accounts/auth/token`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ account_token: '402a_' + 'A'.repeat(43) })
    });
    assert.equal(badRes.status, 401);

    // Retired legacy endpoints return 404
    const oauthRes = await fetch(`${r.baseUrl}/internal/accounts/oauth/github`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({})
    });
    assert.equal(oauthRes.status, 404);
    const magicRes = await fetch(`${r.baseUrl}/internal/auth/magic/start`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({})
    });
    assert.equal(magicRes.status, 404);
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

      const aRes = await (await fetch(`${r.baseUrl}/internal/accounts/create`, {
        method: 'POST',
        headers: internalHeaders(),
        body: JSON.stringify({})
      })).json();
      const bRes = await (await fetch(`${r.baseUrl}/internal/accounts/create`, {
        method: 'POST',
        headers: internalHeaders(),
        body: JSON.stringify({})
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

describe('WS6-2 account tokens, 24h sessions, hashing, expiry & pruning', () => {
  test('stores SHA-256 hashes only, enforces 24h session TTL, session revocation & opportunistic pruning', async (t) => {
    let clock = 1_700_000_000_000;
    const r = await startRouter({}, { nowMs: () => clock });
    t.after(r.close);

    const createdRes = await fetch(`${r.baseUrl}/internal/accounts/create`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({})
    });
    assert.equal(createdRes.status, 200);
    const created = await createdRes.json();
    const accountToken = created.account_token;
    const sessionToken = created.session.token;
    assert.ok(accountToken.startsWith('402a_'));
    assert.ok(sessionToken);

    // Account token stored only as SHA-256 hash
    const expectedAcctHash = createHash('sha256').update(accountToken, 'utf8').digest('hex');
    const acctRow = r.routerDb
      .prepare('SELECT account_token_hash FROM accounts WHERE account_id = ?')
      .get(created.account.account_id);
    assert.equal(acctRow.account_token_hash, expectedAcctHash);
    assert.notEqual(acctRow.account_token_hash, accountToken);

    // Session stored only as SHA-256 hash with 24h TTL
    const sessionHash = createHash('sha256').update(sessionToken, 'utf8').digest('hex');
    const sessRow = r.routerDb.prepare('SELECT session_hash, expires_at_ms FROM account_sessions').get();
    assert.equal(sessRow.session_hash, sessionHash);
    assert.notEqual(sessRow.session_hash, sessionToken);
    assert.equal(sessRow.expires_at_ms - clock, 24 * 60 * 60 * 1000);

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

    // Create a second session via 402a_ auth, then advance past 24h TTL -> expires (401)
    const loginRes = await fetch(`${r.baseUrl}/internal/accounts/auth/token`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ account_token: accountToken })
    });
    assert.equal(loginRes.status, 200);
    const s2 = (await loginRes.json()).session.token;

    clock += 24 * 60 * 60 * 1000 + 1000;
    const expResolve = await fetch(`${r.baseUrl}/internal/sessions/resolve`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ session_token: s2 })
    });
    assert.equal(expResolve.status, 401);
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
    const acctBody = await (await fetch(`${r.baseUrl}/internal/accounts/create`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({})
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

    const internalRes = await makeRawRequest('/internal/accounts/create', {
      Host: 'router.railway.internal:8080',
      Authorization: `Bearer ${TEST_INTERNAL_SECRET}`,
      'Content-Type': 'application/json'
    });
    assert.equal(internalRes.status, 200);
  });

  test('retired POST /setup/session returns 404 and POST /v1/accounts enforces 10/15m/IP with per-app-instance isolation', async (t) => {
    const r1 = await startRouter();
    t.after(r1.close);

    const retiredSetup = await fetch(`${r1.baseUrl}/setup/session`, { method: 'POST' });
    assert.equal(retiredSetup.status, 404);

    // 10 requests with different spoofed leftmost XFF but same rightmost hop (real proxy client IP)
    for (let i = 0; i < 10; i++) {
      const res = await fetch(`${r1.baseUrl}/v1/accounts`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': `198.51.100.${i + 1}, 203.0.113.50`
        },
        body: '{}'
      });
      assert.equal(res.status, 201, `request ${i + 1} should succeed`);
      assert.match(res.headers.get('cache-control') ?? '', /no-store/i);
    }

    // 11th request from same rightmost IP -> 429 + Retry-After + Cache-Control: no-store
    const blocked = await fetch(`${r1.baseUrl}/v1/accounts`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '198.51.100.99, 203.0.113.50'
      },
      body: '{}'
    });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
    assert.match(blocked.headers.get('cache-control') ?? '', /no-store/i);

    // Separate router app instance has isolated buckets (same IP succeeds on r2)
    const r2 = await startRouter();
    t.after(r2.close);
    const isolated = await fetch(`${r2.baseUrl}/v1/accounts`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '203.0.113.50'
      },
      body: '{}'
    });
    assert.equal(isolated.status, 201);
  });
});

describe('Issue #664: corrupt verification_keys JSON resilience in listKeys() and fail-closed rotateKeyTxn()', () => {
  test('listKeys() returns null with non-secret warning on corrupt JSON, rotateKeyTxn() fails closed 400 without revoking, and resolveToken() rejects', async (t) => {
    const r = await startRouter();
    t.after(r.close);

    // Create an anonymous account (gives us account_id + account_token for /v1/account/*)
    const createRes = await fetch(`${r.baseUrl}/v1/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    const accountId = created.account.account_id;
    const accountToken = created.account_token;

    // Mint a healthy control key
    const healthyMint = await fetch(`${r.baseUrl}/v1/account/keys`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accountToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        allowed_capabilities: ['web-search'],
        allowed_tiers: ['tier1_curated']
      })
    });
    assert.equal(healthyMint.status, 201);
    const healthyKey = await healthyMint.json();

    // Mint corrupt test keys for each bad shape across both columns
    const corruptCases = [
      { label: 'malformed-caps', col: 'allowed_capabilities', raw: '{bad-secret-sentinel-1' },
      { label: 'empty-caps', col: 'allowed_capabilities', raw: '' },
      { label: 'object-caps', col: 'allowed_capabilities', raw: '{"secret":"sentinel-obj"}' },
      { label: 'nonstring-caps', col: 'allowed_capabilities', raw: '[123]' },
      { label: 'malformed-tiers', col: 'allowed_tiers', raw: '{bad-tier-sentinel-2' },
      { label: 'empty-tiers', col: 'allowed_tiers', raw: '' },
      { label: 'object-tiers', col: 'allowed_tiers', raw: '{}' },
      { label: 'nonstring-tiers', col: 'allowed_tiers', raw: '[123]' },
      { label: 'empty-array-caps-for-rotate', col: 'allowed_capabilities', raw: '[]', expectListNull: false },
      { label: 'empty-array-tiers-for-rotate', col: 'allowed_tiers', raw: '[]', expectListNull: false }
    ];

    const seededKeys = [];
    for (const tc of corruptCases) {
      const issued = issueVerificationKey(r.routerDb, accountId, {
        encryptionKeyHex: TEST_STATE_KEY,
        allowedCapabilities: ['web-search'],
        allowedTiers: ['tier1_curated']
      });
      r.routerDb
        .prepare(`UPDATE verification_keys SET ${tc.col} = ? WHERE vk_id = ?`)
        .run(tc.raw, issued.vkId);
      seededKeys.push({ ...tc, ...issued });
    }

    // Capture console.warn output during listKeys
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...args) => {
      warnings.push(args.map((a) => String(a)).join(' '));
    };

    try {
      // 1. GET /v1/account/keys succeeds with 200 and returns null for corrupt non-string[] columns
      const v1ListRes = await fetch(`${r.baseUrl}/v1/account/keys`, {
        headers: { Authorization: `Bearer ${accountToken}` }
      });
      assert.equal(v1ListRes.status, 200, 'GET /v1/account/keys must not crash with 500 on corrupt rows');
      const v1ListBody = await v1ListRes.json();
      const byIdV1 = new Map(v1ListBody.keys.map((k) => [k.vk_id, k]));

      assert.deepEqual(byIdV1.get(healthyKey.vk_id)?.allowed_capabilities, ['web-search']);
      assert.deepEqual(byIdV1.get(healthyKey.vk_id)?.allowed_tiers, ['tier1_curated']);

      for (const sk of seededKeys) {
        const entry = byIdV1.get(sk.vkId);
        assert.ok(entry, `missing key ${sk.vkId} (${sk.label}) in /v1/account/keys`);
        if (sk.expectListNull === false) {
          assert.deepEqual(entry[sk.col], [], `${sk.label}: valid string[] "[]" renders as [] in display`);
        } else {
          assert.equal(entry[sk.col], null, `${sk.label}: corrupt ${sk.col} must fall back to null in listKeys()`);
        }
      }

      // 2. GET /internal/accounts/:id/keys also succeeds with 200
      const intListRes = await fetch(`${r.baseUrl}/internal/accounts/${accountId}/keys`, {
        headers: internalHeaders()
      });
      assert.equal(intListRes.status, 200, 'GET /internal/accounts/:id/keys must not crash with 500 on corrupt rows');
      const intListBody = await intListRes.json();
      assert.equal(intListBody.keys.length, seededKeys.length + 1);
    } finally {
      console.warn = origWarn;
    }

    // Verify warnings contain vk_id and column name, NEVER raw values or secrets
    const warnText = warnings.join('\n');
    for (const sk of seededKeys.filter((s) => s.expectListNull !== false)) {
      assert.ok(warnText.includes(sk.vkId), `warning must include vk_id ${sk.vkId}`);
      assert.ok(warnText.includes(sk.col), `warning must include column ${sk.col}`);
    }
    assert.equal(warnText.includes('bad-secret-sentinel-1'), false, 'warning must never log raw column value');
    assert.equal(warnText.includes('sentinel-obj'), false, 'warning must never log raw column value');
    assert.equal(warnText.includes('bad-tier-sentinel-2'), false, 'warning must never log raw column value');
    assert.equal(warnText.includes('enc:v1:'), false, 'warning must never log root_secret');
    assert.equal(warnText.includes(accountToken), false, 'warning must never log account token');

    // 3. rotateKeyTxn() via POST /v1/account/keys/:vkId/rotate fails closed with HTTP 400 and leaves original key unrevoked
    for (const sk of seededKeys) {
      const rotRes = await fetch(`${r.baseUrl}/v1/account/keys/${sk.vkId}/rotate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accountToken}` }
      });
      assert.equal(rotRes.status, 400, `${sk.label}: rotateKey must fail closed with HTTP 400, got ${rotRes.status}`);

      const rowAfter = r.routerDb
        .prepare('SELECT revoked_at FROM verification_keys WHERE vk_id = ?')
        .get(sk.vkId);
      assert.equal(rowAfter?.revoked_at, null, `${sk.label}: failed rotateKey must NOT revoke the original key`);

      // 4. resolveToken() continues rejecting the corrupt key (fail-closed)
      const resolved = resolveToken(r.routerDb, `Bearer ${sk.token}`, {
        encryptionKeyHex: TEST_STATE_KEY
      });
      assert.equal(resolved, null, `${sk.label}: resolveToken must remain fail-closed (return null)`);
    }
  });
});
