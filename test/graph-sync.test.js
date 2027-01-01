import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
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
  rebuildGraphStore,
  getActiveGraphStoreCount,
} from '../src/graph/ladybug.js'
import {
  normalizeCapabilitySlug,
  computeHostFanout,
  computeHostFanoutAsync,
  deriveFallbackEdges,
  deriveFallbackEdgesAsync,
  computeAuthorityScores,
  computeAuthorityScoresAsync,
} from '../src/graph/rank.js'
import {
  FULL_RECONCILE_INTERVAL_MS,
  DEFAULT_GRAPH_COMPACT_MIN_BYTES,
  syncGraphOnce,
  getPublicGraphStatus,
  getReadableGraphStore,
  startGraphSyncScheduler,
  stopGraphSyncScheduler,
  closeManagedGraphStore,
  readGraphSyncConfig,
  getGraphStoreSizeBytes,
  shouldCompactGraphStore,
  isLockContentionError,
  isRecoverableCorruptionError,
  requestGraphSyncShutdown,
  resetGraphSyncShutdown,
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

    // Bounding guard against O(N^2) exact_url cliques when many endpoints share one normalized URL
    const clique = Array.from({ length: 20 }, (_, i) => ({
      id: `dup-${i}`,
      url: 'https://shared.example/v1/same',
      hostname: 'shared.example',
      protocol: 'x402',
      health_status: 'healthy',
      status: 'active',
      is_template: 0,
      is_demo: 0,
    }))
    const cliqueEdges = deriveFallbackEdges(clique, new Map(), new Map(), new Set(), { maxPerEndpoint: 5 })
    assert.ok(cliqueEdges.length <= 20 * 5, `Expected O(N) bounded exact_url edges (<= 100), got ${cliqueEdges.length}`)
  })
})

describe('sync.js config, degraded mode, O(1) telemetry, and import safety', () => {
  it('readGraphSyncConfig parses and clamps GRAPH_SYNC_* env vars strictly', () => {
    const def = readGraphSyncConfig({})
    assert.equal(def.chunkSize, 5000)
    assert.equal(def.initialDelayMs, 45000)
    assert.equal(def.intervalMs, 900000)

    const clampedLow = readGraphSyncConfig({
      GRAPH_SYNC_CHUNK_SIZE: '5',
      GRAPH_SYNC_INITIAL_DELAY_MS: '-1',
      GRAPH_SYNC_INTERVAL_MS: '0',
    })
    assert.equal(clampedLow.chunkSize, 100)
    assert.equal(clampedLow.initialDelayMs, 45000)
    assert.equal(clampedLow.intervalMs, 900000)

    const clampedHigh = readGraphSyncConfig({
      GRAPH_SYNC_CHUNK_SIZE: '999999',
      GRAPH_SYNC_INITIAL_DELAY_MS: '2147483647',
      GRAPH_SYNC_INTERVAL_MS: '9999999999',
    })
    assert.equal(clampedHigh.chunkSize, 50000)
    assert.equal(clampedHigh.initialDelayMs, 45000)
    assert.equal(clampedHigh.intervalMs, 900000)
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
      async query(cypher, params) {
        if (cypher.includes('count(e)')) return [{ cnt: mockState.endpoints.size }]
        if (cypher.includes('count(c)')) return [{ cnt: mockState.capabilities.size }]
        if (cypher.includes('count(h)')) return [{ cnt: mockState.hosts.size }]
        if (cypher.includes('count(o)')) return [{ cnt: mockState.outcomes.size }]
        if (cypher.includes('count(r)')) return [{ cnt: mockState.fallbacks.length }]
        if (cypher.includes('RETURN e.id AS id')) {
          return [...mockState.endpoints.values()]
        }
        if (cypher.includes('RETURN fb.id AS to_id')) {
          if (params?.primaryIds) {
            const set = new Set(params.primaryIds)
            return mockState.fallbacks.filter((f) => set.has(f.from_id))
          }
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
            if (cypher.includes('MERGE (e:Endpoint')) {
              const rows = params?.rows || [params]
              for (const row of rows) {
                mockState.endpoints.set(row.id, {
                  id: row.id,
                  authority_score: Number(row.authority_score),
                  host_fanout_score: Number(row.host_fanout_score),
                  supply_tier: row.supply_tier,
                })
              }
            } else if (cypher.includes('DETACH DELETE n') && cypher.includes('(n:Endpoint)')) {
              for (const id of params?.ids || []) mockState.endpoints.delete(id)
            } else if (cypher.includes('DETACH DELETE e')) {
              mockState.endpoints.delete(params.id)
            } else if (cypher.includes('MERGE (c:Capability')) {
              const rows = params?.rows || [params]
              for (const row of rows) mockState.capabilities.add(row.slug)
            } else if (cypher.includes('MERGE (h:Host')) {
              const rows = params?.rows || [params]
              for (const row of rows) mockState.hosts.add(row.hostname)
            } else if (cypher.includes('MERGE (o:Outcome')) {
              const rows = params?.rows || [params]
              for (const row of rows) mockState.outcomes.add(row.id)
            } else if (cypher.includes('CREATE (fb)-[:FALLBACK_FOR')) {
              const rows = params?.rows || [params]
              for (const row of rows) {
                mockState.fallbacks.push({
                  to_id: row.fbId,
                  from_id: row.primaryId,
                  cap: row.cap,
                  prio: row.prio,
                  src: row.src,
                })
              }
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
      const failed = await syncGraphOnce({ database: testDb, graphStore: mockStore, forceFull: true, env: { GRAPH_ENABLED: 'true' } })
      assert.equal(failed.ok, false)
      assert.equal(testDb.prepare("SELECT value FROM sync_state WHERE key = 'graph_last_full_sync_at'").get(), undefined)
      const errStatus = getPublicGraphStatus({ GRAPH_ENABLED: 'true' })
      assert.ok(errStatus.last_error.includes('[REDACTED]'))
      assert.ok(errStatus.last_error.includes('[path]'))
      assert.equal(errStatus.last_error.includes('secret-token-123'), false)
      assert.equal(errStatus.last_error.includes('\n'), false)

      // Success path: writes scores, watermarks, 2 ACCEPTS edges for protocol='both', and updates O(1) telemetry
      failOnWrite = false
      const ok = await syncGraphOnce({ database: testDb, graphStore: mockStore, forceFull: true, env: { GRAPH_ENABLED: 'true' } })
      assert.equal(ok.ok, true)
      assert.equal(ok.endpoints, 2)
      assert.equal(ok.scores_written, 2)

      const acceptsForM1 = recordedOps
        .filter((op) => op.cypher.includes('CREATE (e)-[:ACCEPTS'))
        .flatMap((op) => op.params?.rows || [op.params])
        .filter((row) => row?.eid === 'm-1')
        .map((row) => row.rname)
        .sort()
      assert.deepEqual(acceptsForM1, ['L402', 'x402'])

      assert.ok(testDb.prepare("SELECT value FROM sync_state WHERE key = 'graph_last_full_sync_at'").get())
      const liveStatus = getPublicGraphStatus({ GRAPH_ENABLED: 'true' })
      assert.equal(liveStatus.ready, true)
      assert.equal(liveStatus.syncing, false)
      assert.equal(liveStatus.last_error, null)
      assert.equal(liveStatus.endpoints, 2)

      // Second no-op sync skips unchanged graph_endpoint_scores writes
      const noop = await syncGraphOnce({ database: testDb, graphStore: mockStore, env: { GRAPH_ENABLED: 'true' } })
      assert.equal(noop.ok, true)
      assert.equal(noop.scores_written, 0)

      // Retiring m-2 prunes its graph_endpoint_scores row
      testDb.prepare("UPDATE services SET status = 'retired' WHERE id = 'm-2'").run()
      const pruned = await syncGraphOnce({ database: testDb, graphStore: mockStore, env: { GRAPH_ENABLED: 'true' } })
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
    const store = createGraphStore({ dbPath: ':memory:', bufferPoolMb: 128 })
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
        'MATCH (fb:Endpoint)-[r:FALLBACK_FOR]->(e:Endpoint {id: $id}) RETURN fb.id AS fb, r.capability AS cap, r.priority AS prio, r.source AS src',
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
    const store = createGraphStore({ dbPath: ':memory:', bufferPoolMb: 128 })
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

      const env = { GRAPH_ENABLED: 'true', GRAPH_DB_PATH: graphPath, GRAPH_BUFFER_POOL_MB: '32' }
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

  it('produces byte-for-byte identical outputs between sync and *Async rank functions (#465)', async () => {
    const endpoints = Array.from({ length: 120 }, (_, i) => ({
      id: `ep-${String(i).padStart(3, '0')}`,
      url: `https://host-${i % 25}.example/v1/ep-${i % 10}`,
      hostname: `host-${i % 25}.example`,
      protocol: i % 3 === 0 ? 'L402' : (i % 3 === 1 ? 'x402' : 'MPP'),
      provider: `Prov-${i % 20}`,
      category: `cat-${i % 6}`,
      health_status: i % 7 === 0 ? 'down' : 'healthy',
      status: 'active',
      featured: i % 15 === 0 ? 1 : 0,
      domain_verified: i % 10 === 0 ? 1 : 0,
      is_template: i % 19 === 0 ? 1 : 0,
      is_demo: 0,
      source: i % 12 === 0 ? 'exclusive' : 'bazaar',
    }))
    const quarantined = new Set(['host-24.example'])
    const caps = new Map(endpoints.map((ep) => [ep.id, [ep.category]]))
    const outcomes = new Map([
      ['ep-001', { delivered: 5, failed: 0, loss_sats: 0 }],
      ['ep-002', { delivered: 0, failed: 3, loss_sats: 200 }],
    ])

    const syncFanout = computeHostFanout(endpoints, quarantined)
    const asyncFanout = await computeHostFanoutAsync(endpoints, quarantined)
    assert.deepEqual([...asyncFanout.entries()], [...syncFanout.entries()])

    const syncBase = computeAuthorityScores(endpoints, outcomes, syncFanout, [])
    const asyncBase = await computeAuthorityScoresAsync(endpoints, outcomes, asyncFanout, [])
    assert.deepEqual([...asyncBase.entries()], [...syncBase.entries()])

    const syncFallbacks = deriveFallbackEdges(endpoints, caps, syncBase, quarantined, { maxPerEndpoint: 5 })
    const asyncFallbacks = await deriveFallbackEdgesAsync(endpoints, caps, asyncBase, quarantined, { maxPerEndpoint: 5 })
    assert.deepEqual(asyncFallbacks, syncFallbacks)

    const syncFinal = computeAuthorityScores(endpoints, outcomes, syncFanout, syncFallbacks)
    const asyncFinal = await computeAuthorityScoresAsync(endpoints, outcomes, asyncFanout, asyncFallbacks)
    assert.deepEqual([...asyncFinal.entries()], [...syncFinal.entries()])
  })

  it('classifies lock contention separately from real LadybugDB corruption errors (#465)', () => {
    const lockErr = new Error('IO exception: Could not set lock on file /data/graph.lbug (Lock is held by PID 99999) (Error: Resource temporarily unavailable)')
    assert.equal(isLockContentionError(lockErr), true)
    assert.equal(isRecoverableCorruptionError(lockErr), false)

    const truncErr = new Error('Runtime exception: Unable to open database. The file is not a valid Lbug database file!')
    assert.equal(isLockContentionError(truncErr), false)
    assert.equal(isRecoverableCorruptionError(truncErr), true)

    const walErr = new Error('Storage exception: Checksum verification failed, the WAL file is corrupted.')
    assert.equal(isLockContentionError(walErr), false)
    assert.equal(isRecoverableCorruptionError(walErr), true)
  })

  it('recovers automatically from truncated .lbug and corrupted .wal files while leaving active-lock .lbug intact (#465)', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const dir = makeTempDir('402index-corrupt-recover-')
    tempDirs.push(dir)
    const graphPath = join(dir, 'graph.lbug')
    const testDb = createTestSqliteDb()
    const env = { GRAPH_ENABLED: 'true', GRAPH_DB_PATH: graphPath, GRAPH_BUFFER_POOL_MB: '32' }

    try {
      insertService(testDb, { id: 'rec-1', url: 'https://rec1.example/v1', category: 'ai' })
      insertService(testDb, { id: 'rec-2', url: 'https://rec2.example/v1', category: 'ai' })

      const initial = await syncGraphOnce({ database: testDb, env })
      assert.equal(initial.ok, true)
      assert.equal(initial.endpoints, 2)

      // Case 1: Truncated .lbug file -> automatic rebuild + full re-projection
      await closeManagedGraphStore()
      writeFileSync(graphPath, 'not-a-valid-lbug')
      const afterTrunc = await syncGraphOnce({ database: testDb, env })
      assert.equal(afterTrunc.ok, true)
      assert.equal(afterTrunc.endpoints, 2)
      assert.equal(getActiveGraphStoreCount(graphPath), 1)

      // Case 2: Corrupted .wal file -> automatic rebuild + full re-projection
      await closeManagedGraphStore()
      writeFileSync(`${graphPath}.wal`, Buffer.from('corrupt-wal-bytes-triggering-checksum-failure'))
      const afterWal = await syncGraphOnce({ database: testDb, env })
      assert.equal(afterWal.ok, true)
      assert.equal(afterWal.endpoints, 2)
      assert.equal(getActiveGraphStoreCount(graphPath), 1)

      // Case 3: Active lock contention from another process -> MUST NOT rebuild or unlink .lbug
      await closeManagedGraphStore()
      const { spawn } = await import('node:child_process')
      const holderScript = `
        import { createGraphStore } from './src/graph/ladybug.js';
        const s = createGraphStore({ dbPath: ${JSON.stringify(graphPath)}, bufferPoolMb: 32, env: { GRAPH_ENABLED: 'true' } });
        await s.query('MATCH (e:Endpoint) RETURN count(e) AS c');
        console.log('LOCK_HELD');
        setInterval(() => {}, 60_000);
      `
      const holder = spawn(process.execPath, ['--input-type=module', '-e', holderScript], {
        cwd: ROOT,
        env: { ...process.env, GRAPH_ENABLED: 'true' },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      try {
        await new Promise((resolveReady, rejectReady) => {
          const timer = setTimeout(() => rejectReady(new Error('lock holder timed out')), 10_000)
          holder.stdout.on('data', (chunk) => {
            if (String(chunk).includes('LOCK_HELD')) {
              clearTimeout(timer)
              resolveReady()
            }
          })
          holder.once('exit', (code) => {
            clearTimeout(timer)
            rejectReady(new Error(`lock holder exited early with ${code}`))
          })
        })

        const bytesBefore = readFileSync(graphPath)
        const lockRes = await syncGraphOnce({ database: testDb, env })
        assert.equal(lockRes.ok, false)
        assert.match(lockRes.error, /lock|resource temporarily unavailable/i)
        assert.equal(existsSync(graphPath), true, 'Lock contention must NOT delete .lbug file')
        assert.deepEqual(readFileSync(graphPath), bytesBefore, 'Lock contention must NOT overwrite .lbug file')
        assert.equal(getActiveGraphStoreCount(graphPath), 0, 'Failed ensureManagedStore must not leak handle in activeStoresByPath')
      } finally {
        if (holder.exitCode === null && holder.signalCode === null) {
          holder.kill('SIGKILL')
          await new Promise((r) => holder.once('exit', r))
        }
      }
    } finally {
      await closeManagedGraphStore()
      testDb.close()
    }
  })

  it('short-circuits no-op ticks and detects all 5 source mutations (non-updated_at, endpoint_capabilities, fallback_edges, quarantined swap, outcomes) (#465)', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const testDb = createTestSqliteDb()
    const store = createGraphStore({ dbPath: ':memory:', bufferPoolMb: 128, env: { GRAPH_ENABLED: 'true' } })
    const env = { GRAPH_ENABLED: 'true' }

    try {
      await store.applySchema()
      insertService(testDb, {
        id: 'fp-1',
        url: 'https://fp1.example/v1',
        category: 'finance/pricing',
        health_status: 'healthy',
        featured: 0,
        domain_verified: 0,
        is_template: 0,
        updated_at: '2026-12-01 10:00:00',
      })
      insertService(testDb, {
        id: 'fp-2',
        url: 'https://fp2.example/v1',
        category: 'finance/pricing',
        health_status: 'healthy',
        updated_at: '2026-12-01 10:00:00',
      })
      insertService(testDb, {
        id: 'fp-3',
        url: 'https://fp3.example/v1',
        category: 'finance/pricing',
        health_status: 'healthy',
        updated_at: '2026-12-01 10:00:00',
      })
      testDb.prepare(
        "INSERT INTO fallback_edges (from_service_id, to_service_id, capability_slug, priority, source) VALUES ('fp-1', 'fp-2', 'finance-pricing', 10, 'manual')"
      ).run()
      testDb.prepare(
        "INSERT INTO quarantined_hosts (hostname, state) VALUES ('fp2.example', 'quarantined')"
      ).run()

      const first = await syncGraphOnce({ database: testDb, graphStore: store, forceFull: true, env })
      assert.equal(first.ok, true)
      assert.equal(first.full, true)

      // 1. Unchanged tick MUST short-circuit as noop with zero writes
      let writeCalls = 0
      const origBarrier = store.withWriteBarrier.bind(store)
      store.withWriteBarrier = async (...args) => {
        writeCalls++
        return origBarrier(...args)
      }

      const noop = await syncGraphOnce({ database: testDb, graphStore: store, env })
      assert.equal(noop.ok, true)
      assert.equal(noop.noop, true)
      assert.equal(noop.full, false)
      assert.equal(noop.scores_written, 0)
      assert.equal(noop.scores_pruned, 0)
      assert.equal(writeCalls, 0, 'No-op tick must perform zero graph write barriers')

      // 2. Non-updated_at scalar mutation on services (is_template, featured, domain_verified, health_status)
      testDb.prepare("UPDATE services SET featured = 1, domain_verified = 1, health_status = 'degraded' WHERE id = 'fp-1'").run()
      const afterScalar = await syncGraphOnce({ database: testDb, graphStore: store, env })
      assert.equal(afterScalar.ok, true)
      assert.notEqual(afterScalar.noop, true)
      const fp1Row = await store.query(
        'MATCH (e:Endpoint {id: $id}) RETURN e.featured AS featured, e.domain_verified AS dv, e.health_status AS hs',
        { id: 'fp-1' }
      )
      assert.deepEqual(fp1Row, [{ featured: true, dv: true, hs: 'degraded' }])

      // 3. endpoint_capabilities INSERT without touching services.updated_at -> IMPLEMENTS updated
      testDb.prepare(
        "INSERT INTO endpoint_capabilities (service_id, capability_slug, confidence, source) VALUES ('fp-1', 'btc-oracle', 0.9, 'explicit')"
      ).run()
      const afterCapIns = await syncGraphOnce({ database: testDb, graphStore: store, env })
      assert.equal(afterCapIns.ok, true)
      assert.notEqual(afterCapIns.noop, true)
      const capsAfterIns = await store.query(
        'MATCH (e:Endpoint {id: $id})-[:IMPLEMENTS]->(c:Capability) RETURN c.slug AS slug ORDER BY c.slug',
        { id: 'fp-1' }
      )
      assert.deepEqual(capsAfterIns.map((r) => r.slug), ['btc-oracle', 'finance-pricing'])

      // 4. endpoint_capabilities DELETE without touching services.updated_at -> IMPLEMENTS removed
      testDb.prepare("DELETE FROM endpoint_capabilities WHERE service_id = 'fp-1' AND capability_slug = 'btc-oracle'").run()
      const afterCapDel = await syncGraphOnce({ database: testDb, graphStore: store, env })
      assert.equal(afterCapDel.ok, true)
      assert.notEqual(afterCapDel.noop, true)
      const capsAfterDel = await store.query(
        'MATCH (e:Endpoint {id: $id})-[:IMPLEMENTS]->(c:Capability) RETURN c.slug AS slug ORDER BY c.slug',
        { id: 'fp-1' }
      )
      assert.deepEqual(capsAfterDel.map((r) => r.slug), ['finance-pricing'])

      // 5. fallback_edges DELETE -> NOT noop
      testDb.prepare("DELETE FROM fallback_edges WHERE from_service_id = 'fp-1'").run()
      const afterFbDel = await syncGraphOnce({ database: testDb, graphStore: store, env })
      assert.equal(afterFbDel.ok, true)
      assert.notEqual(afterFbDel.noop, true)

      // 6. quarantined_hosts swap (equal count: swap fp2.example -> fp3.example) -> NOT noop
      testDb.prepare("DELETE FROM quarantined_hosts WHERE hostname = 'fp2.example'").run()
      testDb.prepare("INSERT INTO quarantined_hosts (hostname, state) VALUES ('fp3.example', 'quarantined')").run()
      const afterQuarSwap = await syncGraphOnce({ database: testDb, graphStore: store, env })
      assert.equal(afterQuarSwap.ok, true)
      assert.notEqual(afterQuarSwap.noop, true)
      const fp3Tier = await store.query('MATCH (e:Endpoint {id: $id}) RETURN e.supply_tier AS tier', { id: 'fp-3' })
      assert.equal(fp3Tier[0].tier, 'quarantined')

      // 7. router_outcomes INSERT -> NOT noop
      testDb.prepare(
        "INSERT INTO router_outcomes (id, resolution_seq, service_id, rail, delivered, loss_sats, resolved_at) VALUES (1, 1, 'fp-1', 'L402', 1, 0, '2026-12-01T10:05:00Z')"
      ).run()
      const afterOutcome = await syncGraphOnce({ database: testDb, graphStore: store, env })
      assert.equal(afterOutcome.ok, true)
      assert.notEqual(afterOutcome.noop, true)
      assert.equal(afterOutcome.outcomes, 1)

      // 8. Non-updated_at retirement -> removed on incremental tick
      testDb.prepare("UPDATE services SET status = 'retired' WHERE id = 'fp-2'").run()
      const afterRetire = await syncGraphOnce({ database: testDb, graphStore: store, env })
      assert.equal(afterRetire.ok, true)
      assert.notEqual(afterRetire.noop, true)
      assert.equal(afterRetire.endpoints, 2)
    } finally {
      await store.close()
      testDb.close()
    }
  })

  it('keeps getReadableGraphStore readable during incremental sync, flips telemetry.ready=false before full clear, and keeps ready=false on mid-reconcile failure (#465)', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const dir = makeTempDir('402index-reconcile-state-')
    tempDirs.push(dir)
    const graphPath = join(dir, 'graph.lbug')
    const testDb = createTestSqliteDb()
    const env = { GRAPH_ENABLED: 'true', GRAPH_DB_PATH: graphPath, GRAPH_BUFFER_POOL_MB: '32' }

    try {
      insertService(testDb, { id: 'rs-1', url: 'https://rs1.example/v1', category: 'ai' })
      insertService(testDb, { id: 'rs-2', url: 'https://rs2.example/v1', category: 'ai' })

      const first = await syncGraphOnce({ database: testDb, env, forceFull: true })
      assert.equal(first.ok, true)
      assert.equal(getPublicGraphStatus(env).ready, true)

      const { store: liveManaged } = getReadableGraphStore(env)
      assert.ok(liveManaged, 'Managed store must be readable after initial sync')

      // During an incremental sync, telemetry.syncing is true yet getReadableGraphStore MUST remain readable
      let readableDuringIncremental = null
      const origBarrier = liveManaged.withWriteBarrier.bind(liveManaged)
      liveManaged.withWriteBarrier = async (fn, opts) => {
        if (readableDuringIncremental === null) {
          readableDuringIncremental = {
            syncing: getPublicGraphStatus(env).syncing,
            readable: getReadableGraphStore(env),
          }
        }
        return origBarrier(fn, opts)
      }
      testDb.prepare("UPDATE services SET health_status = 'degraded' WHERE id = 'rs-1'").run()
      const inc = await syncGraphOnce({ database: testDb, env })
      assert.equal(inc.ok, true)
      assert.equal(readableDuringIncremental?.syncing, true)
      assert.ok(readableDuringIncremental?.readable?.store, 'Incremental tick must NOT degrade getReadableGraphStore')
      assert.equal(readableDuringIncremental?.readable?.reason, null)

      // During full reconcile: telemetry.ready MUST become false BEFORE clearGraphStoreInBatches runs,
      // getReadableGraphStore MUST return graph-rebuilding, and on mid-reconcile error telemetry.ready MUST stay false
      let readyAtClear = null
      let readableAtClear = null
      let clearCalls = 0
      liveManaged.withWriteBarrier = async (fn, opts) => {
        clearCalls++
        if (clearCalls === 1) {
          readyAtClear = getPublicGraphStatus(env).ready
          readableAtClear = getReadableGraphStore(env)
          return origBarrier(fn, opts)
        }
        throw new Error('synthetic mid-reconcile failure')
      }
      const failedFull = await syncGraphOnce({ database: testDb, env, forceFull: true })
      assert.equal(failedFull.ok, false)
      assert.equal(readyAtClear, false, 'telemetry.ready must flip to false BEFORE destructive clear')
      assert.deepEqual(readableAtClear, { store: null, reason: 'graph-rebuilding' })
      assert.equal(getPublicGraphStatus(env).ready, false, 'telemetry.ready must stay false after mid-reconcile failure')
      assert.equal(getReadableGraphStore(env).store, null)
    } finally {
      await closeManagedGraphStore()
      testDb.close()
    }
  })

  it('aborts cooperatively on requestGraphSyncShutdown without advancing sync_state watermarks (#465)', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const testDb = createTestSqliteDb()
    const store = createGraphStore({ dbPath: ':memory:', bufferPoolMb: 32, env: { GRAPH_ENABLED: 'true' } })
    const env = { GRAPH_ENABLED: 'true' }

    try {
      await store.applySchema()
      for (let i = 0; i < 15; i++) {
        insertService(testDb, { id: `ab-${i}`, url: `https://ab${i}.example/v1`, category: 'ai' })
      }

      const origBarrier = store.withWriteBarrier.bind(store)
      let barrierCount = 0
      store.withWriteBarrier = async (fn, opts) => {
        barrierCount++
        const res = await origBarrier(fn, opts)
        if (barrierCount === 1) {
          requestGraphSyncShutdown()
        }
        return res
      }

      const aborted = await syncGraphOnce({ database: testDb, graphStore: store, forceFull: true, env })
      assert.equal(aborted.ok, false)
      assert.equal(aborted.aborted, true)
      assert.equal(aborted.error, 'Shutdown requested')
      assert.equal(
        testDb.prepare("SELECT value FROM sync_state WHERE key = 'graph_last_full_sync_at'").get(),
        undefined,
        'Watermarks must NOT be persisted when aborted'
      )
      assert.equal(
        testDb.prepare("SELECT value FROM sync_state WHERE key = 'graph_last_source_fingerprint'").get(),
        undefined,
        'Source fingerprint must NOT be persisted when aborted'
      )
    } finally {
      resetGraphSyncShutdown()
      await store.close()
      testDb.close()
    }
  })
})

function instrumentGraphStore(store) {
  const reads = []
  const writes = []
  let barrierCalls = 0
  const origQuery = store.query.bind(store)
  const origBarrier = store.withWriteBarrier.bind(store)

  store.query = async (cypher, params) => {
    reads.push({ cypher, params })
    return origQuery(cypher, params)
  }

  store.withWriteBarrier = async (fn, opts) => {
    barrierCalls += 1
    return origBarrier(async (tx) => {
      const wrappedTx = {
        async query(cypher, params) {
          reads.push({ cypher, params })
          return tx.query(cypher, params)
        },
        async exec(cypher, params) {
          writes.push({ cypher, params })
          return tx.exec(cypher, params)
        },
      }
      return fn(wrappedTx)
    }, opts)
  }

  return {
    reads,
    writes,
    getBarrierCalls: () => barrierCalls,
    origQuery,
    reset() {
      reads.length = 0
      writes.length = 0
      barrierCalls = 0
    },
    restore() {
      store.query = origQuery
      store.withWriteBarrier = origBarrier
    },
  }
}

function waitWithTimeout(promise, ms = 5000) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms`)), ms)
    }),
  ]).finally(() => clearTimeout(timer))
}

describe('post-completion scheduler semantics (#495)', () => {
  after(() => {
    stopGraphSyncScheduler()
    resetGraphSyncShutdown()
  })

  it('waits intervalMs AFTER a slow async tick settles before starting the next tick (zero overlap)', async () => {
    let active = 0
    let maxActive = 0
    const starts = []
    const ends = []
    let resolveTwoTicks
    const twoTicksDone = new Promise((resolve) => {
      resolveTwoTicks = resolve
    })

    let stopped = false
    const env = { GRAPH_ENABLED: 'true', GRAPH_SYNC_INTERVAL_MS: '60' }
    const sched = startGraphSyncScheduler({
      env,
      graphStore: { closed: false },
      initialDelayMs: 5,
      tickFn: async () => {
        active += 1
        if (active > maxActive) maxActive = active
        starts.push(Date.now())
        await new Promise((r) => setTimeout(r, 120))
        ends.push(Date.now())
        active -= 1
        if (!stopped && ends.length >= 2) {
          stopped = true
          stopGraphSyncScheduler()
          resolveTwoTicks()
        }
      },
    })

    assert.equal(sched.started, true)
    assert.equal(sched.intervalMs, 60)
    await waitWithTimeout(twoTicksDone, 2000)
    assert.equal(maxActive, 1, 'Ticks must never overlap')
    assert.ok(
      starts[1] - ends[0] >= 45,
      `Expected tick #2 to start after tick #1 completion + cooldown (~60ms), got gap=${starts[1] - ends[0]}ms`
    )
  })

  it('recovers and schedules subsequent ticks after both rejected promises and synchronous throws', async () => {
    const calls = []
    let resolveThird
    const thirdDone = new Promise((resolve) => {
      resolveThird = resolve
    })

    const origErr = console.error
    console.error = () => {}
    try {
      startGraphSyncScheduler({
        env: { GRAPH_ENABLED: 'true', GRAPH_SYNC_INTERVAL_MS: '25' },
        graphStore: { closed: false },
        initialDelayMs: 5,
        tickFn: () => {
          const n = calls.length + 1
          calls.push(n)
          if (n === 1) throw new Error('sync throw in tick 1')
          if (n === 2) return Promise.reject(new Error('async reject in tick 2'))
          stopGraphSyncScheduler()
          resolveThird()
          return Promise.resolve({ ok: true })
        },
      })
      await waitWithTimeout(thirdDone, 2000)
      assert.deepEqual(calls, [1, 2, 3])
    } finally {
      stopGraphSyncScheduler()
      console.error = origErr
    }
  })

  it('does not arm a subsequent tick when stopGraphSyncScheduler() is called while tickFn is in-flight', async () => {
    let calls = 0
    let releaseFirst
    const firstStarted = new Promise((resolveStarted) => {
      startGraphSyncScheduler({
        env: { GRAPH_ENABLED: 'true', GRAPH_SYNC_INTERVAL_MS: '20' },
        graphStore: { closed: false },
        initialDelayMs: 5,
        tickFn: async () => {
          calls += 1
          if (calls === 1) {
            resolveStarted()
            await new Promise((r) => {
              releaseFirst = r
            })
          }
        },
      })
    })

    await waitWithTimeout(firstStarted, 2000)
    stopGraphSyncScheduler()
    releaseFirst()
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(calls, 1, 'No follow-up tick should run after stopGraphSyncScheduler() during in-flight tick')
  })

  it('does not arm a subsequent tick when requestGraphSyncShutdown() is called while tickFn is in-flight', async () => {
    let calls = 0
    let releaseFirst
    try {
      const firstStarted = new Promise((resolveStarted) => {
        startGraphSyncScheduler({
          env: { GRAPH_ENABLED: 'true', GRAPH_SYNC_INTERVAL_MS: '20' },
          graphStore: { closed: false },
          initialDelayMs: 5,
          tickFn: async () => {
            calls += 1
            if (calls === 1) {
              resolveStarted()
              await new Promise((r) => {
                releaseFirst = r
              })
            }
          },
        })
      })

      await waitWithTimeout(firstStarted, 2000)
      requestGraphSyncShutdown()
      releaseFirst()
      await new Promise((r) => setTimeout(r, 80))
      assert.equal(calls, 1, 'No follow-up tick should run after requestGraphSyncShutdown() during in-flight tick')
    } finally {
      stopGraphSyncScheduler()
      resetGraphSyncShutdown()
    }
  })
})

describe('scoped incremental Step 9/10/12/13 reconciliation & observability (#495)', () => {
  const tempDirs = []
  after(async () => {
    stopGraphSyncScheduler()
    resetGraphSyncShutdown()
    await closeManagedGraphStore()
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('health-only / updated_at-only incremental tick updates Endpoint scalars while skipping Step 9 dimensions, Step 10 edge churn, and Step 12 fallbacks', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const testDb = createTestSqliteDb()
    const store = createGraphStore({ dbPath: ':memory:', bufferPoolMb: 128, env: { GRAPH_ENABLED: 'true' } })
    const env = { GRAPH_ENABLED: 'true' }

    try {
      await store.applySchema()
      insertService(testDb, {
        id: 'solo-1',
        url: 'https://solo1.example/v1/unique',
        protocol: 'L402',
        provider: 'SoloProv',
        category: 'unique-cap',
        price_usd: 0.01,
        price_sats: 10,
        payment_network: 'lightning',
        payment_asset: 'BTC',
        health_status: 'healthy',
        updated_at: '2026-12-01 10:00:00',
      })
      insertService(testDb, {
        id: 'chat-1',
        url: 'https://chat1.example/v1/chat',
        protocol: 'L402',
        provider: 'ChatProv1',
        category: 'ai-chat',
        health_status: 'healthy',
        updated_at: '2026-12-01 10:00:00',
      })
      insertService(testDb, {
        id: 'chat-2',
        url: 'https://chat2.example/v1/chat',
        protocol: 'x402',
        provider: 'ChatProv2',
        category: 'ai-chat',
        health_status: 'healthy',
        updated_at: '2026-12-01 10:00:00',
      })

      const initial = await syncGraphOnce({ database: testDb, graphStore: store, forceFull: true, env })
      assert.equal(initial.ok, true)
      assert.equal(initial.noop, false)
      assert.equal(initial.full, true)
      assert.equal(initial.upserted, 3)
      assert.equal(initial.fallbacks_checked, 3)

      const spy = instrumentGraphStore(store)
      try {
        // Flip health_status + bump updated_at on solo-1 (no primary fallback set changes)
        testDb.prepare(
          "UPDATE services SET health_status = 'degraded', updated_at = '2026-12-01 10:05:00' WHERE id = 'solo-1'"
        ).run()

        const inc = await syncGraphOnce({ database: testDb, graphStore: store, env })
        assert.equal(inc.ok, true)
        assert.equal(inc.noop, false)
        assert.equal(inc.full, false)
        assert.ok(inc.upserted >= 1, `Expected upserted >= 1, got ${inc.upserted}`)
        assert.equal(inc.fallbacks_checked, 0, 'Unchanged fallbacks must check 0 primaries')

        // ZERO Step 9 dimension MERGE barriers
        const dimMerges = spy.writes.filter((w) =>
          /MERGE\s*\((?::Rail|p:Provider|c:Capability|h:Host)/.test(w.cypher)
        )
        assert.equal(dimMerges.length, 0, `Expected 0 dimension MERGE writes, got ${dimMerges.length}`)

        // ZERO Step 10 DELETE or CREATE edge queries
        const edgeWrites = spy.writes.filter((w) =>
          /(?:OPERATES|IMPLEMENTS|ACCEPTS|HOSTED_ON)/.test(w.cypher)
        )
        assert.equal(edgeWrites.length, 0, `Expected 0 edge DELETE/CREATE writes, got ${edgeWrites.length}`)

        // ZERO Step 12 FALLBACK_FOR queries (read or write, excluding Step 15 telemetry count)
        const fbQueries = [...spy.reads, ...spy.writes].filter(
          (q) => q.cypher.includes('FALLBACK_FOR') && !q.cypher.includes('RETURN count(r)')
        )
        assert.equal(fbQueries.length, 0, `Expected 0 Step 12 FALLBACK_FOR queries, got ${fbQueries.length}`)

        // Endpoint scalar property WAS updated
        const epRow = await spy.origQuery(
          'MATCH (e:Endpoint {id: $id}) RETURN e.health_status AS hs, e.updated_at AS upd',
          { id: 'solo-1' }
        )
        assert.deepEqual(epRow, [{ hs: 'degraded', upd: '2026-12-01 10:05:00' }])
      } finally {
        spy.restore()
      }
    } finally {
      await store.close()
      testDb.close()
    }
  })

  it('combined health_status + structural mutations update only affected edge types with zero duplicate edges', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const testDb = createTestSqliteDb()
    const store = createGraphStore({ dbPath: ':memory:', bufferPoolMb: 128, env: { GRAPH_ENABLED: 'true' } })
    const env = { GRAPH_ENABLED: 'true' }

    try {
      await store.applySchema()
      insertService(testDb, {
        id: 'mut-1',
        url: 'https://old-host.example/v1/api',
        hostname: 'old-host.example',
        protocol: 'L402',
        provider: 'OldProv',
        category: 'finance/pricing',
        price_usd: 0.01,
        price_sats: 15,
        payment_network: 'lightning',
        payment_asset: 'BTC',
        health_status: 'healthy',
        updated_at: '2026-12-01 10:00:00',
      })
      insertService(testDb, {
        id: 'mut-2',
        url: 'https://stable.example/v1/api',
        hostname: 'stable.example',
        protocol: 'x402',
        provider: 'StableProv',
        category: 'ai/chat',
        price_usd: 0.02,
        payment_network: 'base',
        payment_asset: 'USDC',
        health_status: 'healthy',
        updated_at: '2026-12-01 10:00:00',
      })

      await syncGraphOnce({ database: testDb, graphStore: store, forceFull: true, env })

      const spy = instrumentGraphStore(store)
      try {
        // Step A: Mutate ONLY health_status + provider on mut-1 (IMPLEMENTS, ACCEPTS, HOSTED_ON unchanged)
        testDb.prepare(
          "UPDATE services SET health_status = 'degraded', provider = 'NewProv', updated_at = '2026-12-01 10:05:00' WHERE id = 'mut-1'"
        ).run()
        const resA = await syncGraphOnce({ database: testDb, graphStore: store, env })
        assert.equal(resA.ok, true)

        assert.ok(spy.writes.some((w) => w.cypher.includes('OPERATES') && w.cypher.includes('DELETE')))
        assert.ok(spy.writes.some((w) => w.cypher.includes('OPERATES') && w.cypher.includes('CREATE')))
        assert.equal(spy.writes.some((w) => w.cypher.includes('IMPLEMENTS')), false)
        assert.equal(spy.writes.some((w) => w.cypher.includes('ACCEPTS')), false)
        assert.equal(spy.writes.some((w) => w.cypher.includes('HOSTED_ON')), false)

        const provsA = await spy.origQuery('MATCH (p:Provider)-[:OPERATES]->(e:Endpoint {id: $id}) RETURN p.name AS name', { id: 'mut-1' })
        assert.deepEqual(provsA, [{ name: 'NewProv' }])

        // Step B: Combined mutation of protocol, hostname, price_usd, payment_network, payment_asset, category, endpoint_capabilities, and clear provider = NULL
        spy.reset()
        testDb.prepare(`
          UPDATE services
          SET health_status = 'healthy',
              provider = NULL,
              protocol = 'both',
              hostname = 'new-host.example',
              price_usd = 0.05,
              payment_network = 'base-sepolia',
              payment_asset = 'USDC',
              category = 'crypto/defi',
              updated_at = '2026-12-01 10:10:00'
          WHERE id = 'mut-1'
        `).run()
        testDb.prepare(
          "INSERT INTO endpoint_capabilities (service_id, capability_slug, confidence, source) VALUES ('mut-1', 'defi-oracle', 0.85, 'explicit')"
        ).run()

        const resB = await syncGraphOnce({ database: testDb, graphStore: store, env })
        assert.equal(resB.ok, true)

        const provsB = await spy.origQuery('MATCH (p:Provider)-[:OPERATES]->(e:Endpoint {id: $id}) RETURN p.name AS name', { id: 'mut-1' })
        assert.deepEqual(provsB, [], 'Clearing provider=NULL must delete stale OPERATES edge')

        const capsB = await spy.origQuery(
          'MATCH (e:Endpoint {id: $id})-[r:IMPLEMENTS]->(c:Capability) RETURN c.slug AS slug, r.confidence AS conf, r.source AS src ORDER BY c.slug',
          { id: 'mut-1' }
        )
        assert.deepEqual(capsB, [
          { slug: 'crypto-defi', conf: 1, src: 'category' },
          { slug: 'defi-oracle', conf: 0.85, src: 'explicit' },
        ])

        const railsB = await spy.origQuery(
          'MATCH (e:Endpoint {id: $id})-[r:ACCEPTS]->(rail:Rail) RETURN rail.name AS name, r.network AS net, r.asset AS asset, r.price_usd AS usd, r.price_sats AS sats ORDER BY rail.name',
          { id: 'mut-1' }
        )
        assert.deepEqual(railsB, [
          { name: 'L402', net: 'base-sepolia', asset: 'USDC', usd: 0.05, sats: 15 },
          { name: 'x402', net: 'base-sepolia', asset: 'USDC', usd: 0.05, sats: 15 },
        ])

        const hostsB = await spy.origQuery('MATCH (e:Endpoint {id: $id})-[:HOSTED_ON]->(h:Host) RETURN h.hostname AS host', { id: 'mut-1' })
        assert.deepEqual(hostsB, [{ host: 'new-host.example' }])

        // Verify mut-2 edges remain completely intact with zero duplicates
        const mut2Rails = await spy.origQuery('MATCH (e:Endpoint {id: $id})-[:ACCEPTS]->(rail:Rail) RETURN rail.name AS name', { id: 'mut-2' })
        assert.deepEqual(mut2Rails, [{ name: 'x402' }])
      } finally {
        spy.restore()
      }
    } finally {
      await store.close()
      testDb.close()
    }
  })

  it('cold-start incremental sync without in-process baseline uses bounded live lookup and converges with zero duplicates', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const dir = makeTempDir('402index-cold-start-495-')
    tempDirs.push(dir)
    const graphPath = join(dir, 'graph.lbug')
    const testDb = createTestSqliteDb()
    const env = { GRAPH_ENABLED: 'true', GRAPH_DB_PATH: graphPath, GRAPH_BUFFER_POOL_MB: '64' }

    let store1 = null
    let store2 = null
    try {
      insertService(testDb, {
        id: 'cs-1',
        url: 'https://cs1.example/v1',
        protocol: 'L402',
        provider: 'ColdProv1',
        category: 'ai-chat',
        price_usd: 0.01,
        health_status: 'healthy',
        updated_at: '2026-12-01 10:00:00',
      })
      insertService(testDb, {
        id: 'cs-2',
        url: 'https://cs2.example/v1',
        protocol: 'x402',
        provider: 'ColdProv2',
        category: 'ai-chat',
        price_usd: 0.02,
        health_status: 'healthy',
        updated_at: '2026-12-01 10:00:00',
      })
      insertService(testDb, {
        id: 'cs-3',
        url: 'https://cs3.example/v1',
        protocol: 'MPP',
        provider: 'ColdProv3',
        category: 'weather',
        health_status: 'healthy',
        updated_at: '2026-12-01 09:00:00',
      })

      store1 = createGraphStore({ dbPath: graphPath, bufferPoolMb: 64, env })
      await store1.applySchema()
      const init = await syncGraphOnce({ database: testDb, graphStore: store1, forceFull: true, env })
      assert.equal(init.ok, true)
      await store1.close()
      store1 = null

      // Cold start: brand new store instance with intact .lbug + sync_state, NO in-process baseline
      store2 = createGraphStore({ dbPath: graphPath, bufferPoolMb: 64, env })
      testDb.prepare(
        "UPDATE services SET provider = 'ColdProv1Updated', protocol = 'x402', price_usd = 0.07, updated_at = '2026-12-01 10:05:00' WHERE id = 'cs-1'"
      ).run()
      testDb.prepare(
        "UPDATE services SET health_status = 'degraded', updated_at = '2026-12-01 10:05:00' WHERE id = 'cs-2'"
      ).run()

      const spy = instrumentGraphStore(store2)
      try {
        const res = await syncGraphOnce({ database: testDb, graphStore: store2, env })
        assert.equal(res.ok, true)
        assert.equal(res.full, false)
        assert.equal(res.noop, false)
        assert.equal(res.fallbacks_checked, 3, 'Cold start without baseline must reconcile all primaries')

        // Bounded live-edge verification queries strictly for uncached dirty IDs (cs-1, cs-2 — NOT cs-3)
        const boundedEdgeReads = spy.reads.filter(
          (r) => r.cypher.includes('WHERE e.id IN $ids') && /(?:OPERATES|IMPLEMENTS|ACCEPTS|HOSTED_ON)/.test(r.cypher)
        )
        assert.equal(boundedEdgeReads.length, 4, `Expected 4 bounded edge reads on cold start, got ${boundedEdgeReads.length}`)
        for (const r of boundedEdgeReads) {
          assert.deepEqual([...r.params.ids].sort(), ['cs-1', 'cs-2'])
        }

        // cs-2 (scalar-only) must NOT have its edges deleted/recreated
        const cs2EdgeWrites = spy.writes.filter((w) => {
          if (!/(?:OPERATES|IMPLEMENTS|ACCEPTS|HOSTED_ON)/.test(w.cypher)) return false
          if (w.params?.ids?.includes('cs-2')) return true
          if (w.params?.rows?.some((row) => row.eid === 'cs-2')) return true
          return false
        })
        assert.equal(cs2EdgeWrites.length, 0, 'Cold-start live verification must skip unchanged edges on cs-2')

        // Verify live graph state for cs-1 and cs-2 with zero duplicates
        const cs1Prov = await spy.origQuery('MATCH (p:Provider)-[:OPERATES]->(e:Endpoint {id: $id}) RETURN p.name AS name', { id: 'cs-1' })
        assert.deepEqual(cs1Prov, [{ name: 'ColdProv1Updated' }])
        const cs1Rail = await spy.origQuery('MATCH (e:Endpoint {id: $id})-[r:ACCEPTS]->(rail:Rail) RETURN rail.name AS name, r.price_usd AS usd', { id: 'cs-1' })
        assert.deepEqual(cs1Rail, [{ name: 'x402', usd: 0.07 }])
        const cs2Row = await spy.origQuery('MATCH (e:Endpoint {id: $id}) RETURN e.health_status AS hs', { id: 'cs-2' })
        assert.deepEqual(cs2Row, [{ hs: 'degraded' }])
      } finally {
        spy.restore()
      }
    } finally {
      if (store1 && !store1.closed) await store1.close()
      if (store2 && !store2.closed) await store2.close()
      testDb.close()
    }
  })

  it('reconciles target-side FALLBACK_FOR invalidations (down, quarantine, template, retired, exact_url) while skipping untouched capabilities', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const testDb = createTestSqliteDb()
    const store = createGraphStore({ dbPath: ':memory:', bufferPoolMb: 128, env: { GRAPH_ENABLED: 'true' } })
    const env = { GRAPH_ENABLED: 'true' }

    const getFallbacksForP = async () => {
      const rows = await store.query(
        'MATCH (fb:Endpoint)-[r:FALLBACK_FOR]->(p:Endpoint {id: $id}) RETURN fb.id AS fb, r.source AS src ORDER BY r.priority, fb.id',
        { id: 'P' }
      )
      return rows
    }

    try {
      await store.applySchema()
      insertService(testDb, { id: 'P', url: 'https://p.example/v1/chat', protocol: 'L402', category: 'ai-chat', health_status: 'healthy' })
      insertService(testDb, { id: 'T1', url: 'https://t1.example/v1/chat', protocol: 'x402', category: 'ai-chat', featured: 1, domain_verified: 1, health_status: 'healthy' })
      insertService(testDb, { id: 'T2', url: 'https://t2.example/v1/chat', protocol: 'MPP', category: 'ai-chat', domain_verified: 1, health_status: 'healthy' })
      insertService(testDb, { id: 'T3', url: 'https://t3.example/v1/chat', protocol: 'L402', category: 'ai-chat', domain_verified: 1, health_status: 'healthy' })
      insertService(testDb, { id: 'T4', url: 'https://t4.example/v1/chat', protocol: 'x402', category: 'ai-chat', health_status: 'healthy' })
      insertService(testDb, { id: 'T5', url: 'https://t5.example/v1/chat', protocol: 'MPP', category: 'ai-chat', health_status: 'healthy' })
      insertService(testDb, { id: 'T6', url: 'https://t6.example/v1/chat', protocol: 'L402', category: 'ai-chat', health_status: 'healthy' })
      // Unrelated capability whose primaries must be skipped
      insertService(testDb, { id: 'U1', url: 'https://u1.example/v1/weather', protocol: 'L402', category: 'weather', health_status: 'healthy' })
      insertService(testDb, { id: 'U2', url: 'https://u2.example/v1/weather', protocol: 'x402', category: 'weather', health_status: 'healthy' })

      const init = await syncGraphOnce({ database: testDb, graphStore: store, forceFull: true, env })
      assert.equal(init.ok, true)
      const fbInit = await getFallbacksForP()
      assert.equal(fbInit.length, 5)
      assert.ok(fbInit.some((r) => r.fb === 'T1'))
      assert.ok(fbInit.some((r) => r.fb === 'T2'))
      assert.equal(fbInit.some((r) => r.fb === 'T6'), false, 'T6 should start outside top-5 cap')

      // (a) T1 transitions to health_status = 'down' -> T1 dropped, T6 backfilled, U1/U2 skipped
      testDb.prepare("UPDATE services SET health_status = 'down', updated_at = '2026-12-01 11:00:00' WHERE id = 'T1'").run()
      const resA = await syncGraphOnce({ database: testDb, graphStore: store, env })
      assert.equal(resA.ok, true)
      assert.ok(resA.fallbacks_checked > 0 && resA.fallbacks_checked < resA.endpoints, `Expected partial fallback check, got ${resA.fallbacks_checked}/${resA.endpoints}`)
      const fbA = await getFallbacksForP()
      assert.equal(fbA.some((r) => r.fb === 'T1'), false, 'Down target T1 must be removed')
      assert.equal(fbA.some((r) => r.fb === 'T6'), true, 'T6 must be backfilled')

      // (b) T2 host added to quarantined_hosts -> T2 removed
      testDb.prepare("INSERT INTO quarantined_hosts (hostname, state) VALUES ('t2.example', 'quarantined')").run()
      const resB = await syncGraphOnce({ database: testDb, graphStore: store, env })
      assert.equal(resB.ok, true)
      assert.ok(resB.fallbacks_checked > 0 && resB.fallbacks_checked < resB.endpoints)
      const fbB = await getFallbacksForP()
      assert.equal(fbB.some((r) => r.fb === 'T2'), false, 'Quarantined target T2 must be removed')

      // (c) T3 becomes is_template = 1 -> T3 removed
      testDb.prepare("UPDATE services SET is_template = 1, updated_at = '2026-12-01 11:05:00' WHERE id = 'T3'").run()
      const resC = await syncGraphOnce({ database: testDb, graphStore: store, env })
      assert.equal(resC.ok, true)
      assert.ok(resC.fallbacks_checked > 0 && resC.fallbacks_checked < resC.endpoints)
      const fbC = await getFallbacksForP()
      assert.equal(fbC.some((r) => r.fb === 'T3'), false, 'Template target T3 must be removed')

      // (d) T4 is retired -> T4 removed
      testDb.prepare("UPDATE services SET status = 'retired', updated_at = '2026-12-01 11:10:00' WHERE id = 'T4'").run()
      const resD = await syncGraphOnce({ database: testDb, graphStore: store, env })
      assert.equal(resD.ok, true)
      assert.ok(resD.fallbacks_checked > 0 && resD.fallbacks_checked < resD.endpoints)
      const fbD = await getFallbacksForP()
      assert.equal(fbD.some((r) => r.fb === 'T4'), false, 'Retired target T4 must be removed')

      // (e) exact_url sibling P-sib added, then host p.example quarantined
      insertService(testDb, {
        id: 'P-sib',
        url: 'https://p.example/v1/chat/',
        protocol: 'x402',
        category: 'ai-chat',
        health_status: 'healthy',
        updated_at: '2026-12-01 11:15:00',
      })
      const resE1 = await syncGraphOnce({ database: testDb, graphStore: store, env })
      assert.equal(resE1.ok, true)
      assert.ok(resE1.fallbacks_checked > 0 && resE1.fallbacks_checked < resE1.endpoints)
      const fbE1 = await getFallbacksForP()
      assert.ok(fbE1.some((r) => r.fb === 'P-sib' && r.src === 'exact_url'), 'exact_url sibling must be added')

      testDb.prepare("INSERT INTO quarantined_hosts (hostname, state) VALUES ('p.example', 'quarantined')").run()
      const resE2 = await syncGraphOnce({ database: testDb, graphStore: store, env })
      assert.equal(resE2.ok, true)
      assert.ok(resE2.fallbacks_checked > 0 && resE2.fallbacks_checked < resE2.endpoints)
      const fbE2 = await getFallbacksForP()
      assert.equal(fbE2.some((r) => r.fb === 'P-sib'), false, 'Quarantined exact_url sibling must be removed')

      // (f) explicit fallback_edges insert & delete reconciles ONLY impacted primary P
      testDb.prepare(
        "INSERT INTO fallback_edges (from_service_id, to_service_id, capability_slug, priority, source) VALUES ('P', 'T5', 'ai-chat', 1, 'manual')"
      ).run()
      const resF1 = await syncGraphOnce({ database: testDb, graphStore: store, env })
      assert.equal(resF1.ok, true)
      assert.equal(resF1.fallbacks_checked, 1, 'Explicit fallback_edges insert must reconcile only primary P')
      const fbF1 = await getFallbacksForP()
      assert.ok(fbF1.some((r) => r.fb === 'T5' && r.src === 'manual'))

      testDb.prepare("DELETE FROM fallback_edges WHERE from_service_id = 'P' AND to_service_id = 'T5'").run()
      const resF2 = await syncGraphOnce({ database: testDb, graphStore: store, env })
      assert.equal(resF2.ok, true)
      assert.equal(resF2.fallbacks_checked, 1, 'Explicit fallback_edges delete must reconcile only primary P')
      const fbF2 = await getFallbacksForP()
      assert.equal(fbF2.some((r) => r.fb === 'T5' && r.src === 'manual'), false)
    } finally {
      await store.close()
      testDb.close()
    }
  })

  it('mid-sync write-barrier failure invalidates baseline so the next incremental sync falls back to full verification and converges', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const testDb = createTestSqliteDb()
    const store = createGraphStore({ dbPath: ':memory:', bufferPoolMb: 128, env: { GRAPH_ENABLED: 'true' } })
    const env = { GRAPH_ENABLED: 'true' }

    try {
      await store.applySchema()
      insertService(testDb, { id: 'mf-p', url: 'https://mfp.example/v1', protocol: 'L402', category: 'ai-chat', health_status: 'healthy' })
      insertService(testDb, { id: 'mf-t1', url: 'https://mft1.example/v1', protocol: 'x402', category: 'ai-chat', health_status: 'healthy' })
      insertService(testDb, { id: 'mf-u1', url: 'https://mfu1.example/v1', protocol: 'L402', category: 'weather', health_status: 'healthy' })

      await syncGraphOnce({ database: testDb, graphStore: store, forceFull: true, env })

      // Mutate target health to down, then inject write-barrier failure mid-sync (after Step 10 Endpoint write succeeds, before Step 12 completes)
      testDb.prepare("UPDATE services SET health_status = 'down', updated_at = '2026-12-01 12:00:00' WHERE id = 'mf-t1'").run()

      const origBarrier = store.withWriteBarrier.bind(store)
      let barrierCount = 0
      store.withWriteBarrier = async (fn, opts) => {
        barrierCount += 1
        if (barrierCount === 2) {
          throw new Error('synthetic mid-sync failure after partial write')
        }
        return origBarrier(fn, opts)
      }

      const origErr = console.error
      console.error = () => {}
      let failed
      try {
        failed = await syncGraphOnce({ database: testDb, graphStore: store, env })
      } finally {
        console.error = origErr
        store.withWriteBarrier = origBarrier
      }
      assert.equal(failed.ok, false)

      // Next incremental sync must have invalidated baseline -> full fallback verification (all 3 primaries) and converge
      const recovered = await syncGraphOnce({ database: testDb, graphStore: store, env })
      assert.equal(recovered.ok, true)
      assert.equal(recovered.full, false)
      assert.equal(recovered.fallbacks_checked, 3, 'Post-failure sync must fall back to checking all primaries')

      const fbForP = await store.query(
        'MATCH (fb:Endpoint)-[:FALLBACK_FOR]->(p:Endpoint {id: $id}) RETURN fb.id AS fb',
        { id: 'mf-p' }
      )
      assert.deepEqual(fbForP, [], 'Stale FALLBACK_FOR edge to down target must be removed after recovery')
    } finally {
      await store.close()
      testDb.close()
    }
  })

  it('emits structured [graph-sync] Done log line via console.log on both non-noop and no-op runs without paths or undefined', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const testDb = createTestSqliteDb()
    const store = createGraphStore({ dbPath: ':memory:', bufferPoolMb: 128, env: { GRAPH_ENABLED: 'true' } })
    const env = { GRAPH_ENABLED: 'true' }

    const logs = []
    const origLog = console.log
    console.log = (...args) => {
      logs.push(args.join(' '))
    }

    try {
      await store.applySchema()
      insertService(testDb, { id: 'log-1', url: 'https://log1.example/v1', category: 'ai-chat', health_status: 'healthy' })

      const fullRes = await syncGraphOnce({ database: testDb, graphStore: store, forceFull: true, env })
      assert.equal(fullRes.ok, true)
      const fullDone = logs.filter((l) => l.startsWith('[graph-sync] Done '))
      assert.equal(fullDone.length, 1)
      assert.match(
        fullDone[0],
        /^\[graph-sync\] Done duration_ms=\d+ noop=false full=true upserted=1 fallbacks_checked=1$/
      )
      assert.equal(fullDone[0].includes('undefined'), false)
      assert.equal(fullDone[0].includes('/'), false)

      logs.length = 0
      const noopRes = await syncGraphOnce({ database: testDb, graphStore: store, env })
      assert.equal(noopRes.ok, true)
      assert.equal(noopRes.noop, true)
      const noopDone = logs.filter((l) => l.startsWith('[graph-sync] Done '))
      assert.equal(noopDone.length, 1)
      assert.match(
        noopDone[0],
        /^\[graph-sync\] Done duration_ms=\d+ noop=true full=false upserted=0 fallbacks_checked=0$/
      )
      assert.equal(noopDone[0].includes('undefined'), false)
      assert.equal(noopDone[0].includes('/'), false)
    } finally {
      console.log = origLog
      await store.close()
      testDb.close()
    }
  })
})

describe('deferred checkpoints, syncQuery isolation, serialized readers, 21-column fingerprinting, and 24h full reconcile (#556)', () => {
  const tempDirs = []
  after(async () => {
    stopGraphSyncScheduler()
    resetGraphSyncShutdown()
    await closeManagedGraphStore()
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('defaults FULL_RECONCILE_INTERVAL_MS to 24h and parses GRAPH_SYNC_FULL_RECONCILE_INTERVAL_MS with positive bounds', () => {
    assert.equal(FULL_RECONCILE_INTERVAL_MS, 24 * 60 * 60 * 1000)

    const def = readGraphSyncConfig({})
    assert.equal(def.fullReconcileIntervalMs, 24 * 60 * 60 * 1000)

    const custom = readGraphSyncConfig({ GRAPH_SYNC_FULL_RECONCILE_INTERVAL_MS: '43200000' })
    assert.equal(custom.fullReconcileIntervalMs, 43_200_000)

    // Reject 0, negative, NaN, and >= MAX_TIMER_MS -> fall back to 24h default
    for (const bad of ['0', '-1000', 'NaN', 'abc', '2147483647', '9999999999']) {
      const parsed = readGraphSyncConfig({ GRAPH_SYNC_FULL_RECONCILE_INTERVAL_MS: bad })
      assert.equal(parsed.fullReconcileIntervalMs, 24 * 60 * 60 * 1000, `bad value ${bad} must fall back to 24h`)
    }
  })

  it('executes <= 1 CHECKPOINT (foldLog) on multi-batch full reconcile (> 2000 endpoints), 0 on no-op, 0 on abort, and survives readOnly reopen with bufferPoolMb: 32', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const dir = makeTempDir('402index-556-ckpt-')
    tempDirs.push(dir)
    const graphPath = join(dir, 'graph.lbug')
    const testDb = createTestSqliteDb()
    const env = { GRAPH_ENABLED: 'true', GRAPH_DB_PATH: graphPath, GRAPH_BUFFER_POOL_MB: '32' }

    const insertMany = testDb.transaction((count) => {
      const stmt = testDb.prepare(`
        INSERT INTO services (
          id, name, description, url, protocol, category, provider, source,
          health_status, status, provider_deleted, hostname, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'bazaar', 'healthy', 'active', 0, ?, '2026-12-01 10:00:00')
      `)
      for (let i = 0; i < count; i++) {
        const id = `mb-${String(i).padStart(4, '0')}`
        const host = `h-${i % 15}.example`
        stmt.run(id, `Svc ${i}`, `Desc ${i}`, `https://${host}/api/${i}`, i % 2 === 0 ? 'L402' : 'x402', 'ai-chat', `Prov${i % 10}`, host)
      }
    })
    insertMany(2100) // > BARRIER_BATCH_SIZE (2000) -> multi-batch endpoints + multi-batch fallbacks

    let store = createGraphStore({ dbPath: graphPath, bufferPoolMb: 32, env })
    try {
      await store.applySchema()

      let checkpointBarriers = 0
      let deferredBarriers = 0
      let foldLogCalls = 0
      let foldLogBeforeScoreWrite = null
      const origBarrier = store.withWriteBarrier.bind(store)
      const origFoldLog = store.foldLog.bind(store)

      store.withWriteBarrier = async (fn, opts) => {
        if (opts?.checkpoint === false) deferredBarriers += 1
        else checkpointBarriers += 1
        return origBarrier(fn, opts)
      }
      store.foldLog = async () => {
        foldLogCalls += 1
        // Strictly before Step 14/15: graph_endpoint_scores and sync_state must not be persisted yet
        const scoreCount = testDb.prepare('SELECT COUNT(*) AS c FROM graph_endpoint_scores').get().c
        const fullSyncWatermark = testDb.prepare("SELECT value FROM sync_state WHERE key = 'graph_last_full_sync_at'").get()
        foldLogBeforeScoreWrite = (scoreCount === 0 && fullSyncWatermark === undefined)
        return origFoldLog()
      }

      const full = await syncGraphOnce({ database: testDb, graphStore: store, forceFull: true, env })
      assert.equal(full.ok, true)
      assert.equal(full.endpoints, 2100)
      assert.ok(deferredBarriers >= 4, `Expected multi-batch deferred barriers (>= 4), got ${deferredBarriers}`)
      assert.equal(checkpointBarriers, 0, `Expected 0 per-batch CHECKPOINT barriers, got ${checkpointBarriers}`)
      assert.equal(foldLogCalls, 1, `Expected exactly 1 foldLog() CHECKPOINT per sync, got ${foldLogCalls}`)
      assert.equal(foldLogBeforeScoreWrite, true, 'foldLog() MUST run strictly before Step 14/15 SQLite persistence')

      // No-op tick: 0 foldLog() calls
      foldLogCalls = 0
      checkpointBarriers = 0
      deferredBarriers = 0
      const noop = await syncGraphOnce({ database: testDb, graphStore: store, env })
      assert.equal(noop.ok, true)
      assert.equal(noop.noop, true)
      assert.equal(foldLogCalls, 0)
      assert.equal(checkpointBarriers, 0)
      assert.equal(deferredBarriers, 0)

      // Close and reopen readOnly: true with bufferPoolMb: 32 -> all 2100 endpoints persisted
      await store.close()
      store = null

      const roStore = createGraphStore({ dbPath: graphPath, bufferPoolMb: 32, readOnly: true, env })
      try {
        const cntRows = await roStore.query('MATCH (e:Endpoint) RETURN count(e) AS cnt')
        assert.equal(Number(cntRows[0].cnt), 2100)
      } finally {
        await roStore.close()
      }

      // Aborted sync (GRAPH_SYNC_ABORTED): 0 foldLog() calls
      const abortStore = createGraphStore({ dbPath: ':memory:', bufferPoolMb: 32, env })
      try {
        await abortStore.applySchema()
        let abortFoldLogs = 0
        let abortBarriers = 0
        const origAbortBarrier = abortStore.withWriteBarrier.bind(abortStore)
        const origAbortFold = abortStore.foldLog.bind(abortStore)
        abortStore.withWriteBarrier = async (fn, opts) => {
          abortBarriers += 1
          const r = await origAbortBarrier(fn, opts)
          if (abortBarriers === 1) requestGraphSyncShutdown()
          return r
        }
        abortStore.foldLog = async () => {
          abortFoldLogs += 1
          return origAbortFold()
        }

        const aborted = await syncGraphOnce({ database: testDb, graphStore: abortStore, forceFull: true, env })
        assert.equal(aborted.ok, false)
        assert.equal(aborted.aborted, true)
        assert.equal(abortFoldLogs, 0, 'Aborted sync must execute 0 foldLog() checkpoints')
      } finally {
        resetGraphSyncShutdown()
        await abortStore.close()
      }
    } finally {
      if (store && !store.closed) await store.close()
      testDb.close()
    }
  })

  it('routes full-table sync scans to syncQuery() (falling back to query() if absent) and serializes queryGraphCounts and fetchLiveEndpointEdgeTuples to concurrency 1', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const dir = makeTempDir('402index-556-conc-')
    tempDirs.push(dir)
    const graphPath = join(dir, 'graph.lbug')
    const testDb = createTestSqliteDb()
    const env = { GRAPH_ENABLED: 'true', GRAPH_DB_PATH: graphPath, GRAPH_BUFFER_POOL_MB: '64' }

    insertService(testDb, { id: 'c-1', url: 'https://c1.example/v1', provider: 'ProvA', category: 'ai-chat', updated_at: '2026-12-01 10:00:00' })
    insertService(testDb, { id: 'c-2', url: 'https://c2.example/v1', provider: 'ProvB', category: 'ai-chat', updated_at: '2026-12-01 10:00:00' })

    const store1 = createGraphStore({ dbPath: graphPath, bufferPoolMb: 64, env })
    try {
      await store1.applySchema()

      // Instrument concurrency on store.query AND track syncQuery invocations
      let activeQuery = 0
      let maxConcurrentQuery = 0
      const syncQueries = []
      const origQuery = store1.query.bind(store1)
      const origSyncQuery = store1.syncQuery.bind(store1)

      store1.query = async (cypher, params) => {
        activeQuery += 1
        if (activeQuery > maxConcurrentQuery) maxConcurrentQuery = activeQuery
        try {
          await new Promise((r) => setTimeout(r, 5))
          return await origQuery(cypher, params)
        } finally {
          activeQuery -= 1
        }
      }
      store1.syncQuery = async (cypher, params) => {
        syncQueries.push(cypher)
        return origSyncQuery(cypher, params)
      }

      // Initial full sync -> exercises queryGraphCounts (must be concurrency 1)
      const init = await syncGraphOnce({ database: testDb, graphStore: store1, forceFull: true, env })
      assert.equal(init.ok, true)
      assert.equal(maxConcurrentQuery, 1, `queryGraphCounts must never exceed 1 concurrent reader, saw ${maxConcurrentQuery}`)

      // Second full sync -> exercises clearGraphStoreInBatches via syncQuery()
      syncQueries.length = 0
      await syncGraphOnce({ database: testDb, graphStore: store1, forceFull: true, env })
      assert.ok(
        syncQueries.some((q) => q.includes('MATCH (n:Endpoint) RETURN n.id AS k')),
        'clearGraphStoreInBatches must use syncQuery()'
      )

      // Incremental prune (retire c-2 -> Provider ProvB orphaned) -> exercises Step 7 & Step 13 via syncQuery()
      syncQueries.length = 0
      testDb.prepare("UPDATE services SET status = 'retired' WHERE id = 'c-2'").run()
      await syncGraphOnce({ database: testDb, graphStore: store1, env })
      assert.ok(
        syncQueries.some((q) => q.includes('MATCH (e:Endpoint) RETURN e.id AS id')),
        'Step 7 incremental scan must use syncQuery()'
      )
      assert.ok(
        syncQueries.some((q) => q.includes('MATCH (n:Provider) RETURN n.name AS k')),
        'Step 13 pruneTargets scan must use syncQuery()'
      )

      await store1.close()

      // Cold start on reopened store -> exercises fetchLiveEndpointEdgeTuples concurrency 1 AND cold Step 7 syncQuery()
      const store2 = createGraphStore({ dbPath: graphPath, bufferPoolMb: 64, env })
      try {
        activeQuery = 0
        maxConcurrentQuery = 0
        const coldSyncQueries = []
        const origQ2 = store2.query.bind(store2)
        const origSQ2 = store2.syncQuery.bind(store2)
        store2.query = async (cypher, params) => {
          activeQuery += 1
          if (activeQuery > maxConcurrentQuery) maxConcurrentQuery = activeQuery
          try {
            await new Promise((r) => setTimeout(r, 5))
            return await origQ2(cypher, params)
          } finally {
            activeQuery -= 1
          }
        }
        store2.syncQuery = async (cypher, params) => {
          coldSyncQueries.push(cypher)
          return origSQ2(cypher, params)
        }

        testDb.prepare("UPDATE services SET provider = 'ProvA2', category = 'weather' WHERE id = 'c-1'").run()
        const coldRes = await syncGraphOnce({ database: testDb, graphStore: store2, env })
        assert.equal(coldRes.ok, true)
        assert.equal(maxConcurrentQuery, 1, `fetchLiveEndpointEdgeTuples & queryGraphCounts must stay at concurrency 1, saw ${maxConcurrentQuery}`)
        assert.ok(
          coldSyncQueries.some((q) => q.includes('MATCH (e:Endpoint) RETURN e.id AS id')),
          'Cold start Step 7 ID scan must use syncQuery()'
        )
        assert.ok(
          coldSyncQueries.some((q) => q.includes('WHERE e.id IN $ids') && q.includes('e.description AS description')),
          'Cold start Step 7 chunked scalar scan must use syncQuery()'
        )

        // Fallback when store.syncQuery is absent (minimal store wrapper)
        const noSyncQueryStore = {
          closed: false,
          query: origQ2,
          withWriteBarrier: store2.withWriteBarrier.bind(store2),
          foldLog: store2.foldLog.bind(store2),
        }
        testDb.prepare("UPDATE services SET name = 'Fallback SyncQuery Test' WHERE id = 'c-1'").run()
        const fbRes = await syncGraphOnce({ database: testDb, graphStore: noSyncQueryStore, env })
        assert.equal(fbRes.ok, true)
        const nameRow = await origQ2('MATCH (e:Endpoint {id: $id}) RETURN e.name AS name', { id: 'c-1' })
        assert.deepEqual(nameRow, [{ name: 'Fallback SyncQuery Test' }])
      } finally {
        await store2.close()
      }
    } finally {
      if (!store1.closed) await store1.close()
      testDb.close()
    }
  })

  it('ignores updated_at and reliability_score in fingerprint, detects all 21 material columns without updated_at bump (warm & cold), and avoids updated_at tie storms', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const dir = makeTempDir('402index-556-fp21-')
    tempDirs.push(dir)
    const graphPath = join(dir, 'graph.lbug')
    const testDb = createTestSqliteDb()
    testDb.exec('ALTER TABLE services ADD COLUMN reliability_score REAL')
    testDb.exec('ALTER TABLE services ADD COLUMN supply_tier TEXT')
    const env = { GRAPH_ENABLED: 'true', GRAPH_DB_PATH: graphPath, GRAPH_BUFFER_POOL_MB: '64' }

    const seedTs = '2026-12-01 10:00:00'
    insertService(testDb, {
      id: 'mat-1',
      name: 'Original Name',
      description: 'Original Desc',
      url: 'https://mat1.example/v1',
      protocol: 'L402',
      hostname: 'mat1.example',
      category: 'ai-chat',
      provider: 'MatProv1',
      source: 'bazaar',
      status: 'active',
      health_status: 'healthy',
      price_usd: 0.01,
      price_sats: 100,
      payment_network: 'Lightning',
      payment_asset: 'BTC',
      featured: 0,
      domain_verified: 0,
      verified: 0,
      is_template: 0,
      is_demo: 0,
      updated_at: seedTs,
    })
    // Sibling rows tied at the exact same updated_at === lastServiceUpdatedAt (distinct categories so PageRank scores stay independent)
    for (let i = 2; i <= 5; i++) {
      insertService(testDb, {
        id: `mat-${i}`,
        name: `Sibling ${i}`,
        description: `Sibling Desc ${i}`,
        url: `https://mat${i}.example/v1`,
        protocol: 'x402',
        hostname: `mat${i}.example`,
        category: `weather-${i}`,
        provider: `SibProv${i}`,
        price_usd: 0.02,
        payment_network: 'Base',
        payment_asset: 'USDC',
        updated_at: seedTs,
      })
    }
    testDb.prepare(
      "INSERT INTO endpoint_capabilities (service_id, capability_slug, confidence, source, updated_at) VALUES ('mat-1', 'custom-cap', 0.9, 'explicit', ?)"
    ).run(seedTs)
    testDb.prepare(
      "INSERT INTO fallback_edges (from_service_id, to_service_id, capability_slug, priority, source, updated_at) VALUES ('mat-2', 'mat-1', 'ai-chat', 10, 'explicit', ?)"
    ).run(seedTs)

    let store = createGraphStore({ dbPath: graphPath, bufferPoolMb: 64, env })
    try {
      await store.applySchema()
      const init = await syncGraphOnce({ database: testDb, graphStore: store, forceFull: true, env })
      assert.equal(init.ok, true)
      assert.equal(init.endpoints, 5)

      // 1. Mutating reliability_score and all 3 updated_at columns MUST stay noop: true
      testDb.prepare("UPDATE services SET reliability_score = 99.5, updated_at = '2026-12-02 00:00:00' WHERE id = 'mat-1'").run()
      testDb.prepare("UPDATE endpoint_capabilities SET updated_at = '2026-12-02 00:00:00' WHERE service_id = 'mat-1'").run()
      testDb.prepare("UPDATE fallback_edges SET updated_at = '2026-12-02 00:00:00' WHERE from_service_id = 'mat-2'").run()
      const noopRes = await syncGraphOnce({ database: testDb, graphStore: store, env })
      assert.equal(noopRes.ok, true)
      assert.equal(noopRes.noop, true, 'reliability_score and updated_at-only changes must stay noop: true')

      // Reset mat-1 updated_at back to seedTs so all 5 rows are tied at lastServiceUpdatedAt
      testDb.prepare('UPDATE services SET updated_at = ? WHERE id = ?').run(seedTs, 'mat-1')

      // 2. Warm start: mutate every material column WITHOUT bumping updated_at -> upserts ONLY mat-1 (upserted === 1, no tie storm)
      const warmMutations = [
        { label: 'name', sql: "UPDATE services SET name = 'Warm Name' WHERE id = 'mat-1'", verify: async (s) => assert.equal((await s.query("MATCH (e:Endpoint {id: 'mat-1'}) RETURN e.name AS v"))[0].v, 'Warm Name') },
        { label: 'description', sql: "UPDATE services SET description = 'Warm Desc' WHERE id = 'mat-1'", verify: async (s) => assert.equal((await s.query("MATCH (e:Endpoint {id: 'mat-1'}) RETURN e.description AS v"))[0].v, 'Warm Desc') },
        { label: 'url', sql: "UPDATE services SET url = 'https://mat1.example/v2' WHERE id = 'mat-1'", verify: async (s) => assert.equal((await s.query("MATCH (e:Endpoint {id: 'mat-1'}) RETURN e.url AS v"))[0].v, 'https://mat1.example/v2') },
        { label: 'protocol', sql: "UPDATE services SET protocol = 'both' WHERE id = 'mat-1'", verify: async (s) => assert.equal((await s.query("MATCH (e:Endpoint {id: 'mat-1'}) RETURN e.protocol AS v"))[0].v, 'both') },
        { label: 'hostname', sql: "UPDATE services SET hostname = 'mat1-warm.example' WHERE id = 'mat-1'", verify: async (s) => assert.equal((await s.query("MATCH (e:Endpoint {id: 'mat-1'}) RETURN e.hostname AS v"))[0].v, 'mat1-warm.example') },
        { label: 'provider', sql: "UPDATE services SET provider = 'MatProvWarm' WHERE id = 'mat-1'", verify: async (s) => assert.deepEqual(await s.query("MATCH (p:Provider)-[:OPERATES]->(e:Endpoint {id: 'mat-1'}) RETURN p.name AS v"), [{ v: 'MatProvWarm' }]) },
        { label: 'price_usd', sql: "UPDATE services SET price_usd = 0.25 WHERE id = 'mat-1'", verify: async (s) => assert.equal((await s.query("MATCH (e:Endpoint {id: 'mat-1'}) RETURN e.price_usd AS v"))[0].v, 0.25) },
        { label: 'price_sats', sql: "UPDATE services SET price_sats = 250 WHERE id = 'mat-1'", verify: async (s) => assert.equal(Number((await s.query("MATCH (e:Endpoint {id: 'mat-1'}) RETURN e.price_sats AS v"))[0].v), 250) },
        { label: 'payment_network', sql: "UPDATE services SET payment_network = 'Base' WHERE id = 'mat-1'", verify: async (s) => assert.ok((await s.query("MATCH (e:Endpoint {id: 'mat-1'})-[r:ACCEPTS]->(:Rail) RETURN r.network AS v")).every((r) => r.v === 'Base')) },
        { label: 'payment_asset', sql: "UPDATE services SET payment_asset = 'USDC' WHERE id = 'mat-1'", verify: async (s) => assert.ok((await s.query("MATCH (e:Endpoint {id: 'mat-1'})-[r:ACCEPTS]->(:Rail) RETURN r.asset AS v")).every((r) => r.v === 'USDC')) },
        { label: 'category', sql: "UPDATE services SET category = 'finance/data' WHERE id = 'mat-1'", verify: async (s) => assert.equal((await s.query("MATCH (e:Endpoint {id: 'mat-1'}) RETURN e.category AS v"))[0].v, 'finance/data') },
        { label: 'source', sql: "UPDATE services SET source = 'exclusive' WHERE id = 'mat-1'", verify: async (s) => assert.equal((await s.query("MATCH (e:Endpoint {id: 'mat-1'}) RETURN e.supply_tier AS v"))[0].v, 'curated') },
        { label: 'supply_tier', sql: "UPDATE services SET supply_tier = 'tier1_curated' WHERE id = 'mat-1'", verify: async (s) => assert.equal((await s.query("MATCH (e:Endpoint {id: 'mat-1'}) RETURN e.supply_tier AS v"))[0].v, 'tier1_curated') },
        { label: 'verified', sql: "UPDATE services SET supply_tier = NULL, source = 'bazaar', verified = 1 WHERE id = 'mat-1'", verify: async (s) => assert.equal((await s.query("MATCH (e:Endpoint {id: 'mat-1'}) RETURN e.supply_tier AS v"))[0].v, 'verified') },
        { label: 'featured', sql: "UPDATE services SET featured = 1 WHERE id = 'mat-1'", verify: async (s) => assert.equal((await s.query("MATCH (e:Endpoint {id: 'mat-1'}) RETURN e.featured AS v"))[0].v, true) },
        { label: 'domain_verified', sql: "UPDATE services SET domain_verified = 1 WHERE id = 'mat-1'", verify: async (s) => assert.equal((await s.query("MATCH (e:Endpoint {id: 'mat-1'}) RETURN e.domain_verified AS v"))[0].v, true) },
        { label: 'is_template', sql: "UPDATE services SET is_template = 1 WHERE id = 'mat-1'", verify: async (s) => assert.equal((await s.query("MATCH (e:Endpoint {id: 'mat-1'}) RETURN e.is_template AS v"))[0].v, true) },
        { label: 'is_demo', sql: "UPDATE services SET is_demo = 1 WHERE id = 'mat-1'", verify: async (s) => assert.equal((await s.query("MATCH (e:Endpoint {id: 'mat-1'}) RETURN e.is_demo AS v"))[0].v, true) },
        { label: 'health_status', sql: "UPDATE services SET health_status = 'degraded' WHERE id = 'mat-1'", verify: async (s) => assert.equal((await s.query("MATCH (e:Endpoint {id: 'mat-1'}) RETURN e.health_status AS v"))[0].v, 'degraded') },
        { label: 'status', sql: "UPDATE services SET is_template = 0, is_demo = 0, featured = 0, domain_verified = 0, verified = 0, status = 'pending' WHERE id = 'mat-1'", verify: async (s) => assert.equal((await s.query("MATCH (e:Endpoint {id: 'mat-1'}) RETURN e.supply_tier AS v"))[0].v, 'pending') },
      ]

      for (const m of warmMutations) {
        testDb.prepare(m.sql).run()
        const res = await syncGraphOnce({ database: testDb, graphStore: store, env })
        assert.equal(res.ok, true, `warm ${m.label}: sync failed`)
        assert.equal(res.noop, false, `warm ${m.label}: must not be noop`)
        assert.equal(res.upserted, 1, `warm ${m.label}: must re-upsert only mat-1 (no updated_at tie storm), got ${res.upserted}`)
        await m.verify(store)
      }

      // 3. Cold start (reopen store from disk — no in-process baseline): test text, price, edge-attr, and scalar mutations WITHOUT bumping updated_at
      const coldMutations = [
        { label: 'cold-name-desc', sql: "UPDATE services SET name = 'Cold Name', description = 'Cold Desc' WHERE id = 'mat-1'", verify: async (s) => assert.deepEqual(await s.query("MATCH (e:Endpoint {id: 'mat-1'}) RETURN e.name AS n, e.description AS d"), [{ n: 'Cold Name', d: 'Cold Desc' }]) },
        { label: 'cold-price', sql: "UPDATE services SET price_usd = 0.77, price_sats = 777 WHERE id = 'mat-1'", verify: async (s) => { const r = (await s.query("MATCH (e:Endpoint {id: 'mat-1'}) RETURN e.price_usd AS u, e.price_sats AS s"))[0]; assert.equal(r.u, 0.77); assert.equal(Number(r.s), 777) } },
        { label: 'cold-provider', sql: "UPDATE services SET provider = 'MatProvCold' WHERE id = 'mat-1'", verify: async (s) => assert.deepEqual(await s.query("MATCH (p:Provider)-[:OPERATES]->(e:Endpoint {id: 'mat-1'}) RETURN p.name AS v"), [{ v: 'MatProvCold' }]) },
        { label: 'cold-payment-net-asset', sql: "UPDATE services SET payment_network = 'Tempo', payment_asset = 'OUSD' WHERE id = 'mat-1'", verify: async (s) => assert.ok((await s.query("MATCH (e:Endpoint {id: 'mat-1'})-[r:ACCEPTS]->(:Rail) RETURN r.network AS n, r.asset AS a")).every((r) => r.n === 'Tempo' && r.a === 'OUSD')) },
        { label: 'cold-url-host-proto', sql: "UPDATE services SET url = 'https://mat1-cold.example/v3', hostname = 'mat1-cold.example', protocol = 'MPP' WHERE id = 'mat-1'", verify: async (s) => assert.deepEqual(await s.query("MATCH (e:Endpoint {id: 'mat-1'}) RETURN e.url AS u, e.hostname AS h, e.protocol AS p"), [{ u: 'https://mat1-cold.example/v3', h: 'mat1-cold.example', p: 'MPP' }]) },
      ]

      for (const m of coldMutations) {
        await store.close()
        testDb.prepare(m.sql).run()
        store = createGraphStore({ dbPath: graphPath, bufferPoolMb: 64, env })
        const res = await syncGraphOnce({ database: testDb, graphStore: store, env })
        assert.equal(res.ok, true, `${m.label}: sync failed`)
        assert.equal(res.noop, false, `${m.label}: must not be noop`)
        assert.equal(res.upserted, 1, `${m.label}: cold start must re-upsert only mat-1 (no updated_at tie storm), got ${res.upserted}`)
        await m.verify(store)
      }
    } finally {
      if (store && !store.closed) await store.close()
      testDb.close()
    }
  })
})

describe('LadybugDB file lifecycle: stale-temp-file recovery and size-gated compaction (#580)', () => {
  const tempDirs = []
  after(async () => {
    stopGraphSyncScheduler()
    resetGraphSyncShutdown()
    await closeManagedGraphStore()
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  async function queryAllSixLabelCounts(store) {
    const labels = ['Endpoint', 'Capability', 'Host', 'Outcome', 'Provider', 'Rail']
    const counts = {}
    for (const label of labels) {
      const rows = await store.query(`MATCH (n:${label}) RETURN count(n) AS cnt`)
      counts[label] = Number(rows[0]?.cnt ?? 0)
    }
    const fbRows = await store.query('MATCH ()-[r:FALLBACK_FOR]->() RETURN count(r) AS cnt')
    counts.FALLBACK_FOR = Number(fbRows[0]?.cnt ?? 0)
    return counts
  }

  function seedSixLabelCatalog(testDb) {
    insertService(testDb, {
      id: 'c580-1',
      url: 'https://alpha580.example/v1/price',
      protocol: 'both',
      provider: 'AlphaProv',
      category: 'finance/pricing',
      price_usd: 0.01,
      price_sats: 10,
      payment_network: 'Lightning',
      payment_asset: 'BTC',
      health_status: 'healthy',
      domain_verified: 1,
      updated_at: '2026-12-01 10:00:00',
    })
    insertService(testDb, {
      id: 'c580-2',
      url: 'https://beta580.example/v1/price',
      protocol: 'x402',
      provider: 'BetaProv',
      category: 'finance/pricing',
      price_usd: 0.02,
      payment_network: 'Base',
      payment_asset: 'USDC',
      health_status: 'healthy',
      updated_at: '2026-12-01 10:00:00',
    })
    insertService(testDb, {
      id: 'c580-3',
      url: 'https://gamma580.example/v1/chat',
      protocol: 'MPP',
      provider: 'GammaProv',
      category: 'ai/chat',
      health_status: 'healthy',
      updated_at: '2026-12-01 10:00:00',
    })
    testDb.prepare(
      "INSERT INTO endpoint_capabilities (service_id, capability_slug, confidence, source) VALUES ('c580-1', 'btc-oracle', 0.95, 'explicit')"
    ).run()
    testDb.prepare(
      "INSERT INTO fallback_edges (from_service_id, to_service_id, capability_slug, priority, source) VALUES ('c580-1', 'c580-2', 'finance-pricing', 5, 'manual')"
    ).run()
    testDb.prepare(`
      INSERT INTO router_outcomes (id, resolution_seq, service_id, rail, network, route, delivered, latency_ms, settled_sats, charged_usd, loss_sats, failure_reason, resolved_at)
      VALUES
        (1, 1, 'c580-1', 'L402', 'Lightning', 'direct', 1, 75, 10, 0.01, 0, NULL, '2026-12-01T10:01:00Z'),
        (2, 2, 'c580-2', 'x402', 'Base', 'direct', 1, 90, NULL, 0.02, 0, NULL, '2026-12-01T10:02:00Z')
    `).run()
  }

  it('isRecoverableCorruptionError matches stale temp-file Database ID errors while rejecting lock contention and GRAPH_SYNC_ABORTED', () => {
    const staleTmpErr = new Error(
      "Runtime exception: Database ID for temporary file '/data/graph.lbug.pinned.tmp' does not match the current database."
    )
    assert.equal(isLockContentionError(staleTmpErr), false)
    assert.equal(isRecoverableCorruptionError(staleTmpErr), true)

    const lockErr = new Error(
      'IO exception: Could not set lock on file /data/graph.lbug (Lock is held by PID 1234) (Error: Resource temporarily unavailable)'
    )
    assert.equal(isLockContentionError(lockErr), true)
    assert.equal(isRecoverableCorruptionError(lockErr), false)

    const abortedErr = Object.assign(
      new Error("Database ID for temporary file '/data/graph.lbug.pinned.tmp' does not match the current database."),
      { code: 'GRAPH_SYNC_ABORTED' }
    )
    assert.equal(isRecoverableCorruptionError(abortedErr), false)
  })

  it('readGraphSyncConfig().compactMinBytes parses valid byte thresholds including >= 2 GiB and defaults invalid/blank values to 1 GiB', () => {
    assert.equal(DEFAULT_GRAPH_COMPACT_MIN_BYTES, 1073741824)
    assert.equal(readGraphSyncConfig({}).compactMinBytes, 1073741824)

    for (const bad of [
      undefined,
      null,
      '',
      '   ',
      '-1',
      '1.5',
      'abc',
      String(Number.MAX_SAFE_INTEGER + 1),
      '999999999999999999999',
    ]) {
      assert.equal(
        readGraphSyncConfig({ GRAPH_COMPACT_MIN_BYTES: bad }).compactMinBytes,
        1073741824,
        `Expected ${JSON.stringify(bad)} to fall back to 1073741824`
      )
    }

    assert.equal(readGraphSyncConfig({ GRAPH_COMPACT_MIN_BYTES: '0' }).compactMinBytes, 0)
    assert.equal(readGraphSyncConfig({ GRAPH_COMPACT_MIN_BYTES: 0 }).compactMinBytes, 0)
    assert.equal(readGraphSyncConfig({ GRAPH_COMPACT_MIN_BYTES: ' 0 ' }).compactMinBytes, 0)
    assert.equal(readGraphSyncConfig({ GRAPH_COMPACT_MIN_BYTES: '2147483648' }).compactMinBytes, 2147483648)
    assert.equal(readGraphSyncConfig({ GRAPH_COMPACT_MIN_BYTES: '3221225472' }).compactMinBytes, 3221225472)
  })

  it('getGraphStoreSizeBytes and shouldCompactGraphStore handle files, directories with symlinks, ENOENT, memory URIs, and disabled config', () => {
    const dir = makeTempDir('402index-size-580-')
    const externalDir = makeTempDir('402index-size-ext-580-')
    tempDirs.push(dir, externalDir)

    assert.equal(getGraphStoreSizeBytes(undefined), 0)
    assert.equal(getGraphStoreSizeBytes(null), 0)
    assert.equal(getGraphStoreSizeBytes(''), 0)
    assert.equal(getGraphStoreSizeBytes(':memory:'), 0)
    assert.equal(getGraphStoreSizeBytes('file::memory:?cache=shared'), 0)
    assert.equal(getGraphStoreSizeBytes('FILE::MEMORY:'), 0)
    assert.equal(getGraphStoreSizeBytes(join(dir, 'nonexistent.lbug')), 0)

    const regularFile = join(dir, 'graph.lbug')
    writeFileSync(regularFile, Buffer.alloc(1234))
    assert.equal(getGraphStoreSizeBytes(regularFile), 1234)

    const externalFile = join(externalDir, 'huge.bin')
    writeFileSync(externalFile, Buffer.alloc(99_999))
    const topSymlink = join(dir, 'link.lbug')
    symlinkSync(externalFile, topSymlink)
    assert.equal(getGraphStoreSizeBytes(topSymlink), 0)

    const storeDir = join(dir, 'dir-store.lbug')
    mkdirSync(join(storeDir, 'nested'), { recursive: true })
    writeFileSync(join(storeDir, 'data.kz'), Buffer.alloc(400))
    writeFileSync(join(storeDir, 'nested', 'metadata.kz'), Buffer.alloc(600))
    symlinkSync(externalFile, join(storeDir, 'outside-link.tmp'))
    assert.equal(getGraphStoreSizeBytes(storeDir), 1000)

    assert.equal(shouldCompactGraphStore(regularFile, { GRAPH_COMPACT_MIN_BYTES: '1234' }), true)
    assert.equal(shouldCompactGraphStore(regularFile, { GRAPH_COMPACT_MIN_BYTES: '1235' }), false)
    assert.equal(shouldCompactGraphStore(regularFile, { GRAPH_COMPACT_MIN_BYTES: '100' }, { sizeBytes: 50 }), false)
    assert.equal(shouldCompactGraphStore(regularFile, { GRAPH_COMPACT_MIN_BYTES: '100' }, { sizeBytes: 100 }), true)
    assert.equal(shouldCompactGraphStore(regularFile, { GRAPH_COMPACT_MIN_BYTES: '0' }), false)
    assert.equal(shouldCompactGraphStore(regularFile, { GRAPH_COMPACT_MIN_BYTES: '100' }, { isManaged: false }), false)
    assert.equal(shouldCompactGraphStore(regularFile, { GRAPH_COMPACT_MIN_BYTES: '100' }, { willRunFullReconcile: false }), false)
    assert.equal(shouldCompactGraphStore(':memory:', { GRAPH_COMPACT_MIN_BYTES: '1' }, { sizeBytes: 9999 }), false)
    assert.equal(shouldCompactGraphStore('file::memory:?cache=shared', { GRAPH_COMPACT_MIN_BYTES: '1' }, { sizeBytes: 9999 }), false)
    assert.equal(shouldCompactGraphStore('', { GRAPH_COMPACT_MIN_BYTES: '1' }, { sizeBytes: 9999 }), false)
  })

  it('recovers real on-disk stores from open-failure and projection-failure stale-temp-file errors and removes planted sidecars', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const dir = makeTempDir('402index-stale-tmp-580-')
    tempDirs.push(dir)
    const graphPath = join(dir, 'graph.lbug')
    const testDb = createTestSqliteDb()
    const env = {
      GRAPH_ENABLED: 'true',
      GRAPH_DB_PATH: graphPath,
      GRAPH_BUFFER_POOL_MB: '32',
      GRAPH_COMPACT_MIN_BYTES: '0',
    }
    const staleErrMsg = `Runtime exception: Database ID for temporary file '${graphPath}.pinned.tmp' does not match the current database.`

    try {
      seedSixLabelCatalog(testDb)
      const init = await syncGraphOnce({ database: testDb, env, forceFull: true })
      assert.equal(init.ok, true)
      assert.equal(init.endpoints, 3)

      const plantSidecars = () => {
        writeFileSync(`${graphPath}.pinned.tmp`, 'stale-pinned')
        writeFileSync(`${graphPath}.pk_validator.7.tmp`, 'stale-pkv')
        writeFileSync(`${graphPath}.wal.checkpoint`, 'stale-wal-ckpt')
      }

      const warns = []
      const origWarn = console.warn
      console.warn = (...args) => warns.push(args.join(' '))
      try {
        // Case 1: Open-failure stale-temp-file error
        await closeManagedGraphStore()
        plantSidecars()
        let openThrowsLeft = 1
        let openRebuildCalls = 0
        const openRes = await syncGraphOnce({
          database: testDb,
          env,
          createStoreFn: (opts) => {
            if (openThrowsLeft > 0) {
              openThrowsLeft -= 1
              throw new Error(staleErrMsg)
            }
            return createGraphStore(opts)
          },
          rebuildStoreFn: async (dbPath, opts) => {
            openRebuildCalls += 1
            return rebuildGraphStore(dbPath, opts)
          },
        })
        assert.equal(openRes.ok, true)
        assert.equal(openRes.full, true)
        assert.equal(openRes.endpoints, 3)
        assert.equal(openRebuildCalls, 1)
        assert.ok(
          warns.some((w) => w.includes('Managed store open failed')),
          'Case 1 must exercise the open-failure recovery branch'
        )
        assert.equal(existsSync(`${graphPath}.pinned.tmp`), false)
        assert.equal(existsSync(`${graphPath}.pk_validator.7.tmp`), false)
        assert.equal(existsSync(`${graphPath}.wal.checkpoint`), false)

        // Case 2: Projection-failure stale-temp-file error (after ensureManagedStore + applySchema succeed)
        warns.length = 0
        await closeManagedGraphStore()
        let projThrowsLeft = 1
        let projRebuildCalls = 0
        const projRes = await syncGraphOnce({
          database: testDb,
          env,
          forceFull: true,
          createStoreFn: (opts) => {
            const realStore = createGraphStore(opts)
            let schemaApplied = false
            const origApplySchema = realStore.applySchema.bind(realStore)
            realStore.applySchema = async () => {
              const r = await origApplySchema()
              schemaApplied = true
              plantSidecars()
              return r
            }
            const origBarrier = realStore.withWriteBarrier.bind(realStore)
            realStore.withWriteBarrier = async (fn, barrierOpts) => {
              if (schemaApplied && projThrowsLeft > 0) {
                projThrowsLeft -= 1
                throw new Error(staleErrMsg)
              }
              return origBarrier(fn, barrierOpts)
            }
            return realStore
          },
          rebuildStoreFn: async (dbPath, opts) => {
            projRebuildCalls += 1
            return rebuildGraphStore(dbPath, opts)
          },
        })
        assert.equal(projRes.ok, true)
        assert.equal(projRes.full, true)
        assert.equal(projRes.endpoints, 3)
        assert.equal(projRebuildCalls, 1)
        assert.ok(
          warns.some((w) => w.includes('Corruption/IO error during sync')),
          'Case 2 must exercise the projection-failure recovery branch'
        )
        assert.equal(existsSync(`${graphPath}.pinned.tmp`), false)
        assert.equal(existsSync(`${graphPath}.pk_validator.7.tmp`), false)
        assert.equal(existsSync(`${graphPath}.wal.checkpoint`), false)
      } finally {
        console.warn = origWarn
      }
    } finally {
      await closeManagedGraphStore()
      testDb.close()
    }
  })

  it('compacts managed on-disk store on forceFull and elapsed watermark with zero DETACH DELETE, rebuilding telemetry, single compaction log, and 6-label parity', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const dir = makeTempDir('402index-compact-580-')
    tempDirs.push(dir)
    const graphPath = join(dir, 'graph.lbug')
    const testDb = createTestSqliteDb()
    const baseEnv = { GRAPH_ENABLED: 'true', GRAPH_DB_PATH: graphPath, GRAPH_BUFFER_POOL_MB: '32' }

    const logs = []
    const origLog = console.log
    console.log = (...args) => {
      logs.push(args.join(' '))
    }

    try {
      seedSixLabelCatalog(testDb)

      // Baseline in-place full reconcile (compaction disabled) to capture exact 6-label reference counts
      const baselineRes = await syncGraphOnce({
        database: testDb,
        env: { ...baseEnv, GRAPH_COMPACT_MIN_BYTES: '0' },
        forceFull: true,
      })
      assert.equal(baselineRes.ok, true)
      const { store: baselineStore } = getReadableGraphStore(baseEnv)
      assert.ok(baselineStore)
      const expectedCounts = await queryAllSixLabelCounts(baselineStore)
      assert.ok(expectedCounts.Endpoint === 3)
      assert.ok(expectedCounts.Capability >= 2)
      assert.ok(expectedCounts.Host === 3)
      assert.ok(expectedCounts.Outcome === 2)
      assert.ok(expectedCounts.Provider === 3)
      assert.ok(expectedCounts.Rail === 3)
      assert.ok(expectedCounts.FALLBACK_FOR >= 1)

      const compactEnv = { ...baseEnv, GRAPH_COMPACT_MIN_BYTES: '1' }

      async function runAndVerifyCompaction(label, syncOpts) {
        logs.length = 0
        let rebuildCalls = 0
        const executedCypher = []
        let stateDuringRebuild = null
        let stateDuringProjection = null

        const res = await syncGraphOnce({
          database: testDb,
          env: compactEnv,
          ...syncOpts,
          rebuildStoreFn: async (dbPath, opts) => {
            rebuildCalls += 1
            stateDuringRebuild = {
              ready: getPublicGraphStatus(compactEnv).ready,
              readable: getReadableGraphStore(compactEnv),
            }
            const realRebuilt = await rebuildGraphStore(dbPath, opts)
            const origBarrier = realRebuilt.withWriteBarrier.bind(realRebuilt)
            realRebuilt.withWriteBarrier = async (fn, barrierOpts) => {
              if (!stateDuringProjection) {
                stateDuringProjection = {
                  ready: getPublicGraphStatus(compactEnv).ready,
                  readable: getReadableGraphStore(compactEnv),
                }
              }
              return origBarrier(async (tx) => {
                const wrappedTx = {
                  query: (cypher, params) => tx.query(cypher, params),
                  exec: (cypher, params) => {
                    executedCypher.push(cypher)
                    return tx.exec(cypher, params)
                  },
                }
                return fn(wrappedTx)
              }, barrierOpts)
            }
            return realRebuilt
          },
        })

        assert.equal(res.ok, true, `${label}: sync must succeed`)
        assert.equal(res.full, true, `${label}: must run full reconcile`)
        assert.equal(rebuildCalls, 1, `${label}: must call rebuildGraphStore exactly once`)
        assert.equal(
          executedCypher.some((c) => /DETACH\s+DELETE/i.test(c)),
          false,
          `${label}: compaction must execute zero DETACH DELETE statements`
        )
        assert.equal(stateDuringRebuild?.ready, false, `${label}: telemetry.ready must be false during rebuild`)
        assert.deepEqual(stateDuringRebuild?.readable, { store: null, reason: 'graph-rebuilding' })
        assert.equal(stateDuringProjection?.ready, false, `${label}: telemetry.ready must be false during projection`)
        assert.deepEqual(stateDuringProjection?.readable, { store: null, reason: 'graph-rebuilding' })

        assert.equal(getPublicGraphStatus(compactEnv).ready, true, `${label}: telemetry.ready must be true after compaction`)
        const liveReadable = getReadableGraphStore(compactEnv)
        assert.ok(liveReadable.store, `${label}: store must be readable after compaction`)
        assert.equal(liveReadable.reason, null)

        const compactLogs = logs.filter((l) => l.startsWith('[graph-sync] Compacted graph store '))
        assert.equal(compactLogs.length, 1, `${label}: expected exactly 1 compaction log, got ${compactLogs.length}`)
        assert.match(
          compactLogs[0],
          new RegExp(`^\\[graph-sync\\] Compacted graph store ${graphPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: \\d+ -> \\d+ bytes in \\d+ms$`)
        )

        const doneLogs = logs.filter((l) => l.startsWith('[graph-sync] Done '))
        assert.equal(doneLogs.length, 1, `${label}: expected unchanged [graph-sync] Done log`)

        const actualCounts = await queryAllSixLabelCounts(liveReadable.store)
        assert.deepEqual(actualCounts, expectedCounts, `${label}: 6-label counts must match in-place full reconcile`)
      }

      // Case 1: Explicit forceFull: true
      await runAndVerifyCompaction('forceFull', { forceFull: true })

      // Case 2: Elapsed WATERMARK_FULL_SYNC_AT (> 24h ago) without forceFull
      const elapsedIso = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()
      testDb.prepare("UPDATE sync_state SET value = ? WHERE key = 'graph_last_full_sync_at'").run(elapsedIso)
      await runAndVerifyCompaction('elapsed-watermark', {})
    } finally {
      console.log = origLog
      await closeManagedGraphStore()
      testDb.close()
    }
  })

  it('enforces compaction guard cases: newly created store, active lock, disabled/below-threshold, incremental, injected, :memory:, shutdown abort, errors, and null rebuild', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const dir = makeTempDir('402index-guards-580-')
    tempDirs.push(dir)
    const graphPath = join(dir, 'graph.lbug')
    const testDb = createTestSqliteDb()
    const baseEnv = { GRAPH_ENABLED: 'true', GRAPH_DB_PATH: graphPath, GRAPH_BUFFER_POOL_MB: '32' }

    const logs = []
    const origLog = console.log
    const origErr = console.error
    console.log = (...args) => logs.push(args.join(' '))
    console.error = () => {}

    try {
      seedSixLabelCatalog(testDb)

      // 1. Newly created store must NOT be double-rebuilt even when GRAPH_COMPACT_MIN_BYTES=1 and forceFull=true
      let rebuildCalls = 0
      const spyRebuild = async (dbPath, opts) => {
        rebuildCalls += 1
        return rebuildGraphStore(dbPath, opts)
      }
      const createdRes = await syncGraphOnce({
        database: testDb,
        env: { ...baseEnv, GRAPH_COMPACT_MIN_BYTES: '1' },
        forceFull: true,
        rebuildStoreFn: spyRebuild,
      })
      assert.equal(createdRes.ok, true)
      assert.equal(rebuildCalls, 0, 'Newly created store must not immediately trigger compaction rebuild')
      assert.equal(logs.some((l) => l.includes('Compacted graph store')), false)

      // 2. GRAPH_COMPACT_MIN_BYTES=0 skips compaction and runs normal in-place full reconcile
      logs.length = 0
      const disabledRes = await syncGraphOnce({
        database: testDb,
        env: { ...baseEnv, GRAPH_COMPACT_MIN_BYTES: '0' },
        forceFull: true,
        rebuildStoreFn: spyRebuild,
      })
      assert.equal(disabledRes.ok, true)
      assert.equal(rebuildCalls, 0)
      assert.equal(logs.some((l) => l.includes('Compacted graph store')), false)

      // 3. Below-threshold store skips compaction
      logs.length = 0
      const belowRes = await syncGraphOnce({
        database: testDb,
        env: { ...baseEnv, GRAPH_COMPACT_MIN_BYTES: String(10 * 1024 * 1024 * 1024) },
        forceFull: true,
        rebuildStoreFn: spyRebuild,
      })
      assert.equal(belowRes.ok, true)
      assert.equal(rebuildCalls, 0)
      assert.equal(logs.some((l) => l.includes('Compacted graph store')), false)

      // 4. Incremental tick (fresh watermark, forceFull=false) skips compaction even with threshold=1
      logs.length = 0
      testDb.prepare("UPDATE services SET health_status = 'degraded' WHERE id = 'c580-1'").run()
      const incRes = await syncGraphOnce({
        database: testDb,
        env: { ...baseEnv, GRAPH_COMPACT_MIN_BYTES: '1' },
        rebuildStoreFn: spyRebuild,
      })
      assert.equal(incRes.ok, true)
      assert.equal(incRes.full, false)
      assert.equal(rebuildCalls, 0)
      assert.equal(logs.some((l) => l.includes('Compacted graph store')), false)

      // 5. Injected graphStore never compacts
      logs.length = 0
      const injectedStore = createGraphStore({ dbPath: ':memory:', bufferPoolMb: 32, env: baseEnv })
      try {
        await injectedStore.applySchema()
        const injRes = await syncGraphOnce({
          database: testDb,
          graphStore: injectedStore,
          env: { ...baseEnv, GRAPH_COMPACT_MIN_BYTES: '1' },
          forceFull: true,
          rebuildStoreFn: spyRebuild,
        })
        assert.equal(injRes.ok, true)
        assert.equal(rebuildCalls, 0)
        assert.equal(logs.some((l) => l.includes('Compacted graph store')), false)
      } finally {
        await injectedStore.close()
      }

      // 6. Managed :memory: store never compacts
      logs.length = 0
      await closeManagedGraphStore()
      const memEnv = { GRAPH_ENABLED: 'true', GRAPH_DB_PATH: ':memory:', GRAPH_BUFFER_POOL_MB: '32', GRAPH_COMPACT_MIN_BYTES: '1' }
      await syncGraphOnce({ database: testDb, env: memEnv, forceFull: true, rebuildStoreFn: spyRebuild })
      const memRes = await syncGraphOnce({ database: testDb, env: memEnv, forceFull: true, rebuildStoreFn: spyRebuild })
      assert.equal(memRes.ok, true)
      assert.equal(rebuildCalls, 0)
      assert.equal(logs.some((l) => l.includes('Compacted graph store')), false)

      // 7. Active child-process lock still fails without unlinking graph.lbug even with GRAPH_COMPACT_MIN_BYTES=1 and forceFull=true
      await closeManagedGraphStore()
      const { spawn } = await import('node:child_process')
      const holderScript = `
        import { createGraphStore } from './src/graph/ladybug.js';
        const s = createGraphStore({ dbPath: ${JSON.stringify(graphPath)}, bufferPoolMb: 32, env: { GRAPH_ENABLED: 'true' } });
        await s.query('MATCH (e:Endpoint) RETURN count(e) AS c');
        console.log('LOCK_HELD');
        setInterval(() => {}, 60_000);
      `
      const holder = spawn(process.execPath, ['--input-type=module', '-e', holderScript], {
        cwd: ROOT,
        env: { ...process.env, GRAPH_ENABLED: 'true' },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      try {
        await new Promise((resolveReady, rejectReady) => {
          const timer = setTimeout(() => rejectReady(new Error('lock holder timed out')), 10_000)
          holder.stdout.on('data', (chunk) => {
            if (String(chunk).includes('LOCK_HELD')) {
              clearTimeout(timer)
              resolveReady()
            }
          })
          holder.once('exit', (code) => {
            clearTimeout(timer)
            rejectReady(new Error(`lock holder exited early with ${code}`))
          })
        })
        const bytesBefore = readFileSync(graphPath)
        const lockRes = await syncGraphOnce({
          database: testDb,
          env: { ...baseEnv, GRAPH_COMPACT_MIN_BYTES: '1' },
          forceFull: true,
          rebuildStoreFn: spyRebuild,
        })
        assert.equal(lockRes.ok, false)
        assert.match(lockRes.error, /lock|resource temporarily unavailable/i)
        assert.equal(rebuildCalls, 0)
        assert.equal(existsSync(graphPath), true)
        assert.equal(readFileSync(graphPath).equals(bytesBefore), true, 'Lock contention must not modify graph.lbug bytes')
      } finally {
        if (holder.exitCode === null && holder.signalCode === null) {
          holder.kill('SIGKILL')
          await new Promise((r) => holder.once('exit', r))
        }
      }

      // 8a. Shutdown abort BEFORE closeManagedGraphStore during compaction leaves graph.lbug intact
      await closeManagedGraphStore()
      const inodeBeforeAbort = lstatSync(graphPath).ino
      const preCloseAbortRes = await syncGraphOnce({
        database: testDb,
        env: { ...baseEnv, GRAPH_COMPACT_MIN_BYTES: '1' },
        forceFull: true,
        createStoreFn: (opts) => {
          const realStore = createGraphStore(opts)
          const origApplySchema = realStore.applySchema.bind(realStore)
          realStore.applySchema = async () => {
            const r = await origApplySchema()
            requestGraphSyncShutdown()
            return r
          }
          return realStore
        },
        rebuildStoreFn: spyRebuild,
      })
      resetGraphSyncShutdown()
      assert.equal(preCloseAbortRes.ok, false)
      assert.equal(preCloseAbortRes.aborted, true)
      assert.equal(rebuildCalls, 0, 'Shutdown abort before close must not call rebuildStoreFn')
      assert.equal(existsSync(graphPath), true)
      assert.equal(lstatSync(graphPath).ino, inodeBeforeAbort, 'Shutdown abort before close must not unlink graph.lbug')

      // 8b. Shutdown abort AFTER closeManagedGraphStore (right before rebuildStoreFn) leaves graph.lbug intact
      await closeManagedGraphStore()
      const inodeBeforePostCloseAbort = lstatSync(graphPath).ino
      const abortRes = await syncGraphOnce({
        database: testDb,
        env: { ...baseEnv, GRAPH_COMPACT_MIN_BYTES: '1' },
        forceFull: true,
        createStoreFn: (opts) => {
          const realStore = createGraphStore(opts)
          const origClose = realStore.close.bind(realStore)
          realStore.close = async () => {
            await origClose()
            requestGraphSyncShutdown()
          }
          return realStore
        },
        rebuildStoreFn: spyRebuild,
      })
      resetGraphSyncShutdown()
      assert.equal(abortRes.ok, false)
      assert.equal(abortRes.aborted, true)
      assert.equal(rebuildCalls, 0, 'Shutdown abort before rebuild must not unlink or call rebuildStoreFn')
      assert.equal(existsSync(graphPath), true)
      assert.equal(lstatSync(graphPath).ino, inodeBeforePostCloseAbort, 'Shutdown abort after close must not unlink graph.lbug')

      // 9. Rebuild error during compaction: single rebuild attempt, no compaction log, ready === false
      logs.length = 0
      await closeManagedGraphStore()
      let errRebuildCalls = 0
      const rebuildErrRes = await syncGraphOnce({
        database: testDb,
        env: { ...baseEnv, GRAPH_COMPACT_MIN_BYTES: '1' },
        forceFull: true,
        rebuildStoreFn: async () => {
          errRebuildCalls += 1
          throw new Error('IO exception: synthetic compaction rebuild failure')
        },
      })
      assert.equal(rebuildErrRes.ok, false)
      assert.equal(errRebuildCalls, 1, 'Compaction rebuild error must NOT trigger a second rebuild')
      assert.equal(logs.some((l) => l.includes('Compacted graph store')), false)
      assert.equal(getPublicGraphStatus(baseEnv).ready, false)
      assert.equal(getReadableGraphStore(baseEnv).reason, 'graph-unavailable')

      // 10. Projection error during compaction: single rebuild attempt, no compaction log, ready === false
      logs.length = 0
      await closeManagedGraphStore()
      let projErrRebuildCalls = 0
      const projErrRes = await syncGraphOnce({
        database: testDb,
        env: { ...baseEnv, GRAPH_COMPACT_MIN_BYTES: '1' },
        forceFull: true,
        rebuildStoreFn: async (dbPath, opts) => {
          projErrRebuildCalls += 1
          const realRebuilt = await rebuildGraphStore(dbPath, opts)
          realRebuilt.withWriteBarrier = async () => {
            throw new Error(`Runtime exception: Database ID for temporary file '${graphPath}.pinned.tmp' does not match the current database.`)
          }
          return realRebuilt
        },
      })
      assert.equal(projErrRes.ok, false)
      assert.equal(projErrRebuildCalls, 1, 'Compaction projection error must NOT trigger a second rebuild')
      assert.equal(logs.some((l) => l.includes('Compacted graph store')), false)
      assert.equal(getPublicGraphStatus(baseEnv).ready, false)
      assert.equal(getReadableGraphStore(baseEnv).reason, 'graph-unavailable')

      // 11. null return from rebuildStoreFn during compaction degrades cleanly to skipped/unavailable
      logs.length = 0
      await closeManagedGraphStore()
      let nullRebuildCalls = 0
      const nullRes = await syncGraphOnce({
        database: testDb,
        env: { ...baseEnv, GRAPH_COMPACT_MIN_BYTES: '1' },
        forceFull: true,
        rebuildStoreFn: async () => {
          nullRebuildCalls += 1
          return null
        },
      })
      assert.deepEqual(nullRes, { ok: true, skipped: true, reason: 'unavailable' })
      assert.equal(nullRebuildCalls, 1)
      assert.equal(logs.some((l) => l.includes('Compacted graph store')), false)
      assert.equal(getPublicGraphStatus(baseEnv).ready, false)
      assert.equal(getReadableGraphStore(baseEnv).reason, 'graph-unavailable')
    } finally {
      resetGraphSyncShutdown()
      console.log = origLog
      console.error = origErr
      await closeManagedGraphStore()
      testDb.close()
    }
  })
})
