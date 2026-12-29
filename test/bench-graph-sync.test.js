import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'

import { LADYBUG_AVAILABLE } from '../src/graph/ladybug.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')
const SCRIPT = join(ROOT, 'scripts', 'ops', 'bench-graph-sync.mjs')

function assertLadybugOrSkip(t) {
  if (!LADYBUG_AVAILABLE) {
    if (process.env.CI === 'true') {
      assert.fail('LADYBUG_AVAILABLE must be true when CI=true')
    }
    t.skip('@ladybugdb/core native addon not available in this local environment')
    return false
  }
  return true
}

describe('scripts/ops/bench-graph-sync.mjs smoke & safety (#465)', () => {
  const tempDirs = []
  after(() => {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses --db paths under /data with non-zero exit', () => {
    assert.throws(
      () =>
        execFileSync(process.execPath, [SCRIPT, '--db', '/data/402index.db', '--json'], {
          cwd: ROOT,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
      (err) => err.status !== 0 && /refus|\/data/i.test(String(err.stderr || err.message))
    )
  })

  it('runs --rows 200 --json without touching configured DB_PATH sentinel directory', (t) => {
    if (!assertLadybugOrSkip(t)) return
    const dir = mkdtempSync(join(tmpdir(), '402index-bench-sentinel-'))
    tempDirs.push(dir)
    const sentinelDb = join(dir, 'never-created', '402index.db')

    const out = execFileSync(
      process.execPath,
      [SCRIPT, '--rows', '200', '--buffer-pool-mb', '64', '--json'],
      {
        cwd: ROOT,
        env: { ...process.env, DB_PATH: sentinelDb },
        encoding: 'utf8',
      }
    )

    assert.equal(existsSync(dirname(sentinelDb)), false, 'bench script must NEVER create DB_PATH parent dir')
    const report = JSON.parse(out)
    assert.equal(report.rows, 200)
    assert.equal(report.cold_rebuild.ok, true)
    assert.equal(report.noop_tick.noop, true)
    assert.equal(report.delta_tick.ok, true)
    assert.notEqual(report.delta_tick.noop, true)
    assert.equal(report.full_reconcile.ok, true)
    assert.equal(report.concurrent_reads.errors, 0)
    assert.equal(report.concurrent_reads.total, 16)
    assert.equal(report.sqlite_queries.unused_index_present, false)
  })

  it('copies --db snapshot into an isolated temp dir without modifying source snapshot bytes or mtime', (t) => {
    if (!assertLadybugOrSkip(t)) return
    const dir = mkdtempSync(join(tmpdir(), '402index-bench-snap-'))
    tempDirs.push(dir)
    const snapPath = join(dir, 'source-snapshot.db')

    const seedDb = new Database(snapPath)
    seedDb.exec(`
      CREATE TABLE services (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        url TEXT NOT NULL,
        protocol TEXT NOT NULL,
        price_sats INTEGER,
        price_usd REAL,
        payment_asset TEXT,
        payment_network TEXT,
        category TEXT,
        provider TEXT,
        source TEXT NOT NULL DEFAULT 'bazaar',
        featured INTEGER DEFAULT 0,
        registered_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        health_status TEXT DEFAULT 'healthy',
        probe_status TEXT DEFAULT 'probeable',
        uptime_30d REAL,
        latency_p50_ms INTEGER,
        last_checked TEXT,
        http_method TEXT DEFAULT 'GET',
        reliability_score REAL,
        x402_payment_valid INTEGER,
        x402_facilitator_reachable INTEGER,
        x402_asset_known INTEGER,
        l402_compliant INTEGER,
        l402_degrade_reason TEXT,
        l402_format TEXT,
        lnget_compatible INTEGER,
        is_template INTEGER DEFAULT 0,
        is_demo INTEGER DEFAULT 0,
        verified INTEGER DEFAULT 0,
        domain_verified INTEGER DEFAULT 0,
        status TEXT DEFAULT 'active',
        provider_deleted INTEGER DEFAULT 0,
        hostname TEXT
      );
      CREATE TABLE sync_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `)
    const ins = seedDb.prepare(`
      INSERT INTO services (id, name, description, url, protocol, category, provider, health_status, price_usd, latency_p50_ms, hostname)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'healthy', 0.01, 100, ?)
    `)
    for (let i = 0; i < 25; i++) {
      ins.run(`snap-${i}`, `Snap API ${i}`, 'Test API', `https://snap-${i}.example/v1`, i % 2 === 0 ? 'L402' : 'x402', 'finance/pricing', `Prov${i}`, `snap-${i}.example`)
    }
    seedDb.close()

    const beforeStat = statSync(snapPath)
    const beforeBytes = readFileSync(snapPath)

    const out = execFileSync(
      process.execPath,
      [SCRIPT, '--db', snapPath, '--buffer-pool-mb', '64', '--json'],
      {
        cwd: ROOT,
        env: { ...process.env, DB_PATH: ':memory:' },
        encoding: 'utf8',
      }
    )
    const report = JSON.parse(out)
    assert.equal(report.cold_rebuild.ok, true)
    assert.equal(report.cold_rebuild.endpoints, 25)

    const afterStat = statSync(snapPath)
    const afterBytes = readFileSync(snapPath)
    assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs, 'Source snapshot mtime must not change')
    assert.deepEqual(afterBytes, beforeBytes, 'Source snapshot bytes must not change')
  })
})
