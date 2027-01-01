// Synchronous bounded 60s LRU per-filter COUNT(*) cache for service listing pagination (#581).
// Zero-dependency leaf module:
// - Strictly synchronous (no Promise / async / inFlight map)
// - Zero background timers (lazy expiration on read)
// - WeakMap-scoped DB handle IDs so isolated DB handles never collide
// - Dynamic env-var parsing on every call (never frozen at import time)

export const DEFAULT_SERVICES_COUNT_CACHE_TTL_MS = 60_000
export const MAX_SERVICES_COUNT_CACHE_ENTRIES = 500
export const MAX_SERVICES_COUNT_CACHE_QUERY_LENGTH = 258
export const MAX_SERVICES_COUNT_CACHE_KEY_LENGTH = 4096

const entries = new Map()
const dbIds = new WeakMap()

let nextDbId = 0

function getDbId(db) {
  if (!db || (typeof db !== 'object' && typeof db !== 'function')) return 0
  let id = dbIds.get(db)
  if (id === undefined) {
    id = ++nextDbId
    dbIds.set(db, id)
  }
  return id
}

export function resolveServicesCountCacheTtlMs(env = process.env) {
  const raw = env === process.env
    ? process.env.SERVICES_COUNT_CACHE_TTL_MS
    : env?.SERVICES_COUNT_CACHE_TTL_MS
  if (raw === undefined || raw === null || typeof raw === 'boolean') {
    return DEFAULT_SERVICES_COUNT_CACHE_TTL_MS
  }
  const trimmed = String(raw).trim()
  if (trimmed === '') return DEFAULT_SERVICES_COUNT_CACHE_TTL_MS
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_SERVICES_COUNT_CACHE_TTL_MS
  return Math.trunc(parsed)
}

export function resetServicesCountCache() {
  entries.clear()
}

export function getOrComputeServicesCount({ db, countJoin, where, params, compute, ttlMs }) {
  const effectiveTtlMs = ttlMs !== undefined ? ttlMs : resolveServicesCountCacheTtlMs()
  if (
    !Number.isFinite(effectiveTtlMs) ||
    effectiveTtlMs <= 0 ||
    (typeof params?.q === 'string' && params.q.length > MAX_SERVICES_COUNT_CACHE_QUERY_LENGTH)
  ) {
    return compute()
  }

  const dbId = getDbId(db)
  const sortedParams = {}
  if (params && typeof params === 'object') {
    for (const k of Object.keys(params).sort()) {
      const val = params[k]
      if (val !== undefined) {
        sortedParams[k] = val
      }
    }
  }

  const key = JSON.stringify([dbId, countJoin ?? '', where ?? '', sortedParams])
  if (key.length > MAX_SERVICES_COUNT_CACHE_KEY_LENGTH) {
    return compute()
  }

  const now = Date.now()
  const cached = entries.get(key)
  if (cached !== undefined) {
    if (now < cached.expiresAt) {
      entries.delete(key)
      entries.set(key, cached)
      return cached.value
    }
    entries.delete(key)
  }

  const value = compute()
  if (Number.isInteger(value) && value >= 0) {
    if (entries.has(key)) {
      entries.delete(key)
    } else {
      while (entries.size >= MAX_SERVICES_COUNT_CACHE_ENTRIES) {
        const oldestKey = entries.keys().next().value
        if (oldestKey === undefined) break
        entries.delete(oldestKey)
      }
    }
    entries.set(key, {
      value,
      expiresAt: Date.now() + effectiveTtlMs,
    })
  }

  return value
}
