import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { createTestDb } from './helpers/test-db.js'
import db, * as dbMod from '../src/db.js'
import {
  startScheduler,
  stopScheduler,
  shutdown,
  resetShutdownState,
} from '../src/scheduler.js'

const require = createRequire(import.meta.url)
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function makeUnitVec(seed = 1) {
  const v = new Float32Array(1536)
  v[0] = Math.cos(seed)
  v[1] = Math.sin(seed)
  return Buffer.from(v.buffer)
}

function createVecPruneDb() {
  const mem = createTestDb()
  dbMod.ensureGraphTablesSchema(mem)
  if (dbMod.SQLITE_VEC_AVAILABLE) {
    require('sqlite-vec').load(mem)
    dbMod.ensureVecIndex(mem)
  }
  return mem
}

describe('async buffered logQuery() and shutdown drain (#555)', () => {
  afterEach(() => {
    dbMod.stopQueryLogFlusher?.()
    dbMod.flushQueryLog?.()
    stopScheduler()
    resetShutdownState()
  })

  it('queues without synchronous INSERT, flushes in one transaction on injected DB with SQLite UTC timestamp, coalesces >=100 watermark, caps at 5000, and re-arms after stopQueryLogFlusher', async () => {
    assert.equal(typeof dbMod.flushQueryLog, 'function', 'flushQueryLog must be exported')
    assert.equal(typeof dbMod.stopQueryLogFlusher, 'function', 'stopQueryLogFlusher must be exported')

    dbMod.stopQueryLogFlusher()
    dbMod.flushQueryLog()

    // Spy on singleton db.prepare to confirm logQuery() performs 0 synchronous INSERTs
    const mem = createTestDb()
    // Ensure degraded_reason exists on injected DB
    try { mem.exec('ALTER TABLE query_log ADD COLUMN degraded_reason TEXT') } catch {}

    const syncSql = []
    const origPrepare = db.prepare.bind(db)
    db.prepare = (sql) => {
      syncSql.push(String(sql))
      return origPrepare(sql)
    }

    try {
      const beforeCount = mem.prepare('SELECT COUNT(*) AS c FROM query_log').get().c
      dbMod.logQuery({
        queryText: 'buffered-q-1',
        filters: '{"protocol":"L402"}',
        resultCount: 12,
        responseTimeMs: 4,
        userAgent: 'test-agent/1.0',
        degradedReason: 'no-api-key',
      })
      assert.equal(syncSql.filter(s => s.includes('INSERT INTO query_log')).length, 0, 'logQuery() must NOT synchronously INSERT into query_log')
      assert.equal(mem.prepare('SELECT COUNT(*) AS c FROM query_log').get().c, beforeCount)

      const flushed = dbMod.flushQueryLog(mem)
      assert.equal(flushed, 1)

      const row = mem.prepare('SELECT * FROM query_log ORDER BY id DESC LIMIT 1').get()
      assert.equal(row.query_text, 'buffered-q-1')
      assert.equal(row.degraded_reason, 'no-api-key')
      assert.match(row.timestamp, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, 'timestamp must match SQLite datetime("now") UTC format')

      // stopQueryLogFlusher clears timers without permanently disabling future lazy re-arming
      dbMod.stopQueryLogFlusher()
      dbMod.logQuery({ queryText: 'rearmed-after-stop', resultCount: 1 })
      assert.equal(dbMod.flushQueryLog(mem), 1)

      // Ring buffer drops oldest above 5000
      dbMod.stopQueryLogFlusher()
      for (let i = 0; i < 5010; i++) {
        dbMod.logQuery({ queryText: `ring-${i}`, resultCount: i })
      }
      // Flush synchronously before the watermark setImmediate runs
      const ringFlushed = dbMod.flushQueryLog(mem)
      assert.equal(ringFlushed, 5000, 'Buffer must cap at 5000 entries')
      const oldest = mem.prepare("SELECT query_text FROM query_log WHERE query_text LIKE 'ring-%' ORDER BY id ASC LIMIT 1").get()
      const newest = mem.prepare("SELECT query_text FROM query_log WHERE query_text LIKE 'ring-%' ORDER BY id DESC LIMIT 1").get()
      assert.equal(oldest.query_text, 'ring-10', 'Ring buffer must drop the oldest 10 entries')
      assert.equal(newest.query_text, 'ring-5009')

      // Watermark >= 100 flushes asynchronously via coalesced setImmediate onto default db
      const beforeSingleton = db.prepare('SELECT COUNT(*) AS c FROM query_log').get().c
      for (let i = 0; i < 105; i++) {
        dbMod.logQuery({ queryText: `wm-${i}`, resultCount: i })
      }
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM query_log').get().c, beforeSingleton, 'Watermark flush must be async (setImmediate), not sync')
      await new Promise((r) => setImmediate(r))
      const afterSingleton = db.prepare('SELECT COUNT(*) AS c FROM query_log').get().c
      assert.equal(afterSingleton - beforeSingleton, 105, 'Watermark >= 100 must flush asynchronously via setImmediate')
    } finally {
      db.prepare = origPrepare
      mem.close()
    }
  })

  it('shutdown() calls stopQueryLogFlusher() and flushQueryLog() after serverClosed/waitForJobs and before closeDatabase()', async () => {
    const events = []
    let releaseJob
    let jobRunning = true
    const jobGate = new Promise((r) => { releaseJob = r })
    jobGate.then(() => {
      jobRunning = false
      events.push('job-done')
    })

    setTimeout(() => releaseJob(), 20)

    await shutdown(
      { close(cb) { events.push('server-closed'); cb() } },
      'SIGTERM',
      {
        exit: (code) => { events.push(`exit-${code}`) },
        timeoutMs: 2000,
        pollIntervalMs: 5,
        isHealthRunning: () => jobRunning,
        stopQueryLogFlusher: () => { events.push('stop-query-log') },
        flushQueryLog: () => { events.push('flush-query-log') },
        closeGraphStore: async () => { events.push('graph-closed') },
        closeDatabase: () => { events.push('db-closed') },
      },
    )

    assert.ok(events.indexOf('server-closed') < events.indexOf('stop-query-log'))
    assert.ok(events.indexOf('job-done') < events.indexOf('stop-query-log'))
    assert.ok(events.indexOf('stop-query-log') < events.indexOf('flush-query-log'))
    assert.ok(events.indexOf('flush-query-log') < events.indexOf('db-closed'))
    assert.ok(events.indexOf('db-closed') < events.indexOf('exit-0'))
  })
})

describe('pruneStaleVecEmbeddingsAsync and VEC_PRUNE_INTERVAL_MS scheduling (#555)', () => {
  afterEach(() => {
    stopScheduler()
    resetShutdownState()
  })

  it('prunes orphan, retired, provider_deleted, and template-cluster vectors via rowid-cursored rowids scan without skipping rows on maxDeletes, resets on EOF, and respects shouldAbort', async (t) => {
    if (!dbMod.SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')
    assert.equal(typeof dbMod.pruneStaleVecEmbeddingsAsync, 'function', 'pruneStaleVecEmbeddingsAsync must be exported')

    const mem = createVecPruneDb()
    try {
      const insSvc = mem.prepare(`
        INSERT INTO services (id, name, url, protocol, source, status, provider_deleted, hostname)
        VALUES (?, ?, ?, 'x402', 'bazaar', ?, ?, 'prune.example.com')
      `)
      insSvc.run('vp-active-1', 'Active 1', 'https://a1.example/api', 'active', 0)
      insSvc.run('vp-retired', 'Retired', 'https://ret.example/api', 'retired', 0)
      insSvc.run('vp-deleted', 'Deleted', 'https://del.example/api', 'active', 1)
      insSvc.run('vp-cluster', 'Cluster', 'https://clu.example/api', 'active', 0)
      insSvc.run('vp-active-2', 'Active 2', 'https://a2.example/api', 'active', 0)
      mem.prepare('INSERT INTO graph_endpoint_scores (service_id, authority_score, is_template_cluster) VALUES (?, ?, ?)').run('vp-cluster', 0.1, 1)

      // Insert 6 vectors in deterministic rowid order:
      // 1: vp-active-1 (keep)
      // 2: vp-orphan   (stale - missing from services)
      // 3: vp-retired  (stale - status='retired')
      // 4: vp-deleted  (stale - provider_deleted=1)
      // 5: vp-cluster  (stale - is_template_cluster=1)
      // 6: vp-active-2 (keep)
      const order = ['vp-active-1', 'vp-orphan', 'vp-retired', 'vp-deleted', 'vp-cluster', 'vp-active-2']
      order.forEach((id, i) => {
        dbMod.syncVecEmbedding(id, makeUnitVec(i + 1), mem)
      })

      const rowids = Object.fromEntries(
        mem.prepare('SELECT rowid, id FROM vec_service_embeddings_rowids ORDER BY rowid ASC').all().map(r => [r.id, r.rowid])
      )

      // Spy on SQL to confirm we scan vec_service_embeddings_rowids and NEVER SELECT from vec_service_embeddings
      const sqls = []
      const origPrepare = mem.prepare.bind(mem)
      mem.prepare = (sql) => {
        sqls.push(String(sql))
        return origPrepare(sql)
      }

      // Tick 1: maxDeletes=2 stops mid-window right after deleting vp-orphan (rowid 2) and vp-retired (rowid 3)
      const r1 = await dbMod.pruneStaleVecEmbeddingsAsync(mem, {
        scanBatchSize: 10,
        maxScanRows: 100,
        maxDeletes: 2,
        deleteTxSize: 1,
      })
      assert.equal(r1.deleted, 2)
      const cursor1 = mem.prepare("SELECT value FROM sync_state WHERE key = 'vec_prune_last_rowid'").get()?.value
      assert.equal(cursor1, String(rowids['vp-retired']), 'Cursor must stop at exact last-processed rowid (vp-retired), not end of batch')

      assert.equal(
        sqls.filter(s => /SELECT .* FROM vec_service_embeddings\b(?!_rowids)/i.test(s)).length,
        0,
        `Must never SELECT directly from vec_service_embeddings:\n${sqls.join('\n')}`
      )
      assert.equal(
        sqls.filter(s => /DELETE FROM vec_service_embeddings_rowids/i.test(s)).length,
        0,
        'Must never DELETE directly from vec_service_embeddings_rowids'
      )

      // Tick 2: resumes from rowid > vp-retired -> deletes vp-deleted (4) and vp-cluster (5), inspects vp-active-2 (6) -> EOF -> resets to '0'
      const r2 = await dbMod.pruneStaleVecEmbeddingsAsync(mem, {
        scanBatchSize: 10,
        maxScanRows: 100,
        maxDeletes: 10,
        deleteTxSize: 2,
      })
      assert.equal(r2.deleted, 2, 'Next tick must not skip vp-deleted or vp-cluster')
      const cursor2 = mem.prepare("SELECT value FROM sync_state WHERE key = 'vec_prune_last_rowid'").get()?.value
      assert.equal(cursor2, '0', 'Cursor must reset to "0" on EOF')

      const remaining = mem.prepare('SELECT id FROM vec_service_embeddings_rowids ORDER BY rowid ASC').all().map(r => r.id)
      assert.deepEqual(remaining, ['vp-active-1', 'vp-active-2'], 'Only active vectors must remain')

      // Verify shouldAbort stops cleanly
      dbMod.syncVecEmbedding('vp-orphan-abort', makeUnitVec(9), mem)
      const rAbort = await dbMod.pruneStaleVecEmbeddingsAsync(mem, {
        shouldAbort: () => true,
      })
      assert.equal(rAbort.deleted, 0)
      assert.ok(
        mem.prepare("SELECT 1 FROM vec_service_embeddings_rowids WHERE id = 'vp-orphan-abort'").get(),
        'shouldAbort=true must not delete vectors'
      )
    } finally {
      mem.close()
    }
  })

  it('prunes pending and rejected vectors while preserving active and status IS NULL vectors (#569)', async (t) => {
    if (!dbMod.SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const mem = createVecPruneDb()
    try {
      const insSvc = mem.prepare(`
        INSERT INTO services (id, name, url, protocol, source, status, provider_deleted, hostname)
        VALUES (?, ?, ?, 'x402', 'self-registered', ?, 0, 'prune-status.example.com')
      `)
      insSvc.run('vp-s-active', 'Active Svc', 'https://active.example/api', 'active')
      insSvc.run('vp-s-null', 'Legacy Null Status Svc', 'https://null.example/api', null)
      insSvc.run('vp-s-pending', 'Pending Svc', 'https://pending.example/api', 'pending')
      insSvc.run('vp-s-rejected', 'Rejected Svc', 'https://rejected.example/api', 'rejected')

      for (const [i, id] of ['vp-s-active', 'vp-s-null', 'vp-s-pending', 'vp-s-rejected'].entries()) {
        dbMod.syncVecEmbedding(id, makeUnitVec(i + 20), mem)
      }

      const res = await dbMod.pruneStaleVecEmbeddingsAsync(mem, {
        scanBatchSize: 10,
        maxScanRows: 100,
        maxDeletes: 10,
        deleteTxSize: 2,
      })
      assert.equal(res.deleted, 2, 'must delete pending and rejected vectors')
      const remaining = mem.prepare('SELECT id FROM vec_service_embeddings_rowids ORDER BY id ASC').all().map(r => r.id)
      assert.deepEqual(remaining, ['vp-s-active', 'vp-s-null'], 'must preserve active and status IS NULL vectors')
    } finally {
      mem.close()
    }
  })

  it('disables vec-prune scheduling cleanly when VEC_PRUNE_INTERVAL_MS=0 and drains active db.vec-prune during shutdown()', async () => {
    let vecPruneCalls = 0
    const noop = () => {}

    startScheduler({
      startSubSchedulers: false,
      loadBootListings: false,
      env: { ...process.env, VEC_PRUNE_INTERVAL_MS: '0' },
      delays: {
        bootDeferred: 5000,
        health: 5000,
        mpp: 5000,
        bootPrune: 5000,
        l402directory: 5000,
        l402apps: 5000,
        paymentBackfill: 5000,
        sponge: 5000,
        vecPrune: 0,
        satring: 5000,
        mppscan: 5000,
        bazaar: 5000,
      },
      tasks: {
        runDeferredBootTasks: noop,
        pruneBoot: noop,
        paymentBackfill: noop,
        health: noop,
        vecPrune: async () => { vecPruneCalls++ },
      },
      pollers: {
        mpp: noop,
        l402directory: noop,
        l402apps: noop,
        sponge: noop,
        satring: noop,
        mppscan: noop,
        bazaar: noop,
      },
    })

    await delay(30)
    stopScheduler()
    assert.equal(vecPruneCalls, 0, 'VEC_PRUNE_INTERVAL_MS=0 must cleanly disable scheduling (never clamp to 1ms)')

    // Now verify shutdown() waits for in-flight db.vec-prune and flips shouldAbort()
    const events = []
    let sawAbort = false
    let started = false
    startScheduler({
      startSubSchedulers: false,
      loadBootListings: false,
      delays: {
        bootDeferred: 5000,
        health: 5000,
        mpp: 5000,
        bootPrune: 5000,
        l402directory: 5000,
        l402apps: 5000,
        paymentBackfill: 5000,
        sponge: 5000,
        vecPrune: 0,
        satring: 5000,
        mppscan: 5000,
        bazaar: 5000,
      },
      intervals: { vecPrune: 5000 },
      tasks: {
        runDeferredBootTasks: noop,
        pruneBoot: noop,
        paymentBackfill: noop,
        health: noop,
        vecPrune: async (_d, { shouldAbort } = {}) => {
          started = true
          events.push('vec-prune-start')
          while (!shouldAbort?.()) {
            await delay(5)
          }
          sawAbort = true
          events.push('vec-prune-aborted')
        },
      },
      pollers: {
        mpp: noop,
        l402directory: noop,
        l402apps: noop,
        sponge: noop,
        satring: noop,
        mppscan: noop,
        bazaar: noop,
      },
    })

    const deadline = Date.now() + 1000
    while (!started && Date.now() < deadline) await delay(5)
    assert.equal(started, true, 'vecPrune should have started')

    await shutdown(
      { close(cb) { events.push('server-closed'); cb() } },
      'SIGTERM',
      {
        exit: (code) => { events.push(`exit-${code}`) },
        timeoutMs: 2000,
        pollIntervalMs: 5,
        closeGraphStore: async () => {},
        closeDatabase: () => { events.push('db-closed') },
      },
    )

    assert.equal(sawAbort, true, 'shutdown() must signal shouldAbort to in-flight db.vec-prune')
    assert.ok(events.indexOf('vec-prune-aborted') < events.indexOf('db-closed'), 'shutdown() must drain db.vec-prune before closing DB')
  })
})
