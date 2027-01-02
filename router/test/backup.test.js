import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import { openRouterDb } from '../dist/db.js';
import { loadConfig } from '../dist/config.js';
import { captureAndVerifySnapshotSync, runSnapshotInWorker } from '../dist/backup-snapshot-worker.js';
import {
  DEFAULT_SNAPSHOT_PATH,
  DEFAULT_RESTIC_CACHE_DIR,
  RESTIC_HOST,
  RESTIC_TAG,
  MIN_TMP_HEADROOM_BYTES,
  BACKUP_STALE_HOURS,
  BACKUP_STALE_MS,
  parsePositiveIntMs,
  buildResticEnv,
  sanitizeBackupText,
  constantTimeSecretEqual,
  createBackupController
} from '../dist/backup.js';
import { createRouterApp } from '../dist/index.js';
import { issueToken } from '../dist/auth.js';

const EXPECTED_PUBLIC_KEYS = [
  'enabled',
  'in_progress',
  'last_success_at',
  'age_hours',
  'stale',
  'last_lock_ms',
  'last_bytes',
  'last_snapshot_id',
  'last_error',
  'consecutive_failures',
  'last_verify_at',
  'last_verify_ok'
].sort();

function makeTempDir(prefix = 'router-backup-test-') {
  // Always under /tmp so snapshot/cache path assertions pass on macOS & Linux
  return fs.mkdtempSync(`/tmp/${prefix}`);
}

function baseEnv(overrides = {}) {
  return {
    ROUTER_STATE_KEY: 'ab'.repeat(32),
    SETTLEMENT_ADAPTER: 'mock',
    ROUTER_DATA_DIR: makeTempDir('router-data-'),
    ...overrides
  };
}

function enabledBackupEnv(overrides = {}) {
  return baseEnv({
    BACKUP_ENABLED: 'true',
    RESTIC_REPOSITORY: 's3:https://storage.test-bucket.example/test-router-bucket/restic',
    RESTIC_PASSWORD: 'test-restic-pass',
    AWS_ACCESS_KEY_ID: 'test-access-key-id',
    AWS_SECRET_ACCESS_KEY: 'test-secret-key',
    AWS_DEFAULT_REGION: 'us-east-1',
    ROUTER_ADMIN_SECRET: 'test-admin-secret',
    ...overrides
  });
}

function createFakeSpawn(handler) {
  const calls = [];
  const spawnFn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killedSignals = [];
    child.kill = (sig) => {
      child.killedSignals.push(sig);
      if (sig === 'SIGKILL') {
        setImmediate(() => child.emit('close', null, 'SIGKILL'));
      }
      return true;
    };
    const record = { cmd, args: [...args], opts, child };
    calls.push(record);

    setImmediate(() => {
      const outcome = handler(cmd, args, opts, child, calls.length);
      if (!outcome || outcome.hang) return;
      if (outcome.error) {
        child.emit('error', outcome.error);
        return;
      }
      if (outcome.stdoutChunks) {
        for (const chunk of outcome.stdoutChunks) {
          child.stdout.emit('data', Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
      } else if (outcome.stdout) {
        child.stdout.emit('data', Buffer.from(outcome.stdout));
      }
      if (outcome.stderr) {
        child.stderr.emit('data', Buffer.from(outcome.stderr));
      }
      child.emit('close', outcome.code ?? 0, outcome.signal ?? null);
    });

    return child;
  };
  spawnFn.calls = calls;
  return spawnFn;
}

async function startTestApp(config, overrides = {}) {
  const { app, shutdown, routerDb } = createRouterApp(config, overrides);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    routerDb,
    close: async () => {
      await shutdown();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

// ─── 1. DB schema & pragmas ───────────────────────────────────────────────────

test('openRouterDb sets busy_timeout=5000, keeps journal_mode=delete, and creates backup_runs idempotently', (t) => {
  const dir = makeTempDir('router-db-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const db1 = openRouterDb(dir);
  t.after(() => { if (db1.open) db1.close(); });

  assert.equal(String(db1.pragma('journal_mode', { simple: true })).toLowerCase(), 'delete');
  assert.equal(db1.pragma('busy_timeout', { simple: true }), 5000);

  const table = db1.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='backup_runs'").get();
  assert.ok(table, 'backup_runs table exists');

  const idx = db1.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_backup_runs_kind_id'").get();
  assert.ok(idx, 'idx_backup_runs_kind_id index exists');

  // CHECK constraints
  assert.throws(() => {
    db1.prepare(
      "INSERT INTO backup_runs (kind, ok, started_at, finished_at, duration_ms) VALUES ('other', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z', 1000)"
    ).run();
  }, /CHECK constraint/);

  assert.throws(() => {
    db1.prepare(
      "INSERT INTO backup_runs (kind, ok, started_at, finished_at, duration_ms) VALUES ('backup', 2, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z', 1000)"
    ).run();
  }, /CHECK constraint/);

  db1.close();
  // Re-opening is idempotent
  const db2 = openRouterDb(dir);
  t.after(() => { if (db2.open) db2.close(); });
  assert.equal(db2.pragma('busy_timeout', { simple: true }), 5000);
});

// ─── 2. Config parsing ────────────────────────────────────────────────────────

test('loadConfig parses native restic env vars, tuning vars, and ROUTER_ADMIN_SECRET without throwing when unset', () => {
  const unsetCfg = loadConfig(baseEnv());
  assert.equal(unsetCfg.adminSecret, '');
  assert.equal(unsetCfg.backup.enabled, false);
  assert.equal(unsetCfg.backup.configured, false);
  assert.equal(unsetCfg.backup.initialDelayMs, 300_000);
  assert.equal(unsetCfg.backup.checkIntervalMs, 3_600_000);
  assert.equal(unsetCfg.backup.backupIntervalMs, 86_400_000);
  assert.equal(unsetCfg.backup.verifyIntervalMs, 604_800_000);
  assert.equal(unsetCfg.backup.retryBackoffMs, 3_600_000);
  assert.equal(unsetCfg.backup.commandTimeoutMs, 1_800_000);

  // Incomplete backup config does not throw
  const partialCfg = loadConfig(baseEnv({ BACKUP_ENABLED: 'true', RESTIC_REPOSITORY: 's3:https://example.test/b' }));
  assert.equal(partialCfg.backup.enabled, true);
  assert.equal(partialCfg.backup.configured, false);
  assert.deepEqual(partialCfg.backup.missingEnv.sort(), ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'RESTIC_PASSWORD']);

  // Full config with tuning overrides and invalid/overflow tuning falling back to defaults
  const fullCfg = loadConfig(enabledBackupEnv({
    AWS_REGION: 'us-west-2',
    AWS_SESSION_TOKEN: 'test-session-token',
    SSL_CERT_FILE: '/etc/ssl/certs/ca-certificates.crt',
    SSL_CERT_DIR: '/etc/ssl/certs',
    BACKUP_INITIAL_DELAY_MS: '1000',
    BACKUP_CHECK_INTERVAL_MS: '2000',
    BACKUP_INTERVAL_MS: '3000',
    BACKUP_VERIFY_INTERVAL_MS: '4000',
    BACKUP_RETRY_BACKOFF_MS: '2147483647', // >= MAX_TIMER_MS -> fallback to default
    BACKUP_COMMAND_TIMEOUT_MS: '-5' // invalid -> fallback to default
  }));
  assert.equal(fullCfg.backup.enabled, true);
  assert.equal(fullCfg.backup.configured, true);
  assert.equal(fullCfg.backup.initialDelayMs, 1000);
  assert.equal(fullCfg.backup.checkIntervalMs, 2000);
  assert.equal(fullCfg.backup.backupIntervalMs, 3000);
  assert.equal(fullCfg.backup.verifyIntervalMs, 4000);
  assert.equal(fullCfg.backup.retryBackoffMs, 3_600_000);
  assert.equal(fullCfg.backup.commandTimeoutMs, 1_800_000);
  assert.equal(fullCfg.adminSecret, 'test-admin-secret');
});

test('exported constants and parsePositiveIntMs match spec', () => {
  assert.equal(DEFAULT_SNAPSHOT_PATH, '/tmp/router-backup.db');
  assert.equal(DEFAULT_RESTIC_CACHE_DIR, '/tmp/restic-cache');
  assert.equal(RESTIC_HOST, 'router');
  assert.equal(RESTIC_TAG, 'router');
  assert.equal(MIN_TMP_HEADROOM_BYTES, 512 * 1024 * 1024);
  assert.equal(BACKUP_STALE_HOURS, 36);
  assert.equal(BACKUP_STALE_MS, 36 * 3_600_000);
  assert.equal(parsePositiveIntMs('500', 100), 500);
  assert.equal(parsePositiveIntMs('0', 100), 100);
  assert.equal(parsePositiveIntMs('2147483647', 100), 100);
  assert.equal(parsePositiveIntMs('abc', 100), 100);
  assert.equal(constantTimeSecretEqual('test-secret', 'test-secret'), true);
  assert.equal(constantTimeSecretEqual('test-secret', 'other-secret'), false);
  assert.equal(constantTimeSecretEqual('   ', '   '), false);
});

// ─── 3. Snapshot worker ───────────────────────────────────────────────────────

test('captureAndVerifySnapshotSync and runSnapshotInWorker create verified snapshot and reject invalid inputs', async (t) => {
  const dir = makeTempDir('router-snap-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const db = openRouterDb(dir);
  db.prepare('INSERT INTO spend_ledger (sats, upstream) VALUES (?, ?)').run(42, 'https://example.test');
  const dbPath = join(dir, 'router.db');
  const snapPath = join(dir, 'snap.db');

  // Sync path
  const syncRes = captureAndVerifySnapshotSync({ dbPath, snapshotPath: snapPath });
  assert.ok(syncRes.snapshotBytes > 0);
  assert.equal(typeof syncRes.lockHeldMs, 'number');
  const verifyDb = new Database(snapPath, { readonly: true });
  assert.equal(verifyDb.prepare('SELECT sats FROM spend_ledger').get().sats, 42);
  verifyDb.close();
  fs.unlinkSync(snapPath);

  // Off-thread worker path
  const workerRes = await runSnapshotInWorker({ dbPath, snapshotPath: snapPath, timeoutMs: 15_000 });
  assert.ok(workerRes.snapshotBytes > 0);
  assert.ok(fs.existsSync(snapPath));
  fs.unlinkSync(snapPath);

  // Rejects :memory: and /data
  assert.throws(() => captureAndVerifySnapshotSync({ dbPath: ':memory:', snapshotPath: snapPath }), /in-memory/i);
  assert.throws(() => captureAndVerifySnapshotSync({ dbPath: 'file::memory:?cache=shared', snapshotPath: snapPath }), /in-memory/i);
  assert.throws(() => captureAndVerifySnapshotSync({ dbPath, snapshotPath: '/data/router-backup.db' }), /\/data/);

  // Rejects corrupted snapshot
  assert.throws(() => {
    captureAndVerifySnapshotSync({
      dbPath,
      snapshotPath: snapPath,
      copyFileSyncFn: (_src, dst) => fs.writeFileSync(dst, 'not-a-sqlite-database')
    });
  }, /integrity_check|file is not a database/i);
  if (fs.existsSync(snapPath)) fs.unlinkSync(snapPath);

  // Rejects non-delete journal mode
  db.pragma('journal_mode = WAL');
  assert.throws(() => captureAndVerifySnapshotSync({ dbPath, snapshotPath: snapPath }), /journal_mode=delete/);
  db.pragma('journal_mode = DELETE');
  db.close();

  // Worker timeout terminates worker and rejects with ETIMEDOUT
  await assert.rejects(
    () => runSnapshotInWorker({ dbPath, snapshotPath: snapPath, timeoutMs: 1 }),
    (err) => err.code === 'ETIMEDOUT' || /timed out/i.test(err.message)
  );
});

// ─── 4. buildResticEnv allowlist ──────────────────────────────────────────────

test('buildResticEnv builds allowlist-only env without secrets or HOME and rejects non-/tmp cacheDir', () => {
  const env = buildResticEnv({
    PATH: '/usr/bin:/bin',
    HOME: '/root',
    ROUTER_STATE_KEY: 'ab'.repeat(32),
    STRIPE_SECRET_KEY: 'test-stripe-key',
    BREEZ_API_KEY: 'test-breez-api-key',
    BREEZ_MNEMONIC: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
    ROUTER_ADMIN_SECRET: 'test-admin-secret',
    RESTIC_REPOSITORY: 's3:https://storage.example/bucket',
    RESTIC_PASSWORD: 'test-restic-pass',
    AWS_ACCESS_KEY_ID: 'test-access-key-id',
    AWS_SECRET_ACCESS_KEY: 'test-secret-key',
    AWS_DEFAULT_REGION: 'us-east-1',
    SSL_CERT_FILE: '/etc/ssl/cert.pem'
  }, { cacheDir: '/tmp/router-restic-cache' });

  assert.equal(env.TMPDIR, '/tmp');
  assert.equal(env.RESTIC_CACHE_DIR, '/tmp/router-restic-cache');
  assert.equal(env.RESTIC_REPOSITORY, 's3:https://storage.example/bucket');
  assert.equal(env.RESTIC_PASSWORD, 'test-restic-pass');
  assert.equal(env.AWS_ACCESS_KEY_ID, 'test-access-key-id');
  assert.equal(env.AWS_SECRET_ACCESS_KEY, 'test-secret-key');
  assert.equal(env.AWS_DEFAULT_REGION, 'us-east-1');
  assert.equal(env.SSL_CERT_FILE, '/etc/ssl/cert.pem');

  assert.equal('HOME' in env, false);
  assert.equal('ROUTER_STATE_KEY' in env, false);
  assert.equal('STRIPE_SECRET_KEY' in env, false);
  assert.equal('BREEZ_API_KEY' in env, false);
  assert.equal('BREEZ_MNEMONIC' in env, false);
  assert.equal('ROUTER_ADMIN_SECRET' in env, false);

  assert.throws(() => buildResticEnv({}, { cacheDir: '/data/restic-cache' }), /\/tmp/);
  assert.throws(() => buildResticEnv({}, { cacheDir: '/var/tmp/restic-cache' }), /\/tmp/);
});

// ─── 5. sanitizeBackupText redaction ──────────────────────────────────────────

test('sanitizeBackupText redacts all router + backup secrets, repo host/bucket/userinfo, auth headers, and S3 query params', () => {
  const secrets = {
    RESTIC_PASSWORD: 'test-restic-pass',
    AWS_ACCESS_KEY_ID: 'test-access-key-id',
    AWS_SECRET_ACCESS_KEY: 'test-secret-key',
    AWS_SESSION_TOKEN: 'test-session-token',
    RESTIC_REPOSITORY: 's3:https://user1:pass1@storage.example.internal/my-secret-bucket/router',
    ROUTER_ADMIN_SECRET: 'test-admin-secret',
    ROUTER_STATE_KEY: 'cd'.repeat(32),
    STRIPE_SECRET_KEY: 'test-stripe-key',
    BREEZ_API_KEY: 'test-breez-api-key',
    BREEZ_MNEMONIC: '  abandon   abandon\tabandon abandon abandon abandon abandon abandon abandon abandon abandon   about  '
  };

  const raw = [
    `pw=${secrets.RESTIC_PASSWORD}`,
    `ak=${secrets.AWS_ACCESS_KEY_ID}`,
    `sk=${secrets.AWS_SECRET_ACCESS_KEY}`,
    `st=${secrets.AWS_SESSION_TOKEN}`,
    `admin=${secrets.ROUTER_ADMIN_SECRET}`,
    `state=${secrets.ROUTER_STATE_KEY}`,
    `stripe=${secrets.STRIPE_SECRET_KEY}`,
    `breez_key=${secrets.BREEZ_API_KEY}`,
    `breez_raw=${secrets.BREEZ_MNEMONIC}`,
    'breez_collapsed=abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
    'repo=https://storage.example.internal/my-secret-bucket/router',
    'url=https://otheruser:otherpass@s3.example.test/obj?X-Amz-Signature=deadbeef&X-Amz-Credential=cred123&Signature=sig123&AWSAccessKeyId=key123',
    'Authorization: Bearer some-token-value',
    'AWS4-HMAC-SHA256 Credential=abc/20260101/us-east-1/s3/aws4_request'
  ].join('\n');

  const cleaned = sanitizeBackupText(raw, secrets, 2000);
  for (const forbidden of [
    'test-restic-pass',
    'test-access-key-id',
    'test-secret-key',
    'test-session-token',
    'test-admin-secret',
    'cd'.repeat(32),
    'test-stripe-key',
    'test-breez-api-key',
    'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
    'abandon   abandon',
    'storage.example.internal',
    'my-secret-bucket',
    'user1:pass1',
    'otheruser:otherpass',
    'some-token-value',
    'deadbeef',
    'cred123',
    'sig123',
    'key123',
    'abc/20260101'
  ]) {
    assert.equal(cleaned.includes(forbidden), false, `should redact ${forbidden}, got: ${cleaned}`);
  }
});

// ─── 6. runBackup & runVerify lifecycle, restic semantics, pruning, closed-DB ─

test('runBackup unlinks orphan before statfs, checks 512 MiB headroom, initializes only on code 10, unlinks before forget --prune, and persists backup_runs', async (t) => {
  const dir = makeTempDir('router-run-');
  const snapPath = join(dir, 'router-backup.db');
  const cacheDir = join(dir, 'restic-cache');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const env = enabledBackupEnv({ ROUTER_DATA_DIR: dir });
  const cfg = loadConfig(env);
  const db = openRouterDb(dir);
  t.after(() => { if (db.open) db.close(); });

  // Create orphan snapshot to verify unlink happens BEFORE statfsSync
  fs.writeFileSync(snapPath, 'orphan');
  const events = [];

  const spawnFn = createFakeSpawn((_cmd, args) => {
    events.push(`restic:${args[0]}`);
    if (args[0] === 'cat' && args[1] === 'config') {
      return { code: 10, stderr: 'Is there a repository at the following location?' };
    }
    if (args[0] === 'init') {
      return { code: 0, stdout: 'created restic repository' };
    }
    if (args[0] === 'backup') {
      assert.deepEqual(args, ['backup', '--host', 'router', '--tag', 'router', '--json', '--', snapPath]);
      // Emit > 64 KiB before summary line to verify streaming JSON line parser
      const bigPadding = JSON.stringify({ message_type: 'status', percent_done: 0.5, pad: 'x'.repeat(20_000) }) + '\n';
      return {
        code: 0,
        stdoutChunks: [
          bigPadding, bigPadding, bigPadding, bigPadding,
          JSON.stringify({ message_type: 'summary', snapshot_id: 'snap1234abcd' }) + '\n'
        ]
      };
    }
    if (args[0] === 'forget') {
      // Snapshot MUST already be unlinked before forget --prune runs
      assert.equal(fs.existsSync(snapPath), false, 'snapshot unlinked before forget --prune');
      assert.deepEqual(args, [
        'forget', '--host', 'router', '--tag', 'router', '--group-by', 'host,tags',
        '--keep-daily', '7', '--keep-weekly', '4', '--keep-monthly', '3', '--prune'
      ]);
      return { code: 0 };
    }
    return { code: 1, stderr: 'unexpected command' };
  });

  const controller = createBackupController({
    db,
    config: cfg,
    dbPath: join(dir, 'router.db'),
    snapshotPath: snapPath,
    cacheDir,
    unlinkSyncFn: (p) => {
      events.push(`unlink:${p}`);
      fs.unlinkSync(p);
    },
    statfsSyncFn: (p) => {
      events.push(`statfs:${p}`);
      assert.equal(fs.existsSync(snapPath), false, 'orphan unlinked before statfsSync');
      return { bavail: 1_000_000, bsize: 4096 };
    },
    snapshotFn: async ({ snapshotPath: sp }) => {
      events.push('snapshot');
      fs.writeFileSync(sp, 'snapshot-bytes');
      return { snapshotBytes: 14, warmupMs: 1, lockHeldMs: 5, integrityMs: 2 };
    },
    spawnFn
  });

  const res = await controller.runBackup();
  assert.equal(res.ok, true);
  assert.equal(res.snapshotId, 'snap1234abcd');
  assert.equal(res.bytes, 14);
  assert.equal(res.lockHeldMs, 5);

  const unlinkIdx = events.findIndex((e) => e.startsWith('unlink:'));
  const statfsIdx = events.findIndex((e) => e.startsWith('statfs:'));
  assert.ok(unlinkIdx >= 0 && statfsIdx > unlinkIdx, 'orphan unlink runs before statfsSync');

  const row = db.prepare("SELECT * FROM backup_runs WHERE kind = 'backup' ORDER BY id DESC LIMIT 1").get();
  assert.equal(row.ok, 1);
  assert.equal(row.snapshot_id, 'snap1234abcd');
  assert.equal(row.bytes, 14);
  assert.equal(row.lock_ms, 5);
  assert.match(row.started_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.match(row.finished_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
});

test('runBackup guards: insufficient /tmp headroom, /data paths, :memory:, init NOT called on non-10 exit, lock retry once on exit 11', async (t) => {
  const dir = makeTempDir('router-guards-');
  const snapPath = join(dir, 'snap.db');
  const cacheDir = join(dir, 'cache');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cfg = loadConfig(enabledBackupEnv({ ROUTER_DATA_DIR: dir }));
  const db = openRouterDb(dir);
  t.after(() => { if (db.open) db.close(); });

  // 1. Insufficient /tmp free space (< dbBytes + 512 MiB)
  const lowSpaceCtrl = createBackupController({
    db,
    config: cfg,
    dbPath: join(dir, 'router.db'),
    snapshotPath: snapPath,
    cacheDir,
    statfsSyncFn: () => ({ bavail: 100, bsize: 4096 }),
    spawnFn: createFakeSpawn(() => { throw new Error('should not spawn'); })
  });
  const lowRes = await lowSpaceCtrl.runBackup();
  assert.equal(lowRes.ok, false);
  assert.match(lowRes.error, /Insufficient \/tmp free space/i);

  // 2. Rejects /data snapshotPath & local /data repo & :memory: dbPath
  for (const bad of [
    { dbPath: ':memory:', snapshotPath: snapPath, repo: cfg.backup.repository, match: /in-memory/i },
    { dbPath: join(dir, 'router.db'), snapshotPath: '/data/router-backup.db', repo: cfg.backup.repository, match: /\/data/ },
    { dbPath: join(dir, 'router.db'), snapshotPath: snapPath, repo: '/data/restic-repo', match: /\/data/ },
    { dbPath: join(dir, 'router.db'), snapshotPath: snapPath, repo: 'local:/data/restic-repo', match: /\/data/ }
  ]) {
    const badCfg = loadConfig(enabledBackupEnv({ ROUTER_DATA_DIR: dir, RESTIC_REPOSITORY: bad.repo }));
    const ctrl = createBackupController({
      db,
      config: badCfg,
      dbPath: bad.dbPath,
      snapshotPath: bad.snapshotPath,
      cacheDir
    });
    const r = await ctrl.runBackup();
    assert.equal(r.ok, false);
    assert.match(r.error, bad.match);
  }

  // 3. cat config exit code 1 MUST NOT call init
  const non10Spawn = createFakeSpawn((_cmd, args) => {
    if (args[0] === 'cat') return { code: 1, stderr: 'wrong password or network error' };
    if (args[0] === 'init') throw new Error('init must not be called on exit code 1');
    return { code: 0 };
  });
  const non10Ctrl = createBackupController({
    db,
    config: cfg,
    dbPath: join(dir, 'router.db'),
    snapshotPath: snapPath,
    cacheDir,
    statfsSyncFn: () => ({ bavail: 1_000_000, bsize: 4096 }),
    spawnFn: non10Spawn
  });
  const non10Res = await non10Ctrl.runBackup();
  assert.equal(non10Res.ok, false);
  assert.equal(non10Spawn.calls.some((c) => c.args[0] === 'init'), false);

  // 4. Exit code 11 unlocks and retries ONCE
  let backupAttempts = 0;
  const lockSpawn = createFakeSpawn((_cmd, args) => {
    if (args[0] === 'cat') return { code: 0 };
    if (args[0] === 'backup') {
      backupAttempts += 1;
      if (backupAttempts === 1) return { code: 11, stderr: 'repository is already locked' };
      return { code: 0, stdout: JSON.stringify({ message_type: 'summary', snapshot_id: 'afterunlock' }) + '\n' };
    }
    if (args[0] === 'unlock') return { code: 0 };
    if (args[0] === 'forget') return { code: 0 };
    return { code: 0 };
  });
  const lockCtrl = createBackupController({
    db,
    config: cfg,
    dbPath: join(dir, 'router.db'),
    snapshotPath: snapPath,
    cacheDir,
    statfsSyncFn: () => ({ bavail: 1_000_000, bsize: 4096 }),
    snapshotFn: async ({ snapshotPath: sp }) => {
      fs.writeFileSync(sp, 'ok');
      return { snapshotBytes: 2, warmupMs: 1, lockHeldMs: 1, integrityMs: 1 };
    },
    spawnFn: lockSpawn
  });
  const lockRes = await lockCtrl.runBackup();
  assert.equal(lockRes.ok, true);
  assert.equal(lockRes.snapshotId, 'afterunlock');
  assert.equal(lockSpawn.calls.filter((c) => c.args[0] === 'unlock').length, 1);
  assert.equal(backupAttempts, 2);

  // 5. init race ("config file already exists") re-probes cat config and succeeds
  let catCalls = 0;
  const raceSpawn = createFakeSpawn((_cmd, args) => {
    if (args[0] === 'cat') {
      catCalls += 1;
      return catCalls === 1 ? { code: 10, stderr: 'no repo' } : { code: 0 };
    }
    if (args[0] === 'init') return { code: 1, stderr: 'Fatal: create repository failed: config file already exists' };
    if (args[0] === 'backup') return { code: 0, stdout: JSON.stringify({ message_type: 'summary', snapshot_id: 'race-ok' }) + '\n' };
    return { code: 0 };
  });
  const raceCtrl = createBackupController({
    db,
    config: cfg,
    dbPath: join(dir, 'router.db'),
    snapshotPath: snapPath,
    cacheDir,
    statfsSyncFn: () => ({ bavail: 1_000_000, bsize: 4096 }),
    snapshotFn: async ({ snapshotPath: sp }) => {
      fs.writeFileSync(sp, 'ok');
      return { snapshotBytes: 2, warmupMs: 1, lockHeldMs: 1, integrityMs: 1 };
    },
    spawnFn: raceSpawn
  });
  const raceRes = await raceCtrl.runBackup();
  assert.equal(raceRes.ok, true);
  assert.equal(raceRes.snapshotId, 'race-ok');
  assert.equal(catCalls, 2);

  // 6. Command timeout sends SIGTERM then SIGKILL, and unlinks snapshot in finally
  const timeoutCfg = loadConfig(enabledBackupEnv({
    ROUTER_DATA_DIR: dir,
    BACKUP_COMMAND_TIMEOUT_MS: '30'
  }));
  const timeoutSpawn = createFakeSpawn((_cmd, args) => {
    if (args[0] === 'cat') return { code: 0 };
    if (args[0] === 'backup') return { hang: true };
    return { code: 0 };
  });
  const timeoutCtrl = createBackupController({
    db,
    config: timeoutCfg,
    dbPath: join(dir, 'router.db'),
    snapshotPath: snapPath,
    cacheDir,
    statfsSyncFn: () => ({ bavail: 1_000_000, bsize: 4096 }),
    snapshotFn: async ({ snapshotPath: sp }) => {
      fs.writeFileSync(sp, 'must-be-cleaned-up');
      return { snapshotBytes: 18, warmupMs: 1, lockHeldMs: 1, integrityMs: 1 };
    },
    spawnFn: timeoutSpawn,
    killGraceMs: 20
  });
  const timeoutRes = await timeoutCtrl.runBackup();
  assert.equal(timeoutRes.ok, false);
  assert.match(timeoutRes.error, /timed out/i);
  assert.equal(fs.existsSync(snapPath), false, 'snapshot unlinked in finally after backup timeout');
  const backupCall = timeoutSpawn.calls.find((c) => c.args[0] === 'backup');
  assert.deepEqual(backupCall.child.killedSignals, ['SIGTERM', 'SIGKILL']);
});

test('runVerify never calls init, fails on empty snapshots, runs check --read-data-subset=1/10, and never alters backup consecutive_failures', async (t) => {
  const dir = makeTempDir('router-verify-');
  const cacheDir = join(dir, 'cache');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cfg = loadConfig(enabledBackupEnv({ ROUTER_DATA_DIR: dir }));
  const db = openRouterDb(dir);
  t.after(() => { if (db.open) db.close(); });

  // Seed one failed backup run so consecutive_failures = 1
  db.prepare(
    "INSERT INTO backup_runs (kind, ok, started_at, finished_at, duration_ms, error) VALUES ('backup', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z', 1000, 'boom')"
  ).run();

  // Empty snapshot array fails
  const emptySpawn = createFakeSpawn((_cmd, args) => {
    if (args[0] === 'init') throw new Error('runVerify must never call init');
    if (args[0] === 'snapshots') {
      assert.deepEqual(args, ['snapshots', '--host', 'router', '--tag', 'router', '--json']);
      return { code: 0, stdout: '[]' };
    }
    throw new Error(`unexpected ${args[0]}`);
  });
  const emptyCtrl = createBackupController({ db, config: cfg, cacheDir, spawnFn: emptySpawn });
  const emptyRes = await emptyCtrl.runVerify();
  assert.equal(emptyRes.ok, false);
  assert.match(emptyRes.error, /No snapshots/i);
  assert.equal(emptyCtrl.getPublicStatus().consecutive_failures, 1, 'verify failure must not increment backup consecutive_failures');
  assert.equal(emptyCtrl.getPublicStatus().last_verify_ok, false);

  // Non-empty snapshot array runs check --read-data-subset=1/10
  const okSpawn = createFakeSpawn((_cmd, args) => {
    if (args[0] === 'init') throw new Error('runVerify must never call init');
    if (args[0] === 'snapshots') return { code: 0, stdout: JSON.stringify([{ id: 's1' }, { id: 's2' }]) };
    if (args[0] === 'check') {
      assert.deepEqual(args, ['check', '--read-data-subset=1/10']);
      return { code: 0 };
    }
    throw new Error(`unexpected ${args[0]}`);
  });
  const okCtrl = createBackupController({ db, config: cfg, cacheDir, spawnFn: okSpawn });
  const okRes = await okCtrl.runVerify();
  assert.equal(okRes.ok, true);
  assert.equal(okRes.snapshotCount, 2);
  const pub = okCtrl.getPublicStatus();
  assert.equal(pub.last_verify_ok, true);
  assert.ok(pub.last_verify_at);
  assert.equal(pub.consecutive_failures, 1, 'verify success must not reset backup consecutive_failures');
});

test('backup_runs pruning retains latest 200 rows while preserving latest ok=1 row per kind, and closed DB never throws', async (t) => {
  const dir = makeTempDir('router-prune-');
  const cacheDir = join(dir, 'cache');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cfg = loadConfig(enabledBackupEnv({ ROUTER_DATA_DIR: dir }));
  const db = openRouterDb(dir);
  t.after(() => { if (db.open) db.close(); });

  // Insert 1 successful backup + 1 successful verify, then 210 failed backup rows
  const ins = db.prepare(
    'INSERT INTO backup_runs (kind, ok, started_at, finished_at, duration_ms, snapshot_id) VALUES (?, ?, ?, ?, ?, ?)'
  );
  ins.run('backup', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z', 1000, 'oldest-ok-backup');
  ins.run('verify', 1, '2026-01-01T00:00:02.000Z', '2026-01-01T00:00:03.000Z', 1000, null);
  for (let i = 0; i < 210; i++) {
    ins.run('backup', 0, '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:01.000Z', 100, null);
  }

  // Trigger a verify failure to invoke write + prune
  const ctrl = createBackupController({
    db,
    config: cfg,
    cacheDir,
    spawnFn: createFakeSpawn(() => ({ code: 1, stderr: 'err' }))
  });
  await ctrl.runVerify();

  const total = db.prepare('SELECT COUNT(*) AS c FROM backup_runs').get().c;
  assert.equal(total, 202, 'retains latest 200 rows + 2 preserved latest ok=1 rows');
  const preservedBackup = db.prepare("SELECT snapshot_id FROM backup_runs WHERE kind = 'backup' AND ok = 1").get();
  const preservedVerify = db.prepare("SELECT id FROM backup_runs WHERE kind = 'verify' AND ok = 1").get();
  assert.equal(preservedBackup?.snapshot_id, 'oldest-ok-backup');
  assert.ok(preservedVerify);

  // Closed DB safety during async run
  let releaseSnap;
  const snapBarrier = new Promise((r) => { releaseSnap = r; });
  const closeCtrl = createBackupController({
    db,
    config: cfg,
    dbPath: join(dir, 'router.db'),
    snapshotPath: join(dir, 'snap.db'),
    cacheDir,
    statfsSyncFn: () => ({ bavail: 1_000_000, bsize: 4096 }),
    snapshotFn: async ({ snapshotPath: sp }) => {
      await snapBarrier;
      fs.writeFileSync(sp, 'x');
      return { snapshotBytes: 1, warmupMs: 1, lockHeldMs: 1, integrityMs: 1 };
    },
    spawnFn: createFakeSpawn((_cmd, args) => {
      if (args[0] === 'backup') return { code: 0, stdout: JSON.stringify({ message_type: 'summary', snapshot_id: 's-closed' }) + '\n' };
      return { code: 0 };
    })
  });

  const pending = closeCtrl.runBackup();
  db.close();
  releaseSnap();
  const closedRes = await pending;
  assert.equal(closedRes.ok, true);
  // getPublicStatus also survives closed DB
  const pub = closeCtrl.getPublicStatus();
  assert.deepEqual(Object.keys(pub).sort(), EXPECTED_PUBLIC_KEYS);
});

// ─── 7. Scheduler & per-instance isolation ────────────────────────────────────

test('scheduler does not fire at boot, triggers due backup/verify on tick, respects retryBackoffMs, and isolates concurrent apps', async (t) => {
  const dir1 = makeTempDir('router-sched1-');
  const dir2 = makeTempDir('router-sched2-');
  t.after(() => {
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  });

  let nowMs = Date.parse('2026-06-01T12:00:00.000Z');
  const now = () => nowMs;
  const cfg1 = loadConfig(enabledBackupEnv({
    ROUTER_DATA_DIR: dir1,
    BACKUP_INITIAL_DELAY_MS: '600000',
    BACKUP_INTERVAL_MS: '86400000',
    BACKUP_VERIFY_INTERVAL_MS: '604800000',
    BACKUP_RETRY_BACKOFF_MS: '3600000'
  }));
  const db1 = openRouterDb(dir1);
  t.after(() => { if (db1.open) db1.close(); });

  let failNext = true;
  const spawn1 = createFakeSpawn((_cmd, args) => {
    if (failNext) return { code: 1, stderr: 'transient error' };
    if (args[0] === 'backup') return { code: 0, stdout: JSON.stringify({ message_type: 'summary', snapshot_id: 'sched-snap' }) + '\n' };
    if (args[0] === 'snapshots') return { code: 0, stdout: JSON.stringify([{ id: 'sched-snap' }]) };
    return { code: 0 };
  });

  const ctrl1 = createBackupController({
    db: db1,
    config: cfg1,
    dbPath: join(dir1, 'router.db'),
    snapshotPath: join(dir1, 'snap.db'),
    cacheDir: join(dir1, 'cache'),
    statfsSyncFn: () => ({ bavail: 1_000_000, bsize: 4096 }),
    snapshotFn: async ({ snapshotPath: sp }) => {
      fs.writeFileSync(sp, 'x');
      return { snapshotBytes: 1, warmupMs: 1, lockHeldMs: 1, integrityMs: 1 };
    },
    spawnFn: spawn1,
    now
  });

  // Starting scheduler does NOT fire synchronously at boot
  ctrl1.start();
  t.after(() => ctrl1.stop());
  assert.equal(spawn1.calls.length, 0);

  // First tick: both backup and verify are due -> both run and fail
  const tick1 = await ctrl1.runScheduledTick();
  assert.deepEqual(tick1, { ranBackup: true, ranVerify: true });

  // 10 min later (< retryBackoffMs of 1h): neither runs
  nowMs += 10 * 60_000;
  const tick2 = await ctrl1.runScheduledTick();
  assert.deepEqual(tick2, { ranBackup: false, ranVerify: false });

  // 61 min after attempt (> retryBackoffMs): both retry and succeed
  nowMs += 55 * 60_000;
  failNext = false;
  const tick3 = await ctrl1.runScheduledTick();
  assert.deepEqual(tick3, { ranBackup: true, ranVerify: true });

  // Immediately after success: neither is due
  nowMs += 60_000;
  const tick4 = await ctrl1.runScheduledTick();
  assert.deepEqual(tick4, { ranBackup: false, ranVerify: false });

  // Per-instance isolation across two concurrent createRouterApp instances
  let releaseApp1;
  const app1Barrier = new Promise((r) => { releaseApp1 = r; });
  const app1 = await startTestApp(loadConfig(enabledBackupEnv({ ROUTER_DATA_DIR: dir1 })), {
    backup: {
      runBackup: async () => {
        await app1Barrier;
        return { ok: true, snapshotId: 'a1', bytes: 10, lockHeldMs: 1, durationMs: 5 };
      }
    }
  });
  t.after(app1.close);

  const app2 = await startTestApp(loadConfig(enabledBackupEnv({ ROUTER_DATA_DIR: dir2 })), {
    backup: {
      runBackup: async () => ({ ok: true, snapshotId: 'a2', bytes: 20, lockHeldMs: 2, durationMs: 6 })
    }
  });
  t.after(app2.close);

  const headers = { authorization: 'Bearer test-admin-secret' };
  const p1 = fetch(`${app1.baseUrl}/admin/backup`, { method: 'POST', headers });
  // Wait a tick for app1 to enter in-flight state
  await new Promise((r) => setTimeout(r, 25));

  // app1 is busy -> 409; app2 is completely isolated -> 200
  const busyRes = await fetch(`${app1.baseUrl}/admin/backup`, { method: 'POST', headers });
  assert.equal(busyRes.status, 409);

  const app2Res = await fetch(`${app2.baseUrl}/admin/backup`, { method: 'POST', headers });
  assert.equal(app2Res.status, 200);
  const app2Body = await app2Res.json();
  assert.equal(app2Body.snapshot_id, 'a2');

  releaseApp1();
  const app1Res = await p1;
  assert.equal(app1Res.status, 200);
});

// ─── 8. HTTP surface (/health, /admin/backup, /admin/backup/verify) ───────────

test('GET /health returns 200 with exact 12-field backup object, generic misconfigured error, and survives DB close', async (t) => {
  const dir = makeTempDir('router-health-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cfg = loadConfig(baseEnv({ ROUTER_DATA_DIR: dir, BACKUP_ENABLED: 'true' })); // misconfigured
  const app = await startTestApp(cfg);
  t.after(app.close);

  const res = await fetch(`${app.baseUrl}/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'ok');
  assert.equal(typeof body.uptime, 'number');
  assert.deepEqual(Object.keys(body.backup).sort(), EXPECTED_PUBLIC_KEYS);
  assert.equal(body.backup.enabled, true);
  assert.equal(body.backup.stale, true);
  assert.equal(body.backup.last_error, 'Backup enabled but not configured');
  assert.equal(JSON.stringify(body).includes('RESTIC_PASSWORD'), false, 'must not leak env var names');

  // Survives closed routerDb
  app.routerDb.close();
  const resAfterClose = await fetch(`${app.baseUrl}/health`);
  assert.equal(resAfterClose.status, 200);
  const bodyAfterClose = await resAfterClose.json();
  assert.equal(bodyAfterClose.status, 'ok');
  assert.deepEqual(Object.keys(bodyAfterClose.backup).sort(), EXPECTED_PUBLIC_KEYS);
});

test('POST /admin/backup and /admin/backup/verify enforce strict 503 -> 401 -> 503 -> 409 -> 200/500 order and reject MCP tokens', async (t) => {
  const dir = makeTempDir('router-admin-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. Unset or whitespace-only ROUTER_ADMIN_SECRET -> 503 before auth check
  for (const secret of ['', '   ']) {
    const app = await startTestApp(loadConfig(enabledBackupEnv({ ROUTER_DATA_DIR: dir, ROUTER_ADMIN_SECRET: secret })));
    for (const path of ['/admin/backup', '/admin/backup/verify']) {
      const res = await fetch(`${app.baseUrl}${path}`, { method: 'POST' });
      assert.equal(res.status, 503);
      assert.deepEqual(await res.json(), { ok: false, error: 'Admin not configured' });
    }
    await app.close();
  }

  // 2. Disabled backup: 401 for missing/wrong/MCP-token, 503 disabled for valid admin secret
  const disabledApp = await startTestApp(loadConfig(baseEnv({
    ROUTER_DATA_DIR: dir,
    ROUTER_ADMIN_SECRET: 'test-admin-secret'
  })));
  const mcpToken = issueToken(disabledApp.routerDb, 'agent-1');
  for (const path of ['/admin/backup', '/admin/backup/verify']) {
    const noAuth = await fetch(`${disabledApp.baseUrl}${path}`, { method: 'POST' });
    assert.equal(noAuth.status, 401);
    assert.deepEqual(await noAuth.json(), { ok: false, error: 'Unauthorized' });

    const wrongAuth = await fetch(`${disabledApp.baseUrl}${path}`, {
      method: 'POST',
      headers: { authorization: 'Bearer wrong-secret' }
    });
    assert.equal(wrongAuth.status, 401);

    const mcpAuth = await fetch(`${disabledApp.baseUrl}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${mcpToken}` }
    });
    assert.equal(mcpAuth.status, 401, 'MCP 402r_ token must be rejected on admin endpoints');

    const okAuth = await fetch(`${disabledApp.baseUrl}${path}`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-admin-secret' }
    });
    assert.equal(okAuth.status, 503);
    assert.deepEqual(await okAuth.json(), { ok: false, error: 'Backup is disabled' });
  }
  await disabledApp.close();

  // 3. Enabled but misconfigured -> generic 503 without env var names
  const misconfApp = await startTestApp(loadConfig(baseEnv({
    ROUTER_DATA_DIR: dir,
    BACKUP_ENABLED: 'true',
    ROUTER_ADMIN_SECRET: 'test-admin-secret'
  })));
  const misRes = await fetch(`${misconfApp.baseUrl}/admin/backup`, {
    method: 'POST',
    headers: { authorization: 'Bearer test-admin-secret' }
  });
  assert.equal(misRes.status, 503);
  const misBody = await misRes.json();
  assert.deepEqual(misBody, { ok: false, error: 'Backup enabled but not configured' });
  await misconfApp.close();

  // 4. Success + 500 sanitized error + ignores req.body / req.query
  const okApp = await startTestApp(loadConfig(enabledBackupEnv({ ROUTER_DATA_DIR: dir })), {
    backup: {
      runBackup: async () => ({ ok: true, snapshotId: 'snap-ok-1', bytes: 1234, lockHeldMs: 7, durationMs: 42 }),
      runVerify: async () => ({ ok: true, snapshotCount: 3, durationMs: 99 })
    }
  });
  const bRes = await fetch(`${okApp.baseUrl}/admin/backup?snapshotPath=/data/evil.db`, {
    method: 'POST',
    headers: { authorization: 'Bearer test-admin-secret', 'content-type': 'application/json' },
    body: JSON.stringify({ snapshotPath: '/data/evil.db', RESTIC_REPOSITORY: '/data/evil' })
  });
  assert.equal(bRes.status, 200);
  const bBody = await bRes.json();
  assert.equal(bBody.ok, true);
  assert.equal(bBody.snapshot_id, 'snap-ok-1');
  assert.equal(bBody.bytes, 1234);
  assert.equal(bBody.lock_ms, 7);
  assert.equal(bBody.duration_ms, 42);
  assert.deepEqual(Object.keys(bBody.backup).sort(), EXPECTED_PUBLIC_KEYS);

  const vRes = await fetch(`${okApp.baseUrl}/admin/backup/verify?subset=all`, {
    method: 'POST',
    headers: { authorization: 'Bearer test-admin-secret', 'content-type': 'application/json' },
    body: JSON.stringify({ force: true })
  });
  assert.equal(vRes.status, 200);
  const vBody = await vRes.json();
  assert.equal(vBody.ok, true);
  assert.equal(vBody.snapshot_count, 3);
  assert.equal(vBody.duration_ms, 99);
  assert.deepEqual(Object.keys(vBody.backup).sort(), EXPECTED_PUBLIC_KEYS);
  await okApp.close();

  // 5. Runner failure / throw returns 500 with sanitized error
  const failApp = await startTestApp(loadConfig(enabledBackupEnv({ ROUTER_DATA_DIR: dir })), {
    backup: {
      runBackup: async () => { throw new Error('boom with test-restic-pass and test-admin-secret'); },
      runVerify: async () => ({ ok: false, error: 'verify failed with test-secret-key' })
    }
  });
  const fbRes = await fetch(`${failApp.baseUrl}/admin/backup`, {
    method: 'POST',
    headers: { authorization: 'Bearer test-admin-secret' }
  });
  assert.equal(fbRes.status, 500);
  const fbBody = await fbRes.json();
  assert.equal(fbBody.ok, false);
  assert.equal(fbBody.error.includes('test-restic-pass'), false);
  assert.equal(fbBody.error.includes('test-admin-secret'), false);

  const fvRes = await fetch(`${failApp.baseUrl}/admin/backup/verify`, {
    method: 'POST',
    headers: { authorization: 'Bearer test-admin-secret' }
  });
  assert.equal(fvRes.status, 500);
  const fvBody = await fvRes.json();
  assert.equal(fvBody.ok, false);
  assert.equal(fvBody.error.includes('test-secret-key'), false);
  await failApp.close();
});
