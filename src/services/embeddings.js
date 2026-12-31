import db, { syncVecEmbedding } from '../db.js'

export const OPENAI_EMBEDDINGS_URL = 'https://api.openai.com/v1/embeddings'
const MODEL = 'text-embedding-3-small'
const DIMENSIONS = 1536
const TIMEOUT_MS = 10000
const MAX_CONCURRENT = 20
const MAX_PENDING = 500

if (!process.env.OPENAI_API_KEY) {
  console.log('[embeddings] disabled — OPENAI_API_KEY not set')
} else {
  console.log('[embeddings] enabled')
}

// ─── Semaphore ────────────────────────────────────────────────────────────────
let inflight = 0
const pending = []

function acquireSlot() {
  if (inflight < MAX_CONCURRENT) {
    inflight++
    return Promise.resolve()
  }
  if (pending.length >= MAX_PENDING) {
    return null // signal: drop this request
  }
  return new Promise(resolve => pending.push(resolve))
}

function releaseSlot() {
  if (pending.length > 0) {
    const next = pending.shift()
    next() // transfer slot to next waiter
  } else {
    inflight--
  }
}

// ─── Prepared statements ──────────────────────────────────────────────────────
const getService = db.prepare('SELECT id, name, description, category, status, provider_deleted FROM services WHERE id = ?')

/**
 * Only publicly active, non-deleted services belong in vec_service_embeddings.
 * Matches ACTIVE visibility semantics (status = 'active' OR status IS NULL, provider_deleted != 1).
 */
export function isEmbeddingEligible(service) {
  return Boolean(service && (service.status === 'active' || service.status === null) && service.provider_deleted !== 1)
}

// ─── Composition helper ──────────────────────────────────────────────────────

/**
 * Compose the embedding input text from a service row.
 * Shared between generateEmbedding() and the backfill script.
 */
export function composeEmbeddingInput(service) {
  return `${service.name}\n${service.description ?? ''}\n${service.category ?? ''}`
}

// ─── Core functions ───────────────────────────────────────────────────────────

/**
 * Call OpenAI embeddings API via raw fetch.
 * Returns Float32Array(1536) on success, null on any failure.
 */
async function callOpenAI(text, { signal } = {}) {
  const apiKey = process.env.OPENAI_API_KEY
  if (!apiKey) return null

  const controller = new AbortController()
  const onCallerAbort = () => controller.abort()
  if (signal) {
    if (signal.aborted) {
      controller.abort()
    } else {
      signal.addEventListener('abort', onCallerAbort, { once: true })
    }
  }
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS)

  try {
    const res = await fetch(OPENAI_EMBEDDINGS_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ model: MODEL, input: text }),
      signal: controller.signal,
    })

    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      console.warn(`[embeddings] OpenAI ${res.status}: ${body?.error?.message || 'unknown error'}`)
      return null
    }

    const body = await res.json()
    const values = body.data?.[0]?.embedding
    if (!values || values.length !== DIMENSIONS) {
      console.warn('[embeddings] unexpected response shape from OpenAI')
      return null
    }

    return new Float32Array(values)
  } catch (err) {
    // Caller-driven aborts (e.g. embedQueryForRead's short read budget) are handled
    // by the caller as degradedReason='embed-timeout' — don't log a noisy fetch error.
    if (!signal?.aborted) {
      console.warn(`[embeddings] fetch error: ${err.message}`)
    }
    return null
  } finally {
    clearTimeout(timeout)
    if (signal) signal.removeEventListener('abort', onCallerAbort)
  }
}

/**
 * Generate and store embedding for a service.
 * Never throws. No-op if embeddings disabled, service not found, or service is not active/eligible.
 */
export async function generateEmbedding(serviceId) {
  if (!process.env.OPENAI_API_KEY) return

  let preCheck
  try {
    preCheck = getService.get(serviceId)
  } catch (err) {
    console.warn(`[embeddings] generateEmbedding error for ${serviceId}: ${err.message}`)
    return
  }
  if (!preCheck) {
    console.warn(`[embeddings] service not found: ${serviceId}`)
    return
  }
  if (!isEmbeddingEligible(preCheck)) return

  const slot = acquireSlot()
  if (slot === null) {
    console.log(`[embeddings] queue full (${MAX_PENDING}), dropping serviceId=${serviceId}`)
    return
  }
  await slot

  try {
    const service = getService.get(serviceId)
    if (!isEmbeddingEligible(service)) return

    const inputText = composeEmbeddingInput(service)
    const embedding = await callOpenAI(inputText)
    if (!embedding) return

    // Re-check eligibility post-await (TOCTOU guard) so rows rejected/soft-deleted mid-flight
    // are never written to vec_service_embeddings.
    const current = getService.get(serviceId)
    if (!isEmbeddingEligible(current)) return

    // The vec index is the only vector store. service_embeddings used to hold a float32
    // copy of every vector that nothing in production read (1.7 GB of a 3.9 GB file by
    // 2026-10-27); it is no longer written. This explicit call is still the only write
    // path, which is what replaced the sync triggers that corrupted the FTS5 shadow
    // tables on 2026-04-15.
    syncVecEmbedding(serviceId, Buffer.from(embedding.buffer))
  } catch (err) {
    console.warn(`[embeddings] generateEmbedding error for ${serviceId}: ${err.message}`)
  } finally {
    releaseSlot()
  }
}

/**
 * Embed an arbitrary query string. Returns Float32Array(1536) or null.
 * Never throws.
 */
export async function embedQuery(text) {
  if (!process.env.OPENAI_API_KEY) return null

  try {
    return await callOpenAI(text)
  } catch (err) {
    console.warn(`[embeddings] embedQuery error: ${err.message}`)
    return null
  }
}

// ─── Circuit Breaker ─────────────────────────────────────────────────────────
let consecutiveFailures = 0
let circuitOpenedAt = null
let halfOpenTrialInFlight = false
const CIRCUIT_OPEN_THRESHOLD = 10
const CIRCUIT_OPEN_DURATION_MS = 60_000

// Injectable clock for deterministic testing
let _now = () => Date.now()

function recordSuccess() {
  consecutiveFailures = 0
  circuitOpenedAt = null // close circuit if half-open
}

function recordFailure() {
  consecutiveFailures++
  if (consecutiveFailures >= CIRCUIT_OPEN_THRESHOLD) {
    circuitOpenedAt = _now()
    if (consecutiveFailures === CIRCUIT_OPEN_THRESHOLD) {
      console.warn(`[embeddings] circuit OPEN after ${consecutiveFailures} consecutive failures`)
    }
  }
}

/**
 * Get current circuit state. Exposed for /api/v1/health and tests.
 */
export function getCircuitState() {
  const now = _now()
  let circuit = 'closed'
  if (circuitOpenedAt !== null) {
    circuit = (now - circuitOpenedAt < CIRCUIT_OPEN_DURATION_MS) ? 'open' : 'half-open'
  }
  return {
    circuit,
    failures: consecutiveFailures,
    openedAt: circuitOpenedAt,
    halfOpenTrialInFlight: halfOpenTrialInFlight === true,
  }
}

/**
 * Reset circuit state. For testing only.
 * Accepts { advanceMs } to simulate time passage without actually waiting.
 */
export function resetCircuit(opts = {}) {
  if (process.env.NODE_ENV !== 'test') throw new Error('resetCircuit is test-only')
  if (opts.advanceMs && circuitOpenedAt !== null) {
    // Simulate time passage by backdating the openedAt
    circuitOpenedAt = _now() - opts.advanceMs
  } else {
    consecutiveFailures = 0
    circuitOpenedAt = null
  }
  halfOpenTrialInFlight = false
}

// ─── Query embedding cache ───────────────────────────────────────────────────
// The OpenAI round-trip, not the KNN scan, is what dominates search latency: a
// 1536-dim KNN over 80k rows takes ~20ms, while the embed call takes 250-1200ms.
// Agent traffic is extremely repetitive — the top two queries alone were 2,696 of
// 4,501 searches in 24h — so caching query vectors takes those searches off the
// network entirely. Only successes are cached: caching a failure would pin one
// bad response to a hot query for the whole TTL.
const QUERY_CACHE_MAX = 500
const QUERY_CACHE_TTL_MS = 6 * 60 * 60 * 1000
const queryCache = new Map() // text → { embedding, expiresAt }
const inFlight = new Map() // key → Promise<{ embedding, degradedReason }>
let queryCacheHits = 0
let queryCacheMisses = 0

function cacheGet(text) {
  const entry = queryCache.get(text)
  if (!entry) return null
  if (_now() > entry.expiresAt) {
    queryCache.delete(text)
    return null
  }
  // Refresh recency for LRU eviction.
  queryCache.delete(text)
  queryCache.set(text, entry)
  return entry.embedding
}

function cacheSet(text, embedding) {
  if (queryCache.has(text)) queryCache.delete(text)
  queryCache.set(text, { embedding, expiresAt: _now() + QUERY_CACHE_TTL_MS })
  while (queryCache.size > QUERY_CACHE_MAX) {
    // Map preserves insertion order, so the first key is the least recently used.
    queryCache.delete(queryCache.keys().next().value)
  }
}

/** Cache counters for /api/v1/health and tests. */
export function getQueryEmbeddingCacheStats() {
  return { size: queryCache.size, hits: queryCacheHits, misses: queryCacheMisses, max: QUERY_CACHE_MAX }
}

/** Clear the cache. Used by tests and after a model change. */
export function resetQueryEmbeddingCache() {
  queryCache.clear()
  inFlight.clear()
  queryCacheHits = 0
  queryCacheMisses = 0
}

/**
 * Embed a query for the read path. Returns { embedding, degradedReason }.
 * degradedReason is null on success, or one of the reason codes on failure.
 * Never throws, never returns 5xx.
 */
export function embedQueryForRead(text, timeoutMs = 1500) {
  if (!process.env.OPENAI_API_KEY) {
    return Promise.resolve({ embedding: null, degradedReason: 'no-api-key' })
  }

  const key = typeof text === 'string' ? text.normalize('NFC').trim().toLowerCase() : text

  const cached = cacheGet(key)
  if (cached) {
    queryCacheHits++
    return Promise.resolve({ embedding: cached, degradedReason: null })
  }

  const existing = inFlight.get(key)
  if (existing) {
    return existing
  }

  queryCacheMisses++

  // Circuit breaker check
  const state = getCircuitState()
  if (state.circuit === 'open') {
    return Promise.resolve({ embedding: null, degradedReason: 'circuit-open' })
  }

  // Half-open: admit exactly one trial call; others fast-fail
  const isHalfOpenTrial = state.circuit === 'half-open'
  if (isHalfOpenTrial) {
    if (halfOpenTrialInFlight) {
      return Promise.resolve({ embedding: null, degradedReason: 'circuit-open' })
    }
    halfOpenTrialInFlight = true
  }

  let settled = false
  let promise
  promise = (async () => {
    let timer
    const readController = new AbortController()
    try {
      const result = await Promise.race([
        callOpenAI(key, { signal: readController.signal }),
        new Promise(resolve => {
          timer = setTimeout(() => {
            readController.abort()
            resolve('__timeout__')
          }, timeoutMs)
        }),
      ])
      clearTimeout(timer)

      if (result === '__timeout__') {
        recordFailure()
        return { embedding: null, degradedReason: 'embed-timeout' }
      }

      if (result === null || (result instanceof Float32Array && result.length !== DIMENSIONS)) {
        recordFailure()
        return { embedding: null, degradedReason: 'embed-error' }
      }

      recordSuccess()
      cacheSet(key, result)
      return { embedding: result, degradedReason: null }
    } catch (err) {
      clearTimeout(timer)
      console.warn(`[embeddings] embedQueryForRead error: ${err.message}`)
      recordFailure()
      return { embedding: null, degradedReason: 'embed-error' }
    } finally {
      settled = true
      if (isHalfOpenTrial) halfOpenTrialInFlight = false
      if (inFlight.get(key) === promise) {
        inFlight.delete(key)
      }
    }
  })()

  if (!settled) {
    inFlight.set(key, promise)
  }

  return promise
}

/**
 * Pure-JS cosine similarity. Returns 0 for zero-magnitude vectors.
 * Throws on length mismatch (indicates caller bug).
 */
export function cosineSimilarity(a, b) {
  if (a.length !== b.length) {
    throw new Error(`Vector length mismatch: ${a.length} vs ${b.length}`)
  }

  let dot = 0, magA = 0, magB = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    magA += a[i] * a[i]
    magB += b[i] * b[i]
  }

  const denom = Math.sqrt(magA) * Math.sqrt(magB)
  if (denom === 0) return 0

  return dot / denom
}

/**
 * Current pending queue depth. Exposed via /api/v1/health.
 */
export function getQueueDepth() {
  return pending.length
}
