import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  buildUpstreamRequest,
  assertSafeUpstreamUrl,
  RequestBuildError,
  validateJsonSchema,
  MAX_COMBINATOR_BRANCHES,
  MAX_SCHEMA_EVAL_STEPS
} from '../dist/request-builder.js';
import { buildRoutes } from '../dist/routes/index.js';
import { openRouterDb } from '../dist/db.js';
import { loadConfig } from '../dist/config.js';
import { createLedger } from '../dist/ledger.js';
import { createCredentials, retryUnredeemed } from '../dist/credentials.js';
import { computeToolSchemaHash } from '../dist/receipts.js';
import { createRouterApp } from '../dist/index.js';
import { issueVerificationKey } from '../dist/auth.js';
import { fakeBilling } from './helpers/invoke-harness.js';

const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];
const PRIVATE_DNS = async () => [{ address: '10.0.0.5', family: 4 }];

describe('1. buildUpstreamRequest: GET / POST / PUT compilation & path binding', () => {
  test('compiles GET query params deterministically (scalars + scalar arrays, rejects nested objects)', async () => {
    const req = await buildUpstreamRequest(
      {
        url: 'https://search.agent.s.brave.app/res/v1/web/search',
        httpMethod: 'GET',
        inputSchema: {
          type: 'object',
          properties: {
            q: { type: 'string', minLength: 1 },
            count: { type: 'integer', minimum: 1, maximum: 20 },
            tags: { type: 'array', items: { type: 'string' } }
          },
          required: ['q'],
          queryParams: { q: 'bitcoin', count: 5 }
        }
      },
      { params: { tags: ['btc', 'ln'], q: 'lightning', count: 3 } },
      { resolveDns: PUBLIC_DNS }
    );
    assert.equal(req.method, 'GET');
    assert.equal(req.body, undefined);
    assert.equal(req.idempotencyKey, undefined, 'GET requests do not emit an Idempotency-Key');
    const parsed = new URL(req.url);
    assert.equal(parsed.origin, 'https://search.agent.s.brave.app');
    assert.equal(parsed.pathname, '/res/v1/web/search');
    assert.equal(parsed.search, '?count=3&q=lightning&tags=btc&tags=ln');

    // Rejects nested objects in query params
    await assert.rejects(
      () =>
        buildUpstreamRequest(
          { url: 'https://api.example.com/search', httpMethod: 'GET' },
          { params: { filter: { nested: true } } },
          { resolveDns: PUBLIC_DNS }
        ),
      (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR'
    );
  });

  test('never injects Bazaar probe defaults from pathParams / queryParams / headerParams / body', async () => {
    // Missing required q even though queryParams has probe value "bitcoin"
    await assert.rejects(
      () =>
        buildUpstreamRequest(
          {
            url: 'https://search.agent.s.brave.app/res/v1/web/search',
            httpMethod: 'GET',
            inputSchema: {
              type: 'object',
              properties: { q: { type: 'string' } },
              required: ['q'],
              queryParams: { q: 'bitcoin' }
            }
          },
          { params: {} },
          { resolveDns: PUBLIC_DNS }
        ),
      (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR'
    );

    // Non-required queryParams/headerParams/body probe examples must not be injected when caller omits them
    const req = await buildUpstreamRequest(
      {
        url: 'https://api.example.com/v1/run',
        httpMethod: 'POST',
        inputSchema: {
          queryParams: { mode: 'probe-mode' },
          headerParams: { 'X-Custom': 'probe-header' },
          body: { prompt: 'probe-body' }
        }
      },
      { params: {} },
      { resolveDns: PUBLIC_DNS, generateIdempotencyKey: () => 'idem-fixed-1' }
    );
    assert.equal(req.url, 'https://api.example.com/v1/run');
    assert.equal(req.headers, undefined);
    assert.equal(req.body, '{}');
    assert.equal(req.idempotencyKey, 'idem-fixed-1');

    // Missing path template param fails even if input_schema.pathParams has a probe value
    await assert.rejects(
      () =>
        buildUpstreamRequest(
          {
            url: 'https://mpp.alchemy.com/:network/nft/v3/:endpoint',
            httpMethod: 'GET',
            inputSchema: {
              pathParams: { network: 'base-mainnet', endpoint: 'getContractMetadata' },
              queryParams: { contractAddress: '0x123' }
            }
          },
          { params: { network: 'base-mainnet' } },
          { resolveDns: PUBLIC_DNS }
        ),
      (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR'
    );
  });

  test('binds :param, :param+ (tempo-storage-put), and {param} path templates while preserving ports and mid-segment colons', async () => {
    // 1. :param + query params (Alchemy style)
    const alchemy = await buildUpstreamRequest(
      {
        url: 'https://mpp.alchemy.com:8443/:network/nft/v3/:endpoint',
        httpMethod: 'GET',
        inputSchema: {
          pathParams: { network: 'base-mainnet', endpoint: 'getContractMetadata' }
        }
      },
      { params: { network: 'eth-mainnet', endpoint: 'getNFTMetadata', contractAddress: '0xabc' } },
      { resolveDns: PUBLIC_DNS }
    );
    assert.equal(
      alchemy.url,
      'https://mpp.alchemy.com:8443/eth-mainnet/nft/v3/getNFTMetadata?contractAddress=0xabc'
    );

    // 2. :param+ multi-segment catch-all on PUT (tempo-storage-put style)
    const tempo = await buildUpstreamRequest(
      {
        url: 'https://storage.mpp.tempo.xyz/:key+',
        httpMethod: 'PUT',
        inputSchema: { pathParams: { key: 'probe-test' } }
      },
      { params: { key: 'bucket/sub folder/item.json', hello: 'world' } },
      { resolveDns: PUBLIC_DNS, generateIdempotencyKey: () => 'idem-put-1' }
    );
    assert.equal(tempo.method, 'PUT');
    assert.equal(tempo.url, 'https://storage.mpp.tempo.xyz/bucket/sub%20folder/item.json');
    assert.equal(tempo.body, JSON.stringify({ hello: 'world' }), 'consumed path param omitted from JSON body');
    assert.equal(tempo.idempotencyKey, 'idem-put-1');

    // 3. {param} template + query param on POST
    const braced = await buildUpstreamRequest(
      {
        url: 'https://api.example.com/v1/orgs/{orgId}/search',
        httpMethod: 'POST',
        inputSchema: {
          properties: {
            orgId: { type: 'string' },
            version: { type: 'string', in: 'query' },
            query: { type: 'string' }
          }
        }
      },
      { params: { orgId: 'acme-1', version: '2026', query: 'bitcoin' } },
      { resolveDns: PUBLIC_DNS, generateIdempotencyKey: () => 'idem-post-1' }
    );
    assert.equal(braced.url, 'https://api.example.com/v1/orgs/acme-1/search?version=2026');
    assert.equal(braced.body, JSON.stringify({ query: 'bitcoin' }));

    // 4. Mid-segment colon (claude-fable-5%3Abatch or literal claude-fable-5:batch) is NEVER treated as a template
    const midColon = await buildUpstreamRequest(
      {
        url: 'https://llm402.ai/v1/chat/completions/claude-fable-5%3Abatch',
        httpMethod: 'POST'
      },
      { params: { messages: [{ role: 'user', content: 'hi' }] } },
      { resolveDns: PUBLIC_DNS }
    );
    assert.equal(midColon.url, 'https://llm402.ai/v1/chat/completions/claude-fable-5%3Abatch');

    const literalMidColon = await buildUpstreamRequest(
      {
        url: 'https://llm402.ai/v1/chat/completions/claude-fable-5:batch',
        httpMethod: 'POST'
      },
      { params: { prompt: 'hi' } },
      { resolveDns: PUBLIC_DNS }
    );
    assert.equal(literalMidColon.url, 'https://llm402.ai/v1/chat/completions/claude-fable-5:batch');
  });

  test('rejects path traversal (., .., \\, control chars), non-scalar path values, and unsupported HTTP methods', async () => {
    for (const badVal of ['.', '..', 'a/../b', 'a\\b', 'bad\x00val', 'bad\nval', '', { obj: 1 }, ['arr']]) {
      await assert.rejects(
        () =>
          buildUpstreamRequest(
            { url: 'https://api.example.com/items/:id', httpMethod: 'GET' },
            { params: { id: badVal } },
            { resolveDns: PUBLIC_DNS }
          ),
        (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR',
        `expected VALIDATION_ERROR for :id=${JSON.stringify(badVal)}`
      );
    }

    for (const badCatchAll of ['../etc/passwd', 'a/./b', 'a//b', '/leading', 'trailing/', 'a\\b', 'ok\r\n']) {
      await assert.rejects(
        () =>
          buildUpstreamRequest(
            { url: 'https://storage.mpp.tempo.xyz/:key+', httpMethod: 'PUT' },
            { params: { key: badCatchAll } },
            { resolveDns: PUBLIC_DNS }
          ),
        (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR',
        `expected VALIDATION_ERROR for :key+=${JSON.stringify(badCatchAll)}`
      );
    }

    for (const badMethod of ['DELETE', 'PATCH', 'HEAD', 'OPTIONS']) {
      await assert.rejects(
        () =>
          buildUpstreamRequest(
            { url: 'https://api.example.com/v1/items', httpMethod: badMethod },
            { params: {} },
            { resolveDns: PUBLIC_DNS }
          ),
        (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR'
      );
    }
  });

  test('preserves legacy input: string compatibility for POST and GET while enforcing SSRF checks', async () => {
    const postReq = await buildUpstreamRequest(
      { url: 'https://llm402.ai/v1/chat/completions', httpMethod: 'POST' },
      { input: 'hello world' },
      { resolveDns: PUBLIC_DNS, generateIdempotencyKey: () => 'idem-legacy-1' }
    );
    assert.equal(postReq.method, 'POST');
    assert.equal(postReq.url, 'https://llm402.ai/v1/chat/completions');
    assert.equal(postReq.body, JSON.stringify({ messages: [{ role: 'user', content: 'hello world' }], max_tokens: 4000 }));
    assert.equal(postReq.rawInput, 'hello world');
    assert.equal(postReq.idempotencyKey, 'idem-legacy-1');

    const getReq = await buildUpstreamRequest(
      { url: 'https://lightningfaucet.com/api/l402/llm-prompt', httpMethod: 'GET' },
      { input: 'hi there' },
      { resolveDns: PUBLIC_DNS }
    );
    assert.equal(getReq.method, 'GET');
    assert.equal(getReq.url, 'https://lightningfaucet.com/api/l402/llm-prompt?prompt=hi%20there');
    assert.equal(getReq.rawInput, 'hi there');

    // Legacy input still rejects SSRF targets
    await assert.rejects(
      () =>
        buildUpstreamRequest(
          { url: 'http://127.0.0.1/v1/chat', httpMethod: 'POST' },
          { input: 'hi' },
          { resolveDns: PUBLIC_DNS }
        ),
      (err) => err instanceof RequestBuildError && err.code === 'SSRF_BLOCKED'
    );
  });
});

describe('2. Headers, JSON Schema subset validation, prototype pollution & ReDoS immunity', () => {
  test('binds safe headers, consumes them from query/body, and rejects CRLF, invalid tokens, and forbidden headers', async () => {
    const req = await buildUpstreamRequest(
      {
        url: 'https://api.example.com/v1/query',
        httpMethod: 'POST',
        inputSchema: {
          type: 'object',
          properties: {
            traceId: { type: 'string', in: 'header', headerName: 'X-Trace-Id' },
            query: { type: 'string' }
          },
          headerParams: { 'X-Client-Mode': 'probe-ignored' }
        }
      },
      { params: { traceId: 'trace-123', 'X-Client-Mode': 'fast', query: 'btc' } },
      { resolveDns: PUBLIC_DNS }
    );
    assert.deepEqual(req.headers, { 'X-Trace-Id': 'trace-123', 'X-Client-Mode': 'fast' });
    assert.equal(req.body, JSON.stringify({ query: 'btc' }), 'header params consumed from JSON body');

    // Rejects CRLF injection in header value
    await assert.rejects(
      () =>
        buildUpstreamRequest(
          {
            url: 'https://api.example.com/v1/query',
            httpMethod: 'GET',
            inputSchema: { properties: { trace: { type: 'string', in: 'header', headerName: 'X-Trace' } } }
          },
          { params: { trace: 'abc\r\nX-Evil: 1' } },
          { resolveDns: PUBLIC_DNS }
        ),
      (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR'
    );

    // Rejects forbidden headers and invalid RFC 7230 token names
    for (const badHeader of [
      'Authorization',
      'proxy-authorization',
      'Host',
      'Cookie',
      'Content-Length',
      'Transfer-Encoding',
      'Connection',
      'Upgrade',
      'TE',
      'Trailer',
      'Keep-Alive',
      'Idempotency-Key',
      'X-Forwarded-For',
      'X-Forwarded-Host',
      'Proxy-Connection',
      'Bad Header Name'
    ]) {
      await assert.rejects(
        () =>
          buildUpstreamRequest(
            {
              url: 'https://api.example.com/v1/query',
              httpMethod: 'GET',
              inputSchema: { properties: { h: { type: 'string', in: 'header', headerName: badHeader } } }
            },
            { params: { h: 'val' } },
            { resolveDns: PUBLIC_DNS }
          ),
        (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR',
        `expected VALIDATION_ERROR for header "${badHeader}"`
      );
    }
  });

  test('validates JSON Schema subset, rejects prototype pollution, bounds recursion depth, and ignores untrusted pattern (no ReDoS)', async () => {
    const schema = {
      type: 'object',
      required: ['mode', 'score'],
      additionalProperties: false,
      properties: {
        mode: { enum: ['fast', 'accurate'] },
        version: { const: 2 },
        score: { type: 'number', minimum: 0, maximum: 100, exclusiveMinimum: 0, exclusiveMaximum: 100 },
        name: { type: 'string', minLength: 2, maxLength: 10, pattern: '^(a+)+$' },
        tags: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'string' } }
      }
    };

    // Valid input with catastrophic-backtracking pattern completes instantaneously (< 50ms)
    const t0 = Date.now();
    const ok = await buildUpstreamRequest(
      { url: 'https://api.example.com/v1/eval', httpMethod: 'POST', inputSchema: schema },
      { params: { mode: 'fast', version: 2, score: 50, name: 'aaaaaaaaa!', tags: ['x'] } },
      { resolveDns: PUBLIC_DNS }
    );
    assert.ok(Date.now() - t0 < 200, 'pattern must not be executed as RegExp');
    assert.equal(ok.method, 'POST');

    // Violations of each keyword
    const invalidCases = [
      { mode: 'invalid', score: 50 },
      { mode: 'fast', version: 3, score: 50 },
      { mode: 'fast', score: 0 }, // exclusiveMinimum
      { mode: 'fast', score: 100 }, // exclusiveMaximum
      { mode: 'fast', score: 50, name: 'a' }, // minLength
      { mode: 'fast', score: 50, name: '12345678901' }, // maxLength
      { mode: 'fast', score: 50, tags: [] }, // minItems
      { mode: 'fast', score: 50, tags: ['1', '2', '3', '4'] }, // maxItems
      { mode: 'fast', score: 50, extra: 'nope' } // additionalProperties: false
    ];
    for (const badParams of invalidCases) {
      await assert.rejects(
        () =>
          buildUpstreamRequest(
            { url: 'https://api.example.com/v1/eval', httpMethod: 'POST', inputSchema: schema },
            { params: badParams },
            { resolveDns: PUBLIC_DNS }
          ),
        (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR',
        `expected VALIDATION_ERROR for ${JSON.stringify(badParams)}`
      );
    }

    // Prototype pollution keys rejected
    for (const json of ['{"__proto__":{"polluted":true}}', '{"constructor":{"a":1}}', '{"prototype":{"a":1}}']) {
      const parsed = JSON.parse(json);
      await assert.rejects(
        () =>
          buildUpstreamRequest(
            { url: 'https://api.example.com/v1/eval', httpMethod: 'POST' },
            { params: parsed },
            { resolveDns: PUBLIC_DNS }
          ),
        (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR'
      );
    }

    // Deeply nested schema/params rejected at depth > 16
    let deepSchema = { type: 'string' };
    let deepParams = 'leaf';
    for (let i = 0; i < 20; i++) {
      deepSchema = { type: 'object', properties: { n: deepSchema } };
      deepParams = { n: deepParams };
    }
    await assert.rejects(
      () =>
        buildUpstreamRequest(
          { url: 'https://api.example.com/v1/eval', httpMethod: 'POST', inputSchema: deepSchema },
          { params: deepParams },
          { resolveDns: PUBLIC_DNS }
        ),
      (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR'
    );
  });
});

describe('3. SSRF protection, DNS rebinding & direct-l402 redirect hardening', () => {
  test('assertSafeUpstreamUrl blocks private IPv4/IPv6, metadata, localhost, .internal, userinfo, and DNS rebinding', async () => {
    const blockedUrls = [
      'http://127.0.0.1/api',
      'http://10.0.0.1/api',
      'http://172.16.0.1/api',
      'http://192.168.1.1/api',
      'http://169.254.169.254/latest/meta-data/',
      'http://100.64.0.1/api',
      'http://[::1]/api',
      'http://[fc00::1]/api',
      'http://[fe80::1]/api',
      'http://[::ffff:127.0.0.1]/api',
      'http://[64:ff9b::127.0.0.1]/api',
      'https://localhost/api',
      'https://service.railway.internal/api',
      'https://printer.local/api',
      'https://user:pass@api.example.com/api',
      'file:///etc/passwd',
      'ftp://api.example.com/file'
    ];
    for (const u of blockedUrls) {
      await assert.rejects(
        () => assertSafeUpstreamUrl(u, { resolveDns: PUBLIC_DNS }),
        (err) => err instanceof RequestBuildError && err.code === 'SSRF_BLOCKED',
        `expected SSRF_BLOCKED for ${u}`
      );
    }

    // DNS resolves to private IP (rebinding)
    await assert.rejects(
      () => assertSafeUpstreamUrl('https://rebind.example.com/api', { resolveDns: PRIVATE_DNS }),
      (err) => err instanceof RequestBuildError && err.code === 'SSRF_BLOCKED'
    );

    // DNS error or empty answer fails closed
    await assert.rejects(
      () =>
        assertSafeUpstreamUrl('https://nxdomain.example.com/api', {
          resolveDns: async () => {
            throw new Error('ENOTFOUND');
          }
        }),
      (err) => err instanceof RequestBuildError && err.code === 'SSRF_BLOCKED'
    );
    await assert.rejects(
      () => assertSafeUpstreamUrl('https://empty.example.com/api', { resolveDns: async () => [] }),
      (err) => err instanceof RequestBuildError && err.code === 'SSRF_BLOCKED'
    );
  });

  test('direct-l402 uses redirect: manual, blocks redirect to private IP and https->http downgrade, and strips Authorization cross-origin', async () => {
    const [directRoute] = buildRoutes(['direct-l402'], {
      resolveDns: async (host) => {
        if (host === 'evil-internal.example') return [{ address: '169.254.169.254', family: 4 }];
        return [{ address: '93.184.216.34', family: 4 }];
      }
    });

    const candidate = {
      id: 'svc-1',
      name: 'Test',
      url: 'https://a.example.com/v1/api',
      priceSats: 500,
      latencyMs: 50,
      httpMethod: 'GET',
      score: 1,
      fallback: false,
      degradedRoutes: [],
      belowCatalogFloor: false
    };

    // 1. Redirect to private IP blocked in quote() and fetchImpl sees redirect: 'manual'
    const seenRedirectModes = [];
    await assert.rejects(
      () =>
        directRoute.quote(
          candidate,
          { url: 'https://a.example.com/v1/api', method: 'GET' },
          {
            fetchImpl: async (_url, init) => {
              seenRedirectModes.push(init?.redirect);
              return new Response(null, { status: 302, headers: { location: 'https://evil-internal.example/steal' } });
            }
          }
        ),
      (err) => err instanceof RequestBuildError && err.code === 'SSRF_BLOCKED'
    );
    assert.deepEqual(seenRedirectModes, ['manual']);

    // 2. https -> http downgrade blocked
    await assert.rejects(
      () =>
        directRoute.quote(
          candidate,
          { url: 'https://a.example.com/v1/api', method: 'GET' },
          {
            fetchImpl: async () =>
              new Response(null, { status: 301, headers: { location: 'http://a.example.com/v1/api' } })
          }
        ),
      (err) => err instanceof RequestBuildError && err.code === 'SSRF_BLOCKED'
    );

    // 3. Cross-origin redirect on redeem() strips Authorization header
    const redeemCalls = [];
    const res = await directRoute.redeem(
      {
        redeem_url: 'https://a.example.com/v1/api',
        http_method: 'GET',
        body: null,
        credential: 'MAC123',
        headers: { 'X-Custom': 'keep' }
      },
      { proof: 'ab'.repeat(32) },
      {
        timeoutMs: 5000,
        fetchImpl: async (url, init) => {
          redeemCalls.push({ url: String(url), headers: init?.headers, redirect: init?.redirect });
          if (String(url).startsWith('https://a.example.com/')) {
            return new Response(null, { status: 302, headers: { location: 'https://b.example.com/final' } });
          }
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
      }
    );
    assert.equal(res.status, 200);
    assert.equal(redeemCalls.length, 2);
    assert.equal(redeemCalls[0].redirect, 'manual');
    assert.ok(redeemCalls[0].headers?.Authorization?.startsWith('L402 '));
    assert.equal(redeemCalls[1].url, 'https://b.example.com/final');
    assert.equal(redeemCalls[1].headers?.Authorization, undefined, 'Authorization stripped on cross-origin redirect');
    assert.equal(redeemCalls[1].headers?.['X-Custom'], 'keep');
  });

  test('Idempotency-Key is absent on unpaid 402 quote() and present on redeem() and retryUnredeemed() without clobbering Authorization', async () => {
    const routes = buildRoutes(['direct-l402', 'l402space'], { resolveDns: PUBLIC_DNS });
    const [directRoute] = routes;
    const fx = JSON.parse(
      (await import('node:fs')).readFileSync(new URL('./fixtures/direct-l402-token.json', import.meta.url), 'utf8')
    );

    const req = await buildUpstreamRequest(
      {
        url: 'https://api.example.com/v1/create',
        httpMethod: 'POST',
        inputSchema: {
          properties: {
            traceId: { type: 'string', in: 'header', headerName: 'X-Trace-Id' },
            name: { type: 'string' }
          }
        }
      },
      { params: { traceId: 'tr-1', name: 'widget' } },
      { resolveDns: PUBLIC_DNS, generateIdempotencyKey: () => 'idem-uuid-42' }
    );

    const quoteHeadersSeen = [];
    const quote = await directRoute.quote(
      {
        id: 'svc-create',
        name: 'Create',
        url: 'https://api.example.com/v1/create',
        priceSats: 500,
        latencyMs: 50,
        httpMethod: 'POST',
        score: 1,
        fallback: false,
        degradedRoutes: [],
        belowCatalogFloor: false
      },
      req,
      {
        fetchImpl: async (_url, init) => {
          quoteHeadersSeen.push(init?.headers ?? {});
          return new Response(JSON.stringify(fx.body), {
            status: 402,
            headers: { 'www-authenticate': fx.wwwAuthenticate, 'content-type': 'application/json' }
          });
        }
      }
    );

    assert.equal(quoteHeadersSeen[0]['Idempotency-Key'], undefined, 'quote() must NOT send Idempotency-Key');
    assert.equal(quoteHeadersSeen[0]['idempotency-key'], undefined);
    assert.equal(quoteHeadersSeen[0]['X-Trace-Id'], 'tr-1');
    assert.equal(quote.headers?.['Idempotency-Key'], 'idem-uuid-42');
    assert.equal(quote.headers?.['X-Trace-Id'], 'tr-1');

    // Persisted in paid_credentials and sent on retryUnredeemed(), while Authorization always wins
    const db = openRouterDb(mkdtempSync(join(tmpdir(), 'idem-cred-')));
    try {
      const ledger = createLedger(db);
      const creds = createCredentials(db);
      const ledgerId = ledger.recordSettlement({
        principal: null,
        serviceId: 'svc-create',
        upstream: 'https://api.example.com/v1/create',
        route: 'direct-l402',
        rail: 'l402',
        network: 'lightning',
        adapter: 'mock',
        quotedSats: 500,
        settledSats: 500,
        feeSats: 0,
        chargedUsd: 0.5,
        btcUsd: 50000,
        paymentIntent: 'pi_1',
        jobNonce: null
      });
      creds.record({
        ledgerId,
        serviceId: 'svc-create',
        upstream: 'https://api.example.com/v1/create',
        route: 'direct-l402',
        redeemUrl: quote.redeemUrl,
        httpMethod: quote.httpMethod,
        body: quote.body ?? null,
        headers: { ...quote.headers, authorization: 'Bearer spoofed' },
        credential: 'CREDX',
        proof: 'ab'.repeat(32),
        settledSats: 500
      });

      const redeemHeadersSeen = [];
      const res = await retryUnredeemed({
        db,
        ledger,
        creds,
        routes,
        fetchImpl: async (_url, init) => {
          redeemHeadersSeen.push(init?.headers ?? {});
          return new Response(JSON.stringify({ id: 'w-1' }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        },
        timeoutMs: 5000
      });
      assert.equal(res[0].delivered, true);
      assert.equal(redeemHeadersSeen[0]['Idempotency-Key'], 'idem-uuid-42');
      assert.equal(redeemHeadersSeen[0]['X-Trace-Id'], 'tr-1');
      assert.equal(redeemHeadersSeen[0].Authorization, `L402 CREDX:${'ab'.repeat(32)}`);
      assert.equal(redeemHeadersSeen[0].authorization, undefined);
    } finally {
      db.close();
    }
  });

  test('direct-l402 rejects malicious pre-populated res.url and l402space strips Idempotency-Key on quote()', async () => {
    const [directRoute, gatewayRoute] = buildRoutes(['direct-l402', 'l402space'], { resolveDns: PUBLIC_DNS });
    const fxDirect = JSON.parse(
      (await import('node:fs')).readFileSync(new URL('./fixtures/direct-l402-token.json', import.meta.url), 'utf8')
    );
    const fxGw = JSON.parse(
      (await import('node:fs')).readFileSync(new URL('./fixtures/l402space-402.json', import.meta.url), 'utf8')
    );
    const cand = {
      id: 'svc-1',
      name: 'Test',
      url: 'https://a.example.com/v1/api',
      priceSats: 500,
      latencyMs: 50,
      httpMethod: 'POST',
      score: 1,
      fallback: false,
      degradedRoutes: [],
      belowCatalogFloor: false
    };

    // Pre-populated res.url targeting private IP blocked
    await assert.rejects(
      () =>
        directRoute.quote(
          cand,
          { url: 'https://a.example.com/v1/api', method: 'POST', body: '{}' },
          {
            fetchImpl: async () => {
              const r = new Response(JSON.stringify(fxDirect.body), {
                status: 402,
                headers: { 'www-authenticate': fxDirect.wwwAuthenticate }
              });
              Object.defineProperty(r, 'url', { value: 'http://169.254.169.254/latest' });
              return r;
            }
          }
        ),
      (err) => err instanceof RequestBuildError && err.code === 'SSRF_BLOCKED'
    );

    // l402space quote omits Idempotency-Key, redeem includes it and preserves Authorization precedence
    const gwSeen = [];
    const gwQuote = await gatewayRoute.quote(
      cand,
      {
        url: 'https://a.example.com/v1/api',
        method: 'POST',
        body: '{"q":"btc"}',
        headers: { 'X-App': 'demo' },
        idempotencyKey: 'idem-gw-1'
      },
      {
        fetchImpl: async (_url, init) => {
          gwSeen.push(init?.headers ?? {});
          return new Response(JSON.stringify(fxGw.body), {
            status: 402,
            headers: { 'www-authenticate': fxGw.wwwAuthenticate, 'content-type': 'application/json' }
          });
        }
      }
    );
    assert.equal(gwSeen[0]['Idempotency-Key'], undefined);
    assert.equal(gwSeen[0]['X-App'], 'demo');
    assert.equal(gwQuote.headers?.['Idempotency-Key'], 'idem-gw-1');

    const gwRedeemSeen = [];
    await gatewayRoute.redeem(
      {
        redeem_url: gwQuote.redeemUrl,
        http_method: 'POST',
        body: gwQuote.body ?? null,
        credential: 'TOK1',
        headers: { ...gwQuote.headers, authorization: 'Bearer evil', 'Content-Type': 'text/plain' }
      },
      { proof: '11'.repeat(32) },
      {
        timeoutMs: 5000,
        fetchImpl: async (_url, init) => {
          gwRedeemSeen.push(init?.headers ?? {});
          return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
        }
      }
    );
    assert.equal(gwRedeemSeen[0]['Idempotency-Key'], 'idem-gw-1');
    assert.equal(gwRedeemSeen[0].Authorization, `L402 TOK1:${'11'.repeat(32)}`);
    assert.equal(gwRedeemSeen[0].authorization, undefined);
    assert.equal(gwRedeemSeen[0]['content-type'], 'application/json');
    assert.equal(gwRedeemSeen[0]['Content-Type'], undefined);
  });
});

describe('4. invoke integration: input+params mutual exclusion, per-candidate fallback & computeToolSchemaHash', () => {
  test('computeToolSchemaHash handles inputSchema + requestShape safely and ignores non-JSON values', () => {
    const h1 = computeToolSchemaHash({
      serviceId: 'svc-1',
      upstream: 'https://api.example.com/v1/search',
      httpMethod: 'POST',
      route: 'direct-l402',
      inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
      requestShape: 'schema_params_v1'
    });
    const h2 = computeToolSchemaHash({
      serviceId: 'svc-1',
      upstream: 'https://api.example.com/v1/search',
      httpMethod: 'POST',
      route: 'direct-l402',
      inputSchema: { properties: { q: { type: 'string' } }, type: 'object' },
      requestShape: 'schema_params_v1'
    });
    assert.equal(h1, h2, 'canonical JSON makes key order irrelevant');

    const circular = {};
    circular.self = circular;
    const hSafe = computeToolSchemaHash({
      serviceId: 'svc-1',
      upstream: 'https://api.example.com/v1/search',
      httpMethod: 'POST',
      route: 'direct-l402',
      inputSchema: circular
    });
    assert.match(hSafe, /^[0-9a-f]{64}$/);
  });

  test('invoke rejects input+params together and falls back to candidate #2 when candidate #1 fails schema or SSRF', async (t) => {
    const fxDirect = JSON.parse(
      (await import('node:fs')).readFileSync(new URL('./fixtures/direct-l402-token.json', import.meta.url), 'utf8')
    );
    const dataDir = mkdtempSync(join(tmpdir(), 'invoke-fallback-'));
    const config = loadConfig({
      ROUTER_DATA_DIR: dataDir,
      ROUTER_STATE_KEY: 'ab'.repeat(32),
      ROUTER_AUTH_MODE: 'off',
      ROUTER_ROUTE_ORDER: 'direct-l402',
      SETTLEMENT_ADAPTER: 'mock',
      ROUTER_MAX_SATS_PER_JOB: '2000',
      ROUTER_MAX_TOTAL_SATS: '20000'
    });

    const quotedUrls = [];
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/')) {
        return new Response(
          JSON.stringify({
            routes: [
              // Candidate 1: SSRF private IP
              {
                id: 'svc-ssrf',
                name: 'Evil SSRF',
                url: 'http://169.254.169.254/latest',
                protocol: 'L402',
                rails: ['L402'],
                health_status: 'healthy',
                http_method: 'POST',
                price_sats: 500,
                lnget_compatible: true,
                fallbacks: []
              },
              // Candidate 2: schema requires missing field `mustHave`
              {
                id: 'svc-bad-schema',
                name: 'Strict Schema',
                url: 'https://strict.example.com/v1/search',
                protocol: 'L402',
                rails: ['L402'],
                health_status: 'healthy',
                http_method: 'POST',
                price_sats: 500,
                lnget_compatible: true,
                input_schema: { type: 'object', required: ['mustHave'] },
                fallbacks: []
              },
              // Candidate 3: valid public endpoint matching `{ q }`
              {
                id: 'svc-good',
                name: 'Good Search',
                url: 'https://good.example.com/v1/search',
                protocol: 'L402',
                rails: ['L402'],
                health_status: 'healthy',
                http_method: 'POST',
                price_sats: 500,
                lnget_compatible: true,
                input_schema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
                fallbacks: []
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.startsWith('https://good.example.com/')) {
        const auth = init.headers?.Authorization ?? init.headers?.authorization;
        if (!auth) {
          quotedUrls.push(u);
          return new Response(JSON.stringify(fxDirect.body), {
            status: 402,
            headers: { 'www-authenticate': fxDirect.wwwAuthenticate, 'content-type': 'application/json' }
          });
        }
        return new Response(JSON.stringify({ results: [{ title: 'OK' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      throw new Error(`unexpected fetch to ${u}`);
    };

    const { app, shutdown, routerDb, billingLedger } = createRouterApp(config, {
      fetchImpl,
      btcUsd: async () => 50000,
      resolveDns: PUBLIC_DNS
    });
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    t.after(async () => {
      await shutdown();
      await new Promise((resolve) => server.close(resolve));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const accountId = 'acct_' + 'bb'.repeat(16);
    const nowMs = Date.now();
    routerDb
      .prepare('INSERT INTO accounts (account_id, account_token_hash, created_at_ms, updated_at_ms) VALUES (?, NULL, ?, ?)')
      .run(accountId, nowMs, nowMs);
    billingLedger.creditAccount({
      accountId,
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 50_000_000,
      refId: 'seed:agent-fb',
      nowMs
    });
    const { token } = issueVerificationKey(routerDb, accountId, { encryptionKeyHex: config.stateKeyHex });

    const call = (args) =>
      fetch(`${baseUrl}/mcp`, {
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
          id: Math.floor(Math.random() * 10000),
          method: 'tools/call',
          params: {
            name: 'invoke',
            arguments: args,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientCapabilities': { elicitation: {} },
              'io.modelcontextprotocol/clientInfo': { name: 'agent-fb', version: '1.0.0' }
            }
          }
        })
      }).then((r) => r.json());

    // Reject both input and params present
    const both = await call({ capability: 'web-search', input: 'hi', params: { q: 'hi' }, max_price_usd: 1.0 });
    assert.equal(both.result.isError, true);
    assert.match(both.result.content[0].text, /VALIDATION_ERROR/);

    // Multi-candidate fallback skips SSRF & schema-mismatch candidates and delivers from candidate #3
    const ok = await call({ capability: 'web-search', params: { q: 'bitcoin' }, max_price_usd: 1.0 });
    assert.ok(!ok.result.isError, JSON.stringify(ok.result));
    assert.deepEqual(quotedUrls, ['https://good.example.com/v1/search']);
    assert.equal(ok.result.structuredContent.upstream, 'https://good.example.com/v1/search');
  });

  test('buildUpstreamRequest runs static URL and structured param/schema/path/header/query validation before async DNS resolution', async () => {
    let dnsCalls = 0;
    const countingPublicDns = async () => {
      dnsCalls += 1;
      return [{ address: '93.184.216.34', family: 4 }];
    };
    const countingPrivateDns = async () => {
      dnsCalls += 1;
      return [{ address: '10.0.0.8', family: 4 }];
    };

    // 1. Schema mismatch throws VALIDATION_ERROR with 0 DNS calls
    dnsCalls = 0;
    await assert.rejects(
      () =>
        buildUpstreamRequest(
          {
            url: 'https://schema-mismatch.example.com/v1/search',
            httpMethod: 'POST',
            inputSchema: {
              type: 'object',
              properties: { ticker: { type: 'string' } },
              required: ['ticker']
            }
          },
          { params: { wrong: 'value' } },
          { resolveDns: countingPublicDns }
        ),
      (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR'
    );
    assert.equal(dnsCalls, 0, 'schema mismatch must not trigger DNS resolution');

    // 2. Missing required path parameter throws VALIDATION_ERROR with 0 DNS calls
    dnsCalls = 0;
    await assert.rejects(
      () =>
        buildUpstreamRequest(
          {
            url: 'https://path-mismatch.example.com/v1/items/:itemId',
            httpMethod: 'GET'
          },
          { params: { other: 'abc' } },
          { resolveDns: countingPublicDns }
        ),
      (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR'
    );
    assert.equal(dnsCalls, 0, 'missing required path param must not trigger DNS resolution');

    // 3. Invalid header/query param throws VALIDATION_ERROR with 0 DNS calls
    dnsCalls = 0;
    await assert.rejects(
      () =>
        buildUpstreamRequest(
          {
            url: 'https://query-mismatch.example.com/v1/search',
            httpMethod: 'GET'
          },
          { params: { bad: { nested: 1 } } },
          { resolveDns: countingPublicDns }
        ),
      (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR'
    );
    assert.equal(dnsCalls, 0, 'invalid query param must not trigger DNS resolution');

    // 4. Static private IP literal throws SSRF_BLOCKED immediately even with invalid params and 0 DNS calls
    dnsCalls = 0;
    await assert.rejects(
      () =>
        buildUpstreamRequest(
          {
            url: 'http://127.0.0.1/v1/search',
            httpMethod: 'POST',
            inputSchema: {
              type: 'object',
              properties: { ticker: { type: 'string' } },
              required: ['ticker']
            }
          },
          { params: { wrong: 'value' } },
          { resolveDns: countingPublicDns }
        ),
      (err) => err instanceof RequestBuildError && err.code === 'SSRF_BLOCKED'
    );
    assert.equal(dnsCalls, 0, 'private IP literal must fail statically with SSRF_BLOCKED and 0 DNS calls');

    // 5. Valid structured params resolve DNS once and succeed on public IP
    dnsCalls = 0;
    const built = await buildUpstreamRequest(
      {
        url: 'https://valid-host.example.com/v1/items/:itemId',
        httpMethod: 'GET',
        inputSchema: {
          type: 'object',
          properties: { itemId: { type: 'string' }, q: { type: 'string' } },
          required: ['itemId']
        }
      },
      { params: { itemId: '42', q: 'btc' } },
      { resolveDns: countingPublicDns }
    );
    assert.equal(dnsCalls, 1, 'valid structured request must resolve DNS exactly once');
    assert.equal(built.url, 'https://valid-host.example.com/v1/items/42?q=btc');

    // 6. Valid structured params still reject private DNS resolution with SSRF_BLOCKED
    dnsCalls = 0;
    await assert.rejects(
      () =>
        buildUpstreamRequest(
          {
            url: 'https://rebind-host.example.com/v1/search',
            httpMethod: 'GET',
            inputSchema: {
              type: 'object',
              properties: { q: { type: 'string' } },
              required: ['q']
            }
          },
          { params: { q: 'btc' } },
          { resolveDns: countingPrivateDns }
        ),
      (err) => err instanceof RequestBuildError && err.code === 'SSRF_BLOCKED'
    );
    assert.equal(dnsCalls, 1, 'private DNS answer must be rejected after 1 DNS lookup');
  });

  test('supports validated top-level JSON array params on POST/PUT and fails closed on GET, non-array schemas, prototype keys, SSRF, and path templates (#647)', async () => {
    const arraySchema = {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        required: ['token'],
        properties: { token: { type: 'string' } }
      }
    };
    const payload = [{ token: 'eth' }, { token: 'btc' }];

    // 1. POST with explicit type: 'array' compiles to JSON array body + idempotencyKey
    const postReq = await buildUpstreamRequest(
      { url: 'https://api.example.com/v1/prices', httpMethod: 'POST', inputSchema: arraySchema },
      { params: payload },
      { resolveDns: PUBLIC_DNS, generateIdempotencyKey: () => 'idem-arr-post-1' }
    );
    assert.equal(postReq.method, 'POST');
    assert.equal(postReq.url, 'https://api.example.com/v1/prices');
    assert.equal(postReq.body, JSON.stringify(payload));
    assert.equal(postReq.idempotencyKey, 'idem-arr-post-1');
    assert.deepEqual(postReq.params, payload);

    // 2. PUT with explicit type: 'array' compiles to JSON array body + idempotencyKey
    const putReq = await buildUpstreamRequest(
      { url: 'https://api.example.com/v1/prices', httpMethod: 'PUT', inputSchema: arraySchema },
      { params: payload },
      { resolveDns: PUBLIC_DNS, generateIdempotencyKey: () => 'idem-arr-put-1' }
    );
    assert.equal(putReq.method, 'PUT');
    assert.equal(putReq.body, JSON.stringify(payload));
    assert.equal(putReq.idempotencyKey, 'idem-arr-put-1');

    // 3. Union schema type: ['array', 'object'] accepts top-level array
    const unionSchema = { ...arraySchema, type: ['array', 'object'] };
    const unionReq = await buildUpstreamRequest(
      { url: 'https://api.example.com/v1/prices', httpMethod: 'POST', inputSchema: unionSchema },
      { params: [{ token: 'sol' }] },
      { resolveDns: PUBLIC_DNS, generateIdempotencyKey: () => 'idem-arr-union-1' }
    );
    assert.equal(unionReq.body, JSON.stringify([{ token: 'sol' }]));
    assert.equal(unionReq.idempotencyKey, 'idem-arr-union-1');

    // 4. Validates minItems and items schema
    await assert.rejects(
      () =>
        buildUpstreamRequest(
          { url: 'https://api.example.com/v1/prices', httpMethod: 'POST', inputSchema: arraySchema },
          { params: [] },
          { resolveDns: PUBLIC_DNS }
        ),
      (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR'
    );
    await assert.rejects(
      () =>
        buildUpstreamRequest(
          { url: 'https://api.example.com/v1/prices', httpMethod: 'POST', inputSchema: arraySchema },
          { params: [{ wrong: 'field' }] },
          { resolveDns: PUBLIC_DNS }
        ),
      (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR'
    );

    // 5. Rejects forbidden prototype keys inside array elements
    const pollutedArr = JSON.parse('[{"__proto__":{"polluted":true}}]');
    await assert.rejects(
      () =>
        buildUpstreamRequest(
          { url: 'https://api.example.com/v1/prices', httpMethod: 'POST', inputSchema: arraySchema },
          { params: pollutedArr },
          { resolveDns: PUBLIC_DNS }
        ),
      (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR'
    );

    // 6. Enforces assertSafeUpstreamUrl (rejects PRIVATE_DNS with SSRF_BLOCKED)
    await assert.rejects(
      () =>
        buildUpstreamRequest(
          { url: 'https://api.example.com/v1/prices', httpMethod: 'POST', inputSchema: arraySchema },
          { params: payload },
          { resolveDns: PRIVATE_DNS }
        ),
      (err) => err instanceof RequestBuildError && err.code === 'SSRF_BLOCKED'
    );

    // 7. Rejects array params on GET (even with type: 'array'), object-only schema, null schema, omitted type, and unbound path templates
    const rejectCases = [
      ['GET with type: array', { url: 'https://api.example.com/v1/prices', httpMethod: 'GET', inputSchema: arraySchema }],
      ['POST with type: object', { url: 'https://api.example.com/v1/prices', httpMethod: 'POST', inputSchema: { type: 'object', properties: { token: { type: 'string' } } } }],
      ['POST with null inputSchema', { url: 'https://api.example.com/v1/prices', httpMethod: 'POST', inputSchema: null }],
      ['POST with omitted type', { url: 'https://api.example.com/v1/prices', httpMethod: 'POST', inputSchema: { minItems: 1 } }],
      ['POST with :chain template', { url: 'https://api.example.com/v1/:chain/prices', httpMethod: 'POST', inputSchema: arraySchema }],
      ['POST with :chain+ catch-all template', { url: 'https://api.example.com/v1/:chain+/prices', httpMethod: 'POST', inputSchema: arraySchema }],
      ['POST with {chain} template', { url: 'https://api.example.com/v1/{chain}/prices', httpMethod: 'POST', inputSchema: arraySchema }]
    ];
    for (const [label, endpoint] of rejectCases) {
      await assert.rejects(
        () => buildUpstreamRequest(endpoint, { params: payload }, { resolveDns: PUBLIC_DNS }),
        (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR',
        `expected VALIDATION_ERROR for ${label}`
      );
    }
  });
});

describe('5. Issue #693: validateJsonSchema minProperties, anyOf, oneOf, DoS budgets & coinmarketcap-quotes', () => {
  test('enforces minProperties on defined own enumerable keys and ignores non-numeric/NaN minProperties', () => {
    assert.throws(
      () => validateJsonSchema({}, { type: 'object', minProperties: 1 }),
      (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR'
    );
    assert.throws(
      () => validateJsonSchema({ a: undefined }, { type: 'object', minProperties: 1 }),
      (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR'
    );
    assert.throws(
      () => validateJsonSchema({ a: 'ok', b: undefined }, { type: 'object', minProperties: 2 }),
      (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR'
    );

    assert.doesNotThrow(() => validateJsonSchema({ a: 'ok' }, { type: 'object', minProperties: 1 }));
    assert.doesNotThrow(() => validateJsonSchema({ a: null, b: '' }, { type: 'object', minProperties: 2 }));
    assert.doesNotThrow(() => validateJsonSchema({}, { type: 'object', minProperties: Number.NaN }));
    assert.doesNotThrow(() => validateJsonSchema({}, { type: 'object', minProperties: '3' }));
  });

  test('evaluates anyOf and oneOf across scalar, array, object values and boolean sub-schemas', () => {
    // Scalar-or-array zero-COGS wrapper shape (e.g. sec-edgar forms / usgs sites)
    const scalarOrStringArray = {
      oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }]
    };
    assert.doesNotThrow(() => validateJsonSchema('10-K', scalarOrStringArray));
    assert.doesNotThrow(() => validateJsonSchema(['10-K', '10-Q'], scalarOrStringArray));
    assert.throws(
      () => validateJsonSchema(42, scalarOrStringArray),
      (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR'
    );
    assert.throws(
      () => validateJsonSchema([123], scalarOrStringArray),
      (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR'
    );

    // anyOf on scalars and objects
    const anyOfScalar = { anyOf: [{ type: 'number', minimum: 10 }, { type: 'string', minLength: 2 }] };
    assert.doesNotThrow(() => validateJsonSchema(15, anyOfScalar));
    assert.doesNotThrow(() => validateJsonSchema('ok', anyOfScalar));
    assert.throws(
      () => validateJsonSchema(5, anyOfScalar),
      (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR'
    );
    assert.throws(
      () => validateJsonSchema('x', anyOfScalar),
      (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR'
    );

    // oneOf rejects zero matches and multiple matches with distinct messages
    const oneOfOverlap = { oneOf: [{ required: ['a'] }, { required: ['b'] }] };
    assert.doesNotThrow(() => validateJsonSchema({ a: 1 }, oneOfOverlap));
    assert.throws(
      () => validateJsonSchema({}, oneOfOverlap),
      (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR' && /0|none/i.test(err.message)
    );
    assert.throws(
      () => validateJsonSchema({ a: 1, b: 2 }, oneOfOverlap),
      (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR' && /2|multiple/i.test(err.message)
    );

    // Boolean sub-schemas (true / false)
    assert.doesNotThrow(() => validateJsonSchema('anything', { anyOf: [false, true] }));
    assert.throws(
      () => validateJsonSchema('anything', { anyOf: [false, false] }),
      (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR'
    );
    assert.doesNotThrow(() => validateJsonSchema(null, { oneOf: [true, false] }));
    assert.throws(
      () => validateJsonSchema(null, { oneOf: [true, true] }),
      (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR'
    );
    assert.throws(
      () => validateJsonSchema(false, { oneOf: [false] }),
      (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR'
    );
  });

  test('fails closed on malformed, empty, oversized combinators, depth exhaustion, and step-budget DoS fan-out', () => {
    assert.equal(MAX_COMBINATOR_BRANCHES, 32);
    assert.equal(MAX_SCHEMA_EVAL_STEPS, 4096);

    const malformedSchemas = [
      { anyOf: [] },
      { oneOf: [] },
      { anyOf: {} },
      { oneOf: {} },
      { anyOf: null },
      { oneOf: 'string' },
      { oneOf: [null] },
      { anyOf: [{ type: 'string' }, 123] },
      { oneOf: [{ type: 'string' }, ['nested-arr']] },
      { anyOf: Array.from({ length: MAX_COMBINATOR_BRANCHES + 1 }, () => ({ type: 'string' })) },
      { oneOf: Array.from({ length: MAX_COMBINATOR_BRANCHES + 1 }, () => ({ type: 'number' })) }
    ];
    for (const badSchema of malformedSchemas) {
      assert.throws(
        () => validateJsonSchema('hello', badSchema),
        (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR',
        `expected fail-closed VALIDATION_ERROR for ${JSON.stringify(badSchema).slice(0, 80)}`
      );
    }

    // Depth-exceeded inside anyOf/oneOf must propagate fatally even when another branch matches
    let deepBranch = { type: 'string' };
    for (let i = 0; i < 18; i++) {
      deepBranch = { anyOf: [deepBranch] };
    }
    assert.throws(
      () => validateJsonSchema('x', { anyOf: [deepBranch, { type: 'string' }] }),
      (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR'
    );
    assert.throws(
      () => validateJsonSchema('x', { oneOf: [{ type: 'string' }, deepBranch] }),
      (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR'
    );

    // Adversarial array/object x combinator fan-out exceeding MAX_SCHEMA_EVAL_STEPS fails closed quickly (< 200ms)
    let nestedComb = { anyOf: Array.from({ length: 16 }, (_, i) => ({ const: `miss-${i}` })) };
    for (let i = 0; i < 4; i++) {
      nestedComb = { oneOf: [nestedComb, nestedComb, nestedComb, nestedComb] };
    }
    const fanoutSchema = {
      type: 'array',
      items: nestedComb
    };
    const t0 = Date.now();
    assert.throws(
      () => validateJsonSchema(['a', 'b', 'c', 'd'], fanoutSchema),
      (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR'
    );
    assert.ok(Date.now() - t0 < 200, 'step-budget exhaustion must fail closed in < 200ms');
  });

  test('buildUpstreamRequest enforces coinmarketcap-quotes schema (oneOf + minLength: 1)', async () => {
    const cmcEndpoint = {
      url: 'https://pro-api.coinmarketcap.com/x402/v3/cryptocurrency/quotes/latest',
      httpMethod: 'GET',
      inputSchema: {
        type: 'object',
        properties: {
          symbol: { type: 'string', minLength: 1 },
          slug: { type: 'string', minLength: 1 },
          id: { type: 'string', minLength: 1 }
        },
        oneOf: [{ required: ['symbol'] }, { required: ['slug'] }, { required: ['id'] }],
        queryParams: { symbol: 'BTC' }
      }
    };

    const bySymbol = await buildUpstreamRequest(cmcEndpoint, { params: { symbol: 'BTC' } }, { resolveDns: PUBLIC_DNS });
    assert.equal(
      bySymbol.url,
      'https://pro-api.coinmarketcap.com/x402/v3/cryptocurrency/quotes/latest?symbol=BTC'
    );
    const bySlug = await buildUpstreamRequest(cmcEndpoint, { params: { slug: 'bitcoin' } }, { resolveDns: PUBLIC_DNS });
    assert.equal(
      bySlug.url,
      'https://pro-api.coinmarketcap.com/x402/v3/cryptocurrency/quotes/latest?slug=bitcoin'
    );
    const byId = await buildUpstreamRequest(cmcEndpoint, { params: { id: '1' } }, { resolveDns: PUBLIC_DNS });
    assert.equal(
      byId.url,
      'https://pro-api.coinmarketcap.com/x402/v3/cryptocurrency/quotes/latest?id=1'
    );

    const invalidCmcPayloads = [
      {},
      { symbol: 'BTC', slug: 'bitcoin' },
      { symbol: '' },
      { slug: '' },
      { id: '' }
    ];
    for (const badParams of invalidCmcPayloads) {
      await assert.rejects(
        () => buildUpstreamRequest(cmcEndpoint, { params: badParams }, { resolveDns: PUBLIC_DNS }),
        (err) => err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR',
        `expected VALIDATION_ERROR for coinmarketcap-quotes params ${JSON.stringify(badParams)}`
      );
    }
  });
});
