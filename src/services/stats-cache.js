// Background-refreshed caches for whole-table stats (2026-12-01).
//
// better-sqlite3 is synchronous, so every full scan of the 365k-row services table blocks the
// single Node thread for its whole duration. On 2026-12-01 the homepage ran 17 such statements
// per request (~4-5s each time, ~10 requests a minute) and /api/v1/health took 13.6s on a cache
// miss; together they held the event loop 84% of the time and the edge returned 502s.
//
// A cache here is never filled from a request. A timer refreshes it shortly after listen and
// then reschedules post-completion with bounded jitter so staggered caches never re-synchronize
// into a thundering herd. Scheduled background refreshes are serialized behind a process-wide
// queue so at most one scheduled whole-table stats computation executes at a time, while
// direct cache.refresh() calls (e.g. GET /api/v1/digest?fresh=1) run without queuing behind
// unrelated slow background refreshes or blocking SIGTERM shutdown.
//
// The compute function may be a generator that yields between statements: the background refresh
// hands the loop back to HTTP at every yield, so the longest stall is one statement instead of
// the whole computation.
//
// ttlMs = 0 turns the cache off: every read computes synchronously (the test suite does this so
// counts reflect rows inserted a moment earlier).

import { setImmediate as nextTurn } from 'node:timers/promises'
import { runJob } from '../util/diag.js'

const MAX_TIMEOUT_MS = 2_147_483_647

const isIterator = (v) => v != null && typeof v.next === 'function' && typeof v[Symbol.iterator] === 'function'

function validDelay(value, fallback) {
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

function clampTimeoutMs(ms) {
  if (!Number.isFinite(ms)) return 1
  return Math.min(MAX_TIMEOUT_MS, Math.max(1, Math.round(ms)))
}

function computeNextDelayMs(baseMs, jitterRatio, random) {
  const ratio = Number.isFinite(jitterRatio) && jitterRatio >= 0 ? jitterRatio : 0.05
  const factor = ratio === 0 ? 1 : 1 + ((random() * 2) - 1) * ratio
  return clampTimeoutMs(baseMs * factor)
}

/** Drive a compute result to completion without yielding (plain values pass through). */
export function runStepsSync(result) {
  if (!isIterator(result)) return result
  let step = result.next()
  while (!step.done) step = result.next()
  return step.value
}

/**
 * Drive a compute result, giving the event loop a turn at every yield.
 * When `shouldAbort()` returns true between yields, closes the iterator via `return()` and exits.
 */
export async function runStepsAsync(result, { shouldAbort } = {}) {
  if (!isIterator(result)) return await result
  let step
  try {
    step = result.next()
    while (!step.done) {
      await nextTurn()
      if (shouldAbort?.()) {
        result.return?.()
        return undefined
      }
      step = result.next()
    }
    return step.value
  } catch (err) {
    result.return?.()
    throw err
  }
}

/** Parse a non-negative integer env var, falling back to dflt. */
export function ttlFromEnv(value, dflt) {
  const v = parseInt(value)
  return Number.isFinite(v) && v >= 0 ? v : dflt
}

const registry = new Set()
let refreshQueue = Promise.resolve()
let activeScheduledRefreshes = 0

/** True while any abortable scheduled stats refresh is queued or executing across the process. */
export function isStatsRefreshRunning() {
  return activeScheduledRefreshes > 0
}

/**
 * @param {object} opts
 * @param {string} opts.name - label for logs and [diag] job context
 * @param {(database?: object) => any} opts.compute - returns the value, or a generator that yields between statements
 * @param {number} opts.ttlMs - refresh interval; 0 = no cache, compute on every read
 * @param {number} [opts.initialDelayMs] - delay after start() before the first refresh
 * @param {number} [opts.jitterRatio] - bounded ± jitter fraction applied to next-cycle delays (default 0.05)
 * @param {() => number} [opts.random] - RNG in [0, 1] for deterministic jitter testing
 * @param {boolean} [opts.register] - add to global startStatsCaches()/stopStatsCaches() registry (default true)
 * @param {(name: string, fn: () => any) => any} [opts.runJobFn] - injectable runJob for testing
 */
export function createStatsCache({
  name,
  compute,
  ttlMs,
  initialDelayMs = 5_000,
  jitterRatio = 0.05,
  random = Math.random,
  register = true,
  runJobFn = runJob,
}) {
  let entry = null // { value, computedAt }
  let directInFlight = null
  let scheduledInFlight = null // { promise, gen }
  let timer = null
  let started = false
  let generation = 0

  async function executeCompute(database, shouldAbort) {
    if (shouldAbort?.()) return entry
    const startedAt = Date.now()
    try {
      const value = await runJobFn(`stats.${name}`, () =>
        runStepsAsync(compute(database), { shouldAbort })
      )
      if (shouldAbort?.()) return entry
      entry = { value, computedAt: Date.now() }
      const ms = Date.now() - startedAt
      if (ms >= 2000) console.log(`[stats] ${name} refreshed in ${ms}ms`)
      return entry
    } catch (err) {
      console.error(`[stats] ${name} refresh failed: ${err.message}`)
      return entry
    }
  }

  function runDirectRefresh(database) {
    if (directInFlight) return directInFlight
    directInFlight = Promise.resolve()
      .then(() => executeCompute(database))
      .finally(() => { directInFlight = null })
    return directInFlight
  }

  function enqueueScheduledRefresh(gen) {
    if (scheduledInFlight && started && scheduledInFlight.gen === gen) {
      return scheduledInFlight.promise
    }

    const runState = { gen, promise: null }
    activeScheduledRefreshes++

    const next = refreshQueue.then(() => {
      const shouldAbort = () => !started || runState.gen !== generation
      return executeCompute(undefined, shouldAbort)
    })

    // Never allow a rejection to poison or deadlock the process-wide queue
    refreshQueue = next.catch(() => {})
    runState.promise = next.finally(() => {
      activeScheduledRefreshes--
      if (scheduledInFlight === runState) scheduledInFlight = null
    })
    scheduledInFlight = runState
    return runState.promise
  }

  function armTimer(gen, delayMs) {
    if (!started || gen !== generation) return
    timer = setTimeout(() => {
      timer = null
      if (!started || gen !== generation) return
      enqueueScheduledRefresh(gen).finally(() => {
        if (!started || gen !== generation) return
        armTimer(gen, computeNextDelayMs(ttlMs, jitterRatio, random))
      })
    }, delayMs)
    timer.unref?.()
  }

  const cache = {
    name,
    ttlMs,
    /** Cached entry, or null before the first refresh. With ttlMs = 0, computes now. */
    get(database) {
      if (ttlMs === 0) return { value: runStepsSync(compute(database)), computedAt: Date.now() }
      return entry
    },
    /** Cached entry or null; never computes, whatever ttlMs is. */
    peek() {
      return entry
    },
    /** Recompute immediately without queuing behind unrelated scheduled refreshes; concurrent direct callers share one run. Never rejects. */
    refresh(database) {
      return runDirectRefresh(database)
    },
    /** First refresh after delayMs, then post-completion jittered ttlMs. No-op when ttlMs = 0 or already started. */
    start({ delayMs } = {}) {
      if (ttlMs === 0 || started) return false
      started = true
      const gen = generation
      const fallbackDelay = validDelay(initialDelayMs, 5_000)
      const firstDelay = Math.min(MAX_TIMEOUT_MS, Math.max(0, Math.round(validDelay(delayMs, fallbackDelay))))
      armTimer(gen, firstDelay)
      return true
    },
    stop() {
      started = false
      generation++
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
    },
    /** Test helper: stop timers and remove this cache from the global registry. */
    unregister() {
      cache.stop()
      registry.delete(cache)
    },
    /** Test-only: forget the cached value. */
    reset() {
      entry = null
    },
  }
  if (register !== false) registry.add(cache)
  return cache
}

/** Call once after the HTTP server is listening. Staggers first refreshes a few seconds apart. */
export function startStatsCaches({ baseDelayMs = 5_000, staggerMs = 5_000 } = {}) {
  const base = validDelay(baseDelayMs, 5_000)
  const stagger = validDelay(staggerMs, 5_000)
  let i = 0
  for (const cache of registry) {
    if (cache.start({ delayMs: base + stagger * i })) i++
  }
}

/** Stop all registered stats-cache timers (called during graceful shutdown). */
export function stopStatsCaches() {
  for (const cache of registry) {
    cache.stop()
  }
}
