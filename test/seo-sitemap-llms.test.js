import { describe, it, before, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { withQuarantineSchema } from './helpers/test-db.js'
import { homePage } from '../src/views/home.js'
import { generateHandlerTests } from '../scripts/generate-handler-tests.js'
import { createStatsCache, stopStatsCaches } from '../src/services/stats-cache.js'
import { shutdown, resetShutdownState } from '../src/scheduler.js'

function createSitemapTestDb() {
  const mem = new Database(':memory:')
  mem.exec(`
    CREATE TABLE services (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT 'Svc',
      url TEXT NOT NULL DEFAULT 'https://example.test/api',
      protocol TEXT NOT NULL DEFAULT 'L402',
      source TEXT DEFAULT 'satring',
      status TEXT DEFAULT 'active',
      is_template INTEGER DEFAULT 0,
      is_demo INTEGER DEFAULT 0,
      provider_deleted INTEGER DEFAULT 0,
      hostname TEXT DEFAULT 'example.test',
      supply_tier TEXT,
      featured INTEGER DEFAULT 0,
      domain_verified INTEGER DEFAULT 0,
      updated_at TEXT DEFAULT '2026-12-30 12:00:00'
    )
  `)
  withQuarantineSchema(mem)
  return mem
}

function insertSitemapRow(mem, overrides) {
  const row = {
    id: 'svc-1',
    name: 'Service',
    url: 'https://example.test/1',
    protocol: 'L402',
    source: 'satring',
    status: 'active',
    is_template: 0,
    is_demo: 0,
    provider_deleted: 0,
    hostname: 'example.test',
    supply_tier: null,
    featured: 0,
    domain_verified: 0,
    updated_at: '2026-12-30 12:00:00',
    ...overrides,
  }
  mem.prepare(`
    INSERT INTO services (id, name, url, protocol, source, status, is_template, is_demo, provider_deleted, hostname, supply_tier, featured, domain_verified, updated_at)
    VALUES (@id, @name, @url, @protocol, @source, @status, @is_template, @is_demo, @provider_deleted, @hostname, @supply_tier, @featured, @domain_verified, @updated_at)
  `).run(row)
}

describe('WS7-3: /directory crawlability and single-quote XSS protection', () => {
  it('renders semantic <a href="/service/..." class="svc-name"> and XSS-safe data-href onclick', () => {
    const evilId = "bad'id\"<&>"
    const html = homePage({
      services: [{
        id: evilId,
        name: 'Evil Service',
        url: 'https://example.test/evil',
        protocol: 'MPP',
        price_usd: 0.01,
        category: 'ai',
        health_status: 'healthy',
        latency_p50_ms: 42,
        source: 'mpp',
      }],
      total: 1,
      limit: 50,
      offset: 0,
      filters: {},
      stats: { verified: 1, totalIndexed: 1, healthy: 1, degraded: 0, down: 0, unknown: 0 },
      categories: [],
    })

    const expectedHref = `/service/${encodeURIComponent(evilId)}`
    assert.ok(html.includes(`<a href="${expectedHref}" class="svc-name">Evil Service`), 'must render semantic link with class svc-name')
    assert.ok(html.includes(`data-href="${expectedHref}"`), 'tr must store encoded service href in data-href')

    const trMatch = html.match(/<tr[^>]*onclick="([^"]+)"/)
    assert.ok(trMatch, 'tr must have double-quoted onclick handler')
    const onclick = trMatch[1]
    assert.ok(!onclick.includes("bad'id"), 'must not interpolate s.id into onclick')
    assert.ok(onclick.includes('this.dataset.href'), 'onclick must read this.dataset.href')
    assert.ok(onclick.includes("event.target.closest('a,button')"), 'onclick must guard nested a/button clicks')
    assert.ok(onclick.includes('event.metaKey') && onclick.includes('event.ctrlKey') && onclick.includes('event.shiftKey') && onclick.includes('event.altKey'), 'onclick must guard modifier keys')
  })

  it('remains compatible with scripts/generate-handler-tests.js for tr[onclick]', () => {
    const cases = generateHandlerTests()
    const rowCase = cases.find(c => c.file === 'home.js' && c.selector === 'tr[onclick]')
    assert.ok(rowCase, 'generateHandlerTests must detect tr[onclick] in home.js')
    assert.equal(rowCase.route, '/directory')
    assert.ok(rowCase.handler.includes('location.href'), 'handler must retain location.href for handler-smoke navigation check')
  })
})

describe('WS7-3: computeSitemapEntries SQLite ordering, filtering, and shutdown safety', () => {
  it('orders tier1_curated -> featured/exclusive -> other (including NULL) -> domain_verified DESC -> id ASC', async () => {
    const { computeSitemapEntries, SITEMAP_SHARD_SIZE } = await import('../src/routes/pages.js')
    const { runStepsSync } = await import('../src/services/stats-cache.js')
    assert.equal(SITEMAP_SHARD_SIZE, 5000)

    const mem = createSitemapTestDb()
    // Seed deliberately out of order across all 6 buckets + excluded rows
    insertSitemapRow(mem, { id: 'null-unver-b', supply_tier: null, featured: 0, source: 'bazaar', domain_verified: 0 })
    insertSitemapRow(mem, { id: 'null-unver-a', supply_tier: null, featured: 0, source: 'bazaar', domain_verified: 0 })
    insertSitemapRow(mem, { id: 'null-ver', supply_tier: null, featured: 0, source: 'bazaar', domain_verified: 1 })
    insertSitemapRow(mem, { id: 'excl-unver', supply_tier: null, featured: 0, source: 'satring,exclusive', domain_verified: 0 })
    insertSitemapRow(mem, { id: 'feat-ver', supply_tier: 'tier2', featured: 1, source: 'satring', domain_verified: 1 })
    insertSitemapRow(mem, { id: 'curated-unver', supply_tier: 'tier1_curated', featured: 0, source: 'satring', domain_verified: 0 })
    insertSitemapRow(mem, { id: 'curated-ver-b', supply_tier: 'tier1_curated', featured: 0, source: 'satring', domain_verified: 1 })
    insertSitemapRow(mem, { id: 'curated-ver-a', supply_tier: 'tier1_curated', featured: 0, source: 'satring', domain_verified: 1 })

    // Excluded rows
    insertSitemapRow(mem, { id: 'excl-tpl', is_template: 1, supply_tier: 'tier1_curated' })
    insertSitemapRow(mem, { id: 'excl-demo', is_demo: 1, supply_tier: 'tier1_curated' })
    insertSitemapRow(mem, { id: 'excl-retired', status: 'retired', supply_tier: 'tier1_curated' })
    insertSitemapRow(mem, { id: 'excl-pending', status: 'pending' })
    insertSitemapRow(mem, { id: 'excl-deleted', provider_deleted: 1 })
    insertSitemapRow(mem, { id: 'excl-quar', hostname: 'bad.example.test' })
    mem.prepare("INSERT INTO quarantined_hosts (hostname, state) VALUES ('bad.example.test', 'quarantined')").run()

    // Chunk size 2 ensures multi-chunk rowid iteration and yields
    const result = runStepsSync(computeSitemapEntries(mem, { chunkRows: 2 }))
    assert.deepEqual(result.entries.map(e => e.id), [
      'curated-ver-a',
      'curated-ver-b',
      'curated-unver',
      'feat-ver',
      'excl-unver',
      'null-ver',
      'null-unver-a',
      'null-unver-b',
    ])
    assert.equal(result.totalPages, 1)
    mem.close()
  })

  it('stops cleanly without throwing when database is closed (database.open === false)', async () => {
    const { computeSitemapEntries } = await import('../src/routes/pages.js')
    const { runStepsSync } = await import('../src/services/stats-cache.js')
    const mem = createSitemapTestDb()
    mem.close()
    const result = runStepsSync(computeSitemapEntries(mem))
    assert.deepEqual(result, { entries: [], totalPages: 0 })
  })

  it('computes multiple shards when catalog exceeds SITEMAP_SHARD_SIZE', async () => {
    const { computeSitemapEntries, SITEMAP_SHARD_SIZE } = await import('../src/routes/pages.js')
    const { runStepsSync } = await import('../src/services/stats-cache.js')
    const mem = createSitemapTestDb()
    const ins = mem.prepare(`
      INSERT INTO services (id, name, url, protocol, source, status, is_template, is_demo, provider_deleted, hostname, updated_at)
      VALUES (?, 'Svc', 'https://example.test/api', 'x402', 'bazaar', 'active', 0, 0, 0, 'example.test', '2026-12-30 00:00:00')
    `)
    const total = SITEMAP_SHARD_SIZE + 2
    mem.transaction(() => {
      for (let i = 0; i < total; i++) {
        ins.run(`id-${String(i).padStart(5, '0')}`)
      }
    })()
    const result = runStepsSync(computeSitemapEntries(mem, { chunkRows: 2000 }))
    assert.equal(result.entries.length, total)
    assert.equal(result.totalPages, 2)
    assert.equal(result.entries[0].id, 'id-00000')
    assert.equal(result.entries[total - 1].id, `id-${String(total - 1).padStart(5, '0')}`)
    mem.close()
  })
})

describe('WS7-3: HTTP /sitemap*, /llms.txt, and /llms-full.txt', () => {
  let BASE, stopServer, db

  before(async () => {
    const srv = await import('./helpers/server.js')
    stopServer = srv.stopServer
    BASE = await srv.startServer()
    db = (await import('../src/db.js')).default
  })

  after(async () => {
    db.prepare("DELETE FROM services WHERE id LIKE 'ws73-%'").run()
    await stopServer()
  })

  it('GET /sitemap-core.xml returns 200 application/xml with all 10 static URLs', async () => {
    const res = await fetch(`${BASE}/sitemap-core.xml`)
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type'), /application\/xml/)
    assert.equal(res.headers.get('cache-control'), 'public, max-age=3600, stale-while-revalidate=300')
    const xml = await res.text()
    assert.ok(xml.includes('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'))
    for (const path of ['/', '/directory', '/stats', '/about', '/api-docs', '/verify', '/opportunities', '/SKILL.md', '/llms.txt', '/llms-full.txt']) {
      assert.ok(xml.includes(`<loc>https://402index.io${path}</loc>`), `sitemap-core.xml missing ${path}`)
    }
  })

  it('empty catalog: /sitemap.xml lists only sitemap-core.xml and /sitemap-services-1.xml returns 404', async () => {
    const existing = db.prepare('SELECT id FROM services').all()
    if (existing.length > 0) {
      // Mark all rows temporarily retired so 0 listed rows match, then restore
      db.prepare("UPDATE services SET status = 'retired'").run()
    }
    try {
      const idxRes = await fetch(`${BASE}/sitemap.xml`)
      assert.equal(idxRes.status, 200)
      assert.match(idxRes.headers.get('content-type'), /application\/xml/)
      assert.equal(idxRes.headers.get('cache-control'), 'public, max-age=3600, stale-while-revalidate=300')
      const idxXml = await idxRes.text()
      assert.ok(idxXml.includes('<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'))
      assert.ok(idxXml.includes('<loc>https://402index.io/sitemap-core.xml</loc>'))
      assert.ok(!idxXml.includes('sitemap-services-1.xml'), 'empty catalog must not list shard 1')

      const shardRes = await fetch(`${BASE}/sitemap-services-1.xml`)
      assert.equal(shardRes.status, 404)
    } finally {
      if (existing.length > 0) {
        db.prepare("UPDATE services SET status = 'active'").run()
      }
    }
  })

  it('populated catalog: /sitemap.xml indexes shards, /sitemap-services-1.xml escapes XML & rejects invalid pages', async () => {
    db.prepare(`
      INSERT OR REPLACE INTO services (id, name, url, protocol, source, status, is_template, is_demo, provider_deleted, hostname, supply_tier, domain_verified, updated_at)
      VALUES
        ('ws73-a&''b', 'Special Chars', 'https://special.example.test/1', 'MPP', 'mpp', 'active', 0, 0, 0, 'special.example.test', 'tier1_curated', 1, '2026-12-30 09:00:00'),
        ('ws73-plain', 'Plain Service', 'https://plain.example.test/2', 'L402', 'satring', 'active', 0, 0, 0, 'plain.example.test', NULL, 0, '2026-12-29 08:00:00')
    `).run()

    const idxRes = await fetch(`${BASE}/sitemap.xml`)
    assert.equal(idxRes.status, 200)
    const idxXml = await idxRes.text()
    assert.ok(idxXml.includes('<sitemapindex'))
    assert.ok(idxXml.includes('<loc>https://402index.io/sitemap-core.xml</loc>'))
    assert.ok(idxXml.includes('<loc>https://402index.io/sitemap-services-1.xml</loc>'))

    const shardRes = await fetch(`${BASE}/sitemap-services-1.xml`)
    assert.equal(shardRes.status, 200)
    assert.match(shardRes.headers.get('content-type'), /application\/xml/)
    assert.equal(shardRes.headers.get('cache-control'), 'public, max-age=3600, stale-while-revalidate=300')
    const shardXml = await shardRes.text()
    assert.ok(shardXml.includes('<urlset'))
    assert.ok(shardXml.includes('<loc>https://402index.io/service/ws73-a%26&apos;b</loc>'), 'service id must be URL-encoded and XML-escaped')
    assert.ok(shardXml.includes('<lastmod>2026-12-30</lastmod>'))

    // tier1_curated row must appear before NULL supply_tier row
    const curatedIdx = shardXml.indexOf('ws73-a%26&apos;b')
    const plainIdx = shardXml.indexOf('ws73-plain')
    assert.ok(curatedIdx !== -1 && plainIdx !== -1 && curatedIdx < plainIdx, 'tier1_curated must precede supply_tier NULL')

    // Invalid shard pages must return 404
    for (const bad of ['0', '-1', '01', '1.5', '1a', 'abc', '99999999999999999999999', '999']) {
      const r = await fetch(`${BASE}/sitemap-services-${bad}.xml`)
      assert.equal(r.status, 404, `expected 404 for /sitemap-services-${bad}.xml`)
    }
  })

  it('GET /llms.txt serves text/markdown with v2/routing/register docs, /llms-full.txt link, and preserved fields', async () => {
    const res = await fetch(`${BASE}/llms.txt`)
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type'), /text\/markdown/)
    assert.equal(res.headers.get('cache-control'), 'public, max-age=3600, stale-while-revalidate=300')
    const text = await res.text()

    assert.match(text, /Currently indexing: \d+ endpoints \(\d+ L402, \d+ x402, \d+ MPP\)/)
    assert.ok(text.includes('API_SPEC: https://402index.io/api/v1/openapi.json'))
    assert.ok(text.includes('API_DOCS_MD: https://402index.io/api/v1/docs.md'))
    assert.ok(text.includes('/llms-full.txt'))
    assert.ok(text.includes('/api/v2/discover'))
    assert.ok(text.includes('/api/v1/capabilities/:slug/routes'))
    assert.ok(text.includes('/api/v1/services/:id/fallbacks'))
    assert.ok(!text.includes('Register an L402 endpoint'), 'register description must not be L402-only')
    assert.match(text, /POST \/api\/v1\/register.*L402.*x402.*MPP/)

    // Track 2D v1 docs refresh checks on /llms.txt
    for (const token of [
      'discover_services',
      '?cursor=',
      '2000',
      '/api/v1/catalog.jsonl.gz',
      'l402_gateway_unavailable',
      '503',
      '<l402:endpoint>',
      '<l402:protocol>',
      '<l402:price>',
    ]) {
      assert.ok(text.includes(token), `/llms.txt missing ${token}`)
    }
    assert.equal(text.includes('10000'), false, '/llms.txt must not advertise stale 10000 offset cap')
    assert.equal(text.includes('l402:service'), false, '/llms.txt must not reference nonexistent l402:service namespace')
  })

  it('GET /llms-full.txt serves static text/markdown with exact runtime parameters and examples', async () => {
    const res = await fetch(`${BASE}/llms-full.txt`)
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type'), /text\/markdown/)
    assert.equal(res.headers.get('cache-control'), 'public, max-age=3600, stale-while-revalidate=300')
    const text = await res.text()

    for (const token of [
      '/api/v2/discover',
      'discover_services',
      'max_price_usd',
      'min_reliability',
      'include_templates',
      'capability',
      '/api/v1/capabilities/:slug/routes',
      '/api/v1/services/:id/fallbacks',
      'POST /api/v1/register',
      'L402',
      'x402',
      'MPP',
      '?cursor=',
      '2000',
      '/api/v1/catalog.jsonl.gz',
      'l402_gateway_unavailable',
      '503',
      '<l402:endpoint>',
      '<l402:protocol>',
      '<l402:price>',
    ]) {
      assert.ok(text.includes(token), `/llms-full.txt missing ${token}`)
    }
    assert.equal(text.includes('10000'), false, '/llms-full.txt must not advertise stale 10000 offset cap')
    assert.equal(text.includes('l402:service'), false, '/llms-full.txt must not reference nonexistent l402:service namespace')
  })

  it('GET /SKILL.md serves refreshed v1 discovery + direct-pay docs without v2 gateway leakage', async () => {
    const res = await fetch(`${BASE}/SKILL.md`)
    assert.equal(res.status, 200)
    const text = await res.text()

    for (const token of [
      '/api/v2/discover',
      'discover_services',
      '?cursor=',
      '2000',
      '/api/v1/catalog.jsonl.gz',
      'l402_gateway_unavailable',
      '503',
      '<l402:endpoint>',
      '<l402:protocol>',
      '<l402:price>',
    ]) {
      assert.ok(text.includes(token), `root SKILL.md missing ${token}`)
    }
    assert.equal(text.includes('10000'), false, 'root SKILL.md must not advertise stale 10000 offset cap')

    // Also verify live HTTP /api/v1/openapi.json advertises 2000
    const oaRes = await fetch(`${BASE}/api/v1/openapi.json`)
    assert.equal(oaRes.status, 200)
    const oa = await oaRes.json()
    const offsetParam = oa.paths['/api/v1/services'].get.parameters.find(p => p.name === 'offset')
    assert.equal(offsetParam.schema.maximum, 2000)
    assert.match(offsetParam.description, /max 2000\b/)
    assert.match(oa.paths['/api/v1/services'].get.responses['400'].description, /max 2000\b/)
    assert.equal(text.includes('l402:service'), false, 'root SKILL.md must not reference l402:service')
    assert.equal(text.includes('npx 402index init'), false, 'root SKILL.md must remain strictly v1 (no npx 402index init)')
    assert.equal(text.includes('/console'), false, 'root SKILL.md must remain strictly v1 (no /console)')
    assert.equal(text.includes('https://402index.io/mcp'), false, 'root SKILL.md must remain strictly v1 (no remote /mcp)')
  })
})

describe('WS7-3: stopStatsCaches() and scheduler shutdown()', () => {
  afterEach(() => {
    resetShutdownState()
  })

  it('stopStatsCaches() stops timers on registered caches and shutdown() invokes it', async () => {
    let calls = 0
    const cache = createStatsCache({
      name: 'ws73-test-stop',
      compute: () => { calls++; return { ok: true } },
      ttlMs: 60_000,
      initialDelayMs: 30,
    })

    assert.equal(cache.start({ delayMs: 30 }), true)
    assert.equal(cache.start({ delayMs: 30 }), false, 'already started')

    await shutdown(null, 'SIGTERM', {
      exit: () => {},
      timeoutMs: 2000,
      pollIntervalMs: 10,
      isHealthRunning: () => false,
      isGraphSyncRunning: () => false,
      isJanitorRunning: () => false,
      isCuratedClaimCheckRunning: () => false,
      closeGraphStore: async () => {},
    })

    // After shutdown() calls stopStatsCaches(), timers are cleared so start() returns true again
    // and the scheduled timer does not fire.
    await new Promise(r => setTimeout(r, 60))
    assert.equal(calls, 0, 'stopped cache timer must not fire after shutdown')
    assert.equal(cache.start({ delayMs: 60_000 }), true, 'cache should be stopped so start() succeeds again')
    stopStatsCaches()
    assert.equal(cache.start({ delayMs: 60_000 }), true, 'stopStatsCaches() stops all registered caches')
    cache.stop()
  })
})
