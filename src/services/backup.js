import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import db, { DB_PATH } from '../db.js'
import { runExclusive, isJobRunning } from './job-lock.js'
import { runSnapshotInWorker } from './backup-snapshot-worker.js'
import { recordSchedulerEvent } from './scheduler-events.js'

export const BACKUP_JOB_NAME = 'backup.restic'
export const VERIFY_JOB_NAME = 'backup.verify'
export const BACKUP_STATUS_KEY = 'backup_status'
export const DEFAULT_SNAPSHOT_PATH = '/tmp/402index-backup.db'
export const DEFAULT_RESTIC_CACHE_DIR = '/tmp/restic-cache'
export const RESTIC_HOST = '402index'
export const RESTIC_TAG = '402index'
export const MIN_TMP_HEADROOM_BYTES = 512 * 1024 * 1024 // 512 MiB
export const BACKUP_STALE_HOURS = 36
export const BACKUP_STALE_MS = BACKUP_STALE_HOURS * 3_600_000

const MAX_TIMER_MS = 2_147_483_647
const MAX_CAPTURE_BYTES = 64 * 1024
const DEFAULT_KILL_GRACE_MS = 5_000
const DEFAULT_INITIAL_DELAY_MS = 300_000 // 5 min
const DEFAULT_CHECK_INTERVAL_MS = 3_600_000 // 1 h
const DEFAULT_BACKUP_INTERVAL_MS = 86_400_000 // 24 h
const DEFAULT_VERIFY_INTERVAL_MS = 604_800_000 // 7 d
const DEFAULT_RETRY_BACKOFF_MS = 3_600_000 // 1 h
const DEFAULT_COMMAND_TIMEOUT_MS = 1_800_000 // 30 min

export const REQUIRED_BACKUP_ENV = [
  'RESTIC_REPOSITORY',
  'RESTIC_PASSWORD',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
]

const OPTIONAL_RESTIC_ENV = [
  'AWS_DEFAULT_REGION',
  'AWS_REGION',
  'AWS_SESSION_TOKEN',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
]

const SECRET_ENV_KEYS = [
  'RESTIC_PASSWORD',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'RESTIC_REPOSITORY',
]

const REMOTE_REPO_SCHEME = /^(?:s3|sftp|rest|b2|azure|gs|rclone|https?):/i

const EMPTY_PERSISTED_STATUS = {
  last_backup_at: null,
  last_backup_attempt_at: null,
  last_backup_ok: null,
  last_backup_duration_ms: null,
  last_backup_bytes: null,
  last_lock_held_ms: null,
  last_snapshot_id: null,
  last_backup_error: null,
  consecutive_failures: 0,
  last_verify_at: null,
  last_verify_attempt_at: null,
  last_verify_ok: null,
  last_verify_duration_ms: null,
  last_verify_error: null,
  updated_at: null,
}

const PERSISTED_STATUS_KEYS = Object.keys(EMPTY_PERSISTED_STATUS)

export function parsePositiveIntMs(raw, defaultValue) {
  if (raw === undefined || raw === null) return defaultValue
  const trimmed = String(raw).trim()
  if (trimmed === '') return defaultValue
  const n = Number(trimmed)
  if (!Number.isInteger(n) || !Number.isFinite(n) || n <= 0 || n >= MAX_TIMER_MS) {
    return defaultValue
  }
  return n
}

export function readBackupConfig(env = process.env) {
  const source = env || {}
  const enabled = source.BACKUP_ENABLED === 'true'
  const missingEnv = REQUIRED_BACKUP_ENV.filter(
    key => typeof source[key] !== 'string' || source[key].trim() === ''
  )
  const configured = enabled && missingEnv.length === 0

  return {
    enabled,
    configured,
    missingEnv,
    initialDelayMs: parsePositiveIntMs(source.BACKUP_INITIAL_DELAY_MS, DEFAULT_INITIAL_DELAY_MS),
    checkIntervalMs: parsePositiveIntMs(source.BACKUP_CHECK_INTERVAL_MS, DEFAULT_CHECK_INTERVAL_MS),
    backupIntervalMs: parsePositiveIntMs(source.BACKUP_INTERVAL_MS, DEFAULT_BACKUP_INTERVAL_MS),
    verifyIntervalMs: parsePositiveIntMs(source.BACKUP_VERIFY_INTERVAL_MS, DEFAULT_VERIFY_INTERVAL_MS),
    retryBackoffMs: parsePositiveIntMs(source.BACKUP_RETRY_BACKOFF_MS, DEFAULT_RETRY_BACKOFF_MS),
    commandTimeoutMs: parsePositiveIntMs(source.BACKUP_COMMAND_TIMEOUT_MS, DEFAULT_COMMAND_TIMEOUT_MS),
  }
}

export function buildResticEnv(env = process.env, { cacheDir = DEFAULT_RESTIC_CACHE_DIR } = {}) {
  const source = env || {}
  const resolvedCacheDir = path.resolve(cacheDir)
  if (resolvedCacheDir !== '/tmp' && !resolvedCacheDir.startsWith('/tmp/')) {
    throw new Error(`RESTIC_CACHE_DIR must be under /tmp (got ${resolvedCacheDir})`)
  }

  const childEnv = {
    PATH: source.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    TMPDIR: '/tmp',
    RESTIC_CACHE_DIR: resolvedCacheDir,
    RESTIC_REPOSITORY: String(source.RESTIC_REPOSITORY || '').trim(),
    RESTIC_PASSWORD: String(source.RESTIC_PASSWORD || ''),
    AWS_ACCESS_KEY_ID: String(source.AWS_ACCESS_KEY_ID || '').trim(),
    AWS_SECRET_ACCESS_KEY: String(source.AWS_SECRET_ACCESS_KEY || ''),
  }

  for (const key of OPTIONAL_RESTIC_ENV) {
    if (typeof source[key] === 'string' && source[key].trim() !== '') {
      childEnv[key] = source[key].trim()
    }
  }

  return childEnv
}

function addSecretToken(secretValues, val, minLen = 1) {
  if (typeof val !== 'string') return
  const trimmed = val.trim()
  if (trimmed.length < minLen) return
  if (val.length >= minLen) secretValues.add(val)
  secretValues.add(trimmed)
  try {
    if (val.length >= minLen) secretValues.add(encodeURIComponent(val))
    secretValues.add(encodeURIComponent(trimmed))
  } catch {}
}

function addRepoRedactionTokens(repo, secretValues) {
  if (typeof repo !== 'string') return
  const trimmed = repo.trim()
  if (!trimmed || !REMOTE_REPO_SCHEME.test(trimmed)) return

  const stripped = trimmed.replace(/^(?:s3|sftp|rest|b2|azure|gs|rclone):/i, '')
  if (stripped && stripped !== trimmed) {
    addSecretToken(secretValues, stripped, 3)
  }

  let parsed = null
  try {
    if (/^https?:\/\//i.test(stripped)) {
      parsed = new URL(stripped)
    } else if (stripped && !stripped.startsWith('/') && stripped.includes('/')) {
      parsed = new URL(`https://${stripped}`)
    }
  } catch {}

  if (!parsed) return

  if (parsed.username) {
    addSecretToken(secretValues, parsed.username, 1)
    try { addSecretToken(secretValues, decodeURIComponent(parsed.username), 1) } catch {}
  }
  if (parsed.password) {
    addSecretToken(secretValues, parsed.password, 1)
    try { addSecretToken(secretValues, decodeURIComponent(parsed.password), 1) } catch {}
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '')
  if (parsed.origin && parsed.origin !== 'null') {
    addSecretToken(secretValues, `${parsed.origin}${parsed.pathname}`, 3)
    addSecretToken(secretValues, `${parsed.origin}${cleanPath}`, 3)
    addSecretToken(secretValues, parsed.origin, 3)
  }
  if (parsed.host) {
    addSecretToken(secretValues, `${parsed.host}${parsed.pathname}`, 3)
    addSecretToken(secretValues, `${parsed.host}${cleanPath}`, 3)
    addSecretToken(secretValues, parsed.host, 3)
  }
  if (parsed.hostname) {
    addSecretToken(secretValues, `${parsed.hostname}${parsed.pathname}`, 3)
    addSecretToken(secretValues, `${parsed.hostname}${cleanPath}`, 3)
    addSecretToken(secretValues, parsed.hostname, 3)
  }

  const firstSeg = parsed.pathname.split('/').filter(Boolean)[0]
  if (firstSeg) {
    addSecretToken(secretValues, firstSeg, 3)
    try { addSecretToken(secretValues, decodeURIComponent(firstSeg), 3) } catch {}
  }
}

export function sanitizeBackupText(input, env = {}, maxLen = 500) {
  let text = String(input ?? '')
  const source = env || {}

  // 1. Redact exact configured secret values (both raw and URL-encoded), longest first
  const secretValues = new Set()
  for (const key of SECRET_ENV_KEYS) {
    const val = source[key]
    if (typeof val === 'string' && val.trim().length > 0) {
      addSecretToken(secretValues, val, 1)
    }
  }
  addRepoRedactionTokens(source.RESTIC_REPOSITORY, secretValues)

  const sortedSecrets = Array.from(secretValues).sort((a, b) => b.length - a.length)
  for (const secret of sortedSecrets) {
    if (secret.length > 0) {
      text = text.split(secret).join('[REDACTED]')
    }
  }

  // 2. Redact URL userinfo (user:pass@ or user@ after ://)
  text = text.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s@]+)@/g, '$1[REDACTED]@')

  // 3. Redact Authorization headers and AWS4-HMAC-SHA256 signatures
  text = text.replace(/(authorization\s*[:=]\s*)([^\r\n;]+)/gi, '$1[REDACTED]')
  text = text.replace(/(AWS4-HMAC-SHA256\s+)[^\r\n]+/gi, '$1[REDACTED]')

  // 4. Redact AWS/S3 pre-signed URL query params (X-Amz-*, Signature, AWSAccessKeyId)
  text = text.replace(/([?&](?:X-Amz-[A-Za-z0-9-]+|Signature|AWSAccessKeyId)=)([^&\s'"`<>]+)/gi, '$1[REDACTED]')

  // Collapse control whitespace for clean single-line logs/details and truncate
  text = text.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (text.length > maxLen) {
    text = text.slice(0, Math.max(0, maxLen - 3)) + '...'
  }
  return text
}

function isUnderData(targetPath) {
  const resolved = path.resolve(targetPath)
  return resolved === '/data' || resolved.startsWith('/data/')
}

function assertRepoNotUnderData(repo) {
  const trimmed = String(repo || '').trim()
  if (!trimmed) return
  if (/^local:/i.test(trimmed)) {
    const localPath = trimmed.slice('local:'.length)
    if (isUnderData(localPath)) {
      throw new Error('Refusing local RESTIC_REPOSITORY under /data')
    }
    return
  }
  if (!REMOTE_REPO_SCHEME.test(trimmed) && isUnderData(trimmed)) {
    throw new Error('Refusing local RESTIC_REPOSITORY under /data')
  }
}

function idempotentUnlink(filePath, unlinkSyncFn = fs.unlinkSync) {
  try {
    unlinkSyncFn(filePath)
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      throw err
    }
  }
}

function readPersistedStatus(database) {
  try {
    const row = database.prepare('SELECT value FROM sync_state WHERE key = ?').get(BACKUP_STATUS_KEY)
    if (!row || typeof row.value !== 'string') return { ...EMPTY_PERSISTED_STATUS }
    const parsed = JSON.parse(row.value)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...EMPTY_PERSISTED_STATUS }
    }
    const result = { ...EMPTY_PERSISTED_STATUS }
    for (const key of PERSISTED_STATUS_KEYS) {
      if (key in parsed) result[key] = parsed[key]
    }
    if (!Number.isInteger(result.consecutive_failures) || result.consecutive_failures < 0) {
      result.consecutive_failures = 0
    }
    return result
  } catch {
    return { ...EMPTY_PERSISTED_STATUS }
  }
}

function persistStatusPatch(database, patch, env = {}) {
  try {
    const current = readPersistedStatus(database)
    const next = { ...current }
    for (const key of PERSISTED_STATUS_KEYS) {
      if (key in patch) next[key] = patch[key]
    }
    database.prepare(`
      INSERT INTO sync_state (key, value, updated_at) VALUES (?, ?, datetime('now'))
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
    `).run(BACKUP_STATUS_KEY, JSON.stringify(next))
  } catch (err) {
    console.warn(`[backup] Could not persist backup_status: ${sanitizeBackupText(err?.message || err, env)}`)
  }
}

export function getBackupStatus({ database = db, env = process.env } = {}) {
  const config = readBackupConfig(env)
  const persisted = readPersistedStatus(database)
  const missingEnv = config.enabled ? [...config.missingEnv] : []
  const configError = config.enabled && !config.configured
    ? `Missing required backup env vars: ${missingEnv.join(', ')}`
    : null

  return {
    enabled: config.enabled,
    configured: config.configured,
    missing_env: missingEnv,
    running: isJobRunning(BACKUP_JOB_NAME),
    error: configError,
    ...persisted,
  }
}

const EMPTY_PUBLIC_BACKUP_STATUS = Object.freeze({
  enabled: false,
  in_progress: false,
  last_success_at: null,
  age_hours: null,
  stale: false,
  last_lock_ms: null,
  last_bytes: null,
  last_snapshot_id: null,
  last_error: null,
  consecutive_failures: 0,
  last_verify_at: null,
  last_verify_ok: null,
})

export function getPublicBackupStatus({ database = db, env = process.env, now = Date.now } = {}) {
  try {
    const config = readBackupConfig(env)
    const persisted = readPersistedStatus(database)
    const nowMsRaw = typeof now === 'function' ? Number(now()) : Date.now()
    const nowMs = Number.isFinite(nowMsRaw) ? nowMsRaw : Date.now()

    const lastSuccessAt = typeof persisted.last_backup_at === 'string' ? persisted.last_backup_at : null
    const lastSuccessMs = lastSuccessAt ? Date.parse(lastSuccessAt) : NaN
    let ageHours = null
    let stale = false

    if (Number.isFinite(lastSuccessMs)) {
      const rawAgeMs = nowMs - lastSuccessMs
      const rounded = Math.round((Math.max(0, rawAgeMs) / 3_600_000) * 100) / 100
      ageHours = Number.isFinite(rounded) ? rounded : null
      stale = config.enabled ? rawAgeMs > BACKUP_STALE_MS : false
    } else {
      ageHours = null
      stale = config.enabled
    }

    let lastError = null
    if (config.enabled && !config.configured) {
      lastError = 'Backup enabled but not configured'
    } else {
      const rawErr = persisted.last_backup_error || persisted.last_verify_error || null
      if (typeof rawErr === 'string' && rawErr.trim().length > 0) {
        if (/^Missing required backup env vars:/i.test(rawErr.trim())) {
          lastError = 'Backup enabled but not configured'
        } else {
          lastError = sanitizeBackupText(rawErr, env) || null
        }
      }
    }

    return {
      enabled: config.enabled,
      in_progress: isJobRunning(BACKUP_JOB_NAME),
      last_success_at: lastSuccessAt,
      age_hours: ageHours,
      stale,
      last_lock_ms: typeof persisted.last_lock_held_ms === 'number' && Number.isFinite(persisted.last_lock_held_ms)
        ? persisted.last_lock_held_ms
        : null,
      last_bytes: typeof persisted.last_backup_bytes === 'number' && Number.isFinite(persisted.last_backup_bytes)
        ? persisted.last_backup_bytes
        : null,
      last_snapshot_id: typeof persisted.last_snapshot_id === 'string' ? persisted.last_snapshot_id : null,
      last_error: lastError,
      consecutive_failures: persisted.consecutive_failures,
      last_verify_at: typeof persisted.last_verify_at === 'string' ? persisted.last_verify_at : null,
      last_verify_ok: typeof persisted.last_verify_ok === 'boolean' ? persisted.last_verify_ok : null,
    }
  } catch {
    return { ...EMPTY_PUBLIC_BACKUP_STATUS }
  }
}

function execRestic(args, {
  resticEnv,
  timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  killGraceMs = DEFAULT_KILL_GRACE_MS,
  spawnFn = spawn,
  parseJsonLines = false,
} = {}) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawnFn('restic', args, {
        env: resticEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
      })
    } catch (err) {
      reject(err)
      return
    }

    let stdoutBytes = 0
    let stderrBytes = 0
    const stdoutChunks = []
    const stderrChunks = []
    let lineBuffer = ''
    let summary = null
    let timedOut = false
    let settled = false
    let killTimer = null

    const finish = (err, value) => {
      if (settled) return
      settled = true
      clearTimeout(timeoutTimer)
      if (killTimer) clearTimeout(killTimer)
      if (err) reject(err)
      else resolve(value)
    }

    const processJsonLine = (line) => {
      const trimmed = line.trim()
      if (!trimmed || trimmed[0] !== '{') return
      try {
        const obj = JSON.parse(trimmed)
        if (obj && obj.message_type === 'summary') {
          summary = obj
        }
      } catch {}
    }

    const timeoutTimer = setTimeout(() => {
      timedOut = true
      try { child.kill('SIGTERM') } catch {}
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch {}
      }, killGraceMs)
    }, timeoutMs)

    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
        if (stdoutBytes < MAX_CAPTURE_BYTES) {
          const remaining = MAX_CAPTURE_BYTES - stdoutBytes
          stdoutChunks.push(buf.length <= remaining ? buf : buf.subarray(0, remaining))
          stdoutBytes += Math.min(buf.length, remaining)
        }
        if (parseJsonLines) {
          lineBuffer += buf.toString('utf8')
          let nl = lineBuffer.indexOf('\n')
          while (nl !== -1) {
            processJsonLine(lineBuffer.slice(0, nl))
            lineBuffer = lineBuffer.slice(nl + 1)
            nl = lineBuffer.indexOf('\n')
          }
          if (lineBuffer.length > MAX_CAPTURE_BYTES) {
            lineBuffer = lineBuffer.slice(-MAX_CAPTURE_BYTES)
          }
        }
      })
    }

    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
        if (stderrBytes < MAX_CAPTURE_BYTES) {
          const remaining = MAX_CAPTURE_BYTES - stderrBytes
          stderrChunks.push(buf.length <= remaining ? buf : buf.subarray(0, remaining))
          stderrBytes += Math.min(buf.length, remaining)
        }
      })
    }

    child.on('error', (err) => {
      finish(err)
    })

    child.on('close', (code, signal) => {
      if (parseJsonLines && lineBuffer.trim().length > 0) {
        processJsonLine(lineBuffer)
      }
      finish(null, {
        code,
        signal,
        timedOut,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        summary,
      })
    })
  })
}

function isRepoLockedResult(result) {
  return result.code === 11 || /repository is already locked/i.test(result.stderr || '')
}

async function runResticWithUnlockRetry(args, execOpts) {
  const first = await execRestic(args, execOpts)
  if (first.code === 0 || first.timedOut || !isRepoLockedResult(first)) {
    return first
  }
  await execRestic(['unlock'], { ...execOpts, parseJsonLines: false })
  return execRestic(args, execOpts)
}

function formatResticFailure(commandLabel, res, env) {
  if (res.timedOut) {
    return `restic ${commandLabel} timed out`
  }
  const detail = sanitizeBackupText(res.stderr || res.stdout || '', env, 300)
  return `restic ${commandLabel} failed (code=${res.code ?? 'null'}${res.signal ? ` signal=${res.signal}` : ''})${detail ? `: ${detail}` : ''}`
}

async function ensureRepositoryExists(execOpts, env) {
  const probe = await execRestic(['cat', 'config'], { ...execOpts, parseJsonLines: false })
  if (probe.code === 0) return

  if (probe.code === 10 && !probe.timedOut) {
    const initRes = await execRestic(['init'], { ...execOpts, parseJsonLines: false })
    if (initRes.code === 0) return

    if (/config file already exists/i.test(initRes.stderr || '')) {
      const reprobe = await execRestic(['cat', 'config'], { ...execOpts, parseJsonLines: false })
      if (reprobe.code === 0) return
      throw new Error(formatResticFailure('cat config', reprobe, env))
    }
    throw new Error(formatResticFailure('init', initRes, env))
  }

  throw new Error(formatResticFailure('cat config', probe, env))
}

function recordMisconfigured(database, missingEnv, env) {
  const msg = `Missing required backup env vars: ${missingEnv.join(', ')}`
  console.error(`[backup] Misconfigured — ${msg}`)
  recordSchedulerEvent(database, {
    job: BACKUP_JOB_NAME,
    event: 'misconfigured',
    reason: 'missing-env',
    detail: sanitizeBackupText(msg, env),
  })
  return msg
}

export async function runBackup({
  database = db,
  env = process.env,
  dbPath = env.DB_PATH || DB_PATH,
  snapshotPath = DEFAULT_SNAPSHOT_PATH,
  cacheDir = DEFAULT_RESTIC_CACHE_DIR,
  statSyncFn = fs.statSync,
  statfsSyncFn = fs.statfsSync,
  unlinkSyncFn = fs.unlinkSync,
  snapshotFn = runSnapshotInWorker,
  spawnFn = spawn,
  killGraceMs = DEFAULT_KILL_GRACE_MS,
  now = Date.now,
} = {}) {
  const config = readBackupConfig(env)
  if (!config.enabled) {
    return { ok: false, skipped: true, reason: 'disabled' }
  }
  if (!config.configured) {
    const msg = recordMisconfigured(database, config.missingEnv, env)
    const nowIso = new Date(now()).toISOString()
    const prevFailures = readPersistedStatus(database).consecutive_failures
    persistStatusPatch(database, {
      last_backup_attempt_at: nowIso,
      last_backup_ok: false,
      last_backup_error: sanitizeBackupText(msg, env),
      consecutive_failures: prevFailures + 1,
      updated_at: nowIso,
    }, env)
    return { ok: false, error: msg }
  }

  return runExclusive(BACKUP_JOB_NAME, async () => {
    const startMs = now()
    const attemptAt = new Date(startMs).toISOString()

    try {
      // Pre-flight checks
      if (!dbPath || dbPath === ':memory:' || /^file::memory:/i.test(dbPath)) {
        throw new Error('Cannot back up an in-memory SQLite database')
      }
      if (isUnderData(snapshotPath)) {
        throw new Error(`Refusing to write backup snapshot under /data (${path.resolve(snapshotPath)})`)
      }
      assertRepoNotUnderData(env.RESTIC_REPOSITORY)

      // Unlink any orphaned managed snapshot BEFORE checking statfsSync
      idempotentUnlink(snapshotPath, unlinkSyncFn)

      const dbBytes = statSyncFn(dbPath).size
      const tmpDir = path.dirname(snapshotPath)
      let statfs
      try {
        statfs = statfsSyncFn(tmpDir)
      } catch (err) {
        throw new Error(`statfsSync failed for ${tmpDir}: ${err?.message || err}`)
      }
      const freeBytes = Number(statfs?.bavail) * Number(statfs?.bsize)
      const requiredBytes = dbBytes + MIN_TMP_HEADROOM_BYTES
      if (!Number.isFinite(freeBytes) || freeBytes < requiredBytes) {
        throw new Error(`Insufficient /tmp free space for snapshot (free=${freeBytes} required=${requiredBytes})`)
      }

      const resticEnv = buildResticEnv(env, { cacheDir })
      const execOpts = {
        resticEnv,
        timeoutMs: config.commandTimeoutMs,
        killGraceMs,
        spawnFn,
      }

      // 1. Ensure repo exists (init ONLY on exit code 10)
      await ensureRepositoryExists(execOpts, env)

      // 2-4. Snapshot off-thread, run restic backup, unlink immediately before prune
      let snapshotMeta
      let snapshotId = null
      try {
        snapshotMeta = await snapshotFn({
          dbPath,
          snapshotPath,
          timeoutMs: config.commandTimeoutMs,
        })

        const backupRes = await runResticWithUnlockRetry(
          ['backup', '--host', RESTIC_HOST, '--tag', RESTIC_TAG, '--json', '--', snapshotPath],
          { ...execOpts, parseJsonLines: true }
        )
        if (backupRes.code !== 0 || backupRes.timedOut) {
          throw new Error(formatResticFailure('backup', backupRes, env))
        }
        snapshotId = backupRes.summary?.snapshot_id || null

        // Immediately unlink snapshot BEFORE running forget --prune
        idempotentUnlink(snapshotPath, unlinkSyncFn)
      } finally {
        try {
          idempotentUnlink(snapshotPath, unlinkSyncFn)
        } catch {}
      }

      // 5. Scoped retention + prune
      const forgetRes = await runResticWithUnlockRetry(
        [
          'forget',
          '--host', RESTIC_HOST,
          '--tag', RESTIC_TAG,
          '--group-by', 'host,tags',
          '--keep-daily', '7',
          '--keep-weekly', '4',
          '--keep-monthly', '3',
          '--prune',
        ],
        { ...execOpts, parseJsonLines: false }
      )
      if (forgetRes.code !== 0 || forgetRes.timedOut) {
        throw new Error(formatResticFailure('forget', forgetRes, env))
      }

      const endMs = now()
      const durationMs = Math.max(0, endMs - startMs)
      const completedAt = new Date(endMs).toISOString()

      persistStatusPatch(database, {
        last_backup_at: completedAt,
        last_backup_attempt_at: attemptAt,
        last_backup_ok: true,
        last_backup_duration_ms: durationMs,
        last_backup_bytes: snapshotMeta?.snapshotBytes ?? dbBytes,
        last_lock_held_ms: snapshotMeta?.lockHeldMs ?? null,
        last_snapshot_id: snapshotId,
        last_backup_error: null,
        consecutive_failures: 0,
        updated_at: completedAt,
      }, env)

      const detail = sanitizeBackupText(
        `snapshot=${snapshotId || 'unknown'} bytes=${snapshotMeta?.snapshotBytes ?? dbBytes} lock_ms=${snapshotMeta?.lockHeldMs ?? 0} duration_ms=${durationMs}`,
        env
      )
      recordSchedulerEvent(database, {
        job: BACKUP_JOB_NAME,
        event: 'completed',
        detail,
      })

      return {
        ok: true,
        snapshotId,
        bytes: snapshotMeta?.snapshotBytes ?? dbBytes,
        lockHeldMs: snapshotMeta?.lockHeldMs ?? null,
        durationMs,
      }
    } catch (err) {
      const endMs = now()
      const durationMs = Math.max(0, endMs - startMs)
      const failedAt = new Date(endMs).toISOString()
      const sanitizedError = sanitizeBackupText(err?.message || String(err), env)

      console.error(`[backup] Backup failed: ${sanitizedError}`)
      const prevFailures = readPersistedStatus(database).consecutive_failures
      persistStatusPatch(database, {
        last_backup_attempt_at: attemptAt,
        last_backup_ok: false,
        last_backup_duration_ms: durationMs,
        last_backup_error: sanitizedError,
        consecutive_failures: prevFailures + 1,
        updated_at: failedAt,
      }, env)
      recordSchedulerEvent(database, {
        job: BACKUP_JOB_NAME,
        event: 'failed',
        reason: 'error',
        detail: sanitizedError,
      })

      return { ok: false, error: sanitizedError }
    }
  }, { database })
}

export async function runVerify({
  database = db,
  env = process.env,
  cacheDir = DEFAULT_RESTIC_CACHE_DIR,
  spawnFn = spawn,
  killGraceMs = DEFAULT_KILL_GRACE_MS,
  now = Date.now,
} = {}) {
  const config = readBackupConfig(env)
  if (!config.enabled) {
    return { ok: false, skipped: true, reason: 'disabled' }
  }
  if (!config.configured) {
    const msg = recordMisconfigured(database, config.missingEnv, env)
    const nowIso = new Date(now()).toISOString()
    persistStatusPatch(database, {
      last_verify_attempt_at: nowIso,
      last_verify_ok: false,
      last_verify_error: sanitizeBackupText(msg, env),
      updated_at: nowIso,
    }, env)
    return { ok: false, error: msg }
  }

  return runExclusive(BACKUP_JOB_NAME, async () => {
    const startMs = now()
    const attemptAt = new Date(startMs).toISOString()

    try {
      assertRepoNotUnderData(env.RESTIC_REPOSITORY)
      const resticEnv = buildResticEnv(env, { cacheDir })
      const execOpts = {
        resticEnv,
        timeoutMs: config.commandTimeoutMs,
        killGraceMs,
        spawnFn,
        parseJsonLines: false,
      }

      // 1. List snapshots (never calls restic init)
      const snapRes = await runResticWithUnlockRetry(
        ['snapshots', '--host', RESTIC_HOST, '--tag', RESTIC_TAG, '--json'],
        execOpts
      )
      if (snapRes.code !== 0 || snapRes.timedOut) {
        throw new Error(formatResticFailure('snapshots', snapRes, env))
      }

      let snapshots
      try {
        snapshots = JSON.parse(snapRes.stdout || '[]')
      } catch {
        throw new Error('Failed to parse restic snapshots JSON output')
      }
      if (!Array.isArray(snapshots) || snapshots.length === 0) {
        throw new Error('No snapshots found in repository')
      }

      // 2. Verify 1/10 data subset decryption + integrity
      const checkRes = await runResticWithUnlockRetry(
        ['check', '--read-data-subset=1/10'],
        execOpts
      )
      if (checkRes.code !== 0 || checkRes.timedOut) {
        throw new Error(formatResticFailure('check', checkRes, env))
      }

      const endMs = now()
      const durationMs = Math.max(0, endMs - startMs)
      const completedAt = new Date(endMs).toISOString()

      persistStatusPatch(database, {
        last_verify_at: completedAt,
        last_verify_attempt_at: attemptAt,
        last_verify_ok: true,
        last_verify_duration_ms: durationMs,
        last_verify_error: null,
        updated_at: completedAt,
      }, env)

      recordSchedulerEvent(database, {
        job: VERIFY_JOB_NAME,
        event: 'completed',
        detail: sanitizeBackupText(`snapshots=${snapshots.length} duration_ms=${durationMs}`, env),
      })

      return { ok: true, snapshotCount: snapshots.length, durationMs }
    } catch (err) {
      const endMs = now()
      const durationMs = Math.max(0, endMs - startMs)
      const failedAt = new Date(endMs).toISOString()
      const sanitizedError = sanitizeBackupText(err?.message || String(err), env)

      console.error(`[backup] Verification failed: ${sanitizedError}`)
      persistStatusPatch(database, {
        last_verify_attempt_at: attemptAt,
        last_verify_ok: false,
        last_verify_duration_ms: durationMs,
        last_verify_error: sanitizedError,
        updated_at: failedAt,
      }, env)
      recordSchedulerEvent(database, {
        job: VERIFY_JOB_NAME,
        event: 'failed',
        reason: 'error',
        detail: sanitizedError,
      })

      return { ok: false, error: sanitizedError }
    }
  }, { database })
}

function isJobDue(lastSuccessAt, intervalMs, lastAttemptAt, backoffMs, nowMs) {
  if (lastAttemptAt) {
    const attemptMs = Date.parse(lastAttemptAt)
    if (Number.isFinite(attemptMs) && nowMs - attemptMs < backoffMs) {
      return false
    }
  }
  if (!lastSuccessAt) return true
  const successMs = Date.parse(lastSuccessAt)
  if (!Number.isFinite(successMs)) return true
  return nowMs - successMs >= intervalMs
}

export async function runScheduledBackupTick({
  database = db,
  env = process.env,
  now = Date.now,
  runBackupFn = runBackup,
  runVerifyFn = runVerify,
} = {}) {
  const config = readBackupConfig(env)
  if (!config.enabled || !config.configured) {
    return { ranBackup: false, ranVerify: false }
  }

  let ranBackup = false
  let ranVerify = false

  const statusBeforeBackup = readPersistedStatus(database)
  if (isJobDue(
    statusBeforeBackup.last_backup_at,
    config.backupIntervalMs,
    statusBeforeBackup.last_backup_attempt_at,
    config.retryBackoffMs,
    now()
  )) {
    ranBackup = true
    await runBackupFn({ database, env, now })
  }

  const statusBeforeVerify = readPersistedStatus(database)
  if (isJobDue(
    statusBeforeVerify.last_verify_at,
    config.verifyIntervalMs,
    statusBeforeVerify.last_verify_attempt_at,
    config.retryBackoffMs,
    now()
  )) {
    ranVerify = true
    await runVerifyFn({ database, env, now })
  }

  return { ranBackup, ranVerify }
}
