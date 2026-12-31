import db from '../db.js'

export const BACKOFF_HOURS = [1, 2, 4, 12, 24]
const BACKOFF_MS = BACKOFF_HOURS.map(h => h * 3_600_000)

/**
 * Opt-out helper for pollers enabled by default (MPPSCAN_ENABLED, L402DIRECTORY_ENABLED).
 * Returns true strictly when explicitly set to 'false' (case-insensitive, trimmed).
 */
export function isEnvDisabled(val) {
  return String(val ?? '').trim().toLowerCase() === 'false'
}

const stmtCache = new WeakMap()

function getStmts(database) {
  let cached = stmtCache.get(database)
  if (!cached) {
    cached = {
      selectBackoff: database.prepare(
        'SELECT backoff_until FROM aggregator_health WHERE source = ?'
      ),
      selectFailures: database.prepare(
        'SELECT consecutive_failures FROM aggregator_health WHERE source = ?'
      ),
      upsertSuccess: database.prepare(`
        INSERT INTO aggregator_health (
          source, last_run_at, last_success_at, last_error, last_http_status,
          consecutive_failures, backoff_until, last_api_count, last_db_count, last_drift_pct, updated_at
        ) VALUES (
          @source, @nowIso, @nowIso, NULL, NULL,
          0, NULL, @apiCount, @dbCount, @driftPct, @nowIso
        )
        ON CONFLICT(source) DO UPDATE SET
          last_run_at = excluded.last_run_at,
          last_success_at = excluded.last_success_at,
          last_error = NULL,
          last_http_status = NULL,
          consecutive_failures = 0,
          backoff_until = NULL,
          last_api_count = excluded.last_api_count,
          last_db_count = excluded.last_db_count,
          last_drift_pct = excluded.last_drift_pct,
          updated_at = excluded.updated_at
      `),
      upsertFailure: database.prepare(`
        INSERT INTO aggregator_health (
          source, last_run_at, last_success_at, last_error, last_http_status,
          consecutive_failures, backoff_until, last_api_count, last_db_count, last_drift_pct, updated_at
        ) VALUES (
          @source, @nowIso, NULL, @lastError, @lastHttpStatus,
          @consecutiveFailures, @backoffUntil, NULL, NULL, NULL, @nowIso
        )
        ON CONFLICT(source) DO UPDATE SET
          last_run_at = excluded.last_run_at,
          last_error = excluded.last_error,
          last_http_status = excluded.last_http_status,
          consecutive_failures = excluded.consecutive_failures,
          backoff_until = excluded.backoff_until,
          updated_at = excluded.updated_at
      `),
      listAll: database.prepare(`
        SELECT source, last_run_at, last_success_at, last_error, last_http_status,
               consecutive_failures, backoff_until, last_api_count, last_db_count,
               last_drift_pct, updated_at
        FROM aggregator_health
        ORDER BY source ASC
        LIMIT 50
      `),
    }
    stmtCache.set(database, cached)
  }
  return cached
}

function toEpochMs(now) {
  if (now instanceof Date) return now.getTime()
  if (typeof now === 'number' && Number.isFinite(now)) return now
  return Date.now()
}

/**
 * Sanitize error messages before persisting to aggregator_health.last_error.
 * Strips URL userinfo & query strings, redacts credentials, collapses control
 * characters/whitespace, and truncates to <= maxLen characters.
 */
export function sanitizeAggregatorError(input, maxLen = 300) {
  if (input == null) return null

  let text
  if (input instanceof Error || (typeof input === 'object' && typeof input.message === 'string')) {
    text = input.message
  } else {
    text = String(input)
  }

  if (!text) return null

  // Redact URL userinfo (scheme://user:pass@ -> scheme://[REDACTED]@)
  text = text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^@\s/]+)@/gi, '$1[REDACTED]@')
  // Strip URL query strings (?...)
  text = text.replace(/\b([a-z][a-z0-9+.-]*:\/\/[^\s?#]+)\?[^\s#]*/gi, '$1')
  // Redact Bearer / Basic authorization headers
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
  // Redact key=value / key: value credential patterns
  text = text.replace(
    /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password)\s*([:=])\s*(['"]?)[^\s'",;)}\]]+\3/gi,
    '$1$2[REDACTED]',
  )
  // Collapse ASCII control characters / newlines and repeated whitespace
  text = text.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()

  if (!text) return null
  if (text.length <= maxLen) return text
  if (maxLen <= 3) return text.slice(0, maxLen)
  return text.slice(0, maxLen - 3) + '...'
}

/**
 * Return true iff `source` is currently in backoff window (with optional boundary graceMs).
 * Fails open (false) on any SQLite error.
 */
export function shouldSkipAggregator(source, database = db, now = Date.now(), { graceMs = 0 } = {}) {
  try {
    const row = getStmts(database).selectBackoff.get(source)
    if (!row || !row.backoff_until) return false
    const untilMs = Date.parse(row.backoff_until)
    const nowMs = toEpochMs(now)
    return Number.isFinite(untilMs) && (untilMs - nowMs) > graceMs
  } catch (err) {
    console.warn(`[watchdog] shouldSkipAggregator failed for ${source}: ${err.message}`)
    return false
  }
}

/**
 * Record a successful aggregator run, resetting failure count and clearing backoff.
 * Never throws on SQLite errors.
 */
export function recordAggregatorSuccess(
  source,
  { apiCount = null, dbCount = null, driftPct = null } = {},
  database = db,
  now = Date.now(),
) {
  try {
    const nowIso = new Date(toEpochMs(now)).toISOString()
    getStmts(database).upsertSuccess.run({
      source,
      nowIso,
      apiCount: apiCount ?? null,
      dbCount: dbCount ?? null,
      driftPct: driftPct ?? null,
    })
  } catch (err) {
    console.warn(`[watchdog] recordAggregatorSuccess failed for ${source}: ${err.message}`)
  }
}

/**
 * Record an aggregator failure, incrementing consecutive_failures and setting exponential backoff.
 * Preserves last_success_at and prior count/drift telemetry. Never throws on SQLite errors.
 */
export function recordAggregatorFailure(
  source,
  { httpStatus = null, error = null } = {},
  database = db,
  now = Date.now(),
) {
  try {
    const stmts = getStmts(database)
    const nowMs = toEpochMs(now)
    const nowIso = new Date(nowMs).toISOString()
    const existing = stmts.selectFailures.get(source)
    const nextFailures = (existing?.consecutive_failures || 0) + 1
    const backoffMs = BACKOFF_MS[Math.min(nextFailures - 1, BACKOFF_MS.length - 1)]
    const backoffUntil = new Date(nowMs + backoffMs).toISOString()

    stmts.upsertFailure.run({
      source,
      nowIso,
      lastError: sanitizeAggregatorError(error),
      lastHttpStatus: Number.isInteger(httpStatus) ? httpStatus : null,
      consecutiveFailures: nextFailures,
      backoffUntil,
    })
  } catch (err) {
    console.warn(`[watchdog] recordAggregatorFailure failed for ${source}: ${err.message}`)
  }
}

/**
 * Return structured health summary for all tracked aggregators (capped at 50 rows).
 * Degrades cleanly on SQLite errors without throwing.
 */
export function getAggregatorsHealth(database = db, { now = Date.now(), env = process.env } = {}) {
  try {
    const nowMs = toEpochMs(now)
    const rows = getStmts(database).listAll.all()
    let ok = 0
    let failing = 0
    let backedOff = 0

    const sources = rows.map((row) => {
      const isDisabled =
        (row.source === 'satring' && env?.SATRING_ENABLED !== 'true') ||
        (row.source === 'curated_top10' && env?.CURATED_CLAIM_CHECK_ENABLED !== 'true') ||
        (row.source === 'mppscan' && isEnvDisabled(env?.MPPSCAN_ENABLED)) ||
        (row.source === 'l402directory' && isEnvDisabled(env?.L402DIRECTORY_ENABLED))
      const untilMs = row.backoff_until ? Date.parse(row.backoff_until) : NaN
      const inBackoff = isDisabled ? false : (Number.isFinite(untilMs) && untilMs > nowMs)

      let status
      if (isDisabled) {
        status = 'disabled'
      } else if (inBackoff) {
        status = 'backed_off'
      } else if ((row.consecutive_failures || 0) > 0) {
        status = 'failing'
      } else if (row.last_success_at) {
        status = 'ok'
      } else {
        status = 'unknown'
      }

      if (status === 'ok') ok++
      if (status === 'failing' || status === 'backed_off') failing++
      if (inBackoff) backedOff++

      return {
        source: row.source,
        status,
        last_run_at: row.last_run_at ?? null,
        last_success_at: row.last_success_at ?? null,
        last_error: row.last_error ?? null,
        last_http_status: row.last_http_status ?? null,
        consecutive_failures: row.consecutive_failures ?? 0,
        backoff_until: row.backoff_until ?? null,
        in_backoff: inBackoff,
        last_api_count: row.last_api_count ?? null,
        last_db_count: row.last_db_count ?? null,
        last_drift_pct: row.last_drift_pct ?? null,
        updated_at: row.updated_at ?? null,
      }
    })

    return {
      total: sources.length,
      ok,
      failing,
      backed_off: backedOff,
      sources,
      error: null,
    }
  } catch (err) {
    console.warn(`[watchdog] getAggregatorsHealth failed: ${err.message}`)
    return {
      total: 0,
      ok: 0,
      failing: 0,
      backed_off: 0,
      sources: [],
      error: sanitizeAggregatorError(err),
    }
  }
}
