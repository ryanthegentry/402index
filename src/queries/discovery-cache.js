// Bounded 30s LRU cache with single-flight coalescing for graph discovery routes (#516).
// Zero-dependency leaf module so graph-search.js, graph/sync.js, and route handlers
// can share clearDiscoveryCache() without circular imports.

export const DEFAULT_DISCOVERY_CACHE_TTL_MS = 30_000
export const MAX_DISCOVERY_CACHE_ENTRIES = 500
export const MAX_DISCOVERY_CACHE_QUERY_LENGTH = 256

const entries = new Map()
const inFlight = new Map()
const dbIds = new WeakMap()
const storeIds = new WeakMap()

let nextObjectId = 0
let generation = 0

function getObjectId(weakMap, obj) {
  if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) return 0
  let id = weakMap.get(obj)
  if (id === undefined) {
    id = ++nextObjectId
    weakMap.set(obj, id)
  }
  return id
}

export function resolveDiscoveryCacheTtlMs(env) {
  const raw = env?.DISCOVERY_CACHE_TTL_MS ?? process.env.DISCOVERY_CACHE_TTL_MS
  if (raw === undefined || raw === null) return DEFAULT_DISCOVERY_CACHE_TTL_MS
  const trimmed = String(raw).trim()
  if (trimmed === '') return DEFAULT_DISCOVERY_CACHE_TTL_MS
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_DISCOVERY_CACHE_TTL_MS
  return Math.trunc(parsed)
}

export function buildDiscoveryCacheKey({ endpoint, db, store, degradedReason, params }) {
  const dbId = getObjectId(dbIds, db)
  const backendKey = store
    ? ['graph', getObjectId(storeIds, store)]
    : ['sqlite-fallback', degradedReason ?? null]
  return JSON.stringify([endpoint, dbId, backendKey, params])
}

export function getDiscoveryCacheGeneration() {
  return generation
}

export function clearDiscoveryCache() {
  generation += 1
  entries.clear()
  inFlight.clear()
}

export async function getOrComputeDiscoveryCache({
  key,
  ttlMs,
  shouldSkip = false,
  compute,
  isCacheable,
}) {
  if (ttlMs <= 0 || shouldSkip) {
    return compute()
  }

  const now = Date.now()
  const cached = entries.get(key)
  if (cached !== undefined) {
    if (now < cached.expiresAt) {
      // Refresh LRU recency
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
        } else if (entries.size >= MAX_DISCOVERY_CACHE_ENTRIES) {
          const oldestKey = entries.keys().next().value
          if (oldestKey !== undefined) entries.delete(oldestKey)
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
