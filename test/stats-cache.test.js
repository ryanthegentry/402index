import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  createStatsCache,
  startStatsCaches,
  stopStatsCaches,
  isStatsRefreshRunning,
} from '../src/services/stats-cache.js'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await delay(5)
  }
}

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

  it('serializes overlapping scheduled refreshes across different caches so compute bodies never overlap', async () => {
    let active = 0
    let maxActive = 0
    const order = []
    let releaseA
    const gateA = new Promise((resolve) => { releaseA = resolve })
    let aStarted = false
    let bDone = false

    const cacheA = track(createStatsCache({
      name: 'serial-a',
      compute: async () => {
        active++
        maxActive = Math.max(maxActive, active)
        order.push('a:start')
        aStarted = true
        await gateA
        order.push('a:end')
        active--
        return 'a'
      },
      ttlMs: 60_000,
      register: false,
    }))
    const cacheB = track(createStatsCache({
      name: 'serial-b',
      compute: async () => {
        active++
        maxActive = Math.max(maxActive, active)
        order.push('b:start')
        await delay(15)
        order.push('b:end')
        active--
        bDone = true
        return 'b'
      },
      ttlMs: 60_000,
      register: false,
    }))

    cacheA.start({ delayMs: 0 })
    cacheB.start({ delayMs: 5 })
    await waitFor(() => aStarted)
    await delay(15) // cacheB's timer has fired and queued behind cacheA
    assert.equal(isStatsRefreshRunning(), true, 'isStatsRefreshRunning() should be true while scheduled refreshes are queued/running')

    releaseA()
    await waitFor(() => bDone && !isStatsRefreshRunning())
    cacheA.stop()
    cacheB.stop()

    assert.equal(isStatsRefreshRunning(), false, 'isStatsRefreshRunning() should be false after completion')
    assert.equal(maxActive, 1, `concurrent scheduled computes overlapped: maxActive=${maxActive}`)
    assert.deepEqual(order, ['a:start', 'a:end', 'b:start', 'b:end'])
  })

  it('isolates errors so a throwing scheduled compute never poisons or deadlocks subsequent refreshes', async () => {
    const errors = []
    const origError = console.error
    console.error = (...args) => errors.push(args.join(' '))
    let healthyDone = false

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
          healthyDone = true
          return { ok: true }
        },
        ttlMs: 60_000,
        register: false,
      }))

      failing.start({ delayMs: 0 })
      healthy.start({ delayMs: 5 })
      await waitFor(() => healthyDone && !isStatsRefreshRunning())
      failing.stop()
      healthy.stop()

      assert.equal(failing.peek(), null)
      assert.deepEqual(healthy.peek().value, { ok: true })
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

    let fastDone = false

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
      compute: () => {
        fastDone = true
        return 'fast'
      },
      ttlMs: 60_000,
      register: false,
      runJobFn: spyRunJob,
    }))

    slow.start({ delayMs: 0 })
    fast.start({ delayMs: 5 })
    await waitFor(() => fastDone && !isStatsRefreshRunning())
    slow.stop()
    fast.stop()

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
    let blockerStarted = false
    const blocker = track(createStatsCache({
      name: 'queue-blocker',
      compute: async () => {
        blockerStarted = true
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

    blocker.start({ delayMs: 0 })
    await waitFor(() => blockerStarted)
    victim.start({ delayMs: 5 })
    await delay(20) // victim timer has fired and queued behind blocker
    victim.stop()

    blockerRelease()
    await waitFor(() => !isStatsRefreshRunning())
    blocker.stop()

    assert.equal(victimComputes, 0, 'stopped queued scheduled refresh must not run compute')
    assert.equal(victimJobs, 0, 'stopped queued scheduled refresh must not invoke runJob')
  })

  it('direct cache.refresh() bypasses the scheduled queue, coalesces concurrent direct calls, and does not hold isStatsRefreshRunning()', async () => {
    let releaseBg
    const bgGate = new Promise((resolve) => { releaseBg = resolve })
    let bgStarted = false

    const bg = track(createStatsCache({
      name: 'slow-bg',
      compute: async () => {
        bgStarted = true
        await bgGate
        return 'bg'
      },
      ttlMs: 60_000,
      register: false,
    }))

    let directRuns = 0
    const direct = track(createStatsCache({
      name: 'direct-fresh',
      compute: async () => {
        directRuns++
        await delay(10)
        return { n: directRuns }
      },
      ttlMs: 60_000,
      register: false,
    }))

    bg.start({ delayMs: 0 })
    await waitFor(() => bgStarted)
    assert.equal(isStatsRefreshRunning(), true, 'scheduled refresh must report isStatsRefreshRunning() === true')

    // Concurrent direct refreshes must bypass bg holding refreshQueue and coalesce to 1 run
    const [r1, r2] = await Promise.all([direct.refresh(), direct.refresh()])
    assert.deepEqual(r1.value, { n: 1 })
    assert.deepEqual(r2.value, { n: 1 })
    assert.equal(directRuns, 1, 'concurrent direct refreshes on the same cache must coalesce')

    releaseBg()
    bg.stop()
    await waitFor(() => !isStatsRefreshRunning())
    assert.equal(isStatsRefreshRunning(), false)

    // An in-flight direct refresh alone must NOT hold isStatsRefreshRunning() (never traps SIGTERM shutdown)
    let releaseDirect
    const directGate = new Promise((resolve) => { releaseDirect = resolve })
    let slowDirectStarted = false
    const slowDirect = track(createStatsCache({
      name: 'slow-direct',
      compute: async () => {
        slowDirectStarted = true
        await directGate
        return 'ok'
      },
      ttlMs: 60_000,
      register: false,
    }))

    const p = slowDirect.refresh()
    await waitFor(() => slowDirectStarted)
    assert.equal(isStatsRefreshRunning(), false, 'direct cache.refresh() must not hold isStatsRefreshRunning()')
    releaseDirect()
    await p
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
