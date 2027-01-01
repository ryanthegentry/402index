// Zero-DB-import leaf coordinator for the off-thread quantized WASM SIMD128 vector engine (#570).
// MUST NOT import src/db.js — singleton routing & mutation hooks bind to `database` by reference identity.

import { Worker } from 'node:worker_threads'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { VEC_DIMS } from './vec-wasm-simd.js'

export const MAX_INFLIGHT = 64
export const DEFAULT_VEC_WORKER_TIMEOUT_MS = 500
const DEFAULT_BASE_BACKOFF_MS = 1_000
const DEFAULT_MAX_BACKOFF_MS = 30_000
const DEFAULT_MAX_RESPAWN_ATTEMPTS = 5
const DEFAULT_FLUSH_DEBOUNCE_MS = 30_000
const DEFAULT_FLUSH_INTERVAL_MS = 30 * 60_000
const TERMINATE_CAP_MS = 2_000
const ROWID_PAGE_SIZE = 500
const BLOB_READ_BUDGET_PER_TURN = 16
const WALL_BUDGET_MS_PER_TURN = 20
const STALE_DELETE_CHUNK_SIZE = 2000
const DEFAULT_HYDRATION_ACK_EVERY = 8

const WORKER_SCRIPT_URL = new URL('./vec-worker-thread.js', import.meta.url)

export function isVecWorkerEnabled(env = process.env) {
  const raw = env === process.env ? process.env.VEC_WORKER_ENABLED : env?.VEC_WORKER_ENABLED
  return String(raw ?? '').trim().toLowerCase() === 'true'
}

export function resolveVecWorkerTimeoutMs(env = process.env) {
  const raw = env === process.env ? process.env.VEC_WORKER_TIMEOUT_MS : env?.VEC_WORKER_TIMEOUT_MS
  if (raw === undefined || raw === null || typeof raw === 'boolean') return DEFAULT_VEC_WORKER_TIMEOUT_MS
  const trimmed = String(raw).trim()
  if (trimmed === '') return DEFAULT_VEC_WORKER_TIMEOUT_MS
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_VEC_WORKER_TIMEOUT_MS
  return Math.trunc(parsed)
}

export function resolveVecSnapshotPath({ dbPath, env = process.env } = {}) {
  const rawOverride = env === process.env ? process.env.VEC_INDEX_SNAPSHOT_PATH : env?.VEC_INDEX_SNAPSHOT_PATH
  if (typeof rawOverride === 'string' && rawOverride.trim() !== '') {
    return rawOverride.trim()
  }
  if (typeof dbPath !== 'string') return null
  const trimmed = dbPath.trim()
  if (!trimmed || trimmed === ':memory:' || /^file::memory:/i.test(trimmed)) {
    return null
  }
  return join(dirname(trimmed), 'vec-index-q8.bin')
}

function decodeBlobToFloat32(blobOrVec) {
  if (!blobOrVec) return null
  if (blobOrVec instanceof Float32Array) {
    if (blobOrVec.length !== VEC_DIMS) return null
    return new Float32Array(blobOrVec)
  }
  if (ArrayBuffer.isView(blobOrVec)) {
    if (blobOrVec.byteLength !== VEC_DIMS * 4) return null
    return new Float32Array(
      blobOrVec.buffer.slice(blobOrVec.byteOffset, blobOrVec.byteOffset + blobOrVec.byteLength)
    )
  }
  if (Array.isArray(blobOrVec) && blobOrVec.length === VEC_DIMS) {
    return Float32Array.from(blobOrVec)
  }
  return null
}

function hasSqliteTable(database, tableName) {
  return Boolean(
    database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName)
  )
}

export function createVecWorkerController({
  database,
  dbPath = null,
  env = process.env,
  snapshotPath,
  initialCapacity = 1024,
  maxInflight = MAX_INFLIGHT,
  timeoutMs,
  baseBackoffMs = DEFAULT_BASE_BACKOFF_MS,
  maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
  maxRespawnAttempts = DEFAULT_MAX_RESPAWN_ATTEMPTS,
  flushDebounceMs = DEFAULT_FLUSH_DEBOUNCE_MS,
  flushIntervalMs = DEFAULT_FLUSH_INTERVAL_MS,
  minHeadroomBytes,
  flushChunkBytes,
  flushDelayMs,
  maxSnapshotVectors,
  forceJs = false,
  hydrationAckEvery = DEFAULT_HYDRATION_ACK_EVERY,
  runJob = (_name, fn) => fn(),
  log = (line) => console.log(line),
  pause = () => new Promise(r => setImmediate(r)),
} = {}) {
  const resolvedSnapshotPath = snapshotPath !== undefined
    ? snapshotPath
    : resolveVecSnapshotPath({ dbPath, env })
  const effectiveAckEvery = Number.isFinite(hydrationAckEvery) && hydrationAckEvery >= 1
    ? Math.trunc(hydrationAckEvery)
    : DEFAULT_HYDRATION_ACK_EVERY

  let worker = null
  let ready = false
  let warming = false
  let reconciling = false
  let count = 0
  let engine = null
  let shuttingDown = false
  let dirtySinceFlush = false

  let generation = 0
  let nextReqId = 0
  let inflightSearches = 0
  let mutationSeq = 0
  let lastUpsertSeq = 0
  let lastAckedSeq = 0
  const pending = new Map() // reqId -> { resolve, timer, isSearch }

  let bufferingMutations = false
  const mutationBuffer = new Map() // serviceId -> { type: 'upsert', vector, rowid } | { type: 'delete' }

  let consecutiveCrashes = 0
  let everReadyForRun = false
  let skipSnapshotOnNextStart = false

  let respawnTimer = null
  let flushDebounceTimer = null
  let flushPeriodicTimer = null
  let activeHydrationPromise = null
  const readyWaiters = new Set()

  function resolveReadyWaiters() {
    for (const waiter of readyWaiters) {
      waiter.resolve()
    }
    readyWaiters.clear()
  }

  function clearAllTimers() {
    if (respawnTimer) {
      clearTimeout(respawnTimer)
      respawnTimer = null
    }
    if (flushDebounceTimer) {
      clearTimeout(flushDebounceTimer)
      flushDebounceTimer = null
    }
    if (flushPeriodicTimer) {
      clearInterval(flushPeriodicTimer)
      flushPeriodicTimer = null
    }
  }

  function failAllPending(reason) {
    for (const [id, entry] of pending.entries()) {
      if (entry.timer) clearTimeout(entry.timer)
      if (entry.isSearch) inflightSearches = Math.max(0, inflightSearches - 1)
      pending.delete(id)
      entry.resolve({ ok: false, reason, results: [], count: 0 })
    }
  }

  function sendRpc(payload, { rpcTimeoutMs = 0, isSearch = false } = {}) {
    if (!worker || shuttingDown) {
      return Promise.resolve({ ok: false, reason: 'vec-worker-unavailable', results: [], count: 0 })
    }
    const id = ++nextReqId
    return new Promise((resolve) => {
      let timer = null
      if (rpcTimeoutMs > 0) {
        timer = setTimeout(() => {
          const entry = pending.get(id)
          if (!entry) return
          pending.delete(id)
          if (entry.isSearch) inflightSearches = Math.max(0, inflightSearches - 1)
          resolve({ ok: false, reason: 'vec-deadline', results: [], count })
        }, rpcTimeoutMs)
        timer.unref?.()
      }
      if (isSearch) inflightSearches++
      pending.set(id, { resolve, timer, isSearch })
      try {
        // Plain structured clone (NO transfer list) so caller ArrayBuffers are NEVER detached
        worker.postMessage({ ...payload, id })
      } catch {
        const entry = pending.get(id)
        if (entry) {
          if (entry.timer) clearTimeout(entry.timer)
          if (entry.isSearch) inflightSearches = Math.max(0, inflightSearches - 1)
          pending.delete(id)
        }
        resolve({ ok: false, reason: 'vec-worker-unavailable', results: [], count: 0 })
      }
    })
  }

  function scheduleDebouncedFlush() {
    if (!resolvedSnapshotPath || shuttingDown || !ready || !worker) return
    dirtySinceFlush = true
    if (flushDebounceTimer) return
    flushDebounceTimer = setTimeout(() => {
      flushDebounceTimer = null
      if (!shuttingDown && ready && worker && dirtySinceFlush) {
        dirtySinceFlush = false
        flushSnapshot().catch(() => {})
      }
    }, flushDebounceMs)
    flushDebounceTimer.unref?.()
  }

  function armPeriodicFlush() {
    if (!resolvedSnapshotPath || flushIntervalMs <= 0 || flushPeriodicTimer) return
    flushPeriodicTimer = setInterval(() => {
      if (!shuttingDown && ready && worker && dirtySinceFlush) {
        dirtySinceFlush = false
        flushSnapshot().catch(() => {})
      }
    }, flushIntervalMs)
    flushPeriodicTimer.unref?.()
  }

  async function hydrateAndReconcile(gen, currentWorker, skipSnapshot, { onSnapshotStepComplete } = {}) {
    const hydrateStart = performance.now()
    const isAborted = () => shuttingDown || gen !== generation || worker !== currentWorker || !database?.open

    let loadedSnapshot = false
    const snapshotRowids = new Map() // serviceId -> rowid

    if (resolvedSnapshotPath && !skipSnapshot && !isAborted()) {
      const loadStart = performance.now()
      const snapRes = await sendRpc({ type: 'loadSnapshot', snapshotPath: resolvedSnapshotPath })
      if (isAborted()) return
      const loadMs = Math.round(performance.now() - loadStart)
      if (snapRes?.ok) {
        onSnapshotStepComplete?.()
      }
      if (snapRes?.ok && snapRes.loaded) {
        loadedSnapshot = true
        count = snapRes.count ?? 0
        if (snapRes.engine) engine = snapRes.engine
        const ids = snapRes.ids || []
        const rids = snapRes.rowids || []
        for (let i = 0; i < ids.length; i++) {
          snapshotRowids.set(ids[i], rids[i])
        }
      } else if (snapRes?.engine) {
        engine = snapRes.engine
      }
      log(
        `[vec-worker] snapshot load loaded=${loadedSnapshot} reason=${snapRes?.reason || snapRes?.error || 'none'} count=${loadedSnapshot ? count : 0} ms=${loadMs}`
      )
      if (loadedSnapshot && count > 0) {
        ready = true
        warming = false
        reconciling = true
        resolveReadyWaiters()
      }
    } else if (resolvedSnapshotPath && skipSnapshot && !isAborted()) {
      log('[vec-worker] snapshot load loaded=false reason=skipped count=0 ms=0')
    }

    if (isAborted()) return

    let upsertsCount = 0
    let staleDeletesCount = 0
    let upsertBatchesSinceAck = 0

    async function dispatchUpsertBatch(items) {
      if (isAborted()) return
      upsertBatchesSinceAck++
      if (upsertBatchesSinceAck >= effectiveAckEvery) {
        upsertBatchesSinceAck = 0
        const ack = await sendRpc({ type: 'upsertBatch', items })
        if (isAborted()) return
        if (!ack?.ok) {
          throw new Error(`upsertBatch failed: ${ack?.error || ack?.reason || 'unknown'}`)
        }
      } else {
        currentWorker.postMessage({ type: 'upsertBatch', items })
      }
    }

    const hasVecTable = hasSqliteTable(database, 'vec_service_embeddings')
    const hasRowidsTable = hasVecTable && hasSqliteTable(database, 'vec_service_embeddings_rowids')

    if (hasRowidsTable) {
      const hasGraphScores = hasSqliteTable(database, 'graph_endpoint_scores')
      const selectRowidsStmt = database.prepare(
        'SELECT rowid, id FROM vec_service_embeddings_rowids WHERE rowid > ? ORDER BY rowid ASC LIMIT ?'
      )
      const selectVecStmt = database.prepare(
        'SELECT embedding FROM vec_service_embeddings WHERE service_id = ?'
      )

      let cursorRowid = 0
      let readsThisTurn = 0
      let turnStart = performance.now()

      while (!isAborted()) {
        const batch = selectRowidsStmt.all(cursorRowid, ROWID_PAGE_SIZE)
        if (batch.length === 0) break
        cursorRowid = batch[batch.length - 1].rowid

        const batchIds = batch.map(r => r.id)
        const placeholders = batchIds.map(() => '?').join(', ')
        const svcRows = database
          .prepare(`SELECT id, status, provider_deleted FROM services WHERE id IN (${placeholders})`)
          .all(...batchIds)
        const activeIds = new Set()
        for (const r of svcRows) {
          if ((r.status === 'active' || r.status === null) && r.provider_deleted !== 1) {
            activeIds.add(r.id)
          }
        }

        const templateClusterIds = new Set()
        if (hasGraphScores) {
          const tplRows = database
            .prepare(`SELECT service_id FROM graph_endpoint_scores WHERE service_id IN (${placeholders}) AND is_template_cluster = 1`)
            .all(...batchIds)
          for (const r of tplRows) {
            templateClusterIds.add(r.service_id)
          }
        }

        const needed = []
        for (let i = 0; i < batch.length; i++) {
          const { rowid, id } = batch[i]
          const eligible = activeIds.has(id) && !templateClusterIds.has(id)
          if (!eligible) {
            // If present in snapshot, keep in snapshotRowids so it gets deleted at EOF
            continue
          }
          const snapRowid = snapshotRowids.get(id)
          if (snapRowid !== undefined) {
            snapshotRowids.delete(id)
            if (snapRowid === rowid) continue // unchanged
          }
          needed.push({ id, rowid })
        }

        let upsertChunk = []
        for (let i = 0; i < needed.length; i++) {
          if (isAborted()) return
          const { id, rowid } = needed[i]
          const row = selectVecStmt.get(id)
          readsThisTurn++

          if (row?.embedding && row.embedding.byteLength === VEC_DIMS * 4) {
            const vec = decodeBlobToFloat32(row.embedding)
            if (vec) {
              upsertChunk.push({ serviceId: id, vector: vec, rowid })
              upsertsCount++
            }
          }

          if (
            readsThisTurn >= BLOB_READ_BUDGET_PER_TURN ||
            (performance.now() - turnStart) >= WALL_BUDGET_MS_PER_TURN
          ) {
            if (upsertChunk.length > 0) {
              const batchToSend = upsertChunk
              upsertChunk = []
              await dispatchUpsertBatch(batchToSend)
              if (isAborted()) return
            }
            await pause()
            if (isAborted()) return
            readsThisTurn = 0
            turnStart = performance.now()
          }
        }

        if (upsertChunk.length > 0 && !isAborted()) {
          const batchToSend = upsertChunk
          upsertChunk = []
          await dispatchUpsertBatch(batchToSend)
          if (isAborted()) return
        }

        if (batch.length < ROWID_PAGE_SIZE) break

        await pause()
        if (isAborted()) return
        readsThisTurn = 0
        turnStart = performance.now()
      }
    }

    if (isAborted()) return

    // Delete any snapshot IDs that no longer exist or are no longer eligible
    // (or all snapshot IDs when vec_service_embeddings tables are absent)
    if (snapshotRowids.size > 0) {
      const staleIds = Array.from(snapshotRowids.keys())
      staleDeletesCount = staleIds.length
      for (let i = 0; i < staleIds.length; i += STALE_DELETE_CHUNK_SIZE) {
        if (isAborted()) return
        const chunk = staleIds.slice(i, i + STALE_DELETE_CHUNK_SIZE)
        const ack = await sendRpc({ type: 'deleteBatch', serviceIds: chunk })
        if (isAborted()) return
        if (!ack?.ok) {
          throw new Error(`deleteBatch failed: ${ack?.error || ack?.reason || 'unknown'}`)
        }
        if (i + STALE_DELETE_CHUNK_SIZE < staleIds.length) {
          await pause()
          if (isAborted()) return
        }
      }
    }

    if (isAborted()) return

    // Synchronously in ONE turn (zero await between drain, disabling buffering, and finalizeHydration):
    // ensures strict FIFO ordering with live post-commit mutations.
    const bufferedMutationsCount = mutationBuffer.size
    for (const [serviceId, op] of mutationBuffer.entries()) {
      if (op.type === 'upsert') {
        currentWorker.postMessage({
          type: 'upsert',
          serviceId,
          vector: op.vector,
          rowid: op.rowid,
        })
      } else if (op.type === 'delete') {
        currentWorker.postMessage({
          type: 'delete',
          serviceId,
        })
      }
    }
    mutationBuffer.clear()
    bufferingMutations = false

    const finalRes = await sendRpc({ type: 'finalizeHydration' })
    if (isAborted()) return

    if (!finalRes?.ok) {
      throw new Error(`finalizeHydration failed: ${finalRes?.error || finalRes?.reason || 'unknown'}`)
    }

    count = finalRes.count ?? count
    if (finalRes.engine) engine = finalRes.engine
    ready = true
    warming = false
    reconciling = false
    everReadyForRun = true
    consecutiveCrashes = 0
    skipSnapshotOnNextStart = false
    resolveReadyWaiters()
    const hydrateMs = Math.round(performance.now() - hydrateStart)
    log(
      `[vec-worker] hydration complete mode=${loadedSnapshot ? 'warm' : 'cold'} upserts=${upsertsCount} staleDeletes=${staleDeletesCount} buffered=${bufferedMutationsCount} count=${count} ms=${hydrateMs}`
    )
    return {
      completed: true,
      shouldScheduleFlush: !loadedSnapshot || upsertsCount > 0 || staleDeletesCount > 0 || bufferedMutationsCount > 0,
    }
  }

  function spawnWorker({ skipSnapshot = false } = {}) {
    if (respawnTimer) {
      clearTimeout(respawnTimer)
      respawnTimer = null
    }
    if (shuttingDown || !database?.open) return null

    generation++
    const gen = generation
    let snapshotStepComplete = !resolvedSnapshotPath || skipSnapshot
    let terminatedForHydrationError = false
    ready = false
    warming = true
    reconciling = false
    everReadyForRun = false
    bufferingMutations = true
    mutationBuffer.clear()
    mutationSeq = 0
    lastUpsertSeq = 0
    lastAckedSeq = 0

    const w = new Worker(WORKER_SCRIPT_URL, {
      workerData: {
        initialCapacity,
        forceJs,
        minHeadroomBytes,
        flushChunkBytes,
        flushDelayMs,
        maxSnapshotVectors,
      },
    })
    worker = w

    w.on('message', (msg) => {
      if (worker !== w || !msg || typeof msg !== 'object') return
      if (msg.type === 'boot') {
        engine = msg.engine || engine
        count = msg.count ?? count
        return
      }
      if (msg.type === 'count') {
        if (typeof msg.count === 'number') count = msg.count
        if (typeof msg.lastSeq === 'number' && msg.lastSeq > lastAckedSeq) lastAckedSeq = msg.lastSeq
        return
      }
      if (msg.id !== undefined) {
        const entry = pending.get(msg.id)
        if (!entry) return
        pending.delete(msg.id)
        if (entry.timer) clearTimeout(entry.timer)
        if (entry.isSearch) inflightSearches = Math.max(0, inflightSearches - 1)
        if (typeof msg.count === 'number') count = msg.count
        if (typeof msg.lastSeq === 'number' && msg.lastSeq > lastAckedSeq) lastAckedSeq = msg.lastSeq
        if (msg.engine) engine = msg.engine
        entry.resolve(msg)
      }
    })

    w.on('error', (err) => {
      console.warn(`[vec-worker] worker error: ${err?.message || err}`)
    })

    w.on('messageerror', (err) => {
      console.warn(`[vec-worker] worker messageerror: ${err?.message || err}`)
    })

    w.on('exit', (code) => {
      if (worker === w) {
        worker = null
      }
      if (gen !== generation) return
      generation++
      ready = false
      warming = false
      reconciling = false
      bufferingMutations = false
      mutationBuffer.clear()
      if (flushDebounceTimer) {
        clearTimeout(flushDebounceTimer)
        flushDebounceTimer = null
      }
      if (flushPeriodicTimer) {
        clearInterval(flushPeriodicTimer)
        flushPeriodicTimer = null
      }
      failAllPending('vec-worker-unavailable')

      if (shuttingDown || !database?.open) return

      consecutiveCrashes++
      if (!everReadyForRun && !terminatedForHydrationError) {
        skipSnapshotOnNextStart = true
      }

      if (consecutiveCrashes > maxRespawnAttempts) {
        console.error(
          `[vec-worker] worker exited (code=${code}) ${consecutiveCrashes} times consecutively; halting respawn`
        )
        return
      }

      const delay = Math.min(maxBackoffMs, baseBackoffMs * (2 ** (consecutiveCrashes - 1)))
      console.warn(
        `[vec-worker] worker exited unexpectedly (code=${code}); respawning in ${delay}ms (attempt ${consecutiveCrashes}/${maxRespawnAttempts}, skipSnapshot=${skipSnapshotOnNextStart})`
      )
      respawnTimer = setTimeout(() => {
        respawnTimer = null
        if (shuttingDown || !database?.open) return
        spawnWorker({ skipSnapshot: skipSnapshotOnNextStart })
      }, delay)
      respawnTimer.unref?.()
    })

    const hydPromise = runJob('vec.hydrate', () => hydrateAndReconcile(gen, w, skipSnapshot, {
      onSnapshotStepComplete: () => {
        snapshotStepComplete = true
      },
    }))
      .then((hydResult) => {
        if (!shuttingDown && !database?.open && gen === generation && worker === w) {
          warming = false
          ready = false
          reconciling = false
          bufferingMutations = false
          mutationBuffer.clear()
          w.terminate().catch(() => {})
          return
        }
        if (hydResult?.completed && !shuttingDown && database?.open && gen === generation && worker === w) {
          armPeriodicFlush()
          if (hydResult.shouldScheduleFlush) {
            scheduleDebouncedFlush()
          }
        }
      })
      .catch((err) => {
        if (!shuttingDown && database?.open) {
          console.warn(`[vec-worker] hydration failed: ${err?.message || err}`)
        }
        if (gen === generation && !shuttingDown) {
          warming = false
          ready = false
          reconciling = false
          bufferingMutations = false
          mutationBuffer.clear()
          terminatedForHydrationError = snapshotStepComplete
          w.terminate().catch(() => {})
        }
      })
      .finally(() => {
        if (activeHydrationPromise === hydPromise) {
          activeHydrationPromise = null
        }
      })
    activeHydrationPromise = hydPromise
    return hydPromise
  }

  function start() {
    if (shuttingDown || !database?.open) return Promise.resolve()
    if (worker || respawnTimer) return activeHydrationPromise || Promise.resolve()
    return spawnWorker({ skipSnapshot: skipSnapshotOnNextStart }) || Promise.resolve()
  }

  function waitForReady(waitTimeoutMs = 10_000) {
    if (ready) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: () => {
          clearTimeout(timer)
          readyWaiters.delete(waiter)
          resolve()
        },
      }
      const timer = setTimeout(() => {
        readyWaiters.delete(waiter)
        reject(new Error(`vec-worker did not become ready within ${waitTimeoutMs}ms`))
      }, waitTimeoutMs)
      timer.unref?.()
      readyWaiters.add(waiter)
    })
  }

  function checkReadiness() {
    if (shuttingDown) return 'vec-worker-unavailable'
    if (warming && !ready) return 'vec-warming'
    if (!ready || !worker) return 'vec-worker-unavailable'
    if (count === 0 && lastUpsertSeq <= lastAckedSeq) return 'vec-unbuilt'
    if (inflightSearches >= maxInflight) return 'vec-worker-unavailable'
    return null
  }

  async function search(embedding, { k = 200, timeoutMs: callTimeoutMs } = {}) {
    const notReady = checkReadiness()
    if (notReady) {
      return { ok: false, reason: notReady, results: [], count }
    }
    const effectiveTimeout = Number.isFinite(callTimeoutMs) && callTimeoutMs > 0
      ? Math.trunc(callTimeoutMs)
      : (Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.trunc(timeoutMs) : resolveVecWorkerTimeoutMs(env))

    const res = await sendRpc(
      { type: 'search', vector: embedding, k },
      { rpcTimeoutMs: effectiveTimeout, isSearch: true },
    )
    if (!res?.ok) {
      return { ok: false, reason: res?.reason || 'vec-worker-unavailable', results: [], count }
    }
    if (res.count === 0) {
      return { ok: false, reason: 'vec-unbuilt', results: [], count: 0 }
    }
    return { ok: true, reason: null, results: res.results || [], count: res.count }
  }

  function upsert(serviceId, vectorOrBlob, rowid = 0) {
    if (shuttingDown || typeof serviceId !== 'string' || serviceId.length === 0) return false
    const vec = decodeBlobToFloat32(vectorOrBlob)
    if (!vec) return false

    if (bufferingMutations) {
      mutationBuffer.set(serviceId, { type: 'upsert', vector: vec, rowid })
      return true
    }
    if (!worker || (!ready && !warming)) return false
    try {
      const seq = ++mutationSeq
      lastUpsertSeq = seq
      worker.postMessage({ type: 'upsert', serviceId, vector: vec, rowid, seq, reportCount: true })
      scheduleDebouncedFlush()
      return true
    } catch {
      return false
    }
  }

  function del(serviceId) {
    if (shuttingDown || typeof serviceId !== 'string' || serviceId.length === 0) return false
    if (bufferingMutations) {
      mutationBuffer.set(serviceId, { type: 'delete' })
      return true
    }
    if (!worker || (!ready && !warming)) return false
    try {
      const seq = ++mutationSeq
      worker.postMessage({ type: 'delete', serviceId, seq, reportCount: true })
      scheduleDebouncedFlush()
      return true
    } catch {
      return false
    }
  }

  function deleteBatch(serviceIds) {
    if (shuttingDown || !Array.isArray(serviceIds) || serviceIds.length === 0) return false
    if (bufferingMutations) {
      for (let i = 0; i < serviceIds.length; i++) {
        const id = serviceIds[i]
        if (typeof id === 'string' && id.length > 0) {
          mutationBuffer.set(id, { type: 'delete' })
        }
      }
      return true
    }
    if (!worker || (!ready && !warming)) return false
    try {
      const seq = ++mutationSeq
      worker.postMessage({ type: 'deleteBatch', serviceIds, seq, reportCount: true })
      scheduleDebouncedFlush()
      return true
    } catch {
      return false
    }
  }

  async function flushSnapshot(overridePath) {
    const targetPath = overridePath ?? resolvedSnapshotPath
    if (!targetPath || !worker || shuttingDown) {
      return { written: false, reason: 'disabled', bytes: 0, count }
    }
    const flushStart = performance.now()
    const res = await sendRpc({ type: 'flushSnapshot', snapshotPath: targetPath })
    const flushMs = Math.round(performance.now() - flushStart)
    const result = {
      written: Boolean(res?.written),
      reason: res?.reason ?? null,
      bytes: res?.bytes ?? 0,
      count: res?.count ?? count,
    }
    log(
      `[vec-worker] snapshot flush written=${result.written} reason=${result.reason || res?.error || 'none'} bytes=${result.bytes} count=${result.count} ms=${flushMs}`
    )
    return result
  }

  async function stop() {
    shuttingDown = true
    generation++
    clearAllTimers()
    bufferingMutations = false
    mutationBuffer.clear()
    failAllPending('vec-worker-unavailable')

    // Cooperatively abort and await any in-flight SQLite hydration BEFORE returning
    // (so src/scheduler.js can safely call closeDatabase() right after stopVecWorker()).
    if (activeHydrationPromise) {
      await activeHydrationPromise.catch(() => {})
    }

    const w = worker
    worker = null
    ready = false
    warming = false
    reconciling = false

    if (w) {
      let termTimer = null
      try {
        await Promise.race([
          w.terminate(),
          new Promise((resolve) => {
            termTimer = setTimeout(resolve, TERMINATE_CAP_MS)
            termTimer.unref?.()
          }),
        ])
      } catch {
        // ignore termination error
      } finally {
        if (termTimer) clearTimeout(termTimer)
      }
    }
  }

  async function _crashForTest() {
    const w = worker
    if (w) {
      await w.terminate()
    }
  }

  function getStatus() {
    return {
      ready,
      warming,
      reconciling,
      count,
      engine,
    }
  }

  return {
    database,
    snapshotPath: resolvedSnapshotPath,
    start,
    stop,
    waitForReady,
    checkReadiness,
    search,
    upsert,
    delete: del,
    deleteBatch,
    flushSnapshot,
    getStatus,
    _crashForTest,
  }
}

// ─── Singleton Lifecycle & Exact-DB-Identity Hooks ────────────────────────────

let singleton = null // { controller, database }

export function startVecWorker({ database, dbPath, env = process.env, ...opts } = {}) {
  if (!isVecWorkerEnabled(env)) return null
  if (!database) return null
  if (singleton && singleton.database === database) {
    return singleton.controller
  }
  const controller = createVecWorkerController({ database, dbPath, env, ...opts })
  singleton = { controller, database }
  controller.start().catch(() => {})
  return controller
}

export async function stopVecWorker() {
  const current = singleton
  singleton = null
  if (!current) return
  await current.controller.stop()
}

export function getActiveVecWorkerForDb(database) {
  if (!singleton || !database) return null
  if (!isVecWorkerEnabled()) return null
  if (database !== singleton.database) return null
  return singleton.controller
}

export function searchVecWorker(database, embedding, opts) {
  const ctrl = getActiveVecWorkerForDb(database)
  if (!ctrl) {
    return Promise.resolve({ ok: false, reason: 'vec-worker-unavailable', results: [], count: 0 })
  }
  return ctrl.search(embedding, opts)
}

export function notifyVecWorkerUpsert(database, serviceId, blobOrVec, rowid = 0) {
  if (!singleton || database !== singleton.database) return false
  try {
    return singleton.controller.upsert(serviceId, blobOrVec, rowid)
  } catch {
    return false
  }
}

export function notifyVecWorkerDelete(database, serviceId) {
  if (!singleton || database !== singleton.database) return false
  try {
    return singleton.controller.delete(serviceId)
  } catch {
    return false
  }
}

export function notifyVecWorkerDeleteBatch(database, serviceIds) {
  if (!singleton || database !== singleton.database) return false
  try {
    return singleton.controller.deleteBatch(serviceIds)
  } catch {
    return false
  }
}

export function getVecWorkerStatus(env = process.env) {
  const enabled = isVecWorkerEnabled(env)
  if (!singleton) {
    return {
      enabled,
      ready: false,
      warming: false,
      reconciling: false,
      count: 0,
      engine: null,
    }
  }
  const st = singleton.controller.getStatus()
  return {
    enabled,
    ready: enabled ? st.ready : false,
    warming: enabled ? st.warming : false,
    reconciling: enabled ? st.reconciling : false,
    count: enabled ? st.count : 0,
    engine: enabled ? st.engine : null,
  }
}
