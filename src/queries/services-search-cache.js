// Bounded 30s LRU + single-flight HTTP-layer response cache for GET /api/v1/services?q= (#555).
// Zero-dependency leaf module (mirrors src/queries/discovery-cache.js):
// - Zero background timers (lazy expiration on read)
// - WeakMap-scoped DB handle IDs so isolated DB handles never collide
// - Dynamic env-var parsing on every call (never frozen at import time)

export const DEFAULT_SERVICES_SEARCH_CACHE_TTL_MS = 30_000
export const MAX_SERVICES_SEARCH_CACHE_ENTRIES = 300
export const MAX_SERVICES_BROWSE_CACHE_ENTRIES = 100
export const MAX_SERVICES_SEARCH_CACHE_QUERY_LENGTH = 256
export const MAX_SERVICES_SEARCH_CACHE_KEY_LENGTH = 2048

const partitions = {
  search: {
    entries: new Map(),
    inFlight: new Map(),
    maxEntries: MAX_SERVICES_SEARCH_CACHE_ENTRIES,
  },
  browse: {
    entries: new Map(),
    inFlight: new Map(),
    maxEntries: MAX_SERVICES_BROWSE_CACHE_ENTRIES,
  },
}
const dbIds = new WeakMap()

let nextDbId = 0
let generation = 0

function getDbId(db) {
  if (!db || (typeof db !== 'object' && typeof db !== 'function')) return 0
  let id = dbIds.get(db)
  if (id === undefined) {
    id = ++nextDbId
    dbIds.set(db, id)
  }
  return id
}

export function resolveServicesSearchCacheTtlMs(env = process.env) {
  const raw = env === process.env
    ? process.env.SERVICES_SEARCH_CACHE_TTL_MS
    : env?.SERVICES_SEARCH_CACHE_TTL_MS
  if (raw === undefined || raw === null || typeof raw === 'boolean') {
    return DEFAULT_SERVICES_SEARCH_CACHE_TTL_MS
  }
  const trimmed = String(raw).trim()
  if (trimmed === '') return DEFAULT_SERVICES_SEARCH_CACHE_TTL_MS
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_SERVICES_SEARCH_CACHE_TTL_MS
  return Math.trunc(parsed)
}

export function buildServicesSearchCacheKey({
  db,
  q,
  filters,
  limit,
  offset,
  graphSearchEnabled,
  hasOpenAiKey,
}) {
  const dbId = getDbId(db)
  const qNfc = typeof q === 'string' ? q.normalize('NFC') : ''
  const sortedFilters = []
  if (filters && typeof filters === 'object') {
    for (const key of Object.keys(filters).sort()) {
      if (key === 'q' || key === 'cursor' || key === 'limit' || key === 'offset' || key.startsWith('_')) {
        continue
      }
      const val = filters[key]
      if (val !== undefined) {
        sortedFilters.push([key, val])
      }
    }
  }
  return JSON.stringify([
    dbId,
    qNfc,
    sortedFilters,
    limit,
    offset,
    Boolean(graphSearchEnabled),
    Boolean(hasOpenAiKey),
  ])
}

export function resetServicesSearchCache() {
  generation += 1
  for (const bucket of Object.values(partitions)) {
    bucket.entries.clear()
    bucket.inFlight.clear()
  }
}

export async function getOrComputeServicesSearchCache({
  key,
  ttlMs,
  shouldSkip = false,
  partition = 'search',
  compute,
  isCacheable,
}) {
  if (
    !Number.isFinite(ttlMs) ||
    ttlMs <= 0 ||
    shouldSkip ||
    typeof key !== 'string' ||
    key.length > MAX_SERVICES_SEARCH_CACHE_KEY_LENGTH
  ) {
    return compute()
  }

  const bucket = partition === 'browse' ? partitions.browse : partitions.search
  const { entries, inFlight, maxEntries } = bucket

  const now = Date.now()
  const cached = entries.get(key)
  if (cached !== undefined) {
    if (now < cached.expiresAt) {
      entries.delete(key)
      entries.set(key, cached)
      return structuredClone(cached.value)
    }
    entries.delete(key)
  }

  const pending = inFlight.get(key)
  if (pending !== undefined) {
    const shared = await pending
    return structuredClone(shared)
  }

  const capturedGeneration = generation
  const promise = Promise.resolve()
    .then(() => compute())
    .then((value) => {
      const cacheable = typeof isCacheable === 'function' ? isCacheable(value) : true
      if (cacheable && capturedGeneration === generation) {
        const storedValue = structuredClone(value)
        if (entries.has(key)) {
          entries.delete(key)
        } else {
          while (entries.size >= maxEntries) {
            const oldestKey = entries.keys().next().value
            if (oldestKey === undefined) break
            entries.delete(oldestKey)
          }
        }
        entries.set(key, {
          value: storedValue,
          expiresAt: Date.now() + ttlMs,
        })
      }
      return value
    })
    .finally(() => {
      if (inFlight.get(key) === promise) {
        inFlight.delete(key)
      }
    })

  inFlight.set(key, promise)
  const result = await promise
  return structuredClone(result)
}
