import fs from 'node:fs'
import path from 'node:path'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import Database from 'better-sqlite3'

const WARMUP_CHUNK_BYTES = 4 * 1024 * 1024 // 4 MiB reusable buffer
const DEFAULT_WORKER_TIMEOUT_MS = 10 * 60_000

function assertNotUnderData(targetPath, label) {
  const resolved = path.resolve(targetPath)
  if (resolved === '/data' || resolved.startsWith('/data/')) {
    throw new Error(`Refusing to write ${label} under /data (${resolved})`)
  }
}

/**
 * Synchronous two-pass warm-up snapshot and integrity check.
 * Designed to run inside a dedicated worker_threads Worker so the main Express
 * event loop is never blocked and concurrent SQLite writes never self-deadlock.
 *
 * Pass 1: Unlocked sequential read of dbPath using a reusable 4 MiB buffer to warm OS page cache.
 * Pass 2: Readonly SQLite connection asserting journal_mode === 'delete', acquiring a SHARED lock
 *         via BEGIN + SELECT COUNT(*) FROM sqlite_master, copying dbPath -> snapshotPath, and
 *         releasing the lock (COMMIT / ROLLBACK) and closing in finally.
 * Pass 3: Post-lock-release PRAGMA integrity_check on the snapshot copy.
 */
export function captureAndVerifySnapshotSync({
  dbPath,
  snapshotPath,
  copyFileSyncFn = fs.copyFileSync,
} = {}) {
  if (!dbPath || dbPath === ':memory:' || /^file::memory:/i.test(dbPath)) {
    throw new Error('Cannot snapshot an in-memory SQLite database')
  }
  if (!snapshotPath) {
    throw new Error('snapshotPath is required')
  }
  assertNotUnderData(snapshotPath, 'snapshot')

  // Pass 1: Page-cache warm-up (unlocked, constant 4 MiB buffer, no sh -c)
  const warmupStart = Date.now()
  const buf = Buffer.allocUnsafe(WARMUP_CHUNK_BYTES)
  const fd = fs.openSync(dbPath, 'r')
  try {
    while (fs.readSync(fd, buf, 0, WARMUP_CHUNK_BYTES, null) > 0) {
      // sequential read warms page cache
    }
  } finally {
    fs.closeSync(fd)
  }
  const warmupMs = Date.now() - warmupStart

  // Pass 2: Consistent SHARED-locked copy
  const src = new Database(dbPath, { readonly: true, fileMustExist: true })
  let lockHeldMs = 0
  let inTxn = false
  try {
    src.pragma('busy_timeout = 5000')
    const journalMode = String(src.pragma('journal_mode', { simple: true }) || '').toLowerCase()
    if (journalMode !== 'delete') {
      throw new Error(`Expected journal_mode=delete before snapshot, got ${journalMode || 'unknown'}`)
    }

    const lockStart = Date.now()
    src.exec('BEGIN')
    inTxn = true
    src.prepare('SELECT COUNT(*) FROM sqlite_master').get() // acquires SHARED lock
    copyFileSyncFn(dbPath, snapshotPath)
    src.exec('COMMIT')
    inTxn = false
    lockHeldMs = Date.now() - lockStart
  } catch (err) {
    if (inTxn) {
      try { src.exec('ROLLBACK') } catch {}
    }
    throw err
  } finally {
    try { src.close() } catch {}
  }

  // Pass 3: Integrity verification (after SHARED lock is released)
  const integrityStart = Date.now()
  const snap = new Database(snapshotPath, { readonly: true, fileMustExist: true })
  try {
    const rows = snap.pragma('integrity_check')
    if (!Array.isArray(rows) || rows.length !== 1 || rows[0]?.integrity_check !== 'ok') {
      const detail = Array.isArray(rows)
        ? rows.slice(0, 3).map(r => r?.integrity_check ?? String(r)).join('; ')
        : String(rows)
      throw new Error(`Snapshot integrity_check failed: ${detail}`)
    }
  } finally {
    try { snap.close() } catch {}
  }
  const integrityMs = Date.now() - integrityStart
  const snapshotBytes = fs.statSync(snapshotPath).size

  return { snapshotBytes, warmupMs, lockHeldMs, integrityMs }
}

/**
 * Execute captureAndVerifySnapshotSync inside a dedicated node:worker_threads Worker
 * with a bounded timeout that calls worker.terminate() on expiry.
 */
export function runSnapshotInWorker({
  dbPath,
  snapshotPath,
  timeoutMs = DEFAULT_WORKER_TIMEOUT_MS,
} = {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./backup-snapshot-worker.js', import.meta.url), {
      workerData: { dbPath, snapshotPath },
    })

    let settled = false
    const finish = (err, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve(value)
    }

    const timer = setTimeout(() => {
      const err = new Error(`Snapshot worker timed out after ${timeoutMs}ms`)
      err.code = 'ETIMEDOUT'
      worker.terminate().catch(() => {})
      finish(err)
    }, timeoutMs)
    timer.unref?.()

    worker.on('message', (msg) => {
      if (msg && msg.ok) {
        finish(null, msg.result)
      } else {
        const err = new Error(msg?.error || 'Snapshot worker failed')
        if (msg?.code) err.code = msg.code
        finish(err)
      }
    })

    worker.on('error', (err) => {
      finish(err)
    })

    worker.on('exit', (code) => {
      if (!settled) {
        finish(new Error(`Snapshot worker exited unexpectedly with code ${code}`))
      }
    })
  })
}

if (!isMainThread && parentPort) {
  try {
    const result = captureAndVerifySnapshotSync(workerData || {})
    parentPort.postMessage({ ok: true, result })
  } catch (err) {
    parentPort.postMessage({
      ok: false,
      error: err?.message || String(err),
      code: err?.code || null,
    })
  }
}
