import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { ensureRouterOutcomesSchema } from '../src/db.js'
import { ensureSchedulerEvents } from '../src/services/scheduler-events.js'
import {
  OUTCOMES_WATERMARK_KEY,
  readOutcomesSyncConfig,
  syncOutcomesOnce,
  startOutcomesSyncScheduler,
  stopOutcomesSyncScheduler,
} from '../src/services/outcomes-sync.js'

function createTestDb() {
  const testDb = new Database(':memory:')
  testDb.pragma('foreign_keys = ON')
  testDb.exec(`
    CREATE TABLE sync_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `)
  ensureRouterOutcomesSchema(testDb)
  ensureSchedulerEvents(testDb)
  return testDb
}

function makeOutcome(overrides = {}) {
  return {
    id: 1,
    resolution_seq: 1,
    service_id: 'svc-1',
    upstream: 'https://api.example.com/v1/chat',
    rail: 'l402',
    network: 'lightning',
    route: 'direct-l402',
    delivered: 1,
    latency_ms: 150,
    settled_sats: 500,
    charged_usd: 0.5,
    loss_sats: 0,
    failure_reason: null,
    resolved_at: '2026-12-29 12:00:00',
    ...overrides,
  }
}

describe('router_outcomes schema', () => {
  it('creates trigger-free, FK-free router_outcomes table accepting null and unknown service_id', () => {
    const testDb = createTestDb()

    const triggers = testDb.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'router_outcomes'"
    ).all()
    assert.equal(triggers.length, 0, 'router_outcomes must have zero triggers')

    const fks = testDb.pragma('foreign_key_list(router_outcomes)')
    assert.equal(fks.length, 0, 'router_outcomes must have zero foreign keys')

    const indexes = testDb.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'router_outcomes'"
    ).all().map(r => r.name)
    assert.ok(indexes.some(n => n.includes('service_id')))
    assert.ok(indexes.some(n => n.includes('resolved_at')))
    assert.ok(indexes.some(n => n.includes('resolution_seq')))

    // Accepts service_id = null and non-existent service_id even with foreign_keys = ON
    const stmt = testDb.prepare(`
      INSERT INTO router_outcomes (id, resolution_seq, service_id, delivered, loss_sats)
      VALUES (?, ?, ?, ?, ?)
    `)
    stmt.run(1, 1, null, 1, 0)
    stmt.run(2, 2, 'non-existent-service-id', 0, 500)
    assert.equal(testDb.prepare('SELECT COUNT(*) AS c FROM router_outcomes').get().c, 2)
    testDb.close()
  })
})

describe('outcomes-sync config & disabled mode', () => {
  it('stays cleanly disabled when URL or secret is unset or URL is invalid', async () => {
    const testDb = createTestDb()
    let fetchCalls = 0
    const fetchImpl = async () => { fetchCalls += 1; throw new Error('must not fetch') }

    const cases = [
      {},
      { ROUTER_INTERNAL_URL: 'http://router.railway.internal:4402' },
      { ROUTER_INTERNAL_SECRET: 'test-sync-secret' },
      { ROUTER_INTERNAL_URL: '   ', ROUTER_INTERNAL_SECRET: 'test-sync-secret' },
      { ROUTER_INTERNAL_URL: 'ftp://router.railway.internal:4402', ROUTER_INTERNAL_SECRET: 'test-sync-secret' },
      { ROUTER_INTERNAL_URL: 'not-a-url', ROUTER_INTERNAL_SECRET: 'test-sync-secret' },
    ]

    for (const env of cases) {
      const cfg = readOutcomesSyncConfig(env)
      assert.equal(cfg.enabled, false)

      const res = await syncOutcomesOnce({ env, database: testDb, fetchImpl })
      assert.equal(res.skipped, true)
      assert.equal(res.reason, 'disabled')

      const sched = startOutcomesSyncScheduler({ env, database: testDb, fetchImpl })
      assert.deepEqual(sched, { started: false, reason: 'disabled' })
      stopOutcomesSyncScheduler()
    }

    assert.equal(fetchCalls, 0)
    testDb.close()
  })

  it('validates and clamps OUTCOMES_SYNC_INTERVAL_MS and OUTCOMES_SYNC_BATCH_LIMIT', () => {
    const base = {
      ROUTER_INTERNAL_URL: '  http://router.railway.internal:4402///  ',
      ROUTER_INTERNAL_SECRET: '  test-sync-secret  ',
    }

    const def = readOutcomesSyncConfig(base)
    assert.equal(def.enabled, true)
    assert.equal(def.baseUrl, 'http://router.railway.internal:4402')
    assert.equal(def.secret, 'test-sync-secret')
    assert.equal(def.intervalMs, 60_000)
    assert.equal(def.batchLimit, 200)

    for (const badInterval of ['-1', '0', '2500000000', 'abc', '1.5']) {
      const cfg = readOutcomesSyncConfig({ ...base, OUTCOMES_SYNC_INTERVAL_MS: badInterval })
      assert.equal(cfg.intervalMs, 60_000, `expected default interval for ${badInterval}`)
    }

    for (const badLimit of ['-5', '0', 'abc', '1.5']) {
      const cfg = readOutcomesSyncConfig({ ...base, OUTCOMES_SYNC_BATCH_LIMIT: badLimit })
      assert.equal(cfg.batchLimit, 200, `expected default batchLimit for ${badLimit}`)
    }

    assert.equal(
      readOutcomesSyncConfig({ ...base, OUTCOMES_SYNC_BATCH_LIMIT: '9999' }).batchLimit,
      500
    )
    assert.equal(
      readOutcomesSyncConfig({ ...base, OUTCOMES_SYNC_BATCH_LIMIT: '50' }).batchLimit,
      50
    )
  })
})

describe('syncOutcomesOnce cursor puller', () => {
  it('catches up across multiple pages, persists watermark atomically, caps at 10 pages/tick, and replays recovery updates', async () => {
    const testDb = createTestDb()
    const env = {
      ROUTER_INTERNAL_URL: 'http://router.railway.internal:4402///',
      ROUTER_INTERNAL_SECRET: 'test-sync-secret-123',
      OUTCOMES_SYNC_BATCH_LIMIT: '2',
    }

    const seenUrls = []
    const seenOpts = []
    const pages = new Map([
      ['0', {
        outcomes: [
          makeOutcome({ id: 10, resolution_seq: 1, delivered: 0, loss_sats: 500, failure_reason: '502' }),
          makeOutcome({ id: 11, resolution_seq: 2, delivered: 1, loss_sats: 0 }),
        ],
        next_since_seq: 2,
        has_more: true,
      }],
      ['2', {
        outcomes: [
          makeOutcome({ id: 12, resolution_seq: 3, delivered: 1, loss_sats: 0 }),
          makeOutcome({ id: 13, resolution_seq: 4, delivered: 1, loss_sats: 0 }),
        ],
        next_since_seq: 4,
        has_more: true,
      }],
      ['4', {
        outcomes: [
          makeOutcome({ id: 14, resolution_seq: 5, delivered: 1, loss_sats: 0 }),
        ],
        next_since_seq: 5,
        has_more: false,
      }],
    ])

    const fetchImpl = async (url, opts) => {
      seenUrls.push(url)
      seenOpts.push(opts)
      const u = new URL(url)
      const seq = u.searchParams.get('since_seq')
      assert.equal(u.searchParams.get('limit'), '2')
      assert.equal(opts.redirect, 'error')
      assert.ok(opts.signal, 'must pass AbortSignal timeout')
      assert.equal(opts.headers.Authorization, 'Bearer test-sync-secret-123')
      const body = pages.get(seq)
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    const res1 = await syncOutcomesOnce({ env, database: testDb, fetchImpl })
    assert.equal(res1.ok, true)
    assert.equal(res1.pages, 3)
    assert.equal(res1.synced, 5)
    assert.equal(seenUrls[0], 'http://router.railway.internal:4402/internal/outcomes?since_seq=0&limit=2')
    assert.equal(testDb.prepare('SELECT COUNT(*) AS c FROM router_outcomes').get().c, 5)
    assert.equal(
      testDb.prepare('SELECT value FROM sync_state WHERE key = ?').get(OUTCOMES_WATERMARK_KEY).value,
      '5'
    )

    // Backdate synced_at on id=10 so we can confirm recovery upsert refreshes synced_at
    testDb.prepare("UPDATE router_outcomes SET synced_at = '2020-01-01 00:00:00' WHERE id = 10").run()

    // Recovery replays id=10 at resolution_seq=6 with delivered=1, loss_sats=0
    const recoveryFetch = async (url) => {
      const u = new URL(url)
      assert.equal(u.searchParams.get('since_seq'), '5')
      return new Response(JSON.stringify({
        outcomes: [
          makeOutcome({ id: 10, resolution_seq: 6, delivered: 1, loss_sats: 0, failure_reason: null }),
        ],
        next_since_seq: 6,
        has_more: false,
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }

    const res2 = await syncOutcomesOnce({ env, database: testDb, fetchImpl: recoveryFetch })
    assert.equal(res2.ok, true)
    assert.equal(res2.synced, 1)
    const updated = testDb.prepare('SELECT delivered, loss_sats, failure_reason, resolution_seq, synced_at FROM router_outcomes WHERE id = 10').get()
    assert.equal(updated.delivered, 1)
    assert.equal(updated.loss_sats, 0)
    assert.equal(updated.failure_reason, null)
    assert.equal(updated.resolution_seq, 6)
    assert.notEqual(updated.synced_at, '2020-01-01 00:00:00')

    // Max 10 pages per tick when has_more stays true
    let pageCounter = 0
    const endlessFetch = async (url) => {
      pageCounter += 1
      const seq = Number(new URL(url).searchParams.get('since_seq'))
      const next = seq + 1
      return new Response(JSON.stringify({
        outcomes: [makeOutcome({ id: 100 + next, resolution_seq: next })],
        next_since_seq: next,
        has_more: true,
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }

    const res3 = await syncOutcomesOnce({ env, database: testDb, fetchImpl: endlessFetch })
    assert.equal(res3.ok, true)
    assert.equal(pageCounter, 10)
    assert.equal(res3.pages, 10)
    assert.equal(
      testDb.prepare('SELECT value FROM sync_state WHERE key = ?').get(OUTCOMES_WATERMARK_KEY).value,
      '16'
    )

    testDb.close()
  })

  it('rejects malformed payloads and stops on empty outcomes with has_more=true without mutating DB', async () => {
    const testDb = createTestDb()
    const env = {
      ROUTER_INTERNAL_URL: 'http://router.railway.internal:4402',
      ROUTER_INTERNAL_SECRET: 'test-sync-secret',
    }
    testDb.prepare('INSERT INTO sync_state (key, value) VALUES (?, ?)').run(OUTCOMES_WATERMARK_KEY, '10')

    const badPayloads = [
      { raw: 'not-json' },
      { json: { outcomes: 'not-an-array', next_since_seq: 11, has_more: false } },
      { json: { outcomes: [makeOutcome({ id: 1, resolution_seq: 11 })], next_since_seq: Number.NaN, has_more: false } },
      { json: { outcomes: [makeOutcome({ id: 1, resolution_seq: 11 })], next_since_seq: 10, has_more: false } }, // non-advancing
      { json: { outcomes: [makeOutcome({ id: 1, resolution_seq: 9 })], next_since_seq: 11, has_more: false } }, // regressing row
      { json: { outcomes: [makeOutcome({ id: 1, resolution_seq: 11, delivered: 2 })], next_since_seq: 11, has_more: false } }, // invalid delivered
    ]

    for (const p of badPayloads) {
      const fetchImpl = async () => new Response(
        p.raw !== undefined ? p.raw : JSON.stringify(p.json),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
      const res = await syncOutcomesOnce({ env, database: testDb, fetchImpl })
      assert.equal(res.ok, false)
      assert.equal(testDb.prepare('SELECT COUNT(*) AS c FROM router_outcomes').get().c, 0)
      assert.equal(
        testDb.prepare('SELECT value FROM sync_state WHERE key = ?').get(OUTCOMES_WATERMARK_KEY).value,
        '10'
      )
    }

    // Empty outcomes with has_more: true must stop after 1 request without mutating watermark
    let emptyCalls = 0
    const emptyFetch = async () => {
      emptyCalls += 1
      return new Response(JSON.stringify({
        outcomes: [],
        next_since_seq: 10,
        has_more: true,
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const emptyRes = await syncOutcomesOnce({ env, database: testDb, fetchImpl: emptyFetch })
    assert.equal(emptyRes.ok, true)
    assert.equal(emptyCalls, 1)
    assert.equal(
      testDb.prepare('SELECT value FROM sync_state WHERE key = ?').get(OUTCOMES_WATERMARK_KEY).value,
      '10'
    )

    testDb.close()
  })

  it('recovers from corrupt sync_state watermark without sending since_seq=NaN', async () => {
    const testDb = createTestDb()
    testDb.prepare('INSERT INTO sync_state (key, value) VALUES (?, ?)').run(OUTCOMES_WATERMARK_KEY, 'NaN')
    const env = {
      ROUTER_INTERNAL_URL: 'http://router.railway.internal:4402',
      ROUTER_INTERNAL_SECRET: 'test-sync-secret',
    }

    let requestedSeq = null
    const fetchImpl = async (url) => {
      requestedSeq = new URL(url).searchParams.get('since_seq')
      return new Response(JSON.stringify({ outcomes: [], next_since_seq: 0, has_more: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    const res = await syncOutcomesOnce({ env, database: testDb, fetchImpl })
    assert.equal(res.ok, true)
    assert.equal(requestedSeq, '0')
    testDb.close()
  })

  it('catches HTTP 5xx, redirect, timeout, and SQLITE_FULL errors and redacts secrets/userinfo from logs', async () => {
    const testDb = createTestDb()
    const secret = 'test-ultra-secret-bearer-token'
    const env = {
      ROUTER_INTERNAL_URL: 'http://myuser:mypass@router.railway.internal:4402',
      ROUTER_INTERNAL_SECRET: secret,
    }

    const logged = []
    const origError = console.error
    const origWarn = console.warn
    console.error = (...args) => logged.push(args.join(' '))
    console.warn = (...args) => logged.push(args.join(' '))

    try {
      // 1. HTTP 500 leaking secret in body
      const res500 = await syncOutcomesOnce({
        env,
        database: testDb,
        fetchImpl: async () => new Response(`boom Authorization: Bearer ${secret} http://myuser:mypass@router.railway.internal:4402`, { status: 500 }),
      })
      assert.equal(res500.ok, false)

      // 2. Network/redirect error with secret in err.cause
      const causeErr = new Error(`redirect blocked for http://myuser:mypass@router.railway.internal:4402 Bearer ${secret}`)
      const outerErr = new Error('fetch failed', { cause: causeErr })
      const resNet = await syncOutcomesOnce({
        env,
        database: testDb,
        fetchImpl: async (_url, opts) => {
          assert.equal(opts.redirect, 'error')
          throw outerErr
        },
      })
      assert.equal(resNet.ok, false)

      // 3. Timeout / AbortError
      const abortErr = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
      const resTimeout = await syncOutcomesOnce({
        env,
        database: testDb,
        fetchImpl: async () => { throw abortErr },
      })
      assert.equal(resTimeout.ok, false)

      // 4. SQLITE_FULL during write
      const closedDb = createTestDb()
      const origPrepare = closedDb.prepare.bind(closedDb)
      closedDb.prepare = (sql) => {
        if (sql.includes('INSERT OR REPLACE INTO router_outcomes')) {
          throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' })
        }
        return origPrepare(sql)
      }
      const resFull = await syncOutcomesOnce({
        env,
        database: closedDb,
        fetchImpl: async () => new Response(JSON.stringify({
          outcomes: [makeOutcome({ id: 1, resolution_seq: 1 })],
          next_since_seq: 1,
          has_more: false,
        }), { status: 200, headers: { 'content-type': 'application/json' } }),
      })
      assert.equal(resFull.ok, false)
      closedDb.close()
    } finally {
      console.error = origError
      console.warn = origWarn
    }

    const allLogs = logged.join('\n')
    assert.equal(allLogs.includes(secret), false, 'logs must not contain ROUTER_INTERNAL_SECRET')
    assert.equal(allLogs.includes('myuser:mypass'), false, 'logs must not contain URL userinfo')
    testDb.close()
  })

  it('uses runExclusive with injected database and prevents orphan intervals on stop/restart', async () => {
    const testDb = createTestDb()
    const env = {
      ROUTER_INTERNAL_URL: 'http://router.railway.internal:4402',
      ROUTER_INTERNAL_SECRET: 'test-sync-secret',
      OUTCOMES_SYNC_INTERVAL_MS: '25',
    }

    // Overlapping syncOutcomesOnce records skip against injected testDb
    let releaseFirst
    const firstGate = new Promise(resolve => { releaseFirst = resolve })
    const slowFetch = async () => {
      await firstGate
      return new Response(JSON.stringify({ outcomes: [], next_since_seq: 0, has_more: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    const p1 = syncOutcomesOnce({ env, database: testDb, fetchImpl: slowFetch })
    const p2 = syncOutcomesOnce({ env, database: testDb, fetchImpl: slowFetch })
    const r2 = await p2
    assert.equal(r2.skipped, true)
    releaseFirst()
    await p1

    const skipEvents = testDb.prepare(
      "SELECT * FROM scheduler_events WHERE job = 'outcomes.sync' AND event = 'skipped'"
    ).all()
    assert.equal(skipEvents.length, 1, 'skip event must be recorded on injected database')

    // Stopping during initial delay must prevent orphan interval ticks
    let tickCount = 0
    const s1 = startOutcomesSyncScheduler({
      env,
      database: testDb,
      initialDelayMs: 30,
      tickFn: async () => { tickCount += 1 },
    })
    assert.equal(s1.started, true)
    stopOutcomesSyncScheduler()

    await new Promise(r => setTimeout(r, 80))
    assert.equal(tickCount, 0, 'stopped scheduler must not fire initial or interval ticks')

    // Calling start twice replaces the previous timer without doubling ticks
    startOutcomesSyncScheduler({
      env,
      database: testDb,
      initialDelayMs: 15,
      tickFn: async () => { tickCount += 1 },
    })
    startOutcomesSyncScheduler({
      env,
      database: testDb,
      initialDelayMs: 15,
      tickFn: async () => { tickCount += 1 },
    })
    await new Promise(r => setTimeout(r, 30))
    stopOutcomesSyncScheduler()
    const countAfterStop = tickCount
    assert.ok(countAfterStop >= 1 && countAfterStop <= 2, `expected 1-2 ticks, got ${countAfterStop}`)
    await new Promise(r => setTimeout(r, 60))
    assert.equal(tickCount, countAfterStop, 'no further ticks after stop')

    testDb.close()
  })

  it('syncs nullable app_referer and app_title into router_outcomes and stays backward-compatible with legacy payloads', async () => {
    const testDb = createTestDb()
    const env = {
      ROUTER_INTERNAL_URL: 'http://router.railway.internal:4402',
      ROUTER_INTERNAL_SECRET: 'test-sync-secret',
    }

    // Verify columns exist on router_outcomes
    const cols = testDb.prepare('PRAGMA table_info(router_outcomes)').all().map(c => c.name)
    assert.ok(cols.includes('app_referer'), 'router_outcomes must have app_referer column')
    assert.ok(cols.includes('app_title'), 'router_outcomes must have app_title column')

    // Sync batch containing one row WITH attribution and one legacy row WITHOUT those keys
    const fetchImpl = async () => new Response(JSON.stringify({
      outcomes: [
        makeOutcome({
          id: 501,
          resolution_seq: 1,
          app_referer: 'https://agent.example/app',
          app_title: 'Agent Runner',
        }),
        makeOutcome({
          id: 502,
          resolution_seq: 2,
        }),
      ],
      next_since_seq: 2,
      has_more: false,
    }), { status: 200, headers: { 'content-type': 'application/json' } })

    const res = await syncOutcomesOnce({ env, database: testDb, fetchImpl })
    assert.equal(res.ok, true)
    assert.equal(res.synced, 2)

    const r1 = testDb.prepare('SELECT app_referer, app_title FROM router_outcomes WHERE id = 501').get()
    assert.equal(r1.app_referer, 'https://agent.example/app')
    assert.equal(r1.app_title, 'Agent Runner')

    const r2 = testDb.prepare('SELECT app_referer, app_title FROM router_outcomes WHERE id = 502').get()
    assert.equal(r2.app_referer, null)
    assert.equal(r2.app_title, null)

    // Reject non-string attribution values
    const badFetch = async () => new Response(JSON.stringify({
      outcomes: [makeOutcome({ id: 503, resolution_seq: 3, app_referer: 12345 })],
      next_since_seq: 3,
      has_more: false,
    }), { status: 200, headers: { 'content-type': 'application/json' } })
    const badRes = await syncOutcomesOnce({ env, database: testDb, fetchImpl: badFetch })
    assert.equal(badRes.ok, false)

    testDb.close()
  })
})
