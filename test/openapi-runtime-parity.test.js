import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import db from '../src/db.js'
import { captureSnapshot } from '../src/services/daily-snapshot.js'
import { resetProvider } from '../src/services/l402-provider.js'
import { apiDocsPage } from '../src/views/api-docs.js'

let startServer, stopServer, API
let brokenGatewayStub, brokenGatewayUrl
let originalEnv

function sortedKeys(obj) {
  return Object.keys(obj).sort()
}

function seedServices() {
  const insert = db.prepare(`
    INSERT INTO services (
      id, name, url, protocol, category, source,
      health_status, status, is_template, is_demo, provider_deleted,
      reliability_score, latency_p50_ms,
      x402_payment_valid, x402_facilitator_reachable, x402_asset_known,
      l402_format, l402_compliant, lnget_compatible, featured, domain_verified
    ) VALUES (
      @id, @name, @url, @protocol, @category, @source,
      @health_status, 'active', 0, 0, 0,
      @reliability_score, @latency_p50_ms,
      @x402_payment_valid, @x402_facilitator_reachable, @x402_asset_known,
      @l402_format, @l402_compliant, @lnget_compatible, @featured, @domain_verified
    )
  `)

  const defaults = {
    x402_facilitator_reachable: null,
    x402_asset_known: null,
    l402_format: null,
    l402_compliant: null,
    lnget_compatible: null,
    featured: 0,
    domain_verified: 0,
  }

  const fixtures = [
    // Category "parity-gap": 3 endpoints, 1 healthy -> triggers gap + protocol_gap (skipped since gap) + failing (2 down)
    { id: 'parity-1', name: 'Gap 1', url: 'https://alpha.example/1', protocol: 'x402', category: 'parity-gap', source: 'bazaar', health_status: 'healthy', reliability_score: 90, latency_p50_ms: 120, x402_payment_valid: 1, x402_facilitator_reachable: 1, x402_asset_known: 1, featured: 1, domain_verified: 1 },
    { id: 'parity-2', name: 'Gap 2', url: 'https://beta.example/2', protocol: 'x402', category: 'parity-gap', source: 'bazaar', health_status: 'down', reliability_score: 20, latency_p50_ms: 400, x402_payment_valid: 1, x402_facilitator_reachable: null, x402_asset_known: 1 },
    { id: 'parity-3', name: 'Gap 3', url: 'https://gamma.example/3', protocol: 'x402', category: 'parity-gap', source: 'bazaar', health_status: 'down', reliability_score: 10, latency_p50_ms: 500, x402_payment_valid: 0, x402_facilitator_reachable: null, x402_asset_known: 0 },
    // Category "parity-proto": 3 healthy x402 endpoints from 2 hosts -> triggers protocol_gap (missing L402)
    { id: 'parity-4', name: 'Proto 1', url: 'https://delta.example/1', protocol: 'x402', category: 'parity-proto', source: 'bazaar', health_status: 'healthy', reliability_score: 95, latency_p50_ms: 110, x402_payment_valid: 1, x402_facilitator_reachable: null, x402_asset_known: 1 },
    { id: 'parity-5', name: 'Proto 2', url: 'https://epsilon.example/2', protocol: 'x402', category: 'parity-proto', source: 'bazaar', health_status: 'healthy', reliability_score: 92, latency_p50_ms: 140, x402_payment_valid: 1, x402_facilitator_reachable: 1, x402_asset_known: 1 },
    { id: 'parity-6', name: 'Proto 3', url: 'https://epsilon.example/3', protocol: 'x402', category: 'parity-proto', source: 'bazaar', health_status: 'healthy', reliability_score: 88, latency_p50_ms: 160, x402_payment_valid: 1, x402_facilitator_reachable: null, x402_asset_known: 1 },
    // Category "parity-single": 3 healthy endpoints all on one host (both L402 & x402) -> triggers single_provider
    { id: 'parity-7', name: 'Single 1', url: 'https://solo.example/1', protocol: 'L402', category: 'parity-single', source: 'satring', health_status: 'healthy', reliability_score: 96, latency_p50_ms: 95, x402_payment_valid: null, l402_format: 'v2_tlv', l402_compliant: 1, lnget_compatible: 1 },
    { id: 'parity-8', name: 'Single 2', url: 'https://solo.example/2', protocol: 'x402', category: 'parity-single', source: 'bazaar', health_status: 'healthy', reliability_score: 94, latency_p50_ms: 105, x402_payment_valid: 1, x402_facilitator_reachable: null, x402_asset_known: 1 },
    { id: 'parity-9', name: 'Single 3', url: 'https://solo.example/3', protocol: 'MPP', category: 'parity-single', source: 'mpp', health_status: 'healthy', reliability_score: 91, latency_p50_ms: 130, x402_payment_valid: null },
    // Legacy JSON-format L402 fixture for ?l402_compliant=false parity
    { id: 'parity-10', name: 'L402 Legacy JSON', url: 'https://legacy-l402.example/1', protocol: 'L402', category: 'parity-l402', source: 'satring', health_status: 'healthy', reliability_score: 85, latency_p50_ms: 150, x402_payment_valid: null, l402_format: 'json', l402_compliant: 0, lnget_compatible: 0 },
  ]

  for (const row of fixtures) insert.run({ ...defaults, ...row })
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

describe('OpenAPI runtime schema parity', () => {
  let spec

  before(async () => {
    originalEnv = { ...process.env }
    seedServices()
    captureSnapshot(db)

    const stub = await startBrokenGatewayStub()
    brokenGatewayStub = stub.srv
    brokenGatewayUrl = stub.url

    const srv = await import('./helpers/server.js')
    startServer = srv.startServer
    stopServer = srv.stopServer
    API = await startServer()

    const specRes = await fetch(`${API}/api/v1/openapi.json`)
    assert.equal(specRes.status, 200)
    spec = await specRes.json()
  })

  after(async () => {
    process.env = originalEnv
    resetProvider()
    await stopServer()
    await new Promise(r => brokenGatewayStub.close(r))
  })

  it('GET /api/v1/opportunities runtime payload matches OpenAPI Opportunity schema', async () => {
    const res = await fetch(`${API}/api/v1/opportunities`)
    assert.equal(res.status, 200)
    const body = await res.json()

    const pathSpec = spec.paths['/api/v1/opportunities'].get
    const envelopeProps = pathSpec.responses['200'].content['application/json'].schema.properties
    assert.deepEqual(sortedKeys(body), sortedKeys(envelopeProps))

    assert.ok(body.opportunities.length >= 4, `Expected >=4 opportunities, got ${body.opportunities.length}`)
    const types = new Set(body.opportunities.map(o => o.type))
    for (const expectedType of ['gap', 'protocol_gap', 'single_provider', 'failing']) {
      assert.ok(types.has(expectedType), `Expected opportunity type "${expectedType}" in ${[...types].join(', ')}`)
    }

    const itemSchema = spec.components.schemas.Opportunity
    const declaredKeys = sortedKeys(itemSchema.properties)
    for (const item of body.opportunities) {
      assert.deepEqual(
        sortedKeys(item),
        declaredKeys,
        `Opportunity (${item.type}) keys drifted from OpenAPI schema`,
      )
      assert.deepEqual(
        sortedKeys(item.protocol_coverage),
        sortedKeys(itemSchema.properties.protocol_coverage.properties),
        'Opportunity.protocol_coverage keys drifted from OpenAPI schema',
      )
    }

    // Query param and 503 warmup response
    const paramNames = (pathSpec.parameters || []).map(p => p.name)
    assert.ok(paramNames.includes('protocol'), '/api/v1/opportunities should document protocol query param')
    assert.ok(pathSpec.responses['503'], '/api/v1/opportunities should document 503 warmup response')
  })

  it('GET /api/v1/stats/snapshots runtime payload matches OpenAPI DailySnapshot schema', async () => {
    const res = await fetch(`${API}/api/v1/stats/snapshots`)
    assert.equal(res.status, 200)
    const body = await res.json()

    const pathSpec = spec.paths['/api/v1/stats/snapshots'].get
    const envelopeProps = pathSpec.responses['200'].content['application/json'].schema.properties
    assert.deepEqual(sortedKeys(body), sortedKeys(envelopeProps))

    assert.ok(body.snapshots.length >= 1, 'Expected at least 1 snapshot row')
    const snapshotSchema = spec.components.schemas.DailySnapshot
    assert.deepEqual(
      sortedKeys(body.snapshots[0]),
      sortedKeys(snapshotSchema.properties),
      'DailySnapshot runtime keys drifted from OpenAPI schema',
    )
  })

  it('GET /api/v1/health runtime payload matches OpenAPI 200 schema', async () => {
    const res = await fetch(`${API}/api/v1/health`)
    assert.equal(res.status, 200)
    const body = await res.json()

    const healthSchema = spec.paths['/api/v1/health'].get.responses['200'].content['application/json'].schema
    assert.deepEqual(
      sortedKeys(body),
      sortedKeys(healthSchema.properties),
      '/api/v1/health top-level keys drifted from OpenAPI schema',
    )

    assert.ok(Object.keys(body.by_protocol).length > 0, 'Expected populated by_protocol breakdown')
    const protoItemProps = healthSchema.properties.by_protocol.additionalProperties.properties
    for (const [proto, stats] of Object.entries(body.by_protocol)) {
      assert.deepEqual(
        sortedKeys(stats),
        sortedKeys(protoItemProps),
        `/api/v1/health by_protocol.${proto} keys drifted from OpenAPI schema`,
      )
    }

    assert.deepEqual(
      sortedKeys(body.bazaar),
      sortedKeys(healthSchema.properties.bazaar.properties),
      '/api/v1/health bazaar keys drifted from OpenAPI schema',
    )

    assert.deepEqual(
      sortedKeys(body.query_embedding_cache),
      sortedKeys(healthSchema.properties.query_embedding_cache.properties),
      '/api/v1/health query_embedding_cache keys drifted from OpenAPI schema',
    )

    assert.ok(body.vec_circuit && typeof body.vec_circuit === 'object', 'Expected /api/v1/health to include vec_circuit object')
    assert.ok(healthSchema.properties.vec_circuit, 'Expected OpenAPI /api/v1/health schema to declare vec_circuit')
    assert.deepEqual(
      sortedKeys(body.vec_circuit),
      sortedKeys(healthSchema.properties.vec_circuit.properties),
      '/api/v1/health vec_circuit keys drifted from OpenAPI schema',
    )

    assert.ok(body.vec_knn_cache && typeof body.vec_knn_cache === 'object', 'Expected /api/v1/health to include vec_knn_cache object')
    assert.ok(healthSchema.properties.vec_knn_cache, 'Expected OpenAPI /api/v1/health schema to declare vec_knn_cache')
    assert.deepEqual(
      sortedKeys(body.vec_knn_cache),
      sortedKeys(healthSchema.properties.vec_knn_cache.properties),
      '/api/v1/health vec_knn_cache keys drifted from OpenAPI schema',
    )

    const degradedEnum = spec.paths['/api/v1/services'].get.responses['200'].headers['X-402index-Search-Degraded'].schema.enum
    assert.ok(degradedEnum.includes('vec-slow-circuit'), 'OpenAPI X-402index-Search-Degraded enum must include vec-slow-circuit')
    assert.ok(degradedEnum.includes('vec-warming'), 'OpenAPI X-402index-Search-Degraded enum must include vec-warming')
    assert.ok(degradedEnum.includes('vec-worker-unavailable'), 'OpenAPI X-402index-Search-Degraded enum must include vec-worker-unavailable')
    assert.ok(apiDocsPage().includes('vec-slow-circuit'), 'api-docs page must document vec-slow-circuit degraded reason')
    assert.ok(apiDocsPage().includes('vec-warming'), 'api-docs page must document vec-warming degraded reason')
    assert.ok(apiDocsPage().includes('vec-worker-unavailable'), 'api-docs page must document vec-worker-unavailable degraded reason')

    assert.ok(body.vec_worker && typeof body.vec_worker === 'object', 'Expected /api/v1/health to include vec_worker object')
    assert.ok(healthSchema.properties.vec_worker, 'Expected OpenAPI /api/v1/health schema to declare vec_worker')
    assert.deepEqual(
      sortedKeys(body.vec_worker),
      sortedKeys(healthSchema.properties.vec_worker.properties),
      '/api/v1/health vec_worker keys drifted from OpenAPI schema',
    )

    assert.ok(body.backup && typeof body.backup === 'object', 'Expected /api/v1/health to include backup object')
    assert.ok(healthSchema.properties.backup, 'Expected OpenAPI /api/v1/health schema to declare backup')
    assert.deepEqual(
      sortedKeys(body.backup),
      sortedKeys(healthSchema.properties.backup.properties),
      '/api/v1/health backup keys drifted from OpenAPI schema',
    )

    assert.ok(body.graph && typeof body.graph === 'object', 'Expected /api/v1/health to include graph object')
    assert.ok(healthSchema.properties.graph, 'Expected OpenAPI /api/v1/health schema to declare graph')
    assert.deepEqual(
      sortedKeys(body.graph),
      sortedKeys(healthSchema.properties.graph.properties),
      '/api/v1/health graph keys drifted from OpenAPI schema',
    )
  })

  it('GET /api/v1/export.csv 503 response matches OpenAPI 503 schema when gateway is unavailable', async () => {
    process.env.L402_ENABLED = 'true'
    process.env.L402_GATEWAY = 'partner'
    process.env.PARTNER_GATEWAY_URL = brokenGatewayUrl
    process.env.PARTNER_GATEWAY_API_KEY = 'test-key'
    resetProvider()

    const res = await fetch(`${API}/api/v1/export.csv`)
    assert.equal(res.status, 503)
    const body = await res.json()

    const resp503 = spec.paths['/api/v1/export.csv'].get.responses['503']
    assert.ok(resp503, '/api/v1/export.csv must document 503 response')
    assert.ok(resp503.headers?.['Retry-After'], '503 response should document Retry-After header')
    const schema503 = resp503.content['application/json'].schema
    assert.deepEqual(
      sortedKeys(body),
      sortedKeys(schema503.properties),
      '/api/v1/export.csv 503 keys drifted from OpenAPI schema',
    )
  })

  it('GET /api/v1/export.csv 402 challenge response matches OpenAPI 402 schema', async () => {
    process.env.L402_ENABLED = 'true'
    process.env.L402_GATEWAY = 'mock'
    delete process.env.NODE_ENV
    resetProvider()

    const res = await fetch(`${API}/api/v1/export.csv`)
    assert.equal(res.status, 402)
    const body = await res.json()

    const schema402 = spec.paths['/api/v1/export.csv'].get.responses['402'].content['application/json'].schema
    assert.deepEqual(
      sortedKeys(body),
      sortedKeys(schema402.properties),
      '/api/v1/export.csv 402 keys drifted from OpenAPI schema',
    )
  })

  it('api-docs page documents 503 on /api/v1/export.csv and omits stale ?l402=require guidance', () => {
    const html = apiDocsPage()
    const exportIdx = html.indexOf('/api/v1/export.csv')
    assert.ok(exportIdx !== -1, 'export.csv section missing from api-docs')
    const endIdx = html.indexOf('<h2>Distribution</h2>', exportIdx)
    assert.ok(endIdx !== -1, 'expected Distribution heading after export.csv section')
    const section = html.slice(exportIdx, endIdx)
    assert.ok(section.includes('<code>503</code>'), 'api-docs export.csv section should document 503')
    assert.ok(section.includes('l402_gateway_unavailable'), 'api-docs export.csv section should mention l402_gateway_unavailable')
    assert.ok(!section.includes('?l402=require'), 'api-docs export.csv section must not point to ?l402=require')
  })

  it('GET /api/v2/discover runtime payload matches OpenAPI DiscoveryCandidate schema', async () => {
    const res = await fetch(`${API}/api/v2/discover?limit=5`)
    assert.equal(res.status, 200)
    const body = await res.json()

    const pathSpec = spec.paths['/api/v2/discover']?.get
    assert.ok(pathSpec, 'OpenAPI spec must document /api/v2/discover')
    const envelopeProps = pathSpec.responses['200'].content['application/json'].schema.properties
    assert.deepEqual(sortedKeys(body), sortedKeys(envelopeProps))

    assert.ok(body.candidates.length >= 1, 'Expected at least 1 discovery candidate')
    const itemSchema = spec.components.schemas.DiscoveryCandidate
    assert.ok(itemSchema, 'OpenAPI spec must declare DiscoveryCandidate schema')
    assert.deepEqual(itemSchema.properties.input_schema, { type: ['object', 'null'] })
    assert.deepEqual(
      sortedKeys(body.candidates[0]),
      sortedKeys(itemSchema.properties),
      'DiscoveryCandidate runtime keys drifted from OpenAPI schema',
    )
  })

  it('GET /api/v1/capabilities/:slug/routes runtime payload matches OpenAPI CapabilityRoute schema', async () => {
    const res = await fetch(`${API}/api/v1/capabilities/parity-proto/routes`)
    assert.equal(res.status, 200)
    const body = await res.json()

    const pathSpec = spec.paths['/api/v1/capabilities/{slug}/routes']?.get
    assert.ok(pathSpec, 'OpenAPI spec must document /api/v1/capabilities/{slug}/routes')
    const envelopeProps = pathSpec.responses['200'].content['application/json'].schema.properties
    assert.deepEqual(sortedKeys(body), sortedKeys(envelopeProps))

    assert.ok(body.routes.length >= 1, 'Expected at least 1 capability route')
    const routeSchema = spec.components.schemas.CapabilityRoute
    assert.ok(routeSchema, 'OpenAPI spec must declare CapabilityRoute schema')
    assert.deepEqual(
      sortedKeys(body.routes[0]),
      sortedKeys(routeSchema.properties),
      'CapabilityRoute runtime keys drifted from OpenAPI schema',
    )
    if (body.routes[0].fallbacks.length > 0) {
      const fbSchema = spec.components.schemas.FallbackCandidate
      assert.ok(fbSchema, 'OpenAPI spec must declare FallbackCandidate schema')
      assert.deepEqual(
        sortedKeys(body.routes[0].fallbacks[0]),
        sortedKeys(fbSchema.properties),
        'CapabilityRoute.fallbacks item keys drifted from OpenAPI schema',
      )
    }
  })

  it('GET /api/v1/services/:id/fallbacks runtime payload matches OpenAPI FallbackCandidate schema', async () => {
    const res = await fetch(`${API}/api/v1/services/parity-4/fallbacks`)
    assert.equal(res.status, 200)
    const body = await res.json()

    const pathSpec = spec.paths['/api/v1/services/{id}/fallbacks']?.get
    assert.ok(pathSpec, 'OpenAPI spec must document /api/v1/services/{id}/fallbacks')
    const envelopeProps = pathSpec.responses['200'].content['application/json'].schema.properties
    assert.deepEqual(sortedKeys(body), sortedKeys(envelopeProps))

    assert.ok(body.fallbacks.length >= 1, 'Expected at least 1 fallback candidate')
    const fbSchema = spec.components.schemas.FallbackCandidate
    assert.ok(fbSchema, 'OpenAPI spec must declare FallbackCandidate schema')
    assert.deepEqual(
      sortedKeys(body.fallbacks[0]),
      sortedKeys(fbSchema.properties),
      'FallbackCandidate runtime keys drifted from OpenAPI schema',
    )
  })

  it('GET /api/v1/digest runtime payload matches OpenAPI 200 and AggregatorHealth schemas', async () => {
    const digestKey = process.env.DIGEST_API_KEY || 'test-digest-key'
    process.env.DIGEST_API_KEY = digestKey

    // Seed one aggregator_health row so aggregators.sources[0] is populated for strict key parity
    db.prepare(`
      INSERT INTO aggregator_health (source, last_run_at, last_success_at, consecutive_failures, last_api_count, last_db_count, last_drift_pct, updated_at)
      VALUES ('mpp', '2026-12-29T12:00:00.000Z', '2026-12-29T12:00:00.000Z', 0, 10, 10, 0, '2026-12-29T12:00:00.000Z')
      ON CONFLICT(source) DO UPDATE SET last_run_at = excluded.last_run_at
    `).run()

    const res = await fetch(`${API}/api/v1/digest`, {
      headers: { Authorization: `Bearer ${digestKey}` },
    })
    assert.equal(res.status, 200)
    const body = await res.json()

    assert.ok(spec.components?.securitySchemes?.bearerAuth, 'OpenAPI spec must declare components.securitySchemes.bearerAuth')
    const digestPath = spec.paths['/api/v1/digest']?.get
    assert.ok(digestPath, 'OpenAPI spec must document GET /api/v1/digest')
    assert.deepEqual(digestPath.security, [{ bearerAuth: [] }])
    assert.ok(digestPath.responses['401'], 'GET /api/v1/digest must document 401')
    assert.ok(digestPath.responses['429'], 'GET /api/v1/digest must document 429')
    assert.ok(digestPath.responses['503'], 'GET /api/v1/digest must document 503')

    const digestProps = digestPath.responses['200'].content['application/json'].schema.properties
    assert.deepEqual(
      sortedKeys(body),
      sortedKeys(digestProps),
      '/api/v1/digest top-level keys drifted from OpenAPI schema',
    )
    assert.equal(Object.keys(body).length, 12, 'Expected 12 top-level keys on /api/v1/digest')

    const aggSummarySchema = spec.components?.schemas?.AggregatorHealthSummary
    assert.ok(aggSummarySchema, 'OpenAPI spec must declare AggregatorHealthSummary schema')
    assert.deepEqual(
      sortedKeys(body.aggregators),
      sortedKeys(aggSummarySchema.properties),
      '/api/v1/digest aggregators wrapper keys drifted from OpenAPI schema',
    )

    assert.ok(body.aggregators.sources.length >= 1, 'Expected at least 1 aggregator source row')
    const aggItemSchema = spec.components?.schemas?.AggregatorHealth
    assert.ok(aggItemSchema, 'OpenAPI spec must declare AggregatorHealth schema')
    assert.deepEqual(
      sortedKeys(body.aggregators.sources[0]),
      sortedKeys(aggItemSchema.properties),
      '/api/v1/digest aggregators.sources[0] keys drifted from OpenAPI schema',
    )
  })

  it('GET /api/v1/services 400 response matches OpenAPI 400 schema', async () => {
    const res = await fetch(`${API}/api/v1/services?provider=foo`)
    assert.equal(res.status, 400)
    const body = await res.json()

    const resp400 = spec.paths['/api/v1/services']?.get?.responses?.['400']
    assert.ok(resp400, 'OpenAPI spec must document 400 response on GET /api/v1/services')
    const schema400 = resp400.content['application/json'].schema
    assert.deepEqual(
      sortedKeys(body),
      sortedKeys(schema400.properties),
      '/api/v1/services 400 runtime keys drifted from OpenAPI schema',
    )
  })

  it('GET /api/v1/services runtime payload has exact 33-key parity with OpenAPI Service schema and SQLite 0/1/null flag encoding (#335/#613)', async () => {
    const res = await fetch(`${API}/api/v1/services?limit=50`)
    assert.equal(res.status, 200)
    const body = await res.json()

    const serviceSchema = spec.components.schemas.Service
    const declaredKeys = sortedKeys(serviceSchema.properties)
    assert.equal(declaredKeys.length, 33, `Expected 33 declared Service properties, got ${declaredKeys.length}`)
    assert.ok(body.services.length >= 10, `Expected seeded services, got ${body.services.length}`)

    const FLAG_COLUMNS = [
      'featured',
      'domain_verified',
      'x402_payment_valid',
      'x402_asset_known',
      'x402_facilitator_reachable',
      'l402_compliant',
      'lnget_compatible',
    ]

    for (const svc of body.services) {
      assert.deepEqual(
        sortedKeys(svc),
        declaredKeys,
        `Service (${svc.id}) runtime keys drifted from OpenAPI Service schema`,
      )
      for (const col of FLAG_COLUMNS) {
        const val = svc[col]
        assert.notEqual(typeof val, 'boolean', `${col} on /api/v1/services must serialize as SQLite 0/1/null, never boolean`)
        assert.ok(
          val === null || val === 0 || val === 1,
          `Expected ${col} to be 0, 1, or null, got ${JSON.stringify(val)} on ${svc.id}`,
        )
      }
    }

    // Verify x402 facilitator reachable supports both measured (1) and unmeasured (null)
    const facReachable = body.services.find(s => s.id === 'parity-1')
    const facUnmeasured = body.services.find(s => s.id === 'parity-4')
    assert.equal(facReachable.x402_facilitator_reachable, 1)
    assert.equal(facUnmeasured.x402_facilitator_reachable, null)

    // Verify ?l402_compliant=true and ?l402_compliant=false return matching l402_compliant integer values
    const trueRes = await fetch(`${API}/api/v1/services?l402_compliant=true`)
    assert.equal(trueRes.status, 200)
    const trueBody = await trueRes.json()
    assert.ok(trueBody.services.length >= 1, 'Expected at least 1 l402_compliant=true service')
    for (const svc of trueBody.services) {
      assert.equal(svc.l402_compliant, 1)
      assert.ok(['v2_tlv', 'v1_binary'].includes(svc.l402_format))
    }

    const falseRes = await fetch(`${API}/api/v1/services?l402_compliant=false`)
    assert.equal(falseRes.status, 200)
    const falseBody = await falseRes.json()
    assert.ok(falseBody.services.length >= 1, 'Expected at least 1 l402_compliant=false service')
    for (const svc of falseBody.services) {
      assert.equal(svc.l402_compliant, 0)
      assert.ok(['v0_text', 'json', 'unknown'].includes(svc.l402_format))
    }
  })

  it('GET /api/v1/services/:id returns exact 41-key OpenAPI parity, computed supply_tier/capabilities/related_protocols, and zero PII/internal columns (#587, #594, #606)', async () => {
    const EXCLUDED_KEYS = [
      'contact_email',
      'approval_reason',
      'bazaar_seen_pass',
      'consecutive_failures',
      'consecutive_latency_spikes',
      'deleted_at',
      'hostname',
      'is_demo',
      'is_template',
      'janitor_flagged_template',
      'probe_body',
      'provider_deleted',
      'retired_at',
      'retired_batch',
      'source_id',
      'status',
      'upstream_missing_since',
      'last_seen_healthy',
      'updated_at',
      'l402_version',
      'token_format',
      'invoice_type',
      'pricing_model',
      'content_domain',
    ]

    const detailIds = [
      'detail-standard',
      'detail-standard-sibling',
      'detail-template',
      'detail-demo',
      'detail-cluster',
      'detail-quarantined',
      'detail-tier1',
    ]
    const insertDetail = db.prepare(`
      INSERT INTO services (
        id, name, description, url, hostname, protocol, category, source, status,
        contact_email, approval_reason, probe_body, source_id,
        is_template, is_demo, verified, domain_verified, featured,
        supply_tier, resale_tier, input_schema, output_schema, agent_spec_url,
        health_status, reliability_score, provider_deleted
      ) VALUES (
        @id, @name, @description, @url, @hostname, @protocol, @category, @source, 'active',
        'private-owner@secret.example', 'manual-internal', '{"secret":true}', 'src-internal-1',
        @is_template, @is_demo, @verified, @domain_verified, @featured,
        @supply_tier, @resale_tier, @input_schema, @output_schema, @agent_spec_url,
        'healthy', 92, 0
      )
    `)

    try {
      insertDetail.run({
        id: 'detail-standard',
        name: 'Detail Standard',
        description: 'Active endpoint with dual rail',
        url: 'https://detail-std.example.com/api',
        hostname: 'detail-std.example.com',
        protocol: 'L402',
        category: 'ai/llm',
        source: 'satring',
        is_template: 0,
        is_demo: 0,
        verified: 1,
        domain_verified: 0,
        featured: 0,
        supply_tier: null,
        resale_tier: 'direct',
        input_schema: '{"type":"object"}',
        output_schema: '{"type":"string"}',
        agent_spec_url: 'https://detail-std.example.com/agent-spec.md',
      })
      insertDetail.run({
        id: 'detail-standard-sibling',
        name: 'Detail Standard x402',
        description: 'Sibling protocol on same URL',
        url: 'https://detail-std.example.com/api',
        hostname: 'detail-std.example.com',
        protocol: 'x402',
        category: 'ai/llm',
        source: 'bazaar',
        is_template: 0,
        is_demo: 0,
        verified: 0,
        domain_verified: 0,
        featured: 0,
        supply_tier: null,
        resale_tier: null,
        input_schema: null,
        output_schema: null,
        agent_spec_url: null,
      })
      insertDetail.run({
        id: 'detail-template',
        name: 'Detail Template',
        description: 'Template row',
        url: 'https://detail-tpl.example.com/api',
        hostname: 'detail-tpl.example.com',
        protocol: 'x402',
        category: 'tools',
        source: 'bazaar',
        is_template: 1,
        is_demo: 0,
        verified: 0,
        domain_verified: 0,
        featured: 0,
        supply_tier: null,
        resale_tier: null,
        input_schema: null,
        output_schema: null,
        agent_spec_url: null,
      })
      insertDetail.run({
        id: 'detail-demo',
        name: 'Detail Demo',
        description: 'Demo row',
        url: 'https://detail-demo.example.com/api',
        hostname: 'detail-demo.example.com',
        protocol: 'x402',
        category: 'tools',
        source: 'bazaar',
        is_template: 0,
        is_demo: 1,
        verified: 0,
        domain_verified: 0,
        featured: 0,
        supply_tier: null,
        resale_tier: null,
        input_schema: null,
        output_schema: null,
        agent_spec_url: null,
      })
      insertDetail.run({
        id: 'detail-cluster',
        name: 'Detail Cluster Template',
        description: 'Cluster template row',
        url: 'https://detail-cluster.example.com/api',
        hostname: 'detail-cluster.example.com',
        protocol: 'x402',
        category: 'tools',
        source: 'bazaar',
        is_template: 0,
        is_demo: 0,
        verified: 0,
        domain_verified: 0,
        featured: 0,
        supply_tier: null,
        resale_tier: null,
        input_schema: null,
        output_schema: null,
        agent_spec_url: null,
      })
      insertDetail.run({
        id: 'detail-quarantined',
        name: 'Detail Quarantined',
        description: 'Quarantined host row',
        url: 'https://detail-quar.example.com/api',
        hostname: 'detail-quar.example.com',
        protocol: 'x402',
        category: 'tools',
        source: 'bazaar',
        is_template: 0,
        is_demo: 0,
        verified: 0,
        domain_verified: 0,
        featured: 1,
        supply_tier: 'tier1_curated',
        resale_tier: null,
        input_schema: null,
        output_schema: null,
        agent_spec_url: null,
      })
      insertDetail.run({
        id: 'detail-tier1',
        name: 'Detail Tier 1 Curated',
        description: 'Tier 1 curated row',
        url: 'https://detail-t1.example.com/api',
        hostname: 'detail-t1.example.com',
        protocol: 'MPP',
        category: 'data',
        source: 'exclusive',
        is_template: 0,
        is_demo: 0,
        verified: 1,
        domain_verified: 1,
        featured: 1,
        supply_tier: 'tier1_curated',
        resale_tier: 'tier1',
        input_schema: null,
        output_schema: null,
        agent_spec_url: null,
      })

      db.prepare('INSERT INTO graph_endpoint_scores (service_id, authority_score, is_template_cluster) VALUES (?, 0.1, 1)').run('detail-cluster')
      db.prepare("INSERT INTO quarantined_hosts (hostname, state, reason) VALUES ('detail-quar.example.com', 'quarantined', 'test')").run()
      db.prepare("INSERT INTO endpoint_capabilities (service_id, capability_slug, confidence, source) VALUES ('detail-standard', 'web-search', 0.95, 'janitor')").run()

      const detailSchema = spec.paths['/api/v1/services/{id}'].get.responses['200'].content['application/json'].schema
      const serviceProps = spec.components.schemas.Service.properties
      const extraProps = detailSchema.allOf[1].properties
      const declaredDetailKeys = [...new Set([...Object.keys(serviceProps), ...Object.keys(extraProps)])].sort()
      assert.equal(declaredDetailKeys.length, 41, `Expected 41 OpenAPI detail keys, got ${declaredDetailKeys.length}`)
      assert.ok(declaredDetailKeys.includes('privacy_tier'), 'OpenAPI detail schema must include privacy_tier')

      const expectations = [
        ['detail-standard', 'verified'],
        ['detail-template', 'template'],
        ['detail-demo', 'template'],
        ['detail-cluster', 'template'],
        ['detail-quarantined', 'quarantined'],
        ['detail-tier1', 'tier1_curated'],
      ]

      for (const [id, expectedTier] of expectations) {
        const res = await fetch(`${API}/api/v1/services/${id}`)
        assert.equal(res.status, 200, `Expected 200 for ${id}`)
        const body = await res.json()

        assert.deepEqual(
          sortedKeys(body),
          declaredDetailKeys,
          `GET /api/v1/services/${id} runtime keys drifted from 41-key OpenAPI schema`
        )
        assert.equal(body.supply_tier, expectedTier, `${id} supply_tier mismatch`)
        assert.ok(Array.isArray(body.capabilities), `${id} capabilities must be array`)
        assert.ok(Array.isArray(body.related_protocols), `${id} related_protocols must be array`)

        for (const forbidden of EXCLUDED_KEYS) {
          assert.equal(Object.prototype.hasOwnProperty.call(body, forbidden), false, `${id} leaked excluded key: ${forbidden}`)
        }
        for (const key of Object.keys(body)) {
          assert.equal(key.startsWith('__'), false, `${id} leaked internal helper key: ${key}`)
        }
      }

      // Verify enriched fields on detail-standard
      const stdBody = await (await fetch(`${API}/api/v1/services/detail-standard`)).json()
      assert.deepEqual(stdBody.related_protocols, ['x402'])
      assert.equal(stdBody.related_services.length, 1)
      assert.equal(stdBody.related_services[0].id, 'detail-standard-sibling')
      assert.ok(stdBody.capabilities.includes('web-search'), `expected web-search in ${JSON.stringify(stdBody.capabilities)}`)
      assert.equal(stdBody.input_schema, '{"type":"object"}')
      assert.equal(stdBody.output_schema, '{"type":"string"}')
      assert.equal(stdBody.agent_spec_url, 'https://detail-std.example.com/agent-spec.md')
      assert.equal(stdBody.verified, 1)
      assert.equal(stdBody.resale_tier, 'direct')
    } finally {
      db.prepare(`DELETE FROM endpoint_capabilities WHERE service_id IN (${detailIds.map(() => '?').join(',')})`).run(...detailIds)
      db.prepare(`DELETE FROM graph_endpoint_scores WHERE service_id IN (${detailIds.map(() => '?').join(',')})`).run(...detailIds)
      db.prepare("DELETE FROM quarantined_hosts WHERE hostname = 'detail-quar.example.com'").run()
      db.prepare(`DELETE FROM services WHERE id IN (${detailIds.map(() => '?').join(',')})`).run(...detailIds)
    }
  })

  it('proxied /v1/* endpoints match OpenAPI 3.1 response schemas against real createRouterApp (#535)', async (t) => {
    const { existsSync, mkdtempSync, rmSync } = await import('node:fs')
    const { dirname, join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const { fileURLToPath, pathToFileURL } = await import('node:url')
    const testDir = dirname(fileURLToPath(import.meta.url))
    const routerDistIndex = join(testDir, '..', 'router', 'dist', 'index.js')
    if (!existsSync(routerDistIndex)) {
      t.skip('router/dist not built in this CI job (covered unconditionally in router/test/ws5-rest-v1.test.js)')
      return
    }

    const { createRouterApp } = await import(pathToFileURL(routerDistIndex).href)
    const { loadConfig } = await import(pathToFileURL(join(testDir, '..', 'router', 'dist', 'config.js')).href)
    const { issueVerificationKey } = await import(pathToFileURL(join(testDir, '..', 'router', 'dist', 'auth.js')).href)
    const dataDir = mkdtempSync(join(tmpdir(), 'openapi-v1-parity-'))
    const meshSecret = 'test-openapi-parity-mesh-secret'

    const mockFetch = async (url) => {
      const u = String(url)
      if (u.includes('mempool.space/api/v1/fees/recommended')) {
        return new Response(JSON.stringify({ fastestFee: 12, halfHourFee: 10, hourFee: 8, economyFee: 5, minimumFee: 2 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (u.includes('api.hyperliquid.xyz/info')) {
        return new Response(JSON.stringify({ BTC: '95000.5' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ candidates: [], routes: [], services: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    const cfg = loadConfig({
      ROUTER_STATE_KEY: 'cd'.repeat(32),
      ROUTER_DATA_DIR: dataDir,
      ROUTER_AUTH_MODE: 'required',
      ROUTER_ALLOWED_HOSTS: 'router.402index.io',
      ROUTER_INTERNAL_SECRET: meshSecret,
      ROUTER_RECEIPTS_ENABLED: 'true',
      SETTLEMENT_ADAPTER: 'mock',
    })
    const router = createRouterApp(cfg, {
      fetchImpl: mockFetch,
      btcUsd: async () => 100_000,
      resolveDns: async () => [{ address: '93.184.216.34', family: 4 }],
    })
    const routerSrv = await new Promise(resolve => {
      const s = router.app.listen(0, '127.0.0.1', () => resolve(s))
    })
    const routerPort = routerSrv.address().port
    const prevUrl = process.env.ROUTER_INTERNAL_URL
    const prevSecret = process.env.ROUTER_INTERNAL_SECRET

    try {
      const accountId = 'acct_' + '22'.repeat(16)
      const now = Date.now()
      router.routerDb.prepare(
        'INSERT INTO accounts (account_id, account_token_hash, created_at_ms, updated_at_ms) VALUES (?, NULL, ?, ?)'
      ).run(accountId, now, now)
      router.billingLedger.creditAccount({
        accountId,
        kind: 'credit_pack',
        bucket: 'paid',
        amountMicros: 5_000_000,
        refId: 'parity-seed-1',
        nowMs: now,
      })
      const { token } = issueVerificationKey(router.routerDb, accountId, { encryptionKeyHex: cfg.stateKeyHex })

      process.env.ROUTER_INTERNAL_URL = `http://127.0.0.1:${routerPort}`
      process.env.ROUTER_INTERNAL_SECRET = meshSecret

      const authHeaders = {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      }

      // 1. GET /v1/account/balance
      const balRes = await fetch(`${API}/v1/account/balance`, { headers: { Authorization: `Bearer ${token}` } })
      assert.equal(balRes.status, 200)
      const balBody = await balRes.json()
      const balSchema = spec.paths['/v1/account/balance'].get.responses['200'].content['application/json'].schema
      assert.deepEqual(sortedKeys(balBody), sortedKeys(balSchema.properties))
      assert.deepEqual(sortedKeys(balBody.balance), sortedKeys(balSchema.properties.balance.properties))
      assert.deepEqual(sortedKeys(balBody.key), sortedKeys(balSchema.properties.key.properties))

      // 2. GET /v1/discover
      const discRes = await fetch(`${API}/v1/discover?limit=5`, { headers: { Authorization: `Bearer ${token}` } })
      assert.equal(discRes.status, 200)
      const discBody = await discRes.json()
      const discSchema = spec.paths['/v1/discover'].get.responses['200'].content['application/json'].schema
      assert.deepEqual(sortedKeys(discBody), sortedKeys(discSchema.properties))

      // 3. POST /v1/quote
      const quoteRes = await fetch(`${API}/v1/quote`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ capability: 'crypto-market', params: { symbol: 'BTC', metric: 'price' } }),
      })
      assert.equal(quoteRes.status, 200)
      const quoteBody = await quoteRes.json()
      const quoteSchema = spec.paths['/v1/quote'].post.responses['200'].content['application/json'].schema
      assert.deepEqual(sortedKeys(quoteBody), sortedKeys(quoteSchema.properties))

      // 4. POST /v1/route/crypto-market
      const routeRes = await fetch(`${API}/v1/route/crypto-market`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ symbol: 'BTC', metric: 'price' }),
      })
      assert.equal(routeRes.status, 200)
      const routeBody = await routeRes.json()
      const routeSchema = spec.paths['/v1/route/crypto-market'].post.responses['200'].content['application/json'].schema
      assert.deepEqual(sortedKeys(routeBody), sortedKeys(routeSchema.properties))
      assert.deepEqual(
        sortedKeys(routeBody.data),
        sortedKeys(spec.components.schemas.CryptoMarketData.properties),
      )

      // 5. POST /v1/invoke
      const invRes = await fetch(`${API}/v1/invoke`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ capability: 'mempool-fees', params: {} }),
      })
      assert.equal(invRes.status, 200)
      const invBody = await invRes.json()
      const invSchema = spec.paths['/v1/invoke'].post.responses['200'].content['application/json'].schema
      assert.deepEqual(sortedKeys(invBody), sortedKeys(invSchema.properties))

      // 6. GET /v1/receipts/{seq}/proof
      assert.ok(routeBody.receipt?.receipt_seq >= 1)
      const proofRes = await fetch(`${API}/v1/receipts/${routeBody.receipt.receipt_seq}/proof`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      assert.equal(proofRes.status, 200)
      const proofBody = await proofRes.json()
      const proofSchema = spec.paths['/v1/receipts/{seq}/proof'].get.responses['200'].content['application/json'].schema
      assert.deepEqual(sortedKeys(proofBody), sortedKeys(proofSchema.properties))
      assert.ok(proofBody.verification && typeof proofBody.verification === 'object', 'proofBody must include verification object')
      assert.ok(proofSchema.properties.verification, 'OpenAPI /v1/receipts/{seq}/proof schema must declare verification')
      assert.deepEqual(
        sortedKeys(proofBody.verification),
        sortedKeys(proofSchema.properties.verification.properties),
        '/v1/receipts/{seq}/proof verification keys drifted from OpenAPI schema',
      )
    } finally {
      if (prevUrl === undefined) delete process.env.ROUTER_INTERNAL_URL
      else process.env.ROUTER_INTERNAL_URL = prevUrl
      if (prevSecret === undefined) delete process.env.ROUTER_INTERNAL_SECRET
      else process.env.ROUTER_INTERNAL_SECRET = prevSecret
      await new Promise(r => routerSrv.close(r))
      await router.shutdown()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
