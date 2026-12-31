import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'

if (!process.env.DB_PATH) process.env.DB_PATH = ':memory:'

const originalFetch = globalThis.fetch
const originalEnv = { ...process.env }

let embedQueryForRead
let getCircuitState
let resetCircuit
let getQueryEmbeddingCacheStats
let resetQueryEmbeddingCache

function makeOkResponse(seed = 1) {
  const embedding = new Array(1536).fill(0).map((_, i) => Math.sin(i + seed) * 0.1)
  return {
    ok: true,
    status: 200,
    json: async () => ({
      data: [{ embedding }],
      model: 'text-embedding-3-small',
      usage: { prompt_tokens: 10, total_tokens: 10 },
    }),
  }
}

function makeFailResponse() {
  return { ok: false, status: 500, json: async () => ({ error: { message: 'server error' } }) }
}

function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('embedQueryForRead single-flight coalescing (#551)', () => {
  before(async () => {
    process.env.NODE_ENV = 'test'
    process.env.OPENAI_API_KEY = 'test-key-fake'

    const embeddings = await import('../src/services/embeddings.js')
    embedQueryForRead = embeddings.embedQueryForRead
    getCircuitState = embeddings.getCircuitState
    resetCircuit = embeddings.resetCircuit
    getQueryEmbeddingCacheStats = embeddings.getQueryEmbeddingCacheStats
    resetQueryEmbeddingCache = embeddings.resetQueryEmbeddingCache
  })

  beforeEach(() => {
    globalThis.fetch = originalFetch
    process.env.OPENAI_API_KEY = 'test-key-fake'
    resetCircuit()
    resetQueryEmbeddingCache()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    process.env.OPENAI_API_KEY = 'test-key-fake'
    resetCircuit()
    resetQueryEmbeddingCache()
  })

  after(() => {
    process.env = { ...originalEnv }
    globalThis.fetch = originalFetch
  })

  it('coalesces concurrent identical and NFC/NFD-equivalent calls into 1 fetch, 1 cache miss, and populates queryCache', async () => {
    const gate = createDeferred()
    let fetchCount = 0
    let seenInput = null

    globalThis.fetch = async (_url, opts) => {
      fetchCount++
      seenInput = JSON.parse(opts.body).input
      await gate.promise
      return makeOkResponse(7)
    }

    const nfd = 'caf\u0065\u0301'
    const nfc = 'caf\u00e9'
    assert.notEqual(nfd, nfc)

    const p1 = embedQueryForRead(nfd, 1500)
    const p2 = embedQueryForRead(nfc, 1500)

    gate.resolve()
    const [r1, r2] = await Promise.all([p1, p2])

    assert.equal(fetchCount, 1, 'concurrent NFC/NFD equivalent calls must share 1 fetch')
    assert.equal(seenInput, nfc, 'upstream OpenAI input must be NFC-normalized')
    assert.equal(r1.degradedReason, null)
    assert.equal(r2.degradedReason, null)
    assert.ok(r1.embedding instanceof Float32Array)
    assert.strictEqual(r1.embedding, r2.embedding, 'coalesced callers must receive identical embedding')

    const statsAfterFirst = getQueryEmbeddingCacheStats()
    assert.equal(statsAfterFirst.misses, 1, 'coalesced waiters must not double-count cache misses')
    assert.equal(statsAfterFirst.hits, 0)
    assert.equal(statsAfterFirst.size, 1)

    // Subsequent call must hit queryCache without triggering another fetch
    const r3 = await embedQueryForRead(nfd, 1500)
    assert.equal(fetchCount, 1)
    assert.equal(r3.degradedReason, null)
    assert.strictEqual(r3.embedding, r1.embedding)
    assert.equal(getQueryEmbeddingCacheStats().hits, 1)
  })

  it('coalesces concurrent failures into 1 fetch + 1 circuit failure and allows immediate sequential retry', async () => {
    const gate = createDeferred()
    let fetchCount = 0

    globalThis.fetch = async () => {
      fetchCount++
      if (fetchCount === 1) {
        await gate.promise
        return makeFailResponse()
      }
      return makeOkResponse(2)
    }

    const p1 = embedQueryForRead('fail-coalesce', 1500)
    const p2 = embedQueryForRead('fail-coalesce', 1500)

    gate.resolve()
    const [r1, r2] = await Promise.all([p1, p2])

    assert.equal(fetchCount, 1, 'concurrent failing calls must issue only 1 fetch')
    assert.equal(r1.embedding, null)
    assert.equal(r2.embedding, null)
    assert.equal(r1.degradedReason, 'embed-error')
    assert.equal(r2.degradedReason, 'embed-error')
    assert.equal(getCircuitState().failures, 1, 'coalesced failure must record 1 circuit failure, not 2')

    // Immediate sequential retry (no timer delay) must launch a fresh fetch
    const r3 = await embedQueryForRead('fail-coalesce', 1500)
    assert.equal(fetchCount, 2, 'inFlight must be cleaned before settlement so sequential retry fetches immediately')
    assert.equal(r3.degradedReason, null)
    assert.ok(r3.embedding instanceof Float32Array)
  })

  it('coalesces concurrent timeouts into 1 fetch + 1 circuit failure and allows immediate sequential retry', async () => {
    let fetchCount = 0

    globalThis.fetch = (_url, opts) => {
      fetchCount++
      if (fetchCount === 1) {
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => {
            const err = new Error('This operation was aborted')
            err.name = 'AbortError'
            reject(err)
          })
        })
      }
      return Promise.resolve(makeOkResponse(3))
    }

    const [r1, r2] = await Promise.all([
      embedQueryForRead('timeout-coalesce', 30),
      embedQueryForRead('timeout-coalesce', 30),
    ])

    assert.equal(fetchCount, 1, 'concurrent timing-out calls must issue only 1 fetch')
    assert.equal(r1.embedding, null)
    assert.equal(r2.embedding, null)
    assert.equal(r1.degradedReason, 'embed-timeout')
    assert.equal(r2.degradedReason, 'embed-timeout')
    assert.equal(getCircuitState().failures, 1, 'coalesced timeout must record 1 circuit failure, not 2')

    // Immediate sequential retry after timeout settlement must issue a fresh fetch
    const r3 = await embedQueryForRead('timeout-coalesce', 1500)
    assert.equal(fetchCount, 2, 'sequential retry after timeout must launch a new fetch')
    assert.equal(r3.degradedReason, null)
    assert.ok(r3.embedding instanceof Float32Array)
  })

  it('coalesces identical half-open calls onto the single trial while still fast-failing distinct keys', async () => {
    // Open the circuit via 10 consecutive failures
    globalThis.fetch = async () => makeFailResponse()
    for (let i = 0; i < 10; i++) {
      await embedQueryForRead(`open-trigger-${i}`, 1500)
    }
    assert.equal(getCircuitState().circuit, 'open')

    // 1. Half-open with two concurrent IDENTICAL calls -> both coalesce onto single trial and succeed
    resetCircuit({ advanceMs: 60_000 })
    assert.equal(getCircuitState().circuit, 'half-open')

    const gate1 = createDeferred()
    let fetchCount = 0
    globalThis.fetch = async () => {
      fetchCount++
      await gate1.promise
      return makeOkResponse(4)
    }

    const pSame1 = embedQueryForRead('half-open-same', 1500)
    const pSame2 = embedQueryForRead('half-open-same', 1500)
    gate1.resolve()
    const [rSame1, rSame2] = await Promise.all([pSame1, pSame2])

    assert.equal(fetchCount, 1, 'identical half-open calls must coalesce onto the single trial fetch')
    assert.equal(rSame1.degradedReason, null)
    assert.equal(rSame2.degradedReason, null)
    assert.strictEqual(rSame1.embedding, rSame2.embedding)
    assert.equal(getCircuitState().circuit, 'closed')
    assert.equal(getCircuitState().failures, 0)

    // 2. Half-open with two concurrent DISTINCT calls -> 2nd still fast-fails with circuit-open
    resetQueryEmbeddingCache()
    globalThis.fetch = async () => makeFailResponse()
    for (let i = 0; i < 10; i++) {
      await embedQueryForRead(`open-trigger-b-${i}`, 1500)
    }
    resetCircuit({ advanceMs: 60_000 })

    const gate2 = createDeferred()
    fetchCount = 0
    globalThis.fetch = async () => {
      fetchCount++
      await gate2.promise
      return makeOkResponse(5)
    }

    const pDist1 = embedQueryForRead('half-open-dist-1', 1500)
    const pDist2 = embedQueryForRead('half-open-dist-2', 1500)
    gate2.resolve()
    const [rDist1, rDist2] = await Promise.all([pDist1, pDist2])

    assert.equal(fetchCount, 1)
    assert.equal(rDist1.degradedReason, null)
    assert.equal(rDist2.degradedReason, 'circuit-open')
  })

  it('protects newer in-flight entry across resetQueryEmbeddingCache() and returns no-api-key if OPENAI_API_KEY is unset mid-flight', async () => {
    const gate1 = createDeferred()
    const gate2 = createDeferred()
    let fetchCount = 0

    globalThis.fetch = async () => {
      fetchCount++
      if (fetchCount === 1) {
        await gate1.promise
        return makeFailResponse()
      }
      await gate2.promise
      return makeOkResponse(9)
    }

    // 1. Start call 1 for 'reset-key'
    const p1 = embedQueryForRead('reset-key', 1500)
    assert.equal(fetchCount, 1)

    // 2. Reset cache mid-flight (clears inFlight) and start call 2 for the same key
    resetQueryEmbeddingCache()
    const p2 = embedQueryForRead('reset-key', 1500)
    assert.equal(fetchCount, 2, 'resetQueryEmbeddingCache must clear inFlight so new call launches fresh fetch')

    // 3. Settle older promise p1 while p2 is still in-flight
    gate1.resolve()
    const r1 = await p1
    assert.equal(r1.degradedReason, 'embed-error')

    // 4. Call 3 for 'reset-key' MUST still coalesce onto p2 (p1's finally must NOT have deleted p2)
    const p3 = embedQueryForRead('reset-key', 1500)
    assert.equal(fetchCount, 2, 'settling older promise must not evict newer inFlight entry')

    // 5. Unsetting OPENAI_API_KEY mid-flight must return no-api-key without joining p2
    delete process.env.OPENAI_API_KEY
    const rNoKey = await embedQueryForRead('reset-key', 1500)
    assert.equal(rNoKey.embedding, null)
    assert.equal(rNoKey.degradedReason, 'no-api-key')
    process.env.OPENAI_API_KEY = 'test-key-fake'

    // 6. Settle p2 -> both p2 and p3 succeed with identical embedding
    gate2.resolve()
    const [r2, r3] = await Promise.all([p2, p3])
    assert.equal(r2.degradedReason, null)
    assert.equal(r3.degradedReason, null)
    assert.strictEqual(r2.embedding, r3.embedding)
    assert.equal(fetchCount, 2)
  })

  it('normalizes cache/coalescing keys via NFC + trim + toLowerCase and reads process.env.OPENAI_API_KEY dynamically (#555)', async () => {
    let fetchCount = 0
    const authHeaders = []
    const seenInputs = []

    globalThis.fetch = async (_url, opts) => {
      fetchCount++
      authHeaders.push(opts?.headers?.Authorization)
      seenInputs.push(JSON.parse(opts.body).input)
      return makeOkResponse(11)
    }

    process.env.OPENAI_API_KEY = 'dynamic-key-1'
    const r1 = await embedQueryForRead('  Weather Forecast  ', 1500)
    assert.equal(r1.degradedReason, null)
    assert.equal(fetchCount, 1)
    assert.equal(seenInputs[0], 'weather forecast')
    assert.equal(authHeaders[0], 'Bearer dynamic-key-1', 'callOpenAI must read process.env.OPENAI_API_KEY dynamically')

    // Case/whitespace variant hits cache with zero extra fetches
    const r2 = await embedQueryForRead('WEATHER FORECAST', 1500)
    assert.equal(r2.degradedReason, null)
    assert.equal(fetchCount, 1)
    assert.strictEqual(r2.embedding, r1.embedding)

    // Rotating process.env.OPENAI_API_KEY at runtime takes effect on next fetch
    process.env.OPENAI_API_KEY = 'dynamic-key-2'
    const r3 = await embedQueryForRead('  CAF\u0045\u0301  ', 1500)
    assert.equal(r3.degradedReason, null)
    assert.equal(fetchCount, 2)
    assert.equal(seenInputs[1], 'caf\u00e9')
    assert.equal(authHeaders[1], 'Bearer dynamic-key-2', 'Updated OPENAI_API_KEY must be sent on subsequent requests')

    const r4 = await embedQueryForRead('caf\u00e9', 1500)
    assert.equal(fetchCount, 2)
    assert.strictEqual(r4.embedding, r3.embedding)
  })
})
