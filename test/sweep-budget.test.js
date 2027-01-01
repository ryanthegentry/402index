// Health sweep budget (2026-10-27). After quarantine, 140,058 rows remained, ~58k of them on
// watched dead hosts. Batches of 10 wait for their slowest member (a dead row costs ~10 s), so
// the sweep ran at ~1 check/s: ~39 h per pass on an hourly schedule. The interval stays hourly;
// instead each sweep has a time budget, works in priority order, and logs what it skipped.

import { describe, it, before, after, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import dns from 'node:dns'
import db from '../src/db.js'
import { createTestDb } from './helpers/test-db.js'
import {
  orderForSweep,
  runHealthChecks,
  checkService,
  resolveHealthHardTimeoutMs,
  requestHealthCheckShutdown,
  SWEEP_SQL,
} from '../src/health/checker.js'
import { evaluateQuarantine } from '../src/health/quarantine.js'
import {
  runHealthCheckGuarded,
  isHealthCheckRunning,
  resetHealthCheckState,
  shutdown,
  resetShutdownState,
} from '../src/scheduler.js'
import { probeEndpoint } from '../src/services/probe-endpoint.js'

describe('orderForSweep', () => {
  it('self-registered and domain-verified rows first, then oldest last_checked (never-checked first)', () => {
    const rows = [
      { id: 'a', source: 'bazaar', domain_verified: 0, last_checked: '2026-10-27 10:00:00', hostname: 'h1' },
      { id: 'b', source: 'bazaar', domain_verified: 0, last_checked: null, hostname: 'h2' },
      { id: 'c', source: 'self-registered', domain_verified: 0, last_checked: '2026-10-27 12:00:00', hostname: 'h3' },
      { id: 'd', source: 'bazaar', domain_verified: 1, last_checked: '2026-10-27 11:00:00', hostname: 'h4' },
      { id: 'e', source: 'bazaar', domain_verified: 0, last_checked: '2026-10-26 09:00:00', hostname: 'h5' },
    ]
    assert.deepEqual(orderForSweep(rows).map(r => r.id), ['d', 'c', 'b', 'e', 'a'])
  })

  it('spreads one host across the order so workers do not queue on its per-host delay', () => {
    const rows = []
    for (let i = 0; i < 6; i++) rows.push({ id: `big${i}`, source: 'bazaar', domain_verified: 0, last_checked: `2026-10-26 0${i}:00:00`, hostname: 'big' })
    rows.push({ id: 'x', source: 'bazaar', domain_verified: 0, last_checked: '2026-10-26 07:00:00', hostname: 'x' })
    rows.push({ id: 'y', source: 'bazaar', domain_verified: 0, last_checked: '2026-10-26 08:00:00', hostname: 'y' })
    const order = orderForSweep(rows).map(r => r.id)
    assert.notEqual(order[1].slice(0, 3), 'big', `two big-host rows back to back at the head: ${order}`)
    assert.equal(order.length, 8)
  })

  it('places tier1_curated rows in Tier 0 ahead of unverified aggregator rows', () => {
    const rows = [
      { id: 'agg-never', source: 'bazaar', domain_verified: 0, supply_tier: null, last_checked: null, hostname: 'agg1' },
      { id: 'agg-old', source: 'mpp', domain_verified: 0, supply_tier: null, last_checked: '2026-10-26 01:00:00', hostname: 'agg2' },
      { id: 'cur-recent', source: 'curated', domain_verified: 0, supply_tier: 'tier1_curated', last_checked: '2026-10-27 12:00:00', hostname: 'cur1' },
      { id: 'cur-never', source: 'curated,mpp', domain_verified: 0, supply_tier: 'tier1_curated', last_checked: null, hostname: 'cur2' },
      { id: 'self-reg', source: 'self-registered', domain_verified: 0, supply_tier: null, last_checked: '2026-10-27 11:00:00', hostname: 'sr1' },
    ]
    assert.deepEqual(
      orderForSweep(rows).map(r => r.id),
      ['cur-never', 'self-reg', 'cur-recent', 'agg-never', 'agg-old'],
    )
  })

  it('SWEEP_SQL selects supply_tier and orders tier1_curated rows ahead of unverified aggregator rows on :memory: SQLite', () => {
    const testDb = createTestDb()
    try {
      testDb.prepare(`
        INSERT INTO services (id, name, url, hostname, protocol, source, status, probe_status, domain_verified, supply_tier, last_checked)
        VALUES
          ('agg-1', 'Bazaar Churn', 'https://agg1.example.com/api', 'agg1.example.com', 'x402', 'bazaar', 'active', 'probeable', 0, NULL, NULL),
          ('cur-1', 'Curated MPP', 'https://cur1.example.com/api', 'cur1.example.com', 'MPP', 'curated', 'active', 'probeable', 0, 'tier1_curated', '2026-10-27 10:00:00')
      `).run()

      const rows = testDb.prepare(SWEEP_SQL).all()
      assert.equal(rows.length, 2)
      const curatedRow = rows.find(r => r.id === 'cur-1')
      assert.equal(curatedRow.supply_tier, 'tier1_curated')

      const ordered = orderForSweep(rows)
      assert.deepEqual(ordered.map(r => r.id), ['cur-1', 'agg-1'])
    } finally {
      testDb.close()
    }
  })
})

describe('runHealthChecks budget', () => {
  before(() => {
    const ins = db.prepare("INSERT INTO services (id, name, url, protocol, source, status, hostname) VALUES (?, ?, ?, 'x402', 'bazaar', 'active', ?)")
    for (let i = 0; i < 60; i++) ins.run(`budget-${i}`, `Budget ${i}`, `https://budget${i}.example.test/x`, `budget${i}.example.test`)
  })
  after(() => db.prepare("DELETE FROM services WHERE id LIKE 'budget-%'").run())

  it('stops starting checks when the budget runs out, logs what it skipped, and records it', async () => {
    const lines = []
    const log = mock.method(console, 'log', (...a) => lines.push(a.join(' ')))
    let started = 0
    try {
      await runHealthChecks({
        checkDisk: async () => 'continue',
        evaluate: async () => {},
        budgetMs: 150,
        concurrency: 4,
        check: async (s) => { started++; await new Promise(r => setTimeout(r, 50)); return { id: s.id, healthStatus: 'healthy', httpStatus: 402 } },
      })
    } finally {
      log.mock.restore()
    }
    assert.ok(started < 60 && started >= 4, `started ${started} of 60`)
    const skip = lines.find(l => l.startsWith('[health] Budget'))
    assert.ok(skip, `no budget line in: ${lines.filter(l => l.startsWith('[health]')).join(' | ')}`)
    assert.match(skip, new RegExp(`skipped ${60 - started}\\b`))
    const e = db.prepare("SELECT detail FROM scheduler_events WHERE job = 'health' AND event = 'completed' ORDER BY id DESC LIMIT 1").get()
    assert.equal(JSON.parse(e.detail).skipped_budget, 60 - started)
  })
})

describe('runHealthChecks hard wall-clock watchdog (#374)', () => {
  const PREFIX = 'wd374-'
  const originalFetch = globalThis.fetch
  let dnsMock = null

  // Real hung sockets hold a libuv ref so the event loop stays alive until the unref'd
  // watchdog fires; bare `new Promise(() => {})` mocks do not. Keep a ref'd handle only
  // for the duration of a simulated-hang test and always clear it in finally.
  const withSimulatedIo = (fn) => {
    const handle = setInterval(() => {}, 1000)
    return Promise.resolve().then(fn).finally(() => clearInterval(handle))
  }

  before(() => {
    const ins = db.prepare(`
      INSERT INTO services (id, name, url, protocol, source, status, hostname, probe_status)
      VALUES (?, ?, ?, 'x402', 'bazaar', 'active', ?, 'probeable')
    `)
    for (let i = 0; i < 6; i++) {
      ins.run(`${PREFIX}svc-${i}`, `Watchdog ${i}`, `https://${PREFIX}${i}.example.test/api`, `${PREFIX}${i}.example.test`)
    }
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    if (dnsMock) {
      dnsMock.mock.restore()
      dnsMock = null
    }
    resetHealthCheckState()
    resetShutdownState()
    db.prepare(`DELETE FROM health_checks WHERE service_id LIKE '${PREFIX}%'`).run()
    db.prepare(`DELETE FROM services WHERE id LIKE '${PREFIX}q-%' OR id LIKE '${PREFIX}iso-%'`).run()
    db.prepare(`DELETE FROM quarantined_hosts WHERE hostname LIKE '${PREFIX}%'`).run()
    db.prepare(`DELETE FROM quarantine_events WHERE hostname LIKE '${PREFIX}%'`).run()
    db.prepare("DELETE FROM scheduler_events WHERE job = 'health'").run()
  })

  after(() => {
    db.prepare(`DELETE FROM health_checks WHERE service_id LIKE '${PREFIX}%'`).run()
    db.prepare(`DELETE FROM services WHERE id LIKE '${PREFIX}%'`).run()
    db.prepare(`DELETE FROM quarantined_hosts WHERE hostname LIKE '${PREFIX}%'`).run()
    db.prepare(`DELETE FROM quarantine_events WHERE hostname LIKE '${PREFIX}%'`).run()
    db.prepare("DELETE FROM scheduler_events WHERE job = 'health'").run()
  })

  it('aborts a hung check() at hardTimeoutMs, logs [health] ABORTED with hung URL, and records one scheduler_events row', () => withSimulatedIo(async () => {
    db.prepare("DELETE FROM scheduler_events WHERE job = 'health'").run()
    const errorLines = []
    const logLines = []
    const errMock = mock.method(console, 'error', (...a) => errorLines.push(a.join(' ')))
    const logMock = mock.method(console, 'log', (...a) => logLines.push(a.join(' ')))
    let hungUrl = null
    let rejectLate = null

    try {
      const start = Date.now()
      const res = await runHealthChecks({
        checkDisk: async () => 'continue',
        evaluate: async () => {},
        budgetMs: 40,
        hardTimeoutMs: 100,
        concurrency: 2,
        check: (service) => new Promise((_resolve, reject) => {
          if (!hungUrl) hungUrl = service.url
          rejectLate = reject
        }),
      })
      const elapsed = Date.now() - start

      assert.equal(res.aborted, true)
      assert.equal(res.reason, 'hard-timeout')
      assert.equal(res.phase, 'sweep')
      assert.ok(elapsed < 1000, `Expected prompt abort around 100ms, took ${elapsed}ms`)
      assert.ok(Array.isArray(res.in_flight) && res.in_flight.length > 0, 'in_flight should list hung URLs')
      assert.ok(res.in_flight.some(entry => entry.url === hungUrl && typeof entry.elapsed_ms === 'number'))

      const abortLog = [...errorLines, ...logLines].find(l => l.includes('[health] ABORTED'))
      assert.ok(abortLog, `Expected [health] ABORTED log line, got: ${JSON.stringify(errorLines)}`)
      assert.ok(abortLog.includes(hungUrl), `Expected hung URL ${hungUrl} in ABORTED log: ${abortLog}`)
      assert.ok(!logLines.some(l => l.startsWith('[health] Done')), 'Must not log [health] Done after abort')

      const abortedRows = db.prepare("SELECT event, reason, detail FROM scheduler_events WHERE job = 'health' AND event = 'aborted'").all()
      assert.equal(abortedRows.length, 1, 'Must record exactly one aborted scheduler_events row')
      assert.equal(abortedRows[0].reason, 'hard-timeout')
      const detail = JSON.parse(abortedRows[0].detail)
      assert.equal(detail.phase, 'sweep')
      assert.equal(typeof detail.elapsed_ms, 'number')
      assert.equal(typeof detail.checked, 'number')
      assert.ok(detail.total >= 6)
      assert.ok(Array.isArray(detail.in_flight) && detail.in_flight.some(e => e.url === hungUrl))

      const completedRows = db.prepare("SELECT * FROM scheduler_events WHERE job = 'health' AND event = 'completed'").all()
      assert.equal(completedRows.length, 0, 'Must not record event=completed on aborted run')

      // Late rejection from orphaned check must not cause unhandledRejection
      rejectLate?.(new Error('late socket reset'))
      await new Promise(r => setTimeout(r, 20))
    } finally {
      errMock.mock.restore()
      logMock.mock.restore()
    }
  }))

  it('aborts a never-resolving evaluate() at hardTimeoutMs with phase=quarantine', () => withSimulatedIo(async () => {
    db.prepare("DELETE FROM scheduler_events WHERE job = 'health'").run()
    const errMock = mock.method(console, 'error', () => {})
    const logMock = mock.method(console, 'log', () => {})
    try {
      const res = await runHealthChecks({
        checkDisk: async () => 'continue',
        evaluate: () => new Promise(() => {}),
        budgetMs: 40,
        hardTimeoutMs: 100,
      })
      assert.equal(res.aborted, true)
      assert.equal(res.reason, 'hard-timeout')
      assert.equal(res.phase, 'quarantine')

      const rows = db.prepare("SELECT event, reason, detail FROM scheduler_events WHERE job = 'health'").all()
      assert.equal(rows.length, 1)
      assert.equal(rows[0].event, 'aborted')
      assert.equal(rows[0].reason, 'hard-timeout')
      assert.equal(JSON.parse(rows[0].detail).phase, 'quarantine')
    } finally {
      errMock.mock.restore()
      logMock.mock.restore()
    }
  }))

  it('aborts real evaluateQuarantine with hung probe, reports hung URL in in_flight, and writes zero quarantine rows on late resolution', () => withSimulatedIo(async () => {
    db.prepare("DELETE FROM scheduler_events WHERE job = 'health'").run()
    const host = `${PREFIX}hung-q.example.test`
    const ins = db.prepare(`
      INSERT INTO services (id, name, url, protocol, source, status, hostname, health_status, probe_status)
      VALUES (?, ?, ?, 'x402', 'bazaar', 'active', ?, 'down', 'probeable')
    `)
    for (let i = 0; i < 5; i++) {
      ins.run(`${PREFIX}q-${i}`, `Hung Q ${i}`, `https://${host}/ep/${i}`, host)
    }

    const resolvers = []
    const hungProbe = async () => new Promise((resolve) => { resolvers.push(resolve) })

    const errMock = mock.method(console, 'error', () => {})
    const logMock = mock.method(console, 'log', () => {})
    try {
      const res = await runHealthChecks({
        checkDisk: async () => 'continue',
        evaluate: (database, opts) => evaluateQuarantine(database, { ...opts, minGapMinutes: 0, probe: hungProbe }),
        budgetMs: 40,
        hardTimeoutMs: 100,
      })

      assert.equal(res.aborted, true)
      assert.equal(res.phase, 'quarantine')
      assert.ok(
        res.in_flight.some(e => e.url.includes(host)),
        `Expected hung quarantine host ${host} in in_flight: ${JSON.stringify(res.in_flight)}`,
      )

      // Resolve hung probe AFTER abort — must write zero quarantine or completed rows
      for (const r of resolvers) r(530)
      await new Promise(r => setTimeout(r, 30))

      const qRows = db.prepare('SELECT * FROM quarantined_hosts WHERE hostname = ?').all(host)
      const qEvents = db.prepare('SELECT * FROM quarantine_events WHERE hostname = ?').all(host)
      const completedRows = db.prepare("SELECT * FROM scheduler_events WHERE job = 'health' AND event = 'completed'").all()
      assert.equal(qRows.length, 0, 'Late quarantine probe resolution must not write quarantined_hosts')
      assert.equal(qEvents.length, 0, 'Late quarantine probe resolution must not write quarantine_events')
      assert.equal(completedRows.length, 0, 'Aborted run must not write event=completed')
    } finally {
      errMock.mock.restore()
      logMock.mock.restore()
    }
  }))

  it('uses single-clock startTime so slow evaluate() consuming soft budget finishes cleanly without tripping hardTimeoutMs', async () => {
    db.prepare("DELETE FROM scheduler_events WHERE job = 'health'").run()
    let checkCalls = 0
    const logMock = mock.method(console, 'log', () => {})
    try {
      const res = await runHealthChecks({
        checkDisk: async () => 'continue',
        evaluate: async () => { await new Promise(r => setTimeout(r, 80)) },
        check: async (s) => { checkCalls++; return { id: s.id, healthStatus: 'healthy', httpStatus: 402 } },
        budgetMs: 40,
        hardTimeoutMs: 500,
        concurrency: 2,
      })
      assert.equal(res.aborted, false)
      assert.equal(checkCalls, 0, 'No new sweep checks should start when evaluate() already consumed budgetMs')
      const completed = db.prepare("SELECT event FROM scheduler_events WHERE job = 'health' AND event = 'completed'").all()
      assert.equal(completed.length, 1)
    } finally {
      logMock.mock.restore()
    }
  })

  it('aborted checkService mid-probe does not persist health_checks or increment consecutive_failures, and Run #1 cannot corrupt Run #2 state', () => withSimulatedIo(async () => {
    dnsMock = mock.method(dns.promises, 'lookup', async () => ({ address: '93.184.216.34' }))
    const isoId = `${PREFIX}iso-1`
    const isoUrl = `https://${PREFIX}iso.example.test/api`
    db.prepare(`
      INSERT INTO services (id, name, url, protocol, source, status, hostname, consecutive_failures, probe_status)
      VALUES (?, 'Iso Service', ?, 'x402', 'self-registered', 'active', ?, 0, 'probeable')
    `).run(isoId, isoUrl, `${PREFIX}iso.example.test`)

    // 1. Direct checkService abort mid-probe
    const ac = new AbortController()
    globalThis.fetch = (_url, opts) => new Promise((_resolve, reject) => {
      opts?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })), { once: true })
    })

    const svcRow = db.prepare('SELECT * FROM services WHERE id = ?').get(isoId)
    const p = checkService(svcRow, { signal: ac.signal, cycleState: { hostLastProbe: new Map(), checkedThisCycle: new Set() } })
    await new Promise(r => setTimeout(r, 15))
    ac.abort('hard-timeout')
    await p

    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM health_checks WHERE service_id = ?').get(isoId).c, 0)
    assert.equal(db.prepare('SELECT consecutive_failures FROM services WHERE id = ?').get(isoId).consecutive_failures, 0)

    // 2. Late-settling Run #1 cannot corrupt Run #2's cycleState
    let releaseRun1Fetch
    const run1FetchDeferred = new Promise((resolve) => { releaseRun1Fetch = resolve })
    let runNumber = 1
    const validPayment = Buffer.from(JSON.stringify({
      accepts: [{
        payTo: '0x1234567890abcdef1234567890abcdef12345678',
        asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
        network: 'eip155:8453',
        maxAmountRequired: '1000000',
      }],
    })).toString('base64')

    globalThis.fetch = async (url) => {
      if (runNumber === 1) {
        return run1FetchDeferred
      }
      return {
        status: 402,
        ok: false,
        headers: { get: (k) => (k.toLowerCase() === 'payment-required' ? validPayment : null) },
        text: async () => '',
      }
    }

    const errMock = mock.method(console, 'error', () => {})
    const logMock = mock.method(console, 'log', () => {})
    try {
      const r1 = await runHealthChecks({
        checkDisk: async () => 'continue',
        evaluate: async () => {},
        budgetMs: 40,
        hardTimeoutMs: 80,
        concurrency: 1,
      })
      assert.equal(r1.aborted, true)

      runNumber = 2
      // Release Run #1's hung fetch right as Run #2 starts
      releaseRun1Fetch({
        status: 500,
        ok: false,
        headers: { get: () => null },
        text: async () => '',
      })

      const r2 = await runHealthChecks({
        checkDisk: async () => 'continue',
        evaluate: async () => {},
        budgetMs: 5000,
        hardTimeoutMs: 10000,
        concurrency: 4,
      })
      assert.equal(r2.aborted, false)

      const afterRun2 = db.prepare('SELECT health_status, consecutive_failures FROM services WHERE id = ?').get(isoId)
      assert.equal(afterRun2.health_status, 'healthy', 'Run #2 must probe isoId and not be skipped or corrupted by Run #1')
      assert.equal(afterRun2.consecutive_failures, 0)
    } finally {
      errMock.mock.restore()
      logMock.mock.restore()
    }
  }))

  it('runHealthCheckGuarded releases lock on abort and safetyTimeoutMs, skips snapshot on abort, and protects Run #2 token', () => withSimulatedIo(async () => {
    db.prepare("DELETE FROM scheduler_events WHERE job = 'health'").run()
    resetHealthCheckState()
    resetShutdownState()

    // 1. Normal aborted sweep skips snapshot and releases lock
    let snapshotCalls = 0
    const res1 = await runHealthCheckGuarded({
      database: db,
      runChecks: async () => ({ healthy: 0, degraded: 0, down: 0, unknown: 0, error: 0, aborted: true, reason: 'hard-timeout' }),
      runSnapshot: () => { snapshotCalls++ },
      safetyTimeoutMs: 500,
    })
    assert.equal(res1.aborted, true)
    assert.equal(snapshotCalls, 0, 'Must skip daily-snapshot when sweep aborts')
    assert.equal(isHealthCheckRunning(), false, 'Must release healthCheckRunning after aborted sweep')

    // 2. Subsequent normal sweep runs and invokes snapshot
    const res2 = await runHealthCheckGuarded({
      database: db,
      runChecks: async () => ({ healthy: 1, degraded: 0, down: 0, unknown: 0, error: 0, aborted: false }),
      runSnapshot: () => { snapshotCalls++ },
      safetyTimeoutMs: 500,
    })
    assert.equal(res2.aborted, false)
    assert.equal(snapshotCalls, 1, 'Must run daily-snapshot on normal completion')
    assert.equal(isHealthCheckRunning(), false)

    // 3. Hung runChecks hitting safetyTimeoutMs releases lock, records scheduler-watchdog,
    //    and late settlement of Run #1 cannot clear Run #2's lock
    let resolveRun1
    const run1Hanging = new Promise((r) => { resolveRun1 = r })
    const errMock = mock.method(console, 'error', () => {})
    try {
      const res3 = await runHealthCheckGuarded({
        database: db,
        runChecks: () => run1Hanging,
        runSnapshot: () => { snapshotCalls++ },
        safetyTimeoutMs: 60,
      })
      assert.equal(res3.aborted, true)
      assert.equal(res3.reason, 'scheduler-watchdog')
      assert.equal(snapshotCalls, 1, 'Must skip daily-snapshot on safety watchdog abort')
      assert.equal(isHealthCheckRunning(), false)

      const wdEvent = db.prepare("SELECT event, reason FROM scheduler_events WHERE job = 'health' AND reason = 'scheduler-watchdog'").get()
      assert.ok(wdEvent, 'Expected scheduler-watchdog abort event')

      // Start Run #2 while Run #1 is still dangling
      let resolveRun2
      const run2Promise = runHealthCheckGuarded({
        database: db,
        runChecks: () => new Promise((r) => { resolveRun2 = r }),
        runSnapshot: () => { snapshotCalls++ },
        safetyTimeoutMs: 5000,
      })
      assert.equal(isHealthCheckRunning(), true)

      // Settle Run #1 late — must NOT clear Run #2's healthCheckRunning
      resolveRun1({ healthy: 0, aborted: false })
      await new Promise(r => setTimeout(r, 20))
      assert.equal(isHealthCheckRunning(), true, 'Late Run #1 settlement must not clear Run #2 lock')

      // Complete Run #2 cleanly
      resolveRun2({ healthy: 2, aborted: false })
      await run2Promise
      assert.equal(isHealthCheckRunning(), false)
      assert.equal(snapshotCalls, 2)
    } finally {
      errMock.mock.restore()
    }
  }))

  it('requestHealthCheckShutdown cancels an active run promptly without recording hard-timeout', async () => {
    db.prepare("DELETE FROM scheduler_events WHERE job = 'health'").run()
    const logMock = mock.method(console, 'log', () => {})
    try {
      const runPromise = runHealthChecks({
        checkDisk: async () => 'continue',
        evaluate: async () => {},
        budgetMs: 5000,
        hardTimeoutMs: 10000,
        check: () => new Promise(() => {}),
      })
      await new Promise(r => setTimeout(r, 20))
      requestHealthCheckShutdown()
      const res = await runPromise
      assert.equal(res.aborted, true)
      assert.equal(res.reason, 'shutdown')

      const events = db.prepare("SELECT event, reason FROM scheduler_events WHERE job = 'health'").all()
      assert.equal(events.length, 0, 'Shutdown cancellation must not record aborted or completed events')
    } finally {
      logMock.mock.restore()
    }
  })

  it('shutdown() cancels an active guarded health sweep without recording hard-timeout and exits 0', async () => {
    db.prepare("DELETE FROM scheduler_events WHERE job = 'health'").run()
    const logMock = mock.method(console, 'log', () => {})
    const exitCodes = []
    try {
      const guardedPromise = runHealthCheckGuarded({
        database: db,
        runChecks: () => runHealthChecks({
          checkDisk: async () => 'continue',
          evaluate: async () => {},
          budgetMs: 5000,
          hardTimeoutMs: 10000,
          check: () => new Promise(() => {}),
        }),
        runSnapshot: () => { throw new Error('snapshot must not run on shutdown') },
        safetyTimeoutMs: 20000,
      })
      await new Promise(r => setTimeout(r, 20))
      assert.equal(isHealthCheckRunning(), true)

      const mockServer = { close(cb) { cb() } }
      await shutdown(mockServer, 'SIGTERM', {
        exit: (code) => exitCodes.push(code),
        timeoutMs: 2000,
        pollIntervalMs: 10,
        closeGraphStore: async () => {},
      })
      const res = await guardedPromise

      assert.equal(res.aborted, true)
      assert.equal(res.reason, 'shutdown')
      assert.equal(isHealthCheckRunning(), false)
      assert.deepEqual(exitCodes, [0])

      const events = db.prepare("SELECT event, reason FROM scheduler_events WHERE job = 'health'").all()
      assert.equal(events.length, 0, 'Shutdown must not record aborted or completed scheduler events')
    } finally {
      logMock.mock.restore()
    }
  })

  it('probeEndpoint returns errorMessage=aborted (not timeout) when external signal aborts', async () => {
    dnsMock = mock.method(dns.promises, 'lookup', async () => ({ address: '93.184.216.34' }))
    const ac = new AbortController()
    let fetchCalls = 0
    globalThis.fetch = (_url, opts) => {
      fetchCalls++
      return new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' }))
        }, { once: true })
      })
    }

    const p = probeEndpoint(`https://${PREFIX}probe-abort.example.test/api`, {
      timeoutMs: 5000,
      postFallback: true,
      signal: ac.signal,
    })
    await new Promise(r => setTimeout(r, 15))
    ac.abort('hard-timeout')
    const result = await p

    assert.equal(result.errorMessage, 'aborted')
    assert.equal(fetchCalls, 1, 'Aborted probe must not attempt GET or POST fallback')
  })

  it('resolveHealthHardTimeoutMs rejects zero, negative, and non-numeric values and falls back to budgetMs + 5m', () => {
    const GRACE = 5 * 60 * 1000
    assert.equal(resolveHealthHardTimeoutMs({ budgetMs: 60_000, env: {} }), 60_000 + GRACE)
    assert.equal(resolveHealthHardTimeoutMs({ budgetMs: 60_000, env: { HEALTH_SWEEP_HARD_TIMEOUT_MS: '0' } }), 60_000 + GRACE)
    assert.equal(resolveHealthHardTimeoutMs({ budgetMs: 60_000, env: { HEALTH_SWEEP_HARD_TIMEOUT_MS: '-5000' } }), 60_000 + GRACE)
    assert.equal(resolveHealthHardTimeoutMs({ budgetMs: 60_000, env: { HEALTH_SWEEP_HARD_TIMEOUT_MS: 'not-a-number' } }), 60_000 + GRACE)
    assert.equal(resolveHealthHardTimeoutMs({ budgetMs: 60_000, env: { HEALTH_SWEEP_HARD_TIMEOUT_MS: 'Infinity' } }), 60_000 + GRACE)
    assert.equal(resolveHealthHardTimeoutMs({ budgetMs: 60_000, hardTimeoutMs: -1, env: {} }), 60_000 + GRACE)
    assert.equal(resolveHealthHardTimeoutMs({ budgetMs: 60_000, hardTimeoutMs: 0, env: {} }), 60_000 + GRACE)
    assert.equal(resolveHealthHardTimeoutMs({ budgetMs: 60_000, env: { HEALTH_SWEEP_HARD_TIMEOUT_MS: '120000' } }), 120_000)
    assert.equal(resolveHealthHardTimeoutMs({ budgetMs: 60_000, hardTimeoutMs: 90_000, env: { HEALTH_SWEEP_HARD_TIMEOUT_MS: '120000' } }), 90_000)
  })

  it('runHealthCheckGuarded safetyTimer invokes requestHealthAbort() strictly before clearing healthCheckRunning (#558)', () => withSimulatedIo(async () => {
    resetHealthCheckState()
    const order = []
    const errMock = mock.method(console, 'error', () => {})
    try {
      const res = await runHealthCheckGuarded({
        database: db,
        runChecks: () => new Promise(() => {}),
        runSnapshot: () => {},
        safetyTimeoutMs: 40,
        requestHealthAbort: () => {
          order.push({ event: 'abort', running: isHealthCheckRunning() })
        },
      })
      order.push({ event: 'resolved', running: isHealthCheckRunning() })
      assert.equal(res.aborted, true)
      assert.equal(res.reason, 'scheduler-watchdog')
      assert.equal(order[0].event, 'abort')
      assert.equal(order[0].running, true, 'requestHealthAbort() must be invoked before healthCheckRunning is cleared')
      assert.equal(order[1].running, false)
    } finally {
      errMock.mock.restore()
    }
  }))
})
