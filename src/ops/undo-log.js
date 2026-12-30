/**
 * Two-phase atomic, rotated undo log and FK-safe targeted rollback for the 402index janitor.
 *
 * Pure module with explicit database injection:
 * - MUST NOT import src/db.js or src/services/job-lock.js
 * - Creates undoDir lazily only when writing an undo file
 * - Enforces strict batchId validation, resolved-path containment, symlink refusal,
 *   same-mount atomic temp-file writes (fsync + rename), and sanitized error messages
 */

import {
  constants as fsConstants,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'

export const UNDO_LOG_VERSION = 1
export const DEFAULT_UNDO_DIR = '/data/ops/janitor'
export const DEFAULT_UNDO_MAX_FILES = 100
export const MIN_UNDO_MAX_FILES = 1
export const MAX_UNDO_MAX_FILES = 10_000

export const BATCH_ID_PATTERN = /^[a-zA-Z0-9_-]{1,80}$/
export const APPLIED_SUFFIX = '.applied.json'

export const JANITOR_OWNED_SERVICE_COLUMNS = Object.freeze([
  'status',
  'approval_reason',
  'is_template',
  'janitor_flagged_template',
])

export class UndoLogError extends Error {
  constructor(code, statusCode, message) {
    super(message)
    this.name = 'UndoLogError'
    this.code = code
    this.statusCode = statusCode
  }
}

export function isValidBatchId(batchId) {
  return typeof batchId === 'string' && BATCH_ID_PATTERN.test(batchId)
}

export function parseUndoMaxFiles(raw, fallback = DEFAULT_UNDO_MAX_FILES) {
  if (raw === undefined || raw === null || raw === '') return fallback
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim())
  if (!Number.isFinite(n)) return fallback
  const intVal = Math.trunc(n)
  if (intVal < MIN_UNDO_MAX_FILES) return MIN_UNDO_MAX_FILES
  if (intVal > MAX_UNDO_MAX_FILES) return MAX_UNDO_MAX_FILES
  return intVal
}

export function resolveUndoDir(options = {}, env = process.env) {
  const fromOpts = options?.undoDir
  if (typeof fromOpts === 'string' && fromOpts.trim()) {
    return resolve(fromOpts.trim())
  }
  const fromEnv = env?.JANITOR_UNDO_DIR
  if (typeof fromEnv === 'string' && fromEnv.trim()) {
    return resolve(fromEnv.trim())
  }
  return resolve(DEFAULT_UNDO_DIR)
}

function assertValidBatchId(batchId) {
  if (!isValidBatchId(batchId)) {
    throw new UndoLogError(
      'INVALID_BATCH_ID',
      400,
      'Invalid batchId: must match ^[a-zA-Z0-9_-]{1,80}$'
    )
  }
}

function resolveBatchFilePath(undoDir, batchId) {
  assertValidBatchId(batchId)
  const resolvedDir = resolve(undoDir)
  const filename = `${batchId}${APPLIED_SUFFIX}`
  const targetPath = resolve(resolvedDir, filename)
  if (dirname(targetPath) !== resolvedDir || !targetPath.startsWith(resolvedDir + sep)) {
    throw new UndoLogError('INVALID_BATCH_ID', 400, 'Batch path escaped undo directory')
  }
  return { resolvedDir, targetPath, filename }
}

function assertDirNotSymlink(resolvedDir, { mustExist = false } = {}) {
  let st
  try {
    st = lstatSync(resolvedDir)
  } catch (err) {
    if (err?.code === 'ENOENT') {
      if (mustExist) {
        throw new UndoLogError('BATCH_NOT_FOUND', 404, 'Undo log not found for batch')
      }
      return false
    }
    throw new UndoLogError('UNDO_DIR_ERROR', 500, 'Unable to inspect undo log directory')
  }
  if (st.isSymbolicLink()) {
    throw new UndoLogError('SYMLINK_REJECTED', 400, 'Refusing symlink for undo log directory')
  }
  if (!st.isDirectory()) {
    throw new UndoLogError('UNDO_DIR_ERROR', 500, 'Undo log path is not a directory')
  }
  return true
}

function ensureUndoDirForWrite(resolvedDir) {
  const exists = assertDirNotSymlink(resolvedDir, { mustExist: false })
  if (!exists) {
    try {
      mkdirSync(resolvedDir, { recursive: true, mode: 0o700 })
    } catch {
      throw new UndoLogError('UNDO_DIR_ERROR', 500, 'Failed to create undo log directory')
    }
    assertDirNotSymlink(resolvedDir, { mustExist: true })
  }
}

function assertTargetNotSymlink(targetPath, { mustExist = false } = {}) {
  let st
  try {
    st = lstatSync(targetPath)
  } catch (err) {
    if (err?.code === 'ENOENT') {
      if (mustExist) {
        throw new UndoLogError('BATCH_NOT_FOUND', 404, 'Undo log not found for batch')
      }
      return null
    }
    throw new UndoLogError('UNDO_IO_ERROR', 500, 'Unable to inspect undo log file')
  }
  if (st.isSymbolicLink()) {
    throw new UndoLogError('SYMLINK_REJECTED', 400, 'Refusing symlink for undo log file')
  }
  if (!st.isFile()) {
    throw new UndoLogError('INVALID_UNDO_LOG', 400, 'Undo log target is not a regular file')
  }
  return st
}

function writeJsonAtomically(resolvedDir, targetPath, batchId, payload) {
  ensureUndoDirForWrite(resolvedDir)
  assertTargetNotSymlink(targetPath, { mustExist: false })

  const serialized = JSON.stringify(payload, null, 2) + '\n'
  const buf = Buffer.from(serialized, 'utf8')
  const tmpPath = resolve(resolvedDir, `.tmp-${batchId}-${process.pid}-${randomUUID()}.json`)
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW || 0)

  let fd = null
  let renamed = false
  try {
    fd = openSync(tmpPath, flags, 0o600)
    let offset = 0
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset)
    }
    fsyncSync(fd)
    closeSync(fd)
    fd = null

    // Re-check target right before rename to close symlink race window
    assertTargetNotSymlink(targetPath, { mustExist: false })
    renameSync(tmpPath, targetPath)
    renamed = true
  } catch (err) {
    if (err instanceof UndoLogError) throw err
    throw new UndoLogError('UNDO_WRITE_FAILED', 500, 'Failed to write undo log atomically')
  } finally {
    if (fd !== null) {
      try { closeSync(fd) } catch {}
    }
    if (!renamed) {
      try { unlinkSync(tmpPath) } catch {}
    }
  }
}

function normalizeMutations(rawMutations) {
  const m = rawMutations && typeof rawMutations === 'object' ? rawMutations : {}
  return {
    services: Array.isArray(m.services) ? m.services : [],
    endpoint_capabilities: Array.isArray(m.endpoint_capabilities) ? m.endpoint_capabilities : [],
    fallback_edges: Array.isArray(m.fallback_edges) ? m.fallback_edges : [],
  }
}

function sanitizeShortText(text, maxLen = 200) {
  if (text === undefined || text === null) return null
  const str = String(text)
    .replace(/(?:\/[^\s:'",)]+){2,}/g, '[path]')
    .replace(/[\r\n]+/g, ' ')
    .trim()
  if (!str) return null
  return str.length > maxLen ? str.slice(0, maxLen) : str
}

export function readUndoLog(batchId, options = {}) {
  const undoDir = resolveUndoDir(options, options?.env)
  const { resolvedDir, targetPath } = resolveBatchFilePath(undoDir, batchId)
  assertDirNotSymlink(resolvedDir, { mustExist: true })
  assertTargetNotSymlink(targetPath, { mustExist: true })

  let raw
  try {
    raw = readFileSync(targetPath, 'utf8')
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new UndoLogError('BATCH_NOT_FOUND', 404, 'Undo log not found for batch')
    }
    throw new UndoLogError('UNDO_READ_FAILED', 500, 'Failed to read undo log')
  }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new UndoLogError('INVALID_UNDO_LOG', 500, 'Undo log contains invalid JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new UndoLogError('INVALID_UNDO_LOG', 500, 'Undo log root must be a JSON object')
  }
  return parsed
}

function clampListBatchesLimit(raw, fallback = 50) {
  if (raw === undefined || raw === null || raw === '') return fallback
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim())
  if (!Number.isFinite(n)) return fallback
  const intVal = Math.trunc(n)
  if (intVal < 1) return 1
  if (intVal > 200) return 200
  return intVal
}

function readRegularJsonNoFollow(fullPath) {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0)
  let fd = null
  try {
    fd = openSync(fullPath, flags)
    const raw = readFileSync(fd, 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null
    }
    return parsed
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try { closeSync(fd) } catch {}
    }
  }
}

/**
 * Pure read-only lister for undo batch metadata summaries.
 * - Never calls mkdirSync; returns empty result when undoDir does not exist
 * - Refuses symlinked undoDir via SYMLINK_REJECTED (400)
 * - Skips symlinks, non-regular files, invalid batchIds, corrupt JSON, and concurrently unlinked files
 * - Sorts by mtimeMs DESC (tie-break batchId DESC) BEFORE reading contents so reads are bounded by limit
 * - Never returns raw mutations arrays, filenames, or host paths
 */
export function listUndoBatches({ undoDir, limit = 50, env = process.env } = {}) {
  const clampedLimit = clampListBatchesLimit(limit, 50)
  const resolvedDir = resolveUndoDir({ undoDir }, env)

  const exists = assertDirNotSymlink(resolvedDir, { mustExist: false })
  if (!exists) {
    return { batches: [], total: 0, limit: clampedLimit }
  }

  let names
  try {
    names = readdirSync(resolvedDir)
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { batches: [], total: 0, limit: clampedLimit }
    }
    throw new UndoLogError('UNDO_DIR_ERROR', 500, 'Failed to read undo log directory')
  }

  const candidates = []
  for (const name of names) {
    if (!name.endsWith(APPLIED_SUFFIX)) continue
    const batchId = name.slice(0, -APPLIED_SUFFIX.length)
    if (!isValidBatchId(batchId)) continue
    const fullPath = resolve(resolvedDir, name)
    if (dirname(fullPath) !== resolvedDir || !fullPath.startsWith(resolvedDir + sep)) continue

    let st
    try {
      st = lstatSync(fullPath)
    } catch {
      continue
    }
    if (st.isSymbolicLink() || !st.isFile()) continue
    candidates.push({ batchId, fullPath, mtimeMs: st.mtimeMs })
  }

  candidates.sort((a, b) => {
    if (a.mtimeMs !== b.mtimeMs) return b.mtimeMs - a.mtimeMs
    return b.batchId > a.batchId ? 1 : b.batchId < a.batchId ? -1 : 0
  })

  const batches = []
  let skippedInvalid = 0
  for (const entry of candidates) {
    if (batches.length >= clampedLimit) break
    const parsed = readRegularJsonNoFollow(entry.fullPath)
    if (!parsed) {
      skippedInvalid += 1
      continue
    }
    const mutations = normalizeMutations(parsed.mutations)
    batches.push({
      batch_id: typeof parsed.batch_id === 'string' && isValidBatchId(parsed.batch_id)
        ? parsed.batch_id
        : entry.batchId,
      state: typeof parsed.state === 'string'
        ? (sanitizeShortText(parsed.state, 40) || 'unknown')
        : 'unknown',
      kind: typeof parsed.kind === 'string' ? sanitizeShortText(parsed.kind, 60) : null,
      mode: typeof parsed.mode === 'string' ? sanitizeShortText(parsed.mode, 40) : null,
      created_at: typeof parsed.created_at === 'string' ? sanitizeShortText(parsed.created_at, 64) : null,
      committed_at: typeof parsed.committed_at === 'string' ? sanitizeShortText(parsed.committed_at, 64) : null,
      rolled_back_at: typeof parsed.rolled_back_at === 'string' ? sanitizeShortText(parsed.rolled_back_at, 64) : null,
      aborted_at: typeof parsed.aborted_at === 'string' ? sanitizeShortText(parsed.aborted_at, 64) : null,
      abort_reason: sanitizeShortText(parsed.abort_reason),
      mutation_counts: {
        services: mutations.services.length,
        endpoint_capabilities: mutations.endpoint_capabilities.length,
        fallback_edges: mutations.fallback_edges.length,
      },
    })
  }

  return {
    batches,
    total: Math.max(batches.length, candidates.length - skippedInvalid),
    limit: clampedLimit,
  }
}

export function writePendingUndoLog(record, options = {}) {
  if (!record || typeof record !== 'object') {
    throw new UndoLogError('INVALID_UNDO_LOG', 400, 'Undo log record must be an object')
  }
  const batchId = record.batch_id
  const undoDir = resolveUndoDir(options, options?.env)
  const { resolvedDir, targetPath } = resolveBatchFilePath(undoDir, batchId)

  const payload = {
    version: UNDO_LOG_VERSION,
    batch_id: batchId,
    state: 'pending',
    kind: typeof record.kind === 'string' ? record.kind : 'janitor_tick',
    mode: typeof record.mode === 'string' ? record.mode : 'tiered',
    created_at: typeof record.created_at === 'string' ? record.created_at : new Date().toISOString(),
    committed_at: null,
    rolled_back_at: null,
    aborted_at: null,
    abort_reason: null,
    mutations: normalizeMutations(record.mutations),
  }

  writeJsonAtomically(resolvedDir, targetPath, batchId, payload)
  return payload
}

export function rotateUndoLogs({ undoDir, maxFiles, preserveBatchId = null, env = process.env } = {}) {
  const resolvedDir = resolveUndoDir({ undoDir }, env)
  const cap = parseUndoMaxFiles(maxFiles ?? env?.JANITOR_UNDO_MAX_FILES, DEFAULT_UNDO_MAX_FILES)

  const exists = assertDirNotSymlink(resolvedDir, { mustExist: false })
  if (!exists) return { kept: 0, deleted: 0 }

  let names
  try {
    names = readdirSync(resolvedDir)
  } catch {
    throw new UndoLogError('UNDO_DIR_ERROR', 500, 'Failed to read undo log directory for rotation')
  }

  const preserveFilename = preserveBatchId && isValidBatchId(preserveBatchId)
    ? `${preserveBatchId}${APPLIED_SUFFIX}`
    : null

  const entries = []
  for (const name of names) {
    if (!name.endsWith(APPLIED_SUFFIX)) continue
    const fullPath = resolve(resolvedDir, name)
    if (dirname(fullPath) !== resolvedDir) continue
    let st
    try {
      st = lstatSync(fullPath)
    } catch {
      continue
    }
    if (st.isSymbolicLink() || !st.isFile()) continue
    entries.push({ name, fullPath, mtimeMs: st.mtimeMs })
  }

  entries.sort((a, b) => {
    if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs - b.mtimeMs
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  })

  let toDeleteCount = Math.max(0, entries.length - cap)
  let deleted = 0
  for (const entry of entries) {
    if (toDeleteCount <= 0) break
    if (preserveFilename && entry.name === preserveFilename) continue
    try {
      unlinkSync(entry.fullPath)
      deleted++
      toDeleteCount--
    } catch {
      // ignore concurrent unlink
    }
  }

  return { kept: entries.length - deleted, deleted }
}

export function markUndoLogCommitted(batchId, options = {}) {
  const undoDir = resolveUndoDir(options, options?.env)
  const { resolvedDir, targetPath } = resolveBatchFilePath(undoDir, batchId)
  const existing = readUndoLog(batchId, { undoDir, env: options?.env })

  const updated = {
    ...existing,
    version: UNDO_LOG_VERSION,
    batch_id: batchId,
    state: 'committed',
    committed_at: new Date().toISOString(),
  }

  writeJsonAtomically(resolvedDir, targetPath, batchId, updated)
  rotateUndoLogs({
    undoDir: resolvedDir,
    maxFiles: options?.maxFiles,
    preserveBatchId: batchId,
    env: options?.env,
  })
  return updated
}

export function markUndoLogAborted(batchId, reason = 'commit_failed', options = {}) {
  const undoDir = resolveUndoDir(options, options?.env)
  const { resolvedDir, targetPath } = resolveBatchFilePath(undoDir, batchId)
  const existing = readUndoLog(batchId, { undoDir, env: options?.env })

  const updated = {
    ...existing,
    version: UNDO_LOG_VERSION,
    batch_id: batchId,
    state: 'aborted',
    aborted_at: new Date().toISOString(),
    abort_reason: sanitizeShortText(reason) || 'commit_failed',
  }

  writeJsonAtomically(resolvedDir, targetPath, batchId, updated)
  return updated
}

function tableExists(database, tableName) {
  return Boolean(
    database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName)
  )
}

function inspectServiceProtection(database, serviceId, hasDomainClaims) {
  const row = database.prepare(`
    SELECT id, hostname, domain_verified, featured, source, provider_deleted
    FROM services
    WHERE id = ?
  `).get(serviceId)
  if (!row) return { skip: true, reason: 'missing' }
  if (Number(row.provider_deleted || 0) === 1) return { skip: true, reason: 'provider_deleted' }
  if (Number(row.domain_verified || 0) === 1) return { skip: true, reason: 'domain_verified' }
  if (Number(row.featured || 0) === 1) return { skip: true, reason: 'featured' }
  if (String(row.source || '') === 'exclusive') return { skip: true, reason: 'exclusive' }
  if (hasDomainClaims && row.hostname) {
    const claimed = database.prepare(
      "SELECT 1 FROM domain_claims WHERE domain = ? AND status = 'verified' LIMIT 1"
    ).get(row.hostname)
    if (claimed) return { skip: true, reason: 'domain_claim_verified' }
  }
  return { skip: false, row }
}

/**
 * Roll back a committed janitor batch inside a single BEGIN IMMEDIATE transaction.
 * Restores ONLY janitor-owned service columns (via targeted UPDATE, never INSERT OR REPLACE)
 * plus exact PK-keyed endpoint_capabilities and fallback_edges rows, skipping any row that
 * became protected or soft-deleted after commit.
 */
export function rollbackBatch(batchId, database, options = {}) {
  const undoDir = resolveUndoDir(options, options?.env)
  const { resolvedDir, targetPath } = resolveBatchFilePath(undoDir, batchId)
  const record = readUndoLog(batchId, { undoDir, env: options?.env })

  if (record.state === 'rolled_back') {
    throw new UndoLogError('ALREADY_ROLLED_BACK', 409, 'Batch has already been rolled back')
  }
  if (record.state !== 'committed') {
    throw new UndoLogError('BATCH_NOT_COMMITTED', 409, `Batch is not committed (state: ${String(record.state || 'unknown')})`)
  }
  if (!database || typeof database.prepare !== 'function' || typeof database.transaction !== 'function') {
    throw new UndoLogError('DB_UNAVAILABLE', 500, 'Database handle is unavailable for rollback')
  }

  const mutations = normalizeMutations(record.mutations)
  const restored = {
    services: 0,
    endpoint_capabilities: 0,
    fallback_edges: 0,
  }
  const skippedProtected = []

  const rollbackTxn = database.transaction(() => {
    const hasDomainClaims = tableExists(database, 'domain_claims')

    const updateServiceSql = hasDomainClaims
      ? `
        UPDATE services
        SET status = @status,
            approval_reason = @approval_reason,
            is_template = @is_template,
            janitor_flagged_template = @janitor_flagged_template,
            updated_at = datetime('now')
        WHERE id = @id
          AND COALESCE(domain_verified, 0) = 0
          AND COALESCE(featured, 0) = 0
          AND COALESCE(source, '') != 'exclusive'
          AND COALESCE(provider_deleted, 0) = 0
          AND (hostname IS NULL OR NOT EXISTS (
            SELECT 1 FROM domain_claims dc WHERE dc.domain = services.hostname AND dc.status = 'verified'
          ))
      `
      : `
        UPDATE services
        SET status = @status,
            approval_reason = @approval_reason,
            is_template = @is_template,
            janitor_flagged_template = @janitor_flagged_template,
            updated_at = datetime('now')
        WHERE id = @id
          AND COALESCE(domain_verified, 0) = 0
          AND COALESCE(featured, 0) = 0
          AND COALESCE(source, '') != 'exclusive'
          AND COALESCE(provider_deleted, 0) = 0
      `
    const updateServiceStmt = database.prepare(updateServiceSql)

    for (const m of mutations.services) {
      if (!m || typeof m.service_id !== 'string' || !m.before || typeof m.before !== 'object') {
        continue
      }
      const guard = inspectServiceProtection(database, m.service_id, hasDomainClaims)
      if (guard.skip) {
        skippedProtected.push({ table: 'services', service_id: m.service_id, reason: guard.reason })
        continue
      }

      const res = updateServiceStmt.run({
        id: m.service_id,
        status: m.before.status ?? null,
        approval_reason: m.before.approval_reason ?? null,
        is_template: m.before.is_template ?? 0,
        janitor_flagged_template: m.before.janitor_flagged_template ?? 0,
      })
      if (res.changes > 0) {
        restored.services += 1
      } else {
        skippedProtected.push({ table: 'services', service_id: m.service_id, reason: 'protected_or_missing' })
      }
    }

    const deleteCapStmt = database.prepare(
      'DELETE FROM endpoint_capabilities WHERE service_id = ? AND capability_slug = ?'
    )
    const upsertCapStmt = database.prepare(`
      INSERT INTO endpoint_capabilities (service_id, capability_slug, confidence, source, updated_at)
      VALUES (@service_id, @capability_slug, @confidence, @source, @updated_at)
      ON CONFLICT(service_id, capability_slug) DO UPDATE SET
        confidence = excluded.confidence,
        source = excluded.source,
        updated_at = excluded.updated_at
    `)

    for (const m of mutations.endpoint_capabilities) {
      if (!m || typeof m.service_id !== 'string' || typeof m.capability_slug !== 'string') {
        continue
      }
      const guard = inspectServiceProtection(database, m.service_id, hasDomainClaims)
      if (guard.skip) {
        skippedProtected.push({ table: 'endpoint_capabilities', service_id: m.service_id, reason: guard.reason })
        continue
      }

      if (m.before === null || m.before === undefined) {
        const res = deleteCapStmt.run(m.service_id, m.capability_slug)
        if (res.changes > 0) restored.endpoint_capabilities += 1
      } else {
        upsertCapStmt.run({
          service_id: m.service_id,
          capability_slug: m.capability_slug,
          confidence: m.before.confidence,
          source: m.before.source,
          updated_at: m.before.updated_at || new Date().toISOString(),
        })
        restored.endpoint_capabilities += 1
      }
    }

    const deleteEdgeStmt = database.prepare(
      'DELETE FROM fallback_edges WHERE from_service_id = ? AND to_service_id = ? AND capability_slug = ?'
    )
    const upsertEdgeStmt = database.prepare(`
      INSERT INTO fallback_edges (from_service_id, to_service_id, capability_slug, priority, source, updated_at)
      VALUES (@from_service_id, @to_service_id, @capability_slug, @priority, @source, @updated_at)
      ON CONFLICT(from_service_id, to_service_id, capability_slug) DO UPDATE SET
        priority = excluded.priority,
        source = excluded.source,
        updated_at = excluded.updated_at
    `)

    for (const m of mutations.fallback_edges) {
      if (
        !m ||
        typeof m.from_service_id !== 'string' ||
        typeof m.to_service_id !== 'string' ||
        typeof m.capability_slug !== 'string'
      ) {
        continue
      }
      const guard = inspectServiceProtection(database, m.from_service_id, hasDomainClaims)
      if (guard.skip) {
        skippedProtected.push({ table: 'fallback_edges', service_id: m.from_service_id, reason: guard.reason })
        continue
      }

      if (m.before === null || m.before === undefined) {
        const res = deleteEdgeStmt.run(m.from_service_id, m.to_service_id, m.capability_slug)
        if (res.changes > 0) restored.fallback_edges += 1
      } else {
        upsertEdgeStmt.run({
          from_service_id: m.from_service_id,
          to_service_id: m.to_service_id,
          capability_slug: m.capability_slug,
          priority: m.before.priority,
          source: m.before.source,
          updated_at: m.before.updated_at || new Date().toISOString(),
        })
        restored.fallback_edges += 1
      }
    }
  })

  rollbackTxn.immediate()

  const rolledBackRecord = {
    ...record,
    version: UNDO_LOG_VERSION,
    batch_id: batchId,
    state: 'rolled_back',
    rolled_back_at: new Date().toISOString(),
    rollback_summary: {
      restored,
      skipped_protected: skippedProtected,
    },
  }
  writeJsonAtomically(resolvedDir, targetPath, batchId, rolledBackRecord)

  return {
    ok: true,
    batch_id: batchId,
    restored,
    skipped_protected: skippedProtected,
  }
}
