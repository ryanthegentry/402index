import { describe, it, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { startServer, stopServer } from './helpers/server.js'
import { resetProbeLiveRateLimit, createProbeLiveRateLimiter } from '../src/routes/api/demo.js'

describe('/api/v1/demo/probe-live bounded rate limiter (#557)', () => {
  let BASE

  before(async () => {
    BASE = await startServer()
  })

  after(async () => {
    resetProbeLiveRateLimit()
    await stopServer()
  })

  beforeEach(() => {
    resetProbeLiveRateLimit()
  })

  it('does not use deprecated req.connection.remoteAddress or unused PROBE_RATE_LIMIT_MS', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'src', 'routes', 'api', 'demo.js'), 'utf8')
    assert.equal(src.includes('req.connection'), false, 'demo.js must not read deprecated req.connection.remoteAddress')
    assert.equal(src.includes('PROBE_RATE_LIMIT_MS'), false, 'unused PROBE_RATE_LIMIT_MS constant should be removed')
  })

  it('bounds memory via expired-entry sweep and FIFO oldest-key eviction under maxBuckets', () => {
    const limiter = createProbeLiveRateLimiter({ maxRequests: 5, windowMs: 60_000, maxBuckets: 3 })
    // Fill 3 distinct IPs at t=0
    assert.equal(limiter.check('10.0.0.1', 0).allowed, true)
    assert.equal(limiter.check('10.0.0.2', 1000).allowed, true)
    assert.equal(limiter.check('10.0.0.3', 2000).allowed, true)
    assert.equal(limiter.size(), 3)

    // 4th IP at t=3000 evicts oldest active bucket (10.0.0.1) so size stays <= maxBuckets
    assert.equal(limiter.check('10.0.0.4', 3000).allowed, true)
    assert.equal(limiter.size(), 3)

    // Advance past window (t=70_000): expired buckets are swept when a new key arrives
    assert.equal(limiter.check('10.0.0.5', 70_000).allowed, true)
    assert.equal(limiter.size(), 1)

    // Enforces 5 requests per window per IP
    for (let i = 0; i < 4; i++) {
      assert.equal(limiter.check('10.0.0.5', 70_001 + i).allowed, true)
    }
    assert.equal(limiter.check('10.0.0.5', 70_010).allowed, false)

    limiter.reset()
    assert.equal(limiter.size(), 0)
  })

  it('enforces 5 requests per minute on HTTP /api/v1/demo/probe-live and resets cleanly via resetProbeLiveRateLimit()', async () => {
    // Use an invalid/unreachable external host? No — stub fetch so live probe never hits external network
    const origFetch = globalThis.fetch
    const targetUrl = 'https://probe-rate-limit.example.test/api'
    globalThis.fetch = async (url, opts) => {
      if (String(url) === targetUrl) {
        return new Response('payment required', {
          status: 402,
          headers: { 'www-authenticate': 'L402 macaroon="abc", invoice="lnbc10n1..."' },
        })
      }
      return origFetch(url, opts)
    }

    try {
      for (let i = 0; i < 5; i++) {
        const res = await origFetch(`${BASE}/api/v1/demo/probe-live?url=${encodeURIComponent(targetUrl)}`)
        assert.equal(res.status, 200, `request ${i + 1} should succeed`)
        await res.text()
      }

      const blocked = await origFetch(`${BASE}/api/v1/demo/probe-live?url=${encodeURIComponent(targetUrl)}`)
      assert.equal(blocked.status, 429)
      const body = await blocked.json()
      assert.match(body.error, /Rate limit exceeded/i)

      // Reset allows immediate next request
      resetProbeLiveRateLimit()
      const afterReset = await origFetch(`${BASE}/api/v1/demo/probe-live?url=${encodeURIComponent(targetUrl)}`)
      assert.equal(afterReset.status, 200)
      await afterReset.text()
    } finally {
      globalThis.fetch = origFetch
    }
  })
})
