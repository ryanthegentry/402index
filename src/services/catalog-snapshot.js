import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, rename, stat, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Transform } from 'node:stream'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { createGzip } from 'node:zlib'
import db from '../db.js'
import { API_COLUMNS, buildSelectClause, enrichApiServiceRows } from '../queries/services.js'
import { hasTable } from '../queries/graph-search.js'
import { LISTED } from './visibility.js'
import { isEnvDisabled } from '../aggregators/watchdog.js'

export const CATALOG_SNAPSHOT_JOB_NAME = 'catalog.snapshot'
export const DEFAULT_CATALOG_SNAPSHOT_INTERVAL_MS = 3_600_000
export const DEFAULT_CATALOG_SNAPSHOT_CHUNK_ROWS = 1_000

let currentSnapshot = null
let tmpSeq = 0

function parseIntervalMs(raw, fallback) {
  if (raw === undefined || raw === null || typeof raw === 'boolean') return fallback
  const trimmed = String(raw).trim()
  if (trimmed === '') return fallback
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed) || parsed < 0) return fallback
  return Math.trunc(parsed)
}

/**
 * Resolve storage mode, target path, enabled flag, and interval for the bulk catalog snapshot.
 * Uses an in-memory Buffer when `database.name === ':memory:'` and CATALOG_SNAPSHOT_PATH is unset;
 * otherwise writes atomically to CATALOG_SNAPSHOT_PATH defaulting to `os.tmpdir()/catalog-snapshot.jsonl.gz`.
 */
export function resolveCatalogSnapshotConfig(env = process.env, database = db) {
  const intervalMs = parseIntervalMs(env?.CATALOG_SNAPSHOT_INTERVAL_MS, DEFAULT_CATALOG_SNAPSHOT_INTERVAL_MS)
  const enabled = !isEnvDisabled(env?.CATALOG_SNAPSHOT_ENABLED) && intervalMs > 0
  const explicitPath = typeof env?.CATALOG_SNAPSHOT_PATH === 'string' && env.CATALOG_SNAPSHOT_PATH.trim()
    ? env.CATALOG_SNAPSHOT_PATH.trim()
    : null

  if (!explicitPath && database?.name === ':memory:') {
    return {
      enabled,
      intervalMs,
      mode: 'buffer',
      filePath: null,
    }
  }

  return {
    enabled,
    intervalMs,
    mode: 'file',
    filePath: explicitPath || join(tmpdir(), 'catalog-snapshot.jsonl.gz'),
  }
}

/** Current published snapshot metadata (or null before first build completes). */
export function getCatalogSnapshot() {
  return currentSnapshot
}

/** Test-only: clear published snapshot state. */
export function resetCatalogSnapshotState() {
  currentSnapshot = null
}

function waitForStreamClose(stream) {
  if (!stream || stream.closed) return Promise.resolve()
  return new Promise((resolve) => {
    stream.once('close', resolve)
  })
}

async function writeWithBackpressure(stream, chunk, shouldStop) {
  if (shouldStop()) return false
  if (stream.write(chunk)) return true
  await new Promise((resolve, reject) => {
    const cleanup = () => {
      stream.off('drain', onDrain)
      stream.off('error', onError)
      stream.off('close', onClose)
    }
    const onDrain = () => { cleanup(); resolve() }
    const onError = (err) => { cleanup(); reject(err) }
    const onClose = () => { cleanup(); resolve() }
    stream.once('drain', onDrain)
    stream.once('error', onError)
    stream.once('close', onClose)
  })
  return !shouldStop()
}

/**
 * Build a gzipped NDJSON snapshot of all LISTED services (API_COLUMNS only) in bounded
 * rowid chunks, yielding via setImmediate between chunks and checking cooperative abort.
 */
export async function buildCatalogSnapshotAsync(database = db, opts = {}) {
  const {
    chunkRows = DEFAULT_CATALOG_SNAPSHOT_CHUNK_ROWS,
    shouldAbort,
    env = process.env,
    filePath: overrideFilePath,
    mode: overrideMode,
    createWriteStreamFn = createWriteStream,
  } = opts

  const isAborted = () => Boolean(shouldAbort?.() || database?.open === false)
  if (isAborted()) return { aborted: true }

  const effectiveChunkRows = Number.isFinite(chunkRows) && chunkRows >= 1
    ? Math.trunc(chunkRows)
    : DEFAULT_CATALOG_SNAPSHOT_CHUNK_ROWS

  const config = resolveCatalogSnapshotConfig(env, database)
  const targetPath = typeof overrideFilePath === 'string' && overrideFilePath.trim()
    ? overrideFilePath.trim()
    : config.filePath
  const mode = overrideMode || (overrideFilePath ? 'file' : config.mode)

  const hash = createHash('sha256')
  const gzip = createGzip()
  const streams = [gzip]
  let streamError = null
  const onStreamError = (err) => {
    if (!streamError) streamError = err
    for (const s of streams) {
      if (s && !s.destroyed) s.destroy()
    }
  }
  gzip.on('error', onStreamError)

  const chunks = []
  let hasher = null
  let fileStream = null
  let tmpPath = null
  let renamed = false
  let completed = false
  let finishPromise = null
  let closedPromises = []

  if (mode === 'file') {
    await mkdir(dirname(targetPath), { recursive: true })
    if (isAborted()) {
      gzip.destroy()
      return { aborted: true }
    }
    tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${++tmpSeq}`
    hasher = new Transform({
      transform(chunk, _enc, cb) {
        hash.update(chunk)
        cb(null, chunk)
      },
    })
    fileStream = createWriteStreamFn(tmpPath)
    hasher.on('error', onStreamError)
    fileStream.on('error', onStreamError)
    streams.push(hasher, fileStream)
    closedPromises = [
      waitForStreamClose(gzip),
      waitForStreamClose(hasher),
      waitForStreamClose(fileStream),
    ]
    finishPromise = new Promise((resolve, reject) => {
      const cleanup = () => {
        fileStream.off('finish', onFinish)
        fileStream.off('error', onErr)
        fileStream.off('close', onClose)
      }
      const onFinish = () => { cleanup(); resolve() }
      const onErr = (err) => { cleanup(); reject(err) }
      const onClose = () => {
        cleanup()
        if (streamError) reject(streamError)
        else resolve()
      }
      fileStream.once('finish', onFinish)
      fileStream.once('error', onErr)
      fileStream.once('close', onClose)
    })
    gzip.pipe(hasher).pipe(fileStream)
  } else {
    closedPromises = [waitForStreamClose(gzip)]
    gzip.on('data', (chunk) => {
      hash.update(chunk)
      chunks.push(chunk)
    })
    finishPromise = new Promise((resolve, reject) => {
      const cleanup = () => {
        gzip.off('end', onEnd)
        gzip.off('error', onErr)
        gzip.off('close', onClose)
      }
      const onEnd = () => { cleanup(); resolve() }
      const onErr = (err) => { cleanup(); reject(err) }
      const onClose = () => {
        cleanup()
        if (streamError) reject(streamError)
        else resolve()
      }
      gzip.once('end', onEnd)
      gzip.once('error', onErr)
      gzip.once('close', onClose)
    })
  }

  // Prevent unhandled rejection if we exit early before awaiting finishPromise
  finishPromise.catch(() => {})

  try {
    const hasGraphScores = hasTable(database, 'graph_endpoint_scores')
    const selectClause = buildSelectClause(database, API_COLUMNS, false)
    const bounds = database.prepare('SELECT MIN(rowid) AS lo, MAX(rowid) AS hi FROM services').get()
    const chunkStmt = database.prepare(`
      SELECT ${selectClause}
      FROM services NOT INDEXED
      WHERE rowid > ? AND rowid <= ? AND ${LISTED}
      ORDER BY rowid ASC
    `)

    let rowCount = 0
    for (let from = (bounds?.lo ?? 1) - 1; bounds?.hi != null && from < bounds.hi; from += effectiveChunkRows) {
      if (streamError) throw streamError
      if (isAborted()) return { aborted: true }

      const rows = chunkStmt.all(from, from + effectiveChunkRows)
      enrichApiServiceRows(database, rows, API_COLUMNS, hasGraphScores)
      for (const row of rows) {
        const line = `${JSON.stringify(row)}\n`
        const ok = await writeWithBackpressure(gzip, line, () => isAborted() || Boolean(streamError))
        if (streamError) throw streamError
        if (!ok || isAborted()) return { aborted: true }
        rowCount++
      }

      await nextTurn()
      if (streamError) throw streamError
      if (isAborted()) return { aborted: true }
    }

    gzip.end()
    await finishPromise
    if (streamError) throw streamError
    if (isAborted()) return { aborted: true }

    const etag = `"${hash.digest('hex')}"`
    const lastModified = new Date().toUTCString()

    if (mode === 'file') {
      await waitForStreamClose(fileStream)
      if (streamError) throw streamError
      if (isAborted()) return { aborted: true }

      const st = await stat(tmpPath)
      await rename(tmpPath, targetPath)
      renamed = true
      completed = true

      currentSnapshot = {
        mode: 'file',
        filePath: targetPath,
        ino: st.ino,
        byteLength: st.size,
        etag,
        lastModified,
        rowCount,
      }
      return currentSnapshot
    }

    const buffer = Buffer.concat(chunks)
    completed = true
    currentSnapshot = {
      mode: 'buffer',
      buffer,
      byteLength: buffer.length,
      etag,
      lastModified,
      rowCount,
    }
    return currentSnapshot
  } finally {
    if (!completed) {
      for (const s of streams) {
        if (s && !s.destroyed) s.destroy()
      }
      await Promise.allSettled(closedPromises)
    }
    if (tmpPath && !renamed) {
      await unlink(tmpPath).catch(() => {})
    }
  }
}
