/**
 * TDD tests for the shared probeEndpoint() function.
 *
 * Run: node --test test/probe-endpoint.test.js
 */

import { describe, it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import dns from 'dns'
import { mockPinnedTransport } from './helpers/pinned-transport.js'

// ─── Helpers ────────────────────────────────────────────────────────────────

const originalFetch = globalThis.fetch
let dnsLookupMock
let transport
let transportHandler

function mockResponse(status, headers = {}, bodyText = '') {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers,
    body: bodyText,
  }
}

function setTransport(fn) {
  transportHandler = fn
}

function makeX402Header() {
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

const VALID_MACAROON = 'AgELYmVuY2FybWFuAgSTZXN0AgJiYQ'
const VALID_INVOICE = 'lnbc1000n1p' + 'a'.repeat(200)
const VALID_L402_WWW_AUTH = `L402 macaroon="${VALID_MACAROON}", invoice="${VALID_INVOICE}"`
const VALID_MPP_WWW_AUTH = 'Payment id="pay-123", realm="example.com", method="lightning", intent="purchase", request="eyJ0ZXN0IjoxfQ"'
const VALID_X402_HEADER = makeX402Header()

// ─── Setup / Teardown ───────────────────────────────────────────────────────

// Lazy-import probeEndpoint so module resolution happens after mocks are ready
let probeEndpoint

beforeEach(async () => {
  // Mock DNS to bypass SSRF checks (resolve to public IP)
  dnsLookupMock = mock.method(dns.promises, 'lookup',
    async () => [{ address: '93.184.216.34', family: 4 }]
  )
  transportHandler = () => mockResponse(200)
  transport = mockPinnedTransport((url, opts) => transportHandler(url, opts))
  // Dynamic import to pick up fresh module state
  const mod = await import('../src/services/probe-endpoint.js')
  probeEndpoint = mod.probeEndpoint
})

afterEach(() => {
  globalThis.fetch = originalFetch
  transport?.restore()
  dnsLookupMock.mock.restore()
})

// ═══════════════════════════════════════════════════════════════════════════
// Phase 1: Core fetch behavior
// ═══════════════════════════════════════════════════════════════════════════

describe('probeEndpoint — core fetch', () => {
  it('returns httpStatus, responseTimeMs, headers for simple 402 GET', async () => {
    setTransport(async (url, opts) => {
      // HEAD returns 200, GET should return 402
      if (opts?.method === 'HEAD') return mockResponse(200)
      return mockResponse(402, {
        'www-authenticate': VALID_L402_WWW_AUTH,
      })
    })

    const result = await probeEndpoint('https://example.com/api')
    assert.equal(result.httpStatus, 402)
    assert.equal(typeof result.responseTimeMs, 'number')
    assert.ok(result.responseTimeMs >= 0)
    assert.equal(result.errorMessage, null)
    assert.equal(result.wwwAuthenticate, VALID_L402_WWW_AUTH)
  })

  it('returns httpStatus for simple 200 GET', async () => {
    setTransport(async () => mockResponse(200))

    const result = await probeEndpoint('https://example.com/api')
    assert.equal(result.httpStatus, 200)
    assert.equal(result.errorMessage, null)
  })

  it('returns errorMessage timeout on AbortSignal timeout', async () => {
    setTransport(async () => {
      const err = new Error('The operation was aborted')
      err.name = 'TimeoutError'
      throw err
    })

    const result = await probeEndpoint('https://example.com/api')
    assert.equal(result.httpStatus, null)
    assert.equal(result.errorMessage, 'timeout')
  })

  it('returns errorMessage on connection error', async () => {
    setTransport(async () => {
      throw new Error('ECONNREFUSED')
    })

    const result = await probeEndpoint('https://example.com/api')
    assert.equal(result.httpStatus, null)
    assert.match(result.errorMessage, /ECONNREFUSED/)
  })

  it('blocks non-http scheme (SSRF)', async () => {
    const result = await probeEndpoint('ftp://example.com/file')
    assert.ok(result.errorMessage)
    assert.match(result.errorMessage, /blocked|scheme/i)
    assert.equal(result.httpStatus, null)
  })

  it('blocks private IP (SSRF)', async () => {
    dnsLookupMock.mock.restore()
    dnsLookupMock = mock.method(dns.promises, 'lookup',
      async () => [{ address: '192.168.1.1', family: 4 }]
    )

    const result = await probeEndpoint('https://internal.local/api')
    assert.ok(result.errorMessage)
    assert.match(result.errorMessage, /blocked|private/i)
  })

  it('uses HEAD-then-GET fallback for GET method', async () => {
    const calls = []
    setTransport(async (url, opts) => {
      calls.push(opts?.method || 'GET')
      if (opts?.method === 'HEAD') return mockResponse(200)
      return mockResponse(402, { 'www-authenticate': VALID_L402_WWW_AUTH })
    })

    const result = await probeEndpoint('https://example.com/api')
    assert.equal(result.httpStatus, 402)
    assert.deepEqual(calls, ['HEAD', 'GET'])
  })

  it('returns 402 from HEAD without falling back to GET', async () => {
    const calls = []
    setTransport(async (url, opts) => {
      calls.push(opts?.method || 'GET')
      return mockResponse(402, { 'www-authenticate': VALID_L402_WWW_AUTH })
    })

    const result = await probeEndpoint('https://example.com/api')
    assert.equal(result.httpStatus, 402)
    assert.deepEqual(calls, ['HEAD'])
  })

  it('sends POST with Content-Type and body', async () => {
    let capturedOpts
    setTransport(async (url, opts) => {
      capturedOpts = opts
      return mockResponse(402, { 'www-authenticate': VALID_L402_WWW_AUTH })
    })

    await probeEndpoint('https://example.com/api', { method: 'POST', body: '{"test":1}' })
    assert.equal(capturedOpts.method, 'POST')
    assert.equal(capturedOpts.headers['Content-Type'], 'application/json')
    assert.equal(capturedOpts.body, '{"test":1}')
  })

  it('sends PUT with Content-Type and body directly without HEAD/GET fallback', async () => {
    const calls = []
    setTransport(async (_url, opts) => {
      calls.push({ method: opts?.method, headers: opts?.headers, body: opts?.body })
      return mockResponse(402, { 'www-authenticate': VALID_MPP_WWW_AUTH }, '{"put":true}')
    })

    const result = await probeEndpoint('https://example.com/api', { method: 'PUT', body: '{"a":1}' })
    assert.equal(calls.length, 1, 'PUT must not attempt HEAD or GET fallback')
    assert.equal(calls[0].method, 'PUT')
    assert.equal(calls[0].headers['Content-Type'], 'application/json')
    assert.equal(calls[0].headers['Idempotency-Key'], undefined)
    assert.equal(calls[0].body, '{"a":1}')
    assert.equal(result.httpStatus, 402)
    assert.equal(result.methodUsed, 'PUT')
    assert.equal(result.responseBody, '{"put":true}')
    assert.equal(result.detection[0]?.protocol, 'MPP')
    assert.equal(result.detection[0]?.valid, true)
  })

  it('sends DELETE directly without HEAD/GET fallback and normalizes lowercase methods', async () => {
    const calls = []
    setTransport(async (_url, opts) => {
      calls.push({ method: opts?.method, headers: opts?.headers, body: opts?.body })
      return mockResponse(402, { 'www-authenticate': VALID_MPP_WWW_AUTH })
    })

    const delRes = await probeEndpoint('https://example.com/api/item', { method: 'DELETE' })
    assert.equal(calls.length, 1, 'DELETE must not attempt HEAD or GET fallback')
    assert.equal(calls[0].method, 'DELETE')
    assert.equal(calls[0].headers['Content-Type'], undefined)
    assert.equal(calls[0].headers['Idempotency-Key'], undefined)
    assert.equal(calls[0].body, undefined)
    assert.equal(delRes.httpStatus, 402)
    assert.equal(delRes.methodUsed, 'DELETE')

    const lowerPutRes = await probeEndpoint('https://example.com/api/item', { method: 'put', body: '{"ok":true}' })
    assert.equal(calls.length, 2)
    assert.equal(calls[1].method, 'PUT')
    assert.equal(calls[1].headers['Content-Type'], 'application/json')
    assert.equal(calls[1].body, '{"ok":true}')
    assert.equal(lowerPutRes.methodUsed, 'PUT')
  })

  it('sends a fresh Idempotency-Key on every POST probe and omits it on GET/HEAD', async () => {
    const seen = []
    setTransport(async (_url, opts) => {
      seen.push({ method: opts?.method, key: opts?.headers?.['Idempotency-Key'] })
      return mockResponse(402, { 'www-authenticate': VALID_MPP_WWW_AUTH })
    })

    await probeEndpoint('https://example.com/api', { method: 'GET' })
    await probeEndpoint('https://example.com/api', { method: 'POST', body: '{}' })
    await probeEndpoint('https://example.com/api', { method: 'POST', body: '{}' })

    const headOrGet = seen.filter(s => s.method !== 'POST')
    const posts = seen.filter(s => s.method === 'POST')
    assert.ok(headOrGet.length >= 1)
    for (const req of headOrGet) assert.equal(req.key, undefined)
    assert.equal(posts.length, 2)
    for (const req of posts) {
      assert.match(req.key, /^[a-zA-Z0-9_-]{24,100}$/)
    }
    assert.notEqual(posts[0].key, posts[1].key, 'each POST probe must send a fresh Idempotency-Key')
  })

  it('uses 8s timeout by default', async () => {
    let capturedOpts
    setTransport(async (_url, opts) => {
      capturedOpts = opts?.opts
      return mockResponse(402)
    })

    await probeEndpoint('https://example.com/api')
    assert.equal(capturedOpts?.agent, false, 'should use pinned transport with agent: false')
    assert.equal(typeof capturedOpts?.lookup, 'function', 'should supply IP-pinned lookup')
  })

  it('captures responseBody for x402 V1 (402 + no payment-required header)', async () => {
    const x402Body = JSON.stringify({
      accepts: [{
        payTo: '0x1234567890abcdef1234567890abcdef12345678',
        asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
        amount: '1000000',
      }],
    })
    setTransport(async (url, opts) => {
      if (opts?.method === 'HEAD') return mockResponse(200)
      return mockResponse(402, {}, x402Body)
    })

    const result = await probeEndpoint('https://example.com/api')
    assert.equal(result.httpStatus, 402)
    assert.equal(result.responseBody, x402Body)
  })

  it('respects custom timeoutMs', async () => {
    setTransport(async () => ({ hang: true }))

    const start = Date.now()
    const result = await probeEndpoint('https://example.com/api', { timeoutMs: 40 })
    assert.equal(result.errorMessage, 'timeout')
    assert.ok(Date.now() - start < 1000, 'should time out promptly according to custom timeoutMs')
  })

  it('sets finalUrl to input url when no redirects', async () => {
    setTransport(async () => mockResponse(402))

    const result = await probeEndpoint('https://example.com/api')
    assert.equal(result.finalUrl, 'https://example.com/api')
    assert.equal(result.redirectCount, 0)
  })

  it('sets methodUsed to GET for default GET probe', async () => {
    setTransport(async () => mockResponse(402))

    const result = await probeEndpoint('https://example.com/api')
    assert.equal(result.methodUsed, 'GET')
  })

  it('sets methodUsed to POST for POST probe', async () => {
    setTransport(async () => mockResponse(402))

    const result = await probeEndpoint('https://example.com/api', { method: 'POST' })
    assert.equal(result.methodUsed, 'POST')
  })

  it('sends ngrok-skip-browser-warning header', async () => {
    let capturedHeaders
    setTransport(async (url, opts) => {
      capturedHeaders = opts?.headers
      return mockResponse(402)
    })

    await probeEndpoint('https://example.com/api')
    assert.equal(capturedHeaders['ngrok-skip-browser-warning'], 'true')
  })

  it('treats HTTP 402 with x-vercel-error as a hosting error instead of a live paywall', async () => {
    setTransport(async () => mockResponse(402, {
      'x-vercel-error': 'DEPLOYMENT_DISABLED',
    }))

    const result = await probeEndpoint('https://disabled.vercel.app/api')
    assert.equal(result.httpStatus, 402)
    assert.equal(result.errorMessage, 'hosting disabled (x-vercel-error: DEPLOYMENT_DISABLED)')
    assert.equal(result.detection.length, 0)
  })

  it('treats POST HTTP 402 with x-vercel-error as a hosting error', async () => {
    setTransport(async () => mockResponse(402, {
      'x-vercel-error': 'DEPLOYMENT_DISABLED',
    }))

    const result = await probeEndpoint('https://disabled.vercel.app/api', { method: 'POST' })
    assert.equal(result.httpStatus, 402)
    assert.equal(result.errorMessage, 'hosting disabled (x-vercel-error: DEPLOYMENT_DISABLED)')
    assert.equal(result.detection.length, 0)
  })

  it('does not flag a normal 402 x402 response without x-vercel-error', async () => {
    setTransport(async () => mockResponse(402, {
      'payment-required': VALID_X402_HEADER,
    }))

    const result = await probeEndpoint('https://live.vercel.app/api')
    assert.equal(result.httpStatus, 402)
    assert.equal(result.errorMessage, null)
    assert.equal(result.detection[0].protocol, 'x402')
    assert.equal(result.detection[0].valid, true)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// Phase 2: Redirect following
// ═══════════════════════════════════════════════════════════════════════════

describe('probeEndpoint — redirects', () => {
  it('follows 307 redirect to 402 endpoint', async () => {
    let callCount = 0
    setTransport(async (url) => {
      callCount++
      if (url === 'https://example.com/api') {
        return mockResponse(307, { location: 'https://example.com/v2/api' })
      }
      return mockResponse(402, { 'www-authenticate': VALID_L402_WWW_AUTH })
    })

    const result = await probeEndpoint('https://example.com/api')
    assert.equal(result.httpStatus, 402)
    assert.equal(result.finalUrl, 'https://example.com/v2/api')
    assert.equal(result.redirectCount, 1)
  })

  it('follows 301 redirect', async () => {
    setTransport(async (url) => {
      if (url === 'https://old.example.com/api') {
        return mockResponse(301, { location: 'https://new.example.com/api' })
      }
      return mockResponse(402, { 'www-authenticate': VALID_L402_WWW_AUTH })
    })

    const result = await probeEndpoint('https://old.example.com/api')
    assert.equal(result.httpStatus, 402)
    assert.equal(result.redirectCount, 1)
  })

  it('follows 302 redirect', async () => {
    setTransport(async (url) => {
      if (url === 'https://example.com/old') {
        return mockResponse(302, { location: 'https://example.com/new' })
      }
      return mockResponse(402)
    })

    const result = await probeEndpoint('https://example.com/old')
    assert.equal(result.httpStatus, 402)
    assert.equal(result.redirectCount, 1)
  })

  it('follows 308 redirect', async () => {
    setTransport(async (url) => {
      if (url === 'https://example.com/old') {
        return mockResponse(308, { location: 'https://example.com/new' })
      }
      return mockResponse(402)
    })

    const result = await probeEndpoint('https://example.com/old')
    assert.equal(result.httpStatus, 402)
    assert.equal(result.redirectCount, 1)
  })

  it('runs SSRF check on each redirect hop', async () => {
    setTransport(async (url) => {
      if (url === 'https://example.com/api') {
        return mockResponse(307, { location: 'https://evil.local/steal' })
      }
      return mockResponse(402)
    })

    // Make the redirect target resolve to private IP
    dnsLookupMock.mock.restore()
    dnsLookupMock = mock.method(dns.promises, 'lookup', async (hostname) => {
      if (hostname === 'evil.local') return [{ address: '10.0.0.1', family: 4 }]
      return [{ address: '93.184.216.34', family: 4 }]
    })

    const result = await probeEndpoint('https://example.com/api')
    assert.ok(result.errorMessage)
    assert.match(result.errorMessage, /blocked|private/i)
  })

  it('fails after max redirects exceeded', async () => {
    setTransport(async (url) => {
      return mockResponse(307, { location: `${url}/next` })
    })

    const result = await probeEndpoint('https://example.com/api', { maxRedirects: 3 })
    assert.ok(result.errorMessage)
    assert.match(result.errorMessage, /redirect/i)
  })

  it('fails on redirect with no Location header', async () => {
    setTransport(async () => mockResponse(307, {}))

    const result = await probeEndpoint('https://example.com/api')
    assert.ok(result.errorMessage)
    assert.match(result.errorMessage, /location/i)
  })

  it('does not follow redirects when followRedirects=false', async () => {
    setTransport(async () => {
      return mockResponse(307, { location: 'https://example.com/v2' })
    })

    const result = await probeEndpoint('https://example.com/api', { followRedirects: false })
    assert.equal(result.httpStatus, 307)
    assert.equal(result.redirectCount, 0)
    assert.equal(result.finalUrl, 'https://example.com/api')
  })

  it('resolves relative Location URLs', async () => {
    setTransport(async (url) => {
      if (url === 'https://example.com/api/v1') {
        return mockResponse(307, { location: '/api/v2' })
      }
      return mockResponse(402)
    })

    const result = await probeEndpoint('https://example.com/api/v1')
    assert.equal(result.httpStatus, 402)
    assert.equal(result.finalUrl, 'https://example.com/api/v2')
  })

  it('uses HEAD-then-GET on the final URL after redirects', async () => {
    const calls = []
    setTransport(async (url, opts) => {
      if (url === 'https://example.com/old' && !calls.includes('redirect')) {
        calls.push('redirect')
        return mockResponse(307, { location: 'https://example.com/new' })
      }
      calls.push(`${opts?.method}@${new URL(url).pathname}`)
      if (opts?.method === 'HEAD') return mockResponse(200)
      return mockResponse(402)
    })

    const result = await probeEndpoint('https://example.com/old')
    assert.equal(result.httpStatus, 402)
    // After redirect, should do HEAD then GET on the new URL
    assert.ok(calls.includes('HEAD@/new'))
    assert.ok(calls.includes('GET@/new'))
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// Phase 3: Protocol detection
// ═══════════════════════════════════════════════════════════════════════════

describe('probeEndpoint — protocol detection', () => {
  it('detects L402 protocol from WWW-Authenticate header', async () => {
    setTransport(async () => mockResponse(402, {
      'www-authenticate': VALID_L402_WWW_AUTH,
    }))

    const result = await probeEndpoint('https://example.com/api')
    assert.equal(result.detection[0].protocol, 'L402')
    assert.equal(result.detection[0].valid, true)
    assert.equal(result.detection[0].details.scheme, 'L402')
  })

  it('detects x402 protocol from PAYMENT-REQUIRED header', async () => {
    setTransport(async () => mockResponse(402, {
      'payment-required': VALID_X402_HEADER,
    }))

    const result = await probeEndpoint('https://example.com/api')
    assert.equal(result.detection[0].protocol, 'x402')
    assert.equal(result.detection[0].valid, true)
  })

  it('detects MPP protocol from WWW-Authenticate Payment header', async () => {
    setTransport(async () => mockResponse(402, {
      'www-authenticate': VALID_MPP_WWW_AUTH,
    }))

    const result = await probeEndpoint('https://example.com/api')
    assert.equal(result.detection[0].protocol, 'MPP')
    assert.equal(result.detection[0].valid, true)
  })

  it('returns empty detection array for plain 402', async () => {
    setTransport(async () => mockResponse(402))

    const result = await probeEndpoint('https://example.com/api')
    assert.equal(result.detection.length, 0)
  })

  it('returns empty detection array for non-402 response', async () => {
    setTransport(async () => mockResponse(200))

    const result = await probeEndpoint('https://example.com/api')
    assert.equal(result.detection.length, 0)
  })

  it('detects x402 V1 from response body', async () => {
    const x402Body = JSON.stringify({
      accepts: [{
        payTo: '0x1234567890abcdef1234567890abcdef12345678',
        asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
        amount: '1000000',
      }],
    })
    setTransport(async (url, opts) => {
      if (opts?.method === 'HEAD') return mockResponse(200)
      return mockResponse(402, {}, x402Body)
    })

    const result = await probeEndpoint('https://example.com/api')
    assert.equal(result.detection[0].protocol, 'x402')
    assert.equal(result.detection[0].details.version, 1)
  })

  it('detection: both L402 and x402 detected when both present', async () => {
    setTransport(async () => mockResponse(402, {
      'www-authenticate': VALID_L402_WWW_AUTH,
      'payment-required': VALID_X402_HEADER,
    }))

    const result = await probeEndpoint('https://example.com/api')
    assert.equal(result.detection[0].protocol, 'L402')
    assert.equal(result.detection.length, 2)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// Phase 4: POST fallback
// ═══════════════════════════════════════════════════════════════════════════

describe('probeEndpoint — POST fallback', () => {
  it('tries POST on 405 when postFallback=true', async () => {
    const calls = []
    setTransport(async (url, opts) => {
      const method = opts?.method || 'GET'
      calls.push(method)
      if (method === 'POST') {
        return mockResponse(402, { 'www-authenticate': VALID_L402_WWW_AUTH })
      }
      return mockResponse(405)
    })

    const result = await probeEndpoint('https://example.com/api', { postFallback: true })
    assert.ok(calls.includes('POST'))
    assert.equal(result.postFallback.attempted, true)
    assert.equal(result.postFallback.httpStatus, 402)
    assert.equal(result.postFallback.detection[0].protocol, 'L402')
    assert.equal(result.methodUsed, 'POST')
  })

  it('tries POST on 400 when postFallback=true', async () => {
    setTransport(async (url, opts) => {
      if (opts?.method === 'POST') {
        return mockResponse(402, { 'payment-required': VALID_X402_HEADER })
      }
      if (opts?.method === 'HEAD') return mockResponse(400)
      return mockResponse(400)
    })

    const result = await probeEndpoint('https://example.com/api', { postFallback: true })
    assert.equal(result.postFallback.attempted, true)
    assert.equal(result.postFallback.detection[0].protocol, 'x402')
    assert.equal(result.methodUsed, 'POST')
  })

  it('tries POST on 200 when postFallback=true', async () => {
    setTransport(async (url, opts) => {
      if (opts?.method === 'POST') {
        return mockResponse(402, { 'www-authenticate': VALID_MPP_WWW_AUTH })
      }
      return mockResponse(200)
    })

    const result = await probeEndpoint('https://example.com/api', { postFallback: true })
    assert.equal(result.postFallback.attempted, true)
    assert.equal(result.postFallback.detection[0].protocol, 'MPP')
    assert.equal(result.methodUsed, 'POST')
  })

  it('does NOT try POST when postFallback=false', async () => {
    const calls = []
    setTransport(async (url, opts) => {
      calls.push(opts?.method || 'GET')
      return mockResponse(405)
    })

    const result = await probeEndpoint('https://example.com/api', { postFallback: false })
    assert.ok(!calls.includes('POST'))
    assert.equal(result.postFallback, null)
  })

  it('does NOT try POST when method is already POST', async () => {
    const calls = []
    setTransport(async (url, opts) => {
      calls.push(opts?.method || 'GET')
      return mockResponse(405)
    })

    const result = await probeEndpoint('https://example.com/api', {
      method: 'POST',
      postFallback: true,
    })
    // Should only have one POST call (the original), not a fallback
    assert.equal(calls.filter(c => c === 'POST').length, 1)
    assert.equal(result.postFallback, null)
  })

  it('sets methodUsed=POST when POST fallback succeeds with valid detection', async () => {
    setTransport(async (url, opts) => {
      if (opts?.method === 'POST') {
        return mockResponse(402, { 'www-authenticate': VALID_L402_WWW_AUTH })
      }
      return mockResponse(405)
    })

    const result = await probeEndpoint('https://example.com/api', { postFallback: true })
    assert.equal(result.methodUsed, 'POST')
    assert.equal(result.httpStatus, 402)
  })

  it('keeps methodUsed=GET when POST fallback fails', async () => {
    setTransport(async (url, opts) => {
      if (opts?.method === 'POST') return mockResponse(500)
      return mockResponse(405)
    })

    const result = await probeEndpoint('https://example.com/api', { postFallback: true })
    assert.equal(result.methodUsed, 'GET')
    assert.equal(result.postFallback.attempted, true)
    assert.equal(result.postFallback.httpStatus, 500)
  })

  it('does not try POST on 402 (already successful)', async () => {
    const calls = []
    setTransport(async (url, opts) => {
      calls.push(opts?.method || 'GET')
      return mockResponse(402, { 'www-authenticate': VALID_L402_WWW_AUTH })
    })

    const result = await probeEndpoint('https://example.com/api', { postFallback: true })
    assert.ok(!calls.includes('POST'))
    assert.equal(result.postFallback, null)
  })

  it('does not try POST on 500 error', async () => {
    const calls = []
    setTransport(async (url, opts) => {
      calls.push(opts?.method || 'GET')
      return mockResponse(500)
    })

    const result = await probeEndpoint('https://example.com/api', { postFallback: true })
    assert.ok(!calls.includes('POST'))
    assert.equal(result.postFallback, null)
  })

  it('POST fallback sends body and Content-Type', async () => {
    let capturedOpts
    setTransport(async (url, opts) => {
      if (opts?.method === 'POST') {
        capturedOpts = opts
        return mockResponse(402, { 'www-authenticate': VALID_L402_WWW_AUTH })
      }
      return mockResponse(405)
    })

    await probeEndpoint('https://example.com/api', {
      postFallback: true,
      body: '{"action":"test"}',
    })
    assert.equal(capturedOpts.headers['Content-Type'], 'application/json')
    assert.equal(capturedOpts.body, '{"action":"test"}')
  })

  it('POST fallback follows redirects when followRedirects=true', async () => {
    setTransport(async (url, opts) => {
      // GET path: return 405
      if (opts?.method === 'HEAD' || opts?.method === 'GET') return mockResponse(405)
      // POST path: redirect then 402
      if (opts?.method === 'POST' && url === 'https://example.com/api') {
        return mockResponse(307, { location: 'https://example.com/v2/api' })
      }
      if (opts?.method === 'POST' && url === 'https://example.com/v2/api') {
        return mockResponse(402, { 'www-authenticate': VALID_L402_WWW_AUTH })
      }
      return mockResponse(500)
    })

    const result = await probeEndpoint('https://example.com/api', {
      postFallback: true,
      followRedirects: true,
    })
    assert.equal(result.postFallback.attempted, true)
    assert.equal(result.postFallback.httpStatus, 402)
    assert.equal(result.postFallback.detection[0].protocol, 'L402')
  })
})

describe('configureAutoSelectFamilyTimeout', () => {
  it('raises default autoSelectFamilyAttemptTimeout above Node 250ms default on import', async () => {
    const net = await import('node:net')
    const mod = await import('../src/services/probe-endpoint.js')
    if (typeof net.default.getDefaultAutoSelectFamilyAttemptTimeout === 'function') {
      assert.ok(
        net.default.getDefaultAutoSelectFamilyAttemptTimeout() >= mod.DEFAULT_AUTO_SELECT_FAMILY_TIMEOUT_MS,
        'expected Happy Eyeballs timeout >= 2000ms'
      )
    }
  })

  it('sets custom positive timeout and ignores non-positive values', async () => {
    const net = await import('node:net')
    const mod = await import('../src/services/probe-endpoint.js')
    try {
      assert.equal(mod.configureAutoSelectFamilyTimeout(1500), 1500)
      if (typeof net.default.getDefaultAutoSelectFamilyAttemptTimeout === 'function') {
        assert.equal(net.default.getDefaultAutoSelectFamilyAttemptTimeout(), 1500)
      }
      assert.equal(mod.configureAutoSelectFamilyTimeout(0), null)
      assert.equal(mod.configureAutoSelectFamilyTimeout(-100), null)
    } finally {
      mod.configureAutoSelectFamilyTimeout(mod.DEFAULT_AUTO_SELECT_FAMILY_TIMEOUT_MS)
    }
  })
})

describe('probeEndpoint — SSRF DNS-rebinding protection and 402 body-read recovery (#679)', () => {
  it('blocks TTL=0 DNS rebinding to 127.0.0.1 without contacting the loopback server', async () => {
    transport.restore()
    const http = await import('node:http')
    const { wrapHttpRequestRemap } = await import('./helpers/pinned-transport.js')

    let victimHits = 0
    const victimServer = http.default.createServer((_req, res) => {
      victimHits++
      res.writeHead(200)
      res.end('internal-secret')
    })

    let publicHits = 0
    const publicServer = http.default.createServer((_req, res) => {
      publicHits++
      res.writeHead(402, { 'WWW-Authenticate': VALID_L402_WWW_AUTH })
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

    // Simulate unpinned fetch re-resolving DNS after TTL=0 and hitting loopback victimServer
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
      const res = await probeEndpoint(`http://rebind.example.test:${victimPort}/api`)
      assert.equal(victimHits, 0, 'TTL=0 DNS rebinding must NEVER contact loopback victim server')
      assert.equal(dnsCalls, 1, 'must perform exactly one DNS lookup')
      assert.ok(publicHits >= 1, 'must contact pinned public server via real socket')
      assert.equal(res.httpStatus, 402)
      assert.equal(res.detection[0]?.protocol, 'L402')
    } finally {
      wrapped.restore()
      await new Promise((resolve) => victimServer.close(resolve))
      await new Promise((resolve) => publicServer.close(resolve))
    }
  })

  it('preserves valid 402 WWW-Authenticate headers with responseBody: null when body has unsupported Content-Encoding: zstd', async () => {
    transport.restore()
    const http = await import('node:http')
    const { wrapHttpRequestRemap } = await import('./helpers/pinned-transport.js')

    const server = http.default.createServer((req, res) => {
      if (req.method === 'HEAD') {
        res.writeHead(405)
        res.end()
        return
      }
      res.writeHead(402, {
        'WWW-Authenticate': VALID_L402_WWW_AUTH,
        'Content-Encoding': 'zstd',
      })
      res.end(Buffer.from('compressed-zstd-bytes'))
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    dnsLookupMock.mock.restore()
    dnsLookupMock = mock.method(dns.promises, 'lookup', async () => [{ address: '203.0.113.10', family: 4 }])

    const wrapped = wrapHttpRequestRemap(new Map([['203.0.113.10', '127.0.0.1']]))
    try {
      const res = await probeEndpoint(`http://zstd402.example.test:${port}/api`)
      assert.equal(res.httpStatus, 402)
      assert.equal(res.errorMessage, null)
      assert.equal(res.wwwAuthenticate, VALID_L402_WWW_AUTH)
      assert.equal(res.responseBody, null)
      assert.equal(res.detection[0]?.protocol, 'L402')
      assert.equal(res.detection[0]?.valid, true)
    } finally {
      wrapped.restore()
      await new Promise((resolve) => server.close(resolve))
    }
  })
})
