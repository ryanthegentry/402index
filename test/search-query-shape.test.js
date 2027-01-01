import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import Database from 'better-sqlite3'
import { createTestDb, withQuarantineSchema } from './helpers/test-db.js'
import * as dbMod from '../src/db.js'
import * as servicesMod from '../src/queries/services.js'
import {
  resetQueryEmbeddingCache,
  resetCircuit,
} from '../src/services/embeddings.js'

const require = createRequire(import.meta.url)
const originalFetch = globalThis.fetch

function makeUnitVec(seed = 1) {
  const v = new Float32Array(1536)
  for (let i = 0; i < 1536; i++) v[i] = Math.sin(seed * (i + 1)) * 0.1
  let mag = 0
  for (let i = 0; i < 1536; i++) mag += v[i] * v[i]
  mag = Math.sqrt(mag)
  for (let i = 0; i < 1536; i++) v[i] /= mag
  return v
}

function makeEmbeddingResponse(vec = makeUnitVec(1.0)) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      data: [{ embedding: Array.from(vec) }],
      model: 'text-embedding-3-small',
      usage: { prompt_tokens: 10, total_tokens: 10 },
    }),
  }
}

function createSearchShapeDb() {
  const mem = createTestDb()
  dbMod.ensureGraphTablesSchema(mem)
  if (dbMod.SQLITE_VEC_AVAILABLE) {
    require('sqlite-vec').load(mem)
    dbMod.ensureVecIndex(mem)
  }
  return mem
}

describe('classifyQueryShape (#569)', () => {
  it('classifies UUIDs, full URLs, bare hostnames, and falls back to text for developer/prose/file queries', () => {
    assert.equal(typeof servicesMod.classifyQueryShape, 'function', 'classifyQueryShape must be exported')
    const { classifyQueryShape } = servicesMod

    // Non-strings
    assert.deepEqual(classifyQueryShape(null), { kind: 'text', trimmed: '' })
    assert.deepEqual(classifyQueryShape(undefined), { kind: 'text', trimmed: '' })
    assert.deepEqual(classifyQueryShape(12345), { kind: 'text', trimmed: '' })
    assert.deepEqual(classifyQueryShape({}), { kind: 'text', trimmed: '' })

    // Empty, wildcard, whitespace-only
    assert.deepEqual(classifyQueryShape(''), { kind: 'text', trimmed: '' })
    assert.deepEqual(classifyQueryShape('   '), { kind: 'text', trimmed: '' })
    assert.deepEqual(classifyQueryShape('*'), { kind: 'text', trimmed: '*' })
    assert.deepEqual(classifyQueryShape('  *  '), { kind: 'text', trimmed: '*' })

    // UUIDs (mixed case + surrounding whitespace)
    assert.deepEqual(
      classifyQueryShape('  550E8400-E29B-41D4-A716-446655440000  '),
      {
        kind: 'uuid',
        trimmed: '550E8400-E29B-41D4-A716-446655440000',
        uuid: '550e8400-e29b-41d4-a716-446655440000',
      }
    )
    assert.deepEqual(
      classifyQueryShape('12345678-1234-1234-1234-123456789abc'),
      {
        kind: 'uuid',
        trimmed: '12345678-1234-1234-1234-123456789abc',
        uuid: '12345678-1234-1234-1234-123456789abc',
      }
    )

    // Full URLs (http:// and https://)
    assert.deepEqual(
      classifyQueryShape('  https://X402.Ochinimus.APP/v1/chat?foo=bar  '),
      {
        kind: 'url',
        trimmed: 'https://X402.Ochinimus.APP/v1/chat?foo=bar',
        hostname: 'x402.ochinimus.app',
      }
    )
    assert.deepEqual(
      classifyQueryShape('HTTP://redbtco.com/api'),
      {
        kind: 'url',
        trimmed: 'HTTP://redbtco.com/api',
        hostname: 'redbtco.com',
      }
    )

    // Bare hostnames
    for (const [input, hostname] of [
      ['redbtco.com', 'redbtco.com'],
      ['  RedBTCO.com  ', 'redbtco.com'],
      ['x402.ochinimus.app', 'x402.ochinimus.app'],
      ['councilof.ai', 'councilof.ai'],
      ['relay402.georgespring.workers.dev', 'relay402.georgespring.workers.dev'],
      ['a.io', 'a.io'],
    ]) {
      assert.deepEqual(
        classifyQueryShape(input),
        { kind: 'hostname', trimmed: input.normalize('NFC').trim(), hostname },
        `expected hostname for ${JSON.stringify(input)}`
      )
    }

    // Developer/file/config/doc/media/archive/ML/version/prose/multi-token/invalid queries stay 'text'
    const textInputs = [
      'node.js',
      'next.js',
      'config.toml',
      'schema.graphql',
      'model.gguf',
      'weights.onnx',
      'data.parquet',
      'contract.sol',
      'module.wasm',
      'main.tf',
      'index.tsx',
      'app.py',
      'server.go',
      'lib.rs',
      'readme.md',
      'package.json',
      'compose.yaml',
      'config.yml',
      'report.pdf',
      'logo.png',
      'archive.zip',
      'audio.wav',
      'main.c',
      'header.h',
      'v1.0',
      'v2.0',
      '2.0',
      'v2.0 api',
      'weather forecast',
      'https://example.com/a b',
      'redbtco.com api',
      '.bad.com',
      'bad-.com',
      '-bad.com',
      'bad..com',
      'bad.com.',
      'bad.com:8080',
      'bad.com/path',
      'localhost',
      'https://[invalid',
      `${'a'.repeat(64)}.com`,
      `${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.${'e'.repeat(15)}.com`,
    ]
    for (const input of textInputs) {
      const res = classifyQueryShape(input)
      assert.equal(res.kind, 'text', `expected 'text' for ${JSON.stringify(input)}, got ${JSON.stringify(res)}`)
      assert.equal(res.trimmed, input.normalize('NFC').trim())
    }
  })

  it('rejects _qFastPath as an unsupported public query parameter', () => {
    assert.ok(!servicesMod.SUPPORTED_SERVICE_QUERY_PARAMS.has('_qFastPath'))
    assert.deepEqual(
      servicesMod.findUnsupportedServiceQueryParams({ q: 'weather', _qFastPath: 'uuid_id' }),
      ['_qFastPath']
    )
    assert.deepEqual(
      servicesMod.pickPublicServiceFilters({ q: 'weather', _qFastPath: 'url_hostname' }),
      { q: 'weather' }
    )
  })
})

describe('queryServicesHybrid bypass for hostname, URL, and UUID (#569)', () => {
  let savedApiKey

  beforeEach(() => {
    savedApiKey = process.env.OPENAI_API_KEY
    globalThis.fetch = originalFetch
    resetQueryEmbeddingCache()
    if (process.env.NODE_ENV === 'test') resetCircuit()
    servicesMod.resetVecKnnCache()
    servicesMod.resetVecCircuitState()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    if (savedApiKey === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = savedApiKey
    resetQueryEmbeddingCache()
    servicesMod.resetVecKnnCache()
    servicesMod.resetVecCircuitState()
  })

  it('makes 0 OpenAI calls and 0 vec_service_embeddings queries for hostname, URL, and UUID (API key set and unset), while text/dev queries still use OpenAI + vec0', async (t) => {
    if (!dbMod.SQLITE_VEC_AVAILABLE) return t.skip('sqlite-vec unavailable')

    const mem = createSearchShapeDb()
    try {
      const uuidTarget = '550e8400-e29b-41d4-a716-446655440001'
      const ins = mem.prepare(`
        INSERT INTO services (id, name, description, url, protocol, category, source, health_status, status, provider_deleted, hostname)
        VALUES (?, ?, ?, ?, 'x402', 'ai', 'bazaar', 'healthy', 'active', 0, ?)
      `)
      ins.run(uuidTarget, 'Ochinimus Chat', 'Agent chat API', 'https://x402.ochinimus.app/v1/chat', 'x402.ochinimus.app')
      ins.run('svc-tavily', 'Tavily Search', 'Web search API', 'https://x402.tavily.com/search', 'x402.tavily.com')
      ins.run('svc-weather-sem', 'Atmos Engine', 'Atmospheric barometric observations', 'https://atmos.example/v1', 'atmos.example')
      ins.run('svc-dev-sem', 'Runtime Toolbox', 'JavaScript runtime hosting and bundles', 'https://rt.example/v1', 'rt.example')

      const qVec = makeUnitVec(1.0)
      dbMod.syncVecEmbedding(uuidTarget, Buffer.from(makeUnitVec(1.01).buffer), mem)
      dbMod.syncVecEmbedding('svc-tavily', Buffer.from(makeUnitVec(1.02).buffer), mem)
      dbMod.syncVecEmbedding('svc-weather-sem', Buffer.from(makeUnitVec(1.03).buffer), mem)
      dbMod.syncVecEmbedding('svc-dev-sem', Buffer.from(makeUnitVec(1.04).buffer), mem)

      let openaiCalls = 0
      globalThis.fetch = async (url) => {
        if (String(url).includes('api.openai.com')) {
          openaiCalls++
          return makeEmbeddingResponse(qVec)
        }
        throw new Error(`Unexpected fetch URL: ${url}`)
      }

      const executedSql = []
      const origPrepare = mem.prepare.bind(mem)
      mem.prepare = (sql) => {
        executedSql.push(String(sql))
        return origPrepare(sql)
      }

      const literalQueries = [
        { q: 'redbtco.com', expectedIds: [] },
        { q: '  x402.ochinimus.app  ', expectedIds: [uuidTarget] },
        { q: 'tavily.com', expectedIds: ['svc-tavily'] },
        { q: 'https://x402.ochinimus.app/v1/chat', expectedIds: [uuidTarget] },
        { q: 'https://missing.example.org/v1', expectedIds: [] },
        { q: '  550E8400-E29B-41D4-A716-446655440001  ', expectedIds: [uuidTarget] },
      ]

      for (const apiKeyValue of ['test-openai-key', '']) {
        if (apiKeyValue) process.env.OPENAI_API_KEY = apiKeyValue
        else delete process.env.OPENAI_API_KEY

        for (const { q, expectedIds } of literalQueries) {
          openaiCalls = 0
          executedSql.length = 0
          const res = await servicesMod.queryServicesHybrid(mem, { q, rawLimit: '20' }, servicesMod.API_COLUMNS)
          assert.equal(openaiCalls, 0, `expected 0 OpenAI calls for ${JSON.stringify(q)} (key=${Boolean(apiKeyValue)})`)
          assert.equal(
            executedSql.filter(s => /vec_service_embeddings/i.test(s)).length,
            0,
            `expected 0 vec_service_embeddings SQL calls for ${JSON.stringify(q)}`
          )
          assert.equal(res.degradedReason, null, `expected degradedReason=null for ${JSON.stringify(q)}`)
          assert.equal(res.semantic_cap, false, `expected semantic_cap=false for ${JSON.stringify(q)}`)
          assert.deepEqual(
            res.services.map(s => s.id),
            expectedIds,
            `unexpected results for ${JSON.stringify(q)}`
          )
        }
      }

      // Developer & prose queries MUST still route through OpenAI + vec0 when OPENAI_API_KEY is set
      process.env.OPENAI_API_KEY = 'test-openai-key'
      for (const q of ['node.js', 'next.js', 'config.toml', 'v2.0 api', 'weather forecast', 'https://example.com/a b']) {
        resetQueryEmbeddingCache()
        servicesMod.resetVecKnnCache()
        openaiCalls = 0
        executedSql.length = 0
        const res = await servicesMod.queryServicesHybrid(mem, { q, rawLimit: '20' }, servicesMod.API_COLUMNS)
        assert.equal(openaiCalls, 1, `expected 1 OpenAI call for text query ${JSON.stringify(q)}`)
        assert.ok(
          executedSql.some(s => /FROM vec_service_embeddings WHERE embedding MATCH/i.test(s)),
          `expected vec0 KNN query for text query ${JSON.stringify(q)}`
        )
        assert.equal(res.degradedReason, null)
        assert.ok(res.services.length > 0, `expected semantic matches for ${JSON.stringify(q)}`)
      }
    } finally {
      mem.close()
    }
  })
})

describe('Indexed SQL fast paths, EXPLAIN QUERY PLAN, fallbacks, and filter integrity (#569)', () => {
  it('uses PK lookup for UUID (with LIKE fallback when total === 0 without redundant SELECT), idx_services_hostname for Full URL, and preserves LIKE for bare hostnames + filters', () => {
    const mem = createSearchShapeDb()
    try {
      const uuidPk = '11111111-2222-3333-4444-555555555555'
      const uuidEmbedded = '99999999-8888-7777-6666-555555555555'
      const uuidPending = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
      const uuidQuarantined = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff'

      const ins = mem.prepare(`
        INSERT INTO services (id, name, description, url, protocol, category, source, health_status, price_usd, status, provider_deleted, is_template, hostname)
        VALUES (@id, @name, @description, @url, @protocol, @category, @source, @health_status, @price_usd, @status, @provider_deleted, @is_template, @hostname)
      `)

      ins.run({
        id: uuidPk,
        name: 'Primary UUID Service',
        description: 'Exact PK target',
        url: 'https://uuid-host.example/v1/item',
        protocol: 'L402',
        category: 'ai/inference',
        source: 'curated',
        health_status: 'healthy',
        price_usd: 0.02,
        status: 'active',
        provider_deleted: 0,
        is_template: 0,
        hostname: 'uuid-host.example',
      })
      ins.run({
        id: 'svc-embedded-uuid',
        name: 'Embedded UUID Mention',
        description: `Refers to ${uuidEmbedded} in description`,
        url: 'https://mentions.example/api',
        protocol: 'x402',
        category: 'data',
        source: 'bazaar',
        health_status: 'healthy',
        price_usd: 0.05,
        status: 'active',
        provider_deleted: 0,
        is_template: 0,
        hostname: 'mentions.example',
      })
      ins.run({
        id: uuidPending,
        name: 'Pending UUID Service',
        description: 'Should be hidden by LISTED',
        url: 'https://pending-host.example/api',
        protocol: 'x402',
        category: 'ai',
        source: 'self-registered',
        health_status: 'healthy',
        price_usd: 0.01,
        status: 'pending',
        provider_deleted: 0,
        is_template: 0,
        hostname: 'pending-host.example',
      })
      ins.run({
        id: uuidQuarantined,
        name: 'Quarantined UUID Service',
        description: 'Should be hidden unless quarantined=true',
        url: 'https://quarantined.example/v1',
        protocol: 'x402',
        category: 'ai',
        source: 'bazaar',
        health_status: 'down',
        price_usd: 0.01,
        status: 'active',
        provider_deleted: 0,
        is_template: 0,
        hostname: 'quarantined.example',
      })
      mem.prepare(
        "INSERT INTO quarantined_hosts (hostname, state, fail_streak, pass_streak) VALUES ('quarantined.example', 'quarantined', 5, 0)"
      ).run()

      ins.run({
        id: 'svc-url-target',
        name: 'URL Fast Path Target',
        description: 'Exact URL lookup',
        url: 'https://api.urlhost.example/v2/run',
        protocol: 'x402',
        category: 'tools',
        source: 'bazaar',
        health_status: 'healthy',
        price_usd: 0.03,
        status: 'active',
        provider_deleted: 0,
        is_template: 0,
        hostname: 'api.urlhost.example',
      })
      ins.run({
        id: 'svc-url-template',
        name: 'URL Template Sibling',
        description: 'Template on same host',
        url: 'https://api.urlhost.example/v2/run-tpl',
        protocol: 'x402',
        category: 'tools',
        source: 'bazaar',
        health_status: 'healthy',
        price_usd: 0.01,
        status: 'active',
        provider_deleted: 0,
        is_template: 1,
        hostname: 'api.urlhost.example',
      })
      ins.run({
        id: 'svc-sub-tavily',
        name: 'Tavily API',
        description: 'Subdomain hosted service',
        url: 'https://x402.tavily.com/extract',
        protocol: 'x402',
        category: 'search',
        source: 'curated',
        health_status: 'healthy',
        price_usd: 0.01,
        status: 'active',
        provider_deleted: 0,
        is_template: 0,
        hostname: 'x402.tavily.com',
      })
      ins.run({
        id: 'svc-null-host',
        name: 'Legacy Null Hostname',
        description: 'Mentions legacyhost.example in description',
        url: 'https://legacyhost.example/v1',
        protocol: 'L402',
        category: 'search',
        source: 'satring',
        health_status: 'healthy',
        price_usd: 0.01,
        status: 'active',
        provider_deleted: 0,
        is_template: 0,
        hostname: null,
      })

      // 1. EXPLAIN QUERY PLAN (without synthetic ANALYZE) — UUID fast path uses PK index
      const uuidBuilt = servicesMod.buildServiceQuery({
        q: `  ${uuidPk.toUpperCase()}  `,
        _qFastPath: 'uuid_id',
        _hasGraphScores: true,
      })
      assert.ok(uuidBuilt.where.includes('services.id = @qId'), `expected services.id = @qId, got: ${uuidBuilt.where}`)
      assert.ok(!/LOWER\s*\(\s*services\.id/i.test(uuidBuilt.where), 'must not wrap services.id in LOWER()')
      assert.equal(uuidBuilt.params.qId, uuidPk)

      const uuidPlan = mem.prepare(
        `EXPLAIN QUERY PLAN SELECT COUNT(*) as c FROM services ${uuidBuilt.where}`
      ).all(uuidBuilt.params).map(r => r.detail)
      assert.ok(
        uuidPlan.some(d => d.includes('sqlite_autoindex_services_1')),
        `Expected UUID fast path to use sqlite_autoindex_services_1, got:\n${uuidPlan.join('\n')}`
      )
      assert.ok(
        !uuidPlan.some(d => /^SCAN services\b/.test(d)),
        `Expected no full SCAN services for UUID fast path, got:\n${uuidPlan.join('\n')}`
      )

      // 2. EXPLAIN QUERY PLAN (without synthetic ANALYZE) — Full URL fast path uses idx_services_hostname
      const urlBuilt = servicesMod.buildServiceQuery({
        q: '  https://API.URLHOST.EXAMPLE/v2/run  ',
        _qFastPath: 'url_hostname',
        _hasGraphScores: true,
      })
      assert.ok(
        urlBuilt.where.includes("(services.hostname = @qHostname AND url LIKE @q ESCAPE '\\')"),
        `expected hostname+url LIKE predicate, got: ${urlBuilt.where}`
      )
      assert.equal(urlBuilt.params.qHostname, 'api.urlhost.example')
      assert.equal(urlBuilt.params.q, '%https://API.URLHOST.EXAMPLE/v2/run%')

      const urlPlan = mem.prepare(
        `EXPLAIN QUERY PLAN SELECT id FROM services ${urlBuilt.where}`
      ).all(urlBuilt.params).map(r => r.detail)
      assert.ok(
        urlPlan.some(d => d.includes('idx_services_hostname')),
        `Expected Full URL fast path to use idx_services_hostname, got:\n${urlPlan.join('\n')}`
      )
      assert.ok(
        !urlPlan.some(d => /^SCAN services\b/.test(d)),
        `Expected no full SCAN services for Full URL fast path, got:\n${urlPlan.join('\n')}`
      )

      // 3. UUID exact hit + offset pagination (total > 0 does not fall back to LIKE)
      const uuidHit = servicesMod.queryServices(mem, { q: `  ${uuidPk.toUpperCase()}  ` }, servicesMod.API_COLUMNS)
      assert.equal(uuidHit.total, 1)
      assert.deepEqual(uuidHit.services.map(s => s.id), [uuidPk])

      const uuidOffsetMiss = servicesMod.queryServices(mem, { q: uuidPk, rawOffset: '5' }, servicesMod.API_COLUMNS)
      assert.equal(uuidOffsetMiss.total, 1)
      assert.deepEqual(uuidOffsetMiss.services, [])

      // 4. UUID fallback when PK has total === 0: MUST skip fast-path SELECT and fall back to LIKE
      const sqlLog = []
      const origPrepare = mem.prepare.bind(mem)
      mem.prepare = (sql) => {
        sqlLog.push(String(sql))
        return origPrepare(sql)
      }
      const uuidFallback = servicesMod.queryServices(mem, { q: uuidEmbedded }, servicesMod.API_COLUMNS)
      mem.prepare = origPrepare

      assert.equal(uuidFallback.total, 1)
      assert.deepEqual(uuidFallback.services.map(s => s.id), ['svc-embedded-uuid'])
      const fastPathSelects = sqlLog.filter(s => /SELECT\s+id,/i.test(s) && s.includes('services.id = @qId'))
      assert.equal(fastPathSelects.length, 0, 'UUID offset fallback must skip fast-path SELECT when COUNT(*) === 0')

      // 5. UUID cursor mode: hit + fallback
      const uuidCursorHit = servicesMod.queryServices(mem, { q: uuidPk, cursor: '' }, servicesMod.API_COLUMNS)
      assert.deepEqual(uuidCursorHit.services.map(s => s.id), [uuidPk])
      const uuidCursorFallback = servicesMod.queryServices(mem, { q: uuidEmbedded, cursor: '' }, servicesMod.API_COLUMNS)
      assert.deepEqual(uuidCursorFallback.services.map(s => s.id), ['svc-embedded-uuid'])

      // 6. Filter & visibility enforcement across UUID, URL, and bare hostname
      assert.equal(servicesMod.queryServices(mem, { q: uuidPending }, servicesMod.API_COLUMNS).total, 0)
      assert.equal(servicesMod.queryServices(mem, { q: uuidQuarantined }, servicesMod.API_COLUMNS).total, 0)
      assert.equal(servicesMod.queryServices(mem, { q: uuidQuarantined, quarantined: 'true' }, servicesMod.API_COLUMNS).total, 1)
      assert.equal(servicesMod.queryServices(mem, { q: uuidPk, protocol: 'x402' }, servicesMod.API_COLUMNS).total, 0)
      assert.equal(servicesMod.queryServices(mem, { q: uuidPk, protocol: 'L402', category: 'ai', health: 'healthy', max_price_usd: '0.05' }, servicesMod.API_COLUMNS).total, 1)
      assert.equal(servicesMod.queryServices(mem, { q: uuidPk, max_price_usd: '0.01' }, servicesMod.API_COLUMNS).total, 0)

      const urlAll = servicesMod.queryServices(mem, { q: 'https://api.urlhost.example/v2/run' }, servicesMod.API_COLUMNS)
      assert.deepEqual(urlAll.services.map(s => s.id).sort(), ['svc-url-target', 'svc-url-template'])
      const urlNoTpl = servicesMod.queryServices(mem, { q: 'https://api.urlhost.example/v2/run', exclude_templates: 'true' }, servicesMod.API_COLUMNS)
      assert.deepEqual(urlNoTpl.services.map(s => s.id), ['svc-url-target'])
      assert.equal(servicesMod.queryServices(mem, { q: 'https://quarantined.example/v1' }, servicesMod.API_COLUMNS).total, 0)
      assert.equal(servicesMod.queryServices(mem, { q: 'https://quarantined.example/v1', quarantined: 'true' }, servicesMod.API_COLUMNS).total, 1)
      assert.equal(servicesMod.queryServices(mem, { q: 'https://pending-host.example/api' }, servicesMod.API_COLUMNS).total, 0)

      // 7. Bare hostname preserves subdomain & hostname IS NULL matching
      const bareSub = servicesMod.queryServices(mem, { q: 'tavily.com' }, servicesMod.API_COLUMNS)
      assert.deepEqual(bareSub.services.map(s => s.id), ['svc-sub-tavily'])
      const bareNullHost = servicesMod.queryServices(mem, { q: 'legacyhost.example' }, servicesMod.API_COLUMNS)
      assert.deepEqual(bareNullHost.services.map(s => s.id), ['svc-null-host'])
    } finally {
      mem.close()
    }
  })

  it('degrades Full URL queries safely to LIKE on minimal tables lacking a hostname column', () => {
    const minimal = new Database(':memory:')
    try {
      minimal.exec(`
        CREATE TABLE services (
          id TEXT PRIMARY KEY,
          name TEXT,
          description TEXT,
          url TEXT,
          protocol TEXT,
          status TEXT DEFAULT 'active',
          provider_deleted INTEGER DEFAULT 0,
          category TEXT DEFAULT 'tools',
          featured INTEGER DEFAULT 0,
          domain_verified INTEGER DEFAULT 0,
          health_status TEXT DEFAULT 'healthy'
        )
      `)
      // Note: deliberately do NOT add hostname column (override QUARANTINE_ENABLED via quarantined: true)
      minimal.prepare(`
        INSERT INTO services (id, name, description, url, protocol, status, provider_deleted)
        VALUES ('min-1', 'Minimal API', 'No hostname col', 'https://minimal.example/v1', 'x402', 'active', 0)
      `).run()

      const res = servicesMod.queryServices(
        minimal,
        { q: 'https://minimal.example/v1', quarantined: 'true' },
        'id, name, url'
      )
      assert.equal(res.total, 1)
      assert.deepEqual(res.services.map(s => s.id), ['min-1'])
    } finally {
      minimal.close()
    }
  })

  it('GET /api/v1/services returns 200 with no degraded header and 0 OpenAI calls for hostname, URL, and UUID queries', async () => {
    const { startServer, stopServer } = await import('./helpers/server.js')
    const savedApiKey = process.env.OPENAI_API_KEY
    const uuidId = '550e8400-e29b-41d4-a716-446655440569'
    const appDb = dbMod.default
    let openaiCalls = 0

    appDb.prepare(`
      INSERT OR REPLACE INTO services (id, name, description, url, protocol, category, source, health_status, status, provider_deleted, hostname)
      VALUES (?, 'HTTP Shape Target', 'Literal lookup test', 'https://shape-http.example/v1/test', 'x402', 'ai', 'bazaar', 'healthy', 'active', 0, 'shape-http.example')
    `).run(uuidId)

    globalThis.fetch = async (url, opts) => {
      const urlStr = String(url)
      if (urlStr.includes('127.0.0.1')) return originalFetch(url, opts)
      if (urlStr.includes('api.openai.com')) {
        openaiCalls++
        return makeEmbeddingResponse()
      }
      throw new Error(`Unexpected fetch: ${urlStr}`)
    }

    let BASE
    try {
      BASE = await startServer()
      for (const apiKeyValue of ['test-openai-key', '']) {
        if (apiKeyValue) process.env.OPENAI_API_KEY = apiKeyValue
        else delete process.env.OPENAI_API_KEY

        for (const [q, expectedId] of [
          ['shape-http.example', uuidId],
          ['https://shape-http.example/v1/test', uuidId],
          [uuidId.toUpperCase(), uuidId],
          ['missing-domain-569.example', null],
        ]) {
          const res = await fetch(`${BASE}/api/v1/services?q=${encodeURIComponent(q)}`)
          assert.equal(res.status, 200)
          assert.equal(res.headers.get('x-402index-search-degraded'), null, `must not degrade for ${q}`)
          assert.equal(res.headers.get('x-402index-semantic-cap'), 'false')
          const body = await res.json()
          if (expectedId) {
            assert.deepEqual(body.services.map(s => s.id), [expectedId])
          } else {
            assert.deepEqual(body.services, [])
          }
        }
      }
      assert.equal(openaiCalls, 0, 'GET /api/v1/services must make 0 OpenAI calls for literal identifiers')
    } finally {
      globalThis.fetch = originalFetch
      if (savedApiKey === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = savedApiKey
      try { appDb.prepare('DELETE FROM services WHERE id = ?').run(uuidId) } catch {}
      await stopServer()
    }
  })
})
