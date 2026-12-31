import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  createStatsCache,
  startStatsCaches,
  stopStatsCaches,
  isStatsRefreshRunning,
} from '../src/services/stats-cache.js'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

describe('stats-cache staggered rescheduling, serialization, and lifecycle (#554)', () => {
  const created = []

  const track = (cache) => {
    created.push(cache)
    return cache
  }

  afterEach(() => {
    stopStatsCaches()
    while (created.length > 0) {
      const c = created.pop()
      c.stop()
      c.unregister?.()
    }
  })

  it('preserves initial stagger on cycle #2 via post-completion setTimeout instead of T=0 setInterval', async () => {
    const timesA = []
    const timesB = []

    const cacheA = track(createStatsCache({
      name: 'stagger-a',
      compute: () => { timesA.push(Date.now()); return timesA.length },
      ttlMs: 60,
      jitterRatio: 0,
      register: false,
    }))
    const cacheB = track(createStatsCache({
      name: 'stagger-b',
      compute: () => { timesB.push(Date.now()); return timesB.length },
      ttlMs: 60,
      jitterRatio: 0,
      register: false,
    }))

    cacheA.start({ delayMs: 10 })
    cacheB.start({ delayMs: 45 })

    // Wait long enough for 2 cycles of both caches
    await delay(140)
    cacheA.stop()
    cacheB.stop()

    assert.ok(timesA.length >= 2, `cacheA should run at least twice, got ${timesA.length}`)
    assert.ok(timesB.length >= 2, `cacheB should run at least twice, got ${timesB.length}`)

    const gap1 = timesB[0] - timesA[0]
    const gap2 = timesB[1] - timesA[1]
    assert.ok(gap1 >= 20, `cycle 1 should be staggered (gap=${gap1}ms)`)
    assert.ok(gap2 >= 20, `cycle 2 must preserve stagger instead of colliding on T=0 setInterval (gap=${gap2}ms)`)
  })

  it('applies bounded jitter using random/jitterRatio options and respects 0 delay overrides', async () => {
    const timesMin = []
    const timesMax = []

    const cacheMin = track(createStatsCache({
      name: 'jitter-min',
      compute: () => { timesMin.push(Date.now()); return timesMin.length },
      ttlMs: 80,
      jitterRatio: 0.25,
      random: () => 0, // -25% => 60ms
      register: false,
    }))
    const cacheMax = track(createStatsCache({
      name: 'jitter-max',
      compute: () => { timesMax.push(Date.now()); return timesMax.length },
      ttlMs: 80,
      jitterRatio: 0.25,
      random: () => 1, // +25% => 100ms
      register: false,
    }))

    const startedAt = Date.now()
    cacheMin.start({ delayMs: 0 })
    cacheMax.start({ delayMs: 0 })

    await delay(135)
    cacheMin.stop()
    cacheMax.stop()

    assert.ok(timesMin.length >= 2, `cacheMin should run at least twice, got ${timesMin.length}`)
    assert.ok(timesMax.length >= 2, `cacheMax should run at least twice, got ${timesMax.length}`)
    assert.ok(timesMin[0] - startedAt < 40, 'delayMs: 0 must not fall back to 5000ms default')
    const deltaMin = timesMin[1] - timesMin[0]
    const deltaMax = timesMax[1] - timesMax[0]
    assert.ok(deltaMax - deltaMin >= 20, `expected jitter spread between min (${deltaMin}ms) and max (${deltaMax}ms)`)
  })

  it('serializes overlapping refreshes across different caches so compute bodies never overlap', async () => {
    let active = 0
    let maxActive = 0
    const order = []

    const makeCompute = (label) => async () => {
      active++
      maxActive = Math.max(maxActive, active)
      order.push(`${label}:start`)
      await delay(25)
      order.push(`${label}:end`)
      active--
      return label
    }

    const cacheA = track(createStatsCache({
      name: 'serial-a',
      compute: makeCompute('a'),
      ttlMs: 60_000,
      register: false,
    }))
    const cacheB = track(createStatsCache({
      name: 'serial-b',
      compute: makeCompute('b'),
      ttlMs: 60_000,
      register: false,
    }))

    const pA = cacheA.refresh()
    const pB = cacheB.refresh()
    assert.equal(isStatsRefreshRunning(), true, 'isStatsRefreshRunning() should be true while queued/running')

    await Promise.all([pA, pB])
    assert.equal(isStatsRefreshRunning(), false, 'isStatsRefreshRunning() should be false after completion')
    assert.equal(maxActive, 1, `concurrent computes overlapped: maxActive=${maxActive}`)
    assert.deepEqual(order, ['a:start', 'a:end', 'b:start', 'b:end'])
  })

  it('isolates errors so a throwing compute never poisons or deadlocks subsequent refreshes', async () => {
    const errors = []
    const origError = console.error
    console.error = (...args) => errors.push(args.join(' '))

    try {
      const failing = track(createStatsCache({
        name: 'fail-cache',
        compute: async () => {
          await delay(5)
          throw new Error('simulated compute failure')
        },
        ttlMs: 60_000,
        register: false,
      }))
      const healthy = track(createStatsCache({
        name: 'healthy-cache',
        compute: async () => {
          await delay(5)
          return { ok: true }
        },
        ttlMs: 60_000,
        register: false,
      }))

      const [resFail, resOk] = await Promise.all([failing.refresh(), healthy.refresh()])
      assert.equal(resFail, null)
      assert.deepEqual(resOk.value, { ok: true })
      assert.ok(errors.some(line => line.includes('fail-cache refresh failed')))
    } finally {
      console.error = origError
    }
  })

  it('executes runJob and duration timing inside the serialized critical section, excluding queue wait', async () => {
    const jobEvents = []
    const spyRunJob = (name, fn) => {
      const start = Date.now()
      jobEvents.push({ name, phase: 'start', at: start })
      return Promise.resolve().then(fn).finally(() => {
        jobEvents.push({ name, phase: 'end', at: Date.now(), elapsed: Date.now() - start })
      })
    }

    const slow = track(createStatsCache({
      name: 'diag-slow',
      compute: async () => {
        await delay(40)
        return 'slow'
      },
      ttlMs: 60_000,
      register: false,
      runJobFn: spyRunJob,
    }))
    const fast = track(createStatsCache({
      name: 'diag-fast',
      compute: () => 'fast',
      ttlMs: 60_000,
      register: false,
      runJobFn: spyRunJob,
    }))

    await Promise.all([slow.refresh(), fast.refresh()])

    const slowEnd = jobEvents.find(e => e.name === 'stats.diag-slow' && e.phase === 'end')
    const fastStart = jobEvents.find(e => e.name === 'stats.diag-fast' && e.phase === 'start')
    const fastEnd = jobEvents.find(e => e.name === 'stats.diag-fast' && e.phase === 'end')
    assert.ok(slowEnd && fastStart && fastEnd, 'both runJob calls should be recorded')
    assert.ok(fastStart.at >= slowEnd.at - 2, 'fast runJob must not start until slow finishes')
    assert.ok(fastEnd.elapsed < 30, `fast job duration (${fastEnd.elapsed}ms) must not include slow queue wait`)
  })

  it('prevents timer resurrection on stop() mid-refresh, cancels scheduled generator at next yield, and keeps start() idempotent mid-refresh', async () => {
    let stepsRun = 0
    let cleanedUp = false
    let runsStarted = 0
    let startDuringRefreshResult = null

    const cache = track(createStatsCache({
      name: 'gen-abort',
      compute: function* () {
        runsStarted++
        try {
          for (let i = 0; i < 10; i++) {
            stepsRun++
            if (i === 0) {
              // While mid-refresh before stop(), start() MUST return false
              startDuringRefreshResult = cache.start({ delayMs: 5 })
            }
            if (i === 1) {
              // Stop mid-refresh before yielding; next yield must abort via iterator.return()
              cache.stop()
            }
            yield
          }
          return 'finished'
        } finally {
          cleanedUp = true
        }
      },
      ttlMs: 25,
      jitterRatio: 0,
      register: false,
    }))

    assert.equal(cache.start({ delayMs: 5 }), true)
    await delay(65)

    assert.equal(startDuringRefreshResult, false, 'start() must return false while started (including mid-refresh)')
    assert.equal(cleanedUp, true, 'stopped scheduled generator must invoke iterator.return() / finally')
    assert.equal(stepsRun, 2, `generator should abort immediately at the yield after stop(), ran ${stepsRun}/10 steps`)
    assert.equal(runsStarted, 1, 'stop() mid-refresh must prevent timer resurrection')
    assert.equal(cache.peek(), null, 'aborted refresh must not store undefined value')

    // After stop(), cache is re-startable
    assert.equal(cache.start({ delayMs: 5000 }), true)
    cache.stop()
  })

  it('skips a queued scheduled refresh immediately without running compute or runJob if stopped while waiting', async () => {
    let blockerRelease
    const blockerWait = new Promise((resolve) => { blockerRelease = resolve })
    const blocker = track(createStatsCache({
      name: 'queue-blocker',
      compute: async () => {
        await blockerWait
        return 'done'
      },
      ttlMs: 60_000,
      register: false,
    }))

    let victimComputes = 0
    let victimJobs = 0
    const victim = track(createStatsCache({
      name: 'queued-victim',
      compute: () => { victimComputes++; return 'victim' },
      ttlMs: 60_000,
      register: false,
      runJobFn: (name, fn) => { victimJobs++; return fn() },
    }))

    const blockerPromise = blocker.refresh()
    victim.start({ delayMs: 5 })
    await delay(20) // victim timer has fired and queued behind blocker
    victim.stop()

    blockerRelease()
    await blockerPromise
    await delay(20)

    assert.equal(victimComputes, 0, 'stopped queued scheduled refresh must not run compute')
    assert.equal(victimJobs, 0, 'stopped queued scheduled refresh must not invoke runJob')
  })

  it('keeps direct cache.refresh() working when started === false and supports unregister()', async () => {
    let runs = 0
    const cache = track(createStatsCache({
      name: 'direct-and-unreg',
      compute: () => ++runs,
      ttlMs: 60_000,
      register: true,
    }))

    // Direct refresh works when never started
    const entry = await cache.refresh()
    assert.equal(entry.value, 1)

    // After unregister(), startStatsCaches() must not start it
    cache.unregister()
    startStatsCaches({ baseDelayMs: 5, staggerMs: 5 })
    await delay(30)
    stopStatsCaches()
    assert.equal(runs, 1, 'unregistered cache must not be started by startStatsCaches()')
  })
})
