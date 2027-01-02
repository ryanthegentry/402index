import { describe, it, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'

import db, {
  ensureGraphTablesSchema,
  ensureRouterOutcomesSchema,
} from '../src/db.js'
import { ensureQuarantineSchema } from '../src/services/visibility.js'
import { ensureSchedulerEvents } from '../src/services/scheduler-events.js'
import { LADYBUG_AVAILABLE, createGraphStore } from '../src/graph/ladybug.js'
import {
  syncGraphOnce,
  closeManagedGraphStore,
  getPublicGraphStatus,
  getReadableGraphStore,
  isGraphSearchEnabled,
} from '../src/graph/sync.js'
import {
  queryGraphServiceRanking,
  discoverServicesV2,
  getCapabilityRoutes,
  getServiceFallbacks,
  clearDiscoveryCache,
} from '../src/queries/graph-search.js'
import { openapiSpec } from '../src/openapi.js'
import { buildServiceQuery, queryServices, queryServicesHybrid } from '../src/queries/services.js'
import { startServer, stopServer } from './helpers/server.js'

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

function createMinimalSqliteDb() {
  const testDb = new Database(':memory:')
  testDb.exec(`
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
      health_status TEXT DEFAULT 'unknown',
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
      is_template INTEGER,
      is_demo INTEGER,
      verified INTEGER DEFAULT 0,
      domain_verified INTEGER DEFAULT 0,
      status TEXT DEFAULT 'active',
      provider_deleted INTEGER DEFAULT 0,
      hostname TEXT,
      contact_email TEXT
    );
  `)
  ensureQuarantineSchema(testDb)
  return testDb
}

function createFullTestSqliteDb() {
  const testDb = createMinimalSqliteDb()
  testDb.exec(`
    CREATE TABLE sync_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `)
  ensureSchedulerEvents(testDb)
  ensureRouterOutcomesSchema(testDb)
  ensureGraphTablesSchema(testDb)
  return testDb
}

function insertSvc(database, overrides = {}) {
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
      featured, health_status, latency_p50_ms, reliability_score,
      http_method, x402_payment_valid, lnget_compatible,
      is_template, is_demo, verified, domain_verified,
      status, provider_deleted, hostname, contact_email
    ) VALUES (
      @id, @name, @description, @url, @protocol, @price_sats, @price_usd,
      @payment_asset, @payment_network, @category, @provider, @source,
      @featured, @health_status, @latency_p50_ms, @reliability_score,
      @http_method, @x402_payment_valid, @lnget_compatible,
      @is_template, @is_demo, @verified, @domain_verified,
      @status, @provider_deleted, @hostname, @contact_email
    )
  `).run({
    id,
    name: overrides.name ?? `Service ${id}`,
    description: overrides.description ?? 'Test endpoint description',
    url,
    protocol: overrides.protocol ?? 'L402',
    price_sats: overrides.price_sats ?? 100,
    price_usd: overrides.price_usd === undefined ? 0.05 : overrides.price_usd,
    payment_asset: overrides.payment_asset ?? 'BTC',
    payment_network: overrides.payment_network ?? 'lightning',
    category: overrides.category === undefined ? 'finance/pricing' : overrides.category,
    provider: overrides.provider ?? `Provider ${id}`,
    source: overrides.source ?? 'bazaar',
    featured: overrides.featured ?? 0,
    health_status: overrides.health_status ?? 'healthy',
    latency_p50_ms: overrides.latency_p50_ms === undefined ? 120 : overrides.latency_p50_ms,
    reliability_score: overrides.reliability_score === undefined ? 90 : overrides.reliability_score,
    http_method: overrides.http_method ?? 'GET',
    x402_payment_valid: overrides.x402_payment_valid ?? null,
    lnget_compatible: overrides.lnget_compatible ?? null,
    is_template: overrides.is_template === undefined ? 0 : overrides.is_template,
    is_demo: overrides.is_demo === undefined ? 0 : overrides.is_demo,
    verified: overrides.verified ?? 0,
    domain_verified: overrides.domain_verified ?? 0,
    status: overrides.status ?? 'active',
    provider_deleted: overrides.provider_deleted ?? 0,
    hostname,
    contact_email: overrides.contact_email ?? 'secret-owner@private.example',
  })
  return id
}

function insertOutcome(database, overrides = {}) {
  const id = overrides.id ?? Math.floor(Math.random() * 1_000_000) + 1
  database.prepare(`
    INSERT INTO router_outcomes (
      id, resolution_seq, service_id, rail, network, route,
      delivered, latency_ms, settled_sats, charged_usd, loss_sats, failure_reason, resolved_at
    ) VALUES (
      @id, @resolution_seq, @service_id, @rail, @network, @route,
      @delivered, @latency_ms, @settled_sats, @charged_usd, @loss_sats, @failure_reason, datetime('now')
    )
  `).run({
    id,
    resolution_seq: overrides.resolution_seq ?? id,
    service_id: overrides.service_id,
    rail: overrides.rail ?? 'L402',
    network: overrides.network ?? 'lightning',
    route: overrides.route ?? 'direct',
    delivered: overrides.delivered ?? 1,
    latency_ms: overrides.latency_ms ?? 80,
    settled_sats: overrides.settled_sats ?? 100,
    charged_usd: overrides.charged_usd ?? 0.05,
    loss_sats: overrides.loss_sats ?? 0,
    failure_reason: overrides.failure_reason ?? null,
  })
}

describe('getReadableGraphStore and isGraphSearchEnabled', () => {
  after(async () => {
    await closeManagedGraphStore()
  })

  it('evaluates isGraphSearchEnabled dynamically per env object', () => {
    assert.equal(isGraphSearchEnabled({}), false)
    assert.equal(isGraphSearchEnabled({ GRAPH_SEARCH_ENABLED: 'false' }), false)
    assert.equal(isGraphSearchEnabled({ GRAPH_SEARCH_ENABLED: '0' }), false)
    assert.equal(isGraphSearchEnabled({ GRAPH_SEARCH_ENABLED: 'true' }), true)
    assert.equal(isGraphSearchEnabled({ GRAPH_SEARCH_ENABLED: ' TRUE ' }), true)
  })

  it('returns graph-disabled when GRAPH_ENABLED=false or DISABLE_LADYBUG=1', async () => {
    await closeManagedGraphStore()
    assert.deepEqual(getReadableGraphStore({ GRAPH_ENABLED: 'false' }), { store: null, reason: 'graph-disabled' })
    assert.deepEqual(getReadableGraphStore({ DISABLE_LADYBUG: '1' }), { store: null, reason: 'graph-disabled' })
  })

  it('returns graph-unavailable before sync and after closeManagedGraphStore, and live store after sync', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    await closeManagedGraphStore()

    assert.deepEqual(getReadableGraphStore({ GRAPH_ENABLED: 'true' }), { store: null, reason: 'graph-unavailable' })
    assert.equal(Object.keys(getPublicGraphStatus()).length, 12)

    const dir = mkdtempSync(join(tmpdir(), '402index-readable-'))
    try {
      const testDb = createFullTestSqliteDb()
      insertSvc(testDb, { id: 'live-1', name: 'Live One' })
      const env = { GRAPH_ENABLED: 'true', GRAPH_DB_PATH: join(dir, 'graph.lbug') }
      const res = await syncGraphOnce({ database: testDb, forceFull: true, env })
      assert.equal(res.ok, true)

      const readable = getReadableGraphStore(env)
      assert.ok(readable.store, 'expected live readable store after sync')
      assert.equal(readable.reason, null)
      assert.equal(getPublicGraphStatus(env).ready, true)

      await closeManagedGraphStore()
      assert.equal(getPublicGraphStatus(env).ready, false)
      assert.deepEqual(getReadableGraphStore(env), { store: null, reason: 'graph-unavailable' })
      testDb.close()
    } finally {
      await closeManagedGraphStore()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('/api/v1/services backward compatibility, exclude_templates, and PageRank demotion', () => {
  let savedEnv

  beforeEach(() => {
    savedEnv = process.env.GRAPH_SEARCH_ENABLED
  })

  after(() => {
    if (savedEnv === undefined) delete process.env.GRAPH_SEARCH_ENABLED
    else process.env.GRAPH_SEARCH_ENABLED = savedEnv
  })

  it('preserves DEFAULT_ORDER when GRAPH_SEARCH_ENABLED is false and works on minimal DBs', () => {
    process.env.GRAPH_SEARCH_ENABLED = 'false'
    const minDb = createMinimalSqliteDb()
    insertSvc(minDb, { id: 'tpl-null', name: 'Alpha Null Flag', is_template: null, is_demo: null })
    insertSvc(minDb, { id: 'tpl-1', name: 'Alpha Template', is_template: 1, is_demo: 0 })
    insertSvc(minDb, { id: 'demo-1', name: 'Alpha Demo', is_template: 0, is_demo: 1 })

    const all = queryServices(minDb, {})
    assert.equal(all.total, 3)

    const filtered = queryServices(minDb, { exclude_templates: 'true' })
    assert.equal(filtered.total, 1)
    assert.equal(filtered.services[0].id, 'tpl-null')

    // buildServiceQuery default order is unchanged when flag is off
    const qOff = buildServiceQuery({})
    assert.ok(!qOff.orderBy.includes('graph_endpoint_scores'))
    minDb.close()
  })

  it('demotes template-cluster rows below non-template rows for !q and ?q= without altering total when GRAPH_SEARCH_ENABLED=true', async () => {
    const testDb = createFullTestSqliteDb()
    insertSvc(testDb, {
      id: 'spam-1',
      name: 'AAA Weather Template',
      description: 'weather forecast',
      featured: 1,
      domain_verified: 1,
      is_template: 0,
      is_demo: 0,
    })
    insertSvc(testDb, {
      id: 'real-1',
      name: 'ZZZ Weather Real',
      description: 'weather forecast',
      featured: 0,
      domain_verified: 0,
      is_template: 0,
      is_demo: 0,
    })
    insertSvc(testDb, {
      id: 'real-2',
      name: 'MMM Weather Higher Auth',
      description: 'weather forecast',
      featured: 0,
      domain_verified: 0,
      is_template: 0,
      is_demo: 0,
    })

    testDb.prepare(`
      INSERT INTO graph_endpoint_scores (service_id, authority_score, host_fanout_score, is_template_cluster)
      VALUES ('spam-1', 0.05, 0.9, 1), ('real-1', 0.45, 0.1, 0), ('real-2', 0.85, 0.1, 0)
    `).run()

    // With flag OFF: featured spam-1 ranks first
    process.env.GRAPH_SEARCH_ENABLED = 'false'
    const offNoQ = queryServices(testDb, {})
    assert.equal(offNoQ.total, 3)
    assert.equal(offNoQ.services[0].id, 'spam-1')

    // With flag ON: non-template rows rank above spam-1, higher authority_score first, total unchanged
    process.env.GRAPH_SEARCH_ENABLED = 'true'
    const onNoQ = queryServices(testDb, {})
    assert.equal(onNoQ.total, 3)
    assert.deepEqual(onNoQ.services.map((s) => s.id), ['real-2', 'real-1', 'spam-1'])

    const onQ = await queryServicesHybrid(testDb, { q: 'weather' })
    assert.equal(onQ.total, 3)
    assert.deepEqual(onQ.services.map((s) => s.id), ['real-2', 'real-1', 'spam-1'])

    // exclude_templates=true excludes is_template_cluster=1 as well
    const excl = queryServices(testDb, { exclude_templates: 'true' })
    assert.equal(excl.total, 2)
    assert.deepEqual(excl.services.map((s) => s.id), ['real-2', 'real-1'])

    testDb.close()
  })

  it('uses LEFT JOIN graph_endpoint_scores (zero correlated subqueries) and drops idx_graph_scores_cluster_auth (#465)', async () => {
    const testDb = createFullTestSqliteDb()
    try {
      // Simulate a pre-existing legacy index on /data/402index.db and prove ensureGraphTablesSchema drops it
      testDb.exec(
        'CREATE INDEX IF NOT EXISTS idx_graph_scores_cluster_auth ON graph_endpoint_scores(is_template_cluster, authority_score DESC)'
      )
      ensureGraphTablesSchema(testDb)
      const leftover = testDb.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_graph_scores_cluster_auth'"
      ).get()
      assert.equal(leftover, undefined, 'ensureGraphTablesSchema must drop idx_graph_scores_cluster_auth')

      insertSvc(testDb, {
        id: 'join-real',
        name: 'Weather Alpha',
        description: 'Live forecast',
        protocol: 'L402',
        category: 'weather/forecast',
        price_usd: 0.01,
        is_template: 0,
        is_demo: 0,
      })
      insertSvc(testDb, {
        id: 'join-cluster',
        name: 'Weather Spam',
        description: 'Live forecast',
        protocol: 'x402',
        category: 'weather/forecast',
        price_usd: 0.01,
        featured: 1,
        is_template: 0,
        is_demo: 0,
      })
      testDb.prepare(`
        INSERT INTO graph_endpoint_scores (service_id, authority_score, host_fanout_score, is_template_cluster)
        VALUES ('join-real', 0.9, 0.1, 0), ('join-cluster', 0.05, 0.95, 1)
      `).run()

      // Direct buildServiceQuery (export.csv style) remains 100% backward-compatible without emitting LEFT JOIN
      const exportQ = buildServiceQuery({ protocol: 'L402', max_price_usd: '0.05', exclude_templates: 'true' })
      assert.equal(exportQ.join, '')
      const exportRows = testDb.prepare(
        `SELECT id, name FROM services ${exportQ.where} ${exportQ.orderBy}`
      ).all(exportQ.params)
      assert.deepEqual(exportRows.map((r) => r.id), ['join-real'])

      // Internal _useGraphJoin path emits LEFT JOIN with zero correlated graph_endpoint_scores subqueries
      const joinedQ = buildServiceQuery({
        exclude_templates: 'true',
        _hasGraphScores: true,
        _useGraphDemotion: true,
        _useGraphJoin: true,
      })
      assert.match(joinedQ.join, /LEFT JOIN graph_endpoint_scores ges ON ges\.service_id = services\.id/i)
      assert.doesNotMatch(joinedQ.where, /SELECT 1 FROM graph_endpoint_scores/i)
      assert.doesNotMatch(joinedQ.orderBy, /SELECT ges\.authority_score FROM graph_endpoint_scores/i)

      const plan = testDb.prepare(
        `EXPLAIN QUERY PLAN SELECT services.id FROM services ${joinedQ.join} ${joinedQ.where} ${joinedQ.orderBy} LIMIT 50`
      ).all(joinedQ.params)
      const planText = plan.map((r) => r.detail).join('\n')
      assert.doesNotMatch(planText, /CORRELATED SCALAR SUBQUERY/i)

      // Exercise queryServices, queryServicesHybrid, and discoverViaSqlite across filters
      process.env.GRAPH_SEARCH_ENABLED = 'true'
      const qs = queryServices(testDb, { protocol: 'L402', max_price_usd: '0.05', exclude_templates: 'true', sort: 'price' })
      assert.deepEqual(qs.services.map((s) => s.id), ['join-real'])

      const qh = await queryServicesHybrid(testDb, { q: 'forecast', exclude_templates: 'true' })
      assert.deepEqual(qh.services.map((s) => s.id), ['join-real'])

      const disc = await discoverServicesV2({
        graphStore: null,
        db: testDb,
        q: 'forecast',
        capability: 'weather-forecast',
        protocol: 'L402',
        maxPriceUsd: 0.05,
        env: { GRAPH_SEARCH_ENABLED: 'false' },
      })
      assert.deepEqual(disc.candidates.map((c) => c.id), ['join-real'])
    } finally {
      testDb.close()
    }
  })
})

describe('graph-search query layer (LadybugDB graph mode & sqlite-fallback parity)', () => {
  function seedRichFixture() {
    const testDb = createFullTestSqliteDb()

    // 1. Healthy delivery-verified L402 endpoint
    insertSvc(testDb, {
      id: 'ep-verified',
      name: 'Verified Bitcoin Price API',
      description: 'Real-time BTC price feed',
      url: 'https://verified.example.com/price',
      protocol: 'L402',
      category: 'finance/pricing',
      provider: 'VerifiedCo',
      price_usd: 0.02,
      latency_p50_ms: 150,
      reliability_score: 95,
      domain_verified: 1,
      contact_email: 'private@verified.example.com',
    })
    insertOutcome(testDb, { id: 1, service_id: 'ep-verified', delivered: 1, loss_sats: 0 })
    insertOutcome(testDb, { id: 2, service_id: 'ep-verified', delivered: 1, loss_sats: 0 })

    // 2. Healthy unverified dual-rail ('both') endpoint with faster latency and 0 price
    insertSvc(testDb, {
      id: 'ep-unverified-both',
      name: 'Dual Rail Price API',
      description: 'BTC price over L402 and x402',
      url: 'https://dual.example.com/price',
      protocol: 'both',
      category: 'finance/pricing',
      provider: 'DualCo',
      price_usd: 0,
      latency_p50_ms: 90,
      reliability_score: 92,
      http_method: 'POST',
      lnget_compatible: 1,
    })

    // 3. Healthy unverified endpoint with NULL latency and NULL price (must sort LAST among ties)
    insertSvc(testDb, {
      id: 'ep-null-metrics',
      name: 'Null Metrics Price API',
      description: 'BTC price with null latency',
      url: 'https://nullm.example.com/price',
      protocol: 'x402',
      category: 'finance/pricing',
      provider: 'NullCo',
      price_usd: null,
      latency_p50_ms: null,
      reliability_score: 88,
      hostname: null,
    })

    // 4. Failing endpoint (outcomes delivered=0)
    insertSvc(testDb, {
      id: 'ep-failing',
      name: 'Failing Price API',
      description: 'BTC price that fails delivery',
      url: 'https://failing.example.com/price',
      protocol: 'L402',
      category: 'finance/pricing',
      provider: 'FailCo',
      price_usd: 0.01,
      latency_p50_ms: 50,
      reliability_score: 99,
      featured: 1,
      domain_verified: 1,
    })
    insertOutcome(testDb, { id: 3, service_id: 'ep-failing', delivered: 0, loss_sats: 0 })

    // 5. Loss-making endpoint (delivered=1 but loss_sats > 0)
    insertSvc(testDb, {
      id: 'ep-loss',
      name: 'Lossy Price API',
      description: 'BTC price with settlement loss',
      url: 'https://lossy.example.com/price',
      protocol: 'L402',
      category: 'finance/pricing',
      provider: 'LossCo',
      price_usd: 0.01,
      latency_p50_ms: 40,
      reliability_score: 99,
    })
    insertOutcome(testDb, { id: 4, service_id: 'ep-loss', delivered: 1, loss_sats: 500 })

    // 6. Quarantined host endpoint (must be excluded)
    insertSvc(testDb, {
      id: 'ep-quarantined',
      name: 'Quarantined Price API',
      description: 'BTC price on quarantined host',
      url: 'https://badhost.example.com/price',
      protocol: 'L402',
      category: 'finance/pricing',
      provider: 'BadCo',
    })
    testDb.prepare("INSERT INTO quarantined_hosts (hostname, state) VALUES ('badhost.example.com', 'quarantined')").run()

    // 7. Pending endpoint (must be excluded)
    insertSvc(testDb, {
      id: 'ep-pending',
      name: 'Pending Price API',
      description: 'BTC price pending approval',
      url: 'https://pending.example.com/price',
      protocol: 'L402',
      category: 'finance/pricing',
      status: 'pending',
    })

    // 8. Template endpoint (excluded by default, included when includeTemplates=true)
    insertSvc(testDb, {
      id: 'ep-template',
      name: 'Template Price API',
      description: 'BTC price template',
      url: 'https://tpl.example.com/price',
      protocol: 'L402',
      category: 'finance/pricing',
      is_template: 1,
    })

    // 9. Second-hop fallback endpoint for 2-hop FALLBACK_FOR test
    insertSvc(testDb, {
      id: 'ep-hop2',
      name: 'Hop2 Backup Price API',
      description: 'Secondary backup feed',
      url: 'https://hop2.example.com/price',
      protocol: 'MPP',
      category: 'finance/pricing',
      provider: 'Hop2Co',
      price_usd: 0.03,
      latency_p50_ms: 200,
      http_method: 'GET',
      lnget_compatible: 0,
    })

    // Explicit fallback edges: ep-verified -> ep-unverified-both -> ep-hop2
    testDb.prepare(`
      INSERT INTO fallback_edges (from_service_id, to_service_id, capability_slug, priority, source)
      VALUES
        ('ep-verified', 'ep-unverified-both', 'finance-pricing', 10, 'explicit'),
        ('ep-unverified-both', 'ep-hop2', 'finance-pricing', 20, 'explicit')
    `).run()

    return testDb
  }

  it('runs discoverServicesV2, getCapabilityRoutes, and getServiceFallbacks in sqlite-fallback mode', async () => {
    const testDb = seedRichFixture()
    try {
      const res = await discoverServicesV2({
        graphStore: null,
        db: testDb,
        capability: 'finance-pricing',
        env: { GRAPH_SEARCH_ENABLED: 'false' },
      })

      assert.equal(res.source, 'sqlite-fallback')
      assert.equal(res.degraded_reason, 'graph-disabled')

      const ids = res.candidates.map((c) => c.id)
      // Must exclude quarantined, pending, and template
      assert.ok(!ids.includes('ep-quarantined'))
      assert.ok(!ids.includes('ep-pending'))
      assert.ok(!ids.includes('ep-template'))
      // Must retain hostname IS NULL listed row
      assert.ok(ids.includes('ep-null-metrics'))

      // Strict outcome tier ordering: delivery_verified > unverified > failing/loss
      assert.equal(ids[0], 'ep-verified')
      const idxVerified = ids.indexOf('ep-verified')
      const idxDual = ids.indexOf('ep-unverified-both')
      const idxNull = ids.indexOf('ep-null-metrics')
      const idxFail = ids.indexOf('ep-failing')
      const idxLoss = ids.indexOf('ep-loss')
      assert.ok(idxVerified < idxDual)
      assert.ok(idxDual < idxFail)
      assert.ok(idxNull < idxFail)
      assert.ok(idxNull < idxLoss)

      // Check delivery_rate and delivery_verified fields and no contact_email leakage
      const verified = res.candidates[0]
      assert.equal(verified.delivery_verified, true)
      assert.equal(verified.delivery_rate, 1)
      assert.equal(verified.outcomes_count, 2)
      assert.equal(verified.loss_sats, 0)
      assert.equal('contact_email' in verified, false)

      const unverified = res.candidates.find((c) => c.id === 'ep-unverified-both')
      assert.equal(unverified.delivery_verified, false)
      assert.equal(unverified.delivery_rate, null)
      assert.deepEqual(unverified.rails, ['L402', 'x402'])

      // Case-insensitive protocol=l402 matches L402 and both
      const l402 = await discoverServicesV2({
        graphStore: null,
        db: testDb,
        protocol: 'l402',
        env: { GRAPH_SEARCH_ENABLED: 'false' },
      })
      assert.ok(l402.candidates.some((c) => c.id === 'ep-verified'))
      assert.ok(l402.candidates.some((c) => c.id === 'ep-unverified-both'))
      assert.ok(!l402.candidates.some((c) => c.id === 'ep-null-metrics'))

      // maxPriceUsd=0 accepted via Number.isFinite
      const freeOnly = await discoverServicesV2({
        graphStore: null,
        db: testDb,
        maxPriceUsd: 0,
        env: { GRAPH_SEARCH_ENABLED: 'false' },
      })
      assert.deepEqual(freeOnly.candidates.map((c) => c.id), ['ep-unverified-both'])

      // limit=0 clamps to 1
      const lim0 = await discoverServicesV2({
        graphStore: null,
        db: testDb,
        limit: 0,
        env: { GRAPH_SEARCH_ENABLED: 'false' },
      })
      assert.equal(lim0.limit, 1)
      assert.equal(lim0.candidates.length, 1)

      // Un-normalizable capability returns 200-compatible empty routes
      const uncat = await getCapabilityRoutes({
        graphStore: null,
        db: testDb,
        slug: 'uncategorized',
        env: { GRAPH_SEARCH_ENABLED: 'false' },
      })
      assert.deepEqual(uncat.routes, [])
      assert.equal(uncat.total, 0)

      // Capability routes with finance/pricing -> finance-pricing normalization
      const capRoutes = await getCapabilityRoutes({
        graphStore: null,
        db: testDb,
        slug: 'finance/pricing',
        env: { GRAPH_SEARCH_ENABLED: 'false' },
      })
      assert.equal(capRoutes.capability, 'finance-pricing')
      assert.ok(capRoutes.routes.length >= 2)
      assert.equal(capRoutes.routes[0].id, 'ep-verified')
      assert.ok(Array.isArray(capRoutes.routes[0].fallbacks))
      assert.ok(capRoutes.routes[0].fallbacks.every((fb) => fb.id !== 'ep-verified'))
      const capDualFb = capRoutes.routes[0].fallbacks.find((f) => f.id === 'ep-unverified-both')
      assert.ok(capDualFb, 'expected ep-unverified-both fallback on capability route')
      assert.equal(capDualFb.http_method, 'POST')
      assert.equal(capDualFb.lnget_compatible, true)

      // Fallbacks: 1-hop + 2-hop + null for pending/unknown
      const fb = await getServiceFallbacks({
        graphStore: null,
        db: testDb,
        serviceId: 'ep-verified',
        env: { GRAPH_SEARCH_ENABLED: 'false' },
      })
      assert.equal(fb.service_id, 'ep-verified')
      const fbDual = fb.fallbacks.find((f) => f.id === 'ep-unverified-both' && f.hops === 1)
      assert.ok(fbDual)
      assert.equal(fbDual.http_method, 'POST')
      assert.equal(fbDual.lnget_compatible, true)
      const fbHop2 = fb.fallbacks.find((f) => f.id === 'ep-hop2')
      assert.ok(fbHop2)
      assert.equal(fbHop2.http_method, 'GET')
      assert.equal(fbHop2.lnget_compatible, false)
      assert.ok(!fb.fallbacks.some((f) => f.id === 'ep-quarantined'))
      assert.ok(!fb.fallbacks.some((f) => f.id === 'ep-template'))

      assert.equal(await getServiceFallbacks({ graphStore: null, db: testDb, serviceId: 'nonexistent' }), null)
      assert.equal(await getServiceFallbacks({ graphStore: null, db: testDb, serviceId: 'ep-pending' }), null)
    } finally {
      testDb.close()
    }
  })

  it('runs discoverServicesV2, getCapabilityRoutes, getServiceFallbacks, and queryGraphServiceRanking in LadybugDB :memory: graph mode', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const testDb = seedRichFixture()
    // Add extra fixtures specifically exercising Cypher filter scoping in real LadybugDB:
    // - An expensive endpoint (price_usd = 5.0) that must be filtered out by maxPriceUsd
    // - A second-capability healthy endpoint ('weather-forecast') that must NEVER leak into finance-pricing fallbacks
    // - An unhealthy same-capability endpoint ('down') that must NEVER leak into capability-sibling fallbacks
    // - A healthy same-capability sibling with no explicit FALLBACK_FOR edge to prove sibling supplementation works
    insertSvc(testDb, {
      id: 'ep-expensive',
      name: 'Expensive Institutional Price API',
      description: 'Institutional BTC pricing tier',
      url: 'https://expensive.example.com/price',
      protocol: 'x402',
      category: 'finance/pricing',
      provider: 'ExpensiveCo',
      price_usd: 5.0,
      latency_p50_ms: 45,
      reliability_score: 99,
      featured: 1,
      domain_verified: 1,
    })
    insertSvc(testDb, {
      id: 'ep-other-cap',
      name: 'Weather Forecast API',
      description: 'Hourly rainfall and temperature radar',
      url: 'https://weather.example.com/forecast',
      protocol: 'x402',
      category: 'weather/forecast',
      provider: 'WeatherCo',
      price_usd: 0.01,
      latency_p50_ms: 35,
      reliability_score: 99,
      featured: 1,
      domain_verified: 1,
    })
    insertSvc(testDb, {
      id: 'ep-unhealthy-sibling',
      name: 'Down Price Sibling API',
      description: 'Currently offline BTC price feed',
      url: 'https://downsib.example.com/price',
      protocol: 'x402',
      category: 'finance/pricing',
      provider: 'DownCo',
      price_usd: 0.01,
      health_status: 'down',
      featured: 1,
      domain_verified: 1,
    })
    insertSvc(testDb, {
      id: 'ep-healthy-sibling',
      name: 'Healthy Sibling Quote API',
      description: 'Alternative healthy BTC spot oracle',
      url: 'https://healthysib.example.com/quote',
      protocol: 'x402',
      category: 'finance/pricing',
      provider: 'HealthySibCo',
      price_usd: 0.01,
      latency_p50_ms: 70,
      reliability_score: 94,
    })

    const store = createGraphStore({ dbPath: ':memory:' })
    try {
      await store.applySchema()
      const syncRes = await syncGraphOnce({
        database: testDb,
        graphStore: store,
        forceFull: true,
        env: { GRAPH_ENABLED: 'true' },
      })
      assert.equal(syncRes.ok, true)

      const rankRes = await queryGraphServiceRanking(store, testDb, {
        ids: ['ep-verified', 'ep-template'],
        env: { GRAPH_SEARCH_ENABLED: 'true' },
      })
      assert.equal(rankRes.source, 'graph')
      assert.ok(rankRes.signals.get('ep-verified').authority_score > rankRes.signals.get('ep-template').authority_score)

      const disc = await discoverServicesV2({
        graphStore: store,
        db: testDb,
        capability: 'finance-pricing',
        env: { GRAPH_SEARCH_ENABLED: 'true' },
      })
      assert.equal(disc.source, 'graph')
      assert.equal(disc.degraded_reason, null)
      const ids = disc.candidates.map((c) => c.id)
      assert.equal(ids[0], 'ep-verified')
      assert.ok(ids.includes('ep-null-metrics'), 'hostname IS NULL row must not be dropped by HOSTED_ON join')
      assert.ok(!ids.includes('ep-quarantined'))
      assert.ok(!ids.includes('ep-pending'))
      assert.ok(!ids.includes('ep-template'))
      assert.ok(!ids.includes('ep-other-cap'))
      assert.ok(ids.indexOf('ep-unverified-both') < ids.indexOf('ep-failing'))
      assert.ok(ids.indexOf('ep-unverified-both') < ids.indexOf('ep-loss'))

      // Real LadybugDB ?q= filter (exercises lower() in Cypher, never degrades to graph-error)
      const qDisc = await discoverServicesV2({
        graphStore: store,
        db: testDb,
        q: 'RAINFALL',
        env: { GRAPH_SEARCH_ENABLED: 'true' },
      })
      assert.equal(qDisc.source, 'graph')
      assert.equal(qDisc.degraded_reason, null)
      assert.deepEqual(qDisc.candidates.map((c) => c.id), ['ep-other-cap'])

      // Real LadybugDB maxPriceUsd filter (proves OPTIONAL MATCH ... WITH e, h WHERE scopes properly)
      const cheapDisc = await discoverServicesV2({
        graphStore: store,
        db: testDb,
        capability: 'finance-pricing',
        maxPriceUsd: 0.02,
        env: { GRAPH_SEARCH_ENABLED: 'true' },
      })
      assert.equal(cheapDisc.source, 'graph')
      assert.equal(cheapDisc.degraded_reason, null)
      assert.ok(cheapDisc.candidates.length >= 1)
      assert.ok(!cheapDisc.candidates.some((c) => c.id === 'ep-expensive'), 'expensive row must be excluded by maxPriceUsd')
      assert.ok(!cheapDisc.candidates.some((c) => c.id === 'ep-null-metrics'), 'null price row must be excluded by maxPriceUsd')
      assert.ok(cheapDisc.candidates.every((c) => c.price_usd !== null && c.price_usd <= 0.02))

      // Real LadybugDB protocol='both' filter
      const bothDisc = await discoverServicesV2({
        graphStore: store,
        db: testDb,
        protocol: 'both',
        env: { GRAPH_SEARCH_ENABLED: 'true' },
      })
      assert.equal(bothDisc.source, 'graph')
      assert.equal(bothDisc.degraded_reason, null)
      assert.deepEqual(bothDisc.candidates.map((c) => c.id), ['ep-unverified-both'])

      const cap = await getCapabilityRoutes({
        graphStore: store,
        db: testDb,
        slug: 'finance-pricing',
        env: { GRAPH_SEARCH_ENABLED: 'true' },
      })
      assert.equal(cap.source, 'graph')
      assert.equal(cap.routes[0].id, 'ep-verified')
      const graphCapDualFb = cap.routes[0].fallbacks.find((f) => f.id === 'ep-unverified-both')
      assert.ok(graphCapDualFb)
      assert.equal(graphCapDualFb.http_method, 'POST')
      assert.equal(graphCapDualFb.lnget_compatible, true)

      // Incoming FALLBACK_FOR*1..2 + capability-sibling supplementation in real LadybugDB:
      // Must include explicit 1-hop, 2-hop, and healthy same-capability sibling, while excluding
      // other-capability ('ep-other-cap'), unhealthy ('ep-unhealthy-sibling'), quarantined, and templates.
      const fb = await getServiceFallbacks({
        graphStore: store,
        db: testDb,
        serviceId: 'ep-verified',
        limit: 10,
        env: { GRAPH_SEARCH_ENABLED: 'true' },
      })
      assert.equal(fb.source, 'graph')
      const graphFbDual = fb.fallbacks.find((f) => f.id === 'ep-unverified-both' && f.hops === 1)
      assert.ok(graphFbDual)
      assert.equal(graphFbDual.http_method, 'POST')
      assert.equal(graphFbDual.lnget_compatible, true)
      const graphFbHop2 = fb.fallbacks.find((f) => f.id === 'ep-hop2')
      assert.ok(graphFbHop2)
      assert.equal(graphFbHop2.http_method, 'GET')
      assert.equal(graphFbHop2.lnget_compatible, false)
      const graphFbSibling = fb.fallbacks.find((f) => f.id === 'ep-healthy-sibling')
      assert.ok(graphFbSibling)
      assert.equal(graphFbSibling.http_method, 'GET')
      assert.equal(graphFbSibling.lnget_compatible, null)
      assert.ok(!fb.fallbacks.some((f) => f.id === 'ep-verified'))
      assert.ok(!fb.fallbacks.some((f) => f.id === 'ep-other-cap'), 'other-capability endpoint must not leak as sibling fallback')
      assert.ok(!fb.fallbacks.some((f) => f.id === 'ep-unhealthy-sibling'), 'down endpoint must not leak as sibling fallback')
      assert.ok(!fb.fallbacks.some((f) => f.id === 'ep-quarantined'))
      assert.ok(!fb.fallbacks.some((f) => f.id === 'ep-template'))

      // Closed store falls back cleanly to sqlite-fallback with graph-unavailable
      await store.close()
      const degraded = await discoverServicesV2({
        graphStore: store,
        db: testDb,
        capability: 'finance-pricing',
        env: { GRAPH_SEARCH_ENABLED: 'true' },
      })
      assert.equal(degraded.source, 'sqlite-fallback')
      assert.equal(degraded.degraded_reason, 'graph-unavailable')
    } finally {
      if (!store.closed) await store.close()
      testDb.close()
    }
  })

  it('chunks large SQLite IN (...) lookups in queryGraphServiceRanking without exceeding variable limits', async () => {
    const testDb = createFullTestSqliteDb()
    try {
      insertSvc(testDb, { id: 'bulk-real-1', name: 'Bulk Real', is_template: 0 })
      insertSvc(testDb, { id: 'bulk-tpl-1', name: 'Bulk Template', is_template: 1 })
      testDb.prepare(`
        INSERT INTO graph_endpoint_scores (service_id, authority_score, host_fanout_score, is_template_cluster)
        VALUES ('bulk-real-1', 0.85, 0.0, 0)
      `).run()

      // Build > 1,500 IDs (spans multiple SQLITE_IN_CHUNK_SIZE=900 batches)
      const ids = ['bulk-real-1']
      for (let i = 0; i < 1500; i++) ids.push(`missing-${i}`)
      ids.push('bulk-tpl-1')

      const res = await queryGraphServiceRanking(null, testDb, {
        ids,
        env: { GRAPH_SEARCH_ENABLED: 'true' },
      })
      assert.equal(res.source, 'sqlite-fallback')
      assert.equal(res.signals.get('bulk-real-1')?.authority_score, 0.85)
      assert.equal(res.signals.get('bulk-tpl-1')?.is_template_cluster, true)
    } finally {
      testDb.close()
    }
  })

  it('enforces Cypher safety invariants (LIMIT literals, referenced params, incoming FALLBACK_FOR, no is_template_cluster) and falls back on graph error', async () => {
    const testDb = seedRichFixture()
    const recorded = []
    const mockStore = {
      closed: false,
      async query(cypher, params) {
        recorded.push({ cypher, params })
        assert.match(cypher, /\bLIMIT\s+\d+\b/, `Cypher must have integer literal LIMIT: ${cypher}`)
        assert.ok(!cypher.includes('is_template_cluster'), `Cypher must never reference e.is_template_cluster: ${cypher}`)
        assert.ok(!/\(\s*primary\s*:/i.test(cypher), `Cypher must not use reserved keyword 'primary' as a node variable: ${cypher}`)
        assert.ok(!/\bAS\s+source\b/i.test(cypher), `Cypher must not use 'source' as an unquoted alias: ${cypher}`)
        assert.ok(!/\btoLower\s*\(/i.test(cypher), `LadybugDB Cypher must use lower(), not toLower(): ${cypher}`)
        assert.ok(!/OPTIONAL\s+MATCH[\s\S]*?\n\s*WHERE\b/i.test(cypher.replace(/WITH[\s\S]*/i, '')), `OPTIONAL MATCH must be separated from outer WHERE by WITH: ${cypher}`)
        if (params !== undefined) {
          for (const [k, v] of Object.entries(params)) {
            assert.notEqual(v, undefined, `Param $${k} must not be undefined`)
            assert.ok(cypher.includes(`$${k}`), `Param $${k} must be referenced in Cypher: ${cypher}`)
          }
        }
        if (cypher.includes('[:PROVEN_BY]')) {
          return [{ id: 'ep-verified', delivered: true, loss_sats: 0 }]
        }
        if (cypher.includes('[r1:FALLBACK_FOR]->(mid:Endpoint)')) {
          return [{ primary_id: 'ep-verified', fb_id: 'ep-hop2', id: 'ep-hop2', authority_score: 0.6, p1: 10, p2: 20, src: 'explicit' }]
        }
        if (cypher.includes('[r:FALLBACK_FOR]->(p:Endpoint')) {
          return [{ primary_id: 'ep-verified', fb_id: 'ep-unverified-both', id: 'ep-unverified-both', authority_score: 0.7, priority: 10, src: 'explicit' }]
        }
        if (cypher.includes('[:IMPLEMENTS]->(c:Capability)') && cypher.includes('e.id IN $ids')) {
          return [{ id: 'ep-verified', slug: 'finance-pricing' }]
        }
        if (cypher.includes('[:ACCEPTS]->(:Rail')) {
          return [{ id: 'ep-verified' }]
        }
        return [
          { id: 'ep-verified', authority_score: 0.9, supply_tier: 'verified', is_template: false, is_demo: false },
          { id: 'ep-null-metrics', authority_score: 0.5, supply_tier: 'standard', is_template: false, is_demo: false },
        ]
      },
    }

    try {
      const disc = await discoverServicesV2({
        graphStore: mockStore,
        db: testDb,
        q: 'price',
        capability: 'finance-pricing',
        protocol: 'L402',
        maxPriceUsd: 0.05,
        env: { GRAPH_SEARCH_ENABLED: 'true' },
      })
      assert.equal(disc.source, 'graph')
      assert.equal(disc.degraded_reason, null)
      assert.ok(recorded.some((r) => r.cypher.includes('OPTIONAL MATCH (e)-[:HOSTED_ON]->(h:Host)')))

      const cap = await getCapabilityRoutes({
        graphStore: mockStore,
        db: testDb,
        slug: 'finance-pricing',
        env: { GRAPH_SEARCH_ENABLED: 'true' },
      })
      assert.equal(cap.source, 'graph')
      assert.equal(cap.degraded_reason, null)
      assert.ok(cap.routes.length >= 1)
      assert.ok(cap.routes[0].fallbacks.some((f) => f.id === 'ep-unverified-both' && f.hops === 1))

      const fb = await getServiceFallbacks({
        graphStore: mockStore,
        db: testDb,
        serviceId: 'ep-verified',
        env: { GRAPH_SEARCH_ENABLED: 'true' },
      })
      assert.equal(fb.source, 'graph')
      assert.ok(fb.fallbacks.some((f) => f.id === 'ep-unverified-both' && f.hops === 1))
      assert.ok(fb.fallbacks.some((f) => f.id === 'ep-hop2' && f.hops === 2))

      // Throwing store degrades cleanly to sqlite-fallback with graph-error
      const failingStore = {
        closed: false,
        async query() {
          throw new Error('simulated LadybugDB failure')
        },
      }
      const errDisc = await discoverServicesV2({
        graphStore: failingStore,
        db: testDb,
        capability: 'finance-pricing',
        env: { GRAPH_SEARCH_ENABLED: 'true' },
      })
      assert.equal(errDisc.source, 'sqlite-fallback')
      assert.equal(errDisc.degraded_reason, 'graph-error')
      assert.ok(errDisc.candidates.length >= 1)
    } finally {
      testDb.close()
    }
  })
})

describe('HTTP routes: /api/v2/discover, /api/v1/capabilities/:slug/routes, /api/v1/services/:id/fallbacks', () => {
  let API

  before(async () => {
    insertSvc(db, {
      id: 'http-disc-1',
      name: 'HTTP Discover Primary',
      url: 'https://http-disc-1.example.com/api',
      protocol: 'L402',
      category: 'ai/inference',
      provider: 'HttpProvA',
      price_usd: 0.02,
      latency_p50_ms: 100,
    })
    insertSvc(db, {
      id: 'http-disc-2',
      name: 'HTTP Discover Backup',
      url: 'https://http-disc-2.example.com/api',
      protocol: 'x402',
      category: 'ai/inference',
      provider: 'HttpProvB',
      price_usd: 0.03,
      latency_p50_ms: 140,
    })
    insertSvc(db, {
      id: 'http-disc-retired',
      name: 'HTTP Retired',
      url: 'https://http-retired.example.com/api',
      protocol: 'L402',
      category: 'ai/inference',
      status: 'retired',
    })
    insertSvc(db, {
      id: 'http-disc-deleted',
      name: 'HTTP Deleted',
      url: 'https://http-deleted.example.com/api',
      protocol: 'L402',
      category: 'ai/inference',
      provider_deleted: 1,
    })

    API = await startServer()
  })

  after(async () => {
    await stopServer()
  })

  it('serves GET /api/v2/discover with Cache-Control and handles repeated Express 5 query params without 500', async () => {
    const res = await fetch(`${API}/api/v2/discover?q=HTTP&q=ignored&protocol=l402&protocol=x402&max_price_usd=0.05&limit=0`)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('cache-control'), 'public, max-age=60, stale-while-revalidate=300')
    const body = await res.json()
    assert.equal(body.limit, 1)
    assert.equal(body.source, 'sqlite-fallback')
    assert.ok(['graph-disabled', 'graph-unavailable', 'graph-rebuilding', 'graph-error', null].includes(body.degraded_reason))
    assert.ok(Array.isArray(body.candidates))
    assert.ok(body.candidates.every((c) => !('contact_email' in c)))
  })

  it('serves GET /api/v1/capabilities/:slug/routes and returns 200 empty for uncategorized', async () => {
    const res = await fetch(`${API}/api/v1/capabilities/ai-inference/routes`)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('cache-control'), 'public, max-age=60, stale-while-revalidate=300')
    const body = await res.json()
    assert.equal(body.capability, 'ai-inference')
    assert.ok(body.routes.length >= 2)

    const emptyRes = await fetch(`${API}/api/v1/capabilities/uncategorized/routes`)
    assert.equal(emptyRes.status, 200)
    const emptyBody = await emptyRes.json()
    assert.deepEqual(emptyBody.routes, [])
    assert.equal(emptyBody.total, 0)
  })

  it('serves GET /api/v1/services/:id/fallbacks and returns 404 for unknown, retired, and provider_deleted IDs', async () => {
    const res = await fetch(`${API}/api/v1/services/http-disc-1/fallbacks`)
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.service_id, 'http-disc-1')
    assert.ok(body.fallbacks.some((f) => f.id === 'http-disc-2'))

    for (const badId of ['does-not-exist', 'http-disc-retired', 'http-disc-deleted']) {
      const r404 = await fetch(`${API}/api/v1/services/${badId}/fallbacks`)
      assert.equal(r404.status, 404, `expected 404 for ${badId}`)
      const errBody = await r404.json()
      assert.deepEqual(errBody, { error: 'Service not found' })
    }
  })

  it('emits supply_tier and capabilities consistently across discover, capability routes, fallbacks, and legacy /api/v1/services', async () => {
    db.prepare("UPDATE services SET supply_tier = 'tier1_curated' WHERE id = 'http-disc-1'").run()
    db.prepare('UPDATE services SET domain_verified = 1 WHERE id = ?').run('http-disc-2')

    const discRes = await fetch(`${API}/api/v2/discover?capability=ai-inference`)
    assert.equal(discRes.status, 200)
    const discBody = await discRes.json()
    const d1 = discBody.candidates.find((c) => c.id === 'http-disc-1')
    const d2 = discBody.candidates.find((c) => c.id === 'http-disc-2')
    assert.equal(d1?.supply_tier, 'tier1_curated')
    assert.equal(d2?.supply_tier, 'verified')
    assert.ok(d1?.capabilities.includes('ai-inference'))

    const routesRes = await fetch(`${API}/api/v1/capabilities/ai-inference/routes`)
    assert.equal(routesRes.status, 200)
    const routesBody = await routesRes.json()
    const r1 = routesBody.routes.find((r) => r.id === 'http-disc-1')
    assert.equal(r1?.supply_tier, 'tier1_curated')
    const fb2 = r1?.fallbacks.find((f) => f.id === 'http-disc-2')
    assert.equal(fb2?.supply_tier, 'verified')
    assert.ok(fb2?.capabilities.includes('ai-inference'))

    const fbRes = await fetch(`${API}/api/v1/services/http-disc-1/fallbacks`)
    assert.equal(fbRes.status, 200)
    const fbBody = await fbRes.json()
    const directFb2 = fbBody.fallbacks.find((f) => f.id === 'http-disc-2')
    assert.equal(directFb2?.supply_tier, 'verified')
    assert.ok(directFb2?.capabilities.includes('ai-inference'))

    const legacyRes = await fetch(`${API}/api/v1/services?q=HTTP`)
    assert.equal(legacyRes.status, 200)
    const legacyBody = await legacyRes.json()
    const l1 = legacyBody.services.find((s) => s.id === 'http-disc-1')
    const l2 = legacyBody.services.find((s) => s.id === 'http-disc-2')
    assert.equal(l1?.supply_tier, 'tier1_curated')
    assert.ok(l1?.capabilities.includes('ai-inference'))
    assert.equal(l2?.supply_tier, 'verified')
    assert.ok(l2?.capabilities.includes('ai-inference'))
  })
})

describe('Discovery q= tiered relevance ranking (#516)', () => {
  function seedRankingFixture() {
    const testDb = createFullTestSqliteDb()
    testDb.exec('ALTER TABLE services ADD COLUMN supply_tier TEXT')

    // 1. tier1_curated web-search endpoint (lower authority_score, 0 outcomes, no "search" in name/desc/url)
    insertSvc(testDb, {
      id: 'rank-curated-web-search',
      name: 'Exa Neural Index',
      description: 'Curated live web index API',
      url: 'https://api.exa.ai/v1/query',
      protocol: 'x402',
      category: 'web-search',
      provider: 'Exa',
      price_usd: 0.01,
      latency_p50_ms: 150,
      reliability_score: 95,
    })
    testDb.prepare("UPDATE services SET supply_tier = 'tier1_curated' WHERE id = 'rank-curated-web-search'").run()
    testDb.prepare(`
      INSERT INTO endpoint_capabilities (service_id, capability_slug, confidence, source)
      VALUES ('rank-curated-web-search', 'web-search', 1.0, 'explicit')
    `).run()

    // 2. Uncurated web-search capability endpoint
    insertSvc(testDb, {
      id: 'rank-uncurated-web-search',
      name: 'Open Web Index',
      description: 'General web index API',
      url: 'https://openweb.example.com/v1/query',
      protocol: 'x402',
      category: 'web-search',
      provider: 'OpenWeb',
      price_usd: 0.01,
      latency_p50_ms: 140,
      reliability_score: 95,
    })
    testDb.prepare(`
      INSERT INTO endpoint_capabilities (service_id, capability_slug, confidence, source)
      VALUES ('rank-uncurated-web-search', 'web-search', 1.0, 'explicit')
    `).run()

    // 3. Provider-matched uncurated endpoint (matches q="search" via Provider.name / services.provider only)
    insertSvc(testDb, {
      id: 'rank-provider-match',
      name: 'Alpha Query Engine',
      description: 'General index utility',
      url: 'https://alpha-engine.example.com/v1/run',
      protocol: 'L402',
      category: 'utilities',
      provider: 'SearchLabs',
      price_usd: 0.005,
      latency_p50_ms: 110,
      reliability_score: 95,
    })

    // 4. Name-matched uncurated endpoint
    insertSvc(testDb, {
      id: 'rank-name-match',
      name: 'Fast Search Utility',
      description: 'General utility tool',
      url: 'https://toolco.example.com/v1/run',
      protocol: 'L402',
      category: 'utilities',
      provider: 'ToolCo',
      price_usd: 0.005,
      latency_p50_ms: 120,
      reliability_score: 95,
    })

    // 5. Description-matched uncurated endpoint
    insertSvc(testDb, {
      id: 'rank-desc-match',
      name: 'Beta Utility',
      description: 'Supports full-text search over documents',
      url: 'https://betaco.example.com/v1/run',
      protocol: 'L402',
      category: 'utilities',
      provider: 'BetaCo',
      price_usd: 0.005,
      latency_p50_ms: 100,
      reliability_score: 95,
    })

    // 6. High-authority uncurated URL-only farm endpoint (even with delivery_verified=true)
    insertSvc(testDb, {
      id: 'rank-url-farm',
      name: 'One Engine Worker',
      description: 'Generic worker endpoint',
      url: 'https://one-search.one-engine.workers.dev/v1/run',
      protocol: 'x402',
      category: 'utilities',
      provider: 'OneEngine',
      price_usd: 0.001,
      latency_p50_ms: 30,
      reliability_score: 99,
      featured: 1,
      domain_verified: 1,
    })
    insertOutcome(testDb, { id: 9001, service_id: 'rank-url-farm', delivered: 1, loss_sats: 0 })
    insertOutcome(testDb, { id: 9002, service_id: 'rank-url-farm', delivered: 1, loss_sats: 0 })

    // 7. Failing/lossy web-search endpoint (loss_sats > 0 -> must sort LAST despite curated + web-search)
    insertSvc(testDb, {
      id: 'rank-failing-web-search',
      name: 'Lossy Search API',
      description: 'Search API with settlement loss',
      url: 'https://lossy-search.example.com/v1/search',
      protocol: 'x402',
      category: 'web-search',
      provider: 'LossySearch',
      price_usd: 0.01,
      latency_p50_ms: 40,
      reliability_score: 99,
    })
    testDb.prepare("UPDATE services SET supply_tier = 'tier1_curated' WHERE id = 'rank-failing-web-search'").run()
    insertOutcome(testDb, { id: 9003, service_id: 'rank-failing-web-search', delivered: 1, loss_sats: 500 })

    // 8. URL-only curated endpoint (financialdatasets) — must still match q="financialdatasets"
    insertSvc(testDb, {
      id: 'rank-curated-fd',
      name: 'SEC Filings Endpoint',
      description: 'Public filings feed',
      url: 'https://api.financialdatasets.ai/v1/filings',
      protocol: 'x402',
      category: 'financial-filings',
      provider: 'Financial Datasets',
      price_usd: 0.02,
      latency_p50_ms: 90,
      reliability_score: 98,
    })
    testDb.prepare("UPDATE services SET supply_tier = 'tier1_curated' WHERE id = 'rank-curated-fd'").run()

    // 9. Endpoints with 'ai-inference' / 'data-api' capabilities and NO 'a' in name/desc/url/provider
    insertSvc(testDb, {
      id: 'rank-short-ai',
      name: 'Echo LLM',
      description: 'Model inference',
      url: 'https://echo-llm.test.org/v1/run',
      protocol: 'x402',
      category: 'ai-inference',
      provider: 'EchoInc',
      price_usd: 0.01,
      reliability_score: 95,
    })
    insertSvc(testDb, {
      id: 'rank-short-data',
      name: 'Echo Feed',
      description: 'Numeric feed',
      url: 'https://echo-feed.test.org/v1/run',
      protocol: 'x402',
      category: 'data-api',
      provider: 'EchoInc',
      price_usd: 0.01,
      reliability_score: 95,
    })

    // 10. Combined filter fixtures (finance-pricing + L402 + maxPriceUsd=0.01 + minReliability=90)
    insertSvc(testDb, {
      id: 'rank-fin-match',
      name: 'Finance Search L402',
      description: 'Searchable price quotes',
      url: 'https://fin-match.example.com/v1/search',
      protocol: 'L402',
      category: 'finance-pricing',
      provider: 'FinSearchCo',
      price_usd: 0.005,
      reliability_score: 95,
    })
    insertSvc(testDb, {
      id: 'rank-fin-x402',
      name: 'Finance Search x402',
      description: 'Searchable price quotes',
      url: 'https://fin-x402.example.com/v1/search',
      protocol: 'x402',
      category: 'finance-pricing',
      provider: 'FinSearchCo',
      price_usd: 0.005,
      reliability_score: 95,
    })
    insertSvc(testDb, {
      id: 'rank-fin-expensive',
      name: 'Finance Search Expensive',
      description: 'Searchable price quotes',
      url: 'https://fin-expensive.example.com/v1/search',
      protocol: 'L402',
      category: 'finance-pricing',
      provider: 'FinSearchCo',
      price_usd: 0.50,
      reliability_score: 95,
    })
    insertSvc(testDb, {
      id: 'rank-fin-lowrel',
      name: 'Finance Search LowRel',
      description: 'Searchable price quotes',
      url: 'https://fin-lowrel.example.com/v1/search',
      protocol: 'L402',
      category: 'finance-pricing',
      provider: 'FinSearchCo',
      price_usd: 0.005,
      reliability_score: 50,
    })
    insertSvc(testDb, {
      id: 'rank-fin-template',
      name: 'Finance Search Template',
      description: 'Searchable price quotes',
      url: 'https://fin-tpl.example.com/v1/search',
      protocol: 'L402',
      category: 'finance-pricing',
      provider: 'FinSearchCo',
      price_usd: 0.005,
      reliability_score: 99,
      is_template: 1,
    })
    insertSvc(testDb, {
      id: 'rank-fin-quarantined',
      name: 'Finance Search Quarantined',
      description: 'Searchable price quotes',
      url: 'https://bad-fin-host.example.com/v1/search',
      protocol: 'L402',
      category: 'finance-pricing',
      provider: 'FinSearchCo',
      price_usd: 0.005,
      reliability_score: 99,
    })
    testDb.prepare("INSERT INTO quarantined_hosts (hostname, state) VALUES ('bad-fin-host.example.com', 'quarantined')").run()

    // Seed explicit SQLite authority scores where url-farm has higher authority than curated web-search
    testDb.prepare(`
      INSERT INTO graph_endpoint_scores (service_id, authority_score, host_fanout_score, is_template_cluster)
      VALUES
        ('rank-curated-web-search', 0.40, 0.05, 0),
        ('rank-uncurated-web-search', 0.42, 0.05, 0),
        ('rank-provider-match', 0.50, 0.05, 0),
        ('rank-name-match', 0.48, 0.05, 0),
        ('rank-desc-match', 0.55, 0.05, 0),
        ('rank-url-farm', 0.99, 0.05, 0),
        ('rank-failing-web-search', 0.95, 0.05, 0)
    `).run()

    return testDb
  }

  function assertRankingOrder(res, label) {
    const ids = res.candidates.map((c) => c.id)
    const idxCurated = ids.indexOf('rank-curated-web-search')
    const idxUncurated = ids.indexOf('rank-uncurated-web-search')
    const idxProvider = ids.indexOf('rank-provider-match')
    const idxName = ids.indexOf('rank-name-match')
    const idxDesc = ids.indexOf('rank-desc-match')
    const idxUrlFarm = ids.indexOf('rank-url-farm')
    const idxFailing = ids.indexOf('rank-failing-web-search')

    for (const [name, idx] of [
      ['curated-web-search', idxCurated],
      ['uncurated-web-search', idxUncurated],
      ['provider-match', idxProvider],
      ['name-match', idxName],
      ['desc-match', idxDesc],
      ['url-farm', idxUrlFarm],
      ['failing-web-search', idxFailing],
    ]) {
      assert.ok(idx !== -1, `${label}: expected ${name} in results, got ${JSON.stringify(ids)}`)
    }

    assert.ok(idxCurated < idxUncurated, `${label}: curated web-search must rank above uncurated web-search`)
    assert.ok(idxUncurated < idxProvider, `${label}: uncurated web-search must rank above provider match`)
    assert.ok(idxUncurated < idxName, `${label}: uncurated web-search must rank above name match`)
    assert.ok(idxProvider < idxDesc, `${label}: provider match must rank above description match`)
    assert.ok(idxName < idxDesc, `${label}: name match must rank above description match`)
    assert.ok(idxDesc < idxUrlFarm, `${label}: description match must rank above url-only farm`)
    assert.ok(idxUrlFarm < idxFailing, `${label}: healthy url-only farm must rank above failing/lossy web-search`)

    // Exact OpenAPI DiscoveryCandidate key parity (no internal ranking keys leaked)
    const expectedKeys = Object.keys(openapiSpec.components.schemas.DiscoveryCandidate.properties).sort()
    for (const cand of res.candidates) {
      assert.deepEqual(
        Object.keys(cand).sort(),
        expectedKeys,
        `${label}: candidate ${cand.id} leaked/dropped keys`
      )
    }
  }

  it('ranks q=search with tiered relevance and enforces filters in SQLite fallback', async () => {
    const testDb = seedRankingFixture()
    try {
      const res = await discoverServicesV2({
        graphStore: null,
        db: testDb,
        q: 'search',
        limit: 50,
        env: { GRAPH_SEARCH_ENABLED: 'false' },
      })
      assert.equal(res.source, 'sqlite-fallback')
      assertRankingOrder(res, 'sqlite-fallback')

      // URL-only curated endpoint still matches q=financialdatasets
      const fd = await discoverServicesV2({
        graphStore: null,
        db: testDb,
        q: 'financialdatasets',
        env: { GRAPH_SEARCH_ENABLED: 'false' },
      })
      assert.deepEqual(fd.candidates.map((c) => c.id), ['rank-curated-fd'])

      // Short query q="a" must NOT falsely match ai-inference or data-api capability slugs
      const shortQ = await discoverServicesV2({
        graphStore: null,
        db: testDb,
        q: 'a',
        limit: 50,
        env: { GRAPH_SEARCH_ENABLED: 'false' },
      })
      assert.ok(!shortQ.candidates.some((c) => c.id === 'rank-short-ai'), 'q="a" must not falsely boost ai-inference')
      assert.ok(!shortQ.candidates.some((c) => c.id === 'rank-short-data'), 'q="a" must not falsely boost data-api')

      // Combined filters leak zero out-of-filter, template, or quarantined endpoints
      const combined = await discoverServicesV2({
        graphStore: null,
        db: testDb,
        q: 'search',
        capability: 'finance-pricing',
        protocol: 'L402',
        maxPriceUsd: 0.01,
        minReliability: 90,
        env: { GRAPH_SEARCH_ENABLED: 'false' },
      })
      assert.deepEqual(combined.candidates.map((c) => c.id), ['rank-fin-match'])
    } finally {
      testDb.close()
    }
  })

  it('ranks q=search with tiered relevance and enforces filters in real :memory: LadybugDB', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const testDb = seedRankingFixture()
    const store = createGraphStore({ dbPath: ':memory:', env: { GRAPH_ENABLED: 'true' } })
    try {
      await store.applySchema()
      const syncRes = await syncGraphOnce({
        database: testDb,
        graphStore: store,
        forceFull: true,
        env: { GRAPH_ENABLED: 'true' },
      })
      assert.equal(syncRes.ok, true)

      const res = await discoverServicesV2({
        graphStore: store,
        db: testDb,
        q: 'search',
        limit: 50,
        env: { GRAPH_SEARCH_ENABLED: 'true' },
      })
      assert.equal(res.source, 'graph')
      assert.equal(res.degraded_reason, null)
      assertRankingOrder(res, 'graph')

      // URL-only curated endpoint still matches q=financialdatasets
      const fd = await discoverServicesV2({
        graphStore: store,
        db: testDb,
        q: 'financialdatasets',
        env: { GRAPH_SEARCH_ENABLED: 'true' },
      })
      assert.equal(fd.source, 'graph')
      assert.deepEqual(fd.candidates.map((c) => c.id), ['rank-curated-fd'])

      // Short query q="a" must NOT falsely match ai-inference or data-api capability slugs
      const shortQ = await discoverServicesV2({
        graphStore: store,
        db: testDb,
        q: 'a',
        limit: 50,
        env: { GRAPH_SEARCH_ENABLED: 'true' },
      })
      assert.equal(shortQ.source, 'graph')
      assert.ok(!shortQ.candidates.some((c) => c.id === 'rank-short-ai'), 'q="a" must not falsely boost ai-inference')
      assert.ok(!shortQ.candidates.some((c) => c.id === 'rank-short-data'), 'q="a" must not falsely boost data-api')

      // Combined filters leak zero out-of-filter, template, or quarantined endpoints
      const combined = await discoverServicesV2({
        graphStore: store,
        db: testDb,
        q: 'search',
        capability: 'finance-pricing',
        protocol: 'L402',
        maxPriceUsd: 0.01,
        minReliability: 90,
        env: { GRAPH_SEARCH_ENABLED: 'true' },
      })
      assert.equal(combined.source, 'graph')
      assert.deepEqual(combined.candidates.map((c) => c.id), ['rank-fin-match'])
    } finally {
      if (!store.closed) await store.close()
      testDb.close()
    }
  })

  it('handles minimal-schema SQLite DB lacking supply_tier and endpoint_capabilities without SqliteError', async () => {
    const minDb = createMinimalSqliteDb()
    try {
      insertSvc(minDb, {
        id: 'min-web-search',
        name: 'Minimal Web Search',
        description: 'Minimal search service',
        url: 'https://min-search.example.com/v1/search',
        category: 'web-search',
        provider: 'MinProvider',
      })
      const res = await discoverServicesV2({
        graphStore: null,
        db: minDb,
        q: 'search',
        env: { GRAPH_SEARCH_ENABLED: 'false' },
      })
      assert.equal(res.source, 'sqlite-fallback')
      assert.deepEqual(res.candidates.map((c) => c.id), ['min-web-search'])
    } finally {
      minDb.close()
    }
  })
})

describe('Discovery 30s LRU cache and single-flight coalescing (#516)', () => {
  after(() => {
    clearDiscoveryCache()
  })

  it('caches discoverServicesV2 and getCapabilityRoutes (case-folded q), returns defensive clones, and coalesces concurrent misses', async () => {
    clearDiscoveryCache()
    const testDb = createFullTestSqliteDb()
    insertSvc(testDb, {
      id: 'cache-ep-1',
      name: 'Cache Search API',
      description: 'Cached search endpoint',
      url: 'https://cache-ep.example.com/v1/search',
      category: 'web-search',
      provider: 'CacheCo',
    })

    let queryCalls = 0
    let delayMs = 0
    const countingStore = {
      closed: false,
      async query(cypher) {
        queryCalls += 1
        if (delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, delayMs))
        }
        if (cypher.includes('[:PROVEN_BY]')) return []
        if (cypher.includes('[:IMPLEMENTS]->(c:Capability)') && cypher.includes('e.id IN $ids')) {
          return [{ id: 'cache-ep-1', slug: 'web-search' }]
        }
        if (cypher.includes('MATCH (c:Capability)')) {
          return [{ slug: 'web-search' }]
        }
        if (cypher.includes('[:FALLBACK_FOR]')) return []
        return [{ id: 'cache-ep-1', authority_score: 0.8, supply_tier: 'verified' }]
      },
    }

    const cacheEnv = { GRAPH_SEARCH_ENABLED: 'true', DISCOVERY_CACHE_TTL_MS: '30000' }

    try {
      // First discover call populates cache
      const r1 = await discoverServicesV2({ graphStore: countingStore, db: testDb, q: 'Search', env: cacheEnv })
      assert.equal(r1.source, 'graph')
      const callsAfterFirst = queryCalls
      assert.ok(callsAfterFirst > 0)

      // Mutating first response must not corrupt cached value
      r1.candidates[0].name = 'MUTATED_NAME'

      // Second identical call (case-folded q="search") serves from cache with zero additional store queries
      const r2 = await discoverServicesV2({ graphStore: countingStore, db: testDb, q: 'search', env: cacheEnv })
      assert.equal(queryCalls, callsAfterFirst, 'second call should hit discovery cache')
      assert.equal(r2.candidates[0].name, 'Cache Search API', 'cache must return defensive structuredClone copy')

      // getCapabilityRoutes also caches and returns defensive clones
      const callsBeforeCap = queryCalls
      const c1 = await getCapabilityRoutes({ graphStore: countingStore, db: testDb, slug: 'web-search', env: cacheEnv })
      assert.equal(c1.source, 'graph')
      const callsAfterCap1 = queryCalls
      assert.ok(callsAfterCap1 > callsBeforeCap)
      c1.routes[0].name = 'MUTATED_ROUTE'
      const c2 = await getCapabilityRoutes({ graphStore: countingStore, db: testDb, slug: 'web-search', env: cacheEnv })
      assert.equal(queryCalls, callsAfterCap1, 'second capability routes call should hit discovery cache')
      assert.equal(c2.routes[0].name, 'Cache Search API')

      // Concurrent cache misses coalesce into a single underlying query pass
      clearDiscoveryCache()
      queryCalls = 0
      delayMs = 25
      const [co1, co2] = await Promise.all([
        discoverServicesV2({ graphStore: countingStore, db: testDb, capability: 'web-search', env: cacheEnv }),
        discoverServicesV2({ graphStore: countingStore, db: testDb, capability: 'web-search', env: cacheEnv }),
      ])
      const singlePassCalls = queryCalls
      clearDiscoveryCache()
      queryCalls = 0
      delayMs = 0
      await discoverServicesV2({ graphStore: countingStore, db: testDb, capability: 'web-search', env: cacheEnv })
      assert.equal(singlePassCalls, queryCalls, 'concurrent misses must coalesce into a single query pass')
      co1.candidates[0].name = 'MUTATED_CO1'
      assert.equal(co2.candidates[0].name, 'Cache Search API', 'coalesced callers must get independent clones')
    } finally {
      clearDiscoveryCache()
      testDb.close()
    }
  })

  it('skips caching transient graph-error, honors closed store, invalidates on syncGraphOnce, skips q>256, and LRU-evicts past 500', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    clearDiscoveryCache()
    const testDb = createFullTestSqliteDb()
    insertSvc(testDb, {
      id: 'cache-live-1',
      name: 'Live Cache API',
      description: 'Live graph search',
      url: 'https://live-cache.example.com/v1/api',
      category: 'web-search',
      provider: 'LiveCacheCo',
    })

    const cacheEnv = { GRAPH_ENABLED: 'true', GRAPH_SEARCH_ENABLED: 'true', DISCOVERY_CACHE_TTL_MS: '30000' }

    // 1. Transient graph-error is NOT cached; recovering store serves graph on retry
    let failOnce = true
    let flakyCalls = 0
    const flakyStore = {
      closed: false,
      async query(cypher) {
        flakyCalls += 1
        if (failOnce) {
          failOnce = false
          throw new Error('transient failure')
        }
        if (cypher.includes('[:PROVEN_BY]')) return []
        if (cypher.includes('[:IMPLEMENTS]->(c:Capability)') && cypher.includes('e.id IN $ids')) {
          return [{ id: 'cache-live-1', slug: 'web-search' }]
        }
        return [{ id: 'cache-live-1', authority_score: 0.7, supply_tier: 'verified' }]
      },
    }
    const errRes = await discoverServicesV2({ graphStore: flakyStore, db: testDb, capability: 'web-search', env: cacheEnv })
    assert.equal(errRes.source, 'sqlite-fallback')
    assert.equal(errRes.degraded_reason, 'graph-error')
    const okRes = await discoverServicesV2({ graphStore: flakyStore, db: testDb, capability: 'web-search', env: cacheEnv })
    assert.equal(okRes.source, 'graph')
    assert.equal(okRes.degraded_reason, null)
    assert.ok(flakyCalls >= 2, 'graph-error response must not be cached')

    // 2. Oversized q (>256 chars) bypasses cache
    const longQ = 'a'.repeat(257)
    const callsBeforeLong = flakyCalls
    await discoverServicesV2({ graphStore: flakyStore, db: testDb, q: longQ, env: cacheEnv })
    const callsAfterLong1 = flakyCalls
    await discoverServicesV2({ graphStore: flakyStore, db: testDb, q: longQ, env: cacheEnv })
    assert.ok(flakyCalls > callsAfterLong1 && callsAfterLong1 > callsBeforeLong, 'q.length > 256 must bypass cache')

    // 3. LRU eviction past 500 entries
    clearDiscoveryCache()
    let lruCalls = 0
    const lruStore = {
      closed: false,
      async query(cypher) {
        lruCalls += 1
        if (cypher.includes('MATCH (c:Capability)')) return []
        if (cypher.includes('[:PROVEN_BY]')) return []
        if (cypher.includes('[:IMPLEMENTS]->(c:Capability)') && cypher.includes('e.id IN $ids')) return []
        return []
      },
    }
    // Insert 500 entries (k-0 through k-499)
    for (let i = 0; i < 500; i++) {
      await discoverServicesV2({ graphStore: lruStore, db: testDb, q: `lru-key-${i}`, env: cacheEnv })
    }
    // Touch k-0 so k-1 becomes the least-recently-used entry
    const callsBeforeTouch = lruCalls
    await discoverServicesV2({ graphStore: lruStore, db: testDb, q: 'lru-key-0', env: cacheEnv })
    assert.equal(lruCalls, callsBeforeTouch, 'lru-key-0 should still be cached before 501st entry')

    // Insert 501st entry -> should evict k-1 (oldest untouched), keeping k-0
    await discoverServicesV2({ graphStore: lruStore, db: testDb, q: 'lru-key-500', env: cacheEnv })
    const callsAfter501 = lruCalls
    await discoverServicesV2({ graphStore: lruStore, db: testDb, q: 'lru-key-0', env: cacheEnv })
    assert.equal(lruCalls, callsAfter501, 'recently touched lru-key-0 should remain cached')
    await discoverServicesV2({ graphStore: lruStore, db: testDb, q: 'lru-key-1', env: cacheEnv })
    assert.ok(lruCalls > callsAfter501, 'least-recently-used lru-key-1 must have been evicted')

    // 4. Real :memory: LadybugDB: syncGraphOnce invalidates cache and closed store never returns stale graph hit
    clearDiscoveryCache()
    const store = createGraphStore({ dbPath: ':memory:', env: cacheEnv })
    try {
      await store.applySchema()
      await syncGraphOnce({ database: testDb, graphStore: store, forceFull: true, env: cacheEnv })

      const g1 = await discoverServicesV2({ graphStore: store, db: testDb, capability: 'web-search', env: cacheEnv })
      assert.equal(g1.source, 'graph')
      assert.equal(g1.candidates.length, 1)

      // Add a second endpoint and re-sync -> syncGraphOnce must invalidate cache
      insertSvc(testDb, {
        id: 'cache-live-2',
        name: 'Live Cache API 2',
        description: 'Second graph search',
        url: 'https://live-cache-2.example.com/v1/api',
        category: 'web-search',
        provider: 'LiveCacheCo2',
      })
      await syncGraphOnce({ database: testDb, graphStore: store, forceFull: true, env: cacheEnv })

      const g2 = await discoverServicesV2({ graphStore: store, db: testDb, capability: 'web-search', env: cacheEnv })
      assert.equal(g2.source, 'graph')
      assert.equal(g2.candidates.length, 2, 'syncGraphOnce must invalidate discovery cache')

      // Closing store immediately serves sqlite-fallback (graph-unavailable), never cached 'graph'
      await store.close()
      const closedRes = await discoverServicesV2({ graphStore: store, db: testDb, capability: 'web-search', env: cacheEnv })
      assert.equal(closedRes.source, 'sqlite-fallback')
      assert.equal(closedRes.degraded_reason, 'graph-unavailable')
    } finally {
      if (!store.closed) await store.close()
      clearDiscoveryCache()
      testDb.close()
    }
  })

  it('does not retain rejected in-flight queries and guards against stale writes after clearDiscoveryCache()', async () => {
    const { getOrComputeDiscoveryCache } = await import('../src/queries/discovery-cache.js')
    clearDiscoveryCache()

    // 1. Rejected concurrent compute must not be retained
    let attempts = 0
    const rejectingCall = () => getOrComputeDiscoveryCache({
      key: 'test-reject-key',
      ttlMs: 30_000,
      compute: async () => {
        attempts += 1
        await new Promise((r) => setTimeout(r, 15))
        if (attempts === 1) throw new Error('boom')
        return { ok: true, attempt: attempts }
      },
    })
    await assert.rejects(Promise.all([rejectingCall(), rejectingCall()]), /boom/)
    assert.equal(attempts, 1, 'concurrent failing misses should coalesce into 1 attempt')
    const recovered = await rejectingCall()
    assert.deepEqual(recovered, { ok: true, attempt: 2 }, 'subsequent call must re-execute after rejection')

    // 2. clearDiscoveryCache() while an in-flight miss is pending prevents stale write
    clearDiscoveryCache()
    let resolveSlow
    const slowStarted = new Promise((resolve) => {
      resolveSlow = resolve
    })
    let releaseSlow
    const slowPromise = getOrComputeDiscoveryCache({
      key: 'test-stale-key',
      ttlMs: 30_000,
      compute: () => new Promise((resolve) => {
        releaseSlow = () => resolve({ version: 1 })
        resolveSlow()
      }),
    })
    await slowStarted
    clearDiscoveryCache()
    releaseSlow()
    const staleResult = await slowPromise
    assert.deepEqual(staleResult, { version: 1 })

    let freshCalls = 0
    const freshResult = await getOrComputeDiscoveryCache({
      key: 'test-stale-key',
      ttlMs: 30_000,
      compute: async () => {
        freshCalls += 1
        return { version: 2 }
      },
    })
    assert.equal(freshCalls, 1, 'stale pre-clear in-flight result must not populate cache')
    assert.deepEqual(freshResult, { version: 2 })
    clearDiscoveryCache()
  })
})

describe('input_schema hydration on discovery, capability routes, and fallbacks (#525)', () => {
  it('hydrates valid plain-object input_schema, coerces malformed/oversized/non-object to null, and handles missing column on both SQLite and real :memory: LadybugDB', async (t) => {
    // 1. Minimal DB WITHOUT input_schema column degrades cleanly to input_schema: null
    const minDb = createMinimalSqliteDb()
    try {
      insertSvc(minDb, { id: 'min-no-col', name: 'No Col API', category: 'web-search' })
      const minDisc = await discoverServicesV2({ graphStore: null, db: minDb, capability: 'web-search' })
      assert.equal(minDisc.candidates.length, 1)
      assert.equal(minDisc.candidates[0].input_schema, null)
    } finally {
      minDb.close()
    }

    // 2. Full DB WITH input_schema column across valid, malformed, non-object, and >32 KiB cases
    const testDb = createFullTestSqliteDb()
    testDb.exec('ALTER TABLE services ADD COLUMN input_schema TEXT')
    const validSchema = {
      type: 'object',
      properties: { q: { type: 'string' } },
      required: ['q'],
      queryParams: { q: 'bitcoin' },
    }
    const oversizedSchema = JSON.stringify({
      type: 'object',
      properties: { payload: { type: 'string', description: 'x'.repeat(33 * 1024) } },
    })

    insertSvc(testDb, { id: 'sch-valid', name: 'Valid Schema API', url: 'https://valid.example.com/search', category: 'web-search', protocol: 'x402' })
    insertSvc(testDb, { id: 'sch-bad-json', name: 'Bad JSON API', url: 'https://badjson.example.com/search', category: 'web-search', protocol: 'L402' })
    insertSvc(testDb, { id: 'sch-array', name: 'Array Schema API', url: 'https://array.example.com/search', category: 'web-search', protocol: 'MPP' })
    insertSvc(testDb, { id: 'sch-huge', name: 'Huge Schema API', url: 'https://huge.example.com/search', category: 'web-search', protocol: 'x402' })

    testDb.prepare('UPDATE services SET input_schema = ? WHERE id = ?').run(JSON.stringify(validSchema), 'sch-valid')
    testDb.prepare('UPDATE services SET input_schema = ? WHERE id = ?').run('{not-valid-json', 'sch-bad-json')
    testDb.prepare('UPDATE services SET input_schema = ? WHERE id = ?').run(JSON.stringify(['not', 'an', 'object']), 'sch-array')
    testDb.prepare('UPDATE services SET input_schema = ? WHERE id = ?').run(oversizedSchema, 'sch-huge')

    const verifyResults = (disc, routes, fallbacks) => {
      const byId = new Map(disc.candidates.map((c) => [c.id, c]))
      assert.deepEqual(byId.get('sch-valid').input_schema, validSchema)
      assert.equal(byId.get('sch-bad-json').input_schema, null)
      assert.equal(byId.get('sch-array').input_schema, null)
      assert.equal(byId.get('sch-huge').input_schema, null)

      const routeValid = routes.routes.find((r) => r.id === 'sch-valid')
      assert.deepEqual(routeValid.input_schema, validSchema)
      const fbValid = fallbacks.fallbacks.find((f) => f.id === 'sch-valid')
      assert.ok(fbValid, 'expected sch-valid in fallbacks for sch-bad-json')
      assert.deepEqual(fbValid.input_schema, validSchema)
    }

    try {
      clearDiscoveryCache()
      const sqlDisc = await discoverServicesV2({ graphStore: null, db: testDb, capability: 'web-search', limit: 20 })
      const sqlRoutes = await getCapabilityRoutes({ graphStore: null, db: testDb, slug: 'web-search', limit: 20 })
      const sqlFb = await getServiceFallbacks({ graphStore: null, db: testDb, serviceId: 'sch-bad-json', limit: 20 })
      assert.equal(sqlDisc.source, 'sqlite-fallback')
      verifyResults(sqlDisc, sqlRoutes, sqlFb)

      // 3. Real :memory: LadybugDB graph mode
      if (!assertLadybugOrSkip(t)) return
      const store = createGraphStore({ dbPath: ':memory:', env: { GRAPH_ENABLED: 'true', GRAPH_SEARCH_ENABLED: 'true' } })
      try {
        await store.applySchema()
        await syncGraphOnce({ database: testDb, graphStore: store, forceFull: true, env: { GRAPH_ENABLED: 'true' } })
        clearDiscoveryCache()
        const gDisc = await discoverServicesV2({ graphStore: store, db: testDb, capability: 'web-search', limit: 20 })
        const gRoutes = await getCapabilityRoutes({ graphStore: store, db: testDb, slug: 'web-search', limit: 20 })
        const gFb = await getServiceFallbacks({ graphStore: store, db: testDb, serviceId: 'sch-bad-json', limit: 20 })
        assert.equal(gDisc.source, 'graph')
        assert.equal(gRoutes.source, 'graph')
        assert.equal(gFb.source, 'graph')
        verifyResults(gDisc, gRoutes, gFb)
      } finally {
        if (!store.closed) await store.close()
      }
    } finally {
      clearDiscoveryCache()
      testDb.close()
    }
  })
})

describe('resale_tier hydration on discovery and capability routes (#527)', () => {
  it('propagates resale_tier on getCapabilityRoutes (primary + FALLBACK_FOR fallback) and discoverServicesV2 across SQLite and real :memory: LadybugDB', async (t) => {
    const minDb = createMinimalSqliteDb()
    try {
      insertSvc(minDb, { id: 'min-no-resale', name: 'Minimal Service', category: 'web-search' })
      const minDisc = await discoverServicesV2({ graphStore: null, db: minDb, capability: 'web-search' })
      assert.equal(minDisc.candidates.length, 1)
      assert.equal(minDisc.candidates[0].resale_tier, null)
    } finally {
      minDb.close()
    }

    const testDb = createFullTestSqliteDb()
    testDb.exec('ALTER TABLE services ADD COLUMN resale_tier TEXT')
    insertSvc(testDb, {
      id: 'resale-primary',
      name: 'Wholesale Primary Search',
      url: 'https://wholesale-primary.example.com/v1/search',
      category: 'web-search',
      protocol: 'x402',
      price_usd: 0.5,
      latency_p50_ms: 80,
    })
    insertSvc(testDb, {
      id: 'resale-fallback',
      name: 'Zero COGS Fallback Search',
      url: 'https://zero-fallback.example.com/v1/search',
      category: 'web-search',
      protocol: 'x402',
      price_usd: 0.1,
      latency_p50_ms: 120,
    })
    testDb.prepare('UPDATE services SET resale_tier = ? WHERE id = ?').run('commercial_wholesale', 'resale-primary')
    testDb.prepare('UPDATE services SET resale_tier = ? WHERE id = ?').run('zero_cogs_public', 'resale-fallback')
    testDb.prepare(`
      INSERT INTO fallback_edges (from_service_id, to_service_id, capability_slug, priority, source)
      VALUES ('resale-primary', 'resale-fallback', 'web-search', 10, 'explicit')
    `).run()

    const assertResaleTier = (disc, routes, label) => {
      const byId = new Map(disc.candidates.map((c) => [c.id, c]))
      assert.equal(byId.get('resale-primary')?.resale_tier, 'commercial_wholesale', `${label}: discover primary`)
      assert.equal(byId.get('resale-fallback')?.resale_tier, 'zero_cogs_public', `${label}: discover fallback`)

      const primaryRoute = routes.routes.find((r) => r.id === 'resale-primary')
      assert.ok(primaryRoute, `${label}: expected resale-primary route`)
      assert.equal(primaryRoute.resale_tier, 'commercial_wholesale', `${label}: route primary resale_tier`)
      const fb = primaryRoute.fallbacks.find((f) => f.id === 'resale-fallback')
      assert.ok(fb, `${label}: expected resale-fallback on primary.fallbacks`)
      assert.equal(fb.resale_tier, 'zero_cogs_public', `${label}: route fallback resale_tier`)
    }

    try {
      clearDiscoveryCache()
      const sqlDisc = await discoverServicesV2({ graphStore: null, db: testDb, capability: 'web-search', limit: 20 })
      const sqlRoutes = await getCapabilityRoutes({ graphStore: null, db: testDb, slug: 'web-search', limit: 20 })
      assert.equal(sqlDisc.source, 'sqlite-fallback')
      assert.equal(sqlRoutes.source, 'sqlite-fallback')
      assertResaleTier(sqlDisc, sqlRoutes, 'sqlite-fallback')

      if (!assertLadybugOrSkip(t)) return
      const store = createGraphStore({ dbPath: ':memory:', env: { GRAPH_ENABLED: 'true', GRAPH_SEARCH_ENABLED: 'true' } })
      try {
        await store.applySchema()
        const syncRes = await syncGraphOnce({
          database: testDb,
          graphStore: store,
          forceFull: true,
          env: { GRAPH_ENABLED: 'true' },
        })
        assert.equal(syncRes.ok, true)
        clearDiscoveryCache()
        const gDisc = await discoverServicesV2({ graphStore: store, db: testDb, capability: 'web-search', limit: 20 })
        const gRoutes = await getCapabilityRoutes({ graphStore: store, db: testDb, slug: 'web-search', limit: 20 })
        assert.equal(gDisc.source, 'graph')
        assert.equal(gRoutes.source, 'graph')
        assertResaleTier(gDisc, gRoutes, 'graph')
      } finally {
        if (!store.closed) await store.close()
      }
    } finally {
      clearDiscoveryCache()
      testDb.close()
    }
  })
})

describe('graph-rebuilding short-TTL cache, protocol index plan, and per-DB distinct cache (#556)', () => {
  after(async () => {
    clearDiscoveryCache()
    await closeManagedGraphStore()
  })

  it('caches graph-rebuilding responses with <= 30s TTL cap in discoverServicesV2 and getCapabilityRoutes, respects TTL=0, isolates from graph keys, and keeps graph-error uncached', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    clearDiscoveryCache()
    const dir = mkdtempSync(join(tmpdir(), '402index-rebuilding-cache-'))
    const graphPath = join(dir, 'graph.lbug')
    const testDb = createFullTestSqliteDb()
    insertSvc(testDb, {
      id: 'rb-cache-1',
      name: 'Rebuild Cache Search API',
      url: 'https://rb-cache-1.example.com/v1/search',
      protocol: 'L402',
      category: 'web-search',
      provider: 'RbCacheCo',
    })

    const baseEnv = { GRAPH_ENABLED: 'true', GRAPH_SEARCH_ENABLED: 'true', GRAPH_DB_PATH: graphPath, GRAPH_BUFFER_POOL_MB: '32' }
    const origDateNow = Date.now

    try {
      // Seed live managed store so we can pause a second full reconcile mid-flight
      const init = await syncGraphOnce({ database: testDb, forceFull: true, env: baseEnv })
      assert.equal(init.ok, true)
      const { store: managed } = getReadableGraphStore(baseEnv)
      assert.ok(managed)

      // Instrument SQLite prepare calls to count fallback executions
      let sqlExecCount = 0
      const origPrepare = testDb.prepare.bind(testDb)
      testDb.prepare = (sql) => {
        if (sql.includes('FROM services') && sql.includes('LIMIT @_fetchLimit')) {
          sqlExecCount += 1
        }
        return origPrepare(sql)
      }

      // Pause full reconcile inside its first write barrier -> getReadableGraphStore() returns graph-rebuilding
      let releaseReconcile
      let resolvePaused
      const reconcilePaused = new Promise((resolve) => {
        resolvePaused = resolve
      })
      const origBarrier = managed.withWriteBarrier.bind(managed)
      let pausedOnce = false
      managed.withWriteBarrier = async (fn, opts) => {
        if (!pausedOnce) {
          pausedOnce = true
          resolvePaused()
          await new Promise((resolve) => {
            releaseReconcile = resolve
          })
        }
        return origBarrier(fn, opts)
      }

      const fullSyncPromise = syncGraphOnce({ database: testDb, forceFull: true, env: baseEnv })
      await reconcilePaused
      assert.deepEqual(getReadableGraphStore(baseEnv), { store: null, reason: 'graph-rebuilding' })

      let fakeNow = 2_000_000
      Date.now = () => fakeNow
      clearDiscoveryCache()

      // 1. discoverServicesV2 caches graph-rebuilding with TTL capped at 30_000 even when DISCOVERY_CACHE_TTL_MS=120000
      const longTtlEnv = { ...baseEnv, DISCOVERY_CACHE_TTL_MS: '120000' }
      sqlExecCount = 0
      const d1 = await discoverServicesV2({ db: testDb, capability: 'web-search', env: longTtlEnv })
      assert.equal(d1.source, 'sqlite-fallback')
      assert.equal(d1.degraded_reason, 'graph-rebuilding')
      assert.equal(sqlExecCount, 1)

      fakeNow += 25_000 // +25s -> still cached
      const d2 = await discoverServicesV2({ db: testDb, capability: 'web-search', env: longTtlEnv })
      assert.equal(d2.degraded_reason, 'graph-rebuilding')
      assert.equal(sqlExecCount, 1, 'graph-rebuilding discoverServicesV2 should hit cache within 30s')

      fakeNow += 6_000 // +31s (> 30s cap, < 120s configured) -> expired!
      const d3 = await discoverServicesV2({ db: testDb, capability: 'web-search', env: longTtlEnv })
      assert.equal(d3.degraded_reason, 'graph-rebuilding')
      assert.equal(sqlExecCount, 2, 'graph-rebuilding discoverServicesV2 TTL must be capped at <= 30_000ms')

      // 2. getCapabilityRoutes also caches graph-rebuilding with TTL capped at 30_000
      sqlExecCount = 0
      const r1 = await getCapabilityRoutes({ db: testDb, slug: 'web-search', env: longTtlEnv })
      assert.equal(r1.source, 'sqlite-fallback')
      assert.equal(r1.degraded_reason, 'graph-rebuilding')
      assert.equal(sqlExecCount, 1)

      fakeNow += 25_000
      const r2 = await getCapabilityRoutes({ db: testDb, slug: 'web-search', env: longTtlEnv })
      assert.equal(r2.degraded_reason, 'graph-rebuilding')
      assert.equal(sqlExecCount, 1, 'graph-rebuilding getCapabilityRoutes should hit cache within 30s')

      fakeNow += 6_000
      const r3 = await getCapabilityRoutes({ db: testDb, slug: 'web-search', env: longTtlEnv })
      assert.equal(r3.degraded_reason, 'graph-rebuilding')
      assert.equal(sqlExecCount, 2, 'graph-rebuilding getCapabilityRoutes TTL must be capped at <= 30_000ms')

      // 3. DISCOVERY_CACHE_TTL_MS=0 disables graph-rebuilding caching completely
      const zeroTtlEnv = { ...baseEnv, DISCOVERY_CACHE_TTL_MS: '0' }
      sqlExecCount = 0
      await discoverServicesV2({ db: testDb, capability: 'web-search', env: zeroTtlEnv })
      await discoverServicesV2({ db: testDb, capability: 'web-search', env: zeroTtlEnv })
      assert.equal(sqlExecCount, 2, 'DISCOVERY_CACHE_TTL_MS=0 must disable graph-rebuilding caching for discoverServicesV2')

      sqlExecCount = 0
      await getCapabilityRoutes({ db: testDb, slug: 'web-search', env: zeroTtlEnv })
      await getCapabilityRoutes({ db: testDb, slug: 'web-search', env: zeroTtlEnv })
      assert.equal(sqlExecCount, 2, 'DISCOVERY_CACHE_TTL_MS=0 must disable graph-rebuilding caching for getCapabilityRoutes')

      // 4. graph-error remains uncached in both discoverServicesV2 and getCapabilityRoutes
      const errStore = { closed: false, async query() { throw new Error('boom') } }
      sqlExecCount = 0
      const e1 = await discoverServicesV2({ graphStore: errStore, db: testDb, capability: 'web-search', env: longTtlEnv })
      const e2 = await discoverServicesV2({ graphStore: errStore, db: testDb, capability: 'web-search', env: longTtlEnv })
      assert.equal(e1.degraded_reason, 'graph-error')
      assert.equal(e2.degraded_reason, 'graph-error')
      assert.equal(sqlExecCount, 2, 'graph-error must never be cached in discoverServicesV2')

      sqlExecCount = 0
      const re1 = await getCapabilityRoutes({ graphStore: errStore, db: testDb, slug: 'web-search', env: longTtlEnv })
      const re2 = await getCapabilityRoutes({ graphStore: errStore, db: testDb, slug: 'web-search', env: longTtlEnv })
      assert.equal(re1.degraded_reason, 'graph-error')
      assert.equal(re2.degraded_reason, 'graph-error')
      assert.equal(sqlExecCount, 2, 'graph-error must never be cached in getCapabilityRoutes')

      // 5. Isolation: a live graph store passed explicitly never collides with cached graph-rebuilding key
      const liveFakeStore = {
        closed: false,
        async query(cypher) {
          if (cypher.includes('[:PROVEN_BY]')) return []
          if (cypher.includes('[:IMPLEMENTS]->(c:Capability)') && cypher.includes('e.id IN $ids')) {
            return [{ id: 'rb-cache-1', slug: 'web-search' }]
          }
          if (cypher.includes('[:ACCEPTS]->(:Rail')) return [{ id: 'rb-cache-1' }]
          return [{ id: 'rb-cache-1', authority_score: 0.9, supply_tier: 'verified' }]
        },
      }
      const liveRes = await discoverServicesV2({ graphStore: liveFakeStore, db: testDb, capability: 'web-search', env: longTtlEnv })
      assert.equal(liveRes.source, 'graph')
      assert.equal(liveRes.degraded_reason, null)

      // Resume and finish full reconcile
      Date.now = origDateNow
      releaseReconcile()
      const fullDone = await fullSyncPromise
      assert.equal(fullDone.ok, true)
    } finally {
      Date.now = origDateNow
      clearDiscoveryCache()
      await closeManagedGraphStore()
      testDb.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('uses idx_services_active_protocol_id or idx_services_protocol (no COLLATE NOCASE, no SCAN services) in discoverViaSqlite EXPLAIN QUERY PLAN', async () => {
    const testDb = createFullTestSqliteDb()
    try {
      // Production indexes from src/db.js
      testDb.exec(`
        CREATE INDEX IF NOT EXISTS idx_services_protocol ON services(protocol);
        CREATE INDEX IF NOT EXISTS idx_services_active_protocol_id
          ON services(protocol, id)
          WHERE (status = 'active' OR status IS NULL) AND (provider_deleted = 0 OR provider_deleted IS NULL);
      `)

      // Seed selective dataset: 500 x402 rows + 5 L402 + 5 MPP + 5 both + 500 retired rows
      const seed = testDb.transaction(() => {
        for (let i = 0; i < 500; i++) {
          insertSvc(testDb, { id: `p-x402-${i}`, protocol: 'x402', url: `https://px${i}.example/api`, category: 'data' })
          insertSvc(testDb, { id: `p-ret-${i}`, protocol: 'x402', status: 'retired', url: `https://pr${i}.example/api`, category: 'data' })
        }
        for (let i = 0; i < 5; i++) {
          insertSvc(testDb, { id: `p-l402-${i}`, protocol: 'L402', url: `https://pl${i}.example/api`, category: 'data' })
          insertSvc(testDb, { id: `p-mpp-${i}`, protocol: 'MPP', url: `https://pm${i}.example/api`, category: 'data' })
          insertSvc(testDb, { id: `p-both-${i}`, protocol: 'both', url: `https://pb${i}.example/api`, category: 'data' })
        }
      })
      seed()
      testDb.exec('ANALYZE')

      // Intercept the exact SQL executed by discoverViaSqlite and run EXPLAIN QUERY PLAN on it
      const captured = []
      const origPrepare = testDb.prepare.bind(testDb)
      testDb.prepare = (sql) => {
        const stmt = origPrepare(sql)
        if (sql.includes('FROM services') && sql.includes('LIMIT @_fetchLimit')) {
          const origAll = stmt.all.bind(stmt)
          stmt.all = (params) => {
            captured.push({ sql, params })
            return origAll(params)
          }
        }
        return stmt
      }

      for (const proto of ['L402', 'l402', 'MPP', 'x402', 'both']) {
        captured.length = 0
        const res = await discoverServicesV2({
          graphStore: null,
          db: testDb,
          protocol: proto,
          env: { GRAPH_SEARCH_ENABLED: 'false', DISCOVERY_CACHE_TTL_MS: '0' },
        })
        assert.equal(res.source, 'sqlite-fallback')
        assert.ok(res.candidates.length > 0, `expected results for protocol=${proto}`)
        assert.equal(captured.length, 1, `expected 1 discoverViaSqlite query for protocol=${proto}`)

        const { sql, params } = captured[0]
        assert.doesNotMatch(sql, /COLLATE\s+NOCASE/i, `protocol=${proto} query must not use COLLATE NOCASE: ${sql}`)

        const plan = origPrepare(`EXPLAIN QUERY PLAN ${sql}`).all(params).map((r) => r.detail).join(' | ')
        assert.match(
          plan,
          /USING (?:COVERING )?INDEX idx_services_(?:active_protocol_id|protocol)/,
          `protocol=${proto} must use protocol index, got plan: ${plan}`
        )
        assert.doesNotMatch(plan, /\bSCAN services\b/, `protocol=${proto} must not full-table SCAN services: ${plan}`)
      }
    } finally {
      testDb.close()
    }
  })

  it('caches distinct category and capability_slug scans per-DB across all three sites, isolates DBs, honors includeTemplates, clearDiscoveryCache, and TTL=0', async () => {
    clearDiscoveryCache()
    const dbA = createFullTestSqliteDb()
    const dbB = createFullTestSqliteDb()

    try {
      insertSvc(dbA, { id: 'da-1', name: 'Alpha Search', url: 'https://da1.example/api', category: 'web-search', protocol: 'L402' })
      insertSvc(dbA, { id: 'da-2', name: 'Alpha Backup', url: 'https://da2.example/api', category: 'web-search', protocol: 'x402' })
      insertSvc(dbA, { id: 'da-tpl', name: 'Template Cat API', url: 'https://datpl.example/api', category: 'template-only-cat', is_template: 1, protocol: 'L402' })
      dbA.prepare("INSERT INTO endpoint_capabilities (service_id, capability_slug, confidence, source) VALUES ('da-1', 'neural-search', 1.0, 'explicit')").run()

      insertSvc(dbB, { id: 'db-1', name: 'Beta Weather', url: 'https://db1.example/api', category: 'weather-only', protocol: 'L402' })
      dbB.prepare("INSERT INTO endpoint_capabilities (service_id, capability_slug, confidence, source) VALUES ('db-1', 'rain-radar', 1.0, 'explicit')").run()

      const countDistinct = (targetDb) => {
        const counts = { categories: 0, capabilities: 0 }
        const origPrepare = targetDb.prepare.bind(targetDb)
        targetDb.prepare = (sql) => {
          if (sql.includes('SELECT DISTINCT category FROM services')) counts.categories += 1
          if (sql.includes('SELECT DISTINCT capability_slug FROM endpoint_capabilities')) counts.capabilities += 1
          return origPrepare(sql)
        }
        return counts
      }

      const countsA = countDistinct(dbA)
      const countsB = countDistinct(dbB)
      const cacheOnEnv = { GRAPH_SEARCH_ENABLED: 'false', DISCOVERY_CACHE_TTL_MS: '30000' }
      const cacheOffEnv = { GRAPH_SEARCH_ENABLED: 'false', DISCOVERY_CACHE_TTL_MS: '0' }

      // 1. Repeated calls across all 3 sites on dbA (q=, capability=, capability routes, service fallbacks) hit DISTINCT only ONCE
      await discoverServicesV2({ graphStore: null, db: dbA, q: 'search', env: cacheOnEnv })
      await discoverServicesV2({ graphStore: null, db: dbA, q: 'neural', env: cacheOnEnv })
      await discoverServicesV2({ graphStore: null, db: dbA, capability: 'web-search', env: cacheOnEnv })
      await getCapabilityRoutes({ graphStore: null, db: dbA, slug: 'web-search', env: cacheOnEnv })
      await getServiceFallbacks({ graphStore: null, db: dbA, serviceId: 'da-1', env: cacheOnEnv })
      await getServiceFallbacks({ graphStore: null, db: dbA, serviceId: 'da-1', env: cacheOnEnv })

      assert.equal(countsA.categories, 1, `Expected 1 distinct category scan on dbA, got ${countsA.categories}`)
      assert.equal(countsA.capabilities, 1, `Expected 1 distinct capability_slug scan on dbA, got ${countsA.capabilities}`)

      // 2. includeTemplates: true sees template-only-cat without extra scan
      const tplRes = await discoverServicesV2({
        graphStore: null,
        db: dbA,
        capability: 'template-only-cat',
        includeTemplates: true,
        env: cacheOnEnv,
      })
      assert.deepEqual(tplRes.candidates.map((c) => c.id), ['da-tpl'])
      assert.equal(countsA.categories, 1, 'includeTemplates query should reuse cached distinct categories')

      // 3. Separate DB (dbB) is completely isolated in WeakMap
      const resB = await discoverServicesV2({ graphStore: null, db: dbB, q: 'radar', env: cacheOnEnv })
      assert.deepEqual(resB.candidates.map((c) => c.id), ['db-1'])
      assert.equal(countsB.categories, 1)
      assert.equal(countsB.capabilities, 1)

      // 4. clearDiscoveryCache() invalidates distinct caches
      clearDiscoveryCache()
      await discoverServicesV2({ graphStore: null, db: dbA, q: 'search', env: cacheOnEnv })
      assert.equal(countsA.categories, 2, 'clearDiscoveryCache() must invalidate distinct category cache')
      assert.equal(countsA.capabilities, 2, 'clearDiscoveryCache() must invalidate distinct capability_slug cache')

      // 5. DISCOVERY_CACHE_TTL_MS=0 bypasses distinct caches on every call (including fallbacks)
      await discoverServicesV2({ graphStore: null, db: dbA, q: 'search', env: cacheOffEnv })
      await discoverServicesV2({ graphStore: null, db: dbA, q: 'search', env: cacheOffEnv })
      await getServiceFallbacks({ graphStore: null, db: dbA, serviceId: 'da-1', env: cacheOffEnv })
      assert.ok(countsA.categories >= 5, `TTL=0 must bypass category cache on every call, got ${countsA.categories}`)
      assert.equal(countsA.capabilities, 4, `TTL=0 must bypass capability cache on every call, got ${countsA.capabilities}`)
    } finally {
      clearDiscoveryCache()
      dbA.close()
      dbB.close()
    }
  })
})

describe('Issue #664: healthy-only fallback filtering across SQLite and LadybugDB graph modes', () => {
  function seedFallbackHealthFixture() {
    const testDb = createFullTestSqliteDb()
    testDb.exec('ALTER TABLE services ADD COLUMN privacy_tier TEXT')
    testDb.exec('ALTER TABLE services ADD COLUMN supply_tier TEXT')

    const insertWithPrivacy = (overrides) => {
      const id = insertSvc(testDb, overrides)
      if (overrides.privacy_tier !== undefined) {
        testDb.prepare('UPDATE services SET privacy_tier = ? WHERE id = ?').run(overrides.privacy_tier, id)
      }
      if (overrides.supply_tier !== undefined) {
        testDb.prepare('UPDATE services SET supply_tier = ? WHERE id = ?').run(overrides.supply_tier, id)
      }
      return id
    }

    // Primary service (unhealthy primary route must STILL appear as primary in getCapabilityRoutes)
    insertWithPrivacy({
      id: 'fh-primary',
      name: 'Primary Price Oracle',
      url: 'https://primary.fh.example/price',
      protocol: 'L402',
      category: 'finance/pricing',
      health_status: 'degraded',
      privacy_tier: 'green',
      price_usd: 0.01,
    })

    // 1-hop fallback_edges targets: 1 healthy green, 1 degraded green, 1 down green, 1 unknown green, 1 healthy yellow
    insertWithPrivacy({
      id: 'fh-1hop-healthy-green',
      name: '1-Hop Healthy Green',
      url: 'https://fb1-healthy-green.fh.example/price',
      protocol: 'L402',
      category: 'finance/pricing',
      health_status: 'healthy',
      privacy_tier: 'green',
      price_usd: 0.02,
    })
    insertWithPrivacy({
      id: 'fh-1hop-degraded-green',
      name: '1-Hop Degraded Green',
      url: 'https://fb1-degraded-green.fh.example/price',
      protocol: 'L402',
      category: 'finance/pricing',
      health_status: 'degraded',
      privacy_tier: 'green',
      price_usd: 0.01,
    })
    insertWithPrivacy({
      id: 'fh-1hop-down-green',
      name: '1-Hop Down Green',
      url: 'https://fb1-down-green.fh.example/price',
      protocol: 'L402',
      category: 'finance/pricing',
      health_status: 'down',
      privacy_tier: 'green',
      price_usd: 0.01,
    })
    insertWithPrivacy({
      id: 'fh-1hop-unknown-green',
      name: '1-Hop Unknown Green',
      url: 'https://fb1-unknown-green.fh.example/price',
      protocol: 'L402',
      category: 'finance/pricing',
      health_status: 'unknown',
      privacy_tier: 'green',
      price_usd: 0.01,
    })
    insertWithPrivacy({
      id: 'fh-1hop-healthy-yellow',
      name: '1-Hop Healthy Yellow',
      url: 'https://fb1-healthy-yellow.fh.example/price',
      protocol: 'x402',
      category: 'finance/pricing',
      health_status: 'healthy',
      privacy_tier: 'yellow',
      price_usd: 0.02,
    })

    // 2-hop targets behind the DOWN intermediate node fh-1hop-down-green:
    // - fh-2hop-healthy-green MUST be returned (proving mid is NOT filtered to healthy)
    // - fh-2hop-degraded-green, fh-2hop-down-green, fh-2hop-unknown-green MUST be excluded
    insertWithPrivacy({
      id: 'fh-2hop-healthy-green',
      name: '2-Hop Healthy Green',
      url: 'https://fb2-healthy-green.fh.example/price',
      protocol: 'MPP',
      category: 'finance/pricing',
      health_status: 'healthy',
      privacy_tier: 'green',
      price_usd: 0.03,
    })
    insertWithPrivacy({
      id: 'fh-2hop-degraded-green',
      name: '2-Hop Degraded Green',
      url: 'https://fb2-degraded-green.fh.example/price',
      protocol: 'MPP',
      category: 'finance/pricing',
      health_status: 'degraded',
      privacy_tier: 'green',
      price_usd: 0.01,
    })
    insertWithPrivacy({
      id: 'fh-2hop-down-green',
      name: '2-Hop Down Green',
      url: 'https://fb2-down-green.fh.example/price',
      protocol: 'MPP',
      category: 'finance/pricing',
      health_status: 'down',
      privacy_tier: 'green',
      price_usd: 0.01,
    })
    insertWithPrivacy({
      id: 'fh-2hop-unknown-green',
      name: '2-Hop Unknown Green',
      url: 'https://fb2-unknown-green.fh.example/price',
      protocol: 'MPP',
      category: 'finance/pricing',
      health_status: 'unknown',
      privacy_tier: 'green',
      price_usd: 0.01,
    })

    // Exact-URL siblings of fh-primary: 1 healthy green, 1 down green, 1 degraded green, 1 unknown green
    insertWithPrivacy({
      id: 'fh-exact-healthy-green',
      name: 'Exact URL Healthy Green',
      url: 'https://primary.fh.example/price',
      protocol: 'x402',
      category: 'finance/pricing',
      health_status: 'healthy',
      privacy_tier: 'green',
      price_usd: 0.02,
    })
    insertWithPrivacy({
      id: 'fh-exact-down-green',
      name: 'Exact URL Down Green',
      url: 'https://primary.fh.example/price',
      protocol: 'MPP',
      category: 'finance/pricing',
      health_status: 'down',
      privacy_tier: 'green',
      price_usd: 0.01,
    })
    insertWithPrivacy({
      id: 'fh-exact-degraded-green',
      name: 'Exact URL Degraded Green',
      url: 'https://primary.fh.example/price',
      protocol: 'both',
      category: 'finance/pricing',
      health_status: 'degraded',
      privacy_tier: 'green',
      price_usd: 0.01,
    })

    // Stale-graph candidate: starts healthy at LadybugDB sync time, later marked down in SQLite
    insertWithPrivacy({
      id: 'fh-stale-becomes-down',
      name: 'Stale Graph Candidate',
      url: 'https://stale-down.fh.example/price',
      protocol: 'L402',
      category: 'finance/pricing',
      health_status: 'healthy',
      privacy_tier: 'green',
      price_usd: 0.015,
    })

    testDb.prepare(`
      INSERT INTO fallback_edges (from_service_id, to_service_id, capability_slug, priority, source)
      VALUES
        ('fh-primary', 'fh-1hop-degraded-green', 'finance-pricing', 1, 'explicit'),
        ('fh-primary', 'fh-1hop-down-green', 'finance-pricing', 2, 'explicit'),
        ('fh-primary', 'fh-1hop-unknown-green', 'finance-pricing', 3, 'explicit'),
        ('fh-primary', 'fh-stale-becomes-down', 'finance-pricing', 4, 'explicit'),
        ('fh-primary', 'fh-1hop-healthy-yellow', 'finance-pricing', 5, 'explicit'),
        ('fh-primary', 'fh-1hop-healthy-green', 'finance-pricing', 6, 'explicit'),
        ('fh-1hop-down-green', 'fh-2hop-degraded-green', 'finance-pricing', 1, 'explicit'),
        ('fh-1hop-down-green', 'fh-2hop-down-green', 'finance-pricing', 2, 'explicit'),
        ('fh-1hop-down-green', 'fh-2hop-unknown-green', 'finance-pricing', 3, 'explicit'),
        ('fh-1hop-down-green', 'fh-2hop-healthy-green', 'finance-pricing', 4, 'explicit')
    `).run()

    return testDb
  }

  it('excludes degraded/down/unknown 1-hop, 2-hop, and exact_url fallbacks while preserving healthy 2-hop via down mid, unfiltered primaries, and green privacyTier in sqlite-fallback mode', async () => {
    const testDb = seedFallbackHealthFixture()
    try {
      const env = { GRAPH_SEARCH_ENABLED: 'false', DISCOVERY_CACHE_TTL_MS: '0' }
      const excludedIds = [
        'fh-1hop-degraded-green',
        'fh-1hop-down-green',
        'fh-1hop-unknown-green',
        'fh-2hop-degraded-green',
        'fh-2hop-down-green',
        'fh-2hop-unknown-green',
        'fh-exact-down-green',
        'fh-exact-degraded-green',
      ]

      // 1. getServiceFallbacks (unfiltered privacyTier)
      const fbAll = await getServiceFallbacks({ graphStore: null, db: testDb, serviceId: 'fh-primary', limit: 20, env })
      assert.equal(fbAll.source, 'sqlite-fallback')
      const fbAllIds = fbAll.fallbacks.map(f => f.id)
      for (const badId of excludedIds) {
        assert.equal(fbAllIds.includes(badId), false, `[sqlite getServiceFallbacks] must exclude unhealthy ${badId}`)
      }
      assert.ok(fbAllIds.includes('fh-1hop-healthy-green'), '[sqlite getServiceFallbacks] must include healthy 1-hop')
      assert.ok(fbAllIds.includes('fh-exact-healthy-green'), '[sqlite getServiceFallbacks] must include healthy exact_url sibling')
      assert.ok(fbAllIds.includes('fh-2hop-healthy-green'), '[sqlite getServiceFallbacks] must include healthy 2-hop via down mid')
      assert.ok(fbAll.fallbacks.every(f => f.health_status === 'healthy'), 'all fallbacks must be healthy')

      // 2. getServiceFallbacks with privacyTier='green'
      const fbGreen = await getServiceFallbacks({
        graphStore: null,
        db: testDb,
        serviceId: 'fh-primary',
        privacyTier: 'green',
        limit: 20,
        env,
      })
      const fbGreenIds = fbGreen.fallbacks.map(f => f.id)
      assert.ok(fbGreenIds.includes('fh-1hop-healthy-green'), '[sqlite green] must not starve healthy green 1-hop')
      assert.ok(fbGreenIds.includes('fh-2hop-healthy-green'), '[sqlite green] must include healthy green 2-hop via down mid')
      assert.ok(fbGreenIds.includes('fh-exact-healthy-green'), '[sqlite green] must include healthy green exact_url')
      assert.equal(fbGreenIds.includes('fh-1hop-healthy-yellow'), false, '[sqlite green] must exclude yellow fallback')
      assert.ok(fbGreen.fallbacks.every(f => f.health_status === 'healthy' && f.privacy_tier === 'green'))

      // 3. getCapabilityRoutes: primary route stays unfiltered on health_status, fallbacks are healthy-only
      const routesAll = await getCapabilityRoutes({ graphStore: null, db: testDb, slug: 'finance-pricing', limit: 50, env })
      assert.equal(routesAll.source, 'sqlite-fallback')
      const primaryRoute = routesAll.routes.find(r => r.id === 'fh-primary')
      assert.ok(primaryRoute, '[sqlite getCapabilityRoutes] must keep degraded primary route unfiltered')
      for (const badId of excludedIds) {
        assert.equal(
          primaryRoute.fallbacks.some(f => f.id === badId),
          false,
          `[sqlite getCapabilityRoutes] must exclude unhealthy fallback ${badId}`
        )
      }
      assert.ok(primaryRoute.fallbacks.every(f => f.health_status === 'healthy'))

      // 4. getCapabilityRoutes with privacyTier='green'
      const routesGreen = await getCapabilityRoutes({
        graphStore: null,
        db: testDb,
        slug: 'finance-pricing',
        privacyTier: 'green',
        limit: 50,
        env,
      })
      const greenPrimary = routesGreen.routes.find(r => r.id === 'fh-primary')
      assert.ok(greenPrimary, '[sqlite green getCapabilityRoutes] must keep green primary route')
      assert.ok(greenPrimary.fallbacks.some(f => f.id === 'fh-1hop-healthy-green'), '[sqlite green getCapabilityRoutes] must include healthy green fallback')
      assert.equal(greenPrimary.fallbacks.some(f => f.id === 'fh-1hop-healthy-yellow'), false)
      assert.ok(greenPrimary.fallbacks.every(f => f.health_status === 'healthy' && f.privacy_tier === 'green'))
    } finally {
      testDb.close()
    }
  })

  it('excludes unhealthy and stale-graph fallbacks while preserving healthy 2-hop via down mid, unfiltered primaries, and green privacyTier in real :memory: LadybugDB', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const testDb = seedFallbackHealthFixture()
    const store = createGraphStore({ dbPath: ':memory:', env: { GRAPH_ENABLED: 'true' } })
    try {
      await store.applySchema()
      const syncRes = await syncGraphOnce({
        database: testDb,
        graphStore: store,
        forceFull: true,
        env: { GRAPH_ENABLED: 'true' },
      })
      assert.equal(syncRes.ok, true)

      // Mutate SQLite ONLY (without re-syncing LadybugDB) to test stale-graph leakage prevention
      testDb.prepare("UPDATE services SET health_status = 'down' WHERE id = 'fh-stale-becomes-down'").run()

      const env = { GRAPH_SEARCH_ENABLED: 'true', DISCOVERY_CACHE_TTL_MS: '0' }
      const excludedIds = [
        'fh-1hop-degraded-green',
        'fh-1hop-down-green',
        'fh-1hop-unknown-green',
        'fh-2hop-degraded-green',
        'fh-2hop-down-green',
        'fh-2hop-unknown-green',
        'fh-exact-down-green',
        'fh-exact-degraded-green',
        'fh-stale-becomes-down',
      ]

      // 1. getServiceFallbacks (unfiltered privacyTier)
      const fbAll = await getServiceFallbacks({ graphStore: store, db: testDb, serviceId: 'fh-primary', limit: 20, env })
      assert.equal(fbAll.source, 'graph')
      assert.equal(fbAll.degraded_reason, null)
      const fbAllIds = fbAll.fallbacks.map(f => f.id)
      for (const badId of excludedIds) {
        assert.equal(fbAllIds.includes(badId), false, `[graph getServiceFallbacks] must exclude ${badId}`)
      }
      assert.ok(fbAllIds.includes('fh-1hop-healthy-green'), '[graph getServiceFallbacks] must include healthy 1-hop')
      assert.ok(fbAllIds.includes('fh-exact-healthy-green'), '[graph getServiceFallbacks] must include healthy exact_url sibling')
      assert.ok(fbAllIds.includes('fh-2hop-healthy-green'), '[graph getServiceFallbacks] must include healthy 2-hop via down mid')
      assert.ok(fbAll.fallbacks.every(f => f.health_status === 'healthy'))

      // 2. getServiceFallbacks with privacyTier='green'
      const fbGreen = await getServiceFallbacks({
        graphStore: store,
        db: testDb,
        serviceId: 'fh-primary',
        privacyTier: 'green',
        limit: 20,
        env,
      })
      assert.equal(fbGreen.source, 'graph')
      const fbGreenIds = fbGreen.fallbacks.map(f => f.id)
      assert.ok(fbGreenIds.includes('fh-1hop-healthy-green'), '[graph green] must include healthy green 1-hop')
      assert.ok(fbGreenIds.includes('fh-2hop-healthy-green'), '[graph green] must include healthy green 2-hop via down mid')
      assert.ok(fbGreenIds.includes('fh-exact-healthy-green'), '[graph green] must include healthy green exact_url')
      assert.equal(fbGreenIds.includes('fh-stale-becomes-down'), false, '[graph green] must exclude stale-graph down row')
      assert.equal(fbGreenIds.includes('fh-1hop-healthy-yellow'), false, '[graph green] must exclude yellow row')
      assert.ok(fbGreen.fallbacks.every(f => f.health_status === 'healthy' && f.privacy_tier === 'green'))

      // 3. getCapabilityRoutes (unfiltered privacyTier)
      const routesAll = await getCapabilityRoutes({ graphStore: store, db: testDb, slug: 'finance-pricing', limit: 50, env })
      assert.equal(routesAll.source, 'graph')
      assert.equal(routesAll.degraded_reason, null)
      const primaryRoute = routesAll.routes.find(r => r.id === 'fh-primary')
      assert.ok(primaryRoute, '[graph getCapabilityRoutes] must keep degraded primary route unfiltered')
      for (const badId of excludedIds) {
        assert.equal(
          primaryRoute.fallbacks.some(f => f.id === badId),
          false,
          `[graph getCapabilityRoutes] must exclude ${badId}`
        )
      }
      assert.ok(primaryRoute.fallbacks.some(f => f.id === 'fh-1hop-healthy-green'), '[graph getCapabilityRoutes] must include healthy 1-hop')
      assert.ok(primaryRoute.fallbacks.some(f => f.id === 'fh-2hop-healthy-green'), '[graph getCapabilityRoutes] must include healthy 2-hop via down mid')
      assert.ok(primaryRoute.fallbacks.every(f => f.health_status === 'healthy'))

      // 4. getCapabilityRoutes with privacyTier='green'
      const routesGreen = await getCapabilityRoutes({
        graphStore: store,
        db: testDb,
        slug: 'finance-pricing',
        privacyTier: 'green',
        limit: 50,
        env,
      })
      assert.equal(routesGreen.source, 'graph')
      const greenPrimary = routesGreen.routes.find(r => r.id === 'fh-primary')
      assert.ok(greenPrimary)
      assert.ok(greenPrimary.fallbacks.some(f => f.id === 'fh-1hop-healthy-green'))
      assert.ok(greenPrimary.fallbacks.some(f => f.id === 'fh-2hop-healthy-green'))
      assert.equal(greenPrimary.fallbacks.some(f => f.id === 'fh-stale-becomes-down'), false)
      assert.equal(greenPrimary.fallbacks.some(f => f.id === 'fh-1hop-healthy-yellow'), false)
      assert.ok(greenPrimary.fallbacks.every(f => f.health_status === 'healthy' && f.privacy_tier === 'green'))
    } finally {
      if (!store.closed) await store.close()
      testDb.close()
    }
  })
})

describe('Issue #680: same-capability trusted 2-hop fallback filtering across SQLite and LadybugDB', () => {
  function seedTwoHopFixture() {
    const testDb = createFullTestSqliteDb()
    testDb.exec('ALTER TABLE services ADD COLUMN privacy_tier TEXT')
    testDb.exec('ALTER TABLE services ADD COLUMN supply_tier TEXT')

    const insertNode = (overrides) => {
      const id = insertSvc(testDb, {
        protocol: 'L402',
        health_status: 'healthy',
        ...overrides,
      })
      testDb.prepare('UPDATE services SET privacy_tier = ? WHERE id = ?').run(overrides.privacy_tier ?? 'green', id)
      if (overrides.supply_tier !== undefined) {
        testDb.prepare('UPDATE services SET supply_tier = ? WHERE id = ?').run(overrides.supply_tier, id)
      }
      return id
    }

    // Primary service in onchain-data
    insertNode({ id: 'h2-primary', name: 'Primary BTC Fee Oracle', category: 'onchain-data', url: 'https://primary.h2.example/fee' })

    // 1. Cross-capability 2-hop chain: primary (onchain-data) -> mid (onchain-data + finance-pricing) -> fb-cross (finance-pricing)
    insertNode({ id: 'h2-mid-cross', name: 'Dual-Cap Mid', category: 'onchain-data', url: 'https://mid-cross.h2.example/api' })
    insertNode({ id: 'h2-fb-cross', name: 'Unrelated GPU Arbitrage', category: 'finance-pricing', url: 'https://fb-cross.h2.example/api' })
    testDb.prepare(`
      INSERT INTO endpoint_capabilities (service_id, capability_slug, confidence, source)
      VALUES
        ('h2-mid-cross', 'onchain-data', 1.0, 'explicit'),
        ('h2-mid-cross', 'finance-pricing', 1.0, 'explicit')
    `).run()

    // 2. Blank / whitespace / null capability 2-hop chains
    insertNode({ id: 'h2-mid-blank', name: 'Blank Cap Mid', category: 'iso-mid-blank', url: 'https://mid-blank.h2.example/api' })
    insertNode({ id: 'h2-fb-blank-empty', name: 'Blank Empty FB', category: 'iso-fb-blank-empty', url: 'https://fb-blank-empty.h2.example/api' })
    insertNode({ id: 'h2-fb-blank-ws', name: 'Blank Whitespace FB', category: 'iso-fb-blank-ws', url: 'https://fb-blank-ws.h2.example/api' })
    insertNode({ id: 'h2-fb-blank-null', name: 'Blank Null FB', category: 'iso-fb-blank-null', url: 'https://fb-blank-null.h2.example/api' })

    // 3. Derived and mixed-source 2-hop chains (isolated categories + undeclared edge capabilities so ONLY 2-hop can reach them)
    insertNode({ id: 'h2-mid-derived-both', name: 'Mid Derived Both', category: 'iso-mid-db', url: 'https://mid-db.h2.example/api' })
    insertNode({ id: 'h2-fb-derived-both', name: 'FB Derived Both', category: 'iso-fb-db', url: 'https://fb-db.h2.example/api' })
    insertNode({ id: 'h2-mid-derived-hop1', name: 'Mid Derived Hop1', category: 'iso-mid-dh1', url: 'https://mid-dh1.h2.example/api' })
    insertNode({ id: 'h2-fb-derived-hop1', name: 'FB Derived Hop1', category: 'iso-fb-dh1', url: 'https://fb-dh1.h2.example/api' })
    insertNode({ id: 'h2-mid-derived-hop2', name: 'Mid Derived Hop2', category: 'iso-mid-dh2', url: 'https://mid-dh2.h2.example/api' })
    insertNode({ id: 'h2-fb-derived-hop2', name: 'FB Derived Hop2', category: 'iso-fb-dh2', url: 'https://fb-dh2.h2.example/api' })

    // 4. Valid same-capability trusted 2-hop chains (including via a DOWN intermediate node + green/yellow privacyTier check)
    insertNode({ id: 'h2-mid-down-cc', name: 'Down Mid Curated', category: 'iso-mid-cc', health_status: 'down', url: 'https://mid-cc.h2.example/api' })
    insertNode({ id: 'h2-fb-valid-cc', name: 'Valid Curated 2-Hop', category: 'iso-fb-cc', url: 'https://fb-cc.h2.example/api' })
    insertNode({ id: 'h2-fb-valid-cc-yellow', name: 'Valid Curated Yellow 2-Hop', category: 'iso-fb-cc-y', privacy_tier: 'yellow', url: 'https://fb-cc-y.h2.example/api' })

    insertNode({ id: 'h2-mid-ec', name: 'Mid Explicit-Curated', category: 'iso-mid-ec', url: 'https://mid-ec.h2.example/api' })
    insertNode({ id: 'h2-fb-valid-ec', name: 'Valid Explicit-Curated 2-Hop', category: 'iso-fb-ec', url: 'https://fb-ec.h2.example/api' })

    insertNode({ id: 'h2-mid-xe', name: 'Mid ExactUrl-Explicit', category: 'iso-mid-xe', url: 'https://mid-xe.h2.example/api' })
    insertNode({ id: 'h2-fb-valid-xe', name: 'Valid ExactUrl-Explicit 2-Hop', category: 'iso-fb-xe', url: 'https://fb-xe.h2.example/api' })

    // 5. Multi-capability (primary, mid) pair: higher-priority derived on cap A + curated on cap B
    insertNode({ id: 'h2-mid-multi', name: 'Multi-Cap Mid', category: 'iso-mid-multi', url: 'https://mid-multi.h2.example/api' })
    insertNode({ id: 'h2-fb-multi-capA', name: 'Multi CapA FB', category: 'iso-fb-multi-a', url: 'https://fb-multi-a.h2.example/api' })
    insertNode({ id: 'h2-fb-multi-capB', name: 'Multi CapB FB', category: 'iso-fb-multi-b', url: 'https://fb-multi-b.h2.example/api' })

    testDb.prepare(`
      INSERT INTO fallback_edges (from_service_id, to_service_id, capability_slug, priority, source)
      VALUES
        ('h2-primary', 'h2-mid-cross', 'onchain-data', 10, 'curated'),
        ('h2-mid-cross', 'h2-fb-cross', 'finance-pricing', 15, 'curated'),

        ('h2-primary', 'h2-mid-blank', '', 10, 'explicit'),
        ('h2-mid-blank', 'h2-fb-blank-empty', '', 15, 'explicit'),
        ('h2-primary', 'h2-mid-blank', '   ', 10, 'explicit'),
        ('h2-mid-blank', 'h2-fb-blank-ws', '   ', 15, 'explicit'),

        ('h2-primary', 'h2-mid-derived-both', 'undeclared-derived-both', 5, 'derived'),
        ('h2-mid-derived-both', 'h2-fb-derived-both', 'undeclared-derived-both', 6, 'derived'),
        ('h2-primary', 'h2-mid-derived-hop1', 'undeclared-derived-hop1', 5, 'derived'),
        ('h2-mid-derived-hop1', 'h2-fb-derived-hop1', 'undeclared-derived-hop1', 6, 'curated'),
        ('h2-primary', 'h2-mid-derived-hop2', 'undeclared-derived-hop2', 5, 'curated'),
        ('h2-mid-derived-hop2', 'h2-fb-derived-hop2', 'undeclared-derived-hop2', 6, 'derived'),

        ('h2-primary', 'h2-mid-down-cc', 'trusted-cap-cc', 12, 'curated'),
        ('h2-mid-down-cc', 'h2-fb-valid-cc', 'trusted-cap-cc', 18, 'curated'),
        ('h2-mid-down-cc', 'h2-fb-valid-cc-yellow', 'trusted-cap-cc', 7, 'curated'),
        ('h2-primary', 'h2-mid-ec', 'trusted-cap-ec', 15, 'explicit'),
        ('h2-mid-ec', 'h2-fb-valid-ec', 'trusted-cap-ec', 25, 'curated'),
        ('h2-primary', 'h2-mid-xe', 'trusted-cap-xe', 10, 'exact_url'),
        ('h2-mid-xe', 'h2-fb-valid-xe', 'trusted-cap-xe', 22, 'explicit'),

        ('h2-primary', 'h2-mid-multi', 'multi-cap-a', 5, 'derived'),
        ('h2-primary', 'h2-mid-multi', 'multi-cap-b', 40, 'curated'),
        ('h2-mid-multi', 'h2-fb-multi-capA', 'multi-cap-a', 10, 'curated'),
        ('h2-mid-multi', 'h2-fb-multi-capB', 'multi-cap-b', 17, 'curated')
    `).run()

    return testDb
  }

  function assertTwoHopSemantics(resAll, resGreen, mode) {
    const byIdAll = new Map(resAll.fallbacks.map(f => [f.id, f]))
    const byIdGreen = new Map(resGreen.fallbacks.map(f => [f.id, f]))

    const forbidden = [
      'h2-fb-cross',
      'h2-fb-blank-empty',
      'h2-fb-blank-ws',
      'h2-fb-blank-null',
      'h2-fb-derived-both',
      'h2-fb-derived-hop1',
      'h2-fb-derived-hop2',
      'h2-fb-multi-capA',
      'h2-mid-down-cc',
    ]

    for (const badId of forbidden) {
      assert.equal(byIdAll.has(badId), false, `[${mode} unfiltered] must exclude ${badId}`)
      assert.equal(byIdGreen.has(badId), false, `[${mode} green] must exclude ${badId}`)
    }

    // Valid same-capability trusted 2-hop chains (including via down mid)
    for (const [id, expectedPriority] of [
      ['h2-fb-valid-cc', 30],
      ['h2-fb-valid-ec', 40],
      ['h2-fb-valid-xe', 32],
      ['h2-fb-multi-capB', 57],
    ]) {
      const entryAll = byIdAll.get(id)
      assert.ok(entryAll, `[${mode} unfiltered] must include valid 2-hop ${id}`)
      assert.equal(entryAll.hops, 2, `[${mode} unfiltered] ${id} must have hops=2`)
      assert.equal(entryAll.priority, expectedPriority, `[${mode} unfiltered] ${id} must sum priorities to ${expectedPriority}`)

      const entryGreen = byIdGreen.get(id)
      assert.ok(entryGreen, `[${mode} green] must include valid green 2-hop ${id}`)
      assert.equal(entryGreen.hops, 2, `[${mode} green] ${id} must have hops=2`)
      assert.equal(entryGreen.priority, expectedPriority, `[${mode} green] ${id} must sum priorities to ${expectedPriority}`)
    }

    // Yellow valid 2-hop appears unfiltered, excluded with privacyTier='green'
    const yellowAll = byIdAll.get('h2-fb-valid-cc-yellow')
    assert.ok(yellowAll, `[${mode} unfiltered] must include yellow valid 2-hop`)
    assert.equal(yellowAll.hops, 2)
    assert.equal(yellowAll.priority, 19)
    assert.equal(byIdGreen.has('h2-fb-valid-cc-yellow'), false, `[${mode} green] must exclude yellow valid 2-hop`)
    assert.ok(resGreen.fallbacks.every(f => f.privacy_tier === 'green'), `[${mode} green] every fallback must be green`)
  }

  it('enforces same-capability non-blank trusted 2-hop traversal and multi-capability join parity in real :memory: SQLite', async () => {
    const testDb = seedTwoHopFixture()
    try {
      const env = { GRAPH_SEARCH_ENABLED: 'false', DISCOVERY_CACHE_TTL_MS: '0' }
      const resAll = await getServiceFallbacks({ graphStore: null, db: testDb, serviceId: 'h2-primary', limit: 50, env })
      const resGreen = await getServiceFallbacks({
        graphStore: null,
        db: testDb,
        serviceId: 'h2-primary',
        privacyTier: 'green',
        limit: 50,
        env,
      })
      assert.equal(resAll.source, 'sqlite-fallback')
      assert.equal(resGreen.source, 'sqlite-fallback')
      assertTwoHopSemantics(resAll, resGreen, 'sqlite-fallback')
    } finally {
      testDb.close()
    }
  })

  it('enforces same-capability non-blank trusted 2-hop traversal and multi-capability join parity in real :memory: LadybugDB', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const testDb = seedTwoHopFixture()
    const store = createGraphStore({ dbPath: ':memory:', env: { GRAPH_ENABLED: 'true' } })
    try {
      await store.applySchema()
      const syncRes = await syncGraphOnce({
        database: testDb,
        graphStore: store,
        forceFull: true,
        env: { GRAPH_ENABLED: 'true' },
      })
      assert.equal(syncRes.ok, true)

      // Inject empty, whitespace, and NULL capability FALLBACK_FOR edges directly into LadybugDB
      // (syncGraphOnce strips blank slugs during sync, so direct injection tests hop2Query itself)
      await store.query(`
        MATCH (mid:Endpoint {id: 'h2-mid-blank'}), (p:Endpoint {id: 'h2-primary'}),
              (fbEmpty:Endpoint {id: 'h2-fb-blank-empty'}),
              (fbWs:Endpoint {id: 'h2-fb-blank-ws'}),
              (fbNull:Endpoint {id: 'h2-fb-blank-null'})
        CREATE (mid)-[:FALLBACK_FOR {capability: '', priority: 10, source: 'explicit'}]->(p),
               (fbEmpty)-[:FALLBACK_FOR {capability: '', priority: 15, source: 'explicit'}]->(mid),
               (mid)-[:FALLBACK_FOR {capability: '   ', priority: 10, source: 'explicit'}]->(p),
               (fbWs)-[:FALLBACK_FOR {capability: '   ', priority: 15, source: 'explicit'}]->(mid),
               (mid)-[:FALLBACK_FOR {priority: 10, source: 'explicit'}]->(p),
               (fbNull)-[:FALLBACK_FOR {priority: 15, source: 'explicit'}]->(mid)
      `)

      const env = { GRAPH_SEARCH_ENABLED: 'true', DISCOVERY_CACHE_TTL_MS: '0' }
      const resAll = await getServiceFallbacks({ graphStore: store, db: testDb, serviceId: 'h2-primary', limit: 50, env })
      const resGreen = await getServiceFallbacks({
        graphStore: store,
        db: testDb,
        serviceId: 'h2-primary',
        privacyTier: 'green',
        limit: 50,
        env,
      })
      assert.equal(resAll.source, 'graph')
      assert.equal(resAll.degraded_reason, null)
      assert.equal(resGreen.source, 'graph')
      assert.equal(resGreen.degraded_reason, null)
      assertTwoHopSemantics(resAll, resGreen, 'graph')
    } finally {
      if (!store.closed) await store.close()
      testDb.close()
    }
  })

  it('fails closed (skips 2-hop without throwing) in SQLite when legacy fallback_edges omits capability_slug', async () => {
    const legacyDb = createMinimalSqliteDb()
    try {
      legacyDb.exec(`
        CREATE TABLE fallback_edges (
          from_service_id TEXT NOT NULL,
          to_service_id TEXT NOT NULL,
          priority INTEGER NOT NULL DEFAULT 100,
          source TEXT NOT NULL DEFAULT 'explicit'
        );
      `)
      insertSvc(legacyDb, { id: 'legacy-primary', category: 'iso-leg-primary', url: 'https://leg-p.example/api' })
      insertSvc(legacyDb, { id: 'legacy-mid', category: 'iso-leg-mid', url: 'https://leg-m.example/api' })
      insertSvc(legacyDb, { id: 'legacy-hop2', category: 'iso-leg-hop2', url: 'https://leg-h2.example/api' })
      legacyDb.prepare(`
        INSERT INTO fallback_edges (from_service_id, to_service_id, priority, source)
        VALUES
          ('legacy-primary', 'legacy-mid', 10, 'explicit'),
          ('legacy-mid', 'legacy-hop2', 20, 'explicit')
      `).run()

      const res = await getServiceFallbacks({
        graphStore: null,
        db: legacyDb,
        serviceId: 'legacy-primary',
        limit: 20,
        env: { GRAPH_SEARCH_ENABLED: 'false', DISCOVERY_CACHE_TTL_MS: '0' },
      })
      assert.equal(res.source, 'sqlite-fallback')
      assert.ok(res.fallbacks.some(f => f.id === 'legacy-mid' && f.hops === 1), 'legacy schema must still return 1-hop fallback')
      assert.equal(res.fallbacks.some(f => f.id === 'legacy-hop2'), false, 'legacy schema without capability_slug must skip 2-hop traversal')
    } finally {
      legacyDb.close()
    }
  })
})
