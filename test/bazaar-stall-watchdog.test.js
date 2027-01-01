/**
 * TDD tests for Issue #370: Bazaar poll stall watchdog, explicit fetch/JSON timeouts,
 * cooperative abort, ghost-write guards, and graceful shutdown.
 *
 * Run: DB_PATH=:memory: node --test test/bazaar-stall-watchdog.test.js
 */

import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import Database from 'better-sqlite3'
import db, { ensureAggregatorHealthSchema } from '../src/db.js'
import { ensureSchedulerEvents } from '../src/services/scheduler-events.js'
import { createDiag } from '../src/util/diag.js'
import * as jobLock from '../src/services/job-lock.js'
import * as bazaarMod from '../src/aggregators/bazaar.js'
import {
  runScheduledPoller,
  shutdown,
  resetShutdownState,
} from '../src/scheduler.js'

const { runExclusive, isJobRunning } = jobLock
const { pollBazaar } = bazaarMod

const originalFetch = globalThis.fetch

// Real hung sockets hold a libuv ref so the event loop stays alive until unref'd
// watchdog/timeout timers fire; bare `new Promise(() => {})` mocks do not. Keep a ref'd
// handle only for the duration of a simulated-hang test and always clear it in finally.
const withSimulatedIo = (fn) => {
  const handle = setInterval(() => {}, 1000)
  return Promise.resolve().then(fn).finally(() => clearInterval(handle))
}

function makeTestItem(tag) {
  const url = `https://stall-wd-${tag}.example.com/api`
  return {
    resource: url,
    accepts: [{
      resource: url,
      maxAmountRequired: '10000',
      network: 'base',
      description: `Stall test service ${tag}`,
    }],
  }
}

function makeFreshSchedulerDb() {
  const mem = new Database(':memory:')
  ensureSchedulerEvents(mem)
  ensureAggregatorHealthSchema(mem)
  return mem
}

function cleanBazaarDbState() {
  db.prepare("DELETE FROM services WHERE url LIKE 'https://stall-wd-%'").run()
  db.prepare("DELETE FROM sync_state WHERE key IN ('bazaar_offset', 'bazaar_last_full_pass', 'bazaar_pass_id')").run()
  db.prepare('DELETE FROM bazaar_passes').run()
  db.prepare("DELETE FROM aggregator_health WHERE source = 'bazaar'").run()
  db.prepare("DELETE FROM scheduler_events WHERE job LIKE 'poll.%'").run()
}

function setSyncState(key, value) {
  db.prepare(`
    INSERT INTO sync_state (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
  `).run(key, value)
}

function getSyncState(key) {
  return db.prepare('SELECT value FROM sync_state WHERE key = ?').get(key)?.value ?? null
}

// ─── Dynamic timeout resolvers ────────────────────────────────────────────────

describe('Bazaar timeout env resolvers (#370)', () => {
  it('resolveBazaarFetchTimeoutMs and resolveBazaarStallTimeoutMs parse positive values, fall back on invalid inputs, evaluate dynamically, and clamp to MAX_TIMEOUT_MS', () => {
    const {
      DEFAULT_BAZAAR_FETCH_TIMEOUT_MS,
      DEFAULT_BAZAAR_STALL_TIMEOUT_MS,
      resolveBazaarFetchTimeoutMs,
      resolveBazaarStallTimeoutMs,
    } = bazaarMod

    assert.equal(DEFAULT_BAZAAR_FETCH_TIMEOUT_MS, 30_000)
    assert.equal(DEFAULT_BAZAAR_STALL_TIMEOUT_MS, 15 * 60 * 1000)
    assert.equal(typeof resolveBazaarFetchTimeoutMs, 'function')
    assert.equal(typeof resolveBazaarStallTimeoutMs, 'function')

    // Defaults when env unset
    assert.equal(resolveBazaarFetchTimeoutMs({ env: {} }), 30_000)
    assert.equal(resolveBazaarStallTimeoutMs({ env: {} }), 900_000)

    // Dynamic evaluation across calls
    const env = { BAZAAR_FETCH_TIMEOUT_MS: '4500', BAZAAR_STALL_TIMEOUT_MS: '120000' }
    assert.equal(resolveBazaarFetchTimeoutMs({ env }), 4500)
    assert.equal(resolveBazaarStallTimeoutMs({ env }), 120_000)
    env.BAZAAR_FETCH_TIMEOUT_MS = '9000'
    env.BAZAAR_STALL_TIMEOUT_MS = '300000'
    assert.equal(resolveBazaarFetchTimeoutMs({ env }), 9000)
    assert.equal(resolveBazaarStallTimeoutMs({ env }), 300_000)

    // Explicit argument overrides env
    assert.equal(resolveBazaarFetchTimeoutMs({ fetchTimeoutMs: 250, env }), 250)
    assert.equal(resolveBazaarStallTimeoutMs({ maxStallMs: 500, env }), 500)

    // Invalid inputs fall back to defaults
    for (const bad of ['0', 0, '-100', -1, 'abc', '', '   ', true, false, NaN, Infinity, -Infinity]) {
      assert.equal(
        resolveBazaarFetchTimeoutMs({ env: { BAZAAR_FETCH_TIMEOUT_MS: bad } }),
        30_000,
        `expected default for BAZAAR_FETCH_TIMEOUT_MS=${String(bad)}`,
      )
      assert.equal(
        resolveBazaarStallTimeoutMs({ env: { BAZAAR_STALL_TIMEOUT_MS: bad } }),
        900_000,
        `expected default for BAZAAR_STALL_TIMEOUT_MS=${String(bad)}`,
      )
    }

    // Clamping to Node's max signed 32-bit setTimeout delay
    assert.equal(
      resolveBazaarFetchTimeoutMs({ env: { BAZAAR_FETCH_TIMEOUT_MS: '99999999999' } }),
      2_147_483_647,
    )
    assert.equal(
      resolveBazaarStallTimeoutMs({ env: { BAZAAR_STALL_TIMEOUT_MS: '99999999999' } }),
      2_147_483_647,
    )
  })
})

// ─── pollBazaar per-attempt fetch / JSON timeouts & 429 body cancel ───────────

describe('pollBazaar explicit fetch/JSON timeout and retry behavior (#370)', () => {
  let unhandledRejections = []
  let onUnhandled

  beforeEach(() => {
    cleanBazaarDbState()
    unhandledRejections = []
    onUnhandled = (reason) => unhandledRejections.push(reason)
    process.on('unhandledRejection', onUnhandled)
  })

  afterEach(() => {
    process.off('unhandledRejection', onUnhandled)
    globalThis.fetch = originalFetch
    cleanBazaarDbState()
  })

  it('aborts hung signal-honoring fetch after fetchTimeoutMs, logs 1-indexed warnings for attempts 1..5, and returns exact keys', () => withSimulatedIo(async () => {
    const warnings = []
    const origWarn = console.warn
    console.warn = (...a) => warnings.push(a.join(' '))

    const seenSignals = []
    globalThis.fetch = (_url, opts) => new Promise((_resolve, reject) => {
      seenSignals.push(opts.signal)
      opts.signal.addEventListener('abort', () => {
        reject(opts.signal.reason || new DOMException('Aborted', 'AbortError'))
      }, { once: true })
    })

    try {
      const res = await pollBazaar({ fetchTimeoutMs: 25, retryDelayMs: 0, pageDelayMs: 0 })
      assert.deepEqual(Object.keys(res).sort(), ['errors', 'new', 'updated'])
      assert.deepEqual(res, { new: 0, updated: 0, errors: 0 })
      assert.equal(seenSignals.length, 5)
      assert.ok(seenSignals.every(s => s.aborted), 'every attempt AbortSignal must be aborted on timeout')

      const timeoutWarnings = warnings.filter(w => w.includes('[bazaar] Fetch timed out after 25ms at offset 0'))
      assert.equal(timeoutWarnings.length, 5, `expected 5 timeout warnings, got: ${JSON.stringify(warnings)}`)
      for (let i = 1; i <= 5; i++) {
        assert.ok(
          timeoutWarnings.includes(`[bazaar] Fetch timed out after 25ms at offset 0 (attempt ${i})`),
          `missing warning for attempt ${i}: ${JSON.stringify(timeoutWarnings)}`,
        )
      }
      assert.equal(unhandledRejections.length, 0)
    } finally {
      console.warn = origWarn
    }
  }))

  it('unblocks immediately on signal-ignoring hung fetch and late rejection emits zero unhandledRejection', () => withSimulatedIo(async () => {
    const warnings = []
    const origWarn = console.warn
    console.warn = (...a) => warnings.push(a.join(' '))

    const rejectors = []
    globalThis.fetch = () => new Promise((_resolve, reject) => {
      // Deliberately ignores opts.signal!
      rejectors.push(reject)
    })

    try {
      const started = Date.now()
      const res = await pollBazaar({ fetchTimeoutMs: 20, retryDelayMs: 0, pageDelayMs: 0 })
      const elapsed = Date.now() - started

      assert.deepEqual(Object.keys(res).sort(), ['errors', 'new', 'updated'])
      assert.equal(rejectors.length, 5)
      assert.ok(elapsed < 2000, `expected fast timeout recovery, took ${elapsed}ms`)

      const timeoutWarnings = warnings.filter(w => w.startsWith('[bazaar] Fetch timed out after 20ms at offset 0 (attempt '))
      assert.equal(timeoutWarnings.length, 5)

      // Late rejection from abandoned signal-ignoring fetches must never trigger unhandledRejection
      for (const r of rejectors) r(new Error('late network error after timeout'))
      await new Promise(r => setTimeout(r, 20))
      assert.equal(unhandledRejections.length, 0)
    } finally {
      console.warn = origWarn
    }
  }))

  it('aborts hung res.json() stream after fetchTimeoutMs, retries cleanly, and succeeds on next attempt', () => withSimulatedIo(async () => {
    const warnings = []
    const origWarn = console.warn
    console.warn = (...a) => warnings.push(a.join(' '))

    let calls = 0
    globalThis.fetch = async () => {
      calls++
      if (calls === 1) {
        return {
          ok: true,
          status: 200,
          // Headers returned fast, but body stream stalls forever
          json: () => new Promise(() => {}),
        }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          pagination: { total: 1 },
          items: [makeTestItem('json-retry')],
        }),
      }
    }

    try {
      const res = await pollBazaar({ fetchTimeoutMs: 25, retryDelayMs: 0, pageDelayMs: 0 })
      assert.equal(calls, 2)
      assert.deepEqual(Object.keys(res).sort(), ['errors', 'new', 'updated'])
      assert.deepEqual(res, { new: 1, updated: 0, errors: 0 })
      assert.deepEqual(
        warnings.filter(w => w.startsWith('[bazaar] Fetch timed out')),
        ['[bazaar] Fetch timed out after 25ms at offset 0 (attempt 1)'],
      )
      assert.equal(unhandledRejections.length, 0)
    } finally {
      console.warn = origWarn
    }
  }))

  it('clears timeout timer before HTTP 429 backoff sleep so sleep > fetchTimeoutMs never false-fires, and cancels 429/500 bodies', async () => {
    const warnings = []
    const origWarn = console.warn
    console.warn = (...a) => warnings.push(a.join(' '))

    let canceled429 = 0
    let canceled500 = 0
    let calls = 0

    globalThis.fetch = async () => {
      calls++
      if (calls === 1) {
        return {
          ok: false,
          status: 429,
          body: { cancel: async () => { canceled429++ } },
        }
      }
      return {
        ok: false,
        status: 500,
        body: { cancel: async () => { canceled500++ } },
      }
    }

    try {
      // retryDelayMs (80ms) > fetchTimeoutMs (20ms): 429 backoff sleeps 80ms; timer MUST be cleared beforehand
      const res = await pollBazaar({ fetchTimeoutMs: 20, retryDelayMs: 80, pageDelayMs: 0 })
      assert.deepEqual(Object.keys(res).sort(), ['errors', 'new', 'updated'])
      assert.equal(calls, 2)
      assert.equal(canceled429, 1, '429 response body must be canceled')
      assert.equal(canceled500, 1, '500 response body must be canceled')
      const falseTimeouts = warnings.filter(w => w.includes('Fetch timed out'))
      assert.deepEqual(falseTimeouts, [], `429 sleep must not trigger fetch timeout warning: ${JSON.stringify(warnings)}`)
    } finally {
      console.warn = origWarn
    }
  })
})

// ─── External abort & ghost-write protection + heartbeat + listener hygiene ───

describe('pollBazaar external abort, ghost-write guards, heartbeat, and listener hygiene (#370)', () => {
  beforeEach(() => {
    cleanBazaarDbState()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    cleanBazaarDbState()
  })

  it('aborted externally during fetch exits immediately without writing SQLite or logging timeout warnings', async () => {
    const warnings = []
    const origWarn = console.warn
    console.warn = (...a) => warnings.push(a.join(' '))

    const controller = new AbortController()
    let resolveFetch
    globalThis.fetch = () => new Promise((resolve) => {
      resolveFetch = resolve
    })

    try {
      const recentPass = new Date().toISOString()
      setSyncState('bazaar_offset', '200')
      setSyncState('bazaar_last_full_pass', recentPass)

      const pollPromise = pollBazaar({
        signal: controller.signal,
        fetchTimeoutMs: 50,
        retryDelayMs: 0,
        pageDelayMs: 0,
      })

      await new Promise(r => setTimeout(r, 15))
      controller.abort(new Error('external-abort-fetch'))
      const res = await pollPromise

      assert.deepEqual(Object.keys(res).sort(), ['errors', 'new', 'updated'])

      // Even if the hung fetch resolves late with items, nothing may be written
      resolveFetch({
        ok: true,
        status: 200,
        json: async () => ({ pagination: { total: 1 }, items: [makeTestItem('ghost-fetch')] }),
      })
      await new Promise(r => setTimeout(r, 60))

      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM services WHERE url LIKE 'https://stall-wd-%'").get().c, 0)
      assert.equal(getSyncState('bazaar_offset'), '200')
      assert.equal(getSyncState('bazaar_last_full_pass'), recentPass)
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM bazaar_passes').get().c, 0)
      assert.equal(db.prepare("SELECT * FROM aggregator_health WHERE source = 'bazaar'").get(), undefined)
      assert.deepEqual(warnings.filter(w => w.includes('Fetch timed out')), [])
    } finally {
      console.warn = origWarn
    }
  })

  it('aborted externally during res.json() exits immediately without writing SQLite or logging timeout warnings', async () => {
    const warnings = []
    const origWarn = console.warn
    console.warn = (...a) => warnings.push(a.join(' '))

    const controller = new AbortController()
    let resolveJson
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: () => new Promise((resolve) => {
        resolveJson = resolve
      }),
    })

    try {
      const pollPromise = pollBazaar({
        signal: controller.signal,
        fetchTimeoutMs: 80,
        retryDelayMs: 0,
        pageDelayMs: 0,
      })

      await new Promise(r => setTimeout(r, 15))
      controller.abort(new Error('external-abort-json'))
      await pollPromise

      resolveJson({ pagination: { total: 1 }, items: [makeTestItem('ghost-json')] })
      await new Promise(r => setTimeout(r, 30))

      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM services WHERE url LIKE 'https://stall-wd-%'").get().c, 0)
      assert.equal(getSyncState('bazaar_offset'), null)
      assert.equal(getSyncState('bazaar_last_full_pass'), null)
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM bazaar_passes').get().c, 0)
      assert.equal(db.prepare("SELECT * FROM aggregator_health WHERE source = 'bazaar'").get(), undefined)
      assert.deepEqual(warnings.filter(w => w.includes('Fetch timed out')), [])
    } finally {
      console.warn = origWarn
    }
  })

  it('aborted externally during inter-page sleep unblocks immediately without fetching next page or mutating aggregator_health', async () => {
    const controller = new AbortController()
    let fetchCalls = 0
    globalThis.fetch = async () => {
      fetchCalls++
      return {
        ok: true,
        status: 200,
        json: async () => ({
          pagination: { total: 250 },
          items: [makeTestItem(`sleep-p${fetchCalls}`)],
        }),
      }
    }

    const started = Date.now()
    const pollPromise = pollBazaar({
      signal: controller.signal,
      fetchTimeoutMs: 500,
      retryDelayMs: 0,
      pageDelayMs: 10_000, // Long sleep between page 1 and page 2
    })

    // Wait briefly for page 1 to finish and enter pageDelayMs sleep
    await new Promise(r => setTimeout(r, 30))
    controller.abort(new Error('external-abort-sleep'))
    await pollPromise
    const elapsed = Date.now() - started

    assert.equal(fetchCalls, 1, 'must not fetch page 2 after abort during inter-page sleep')
    assert.ok(elapsed < 1000, `sleep must unblock immediately on abort, took ${elapsed}ms`)
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM bazaar_passes').get().c, 0)
    assert.equal(db.prepare("SELECT * FROM aggregator_health WHERE source = 'bazaar'").get(), undefined)
  })

  it('calls heartbeat on every page, returns exact keys, and leaves zero abort listeners on signal after multi-page pass', async () => {
    const controller = new AbortController()
    let heartbeats = 0
    let page = 0
    const totalPages = 5

    globalThis.fetch = async () => {
      page++
      return {
        ok: true,
        status: 200,
        json: async () => ({
          pagination: { total: totalPages * 100 },
          items: [makeTestItem(`multi-p${page}`)],
        }),
      }
    }

    const res = await pollBazaar({
      signal: controller.signal,
      heartbeat: () => { heartbeats++ },
      fetchTimeoutMs: 500,
      retryDelayMs: 0,
      pageDelayMs: 5,
    })

    assert.deepEqual(Object.keys(res).sort(), ['errors', 'new', 'updated'])
    assert.deepEqual(res, { new: totalPages, updated: 0, errors: 0 })
    assert.ok(heartbeats >= totalPages, `expected >= ${totalPages} heartbeats, got ${heartbeats}`)
    assert.equal(
      getEventListeners(controller.signal, 'abort').length,
      0,
      'must remove all abort listeners after multi-page pass',
    )
  })
})

// ─── runExclusive rolling stall watchdog & token-guarded lock ─────────────────

describe('runExclusive rolling stall watchdog and run-token guards (#370)', () => {
  let memDb
  let unhandledRejections = []
  let onUnhandled

  beforeEach(() => {
    memDb = makeFreshSchedulerDb()
    unhandledRejections = []
    onUnhandled = (reason) => unhandledRejections.push(reason)
    process.on('unhandledRejection', onUnhandled)
  })

  afterEach(() => {
    process.off('unhandledRejection', onUnhandled)
    memDb.close()
  })

  it('passes { heartbeat, signal } to fn even when DIAG_ENABLED=1 wraps via runJob', async () => {
    const diag = createDiag({
      config: { enabled: true, slowMs: 999_999, sqlSlowMs: 999_999, blockMs: 999_999, lagIntervalMs: 999_999, cpuProfileSeconds: 0, cpuProfileDelayMs: 0 },
      log: () => {},
    })

    let receivedCtx = null
    let alsContextName = null
    const res = await runExclusive('test.diag-ctx', async (ctx) => {
      receivedCtx = ctx
      alsContextName = diag.currentContext()?.name ?? null
      ctx.heartbeat()
      return { ok: true }
    }, { database: memDb, maxStallMs: 500, runJobFn: diag.runJob })

    assert.deepEqual(res, { ok: true })
    assert.ok(receivedCtx, 'fn must receive context object')
    assert.equal(typeof receivedCtx.heartbeat, 'function')
    assert.ok(receivedCtx.signal instanceof AbortSignal)
    assert.equal(alsContextName, 'test.diag-ctx', 'fn must execute inside diag AsyncLocalStorage context')
  })

  it('keeps a healthy job alive past 2 * maxStallMs while heartbeat() is called', async () => {
    let wasAborted = false
    const res = await runExclusive('test.healthy-hb', async ({ heartbeat, signal }) => {
      signal.addEventListener('abort', () => { wasAborted = true })
      for (let i = 0; i < 6; i++) {
        await new Promise(r => setTimeout(r, 25))
        heartbeat()
      }
      return { completed: true }
    }, { database: memDb, maxStallMs: 60 })

    assert.deepEqual(res, { completed: true })
    assert.equal(wasAborted, false)
    assert.equal(isJobRunning('test.healthy-hb'), false)
    const events = memDb.prepare("SELECT * FROM scheduler_events WHERE job = 'test.healthy-hb'").all()
    assert.equal(events.length, 0)
  })

  it('evicts a stalled job after maxStallMs, logs exact error, records exactly one scheduler_events row, aborts signal, and catches onStall errors', () => withSimulatedIo(async () => {
    const errors = []
    const origError = console.error
    console.error = (...a) => errors.push(a.join(' '))

    let capturedSignal = null
    let onStallPayload = null

    try {
      const res = await runExclusive('poll.bazaar', ({ signal }) => {
        capturedSignal = signal
        return new Promise(() => {}) // hangs forever
      }, {
        database: memDb,
        maxStallMs: 50,
        onStall: (info) => {
          onStallPayload = info
          throw new Error('onStall callback exploded')
        },
      })

      assert.equal(res.aborted, true)
      assert.equal(res.reason, 'stall-timeout')
      assert.equal(typeof res.elapsed_ms, 'number')
      assert.equal(typeof res.idle_ms, 'number')
      assert.ok(capturedSignal.aborted, 'stalled run signal must be aborted')
      assert.equal(isJobRunning('poll.bazaar'), false, 'stale lock must be released')
      assert.ok(onStallPayload && onStallPayload.job === 'poll.bazaar')

      const stallLog = errors.find(e => /\[scheduler\] poll\.bazaar stalled \(no progress for \d+ms\) — releasing stale lock/.test(e))
      assert.ok(stallLog, `expected stall log line, got: ${JSON.stringify(errors)}`)

      const rows = memDb.prepare("SELECT job, event, reason, detail FROM scheduler_events WHERE job = 'poll.bazaar'").all()
      assert.equal(rows.length, 1, `expected exactly 1 scheduler_events row, got ${rows.length}`)
      assert.equal(rows[0].event, 'aborted')
      assert.equal(rows[0].reason, 'stall-timeout')
      const detail = JSON.parse(rows[0].detail)
      assert.equal(detail.max_stall_ms, 50)
      assert.equal(typeof detail.elapsed_ms, 'number')
      assert.equal(typeof detail.idle_ms, 'number')
    } finally {
      console.error = origError
    }
  }))

  it('prevents ghost Run #1 late heartbeat, fulfillment, and rejection from affecting Run #2 lock or stall clock, with zero unhandledRejection', () => withSimulatedIo(async () => {
    let run1Heartbeat
    let rejectRun1
    const run1Promise = runExclusive('poll.bazaar', ({ heartbeat }) => {
      run1Heartbeat = heartbeat
      return new Promise((_resolve, reject) => {
        rejectRun1 = reject
      })
    }, { database: memDb, maxStallMs: 40 })

    const run1Result = await run1Promise
    assert.equal(run1Result.aborted, true)
    assert.equal(run1Result.reason, 'stall-timeout')

    // Start Run #2 immediately on the same job name with a short stall window
    let resolveRun2
    let run2Signal
    const run2Started = Date.now()
    const run2Promise = runExclusive('poll.bazaar', ({ signal }) => {
      run2Signal = signal
      return new Promise((resolve) => {
        resolveRun2 = resolve
      })
    }, { database: memDb, maxStallMs: 90 })

    assert.equal(isJobRunning('poll.bazaar'), true)

    // Ghost Run #1 tries to heartbeat repeatedly and rejects late
    run1Heartbeat()
    rejectRun1(new Error('ghost run #1 late boom'))
    await new Promise(r => setTimeout(r, 25))
    run1Heartbeat()

    // Run #2 must STILL hold the lock despite ghost Run #1 settling!
    assert.equal(isJobRunning('poll.bazaar'), true, 'ghost Run #1 settlement must NOT release Run #2 lock')
    assert.equal(run2Signal.aborted, false)

    // Keep firing ghost Run #1 heartbeat; it must NOT keep Run #2 alive past Run #2's 90ms stall window
    const ghostSpam = setInterval(() => run1Heartbeat(), 15)
    try {
      const run2Result = await run2Promise
      const run2Elapsed = Date.now() - run2Started
      assert.equal(run2Result.aborted, true, 'ghost Run #1 heartbeat must NOT reset Run #2 stall clock')
      assert.equal(run2Result.reason, 'stall-timeout')
      assert.ok(run2Elapsed < 400, `Run #2 should have stalled near 90ms, took ${run2Elapsed}ms`)
    } finally {
      clearInterval(ghostSpam)
      resolveRun2({ late: true })
    }

    // Also verify ghost fulfillment after eviction does not touch a fresh Run #3
    let resolveRun3
    let run3GhostResolve
    const run3a = runExclusive('test.ghost-fulfill', () => new Promise((resolve) => {
      run3GhostResolve = resolve
    }), { database: memDb, maxStallMs: 30 })
    assert.equal((await run3a).aborted, true)

    const run3b = runExclusive('test.ghost-fulfill', () => new Promise((resolve) => {
      resolveRun3 = resolve
    }), { database: memDb, maxStallMs: 500 })

    assert.equal(isJobRunning('test.ghost-fulfill'), true)
    run3GhostResolve({ ghost: true })
    await new Promise(r => setTimeout(r, 25))
    assert.equal(isJobRunning('test.ghost-fulfill'), true, 'ghost fulfillment must NOT release newer lock')
    resolveRun3({ fresh: true })
    assert.deepEqual(await run3b, { fresh: true })

    // Exactly 2 stall-timeout events for poll.bazaar (one for Run #1, one for Run #2) — never double-recorded
    const rows = memDb.prepare("SELECT * FROM scheduler_events WHERE job = 'poll.bazaar' AND reason = 'stall-timeout'").all()
    assert.equal(rows.length, 2)
    assert.equal(unhandledRejections.length, 0, `unexpected unhandledRejections: ${JSON.stringify(unhandledRejections)}`)
  }))

  it('evicts stale run at entry time when clock exceeds maxStallMs before timer fires', async () => {
    let fakeNow = 10_000
    const now = () => fakeNow

    const run1 = runExclusive('test.entry-stale', () => new Promise(() => {}), {
      database: memDb,
      maxStallMs: 60_000,
      now,
    })

    // While still fresh, Run #2 is skipped
    fakeNow = 30_000
    const skipped = await runExclusive('test.entry-stale', async () => ({ ran: true }), {
      database: memDb,
      maxStallMs: 60_000,
      now,
    })
    assert.deepEqual(skipped, { skipped: true })

    // Advance clock past maxStallMs: entry-time staleness check evicts Run #1 and starts Run #2
    fakeNow = 75_000
    const run2 = await runExclusive('test.entry-stale', async () => ({ ran: 2 }), {
      database: memDb,
      maxStallMs: 60_000,
      now,
    })
    assert.deepEqual(run2, { ran: 2 })

    const run1Res = await run1
    assert.equal(run1Res.aborted, true)
    assert.equal(run1Res.reason, 'stall-timeout')

    const abortedRows = memDb.prepare("SELECT * FROM scheduler_events WHERE job = 'test.entry-stale' AND event = 'aborted'").all()
    assert.equal(abortedRows.length, 1, 'entry-time eviction must record exactly one aborted event')
  })

  it('never evicts jobs when maxStallMs is omitted, and propagates pre-eviction sync throws and async rejections', async () => {
    // Slow job without maxStallMs finishes normally
    const slowRes = await runExclusive('test.no-stall-opt-in', async () => {
      await new Promise(r => setTimeout(r, 40))
      return { ok: true }
    }, { database: memDb })
    assert.deepEqual(slowRes, { ok: true })

    // Sync throw still rejects caller and releases lock
    await assert.rejects(
      () => runExclusive('test.sync-throw', () => {
        throw new Error('sync boom')
      }, { database: memDb, maxStallMs: 500 }),
      /sync boom/,
    )
    assert.equal(isJobRunning('test.sync-throw'), false)

    // Async rejection still rejects caller and releases lock
    await assert.rejects(
      () => runExclusive('test.async-reject', async () => {
        await new Promise(r => setTimeout(r, 10))
        throw new Error('async boom')
      }, { database: memDb, maxStallMs: 500 }),
      /async boom/,
    )
    assert.equal(isJobRunning('test.async-reject'), false)
  })
})

// ─── Scheduler & shutdown integration ─────────────────────────────────────────

describe('runScheduledPoller and shutdown integration for poll.bazaar (#370)', () => {
  let memDb

  beforeEach(() => {
    memDb = makeFreshSchedulerDb()
    cleanBazaarDbState()
    resetShutdownState()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    cleanBazaarDbState()
    resetShutdownState()
    memDb.close()
  })

  it('runScheduledPoller forwards maxStallMs/onStall, suppresses onDataChanged on stall abort, and leaves aggregator_health untouched', () => withSimulatedIo(async () => {
    let dataChangedCalls = 0
    let stallCalled = 0

    // Hung fetch that ignores signal so stall watchdog triggers end-to-end with real pollBazaar
    let resolveGhostFetch
    globalThis.fetch = () => new Promise((resolve) => {
      resolveGhostFetch = resolve
    })

    const res = await runScheduledPoller(
      'bazaar',
      (ctx) => pollBazaar({ ...ctx, fetchTimeoutMs: 5_000, retryDelayMs: 0, pageDelayMs: 0 }),
      {
        database: memDb,
        maxStallMs: 50,
        onStall: () => { stallCalled++ },
        onDataChanged: () => { dataChangedCalls++ },
      },
    )

    assert.equal(res.aborted, true)
    assert.equal(res.reason, 'stall-timeout')
    assert.equal(stallCalled, 1)
    assert.equal(dataChangedCalls, 0, 'aborted poll must not trigger onDataChanged')

    // aggregator_health must remain untouched (no backoff penalty on stall eviction)
    assert.equal(memDb.prepare("SELECT * FROM aggregator_health WHERE source = 'bazaar'").get(), undefined)
    assert.equal(db.prepare("SELECT * FROM aggregator_health WHERE source = 'bazaar'").get(), undefined)

    // Ghost fetch resolves late — must NOT write to services, sync_state, bazaar_passes, or aggregator_health
    resolveGhostFetch({
      ok: true,
      status: 200,
      json: async () => ({ pagination: { total: 1 }, items: [makeTestItem('ghost-e2e')] }),
    })
    await new Promise(r => setTimeout(r, 30))

    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM services WHERE url LIKE 'https://stall-wd-%'").get().c, 0)
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM bazaar_passes').get().c, 0)
    assert.equal(db.prepare("SELECT * FROM aggregator_health WHERE source = 'bazaar'").get(), undefined)

    // Next tick can immediately acquire and succeed
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ pagination: { total: 1 }, items: [makeTestItem('fresh-run2')] }),
    })
    const res2 = await runScheduledPoller(
      'bazaar',
      (ctx) => pollBazaar({ ...ctx, fetchTimeoutMs: 500, retryDelayMs: 0, pageDelayMs: 0 }),
      {
        database: memDb,
        maxStallMs: 500,
        onDataChanged: () => { dataChangedCalls++ },
      },
    )
    assert.deepEqual(res2, { new: 1, updated: 0, errors: 0 })
    assert.equal(dataChangedCalls, 1)
  }))

  it('shutdown() aborts an in-flight poll.bazaar cleanly without recording a stall-timeout event', async () => {
    assert.equal(typeof jobLock.abortJob, 'function', 'abortJob must be exported from src/services/job-lock.js')
    assert.equal(jobLock.abortJob('poll.bazaar', 'shutdown'), false, 'abortJob must return false when job is not running')

    const errors = []
    const origError = console.error
    console.error = (...a) => errors.push(a.join(' '))

    let bazaarSignal = null
    const inFlightBazaar = runExclusive('poll.bazaar', ({ signal }) => {
      bazaarSignal = signal
      return new Promise(() => {})
    }, { database: memDb, maxStallMs: 10_000 })

    assert.equal(isJobRunning('poll.bazaar'), true)

    const exitCodes = []
    const mockServer = { close(cb) { cb() } }

    try {
      await shutdown(mockServer, 'SIGTERM', {
        exit: (code) => exitCodes.push(code),
        timeoutMs: 2000,
        pollIntervalMs: 10,
        isHealthRunning: () => false,
        requestHealthAbort: () => {},
        isGraphSyncRunning: () => false,
        requestGraphAbort: () => {},
        closeGraphStore: async () => {},
        isJanitorRunning: () => false,
        requestJanitorAbort: () => {},
        isCuratedClaimCheckRunning: () => false,
        requestCuratedClaimCheckAbort: () => {},
      })

      const bazaarRes = await inFlightBazaar
      assert.deepEqual(exitCodes, [0])
      assert.equal(bazaarSignal.aborted, true, 'shutdown must abort poll.bazaar signal')
      assert.equal(bazaarRes.aborted, true)
      assert.equal(bazaarRes.reason, 'shutdown')
      assert.equal(isJobRunning('poll.bazaar'), false)

      // Must NOT log a stall error or write a stall-timeout scheduler_events row
      const stallErrors = errors.filter(e => e.includes('stalled'))
      assert.deepEqual(stallErrors, [])
      const stallEvents = memDb.prepare("SELECT * FROM scheduler_events WHERE job = 'poll.bazaar' AND reason = 'stall-timeout'").all()
      assert.equal(stallEvents.length, 0)
    } finally {
      console.error = origError
    }
  })
})
