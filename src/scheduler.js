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
import { evaluateQuarantine } from './health/quarantine.js'
import { classifyServices, classifyServicesAsync } from './services/classify.js'
import { captureSnapshotAsync } from './services/daily-snapshot.js'
import {
  buildCatalogSnapshotAsync,
  CATALOG_SNAPSHOT_JOB_NAME,
  DEFAULT_CATALOG_SNAPSHOT_INTERVAL_MS,
} from './services/catalog-snapshot.js'
import db, {
  runPaymentBackfill,
  runDeferredBootTasks,
  pruneAllAsync,
  pruneStaleVecEmbeddingsAsync,
  flushQueryLog,
  stopQueryLogFlusher,
} from './db.js'
import { recordSchedulerEvent } from './services/scheduler-events.js'
import { runJob } from './util/diag.js'
import { runExclusive, isJobRunning, asPromise, abortJob } from './services/job-lock.js'
import { readBackupConfig, runScheduledBackupTick, BACKUP_JOB_NAME } from './services/backup.js'
import { startOutcomesSyncScheduler, stopOutcomesSyncScheduler } from './services/outcomes-sync.js'
import { stopStatsCaches, isStatsRefreshRunning } from './services/stats-cache.js'
import { stopVecWorker } from './services/vec-worker.js'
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

export const HEALTH_QUARANTINE_JOB_NAME = 'health.quarantine'

let healthCheckRunning = false
let activeHealthRunToken = 0
let lastSnapshotDate = null
let healthInitialTimer = null
let healthIntervalTimer = null
let quarantineShutdownController = null

export function requestQuarantineShutdown() {
  if (quarantineShutdownController && !quarantineShutdownController.signal.aborted) {
    try {
      quarantineShutdownController.abort(new Error('Quarantine shutdown requested'))
    } catch {
      // ignore
    }
  }
}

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
 * Async yielded derived-state refresh. Never rejects; returns false on error or abort.
 */
export async function refreshDerivedStateAsync({
  featured = loadFeatured,
  classify = classifyServicesAsync,
  shouldAbort,
} = {}) {
  if (shouldAbort?.()) return false
  try {
    await featured()
    if (shouldAbort?.()) return false
    const result = await classify(db, { shouldAbort })
    if (result?.aborted || shouldAbort?.()) return false
    return true
  } catch (err) {
    console.error('[scheduler] Derived-state refresh failed:', err?.message || err)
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
let derivedRefreshGeneration = 0

export function scheduleDerivedRefresh({ refresh = refreshDerivedStateAsync, now = Date.now,
  delayMs = DERIVED_REFRESH_DELAY_MS, minIntervalMs = DERIVED_REFRESH_MIN_INTERVAL_MS } = {}) {
  if (derivedRefreshTimer) return false // one already pending; this poll's changes ride along
  const gen = derivedRefreshGeneration
  const wait = Math.max(delayMs, lastDerivedRefreshAt + minIntervalMs - now())
  derivedRefreshTimer = setTimeout(() => {
    derivedRefreshTimer = null
    if (gen !== derivedRefreshGeneration) return
    lastDerivedRefreshAt = now()
    runExclusive(
      'derived-refresh',
      () => refresh({ shouldAbort: () => gen !== derivedRefreshGeneration }),
    ).catch(err => console.error('[scheduler] Derived-state refresh failed:', err?.message || err))
  }, wait)
  derivedRefreshTimer.unref?.()
  return true
}

/** Test-only: forget pending and past refreshes and signal cooperative abort to any in-flight refresh. */
export function resetDerivedRefresh() {
  derivedRefreshGeneration++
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

function runBazaarPoll() {
  return runScheduledPoller('bazaar', pollBazaar, {
    maxStallMs: resolveBazaarStallTimeoutMs(),
  })
    .catch(err => { console.error('[scheduler] Bazaar poll failed:', err.message); return null })
}

function runSatringPoll() {
  return runScheduledPoller('satring', pollSatring)
    .catch(err => { console.error('[scheduler] Satring poll failed:', err.message); return null })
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
  requestHealthAbort = requestHealthCheckShutdown,
} = {}) {
  if (healthCheckRunning) {
    // A sweep longer than the interval swallows ticks; record each one so the digest shows it.
    recordSchedulerEvent(database, { job: 'health', event: 'skipped', reason: 'previous-run-active' })
    return Promise.resolve({ skipped: true, reason: 'previous-run-active' })
  }
  healthCheckRunning = true
  const token = ++activeHealthRunToken
  const gen = schedulerGeneration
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
    try {
      requestHealthAbort()
    } catch (err) {
      console.error('[scheduler] Health check abort callback failed:', err?.message || err)
    }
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
      return asPromise(() => runJob('daily-snapshot', () => runSnapshot({
        database,
        shouldAbort: () => gen !== schedulerGeneration || activeHealthRunToken !== token,
      })))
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

async function runDailySnapshot({ database = db, shouldAbort } = {}) {
  const today = new Date().toISOString().slice(0, 10)
  if (lastSnapshotDate === today) return
  const gen = schedulerGeneration
  const token = activeHealthRunToken
  const isAborted = () => Boolean(
    shouldAbort?.() || gen !== schedulerGeneration || token !== activeHealthRunToken
  )
  try {
    const result = await captureSnapshotAsync(database, { shouldAbort: isAborted })
    if (result?.aborted || isAborted()) return
    lastSnapshotDate = today
    console.log(`[scheduler] Daily snapshot captured: ${result.snapshot_date} (${result.total_endpoints} endpoints)`)
  } catch (err) {
    console.error('[scheduler] Daily snapshot failed:', err.message)
  }
}

/** Non-colliding post-listen boot offsets (coordinated against sub-schedulers at +15/45/60/120/300s). */
export const DEFAULT_SCHEDULER_DELAYS_MS = {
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
}

let schedulerGeneration = 0
const schedulerTimers = new Set()
let activeBootTasks = 0

export function isBootTasksRunning() {
  return activeBootTasks > 0
}

function resolveDelayMs(override, envValue, fallback) {
  if (Number.isFinite(override) && override >= 0) return override
  if (envValue !== undefined && envValue !== null && envValue !== '') {
    const parsed = Number(envValue)
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  return fallback
}

function resolveIntervalMs(override, envValue, fallback) {
  if (Number.isFinite(override) && override >= 0) return Math.max(1, override)
  if (envValue !== undefined && envValue !== null && envValue !== '') {
    const parsed = Number(envValue)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return fallback
}

function resolveOptionalIntervalMs(override, envValue, fallback) {
  if (override === 0) return 0
  if (Number.isFinite(override) && override > 0) return override
  if (envValue !== undefined && envValue !== null && String(envValue).trim() !== '') {
    const parsed = Number(String(envValue).trim())
    if (Number.isFinite(parsed) && parsed >= 0) return Math.trunc(parsed)
  }
  return fallback
}

function trackTimeout(fn, delayMs) {
  const handle = setTimeout(() => {
    schedulerTimers.delete(handle)
    fn()
  }, delayMs)
  handle.unref?.()
  schedulerTimers.add(handle)
  return handle
}

function trackInterval(fn, intervalMs) {
  const handle = setInterval(fn, intervalMs)
  handle.unref?.()
  schedulerTimers.add(handle)
  return handle
}

function trackBootTask(fn) {
  activeBootTasks++
  return asPromise(fn).finally(() => {
    activeBootTasks--
  })
}

function scheduleStaggeredRecurring(delayMs, intervalMs, fn, gen) {
  trackTimeout(() => {
    if (gen !== schedulerGeneration) return
    fn()
    if (gen !== schedulerGeneration) return
    trackInterval(() => {
      if (gen !== schedulerGeneration) return
      fn()
    }, intervalMs)
  }, delayMs)
}

/** Cancel all timers registered by startScheduler() and advance schedulerGeneration. */
export function stopScheduler() {
  schedulerGeneration++
  for (const handle of schedulerTimers) {
    clearTimeout(handle)
    clearInterval(handle)
  }
  schedulerTimers.clear()
  stopHealthScheduler()
}

/** Call once after the HTTP server is listening. Idempotent: stops prior timers before arming. */
export function startScheduler({
  database = db,
  env = process.env,
  delays = {},
  intervals = {},
  pollers = {},
  tasks = {},
  loadBootListings = true,
  startSubSchedulers = true,
} = {}) {
  stopScheduler()
  const gen = schedulerGeneration

  const listingsFn = tasks.loadListings ?? loadListings
  const curatedFn = tasks.loadCuratedListings ?? (() => loadCuratedListings(database))
  const featuredFn = tasks.loadFeatured ?? loadFeatured
  const deferredBootFn = tasks.runDeferredBootTasks ?? runDeferredBootTasks
  const paymentBackfillFn = tasks.paymentBackfill ?? ((d) => (d === db ? runPaymentBackfill() : runPaymentBackfill(d)))
  const bootPruneFn = tasks.pruneBoot ?? ((d, opts) => pruneAllAsync(d, { boot: true, ...opts }))
  const vecPruneFn = tasks.vecPrune ?? pruneStaleVecEmbeddingsAsync
  const catalogSnapshotFn = tasks.catalogSnapshot ?? buildCatalogSnapshotAsync
  const healthFn = tasks.health ?? runHealthCheckGuarded
  const quarantineFn = tasks.healthQuarantine ?? evaluateQuarantine

  const bazaarFn = pollers.bazaar ?? runBazaarPoll
  const satringFn = pollers.satring ?? runSatringPoll
  const l402appsFn = pollers.l402apps ?? runL402AppsPoll
  const spongeFn = pollers.sponge ?? runSpongePoll
  const l402dirFn = pollers.l402directory ?? runL402DirectoryPoll
  const mppFn = pollers.mpp ?? runMPPPoll
  const mppscanFn = pollers.mppscan ?? runMppscanPoll

  // Keep YAML exclusive, curated, and featured listings synchronous at T=0 so immediate
  // startup health probes (e.g. ci.yml docker-smoke) report total_endpoints > 0.
  // loadFeatured() is indexed via partial idx_services_featured created at schema init (<1ms).
  if (loadBootListings) {
    runJob('boot.listings', () => { listingsFn(); curatedFn(); featuredFn() })
  }

  const bootDeferredDelay = resolveDelayMs(delays.bootDeferred, undefined, DEFAULT_SCHEDULER_DELAYS_MS.bootDeferred)
  const healthDelay = resolveDelayMs(delays.health, undefined, DEFAULT_SCHEDULER_DELAYS_MS.health)
  const mppDelay = resolveDelayMs(delays.mpp, undefined, DEFAULT_SCHEDULER_DELAYS_MS.mpp)
  const bootPruneDelay = resolveDelayMs(delays.bootPrune, env.BOOT_PRUNE_DELAY_MS, DEFAULT_SCHEDULER_DELAYS_MS.bootPrune)
  const l402dirDelay = resolveDelayMs(delays.l402directory, undefined, DEFAULT_SCHEDULER_DELAYS_MS.l402directory)
  const catalogSnapshotDelay = resolveDelayMs(delays.catalogSnapshot, undefined, DEFAULT_SCHEDULER_DELAYS_MS.catalogSnapshot)
  const l402appsDelay = resolveDelayMs(delays.l402apps, undefined, DEFAULT_SCHEDULER_DELAYS_MS.l402apps)
  const paymentBackfillDelay = resolveDelayMs(delays.paymentBackfill, undefined, DEFAULT_SCHEDULER_DELAYS_MS.paymentBackfill)
  const spongeDelay = resolveDelayMs(delays.sponge, undefined, DEFAULT_SCHEDULER_DELAYS_MS.sponge)
  const vecPruneDelay = resolveDelayMs(delays.vecPrune, undefined, DEFAULT_SCHEDULER_DELAYS_MS.vecPrune)
  const satringDelay = resolveDelayMs(delays.satring, undefined, DEFAULT_SCHEDULER_DELAYS_MS.satring)
  const mppscanDelay = resolveDelayMs(delays.mppscan, undefined, DEFAULT_SCHEDULER_DELAYS_MS.mppscan)
  const bazaarDelay = resolveDelayMs(delays.bazaar, undefined, DEFAULT_SCHEDULER_DELAYS_MS.bazaar)
  const healthQuarantineDelay = resolveDelayMs(delays.healthQuarantine, undefined, DEFAULT_SCHEDULER_DELAYS_MS.healthQuarantine)

  const bazaarInterval = resolveIntervalMs(intervals.bazaar, env.BAZAAR_POLL_INTERVAL_MS, 3_600_000)
  const satringInterval = resolveIntervalMs(intervals.satring, env.SATRING_POLL_INTERVAL_MS ?? env.BAZAAR_POLL_INTERVAL_MS, 3_600_000)
  const l402appsInterval = resolveIntervalMs(intervals.l402apps, env.L402APPS_POLL_INTERVAL_MS, 86_400_000)
  const spongeInterval = resolveIntervalMs(intervals.sponge, env.SPONGE_POLL_INTERVAL_MS, 86_400_000)
  const l402dirInterval = resolveIntervalMs(intervals.l402directory, env.L402DIR_POLL_INTERVAL_MS, 3_600_000)
  const mppInterval = resolveIntervalMs(intervals.mpp, env.MPP_POLL_INTERVAL_MS, 3_600_000)
  const mppscanInterval = resolveIntervalMs(intervals.mppscan, env.MPPSCAN_POLL_INTERVAL_MS, 86_400_000)
  const healthInterval = resolveIntervalMs(intervals.health, env.HEALTH_CHECK_INTERVAL_MS, 3_600_000)
  const healthQuarantineInterval = resolveOptionalIntervalMs(intervals.healthQuarantine, env.HEALTH_QUARANTINE_INTERVAL_MS, 3_600_000)
  const vecPruneInterval = resolveOptionalIntervalMs(intervals.vecPrune, env.VEC_PRUNE_INTERVAL_MS, 3_600_000)
  const catalogSnapshotInterval = resolveOptionalIntervalMs(
    intervals.catalogSnapshot,
    env.CATALOG_SNAPSHOT_INTERVAL_MS,
    DEFAULT_CATALOG_SNAPSHOT_INTERVAL_MS,
  )

  const isAborted = () => gen !== schedulerGeneration

  // Deferred boot maintenance (+20s): O(1) disk diagnostics, indexed verified-domain sync,
  // and bounded freelist drain. Cooperative shouldAbort exits at next yield on SIGTERM.
  trackTimeout(() => {
    if (isAborted()) return
    trackBootTask(() => runJob('boot.deferred', () => deferredBootFn(database, { shouldAbort: isAborted })))
      .catch(err => console.warn(`[scheduler] Deferred boot task failed: ${err?.message || err}`))
  }, bootDeferredDelay)

  // Staggered independent aggregators: each recurring interval is armed INSIDE its initial
  // timeout callback so boot stagger is preserved across hourly/daily cycles.
  scheduleStaggeredRecurring(mppDelay, mppInterval, mppFn, gen)
  scheduleStaggeredRecurring(l402dirDelay, l402dirInterval, l402dirFn, gen)
  scheduleStaggeredRecurring(l402appsDelay, l402appsInterval, l402appsFn, gen)
  scheduleStaggeredRecurring(spongeDelay, spongeInterval, spongeFn, gen)
  scheduleStaggeredRecurring(satringDelay, satringInterval, satringFn, gen)
  scheduleStaggeredRecurring(mppscanDelay, mppscanInterval, mppscanFn, gen)
  scheduleStaggeredRecurring(bazaarDelay, bazaarInterval, bazaarFn, gen)

  // Payment-field backfill (src/db.js): runs post-listen in rowid chunks once per version.
  trackTimeout(() => {
    if (isAborted()) return
    trackBootTask(() => runJob('boot.payment-backfill', () => paymentBackfillFn(database)))
      .catch(err => console.warn(`[db] Payment backfill note: ${err?.message || err}`))
  }, paymentBackfillDelay)

  // Boot prune (src/db.js pruneAllAsync): yields between bounded delete and vacuum chunks
  // and aborts cleanly on SIGTERM via shouldAbort.
  trackTimeout(() => {
    if (isAborted()) return
    trackBootTask(() => runJob('db.prune-boot', () => bootPruneFn(database, { shouldAbort: isAborted })))
      .catch(err => console.warn(`[db] Boot prune failed: ${err?.message || err}`))
  }, bootPruneDelay)

  // Staggered chunked stale-vector pruning (src/db.js pruneStaleVecEmbeddingsAsync).
  // VEC_PRUNE_INTERVAL_MS=0 cleanly disables scheduling.
  if (vecPruneInterval > 0) {
    const runVecPrune = () => {
      runExclusive(
        'db.vec-prune',
        () => runJob('db.vec-prune', () => vecPruneFn(database, { shouldAbort: isAborted })),
        { database },
      ).catch(err => console.warn(`[db] Vec prune failed: ${err?.message || err}`))
    }
    scheduleStaggeredRecurring(vecPruneDelay, vecPruneInterval, runVecPrune, gen)
  }

  // Hourly gzipped bulk catalog snapshot (src/services/catalog-snapshot.js).
  // Disabled when CATALOG_SNAPSHOT_ENABLED=false or CATALOG_SNAPSHOT_INTERVAL_MS=0.
  if (!isEnvDisabled(env.CATALOG_SNAPSHOT_ENABLED) && catalogSnapshotInterval > 0) {
    const runCatalogSnapshot = () => {
      runExclusive(
        CATALOG_SNAPSHOT_JOB_NAME,
        () => catalogSnapshotFn(database, { shouldAbort: isAborted, env }),
        { database },
      ).catch(err => console.warn(`[scheduler] Catalog snapshot failed: ${err?.message || err}`))
    }
    scheduleStaggeredRecurring(catalogSnapshotDelay, catalogSnapshotInterval, runCatalogSnapshot, gen)
  }

  // Independent hourly host-level quarantine evaluation (decoupled from 50m health sweep).
  // HEALTH_QUARANTINE_INTERVAL_MS=0 cleanly disables scheduling.
  if (healthQuarantineInterval > 0) {
    const runQuarantine = () => {
      if (isAborted()) return
      const localShutdown = new AbortController()
      quarantineShutdownController = localShutdown
      runExclusive(
        HEALTH_QUARANTINE_JOB_NAME,
        (ctx) => {
          const combinedSignal = AbortSignal.any([ctx.signal, localShutdown.signal])
          return quarantineFn(database, {
            signal: combinedSignal,
            onProbeEnd: () => ctx.heartbeat(),
          })
        },
        { database, maxStallMs: 10 * 60_000 },
      )
        .catch(err => console.warn(`[quarantine] evaluation failed: ${err?.message || err}`))
        .finally(() => {
          if (quarantineShutdownController === localShutdown) {
            quarantineShutdownController = null
          }
        })
    }
    scheduleStaggeredRecurring(healthQuarantineDelay, healthQuarantineInterval, runQuarantine, gen)
  }

  // Health checks: initial sweep at +35s, recurring interval armed inside initial callback.
  healthInitialTimer = setTimeout(() => {
    healthInitialTimer = null
    if (gen !== schedulerGeneration) return
    healthFn()
    if (gen !== schedulerGeneration) return
    healthIntervalTimer = setInterval(() => {
      if (gen !== schedulerGeneration) return
      healthFn()
    }, healthInterval)
    healthIntervalTimer.unref?.()
  }, healthDelay)
  healthInitialTimer.unref?.()

  if (!startSubSchedulers) return

  // Opt-in persisted-timestamp restic backup & weekly verify scheduler (never runs at boot)
  startBackupScheduler()

  // Opt-in router outcomes mirror puller (disabled unless ROUTER_INTERNAL_URL & ROUTER_INTERNAL_SECRET are set)
  startOutcomesSyncScheduler()

  // Trigger-free SQLite-to-LadybugDB projection sync (runs after listen, yields between chunks)
  startGraphSyncScheduler()

  // Opt-in deterministic tree-order cursor janitor (JANITOR_MODE=off by default)
  startJanitorScheduler({ env, database, runExclusiveFn: runExclusive })

  // Opt-in curated Group A Claim -> Check refresher (CURATED_CLAIM_CHECK_ENABLED=false by default)
  startCuratedClaimCheckScheduler({ env, database, runExclusiveFn: runExclusive })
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
    isQuarantineRunning = () => isJobRunning(HEALTH_QUARANTINE_JOB_NAME),
    requestQuarantineAbort = requestQuarantineShutdown,
    requestBazaarAbort = () => abortJob('poll.bazaar', 'shutdown'),
    requestMppscanAbort = () => abortJob('poll.mppscan', 'shutdown'),
    requestSatringAbort = () => abortJob('poll.satring', 'shutdown'),
    isGraphSyncRunning = () => isJobRunning(GRAPH_SYNC_JOB_NAME),
    requestGraphAbort = requestGraphSyncShutdown,
    closeGraphStore = closeManagedGraphStore,
    isJanitorRunning = () => isJobRunning(JANITOR_JOB_NAME),
    requestJanitorAbort = requestJanitorShutdown,
    isCuratedClaimCheckRunning = () => isJobRunning(CURATED_CLAIM_CHECK_JOB_NAME),
    requestCuratedClaimCheckAbort = requestCuratedClaimCheckShutdown,
    isStatsRunning = isStatsRefreshRunning,
    isBootTasksRunning: checkBootTasksRunning = isBootTasksRunning,
    isVecPruneRunning = () => isJobRunning('db.vec-prune'),
    isCatalogSnapshotRunning = () => isJobRunning(CATALOG_SNAPSHOT_JOB_NAME),
    isDerivedRefreshRunning = () => isJobRunning('derived-refresh'),
    flushQueryLog: flushQueryLogFn = flushQueryLog,
    stopQueryLogFlusher: stopQueryLogFlusherFn = stopQueryLogFlusher,
    stopVecWorker: stopVecWorkerFn = stopVecWorker,
    closeDatabase = exit === process.exit ? () => { if (db?.open) db.close() } : null,
  } = {}
) {
  if (shutdownPromise) {
    return shutdownPromise
  }

  console.log(`[scheduler] ${signal} received, shutting down gracefully...`)
  resetDerivedRefresh()
  stopScheduler()
  stopStatsCaches()
  requestHealthAbort()
  requestQuarantineAbort()
  requestBazaarAbort()
  requestMppscanAbort()
  requestSatringAbort()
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

  const hasActiveJobs = () => (
    isHealthRunning() ||
    isQuarantineRunning() ||
    isGraphSyncRunning() ||
    isJanitorRunning() ||
    isCuratedClaimCheckRunning() ||
    isStatsRunning() ||
    checkBootTasksRunning() ||
    isVecPruneRunning() ||
    isCatalogSnapshotRunning() ||
    isDerivedRefreshRunning()
  )

  const waitForJobs = () => new Promise((resolve) => {
    if (!hasActiveJobs()) {
      resolve()
      return
    }
    console.log('[scheduler] Waiting for in-flight health/graph/janitor/curated/stats/boot jobs to finish...')
    pollTimer = setInterval(() => {
      if (exited) {
        clearInterval(pollTimer)
        pollTimer = null
        resolve()
        return
      }
      if (!hasActiveJobs()) {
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
        stopQueryLogFlusherFn()
      } catch (err) {
        console.error('[scheduler] Failed to stop query log flusher:', err?.message || err)
      }
      try {
        flushQueryLogFn()
      } catch (err) {
        console.error('[scheduler] Failed to flush query log:', err?.message || err)
      }
      try {
        await closeGraphStore()
      } catch (err) {
        console.error('[scheduler] Failed to close graph store:', err?.message || err)
      }
      if (typeof stopVecWorkerFn === 'function') {
        try {
          await stopVecWorkerFn()
        } catch (err) {
          console.error('[scheduler] Failed to stop vec worker:', err?.message || err)
        }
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
