import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { randomBytes, createHash } from 'node:crypto'
import Database from 'better-sqlite3'

import db, {
  ensureCuratedColumnsSchema,
  ensureGraphTablesSchema,
  ensureRouterOutcomesSchema,
} from '../src/db.js'
import { ensureQuarantineSchema } from '../src/services/visibility.js'
import { ensureSchedulerEvents } from '../src/services/scheduler-events.js'
import { LADYBUG_AVAILABLE, createGraphStore } from '../src/graph/ladybug.js'
import { syncGraphOnce } from '../src/graph/sync.js'
import {
  discoverServicesV2,
  getCapabilityRoutes,
  getServiceFallbacks,
  clearDiscoveryCache,
} from '../src/queries/graph-search.js'
import { queryServices, API_COLUMNS } from '../src/queries/services.js'
import { consoleDashboardPage, consoleDevicePage } from '../src/views/console.js'
import { startServer, stopServer } from './helpers/server.js'

function createMinimalSqliteWithoutPrivacyTier() {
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
      is_template INTEGER DEFAULT 0,
      is_demo INTEGER DEFAULT 0,
      verified INTEGER DEFAULT 0,
      domain_verified INTEGER DEFAULT 0,
      status TEXT DEFAULT 'active',
      provider_deleted INTEGER DEFAULT 0,
      hostname TEXT
    );
  `)
  ensureQuarantineSchema(testDb)
  return testDb
}

function createFullPrivacyTestDb() {
  const testDb = createMinimalSqliteWithoutPrivacyTier()
  testDb.exec(`
    CREATE TABLE sync_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `)
  ensureCuratedColumnsSchema(testDb)
  ensureSchedulerEvents(testDb)
  ensureRouterOutcomesSchema(testDb)
  ensureGraphTablesSchema(testDb)
  return testDb
}

function insertTestService(database, overrides = {}) {
  const id = overrides.id || `pt-${Math.random().toString(36).slice(2, 10)}`
  const url = overrides.url || `https://${id}.example.com/api`
  let hostname = overrides.hostname
  if (hostname === undefined) {
    try {
      hostname = new URL(url).hostname.toLowerCase()
    } catch {
      hostname = null
    }
  }
  const hasPrivacyCol = database
    .prepare('PRAGMA table_info(services)')
    .all()
    .some((c) => c.name === 'privacy_tier')

  if (hasPrivacyCol) {
    database.prepare(`
      INSERT INTO services (
        id, name, description, url, protocol, price_sats, price_usd,
        payment_asset, payment_network, category, provider, source,
        featured, health_status, latency_p50_ms, reliability_score,
        is_template, is_demo, verified, domain_verified, status, provider_deleted,
        hostname, supply_tier, privacy_tier
      ) VALUES (
        @id, @name, @description, @url, @protocol, @price_sats, @price_usd,
        @payment_asset, @payment_network, @category, @provider, @source,
        @featured, @health_status, @latency_p50_ms, @reliability_score,
        @is_template, @is_demo, @verified, @domain_verified, 'active', 0,
        @hostname, @supply_tier, @privacy_tier
      )
    `).run({
      id,
      name: overrides.name ?? `Service ${id}`,
      description: overrides.description ?? 'Privacy tier test endpoint',
      url,
      protocol: overrides.protocol ?? 'x402',
      price_sats: overrides.price_sats ?? null,
      price_usd: overrides.price_usd ?? 0.01,
      payment_asset: overrides.payment_asset ?? 'USDC',
      payment_network: overrides.payment_network ?? 'Base',
      category: overrides.category ?? 'web-search',
      provider: overrides.provider ?? `Provider ${id}`,
      source: overrides.source ?? 'bazaar',
      featured: overrides.featured ?? 0,
      health_status: overrides.health_status ?? 'healthy',
      latency_p50_ms: overrides.latency_p50_ms ?? 100,
      reliability_score: overrides.reliability_score ?? 90,
      is_template: overrides.is_template ?? 0,
      is_demo: overrides.is_demo ?? 0,
      verified: overrides.verified ?? 1,
      domain_verified: overrides.domain_verified ?? 1,
      hostname,
      supply_tier: overrides.supply_tier ?? null,
      privacy_tier: overrides.privacy_tier ?? null,
    })
  } else {
    database.prepare(`
      INSERT INTO services (
        id, name, description, url, protocol, price_sats, price_usd,
        payment_asset, payment_network, category, provider, source,
        featured, health_status, latency_p50_ms, reliability_score,
        is_template, is_demo, verified, domain_verified, status, provider_deleted,
        hostname
      ) VALUES (
        @id, @name, @description, @url, @protocol, @price_sats, @price_usd,
        @payment_asset, @payment_network, @category, @provider, @source,
        @featured, @health_status, @latency_p50_ms, @reliability_score,
        @is_template, @is_demo, @verified, @domain_verified, 'active', 0,
        @hostname
      )
    `).run({
      id,
      name: overrides.name ?? `Service ${id}`,
      description: overrides.description ?? 'Minimal DB test endpoint',
      url,
      protocol: overrides.protocol ?? 'x402',
      price_sats: overrides.price_sats ?? null,
      price_usd: overrides.price_usd ?? 0.01,
      payment_asset: overrides.payment_asset ?? 'USDC',
      payment_network: overrides.payment_network ?? 'Base',
      category: overrides.category ?? 'web-search',
      provider: overrides.provider ?? `Provider ${id}`,
      source: overrides.source ?? 'bazaar',
      featured: overrides.featured ?? 0,
      health_status: overrides.health_status ?? 'healthy',
      latency_p50_ms: overrides.latency_p50_ms ?? 100,
      reliability_score: overrides.reliability_score ?? 90,
      is_template: overrides.is_template ?? 0,
      is_demo: overrides.is_demo ?? 0,
      verified: overrides.verified ?? 1,
      domain_verified: overrides.domain_verified ?? 1,
      hostname,
    })
  }
}

describe('402index monotonic ?privacy_tier= filtering — real SQLite + real LadybugDB (#613)', () => {
  it('ensures partial index idx_services_privacy_tier exists on services', () => {
    const testDb = createFullPrivacyTestDb()
    try {
      const idx = testDb
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_services_privacy_tier'")
        .get()
      assert.ok(idx, 'idx_services_privacy_tier must exist')
      assert.match(idx.sql, /WHERE privacy_tier IS NOT NULL/i)
    } finally {
      testDb.close()
    }
  })

  it('anti-starvation & monotonic filtering in BOTH SQLite and real in-memory LadybugDB behind 220 higher-authority unclassified rows', async () => {
    assert.equal(LADYBUG_AVAILABLE, true, '@ladybugdb/core must be available for real LadybugDB tests')
    const testDb = createFullPrivacyTestDb()
    const store = createGraphStore({ dbPath: ':memory:', env: { GRAPH_ENABLED: 'true' } })

    try {
      await store.applySchema()
      // Seed 220 high-authority unclassified (privacy_tier IS NULL) Bazaar rows
      const insertNullRows = testDb.transaction(() => {
        for (let i = 0; i < 220; i++) {
          const id = `bazaar-null-${String(i).padStart(3, '0')}`
          insertTestService(testDb, {
            id,
            name: `Search Alpha ${i}`,
            description: 'High authority unclassified bazaar web-search endpoint',
            url: `https://bazaar-${i}.example.com/search`,
            protocol: 'x402',
            price_usd: 0.005,
            category: 'web-search',
            featured: 1,
            domain_verified: 1,
            supply_tier: 'verified',
            privacy_tier: null,
          })
          testDb.prepare(
            'INSERT INTO graph_endpoint_scores (service_id, authority_score, is_template_cluster) VALUES (?, 0.99, 0)'
          ).run(id)
        }
      })
      insertNullRows()

      // Seed green, yellow, red, and quarantined-green rows with LOWER authority than the 220 null rows
      insertTestService(testDb, {
        id: 'svc-green-1',
        name: 'Search Alpha Green Primary',
        description: 'Zero-PII green search endpoint',
        url: 'https://green1.example.com/search',
        protocol: 'x402',
        price_usd: 0.01,
        category: 'web-search',
        featured: 0,
        domain_verified: 0,
        supply_tier: 'tier1_curated',
        privacy_tier: 'green',
      })
      insertTestService(testDb, {
        id: 'svc-green-2',
        name: 'Search Alpha Green Fallback',
        description: 'Zero-PII green L402 fallback endpoint',
        url: 'https://green2.example.com/search',
        protocol: 'L402',
        price_usd: 0.02,
        category: 'web-search',
        featured: 0,
        domain_verified: 0,
        supply_tier: 'tier1_curated',
        privacy_tier: 'green',
      })
      insertTestService(testDb, {
        id: 'svc-green-quar',
        name: 'Search Alpha Green Quarantined',
        url: 'https://quar-green.example.com/search',
        protocol: 'x402',
        price_usd: 0.01,
        category: 'web-search',
        supply_tier: 'tier1_curated',
        privacy_tier: 'green',
      })
      insertTestService(testDb, {
        id: 'svc-yellow-1',
        name: 'Search Alpha Yellow',
        url: 'https://yellow1.example.com/search',
        protocol: 'x402',
        price_usd: 0.01,
        category: 'web-search',
        supply_tier: 'tier1_curated',
        privacy_tier: 'yellow',
      })
      insertTestService(testDb, {
        id: 'svc-red-1',
        name: 'Search Alpha Red',
        url: 'https://red1.example.com/search',
        protocol: 'x402',
        price_usd: 0.01,
        category: 'web-search',
        supply_tier: 'tier1_curated',
        privacy_tier: 'red',
      })

      testDb.prepare("INSERT INTO quarantined_hosts (hostname, state, reason) VALUES ('quar-green.example.com', 'quarantined', 'spam')").run()

      // Explicit fallback edges: svc-green-1 -> unclassified (priority 1), yellow (priority 2), green-2 (priority 3)
      testDb.prepare(`
        INSERT INTO fallback_edges (from_service_id, to_service_id, capability_slug, priority, source)
        VALUES
          ('svc-green-1', 'bazaar-null-000', 'web-search', 1, 'explicit'),
          ('svc-green-1', 'svc-yellow-1', 'web-search', 2, 'explicit'),
          ('svc-green-1', 'svc-green-2', 'web-search', 3, 'explicit')
      `).run()

      // Sync to real LadybugDB
      await syncGraphOnce({ database: testDb, graphStore: store, forceFull: true, env: { GRAPH_ENABLED: 'true' } })

      // Verify both graph mode AND sqlite-fallback mode
      for (const [modeLabel, graphArg] of [['graph', store], ['sqlite-fallback', null]]) {
        clearDiscoveryCache()

        // 1. discoverServicesV2 with q + capability + protocol + maxPriceUsd + privacyTier='green'
        const greenDisc = await discoverServicesV2({
          graphStore: graphArg,
          db: testDb,
          q: 'Search Alpha',
          capability: 'web-search',
          protocol: 'x402',
          maxPriceUsd: 0.05,
          privacyTier: 'green',
          limit: 10,
        })
        assert.equal(greenDisc.source, modeLabel)
        assert.deepEqual(greenDisc.candidates.map((c) => c.id), ['svc-green-1'], `${modeLabel}: green must not starve and must exclude quarantined/yellow/red/null`)

        // 2. discoverServicesV2 without q (unqueried branch) + privacyTier='green'
        const greenNoQ = await discoverServicesV2({
          graphStore: graphArg,
          db: testDb,
          capability: 'web-search',
          privacyTier: 'green',
          limit: 10,
        })
        assert.deepEqual(
          greenNoQ.candidates.map((c) => c.id).sort(),
          ['svc-green-1', 'svc-green-2'],
          `${modeLabel}: unqueried green discover must return both green endpoints without starvation`
        )

        // 3. Monotonic ceiling: yellow -> green + yellow (excludes red and NULL)
        const yellowDisc = await discoverServicesV2({
          graphStore: graphArg,
          db: testDb,
          capability: 'web-search',
          privacyTier: 'yellow',
          limit: 10,
        })
        assert.deepEqual(
          yellowDisc.candidates.map((c) => c.id).sort(),
          ['svc-green-1', 'svc-green-2', 'svc-yellow-1'],
          `${modeLabel}: yellow ceiling includes green + yellow only`
        )

        // 4. Monotonic ceiling: red -> green + yellow + red (still excludes NULL!)
        const redDisc = await discoverServicesV2({
          graphStore: graphArg,
          db: testDb,
          capability: 'web-search',
          privacyTier: 'red',
          limit: 10,
        })
        assert.deepEqual(
          redDisc.candidates.map((c) => c.id).sort(),
          ['svc-green-1', 'svc-green-2', 'svc-red-1', 'svc-yellow-1'],
          `${modeLabel}: red ceiling excludes NULL`
        )

        // 5. Invalid privacyTier on direct helper fails closed to 0 matches
        const invalidDisc = await discoverServicesV2({
          graphStore: graphArg,
          db: testDb,
          capability: 'web-search',
          privacyTier: 'bogus',
          limit: 10,
        })
        assert.equal(invalidDisc.candidates.length, 0)

        // 6. getCapabilityRoutes with privacyTier='green' filters primaries AND nested fallbacks[]
        const routesRes = await getCapabilityRoutes({
          graphStore: graphArg,
          db: testDb,
          slug: 'web-search',
          privacyTier: 'green',
          limit: 10,
        })
        assert.deepEqual(routesRes.routes.map((r) => r.id).sort(), ['svc-green-1', 'svc-green-2'])
        const green1Route = routesRes.routes.find((r) => r.id === 'svc-green-1')
        assert.ok(green1Route)
        assert.deepEqual(
          green1Route.fallbacks.map((f) => f.id),
          ['svc-green-2'],
          `${modeLabel}: nested fallbacks must exclude bazaar-null-000 and svc-yellow-1 and keep svc-green-2`
        )

        // 7. getServiceFallbacks with privacyTier='green' skips unclassified & yellow fallbacks ahead of green-2
        const fbRes = await getServiceFallbacks({
          graphStore: graphArg,
          db: testDb,
          serviceId: 'svc-green-1',
          privacyTier: 'green',
          limit: 1,
        })
        assert.deepEqual(
          fbRes.fallbacks.map((f) => f.id),
          ['svc-green-2'],
          `${modeLabel}: getServiceFallbacks with limit=1 must not starve svc-green-2 behind unclassified/yellow`
        )
      }

      // 8. Cache key isolation (DISCOVERY_CACHE_TTL_MS > 0)
      clearDiscoveryCache()
      const cacheEnv = { ...process.env, DISCOVERY_CACHE_TTL_MS: '60000' }
      const cGreen = await discoverServicesV2({
        graphStore: store,
        db: testDb,
        capability: 'web-search',
        privacyTier: 'green',
        limit: 10,
        env: cacheEnv,
      })
      const cYellow = await discoverServicesV2({
        graphStore: store,
        db: testDb,
        capability: 'web-search',
        privacyTier: 'yellow',
        limit: 10,
        env: cacheEnv,
      })
      const cAll = await discoverServicesV2({
        graphStore: store,
        db: testDb,
        capability: 'web-search',
        limit: 10,
        env: cacheEnv,
      })
      assert.equal(cGreen.candidates.length, 2)
      assert.equal(cYellow.candidates.length, 3)
      assert.equal(cAll.candidates.length, 10)
    } finally {
      clearDiscoveryCache()
      await store.close()
      testDb.close()
    }
  })

  it('chunked $privacyIds (>900 green IDs) merges all chunks in LadybugDB before ranking/slicing', async () => {
    assert.equal(LADYBUG_AVAILABLE, true)
    const testDb = createFullPrivacyTestDb()
    const store = createGraphStore({ dbPath: ':memory:', env: { GRAPH_ENABLED: 'true' } })
    try {
      await store.applySchema()
      const seed = testDb.transaction(() => {
        for (let i = 0; i < 950; i++) {
          const id = `chunk-green-${String(i).padStart(4, '0')}`
          const isTop = i === 949
          insertTestService(testDb, {
            id,
            name: `Chunked Green ${i}`,
            url: `https://cg-${i}.example.com/api`,
            category: 'data-api',
            privacy_tier: 'green',
            featured: isTop ? 1 : 0,
            domain_verified: isTop ? 1 : 0,
            verified: isTop ? 1 : 0,
            latency_p50_ms: isTop ? 10 : 200,
          })
        }
      })
      seed()
      await syncGraphOnce({ database: testDb, graphStore: store, forceFull: true, env: { GRAPH_ENABLED: 'true' } })

      const res = await discoverServicesV2({
        graphStore: store,
        db: testDb,
        capability: 'data-api',
        privacyTier: 'green',
        limit: 5,
      })
      assert.equal(res.source, 'graph')
      assert.equal(res.candidates[0].id, 'chunk-green-0949', 'Highest authority candidate in 2nd chunk must rank #1')
    } finally {
      await store.close()
      testDb.close()
    }
  })

  it('minimal test DB lacking services.privacy_tier succeeds unfiltered (privacy_tier: null) and returns 0 rows when filtered', async () => {
    const minDb = createMinimalSqliteWithoutPrivacyTier()
    try {
      insertTestService(minDb, { id: 'min-1', name: 'Minimal Service', category: 'web-search' })

      const unfiltered = queryServices(minDb, { limit: 10 }, API_COLUMNS)
      assert.equal(unfiltered.services.length, 1)
      assert.equal(unfiltered.services[0].privacy_tier, null)

      const filteredSql = queryServices(minDb, { privacy_tier: 'green', limit: 10 }, API_COLUMNS)
      assert.equal(filteredSql.services.length, 0)
      assert.equal(filteredSql.total, 0)

      const filteredDisc = await discoverServicesV2({
        graphStore: null,
        db: minDb,
        privacyTier: 'green',
        limit: 10,
      })
      assert.equal(filteredDisc.candidates.length, 0)
    } finally {
      minDb.close()
    }
  })
})

describe('HTTP 400 validation on all 4 402index endpoints + /console privacy_tier wiring (#613)', () => {
  let API

  before(async () => {
    insertTestService(db, {
      id: 'http-pt-green',
      name: 'HTTP Green',
      url: 'https://http-pt-green.example.com/api',
      category: 'pt-http-cap',
      privacy_tier: 'green',
    })
    insertTestService(db, {
      id: 'http-pt-yellow',
      name: 'HTTP Yellow',
      url: 'https://http-pt-yellow.example.com/api',
      category: 'pt-http-cap',
      privacy_tier: 'yellow',
    })
    insertTestService(db, {
      id: 'http-pt-null',
      name: 'HTTP Null',
      url: 'https://http-pt-null.example.com/api',
      category: 'pt-http-cap',
      privacy_tier: null,
    })
    API = await startServer()
  })

  after(async () => {
    await stopServer()
    db.prepare("DELETE FROM services WHERE id IN ('http-pt-green', 'http-pt-yellow', 'http-pt-null')").run()
  })

  it('rejects invalid ?privacy_tier= with HTTP 400 across all 4 endpoints and filters monotonically on valid values', async () => {
    for (const path of [
      '/api/v2/discover?privacy_tier=invalid',
      '/api/v1/capabilities/pt-http-cap/routes?privacy_tier=invalid',
      '/api/v1/services?privacy_tier=invalid',
      '/api/v1/services/http-pt-green/fallbacks?privacy_tier=invalid',
    ]) {
      const res = await fetch(`${API}${path}`)
      assert.equal(res.status, 400, `Expected 400 on ${path}, got ${res.status}`)
    }

    const svcGreen = await (await fetch(`${API}/api/v1/services?category=pt-http-cap&privacy_tier=green`)).json()
    assert.deepEqual(svcGreen.services.map((s) => s.id), ['http-pt-green'])
    assert.equal(svcGreen.services[0].privacy_tier, 'green')

    const svcYellow = await (await fetch(`${API}/api/v1/services?category=pt-http-cap&privacy_tier=yellow`)).json()
    assert.deepEqual(svcYellow.services.map((s) => s.id).sort(), ['http-pt-green', 'http-pt-yellow'])
  })

  it('console views default mint and device-approve privacy_tier select to green, attenuate to blank, and show privacy_tier column', () => {
    const dashHtml = consoleDashboardPage({
      account: { account_id: 'acct_' + '11'.repeat(16) },
      balance: { total_micros: 0, paid_micros: 0, beta_paid_micros: 0, trial_paid_micros: 0, trial_zero_cogs_micros: 0 },
      keys: [
        {
          vk_id: 'vk_abc',
          principal: 'acct_' + '11'.repeat(16),
          max_usd_per_run: null,
          max_usd_daily: null,
          expires_at: null,
          allowed_capabilities: null,
          allowed_tiers: null,
          privacy_tier: 'green',
          reputation_weight: 0,
          revoked_at: null,
          created_at: '2026-01-01',
        },
      ],
      history: [],
      csrfToken: 'csrf-test',
    })
    assert.match(dashHtml, /<th>Privacy<\/th>|<th>Privacy Tier<\/th>/i)
    assert.match(dashHtml, /name="privacy_tier"/)
    assert.match(dashHtml, /<option value="green" selected>/)
    assert.match(dashHtml, /Unchanged/)

    const devHtml = consoleDevicePage({
      account: { account_id: 'acct_' + '11'.repeat(16) },
      userCode: 'ABCD-2345',
      device: { user_code: 'ABCD-2345', status: 'pending' },
      csrfToken: 'csrf-test',
    })
    assert.match(devHtml, /name="privacy_tier"/)
    assert.match(devHtml, /<option value="green" selected>/)
  })

  it('/console/keys/mint, /console/keys/attenuate, /console/device/approve forward privacy_tier correctly (and handle "" vs omitted)', async () => {
    const receivedBodies = []
    const sessionSecret = 'test-console-pt-session-secret'
    const internalSecret = 'test-console-pt-internal-secret'
    const acctId = 'acct_' + 'aa'.repeat(16)
    const sessionTok = 'test-session-token-pt'

    const stubRouter = http.createServer(async (req, res) => {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null
      receivedBodies.push({ url: req.url, body })

      if (req.url === '/internal/sessions/resolve') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          ok: true,
          account: { account_id: acctId, stripe_customer_id: null, frozen_at_ms: null, frozen_reason: null, created_at_ms: 1, updated_at_ms: 1 },
          balance: { account_id: acctId, paid_micros: 0, beta_paid_micros: 0, trial_paid_micros: 0, trial_zero_cogs_micros: 0, total_micros: 0 },
          session: { created_at_ms: 1, expires_at_ms: Date.now() + 60_000 },
        }))
        return
      }
      if (req.url === `/internal/accounts/${acctId}`) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          ok: true,
          account: { account_id: acctId },
          balance: { total_micros: 0, paid_micros: 0, beta_paid_micros: 0, trial_paid_micros: 0, trial_zero_cogs_micros: 0 },
          keys: [],
          history: [],
        }))
        return
      }
      if (req.url === `/internal/accounts/${acctId}/keys`) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, vk_id: 'vk_new', token: 'vk_new.tok', privacy_tier: body?.privacy_tier ?? null }))
        return
      }
      if (req.url === `/internal/accounts/${acctId}/keys/attenuate`) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, vk_id: 'vk_new', token: 'vk_new.atten' }))
        return
      }
      if (req.url === '/internal/auth/device/approve') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, user_code: 'ABCD-2345', status: 'approved' }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise((r) => stubRouter.listen(0, '127.0.0.1', r))
    const stubPort = stubRouter.address().port

    const prevEnv = {
      CONSOLE_SESSION_SECRET: process.env.CONSOLE_SESSION_SECRET,
      ROUTER_INTERNAL_URL: process.env.ROUTER_INTERNAL_URL,
      ROUTER_INTERNAL_SECRET: process.env.ROUTER_INTERNAL_SECRET,
    }
    process.env.CONSOLE_SESSION_SECRET = sessionSecret
    process.env.ROUTER_INTERNAL_URL = `http://127.0.0.1:${stubPort}`
    process.env.ROUTER_INTERNAL_SECRET = internalSecret

    try {
      // Derive CSRF token matching console.js
      const { createHmac } = await import('node:crypto')
      const sessionHash = createHash('sha256').update(sessionTok, 'utf8').digest('hex')
      const csrf = createHmac('sha256', sessionSecret)
        .update(`402index-console:csrf:v1:${sessionHash}`, 'utf8')
        .digest('hex')

      // Mint with privacy_tier="" -> forwarded as null
      const mintBlankRes = await fetch(`${API}/console/keys/mint`, {
        method: 'POST',
        headers: {
          Cookie: `c402_session=${sessionTok}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ csrf_token: csrf, privacy_tier: '' }).toString(),
      })
      assert.equal(mintBlankRes.status, 200)
      const mintBlankCall = receivedBodies.find((r) => r.url === `/internal/accounts/${acctId}/keys`)
      assert.equal(mintBlankCall.body.privacy_tier, null)

      // Programmatic mint omitting privacy_tier -> omitted/undefined
      receivedBodies.length = 0
      const mintOmitRes = await fetch(`${API}/console/keys/mint`, {
        method: 'POST',
        headers: {
          Cookie: `c402_session=${sessionTok}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ csrf_token: csrf }).toString(),
      })
      assert.equal(mintOmitRes.status, 200)
      const mintOmitCall = receivedBodies.find((r) => r.url === `/internal/accounts/${acctId}/keys`)
      assert.equal('privacy_tier' in mintOmitCall.body, false)

      // Attenuate with privacy_tier="" -> omitted (not forwarded as null/empty)
      receivedBodies.length = 0
      const attenRes = await fetch(`${API}/console/keys/attenuate`, {
        method: 'POST',
        headers: {
          Cookie: `c402_session=${sessionTok}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ csrf_token: csrf, token: 'vk_new.tok', max_usd_per_run: '0.5', privacy_tier: '' }).toString(),
      })
      assert.equal(attenRes.status, 200)
      const attenCall = receivedBodies.find((r) => r.url === `/internal/accounts/${acctId}/keys/attenuate`)
      assert.equal('privacy_tier' in attenCall.body, false)

      // Device approve with privacy_tier="green" -> forwarded as "green"
      receivedBodies.length = 0
      const devRes = await fetch(`${API}/console/device/approve`, {
        method: 'POST',
        headers: {
          Cookie: `c402_session=${sessionTok}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ csrf_token: csrf, user_code: 'ABCD-2345', privacy_tier: 'green' }).toString(),
      })
      assert.equal(devRes.status, 200)
      const devCall = receivedBodies.find((r) => r.url === '/internal/auth/device/approve')
      assert.equal(devCall.body.privacy_tier, 'green')
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      await new Promise((r) => stubRouter.close(r))
    }
  })
})
