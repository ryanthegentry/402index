import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, unlinkSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { basename, dirname, join, parse, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyGraphSchema } from './schema.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..', '..')

const DEFAULT_BUFFER_POOL_MB = 512
const MIN_BUFFER_POOL_MB = 32
const MAX_BUFFER_POOL_MB = 1024
const BYTES_PER_MIB = 1024 * 1024

const MIN_MAX_THREADS = 1
const MAX_MAX_THREADS = 8
const DEFAULT_QUERY_TIMEOUT_MS = 10_000
const MIN_QUERY_TIMEOUT_MS = 500
const MAX_QUERY_TIMEOUT_MS = 60_000
const MAX_PREPARED_STMT_CACHE = 128

const SIDECAR_SUFFIXES = Object.freeze([
  '.wal',
  '.wal.checkpoint',
  '.shadow',
  '.tmp',
  '.lock',
  '.pinned.tmp',
  '.checkpoint.intent.lock',
  '.checkpoint.apply.lock',
])

// Strict allowlist of filenames expected inside a LadybugDB directory if one exists on disk.
const LADYBUG_DIR_ENTRY_PATTERN = /^(?:data\.kz|metadata\.kz|catalog\.kz|wal(?:\.checkpoint)?|\.lock|.*\.lbug(?:\.(?:wal(?:\.checkpoint)?|shadow|tmp|lock))?|.*\.(?:wal(?:\.checkpoint)?|shadow|tmp|lock))$/i
const SQLITE_FILE_PATTERN = /\.db(?:-(?:wal|shm|journal))?$/i

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function isGraphEnabled(env = process.env) {
  const raw = String(env?.GRAPH_ENABLED ?? '').trim().toLowerCase()
  return raw === 'true'
}

function isMemoryUri(value) {
  return value === ':memory:' || /^file::memory:/i.test(value)
}

export function resolveGraphDbPath(dbPathOpt, env = process.env) {
  const explicit = typeof dbPathOpt === 'string' ? dbPathOpt.trim() : ''
  if (explicit) {
    return isMemoryUri(explicit) ? ':memory:' : explicit
  }

  const envGraph = typeof env?.GRAPH_DB_PATH === 'string' ? env.GRAPH_DB_PATH.trim() : ''
  if (envGraph) {
    return isMemoryUri(envGraph) ? ':memory:' : envGraph
  }

  const envDb = typeof env?.DB_PATH === 'string' ? env.DB_PATH.trim() : ''
  const sqlitePath = envDb || join(REPO_ROOT, 'data', '402index.db')
  if (isMemoryUri(sqlitePath)) {
    return ':memory:'
  }
  return join(dirname(sqlitePath), 'graph.lbug')
}

export function clampBufferPoolMb(rawValue) {
  if (rawValue === undefined || rawValue === null) {
    return DEFAULT_BUFFER_POOL_MB
  }
  if (typeof rawValue === 'string' && rawValue.trim() === '') {
    return DEFAULT_BUFFER_POOL_MB
  }
  const num = Number(rawValue)
  if (!Number.isFinite(num)) {
    return DEFAULT_BUFFER_POOL_MB
  }
  const truncated = Math.trunc(num)
  return Math.min(MAX_BUFFER_POOL_MB, Math.max(MIN_BUFFER_POOL_MB, truncated))
}

export function clampMaxThreads(rawValue) {
  const defaultThreads = Math.min(4, Math.max(1, availableParallelism()))
  if (rawValue === undefined || rawValue === null) {
    return defaultThreads
  }
  if (typeof rawValue === 'string' && rawValue.trim() === '') {
    return defaultThreads
  }
  const num = Number(rawValue)
  if (!Number.isFinite(num)) {
    return defaultThreads
  }
  const truncated = Math.trunc(num)
  return Math.min(MAX_MAX_THREADS, Math.max(MIN_MAX_THREADS, truncated))
}

export function clampQueryTimeoutMs(rawValue) {
  if (rawValue === undefined || rawValue === null) {
    return DEFAULT_QUERY_TIMEOUT_MS
  }
  if (typeof rawValue === 'string' && rawValue.trim() === '') {
    return DEFAULT_QUERY_TIMEOUT_MS
  }
  const num = Number(rawValue)
  if (!Number.isFinite(num)) {
    return DEFAULT_QUERY_TIMEOUT_MS
  }
  const truncated = Math.trunc(num)
  return Math.min(MAX_QUERY_TIMEOUT_MS, Math.max(MIN_QUERY_TIMEOUT_MS, truncated))
}

export function resolveGraphConcurrency({ bufferPoolMb, maxThreads, hostParallelism } = {}) {
  const clampedMb = clampBufferPoolMb(bufferPoolMb)
  const rawHost =
    hostParallelism === undefined ||
    hostParallelism === null ||
    (typeof hostParallelism === 'string' && hostParallelism.trim() === '')
      ? availableParallelism()
      : Number(hostParallelism)
  const hostDefault = Math.min(4, Math.max(1, Number.isFinite(rawHost) ? Math.trunc(rawHost) : 1))

  const hasExplicitMaxThreads =
    maxThreads !== undefined &&
    maxThreads !== null &&
    !(typeof maxThreads === 'string' && maxThreads.trim() === '') &&
    Number.isFinite(Number(maxThreads))

  let resolvedMaxThreads
  if (hasExplicitMaxThreads) {
    resolvedMaxThreads = clampMaxThreads(maxThreads)
  } else if (clampedMb < 64) {
    resolvedMaxThreads = 1
  } else if (clampedMb < 128) {
    resolvedMaxThreads = Math.min(hostDefault, 2)
  } else {
    resolvedMaxThreads = hostDefault
  }

  const syncReadThreads = clampedMb < 256 ? 1 : resolvedMaxThreads

  let maxConcurrentReaders
  if (clampedMb < 128) {
    maxConcurrentReaders = 1
  } else if (clampedMb < 256) {
    maxConcurrentReaders = Math.max(1, Math.min(2, Math.floor(clampedMb / (resolvedMaxThreads * 16))))
  } else {
    maxConcurrentReaders = Math.max(1, Math.min(4, Math.floor(clampedMb / (resolvedMaxThreads * 16))))
  }

  return {
    bufferPoolMb: clampedMb,
    maxThreads: resolvedMaxThreads,
    syncReadThreads,
    maxConcurrentReaders,
  }
}

// ─── Optional @ladybugdb/core dynamic load ───────────────────────────────────
// Decoupled from isGraphEnabled(): importing @ladybugdb/core allocates zero DB,
// disk, or buffer-pool resources until createGraphStore() is called.
let lbug = null
let LADYBUG_AVAILABLE = false
let LADYBUG_VERSION = null
let LADYBUG_STORAGE_VERSION = null

if (process.env.DISABLE_LADYBUG === '1') {
  // Explicitly disabled via test/ops kill-switch; skip native addon load completely.
} else {
  try {
    if (process.env.FORCE_LADYBUG_FAIL === '1') {
      throw new Error('forced failure via FORCE_LADYBUG_FAIL=1')
    }
    const mod = await import('@ladybugdb/core')
    const candidate = mod?.Database ? mod : mod?.default
    if (typeof candidate?.Database !== 'function' || typeof candidate?.Connection !== 'function') {
      throw new Error('@ladybugdb/core missing Database or Connection constructor')
    }
    lbug = candidate
    LADYBUG_AVAILABLE = true
    LADYBUG_VERSION = typeof candidate.VERSION === 'string'
      ? candidate.VERSION
      : (typeof candidate.Database.getVersion === 'function' ? candidate.Database.getVersion() : null)
    LADYBUG_STORAGE_VERSION = typeof candidate.STORAGE_VERSION === 'number'
      ? candidate.STORAGE_VERSION
      : (typeof candidate.Database.getStorageVersion === 'function' ? candidate.Database.getStorageVersion() : null)
  } catch (err) {
    console.warn(`[graph] @ladybugdb/core unavailable, graph store disabled: ${err?.message || err}`)
  }
}

export { LADYBUG_AVAILABLE, LADYBUG_VERSION, LADYBUG_STORAGE_VERSION }

// Track active on-disk stores by canonical resolved path so rebuildGraphStore() can close them first.
const activeStoresByPath = new Map()
// Serialize concurrent rebuildGraphStore() calls targeting the same canonical resolved path.
const rebuildQueuesByPath = new Map()

function registerStore(canonicalPath, store) {
  if (!canonicalPath || canonicalPath === ':memory:') return
  let set = activeStoresByPath.get(canonicalPath)
  if (!set) {
    set = new Set()
    activeStoresByPath.set(canonicalPath, set)
  }
  set.add(store)
}

function deregisterStore(canonicalPath, store) {
  if (!canonicalPath || canonicalPath === ':memory:') return
  const set = activeStoresByPath.get(canonicalPath)
  if (!set) return
  set.delete(store)
  if (set.size === 0) {
    activeStoresByPath.delete(canonicalPath)
  }
}

export function getActiveGraphStoreCount(dbPath, env = process.env) {
  const resolvedPath = resolveGraphDbPath(dbPath, env)
  if (!resolvedPath || resolvedPath === ':memory:') return 0
  return activeStoresByPath.get(resolve(resolvedPath))?.size ?? 0
}

function closeQueryResults(res) {
  if (!res) return
  if (Array.isArray(res)) {
    for (const r of res) {
      if (typeof r?.close === 'function') r.close()
    }
  } else if (typeof res.close === 'function') {
    res.close()
  }
}

function hasParams(params) {
  return params != null && typeof params === 'object' && Object.keys(params).length > 0
}

export function createGraphStore({
  dbPath,
  bufferPoolMb,
  readOnly = false,
  maxThreads,
  queryTimeoutMs,
  env = process.env,
} = {}) {
  const sourceEnv = env ?? process.env
  if (!LADYBUG_AVAILABLE || !isGraphEnabled(sourceEnv)) {
    return null
  }

  const resolvedPath = resolveGraphDbPath(dbPath, sourceEnv)
  const {
    bufferPoolMb: clampedMb,
    maxThreads: clampedThreads,
    syncReadThreads,
    maxConcurrentReaders,
  } = resolveGraphConcurrency({
    bufferPoolMb: bufferPoolMb ?? sourceEnv?.GRAPH_BUFFER_POOL_MB,
    maxThreads: maxThreads ?? sourceEnv?.GRAPH_MAX_THREADS,
  })
  const clampedQueryTimeoutMs = clampQueryTimeoutMs(queryTimeoutMs ?? sourceEnv?.GRAPH_QUERY_TIMEOUT_MS)
  const isReadOnly = Boolean(readOnly)

  if (resolvedPath === ':memory:' && isReadOnly) {
    throw new Error('Cannot open :memory: LadybugDB store in readOnly mode')
  }

  const canonicalPath = resolvedPath === ':memory:' ? ':memory:' : resolve(resolvedPath)
  if (resolvedPath !== ':memory:' && !isReadOnly) {
    mkdirSync(dirname(resolvedPath), { recursive: true })
  }

  const bufferManagerSize = clampedMb * BYTES_PER_MIB

  // Verified 10-argument positional Database constructor from @ladybugdb/core@0.24.1 database.js:
  // (databasePath, bufferManagerSize, enableCompression, readOnly, maxDBSize,
  //  autoCheckpoint, checkpointThreshold, throwOnWalReplayFailure, enableChecksums, enableDefaultHashIndex)
  // Slot 8 (throwOnWalReplayFailure = true) surfaces corrupted .wal files deterministically
  // so syncGraphOnce can trigger rebuildGraphStore() instead of silently dropping committed state.
  const db = new lbug.Database(
    resolvedPath,
    bufferManagerSize,
    true,
    isReadOnly,
    null,
    false,
    null,
    true,
    true,
    null
  )

  const readConn = new lbug.Connection(db, clampedThreads)
  readConn.setQueryTimeout(clampedQueryTimeoutMs)
  // Dedicated uncapped read connection for background graph.sync scans (no HTTP query timeout),
  // initialized lazily on first syncQuery() inside the acquireRead() critical section.
  let syncReadConn = null
  const writeConn = isReadOnly ? null : new lbug.Connection(db, clampedThreads)

  // Bounded per-connection prepared-statement caches (invalidated on applySchema() and close()).
  const readStmtCache = new Map()
  const syncReadStmtCache = new Map()
  const writeStmtCache = new Map()

  function invalidatePreparedCaches() {
    readStmtCache.clear()
    syncReadStmtCache.clear()
    writeStmtCache.clear()
  }

  async function getPreparedStatement(conn, cache, cypher) {
    const cached = cache.get(cypher)
    if (cached) return cached
    const stmt = await conn.prepare(cypher)
    if (!stmt.isSuccess()) {
      throw new Error(stmt.getErrorMessage() || 'Failed to prepare Cypher statement')
    }
    if (cache.size >= MAX_PREPARED_STMT_CACHE) {
      const oldestKey = cache.keys().next().value
      if (oldestKey !== undefined) cache.delete(oldestKey)
    }
    cache.set(cypher, stmt)
    return stmt
  }

  // Fair read-write foldLog barrier state
  let activeReaders = 0
  let writerActive = false
  let pendingWriters = 0
  const readerQueue = []
  const writerQueue = []
  const drainWaiters = []
  const idleWaiters = []
  let closing = false
  let closed = false
  let closePromise = null

  function notifyIdleIfReady() {
    if (activeReaders === 0 && !writerActive && idleWaiters.length > 0) {
      const waiters = idleWaiters.splice(0)
      for (const w of waiters) w()
    }
  }

  function wakeReadersUpToLimit() {
    let available = maxConcurrentReaders - activeReaders
    while (available > 0 && readerQueue.length > 0) {
      available--
      const nextReader = readerQueue.shift()
      nextReader()
    }
  }

  function wakeNext() {
    if (closing || closed) {
      for (const w of writerQueue.splice(0)) w()
      for (const r of readerQueue.splice(0)) r()
      notifyIdleIfReady()
      return
    }
    if (writerQueue.length > 0) {
      const nextWriter = writerQueue.shift()
      nextWriter()
      return
    }
    if (!writerActive && pendingWriters === 0 && readerQueue.length > 0) {
      wakeReadersUpToLimit()
    }
    notifyIdleIfReady()
  }

  async function acquireRead() {
    while (true) {
      if (closed || closing) {
        throw new Error('Graph store is closed')
      }
      if (!writerActive && pendingWriters === 0 && activeReaders < maxConcurrentReaders) {
        activeReaders++
        return
      }
      await new Promise((resolveWait) => readerQueue.push(resolveWait))
    }
  }

  function releaseRead() {
    activeReaders--
    if (activeReaders === 0 && drainWaiters.length > 0) {
      const waiters = drainWaiters.splice(0)
      for (const w of waiters) w()
    }
    if (!closing && !closed && !writerActive && pendingWriters === 0 && readerQueue.length > 0) {
      wakeReadersUpToLimit()
    }
    if (activeReaders === 0) {
      notifyIdleIfReady()
    }
  }

  async function acquireWrite() {
    if (closed || closing) {
      throw new Error('Graph store is closed')
    }
    if (isReadOnly) {
      throw new Error('Cannot write or checkpoint a readOnly graph store')
    }
    pendingWriters++
    try {
      while (writerActive) {
        await new Promise((resolveWait) => writerQueue.push(resolveWait))
        if (closed || closing) {
          throw new Error('Graph store is closed')
        }
      }
      writerActive = true
    } catch (err) {
      pendingWriters--
      wakeNext()
      throw err
    }
    pendingWriters--

    try {
      while (activeReaders > 0) {
        await new Promise((resolveWait) => drainWaiters.push(resolveWait))
      }
      if (closed || closing) {
        throw new Error('Graph store is closed')
      }
    } catch (err) {
      writerActive = false
      wakeNext()
      throw err
    }
  }

  function releaseWrite() {
    writerActive = false
    wakeNext()
  }

  async function executeRaw(conn, cache, cypher, params, collectRows) {
    let res = null
    try {
      if (hasParams(params)) {
        const plainParams = { ...params }
        const stmt = await getPreparedStatement(conn, cache, cypher)
        try {
          res = await conn.execute(stmt, plainParams)
        } catch (execErr) {
          cache.delete(cypher)
          throw execErr
        }
      } else {
        res = await conn.query(cypher)
      }
      if (!collectRows) {
        return undefined
      }
      if (Array.isArray(res)) {
        const last = res[res.length - 1]
        return last ? await last.getAll() : []
      }
      return await res.getAll()
    } finally {
      closeQueryResults(res)
    }
  }

  // Barrier-scoped handle passed to withWriteBarrier(fn) — bypasses outer read barrier to avoid deadlock
  // and runs on writeConn (no read timeout) so long batches and CHECKPOINT are never aborted.
  const txHandle = Object.freeze({
    async query(cypher, params) {
      return executeRaw(writeConn, writeStmtCache, cypher, params, true)
    },
    async exec(cypher, params) {
      await executeRaw(writeConn, writeStmtCache, cypher, params, false)
    },
  })

  const store = {
    dbPath: resolvedPath,
    bufferPoolMb: clampedMb,
    maxThreads: clampedThreads,
    syncReadThreads,
    maxConcurrentReaders,
    queryTimeoutMs: clampedQueryTimeoutMs,
    readOnly: isReadOnly,

    get closed() {
      return closed
    },

    async query(cypher, params) {
      await acquireRead()
      try {
        return await executeRaw(readConn, readStmtCache, cypher, params, true)
      } finally {
        releaseRead()
      }
    },

    async syncQuery(cypher, params) {
      await acquireRead()
      try {
        if (!syncReadConn) {
          syncReadConn = new lbug.Connection(db, syncReadThreads)
        }
        return await executeRaw(syncReadConn, syncReadStmtCache, cypher, params, true)
      } finally {
        releaseRead()
      }
    },

    async withWriteBarrier(fn, { transactional = true, checkpoint = true } = {}) {
      if (typeof fn !== 'function') {
        throw new Error('withWriteBarrier requires a callback function')
      }
      await acquireWrite()
      try {
        if (transactional) {
          await executeRaw(writeConn, writeStmtCache, 'BEGIN TRANSACTION', null, false)
          let result
          try {
            result = await fn(txHandle)
            await executeRaw(writeConn, writeStmtCache, 'COMMIT', null, false)
          } catch (err) {
            try {
              await executeRaw(writeConn, writeStmtCache, 'ROLLBACK', null, false)
            } catch {
              // Preserve the original failure error
            }
            throw err
          }
          if (checkpoint) {
            await executeRaw(writeConn, writeStmtCache, 'CHECKPOINT', null, false)
          }
          return result
        }
        const result = await fn(txHandle)
        if (checkpoint) {
          await executeRaw(writeConn, writeStmtCache, 'CHECKPOINT', null, false)
        }
        return result
      } finally {
        releaseWrite()
      }
    },

    async foldLog() {
      await acquireWrite()
      try {
        await executeRaw(writeConn, writeStmtCache, 'CHECKPOINT', null, false)
      } finally {
        releaseWrite()
      }
    },

    async applySchema() {
      invalidatePreparedCaches()
      try {
        return await store.withWriteBarrier((tx) => applyGraphSchema(tx), { transactional: false })
      } finally {
        invalidatePreparedCaches()
      }
    },

    async close() {
      if (closed) return
      if (closePromise) return closePromise

      closePromise = (async () => {
        closing = true
        wakeNext()
        while (activeReaders > 0 || writerActive) {
          await new Promise((resolveWait) => idleWaiters.push(resolveWait))
        }
        invalidatePreparedCaches()
        try {
          await readConn.close()
        } finally {
          try {
            if (syncReadConn) {
              await syncReadConn.close()
            }
          } finally {
            try {
              if (writeConn) {
                await writeConn.close()
              }
            } finally {
              try {
                await db.close()
              } finally {
                closed = true
                deregisterStore(canonicalPath, store)
              }
            }
          }
        }
      })()

      return closePromise
    },
  }

  registerStore(canonicalPath, store)
  return store
}

function assertSafeRebuildDirectory(dirPath) {
  const entries = readdirSync(dirPath, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(dirPath, entry.name)
    if (SQLITE_FILE_PATTERN.test(entry.name)) {
      throw new Error(`Refusing to delete unsafe directory containing SQLite file: ${full}`)
    }
    if (entry.isDirectory()) {
      assertSafeRebuildDirectory(full)
    } else if (!LADYBUG_DIR_ENTRY_PATTERN.test(entry.name)) {
      throw new Error(`Refusing to delete unsafe directory containing non-Ladybug file: ${full}`)
    }
  }
}

function assertSafeRebuildTarget(targetPath, env = process.env) {
  const resolvedTarget = resolve(targetPath)
  const root = parse(resolvedTarget).root
  if (resolvedTarget === root) {
    throw new Error(`Refusing to rebuild unsafe root path: ${resolvedTarget}`)
  }
  if (resolvedTarget === '/data' || resolvedTarget === resolve('/data')) {
    throw new Error(`Refusing to rebuild unsafe directory path: ${resolvedTarget}`)
  }
  if (resolvedTarget === resolve(process.cwd())) {
    throw new Error(`Refusing to rebuild unsafe working directory path: ${resolvedTarget}`)
  }
  if (SQLITE_FILE_PATTERN.test(resolvedTarget)) {
    throw new Error(`Refusing to delete SQLite database path: ${resolvedTarget}`)
  }

  const envDb = typeof env?.DB_PATH === 'string' ? env.DB_PATH.trim() : ''
  const sqlitePath = envDb || join(REPO_ROOT, 'data', '402index.db')
  if (!isMemoryUri(sqlitePath) && resolvedTarget === resolve(sqlitePath)) {
    throw new Error(`Refusing to delete configured DB_PATH: ${resolvedTarget}`)
  }

  if (existsSync(resolvedTarget)) {
    const stat = lstatSync(resolvedTarget)
    if (stat.isDirectory()) {
      assertSafeRebuildDirectory(resolvedTarget)
    }
  }
}

function unlinkIfExists(filePath) {
  try {
    unlinkSync(filePath)
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err
  }
}

async function performOnDiskRebuild(resolvedPath, canonicalPath, opts, env) {
  assertSafeRebuildTarget(canonicalPath, env)

  const openHandles = activeStoresByPath.get(canonicalPath)
  if (openHandles && openHandles.size > 0) {
    await Promise.all([...openHandles].map((handle) => handle.close().catch(() => {})))
  }

  if (existsSync(canonicalPath)) {
    const stat = lstatSync(canonicalPath)
    if (stat.isDirectory()) {
      assertSafeRebuildDirectory(canonicalPath)
      rmSync(canonicalPath, { recursive: true, force: true })
    } else {
      unlinkIfExists(canonicalPath)
    }
  }

  for (const suffix of SIDECAR_SUFFIXES) {
    unlinkIfExists(`${canonicalPath}${suffix}`)
  }

  const parentDir = dirname(canonicalPath)
  const pkValidatorPattern = new RegExp(`^${escapeRegExp(basename(canonicalPath))}\\.pk_validator\\.[A-Za-z0-9_-]+\\.tmp$`)
  let parentEntries = null
  try {
    parentEntries = readdirSync(parentDir)
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err
  }
  if (parentEntries) {
    for (const entry of parentEntries) {
      if (!pkValidatorPattern.test(entry)) continue
      const fullPath = join(parentDir, entry)
      let entryStat
      try {
        entryStat = lstatSync(fullPath)
      } catch (err) {
        if (err?.code === 'ENOENT') continue
        throw err
      }
      if (entryStat.isFile()) {
        unlinkIfExists(fullPath)
      }
    }
  }

  const fresh = createGraphStore({ ...opts, env, dbPath: resolvedPath, readOnly: false })
  if (!fresh) return null
  try {
    await fresh.applySchema()
  } catch (err) {
    await fresh.close().catch(() => {})
    throw err
  }
  return fresh
}

export async function rebuildGraphStore(dbPath, opts = {}) {
  const sourceEnv = opts?.env ?? process.env
  if (!LADYBUG_AVAILABLE || !isGraphEnabled(sourceEnv)) {
    return null
  }
  if (opts?.readOnly === true) {
    throw new Error('rebuildGraphStore cannot be called with readOnly: true')
  }

  const resolvedPath = resolveGraphDbPath(dbPath, sourceEnv)
  if (resolvedPath === ':memory:') {
    const memStore = createGraphStore({ ...opts, env: sourceEnv, dbPath: ':memory:', readOnly: false })
    if (!memStore) return null
    try {
      await memStore.applySchema()
    } catch (err) {
      await memStore.close().catch(() => {})
      throw err
    }
    return memStore
  }

  const canonicalPath = resolve(resolvedPath)
  const prev = rebuildQueuesByPath.get(canonicalPath) || Promise.resolve()
  const next = prev
    .catch(() => {})
    .then(() => performOnDiskRebuild(resolvedPath, canonicalPath, opts, sourceEnv))

  rebuildQueuesByPath.set(canonicalPath, next)
  try {
    return await next
  } finally {
    if (rebuildQueuesByPath.get(canonicalPath) === next) {
      rebuildQueuesByPath.delete(canonicalPath)
    }
  }
}
