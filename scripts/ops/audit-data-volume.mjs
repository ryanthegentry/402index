#!/usr/bin/env node
/**
 * Read-only /data volume & SQLite space audit CLI.
 *
 * Accounts for filesystem usage (via fs.statfsSync), recursive directory entries
 * (via fs.lstatSync without following symlinks), and SQLite header PRAGMAs + optional
 * dbstat per-table byte accounting — standalone and non-mutating.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'

function isUnderDataPath(targetPath) {
  const resolved = path.resolve(targetPath)
  if (resolved === '/data' || resolved.startsWith('/data/')) return true
  try {
    const real = fs.realpathSync(resolved)
    if (real === '/data' || real.startsWith('/data/')) return true
  } catch {
    // Path may not exist yet or be unreadable; lexical check above already applied.
  }
  return false
}

export function shouldScanTables(dbPath, { scanTables = false } = {}) {
  if (scanTables) return true
  return !isUnderDataPath(dbPath)
}

function statEntryAllocatedBytes(st) {
  if (typeof st.blocks === 'number' && Number.isFinite(st.blocks)) {
    return st.blocks * 512
  }
  return st.size
}

function entryType(st) {
  if (st.isSymbolicLink()) return 'symlink'
  if (st.isDirectory()) return 'directory'
  if (st.isFile()) return 'file'
  return 'other'
}

function walkDirectory(rootDir) {
  let sizeBytes = 0
  let allocatedBytes = 0
  let fileCount = 0
  let dirCount = 0
  let symlinkCount = 0
  const errors = []
  const topLevel = []

  function walkSubtree(dirPath, acc) {
    let entries
    try {
      entries = fs.readdirSync(dirPath)
    } catch (err) {
      errors.push({ path: dirPath, code: err.code || 'ERR', message: err.message })
      return
    }

    for (const name of entries) {
      const fullPath = path.join(dirPath, name)
      let st
      try {
        st = fs.lstatSync(fullPath)
      } catch (err) {
        errors.push({ path: fullPath, code: err.code || 'ERR', message: err.message })
        continue
      }

      const alloc = statEntryAllocatedBytes(st)
      if (st.isSymbolicLink()) {
        symlinkCount++
        acc.size_bytes += st.size
        acc.allocated_bytes += alloc
        acc.entry_count++
      } else if (st.isDirectory()) {
        dirCount++
        acc.allocated_bytes += alloc
        acc.entry_count++
        walkSubtree(fullPath, acc)
      } else {
        fileCount++
        acc.size_bytes += st.size
        acc.allocated_bytes += alloc
        acc.entry_count++
      }
    }
  }

  let rootEntries
  try {
    rootEntries = fs.readdirSync(rootDir)
  } catch (err) {
    errors.push({ path: rootDir, code: err.code || 'ERR', message: err.message })
    return {
      size_bytes: 0,
      allocated_bytes: 0,
      file_count: 0,
      dir_count: 0,
      symlink_count: 0,
      top_level: [],
      errors,
    }
  }

  for (const name of rootEntries) {
    const fullPath = path.join(rootDir, name)
    let st
    try {
      st = fs.lstatSync(fullPath)
    } catch (err) {
      errors.push({ path: fullPath, code: err.code || 'ERR', message: err.message })
      continue
    }

    const type = entryType(st)
    const alloc = statEntryAllocatedBytes(st)
    const acc = {
      name,
      type,
      size_bytes: st.isDirectory() ? 0 : st.size,
      allocated_bytes: alloc,
      entry_count: 1,
    }

    if (st.isSymbolicLink()) {
      symlinkCount++
    } else if (st.isDirectory()) {
      dirCount++
      walkSubtree(fullPath, acc)
    } else {
      fileCount++
    }

    sizeBytes += acc.size_bytes
    allocatedBytes += acc.allocated_bytes
    topLevel.push(acc)
  }

  topLevel.sort((a, b) => b.allocated_bytes - a.allocated_bytes || b.size_bytes - a.size_bytes)

  return {
    size_bytes: sizeBytes,
    allocated_bytes: allocatedBytes,
    file_count: fileCount,
    dir_count: dirCount,
    symlink_count: symlinkCount,
    top_level: topLevel,
    errors,
  }
}

function readFilesystemStats(dataDir) {
  const st = fs.statfsSync(dataDir)
  const bsize = Number(st.bsize)
  const totalBytes = Number(st.blocks) * bsize
  const freeBytes = Number(st.bfree) * bsize
  const availableBytes = Number(st.bavail) * bsize
  const usedBytes = Math.max(0, totalBytes - freeBytes)
  const reservedBytes = Math.max(0, freeBytes - availableBytes)

  return {
    total_bytes: totalBytes,
    used_bytes: usedBytes,
    free_bytes: freeBytes,
    available_bytes: availableBytes,
    reserved_bytes: reservedBytes,
  }
}

function inspectSqlite(dbPath, { scanTables = false } = {}) {
  let conn = null
  try {
    conn = new Database(dbPath, { readonly: true, fileMustExist: true })
    conn.pragma('busy_timeout = 5000')

    const pageCount = conn.pragma('page_count', { simple: true })
    const pageSize = conn.pragma('page_size', { simple: true })
    const freelistCount = conn.pragma('freelist_count', { simple: true })
    const journalMode = conn.pragma('journal_mode', { simple: true })
    const autoVacuum = conn.pragma('auto_vacuum', { simple: true })

    let tables = null
    let tablesSkippedReason = null
    if (shouldScanTables(dbPath, { scanTables })) {
      tables = conn.prepare(`
        SELECT name, COUNT(*) AS pages, SUM(pgsize) AS bytes, SUM(unused) AS unused_bytes
        FROM dbstat
        GROUP BY name
        ORDER BY bytes DESC
      `).all()
    } else {
      tablesSkippedReason = 'Skipped full dbstat scan on /data by default to avoid read contention; pass --scan-tables to opt in'
    }

    return {
      sqlite: {
        path: dbPath,
        page_count: pageCount,
        page_size: pageSize,
        db_size_bytes: pageCount * pageSize,
        freelist_count: freelistCount,
        freelist_bytes: freelistCount * pageSize,
        journal_mode: journalMode,
        auto_vacuum: autoVacuum,
        tables,
        tables_skipped_reason: tablesSkippedReason,
      },
      sqlite_error: null,
    }
  } catch (err) {
    return {
      sqlite: null,
      sqlite_error: err?.message || String(err),
    }
  } finally {
    if (conn) {
      try { conn.close() } catch {}
    }
  }
}

function resolveDefaultDbPath(dataDir, env = process.env) {
  const envPath = typeof env?.DB_PATH === 'string' ? env.DB_PATH.trim() : ''
  if (envPath && envPath !== ':memory:' && !/^file::memory:/i.test(envPath)) {
    return envPath
  }
  return path.join(dataDir, '402index.db')
}

export function auditDataVolume({
  dataDir = '/data',
  dbPath = null,
  scanTables = false,
  env = process.env,
} = {}) {
  const resolvedDataDir = path.resolve(dataDir)
  const resolvedDbPath = dbPath ? path.resolve(dbPath) : resolveDefaultDbPath(resolvedDataDir, env)

  const filesystem = readFilesystemStats(resolvedDataDir)
  const directory = walkDirectory(resolvedDataDir)
  const unaccountedBytes = filesystem.used_bytes - directory.allocated_bytes
  const { sqlite, sqlite_error } = inspectSqlite(resolvedDbPath, { scanTables })

  return {
    audited_at: new Date().toISOString(),
    data_dir: resolvedDataDir,
    filesystem,
    directory,
    unaccounted_bytes: unaccountedBytes,
    sqlite,
    sqlite_error,
  }
}

function parseArgs(argv) {
  let dataDir = '/data'
  let dbPath = null
  let scanTables = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--data-dir' && argv[i + 1]) {
      dataDir = argv[++i]
    } else if (arg === '--db' && argv[i + 1]) {
      dbPath = argv[++i]
    } else if (arg === '--scan-tables') {
      scanTables = true
    }
  }

  return { dataDir, dbPath, scanTables }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2))
  const report = auditDataVolume(opts)
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
}
