import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import db, { flushQueryLog } from '../src/db.js'
import { resetProvider } from '../src/services/l402-provider.js'
import { SUPPORTED_SERVICE_QUERY_PARAMS } from '../src/queries/service-params.js'
import { startServer, stopServer } from './helpers/server.js'

const MOCK_L402_AUTH = `L402 dGVzdA==:${'0'.repeat(64)}`
const EXPECTED_SUPPORTED_PARAMS = [...SUPPORTED_SERVICE_QUERY_PARAMS].sort()

function seedFixtureServices() {
  const ins = db.prepare(`
    INSERT OR REPLACE INTO services (
      id, name, description, url, hostname, protocol, category, source,
      health_status, status, is_template, is_demo, provider_deleted
    ) VALUES (
      @id, @name, @description, @url, @hostname, @protocol, @category, @source,
      @health_status, 'active', @is_template, 0, 0
    )
  `)

  const rows = [
    {
      id: 'val-mpp-only',
      name: 'MPP Weather Standalone',
      description: 'Standalone MPP weather API',
      url: 'https://mpp-only.example/weather',
      hostname: 'mpp-only.example',
      protocol: 'MPP',
      category: 'weather',
      source: 'mpp',
      health_status: 'healthy',
      is_template: 0,
    },
    {
      id: 'val-mppscan-only',
      name: 'MPPScan Only API',
      description: 'Standalone mppscan API',
      url: 'https://mppscan-only.example/api',
      hostname: 'mppscan-only.example',
      protocol: 'MPP',
      category: 'tools',
      source: 'mppscan',
      health_status: 'healthy',
      is_template: 0,
    },
    {
      id: 'val-mppscan-mpp',
      name: 'Merged MPPScan MPP API',
      description: 'Merged mppscan and mpp service',
      url: 'https://merged-mpp.example/api',
      hostname: 'merged-mpp.example',
      protocol: 'MPP',
      category: 'tools',
      source: 'mppscan,mpp',
      health_status: 'healthy',
      is_template: 0,
    },
    {
      id: 'val-curated-only',
      name: 'Curated L402 API',
      description: 'Standalone curated API',
      url: 'https://curated-only.example/api',
      hostname: 'curated-only.example',
      protocol: 'L402',
      category: 'bitcoin',
      source: 'curated',
      health_status: 'healthy',
      is_template: 0,
    },
    {
      id: 'val-bazaar-curated',
      name: 'Merged Bazaar Curated API',
      description: 'Merged bazaar and curated service',
      url: 'https://bazaar-curated.example/api',
      hostname: 'bazaar-curated.example',
      protocol: 'x402',
      category: 'bitcoin',
      source: 'bazaar,curated',
      health_status: 'healthy',
      is_template: 0,
    },
    {
      id: 'val-template-svc',
      name: 'Template Service',
      description: 'Should be excluded when exclude_templates=true',
      url: 'https://template.example/api',
      hostname: 'template.example',
      protocol: 'x402',
      category: 'tools',
      source: 'bazaar',
      health_status: 'healthy',
      is_template: 1,
    },
  ]

  for (const row of rows) ins.run(row)
}

describe('GET /api/v1/services query validation and source filtering (#336)', () => {
  let API
  let originalEnv

  before(async () => {
    originalEnv = { ...process.env }
    seedFixtureServices()
    API = await startServer()
  })

  after(async () => {
    process.env = originalEnv
    resetProvider()
    await stopServer()
  })

  it('returns 400 with sorted unsupported_params and supported_params on unknown param and does not log to query_log', async () => {
    const beforeCount = db.prepare('SELECT COUNT(*) as c FROM query_log').get().c

    const res = await fetch(`${API}/api/v1/services?provider=foo`)
    assert.equal(res.status, 400)
    const body = await res.json()
    assert.deepEqual(Object.keys(body).sort(), ['error', 'supported_params', 'unsupported_params'])
    assert.equal(body.error, 'Unsupported query parameter(s): provider')
    assert.deepEqual(body.unsupported_params, ['provider'])
    assert.deepEqual(body.supported_params, EXPECTED_SUPPORTED_PARAMS)

    const resMulti = await fetch(`${API}/api/v1/services?provider=&domain=bar`)
    assert.equal(resMulti.status, 400)
    const bodyMulti = await resMulti.json()
    assert.equal(bodyMulti.error, 'Unsupported query parameter(s): domain, provider')
    assert.deepEqual(bodyMulti.unsupported_params, ['domain', 'provider'])
    assert.deepEqual(bodyMulti.supported_params, EXPECTED_SUPPORTED_PARAMS)

    const resProto = await fetch(`${API}/api/v1/services?__proto__=1&constructor=1&toString=1&_useGraphJoin=true`)
    assert.equal(resProto.status, 400)
    const bodyProto = await resProto.json()
    assert.deepEqual(bodyProto.unsupported_params, ['__proto__', '_useGraphJoin', 'constructor', 'toString'])
    assert.deepEqual(bodyProto.supported_params, EXPECTED_SUPPORTED_PARAMS)

    const headRes = await fetch(`${API}/api/v1/services?provider=foo`, { method: 'HEAD' })
    assert.equal(headRes.status, 400)

    const afterCount = db.prepare('SELECT COUNT(*) as c FROM query_log').get().c
    assert.equal(afterCount, beforeCount, 'Rejected 400 queries must not write to query_log')
  })

  it('preserves 200 fallback behavior for invalid values of supported parameters', async () => {
    const res = await fetch(`${API}/api/v1/services?health=bogus&source=bogus&sort=bogus&max_price_usd=abc`)
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.ok(Array.isArray(body.services))
    assert.ok(body.total >= 5)
  })

  it('does not burn OpenAI queryRateLimiterMin quota on rejected 400 requests', async () => {
    const prevMin = process.env.QUERY_RATE_LIMIT_PER_MIN
    process.env.QUERY_RATE_LIMIT_PER_MIN = '2'
    try {
      for (let i = 0; i < 5; i++) {
        const badRes = await fetch(`${API}/api/v1/services?q=weather&provider=foo`)
        assert.equal(badRes.status, 400)
      }
      const validRes = await fetch(`${API}/api/v1/services?q=weather`)
      assert.equal(validRes.status, 200, 'Valid query after 5 rejected 400s must still succeed')
    } finally {
      if (prevMin === undefined) delete process.env.QUERY_RATE_LIMIT_PER_MIN
      else process.env.QUERY_RATE_LIMIT_PER_MIN = prevMin
    }
  })

  it('filters ?source=mpp and ?source=curated across standalone and comma-separated merged rows without substring false matches', async () => {
    const mppRes = await fetch(`${API}/api/v1/services?source=mpp`)
    assert.equal(mppRes.status, 200)
    const mppBody = await mppRes.json()
    const mppIds = mppBody.services.map(s => s.id).sort()
    assert.ok(mppIds.includes('val-mpp-only'), 'should include standalone mpp row')
    assert.ok(mppIds.includes('val-mppscan-mpp'), 'should include merged mppscan,mpp row')
    assert.ok(!mppIds.includes('val-mppscan-only'), 'must NOT false-match mppscan when filtering for mpp')

    const curatedRes = await fetch(`${API}/api/v1/services?source=curated`)
    assert.equal(curatedRes.status, 200)
    const curatedBody = await curatedRes.json()
    const curatedIds = curatedBody.services.map(s => s.id).sort()
    assert.ok(curatedIds.includes('val-curated-only'), 'should include standalone curated row')
    assert.ok(curatedIds.includes('val-bazaar-curated'), 'should include merged bazaar,curated row')
  })

  it('allows ?l402=require unauthenticated (429/402, not 400) and strips l402 from query_log.filters when L402-verified', async () => {
    const prevEnabled = process.env.L402_ENABLED
    const prevGateway = process.env.L402_GATEWAY
    const prevNodeEnv = process.env.NODE_ENV
    try {
      delete process.env.L402_ENABLED
      delete process.env.L402_GATEWAY
      resetProvider()

      const res429 = await fetch(`${API}/api/v1/services?l402=require`)
      assert.equal(res429.status, 429, 'Unauthenticated ?l402=require without L402_ENABLED should return 429')

      process.env.L402_ENABLED = 'true'
      process.env.L402_GATEWAY = 'mock'
      delete process.env.NODE_ENV
      resetProvider()

      const res402 = await fetch(`${API}/api/v1/services?l402=require`)
      assert.equal(res402.status, 402, 'Unauthenticated ?l402=require with L402_ENABLED=true should return 402')

      const res200 = await fetch(`${API}/api/v1/services?l402=require&protocol=L402`, {
        headers: { Authorization: MOCK_L402_AUTH },
      })
      assert.equal(res200.status, 200, 'L402-verified ?l402=require should return 200')

      flushQueryLog()
      const lastLog = db.prepare('SELECT filters FROM query_log ORDER BY id DESC LIMIT 1').get()
      assert.ok(lastLog, 'Expected a query_log entry for the 200 request')
      const loggedFilters = JSON.parse(lastLog.filters)
      assert.equal(loggedFilters.l402, undefined, 'l402 must not leak into query_log.filters')
      assert.equal(loggedFilters.protocol, 'L402')
    } finally {
      if (prevEnabled === undefined) delete process.env.L402_ENABLED
      else process.env.L402_ENABLED = prevEnabled
      if (prevGateway === undefined) delete process.env.L402_GATEWAY
      else process.env.L402_GATEWAY = prevGateway
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = prevNodeEnv
      resetProvider()
    }
  })

  it('leaves subroutes /services/:id and /services/:id/fallbacks unaffected by collection validation', async () => {
    const detailOk = await fetch(`${API}/api/v1/services/val-curated-only`)
    assert.equal(detailOk.status, 200)

    const detailMissing = await fetch(`${API}/api/v1/services/nonexistent-id`)
    assert.equal(detailMissing.status, 404)

    const fallbacksOk = await fetch(`${API}/api/v1/services/val-curated-only/fallbacks?limit=5`)
    assert.equal(fallbacksOk.status, 200)
  })

  it('strips internal _-prefixed planner flags on L402-verified GET /api/v1/export.csv', async () => {
    const prevEnabled = process.env.L402_ENABLED
    const prevGateway = process.env.L402_GATEWAY
    const prevNodeEnv = process.env.NODE_ENV
    try {
      process.env.L402_ENABLED = 'true'
      process.env.L402_GATEWAY = 'mock'
      delete process.env.NODE_ENV
      resetProvider()

      const res = await fetch(`${API}/api/v1/export.csv?exclude_templates=true&_useGraphJoin=true`, {
        headers: { Authorization: MOCK_L402_AUTH },
      })
      assert.equal(res.status, 200, 'export.csv with _useGraphJoin=true must return 200, not 500')
      assert.ok((res.headers.get('content-type') || '').includes('text/csv'))
      const csv = await res.text()
      assert.ok(csv.includes('val-curated-only'), 'CSV should include active non-template service')
      assert.ok(!csv.includes('val-template-svc'), 'CSV should exclude template service when exclude_templates=true')
    } finally {
      if (prevEnabled === undefined) delete process.env.L402_ENABLED
      else process.env.L402_ENABLED = prevEnabled
      if (prevGateway === undefined) delete process.env.L402_GATEWAY
      else process.env.L402_GATEWAY = prevGateway
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = prevNodeEnv
      resetProvider()
    }
  })
})
