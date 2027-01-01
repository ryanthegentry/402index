import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import Database from 'better-sqlite3'
import { createTestDb, withQuarantineSchema } from './helpers/test-db.js'
import { ensureGraphTablesSchema, ensureVecIndex, syncVecEmbedding, SQLITE_VEC_AVAILABLE } from '../src/db.js'
import db from '../src/db.js'
import * as servicesMod from '../src/queries/services.js'
import { startServer, stopServer } from './helpers/server.js'

const require = createRequire(import.meta.url)
const originalFetch = globalThis.fetch
const originalEnv = { ...process.env }

function createIndexedCatalogDb() {
  const mem = createTestDb()
  ensureGraphTablesSchema(mem)
  mem.exec(`
    CREATE INDEX IF NOT EXISTS idx_services_active_protocol_id
      ON services(protocol, id)
      WHERE (status = 'active' OR status IS NULL) AND (provider_deleted = 0 OR provider_deleted IS NULL);
    CREATE INDEX IF NOT EXISTS idx_services_active_id
      ON services(id)
      WHERE (status = 'active' OR status IS NULL) AND (provider_deleted = 0 OR provider_deleted IS NULL);
  `)
  return mem
}

function seedCatalogRows(database, rows) {
  const ins = database.prepare(`
    INSERT OR REPLACE INTO services (
      id, name, description, url, hostname, protocol, category, source,
      health_status, status, provider_deleted, is_template, is_demo,
      featured, domain_verified, verified, price_usd, supply_tier
    ) VALUES (
      @id, @name, @description, @url, @hostname, @protocol, @category, @source,
      @health_status, @status, @provider_deleted, @is_template, @is_demo,
      @featured, @domain_verified, @verified, @price_usd, @supply_tier
    )
  `)
  for (const r of rows) {
    ins.run({
      description: `${r.name} desc`,
      hostname: 'example.com',
      category: 'ai',
      source: 'bazaar',
      health_status: 'healthy',
      status: 'active',
      provider_deleted: 0,
      is_template: 0,
      is_demo: 0,
      featured: 0,
      domain_verified: 0,
      verified: 0,
      price_usd: 0.01,
      supply_tier: null,
      ...r,
    })
  }
}

describe('GET /api/v1/services SQL plan, enrichment, cursor pagination, and HTTP search cache (#555)', () => {
  let API

  before(async () => {
    API = await startServer()
  })

  after(async () => {
    process.env = { ...originalEnv }
    globalThis.fetch = originalFetch
    await stopServer()
  })

  beforeEach(() => {
    globalThis.fetch = originalFetch
    process.env.OPENAI_API_KEY = 'test-openai-key'
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    if (originalEnv.MAX_SERVICES_OFFSET === undefined) delete process.env.MAX_SERVICES_OFFSET
    else process.env.MAX_SERVICES_OFFSET = originalEnv.MAX_SERVICES_OFFSET
    if (originalEnv.SERVICES_SEARCH_CACHE_TTL_MS === undefined) delete process.env.SERVICES_SEARCH_CACHE_TTL_MS
    else process.env.SERVICES_SEARCH_CACHE_TTL_MS = originalEnv.SERVICES_SEARCH_CACHE_TTL_MS
  })

  it('uses idx_services_active_protocol_id (no COLLATE NOCASE, no SCAN services, no CORRELATED SCALAR SUBQUERY) and indexed cursor scans with zero TEMP B-TREE', () => {
    const mem = createIndexedCatalogDb()
    try {
      const rows = []
      for (let i = 0; i < 60; i++) {
        const proto = i % 3 === 0 ? 'x402' : i % 3 === 1 ? 'L402' : 'MPP'
        rows.push({
          id: `svc-${String(i).padStart(3, '0')}`,
          name: `Service ${i}`,
          url: `https://svc-${i}.example.com/api`,
          protocol: proto,
          status: i % 5 === 0 ? 'retired' : 'active',
        })
      }
      seedCatalogRows(mem, rows)
      mem.exec('ANALYZE')

      // API_COLUMNS must not embed a correlated related_protocols subquery
      assert.ok(!servicesMod.API_COLUMNS.includes('json_group_array'), 'API_COLUMNS must not embed correlated subquery')

      // Protocol filter canonicalization & plan check for all case variants
      for (const [input, expected] of [['x402', 'x402'], ['X402', 'x402'], ['l402', 'L402'], ['mpp', 'MPP'], ['both', 'both'], ['bogus', 'bogus']]) {
        const q = servicesMod.buildServiceQuery({ protocol: input, rawLimit: '20' })
        assert.ok(!q.where.includes('COLLATE NOCASE'), `protocol=${input} must not use COLLATE NOCASE`)
        assert.equal(q.params.protocol, expected)

        const plan = mem.prepare(
          `EXPLAIN QUERY PLAN SELECT ${servicesMod.API_COLUMNS} FROM services ${q.join} ${q.where} ${q.orderBy} LIMIT @limit OFFSET @offset`
        ).all({ ...q.params, limit: q.limit, offset: q.offset }).map(r => r.detail)
        const planText = plan.join('\n')
        assert.ok(planText.includes('idx_services_active_protocol_id'), `Expected idx_services_active_protocol_id for protocol=${input}, got:\n${planText}`)
        assert.ok(!/\bSCAN services\b/.test(planText), `Unexpected full table SCAN services for protocol=${input}:\n${planText}`)
        assert.ok(!planText.includes('CORRELATED SCALAR SUBQUERY'), `Unexpected CORRELATED SCALAR SUBQUERY:\n${planText}`)
      }

      // Cursor queries must use index range scans with zero USE TEMP B-TREE FOR ORDER BY
      assert.equal(typeof servicesMod.encodeServiceCursor, 'function', 'encodeServiceCursor must be exported')
      const tok = servicesMod.encodeServiceCursor('svc-010')

      for (const opts of [
        { protocol: 'x402', cursor: tok },
        { protocol: 'x402', cursor: tok, exclude_templates: 'true', _hasGraphScores: true, _useGraphJoin: true },
        { cursor: tok },
        { cursor: tok, exclude_templates: 'true', _hasGraphScores: true, _useGraphJoin: true },
        { cursor: '' },
      ]) {
        const q = servicesMod.buildServiceQuery(opts)
        const plan = mem.prepare(
          `EXPLAIN QUERY PLAN SELECT ${servicesMod.API_COLUMNS} FROM services ${q.join} ${q.where} ${q.orderBy} LIMIT @limit`
        ).all({ ...q.params, limit: q.limit + 1 }).map(r => r.detail)
        const planText = plan.join('\n')
        const expectedIdx = opts.protocol ? 'idx_services_active_protocol_id' : 'idx_services_active_id'
        assert.ok(planText.includes(expectedIdx), `Expected ${expectedIdx} for cursor opts=${JSON.stringify(opts)}, got:\n${planText}`)
        assert.ok(!planText.includes('USE TEMP B-TREE FOR ORDER BY'), `Cursor query must not use TEMP B-TREE FOR ORDER BY:\n${planText}`)
        assert.ok(!/SCAN services(?! USING (?:COVERING )?INDEX)/.test(planText), `Cursor query must not full-SCAN services:\n${planText}`)
      }
    } finally {
      mem.close()
    }
  })

  it('executes zero sqlite_master, zero PRAGMA table_info, zero services re-fetches on repeat queryServices calls, attaches related_protocols once, and preserves 32-key parity', () => {
    const mem = createIndexedCatalogDb()
    try {
      seedCatalogRows(mem, [
        { id: 'r-1', name: 'Dual Alpha', url: 'https://dual.example.com/api', protocol: 'L402', category: 'finance', verified: 1 },
        { id: 'r-2', name: 'Dual Alpha x402', url: 'https://dual.example.com/api', protocol: 'x402', category: 'finance' },
        { id: 'r-3', name: 'Dual Retired MPP', url: 'https://dual.example.com/api', protocol: 'MPP', status: 'retired' },
        { id: 'r-4', name: 'Dual Deleted', url: 'https://dual.example.com/api', protocol: 'both', provider_deleted: 1 },
        { id: 'r-5', name: 'Cluster Template', url: 'https://tpl.example.com/api', protocol: 'x402', category: 'tools' },
      ])
      mem.prepare('INSERT INTO graph_endpoint_scores (service_id, authority_score, is_template_cluster) VALUES (?, ?, ?)').run('r-5', 0.1, 1)
      mem.prepare('INSERT INTO endpoint_capabilities (service_id, capability_slug) VALUES (?, ?)').run('r-1', 'payments')

      // First call warms WeakMap caches
      const first = servicesMod.queryServices(mem, { rawLimit: '20' }, servicesMod.API_COLUMNS)
      assert.equal(first.services.length, 3)

      // Instrument prepare() for repeat calls
      const executedSql = []
      const origPrepare = mem.prepare.bind(mem)
      mem.prepare = (sql) => {
        executedSql.push(String(sql))
        return origPrepare(sql)
      }

      const second = servicesMod.queryServices(mem, { rawLimit: '20' }, servicesMod.API_COLUMNS)
      assert.equal(second.services.length, 3)

      assert.equal(executedSql.filter(s => s.includes('sqlite_master')).length, 0, `Repeat call must execute 0 sqlite_master queries, got:\n${executedSql.join('\n')}`)
      assert.equal(executedSql.filter(s => s.includes('PRAGMA table_info')).length, 0, `Repeat call must execute 0 PRAGMA table_info queries, got:\n${executedSql.join('\n')}`)
      assert.equal(
        executedSql.filter(s => /FROM services WHERE id IN/i.test(s)).length,
        0,
        `Repeat call must execute 0 services WHERE id IN re-fetches, got:\n${executedSql.join('\n')}`
      )
      assert.equal(
        executedSql.filter(s => /FROM services WHERE url IN/i.test(s)).length,
        1,
        `Repeat call must execute exactly 1 batched related_protocols query, got:\n${executedSql.join('\n')}`
      )

      const r1 = second.services.find(s => s.id === 'r-1')
      const r2 = second.services.find(s => s.id === 'r-2')
      const r5 = second.services.find(s => s.id === 'r-5')

      assert.deepEqual(r1.related_protocols, ['x402'], 'Must exclude self, retired, and provider_deleted siblings')
      assert.deepEqual(r2.related_protocols, ['L402'])
      assert.deepEqual(r5.related_protocols, [])
      assert.equal(r5.supply_tier, 'template', 'is_template_cluster=1 must resolve supply_tier=template')

      // Exact 33-key parity & zero __-prefixed internal columns
      for (const svc of second.services) {
        const keys = Object.keys(svc)
        assert.equal(keys.length, 33, `Expected 33 Service keys, got ${keys.length}: ${keys.sort().join(', ')}`)
        assert.equal(keys.filter(k => k.startsWith('__')).length, 0, 'Must strip all __-prefixed internal enrichment keys')
      }

      // Also verify unjoined mode (GRAPH_SEARCH_ENABLED=false) still resolves is_template_cluster accurately
      const prevGraph = process.env.GRAPH_SEARCH_ENABLED
      process.env.GRAPH_SEARCH_ENABLED = 'false'
      try {
        const unjoined = servicesMod.queryServices(mem, { rawLimit: '20' }, servicesMod.API_COLUMNS)
        const r5Unjoined = unjoined.services.find(s => s.id === 'r-5')
        assert.equal(r5Unjoined.supply_tier, 'template', 'Unjoined query must still resolve is_template_cluster')
        assert.equal(Object.keys(r5Unjoined).length, 33)
      } finally {
        if (prevGraph === undefined) delete process.env.GRAPH_SEARCH_ENABLED
        else process.env.GRAPH_SEARCH_ENABLED = prevGraph
      }
    } finally {
      mem.close()
    }
  })

  it('works cleanly on minimal test DB missing optional enrichment columns', () => {
    const minDb = new Database(':memory:')
    try {
      minDb.exec(`
        CREATE TABLE services (
          id TEXT PRIMARY KEY, name TEXT, description TEXT, url TEXT, protocol TEXT,
          price_sats INTEGER, price_usd REAL, payment_asset TEXT, payment_network TEXT,
          category TEXT, provider TEXT, source TEXT, featured INTEGER DEFAULT 0,
          health_status TEXT DEFAULT 'healthy', probe_status TEXT DEFAULT 'probeable',
          uptime_30d REAL, latency_p50_ms INTEGER, last_checked TEXT, registered_at TEXT,
          http_method TEXT, reliability_score REAL, x402_payment_valid INTEGER,
          domain_verified INTEGER DEFAULT 0, x402_facilitator_reachable INTEGER,
          x402_asset_known INTEGER, l402_compliant INTEGER, l402_degrade_reason TEXT,
          l402_format TEXT, lnget_compatible INTEGER,
          status TEXT DEFAULT 'active', provider_deleted INTEGER DEFAULT 0
        )
      `)
      withQuarantineSchema(minDb)
      minDb.prepare(`
        INSERT INTO services (id, name, url, protocol, source) VALUES ('min-1', 'Minimal Svc', 'https://min.example/api', 'L402', 'curated')
      `).run()

      const res = servicesMod.queryServices(minDb, {}, servicesMod.API_COLUMNS)
      assert.equal(res.services.length, 1)
      assert.equal(Object.keys(res.services[0]).length, 33)
      assert.equal(res.services[0].privacy_tier, null)
      assert.deepEqual(res.services[0].related_protocols, [])
    } finally {
      minDb.close()
    }
  })

  it('traverses all matching rows deterministically via ?cursor= with no duplicates, no skips, total=null, and next_cursor=null on exact-multiple final page', () => {
    const mem = createIndexedCatalogDb()
    try {
      const rows = []
      // 10 active x402 rows (exact multiple of limit=5) + 3 active L402 rows = 13 active total
      for (let i = 1; i <= 10; i++) {
        rows.push({
          id: `cur-x402-${String(i).padStart(2, '0')}`,
          name: `Cursor X ${i}`,
          url: `https://cur-x-${i}.example/api`,
          protocol: 'x402',
        })
      }
      for (let i = 1; i <= 3; i++) {
        rows.push({
          id: `cur-l402-${String(i).padStart(2, '0')}`,
          name: `Cursor L ${i}`,
          url: `https://cur-l-${i}.example/api`,
          protocol: 'L402',
        })
      }
      seedCatalogRows(mem, rows)

      // 1. Filtered exact-multiple traversal (10 rows, limit=5 -> exactly 2 pages, page 2 has next_cursor=null)
      const collectedFiltered = []
      let cursor = ''
      let pages = 0
      while (cursor !== null) {
        const res = servicesMod.queryServices(mem, { protocol: 'x402', cursor, rawLimit: '5' }, servicesMod.API_COLUMNS)
        pages++
        assert.equal(res.total, null, 'cursor mode must set total: null')
        assert.equal(res.offset, 0, 'cursor mode must set offset: 0')
        assert.equal(res.limit, 5)
        assert.ok(Object.prototype.hasOwnProperty.call(res, 'next_cursor'))
        collectedFiltered.push(...res.services.map(s => s.id))
        cursor = res.next_cursor
        assert.ok(pages <= 5, 'pagination loop guard')
      }
      assert.equal(pages, 2, '10 rows with limit=5 must take exactly 2 pages with no empty trailing page')
      assert.deepEqual(
        collectedFiltered,
        Array.from({ length: 10 }, (_, i) => `cur-x402-${String(i + 1).padStart(2, '0')}`),
      )

      // 2. Unfiltered traversal (13 rows, limit=4 -> 4 pages)
      const collectedAll = []
      cursor = ''
      pages = 0
      while (cursor !== null) {
        const res = servicesMod.queryServices(mem, { cursor, rawLimit: '4' }, servicesMod.API_COLUMNS)
        pages++
        assert.equal(res.total, null)
        collectedAll.push(...res.services.map(s => s.id))
        cursor = res.next_cursor
      }
      assert.equal(pages, 4)
      const expectedAll = rows.map(r => r.id).sort()
      assert.deepEqual(collectedAll, expectedAll)

      // 3. decodeServiceCursor strict validation
      const validTok = servicesMod.encodeServiceCursor('svc-123')
      assert.deepEqual(servicesMod.decodeServiceCursor(validTok), { v: 1, id: 'svc-123' })
      assert.equal(servicesMod.decodeServiceCursor(''), null)
      assert.equal(servicesMod.decodeServiceCursor(null), null)
      assert.equal(servicesMod.decodeServiceCursor('a'.repeat(513)), null)
      assert.equal(servicesMod.decodeServiceCursor('not+valid/base64='), null)
      assert.equal(servicesMod.decodeServiceCursor(Buffer.from(JSON.stringify({ v: 2, id: 'a' })).toString('base64url')), null)
      assert.equal(servicesMod.decodeServiceCursor(Buffer.from(JSON.stringify({ v: 1, id: 'a', extra: 1 })).toString('base64url')), null)
      assert.equal(servicesMod.decodeServiceCursor(Buffer.from(JSON.stringify({ v: 1, id: '' })).toString('base64url')), null)
      assert.equal(servicesMod.decodeServiceCursor(Buffer.from(JSON.stringify({ v: 1, id: 'x'.repeat(257) })).toString('base64url')), null)
      assert.equal(servicesMod.decodeServiceCursor(Buffer.from('[1,2]').toString('base64url')), null)
    } finally {
      mem.close()
    }
  })

  it('rejects offset caps and invalid/incompatible cursor params with HTTP 400 before queryRateLimiterMin and without calling logQuery', async () => {
    const prevMin = process.env.QUERY_RATE_LIMIT_PER_MIN
    process.env.QUERY_RATE_LIMIT_PER_MIN = '2'
    try {
      const { flushQueryLog } = await import('../src/db.js')
      flushQueryLog()
      const beforeLogs = db.prepare('SELECT COUNT(*) AS c FROM query_log').get().c

      const cases = [
        { qs: 'offset=10001', mustMatch: [/\?cursor=/, /\/api\/v1\/catalog\.jsonl\.gz/] },
        { qs: 'q=api&offset=1001', mustMatch: [/\?q=/, /\?sort=/] },
        { qs: 'search=api&offset=1001', mustMatch: [/\?q=/, /\?sort=/] },
        { qs: 'cursor=not+valid/base64=', mustMatch: [/cursor/i] },
        { qs: `cursor=${'a'.repeat(513)}`, mustMatch: [/cursor/i] },
        { qs: 'cursor=&offset=10', mustMatch: [/cursor/i, /offset/i] },
        { qs: 'cursor=&q=api', mustMatch: [/cursor/i] },
        { qs: 'cursor=&search=api', mustMatch: [/cursor/i] },
        { qs: 'cursor=&sort=price', mustMatch: [/cursor/i, /sort/i] },
        { qs: 'cursor=&order=desc', mustMatch: [/cursor/i, /order/i] },
      ]

      for (const tc of cases) {
        const res = await originalFetch(`${API}/api/v1/services?${tc.qs}`)
        assert.equal(res.status, 400, `Expected 400 for ?${tc.qs}, got ${res.status}`)
        const body = await res.json()
        assert.equal(typeof body.error, 'string')
        for (const rx of tc.mustMatch) {
          assert.match(body.error, rx, `Error message for ?${tc.qs} should match ${rx}, got: ${body.error}`)
        }
      }

      // Valid request after 10 rejected 400s must still succeed (proves 400s ran before queryRateLimiterMin)
      const validRes = await originalFetch(`${API}/api/v1/services?cursor=&limit=5`)
      assert.equal(validRes.status, 200, 'Valid cursor request after 400s must not be rate-limited')
      const validBody = await validRes.json()
      assert.equal(validBody.total, null)
      assert.ok(Object.prototype.hasOwnProperty.call(validBody, 'next_cursor'))

      // Non-cursor response retains exact 4-key envelope
      const normalRes = await originalFetch(`${API}/api/v1/services?limit=5`)
      assert.equal(normalRes.status, 200)
      const normalBody = await normalRes.json()
      assert.deepEqual(Object.keys(normalBody).sort(), ['limit', 'offset', 'services', 'total'])

      // Only the 2 valid 200 requests should have been logged (zero for the 10 rejected 400s)
      flushQueryLog()
      const afterLogs = db.prepare('SELECT COUNT(*) AS c FROM query_log').get().c
      assert.equal(afterLogs - beforeLogs, 2, 'Rejected 400s must not call logQuery()')
    } finally {
      if (prevMin === undefined) delete process.env.QUERY_RATE_LIMIT_PER_MIN
      else process.env.QUERY_RATE_LIMIT_PER_MIN = prevMin
    }
  })

  it('skips redundant COUNT(*) in queryServicesHybrid when likeServices.length < likeCap and avoids COUNT(*) on vec_service_embeddings', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const mem = createIndexedCatalogDb()
    require('sqlite-vec').load(mem)
    ensureVecIndex(mem)
    try {
      seedCatalogRows(mem, [
        { id: 'hyb-1', name: 'Weather Oracle', url: 'https://w1.example/api', protocol: 'x402' },
        { id: 'hyb-2', name: 'Weather Station', url: 'https://w2.example/api', protocol: 'L402' },
      ])

      const vec = new Float32Array(1536)
      vec[0] = 1
      globalThis.fetch = async (url, opts) => {
        if (typeof url === 'string' && url.includes('openai.com')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ data: [{ embedding: Array.from(vec) }] }),
          }
        }
        return originalFetch(url, opts)
      }

      // Warm WeakMap caches
      await servicesMod.queryServicesHybrid(mem, { q: 'Weather', rawLimit: '10' }, servicesMod.API_COLUMNS)

      const sqls = []
      const origPrepare = mem.prepare.bind(mem)
      mem.prepare = (sql) => {
        sqls.push(String(sql))
        return origPrepare(sql)
      }

      // Empty vec table triggers vec-unbuilt check: must query vec_service_embeddings_rowids, NEVER vec_service_embeddings
      const resUnbuilt = await servicesMod.queryServicesHybrid(mem, { q: 'Weather', rawLimit: '10' }, servicesMod.API_COLUMNS)
      assert.equal(resUnbuilt.degradedReason, 'vec-unbuilt')
      assert.equal(resUnbuilt.total, 2)
      assert.equal(
        sqls.filter(s => /SELECT COUNT\(\*\) as c FROM services/i.test(s)).length,
        0,
        `Must skip redundant COUNT(*) when likeServices.length < likeCap, got:\n${sqls.join('\n')}`
      )
      assert.equal(
        sqls.filter(s => /FROM vec_service_embeddings\b(?!_rowids)/i.test(s) && /COUNT\(\*\)/i.test(s)).length,
        0,
        `Must NEVER run SELECT COUNT(*) FROM vec_service_embeddings, got:\n${sqls.join('\n')}`
      )
      assert.ok(
        sqls.some(s => s.includes('vec_service_embeddings_rowids')),
        `Expected vec_service_embeddings_rowids count check, got:\n${sqls.join('\n')}`
      )
    } finally {
      mem.close()
    }
  })

  it('caches clean HTTP ?q= responses in services-search-cache (coalescing default vs explicit limit/offset, isolating CAFÉ/café, bypassing >256, degraded, and TTL=0)', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const { resetServicesSearchCache } = await import('../src/queries/services-search-cache.js')
    const { resetQueryEmbeddingCache } = await import('../src/services/embeddings.js')
    const { flushQueryLog } = await import('../src/db.js')

    resetServicesSearchCache()
    servicesMod.resetVecKnnCache()
    servicesMod.resetVecCircuitState()
    resetQueryEmbeddingCache()

    const ids = ['sc-cafe-upper', 'sc-cafe-lower']
    seedCatalogRows(db, [
      { id: 'sc-cafe-upper', name: 'CAF\u00c9 SearchCacheAPI', url: 'https://sc-upper.example/api', protocol: 'x402' },
      { id: 'sc-cafe-lower', name: 'caf\u00e9 SearchCacheAPI', url: 'https://sc-lower.example/api', protocol: 'x402' },
    ])
    const vec = new Float32Array(1536)
    vec[0] = 1
    syncVecEmbedding('sc-cafe-upper', Buffer.from(vec.buffer), db)
    syncVecEmbedding('sc-cafe-lower', Buffer.from(vec.buffer), db)

    try {
      process.env.SERVICES_SEARCH_CACHE_TTL_MS = '30000'
      process.env.VEC_KNN_CACHE_TTL_MS = '0'

      let openAiCalls = 0
      globalThis.fetch = async (url, opts) => {
        if (typeof url === 'string' && url.includes('openai.com')) {
          openAiCalls++
          return {
            ok: true,
            status: 200,
            json: async () => ({ data: [{ embedding: Array.from(vec) }] }),
          }
        }
        return originalFetch(url, opts)
      }

      flushQueryLog()
      const logsBefore = db.prepare('SELECT COUNT(*) AS c FROM query_log').get().c

      // 1. Default ?q=café and explicit ?q=café&limit=50&offset=0 coalesce on HTTP search cache
      const r1 = await originalFetch(`${API}/api/v1/services?q=${encodeURIComponent('caf\u00e9')}`)
      assert.equal(r1.status, 200)
      const b1 = await r1.json()
      assert.equal(openAiCalls, 1)

      resetQueryEmbeddingCache()
      const r2 = await originalFetch(`${API}/api/v1/services?q=${encodeURIComponent('caf\u00e9')}&limit=50&offset=0`)
      assert.equal(r2.status, 200)
      const b2 = await r2.json()
      assert.equal(openAiCalls, 1, 'Explicit limit=50&offset=0 must hit HTTP search cache populated by defaults')
      assert.deepEqual(b2.services.map(s => s.id), b1.services.map(s => s.id))
      assert.equal(r2.headers.get('x-402index-semantic-cap'), r1.headers.get('x-402index-semantic-cap'))

      // Cache hit must still log via buffered logQuery()
      flushQueryLog()
      const logsAfterHit = db.prepare('SELECT COUNT(*) AS c FROM query_log').get().c
      assert.equal(logsAfterHit - logsBefore, 2, 'HTTP search cache hit must still call logQuery()')

      // 2. Non-ASCII CAFÉ vs café must be isolated in HTTP search cache (SQLite LIKE is accent/case sensitive on É vs é)
      resetQueryEmbeddingCache()
      const rUpper = await originalFetch(`${API}/api/v1/services?q=${encodeURIComponent('CAF\u00c9')}`)
      assert.equal(rUpper.status, 200)
      assert.equal(openAiCalls, 2, 'CAFÉ must not hit the café HTTP cache entry')

      // 3. Query longer than 256 chars bypasses HTTP search cache
      resetQueryEmbeddingCache()
      const longQ = 'z'.repeat(257)
      await originalFetch(`${API}/api/v1/services?q=${longQ}`)
      resetQueryEmbeddingCache()
      await originalFetch(`${API}/api/v1/services?q=${longQ}`)
      assert.equal(openAiCalls, 4, 'Queries > 256 chars must bypass HTTP search cache')

      // 4. Degraded responses must NOT be cached
      resetQueryEmbeddingCache()
      globalThis.fetch = async (url, opts) => {
        if (typeof url === 'string' && url.includes('openai.com')) {
          openAiCalls++
          return { ok: false, status: 500, json: async () => ({ error: { message: 'boom' } }) }
        }
        return originalFetch(url, opts)
      }
      const rDeg1 = await originalFetch(`${API}/api/v1/services?q=degraded-cache-probe`)
      assert.equal(rDeg1.headers.get('x-402index-search-degraded'), 'embed-error')
      const rDeg2 = await originalFetch(`${API}/api/v1/services?q=degraded-cache-probe`)
      assert.equal(rDeg2.headers.get('x-402index-search-degraded'), 'embed-error')
      assert.equal(openAiCalls, 6, 'Degraded responses must not be cached')

      // 5. SERVICES_SEARCH_CACHE_TTL_MS=0 disables cache dynamically
      globalThis.fetch = async (url, opts) => {
        if (typeof url === 'string' && url.includes('openai.com')) {
          openAiCalls++
          return {
            ok: true,
            status: 200,
            json: async () => ({ data: [{ embedding: Array.from(vec) }] }),
          }
        }
        return originalFetch(url, opts)
      }
      process.env.SERVICES_SEARCH_CACHE_TTL_MS = '0'
      resetQueryEmbeddingCache()
      await originalFetch(`${API}/api/v1/services?q=${encodeURIComponent('caf\u00e9')}`)
      assert.equal(openAiCalls, 7, 'SERVICES_SEARCH_CACHE_TTL_MS=0 must bypass HTTP search cache')
    } finally {
      resetServicesSearchCache()
      for (const id of ids) {
        try { db.prepare('DELETE FROM vec_service_embeddings WHERE service_id = ?').run(id) } catch {}
        try { db.prepare('DELETE FROM services WHERE id = ?').run(id) } catch {}
      }
    }
  })
})
