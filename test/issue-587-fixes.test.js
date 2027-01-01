import { describe, it, before, after, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import dns from 'node:dns'
import express from 'express'
import Database from 'better-sqlite3'

import db, {
  MPP_PRICE_CLEANUP_VERSION,
  mppPriceCleanupNeeded,
  runMppPriceCleanup,
  runDeferredBootTasks,
} from '../src/db.js'
import registerRouter from '../src/routes/api/register.js'
import { extractMppPaymentDetails } from '../src/services/detect-protocol.js'
import { parsePriceUsd } from '../src/aggregators/mppscan.js'
import { buildServiceQuery, queryServices } from '../src/queries/services.js'
import { DEFAULT_SORT_ORDER, SORT_COLUMNS } from '../src/queries/service-params.js'
import { withQuarantineSchema } from './helpers/test-db.js'

const TEMPO_USDC_CURRENCY = '0x20c000000000000000000000b9537d11c60e8b50'

function makeMppHeader({ method = 'tempo', intent = 'charge', requestObj }) {
  const b64 = Buffer.from(JSON.stringify(requestObj)).toString('base64url')
  return `Payment id="mpp_587_test", realm="api.example.test", method="${method}", intent="${intent}", request="${b64}"`
}

function makeX402Header() {
  const payload = {
    x402Version: 2,
    accepts: [
      {
        scheme: 'exact',
        network: 'eip155:8453',
        asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        amount: '10000',
        payTo: '0x000000000000000000000000000000000000dEaD',
        maxTimeoutSeconds: 60,
      },
    ],
  }
  return Buffer.from(JSON.stringify(payload)).toString('base64')
}

const EXCLUDED_REGISTER_KEYS = [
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
  'upstream_missing_since',
  'last_seen_healthy',
  'updated_at',
  'l402_version',
  'token_format',
  'invoice_type',
  'pricing_model',
  'content_domain',
]

// ─── 1. POST /api/v1/register PII sanitization & MPP pricing guard ──────────

describe('POST /api/v1/register — PII sanitization, price_usd validation, and MPP atomic-unit scaling (#587)', () => {
  const originalFetch = globalThis.fetch
  let dnsMock
  let server
  let port
  const createdUrls = []

  before(async () => {
    const app = express()
    app.use(express.json())
    app.use('/api/v1', registerRouter)
    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s))
    })
    port = server.address().port
  })

  after(async () => {
    await new Promise((resolve) => server.close(resolve))
    for (const u of createdUrls) {
      try { db.prepare('DELETE FROM services WHERE url = ?').run(u) } catch {}
    }
  })

  beforeEach(() => {
    dnsMock = mock.method(dns.promises, 'lookup', async () => ({ address: '93.184.216.34', family: 4 }))
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    dnsMock.mock.restore()
  })

  async function postRegister(payload) {
    const res = await originalFetch(`http://127.0.0.1:${port}/api/v1/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    return { status: res.status, body: await res.json() }
  }

  it('never leaks contact_email or internal ops columns in 201 service or also_registered, including on unauthenticated re-registration', async () => {
    const url = `https://reg-pii-587.example.com/endpoint-${Date.now()}`
    createdUrls.push(url)

    const mppHeader = makeMppHeader({
      method: 'tempo',
      requestObj: { amount: '1000', currency: TEMPO_USDC_CURRENCY },
    })
    const x402Header = makeX402Header()

    globalThis.fetch = async (targetUrl, opts) => {
      if (String(targetUrl).startsWith(`http://127.0.0.1:${port}`)) {
        return originalFetch(targetUrl, opts)
      }
      return {
        status: 402,
        ok: false,
        headers: {
          get(name) {
            const lower = name.toLowerCase()
            if (lower === 'www-authenticate') return mppHeader
            if (lower === 'payment-required') return x402Header
            return null
          },
        },
        text: async () => '',
      }
    }

    // 1. Initial registration with contact_email + dual-protocol bonus x402 row
    const first = await postRegister({
      url,
      name: 'PII Guard API',
      protocol: 'MPP',
      contact_email: 'owner-secret@provider.example',
      probe_body: '{"hello":"world"}',
    })
    assert.equal(first.status, 201, `Expected 201, got ${first.status}: ${JSON.stringify(first.body)}`)
    assert.equal(first.body.service.status, 'pending')
    assert.equal(first.body.also_registered.length, 1)
    assert.equal(first.body.also_registered[0].protocol, 'x402')
    assert.equal(first.body.also_registered[0].status, 'pending')

    for (const obj of [first.body.service, ...first.body.also_registered]) {
      for (const forbidden of EXCLUDED_REGISTER_KEYS) {
        assert.equal(Object.prototype.hasOwnProperty.call(obj, forbidden), false, `201 response leaked ${forbidden}`)
      }
    }

    // 2. Unauthenticated re-registration of the same URL WITHOUT contact_email
    const second = await postRegister({
      url,
      name: 'PII Guard API Updated',
      protocol: 'MPP',
    })
    assert.equal(second.status, 201)
    for (const obj of [second.body.service, ...second.body.also_registered]) {
      assert.equal(Object.prototype.hasOwnProperty.call(obj, 'contact_email'), false, 're-registration must never leak contact_email')
      for (const forbidden of EXCLUDED_REGISTER_KEYS) {
        assert.equal(Object.prototype.hasOwnProperty.call(obj, forbidden), false, `re-registration leaked ${forbidden}`)
      }
    }

    // Verify DB still preserved contact_email via COALESCE in registerUpsert()
    const dbRow = db.prepare('SELECT contact_email FROM services WHERE url = ? AND protocol = ?').get(url, 'MPP')
    assert.equal(dbRow.contact_email, 'owner-secret@provider.example')
  })

  it('validates body.price_usd upfront before probing: rejects invalid types/values with 400 and treats empty/whitespace as omitted', async () => {
    let probeCalled = 0
    globalThis.fetch = async (targetUrl, opts) => {
      if (String(targetUrl).startsWith(`http://127.0.0.1:${port}`)) {
        return originalFetch(targetUrl, opts)
      }
      probeCalled++
      return {
        status: 402,
        ok: false,
        headers: {
          get(name) {
            return name.toLowerCase() === 'www-authenticate'
              ? makeMppHeader({ method: 'tempo', requestObj: { amount: '1000', currency: TEMPO_USDC_CURRENCY } })
              : null
          },
        },
        text: async () => '',
      }
    }

    const baseUrl = `https://reg-val-587.example.com/v-${Date.now()}`
    const badValues = ['abc', '-1', -1, -0.01, 'Infinity', '-Infinity', 'NaN', true, false, [], [1], { amount: 1 }]
    for (const bad of badValues) {
      const r = await postRegister({
        url: baseUrl,
        name: 'Bad Price API',
        protocol: 'MPP',
        price_usd: bad,
      })
      assert.equal(r.status, 400, `Expected 400 for price_usd=${JSON.stringify(bad)}, got ${r.status}`)
    }
    assert.equal(probeCalled, 0, 'invalid price_usd must be rejected with 400 BEFORE probing')

    // Empty string and whitespace string treated as omitted -> uses probed price 0.001
    for (const omitted of ['', '   ']) {
      const url = `${baseUrl}-${Math.random().toString(36).slice(2, 8)}`
      createdUrls.push(url)
      const r = await postRegister({
        url,
        name: 'Omitted Price API',
        protocol: 'MPP',
        price_usd: omitted,
      })
      assert.equal(r.status, 201, `Expected 201 for price_usd=${JSON.stringify(omitted)}, got ${r.status}: ${JSON.stringify(r.body)}`)
      assert.equal(r.body.service.price_usd, 0.001)
    }
  })

  it('normalizes raw atomic units on MPP registration (Tempo 6-dec, Stripe 2-dec, >=100x) while preserving legitimate 2x override', async () => {
    let activeHeader = ''
    globalThis.fetch = async (targetUrl, opts) => {
      if (String(targetUrl).startsWith(`http://127.0.0.1:${port}`)) {
        return originalFetch(targetUrl, opts)
      }
      return {
        status: 402,
        ok: false,
        headers: {
          get(name) {
            return name.toLowerCase() === 'www-authenticate' ? activeHeader : null
          },
        },
        text: async () => '',
      }
    }

    // 1. Tempo 6-decimal $0.001 with submitted 1000 -> stored as 0.001
    activeHeader = makeMppHeader({
      method: 'tempo',
      requestObj: { amount: '1000', currency: TEMPO_USDC_CURRENCY },
    })
    const uTempo = `https://reg-mpp-tempo.example.com/e-${Date.now()}`
    createdUrls.push(uTempo)
    const rTempo = await postRegister({ url: uTempo, name: 'Tempo Atomic', protocol: 'MPP', price_usd: 1000 })
    assert.equal(rTempo.status, 201)
    assert.equal(rTempo.body.service.price_usd, 0.001)

    // 2. Stripe 2-decimal $1.00 with submitted 100 -> stored as 1.00
    activeHeader = makeMppHeader({
      method: 'stripe',
      requestObj: { amount: '100', currency: 'usd' },
    })
    const uStripe = `https://reg-mpp-stripe.example.com/e-${Date.now()}`
    createdUrls.push(uStripe)
    const rStripe = await postRegister({ url: uStripe, name: 'Stripe Atomic', protocol: 'MPP', price_usd: 100 })
    assert.equal(rStripe.status, 201)
    assert.equal(rStripe.body.service.price_usd, 1)

    // 3. Legitimate 2x override: probed $0.01, submitted 0.02 -> preserved as 0.02
    activeHeader = makeMppHeader({
      method: 'tempo',
      requestObj: { amount: '10000', currency: TEMPO_USDC_CURRENCY },
    })
    const uOverride = `https://reg-mpp-override.example.com/e-${Date.now()}`
    createdUrls.push(uOverride)
    const rOverride = await postRegister({ url: uOverride, name: 'Legit Override', protocol: 'MPP', price_usd: 0.02 })
    assert.equal(rOverride.status, 201)
    assert.equal(rOverride.body.service.price_usd, 0.02)

    // 4. >= 100x override: probed $0.01, submitted 1.5 -> overridden to 0.01
    const uHuge = `https://reg-mpp-huge.example.com/e-${Date.now()}`
    createdUrls.push(uHuge)
    const rHuge = await postRegister({ url: uHuge, name: 'Huge Overstated', protocol: 'MPP', price_usd: 1.5 })
    assert.equal(rHuge.status, 201)
    assert.equal(rHuge.body.service.price_usd, 0.01)
  })
})

// ─── 2. HTTP Docs Cache, /openapi.json 301 Redirect, /directory?sort=price ──

describe('HTTP OpenAPI caching, /openapi.json redirect, /api-docs 50/hr, and /directory sort (#587)', () => {
  let startServer, stopServer, BASE
  const dirIds = ['dir-sort-expensive', 'dir-sort-cheap', 'dir-sort-mid']

  before(async () => {
    const srv = await import('./helpers/server.js')
    startServer = srv.startServer
    stopServer = srv.stopServer
    BASE = await startServer()

    const ins = db.prepare(`
      INSERT INTO services (id, name, url, hostname, protocol, category, source, status, health_status, price_usd, reliability_score, featured, provider_deleted)
      VALUES (@id, @name, @url, @hostname, 'x402', 'dir-sort-587', 'bazaar', 'active', 'healthy', @price_usd, @reliability_score, @featured, 0)
    `)
    ins.run({ id: 'dir-sort-expensive', name: 'Expensive Service 587', url: 'https://exp-587.example.com/api', hostname: 'exp-587.example.com', price_usd: 5.0, reliability_score: 50, featured: 1 })
    ins.run({ id: 'dir-sort-cheap', name: 'Cheap Service 587', url: 'https://cheap-587.example.com/api', hostname: 'cheap-587.example.com', price_usd: 0.01, reliability_score: 99, featured: 0 })
    ins.run({ id: 'dir-sort-mid', name: 'Mid Service 587', url: 'https://mid-587.example.com/api', hostname: 'mid-587.example.com', price_usd: 0.50, reliability_score: 75, featured: 0 })
  })

  after(async () => {
    try { db.prepare(`DELETE FROM services WHERE id IN (${dirIds.map(() => '?').join(',')})`).run(...dirIds) } catch {}
    await stopServer()
  })

  it('GET /api/v1/openapi.json and /api/v1/docs.md emit 5m SWR cache headers and zero admin paths/schemas', async () => {
    const expectedCache = 'public, max-age=300, stale-while-revalidate=3600'

    const specRes = await fetch(`${BASE}/api/v1/openapi.json`)
    assert.equal(specRes.status, 200)
    assert.equal(specRes.headers.get('cache-control'), expectedCache)
    const spec = await specRes.json()
    assert.deepEqual(Object.keys(spec.paths).filter(p => p.startsWith('/api/v1/admin')), [])
    assert.match(spec.paths['/api/v1/register'].post.responses['429'].description, /50 registrations per hour per IP/)

    const mdRes = await fetch(`${BASE}/api/v1/docs.md`)
    assert.equal(mdRes.status, 200)
    assert.equal(mdRes.headers.get('cache-control'), expectedCache)
    const mdText = await mdRes.text()
    assert.equal(mdText.includes('/api/v1/admin/'), false)
  })

  it('GET /openapi.json returns 301 redirect to /api/v1/openapi.json with 5m SWR Cache-Control', async () => {
    const res = await fetch(`${BASE}/openapi.json`, { redirect: 'manual' })
    assert.equal(res.status, 301)
    assert.equal(res.headers.get('location'), '/api/v1/openapi.json')
    assert.equal(res.headers.get('cache-control'), 'public, max-age=300, stale-while-revalidate=3600')
  })

  it('GET /api-docs documents 50 registrations per hour per IP', async () => {
    const res = await fetch(`${BASE}/api-docs`)
    assert.equal(res.status, 200)
    const html = await res.text()
    assert.match(html, /50 registrations per hour per IP/)
    assert.doesNotMatch(html, /10 registrations per hour per IP/)
  })

  it('GET /directory?sort=price orders cheapest-first (ascending) instead of forced DESC', async () => {
    const res = await fetch(`${BASE}/directory?category=dir-sort-587&sort=price`)
    assert.equal(res.status, 200)
    const html = await res.text()
    const cheapIdx = html.indexOf('Cheap Service 587')
    const midIdx = html.indexOf('Mid Service 587')
    const expIdx = html.indexOf('Expensive Service 587')
    assert.ok(cheapIdx !== -1 && midIdx !== -1 && expIdx !== -1, 'expected all 3 seeded services in /directory HTML')
    assert.ok(cheapIdx < midIdx && midIdx < expIdx, 'expected Cheap < Mid < Expensive for /directory?sort=price')
  })
})

// ─── 3. Real :memory: SQLite sort execution tests ───────────────────────────

describe('Explicit ?sort= execution on real :memory: SQLite (#587)', () => {
  function createSortDb() {
    const mem = new Database(':memory:')
    mem.exec(`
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
        source TEXT DEFAULT 'bazaar',
        featured INTEGER DEFAULT 0,
        health_status TEXT DEFAULT 'healthy',
        probe_status TEXT DEFAULT 'probeable',
        uptime_30d REAL,
        latency_p50_ms INTEGER,
        last_checked TEXT,
        registered_at TEXT,
        http_method TEXT DEFAULT 'GET',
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
        hostname TEXT
      );
      CREATE TABLE graph_endpoint_scores (
        service_id TEXT PRIMARY KEY,
        authority_score REAL DEFAULT 0,
        is_template_cluster INTEGER DEFAULT 0
      );
    `)
    withQuarantineSchema(mem)
    return mem
  }

  it('DEFAULT_SORT_ORDER covers all 6 SORT_COLUMNS with expected directions', () => {
    assert.deepEqual(Object.keys(DEFAULT_SORT_ORDER).sort(), Object.keys(SORT_COLUMNS).sort())
    assert.deepEqual(DEFAULT_SORT_ORDER, {
      name: 'ASC',
      price: 'ASC',
      latency: 'ASC',
      uptime: 'DESC',
      reliability: 'DESC',
      registered_at: 'DESC',
    })
  })

  it('sorts all 6 SORT_COLUMNS with column defaults, asc/desc override, bogus fallback, NULLS LAST, deterministic id ASC tiebreak, and exclude_templates LEFT JOIN', () => {
    const mem = createSortDb()
    try {
      const ins = mem.prepare(`
        INSERT INTO services (
          id, name, url, hostname, protocol, featured,
          price_usd, latency_p50_ms, uptime_30d, reliability_score, registered_at, is_template, is_demo
        ) VALUES (
          @id, @name, @url, @hostname, 'x402', @featured,
          @price_usd, @latency_p50_ms, @uptime_30d, @reliability_score, @registered_at, 0, 0
        )
      `)
      // Featured low-score row MUST NOT jump ahead on explicit sort
      ins.run({ id: 'svc-d', name: 'Charlie', url: 'https://d.example/1', hostname: 'd.example', featured: 1, price_usd: 5.0, latency_p50_ms: 500, uptime_30d: 0.50, reliability_score: 40, registered_at: '2026-01-01T00:00:00Z' })
      // Tie on every metric between svc-b and svc-a -> id ASC puts svc-a before svc-b
      ins.run({ id: 'svc-b', name: 'Alpha', url: 'https://b.example/1', hostname: 'b.example', featured: 0, price_usd: 0.10, latency_p50_ms: 100, uptime_30d: 0.99, reliability_score: 95, registered_at: '2026-03-01T00:00:00Z' })
      ins.run({ id: 'svc-a', name: 'Alpha', url: 'https://a.example/1', hostname: 'a.example', featured: 0, price_usd: 0.10, latency_p50_ms: 100, uptime_30d: 0.99, reliability_score: 95, registered_at: '2026-03-01T00:00:00Z' })
      // Mid row
      ins.run({ id: 'svc-c', name: 'Bravo', url: 'https://c.example/1', hostname: 'c.example', featured: 0, price_usd: 1.0, latency_p50_ms: 250, uptime_30d: 0.80, reliability_score: 75, registered_at: '2026-02-01T00:00:00Z' })
      // NULL metrics row -> MUST sort LAST in both ASC and DESC
      ins.run({ id: 'svc-null', name: null, url: 'https://n.example/1', hostname: 'n.example', featured: 1, price_usd: null, latency_p50_ms: null, uptime_30d: null, reliability_score: null, registered_at: null })
      // Template-cluster row for exclude_templates=true test
      ins.run({ id: 'svc-tpl', name: 'AAA Template', url: 'https://t.example/1', hostname: 't.example', featured: 0, price_usd: 0.001, latency_p50_ms: 10, uptime_30d: 1.0, reliability_score: 100, registered_at: '2026-04-01T00:00:00Z' })
      mem.prepare("INSERT INTO graph_endpoint_scores (service_id, authority_score, is_template_cluster) VALUES ('svc-tpl', 0.1, 1)").run()

      const ids = (opts) => queryServices(mem, { ...opts, exclude_templates: 'true' }).services.map(s => s.id)

      // Default directions (NULLS LAST, ties broken by services.id ASC)
      assert.deepEqual(ids({ sort: 'reliability' }), ['svc-a', 'svc-b', 'svc-c', 'svc-d', 'svc-null'])
      assert.deepEqual(ids({ sort: 'uptime' }), ['svc-a', 'svc-b', 'svc-c', 'svc-d', 'svc-null'])
      assert.deepEqual(ids({ sort: 'registered_at' }), ['svc-a', 'svc-b', 'svc-c', 'svc-d', 'svc-null'])
      assert.deepEqual(ids({ sort: 'name' }), ['svc-a', 'svc-b', 'svc-c', 'svc-d', 'svc-null'])
      assert.deepEqual(ids({ sort: 'price' }), ['svc-a', 'svc-b', 'svc-c', 'svc-d', 'svc-null'])
      assert.deepEqual(ids({ sort: 'latency' }), ['svc-a', 'svc-b', 'svc-c', 'svc-d', 'svc-null'])

      // Explicit order overrides still keep NULLS LAST and id ASC tiebreak
      assert.deepEqual(ids({ sort: 'reliability', order: 'asc' }), ['svc-d', 'svc-c', 'svc-a', 'svc-b', 'svc-null'])
      assert.deepEqual(ids({ sort: 'price', order: 'desc' }), ['svc-d', 'svc-c', 'svc-a', 'svc-b', 'svc-null'])
      assert.deepEqual(ids({ sort: 'name', order: 'desc' }), ['svc-d', 'svc-c', 'svc-a', 'svc-b', 'svc-null'])

      // Bogus order falls back to each column's default direction
      assert.deepEqual(ids({ sort: 'reliability', order: 'bogus' }), ['svc-a', 'svc-b', 'svc-c', 'svc-d', 'svc-null'])
      assert.deepEqual(ids({ sort: 'price', order: 'bogus' }), ['svc-a', 'svc-b', 'svc-c', 'svc-d', 'svc-null'])

      // Verify buildServiceQuery SQL uses table-qualified services.<col> and services.id when joined
      const q = buildServiceQuery({ sort: 'reliability', exclude_templates: 'true', _hasGraphScores: true, _useGraphJoin: true })
      assert.equal(q.orderBy, 'ORDER BY services.reliability_score DESC NULLS LAST, services.id ASC')
    } finally {
      mem.close()
    }
  })
})

// ─── 4. MPP parsePriceUsd, extractMppPaymentDetails decimals, & DB cleanup ──

describe('mppscan parsePriceUsd & extractMppPaymentDetails decimals (#587)', () => {
  it('parsePriceUsd normalizes unscaled integer atomic units >= 100 without corrupting decimal strings or sub-$100 values', () => {
    assert.equal(parsePriceUsd('100.00'), 100)
    assert.equal(parsePriceUsd('1.0'), 1)
    assert.equal(parsePriceUsd('1e2'), 100)
    assert.equal(parsePriceUsd('1E3'), 1000)
    assert.equal(parsePriceUsd(99), 99)
    assert.equal(parsePriceUsd('99'), 99)
    assert.equal(parsePriceUsd(100), 0.0001)
    assert.equal(parsePriceUsd(1000), 0.001)
    assert.equal(parsePriceUsd('10000'), 0.01)
    assert.equal(parsePriceUsd(0.01), 0.01)
    assert.equal(parsePriceUsd(0), 0)
    assert.equal(parsePriceUsd(''), null)
    assert.equal(parsePriceUsd('   '), null)
    assert.equal(parsePriceUsd(-1), null)
    assert.equal(parsePriceUsd('-100'), null)
    assert.equal(parsePriceUsd(NaN), null)
    assert.equal(parsePriceUsd(Infinity), null)
    assert.equal(parsePriceUsd(null), null)
    assert.equal(parsePriceUsd(undefined), null)
    assert.equal(parsePriceUsd(true), null)
    assert.equal(parsePriceUsd({}), null)
  })

  it('extractMppPaymentDetails exposes decoded decimals for USD-pegged, native, explicit, and empty challenges', () => {
    assert.equal(extractMppPaymentDetails(null).decimals, null)
    assert.equal(extractMppPaymentDetails({}).decimals, null)

    const tempoB64 = Buffer.from(JSON.stringify({ amount: '1000', currency: TEMPO_USDC_CURRENCY })).toString('base64url')
    const tempo = extractMppPaymentDetails({ method: 'tempo', request: tempoB64 })
    assert.equal(tempo.price_usd, 0.001)
    assert.equal(tempo.decimals, 6)

    const stripeB64 = Buffer.from(JSON.stringify({ amount: '100', currency: 'usd' })).toString('base64url')
    const stripe = extractMppPaymentDetails({ method: 'stripe', request: stripeB64 })
    assert.equal(stripe.price_usd, 1)
    assert.equal(stripe.decimals, 2)

    const kasB64 = Buffer.from(JSON.stringify({ amount: '60000000', currency: 'KAS' })).toString('base64url')
    const kas = extractMppPaymentDetails({ method: 'kaspa', request: kasB64 })
    assert.equal(kas.price_usd, null)
    assert.equal(kas.decimals, 8)
  })
})

describe('Versioned bounded MPP micro-USDC cleanup in src/db.js (#587)', () => {
  function createCleanupDb() {
    const mem = new Database(':memory:')
    mem.exec(`
      CREATE TABLE services (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        protocol TEXT NOT NULL,
        source TEXT,
        price_usd REAL,
        payment_asset TEXT,
        payment_network TEXT,
        supply_tier TEXT,
        status TEXT DEFAULT 'active',
        domain_verified INTEGER DEFAULT 0,
        hostname TEXT,
        retired_batch TEXT,
        retired_at TEXT,
        upstream_missing_since TEXT,
        health_status TEXT DEFAULT 'healthy',
        provider_deleted INTEGER DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT '2026-01-01 00:00:00'
      );
      CREATE INDEX idx_services_protocol ON services(protocol);
      CREATE TABLE sync_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE domain_claims (
        id TEXT PRIMARY KEY,
        domain TEXT NOT NULL UNIQUE,
        verification_token TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        expires_at TEXT NOT NULL
      );
    `)
    return mem
  }

  it('repairs matching MPP rows once per version, preserves exclusions, advances updated_at, uses idx_services_protocol, and never double-divides', async () => {
    const mem = createCleanupDb()
    try {
      const ins = mem.prepare(`
        INSERT INTO services (id, name, url, protocol, source, price_usd, payment_asset, payment_network, supply_tier, updated_at)
        VALUES (@id, @id, 'https://' || @id || '.example/api', @protocol, @source, @price_usd, @payment_asset, @payment_network, @supply_tier, '2026-01-01 00:00:00')
      `)

      // SHOULD BE REPAIRED:
      ins.run({ id: 'fix-self-usdc', protocol: 'MPP', source: 'self-registered', price_usd: 10000, payment_asset: 'USDC', payment_network: 'Tempo', supply_tier: null })
      ins.run({ id: 'fix-mppscan-null-tempo', protocol: 'MPP', source: 'mppscan', price_usd: 1000, payment_asset: null, payment_network: 'Tempo', supply_tier: 'standard' })
      ins.run({ id: 'fix-merged-ousd', protocol: 'MPP', source: 'bazaar,mppscan', price_usd: 50000, payment_asset: 'OUSD', payment_network: 'Tempo', supply_tier: null })
      ins.run({ id: 'fix-merged-pathusd', protocol: 'MPP', source: 'mppscan,mpp', price_usd: 25000, payment_asset: 'pathUSD', payment_network: 'Tempo', supply_tier: 'verified' })
      ins.run({ id: 'fix-usdt', protocol: 'MPP', source: 'self-registered', price_usd: 100, payment_asset: 'USDT', payment_network: 'Tempo', supply_tier: null })
      ins.run({ id: 'fix-usdce', protocol: 'MPP', source: 'self-registered,curated', price_usd: 500, payment_asset: 'USDC.e', payment_network: 'Tempo', supply_tier: null })
      // Large integer 100000000 -> 100 (must NOT be double-divided on second run!)
      ins.run({ id: 'fix-large-idempotent', protocol: 'MPP', source: 'mppscan', price_usd: 100000000, payment_asset: 'USDC', payment_network: 'Tempo', supply_tier: null })

      // MUST BE UNTOUCHED:
      ins.run({ id: 'skip-tier1', protocol: 'MPP', source: 'mppscan', price_usd: 10000, payment_asset: 'USDC', payment_network: 'Tempo', supply_tier: 'tier1_curated' })
      ins.run({ id: 'skip-usd', protocol: 'MPP', source: 'self-registered', price_usd: 100, payment_asset: 'USD', payment_network: 'Stripe', supply_tier: null })
      ins.run({ id: 'skip-btc', protocol: 'MPP', source: 'self-registered', price_usd: 1000, payment_asset: 'BTC', payment_network: 'Lightning', supply_tier: null })
      ins.run({ id: 'skip-kas', protocol: 'MPP', source: 'self-registered', price_usd: 60000000, payment_asset: 'KAS', payment_network: 'kaspa:mainnet', supply_tier: null })
      ins.run({ id: 'skip-null-non-tempo', protocol: 'MPP', source: 'mppscan', price_usd: 1000, payment_asset: null, payment_network: 'Stripe', supply_tier: null })
      ins.run({ id: 'skip-source-mpp', protocol: 'MPP', source: 'mpp', price_usd: 10000, payment_asset: 'USDC', payment_network: 'Tempo', supply_tier: null })
      ins.run({ id: 'skip-source-substring', protocol: 'MPP', source: 'not-mppscan', price_usd: 10000, payment_asset: 'USDC', payment_network: 'Tempo', supply_tier: null })
      ins.run({ id: 'skip-x402', protocol: 'x402', source: 'self-registered', price_usd: 10000, payment_asset: 'USDC', payment_network: 'Base', supply_tier: null })
      ins.run({ id: 'skip-decimal', protocol: 'MPP', source: 'mppscan', price_usd: 100.5, payment_asset: 'USDC', payment_network: 'Tempo', supply_tier: null })
      ins.run({ id: 'skip-sub100', protocol: 'MPP', source: 'mppscan', price_usd: 99, payment_asset: 'USDC', payment_network: 'Tempo', supply_tier: null })
      ins.run({ id: 'skip-null-price', protocol: 'MPP', source: 'mppscan', price_usd: null, payment_asset: 'USDC', payment_network: 'Tempo', supply_tier: null })

      assert.equal(MPP_PRICE_CLEANUP_VERSION, '2')
      assert.equal(mppPriceCleanupNeeded(mem), true)

      // Verify EXPLAIN QUERY PLAN uses idx_services_protocol (never full SCAN services)
      const planRows = mem.prepare(`
        EXPLAIN QUERY PLAN
        SELECT id FROM services
        WHERE protocol = 'MPP'
          AND (
            instr(',' || COALESCE(source, '') || ',', ',self-registered,') > 0
            OR instr(',' || COALESCE(source, '') || ',', ',mppscan,') > 0
          )
          AND COALESCE(supply_tier, '') != 'tier1_curated'
          AND (
            payment_asset IN ('USDC', 'USDT', 'USDC.e', 'OUSD', 'pathUSD')
            OR (payment_asset IS NULL AND payment_network = 'Tempo')
          )
          AND price_usd >= 100
          AND price_usd = CAST(price_usd AS INTEGER)
      `).all()
      const planText = planRows.map(r => r.detail).join(' | ')
      assert.ok(planText.includes('idx_services_protocol'), `Expected idx_services_protocol in plan: ${planText}`)
      assert.ok(!/SCAN services\b/.test(planText), `Must not full-scan services: ${planText}`)

      // Run with chunkRows=2 to exercise chunked transactions and yielding
      let pauses = 0
      const r1 = await runMppPriceCleanup(mem, {
        chunkRows: 2,
        pause: async () => { pauses++ },
      })
      assert.equal(r1.updated, 8)
      assert.equal(r1.skipped, false)
      assert.equal(r1.aborted, false)
      assert.ok(pauses >= 3, `expected >= 3 chunk pauses for 7 rows at chunkRows=2, got ${pauses}`)

      const getRow = (id) => mem.prepare('SELECT price_usd, updated_at FROM services WHERE id = ?').get(id)
      assert.equal(getRow('fix-self-usdc').price_usd, 0.01)
      assert.notEqual(getRow('fix-self-usdc').updated_at, '2026-01-01 00:00:00')
      assert.equal(getRow('fix-mppscan-null-tempo').price_usd, 0.001)
      assert.equal(getRow('fix-merged-ousd').price_usd, 0.05)
      assert.equal(getRow('fix-merged-pathusd').price_usd, 0.025)
      assert.equal(getRow('fix-usdt').price_usd, 0.0001)
      assert.equal(getRow('fix-usdce').price_usd, 0.0005)
      assert.equal(getRow('fix-large-idempotent').price_usd, 100)
      // v2 cleanup nulls astronomical (> MAX_PRICE_USD) non-USD price_usd and advances updated_at
      assert.equal(getRow('skip-kas').price_usd, null)
      assert.notEqual(getRow('skip-kas').updated_at, '2026-01-01 00:00:00')

      // Untouched rows kept original price_usd and original updated_at
      for (const [id, expectedPrice] of [
        ['skip-tier1', 10000],
        ['skip-usd', 100],
        ['skip-btc', 1000],
        ['skip-null-non-tempo', 1000],
        ['skip-source-mpp', 10000],
        ['skip-source-substring', 10000],
        ['skip-x402', 10000],
        ['skip-decimal', 100.5],
        ['skip-sub100', 99],
        ['skip-null-price', null],
      ]) {
        const row = getRow(id)
        assert.equal(row.price_usd, expectedPrice, `${id} price_usd must remain untouched`)
        assert.equal(row.updated_at, '2026-01-01 00:00:00', `${id} updated_at must remain untouched`)
      }

      // Marker written -> second run skips cleanly and does NOT double-divide 100000000 -> 100
      assert.equal(
        mem.prepare("SELECT value FROM sync_state WHERE key = 'mpp_price_cleanup_version'").get()?.value,
        MPP_PRICE_CLEANUP_VERSION
      )
      assert.equal(mppPriceCleanupNeeded(mem), false)
      const r2 = await runMppPriceCleanup(mem)
      assert.equal(r2.skipped, true)
      assert.equal(r2.updated, 0)
      assert.equal(getRow('fix-large-idempotent').price_usd, 100, 'must never double-divide across runs')
    } finally {
      mem.close()
    }
  })

  it('honors cooperative shouldAbort() without writing version marker and degrades cleanly on minimal-schema DBs', async () => {
    const mem = createCleanupDb()
    try {
      const ins = mem.prepare(`
        INSERT INTO services (id, name, url, protocol, source, price_usd, payment_asset, payment_network)
        VALUES (?, ?, ?, 'MPP', 'mppscan', 10000, 'USDC', 'Tempo')
      `)
      for (let i = 1; i <= 5; i++) {
        ins.run(`ab-${i}`, `Abort ${i}`, `https://ab-${i}.example/api`)
      }

      let abortNow = false
      const res = await runMppPriceCleanup(mem, {
        chunkRows: 2,
        pause: async () => { abortNow = true },
        shouldAbort: () => abortNow,
      })
      assert.equal(res.aborted, true)
      assert.equal(res.updated, 2)
      assert.equal(
        mem.prepare("SELECT value FROM sync_state WHERE key = 'mpp_price_cleanup_version'").get(),
        undefined,
        'aborted cleanup must NOT write mpp_price_cleanup_version marker'
      )
      assert.equal(mppPriceCleanupNeeded(mem), true)

      // Resuming after abort finishes remaining 3 rows and writes marker
      const res2 = await runMppPriceCleanup(mem, { chunkRows: 2 })
      assert.equal(res2.aborted, false)
      assert.equal(res2.updated, 3)
      assert.equal(mppPriceCleanupNeeded(mem), false)
    } finally {
      mem.close()
    }

    // Minimal fixture DB missing sync_state
    const noSyncState = new Database(':memory:')
    try {
      noSyncState.exec('CREATE TABLE services (id TEXT PRIMARY KEY, protocol TEXT)')
      assert.equal(mppPriceCleanupNeeded(noSyncState), false)
      const r = await runMppPriceCleanup(noSyncState)
      assert.equal(r.skipped, true)
      assert.equal(r.updated, 0)
    } finally {
      noSyncState.close()
    }

    // Minimal fixture DB missing required services columns (e.g., supply_tier)
    const missingCols = new Database(':memory:')
    try {
      missingCols.exec('CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE services (id TEXT PRIMARY KEY, protocol TEXT);')
      assert.equal(mppPriceCleanupNeeded(missingCols), false)
      const r = await runMppPriceCleanup(missingCols)
      assert.equal(r.skipped, true)
      assert.equal(r.updated, 0)
    } finally {
      missingCols.close()
    }
  })

  it('runDeferredBootTasks runs MPP price cleanup while preserving exact return keys', async () => {
    const mem = createCleanupDb()
    try {
      mem.prepare(`
        INSERT INTO services (id, name, url, protocol, source, price_usd, payment_asset, payment_network)
        VALUES ('boot-mpp-1', 'Boot MPP', 'https://boot-mpp.example/api', 'MPP', 'self-registered', 50000, 'USDC', 'Tempo')
      `).run()

      const bootRes = await runDeferredBootTasks(mem)
      assert.deepEqual(Object.keys(bootRes).sort(), ['diagnostics', 'vacuumSteps', 'verifiedSync'])
      assert.equal(mem.prepare("SELECT price_usd FROM services WHERE id = 'boot-mpp-1'").get().price_usd, 0.05)
      assert.equal(
        mem.prepare("SELECT value FROM sync_state WHERE key = 'mpp_price_cleanup_version'").get()?.value,
        MPP_PRICE_CLEANUP_VERSION
      )
    } finally {
      mem.close()
    }
  })
})
