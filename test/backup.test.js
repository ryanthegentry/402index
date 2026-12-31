import { describe, it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'

import db from '../src/db.js'
import { runExclusive, isJobRunning, startBackupScheduler, stopBackupScheduler } from '../src/scheduler.js'
import { runExclusive as jobLockRunExclusive, isJobRunning as jobLockIsJobRunning } from '../src/services/job-lock.js'
import { captureAndVerifySnapshotSync, runSnapshotInWorker } from '../src/services/backup-snapshot-worker.js'
import {
  readBackupConfig,
  buildResticEnv,
  sanitizeBackupText,
  getBackupStatus,
  runBackup,
  runVerify,
  runScheduledBackupTick,
  BACKUP_JOB_NAME,
  BACKUP_STATUS_KEY,
  MIN_TMP_HEADROOM_BYTES,
} from '../src/services/backup.js'

const VALID_ENV = {
  PATH: '/usr/local/bin:/usr/bin:/bin',
  HOME: '/root',
  ADMIN_SECRET: 'super-secret-admin-token',
  NOSTR_PRIVATE_KEY: 'deadbeefdeadbeefdeadbeefdeadbeef',
  BACKUP_ENABLED: 'true',
  RESTIC_REPOSITORY: 's3:https://user123:repoPass456@s3.example.com/402index-backups',
  RESTIC_PASSWORD: 'My!Restic/Pass+Word=99',
  AWS_ACCESS_KEY_ID: 'test-aws-access-key-id-0001',
  AWS_SECRET_ACCESS_KEY: 'test-aws-secret-access-key-0001',
}

function makeFakeSpawn(handler) {
  const calls = []
  const spawnFn = (cmd, args, opts) => {
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.killedSignals = []
    child.kill = (sig = 'SIGTERM') => {
      child.killedSignals.push(sig)
      if (child._onKill) child._onKill(sig)
    }
    const call = { cmd, args, opts, child }
    calls.push(call)
    queueMicrotask(() => handler(call, calls))
    return child
  }
  return { spawnFn, calls }
}

function createTempSqliteDb(dir, name = 'test-402index.db', journalMode = 'DELETE') {
  const dbPath = path.join(dir, name)
  const conn = new Database(dbPath)
  conn.pragma(`journal_mode = ${journalMode}`)
  conn.exec('CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, val TEXT NOT NULL)')
  const ins = conn.prepare('INSERT INTO items (val) VALUES (?)')
  for (let i = 0; i < 50; i++) ins.run(`row-${i}-${'x'.repeat(200)}`)
  conn.close()
  return dbPath
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), '402index-backup-test-'))
}

function resetDbTables() {
  db.prepare("DELETE FROM sync_state WHERE key = ?").run(BACKUP_STATUS_KEY)
  db.prepare("DELETE FROM scheduler_events WHERE job IN ('backup.restic', 'backup.verify')").run()
}

describe('job-lock extraction and re-export', () => {
  it('re-exports identical runExclusive and isJobRunning from scheduler.js', () => {
    assert.strictEqual(runExclusive, jobLockRunExclusive)
    assert.strictEqual(isJobRunning, jobLockIsJobRunning)
  })
})

describe('backup config and disabled/misconfigured modes', () => {
  beforeEach(resetDbTables)
  afterEach(() => {
    stopBackupScheduler()
    resetDbTables()
  })

  it('disabled mode (unset or false): zero restic calls and getBackupStatus reports disabled', async () => {
    // Seed stale data in sync_state to prove live derivation overrides stale status
    db.prepare('INSERT INTO sync_state (key, value) VALUES (?, ?)').run(
      BACKUP_STATUS_KEY,
      JSON.stringify({ last_backup_ok: true, last_backup_at: '2026-12-01T00:00:00.000Z' })
    )

    const { spawnFn, calls } = makeFakeSpawn(() => {
      throw new Error('restic should never be called when disabled')
    })

    for (const env of [{}, { BACKUP_ENABLED: 'false' }, { BACKUP_ENABLED: '1' }]) {
      const status = getBackupStatus({ database: db, env })
      assert.equal(status.enabled, false)
      assert.equal(status.configured, false)
      assert.equal(status.running, false)
      assert.equal(status.last_backup_at, '2026-12-01T00:00:00.000Z')

      const res = await runBackup({ database: db, env, spawnFn })
      assert.equal(res.ok, false)
      assert.equal(res.skipped, true)
      assert.equal(calls.length, 0)

      const sched = startBackupScheduler({ env, database: db })
      assert.equal(sched.started, false)
      assert.equal(sched.reason, 'disabled')
    }
  })

  it('misconfigured mode (enabled with missing or whitespace-only env): does not throw, zero restic calls, logs only var names', async () => {
    const env = {
      BACKUP_ENABLED: 'true',
      RESTIC_REPOSITORY: '   ',
      RESTIC_PASSWORD: 'secret-value-must-not-log',
      AWS_ACCESS_KEY_ID: '',
      // AWS_SECRET_ACCESS_KEY omitted
    }
    const { spawnFn, calls } = makeFakeSpawn(() => {
      throw new Error('restic should not be called when misconfigured')
    })
    const logged = []
    const errMock = mock.method(console, 'error', (...a) => logged.push(a.join(' ')))
    try {
      const sched = startBackupScheduler({ env, database: db })
      assert.equal(sched.started, false)
      assert.equal(sched.reason, 'misconfigured')
      assert.deepEqual(sched.missingEnv, ['RESTIC_REPOSITORY', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'])

      const status = getBackupStatus({ database: db, env })
      assert.equal(status.enabled, true)
      assert.equal(status.configured, false)
      assert.deepEqual(status.missing_env, ['RESTIC_REPOSITORY', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'])
      assert.ok(status.error && status.error.includes('RESTIC_REPOSITORY'))
      assert.ok(!JSON.stringify(status).includes('secret-value-must-not-log'))

      const res = await runBackup({ database: db, env, spawnFn })
      assert.equal(res.ok, false)
      assert.equal(calls.length, 0)

      const verifyRes = await runVerify({ database: db, env, spawnFn })
      assert.equal(verifyRes.ok, false)
      assert.equal(calls.length, 0)
    } finally {
      errMock.mock.restore()
    }

    assert.ok(logged.length >= 1)
    for (const line of logged) {
      assert.ok(!line.includes('secret-value-must-not-log'))
      assert.match(line, /RESTIC_REPOSITORY/)
    }

    const ev = db.prepare("SELECT job, event, reason, detail FROM scheduler_events WHERE job = 'backup.restic' ORDER BY id DESC LIMIT 1").get()
    assert.equal(ev.event, 'misconfigured')
    assert.equal(ev.reason, 'missing-env')
    assert.ok(!ev.detail.includes('secret-value-must-not-log'))
  })

  it('validates timer/interval env vars and falls back safely on 0, negative, NaN, and >= 2^31-1', () => {
    const cfg = readBackupConfig({
      ...VALID_ENV,
      BACKUP_INITIAL_DELAY_MS: '0',
      BACKUP_CHECK_INTERVAL_MS: '-500',
      BACKUP_INTERVAL_MS: 'not-a-number',
      BACKUP_VERIFY_INTERVAL_MS: '2147483647',
      BACKUP_RETRY_BACKOFF_MS: '3000000000',
      BACKUP_COMMAND_TIMEOUT_MS: '12.5',
    })
    assert.equal(cfg.initialDelayMs, 300_000)
    assert.equal(cfg.checkIntervalMs, 3_600_000)
    assert.equal(cfg.backupIntervalMs, 86_400_000)
    assert.equal(cfg.verifyIntervalMs, 604_800_000)
    assert.equal(cfg.retryBackoffMs, 3_600_000)
    assert.equal(cfg.commandTimeoutMs, 1_800_000)
  })
})

describe('pre-flight guards', () => {
  let tmpDir
  beforeEach(() => {
    resetDbTables()
    tmpDir = makeTempDir()
  })
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
    resetDbTables()
  })

  it('rejects :memory: and file::memory: DB_PATH before running snapshot or restic', async () => {
    const { spawnFn, calls } = makeFakeSpawn(() => {})
    for (const dbPath of [':memory:', 'file::memory:', 'file::memory:?cache=shared']) {
      const res = await runBackup({ database: db, env: VALID_ENV, dbPath, spawnFn })
      assert.equal(res.ok, false)
      assert.match(res.error, /in-memory|memory/i)
      assert.equal(calls.length, 0)
    }
  })

  it('rejects snapshotPath or local RESTIC_REPOSITORY resolving under /data', async () => {
    const dbPath = createTempSqliteDb(tmpDir)
    const { spawnFn, calls } = makeFakeSpawn(() => {})

    const resSnap = await runBackup({
      database: db,
      env: VALID_ENV,
      dbPath,
      snapshotPath: '/data/402index-backup.db',
      spawnFn,
    })
    assert.equal(resSnap.ok, false)
    assert.match(resSnap.error, /\/data/)
    assert.equal(calls.length, 0)

    for (const badRepo of ['/data', '/data/restic-repo', 'local:/data/backups']) {
      const resRepo = await runBackup({
        database: db,
        env: { ...VALID_ENV, RESTIC_REPOSITORY: badRepo },
        dbPath,
        snapshotPath: path.join(tmpDir, 'snap.db'),
        spawnFn,
      })
      assert.equal(resRepo.ok, false)
      assert.match(resRepo.error, /Refusing local RESTIC_REPOSITORY/i)
      assert.equal(calls.length, 0)
    }
  })

  it('unlinks orphaned snapshot BEFORE calling statfsSync, fails closed on statfsSync error and low headroom', async () => {
    const dbPath = createTempSqliteDb(tmpDir)
    const snapshotPath = path.join(tmpDir, '402index-backup.db')
    fs.writeFileSync(snapshotPath, 'stale-orphan-data')

    const order = []
    const origUnlink = fs.unlinkSync
    const statfsThrows = () => {
      order.push('statfs')
      assert.equal(fs.existsSync(snapshotPath), false, 'orphan must be unlinked before statfsSync')
      throw new Error('EACCES statfs failed')
    }

    const { spawnFn, calls } = makeFakeSpawn(() => {})
    const res1 = await runBackup({
      database: db,
      env: VALID_ENV,
      dbPath,
      snapshotPath,
      statfsSyncFn: statfsThrows,
      unlinkSyncFn: (p) => { order.push('unlink'); return origUnlink(p) },
      spawnFn,
    })
    assert.equal(res1.ok, false)
    assert.match(res1.error, /statfs/i)
    assert.deepEqual(order.slice(0, 2), ['unlink', 'statfs'])
    assert.equal(calls.length, 0)

    // Low headroom: bavail * bsize < dbBytes + 512 MiB
    const dbBytes = fs.statSync(dbPath).size
    const res2 = await runBackup({
      database: db,
      env: VALID_ENV,
      dbPath,
      snapshotPath,
      statfsSyncFn: () => ({ bavail: Math.floor((dbBytes + MIN_TMP_HEADROOM_BYTES - 4096) / 4096), bsize: 4096 }),
      spawnFn,
    })
    assert.equal(res2.ok, false)
    assert.match(res2.error, /free space|headroom|disk/i)
    assert.equal(calls.length, 0)
  })
})

describe('real SQLite + worker_threads two-pass snapshot and integrity check', () => {
  let tmpDir
  beforeEach(() => {
    resetDbTables()
    tmpDir = makeTempDir()
  })
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
    resetDbTables()
  })

  it('runs Pass 1 + Pass 2 + integrity_check off-thread while concurrent main-thread writes complete without SQLITE_BUSY', async () => {
    const dbPath = createTempSqliteDb(tmpDir, 'live.db', 'DELETE')
    const snapshotPath = path.join(tmpDir, 'snap.db')

    const liveConn = new Database(dbPath)
    liveConn.pragma('journal_mode = DELETE')
    liveConn.pragma('busy_timeout = 5000')
    const insertStmt = liveConn.prepare('INSERT INTO items (val) VALUES (?)')

    try {
      const snapPromise = runSnapshotInWorker({ dbPath, snapshotPath, timeoutMs: 15_000 })

      // Perform concurrent writes on the main thread while the worker runs
      for (let i = 0; i < 20; i++) {
        insertStmt.run(`concurrent-write-${i}`)
      }

      const result = await snapPromise
      assert.ok(result.snapshotBytes > 0)
      assert.equal(typeof result.warmupMs, 'number')
      assert.equal(typeof result.lockHeldMs, 'number')
      assert.equal(typeof result.integrityMs, 'number')
      assert.equal(fs.existsSync(snapshotPath), true)

      const checkConn = new Database(snapshotPath, { readonly: true })
      const integrity = checkConn.pragma('integrity_check')
      assert.equal(integrity.length, 1)
      assert.equal(integrity[0].integrity_check, 'ok')
      checkConn.close()
    } finally {
      liveConn.close()
    }
  })

  it('fails closed on non-DELETE journal mode', async () => {
    const dbPath = createTempSqliteDb(tmpDir, 'wal.db', 'WAL')
    const snapshotPath = path.join(tmpDir, 'wal-snap.db')
    await assert.rejects(
      runSnapshotInWorker({ dbPath, snapshotPath, timeoutMs: 10_000 }),
      /journal_mode.*delete/i
    )
  })

  it('aborts before restic and unlinks snapshot in finally when integrity_check fails', async () => {
    const dbPath = createTempSqliteDb(tmpDir, 'corrupt-test.db', 'DELETE')
    const snapshotPath = path.join(tmpDir, 'corrupt-snap.db')

    // Corrupt copy simulated by injecting copyFileSync that writes garbage
    assert.throws(
      () => captureAndVerifySnapshotSync({
        dbPath,
        snapshotPath,
        copyFileSyncFn: (_src, dst) => {
          fs.writeFileSync(dst, Buffer.alloc(8192, 0xAB))
        },
      }),
      /integrity_check|malformed|not a database/i
    )

    // And in runBackup, a failing snapshotFn cleans up snapshotPath in finally and never calls restic backup/forget
    fs.writeFileSync(snapshotPath, 'partial-corrupt')
    const { spawnFn, calls } = makeFakeSpawn((call) => {
      if (call.args[0] === 'cat') call.child.emit('close', 0, null)
    })
    const res = await runBackup({
      database: db,
      env: VALID_ENV,
      dbPath,
      snapshotPath,
      statfsSyncFn: () => ({ bavail: 10_000_000, bsize: 4096 }),
      snapshotFn: async () => {
        fs.writeFileSync(snapshotPath, 'corrupt-bytes')
        throw new Error('Snapshot integrity_check failed')
      },
      spawnFn,
    })
    assert.equal(res.ok, false)
    assert.deepEqual(calls.map(c => c.args[0]), ['cat'])
    assert.equal(fs.existsSync(snapshotPath), false, 'snapshotPath must be unlinked in finally')
  })

  it('releases SHARED lock (ROLLBACK + close) if copyFileSync fails', () => {
    const dbPath = createTempSqliteDb(tmpDir, 'lock-release.db', 'DELETE')
    const snapshotPath = path.join(tmpDir, 'lock-release-snap.db')

    assert.throws(
      () => captureAndVerifySnapshotSync({
        dbPath,
        snapshotPath,
        copyFileSyncFn: () => { throw new Error('ENOSPC copy failed') },
      }),
      /ENOSPC copy failed/
    )

    // Verify we can immediately acquire an EXCLUSIVE write lock on the DB
    const writer = new Database(dbPath)
    writer.pragma('busy_timeout = 100')
    try {
      writer.exec('BEGIN EXCLUSIVE; INSERT INTO items (val) VALUES (\'after-fail\'); COMMIT;')
    } finally {
      writer.close()
    }
  })
})

describe('restic CLI contract, allowlisted env, early unlink, timeouts, and large stdout', () => {
  let tmpDir
  beforeEach(() => {
    resetDbTables()
    tmpDir = makeTempDir()
  })
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
    resetDbTables()
  })

  it('builds strictly allowlisted child env without ambient secrets or HOME', () => {
    const envWithoutOptional = buildResticEnv(VALID_ENV)
    assert.equal(envWithoutOptional.RESTIC_REPOSITORY, VALID_ENV.RESTIC_REPOSITORY)
    assert.equal(envWithoutOptional.RESTIC_PASSWORD, VALID_ENV.RESTIC_PASSWORD)
    assert.equal(envWithoutOptional.AWS_ACCESS_KEY_ID, VALID_ENV.AWS_ACCESS_KEY_ID)
    assert.equal(envWithoutOptional.AWS_SECRET_ACCESS_KEY, VALID_ENV.AWS_SECRET_ACCESS_KEY)
    assert.ok(envWithoutOptional.RESTIC_CACHE_DIR.startsWith('/tmp/'))
    assert.equal(envWithoutOptional.TMPDIR, '/tmp')
    assert.equal(envWithoutOptional.ADMIN_SECRET, undefined)
    assert.equal(envWithoutOptional.NOSTR_PRIVATE_KEY, undefined)
    assert.equal(envWithoutOptional.HOME, undefined)
    assert.equal(envWithoutOptional.AWS_DEFAULT_REGION, undefined)

    const envWithOptional = buildResticEnv({ ...VALID_ENV, AWS_DEFAULT_REGION: 'us-east-1', SSL_CERT_FILE: '/etc/ssl/cert.pem' })
    assert.equal(envWithOptional.AWS_DEFAULT_REGION, 'us-east-1')
    assert.equal(envWithOptional.SSL_CERT_FILE, '/etc/ssl/cert.pem')
  })

  it('runs cat config -> backup -> early unlink BEFORE forget --prune with exact args and handles >1 MiB stdout', async () => {
    const dbPath = createTempSqliteDb(tmpDir)
    const snapshotPath = path.join(tmpDir, '402index-backup.db')
    let snapshotExistedDuringForget = null

    const { spawnFn, calls } = makeFakeSpawn((call) => {
      assert.equal(call.cmd, 'restic')
      assert.equal(call.opts.shell, false)
      assert.equal(call.opts.env.ADMIN_SECRET, undefined)
      assert.equal(call.opts.env.HOME, undefined)
      assert.ok(call.opts.env.RESTIC_CACHE_DIR.startsWith('/tmp/'))

      if (call.args[0] === 'cat' && call.args[1] === 'config') {
        call.child.emit('close', 0, null)
      } else if (call.args[0] === 'backup') {
        // Emit > 1 MiB of progress JSON lines before summary line
        const filler = JSON.stringify({ message_type: 'status', percent_done: 0.5, pad: 'a'.repeat(4000) }) + '\n'
        for (let i = 0; i < 300; i++) call.child.stdout.emit('data', Buffer.from(filler))
        call.child.stdout.emit('data', Buffer.from(JSON.stringify({ message_type: 'summary', snapshot_id: 'abcdef123456' }) + '\n'))
        call.child.emit('close', 0, null)
      } else if (call.args[0] === 'forget') {
        snapshotExistedDuringForget = fs.existsSync(snapshotPath)
        call.child.emit('close', 0, null)
      }
    })

    const res = await runBackup({
      database: db,
      env: VALID_ENV,
      dbPath,
      snapshotPath,
      statfsSyncFn: () => ({ bavail: 10_000_000, bsize: 4096 }),
      spawnFn,
    })

    assert.equal(res.ok, true)
    assert.equal(res.snapshotId, 'abcdef123456')
    assert.equal(snapshotExistedDuringForget, false, 'snapshotPath MUST be unlinked before forget --prune')
    assert.equal(fs.existsSync(snapshotPath), false)

    assert.equal(calls.length, 3)
    assert.deepEqual(calls[0].args, ['cat', 'config'])
    assert.deepEqual(calls[1].args, ['backup', '--host', '402index', '--tag', '402index', '--json', '--', snapshotPath])
    assert.deepEqual(calls[2].args, [
      'forget', '--host', '402index', '--tag', '402index',
      '--group-by', 'host,tags',
      '--keep-daily', '7', '--keep-weekly', '4', '--keep-monthly', '3',
      '--prune',
    ])

    const status = getBackupStatus({ database: db, env: VALID_ENV })
    assert.equal(status.last_backup_ok, true)
    assert.equal(status.last_snapshot_id, 'abcdef123456')
    assert.ok(status.last_backup_bytes > 0)
    assert.equal(typeof status.last_lock_held_ms, 'number')
  })

  it('treats restic backup exit code 3 as a failure and cleans up snapshot', async () => {
    const dbPath = createTempSqliteDb(tmpDir)
    const snapshotPath = path.join(tmpDir, '402index-backup.db')

    const { spawnFn, calls } = makeFakeSpawn((call) => {
      if (call.args[0] === 'cat') call.child.emit('close', 0, null)
      else if (call.args[0] === 'backup') {
        call.child.stderr.emit('data', Buffer.from('incomplete backup warning'))
        call.child.emit('close', 3, null)
      }
    })

    const res = await runBackup({
      database: db,
      env: VALID_ENV,
      dbPath,
      snapshotPath,
      statfsSyncFn: () => ({ bavail: 10_000_000, bsize: 4096 }),
      spawnFn,
    })

    assert.equal(res.ok, false)
    assert.equal(calls.length, 2) // forget must not run
    assert.equal(fs.existsSync(snapshotPath), false)
  })

  it('enforces command timeout (SIGTERM -> SIGKILL) and releases runExclusive', async () => {
    const dbPath = createTempSqliteDb(tmpDir)
    const snapshotPath = path.join(tmpDir, '402index-backup.db')
    let capturedChild

    const { spawnFn } = makeFakeSpawn((call) => {
      if (call.args[0] === 'cat') call.child.emit('close', 0, null)
      else if (call.args[0] === 'backup') {
        capturedChild = call.child
        call.child._onKill = (sig) => {
          if (sig === 'SIGKILL') call.child.emit('close', null, 'SIGKILL')
        }
      }
    })

    const res = await runBackup({
      database: db,
      env: { ...VALID_ENV, BACKUP_COMMAND_TIMEOUT_MS: '40' },
      dbPath,
      snapshotPath,
      statfsSyncFn: () => ({ bavail: 10_000_000, bsize: 4096 }),
      snapshotFn: async ({ snapshotPath: sp }) => {
        fs.writeFileSync(sp, 'snap')
        return { snapshotBytes: 4, warmupMs: 1, lockHeldMs: 1, integrityMs: 1 }
      },
      killGraceMs: 25,
      spawnFn,
    })

    assert.equal(res.ok, false)
    assert.match(res.error, /timed out/i)
    assert.deepEqual(capturedChild.killedSignals, ['SIGTERM', 'SIGKILL'])
    assert.equal(isJobRunning(BACKUP_JOB_NAME), false)
    assert.equal(fs.existsSync(snapshotPath), false)
  })
})

describe('repo init, stale-lock recovery, and verify semantics', () => {
  let tmpDir
  beforeEach(() => {
    resetDbTables()
    tmpDir = makeTempDir()
  })
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
    resetDbTables()
  })

  it('cat config exit 10 triggers restic init; exit 12 (wrong password) aborts without init', async () => {
    const dbPath = createTempSqliteDb(tmpDir)
    const snapshotPath = path.join(tmpDir, 'snap.db')

    // Case 1: exit 10 -> init -> backup -> forget
    const fake1 = makeFakeSpawn((call) => {
      if (call.args[0] === 'cat') call.child.emit('close', 10, null)
      else if (call.args[0] === 'init') call.child.emit('close', 0, null)
      else if (call.args[0] === 'backup') {
        call.child.stdout.emit('data', Buffer.from(JSON.stringify({ message_type: 'summary', snapshot_id: 'snap-init-1' }) + '\n'))
        call.child.emit('close', 0, null)
      } else if (call.args[0] === 'forget') call.child.emit('close', 0, null)
    })

    const res1 = await runBackup({
      database: db,
      env: VALID_ENV,
      dbPath,
      snapshotPath,
      statfsSyncFn: () => ({ bavail: 10_000_000, bsize: 4096 }),
      spawnFn: fake1.spawnFn,
    })
    assert.equal(res1.ok, true)
    assert.deepEqual(fake1.calls.map(c => c.args[0]), ['cat', 'init', 'backup', 'forget'])

    // Case 2: exit 12 (wrong password) -> abort without init
    const fake2 = makeFakeSpawn((call) => {
      if (call.args[0] === 'cat') {
        call.child.stderr.emit('data', Buffer.from('wrong password or no key found'))
        call.child.emit('close', 12, null)
      }
    })

    const res2 = await runBackup({
      database: db,
      env: VALID_ENV,
      dbPath,
      snapshotPath,
      statfsSyncFn: () => ({ bavail: 10_000_000, bsize: 4096 }),
      spawnFn: fake2.spawnFn,
    })
    assert.equal(res2.ok, false)
    assert.deepEqual(fake2.calls.map(c => c.args[0]), ['cat'])

    // Case 3: init race (config file already exists) -> re-probe cat config once -> succeed
    let catCount = 0
    const fake3 = makeFakeSpawn((call) => {
      if (call.args[0] === 'cat') {
        catCount++
        call.child.emit('close', catCount === 1 ? 10 : 0, null)
      } else if (call.args[0] === 'init') {
        call.child.stderr.emit('data', Buffer.from('Fatal: create repository at ... failed: config file already exists'))
        call.child.emit('close', 1, null)
      } else if (call.args[0] === 'backup') {
        call.child.stdout.emit('data', Buffer.from(JSON.stringify({ message_type: 'summary', snapshot_id: 'snap-race-ok' }) + '\n'))
        call.child.emit('close', 0, null)
      } else if (call.args[0] === 'forget') call.child.emit('close', 0, null)
    })
    const res3 = await runBackup({
      database: db,
      env: VALID_ENV,
      dbPath,
      snapshotPath,
      statfsSyncFn: () => ({ bavail: 10_000_000, bsize: 4096 }),
      snapshotFn: async ({ snapshotPath: sp }) => {
        fs.writeFileSync(sp, 'snap')
        return { snapshotBytes: 4, warmupMs: 1, lockHeldMs: 1, integrityMs: 1 }
      },
      spawnFn: fake3.spawnFn,
    })
    assert.equal(res3.ok, true)
    assert.deepEqual(fake3.calls.map(c => c.args[0]), ['cat', 'init', 'cat', 'backup', 'forget'])
  })

  it('retries at most once via plain restic unlock (never --remove-all) on exit 11 or locked stderr', async () => {
    const dbPath = createTempSqliteDb(tmpDir)
    const snapshotPath = path.join(tmpDir, 'snap.db')
    let backupAttempts = 0

    const { spawnFn, calls } = makeFakeSpawn((call) => {
      if (call.args[0] === 'cat') call.child.emit('close', 0, null)
      else if (call.args[0] === 'backup') {
        backupAttempts++
        if (backupAttempts === 1) {
          call.child.stderr.emit('data', Buffer.from('unable to create lock in backend: repository is already locked'))
          call.child.emit('close', 11, null)
        } else {
          call.child.stdout.emit('data', Buffer.from(JSON.stringify({ message_type: 'summary', snapshot_id: 'snap-retry-ok' }) + '\n'))
          call.child.emit('close', 0, null)
        }
      } else if (call.args[0] === 'unlock') {
        assert.deepEqual(call.args, ['unlock'], 'MUST invoke plain restic unlock without --remove-all')
        call.child.emit('close', 0, null)
      } else if (call.args[0] === 'forget') {
        call.child.emit('close', 0, null)
      }
    })

    const res = await runBackup({
      database: db,
      env: VALID_ENV,
      dbPath,
      snapshotPath,
      statfsSyncFn: () => ({ bavail: 10_000_000, bsize: 4096 }),
      spawnFn,
    })

    assert.equal(res.ok, true)
    assert.equal(res.snapshotId, 'snap-retry-ok')
    assert.deepEqual(calls.map(c => c.args[0]), ['cat', 'backup', 'unlock', 'backup', 'forget'])
  })

  it('runVerify never calls init, fails on zero snapshots, and runs check --read-data-subset=1/10 when snapshots exist', async () => {
    // Zero snapshots -> fail
    const fakeEmpty = makeFakeSpawn((call) => {
      assert.notEqual(call.args[0], 'init')
      if (call.args[0] === 'snapshots') {
        call.child.stdout.emit('data', Buffer.from('[]\n'))
        call.child.emit('close', 0, null)
      }
    })
    const emptyRes = await runVerify({ database: db, env: VALID_ENV, spawnFn: fakeEmpty.spawnFn })
    assert.equal(emptyRes.ok, false)
    assert.match(emptyRes.error, /no snapshots/i)
    assert.deepEqual(fakeEmpty.calls.map(c => c.args[0]), ['snapshots'])

    // Non-empty snapshots -> check --read-data-subset=1/10
    const fakeOk = makeFakeSpawn((call) => {
      assert.notEqual(call.args[0], 'init')
      if (call.args[0] === 'snapshots') {
        call.child.stdout.emit('data', Buffer.from(JSON.stringify([{ id: 'snap1' }]) + '\n'))
        call.child.emit('close', 0, null)
      } else if (call.args[0] === 'check') {
        call.child.emit('close', 0, null)
      }
    })
    const okRes = await runVerify({ database: db, env: VALID_ENV, spawnFn: fakeOk.spawnFn })
    assert.equal(okRes.ok, true)
    assert.deepEqual(fakeOk.calls[0].args, ['snapshots', '--host', '402index', '--tag', '402index', '--json'])
    assert.deepEqual(fakeOk.calls[1].args, ['check', '--read-data-subset=1/10'])
  })
})

describe('secret redaction and sync_state resilience', () => {
  beforeEach(resetDbTables)
  afterEach(resetDbTables)

  it('redacts raw secrets, URL-encoded secrets, URL userinfo, Authorization headers, and S3 pre-signed URL params', () => {
    const encodedPass = encodeURIComponent(VALID_ENV.RESTIC_PASSWORD)
    const raw = [
      `repo=${VALID_ENV.RESTIC_REPOSITORY}`,
      `pass=${VALID_ENV.RESTIC_PASSWORD}`,
      `enc=${encodedPass}`,
      `key=${VALID_ENV.AWS_ACCESS_KEY_ID}`,
      `sec=${VALID_ENV.AWS_SECRET_ACCESS_KEY}`,
      'url=https://alice:hunter2@bucket.example.com/obj?X-Amz-Signature=deadbeef&X-Amz-Credential=AKIA123%2F2026&Signature=sig999&AWSAccessKeyId=AKIA999&ok=1',
      'Authorization: AWS4-HMAC-SHA256 Credential=AKIA123/2026, Signature=abc123',
    ].join(' | ')

    const cleaned = sanitizeBackupText(raw, VALID_ENV, 2000)
    for (const forbidden of [
      VALID_ENV.RESTIC_PASSWORD,
      encodedPass,
      VALID_ENV.AWS_ACCESS_KEY_ID,
      VALID_ENV.AWS_SECRET_ACCESS_KEY,
      'user123:repoPass456',
      'alice:hunter2',
      'deadbeef',
      'AKIA123',
      'sig999',
      'AKIA999',
      'abc123',
    ]) {
      assert.ok(!cleaned.includes(forbidden), `Expected sanitized text to omit "${forbidden}", got: ${cleaned}`)
    }
    assert.ok(cleaned.includes('ok=1'))
  })

  it('preserves backup fields across verify runs and vice versa, and tolerates corrupt JSON and SQLITE_FULL', async () => {
    const tmpDir = makeTempDir()
    try {
      const dbPath = createTempSqliteDb(tmpDir)
      const snapshotPath = path.join(tmpDir, 'snap.db')

      // 1. Run backup
      const fakeBackup = makeFakeSpawn((call) => {
        if (call.args[0] === 'cat') call.child.emit('close', 0, null)
        else if (call.args[0] === 'backup') {
          call.child.stdout.emit('data', Buffer.from(JSON.stringify({ message_type: 'summary', snapshot_id: 'keep-me-id' }) + '\n'))
          call.child.emit('close', 0, null)
        } else if (call.args[0] === 'forget') call.child.emit('close', 0, null)
      })
      await runBackup({
        database: db,
        env: VALID_ENV,
        dbPath,
        snapshotPath,
        statfsSyncFn: () => ({ bavail: 10_000_000, bsize: 4096 }),
        spawnFn: fakeBackup.spawnFn,
      })

      // 2. Run verify
      const fakeVerify = makeFakeSpawn((call) => {
        if (call.args[0] === 'snapshots') {
          call.child.stdout.emit('data', Buffer.from(JSON.stringify([{ id: 'keep-me-id' }]) + '\n'))
          call.child.emit('close', 0, null)
        } else if (call.args[0] === 'check') call.child.emit('close', 0, null)
      })
      await runVerify({ database: db, env: VALID_ENV, spawnFn: fakeVerify.spawnFn })

      const status = getBackupStatus({ database: db, env: VALID_ENV })
      assert.equal(status.last_backup_ok, true)
      assert.equal(status.last_snapshot_id, 'keep-me-id')
      assert.equal(status.last_verify_ok, true)
      assert.ok(status.last_verify_at)
      assert.equal(status.RESTIC_REPOSITORY, undefined)

      // 3. Corrupt sync_state JSON degrades gracefully
      db.prepare('UPDATE sync_state SET value = ? WHERE key = ?').run('{not-valid-json', BACKUP_STATUS_KEY)
      const degraded = getBackupStatus({ database: db, env: VALID_ENV })
      assert.equal(degraded.enabled, true)
      assert.equal(degraded.configured, true)
      assert.equal(degraded.last_backup_at, null)

      // 4. SQLITE_FULL write failure does not throw
      const fakeFullDb = {
        prepare: () => ({
          get: () => null,
          run: () => {
            const err = new Error('database or disk is full')
            err.code = 'SQLITE_FULL'
            throw err
          },
        }),
      }
      const warnMock = mock.method(console, 'warn', () => {})
      try {
        const res = await runVerify({ database: fakeFullDb, env: VALID_ENV, spawnFn: fakeVerify.spawnFn })
        assert.equal(res.ok, true)
      } finally {
        warnMock.mock.restore()
      }

      // 5. Secrets in restic stderr never leak into scheduler_events or sync_state
      const leakySpawn = makeFakeSpawn((call) => {
        call.child.stderr.emit(
          'data',
          Buffer.from(`Authorization: Bearer tok123 failed ${VALID_ENV.RESTIC_PASSWORD} https://u:p@s3.example.com/b?X-Amz-Signature=sigsecret`)
        )
        call.child.emit('close', 1, null)
      })
      const errMock = mock.method(console, 'error', () => {})
      try {
        const failRes = await runVerify({ database: db, env: VALID_ENV, spawnFn: leakySpawn.spawnFn })
        assert.equal(failRes.ok, false)
      } finally {
        errMock.mock.restore()
      }
      const row = db.prepare('SELECT value FROM sync_state WHERE key = ?').get(BACKUP_STATUS_KEY)
      const ev = db.prepare("SELECT detail FROM scheduler_events WHERE job = 'backup.verify' ORDER BY id DESC LIMIT 1").get()
      for (const blob of [row.value, ev.detail]) {
        assert.ok(!blob.includes(VALID_ENV.RESTIC_PASSWORD))
        assert.ok(!blob.includes('u:p@'))
        assert.ok(!blob.includes('sigsecret'))
        assert.ok(!blob.includes('tok123'))
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

describe('persisted-timestamp scheduling and runExclusive serialization', () => {
  beforeEach(resetDbTables)
  afterEach(() => {
    stopBackupScheduler()
    resetDbTables()
  })

  it('runs backup then verify sequentially on Day-7 tick without lock collision and respects failure backoff', async () => {
    const order = []
    let nowMs = Date.parse('2026-12-20T12:00:00.000Z')

    // Persisted timestamps: backup was 25h ago, verify was 8d ago -> both due
    db.prepare('INSERT INTO sync_state (key, value) VALUES (?, ?)').run(
      BACKUP_STATUS_KEY,
      JSON.stringify({
        last_backup_at: '2026-12-19T11:00:00.000Z',
        last_backup_attempt_at: '2026-12-19T11:00:00.000Z',
        last_verify_at: '2026-12-12T11:00:00.000Z',
        last_verify_attempt_at: '2026-12-12T11:00:00.000Z',
      })
    )

    const tickRes = await runScheduledBackupTick({
      database: db,
      env: VALID_ENV,
      now: () => nowMs,
      runBackupFn: async () => {
        order.push('backup:start')
        await new Promise(r => setTimeout(r, 15))
        order.push('backup:end')
        return { ok: true }
      },
      runVerifyFn: async () => {
        order.push('verify:start')
        await new Promise(r => setTimeout(r, 15))
        order.push('verify:end')
        return { ok: true }
      },
    })

    assert.deepEqual(order, ['backup:start', 'backup:end', 'verify:start', 'verify:end'])
    assert.equal(tickRes.ranBackup, true)
    assert.equal(tickRes.ranVerify, true)

    // Backoff check: if last_backup_attempt_at was 10 min ago, neither runs
    db.prepare('UPDATE sync_state SET value = ? WHERE key = ?').run(
      JSON.stringify({
        last_backup_at: null,
        last_backup_attempt_at: new Date(nowMs - 10 * 60_000).toISOString(),
        last_verify_at: null,
        last_verify_attempt_at: new Date(nowMs - 10 * 60_000).toISOString(),
      }),
      BACKUP_STATUS_KEY
    )

    let called = 0
    const backoffRes = await runScheduledBackupTick({
      database: db,
      env: VALID_ENV,
      now: () => nowMs,
      runBackupFn: async () => { called++; return { ok: true } },
      runVerifyFn: async () => { called++; return { ok: true } },
    })
    assert.equal(called, 0)
    assert.equal(backoffRes.ranBackup, false)
    assert.equal(backoffRes.ranVerify, false)
  })

  it('startBackupScheduler never runs synchronously at boot and fires after initialDelayMs', async () => {
    let ticks = 0
    const sched = startBackupScheduler({
      env: { ...VALID_ENV, BACKUP_INITIAL_DELAY_MS: '30', BACKUP_CHECK_INTERVAL_MS: '5000' },
      database: db,
      tickFn: async () => { ticks++ },
    })
    assert.equal(sched.started, true)
    assert.equal(ticks, 0, 'must not run synchronously at boot')
    await new Promise(r => setTimeout(r, 60))
    stopBackupScheduler()
    assert.equal(ticks, 1)
  })

  it('serializes concurrent runBackup and runVerify via runExclusive(backup.restic) and records skipped event', async () => {
    let release
    let notifyBackupStarted
    const backupStarted = new Promise(r => { notifyBackupStarted = r })
    const tmpDir = makeTempDir()
    try {
      const dbPath = createTempSqliteDb(tmpDir)
      const snapshotPath = path.join(tmpDir, 'snap.db')

      const fakeSlow = makeFakeSpawn((call) => {
        if (call.args[0] === 'cat') call.child.emit('close', 0, null)
        else if (call.args[0] === 'backup') {
          release = () => {
            call.child.stdout.emit('data', Buffer.from(JSON.stringify({ message_type: 'summary', snapshot_id: 'slow-1' }) + '\n'))
            call.child.emit('close', 0, null)
          }
          notifyBackupStarted()
        } else if (call.args[0] === 'forget') call.child.emit('close', 0, null)
      })

      const firstPromise = runBackup({
        database: db,
        env: VALID_ENV,
        dbPath,
        snapshotPath,
        statfsSyncFn: () => ({ bavail: 10_000_000, bsize: 4096 }),
        snapshotFn: async ({ snapshotPath: sp }) => {
          fs.writeFileSync(sp, 'snap')
          return { snapshotBytes: 4, warmupMs: 1, lockHeldMs: 1, integrityMs: 1 }
        },
        spawnFn: fakeSlow.spawnFn,
      })

      await backupStarted
      assert.equal(isJobRunning(BACKUP_JOB_NAME), true)

      const overlappingVerify = await runVerify({ database: db, env: VALID_ENV, spawnFn: fakeSlow.spawnFn })
      assert.deepEqual(overlappingVerify, { skipped: true })

      const skippedEvent = db.prepare("SELECT job, event, reason FROM scheduler_events WHERE job = 'backup.restic' AND event = 'skipped' ORDER BY id DESC LIMIT 1").get()
      assert.equal(skippedEvent.reason, 'previous-run-active')

      release()
      const firstResult = await firstPromise
      assert.equal(firstResult.ok, true)
      assert.equal(isJobRunning(BACKUP_JOB_NAME), false)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
