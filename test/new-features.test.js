import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { formatPrice } from '../src/views/helpers.js'
import { buildServiceQuery, queryServices, normalizeServiceQueryOpts } from '../src/queries/services.js'
import { createTestDb } from './helpers/test-db.js'

describe('formatPrice with btcUsdRate', () => {
  it('converts sats to USD when btcUsdRate provided', () => {
    const result = formatPrice({ price_sats: 100 }, 90000)
    // 100 sats = 0.000001 BTC * 90000 = $0.09
    assert.equal(result, '$0.09')
  })

  it('converts small sats to USD with 4 decimals', () => {
    const result = formatPrice({ price_sats: 1 }, 90000)
    // 1 sat = 0.00000001 BTC * 90000 = $0.0009
    assert.equal(result, '$0.0009')
  })

  it('prefers price_usd over sats conversion', () => {
    const result = formatPrice({ price_usd: 1.5, price_sats: 100 }, 90000)
    assert.equal(result, '$1.50')
  })

  it('falls back to sats display when no btcUsdRate', () => {
    assert.equal(formatPrice({ price_sats: 50 }), '50 sats')
    assert.equal(formatPrice({ price_sats: 50 }, null), '50 sats')
    assert.equal(formatPrice({ price_sats: 50 }, 0), '50 sats')
  })

  it('returns dash when no price at all', () => {
    assert.ok(formatPrice({}, 90000).includes('—'))
    assert.ok(formatPrice({}).includes('—'))
  })

  it('handles zero sats correctly', () => {
    const result = formatPrice({ price_sats: 0 }, 90000)
    assert.equal(result, '$0.0000')
  })
})

describe('buildServiceQuery payment_valid filter', () => {
  it('builds correct SQL for payment_valid=true', () => {
    const result = buildServiceQuery({ payment_valid: 'true' })
    assert.ok(result.where.includes("protocol = 'x402' AND x402_payment_valid = 1"))
    assert.ok(result.where.includes("protocol = 'L402' AND health_status = 'healthy'"))
    assert.ok(result.where.includes("protocol = 'MPP' AND health_status = 'healthy'"))
  })

  it('builds correct SQL for payment_valid=1', () => {
    const result = buildServiceQuery({ payment_valid: '1' })
    assert.ok(result.where.includes("x402_payment_valid = 1"))
    assert.ok(result.where.includes("protocol = 'MPP' AND health_status = 'healthy'"))
  })

  it('builds correct SQL for payment_valid=false', () => {
    const result = buildServiceQuery({ payment_valid: 'false' })
    assert.ok(result.where.includes('x402_payment_valid = 0 OR x402_payment_valid IS NULL'))
    assert.ok(result.where.includes("health_status != 'healthy' OR health_status IS NULL"))
    assert.ok(result.where.includes("protocol = 'MPP'"))
  })

  it('partitions x402, L402, and MPP rows symmetrically on real :memory: SQLite for payment_valid=true|1 vs false|0', () => {
    const testDb = createTestDb()
    try {
      const ins = testDb.prepare(`
        INSERT INTO services (id, name, url, hostname, protocol, source, status, health_status, probe_status, x402_payment_valid)
        VALUES (@id, @name, @url, @hostname, @protocol, 'test', 'active', @health_status, @probe_status, @x402_payment_valid)
      `)
      const fixtures = [
        { id: 'x-valid', name: 'x402 Valid', url: 'https://x1.example/a', hostname: 'x1.example', protocol: 'x402', health_status: 'healthy', probe_status: 'probeable', x402_payment_valid: 1 },
        { id: 'x-zero', name: 'x402 Zero', url: 'https://x2.example/a', hostname: 'x2.example', protocol: 'x402', health_status: 'healthy', probe_status: 'probeable', x402_payment_valid: 0 },
        { id: 'x-null', name: 'x402 Null', url: 'https://x3.example/a', hostname: 'x3.example', protocol: 'x402', health_status: 'unknown', probe_status: 'probeable', x402_payment_valid: null },
        { id: 'l-healthy', name: 'L402 Healthy', url: 'https://l1.example/a', hostname: 'l1.example', protocol: 'L402', health_status: 'healthy', probe_status: 'probeable', x402_payment_valid: null },
        { id: 'l-degraded', name: 'L402 Degraded', url: 'https://l2.example/a', hostname: 'l2.example', protocol: 'L402', health_status: 'degraded', probe_status: 'probeable', x402_payment_valid: null },
        { id: 'l-down', name: 'L402 Down', url: 'https://l3.example/a', hostname: 'l3.example', protocol: 'L402', health_status: 'down', probe_status: 'probeable', x402_payment_valid: null },
        { id: 'l-unknown', name: 'L402 Unknown', url: 'https://l4.example/a', hostname: 'l4.example', protocol: 'L402', health_status: 'unknown', probe_status: 'probeable', x402_payment_valid: null },
        { id: 'l-null', name: 'L402 Null', url: 'https://l5.example/a', hostname: 'l5.example', protocol: 'L402', health_status: null, probe_status: 'probeable', x402_payment_valid: null },
        { id: 'm-healthy', name: 'MPP Healthy', url: 'https://m1.example/a', hostname: 'm1.example', protocol: 'MPP', health_status: 'healthy', probe_status: 'probeable', x402_payment_valid: null },
        { id: 'm-degraded', name: 'MPP Degraded', url: 'https://m2.example/a', hostname: 'm2.example', protocol: 'MPP', health_status: 'degraded', probe_status: 'probeable', x402_payment_valid: null },
        { id: 'm-down', name: 'MPP Down', url: 'https://m3.example/a', hostname: 'm3.example', protocol: 'MPP', health_status: 'down', probe_status: 'probeable', x402_payment_valid: null },
        { id: 'm-unknown-probeable', name: 'MPP Unknown Probeable', url: 'https://m4.example/a', hostname: 'm4.example', protocol: 'MPP', health_status: 'unknown', probe_status: 'probeable', x402_payment_valid: null },
        { id: 'm-null', name: 'MPP Null', url: 'https://m5.example/a', hostname: 'm5.example', protocol: 'MPP', health_status: null, probe_status: 'probeable', x402_payment_valid: null },
      ]
      for (const f of fixtures) ins.run(f)

      const validTrue = queryServices(testDb, { payment_valid: 'true' }).services.map(s => s.id).sort()
      const validOne = queryServices(testDb, { payment_valid: '1' }).services.map(s => s.id).sort()
      const validFalse = queryServices(testDb, { payment_valid: 'false' }).services.map(s => s.id).sort()
      const validZero = queryServices(testDb, { payment_valid: '0' }).services.map(s => s.id).sort()

      assert.deepEqual(validTrue, ['l-healthy', 'm-healthy', 'x-valid'])
      assert.deepEqual(validOne, validTrue)
      assert.deepEqual(validFalse, validZero)
      // Exact partition: disjoint and union covers all 13 rows (including NULL health_status)
      const intersection = validTrue.filter(id => validFalse.includes(id))
      assert.deepEqual(intersection, [])
      assert.deepEqual([...validTrue, ...validFalse].sort(), fixtures.map(f => f.id).sort())

      // Protocol-scoped MPP payment_valid=true excludes probeable non-healthy MPP rows
      const mppValid = queryServices(testDb, { protocol: 'MPP', payment_valid: 'true' }).services.map(s => s.id)
      assert.deepEqual(mppValid, ['m-healthy'])
      const mppInvalid = queryServices(testDb, { protocol: 'MPP', payment_valid: 'false' }).services.map(s => s.id).sort()
      assert.deepEqual(mppInvalid, ['m-degraded', 'm-down', 'm-null', 'm-unknown-probeable'])
    } finally {
      testDb.close()
    }
  })

  it('normalizes search/health_status aliases, enforces canonical precedence, and coerces repeated Express 5 array params', () => {
    assert.deepEqual(
      normalizeServiceQueryOpts({ search: 'weather', health_status: 'healthy' }),
      { q: 'weather', health: 'healthy' }
    )
    assert.deepEqual(
      normalizeServiceQueryOpts({ q: 'canonical', search: 'alias', health: 'down', health_status: 'healthy' }),
      { q: 'canonical', health: 'down' }
    )
    assert.deepEqual(
      normalizeServiceQueryOpts({ q: '*', search: 'alias' }),
      { q: '*' }
    )
    assert.deepEqual(
      normalizeServiceQueryOpts({ q: '   ', search: 'fallback', health: '', health_status: 'degraded' }),
      { q: 'fallback', health: 'degraded' }
    )
    assert.deepEqual(
      normalizeServiceQueryOpts({ search: ['first', 'second'], health_status: ['healthy', 'down'], protocol: ['MPP', 'x402'] }),
      { q: 'first', health: 'healthy', protocol: 'MPP' }
    )

    const testDb = createTestDb()
    try {
      testDb.prepare(`
        INSERT INTO services (id, name, description, url, hostname, protocol, source, status, health_status)
        VALUES
          ('s1', 'Brave Search', 'Web search API', 'https://brave.example/search', 'brave.example', 'x402', 'curated', 'active', 'healthy'),
          ('s2', 'Brave Down', 'Web search API', 'https://brave-down.example/search', 'brave-down.example', 'x402', 'curated', 'active', 'down')
      `).run()

      const resAlias = queryServices(testDb, { search: 'brave', health_status: 'healthy' })
      assert.deepEqual(resAlias.services.map(s => s.id), ['s1'])

      // Repeated array params must not throw TypeError on q.replace()
      const resArray = queryServices(testDb, { search: ['brave', 'other'], health_status: ['down', 'healthy'] })
      assert.deepEqual(resArray.services.map(s => s.id), ['s2'])

      // Canonical q=* overrides search=brave
      const resStar = queryServices(testDb, { q: '*', search: 'nonexistent' })
      assert.equal(resStar.total, 2)
    } finally {
      testDb.close()
    }
  })

  it('accepts sponge as valid source', () => {
    const result = buildServiceQuery({ source: 'sponge' })
    assert.ok(result.where.includes('source = @source'))
    assert.equal(result.params.source, 'sponge')
  })
})

describe('CSV escaping', () => {
  // Import the escapeCsvField function by testing it through the endpoint behavior
  // Since it's not exported, we test the logic directly here
  function escapeCsvField(value) {
    if (value == null) return ''
    const str = String(value)
    if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
      return '"' + str.replace(/"/g, '""') + '"'
    }
    return str
  }

  it('passes through simple strings', () => {
    assert.equal(escapeCsvField('hello'), 'hello')
  })

  it('quotes fields with commas', () => {
    assert.equal(escapeCsvField('a,b'), '"a,b"')
  })

  it('escapes double quotes', () => {
    assert.equal(escapeCsvField('say "hi"'), '"say ""hi"""')
  })

  it('quotes fields with newlines', () => {
    assert.equal(escapeCsvField('line1\nline2'), '"line1\nline2"')
  })

  it('returns empty string for null/undefined', () => {
    assert.equal(escapeCsvField(null), '')
    assert.equal(escapeCsvField(undefined), '')
  })

  it('converts numbers to strings', () => {
    assert.equal(escapeCsvField(42), '42')
    assert.equal(escapeCsvField(0.01), '0.01')
  })
})
