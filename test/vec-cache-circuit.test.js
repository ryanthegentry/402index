import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { createTestDb } from './helpers/test-db.js'

if (!process.env.DB_PATH) process.env.DB_PATH = ':memory:'

const require = createRequire(import.meta.url)
const DIMS = 1536
const originalFetch = globalThis.fetch
const originalEnv = { ...process.env }

let db, SQLITE_VEC_AVAILABLE, ensureVecIndex, syncVecEmbedding, deleteVecEmbedding
let queryServicesHybrid, API_COLUMNS, setVecClock, resetVecKnnCache, resetVecCircuitState
let getVecCircuitState, getVecKnnCacheStats, isVecCircuitOpen, recordVecScanTiming
let DEFAULT_VEC_SCAN_BUDGET_MS, DEFAULT_VEC_CIRCUIT_CONSECUTIVE_SLOW
let resolveVecScanBudgetMs, resolveVecCircuitConsecutiveSlow
let resetQueryEmbeddingCache
let startServer, stopServer, API

function makeUnitQueryVector() {
  const v = new Float32Array(DIMS)
  v[0] = 1
  return v
}

function makeUnitVectorWithCosine(cos) {
  const v = new Float32Array(DIMS)
  v[0] = cos
  v[1] = Math.sqrt(Math.max(0, 1 - cos * cos))
  return v
}

function makeNaNVector() {
  const v = new Float32Array(DIMS)
  v[0] = NaN
  return v
}

function createIsolatedVecDb() {
  const mem = createTestDb()
  if (SQLITE_VEC_AVAILABLE) {
    require('sqlite-vec').load(mem)
    ensureVecIndex(mem)
  }
  return mem
}

function insertService(database, id, name, opts = {}) {
  database.prepare(`
    INSERT OR REPLACE INTO services (
      id, name, description, url, protocol, price_usd, category, source,
      health_status, status, provider_deleted, hostname, registered_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'test', 'healthy', 'active', 0, 'vec.example.com', datetime('now'), datetime('now'))
  `).run(
    id,
    name,
    opts.description ?? `${name} semantic description`,
    `https://${id}.example.com/api`,
    opts.protocol ?? 'x402',
    opts.price_usd ?? 0.01,
    opts.category ?? 'ai',
  )
}

function stubOpenAI(vec, onCall) {
  const realFetch = originalFetch
  globalThis.fetch = async (url, opts) => {
    if (typeof url === 'string' && url.includes('openai.com')) {
      onCall?.(url, opts)
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ embedding: Array.from(vec) }],
          model: 'text-embedding-3-small',
          usage: { prompt_tokens: 5, total_tokens: 5 },
        }),
      }
    }
    return realFetch(url, opts)
  }
}

before(async () => {
  process.env.OPENAI_API_KEY = 'test-openai-key'

  const dbMod = await import('../src/db.js')
  db = dbMod.default
  SQLITE_VEC_AVAILABLE = dbMod.SQLITE_VEC_AVAILABLE
  ensureVecIndex = dbMod.ensureVecIndex
  syncVecEmbedding = dbMod.syncVecEmbedding
  deleteVecEmbedding = dbMod.deleteVecEmbedding

  ;({ resetQueryEmbeddingCache } = await import('../src/services/embeddings.js'))

  const queries = await import('../src/queries/services.js')
  queryServicesHybrid = queries.queryServicesHybrid
  API_COLUMNS = queries.API_COLUMNS
  setVecClock = queries.setVecClock
  resetVecKnnCache = queries.resetVecKnnCache
  resetVecCircuitState = queries.resetVecCircuitState

  const vecCache = await import('../src/queries/vec-cache.js')
  getVecCircuitState = vecCache.getVecCircuitState
  getVecKnnCacheStats = vecCache.getVecKnnCacheStats
  isVecCircuitOpen = vecCache.isVecCircuitOpen
  recordVecScanTiming = vecCache.recordVecScanTiming
  DEFAULT_VEC_SCAN_BUDGET_MS = vecCache.DEFAULT_VEC_SCAN_BUDGET_MS
  DEFAULT_VEC_CIRCUIT_CONSECUTIVE_SLOW = vecCache.DEFAULT_VEC_CIRCUIT_CONSECUTIVE_SLOW
  resolveVecScanBudgetMs = vecCache.resolveVecScanBudgetMs
  resolveVecCircuitConsecutiveSlow = vecCache.resolveVecCircuitConsecutiveSlow

  const srv = await import('./helpers/server.js')
  startServer = srv.startServer
  stopServer = srv.stopServer
  API = await startServer()
})

beforeEach(() => {
  globalThis.fetch = originalFetch
  process.env.OPENAI_API_KEY = 'test-openai-key'
  process.env.VEC_KNN_CACHE_TTL_MS = '60000'
  process.env.VEC_CIRCUIT_TRIP_MS = '2000'
  process.env.VEC_CIRCUIT_COOLDOWN_MS = '60000'
  delete process.env.VEC_CIRCUIT_CONSECUTIVE_SLOW
  delete process.env.VEC_CIRCUIT_SLOW_MS
  setVecClock(null)
  resetVecKnnCache()
  resetVecCircuitState()
  resetQueryEmbeddingCache()
})

afterEach(() => {
  globalThis.fetch = originalFetch
  delete process.env.VEC_CIRCUIT_CONSECUTIVE_SLOW
  delete process.env.VEC_CIRCUIT_SLOW_MS
  setVecClock(null)
  resetVecKnnCache()
  resetVecCircuitState()
  resetQueryEmbeddingCache()
})

after(async () => {
  process.env = { ...originalEnv }
  globalThis.fetch = originalFetch
  await stopServer()
})

describe('sqlite-vec bounded KNN cache (#517)', () => {
  it('cache hit skips both OpenAI embed call and second KNN query, and mutating results does not corrupt cache', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const mem = createIsolatedVecDb()
    try {
      insertService(mem, 'vc-1', 'Alpha Telemetry', { description: 'Atmospheric telemetry', protocol: 'x402', category: 'ai', price_usd: 0.01 })
      insertService(mem, 'vc-2', 'Beta Forecast', { description: 'Long-range forecast', protocol: 'L402', category: 'finance', price_usd: 0.50 })
      syncVecEmbedding('vc-1', Buffer.from(makeUnitVectorWithCosine(0.95).buffer), mem)
      syncVecEmbedding('vc-2', Buffer.from(makeUnitVectorWithCosine(0.80).buffer), mem)

      let openAiCalls = 0
      stubOpenAI(makeUnitQueryVector(), () => { openAiCalls++ })

      // Spy on prepare() to count KNN queries
      let knnQueries = 0
      const origPrepare = mem.prepare.bind(mem)
      mem.prepare = (sql) => {
        if (String(sql).includes('vec_service_embeddings WHERE embedding MATCH')) knnQueries++
        return origPrepare(sql)
      }

      const r1 = await queryServicesHybrid(mem, { q: 'weather signals', rawLimit: 50 }, API_COLUMNS)
      assert.equal(r1.degradedReason, null)
      assert.equal(openAiCalls, 1)
      assert.equal(knnQueries, 1)
      assert.deepEqual(r1.services.map(s => s.id), ['vc-1', 'vc-2'])

      // Mutate returned objects to ensure cache isolation
      r1.services[0].name = 'MUTATED'
      r1.services.pop()

      // Clear OpenAI embedding cache so only the KNN cache can avoid OpenAI
      resetQueryEmbeddingCache()

      const r2 = await queryServicesHybrid(mem, { q: 'weather signals', rawLimit: 50 }, API_COLUMNS)
      assert.equal(r2.degradedReason, null)
      assert.equal(openAiCalls, 1, 'KNN cache hit must skip embedQueryForRead / OpenAI call')
      assert.equal(knnQueries, 1, 'KNN cache hit must skip second sqlite-vec KNN scan')
      assert.deepEqual(r2.services.map(s => s.id), ['vc-1', 'vc-2'])
      assert.equal(r2.services[0].name, 'Alpha Telemetry')

      const stats = getVecKnnCacheStats()
      assert.equal(stats.size, 1)
      assert.equal(stats.hits, 1)
      assert.equal(stats.misses, 1)

      // Filtered queries on cached KNN hit must apply filters accurately
      const filteredProto = await queryServicesHybrid(mem, { q: 'weather signals', protocol: 'L402', rawLimit: 50 }, API_COLUMNS)
      assert.equal(knnQueries, 1, 'filtered query with same (db, q, K) must reuse cached KNN scores')
      assert.deepEqual(filteredProto.services.map(s => s.id), ['vc-2'])

      const filteredCat = await queryServicesHybrid(mem, { q: 'weather signals', category: 'ai', rawLimit: 50 }, API_COLUMNS)
      assert.deepEqual(filteredCat.services.map(s => s.id), ['vc-1'])

      const filteredPrice = await queryServicesHybrid(mem, { q: 'weather signals', max_price_usd: '0.05', rawLimit: 50 }, API_COLUMNS)
      assert.deepEqual(filteredPrice.services.map(s => s.id), ['vc-1'])
    } finally {
      mem.close()
    }
  })

  it('keys by (dbHandleId, normalized q) so distinct DB handles do not collide while distinct limits reuse fixed-K=200 cache', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const dbA = createIsolatedVecDb()
    const dbB = createIsolatedVecDb()
    try {
      insertService(dbA, 'dba-1', 'Only In A')
      syncVecEmbedding('dba-1', Buffer.from(makeUnitVectorWithCosine(0.9).buffer), dbA)

      insertService(dbB, 'dbb-1', 'Only In B')
      syncVecEmbedding('dbb-1', Buffer.from(makeUnitVectorWithCosine(0.9).buffer), dbB)

      let openAiCalls = 0
      stubOpenAI(makeUnitQueryVector(), () => { openAiCalls++ })

      const a50 = await queryServicesHybrid(dbA, { q: 'shared query', rawLimit: 50 }, API_COLUMNS)
      assert.deepEqual(a50.services.map(s => s.id), ['dba-1'])

      resetQueryEmbeddingCache()
      // Same q, different DB handle -> must miss KNN cache and return dbB's service
      const b50 = await queryServicesHybrid(dbB, { q: 'shared query', rawLimit: 50 }, API_COLUMNS)
      assert.deepEqual(b50.services.map(s => s.id), ['dbb-1'])
      assert.equal(openAiCalls, 2)

      resetQueryEmbeddingCache()
      // Same DB handle and q, different limit (rawLimit=200 vs 50) -> reuses fixed-K=200 cached entry
      const a200 = await queryServicesHybrid(dbA, { q: 'shared query', rawLimit: 200 }, API_COLUMNS)
      assert.deepEqual(a200.services.map(s => s.id), ['dba-1'])
      assert.equal(openAiCalls, 2)
      assert.equal(getVecKnnCacheStats().size, 2)
    } finally {
      dbA.close()
      dbB.close()
    }
  })

  it('preserves semantic_cap=true on cached hits when raw KNN returned K rows including corrupt NaN rows', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const mem = createIsolatedVecDb()
    try {
      insertService(mem, 'nan-0', 'Corrupt Row')
      syncVecEmbedding('nan-0', Buffer.from(makeNaNVector().buffer), mem)
      const validVec = makeUnitVectorWithCosine(0.8)
      for (let i = 0; i < 49; i++) {
        insertService(mem, `ok-${i}`, `Valid Row ${i}`)
        syncVecEmbedding(`ok-${i}`, Buffer.from(validVec.buffer), mem)
      }

      stubOpenAI(makeUnitQueryVector())
      const first = await queryServicesHybrid(mem, { q: 'nan cap probe', rawLimit: 50 }, API_COLUMNS)
      assert.equal(first.degradedReason, null)
      assert.equal(first.semantic_cap, true)
      assert.equal(first.services.length, 49)

      const second = await queryServicesHybrid(mem, { q: 'nan cap probe', rawLimit: 50 }, API_COLUMNS)
      assert.equal(second.degradedReason, null)
      assert.equal(second.semantic_cap, true, 'cached hit must preserve semantic_cap from rawRowCount')
      assert.equal(second.services.length, 49)
      assert.equal(getVecKnnCacheStats().hits, 1)
    } finally {
      mem.close()
    }
  })

  it('bypasses cache for q.length > 256, VEC_KNN_CACHE_TTL_MS=0, and does not cache vec-error or vec-unbuilt', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const mem = createIsolatedVecDb()
    try {
      insertService(mem, 'bp-1', 'Bypass Probe')

      // 1. vec-unbuilt (0 rows in vec_service_embeddings) -> must not cache and must not trip slow-vec breaker
      stubOpenAI(makeUnitQueryVector())
      let slowClock = 10_000
      setVecClock(() => {
        slowClock += 5000
        return slowClock
      })
      const unbuilt = await queryServicesHybrid(mem, { q: 'unbuilt probe', rawLimit: 50 }, API_COLUMNS)
      assert.equal(unbuilt.degradedReason, 'vec-unbuilt')
      assert.equal(getVecKnnCacheStats().size, 0)
      assert.equal(getVecCircuitState().state, 'closed')
      assert.equal(getVecCircuitState().trips, 0)

      // 2. vec-error (missing table) -> must not cache and must not trip slow-vec breaker
      mem.exec('ALTER TABLE vec_service_embeddings RENAME TO vec_stashed')
      const vecErr = await queryServicesHybrid(mem, { q: 'error probe', rawLimit: 50 }, API_COLUMNS)
      assert.equal(vecErr.degradedReason, 'vec-error')
      assert.equal(getVecKnnCacheStats().size, 0)
      assert.equal(getVecCircuitState().state, 'closed')
      assert.equal(getVecCircuitState().trips, 0)
      mem.exec('ALTER TABLE vec_stashed RENAME TO vec_service_embeddings')
      setVecClock(null)

      // Populate index now
      syncVecEmbedding('bp-1', Buffer.from(makeUnitVectorWithCosine(0.9).buffer), mem)

      // 3. q.length > 256 -> bypasses cache
      const longQ = 'x'.repeat(257)
      await queryServicesHybrid(mem, { q: longQ, rawLimit: 50 }, API_COLUMNS)
      assert.equal(getVecKnnCacheStats().size, 0)

      // 4. VEC_KNN_CACHE_TTL_MS=0 -> bypasses cache dynamically
      process.env.VEC_KNN_CACHE_TTL_MS = '0'
      await queryServicesHybrid(mem, { q: 'disabled ttl probe', rawLimit: 50 }, API_COLUMNS)
      assert.equal(getVecKnnCacheStats().size, 0)
    } finally {
      mem.close()
    }
  })

  it('evicts least-recently-used entry past 200 entries', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const mem = createIsolatedVecDb()
    try {
      insertService(mem, 'lru-1', 'LRU Service')
      syncVecEmbedding('lru-1', Buffer.from(makeUnitVectorWithCosine(0.9).buffer), mem)
      stubOpenAI(makeUnitQueryVector())

      // Fill 200 distinct queries: q-0 .. q-199
      for (let i = 0; i < 200; i++) {
        await queryServicesHybrid(mem, { q: `lru-query-${i}`, rawLimit: 50 }, API_COLUMNS)
      }
      assert.equal(getVecKnnCacheStats().size, 200)

      // Touch q-0 to refresh its recency so q-1 becomes the oldest
      await queryServicesHybrid(mem, { q: 'lru-query-0', rawLimit: 50 }, API_COLUMNS)
      const hitsAfterTouch = getVecKnnCacheStats().hits
      assert.equal(hitsAfterTouch, 1)

      // Insert 201st entry -> should evict q-1, keep q-0
      await queryServicesHybrid(mem, { q: 'lru-query-200', rawLimit: 50 }, API_COLUMNS)
      assert.equal(getVecKnnCacheStats().size, 200)

      // q-0 should still be a hit
      await queryServicesHybrid(mem, { q: 'lru-query-0', rawLimit: 50 }, API_COLUMNS)
      assert.equal(getVecKnnCacheStats().hits, hitsAfterTouch + 1, 'q-0 should remain cached after LRU touch')

      // q-1 should have been evicted (miss)
      const missesBefore = getVecKnnCacheStats().misses
      await queryServicesHybrid(mem, { q: 'lru-query-1', rawLimit: 50 }, API_COLUMNS)
      assert.equal(getVecKnnCacheStats().misses, missesBefore + 1, 'q-1 should have been evicted as LRU')
    } finally {
      mem.close()
    }
  })
})

describe('slow-vec circuit breaker and live /api/v1/health telemetry (#517)', () => {
  it('trips on slow scan, anchors cooldown to finishedAt, serves cached hits semantically, fast-fails uncached misses before OpenAI, and recovers', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const mem = createIsolatedVecDb()
    try {
      insertService(mem, 'cb-1', 'Circuit Target', { description: 'Semantically matched service' })
      syncVecEmbedding('cb-1', Buffer.from(makeUnitVectorWithCosine(0.95).buffer), mem)

      let openAiCalls = 0
      stubOpenAI(makeUnitQueryVector(), () => { openAiCalls++ })

      // Clock starts at 100_000. On the slow scan, startedAt = 100_000 and finishedAt = 130_000 (30s > 2s tripMs).
      // Cooldown is 60_000ms, so:
      //   startedAt + cooldownMs  = 160_000
      //   finishedAt + cooldownMs = 190_000
      let now = 100_000
      let simulateSlowScan = true
      let scanClockReads = 0
      setVecClock(() => {
        if (simulateSlowScan) {
          scanClockReads++
          if (scanClockReads === 2) {
            now = 130_000
            simulateSlowScan = false
          }
        }
        return now
      })

      // 1. Triggering slow scan returns valid merged results AND caches them
      const triggerRes = await queryServicesHybrid(mem, { q: 'hot cached query', rawLimit: 50 }, API_COLUMNS)
      assert.equal(triggerRes.degradedReason, null, 'triggering slow scan must still return valid semantic results')
      assert.deepEqual(triggerRes.services.map(s => s.id), ['cb-1'])
      assert.equal(openAiCalls, 1)

      const trippedState = getVecCircuitState()
      assert.equal(trippedState.state, 'open')
      assert.equal(trippedState.trips, 1)
      assert.equal(trippedState.last_slow_ms, 30_000)
      assert.equal(trippedState.opened_at, new Date(130_000).toISOString())
      assert.equal(trippedState.cooldown_until, new Date(190_000).toISOString())

      // 2. Advance past startedAt + cooldownMs (160_000) to 170_000 (< finishedAt + cooldownMs = 190_000):
      //    breaker MUST still be open (proves anchor is finishedAt, not startedAt)
      now = 170_000
      assert.equal(getVecCircuitState().state, 'open', 'breaker must stay open until finishedAt + cooldownMs')

      // 3. Cached hot query MUST still be served semantically while breaker is open (with 0 OpenAI calls)
      resetQueryEmbeddingCache()
      const cachedWhileOpen = await queryServicesHybrid(mem, { q: 'hot cached query', rawLimit: 50 }, API_COLUMNS)
      assert.equal(cachedWhileOpen.degradedReason, null, 'cached query must stay semantic while circuit is open')
      assert.deepEqual(cachedWhileOpen.services.map(s => s.id), ['cb-1'])
      assert.equal(openAiCalls, 1, 'cached query while open must not call OpenAI')

      // 4. Uncached query while open MUST fast-fail with vec-slow-circuit BEFORE calling OpenAI
      const uncachedWhileOpen = await queryServicesHybrid(mem, { q: 'cold uncached query', rawLimit: 50 }, API_COLUMNS)
      assert.equal(uncachedWhileOpen.degradedReason, 'vec-slow-circuit')
      assert.equal(uncachedWhileOpen.semantic_cap, false)
      assert.equal(openAiCalls, 1, 'fast-fail must happen before embedQueryForRead / OpenAI')

      // 5. OPENAI_API_KEY unset MUST preserve no-api-key even while breaker is open and hot query is cached
      delete process.env.OPENAI_API_KEY
      const noKeyCached = await queryServicesHybrid(mem, { q: 'hot cached query', rawLimit: 50 }, API_COLUMNS)
      assert.equal(noKeyCached.degradedReason, 'no-api-key')
      const noKeyCold = await queryServicesHybrid(mem, { q: 'cold uncached query', rawLimit: 50 }, API_COLUMNS)
      assert.equal(noKeyCold.degradedReason, 'no-api-key')
      process.env.OPENAI_API_KEY = 'test-openai-key'

      // 6. Advance to cooldownUntil (190_000) -> circuit closes and uncached query runs semantically again
      now = 190_000
      assert.equal(getVecCircuitState().state, 'closed')
      const recovered = await queryServicesHybrid(mem, { q: 'cold uncached query', rawLimit: 50 }, API_COLUMNS)
      assert.equal(recovered.degradedReason, null)
      assert.deepEqual(recovered.services.map(s => s.id), ['cb-1'])
      assert.equal(openAiCalls, 2)
    } finally {
      mem.close()
    }
  })

  it('disables circuit breaker cleanly when VEC_CIRCUIT_TRIP_MS=0 or VEC_CIRCUIT_COOLDOWN_MS=0', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const mem = createIsolatedVecDb()
    try {
      insertService(mem, 'dis-1', 'Disable Target')
      syncVecEmbedding('dis-1', Buffer.from(makeUnitVectorWithCosine(0.9).buffer), mem)
      stubOpenAI(makeUnitQueryVector())

      // VEC_CIRCUIT_TRIP_MS=0 must NEVER act as a 0ms trip threshold
      process.env.VEC_CIRCUIT_TRIP_MS = '0'
      process.env.VEC_KNN_CACHE_TTL_MS = '0'
      let now = 10_000
      setVecClock(() => {
        now += 5000
        return now
      })

      const r1 = await queryServicesHybrid(mem, { q: 'zero trip probe', rawLimit: 50 }, API_COLUMNS)
      assert.equal(r1.degradedReason, null)
      assert.equal(getVecCircuitState().state, 'closed')
      assert.equal(getVecCircuitState().trips, 0)

      // VEC_CIRCUIT_COOLDOWN_MS=0 also disables breaker
      process.env.VEC_CIRCUIT_TRIP_MS = '100'
      process.env.VEC_CIRCUIT_COOLDOWN_MS = '0'
      const r2 = await queryServicesHybrid(mem, { q: 'zero cooldown probe', rawLimit: 50 }, API_COLUMNS)
      assert.equal(r2.degradedReason, null)
      assert.equal(getVecCircuitState().state, 'closed')
      assert.equal(getVecCircuitState().trips, 0)
    } finally {
      mem.close()
    }
  })

  it('emits X-402index-Search-Degraded: vec-slow-circuit and exposes live vec_circuit + vec_knn_cache on GET /api/v1/health', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const id = 'http-vec-circuit-1'
    db.prepare(`
      INSERT OR REPLACE INTO services (id, name, description, url, protocol, source, health_status, status, hostname)
      VALUES (?, 'HttpVecTarget', 'HTTP vec circuit target', 'https://http-vec-circuit.example.com/api', 'x402', 'test', 'healthy', 'active', 'http-vec-circuit.example.com')
    `).run(id)
    syncVecEmbedding(id, Buffer.from(makeUnitVectorWithCosine(0.95).buffer), db)

    try {
      stubOpenAI(makeUnitQueryVector())

      let now = 500_000
      let slow = true
      let reads = 0
      setVecClock(() => {
        if (slow) {
          reads++
          if (reads === 2) {
            now = 505_000
            slow = false
          }
        }
        return now
      })

      // Trigger slow scan on singleton DB via HTTP
      const res1 = await originalFetch(`${API}/api/v1/services?q=http+slow+trigger`)
      assert.equal(res1.status, 200)
      assert.equal(res1.headers.get('x-402index-search-degraded'), null)

      // Next uncached HTTP search must return X-402index-Search-Degraded: vec-slow-circuit
      const res2 = await originalFetch(`${API}/api/v1/services?q=http+uncached+while+open`)
      assert.equal(res2.status, 200)
      assert.equal(res2.headers.get('x-402index-search-degraded'), 'vec-slow-circuit')
      assert.equal(res2.headers.get('x-402index-semantic-cap'), 'false')

      // GET /api/v1/health exposes live vec_circuit + vec_knn_cache
      const healthRes = await originalFetch(`${API}/api/v1/health`)
      assert.equal(healthRes.status, 200)
      const health = await healthRes.json()
      assert.equal(health.vec_circuit.state, 'open')
      assert.equal(health.vec_circuit.trips, 1)
      assert.equal(health.vec_circuit.last_slow_ms, 5000)
      assert.equal(health.vec_circuit.opened_at, new Date(505_000).toISOString())
      assert.equal(health.vec_circuit.cooldown_until, new Date(565_000).toISOString())
      assert.equal(health.vec_circuit.trip_ms, 2000)
      assert.equal(health.vec_circuit.cooldown_ms, 60_000)
      assert.equal(health.vec_knn_cache.size, 1)
      assert.equal(health.vec_knn_cache.hits, 0)
      assert.equal(health.vec_knn_cache.misses, 2)

      // Advance clock past cooldown and re-check /api/v1/health immediately (must reflect live closed state)
      now = 565_000
      const healthRes2 = await originalFetch(`${API}/api/v1/health`)
      assert.equal(healthRes2.status, 200)
      const health2 = await healthRes2.json()
      assert.equal(health2.vec_circuit.state, 'closed')
      assert.equal(health2.vec_knn_cache.size, 0, 'expired KNN entry should be pruned lazily on read')
    } finally {
      deleteVecEmbedding(id, db)
      db.prepare('DELETE FROM services WHERE id = ?').run(id)
    }
  })
})

describe('consecutive slow-scan breaker and post-await concurrency (#551)', () => {
  it('trips on 5 consecutive scans >500ms, resets streak on <=500ms and on every trip (single or consecutive)', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const mem = createIsolatedVecDb()
    const warnings = []
    const origWarn = console.warn
    console.warn = (...a) => warnings.push(a.join(' '))
    try {
      insertService(mem, 'cs-1', 'Consecutive Slow Target')
      syncVecEmbedding('cs-1', Buffer.from(makeUnitVectorWithCosine(0.95).buffer), mem)
      stubOpenAI(makeUnitQueryVector())

      let now = 1_000_000
      let scanDurationMs = 600
      setVecClock(() => now)

      // Advance `now` by `scanDurationMs` right inside the synchronous KNN scan
      const origPrepare = mem.prepare.bind(mem)
      mem.prepare = (sql) => {
        const stmt = origPrepare(sql)
        if (String(sql).includes('vec_service_embeddings WHERE embedding MATCH')) {
          const origAll = stmt.all.bind(stmt)
          stmt.all = (...args) => {
            const rows = origAll(...args)
            now += scanDurationMs
            return rows
          }
        }
        return stmt
      }

      const runTimedQuery = async (q, durationMs) => {
        scanDurationMs = durationMs
        return queryServicesHybrid(mem, { q, rawLimit: 50 }, API_COLUMNS)
      }

      // 4 consecutive scans at 600ms -> stays closed
      for (let i = 1; i <= 4; i++) {
        const res = await runTimedQuery(`slow-streak-a-${i}`, 600)
        assert.equal(res.degradedReason, null)
        assert.equal(getVecCircuitState().state, 'closed', `scan ${i} at 600ms must not trip yet`)
        assert.equal(getVecCircuitState().trips, 0)
      }

      // 1 scan at 500ms (<= budgetMs) -> resets streak
      const boundaryRes = await runTimedQuery('boundary-500ms', 500)
      assert.equal(boundaryRes.degradedReason, null)
      assert.equal(getVecCircuitState().state, 'closed')
      assert.equal(getVecCircuitState().trips, 0)

      // 4 more scans at 600ms -> still closed because streak reset
      for (let i = 1; i <= 4; i++) {
        const res = await runTimedQuery(`slow-streak-b-${i}`, 600)
        assert.equal(res.degradedReason, null)
        assert.equal(getVecCircuitState().state, 'closed', `post-reset scan ${i} at 600ms must not trip`)
        assert.equal(getVecCircuitState().trips, 0)
      }

      // 5th consecutive scan at 600ms -> trips breaker
      const tripRes = await runTimedQuery('slow-streak-b-5', 600)
      assert.equal(tripRes.degradedReason, null)
      const stateAfterTrip = getVecCircuitState()
      assert.equal(stateAfterTrip.state, 'open')
      assert.equal(stateAfterTrip.trips, 1)
      assert.equal(stateAfterTrip.last_slow_ms, 600)
      assert.deepEqual(
        Object.keys(stateAfterTrip).sort(),
        ['cooldown_ms', 'cooldown_until', 'last_slow_ms', 'opened_at', 'state', 'trip_ms', 'trips'],
        'getVecCircuitState must preserve exact 7-key OpenAPI contract',
      )
      assert.ok(
        warnings.some(w => w.includes('5 consecutive scans > 500ms')),
        `expected consecutive-slow warning log, got: ${JSON.stringify(warnings)}`,
      )

      // Advance past cooldown -> 1st 600ms scan after recovery MUST NOT immediately re-trip
      now += 60_000
      assert.equal(getVecCircuitState().state, 'closed')
      const recoveryRes = await runTimedQuery('post-cooldown-1', 600)
      assert.equal(recoveryRes.degradedReason, null)
      assert.equal(getVecCircuitState().state, 'closed', '1st slow scan after recovery must not re-trip')
      assert.equal(getVecCircuitState().trips, 1)

      // 3 more slow scans (total 4 in streak) + 1 single-scan trip (>2000ms) -> resets consecutiveSlow
      for (let i = 2; i <= 4; i++) {
        await runTimedQuery(`pre-single-${i}`, 600)
      }
      assert.equal(getVecCircuitState().state, 'closed')

      await runTimedQuery('single-trip-2500ms', 2500)
      assert.equal(getVecCircuitState().state, 'open')
      assert.equal(getVecCircuitState().trips, 2)
      assert.equal(getVecCircuitState().last_slow_ms, 2500)

      // Advance past cooldown -> 1st 600ms scan MUST NOT re-trip (proves single-scan trip reset consecutiveSlow)
      now += 60_000
      assert.equal(getVecCircuitState().state, 'closed')
      await runTimedQuery('post-single-recovery-1', 600)
      assert.equal(getVecCircuitState().state, 'closed', 'single-scan trip must reset consecutiveSlow streak')
      assert.equal(getVecCircuitState().trips, 2)
    } finally {
      console.warn = origWarn
      mem.close()
    }
  })

  it('enforces disable and split-brain semantics across VEC_CIRCUIT_CONSECUTIVE_SLOW, VEC_CIRCUIT_SLOW_MS, VEC_CIRCUIT_TRIP_MS, and VEC_CIRCUIT_COOLDOWN_MS', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    assert.equal(DEFAULT_VEC_SCAN_BUDGET_MS, 500)
    assert.equal(DEFAULT_VEC_CIRCUIT_CONSECUTIVE_SLOW, 5)
    assert.equal(resolveVecScanBudgetMs({}), 500)
    assert.equal(resolveVecCircuitConsecutiveSlow({}), 5)
    assert.equal(resolveVecScanBudgetMs({ VEC_CIRCUIT_SLOW_MS: '0' }), 0)
    assert.equal(resolveVecCircuitConsecutiveSlow({ VEC_CIRCUIT_CONSECUTIVE_SLOW: '0' }), 0)

    let now = 2_000_000
    setVecClock(() => now)

    // 1. VEC_CIRCUIT_CONSECUTIVE_SLOW=0 disables consecutive tripping while single-scan >2000ms still trips
    process.env.VEC_CIRCUIT_CONSECUTIVE_SLOW = '0'
    for (let i = 0; i < 6; i++) {
      const r = recordVecScanTiming(now, now + 600)
      assert.equal(r.tripped, false)
      assert.equal(r.consecutiveCount, 0)
    }
    assert.equal(isVecCircuitOpen(), false)
    assert.equal(getVecCircuitState().state, 'closed')

    const singleTrip = recordVecScanTiming(now, now + 2500)
    assert.equal(singleTrip.tripped, true)
    assert.equal(singleTrip.tripReason, 'single-scan')
    assert.equal(isVecCircuitOpen(), true)
    assert.equal(getVecCircuitState().state, 'open')
    resetVecCircuitState()

    // 2. VEC_CIRCUIT_SLOW_MS=0 disables consecutive tripping without treating 0 as a 0ms threshold
    delete process.env.VEC_CIRCUIT_CONSECUTIVE_SLOW
    process.env.VEC_CIRCUIT_SLOW_MS = '0'
    for (let i = 0; i < 6; i++) {
      const r = recordVecScanTiming(now, now + 600)
      assert.equal(r.tripped, false)
      assert.equal(r.consecutiveCount, 0)
    }
    assert.equal(isVecCircuitOpen(), false)
    assert.equal(getVecCircuitState().trips, 0)
    resetVecCircuitState()

    // 3. VEC_CIRCUIT_TRIP_MS=0 with VEC_CIRCUIT_CONSECUTIVE_SLOW=5:
    //    1 scan of 5000ms does NOT trip, but 5 consecutive >500ms scans DO open isVecCircuitOpen() & getVecCircuitState()
    delete process.env.VEC_CIRCUIT_SLOW_MS
    process.env.VEC_CIRCUIT_TRIP_MS = '0'
    process.env.VEC_CIRCUIT_CONSECUTIVE_SLOW = '5'

    const firstBig = recordVecScanTiming(now, now + 5000)
    assert.equal(firstBig.tripped, false)
    assert.equal(firstBig.consecutiveCount, 1)
    assert.equal(isVecCircuitOpen(), false)
    assert.equal(getVecCircuitState().state, 'closed')

    for (let i = 2; i <= 4; i++) {
      const r = recordVecScanTiming(now, now + 600)
      assert.equal(r.tripped, false)
      assert.equal(r.consecutiveCount, i)
    }
    const fifthSlow = recordVecScanTiming(now, now + 600)
    assert.equal(fifthSlow.tripped, true)
    assert.equal(fifthSlow.tripReason, 'consecutive-slow')
    assert.equal(fifthSlow.consecutiveCount, 5)
    assert.equal(isVecCircuitOpen(), true, 'isVecCircuitOpen must reflect open breaker when VEC_CIRCUIT_TRIP_MS=0')
    assert.equal(getVecCircuitState().state, 'open', 'getVecCircuitState must reflect open breaker when VEC_CIRCUIT_TRIP_MS=0')
    resetVecCircuitState()

    // 4. VEC_CIRCUIT_COOLDOWN_MS=0 disables both single-scan and consecutive-slow without mutating state
    process.env.VEC_CIRCUIT_TRIP_MS = '2000'
    process.env.VEC_CIRCUIT_CONSECUTIVE_SLOW = '2'
    process.env.VEC_CIRCUIT_COOLDOWN_MS = '0'
    for (let i = 0; i < 5; i++) {
      const r = recordVecScanTiming(now, now + 5000)
      assert.equal(r.tripped, false)
      assert.equal(r.consecutiveCount, 0)
    }
    const disabledState = getVecCircuitState()
    assert.equal(disabledState.state, 'closed')
    assert.equal(disabledState.trips, 0)
    assert.equal(disabledState.opened_at, null)
    assert.equal(disabledState.cooldown_until, null)
    assert.equal(disabledState.last_slow_ms, null)
    assert.equal(isVecCircuitOpen(), false)
  })

  it('post-await cache re-check coalesces concurrent identical queries into 1 embed + 1 KNN scan, preserves filters & semantic_cap even when scan #1 trips breaker, and counts 1 miss sequentially', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const mem = createIsolatedVecDb()
    try {
      const vec = makeUnitVectorWithCosine(0.9)
      insertService(mem, 'conc-l402', 'Lightning Endpoint', { protocol: 'L402', description: 'Paid L402 API' })
      syncVecEmbedding('conc-l402', Buffer.from(vec.buffer), mem)
      for (let i = 0; i < 49; i++) {
        insertService(mem, `conc-x402-${i}`, `x402 Endpoint ${i}`, { protocol: 'x402', description: 'Paid x402 API' })
        syncVecEmbedding(`conc-x402-${i}`, Buffer.from(vec.buffer), mem)
      }

      // Deferred OpenAI fetch so both concurrent requests pass pre-await checks before embed settles
      let openAiCalls = 0
      let resolveOpenAi
      const openAiGate = new Promise(resolve => { resolveOpenAi = resolve })
      const realFetch = originalFetch
      globalThis.fetch = async (url, opts) => {
        if (typeof url === 'string' && url.includes('openai.com')) {
          openAiCalls++
          await openAiGate
          return {
            ok: true,
            status: 200,
            json: async () => ({
              data: [{ embedding: Array.from(makeUnitQueryVector()) }],
              model: 'text-embedding-3-small',
              usage: { prompt_tokens: 5, total_tokens: 5 },
            }),
          }
        }
        return realFetch(url, opts)
      }

      let now = 3_000_000
      setVecClock(() => now)

      let knnQueries = 0
      const origPrepare = mem.prepare.bind(mem)
      mem.prepare = (sql) => {
        const stmt = origPrepare(sql)
        if (String(sql).includes('vec_service_embeddings WHERE embedding MATCH')) {
          const origAll = stmt.all.bind(stmt)
          stmt.all = (...args) => {
            knnQueries++
            const rows = origAll(...args)
            // First scan takes 3000ms (> 2000ms tripMs) to trip the slow-vec breaker
            now += 3000
            return rows
          }
        }
        return stmt
      }

      const p1 = queryServicesHybrid(mem, { q: 'concurrent same', rawLimit: 50 }, API_COLUMNS)
      const p2 = queryServicesHybrid(mem, { q: 'concurrent same', protocol: 'L402', rawLimit: 50 }, API_COLUMNS)

      // Release the single coalesced OpenAI embed call
      resolveOpenAi()
      const [r1, r2] = await Promise.all([p1, p2])

      assert.equal(openAiCalls, 1, 'concurrent identical queries must coalesce to 1 OpenAI embed call')
      assert.equal(knnQueries, 1, 'post-await KNN cache re-check must prevent 2nd synchronous KNN scan')
      assert.equal(getVecCircuitState().state, 'open', '1st slow scan should have tripped the slow-vec breaker')
      assert.equal(r1.degradedReason, null)
      assert.equal(r2.degradedReason, null, '2nd waiter must get post-await cache hit before circuit check')
      assert.equal(r1.semantic_cap, true)
      assert.equal(r2.semantic_cap, true, 'post-await cache hit must preserve semantic_cap')
      assert.equal(r1.services.length, 50)
      assert.deepEqual(r2.services.map(s => s.id), ['conc-l402'], 'filtered query must return only matching L402 rows')

      // Verify sequential cold miss still records vec_knn_cache.misses === 1 (no double-counting)
      resetVecKnnCache()
      resetVecCircuitState()
      resetQueryEmbeddingCache()
      stubOpenAI(makeUnitQueryVector())
      now = 4_000_000
      const seq = await queryServicesHybrid(mem, { q: 'sequential cold check', rawLimit: 50 }, API_COLUMNS)
      assert.equal(seq.degradedReason, null)
      assert.equal(getVecKnnCacheStats().misses, 1, 'sequential cold query must count exactly 1 KNN cache miss')
    } finally {
      mem.close()
    }
  })

  it('post-await circuit re-check degrades concurrent distinct waiter with vec-slow-circuit when 1st scan trips breaker', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const mem = createIsolatedVecDb()
    try {
      insertService(mem, 'dist-1', 'Distinct Target')
      syncVecEmbedding('dist-1', Buffer.from(makeUnitVectorWithCosine(0.95).buffer), mem)

      const gates = new Map()
      const makeGate = (input) => {
        let resolve
        const promise = new Promise(r => { resolve = r })
        gates.set(input, { promise, resolve })
      }
      makeGate('distinct first')
      makeGate('distinct second')

      const realFetch = originalFetch
      globalThis.fetch = async (url, opts) => {
        if (typeof url === 'string' && url.includes('openai.com')) {
          const parsed = JSON.parse(opts.body)
          const gate = gates.get(parsed.input)
          if (gate) await gate.promise
          return {
            ok: true,
            status: 200,
            json: async () => ({
              data: [{ embedding: Array.from(makeUnitQueryVector()) }],
              model: 'text-embedding-3-small',
              usage: { prompt_tokens: 5, total_tokens: 5 },
            }),
          }
        }
        return realFetch(url, opts)
      }

      let now = 5_000_000
      setVecClock(() => now)

      let knnQueries = 0
      const origPrepare = mem.prepare.bind(mem)
      mem.prepare = (sql) => {
        const stmt = origPrepare(sql)
        if (String(sql).includes('vec_service_embeddings WHERE embedding MATCH')) {
          const origAll = stmt.all.bind(stmt)
          stmt.all = (...args) => {
            knnQueries++
            const rows = origAll(...args)
            now += 3000 // trip the slow-vec breaker (> 2000ms)
            return rows
          }
        }
        return stmt
      }

      const p1 = queryServicesHybrid(mem, { q: 'distinct first', rawLimit: 50 }, API_COLUMNS)
      const p2 = queryServicesHybrid(mem, { q: 'distinct second', rawLimit: 50 }, API_COLUMNS)

      // Let 1st query finish its embed + slow KNN scan (tripping the breaker) before 2nd embed resolves
      gates.get('distinct first').resolve()
      const r1 = await p1
      assert.equal(r1.degradedReason, null)
      assert.equal(getVecCircuitState().state, 'open')

      // Now release 2nd query's embed
      gates.get('distinct second').resolve()
      const r2 = await p2

      assert.equal(knnQueries, 1, '2nd distinct waiter must not execute a KNN scan after breaker opens')
      assert.equal(r2.degradedReason, 'vec-slow-circuit')
      assert.equal(r2.semantic_cap, false)
      assert.equal(getVecKnnCacheStats().misses, 2, 'each distinct cold query must count exactly 1 miss')
    } finally {
      mem.close()
    }
  })
})

describe('vec-cache fixed-K=200, key normalization, and half-open single-flight trial lock (#555)', () => {
  it('exports raised defaults (15m TTL, 5m cooldown, FIXED_VEC_KNN_K=200), normalizes case/whitespace/NFC, and reuses fixed-K=200 across limit=10/50/200 with effectiveK filtering & semantic_cap', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const vecCache = await import('../src/queries/vec-cache.js')
    assert.equal(vecCache.DEFAULT_VEC_KNN_CACHE_TTL_MS, 900_000)
    assert.equal(vecCache.DEFAULT_VEC_CIRCUIT_COOLDOWN_MS, 300_000)
    assert.equal(vecCache.FIXED_VEC_KNN_K, 200)

    const mem = createIsolatedVecDb()
    try {
      // Insert 120 services: rank 0..24 are x402 (cos 0.99..0.90), rank 25 is L402 (cos 0.85), rank 26..119 are x402 (cos 0.80..0.50)
      for (let i = 0; i < 120; i++) {
        const isL402 = i === 25
        const cos = 0.99 - i * 0.004
        insertService(mem, `fk-${String(i).padStart(3, '0')}`, `FixedK ${i}`, {
          protocol: isL402 ? 'L402' : 'x402',
          description: `FixedK vector item ${i}`,
        })
        syncVecEmbedding(`fk-${String(i).padStart(3, '0')}`, Buffer.from(makeUnitVectorWithCosine(cos).buffer), mem)
      }

      let openAiCalls = 0
      stubOpenAI(makeUnitQueryVector(), () => { openAiCalls++ })

      let knnQueries = 0
      let lastKnnLimit = null
      const origPrepare = mem.prepare.bind(mem)
      mem.prepare = (sql) => {
        const stmt = origPrepare(sql)
        if (String(sql).includes('vec_service_embeddings WHERE embedding MATCH')) {
          const origAll = stmt.all.bind(stmt)
          stmt.all = (...args) => {
            knnQueries++
            lastKnnLimit = args[1]
            return origAll(...args)
          }
        }
        return stmt
      }

      // 1. Query with limit=10 -> must scan vec0 with FIXED_VEC_KNN_K=200, slice to effectiveK=50 (so L402 at rank 25 is found!), semantic_cap=true (120 >= 50)
      const r10 = await queryServicesHybrid(mem, { q: '  Caf\u0065\u0301 Signals  ', protocol: 'L402', rawLimit: 10 }, API_COLUMNS)
      assert.equal(r10.degradedReason, null)
      assert.equal(knnQueries, 1)
      assert.equal(lastKnnLimit, 200, 'vec0 must always be queried with FIXED_VEC_KNN_K = 200')
      assert.equal(r10.semantic_cap, true, '120 raw rows >= effectiveK(50) => semantic_cap=true')
      assert.deepEqual(r10.services.map(s => s.id), ['fk-025'], 'effectiveK=max(50,10)=50 must include rank 25 before protocol filter')

      // 2. Query with normalized case/whitespace/NFC variant & limit=50 -> cache HIT (0 extra OpenAI or KNN calls)
      resetQueryEmbeddingCache()
      const r50 = await queryServicesHybrid(mem, { q: 'caf\u00e9 signals', rawLimit: 50 }, API_COLUMNS)
      assert.equal(r50.degradedReason, null)
      assert.equal(openAiCalls, 1, 'Case/whitespace/NFC equivalent query must hit KNN cache')
      assert.equal(knnQueries, 1)
      assert.equal(r50.semantic_cap, true, '120 raw rows >= effectiveK(50) => semantic_cap=true')
      assert.equal(r50.services.length, 50)

      // 3. Query with limit=200 -> STILL cache HIT (K dropped from cache key), returns all 120, semantic_cap=false (120 < 200)
      resetQueryEmbeddingCache()
      const r200 = await queryServicesHybrid(mem, { q: 'CAF\u00c9 SIGNALS', rawLimit: 200 }, API_COLUMNS)
      assert.equal(r200.degradedReason, null)
      assert.equal(openAiCalls, 1, 'Different limit=200 must reuse fixed-K=200 cache entry')
      assert.equal(knnQueries, 1)
      assert.equal(r200.semantic_cap, false, '120 raw rows < effectiveK(200) => semantic_cap=false')
      assert.equal(r200.services.length, 120)
    } finally {
      mem.close()
    }
  })

  it('enforces single-flight half-open trial lock after cooldown, releases on embed/vec errors without deadlock, clears cooldown only on clean scan, and ignores stale tokens after reset', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const vecCache = await import('../src/queries/vec-cache.js')
    assert.equal(typeof vecCache.tryAcquireVecCircuitTrial, 'function', 'tryAcquireVecCircuitTrial must be exported')
    assert.equal(typeof vecCache.releaseVecCircuitTrial, 'function', 'releaseVecCircuitTrial must be exported')

    const mem = createIsolatedVecDb()
    try {
      insertService(mem, 'ho-1', 'HalfOpen Target')
      syncVecEmbedding('ho-1', Buffer.from(makeUnitVectorWithCosine(0.95).buffer), mem)

      let now = 10_000_000
      setVecClock(() => now)

      // Trip the breaker
      recordVecScanTiming(now, now + 3000)
      assert.equal(getVecCircuitState().state, 'open')

      // Advance past cooldown (60_000ms in beforeEach) -> half-open!
      now += 60_000 + 3000
      assert.equal(getVecCircuitState().state, 'closed')
      assert.deepEqual(
        Object.keys(getVecCircuitState()).sort(),
        ['cooldown_ms', 'cooldown_until', 'last_slow_ms', 'opened_at', 'state', 'trip_ms', 'trips'],
      )

      // 1. Two concurrent cold callers after cooldown: caller 1 acquires trial, caller 2 fast-fails BEFORE OpenAI
      let openAiCalls = 0
      let resolveGate
      const gate = new Promise(r => { resolveGate = r })
      const realFetch = originalFetch
      globalThis.fetch = async (url, opts) => {
        if (typeof url === 'string' && url.includes('openai.com')) {
          openAiCalls++
          await gate
          return { ok: false, status: 500, json: async () => ({ error: { message: 'embed failed' } }) }
        }
        return realFetch(url, opts)
      }

      const p1 = queryServicesHybrid(mem, { q: 'half-open-trial-1', rawLimit: 50 }, API_COLUMNS)
      const p2 = queryServicesHybrid(mem, { q: 'half-open-trial-2', rawLimit: 50 }, API_COLUMNS)

      const r2 = await p2
      assert.equal(r2.degradedReason, 'vec-slow-circuit', '2nd concurrent caller during half-open must fast-fail with vec-slow-circuit')

      // Release caller 1 -> fails with embed-error -> must release trial lock (no deadlock) without clearing cooldownUntil
      resolveGate()
      const r1 = await p1
      assert.equal(r1.degradedReason, 'embed-error')
      assert.equal(openAiCalls, 1, 'Only trial caller 1 must reach OpenAI; 2nd concurrent caller must fast-fail before OpenAI')

      // 2. Trial failure via vec-error also releases lock cleanly (no deadlock)
      mem.exec('ALTER TABLE vec_service_embeddings RENAME TO vec_hidden_ho')
      stubOpenAI(makeUnitQueryVector(), () => { openAiCalls++ })
      const rVecErr = await queryServicesHybrid(mem, { q: 'half-open-vec-err', rawLimit: 50 }, API_COLUMNS)
      assert.equal(rVecErr.degradedReason, 'vec-error')
      mem.exec('ALTER TABLE vec_hidden_ho RENAME TO vec_service_embeddings')

      // 3. Clean recovery scan clears cooldownUntil so subsequent concurrent callers both run freely
      resetQueryEmbeddingCache()
      const rClean = await queryServicesHybrid(mem, { q: 'half-open-clean', rawLimit: 50 }, API_COLUMNS)
      assert.equal(rClean.degradedReason, null)
      assert.equal(getVecCircuitState().cooldown_until, null, 'Clean half-open scan must clear cooldown_until')

      // 4. Stale trial token released after resetVecCircuitState() must be ignored
      recordVecScanTiming(now, now + 3000)
      now += 65_000
      const stale = vecCache.tryAcquireVecCircuitTrial()
      assert.equal(stale.allowed, true)
      assert.equal(stale.isTrial, true)

      resetVecCircuitState()
      recordVecScanTiming(now, now + 3000)
      now += 65_000
      const fresh = vecCache.tryAcquireVecCircuitTrial()
      assert.equal(fresh.allowed, true)
      assert.equal(fresh.isTrial, true)

      // Releasing stale token must NOT release fresh trial or clear cooldownUntil
      vecCache.releaseVecCircuitTrial(stale.trialToken, true)
      const blocked = vecCache.tryAcquireVecCircuitTrial()
      assert.equal(blocked.allowed, false, 'Stale trial release must not unlock a newer trial')
      vecCache.releaseVecCircuitTrial(fresh.trialToken, true)
      assert.equal(getVecCircuitState().cooldown_until, null)
    } finally {
      mem.close()
    }
  })
})
