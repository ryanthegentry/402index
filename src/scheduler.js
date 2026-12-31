import { loadListings, loadCuratedListings, loadFeatured } from './listings.js'
import { pollBazaar, resolveBazaarStallTimeoutMs } from './aggregators/bazaar.js'
import { pollSatring } from './aggregators/satring.js'
import { pollL402Apps } from './aggregators/l402apps.js'
import { pollSponge } from './aggregators/sponge.js'
import { pollL402Directory } from './aggregators/l402directory.js'
import { pollMPP } from './aggregators/mpp.js'
import { pollMppscan } from './aggregators/mppscan.js'
import { shouldSkipAggregator, isEnvDisabled } from './aggregators/watchdog.js'
import {
  runHealthChecks,
  parsePositiveMs,
  resolveHealthHardTimeoutMs,
  requestHealthCheckShutdown,
} from './health/checker.js'
import { classifyServices } from './services/classify.js'
import { captureSnapshot } from './services/daily-snapshot.js'
import db, { runPaymentBackfill, pruneAll } from './db.js'
import { recordSchedulerEvent } from './services/scheduler-events.js'
import { runJob } from './util/diag.js'
import { runExclusive, isJobRunning, asPromise, abortJob } from './services/job-lock.js'
import { readBackupConfig, runScheduledBackupTick, BACKUP_JOB_NAME } from './services/backup.js'
import { startOutcomesSyncScheduler, stopOutcomesSyncScheduler } from './services/outcomes-sync.js'
import { stopStatsCaches } from './services/stats-cache.js'
import {
  startGraphSyncScheduler,
  stopGraphSyncScheduler,
  requestGraphSyncShutdown,
  closeManagedGraphStore,
  GRAPH_SYNC_JOB_NAME,
} from './graph/sync.js'
import {
  startJanitorScheduler,
  stopJanitorScheduler,
  requestJanitorShutdown,
  JANITOR_JOB_NAME,
} from './ops/janitor.js'
import {
  startCuratedClaimCheckScheduler,
  stopCuratedClaimCheckScheduler,
  requestCuratedClaimCheckShutdown,
  CURATED_CLAIM_CHECK_JOB_NAME,
} from './aggregators/curated-top10.js'

export { runExclusive, isJobRunning }

let healthCheckRunning = false
let activeHealthRunToken = 0
let lastSnapshotDate = null
let healthInitialTimer = null
let healthIntervalTimer = null

export function isHealthCheckRunning() {
  return healthCheckRunning
}

export function stopHealthScheduler() {
  if (healthInitialTimer) {
    clearTimeout(healthInitialTimer)
    healthInitialTimer = null
  }
  if (healthIntervalTimer) {
    clearInterval(healthIntervalTimer)
    healthIntervalTimer = null
  }
}

/** Test-only: reset health scheduler timers, run token, running flag, and snapshot date. */
export function resetHealthCheckState() {
  stopHealthScheduler()
  activeHealthRunToken++
  healthCheckRunning = false
  lastSnapshotDate = null
}

/**
 * Refresh featured flags + template/demo classification after a poll.
 *
 * Never throws. Both calls write to SQLite, so on a full volume they raise SQLITE_FULL; when that
 * escaped an uncaught `.then()` it became an unhandled rejection and killed the process (the
 * 2026-07-22 crash loop). Poll failures are logged and skipped, per CLAUDE.md: "log and continue
 * for aggregator/health failures — never crash the server."
 *
 * @returns {boolean} true if both refreshes succeeded.
 */
export function refreshDerivedState({ featured = loadFeatured, classify = classifyServices } = {}) {
  try {
    featured()
    classify()
    return true
  } catch (err) {
    console.error('[scheduler] Derived-state refresh failed:', err.message)
    return false
  }
}

/**
 * Coalesce derived-state refreshes. Each aggregator used to call refreshDerivedState()
 * as soon as its poll finished, so a boot ran classification six times back to back and
 * every hour ran it three times, each one a synchronous pass over the whole services
 * table that blocked HTTP. Now a finished poll only asks for a refresh: one runs
 * DERIVED_REFRESH_DELAY_MS later (so polls finishing together share it), and runs are
 * at least DERIVED_REFRESH_MIN_INTERVAL_MS apart.
 */
const DERIVED_REFRESH_DELAY_MS = parseInt(process.env.DERIVED_REFRESH_DELAY_MS) || 30_000
const DERIVED_REFRESH_MIN_INTERVAL_MS = parseInt(process.env.DERIVED_REFRESH_MIN_INTERVAL_MS) || 15 * 60_000
let derivedRefreshTimer = null
let lastDerivedRefreshAt = 0

export function scheduleDerivedRefresh({ refresh = refreshDerivedState, now = Date.now,
  delayMs = DERIVED_REFRESH_DELAY_MS, minIntervalMs = DERIVED_REFRESH_MIN_INTERVAL_MS } = {}) {
  if (derivedRefreshTimer) return false // one already pending; this poll's changes ride along
  const wait = Math.max(delayMs, lastDerivedRefreshAt + minIntervalMs - now())
  derivedRefreshTimer = setTimeout(() => {
    derivedRefreshTimer = null
    lastDerivedRefreshAt = now()
    runJob('derived-refresh', refresh)
  }, wait)
  derivedRefreshTimer.unref?.()
  return true
}

/** Test-only: forget pending and past refreshes. */
export function resetDerivedRefresh() {
  if (derivedRefreshTimer) clearTimeout(derivedRefreshTimer)
  derivedRefreshTimer = null
  lastDerivedRefreshAt = 0
}

let backupInitialTimer = null
let backupCheckTimer = null

export function stopBackupScheduler() {
  if (backupInitialTimer) {
    clearTimeout(backupInitialTimer)
    backupInitialTimer = null
  }
  if (backupCheckTimer) {
    clearInterval(backupCheckTimer)
    backupCheckTimer = null
  }
}

export function startBackupScheduler({
  env = process.env,
  database = db,
  tickFn = runScheduledBackupTick,
} = {}) {
  stopBackupScheduler()
  const config = readBackupConfig(env)
  if (!config.enabled) {
    return { started: false, reason: 'disabled' }
  }
  if (!config.configured) {
    const msg = `Missing required backup env vars: ${config.missingEnv.join(', ')}`
    console.error(`[backup] Misconfigured — ${msg}`)
    recordSchedulerEvent(database, {
      job: BACKUP_JOB_NAME,
      event: 'misconfigured',
      reason: 'missing-env',
      detail: msg,
    })
    return { started: false, reason: 'misconfigured', missingEnv: [...config.missingEnv] }
  }

  const runTick = () => {
    Promise.resolve()
      .then(() => tickFn({ database, env }))
      .catch(err => console.error('[backup] Scheduled tick failed:', err?.message || err))
  }

  backupInitialTimer = setTimeout(() => {
    backupInitialTimer = null
    runTick()
    backupCheckTimer = setInterval(runTick, config.checkIntervalMs)
    backupCheckTimer.unref?.()
  }, config.initialDelayMs)
  backupInitialTimer.unref?.()

  return {
    started: true,
    initialDelayMs: config.initialDelayMs,
    checkIntervalMs: config.checkIntervalMs,
  }
}

function hasPollerDataChanges(result) {
  return Boolean(result && !result.skipped && !result.aborted && ((result.new || 0) + (result.updated || 0) + (result.swept || 0) > 0))
}

/**
 * Run a scheduled aggregator poll through the watchdog backoff gate and in-flight mutex.
 * Only schedules a derived-state refresh when the poll actually wrote or swept rows.
 */
export async function runScheduledPoller(
  source,
  pollFn,
  {
    database = db,
    now = Date.now,
    graceMs = 60_000,
    onDataChanged = scheduleDerivedRefresh,
    maxStallMs = null,
    onStall = null,
  } = {},
) {
  if (shouldSkipAggregator(source, database, now(), { graceMs })) {
    console.log(`[scheduler] poll.${source} skipped: in watchdog backoff`)
    return { skipped: true, reason: 'backoff' }
  }
  const result = await runExclusive(`poll.${source}`, pollFn, { database, maxStallMs, onStall, now })
  if (hasPollerDataChanges(result)) {
    onDataChanged?.()
  }
  return result
}

function runPolls() {
  return Promise.all([
    runScheduledPoller('bazaar', pollBazaar, {
      onDataChanged: null,
      maxStallMs: resolveBazaarStallTimeoutMs(),
    })
      .catch(err => { console.error('[scheduler] Bazaar poll failed:', err.message); return null }),
    runScheduledPoller('satring', pollSatring, { onDataChanged: null })
      .catch(err => { console.error('[scheduler] Satring poll failed:', err.message); return null }),
  ])
    .then((results) => {
      if (results.some(hasPollerDataChanges)) scheduleDerivedRefresh()
    })
    .catch(err => console.error('[scheduler] Bazaar/Satring cycle failed:', err.message))
}

function runL402AppsPoll() {
  return runScheduledPoller('l402apps', pollL402Apps)
    .catch(err => console.error('[scheduler] l402apps poll failed:', err.message))
}

function runSpongePoll() {
  return runScheduledPoller('sponge', pollSponge)
    .catch(err => console.error('[scheduler] sponge poll failed:', err.message))
}

const DEFAULT_MPPSCAN_STALL_TIMEOUT_MS = 5 * 60_000

function runL402DirectoryPoll() {
  if (isEnvDisabled(process.env.L402DIRECTORY_ENABLED)) {
    return Promise.resolve({ new: 0, updated: 0, errors: 0, skipped: true })
  }
  return runScheduledPoller('l402directory', pollL402Directory)
    .catch(err => console.error('[scheduler] l402directory poll failed:', err.message))
}

function runMPPPoll() {
  return runScheduledPoller('mpp', pollMPP)
    .catch(err => console.error('[scheduler] MPP poll failed:', err.message))
}

function runMppscanPoll() {
  if (isEnvDisabled(process.env.MPPSCAN_ENABLED)) {
    return Promise.resolve({ new: 0, updated: 0, errors: 0, swept: 0, skipped: true })
  }
  return runScheduledPoller('mppscan', pollMppscan, {
    maxStallMs: DEFAULT_MPPSCAN_STALL_TIMEOUT_MS,
  })
    .catch(err => console.error('[scheduler] MPPscan poll failed:', err.message))
}

export function runHealthCheckGuarded({
  runChecks = runHealthChecks,
  runSnapshot = runDailySnapshot,
  database = db,
  safetyTimeoutMs = resolveHealthHardTimeoutMs() + 60_000,
} = {}) {
  if (healthCheckRunning) {
    // A sweep longer than the interval swallows ticks; record each one so the digest shows it.
    recordSchedulerEvent(database, { job: 'health', event: 'skipped', reason: 'previous-run-active' })
    return Promise.resolve({ skipped: true, reason: 'previous-run-active' })
  }
  healthCheckRunning = true
  const token = ++activeHealthRunToken
  const startedAt = Date.now()
  const effectiveSafetyMs = parsePositiveMs(safetyTimeoutMs) ?? (resolveHealthHardTimeoutMs() + 60_000)

  let safetyTimer = null
  let resolveSafety
  const safetyPromise = new Promise((resolve) => {
    resolveSafety = resolve
  })

  safetyTimer = setTimeout(() => {
    if (activeHealthRunToken !== token) return
    activeHealthRunToken++
    healthCheckRunning = false
    const elapsed_ms = Date.now() - startedAt
    console.error(`[scheduler] Health check safety watchdog fired after ${elapsed_ms}ms (limit ${effectiveSafetyMs}ms)`)
    recordSchedulerEvent(database, {
      job: 'health',
      event: 'aborted',
      reason: 'scheduler-watchdog',
      detail: JSON.stringify({ elapsed_ms, safety_timeout_ms: effectiveSafetyMs }),
    })
    resolveSafety({ __safetyTimeout: true, elapsed_ms })
  }, effectiveSafetyMs)
  safetyTimer.unref?.()

  const sweepPromise = asPromise(() => runJob('health.sweep', () => runChecks()))
  const guardedSweep = sweepPromise.then(
    (result) => ({ __outcome: 'fulfilled', result }),
    (err) => ({ __outcome: 'rejected', err }),
  )

  return Promise.race([guardedSweep, safetyPromise])
    .then((raceResult) => {
      if (raceResult.__safetyTimeout) {
        return { aborted: true, reason: 'scheduler-watchdog', elapsed_ms: raceResult.elapsed_ms }
      }
      if (raceResult.__outcome === 'rejected') {
        console.error('[scheduler] Health check failed:', raceResult.err?.message || raceResult.err)
        return { aborted: true, reason: 'error', error: raceResult.err?.message || String(raceResult.err) }
      }
      const result = raceResult.result
      if (result?.aborted || activeHealthRunToken !== token) {
        return result
      }
      return asPromise(() => runJob('daily-snapshot', () => runSnapshot()))
        .then(() => result)
        .catch((err) => {
          console.error('[scheduler] Daily snapshot failed:', err?.message || err)
          return result
        })
    })
    .finally(() => {
      if (safetyTimer) {
        clearTimeout(safetyTimer)
        safetyTimer = null
      }
      if (activeHealthRunToken === token) {
        healthCheckRunning = false
      }
    })
}

function runDailySnapshot() {
  const today = new Date().toISOString().slice(0, 10)
  if (lastSnapshotDate === today) return
  try {
    const result = captureSnapshot()
    lastSnapshotDate = today
    console.log(`[scheduler] Daily snapshot captured: ${result.snapshot_date} (${result.total_endpoints} endpoints)`)
  } catch (err) {
    console.error('[scheduler] Daily snapshot failed:', err.message)
  }
}

/** Call once after the HTTP server is listening. */
export function startScheduler() {
  runJob('boot.listings', () => { loadListings(); loadCuratedListings(); loadFeatured() })
  runPolls()
  runL402AppsPoll()
  runSpongePoll()
  runL402DirectoryPoll()
  runMPPPoll()
  runMppscanPoll()

  const bazaarInterval = parseInt(process.env.BAZAAR_POLL_INTERVAL_MS) || 3600000
  setInterval(runPolls, bazaarInterval)

  // l402apps + sponge: daily poll (sites update infrequently)
  const l402appsInterval = parseInt(process.env.L402APPS_POLL_INTERVAL_MS) || 86400000
  setInterval(runL402AppsPoll, l402appsInterval)

  const spongeInterval = parseInt(process.env.SPONGE_POLL_INTERVAL_MS) || 86400000
  setInterval(runSpongePoll, spongeInterval)

  // l402directory: hourly poll (small directory, fast API, no rate limits)
  const l402dirInterval = parseInt(process.env.L402DIR_POLL_INTERVAL_MS) || 3600000
  setInterval(runL402DirectoryPoll, l402dirInterval)

  // MPP: hourly poll (simple API, no rate limits)
  const mppInterval = parseInt(process.env.MPP_POLL_INTERVAL_MS) || 3600000
  setInterval(runMPPPoll, mppInterval)

  // MPPscan: daily poll (unannounced API, avoid hammering)
  const mppscanInterval = parseInt(process.env.MPPSCAN_POLL_INTERVAL_MS) || 86400000
  setInterval(runMppscanPoll, mppscanInterval)

  // Payment-field backfill (src/db.js): used to run before listen on every boot (350s on
  // 2026-12-01). Now it runs after listen, in rowid chunks, and only until it has completed
  // once for the current version (afterwards this is one sync_state lookup).
  setTimeout(() => {
    runJob('boot.payment-backfill', () => runPaymentBackfill())
      .catch(err => console.warn(`[db] Payment backfill note: ${err.message}`))
  }, 120_000).unref?.()

  // Boot prune (src/db.js pruneAll): used to run at import, before listen (287s on 2026-12-01,
  // an unindexed scan for purgeSoftDeleted). Nothing it deletes is needed to serve requests, so
  // it now runs once shortly after listen; the hourly prune in db.js is unchanged.
  const bootPruneDelay = parseInt(process.env.BOOT_PRUNE_DELAY_MS) || 60_000
  setTimeout(() => {
    asPromise(() => runJob('db.prune-boot', () => pruneAll({ boot: true })))
      .catch(err => console.warn(`[db] Boot prune failed: ${err.message}`))
  }, bootPruneDelay).unref?.()

  // Delay health checks 30s to let polls finish first
  stopHealthScheduler()
  healthInitialTimer = setTimeout(() => {
    healthInitialTimer = null
    runHealthCheckGuarded()
  }, 30000)
  healthInitialTimer.unref?.()
  const healthInterval = parseInt(process.env.HEALTH_CHECK_INTERVAL_MS) || 3600000
  healthIntervalTimer = setInterval(() => {
    runHealthCheckGuarded()
  }, healthInterval)
  healthIntervalTimer.unref?.()

  // Opt-in persisted-timestamp restic backup & weekly verify scheduler (never runs at boot)
  startBackupScheduler()

  // Opt-in router outcomes mirror puller (disabled unless ROUTER_INTERNAL_URL & ROUTER_INTERNAL_SECRET are set)
  startOutcomesSyncScheduler()

  // Trigger-free SQLite-to-LadybugDB projection sync (runs after listen, yields between chunks)
  startGraphSyncScheduler()

  // Opt-in deterministic tree-order cursor janitor (JANITOR_MODE=off by default)
  startJanitorScheduler({ env: process.env, database: db, runExclusiveFn: runExclusive })

  // Opt-in curated Group A Claim -> Check refresher (CURATED_CLAIM_CHECK_ENABLED=false by default)
  startCuratedClaimCheckScheduler({ env: process.env, database: db, runExclusiveFn: runExclusive })
}

let shutdownPromise = null

/** Test-only: reset idempotent shutdown guard. */
export function resetShutdownState() {
  shutdownPromise = null
}

export function shutdown(
  server,
  signal,
  {
    exit = process.exit,
    timeoutMs = 30_000,
    pollIntervalMs = 200,
    isHealthRunning = isHealthCheckRunning,
    requestHealthAbort = requestHealthCheckShutdown,
    requestBazaarAbort = () => abortJob('poll.bazaar', 'shutdown'),
    requestMppscanAbort = () => abortJob('poll.mppscan', 'shutdown'),
    isGraphSyncRunning = () => isJobRunning(GRAPH_SYNC_JOB_NAME),
    requestGraphAbort = requestGraphSyncShutdown,
    closeGraphStore = closeManagedGraphStore,
    isJanitorRunning = () => isJobRunning(JANITOR_JOB_NAME),
    requestJanitorAbort = requestJanitorShutdown,
    isCuratedClaimCheckRunning = () => isJobRunning(CURATED_CLAIM_CHECK_JOB_NAME),
    requestCuratedClaimCheckAbort = requestCuratedClaimCheckShutdown,
    closeDatabase = exit === process.exit ? () => { if (db?.open) db.close() } : null,
  } = {}
) {
  if (shutdownPromise) {
    return shutdownPromise
  }

  console.log(`[scheduler] ${signal} received, shutting down gracefully...`)
  resetDerivedRefresh()
  stopStatsCaches()
  stopHealthScheduler()
  requestHealthAbort()
  requestBazaarAbort()
  requestMppscanAbort()
  stopBackupScheduler()
  stopOutcomesSyncScheduler()
  stopGraphSyncScheduler()
  requestGraphAbort()
  stopJanitorScheduler()
  requestJanitorAbort()
  stopCuratedClaimCheckScheduler()
  requestCuratedClaimCheckAbort()

  let exited = false
  let pollTimer = null
  let forceExitTimer = null
  let resolveDone = null

  const finish = (code) => {
    if (exited) return
    exited = true
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    if (forceExitTimer) {
      clearTimeout(forceExitTimer)
      forceExitTimer = null
    }
    try {
      exit(code)
    } finally {
      if (resolveDone) resolveDone()
    }
  }

  shutdownPromise = new Promise((resolve) => {
    resolveDone = resolve
  })

  // Unconditionally arm bounded forced-exit timeout so a hung HTTP socket or background job
  // never traps Railway SIGTERM shutdown past its grace window.
  forceExitTimer = setTimeout(() => {
    console.warn(`[scheduler] Forced exit after ${timeoutMs}ms timeout`)
    finish(1)
  }, timeoutMs)

  const serverClosed = new Promise((resolve) => {
    if (!server || typeof server.close !== 'function') {
      resolve()
      return
    }
    try {
      server.close(() => {
        console.log('[scheduler] HTTP server closed')
        resolve()
      })
    } catch {
      resolve()
    }
  })

  const waitForJobs = () => new Promise((resolve) => {
    if (!isHealthRunning() && !isGraphSyncRunning() && !isJanitorRunning() && !isCuratedClaimCheckRunning()) {
      resolve()
      return
    }
    console.log('[scheduler] Waiting for in-flight health/graph/janitor/curated jobs to finish...')
    pollTimer = setInterval(() => {
      if (exited) {
        clearInterval(pollTimer)
        pollTimer = null
        resolve()
        return
      }
      if (!isHealthRunning() && !isGraphSyncRunning() && !isJanitorRunning() && !isCuratedClaimCheckRunning()) {
        clearInterval(pollTimer)
        pollTimer = null
        resolve()
      }
    }, pollIntervalMs)
    pollTimer.unref?.()
  })

  Promise.all([serverClosed, waitForJobs()])
    .then(async () => {
      if (exited) return
      try {
        await closeGraphStore()
      } catch (err) {
        console.error('[scheduler] Failed to close graph store:', err?.message || err)
      }
      if (typeof closeDatabase === 'function') {
        try {
          closeDatabase()
        } catch (err) {
          console.error('[scheduler] Failed to close SQLite database:', err?.message || err)
        }
      }
      finish(0)
    })
    .catch((err) => {
      console.error('[scheduler] Shutdown error:', err?.message || err)
      finish(1)
    })

  return shutdownPromise
}
