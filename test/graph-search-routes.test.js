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
} from '../src/queries/graph-search.js'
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
    assert.equal(res.headers.get('cache-control'), 'public, max-age=60')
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
    assert.equal(res.headers.get('cache-control'), 'public, max-age=60')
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
