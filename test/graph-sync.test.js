import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'

import db, {
  ensureGraphTablesSchema,
  ensureRouterOutcomesSchema,
  purgeSoftDeleted,
} from '../src/db.js'
import { ensureQuarantineSchema } from '../src/services/visibility.js'
import { ensureSchedulerEvents } from '../src/services/scheduler-events.js'
import {
  LADYBUG_AVAILABLE,
  createGraphStore,
} from '../src/graph/ladybug.js'
import {
  normalizeCapabilitySlug,
  computeHostFanout,
  deriveFallbackEdges,
  computeAuthorityScores,
} from '../src/graph/rank.js'
import {
  syncGraphOnce,
  getPublicGraphStatus,
  startGraphSyncScheduler,
  stopGraphSyncScheduler,
  closeManagedGraphStore,
  readGraphSyncConfig,
} from '../src/graph/sync.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')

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

function makeTempDir(prefix = '402index-graph-sync-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

function createTestSqliteDb() {
  const testDb = new Database(':memory:')
  testDb.pragma('foreign_keys = ON')
  testDb.exec(`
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
      provider TEXT,
      source TEXT NOT NULL DEFAULT 'bazaar',
      featured INTEGER DEFAULT 0,
      registered_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      health_status TEXT DEFAULT 'unknown',
      is_template INTEGER DEFAULT 0,
      is_demo INTEGER DEFAULT 0,
      verified INTEGER DEFAULT 0,
      domain_verified INTEGER DEFAULT 0,
      status TEXT DEFAULT 'active',
      provider_deleted INTEGER DEFAULT 0,
      deleted_at TEXT,
      hostname TEXT
    );
    CREATE TABLE health_checks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      service_id TEXT NOT NULL REFERENCES services(id),
      checked_at TEXT NOT NULL DEFAULT (datetime('now')),
      status TEXT NOT NULL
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
  `)
  ensureQuarantineSchema(testDb)
  ensureSchedulerEvents(testDb)
  ensureRouterOutcomesSchema(testDb)
  ensureGraphTablesSchema(testDb)
  return testDb
}

function insertService(database, overrides = {}) {
  const id = overrides.id || `svc-${Math.random().toString(36).slice(2, 10)}`
  const url = overrides.url || `https://${id}.example.com/v1/api`
  let hostname = overrides.hostname
  if (hostname === undefined) {
    try {
      hostname = new URL(url).hostname.toLowerCase()
    } catch {
      hostname = null
    }
  }
  database.prepare(`
    INSERT INTO services (
      id, name, description, url, protocol, price_sats, price_usd,
      payment_asset, payment_network, category, provider, source,
      featured, updated_at, health_status, is_template, is_demo,
      verified, domain_verified, status, provider_deleted, deleted_at, hostname
    ) VALUES (
      @id, @name, @description, @url, @protocol, @price_sats, @price_usd,
      @payment_asset, @payment_network, @category, @provider, @source,
      @featured, @updated_at, @health_status, @is_template, @is_demo,
      @verified, @domain_verified, @status, @provider_deleted, @deleted_at, @hostname
    )
  `).run({
    id,
    name: overrides.name ?? `Service ${id}`,
    description: overrides.description ?? null,
    url,
    protocol: overrides.protocol ?? 'L402',
    price_sats: overrides.price_sats ?? null,
    price_usd: overrides.price_usd ?? null,
    payment_asset: overrides.payment_asset ?? null,
    payment_network: overrides.payment_network ?? null,
    category: overrides.category ?? null,
    provider: overrides.provider ?? null,
    source: overrides.source ?? 'bazaar',
    featured: overrides.featured ?? 0,
    updated_at: overrides.updated_at ?? '2026-12-01 00:00:00',
    health_status: overrides.health_status ?? 'healthy',
    is_template: overrides.is_template ?? 0,
    is_demo: overrides.is_demo ?? 0,
    verified: overrides.verified ?? 0,
    domain_verified: overrides.domain_verified ?? 0,
    status: overrides.status !== undefined ? overrides.status : 'active',
    provider_deleted: overrides.provider_deleted !== undefined ? overrides.provider_deleted : 0,
    deleted_at: overrides.deleted_at ?? null,
    hostname,
  })
  return id
}

describe('SQLite graph tables schema, zero triggers, and FK-free deletion (#457)', () => {
  it('ensureGraphTablesSchema creates all 3 tables + 2 indexes idempotently with zero triggers', () => {
    const testDb = createTestSqliteDb()
    try {
      // Idempotent second call
      ensureGraphTablesSchema(testDb)

      const tables = testDb.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('endpoint_capabilities', 'fallback_edges', 'graph_endpoint_scores') ORDER BY name"
      ).pluck().all()
      assert.deepEqual(tables, ['endpoint_capabilities', 'fallback_edges', 'graph_endpoint_scores'])

      const indexes = testDb.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_endpoint_capabilities_slug', 'idx_fallback_edges_from_cap') ORDER BY name"
      ).pluck().all()
      assert.deepEqual(indexes, ['idx_endpoint_capabilities_slug', 'idx_fallback_edges_from_cap'])

      const triggerCount = testDb.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'trigger'").get().c
      assert.equal(triggerCount, 0, 'Must create zero SQLite triggers')

      // Verify main app db also ran ensureGraphTablesSchema at init and has zero triggers
      const mainTables = db.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('endpoint_capabilities', 'fallback_edges', 'graph_endpoint_scores') ORDER BY name"
      ).pluck().all()
      assert.deepEqual(mainTables, ['endpoint_capabilities', 'fallback_edges', 'graph_endpoint_scores'])
      const mainTriggers = db.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'trigger'").get().c
      assert.equal(mainTriggers, 0)
    } finally {
      testDb.close()
    }
  })

  it('hard-deleting a services row succeeds under PRAGMA foreign_keys = ON even with graph table rows', () => {
    const testDb = createTestSqliteDb()
    try {
      assert.equal(testDb.pragma('foreign_keys', { simple: true }), 1)

      insertService(testDb, {
        id: 'doomed-1',
        provider_deleted: 1,
        deleted_at: '2020-01-01 00:00:00',
      })
      insertService(testDb, { id: 'fallback-target' })

      testDb.prepare(
        'INSERT INTO endpoint_capabilities (service_id, capability_slug, confidence, source) VALUES (?, ?, ?, ?)'
      ).run('doomed-1', 'ai-chat', 1.0, 'category')
      testDb.prepare(
        'INSERT INTO fallback_edges (from_service_id, to_service_id, capability_slug, priority, source) VALUES (?, ?, ?, ?, ?)'
      ).run('doomed-1', 'fallback-target', 'ai-chat', 50, 'manual')
      testDb.prepare(
        'INSERT INTO graph_endpoint_scores (service_id, authority_score, host_fanout_score, is_template_cluster) VALUES (?, ?, ?, ?)'
      ).run('doomed-1', 0.75, 0.1, 0)

      // purgeSoftDeleted hard-deletes services without touching graph tables — must NOT throw SQLITE_CONSTRAINT_FOREIGNKEY
      const purged = purgeSoftDeleted(testDb, 30)
      assert.equal(purged, 1)
      assert.equal(testDb.prepare('SELECT COUNT(*) AS c FROM services WHERE id = ?').get('doomed-1').c, 0)

      // Direct admin-style DELETE FROM services also succeeds
      testDb.prepare(
        'INSERT INTO graph_endpoint_scores (service_id, authority_score, host_fanout_score, is_template_cluster) VALUES (?, ?, ?, ?)'
      ).run('fallback-target', 0.8, 0.1, 0)
      testDb.prepare('DELETE FROM services WHERE id = ?').run('fallback-target')
      assert.equal(testDb.prepare('SELECT COUNT(*) AS c FROM services WHERE id = ?').get('fallback-target').c, 0)
    } finally {
      testDb.close()
    }
  })
})

describe('src/graph/rank.js pure deterministic scoring', () => {
  it('normalizeCapabilitySlug handles null, uncategorized, slashes, punctuation, and 64-char cap', () => {
    assert.equal(normalizeCapabilitySlug(null), null)
    assert.equal(normalizeCapabilitySlug(undefined), null)
    assert.equal(normalizeCapabilitySlug(42), null)
    assert.equal(normalizeCapabilitySlug(''), null)
    assert.equal(normalizeCapabilitySlug('   \t\n '), null)
    assert.equal(normalizeCapabilitySlug('uncategorized'), null)
    assert.equal(normalizeCapabilitySlug('  Uncategorized  '), null)
    assert.equal(normalizeCapabilitySlug('///---!!!***'), null)
    assert.equal(normalizeCapabilitySlug('ai/image-generation'), 'ai-image-generation')
    assert.equal(normalizeCapabilitySlug('Crypto / DeFi_Swap!!'), 'crypto-defi-swap')

    const longCat = 'a'.repeat(63) + '-extra-segment-that-exceeds-sixty-four-chars'
    const slug = normalizeCapabilitySlug(longCat)
    assert.ok(slug.length <= 64, `Expected length <= 64, got ${slug.length}`)
    assert.equal(slug.endsWith('-'), false, 'Trimmed slug must not end with a hyphen')
    assert.equal(slug, 'a'.repeat(63))
  })

  it('computeHostFanout isolates null hostnames, protects verified gateways, and flags template/quarantined hosts', () => {
    const endpoints = [
      // Null/empty hostname endpoints — must NOT be grouped into a shared host entry
      { id: 'null-1', url: 'not-a-url', hostname: null, is_template: 0, is_demo: 0, domain_verified: 0 },
      { id: 'null-2', url: '', hostname: '', is_template: 0, is_demo: 0, domain_verified: 0 },
      // Legitimate domain_verified multi-endpoint gateway (50 endpoints, 0 templates)
      ...Array.from({ length: 50 }, (_, i) => ({
        id: `gw-${i}`,
        url: `https://gateway.verified.example/v1/tool-${i}`,
        hostname: 'gateway.verified.example',
        is_template: 0,
        is_demo: 0,
        domain_verified: 1,
      })),
      // Template cluster host (5 templates out of 5 endpoints -> template_ratio = 1.0)
      ...Array.from({ length: 5 }, (_, i) => ({
        id: `tpl-${i}`,
        url: `https://spam.templates.example/api/${i}`,
        hostname: 'spam.templates.example',
        is_template: 1,
        is_demo: 0,
        domain_verified: 0,
      })),
      // Quarantined host
      {
        id: 'quar-1',
        url: 'https://bad.quarantined.example/v1/data',
        hostname: 'bad.quarantined.example',
        is_template: 0,
        is_demo: 0,
        domain_verified: 0,
      },
    ]

    const hostMap = computeHostFanout(endpoints, new Set(['bad.quarantined.example']))
    assert.equal(hostMap.has(''), false)
    assert.equal(hostMap.has(null), false)
    assert.equal(hostMap.size, 3)

    const gw = hostMap.get('gateway.verified.example')
    assert.equal(gw.endpoint_count, 50)
    assert.equal(gw.template_ratio, 0)
    assert.ok(gw.host_fanout_score <= 0.35, `Expected verified gateway score <= 0.35, got ${gw.host_fanout_score}`)
    assert.equal(gw.is_template_cluster, false)

    const tpl = hostMap.get('spam.templates.example')
    assert.equal(tpl.template_ratio, 1)
    assert.ok(tpl.host_fanout_score >= 0.70, `Expected template host score >= 0.70, got ${tpl.host_fanout_score}`)
    assert.equal(tpl.is_template_cluster, true)

    const quar = hostMap.get('bad.quarantined.example')
    assert.equal(quar.quarantined, true)
    assert.ok(quar.host_fanout_score >= 0.85, `Expected quarantined host score >= 0.85, got ${quar.host_fanout_score}`)
    assert.equal(quar.is_template_cluster, true)
  })

  it('computeAuthorityScores enforces strict ordering, anti-self-endorsement, anti-Sybil, and deterministic [0,1] bounds', () => {
    const endpoints = [
      { id: 'ep-proven', url: 'https://proven.example/v1', hostname: 'proven.example', protocol: 'L402', health_status: 'healthy', domain_verified: 0, featured: 0, is_template: 0, is_demo: 0, provider: 'ProvA' },
      { id: 'ep-unverified', url: 'https://unverified.example/v1', hostname: 'unverified.example', protocol: 'L402', health_status: 'healthy', domain_verified: 0, featured: 0, is_template: 0, is_demo: 0, provider: 'ProvB' },
      { id: 'ep-failing-noloss', url: 'https://fail1.example/v1', hostname: 'fail1.example', protocol: 'L402', health_status: 'healthy', domain_verified: 0, featured: 0, is_template: 0, is_demo: 0, provider: 'ProvC' },
      { id: 'ep-failing-loss', url: 'https://fail2.example/v1', hostname: 'fail2.example', protocol: 'L402', health_status: 'healthy', domain_verified: 0, featured: 0, is_template: 0, is_demo: 0, provider: 'ProvD' },
      { id: 'ep-template', url: 'https://tpl.example/v1', hostname: 'tpl.example', protocol: 'x402', health_status: 'healthy', domain_verified: 0, featured: 0, is_template: 1, is_demo: 0, provider: 'TplProv' },
      { id: 'ep-quarantined', url: 'https://quar.example/v1', hostname: 'quar.example', protocol: 'x402', health_status: 'healthy', domain_verified: 0, featured: 0, is_template: 0, is_demo: 0, provider: 'QuarProv' },
      // Dual-protocol same-host pair (anti-self-endorsement)
      { id: 'ep-dual-l402', url: 'https://dual.example/v1', hostname: 'dual.example', protocol: 'L402', health_status: 'healthy', domain_verified: 0, featured: 0, is_template: 0, is_demo: 0, provider: 'DualProv' },
      { id: 'ep-dual-x402', url: 'https://dual.example/v1', hostname: 'dual.example', protocol: 'x402', health_status: 'healthy', domain_verified: 0, featured: 0, is_template: 0, is_demo: 0, provider: 'DualProv' },
      // Sybil target (endorsed only by template cluster) vs cleanly endorsed target
      { id: 'ep-sybil-target', url: 'https://sybil.example/v1', hostname: 'sybil.example', protocol: 'L402', health_status: 'healthy', domain_verified: 0, featured: 0, is_template: 0, is_demo: 0, provider: 'SybilTarget' },
      { id: 'ep-endorsed-target', url: 'https://endorsed.example/v1', hostname: 'endorsed.example', protocol: 'L402', health_status: 'healthy', domain_verified: 0, featured: 0, is_template: 0, is_demo: 0, provider: 'EndorsedTarget' },
    ]

    const hostMap = computeHostFanout(endpoints, new Set(['quar.example']))
    const outcomes = new Map([
      ['ep-proven', { delivered: 8, failed: 0, loss_sats: 0 }],
      ['ep-failing-noloss', { delivered: 0, failed: 4, loss_sats: 0 }],
      ['ep-failing-loss', { delivered: 0, failed: 4, loss_sats: 500 }],
    ])
    const fallbackEdges = [
      // Same-host exact-URL edge — MUST NOT inflate ep-dual-x402 above ep-unverified
      { from_service_id: 'ep-dual-l402', to_service_id: 'ep-dual-x402', capability_slug: 'data', priority: 10, source: 'exact_url' },
      // Template cluster trying to Sybil-endorse ep-sybil-target — MUST be ignored
      { from_service_id: 'ep-template', to_service_id: 'ep-sybil-target', capability_slug: 'data', priority: 100, source: 'derived' },
      // Legitimate cross-host, cross-provider endorsement
      { from_service_id: 'ep-proven', to_service_id: 'ep-endorsed-target', capability_slug: 'data', priority: 100, source: 'derived' },
    ]

    const scoresA = computeAuthorityScores(endpoints, outcomes, hostMap, fallbackEdges)
    const scoresB = computeAuthorityScores([...endpoints].reverse(), outcomes, hostMap, fallbackEdges)

    // Determinism across input order + finite [0, 1] bounds
    for (const [id, entry] of scoresA.entries()) {
      assert.ok(Number.isFinite(entry.authority_score), `Non-finite authority_score for ${id}`)
      assert.ok(entry.authority_score >= 0 && entry.authority_score <= 1, `Out-of-range authority_score for ${id}: ${entry.authority_score}`)
      assert.ok(Number.isFinite(entry.host_fanout_score))
      assert.ok(entry.host_fanout_score >= 0 && entry.host_fanout_score <= 1)
      assert.deepEqual(entry, scoresB.get(id), `Non-deterministic score for ${id}`)
    }

    const sProven = scoresA.get('ep-proven').authority_score
    const sUnverified = scoresA.get('ep-unverified').authority_score
    const sFailNoLoss = scoresA.get('ep-failing-noloss').authority_score
    const sFailLoss = scoresA.get('ep-failing-loss').authority_score
    const sTemplate = scoresA.get('ep-template').authority_score
    const sQuarantined = scoresA.get('ep-quarantined').authority_score

    assert.ok(sProven > sUnverified, `Expected proven (${sProven}) > unverified (${sUnverified})`)
    assert.ok(sUnverified > sFailNoLoss, `Expected unverified (${sUnverified}) > failing-no-loss (${sFailNoLoss})`)
    assert.ok(sFailNoLoss > sFailLoss, `Expected failing-no-loss (${sFailNoLoss}) > failing-with-loss (${sFailLoss})`)
    assert.ok(sFailLoss > sTemplate, `Expected failing-with-loss (${sFailLoss}) > template (${sTemplate})`)
    assert.ok(sTemplate > sQuarantined, `Expected template (${sTemplate}) > quarantined (${sQuarantined})`)
    assert.ok(sTemplate <= 0.12, `Expected template ceiling <= 0.12, got ${sTemplate}`)
    assert.ok(sQuarantined <= 0.05, `Expected quarantined ceiling <= 0.05, got ${sQuarantined}`)

    // Anti-self-endorsement & anti-Sybil
    assert.equal(scoresA.get('ep-dual-x402').authority_score, sUnverified, 'Same-host dual-protocol edge must not self-endorse')
    assert.equal(scoresA.get('ep-sybil-target').authority_score, sUnverified, 'Template-cluster endorsement must be ignored')
    assert.ok(
      scoresA.get('ep-endorsed-target').authority_score > sUnverified,
      'Legitimate cross-host/cross-provider endorsement must boost target'
    )
  })

  it('deriveFallbackEdges caps same-capability targets at <= 5, enforces cross-host & no self-loops, and adds exact_url siblings', () => {
    const endpoints = [
      { id: 'p-1', url: 'https://primary.example/v1/chat', hostname: 'primary.example', protocol: 'L402', health_status: 'healthy', status: 'active', is_template: 0, is_demo: 0, featured: 0, source: 'satring' },
      { id: 'p-1-x402', url: 'https://primary.example/v1/chat/', hostname: 'primary.example', protocol: 'x402', health_status: 'healthy', status: 'active', is_template: 0, is_demo: 0, featured: 0, source: 'bazaar' },
      ...Array.from({ length: 8 }, (_, i) => ({
        id: `cand-${i}`,
        url: `https://host-${i}.example/v1/chat`,
        hostname: `host-${i}.example`,
        protocol: i % 3 === 0 ? 'L402' : (i % 3 === 1 ? 'x402' : 'MPP'),
        health_status: 'healthy',
        status: 'active',
        is_template: 0,
        is_demo: 0,
        featured: i === 7 ? 1 : 0,
        source: 'bazaar',
      })),
      { id: 'cand-down', url: 'https://down.example/v1/chat', hostname: 'down.example', protocol: 'L402', health_status: 'down', status: 'active', is_template: 0, is_demo: 0 },
      { id: 'cand-quar', url: 'https://quar.example/v1/chat', hostname: 'quar.example', protocol: 'L402', health_status: 'healthy', status: 'active', is_template: 0, is_demo: 0 },
    ]
    const caps = new Map(endpoints.map((ep) => [ep.id, ['ai-chat']]))
    const scores = new Map(endpoints.map((ep, idx) => [ep.id, { authority_score: 0.5 + idx * 0.01, is_template_cluster: false }]))
    const edges = deriveFallbackEdges(endpoints, caps, scores, new Set(['quar.example']), { maxPerEndpoint: 5 })

    // No self-loops
    assert.ok(edges.every((e) => e.from_service_id !== e.to_service_id))
    // No quarantined or down targets
    assert.ok(edges.every((e) => e.to_service_id !== 'cand-quar' && e.to_service_id !== 'cand-down'))

    // Exact-URL sibling exists with priority 10
    const exactEdge = edges.find((e) => e.from_service_id === 'p-1' && e.to_service_id === 'p-1-x402' && e.source === 'exact_url')
    assert.ok(exactEdge, 'Expected exact_url sibling edge')
    assert.equal(exactEdge.priority, 10)

    // Derived edges for p-1 capped at 5 and all distinct hosts != primary.example
    const derivedForP1 = edges.filter((e) => e.from_service_id === 'p-1' && e.source === 'derived')
    assert.equal(derivedForP1.length, 5)
    const targetHosts = new Set(derivedForP1.map((e) => endpoints.find((ep) => ep.id === e.to_service_id).hostname))
    assert.equal(targetHosts.size, 5)
    assert.equal(targetHosts.has('primary.example'), false)
  })
})

describe('sync.js config, degraded mode, O(1) telemetry, and import safety', () => {
  it('readGraphSyncConfig parses and clamps GRAPH_SYNC_* env vars strictly', () => {
    const def = readGraphSyncConfig({})
    assert.equal(def.chunkSize, 5000)
    assert.equal(def.initialDelayMs, 45000)
    assert.equal(def.intervalMs, 300000)

    const clampedLow = readGraphSyncConfig({
      GRAPH_SYNC_CHUNK_SIZE: '5',
      GRAPH_SYNC_INITIAL_DELAY_MS: '-1',
      GRAPH_SYNC_INTERVAL_MS: '0',
    })
    assert.equal(clampedLow.chunkSize, 100)
    assert.equal(clampedLow.initialDelayMs, 45000)
    assert.equal(clampedLow.intervalMs, 300000)

    const clampedHigh = readGraphSyncConfig({
      GRAPH_SYNC_CHUNK_SIZE: '999999',
      GRAPH_SYNC_INITIAL_DELAY_MS: '2147483647',
      GRAPH_SYNC_INTERVAL_MS: '9999999999',
    })
    assert.equal(clampedHigh.chunkSize, 50000)
    assert.equal(clampedHigh.initialDelayMs, 45000)
    assert.equal(clampedHigh.intervalMs, 300000)
  })

  it('returns clean skipped status when GRAPH_ENABLED=false or DISABLE_LADYBUG=1 without touching disk', async () => {
    const dir = makeTempDir('402index-graph-disabled-')
    const sentinel = join(dir, 'never-created', 'graph.lbug')
    const testDb = createTestSqliteDb()
    try {
      const resDisabled = await syncGraphOnce({
        database: testDb,
        env: { GRAPH_ENABLED: 'false', GRAPH_DB_PATH: sentinel },
      })
      assert.equal(resDisabled.ok, true)
      assert.equal(resDisabled.skipped, true)
      assert.equal(existsSync(dirname(sentinel)), false)

      const resNoLbug = await syncGraphOnce({
        database: testDb,
        env: { DISABLE_LADYBUG: '1', GRAPH_DB_PATH: sentinel },
      })
      assert.equal(resNoLbug.ok, true)
      assert.equal(resNoLbug.skipped, true)
      assert.equal(existsSync(dirname(sentinel)), false)

      const sched = startGraphSyncScheduler({
        database: testDb,
        env: { GRAPH_ENABLED: 'false', GRAPH_DB_PATH: sentinel },
      })
      assert.equal(sched.started, false)
      stopGraphSyncScheduler()
    } finally {
      testDb.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('getPublicGraphStatus is synchronous, O(1), and returns all 12 expected keys', () => {
    const status = getPublicGraphStatus()
    assert.deepEqual(Object.keys(status).sort(), [
      'available',
      'capabilities',
      'enabled',
      'endpoints',
      'fallback_edges',
      'hosts',
      'last_error',
      'last_sync_at',
      'last_sync_duration_ms',
      'outcomes',
      'ready',
      'syncing',
    ])
    assert.equal(typeof status.available, 'boolean')
    assert.equal(typeof status.enabled, 'boolean')
    assert.equal(typeof status.ready, 'boolean')
    assert.equal(typeof status.syncing, 'boolean')
  })

  it('importing src/graph/sync.js does not open LadybugDB, touch disk, or register signal handlers', () => {
    const src = readFileSync(join(ROOT, 'src/graph/sync.js'), 'utf8')
    assert.doesNotMatch(src, /process\.on\(\s*['"]SIG(TERM|INT)['"]/, 'sync.js must not register SIGTERM/SIGINT handlers')
    assert.doesNotMatch(src, /\bSELECT\s+\*\s+FROM\s+(?:services|router_outcomes)\b/i, 'sync.js must not use SELECT *')
    assert.doesNotMatch(src, /\b(?:service_embeddings|vec_service_embeddings|input_schema|output_schema|probe_body)\b/, 'sync.js must not reference embeddings or schemas')

    const dir = makeTempDir('402index-sync-import-')
    const graphFile = join(dir, 'should-not-exist', 'graph.lbug')
    try {
      const out = execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
            import { getPublicGraphStatus } from './src/graph/sync.js';
            const s = getPublicGraphStatus();
            console.log(JSON.stringify({ ready: s.ready, syncing: s.syncing }));
          `,
        ],
        {
          cwd: ROOT,
          env: { ...process.env, DB_PATH: ':memory:', GRAPH_DB_PATH: graphFile },
          encoding: 'utf8',
        }
      )
      const parsed = JSON.parse(out.trim().split('\n').pop())
      assert.equal(parsed.ready, false)
      assert.equal(parsed.syncing, false)
      assert.equal(existsSync(dirname(graphFile)), false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('syncGraphOnce exercises chunked scoring, watermark gating, score pruning, and sanitized last_error via injected mock store', async () => {
    const testDb = createTestSqliteDb()
    const recordedOps = []
    let failOnWrite = false
    const mockState = { endpoints: new Map(), capabilities: new Set(), hosts: new Set(), outcomes: new Set(), fallbacks: [] }

    const mockStore = {
      closed: false,
      async query(cypher) {
        if (cypher.includes('count(e)')) return [{ cnt: mockState.endpoints.size }]
        if (cypher.includes('count(c)')) return [{ cnt: mockState.capabilities.size }]
        if (cypher.includes('count(h)')) return [{ cnt: mockState.hosts.size }]
        if (cypher.includes('count(o)')) return [{ cnt: mockState.outcomes.size }]
        if (cypher.includes('count(r)')) return [{ cnt: mockState.fallbacks.length }]
        if (cypher.includes('RETURN e.id AS id')) {
          return [...mockState.endpoints.values()]
        }
        if (cypher.includes('RETURN fb.id AS to_id')) {
          return mockState.fallbacks
        }
        return []
      },
      async withWriteBarrier(fn) {
        if (failOnWrite) {
          throw new Error('Disk failure at /data/graph.lbug with Authorization: Bearer secret-token-123\n    at internalFn (/app/src/graph.js:10:5)')
        }
        const tx = {
          async exec(cypher, params) {
            recordedOps.push({ cypher, params })
            if (cypher.startsWith('MERGE (e:Endpoint')) {
              mockState.endpoints.set(params.id, {
                id: params.id,
                authority_score: params.authority_score,
                host_fanout_score: params.host_fanout_score,
                supply_tier: params.supply_tier,
              })
            } else if (cypher.includes('DETACH DELETE e')) {
              mockState.endpoints.delete(params.id)
            } else if (cypher.startsWith('MERGE (c:Capability')) {
              mockState.capabilities.add(params.slug)
            } else if (cypher.startsWith('MERGE (h:Host')) {
              mockState.hosts.add(params.hostname)
            } else if (cypher.startsWith('MERGE (o:Outcome')) {
              mockState.outcomes.add(params.id)
            } else if (cypher.includes('CREATE (fb)-[:FALLBACK_FOR')) {
              mockState.fallbacks.push({
                to_id: params.fbId,
                from_id: params.primaryId,
                cap: params.cap,
                prio: params.prio,
                src: params.src,
              })
            }
          },
          async query(cypher, params) {
            return mockStore.query(cypher, params)
          },
        }
        return fn(tx)
      },
    }

    try {
      insertService(testDb, { id: 'm-1', url: 'https://m1.example/v1', protocol: 'both', category: 'ai/chat', updated_at: '2026-12-01 10:00:00' })
      insertService(testDb, { id: 'm-2', url: 'https://m2.example/v1', protocol: 'x402', category: 'ai/chat', updated_at: '2026-12-01 10:00:00' })
      insertService(testDb, { id: 'm-ret', url: 'https://ret.example/v1', status: 'retired' })

      // Failure path: watermarks must NOT be persisted, and last_error must be sanitized
      failOnWrite = true
      const failed = await syncGraphOnce({ database: testDb, graphStore: mockStore, forceFull: true, env: {} })
      assert.equal(failed.ok, false)
      assert.equal(testDb.prepare("SELECT value FROM sync_state WHERE key = 'graph_last_full_sync_at'").get(), undefined)
      const errStatus = getPublicGraphStatus({})
      assert.ok(errStatus.last_error.includes('[REDACTED]'))
      assert.ok(errStatus.last_error.includes('[path]'))
      assert.equal(errStatus.last_error.includes('secret-token-123'), false)
      assert.equal(errStatus.last_error.includes('\n'), false)

      // Success path: writes scores, watermarks, 2 ACCEPTS edges for protocol='both', and updates O(1) telemetry
      failOnWrite = false
      const ok = await syncGraphOnce({ database: testDb, graphStore: mockStore, forceFull: true, env: {} })
      assert.equal(ok.ok, true)
      assert.equal(ok.endpoints, 2)
      assert.equal(ok.scores_written, 2)

      const acceptsForM1 = recordedOps
        .filter((op) => op.cypher.includes('CREATE (e)-[:ACCEPTS') && op.params?.eid === 'm-1')
        .map((op) => op.params.rname)
        .sort()
      assert.deepEqual(acceptsForM1, ['L402', 'x402'])

      assert.ok(testDb.prepare("SELECT value FROM sync_state WHERE key = 'graph_last_full_sync_at'").get())
      const liveStatus = getPublicGraphStatus({})
      assert.equal(liveStatus.ready, true)
      assert.equal(liveStatus.syncing, false)
      assert.equal(liveStatus.last_error, null)
      assert.equal(liveStatus.endpoints, 2)

      // Second no-op sync skips unchanged graph_endpoint_scores writes
      const noop = await syncGraphOnce({ database: testDb, graphStore: mockStore, env: {} })
      assert.equal(noop.ok, true)
      assert.equal(noop.scores_written, 0)

      // Retiring m-2 prunes its graph_endpoint_scores row
      testDb.prepare("UPDATE services SET status = 'retired' WHERE id = 'm-2'").run()
      const pruned = await syncGraphOnce({ database: testDb, graphStore: mockStore, env: {} })
      assert.equal(pruned.ok, true)
      assert.equal(pruned.scores_pruned, 1)
      assert.equal(testDb.prepare("SELECT COUNT(*) AS c FROM graph_endpoint_scores WHERE service_id = 'm-2'").get().c, 0)
    } finally {
      testDb.close()
    }
  })
})

describe('LadybugDB integration: full projection, incremental sync, rebuild from SQLite (#457)', () => {
  const tempDirs = []
  after(async () => {
    stopGraphSyncScheduler()
    await closeManagedGraphStore()
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('projects eligible services, protocol=both, quarantined hosts, explicit+derived fallbacks, nullable fields, and outcomes', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const testDb = createTestSqliteDb()
    const store = createGraphStore({ dbPath: ':memory:', bufferPoolMb: 32 })
    try {
      await store.applySchema()

      // Active, pending, NULL status, and ineligible (retired, rejected, provider_deleted)
      insertService(testDb, {
        id: 'svc-both',
        name: 'Dual Protocol API',
        description: 'Accepts both rails',
        url: 'https://dual.api.example/v1/price',
        protocol: 'both',
        price_usd: 0.01,
        price_sats: 15,
        payment_asset: 'BTC',
        payment_network: 'Lightning',
        category: 'finance/pricing',
        provider: 'DualCorp',
        health_status: 'healthy',
        domain_verified: 1,
        updated_at: '2026-12-01 10:00:00',
      })
      insertService(testDb, {
        id: 'svc-x402',
        name: 'Backup Price API',
        description: null,
        url: 'https://backup.api.example/v1/price',
        protocol: 'x402',
        price_usd: 0.02,
        price_sats: null,
        payment_asset: 'USDC',
        payment_network: 'Base',
        category: 'finance/pricing',
        provider: 'BackupCorp',
        health_status: 'healthy',
        status: null, // NULL status is eligible
        updated_at: '2026-12-01 10:00:00',
      })
      insertService(testDb, {
        id: 'svc-pending',
        name: 'Pending MPP API',
        url: 'https://pending.api.example/v1/chat',
        protocol: 'MPP',
        category: 'uncategorized',
        provider: null,
        status: 'pending',
        health_status: 'unknown',
        updated_at: '2026-12-01 10:00:00',
      })
      insertService(testDb, {
        id: 'svc-quar',
        name: 'Quarantined API',
        url: 'https://quar.api.example/v1/price',
        protocol: 'L402',
        category: 'finance/pricing',
        health_status: 'healthy',
        updated_at: '2026-12-01 10:00:00',
      })
      testDb.prepare("INSERT INTO quarantined_hosts (hostname, state) VALUES ('quar.api.example', 'quarantined')").run()

      // Ineligible rows
      insertService(testDb, { id: 'svc-retired', status: 'retired', url: 'https://ret.example/1' })
      insertService(testDb, { id: 'svc-rejected', status: 'rejected', url: 'https://rej.example/1' })
      insertService(testDb, { id: 'svc-deleted', provider_deleted: 1, url: 'https://del.example/1' })

      // Explicit fallback edge: svc-both (primary) -> svc-x402 (fallback)
      testDb.prepare(
        'INSERT INTO fallback_edges (from_service_id, to_service_id, capability_slug, priority, source) VALUES (?, ?, ?, ?, ?)'
      ).run('svc-both', 'svc-x402', 'finance-pricing', 5, 'manual')

      // Outcomes: one linked to eligible endpoint, one with null service_id, one with unknown service_id
      testDb.prepare(`
        INSERT INTO router_outcomes (id, resolution_seq, service_id, rail, network, route, delivered, latency_ms, settled_sats, charged_usd, loss_sats, failure_reason, resolved_at)
        VALUES
          (1, 10, 'svc-both', 'L402', 'Lightning', 'direct', 1, 80, 15, 0.01, 0, NULL, '2026-12-01T10:01:00Z'),
          (2, 11, NULL, 'x402', 'Base', 'direct', 0, NULL, NULL, NULL, 0, 'timeout', '2026-12-01T10:02:00Z'),
          (3, 12, 'nonexistent-svc', 'L402', 'Lightning', 'direct', 1, 90, 10, 0.01, 0, NULL, '2026-12-01T10:03:00Z')
      `).run()

      const res = await syncGraphOnce({ database: testDb, graphStore: store, forceFull: true })
      assert.equal(res.ok, true)
      assert.equal(res.endpoints, 4)
      assert.equal(res.outcomes, 3)

      // protocol='both' projects 2 ACCEPTS edges (L402 and x402)
      const rails = await store.query(
        'MATCH (e:Endpoint {id: $id})-[:ACCEPTS]->(r:Rail) RETURN r.name AS name ORDER BY r.name',
        { id: 'svc-both' }
      )
      assert.deepEqual(rails.map((r) => r.name), ['L402', 'x402'])

      // Quarantined host projected with quarantined = true and supply_tier = 'quarantined'
      const quarRows = await store.query(
        'MATCH (e:Endpoint {id: $id})-[:HOSTED_ON]->(h:Host) RETURN e.supply_tier AS tier, h.quarantined AS q',
        { id: 'svc-quar' }
      )
      assert.deepEqual(quarRows, [{ tier: 'quarantined', q: true }])

      // FALLBACK_FOR direction matches test/graph-store.test.js: (fallback)-[:FALLBACK_FOR]->(primary)
      const fbRows = await store.query(
        'MATCH (fb:Endpoint)-[r:FALLBACK_FOR]->(primary:Endpoint {id: $id}) RETURN fb.id AS fb, r.capability AS cap, r.priority AS prio, r.source AS src',
        { id: 'svc-both' }
      )
      assert.ok(fbRows.some((r) => r.fb === 'svc-x402' && r.cap === 'finance-pricing' && r.prio === 5 && r.src === 'manual'))

      // PROVEN_BY only links eligible service_id (1 edge, not 3)
      const provenCount = await store.query('MATCH (:Endpoint)-[r:PROVEN_BY]->(:Outcome) RETURN count(r) AS cnt')
      assert.equal(Number(provenCount[0].cnt), 1)

      // Ineligible services excluded
      const ineligible = await store.query(
        "MATCH (e:Endpoint) WHERE e.id IN ['svc-retired', 'svc-rejected', 'svc-deleted'] RETURN e.id AS id"
      )
      assert.equal(ineligible.length, 0)

      // Idempotent re-run produces zero duplicate edges
      const beforeEdges = await store.query('MATCH ()-[r:FALLBACK_FOR]->() RETURN count(r) AS cnt')
      const res2 = await syncGraphOnce({ database: testDb, graphStore: store })
      assert.equal(res2.ok, true)
      const afterEdges = await store.query('MATCH ()-[r:FALLBACK_FOR]->() RETURN count(r) AS cnt')
      assert.equal(Number(afterEdges[0].cnt), Number(beforeEdges[0].cnt))

      // Transition svc-x402 to retired -> pruned on next sync, and graph_endpoint_scores pruned
      testDb.prepare("UPDATE services SET status = 'retired', updated_at = '2026-12-01 11:00:00' WHERE id = 'svc-x402'").run()
      const res3 = await syncGraphOnce({ database: testDb, graphStore: store })
      assert.equal(res3.ok, true)
      assert.equal(res3.endpoints, 3)
      const scoreRows = testDb.prepare('SELECT service_id FROM graph_endpoint_scores ORDER BY service_id').pluck().all()
      assert.equal(scoreRows.includes('svc-x402'), false)
    } finally {
      await store.close()
      testDb.close()
    }
  })

  it('incremental sync picks up same-second updated_at, out-of-order resolution_seq outcomes, and skips unchanged score writes', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const testDb = createTestSqliteDb()
    const store = createGraphStore({ dbPath: ':memory:', bufferPoolMb: 32 })
    try {
      await store.applySchema()

      insertService(testDb, { id: 'inc-1', url: 'https://inc1.example/v1', updated_at: '2026-12-01 12:00:00', category: 'ai' })
      testDb.prepare(`
        INSERT INTO router_outcomes (id, resolution_seq, service_id, rail, delivered, loss_sats, resolved_at)
        VALUES (100, 1, 'inc-1', 'L402', 1, 0, '2026-12-01T12:00:01Z')
      `).run()

      const first = await syncGraphOnce({ database: testDb, graphStore: store, forceFull: true })
      assert.equal(first.ok, true)
      assert.equal(first.endpoints, 1)
      assert.equal(first.outcomes, 1)

      // Backdate updated_at on graph_endpoint_scores to verify unchanged rows are skipped on no-op sync
      testDb.prepare("UPDATE graph_endpoint_scores SET updated_at = '2020-01-01 00:00:00'").run()
      const noop = await syncGraphOnce({ database: testDb, graphStore: store })
      assert.equal(noop.ok, true)
      assert.equal(
        testDb.prepare("SELECT updated_at FROM graph_endpoint_scores WHERE service_id = 'inc-1'").get().updated_at,
        '2020-01-01 00:00:00',
        'Unchanged graph_endpoint_scores row must be skipped'
      )

      // Same-second updated_at service insert + out-of-order earlier id with higher resolution_seq
      insertService(testDb, { id: 'inc-2', url: 'https://inc2.example/v1', updated_at: '2026-12-01 12:00:00', category: 'ai' })
      testDb.prepare(`
        INSERT INTO router_outcomes (id, resolution_seq, service_id, rail, delivered, loss_sats, resolved_at)
        VALUES (50, 2, 'inc-2', 'L402', 1, 0, '2026-12-01T12:00:02Z')
      `).run()

      const second = await syncGraphOnce({ database: testDb, graphStore: store })
      assert.equal(second.ok, true)
      assert.equal(second.endpoints, 2)
      assert.equal(second.outcomes, 2)

      // Non-updated_at mutation captured on full reconcile
      testDb.prepare("UPDATE services SET health_status = 'down' WHERE id = 'inc-2'").run()
      const fullRes = await syncGraphOnce({ database: testDb, graphStore: store, forceFull: true })
      assert.equal(fullRes.ok, true)
      const ep2 = await store.query('MATCH (e:Endpoint {id: $id}) RETURN e.health_status AS hs', { id: 'inc-2' })
      assert.equal(ep2[0].hs, 'down')
    } finally {
      await store.close()
      testDb.close()
    }
  })

  it('deleting temp .lbug file while sync_state watermarks remain intact rebuilds identical counts from SQLite', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const dir = makeTempDir('402index-rebuild-test-')
    tempDirs.push(dir)
    const graphPath = join(dir, 'graph.lbug')
    const testDb = createTestSqliteDb()
    try {
      insertService(testDb, { id: 'rb-1', url: 'https://rb1.example/v1', protocol: 'L402', category: 'bitcoin', provider: 'RB1' })
      insertService(testDb, { id: 'rb-2', url: 'https://rb2.example/v1', protocol: 'x402', category: 'bitcoin', provider: 'RB2' })
      testDb.prepare(`
        INSERT INTO router_outcomes (id, resolution_seq, service_id, rail, delivered, loss_sats, resolved_at)
        VALUES (1, 1, 'rb-1', 'L402', 1, 0, '2026-12-01T12:00:00Z')
      `).run()

      const env = { GRAPH_DB_PATH: graphPath, GRAPH_BUFFER_POOL_MB: '32' }
      const first = await syncGraphOnce({ database: testDb, env })
      assert.equal(first.ok, true)
      assert.equal(first.endpoints, 2)
      assert.equal(first.outcomes, 1)

      // Confirm sync_state watermarks exist
      assert.ok(testDb.prepare("SELECT value FROM sync_state WHERE key = 'graph_last_full_sync_at'").get())

      // Close managed store and delete the .lbug file + sidecars while keeping sync_state intact
      await closeManagedGraphStore()
      for (const suffix of ['', '.wal', '.shadow', '.tmp', '.lock']) {
        const f = `${graphPath}${suffix}`
        if (existsSync(f)) unlinkSync(f)
      }

      // Running syncGraphOnce (WITHOUT forceFull!) must detect empty graph and rebuild identical counts
      const rebuilt = await syncGraphOnce({ database: testDb, env })
      assert.equal(rebuilt.ok, true)
      assert.equal(rebuilt.endpoints, first.endpoints)
      assert.equal(rebuilt.capabilities, first.capabilities)
      assert.equal(rebuilt.hosts, first.hosts)
      assert.equal(rebuilt.outcomes, first.outcomes)
      assert.equal(rebuilt.fallback_edges, first.fallback_edges)
    } finally {
      await closeManagedGraphStore()
      testDb.close()
    }
  })
})
