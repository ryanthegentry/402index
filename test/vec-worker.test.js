import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createTestDb } from './helpers/test-db.js'
import { createDiag } from '../src/util/diag.js'

if (!process.env.DB_PATH) process.env.DB_PATH = ':memory:'

const require = createRequire(import.meta.url)
const DIMS = 1536
const originalFetch = globalThis.fetch
const originalEnv = { ...process.env }

let db, SQLITE_VEC_AVAILABLE, ensureVecIndex, syncVecEmbedding, deleteVecEmbedding
let purgeSoftDeleted, pruneStaleVecEmbeddingsAsync, ensureGraphTablesSchema
let queryServicesHybrid, API_COLUMNS, resetVecKnnCache, resetVecCircuitState, setVecClock
let getVecCircuitState, recordVecScanTiming
let resetQueryEmbeddingCache
let pruneRetiredVectors, pruneRetiredVectorsAsync, ensureBazaarPresenceSchema
let pollMPP, pollMppscan
let initiateClaim, verifyClaim, bulkDeleteServices
let shutdown, resetShutdownState
let startServer, stopServer, API

let isVecWorkerEnabled, resolveVecSnapshotPath, createVecWorkerController
let startVecWorker, stopVecWorker, getActiveVecWorkerForDb, getVecWorkerStatus

function makeUnitVec(seedAngle) {
  const v = new Float32Array(DIMS)
  v[0] = Math.cos(seedAngle)
  v[1] = Math.sin(seedAngle)
  return v
}

function makeBasisVec(idx) {
  const v = new Float32Array(DIMS)
  v[idx % DIMS] = 1
  return v
}

function createIsolatedVecDb({ withGraphScores = true } = {}) {
  const mem = createTestDb()
  if (withGraphScores) {
    ensureGraphTablesSchema(mem)
  }
  ensureBazaarPresenceSchema(mem)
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
      health_status, status, provider_deleted, deleted_at, hostname,
      is_template, is_demo, registered_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'healthy', ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
  `).run(
    id,
    name,
    opts.description ?? `${name} semantic description`,
    opts.url ?? `https://${opts.hostname ?? `${id}.example.com`}/api`,
    opts.protocol ?? 'x402',
    opts.price_usd ?? 0.01,
    opts.category ?? 'ai',
    opts.source ?? 'test',
    opts.status ?? 'active',
    opts.provider_deleted ?? 0,
    opts.deleted_at ?? null,
    opts.hostname ?? `${id}.example.com`,
    opts.is_template ?? 0,
    opts.is_demo ?? 0,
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
  purgeSoftDeleted = dbMod.purgeSoftDeleted
  pruneStaleVecEmbeddingsAsync = dbMod.pruneStaleVecEmbeddingsAsync
  ensureGraphTablesSchema = dbMod.ensureGraphTablesSchema

  const workerMod = await import('../src/services/vec-worker.js')
  isVecWorkerEnabled = workerMod.isVecWorkerEnabled
  resolveVecSnapshotPath = workerMod.resolveVecSnapshotPath
  createVecWorkerController = workerMod.createVecWorkerController
  startVecWorker = workerMod.startVecWorker
  stopVecWorker = workerMod.stopVecWorker
  getActiveVecWorkerForDb = workerMod.getActiveVecWorkerForDb
  getVecWorkerStatus = workerMod.getVecWorkerStatus

  const bpMod = await import('../src/aggregators/bazaar-presence.js')
  pruneRetiredVectors = bpMod.pruneRetiredVectors
  pruneRetiredVectorsAsync = bpMod.pruneRetiredVectorsAsync
  ensureBazaarPresenceSchema = bpMod.ensureBazaarPresenceSchema

  const mppMod = await import('../src/aggregators/mpp.js')
  pollMPP = mppMod.pollMPP

  const mppscanMod = await import('../src/aggregators/mppscan.js')
  pollMppscan = mppscanMod.pollMppscan

  const dvMod = await import('../src/services/domain-verify.js')
  initiateClaim = dvMod.initiateClaim
  verifyClaim = dvMod.verifyClaim
  bulkDeleteServices = dvMod.bulkDeleteServices

  const schedMod = await import('../src/scheduler.js')
  shutdown = schedMod.shutdown
  resetShutdownState = schedMod.resetShutdownState

  ;({ resetQueryEmbeddingCache } = await import('../src/services/embeddings.js'))

  const queries = await import('../src/queries/services.js')
  queryServicesHybrid = queries.queryServicesHybrid
  API_COLUMNS = queries.API_COLUMNS
  resetVecKnnCache = queries.resetVecKnnCache
  resetVecCircuitState = queries.resetVecCircuitState
  setVecClock = queries.setVecClock

  const vecCache = await import('../src/queries/vec-cache.js')
  getVecCircuitState = vecCache.getVecCircuitState
  recordVecScanTiming = vecCache.recordVecScanTiming

  const srv = await import('./helpers/server.js')
  startServer = srv.startServer
  stopServer = srv.stopServer
  API = await startServer()
})

beforeEach(async () => {
  await stopVecWorker()
  globalThis.fetch = originalFetch
  process.env.OPENAI_API_KEY = 'test-openai-key'
  process.env.VEC_KNN_CACHE_TTL_MS = '60000'
  delete process.env.VEC_WORKER_ENABLED
  delete process.env.VEC_WORKER_TIMEOUT_MS
  delete process.env.VEC_INDEX_SNAPSHOT_PATH
  setVecClock(null)
  resetVecKnnCache()
  resetVecCircuitState()
  resetQueryEmbeddingCache()
  resetShutdownState()
})

afterEach(async () => {
  await stopVecWorker()
  globalThis.fetch = originalFetch
  setVecClock(null)
  resetVecKnnCache()
  resetVecCircuitState()
  resetQueryEmbeddingCache()
  resetShutdownState()
})

after(async () => {
  await stopVecWorker()
  process.env = { ...originalEnv }
  globalThis.fetch = originalFetch
  await stopServer()
})

describe('vec-worker config & opt-in guards (#570)', () => {
  it('defaults to opt-in (only VEC_WORKER_ENABLED === "true" enables) and disables snapshot persistence for :memory:', () => {
    assert.equal(isVecWorkerEnabled({}), false)
    assert.equal(isVecWorkerEnabled({ VEC_WORKER_ENABLED: '' }), false)
    assert.equal(isVecWorkerEnabled({ VEC_WORKER_ENABLED: 'false' }), false)
    assert.equal(isVecWorkerEnabled({ VEC_WORKER_ENABLED: '1' }), false)
    assert.equal(isVecWorkerEnabled({ VEC_WORKER_ENABLED: 'true' }), true)
    assert.equal(isVecWorkerEnabled({ VEC_WORKER_ENABLED: ' TRUE ' }), true)

    assert.equal(resolveVecSnapshotPath({ dbPath: '', env: {} }), null)
    assert.equal(resolveVecSnapshotPath({ dbPath: ':memory:', env: {} }), null)
    assert.equal(resolveVecSnapshotPath({ dbPath: 'file::memory:?cache=shared', env: {} }), null)
    assert.equal(resolveVecSnapshotPath({ dbPath: 'FILE::MEMORY:', env: {} }), null)
    assert.equal(
      resolveVecSnapshotPath({ dbPath: '/data/402index.db', env: {} }),
      '/data/vec-index-q8.bin',
    )
    assert.equal(
      resolveVecSnapshotPath({ dbPath: ':memory:', env: { VEC_INDEX_SNAPSHOT_PATH: '/tmp/custom.bin' } }),
      '/tmp/custom.bin',
    )

    // Singleton startVecWorker is a no-op when VEC_WORKER_ENABLED is unset
    const started = startVecWorker({ database: db, dbPath: ':memory:', env: {} })
    assert.equal(started, null)
    assert.equal(getActiveVecWorkerForDb(db), null)
    assert.deepEqual(getVecWorkerStatus(), {
      enabled: false,
      ready: false,
      warming: false,
      reconciling: false,
      count: 0,
      engine: null,
    })
  })
})

describe('vec-worker hydration, EXPLAIN QUERY PLAN, mutations & swap-with-last (#570)', () => {
  it('EXPLAIN QUERY PLAN confirms indexed single-key lookup on vec_service_embeddings WHERE service_id = ?', (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')
    const mem = createIsolatedVecDb()
    try {
      const plan = mem.prepare('EXPLAIN QUERY PLAN SELECT embedding FROM vec_service_embeddings WHERE service_id = ?').all('svc-1')
      const details = plan.map(r => r.detail).join(' | ')
      assert.ok(
        details.includes('VIRTUAL TABLE INDEX 3:2!___'),
        `Expected indexed vec0 primary-key lookup (VIRTUAL TABLE INDEX 3:2!___), got: ${details}`,
      )
    } finally {
      mem.close()
    }
  })

  it('hydrates eligible vectors, excludes inactive/deleted/template-cluster rows, and supports upsert/update/swap-with-last delete/dynamic growth', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')
    const mem = createIsolatedVecDb()
    const ctrl = createVecWorkerController({
      database: mem,
      dbPath: ':memory:',
      initialCapacity: 4, // force dynamic growth
    })
    try {
      insertService(mem, 'a-1', 'Active Alpha')
      insertService(mem, 'a-2', 'Active Beta')
      insertService(mem, 'a-3', 'Active Gamma')
      insertService(mem, 'a-4', 'Active Delta')
      insertService(mem, 'a-5', 'Active Epsilon')
      insertService(mem, 'pending-1', 'Pending One', { status: 'pending' })
      insertService(mem, 'deleted-1', 'Deleted One', { provider_deleted: 1 })
      insertService(mem, 'tpl-1', 'Template Cluster One')
      mem.prepare('INSERT INTO graph_endpoint_scores (service_id, is_template_cluster) VALUES (?, 1)').run('tpl-1')

      syncVecEmbedding('a-1', Buffer.from(makeUnitVec(0.0).buffer), mem)
      syncVecEmbedding('a-2', Buffer.from(makeUnitVec(0.3).buffer), mem)
      syncVecEmbedding('a-3', Buffer.from(makeUnitVec(0.6).buffer), mem)
      syncVecEmbedding('a-4', Buffer.from(makeUnitVec(0.9).buffer), mem)
      syncVecEmbedding('a-5', Buffer.from(makeUnitVec(1.2).buffer), mem)
      syncVecEmbedding('pending-1', Buffer.from(makeUnitVec(0.0).buffer), mem)
      syncVecEmbedding('deleted-1', Buffer.from(makeUnitVec(0.0).buffer), mem)
      syncVecEmbedding('tpl-1', Buffer.from(makeUnitVec(0.0).buffer), mem)

      await ctrl.start()
      await ctrl.waitForReady()

      const st = ctrl.getStatus()
      assert.equal(st.ready, true)
      assert.equal(st.warming, false)
      assert.equal(st.count, 5)
      assert.equal(st.engine, 'wasm-simd')

      // Search for angle 0.0 -> a-1 must rank first, ineligible rows must be absent
      const r1 = await ctrl.search(makeUnitVec(0.0), { k: 10 })
      assert.equal(r1.ok, true)
      const ids1 = r1.results.map(([id]) => id)
      assert.equal(ids1[0], 'a-1')
      assert.ok(!ids1.includes('pending-1'))
      assert.ok(!ids1.includes('deleted-1'))
      assert.ok(!ids1.includes('tpl-1'))

      // Capture a-5 score before deleting a-1 (a-5 is tail slot and gets swapped into slot 0!)
      const rTailBefore = await ctrl.search(makeUnitVec(1.2), { k: 10 })
      const a5Before = rTailBefore.results.find(([id]) => id === 'a-5')
      assert.ok(a5Before)

      // Delete a-1 (slot 0 -> O(1) swap-with-last moves a-5 into slot 0)
      ctrl.delete('a-1')
      const rAfterDel = await ctrl.search(makeUnitVec(1.2), { k: 10 })
      assert.equal(rAfterDel.count, 4)
      assert.ok(!rAfterDel.results.some(([id]) => id === 'a-1'), 'deleted ID must be absent')
      const a5After = rAfterDel.results.find(([id]) => id === 'a-5')
      assert.ok(a5After, 'swapped tail vector a-5 must still be searchable')
      assert.equal(a5After[1], a5Before[1], 'swapped tail vector score must remain identical')

      // In-place update a-2 to angle 0.0
      ctrl.upsert('a-2', makeUnitVec(0.0), 999)
      const rUpdated = await ctrl.search(makeUnitVec(0.0), { k: 10 })
      assert.equal(rUpdated.count, 4, 'in-place update must not increase count')
      assert.equal(rUpdated.results[0][0], 'a-2')

      // Invalid NaN / wrong-length upserts must be skipped cleanly
      const badNaN = new Float32Array(DIMS)
      badNaN[0] = NaN
      ctrl.upsert('bad-nan', badNaN, 1000)
      ctrl.upsert('bad-len', new Float32Array(10), 1001)
      const rCheck = await ctrl.search(makeUnitVec(0.0), { k: 10 })
      assert.equal(rCheck.count, 4)
    } finally {
      await ctrl.stop()
      mem.close()
    }
  })

  it('completes hydration cleanly with 0 vectors when vec_service_embeddings table is absent', async () => {
    const mem = createTestDb() // no vec_service_embeddings table created
    const ctrl = createVecWorkerController({ database: mem, dbPath: ':memory:' })
    try {
      await ctrl.start()
      await ctrl.waitForReady()
      assert.equal(ctrl.getStatus().ready, true)
      assert.equal(ctrl.getStatus().count, 0)
      assert.equal(ctrl.checkReadiness(), 'vec-unbuilt')
    } finally {
      await ctrl.stop()
      mem.close()
    }
  })
})

describe('vec-worker binary snapshot save/load/reconcile/error resilience (#570)', () => {
  it('round-trips snapshot with non-8-byte-aligned idsByteLen, reconciles added/deleted/template/re-embedded rows, and cleans stale .tmp', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const dir = mkdtempSync(join(tmpdir(), 'vec-snap-test-'))
    const snapPath = join(dir, 'vec-index-q8.bin')
    const tmpPath = `${snapPath}.tmp`
    const mem = createIsolatedVecDb()
    try {
      // IDs whose total encoded length is intentionally NOT 8-byte aligned (3 IDs of lengths 3, 5, 2 -> 3*4 + 10 = 22 bytes, 22 % 8 === 6)
      insertService(mem, 'abc', 'Alpha')
      insertService(mem, 'defgh', 'Beta')
      insertService(mem, 'ij', 'Gamma')
      syncVecEmbedding('abc', Buffer.from(makeBasisVec(0).buffer), mem)
      syncVecEmbedding('defgh', Buffer.from(makeBasisVec(1).buffer), mem)
      syncVecEmbedding('ij', Buffer.from(makeBasisVec(2).buffer), mem)

      // Write a stale .tmp file that startup must unlink
      writeFileSync(tmpPath, 'stale-temp-garbage')

      const ctrl1 = createVecWorkerController({
        database: mem,
        dbPath: join(dir, '402index.db'),
        snapshotPath: snapPath,
        minHeadroomBytes: 0,
      })
      try {
        await ctrl1.start()
        await ctrl1.waitForReady()
        assert.equal(existsSync(tmpPath), false, 'startup must unlink stale .tmp file')
        assert.equal(ctrl1.getStatus().count, 3)

        const flushed = await ctrl1.flushSnapshot()
        assert.equal(flushed.written, true)
        assert.equal(existsSync(snapPath), true)
        assert.equal(existsSync(tmpPath), false)
      } finally {
        await ctrl1.stop()
      }

      // Now mutate SQLite offline BEFORE starting ctrl2:
      // 1. Delete 'ij' from vec table
      deleteVecEmbedding('ij', mem)
      // 2. Flag 'defgh' as template cluster
      mem.prepare('INSERT INTO graph_endpoint_scores (service_id, is_template_cluster) VALUES (?, 1)').run('defgh')
      // 3. Re-embed 'abc' with a NEW vector (same service_id, newer rowid!)
      syncVecEmbedding('abc', Buffer.from(makeBasisVec(5).buffer), mem)
      // 4. Add brand new service 'added-1'
      insertService(mem, 'added-1', 'Added Service')
      syncVecEmbedding('added-1', Buffer.from(makeBasisVec(9).buffer), mem)

      const ctrl2 = createVecWorkerController({
        database: mem,
        dbPath: join(dir, '402index.db'),
        snapshotPath: snapPath,
        minHeadroomBytes: 0,
      })
      try {
        await ctrl2.start()
        await ctrl2.waitForReady()
        assert.equal(ctrl2.getStatus().count, 2, 'only abc (re-embedded) and added-1 should remain')

        const rAbc = await ctrl2.search(makeBasisVec(5), { k: 5 })
        assert.equal(rAbc.results[0][0], 'abc', 're-embedded abc must reflect updated vector via rowid change')
        assert.ok(rAbc.results[0][1] > 0.98)

        const rAdded = await ctrl2.search(makeBasisVec(9), { k: 5 })
        assert.equal(rAdded.results[0][0], 'added-1')

        const allIds = rAdded.results.map(([id]) => id)
        assert.ok(!allIds.includes('ij'), 'deleted ij must be reconciled out')
        assert.ok(!allIds.includes('defgh'), 'template-clustered defgh must be reconciled out')
      } finally {
        await ctrl2.stop()
      }
    } finally {
      mem.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('falls back cleanly to SQLite hydration on corrupt checksum, truncated file, or oversized count header', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const dir = mkdtempSync(join(tmpdir(), 'vec-corrupt-test-'))
    const snapPath = join(dir, 'vec-index-q8.bin')
    const mem = createIsolatedVecDb()
    try {
      insertService(mem, 'ok-1', 'Survivor')
      syncVecEmbedding('ok-1', Buffer.from(makeBasisVec(3).buffer), mem)

      // First produce a valid snapshot
      const ctrlValid = createVecWorkerController({ database: mem, snapshotPath: snapPath, minHeadroomBytes: 0 })
      await ctrlValid.start()
      await ctrlValid.waitForReady()
      await ctrlValid.flushSnapshot()
      await ctrlValid.stop()

      const validBytes = readFileSync(snapPath)

      // Case 1: corrupt a body byte (checksum mismatch)
      const corrupt = Buffer.from(validBytes)
      corrupt[corrupt.length - 1] ^= 0xFF
      writeFileSync(snapPath, corrupt)
      const ctrlCorrupt = createVecWorkerController({ database: mem, snapshotPath: snapPath, minHeadroomBytes: 0 })
      await ctrlCorrupt.start()
      await ctrlCorrupt.waitForReady()
      assert.equal(ctrlCorrupt.getStatus().count, 1)
      await ctrlCorrupt.stop()

      // Case 2: truncated file
      writeFileSync(snapPath, validBytes.subarray(0, 70))
      const ctrlTrunc = createVecWorkerController({ database: mem, snapshotPath: snapPath, minHeadroomBytes: 0 })
      await ctrlTrunc.start()
      await ctrlTrunc.waitForReady()
      assert.equal(ctrlTrunc.getStatus().count, 1)
      await ctrlTrunc.stop()

      // Case 3: oversized count header (exceeds MAX_SNAPSHOT_VECTORS -> rejected BEFORE allocation)
      const oversized = Buffer.alloc(64)
      oversized.write('402VECQ8', 0, 'ascii')
      oversized.writeUInt32LE(1, 8) // version
      oversized.writeUInt32LE(1536, 12) // dims
      oversized.writeUInt32LE(0xFFFFFFFF, 16) // huge count
      oversized.writeUInt32LE(16, 20)
      writeFileSync(snapPath, oversized)
      const ctrlOversized = createVecWorkerController({ database: mem, snapshotPath: snapPath, minHeadroomBytes: 0 })
      await ctrlOversized.start()
      await ctrlOversized.waitForReady()
      assert.equal(ctrlOversized.getStatus().count, 1)
      await ctrlOversized.stop()
    } finally {
      mem.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('swallows low disk headroom / ENOSPC cleanly without crashing worker, and serves concurrent searches during async flush', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const dir = mkdtempSync(join(tmpdir(), 'vec-flush-test-'))
    const snapPath = join(dir, 'vec-index-q8.bin')
    const mem = createIsolatedVecDb()
    try {
      for (let i = 0; i < 30; i++) {
        insertService(mem, `fl-${i}`, `Flush Service ${i}`)
        syncVecEmbedding(`fl-${i}`, Buffer.from(makeBasisVec(i).buffer), mem)
      }

      // Low headroom check (require impossible 100 PB headroom) -> skips cleanly without crash
      const ctrlLowSpace = createVecWorkerController({
        database: mem,
        snapshotPath: snapPath,
        minHeadroomBytes: Number.MAX_SAFE_INTEGER,
      })
      try {
        await ctrlLowSpace.start()
        await ctrlLowSpace.waitForReady()
        const skipRes = await ctrlLowSpace.flushSnapshot()
        assert.equal(skipRes.written, false)
        assert.equal(skipRes.reason, 'insufficient-disk-space')
        assert.equal(existsSync(snapPath), false)
        // Worker stays healthy and serves search
        const sr = await ctrlLowSpace.search(makeBasisVec(5), { k: 5 })
        assert.equal(sr.ok, true)
        assert.equal(sr.results[0][0], 'fl-5')
      } finally {
        await ctrlLowSpace.stop()
      }

      // Non-blocking async flush: small chunk size + delay while running concurrent searches
      const ctrlAsync = createVecWorkerController({
        database: mem,
        snapshotPath: snapPath,
        minHeadroomBytes: 0,
        flushChunkBytes: 4096,
        flushDelayMs: 5,
      })
      try {
        await ctrlAsync.start()
        await ctrlAsync.waitForReady()
        const flushPromise = ctrlAsync.flushSnapshot()
        const searchPromises = [
          ctrlAsync.search(makeBasisVec(0), { k: 5 }),
          ctrlAsync.search(makeBasisVec(10), { k: 5 }),
          ctrlAsync.search(makeBasisVec(20), { k: 5 }),
        ]
        const [fRes, s0, s10, s20] = await Promise.all([flushPromise, ...searchPromises])
        assert.equal(fRes.written, true)
        assert.equal(s0.ok, true)
        assert.equal(s0.results[0][0], 'fl-0')
        assert.equal(s10.results[0][0], 'fl-10')
        assert.equal(s20.results[0][0], 'fl-20')
        assert.ok(statSync(snapPath).size > 64)
      } finally {
        await ctrlAsync.stop()
      }
    } finally {
      mem.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('vec-worker hydration-vs-mutation race & post-commit hooks (#570)', () => {
  it('live delete and live upsert arriving mid-hydration win over stale hydration chunks', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const mem = createIsolatedVecDb()
    try {
      for (let i = 0; i < 40; i++) {
        insertService(mem, `race-${i}`, `Race Service ${i}`)
        syncVecEmbedding(`race-${i}`, Buffer.from(makeBasisVec(i).buffer), mem)
      }

      let pauseCount = 0
      let injectedMutations = false
      const ctrl = createVecWorkerController({
        database: mem,
        dbPath: ':memory:',
        pause: async () => {
          pauseCount++
          if (pauseCount === 1 && !injectedMutations) {
            injectedMutations = true
            // Mid-hydration: delete race-0 and race-35, and update race-1 to basis 100
            ctrl.delete('race-0')
            ctrl.delete('race-35')
            ctrl.upsert('race-1', makeBasisVec(100), 99999)
          }
          await new Promise(r => setImmediate(r))
        },
      })
      try {
        await ctrl.start()
        await ctrl.waitForReady()
        assert.equal(injectedMutations, true)
        assert.equal(ctrl.getStatus().count, 38)

        const r0 = await ctrl.search(makeBasisVec(0), { k: 40 })
        const ids = r0.results.map(([id]) => id)
        assert.ok(!ids.includes('race-0'), 'mid-hydration delete of already-read row must win')
        assert.ok(!ids.includes('race-35'), 'mid-hydration delete of not-yet-read row must win')

        const r1 = await ctrl.search(makeBasisVec(100), { k: 5 })
        assert.equal(r1.results[0][0], 'race-1', 'mid-hydration upsert must win over stale hydration blob')
        assert.ok(r1.results[0][1] > 0.98)
      } finally {
        await ctrl.stop()
      }
    } finally {
      mem.close()
    }
  })

  it('forwards post-commit mutations across syncVecEmbedding, deleteVecEmbedding, purgeSoftDeleted, pruneStaleVecEmbeddingsAsync, pruneRetiredVectors, admin delete, and bulkDeleteServices', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    process.env.VEC_WORKER_ENABLED = 'true'
    const ctrl = startVecWorker({ database: db, dbPath: ':memory:', env: process.env })
    assert.ok(ctrl)
    await ctrl.waitForReady()

    const cleanupIds = [
      'hook-sync', 'hook-del', 'hook-purge', 'hook-prune',
      'hook-retire', 'hook-admin', 'hook-admin-rb', 'hook-bulk-1', 'hook-bulk-2',
    ]

    try {
      // 1. syncVecEmbedding forwards upsert post-commit
      insertService(db, 'hook-sync', 'Hook Sync')
      syncVecEmbedding('hook-sync', Buffer.from(makeBasisVec(10).buffer), db)
      let res = await ctrl.search(makeBasisVec(10), { k: 10 })
      assert.ok(res.results.some(([id]) => id === 'hook-sync'))

      // 2. deleteVecEmbedding forwards delete post-commit (and does NOT fire inside uncommitted/rolled-back tx)
      insertService(db, 'hook-del', 'Hook Del')
      syncVecEmbedding('hook-del', Buffer.from(makeBasisVec(11).buffer), db)
      try {
        db.transaction(() => {
          deleteVecEmbedding('hook-del', db)
          throw new Error('forced rollback')
        })()
      } catch {
        // expected
      }
      res = await ctrl.search(makeBasisVec(11), { k: 10 })
      assert.ok(res.results.some(([id]) => id === 'hook-del'), 'rolled-back deleteVecEmbedding inside tx must NOT delete from worker')

      deleteVecEmbedding('hook-del', db)
      res = await ctrl.search(makeBasisVec(11), { k: 10 })
      assert.ok(!res.results.some(([id]) => id === 'hook-del'), 'committed deleteVecEmbedding must delete from worker')

      // 3. purgeSoftDeleted forwards batch delete post-commit
      insertService(db, 'hook-purge', 'Hook Purge', {
        provider_deleted: 1,
        deleted_at: '2020-01-01 00:00:00',
      })
      syncVecEmbedding('hook-purge', Buffer.from(makeBasisVec(12).buffer), db)
      const purged = purgeSoftDeleted(db, 30, { maxVacuumSteps: 0 })
      assert.ok(purged >= 1)
      res = await ctrl.search(makeBasisVec(12), { k: 10 })
      assert.ok(!res.results.some(([id]) => id === 'hook-purge'))

      // 4. pruneStaleVecEmbeddingsAsync forwards batch delete post-commit
      insertService(db, 'hook-prune', 'Hook Prune', { status: 'pending' })
      syncVecEmbedding('hook-prune', Buffer.from(makeBasisVec(13).buffer), db)
      await pruneStaleVecEmbeddingsAsync(db, { scanBatchSize: 500, maxScanRows: 5000, maxDeletes: 500 })
      res = await ctrl.search(makeBasisVec(13), { k: 10 })
      assert.ok(!res.results.some(([id]) => id === 'hook-prune'))

      // 5. pruneRetiredVectors forwards batch delete post-commit
      insertService(db, 'hook-retire', 'Hook Retire', { status: 'retired' })
      db.prepare("UPDATE services SET retired_batch = 'test-batch-570' WHERE id = ?").run('hook-retire')
      syncVecEmbedding('hook-retire', Buffer.from(makeBasisVec(14).buffer), db)
      const retiredDeleted = pruneRetiredVectors(db, 'test-batch-570')
      assert.equal(retiredDeleted, 1)
      res = await ctrl.search(makeBasisVec(14), { k: 10 })
      assert.ok(!res.results.some(([id]) => id === 'hook-retire'))

      // 6. Admin DELETE /api/v1/admin/services/:id forwards post-commit
      insertService(db, 'hook-admin', 'Hook Admin', { hostname: 'admin-hook.example.com', url: 'https://admin-hook.example.com/a' })
      syncVecEmbedding('hook-admin', Buffer.from(makeBasisVec(15).buffer), db)
      const adminRes = await originalFetch(`${API}/api/v1/admin/services/hook-admin`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${process.env.ADMIN_SECRET}` },
      })
      assert.equal(adminRes.status, 200)
      res = await ctrl.search(makeBasisVec(15), { k: 10 })
      assert.ok(!res.results.some(([id]) => id === 'hook-admin'))

      // 7. bulkDeleteServices forwards post-commit
      const domain = 'bulk-hook-570.example.com'
      const rawToken = 'test-bulk-delete-verification-token'
      const tokenHash = createHash('sha256').update(rawToken).digest('hex')
      db.prepare(`
        INSERT OR REPLACE INTO domain_claims (id, domain, verification_token, token_hashed, status, expires_at, verified_at)
        VALUES ('claim-bulk-570', ?, ?, 1, 'verified', datetime('now', '+72 hours'), datetime('now'))
      `).run(domain, tokenHash)

      insertService(db, 'hook-bulk-1', 'Bulk 1', { hostname: domain, url: `https://${domain}/1` })
      insertService(db, 'hook-bulk-2', 'Bulk 2', { hostname: domain, url: `https://${domain}/2` })
      syncVecEmbedding('hook-bulk-1', Buffer.from(makeBasisVec(16).buffer), db)
      syncVecEmbedding('hook-bulk-2', Buffer.from(makeBasisVec(17).buffer), db)

      const bulkRes = bulkDeleteServices(['hook-bulk-1', 'hook-bulk-2'], {
        domain,
        verification_token: rawToken,
      })
      assert.equal(bulkRes.status, 200)
      assert.deepEqual(bulkRes.data.deleted.sort(), ['hook-bulk-1', 'hook-bulk-2'])
      res = await ctrl.search(makeBasisVec(16), { k: 10 })
      assert.ok(!res.results.some(([id]) => id === 'hook-bulk-1' || id === 'hook-bulk-2'))
    } finally {
      for (const id of cleanupIds) {
        deleteVecEmbedding(id, db)
        db.prepare('DELETE FROM services WHERE id = ?').run(id)
      }
      db.prepare('DELETE FROM domain_claims WHERE domain = ?').run('bulk-hook-570.example.com')
      db.prepare("DELETE FROM bazaar_suppressed_urls WHERE url LIKE '%example.com%'").run()
    }
  })
})

describe('queryServicesHybrid worker routing, fallbacks, isolation & vec_circuit decoupling (#570)', () => {
  it('routes to worker without touching vec0 MATCH or vec_circuit, applies SQL filters, sets semantic_cap, preserves cached Float32Array, and handles fallbacks', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const mem = createIsolatedVecDb()
    const ctrl = createVecWorkerController({ database: mem, dbPath: ':memory:' })
    try {
      insertService(mem, 'w-1', 'Solar Weather', { description: 'Forecast data', protocol: 'x402', category: 'weather', price_usd: 0.01 })
      insertService(mem, 'w-2', 'Lunar Weather', { description: 'Climate data', protocol: 'L402', category: 'weather', price_usd: 0.50 })
      insertService(mem, 'w-3', 'Template Weather', { description: 'Template data', protocol: 'x402', category: 'weather', price_usd: 0.01, is_template: 1 })
      syncVecEmbedding('w-1', Buffer.from(makeUnitVec(0.0).buffer), mem)
      syncVecEmbedding('w-2', Buffer.from(makeUnitVec(0.2).buffer), mem)
      syncVecEmbedding('w-3', Buffer.from(makeUnitVec(0.1).buffer), mem)

      // Spy on mem.prepare to assert zero vec_service_embeddings MATCH queries in worker mode
      let vecMatchQueries = 0
      const origPrepare = mem.prepare.bind(mem)
      mem.prepare = (sql) => {
        if (String(sql).includes('vec_service_embeddings WHERE embedding MATCH')) vecMatchQueries++
        return origPrepare(sql)
      }

      // Open legacy vec_circuit on purpose — worker mode MUST ignore it!
      let now = 500_000
      setVecClock(() => now)
      process.env.VEC_CIRCUIT_TRIP_MS = '100'
      process.env.VEC_CIRCUIT_COOLDOWN_MS = '86400000'
      recordVecScanTiming(now, now + 5000)
      assert.equal(getVecCircuitState().state, 'open')

      // 1. While warming (before start finishes), returns 'vec-warming' WITHOUT calling OpenAI
      let openAiCalls = 0
      const queryVec = makeUnitVec(0.0)
      stubOpenAI(queryVec, () => { openAiCalls++ })

      const warmingStub = {
        checkReadiness: () => 'vec-warming',
        search: async () => ({ ok: false, reason: 'vec-warming', results: [], count: 0 }),
      }
      const warmRes = await queryServicesHybrid(mem, { q: 'atmospheric forecast', rawLimit: 50 }, API_COLUMNS, { vecWorker: warmingStub })
      assert.equal(warmRes.degradedReason, 'vec-warming')
      assert.equal(openAiCalls, 0, 'vec-warming must fast-fail BEFORE calling OpenAI')

      // 2. Start real worker and wait for ready
      await ctrl.start()
      await ctrl.waitForReady()

      const r1 = await queryServicesHybrid(mem, { q: 'atmospheric forecast', rawLimit: 50 }, API_COLUMNS, { vecWorker: ctrl })
      assert.equal(r1.degradedReason, null)
      assert.equal(vecMatchQueries, 0, 'worker mode must never run vec0 MATCH SQL')
      assert.equal(openAiCalls, 1)
      assert.equal(r1.semantic_cap, false, '3 results < effectiveK=50 -> semantic_cap=false')
      assert.equal(r1.services[0].id, 'w-1')

      // Verify OpenAI cached Float32Array was NOT detached by postMessage across repeated calls
      process.env.VEC_KNN_CACHE_TTL_MS = '0'
      const r2 = await queryServicesHybrid(mem, { q: 'atmospheric forecast', protocol: 'L402', rawLimit: 50 }, API_COLUMNS, { vecWorker: ctrl })
      assert.equal(r2.degradedReason, null)
      assert.equal(openAiCalls, 1, 'cached Float32Array from embedQueryForRead must remain valid and undetached')
      assert.deepEqual(r2.services.map(s => s.id), ['w-2'])

      const rPrice = await queryServicesHybrid(mem, { q: 'atmospheric forecast', max_price_usd: '0.05', exclude_templates: 'true', rawLimit: 50 }, API_COLUMNS, { vecWorker: ctrl })
      assert.deepEqual(rPrice.services.map(s => s.id), ['w-1'])

      // 3. 'no-api-key' takes precedence even in worker mode
      delete process.env.OPENAI_API_KEY
      const noKey = await queryServicesHybrid(mem, { q: 'atmospheric forecast', rawLimit: 50 }, API_COLUMNS, { vecWorker: ctrl })
      assert.equal(noKey.degradedReason, 'no-api-key')
      process.env.OPENAI_API_KEY = 'test-openai-key'

      // 4. Timeout maps to 'vec-deadline' and does NOT cache in vec-knn-cache
      process.env.VEC_KNN_CACHE_TTL_MS = '60000'
      const timeoutStub = {
        checkReadiness: () => null,
        search: async () => ({ ok: false, reason: 'vec-deadline', results: [], count: 3 }),
      }
      const tdRes = await queryServicesHybrid(mem, { q: 'timeout test query', rawLimit: 50 }, API_COLUMNS, { vecWorker: timeoutStub })
      assert.equal(tdRes.degradedReason, 'vec-deadline')

      // 5. Over in-flight cap / unavailable maps to 'vec-worker-unavailable' without calling OpenAI
      openAiCalls = 0
      const unavailStub = {
        checkReadiness: () => 'vec-worker-unavailable',
        search: async () => ({ ok: false, reason: 'vec-worker-unavailable', results: [], count: 0 }),
      }
      const uaRes = await queryServicesHybrid(mem, { q: 'overloaded query', rawLimit: 50 }, API_COLUMNS, { vecWorker: unavailStub })
      assert.equal(uaRes.degradedReason, 'vec-worker-unavailable')
      assert.equal(openAiCalls, 0)

      // 6. semantic_cap === true when worker returns >= effectiveK (50) candidates
      const capStub = {
        checkReadiness: () => null,
        search: async () => ({
          ok: true,
          reason: null,
          results: Array.from({ length: 50 }, (_, i) => [i === 0 ? 'w-1' : `phantom-${i}`, 0.9 - i * 0.001]),
          count: 50,
        }),
      }
      const capRes = await queryServicesHybrid(mem, { q: 'semantic cap query', rawLimit: 50 }, API_COLUMNS, { vecWorker: capStub })
      assert.equal(capRes.degradedReason, null)
      assert.equal(capRes.semantic_cap, true)

      // 7. Non-singleton DB handle WITHOUT injected vecWorker stays on sqlite-vec even if singleton is active
      process.env.VEC_WORKER_ENABLED = 'true'
      const singleton = startVecWorker({ database: db, dbPath: ':memory:', env: process.env })
      await singleton.waitForReady()
      resetVecCircuitState()
      process.env.VEC_KNN_CACHE_TTL_MS = '0'
      const nonSingletonRes = await queryServicesHybrid(mem, { q: 'non singleton query', rawLimit: 50 }, API_COLUMNS)
      assert.equal(nonSingletonRes.degradedReason, null)
      assert.equal(vecMatchQueries, 1, 'non-singleton DB handle must still use per-handle sqlite-vec')
    } finally {
      await ctrl.stop()
      mem.close()
    }
  })

  it('preserves vec-unavailable on non-singleton handles when DISABLE_SQLITE_VEC=1', () => {
    const script = `
      import { createTestDb } from './test/helpers/test-db.js'
      import { queryServicesHybrid, API_COLUMNS } from './src/queries/services.js'
      process.env.OPENAI_API_KEY = 'test-key'
      globalThis.fetch = async () => ({
        ok: true, status: 200,
        json: async () => ({ data: [{ embedding: new Array(1536).fill(0.01) }] }),
      })
      const mem = createTestDb()
      const res = await queryServicesHybrid(mem, { q: 'solar data' }, API_COLUMNS)
      console.log(JSON.stringify({ degradedReason: res.degradedReason, semantic_cap: res.semantic_cap }))
      mem.close()
    `
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, DB_PATH: ':memory:', DISABLE_SQLITE_VEC: '1', VEC_WORKER_ENABLED: 'true' },
      encoding: 'utf8',
    })
    const parsed = JSON.parse(out.trim().split('\n').pop())
    assert.equal(parsed.degradedReason, 'vec-unavailable')
    assert.equal(parsed.semantic_cap, false)
  })
})

describe('vec-worker crash respawn, in-flight cap & scheduler shutdown drain (#570)', () => {
  it('enforces MAX_INFLIGHT cap and respawns cleanly after unexpected worker crash', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const mem = createIsolatedVecDb()
    const ctrl = createVecWorkerController({
      database: mem,
      dbPath: ':memory:',
      maxInflight: 2,
      baseBackoffMs: 25,
      maxBackoffMs: 100,
      timeoutMs: 1000,
    })
    try {
      insertService(mem, 'cr-1', 'Crash Target')
      syncVecEmbedding('cr-1', Buffer.from(makeBasisVec(0).buffer), mem)
      await ctrl.start()
      await ctrl.waitForReady()

      // Exercise MAX_INFLIGHT=2 cap: queue 3 concurrent searches -> 3rd must fast-fail with vec-worker-unavailable
      const p1 = ctrl.search(makeBasisVec(0), { k: 5 })
      const p2 = ctrl.search(makeBasisVec(0), { k: 5 })
      const p3 = ctrl.search(makeBasisVec(0), { k: 5 })
      const [r1, r2, r3] = await Promise.all([p1, p2, p3])
      assert.equal(r1.ok, true)
      assert.equal(r2.ok, true)
      assert.equal(r3.ok, false)
      assert.equal(r3.reason, 'vec-worker-unavailable')

      // Terminate worker thread abruptly to simulate an unexpected crash
      await ctrl._crashForTest()
      // Immediately after crash, status must report unavailable (not warming, not ready)
      assert.equal(ctrl.getStatus().ready, false)

      // Wait for bounded-backoff respawn to complete hydration again
      await ctrl.waitForReady(3000)
      assert.equal(ctrl.getStatus().ready, true)
      assert.equal(ctrl.getStatus().count, 1)

      const sr = await ctrl.search(makeBasisVec(0), { k: 5 })
      assert.equal(sr.ok, true)
      assert.equal(sr.results[0][0], 'cr-1')
    } finally {
      await ctrl.stop()
      mem.close()
    }
  })

  it('shutdown() aborts in-flight hydration and terminates worker BEFORE closeDatabase() without respawning', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const mem = createIsolatedVecDb()
    for (let i = 0; i < 40; i++) {
      insertService(mem, `sd-${i}`, `Shutdown Service ${i}`)
      syncVecEmbedding(`sd-${i}`, Buffer.from(makeBasisVec(i).buffer), mem)
    }

    const events = []
    let releasePause
    let firstPauseReached
    const firstPausePromise = new Promise(r => { firstPauseReached = r })

    const ctrl = createVecWorkerController({
      database: mem,
      dbPath: ':memory:',
      pause: async () => {
        firstPauseReached()
        await new Promise(r => { releasePause = r })
      },
    })

    const startPromise = ctrl.start()
    await firstPausePromise

    const mockServer = { close(cb) { cb() } }
    const exitCodes = []

    const shutdownP = shutdown(mockServer, 'SIGTERM', {
      exit: (code) => {
        events.push(`exit-${code}`)
        exitCodes.push(code)
      },
      timeoutMs: 3000,
      pollIntervalMs: 10,
      closeGraphStore: async () => {},
      stopVecWorker: async () => {
        events.push('vec-stop-start')
        // Unblock the paused hydration slice right after signalling stop so cooperative abort completes
        const stopP = ctrl.stop()
        if (releasePause) releasePause()
        await stopP
        events.push('vec-stop-done')
      },
      closeDatabase: () => {
        events.push('db-close')
        if (mem.open) mem.close()
      },
    })

    await shutdownP
    await startPromise.catch(() => {})

    assert.deepEqual(exitCodes, [0])
    assert.ok(events.indexOf('vec-stop-done') < events.indexOf('db-close'), `Expected vec-stop-done before db-close, got: ${events.join(', ')}`)
    assert.equal(ctrl.getStatus().ready, false)
    assert.equal(ctrl.getStatus().warming, false)
    assert.equal(mem.open, false)
  })
})

describe('vec-worker pre-flag-flip fixes (#586): aggregator deletes & hydration recovery', () => {
  it('pruneRetiredVectorsAsync deletes retired embedded vectors from worker and skips deleteBatch for unembedded-only batches', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    process.env.VEC_WORKER_ENABLED = 'true'
    const ctrl = startVecWorker({ database: db, dbPath: ':memory:', env: process.env })
    assert.ok(ctrl)
    await ctrl.waitForReady()

    const cleanupIds = [
      'retire-async-active',
      'retire-async-embedded',
      'retire-async-unembedded',
      'retire-async-only-unembedded',
    ]
    const deleteBatchCalls = []
    const origDeleteBatch = ctrl.deleteBatch
    ctrl.deleteBatch = (ids) => {
      deleteBatchCalls.push([...ids])
      return origDeleteBatch(ids)
    }

    try {
      insertService(db, 'retire-async-active', 'Active Bazaar Service', { source: 'bazaar', status: 'active' })
      insertService(db, 'retire-async-embedded', 'Retired Embedded Bazaar', { source: 'bazaar', status: 'retired' })
      insertService(db, 'retire-async-unembedded', 'Retired Unembedded Bazaar', { source: 'bazaar', status: 'retired' })
      insertService(db, 'retire-async-only-unembedded', 'Retired Only Unembedded', { source: 'bazaar', status: 'retired' })

      db.prepare("UPDATE services SET retired_batch = 'batch-586-mixed' WHERE id IN ('retire-async-embedded', 'retire-async-unembedded')").run()
      db.prepare("UPDATE services SET retired_batch = 'batch-586-unembedded' WHERE id = 'retire-async-only-unembedded'").run()

      syncVecEmbedding('retire-async-active', Buffer.from(makeBasisVec(40).buffer), db)
      syncVecEmbedding('retire-async-embedded', Buffer.from(makeBasisVec(41).buffer), db)

      const mixedRes = await pruneRetiredVectorsAsync(db, 'batch-586-mixed')
      assert.equal(mixedRes.aborted, false)
      assert.equal(mixedRes.deleted, 1)
      assert.deepEqual(deleteBatchCalls, [['retire-async-embedded']], 'must forward only changes > 0 deleted IDs')

      const searchRetired = await ctrl.search(makeBasisVec(41), { k: 10 })
      assert.ok(!searchRetired.results.some(([id]) => id === 'retire-async-embedded'), 'retired embedded vector must be removed from worker')
      const searchActive = await ctrl.search(makeBasisVec(40), { k: 10 })
      assert.ok(searchActive.results.some(([id]) => id === 'retire-async-active'), 'active vector must remain in worker')

      deleteBatchCalls.length = 0
      const unembeddedRes = await pruneRetiredVectorsAsync(db, 'batch-586-unembedded')
      assert.equal(unembeddedRes.aborted, false)
      assert.equal(unembeddedRes.deleted, 0)
      assert.equal(deleteBatchCalls.length, 0, 'unembedded-only batch must not invoke ctrl.deleteBatch')
    } finally {
      ctrl.deleteBatch = origDeleteBatch
      for (const id of cleanupIds) {
        deleteVecEmbedding(id, db)
        db.prepare('DELETE FROM services WHERE id = ?').run(id)
      }
    }
  })

  it('pollMPP stale sweep removes stale vectors from both SQLite and active vec worker while preserving surviving vectors', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    process.env.VEC_WORKER_ENABLED = 'true'
    const ctrl = startVecWorker({ database: db, dbPath: ':memory:', env: process.env })
    assert.ok(ctrl)
    await ctrl.waitForReady()

    const keepId = 'mpp-586-keep'
    const staleId = 'mpp-586-stale'
    const staleUnembeddedId = 'mpp-586-stale-unembedded'
    const keepUrl = 'https://keep-mpp-586.example.com/v1/chat'
    const staleUrl = 'https://stale-mpp-586.example.com/v1/old'
    const staleUnembeddedUrl = 'https://stale-unembedded-mpp-586.example.com/v1/old'

    const deleteBatchCalls = []
    const origDeleteBatch = ctrl.deleteBatch
    ctrl.deleteBatch = (ids) => {
      deleteBatchCalls.push([...ids])
      return origDeleteBatch(ids)
    }

    try {
      insertService(db, keepId, 'Keep MPP 586', {
        url: keepUrl,
        hostname: 'keep-mpp-586.example.com',
        protocol: 'MPP',
        source: 'mpp',
      })
      insertService(db, staleId, 'Stale MPP 586', {
        url: staleUrl,
        hostname: 'stale-mpp-586.example.com',
        protocol: 'MPP',
        source: 'mpp',
      })
      insertService(db, staleUnembeddedId, 'Stale Unembedded MPP 586', {
        url: staleUnembeddedUrl,
        hostname: 'stale-unembedded-mpp-586.example.com',
        protocol: 'MPP',
        source: 'mpp',
      })
      syncVecEmbedding(keepId, Buffer.from(makeBasisVec(42).buffer), db)
      syncVecEmbedding(staleId, Buffer.from(makeBasisVec(43).buffer), db)

      globalThis.fetch = async (url) => {
        if (String(url).includes('mpp.dev/api/services')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              version: 1,
              services: [
                {
                  id: 'keep-mpp-586',
                  name: 'Keep MPP 586',
                  url: 'https://keep-mpp-586.example.com',
                  serviceUrl: 'https://keep-mpp-586.example.com',
                  description: 'Surviving MPP service',
                  categories: ['ai'],
                  status: 'active',
                  provider: { name: 'Keep Co' },
                  endpoints: [
                    {
                      method: 'POST',
                      path: '/v1/chat',
                      description: 'Chat endpoint',
                      payment: {
                        intent: 'charge',
                        method: 'tempo',
                        currency: '0x20c000000000000000000000b9537d11c60e8b50',
                        decimals: 6,
                        amount: '10000',
                      },
                    },
                  ],
                },
              ],
            }),
          }
        }
        return originalFetch(url)
      }

      const pollRes = await pollMPP()
      assert.ok(pollRes.swept >= 2)
      assert.deepEqual(deleteBatchCalls, [[staleId]], 'pollMPP must forward only changes > 0 deleted IDs')

      const staleVecRow = db.prepare('SELECT service_id FROM vec_service_embeddings WHERE service_id = ?').get(staleId)
      assert.equal(staleVecRow, undefined, 'stale MPP vector must be deleted from vec_service_embeddings')

      const searchStale = await ctrl.search(makeBasisVec(43), { k: 10 })
      assert.ok(!searchStale.results.some(([id]) => id === staleId), 'stale MPP vector must be deleted from active worker')

      const searchKeep = await ctrl.search(makeBasisVec(42), { k: 10 })
      assert.ok(searchKeep.results.some(([id]) => id === keepId), 'surviving MPP vector must remain in active worker')
    } finally {
      ctrl.deleteBatch = origDeleteBatch
      for (const id of [keepId, staleId, staleUnembeddedId]) {
        deleteVecEmbedding(id, db)
        db.prepare('DELETE FROM services WHERE id = ?').run(id)
      }
    }
  })

  it('pollMppscan stale sweep removes stale vectors from both SQLite and active vec worker while preserving surviving vectors', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    delete process.env.MPPSCAN_ENABLED
    process.env.VEC_WORKER_ENABLED = 'true'
    const ctrl = startVecWorker({ database: db, dbPath: ':memory:', env: process.env })
    assert.ok(ctrl)
    await ctrl.waitForReady()

    const keepId = 'mppscan-586-keep'
    const staleId = 'mppscan-586-stale'
    const staleUnembeddedId = 'mppscan-586-stale-unembedded'
    const keepUrl = 'https://keep-mppscan-586.example.com/v1/run'
    const staleUrl = 'https://stale-mppscan-586.example.com/v1/old'
    const staleUnembeddedUrl = 'https://stale-unembedded-mppscan-586.example.com/v1/old'

    const deleteBatchCalls = []
    const origDeleteBatch = ctrl.deleteBatch
    ctrl.deleteBatch = (ids) => {
      deleteBatchCalls.push([...ids])
      return origDeleteBatch(ids)
    }

    try {
      insertService(db, keepId, 'Keep MPPscan 586', {
        url: keepUrl,
        hostname: 'keep-mppscan-586.example.com',
        protocol: 'MPP',
        source: 'mppscan',
      })
      insertService(db, staleId, 'Stale MPPscan 586', {
        url: staleUrl,
        hostname: 'stale-mppscan-586.example.com',
        protocol: 'MPP',
        source: 'mppscan',
      })
      insertService(db, staleUnembeddedId, 'Stale Unembedded MPPscan 586', {
        url: staleUnembeddedUrl,
        hostname: 'stale-unembedded-mppscan-586.example.com',
        protocol: 'MPP',
        source: 'mppscan',
      })
      syncVecEmbedding(keepId, Buffer.from(makeBasisVec(44).buffer), db)
      syncVecEmbedding(staleId, Buffer.from(makeBasisVec(45).buffer), db)

      globalThis.fetch = async (url) => {
        if (String(url).includes('mppscan.com/api/trpc/servers.list')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              result: {
                data: {
                  json: [
                    {
                      id: 'srv-keep-586',
                      name: 'Keep MPPscan 586',
                      url: 'https://keep-mppscan-586.example.com',
                      description: 'Surviving MPPscan service',
                      category: 'ai',
                      endpoints: [
                        {
                          method: 'POST',
                          path: '/v1/run',
                          description: 'Run endpoint',
                          price: 0.01,
                        },
                      ],
                    },
                  ],
                },
              },
            }),
          }
        }
        return originalFetch(url)
      }

      const pollRes = await pollMppscan()
      assert.ok(pollRes.swept >= 2)
      assert.deepEqual(deleteBatchCalls, [[staleId]], 'pollMppscan must forward only changes > 0 deleted IDs')

      const staleVecRow = db.prepare('SELECT service_id FROM vec_service_embeddings WHERE service_id = ?').get(staleId)
      assert.equal(staleVecRow, undefined, 'stale MPPscan vector must be deleted from vec_service_embeddings')

      const searchStale = await ctrl.search(makeBasisVec(45), { k: 10 })
      assert.ok(!searchStale.results.some(([id]) => id === staleId), 'stale MPPscan vector must be deleted from active worker')

      const searchKeep = await ctrl.search(makeBasisVec(44), { k: 10 })
      assert.ok(searchKeep.results.some(([id]) => id === keepId), 'surviving MPPscan vector must remain in active worker')
    } finally {
      ctrl.deleteBatch = origDeleteBatch
      for (const id of [keepId, staleId, staleUnembeddedId]) {
        deleteVecEmbedding(id, db)
        db.prepare('DELETE FROM services WHERE id = ?').run(id)
      }
    }
  })

  it('transient SQLITE_BUSY on initial sqlite_master probe preserves snapshot and recovers without cold rebuild', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const dir = mkdtempSync(join(tmpdir(), 'vec-busy-master-'))
    const snapPath = join(dir, 'vec-index-q8.bin')
    const mem = createIsolatedVecDb()
    try {
      insertService(mem, 'bm-1', 'Busy Master 1')
      insertService(mem, 'bm-2', 'Busy Master 2')
      insertService(mem, 'bm-3', 'Busy Master 3')
      syncVecEmbedding('bm-1', Buffer.from(makeBasisVec(0).buffer), mem)
      syncVecEmbedding('bm-2', Buffer.from(makeBasisVec(1).buffer), mem)
      syncVecEmbedding('bm-3', Buffer.from(makeBasisVec(2).buffer), mem)

      // Persist a valid 3-vector snapshot on disk first
      const ctrl1 = createVecWorkerController({
        database: mem,
        snapshotPath: snapPath,
        minHeadroomBytes: 0,
      })
      await ctrl1.start()
      await ctrl1.waitForReady()
      const flushRes = await ctrl1.flushSnapshot()
      assert.equal(flushRes.written, true)
      assert.equal(flushRes.count, 3)
      await ctrl1.stop()

      // Inject a single SQLITE_BUSY on the first sqlite_master probe and count embedding blob reads
      let sqliteMasterCalls = 0
      let busyInjected = 0
      let blobReadCount = 0
      const origPrepare = mem.prepare.bind(mem)
      mem.prepare = (sql) => {
        const sqlStr = String(sql)
        if (sqlStr.includes('sqlite_master')) {
          sqliteMasterCalls++
          if (sqliteMasterCalls === 1) {
            busyInjected++
            const err = new Error('database is locked')
            err.code = 'SQLITE_BUSY'
            throw err
          }
        }
        const stmt = origPrepare(sql)
        if (sqlStr.includes('SELECT embedding FROM vec_service_embeddings WHERE service_id = ?')) {
          const origGet = stmt.get.bind(stmt)
          return {
            ...stmt,
            get: (...args) => {
              blobReadCount++
              return origGet(...args)
            },
          }
        }
        return stmt
      }

      const ctrl2 = createVecWorkerController({
        database: mem,
        snapshotPath: snapPath,
        baseBackoffMs: 60,
        maxBackoffMs: 100,
        flushDebounceMs: 20,
        minHeadroomBytes: 0,
      })
      try {
        await ctrl2.start()
        // Wait briefly so worker exits and arms respawnTimer, then confirm start() does not spawn a duplicate worker
        await new Promise(r => setTimeout(r, 15))
        await ctrl2.start()
        await ctrl2.waitForReady(3000)

        assert.equal(busyInjected, 1, 'must inject SQLITE_BUSY on first sqlite_master probe')
        assert.equal(sqliteMasterCalls, 4, 'must run 1 failed probe + 3 probes on single respawn (no duplicate worker)')
        assert.equal(ctrl2.getStatus().ready, true)
        assert.equal(ctrl2.getStatus().warming, false)
        assert.equal(ctrl2.getStatus().count, 3, 'snapshot vectors must be preserved after retry')
        assert.equal(blobReadCount, 0, 'retry must reuse healthy snapshot with 0 cold SELECT embedding reads')

        // Wait briefly past flushDebounceMs to verify snapshot on disk was NOT overwritten to 0
        await new Promise(r => setTimeout(r, 60))
        const snapBytes = readFileSync(snapPath)
        assert.equal(snapBytes.readUInt32LE(16), 3, 'on-disk snapshot header count must remain 3')

        const sr = await ctrl2.search(makeBasisVec(1), { k: 5 })
        assert.equal(sr.ok, true)
        assert.equal(sr.results[0][0], 'bm-2')
      } finally {
        await ctrl2.stop()
      }
    } finally {
      mem.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('transient SQLITE_BUSY mid-hydration on vec_service_embeddings_rowids terminates, clears buffers, and recovers cleanly', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const mem = createIsolatedVecDb()
    try {
      insertService(mem, 'mh-1', 'Mid Hydrate 1')
      insertService(mem, 'mh-2', 'Mid Hydrate 2')
      insertService(mem, 'mh-3', 'Mid Hydrate 3')
      syncVecEmbedding('mh-1', Buffer.from(makeBasisVec(5).buffer), mem)
      syncVecEmbedding('mh-2', Buffer.from(makeBasisVec(6).buffer), mem)
      syncVecEmbedding('mh-3', Buffer.from(makeBasisVec(7).buffer), mem)

      let rowidsCalls = 0
      const origPrepare = mem.prepare.bind(mem)
      mem.prepare = (sql) => {
        const sqlStr = String(sql)
        const stmt = origPrepare(sql)
        if (sqlStr.includes('FROM vec_service_embeddings_rowids')) {
          const origAll = stmt.all.bind(stmt)
          return {
            ...stmt,
            all: (...args) => {
              rowidsCalls++
              if (rowidsCalls === 1) {
                const err = new Error('database is locked')
                err.code = 'SQLITE_BUSY'
                throw err
              }
              return origAll(...args)
            },
          }
        }
        return stmt
      }

      const ctrl = createVecWorkerController({
        database: mem,
        dbPath: ':memory:',
        baseBackoffMs: 25,
        maxBackoffMs: 50,
      })
      try {
        await ctrl.start()
        // Immediately after attempt 1 fails, mutations must NOT buffer into a dead/terminating worker
        assert.equal(ctrl.upsert('should-not-buffer', makeBasisVec(9), 999), false)

        await ctrl.waitForReady(3000)
        assert.ok(rowidsCalls >= 2, 'attempt 2 must retry rowids scan after backoff respawn')
        assert.equal(ctrl.getStatus().ready, true)
        assert.equal(ctrl.getStatus().warming, false)
        assert.equal(ctrl.getStatus().count, 3)

        const sr = await ctrl.search(makeBasisVec(6), { k: 5 })
        assert.equal(sr.ok, true)
        assert.equal(sr.results[0][0], 'mh-2')
        assert.ok(!sr.results.some(([id]) => id === 'should-not-buffer'))
      } finally {
        await ctrl.stop()
      }
    } finally {
      mem.close()
    }
  })

  it('persistent hydration failure up to maxRespawnAttempts halts respawn and does not leak mutationBuffer', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const mem = createIsolatedVecDb()
    try {
      insertService(mem, 'pf-1', 'Persist Fail 1')
      syncVecEmbedding('pf-1', Buffer.from(makeBasisVec(0).buffer), mem)

      let attempts = 0
      const origPrepare = mem.prepare.bind(mem)
      mem.prepare = (sql) => {
        if (String(sql).includes('sqlite_master')) {
          attempts++
          const err = new Error('database is locked')
          err.code = 'SQLITE_BUSY'
          throw err
        }
        return origPrepare(sql)
      }

      const ctrl = createVecWorkerController({
        database: mem,
        dbPath: ':memory:',
        maxRespawnAttempts: 2,
        baseBackoffMs: 10,
        maxBackoffMs: 20,
      })
      try {
        await ctrl.start()
        // Wait for initial attempt + 2 respawns (3 total attempts) to exhaust backoff
        const deadline = Date.now() + 3000
        while (attempts < 3 && Date.now() < deadline) {
          await new Promise(r => setTimeout(r, 15))
        }
        // Allow final worker exit + halt to settle and ensure no 4th attempt fires
        await new Promise(r => setTimeout(r, 120))

        assert.equal(attempts, 3, 'must run initial attempt + maxRespawnAttempts (2) = 3 total attempts')
        assert.equal(ctrl.getStatus().ready, false)
        assert.equal(ctrl.getStatus().warming, false)
        assert.equal(ctrl.upsert('leak-1', makeBasisVec(0), 1), false, 'upsert must return false after backoff exhaustion')
        assert.equal(ctrl.delete('leak-1'), false, 'delete must return false after backoff exhaustion')
        assert.equal(ctrl.deleteBatch(['leak-1', 'leak-2']), false, 'deleteBatch must return false after backoff exhaustion')
      } finally {
        await ctrl.stop()
      }
    } finally {
      mem.close()
    }
  })

  it('closing DB mid-hydration terminates worker cleanly and schedules zero respawns', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const mem = createIsolatedVecDb()
    for (let i = 0; i < 40; i++) {
      insertService(mem, `cdb-${i}`, `Closed DB ${i}`)
      syncVecEmbedding(`cdb-${i}`, Buffer.from(makeBasisVec(i).buffer), mem)
    }

    let pauseCalls = 0
    let prepareAfterClose = 0
    const origPrepare = mem.prepare.bind(mem)
    mem.prepare = (sql) => {
      if (!mem.open) prepareAfterClose++
      return origPrepare(sql)
    }

    const ctrl = createVecWorkerController({
      database: mem,
      dbPath: ':memory:',
      baseBackoffMs: 15,
      maxBackoffMs: 30,
      pause: async () => {
        pauseCalls++
        if (pauseCalls === 1 && mem.open) {
          mem.close()
        }
        await new Promise(r => setImmediate(r))
      },
    })

    try {
      await ctrl.start()
      assert.equal(pauseCalls, 1)
      assert.equal(ctrl.getStatus().ready, false)
      assert.equal(ctrl.getStatus().warming, false)
      assert.equal(ctrl.upsert('after-close', makeBasisVec(0), 1), false)
      assert.equal(ctrl.delete('after-close'), false)
      assert.equal(ctrl.deleteBatch(['after-close']), false)

      // Wait well past backoff window to prove zero respawns were scheduled
      await new Promise(r => setTimeout(r, 120))
      assert.equal(pauseCalls, 1, 'must not respawn after DB closes')
      assert.equal(prepareAfterClose, 0, 'must not query closed DB on respawn')
      assert.equal(ctrl.getStatus().ready, false)
      assert.equal(ctrl.getStatus().warming, false)
    } finally {
      await ctrl.stop()
      if (mem.open) mem.close()
    }
  })

  it('unexpected worker crash before everReadyForRun still triggers skipSnapshotOnNextStart and rebuilds from SQLite', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const dir = mkdtempSync(join(tmpdir(), 'vec-pre-ready-crash-'))
    const snapPath = join(dir, 'vec-index-q8.bin')
    const mem = createIsolatedVecDb()
    try {
      insertService(mem, 'prc-1', 'Pre Ready Crash 1')
      insertService(mem, 'prc-2', 'Pre Ready Crash 2')
      insertService(mem, 'prc-3', 'Pre Ready Crash 3')
      syncVecEmbedding('prc-1', Buffer.from(makeBasisVec(0).buffer), mem)
      syncVecEmbedding('prc-2', Buffer.from(makeBasisVec(1).buffer), mem)
      syncVecEmbedding('prc-3', Buffer.from(makeBasisVec(2).buffer), mem)

      // Persist valid snapshot for all 3 vectors
      const ctrl1 = createVecWorkerController({
        database: mem,
        snapshotPath: snapPath,
        minHeadroomBytes: 0,
      })
      await ctrl1.start()
      await ctrl1.waitForReady()
      const flushRes = await ctrl1.flushSnapshot()
      assert.equal(flushRes.written, true)
      await ctrl1.stop()

      // Re-embed prc-1 so attempt 1 enters the blob loop and hits pause() via wall budget,
      // letting us trigger ctrl2._crashForTest() deterministically before hydration finishes.
      syncVecEmbedding('prc-1', Buffer.from(makeBasisVec(10).buffer), mem)

      let crashed = false
      let blobReadsAfterCrash = 0
      const origPrepare = mem.prepare.bind(mem)
      mem.prepare = (sql) => {
        const stmt = origPrepare(sql)
        if (String(sql).includes('SELECT embedding FROM vec_service_embeddings WHERE service_id = ?')) {
          const origGet = stmt.get.bind(stmt)
          return {
            ...stmt,
            get: (...args) => {
              if (!crashed) {
                // Exceed WALL_BUDGET_MS_PER_TURN (20ms) on attempt 1 so pause() runs pre-ready
                const end = performance.now() + 25
                while (performance.now() < end) { /* busy wait */ }
              } else {
                blobReadsAfterCrash++
              }
              return origGet(...args)
            },
          }
        }
        return stmt
      }

      const ctrl2 = createVecWorkerController({
        database: mem,
        snapshotPath: snapPath,
        baseBackoffMs: 25,
        maxBackoffMs: 50,
        minHeadroomBytes: 0,
        pause: async () => {
          if (!crashed) {
            crashed = true
            blobReadsAfterCrash = 0
            await ctrl2._crashForTest()
          }
          await new Promise(r => setImmediate(r))
        },
      })

      try {
        await ctrl2.start()
        await ctrl2.waitForReady(3000)

        assert.equal(crashed, true, 'attempt 1 must have triggered _crashForTest() inside pause')
        assert.equal(ctrl2.getStatus().ready, true)
        assert.equal(ctrl2.getStatus().count, 3)
        assert.equal(blobReadsAfterCrash, 3, 'respawn after pre-ready worker crash must skip snapshot and read all 3 blobs from SQLite')

        const sr = await ctrl2.search(makeBasisVec(10), { k: 5 })
        assert.equal(sr.ok, true)
        assert.equal(sr.results[0][0], 'prc-1')
      } finally {
        await ctrl2.stop()
      }
    } finally {
      mem.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('vec-worker warm readiness, diag attribution, backpressure & lifecycle logs (#599)', () => {
  it('marks warm snapshot ready immediately while reconciling, serves live hybrid search, buffers mid-reconcile mutations, and flushes zero-drift mutations', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const dir = mkdtempSync(join(tmpdir(), 'vec-warm-ready-'))
    const snapPath = join(dir, 'vec-index-q8.bin')
    const mem = createIsolatedVecDb()
    try {
      for (let i = 0; i < 5; i++) {
        insertService(mem, `warm-${i}`, `Warm Service ${i}`)
        syncVecEmbedding(`warm-${i}`, Buffer.from(makeBasisVec(i).buffer), mem)
      }

      const ctrl1 = createVecWorkerController({
        database: mem,
        snapshotPath: snapPath,
        minHeadroomBytes: 0,
      })
      await ctrl1.start()
      await ctrl1.waitForReady()
      const flush1 = await ctrl1.flushSnapshot()
      assert.equal(flush1.written, true)
      assert.equal(flush1.count, 5)
      await ctrl1.stop()

      // Mutate SQLite offline so warm reconciliation hits pause() deterministically (17 > BLOB_READ_BUDGET_PER_TURN=16)
      deleteVecEmbedding('warm-4', mem)
      for (let i = 0; i < 17; i++) {
        insertService(mem, `warm-new-${i}`, `Warm New ${i}`)
        syncVecEmbedding(`warm-new-${i}`, Buffer.from(makeBasisVec(10 + i).buffer), mem)
      }

      let pauseReached
      const pauseReachedPromise = new Promise(r => { pauseReached = r })
      let releasePause
      const releasePausePromise = new Promise(r => { releasePause = r })
      let pauseCount = 0

      const ctrl2 = createVecWorkerController({
        database: mem,
        snapshotPath: snapPath,
        minHeadroomBytes: 0,
        pause: async () => {
          pauseCount++
          if (pauseCount === 1) {
            pauseReached()
            await releasePausePromise
          } else {
            await new Promise(r => setImmediate(r))
          }
        },
      })

      try {
        const startPromise = ctrl2.start()
        await pauseReachedPromise

        // Ready immediately while reconciliation is still blocked on pause!
        await ctrl2.waitForReady(3000)
        const stWhileReconciling = ctrl2.getStatus()
        assert.equal(stWhileReconciling.ready, true)
        assert.equal(stWhileReconciling.warming, false)
        assert.equal(stWhileReconciling.reconciling, true)
        assert.equal(ctrl2.checkReadiness(), null)

        // Direct worker search succeeds while reconciling
        const srWarm = await ctrl2.search(makeBasisVec(0), { k: 5 })
        assert.equal(srWarm.ok, true)
        assert.equal(srWarm.results[0][0], 'warm-0')

        // Hybrid search succeeds with degradedReason === null while reconciling
        stubOpenAI(makeBasisVec(0))
        const hybridRes = await queryServicesHybrid(
          mem,
          { q: 'warm snapshot query', rawLimit: 50 },
          API_COLUMNS,
          { vecWorker: ctrl2 },
        )
        assert.equal(hybridRes.degradedReason, null)
        assert.ok(hybridRes.services.some(s => s.id === 'warm-0'))

        // Inject live mutations while reconciling (must stay buffered until EOF and win over snapshot/reconciliation)
        assert.equal(ctrl2.upsert('warm-0', makeBasisVec(50), 99999), true)
        assert.equal(ctrl2.delete('warm-1'), true)
        assert.equal(ctrl2.upsert('warm-new-0', makeBasisVec(51), 99998), true)
        assert.equal(ctrl2.deleteBatch(['warm-2', 'warm-new-1']), true)

        releasePause()
        await startPromise

        const stDone = ctrl2.getStatus()
        assert.equal(stDone.ready, true)
        assert.equal(stDone.warming, false)
        assert.equal(stDone.reconciling, false)
        // 5 original - 1 offline delete (warm-4) + 17 added - 3 live deletes (warm-1, warm-2, warm-new-1) = 18
        assert.equal(stDone.count, 18)

        const rOverrideSnap = await ctrl2.search(makeBasisVec(50), { k: 5 })
        assert.equal(rOverrideSnap.results[0][0], 'warm-0')
        assert.ok(rOverrideSnap.results[0][1] > 0.98)

        const rOverrideNew = await ctrl2.search(makeBasisVec(51), { k: 5 })
        assert.equal(rOverrideNew.results[0][0], 'warm-new-0')
        assert.ok(rOverrideNew.results[0][1] > 0.98)

        const allAfter = await ctrl2.search(makeBasisVec(1), { k: 30 })
        const allIds = allAfter.results.map(([id]) => id)
        assert.ok(!allIds.includes('warm-1'), 'live delete of snapshot entry must win')
        assert.ok(!allIds.includes('warm-2'), 'live deleteBatch of snapshot entry must win')
        assert.ok(!allIds.includes('warm-4'), 'offline deleted entry must be reconciled out')
        assert.ok(!allIds.includes('warm-new-1'), 'live deleteBatch of newly reconciled entry must win')
      } finally {
        releasePause()
        await ctrl2.stop()
      }

      // Separate zero-drift warm run: buffered live mutation during reconciliation must trigger debounced disk flush
      const memZero = createIsolatedVecDb()
      const snapZero = join(dir, 'vec-zero-drift.bin')
      try {
        // 505 rows (> ROWID_PAGE_SIZE=500) so zero-drift warm reconciliation hits page-boundary pause()
        const tx = memZero.transaction(() => {
          for (let i = 0; i < 505; i++) {
            insertService(memZero, `zd-${i}`, `Zero Drift ${i}`)
          }
        })
        tx()
        const vecBuf = Buffer.from(makeBasisVec(3).buffer)
        for (let i = 0; i < 505; i++) {
          syncVecEmbedding(`zd-${i}`, vecBuf, memZero)
        }

        const ctrlZ1 = createVecWorkerController({
          database: memZero,
          snapshotPath: snapZero,
          minHeadroomBytes: 0,
        })
        await ctrlZ1.start()
        await ctrlZ1.waitForReady()
        const zFlush = await ctrlZ1.flushSnapshot()
        assert.equal(zFlush.written, true)
        assert.equal(zFlush.count, 505)
        await ctrlZ1.stop()

        let zPauseReached
        const zPauseReachedPromise = new Promise(r => { zPauseReached = r })
        let zReleasePause
        const zReleasePausePromise = new Promise(r => { zReleasePause = r })
        let zPauses = 0
        const zLogs = []

        const ctrlZ2 = createVecWorkerController({
          database: memZero,
          snapshotPath: snapZero,
          flushDebounceMs: 30,
          minHeadroomBytes: 0,
          log: (line) => zLogs.push(line),
          pause: async () => {
            zPauses++
            if (zPauses === 1) {
              zPauseReached()
              await zReleasePausePromise
            } else {
              await new Promise(r => setImmediate(r))
            }
          },
        })
        try {
          const zStart = ctrlZ2.start()
          await zPauseReachedPromise
          assert.equal(ctrlZ2.getStatus().reconciling, true)
          // Live mutation buffered during zero-drift reconciliation
          assert.equal(ctrlZ2.upsert('zd-live', makeBasisVec(60), 99999), true)
          zReleasePause()
          await zStart

          assert.equal(ctrlZ2.getStatus().reconciling, false)
          assert.equal(ctrlZ2.getStatus().count, 506)
          assert.ok(
            zLogs.some(l => l.includes('hydration complete mode=warm upserts=0 staleDeletes=0 buffered=1 count=506')),
            `Expected zero-drift warm log with buffered=1, got: ${zLogs.join('\n')}`,
          )

          // Wait for debounced disk flush triggered solely by bufferedMutationsCount > 0
          const deadline = Date.now() + 3000
          while (Date.now() < deadline) {
            if (readFileSync(snapZero).readUInt32LE(16) === 506) break
            await new Promise(r => setTimeout(r, 20))
          }
          assert.equal(readFileSync(snapZero).readUInt32LE(16), 506, 'debounced flush must persist buffered mid-reconcile mutation')
        } finally {
          zReleasePause()
          await ctrlZ2.stop()
        }
      } finally {
        memZero.close()
      }
    } finally {
      mem.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('does NOT flip ready=true early for an empty snapshot (count === 0)', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const dir = mkdtempSync(join(tmpdir(), 'vec-empty-snap-'))
    const snapPath = join(dir, 'vec-empty.bin')
    const mem = createIsolatedVecDb()
    try {
      // Persist valid 0-vector snapshot
      const ctrl1 = createVecWorkerController({
        database: mem,
        snapshotPath: snapPath,
        minHeadroomBytes: 0,
      })
      await ctrl1.start()
      await ctrl1.waitForReady()
      const fRes = await ctrl1.flushSnapshot()
      assert.equal(fRes.written, true)
      assert.equal(fRes.count, 0)
      await ctrl1.stop()

      for (let i = 0; i < 17; i++) {
        insertService(mem, `es-${i}`, `Empty Snap ${i}`)
        syncVecEmbedding(`es-${i}`, Buffer.from(makeBasisVec(i).buffer), mem)
      }

      let pauseReached
      const pauseReachedPromise = new Promise(r => { pauseReached = r })
      let releasePause
      const releasePausePromise = new Promise(r => { releasePause = r })
      let pauses = 0

      const ctrl2 = createVecWorkerController({
        database: mem,
        snapshotPath: snapPath,
        minHeadroomBytes: 0,
        pause: async () => {
          pauses++
          if (pauses === 1) {
            pauseReached()
            await releasePausePromise
          } else {
            await new Promise(r => setImmediate(r))
          }
        },
      })
      try {
        const startP = ctrl2.start()
        await pauseReachedPromise

        assert.equal(ctrl2.getStatus().ready, false, 'empty snapshot must NOT flip ready early')
        assert.equal(ctrl2.getStatus().warming, true)
        assert.equal(ctrl2.getStatus().reconciling, false)
        assert.equal(ctrl2.checkReadiness(), 'vec-warming')

        releasePause()
        await startP
        assert.equal(ctrl2.getStatus().ready, true)
        assert.equal(ctrl2.getStatus().warming, false)
        assert.equal(ctrl2.getStatus().reconciling, false)
        assert.equal(ctrl2.getStatus().count, 17)
      } finally {
        releasePause()
        await ctrl2.stop()
      }
    } finally {
      mem.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('warm-reconcile persistent SQLITE_BUSY after loadSnapshot halts cleanly at 1 + maxRespawnAttempts', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const dir = mkdtempSync(join(tmpdir(), 'vec-warm-busy-halt-'))
    const snapPath = join(dir, 'vec-index-q8.bin')
    const mem = createIsolatedVecDb()
    try {
      for (let i = 0; i < 3; i++) {
        insertService(mem, `wbh-${i}`, `Warm Busy Halt ${i}`)
        syncVecEmbedding(`wbh-${i}`, Buffer.from(makeBasisVec(i).buffer), mem)
      }

      const ctrl1 = createVecWorkerController({
        database: mem,
        snapshotPath: snapPath,
        minHeadroomBytes: 0,
      })
      await ctrl1.start()
      await ctrl1.waitForReady()
      await ctrl1.flushSnapshot()
      await ctrl1.stop()

      let attempts = 0
      const origPrepare = mem.prepare.bind(mem)
      mem.prepare = (sql) => {
        if (String(sql).includes('sqlite_master')) {
          attempts++
          const err = new Error('database is locked')
          err.code = 'SQLITE_BUSY'
          throw err
        }
        return origPrepare(sql)
      }

      const ctrl2 = createVecWorkerController({
        database: mem,
        snapshotPath: snapPath,
        maxRespawnAttempts: 2,
        baseBackoffMs: 10,
        maxBackoffMs: 20,
        minHeadroomBytes: 0,
      })
      try {
        await ctrl2.start()
        const deadline = Date.now() + 3000
        while (attempts < 3 && Date.now() < deadline) {
          await new Promise(r => setTimeout(r, 15))
        }
        await new Promise(r => setTimeout(r, 150))

        assert.equal(attempts, 3, 'must halt at 1 + maxRespawnAttempts (3) even after warm loadSnapshot succeeds')
        assert.equal(ctrl2.getStatus().ready, false)
        assert.equal(ctrl2.getStatus().warming, false)
        assert.equal(ctrl2.getStatus().reconciling, false)
      } finally {
        await ctrl2.stop()
      }
    } finally {
      mem.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('attributes hydration SQL to diag ctx="job:vec.hydrate" on boot and respawn without leaking ALS to flush timers', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const dir = mkdtempSync(join(tmpdir(), 'vec-diag-attr-'))
    const snapPath = join(dir, 'vec-index-q8.bin')
    const mem = createIsolatedVecDb()
    try {
      for (let i = 0; i < 3; i++) {
        insertService(mem, `dg-${i}`, `Diag Service ${i}`)
        syncVecEmbedding(`dg-${i}`, Buffer.from(makeBasisVec(i).buffer), mem)
      }

      const diagLines = []
      const diag = createDiag({
        config: { enabled: true, sqlSlowMs: 0, slowMs: 999999, blockMs: 999999, lagIntervalMs: 999999 },
        log: (line) => diagLines.push(line),
      })
      diag.instrumentDatabase(mem)

      const workerLogs = []
      const flushContexts = []
      const ctrl = createVecWorkerController({
        database: mem,
        snapshotPath: snapPath,
        flushDebounceMs: 30,
        baseBackoffMs: 25,
        maxBackoffMs: 50,
        minHeadroomBytes: 0,
        runJob: diag.runJob,
        log: (line) => {
          workerLogs.push(line)
          if (line.startsWith('[vec-worker] snapshot flush ')) {
            flushContexts.push(diag.currentContext())
          }
        },
      })
      try {
        await ctrl.start()
        await ctrl.waitForReady()

        const bootHydrationSql = diagLines.filter(l => l.includes('vec_service_embeddings'))
        assert.ok(bootHydrationSql.length > 0, 'expected instrumented hydration SQL lines on boot')
        for (const line of bootHydrationSql) {
          assert.ok(line.includes('ctx="job:vec.hydrate"'), `expected ctx="job:vec.hydrate", got: ${line}`)
          assert.ok(!line.includes('ctx="none"'), `unexpected ctx="none": ${line}`)
          assert.ok(!line.includes('ctx="job:job:vec.hydrate"'), `double job prefix: ${line}`)
        }

        // Wait for debounced flush timer to fire and verify zero ALS leakage
        const flushDeadline = Date.now() + 3000
        while (flushContexts.length === 0 && Date.now() < flushDeadline) {
          await new Promise(r => setTimeout(r, 20))
        }
        assert.ok(flushContexts.length >= 1, 'expected debounced snapshot flush to fire')
        assert.equal(flushContexts[0], undefined, 'flushDebounceTimer must not inherit job:vec.hydrate ALS context')

        // Force crash respawn and verify respawn hydration SQL also carries ctx="job:vec.hydrate"
        diagLines.length = 0
        await ctrl._crashForTest()
        await ctrl.waitForReady(3000)
        const reconcileDeadline = Date.now() + 3000
        while (ctrl.getStatus().reconciling && Date.now() < reconcileDeadline) {
          await new Promise(r => setTimeout(r, 15))
        }

        const respawnHydrationSql = diagLines.filter(l => l.includes('vec_service_embeddings'))
        assert.ok(respawnHydrationSql.length > 0, 'expected instrumented hydration SQL lines on respawn')
        for (const line of respawnHydrationSql) {
          assert.ok(line.includes('ctx="job:vec.hydrate"'), `expected ctx="job:vec.hydrate" on respawn, got: ${line}`)
          assert.ok(!line.includes('ctx="none"'), `unexpected ctx="none" on respawn: ${line}`)
          assert.ok(!line.includes('ctx="job:job:vec.hydrate"'), `double job prefix on respawn: ${line}`)
        }
      } finally {
        await ctrl.stop()
      }
    } finally {
      mem.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('bounds hydration IPC with upsertBatch ACKs, aborts cleanly on stop(), and chunks stale deleteBatch ACKs', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    // 1. Cold hydration with hydrationAckEvery: 2 over >40 real rows
    const mem1 = createIsolatedVecDb()
    try {
      for (let i = 0; i < 50; i++) {
        insertService(mem1, `bp-${i}`, `Backpressure ${i}`)
        syncVecEmbedding(`bp-${i}`, Buffer.from(makeBasisVec(i).buffer), mem1)
      }

      const ctrl1 = createVecWorkerController({
        database: mem1,
        dbPath: ':memory:',
        hydrationAckEvery: 2,
      })
      try {
        await ctrl1.start()
        await ctrl1.waitForReady()
        assert.equal(ctrl1.getStatus().ready, true)
        assert.equal(ctrl1.getStatus().reconciling, false)
        assert.equal(ctrl1.getStatus().count, 50)

        const r0 = await ctrl1.search(makeBasisVec(0), { k: 5 })
        const r49 = await ctrl1.search(makeBasisVec(49), { k: 5 })
        assert.equal(r0.results[0][0], 'bp-0')
        assert.equal(r49.results[0][0], 'bp-49')
      } finally {
        await ctrl1.stop()
      }
    } finally {
      mem1.close()
    }

    // 2. Cold hydration with hydrationAckEvery: 1 over >80 rows calling stop() mid-hydration
    const mem2 = createIsolatedVecDb()
    try {
      for (let i = 0; i < 90; i++) {
        insertService(mem2, `ab-${i}`, `Abort ${i}`)
        syncVecEmbedding(`ab-${i}`, Buffer.from(makeBasisVec(i).buffer), mem2)
      }

      let pauses = 0
      let stopPromise = null
      const abortLogs = []
      const ctrl2 = createVecWorkerController({
        database: mem2,
        dbPath: ':memory:',
        hydrationAckEvery: 1,
        log: (line) => abortLogs.push(line),
        pause: async () => {
          pauses++
          if (pauses === 2 && !stopPromise) {
            stopPromise = ctrl2.stop()
          }
          await new Promise(r => setImmediate(r))
        },
      })
      const startP = ctrl2.start()
      await startP
      assert.ok(stopPromise, 'expected pause to trigger stop() mid-hydration')
      await stopPromise
      assert.equal(ctrl2.getStatus().ready, false)
      assert.equal(ctrl2.getStatus().warming, false)
      assert.equal(ctrl2.getStatus().reconciling, false)
      assert.equal(
        abortLogs.some(l => l.includes('hydration complete')),
        false,
        'aborted hydration must not emit hydration complete log',
      )
    } finally {
      mem2.close()
    }

    // 3. Multi-chunk stale deleteBatch reconciliation (> 2000 stale IDs)
    const dir = mkdtempSync(join(tmpdir(), 'vec-stale-chunks-'))
    const snapPath = join(dir, 'vec-stale.bin')
    const mem3 = createIsolatedVecDb()
    try {
      insertService(mem3, 'keep-0', 'Keep Zero')
      insertService(mem3, 'keep-1', 'Keep One')
      syncVecEmbedding('keep-0', Buffer.from(makeBasisVec(0).buffer), mem3)
      syncVecEmbedding('keep-1', Buffer.from(makeBasisVec(1).buffer), mem3)

      const ctrlSnap = createVecWorkerController({
        database: mem3,
        snapshotPath: snapPath,
        minHeadroomBytes: 0,
      })
      await ctrlSnap.start()
      await ctrlSnap.waitForReady()
      const staleVec = makeBasisVec(5)
      for (let i = 0; i < 2050; i++) {
        ctrlSnap.upsert(`stale-${i}`, staleVec, 10000 + i)
      }
      // Ensure worker processes all queued upserts before flushSnapshot
      const checkBefore = await ctrlSnap.search(makeBasisVec(0), { k: 5 })
      assert.equal(checkBefore.count, 2052)
      const fRes = await ctrlSnap.flushSnapshot()
      assert.equal(fRes.written, true)
      assert.equal(fRes.count, 2052)
      await ctrlSnap.stop()

      let deletePauses = 0
      const staleLogs = []
      const ctrlReconcile = createVecWorkerController({
        database: mem3,
        snapshotPath: snapPath,
        minHeadroomBytes: 0,
        log: (line) => staleLogs.push(line),
        pause: async () => {
          deletePauses++
          await new Promise(r => setImmediate(r))
        },
      })
      try {
        await ctrlReconcile.start()
        assert.ok(deletePauses >= 1, 'multi-chunk deleteBatch (> 2000 stale IDs) must yield via pause() between chunks')
        assert.equal(ctrlReconcile.getStatus().ready, true)
        assert.equal(ctrlReconcile.getStatus().reconciling, false)
        assert.equal(ctrlReconcile.getStatus().count, 2)
        assert.ok(
          staleLogs.some(l => l.includes('hydration complete mode=warm upserts=0 staleDeletes=2050 buffered=0 count=2')),
          `Expected warm hydration log with staleDeletes=2050, got: ${staleLogs.join('\n')}`,
        )

        const sr = await ctrlReconcile.search(makeBasisVec(0), { k: 10 })
        assert.deepEqual(sr.results.map(([id]) => id).sort(), ['keep-0', 'keep-1'])
      } finally {
        await ctrlReconcile.stop()
      }
    } finally {
      mem3.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('emits structured [vec-worker] lifecycle logs and stays silent on disabled/:memory: no-ops and aborts', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const dir = mkdtempSync(join(tmpdir(), 'vec-logs-test-'))
    const snapPath = join(dir, 'vec-index-q8.bin')
    const mem = createIsolatedVecDb()
    try {
      for (let i = 0; i < 3; i++) {
        insertService(mem, `lg-${i}`, `Log Service ${i}`)
        syncVecEmbedding(`lg-${i}`, Buffer.from(makeBasisVec(i).buffer), mem)
      }

      // 1. Disabled/:memory: no snapshotPath -> no snapshot load log, no snapshot flush log, YES hydration complete
      const memLogs = []
      const ctrlMem = createVecWorkerController({
        database: mem,
        dbPath: ':memory:',
        log: (line) => memLogs.push(line),
      })
      try {
        await ctrlMem.start()
        const noOpFlush = await ctrlMem.flushSnapshot()
        assert.equal(noOpFlush.written, false)
        assert.equal(noOpFlush.reason, 'disabled')
      } finally {
        await ctrlMem.stop()
      }
      assert.equal(memLogs.some(l => l.includes('snapshot load')), false, 'must not log snapshot load when disabled')
      assert.equal(memLogs.some(l => l.includes('snapshot flush')), false, 'must not log snapshot flush when disabled')
      assert.ok(
        memLogs.some(l => /^\[vec-worker\] hydration complete mode=cold upserts=3 staleDeletes=0 buffered=0 count=3 ms=\d+$/.test(l)),
        `Expected cold hydration complete log, got: ${memLogs.join('\n')}`,
      )

      // 2. Cold boot with missing snapshot file + real flushSnapshot
      const coldLogs = []
      const ctrlCold = createVecWorkerController({
        database: mem,
        snapshotPath: snapPath,
        minHeadroomBytes: 0,
        log: (line) => coldLogs.push(line),
      })
      try {
        await ctrlCold.start()
        const fl = await ctrlCold.flushSnapshot()
        assert.equal(fl.written, true)
      } finally {
        await ctrlCold.stop()
      }
      assert.ok(
        coldLogs.some(l => /^\[vec-worker\] snapshot load loaded=false reason=missing count=0 ms=\d+$/.test(l)),
        `Expected missing snapshot load log, got: ${coldLogs.join('\n')}`,
      )
      assert.ok(
        coldLogs.some(l => /^\[vec-worker\] hydration complete mode=cold upserts=3 staleDeletes=0 buffered=0 count=3 ms=\d+$/.test(l)),
        `Expected cold hydration complete log, got: ${coldLogs.join('\n')}`,
      )
      assert.ok(
        coldLogs.some(l => /^\[vec-worker\] snapshot flush written=true reason=none bytes=\d+ count=3 ms=\d+$/.test(l)),
        `Expected snapshot flush log, got: ${coldLogs.join('\n')}`,
      )

      // 3. Warm boot from snapshot + skipSnapshot after crash
      const warmLogs = []
      let crashed = false
      // Add 17 rows so attempt 1 enters pause and we can crash to verify reason=skipped log on respawn
      for (let i = 0; i < 17; i++) {
        insertService(mem, `lg-extra-${i}`, `Log Extra ${i}`)
        syncVecEmbedding(`lg-extra-${i}`, Buffer.from(makeBasisVec(20 + i).buffer), mem)
      }

      const ctrlWarm = createVecWorkerController({
        database: mem,
        snapshotPath: snapPath,
        baseBackoffMs: 25,
        maxBackoffMs: 50,
        minHeadroomBytes: 0,
        log: (line) => warmLogs.push(line),
        pause: async () => {
          if (!crashed) {
            crashed = true
            await ctrlWarm._crashForTest()
          }
          await new Promise(r => setImmediate(r))
        },
      })
      try {
        await ctrlWarm.start()
        await ctrlWarm.waitForReady(3000)
        const dl = Date.now() + 3000
        while (ctrlWarm.getStatus().reconciling && Date.now() < dl) {
          await new Promise(r => setTimeout(r, 15))
        }
        // Wait for respawn hydration complete log
        const logDl = Date.now() + 3000
        while (!warmLogs.some(l => l.includes('hydration complete')) && Date.now() < logDl) {
          await new Promise(r => setTimeout(r, 15))
        }
      } finally {
        await ctrlWarm.stop()
      }

      assert.ok(
        warmLogs.some(l => /^\[vec-worker\] snapshot load loaded=true reason=none count=3 ms=\d+$/.test(l)),
        `Expected warm snapshot load log, got: ${warmLogs.join('\n')}`,
      )
      assert.ok(
        warmLogs.includes('[vec-worker] snapshot load loaded=false reason=skipped count=0 ms=0'),
        `Expected skipped snapshot load log on respawn, got: ${warmLogs.join('\n')}`,
      )
      assert.ok(
        warmLogs.some(l => /^\[vec-worker\] hydration complete mode=cold upserts=20 staleDeletes=0 buffered=0 count=20 ms=\d+$/.test(l)),
        `Expected cold hydration complete log after skipSnapshot respawn, got: ${warmLogs.join('\n')}`,
      )
    } finally {
      mem.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
