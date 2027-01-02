/**
 * Tests for POST auto-detection in health checker — specifically x402 support.
 *
 * Run: node --test test/health-checker.test.js
 */

import { describe, it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import dns from 'dns'
import http from 'node:http'
import https from 'node:https'
import { EventEmitter } from 'node:events'
import db from '../src/db.js'
import {
  checkService,
  buildProtocolFields,
  persistHealthResult,
  resolveProbeBody,
  runHealthChecks,
  hostingErrorFor,
  SWEEP_SQL,
  sweepCandidates,
  resolveAndCheck,
  waitForHost,
  checkDiskSpace,
  createHealthWriteBuffer,
} from '../src/health/checker.js'
import { probeEndpoint } from '../src/services/probe-endpoint.js'
import { mockPinnedTransport } from './helpers/pinned-transport.js'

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

function mockResponse(status, headers = {}, body = '') {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers,
    body,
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
let transport
let transportHandler

function setTransport(fn) {
  transportHandler = fn
}

beforeEach(() => {
  // Mock DNS to return a public IP (bypass SSRF check)
  dnsLookupMock = mock.method(dns.promises, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }])
  transportHandler = () => mockResponse(200)
  transport = mockPinnedTransport((url, opts) => transportHandler(url, opts))
})

afterEach(() => {
  globalThis.fetch = originalFetch
  transport?.restore()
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

    setTransport(async (url, opts) => {
      const method = opts?.method || 'GET'
      if (method === 'POST') return mockResponse(402, { 'payment-required': validHeader })
      return mockResponse(405, {}) // HEAD and GET both return 405
    })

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

    setTransport(async (url, opts) => {
      const method = opts?.method || 'GET'
      if (method === 'POST') return mockResponse(500, {})
      return mockResponse(405, {})
    })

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

    setTransport(async (url, opts) => {
      methods.push(opts?.method || 'GET')
      if (opts?.method === 'POST') return mockResponse(402, { 'payment-required': validHeader })
      return mockResponse(500, {})
    })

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

    setTransport(async (url, opts) => {
      const method = opts?.method || 'GET'
      if (method === 'POST') return mockResponse(402, { 'payment-required': validHeader })
      return mockResponse(405, {})
    })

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

    setTransport(async (url, opts) => {
      const method = opts?.method || 'GET'
      if (method === 'POST') {
        return mockResponse(402, {
          'www-authenticate': `L402 macaroon="${specCompliantMacaroon}", invoice="${longInvoice}"`,
        })
      }
      return mockResponse(405, {})
    })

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

    setTransport(async (url, opts) => {
      const method = opts?.method || 'GET'
      if (method === 'POST') {
        return mockResponse(402, {
          'www-authenticate': `Payment id="test-123" realm="mpp-test" method="tempo" intent="charge" request="${requestB64}"`,
        })
      }
      return mockResponse(405, {})
    })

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
    setTransport(async () => mockResponse(406, {}))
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

    setTransport(async (url, opts) => {
      seenBody = opts?.body
      seenContentType = opts?.headers?.['Content-Type']
      if (opts?.body === JSON.stringify({ input: { domains: ['example.com'] } })) {
        return mockResponse(402, { 'payment-required': validHeader })
      }
      return mockResponse(400, {})
    })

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

    setTransport(async () => mockResponse(402, { 'x-vercel-error': 'DEPLOYMENT_DISABLED' }))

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

// ─── Issue #335: l402_compliant derivation & x402 repeat-check preservation ──

describe('L402 l402_compliant derivation in health checker (#335)', () => {
  const VALID_BOLT11 = 'lnbc20u1p3y0x3hpp5743k2g0fsqqxj7n8qzuhns5gmkk4djeejk3wkp64ppevgekvc0jsdqcve5kzar2v9nr5gpqd4hkuetesp5ez2g297jduwc20t6lmqlsg3man0vf2jfd8ar9fh8fhn2g8yttfkqxqy9gcqcqzys9qrsgqrzjqtx3k77yrrav9hye7zar2rtqlfkytl094dsp0ms5majzth6gt7ca6uhdkxl983uywgqqqqlgqqqvx5qqjqrzjqd98kxkpyw0l9tyy8r8q57k7zpy9zjmh6sez752wj6gcumqnj3yxzhdsmg6qq56utgqqqqqqqqqqqeqqjq7jd56882gtxhrjm03c93aacyfy306m4fq0tskf83c0nmet8zc2lxyyg3saz8x6vwcp26xnrlagf9semau3qm2glysp7sv95693fphvsp54l567'
  const MATCHING_HASH = Buffer.from('f5636521e98000697a6700b979c288ddad56cb3995a2eb07550872c466ccc3e5', 'hex')
  const MISMATCHED_HASH = Buffer.alloc(32, 0xFF)
  const TOKEN_ID = Buffer.alloc(32, 0x42)
  const SIG = Buffer.alloc(32, 0xAA)

  function buildL402Id(paymentHash) {
    const id = Buffer.alloc(66)
    id.writeUInt16BE(0, 0)
    paymentHash.copy(id, 2)
    TOKEN_ID.copy(id, 34)
    return id
  }

  function buildV2(paymentHash) {
    const id = buildL402Id(paymentHash)
    return Buffer.concat([
      Buffer.from([0x02, 0x02, id.length]),
      id,
      Buffer.from([0x00, 0x06, SIG.length]),
      SIG,
      Buffer.from([0x00]),
    ]).toString('base64')
  }

  function buildV1(paymentHash) {
    const id = buildL402Id(paymentHash)
    const version = Buffer.alloc(4)
    version.writeUInt32BE(1, 0)
    return Buffer.concat([version, Buffer.from([id.length]), id, SIG]).toString('base64')
  }

  function buildV0Text() {
    const mk = (tag, val) => {
      const content = `${tag} ${val}\n`
      return `${(content.length + 4).toString(16).padStart(4, '0')}${content}`
    }
    return Buffer.from(
      mk('location', 'test-loc') + mk('identifier', 'test-id') + mk('signature', 'A'.repeat(32))
    ).toString('base64')
  }

  const V2_MAC = buildV2(MATCHING_HASH)
  const V2_MISMATCH_MAC = buildV2(MISMATCHED_HASH)
  const V1_MAC = buildV1(MATCHING_HASH)
  const V0_MAC = buildV0Text()
  const JSON_MAC = Buffer.from(JSON.stringify({ id: 'abc', caveats: [], sig: 'deadbeef' })).toString('base64')
  const UNKNOWN_MAC = Buffer.from([0xFF, 0xFE, 0x00, ...Array(30).fill(0x42)]).toString('base64')

  function freshCycle() {
    return { hostLastProbe: new Map(), checkedThisCycle: new Set() }
  }

  for (const [format, macaroon, expectedCompliant, expectedLnget] of [
    ['v2_tlv', V2_MAC, 1, 1],
    ['v1_binary', V1_MAC, 1, 0],
    ['v0_text', V0_MAC, 0, 0],
    ['json', JSON_MAC, 0, 0],
    ['unknown', UNKNOWN_MAC, 0, 0],
  ]) {
    it(`persists l402_compliant=${expectedCompliant} for ${format} without degrading health_status`, async () => {
      const svc = insertTestService({ protocol: 'L402' })
      setTransport(async () => mockResponse(402, {
        'www-authenticate': `L402 macaroon="${macaroon}", invoice="${VALID_BOLT11}"`,
      }))

      const res = await checkService({
        ...svc,
        latency_p50_ms: null,
        consecutive_failures: 0,
        x402_payment_valid: null,
      }, { cycleState: freshCycle() })

      assert.equal(res.healthStatus, 'healthy', `${format} must remain healthy (format-only metadata)`)
      const updated = getService(svc.id)
      assert.equal(updated.l402_format, format)
      assert.equal(updated.l402_compliant, expectedCompliant)
      assert.equal(updated.lnget_compatible, expectedLnget)
      assert.equal(updated.l402_degrade_reason, null)
    })
  }

  it('persists l402_compliant=null for non-402 L402 responses and for x402/MPP services', async () => {
    const l402Down = insertTestService({ protocol: 'L402' })
    setTransport(async () => mockResponse(500, {}))
    await checkService({ ...l402Down, latency_p50_ms: null, consecutive_failures: 0, x402_payment_valid: null }, { cycleState: freshCycle() })
    assert.equal(getService(l402Down.id).l402_compliant, null)
    assert.equal(getService(l402Down.id).l402_format, null)

    const x402Svc = insertTestService({ protocol: 'x402' })
    setTransport(async () => mockResponse(402, { 'payment-required': makePaymentHeader() }))
    await checkService({ ...x402Svc, latency_p50_ms: null, consecutive_failures: 0, x402_payment_valid: null }, { cycleState: freshCycle() })
    assert.equal(getService(x402Svc.id).l402_compliant, null)

    const mppSvc = insertTestService({ protocol: 'MPP' })
    const requestB64 = Buffer.from('{}').toString('base64url')
    setTransport(async () => mockResponse(402, {
      'www-authenticate': `Payment id="test-1" realm="mpp-test" method="tempo" intent="charge" request="${requestB64}"`,
    }))
    await checkService({ ...mppSvc, latency_p50_ms: null, consecutive_failures: 0, x402_payment_valid: null }, { cycleState: freshCycle() })
    assert.equal(getService(mppSvc.id).l402_compliant, null)
  })

  it('populates l402_compliant via POST fallback for L402 endpoints', async () => {
    const svc = insertTestService({ protocol: 'L402' })
    setTransport(async (_url, opts) => {
      if (opts?.method === 'POST') {
        return mockResponse(402, {
          'www-authenticate': `L402 macaroon="${JSON_MAC}", invoice="${VALID_BOLT11}"`,
        })
      }
      return mockResponse(405, {})
    })

    const res = await checkService({
      ...svc,
      latency_p50_ms: null,
      consecutive_failures: 0,
      x402_payment_valid: null,
    }, { cycleState: freshCycle() })

    assert.equal(res.healthStatus, 'healthy')
    const updated = getService(svc.id)
    assert.equal(updated.http_method, 'POST')
    assert.equal(updated.l402_format, 'json')
    assert.equal(updated.l402_compliant, 0)
  })

  it('payment-hash mismatch on v2_tlv persists l402_compliant=1, health_status=degraded, and l402_degrade_reason', async () => {
    const svc = insertTestService({ protocol: 'L402' })
    setTransport(async () => mockResponse(402, {
      'www-authenticate': `L402 macaroon="${V2_MISMATCH_MAC}", invoice="${VALID_BOLT11}"`,
    }))

    const res = await checkService({
      ...svc,
      latency_p50_ms: null,
      consecutive_failures: 0,
      x402_payment_valid: null,
    }, { cycleState: freshCycle() })

    assert.equal(res.healthStatus, 'degraded')
    const updated = getService(svc.id)
    assert.equal(updated.health_status, 'degraded')
    assert.equal(updated.l402_format, 'v2_tlv')
    assert.equal(updated.l402_compliant, 1)
    assert.ok(updated.l402_degrade_reason && updated.l402_degrade_reason.includes('payment hash'))
  })
})

describe('x402 repeat-check preservation of facilitator reachability and asset known (#335)', () => {
  function freshCycle() {
    return { hostLastProbe: new Map(), checkedThisCycle: new Set() }
  }

  function makePayloadWithFacilitator(facilitatorUrl) {
    return {
      x402Version: 1,
      accepts: [{
        payTo: '0x1234567890abcdef1234567890abcdef12345678',
        asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
        network: 'eip155:8453',
        maxAmountRequired: '1000000',
        extra: { facilitatorUrl },
      }],
    }
  }

  it('SWEEP_SQL selects x402_facilitator_reachable and x402_asset_known', () => {
    assert.ok(SWEEP_SQL.includes('x402_facilitator_reachable'), 'SWEEP_SQL must select x402_facilitator_reachable')
    assert.ok(SWEEP_SQL.includes('x402_asset_known'), 'SWEEP_SQL must select x402_asset_known')
  })

  it('V1 JSON responseBody re-validates on repeat sweep and preserves x402_facilitator_reachable=1 and x402_asset_known=1', async () => {
    const svc = insertTestService({ protocol: 'x402' })
    const facUrl = `https://fac-v1-${svc.id}.example.com/verify`
    const facHost = new URL(facUrl).hostname
    const v1Body = JSON.stringify(makePayloadWithFacilitator(facUrl))

    setTransport(async (url, opts) => {
      if (new URL(url).hostname === facHost) {
        assert.equal(opts.method, 'HEAD')
        return mockResponse(200, {})
      }
      if (opts?.method === 'HEAD') return mockResponse(405, {})
      return mockResponse(402, { 'content-type': 'application/json' }, v1Body)
    })

    // First sweep: populates all x402 columns
    await checkService({
      ...svc,
      latency_p50_ms: null,
      consecutive_failures: 0,
      x402_payment_valid: null,
      x402_facilitator_reachable: null,
      x402_asset_known: null,
    }, { cycleState: freshCycle() })

    const afterFirst = getService(svc.id)
    assert.equal(afterFirst.x402_payment_valid, 1)
    assert.equal(afterFirst.x402_facilitator_reachable, 1)
    assert.equal(afterFirst.x402_asset_known, 1)

    // Repeat sweep loaded through sweepCandidates() (exact production SWEEP_SQL projection)
    const candidate = sweepCandidates().find(r => r.id === svc.id)
    assert.ok(candidate, 'service should appear in sweepCandidates()')
    await checkService(candidate, { cycleState: freshCycle() })

    const afterSecond = getService(svc.id)
    assert.equal(afterSecond.x402_payment_valid, 1)
    assert.equal(afterSecond.x402_facilitator_reachable, 1, 'repeat V1 check must NOT wipe x402_facilitator_reachable')
    assert.equal(afterSecond.x402_asset_known, 1, 'repeat V1 check must NOT wipe x402_asset_known')

    // Even if DB previously had wiped NULLs alongside x402_payment_valid=1, V1 body in memory re-validates
    await checkService({
      ...candidate,
      x402_payment_valid: 1,
      x402_facilitator_reachable: null,
      x402_asset_known: null,
    }, { cycleState: freshCycle() })

    const afterRecovery = getService(svc.id)
    assert.equal(afterRecovery.x402_facilitator_reachable, 1, 'V1 body in memory must re-validate instead of taking fast-path')
    assert.equal(afterRecovery.x402_asset_known, 1, 'V1 body in memory must re-validate assetKnown')
  })

  it('HEAD-402 repeat probe takes fast-path and preserves x402_facilitator_reachable=1 and x402_asset_known=1', async () => {
    const svc = insertTestService({ protocol: 'x402' })
    const facUrl = `https://fac-head-${svc.id}.example.com/verify`
    const facHost = new URL(facUrl).hostname
    const encodedHeader = Buffer.from(JSON.stringify(makePayloadWithFacilitator(facUrl))).toString('base64')
    let getCount = 0

    setTransport(async (url, opts) => {
      if (new URL(url).hostname === facHost) {
        assert.equal(opts.method, 'HEAD')
        return mockResponse(200, {})
      }
      if (opts?.method === 'HEAD') return mockResponse(402, {}) // HEAD 402 without PAYMENT-REQUIRED header
      getCount++
      return mockResponse(402, { 'payment-required': encodedHeader })
    })

    // First sweep: x402_payment_valid is null, so buildProtocolFields runs GET retry and measures facilitator + asset
    await checkService({
      ...svc,
      latency_p50_ms: null,
      consecutive_failures: 0,
      x402_payment_valid: null,
      x402_facilitator_reachable: null,
      x402_asset_known: null,
    }, { cycleState: freshCycle() })

    const afterFirst = getService(svc.id)
    assert.equal(afterFirst.x402_payment_valid, 1)
    assert.equal(afterFirst.x402_facilitator_reachable, 1)
    assert.equal(afterFirst.x402_asset_known, 1)
    assert.equal(getCount, 1, 'first HEAD-402 check should do one GET retry to validate headers')

    // Second sweep via sweepCandidates(): HEAD-402 takes cached fast-path (no GET) and preserves measured flags
    const candidate = sweepCandidates().find(r => r.id === svc.id)
    assert.ok(candidate, 'service should appear in sweepCandidates()')
    await checkService(candidate, { cycleState: freshCycle() })

    assert.equal(getCount, 1, 'repeat HEAD-402 check should stay on fast-path without extra GET')
    const afterSecond = getService(svc.id)
    assert.equal(afterSecond.x402_payment_valid, 1)
    assert.equal(afterSecond.x402_facilitator_reachable, 1, 'HEAD-402 fast-path must preserve x402_facilitator_reachable')
    assert.equal(afterSecond.x402_asset_known, 1, 'HEAD-402 fast-path must preserve x402_asset_known')
  })
})

describe('Issue #558 health checker hardening: waitForHost, DNS timeout, timeoutMs, body cancel, batched writes, emergency prune', () => {
  it('waitForHost reserves distinct >=1000ms slots atomically for concurrent callers on the same host', async () => {
    const map = new Map()
    const completions = []
    const t0 = Date.now()
    // Keep event loop alive during standalone unref'd waitForHost timer test
    const keepAlive = setInterval(() => {}, 250)
    try {
      const run = async (label) => {
        await waitForHost('concurrent.example.test', { hostLastProbeMap: map })
        completions.push({ label, at: Date.now() - t0 })
      }
      await Promise.all([run('a'), run('b')])
    } finally {
      clearInterval(keepAlive)
    }
    assert.equal(completions.length, 2)
    assert.ok(
      completions[1].at - completions[0].at >= 950,
      `expected >=950ms gap between concurrent same-host probes, got ${JSON.stringify(completions)}`
    )
  })

  it('resolveAndCheck times out hung DNS lookup cleanly without unhandled rejections', async () => {
    let rejectLate
    dnsLookupMock.mock.restore()
    dnsLookupMock = mock.method(dns.promises, 'lookup', () => new Promise((_res, rej) => { rejectLate = rej }))

    let unhandled = false
    const onUnhandled = () => { unhandled = true }
    process.on('unhandledRejection', onUnhandled)
    const keepAlive = setInterval(() => {}, 50)
    try {
      const start = Date.now()
      const reason = await resolveAndCheck('https://hung-dns.example.test/api', { timeoutMs: 40 })
      const elapsed = Date.now() - start
      assert.ok(reason && reason.includes('ETIMEDOUT'), `expected ETIMEDOUT block reason, got: ${reason}`)
      assert.ok(elapsed < 500, `expected bounded DNS timeout, took ${elapsed}ms`)

      // Late rejection of underlying lookup promise must not trigger unhandledRejection
      rejectLate?.(new Error('late ENOTFOUND'))
      await new Promise(r => setTimeout(r, 20))
      assert.equal(unhandled, false, 'late DNS rejection must not cause unhandledRejection')
    } finally {
      clearInterval(keepAlive)
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('probeEndpoint cancels unread bodies on discarded HEAD, redirect, hosting-error, and non-402 responses', async () => {
    let destroys = 0

    // 1. Discarded HEAD (200) -> GET (200 non-402) => both bodies destroyed
    setTransport(async () => ({
      status: 200,
      headers: {},
      body: 'unused',
      onDestroy: () => { destroys++ },
    }))
    await probeEndpoint('https://cancel-test.example.test/api', { timeoutMs: 5000 })
    assert.equal(destroys, 2, 'discarded HEAD and non-402 GET bodies must both be destroyed')

    // 2. Redirect + hosting-disabled 402 => both bodies destroyed
    destroys = 0
    let hop = 0
    setTransport(async (_url, opts) => {
      if (opts?.method === 'HEAD') {
        if (hop === 0) {
          hop++
          return {
            status: 302,
            headers: { location: 'https://cancel-test.example.test/v2' },
            body: '',
            onDestroy: () => { destroys++ },
          }
        }
        return {
          status: 402,
          headers: { 'x-vercel-error': 'DEPLOYMENT_DISABLED' },
          body: '',
          onDestroy: () => { destroys++ },
        }
      }
      return { status: 200, headers: {}, body: '', onDestroy: () => { destroys++ } }
    })
    const r = await probeEndpoint('https://cancel-test.example.test/v1', { timeoutMs: 5000 })
    assert.ok(r.errorMessage?.includes('hosting disabled'))
    assert.equal(destroys, 2, 'redirect and hosting-error response bodies must be destroyed')
  })

  it('HealthWriteBuffer batches writes, isolates a deleted FK service without rolling back siblings, and stops cleanly', () => {
    const svcGood1 = insertTestService({ protocol: 'x402' })
    const svcGood2 = insertTestService({ protocol: 'x402' })
    const deletedId = `${TEST_PREFIX}-deleted-missing`

    const buf = createHealthWriteBuffer({ maxSize: 10, flushIntervalMs: 60_000 })
    try {
      const baseFields = {
        checkStatus: 'healthy',
        healthStatus: 'healthy',
        httpStatus: 402,
        responseTimeMs: 45,
        errorMessage: null,
        consecutiveFailures: 0,
        consecutiveLatencySpikes: 0,
        historicalP50: null,
        registeredAt: '2026-01-01 00:00:00',
      }
      buf.enqueue(svcGood1.id, baseFields)
      buf.enqueue(deletedId, baseFields)
      buf.enqueue(svcGood2.id, baseFields)

      // Before flush: nothing committed yet
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM health_checks WHERE service_id = ?').get(svcGood1.id).c, 0)

      const flushed = buf.flush()
      assert.equal(flushed, 3)

      // Both valid siblings persisted despite FK error on deletedId
      assert.equal(getService(svcGood1.id).health_status, 'healthy')
      assert.equal(getService(svcGood2.id).health_status, 'healthy')
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM health_checks WHERE service_id = ?').get(svcGood1.id).c, 1)
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM health_checks WHERE service_id = ?').get(svcGood2.id).c, 1)
    } finally {
      buf.stop()
    }

    // Late enqueue after stop() is ignored
    buf.enqueue(svcGood1.id, {
      checkStatus: 'down',
      healthStatus: 'down',
      httpStatus: 500,
      responseTimeMs: 45,
      errorMessage: null,
      consecutiveFailures: 3,
      consecutiveLatencySpikes: 0,
      historicalP50: null,
      registeredAt: '2026-01-01 00:00:00',
    })
    assert.equal(buf.flush(), 0)
    assert.equal(getService(svcGood1.id).health_status, 'healthy')
  })

  it('checkDiskSpace >90% emergency prune uses chunked delete and bounded incremental_vacuum(1000) rather than unbounded incremental_vacuum', async () => {
    const svc = insertTestService({ protocol: 'x402' })
    db.prepare(`
      INSERT INTO health_checks (service_id, checked_at, status, response_time_ms, http_status)
      VALUES (?, datetime('now', '-5 days'), 'healthy', 100, 402)
    `).run(svc.id)

    const pragmas = []
    const origPragma = db.pragma.bind(db)
    const pragmaMock = mock.method(db, 'pragma', (sql, opts) => {
      pragmas.push(String(sql))
      return origPragma(sql, opts)
    })
    const warnMock = mock.method(console, 'warn', () => {})
    try {
      const verdict = await checkDiskSpace({
        statfsFn: async () => ({ blocks: 1000, bfree: 50, bsize: 4096 }), // 95% full
        database: db,
      })
      assert.equal(verdict, 'skip')
      assert.equal(
        db.prepare('SELECT COUNT(*) AS c FROM health_checks WHERE service_id = ?').get(svc.id).c,
        0,
        'emergency prune must delete old health_checks'
      )
      assert.ok(
        !pragmas.includes('incremental_vacuum'),
        `must not invoke unbounded PRAGMA incremental_vacuum, saw: ${JSON.stringify(pragmas)}`
      )
    } finally {
      pragmaMock.mock.restore()
      warnMock.mock.restore()
    }
  })
})

describe('x402 invalid-challenge degradation, HEAD 402 recovery, and GET retry guards (#642)', () => {
  function freshCycle() {
    return { hostLastProbe: new Map(), checkedThisCycle: new Set() }
  }

  function makeV2PaymentHeader() {
    const payload = {
      x402Version: 2,
      accepts: [{
        scheme: 'exact',
        network: 'eip155:8453',
        amount: '10000',
        asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        payTo: '0x1234567890abcdef1234567890abcdef12345678',
      }],
    }
    return Buffer.from(JSON.stringify(payload)).toString('base64')
  }

  function makeV1PaymentBody() {
    return JSON.stringify({
      x402Version: 1,
      accepts: [{
        scheme: 'exact',
        network: 'eip155:8453',
        maxAmountRequired: '10000',
        asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
        payTo: '0x1234567890abcdef1234567890abcdef12345678',
      }],
    })
  }

  it('degrades x402 HTTP 402 with empty accepts: [] while keeping valid x402 v1 and v2 Base USDC challenges healthy', async () => {
    // 1. Invalid challenge: {"x402Version":2,"accepts":[],"error":"Path not configured for x402 payment"}
    const invalidSvc = insertTestService({ protocol: 'x402' })
    const emptyAcceptsBody = JSON.stringify({
      x402Version: 2,
      accepts: [],
      error: 'Path not configured for x402 payment',
    })
    setTransport(async (_url, opts) => {
      if (opts?.method === 'HEAD') return mockResponse(405, {})
      return mockResponse(402, { 'content-type': 'application/json' }, emptyAcceptsBody)
    })

    const invalidRes = await checkService({
      ...invalidSvc,
      latency_p50_ms: null,
      consecutive_failures: 0,
      x402_payment_valid: null,
    }, { cycleState: freshCycle() })

    assert.equal(invalidRes.healthStatus, 'degraded')
    const invalidRow = getService(invalidSvc.id)
    assert.equal(invalidRow.health_status, 'degraded')
    assert.equal(invalidRow.x402_payment_valid, 0)
    assert.equal(invalidRow.l402_degrade_reason, null)

    const invalidCheck = db.prepare(
      'SELECT status, http_status, error_message FROM health_checks WHERE service_id = ? ORDER BY id DESC LIMIT 1'
    ).get(invalidSvc.id)
    assert.equal(invalidCheck.status, 'degraded')
    assert.equal(invalidCheck.http_status, 402)
    assert.equal(invalidCheck.error_message, null)

    // 2. Valid x402 v2 Base USDC challenge in PAYMENT-REQUIRED header remains healthy
    const v2Svc = insertTestService({ protocol: 'x402' })
    const v2Header = makeV2PaymentHeader()
    setTransport(async () => mockResponse(402, { 'payment-required': v2Header }))

    const v2Res = await checkService({
      ...v2Svc,
      latency_p50_ms: null,
      consecutive_failures: 0,
      x402_payment_valid: null,
    }, { cycleState: freshCycle() })

    assert.equal(v2Res.healthStatus, 'healthy')
    const v2Row = getService(v2Svc.id)
    assert.equal(v2Row.health_status, 'healthy')
    assert.equal(v2Row.x402_payment_valid, 1)
    assert.equal(v2Row.l402_degrade_reason, null)
    const v2Check = db.prepare(
      'SELECT status, error_message FROM health_checks WHERE service_id = ? ORDER BY id DESC LIMIT 1'
    ).get(v2Svc.id)
    assert.equal(v2Check.status, 'healthy')
    assert.equal(v2Check.error_message, null)

    // 3. Valid x402 v1 Base USDC challenge in JSON response body remains healthy
    const v1Svc = insertTestService({ protocol: 'x402' })
    const v1Body = makeV1PaymentBody()
    setTransport(async (_url, opts) => {
      if (opts?.method === 'HEAD') return mockResponse(405, {})
      return mockResponse(402, { 'content-type': 'application/json' }, v1Body)
    })

    const v1Res = await checkService({
      ...v1Svc,
      latency_p50_ms: null,
      consecutive_failures: 0,
      x402_payment_valid: null,
    }, { cycleState: freshCycle() })

    assert.equal(v1Res.healthStatus, 'healthy')
    const v1Row = getService(v1Svc.id)
    assert.equal(v1Row.health_status, 'healthy')
    assert.equal(v1Row.x402_payment_valid, 1)
    const v1Check = db.prepare(
      'SELECT status, error_message FROM health_checks WHERE service_id = ? ORDER BY id DESC LIMIT 1'
    ).get(v1Svc.id)
    assert.equal(v1Check.status, 'healthy')
    assert.equal(v1Check.error_message, null)
  })

  it('HEAD 402 without header starting with x402_payment_valid=0 re-runs GET retry and recovers to healthy/1 while preserving x402_payment_valid=1 fast-path', async () => {
    const svc = insertTestService({ protocol: 'x402' })
    db.prepare("UPDATE services SET health_status = 'degraded', x402_payment_valid = 0 WHERE id = ?").run(svc.id)

    const validHeader = makeV2PaymentHeader()
    let getCount = 0
    setTransport(async (_url, opts) => {
      if (opts?.method === 'HEAD') return mockResponse(402, {})
      getCount++
      return mockResponse(402, { 'payment-required': validHeader })
    })

    // First check starts from x402_payment_valid = 0 -> must NOT take cached fast-path
    const recovered = await checkService({
      ...svc,
      latency_p50_ms: null,
      consecutive_failures: 0,
      x402_payment_valid: 0,
      x402_facilitator_reachable: null,
      x402_asset_known: null,
    }, { cycleState: freshCycle() })

    assert.equal(getCount, 1, 'HEAD 402 with x402_payment_valid=0 must execute GET retry')
    assert.equal(recovered.healthStatus, 'healthy')
    const afterRecovery = getService(svc.id)
    assert.equal(afterRecovery.health_status, 'healthy')
    assert.equal(afterRecovery.x402_payment_valid, 1)
    const checkRow = db.prepare(
      'SELECT status FROM health_checks WHERE service_id = ? ORDER BY id DESC LIMIT 1'
    ).get(svc.id)
    assert.equal(checkRow.status, 'healthy')

    // Second check starts from x402_payment_valid = 1 -> must take cached fast-path (zero extra GET)
    const candidate = sweepCandidates().find(r => r.id === svc.id)
    assert.ok(candidate, 'recovered service should appear in sweepCandidates()')
    const second = await checkService(candidate, { cycleState: freshCycle() })
    assert.equal(getCount, 1, 'HEAD 402 with x402_payment_valid=1 must remain on zero-extra-GET fast-path')
    assert.equal(second.healthStatus, 'healthy')
    assert.equal(getService(svc.id).x402_payment_valid, 1)
  })

  it('redirected HEAD 402 runs GET retry against result.finalUrl, and non-GET (PUT/DELETE/POST-promoted) x402 services never run a GET retry', async () => {
    // 1. Redirected HEAD 402 -> GET retry must hit finalUrl, not pre-redirect service.url
    const origUrl = `https://${testId()}-orig.example.com/v1/resource`
    const finalUrl = `https://${testId()}-final.example.com/v2/resource`
    const redirectSvc = insertTestService({ protocol: 'x402', url: origUrl })
    const validHeader = makeV2PaymentHeader()
    const calls = []

    setTransport(async (url, opts) => {
      const method = opts?.method || 'GET'
      calls.push({ method, url })
      if (url === origUrl) {
        return mockResponse(302, { location: finalUrl })
      }
      if (url === finalUrl && method === 'HEAD') {
        return mockResponse(402, {}) // headerless HEAD 402 at finalUrl
      }
      if (url === finalUrl && method === 'GET') {
        return mockResponse(402, { 'payment-required': validHeader })
      }
      return mockResponse(500, {})
    })

    const redirectRes = await checkService({
      ...redirectSvc,
      latency_p50_ms: null,
      consecutive_failures: 0,
      x402_payment_valid: null,
    }, { cycleState: freshCycle() })

    assert.equal(redirectRes.healthStatus, 'healthy')
    const redirectRow = getService(redirectSvc.id)
    assert.equal(redirectRow.health_status, 'healthy')
    assert.equal(redirectRow.x402_payment_valid, 1)
    assert.deepEqual(
      calls.filter(c => c.method === 'GET'),
      [{ method: 'GET', url: finalUrl }],
      'GET retry must target result.finalUrl instead of pre-redirect service.url'
    )

    // 2. PUT and DELETE x402 services must NOT trigger a GET retry
    for (const nonGetMethod of ['PUT', 'DELETE']) {
      const svc = insertTestService({ protocol: 'x402', http_method: nonGetMethod })
      const seenMethods = []
      setTransport(async (_url, opts) => {
        seenMethods.push(opts?.method || 'GET')
        return mockResponse(402, {}, '')
      })

      const res = await checkService({
        ...svc,
        http_method: nonGetMethod,
        latency_p50_ms: null,
        consecutive_failures: 0,
        x402_payment_valid: null,
      }, { cycleState: freshCycle() })

      assert.deepEqual(seenMethods, [nonGetMethod], `${nonGetMethod} service must not execute a GET retry`)
      assert.equal(res.healthStatus, 'degraded')
      assert.equal(getService(svc.id).x402_payment_valid, 0)
    }

    // 3. POST-promoted probe result (methodUsed='POST' on a service with http_method='GET') must NOT execute a GET retry
    let fetchCalled = false
    setTransport(async () => {
      fetchCalled = true
      return mockResponse(402, { 'payment-required': validHeader })
    })
    const postPromotedFields = await buildProtocolFields(
      'x402',
      { protocol: null, valid: false, details: {} },
      {
        httpStatus: 402,
        errorMessage: null,
        methodUsed: 'POST',
        finalUrl: 'https://post-promoted.example.com/api',
        paymentRequired: null,
        responseBody: null,
        detection: [],
      },
      { url: 'https://post-promoted.example.com/api', http_method: 'GET', x402_payment_valid: null }
    )
    assert.equal(fetchCalled, false, 'POST-promoted response must not execute a GET retry')
    assert.equal(postPromotedFields.x402PaymentValid, 0)
  })
})

describe('checkFacilitatorReachable SSRF redirect protection (#677)', () => {
  it('blocks 302 redirects to 127.0.0.1, router.railway.internal, and file:///etc/passwd on real sockets while allowing public redirects', async () => {
    transport.restore()
    const checkerMod = await import('../src/health/checker.js')
    assert.equal(typeof checkerMod.checkFacilitatorReachable, 'function', 'checkFacilitatorReachable must be exported')
    const { checkFacilitatorReachable } = checkerMod

    let victimHits = 0
    const victimServer = http.createServer((_req, res) => {
      victimHits++
      res.writeHead(200)
      res.end('internal-secret')
    })

    let targetHits = 0
    const publicTargetServer = http.createServer((_req, res) => {
      targetHits++
      res.writeHead(200)
      res.end('public-ok')
    })

    let nextLocation = null
    let redirectorHits = 0
    const redirectorServer = http.createServer((_req, res) => {
      redirectorHits++
      res.writeHead(302, { Location: nextLocation })
      res.end()
    })

    await new Promise((resolve) => victimServer.listen(0, '127.0.0.1', resolve))
    await new Promise((resolve) => publicTargetServer.listen(0, '127.0.0.1', resolve))
    await new Promise((resolve) => redirectorServer.listen(0, '127.0.0.1', resolve))

    const victimPort = victimServer.address().port
    const targetPort = publicTargetServer.address().port
    const redirectorPort = redirectorServer.address().port

    dnsLookupMock.mock.restore()
    dnsLookupMock = mock.method(dns.promises, 'lookup', async (host) => {
      if (host.startsWith('fac-redir-')) return [{ address: '203.0.113.10', family: 4 }]
      if (host.startsWith('fac-pub-')) return [{ address: '203.0.113.20', family: 4 }]
      throw Object.assign(new Error(`ENOTFOUND ${host}`), { code: 'ENOTFOUND' })
    })

    const remapIps = new Map([
      ['203.0.113.10', '127.0.0.1'],
      ['203.0.113.20', '127.0.0.1'],
    ])
    const origHttpRequest = http.request
    const seenPinnedIps = []
    const httpReqMock = mock.method(http, 'request', (opts, cb) => {
      const origLookup = opts.lookup
      assert.equal(typeof origLookup, 'function', 'facilitator check must use pinned lookup')
      const wrappedOpts = {
        ...opts,
        lookup: (host, lOpts, lCb) => {
          const cbFn = typeof lOpts === 'function' ? lOpts : lCb
          const optsArg = typeof lOpts === 'function' ? {} : lOpts
          origLookup(host, optsArg, (err, addrOrList, family) => {
            if (err) return cbFn(err)
            if (Array.isArray(addrOrList)) {
              for (const rec of addrOrList) seenPinnedIps.push(rec.address)
              return cbFn(
                null,
                addrOrList.map((rec) => (remapIps.has(rec.address) ? { address: remapIps.get(rec.address), family: 4 } : rec))
              )
            }
            seenPinnedIps.push(addrOrList)
            if (remapIps.has(addrOrList)) return cbFn(null, remapIps.get(addrOrList), 4)
            return cbFn(null, addrOrList, family)
          })
        },
      }
      return origHttpRequest.call(http, wrappedOpts, cb)
    })

    const runId = Date.now()
    try {
      // 1. 302 -> http://127.0.0.1:<victimPort>/secret
      redirectorHits = 0
      victimHits = 0
      nextLocation = `http://127.0.0.1:${victimPort}/secret`
      const loopbackReachable = await checkFacilitatorReachable(`http://fac-redir-${runId}-1.example.test:${redirectorPort}/start`)
      assert.ok(redirectorHits >= 1, 'must hit real local redirector server')
      assert.equal(victimHits, 0, 'must NEVER follow redirect to 127.0.0.1 victim server')
      assert.equal(loopbackReachable, false)

      // 2. 302 -> http://router.railway.internal/secret
      redirectorHits = 0
      victimHits = 0
      nextLocation = 'http://router.railway.internal/secret'
      const internalReachable = await checkFacilitatorReachable(`http://fac-redir-${runId}-2.example.test:${redirectorPort}/start`)
      assert.ok(redirectorHits >= 1, 'must hit real local redirector server')
      assert.equal(victimHits, 0)
      assert.equal(internalReachable, false)

      // 3. 302 -> file:///etc/passwd
      redirectorHits = 0
      victimHits = 0
      nextLocation = 'file:///etc/passwd'
      const fileReachable = await checkFacilitatorReachable(`http://fac-redir-${runId}-3.example.test:${redirectorPort}/start`)
      assert.ok(redirectorHits >= 1, 'must hit real local redirector server')
      assert.equal(victimHits, 0)
      assert.equal(fileReachable, false)

      // 4. 302 -> valid public target
      redirectorHits = 0
      targetHits = 0
      nextLocation = `http://fac-pub-${runId}.example.test:${targetPort}/ok`
      const publicReachable = await checkFacilitatorReachable(`http://fac-redir-${runId}-4.example.test:${redirectorPort}/start`)
      assert.ok(redirectorHits >= 1)
      assert.equal(targetHits, 1)
      assert.equal(publicReachable, true)
      assert.ok(seenPinnedIps.includes('203.0.113.10'))
      assert.ok(seenPinnedIps.includes('203.0.113.20'))

      // 5. Aborted signal does not poison facilitatorCache
      const cacheTestUrl = `http://fac-redir-${runId}-5.example.test:${redirectorPort}/start`
      const ac = new AbortController()
      ac.abort()
      const abortedRes = await checkFacilitatorReachable(cacheTestUrl, { signal: ac.signal })
      assert.equal(abortedRes, false)
      const afterAbortRes = await checkFacilitatorReachable(cacheTestUrl)
      assert.equal(afterAbortRes, true, 'aborted probe must not poison facilitatorCache')
    } finally {
      httpReqMock.mock.restore()
      await new Promise((resolve) => victimServer.close(resolve))
      await new Promise((resolve) => publicTargetServer.close(resolve))
      await new Promise((resolve) => redirectorServer.close(resolve))
    }
  })
})

describe('Issue #679 — IP-pinned performHttpCheck/GET retry, hostingErrorFor plain headers, and facilitator caps', () => {
  it('hostingErrorFor flags 402 + x-vercel-error on both plain Node header objects and Fetch Headers', () => {
    assert.equal(
      hostingErrorFor({ status: 402, headers: { 'x-vercel-error': 'DEPLOYMENT_DISABLED' } }),
      'hosting disabled (x-vercel-error: DEPLOYMENT_DISABLED)',
    )
    assert.equal(
      hostingErrorFor({ status: 402, headers: { 'X-Vercel-Error': 'DEPLOYMENT_DISABLED' } }),
      'hosting disabled (x-vercel-error: DEPLOYMENT_DISABLED)',
    )
    assert.equal(
      hostingErrorFor({ status: 402, headers: new Headers({ 'X-Vercel-Error': 'DEPLOYMENT_DISABLED' }) }),
      'hosting disabled (x-vercel-error: DEPLOYMENT_DISABLED)',
    )
    assert.equal(hostingErrorFor({ status: 402, headers: {} }), null)
  })

  it('performHttpCheck blocks TTL=0 DNS rebinding to 127.0.0.1 without contacting loopback server', async () => {
    transport.restore()
    const { performHttpCheck } = await import('../src/health/checker.js')
    const { wrapHttpRequestRemap } = await import('./helpers/pinned-transport.js')

    let victimHits = 0
    const victimServer = http.createServer((_req, res) => {
      victimHits++
      res.writeHead(200)
      res.end('secret')
    })
    let publicHits = 0
    const publicServer = http.createServer((_req, res) => {
      publicHits++
      res.writeHead(402, { 'PAYMENT-REQUIRED': makePaymentHeader() })
      res.end()
    })

    await new Promise((resolve) => victimServer.listen(0, '127.0.0.1', resolve))
    await new Promise((resolve) => publicServer.listen(0, '127.0.0.1', resolve))
    const victimPort = victimServer.address().port
    const publicPort = publicServer.address().port

    let dnsCalls = 0
    dnsLookupMock.mock.restore()
    dnsLookupMock = mock.method(dns.promises, 'lookup', async () => {
      dnsCalls++
      if (dnsCalls === 1) return [{ address: '203.0.113.10', family: 4 }]
      return [{ address: '127.0.0.1', family: 4 }]
    })

    globalThis.fetch = async (url, init) => {
      const records = await dns.promises.lookup(new URL(url).hostname, { all: true })
      const ip = records[0].address
      const parsed = new URL(url)
      return originalFetch(`http://${ip}:${parsed.port}${parsed.pathname}`, init)
    }

    const wrapped = wrapHttpRequestRemap(
      new Map([['203.0.113.10', '127.0.0.1']]),
      { portRemap: new Map([[victimPort, publicPort]]) }
    )
    try {
      const res = await performHttpCheck(`http://hc-rebind.example.test:${victimPort}/api`)
      assert.equal(victimHits, 0, 'performHttpCheck must never contact loopback server on TTL=0 rebind')
      assert.equal(dnsCalls, 1)
      assert.ok(publicHits >= 1)
      assert.equal(res.httpStatus, 402)
      assert.ok(res.paymentRequired)
    } finally {
      wrapped.restore()
      await new Promise((resolve) => victimServer.close(resolve))
      await new Promise((resolve) => publicServer.close(resolve))
    }
  })

  it('buildProtocolFields x402 GET retry blocks 127.0.0.1, router.railway.internal, and TTL=0 DNS rebinding', async () => {
    transport.restore()
    const { wrapHttpRequestRemap } = await import('./helpers/pinned-transport.js')

    let victimHits = 0
    const victimServer = http.createServer((_req, res) => {
      victimHits++
      res.writeHead(402, { 'PAYMENT-REQUIRED': makePaymentHeader() })
      res.end()
    })
    let publicHits = 0
    const publicServer = http.createServer((_req, res) => {
      publicHits++
      res.writeHead(402, { 'PAYMENT-REQUIRED': makePaymentHeader() })
      res.end()
    })

    await new Promise((resolve) => victimServer.listen(0, '127.0.0.1', resolve))
    await new Promise((resolve) => publicServer.listen(0, '127.0.0.1', resolve))
    const victimPort = victimServer.address().port
    const publicPort = publicServer.address().port

    try {
      // 1. Direct loopback URL in finalUrl / service.url must be blocked
      const loopbackFields = await buildProtocolFields(
        'x402',
        { protocol: null, valid: false, details: {} },
        {
          httpStatus: 402,
          errorMessage: null,
          methodUsed: 'GET',
          finalUrl: `http://127.0.0.1:${victimPort}/internal`,
          paymentRequired: null,
          responseBody: null,
          detection: [],
        },
        { url: `http://127.0.0.1:${victimPort}/internal`, http_method: 'GET', x402_payment_valid: null }
      )
      assert.equal(victimHits, 0, 'buildProtocolFields GET retry must block http://127.0.0.1/...')
      assert.equal(loopbackFields.x402PaymentValid, 0)

      // 2. Railway internal mesh hostname must be blocked without contacting anything
      let fetchCalls = 0
      globalThis.fetch = async () => {
        fetchCalls++
        return mockResponse(402, { 'payment-required': makePaymentHeader() })
      }
      const meshFields = await buildProtocolFields(
        'x402',
        { protocol: null, valid: false, details: {} },
        {
          httpStatus: 402,
          errorMessage: null,
          methodUsed: 'GET',
          finalUrl: 'http://router.railway.internal/paid',
          paymentRequired: null,
          responseBody: null,
          detection: [],
        },
        { url: 'http://router.railway.internal/paid', http_method: 'GET', x402_payment_valid: null }
      )
      assert.equal(fetchCalls, 0, 'buildProtocolFields GET retry must block http://router.railway.internal/...')
      assert.equal(meshFields.x402PaymentValid, 0)

      // 3. TTL=0 DNS rebind on GET retry must pin to public IP and never contact loopback victimServer
      let dnsCalls = 0
      dnsLookupMock.mock.restore()
      dnsLookupMock = mock.method(dns.promises, 'lookup', async () => {
        dnsCalls++
        if (dnsCalls === 1) return [{ address: '203.0.113.10', family: 4 }]
        return [{ address: '127.0.0.1', family: 4 }]
      })
      globalThis.fetch = async (url, init) => {
        const records = await dns.promises.lookup(new URL(url).hostname, { all: true })
        const ip = records[0].address
        const parsed = new URL(url)
        return originalFetch(`http://${ip}:${parsed.port}${parsed.pathname}`, init)
      }
      const wrapped = wrapHttpRequestRemap(
        new Map([['203.0.113.10', '127.0.0.1']]),
        { portRemap: new Map([[victimPort, publicPort]]) }
      )
      try {
        const rebindFields = await buildProtocolFields(
          'x402',
          { protocol: null, valid: false, details: {} },
          {
            httpStatus: 402,
            errorMessage: null,
            methodUsed: 'GET',
            finalUrl: `http://retry-rebind.example.test:${victimPort}/api`,
            paymentRequired: null,
            responseBody: null,
            detection: [],
          },
          { url: `http://retry-rebind.example.test:${victimPort}/api`, http_method: 'GET', x402_payment_valid: null }
        )
        assert.equal(victimHits, 0, 'GET retry must never contact loopback server on TTL=0 rebind')
        assert.equal(dnsCalls, 1)
        assert.equal(publicHits, 1)
        assert.equal(rebindFields.x402PaymentValid, 1)
      } finally {
        wrapped.restore()
      }
    } finally {
      await new Promise((resolve) => victimServer.close(resolve))
      await new Promise((resolve) => publicServer.close(resolve))
    }
  })

  it('caps probed facilitator URLs to <= 5 per check when given 50 unique URLs, and extractFacilitatorUrl rejects non-strings', async () => {
    transport.restore()
    const { extractFacilitatorUrl } = await import('../src/services/x402-utils.js')
    const checkerMod = await import('../src/health/checker.js')
    assert.equal(checkerMod.MAX_FACILITATOR_URLS_PER_CHECK, 5)
    assert.equal(typeof checkerMod.clearFacilitatorCache, 'function')
    checkerMod.clearFacilitatorCache()

    // extractFacilitatorUrl rejects non-strings and trims valid strings
    assert.equal(extractFacilitatorUrl({ extra: { facilitatorUrl: 12345 } }), null)
    assert.equal(extractFacilitatorUrl({ extra: { facilitatorUrl: { nested: true } } }), null)
    assert.equal(extractFacilitatorUrl({ extra: { facilitatorUrl: ['https://a.example'] } }), null)
    assert.equal(extractFacilitatorUrl({ extra: { facilitatorUrl: '   ' } }), null)
    assert.equal(extractFacilitatorUrl({ extra: { facilitatorUrl: '  https://fac.example.com/v1  ' } }), 'https://fac.example.com/v1')

    const accepts = Array.from({ length: 50 }, (_, i) => ({
      payTo: '0x1234567890abcdef1234567890abcdef12345678',
      asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
      network: 'eip155:8453',
      maxAmountRequired: '1000000',
      extra: { facilitatorUrl: `https://fac-${i}.example.com/verify` },
    }))
    const encodedHeader = Buffer.from(JSON.stringify({ x402Version: 2, accepts })).toString('base64')

    const probedHosts = []
    const httpsMock = mock.method(https, 'request', (opts, cb) => {
      probedHosts.push(opts.hostname)
      const req = new EventEmitter()
      req.write = () => true
      req.destroy = () => {}
      req.end = () => {
        const res = new EventEmitter()
        res.statusCode = 200
        res.headers = {}
        res.destroy = () => {}
        process.nextTick(() => {
          if (typeof cb === 'function') cb(res)
          else req.emit('response', res)
        })
      }
      return req
    })

    try {
      const fields = await buildProtocolFields(
        'x402',
        { protocol: 'x402', valid: true, details: {} },
        {
          httpStatus: 402,
          errorMessage: null,
          methodUsed: 'GET',
          finalUrl: 'https://service.example.com/paid',
          paymentRequired: encodedHeader,
          responseBody: null,
          detection: [],
        },
        { url: 'https://service.example.com/paid', http_method: 'GET', x402_payment_valid: null }
      )
      assert.equal(fields.x402PaymentValid, 1)
      assert.equal(fields.x402FacilitatorReachable, 1)
      assert.equal(probedHosts.length, 5, `expected at most 5 facilitator probes, saw ${probedHosts.length}`)
    } finally {
      httpsMock.mock.restore()
      checkerMod.clearFacilitatorCache()
    }
  })

  it('facilitatorCache rejects invalid/oversized URLs, skips caching SSRF_BLOCKED, refreshes LRU on hit and expired re-insert, sweeps expired entries, and caps size at 1000', async () => {
    transport.restore()
    const checkerMod = await import('../src/health/checker.js')
    const {
      checkFacilitatorReachable,
      clearFacilitatorCache,
      getFacilitatorCacheSize,
      MAX_FACILITATOR_CACHE_SIZE,
      MAX_FACILITATOR_URL_LENGTH,
    } = checkerMod

    assert.equal(MAX_FACILITATOR_CACHE_SIZE, 1000)
    assert.equal(MAX_FACILITATOR_URL_LENGTH, 2048)
    assert.equal(typeof clearFacilitatorCache, 'function')
    assert.equal(typeof getFacilitatorCacheSize, 'function')
    clearFacilitatorCache()

    let reqCount = 0
    const httpsMock = mock.method(https, 'request', (_opts, cb) => {
      reqCount++
      const req = new EventEmitter()
      req.write = () => true
      req.destroy = () => {}
      req.end = () => {
        const res = new EventEmitter()
        res.statusCode = 200
        res.headers = {}
        res.destroy = () => {}
        process.nextTick(() => {
          if (typeof cb === 'function') cb(res)
          else req.emit('response', res)
        })
      }
      return req
    })

    const origDateNow = Date.now
    try {
      // 1. Invalid inputs rejected immediately with zero probes and zero cache writes
      for (const bad of [null, undefined, 123, {}, [], '', 'not-a-url', 'ftp://example.com/a', 'https://example.com/' + 'a'.repeat(2040)]) {
        assert.equal(await checkFacilitatorReachable(bad), false)
      }
      assert.equal(reqCount, 0)
      assert.equal(getFacilitatorCacheSize(), 0)

      // 2. SSRF_BLOCKED URLs are NOT cached
      assert.equal(await checkFacilitatorReachable('https://127.0.0.1/fac'), false)
      assert.equal(await checkFacilitatorReachable('https://router.railway.internal/fac'), false)
      assert.equal(getFacilitatorCacheSize(), 0, 'SSRF_BLOCKED URLs must not be cached')

      // 3. Fill cache to 1000 entries at t=1_000_000
      let fakeNow = 1_000_000
      Date.now = () => fakeNow

      for (let i = 0; i < 1000; i++) {
        assert.equal(await checkFacilitatorReachable(`https://f${i}.example.com/v`), true)
      }
      assert.equal(getFacilitatorCacheSize(), 1000)
      assert.equal(reqCount, 1000)

      // 4. Hit f0 to refresh its LRU recency, then insert f1000 -> f1 should be evicted, NOT f0
      fakeNow += 1000
      assert.equal(await checkFacilitatorReachable('https://f0.example.com/v'), true)
      assert.equal(reqCount, 1000, 'f0 must be a cache hit')

      assert.equal(await checkFacilitatorReachable('https://f1000.example.com/v'), true)
      assert.equal(getFacilitatorCacheSize(), 1000, 'cache size must never exceed 1000')
      assert.equal(reqCount, 1001)

      // f0 must still be cached (no new request), while f1 was evicted (new request)
      assert.equal(await checkFacilitatorReachable('https://f0.example.com/v'), true)
      assert.equal(reqCount, 1001, 'f0 should have been preserved by LRU refresh')

      assert.equal(await checkFacilitatorReachable('https://f1.example.com/v'), true)
      assert.equal(reqCount, 1002, 'f1 should have been evicted as oldest entry')
      assert.equal(getFacilitatorCacheSize(), 1000)

      // 5. Expired-key refresh updates LRU without evicting unrelated live key, and expired sweep clears stale entries
      clearFacilitatorCache()
      reqCount = 0
      fakeNow = 10_000_000
      assert.equal(await checkFacilitatorReachable('https://exp-old.example.com/v'), true)
      fakeNow += 10 * 60 * 1000 // +10 min (still within 15m TTL)
      for (let i = 0; i < 999; i++) {
        assert.equal(await checkFacilitatorReachable(`https://live-${i}.example.com/v`), true)
      }
      assert.equal(getFacilitatorCacheSize(), 1000)

      // Advance +6 min so exp-old is expired (16m old) while live-0..998 are still live (6m old)
      fakeNow += 6 * 60 * 1000
      const beforeRefreshReqs = reqCount
      assert.equal(await checkFacilitatorReachable('https://exp-old.example.com/v'), true)
      assert.equal(reqCount, beforeRefreshReqs + 1, 'expired entry must re-probe')
      assert.equal(getFacilitatorCacheSize(), 1000)

      // live-0 must NOT have been evicted when exp-old was refreshed!
      assert.equal(await checkFacilitatorReachable('https://live-0.example.com/v'), true)
      assert.equal(reqCount, beforeRefreshReqs + 1, 'refreshing an expired entry must not evict an unrelated live entry')

      // Advance past TTL for all entries and insert one new entry -> sweep drops all 1000 expired entries
      fakeNow += 20 * 60 * 1000
      assert.equal(await checkFacilitatorReachable('https://after-sweep.example.com/v'), true)
      assert.equal(getFacilitatorCacheSize(), 1, 'expired sweep must evict all expired entries before inserting')
    } finally {
      Date.now = origDateNow
      httpsMock.mock.restore()
      clearFacilitatorCache()
    }
  })
})
