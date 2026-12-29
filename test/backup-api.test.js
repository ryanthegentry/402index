import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'

import db from '../src/db.js'
import { runExclusive } from '../src/services/job-lock.js'
import {
  sanitizeBackupText,
  getBackupStatus,
  getPublicBackupStatus,
  runBackup,
  runVerify,
  BACKUP_JOB_NAME,
  BACKUP_STATUS_KEY,
  BACKUP_STALE_HOURS,
  BACKUP_STALE_MS,
} from '../src/services/backup.js'
import {
  setAdminBackupRunners,
  resetAdminBackupRunners,
} from '../src/routes/api/admin.js'
import { resetHealthStatsCache } from '../src/routes/api/health.js'
import { resetDigestStatsCache } from '../src/routes/api/digest.js'
import { auditDataVolume, shouldScanTables } from '../scripts/ops/audit-data-volume.mjs'

const PUBLIC_BACKUP_KEYS = [
  'age_hours',
  'consecutive_failures',
  'enabled',
  'in_progress',
  'last_bytes',
  'last_error',
  'last_lock_ms',
  'last_snapshot_id',
  'last_success_at',
  'last_verify_at',
  'last_verify_ok',
  'stale',
]

const VALID_BACKUP_ENV = {
  BACKUP_ENABLED: 'true',
  RESTIC_REPOSITORY: 's3:https://t3.storageapi.example/my-secret-bucket/402index',
  RESTIC_PASSWORD: 'test-restic-pass-9876',
  AWS_ACCESS_KEY_ID: 'test-access-key-id-0001',
  AWS_SECRET_ACCESS_KEY: 'test-secret-access-key-0001',
}

function makeFakeSpawn(handler) {
  const calls = []
  const spawnFn = (cmd, args, opts) => {
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = () => {}
    const call = { cmd, args, opts, child }
    calls.push(call)
    queueMicrotask(() => handler(call, calls))
    return child
  }
  return { spawnFn, calls }
}

function resetBackupState() {
  db.prepare('DELETE FROM sync_state WHERE key = ?').run(BACKUP_STATUS_KEY)
  db.prepare("DELETE FROM scheduler_events WHERE job IN ('backup.restic', 'backup.verify')").run()
}

function seedBackupStatus(obj) {
  db.prepare(`
    INSERT INTO sync_state (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
  `).run(BACKUP_STATUS_KEY, typeof obj === 'string' ? obj : JSON.stringify(obj))
}

describe('sanitizeBackupText URL, host, and bucket redaction', () => {
  it('redacts scheme-stripped S3 URL, host, and bucket for s3:https://host/bucket form', () => {
    const env = {
      RESTIC_REPOSITORY: 's3:https://user42:pass99@t3.storageapi.example/prod-backup-bucket/sub',
      RESTIC_PASSWORD: 'test-restic-password-xyz',
      AWS_ACCESS_KEY_ID: 'test-access-key-id',
      AWS_SECRET_ACCESS_KEY: 'test-secret-key',
    }
    const raw = [
      'Fatal: unable to open config file: Get "https://t3.storageapi.example/prod-backup-bucket/sub/config":',
      'dial tcp: lookup t3.storageapi.example: no such host;',
      'bucket prod-backup-bucket inaccessible with key test-access-key-id',
      'and user42 / pass99',
    ].join(' ')

    const out = sanitizeBackupText(raw, env)
    assert.ok(!out.includes('t3.storageapi.example'), `leaked host: ${out}`)
    assert.ok(!out.includes('prod-backup-bucket'), `leaked bucket: ${out}`)
    assert.ok(!out.includes('test-access-key-id'), `leaked access key: ${out}`)
    assert.ok(!out.includes('user42'), `leaked username: ${out}`)
    assert.ok(!out.includes('pass99'), `leaked password: ${out}`)
    assert.ok(out.includes('[REDACTED]'))
  })

  it('redacts scheme-stripped host and bucket for s3:host/bucket form', () => {
    const env = {
      RESTIC_REPOSITORY: 's3:minio.internal.example:9000/402index-prod-bucket',
    }
    const raw = 'Fatal: Stat minio.internal.example:9000/402index-prod-bucket/config failed: lookup minio.internal.example; bucket 402index-prod-bucket'
    const out = sanitizeBackupText(raw, env)
    assert.ok(!out.includes('minio.internal.example'), `leaked host: ${out}`)
    assert.ok(!out.includes('402index-prod-bucket'), `leaked bucket: ${out}`)
    assert.ok(out.includes('[REDACTED]'))
  })
})

describe('consecutive_failures tracking', () => {
  let tmpDir
  let dbPath

  beforeEach(() => {
    resetBackupState()
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), '402index-cf-'))
    dbPath = path.join(tmpDir, 'test.db')
    const conn = new Database(dbPath)
    conn.pragma('journal_mode = DELETE')
    conn.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)')
    conn.close()
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
    resetBackupState()
  })

  it('increments on runBackup failures, is preserved across runVerify, and resets on runBackup success', async () => {
    // 1. Misconfigured runBackup increments consecutive_failures to 1
    const misEnv = { BACKUP_ENABLED: 'true' }
    const misRes = await runBackup({ database: db, env: misEnv })
    assert.equal(misRes.ok, false)
    assert.equal(getBackupStatus({ database: db, env: misEnv }).consecutive_failures, 1)

    // 2. Runtime runBackup failure increments consecutive_failures to 2
    const failSpawn = makeFakeSpawn((call) => {
      call.child.stderr.emit('data', 'network timeout')
      call.child.emit('close', 1, null)
    })
    const failRes = await runBackup({
      database: db,
      env: VALID_BACKUP_ENV,
      dbPath,
      snapshotPath: path.join(tmpDir, 'snap.db'),
      statfsSyncFn: () => ({ bavail: 10_000_000, bsize: 4096 }),
      spawnFn: failSpawn.spawnFn,
    })
    assert.equal(failRes.ok, false)
    assert.equal(getBackupStatus({ database: db, env: VALID_BACKUP_ENV }).consecutive_failures, 2)

    // 3. runVerify (both failing and succeeding) leaves consecutive_failures untouched at 2
    const verifyFail = makeFakeSpawn((call) => {
      call.child.stderr.emit('data', 'verify failed')
      call.child.emit('close', 1, null)
    })
    const vFailRes = await runVerify({ database: db, env: VALID_BACKUP_ENV, spawnFn: verifyFail.spawnFn })
    assert.equal(vFailRes.ok, false)
    assert.equal(getBackupStatus({ database: db, env: VALID_BACKUP_ENV }).consecutive_failures, 2)

    const verifyOk = makeFakeSpawn((call) => {
      if (call.args[0] === 'snapshots') {
        call.child.stdout.emit('data', JSON.stringify([{ short_id: 'abc12345' }]))
      }
      call.child.emit('close', 0, null)
    })
    const vOkRes = await runVerify({ database: db, env: VALID_BACKUP_ENV, spawnFn: verifyOk.spawnFn })
    assert.equal(vOkRes.ok, true)
    assert.equal(getBackupStatus({ database: db, env: VALID_BACKUP_ENV }).consecutive_failures, 2)

    // 4. Successful runBackup resets consecutive_failures to 0
    const okSpawn = makeFakeSpawn((call) => {
      if (call.args[0] === 'backup') {
        call.child.stdout.emit('data', JSON.stringify({ message_type: 'summary', snapshot_id: 'snap9999' }) + '\n')
      }
      call.child.emit('close', 0, null)
    })
    const okRes = await runBackup({
      database: db,
      env: VALID_BACKUP_ENV,
      dbPath,
      snapshotPath: path.join(tmpDir, 'snap.db'),
      statfsSyncFn: () => ({ bavail: 10_000_000, bsize: 4096 }),
      snapshotFn: async ({ snapshotPath }) => {
        fs.writeFileSync(snapshotPath, 'fake-db')
        return { snapshotBytes: 1234, lockHeldMs: 12 }
      },
      spawnFn: okSpawn.spawnFn,
    })
    assert.equal(okRes.ok, true)
    assert.equal(getBackupStatus({ database: db, env: VALID_BACKUP_ENV }).consecutive_failures, 0)
  })
})

describe('getPublicBackupStatus invariant shape and stale/age_hours math', () => {
  beforeEach(resetBackupState)
  afterEach(resetBackupState)

  it('exports BACKUP_STALE_HOURS = 36 and BACKUP_STALE_MS = 36 * 3_600_000', () => {
    assert.equal(BACKUP_STALE_HOURS, 36)
    assert.equal(BACKUP_STALE_MS, 36 * 3_600_000)
  })

  it('emits exact 12 keys across disabled, misconfigured, never-run, healthy, stale, clock-skew, and corrupt states', () => {
    const baseMs = Date.parse('2026-12-29T12:00:00.000Z')

    // Disabled -> stale: false even when never-run
    const disabled = getPublicBackupStatus({ database: db, env: {}, now: () => baseMs })
    assert.deepEqual(Object.keys(disabled).sort(), PUBLIC_BACKUP_KEYS)
    assert.equal(disabled.enabled, false)
    assert.equal(disabled.stale, false)
    assert.equal(disabled.age_hours, null)
    assert.equal(disabled.consecutive_failures, 0)

    // Enabled + never-run -> stale: true, age_hours: null
    const neverRun = getPublicBackupStatus({ database: db, env: VALID_BACKUP_ENV, now: () => baseMs })
    assert.deepEqual(Object.keys(neverRun).sort(), PUBLIC_BACKUP_KEYS)
    assert.equal(neverRun.enabled, true)
    assert.equal(neverRun.stale, true)
    assert.equal(neverRun.age_hours, null)

    // Misconfigured -> generic message, never leaks missing_env var names
    const mis = getPublicBackupStatus({ database: db, env: { BACKUP_ENABLED: 'true' }, now: () => baseMs })
    assert.deepEqual(Object.keys(mis).sort(), PUBLIC_BACKUP_KEYS)
    assert.equal(mis.last_error, 'Backup enabled but not configured')
    assert.ok(!JSON.stringify(mis).includes('RESTIC_'))
    assert.ok(!JSON.stringify(mis).includes('AWS_'))

    // Exact 36.0h -> stale: false, age_hours: 36
    const exact36h = new Date(baseMs - BACKUP_STALE_MS).toISOString()
    seedBackupStatus({ last_backup_at: exact36h, last_backup_ok: true, consecutive_failures: 0 })
    const atBoundary = getPublicBackupStatus({ database: db, env: VALID_BACKUP_ENV, now: () => baseMs })
    assert.equal(atBoundary.age_hours, 36)
    assert.equal(atBoundary.stale, false)

    // 36h + 1ms -> stale: true (raw ms check before rounding), age_hours: 36
    const over36h = new Date(baseMs - BACKUP_STALE_MS - 1).toISOString()
    seedBackupStatus({ last_backup_at: over36h, last_backup_ok: true, consecutive_failures: 0 })
    const pastBoundary = getPublicBackupStatus({ database: db, env: VALID_BACKUP_ENV, now: () => baseMs })
    assert.equal(pastBoundary.age_hours, 36)
    assert.equal(pastBoundary.stale, true)

    // Future timestamp (clock skew) -> age_hours clamped to 0, stale: false
    const futureTs = new Date(baseMs + 60_000).toISOString()
    seedBackupStatus({ last_backup_at: futureTs, last_backup_ok: true })
    const skewed = getPublicBackupStatus({ database: db, env: VALID_BACKUP_ENV, now: () => baseMs })
    assert.equal(skewed.age_hours, 0)
    assert.equal(skewed.stale, false)

    // Unparseable timestamp -> age_hours: null, stale: true when enabled
    seedBackupStatus({ last_backup_at: 'not-a-timestamp' })
    const badTs = getPublicBackupStatus({ database: db, env: VALID_BACKUP_ENV, now: () => baseMs })
    assert.equal(badTs.age_hours, null)
    assert.equal(badTs.stale, true)

    // Corrupt sync_state JSON -> never throws, returns 12-key default
    seedBackupStatus('{corrupt-json')
    const corrupt = getPublicBackupStatus({ database: db, env: VALID_BACKUP_ENV, now: () => baseMs })
    assert.deepEqual(Object.keys(corrupt).sort(), PUBLIC_BACKUP_KEYS)
    assert.equal(corrupt.age_hours, null)
    assert.equal(corrupt.stale, true)
    assert.equal(corrupt.consecutive_failures, 0)
  })
})

describe('HTTP admin backup triggers, health, and digest telemetry', () => {
  let startServer, stopServer, API
  let savedEnv

  before(async () => {
    savedEnv = { ...process.env }
    const srv = await import('./helpers/server.js')
    startServer = srv.startServer
    stopServer = srv.stopServer
    API = await startServer()
  })

  after(async () => {
    resetAdminBackupRunners()
    process.env = savedEnv
    resetBackupState()
    resetHealthStatsCache()
    resetDigestStatsCache()
    await stopServer()
  })

  beforeEach(() => {
    resetBackupState()
    resetAdminBackupRunners()
    delete process.env.BACKUP_ENABLED
    delete process.env.RESTIC_REPOSITORY
    delete process.env.RESTIC_PASSWORD
    delete process.env.AWS_ACCESS_KEY_ID
    delete process.env.AWS_SECRET_ACCESS_KEY
    process.env.ADMIN_SECRET = 'test-admin-secret-435'
    process.env.DIGEST_API_KEY = 'test-digest-secret-435'
  })

  afterEach(() => {
    resetAdminBackupRunners()
    resetBackupState()
  })

  it('enforces adminAuth (503 when ADMIN_SECRET unset, 401 when bad/missing) before backup config checks', async () => {
    delete process.env.ADMIN_SECRET
    const r503 = await fetch(`${API}/api/v1/admin/backup`, { method: 'POST' })
    assert.equal(r503.status, 503)

    process.env.ADMIN_SECRET = 'test-admin-secret-435'
    const r401a = await fetch(`${API}/api/v1/admin/backup`, { method: 'POST' })
    assert.equal(r401a.status, 401)
    const r401b = await fetch(`${API}/api/v1/admin/backup/verify`, {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong-token' },
    })
    assert.equal(r401b.status, 401)
  })

  it('returns 503 when backup is disabled or misconfigured', async () => {
    const auth = { Authorization: 'Bearer test-admin-secret-435' }

    // Disabled
    const rDis1 = await fetch(`${API}/api/v1/admin/backup`, { method: 'POST', headers: auth })
    assert.equal(rDis1.status, 503)
    const rDis2 = await fetch(`${API}/api/v1/admin/backup/verify`, { method: 'POST', headers: auth })
    assert.equal(rDis2.status, 503)

    // Misconfigured
    process.env.BACKUP_ENABLED = 'true'
    const rMis1 = await fetch(`${API}/api/v1/admin/backup`, { method: 'POST', headers: auth })
    assert.equal(rMis1.status, 503)
    const bodyMis1 = await rMis1.json()
    assert.equal(bodyMis1.ok, false)
    assert.ok(!JSON.stringify(bodyMis1).includes('RESTIC_PASSWORD'))
  })

  it('returns 409 on lock contention via both isJobRunning and { skipped: true }', async () => {
    Object.assign(process.env, VALID_BACKUP_ENV)
    const auth = { Authorization: 'Bearer test-admin-secret-435' }

    // 1. Active job via real job-lock mutex
    let releaseLock
    const lockPromise = runExclusive(BACKUP_JOB_NAME, () => new Promise((r) => { releaseLock = r }), { database: db })
    try {
      const r409a = await fetch(`${API}/api/v1/admin/backup`, { method: 'POST', headers: auth })
      assert.equal(r409a.status, 409)
      const r409b = await fetch(`${API}/api/v1/admin/backup/verify`, { method: 'POST', headers: auth })
      assert.equal(r409b.status, 409)
    } finally {
      releaseLock()
      await lockPromise
    }

    // 2. Runner returning { skipped: true } (race window)
    setAdminBackupRunners({
      runBackup: async () => ({ skipped: true }),
      runVerify: async () => ({ skipped: true }),
    })
    const r409c = await fetch(`${API}/api/v1/admin/backup`, { method: 'POST', headers: auth })
    assert.equal(r409c.status, 409)
    const r409d = await fetch(`${API}/api/v1/admin/backup/verify`, { method: 'POST', headers: auth })
    assert.equal(r409d.status, 409)
  })

  it('returns 200 on success, ignores req.body, and returns sanitized 500 on failure', async () => {
    Object.assign(process.env, VALID_BACKUP_ENV)
    const auth = {
      Authorization: 'Bearer test-admin-secret-435',
      'Content-Type': 'application/json',
    }

    let backupArgs = null
    setAdminBackupRunners({
      runBackup: async (...args) => {
        backupArgs = args
        return { ok: true, snapshotId: 'abc12345', bytes: 4096, lockHeldMs: 9, durationMs: 250 }
      },
      runVerify: async () => ({ ok: true, snapshotCount: 5, durationMs: 180 }),
    })

    const rOk = await fetch(`${API}/api/v1/admin/backup`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ snapshotPath: '/etc/passwd', env: { RESTIC_REPOSITORY: '/data/evil' } }),
    })
    assert.equal(rOk.status, 200)
    const okBody = await rOk.json()
    assert.equal(okBody.ok, true)
    assert.equal(okBody.snapshot_id, 'abc12345')
    assert.equal(okBody.bytes, 4096)
    assert.equal(okBody.lock_ms, 9)
    assert.equal(okBody.duration_ms, 250)
    assert.deepEqual(Object.keys(okBody.backup).sort(), PUBLIC_BACKUP_KEYS)
    assert.equal(backupArgs.length, 0, 'handler must ignore req.body and not forward it to runner')

    const rVerOk = await fetch(`${API}/api/v1/admin/backup/verify`, { method: 'POST', headers: auth })
    assert.equal(rVerOk.status, 200)
    const verBody = await rVerOk.json()
    assert.equal(verBody.ok, true)
    assert.equal(verBody.snapshot_count, 5)
    assert.equal(verBody.duration_ms, 180)
    assert.deepEqual(Object.keys(verBody.backup).sort(), PUBLIC_BACKUP_KEYS)

    // Failure with secret/URL in thrown error -> 500 sanitized, no stack
    setAdminBackupRunners({
      runBackup: async () => {
        throw new Error(`Boom at https://t3.storageapi.example/my-secret-bucket/402index pass=${VALID_BACKUP_ENV.RESTIC_PASSWORD}`)
      },
      runVerify: async () => ({
        ok: false,
        error: `Verify error at t3.storageapi.example key=${VALID_BACKUP_ENV.AWS_SECRET_ACCESS_KEY}`,
      }),
    })

    const rFail = await fetch(`${API}/api/v1/admin/backup`, { method: 'POST', headers: auth })
    assert.equal(rFail.status, 500)
    const failBody = await rFail.json()
    assert.equal(failBody.ok, false)
    assert.ok(!failBody.error.includes('t3.storageapi.example'))
    assert.ok(!failBody.error.includes('my-secret-bucket'))
    assert.ok(!failBody.error.includes(VALID_BACKUP_ENV.RESTIC_PASSWORD))
    assert.equal(failBody.stack, undefined)

    const rVerFail = await fetch(`${API}/api/v1/admin/backup/verify`, { method: 'POST', headers: auth })
    assert.equal(rVerFail.status, 500)
    const verFailBody = await rVerFail.json()
    assert.equal(verFailBody.ok, false)
    assert.ok(!verFailBody.error.includes('t3.storageapi.example'))
    assert.ok(!verFailBody.error.includes(VALID_BACKUP_ENV.AWS_SECRET_ACCESS_KEY))
  })

  it('forbids setAdminBackupRunners when NODE_ENV === production', () => {
    const prevNodeEnv = process.env.NODE_ENV
    try {
      process.env.NODE_ENV = 'production'
      assert.throws(() => setAdminBackupRunners({ runBackup: async () => ({ ok: true }) }), /production/i)
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = prevNodeEnv
    }
  })

  it('GET /api/v1/health stays HTTP 200 across failing/stale/disabled states with zero secret leakage', async () => {
    // Failing + misconfigured + persisted secret-bearing error
    Object.assign(process.env, VALID_BACKUP_ENV)
    seedBackupStatus({
      last_backup_at: '2020-01-01T00:00:00.000Z',
      last_backup_ok: false,
      last_backup_error: `Get https://t3.storageapi.example/my-secret-bucket/config failed pass=${VALID_BACKUP_ENV.RESTIC_PASSWORD}`,
      consecutive_failures: 4,
      last_verify_at: '2020-01-01T00:00:00.000Z',
      last_verify_ok: false,
    })

    const r1 = await fetch(`${API}/api/v1/health`)
    assert.equal(r1.status, 200)
    const b1 = await r1.json()
    assert.deepEqual(Object.keys(b1.backup).sort(), PUBLIC_BACKUP_KEYS)
    assert.equal(b1.backup.enabled, true)
    assert.equal(b1.backup.stale, true)
    assert.equal(b1.backup.consecutive_failures, 4)
    const serialized = JSON.stringify(b1.backup)
    assert.ok(!serialized.includes('t3.storageapi.example'))
    assert.ok(!serialized.includes('my-secret-bucket'))
    assert.ok(!serialized.includes(VALID_BACKUP_ENV.RESTIC_PASSWORD))
    assert.ok(!serialized.includes('missing_env'))

    // Disabled
    delete process.env.BACKUP_ENABLED
    const r2 = await fetch(`${API}/api/v1/health`)
    assert.equal(r2.status, 200)
    const b2 = await r2.json()
    assert.equal(b2.backup.enabled, false)
    assert.equal(b2.backup.stale, false)
  })

  it('GET /api/v1/digest includes live backup block with stale and last_verify_ok', async () => {
    const auth = { Authorization: 'Bearer test-digest-secret-435' }

    // 1. Stale (enabled, never run)
    Object.assign(process.env, VALID_BACKUP_ENV)
    seedBackupStatus({ last_verify_at: '2026-12-28T00:00:00.000Z', last_verify_ok: true })
    const r1 = await fetch(`${API}/api/v1/digest`, { headers: auth })
    assert.equal(r1.status, 200)
    const d1 = await r1.json()
    assert.deepEqual(Object.keys(d1.backup).sort(), PUBLIC_BACKUP_KEYS)
    assert.equal(d1.backup.stale, true)
    assert.equal(d1.backup.last_verify_ok, true)

    // 2. Fresh (recent backup)
    seedBackupStatus({
      last_backup_at: new Date().toISOString(),
      last_backup_ok: true,
      last_verify_at: '2026-12-28T00:00:00.000Z',
      last_verify_ok: false,
    })
    const r2 = await fetch(`${API}/api/v1/digest`, { headers: auth })
    assert.equal(r2.status, 200)
    const d2 = await r2.json()
    assert.equal(d2.backup.stale, false)
    assert.equal(d2.backup.last_verify_ok, false)
  })
})

describe('scripts/ops/audit-data-volume.mjs', () => {
  const scriptPath = path.resolve(import.meta.dirname, '../scripts/ops/audit-data-volume.mjs')

  it('never imports src/db.js and never shells out to df', () => {
    const source = fs.readFileSync(scriptPath, 'utf8')
    assert.ok(!source.includes('src/db.js'), 'audit script must not import src/db.js')
    assert.ok(!source.includes('../src/db.js'), 'audit script must not import src/db.js')
    assert.ok(!source.includes('child_process'), 'audit script must not shell out to df')
  })

  it('skips dbstat scan by default for /data paths unless --scan-tables is set', () => {
    assert.equal(shouldScanTables('/data/402index.db', { scanTables: false }), false)
    assert.equal(shouldScanTables('/data/sub/402index.db', { scanTables: false }), false)
    assert.equal(shouldScanTables('/data/402index.db', { scanTables: true }), true)
    assert.equal(shouldScanTables('/tmp/402index.db', { scanTables: false }), true)
  })

  it('audits temp dir + SQLite DB via CLI without writing files or following symlinks', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), '402index-audit-'))
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), '402index-outside-'))
    try {
      const outsideFile = path.join(outsideDir, 'big-outside.bin')
      fs.writeFileSync(outsideFile, Buffer.alloc(1024 * 64, 0x41))

      const nestedDir = path.join(tmpDir, 'nested')
      fs.mkdirSync(nestedDir)
      fs.writeFileSync(path.join(nestedDir, 'note.txt'), 'hello-audit')
      fs.symlinkSync(outsideDir, path.join(tmpDir, 'outside-link'))

      const dbPath = path.join(tmpDir, '402index.db')
      const conn = new Database(dbPath)
      conn.pragma('journal_mode = DELETE')
      conn.exec('CREATE TABLE sample_items (id INTEGER PRIMARY KEY, payload TEXT)')
      const ins = conn.prepare('INSERT INTO sample_items (payload) VALUES (?)')
      for (let i = 0; i < 40; i++) ins.run('x'.repeat(250))
      conn.close()

      const beforeEntries = fs.readdirSync(tmpDir).sort()
      const stdout = execFileSync(process.execPath, [scriptPath, '--data-dir', tmpDir, '--db', dbPath], {
        encoding: 'utf8',
      })
      const afterEntries = fs.readdirSync(tmpDir).sort()
      assert.deepEqual(afterEntries, beforeEntries, 'audit script must not create or delete files')

      const report = JSON.parse(stdout)
      assert.equal(typeof report.filesystem.total_bytes, 'number')
      assert.equal(typeof report.filesystem.used_bytes, 'number')
      assert.equal(typeof report.filesystem.free_bytes, 'number')
      assert.equal(typeof report.filesystem.available_bytes, 'number')
      assert.equal(typeof report.filesystem.reserved_bytes, 'number')
      assert.equal(typeof report.directory.size_bytes, 'number')
      assert.equal(typeof report.directory.allocated_bytes, 'number')
      assert.equal(typeof report.unaccounted_bytes, 'number')
      assert.ok(report.directory.symlink_count >= 1)
      // Must NOT have followed symlink into outsideDir (64 KiB)
      assert.ok(report.directory.size_bytes < 64 * 1024 + fs.statSync(dbPath).size)

      assert.ok(report.sqlite, 'expected sqlite stats')
      assert.equal(report.sqlite.journal_mode, 'delete')
      assert.ok(report.sqlite.page_count > 0)
      assert.ok(report.sqlite.page_size > 0)
      assert.ok(Array.isArray(report.sqlite.tables))
      assert.ok(report.sqlite.tables.some(t => t.name === 'sample_items' && t.bytes > 0))
      assert.equal(report.sqlite.tables_skipped_reason, null)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
      fs.rmSync(outsideDir, { recursive: true, force: true })
    }
  })

  it('degrades cleanly when DB file does not exist', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), '402index-audit-nodb-'))
    try {
      const report = auditDataVolume({
        dataDir: tmpDir,
        dbPath: path.join(tmpDir, 'missing.db'),
      })
      assert.equal(report.sqlite, null)
      assert.ok(typeof report.sqlite_error === 'string' && report.sqlite_error.length > 0)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
