import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { flagTemplates, flagDemos, classifyServices, computeClassification, isTemplateExempt } from '../src/services/classify.js'

function createTestDb() {
  const db = new Database(':memory:')
  db.exec(`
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
      input_schema TEXT,
      output_schema TEXT,
      provider TEXT,
      source TEXT NOT NULL,
      source_id TEXT,
      featured INTEGER DEFAULT 0,
      registered_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      health_status TEXT DEFAULT 'unknown',
      uptime_30d REAL,
      latency_p50_ms INTEGER,
      last_checked TEXT,
      last_seen_healthy TEXT,
      consecutive_failures INTEGER DEFAULT 0,
      is_template INTEGER DEFAULT 0,
      is_demo INTEGER DEFAULT 0,
      verified INTEGER DEFAULT 0
    )
  `)
  return db
}

function insertService(db, id, url, opts = {}) {
  db.prepare(`
    INSERT INTO services (id, name, url, protocol, source)
    VALUES (?, ?, ?, ?, ?)
  `).run(id, opts.name || id, url, opts.protocol || 'x402', opts.source || 'bazaar')
}

describe('flagTemplates', () => {
  it('flags services when 5+ distinct hostnames share the same pathname', () => {
    const db = createTestDb()
    // 5 different hosts, same path
    for (let i = 0; i < 5; i++) {
      insertService(db, `tmpl-${i}`, `https://host${i}.example.com/x402-starter/api`)
    }
    // Unrelated service
    insertService(db, 'unique', 'https://unique.example.com/my-api')

    const count = flagTemplates(db)
    assert.equal(count, 5)
    assert.equal(db.prepare('SELECT is_template FROM services WHERE id = ?').get('tmpl-0').is_template, 1)
    assert.equal(db.prepare('SELECT is_template FROM services WHERE id = ?').get('unique').is_template, 0)
  })

  it('does NOT flag when fewer than 5 distinct hostnames share pathname', () => {
    const db = createTestDb()
    for (let i = 0; i < 4; i++) {
      insertService(db, `few-${i}`, `https://host${i}.example.com/starter/api`)
    }

    const count = flagTemplates(db)
    assert.equal(count, 0)
    for (let i = 0; i < 4; i++) {
      assert.equal(db.prepare('SELECT is_template FROM services WHERE id = ?').get(`few-${i}`).is_template, 0)
    }
  })

  it('does NOT flag root pathname "/" even with 5+ distinct hosts', () => {
    const db = createTestDb()
    for (let i = 0; i < 10; i++) {
      insertService(db, `root-${i}`, `https://provider${i}.com/`)
    }

    const count = flagTemplates(db)
    assert.equal(count, 0)
    for (let i = 0; i < 10; i++) {
      assert.equal(db.prepare('SELECT is_template FROM services WHERE id = ?').get(`root-${i}`).is_template, 0)
    }
  })

  it('handles invalid URLs gracefully', () => {
    const db = createTestDb()
    insertService(db, 'bad', 'not-a-url')
    const count = flagTemplates(db)
    assert.equal(count, 0)
  })
})

describe('flagDemos', () => {
  it('flags "demo.example.com"', () => {
    const db = createTestDb()
    insertService(db, 'd1', 'https://demo.example.com/api')

    const count = flagDemos(db)
    assert.equal(count, 1)
    assert.equal(db.prepare('SELECT is_demo FROM services WHERE id = ?').get('d1').is_demo, 1)
  })

  it('flags "my-demo-app.vercel.app"', () => {
    const db = createTestDb()
    insertService(db, 'd2', 'https://my-demo-app.vercel.app/api')

    const count = flagDemos(db)
    assert.equal(count, 1)
  })

  it('does NOT flag "contest.mysite.com" (no exact segment match)', () => {
    const db = createTestDb()
    insertService(db, 'c1', 'https://contest.mysite.com/api')

    const count = flagDemos(db)
    assert.equal(count, 0)
    assert.equal(db.prepare('SELECT is_demo FROM services WHERE id = ?').get('c1').is_demo, 0)
  })

  it('flags hostname segments: test, example, starter, tutorial, hello, sample, placeholder', () => {
    const db = createTestDb()
    const keywords = ['test', 'example', 'starter', 'tutorial', 'hello', 'sample', 'placeholder']
    for (const kw of keywords) {
      insertService(db, kw, `https://${kw}.mysite.com/api`)
    }

    const count = flagDemos(db)
    assert.equal(count, keywords.length)
  })

  it('handles invalid URLs gracefully', () => {
    const db = createTestDb()
    insertService(db, 'bad', 'not-a-url')
    const count = flagDemos(db)
    assert.equal(count, 0)
  })
})

describe('classifyServices', () => {
  it('resets flags before re-classifying', () => {
    const db = createTestDb()
    insertService(db, 's1', 'https://demo.mysite.com/api')
    insertService(db, 's2', 'https://production.mysite.com/api')

    classifyServices(db)
    assert.equal(db.prepare('SELECT is_demo FROM services WHERE id = ?').get('s1').is_demo, 1)

    // Change s1 URL to non-demo, re-classify — should reset
    db.prepare("UPDATE services SET url = 'https://production2.mysite.com/api' WHERE id = 's1'").run()
    classifyServices(db)
    assert.equal(db.prepare('SELECT is_demo FROM services WHERE id = ?').get('s1').is_demo, 0)
  })

  it('counts match expectations', () => {
    const db = createTestDb()
    insertService(db, 'demo1', 'https://demo.mysite.com/api')
    for (let i = 0; i < 5; i++) {
      insertService(db, `tmpl-${i}`, `https://host${i}.mysite.com/template-path/api`)
    }
    insertService(db, 'prod', 'https://real-service.com/api')

    classifyServices(db)

    const templates = db.prepare('SELECT COUNT(*) as c FROM services WHERE is_template = 1').get().c
    const demos = db.prepare('SELECT COUNT(*) as c FROM services WHERE is_demo = 1').get().c
    assert.equal(templates, 5)
    assert.equal(demos, 1)
  })
})

function createFullSchemaDb() {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE services (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      protocol TEXT NOT NULL DEFAULT 'x402',
      source TEXT NOT NULL DEFAULT 'bazaar',
      status TEXT DEFAULT 'active',
      provider_deleted INTEGER DEFAULT 0,
      domain_verified INTEGER DEFAULT 0,
      featured INTEGER DEFAULT 0,
      supply_tier TEXT DEFAULT 'tier2_unverified',
      is_template INTEGER DEFAULT 0,
      is_demo INTEGER DEFAULT 0,
      janitor_flagged_template INTEGER DEFAULT 0
    )
  `)
  return db
}

function insertFullService(db, {
  id,
  url,
  name = id,
  source = 'bazaar',
  status = 'active',
  provider_deleted = 0,
  domain_verified = 0,
  featured = 0,
  supply_tier = 'tier2_unverified',
  is_template = 0,
  is_demo = 0,
  janitor_flagged_template = 0,
}) {
  db.prepare(`
    INSERT INTO services (
      id, name, url, source, status, provider_deleted,
      domain_verified, featured, supply_tier,
      is_template, is_demo, janitor_flagged_template
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, name, url, source, status, provider_deleted,
    domain_verified, featured, supply_tier,
    is_template, is_demo, janitor_flagged_template
  )
}

function createMinimalSchemaDb() {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE services (
      id TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      is_template INTEGER DEFAULT 0,
      is_demo INTEGER DEFAULT 0
    )
  `)
  return db
}

describe('template exemption and active-row filtering (#562)', () => {
  it('exports isTemplateExempt matching tier1_curated, domain_verified, featured, and exact exclusive token', () => {
    assert.equal(typeof isTemplateExempt, 'function')

    assert.equal(isTemplateExempt({ supply_tier: 'tier1_curated' }), true)
    assert.equal(isTemplateExempt({ domain_verified: 1 }), true)
    assert.equal(isTemplateExempt({ featured: 1 }), true)
    assert.equal(isTemplateExempt({ source: 'exclusive' }), true)
    assert.equal(isTemplateExempt({ source: 'bazaar, exclusive' }), true)
    assert.equal(isTemplateExempt({ source: 'mpp,exclusive,satring' }), true)

    assert.equal(isTemplateExempt({ source: 'non-exclusive' }), false)
    assert.equal(isTemplateExempt({ source: 'bazaar,non-exclusive' }), false)
    assert.equal(isTemplateExempt({ domain_verified: 0, featured: 0, source: 'bazaar', supply_tier: 'tier2_unverified' }), false)
    assert.equal(isTemplateExempt({}), false)
    assert.equal(isTemplateExempt(null), false)
  })

  it('exempts domain_verified, featured, exclusive, and tier1_curated on a 6-host shared pathname while flagging 5+ unverified and non-exclusive hosts', () => {
    for (const mode of ['flagTemplates', 'classifyServices']) {
      const db = createFullSchemaDb()
      // 5 unverified active hosts + 1 non-exclusive active host = 6 non-exempt hosts
      for (let i = 0; i < 5; i++) {
        insertFullService(db, {
          id: `unverified-${i}`,
          url: `https://unverified${i}.api.io/v1/web/extract`,
        })
      }
      insertFullService(db, {
        id: 'non-exclusive',
        url: 'https://nonexcl.api.io/v1/web/extract',
        source: 'non-exclusive',
      })
      // Exempt active hosts on the same pathname
      insertFullService(db, {
        id: 'verified',
        url: 'https://orionproofapi.com/v1/web/extract',
        domain_verified: 1,
      })
      insertFullService(db, {
        id: 'featured',
        url: 'https://featured.api.io/v1/web/extract',
        featured: 1,
      })
      insertFullService(db, {
        id: 'exclusive-single',
        url: 'https://excl1.api.io/v1/web/extract',
        source: 'exclusive',
      })
      insertFullService(db, {
        id: 'exclusive-multi',
        url: 'https://excl2.api.io/v1/web/extract',
        source: 'bazaar, exclusive',
      })
      insertFullService(db, {
        id: 'curated',
        url: 'https://curated.api.io/v1/web/extract',
        supply_tier: 'tier1_curated',
      })

      if (mode === 'flagTemplates') {
        const flagged = flagTemplates(db)
        assert.equal(flagged, 6, 'only the 6 non-exempt active rows should be flagged')
      } else {
        const res = classifyServices(db)
        assert.equal(res.templates, 6, 'only the 6 non-exempt active rows should be templates')
      }

      const byId = Object.fromEntries(
        db.prepare('SELECT id, is_template FROM services').all().map(r => [r.id, r.is_template])
      )
      for (let i = 0; i < 5; i++) {
        assert.equal(byId[`unverified-${i}`], 1, `${mode}: unverified-${i} should be flagged`)
      }
      assert.equal(byId['non-exclusive'], 1, `${mode}: source='non-exclusive' must NOT be exempt`)
      assert.equal(byId.verified, 0, `${mode}: domain_verified=1 must be exempt`)
      assert.equal(byId.featured, 0, `${mode}: featured=1 must be exempt`)
      assert.equal(byId['exclusive-single'], 0, `${mode}: source='exclusive' must be exempt`)
      assert.equal(byId['exclusive-multi'], 0, `${mode}: source='bazaar, exclusive' must be exempt`)
      assert.equal(byId.curated, 0, `${mode}: tier1_curated must be exempt`)
    }
  })

  it('does not let exempt rows inflate distinct-host counts for unverified hosts', () => {
    const rows = []
    for (let i = 0; i < 4; i++) {
      rows.push({
        id: `unverified-${i}`,
        url: `https://unverified${i}.api.io/v1/web/extract`,
        status: 'active',
        provider_deleted: 0,
        domain_verified: 0,
      })
    }
    rows.push(
      {
        id: 'verified-1',
        url: 'https://orionproofapi.com/v1/web/extract',
        status: 'active',
        provider_deleted: 0,
        domain_verified: 1,
      },
      {
        id: 'verified-2',
        url: 'https://verified2.api.io/v1/web/extract',
        status: 'active',
        provider_deleted: 0,
        domain_verified: 1,
      },
    )

    // Pure computeClassification
    const computed = computeClassification(rows)
    for (const row of rows) {
      assert.equal(computed.get(row.id).is_template, 0, `computeClassification: ${row.id} should not be flagged`)
    }

    // flagTemplates + classifyServices against SQLite
    for (const mode of ['flagTemplates', 'classifyServices']) {
      const db = createFullSchemaDb()
      for (const r of rows) insertFullService(db, r)
      if (mode === 'flagTemplates') {
        assert.equal(flagTemplates(db), 0)
      } else {
        const res = classifyServices(db)
        assert.equal(res.templates, 0)
      }
      const flagged = db.prepare('SELECT COUNT(*) as c FROM services WHERE is_template = 1').get().c
      assert.equal(flagged, 0, `${mode}: 4 unverified + 2 verified hosts must flag 0 rows`)
    }
  })

  it('excludes inactive and soft-deleted rows from host counts and never rewrites their flags, while classifying status IS NULL rows', () => {
    const rows = [
      // 3 active + 1 status=NULL = 4 active unverified hosts (below threshold 5)
      { id: 'act-0', url: 'https://act0.api.io/v1/web/extract', status: 'active' },
      { id: 'act-1', url: 'https://act1.api.io/v1/web/extract', status: 'active' },
      { id: 'act-2', url: 'https://act2.api.io/v1/web/extract', status: 'active' },
      { id: 'act-null', url: 'https://actnull.api.io/v1/web/extract', status: null },
      // Inactive & soft-deleted rows on the same pathname with pre-existing flags
      { id: 'pend', url: 'https://pend.api.io/v1/web/extract', status: 'pending', is_template: 1, is_demo: 1 },
      { id: 'ret', url: 'https://ret.api.io/v1/web/extract', status: 'retired', is_template: 1, is_demo: 1 },
      { id: 'rej', url: 'https://rej.api.io/v1/web/extract', status: 'rejected', is_template: 1, is_demo: 1 },
      { id: 'del', url: 'https://del.api.io/v1/web/extract', status: 'active', provider_deleted: 1, is_template: 1, is_demo: 1 },
    ]

    // Pure computeClassification: inactive/deleted rows must not inflate counts
    const computed = computeClassification(rows)
    for (const r of rows) {
      assert.equal(computed.get(r.id).is_template, 0, `computeClassification: ${r.id} should not trigger template threshold`)
    }

    // flagTemplates: must flag 0 rows
    const dbFlag = createFullSchemaDb()
    for (const r of rows) insertFullService(dbFlag, r)
    assert.equal(flagTemplates(dbFlag), 0)

    // classifyServices: must neither flag active rows nor rewrite pre-existing flags on inactive/deleted rows
    const dbClassify = createFullSchemaDb()
    for (const r of rows) insertFullService(dbClassify, r)
    const changesBefore = dbClassify.prepare('SELECT total_changes() AS c').get().c
    const res = classifyServices(dbClassify)
    const changesAfter = dbClassify.prepare('SELECT total_changes() AS c').get().c

    assert.equal(res.templates, 0)
    assert.equal(res.demos, 0)
    assert.equal(res.changed, 0)
    assert.equal(changesAfter, changesBefore, 'classifyServices must perform zero DB writes for inactive/deleted rows')

    for (const id of ['pend', 'ret', 'rej', 'del']) {
      const row = dbClassify.prepare('SELECT is_template, is_demo FROM services WHERE id = ?').get(id)
      assert.deepEqual(row, { is_template: 1, is_demo: 1 }, `inactive/deleted row ${id} must retain pre-existing flags`)
    }

    // Adding a 5th active host pushes all 5 active (including status IS NULL) over threshold
    insertFullService(dbClassify, {
      id: 'act-3',
      url: 'https://act3.api.io/v1/web/extract',
      status: 'active',
    })
    const res2 = classifyServices(dbClassify)
    assert.equal(res2.templates, 5)
    assert.equal(dbClassify.prepare('SELECT is_template FROM services WHERE id = ?').get('act-null').is_template, 1, 'status IS NULL row must be classified normally')
  })

  it('clears pre-existing is_template=1 (including janitor_flagged_template=1) on exempt rows while preserving janitor_flagged_template=1 on non-exempt rows', () => {
    const db = createFullSchemaDb()
    insertFullService(db, {
      id: 'verified-janitor',
      url: 'https://orionproofapi.com/v1/web/extract',
      domain_verified: 1,
      is_template: 1,
      janitor_flagged_template: 1,
    })
    insertFullService(db, {
      id: 'featured-janitor',
      url: 'https://featured.api.io/v1/web/extract',
      featured: 1,
      is_template: 1,
      janitor_flagged_template: 1,
    })
    insertFullService(db, {
      id: 'exclusive-janitor',
      url: 'https://exclusive.api.io/v1/web/extract',
      source: 'exclusive',
      is_template: 1,
      janitor_flagged_template: 1,
    })
    insertFullService(db, {
      id: 'curated-janitor',
      url: 'https://curated.api.io/v1/web/extract',
      supply_tier: 'tier1_curated',
      is_template: 1,
      janitor_flagged_template: 1,
    })
    insertFullService(db, {
      id: 'unverified-janitor',
      url: 'https://unverified.api.io/unique/path',
      is_template: 1,
      janitor_flagged_template: 1,
    })

    const res = classifyServices(db)
    assert.equal(res.templates, 1)
    assert.equal(res.changed, 4)

    for (const id of ['verified-janitor', 'featured-janitor', 'exclusive-janitor', 'curated-janitor']) {
      assert.equal(db.prepare('SELECT is_template FROM services WHERE id = ?').get(id).is_template, 0, `${id} should be cleared to is_template=0`)
    }
    assert.equal(
      db.prepare('SELECT is_template FROM services WHERE id = ?').get('unverified-janitor').is_template,
      1,
      'non-exempt active row with janitor_flagged_template=1 must keep is_template=1'
    )
  })

  it('continues to flag demo hostnames on domain_verified, featured, and exclusive rows while exempting tier1_curated from is_demo', () => {
    const rows = [
      // 5 unverified active hosts on /v1/web/extract so pathname is above threshold
      ...Array.from({ length: 5 }, (_, i) => ({
        id: `u-${i}`,
        url: `https://host${i}.api.io/v1/web/extract`,
        status: 'active',
      })),
      {
        id: 'demo-verified',
        url: 'https://demo.orionproofapi.com/v1/web/extract',
        status: 'active',
        domain_verified: 1,
      },
      {
        id: 'demo-featured',
        url: 'https://demo.featuredapi.com/v1/web/extract',
        status: 'active',
        featured: 1,
      },
      {
        id: 'demo-exclusive',
        url: 'https://demo.exclusiveapi.com/v1/web/extract',
        status: 'active',
        source: 'exclusive',
      },
      {
        id: 'demo-curated',
        url: 'https://demo.curatedapi.com/v1/web/extract',
        status: 'active',
        supply_tier: 'tier1_curated',
      },
    ]

    const computed = computeClassification(rows)
    assert.deepEqual(computed.get('demo-verified'), { is_template: 0, is_demo: 1 })
    assert.deepEqual(computed.get('demo-featured'), { is_template: 0, is_demo: 1 })
    assert.deepEqual(computed.get('demo-exclusive'), { is_template: 0, is_demo: 1 })
    assert.deepEqual(computed.get('demo-curated'), { is_template: 0, is_demo: 0 })

    const db = createFullSchemaDb()
    for (const r of rows) insertFullService(db, r)
    const res = classifyServices(db)
    assert.equal(res.templates, 5)
    assert.equal(res.demos, 3)

    for (const id of ['demo-verified', 'demo-featured', 'demo-exclusive']) {
      assert.deepEqual(
        db.prepare('SELECT is_template, is_demo FROM services WHERE id = ?').get(id),
        { is_template: 0, is_demo: 1 },
        `${id} should have is_demo=1, is_template=0`
      )
    }
    assert.deepEqual(
      db.prepare('SELECT is_template, is_demo FROM services WHERE id = ?').get('demo-curated'),
      { is_template: 0, is_demo: 0 }
    )
  })

  it('succeeds against a minimal services schema lacking optional columns', () => {
    const db = createMinimalSchemaDb()
    const ins = db.prepare('INSERT INTO services (id, url) VALUES (?, ?)')
    for (let i = 0; i < 5; i++) {
      ins.run(`min-${i}`, `https://host${i}.minimal.io/v1/web/extract`)
    }
    ins.run('min-demo', 'https://demo.minimal.io/unique')

    const flagged = flagTemplates(db)
    assert.equal(flagged, 5)

    // Reset and run classifyServices on the same minimal schema
    db.prepare('UPDATE services SET is_template = 0, is_demo = 0').run()
    const res = classifyServices(db)
    assert.equal(res.templates, 5)
    assert.equal(res.demos, 1)
    assert.equal(res.changed, 6)
  })
})
