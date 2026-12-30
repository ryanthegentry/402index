// Bounded LRU KNN cache + slow-scan circuit breaker for sqlite-vec reads (#517).
// Zero-dependency leaf module (mirrors src/queries/discovery-cache.js):
// - Zero background timers (lazy expiration on read)
// - WeakMap-scoped DB handle IDs so isolated DB handles never collide
// - Dynamic env-var parsing on every call (never frozen at import time)

export const DEFAULT_VEC_KNN_CACHE_TTL_MS = 60_000
export const DEFAULT_VEC_CIRCUIT_TRIP_MS = 2_000
export const DEFAULT_VEC_CIRCUIT_COOLDOWN_MS = 60_000
export const MAX_VEC_KNN_CACHE_ENTRIES = 200
export const MAX_VEC_KNN_QUERY_LENGTH = 256

const knnCache = new Map() // key -> { entries: Array<[serviceId, cosine]>, rawRowCount: number, expiresAt: number }
const dbIds = new WeakMap()

let nextDbId = 0
let cacheHits = 0
let cacheMisses = 0

let openedAt = null
let cooldownUntil = null
let lastSlowMs = null
let trips = 0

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

export function resolveVecCircuitTripMs(env = process.env) {
  const raw = env === process.env ? process.env.VEC_CIRCUIT_TRIP_MS : env?.VEC_CIRCUIT_TRIP_MS
  return parseNonNegativeInt(raw, DEFAULT_VEC_CIRCUIT_TRIP_MS)
}

export function resolveVecCircuitCooldownMs(env = process.env) {
  const raw = env === process.env ? process.env.VEC_CIRCUIT_COOLDOWN_MS : env?.VEC_CIRCUIT_COOLDOWN_MS
  return parseNonNegativeInt(raw, DEFAULT_VEC_CIRCUIT_COOLDOWN_MS)
}

function buildKnnCacheKey(db, qNormalized, k) {
  return JSON.stringify([getDbId(db), qNormalized, k])
}

export function getVecKnnCache(db, qNormalized, k, env = process.env) {
  const ttlMs = resolveVecKnnCacheTtlMs(env)
  if (ttlMs <= 0 || typeof qNormalized !== 'string' || qNormalized.length > MAX_VEC_KNN_QUERY_LENGTH) {
    return null
  }

  const key = buildKnnCacheKey(db, qNormalized, k)
  const entry = knnCache.get(key)
  if (entry !== undefined) {
    if (_now() < entry.expiresAt) {
      // Refresh LRU recency
      knnCache.delete(key)
      knnCache.set(key, entry)
      cacheHits += 1
      return {
        semanticScores: new Map(entry.entries),
        rawRowCount: entry.rawRowCount,
      }
    }
    knnCache.delete(key)
  }

  cacheMisses += 1
  return null
}

export function setVecKnnCache(db, qNormalized, k, semanticScores, rawRowCount, { now, env = process.env } = {}) {
  const ttlMs = resolveVecKnnCacheTtlMs(env)
  if (ttlMs <= 0 || typeof qNormalized !== 'string' || qNormalized.length > MAX_VEC_KNN_QUERY_LENGTH) {
    return
  }

  const key = buildKnnCacheKey(db, qNormalized, k)
  const entries = Array.from(semanticScores.entries())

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
  const tripMs = resolveVecCircuitTripMs(env)
  const cooldownMs = resolveVecCircuitCooldownMs(env)
  if (tripMs <= 0 || cooldownMs <= 0) return false
  if (cooldownUntil === null) return false
  return _now() < cooldownUntil
}

export function recordVecScanTiming(startedAt, finishedAt, env = process.env) {
  const elapsedMs = Math.max(0, finishedAt - startedAt)
  const tripMs = resolveVecCircuitTripMs(env)
  const cooldownMs = resolveVecCircuitCooldownMs(env)

  if (tripMs > 0 && cooldownMs > 0 && elapsedMs > tripMs) {
    openedAt = finishedAt
    cooldownUntil = finishedAt + cooldownMs
    lastSlowMs = Math.trunc(elapsedMs)
    trips += 1
    return { tripped: true, elapsedMs, tripMs, cooldownMs, cooldownUntil }
  }

  return { tripped: false, elapsedMs, tripMs, cooldownMs, cooldownUntil: null }
}

export function getVecCircuitState(env = process.env) {
  const tripMs = resolveVecCircuitTripMs(env)
  const cooldownMs = resolveVecCircuitCooldownMs(env)
  const isOpen = tripMs > 0 && cooldownMs > 0 && cooldownUntil !== null && _now() < cooldownUntil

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
}
