import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  startScheduler,
  stopScheduler,
  isBootTasksRunning,
  shutdown,
  resetShutdownState,
  DEFAULT_SCHEDULER_DELAYS_MS,
} from '../src/scheduler.js'
import {
  createStatsCache,
  stopStatsCaches,
} from '../src/services/stats-cache.js'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await delay(5)
  }
}

describe('scheduler staggered boot, poller split, and shutdown drain (#554)', () => {
  afterEach(() => {
    stopScheduler()
    stopStatsCaches()
    resetShutdownState()
  })

  it('defines non-colliding post-listen boot offsets', () => {
    assert.deepEqual(DEFAULT_SCHEDULER_DELAYS_MS, {
      bootDeferred: 20_000,
      health: 35_000,
      mpp: 50_000,
      bootPrune: 75_000,
      l402directory: 85_000,
      catalogSnapshot: 95_000,
      l402apps: 110_000,
      paymentBackfill: 135_000,
      sponge: 150_000,
      vecPrune: 165_000,
      satring: 180_000,
      mppscan: 210_000,
      bazaar: 240_000,
      healthQuarantine: 255_000,
    })
  })

  it('runs YAML listings + indexed loadFeatured at T=0, staggers all 7 independent pollers, and preserves recurring stagger', async () => {
    const events = []
    const record = (name) => () => {
      events.push({ name, at: Date.now() })
    }

    startScheduler({
      startSubSchedulers: false,
      delays: {
        bootDeferred: 10,
        health: 20,
        mpp: 15,
        bootPrune: 25,
        l402directory: 35,
        l402apps: 45,
        paymentBackfill: 50,
        sponge: 55,
        satring: 65,
        mppscan: 80,
        bazaar: 95,
      },
      intervals: {
        mpp: 120,
        bazaar: 120,
        satring: 5000,
        l402directory: 5000,
        l402apps: 5000,
        sponge: 5000,
        mppscan: 5000,
        health: 5000,
      },
      tasks: {
        loadListings: record('loadListings'),
        loadCuratedListings: record('loadCuratedListings'),
        loadFeatured: record('loadFeatured'),
        runDeferredBootTasks: async () => {
          events.push({ name: 'runDeferredBootTasks', at: Date.now() })
        },
        pruneBoot: async () => {
          events.push({ name: 'pruneBoot', at: Date.now() })
        },
        paymentBackfill: async () => {
          events.push({ name: 'paymentBackfill', at: Date.now() })
        },
        health: record('health'),
      },
      pollers: {
        mpp: record('mpp'),
        l402directory: record('l402directory'),
        l402apps: record('l402apps'),
        sponge: record('sponge'),
        satring: record('satring'),
        mppscan: record('mppscan'),
        bazaar: record('bazaar'),
      },
    })

    // Immediately at T=0: YAML listings + pre-indexed loadFeatured run synchronously
    assert.deepEqual(events.map(e => e.name), ['loadListings', 'loadCuratedListings', 'loadFeatured'])

    // Wait for cycle 1 of everything + cycle 2 of mpp (15+120=135ms) and bazaar (95+120=215ms)
    await delay(260)
    stopScheduler()

    const countAfterStop = events.length
    await delay(140)
    assert.equal(events.length, countAfterStop, 'stopScheduler() must cancel all timers cleanly')

    const firstOf = (name) => events.find(e => e.name === name)
    const allOf = (name) => events.filter(e => e.name === name)

    // All 7 pollers + boot tasks fired independently
    for (const name of ['runDeferredBootTasks', 'mpp', 'l402directory', 'l402apps', 'sponge', 'satring', 'mppscan', 'bazaar', 'health', 'pruneBoot', 'paymentBackfill']) {
      assert.ok(firstOf(name), `expected ${name} to fire`)
    }

    // bazaar and satring fired independently at distinct offsets
    assert.ok(firstOf('bazaar').at - firstOf('satring').at >= 10, 'bazaar and satring must fire independently')

    // Recurring cycles preserve stagger between mpp (delay 15, interval 120) and bazaar (delay 95, interval 120)
    const mppRuns = allOf('mpp')
    const bazaarRuns = allOf('bazaar')
    assert.ok(mppRuns.length >= 2, `expected at least 2 mpp runs, got ${mppRuns.length}`)
    assert.ok(bazaarRuns.length >= 2, `expected at least 2 bazaar runs, got ${bazaarRuns.length}`)
    const cycle2Gap = bazaarRuns[1].at - mppRuns[1].at
    assert.ok(cycle2Gap >= 40, `cycle 2 must preserve stagger between mpp and bazaar (gap=${cycle2Gap}ms)`)
  })

  it('respects 0 delay overrides and is idempotent when startScheduler() is called twice', async () => {
    let mppCalls = 0
    const noop = () => {}

    const opts = {
      startSubSchedulers: false,
      loadBootListings: false,
      delays: {
        bootDeferred: 5000,
        health: 5000,
        mpp: 0,
        bootPrune: 5000,
        l402directory: 5000,
        l402apps: 5000,
        paymentBackfill: 5000,
        sponge: 5000,
        satring: 5000,
        mppscan: 5000,
        bazaar: 5000,
      },
      intervals: { mpp: 5000 },
      tasks: {
        runDeferredBootTasks: noop,
        loadFeatured: noop,
        pruneBoot: noop,
        paymentBackfill: noop,
        health: noop,
      },
      pollers: {
        mpp: () => { mppCalls++ },
        l402directory: noop,
        l402apps: noop,
        sponge: noop,
        satring: noop,
        mppscan: noop,
        bazaar: noop,
      },
    }

    startScheduler(opts)
    // Calling startScheduler() again must stop prior timers first so mpp only runs once
    startScheduler(opts)
    assert.equal(mppCalls, 0, 'even delay 0 must fire asynchronously via timer, not synchronously at T=0')

    await delay(25)
    stopScheduler()
    assert.equal(mppCalls, 1, '0 delay override must fire promptly and idempotent restart must not double-fire')
  })

  it('shutdown() stops scheduler timers, signals shouldAbort to deferred boot/prune tasks, and waits for scheduled stats/boot jobs before closing DB', async () => {
    const events = []
    let releaseStats
    let statsStarted = false
    const statsGate = new Promise((resolve) => { releaseStats = resolve })
    let bootShouldAbort = null
    let pruneShouldAbort = null
    let bootAbortObserved = false
    let pruneAbortObserved = false

    const statsCache = createStatsCache({
      name: 'shutdown-drain-stats',
      compute: async () => {
        events.push('stats-start')
        statsStarted = true
        await statsGate
        events.push('stats-end')
        return 1
      },
      ttlMs: 60_000,
      register: true,
    })

    const noop = () => {}
    let unreachedPollerCalls = 0

    startScheduler({
      startSubSchedulers: false,
      loadBootListings: false,
      delays: {
        bootDeferred: 0,
        health: 5000,
        mpp: 30,
        bootPrune: 0,
        l402directory: 5000,
        l402apps: 5000,
        paymentBackfill: 5000,
        sponge: 5000,
        satring: 5000,
        mppscan: 5000,
        bazaar: 5000,
      },
      tasks: {
        runDeferredBootTasks: async (_db, { shouldAbort } = {}) => {
          bootShouldAbort = shouldAbort
          events.push('boot-start')
          // Yield until shutdown() flips shouldAbort() to true
          while (!shouldAbort?.()) {
            await delay(5)
          }
          bootAbortObserved = true
          events.push('boot-aborted')
        },
        pruneBoot: async (_db, { shouldAbort } = {}) => {
          pruneShouldAbort = shouldAbort
          events.push('prune-start')
          while (!shouldAbort?.()) {
            await delay(5)
          }
          pruneAbortObserved = true
          events.push('prune-aborted')
        },
        paymentBackfill: noop,
        health: noop,
      },
      pollers: {
        mpp: () => { unreachedPollerCalls++ },
        l402directory: noop,
        l402apps: noop,
        sponge: noop,
        satring: noop,
        mppscan: noop,
        bazaar: noop,
      },
    })

    // Start scheduled stats refresh and wait for scheduled stats + boot.deferred + db.prune-boot to begin
    statsCache.start({ delayMs: 0 })
    await waitFor(() => statsStarted && isBootTasksRunning() && bootShouldAbort && pruneShouldAbort)
    assert.equal(bootShouldAbort(), false, 'shouldAbort must be false before shutdown()')
    assert.equal(pruneShouldAbort(), false, 'prune shouldAbort must be false before shutdown()')

    setTimeout(() => releaseStats(), 25)

    const exitCodes = []
    await shutdown(
      { close(cb) { events.push('server-closed'); cb() } },
      'SIGTERM',
      {
        exit: (code) => { events.push(`exit-${code}`); exitCodes.push(code) },
        timeoutMs: 2000,
        pollIntervalMs: 10,
        closeGraphStore: async () => { events.push('graph-closed') },
        closeDatabase: () => { events.push('db-closed') },
      },
    )
    statsCache.unregister?.()

    assert.deepEqual(exitCodes, [0])
    assert.equal(unreachedPollerCalls, 0, 'shutdown() must cancel scheduled pollers via stopScheduler()')
    assert.equal(bootAbortObserved, true, 'shutdown() must flip shouldAbort() on in-flight boot.deferred task')
    assert.equal(pruneAbortObserved, true, 'shutdown() must flip shouldAbort() on in-flight db.prune-boot task')
    assert.ok(events.indexOf('stats-end') < events.indexOf('db-closed'), 'shutdown must wait for scheduled stats refresh before closing DB')
    assert.ok(events.indexOf('boot-aborted') < events.indexOf('db-closed'), 'shutdown must wait for aborting deferred boot task before closing DB')
    assert.ok(events.indexOf('prune-aborted') < events.indexOf('db-closed'), 'shutdown must wait for aborting boot prune task before closing DB')
    assert.ok(events.indexOf('db-closed') < events.indexOf('exit-0'))
  })

  it('schedules health.quarantine independently (disableable via HEALTH_QUARANTINE_INTERVAL_MS=0) and drains it cooperatively in shutdown() before closing DB (#558)', async () => {
    // 1. Disabled via HEALTH_QUARANTINE_INTERVAL_MS=0
    let disabledCalls = 0
    const noop = () => {}
    startScheduler({
      startSubSchedulers: false,
      loadBootListings: false,
      env: { HEALTH_QUARANTINE_INTERVAL_MS: '0' },
      delays: {
        bootDeferred: 5000, health: 5000, mpp: 5000, bootPrune: 5000,
        l402directory: 5000, catalogSnapshot: 5000, l402apps: 5000,
        paymentBackfill: 5000, sponge: 5000, vecPrune: 5000, satring: 5000,
        mppscan: 5000, bazaar: 5000, healthQuarantine: 5,
      },
      tasks: {
        runDeferredBootTasks: noop, pruneBoot: noop, paymentBackfill: noop,
        health: noop, vecPrune: noop, catalogSnapshot: noop,
        healthQuarantine: async () => { disabledCalls++ },
      },
      pollers: { mpp: noop, l402directory: noop, l402apps: noop, sponge: noop, satring: noop, mppscan: noop, bazaar: noop },
    })
    await delay(30)
    stopScheduler()
    assert.equal(disabledCalls, 0, 'HEALTH_QUARANTINE_INTERVAL_MS=0 must disable health.quarantine scheduling')

    // 2. Active health.quarantine run is aborted cooperatively on shutdown() and awaited before closeDatabase()
    const events = []
    let qStarted = false
    let qAborted = false
    startScheduler({
      startSubSchedulers: false,
      loadBootListings: false,
      delays: {
        bootDeferred: 5000, health: 5000, mpp: 5000, bootPrune: 5000,
        l402directory: 5000, catalogSnapshot: 5000, l402apps: 5000,
        paymentBackfill: 5000, sponge: 5000, vecPrune: 5000, satring: 5000,
        mppscan: 5000, bazaar: 5000, healthQuarantine: 0,
      },
      intervals: { healthQuarantine: 5000 },
      tasks: {
        runDeferredBootTasks: noop, pruneBoot: noop, paymentBackfill: noop,
        health: noop, vecPrune: noop, catalogSnapshot: noop,
        healthQuarantine: async (_db, { signal, onProbeEnd } = {}) => {
          events.push('quarantine-start')
          qStarted = true
          onProbeEnd?.()
          await new Promise((resolve) => {
            if (signal?.aborted) {
              qAborted = true
              resolve()
              return
            }
            signal?.addEventListener('abort', () => {
              qAborted = true
              // Simulate a brief cooperative cleanup before exiting
              setTimeout(() => {
                events.push('quarantine-end')
                resolve()
              }, 20)
            }, { once: true })
          })
        },
      },
      pollers: { mpp: noop, l402directory: noop, l402apps: noop, sponge: noop, satring: noop, mppscan: noop, bazaar: noop },
    })

    await waitFor(() => qStarted)
    const exitCodes = []
    await shutdown(
      { close(cb) { events.push('server-closed'); cb() } },
      'SIGTERM',
      {
        exit: (code) => { events.push(`exit-${code}`); exitCodes.push(code) },
        timeoutMs: 2000,
        pollIntervalMs: 10,
        closeGraphStore: async () => { events.push('graph-closed') },
        closeDatabase: () => { events.push('db-closed') },
      },
    )

    assert.deepEqual(exitCodes, [0])
    assert.equal(qAborted, true, 'shutdown() must abort active health.quarantine cooperatively')
    assert.ok(events.includes('quarantine-end'), 'health.quarantine must exit cleanly')
    assert.ok(
      events.indexOf('quarantine-end') < events.indexOf('db-closed'),
      `health.quarantine must finish before db-closed, got: ${JSON.stringify(events)}`
    )
  })
})
