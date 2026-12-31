import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, readdirSync, writeFileSync, symlinkSync, utimesSync, readFileSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import Database from 'better-sqlite3'

import {
  ensureJanitorSchema,
  ensureJanitorCursorIndex as dbEnsureJanitorCursorIndex,
  ensureGraphTablesSchema,
  ensureEndpointVerificationsSchema,
  purgeSoftDeleted,
  HEALTH_CHECK_STATUSES,
} from '../src/db.js'
import { classifyServices } from '../src/services/classify.js'
import {
  writePendingUndoLog,
  markUndoLogCommitted,
  markUndoLogAborted,
  readUndoLog,
  rollbackBatch,
  rotateUndoLogs,
  isValidBatchId,
  UndoLogError,
} from '../src/ops/undo-log.js'
import {
  JANITOR_JOB_NAME,
  JANITOR_CURSOR_KEY,
  DEFAULT_JANITOR_BATCH_SIZE,
  DEFAULT_JANITOR_CONCURRENCY,
  DEFAULT_JANITOR_TICK_BUDGET_MS,
  DEFAULT_JANITOR_MAX_STALL_MS,
  DEFAULT_JANITOR_MAX_CONSECUTIVE_FAILURES,
  readJanitorConfig,
  ensureJanitorCursorIndex,
  buildCursorQuery,
  runJanitorTick,
  approveProposal,
  rejectProposal,
  listProposals,
  requestJanitorShutdown,
  resetJanitorShutdown,
  startJanitorScheduler,
  stopJanitorScheduler,
} from '../src/ops/janitor.js'
import { getDailySpendLedger } from '../src/ops/decide.js'
import {
  shutdown,
  resetShutdownState,
  runExclusive,
} from '../src/scheduler.js'

const HEALTH_STATUS_SQL = HEALTH_CHECK_STATUSES.map(s => `'${s}'`).join(', ')

function createFullTestDb() {
  const database = new Database(':memory:')
  database.pragma('foreign_keys = ON')
  database.exec(`
    CREATE TABLE services (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      url TEXT NOT NULL,
      protocol TEXT NOT NULL CHECK(protocol IN ('L402', 'x402', 'both', 'MPP')),
      price_sats INTEGER,
      price_usd REAL,
      payment_asset TEXT,
      payment_network TEXT,
      category TEXT,
      input_schema TEXT,
      output_schema TEXT,
      provider TEXT,
      source TEXT NOT NULL,
      source_id TEXT,
      featured INTEGER DEFAULT 0,
      registered_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      health_status TEXT DEFAULT 'unknown',
      uptime_30d REAL,
      latency_p50_ms INTEGER,
      last_checked TEXT,
      last_seen_healthy TEXT,
      consecutive_failures INTEGER DEFAULT 0,
      is_template INTEGER DEFAULT 0,
      is_demo INTEGER DEFAULT 0,
      verified INTEGER DEFAULT 0,
      contact_email TEXT,
      status TEXT DEFAULT 'active',
      http_method TEXT DEFAULT 'GET',
      probe_body TEXT,
      reliability_score REAL,
      domain_verified INTEGER DEFAULT 0,
      approval_reason TEXT,
      provider_deleted INTEGER DEFAULT 0,
      deleted_at TEXT,
      hostname TEXT
    );
    CREATE UNIQUE INDEX idx_services_url_protocol ON services(url, protocol);
    CREATE INDEX idx_services_hostname ON services(hostname);

    CREATE TABLE health_checks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      service_id TEXT NOT NULL REFERENCES services(id),
      checked_at TEXT NOT NULL DEFAULT (datetime('now')),
      status TEXT NOT NULL CHECK(status IN (${HEALTH_STATUS_SQL})),
      response_time_ms INTEGER,
      http_status INTEGER,
      error_message TEXT
    );

    CREATE TABLE service_embeddings (
      service_id TEXT PRIMARY KEY REFERENCES services(id) ON DELETE NO ACTION,
      embedding BLOB NOT NULL,
      model TEXT NOT NULL,
      embedded_at INTEGER NOT NULL
    );

    CREATE TABLE sync_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE domain_claims (
      id TEXT PRIMARY KEY,
      domain TEXT NOT NULL UNIQUE,
      verification_token TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'verified', 'expired', 'revoked')),
      claimed_at TEXT NOT NULL DEFAULT (datetime('now')),
      verified_at TEXT,
      expires_at TEXT NOT NULL,
      last_check_at TEXT,
      contact_email TEXT
    );
    CREATE UNIQUE INDEX idx_domain_claims_domain ON domain_claims(domain);
    CREATE INDEX idx_domain_claims_status ON domain_claims(status);
  `)
  ensureGraphTablesSchema(database)
  ensureEndpointVerificationsSchema(database)
  ensureJanitorSchema(database)
  return database
}

function seedService(database, overrides = {}) {
  const id = overrides.id || 'svc-1'
  const url = overrides.url || `https://api.example.com/${id}`
  let hostname = overrides.hostname
  if (hostname === undefined) {
    try { hostname = new URL(url).hostname.toLowerCase() } catch { hostname = null }
  }
  database.prepare(`
    INSERT INTO services (
      id, name, description, url, hostname, protocol, source, category,
      status, approval_reason, is_template, janitor_flagged_template, is_demo,
      health_status, reliability_score, domain_verified, featured, provider_deleted, deleted_at
    ) VALUES (
      @id, @name, @description, @url, @hostname, @protocol, @source, @category,
      @status, @approval_reason, @is_template, @janitor_flagged_template, @is_demo,
      @health_status, @reliability_score, @domain_verified, @featured, @provider_deleted, @deleted_at
    )
  `).run({
    id,
    name: overrides.name ?? `Service ${id}`,
    description: overrides.description ?? 'Paid API endpoint',
    url,
    hostname,
    protocol: overrides.protocol ?? 'x402',
    source: overrides.source ?? 'bazaar',
    category: overrides.category ?? 'data',
    status: overrides.status !== undefined ? overrides.status : 'active',
    approval_reason: overrides.approval_reason ?? null,
    is_template: overrides.is_template ?? 0,
    janitor_flagged_template: overrides.janitor_flagged_template ?? 0,
    is_demo: overrides.is_demo ?? 0,
    health_status: overrides.health_status ?? 'healthy',
    reliability_score: overrides.reliability_score ?? 85,
    domain_verified: overrides.domain_verified !== undefined ? overrides.domain_verified : 0,
    featured: overrides.featured !== undefined ? overrides.featured : 0,
    provider_deleted: overrides.provider_deleted !== undefined ? overrides.provider_deleted : 0,
    deleted_at: overrides.deleted_at ?? null,
  })

  if (overrides.seedChildren !== false) {
    database.prepare(`
      INSERT INTO health_checks (service_id, status, response_time_ms, http_status)
      VALUES (?, 'healthy', 120, 402)
    `).run(id)
    database.prepare(`
      INSERT INTO service_embeddings (service_id, embedding, model, embedded_at)
      VALUES (?, ?, 'text-embedding-3-small', 1700000000)
    `).run(id, Buffer.from([1, 2, 3, 4]))
  }
}

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), '402index-janitor-test-'))
}

function makeMockDecide(handlers = {}) {
  return {
    classifyCapabilities: handlers.classifyCapabilities || (async () => ({
      ok: true,
      capabilities: [{ slug: 'data-api', confidence: 0.92 }],
      confidence: 0.92,
    })),
    classifyTriage: handlers.classifyTriage || (async () => ({
      ok: true,
      verdict: 'legit',
      confidence: 0.88,
      reason_code: 'legit_clear_paid_api',
    })),
    classifyFallbackEquivalence: handlers.classifyFallbackEquivalence || (async () => ({
      ok: true,
      equivalent: false,
      confidence: 0.2,
    })),
  }
}

describe('Janitor schema, lazy index, and EXPLAIN QUERY PLAN', () => {
  it('creates trigger-free janitor_proposals without FK to services and adds janitor_flagged_template lazily without creating cursor index at schema init', () => {
    const database = createFullTestDb()

    // No triggers anywhere
    const triggers = database.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all()
    assert.equal(triggers.length, 0, 'must not create any SQLite triggers')

    // No FK on janitor_proposals
    const fks = database.prepare('PRAGMA foreign_key_list(janitor_proposals)').all()
    assert.equal(fks.length, 0, 'janitor_proposals must not have FK to services(id)')

    // Column janitor_flagged_template exists on services
    const cols = database.prepare('PRAGMA table_info(services)').all().map(c => c.name)
    assert.ok(cols.includes('janitor_flagged_template'))

    // Cursor index is NOT created by ensureJanitorSchema
    const idxBefore = database.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_services_janitor_tree'"
    ).get()
    assert.equal(idxBefore, undefined, 'cursor index must be created lazily, not at schema boot')

    // Lazy creation creates it
    ensureJanitorCursorIndex(database)
    const idxAfter = database.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_services_janitor_tree'"
    ).get()
    assert.ok(idxAfter, 'ensureJanitorCursorIndex must create idx_services_janitor_tree')

    // db export also works idempotently
    dbEnsureJanitorCursorIndex(database)
  })

  it('uses idx_services_janitor_tree with zero SCAN services and zero TEMP B-TREE on all 4 cursor query variants', () => {
    const database = createFullTestDb()
    ensureJanitorCursorIndex(database)

    // Seed enough rows so SQLite planner uses the index realistically
    for (let i = 0; i < 30; i++) {
      seedService(database, {
        id: `null-${String(i).padStart(2, '0')}`,
        url: `https://nullhost.test/p/${i}`,
        hostname: null,
        seedChildren: false,
      })
      seedService(database, {
        id: `host-${String(i).padStart(2, '0')}`,
        url: `https://host${String(i % 5).padStart(2, '0')}.example.com/p/${i}`,
        hostname: `host${String(i % 5).padStart(2, '0')}.example.com`,
        seedChildren: false,
      })
    }

    const variants = [
      { label: 'phase1-start', ...buildCursorQuery(1, false), params: [25] },
      { label: 'phase1-seek', ...buildCursorQuery(1, true), params: ['https://nullhost.test/p/1', 'null-01', 25] },
      { label: 'phase2-start', ...buildCursorQuery(2, false), params: [25] },
      { label: 'phase2-seek', ...buildCursorQuery(2, true), params: ['host01.example.com', 'https://host01.example.com/p/1', 'host-01', 25] },
    ]

    for (const v of variants) {
      const plan = database.prepare(`EXPLAIN QUERY PLAN ${v.sql}`).all(...v.params)
      const details = plan.map(r => r.detail).join(' | ')
      assert.ok(
        details.includes('SEARCH services USING INDEX idx_services_janitor_tree'),
        `${v.label}: expected SEARCH services USING INDEX idx_services_janitor_tree, got: ${details}`
      )
      assert.ok(
        !details.includes('SCAN services'),
        `${v.label}: must not SCAN services, got: ${details}`
      )
      assert.ok(
        !details.includes('USE TEMP B-TREE FOR ORDER BY'),
        `${v.label}: must not USE TEMP B-TREE FOR ORDER BY, got: ${details}`
      )
    }
  })

  it('cleans up janitor_proposals rows in purgeSoftDeleted()', () => {
    const database = createFullTestDb()
    seedService(database, {
      id: 'soft-del-1',
      url: 'https://softdel.example.com/a',
      provider_deleted: 1,
      deleted_at: '2020-01-01 00:00:00',
    })
    database.prepare(`
      INSERT INTO janitor_proposals (id, batch_id, service_id, action, payload_json, confidence, reason)
      VALUES ('prop-soft-1', 'batch-1', 'soft-del-1', 'flag_template', '{}', 0.9, 'test')
    `).run()

    const removed = purgeSoftDeleted(database, 30)
    assert.equal(removed, 1)
    const remaining = database.prepare('SELECT COUNT(*) AS c FROM janitor_proposals WHERE service_id = ?').get('soft-del-1').c
    assert.equal(remaining, 0)
  })
})

describe('Tree-order cursor traversal, wrap-around, and mode behavior', () => {
  let tmpDir

  beforeEach(() => {
    tmpDir = makeTempDir()
    resetJanitorShutdown()
  })

  afterEach(() => {
    stopJanitorScheduler()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('JANITOR_MODE defaults to off on unset/empty/invalid values and stays 100% inert', async () => {
    const database = createFullTestDb()
    seedService(database, { id: 'svc-inert', url: 'https://inert.example.com/api' })
    const nonExistentDir = join(tmpDir, 'should-not-exist')

    for (const rawMode of [undefined, '', 'invalid', 'auto', 'OFF']) {
      const cfg = readJanitorConfig({ JANITOR_MODE: rawMode, JANITOR_UNDO_DIR: nonExistentDir })
      assert.equal(cfg.mode, 'off')
    }

    const schedRes = startJanitorScheduler({
      env: { JANITOR_MODE: 'off', JANITOR_UNDO_DIR: nonExistentDir },
      database,
      runExclusiveFn: (name, fn) => fn(),
    })
    assert.equal(schedRes.started, false)
    assert.equal(schedRes.reason, 'disabled')

    const tickRes = await runJanitorTick({
      database,
      env: { JANITOR_MODE: 'off', JANITOR_UNDO_DIR: nonExistentDir },
    })
    assert.equal(tickRes.skipped, true)
    assert.equal(tickRes.reason, 'disabled')
    assert.equal(existsSync(nonExistentDir), false, 'must not create undoDir when mode=off')

    const idx = database.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_services_janitor_tree'"
    ).get()
    assert.equal(idx, undefined, 'must not create cursor index when mode=off')
  })

  it('traverses NULL hostnames first then (hostname, url, id), persists cursor, wraps once with zero rescans, and terminates cleanly on 0 rows', async () => {
    const database = createFullTestDb()
    const decide = makeMockDecide()

    // 0 eligible rows terminates immediately
    const emptyRes = await runJanitorTick({
      database,
      env: { JANITOR_MODE: 'dry-run', JANITOR_BATCH_SIZE: '10', JANITOR_UNDO_DIR: tmpDir },
      decide,
    })
    assert.equal(emptyRes.ok, true)
    assert.equal(emptyRes.processed, 0)

    // Seed rows out of order + terminal/deleted rows that must be excluded
    seedService(database, { id: 'z-host', url: 'https://z.example.com/1', hostname: 'z.example.com' })
    seedService(database, { id: 'a-host-2', url: 'https://a.example.com/2', hostname: 'a.example.com' })
    seedService(database, { id: 'a-host-1', url: 'https://a.example.com/1', hostname: 'a.example.com' })
    seedService(database, { id: 'null-2', url: 'not-valid-2', hostname: null })
    seedService(database, { id: 'null-1', url: 'not-valid-1', hostname: null })
    seedService(database, { id: 'rejected-row', url: 'https://b.example.com/rej', status: 'rejected' })
    seedService(database, { id: 'retired-row', url: 'https://b.example.com/ret', status: 'retired' })
    seedService(database, { id: 'deleted-row', url: 'https://b.example.com/del', provider_deleted: 1 })

    const visitedTick1 = []
    const res1 = await runJanitorTick({
      database,
      env: { JANITOR_MODE: 'dry-run', JANITOR_BATCH_SIZE: '3', JANITOR_UNDO_DIR: tmpDir },
      decide: {
        ...decide,
        classifyCapabilities: async (ep) => {
          visitedTick1.push(ep.id)
          return { ok: true, capabilities: [{ slug: 'data-api', confidence: 0.7 }], confidence: 0.7 }
        },
      },
    })
    assert.equal(res1.ok, true)
    assert.deepEqual(visitedTick1, ['null-1', 'null-2', 'a-host-1'])

    const cursorRow = database.prepare('SELECT value FROM sync_state WHERE key = ?').get(JANITOR_CURSOR_KEY)
    assert.ok(cursorRow)
    const cursor = JSON.parse(cursorRow.value)
    assert.equal(cursor.id, 'a-host-1')
    assert.equal(cursor.phase, 2)

    // Tick 2 with batchSize=10 wraps around ONCE and visits remaining + wrapped without rescanning
    const visitedTick2 = []
    const res2 = await runJanitorTick({
      database,
      env: { JANITOR_MODE: 'dry-run', JANITOR_BATCH_SIZE: '10', JANITOR_UNDO_DIR: tmpDir },
      decide: {
        ...decide,
        classifyCapabilities: async (ep) => {
          visitedTick2.push(ep.id)
          return { ok: true, capabilities: [{ slug: 'data-api', confidence: 0.7 }], confidence: 0.7 }
        },
      },
    })
    assert.equal(res2.ok, true)
    assert.deepEqual(visitedTick2, ['a-host-2', 'z-host', 'null-1', 'null-2', 'a-host-1'])
    assert.equal(new Set(visitedTick2).size, visitedTick2.length, 'must never rescan a row within the same tick')

    // dry-run wrote zero undo logs and deduplicated proposals on wrap-around
    assert.equal(readdirSync(tmpDir).length, 0, 'dry-run must not write undo logs')
    const propCount = database.prepare(
      "SELECT COUNT(*) AS c FROM janitor_proposals WHERE status = 'pending' AND action = 'set_capabilities'"
    ).get().c
    assert.equal(propCount, 5, 'proposals must be deduplicated across wrap-around')
    assert.equal(database.prepare('SELECT COUNT(*) AS c FROM endpoint_capabilities').get().c, 0, 'dry-run must not mutate tables')
  })
})

describe('Dual-layer and TOCTOU immutability guards', () => {
  let tmpDir

  beforeEach(() => {
    tmpDir = makeTempDir()
    resetJanitorShutdown()
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('excludes domain_verified=1, featured=1, source=exclusive, and verified domain_claims pending rows while traversing NULL flags', async () => {
    const database = createFullTestDb()
    seedService(database, { id: 'prot-dv', url: 'https://dv.example.com/1', domain_verified: 1 })
    seedService(database, { id: 'prot-feat', url: 'https://feat.example.com/1', featured: 1 })
    seedService(database, { id: 'prot-excl', url: 'https://excl.example.com/1', source: 'exclusive' })
    seedService(database, {
      id: 'prot-claim-pending',
      url: 'https://claimed.example.com/1',
      hostname: 'claimed.example.com',
      status: 'pending',
      domain_verified: 0,
    })
    database.prepare(`
      INSERT INTO domain_claims (id, domain, verification_token, status, expires_at)
      VALUES ('dc-1', 'claimed.example.com', 'hash', 'verified', '2099-01-01 00:00:00')
    `).run()

    // Row with NULL domain_verified, NULL featured, NULL provider_deleted MUST be traversed
    seedService(database, {
      id: 'null-flags',
      url: 'https://nullflags.example.com/1',
      domain_verified: null,
      featured: null,
      provider_deleted: null,
    })

    const visited = []
    const res = await runJanitorTick({
      database,
      env: { JANITOR_MODE: 'tiered', JANITOR_BATCH_SIZE: '50', JANITOR_UNDO_DIR: tmpDir },
      decide: makeMockDecide({
        classifyCapabilities: async (ep) => {
          visited.push(ep.id)
          return { ok: true, capabilities: [{ slug: 'web-search', confidence: 0.95 }], confidence: 0.95 }
        },
      }),
    })

    assert.equal(res.ok, true)
    assert.deepEqual(visited, ['null-flags'])
    const capRow = database.prepare('SELECT capability_slug, source FROM endpoint_capabilities WHERE service_id = ?').get('null-flags')
    assert.equal(capRow.capability_slug, 'web-search')
    assert.equal(capRow.source, 'janitor')
  })

  it('aborts commit and marks undo log aborted if a service is promoted to protected mid-tick (TOCTOU)', async () => {
    const database = createFullTestDb()
    seedService(database, { id: 'toctou-svc', url: 'https://toctou.example.com/1', status: 'pending' })

    const res = await runJanitorTick({
      database,
      env: { JANITOR_MODE: 'tiered', JANITOR_BATCH_SIZE: '10', JANITOR_UNDO_DIR: tmpDir },
      decide: makeMockDecide({
        classifyCapabilities: async () => ({ ok: true, capabilities: [{ slug: 'data-api', confidence: 0.95 }], confidence: 0.95 }),
        classifyTriage: async () => ({ ok: true, verdict: 'spam', confidence: 0.96, reason_code: 'spam_seo_farm' }),
      }),
      onBeforeCommit: () => {
        // Simulate concurrent provider domain verification right after undo log is written, before BEGIN IMMEDIATE
        database.prepare('UPDATE services SET domain_verified = 1 WHERE id = ?').run('toctou-svc')
      },
    })

    assert.equal(res.ok, false)
    assert.ok(res.abortedBatches.length === 1)

    // Service must remain untouched (status still 'pending', zero capabilities written)
    const row = database.prepare('SELECT status, domain_verified FROM services WHERE id = ?').get('toctou-svc')
    assert.equal(row.status, 'pending')
    assert.equal(row.domain_verified, 1)
    assert.equal(database.prepare('SELECT COUNT(*) AS c FROM endpoint_capabilities WHERE service_id = ?').get('toctou-svc').c, 0)

    // Undo log must exist in 'aborted' state
    const undo = readUndoLog(res.abortedBatches[0], { undoDir: tmpDir })
    assert.equal(undo.state, 'aborted')

    // Rollback of aborted batch must fail with 409
    assert.throws(
      () => rollbackBatch(res.abortedBatches[0], database, { undoDir: tmpDir }),
      (err) => err instanceof UndoLogError && err.code === 'BATCH_NOT_COMMITTED' && err.statusCode === 409
    )
  })
})

describe('Tiered auto-apply, template preservation across classifyServices, proposals, and decide halt', () => {
  let tmpDir

  beforeEach(() => {
    tmpDir = makeTempDir()
    resetJanitorShutdown()
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('auto-applies capabilities, fallback edges (<=3 distinct-host candidates), template flags preserved by classifyServices(), spam rejection, and never auto-promotes pending legit rows', async () => {
    const database = createFullTestDb()

    // Seed target services
    seedService(database, { id: 'svc-spam', url: 'https://spam.example.com/x', status: 'pending' })
    seedService(database, { id: 'svc-legit', url: 'https://legit.example.com/x', status: 'pending' })
    seedService(database, { id: 'svc-tmpl-graph', url: 'https://tmplgraph.example.com/unique-path', status: 'active' })
    database.prepare(
      'INSERT INTO graph_endpoint_scores (service_id, is_template_cluster) VALUES (?, 1)'
    ).run('svc-tmpl-graph')

    // Seed 5 healthy partner endpoints across 4 hosts (2 on same host) for 'web-search'
    // Include one domain_verified=1 partner to verify protected rows are allowed as read-only to_service_id targets
    seedService(database, { id: 'partner-1', url: 'https://p1.example.com/search', domain_verified: 1, health_status: 'healthy', reliability_score: 99 })
    seedService(database, { id: 'partner-2', url: 'https://p2.example.com/search', domain_verified: 1, health_status: 'healthy', reliability_score: 95 })
    seedService(database, { id: 'partner-2b', url: 'https://p2.example.com/search2', domain_verified: 1, health_status: 'healthy', reliability_score: 94 })
    seedService(database, { id: 'partner-3', url: 'https://p3.example.com/search', domain_verified: 1, health_status: 'healthy', reliability_score: 90 })
    seedService(database, { id: 'partner-4', url: 'https://p4.example.com/search', domain_verified: 1, health_status: 'healthy', reliability_score: 80 })
    for (const pid of ['partner-1', 'partner-2', 'partner-2b', 'partner-3', 'partner-4']) {
      database.prepare(`
        INSERT INTO endpoint_capabilities (service_id, capability_slug, confidence, source)
        VALUES (?, 'web-search', 0.95, 'janitor')
      `).run(pid)
    }

    const fallbackPairs = []
    const res = await runJanitorTick({
      database,
      env: { JANITOR_MODE: 'tiered', JANITOR_BATCH_SIZE: '25', JANITOR_UNDO_DIR: tmpDir },
      decide: makeMockDecide({
        classifyCapabilities: async (ep) => {
          if (ep.id === 'svc-legit') {
            return { ok: true, capabilities: [{ slug: 'web-search', confidence: 0.92 }], confidence: 0.92 }
          }
          return { ok: true, capabilities: [{ slug: 'utilities', confidence: 0.90 }], confidence: 0.90 }
        },
        classifyTriage: async (ep) => {
          if (ep.id === 'svc-spam') {
            return { ok: true, verdict: 'spam', confidence: 0.95, reason_code: 'spam_seo_farm' }
          }
          return { ok: true, verdict: 'legit', confidence: 0.99, reason_code: 'legit_clear_paid_api' }
        },
        classifyFallbackEquivalence: async (epA, epB) => {
          fallbackPairs.push([epA.id, epB.id])
          return { ok: true, equivalent: true, confidence: 0.90 }
        },
      }),
    })

    assert.equal(res.ok, true)
    assert.ok(res.batchId)

    // Spam auto-rejected
    assert.equal(database.prepare('SELECT status FROM services WHERE id = ?').get('svc-spam').status, 'rejected')

    // Legit pending NEVER auto-promoted; queued in janitor_proposals instead
    assert.equal(database.prepare('SELECT status FROM services WHERE id = ?').get('svc-legit').status, 'pending')
    const approveProp = database.prepare(
      "SELECT * FROM janitor_proposals WHERE service_id = 'svc-legit' AND action = 'approve_service' AND status = 'pending'"
    ).get()
    assert.ok(approveProp, 'legit pending service must be queued as approve_service proposal')

    // Fallback candidates capped at <= 3 distinct hosts for svc-legit
    const legitFallbacks = fallbackPairs.filter(([fromId]) => fromId === 'svc-legit')
    assert.equal(legitFallbacks.length, 3, 'must evaluate at most 3 distinct-host fallback candidates')
    const edges = database.prepare("SELECT to_service_id, priority, source FROM fallback_edges WHERE from_service_id = 'svc-legit'").all()
    assert.equal(edges.length, 3)
    assert.ok(edges.every(e => e.priority === 50 && e.source === 'janitor'))

    // Template flag applied from graph_endpoint_scores.is_template_cluster and preserved across classifyServices()
    const tmplRow = database.prepare('SELECT is_template, janitor_flagged_template FROM services WHERE id = ?').get('svc-tmpl-graph')
    assert.equal(tmplRow.is_template, 1)
    assert.equal(tmplRow.janitor_flagged_template, 1)

    classifyServices(database)
    const tmplAfterClassify = database.prepare('SELECT is_template, janitor_flagged_template FROM services WHERE id = ?').get('svc-tmpl-graph')
    assert.equal(tmplAfterClassify.is_template, 1, 'classifyServices must preserve janitor_flagged_template = 1')

    // Rollback reverts janitor template flag cleanly
    const rb = rollbackBatch(res.batchId, database, { undoDir: tmpDir })
    assert.equal(rb.ok, true)
    const tmplAfterRollback = database.prepare('SELECT is_template, janitor_flagged_template FROM services WHERE id = ?').get('svc-tmpl-graph')
    assert.equal(tmplAfterRollback.is_template, 0)
    assert.equal(tmplAfterRollback.janitor_flagged_template, 0)
  })

  it('halts further decide.js calls for the rest of a tick on budget_exhausted or rate_limited', async () => {
    const database = createFullTestDb()
    for (let i = 0; i < 5; i++) {
      seedService(database, { id: `halt-${i}`, url: `https://halt${i}.example.com/api`, status: 'pending' })
    }

    let calls = 0
    const res = await runJanitorTick({
      database,
      env: { JANITOR_MODE: 'dry-run', JANITOR_BATCH_SIZE: '10', JANITOR_UNDO_DIR: tmpDir },
      concurrency: 1,
      decide: makeMockDecide({
        classifyCapabilities: async () => {
          calls++
          return { ok: false, skipped: true, reason: 'budget_exhausted' }
        },
        classifyTriage: async () => {
          calls++
          return { ok: true, verdict: 'legit', confidence: 0.9, reason_code: 'legit_clear_paid_api' }
        },
      }),
    })

    assert.equal(res.ok, true)
    assert.equal(calls, 1, 'must stop calling decide.js immediately after budget_exhausted')
    assert.equal(res.decideHaltReason, 'budget_exhausted')
    assert.equal(res.processed, 0, 'halted row must not count as fully processed')
    const cursorRow = database.prepare('SELECT value FROM sync_state WHERE key = ?').get(JANITOR_CURSOR_KEY)
    assert.equal(cursorRow, undefined, 'janitor_cursor must not advance past unclassified rows on halt')
  })

  it('advances cursor only to the last fully classified row when decide halts mid-batch so next tick resumes cleanly', async () => {
    const database = createFullTestDb()
    for (let i = 0; i < 4; i++) {
      seedService(database, { id: `mid-${i}`, url: `https://mid${i}.example.com/v1`, hostname: `mid${i}.example.com` })
    }

    let seenIds = []
    const res1 = await runJanitorTick({
      database,
      env: { JANITOR_MODE: 'tiered', JANITOR_BATCH_SIZE: '10', JANITOR_UNDO_DIR: tmpDir },
      concurrency: 1,
      decide: makeMockDecide({
        classifyCapabilities: async (ep) => {
          seenIds.push(ep.id)
          if (ep.id === 'mid-2') {
            return { ok: false, skipped: true, reason: 'budget_exhausted' }
          }
          return { ok: true, capabilities: [{ slug: 'utilities', confidence: 0.92 }], confidence: 0.92 }
        },
      }),
    })

    assert.equal(res1.ok, true)
    assert.equal(res1.decideHaltReason, 'budget_exhausted')
    assert.equal(res1.processed, 2)
    assert.deepEqual(seenIds, ['mid-0', 'mid-1', 'mid-2'])

    const cursorAfterTick1 = JSON.parse(
      database.prepare('SELECT value FROM sync_state WHERE key = ?').get(JANITOR_CURSOR_KEY).value
    )
    assert.equal(cursorAfterTick1.id, 'mid-1', 'cursor must stop at last fully classified row before halt')

    // Next tick resumes right at mid-2 and finishes mid-2 and mid-3
    seenIds = []
    const res2 = await runJanitorTick({
      database,
      env: { JANITOR_MODE: 'tiered', JANITOR_BATCH_SIZE: '10', JANITOR_UNDO_DIR: tmpDir },
      decide: makeMockDecide({
        classifyCapabilities: async (ep) => {
          seenIds.push(ep.id)
          return { ok: true, capabilities: [{ slug: 'utilities', confidence: 0.92 }], confidence: 0.92 }
        },
      }),
    })

    assert.equal(res2.ok, true)
    assert.equal(res2.decideHaltReason, null)
    assert.deepEqual(seenIds, ['mid-2', 'mid-3'])
  })

  it('never executes leading-wildcard LIKE scans on services during evidence assembly', async () => {
    const database = createFullTestDb()
    for (let i = 0; i < 6; i++) {
      seedService(database, { id: `scan-${i}`, url: `https://s${i}.example.com/unique-${i}`, hostname: `s${i}.example.com` })
    }

    const preparedSql = []
    const origPrepare = database.prepare.bind(database)
    database.prepare = (sql) => {
      preparedSql.push(String(sql))
      return origPrepare(sql)
    }

    const res = await runJanitorTick({
      database,
      env: { JANITOR_MODE: 'dry-run', JANITOR_BATCH_SIZE: '10', JANITOR_UNDO_DIR: tmpDir },
      decide: makeMockDecide(),
    })

    assert.equal(res.ok, true)
    const likeScans = preparedSql.filter(sql => /\bLIKE\b/i.test(sql))
    assert.deepEqual(likeScans, [], 'janitor evidence assembly must not execute SQL LIKE scans')
  })

  it('does not mark an already-committed undo log aborted if markUndoLogCommitted fails after SQLite commit', async () => {
    const database = createFullTestDb()
    seedService(database, { id: 'post-commit-1', url: 'https://pc1.example.com/api', hostname: 'pc1.example.com' })

    const lockedDir = join(tmpDir, 'locked-undo')
    let res
    try {
      res = await runJanitorTick({
        database,
        env: { JANITOR_MODE: 'tiered', JANITOR_BATCH_SIZE: '10', JANITOR_UNDO_DIR: lockedDir },
        decide: makeMockDecide({
          classifyCapabilities: async () => ({
            ok: true,
            capabilities: [{ slug: 'utilities', confidence: 0.95 }],
            confidence: 0.95,
          }),
        }),
        onBeforeCommit: () => {
          // Make undo dir read-only after writePendingUndoLog succeeded so post-commit rename fails
          chmodSync(lockedDir, 0o555)
        },
      })
    } finally {
      if (existsSync(lockedDir)) chmodSync(lockedDir, 0o755)
    }

    assert.equal(res.ok, true)
    assert.equal(res.applied, 1)
    assert.deepEqual(res.abortedBatches, [], 'committed batch must never be marked aborted')
    assert.equal(res.undoFinalizeErrors, 1)
    assert.ok(res.batchId)

    const capRow = database.prepare("SELECT capability_slug FROM endpoint_capabilities WHERE service_id = 'post-commit-1'").get()
    assert.equal(capRow?.capability_slug, 'utilities', 'SQLite commit must remain intact')

    const undoRecord = readUndoLog(res.batchId, { undoDir: lockedDir })
    assert.equal(undoRecord.state, 'pending', 'undo log state must not be overwritten to aborted after SQLite commit')
  })
})

describe('Undo log rollback FK safety, column isolation, rotation, and path/symlink security', () => {
  let tmpDir

  beforeEach(() => {
    tmpDir = makeTempDir()
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('restores only janitor-owned columns with FK children intact, preserves concurrent health_status, skips newly protected/deleted rows, and rejects duplicate rollback (409)', async () => {
    const database = createFullTestDb()
    seedService(database, { id: 'rb-1', url: 'https://rb1.example.com/a', status: 'pending', health_status: 'healthy' })
    seedService(database, { id: 'rb-2', url: 'https://rb2.example.com/a', status: 'pending', health_status: 'healthy' })
    seedService(database, { id: 'rb-3', url: 'https://rb3.example.com/a', status: 'pending', health_status: 'healthy' })

    const res = await runJanitorTick({
      database,
      env: { JANITOR_MODE: 'tiered', JANITOR_BATCH_SIZE: '10', JANITOR_UNDO_DIR: tmpDir },
      decide: makeMockDecide({
        classifyCapabilities: async () => ({ ok: true, capabilities: [{ slug: 'data-api', confidence: 0.95 }], confidence: 0.95 }),
        classifyTriage: async () => ({ ok: true, verdict: 'spam', confidence: 0.95, reason_code: 'spam_seo_farm' }),
      }),
    })
    assert.equal(res.ok, true)
    assert.ok(res.batchId)

    // Simulate concurrent updates after commit:
    // 1. rb-1 gets a concurrent health_status update (must be preserved on rollback!)
    database.prepare("UPDATE services SET health_status = 'degraded' WHERE id = 'rb-1'").run()
    // 2. rb-2 becomes domain_verified = 1 (must be skipped on rollback!)
    database.prepare("UPDATE services SET domain_verified = 1 WHERE id = 'rb-2'").run()
    // 3. rb-3 becomes provider_deleted = 1 (must be skipped on rollback!)
    database.prepare("UPDATE services SET provider_deleted = 1 WHERE id = 'rb-3'").run()

    const rb = rollbackBatch(res.batchId, database, { undoDir: tmpDir })
    assert.equal(rb.ok, true)
    assert.equal(rb.restored.services, 1)
    assert.equal(rb.restored.endpoint_capabilities, 1)
    assert.ok(rb.skipped_protected.length >= 2)

    // rb-1 reverted to pending while preserving concurrent health_status='degraded' and FK children
    const rb1 = database.prepare('SELECT status, health_status FROM services WHERE id = ?').get('rb-1')
    assert.equal(rb1.status, 'pending')
    assert.equal(rb1.health_status, 'degraded')
    assert.equal(database.prepare('SELECT COUNT(*) AS c FROM health_checks WHERE service_id = ?').get('rb-1').c, 1)
    assert.equal(database.prepare('SELECT COUNT(*) AS c FROM service_embeddings WHERE service_id = ?').get('rb-1').c, 1)
    assert.equal(database.prepare('SELECT COUNT(*) AS c FROM endpoint_capabilities WHERE service_id = ?').get('rb-1').c, 0)

    // rb-2 and rb-3 were NOT reverted
    assert.equal(database.prepare('SELECT status FROM services WHERE id = ?').get('rb-2').status, 'rejected')
    assert.equal(database.prepare('SELECT status FROM services WHERE id = ?').get('rb-3').status, 'rejected')

    // Second rollback must fail with 409 ALREADY_ROLLED_BACK
    assert.throws(
      () => rollbackBatch(res.batchId, database, { undoDir: tmpDir }),
      (err) => err instanceof UndoLogError && err.code === 'ALREADY_ROLLED_BACK' && err.statusCode === 409
    )
  })

  it('enforces rotation cap >= 1, ignores symlinks and unrelated files, rejects traversal & symlinks, and never leaks host paths in errors', () => {
    // Path traversal / invalid batchId
    for (const badId of ['../escape', 'foo/bar', 'a.b', '', 'x'.repeat(81), 'a\\b']) {
      assert.equal(isValidBatchId(badId), false)
      assert.throws(
        () => readUndoLog(badId, { undoDir: tmpDir }),
        (err) => err instanceof UndoLogError && err.code === 'INVALID_BATCH_ID' && err.statusCode === 400 && !err.message.includes(tmpDir)
      )
    }

    // Missing batch error must not leak host path
    assert.throws(
      () => readUndoLog('missing_batch_1', { undoDir: tmpDir }),
      (err) => err instanceof UndoLogError && err.code === 'BATCH_NOT_FOUND' && err.statusCode === 404 && !err.message.includes(tmpDir)
    )

    // Symlink target refusal
    const outsideFile = join(tmpDir, 'unrelated.txt')
    writeFileSync(outsideFile, '{"state":"committed"}')
    symlinkSync(outsideFile, join(tmpDir, 'symlink_batch.applied.json'))
    assert.throws(
      () => readUndoLog('symlink_batch', { undoDir: tmpDir }),
      (err) => err instanceof UndoLogError && !err.message.includes(tmpDir)
    )

    // Symlink undoDir refusal
    const symDir = join(tmpDir, 'sym-undo-dir')
    const realSub = join(tmpDir, 'real-sub')
    symlinkSync(realSub, symDir)
    assert.throws(
      () => writePendingUndoLog({ batch_id: 'b1', mutations: {} }, { undoDir: symDir }),
      (err) => err instanceof UndoLogError && !err.message.includes(tmpDir)
    )

    // Rotation cap with unrelated file + symlink preserved
    const rotDir = join(tmpDir, 'rot')
    for (let i = 1; i <= 4; i++) {
      writePendingUndoLog({ batch_id: `batch_${i}`, mutations: {} }, { undoDir: rotDir })
      markUndoLogCommitted(`batch_${i}`, { undoDir: rotDir, maxFiles: 100 })
      const p = join(rotDir, `batch_${i}.applied.json`)
      const ts = new Date(1700000000000 + i * 10000)
      utimesSync(p, ts, ts)
    }
    const unrelated = join(rotDir, 'notes.txt')
    writeFileSync(unrelated, 'keep me')
    const symLinkInRot = join(rotDir, 'batch_0_sym.applied.json')
    symlinkSync(unrelated, symLinkInRot)

    rotateUndoLogs({ undoDir: rotDir, maxFiles: 2, preserveBatchId: 'batch_4' })
    assert.equal(existsSync(join(rotDir, 'batch_1.applied.json')), false)
    assert.equal(existsSync(join(rotDir, 'batch_2.applied.json')), false)
    assert.equal(existsSync(join(rotDir, 'batch_3.applied.json')), true)
    assert.equal(existsSync(join(rotDir, 'batch_4.applied.json')), true)
    assert.equal(existsSync(unrelated), true, 'must ignore unrelated files')
    assert.equal(existsSync(symLinkInRot), true, 'must ignore symlinks during rotation')
  })
})

describe('Cooperative shutdown, partial-chunk cursor fidelity, timer clamping, and generation guard', () => {
  let tmpDir

  beforeEach(() => {
    tmpDir = makeTempDir()
    resetJanitorShutdown()
    resetShutdownState()
  })

  afterEach(() => {
    stopJanitorScheduler()
    resetJanitorShutdown()
    resetShutdownState()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('aborts decide.js signal on requestJanitorShutdown() and preserves partial-chunk cursor fidelity', async () => {
    const database = createFullTestDb()
    for (let i = 1; i <= 5; i++) {
      seedService(database, { id: `abort-${i}`, url: `https://a${i}.example.com/api`, hostname: `a${i}.example.com` })
    }

    let abortedSignalSeen = false
    let callIdx = 0
    const res = await runJanitorTick({
      database,
      env: { JANITOR_MODE: 'dry-run', JANITOR_BATCH_SIZE: '5', JANITOR_UNDO_DIR: tmpDir },
      subChunkSize: 5,
      concurrency: 1,
      decide: makeMockDecide({
        classifyCapabilities: async (ep, opts) => {
          callIdx++
          if (callIdx === 3) {
            requestJanitorShutdown()
            abortedSignalSeen = Boolean(opts?.signal?.aborted)
            return { ok: false, skipped: true, reason: 'aborted' }
          }
          return { ok: true, capabilities: [{ slug: 'data-api', confidence: 0.7 }], confidence: 0.7 }
        },
      }),
    })

    assert.equal(abortedSignalSeen, true, 'must pass active AbortController.signal to decide.js')
    assert.equal(res.aborted, true)
    assert.equal(res.processed, 2, 'only completed rows before abort count as processed')

    const cursor = JSON.parse(database.prepare('SELECT value FROM sync_state WHERE key = ?').get(JANITOR_CURSOR_KEY).value)
    assert.equal(cursor.id, 'abort-2', 'cursor must advance only to last completed row before abort')
  })

  it('drains in-flight janitor job in scheduler shutdown() before closing graph store and exiting', async () => {
    const events = []
    let releaseJanitor
    const janitorDone = new Promise(r => { releaseJanitor = r })

    const runningJanitor = runExclusive(JANITOR_JOB_NAME, async () => {
      events.push('janitor-start')
      await janitorDone
      events.push('janitor-end')
    })

    const mockServer = {
      close(cb) {
        setTimeout(() => { events.push('server-closed'); cb() }, 10)
      },
    }

    setTimeout(() => releaseJanitor(), 35)

    const exitCodes = []
    await shutdown(mockServer, 'SIGTERM', {
      exit: (code) => { events.push(`exit-${code}`); exitCodes.push(code) },
      timeoutMs: 2000,
      pollIntervalMs: 10,
      isHealthRunning: () => false,
      isGraphSyncRunning: () => false,
      requestGraphAbort: () => {},
      requestJanitorAbort: () => { events.push('janitor-abort-requested') },
      closeGraphStore: async () => { events.push('graph-store-closed') },
    })
    await runningJanitor

    assert.deepEqual(exitCodes, [0])
    assert.ok(events.includes('janitor-abort-requested'))
    assert.ok(events.indexOf('janitor-end') < events.indexOf('graph-store-closed'))
    assert.ok(events.indexOf('graph-store-closed') < events.indexOf('exit-0'))
  })

  it('clamps overflow/invalid JANITOR_INTERVAL_MS and enforces generation guard on stopJanitorScheduler()', async () => {
    const overflowCfg = readJanitorConfig({ JANITOR_MODE: 'dry-run', JANITOR_INTERVAL_MS: '99999999999' })
    assert.equal(overflowCfg.intervalMs, 300_000)
    const zeroCfg = readJanitorConfig({ JANITOR_MODE: 'dry-run', JANITOR_INTERVAL_MS: '0' })
    assert.equal(zeroCfg.intervalMs, 300_000)
    const negCfg = readJanitorConfig({ JANITOR_MODE: 'dry-run', JANITOR_INTERVAL_MS: '-100' })
    assert.equal(negCfg.intervalMs, 300_000)

    let ticks = 0
    const sched = startJanitorScheduler({
      env: { JANITOR_MODE: 'dry-run', JANITOR_INTERVAL_MS: '50' },
      initialDelayMs: 20,
      runExclusiveFn: (_name, fn) => fn(),
      tickFn: async () => { ticks++ },
    })
    assert.equal(sched.started, true)
    stopJanitorScheduler()
    await new Promise(r => setTimeout(r, 60))
    assert.equal(ticks, 0, 'stopped scheduler generation must not fire')
  })
})

describe('Admin Janitor HTTP API & OpenAPI parity', () => {
  let startServer, stopServer, API, appDb, tmpDir, originalEnv

  beforeEach(async () => {
    originalEnv = { ...process.env }
    tmpDir = makeTempDir()
    process.env.ADMIN_SECRET = 'test-janitor-admin-secret'
    process.env.JANITOR_UNDO_DIR = tmpDir
    process.env.JANITOR_UNDO_MAX_FILES = '100'

    const dbMod = await import('../src/db.js')
    appDb = dbMod.default
    const srv = await import('./helpers/server.js')
    startServer = srv.startServer
    stopServer = srv.stopServer
    API = await startServer()
  })

  afterEach(async () => {
    await stopServer()
    process.env = originalEnv
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('enforces 503/401 adminAuth, pagination clamping (?limit=-1), mutex 409, proposal approve/reject, rollback, and OpenAPI schema key parity', async () => {
    const authHeaders = { Authorization: 'Bearer test-janitor-admin-secret' }

    // 401 on missing/wrong token
    const unauth = await fetch(`${API}/api/v1/admin/janitor/proposals`)
    assert.equal(unauth.status, 401)

    // 503 when ADMIN_SECRET is unset
    const savedSecret = process.env.ADMIN_SECRET
    delete process.env.ADMIN_SECRET
    const noSecret = await fetch(`${API}/api/v1/admin/janitor/proposals`, { headers: authHeaders })
    assert.equal(noSecret.status, 503)
    process.env.ADMIN_SECRET = savedSecret

    // Seed services and proposals in appDb
    const svcId = `http-janitor-svc-${Date.now()}`
    const protSvcId = `http-janitor-prot-${Date.now()}`
    appDb.prepare(`
      INSERT INTO services (id, name, url, hostname, protocol, source, status, domain_verified, featured, provider_deleted)
      VALUES (?, 'HTTP Test Svc', ?, 'httptest.example.com', 'x402', 'bazaar', 'pending', 0, 0, 0)
    `).run(svcId, `https://httptest.example.com/${svcId}`)
    appDb.prepare(`
      INSERT INTO services (id, name, url, hostname, protocol, source, status, domain_verified, featured, provider_deleted)
      VALUES (?, 'HTTP Prot Svc', ?, 'httpprot.example.com', 'x402', 'bazaar', 'pending', 1, 0, 0)
    `).run(protSvcId, `https://httpprot.example.com/${protSvcId}`)

    const propApproveId = `prop-app-${Date.now()}`
    const propRejectId = `prop-rej-${Date.now()}`
    const propBadPayloadId = `prop-bad-${Date.now()}`
    const propProtId = `prop-prot-${Date.now()}`

    const insertProp = appDb.prepare(`
      INSERT INTO janitor_proposals (id, batch_id, service_id, action, payload_json, confidence, reason, status)
      VALUES (?, 'batch-http', ?, ?, ?, 0.9, 'test', 'pending')
    `)
    insertProp.run(propApproveId, svcId, 'approve_service', JSON.stringify({ status: 'active', approval_reason: 'janitor-approved' }))
    insertProp.run(propRejectId, svcId, 'flag_template', JSON.stringify({ is_template: 1 }))
    insertProp.run(propBadPayloadId, svcId, 'set_capabilities', JSON.stringify({ capabilities: [{ slug: 'not-canonical', confidence: 0.9 }] }))
    insertProp.run(propProtId, protSvcId, 'approve_service', JSON.stringify({ status: 'active' }))

    // GET proposals with ?limit=-1 must clamp to 1 (never SQLite LIMIT -1)
    const listRes = await fetch(`${API}/api/v1/admin/janitor/proposals?limit=-1&offset=-5`, { headers: authHeaders })
    assert.equal(listRes.status, 200)
    const listBody = await listRes.json()
    assert.equal(listBody.limit, 1)
    assert.equal(listBody.offset, 0)
    assert.equal(listBody.proposals.length, 1)
    assert.ok(listBody.total >= 4)

    // Invalid status filter -> 400
    const badStatusRes = await fetch(`${API}/api/v1/admin/janitor/proposals?status=bogus`, { headers: authHeaders })
    assert.equal(badStatusRes.status, 400)

    // Approve invalid payload -> 400
    const badPayRes = await fetch(`${API}/api/v1/admin/janitor/proposals/${propBadPayloadId}/approve`, {
      method: 'POST',
      headers: authHeaders,
    })
    assert.equal(badPayRes.status, 400)

    // Approve protected target -> 409
    const protRes = await fetch(`${API}/api/v1/admin/janitor/proposals/${propProtId}/approve`, {
      method: 'POST',
      headers: authHeaders,
    })
    assert.equal(protRes.status, 409)

    // Approve valid proposal -> 200 + writes undo log + updates service to active
    const approveRes = await fetch(`${API}/api/v1/admin/janitor/proposals/${propApproveId}/approve`, {
      method: 'POST',
      headers: authHeaders,
    })
    assert.equal(approveRes.status, 200)
    const approveBody = await approveRes.json()
    assert.equal(approveBody.ok, true)
    assert.equal(approveBody.status, 'approved')
    assert.ok(approveBody.batch_id)
    assert.equal(appDb.prepare('SELECT status FROM services WHERE id = ?').get(svcId).status, 'active')

    // Double-approve -> 409
    const doubleApprove = await fetch(`${API}/api/v1/admin/janitor/proposals/${propApproveId}/approve`, {
      method: 'POST',
      headers: authHeaders,
    })
    assert.equal(doubleApprove.status, 409)

    // Reject pending proposal -> 200, second reject -> 409
    const rejRes = await fetch(`${API}/api/v1/admin/janitor/proposals/${propRejectId}/reject`, {
      method: 'POST',
      headers: authHeaders,
    })
    assert.equal(rejRes.status, 200)
    const rejBody = await rejRes.json()
    assert.equal(rejBody.ok, true)
    assert.equal(rejBody.status, 'rejected')
    const rejAgain = await fetch(`${API}/api/v1/admin/janitor/proposals/${propRejectId}/reject`, {
      method: 'POST',
      headers: authHeaders,
    })
    assert.equal(rejAgain.status, 409)

    // Invalid batchId on rollback -> 400; unknown batchId -> 404
    const badBatch = await fetch(`${API}/api/v1/admin/janitor/rollback/bad.batch`, {
      method: 'POST',
      headers: authHeaders,
    })
    assert.equal(badBatch.status, 400)
    const missingBatch = await fetch(`${API}/api/v1/admin/janitor/rollback/nonexistent_batch_99`, {
      method: 'POST',
      headers: authHeaders,
    })
    assert.equal(missingBatch.status, 404)

    // Busy janitor mutex -> 409 on rollback and approve
    let releaseLock
    const lockPromise = runExclusive(JANITOR_JOB_NAME, () => new Promise(r => { releaseLock = r }), { database: appDb })
    const busyRb = await fetch(`${API}/api/v1/admin/janitor/rollback/${approveBody.batch_id}`, {
      method: 'POST',
      headers: authHeaders,
    })
    assert.equal(busyRb.status, 409)
    releaseLock()
    await lockPromise

    // Rollback the approved proposal batch -> 200 and reverts service back to pending
    const rbRes = await fetch(`${API}/api/v1/admin/janitor/rollback/${approveBody.batch_id}`, {
      method: 'POST',
      headers: authHeaders,
    })
    assert.equal(rbRes.status, 200)
    const rbBody = await rbRes.json()
    assert.equal(rbBody.ok, true)
    assert.equal(rbBody.batch_id, approveBody.batch_id)
    assert.equal(appDb.prepare('SELECT status FROM services WHERE id = ?').get(svcId).status, 'pending')

    // OpenAPI schema key parity check for all 4 endpoints + JanitorProposal
    const specRes = await fetch(`${API}/api/v1/openapi.json`)
    assert.equal(specRes.status, 200)
    const spec = await specRes.json()

    const sortedKeys = (o) => Object.keys(o).sort()
    const listSchema = spec.paths['/api/v1/admin/janitor/proposals']?.get?.responses?.['200']?.content?.['application/json']?.schema
    assert.ok(listSchema, 'OpenAPI must document GET /api/v1/admin/janitor/proposals')
    assert.deepEqual(sortedKeys(listBody), sortedKeys(listSchema.properties))

    const propSchema = spec.components?.schemas?.JanitorProposal
    assert.ok(propSchema, 'OpenAPI must declare JanitorProposal schema')
    assert.deepEqual(sortedKeys(listBody.proposals[0]), sortedKeys(propSchema.properties))

    const approveSchema = spec.paths['/api/v1/admin/janitor/proposals/{id}/approve']?.post?.responses?.['200']?.content?.['application/json']?.schema
    assert.ok(approveSchema, 'OpenAPI must document POST /api/v1/admin/janitor/proposals/{id}/approve')
    assert.deepEqual(sortedKeys(approveBody), sortedKeys(approveSchema.properties))

    const rejectSchema = spec.paths['/api/v1/admin/janitor/proposals/{id}/reject']?.post?.responses?.['200']?.content?.['application/json']?.schema
    assert.ok(rejectSchema, 'OpenAPI must document POST /api/v1/admin/janitor/proposals/{id}/reject')
    assert.deepEqual(sortedKeys(rejBody), sortedKeys(rejectSchema.properties))

    const rbSchema = spec.paths['/api/v1/admin/janitor/rollback/{batchId}']?.post?.responses?.['200']?.content?.['application/json']?.schema
    assert.ok(rbSchema, 'OpenAPI must document POST /api/v1/admin/janitor/rollback/{batchId}')
    assert.deepEqual(sortedKeys(rbBody), sortedKeys(rbSchema.properties))

    // Clean up test rows from shared appDb
    appDb.prepare('DELETE FROM janitor_proposals WHERE service_id IN (?, ?)').run(svcId, protSvcId)
    appDb.prepare('DELETE FROM services WHERE id IN (?, ?)').run(svcId, protSvcId)
  })

  it('cleans up janitor_proposals on DELETE /api/v1/admin/services/:id and validates self-referential fallback_edge and busy mutex on approve', async () => {
    const authHeaders = { Authorization: 'Bearer test-janitor-admin-secret' }
    const svcId = `http-del-svc-${Date.now()}`
    const targetId = `http-del-target-${Date.now()}`
    appDb.prepare(`
      INSERT INTO services (id, name, url, hostname, protocol, source, status, domain_verified, featured, provider_deleted)
      VALUES (?, 'Del Svc', ?, 'del.example.com', 'x402', 'bazaar', 'active', 0, 0, 0)
    `).run(svcId, `https://del.example.com/${svcId}`)
    appDb.prepare(`
      INSERT INTO services (id, name, url, hostname, protocol, source, status, domain_verified, featured, provider_deleted)
      VALUES (?, 'Target Svc', ?, 'target.example.com', 'x402', 'bazaar', 'active', 0, 0, 0)
    `).run(targetId, `https://target.example.com/${targetId}`)

    const selfPropId = `prop-self-${Date.now()}`
    const validEdgePropId = `prop-edge-${Date.now()}`
    appDb.prepare(`
      INSERT INTO janitor_proposals (id, batch_id, service_id, action, payload_json, confidence, reason, status)
      VALUES (?, 'b-edge', ?, 'add_fallback_edge', ?, 0.8, 'test', 'pending')
    `).run(selfPropId, svcId, JSON.stringify({ to_service_id: svcId, capability_slug: 'web-search', priority: 50 }))

    // Self-referential add_fallback_edge -> 400
    const selfRes = await fetch(`${API}/api/v1/admin/janitor/proposals/${selfPropId}/approve`, {
      method: 'POST',
      headers: authHeaders,
    })
    assert.equal(selfRes.status, 400)

    // Replace with valid edge proposal and test busy mutex -> 409 then approve -> 200
    appDb.prepare('DELETE FROM janitor_proposals WHERE id = ?').run(selfPropId)
    appDb.prepare(`
      INSERT INTO janitor_proposals (id, batch_id, service_id, action, payload_json, confidence, reason, status)
      VALUES (?, 'b-edge', ?, 'add_fallback_edge', ?, 0.8, 'test', 'pending')
    `).run(validEdgePropId, svcId, JSON.stringify({ to_service_id: targetId, capability_slug: 'web-search', priority: 50 }))

    let releaseLock
    const lockPromise = runExclusive(JANITOR_JOB_NAME, () => new Promise(r => { releaseLock = r }), { database: appDb })
    const busyApprove = await fetch(`${API}/api/v1/admin/janitor/proposals/${validEdgePropId}/approve`, {
      method: 'POST',
      headers: authHeaders,
    })
    assert.equal(busyApprove.status, 409)
    releaseLock()
    await lockPromise

    const okEdge = await fetch(`${API}/api/v1/admin/janitor/proposals/${validEdgePropId}/approve`, {
      method: 'POST',
      headers: authHeaders,
    })
    assert.equal(okEdge.status, 200)

    // Seed another proposal on svcId, then DELETE /api/v1/admin/services/:id -> janitor_proposals cleaned up
    const cleanupPropId = `prop-del-${Date.now()}`
    appDb.prepare(`
      INSERT INTO janitor_proposals (id, batch_id, service_id, action, payload_json, confidence, reason, status)
      VALUES (?, 'b-del', ?, 'flag_template', '{}', 0.8, 'test', 'pending')
    `).run(cleanupPropId, svcId)

    const delRes = await fetch(`${API}/api/v1/admin/services/${svcId}`, {
      method: 'DELETE',
      headers: authHeaders,
    })
    assert.equal(delRes.status, 200)
    const remaining = appDb.prepare('SELECT COUNT(*) AS c FROM janitor_proposals WHERE service_id = ?').get(svcId).c
    assert.equal(remaining, 0, 'deleteServiceTxn must clean up janitor_proposals rows')

    // Clean up remaining test fixtures
    appDb.prepare('DELETE FROM fallback_edges WHERE from_service_id = ?').run(svcId)
    appDb.prepare('DELETE FROM services WHERE id = ?').run(targetId)
  })
})

describe('Additional edge cases: pathname host-cluster, pre-existing row rollback, Checkpoint 2 readback, and module isolation', () => {
  let tmpDir

  beforeEach(() => {
    tmpDir = makeTempDir()
    resetJanitorShutdown()
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('flags >=5 distinct-host non-root pathname cluster deterministically (zero Gemini spend) and ignores root "/"', async () => {
    const database = createFullTestDb()
    for (let i = 0; i < 5; i++) {
      seedService(database, { id: `path-tmpl-${i}`, url: `https://h${i}.example.com/shared-template/v1`, hostname: `h${i}.example.com` })
      seedService(database, { id: `root-svc-${i}`, url: `https://r${i}.example.com/`, hostname: `r${i}.example.com` })
    }

    // Halt decide immediately so zero Gemini calls succeed — deterministic rule must still apply
    const res = await runJanitorTick({
      database,
      env: { JANITOR_MODE: 'tiered', JANITOR_BATCH_SIZE: '20', JANITOR_UNDO_DIR: tmpDir },
      decide: makeMockDecide({
        classifyCapabilities: async () => ({ ok: false, skipped: true, reason: 'missing_api_key' }),
      }),
    })
    assert.equal(res.ok, true)
    assert.equal(res.decideHaltReason, 'missing_api_key')

    for (let i = 0; i < 5; i++) {
      assert.equal(database.prepare('SELECT is_template, janitor_flagged_template FROM services WHERE id = ?').get(`path-tmpl-${i}`).is_template, 1)
      assert.equal(database.prepare('SELECT is_template FROM services WHERE id = ?').get(`root-svc-${i}`).is_template, 0)
    }
  })

  it('restores exact pre-existing endpoint_capabilities row on rollback and drops mid-plan protected rows at Checkpoint 2 readback', async () => {
    const database = createFullTestDb()
    seedService(database, { id: 'cap-keep', url: 'https://keep.example.com/1', hostname: 'keep.example.com' })
    seedService(database, { id: 'cap-prot-mid', url: 'https://mid.example.com/1', hostname: 'mid.example.com' })
    database.prepare(`
      INSERT INTO endpoint_capabilities (service_id, capability_slug, confidence, source, updated_at)
      VALUES ('cap-keep', 'data-api', 0.6, 'category', '2026-01-01 00:00:00')
    `).run()

    const res = await runJanitorTick({
      database,
      env: { JANITOR_MODE: 'tiered', JANITOR_BATCH_SIZE: '10', JANITOR_UNDO_DIR: tmpDir },
      decide: makeMockDecide({
        classifyCapabilities: async (ep) => {
          if (ep.id === 'cap-prot-mid') {
            // Promoted to featured while async decide is in flight -> dropped cleanly at Checkpoint 2 readback
            database.prepare("UPDATE services SET featured = 1 WHERE id = 'cap-prot-mid'").run()
          }
          return { ok: true, capabilities: [{ slug: 'data-api', confidence: 0.95 }], confidence: 0.95 }
        },
      }),
    })

    assert.equal(res.ok, true)
    assert.equal(res.skippedProtected, 1)
    assert.equal(database.prepare("SELECT COUNT(*) AS c FROM endpoint_capabilities WHERE service_id = 'cap-prot-mid'").get().c, 0)

    const updatedCap = database.prepare("SELECT confidence, source FROM endpoint_capabilities WHERE service_id = 'cap-keep'").get()
    assert.equal(updatedCap.confidence, 0.95)
    assert.equal(updatedCap.source, 'janitor')

    rollbackBatch(res.batchId, database, { undoDir: tmpDir })
    const restoredCap = database.prepare("SELECT confidence, source, updated_at FROM endpoint_capabilities WHERE service_id = 'cap-keep'").get()
    assert.equal(restoredCap.confidence, 0.6)
    assert.equal(restoredCap.source, 'category')
    assert.equal(restoredCap.updated_at, '2026-01-01 00:00:00')
  })

  it('enforces module isolation: src/ops/undo-log.js and src/ops/janitor.js never import src/db.js or job-lock.js, and src/db.js registers no SIGTERM/SIGINT handlers', () => {
    const undoSrc = readFileSync(new URL('../src/ops/undo-log.js', import.meta.url), 'utf8')
    const janitorSrc = readFileSync(new URL('../src/ops/janitor.js', import.meta.url), 'utf8')
    const dbSrc = readFileSync(new URL('../src/db.js', import.meta.url), 'utf8')
    for (const [name, src] of [['undo-log.js', undoSrc], ['janitor.js', janitorSrc]]) {
      assert.ok(!/from\s+['"][^'"]*\/db\.js['"]/.test(src), `${name} must not import db.js`)
      assert.ok(!/from\s+['"][^'"]*job-lock\.js['"]/.test(src), `${name} must not import job-lock.js`)
    }
    assert.doesNotMatch(dbSrc, /process\.on\(\s*['"]SIG(TERM|INT)['"]/, 'src/db.js must not preempt scheduler SIGTERM/SIGINT shutdown')
  })
})

describe('Issue #558 janitor stabilization: defaults, budget, concurrency, transient circuit, eviction, caching, and spend batching', () => {
  let tmpDir

  beforeEach(() => {
    tmpDir = makeTempDir()
    resetJanitorShutdown()
  })

  afterEach(() => {
    stopJanitorScheduler()
    resetJanitorShutdown()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('uses updated defaults (batchSize=30, concurrency=4, tickBudgetMs=210000, maxStallMs=90000, maxConsecutiveFailures=5) and forwards maxStallMs/heartbeat/signal in startJanitorScheduler', async () => {
    assert.equal(DEFAULT_JANITOR_BATCH_SIZE, 30)
    assert.equal(DEFAULT_JANITOR_CONCURRENCY, 4)
    assert.equal(DEFAULT_JANITOR_TICK_BUDGET_MS, 210_000)
    assert.equal(DEFAULT_JANITOR_MAX_STALL_MS, 90_000)
    assert.equal(DEFAULT_JANITOR_MAX_CONSECUTIVE_FAILURES, 5)

    const cfg = readJanitorConfig({ JANITOR_MODE: 'tiered' })
    assert.equal(cfg.batchSize, 30)
    assert.equal(cfg.concurrency, 4)
    assert.equal(cfg.tickBudgetMs, 210_000)
    assert.equal(cfg.maxStallMs, 90_000)
    assert.equal(cfg.maxConsecutiveFailures, 5)

    assert.equal(readJanitorConfig({ JANITOR_MODE: 'tiered', JANITOR_CONCURRENCY: '99' }).concurrency, 16)
    assert.equal(readJanitorConfig({ JANITOR_MODE: 'tiered', JANITOR_CONCURRENCY: '0' }).concurrency, 1)

    let capturedRunExclusiveOpts = null
    let capturedTickArgs = null
    const fakeSignal = new AbortController().signal
    const fakeHeartbeat = () => {}

    startJanitorScheduler({
      env: { JANITOR_MODE: 'tiered', JANITOR_MAX_STALL_MS: '45000' },
      initialDelayMs: 5,
      database: {},
      runExclusiveFn: (_name, fn, opts) => {
        capturedRunExclusiveOpts = opts
        return fn({ heartbeat: fakeHeartbeat, signal: fakeSignal })
      },
      tickFn: async (args) => {
        capturedTickArgs = args
        return { ok: true }
      },
    })

    await new Promise(r => setTimeout(r, 30))
    assert.equal(capturedRunExclusiveOpts?.maxStallMs, 45_000)
    assert.equal(capturedTickArgs?.heartbeat, fakeHeartbeat)
    assert.equal(capturedTickArgs?.signal, fakeSignal)
  })

  it('stops starting new rows after tickBudgetMs expires and commits completed prefix', async () => {
    const database = createFullTestDb()
    for (let i = 0; i < 6; i++) {
      seedService(database, { id: `bud-${i}`, url: `https://b${i}.example.com/api-${i}`, hostname: `b${i}.example.com` })
    }

    let fakeNow = 1000
    const seen = []
    const res = await runJanitorTick({
      database,
      env: { JANITOR_MODE: 'tiered', JANITOR_BATCH_SIZE: '6', JANITOR_UNDO_DIR: tmpDir },
      concurrency: 1,
      tickBudgetMs: 100,
      now: () => fakeNow,
      decide: makeMockDecide({
        classifyCapabilities: async (ep) => {
          seen.push(ep.id)
          fakeNow += 60
          return { ok: true, capabilities: [{ slug: 'utilities', confidence: 0.95 }], confidence: 0.95 }
        },
      }),
    })

    assert.equal(res.ok, true)
    assert.equal(res.budgetExhausted, true)
    assert.deepEqual(seen, ['bud-0', 'bud-1'])
    assert.equal(res.processed, 2)
    const cursor = JSON.parse(database.prepare('SELECT value FROM sync_state WHERE key = ?').get(JANITOR_CURSOR_KEY).value)
    assert.equal(cursor.id, 'bud-1')
  })

  it('advances cursor and commits writes strictly for the contiguous completed prefix when row 0 fails transiently under concurrency=4', async () => {
    const database = createFullTestDb()
    for (let i = 0; i < 4; i++) {
      seedService(database, { id: `prefix-${i}`, url: `https://p${i}.example.com/api`, hostname: `p${i}.example.com` })
    }

    const res = await runJanitorTick({
      database,
      env: { JANITOR_MODE: 'tiered', JANITOR_BATCH_SIZE: '4', JANITOR_UNDO_DIR: tmpDir },
      concurrency: 4,
      decide: makeMockDecide({
        classifyCapabilities: async (ep) => {
          if (ep.id === 'prefix-0') {
            return { ok: false, skipped: true, reason: 'timeout' }
          }
          return { ok: true, capabilities: [{ slug: 'data-api', confidence: 0.95 }], confidence: 0.95 }
        },
      }),
    })

    assert.equal(res.ok, true)
    assert.equal(res.processed, 0, 'row 0 failed so contiguous prefix must be 0')
    assert.equal(res.applied, 0, 'must not commit writes for rows 1..3 after failed row 0')
    assert.equal(database.prepare('SELECT COUNT(*) AS c FROM endpoint_capabilities').get().c, 0)
    assert.equal(database.prepare('SELECT value FROM sync_state WHERE key = ?').get(JANITOR_CURSOR_KEY), undefined)
    assert.equal(readdirSync(tmpDir).length, 0, 'must not write undo logs when contiguous prefix is empty')
  })

  it('halts after 5 consecutive transient failures, halts immediately on 401/403/404, and does not pin cursor on 400', async () => {
    // 1) 5 consecutive transient timeouts halt the tick
    const db1 = createFullTestDb()
    for (let i = 0; i < 8; i++) {
      seedService(db1, { id: `trans-${i}`, url: `https://t${i}.example.com/api-${i}`, hostname: `t${i}.example.com` })
    }
    let transCalls = 0
    const res1 = await runJanitorTick({
      database: db1,
      env: { JANITOR_MODE: 'tiered', JANITOR_BATCH_SIZE: '8', JANITOR_UNDO_DIR: tmpDir },
      concurrency: 1,
      decide: makeMockDecide({
        classifyCapabilities: async () => {
          transCalls++
          return { ok: false, skipped: true, reason: 'timeout' }
        },
      }),
    })
    assert.equal(transCalls, 5, 'must halt after 5 consecutive transient failures')
    assert.equal(res1.decideHaltReason, 'timeout')
    assert.equal(res1.processed, 0)

    // 2) Immediate halt on api_error status 401 / 403 / 404
    for (const status of [401, 403, 404]) {
      const dbAuth = createFullTestDb()
      for (let i = 0; i < 4; i++) {
        seedService(dbAuth, { id: `auth-${i}`, url: `https://au${i}.example.com/api`, hostname: `au${i}.example.com` })
      }
      let authCalls = 0
      const resAuth = await runJanitorTick({
        database: dbAuth,
        env: { JANITOR_MODE: 'tiered', JANITOR_BATCH_SIZE: '4', JANITOR_UNDO_DIR: tmpDir },
        concurrency: 1,
        decide: makeMockDecide({
          classifyCapabilities: async () => {
            authCalls++
            return { ok: false, skipped: true, reason: 'api_error', status }
          },
        }),
      })
      assert.equal(authCalls, 1, `must halt immediately on HTTP ${status}`)
      assert.equal(resAuth.decideHaltReason, 'api_error')
      assert.equal(resAuth.aborted, false)
      assert.equal(resAuth.processed, 0)
      assert.equal(
        dbAuth.prepare('SELECT value FROM sync_state WHERE key = ?').get(JANITOR_CURSOR_KEY),
        undefined,
        `janitor_cursor must not advance on HTTP ${status} halt`
      )
    }

    // 3) Deterministic 400 skips writes for that row without pinning cursor
    const db400 = createFullTestDb()
    seedService(db400, { id: 'bad-row', url: 'https://a.example.com/bad', hostname: 'a.example.com' })
    seedService(db400, { id: 'good-row', url: 'https://b.example.com/good', hostname: 'b.example.com' })
    const res400 = await runJanitorTick({
      database: db400,
      env: { JANITOR_MODE: 'tiered', JANITOR_BATCH_SIZE: '4', JANITOR_UNDO_DIR: tmpDir },
      concurrency: 1,
      decide: makeMockDecide({
        classifyCapabilities: async (ep) => {
          if (ep.id === 'bad-row') {
            return { ok: false, skipped: true, reason: 'api_error', status: 400 }
          }
          return { ok: true, capabilities: [{ slug: 'utilities', confidence: 0.95 }], confidence: 0.95 }
        },
      }),
    })
    assert.equal(res400.ok, true)
    assert.equal(res400.processed, 2, '400 poison row must not pin cursor')
    assert.equal(db400.prepare("SELECT COUNT(*) AS c FROM endpoint_capabilities WHERE service_id = 'bad-row'").get().c, 0)
    assert.equal(db400.prepare("SELECT capability_slug FROM endpoint_capabilities WHERE service_id = 'good-row'").get()?.capability_slug, 'utilities')
    const cur400 = JSON.parse(db400.prepare('SELECT value FROM sync_state WHERE key = ?').get(JANITOR_CURSOR_KEY).value)
    assert.equal(cur400.id, 'good-row')
  })

  it('skips all cursor/service/undo writes when externally evicted via signal while still flushing additive spend deltas', async () => {
    const database = createFullTestDb()
    seedService(database, { id: 'evict-0', url: 'https://e0.example.com/api', hostname: 'e0.example.com' })
    seedService(database, { id: 'evict-1', url: 'https://e1.example.com/api', hostname: 'e1.example.com' })

    const ac = new AbortController()
    const clock = () => Date.parse('2026-06-15T12:00:00Z')
    let callNum = 0

    const res = await runJanitorTick({
      database,
      env: {
        JANITOR_MODE: 'tiered',
        JANITOR_BATCH_SIZE: '4',
        JANITOR_UNDO_DIR: tmpDir,
        GEMINI_API_KEY: 'test-janitor-key',
      },
      concurrency: 1,
      signal: ac.signal,
      now: clock,
      decideOptions: {
        now: clock,
        fetchFn: async () => {
          callNum++
          if (callNum === 2) {
            ac.abort(new Error('stall-timeout'))
            throw new Error('aborted')
          }
          return new Response(JSON.stringify({
            candidates: [{
              finishReason: 'STOP',
              content: { parts: [{ text: JSON.stringify({ capabilities: [{ slug: 'utilities', confidence: 0.95 }] }) }] },
            }],
            usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 100 },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        },
      },
    })

    assert.equal(res.aborted, true)
    assert.equal(database.prepare('SELECT COUNT(*) AS c FROM endpoint_capabilities').get().c, 0, 'evicted tick must not commit capabilities')
    assert.equal(database.prepare('SELECT value FROM sync_state WHERE key = ?').get(JANITOR_CURSOR_KEY), undefined, 'evicted tick must not persist cursor')
    assert.equal(readdirSync(tmpDir).length, 0, 'evicted tick must not write undo logs')

    // Spend from the completed Gemini call MUST still be flushed in finally
    const ledger = getDailySpendLedger(database, { now: clock })
    assert.equal(ledger.ok, true)
    assert.equal(ledger.exists, true)
    assert.ok(ledger.ledger.spent_usd > 0, 'evicted tick must still flush additive spend deltas')
    assert.ok(ledger.ledger.calls >= 1)
  })

  it('caches raw fallback candidates per capability_slug per tick while filtering self, same-host, and existing edges', async () => {
    const database = createFullTestDb()
    // Seed 3 target rows sharing capability web-search
    seedService(database, { id: 'src-0', url: 'https://src0.example.com/a', hostname: 'src0.example.com' })
    seedService(database, { id: 'src-1', url: 'https://src1.example.com/a', hostname: 'src1.example.com' })
    seedService(database, { id: 'src-2', url: 'https://src2.example.com/a', hostname: 'src2.example.com' })
    // Seed partner rows (one on same host as src-0, one already linked from src-1)
    seedService(database, { id: 'cand-samehost', url: 'https://src0.example.com/other', hostname: 'src0.example.com', domain_verified: 1, reliability_score: 99 })
    seedService(database, { id: 'cand-existing', url: 'https://existing.example.com/a', hostname: 'existing.example.com', domain_verified: 1, reliability_score: 95 })
    seedService(database, { id: 'cand-good', url: 'https://good.example.com/a', hostname: 'good.example.com', domain_verified: 1, reliability_score: 90 })

    for (const id of ['src-0', 'src-1', 'src-2', 'cand-samehost', 'cand-existing', 'cand-good']) {
      database.prepare(
        "INSERT INTO endpoint_capabilities (service_id, capability_slug, confidence, source) VALUES (?, 'web-search', 0.95, 'janitor')"
      ).run(id)
    }
    database.prepare(
      "INSERT INTO fallback_edges (from_service_id, to_service_id, capability_slug, priority, source) VALUES ('src-1', 'cand-existing', 'web-search', 50, 'janitor')"
    ).run()

    let fallbackPoolQueryCount = 0
    const origPrepare = database.prepare.bind(database)
    database.prepare = (sql) => {
      const s = String(sql)
      if (s.includes('FROM endpoint_capabilities ec') && s.includes('JOIN services s')) {
        fallbackPoolQueryCount++
      }
      return origPrepare(sql)
    }

    const pairs = []
    const res = await runJanitorTick({
      database,
      env: { JANITOR_MODE: 'tiered', JANITOR_BATCH_SIZE: '10', JANITOR_UNDO_DIR: tmpDir },
      concurrency: 2,
      decide: makeMockDecide({
        classifyFallbackEquivalence: async (a, b) => {
          pairs.push([a.id, b.id])
          return { ok: true, equivalent: false, confidence: 0.2 }
        },
      }),
    })

    assert.equal(res.ok, true)
    assert.equal(fallbackPoolQueryCount, 1, 'raw fallback candidate query must execute once per capability_slug per tick')
    // src-0 must not pair with itself or cand-samehost
    assert.ok(!pairs.some(([a, b]) => a === 'src-0' && (b === 'src-0' || b === 'cand-samehost')))
    // src-1 must not pair with cand-existing (already has fallback edge)
    assert.ok(!pairs.some(([a, b]) => a === 'src-1' && b === 'cand-existing'))
    // src-0 and src-1 must both see cand-good
    assert.ok(pairs.some(([a, b]) => a === 'src-0' && b === 'cand-good'))
    assert.ok(pairs.some(([a, b]) => a === 'src-1' && b === 'cand-good'))
  })

  it('logs a single redacted, single-line, <= 240-char error warning on 404 halt without leaking raw or URL-encoded GEMINI_API_KEY', async () => {
    const database = createFullTestDb()
    for (let i = 0; i < 3; i++) {
      seedService(database, { id: `halt404-${i}`, url: `https://h404-${i}.example.com/api`, hostname: `h404-${i}.example.com` })
    }

    const secretKey = 'test-secret+key/val=99'
    const encodedKey = encodeURIComponent(secretKey)
    const rawError = `Model missing\nwith key ${secretKey} ${encodedKey} ${'x'.repeat(400)}`

    const origWarn = console.warn
    const warnings = []
    console.warn = (...args) => warnings.push(args.join(' '))
    try {
      let calls = 0
      const res = await runJanitorTick({
        database,
        env: {
          JANITOR_MODE: 'dry-run',
          JANITOR_BATCH_SIZE: '3',
          JANITOR_UNDO_DIR: tmpDir,
          GEMINI_API_KEY: secretKey,
        },
        concurrency: 1,
        decide: makeMockDecide({
          classifyCapabilities: async () => {
            calls++
            return {
              ok: false,
              skipped: true,
              reason: 'api_error',
              status: 404,
              error: rawError,
            }
          },
        }),
      })

      assert.equal(calls, 1)
      assert.equal(res.decideHaltReason, 'api_error')
      assert.equal(res.aborted, false)
      assert.equal(res.processed, 0)
      assert.equal(database.prepare('SELECT value FROM sync_state WHERE key = ?').get(JANITOR_CURSOR_KEY), undefined)

      assert.equal(warnings.length, 1, `expected exactly 1 halt warning, got ${warnings.length}`)
      const warning = warnings[0]
      assert.equal(warning.includes('\n'), false, 'halt warning must be single-line')
      assert.equal(warning.includes('\r'), false, 'halt warning must not contain CR')
      assert.ok(warning.includes('404'), 'halt warning must include HTTP status 404')
      assert.equal(warning.includes(secretKey), false, 'halt warning must not leak raw GEMINI_API_KEY')
      assert.equal(warning.includes(encodedKey), false, 'halt warning must not leak URL-encoded GEMINI_API_KEY')

      const errMatch = warning.match(/error=(.*)\)$/)
      assert.ok(errMatch, `expected error=<snippet>) in warning: ${warning}`)
      assert.ok(errMatch[1].length <= 240, `expected error snippet <= 240 chars, got ${errMatch[1].length}`)
      assert.ok(errMatch[1].endsWith('...'), 'oversized error snippet must be truncated with ellipsis')
    } finally {
      console.warn = origWarn
    }
  })

  it('logs 1 redacted warning with status=500 or status=none on consecutive-failure api_error halts and stays silent on budget_exhausted', async () => {
    const secretKey = 'test-consec+key/secret=42'
    const encodedKey = encodeURIComponent(secretKey)

    const cases = [
      { label: '500', status: 500, expectedStatus: 'status=500' },
      { label: 'network', status: undefined, expectedStatus: 'status=none' },
    ]

    for (const tc of cases) {
      const database = createFullTestDb()
      for (let i = 0; i < 6; i++) {
        seedService(database, { id: `cf-${tc.label}-${i}`, url: `https://cf-${tc.label}-${i}.example.com/api`, hostname: `cf-${tc.label}-${i}.example.com` })
      }

      const origWarn = console.warn
      const warnings = []
      console.warn = (...args) => warnings.push(args.join(' '))
      try {
        const res = await runJanitorTick({
          database,
          env: {
            JANITOR_MODE: 'dry-run',
            JANITOR_BATCH_SIZE: '6',
            JANITOR_UNDO_DIR: tmpDir,
            GEMINI_API_KEY: secretKey,
          },
          concurrency: 1,
          maxConsecutiveFailures: 3,
          decide: makeMockDecide({
            classifyCapabilities: async () => ({
              ok: false,
              skipped: true,
              reason: 'api_error',
              status: tc.status,
              error: `Upstream failure ${secretKey} ${encodedKey}`,
            }),
          }),
        })

        assert.equal(res.decideHaltReason, 'api_error')
        assert.equal(res.aborted, false)
        assert.equal(res.processed, 0)
        assert.equal(warnings.length, 1, `${tc.label}: expected 1 halt warning, got ${warnings.length}`)
        assert.ok(warnings[0].includes(tc.expectedStatus), `${tc.label}: expected ${tc.expectedStatus} in ${warnings[0]}`)
        assert.equal(warnings[0].includes(secretKey), false, `${tc.label}: must not leak raw key`)
        assert.equal(warnings[0].includes(encodedKey), false, `${tc.label}: must not leak encoded key`)
      } finally {
        console.warn = origWarn
      }
    }

    // HALT_DECIDE_REASON_SET (budget_exhausted) must NOT emit the halt warning
    const dbBudget = createFullTestDb()
    seedService(dbBudget, { id: 'bud-silent-0', url: 'https://bs0.example.com/api', hostname: 'bs0.example.com' })
    const origWarn = console.warn
    const budgetWarnings = []
    console.warn = (...args) => budgetWarnings.push(args.join(' '))
    try {
      const resBudget = await runJanitorTick({
        database: dbBudget,
        env: { JANITOR_MODE: 'dry-run', JANITOR_BATCH_SIZE: '4', JANITOR_UNDO_DIR: tmpDir, GEMINI_API_KEY: secretKey },
        concurrency: 1,
        decide: makeMockDecide({
          classifyCapabilities: async () => ({ ok: false, skipped: true, reason: 'budget_exhausted' }),
        }),
      })
      assert.equal(resBudget.decideHaltReason, 'budget_exhausted')
      assert.equal(budgetWarnings.length, 0, 'budget_exhausted halt must not emit halt warning')
    } finally {
      console.warn = origWarn
    }
  })

  it('halts cleanly under concurrency=4 with barrier-synchronized 404s: runs only initial wave (4 calls), emits 1 warning, aborted=false, processed=0', async () => {
    const database = createFullTestDb()
    for (let i = 0; i < 8; i++) {
      seedService(database, { id: `wave-${i}`, url: `https://w${i}.example.com/api`, hostname: `w${i}.example.com` })
    }

    let calls = 0
    let releaseBarrier
    const barrier = new Promise((resolve) => { releaseBarrier = resolve })

    const origWarn = console.warn
    const warnings = []
    console.warn = (...args) => warnings.push(args.join(' '))
    try {
      const summary = await runJanitorTick({
        database,
        env: {
          JANITOR_MODE: 'dry-run',
          JANITOR_BATCH_SIZE: '8',
          JANITOR_UNDO_DIR: tmpDir,
          GEMINI_API_KEY: 'test-barrier-key',
        },
        concurrency: 4,
        decide: makeMockDecide({
          classifyCapabilities: async () => {
            calls++
            if (calls === 4) releaseBarrier()
            await barrier
            return {
              ok: false,
              skipped: true,
              reason: 'api_error',
              status: 404,
              error: 'models/gemini-3.5-flash-lite is not found',
            }
          },
        }),
      })

      assert.equal(calls, 4, 'must not start any rows beyond the initial 4-worker wave')
      assert.equal(warnings.length, 1, `expected exactly 1 halt warning across 4 concurrent 404s, got ${warnings.length}`)
      assert.ok(warnings[0].includes('404'))
      assert.equal(summary.decideHaltReason, 'api_error')
      assert.equal(summary.aborted, false)
      assert.equal(summary.processed, 0)
      assert.equal(database.prepare('SELECT value FROM sync_state WHERE key = ?').get(JANITOR_CURSOR_KEY), undefined)
    } finally {
      console.warn = origWarn
    }
  })
})
