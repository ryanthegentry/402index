// Routes read background caches and never compute stats in the request path (2026-12-01).
// This file turns the caches on (the npm test script sets their TTLs to 0) before the app loads;
// node --test runs each file in its own process, so the override stays here.

process.env.HOMEPAGE_STATS_TTL_MS = '600000'
process.env.HEALTH_CACHE_TTL_MS = '600000'

import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'

let BASE, stopServer, db, pages, health

before(async () => {
  const srv = await import('./helpers/server.js')
  stopServer = srv.stopServer
  BASE = await srv.startServer()
  db = (await import('../src/db.js')).default
  pages = await import('../src/routes/pages.js')
  health = await import('../src/routes/api/health.js')
  db.prepare(`INSERT OR REPLACE INTO services (id, name, url, protocol, source, status, health_status, hostname, category)
    VALUES ('elbr-1', 'elbr-1', 'https://elbr.example.test/x', 'L402', 'satring', 'active', 'healthy', 'elbr.example.test', 'data/weather')`).run()
  db.prepare(`INSERT OR REPLACE INTO services (id, name, url, protocol, source, status, health_status, hostname, category)
    VALUES ('elbr-mpp-1', 'elbr-mpp-1', 'https://mpp-solo.example.test/1', 'MPP', 'mpp', 'active', 'healthy', 'mpp-solo.example.test', 'ai/mpp-only')`).run()
  db.prepare(`INSERT OR REPLACE INTO services (id, name, url, protocol, source, status, health_status, hostname, category)
    VALUES ('elbr-mpp-2', 'elbr-mpp-2', 'https://mpp-solo.example.test/2', 'MPP', 'mpp', 'active', 'healthy', 'mpp-solo.example.test', 'ai/mpp-only')`).run()
  db.prepare(`INSERT OR REPLACE INTO services (id, name, url, protocol, source, status, health_status, hostname, category)
    VALUES ('elbr-x402-1', 'elbr-x402-1', 'https://x402-solo.example.test/1', 'x402', 'bazaar', 'active', 'healthy', 'x402-solo.example.test', 'data/x402-only')`).run()
  db.prepare(`INSERT OR REPLACE INTO services (id, name, url, protocol, source, status, health_status, hostname, category)
    VALUES ('elbr-x402-2', 'elbr-x402-2', 'https://x402-solo.example.test/2', 'x402', 'bazaar', 'active', 'healthy', 'x402-solo.example.test', 'data/x402-only')`).run()
})
after(async () => {
  db.prepare("DELETE FROM services WHERE id LIKE 'elbr-%'").run()
  await stopServer()
})

describe('before the first background refresh', () => {
  it('GET / renders the loading placeholder, uncached', async () => {
    const r = await fetch(`${BASE}/`)
    assert.equal(r.status, 200)
    assert.equal(r.headers.get('cache-control'), 'no-store')
    const html = await r.text()
    assert.ok(html.includes('Ecosystem stats are loading'))
  })

  it('HEAD / answers too', async () => {
    const r = await fetch(`${BASE}/`, { method: 'HEAD' })
    assert.equal(r.status, 200)
  })

  it('/api/v1/health answers 200 with the same fields, counts null', async () => {
    const r = await fetch(`${BASE}/api/v1/health`)
    assert.equal(r.status, 200)
    const body = await r.json()
    assert.equal(body.status, 'ok')
    assert.equal(body.total_endpoints, null)
    assert.equal(body.stats_computed_at, null)
    for (const k of ['distinct_providers', 'by_protocol', 'by_health', 'vec_indexed', 'last_health_check_run', 'embedding_circuit']) {
      assert.ok(k in body, `field ${k} present`)
    }
  })

  it('/stats, /stats-dev and /opportunities serve a 200 loading page, not cached', async () => {
    for (const path of ['/stats', '/stats-dev', '/opportunities']) {
      const r = await fetch(`${BASE}${path}`)
      assert.equal(r.status, 200, path)
      assert.equal(r.headers.get('retry-after'), '30', path)
      assert.equal(r.headers.get('cache-control'), 'no-store', path)
      assert.match(await r.text(), /Stats are loading/, path)
    }
  })

  it('/directory serves no-store while categoriesCache is warming up', async () => {
    const r = await fetch(`${BASE}/directory`)
    assert.equal(r.status, 200)
    assert.equal(r.headers.get('cache-control'), 'no-store')
  })

  it('/api/v1/opportunities answers 503 with Retry-After', async () => {
    const r = await fetch(`${BASE}/api/v1/opportunities`)
    assert.equal(r.status, 503)
    assert.equal(r.headers.get('retry-after'), '30')
  })

  it('/api/v1/categories answers 200 with an empty tree (the homepage fetches it on load)', async () => {
    const r = await fetch(`${BASE}/api/v1/categories`)
    assert.equal(r.status, 200)
    assert.equal(r.headers.get('retry-after'), '30')
    assert.equal(r.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await r.json(), { categories: {}, computing: true })
  })

  it('/sitemap.xml and /sitemap-services-1.xml return 503 with Retry-After while warming up; invalid shard pages return 404; /sitemap-core.xml returns 200', async () => {
    for (const path of ['/sitemap.xml', '/sitemap-services-1.xml']) {
      const r = await fetch(`${BASE}${path}`)
      assert.equal(r.status, 503, path)
      assert.equal(r.headers.get('retry-after'), '30', path)
      assert.equal(r.headers.get('cache-control'), 'no-store', path)
    }
    for (const bad of ['/sitemap-services-0.xml', '/sitemap-services-1a.xml']) {
      const r = await fetch(`${BASE}${bad}`)
      assert.equal(r.status, 404, bad)
    }
    const core = await fetch(`${BASE}/sitemap-core.xml`)
    assert.equal(core.status, 200)
    assert.match(core.headers.get('content-type'), /application\/xml/)
  })

  it('/llms.txt serves no-store while warming up and /llms-full.txt serves cached static markdown', async () => {
    const llms = await fetch(`${BASE}/llms.txt`)
    assert.equal(llms.status, 200)
    assert.match(llms.headers.get('content-type'), /text\/markdown/)
    assert.equal(llms.headers.get('cache-control'), 'no-store')
    assert.match(await llms.text(), /endpoint counts are being computed/)

    const full = await fetch(`${BASE}/llms-full.txt`)
    assert.equal(full.status, 200)
    assert.match(full.headers.get('content-type'), /text\/markdown/)
    assert.equal(full.headers.get('cache-control'), 'public, max-age=3600, stale-while-revalidate=300')
    assert.ok((await full.text()).includes('/api/v2/discover'))
  })
})

describe('after the background refresh', () => {
  before(async () => {
    await Promise.all([
      pages.homepageCache.refresh(), pages.statsPageCache.refresh(), pages.opportunitiesCache.refresh(),
      pages.sitemapCache.refresh(),
      health.healthStatsCache.refresh(), health.categoriesCache.refresh(),
    ])
  })

  it('GET / shows the cached counts with the normal cache header', async () => {
    const r = await fetch(`${BASE}/`)
    assert.equal(r.headers.get('cache-control'), 'public, max-age=300, stale-while-revalidate=300')
    const html = await r.text()
    const { stats } = pages.homepageCache.get().value
    assert.ok(stats.totalIndexed >= 1)
    assert.ok(html.includes('Endpoints Indexed'))
    assert.ok(!html.includes('Ecosystem stats are loading'))
    assert.ok(html.includes(`(${stats.totalIndexed.toLocaleString('en-US')} endpoints)`))
  })

  it('a request does not run the stats SQL', async () => {
    const before = pages.homepageCache.get()
    db.prepare(`INSERT OR REPLACE INTO services (id, name, url, protocol, source, status, hostname)
      VALUES ('elbr-2', 'elbr-2', 'https://elbr2.example.test/x', 'L402', 'satring', 'active', 'elbr2.example.test')`).run()
    await fetch(`${BASE}/`)
    const h = await (await fetch(`${BASE}/api/v1/health`)).json()
    assert.equal(pages.homepageCache.get(), before, 'homepage cache entry unchanged')
    assert.equal(h.total_endpoints, before.value.stats.totalIndexed, 'health still serves the refreshed count')
    assert.ok(h.stats_computed_at)
  })

  it('llms.txt, /stats, /opportunities and categories serve from cache', async () => {
    const llms = await (await fetch(`${BASE}/llms.txt`)).text()
    assert.match(llms, /Currently indexing: \d+ endpoints \(\d+ L402, \d+ x402, \d+ MPP\)/)
    assert.equal((await fetch(`${BASE}/stats`)).status, 200)
    assert.equal((await fetch(`${BASE}/opportunities`)).status, 200)
    const api = await (await fetch(`${BASE}/api/v1/opportunities?protocol=L402`)).json()
    assert.ok(Array.isArray(api.opportunities))
    const cats = await (await fetch(`${BASE}/api/v1/categories`)).json()
    assert.ok(cats.categories.data)
  })

  it('sitemap index, sitemap shard, and MPP-filtered opportunities serve distinct cached data', async () => {
    const idxRes = await fetch(`${BASE}/sitemap.xml`)
    assert.equal(idxRes.status, 200)
    const idxXml = await idxRes.text()
    assert.ok(idxXml.includes('<sitemapindex'))
    assert.ok(idxXml.includes('sitemap-services-1.xml'))

    const shardRes = await fetch(`${BASE}/sitemap-services-1.xml`)
    assert.equal(shardRes.status, 200)
    const shardXml = await shardRes.text()
    assert.ok(shardXml.includes('elbr-1'))

    const mppCached = pages.getCachedOpportunities('MPP')
    const x402Cached = pages.getCachedOpportunities('x402')
    assert.ok(Array.isArray(mppCached) && mppCached.some(o => o.category === 'ai/mpp-only'))
    assert.ok(!mppCached.some(o => o.category === 'data/x402-only'))
    assert.ok(Array.isArray(x402Cached) && x402Cached.some(o => o.category === 'data/x402-only'))
    assert.ok(!x402Cached.some(o => o.category === 'ai/mpp-only'))

    const apiMpp = await (await fetch(`${BASE}/api/v1/opportunities?protocol=MPP`)).json()
    assert.ok(apiMpp.opportunities.some(o => o.category === 'ai/mpp-only'))
    assert.ok(!apiMpp.opportunities.some(o => o.category === 'data/x402-only'))

    const pageMpp = await (await fetch(`${BASE}/opportunities?protocol=MPP`)).text()
    assert.ok(pageMpp.includes('ai/mpp-only'))
    assert.ok(!pageMpp.includes('data/x402-only'))
    assert.ok(pageMpp.includes('<option value="MPP" selected>MPP</option>'))
  })
})
