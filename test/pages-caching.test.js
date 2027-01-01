// Tests for HTML/feed route Cache-Control headers, categoriesCache reuse on /directory,
// and statsPageCache backing on /stats-dev (#557).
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

  pages.statsPageCache.reset()
  health.categoriesCache.reset()

  const ins = db.prepare(`
    INSERT OR REPLACE INTO services
      (id, name, url, protocol, source, status, health_status, hostname, category, reliability_score, latency_p50_ms, is_template, is_demo)
    VALUES (?, ?, ?, ?, ?, 'active', 'healthy', ?, ?, ?, ?, 0, 0)
  `)
  ins.run('pc-1', 'Alpha Weather', 'https://alpha.example.test/weather', 'L402', 'satring', 'alpha.example.test', 'data/weather', 95, 120)
  ins.run('pc-2', 'Alpha Geo', 'https://alpha.example.test/geo', 'L402', 'satring', 'alpha.example.test', 'data/geo', 90, 140)
  ins.run('pc-3', 'Beta AI', 'https://beta.example.test/chat', 'MPP', 'mpp', 'beta.example.test', 'ai', 98, 210)
})

after(async () => {
  db.prepare("DELETE FROM services WHERE id LIKE 'pc-%'").run()
  await stopServer()
})

describe('flattenCategoryTree (#557)', () => {
  it('flattens top and top/sub entries sorted by count DESC, category ASC', () => {
    const tree = {
      data: {
        total: 5,
        subcategories: {
          weather: { total: 3 },
          geo: { total: 2 },
        },
      },
      ai: {
        total: 3,
        subcategories: {
          llm: { total: 2 },
          audio: { total: 1 },
        },
      },
    }
    const flat = health.flattenCategoryTree(tree)
    assert.deepEqual(flat, [
      { category: 'data', count: 5 },
      { category: 'ai', count: 3 },
      { category: 'data/weather', count: 3 },
      { category: 'ai/llm', count: 2 },
      { category: 'data/geo', count: 2 },
      { category: 'ai/audio', count: 1 },
    ])
    assert.deepEqual(health.flattenCategoryTree(null), [])
    assert.deepEqual(health.flattenCategoryTree({}), [])
  })
})

describe('HTML and feed Cache-Control and cache backing (#557)', () => {
  it('GET /directory emits Cache-Control: no-store when categoriesCache is cold without running GROUP BY category', async () => {
    health.categoriesCache.reset()
    let sawGroupBy = false
    const origPrepare = db.prepare.bind(db)
    db.prepare = (sql, ...rest) => {
      if (typeof sql === 'string' && /GROUP\s+BY\s+category/i.test(sql)) {
        sawGroupBy = true
      }
      return origPrepare(sql, ...rest)
    }
    try {
      const res = await fetch(`${BASE}/directory`)
      assert.equal(res.status, 200)
      assert.equal(res.headers.get('cache-control'), 'no-store')
      assert.equal(sawGroupBy, false, '/directory must not run a GROUP BY category query on the request path')
      const html = await res.text()
      assert.ok(html.includes('All categories'))
      assert.ok(!html.includes('value="data/weather"'), 'cold categoriesCache renders empty category list')
    } finally {
      db.prepare = origPrepare
    }
  })

  it('GET /directory emits public, max-age=60, stale-while-revalidate=300 and flattened options when warm (zero GROUP BY)', async () => {
    await health.categoriesCache.refresh()
    let sawGroupBy = false
    const origPrepare = db.prepare.bind(db)
    db.prepare = (sql, ...rest) => {
      if (typeof sql === 'string' && /GROUP\s+BY\s+category/i.test(sql)) {
        sawGroupBy = true
      }
      return origPrepare(sql, ...rest)
    }
    try {
      const res = await fetch(`${BASE}/directory`)
      assert.equal(res.status, 200)
      assert.equal(res.headers.get('cache-control'), 'public, max-age=60, stale-while-revalidate=300')
      assert.equal(sawGroupBy, false, '/directory must not run GROUP BY category when warm')
      const html = await res.text()
      assert.ok(html.includes('value="data"'), 'should include top-level category option')
      assert.ok(html.includes('value="data/weather"'), 'should include subcategory option')
      assert.ok(html.includes('value="ai"'), 'should include ai category option')
    } finally {
      db.prepare = origPrepare
    }
  })

  it('GET /service/:id emits public cache header on 200 and no-store on 404', async () => {
    const ok = await fetch(`${BASE}/service/pc-1`)
    assert.equal(ok.status, 200)
    assert.equal(ok.headers.get('cache-control'), 'public, max-age=60, stale-while-revalidate=300')

    const miss = await fetch(`${BASE}/service/nonexistent-service-id-557`)
    assert.equal(miss.status, 404)
    assert.equal(miss.headers.get('cache-control'), 'no-store')
  })

  it('GET /feed.xml emits public, max-age=120, stale-while-revalidate=300', async () => {
    const res = await fetch(`${BASE}/feed.xml`)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('cache-control'), 'public, max-age=120, stale-while-revalidate=300')
    assert.match(res.headers.get('content-type') || '', /application\/rss\+xml/)
  })

  it('GET /stats-dev serves loading page with no-store while cold, and cached statsPage with public Cache-Control when warm', async () => {
    pages.statsPageCache.reset()
    const cold = await fetch(`${BASE}/stats-dev`)
    assert.equal(cold.status, 200)
    assert.equal(cold.headers.get('cache-control'), 'no-store')
    assert.equal(cold.headers.get('retry-after'), '30')
    assert.match(await cold.text(), /Stats are loading/)

    await pages.statsPageCache.refresh()
    const entry = pages.statsPageCache.get()
    assert.ok(entry?.value?.scoreboard, 'statsPageCache must include scoreboard')

    // Ensure /stats-dev hits zero SQL queries on warm cache
    let sqlCalls = 0
    const origPrepare = db.prepare.bind(db)
    db.prepare = (...args) => {
      sqlCalls++
      return origPrepare(...args)
    }
    try {
      const warm = await fetch(`${BASE}/stats-dev`)
      assert.equal(warm.status, 200)
      assert.equal(warm.headers.get('cache-control'), 'public, max-age=300, stale-while-revalidate=600')
      assert.equal(sqlCalls, 0, '/stats-dev must serve exclusively from statsPageCache with zero SQL calls')
      const html = await warm.text()
      assert.ok(html.includes('Which Paid APIs Work the Best'))
    } finally {
      db.prepare = origPrepare
    }
  })
})
