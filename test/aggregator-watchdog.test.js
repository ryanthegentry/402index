import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import db, { ensureAggregatorHealthSchema } from '../src/db.js'
import {
  BACKOFF_HOURS,
  sanitizeAggregatorError,
  shouldSkipAggregator,
  recordAggregatorSuccess,
  recordAggregatorFailure,
  getAggregatorsHealth,
} from '../src/aggregators/watchdog.js'
import { parseMppCurrency } from '../src/aggregators/mpp-utils.js'
import { extractMppPaymentDetails } from '../src/services/detect-protocol.js'
import { runScheduledPoller } from '../src/scheduler.js'
import { digestStatsCache, resetDigestStatsCache, computeDigestData } from '../src/routes/api/digest.js'
import { runStepsAsync } from '../src/services/stats-cache.js'

const originalFetch = globalThis.fetch
const originalEnv = { ...process.env }

function makeFreshDb() {
  const mem = new Database(':memory:')
  ensureAggregatorHealthSchema(mem)
  return mem
}

function makeMppChallengeRequest(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64url')
}

describe('ensureAggregatorHealthSchema', () => {
  it('is idempotent and adds zero SQLite triggers', () => {
    const mem = new Database(':memory:')
    ensureAggregatorHealthSchema(mem)
    ensureAggregatorHealthSchema(mem)

    const table = mem.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'aggregator_health'"
    ).get()
    assert.ok(table, 'aggregator_health table must exist')

    const cols = mem.prepare('PRAGMA table_info(aggregator_health)').all().map(c => c.name)
    for (const col of [
      'source',
      'last_run_at',
      'last_success_at',
      'last_error',
      'last_http_status',
      'consecutive_failures',
      'backoff_until',
      'last_api_count',
      'last_db_count',
      'last_drift_pct',
      'updated_at',
    ]) {
      assert.ok(cols.includes(col), `missing expected column: ${col}`)
    }

    const triggerCount = mem.prepare(
      "SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'trigger'"
    ).get().c
    assert.equal(triggerCount, 0, 'must not create any SQLite triggers')
    mem.close()
  })
})

describe('watchdog backoff schedule and state transitions', () => {
  it('applies exact 1h -> 2h -> 4h -> 12h -> 24h cap across failures 1..6 with UTC ISO-8601 timestamps', () => {
    assert.deepEqual(BACKOFF_HOURS, [1, 2, 4, 12, 24])
    const mem = makeFreshDb()
    const baseMs = Date.parse('2026-12-29T12:00:00.000Z')
    const expectedHours = [1, 2, 4, 12, 24, 24]

    // Seed a prior success so we can verify failure preserves last_success_at and counts
    recordAggregatorSuccess('mppscan', { apiCount: 50, dbCount: 50, driftPct: 0 }, mem, baseMs - 60_000)

    for (let i = 0; i < expectedHours.length; i++) {
      const nowMs = baseMs + i * 1000
      recordAggregatorFailure('mppscan', { httpStatus: 405, error: 'HTTP 405' }, mem, nowMs)
      const row = mem.prepare('SELECT * FROM aggregator_health WHERE source = ?').get('mppscan')
      assert.equal(row.consecutive_failures, i + 1)
      assert.equal(row.last_http_status, 405)
      assert.equal(row.last_error, 'HTTP 405')
      assert.equal(row.last_run_at, new Date(nowMs).toISOString())
      assert.equal(row.updated_at, new Date(nowMs).toISOString())
      assert.equal(row.last_success_at, new Date(baseMs - 60_000).toISOString(), 'last_success_at must be preserved on failure')
      assert.equal(row.last_api_count, 50, 'prior api count must be preserved on failure')
      assert.equal(row.last_db_count, 50, 'prior db count must be preserved on failure')
      assert.equal(row.last_drift_pct, 0, 'prior drift must be preserved on failure')
      assert.equal(
        row.backoff_until,
        new Date(nowMs + expectedHours[i] * 3_600_000).toISOString(),
        `failure #${i + 1} should back off for ${expectedHours[i]}h`,
      )
      assert.match(row.backoff_until, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    }

    mem.close()
  })

  it('shouldSkipAggregator skips before expiry, runs after expiry, respects graceMs, and resets on success', () => {
    const mem = makeFreshDb()
    const t0 = Date.parse('2026-12-29T12:00:00.000Z')
    const oneHour = 3_600_000

    assert.equal(shouldSkipAggregator('l402directory', mem, t0), false)

    recordAggregatorFailure('l402directory', { httpStatus: 503, error: 'HTTP 503' }, mem, t0)

    // Before expiry: skip
    assert.equal(shouldSkipAggregator('l402directory', mem, t0 + oneHour - 120_000), true)
    // Within 60s of expiry: default graceMs=0 still skips, graceMs=60_000 allows run
    assert.equal(shouldSkipAggregator('l402directory', mem, t0 + oneHour - 30_000), true)
    assert.equal(shouldSkipAggregator('l402directory', mem, t0 + oneHour - 30_000, { graceMs: 60_000 }), false)
    // Exactly at expiry: allow run
    assert.equal(shouldSkipAggregator('l402directory', mem, t0 + oneHour), false)
    // After expiry: allow run
    assert.equal(shouldSkipAggregator('l402directory', mem, t0 + oneHour + 1000), false)

    // Success immediately clears backoff & failure counters
    recordAggregatorSuccess('l402directory', { apiCount: 12, dbCount: 12, driftPct: 0 }, mem, t0 + 5000)
    assert.equal(shouldSkipAggregator('l402directory', mem, t0 + 5001), false)
    const row = mem.prepare('SELECT * FROM aggregator_health WHERE source = ?').get('l402directory')
    assert.equal(row.consecutive_failures, 0)
    assert.equal(row.backoff_until, null)
    assert.equal(row.last_error, null)
    assert.equal(row.last_http_status, null)
    assert.equal(row.last_api_count, 12)
    assert.equal(row.last_db_count, 12)
    assert.equal(row.last_drift_pct, 0)

    mem.close()
  })
})

describe('sanitizeAggregatorError and getAggregatorsHealth resilience', () => {
  it('strips URL userinfo/query strings, redacts credentials, removes newlines/control chars, and caps at 300 chars', () => {
    assert.equal(sanitizeAggregatorError(null), null)
    assert.equal(sanitizeAggregatorError(undefined), null)
    assert.equal(sanitizeAggregatorError('   \n\t  '), null)

    const err = new Error(
      'GET https://alice:superpass@api.example.com/v1/list?api_key=test-query-key&page=1 failed:\n' +
      'Authorization: Bearer test-bearer-value Basic dGVzdDp0ZXN0 token=test-tok-123 api_key=test-key-456 secret=test-sec-789\r\x00\x07done'
    )
    err.stack = 'Error: stack\n    at secretInternalFile.js:42:1'

    const sanitized = sanitizeAggregatorError(err)
    assert.ok(sanitized)
    assert.ok(!sanitized.includes('alice:superpass'), 'userinfo must be redacted')
    assert.ok(sanitized.includes('https://[REDACTED]@api.example.com/v1/list'), 'userinfo replaced with [REDACTED]')
    assert.ok(!sanitized.includes('test-query-key'), 'query string must be stripped')
    assert.ok(!sanitized.includes('?'), 'query string separator must be stripped')
    assert.ok(!sanitized.includes('test-bearer-value'), 'Bearer token must be redacted')
    assert.ok(!sanitized.includes('dGVzdDp0ZXN0'), 'Basic token must be redacted')
    assert.ok(!sanitized.includes('test-tok-123'), 'token= value must be redacted')
    assert.ok(!sanitized.includes('test-key-456'), 'api_key= value must be redacted')
    assert.ok(!sanitized.includes('test-sec-789'), 'secret= value must be redacted')
    assert.ok(!sanitized.includes('secretInternalFile'), 'stack trace must never be included')
    assert.doesNotMatch(sanitized, /[\x00-\x1f\x7f]/, 'control characters and newlines must be collapsed')

    const longInput = 'x'.repeat(450)
    const truncated = sanitizeAggregatorError(longInput)
    assert.equal(truncated.length, 300)
    assert.ok(truncated.endsWith('...'))
  })

  it('getAggregatorsHealth orders deterministically, caps at 50 rows, marks disabled satring, and catches DB faults', () => {
    const mem = makeFreshDb()
    const nowMs = Date.parse('2026-12-29T12:00:00.000Z')

    for (let i = 55; i >= 1; i--) {
      const name = `src-${String(i).padStart(2, '0')}`
      recordAggregatorSuccess(name, { apiCount: i, dbCount: i }, mem, nowMs - 1000)
    }

    const summary = getAggregatorsHealth(mem, { now: nowMs, env: { SATRING_ENABLED: 'false' } })
    assert.equal(summary.error, null)
    assert.equal(summary.sources.length, 50, 'must cap at LIMIT 50')
    assert.equal(summary.total, 50)
    assert.equal(summary.ok, 50)
    assert.equal(summary.failing, 0)
    assert.equal(summary.backed_off, 0)
    assert.equal(summary.sources[0].source, 'src-01')
    assert.equal(summary.sources[49].source, 'src-50')
    mem.close()

    // Status classification including disabled satring
    const mem2 = makeFreshDb()
    recordAggregatorSuccess('mpp', { apiCount: 10, dbCount: 10, driftPct: 0 }, mem2, nowMs)
    recordAggregatorFailure('mppscan', { httpStatus: 405, error: 'HTTP 405' }, mem2, nowMs)
    recordAggregatorFailure('satring', { httpStatus: 500, error: 'HTTP 500' }, mem2, nowMs)

    const s2 = getAggregatorsHealth(mem2, { now: nowMs + 1000, env: { SATRING_ENABLED: 'false' } })
    assert.equal(s2.total, 3)
    assert.equal(s2.ok, 1)
    assert.equal(s2.failing, 1)
    assert.equal(s2.backed_off, 1)
    const byName = Object.fromEntries(s2.sources.map(s => [s.source, s]))
    assert.equal(byName.mpp.status, 'ok')
    assert.equal(byName.mpp.in_backoff, false)
    assert.equal(byName.mppscan.status, 'backed_off')
    assert.equal(byName.mppscan.in_backoff, true)
    assert.equal(byName.satring.status, 'disabled')
    assert.equal(byName.satring.in_backoff, false)

    // Opt-out disabled classification for mppscan and l402directory
    recordAggregatorFailure('l402directory', { httpStatus: 503, error: 'HTTP 503' }, mem2, nowMs)
    const s3 = getAggregatorsHealth(mem2, {
      now: nowMs + 1000,
      env: { SATRING_ENABLED: 'false', MPPSCAN_ENABLED: 'false', L402DIRECTORY_ENABLED: ' FALSE ' },
    })
    assert.equal(s3.total, 4)
    assert.equal(s3.ok, 1)
    assert.equal(s3.failing, 0, 'disabled sources must be excluded from failing count')
    assert.equal(s3.backed_off, 0, 'disabled sources must be excluded from backed_off count')
    const byName3 = Object.fromEntries(s3.sources.map(s => [s.source, s]))
    assert.equal(byName3.mppscan.status, 'disabled')
    assert.equal(byName3.mppscan.in_backoff, false)
    assert.equal(byName3.l402directory.status, 'disabled')
    assert.equal(byName3.l402directory.in_backoff, false)

    // Unset env vars keep mppscan and l402directory enabled (opt-out semantics)
    const s4 = getAggregatorsHealth(mem2, { now: nowMs + 1000, env: { SATRING_ENABLED: 'false' } })
    const byName4 = Object.fromEntries(s4.sources.map(s => [s.source, s]))
    assert.equal(byName4.mppscan.status, 'backed_off')
    assert.equal(byName4.l402directory.status, 'backed_off')
    mem2.close()

    // SQLITE_FULL / broken DB handle never throws in any watchdog function
    const brokenDb = {
      prepare() {
        const e = new Error('database or disk is full')
        e.code = 'SQLITE_FULL'
        throw e
      },
    }
    assert.equal(shouldSkipAggregator('mpp', brokenDb, nowMs), false)
    assert.doesNotThrow(() => recordAggregatorSuccess('mpp', { apiCount: 1 }, brokenDb, nowMs))
    assert.doesNotThrow(() => recordAggregatorFailure('mpp', { httpStatus: 500, error: 'HTTP 500' }, brokenDb, nowMs))
    const degraded = getAggregatorsHealth(brokenDb, { now: nowMs })
    assert.equal(degraded.total, 0)
    assert.equal(degraded.ok, 0)
    assert.equal(degraded.failing, 0)
    assert.equal(degraded.backed_off, 0)
    assert.deepEqual(degraded.sources, [])
    assert.ok(degraded.error && degraded.error.includes('database or disk is full'))
  })
})

describe('MPP currency mapping (Tempo OUSD and Base USDC)', () => {
  it('maps Tempo OUSD and Base USDC case-insensitively in mpp-utils and detect-protocol without console.warn', () => {
    const warnCalls = []
    const origWarn = console.warn
    console.warn = (...args) => warnCalls.push(args.join(' '))

    try {
      // Tempo OUSD (mixed and lowercase)
      assert.equal(parseMppCurrency('0x20c0000000000000000000006a37DA5C996874BE'), 'OUSD')
      assert.equal(parseMppCurrency('0x20c0000000000000000000006a37da5c996874be'), 'OUSD')

      // Base USDC (mixed and lowercase)
      assert.equal(parseMppCurrency('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'), 'USDC')
      assert.equal(parseMppCurrency('0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'), 'USDC')

      assert.equal(warnCalls.length, 0, `unexpected warnings: ${warnCalls.join('; ')}`)

      // Sync with detect-protocol.js extractMppPaymentDetails
      const ousdDetails = extractMppPaymentDetails({
        method: 'tempo',
        intent: 'charge',
        request: makeMppChallengeRequest({
          currency: '0x20c0000000000000000000006a37DA5C996874BE',
          amount: '25000',
        }),
      })
      assert.equal(ousdDetails.payment_asset, 'OUSD')
      assert.equal(ousdDetails.price_usd, 0.025)

      const baseUsdcDetails = extractMppPaymentDetails({
        method: 'tempo',
        intent: 'charge',
        request: makeMppChallengeRequest({
          currency: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
          amount: '10000',
        }),
      })
      assert.equal(baseUsdcDetails.payment_asset, 'USDC')
      assert.equal(baseUsdcDetails.price_usd, 0.01)
    } finally {
      console.warn = origWarn
    }
  })
})

describe('pollMPP paid-endpoint drift and watchdog integration', () => {
  beforeEach(() => {
    db.prepare("DELETE FROM health_checks WHERE service_id IN (SELECT id FROM services WHERE source LIKE '%mpp%')").run()
    db.prepare("DELETE FROM services WHERE source LIKE '%mpp%'").run()
    db.prepare("DELETE FROM aggregator_health WHERE source = 'mpp'").run()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    db.prepare("DELETE FROM health_checks WHERE service_id IN (SELECT id FROM services WHERE source LIKE '%mpp%')").run()
    db.prepare("DELETE FROM services WHERE source LIKE '%mpp%'").run()
    db.prepare("DELETE FROM aggregator_health WHERE source = 'mpp'").run()
  })

  it('computes 0% drift with zero WARN on multi-endpoint fixture (2 services, 20 paid + 5 free endpoints)', async () => {
    const makeEndpoints = (prefix) => [
      ...Array.from({ length: 10 }, (_, i) => ({
        method: 'POST',
        path: `/${prefix}/paid-${i}`,
        description: `Paid ${i}`,
        payment: {
          intent: 'charge',
          method: 'tempo',
          currency: '0x20c0000000000000000000006a37DA5C996874BE',
          decimals: 6,
          amount: '10000',
        },
      })),
      ...Array.from({ length: 2 }, (_, i) => ({
        method: 'GET',
        path: `/${prefix}/free-${i}`,
        description: `Free ${i}`,
        payment: null,
      })),
    ]

    const fixture = {
      version: 1,
      services: [
        {
          id: 'svc-a',
          name: 'Service A',
          url: 'https://svca.mpp.example.com',
          categories: ['ai'],
          endpoints: [
            ...makeEndpoints('a'),
            { method: 'GET', path: '/a/free-extra', description: 'Free extra', payment: null },
          ],
        },
        {
          id: 'svc-b',
          name: 'Service B',
          url: 'https://svcb.mpp.example.com',
          categories: ['data'],
          endpoints: makeEndpoints('b'),
        },
      ],
    }

    const warnCalls = []
    const origWarn = console.warn
    console.warn = (...args) => warnCalls.push(args.join(' '))
    globalThis.fetch = async () => ({ ok: true, json: async () => fixture })

    try {
      const { pollMPP } = await import('../src/aggregators/mpp.js')
      const res = await pollMPP()

      assert.equal(res.new, 20)
      assert.equal(res.apiEndpointCount, 20)
      assert.equal(warnCalls.filter(w => w.includes('drift')).length, 0, `unexpected drift warning: ${warnCalls.join('; ')}`)
      assert.equal(warnCalls.filter(w => w.includes('Unknown currency')).length, 0)

      const health = db.prepare("SELECT * FROM aggregator_health WHERE source = 'mpp'").get()
      assert.ok(health)
      assert.equal(health.consecutive_failures, 0)
      assert.equal(health.last_api_count, 20)
      assert.equal(health.last_db_count, 20)
      assert.equal(health.last_drift_pct, 0)
    } finally {
      console.warn = origWarn
    }
  })

  it('guards against zero denominator on all-free fixture (apiEndpointCount = 0, driftPct = null, no WARN)', async () => {
    const allFree = {
      version: 1,
      services: [
        {
          id: 'free-svc',
          name: 'Free Only',
          url: 'https://free-only.mpp.example.com',
          categories: ['data'],
          endpoints: [
            { method: 'GET', path: '/health', payment: null },
            { method: 'GET', path: '/docs', payment: null },
          ],
        },
      ],
    }

    const warnCalls = []
    const origWarn = console.warn
    console.warn = (...args) => warnCalls.push(args.join(' '))
    globalThis.fetch = async () => ({ ok: true, json: async () => allFree })

    try {
      const { pollMPP } = await import('../src/aggregators/mpp.js')
      const res = await pollMPP()

      assert.equal(res.apiEndpointCount, 0)
      assert.equal(warnCalls.filter(w => w.includes('drift') || w.includes('NaN')).length, 0)

      const health = db.prepare("SELECT * FROM aggregator_health WHERE source = 'mpp'").get()
      assert.ok(health)
      assert.equal(health.consecutive_failures, 0)
      assert.equal(health.last_api_count, 0)
      assert.equal(health.last_drift_pct, null)
    } finally {
      console.warn = origWarn
    }
  })

  it('accounts for merged multi-source endpoints without false drift warnings', async () => {
    // Seed 2 existing mppscan rows that will be merged into 'mppscan,mpp' during pollMPP
    for (let i = 0; i < 2; i++) {
      db.prepare(`
        INSERT INTO services (id, name, url, protocol, source, source_id, provider_deleted, hostname)
        VALUES (?, ?, ?, 'MPP', 'mppscan', ?, 0, 'merged.mpp.example.com')
      `).run(crypto.randomUUID(), `Merged ${i}`, `https://merged.mpp.example.com/v1/ep-${i}`, `mppscan:${i}`)
    }

    const fixture = {
      version: 1,
      services: [{
        id: 'merged-svc',
        name: 'Merged Service',
        url: 'https://merged.mpp.example.com',
        categories: ['ai'],
        endpoints: Array.from({ length: 4 }, (_, i) => ({
          method: 'POST',
          path: `/v1/ep-${i}`,
          payment: {
            intent: 'charge',
            method: 'tempo',
            currency: '0x20c000000000000000000000b9537d11c60e8b50',
            decimals: 6,
            amount: '10000',
          },
        })),
      }],
    }

    const warnCalls = []
    const origWarn = console.warn
    console.warn = (...args) => warnCalls.push(args.join(' '))
    globalThis.fetch = async () => ({ ok: true, json: async () => fixture })

    try {
      const { pollMPP } = await import('../src/aggregators/mpp.js')
      const res = await pollMPP()
      assert.equal(res.apiEndpointCount, 4)
      assert.equal(warnCalls.filter(w => w.includes('drift')).length, 0)

      const health = db.prepare("SELECT * FROM aggregator_health WHERE source = 'mpp'").get()
      assert.equal(health.last_api_count, 4)
      assert.equal(health.last_db_count, 4)
      assert.equal(health.last_drift_pct, 0)
    } finally {
      console.warn = origWarn
    }
  })

  it('deduplicates multiple HTTP methods on the same paid URL without false drift', async () => {
    const fixture = {
      version: 1,
      services: [{
        id: 'dupe-method-svc',
        name: 'Dupe Method Service',
        url: 'https://dupemethod.mpp.example.com',
        categories: ['ai'],
        endpoints: [
          {
            method: 'GET',
            path: '/v1/item',
            payment: { intent: 'charge', method: 'tempo', currency: '0x20c000000000000000000000b9537d11c60e8b50', decimals: 6, amount: '10000' },
          },
          {
            method: 'POST',
            path: '/v1/item',
            payment: { intent: 'charge', method: 'tempo', currency: '0x20c000000000000000000000b9537d11c60e8b50', decimals: 6, amount: '20000' },
          },
        ],
      }],
    }

    const warnCalls = []
    const origWarn = console.warn
    console.warn = (...args) => warnCalls.push(args.join(' '))
    globalThis.fetch = async () => ({ ok: true, json: async () => fixture })

    try {
      const { pollMPP } = await import('../src/aggregators/mpp.js')
      const res = await pollMPP()
      assert.equal(res.apiEndpointCount, 1, 'same URL with GET + POST must count as 1 distinct paid endpoint')
      assert.equal(warnCalls.filter(w => w.includes('drift')).length, 0)

      const health = db.prepare("SELECT * FROM aggregator_health WHERE source = 'mpp'").get()
      assert.equal(health.last_api_count, 1)
      assert.equal(health.last_db_count, 1)
      assert.equal(health.last_drift_pct, 0)
    } finally {
      console.warn = origWarn
    }
  })
})

describe('poller watchdog recording (mppscan, l402directory, satring, bazaar)', () => {
  beforeEach(() => {
    db.prepare("DELETE FROM aggregator_health WHERE source IN ('mppscan', 'l402directory', 'satring', 'bazaar')").run()
    db.prepare("DELETE FROM sync_state WHERE key IN ('bazaar_offset', 'bazaar_last_full_pass')").run()
    db.prepare("DELETE FROM services WHERE url LIKE 'https://watchdog-bazaar-%'").run()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    process.env = { ...originalEnv }
    db.prepare("DELETE FROM aggregator_health WHERE source IN ('mppscan', 'l402directory', 'satring', 'bazaar')").run()
    db.prepare("DELETE FROM sync_state WHERE key IN ('bazaar_offset', 'bazaar_last_full_pass')").run()
    db.prepare("DELETE FROM services WHERE url LIKE 'https://watchdog-bazaar-%'").run()
  })

  it('pollMppscan records HTTP 405 failure with backoff using GET and encoded tRPC input', async () => {
    let seenUrl = null
    let seenMethod = null
    globalThis.fetch = async (url, opts) => {
      seenUrl = url
      seenMethod = opts?.method
      return { ok: false, status: 405 }
    }

    const { pollMppscan } = await import('../src/aggregators/mppscan.js')
    const res = await pollMppscan()
    assert.deepEqual(res, { new: 0, updated: 0, errors: 0, swept: 0 })
    assert.equal(seenUrl, 'https://mppscan.com/api/trpc/servers.list?input=%7B%22json%22%3A%7B%7D%7D')
    assert.equal(seenMethod, 'GET')

    const row = db.prepare("SELECT * FROM aggregator_health WHERE source = 'mppscan'").get()
    assert.ok(row)
    assert.equal(row.last_http_status, 405)
    assert.equal(row.last_error, 'HTTP 405')
    assert.equal(row.consecutive_failures, 1)
    assert.ok(row.backoff_until && Date.parse(row.backoff_until) > Date.now())
  })

  it('pollL402Directory disabled via L402DIRECTORY_ENABLED=false skips BTC rate + API fetch and leaves aggregator_health untouched', async () => {
    process.env.L402DIRECTORY_ENABLED = 'false'
    let fetchCalls = 0
    globalThis.fetch = async () => {
      fetchCalls++
      throw new Error('fetch must not be called when L402DIRECTORY_ENABLED=false')
    }

    const { pollL402Directory } = await import('../src/aggregators/l402directory.js')
    const res = await pollL402Directory()
    assert.deepEqual(res, { new: 0, updated: 0, errors: 0, skipped: true })
    assert.equal(fetchCalls, 0, 'must skip both fetchBtcUsdRate() and l402.directory fetch()')

    const row = db.prepare("SELECT * FROM aggregator_health WHERE source = 'l402directory'").get()
    assert.equal(row, undefined, 'disabled l402directory must not write to aggregator_health')
  })

  it('pollL402Directory records HTTP 503 failure with backoff and clears on direct recovery call', async () => {
    globalThis.fetch = async (url) => {
      if (String(url).includes('l402.directory')) return { ok: false, status: 503 }
      return { ok: true, json: async () => ({ bitcoin: { usd: 100000 } }) }
    }

    const { pollL402Directory } = await import('../src/aggregators/l402directory.js')
    const failRes = await pollL402Directory()
    assert.deepEqual(failRes, { new: 0, updated: 0, errors: 0 })

    const failedRow = db.prepare("SELECT * FROM aggregator_health WHERE source = 'l402directory'").get()
    assert.ok(failedRow)
    assert.equal(failedRow.last_http_status, 503)
    assert.equal(failedRow.last_error, 'HTTP 503')
    assert.equal(failedRow.consecutive_failures, 1)
    assert.ok(failedRow.backoff_until && Date.parse(failedRow.backoff_until) > Date.now())

    // Direct call MUST bypass backoff and reset on success
    globalThis.fetch = async (url) => {
      if (String(url).includes('l402.directory')) {
        return { ok: true, json: async () => ({ services: [], count: 0 }) }
      }
      return { ok: true, json: async () => ({ bitcoin: { usd: 100000 } }) }
    }
    await pollL402Directory()
    const recoveredRow = db.prepare("SELECT * FROM aggregator_health WHERE source = 'l402directory'").get()
    assert.equal(recoveredRow.consecutive_failures, 0)
    assert.equal(recoveredRow.backoff_until, null)
    assert.equal(recoveredRow.last_error, null)
  })

  it('pollSatring disabled leaves aggregator_health completely untouched', async () => {
    process.env.SATRING_ENABLED = 'false'
    const { pollSatring } = await import('../src/aggregators/satring.js')
    const res = await pollSatring()
    assert.deepEqual(res, { new: 0, updated: 0, skipped: true })

    const row = db.prepare("SELECT * FROM aggregator_health WHERE source = 'satring'").get()
    assert.equal(row, undefined, 'disabled satring must not write to aggregator_health')
  })

  it('pollBazaar records failure on page 1 zero-progress failure, but records success on page 2 failure while preserving return shape', async () => {
    // Case 1: Page 1 HTTP 500 -> pagesFetched=0 -> record failure
    globalThis.fetch = async () => ({ ok: false, status: 500 })
    const { pollBazaar } = await import('../src/aggregators/bazaar.js')
    const failRes = await pollBazaar()
    assert.deepEqual(Object.keys(failRes).sort(), ['errors', 'new', 'updated'])
    assert.deepEqual(failRes, { new: 0, updated: 0, errors: 0 })

    const failRow = db.prepare("SELECT * FROM aggregator_health WHERE source = 'bazaar'").get()
    assert.ok(failRow)
    assert.equal(failRow.consecutive_failures, 1)
    assert.equal(failRow.last_http_status, 500)
    assert.ok(failRow.backoff_until)

    // Case 2: Page 1 succeeds (1 item, total=150), Page 2 returns HTTP 500 -> pagesFetched=1 -> record success (no backoff)
    let pageCalls = 0
    globalThis.fetch = async () => {
      pageCalls++
      if (pageCalls === 1) {
        const url = 'https://watchdog-bazaar-p1.example.com/api'
        return {
          ok: true,
          status: 200,
          json: async () => ({
            pagination: { total: 150 },
            items: [{ resource: url, accepts: [{ resource: url, maxAmountRequired: '10000', network: 'base', description: 'P1' }] }],
          }),
        }
      }
      return { ok: false, status: 500 }
    }

    const partialRes = await pollBazaar()
    assert.deepEqual(Object.keys(partialRes).sort(), ['errors', 'new', 'updated'])
    assert.deepEqual(partialRes, { new: 1, updated: 0, errors: 0 })

    const partialRow = db.prepare("SELECT * FROM aggregator_health WHERE source = 'bazaar'").get()
    assert.equal(partialRow.consecutive_failures, 0, 'partial progress must record success, not backoff')
    assert.equal(partialRow.backoff_until, null)
  })
})

describe('runScheduledPoller', () => {
  it('skips backed-off sources, runs after expiry (with 60s grace), and suppresses derived refresh on skipped/zero-write runs', async () => {
    const mem = makeFreshDb()
    // Ensure scheduler_events table exists for runExclusive if lock overlap occurs
    mem.exec(`
      CREATE TABLE IF NOT EXISTS scheduler_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job TEXT NOT NULL,
        event TEXT NOT NULL,
        reason TEXT,
        detail TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `)

    const t0 = Date.parse('2026-12-29T12:00:00.000Z')
    recordAggregatorFailure('sched-test', { httpStatus: 503, error: 'HTTP 503' }, mem, t0)

    let pollCalls = 0
    let refreshCalls = 0

    // 1. Backed off (30m before expiry): skipped, neither pollFn nor onDataChanged runs
    const r1 = await runScheduledPoller(
      'sched-test',
      async () => { pollCalls++; return { new: 5, updated: 0, swept: 0 } },
      { database: mem, now: () => t0 + 30 * 60_000, onDataChanged: () => { refreshCalls++ } },
    )
    assert.deepEqual(r1, { skipped: true, reason: 'backoff' })
    assert.equal(pollCalls, 0)
    assert.equal(refreshCalls, 0)

    // 2. Within default 60s grace before 1h expiry: runs, zero-write suppresses onDataChanged
    const r2 = await runScheduledPoller(
      'sched-test',
      async () => { pollCalls++; return { new: 0, updated: 0, swept: 0 } },
      { database: mem, now: () => t0 + 3_600_000 - 30_000, onDataChanged: () => { refreshCalls++ } },
    )
    assert.deepEqual(r2, { new: 0, updated: 0, swept: 0 })
    assert.equal(pollCalls, 1)
    assert.equal(refreshCalls, 0, 'zero-write run must not trigger derived refresh')

    // 3. Disabled/skipped poller result suppresses onDataChanged
    const r3 = await runScheduledPoller(
      'sched-test',
      async () => { pollCalls++; return { new: 0, updated: 0, skipped: true } },
      { database: mem, now: () => t0 + 3_600_000 + 1000, onDataChanged: () => { refreshCalls++ } },
    )
    assert.equal(r3.skipped, true)
    assert.equal(refreshCalls, 0, 'skipped poller must not trigger derived refresh')

    // 4. Write/sweep result triggers onDataChanged
    const r4 = await runScheduledPoller(
      'sched-test',
      async () => { pollCalls++; return { new: 0, updated: 0, swept: 2 } },
      { database: mem, now: () => t0 + 3_600_000 + 2000, onDataChanged: () => { refreshCalls++ } },
    )
    assert.equal(r4.swept, 2)
    assert.equal(refreshCalls, 1, 'swept > 0 must trigger derived refresh')

    // 5. In-flight lock overlap skips without writing to aggregator_health or calling onDataChanged
    let release
    const inFlight = runScheduledPoller(
      'sched-overlap',
      () => new Promise(resolve => { release = resolve }),
      { database: mem, now: () => t0, onDataChanged: () => { refreshCalls++ } },
    )
    const overlapRes = await runScheduledPoller(
      'sched-overlap',
      async () => ({ new: 99, updated: 0, swept: 0 }),
      { database: mem, now: () => t0 + 100, onDataChanged: () => { refreshCalls++ } },
    )
    assert.deepEqual(overlapRes, { skipped: true })
    assert.equal(mem.prepare("SELECT * FROM aggregator_health WHERE source = 'sched-overlap'").get(), undefined)
    release({ new: 0, updated: 0, swept: 0 })
    await inFlight
    assert.equal(refreshCalls, 1, 'overlap skip and zero-write completion must not trigger derived refresh')

    mem.close()
  })
})

describe('GET /api/v1/digest live aggregators block', () => {
  it('returns live aggregators telemetry outside digestStatsCache and reflects immediate mutations', async () => {
    const { startServer, stopServer } = await import('./helpers/server.js')
    const key = process.env.DIGEST_API_KEY || 'test-digest-key'
    process.env.DIGEST_API_KEY = key
    const base = await startServer()

    try {
      db.prepare("DELETE FROM aggregator_health WHERE source IN ('mppscan', 'mpp')").run()
      resetDigestStatsCache()

      // Verify aggregators is NOT part of computeDigestData / digestStatsCache snapshot
      const cachedSnapshot = await runStepsAsync(computeDigestData(db))
      assert.equal('aggregators' in cachedSnapshot, false, 'aggregators must live outside digestStatsCache')

      recordAggregatorSuccess('mpp', { apiCount: 100, dbCount: 100, driftPct: 0 }, db)

      const res1 = await fetch(`${base}/api/v1/digest`, {
        headers: { Authorization: `Bearer ${key}` },
      })
      assert.equal(res1.status, 200)
      const body1 = await res1.json()
      assert.ok(body1.aggregators && typeof body1.aggregators === 'object')
      assert.equal(body1.aggregators.error, null)
      assert.ok(body1.aggregators.sources.some(s => s.source === 'mpp' && s.status === 'ok'))

      // Mutate aggregator_health without invalidating digestStatsCache — next response must reflect it immediately
      recordAggregatorFailure('mppscan', { httpStatus: 405, error: 'HTTP 405' }, db)

      const res2 = await fetch(`${base}/api/v1/digest`, {
        headers: { Authorization: `Bearer ${key}` },
      })
      assert.equal(res2.status, 200)
      const body2 = await res2.json()
      const mppscan = body2.aggregators.sources.find(s => s.source === 'mppscan')
      assert.ok(mppscan, 'live aggregators must reflect new failure immediately')
      assert.equal(mppscan.status, 'backed_off')
      assert.equal(mppscan.last_http_status, 405)
      assert.equal(mppscan.in_backoff, true)
      assert.ok(body2.aggregators.backed_off >= 1)
    } finally {
      db.prepare("DELETE FROM aggregator_health WHERE source IN ('mppscan', 'mpp')").run()
      process.env = { ...originalEnv }
      await stopServer()
    }
  })
})
