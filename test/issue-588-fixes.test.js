import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { gunzipSync } from 'node:zlib'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'

import appDb, * as dbMod from '../src/db.js'
import * as servicesQueryMod from '../src/queries/services.js'
import { resetServicesCountCache } from '../src/queries/services-count-cache.js'
import { resetServicesSearchCache } from '../src/queries/services-search-cache.js'
import { clearDiscoveryCache } from '../src/queries/graph-search.js'
import {
  DEFAULT_CATALOG_SNAPSHOT_CHUNK_ROWS,
  buildCatalogSnapshotAsync,
  resetCatalogSnapshotState,
} from '../src/services/catalog-snapshot.js'
import { resetProvider } from '../src/services/l402-provider.js'
import { sendGatewayUnavailable } from '../src/services/l402-degraded.js'
import { errorHandler } from '../src/middleware/error-handler.js'
import { openapiSpec } from '../src/openapi.js'
import { LADYBUG_AVAILABLE } from '../src/graph/ladybug.js'
import {
  syncGraphOnce,
  getReadableGraphStore,
  closeManagedGraphStore,
} from '../src/graph/sync.js'
import { withQuarantineSchema } from './helpers/test-db.js'
import { startServer, stopServer } from './helpers/server.js'

const {
  runDeferredBootTasks,
  syncVerifiedDomainFlags,
  syncVerifiedDomainFlagsAsync,
  SYNC_VERIFIED_DOMAIN_SQL,
} = dbMod

const {
  API_COLUMNS,
  buildServiceQuery,
  queryServices,
  queryServicesHybrid,
  buildSelectClause,
  enrichApiServiceRows,
} = servicesQueryMod

function createServicesFastPathDb({ includeHostname = true } = {}) {
  const mem = new Database(':memory:')
  mem.exec(`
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
      supply_tier TEXT,
      status TEXT DEFAULT 'active',
      provider_deleted INTEGER DEFAULT 0${includeHostname ? ',\n      hostname TEXT' : ''}
    );
    CREATE INDEX idx_services_protocol ON services(protocol);
    CREATE INDEX idx_services_category ON services(category);
    CREATE INDEX idx_services_source ON services(source);
    CREATE INDEX idx_services_health ON services(health_status);
    CREATE UNIQUE INDEX idx_services_url_protocol ON services(url, protocol);
    ${includeHostname ? 'CREATE INDEX idx_services_hostname ON services(hostname);' : ''}
    CREATE TABLE graph_endpoint_scores (
      service_id TEXT PRIMARY KEY,
      authority_score REAL NOT NULL DEFAULT 0,
      host_fanout_score REAL NOT NULL DEFAULT 0,
      is_template_cluster INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE endpoint_capabilities (
      service_id TEXT NOT NULL,
      capability_slug TEXT NOT NULL,
      confidence REAL NOT NULL DEFAULT 1.0,
      source TEXT NOT NULL DEFAULT 'category',
      PRIMARY KEY (service_id, capability_slug)
    );
  `)
  withQuarantineSchema(mem)
  return mem
}

function createVerifiedSyncDb() {
  const mem = new Database(':memory:')
  mem.exec(`
    CREATE TABLE services (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      protocol TEXT NOT NULL DEFAULT 'x402',
      source TEXT NOT NULL DEFAULT 'bazaar',
      status TEXT DEFAULT 'active',
      health_status TEXT DEFAULT 'healthy',
      domain_verified INTEGER DEFAULT 0,
      hostname TEXT,
      provider_deleted INTEGER DEFAULT 0,
      deleted_at TEXT,
      retired_batch TEXT,
      retired_at TEXT,
      upstream_missing_since TEXT,
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_services_hostname ON services(hostname);
    CREATE INDEX idx_services_health ON services(health_status);
    CREATE INDEX idx_services_janitor_tree ON services(hostname, url, id);
    CREATE TABLE domain_claims (
      id TEXT PRIMARY KEY,
      domain TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL
    );
    CREATE INDEX idx_domain_claims_status ON domain_claims(status);
  `)
  return mem
}

function startBrokenGatewayStub() {
  return new Promise((resolve) => {
    const srv = http.createServer((_req, res) => {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Failed to create challenge' }))
    })
    srv.listen(0, '127.0.0.1', () => {
      resolve({ srv, url: `http://127.0.0.1:${srv.address().port}` })
    })
  })
}

describe('#588 Part 1: Bare-hostname SQL fast path', () => {
  it('EXPLAIN QUERY PLAN uses idx_services_hostname (zero SCAN services) before and after ANALYZE, standalone and with broad filters', () => {
    const mem = createServicesFastPathDb()
    try {
      const ins = mem.prepare(`
        INSERT INTO services (id, name, description, url, protocol, category, source, health_status, hostname, is_template, is_demo)
        VALUES (?, ?, ?, ?, ?, ?, 'bazaar', ?, ?, 0, 0)
      `)
      const protocols = ['L402', 'x402', 'MPP']
      const categories = ['ai/llm', 'data/weather', 'finance/pricing', 'tools']
      const healths = ['healthy', 'degraded', 'down']
      mem.transaction(() => {
        for (let i = 0; i < 150; i++) {
          const host = `bg-${i}.example.test`
          ins.run(
            `bg-${String(i).padStart(4, '0')}`,
            `Background Service ${i}`,
            'Background endpoint',
            `https://${host}/v1/op`,
            protocols[i % protocols.length],
            categories[i % categories.length],
            healths[i % healths.length],
            host,
          )
        }
        ins.run(
          'at-1',
          'AgentsTools Endpoint 1',
          'Selective endpoint one',
          'https://api.agentstools.dev/v1/one',
          'x402',
          'ai/llm',
          'healthy',
          'api.agentstools.dev',
        )
        ins.run(
          'at-2',
          'AgentsTools Endpoint 2',
          'Selective endpoint two',
          'https://api.agentstools.dev/v1/two',
          'L402',
          'tools',
          'healthy',
          'api.agentstools.dev',
        )
      })()

      const cases = [
        { label: 'standalone', opts: { q: '  API.Agentstools.Dev  ', _qFastPath: 'hostname' } },
        { label: 'with protocol', opts: { q: 'API.Agentstools.Dev', protocol: 'x402', _qFastPath: 'hostname' } },
        { label: 'with category', opts: { q: 'API.Agentstools.Dev', category: 'ai', _qFastPath: 'hostname' } },
        { label: 'with health', opts: { q: 'API.Agentstools.Dev', health: 'healthy', _qFastPath: 'hostname' } },
        {
          label: 'with exclude_templates',
          opts: { q: 'API.Agentstools.Dev', exclude_templates: 'true', _hasGraphScores: true, _qFastPath: 'hostname' },
        },
        {
          label: 'all broad filters combined',
          opts: {
            q: '  API.Agentstools.Dev  ',
            protocol: 'x402',
            category: 'ai',
            health: 'healthy',
            exclude_templates: 'true',
            _hasGraphScores: true,
            _qFastPath: 'hostname',
          },
        },
      ]

      const checkPlans = (phase) => {
        for (const { label, opts } of cases) {
          const built = buildServiceQuery(opts)
          assert.equal(built.params.qHostname, 'api.agentstools.dev', `${phase} (${label}): must bind lowercased shape.hostname`)
          assert.ok(built.where.includes('services.hostname = @qHostname'), `${phase} (${label}): must use exact services.hostname = @qHostname`)
          assert.ok(!built.where.includes('LOWER(services.hostname)'), `${phase} (${label}): must not wrap services.hostname in LOWER()`)
          assert.equal('q' in built.params, false, `${phase} (${label}): must not bind raw q`)

          const countPlan = mem
            .prepare(`EXPLAIN QUERY PLAN SELECT COUNT(*) as c FROM services ${built.join} ${built.where}`)
            .all(built.params)
            .map(r => r.detail)
            .join(' | ')
          assert.match(countPlan, /idx_services_hostname/, `${phase} (${label}) COUNT plan must use idx_services_hostname: ${countPlan}`)
          assert.doesNotMatch(countPlan, /SCAN services/, `${phase} (${label}) COUNT plan must not SCAN services: ${countPlan}`)

          const selectPlan = mem
            .prepare(`EXPLAIN QUERY PLAN SELECT id FROM services ${built.join} ${built.where} ${built.orderBy} LIMIT @limit OFFSET @offset`)
            .all({ ...built.params, limit: built.limit, offset: built.offset })
            .map(r => r.detail)
            .join(' | ')
          assert.match(selectPlan, /idx_services_hostname/, `${phase} (${label}) SELECT plan must use idx_services_hostname: ${selectPlan}`)
          assert.doesNotMatch(selectPlan, /SCAN services/, `${phase} (${label}) SELECT plan must not SCAN services: ${selectPlan}`)
        }
      }

      checkPlans('before ANALYZE')
      mem.exec('ANALYZE')
      checkPlans('after ANALYZE')

      // Invalid shape with _qFastPath: 'hostname' must fall back to LIKE predicate
      const badShape = buildServiceQuery({ q: 'weather forecast', _qFastPath: 'hostname' })
      assert.ok(badShape.where.includes('LIKE @q'), 'invalid hostname shape must fall back to LIKE')
      assert.equal(badShape.params.qHostname, undefined)
    } finally {
      mem.close()
    }
  })

  it('hits exact hostname without LIKE, preserves offset > total without fallback, and falls back cleanly on quarantine/filter/description/cursor/minimal-schema', async () => {
    resetServicesCountCache()
    const mem = createServicesFastPathDb()
    try {
      const ins = mem.prepare(`
        INSERT INTO services (id, name, description, url, protocol, category, source, health_status, hostname)
        VALUES (?, ?, ?, ?, ?, 'tools', 'bazaar', 'healthy', ?)
      `)
      ins.run('h-at-1', 'AgentsTools One', 'Primary tool', 'https://api.agentstools.dev/1', 'x402', 'api.agentstools.dev')
      ins.run('h-at-2', 'AgentsTools Two', 'Secondary tool', 'https://api.agentstools.dev/2', 'L402', 'api.agentstools.dev')

      // Quarantined apex + active subdomain mentioning apex
      mem.prepare("INSERT INTO quarantined_hosts (hostname, state) VALUES ('quar-apex.example.com', 'quarantined')").run()
      ins.run('h-quar-apex', 'Quarantined Apex', 'Blocked host', 'https://quar-apex.example.com/1', 'x402', 'quar-apex.example.com')
      ins.run('h-quar-sub', 'Good Subdomain', 'Mirror of quar-apex.example.com', 'https://sub.quar-apex.example.com/1', 'x402', 'sub.quar-apex.example.com')

      // Combined filter: apex is x402, subdomain is L402
      ins.run('h-ex-apex', 'Example Apex', 'Apex endpoint', 'https://example.com/v1', 'x402', 'example.com')
      ins.run('h-ex-sub', 'Example L402 Sub', 'L402 endpoint', 'https://api.example.com/v1', 'L402', 'api.example.com')

      // Domain mentioned only in description
      ins.run('h-desc-only', 'Relay Service', 'Proxies requests to hidden.target.org', 'https://relay.other.test/v1', 'MPP', 'relay.other.test')

      const executedSql = []
      const origPrepare = mem.prepare.bind(mem)
      mem.prepare = (sql) => {
        executedSql.push(sql)
        return origPrepare(sql)
      }

      // 1. Exact hostname hit: no LIKE executed
      executedSql.length = 0
      const hit = await queryServicesHybrid(mem, { q: '  API.Agentstools.Dev  ' })
      assert.equal(hit.degradedReason, null)
      assert.equal(hit.total, 2)
      assert.deepEqual(hit.services.map(s => s.id).sort(), ['h-at-1', 'h-at-2'])
      assert.ok(executedSql.some(s => s.includes('services.hostname = @qHostname')), 'must execute hostname fast path')
      assert.ok(!executedSql.some(s => s.includes('LIKE @q')), 'exact hostname hit must not fall back to LIKE')

      // 2. offset > total: returns empty services with total > 0 and NO LIKE fallback
      executedSql.length = 0
      const pastEnd = queryServices(mem, { q: 'api.agentstools.dev', rawLimit: '10', rawOffset: '50' })
      assert.equal(pastEnd.total, 2)
      assert.deepEqual(pastEnd.services, [])
      assert.ok(!executedSql.some(s => s.includes('LIKE @q')), 'offset > total with total > 0 must not fall back to LIKE')

      // 3. Quarantined apex (quarantined unset) falls back to LIKE and finds active subdomain
      executedSql.length = 0
      const quarFallback = queryServices(mem, { q: 'quar-apex.example.com' })
      assert.equal(quarFallback.total, 1)
      assert.deepEqual(quarFallback.services.map(s => s.id), ['h-quar-sub'])
      assert.ok(executedSql.some(s => s.includes('LIKE @q')), 'quarantined apex must fall back to LIKE')

      // 4. Combined filter (?q=example.com&protocol=L402) falls back to LIKE and finds api.example.com
      executedSql.length = 0
      const comboFallback = queryServices(mem, { q: 'example.com', protocol: 'L402' })
      assert.equal(comboFallback.total, 1)
      assert.deepEqual(comboFallback.services.map(s => s.id), ['h-ex-sub'])
      assert.ok(executedSql.some(s => s.includes('LIKE @q')), 'zero-match filtered hostname must fall back to LIKE')

      // 5. Domain mentioned only in description falls back to LIKE, executes ZERO fast-path row SELECTs, and does NOT cache 0
      executedSql.length = 0
      const descFallback = queryServices(mem, { q: 'hidden.target.org' })
      assert.equal(descFallback.total, 1)
      assert.deepEqual(descFallback.services.map(s => s.id), ['h-desc-only'])
      const fastPathSelects = executedSql.filter(s => s.includes('services.hostname = @qHostname') && !s.includes('COUNT(*)'))
      assert.equal(fastPathSelects.length, 0, 'zero-match fast path must skip fast-path row SELECT')

      // Prove total === 0 was NOT cached in services-count-cache: insert matching hostname now and re-query immediately
      ins.run('h-hidden-new', 'Hidden Direct', 'Now has direct hostname', 'https://hidden.target.org/v1', 'L402', 'hidden.target.org')
      executedSql.length = 0
      const afterInsert = queryServices(mem, { q: 'hidden.target.org' })
      assert.equal(afterInsert.total, 1)
      assert.deepEqual(afterInsert.services.map(s => s.id), ['h-hidden-new'])
      assert.ok(!executedSql.some(s => s.includes('LIKE @q')), 'newly inserted exact hostname must hit fast path without stale cached 0')

      // 6. Cursor mode: hit without LIKE, and fallback to LIKE on zero fast-path matches
      executedSql.length = 0
      const cursorHit = queryServices(mem, { q: 'api.agentstools.dev', cursor: '', rawLimit: '1' })
      assert.equal(cursorHit.services.length, 1)
      assert.ok(cursorHit.next_cursor)
      assert.ok(!executedSql.some(s => s.includes('LIKE @q')), 'cursor exact hostname hit must not run LIKE')

      executedSql.length = 0
      const cursorFallback = queryServices(mem, { q: 'example.com', protocol: 'L402', cursor: '', rawLimit: '10' })
      assert.deepEqual(cursorFallback.services.map(s => s.id), ['h-ex-sub'])
      assert.ok(executedSql.some(s => s.includes('LIKE @q')), 'cursor zero-match fast path must fall back to LIKE')
    } finally {
      mem.close()
    }

    // 7. Minimal table lacking hostname column degrades cleanly to LIKE without throwing
    const noHostDb = createServicesFastPathDb({ includeHostname: false })
    try {
      noHostDb.prepare(`
        INSERT INTO services (id, name, description, url, protocol, source, health_status)
        VALUES ('nh-1', 'No Host Col', 'At api.minimal.test', 'https://api.minimal.test/v1', 'L402', 'satring', 'healthy')
      `).run()
      const res = queryServices(noHostDb, { q: 'api.minimal.test' })
      assert.equal(res.total, 1)
      assert.deepEqual(res.services.map(s => s.id), ['nh-1'])
    } finally {
      noHostDb.close()
    }
  })
})

describe('#588 Part 2: Chunked per-domain syncVerifiedDomainFlagsAsync', () => {
  it('captured actual SQL uses COVERING INDEX idx_services_hostname and INTEGER PRIMARY KEY (rowid=?) before and after ANALYZE with idx_services_janitor_tree present', async () => {
    assert.ok(SYNC_VERIFIED_DOMAIN_SQL, 'SYNC_VERIFIED_DOMAIN_SQL must be exported')
    const mem = createVerifiedSyncDb()
    try {
      mem.prepare("INSERT INTO domain_claims (id, domain, status) VALUES ('dc-1', 'v1.example.test', 'verified')").run()
      const ins = mem.prepare(`
        INSERT INTO services (id, name, url, status, health_status, domain_verified, hostname, retired_batch)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      mem.transaction(() => {
        for (let i = 0; i < 60; i++) {
          ins.run(`bg-${i}`, `BG ${i}`, `https://other-${i}.example.test/api`, 'active', 'healthy', 0, `other-${i}.example.test`, null)
        }
        ins.run('v1-a', 'V1 A', 'https://v1.example.test/a', 'active', 'healthy', 0, 'v1.example.test', null)
        ins.run('v1-r', 'V1 R', 'https://v1.example.test/r', 'retired', 'healthy', 1, 'v1.example.test', 'auto-pass-12')
      })()

      const capturedSql = []
      const origPrepare = mem.prepare.bind(mem)
      mem.prepare = (sql) => {
        capturedSql.push(sql)
        return origPrepare(sql)
      }

      const syncRes = await syncVerifiedDomainFlagsAsync(mem, { chunkRows: 10, pause: async () => {} })
      assert.deepEqual(syncRes, { flagged: 1, restored: 1 })
      mem.prepare = origPrepare

      const chunkSql = capturedSql.find(s => s.includes('SELECT rowid FROM services'))
      const flagSql = capturedSql.find(s => s.includes('SET domain_verified = 1') && !s.includes("SET status = 'active'"))
      const restoreSql = capturedSql.find(s => s.includes("SET status = 'active'"))
      assert.ok(chunkSql, 'must capture chunk scan SQL')
      assert.ok(flagSql, 'must capture flagByRowid SQL')
      assert.ok(restoreSql, 'must capture restoreByRowid SQL')

      const verifyPlans = (phase) => {
        const chunkPlan = mem.prepare(`EXPLAIN QUERY PLAN ${chunkSql}`).all('v1.example.test', 0, 500).map(r => r.detail).join(' | ')
        assert.match(chunkPlan, /COVERING INDEX idx_services_hostname/i, `${phase}: chunk scan must use COVERING INDEX idx_services_hostname: ${chunkPlan}`)
        assert.doesNotMatch(chunkPlan, /SCAN services/i, `${phase}: chunk scan must not SCAN services: ${chunkPlan}`)
        assert.doesNotMatch(chunkPlan, /TEMP B-TREE/i, `${phase}: chunk scan must not USE TEMP B-TREE: ${chunkPlan}`)

        const flagPlan = mem.prepare(`EXPLAIN QUERY PLAN ${flagSql}`).all(1).map(r => r.detail).join(' | ')
        assert.match(flagPlan, /INTEGER PRIMARY KEY \(rowid=\?\)/i, `${phase}: flagByRowid must seek INTEGER PRIMARY KEY (rowid=?): ${flagPlan}`)
        assert.doesNotMatch(flagPlan, /SCAN services/i, `${phase}: flagByRowid must not SCAN services: ${flagPlan}`)

        const restorePlan = mem.prepare(`EXPLAIN QUERY PLAN ${restoreSql}`).all(1).map(r => r.detail).join(' | ')
        assert.match(restorePlan, /INTEGER PRIMARY KEY \(rowid=\?\)/i, `${phase}: restoreByRowid must seek INTEGER PRIMARY KEY (rowid=?): ${restorePlan}`)
        assert.doesNotMatch(restorePlan, /SCAN services/i, `${phase}: restoreByRowid must not SCAN services: ${restorePlan}`)
      }

      verifyPlans('before ANALYZE')
      mem.exec('ANALYZE')
      verifyPlans('after ANALYZE')
    } finally {
      mem.close()
    }
  })

  it('chunks >1,200 rows across verified domains with yields, accurate counts, mid-domain shouldAbort, mid-yield close safety, and runDeferredBootTasks integration', async () => {
    const mem = createVerifiedSyncDb()
    try {
      mem.prepare("INSERT INTO domain_claims (id, domain, status) VALUES ('dc-a', 'alpha.example.test', 'verified'), ('dc-b', 'beta.example.test', 'verified'), ('dc-p', 'pending.example.test', 'pending')").run()
      const ins = mem.prepare(`
        INSERT INTO services (id, name, url, status, health_status, domain_verified, hostname, retired_batch)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      mem.transaction(() => {
        // 700 rows on alpha: 500 unflagged active, 150 healthy auto-retired, 50 down auto-retired
        for (let i = 0; i < 500; i++) {
          ins.run(`a-act-${i}`, `A ${i}`, `https://alpha.example.test/act/${i}`, 'active', 'healthy', 0, 'alpha.example.test', null)
        }
        for (let i = 0; i < 150; i++) {
          ins.run(`a-ret-h-${i}`, `ARH ${i}`, `https://alpha.example.test/rh/${i}`, 'retired', 'healthy', 1, 'alpha.example.test', 'auto-pass-5')
        }
        for (let i = 0; i < 50; i++) {
          ins.run(`a-ret-d-${i}`, `ARD ${i}`, `https://alpha.example.test/rd/${i}`, 'retired', 'down', 1, 'alpha.example.test', 'auto-pass-5')
        }
        // 550 rows on beta: 400 unflagged active, 150 healthy auto-retired
        for (let i = 0; i < 400; i++) {
          ins.run(`b-act-${i}`, `B ${i}`, `https://beta.example.test/act/${i}`, 'active', 'healthy', 0, 'beta.example.test', null)
        }
        for (let i = 0; i < 150; i++) {
          ins.run(`b-ret-h-${i}`, `BRH ${i}`, `https://beta.example.test/rh/${i}`, 'retired', 'healthy', 1, 'beta.example.test', 'auto-pass-7')
        }
        // 50 rows on pending domain (must remain untouched)
        for (let i = 0; i < 50; i++) {
          ins.run(`p-act-${i}`, `P ${i}`, `https://pending.example.test/act/${i}`, 'active', 'healthy', 0, 'pending.example.test', null)
        }
      })()

      // 1. Mid-domain cooperative shouldAbort stops after chunk 1 (200 rows)
      let abortNow = false
      let abortYields = 0
      const partial = await syncVerifiedDomainFlagsAsync(mem, {
        chunkRows: 200,
        shouldAbort: () => abortNow,
        pause: async () => {
          abortYields++
          abortNow = true
        },
      })
      assert.equal(abortYields, 1)
      assert.equal(partial.flagged, 200, 'shouldAbort must stop after chunk 1 (200 rows)')
      assert.equal(partial.restored, 0)

      // 2. Finish remaining rows with chunkRows: 200 and verify multiple yields + exact counts
      let yields = 0
      const rest = await syncVerifiedDomainFlagsAsync(mem, {
        chunkRows: 200,
        pause: async () => { yields++ },
      })
      assert.ok(yields >= 5, `expected multiple chunk/domain yields, got ${yields}`)
      assert.equal(partial.flagged + rest.flagged, 900)
      assert.equal(partial.restored + rest.restored, 300)

      // Down retired rows stay retired; pending domain stays unflagged
      const stillRetiredDown = mem.prepare("SELECT COUNT(*) AS c FROM services WHERE hostname = 'alpha.example.test' AND status = 'retired' AND health_status = 'down'").get().c
      assert.equal(stillRetiredDown, 50)
      const pendingFlagged = mem.prepare("SELECT COUNT(*) AS c FROM services WHERE hostname = 'pending.example.test' AND domain_verified = 1").get().c
      assert.equal(pendingFlagged, 0)

      // 3. runDeferredBootTasks invokes async verified sync and preserves return shape
      mem.prepare("UPDATE services SET domain_verified = 0 WHERE id IN ('a-act-0', 'b-act-0')").run()
      let bootYields = 0
      const bootRes = await runDeferredBootTasks(mem, {
        pause: async () => { bootYields++ },
      })
      assert.deepEqual(Object.keys(bootRes).sort(), ['diagnostics', 'vacuumSteps', 'verifiedSync'])
      assert.deepEqual(bootRes.verifiedSync, { flagged: 2, restored: 0 })
      assert.ok(bootYields >= 2, 'runDeferredBootTasks should yield through async verified sync')

      // 4. Synchronous syncVerifiedDomainFlags still works with chunkRows option
      mem.prepare("UPDATE services SET domain_verified = 0 WHERE id = 'a-act-1'").run()
      const syncOnly = syncVerifiedDomainFlags(mem, { chunkRows: 100 })
      assert.deepEqual(syncOnly, { flagged: 1, restored: 0 })

      // 5. Mid-yield db.close() returns cleanly without throwing/rejecting
      mem.prepare("UPDATE services SET domain_verified = 0 WHERE hostname = 'alpha.example.test'").run()
      let closedMidYield = false
      await assert.doesNotReject(async () => {
        const res = await syncVerifiedDomainFlagsAsync(mem, {
          chunkRows: 100,
          pause: async () => {
            if (!closedMidYield) {
              closedMidYield = true
              mem.close()
            }
          },
        })
        assert.equal(res.flagged, 100)
      })
      assert.equal(closedMidYield, true)
    } finally {
      if (mem.open) mem.close()
    }
  })
})

describe('#588 Parts 3 & 4: CDN Cache-Control hardening, crawler Link headers, export.csv 503 catalog_url, and catalog.jsonl.gz 32-key parity', () => {
  let BASE
  let brokenGatewayStub
  let brokenGatewayUrl
  let originalEnv
  const seededIds = []

  before(async () => {
    originalEnv = { ...process.env }
    const stub = await startBrokenGatewayStub()
    brokenGatewayStub = stub.srv
    brokenGatewayUrl = stub.url

    BASE = await startServer()

    const ins = appDb.prepare(`
      INSERT OR REPLACE INTO services (
        id, name, description, url, protocol, source, status, provider_deleted,
        hostname, health_status, category, contact_email, supply_tier,
        is_template, is_demo, verified, domain_verified
      ) VALUES (
        @id, @name, @description, @url, @protocol, @source, 'active', 0,
        @hostname, 'healthy', @category, 'private-588@example.test', @supply_tier,
        @is_template, @is_demo, @verified, @domain_verified
      )
    `)
    const rows = [
      { id: 'i588-svc-1', name: 'Semantic Alpha', description: 'Semantic search target', url: 'https://i588-1.example.test/api', protocol: 'L402', source: 'satring', hostname: 'i588-1.example.test', category: 'ai/search', supply_tier: 'tier1_curated', is_template: 0, is_demo: 0, verified: 1, domain_verified: 1 },
      { id: 'i588-svc-2', name: 'Semantic Beta', description: 'Secondary search target', url: 'https://i588-2.example.test/api', protocol: 'x402', source: 'bazaar', hostname: 'i588-2.example.test', category: 'ai/search', supply_tier: null, is_template: 0, is_demo: 0, verified: 1, domain_verified: 0 },
      { id: 'i588-svc-3', name: 'Special Cat Service', description: 'Filter test', url: 'https://i588-3.example.test/api', protocol: 'L402', source: 'satring', hostname: 'i588-3.example.test', category: 'a>b,c;d', supply_tier: null, is_template: 0, is_demo: 0, verified: 0, domain_verified: 0 },
      { id: 'i588-svc-4', name: 'Special Cat Service 2', description: 'Filter test 2', url: 'https://i588-4.example.test/api', protocol: 'L402', source: 'satring', hostname: 'i588-4.example.test', category: 'a>b,c;d', supply_tier: null, is_template: 0, is_demo: 0, verified: 0, domain_verified: 0 },
    ]
    for (const r of rows) {
      ins.run(r)
      seededIds.push(r.id)
    }
  })

  after(async () => {
    process.env = originalEnv
    resetProvider()
    resetCatalogSnapshotState()
    resetServicesSearchCache()
    clearDiscoveryCache()
    await closeManagedGraphStore()
    if (seededIds.length > 0) {
      appDb.prepare(`DELETE FROM services WHERE id IN (${seededIds.map(() => '?').join(',')})`).run(...seededIds)
    }
    await stopServer()
    await new Promise(r => brokenGatewayStub.close(r))
  })

  beforeEach(() => {
    resetServicesSearchCache()
    clearDiscoveryCache()
  })

  afterEach(() => {
    // Restore mutable env flags between tests
    for (const key of ['OPENAI_API_KEY', 'L402_ENABLED', 'L402_GATEWAY', 'PARTNER_GATEWAY_URL', 'PARTNER_GATEWAY_API_KEY', 'QUERY_RATE_LIMIT_PER_MIN', 'GRAPH_ENABLED', 'GRAPH_SEARCH_ENABLED', 'GRAPH_DB_PATH']) {
      if (originalEnv[key] === undefined) delete process.env[key]
      else process.env[key] = originalEnv[key]
    }
    resetProvider()
  })

  it('hardens CDN Cache-Control across degraded search, 4xx/5xx errors, mutations, health, admin, and public SWR routes', async () => {
    // Degraded GET /api/v1/services?q=semantic emits no-store
    delete process.env.OPENAI_API_KEY
    const degRes = await fetch(`${BASE}/api/v1/services?q=semantic`)
    assert.equal(degRes.status, 200)
    assert.equal(degRes.headers.get('x-402index-search-degraded'), 'no-api-key')
    assert.equal(degRes.headers.get('cache-control'), 'no-store')

    // Non-degraded GET /api/v1/services 200 emits public, max-age=60, stale-while-revalidate=300
    const okSvcRes = await fetch(`${BASE}/api/v1/services?limit=2`)
    assert.equal(okSvcRes.status, 200)
    assert.equal(okSvcRes.headers.get('cache-control'), 'public, max-age=60, stale-while-revalidate=300')

    // 400 validation error on /api/v1/services
    const badParam = await fetch(`${BASE}/api/v1/services?not_a_real_param=1`)
    assert.equal(badParam.status, 400)
    assert.equal(badParam.headers.get('cache-control'), 'no-store')
    assert.equal(badParam.headers.get('link'), null, '400 response must omit Link header')

    // 404 on /api/v1/services/:id and /api/v2/unknown
    const notFoundSvc = await fetch(`${BASE}/api/v1/services/does-not-exist`)
    assert.equal(notFoundSvc.status, 404)
    assert.equal(notFoundSvc.headers.get('cache-control'), 'no-store')

    const notFoundV2 = await fetch(`${BASE}/api/v2/unknown`)
    assert.equal(notFoundV2.status, 404)
    assert.equal(notFoundV2.headers.get('cache-control'), 'no-store')

    // 400 invalid JSON body
    const badJson = await fetch(`${BASE}/api/v1/services/i588-svc-1`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: '{invalid-json',
    })
    assert.equal(badJson.status, 400)
    assert.equal(badJson.headers.get('cache-control'), 'no-store')

    // PATCH, DELETE, POST mutations under /api/v1/services emit no-store (both on 4xx and on 200 success)
    const { createHash } = await import('node:crypto')
    const rawToken = 'test-588-verify-token-value'
    const tokenHash = createHash('sha256').update(rawToken).digest('hex')
    appDb.prepare(`
      INSERT OR REPLACE INTO domain_claims (id, domain, verification_token, token_hashed, status, expires_at, verified_at)
      VALUES ('dc-588', 'i588-4.example.test', ?, 1, 'verified', datetime('now', '+72 hours'), datetime('now'))
    `).run(tokenHash)
    try {
      const patchOk = await fetch(`${BASE}/api/v1/services/i588-svc-4`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ domain: 'i588-4.example.test', verification_token: rawToken, description: 'Updated desc' }),
      })
      assert.equal(patchOk.status, 200)
      assert.equal(patchOk.headers.get('cache-control'), 'no-store', '200 PATCH /api/v1/services/:id must emit no-store')

      const delOk = await fetch(`${BASE}/api/v1/services/i588-svc-4`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ domain: 'i588-4.example.test', verification_token: rawToken }),
      })
      assert.equal(delOk.status, 200)
      assert.equal(delOk.headers.get('cache-control'), 'no-store', '200 DELETE /api/v1/services/:id must emit no-store')

      const postBulkOk = await fetch(`${BASE}/api/v1/services/bulk-delete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ domain: 'i588-4.example.test', verification_token: rawToken, service_ids: ['i588-svc-4'] }),
      })
      assert.equal(postBulkOk.status, 200)
      assert.equal(postBulkOk.headers.get('cache-control'), 'no-store', '200 POST /api/v1/services/bulk-delete must emit no-store')
    } finally {
      appDb.prepare("UPDATE services SET provider_deleted = 0, deleted_at = NULL WHERE id = 'i588-svc-4'").run()
      appDb.prepare("DELETE FROM domain_claims WHERE id = 'dc-588'").run()
    }

    const patchRes = await fetch(`${BASE}/api/v1/services/i588-svc-1`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ domain: 'i588-1.example.test', verification_token: 'bad' }),
    })
    assert.equal(patchRes.headers.get('cache-control'), 'no-store')

    const delRes = await fetch(`${BASE}/api/v1/services/i588-svc-1`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ domain: 'i588-1.example.test', verification_token: 'bad' }),
    })
    assert.equal(delRes.headers.get('cache-control'), 'no-store')

    const postBulkRes = await fetch(`${BASE}/api/v1/services/bulk-delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ domain: 'i588-1.example.test', verification_token: 'bad', service_ids: ['i588-svc-1'] }),
    })
    assert.equal(postBulkRes.headers.get('cache-control'), 'no-store')

    // 429 rate-limit response emits no-store
    process.env.L402_ENABLED = 'false'
    const rl429 = await fetch(`${BASE}/api/v1/categories?l402=require`)
    assert.equal(rl429.status, 429)
    assert.equal(rl429.headers.get('cache-control'), 'no-store')

    // 402 L402 challenge emits no-store
    process.env.L402_ENABLED = 'true'
    process.env.L402_GATEWAY = 'mock'
    resetProvider()
    const ch402 = await fetch(`${BASE}/api/v1/categories?l402=require`)
    assert.equal(ch402.status, 402)
    assert.equal(ch402.headers.get('cache-control'), 'no-store')

    // GET /api/v1/health and GET /admin emit no-store
    const healthRes = await fetch(`${BASE}/api/v1/health`)
    assert.equal(healthRes.status, 200)
    assert.equal(healthRes.headers.get('cache-control'), 'no-store')

    const adminRes = await fetch(`${BASE}/admin`)
    assert.equal(adminRes.status, 200)
    assert.equal(adminRes.headers.get('cache-control'), 'no-store')

    // Standalone errorHandler sets Cache-Control: no-store on /api/* and HTML 404/500 responses
    for (const [url, status] of [['/api/v1/services', 404], ['/api/v2/discover', 500], ['/nonexistent-page', 404], ['/about', 500]]) {
      const headers = {}
      const res = {
        statusCode: null,
        set(k, v) { headers[k.toLowerCase()] = v; return this },
        status(c) { this.statusCode = c; return this },
        json() {},
        send() {},
      }
      const err = new Error('boom')
      err.status = status
      errorHandler(err, { method: 'GET', originalUrl: url }, res, () => {})
      assert.equal(headers['cache-control'], 'no-store', `errorHandler must set no-store on ${url} (${status})`)
    }

    // Public SWR routes
    for (const path of ['/verify', '/about', '/api-docs', '/stats', '/opportunities', '/sitemap.xml', '/sitemap-core.xml', '/sitemap-services-1.xml', '/llms.txt', '/llms-full.txt']) {
      const r = await fetch(`${BASE}${path}`)
      assert.equal(r.status, 200, `expected 200 for ${path}`)
      assert.equal(r.headers.get('cache-control'), 'public, max-age=3600, stale-while-revalidate=300', `Cache-Control mismatch on ${path}`)
    }

    const homeRes = await fetch(`${BASE}/`)
    assert.equal(homeRes.status, 200)
    assert.equal(homeRes.headers.get('cache-control'), 'public, max-age=300, stale-while-revalidate=300')

    for (const path of ['/api/v2/discover?limit=2', '/api/v1/capabilities/ai-search/routes', '/api/v1/services/i588-svc-1/fallbacks', '/api/v1/categories', '/api/v1/opportunities']) {
      const r = await fetch(`${BASE}${path}`)
      assert.equal(r.status, 200, `expected 200 for ${path}`)
      assert.equal(r.headers.get('cache-control'), 'public, max-age=60, stale-while-revalidate=300', `Cache-Control mismatch on ${path}`)
    }
  })

  it('emits Cache-Control: no-store on graph-rebuilding and graph-error responses for /api/v2/discover, /api/v1/capabilities/:slug/routes, and /api/v1/services/:id/fallbacks', async (t) => {
    if (!LADYBUG_AVAILABLE) {
      if (process.env.CI === 'true') assert.fail('LADYBUG_AVAILABLE must be true in CI')
      t.skip('@ladybugdb/core unavailable locally')
      return
    }
    const dir = mkdtempSync(join(tmpdir(), 'i588-graph-cc-'))
    const graphPath = join(dir, 'graph.lbug')
    try {
      process.env.GRAPH_ENABLED = 'true'
      process.env.GRAPH_SEARCH_ENABLED = 'true'
      process.env.GRAPH_DB_PATH = graphPath

      const syncRes = await syncGraphOnce({ database: appDb, forceFull: true, env: process.env })
      assert.equal(syncRes.ok, true)
      const { store: managed } = getReadableGraphStore(process.env)
      assert.ok(managed, 'expected live managed graph store')

      // 1. Trigger graph-error by making managed.query throw temporarily
      const origQuery = managed.query.bind(managed)
      managed.query = async () => { throw new Error('simulated graph query failure') }
      try {
        clearDiscoveryCache()
        for (const path of ['/api/v2/discover?limit=2', '/api/v1/capabilities/ai-search/routes', '/api/v1/services/i588-svc-1/fallbacks']) {
          const r = await fetch(`${BASE}${path}`)
          assert.equal(r.status, 200, path)
          const body = await r.json()
          assert.equal(body.degraded_reason, 'graph-error', path)
          assert.equal(r.headers.get('cache-control'), 'no-store', `${path} graph-error must emit no-store`)
        }
      } finally {
        managed.query = origQuery
      }

      // 2. Trigger graph-rebuilding by pausing full reconcile in write barrier
      let releaseReconcile
      let resolvePaused
      const paused = new Promise((resolve) => { resolvePaused = resolve })
      const origBarrier = managed.withWriteBarrier.bind(managed)
      let pausedOnce = false
      managed.withWriteBarrier = async (fn, opts) => {
        if (!pausedOnce) {
          pausedOnce = true
          resolvePaused()
          await new Promise((resolve) => { releaseReconcile = resolve })
        }
        return origBarrier(fn, opts)
      }
      const syncPromise = syncGraphOnce({ database: appDb, forceFull: true, env: process.env })
      await paused
      try {
        clearDiscoveryCache()
        for (const path of ['/api/v2/discover?limit=2', '/api/v1/capabilities/ai-search/routes', '/api/v1/services/i588-svc-1/fallbacks']) {
          const r = await fetch(`${BASE}${path}`)
          assert.equal(r.status, 200, path)
          const body = await r.json()
          assert.equal(body.degraded_reason, 'graph-rebuilding', path)
          assert.equal(r.headers.get('cache-control'), 'no-store', `${path} graph-rebuilding must emit no-store`)
        }
      } finally {
        managed.withWriteBarrier = origBarrier
        releaseReconcile?.()
        await syncPromise
      }
    } finally {
      await closeManagedGraphStore()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('emits RFC 8288 Link header on GET /api/v1/services 200 (alternate + URLSearchParams rel=next, no cursor duplication, percent-encoded)', async () => {
    // Offset mode: alternate only, no rel="next"
    const offsetRes = await fetch(`${BASE}/api/v1/services?limit=1`)
    assert.equal(offsetRes.status, 200)
    const offsetLink = offsetRes.headers.get('link')
    assert.equal(offsetLink, '</api/v1/catalog.jsonl.gz>; rel="alternate"; type="application/gzip"')

    // Cursor mode with special characters in filter value (>, ,, ;)
    const page1Res = await fetch(`${BASE}/api/v1/services?protocol=L402&category=${encodeURIComponent('a>b,c;d')}&limit=1&cursor=`)
    assert.equal(page1Res.status, 200)
    const page1Body = await page1Res.json()
    assert.equal(page1Body.services.length, 1)
    assert.ok(page1Body.next_cursor, 'expected next_cursor on page 1')

    const page1Link = page1Res.headers.get('link')
    assert.ok(page1Link, 'expected Link header on cursor page 1')
    const expectedNextParams = new URLSearchParams()
    expectedNextParams.set('category', 'a>b,c;d')
    expectedNextParams.set('protocol', 'L402')
    expectedNextParams.set('limit', '1')
    expectedNextParams.set('cursor', page1Body.next_cursor)
    const expectedNextUri = `/api/v1/services?${expectedNextParams.toString()}`
    assert.equal(
      page1Link,
      `</api/v1/catalog.jsonl.gz>; rel="alternate"; type="application/gzip", <${expectedNextUri}>; rel="next"`,
    )
    // Special chars must be percent-encoded inside <...>
    assert.ok(!expectedNextUri.includes('>') && !expectedNextUri.includes(',') && !expectedNextUri.includes(';'))

    // Follow rel="next" to page 2 -> must replace cursor cleanly (never cursor=prev&cursor=next) and terminate
    const nextMatch = page1Link.match(/<([^>]+)>;\s*rel="next"/)
    assert.ok(nextMatch)
    const page2Res = await fetch(`${BASE}${nextMatch[1]}`)
    assert.equal(page2Res.status, 200)
    const page2Body = await page2Res.json()
    assert.equal(page2Body.services.length, 1)
    assert.notEqual(page2Body.services[0].id, page1Body.services[0].id)
    assert.equal(page2Body.next_cursor, null)
    const page2Link = page2Res.headers.get('link')
    assert.equal(page2Link, '</api/v1/catalog.jsonl.gz>; rel="alternate"; type="application/gzip"')

    // Verify OpenAPI documents Link header on GET /api/v1/services 200
    assert.ok(openapiSpec.paths['/api/v1/services'].get.responses['200'].headers.Link)
  })

  it('scopes catalog_url strictly to GET /api/v1/export.csv 503 (matching OpenAPI) and keeps rate-limit 503 clean', async () => {
    process.env.L402_ENABLED = 'true'
    process.env.L402_GATEWAY = 'partner'
    process.env.PARTNER_GATEWAY_URL = brokenGatewayUrl
    process.env.PARTNER_GATEWAY_API_KEY = 'test-partner-key'
    resetProvider()

    const expRes = await fetch(`${BASE}/api/v1/export.csv`)
    assert.equal(expRes.status, 503)
    assert.equal(expRes.headers.get('cache-control'), 'no-store')
    const expBody = await expRes.json()
    assert.equal(expBody.reason, 'l402_gateway_unavailable')
    assert.equal(expBody.catalog_url, '/api/v1/catalog.jsonl.gz')

    const schema503Props = openapiSpec.paths['/api/v1/export.csv'].get.responses['503'].content['application/json'].schema.properties
    assert.deepEqual(Object.keys(expBody).sort(), Object.keys(schema503Props).sort())

    // rate-limit.js caller must NOT emit catalog_url
    const catRes = await fetch(`${BASE}/api/v1/categories?l402=require`)
    assert.equal(catRes.status, 503)
    assert.equal(catRes.headers.get('cache-control'), 'no-store')
    const catBody = await catRes.json()
    assert.equal(catBody.reason, 'l402_gateway_unavailable')
    assert.equal('catalog_url' in catBody, false, 'rate-limit.js 503 must not include catalog_url')

    // Standalone sendGatewayUnavailable sets Cache-Control: no-store
    const capturedHeaders = {}
    let capturedStatus = null
    let capturedJson = null
    const mockRes = {
      status(code) { capturedStatus = code; return this },
      set(k, v) { capturedHeaders[k.toLowerCase()] = v; return this },
      json(body) { capturedJson = body; return this },
    }
    sendGatewayUnavailable(mockRes, undefined, { catalog_url: '/api/v1/catalog.jsonl.gz' })
    assert.equal(capturedStatus, 503)
    assert.equal(capturedHeaders['cache-control'], 'no-store')
    assert.equal(capturedJson.catalog_url, '/api/v1/catalog.jsonl.gz')
  })

  it('builds catalog.jsonl.gz in 1_000-row chunks with exact 32-key Service parity over >950 rows and zero PII/__* leakage', async () => {
    assert.equal(DEFAULT_CATALOG_SNAPSHOT_CHUNK_ROWS, 1_000)
    assert.equal(typeof buildSelectClause, 'function')
    assert.equal(typeof enrichApiServiceRows, 'function')

    const mem = createServicesFastPathDb()
    try {
      const ins = mem.prepare(`
        INSERT INTO services (
          id, name, description, url, protocol, category, source,
          health_status, hostname, supply_tier, is_template, is_demo, verified, domain_verified
        ) VALUES (?, ?, ?, ?, ?, ?, 'bazaar', 'healthy', ?, ?, ?, ?, ?, ?)
      `)
      mem.transaction(() => {
        // Seed 960 rows to force chunked IN (...) batching (> 900 SQLITE_IN_CHUNK_SIZE)
        for (let i = 0; i < 955; i++) {
          ins.run(
            `snap-${String(i).padStart(4, '0')}`,
            `Snap Service ${i}`,
            `Desc ${i}`,
            `https://snap-${i}.example.test/api`,
            i % 2 === 0 ? 'x402' : 'L402',
            'data/feed',
            `snap-${i}.example.test`,
            null,
            0,
            0,
            0,
            0,
          )
        }
        // Special enrichment fixtures:
        // 1. tier1_curated + extra endpoint_capabilities + multi-protocol sibling
        ins.run('snap-t1', 'Tier1 Curated', 'Curated', 'https://multi.example.test/shared', 'L402', 'ai/llm', 'multi.example.test', 'tier1_curated', 0, 0, 1, 1)
        ins.run('snap-t1-sib', 'Tier1 Sibling', 'Sibling', 'https://multi.example.test/shared', 'MPP', 'ai/llm', 'multi.example.test', null, 0, 0, 1, 1)
        // 2. is_template=1
        ins.run('snap-tpl', 'Template Row', 'Tpl', 'https://tpl.example.test/api', 'x402', 'tools', 'tpl.example.test', null, 1, 0, 0, 0)
        // 3. is_demo=1
        ins.run('snap-demo', 'Demo Row', 'Demo', 'https://demo.example.test/api', 'x402', 'tools', 'demo.example.test', null, 0, 1, 0, 0)
        // 4. is_template_cluster=1 via graph_endpoint_scores
        ins.run('snap-cluster', 'Cluster Tpl', 'Cluster', 'https://cluster.example.test/api', 'x402', 'tools', 'cluster.example.test', null, 0, 0, 0, 0)
        // 5. verified=1
        ins.run('snap-ver', 'Verified Row', 'Ver', 'https://ver.example.test/api', 'L402', 'finance/pricing', 'ver.example.test', null, 0, 0, 1, 0)
      })()

      mem.prepare("INSERT INTO graph_endpoint_scores (service_id, authority_score, is_template_cluster) VALUES ('snap-cluster', 0.05, 1)").run()
      mem.prepare("INSERT INTO endpoint_capabilities (service_id, capability_slug, confidence, source) VALUES ('snap-t1', 'web-search', 0.9, 'janitor')").run()

      // Use chunkRows=1000 (> 900) so enrichApiServiceRows exercises chunked IN (...) across >950 rows in a single chunk
      const snap = await buildCatalogSnapshotAsync(mem, { mode: 'buffer', chunkRows: 1_000 })
      assert.equal(snap.rowCount, 961)

      const lines = gunzipSync(snap.buffer).toString('utf8').trim().split('\n')
      assert.equal(lines.length, 961)
      const byId = new Map(lines.map(l => {
        const obj = JSON.parse(l)
        return [obj.id, obj]
      }))

      const declaredKeys = Object.keys(openapiSpec.components.schemas.Service.properties).sort()
      assert.equal(declaredKeys.length, 32)

      // Compare every row's keys against 32-key Service schema and verify zero leaks
      for (const row of byId.values()) {
        assert.deepEqual(Object.keys(row).sort(), declaredKeys)
        assert.equal('contact_email' in row, false)
        assert.ok(Object.keys(row).every(k => !k.startsWith('__')), 'must not leak __* helper keys')
      }

      // Compare enrichment values against queryServices(mem, ..., API_COLUMNS)
      const apiRows = queryServices(mem, { rawLimit: '200', rawOffset: '0' }, API_COLUMNS).services
      for (const apiRow of apiRows) {
        const snapRow = byId.get(apiRow.id)
        assert.ok(snapRow, `snapshot missing ${apiRow.id}`)
        assert.deepEqual(snapRow, apiRow, `snapshot row for ${apiRow.id} must match /api/v1/services`)
      }

      assert.equal(byId.get('snap-t1').supply_tier, 'tier1_curated')
      assert.deepEqual(byId.get('snap-t1').capabilities, ['ai-llm', 'web-search'])
      assert.deepEqual(byId.get('snap-t1').related_protocols, ['MPP'])
      assert.deepEqual(byId.get('snap-t1-sib').related_protocols, ['L402'])
      assert.equal(byId.get('snap-tpl').supply_tier, 'template')
      assert.equal(byId.get('snap-demo').supply_tier, 'template')
      assert.equal(byId.get('snap-cluster').supply_tier, 'template')
      assert.equal(byId.get('snap-ver').supply_tier, 'verified')

      // Verify OpenAPI catalog.jsonl.gz 200 description reflects 32-field parity
      const catDesc = openapiSpec.paths['/api/v1/catalog.jsonl.gz'].get.responses['200'].description
      assert.match(catDesc, /capabilities/i)
      assert.match(catDesc, /related_protocols/i)
      assert.match(catDesc, /supply_tier/i)
    } finally {
      mem.close()
    }
  })
})
