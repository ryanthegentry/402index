import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'

import db from '../src/db.js'
import { BACKUP_STATUS_KEY } from '../src/services/backup.js'
import { OUTCOMES_WATERMARK_KEY } from '../src/services/outcomes-sync.js'
import {
  listUndoBatches,
  writePendingUndoLog,
  markUndoLogCommitted,
  markUndoLogAborted,
  rollbackBatch,
  UndoLogError,
  APPLIED_SUFFIX,
} from '../src/ops/undo-log.js'
import {
  setAdminRouterProxyTimeoutMs,
  resetAdminRouterProxyTimeoutMs,
} from '../src/routes/api/admin.js'
import { adminPage } from '../src/views/admin.js'

const ADMIN_SECRET = 'test-admin-ops-secret-490'
const ROUTER_SECRET = 'test-router-internal-secret-490'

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

function sortedKeys(obj) {
  return Object.keys(obj).sort()
}

function createStubRouter() {
  let handler = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  }
  const requests = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8')
      let jsonBody = null
      if (rawBody) {
        try { jsonBody = JSON.parse(rawBody) } catch {}
      }
      requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        rawBody,
        jsonBody,
      })
      handler(req, res, { rawBody, jsonBody })
    })
  })
  return {
    requests,
    setHandler(fn) { handler = fn },
    clearRequests() { requests.length = 0 },
    start() {
      return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          resolve(`http://127.0.0.1:${server.address().port}`)
        })
      })
    },
    stop() {
      return new Promise(resolve => server.close(resolve))
    },
  }
}

function resetAdminOpsDbState() {
  db.prepare('DELETE FROM router_outcomes').run()
  db.prepare('DELETE FROM sync_state WHERE key IN (?, ?)').run(BACKUP_STATUS_KEY, OUTCOMES_WATERMARK_KEY)
  db.prepare("DELETE FROM services WHERE id LIKE 'ops-test-svc-%'").run()
}

// ─── 1. Unit tests for listUndoBatches() ─────────────────────────────────────

describe('listUndoBatches() pure read-only metadata lister', () => {
  let tmpRoot

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), '402index-undo-list-'))
  })

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('does not import src/db.js or src/services/job-lock.js', () => {
    const src = fs.readFileSync(path.resolve(import.meta.dirname, '../src/ops/undo-log.js'), 'utf8')
    assert.ok(!/^\s*import\b[^;]*(?:\.\.\/db\.js|job-lock\.js)/m.test(src), 'undo-log.js must not import src/db.js or job-lock.js')
  })

  it('returns empty list on missing undoDir without creating the directory', () => {
    const missingDir = path.join(tmpRoot, 'does-not-exist')
    const result = listUndoBatches({ undoDir: missingDir })
    assert.deepEqual(result, { batches: [], total: 0, limit: 50 })
    assert.equal(fs.existsSync(missingDir), false, 'listUndoBatches must never call mkdirSync')
  })

  it('rejects symlinked undoDir with SYMLINK_REJECTED (400)', () => {
    const realDir = path.join(tmpRoot, 'real')
    const linkDir = path.join(tmpRoot, 'link')
    fs.mkdirSync(realDir)
    fs.symlinkSync(realDir, linkDir)

    assert.throws(
      () => listUndoBatches({ undoDir: linkDir }),
      (err) => err instanceof UndoLogError && err.code === 'SYMLINK_REJECTED' && err.statusCode === 400
    )
  })

  it('skips symlinked files, corrupt JSON, non-object JSON, and invalid batchId filenames', () => {
    const undoDir = path.join(tmpRoot, 'undo')
    const outsideFile = path.join(tmpRoot, 'outside.json')
    fs.mkdirSync(undoDir)
    fs.writeFileSync(outsideFile, JSON.stringify({ batch_id: 'outside', state: 'committed' }))

    // Valid batch
    writePendingUndoLog({
      batch_id: 'valid_batch_1',
      kind: 'janitor_tick',
      mode: 'tiered',
      mutations: {
        services: [{ service_id: 'svc-1', before: { status: 'pending' }, after: { status: 'rejected' } }],
        endpoint_capabilities: [],
        fallback_edges: [],
      },
    }, { undoDir })
    markUndoLogCommitted('valid_batch_1', { undoDir })

    // Symlinked file inside undoDir
    fs.symlinkSync(outsideFile, path.join(undoDir, `symlink_batch${APPLIED_SUFFIX}`))
    // Corrupt JSON
    fs.writeFileSync(path.join(undoDir, `corrupt_batch${APPLIED_SUFFIX}`), '{not valid json')
    // JSON array (non-object)
    fs.writeFileSync(path.join(undoDir, `array_batch${APPLIED_SUFFIX}`), '[1, 2, 3]')
    // Invalid batchId characters (contains spaces/dots)
    fs.writeFileSync(path.join(undoDir, `bad.name${APPLIED_SUFFIX}`), JSON.stringify({ batch_id: 'bad.name', state: 'committed' }))
    // Unrelated file
    fs.writeFileSync(path.join(undoDir, 'readme.txt'), 'ignore me')

    const result = listUndoBatches({ undoDir })
    assert.equal(result.batches.length, 1)
    assert.equal(result.total, 1)
    assert.equal(result.batches[0].batch_id, 'valid_batch_1')
    assert.equal(result.batches[0].state, 'committed')
    assert.deepEqual(result.batches[0].mutation_counts, {
      services: 1,
      endpoint_capabilities: 0,
      fallback_edges: 0,
    })
  })

  it('sorts by mtimeMs descending, clamps limit to [1, 200], sanitizes abort_reason, and leaks no mutations or paths', () => {
    const undoDir = path.join(tmpRoot, 'undo')
    fs.mkdirSync(undoDir)

    const baseSec = Math.floor(Date.now() / 1000) - 100
    const specs = [
      { id: 'batch_pending', state: 'pending', mtime: baseSec + 10 },
      { id: 'batch_committed', state: 'committed', mtime: baseSec + 20 },
      { id: 'batch_aborted', state: 'aborted', mtime: baseSec + 30 },
      { id: 'batch_rolled_back', state: 'rolled_back', mtime: baseSec + 40 },
    ]

    for (const s of specs) {
      writePendingUndoLog({
        batch_id: s.id,
        kind: 'janitor_tick',
        mode: 'tiered',
        mutations: {
          services: [{ service_id: 's1', before: { status: 'active' }, after: { status: 'rejected' } }],
          endpoint_capabilities: [{ service_id: 's1', capability_slug: 'ai', before: null, after: { confidence: 0.9 } }],
          fallback_edges: [],
        },
      }, { undoDir })
      if (s.state === 'committed') {
        markUndoLogCommitted(s.id, { undoDir })
      } else if (s.state === 'aborted') {
        markUndoLogAborted(s.id, 'Failed at /var/data/secret/path/db.sqlite', { undoDir })
      } else if (s.state === 'rolled_back') {
        markUndoLogCommitted(s.id, { undoDir })
        // Manually seed a minimal DB to run real rollbackBatch
        rollbackBatch(s.id, db, { undoDir })
      }
      const p = path.join(undoDir, `${s.id}${APPLIED_SUFFIX}`)
      fs.utimesSync(p, s.mtime, s.mtime)
    }

    // Limit bounding
    const top2 = listUndoBatches({ undoDir, limit: 2 })
    assert.equal(top2.limit, 2)
    assert.equal(top2.total, 4)
    assert.deepEqual(top2.batches.map(b => b.batch_id), ['batch_rolled_back', 'batch_aborted'])

    // Clamp bounds
    assert.equal(listUndoBatches({ undoDir, limit: 0 }).limit, 1)
    assert.equal(listUndoBatches({ undoDir, limit: 999 }).limit, 200)

    // Full list checks
    const all = listUndoBatches({ undoDir, limit: 50 })
    assert.deepEqual(all.batches.map(b => b.batch_id), [
      'batch_rolled_back',
      'batch_aborted',
      'batch_committed',
      'batch_pending',
    ])
    assert.deepEqual(all.batches.map(b => b.state), [
      'rolled_back',
      'aborted',
      'committed',
      'pending',
    ])

    const aborted = all.batches.find(b => b.batch_id === 'batch_aborted')
    assert.ok(aborted.abort_reason.includes('[path]'), 'abort_reason must sanitize filesystem paths')
    assert.ok(!aborted.abort_reason.includes('/var/data/secret'), 'abort_reason must not leak host path')

    const serialized = JSON.stringify(all)
    assert.ok(!serialized.includes(tmpRoot), 'response must never leak undoDir host path')
    assert.ok(!serialized.includes(APPLIED_SUFFIX), 'response must never leak filenames')
    for (const b of all.batches) {
      assert.equal(b.mutations, undefined, 'summary must never include raw mutations array')
    }
  })
})

// ─── 2. HTTP Admin Endpoints + Router Proxy + OpenAPI Parity ─────────────────

describe('Admin operational endpoints (/api/v1/admin/*)', () => {
  let startServer, stopServer, API
  let stubRouter, stubRouterUrl
  let savedEnv
  let tmpUndoDir

  before(async () => {
    savedEnv = { ...process.env }
    stubRouter = createStubRouter()
    stubRouterUrl = await stubRouter.start()

    const srv = await import('./helpers/server.js')
    startServer = srv.startServer
    stopServer = srv.stopServer
    API = await startServer()
  })

  after(async () => {
    resetAdminRouterProxyTimeoutMs()
    process.env = savedEnv
    resetAdminOpsDbState()
    await stopServer()
    await stubRouter.stop()
  })

  beforeEach(() => {
    resetAdminOpsDbState()
    resetAdminRouterProxyTimeoutMs()
    stubRouter.clearRequests()
    tmpUndoDir = fs.mkdtempSync(path.join(os.tmpdir(), '402index-api-undo-'))
    process.env.ADMIN_SECRET = ADMIN_SECRET
    process.env.ROUTER_INTERNAL_URL = stubRouterUrl
    process.env.ROUTER_INTERNAL_SECRET = ROUTER_SECRET
    process.env.JANITOR_UNDO_DIR = tmpUndoDir
    delete process.env.BACKUP_ENABLED
    delete process.env.RESTIC_REPOSITORY
    delete process.env.RESTIC_PASSWORD
    delete process.env.AWS_ACCESS_KEY_ID
    delete process.env.AWS_SECRET_ACCESS_KEY
  })

  afterEach(() => {
    resetAdminRouterProxyTimeoutMs()
    resetAdminOpsDbState()
    if (tmpUndoDir) fs.rmSync(tmpUndoDir, { recursive: true, force: true })
  })

  it('never references ROUTER_ADMIN_SECRET in src/', () => {
    const adminSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/routes/api/admin.js'), 'utf8')
    assert.ok(!adminSrc.includes('ROUTER_ADMIN_SECRET'), 'src/ must authenticate via ROUTER_INTERNAL_SECRET only')
  })

  it('forbids setAdminRouterProxyTimeoutMs in production', () => {
    const prev = process.env.NODE_ENV
    try {
      process.env.NODE_ENV = 'production'
      assert.throws(() => setAdminRouterProxyTimeoutMs(500), /production/i)
      assert.throws(() => resetAdminRouterProxyTimeoutMs(), /production/i)
    } finally {
      if (prev === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = prev
    }
  })

  it('enforces adminAuth (503 when ADMIN_SECRET unset, 401 when missing/wrong) on all 5 new endpoints', async () => {
    const endpoints = [
      { method: 'GET', path: '/api/v1/admin/backup/status' },
      { method: 'GET', path: '/api/v1/admin/loss-ledger' },
      { method: 'GET', path: '/api/v1/admin/kill-switch' },
      { method: 'POST', path: '/api/v1/admin/kill-switch', body: JSON.stringify({ scope: '*', active: true }) },
      { method: 'GET', path: '/api/v1/admin/janitor/batches' },
    ]

    delete process.env.ADMIN_SECRET
    for (const ep of endpoints) {
      const res = await fetch(`${API}${ep.path}`, {
        method: ep.method,
        headers: ep.body ? { 'Content-Type': 'application/json' } : {},
        body: ep.body,
      })
      assert.equal(res.status, 503, `Expected 503 for ${ep.method} ${ep.path} when ADMIN_SECRET unset`)
    }

    process.env.ADMIN_SECRET = ADMIN_SECRET
    for (const ep of endpoints) {
      const rMissing = await fetch(`${API}${ep.path}`, {
        method: ep.method,
        headers: ep.body ? { 'Content-Type': 'application/json' } : {},
        body: ep.body,
      })
      assert.equal(rMissing.status, 401, `Expected 401 missing auth for ${ep.method} ${ep.path}`)

      const rWrong = await fetch(`${API}${ep.path}`, {
        method: ep.method,
        headers: {
          Authorization: 'Bearer wrong-admin-token',
          ...(ep.body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: ep.body,
      })
      assert.equal(rWrong.status, 401, `Expected 401 wrong auth for ${ep.method} ${ep.path}`)
    }
  })

  // ── GET /api/v1/admin/backup/status ──────────────────────────────────────

  it('GET /api/v1/admin/backup/status returns exact 12-key getPublicBackupStatus with Cache-Control: no-store and zero secrets', async () => {
    process.env.BACKUP_ENABLED = 'true'
    process.env.RESTIC_REPOSITORY = 's3:https://t3.example/secret-bucket/402index'
    process.env.RESTIC_PASSWORD = 'test-restic-pass-490'
    process.env.AWS_ACCESS_KEY_ID = 'test-access-key-490'
    process.env.AWS_SECRET_ACCESS_KEY = 'test-secret-key-490'

    db.prepare(`
      INSERT INTO sync_state (key, value, updated_at) VALUES (?, ?, datetime('now'))
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
    `).run(BACKUP_STATUS_KEY, JSON.stringify({
      last_backup_at: new Date().toISOString(),
      last_backup_ok: true,
      last_backup_bytes: 123456,
      last_lock_held_ms: 14,
      last_snapshot_id: 'snap490abc',
      last_backup_error: 'Error with test-restic-pass-490 and test-secret-key-490',
      consecutive_failures: 0,
      last_verify_at: new Date().toISOString(),
      last_verify_ok: true,
    }))

    const res = await fetch(`${API}/api/v1/admin/backup/status`, {
      headers: { Authorization: `Bearer ${ADMIN_SECRET}` },
    })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.deepEqual(sortedKeys(body.backup), PUBLIC_BACKUP_KEYS)
    assert.equal(body.backup.enabled, true)
    assert.equal(body.backup.last_snapshot_id, 'snap490abc')
    assert.equal(body.backup.last_bytes, 123456)
    const raw = JSON.stringify(body)
    assert.ok(!raw.includes('test-restic-pass-490'))
    assert.ok(!raw.includes('test-secret-key-490'))
    assert.ok(!raw.includes('missing_env'))
  })

  // ── GET /api/v1/admin/loss-ledger ────────────────────────────────────────

  it('GET /api/v1/admin/loss-ledger handles empty router_outcomes cleanly without NaN or null', async () => {
    stubRouter.setHandler((req, res) => {
      assert.equal(req.url, '/internal/receipts/root')
      assert.equal(req.headers.authorization, `Bearer ${ROUTER_SECRET}`)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        enabled: false,
        count: 0,
        latest_seq: null,
        tree_root: null,
        public_key_id: null,
        recent_receipts: [],
      }))
    })

    const res = await fetch(`${API}/api/v1/admin/loss-ledger`, {
      headers: { Authorization: `Bearer ${ADMIN_SECRET}` },
    })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(body.window_days, null)
    assert.deepEqual(body.summary, {
      total_outcomes: 0,
      delivered_count: 0,
      failed_count: 0,
      settled_usd: 0,
      settled_sats: 0,
      absorbed_loss_sats: 0,
      loss_rate: 0,
    })
    assert.deepEqual(body.by_route, [])
    assert.deepEqual(body.by_service, [])
    assert.equal(body.sync.since_seq, 0)
    assert.equal(body.sync.last_synced_at, null)
    assert.equal(body.receipts.status, 'disabled')
    assert.equal(body.receipts.enabled, false)
    assert.equal(body.receipts.degraded, false)
    assert.equal(body.receipts.error, null)
  })

  it('GET /api/v1/admin/loss-ledger computes voided failed charged_usd, fee-consistent loss_rate, unknown groupings, windowing, and sync watermark against real SQLite', async () => {
    db.prepare(`
      INSERT INTO services (id, name, url, protocol, category, source, status)
      VALUES ('ops-test-svc-1', 'Weather Oracle', 'https://weather.example/api', 'L402', 'data', 'exclusive', 'active')
    `).run()

    db.prepare(`
      INSERT INTO sync_state (key, value, updated_at)
      VALUES (?, '42', '2026-12-30 06:00:00')
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(OUTCOMES_WATERMARK_KEY)

    const ins = db.prepare(`
      INSERT INTO router_outcomes (
        id, resolution_seq, service_id, upstream, rail, network, route,
        delivered, latency_ms, settled_sats, charged_usd, loss_sats, failure_reason, resolved_at
      ) VALUES (
        @id, @resolution_seq, @service_id, @upstream, @rail, @network, @route,
        @delivered, @latency_ms, @settled_sats, @charged_usd, @loss_sats, @failure_reason, @resolved_at
      )
    `)

    // Recent delivered row: charged_usd = 0.25, settled_sats = 500
    ins.run({
      id: 1, resolution_seq: 1, service_id: 'ops-test-svc-1', upstream: 'https://weather.example/api',
      rail: 'l402', network: 'lightning', route: 'direct-l402', delivered: 1, latency_ms: 120,
      settled_sats: 500, charged_usd: 0.25, loss_sats: 0, failure_reason: null,
      resolved_at: new Date().toISOString().replace('T', ' ').slice(0, 19),
    })
    // Recent failed row with voided charged_usd = 0.50 (MUST NOT count in settled_usd) and routing fee loss_sats (310) > settled_sats (300)
    ins.run({
      id: 2, resolution_seq: 2, service_id: 'ops-test-svc-1', upstream: 'https://weather.example/api',
      rail: 'l402', network: 'lightning', route: 'direct-l402', delivered: 0, latency_ms: 220,
      settled_sats: 300, charged_usd: 0.50, loss_sats: 310, failure_reason: 'upstream_500',
      resolved_at: new Date().toISOString().replace('T', ' ').slice(0, 19),
    })
    // Recent failed row with NULL route and whitespace service_id -> grouped as '(unknown)'
    ins.run({
      id: 3, resolution_seq: 3, service_id: '   ', upstream: 'https://unknown.example/api',
      rail: 'x402', network: 'base', route: null, delivered: 0, latency_ms: 90,
      settled_sats: 190, charged_usd: 0.10, loss_sats: 190, failure_reason: 'upstream_timeout',
      resolved_at: new Date().toISOString().replace('T', ' ').slice(0, 19),
    })
    // Old row (30 days ago) excluded by ?days=7
    const oldDate = new Date(Date.now() - 30 * 86_400_000).toISOString().replace('T', ' ').slice(0, 19)
    ins.run({
      id: 4, resolution_seq: 4, service_id: 'ops-test-svc-1', upstream: 'https://weather.example/api',
      rail: 'l402', network: 'lightning', route: 'legacy-route', delivered: 1, latency_ms: 80,
      settled_sats: 1000, charged_usd: 1.00, loss_sats: 0, failure_reason: null,
      resolved_at: oldDate,
    })

    stubRouter.setHandler((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        enabled: true,
        count: 3,
        latest_seq: 3,
        tree_root: 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890',
        public_key_id: 'key-ed25519-01',
        recent_receipts: [
          {
            seq: 3,
            ledger_id: 3,
            buyer_vk_id: 'vk_1',
            service_id: null,
            upstream: 'https://unknown.example/api',
            rail: 'x402',
            charged_usd: 0.1,
            delivered: false,
            loss_sats: 190,
            refund_reason: 'upstream_timeout',
            tool_schema_hash: 'hash123',
            leaf_hash: 'leaf123',
            tree_root: 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890',
            public_key_id: 'key-ed25519-01',
            created_at: '2026-12-30 06:00:00',
          },
        ],
      }))
    })

    // 7-day window excludes oldDate row (id=4)
    const r7 = await fetch(`${API}/api/v1/admin/loss-ledger?days=7`, {
      headers: { Authorization: `Bearer ${ADMIN_SECRET}` },
    })
    assert.equal(r7.status, 200)
    const b7 = await r7.json()
    assert.equal(b7.window_days, 7)
    assert.equal(b7.summary.total_outcomes, 3)
    assert.equal(b7.summary.delivered_count, 1)
    assert.equal(b7.summary.failed_count, 2)
    // Only delivered row #1 charged_usd counts (0.25); failed rows #2 (0.50) and #3 (0.10) excluded!
    assert.equal(b7.summary.settled_usd, 0.25)
    assert.equal(b7.summary.settled_sats, 990)
    assert.equal(b7.summary.absorbed_loss_sats, 500)
    // Fee-consistent denominator = 500 (delivered) + max(300, 310) + max(190, 190) = 1000 => loss_rate = 500/1000 = 0.5
    assert.equal(b7.summary.loss_rate, 0.5)
    assert.ok(b7.summary.loss_rate >= 0 && b7.summary.loss_rate <= 1)

    assert.equal(b7.sync.since_seq, 42)
    assert.equal(b7.sync.last_synced_at, '2026-12-30 06:00:00')

    // Breakdowns: sorted by loss_sats DESC
    assert.equal(b7.by_route.length, 2)
    assert.equal(b7.by_route[0].route, 'direct-l402')
    assert.equal(b7.by_route[0].loss_sats, 310)
    assert.equal(b7.by_route[1].route, '(unknown)')
    assert.equal(b7.by_route[1].loss_sats, 190)

    assert.equal(b7.by_service.length, 2)
    assert.equal(b7.by_service[0].service_id, 'ops-test-svc-1')
    assert.equal(b7.by_service[0].service_name, 'Weather Oracle')
    assert.equal(b7.by_service[1].service_id, '(unknown)')
    assert.equal(b7.by_service[1].service_name, null)

    // Receipts active state
    assert.equal(b7.receipts.status, 'active')
    assert.equal(b7.receipts.enabled, true)
    assert.equal(b7.receipts.degraded, false)
    assert.equal(b7.receipts.count, 3)
    assert.equal(b7.receipts.latest_seq, 3)
    assert.equal(b7.receipts.recent_receipts.length, 1)

    // All-time includes row #4
    const rAll = await fetch(`${API}/api/v1/admin/loss-ledger?days=all`, {
      headers: { Authorization: `Bearer ${ADMIN_SECRET}` },
    })
    assert.equal(rAll.status, 200)
    const bAll = await rAll.json()
    assert.equal(bAll.window_days, null)
    assert.equal(bAll.summary.total_outcomes, 4)
    assert.equal(bAll.summary.settled_usd, 1.25)

    // Invalid days -> 400
    for (const bad of ['abc', '0', '-5', '366', '7.5']) {
      const rBad = await fetch(`${API}/api/v1/admin/loss-ledger?days=${encodeURIComponent(bad)}`, {
        headers: { Authorization: `Bearer ${ADMIN_SECRET}` },
      })
      assert.equal(rBad.status, 400, `Expected 400 for days=${bad}`)
      assert.equal(rBad.headers.get('cache-control'), 'no-store')
    }
  })

  it('GET /api/v1/admin/loss-ledger degrades gracefully (HTTP 200) on unconfigured, 401, 500, 302 redirect, and timeout', async () => {
    db.prepare(`
      INSERT INTO router_outcomes (id, resolution_seq, delivered, settled_sats, charged_usd, loss_sats, resolved_at)
      VALUES (10, 10, 1, 200, 0.2, 0, datetime('now'))
    `).run()

    // 1. Unconfigured
    delete process.env.ROUTER_INTERNAL_URL
    const rUnconf = await fetch(`${API}/api/v1/admin/loss-ledger`, {
      headers: { Authorization: `Bearer ${ADMIN_SECRET}` },
    })
    assert.equal(rUnconf.status, 200)
    const bUnconf = await rUnconf.json()
    assert.equal(bUnconf.summary.total_outcomes, 1)
    assert.equal(bUnconf.receipts.status, 'unconfigured')
    assert.equal(bUnconf.receipts.degraded, true)

    process.env.ROUTER_INTERNAL_URL = stubRouterUrl

    // 2. Upstream 401 (MUST NOT return 401 to admin UI, MUST return 200 degraded)
    stubRouter.setHandler((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: `Bad bearer ${ROUTER_SECRET}` }))
    })
    const r401 = await fetch(`${API}/api/v1/admin/loss-ledger`, {
      headers: { Authorization: `Bearer ${ADMIN_SECRET}` },
    })
    assert.equal(r401.status, 200)
    const b401 = await r401.json()
    assert.equal(b401.summary.total_outcomes, 1)
    assert.equal(b401.receipts.status, 'degraded')
    assert.equal(b401.receipts.degraded, true)
    assert.ok(!b401.receipts.error.includes(ROUTER_SECRET), 'must redact ROUTER_INTERNAL_SECRET')

    // 3. Upstream 302 redirect (redirect: 'error')
    stubRouter.setHandler((_req, res) => {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' })
      res.end()
    })
    const r302 = await fetch(`${API}/api/v1/admin/loss-ledger`, {
      headers: { Authorization: `Bearer ${ADMIN_SECRET}` },
    })
    assert.equal(r302.status, 200)
    const b302 = await r302.json()
    assert.equal(b302.receipts.status, 'degraded')
    assert.equal(b302.receipts.degraded, true)

    // 4. Upstream timeout
    setAdminRouterProxyTimeoutMs(80)
    stubRouter.setHandler((_req, res) => {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, enabled: false }))
        }
      }, 300)
    })
    const rTimeout = await fetch(`${API}/api/v1/admin/loss-ledger`, {
      headers: { Authorization: `Bearer ${ADMIN_SECRET}` },
    })
    assert.equal(rTimeout.status, 200)
    const bTimeout = await rTimeout.json()
    assert.equal(bTimeout.receipts.status, 'degraded')
    assert.equal(bTimeout.receipts.degraded, true)
  })

  // ── GET / POST /api/v1/admin/kill-switch ─────────────────────────────────

  it('GET and POST /api/v1/admin/kill-switch fail closed with 503 when router internal env is unconfigured', async () => {
    delete process.env.ROUTER_INTERNAL_URL
    const rGet = await fetch(`${API}/api/v1/admin/kill-switch`, {
      headers: { Authorization: `Bearer ${ADMIN_SECRET}` },
    })
    assert.equal(rGet.status, 503)
    assert.equal(rGet.headers.get('cache-control'), 'no-store')

    const rPost = await fetch(`${API}/api/v1/admin/kill-switch`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ADMIN_SECRET}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ scope: '*', active: true }),
    })
    assert.equal(rPost.status, 503)
    assert.equal(rPost.headers.get('cache-control'), 'no-store')
  })

  it('GET /api/v1/admin/kill-switch validates include_inactive, strips arbitrary params, and proxies cleanly', async () => {
    stubRouter.setHandler((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        kill_switches: [
          { scope: '*', active: true, reason: 'incident', actor: 'admin-ui', updated_at_ms: 1700000000000 },
        ],
      }))
    })

    // Invalid include_inactive -> 400 without hitting router
    for (const bad of ['yes', '1', 'TRUE']) {
      const rBad = await fetch(`${API}/api/v1/admin/kill-switch?include_inactive=${bad}`, {
        headers: { Authorization: `Bearer ${ADMIN_SECRET}` },
      })
      assert.equal(rBad.status, 400)
      assert.equal(rBad.headers.get('cache-control'), 'no-store')
    }
    assert.equal(stubRouter.requests.length, 0)

    // Valid include_inactive=true + extra param (extra param MUST NOT be forwarded)
    const rOk = await fetch(`${API}/api/v1/admin/kill-switch?include_inactive=true&evil=1`, {
      headers: { Authorization: `Bearer ${ADMIN_SECRET}` },
    })
    assert.equal(rOk.status, 200)
    assert.equal(rOk.headers.get('cache-control'), 'no-store')
    const body = await rOk.json()
    assert.equal(body.ok, true)
    assert.equal(body.kill_switches.length, 1)
    assert.equal(stubRouter.requests.length, 1)
    assert.equal(stubRouter.requests[0].url, '/internal/kill-switch?include_inactive=true')
    assert.equal(stubRouter.requests[0].headers.authorization, `Bearer ${ROUTER_SECRET}`)
  })

  it('POST /api/v1/admin/kill-switch enforces strict validation and allow-listed payload forwarding', async () => {
    stubRouter.setHandler((_req, res, { jsonBody }) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        kill_switch: {
          scope: jsonBody.scope,
          active: jsonBody.active,
          reason: jsonBody.reason,
          actor: jsonBody.actor,
          updated_at_ms: 1700000000000,
        },
      }))
    })

    const badPayloads = [
      [],
      { scope: 'vk:402r_secret_token', active: true },
      { scope: 'vk:bad space', active: true },
      { scope: 'principal: leading', active: true },
      { scope: 'principal:line\nbreak', active: true },
      { scope: 'principal:', active: true },
      { scope: 'other:123', active: true },
      { scope: '*', active: 'true' },
      { scope: '*', active: true, reason: 123 },
      { scope: '*', active: true, reason: 'x'.repeat(501) },
    ]
    for (const payload of badPayloads) {
      const rBad = await fetch(`${API}/api/v1/admin/kill-switch`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ADMIN_SECRET}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      })
      assert.equal(rBad.status, 400, `Expected 400 for payload ${JSON.stringify(payload).slice(0, 60)}`)
      assert.equal(rBad.headers.get('cache-control'), 'no-store')
    }
    assert.equal(stubRouter.requests.length, 0, 'invalid payloads must never reach router')

    // Valid payload with spoofed actor and extra fields -> only allow-listed fields forwarded with actor: 'admin-ui'
    const rOk = await fetch(`${API}/api/v1/admin/kill-switch`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ADMIN_SECRET}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        scope: 'vk:key_alpha_1',
        active: true,
        reason: 'Emergency halt',
        actor: 'spoofed-actor',
        extra_field: 'must-drop',
      }),
    })
    assert.equal(rOk.status, 200)
    assert.equal(rOk.headers.get('cache-control'), 'no-store')
    const body = await rOk.json()
    assert.equal(body.ok, true)
    assert.equal(body.kill_switch.scope, 'vk:key_alpha_1')
    assert.equal(body.kill_switch.actor, 'admin-ui')
    assert.deepEqual(stubRouter.requests[0].jsonBody, {
      scope: 'vk:key_alpha_1',
      active: true,
      reason: 'Emergency halt',
      actor: 'admin-ui',
    })
  })

  it('maps upstream 401/403/500/302 to 502 (NEVER 401), timeout to 504, and redacts secrets', async () => {
    const auth = { Authorization: `Bearer ${ADMIN_SECRET}`, 'Content-Type': 'application/json' }

    // 401 from router -> 502 with secrets redacted
    stubRouter.setHandler((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        error: `Unauthorized Bearer ${ROUTER_SECRET} admin=${ADMIN_SECRET} url=http://user:pass@router.internal:4402`,
      }))
    })
    const r401 = await fetch(`${API}/api/v1/admin/kill-switch`, { headers: auth })
    assert.equal(r401.status, 502, 'upstream 401 must map to 502, never 401')
    const b401 = await r401.json()
    assert.ok(!b401.error.includes(ROUTER_SECRET), 'must redact ROUTER_INTERNAL_SECRET')
    assert.ok(!b401.error.includes(ADMIN_SECRET), 'must redact ADMIN_SECRET')
    assert.ok(!b401.error.includes('user:pass@'), 'must redact URL userinfo')

    // 500 from router -> 502
    stubRouter.setHandler((_req, res) => {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'internal boom' }))
    })
    const r500 = await fetch(`${API}/api/v1/admin/kill-switch`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ scope: '*', active: false }),
    })
    assert.equal(r500.status, 502)

    // 302 redirect from router -> 502
    stubRouter.setHandler((_req, res) => {
      res.writeHead(302, { Location: 'http://127.0.0.1:1/steal' })
      res.end()
    })
    const r302 = await fetch(`${API}/api/v1/admin/kill-switch`, { headers: auth })
    assert.equal(r302.status, 502)

    // Timeout -> 504
    setAdminRouterProxyTimeoutMs(80)
    stubRouter.setHandler((_req, res) => {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, kill_switches: [] }))
        }
      }, 300)
    })
    const rTimeout = await fetch(`${API}/api/v1/admin/kill-switch`, { headers: auth })
    assert.equal(rTimeout.status, 504)

    // Oversized response (> 256 KiB) -> 502 on kill-switch and degraded on loss-ledger
    resetAdminRouterProxyTimeoutMs()
    stubRouter.setHandler((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, padding: 'x'.repeat(300 * 1024) }))
    })
    const rBigKs = await fetch(`${API}/api/v1/admin/kill-switch`, { headers: auth })
    assert.equal(rBigKs.status, 502)
    const rBigLoss = await fetch(`${API}/api/v1/admin/loss-ledger`, { headers: auth })
    assert.equal(rBigLoss.status, 200)
    const bBigLoss = await rBigLoss.json()
    assert.equal(bBigLoss.receipts.status, 'degraded')
    assert.equal(bBigLoss.receipts.degraded, true)
  })

  // ── GET /api/v1/admin/janitor/batches ────────────────────────────────────

  it('GET /api/v1/admin/janitor/batches returns metadata summaries, validates limit, and handles missing dir', async () => {
    const auth = { Authorization: `Bearer ${ADMIN_SECRET}` }

    // Missing dir
    const missingDir = path.join(tmpUndoDir, 'not-created-yet')
    process.env.JANITOR_UNDO_DIR = missingDir
    const rEmpty = await fetch(`${API}/api/v1/admin/janitor/batches`, { headers: auth })
    assert.equal(rEmpty.status, 200)
    assert.equal(rEmpty.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await rEmpty.json(), { ok: true, batches: [], total: 0, limit: 50 })
    assert.equal(fs.existsSync(missingDir), false)

    // Invalid limit -> 400
    for (const bad of ['abc', '0', '-1', '2.5']) {
      const rBad = await fetch(`${API}/api/v1/admin/janitor/batches?limit=${bad}`, { headers: auth })
      assert.equal(rBad.status, 400, `Expected 400 for limit=${bad}`)
      assert.equal(rBad.headers.get('cache-control'), 'no-store')
    }

    // Populated dir
    process.env.JANITOR_UNDO_DIR = tmpUndoDir
    writePendingUndoLog({
      batch_id: 'janitor_api_test_1',
      kind: 'janitor_tick',
      mode: 'tiered',
      mutations: { services: [{ service_id: 's1', before: {}, after: {} }], endpoint_capabilities: [], fallback_edges: [] },
    }, { undoDir: tmpUndoDir })
    markUndoLogCommitted('janitor_api_test_1', { undoDir: tmpUndoDir })

    const rOk = await fetch(`${API}/api/v1/admin/janitor/batches?limit=10`, { headers: auth })
    assert.equal(rOk.status, 200)
    const body = await rOk.json()
    assert.equal(body.ok, true)
    assert.equal(body.total, 1)
    assert.equal(body.limit, 10)
    assert.equal(body.batches.length, 1)
    assert.equal(body.batches[0].batch_id, 'janitor_api_test_1')
    assert.equal(body.batches[0].state, 'committed')
    assert.equal(body.batches[0].mutation_counts.services, 1)

    // Clamps limit > 200 to 200
    const rClamp = await fetch(`${API}/api/v1/admin/janitor/batches?limit=500`, { headers: auth })
    assert.equal(rClamp.status, 200)
    assert.equal((await rClamp.json()).limit, 200)

    // Symlinked undoDir -> 400
    const linkUndoDir = path.join(os.tmpdir(), `402index-undo-link-${Date.now()}`)
    fs.symlinkSync(tmpUndoDir, linkUndoDir)
    try {
      process.env.JANITOR_UNDO_DIR = linkUndoDir
      const rSym = await fetch(`${API}/api/v1/admin/janitor/batches`, { headers: auth })
      assert.equal(rSym.status, 400)
      assert.equal(rSym.headers.get('cache-control'), 'no-store')
    } finally {
      fs.rmSync(linkUndoDir, { force: true })
      process.env.JANITOR_UNDO_DIR = tmpUndoDir
    }
  })

  // ── Runtime key-shape contract & public OpenAPI exclusion ────────────────

  it('preserves runtime key shapes for all 5 admin endpoints and keeps admin routes/schemas out of public OpenAPI', async () => {
    const specRes = await fetch(`${API}/api/v1/openapi.json`)
    assert.equal(specRes.status, 200)
    const spec = await specRes.json()
    const auth = { Authorization: `Bearer ${ADMIN_SECRET}`, 'Content-Type': 'application/json' }

    // Public OpenAPI must not expose admin endpoints or admin-only schemas
    for (const adminPath of [
      '/api/v1/admin/backup/status',
      '/api/v1/admin/loss-ledger',
      '/api/v1/admin/kill-switch',
      '/api/v1/admin/janitor/batches',
    ]) {
      assert.equal(spec.paths[adminPath], undefined, `Public OpenAPI must not expose ${adminPath}`)
    }
    for (const adminSchema of [
      'PublicBackupStatus',
      'LossLedgerSummary',
      'LossLedgerSync',
      'LossLedgerRouteRow',
      'LossLedgerServiceRow',
      'MerkleReceiptsSummary',
      'KillSwitchRecord',
      'JanitorUndoBatch',
    ]) {
      assert.equal(spec.components.schemas[adminSchema], undefined, `Public OpenAPI must not declare ${adminSchema}`)
    }

    const EXPECTED_LOSS_LEDGER_TOP_KEYS = ['by_route', 'by_service', 'ok', 'receipts', 'summary', 'sync', 'window_days']
    const EXPECTED_LOSS_SUMMARY_KEYS = ['absorbed_loss_sats', 'delivered_count', 'failed_count', 'loss_rate', 'settled_sats', 'settled_usd', 'total_outcomes']
    const EXPECTED_LOSS_SYNC_KEYS = ['last_synced_at', 'since_seq']
    const EXPECTED_RECEIPTS_KEYS = ['count', 'degraded', 'enabled', 'error', 'latest_seq', 'public_key_id', 'recent_receipts', 'status', 'tree_root']
    const EXPECTED_LOSS_ROUTE_KEYS = ['delivered', 'failed', 'loss_sats', 'route', 'settled_sats', 'settled_usd', 'total']
    const EXPECTED_LOSS_SERVICE_KEYS = ['delivered', 'failed', 'loss_sats', 'service_id', 'service_name', 'settled_sats', 'settled_usd', 'total']
    const EXPECTED_KILL_SWITCH_KEYS = ['active', 'actor', 'reason', 'scope', 'updated_at_ms']
    const EXPECTED_JANITOR_BATCH_KEYS = ['abort_reason', 'aborted_at', 'batch_id', 'committed_at', 'created_at', 'kind', 'mode', 'mutation_counts', 'rolled_back_at', 'state']

    // 1. GET /api/v1/admin/backup/status
    const rBackup = await fetch(`${API}/api/v1/admin/backup/status`, { headers: auth })
    const bBackup = await rBackup.json()
    assert.deepEqual(sortedKeys(bBackup), ['backup', 'ok'])
    assert.deepEqual(sortedKeys(bBackup.backup), PUBLIC_BACKUP_KEYS)

    // 2. GET /api/v1/admin/loss-ledger
    db.prepare(`
      INSERT INTO router_outcomes (id, resolution_seq, service_id, route, delivered, settled_sats, charged_usd, loss_sats, resolved_at)
      VALUES (99, 99, 'ops-test-svc-99', 'r1', 0, 100, 0.1, 100, datetime('now'))
    `).run()
    stubRouter.setHandler((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, enabled: false, count: 0, latest_seq: null, tree_root: null, public_key_id: null, recent_receipts: [] }))
    })
    const rLoss = await fetch(`${API}/api/v1/admin/loss-ledger`, { headers: auth })
    const bLoss = await rLoss.json()
    assert.deepEqual(sortedKeys(bLoss), EXPECTED_LOSS_LEDGER_TOP_KEYS)
    assert.deepEqual(sortedKeys(bLoss.summary), EXPECTED_LOSS_SUMMARY_KEYS)
    assert.deepEqual(sortedKeys(bLoss.sync), EXPECTED_LOSS_SYNC_KEYS)
    assert.deepEqual(sortedKeys(bLoss.receipts), EXPECTED_RECEIPTS_KEYS)
    assert.deepEqual(sortedKeys(bLoss.by_route[0]), EXPECTED_LOSS_ROUTE_KEYS)
    assert.deepEqual(sortedKeys(bLoss.by_service[0]), EXPECTED_LOSS_SERVICE_KEYS)

    // 3. GET /api/v1/admin/kill-switch
    stubRouter.setHandler((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        kill_switches: [{ scope: '*', active: true, reason: 'test', actor: 'admin-ui', updated_at_ms: 1700000000000 }],
      }))
    })
    const rKsGet = await fetch(`${API}/api/v1/admin/kill-switch`, { headers: auth })
    const bKsGet = await rKsGet.json()
    assert.deepEqual(sortedKeys(bKsGet), ['kill_switches', 'ok'])
    assert.deepEqual(sortedKeys(bKsGet.kill_switches[0]), EXPECTED_KILL_SWITCH_KEYS)

    // 4. POST /api/v1/admin/kill-switch
    stubRouter.setHandler((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        kill_switch: { scope: '*', active: false, reason: null, actor: 'admin-ui', updated_at_ms: 1700000000001 },
      }))
    })
    const rKsPost = await fetch(`${API}/api/v1/admin/kill-switch`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ scope: '*', active: false }),
    })
    const bKsPost = await rKsPost.json()
    assert.deepEqual(sortedKeys(bKsPost), ['kill_switch', 'ok'])
    assert.deepEqual(sortedKeys(bKsPost.kill_switch), EXPECTED_KILL_SWITCH_KEYS)

    // 5. GET /api/v1/admin/janitor/batches
    writePendingUndoLog({
      batch_id: 'parity_batch_1',
      kind: 'janitor_tick',
      mode: 'tiered',
      mutations: { services: [], endpoint_capabilities: [], fallback_edges: [] },
    }, { undoDir: tmpUndoDir })
    const rBatches = await fetch(`${API}/api/v1/admin/janitor/batches`, { headers: auth })
    const bBatches = await rBatches.json()
    assert.deepEqual(sortedKeys(bBatches), ['batches', 'limit', 'ok', 'total'])
    assert.deepEqual(sortedKeys(bBatches.batches[0]), EXPECTED_JANITOR_BATCH_KEYS)
  })
})

// ─── 3. Vanilla /admin HTML, CSS, XSS, CSP, & Tab Preservation ───────────────

describe('/admin HTML operational tabs & structural fixes', () => {
  const html = adminPage()

  it('preserves all 7 legacy tabs and adds the 4 new operational tabs + panels', () => {
    const allTabs = [
      'pending', 'recent', 'domains', 'failed', 'search', 'traffic', 'protocol-changes',
      'backups', 'loss-ledger', 'kill-switch', 'janitor',
    ]
    for (const tab of allTabs) {
      assert.ok(html.includes(`data-tab="${tab}"`), `missing tab button for ${tab}`)
      assert.ok(html.includes(`id="panel-${tab}"`), `missing panel container #panel-${tab}`)
    }
  })

  it('sets flex-wrap: wrap on .tab-bar', () => {
    const tabBarCss = html.match(/\.tab-bar\s*\{[^}]*\}/)?.[0] || ''
    assert.ok(tabBarCss.includes('flex-wrap: wrap'), '.tab-bar must include flex-wrap: wrap')
  })

  it('fixes escHtml() to preserve numeric 0 and escape single quotes', () => {
    const fnMatch = html.match(/function escHtml\(s\)\s*\{[\s\S]*?\n\s*\}/)
    assert.ok(fnMatch, 'escHtml function should be present in adminPage')
    const sandbox = {}
    vm.runInNewContext(`${fnMatch[0]}; this.escHtml = escHtml;`, sandbox)
    assert.equal(sandbox.escHtml(0), '0', 'escHtml(0) must return "0"')
    assert.equal(sandbox.escHtml(null), '')
    assert.equal(sandbox.escHtml(undefined), '')
    assert.equal(sandbox.escHtml(`a'b"<>&`), 'a&#39;b&quot;&lt;&gt;&amp;')
  })

  it('includes scope="col" on every <th>, zero inline onclick in admin view, and zero external CDN scripts', () => {
    const thTags = html.match(/<th\b(?!ead)[^>]*>/g) || []
    assert.ok(thTags.length >= 20, `expected >= 20 <th> elements across tabs, got ${thTags.length}`)
    for (const th of thTags) {
      assert.ok(th.includes('scope="col"'), `missing scope="col" in ${th}`)
    }
    const adminMain = html.slice(html.indexOf('<main>'), html.indexOf('</main>'))
    assert.ok(!/\bonclick\s*=/i.test(adminMain), 'admin view must have zero inline onclick attributes')
    const adminSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/views/admin.js'), 'utf8')
    assert.ok(!/\bonclick\s*=/i.test(adminSrc), 'src/views/admin.js must have zero inline onclick attributes')
    assert.ok(!/<script[^>]+src\s*=\s*["']https?:\/\//i.test(adminMain), 'admin view must have zero external CDN scripts')
  })

  it('scopes #dashboard click delegation to legacy panels and uses dedicated operational button classes', () => {
    assert.ok(
      html.includes('#panel-pending, #panel-recent, #panel-search'),
      '#dashboard click delegation must be scoped to #panel-pending, #panel-recent, #panel-search'
    )
    const opsClasses = [
      'btn-backup-run',
      'btn-backup-verify',
      'btn-ks-global-toggle',
      'btn-ks-deactivate',
      'btn-janitor-approve',
      'btn-janitor-reject',
      'btn-janitor-rollback',
      'btn-ops-refresh',
    ]
    for (const cls of opsClasses) {
      assert.ok(html.includes(cls), `missing dedicated operational button class: ${cls}`)
    }
    assert.ok(html.includes("'/admin/janitor/proposals/' + encodeURIComponent("), 'must URL-encode janitor proposal IDs')
    assert.ok(html.includes("'/admin/janitor/rollback/' + encodeURIComponent("), 'must URL-encode janitor batchIds')
  })

  it('compiles the inline /admin script cleanly with zero syntax errors', () => {
    const adminMain = html.slice(html.indexOf('<main>'), html.indexOf('</main>'))
    const scriptMatches = [...adminMain.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    assert.equal(scriptMatches.length, 1, 'expected one inline <script> block in /admin')
    assert.doesNotThrow(() => new vm.Script(scriptMatches[0][1]))
  })
})
