// Bounded LRU KNN cache + slow-scan circuit breaker for sqlite-vec reads (#517, #555).
// Zero-dependency leaf module (mirrors src/queries/discovery-cache.js):
// - Zero background timers (lazy expiration on read)
// - WeakMap-scoped DB handle IDs so isolated DB handles never collide
// - Dynamic env-var parsing on every call (never frozen at import time)

export const DEFAULT_VEC_KNN_CACHE_TTL_MS = 900_000
export const DEFAULT_VEC_SCAN_BUDGET_MS = 500
export const DEFAULT_VEC_CIRCUIT_CONSECUTIVE_SLOW = 5
export const DEFAULT_VEC_CIRCUIT_TRIP_MS = 2_000
export const DEFAULT_VEC_CIRCUIT_COOLDOWN_MS = 300_000
export const MAX_VEC_KNN_CACHE_ENTRIES = 200
export const MAX_VEC_KNN_QUERY_LENGTH = 256
export const FIXED_VEC_KNN_K = 200

const knnCache = new Map() // key -> { entries: Array<[serviceId, cosine]>, rawRowCount: number, expiresAt: number }
const dbIds = new WeakMap()

let nextDbId = 0
let cacheHits = 0
let cacheMisses = 0

let openedAt = null
let cooldownUntil = null
let lastSlowMs = null
let trips = 0
let consecutiveSlow = 0
let halfOpenTrialToken = null
let nextTrialToken = 0

let _now = () => Date.now()

export function setVecClock(fn) {
  _now = typeof fn === 'function' ? fn : () => Date.now()
}

export function vecNow() {
  return _now()
}

function getDbId(db) {
  if (!db || (typeof db !== 'object' && typeof db !== 'function')) return 0
  let id = dbIds.get(db)
  if (id === undefined) {
    id = ++nextDbId
    dbIds.set(db, id)
  }
  return id
}

function parseNonNegativeInt(raw, fallback) {
  if (raw === undefined || raw === null || typeof raw === 'boolean') return fallback
  const trimmed = String(raw).trim()
  if (trimmed === '') return fallback
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed) || parsed < 0) return fallback
  return Math.trunc(parsed)
}

export function resolveVecKnnCacheTtlMs(env = process.env) {
  const raw = env === process.env ? process.env.VEC_KNN_CACHE_TTL_MS : env?.VEC_KNN_CACHE_TTL_MS
  return parseNonNegativeInt(raw, DEFAULT_VEC_KNN_CACHE_TTL_MS)
}

export function resolveVecScanBudgetMs(env = process.env) {
  const raw = env === process.env ? process.env.VEC_CIRCUIT_SLOW_MS : env?.VEC_CIRCUIT_SLOW_MS
  return parseNonNegativeInt(raw, DEFAULT_VEC_SCAN_BUDGET_MS)
}

export function resolveVecCircuitConsecutiveSlow(env = process.env) {
  const raw = env === process.env ? process.env.VEC_CIRCUIT_CONSECUTIVE_SLOW : env?.VEC_CIRCUIT_CONSECUTIVE_SLOW
  return parseNonNegativeInt(raw, DEFAULT_VEC_CIRCUIT_CONSECUTIVE_SLOW)
}

export function resolveVecCircuitTripMs(env = process.env) {
  const raw = env === process.env ? process.env.VEC_CIRCUIT_TRIP_MS : env?.VEC_CIRCUIT_TRIP_MS
  return parseNonNegativeInt(raw, DEFAULT_VEC_CIRCUIT_TRIP_MS)
}

export function resolveVecCircuitCooldownMs(env = process.env) {
  const raw = env === process.env ? process.env.VEC_CIRCUIT_COOLDOWN_MS : env?.VEC_CIRCUIT_COOLDOWN_MS
  return parseNonNegativeInt(raw, DEFAULT_VEC_CIRCUIT_COOLDOWN_MS)
}

function resolveVecCircuitConfig(env = process.env) {
  const tripMs = resolveVecCircuitTripMs(env)
  const cooldownMs = resolveVecCircuitCooldownMs(env)
  const budgetMs = resolveVecScanBudgetMs(env)
  const consecutiveThreshold = resolveVecCircuitConsecutiveSlow(env)
  const singleEnabled = cooldownMs > 0 && tripMs > 0
  const consecutiveEnabled = cooldownMs > 0 && consecutiveThreshold > 0 && budgetMs > 0
  const enabled = singleEnabled || consecutiveEnabled
  return {
    tripMs,
    cooldownMs,
    budgetMs,
    consecutiveThreshold,
    singleEnabled,
    consecutiveEnabled,
    enabled,
  }
}

export function normalizeVecKnnQueryKey(q) {
  if (typeof q !== 'string') return ''
  return q.normalize('NFC').trim().toLowerCase()
}

function buildKnnCacheKey(db, qNorm) {
  return JSON.stringify([getDbId(db), qNorm])
}

export function getVecKnnCache(db, q, optsOrK, maybeOpts) {
  const opts = (optsOrK && typeof optsOrK === 'object') ? optsOrK : (maybeOpts || {})
  const { env = process.env, countMiss = true } = opts
  const ttlMs = resolveVecKnnCacheTtlMs(env)
  const qNorm = normalizeVecKnnQueryKey(q)
  if (ttlMs <= 0 || qNorm.length === 0 || qNorm.length > MAX_VEC_KNN_QUERY_LENGTH) {
    return null
  }

  const key = buildKnnCacheKey(db, qNorm)
  const entry = knnCache.get(key)
  if (entry !== undefined) {
    if (_now() < entry.expiresAt) {
      // Refresh LRU recency
      knnCache.delete(key)
      knnCache.set(key, entry)
      cacheHits += 1
      return {
        entries: entry.entries.slice(),
        semanticScores: new Map(entry.entries),
        rawRowCount: entry.rawRowCount,
      }
    }
    knnCache.delete(key)
  }

  if (countMiss !== false) {
    cacheMisses += 1
  }
  return null
}

export function setVecKnnCache(db, q, semanticScores, rawRowCount, { now, env = process.env } = {}) {
  const ttlMs = resolveVecKnnCacheTtlMs(env)
  const qNorm = normalizeVecKnnQueryKey(q)
  if (ttlMs <= 0 || qNorm.length === 0 || qNorm.length > MAX_VEC_KNN_QUERY_LENGTH) {
    return
  }

  const key = buildKnnCacheKey(db, qNorm)
  const entries = Array.isArray(semanticScores)
    ? semanticScores.slice()
    : Array.from(semanticScores.entries())

  if (knnCache.has(key)) {
    knnCache.delete(key)
  } else {
    while (knnCache.size >= MAX_VEC_KNN_CACHE_ENTRIES) {
      const oldestKey = knnCache.keys().next().value
      if (oldestKey === undefined) break
      knnCache.delete(oldestKey)
    }
  }

  const ts = typeof now === 'number' && Number.isFinite(now) ? now : _now()
  knnCache.set(key, {
    entries,
    rawRowCount,
    expiresAt: ts + ttlMs,
  })
}

export function getVecKnnCacheStats() {
  const now = _now()
  for (const [key, entry] of knnCache.entries()) {
    if (now >= entry.expiresAt) {
      knnCache.delete(key)
    }
  }
  return {
    size: knnCache.size,
    hits: cacheHits,
    misses: cacheMisses,
  }
}

export function resetVecKnnCache() {
  knnCache.clear()
  cacheHits = 0
  cacheMisses = 0
}

export function isVecCircuitOpen(env = process.env) {
  const { enabled } = resolveVecCircuitConfig(env)
  if (!enabled) return false
  if (cooldownUntil === null) return false
  return _now() < cooldownUntil
}

export function tryAcquireVecCircuitTrial(env = process.env) {
  const { enabled } = resolveVecCircuitConfig(env)
  if (!enabled || cooldownUntil === null) {
    return { allowed: true, isTrial: false, trialToken: null }
  }
  if (_now() < cooldownUntil) {
    return { allowed: false, isTrial: false, trialToken: null }
  }
  if (halfOpenTrialToken !== null) {
    return { allowed: false, isTrial: false, trialToken: null }
  }
  const trialToken = ++nextTrialToken
  halfOpenTrialToken = trialToken
  return { allowed: true, isTrial: true, trialToken }
}

export function releaseVecCircuitTrial(trialToken, completedVecScan = false) {
  if (trialToken === null || trialToken === undefined) return false
  if (halfOpenTrialToken !== trialToken) return false
  halfOpenTrialToken = null
  if (completedVecScan === true && cooldownUntil !== null && _now() >= cooldownUntil) {
    cooldownUntil = null
  }
  return true
}

export function recordVecScanTiming(startedAt, finishedAt, env = process.env) {
  const elapsedMs = Math.max(0, finishedAt - startedAt)
  const {
    tripMs,
    cooldownMs,
    budgetMs,
    consecutiveThreshold,
    singleEnabled,
    consecutiveEnabled,
  } = resolveVecCircuitConfig(env)

  if (singleEnabled && elapsedMs > tripMs) {
    consecutiveSlow = 0
    openedAt = finishedAt
    cooldownUntil = finishedAt + cooldownMs
    lastSlowMs = Math.trunc(elapsedMs)
    trips += 1
    return {
      tripped: true,
      tripReason: 'single-scan',
      elapsedMs,
      tripMs,
      budgetMs,
      consecutiveCount: 0,
      consecutiveThreshold,
      cooldownMs,
      cooldownUntil,
    }
  }

  if (consecutiveEnabled) {
    if (elapsedMs > budgetMs) {
      consecutiveSlow += 1
      if (consecutiveSlow >= consecutiveThreshold) {
        const consecutiveCount = consecutiveSlow
        consecutiveSlow = 0
        openedAt = finishedAt
        cooldownUntil = finishedAt + cooldownMs
        lastSlowMs = Math.trunc(elapsedMs)
        trips += 1
        return {
          tripped: true,
          tripReason: 'consecutive-slow',
          elapsedMs,
          tripMs,
          budgetMs,
          consecutiveCount,
          consecutiveThreshold,
          cooldownMs,
          cooldownUntil,
        }
      }
    } else {
      consecutiveSlow = 0
    }
  } else {
    consecutiveSlow = 0
  }

  return {
    tripped: false,
    tripReason: null,
    elapsedMs,
    tripMs,
    budgetMs,
    consecutiveCount: consecutiveSlow,
    consecutiveThreshold,
    cooldownMs,
    cooldownUntil: null,
  }
}

export function getVecCircuitState(env = process.env) {
  const { tripMs, cooldownMs, enabled } = resolveVecCircuitConfig(env)
  const isOpen = enabled && cooldownUntil !== null && _now() < cooldownUntil

  return {
    state: isOpen ? 'open' : 'closed',
    opened_at: openedAt !== null ? new Date(openedAt).toISOString() : null,
    cooldown_until: cooldownUntil !== null ? new Date(cooldownUntil).toISOString() : null,
    last_slow_ms: lastSlowMs,
    trips,
    trip_ms: tripMs,
    cooldown_ms: cooldownMs,
  }
}

export function resetVecCircuitState() {
  openedAt = null
  cooldownUntil = null
  lastSlowMs = null
  trips = 0
  consecutiveSlow = 0
  halfOpenTrialToken = null
}
