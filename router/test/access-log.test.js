import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig } from '../dist/config.js';
import { createRouterApp } from '../dist/index.js';
import { secretEnvFromConfig } from '../dist/backup.js';
import { issueVerificationKey } from '../dist/auth.js';
import { createAdapterRegistry } from '../dist/settlement/index.js';
import { createZeroCogsSettlement } from '../dist/settlement/zero-cogs.js';
import {
  matchesAccessLogAllowlist,
  sanitizeAccessLogError,
  sanitizeAccessLogPath,
  sanitizeRouteOrService
} from '../dist/access-log.js';

const TEST_STATE_KEY = '55'.repeat(32);
const TEST_INTERNAL_SECRET = 'test-access-log-internal-secret';
const TEST_ADMIN_SECRET = 'test-access-log-admin-secret';
const TEST_ZAPRITE_API_KEY = 'test-zaprite-api-key-access-log';
const TEST_ZAPRITE_WEBHOOK_TOKEN = 'test_zaprite_webhook_token_access_log_001';
const TEST_ZAPRITE_ORG_ID = 'org_zaprite_access_log_001';
const TEST_PRIVY_APP_SECRET = 'test-privy-app-secret-access-log';
const TEST_PRIVACY_TENANT_SALT = 'test-privacy-tenant-salt-access-log';
const TEST_VENDOR_KEY_EXA = 'test-exa-key';
const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];
const BASE_NOW_MS = Date.UTC(2027, 0, 1, 22, 0, 0);

const EXPECTED_KEYS = [
  'duration_ms',
  'error_code',
  'error_summary',
  'event',
  'method',
  'path',
  'rail',
  'route_or_service',
  'status',
  'ts'
];

let rpcSeq = 0;

function makeBaseEnv(dataDir, extra = {}) {
  return {
    ROUTER_STATE_KEY: TEST_STATE_KEY,
    ROUTER_DATA_DIR: dataDir,
    ROUTER_AUTH_MODE: 'required',
    ROUTER_INTERNAL_SECRET: TEST_INTERNAL_SECRET,
    ROUTER_ADMIN_SECRET: TEST_ADMIN_SECRET,
    SETTLEMENT_ADAPTER: 'mock',
    ROUTER_ROUTE_ORDER: 'saas-reseller,direct-x402',
    ZAPRITE_TOPUP_ENABLED: 'true',
    ZAPRITE_API_KEY: TEST_ZAPRITE_API_KEY,
    ZAPRITE_API_BASE: 'https://api.zaprite.com',
    ZAPRITE_WEBHOOK_TOKEN: TEST_ZAPRITE_WEBHOOK_TOKEN,
    ZAPRITE_ORG_ID: TEST_ZAPRITE_ORG_ID,
    PRIVY_APP_SECRET: TEST_PRIVY_APP_SECRET,
    PRIVACY_TENANT_SALT: TEST_PRIVACY_TENANT_SALT,
    VENDOR_KEY_EXA: TEST_VENDOR_KEY_EXA,
    ...extra
  };
}

function makeTestRegistry() {
  const registry = createAdapterRegistry();
  registry.register(createZeroCogsSettlement());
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
      txHash: '0x' + 'cd'.repeat(32)
    })
  });
  return registry;
}

function makeX402ChallengeHeader(amountMicros = 10_000) {
  return Buffer.from(
    JSON.stringify({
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
    }),
    'utf8'
  ).toString('base64');
}

function assertValidLogLine(rawLine, extraForbidden = []) {
  assert.equal(typeof rawLine, 'string');
  assert.ok(!rawLine.includes('\n') && !rawLine.includes('\r'), 'log line must be single-line');
  const parsed = JSON.parse(rawLine);
  assert.deepEqual(Object.keys(parsed).sort(), EXPECTED_KEYS);
  assert.match(parsed.ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.ok(['http_req', 'invoke_error', 'zaprite_webhook'].includes(parsed.event));
  assert.equal(typeof parsed.method, 'string');
  assert.equal(typeof parsed.path, 'string');
  assert.equal(typeof parsed.status, 'number');
  assert.equal(Number.isInteger(parsed.duration_ms), true);
  assert.ok(parsed.duration_ms >= 0);

  const forbidden = [
    '127.0.0.1',
    '::1',
    'x-forwarded-for',
    'acct_',
    '402a_',
    '402r_',
    'beta_',
    'vk_',
    'sk_live_',
    'sk_test_',
    'rk_live_',
    'rk_test_',
    'whsec_',
    TEST_ZAPRITE_API_KEY,
    TEST_ZAPRITE_WEBHOOK_TOKEN,
    TEST_ZAPRITE_ORG_ID,
    TEST_PRIVY_APP_SECRET,
    TEST_PRIVACY_TENANT_SALT,
    TEST_VENDOR_KEY_EXA,
    ...extraForbidden
  ];
  for (const needle of forbidden) {
    assert.ok(!rawLine.includes(needle), `log line leaked forbidden substring "${needle}": ${rawLine}`);
  }
  return parsed;
}

async function startTestRouter(t, { envOverrides = {}, overrides = {} } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'access-log-test-'));
  const cfg = loadConfig(makeBaseEnv(dataDir, envOverrides));
  const lines = [];
  const router = createRouterApp(cfg, {
    resolveDns: PUBLIC_DNS,
    btcUsd: async () => 100_000,
    registry: makeTestRegistry(),
    nowMs: () => BASE_NOW_MS,
    accessLogSink: (line) => lines.push(line),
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
  return { ...router, cfg, port, baseUrl, lines };
}

function seedAccountAndKey(router, { accountId = 'acct_' + '11'.repeat(16), paidMicros = 5_000_000, frozenAtMs = null } = {}) {
  router.routerDb
    .prepare(
      `INSERT INTO accounts (account_id, account_token_hash, stripe_customer_id, frozen_at_ms, created_at_ms, updated_at_ms)
       VALUES (?, NULL, NULL, ?, ?, ?)`
    )
    .run(accountId, frozenAtMs, BASE_NOW_MS, BASE_NOW_MS);
  if (paidMicros > 0) {
    router.billingLedger.creditAccount({
      accountId,
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: paidMicros,
      refId: `seed-${accountId}-${Math.random()}`,
      nowMs: BASE_NOW_MS
    });
  }
  const issued = issueVerificationKey(router.routerDb, accountId, {
    encryptionKeyHex: TEST_STATE_KEY,
    nowMs: BASE_NOW_MS
  });
  return { accountId, vkId: issued.vkId, token: issued.token };
}

async function sendChunkedPost(port, path, headers, bodyStr, delayMs = 25) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          ...headers,
          'Transfer-Encoding': 'chunked'
        }
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8')
          });
        });
      }
    );
    req.on('error', reject);
    const mid = Math.max(1, Math.floor(bodyStr.length / 2));
    req.flushHeaders();
    setTimeout(() => {
      req.write(bodyStr.slice(0, mid));
      setTimeout(() => {
        req.end(bodyStr.slice(mid));
      }, delayMs);
    }, delayMs);
  });
}

async function waitForLogLines(lines, expectedCount, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (lines.length < expectedCount && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
}

function makeMcpCallPayload(name, args = {}) {
  rpcSeq += 1;
  return JSON.stringify({
    jsonrpc: '2.0',
    id: rpcSeq,
    method: 'tools/call',
    params: {
      name,
      arguments: args,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {}, url: {} } },
        'io.modelcontextprotocol/clientInfo': { name: 'access-log-test', version: '1.0.0' }
      }
    }
  });
}

async function mcpCall(baseUrl, name, args, token) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-method': 'tools/call',
      'mcp-name': name,
      ...(token ? { authorization: `Bearer ${token}` } : {})
    },
    body: makeMcpCallPayload(name, args)
  });
  const text = await res.text();
  return { status: res.status, text };
}

// =========================================================================
// 1. Config gating tests
// =========================================================================
describe('access-log config gating', () => {
  test('defaults to false when NODE_ENV is unset, true in NODE_ENV=production, honors explicit flags, and ignores global process.env.NODE_ENV', (t) => {
    const prevNodeEnv = process.env.NODE_ENV;
    t.after(() => {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
    });

    const minEnv = { ROUTER_STATE_KEY: TEST_STATE_KEY };
    assert.equal(loadConfig(minEnv).accessLogEnabled, false);
    assert.equal(loadConfig({ ...minEnv, NODE_ENV: 'production' }).accessLogEnabled, true);
    assert.equal(
      loadConfig({ ...minEnv, NODE_ENV: 'production', ROUTER_ACCESS_LOG: 'false' }).accessLogEnabled,
      false
    );
    assert.equal(loadConfig({ ...minEnv, ROUTER_ACCESS_LOG: 'true' }).accessLogEnabled, true);
    assert.throws(
      () => loadConfig({ ...minEnv, ROUTER_ACCESS_LOG: 'yes' }),
      /ROUTER_ACCESS_LOG/
    );

    process.env.NODE_ENV = 'production';
    assert.equal(
      loadConfig({ ...minEnv, NODE_ENV: 'development' }).accessLogEnabled,
      false
    );
  });
});

// =========================================================================
// 2. Unit allowlist & sanitizer tests
// =========================================================================
describe('access-log allowlist & sanitizers', () => {
  test('matchesAccessLogAllowlist matches only /mcp, /v1, /webhooks/zaprite case-insensitively after slash collapse', () => {
    for (const allowed of [
      '/mcp',
      '/MCP/',
      '//mcp//extra?a=1',
      '/v1',
      '/V1/invoke',
      '/webhooks/zaprite',
      '//webhooks/ZAPRITE/tok/extra'
    ]) {
      assert.equal(matchesAccessLogAllowlist(allowed), true, `expected allowlist match for ${allowed}`);
    }
    for (const excluded of [
      '/',
      '/health',
      '/internal/outcomes',
      '/admin/backup',
      '/zero-cogs/catalog',
      '/webhooks/stripe',
      '/.well-known/oauth-protected-resource',
      '/mcp2',
      '/v10/invoke',
      '/webhooks/zaprite2'
    ]) {
      assert.equal(matchesAccessLogAllowlist(excluded), false, `expected allowlist exclusion for ${excluded}`);
    }
  });

  test('sanitizeAccessLogPath strips queries/fragments, redacts dynamic tokens/ids/non-canonical slugs/control chars/secrets', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'access-log-path-'));
    try {
      const cfg = loadConfig(makeBaseEnv(dataDir));
      const secretEnv = secretEnvFromConfig(cfg);

      assert.equal(
        sanitizeAccessLogPath('/v1/invoke?q=secret#frag', secretEnv),
        '/v1/invoke'
      );
      assert.equal(
        sanitizeAccessLogPath('//webhooks/ZAPRITE/tok/extra', secretEnv),
        '/webhooks/zaprite/[REDACTED]'
      );
      assert.equal(
        sanitizeAccessLogPath('/v1/account/keys/vk_123.mac/rotate', secretEnv),
        '/v1/account/keys/[REDACTED]/rotate'
      );
      assert.equal(
        sanitizeAccessLogPath('/v1/account/keys/vk_123', secretEnv),
        '/v1/account/keys/[REDACTED]'
      );
      assert.equal(
        sanitizeAccessLogPath('/v1/account/keys/attenuate', secretEnv),
        '/v1/account/keys/attenuate'
      );
      assert.equal(
        sanitizeAccessLogPath('/v1/billing/topup/zaprite/ord_123', secretEnv),
        '/v1/billing/topup/zaprite/[REDACTED]'
      );
      assert.equal(
        sanitizeAccessLogPath('/v1/route/web-search', secretEnv),
        '/v1/route/web-search'
      );
      assert.equal(
        sanitizeAccessLogPath('/v1/route/WEB-SEARCH', secretEnv),
        '/v1/route/web-search'
      );
      assert.equal(
        sanitizeAccessLogPath('/v1/route/vk_secret_999', secretEnv),
        '/v1/route/[REDACTED]'
      );
      assert.equal(
        sanitizeAccessLogPath('/v1/route/web-search/extra', secretEnv),
        '/v1/route/[REDACTED]'
      );
      assert.equal(
        sanitizeAccessLogPath('/v1/receipts/42/proof', secretEnv),
        '/v1/receipts/42/proof'
      );
      assert.equal(
        sanitizeAccessLogPath('/v1/receipts/abc/proof', secretEnv),
        '/v1/receipts/[REDACTED]/proof'
      );
      assert.equal(
        sanitizeAccessLogPath('/v1/receipts/0/proof', secretEnv),
        '/v1/receipts/[REDACTED]/proof'
      );

      const injected = sanitizeAccessLogPath('/v1/invoke\r\n%0d%0a/acct_0123456789abcdef0123456789abcdef/402a_tok/vk_abc', secretEnv);
      assert.ok(!injected.includes('\r') && !injected.includes('\n'));
      assert.ok(!/%0[ad]/i.test(injected));
      assert.ok(!injected.includes('acct_'));
      assert.ok(!injected.includes('402a_'));
      assert.ok(!injected.includes('vk_'));

      const envLeak = sanitizeAccessLogPath(`/v1/${TEST_VENDOR_KEY_EXA}/sk_live_local-only/rk_test_local-only/whsec_local-only`, secretEnv);
      assert.ok(!envLeak.includes(TEST_VENDOR_KEY_EXA));
      assert.ok(!envLeak.includes('sk_live_'));
      assert.ok(!envLeak.includes('rk_test_'));
      assert.ok(!envLeak.includes('whsec_'));

      const longPath = sanitizeAccessLogPath(`/v1/${'a'.repeat(300)}`, secretEnv);
      assert.ok(longPath.length <= 160);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('sanitizeAccessLogError strips embedded URL queries, l402.space wrapped queries, auth schemes, stripe/acct/402 tokens, and secretEnv', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'access-log-err-'));
    try {
      const cfg = loadConfig(makeBaseEnv(dataDir));
      const secretEnv = secretEnvFromConfig(cfg);

      const raw = [
        'upstream https://api.vendor.com/search?q=user+secret#frag failed',
        'via https://l402.space/l402/https%3A%2F%2Fvendor.test%2Fapi%3Fq%3Dsecret',
        'Bearer my-secret-bearer-tok',
        'L402 mac123:pre456',
        'Basic dXNlcjpwYXNz',
        'sk_live_local-only rk_test_local-only whsec_local-only',
        'acct_0123456789abcdef0123456789abcdef',
        '402a_secret_account_tok vk_secret_123.mac_xyz',
        TEST_ZAPRITE_API_KEY,
        TEST_ZAPRITE_WEBHOOK_TOKEN,
        TEST_PRIVY_APP_SECRET,
        TEST_VENDOR_KEY_EXA,
        'Invalid enum value: received "secret-caller-value"',
        'line1\r\nline2\x00end'
      ].join(' | ');

      const cleaned = sanitizeAccessLogError(raw, secretEnv, 240);
      assert.ok(cleaned.length <= 240);
      assert.ok(!cleaned.includes('\r') && !cleaned.includes('\n') && !cleaned.includes('\x00'));

      // Run with generous cap too so every token is checked before truncation
      const cleanedFull = sanitizeAccessLogError(raw, secretEnv, 2000);
      assert.ok(cleanedFull.includes('https://api.vendor.com/search'));
      for (const secret of [
        'secret-caller-value',
        'user+secret',
        '#frag',
        'q%3Dsecret',
        'q=secret',
        'my-secret-bearer-tok',
        'mac123:pre456',
        'dXNlcjpwYXNz',
        'sk_live_local-only',
        'rk_test_local-only',
        'whsec_local-only',
        'acct_0123456789abcdef0123456789abcdef',
        '402a_secret_account_tok',
        'vk_secret_123',
        TEST_ZAPRITE_API_KEY,
        TEST_ZAPRITE_WEBHOOK_TOKEN,
        TEST_PRIVY_APP_SECRET,
        TEST_VENDOR_KEY_EXA
      ]) {
        assert.ok(!cleanedFull.includes(secret), `error summary leaked "${secret}": ${cleanedFull}`);
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('sanitizeRouteOrService accepts valid slugs and rejects credential/account prefixes and invalid shapes', () => {
    assert.equal(sanitizeRouteOrService('web-search'), 'web-search');
    assert.equal(sanitizeRouteOrService('sec-edgar-submissions'), 'sec-edgar-submissions');
    assert.equal(sanitizeRouteOrService('svc.v1:prod_01'), 'svc.v1:prod_01');
    for (const bad of [
      '',
      '   ',
      '402a_tok',
      '402r_tok',
      'beta_code',
      'vk_12345',
      'sk_live_local',
      'rk_test_local',
      'whsec_local',
      'acct_0123456789abcdef0123456789abcdef',
      'https://example.com/api',
      'has space',
      'a'.repeat(129),
      null,
      undefined
    ]) {
      assert.equal(sanitizeRouteOrService(bad), null, `expected null for ${String(bad)}`);
    }
  });
});

// =========================================================================
// 3. Integration tests — default silence & allowlist exclusions
// =========================================================================
describe('access-log integration: gating & exclusions', () => {
  test('default test config (NODE_ENV unset) emits 0 lines across /mcp, /v1/*, and /webhooks/zaprite/*', async (t) => {
    const router = await startTestRouter(t);
    await fetch(`${router.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}'
    });
    await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}'
    });
    await fetch(`${router.baseUrl}/webhooks/zaprite/${TEST_ZAPRITE_WEBHOOK_TOKEN}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}'
    });
    assert.equal(router.lines.length, 0);
  });

  test('excluded routes and OPTIONS preflights emit 0 lines even when accessLogEnabled=true', async (t) => {
    const router = await startTestRouter(t, { overrides: { accessLogEnabled: true } });

    await fetch(`${router.baseUrl}/health`);
    await fetch(`${router.baseUrl}/internal/outcomes`, {
      headers: { authorization: `Bearer ${TEST_INTERNAL_SECRET}` }
    });
    await fetch(`${router.baseUrl}/admin/backup`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TEST_ADMIN_SECRET}` }
    });
    await fetch(`${router.baseUrl}/zero-cogs/catalog`, {
      headers: { authorization: `Bearer ${TEST_INTERNAL_SECRET}` }
    });
    await fetch(`${router.baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}'
    });
    await fetch(`${router.baseUrl}/.well-known/oauth-protected-resource`);
    await fetch(`${router.baseUrl}/mcp`, { method: 'OPTIONS' });
    await fetch(`${router.baseUrl}/v1/invoke`, { method: 'OPTIONS' });

    assert.equal(router.lines.length, 0);
  });
});

// =========================================================================
// 4. Integration tests — MCP HTTP 200 failures, describe_and_quote, chunked POST
// =========================================================================
describe('access-log integration: MCP requests & chunked body ALS survival', () => {
  test('MCP invoke failure over HTTP 200 emits invoke_error with route_or_service, rail, error_code, and redacted error_summary (including chunked POST)', async (t) => {
    const badUpstreamUrl = 'https://upstream.example.com/api/search?api_key=leak_me&q=private_query#frag';
    const router = await startTestRouter(t, {
      overrides: {
        accessLogEnabled: true,
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.includes('/services/broken-x402-svc') && !u.includes('/fallbacks')) {
            return new Response(
              JSON.stringify({
                id: 'broken-x402-svc',
                name: 'Broken x402 Service',
                url: badUpstreamUrl,
                protocol: 'x402',
                rails: ['x402'],
                payment_network: 'eip155:8453',
                payment_asset: 'USDC',
                health_status: 'healthy',
                status: 'active',
                http_method: 'GET',
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                privacy_tier: 'green'
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          }
          if (u.includes('/fallbacks')) {
            return new Response(JSON.stringify({ fallbacks: [] }), {
              status: 200,
              headers: { 'content-type': 'application/json' }
            });
          }
          // Upstream 402 with empty accepts array -> quote fails cleanly with ALL_CANDIDATES_FAILED
          return new Response(
            `empty accepts for acct_11111111111111111111111111111111 vendor=${TEST_VENDOR_KEY_EXA} at ${badUpstreamUrl}`,
            {
              status: 402,
              headers: {
                'payment-required': Buffer.from(JSON.stringify({ x402Version: 2, accepts: [] }), 'utf8').toString('base64')
              }
            }
          );
        }
      }
    });

    const { token } = seedAccountAndKey(router);
    const body = makeMcpCallPayload('invoke', { service_id: 'broken-x402-svc' });
    const res = await sendChunkedPost(
      router.port,
      '/mcp',
      {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-method': 'tools/call',
        'mcp-name': 'invoke',
        authorization: `Bearer ${token}`
      },
      body
    );
    assert.equal(res.status, 200);
    await waitForLogLines(router.lines, 1);
    assert.equal(router.lines.length, 1);

    const log = assertValidLogLine(router.lines[0], ['leak_me', 'private_query', '#frag']);
    assert.equal(log.event, 'invoke_error');
    assert.equal(log.method, 'POST');
    assert.equal(log.path, '/mcp');
    assert.equal(log.status, 200);
    assert.equal(log.route_or_service, 'broken-x402-svc');
    assert.equal(log.rail, 'x402');
    assert.equal(log.error_code, 'ALL_CANDIDATES_FAILED');
    assert.equal(typeof log.error_summary, 'string');
    assert.ok(log.error_summary.includes('ALL_CANDIDATES_FAILED'));
  });

  test('MCP describe_and_quote logs invoke_error on quote_error and http_req (error_code: null) on local static fallback', async (t) => {
    const router = await startTestRouter(t, {
      overrides: {
        accessLogEnabled: true,
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.includes('/services/live-quote-fail-svc') && !u.includes('/fallbacks')) {
            return new Response(
              JSON.stringify({
                id: 'live-quote-fail-svc',
                name: 'Live Quote Fail',
                url: 'https://upstream.example.com/quote-fail',
                protocol: 'x402',
                rails: ['x402'],
                payment_network: 'eip155:8453',
                payment_asset: 'USDC',
                health_status: 'healthy',
                status: 'active',
                http_method: 'GET',
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                privacy_tier: 'green'
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          }
          if (u.includes('/fallbacks')) {
            return new Response(JSON.stringify({ fallbacks: [] }), {
              status: 200,
              headers: { 'content-type': 'application/json' }
            });
          }
          return new Response('upstream unauthorized', { status: 401 });
        }
      }
    });

    const { token } = seedAccountAndKey(router);

    // 1. Live quote error -> event: invoke_error, status: 200
    const failRes = await mcpCall(router.baseUrl, 'describe_and_quote', { service_id: 'live-quote-fail-svc' }, token);
    assert.equal(failRes.status, 200);
    await waitForLogLines(router.lines, 1);
    const failLog = assertValidLogLine(router.lines[0]);
    assert.equal(failLog.event, 'invoke_error');
    assert.equal(failLog.status, 200);
    assert.equal(failLog.route_or_service, 'live-quote-fail-svc');
    assert.equal(failLog.error_code, 'ALL_CANDIDATES_FAILED');

    // 2. Local spec describe_and_quote without params (static fallback) -> event: http_req, error_code: null
    const staticRes = await mcpCall(
      router.baseUrl,
      'describe_and_quote',
      { service_id: 'sec-edgar-submissions' },
      token
    );
    assert.equal(staticRes.status, 200);
    await waitForLogLines(router.lines, 2);
    const staticLog = assertValidLogLine(router.lines[1]);
    assert.equal(staticLog.event, 'http_req');
    assert.equal(staticLog.status, 200);
    assert.equal(staticLog.route_or_service, 'sec-edgar-submissions');
    assert.equal(staticLog.error_code, null);
    assert.equal(staticLog.error_summary, null);
  });

  test('MCP rejections (401 UNAUTHORIZED, 403 ACCOUNT_FROZEN, 400 INVALID_JSON) emit domain error_code', async (t) => {
    const router = await startTestRouter(t, { overrides: { accessLogEnabled: true } });
    const frozen = seedAccountAndKey(router, {
      accountId: 'acct_' + '22'.repeat(16),
      frozenAtMs: BASE_NOW_MS - 1000
    });

    // 401 UNAUTHORIZED
    const r401 = await fetch(`${router.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}'
    });
    assert.equal(r401.status, 401);

    // 403 ACCOUNT_FROZEN
    const r403 = await fetch(`${router.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${frozen.token}`
      },
      body: '{}'
    });
    assert.equal(r403.status, 403);

    // 400 INVALID_JSON
    const r400 = await fetch(`${router.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not-valid-json'
    });
    assert.equal(r400.status, 400);

    await waitForLogLines(router.lines, 3);
    assert.equal(router.lines.length, 3);
    const l1 = assertValidLogLine(router.lines[0]);
    assert.equal(l1.status, 401);
    assert.equal(l1.error_code, 'UNAUTHORIZED');
    const l2 = assertValidLogLine(router.lines[1]);
    assert.equal(l2.status, 403);
    assert.equal(l2.error_code, 'ACCOUNT_FROZEN');
    const l3 = assertValidLogLine(router.lines[2]);
    assert.equal(l3.status, 400);
    assert.equal(l3.error_code, 'INVALID_JSON');
  });
});

// =========================================================================
// 5. Integration tests — REST /v1/*, chunked POST, fallback error clearing, key redaction
// =========================================================================
describe('access-log integration: REST /v1/* & key path redaction', () => {
  test('REST /v1/invoke, /v1/route/web-search, /v1/quote log cleanly, clear error state on fallback success, and never echo raw capability', async (t) => {
    const router = await startTestRouter(t, {
      overrides: {
        accessLogEnabled: true,
        fetchImpl: async (url, init) => {
          const u = String(url);
          if (u.includes('402index.io') && u.includes('web-search')) {
            const candidate = {
              id: 'exa-x402-search',
              name: 'Exa Search',
              url: 'https://search.example.com/v1/search',
              protocol: 'x402',
              rails: ['x402'],
              payment_network: 'eip155:8453',
              payment_asset: 'USDC',
              price_usd: 0.01,
              health_status: 'healthy',
              status: 'active',
              http_method: 'POST',
              capabilities: ['web-search'],
              supply_tier: 'tier1_curated',
              privacy_tier: 'green'
            };
            return new Response(JSON.stringify({ candidates: [candidate], routes: [candidate] }), {
              status: 200,
              headers: { 'content-type': 'application/json' }
            });
          }
          // Directory discovery returns empty candidates for other capabilities so /v1/invoke & /v1/quote fall back to local zero-cogs
          if (u.includes('402index.io')) {
            return new Response(JSON.stringify({ candidates: [], routes: [] }), {
              status: 200,
              headers: { 'content-type': 'application/json' }
            });
          }
          // Mock Hyperliquid mid prices for local zero-cogs wrapper hyperliquid-mids
          if (u.includes('api.hyperliquid.xyz')) {
            return new Response(JSON.stringify({ BTC: '95000.0', ETH: '3400.0' }), {
              status: 200,
              headers: { 'content-type': 'application/json' }
            });
          }
          // Mock x402 upstream for canonical /v1/route/web-search
          if (u.includes('search.example.com')) {
            const hdrs = new Headers(init?.headers);
            if (!hdrs.has('payment-signature') && !hdrs.has('x-payment')) {
              return new Response('payment required', {
                status: 402,
                headers: { 'payment-required': makeX402ChallengeHeader(10_000) }
              });
            }
            return new Response(
              JSON.stringify({
                results: [{ title: 'Result', url: 'https://example.com', text: 'hello' }]
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          }
          return new Response('unexpected', { status: 500 });
        }
      }
    });

    const { token } = seedAccountAndKey(router);

    // 1. Chunked POST /v1/invoke with fallback-after-NO_CANDIDATES success ('crypto-prices' -> hyperliquid-mids)
    const invokeRes = await sendChunkedPost(
      router.port,
      '/v1/invoke',
      {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'x-forwarded-for': '203.0.113.9'
      },
      JSON.stringify({ capability: 'finance-pricing', params: { coin: 'BTC' } })
    );
    assert.equal(invokeRes.status, 200);

    // 2. POST /v1/invoke with raw unvalidated secret-looking capability (fails NO_CANDIDATES -> never echoed in route_or_service)
    const secretCap = 'raw_secret_capability_payload_xyz';
    const failInvokeRes = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ capability: secretCap })
    });
    assert.equal(failInvokeRes.status, 503);

    // 3. POST /v1/route/web-search success
    const routeRes = await fetch(`${router.baseUrl}/v1/route/web-search`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ query: 'bitcoin settlement' })
    });
    assert.equal(routeRes.status, 200);

    // 4. POST /v1/quote fallback-after-NO_CANDIDATES success
    const quoteRes = await fetch(`${router.baseUrl}/v1/quote`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ capability: 'finance-pricing', params: { coin: 'BTC' } })
    });
    assert.equal(quoteRes.status, 200);

    // 5. POST /v1/quote failure
    const failQuoteRes = await fetch(`${router.baseUrl}/v1/quote`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ capability: 'unknown-cap-xyz' })
    });
    assert.equal(failQuoteRes.status, 503);

    await waitForLogLines(router.lines, 5);
    assert.equal(router.lines.length, 5);

    const l1 = assertValidLogLine(router.lines[0], ['203.0.113.9']);
    assert.equal(l1.event, 'http_req');
    assert.equal(l1.path, '/v1/invoke');
    assert.equal(l1.status, 200);
    assert.equal(l1.route_or_service, 'hyperliquid-mids');
    assert.equal(l1.rail, 'reseller');
    assert.equal(l1.error_code, null);
    assert.equal(l1.error_summary, null);

    const l2 = assertValidLogLine(router.lines[1], [secretCap]);
    assert.equal(l2.event, 'invoke_error');
    assert.equal(l2.status, 503);
    assert.equal(l2.route_or_service, null);
    assert.equal(l2.error_code, 'NO_CANDIDATES');

    const l3 = assertValidLogLine(router.lines[2], ['bitcoin settlement']);
    assert.equal(l3.event, 'http_req');
    assert.equal(l3.path, '/v1/route/web-search');
    assert.equal(l3.status, 200);
    assert.equal(l3.route_or_service, 'exa-x402-search');
    assert.equal(l3.rail, 'x402');
    assert.equal(l3.error_code, null);

    const l4 = assertValidLogLine(router.lines[3]);
    assert.equal(l4.event, 'http_req');
    assert.equal(l4.path, '/v1/quote');
    assert.equal(l4.status, 200);
    assert.equal(l4.route_or_service, 'hyperliquid-mids');
    assert.equal(l4.rail, 'reseller');
    assert.equal(l4.error_code, null);

    const l5 = assertValidLogLine(router.lines[4]);
    assert.equal(l5.event, 'invoke_error');
    assert.equal(l5.path, '/v1/quote');
    assert.equal(l5.status, 503);
    assert.equal(l5.error_code, 'NO_CANDIDATES');
  });

  test('POST /v1/account/keys/:vkId/rotate and /revoke redact :vkId while /attenuate is preserved', async (t) => {
    const router = await startTestRouter(t, { overrides: { accessLogEnabled: true } });

    const createRes = await fetch(`${router.baseUrl}/v1/accounts`, { method: 'POST' });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    const acctToken = created.account_token;

    const mintRes = await fetch(`${router.baseUrl}/v1/account/keys`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${acctToken}`
      },
      body: JSON.stringify({})
    });
    assert.equal(mintRes.status, 201);
    const minted = await mintRes.json();

    const attenRes = await fetch(`${router.baseUrl}/v1/account/keys/attenuate`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${acctToken}`
      },
      body: JSON.stringify({ token: minted.token, max_usd_per_run: 0.5 })
    });
    assert.equal(attenRes.status, 200);

    const rotRes = await fetch(`${router.baseUrl}/v1/account/keys/${minted.vk_id}/rotate`, {
      method: 'POST',
      headers: { authorization: `Bearer ${acctToken}` }
    });
    assert.equal(rotRes.status, 200);
    const rotated = await rotRes.json();

    const revRes = await fetch(`${router.baseUrl}/v1/account/keys/${rotated.vk_id}/revoke`, {
      method: 'POST',
      headers: { authorization: `Bearer ${acctToken}` }
    });
    assert.equal(revRes.status, 200);

    await waitForLogLines(router.lines, 5);
    assert.equal(router.lines.length, 5);

    const lAtten = assertValidLogLine(router.lines[2], [acctToken, minted.vk_id]);
    assert.equal(lAtten.path, '/v1/account/keys/attenuate');
    assert.equal(lAtten.status, 200);

    const lRot = assertValidLogLine(router.lines[3], [acctToken, minted.vk_id]);
    assert.equal(lRot.path, '/v1/account/keys/[REDACTED]/rotate');
    assert.equal(lRot.status, 200);

    const lRev = assertValidLogLine(router.lines[4], [acctToken, rotated.vk_id]);
    assert.equal(lRev.path, '/v1/account/keys/[REDACTED]/revoke');
    assert.equal(lRev.status, 200);
  });
});

// =========================================================================
// 6. Integration tests — Zaprite webhooks & premature client abort
// =========================================================================
describe('access-log integration: Zaprite webhooks & client disconnect', () => {
  test('Zaprite webhooks log zaprite_webhook, redact case/multi-segment tokens, and capture HTTP 200 ZAPRITE_ORDER_MISMATCH across chunked raw body', async (t) => {
    const orderId = 'ord_zaprite_secret_999';
    const router = await startTestRouter(t, {
      overrides: {
        accessLogEnabled: true,
        zapriteClient: {
          async createOrder(params) {
            return {
              id: orderId,
              orgId: TEST_ZAPRITE_ORG_ID,
              externalUniqId: params.externalUniqId,
              status: 'PENDING',
              currency: 'USD',
              totalAmount: params.amount,
              checkoutUrl: `https://pay.zaprite.com/order/${orderId}#access=secret_access_1`,
              metadata: params.metadata,
              paidAt: null,
              transactions: []
            };
          },
          async getOrder() {
            // Return mismatched totalAmount so syncAndReconcileOrder throws ZapriteOrderMismatchError
            return {
              id: orderId,
              orgId: TEST_ZAPRITE_ORG_ID,
              externalUniqId: 'wrong-external-id',
              status: 'PAID',
              currency: 'USD',
              totalAmount: 999_999,
              checkoutUrl: `https://pay.zaprite.com/order/${orderId}`,
              metadata: {},
              paidAt: new Date(BASE_NOW_MS).toISOString(),
              transactions: []
            };
          }
        }
      }
    });

    const createRes = await fetch(`${router.baseUrl}/v1/accounts`, { method: 'POST' });
    const created = await createRes.json();
    const acctToken = created.account_token;

    const topupRes = await fetch(`${router.baseUrl}/v1/billing/topup/zaprite`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${acctToken}`
      },
      body: JSON.stringify({ pack_id: 'pack_10' })
    });
    assert.equal(topupRes.status, 201);

    // Clear setup lines so we inspect webhook lines cleanly
    await waitForLogLines(router.lines, 2);
    router.lines.length = 0;

    // 1. Chunked POST to /webhooks/zaprite/<token> triggering HTTP 200 ZAPRITE_ORDER_MISMATCH
    const mismatchPayload = JSON.stringify({
      eventType: 'order.change',
      orderId,
      orgId: TEST_ZAPRITE_ORG_ID
    });
    const rMismatch = await sendChunkedPost(
      router.port,
      `/webhooks/zaprite/${TEST_ZAPRITE_WEBHOOK_TOKEN}`,
      { 'content-type': 'application/json' },
      mismatchPayload
    );
    assert.equal(rMismatch.status, 200);
    assert.equal(JSON.parse(rMismatch.text).error, 'ZAPRITE_ORDER_MISMATCH');

    // 2. Uppercase path variant
    const rUpper = await fetch(`${router.baseUrl}/WEBHOOKS/ZAPRITE/${TEST_ZAPRITE_WEBHOOK_TOKEN}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ eventType: 'order.other', orderId, orgId: TEST_ZAPRITE_ORG_ID })
    });
    assert.equal(rUpper.status, 200);

    // 3. Multi-segment path variant (404)
    const rMulti = await fetch(`${router.baseUrl}/webhooks/zaprite/${TEST_ZAPRITE_WEBHOOK_TOKEN}/extra`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}'
    });
    assert.equal(rMulti.status, 404);

    await waitForLogLines(router.lines, 3);
    assert.equal(router.lines.length, 3);

    const lm = assertValidLogLine(router.lines[0], [orderId, TEST_ZAPRITE_ORG_ID]);
    assert.equal(lm.event, 'zaprite_webhook');
    assert.equal(lm.path, '/webhooks/zaprite/[REDACTED]');
    assert.equal(lm.status, 200);
    assert.equal(lm.error_code, 'ZAPRITE_ORDER_MISMATCH');

    const lu = assertValidLogLine(router.lines[1], [orderId, TEST_ZAPRITE_ORG_ID]);
    assert.equal(lu.event, 'zaprite_webhook');
    assert.equal(lu.path, '/webhooks/zaprite/[REDACTED]');
    assert.equal(lu.status, 200);
    assert.equal(lu.error_code, null);

    const lmulti = assertValidLogLine(router.lines[2], [orderId, TEST_ZAPRITE_ORG_ID]);
    assert.equal(lmulti.event, 'zaprite_webhook');
    assert.equal(lmulti.path, '/webhooks/zaprite/[REDACTED]');
    assert.equal(lmulti.status, 404);
    assert.equal(lmulti.error_code, 'HTTP_404');
  });

  test('premature client abort mid-request emits exactly 1 line with status 499 and CLIENT_ABORTED', async (t) => {
    let releaseUpstream;
    let upstreamStarted;
    const upstreamStartedPromise = new Promise((r) => {
      upstreamStarted = r;
    });
    const upstreamGate = new Promise((r) => {
      releaseUpstream = r;
    });

    const router = await startTestRouter(t, {
      overrides: {
        accessLogEnabled: true,
        fetchImpl: async () => {
          upstreamStarted();
          await upstreamGate;
          return new Response(
            JSON.stringify({ results: [{ title: 'Late', url: 'https://example.com', text: 'ok' }] }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
      }
    });

    const { token } = seedAccountAndKey(router);

    const req = http.request({
      host: '127.0.0.1',
      port: router.port,
      path: '/v1/route/web-search',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`
      }
    });
    req.on('error', () => {
      // Expected socket reset after destroy
    });
    req.end(JSON.stringify({ query: 'abort me' }));

    await upstreamStartedPromise;
    req.destroy();

    await waitForLogLines(router.lines, 1);
    releaseUpstream();
    // Wait briefly to confirm no duplicate line is emitted after upstream resolves
    await new Promise((r) => setTimeout(r, 100));

    assert.equal(router.lines.length, 1);
    const log = assertValidLogLine(router.lines[0], ['abort me']);
    assert.equal(log.path, '/v1/route/web-search');
    assert.equal(log.status, 499);
    assert.equal(log.error_code, 'CLIENT_ABORTED');
  });
});
