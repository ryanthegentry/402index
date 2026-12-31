import db from '../db.js'
import { recordSchedulerEvent } from './scheduler-events.js'
import { runJob } from '../util/diag.js'

/**
 * In-flight guard for scheduled jobs. setInterval does not wait for the previous run, so a
 * slow pass longer than its interval would otherwise start a second one on top of it. A tick
 * that finds its job still running is skipped, logged, and recorded in scheduler_events.
 *
 * Shared between src/scheduler.js, src/services/backup.js, and future admin trigger routes
 * so scheduled ticks and manual triggers serialize on the exact same mutex.
 */
export const MAX_TIMEOUT_MS = 2_147_483_647

const runningJobs = new Map()
let nextRunToken = 0

/**
 * Parse a strictly positive finite millisecond value.
 * Returns null for undefined, null, empty strings, booleans, zero, negative, or non-finite values.
 */
export function parsePositiveMs(value) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value === 'boolean') return null
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : null
}

/**
 * Validate and clamp a positive finite millisecond delay to Node's max 32-bit timer limit.
 * Returns null when the input is not a positive finite number.
 */
export function clampTimeoutMs(ms) {
  const parsed = parsePositiveMs(ms)
  if (parsed === null) return null
  return Math.min(parsed, MAX_TIMEOUT_MS)
}

/** runJob returns fn's value as is when [diag] is off, so a sync job gives a non-promise. */
export function asPromise(call) {
  try {
    return Promise.resolve(call())
  } catch (err) {
    return Promise.reject(err)
  }
}

export function runExclusive(
  name,
  fn,
  { database = db, maxStallMs = null, onStall = null, now = Date.now, runJobFn = runJob } = {},
) {
  if (runningJobs.has(name)) {
    const existing = runningJobs.get(name)
    const currentNow = now()
    if (existing.maxStallMs !== null && (currentNow - existing.lastProgressAt) >= existing.maxStallMs) {
      existing.evict('stall-timeout', currentNow)
    } else {
      console.warn(`[scheduler] ${name} skipped: previous run still in progress`)
      recordSchedulerEvent(database, { job: name, event: 'skipped', reason: 'previous-run-active' })
      return Promise.resolve({ skipped: true })
    }
  }

  const token = ++nextRunToken
  const controller = new AbortController()
  const startedAt = now()
  const effectiveMaxStallMs = clampTimeoutMs(maxStallMs)

  let stallTimer = null
  let settled = false
  let evictionResult = null
  let resolveEviction
  const evictionPromise = new Promise((resolve) => {
    resolveEviction = resolve
  })

  const clearStallTimer = () => {
    if (stallTimer) {
      clearTimeout(stallTimer)
      stallTimer = null
    }
  }

  const entry = {
    token,
    controller,
    startedAt,
    lastProgressAt: startedAt,
    maxStallMs: effectiveMaxStallMs,
    evict: null,
  }

  const evict = (reason = 'stall-timeout', evictedAt = now()) => {
    if (settled) return
    if (runningJobs.get(name)?.token !== token) return
    settled = true
    clearStallTimer()
    runningJobs.delete(name)

    const elapsed_ms = Math.max(0, evictedAt - startedAt)
    const idle_ms = Math.max(0, evictedAt - entry.lastProgressAt)

    if (reason === 'stall-timeout') {
      console.error(`[scheduler] ${name} stalled (no progress for ${idle_ms}ms) — releasing stale lock`)
      recordSchedulerEvent(database, {
        job: name,
        event: 'aborted',
        reason: 'stall-timeout',
        detail: JSON.stringify({
          elapsed_ms,
          idle_ms,
          max_stall_ms: effectiveMaxStallMs,
        }),
      })
      if (typeof onStall === 'function') {
        try {
          onStall({ job: name, reason, elapsed_ms, idle_ms, max_stall_ms: effectiveMaxStallMs })
        } catch (err) {
          console.error(`[scheduler] ${name} onStall callback failed:`, err?.message || err)
        }
      }
    }

    evictionResult = { __evicted: true, reason, elapsed_ms, idle_ms }
    resolveEviction(evictionResult)

    const abortErr = new Error(`${name} aborted (${reason})`)
    abortErr.name = 'AbortError'
    abortErr.reason = reason
    try {
      controller.abort(abortErr)
    } catch { /* ignore abort listener errors */ }
  }

  entry.evict = evict
  runningJobs.set(name, entry)

  const heartbeat = () => {
    if (runningJobs.get(name)?.token !== token) return
    if (controller.signal.aborted) return
    entry.lastProgressAt = now()
  }

  const armStallTimer = (delayMs) => {
    clearStallTimer()
    if (settled || effectiveMaxStallMs === null) return
    const waitMs = Math.max(1, Math.min(delayMs, MAX_TIMEOUT_MS))
    stallTimer = setTimeout(() => {
      stallTimer = null
      if (settled || runningJobs.get(name)?.token !== token) return
      const currentNow = now()
      const idleMs = currentNow - entry.lastProgressAt
      if (idleMs < effectiveMaxStallMs) {
        armStallTimer(effectiveMaxStallMs - idleMs)
        return
      }
      evict('stall-timeout', currentNow)
    }, waitMs)
    stallTimer.unref?.()
  }

  if (effectiveMaxStallMs !== null) {
    armStallTimer(effectiveMaxStallMs)
  }

  const ctx = { heartbeat, signal: controller.signal }
  const guardedJob = asPromise(() => runJobFn(name, () => fn(ctx))).then(
    (value) => ({ __outcome: 'fulfilled', value }),
    (error) => ({ __outcome: 'rejected', error }),
  )

  return Promise.race([evictionPromise, guardedJob])
    .then((raceResult) => {
      if (raceResult.__evicted) {
        return {
          aborted: true,
          reason: raceResult.reason,
          elapsed_ms: raceResult.elapsed_ms,
          idle_ms: raceResult.idle_ms,
        }
      }
      if (evictionResult) {
        return {
          aborted: true,
          reason: evictionResult.reason,
          elapsed_ms: evictionResult.elapsed_ms,
          idle_ms: evictionResult.idle_ms,
        }
      }
      settled = true
      if (raceResult.__outcome === 'rejected') {
        throw raceResult.error
      }
      return raceResult.value
    })
    .finally(() => {
      settled = true
      clearStallTimer()
      if (runningJobs.get(name)?.token === token) {
        runningJobs.delete(name)
      }
    })
}

export function abortJob(name, reason = 'shutdown') {
  const entry = runningJobs.get(name)
  if (!entry) return false
  entry.evict(reason)
  return true
}

export function isJobRunning(name) {
  return runningJobs.has(name)
}
