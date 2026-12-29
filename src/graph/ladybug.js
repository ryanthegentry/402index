import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, unlinkSync } from 'node:fs'
import { dirname, join, parse, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyGraphSchema } from './schema.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..', '..')

const DEFAULT_BUFFER_POOL_MB = 512
const MIN_BUFFER_POOL_MB = 32
const MAX_BUFFER_POOL_MB = 1024
const BYTES_PER_MIB = 1024 * 1024

const SIDECAR_SUFFIXES = Object.freeze(['.wal', '.shadow', '.tmp', '.lock'])

// Strict allowlist of filenames expected inside a LadybugDB directory if one exists on disk.
const LADYBUG_DIR_ENTRY_PATTERN = /^(?:data\.kz|metadata\.kz|catalog\.kz|wal|\.lock|.*\.lbug(?:\.(?:wal|shadow|tmp|lock))?|.*\.(?:wal|shadow|tmp|lock))$/i
const SQLITE_FILE_PATTERN = /\.db(?:-(?:wal|shm|journal))?$/i

export function isGraphEnabled(env = process.env) {
  const raw = String(env?.GRAPH_ENABLED ?? '').trim().toLowerCase()
  return raw !== 'false' && raw !== '0'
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

// ─── Optional @ladybugdb/core dynamic load ───────────────────────────────────
let lbug = null
let LADYBUG_AVAILABLE = false
let LADYBUG_VERSION = null
let LADYBUG_STORAGE_VERSION = null

if (!isGraphEnabled(process.env) || process.env.DISABLE_LADYBUG === '1') {
  // Explicitly disabled; skip native addon load completely.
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

export function createGraphStore({ dbPath, bufferPoolMb, readOnly = false } = {}) {
  if (!LADYBUG_AVAILABLE || !isGraphEnabled(process.env)) {
    return null
  }

  const resolvedPath = resolveGraphDbPath(dbPath, process.env)
  const clampedMb = clampBufferPoolMb(bufferPoolMb ?? process.env.GRAPH_BUFFER_POOL_MB)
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
  // Slots 5, 7, 8, 10 default to null in database.js so engine defaults apply without coercion.
  const db = new lbug.Database(
    resolvedPath,
    bufferManagerSize,
    true,
    isReadOnly,
    null,
    false,
    null,
    null,
    true,
    null
  )
  const conn = new lbug.Connection(db)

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
      const readers = readerQueue.splice(0)
      for (const r of readers) r()
    }
    notifyIdleIfReady()
  }

  async function acquireRead() {
    while (true) {
      if (closed || closing) {
        throw new Error('Graph store is closed')
      }
      if (!writerActive && pendingWriters === 0) {
        activeReaders++
        return
      }
      await new Promise((resolveWait) => readerQueue.push(resolveWait))
    }
  }

  function releaseRead() {
    activeReaders--
    if (activeReaders === 0) {
      if (drainWaiters.length > 0) {
        const waiters = drainWaiters.splice(0)
        for (const w of waiters) w()
      }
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

  async function executeRaw(cypher, params, collectRows) {
    let stmt = null
    let res = null
    try {
      if (hasParams(params)) {
        const plainParams = { ...params }
        stmt = await conn.prepare(cypher)
        if (!stmt.isSuccess()) {
          throw new Error(stmt.getErrorMessage() || 'Failed to prepare Cypher statement')
        }
        res = await conn.execute(stmt, plainParams)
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
      if (typeof stmt?.close === 'function') {
        stmt.close()
      }
    }
  }

  // Barrier-scoped handle passed to withWriteBarrier(fn) — bypasses outer read barrier to avoid deadlock.
  const txHandle = Object.freeze({
    async query(cypher, params) {
      return executeRaw(cypher, params, true)
    },
    async exec(cypher, params) {
      await executeRaw(cypher, params, false)
    },
  })

  const store = {
    dbPath: resolvedPath,
    bufferPoolMb: clampedMb,
    readOnly: isReadOnly,

    get closed() {
      return closed
    },

    async query(cypher, params) {
      await acquireRead()
      try {
        return await executeRaw(cypher, params, true)
      } finally {
        releaseRead()
      }
    },

    async withWriteBarrier(fn, { transactional = true } = {}) {
      if (typeof fn !== 'function') {
        throw new Error('withWriteBarrier requires a callback function')
      }
      await acquireWrite()
      try {
        if (transactional) {
          await executeRaw('BEGIN TRANSACTION', null, false)
          let result
          try {
            result = await fn(txHandle)
            await executeRaw('COMMIT', null, false)
          } catch (err) {
            try {
              await executeRaw('ROLLBACK', null, false)
            } catch {
              // Preserve the original failure error
            }
            throw err
          }
          await executeRaw('CHECKPOINT', null, false)
          return result
        }
        const result = await fn(txHandle)
        await executeRaw('CHECKPOINT', null, false)
        return result
      } finally {
        releaseWrite()
      }
    },

    async foldLog() {
      await acquireWrite()
      try {
        await executeRaw('CHECKPOINT', null, false)
      } finally {
        releaseWrite()
      }
    },

    async applySchema() {
      return store.withWriteBarrier((tx) => applyGraphSchema(tx), { transactional: false })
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
        try {
          await conn.close()
        } finally {
          try {
            await db.close()
          } finally {
            closed = true
            deregisterStore(canonicalPath, store)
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

async function performOnDiskRebuild(resolvedPath, canonicalPath, opts) {
  assertSafeRebuildTarget(canonicalPath, process.env)

  const openHandles = activeStoresByPath.get(canonicalPath)
  if (openHandles && openHandles.size > 0) {
    await Promise.all([...openHandles].map((handle) => handle.close()))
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

  const fresh = createGraphStore({ ...opts, dbPath: resolvedPath, readOnly: false })
  if (!fresh) return null
  await fresh.applySchema()
  return fresh
}

export async function rebuildGraphStore(dbPath, opts = {}) {
  if (!LADYBUG_AVAILABLE || !isGraphEnabled(process.env)) {
    return null
  }
  if (opts?.readOnly === true) {
    throw new Error('rebuildGraphStore cannot be called with readOnly: true')
  }

  const resolvedPath = resolveGraphDbPath(dbPath, process.env)
  if (resolvedPath === ':memory:') {
    const memStore = createGraphStore({ ...opts, dbPath: ':memory:', readOnly: false })
    if (!memStore) return null
    await memStore.applySchema()
    return memStore
  }

  const canonicalPath = resolve(resolvedPath)
  const prev = rebuildQueuesByPath.get(canonicalPath) || Promise.resolve()
  const next = prev
    .catch(() => {})
    .then(() => performOnDiskRebuild(resolvedPath, canonicalPath, opts))

  rebuildQueuesByPath.set(canonicalPath, next)
  try {
    return await next
  } finally {
    if (rebuildQueuesByPath.get(canonicalPath) === next) {
      rebuildQueuesByPath.delete(canonicalPath)
    }
  }
}
