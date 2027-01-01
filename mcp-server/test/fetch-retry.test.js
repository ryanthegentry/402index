import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'

describe('fetchJson retry behavior', () => {
  let fetchJson
  let callCount
  let originalFetch
  let savedRetries

  before(async () => {
    originalFetch = globalThis.fetch
    savedRetries = process.env.FETCH_RETRIES
    // Import the module — fetchJson must be exported from dist/index.js
    const mod = await import('../dist/index.js')
    fetchJson = mod.fetchJson
    assert.ok(typeof fetchJson === 'function', 'fetchJson must be exported from index.ts')
  })

  after(() => {
    globalThis.fetch = originalFetch
    if (savedRetries === undefined) {
      delete process.env.FETCH_RETRIES
    } else {
      process.env.FETCH_RETRIES = savedRetries
    }
  })

  beforeEach(() => {
    callCount = 0
    delete process.env.FETCH_RETRIES
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  function mockFetchSequence(responseSequence) {
    callCount = 0
    globalThis.fetch = async () => {
      const idx = Math.min(callCount, responseSequence.length - 1)
      callCount++
      const r = responseSequence[idx]
      return {
        ok: r.status >= 200 && r.status < 300,
        status: r.status,
        json: async () => r.body,
        text: async () => JSON.stringify(r.body),
      }
    }
  }

  it('succeeds on first try without retry', async () => {
    mockFetchSequence([{ status: 200, body: { data: 'ok' } }])
    const result = await fetchJson('/api/v1/health')
    assert.equal(callCount, 1, 'fetch called once on success')
    assert.deepStrictEqual(result, { data: 'ok' })
  })

  it('retries on 500 and succeeds on second attempt', async () => {
    mockFetchSequence([
      { status: 500, body: {} },
      { status: 200, body: { services: [], total: 0 } },
    ])
    const result = await fetchJson('/api/v1/services')
    assert.equal(callCount, 2, 'fetch called twice (1 retry on 500)')
    assert.deepStrictEqual(result, { services: [], total: 0 })
  })

  it('exhausts retries on repeated 500 and returns error shape', async () => {
    mockFetchSequence([
      { status: 500, body: {} },
      { status: 500, body: {} },
      { status: 500, body: {} },
    ])
    const result = await fetchJson('/api/v1/services')
    assert.equal(callCount, 2, 'fetch called exactly 2 times (default max)')
    assert.equal(result.error, true, 'result should have error: true')
    assert.equal(result.status, 500, 'result should have status: 500')
    assert.ok(typeof result.message === 'string', 'result should have message string')
  })

  it('does NOT retry on 404 (4xx)', async () => {
    mockFetchSequence([{ status: 404, body: {} }])
    const result = await fetchJson('/api/v1/services/nonexistent')
    assert.equal(callCount, 1, 'fetch called once — 4xx should not retry')
    assert.equal(result.error, true)
    assert.equal(result.status, 404)
  })

  it('respects FETCH_RETRIES=0 as fail-fast', async () => {
    process.env.FETCH_RETRIES = '0'
    mockFetchSequence([
      { status: 500, body: {} },
      { status: 200, body: { ok: true } },
    ])
    const result = await fetchJson('/api/v1/health')
    assert.equal(callCount, 1, 'fetch called once with FETCH_RETRIES=0')
    assert.equal(result.error, true, 'should return error on first 500 with fail-fast')
  })

  it('treats FETCH_RETRIES=foo (NaN) as default 2 attempts', async () => {
    process.env.FETCH_RETRIES = 'foo'
    mockFetchSequence([
      { status: 500, body: {} },
      { status: 200, body: { ok: true } },
    ])
    const result = await fetchJson('/api/v1/health')
    assert.equal(callCount, 2, 'NaN FETCH_RETRIES should fall back to 2 attempts')
    assert.deepStrictEqual(result, { ok: true })
  })

  it('treats FETCH_RETRIES=-1 (negative) as default 2 attempts', async () => {
    process.env.FETCH_RETRIES = '-1'
    mockFetchSequence([
      { status: 500, body: {} },
      { status: 200, body: { ok: true } },
    ])
    const result = await fetchJson('/api/v1/health')
    assert.equal(callCount, 2, 'negative FETCH_RETRIES should fall back to 2 attempts')
    assert.deepStrictEqual(result, { ok: true })
  })

  it('treats empty FETCH_RETRIES as fail-fast (1 attempt)', async () => {
    process.env.FETCH_RETRIES = ''
    mockFetchSequence([
      { status: 500, body: {} },
      { status: 200, body: { ok: true } },
    ])
    const result = await fetchJson('/api/v1/health')
    assert.equal(callCount, 1, 'empty FETCH_RETRIES should be fail-fast')
    assert.equal(result.error, true)
  })

  it('respects arbitrary FETCH_RETRIES count', async () => {
    process.env.FETCH_RETRIES = '4'
    mockFetchSequence([
      { status: 500, body: {} },
      { status: 500, body: {} },
      { status: 500, body: {} },
      { status: 200, body: { recovered: true } },
    ])
    const result = await fetchJson('/api/v1/health')
    assert.equal(callCount, 4, 'fetch called 4 times with FETCH_RETRIES=4')
    assert.deepStrictEqual(result, { recovered: true })
  })

  it('preserves empty-string cursor="" on the wire as ?cursor=', async () => {
    let seenUrl = null
    globalThis.fetch = async (url) => {
      seenUrl = String(url)
      return {
        ok: true,
        status: 200,
        json: async () => ({ services: [], next_cursor: 'abc' }),
        text: async () => JSON.stringify({ services: [], next_cursor: 'abc' }),
      }
    }
    const result = await fetchJson('/api/v1/services', { cursor: '', limit: '5', q: '' })
    assert.deepStrictEqual(result, { services: [], next_cursor: 'abc' })
    const parsed = new URL(seenUrl)
    assert.equal(parsed.searchParams.has('cursor'), true, 'cursor="" must be sent on wire')
    assert.equal(parsed.searchParams.get('cursor'), '')
    assert.equal(parsed.searchParams.has('q'), false, 'non-cursor empty params must still be omitted')
  })

  it('surfaces bounded backend 4xx JSON error messages with graceful fallback for non-JSON/empty bodies', async () => {
    // 1. JSON error field
    mockFetchSequence([{ status: 400, body: { error: 'Cannot combine cursor with offset > 0.' } }])
    const r1 = await fetchJson('/api/v1/services', { cursor: '', offset: '10' })
    assert.equal(r1.error, true)
    assert.equal(r1.status, 400)
    assert.equal(r1.message, 'API returned 400: Cannot combine cursor with offset > 0.')

    // 2. JSON message field
    mockFetchSequence([{ status: 404, body: { message: 'Service not found' } }])
    const r2 = await fetchJson('/api/v1/services/00000000-0000-0000-0000-000000000000')
    assert.equal(r2.message, 'API returned 404: Service not found')

    // 3. Non-JSON / empty body fallback
    globalThis.fetch = async () => ({
      ok: false,
      status: 400,
      text: async () => '<html>Bad Request</html>',
      json: async () => { throw new Error('not json') },
    })
    const r3 = await fetchJson('/api/v1/services')
    assert.deepStrictEqual(r3, { error: true, status: 400, message: 'API returned 400' })
  })
})
