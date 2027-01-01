import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import {
  buildServiceQuery,
  PAGE_COLUMNS,
  VALID_SOURCE,
  SUPPORTED_SERVICE_QUERY_PARAMS,
  findUnsupportedServiceQueryParams,
  pickPublicServiceFilters,
} from '../src/queries/services.js'
import { withQuarantineSchema } from './helpers/test-db.js'

describe('buildServiceQuery', () => {
  it('returns defaults when called with no options', () => {
    const result = buildServiceQuery()
    assert.ok(result.where.includes("status = 'active' OR status IS NULL"))
    assert.deepEqual(result.params, {})
    assert.equal(result.limit, 50)
    assert.equal(result.offset, 0)
    assert.ok(result.orderBy.includes('featured DESC'))
  })

  it('handles limit=0 correctly (clamps to 1, not default 50)', () => {
    const result = buildServiceQuery({ rawLimit: '0' })
    assert.equal(result.limit, 1)
  })

  it('clamps limit to range [1, 200]', () => {
    assert.equal(buildServiceQuery({ rawLimit: '-5' }).limit, 1)
    assert.equal(buildServiceQuery({ rawLimit: '500' }).limit, 200)
    assert.equal(buildServiceQuery({ rawLimit: '100' }).limit, 100)
  })

  it('defaults limit to 50 for non-numeric input', () => {
    assert.equal(buildServiceQuery({ rawLimit: 'abc' }).limit, 50)
    assert.equal(buildServiceQuery({ rawLimit: '' }).limit, 50)
  })

  it('floors offset to 0', () => {
    assert.equal(buildServiceQuery({ rawOffset: '-10' }).offset, 0)
    assert.equal(buildServiceQuery({ rawOffset: 'abc' }).offset, 0)
    assert.equal(buildServiceQuery({ rawOffset: '5' }).offset, 5)
  })

  it('builds canonicalized protocol filter without COLLATE NOCASE', () => {
    const result = buildServiceQuery({ protocol: 'l402' })
    assert.ok(result.where.includes('protocol = @protocol'))
    assert.ok(!result.where.includes('COLLATE NOCASE'))
    assert.equal(result.params.protocol, 'L402')
  })

  it('builds category filter with prefix match', () => {
    const result = buildServiceQuery({ category: 'crypto' })
    assert.ok(result.where.includes('@category'))
    assert.ok(result.where.includes('@categoryPrefixStart'))
    assert.ok(result.where.includes('@categoryPrefixEnd'))
    assert.equal(result.params.category, 'crypto')
    assert.equal(result.params.categoryPrefixStart, 'crypto/')
    assert.equal(result.params.categoryPrefixEnd, 'crypto0')
  })

  it('builds health filter for valid values', () => {
    for (const v of ['healthy', 'degraded', 'down', 'unknown']) {
      const result = buildServiceQuery({ health: v })
      assert.ok(result.where.includes('health_status = @health'))
      assert.equal(result.params.health, v)
    }
  })

  it('ignores invalid health filter values', () => {
    const result = buildServiceQuery({ health: 'bogus' })
    assert.ok(!result.where.includes('health_status'))
    assert.equal(result.params.health, undefined)
  })

  it('ignores invalid source filter values', () => {
    const result = buildServiceQuery({ source: 'invalid' })
    assert.ok(!result.where.includes('source'))
    assert.equal(result.params.source, undefined)
  })

  it('ignores max_price_usd when NaN', () => {
    const result = buildServiceQuery({ max_price_usd: 'abc' })
    assert.ok(!result.where.includes('price_usd'))
    assert.equal(result.params.max_price_usd, undefined)
  })

  it('parses valid max_price_usd', () => {
    const result = buildServiceQuery({ max_price_usd: '0.01' })
    assert.ok(result.where.includes('price_usd <= @max_price_usd'))
    assert.equal(result.params.max_price_usd, 0.01)
  })

  it('treats q=* as match-all (no text search condition)', () => {
    const result = buildServiceQuery({ q: '*', protocol: 'L402', health: 'healthy' })
    // Wildcard * should NOT add a LIKE condition — it means "give me everything"
    assert.ok(!result.where.includes('LIKE @q'), 'q=* should not add LIKE filter')
    assert.equal(result.params.q, undefined, 'q=* should not set @q param')
    // But protocol and health filters should still be present
    assert.ok(result.where.includes('protocol = @protocol'))
    assert.ok(result.where.includes('health_status = @health'))
  })

  it('builds q filter as LIKE across name, description, and url', () => {
    const result = buildServiceQuery({ q: 'weather' })
    assert.ok(result.where.includes('name LIKE @q'))
    assert.ok(result.where.includes('description LIKE @q'))
    assert.ok(result.where.includes('url LIKE @q'))
    assert.equal(result.params.q, '%weather%')
  })

  it('q filter matches URL patterns (domain search)', () => {
    const result = buildServiceQuery({ q: 'sats4ai.com' })
    assert.ok(result.where.includes('url LIKE @q'), 'WHERE should include url LIKE')
    assert.equal(result.params.q, '%sats4ai.com%')
  })

  it('q filter matches URL path fragments', () => {
    const result = buildServiceQuery({ q: '/api/l402/' })
    assert.ok(result.where.includes('url LIKE @q'), 'WHERE should include url LIKE')
    assert.equal(result.params.q, '%/api/l402/%')
  })

  it('q filter uses OR across all three fields', () => {
    const result = buildServiceQuery({ q: 'lightningenable' })
    // Should be a single OR group matching name, description, and url
    assert.ok(result.where.includes("name LIKE @q ESCAPE '\\' OR description LIKE @q ESCAPE '\\' OR url LIKE @q ESCAPE '\\'"),
      'WHERE should OR across name, description, and url')
  })

  // String-level ESCAPE assertions: fast unit regression checks.
  // The integration tests below (line ~190+) are the authoritative correctness tests.
  it('escapes LIKE metacharacters % and _ in q parameter', () => {
    const r1 = buildServiceQuery({ q: '100%' })
    // % inside the search term must be escaped so it doesn't act as a wildcard
    assert.equal(r1.params.q, '%100\\%%')
    assert.ok(r1.where.includes("ESCAPE '\\'"), 'WHERE should include ESCAPE clause')

    const r2 = buildServiceQuery({ q: 'test_value' })
    assert.equal(r2.params.q, '%test\\_value%')
    assert.ok(r2.where.includes("ESCAPE '\\'"), 'WHERE should include ESCAPE clause')

    const r3 = buildServiceQuery({ q: '%_combo_%' })
    assert.equal(r3.params.q, '%\\%\\_combo\\_\\%%')

    // Backslash itself must be escaped (doubled) so it doesn't act as ESCAPE char
    const r4 = buildServiceQuery({ q: 'path\\file' })
    assert.equal(r4.params.q, '%path\\\\file%')
  })

  it('builds featured filter for "true" and "1"', () => {
    const r1 = buildServiceQuery({ featured: 'true' })
    assert.ok(r1.where.includes('featured = 1'))
    const r2 = buildServiceQuery({ featured: '1' })
    assert.ok(r2.where.includes('featured = 1'))
    const r3 = buildServiceQuery({ featured: 'false' })
    assert.ok(!r3.where.includes('featured'))
  })

  it('uses custom sort column when provided', () => {
    const result = buildServiceQuery({ sort: 'price', order: 'desc' })
    assert.ok(result.orderBy.includes('price_usd DESC'))
  })

  it('falls back to default order for invalid sort', () => {
    const result = buildServiceQuery({ sort: 'bogus' })
    assert.ok(result.orderBy.includes('health_status'))
  })

  it('combines multiple filters with AND', () => {
    const result = buildServiceQuery({ protocol: 'x402', health: 'healthy', source: 'bazaar' })
    assert.ok(result.where.includes('AND'))
    assert.equal(result.params.protocol, 'x402')
    assert.equal(result.params.health, 'healthy')
    assert.equal(result.params.source, 'bazaar')
  })

  it('q query executes against SQLite without syntax error', () => {
    // Integration test: the LIKE ESCAPE clause must be valid SQL
        const db = Database(':memory:')
    db.exec(`CREATE TABLE services (
      id INTEGER PRIMARY KEY, name TEXT, description TEXT, url TEXT,
      protocol TEXT, status TEXT, provider_deleted INTEGER DEFAULT 0,
      price_sats REAL, price_usd REAL, payment_asset TEXT, payment_network TEXT,
      category TEXT, provider TEXT, source TEXT, featured INTEGER DEFAULT 0,
      health_status TEXT, uptime_30d REAL, latency_p50_ms INTEGER,
      last_checked TEXT, registered_at TEXT, http_method TEXT,
      reliability_score REAL, x402_payment_valid INTEGER,
      x402_facilitator_reachable INTEGER, x402_asset_known INTEGER,
      l402_compliant INTEGER, l402_degrade_reason TEXT, l402_format TEXT,
      lnget_compatible INTEGER, domain_verified INTEGER DEFAULT 0
    )`)
    withQuarantineSchema(db)
    db.exec(`INSERT INTO services (name, description, url, protocol, status, health_status)
      VALUES ('PayPerQ Image Generation', 'AI image gen', 'https://ppq.ai/api', 'MPP', 'active', 'healthy')`)
    db.exec(`INSERT INTO services (name, description, url, protocol, status, health_status)
      VALUES ('Other Service', 'unrelated', 'https://other.com', 'L402', 'active', 'healthy')`)

    const { where, params, limit, offset, orderBy } = buildServiceQuery({ q: 'image generation' })
    const rows = db.prepare(
      `SELECT name FROM services ${where} ${orderBy} LIMIT @limit OFFSET @offset`
    ).all({ ...params, limit, offset })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].name, 'PayPerQ Image Generation')
  })

  it('q query with LIKE metacharacters executes without error', () => {
        const db = Database(':memory:')
    db.exec(`CREATE TABLE services (
      id INTEGER PRIMARY KEY, name TEXT, description TEXT, url TEXT,
      protocol TEXT, status TEXT, provider_deleted INTEGER DEFAULT 0,
      price_sats REAL, price_usd REAL, payment_asset TEXT, payment_network TEXT,
      category TEXT, provider TEXT, source TEXT, featured INTEGER DEFAULT 0,
      health_status TEXT, uptime_30d REAL, latency_p50_ms INTEGER,
      last_checked TEXT, registered_at TEXT, http_method TEXT,
      reliability_score REAL, x402_payment_valid INTEGER,
      x402_facilitator_reachable INTEGER, x402_asset_known INTEGER,
      l402_compliant INTEGER, l402_degrade_reason TEXT, l402_format TEXT,
      lnget_compatible INTEGER, domain_verified INTEGER DEFAULT 0
    )`)
    withQuarantineSchema(db)
    db.exec(`INSERT INTO services (name, description, url, protocol, status, health_status)
      VALUES ('100% Uptime API', 'test', 'https://example.com', 'L402', 'active', 'healthy')`)

    const { where, params, limit, offset, orderBy } = buildServiceQuery({ q: '100%' })
    const rows = db.prepare(
      `SELECT name FROM services ${where} ${orderBy} LIMIT @limit OFFSET @offset`
    ).all({ ...params, limit, offset })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].name, '100% Uptime API')
  })

  it('q query with backslash in service name executes correctly', () => {
    const db = Database(':memory:')
    db.exec(`CREATE TABLE services (
      id INTEGER PRIMARY KEY, name TEXT, description TEXT, url TEXT,
      protocol TEXT, status TEXT, provider_deleted INTEGER DEFAULT 0,
      price_sats REAL, price_usd REAL, payment_asset TEXT, payment_network TEXT,
      category TEXT, provider TEXT, source TEXT, featured INTEGER DEFAULT 0,
      health_status TEXT, uptime_30d REAL, latency_p50_ms INTEGER,
      last_checked TEXT, registered_at TEXT, http_method TEXT,
      reliability_score REAL, x402_payment_valid INTEGER,
      x402_facilitator_reachable INTEGER, x402_asset_known INTEGER,
      l402_compliant INTEGER, l402_degrade_reason TEXT, l402_format TEXT,
      lnget_compatible INTEGER, domain_verified INTEGER DEFAULT 0
    )`)
    withQuarantineSchema(db)
    db.exec(`INSERT INTO services (name, description, url, protocol, status, health_status)
      VALUES ('foo\\bar API', 'backslash test', 'https://example.com', 'L402', 'active', 'healthy')`)
    db.exec(`INSERT INTO services (name, description, url, protocol, status, health_status)
      VALUES ('foobar API', 'no backslash', 'https://other.com', 'L402', 'active', 'healthy')`)

    const { where, params, limit, offset, orderBy } = buildServiceQuery({ q: 'foo\\bar' })
    const rows = db.prepare(
      `SELECT name FROM services ${where} ${orderBy} LIMIT @limit OFFSET @offset`
    ).all({ ...params, limit, offset })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].name, 'foo\\bar API')
  })

  // ─── probe_status filter integration (issue #236) ──────────────────────
  // In-memory SQLite test: insert rows with mixed probe_status, execute the
  // generated SQL, and assert only the matching rows are returned.

  it('probe_status filter executes against in-memory SQLite', () => {
    const db = Database(':memory:')
    db.exec(`CREATE TABLE services (
      id INTEGER PRIMARY KEY, name TEXT, description TEXT, url TEXT,
      protocol TEXT, status TEXT, provider_deleted INTEGER DEFAULT 0,
      price_sats REAL, price_usd REAL, payment_asset TEXT, payment_network TEXT,
      category TEXT, provider TEXT, source TEXT, featured INTEGER DEFAULT 0,
      health_status TEXT, uptime_30d REAL, latency_p50_ms INTEGER,
      last_checked TEXT, registered_at TEXT, http_method TEXT,
      reliability_score REAL, x402_payment_valid INTEGER,
      x402_facilitator_reachable INTEGER, x402_asset_known INTEGER,
      l402_compliant INTEGER, l402_degrade_reason TEXT, l402_format TEXT,
      lnget_compatible INTEGER, domain_verified INTEGER DEFAULT 0,
      probe_status TEXT DEFAULT 'probeable'
    )`)
    withQuarantineSchema(db)
    db.exec(`INSERT INTO services (name, url, protocol, status, health_status, probe_status)
      VALUES ('Probeable Svc', 'https://a.com', 'x402', 'active', 'healthy', 'probeable')`)
    db.exec(`INSERT INTO services (name, url, protocol, status, health_status, probe_status)
      VALUES ('Unprobeable Svc', 'https://b.mpp.paywithlocus.com', 'MPP', 'active', 'unknown', 'unprobeable')`)
    db.exec(`INSERT INTO services (name, url, protocol, status, health_status, probe_status)
      VALUES ('Default Svc', 'https://c.com', 'L402', 'active', 'healthy', 'probeable')`)

    // Filter for unprobeable only
    const unp = buildServiceQuery({ probe_status: 'unprobeable' })
    const unpRows = db.prepare(
      `SELECT name FROM services ${unp.where} ${unp.orderBy} LIMIT @limit OFFSET @offset`
    ).all({ ...unp.params, limit: unp.limit, offset: unp.offset })
    assert.equal(unpRows.length, 1)
    assert.equal(unpRows[0].name, 'Unprobeable Svc')

    // Filter for probeable only
    const pro = buildServiceQuery({ probe_status: 'probeable' })
    const proRows = db.prepare(
      `SELECT name FROM services ${pro.where} ${pro.orderBy} LIMIT @limit OFFSET @offset`
    ).all({ ...pro.params, limit: pro.limit, offset: pro.offset })
    assert.equal(proRows.length, 2)
    const proNames = proRows.map(r => r.name).sort()
    assert.deepEqual(proNames, ['Default Svc', 'Probeable Svc'])
  })

  // ─── Sort parameter validation (issue #234) ──────────────────────────
  // These tests document the security-critical invariant that invalid sort
  // values are blocked by the SORT_COLUMNS allowlist and fall back to
  // DEFAULT_ORDER. This is a coverage-only change — the implementation is
  // already correct.

  const DEFAULT_ORDER = `ORDER BY
    featured DESC,
    domain_verified DESC,
    CASE WHEN featured = 1 THEN 0 ELSE CASE WHEN category != 'uncategorized' THEN 0 ELSE 1 END END,
    CASE health_status WHEN 'healthy' THEN 0 WHEN 'degraded' THEN 1 WHEN 'down' THEN 2 WHEN 'unknown' THEN 3 END,
    name`

  it('valid sort=name produces ORDER BY services.name ASC NULLS LAST, services.id ASC without featured DESC', () => {
    const result = buildServiceQuery({ sort: 'name' })
    assert.equal(result.orderBy, 'ORDER BY services.name ASC NULLS LAST, services.id ASC')
    assert.ok(!result.orderBy.includes('featured DESC'), 'explicit sort must not prepend featured DESC')
    assert.notEqual(result.orderBy, DEFAULT_ORDER, 'should not be default order')
  })

  it('valid sort values map to correct SQL columns with per-column default directions and NULLS LAST', () => {
    const cases = {
      name: ['name', 'ASC'],
      price: ['price_usd', 'ASC'],
      latency: ['latency_p50_ms', 'ASC'],
      uptime: ['uptime_30d', 'DESC'],
      reliability: ['reliability_score', 'DESC'],
      registered_at: ['registered_at', 'DESC'],
    }
    for (const [key, [col, defaultDir]] of Object.entries(cases)) {
      const result = buildServiceQuery({ sort: key })
      assert.equal(
        result.orderBy,
        `ORDER BY services.${col} ${defaultDir} NULLS LAST, services.id ASC`,
        `sort=${key} should default to ${col} ${defaultDir} NULLS LAST`
      )
    }
  })

  it('SQL injection in sort falls back to DEFAULT_ORDER', () => {
    const injections = [
      'CASE WHEN 1=1 THEN name ELSE url END',
      'DROP TABLE services',
      "name; DROP TABLE services; --",
      "1 OR 1=1",
      "name' OR '1'='1",
    ]
    for (const payload of injections) {
      const result = buildServiceQuery({ sort: payload })
      assert.equal(result.orderBy, DEFAULT_ORDER,
        `sort="${payload}" must fall back to DEFAULT_ORDER`)
    }
  })

  it('arbitrary invalid sort strings fall back to DEFAULT_ORDER', () => {
    const invalids = ['bogus', '', 'Name', 'PRICE', 'unknown_col', 'id', 'status']
    for (const val of invalids) {
      const result = buildServiceQuery({ sort: val })
      assert.equal(result.orderBy, DEFAULT_ORDER,
        `sort="${val}" must fall back to DEFAULT_ORDER`)
    }
  })

  it('sort=name with order=desc produces DESC NULLS LAST', () => {
    const result = buildServiceQuery({ sort: 'name', order: 'desc' })
    assert.equal(result.orderBy, 'ORDER BY services.name DESC NULLS LAST, services.id ASC')
  })

  it('sort=name with order=asc produces ASC NULLS LAST', () => {
    const result = buildServiceQuery({ sort: 'name', order: 'asc' })
    assert.equal(result.orderBy, 'ORDER BY services.name ASC NULLS LAST, services.id ASC')
  })

  it('invalid order value falls back to the column default direction', () => {
    const invalids = ['invalid', 'DROP', '', 'ascending', "asc'; DROP TABLE --"]
    for (const val of invalids) {
      const nameRes = buildServiceQuery({ sort: 'name', order: val })
      assert.equal(
        nameRes.orderBy,
        'ORDER BY services.name ASC NULLS LAST, services.id ASC',
        `sort=name order="${val}" must fall back to ASC`
      )
      const relRes = buildServiceQuery({ sort: 'reliability', order: val })
      assert.equal(
        relRes.orderBy,
        'ORDER BY services.reliability_score DESC NULLS LAST, services.id ASC',
        `sort=reliability order="${val}" must fall back to DESC`
      )
    }
  })

  it('undefined sort with no options uses DEFAULT_ORDER', () => {
    const result = buildServiceQuery({})
    assert.equal(result.orderBy, DEFAULT_ORDER)
  })

  it('builds payment_asset filter', () => {
    const result = buildServiceQuery({ payment_asset: 'BTC' })
    assert.ok(result.where.includes('payment_asset = @payment_asset'))
    assert.equal(result.params.payment_asset, 'BTC')
  })

  it('PAGE_COLUMNS includes payment_network', () => {
    assert.ok(PAGE_COLUMNS.includes('payment_network'), 'PAGE_COLUMNS should include payment_network')
  })
})

describe('source filtering, loose index scan, and service-params helpers (#336)', () => {
  const ALL_13_SOURCES = [
    'bazaar',
    'curated',
    'discovery',
    'exclusive',
    'l402apps',
    'l402directory',
    'mpp',
    'mppscan',
    'protocol-change',
    'satring',
    'self-registered',
    'sponge',
    'well-known',
  ]

  const EXPECTED_25_PARAMS = [
    'category',
    'cursor',
    'exclude_templates',
    'featured',
    'health',
    'health_status',
    'l402',
    'l402_compliant',
    'l402_format',
    'limit',
    'lnget_compatible',
    'max_price_usd',
    'offset',
    'order',
    'payment_asset',
    'payment_valid',
    'privacy_tier',
    'probe_status',
    'protocol',
    'q',
    'quarantined',
    'search',
    'sort',
    'source',
    'verified',
  ]

  function createSourceTestDb() {
    const db = new Database(':memory:')
    db.exec(`
      CREATE TABLE services (
        id TEXT PRIMARY KEY,
        name TEXT,
        description TEXT,
        url TEXT,
        protocol TEXT,
        status TEXT DEFAULT 'active',
        provider_deleted INTEGER DEFAULT 0,
        price_sats REAL,
        price_usd REAL,
        payment_asset TEXT,
        payment_network TEXT,
        category TEXT DEFAULT 'tools',
        provider TEXT,
        source TEXT,
        featured INTEGER DEFAULT 0,
        health_status TEXT DEFAULT 'healthy',
        uptime_30d REAL,
        latency_p50_ms INTEGER,
        last_checked TEXT,
        registered_at TEXT,
        http_method TEXT,
        reliability_score REAL,
        x402_payment_valid INTEGER,
        x402_facilitator_reachable INTEGER,
        x402_asset_known INTEGER,
        l402_compliant INTEGER,
        l402_degrade_reason TEXT,
        l402_format TEXT,
        lnget_compatible INTEGER,
        domain_verified INTEGER DEFAULT 0,
        is_template INTEGER DEFAULT 0,
        is_demo INTEGER DEFAULT 0,
        probe_status TEXT DEFAULT 'probeable'
      );
      CREATE INDEX idx_services_source ON services(source);
      CREATE TABLE graph_endpoint_scores (
        service_id TEXT PRIMARY KEY,
        authority_score REAL DEFAULT 0,
        is_template_cluster INTEGER DEFAULT 0
      );
    `)
    withQuarantineSchema(db)
    return db
  }

  it('VALID_SOURCE contains all 13 active sources and filters each on real :memory: SQLite', () => {
    assert.deepEqual([...VALID_SOURCE].sort(), ALL_13_SOURCES)

    const db = createSourceTestDb()
    try {
      const ins = db.prepare(`
        INSERT INTO services (id, name, url, protocol, source, status, health_status)
        VALUES (@id, @name, @url, 'x402', @source, 'active', 'healthy')
      `)
      for (const src of ALL_13_SOURCES) {
        ins.run({ id: `svc-${src}`, name: `Service ${src}`, url: `https://${src}.example/api`, source: src })
      }

      for (const src of ALL_13_SOURCES) {
        const q = buildServiceQuery({ source: src })
        assert.ok(q.where.includes('source = @source'), `expected source predicate for ${src}`)
        assert.equal(q.params.source, src)
        const rows = db.prepare(`SELECT id FROM services ${q.join} ${q.where} ${q.orderBy}`).all(q.params)
        assert.deepEqual(rows.map(r => r.id), [`svc-${src}`], `source=${src} should match only svc-${src}`)
      }
    } finally {
      db.close()
    }
  })

  it('matches merged multi-source rows without substring false positives and works with graph LEFT JOIN', () => {
    const db = createSourceTestDb()
    try {
      const ins = db.prepare(`
        INSERT INTO services (id, name, description, url, protocol, source, status, health_status, is_template, is_demo)
        VALUES (@id, @name, @description, @url, @protocol, @source, 'active', 'healthy', @is_template, 0)
      `)
      const fixtures = [
        { id: 's-mpp', name: 'MPP Core Weather', description: 'weather', url: 'https://a.example/1', protocol: 'MPP', source: 'mpp', is_template: 0 },
        { id: 's-mppscan', name: 'MPPScan Weather', description: 'weather', url: 'https://a.example/2', protocol: 'MPP', source: 'mppscan', is_template: 0 },
        { id: 's-mppscan-mpp', name: 'Merged MPP Weather', description: 'weather', url: 'https://a.example/3', protocol: 'MPP', source: 'mppscan,mpp', is_template: 0 },
        { id: 's-bazaar-curated', name: 'Merged Curated API', description: 'weather', url: 'https://a.example/4', protocol: 'x402', source: 'bazaar,curated', is_template: 0 },
        { id: 's-satring-l402apps', name: 'Merged L402 API', description: 'weather', url: 'https://a.example/5', protocol: 'L402', source: 'satring,l402apps', is_template: 0 },
        { id: 's-mpp-cluster-tpl', name: 'Cluster Template MPP Weather', description: 'weather', url: 'https://a.example/6', protocol: 'MPP', source: 'mppscan,mpp', is_template: 0 },
      ]
      for (const f of fixtures) ins.run(f)
      db.prepare('INSERT INTO graph_endpoint_scores (service_id, authority_score, is_template_cluster) VALUES (?, ?, ?)').run('s-mpp-cluster-tpl', 0.1, 1)

      const runSource = (src) => {
        const q = buildServiceQuery({ source: src })
        return db.prepare(`SELECT services.id FROM services ${q.join} ${q.where} ${q.orderBy}`).all(q.params).map(r => r.id).sort()
      }

      assert.deepEqual(runSource('mpp'), ['s-mpp', 's-mpp-cluster-tpl', 's-mppscan-mpp'])
      assert.deepEqual(runSource('mppscan'), ['s-mpp-cluster-tpl', 's-mppscan', 's-mppscan-mpp'])
      assert.deepEqual(runSource('bazaar'), ['s-bazaar-curated'])
      assert.deepEqual(runSource('curated'), ['s-bazaar-curated'])
      assert.deepEqual(runSource('satring'), ['s-satring-l402apps'])
      assert.deepEqual(runSource('l402apps'), ['s-satring-l402apps'])

      // Combined filters + _useGraphJoin: true must execute without column ambiguity
      const combined = buildServiceQuery({
        source: 'mpp',
        protocol: 'MPP',
        q: 'weather',
        exclude_templates: 'true',
        _hasGraphScores: true,
        _useGraphJoin: true,
      })
      const combinedRows = db.prepare(
        `SELECT services.id FROM services ${combined.join} ${combined.where} ${combined.orderBy}`
      ).all(combined.params)
      assert.deepEqual(combinedRows.map(r => r.id).sort(), ['s-mpp', 's-mppscan-mpp'])

      // EXPLAIN QUERY PLAN must use idx_services_source (loose index scan + index search, no full table scan)
      const qPlan = buildServiceQuery({ source: 'mpp' })
      const planRows = db.prepare(
        `EXPLAIN QUERY PLAN SELECT services.id FROM services ${qPlan.join} ${qPlan.where}`
      ).all(qPlan.params)
      const details = planRows.map(r => r.detail)
      assert.ok(
        details.some(d => d.includes('idx_services_source')),
        `Expected EXPLAIN QUERY PLAN to use idx_services_source, got:\n${details.join('\n')}`
      )
      assert.ok(
        !details.some(d => /^SCAN services\b/.test(d) && !d.includes('USING COVERING INDEX')),
        `Expected no full table SCAN services, got:\n${details.join('\n')}`
      )
    } finally {
      db.close()
    }
  })

  it('SUPPORTED_SERVICE_QUERY_PARAMS has exactly the 25 public params and excludes internal options', () => {
    assert.ok(SUPPORTED_SERVICE_QUERY_PARAMS instanceof Set)
    assert.equal(SUPPORTED_SERVICE_QUERY_PARAMS.size, 25)
    assert.deepEqual([...SUPPORTED_SERVICE_QUERY_PARAMS].sort(), EXPECTED_25_PARAMS)
    for (const internal of ['_hasGraphScores', '_useGraphDemotion', '_useGraphJoin', 'rawLimit', 'rawOffset']) {
      assert.ok(!SUPPORTED_SERVICE_QUERY_PARAMS.has(internal), `Internal option ${internal} must not be in SUPPORTED_SERVICE_QUERY_PARAMS`)
    }
  })

  it('findUnsupportedServiceQueryParams rejects empty values, prototype keys, and _-prefixed keys in sorted order', () => {
    assert.deepEqual(findUnsupportedServiceQueryParams(undefined), [])
    assert.deepEqual(findUnsupportedServiceQueryParams(null), [])
    assert.deepEqual(findUnsupportedServiceQueryParams({ protocol: 'L402', l402: 'require', limit: '10' }), [])

    const query = Object.create(null)
    query.protocol = 'L402'
    query.provider = ''
    query.domain = 'example.com'
    query.__proto__ = '1'
    query.constructor = '1'
    query.toString = '1'
    query._useGraphJoin = 'true'
    query._hasGraphScores = 'false'

    assert.deepEqual(findUnsupportedServiceQueryParams(query), [
      '__proto__',
      '_hasGraphScores',
      '_useGraphJoin',
      'constructor',
      'domain',
      'provider',
      'toString',
    ])
  })

  it('pickPublicServiceFilters keeps public filter params and strips limit, offset, l402, unknown, prototype, and _-prefixed keys', () => {
    const query = Object.create(null)
    query.protocol = 'L402'
    query.source = 'curated'
    query.exclude_templates = 'true'
    query.limit = '25'
    query.offset = '10'
    query.l402 = 'require'
    query.provider = 'foo'
    query.__proto__ = '1'
    query.constructor = '1'
    query._useGraphJoin = 'true'
    query._hasGraphScores = 'true'
    query._useGraphDemotion = 'true'

    const picked = pickPublicServiceFilters(query)
    assert.deepEqual(picked, {
      protocol: 'L402',
      source: 'curated',
      exclude_templates: 'true',
    })
  })
})
