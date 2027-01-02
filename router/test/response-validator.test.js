import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_RESPONSE_MAX_BYTES,
  parseNumericStatusErrorCode,
  validateResponseBody,
  readAndValidateResponse
} from '../dist/response-validator.js';
import { openRouterDb } from '../dist/db.js';
import { loadConfig } from '../dist/config.js';
import { createLedger } from '../dist/ledger.js';
import { createCredentials, retryUnredeemed } from '../dist/credentials.js';
import { buildRoutes } from '../dist/routes/index.js';
import { createRouterApp } from '../dist/index.js';
import { issueVerificationKey } from '../dist/auth.js';
import { fakeBilling } from './helpers/invoke-harness.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fxDirect = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'direct-l402-token.json'), 'utf8'));
const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];

describe('1. readAndValidateResponse: size caps, media types, empty/HTML/JSON checks', () => {
  test('DEFAULT_RESPONSE_MAX_BYTES is 2 MiB and rejects upfront Content-Length and streaming chunk overflow', async () => {
    assert.equal(DEFAULT_RESPONSE_MAX_BYTES, 2 * 1024 * 1024);

    // Upfront Content-Length overflow
    const bigHeaderRes = new Response('small', {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'content-length': String(DEFAULT_RESPONSE_MAX_BYTES + 1)
      }
    });
    const r1 = await readAndValidateResponse(bigHeaderRes);
    assert.equal(r1.ok, false);
    assert.equal(r1.code, 'response_too_large');
    assert.equal(r1.isClientInputError, false);

    // Streaming chunk overflow (no Content-Length header)
    let cancelled = false;
    const chunk = new Uint8Array(64 * 1024).fill(65);
    let sent = 0;
    const stream = new ReadableStream({
      pull(controller) {
        if (sent >= 10) {
          controller.close();
          return;
        }
        sent += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      }
    });
    const streamRes = new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/plain' }
    });
    const r2 = await readAndValidateResponse(streamRes, { maxBytes: 128 * 1024 });
    assert.equal(r2.ok, false);
    assert.equal(r2.code, 'response_too_large');
    assert.equal(cancelled, true, 'oversized stream must be cancelled');
  });

  test('rejects binary/media Content-Types before reading body', async () => {
    for (const ct of [
      'image/png',
      'image/jpeg; charset=binary',
      'audio/mpeg',
      'video/mp4',
      'application/octet-stream',
      'application/pdf',
      'application/zip',
      'application/gzip',
      'font/woff2'
    ]) {
      const res = new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'content-type': ct }
      });
      const r = await readAndValidateResponse(res);
      assert.equal(r.ok, false, `expected reject for ${ct}`);
      assert.equal(r.code, 'unsupported_media_type');
    }
  });

  test('rejects empty/whitespace bodies, HTML error pages, and invalid JSON', async () => {
    for (const empty of ['', '   \n\t  ']) {
      const r = await readAndValidateResponse(new Response(empty, { status: 200, headers: { 'content-type': 'application/json' } }));
      assert.equal(r.ok, false);
      assert.equal(r.code, 'upstream_empty_response');
    }

    const htmlRes = new Response('<!DOCTYPE html><html><body>502 Bad Gateway</body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' }
    });
    const rHtml = await readAndValidateResponse(htmlRes);
    assert.equal(rHtml.ok, false);
    assert.equal(rHtml.code, 'upstream_html_error_page');

    const badJson = new Response('{not-valid-json', {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
    const rBadJson = await readAndValidateResponse(badJson);
    assert.equal(rBadJson.ok, false);
    assert.equal(rBadJson.code, 'upstream_invalid_json');
  });
});

describe('2. validateResponseBody: HTTP 200 soft-errors vs valid responses & client input classification', () => {
  test('detects unambiguous HTTP 200 soft-error JSON shapes (including JSON sent under text/plain)', () => {
    const softErrors = [
      { body: JSON.stringify({ error: 'Upstream quota exceeded' }), ct: 'application/json', clientErr: false },
      { body: JSON.stringify({ error: { code: 500, message: 'Internal failure' } }), ct: 'application/json', clientErr: false },
      { body: JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'Server error' } }), ct: 'application/json', clientErr: false },
      { body: JSON.stringify({ data: null, errors: [{ message: 'Unauthorized' }] }), ct: 'application/json', clientErr: false },
      { body: JSON.stringify({ ok: false, message: 'Service degraded' }), ct: 'application/json', clientErr: false },
      { body: JSON.stringify({ success: false, detail: 'Backend failed' }), ct: 'application/json', clientErr: false },
      { body: JSON.stringify({ error: 'Something went wrong' }), ct: 'text/plain', clientErr: false },
      // Client input errors -> isClientInputError: true
      { body: JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'Invalid params' } }), ct: 'application/json', clientErr: true },
      { body: JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32600, message: 'Invalid Request' } }), ct: 'application/json', clientErr: true },
      { body: JSON.stringify({ error: { code: 'invalid_params', message: 'q is required' } }), ct: 'application/json', clientErr: true },
      { body: JSON.stringify({ ok: false, error: 'validation_error' }), ct: 'application/json', clientErr: true },
      { body: JSON.stringify({ success: false, code: 'missing_required_param', message: 'missing ticker' }), ct: 'application/json', clientErr: true },
      // All-error statuses envelopes (e.g. Exa /contents crawl failure) -> isClientInputError: false
      {
        body: JSON.stringify({
          results: [],
          statuses: [{ id: 'https://example.com', status: 'error', error: { tag: 'CRAWL_NOT_FOUND', httpStatusCode: 404 } }]
        }),
        ct: 'application/json',
        clientErr: false
      },
      {
        body: JSON.stringify({
          results: [],
          statuses: [{ id: 'https://example.com', status: 'FAILED' }]
        }),
        ct: 'application/json',
        clientErr: false
      }
    ];

    for (const tc of softErrors) {
      const res = validateResponseBody(tc.body, { contentType: tc.ct });
      assert.equal(res.ok, false, `expected soft-error rejection for ${tc.body}`);
      assert.equal(res.code, 'upstream_soft_error');
      assert.equal(res.isClientInputError, tc.clientErr, `clientErr mismatch for ${tc.body}`);
    }
  });

  test('preserves valid responses without false positives', () => {
    const validCases = [
      { body: JSON.stringify({ error: null, status: 'ok' }), ct: 'application/json' },
      { body: JSON.stringify({ error: false, value: 42 }), ct: 'application/json' },
      { body: JSON.stringify({ error: '', items: [] }), ct: 'application/json' },
      { body: JSON.stringify({ errors: [], status: 'healthy' }), ct: 'application/json' },
      { body: JSON.stringify({ found: false }), ct: 'application/json' },
      { body: JSON.stringify({ data: { price: 100 }, errors: [{ message: 'partial warning' }] }), ct: 'application/json' },
      { body: JSON.stringify({ results: [{ title: 'Bitcoin' }], error: 'non-fatal warning' }), ct: 'application/json' },
      { body: JSON.stringify({ results: [{ url: 'https://example.com', text: 'ok' }], statuses: [{ status: 'success' }, { status: 'error' }] }), ct: 'application/json' },
      { body: JSON.stringify({ results: [], statuses: [{ status: 'success' }] }), ct: 'application/json' },
      { body: JSON.stringify({ results: [], statuses: [{ status: 'error' }, { status: 'success' }] }), ct: 'application/json' },
      { body: JSON.stringify({ choices: [{ message: { content: 'pong' } }] }), ct: 'application/json' },
      { body: 'recovered body', ct: 'text/plain' },
      { body: 'plain text answer without content type', ct: '' }
    ];

    for (const tc of validCases) {
      const res = validateResponseBody(tc.body, { contentType: tc.ct });
      assert.equal(res.ok, true, `false positive rejection for ${tc.body} (${tc.ct}): ${JSON.stringify(res)}`);
    }
  });

  test('detects CoinMarketCap nested status.error_code soft-errors, classifies client vs upstream codes, and never leaks error_message (#659)', () => {
    // (a) 400 client input error with empty data array -> soft-error + isClientInputError: true + canonical reason
    const cmc400 = validateResponseBody(
      JSON.stringify({
        status: { error_code: 400, error_message: 'Invalid address SECRET_CMC_INTERNAL_MSG' },
        data: []
      }),
      { contentType: 'application/json' }
    );
    assert.equal(cmc400.ok, false);
    assert.equal(cmc400.code, 'upstream_soft_error');
    assert.equal(cmc400.reason, 'upstream_soft_error');
    assert.equal(cmc400.isClientInputError, true);
    assert.equal(cmc400.code.includes('SECRET_CMC_INTERNAL_MSG'), false);
    assert.equal(cmc400.reason.includes('SECRET_CMC_INTERNAL_MSG'), false);

    // (b) 422 -> isClientInputError: true
    const cmc422 = validateResponseBody(
      JSON.stringify({
        status: { error_code: 422, error_message: 'Unprocessable entity' },
        data: []
      }),
      { contentType: 'application/json' }
    );
    assert.equal(cmc422.ok, false);
    assert.equal(cmc422.code, 'upstream_soft_error');
    assert.equal(cmc422.reason, 'upstream_soft_error');
    assert.equal(cmc422.isClientInputError, true);

    // Non-client auth/billing/rate-limit/server/CMC 1001+ codes -> isClientInputError: false even if error_message mentions invalid_request
    for (const errorCode of [401, 402, 403, 429, 500, 1002]) {
      const res = validateResponseBody(
        JSON.stringify({
          status: { error_code: errorCode, error_message: 'invalid_request SECRET_CMC_INTERNAL_MSG' },
          data: []
        }),
        { contentType: 'application/json' }
      );
      assert.equal(res.ok, false, `expected soft-error for status.error_code=${errorCode}`);
      assert.equal(res.code, 'upstream_soft_error');
      assert.equal(res.reason, 'upstream_soft_error');
      assert.equal(
        res.isClientInputError,
        false,
        `expected isClientInputError=false for status.error_code=${errorCode}`
      );
      assert.equal(res.reason.includes('SECRET_CMC_INTERNAL_MSG'), false);
    }

    // (c) error_code: 0 + data: [], non-numeric "0", and substantive data with non-zero error_code -> pass ok: true
    const validCmcCases = [
      { status: { error_code: 0, error_message: null }, data: [] },
      { status: { error_code: '0' } },
      { status: { error_code: 400 }, data: [{ id: 1 }] }
    ];
    for (const bodyObj of validCmcCases) {
      const res = validateResponseBody(JSON.stringify(bodyObj), { contentType: 'application/json' });
      assert.equal(res.ok, true, `expected ok:true for ${JSON.stringify(bodyObj)}, got ${JSON.stringify(res)}`);
    }
  });

  test('detects CoinMarketCap v3 zero-credit empty data envelopes as $0 client-input soft-errors without misclassifying valid or server-error shapes (#682)', () => {
    // Positive cases: error_code === 0, credit_count === 0, own empty data ([], {}, or null)
    const positiveCases = [
      {
        data: [],
        status: {
          timestamp: '2027-01-02T11:49:49.164Z',
          error_code: 0,
          error_message: '',
          elapsed: 671,
          credit_count: 0
        }
      },
      {
        data: {},
        status: {
          error_code: 0,
          error_message: 'SECRET_CMC_MSG',
          credit_count: 0
        }
      },
      {
        data: null,
        status: {
          error_code: 0,
          error_message: '',
          credit_count: 0
        }
      }
    ];

    for (const bodyObj of positiveCases) {
      const res = validateResponseBody(JSON.stringify(bodyObj), { contentType: 'application/json' });
      assert.equal(res.ok, false, `expected soft-error rejection for ${JSON.stringify(bodyObj)}`);
      assert.equal(res.code, 'upstream_soft_error');
      assert.equal(res.reason, 'upstream_soft_error');
      assert.equal(res.isClientInputError, true, `expected isClientInputError=true for ${JSON.stringify(bodyObj)}`);
      assert.equal(res.code.includes('SECRET_CMC_MSG'), false);
      assert.equal(res.reason.includes('SECRET_CMC_MSG'), false);
    }

    // Negative cases: substantive data, non-zero credit_count, non-numeric 0, or missing own data property -> ok: true
    const negativeCases = [
      { data: [{ symbol: 'USDC', quote: { USD: { price: 1 } } }], status: { error_code: 0, credit_count: 0 } },
      { data: { BTC: { price: 95000 } }, status: { error_code: 0, credit_count: 0 } },
      { data: [], status: { error_code: 0, credit_count: 1 } },
      { status: { error_code: 0, credit_count: 0 }, quote: { price: 100 } },
      { status: { error_code: 0, credit_count: 0 } },
      { data: [], status: { error_code: 0, credit_count: '0' } }
    ];

    for (const bodyObj of negativeCases) {
      const res = validateResponseBody(JSON.stringify(bodyObj), { contentType: 'application/json' });
      assert.equal(res.ok, true, `expected ok:true for ${JSON.stringify(bodyObj)}, got ${JSON.stringify(res)}`);
    }

    // Explicit server-error non-misclassification regressions (Rules 1-5) -> isClientInputError: false
    const serverErrorCases = [
      { error: { code: 500, message: 'Internal failure' }, status: { error_code: 0, credit_count: 0 }, data: [] },
      { data: null, errors: [{ message: 'Backend timeout' }], status: { error_code: 0, credit_count: 0 } },
      { ok: false, status: { error_code: 0, credit_count: 0 }, data: [] }
    ];

    for (const bodyObj of serverErrorCases) {
      const res = validateResponseBody(JSON.stringify(bodyObj), { contentType: 'application/json' });
      assert.equal(res.ok, false, `expected soft-error rejection for ${JSON.stringify(bodyObj)}`);
      assert.equal(res.code, 'upstream_soft_error');
      assert.equal(res.reason, 'upstream_soft_error');
      assert.equal(res.isClientInputError, false, `expected isClientInputError=false for ${JSON.stringify(bodyObj)}`);
    }
  });

  test('parseNumericStatusErrorCode handles finite numbers, trimmed safe-integer strings, -0 normalization, and rejects invalid inputs (#695)', () => {
    assert.equal(typeof parseNumericStatusErrorCode, 'function');

    // Finite numbers
    assert.equal(Object.is(parseNumericStatusErrorCode(0), 0), true);
    assert.equal(Object.is(parseNumericStatusErrorCode(-0), 0), true);
    assert.equal(parseNumericStatusErrorCode(400), 400);
    assert.equal(parseNumericStatusErrorCode(-1), -1);

    // Trimmed safe-integer strings
    assert.equal(Object.is(parseNumericStatusErrorCode('0'), 0), true);
    assert.equal(Object.is(parseNumericStatusErrorCode('-0'), 0), true);
    assert.equal(Object.is(parseNumericStatusErrorCode(' 0 '), 0), true);
    assert.equal(parseNumericStatusErrorCode(' 400 '), 400);
    assert.equal(parseNumericStatusErrorCode('422'), 422);
    assert.equal(parseNumericStatusErrorCode('1001'), 1001);
    assert.equal(parseNumericStatusErrorCode('-1'), -1);

    // Rejected values
    const rejectedValues = [
      '',
      '   ',
      '0.5',
      'abc',
      '9007199254740992',
      '-9007199254740992',
      null,
      undefined,
      true,
      {},
      [],
      NaN,
      Infinity,
      -Infinity
    ];
    for (const val of rejectedValues) {
      assert.equal(
        parseNumericStatusErrorCode(val),
        null,
        `expected null for ${typeof val === 'object' ? JSON.stringify(val) : String(val)}`
      );
    }
  });

  test('normalizes numeric-string status.error_code across Rule 6, Rule 7, and classifyClientInputError without regressions (#695)', () => {
    // Live CMC v3 string "0" zero-credit empty data payloads -> soft-error + isClientInputError: true + no secret leak
    const stringZeroPositiveCases = [
      {
        data: [],
        status: {
          timestamp: '2027-01-02T14:28:04.031Z',
          error_code: '0',
          error_message: '',
          elapsed: 736,
          credit_count: 0
        }
      },
      {
        data: {},
        status: {
          error_code: ' 0 ',
          error_message: 'SECRET_CMC_MSG',
          credit_count: 0
        }
      },
      {
        data: null,
        status: {
          error_code: '-0',
          error_message: '',
          credit_count: 0
        }
      }
    ];

    for (const bodyObj of stringZeroPositiveCases) {
      const res = validateResponseBody(JSON.stringify(bodyObj), { contentType: 'application/json' });
      assert.equal(res.ok, false, `expected soft-error rejection for ${JSON.stringify(bodyObj)}`);
      assert.equal(res.code, 'upstream_soft_error');
      assert.equal(res.reason, 'upstream_soft_error');
      assert.equal(res.isClientInputError, true, `expected isClientInputError=true for ${JSON.stringify(bodyObj)}`);
      assert.equal(res.code.includes('SECRET_CMC_MSG'), false);
      assert.equal(res.reason.includes('SECRET_CMC_MSG'), false);
    }

    // String client-input codes "400", " 400 ", "422" -> isClientInputError: true, no error_message leak
    for (const errorCode of ['400', ' 400 ', '422']) {
      const res = validateResponseBody(
        JSON.stringify({
          status: { error_code: errorCode, error_message: 'SECRET_CMC_CLIENT_MSG' },
          data: []
        }),
        { contentType: 'application/json' }
      );
      assert.equal(res.ok, false, `expected soft-error for status.error_code=${JSON.stringify(errorCode)}`);
      assert.equal(res.code, 'upstream_soft_error');
      assert.equal(res.reason, 'upstream_soft_error');
      assert.equal(res.isClientInputError, true);
      assert.equal(res.code.includes('SECRET_CMC_CLIENT_MSG'), false);
      assert.equal(res.reason.includes('SECRET_CMC_CLIENT_MSG'), false);
    }

    // Non-client numeric-string codes (including with credit_count: 0) -> isClientInputError: false, no leak
    for (const errorCode of ['401', '402', '403', '429', ' 429 ', '500', '1001', '1002']) {
      for (const extraStatus of [{}, { credit_count: 0 }]) {
        const res = validateResponseBody(
          JSON.stringify({
            status: {
              error_code: errorCode,
              error_message: 'invalid_request SECRET_CMC_INTERNAL_MSG',
              ...extraStatus
            },
            data: []
          }),
          { contentType: 'application/json' }
        );
        assert.equal(res.ok, false, `expected soft-error for status.error_code=${JSON.stringify(errorCode)}`);
        assert.equal(res.code, 'upstream_soft_error');
        assert.equal(res.reason, 'upstream_soft_error');
        assert.equal(
          res.isClientInputError,
          false,
          `expected isClientInputError=false for status.error_code=${JSON.stringify(errorCode)}`
        );
        assert.equal(res.code.includes('SECRET_CMC_INTERNAL_MSG'), false);
        assert.equal(res.reason.includes('SECRET_CMC_INTERNAL_MSG'), false);
      }
    }

    // Raw string token preservation in classifyClientInputError
    for (const token of ['invalid_request', 'validation_error']) {
      const res = validateResponseBody(
        JSON.stringify({ ok: false, status: { error_code: token }, data: [] }),
        { contentType: 'application/json' }
      );
      assert.equal(res.ok, false);
      assert.equal(res.code, 'upstream_soft_error');
      assert.equal(res.reason, 'upstream_soft_error');
      assert.equal(res.isClientInputError, true, `expected isClientInputError=true for token ${token}`);
    }

    // Rules 1-5 server-error precedence alongside status: { error_code: '0', credit_count: 0 }
    const stringZeroServerErrors = [
      { error: { code: 500, message: 'Internal failure' }, status: { error_code: '0', credit_count: 0 }, data: [] },
      { data: null, errors: [{ message: 'Backend timeout' }], status: { error_code: '0', credit_count: 0 } },
      { ok: false, status: { error_code: '0', credit_count: 0 }, data: [] }
    ];
    for (const bodyObj of stringZeroServerErrors) {
      const res = validateResponseBody(JSON.stringify(bodyObj), { contentType: 'application/json' });
      assert.equal(res.ok, false, `expected soft-error rejection for ${JSON.stringify(bodyObj)}`);
      assert.equal(res.code, 'upstream_soft_error');
      assert.equal(res.reason, 'upstream_soft_error');
      assert.equal(res.isClientInputError, false, `expected isClientInputError=false for ${JSON.stringify(bodyObj)}`);
    }

    // Negative / ok: true cases
    const stringNegativeCases = [
      { data: [], status: { error_code: '0', credit_count: '0' } },
      { data: [], status: { error_code: '0' } },
      { data: [{ symbol: 'BTC', quote: { USD: { price: 95000 } } }], status: { error_code: '0', credit_count: 0 } },
      { data: [], status: { error_code: 'abc', credit_count: 0 } },
      { data: [], status: { error_code: '', credit_count: 0 } },
      { data: [], status: { error_code: '   ', credit_count: 0 } },
      { data: [], status: { error_code: '0.5', credit_count: 0 } },
      { data: [], status: { error_code: '9007199254740992', credit_count: 0 } }
    ];
    for (const bodyObj of stringNegativeCases) {
      const res = validateResponseBody(JSON.stringify(bodyObj), { contentType: 'application/json' });
      assert.equal(res.ok, true, `expected ok:true for ${JSON.stringify(bodyObj)}, got ${JSON.stringify(res)}`);
    }
  });
});

describe('3. End-to-end invoke & retryUnredeemed response validation integration', () => {
  test('HTTP 200 soft-error voids hold ($0), releases spendCapStore, writes #439 receipt with canonical reason, and retryUnredeemed rejects soft-errors', async (t) => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const kpPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const dataDir = mkdtempSync(join(tmpdir(), 'resp-val-e2e-'));
    const config = loadConfig({
      ROUTER_DATA_DIR: dataDir,
      ROUTER_STATE_KEY: 'ab'.repeat(32),
      ROUTER_AUTH_MODE: 'off',
      ROUTER_ROUTE_ORDER: 'direct-l402',
      SETTLEMENT_ADAPTER: 'mock',
      ROUTER_RECEIPTS_ENABLED: 'true',
      ROUTER_RECEIPT_SIGNING_KEY: kpPem,
      ROUTER_MAX_SATS_PER_JOB: '2000',
      ROUTER_MAX_TOTAL_SATS: '20000'
    });

    const billing = fakeBilling();
    const realAdapter = {
      name: 'fake-real',
      minSats: 333,
      movesRealFunds: true,
      payInvoice: async () => ({
        proof: 'ef'.repeat(32),
        proofKind: 'preimage',
        preimage: 'ef'.repeat(32),
        paidSats: 500,
        paidAmount: '500',
        feeSats: 1,
        durationMs: 5
      })
    };

    let redeemPayload = JSON.stringify({ error: 'SECRET_UPSTREAM_STACK_TRACE_XYZ' });
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'svc-soft-1',
                name: 'Soft Error API',
                url: 'https://soft.example.com/v1/search',
                protocol: 'L402',
                rails: ['L402'],
                health_status: 'healthy',
                http_method: 'POST',
                price_sats: 500,
                lnget_compatible: true,
                input_schema: {
                  type: 'object',
                  properties: { q: { type: 'string' } },
                  required: ['q']
                },
                fallbacks: []
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.startsWith('https://soft.example.com/')) {
        const auth = init.headers?.Authorization ?? init.headers?.authorization;
        if (!auth) {
          return new Response(JSON.stringify(fxDirect.body), {
            status: 402,
            headers: { 'www-authenticate': fxDirect.wwwAuthenticate, 'content-type': 'application/json' }
          });
        }
        return new Response(redeemPayload, {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      throw new Error(`unexpected URL ${u}`);
    };

    const { app, shutdown, routerDb, receiptStore, billingLedger } = createRouterApp(config, {
      fetchImpl,
      adapter: realAdapter,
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

    const accountId = 'acct_' + 'cc'.repeat(16);
    const nowMs = Date.now();
    routerDb
      .prepare('INSERT INTO accounts (account_id, account_token_hash, created_at_ms, updated_at_ms) VALUES (?, NULL, ?, ?)')
      .run(accountId, nowMs, nowMs);
    billingLedger.creditAccount({
      accountId,
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 50_000_000,
      refId: 'seed:agent-1',
      nowMs
    });
    const { token } = issueVerificationKey(routerDb, accountId, { encryptionKeyHex: config.stateKeyHex });

    const res = await fetch(`${baseUrl}/mcp`, {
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
        id: 1,
        method: 'tools/call',
        params: {
          name: 'invoke',
          arguments: { capability: 'web-search', params: { q: 'bitcoin' }, max_price_usd: 1.0 },
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': { elicitation: {} },
            'io.modelcontextprotocol/clientInfo': { name: 'agent-1', version: '1.0.0' }
          }
        }
      })
    }).then((r) => r.json());

    assert.equal(res.result.isError, true);
    assert.match(res.result.content[0].text, /upstream_soft_error/);
    assert.equal(res.result.content[0].text.includes('SECRET_UPSTREAM_STACK_TRACE_XYZ'), false);
    assert.equal(billingLedger.getBalance(accountId).paidMicros, 50_000_000, 'ledger reservation released on HTTP 200 soft-error');

    // Spend cap refund event recorded
    const refund = routerDb.prepare('SELECT refunded_micros, reason FROM refund_events').get();
    assert.ok(refund, 'spendCapStore.release recorded refund_event');
    assert.equal(refund.reason, 'upstream_soft_error');
    assert.ok(refund.refunded_micros > 0, 'refunded_micros recorded for ledger-priced call');

    // Merkle receipt #1 has canonical failureReason and zero raw upstream text
    const proof = receiptStore.getProof(1);
    assert.equal(proof.payload.delivered, false);
    assert.equal(proof.payload.refund_reason, 'upstream_soft_error');
    assert.equal(JSON.stringify(proof).includes('SECRET_UPSTREAM_STACK_TRACE_XYZ'), false);

    // Candidate degraded
    const deg = routerDb.prepare('SELECT service_id, route, failure_count, expires_at FROM degraded_candidates').get();
    assert.equal(deg.service_id, 'svc-soft-1');
    assert.equal(deg.route, 'direct-l402');
    assert.equal(deg.failure_count, 1);
    assert.ok(deg.expires_at);

    // retryUnredeemed MUST also reject repeated HTTP 200 soft-error
    const ledger = createLedger(routerDb, { receiptStore });
    const creds = createCredentials(routerDb);
    const routes = buildRoutes(['direct-l402'], { resolveDns: PUBLIC_DNS });
    const retry1 = await retryUnredeemed({ db: routerDb, ledger, creds, routes, fetchImpl, timeoutMs: 5000 });
    assert.equal(retry1.length, 1);
    assert.equal(retry1[0].delivered, false);
    assert.equal(retry1[0].detail, 'upstream_soft_error');
    assert.equal(creds.unredeemed().length, 1);

    // When upstream recovers with valid JSON, retryUnredeemed succeeds and clears degraded_candidates
    redeemPayload = JSON.stringify({ results: [{ title: 'Bitcoin whitepaper' }] });
    const retry2 = await retryUnredeemed({ db: routerDb, ledger, creds, routes, fetchImpl, timeoutMs: 5000 });
    assert.equal(retry2[0].delivered, true);
    assert.equal(creds.unredeemed().length, 0);
    assert.equal(routerDb.prepare('SELECT COUNT(*) AS c FROM degraded_candidates').get().c, 0);

    // Client input error (JSON-RPC -32602) voids hold ($0) and does NOT degrade candidate
    redeemPayload = JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'Invalid params' } });
    const clientErrRes = await fetch(`${baseUrl}/mcp`, {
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
        id: 2,
        method: 'tools/call',
        params: {
          name: 'invoke',
          arguments: { capability: 'web-search', params: { q: 'bad' }, max_price_usd: 1.0 },
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': { elicitation: {} },
            'io.modelcontextprotocol/clientInfo': { name: 'agent-1', version: '1.0.0' }
          }
        }
      })
    }).then((r) => r.json());
    assert.equal(clientErrRes.result.isError, true);
    assert.match(clientErrRes.result.content[0].text, /upstream_soft_error/);
    assert.equal(billingLedger.getBalance(accountId).paidMicros, 50_000_000, 'ledger reservation released on client input soft-error');
    assert.equal(
      routerDb.prepare('SELECT COUNT(*) AS c FROM degraded_candidates').get().c,
      0,
      'client input soft-error must NOT degrade candidate'
    );
  });

  test('CoinMarketCap v3 zero-credit empty data response charges $0, avoids candidate degradation, and records refund_events and receipt (#682)', async (t) => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const kpPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const dataDir = mkdtempSync(join(tmpdir(), 'resp-val-cmc-zero-credit-'));
    const config = loadConfig({
      ROUTER_DATA_DIR: dataDir,
      ROUTER_STATE_KEY: 'ab'.repeat(32),
      ROUTER_AUTH_MODE: 'off',
      ROUTER_ROUTE_ORDER: 'direct-l402',
      SETTLEMENT_ADAPTER: 'mock',
      ROUTER_RECEIPTS_ENABLED: 'true',
      ROUTER_RECEIPT_SIGNING_KEY: kpPem,
      ROUTER_MAX_SATS_PER_JOB: '2000',
      ROUTER_MAX_TOTAL_SATS: '20000'
    });

    const realAdapter = {
      name: 'fake-real',
      minSats: 333,
      movesRealFunds: true,
      payInvoice: async () => ({
        proof: 'ef'.repeat(32),
        proofKind: 'preimage',
        preimage: 'ef'.repeat(32),
        paidSats: 500,
        paidAmount: '500',
        feeSats: 1,
        durationMs: 5
      })
    };

    const cmcZeroCreditPayload = JSON.stringify({
      data: [],
      status: {
        timestamp: '2027-01-02T11:49:49.164Z',
        error_code: 0,
        error_message: '',
        elapsed: 671,
        credit_count: 0
      }
    });

    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'svc-cmc-v3',
                name: 'CoinMarketCap v3 Quotes',
                url: 'https://pro-api.coinmarketcap.com/x402/v3/cryptocurrency/quotes/latest',
                protocol: 'L402',
                rails: ['L402'],
                health_status: 'healthy',
                http_method: 'POST',
                price_sats: 500,
                lnget_compatible: true,
                input_schema: {
                  type: 'object',
                  properties: { symbol: { type: 'string' } },
                  required: ['symbol']
                },
                fallbacks: []
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.startsWith('https://pro-api.coinmarketcap.com/')) {
        const auth = init.headers?.Authorization ?? init.headers?.authorization;
        if (!auth) {
          return new Response(JSON.stringify(fxDirect.body), {
            status: 402,
            headers: { 'www-authenticate': fxDirect.wwwAuthenticate, 'content-type': 'application/json' }
          });
        }
        return new Response(cmcZeroCreditPayload, {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      throw new Error(`unexpected URL ${u}`);
    };

    const { app, shutdown, routerDb, receiptStore, billingLedger } = createRouterApp(config, {
      fetchImpl,
      adapter: realAdapter,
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

    const accountId = 'acct_' + 'dd'.repeat(16);
    const nowMs = Date.now();
    const initialPaidMicros = 50_000_000;
    routerDb
      .prepare('INSERT INTO accounts (account_id, account_token_hash, created_at_ms, updated_at_ms) VALUES (?, NULL, ?, ?)')
      .run(accountId, nowMs, nowMs);
    billingLedger.creditAccount({
      accountId,
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: initialPaidMicros,
      refId: 'seed:cmc-agent',
      nowMs
    });
    const { token } = issueVerificationKey(routerDb, accountId, { encryptionKeyHex: config.stateKeyHex });

    const res = await fetch(`${baseUrl}/mcp`, {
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
        id: 1,
        method: 'tools/call',
        params: {
          name: 'invoke',
          arguments: { capability: 'crypto-quotes', params: { symbol: 'UNKNOWN_SYMBOL' }, max_price_usd: 1.0 },
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': { elicitation: {} },
            'io.modelcontextprotocol/clientInfo': { name: 'cmc-agent', version: '1.0.0' }
          }
        }
      })
    }).then((r) => r.json());

    assert.equal(res.result.isError, true);
    assert.match(res.result.content[0].text, /upstream_soft_error/);
    assert.equal(
      billingLedger.getBalance(accountId).paidMicros,
      initialPaidMicros,
      'ledger hold must be released ($0 charged) on CMC v3 zero-credit empty data response'
    );
    assert.equal(
      routerDb.prepare('SELECT COUNT(*) AS c FROM degraded_candidates').get().c,
      0,
      'CMC v3 zero-credit empty data response must NOT degrade candidate'
    );

    const refund = routerDb.prepare('SELECT refunded_micros, reason FROM refund_events').get();
    assert.ok(refund, 'refund_events row must be recorded');
    assert.equal(refund.reason, 'upstream_soft_error');
    assert.ok(refund.refunded_micros > 0, 'refunded_micros must be > 0');

    const proof = receiptStore.getProof(1);
    assert.equal(proof.payload.delivered, false);
    assert.equal(proof.payload.refund_reason, 'upstream_soft_error');
  });

  test('CoinMarketCap v3 string error_code "0" zero-credit empty data response charges $0, avoids candidate degradation, and records refund_events and receipt (#695)', async (t) => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const kpPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const dataDir = mkdtempSync(join(tmpdir(), 'resp-val-cmc-str-zero-'));
    const config = loadConfig({
      ROUTER_DATA_DIR: dataDir,
      ROUTER_STATE_KEY: 'ab'.repeat(32),
      ROUTER_AUTH_MODE: 'off',
      ROUTER_ROUTE_ORDER: 'direct-l402',
      SETTLEMENT_ADAPTER: 'mock',
      ROUTER_RECEIPTS_ENABLED: 'true',
      ROUTER_RECEIPT_SIGNING_KEY: kpPem,
      ROUTER_MAX_SATS_PER_JOB: '2000',
      ROUTER_MAX_TOTAL_SATS: '20000'
    });

    const realAdapter = {
      name: 'fake-real',
      minSats: 333,
      movesRealFunds: true,
      payInvoice: async () => ({
        proof: 'ef'.repeat(32),
        proofKind: 'preimage',
        preimage: 'ef'.repeat(32),
        paidSats: 500,
        paidAmount: '500',
        feeSats: 1,
        durationMs: 5
      })
    };

    const cmcLiveStringZeroPayload = JSON.stringify({
      data: [],
      status: {
        timestamp: '2027-01-02T14:28:04.031Z',
        error_code: '0',
        error_message: '',
        elapsed: 736,
        credit_count: 0
      }
    });

    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'svc-cmc-v3',
                name: 'CoinMarketCap v3 Quotes',
                url: 'https://pro-api.coinmarketcap.com/x402/v3/cryptocurrency/quotes/latest',
                protocol: 'L402',
                rails: ['L402'],
                health_status: 'healthy',
                http_method: 'POST',
                price_sats: 500,
                lnget_compatible: true,
                input_schema: {
                  type: 'object',
                  properties: { symbol: { type: 'string' } },
                  required: ['symbol']
                },
                fallbacks: []
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.startsWith('https://pro-api.coinmarketcap.com/')) {
        const auth = init.headers?.Authorization ?? init.headers?.authorization;
        if (!auth) {
          return new Response(JSON.stringify(fxDirect.body), {
            status: 402,
            headers: { 'www-authenticate': fxDirect.wwwAuthenticate, 'content-type': 'application/json' }
          });
        }
        return new Response(cmcLiveStringZeroPayload, {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      throw new Error(`unexpected URL ${u}`);
    };

    const { app, shutdown, routerDb, receiptStore, billingLedger } = createRouterApp(config, {
      fetchImpl,
      adapter: realAdapter,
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

    const accountId = 'acct_' + 'ee'.repeat(16);
    const nowMs = Date.now();
    const initialPaidMicros = 50_000_000;
    routerDb
      .prepare('INSERT INTO accounts (account_id, account_token_hash, created_at_ms, updated_at_ms) VALUES (?, NULL, ?, ?)')
      .run(accountId, nowMs, nowMs);
    billingLedger.creditAccount({
      accountId,
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: initialPaidMicros,
      refId: 'seed:cmc-str-agent',
      nowMs
    });
    const { token } = issueVerificationKey(routerDb, accountId, { encryptionKeyHex: config.stateKeyHex });

    const res = await fetch(`${baseUrl}/mcp`, {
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
        id: 1,
        method: 'tools/call',
        params: {
          name: 'invoke',
          arguments: { capability: 'crypto-quotes', params: { symbol: 'ZZZZNOTATOKEN999' }, max_price_usd: 1.0 },
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': { elicitation: {} },
            'io.modelcontextprotocol/clientInfo': { name: 'cmc-str-agent', version: '1.0.0' }
          }
        }
      })
    }).then((r) => r.json());

    assert.equal(res.result.isError, true);
    assert.match(res.result.content[0].text, /upstream_soft_error/);
    assert.equal(
      billingLedger.getBalance(accountId).paidMicros,
      initialPaidMicros,
      'ledger hold must be released ($0 charged) on live CMC v3 string "0" zero-credit empty data response'
    );
    assert.equal(
      routerDb.prepare('SELECT COUNT(*) AS c FROM degraded_candidates').get().c,
      0,
      'live CMC v3 string "0" zero-credit empty data response must NOT degrade candidate'
    );

    const refund = routerDb.prepare('SELECT refunded_micros, reason FROM refund_events').get();
    assert.ok(refund, 'refund_events row must be recorded');
    assert.equal(refund.reason, 'upstream_soft_error');
    assert.ok(refund.refunded_micros > 0, 'refunded_micros must be > 0');

    const proof = receiptStore.getProof(1);
    assert.equal(proof.payload.delivered, false);
    assert.equal(proof.payload.refund_reason, 'upstream_soft_error');
  });
});
