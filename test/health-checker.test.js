/**
 * Tests for POST auto-detection in health checker — specifically x402 support.
 *
 * Run: node --test test/health-checker.test.js
 */

import { describe, it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import dns from 'dns'
import db from '../src/db.js'
import { checkService, persistHealthResult, resolveProbeBody, runHealthChecks, hostingErrorFor } from '../src/health/checker.js'

// ─── Helpers ────────────────────────────────────────────────────────────────

const TEST_PREFIX = 'test-hc-' + Date.now()
let testCounter = 0

function testId() {
  return `${TEST_PREFIX}-${++testCounter}`
}

function makePaymentHeader() {
  const payload = {
    accepts: [{
      payTo: '0x1234567890abcdef1234567890abcdef12345678',
      asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
      network: 'eip155:8453',
      maxAmountRequired: '1000000',
    }],
  }
  return Buffer.from(JSON.stringify(payload)).toString('base64')
}

const longInvoice = 'lnbc1000n1p' + 'a'.repeat(200)

// Spec-compliant V2 TLV macaroon fixture for L402 POST auto-detection test
// Builds a valid binary macaroon: 0x02 version + 0x02 tag + varint(66) + 66-byte identifier + 0x00 EOS + 0x06 sig tag + varint(32) + 32-byte sig + 0x00 EOM
function buildSpecCompliantMacaroon() {
  const id = Buffer.alloc(66)
  id.writeUInt16BE(0, 0)           // L402 version 0
  id.fill(0xAB, 2, 34)            // payment hash (32 bytes)
  id.fill(0xCD, 34, 66)           // token id (32 bytes)
  const sig = Buffer.alloc(32, 0xEE)
  const parts = [
    Buffer.from([0x02]),           // V2 version marker
    Buffer.from([0x02]),           // identifier field type
    Buffer.from([66]),             // varint(66) — single byte since <128
    id,                            // 66-byte identifier
    Buffer.from([0x00]),           // EOS
    Buffer.from([0x06]),           // signature field type
    Buffer.from([32]),             // varint(32)
    sig,                           // 32-byte signature
    Buffer.from([0x00]),           // EOM
  ]
  return Buffer.concat(parts).toString('base64')
}
const specCompliantMacaroon = buildSpecCompliantMacaroon()

function mockResponse(status, headers = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get(name) { return headers[name.toLowerCase()] || null },
      entries() { return Object.entries(headers) },
    },
    text: async () => '',
  }
}

function insertTestService(overrides = {}) {
  const id = overrides.id || testId()
  const params = {
    id,
    name: 'Test Service',
    url: `https://${id}.example.com/api`,
    protocol: 'x402',
    source: 'test',
    status: 'active',
    ...overrides,
  }
  db.prepare(`
    INSERT INTO services (id, name, url, protocol, source, status, consecutive_failures, http_method)
    VALUES (@id, @name, @url, @protocol, @source, @status, 0, @http_method)
  `).run({ http_method: null, ...params })
  return params
}

function getService(id) {
  return db.prepare('SELECT * FROM services WHERE id = ?').get(id)
}

// ─── Setup / Teardown ───────────────────────────────────────────────────────

const originalFetch = globalThis.fetch
let dnsLookupMock

beforeEach(() => {
  // Mock DNS to return a public IP (bypass SSRF check)
  dnsLookupMock = mock.method(dns.promises, 'lookup', async () => ({ address: '93.184.216.34' }))
})

afterEach(() => {
  globalThis.fetch = originalFetch
  dnsLookupMock.mock.restore()
  // Clean up test rows
  db.prepare(`DELETE FROM health_checks WHERE service_id LIKE '${TEST_PREFIX}%'`).run()
  db.prepare(`DELETE FROM services WHERE id LIKE '${TEST_PREFIX}%'`).run()
})

// ─── x402 POST auto-detection ───────────────────────────────────────────────

describe('x402 POST auto-detection in health checker', () => {

  it('x402 + 405 on GET → POST retry → 402 with PAYMENT-REQUIRED → healthy + http_method=POST', async () => {
    const svc = insertTestService({ protocol: 'x402' })
    const validHeader = makePaymentHeader()

    globalThis.fetch = async (url, opts) => {
      const method = opts?.method || 'GET'
      if (method === 'POST') return mockResponse(402, { 'payment-required': validHeader })
      return mockResponse(405, {}) // HEAD and GET both return 405
    }

    const result = await checkService({
      ...svc,
      latency_p50_ms: null,
      consecutive_failures: 0,
      x402_payment_valid: null,
    })

    assert.equal(result.healthStatus, 'healthy', 'should be healthy after POST retry')
    const updated = getService(svc.id)
    assert.equal(updated.http_method, 'POST', 'should persist POST as http_method')
  })

  it('x402 + 405 on GET → POST retry → still not 402 → stays degraded', async () => {
    const svc = insertTestService({ protocol: 'x402' })

    globalThis.fetch = async (url, opts) => {
      const method = opts?.method || 'GET'
      if (method === 'POST') return mockResponse(500, {})
      return mockResponse(405, {})
    }

    const result = await checkService({
      ...svc,
      latency_p50_ms: null,
      consecutive_failures: 0,
      x402_payment_valid: null,
    })

    assert.equal(result.healthStatus, 'degraded', 'should remain degraded when POST also fails')
    const updated = getService(svc.id)
    assert.notEqual(updated.http_method, 'POST', 'should NOT persist POST when it did not return 402')
  })

  it('x402 + http_method=POST in DB → goes straight to POST, no HEAD/GET', async () => {
    const svc = insertTestService({ protocol: 'x402', http_method: 'POST' })
    const validHeader = makePaymentHeader()
    const methods = []

    globalThis.fetch = async (url, opts) => {
      methods.push(opts?.method || 'GET')
      if (opts?.method === 'POST') return mockResponse(402, { 'payment-required': validHeader })
      return mockResponse(500, {})
    }

    const result = await checkService({
      ...svc,
      http_method: 'POST',
      latency_p50_ms: null,
      consecutive_failures: 0,
      x402_payment_valid: null,
    })

    assert.equal(result.healthStatus, 'healthy', 'POST → 402 should be healthy')
    // performHttpCheck for POST sends one fetch call (POST), no HEAD/GET
    assert.ok(!methods.includes('HEAD'), 'should not send HEAD when http_method is POST')
    assert.ok(!methods.includes('GET'), 'should not send GET when http_method is POST')
    assert.ok(methods.includes('POST'), 'should send POST')
  })

  it('x402 + POST returns 402 → x402 payment validation runs on POST response', async () => {
    const svc = insertTestService({ protocol: 'x402' })
    const validHeader = makePaymentHeader()

    globalThis.fetch = async (url, opts) => {
      const method = opts?.method || 'GET'
      if (method === 'POST') return mockResponse(402, { 'payment-required': validHeader })
      return mockResponse(405, {})
    }

    await checkService({
      ...svc,
      latency_p50_ms: null,
      consecutive_failures: 0,
      x402_payment_valid: null,
    })

    const updated = getService(svc.id)
    assert.equal(updated.x402_payment_valid, 1, 'x402 payment validation should run on POST response and find valid header')
  })
})

// ─── Regression guards: L402 and MPP POST auto-detection ────────────────────

describe('L402/MPP POST auto-detection regression guards', () => {

  it('L402 + 405 on GET → POST retry → 402 with valid L402 headers → healthy', async () => {
    const svc = insertTestService({ protocol: 'L402' })

    globalThis.fetch = async (url, opts) => {
      const method = opts?.method || 'GET'
      if (method === 'POST') {
        return mockResponse(402, {
          'www-authenticate': `L402 macaroon="${specCompliantMacaroon}", invoice="${longInvoice}"`,
        })
      }
      return mockResponse(405, {})
    }

    const result = await checkService({
      ...svc,
      latency_p50_ms: null,
      consecutive_failures: 0,
      x402_payment_valid: null,
    })

    assert.equal(result.healthStatus, 'healthy', 'L402 POST retry should produce healthy')
    const updated = getService(svc.id)
    assert.equal(updated.http_method, 'POST', 'should persist POST for L402')
  })

  it('MPP + 405 on GET → POST retry → 402 with valid MPP headers → healthy', async () => {
    const svc = insertTestService({ protocol: 'MPP' })
    const requestB64 = Buffer.from('{}').toString('base64url')

    globalThis.fetch = async (url, opts) => {
      const method = opts?.method || 'GET'
      if (method === 'POST') {
        return mockResponse(402, {
          'www-authenticate': `Payment id="test-123" realm="mpp-test" method="tempo" intent="charge" request="${requestB64}"`,
        })
      }
      return mockResponse(405, {})
    }

    const result = await checkService({
      ...svc,
      latency_p50_ms: null,
      consecutive_failures: 0,
      x402_payment_valid: null,
    })

    assert.equal(result.healthStatus, 'healthy', 'MPP POST retry should produce healthy')
    const updated = getService(svc.id)
    assert.equal(updated.http_method, 'POST', 'should persist POST for MPP')
  })
})

// ─── HTTP 406 persistence & raw HTTP status at failed insert site (#309 / #313) ─

describe('HTTP 406 persistence and failed health_checks write diagnostics', () => {
  it('406 → not_acceptable persists cleanly in health_checks without a CHECK error', async () => {
    const svc = insertTestService({ protocol: 'L402' })
    globalThis.fetch = async () => mockResponse(406, {})
    const logged = []
    const errorLog = mock.method(console, 'error', (...a) => { logged.push(a.join(' ')) })
    try {
      const result = await checkService({ ...svc, latency_p50_ms: null, consecutive_failures: 0, x402_payment_valid: null })
      assert.equal(result.healthStatus, 'degraded')
    } finally {
      errorLog.mock.restore()
    }
    assert.equal(logged.filter(l => l.includes('could not store check')).length, 0)
    const row = db.prepare('SELECT status, http_status FROM health_checks WHERE service_id = ? ORDER BY id DESC LIMIT 1').get(svc.id)
    assert.equal(row.status, 'not_acceptable')
    assert.equal(row.http_status, 406)
  })

  it('a health_checks CHECK failure logs the service id, status, and raw http code', () => {
    const svc = insertTestService({ protocol: 'L402' })
    const logged = []
    const errorLog = mock.method(console, 'error', (...a) => { logged.push(a.join(' ')) })
    try {
      assert.throws(() => persistHealthResult(svc.id, {
        checkStatus: 'bogus_status',
        healthStatus: 'degraded',
        httpStatus: 418,
        responseTimeMs: 42,
        errorMessage: null,
        consecutiveFailures: 0,
        consecutiveLatencySpikes: 0,
        historicalP50: null,
        registeredAt: '2026-01-01 00:00:00',
      }))
    } finally {
      errorLog.mock.restore()
    }
    const line = logged.find(l => l.includes(svc.id) && l.includes('http=418'))
    assert.ok(line, `expected a log line naming ${svc.id} and http=418, got: ${JSON.stringify(logged)}`)
    assert.match(line, /status=bogus_status/)
  })
})

// ─── resolveProbeBody & input_schema.body fallback ──────────────────────────

describe('resolveProbeBody', () => {
  it('prefers explicit probe_body over input_schema.body', () => {
    const schema = JSON.stringify({
      type: 'http',
      method: 'POST',
      bodyType: 'json',
      body: { fallback: true },
    })
    assert.equal(resolveProbeBody('{"explicit":true}', schema), '{"explicit":true}')
  })

  it('falls back to input_schema.body when probe_body is null and bodyType is json', () => {
    const schema = JSON.stringify({
      type: 'http',
      method: 'POST',
      bodyType: 'json',
      body: { records: [{ id: 'rec-1', status: 'ok' }] },
    })
    assert.equal(
      resolveProbeBody(null, schema),
      JSON.stringify({ records: [{ id: 'rec-1', status: 'ok' }] }),
    )
  })

  it('accepts input_schema.body when bodyType is omitted', () => {
    const schema = JSON.stringify({ method: 'POST', body: { query: 'hello' } })
    assert.equal(resolveProbeBody(null, schema), JSON.stringify({ query: 'hello' }))
  })

  it('accepts valid JSON string in input_schema.body', () => {
    const schema = JSON.stringify({ bodyType: 'json', body: '{"url":"https://example.com"}' })
    assert.equal(resolveProbeBody(null, schema), '{"url":"https://example.com"}')
  })

  it('ignores non-JSON bodyType (e.g. form-data) and falls back to {}', () => {
    const schema = JSON.stringify({
      type: 'http',
      method: 'POST',
      bodyType: 'form-data',
      body: { file: '<multipart PDF>' },
    })
    assert.equal(resolveProbeBody(null, schema), '{}')
  })

  it('ignores JSON Schema definitions stored in input_schema.body', () => {
    const schema = JSON.stringify({
      bodyType: 'json',
      body: { type: 'object', properties: { q: { type: 'string' } } },
    })
    assert.equal(resolveProbeBody(null, schema), '{}')
  })

  it('falls back to {} on malformed input_schema, empty body, or missing inputs', () => {
    assert.equal(resolveProbeBody(null, null), '{}')
    assert.equal(resolveProbeBody('', 'not-json'), '{}')
    assert.equal(resolveProbeBody(null, JSON.stringify({ bodyType: 'json', body: {} })), '{}')
    assert.equal(resolveProbeBody(null, JSON.stringify({ bodyType: 'json', body: 'not-json' })), '{}')
  })
})

describe('health checker probe_body resolution and mid-sweep refresh', () => {
  it('POST service with null probe_body sends input_schema.body and marks healthy/valid on 402', async () => {
    const inputSchema = JSON.stringify({
      type: 'http',
      method: 'POST',
      bodyType: 'json',
      body: { input: { domains: ['example.com'] } },
    })
    const svc = insertTestService({ protocol: 'x402', http_method: 'POST' })
    db.prepare('UPDATE services SET input_schema = ? WHERE id = ?').run(inputSchema, svc.id)

    const validHeader = makePaymentHeader()
    let seenBody = null
    let seenContentType = null

    globalThis.fetch = async (url, opts) => {
      seenBody = opts?.body
      seenContentType = opts?.headers?.['Content-Type']
      if (opts?.body === JSON.stringify({ input: { domains: ['example.com'] } })) {
        return mockResponse(402, { 'payment-required': validHeader })
      }
      return mockResponse(400, {})
    }

    const result = await checkService({
      ...svc,
      http_method: 'POST',
      probe_body: null,
      input_schema: inputSchema,
      latency_p50_ms: null,
      consecutive_failures: 0,
      x402_payment_valid: null,
    })

    assert.equal(seenContentType, 'application/json')
    assert.equal(seenBody, JSON.stringify({ input: { domains: ['example.com'] } }))
    assert.equal(result.healthStatus, 'healthy')
    const updated = getService(svc.id)
    assert.equal(updated.x402_payment_valid, 1)
  })

  it('runHealthChecks refreshes probe_body from DB before probing so mid-sweep re-registrations take effect', async () => {
    const s1 = insertTestService({ protocol: 'x402', http_method: 'POST', source: 'self-registered' })
    const s2 = insertTestService({ protocol: 'x402', http_method: 'POST', source: 'self-registered' })
    // Ensure deterministic order: s1 is checked before s2
    db.prepare("UPDATE services SET last_checked = '2026-01-01 00:00:00' WHERE id = ?").run(s1.id)
    db.prepare("UPDATE services SET last_checked = '2026-01-02 00:00:00' WHERE id = ?").run(s2.id)

    const freshBody = '{"input":{"mode":"tools"}}'
    const seen = new Map()

    await runHealthChecks({
      checkDisk: async () => 'continue',
      evaluate: async () => {},
      concurrency: 1,
      check: async (service) => {
        seen.set(service.id, service.probe_body)
        if (service.id === s1.id) {
          // Simulate provider re-registering s2 with a valid probe_body while sweep is in progress
          db.prepare('UPDATE services SET probe_body = ? WHERE id = ?').run(freshBody, s2.id)
        }
        return { id: service.id, healthStatus: 'healthy', httpStatus: 402 }
      },
    })

    assert.equal(seen.get(s2.id), freshBody, 'sweep worker must read updated probe_body instead of stale sweep-start snapshot')
  })
})

describe('Vercel DEPLOYMENT_DISABLED 402 handling (#425 / #428)', () => {
  it('hostingErrorFor flags 402 with x-vercel-error and ignores normal 402 or non-402', () => {
    assert.equal(
      hostingErrorFor(mockResponse(402, { 'x-vercel-error': 'DEPLOYMENT_DISABLED' })),
      'hosting disabled (x-vercel-error: DEPLOYMENT_DISABLED)',
    )
    assert.equal(hostingErrorFor(mockResponse(402, {})), null)
    assert.equal(hostingErrorFor(mockResponse(500, { 'x-vercel-error': 'FUNCTION_INVOCATION_FAILED' })), null)
  })

  it('checkService fails a 402 with x-vercel-error, clears x402_payment_valid, and marks down on 3rd failure', async () => {
    const svc = insertTestService({ protocol: 'x402' })
    db.prepare('UPDATE services SET x402_payment_valid = 1, health_status = ? WHERE id = ?').run('healthy', svc.id)

    globalThis.fetch = async () => mockResponse(402, { 'x-vercel-error': 'DEPLOYMENT_DISABLED' })

    const first = await checkService({
      ...svc,
      latency_p50_ms: 120,
      consecutive_failures: 0,
      x402_payment_valid: 1,
    })
    assert.equal(first.healthStatus, 'unknown')
    const afterFirst = getService(svc.id)
    assert.equal(afterFirst.consecutive_failures, 1)
    assert.equal(afterFirst.x402_payment_valid, 0, 'stale x402_payment_valid=1 must be cleared on hosting-disabled 402')

    const latestCheck = db.prepare('SELECT status, http_status, error_message FROM health_checks WHERE service_id = ? ORDER BY id DESC LIMIT 1').get(svc.id)
    assert.equal(latestCheck.status, 'error')
    assert.equal(latestCheck.http_status, 402)
    assert.equal(latestCheck.error_message, 'hosting disabled (x-vercel-error: DEPLOYMENT_DISABLED)')

    // 3rd consecutive failure transitions to down
    const svc3 = insertTestService({ protocol: 'x402' })
    const third = await checkService({
      ...svc3,
      latency_p50_ms: 120,
      consecutive_failures: 2,
      x402_payment_valid: 1,
    })
    assert.equal(third.healthStatus, 'down')
    assert.equal(getService(svc3.id).x402_payment_valid, 0)
  })
})
