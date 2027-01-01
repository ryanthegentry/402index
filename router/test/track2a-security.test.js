import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { loadConfig } from '../dist/config.js';
import { openRouterDb } from '../dist/db.js';
import { createRouterApp } from '../dist/index.js';
import { createLedger } from '../dist/ledger.js';
import { createBillingLedger } from '../dist/billing/ledger.js';
import { createAccountsService } from '../dist/accounts.js';
import { issueVerificationKey } from '../dist/auth.js';
import { buildRoutes } from '../dist/routes/index.js';
import { fetchQuote } from '../dist/quote.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fx402 = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'l402space-402.json'), 'utf8'));

const STATE_KEY = 'cc'.repeat(32);
const INTERNAL_SECRET = 'test-track2a-internal-secret';
const ADMIN_SECRET = 'test-track2a-admin-secret';
const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];
const LOOPBACK_DNS = async () => [{ address: '127.0.0.1', family: 4 }];
const METADATA_DNS = async () => [{ address: '169.254.169.254', family: 4 }];

function makeEd25519Pem() {
  const { privateKey } = generateKeyPairSync('ed25519');
  return privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
}

function rawHttpRequest({ port, method = 'GET', path, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // non-JSON
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function startRouter(t, envOverrides = {}, overrides = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'track2a-router-'));
  const cfg = loadConfig({
    ROUTER_DATA_DIR: dataDir,
    ROUTER_STATE_KEY: STATE_KEY,
    SETTLEMENT_ADAPTER: 'mock',
    ROUTER_AUTH_MODE: 'required',
    ...envOverrides
  });
  const appBundle = createRouterApp(cfg, {
    resolveDns: PUBLIC_DNS,
    ...overrides
  });
  const server = await new Promise((resolve) => {
    const s = appBundle.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  t.after(async () => {
    await appBundle.shutdown();
    await new Promise((resolve) => server.close(resolve));
  });
  return { ...appBundle, cfg, port, baseUrl: `http://127.0.0.1:${port}` };
}

function seedAccountAndKey(router, { accountId, email }) {
  const now = Date.now();
  router.routerDb
    .prepare(
      `INSERT INTO accounts (account_id, email, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?)`
    )
    .run(accountId, email, now, now);
  const { vkId, token } = issueVerificationKey(router.routerDb, accountId, {
    encryptionKeyHex: router.cfg.stateKeyHex
  });
  return { accountId, vkId, token };
}

// =========================================================================
// 1. Root GET /receipts/:seq/proof removed; /v1/receipts/:seq/proof kept
// =========================================================================
describe('Track 2A.1: Root /receipts/:seq/proof removal & tenant-scoped /v1/receipts/:seq/proof', () => {
  test('GET /receipts/1/proof returns 404 even when receipts exist; authenticated /v1/receipts/1/proof enforces tenant ownership', async (t) => {
    const router = await startRouter(t, {
      ROUTER_RECEIPTS_ENABLED: 'true',
      ROUTER_RECEIPT_SIGNING_KEY: makeEd25519Pem()
    });
    const owner = seedAccountAndKey(router, {
      accountId: 'acct_' + '11'.repeat(16),
      email: 'owner@example.com'
    });
    const other = seedAccountAndKey(router, {
      accountId: 'acct_' + '22'.repeat(16),
      email: 'other@example.com'
    });

    const ledger = createLedger(router.routerDb, { receiptStore: router.receiptStore });
    const lid = ledger.recordSettlement({
      principal: owner.accountId,
      vkId: owner.vkId,
      serviceId: 'svc-receipt-owner',
      upstream: 'https://api.example.com/v1',
      rail: 'l402',
      network: 'lightning',
      route: 'direct-l402',
      adapter: 'mock',
      quotedSats: 100,
      settledSats: 100,
      feeSats: 0,
      chargedUsd: 0.1,
      btcUsd: 80000,
      paymentIntent: 'pi_test',
      jobNonce: 'nonce_1'
    });
    const rec = ledger.recordDelivery(lid, { delivered: true, latencyMs: 50 });
    assert.equal(rec.receipt_seq, 1);

    // Unauthenticated root endpoint is gone -> 404
    const rootRes = await fetch(`${router.baseUrl}/receipts/1/proof`);
    assert.equal(rootRes.status, 404);

    // Owner on /v1/receipts/1/proof -> 200
    const ownerRes = await fetch(`${router.baseUrl}/v1/receipts/1/proof`, {
      headers: { Authorization: `Bearer ${owner.token}` }
    });
    assert.equal(ownerRes.status, 200);
    const ownerBody = await ownerRes.json();
    assert.equal(ownerBody.seq, 1);

    // Other tenant on /v1/receipts/1/proof -> 404
    const otherRes = await fetch(`${router.baseUrl}/v1/receipts/1/proof`, {
      headers: { Authorization: `Bearer ${other.token}` }
    });
    assert.equal(otherRes.status, 404);
  });
});

// =========================================================================
// 2. /zero-cogs/catalog auth gating, no-store, and private-mesh Host bridge
// =========================================================================
describe('Track 2A.2: /zero-cogs/catalog gating, no-store & private-mesh Host rewrite', () => {
  test('unauthenticated /zero-cogs/catalog fails closed 401 with no-store & WWW-Authenticate even when authMode=off or secrets unset', async (t) => {
    const noSecrets = await startRouter(t, {
      ROUTER_AUTH_MODE: 'off',
      ROUTER_INTERNAL_SECRET: '',
      ROUTER_ADMIN_SECRET: ''
    });
    const r1 = await fetch(`${noSecrets.baseUrl}/zero-cogs/catalog`);
    assert.equal(r1.status, 401);
    assert.equal(r1.headers.get('cache-control'), 'no-store');
    assert.equal(r1.headers.get('www-authenticate'), 'Bearer');

    const withSecrets = await startRouter(t, {
      ROUTER_AUTH_MODE: 'off',
      ROUTER_INTERNAL_SECRET: INTERNAL_SECRET,
      ROUTER_ADMIN_SECRET: ADMIN_SECRET
    });
    const r2 = await fetch(`${withSecrets.baseUrl}/zero-cogs/catalog`);
    assert.equal(r2.status, 401);
    assert.equal(r2.headers.get('cache-control'), 'no-store');
    assert.equal(r2.headers.get('www-authenticate'), 'Bearer');

    // Works with x-402-internal-proxy-secret even when ROUTER_ALLOWED_HOSTS is unset
    const r3 = await fetch(`${withSecrets.baseUrl}/zero-cogs/catalog`, {
      headers: { 'x-402-internal-proxy-secret': INTERNAL_SECRET }
    });
    assert.equal(r3.status, 200);
    assert.equal(r3.headers.get('cache-control'), 'no-store');
    assert.equal((await r3.json()).ok, true);

    // Works with Bearer internalSecret or adminSecret
    const r4 = await fetch(`${withSecrets.baseUrl}/zero-cogs/catalog`, {
      headers: { Authorization: `Bearer ${INTERNAL_SECRET}` }
    });
    assert.equal(r4.status, 200);
    assert.equal(r4.headers.get('cache-control'), 'no-store');

    const r5 = await fetch(`${withSecrets.baseUrl}/zero-cogs/catalog`, {
      headers: { Authorization: `Bearer ${ADMIN_SECRET}` }
    });
    assert.equal(r5.status, 200);
    assert.equal(r5.headers.get('cache-control'), 'no-store');
  });

  test('private-mesh secret allows /zero-cogs/catalog and /health under ROUTER_ALLOWED_HOSTS while unauthenticated disallowed Host stays 403', async (t) => {
    const router = await startRouter(t, {
      ROUTER_ALLOWED_HOSTS: 'router.402index.io',
      ROUTER_INTERNAL_SECRET: INTERNAL_SECRET
    });

    // Unauthenticated /health with disallowed Host -> 403 (T10i invariant)
    const unauthHealth = await rawHttpRequest({
      port: router.port,
      path: '/health',
      headers: { Host: `router.railway.internal:${router.port}` }
    });
    assert.equal(unauthHealth.status, 403);

    // Authenticated mesh /health with disallowed Host -> 200
    const meshHealth = await rawHttpRequest({
      port: router.port,
      path: '/health',
      headers: {
        Host: `router.railway.internal:${router.port}`,
        'x-402-internal-proxy-secret': INTERNAL_SECRET
      }
    });
    assert.equal(meshHealth.status, 200);
    assert.equal(meshHealth.json?.status, 'ok');

    // Authenticated mesh /zero-cogs/catalog with disallowed Host -> 200 + Cache-Control: no-store
    const meshCatalog = await rawHttpRequest({
      port: router.port,
      path: '/zero-cogs/catalog',
      headers: {
        Host: `router.railway.internal:${router.port}`,
        'x-402-internal-proxy-secret': INTERNAL_SECRET
      }
    });
    assert.equal(meshCatalog.status, 200);
    assert.equal(meshCatalog.headers['cache-control'], 'no-store');
    assert.equal(meshCatalog.json?.ok, true);

    // Wrong mesh secret on /zero-cogs/catalog with disallowed Host -> 403
    const badCatalog = await rawHttpRequest({
      port: router.port,
      path: '/zero-cogs/catalog',
      headers: {
        Host: `router.railway.internal:${router.port}`,
        'x-402-internal-proxy-secret': 'wrong-secret'
      }
    });
    assert.equal(badCatalog.status, 403);
  });

  test('Track 2E (#594): router/railway.json sets healthcheckPath="/health" and narrowly allows GET/HEAD /health for Host: healthcheck.railway.app from loopback without weakening 403s', async (t) => {
    const railwayJson = JSON.parse(readFileSync(join(__dirname, '..', 'railway.json'), 'utf8'));
    assert.equal(railwayJson?.deploy?.healthcheckPath, '/health');

    const router = await startRouter(t, {
      ROUTER_ALLOWED_HOSTS: 'router.402index.io',
      ROUTER_INTERNAL_SECRET: INTERNAL_SECRET
    });

    // Allowed: GET /health and HEAD /health with Host: healthcheck.railway.app (and optional :port) from loopback
    for (const host of ['healthcheck.railway.app', 'healthcheck.railway.app:8080', 'HEALTHCHECK.RAILWAY.APP']) {
      const getRes = await rawHttpRequest({
        port: router.port,
        method: 'GET',
        path: '/health',
        headers: { Host: host }
      });
      assert.equal(getRes.status, 200, `GET /health with Host: ${host} must return 200`);
      assert.equal(getRes.json?.status, 'ok');

      const headRes = await rawHttpRequest({
        port: router.port,
        method: 'HEAD',
        path: '/health',
        headers: { Host: host }
      });
      assert.equal(headRes.status, 200, `HEAD /health with Host: ${host} must return 200`);
    }

    // Disallowed: non-GET/HEAD on /health, other paths with healthcheck.railway.app, lookalike hosts, and unauthenticated internal host
    const blockedCases = [
      ['POST /health healthcheck.railway.app', { method: 'POST', path: '/health', host: 'healthcheck.railway.app' }],
      ['GET /mcp healthcheck.railway.app', { method: 'GET', path: '/mcp', host: 'healthcheck.railway.app' }],
      ['GET /v1/discover healthcheck.railway.app', { method: 'GET', path: '/v1/discover', host: 'healthcheck.railway.app' }],
      ['GET /setup healthcheck.railway.app', { method: 'GET', path: '/setup', host: 'healthcheck.railway.app' }],
      ['GET /health lookalike subdomain', { method: 'GET', path: '/health', host: 'healthcheck.railway.app.evil.com' }],
      ['GET /health unauthenticated internal', { method: 'GET', path: '/health', host: 'router.railway.internal:8080' }]
    ];
    for (const [label, c] of blockedCases) {
      const res = await rawHttpRequest({
        port: router.port,
        method: c.method,
        path: c.path,
        headers: { Host: c.host }
      });
      assert.equal(res.status, 403, `${label} must stay 403, got ${res.status}`);
    }
  });
});

// =========================================================================
// 3. CORS preflight, allowlist, error handler CORS, WWW-Authenticate, RFC 9728
// =========================================================================
describe('Track 2A.3: CORS, WWW-Authenticate, and RFC 9728 /.well-known on router', () => {
  test('OPTIONS /mcp, /v1/discover, /v1/billing/topup/x402 return 204 pre-auth with complete CORS headers; malformed JSON 400 retains CORS', async (t) => {
    const router = await startRouter(t, {
      X402_TOPUP_ENABLED: 'false'
    });
    const acct = seedAccountAndKey(router, {
      accountId: 'acct_' + '33'.repeat(16),
      email: 'cors@example.com'
    });

    for (const path of ['/mcp', '/v1/discover', '/v1/billing/topup/x402']) {
      const res = await fetch(`${router.baseUrl}${path}`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://client.example' }
      });
      assert.equal(res.status, 204, `OPTIONS ${path} expected 204, got ${res.status}`);
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.equal(res.headers.get('access-control-allow-credentials'), null);
      assert.equal(res.headers.get('access-control-max-age'), '86400');
      assert.equal(res.headers.get('cache-control'), 'no-store');
      const allowMethods = res.headers.get('access-control-allow-methods') || '';
      for (const m of ['GET', 'POST', 'DELETE', 'OPTIONS']) {
        assert.ok(allowMethods.includes(m), `missing method ${m} on ${path}`);
      }
      const allowHeaders = (res.headers.get('access-control-allow-headers') || '').toLowerCase();
      for (const h of [
        'authorization',
        'content-type',
        'mcp-protocol-version',
        'mcp-session-id',
        'mcp-method',
        'mcp-name',
        'last-event-id',
        'idempotency-key',
        'payment-signature',
        'x-payment',
        'x-402-referer',
        'x-402-title'
      ]) {
        assert.ok(allowHeaders.includes(h), `missing allow-header ${h} on ${path}`);
      }
      const exposeHeaders = (res.headers.get('access-control-expose-headers') || '').toLowerCase();
      for (const h of [
        'mcp-session-id',
        'mcp-protocol-version',
        'www-authenticate',
        'retry-after',
        'payment-required',
        'payment-response',
        'idempotency-replayed'
      ]) {
        assert.ok(exposeHeaders.includes(h), `missing expose-header ${h} on ${path}`);
      }
    }

    // Malformed JSON POST /v1/invoke -> 400 JSON with CORS headers
    const badJson = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: {
        Origin: 'https://client.example',
        Authorization: `Bearer ${acct.token}`,
        'Content-Type': 'application/json'
      },
      body: '{"broken":'
    });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.headers.get('access-control-allow-origin'), '*');
    assert.equal(badJson.headers.get('access-control-allow-credentials'), null);
  });

  test('ROUTER_CORS_ALLOWED_ORIGINS reflects only allowlisted origins with Vary: Origin and rejects unlisted/null origins', async (t) => {
    const router = await startRouter(t, {
      ROUTER_CORS_ALLOWED_ORIGINS: 'https://app.example.com, https://studio.example.org/'
    });

    const allowed = await fetch(`${router.baseUrl}/v1/discover`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://app.example.com' }
    });
    assert.equal(allowed.status, 204);
    assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://app.example.com');
    assert.match(allowed.headers.get('vary') || '', /\bOrigin\b/i);
    assert.equal(allowed.headers.get('access-control-allow-credentials'), null);

    for (const badOrigin of ['https://evil.example', 'null']) {
      const rejected = await fetch(`${router.baseUrl}/v1/discover`, {
        method: 'OPTIONS',
        headers: { Origin: badOrigin }
      });
      assert.equal(rejected.status, 204);
      assert.equal(rejected.headers.get('access-control-allow-origin'), null);
      assert.match(rejected.headers.get('vary') || '', /\bOrigin\b/i);
      assert.equal(rejected.headers.get('access-control-allow-credentials'), null);
    }
  });

  test('WWW-Authenticate emitted on /mcp, /v1/*, and /v1/billing/topup/x402 401s; /.well-known serves RFC 9728 JSON and compact JSON 404', async (t) => {
    const router = await startRouter(t, {
      ROUTER_BIND_HOST: '0.0.0.0',
      ROUTER_PUBLIC_URL: 'https://router-spoof.example.com',
      CONSOLE_PUBLIC_URL: 'https://402index.io',
      X402_TOPUP_ENABLED: 'true',
      X402_TOPUP_PAY_TO: '0x1111111111111111111111111111111111111111',
      X402_FACILITATOR_URL: 'https://facilitator.example.com'
    });

    // /mcp 401 derives resource_metadata strictly from CONSOLE_PUBLIC_URL (ignores Host and ROUTER_PUBLIC_URL)
    const mcp401 = await rawHttpRequest({
      port: router.port,
      method: 'POST',
      path: '/mcp',
      headers: {
        Host: 'evil-host.example',
        'Content-Type': 'application/json'
      },
      body: '{}'
    });
    assert.equal(mcp401.status, 401);
    assert.equal(
      mcp401.headers['www-authenticate'],
      'Bearer resource_metadata="https://402index.io/.well-known/oauth-protected-resource"'
    );

    // /v1/discover 401 -> WWW-Authenticate: Bearer
    const v1NoAuth = await fetch(`${router.baseUrl}/v1/discover`);
    assert.equal(v1NoAuth.status, 401);
    assert.equal(v1NoAuth.headers.get('www-authenticate'), 'Bearer');

    const v1BadTok = await fetch(`${router.baseUrl}/v1/discover`, {
      headers: { Authorization: 'Bearer vk_invalid.badpayload' }
    });
    assert.equal(v1BadTok.status, 401);
    assert.equal(v1BadTok.headers.get('www-authenticate'), 'Bearer');

    // Deleted account token on /v1/discover & /v1/billing/topup/x402 -> 401 + WWW-Authenticate: Bearer
    const ghostAcct = seedAccountAndKey(router, {
      accountId: 'acct_' + '44'.repeat(16),
      email: 'ghost@example.com'
    });
    router.routerDb.prepare('DELETE FROM accounts WHERE account_id = ?').run(ghostAcct.accountId);

    const v1Ghost = await fetch(`${router.baseUrl}/v1/discover`, {
      headers: { Authorization: `Bearer ${ghostAcct.token}` }
    });
    assert.equal(v1Ghost.status, 401);
    assert.equal(v1Ghost.headers.get('www-authenticate'), 'Bearer');

    // /v1/billing/topup/x402 401 cases: missing auth, invalid token, deleted account
    for (const headers of [
      {},
      { Authorization: 'Bearer vk_invalid.bad' },
      { Authorization: 'Bearer invalid-session-token' },
      { Authorization: `Bearer ${ghostAcct.token}` }
    ]) {
      const topup401 = await fetch(`${router.baseUrl}/v1/billing/topup/x402`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ pack_id: 'pack_10' })
      });
      assert.equal(topup401.status, 401);
      assert.equal(topup401.headers.get('www-authenticate'), 'Bearer');
    }

    // RFC 9728 /.well-known endpoints on router
    for (const path of [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp'
    ]) {
      const res = await fetch(`${router.baseUrl}${path}`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'public, max-age=3600');
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
      const body = await res.json();
      assert.deepEqual(body, {
        resource: 'https://402index.io/mcp',
        bearer_methods_supported: ['header'],
        resource_documentation: 'https://402index.io/api-docs',
        scopes_supported: ['discover', 'invoke', 'account:read', 'receipts:read']
      });

      const headRes = await fetch(`${router.baseUrl}${path}`, { method: 'HEAD' });
      assert.equal(headRes.status, 200);

      const optRes = await fetch(`${router.baseUrl}${path}`, { method: 'OPTIONS' });
      assert.equal(optRes.status, 204);
      assert.equal(optRes.headers.get('access-control-max-age'), '86400');
      assert.equal(optRes.headers.get('access-control-allow-origin'), '*');
    }

    // Unknown /.well-known path -> compact JSON 404
    const unknownWk = await fetch(`${router.baseUrl}/.well-known/foo`);
    assert.equal(unknownWk.status, 404);
    assert.equal(unknownWk.headers.get('cache-control'), 'no-store');
    assert.equal(unknownWk.headers.get('access-control-allow-origin'), '*');
    assert.equal(unknownWk.headers.get('cross-origin-resource-policy'), 'cross-origin');
    assert.deepEqual(await unknownWk.json(), { error: 'Not found' });
  });
});

// =========================================================================
// 4. Two-tier per-IP rate limiting on /v1/* and /mcp
// =========================================================================
describe('Track 2A.4: Two-tier per-IP rate limiting on /v1/* and /mcp', () => {
  test('/v1/* isolates unauth/bad-Bearer IP bucket (maxRequests=3) from valid Bearer IP bucket (authIpMaxRequests=5) while keeping per-key cap at 3', async (t) => {
    let now = 1_760_000_000_000;
    const router = await startRouter(
      t,
      { ROUTER_AUTH_MODE: 'required' },
      {
        nowMs: () => now,
        restV1RateLimit: { maxRequests: 3, authIpMaxRequests: 5, windowMs: 60_000 }
      }
    );
    const acctA = seedAccountAndKey(router, {
      accountId: 'acct_' + '51'.repeat(16),
      email: 'rl-a@example.com'
    });
    const acctB = seedAccountAndKey(router, {
      accountId: 'acct_' + '52'.repeat(16),
      email: 'rl-b@example.com'
    });

    const sharedIp = '198.51.100.77';

    // Exhaust unauth bucket (3 requests: missing auth, X-API-Key, invalid Bearer)
    assert.equal(
      (await fetch(`${router.baseUrl}/v1/account/balance`, { headers: { 'x-forwarded-for': sharedIp } })).status,
      401
    );
    assert.equal(
      (
        await fetch(`${router.baseUrl}/v1/account/balance`, {
          headers: { 'x-forwarded-for': sharedIp, 'x-api-key': 'some-key' }
        })
      ).status,
      401
    );
    assert.equal(
      (
        await fetch(`${router.baseUrl}/v1/account/balance`, {
          headers: { 'x-forwarded-for': sharedIp, Authorization: 'Bearer vk_bad.garbage' }
        })
      ).status,
      401
    );

    // 4th bad request from same IP -> 429
    const bad4 = await fetch(`${router.baseUrl}/v1/account/balance`, {
      headers: { 'x-forwarded-for': sharedIp, Authorization: 'Bearer vk_bad.garbage' }
    });
    assert.equal(bad4.status, 429);
    assert.ok(Number(bad4.headers.get('retry-after')) >= 1);

    // Valid Bearer callers behind the SAME IP MUST NOT be blocked by unauth exhaustion!
    // Account A uses 3 calls (hits its per-key/account cap of 3), Account B uses 2 calls (total auth IP = 5).
    for (let i = 0; i < 3; i++) {
      const r = await fetch(`${router.baseUrl}/v1/account/balance`, {
        headers: { 'x-forwarded-for': sharedIp, Authorization: `Bearer ${acctA.token}` }
      });
      assert.equal(r.status, 200, `acctA call ${i + 1} expected 200, got ${r.status}`);
    }

    // Account A's 4th call from a DIFFERENT IP hits its per-key/account cap (3/min)
    const acctAOverKey = await fetch(`${router.baseUrl}/v1/account/balance`, {
      headers: { 'x-forwarded-for': '198.51.100.88', Authorization: `Bearer ${acctA.token}` }
    });
    assert.equal(acctAOverKey.status, 429);

    // Account B uses calls 4 and 5 on sharedIp -> 200
    for (let i = 0; i < 2; i++) {
      const r = await fetch(`${router.baseUrl}/v1/account/balance`, {
        headers: { 'x-forwarded-for': sharedIp, Authorization: `Bearer ${acctB.token}` }
      });
      assert.equal(r.status, 200, `acctB call ${i + 1} expected 200, got ${r.status}`);
    }

    // 6th valid Bearer call on sharedIp (acctB still under its 3/min cap) hits authIpLimiter (5/min) -> 429
    const authIp429 = await fetch(`${router.baseUrl}/v1/account/balance`, {
      headers: { 'x-forwarded-for': sharedIp, Authorization: `Bearer ${acctB.token}` }
    });
    assert.equal(authIp429.status, 429);
    assert.ok(Number(authIp429.headers.get('retry-after')) >= 1);
  });

  test('/mcp isolates unauth/bad-Bearer IP bucket (maxRequests=3) from valid Bearer IP bucket (authIpMaxRequests=5) while keeping per-key cap at 3', async (t) => {
    let now = 1_760_000_000_000;
    const router = await startRouter(
      t,
      { ROUTER_AUTH_MODE: 'required' },
      {
        nowMs: () => now,
        mcpRateLimit: { maxRequests: 3, authIpMaxRequests: 5, windowMs: 60_000 }
      }
    );
    const acctA = seedAccountAndKey(router, {
      accountId: 'acct_' + '61'.repeat(16),
      email: 'mcp-rl-a@example.com'
    });
    const acctB = seedAccountAndKey(router, {
      accountId: 'acct_' + '62'.repeat(16),
      email: 'mcp-rl-b@example.com'
    });

    let mcpReqId = 1;
    const sendMcp = (ip, extraHeaders = {}) => {
      mcpReqId += 1;
      return fetch(`${router.baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-method': 'tools/list',
          'x-forwarded-for': ip,
          ...extraHeaders
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: mcpReqId,
          method: 'tools/list',
          params: {
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {}, url: {} } },
              'io.modelcontextprotocol/clientInfo': { name: 'track2a-rl-agent', version: '1.0.0' }
            }
          }
        })
      });
    };

    const sharedIp = '203.0.113.55';
    assert.equal((await sendMcp(sharedIp)).status, 401);
    assert.equal((await sendMcp(sharedIp, { 'x-api-key': 'nope' })).status, 401);
    assert.equal((await sendMcp(sharedIp, { Authorization: 'Bearer bad.token' })).status, 401);
    assert.equal((await sendMcp(sharedIp, { Authorization: 'Bearer bad.token' })).status, 429);

    // Valid callers across acctA (3) + acctB (2) succeed on sharedIp
    for (let i = 0; i < 3; i++) {
      const r = await sendMcp(sharedIp, { Authorization: `Bearer ${acctA.token}` });
      assert.equal(r.status, 200, `mcp acctA ${i + 1} expected 200, got ${r.status}`);
    }
    // Single-key cap at 3 even from another IP
    assert.equal((await sendMcp('203.0.113.56', { Authorization: `Bearer ${acctA.token}` })).status, 429);

    for (let i = 0; i < 2; i++) {
      const r = await sendMcp(sharedIp, { Authorization: `Bearer ${acctB.token}` });
      assert.equal(r.status, 200, `mcp acctB ${i + 1} expected 200, got ${r.status}`);
    }
    // 6th valid Bearer on sharedIp -> 429
    const r6 = await sendMcp(sharedIp, { Authorization: `Bearer ${acctB.token}` });
    assert.equal(r6.status, 429);
    assert.ok(Number(r6.headers.get('retry-after')) >= 1);
  });
});

// =========================================================================
// 5. Corrupt caveats_json fail-closed in real SQLite
// =========================================================================
describe('Track 2A.5: Corrupt caveats_json fails closed in pollDeviceAuth', () => {
  test('corrupt or schema-invalid caveats_json returns invalid_grant, marks device_code expired, and inserts zero verification_keys', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'track2a-caveats-'));
    const db = openRouterDb(dir);
    t.after(() => {
      if (db.open) db.close();
    });
    let now = 1_760_000_000_000;
    const billingLedger = createBillingLedger(db);
    const accountsService = createAccountsService(db, {
      encryptionKeyHex: STATE_KEY,
      consolePublicUrl: 'https://402index.io',
      billingLedger,
      nowMs: () => now
    });

    const login = accountsService.oauthGithubLogin({
      github_id: '4242',
      github_login: 'caveat-dev',
      email: 'caveat@example.com'
    });
    const accountId = login.account.account_id;

    const corruptPayloads = [
      '{bad',
      '',
      'null',
      '{}',
      '[]',
      '{"max_usd_per_run":1}',
      '{"maxUsdPerRun":-5,"maxUsdDaily":null,"expiresAt":null,"allowedCapabilities":null,"allowedTiers":null}'
    ];

    for (const badJson of corruptPayloads) {
      const started = accountsService.startDeviceAuth();
      accountsService.approveDeviceAuth({
        user_code: started.user_code,
        account_id: accountId
      });
      db.prepare('UPDATE cli_device_codes SET caveats_json = ? WHERE user_code = ?').run(
        badJson,
        started.user_code
      );

      now += 6_000;
      const outcome = accountsService.pollDeviceAuth(started.device_code);
      assert.equal(outcome.ok, false, `expected ok:false for caveats_json=${JSON.stringify(badJson)}`);
      assert.equal(
        outcome.error,
        'invalid_grant',
        `expected invalid_grant for caveats_json=${JSON.stringify(badJson)}, got ${outcome.error}`
      );

      const row = db
        .prepare('SELECT status FROM cli_device_codes WHERE user_code = ?')
        .get(started.user_code);
      assert.equal(
        row.status,
        'expired',
        `expected cli_device_codes.status='expired' for caveats_json=${JSON.stringify(badJson)}`
      );

      const vkCount = db.prepare('SELECT COUNT(*) AS c FROM verification_keys').get().c;
      assert.equal(vkCount, 0, `expected zero verification_keys after corrupt caveats_json=${JSON.stringify(badJson)}`);
    }
  });
});

// =========================================================================
// 6. l402space SSRF & zero-redirect hardening
// =========================================================================
describe('Track 2A.6: l402space quote/fetchQuote & redeem SSRF and zero-redirect hardening', () => {
  const CANDIDATE = {
    id: 'svc-l402space-sec',
    name: 'Test Service',
    url: 'https://api.example.com/v1/prompt',
    priceSats: 580,
    latencyMs: 100,
    httpMethod: 'GET',
    score: 1,
    fallback: false
  };

  test('fetchQuote and l402space.quote reject loopback/private SSRF URLs, private DNS, and 302 redirects', async () => {
    // 1. Direct loopback/private upstream URL rejected before fetchImpl is called
    let fetchCalled = false;
    const neverFetch = async () => {
      fetchCalled = true;
      return new Response('should not run', { status: 402 });
    };
    await assert.rejects(
      () => fetchQuote('http://127.0.0.1:8080/admin', { fetchImpl: neverFetch, resolveDns: PUBLIC_DNS }),
      /SSRF|private|loopback|blocked|not allowed/i
    );
    await assert.rejects(
      () => fetchQuote('http://169.254.169.254/latest/meta-data/', { fetchImpl: neverFetch, resolveDns: PUBLIC_DNS }),
      /SSRF|private|loopback|blocked|not allowed/i
    );
    assert.equal(fetchCalled, false);

    // 2. Private DNS resolution rejected
    const [routeLoopback] = buildRoutes(['l402space'], { resolveDns: LOOPBACK_DNS });
    await assert.rejects(
      () =>
        routeLoopback.quote(
          CANDIDATE,
          { url: 'https://api.example.com/v1/prompt', method: 'GET' },
          { fetchImpl: neverFetch }
        ),
      /SSRF|private|loopback|blocked|not allowed/i
    );
    const [routeMeta] = buildRoutes(['l402space'], { resolveDns: METADATA_DNS });
    await assert.rejects(
      () =>
        routeMeta.quote(
          CANDIDATE,
          { url: 'https://api.example.com/v1/prompt', method: 'GET' },
          { fetchImpl: neverFetch }
        ),
      /SSRF|private|loopback|blocked|not allowed/i
    );

    // 3. 302 redirect on quote rejected (maxRedirects: 0)
    const [routePublic] = buildRoutes(['l402space'], { resolveDns: PUBLIC_DNS });
    const redirectFetch = async () =>
      new Response('', { status: 302, headers: { location: 'https://l402.space/other' } });
    await assert.rejects(
      () =>
        routePublic.quote(
          CANDIDATE,
          { url: 'https://api.example.com/v1/prompt', method: 'GET' },
          { fetchImpl: redirectFetch }
        ),
      /redirect|SSRF/i
    );
  });

  test('l402space.redeem rejects private/loopback URLs, private DNS, and 302 redirects without forwarding Authorization, and preserves Authorization: L402 on 200', async () => {
    const proof = 'ab'.repeat(32);
    let fetchCalls = [];

    // Loopback URL blocked before fetch
    const [routePublic] = buildRoutes(['l402space'], { resolveDns: PUBLIC_DNS });
    await assert.rejects(
      () =>
        routePublic.redeem(
          { redeem_url: 'http://127.0.0.1:9999/secret', http_method: 'GET', body: null, credential: 'TOK' },
          { proof },
          {
            timeoutMs: 5000,
            fetchImpl: async (url, init) => {
              fetchCalls.push({ url, init });
              return new Response('nope', { status: 200 });
            }
          }
        ),
      /SSRF|private|loopback|blocked|not allowed/i
    );
    assert.equal(fetchCalls.length, 0);

    // Private DNS blocked before fetch
    const [routePrivateDns] = buildRoutes(['l402space'], { resolveDns: METADATA_DNS });
    await assert.rejects(
      () =>
        routePrivateDns.redeem(
          { redeem_url: 'https://l402.space/l402/https%3A%2F%2Fapi.example.com', http_method: 'GET', body: null, credential: 'TOK' },
          { proof },
          {
            timeoutMs: 5000,
            fetchImpl: async (url, init) => {
              fetchCalls.push({ url, init });
              return new Response('nope', { status: 200 });
            }
          }
        ),
      /SSRF|private|loopback|blocked|not allowed/i
    );
    assert.equal(fetchCalls.length, 0);

    // 302 redirect rejected (must NOT follow redirect or leak Authorization to redirect target)
    fetchCalls = [];
    await assert.rejects(
      () =>
        routePublic.redeem(
          { redeem_url: 'https://l402.space/l402/https%3A%2F%2Fapi.example.com', http_method: 'GET', body: null, credential: 'TOK' },
          { proof },
          {
            timeoutMs: 5000,
            fetchImpl: async (url, init) => {
              fetchCalls.push({ url: String(url), redirect: init?.redirect, auth: init?.headers?.Authorization });
              return new Response('', { status: 302, headers: { location: 'https://evil.example/steal' } });
            }
          }
        ),
      /redirect|SSRF/i
    );
    assert.equal(fetchCalls.length, 1, 'must NOT follow 302 redirect');
    assert.equal(fetchCalls[0].redirect, 'manual');

    // Normal 200 preserves Authorization: L402 <cred>:<proof>
    fetchCalls = [];
    const okRes = await routePublic.redeem(
      { redeem_url: 'https://l402.space/l402/https%3A%2F%2Fapi.example.com', http_method: 'POST', body: '{"x":1}', credential: 'CRED_123' },
      { proof },
      {
        timeoutMs: 5000,
        fetchImpl: async (url, init) => {
          fetchCalls.push({ url: String(url), auth: init?.headers?.Authorization, redirect: init?.redirect });
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
      }
    );
    assert.equal(okRes.status, 200);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].auth, `L402 CRED_123:${proof}`);
    assert.equal(fetchCalls[0].redirect, 'manual');

    // Sanity: normal quote works with fx402 + PUBLIC_DNS
    const q = await routePublic.quote(
      CANDIDATE,
      { url: 'https://api.example.com/v1/prompt', method: 'GET' },
      {
        fetchImpl: async (_url, init) => {
          assert.equal(init?.redirect, 'manual');
          return new Response(JSON.stringify(fx402.body), {
            status: 402,
            headers: { 'www-authenticate': fx402.wwwAuthenticate, 'content-type': 'application/json' }
          });
        }
      }
    );
    assert.equal(q.paymentRequest.amountSats, 580);
  });
});
