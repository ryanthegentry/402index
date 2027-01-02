import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

import {
  CANONICAL_CAPABILITIES,
  createUpstreamRateLimiter,
  createVendorRegistry
} from '../dist/vendors/registry.js';
import { safeFetch } from '../dist/vendors/safe-fetch.js';
import {
  createDefaultZeroCogsRegistry,
  serializeZeroCogsCatalog,
  registerLegalGovPatentWrappers,
  registerProcurementMacroWrappers,
  registerDevSecOpsPackageWrappers,
  registerScienceWeatherReferenceWrappers
} from '../dist/vendors/zero-cogs/index.js';
import { createSaasResellerRoute } from '../dist/routes/saas-reseller.js';
import { loadConfig } from '../dist/config.js';
import { sanitizeBackupText, secretEnvFromConfig } from '../dist/backup.js';
import { createRouterApp } from '../dist/index.js';
import { issueVerificationKey } from '../dist/auth.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ZERO_COGS_SRC_DIR = join(__dirname, '..', 'src', 'vendors', 'zero-cogs');
const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];
const STATE_KEY = 'cc'.repeat(32);
const CANONICAL_SET = new Set(CANONICAL_CAPABILITIES);

const ALL_WAVE3B_KEYS = {
  openMeteoCommercialApiKey: 'test-meteo-key',
  dataGovApiKey: 'test-datagov-key',
  usptoApiKey: 'test-uspto-key',
  epoConsumerKey: 'test-epo-key',
  epoConsumerSecret: 'test-epo-secret',
  samGovApiKey: 'test-sam-key',
  ukCompaniesHouseKey: 'test-ukch-key',
  nvdApiKey: 'test-nvd-key',
  blsApiKey: 'test-bls-key',
  eiaApiKey: 'test-eia-key',
  wtoApiKey: 'test-wto-key',
  githubAdvisoryToken: 'test-gh-token',
  unpaywallEmail: 'research@example.org'
};

function makeCandidate(spec) {
  return {
    id: spec.slug,
    name: spec.name,
    url: spec.upstreamBaseUrl,
    priceSats: 0,
    latencyMs: 50,
    httpMethod: spec.httpMethod,
    score: 1,
    fallback: false,
    degradedRoutes: [],
    belowCatalogFloor: false,
    resaleTier: spec.resaleTier,
    wrapperSlug: spec.slug,
    privacyTier: spec.privacyTier ?? null
  };
}

async function quoteAndRedeem(route, spec, params, opts = {}) {
  const quote = await route.quote(
    makeCandidate(spec),
    { url: spec.upstreamBaseUrl, method: spec.httpMethod, params },
    {}
  );
  const res = await route.redeem(
    {
      redeem_url: quote.redeemUrl,
      http_method: quote.httpMethod,
      body: quote.body ?? null,
      credential: spec.slug,
      headers: quote.headers ?? null,
      wrapper_params: quote.wrapperParams ?? null,
      params: quote.params ?? null
    },
    { proof: `zero-cogs:${spec.slug}:${'0'.repeat(64)}` },
    { timeoutMs: opts.timeoutMs ?? 10_000, fetchImpl: opts.fetchImpl }
  );
  return { quote, res, data: await res.json() };
}

function encodeUnsignedLeb128(value) {
  const bytes = [];
  let n = value;
  do {
    let byte = n & 0x7f;
    n >>>= 7;
    if (n !== 0) byte |= 0x80;
    bytes.push(byte);
  } while (n !== 0);
  return Buffer.from(bytes);
}

// =========================================================================
// 1. UpstreamRateLimiter Concurrency Gate
// =========================================================================

describe('1. UpstreamRateLimiter per-bucket FIFO concurrency gate', () => {
  test('maxConcurrency: 1 serializes callers in FIFO order with direct handoff and idempotent double-release', async () => {
    const limiter = createUpstreamRateLimiter();
    const config = {
      requestsPerSecond: 100,
      burst: 10,
      minIntervalMs: 0,
      maxConcurrency: 1,
      maxWaitMs: 5_000,
      maxQueueDepth: 8
    };

    const order = [];
    let active = 0;
    let maxActive = 0;

    const r1 = await limiter.acquire('uspto-test', config);
    assert.equal(typeof r1, 'function');
    active += 1;
    maxActive = Math.max(maxActive, active);
    order.push('start-1');

    const p2 = limiter.acquire('uspto-test', config).then((rel) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push('start-2');
      return rel;
    });
    const p3 = limiter.acquire('uspto-test', config).then((rel) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push('start-3');
      return rel;
    });

    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(order, ['start-1']);

    // Double-release on r1 must only hand off to p2, never let p3 run concurrently with p2
    active -= 1;
    r1();
    r1();

    const r2 = await p2;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(maxActive, 1, 'maxActive must never exceed 1 even after double-release');
    assert.deepEqual(order, ['start-1', 'start-2']);

    active -= 1;
    r2();
    const r3 = await p3;
    assert.equal(maxActive, 1);
    assert.deepEqual(order, ['start-1', 'start-2', 'start-3']);
    active -= 1;
    r3();
    assert.equal(active, 0);
  });

  test('shared maxWaitMs deadline applies across concurrency + interval waits and fails fast on overflow/abort', async () => {
    const limiter = createUpstreamRateLimiter();
    const cfg = {
      requestsPerSecond: 10,
      burst: 1,
      minIntervalMs: 120,
      maxConcurrency: 1,
      maxWaitMs: 80,
      maxQueueDepth: 1
    };

    const r1 = await limiter.acquire('shared-deadline', cfg);

    // Second caller queues on concurrency (depth 1 -> ok); third overflows maxQueueDepth=1 immediately
    const p2 = limiter.acquire('shared-deadline', cfg);
    await assert.rejects(
      () => limiter.acquire('shared-deadline', cfg),
      (err) => err.code === 'RATE_LIMITED'
    );

    // Hold permit 30ms, then release; remaining deadline ~50ms < remaining minIntervalMs (~90ms) -> RATE_LIMITED + releases permit
    await new Promise((r) => setTimeout(r, 30));
    r1();
    await assert.rejects(
      () => p2,
      (err) => err.code === 'RATE_LIMITED'
    );

    // Wait past minIntervalMs and verify permit was released cleanly after Stage-2 rejection
    await new Promise((r) => setTimeout(r, 110));
    const r4 = await limiter.acquire('shared-deadline', cfg);
    r4();

    // AbortSignal cancels concurrency wait cleanly and does not leak slot
    const r5 = await limiter.acquire('abort-bucket', {
      requestsPerSecond: 100,
      burst: 5,
      maxConcurrency: 1,
      maxWaitMs: 5_000,
      maxQueueDepth: 4
    });
    const ac = new AbortController();
    const abortedWait = limiter.acquire(
      'abort-bucket',
      { requestsPerSecond: 100, burst: 5, maxConcurrency: 1, maxWaitMs: 5_000, maxQueueDepth: 4 },
      { signal: ac.signal }
    );
    ac.abort();
    await assert.rejects(() => abortedWait, (err) => err.code === 'UPSTREAM_TIMEOUT');
    r5();
    const r6 = await limiter.acquire('abort-bucket', {
      requestsPerSecond: 100,
      burst: 5,
      maxConcurrency: 1,
      maxWaitMs: 5_000,
      maxQueueDepth: 4
    });
    r6();
  });

  test('saas-reseller releases concurrency permit on upstream throw and HTTP error', async () => {
    const reg = createVendorRegistry();
    let calls = 0;
    reg.register({
      slug: 'single-flight-err-test',
      name: 'Single Flight Err Test',
      capability: 'data-api',
      privacyTier: 'green',
      upstreamBaseUrl: 'https://api.example.org',
      httpMethod: 'GET',
      paramsSchema: z.object({}),
      inputSchema: { type: 'object', properties: {} },
      priceUsd: 0.01,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      rateLimit: {
        bucketKey: 'single-flight-err',
        requestsPerSecond: 100,
        burst: 10,
        maxConcurrency: 1,
        maxWaitMs: 500
      },
      buildRequest: () => ({ url: 'https://api.example.org/test' }),
      parseResponse: (_r, text) => JSON.parse(text)
    });
    const spec = reg.get('single-flight-err-test');
    const route = createSaasResellerRoute({
      registry: reg,
      resolveDns: PUBLIC_DNS,
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) throw new Error('network boom');
        if (calls === 2) return new Response('bad gateway', { status: 502 });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
    });

    await assert.rejects(() => quoteAndRedeem(route, spec, {}), (err) => err.code === 'UPSTREAM_HTTP_ERROR');
    await assert.rejects(() => quoteAndRedeem(route, spec, {}), (err) => err.code === 'UPSTREAM_HTTP_ERROR');
    const ok = await quoteAndRedeem(route, spec, {});
    assert.deepEqual(ok.data, { ok: true });
  });
});

// =========================================================================
// 2. safeFetch binaryResponse Support
// =========================================================================

describe('2. safeFetch binaryResponse preserves exact bytes without UTF-8 corruption', () => {
  test('preserves gzip and arbitrary binary bytes on streaming and non-streaming responses and enforces maxBytes', async () => {
    const gz = zlib.gzipSync(Buffer.from('cve,epss,percentile\nCVE-2021-44228,0.97565,0.99999\n', 'utf8'));
    const rawBinary = Buffer.from([0x00, 0x80, 0xfe, 0xff, 0x05, 0x88, 0x96, 0x0d, 0x73, 0xd7, 0x19, 0x01]);

    // Streaming Response
    const streamRes = await safeFetch('https://files.example.org/data.gz', {
      baseUrl: 'https://files.example.org',
      binaryResponse: true,
      maxBytes: 1024 * 1024,
      resolveDns: PUBLIC_DNS,
      fetchImpl: async () => new Response(gz, { status: 200 })
    });
    assert.ok(Buffer.isBuffer(streamRes.bodyBytes));
    assert.equal(Buffer.compare(streamRes.bodyBytes, gz), 0);
    assert.equal(streamRes.bodyText, '');
    assert.equal(streamRes.byteLength, gz.byteLength);

    // Non-streaming mock response fallback (uses arrayBuffer())
    const nonStreamRes = await safeFetch('https://files.example.org/ots.bin', {
      baseUrl: 'https://files.example.org',
      binaryResponse: true,
      maxBytes: 1024,
      resolveDns: PUBLIC_DNS,
      fetchImpl: async () => ({
        status: 200,
        ok: true,
        headers: new Headers(),
        body: null,
        async arrayBuffer() {
          return rawBinary.buffer.slice(rawBinary.byteOffset, rawBinary.byteOffset + rawBinary.byteLength);
        },
        async text() {
          throw new Error('text() must not be called when binaryResponse is true');
        }
      })
    });
    assert.ok(Buffer.isBuffer(nonStreamRes.bodyBytes));
    assert.equal(Buffer.compare(nonStreamRes.bodyBytes, rawBinary), 0);

    // maxBytes enforcement on binary streaming response
    await assert.rejects(
      () =>
        safeFetch('https://files.example.org/big.gz', {
          baseUrl: 'https://files.example.org',
          binaryResponse: true,
          maxBytes: 8,
          resolveDns: PUBLIC_DNS,
          fetchImpl: async () => new Response(gz, { status: 200 })
        }),
      (err) => err.code === 'RESPONSE_TOO_LARGE'
    );
  });
});

// =========================================================================
// 3. Env Plumbing, Redaction & Quote Secret-Leak Guards
// =========================================================================

describe('3. Wave 3B env plumbing, secret redaction, Basic-Auth scrubbing & non-secret UNPAYWALL_EMAIL', () => {
  test('loadConfig defaults all Wave 3B keys to empty string and secretEnvFromConfig + sanitizeBackupText redact all 11 secrets, Basic-Auth base64, headers & fields', () => {
    const emptyCfg = loadConfig({ ROUTER_STATE_KEY: STATE_KEY });
    assert.equal(emptyCfg.zeroCogsKeys.dataGovApiKey, '');
    assert.equal(emptyCfg.zeroCogsKeys.usptoApiKey, '');
    assert.equal(emptyCfg.zeroCogsKeys.epoConsumerKey, '');
    assert.equal(emptyCfg.zeroCogsKeys.epoConsumerSecret, '');
    assert.equal(emptyCfg.zeroCogsKeys.samGovApiKey, '');
    assert.equal(emptyCfg.zeroCogsKeys.ukCompaniesHouseKey, '');
    assert.equal(emptyCfg.zeroCogsKeys.nvdApiKey, '');
    assert.equal(emptyCfg.zeroCogsKeys.blsApiKey, '');
    assert.equal(emptyCfg.zeroCogsKeys.eiaApiKey, '');
    assert.equal(emptyCfg.zeroCogsKeys.wtoApiKey, '');
    assert.equal(emptyCfg.zeroCogsKeys.githubAdvisoryToken, '');
    assert.equal(emptyCfg.zeroCogsKeys.unpaywallEmail, '');

    const fullCfg = loadConfig({
      ROUTER_STATE_KEY: STATE_KEY,
      OPEN_METEO_COMMERCIAL_API_KEY: ALL_WAVE3B_KEYS.openMeteoCommercialApiKey,
      DATA_GOV_API_KEY: ALL_WAVE3B_KEYS.dataGovApiKey,
      USPTO_API_KEY: ALL_WAVE3B_KEYS.usptoApiKey,
      EPO_CONSUMER_KEY: ALL_WAVE3B_KEYS.epoConsumerKey,
      EPO_CONSUMER_SECRET: ALL_WAVE3B_KEYS.epoConsumerSecret,
      SAM_GOV_API_KEY: ALL_WAVE3B_KEYS.samGovApiKey,
      UK_COMPANIES_HOUSE_KEY: ALL_WAVE3B_KEYS.ukCompaniesHouseKey,
      NVD_API_KEY: ALL_WAVE3B_KEYS.nvdApiKey,
      BLS_API_KEY: ALL_WAVE3B_KEYS.blsApiKey,
      EIA_API_KEY: ALL_WAVE3B_KEYS.eiaApiKey,
      WTO_API_KEY: ALL_WAVE3B_KEYS.wtoApiKey,
      GITHUB_ADVISORY_TOKEN: ALL_WAVE3B_KEYS.githubAdvisoryToken,
      UNPAYWALL_EMAIL: ALL_WAVE3B_KEYS.unpaywallEmail
    });

    const secEnv = secretEnvFromConfig(fullCfg);
    assert.equal('UNPAYWALL_EMAIL' in secEnv, false, 'UNPAYWALL_EMAIL must NOT be in secretEnvFromConfig');

    const ukBasic = Buffer.from(`${ALL_WAVE3B_KEYS.ukCompaniesHouseKey}:`, 'utf8').toString('base64');
    const epoBasic = Buffer.from(
      `${ALL_WAVE3B_KEYS.epoConsumerKey}:${ALL_WAVE3B_KEYS.epoConsumerSecret}`,
      'utf8'
    ).toString('base64');

    const secretValues = [
      ALL_WAVE3B_KEYS.dataGovApiKey,
      ALL_WAVE3B_KEYS.usptoApiKey,
      ALL_WAVE3B_KEYS.epoConsumerKey,
      ALL_WAVE3B_KEYS.epoConsumerSecret,
      ALL_WAVE3B_KEYS.samGovApiKey,
      ALL_WAVE3B_KEYS.ukCompaniesHouseKey,
      ALL_WAVE3B_KEYS.nvdApiKey,
      ALL_WAVE3B_KEYS.blsApiKey,
      ALL_WAVE3B_KEYS.eiaApiKey,
      ALL_WAVE3B_KEYS.wtoApiKey,
      ALL_WAVE3B_KEYS.githubAdvisoryToken,
      ukBasic,
      epoBasic
    ];

    for (const secretVal of secretValues) {
      const cleaned = sanitizeBackupText(`upstream err leak=${secretVal} done`, secEnv);
      assert.equal(cleaned.includes(secretVal), false, `Expected secret to be redacted: ${secretVal}`);
      assert.ok(cleaned.includes('[REDACTED]'));
    }

    // Header/field regexes without env lookup
    assert.equal(
      sanitizeBackupText('Ocp-Apim-Subscription-Key: unconfigured-wto-val').includes('unconfigured-wto-val'),
      false
    );
    assert.equal(
      sanitizeBackupText('{"registrationkey":"unconfigured-bls-val","seriesid":["A"]}').includes('unconfigured-bls-val'),
      false
    );
    assert.equal(
      sanitizeBackupText('https://api.eia.gov/v2/test?api_key=unconfigured-eia-val&length=5').includes(
        'unconfigured-eia-val'
      ),
      false
    );

    // Non-secret UNPAYWALL_EMAIL is NOT redacted
    const emailOut = sanitizeBackupText(`mailto=${ALL_WAVE3B_KEYS.unpaywallEmail}`, secEnv);
    assert.ok(emailOut.includes(ALL_WAVE3B_KEYS.unpaywallEmail));
  });

  test('saas-reseller quote() rejects wrappers leaking Wave 3B secrets while allowing unpaywall-doi UNPAYWALL_EMAIL', async () => {
    const reg = createDefaultZeroCogsRegistry(ALL_WAVE3B_KEYS);
    reg.register({
      slug: 'leaky-wto-test',
      name: 'Leaky WTO Test',
      capability: 'data-api',
      privacyTier: 'green',
      upstreamBaseUrl: 'https://api.wto.org',
      httpMethod: 'GET',
      paramsSchema: z.object({}),
      inputSchema: { type: 'object', properties: {} },
      priceUsd: 0.01,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      rateLimit: { requestsPerSecond: 1 },
      buildRequest: () => ({
        url: 'https://api.wto.org/test',
        headers: { 'Ocp-Apim-Subscription-Key': ALL_WAVE3B_KEYS.wtoApiKey }
      }),
      parseResponse: (_r, text) => text
    });

    const route = createSaasResellerRoute({
      registry: reg,
      zeroCogsKeys: ALL_WAVE3B_KEYS,
      resolveDns: PUBLIC_DNS
    });

    await assert.rejects(
      () =>
        route.quote(
          makeCandidate(reg.get('leaky-wto-test')),
          { url: 'https://api.wto.org', method: 'GET', params: {} },
          {}
        ),
      (err) => err.code === 'VALIDATION_ERROR' && !err.message.includes(ALL_WAVE3B_KEYS.wtoApiKey)
    );

    // unpaywall-doi MUST quote cleanly with custom UNPAYWALL_EMAIL in query
    const unpaywallSpec = reg.get('unpaywall-doi');
    const q = await route.quote(
      makeCandidate(unpaywallSpec),
      { url: unpaywallSpec.upstreamBaseUrl, method: 'GET', params: { doi: '10.1038/nature12373' } },
      {}
    );
    assert.ok(q.redeemUrl.includes(encodeURIComponent(ALL_WAVE3B_KEYS.unpaywallEmail)));
  });
});

// =========================================================================
// 4. Registry Counts, Zero-Network Boot, privacy_tier & Forbidden API Audit
// =========================================================================

describe('4. Wave 3B registry counts (77/80/93), module splits, privacy_tier propagation & ToS audit', () => {
  test('zero-env boot registers 77 green wrappers, Open-Meteo only registers 80, all keys register 93, and module splits match 1/7, 9/15, 12/12, 10/11', (t) => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error('No network I/O allowed during registry creation');
    };
    t.after(() => {
      globalThis.fetch = origFetch;
    });

    const regDefault = createDefaultZeroCogsRegistry();
    assert.equal(regDefault.list().length, 77);

    const regOpenMeteo = createDefaultZeroCogsRegistry({
      openMeteoCommercialApiKey: ALL_WAVE3B_KEYS.openMeteoCommercialApiKey
    });
    assert.equal(regOpenMeteo.list().length, 80);

    const regAll = createDefaultZeroCogsRegistry(ALL_WAVE3B_KEYS);
    assert.equal(regAll.list().length, 93);

    const checkMod = (fn, expectedKeyless, expectedFull) => {
      const r0 = createVendorRegistry();
      fn(r0);
      assert.equal(r0.list().length, expectedKeyless);
      const r1 = createVendorRegistry();
      fn(r1, ALL_WAVE3B_KEYS);
      assert.equal(r1.list().length, expectedFull);
    };

    checkMod(registerLegalGovPatentWrappers, 1, 7);
    checkMod(registerProcurementMacroWrappers, 9, 15);
    checkMod(registerDevSecOpsPackageWrappers, 12, 12);
    checkMod(registerScienceWeatherReferenceWrappers, 10, 11);

    const slugs = new Set();
    for (const spec of regAll.list()) {
      assert.equal(slugs.has(spec.slug), false, `Duplicate slug ${spec.slug}`);
      slugs.add(spec.slug);
      assert.ok(CANONICAL_SET.has(spec.capability), `Invalid capability ${spec.capability} on ${spec.slug}`);
      assert.equal(spec.privacyTier, 'green', `Wrapper ${spec.slug} must have privacyTier: "green"`);
      assert.equal(spec.cogsUsd, 0);
      assert.equal(spec.resaleTier, 'zero_cogs_public');
    }

    const catalog = serializeZeroCogsCatalog(regDefault);
    assert.equal(catalog.count, 77);
    assert.ok(catalog.wrappers.every((w) => w.privacy_tier === 'green'));
  });

  test('propagates privacy_tier on /zero-cogs/catalog, /v1/discover, and MCP discover', async (t) => {
    const internalSecret = 'test-wave3b-internal-secret';
    const dataDir = mkdtempSync(join(tmpdir(), 'wave3b-privacy-'));
    const cfg = loadConfig({
      ROUTER_DATA_DIR: dataDir,
      ROUTER_STATE_KEY: STATE_KEY,
      ROUTER_INTERNAL_SECRET: internalSecret,
      ROUTER_AUTH_MODE: 'required',
      SETTLEMENT_ADAPTER: 'mock'
    });

    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('/api/v2/discover')) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                id: 'dir-green-svc',
                name: 'Dir Green Svc',
                provider: 'Test',
                description: 'Directory green test service',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['fact-verification'],
                supply_tier: 'tier1_curated',
                privacy_tier: 'green',
                health_status: 'healthy',
                verified: true,
                price_usd: 0.01
              },
              {
                id: 'dir-untagged-svc',
                name: 'Dir Untagged Svc',
                provider: 'Test',
                description: 'Directory untagged test service',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['fact-verification'],
                supply_tier: 'tier1_curated',
                health_status: 'healthy',
                verified: true,
                price_usd: 0.01
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      throw new Error(`unexpected fetch ${u}`);
    };

    const bundle = createRouterApp(cfg, { fetchImpl, resolveDns: PUBLIC_DNS });
    const accountId = 'acct_' + '3b'.repeat(16);
    const now = Date.now();
    bundle.routerDb
      .prepare(
        `INSERT INTO accounts (account_id, account_token_hash, created_at_ms, updated_at_ms)
         VALUES (?, NULL, ?, ?)`
      )
      .run(accountId, now, now);
    const { token } = issueVerificationKey(bundle.routerDb, accountId, { encryptionKeyHex: STATE_KEY });

    const server = await new Promise((resolve) => {
      const s = bundle.app.listen(0, '127.0.0.1', () => resolve(s));
    });
    t.after(async () => {
      await bundle.shutdown();
      await new Promise((resolve) => server.close(resolve));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    // 1. /zero-cogs/catalog
    const catRes = await fetch(`${baseUrl}/zero-cogs/catalog`, {
      headers: { Authorization: `Bearer ${internalSecret}` }
    });
    assert.equal(catRes.status, 200);
    const catJson = await catRes.json();
    assert.equal(catJson.count, 77);
    assert.equal(catJson.wrappers[0].privacy_tier, 'green');

    // 2. /v1/discover
    const discRes = await fetch(`${baseUrl}/v1/discover?capability=fact-verification&limit=25`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(discRes.status, 200);
    const discJson = await discRes.json();
    const dirGreen = discJson.services.find((s) => s.id === 'dir-green-svc');
    const dirUntagged = discJson.services.find((s) => s.id === 'dir-untagged-svc');
    const localZero = discJson.services.find((s) => s.source === 'zero-cogs');
    assert.equal(dirGreen?.privacy_tier, 'green');
    assert.equal(dirUntagged?.privacy_tier, null);
    assert.equal(localZero?.privacy_tier, 'green');

    // 3. MCP discover
    const mcpRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
        'mcp-method': 'tools/call',
        'mcp-name': 'discover'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'discover',
          arguments: { protocol: 'reseller', capability: 'fact-verification', limit: 20 },
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': { elicitation: {} }
          }
        }
      })
    });
    assert.equal(mcpRes.status, 200);
    const rawMcp = await mcpRes.text();
    const line = rawMcp.split('\n').find((l) => l.startsWith('data:'));
    const mcpPayload = JSON.parse(line ? line.slice(5) : rawMcp);
    const structured = mcpPayload.result.structuredContent;
    assert.ok(structured.services.length >= 13);
    assert.ok(structured.services.every((s) => s.privacy_tier === 'green'));
  });

  test('negative audit: zero ToS-prohibited APIs or direct process.env reads exist in Wave 3B modules', () => {
    const forbidden = [
      'courtlistener',
      'semanticscholar',
      'semantic scholar',
      'lens.org',
      'ripestat',
      'stat.ripe.net',
      'peeringdb',
      'abuse.ch',
      'bgpview',
      'nominatim.openstreetmap.org',
      'overpass-api',
      'router.project-osrm.org',
      'restcountries',
      'geonames',
      'openfoodfacts',
      'https://api.open-meteo.com',
      'https://geocoding-api.open-meteo.com',
      'https://archive-api.open-meteo.com'
    ];
    const wave3bFiles = new Set([
      'legal-gov-patents.ts',
      'procurement-macro.ts',
      'dev-secops-packages.ts',
      'science-weather-reference.ts'
    ]);

    const files = readdirSync(ZERO_COGS_SRC_DIR).filter((f) => f.endsWith('.ts'));
    for (const file of files) {
      const content = readFileSync(join(ZERO_COGS_SRC_DIR, file), 'utf8');
      const lower = content.toLowerCase();
      for (const term of forbidden) {
        assert.equal(
          lower.includes(term),
          false,
          `Forbidden non-commercial API reference "${term}" found in ${file}`
        );
      }
      if (wave3bFiles.has(file)) {
        assert.equal(
          content.includes('process.env'),
          false,
          `Direct process.env access forbidden in Wave 3B module ${file}`
        );
      }
    }
  });
});

// =========================================================================
// 5. Module 1: Legal, Gov & Patents (7 wrappers)
// =========================================================================

describe('5. Legal, Gov & Patents wrappers (7)', () => {
  test('federal-register search & document lookup + 404 handling', async () => {
    const reg = createDefaultZeroCogsRegistry();
    const spec = reg.get('federal-register');
    const route = createSaasResellerRoute({
      registry: reg,
      resolveDns: PUBLIC_DNS,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes('/documents/2026-00001.json')) {
          return new Response(
            JSON.stringify({
              document_number: '2026-00001',
              title: 'Sample Federal Rule',
              type: 'Rule',
              publication_date: '2026-01-15',
              agencies: [{ name: 'Securities and Exchange Commission' }]
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (u.includes('/documents/MISSING-1.json')) {
          return new Response('{}', { status: 404 });
        }
        return new Response(
          JSON.stringify({
            count: 1,
            results: [{ document_number: '2026-00002', title: 'AI Safety Notice', type: 'Notice' }]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
    });

    const doc = await quoteAndRedeem(route, spec, { document_number: '2026-00001' });
    assert.equal(doc.data.found, true);
    assert.equal(doc.data.document_number, '2026-00001');

    const miss = await quoteAndRedeem(route, spec, { document_number: 'MISSING-1' });
    assert.equal(miss.data.found, false);

    const search = await quoteAndRedeem(route, spec, { query: 'AI safety' });
    assert.equal(search.data.count, 1);
    assert.equal(search.data.results[0].document_number, '2026-00002');
  });

  test('uspto-patents enforces maxConcurrency: 1 single-flight and injects X-API-KEY only in prepareFetch', async () => {
    const reg = createDefaultZeroCogsRegistry(ALL_WAVE3B_KEYS);
    const spec = reg.get('uspto-patents');
    assert.equal(spec.rateLimit.maxConcurrency, 1);
    assert.equal(spec.maxRedirects, 0);

    let inFlight = 0;
    let maxInFlight = 0;
    const seenHeaders = [];
    const route = createSaasResellerRoute({
      registry: reg,
      zeroCogsKeys: ALL_WAVE3B_KEYS,
      resolveDns: PUBLIC_DNS,
      fetchImpl: async (_url, init) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        seenHeaders.push(new Headers(init?.headers));
        await new Promise((r) => setTimeout(r, 40));
        inFlight -= 1;
        return new Response(
          JSON.stringify({
            count: 1,
            patentFileWrapperDataBag: [
              {
                applicationNumberText: '17000001',
                applicationMetaData: {
                  inventionTitle: 'Distributed Ledger Settlement',
                  filingDate: '2024-01-10',
                  patentNumber: '11999999'
                }
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
    });

    const [a, b] = await Promise.all([
      quoteAndRedeem(route, spec, { mode: 'search', query: 'settlement-1' }),
      quoteAndRedeem(route, spec, { mode: 'application', application_number: '17000001' })
    ]);
    assert.equal(maxInFlight, 1, 'USPTO requests MUST run strictly single-flight');
    assert.equal(a.quote.paymentRequest.raw.includes(ALL_WAVE3B_KEYS.usptoApiKey), false);
    assert.equal(seenHeaders[0].get('x-api-key'), ALL_WAVE3B_KEYS.usptoApiKey);
    assert.equal(b.data.results[0].application_number, '17000001');
  });

  test('epo-patents exchanges OAuth2 token with string expires_in, caches per instance, evicts on 401, and scrubs dynamic token on error', async () => {
    const regNoSecret = createDefaultZeroCogsRegistry({ epoConsumerKey: 'only-key' });
    assert.equal(regNoSecret.get('epo-patents'), undefined);

    const reg = createDefaultZeroCogsRegistry(ALL_WAVE3B_KEYS);
    const spec = reg.get('epo-patents');
    assert.ok(spec);
    assert.ok(spec.rateLimit.requestsPerSecond <= 1);

    let nowMs = 1_750_000_000_000;
    let tokenCalls = 0;
    let apiCalls = 0;
    const dynamicToken1 = 'epo-ephemeral-token-alpha-111';
    const dynamicToken2 = 'epo-ephemeral-token-beta-222';

    const fetchImpl = async (url, init) => {
      const u = String(url);
      const hdrs = new Headers(init?.headers);
      if (u === 'https://ops.epo.org/3.2/auth/accesstoken') {
        tokenCalls += 1;
        const expectedBasic =
          'Basic ' +
          Buffer.from(
            `${ALL_WAVE3B_KEYS.epoConsumerKey}:${ALL_WAVE3B_KEYS.epoConsumerSecret}`,
            'utf8'
          ).toString('base64');
        assert.equal(hdrs.get('authorization'), expectedBasic);
        assert.equal(init?.body, 'grant_type=client_credentials');
        return new Response(
          JSON.stringify({
            access_token: tokenCalls === 1 ? dynamicToken1 : dynamicToken2,
            expires_in: '1199', // numeric string as returned by EPO OPS
            token_type: 'Bearer'
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      apiCalls += 1;
      if (apiCalls === 1) {
        assert.equal(hdrs.get('authorization'), `Bearer ${dynamicToken1}`);
        return new Response(
          JSON.stringify({
            'ops:world-patent-data': {
              'ops:biblio-search': {
                '@total-result-count': '1',
                'ops:search-result': {
                  'ops:publication-reference': [
                    { 'document-id': { country: { $: 'EP' }, 'doc-number': { $: '1000000' }, kind: { $: 'A1' } } }
                  ]
                }
              }
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (apiCalls === 2) {
        // Reuses cached token1, then returns 401 -> must evict token1
        assert.equal(hdrs.get('authorization'), `Bearer ${dynamicToken1}`);
        return new Response('unauthorized', { status: 401 });
      }
      if (apiCalls === 3) {
        // After 401 eviction, fetches fresh token2
        assert.equal(hdrs.get('authorization'), `Bearer ${dynamicToken2}`);
        return new Response(
          JSON.stringify({
            'ops:world-patent-data': {
              'ops:patent-family': {
                'ops:family-member': [{ '@family-id': '42' }]
              }
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      throw new Error(`upstream crash mentioning ${dynamicToken2}`);
    };

    const route = createSaasResellerRoute({
      registry: reg,
      zeroCogsKeys: ALL_WAVE3B_KEYS,
      nowMs: () => nowMs,
      resolveDns: PUBLIC_DNS,
      fetchImpl
    });

    // quote() MUST NOT trigger OAuth token exchange
    const q = await route.quote(
      makeCandidate(spec),
      { url: spec.upstreamBaseUrl, method: 'GET', params: { mode: 'search', query: 'ti=battery' } },
      {}
    );
    assert.equal(tokenCalls, 0, 'OAuth2 token exchange must never run inside quote()');
    assert.equal(q.paymentRequest.raw.includes(ALL_WAVE3B_KEYS.epoConsumerSecret), false);

    // 1st redeem: exchanges token1
    const r1 = await quoteAndRedeem(route, spec, { mode: 'search', query: 'ti=battery' });
    assert.equal(tokenCalls, 1);
    assert.equal(r1.data.total, 1);

    // 2nd redeem (different query): reuses cached token1, hits 401 -> evicts cache
    nowMs += 1_500;
    await assert.rejects(
      () => quoteAndRedeem(route, spec, { mode: 'search', query: 'ti=solar' }),
      (err) => err.code === 'UPSTREAM_HTTP_ERROR' && err.status === 401
    );
    assert.equal(tokenCalls, 1);

    // 3rd redeem: fetches fresh token2 because 401 evicted token1
    nowMs += 1_500;
    const r3 = await quoteAndRedeem(route, spec, { mode: 'family', publication_number: 'EP1000000' });
    assert.equal(tokenCalls, 2);
    assert.equal(r3.data.member_count, 1);

    // 4th redeem: thrown error containing dynamicToken2 must have it scrubbed
    nowMs += 1_500;
    await assert.rejects(
      () => quoteAndRedeem(route, spec, { mode: 'search', query: 'ti=crash' }),
      (err) => !err.message.includes(dynamicToken2)
    );
  });

  test('govinfo-courts, govinfo-laws, congress-bills, and regulations-dockets inject DATA_GOV_API_KEY in prepareFetch', async () => {
    const reg = createDefaultZeroCogsRegistry(ALL_WAVE3B_KEYS);
    const seen = [];
    const route = createSaasResellerRoute({
      registry: reg,
      zeroCogsKeys: ALL_WAVE3B_KEYS,
      resolveDns: PUBLIC_DNS,
      fetchImpl: async (url, init) => {
        const hdrs = new Headers(init?.headers);
        seen.push({ url: String(url), method: init?.method, apiKey: hdrs.get('x-api-key'), body: init?.body });
        if (String(url).includes('api.govinfo.gov/search')) {
          return new Response(
            JSON.stringify({ count: 1, results: [{ packageId: 'USCOURTS-ca9-1', title: 'Case 1' }] }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (String(url).includes('api.congress.gov/v3/bill')) {
          return new Response(
            JSON.stringify({ bills: [{ congress: 119, type: 'HR', number: '1', title: 'Sample Bill' }] }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            data: [{ id: 'EPA-HQ-2026-0001', type: 'dockets', attributes: { title: 'Clean Air', agencyId: 'EPA' } }],
            meta: { totalElements: 1 }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
    });

    const gc = await quoteAndRedeem(route, reg.get('govinfo-courts'), { query: 'antitrust' });
    assert.equal(gc.data.count, 1);
    assert.ok(seen[0].body.includes('collection:USCOURTS'));

    const gl = await quoteAndRedeem(route, reg.get('govinfo-laws'), { query: 'privacy', collection: 'USCODE' });
    assert.equal(gl.data.count, 1);
    assert.ok(seen[1].body.includes('collection:USCODE'));

    const cb = await quoteAndRedeem(route, reg.get('congress-bills'), { congress: 119, bill_type: 'hr' });
    assert.equal(cb.data.count, 1);

    const rdSpec = reg.get('regulations-dockets');
    assert.equal(rdSpec.httpMethod, 'GET');
    assert.ok(rdSpec.rateLimit.requestsPerSecond <= 0.25);
    const rd = await quoteAndRedeem(route, rdSpec, { resource: 'dockets', search_term: 'clean air' });
    assert.equal(rd.data.count, 1);

    for (const s of seen) {
      assert.equal(s.apiKey, ALL_WAVE3B_KEYS.dataGovApiKey);
    }
  });
});

// =========================================================================
// 6. Module 2: Procurement & Macro (15 wrappers)
// =========================================================================

describe('6. Procurement, SEC XML & Macro wrappers (15)', () => {
  test('sec-form4, sec-13f, sec-form-d share sec.gov bucket, reject traversal/all-zeros/non-xml, and parse XML linearly', async () => {
    const reg = createDefaultZeroCogsRegistry();
    for (const slug of ['sec-form4', 'sec-13f', 'sec-form-d']) {
      const spec = reg.get(slug);
      assert.equal(spec.rateLimit.bucketKey, 'sec.gov');
      assert.ok(spec.rateLimit.requestsPerSecond <= 8);
      assert.ok(spec.maxBytes > 0);
      assert.equal(
        spec.paramsSchema.safeParse({ cik: '0000000000', accession_number: '0000320193-24-000001', document: 'doc.xml' })
          .success,
        false
      );
      assert.equal(
        spec.paramsSchema.safeParse({ cik: '320193', accession_number: '0000320193-24-000001', document: '../etc.xml' })
          .success,
        false
      );
      assert.equal(
        spec.paramsSchema.safeParse({ cik: '320193', accession_number: '0000320193-24-000001', document: 'doc.html' })
          .success,
        false
      );
    }

    const form4Xml = `<ownershipDocument>
      <issuer><issuerCik>0000320193</issuerCik><issuerName>Apple Inc.</issuerName><issuerTradingSymbol>AAPL</issuerTradingSymbol></issuer>
      <reportingOwner><reportingOwnerId><rptOwnerCik>0001214156</rptOwnerCik><rptOwnerName>COOK TIMOTHY D</rptOwnerName></reportingOwnerId>
        <reportingOwnerRelationship><isDirector>1</isDirector><isOfficer>1</isOfficer><officerTitle>Chief Executive Officer</officerTitle></reportingOwnerRelationship>
      </reportingOwner>
      <nonDerivativeTable><nonDerivativeTransaction>
        <securityTitle><value>Common Stock</value></securityTitle>
        <transactionDate><value>2025-10-01</value></transactionDate>
        <transactionCoding><transactionCode>S</transactionCode></transactionCoding>
        <transactionAmounts><transactionShares><value>50000</value></transactionShares><transactionPricePerShare><value>225.50</value></transactionPricePerShare><transactionAcquiredDisposedCode><value>D</value></transactionAcquiredDisposedCode></transactionAmounts>
      </nonDerivativeTransaction></nonDerivativeTable>
    </ownershipDocument>`;

    const sec13fXml = `<informationTable xmlns:ns1="http://www.sec.gov/edgar/document/thirteenf/informationtable">
      <ns1:infoTable>
        <ns1:nameOfIssuer>MICROSOFT CORP</ns1:nameOfIssuer>
        <ns1:titleOfClass>COM</ns1:titleOfClass>
        <ns1:cusip>594918104</ns1:cusip>
        <ns1:value>450000</ns1:value>
        <ns1:shrsOrPrnAmt><ns1:sshPrnamt>1000000</ns1:sshPrnamt><ns1:sshPrnamtType>SH</ns1:sshPrnamtType></ns1:shrsOrPrnAmt>
        <ns1:investmentDiscretion>SOLE</ns1:investmentDiscretion>
      </ns1:infoTable>
    </informationTable>`;

    const formDXml = `<edgarSubmission>
      <submissionType>D</submissionType>
      <primaryIssuer><cik>0001999999</cik><entityName>Acme Quantum Fund LP</entityName><entityType>Limited Partnership</entityType><jurisdictionOfInc>DE</jurisdictionOfInc></primaryIssuer>
      <offeringData><industryGroup><industryGroupType>Pooled Investment Fund</industryGroupType></industryGroup>
        <federalExemptionsExclusions><item>06b</item></federalExemptionsExclusions>
        <offeringSalesAmounts><totalOfferingAmount>50000000</totalOfferingAmount><totalAmountSold>12000000</totalAmountSold><totalRemaining>38000000</totalRemaining></offeringSalesAmounts>
      </offeringData>
    </edgarSubmission>`;

    let nowMs = 1_750_000_000_000;
    const route = createSaasResellerRoute({
      registry: reg,
      nowMs: () => nowMs,
      resolveDns: PUBLIC_DNS,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith('/form4.xml')) return new Response(form4Xml, { status: 200 });
        if (u.endsWith('/infotable.xml')) return new Response(sec13fXml, { status: 200 });
        if (u.endsWith('/primary_doc.xml')) return new Response(formDXml, { status: 200 });
        throw new Error(`unexpected ${u}`);
      }
    });

    const f4 = await quoteAndRedeem(route, reg.get('sec-form4'), {
      cik: '0000320193',
      accession_number: '0000320193-25-000010',
      document: 'form4.xml'
    });
    assert.equal(f4.data.issuer.trading_symbol, 'AAPL');
    assert.equal(f4.data.non_derivative_transactions[0].shares, 50000);

    nowMs += 500;
    const f13 = await quoteAndRedeem(route, reg.get('sec-13f'), {
      cik: '1067983',
      accession_number: '0000950123-25-000001',
      document: 'infotable.xml'
    });
    assert.equal(f13.data.holdings[0].cusip, '594918104');
    assert.equal(f13.data.holdings[0].value, 450000);

    nowMs += 500;
    const fd = await quoteAndRedeem(route, reg.get('sec-form-d'), {
      cik: '1999999',
      accession_number: '0001999999-25-000001',
      document: 'primary_doc.xml'
    });
    assert.equal(fd.data.primary_issuer.entity_name, 'Acme Quantum Fund LP');
    assert.equal(fd.data.offering_data.total_amount_sold, 12000000);
  });

  test('usaspending-awards, eu-ted-tenders, world-bank-indicators, us-treasury-fiscal, central-bank-fx (ECB+BoE), and imf-macro', async () => {
    const reg = createDefaultZeroCogsRegistry();
    const route = createSaasResellerRoute({
      registry: reg,
      resolveDns: PUBLIC_DNS,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes('api.usaspending.gov')) {
          return new Response(
            JSON.stringify({ results: [{ 'Award ID': 'CONT_01', 'Recipient Name': 'ACME', 'Award Amount': 100000 }] }),
            { status: 200 }
          );
        }
        if (u.includes('api.ted.europa.eu')) {
          return new Response(
            JSON.stringify({ totalNoticeCount: 1, notices: [{ 'publication-number': '12345-2026' }] }),
            { status: 200 }
          );
        }
        if (u.includes('api.worldbank.org')) {
          return new Response(
            JSON.stringify([{ page: 1, total: 1 }, [{ date: '2025', value: 28000000000000, countryiso3code: 'USA' }]]),
            { status: 200 }
          );
        }
        if (u.includes('api.fiscaldata.treasury.gov')) {
          return new Response(
            JSON.stringify({ data: [{ record_date: '2026-01-01', tot_pub_debt_out_amt: '36000000000000.00' }], meta: { 'total-count': 1 } }),
            { status: 200 }
          );
        }
        if (u.includes('data-api.ecb.europa.eu')) {
          return new Response(
            JSON.stringify({
              dataSets: [{ series: { '0:0:0:0:0': { observations: { '0': [1.085], '1': [1.091] } } } }],
              structure: { dimensions: { observation: [{ values: [{ id: '2026-01-02' }, { id: '2026-01-03' }] }] } }
            }),
            { status: 200 }
          );
        }
        if (u.includes('www.bankofengland.co.uk')) {
          return new Response('DATE,XUDLUSS\n02 Jan 2026,1.2650\n03 Jan 2026,1.2710\n', { status: 200 });
        }
        if (u.includes('www.imf.org')) {
          return new Response(JSON.stringify({ values: { NGDP_RPCH: { USA: { '2025': 2.3, '2026': 2.1 } } } }), {
            status: 200
          });
        }
        throw new Error(`unexpected ${u}`);
      }
    });

    assert.equal((await quoteAndRedeem(route, reg.get('usaspending-awards'), { keywords: ['satellite'] })).data.count, 1);
    assert.equal((await quoteAndRedeem(route, reg.get('eu-ted-tenders'), { query: 'solar' })).data.total, 1);

    const wb = await quoteAndRedeem(route, reg.get('world-bank-indicators'), { country: 'USA', indicator: 'NY.GDP.MKTP.CD' });
    assert.ok(wb.data.attribution.includes('CC BY 4.0'));
    assert.equal(wb.data.observations.length, 1);

    const tr = await quoteAndRedeem(route, reg.get('us-treasury-fiscal'), { dataset: 'debt_to_penny' });
    assert.equal(tr.data.records.length, 1);

    const ecb = await quoteAndRedeem(route, reg.get('central-bank-fx'), { source: 'ecb', currency: 'USD' });
    assert.equal(ecb.data.observations[1].rate, 1.091);

    const boe = await quoteAndRedeem(route, reg.get('central-bank-fx'), { source: 'boe', currency: 'USD' });
    assert.equal(boe.data.observations[0].rate, 1.265);

    const imf = await quoteAndRedeem(route, reg.get('imf-macro'), { indicator: 'NGDP_RPCH', countries: ['USA'] });
    assert.equal(imf.data.values.USA['2025'], 2.3);
  });

  test('sam-entities strips PII/pointsOfContact, sam-opportunities strips pointOfContact, uk-companies-house Basic Auth, bls-series clones body without mutating job.body, wto-trade & eia-energy', async () => {
    const reg = createDefaultZeroCogsRegistry(ALL_WAVE3B_KEYS);
    let blsSentBody = null;
    let wtoHeader = null;
    let eiaUrl = null;
    let ukAuthHeader = null;

    const route = createSaasResellerRoute({
      registry: reg,
      zeroCogsKeys: ALL_WAVE3B_KEYS,
      resolveDns: PUBLIC_DNS,
      fetchImpl: async (url, init) => {
        const u = String(url);
        const hdrs = new Headers(init?.headers);
        if (u.includes('api.sam.gov/entity-information')) {
          assert.ok(u.includes('includeSections=entityRegistration%2CcoreData') || u.includes('includeSections=entityRegistration,coreData'));
          return new Response(
            JSON.stringify({
              totalRecords: 1,
              entityData: [
                {
                  entityRegistration: {
                    ueiSAM: 'ABCDEF123456',
                    cageCode: '1ABC2',
                    legalBusinessName: 'ACME FEDERAL INC',
                    registrationStatus: 'Active'
                  },
                  coreData: {
                    physicalAddress: { city: 'Austin', stateOrProvinceCode: 'TX', countryCode: 'USA' },
                    emailAddress: 'pii@acme.example'
                  },
                  pointsOfContact: {
                    governmentBusinessPOC: { firstName: 'Jane', lastName: 'Doe', email: 'jane@acme.example', usPhone: '555-0100' }
                  }
                }
              ]
            }),
            { status: 200 }
          );
        }
        if (u.includes('api.sam.gov/opportunities')) {
          return new Response(
            JSON.stringify({
              totalRecords: 1,
              opportunitiesData: [
                {
                  noticeId: 'NOT-1',
                  title: 'Cloud Security Audit',
                  solicitationNumber: 'SOL-2026-1',
                  pointOfContact: [{ fullName: 'Bob Smith', email: 'bob@agency.gov', phone: '555-0199' }]
                }
              ]
            }),
            { status: 200 }
          );
        }
        if (u.includes('api.company-information.service.gov.uk')) {
          ukAuthHeader = hdrs.get('authorization');
          return new Response(
            JSON.stringify({ company_number: '00000006', company_name: 'MARINE AND GENERAL', company_status: 'active' }),
            { status: 200 }
          );
        }
        if (u.includes('api.bls.gov')) {
          blsSentBody = init?.body;
          return new Response(
            JSON.stringify({
              status: 'REQUEST_SUCCEEDED',
              Results: { series: [{ seriesID: 'CUUR0000SA0', data: [{ year: '2025', period: 'M12', value: '315.6' }] }] }
            }),
            { status: 200 }
          );
        }
        if (u.includes('api.wto.org')) {
          wtoHeader = hdrs.get('ocp-apim-subscription-key');
          return new Response(JSON.stringify({ Dataset: [{ IndicatorCode: 'ITS_MTV_AM', Value: 12345 }] }), {
            status: 200
          });
        }
        if (u.includes('api.eia.gov')) {
          eiaUrl = u;
          return new Response(JSON.stringify({ response: { total: 1, data: [{ period: '2025-12', price: 12.5 }] } }), {
            status: 200
          });
        }
        throw new Error(`unexpected ${u}`);
      }
    });

    const samEnt = await quoteAndRedeem(route, reg.get('sam-entities'), { uei: 'ABCDEF123456' });
    const samEntJson = JSON.stringify(samEnt.data);
    assert.equal(samEntJson.includes('jane@acme.example'), false);
    assert.equal(samEntJson.includes('pointsOfContact'), false);
    assert.equal(samEntJson.includes('pii@acme.example'), false);
    assert.equal(samEnt.data.entities[0].uei_sam, 'ABCDEF123456');

    const samOpp = await quoteAndRedeem(route, reg.get('sam-opportunities'), {
      posted_from: '2026-01-01',
      posted_to: '2026-01-31'
    });
    assert.equal(JSON.stringify(samOpp.data).includes('bob@agency.gov'), false);
    assert.equal(JSON.stringify(samOpp.data).includes('pointOfContact'), false);

    const uk = await quoteAndRedeem(route, reg.get('uk-companies-house'), { mode: 'profile', company_number: '00000006' });
    assert.equal(
      ukAuthHeader,
      'Basic ' + Buffer.from(`${ALL_WAVE3B_KEYS.ukCompaniesHouseKey}:`, 'utf8').toString('base64')
    );
    assert.equal(uk.data.company_number, '00000006');

    // BLS: quote body MUST NOT contain registrationkey, job.body MUST NOT be mutated, outbound body MUST contain registrationkey
    const blsSpec = reg.get('bls-series');
    const blsQuote = await route.quote(
      makeCandidate(blsSpec),
      { url: blsSpec.upstreamBaseUrl, method: 'POST', params: { series_ids: ['CUUR0000SA0'], start_year: 2024, end_year: 2025 } },
      {}
    );
    assert.equal(blsQuote.body.includes(ALL_WAVE3B_KEYS.blsApiKey), false);
    const originalJobBody = blsQuote.body;
    const blsJob = {
      redeem_url: blsQuote.redeemUrl,
      http_method: blsQuote.httpMethod,
      body: originalJobBody,
      credential: blsSpec.slug,
      headers: blsQuote.headers ?? null,
      params: blsQuote.params ?? null
    };
    const blsRes = await route.redeem(blsJob, { proof: 'zero-cogs:bls-series:' + '0'.repeat(64) }, { timeoutMs: 5000 });
    assert.equal(blsRes.status, 200);
    assert.equal(blsJob.body, originalJobBody, 'bls-series prepareFetch must not mutate job.body');
    assert.equal(JSON.parse(blsSentBody).registrationkey, ALL_WAVE3B_KEYS.blsApiKey);

    const wto = await quoteAndRedeem(route, reg.get('wto-trade'), { indicator: 'ITS_MTV_AM' });
    assert.equal(wtoHeader, ALL_WAVE3B_KEYS.wtoApiKey);
    assert.equal(wto.data.count, 1);

    const eia = await quoteAndRedeem(route, reg.get('eia-energy'), { route: 'electricity/retail-sales/data' });
    assert.ok(eiaUrl.includes(`api_key=${ALL_WAVE3B_KEYS.eiaApiKey}`));
    assert.equal(eia.quote.redeemUrl.includes(ALL_WAVE3B_KEYS.eiaApiKey), false);
    assert.equal(eia.data.records.length, 1);
  });
});

// =========================================================================
// 7. Module 3: Dev, SecOps & Packages (12 wrappers)
// =========================================================================

describe('7. Dev, SecOps, Packages, OTS & Wayback wrappers (12)', () => {
  test('epss-score decompresses real gzip CSV, caches Map across queries (zero refetch), and rejects gzip bombs > 32 MiB', async () => {
    const reg = createDefaultZeroCogsRegistry();
    const spec = reg.get('epss-score');
    assert.equal(spec.binaryResponse, true);
    assert.equal(spec.maxBytes, 10 * 1024 * 1024);
    assert.equal(spec.maxRedirects, 2);
    assert.equal(spec.allowCrossOriginRedirects, false);
    assert.equal(spec.timeoutMs, 30_000);

    const csv =
      '#model_version:v2025.03.14,score_date:2026-01-01T00:00:00+0000\n' +
      'cve,epss,percentile\n' +
      'CVE-2021-44228,0.97565,0.99999\n' +
      'CVE-2024-3094,0.84210,0.99510\n';
    const gz = zlib.gzipSync(Buffer.from(csv, 'utf8'));

    let fetches = 0;
    const route = createSaasResellerRoute({
      registry: reg,
      resolveDns: PUBLIC_DNS,
      fetchImpl: async () => {
        fetches += 1;
        return new Response(gz, { status: 200, headers: { 'content-type': 'application/gzip' } });
      }
    });

    const r1 = await quoteAndRedeem(route, spec, { cve_id: 'CVE-2021-44228' });
    assert.equal(fetches, 1);
    assert.equal(r1.res.headers.get('x-402index-cache'), 'MISS');
    assert.equal(r1.data.found, true);
    assert.equal(r1.data.epss, 0.97565);

    const r2 = await quoteAndRedeem(route, spec, { cve_id: 'CVE-2024-3094' });
    assert.equal(fetches, 1, '2nd query must hit datasetCache without refetching');
    assert.equal(r2.res.headers.get('x-402index-cache'), 'HIT');
    assert.equal(r2.data.epss, 0.8421);

    // Gzip bomb (> 32 MiB decompressed, tiny compressed size) must fail with PARSE_ERROR / maxOutputLength
    const bombGz = zlib.gzipSync(Buffer.alloc(33 * 1024 * 1024, 0x41));
    assert.ok(bombGz.byteLength < 100_000, 'bomb should compress small');
    const bombRoute = createSaasResellerRoute({
      registry: reg,
      resolveDns: PUBLIC_DNS,
      fetchImpl: async () => new Response(bombGz, { status: 200 })
    });
    await assert.rejects(
      () => quoteAndRedeem(bombRoute, spec, { cve_id: 'CVE-2021-44228' }),
      (err) => err.code === 'PARSE_ERROR'
    );
  });

  test('ots-verify parses binary Bitcoin + Pending attestations with LEB128 height and handles 404', async () => {
    const reg = createDefaultZeroCogsRegistry();
    const spec = reg.get('ots-verify');
    assert.equal(spec.binaryResponse, true);
    assert.deepEqual(spec.allowedBaseUrls, [
      'https://alice.btc.calendar.opentimestamps.org',
      'https://bob.btc.calendar.opentimestamps.org'
    ]);

    const btcTag = Buffer.from([0x05, 0x88, 0x96, 0x0d, 0x73, 0xd7, 0x19, 0x01]);
    const heightPayload = encodeUnsignedLeb128(880_000);
    const pendingTag = Buffer.from([0x83, 0xdf, 0xe3, 0x0d, 0x2e, 0xf9, 0x0c, 0x8e]);
    const pendingUri = Buffer.from('https://alice.btc.calendar.opentimestamps.org', 'utf8');
    const pendingPayload = Buffer.concat([encodeUnsignedLeb128(pendingUri.length), pendingUri]);

    const proofBuf = Buffer.concat([
      Buffer.from([0xff, 0x00]),
      btcTag,
      encodeUnsignedLeb128(heightPayload.length),
      heightPayload,
      Buffer.from([0x00]),
      pendingTag,
      encodeUnsignedLeb128(pendingPayload.length),
      pendingPayload
    ]);

    const route = createSaasResellerRoute({
      registry: reg,
      resolveDns: PUBLIC_DNS,
      fetchImpl: async (url) => {
        if (String(url).includes('0'.repeat(64))) {
          return new Response('', { status: 404 });
        }
        return new Response(proofBuf, { status: 200 });
      }
    });

    const ok = await quoteAndRedeem(route, spec, { commitment: 'a'.repeat(64), calendar: 'alice' });
    assert.equal(ok.data.found, true);
    assert.equal(ok.data.attested_on_bitcoin, true);
    assert.deepEqual(ok.data.bitcoin_block_heights, [880_000]);
    assert.equal(ok.data.pending_attestations[0].uri, 'https://alice.btc.calendar.opentimestamps.org');

    const miss = await quoteAndRedeem(route, spec, { commitment: '0'.repeat(64) });
    assert.equal(miss.data.found, false);
  });

  test('nvd-cve keyless vs keyed upgrade & NIST notice, github-advisories keyless vs keyed upgrade', async () => {
    const regKeyless = createDefaultZeroCogsRegistry();
    const nvdKeyless = regKeyless.get('nvd-cve');
    assert.equal(nvdKeyless.rateLimit.minIntervalMs, 6000);
    assert.equal(nvdKeyless.rateLimit.maxWaitMs, 12000);

    const ghKeyless = regKeyless.get('github-advisories');
    assert.equal(ghKeyless.rateLimit.minIntervalMs, 60000);
    assert.equal(ghKeyless.rateLimit.maxWaitMs, 0);
    assert.equal(ghKeyless.rateLimit.maxQueueDepth, 0);

    const regKeyed = createDefaultZeroCogsRegistry(ALL_WAVE3B_KEYS);
    const nvdKeyed = regKeyed.get('nvd-cve');
    assert.equal(nvdKeyed.rateLimit.requestsPerSecond, 1.5);
    assert.equal(nvdKeyed.rateLimit.minIntervalMs, 650);

    const ghKeyed = regKeyed.get('github-advisories');
    assert.equal(ghKeyed.rateLimit.requestsPerSecond, 1);
    assert.equal(ghKeyed.rateLimit.minIntervalMs, 1000);

    let seenNvdKey = null;
    let seenGhAuth = null;
    const route = createSaasResellerRoute({
      registry: regKeyed,
      zeroCogsKeys: ALL_WAVE3B_KEYS,
      resolveDns: PUBLIC_DNS,
      fetchImpl: async (url, init) => {
        const hdrs = new Headers(init?.headers);
        if (String(url).includes('services.nvd.nist.gov')) {
          seenNvdKey = hdrs.get('apikey');
          return new Response(
            JSON.stringify({
              totalResults: 1,
              vulnerabilities: [{ cve: { id: 'CVE-2021-44228', vulnStatus: 'Analyzed', descriptions: [{ lang: 'en', value: 'Log4Shell' }] } }]
            }),
            { status: 200 }
          );
        }
        seenGhAuth = hdrs.get('authorization');
        return new Response(
          JSON.stringify([{ ghsa_id: 'GHSA-jfh8-c2jp-5v3q', cve_id: 'CVE-2021-44228', severity: 'critical', summary: 'Log4j RCE' }]),
          { status: 200 }
        );
      }
    });

    const nvd = await quoteAndRedeem(route, nvdKeyed, { cve_id: 'CVE-2021-44228' });
    assert.equal(seenNvdKey, ALL_WAVE3B_KEYS.nvdApiKey);
    assert.ok(nvd.data.notice.toLowerCase().includes('not endorsed'));

    const gh = await quoteAndRedeem(route, ghKeyed, { cve_id: 'CVE-2021-44228' });
    assert.equal(seenGhAuth, `Bearer ${ALL_WAVE3B_KEYS.githubAdvisoryToken}`);
    assert.equal(gh.data.advisories[0].ghsa_id, 'GHSA-jfh8-c2jp-5v3q');
  });

  test('pkg-npm, pkg-pypi, pkg-crates, pkg-go, pkg-maven, deps-dev, crtsh-certs, and wayback-cdx validation + parsing', async () => {
    const reg = createDefaultZeroCogsRegistry();

    // Validation security checks
    assert.equal(reg.get('crtsh-certs').paramsSchema.safeParse({ domain: '%.example.com' }).success, false);
    assert.equal(reg.get('crtsh-certs').paramsSchema.safeParse({ domain: '*.example.com' }).success, false);
    assert.equal(reg.get('crtsh-certs').paramsSchema.safeParse({ domain: '127.0.0.1' }).success, false);
    assert.equal(reg.get('pkg-go').paramsSchema.safeParse({ module_path: 'github.com/org/../secret' }).success, false);
    assert.equal(reg.get('pkg-maven').paramsSchema.safeParse({ group_id: 'org.foo OR *:*', artifact_id: 'bar' }).success, false);
    assert.equal(reg.get('wayback-cdx').paramsSchema.safeParse({ url: 'file:///etc/passwd' }).success, false);
    assert.equal(reg.get('wayback-cdx').paramsSchema.safeParse({ url: 'http://169.254.169.254/latest' }).success, false);
    assert.equal(reg.get('wayback-cdx').paramsSchema.safeParse({ url: 'https://*/foo' }).success, false);
    assert.equal(reg.get('wayback-cdx').paramsSchema.safeParse({ url: 'https://example.com', limit: 101 }).success, false);

    const seen = {};
    const route = createSaasResellerRoute({
      registry: reg,
      resolveDns: PUBLIC_DNS,
      fetchImpl: async (url, init) => {
        const u = String(url);
        const hdrs = new Headers(init?.headers);
        if (u.includes('registry.npmjs.org')) {
          seen.npm = { url: u, accept: hdrs.get('accept') };
          return new Response(
            JSON.stringify({ name: '@scope/pkg', 'dist-tags': { latest: '1.2.3' }, versions: { '1.2.3': { version: '1.2.3' } } }),
            { status: 200 }
          );
        }
        if (u.includes('pypi.org')) {
          return new Response(JSON.stringify({ info: { name: 'requests', version: '2.32.3', summary: 'HTTP' } }), { status: 200 });
        }
        if (u.includes('crates.io')) {
          seen.cratesUa = hdrs.get('user-agent');
          return new Response(JSON.stringify({ crate: { name: 'serde', max_stable_version: '1.0.217', downloads: 999 } }), { status: 200 });
        }
        if (u.includes('proxy.golang.org')) {
          seen.goUrl = u;
          return new Response(JSON.stringify({ Version: 'v1.2.0', Time: '2026-01-01T00:00:00Z' }), { status: 200 });
        }
        if (u.includes('search.maven.org')) {
          return new Response(JSON.stringify({ response: { numFound: 1, docs: [{ id: 'g:a', g: 'org.apache.commons', a: 'commons-lang3', latestVersion: '3.17.0' }] } }), { status: 200 });
        }
        if (u.includes('api.deps.dev')) {
          return new Response(JSON.stringify({ packageKey: { system: 'NPM', name: 'zod' }, versions: [{ versionKey: { version: '4.0.0' }, isDefault: true }] }), { status: 200 });
        }
        if (u.includes('crt.sh')) {
          seen.crtUrl = u;
          return new Response(JSON.stringify([{ id: 1, common_name: 'example.com', issuer_name: 'LE' }]), { status: 200 });
        }
        if (u.includes('web.archive.org')) {
          return new Response(
            JSON.stringify([
              ['timestamp', 'original', 'mimetype', 'statuscode', 'digest', 'length'],
              ['20260101000000', 'https://example.com/', 'text/html', '200', 'ABC', '1234']
            ]),
            { status: 200 }
          );
        }
        throw new Error(`unexpected ${u}`);
      }
    });

    const npm = await quoteAndRedeem(route, reg.get('pkg-npm'), { package_name: '@scope/pkg' });
    assert.ok(seen.npm.url.endsWith('/@scope%2Fpkg'));
    assert.equal(seen.npm.accept, 'application/vnd.npm.install-v1+json');
    assert.equal(npm.data.latest_version, '1.2.3');

    assert.equal((await quoteAndRedeem(route, reg.get('pkg-pypi'), { package_name: 'requests' })).data.version, '2.32.3');
    const crates = await quoteAndRedeem(route, reg.get('pkg-crates'), { crate_name: 'serde' });
    assert.ok(seen.cratesUa.includes('402index-router'));
    assert.equal(crates.data.max_stable_version, '1.0.217');

    const go = await quoteAndRedeem(route, reg.get('pkg-go'), { module_path: 'github.com/Azure/go-autorest' });
    assert.ok(seen.goUrl.includes('/github.com/!azure/go-autorest/@latest'));
    assert.equal(go.data.version, 'v1.2.0');

    assert.equal(
      (await quoteAndRedeem(route, reg.get('pkg-maven'), { group_id: 'org.apache.commons', artifact_id: 'commons-lang3' }))
        .data.artifacts[0].latest_version,
      '3.17.0'
    );
    assert.equal((await quoteAndRedeem(route, reg.get('deps-dev'), { system: 'npm', package_name: 'zod' })).data.versions.length, 1);

    const crt = await quoteAndRedeem(route, reg.get('crtsh-certs'), { domain: 'example.com' });
    assert.ok(seen.crtUrl.includes('deduplicate=Y') && !seen.crtUrl.includes('exclude=expired'));
    assert.equal(crt.data.certificates.length, 1);

    const wb = await quoteAndRedeem(route, reg.get('wayback-cdx'), { url: 'https://example.com' });
    assert.equal(wb.data.snapshots[0].timestamp, '20260101000000');
  });

  test('crtsh-certs: full CT query, UTC not_after partitioning, deterministic sort & namespaced dedupe, include_subdomains/include_expired, and empty-result cache bypass (#659)', async () => {
    const reg = createDefaultZeroCogsRegistry();
    const spec = reg.get('crtsh-certs');
    assert.ok(spec);
    assert.equal(spec.timeoutMs, 25_000);
    assert.equal(spec.maxBytes, 4 * 1024 * 1024);

    // Parameter validation for strict booleans & domain safety
    assert.equal(spec.paramsSchema.safeParse({ domain: '%.example.com' }).success, false);
    assert.equal(spec.paramsSchema.safeParse({ domain: 'example.com', include_subdomains: 'yes' }).success, false);
    assert.equal(spec.paramsSchema.safeParse({ domain: 'example.com', include_expired: 1 }).success, false);
    const parsedBoolStrings = spec.paramsSchema.safeParse({
      domain: 'example.com',
      include_subdomains: 'true',
      include_expired: 'true'
    });
    assert.equal(parsedBoolStrings.success, true);
    assert.equal(parsedBoolStrings.data.include_subdomains, true);
    assert.equal(parsedBoolStrings.data.include_expired, true);

    let fakeNow = 1_700_000_000_000;
    const seenUrls = [];
    let upstreamPayload = [];
    const route = createSaasResellerRoute({
      registry: reg,
      resolveDns: PUBLIC_DNS,
      nowMs: () => fakeNow,
      fetchImpl: async (url) => {
        const u = String(url);
        if (new URL(u).hostname === 'api.certspotter.com') {
          return new Response('[]', { status: 200 });
        }
        seenUrls.push(u);
        return new Response(JSON.stringify(upstreamPayload), { status: 200 });
      }
    });

    // (a) No exclude=expired in upstream URL & q=%.example.com when include_subdomains: true
    upstreamPayload = [
      { id: 10, common_name: 'sub.example.com', not_after: '2099-01-01T00:00:00', serial_number: 'aa' }
    ];
    const subRes = await quoteAndRedeem(route, spec, { domain: 'example.com', include_subdomains: true });
    const subUrl = new URL(seenUrls.at(-1));
    assert.equal(subUrl.searchParams.has('exclude'), false, 'crtsh-certs must not send exclude=expired');
    assert.equal(subUrl.searchParams.get('q'), '%.example.com');
    assert.equal(subUrl.searchParams.get('output'), 'json');
    assert.equal(subUrl.searchParams.get('deduplicate'), 'Y');
    assert.equal(subRes.data.include_subdomains, true);
    assert.equal(subRes.data.include_expired, false);
    assert.equal(subRes.data.active_count, 1);
    assert.equal(subRes.data.expired_count, 0);
    assert.equal(subRes.data.total, 1);
    assert.equal(subRes.data.count, 1);
    assert.equal('expired_certs' in subRes.data, false);
    assert.equal('note' in subRes.data, false);

    // (b) Expired-only response returns active_count=0, expired_count>0, expired_certs capped at min(limit, 5), note, and caches HIT
    fakeNow += 3_000;
    upstreamPayload = [
      { id: 1, common_name: 'a.com', not_after: '2020-01-01T00:00:00', serial_number: 's1' },
      { id: 2, common_name: 'a.com', not_after: '2020-02-01 00:00:00.500', serial_number: 's2' },
      { id: 3, common_name: 'a.com', not_after: '2020-03-01T00:00:00', serial_number: 's3' },
      { id: 4, common_name: 'a.com', not_after: '2020-04-01T00:00:00', serial_number: 's4' },
      { id: 5, common_name: 'a.com', not_after: '2020-05-01T00:00:00', serial_number: 's5' },
      { id: 6, common_name: 'a.com', not_after: '2020-06-01T00:00:00', serial_number: 's6' }
    ];
    const fetchCountBeforeExp = seenUrls.length;
    const exp1 = await quoteAndRedeem(route, spec, { domain: 'aerodrome.finance' });
    assert.equal(exp1.res.headers.get('x-402index-cache'), 'MISS');
    assert.equal(exp1.data.domain, 'aerodrome.finance');
    assert.equal(exp1.data.active_count, 0);
    assert.equal(exp1.data.expired_count, 6);
    assert.equal(exp1.data.total, 6);
    assert.equal(exp1.data.count, 0);
    assert.deepEqual(exp1.data.certificates, []);
    assert.equal(exp1.data.expired_certs.length, 5, 'expired_certs must be capped at 5');
    assert.deepEqual(
      exp1.data.expired_certs.map((c) => c.id),
      [6, 5, 4, 3, 2],
      'expired_certs must be sorted newest-first'
    );
    assert.equal(typeof exp1.data.note, 'string');
    assert.match(exp1.data.note, /include_expired/i);

    // Second identical expired-only call hits cache (no re-fetch)
    const exp2 = await quoteAndRedeem(route, spec, { domain: 'aerodrome.finance' });
    assert.equal(exp2.res.headers.get('x-402index-cache'), 'HIT');
    assert.equal(seenUrls.length, fetchCountBeforeExp + 1, 'expired-only result must be cached');

    // limit < 5 caps expired_certs to min(limit, 5)
    fakeNow += 3_000;
    const expSmallLimit = await quoteAndRedeem(route, spec, { domain: 'aerodrome.finance', limit: 2 });
    assert.equal(expSmallLimit.data.expired_certs.length, 2);
    assert.deepEqual(expSmallLimit.data.expired_certs.map((c) => c.id), [6, 5]);

    // (c) include_expired: true returns expired certs in certificates and does NOT collide with include_expired: false cache entry
    fakeNow += 3_000;
    const incExp = await quoteAndRedeem(route, spec, { domain: 'aerodrome.finance', include_expired: true });
    assert.equal(incExp.res.headers.get('x-402index-cache'), 'MISS');
    assert.equal(incExp.data.include_expired, true);
    assert.equal(incExp.data.total, 6);
    assert.equal(incExp.data.active_count, 0);
    assert.equal(incExp.data.expired_count, 6);
    assert.equal(incExp.data.count, 6);
    assert.deepEqual(incExp.data.certificates.map((c) => c.id), [6, 5, 4, 3, 2, 1]);
    assert.equal('expired_certs' in incExp.data, false);
    assert.equal('note' in incExp.data, false);

    // (d) Timezone-less UTC parsing, newest-first sort before dedupe/slice, case-insensitive serial dedupe,
    //     non-colliding serial:"1" vs id:1, and null/empty serial_number rows never collapsed
    fakeNow += 3_000;
    upstreamPayload = [
      // Duplicate serial (older) — should be dropped in favor of newer uppercase duplicate
      { id: 100, common_name: 'old-dup', not_after: '2020-01-01T00:00:00', serial_number: 'ab:cd' },
      // Newer duplicate serial (different casing) — should win dedupe
      { id: 200, common_name: 'new-dup', not_after: '2099-06-01 12:00:00.25', serial_number: 'AB:CD' },
      // serial_number "1" vs id 1 with null serial_number — must NOT collide
      { id: 1, common_name: 'has-serial-1', not_after: '2099-01-01T00:00:00', serial_number: '1' },
      { id: 1, common_name: 'null-serial-id-1', not_after: '2099-01-01T00:00:00', serial_number: null },
      // Two rows with null/empty serial_number AND null id — must NEVER collapse
      { id: null, common_name: 'anon-1', not_after: '2099-02-01T00:00:00', serial_number: null },
      { id: null, common_name: 'anon-2', not_after: '2099-02-01T00:00:00', serial_number: '   ' },
      // Tie-break by id descending on identical not_after, and unparseable/missing not_after sorted null last & treated as active
      { id: 50, common_name: 'tie-low', not_after: '2099-03-01T00:00:00', serial_number: 't1' },
      { id: 90, common_name: 'tie-high', not_after: '2099-03-01T00:00:00', serial_number: 't2' },
      { id: 77, common_name: 'unparseable-date', not_after: 'not-a-date', serial_number: 'u1' }
    ];
    const complex = await quoteAndRedeem(route, spec, { domain: 'dedupe.example.org', include_expired: true });
    assert.equal(complex.data.total, 8, 'only the older case-insensitive duplicate serial should be dropped');
    assert.equal(complex.data.active_count, 8);
    assert.equal(complex.data.expired_count, 0);
    assert.deepEqual(
      complex.data.certificates.map((c) => c.common_name),
      [
        'new-dup',
        'tie-high',
        'tie-low',
        'anon-1',
        'anon-2',
        'has-serial-1',
        'null-serial-id-1',
        'unparseable-date'
      ]
    );

    // (e) Empty [] upstream returns total: 0 and bypasses 1h cache (re-fetches on second call)
    fakeNow += 3_000;
    upstreamPayload = [];
    const fetchCountBeforeEmpty = seenUrls.length;
    const empty1 = await quoteAndRedeem(route, spec, { domain: 'empty-ct.example.org' });
    assert.equal(empty1.res.headers.get('x-402index-cache'), 'MISS');
    assert.equal(empty1.data.total, 0);
    assert.equal(empty1.data.active_count, 0);
    assert.equal(empty1.data.expired_count, 0);
    assert.equal(empty1.data.count, 0);
    assert.deepEqual(empty1.data.certificates, []);
    assert.equal('expired_certs' in empty1.data, false);
    assert.equal('note' in empty1.data, false);

    fakeNow += 3_000;
    const empty2 = await quoteAndRedeem(route, spec, { domain: 'empty-ct.example.org' });
    assert.equal(empty2.res.headers.get('x-402index-cache'), 'MISS');
    assert.equal(seenUrls.length, fetchCountBeforeEmpty + 2, 'empty [] upstream must bypass cache and re-fetch');
  });

  test('secondaryFallback registration-time validation rejects unsafe configs and accepts valid ones (#685)', () => {
    const baseSpec = () => ({
      slug: 'fb-val-test',
      name: 'Fallback Validation Test',
      capability: 'domain-intel',
      upstreamBaseUrl: 'https://primary.example.org',
      httpMethod: 'GET',
      paramsSchema: z.object({ domain: z.string() }),
      inputSchema: { type: 'object', properties: { domain: { type: 'string' } } },
      priceUsd: 0.01,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'green',
      rateLimit: { requestsPerSecond: 1, burst: 1 },
      buildRequest: (p) => ({ url: `https://primary.example.org/?q=${encodeURIComponent(p.domain)}` }),
      parseResponse: (_r, text) => JSON.parse(text)
    });

    const validFallback = () => ({
      allowedBaseUrls: ['https://api.certspotter.com'],
      rateLimit: {
        bucketKey: 'api.certspotter.com',
        requestsPerSecond: 1 / 40,
        burst: 3,
        minIntervalMs: 1_000,
        maxWaitMs: 0,
        maxQueueDepth: 0,
        maxConcurrency: 2
      },
      timeoutMs: 10_000,
      maxBytes: 2 * 1024 * 1024,
      degradedCacheTtlMs: 5 * 60_000,
      shouldFallback: () => true,
      buildRequest: () => ({ url: 'https://api.certspotter.com/v1/issuances' }),
      mergeResponse: (primary) => primary
    });

    // Valid config (including explicit undefined optional security flags) must register cleanly
    {
      const reg = createVendorRegistry();
      assert.doesNotThrow(() =>
        reg.register({
          ...baseSpec(),
          secondaryFallback: {
            ...validFallback(),
            maxRedirects: undefined,
            allowPrivateBaseUrl: undefined,
            allowCrossOriginRedirects: undefined
          }
        })
      );
    }

    const invalidCases = [
      ['non-plain-object', 'not-an-object'],
      ['allowedBaseUrls: []', { ...validFallback(), allowedBaseUrls: [] }],
      ['http:// origin', { ...validFallback(), allowedBaseUrls: ['http://api.certspotter.com'] }],
      ['private IP origin', { ...validFallback(), allowedBaseUrls: ['https://127.0.0.1'] }],
      ['localhost origin', { ...validFallback(), allowedBaseUrls: ['https://localhost'] }],
      ['.internal origin', { ...validFallback(), allowedBaseUrls: ['https://svc.railway.internal'] }],
      ['userinfo in origin', { ...validFallback(), allowedBaseUrls: ['https://user:pass@api.certspotter.com'] }],
      ['allowPrivateBaseUrl: true', { ...validFallback(), allowPrivateBaseUrl: true }],
      ['maxRedirects: 1', { ...validFallback(), maxRedirects: 1 }],
      ['allowCrossOriginRedirects: true', { ...validFallback(), allowCrossOriginRedirects: true }],
      ['timeoutMs: 15_000', { ...validFallback(), timeoutMs: 15_000 }],
      ['timeoutMs: 0', { ...validFallback(), timeoutMs: 0 }],
      ['maxBytes: 0', { ...validFallback(), maxBytes: 0 }],
      ['invalid rateLimit', { ...validFallback(), rateLimit: { requestsPerSecond: 0 } }],
      ['negative degradedCacheTtlMs', { ...validFallback(), degradedCacheTtlMs: -1 }],
      ['missing shouldFallback', { ...validFallback(), shouldFallback: undefined }],
      ['missing buildRequest', { ...validFallback(), buildRequest: undefined }],
      ['missing mergeResponse', { ...validFallback(), mergeResponse: undefined }]
    ];

    for (const [label, fbCfg] of invalidCases) {
      const reg = createVendorRegistry();
      assert.throws(
        () => reg.register({ ...baseSpec(), secondaryFallback: fbCfg }),
        (err) => err.code === 'VALIDATION_ERROR' || err.code === 'SSRF_BLOCKED',
        `Expected secondaryFallback rejection for case: ${label}`
      );
    }
  });

  test('crtsh-certs CertSpotter fallback: normalization, sorting, dedupe, 7-field parity, privacy headers, and 1h caching (#685)', async () => {
    const reg = createDefaultZeroCogsRegistry();
    const spec = reg.get('crtsh-certs');
    assert.ok(spec);
    assert.ok(spec.secondaryFallback, 'crtsh-certs must register secondaryFallback');

    let fakeNow = 1_760_000_000_000;
    const crtCalls = [];
    const csCalls = [];
    const csPayloads = [
      // 1. Revoked -> must be excluded
      {
        id: '101',
        tbs_sha256: 'revoked-tbs',
        dns_names: ['aerodrome.finance'],
        issuer: { name: 'Revoked CA' },
        not_before: '2026-01-01T00:00:00Z',
        not_after: '2099-12-01T00:00:00Z',
        revoked: true
      },
      // 2. Expired -> must be excluded
      {
        id: '102',
        tbs_sha256: 'expired-tbs',
        dns_names: ['aerodrome.finance'],
        issuer: { name: 'Expired CA' },
        not_before: '2020-01-01T00:00:00Z',
        not_after: '2020-06-01T00:00:00Z',
        revoked: false
      },
      // 3. Unparseable / missing not_after -> must be excluded
      {
        id: '103',
        tbs_sha256: 'bad-date-tbs',
        dns_names: ['aerodrome.finance'],
        issuer: { name: 'Bad Date CA' },
        not_before: '2026-01-01T00:00:00Z',
        not_after: 'not-a-timestamp'
      },
      {
        id: '104',
        tbs_sha256: 'missing-date-tbs',
        dns_names: ['aerodrome.finance'],
        issuer: { name: 'Missing Date CA' }
      },
      // 4. Older duplicate of tbs_sha256 -> must be dropped in favor of newer entry
      {
        id: 200,
        tbs_sha256: 'AABBCC',
        dns_names: ['www.aerodrome.finance', 'AERODROME.FINANCE'],
        issuer: { name: 'Older Dup CA' },
        not_before: '2026-01-01T00:00:00Z',
        not_after: '2099-01-01T00:00:00Z'
      },
      // 5. Newer duplicate of tbs_sha256 (case-insensitive) -> wins dedupe; common_name prefers exact domain match
      {
        id: '9007199254740991',
        tbs_sha256: 'aabbcc',
        dns_names: ['www.aerodrome.finance', 'AERODROME.FINANCE'],
        issuer: { name: '  Google Trust Services WE1  ', friendly_name: 'GTS Friendly' },
        not_before: ' 2026-06-01T00:00:00Z ',
        not_after: ' 2099-09-01T00:00:00Z '
      },
      // 6. > MAX_SAFE_INTEGER numeric string id -> id: null, still deduped by raw id; issuer.friendly_name fallback
      {
        id: '9007199254740993',
        dns_names: ['api.aerodrome.finance', 'app.aerodrome.finance'],
        issuer: { friendly_name: 'Friendly Fallback CA', operator: { name: 'Op Name' } },
        not_before: '2026-05-01T00:00:00Z',
        not_after: '2099-08-01T00:00:00Z'
      },
      // 7. Duplicate > MAX_SAFE_INTEGER numeric string id -> must dedupe via rawId fallback
      {
        id: '9007199254740993',
        dns_names: ['dup.aerodrome.finance'],
        issuer: { friendly_name: 'Should Be Deduped' },
        not_before: '2026-05-01T00:00:00Z',
        not_after: '2099-07-01T00:00:00Z'
      },
      // 8. cert_sha256 dedupe + issuer.operator.name fallback + tie-break by id desc on same not_after
      {
        id: 50,
        cert_sha256: 'deadbeef',
        dns_names: ['tie-low.aerodrome.finance'],
        issuer: { operator: { name: 'Operator Only CA' } },
        not_before: '2026-04-01T00:00:00Z',
        not_after: '2099-05-01T00:00:00Z'
      },
      {
        id: 90,
        cert_sha256: 'cafebabe',
        dns_names: ['tie-high.aerodrome.finance'],
        issuer: 'String Issuer CA',
        not_before: '2026-04-01T00:00:00Z',
        not_after: '2099-05-01T00:00:00Z'
      }
    ];

    const route = createSaasResellerRoute({
      registry: reg,
      resolveDns: PUBLIC_DNS,
      nowMs: () => fakeNow,
      fetchImpl: async (url, init) => {
        const u = String(url);
        const hdrs = new Headers(init?.headers);
        if (u.startsWith('https://crt.sh/')) {
          crtCalls.push({ url: u, headers: hdrs });
          return new Response(
            JSON.stringify([
              { id: 1, common_name: 'aerodrome.finance', not_after: '2020-01-01T00:00:00', serial_number: 'exp1' },
              { id: 2, common_name: 'aerodrome.finance', not_after: '2020-02-01T00:00:00', serial_number: 'exp2' }
            ]),
            { status: 200 }
          );
        }
        if (u.startsWith('https://api.certspotter.com/')) {
          csCalls.push({ url: u, method: init?.method, headers: hdrs });
          return new Response(JSON.stringify(csPayloads), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        throw new Error(`unexpected fetch ${u}`);
      }
    });

    const quote = await route.quote(
      makeCandidate(spec),
      { url: spec.upstreamBaseUrl, method: 'GET', params: { domain: 'aerodrome.finance', limit: 3 } },
      {}
    );
    // Inject sensitive client headers into job.headers to verify zero leakage to CertSpotter
    const res = await route.redeem(
      {
        redeem_url: quote.redeemUrl,
        http_method: quote.httpMethod,
        body: null,
        credential: spec.slug,
        headers: {
          Accept: 'application/json',
          Authorization: 'Bearer client-secret-token',
          'X-Api-Key': 'client-api-key',
          'X-Forwarded-For': '203.0.113.5',
          Cookie: 'session=leak'
        },
        wrapper_params: quote.wrapperParams,
        params: quote.params
      },
      { proof: `zero-cogs:${spec.slug}:${'0'.repeat(64)}` },
      { timeoutMs: 10_000 }
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-402index-cache'), 'MISS');
    const data = await res.json();

    // Verify CertSpotter request URL & privacy headers
    assert.equal(crtCalls.length, 1);
    assert.equal(csCalls.length, 1);
    const csUrl = new URL(csCalls[0].url);
    assert.equal(csUrl.origin, 'https://api.certspotter.com');
    assert.equal(csUrl.pathname, '/v1/issuances');
    assert.equal(csUrl.searchParams.get('domain'), 'aerodrome.finance');
    assert.equal(csUrl.searchParams.get('include_subdomains'), 'false');
    assert.deepEqual(csUrl.searchParams.getAll('expand'), ['dns_names', 'issuer']);
    assert.equal(csCalls[0].method, 'GET');
    assert.equal(csCalls[0].headers.get('user-agent'), '402index-router/1.0');
    assert.equal(csCalls[0].headers.get('accept'), 'application/json');
    assert.equal(csCalls[0].headers.get('authorization'), null);
    assert.equal(csCalls[0].headers.get('x-api-key'), null);
    assert.equal(csCalls[0].headers.get('x-forwarded-for'), null);
    assert.equal(csCalls[0].headers.get('cookie'), null);

    // Verify merged response shape & counts (4 deduped active certs, sliced to limit=3)
    assert.equal(data.domain, 'aerodrome.finance');
    assert.equal(data.source, 'certspotter_fallback');
    assert.equal(data.active_count, 4);
    assert.equal(data.expired_count, 2);
    assert.equal(data.total, 6);
    assert.equal(data.count, 3);
    assert.equal(data.certificates.length, 3);
    assert.equal(data.expired_certs.length, 2, 'expired_certs must be preserved');
    assert.equal('note' in data, false, 'stale no-active note must be omitted');

    // Exact 7-field parity with crt.sh items
    const expectedKeys = [
      'common_name',
      'id',
      'issuer_name',
      'name_value',
      'not_after',
      'not_before',
      'serial_number'
    ];
    for (const cert of data.certificates) {
      assert.deepEqual(Object.keys(cert).sort(), expectedKeys);
      assert.equal(cert.serial_number, null);
    }

    // Newest-first ordering & field extraction
    assert.equal(data.certificates[0].id, 9007199254740991);
    assert.equal(data.certificates[0].issuer_name, 'Google Trust Services WE1');
    assert.equal(data.certificates[0].common_name, 'AERODROME.FINANCE');
    assert.equal(data.certificates[0].name_value, 'www.aerodrome.finance\nAERODROME.FINANCE');
    assert.equal(data.certificates[0].not_before, '2026-06-01T00:00:00Z');
    assert.equal(data.certificates[0].not_after, '2099-09-01T00:00:00Z');

    assert.equal(data.certificates[1].id, null, '> MAX_SAFE_INTEGER numeric string id must normalize to null');
    assert.equal(data.certificates[1].issuer_name, 'Friendly Fallback CA');
    assert.equal(data.certificates[1].common_name, 'api.aerodrome.finance');
    assert.equal(data.certificates[1].name_value, 'api.aerodrome.finance\napp.aerodrome.finance');

    assert.equal(data.certificates[2].id, 90, 'tie-break on equal not_after must sort higher id first');
    assert.equal(data.certificates[2].issuer_name, 'String Issuer CA');

    // Cached for 1 hour: HIT at +50m, MISS at +61m
    fakeNow += 50 * 60_000;
    const hit = await quoteAndRedeem(route, spec, { domain: 'aerodrome.finance', limit: 3 });
    assert.equal(hit.res.headers.get('x-402index-cache'), 'HIT');
    assert.equal(hit.data.source, 'certspotter_fallback');
    assert.equal(crtCalls.length, 1);
    assert.equal(csCalls.length, 1);

    fakeNow += 11 * 60_000;
    const miss = await quoteAndRedeem(route, spec, { domain: 'aerodrome.finance', limit: 3 });
    assert.equal(miss.res.headers.get('x-402index-cache'), 'MISS');
    assert.equal(crtCalls.length, 2);
    assert.equal(csCalls.length, 2);
  });

  test('crtsh-certs CertSpotter fallback: empty crt.sh enrichment vs empty+empty cache bypass, and zero calls when skipped (#685)', async () => {
    const reg = createDefaultZeroCogsRegistry();
    const spec = reg.get('crtsh-certs');

    let fakeNow = 1_760_100_000_000;
    let crtPayload = [];
    let csPayload = [];
    let csCalls = 0;
    let crtCalls = 0;

    const route = createSaasResellerRoute({
      registry: reg,
      resolveDns: PUBLIC_DNS,
      nowMs: () => fakeNow,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.startsWith('https://crt.sh/')) {
          crtCalls += 1;
          return new Response(JSON.stringify(crtPayload), { status: 200 });
        }
        if (u.startsWith('https://api.certspotter.com/')) {
          csCalls += 1;
          return new Response(JSON.stringify(csPayload), { status: 200 });
        }
        throw new Error(`unexpected ${u}`);
      }
    });

    // (a) Brand-new empty crt.sh ([]) enriched by CertSpotter sets source and caches
    crtPayload = [];
    csPayload = [
      {
        id: 777,
        tbs_sha256: 'brand-new-tbs',
        dns_names: ['brandnew.example.org'],
        issuer: { operator: { name: 'GTS Operator' } },
        not_before: '2026-01-01T00:00:00Z',
        not_after: '2099-01-01T00:00:00Z'
      }
    ];
    const enriched1 = await quoteAndRedeem(route, spec, { domain: 'brandnew.example.org' });
    assert.equal(enriched1.res.headers.get('x-402index-cache'), 'MISS');
    assert.equal(enriched1.data.source, 'certspotter_fallback');
    assert.equal(enriched1.data.active_count, 1);
    assert.equal(enriched1.data.expired_count, 0);
    assert.equal(enriched1.data.total, 1);
    assert.equal(enriched1.data.certificates[0].issuer_name, 'GTS Operator');
    assert.equal('expired_certs' in enriched1.data, false);
    assert.equal(csCalls, 1);

    const enriched2 = await quoteAndRedeem(route, spec, { domain: 'brandnew.example.org' });
    assert.equal(enriched2.res.headers.get('x-402index-cache'), 'HIT');
    assert.equal(crtCalls, 1);
    assert.equal(csCalls, 1);

    // (b) Empty crt.sh ([]) + empty CertSpotter ([]) leaves total: 0, omits source, and bypasses cache
    fakeNow += 5_000;
    crtPayload = [];
    csPayload = [];
    const empty1 = await quoteAndRedeem(route, spec, { domain: 'truly-empty.example.org' });
    assert.equal(empty1.res.headers.get('x-402index-cache'), 'MISS');
    assert.equal(empty1.data.total, 0);
    assert.equal(empty1.data.active_count, 0);
    assert.equal('source' in empty1.data, false);
    assert.equal(csCalls, 2);

    fakeNow += 5_000;
    const empty2 = await quoteAndRedeem(route, spec, { domain: 'truly-empty.example.org' });
    assert.equal(empty2.res.headers.get('x-402index-cache'), 'MISS');
    assert.equal(csCalls, 3, 'empty crt.sh + empty CertSpotter must bypass cache');

    // (c) Active crt.sh (> 0), include_expired: true, and include_subdomains: true each make 0 calls to CertSpotter
    const csBeforeSkip = csCalls;

    fakeNow += 5_000;
    crtPayload = [{ id: 1, common_name: 'active.example.org', not_after: '2099-01-01T00:00:00', serial_number: 'a1' }];
    const activeRes = await quoteAndRedeem(route, spec, { domain: 'active.example.org' });
    assert.equal(activeRes.data.active_count, 1);
    assert.equal('source' in activeRes.data, false);

    fakeNow += 5_000;
    crtPayload = [{ id: 2, common_name: 'exp.example.org', not_after: '2020-01-01T00:00:00', serial_number: 'e1' }];
    const incExpRes = await quoteAndRedeem(route, spec, { domain: 'exp.example.org', include_expired: true });
    assert.equal(incExpRes.data.expired_count, 1);
    assert.equal('source' in incExpRes.data, false);

    fakeNow += 5_000;
    crtPayload = [{ id: 3, common_name: 'sub.example.org', not_after: '2020-01-01T00:00:00', serial_number: 's1' }];
    const incSubRes = await quoteAndRedeem(route, spec, { domain: 'sub.example.org', include_subdomains: true });
    assert.equal(incSubRes.data.active_count, 0);
    assert.equal('source' in incSubRes.data, false);

    assert.equal(csCalls, csBeforeSkip, 'active crt.sh, include_expired: true, and include_subdomains: true must make 0 CertSpotter calls');
  });

  test('crtsh-certs CertSpotter fallback failures degrade to intact primary HTTP 200 with 5-min cache TTL (#685)', async () => {
    const reg = createDefaultZeroCogsRegistry();
    const spec = reg.get('crtsh-certs');
    const expiredPrimary = [
      { id: 10, common_name: 'degrade.example.org', not_after: '2020-01-01T00:00:00', serial_number: 'd1' }
    ];

    const failureModes = [
      {
        name: 'http-429',
        csFetch: async () => new Response('rate limited', { status: 429 })
      },
      {
        name: 'http-503',
        csFetch: async () => new Response('service unavailable', { status: 503 })
      },
      {
        name: 'timeout-abort',
        csFetch: async () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          throw err;
        }
      },
      {
        name: 'http-302-redirect',
        csFetch: async () =>
          new Response('', { status: 302, headers: { location: 'https://evil.example.com/steal' } })
      },
      {
        name: 'invalid-json',
        csFetch: async () => new Response('{not-valid-json', { status: 200 })
      },
      {
        name: 'dns-error',
        resolveDns: async (host) => {
          if (host === 'api.certspotter.com') throw new Error('ENOTFOUND');
          return [{ address: '93.184.216.34', family: 4 }];
        },
        csFetch: async () => {
          throw new Error('fetchImpl must not be called when DNS fails');
        }
      }
    ];

    for (const mode of failureModes) {
      let fakeNow = 1_760_200_000_000;
      let crtCalls = 0;
      const route = createSaasResellerRoute({
        registry: reg,
        resolveDns: mode.resolveDns ?? PUBLIC_DNS,
        nowMs: () => fakeNow,
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.startsWith('https://crt.sh/')) {
            crtCalls += 1;
            return new Response(JSON.stringify(expiredPrimary), { status: 200 });
          }
          if (u.startsWith('https://api.certspotter.com/')) {
            return mode.csFetch(url);
          }
          throw new Error(`unexpected ${u}`);
        }
      });

      const r1 = await quoteAndRedeem(route, spec, { domain: `${mode.name}.example.org` });
      assert.equal(r1.res.status, 200, `${mode.name} must degrade to HTTP 200`);
      assert.equal(r1.res.headers.get('x-402index-cache'), 'MISS');
      assert.equal(r1.data.active_count, 0);
      assert.equal(r1.data.expired_count, 1);
      assert.equal(r1.data.expired_certs.length, 1);
      assert.equal(typeof r1.data.note, 'string');
      assert.equal('source' in r1.data, false);
      assert.equal(crtCalls, 1);

      // Degraded cache TTL = 5 minutes: HIT at +4m, MISS at +5m+1s
      fakeNow += 4 * 60_000;
      const rHit = await quoteAndRedeem(route, spec, { domain: `${mode.name}.example.org` });
      assert.equal(rHit.res.headers.get('x-402index-cache'), 'HIT', `${mode.name} should hit degraded cache within 5m`);
      assert.equal(crtCalls, 1);

      fakeNow += 61_000;
      const rMiss = await quoteAndRedeem(route, spec, { domain: `${mode.name}.example.org` });
      assert.equal(rMiss.res.headers.get('x-402index-cache'), 'MISS', `${mode.name} should expire after 5m`);
      assert.equal(crtCalls, 2);
    }

    // Local fallback bucket exhaustion (burst: 3, maxWaitMs: 0): 4th domain fails open immediately with 0 CertSpotter fetch & 5m cache
    let fakeNow = 1_760_300_000_000;
    let csCalls = 0;
    const rateRoute = createSaasResellerRoute({
      registry: reg,
      resolveDns: PUBLIC_DNS,
      nowMs: () => fakeNow,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.startsWith('https://crt.sh/')) {
          return new Response(JSON.stringify(expiredPrimary), { status: 200 });
        }
        if (u.startsWith('https://api.certspotter.com/')) {
          csCalls += 1;
          return new Response(JSON.stringify([]), { status: 200 });
        }
        throw new Error(`unexpected ${u}`);
      }
    });

    for (let i = 1; i <= 3; i++) {
      await quoteAndRedeem(rateRoute, spec, { domain: `burst-${i}.example.org` });
      fakeNow += 2_500; // satisfy crt.sh minIntervalMs (2000ms) while staying far under 40s CertSpotter refill
    }
    assert.equal(csCalls, 3);

    // 4th call exhausts CertSpotter burst=3 -> fails open immediately (no 4th CertSpotter fetch), 5m degraded cache
    const r4 = await quoteAndRedeem(rateRoute, spec, { domain: 'burst-4.example.org' });
    assert.equal(r4.res.status, 200);
    assert.equal(r4.data.expired_count, 1);
    assert.equal('source' in r4.data, false);
    assert.equal(csCalls, 3, 'exhausted fallback bucket must fail open without calling CertSpotter');

    fakeNow += 4 * 60_000;
    const r4Hit = await quoteAndRedeem(rateRoute, spec, { domain: 'burst-4.example.org' });
    assert.equal(r4Hit.res.headers.get('x-402index-cache'), 'HIT');

    fakeNow += 61_000;
    const r4Miss = await quoteAndRedeem(rateRoute, spec, { domain: 'burst-4.example.org' });
    assert.equal(r4Miss.res.headers.get('x-402index-cache'), 'MISS');
  });

  test('secondaryFallback deadline clamping, header stripping, SSRF isolation, and primary allowlist separation (#685)', async () => {
    const reg = createDefaultZeroCogsRegistry();
    const crtSpec = reg.get('crtsh-certs');

    // (a) Exhausted caller deadline skips fallback completely (0 DNS calls, 0 fetchImpl calls, 0 tokens)
    let fakeNow = 1_760_400_000_000;
    let csDnsCalls = 0;
    let csFetchCalls = 0;
    const deadlineRoute = createSaasResellerRoute({
      registry: reg,
      nowMs: () => fakeNow,
      resolveDns: async (host) => {
        if (host === 'api.certspotter.com') csDnsCalls += 1;
        return [{ address: '93.184.216.34', family: 4 }];
      },
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.startsWith('https://crt.sh/')) {
          // Advance clock past caller timeoutMs (5000ms) during primary fetch
          fakeNow += 6_000;
          return new Response(
            JSON.stringify([{ id: 1, common_name: 'slow.example.org', not_after: '2020-01-01T00:00:00', serial_number: 's1' }]),
            { status: 200 }
          );
        }
        csFetchCalls += 1;
        return new Response(JSON.stringify([]), { status: 200 });
      }
    });
    const slowRes = await quoteAndRedeem(
      deadlineRoute,
      crtSpec,
      { domain: 'slow.example.org' },
      { timeoutMs: 5_000 }
    );
    assert.equal(slowRes.res.status, 200);
    assert.equal(slowRes.data.expired_count, 1);
    assert.equal(csDnsCalls, 0, 'exhausted deadline must skip fallback before DNS');
    assert.equal(csFetchCalls, 0, 'exhausted deadline must skip fallback before fetchImpl');

    // Exhausted-deadline degraded response must also use the 5-minute degraded cache TTL
    fakeNow += 4 * 60_000;
    const slowHit = await quoteAndRedeem(deadlineRoute, crtSpec, { domain: 'slow.example.org' }, { timeoutMs: 5_000 });
    assert.equal(slowHit.res.headers.get('x-402index-cache'), 'HIT');
    fakeNow += 61_000;
    const slowMiss = await quoteAndRedeem(deadlineRoute, crtSpec, { domain: 'slow.example.org' }, { timeoutMs: 5_000 });
    assert.equal(slowMiss.res.headers.get('x-402index-cache'), 'MISS');

    // (b) Primary quote() / redeem() validation MUST reject secondaryFallback origins (e.g. api.certspotter.com)
    //     and null-safety when validatedParams is undefined must not throw
    assert.equal(crtSpec.secondaryFallback.shouldFallback({ active_count: 0 }, undefined), false);
    const quoteLeakReg = createVendorRegistry();
    quoteLeakReg.register({
      slug: 'quote-fb-leak-test',
      name: 'Quote Fallback Leak Test',
      capability: 'domain-intel',
      upstreamBaseUrl: 'https://crt.sh',
      httpMethod: 'GET',
      paramsSchema: z.object({ domain: z.string() }),
      inputSchema: { type: 'object', properties: { domain: { type: 'string' } } },
      priceUsd: 0.01,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'green',
      rateLimit: { requestsPerSecond: 1, burst: 1 },
      buildRequest: (p) => ({ url: `https://api.certspotter.com/v1/issuances?domain=${encodeURIComponent(p.domain)}` }),
      parseResponse: (_r, text) => JSON.parse(text),
      secondaryFallback: {
        allowedBaseUrls: ['https://api.certspotter.com'],
        rateLimit: { requestsPerSecond: 1, burst: 1, maxWaitMs: 0, maxQueueDepth: 0 },
        shouldFallback: () => false,
        buildRequest: () => ({ url: 'https://api.certspotter.com/v1/issuances' }),
        mergeResponse: (primary) => primary
      }
    });
    const quoteLeakRoute = createSaasResellerRoute({ registry: quoteLeakReg, resolveDns: PUBLIC_DNS });
    await assert.rejects(
      () =>
        quoteLeakRoute.quote(
          makeCandidate(quoteLeakReg.get('quote-fb-leak-test')),
          { url: 'https://crt.sh', method: 'GET', params: { domain: 'example.com' } },
          {}
        ),
      (err) => err.code === 'SSRF_BLOCKED'
    );
    await assert.rejects(
      () =>
        deadlineRoute.redeem(
          {
            redeem_url: 'https://api.certspotter.com/v1/issuances?domain=example.com',
            http_method: 'GET',
            body: null,
            credential: 'crtsh-certs',
            headers: null,
            wrapper_params: { domain: 'example.com' },
            params: { domain: 'example.com' }
          },
          { proof: `zero-cogs:crtsh-certs:${'0'.repeat(64)}` },
          { timeoutMs: 5_000 }
        ),
      (err) => err.code === 'SSRF_BLOCKED'
    );

    // (c) Runtime SSRF/allowlist enforcement + FALLBACK_STRIP_HEADERS stripping
    const customReg = createVendorRegistry();
    let targetFallbackUrl = 'https://evil.example.com/steal';
    customReg.register({
      slug: 'ssrf-fb-test',
      name: 'SSRF Fallback Test',
      capability: 'domain-intel',
      upstreamBaseUrl: 'https://primary.example.org',
      httpMethod: 'GET',
      paramsSchema: z.object({ q: z.string() }),
      inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
      priceUsd: 0.01,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'green',
      rateLimit: { requestsPerSecond: 10, burst: 10 },
      buildRequest: (p) => ({ url: `https://primary.example.org/?q=${encodeURIComponent(p.q)}` }),
      parseResponse: (_r, text) => JSON.parse(text),
      secondaryFallback: {
        allowedBaseUrls: ['https://allowed-fb.example.org'],
        rateLimit: { bucketKey: 'ssrf-fb-bucket', requestsPerSecond: 1 / 60, burst: 1, maxWaitMs: 0, maxQueueDepth: 0 },
        timeoutMs: 5_000,
        shouldFallback: () => true,
        buildRequest: () => ({
          url: targetFallbackUrl,
          headers: {
            Accept: 'application/json',
            Authorization: 'Bearer leaked',
            'User-Agent': 'spoofed-ua',
            'X-Api-Key': 'k1',
            'Api-Key': 'k2',
            ApiKey: 'k3',
            'X-Auth-Token': 'k4',
            'X-Access-Token': 'k5',
            'Ocp-Apim-Subscription-Key': 'k6',
            'Payment-Signature': 'k7',
            'X-Payment': 'k8',
            'Payment-Authorization': 'k9',
            Cookie: 'a=b',
            'X-Forwarded-For': '1.2.3.4'
          }
        }),
        mergeResponse: (primary, _res, text) => ({ ...primary, enriched: JSON.parse(text) })
      }
    });

    const seenFbFetches = [];
    const customRoute = createSaasResellerRoute({
      registry: customReg,
      resolveDns: PUBLIC_DNS,
      fetchImpl: async (url, init) => {
        const u = String(url);
        if (u.startsWith('https://primary.example.org/')) {
          return new Response(JSON.stringify({ ok: true, primary: true }), { status: 200 });
        }
        seenFbFetches.push({ url: u, headers: new Headers(init?.headers) });
        return new Response(JSON.stringify({ fb: true }), { status: 200 });
      }
    });

    // Disallowed host -> 0 fetchImpl calls, 0 fallback tokens consumed, primary HTTP 200 intact
    targetFallbackUrl = 'https://evil.example.com/steal';
    const rEvil = await quoteAndRedeem(customRoute, customReg.get('ssrf-fb-test'), { q: '1' });
    assert.equal(rEvil.res.status, 200);
    assert.deepEqual(rEvil.data, { ok: true, primary: true });
    assert.equal(seenFbFetches.length, 0);

    // Private IP -> 0 fetchImpl calls, 0 fallback tokens consumed, primary HTTP 200 intact
    targetFallbackUrl = 'https://127.0.0.1/secret';
    const rPriv = await quoteAndRedeem(customRoute, customReg.get('ssrf-fb-test'), { q: '2' });
    assert.equal(rPriv.res.status, 200);
    assert.deepEqual(rPriv.data, { ok: true, primary: true });
    assert.equal(seenFbFetches.length, 0);

    // Now switch to allowed host: token bucket (burst=1) must STILL have its 1 token available!
    targetFallbackUrl = 'https://allowed-fb.example.org/v1/data';
    const rAllowed = await quoteAndRedeem(customRoute, customReg.get('ssrf-fb-test'), { q: '3' });
    assert.equal(rAllowed.res.status, 200);
    assert.deepEqual(rAllowed.data, { ok: true, primary: true, enriched: { fb: true } });
    assert.equal(seenFbFetches.length, 1);
    const hdrs = seenFbFetches[0].headers;
    assert.equal(hdrs.get('user-agent'), '402index-router/1.0');
    assert.equal(hdrs.get('accept'), 'application/json');
    for (const stripped of [
      'authorization',
      'x-api-key',
      'api-key',
      'apikey',
      'x-auth-token',
      'x-access-token',
      'ocp-apim-subscription-key',
      'payment-signature',
      'x-payment',
      'payment-authorization',
      'cookie',
      'x-forwarded-for'
    ]) {
      assert.equal(hdrs.get(stripped), null, `header ${stripped} must be stripped from fallback request`);
    }
  });
});

// =========================================================================
// 8. Module 4: Science, U.S. Weather & Reference (11 wrappers)
// =========================================================================

describe('8. Science, U.S. Weather & Reference wrappers (11)', () => {
  test('noaa-weather supports all 5 single-fetch modes with descriptive User-Agent', async () => {
    const reg = createDefaultZeroCogsRegistry();
    const spec = reg.get('noaa-weather');
    const seen = [];
    const route = createSaasResellerRoute({
      registry: reg,
      resolveDns: PUBLIC_DNS,
      fetchImpl: async (url, init) => {
        seen.push({ url: String(url), ua: new Headers(init?.headers).get('user-agent') });
        if (String(url).includes('/points/')) {
          return new Response(JSON.stringify({ properties: { cwa: 'EWX', gridX: 156, gridY: 91, forecast: 'https://api.weather.gov/gridpoints/EWX/156,91/forecast' } }), { status: 200 });
        }
        if (String(url).includes('/forecast')) {
          return new Response(JSON.stringify({ properties: { periods: [{ name: 'Tonight', temperature: 62, temperatureUnit: 'F' }] } }), { status: 200 });
        }
        if (String(url).includes('/alerts/active')) {
          return new Response(JSON.stringify({ features: [{ id: 'al-1', properties: { event: 'Heat Advisory', severity: 'Moderate' } }] }), { status: 200 });
        }
        return new Response(JSON.stringify({ properties: { timestamp: '2026-01-01T12:00:00Z', temperature: { value: 20 } } }), { status: 200 });
      }
    });

    assert.equal((await quoteAndRedeem(route, spec, { mode: 'points', latitude: 30.2672, longitude: -97.7431 })).data.office, 'EWX');
    assert.equal((await quoteAndRedeem(route, spec, { mode: 'grid_forecast', office: 'EWX', grid_x: 156, grid_y: 91 })).data.periods.length, 1);
    assert.equal((await quoteAndRedeem(route, spec, { mode: 'grid_hourly', office: 'EWX', grid_x: 156, grid_y: 91 })).data.periods.length, 1);
    assert.equal((await quoteAndRedeem(route, spec, { mode: 'alerts', area: 'TX' })).data.alerts.length, 1);
    assert.equal((await quoteAndRedeem(route, spec, { mode: 'observations', station_id: 'KAUS' })).data.temperature_c, 20);
    assert.equal(seen.length, 5);
    assert.ok(seen.every((s) => s.ua.includes('402index-router')));
  });

  test('clinical-trials, europe-pmc, unpaywall-doi, usgs-earthquakes, usgs-water (2 origins), nasa-eonet, wikidata-entity, wikipedia-summary (6 langs), openlibrary-books, and nasa-neo (<= 7d)', async () => {
    const reg = createDefaultZeroCogsRegistry(ALL_WAVE3B_KEYS);

    // nasa-neo rejects > 7-day range
    assert.equal(
      reg.get('nasa-neo').paramsSchema.safeParse({ start_date: '2026-01-01', end_date: '2026-01-10' }).success,
      false
    );
    // wikipedia-summary rejects non-allowlisted language
    assert.equal(
      reg.get('wikipedia-summary').paramsSchema.safeParse({ title: 'Bitcoin', language: 'evil.com#' }).success,
      false
    );

    let nasaUrl = null;
    const route = createSaasResellerRoute({
      registry: reg,
      zeroCogsKeys: ALL_WAVE3B_KEYS,
      resolveDns: PUBLIC_DNS,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes('clinicaltrials.gov')) {
          return new Response(JSON.stringify({ protocolSection: { identificationModule: { nctId: 'NCT04280705', briefTitle: 'ACTT-1' }, statusModule: { overallStatus: 'COMPLETED' } } }), { status: 200 });
        }
        if (u.includes('www.ebi.ac.uk')) {
          return new Response(JSON.stringify({ hitCount: 1, resultList: { result: [{ id: '12345', title: 'mRNA Study', pubYear: '2025' }] } }), { status: 200 });
        }
        if (u.includes('api.unpaywall.org')) {
          return new Response(JSON.stringify({ doi: '10.1038/nature12373', title: 'Paper', is_oa: true, oa_status: 'gold' }), { status: 200 });
        }
        if (u.includes('earthquake.usgs.gov')) {
          return new Response(JSON.stringify({ metadata: { count: 1 }, features: [{ id: 'us1', properties: { mag: 5.4, place: 'Alaska' }, geometry: { coordinates: [-150, 61, 10] } }] }), { status: 200 });
        }
        if (u.includes('waterservices.usgs.gov')) {
          return new Response(JSON.stringify({ value: { timeSeries: [{ sourceInfo: { siteCode: [{ value: '08158000' }], siteName: 'Colorado River' }, variable: { variableCode: [{ value: '00060' }], variableName: 'Streamflow', unit: { unitCode: 'ft3/s' } }, values: [{ value: [{ value: '420', dateTime: '2026-01-01T12:00:00Z' }] }] }] } }), { status: 200 });
        }
        if (u.includes('epqs.nationalmap.gov')) {
          return new Response(JSON.stringify({ value: 149.5, location: { x: -97.74, y: 30.27 } }), { status: 200 });
        }
        if (u.includes('eonet.gsfc.nasa.gov')) {
          return new Response(JSON.stringify({ events: [{ id: 'EONET_1', title: 'Wildfire', categories: [{ id: 'wildfires', title: 'Wildfires' }] }] }), { status: 200 });
        }
        if (u.includes('www.wikidata.org')) {
          return new Response(JSON.stringify({ entities: { Q42: { id: 'Q42', labels: { en: { value: 'Douglas Adams' } }, descriptions: { en: { value: 'English author' } } } } }), { status: 200 });
        }
        if (u.includes('fr.wikipedia.org')) {
          return new Response(JSON.stringify({ title: 'Bitcoin', extract: 'Bitcoin est une cryptomonnaie.', pageid: 99, lang: 'fr' }), { status: 200 });
        }
        if (u.includes('openlibrary.org')) {
          return new Response(JSON.stringify({ title: 'Mastering Bitcoin', number_of_pages: 400, publish_date: '2023' }), { status: 200 });
        }
        if (u.includes('api.nasa.gov')) {
          nasaUrl = u;
          return new Response(JSON.stringify({ element_count: 1, near_earth_objects: { '2026-01-01': [{ id: '999', name: '(2026 AA)', is_potentially_hazardous_asteroid: false }] } }), { status: 200 });
        }
        throw new Error(`unexpected ${u}`);
      }
    });

    assert.equal((await quoteAndRedeem(route, reg.get('clinical-trials'), { nct_id: 'NCT04280705' })).data.study.nct_id, 'NCT04280705');
    assert.equal((await quoteAndRedeem(route, reg.get('europe-pmc'), { query: 'mRNA' })).data.hit_count, 1);
    assert.equal((await quoteAndRedeem(route, reg.get('unpaywall-doi'), { doi: '10.1038/nature12373' })).data.is_oa, true);
    assert.equal((await quoteAndRedeem(route, reg.get('usgs-earthquakes'), { min_magnitude: 5 })).data.earthquakes[0].magnitude, 5.4);
    assert.equal((await quoteAndRedeem(route, reg.get('usgs-water'), { mode: 'instantaneous', sites: ['08158000'] })).data.series[0].latest_value, 420);
    assert.equal((await quoteAndRedeem(route, reg.get('usgs-water'), { mode: 'elevation', latitude: 30.27, longitude: -97.74 })).data.elevation, 149.5);
    assert.equal((await quoteAndRedeem(route, reg.get('nasa-eonet'), { status: 'open' })).data.events[0].id, 'EONET_1');
    const wd = await quoteAndRedeem(route, reg.get('wikidata-entity'), { entity_id: 'Q42' });
    assert.equal(wd.data.license, 'CC0 1.0');
    assert.equal(wd.data.entity.label, 'Douglas Adams');
    const wp = await quoteAndRedeem(route, reg.get('wikipedia-summary'), { title: 'Bitcoin', language: 'fr' });
    assert.equal(wp.data.lang, 'fr');
    const ol = await quoteAndRedeem(route, reg.get('openlibrary-books'), { isbn: '9781098150099' });
    assert.equal(ol.data.book.title, 'Mastering Bitcoin');
    const neo = await quoteAndRedeem(route, reg.get('nasa-neo'), { start_date: '2026-01-01', end_date: '2026-01-03' });
    assert.ok(nasaUrl.includes(`api_key=${ALL_WAVE3B_KEYS.dataGovApiKey}`));
    assert.equal(neo.quote.redeemUrl.includes(ALL_WAVE3B_KEYS.dataGovApiKey), false);
    assert.equal(neo.data.element_count, 1);
  });
});
