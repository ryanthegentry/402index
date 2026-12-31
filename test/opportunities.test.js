import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { findOpportunities, OPPORTUNITY_PROTOCOLS, normalizeOpportunityProtocol } from '../src/services/opportunities.js'
import { withQuarantineSchema } from './helpers/test-db.js'

function createTestDb() {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE services (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      protocol TEXT NOT NULL,
      category TEXT,
      health_status TEXT DEFAULT 'unknown',
      status TEXT DEFAULT 'active',
      is_template INTEGER DEFAULT 0,
      is_demo INTEGER DEFAULT 0,
      provider_deleted INTEGER DEFAULT 0
    )
  `)
  withQuarantineSchema(db)
  return db
}

function insertService(db, overrides = {}) {
  const defaults = {
    id: `svc-${Math.random().toString(36).slice(2)}`,
    name: 'Test Service',
    url: 'https://api.example.com/test',
    protocol: 'L402',
    category: 'data/weather',
    health_status: 'healthy',
    status: 'active',
    is_template: 0,
    is_demo: 0,
  }
  const svc = { ...defaults, ...overrides }
  db.prepare(`INSERT INTO services (id, name, url, protocol, category, health_status, status, is_template, is_demo)
    VALUES (@id, @name, @url, @protocol, @category, @health_status, @status, @is_template, @is_demo)`).run(svc)
  return svc
}

describe('findOpportunities', () => {
  let db

  beforeEach(() => {
    db = createTestDb()
  })

  it('returns empty array when no services exist', () => {
    const result = findOpportunities(db)
    assert.ok(Array.isArray(result), 'Should return array')
    assert.equal(result.length, 0)
  })

  it('returns gap opportunities for categories with few healthy endpoints', () => {
    // 5 services in data/weather but only 1 healthy
    insertService(db, { url: 'https://a.com/1', category: 'data/weather', health_status: 'healthy' })
    insertService(db, { url: 'https://a.com/2', category: 'data/weather', health_status: 'down' })
    insertService(db, { url: 'https://a.com/3', category: 'data/weather', health_status: 'down' })
    insertService(db, { url: 'https://a.com/4', category: 'data/weather', health_status: 'degraded' })
    insertService(db, { url: 'https://a.com/5', category: 'data/weather', health_status: 'unknown' })

    const result = findOpportunities(db)
    const gaps = result.filter(o => o.type === 'gap')
    assert.ok(gaps.length > 0, 'Should find gap opportunities')
    const weather = gaps.find(o => o.category === 'data/weather')
    assert.ok(weather, 'Should find data/weather gap')
    assert.equal(weather.total_endpoints, 5)
    assert.equal(weather.healthy_endpoints, 1)
  })

  it('does NOT flag categories with many healthy endpoints as gaps', () => {
    // 5 services, 4 healthy = not a gap
    for (let i = 0; i < 4; i++) {
      insertService(db, { url: `https://a.com/${i}`, category: 'ai/chat', health_status: 'healthy' })
    }
    insertService(db, { url: 'https://a.com/5', category: 'ai/chat', health_status: 'down' })

    const result = findOpportunities(db)
    const gaps = result.filter(o => o.type === 'gap' && o.category === 'ai/chat')
    assert.equal(gaps.length, 0, 'Should not flag well-covered categories')
  })

  it('returns protocol gap opportunities', () => {
    // Category with only x402, no L402
    insertService(db, { url: 'https://a.com/1', category: 'ai/image', protocol: 'x402', health_status: 'healthy' })
    insertService(db, { url: 'https://a.com/2', category: 'ai/image', protocol: 'x402', health_status: 'healthy' })

    const result = findOpportunities(db)
    const protocolGaps = result.filter(o => o.type === 'protocol_gap')
    assert.ok(protocolGaps.length > 0, 'Should find protocol gap')
    const aiImage = protocolGaps.find(o => o.category === 'ai/image')
    assert.ok(aiImage, 'Should find ai/image protocol gap')
    assert.equal(aiImage.protocol_coverage.L402, 0)
    assert.equal(aiImage.protocol_coverage.x402, 2)
  })

  it('returns single-provider opportunities', () => {
    // All endpoints in a category from same host
    insertService(db, { url: 'https://api.solo.com/v1', category: 'tools/search', health_status: 'healthy' })
    insertService(db, { url: 'https://api.solo.com/v2', category: 'tools/search', health_status: 'healthy' })
    insertService(db, { url: 'https://api.solo.com/v3', category: 'tools/search', health_status: 'healthy' })

    const result = findOpportunities(db)
    const singleProvider = result.filter(o => o.type === 'single_provider')
    assert.ok(singleProvider.length > 0, 'Should find single provider opportunities')
    const search = singleProvider.find(o => o.category === 'tools/search')
    assert.ok(search, 'Should find tools/search single provider')
    assert.equal(search.provider_count, 1)
  })

  it('does NOT flag single-service categories as single_provider', () => {
    // Only 1 endpoint — not interesting enough to flag
    insertService(db, { url: 'https://api.solo.com/v1', category: 'niche/thing', health_status: 'healthy' })

    const result = findOpportunities(db)
    const singleProvider = result.filter(o => o.type === 'single_provider' && o.category === 'niche/thing')
    assert.equal(singleProvider.length, 0, 'Should not flag single-service categories')
  })

  it('returns failing service opportunities', () => {
    // Multiple down endpoints in a category
    insertService(db, { url: 'https://a.com/1', category: 'crypto/price', health_status: 'down' })
    insertService(db, { url: 'https://a.com/2', category: 'crypto/price', health_status: 'down' })
    insertService(db, { url: 'https://a.com/3', category: 'crypto/price', health_status: 'down' })

    const result = findOpportunities(db)
    const failing = result.filter(o => o.type === 'failing')
    assert.ok(failing.length > 0, 'Should find failing opportunities')
    const crypto = failing.find(o => o.category === 'crypto/price')
    assert.ok(crypto, 'Should find crypto/price failing')
  })

  it('respects protocol filter', () => {
    insertService(db, { url: 'https://a.com/1', category: 'data/weather', protocol: 'L402', health_status: 'down' })
    insertService(db, { url: 'https://a.com/2', category: 'data/weather', protocol: 'L402', health_status: 'down' })
    insertService(db, { url: 'https://a.com/3', category: 'data/weather', protocol: 'x402', health_status: 'healthy' })

    const l402Only = findOpportunities(db, { protocol: 'L402' })
    // Should only see L402 data
    for (const opp of l402Only) {
      if (opp.type === 'protocol_gap') continue // protocol gaps inherently involve both
      assert.ok(opp.suggestion || opp.category, 'Should have data')
    }
  })

  it('excludes null categories', () => {
    insertService(db, { url: 'https://a.com/1', category: null, health_status: 'down' })
    insertService(db, { url: 'https://a.com/2', category: null, health_status: 'down' })

    const result = findOpportunities(db)
    const nullCats = result.filter(o => o.category === null)
    assert.equal(nullCats.length, 0, 'Should not include null categories')
  })

  it('excludes pending/rejected services', () => {
    insertService(db, { url: 'https://a.com/1', category: 'test/cat', health_status: 'down', status: 'pending' })
    insertService(db, { url: 'https://a.com/2', category: 'test/cat', health_status: 'down', status: 'rejected' })

    const result = findOpportunities(db)
    const testCat = result.filter(o => o.category === 'test/cat')
    assert.equal(testCat.length, 0, 'Should not include pending/rejected services')
  })

  it('suggestions contain category name', () => {
    insertService(db, { url: 'https://a.com/1', category: 'data/weather', health_status: 'down' })
    insertService(db, { url: 'https://a.com/2', category: 'data/weather', health_status: 'down' })

    const result = findOpportunities(db)
    for (const opp of result) {
      assert.ok(opp.suggestion.includes(opp.category), `Suggestion should contain category: ${opp.suggestion}`)
    }
  })

  it('each opportunity has required fields', () => {
    insertService(db, { url: 'https://a.com/1', category: 'data/weather', health_status: 'down' })
    insertService(db, { url: 'https://a.com/2', category: 'data/weather', health_status: 'down' })

    const result = findOpportunities(db)
    for (const opp of result) {
      assert.ok(opp.type, 'Should have type')
      assert.ok(opp.category, 'Should have category')
      assert.equal(typeof opp.total_endpoints, 'number', 'Should have total_endpoints')
      assert.equal(typeof opp.healthy_endpoints, 'number', 'Should have healthy_endpoints')
      assert.ok(opp.protocol_coverage, 'Should have protocol_coverage')
      assert.equal(typeof opp.protocol_coverage.L402, 'number')
      assert.equal(typeof opp.protocol_coverage.x402, 'number')
      assert.equal(typeof opp.provider_count, 'number', 'Should have provider_count')
      assert.ok(opp.suggestion, 'Should have suggestion')
    }
  })

  it('normalizes protocol allowlist strictly and rejects arrays/unknown values', () => {
    assert.deepEqual(OPPORTUNITY_PROTOCOLS, ['L402', 'x402', 'MPP'])
    assert.equal(normalizeOpportunityProtocol('L402'), 'L402')
    assert.equal(normalizeOpportunityProtocol('l402'), 'L402')
    assert.equal(normalizeOpportunityProtocol('x402'), 'x402')
    assert.equal(normalizeOpportunityProtocol('X402'), 'x402')
    assert.equal(normalizeOpportunityProtocol('MPP'), 'MPP')
    assert.equal(normalizeOpportunityProtocol('mpp'), 'MPP')
    assert.equal(normalizeOpportunityProtocol('  mpp  '), 'MPP')
    assert.equal(normalizeOpportunityProtocol('unknown'), null)
    assert.equal(normalizeOpportunityProtocol("L402' OR '1'='1"), null)
    assert.equal(normalizeOpportunityProtocol(['MPP']), null)
    assert.equal(normalizeOpportunityProtocol(null), null)
    assert.equal(normalizeOpportunityProtocol(undefined), null)
  })

  it('includes MPP in protocol_coverage and detects missing MPP in protocol_gap', () => {
    insertService(db, { url: 'https://a.com/1', category: 'ai/chat', protocol: 'L402', health_status: 'healthy' })
    insertService(db, { url: 'https://b.com/2', category: 'ai/chat', protocol: 'x402', health_status: 'healthy' })
    insertService(db, { url: 'https://c.com/3', category: 'ai/chat', protocol: 'x402', health_status: 'healthy' })

    const result = findOpportunities(db)
    const gap = result.find(o => o.type === 'protocol_gap' && o.category === 'ai/chat')
    assert.ok(gap, 'Should flag category missing MPP')
    assert.deepEqual(gap.protocol_coverage, { L402: 1, x402: 2, MPP: 0 })
    assert.ok(gap.suggestion.includes('MPP'), `Suggestion should mention MPP: ${gap.suggestion}`)
    assert.ok(!gap.suggestion.includes('0 x402') && !gap.suggestion.includes('0 L402'), `Suggestion must not print 0 counts: ${gap.suggestion}`)
  })

  it('does NOT flag protocol_gap when L402, x402, and MPP are all present', () => {
    insertService(db, { url: 'https://a.com/1', category: 'ai/all', protocol: 'L402', health_status: 'healthy' })
    insertService(db, { url: 'https://b.com/2', category: 'ai/all', protocol: 'x402', health_status: 'healthy' })
    insertService(db, { url: 'https://c.com/3', category: 'ai/all', protocol: 'MPP', health_status: 'healthy' })

    const result = findOpportunities(db)
    const gap = result.find(o => o.type === 'protocol_gap' && o.category === 'ai/all')
    assert.equal(gap, undefined, 'Category with L402, x402, and MPP should not be a protocol_gap')
  })

  it('handles MPP-only and both-only categories cleanly without "has 0 x402"', () => {
    insertService(db, { url: 'https://a.com/1', category: 'ai/mpp-only', protocol: 'MPP', health_status: 'healthy' })
    insertService(db, { url: 'https://b.com/2', category: 'ai/mpp-only', protocol: 'MPP', health_status: 'healthy' })
    insertService(db, { url: 'https://c.com/1', category: 'ai/both-only', protocol: 'both', health_status: 'healthy' })
    insertService(db, { url: 'https://d.com/2', category: 'ai/both-only', protocol: 'both', health_status: 'healthy' })

    const result = findOpportunities(db)
    const mppOnly = result.find(o => o.type === 'protocol_gap' && o.category === 'ai/mpp-only')
    assert.ok(mppOnly, 'Should flag MPP-only category as protocol_gap')
    assert.deepEqual(mppOnly.protocol_coverage, { L402: 0, x402: 0, MPP: 2 })
    assert.ok(mppOnly.suggestion.includes('2 MPP'), mppOnly.suggestion)
    assert.ok(mppOnly.suggestion.includes('L402') && mppOnly.suggestion.includes('x402'), mppOnly.suggestion)
    assert.ok(!mppOnly.suggestion.includes('has 0 '), mppOnly.suggestion)

    const bothOnly = result.find(o => o.type === 'protocol_gap' && o.category === 'ai/both-only')
    assert.ok(bothOnly, 'Should flag both-only category as protocol_gap')
    assert.deepEqual(bothOnly.protocol_coverage, { L402: 0, x402: 0, MPP: 0 })
    assert.ok(bothOnly.suggestion.includes('ai/both-only'), bothOnly.suggestion)
    assert.ok(bothOnly.suggestion.includes('L402') && bothOnly.suggestion.includes('x402') && bothOnly.suggestion.includes('MPP'), bothOnly.suggestion)
    assert.ok(!bothOnly.suggestion.includes('has 0 '), bothOnly.suggestion)
  })

  it('filters accurately for MPP, L402, x402 and falls back to unfiltered on unknown or array protocol', () => {
    insertService(db, { url: 'https://mpp.test/1', category: 'cat/mpp', protocol: 'MPP', health_status: 'down' })
    insertService(db, { url: 'https://mpp.test/2', category: 'cat/mpp', protocol: 'MPP', health_status: 'down' })
    insertService(db, { url: 'https://x402.test/1', category: 'cat/x402', protocol: 'x402', health_status: 'down' })
    insertService(db, { url: 'https://x402.test/2', category: 'cat/x402', protocol: 'x402', health_status: 'down' })
    insertService(db, { url: 'https://l402.test/1', category: 'cat/l402', protocol: 'L402', health_status: 'down' })
    insertService(db, { url: 'https://l402.test/2', category: 'cat/l402', protocol: 'L402', health_status: 'down' })

    const mppRes = findOpportunities(db, { protocol: 'MPP' })
    assert.ok(mppRes.some(o => o.category === 'cat/mpp' && o.protocol_coverage.MPP === 2))
    assert.ok(!mppRes.some(o => o.category === 'cat/x402' || o.category === 'cat/l402'))

    const x402Res = findOpportunities(db, { protocol: 'x402' })
    assert.ok(x402Res.some(o => o.category === 'cat/x402' && o.protocol_coverage.x402 === 2))
    assert.ok(!x402Res.some(o => o.category === 'cat/mpp' || o.category === 'cat/l402'))

    const l402Res = findOpportunities(db, { protocol: 'L402' })
    assert.ok(l402Res.some(o => o.category === 'cat/l402' && o.protocol_coverage.L402 === 2))
    assert.ok(!l402Res.some(o => o.category === 'cat/mpp' || o.category === 'cat/x402'))

    const allRes = findOpportunities(db)
    const unknownRes = findOpportunities(db, { protocol: 'bogus' })
    const arrayRes = findOpportunities(db, { protocol: ['MPP', 'L402'] })
    assert.deepEqual(unknownRes, allRes, 'unknown protocol should fall back to unfiltered, not x402')
    assert.deepEqual(arrayRes, allRes, 'array protocol should fall back to unfiltered, not x402')
  })

  it('preserves parity across all 4 opportunity types, sort order, gap suppression, and invalid URLs', () => {
    // gap (total=5, healthy=1) + failing (down=3) — should suppress protocol_gap for this category
    insertService(db, { url: 'https://g1.example/1', category: 'cat/gap-big', protocol: 'x402', health_status: 'healthy' })
    insertService(db, { url: 'https://g2.example/2', category: 'cat/gap-big', protocol: 'x402', health_status: 'down' })
    insertService(db, { url: 'https://g2.example/3', category: 'cat/gap-big', protocol: 'L402', health_status: 'down' })
    insertService(db, { url: 'https://g1.example/4', category: 'cat/gap-big', protocol: 'x402', health_status: 'down' })
    insertService(db, { url: 'https://g1.example/5', category: 'cat/gap-big', protocol: 'x402', health_status: 'degraded' })

    // smaller gap (total=3, healthy=0) + failing (down=2) + single_provider
    insertService(db, { url: 'https://solo.example/1', category: 'cat/gap-small', protocol: 'MPP', health_status: 'down' })
    insertService(db, { url: 'https://solo.example/2', category: 'cat/gap-small', protocol: 'MPP', health_status: 'down' })
    insertService(db, { url: 'https://solo.example/3', category: 'cat/gap-small', protocol: 'MPP', health_status: 'unknown' })

    // protocol_gap (not a gap because 3 healthy) — larger total (4)
    for (let i = 1; i <= 4; i++) {
      insertService(db, { url: `https://p${i}.example/api`, category: 'cat/pgap-big', protocol: 'L402', health_status: 'healthy' })
    }

    // invalid URL edge cases:
    // 1 valid URL + 1 invalid URL -> total=2, hosts.size=1 -> single_provider + protocol_gap
    insertService(db, { url: 'https://valid.example/1', category: 'cat/mixed-url', protocol: 'x402', health_status: 'healthy' })
    insertService(db, { url: 'not-a-valid-url', category: 'cat/mixed-url', protocol: 'x402', health_status: 'healthy' })

    // 2 invalid URLs -> total=2, hosts.size=0 -> NOT single_provider, but IS protocol_gap and failing
    insertService(db, { url: 'bad-url-1', category: 'cat/all-bad-url', protocol: 'L402', health_status: 'down' })
    insertService(db, { url: 'bad-url-2', category: 'cat/all-bad-url', protocol: 'L402', health_status: 'down' })

    const all = findOpportunities(db)

    // Gaps sorted by total DESC
    const gaps = all.filter(o => o.type === 'gap')
    assert.deepEqual(gaps.map(o => o.category), ['cat/gap-big', 'cat/gap-small'])
    assert.equal(gaps[0].provider_count, 2)
    assert.deepEqual(gaps[0].providers, ['g1.example', 'g2.example'])
    assert.deepEqual(gaps[0].protocol_coverage, { L402: 1, x402: 4, MPP: 0 })

    // protocol_gap suppresses categories already flagged as gap, sorted by total DESC
    const pgaps = all.filter(o => o.type === 'protocol_gap')
    assert.ok(!pgaps.some(o => o.category === 'cat/gap-big' || o.category === 'cat/gap-small'))
    assert.equal(pgaps[0].category, 'cat/pgap-big')
    const badUrlPgap = pgaps.find(o => o.category === 'cat/all-bad-url')
    assert.ok(badUrlPgap)
    assert.equal(badUrlPgap.provider_count, 0)
    assert.deepEqual(badUrlPgap.providers, [])

    // single_provider: mixed-url counts invalid URL in total_endpoints, all-bad-url excluded
    const singles = all.filter(o => o.type === 'single_provider')
    const mixed = singles.find(o => o.category === 'cat/mixed-url')
    assert.ok(mixed)
    assert.equal(mixed.total_endpoints, 2)
    assert.equal(mixed.provider_count, 1)
    assert.deepEqual(mixed.providers, ['valid.example'])
    assert.equal(singles.find(o => o.category === 'cat/all-bad-url'), undefined)

    // failing sorted by down_count DESC (gap-big has 3 down, others have 2)
    const failing = all.filter(o => o.type === 'failing')
    assert.equal(failing[0].category, 'cat/gap-big')
    assert.ok(failing.some(o => o.category === 'cat/gap-small'))
    assert.ok(failing.some(o => o.category === 'cat/all-bad-url' && o.provider_count === 0))

    // Protocol-filtered calls omit protocol_gap and only reflect matching protocol
    for (const proto of OPPORTUNITY_PROTOCOLS) {
      const filtered = findOpportunities(db, { protocol: proto })
      assert.equal(filtered.filter(o => o.type === 'protocol_gap').length, 0)
    }
    const mppOnly = findOpportunities(db, { protocol: 'MPP' })
    assert.deepEqual(mppOnly.map(o => `${o.type}:${o.category}`), [
      'gap:cat/gap-small',
      'single_provider:cat/gap-small',
      'failing:cat/gap-small',
    ])
  })

  it('executes at most 1 SQL query regardless of category count (no N+1 with idx_services_active_protocol_id)', () => {
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_services_category ON services(category);
      CREATE INDEX IF NOT EXISTS idx_services_active_protocol_id
        ON services(protocol, id)
        WHERE (status = 'active' OR status IS NULL) AND (provider_deleted = 0 OR provider_deleted IS NULL);
    `)

    for (let i = 0; i < 25; i++) {
      const category = `x402/cat-${i}`
      const host = `https://provider-${i}.example`
      insertService(db, { url: `${host}/1`, category, protocol: 'x402', health_status: 'down' })
      insertService(db, { url: `${host}/2`, category, protocol: 'x402', health_status: 'down' })
      insertService(db, { url: `${host}/3`, category, protocol: 'x402', health_status: 'healthy' })
    }

    const origPrepare = db.prepare.bind(db)
    let prepareCount = 0
    db.prepare = (...args) => {
      prepareCount++
      return origPrepare(...args)
    }

    try {
      const x402Opps = findOpportunities(db, { protocol: 'x402' })
      assert.ok(prepareCount <= 1, `Expected <= 1 SQL statement for x402 opportunities, got ${prepareCount}`)
      assert.equal(x402Opps.filter(o => o.type === 'single_provider').length, 25)
      assert.equal(x402Opps.filter(o => o.type === 'gap').length, 25)
      assert.equal(x402Opps.filter(o => o.type === 'failing').length, 25)

      prepareCount = 0
      const allOpps = findOpportunities(db)
      assert.ok(prepareCount <= 1, `Expected <= 1 SQL statement for unfiltered opportunities, got ${prepareCount}`)
      assert.equal(allOpps.filter(o => o.type === 'single_provider').length, 25)
    } finally {
      db.prepare = origPrepare
    }
  })
})
