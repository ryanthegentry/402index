import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createTestDb } from './helpers/test-db.js'
import db from '../src/db.js'
import { ensureGraphTablesSchema } from '../src/db.js'
import * as serviceParamsMod from '../src/queries/service-params.js'
import * as countCacheMod from '../src/queries/services-count-cache.js'
import * as searchCacheMod from '../src/queries/services-search-cache.js'
import * as servicesMod from '../src/queries/services.js'
import * as apiServicesRouteMod from '../src/routes/api/services.js'
import { homePage } from '../src/views/home.js'
import { openapiSpec } from '../src/openapi.js'
import { apiDocsPage } from '../src/views/api-docs.js'
import { resetProvider } from '../src/services/l402-provider.js'
import { startServer, stopServer } from './helpers/server.js'

const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '')
const MOCK_L402_AUTH = `L402 dGVzdA==:${'0'.repeat(64)}`

function seedRows(database, rows) {
  const ins = database.prepare(`
    INSERT OR REPLACE INTO services (
      id, name, description, url, hostname, protocol, category, source,
      health_status, status, provider_deleted, is_template, is_demo,
      featured, domain_verified, verified, price_usd
    ) VALUES (
      @id, @name, @description, @url, @hostname, @protocol, @category, @source,
      @health_status, @status, @provider_deleted, @is_template, @is_demo,
      @featured, @domain_verified, @verified, @price_usd
    )
  `)
  const tx = database.transaction((items) => {
    for (const r of items) {
      ins.run({
        description: `${r.name} description`,
        hostname: 'example.com',
        category: 'ai',
        source: 'bazaar',
        health_status: 'healthy',
        status: 'active',
        provider_deleted: 0,
        is_template: 0,
        is_demo: 0,
        featured: 0,
        domain_verified: 0,
        verified: 0,
        price_usd: 0.01,
        ...r,
      })
    }
  })
  tx(rows)
}

function captureEnv(keys) {
  const saved = {}
  for (const k of keys) {
    saved[k] = process.env[k]
  }
  return saved
}

function restoreEnv(saved) {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
}

const TRACKED_ENV_KEYS = [
  'SERVICES_COUNT_CACHE_TTL_MS',
  'SERVICES_SEARCH_CACHE_TTL_MS',
  'MAX_SERVICES_OFFSET',
  'OPENAI_API_KEY',
  'QUERY_RATE_LIMIT_PER_MIN',
  'QUERY_RATE_LIMIT_PER_HOUR',
  'L402_ENABLED',
  'L402_GATEWAY',
  'NODE_ENV',
]

describe('Zero-dependency leaf modules and re-exports (#581)', () => {
  it('keeps service-params, services-count-cache, and services-search-cache free of imports and background timers', () => {
    for (const rel of [
      'src/queries/service-params.js',
      'src/queries/services-count-cache.js',
      'src/queries/services-search-cache.js',
    ]) {
      const src = readFileSync(`${ROOT}/${rel}`, 'utf8')
      assert.equal(/^\s*import\s+/m.test(src), false, `${rel} must be a zero-dependency leaf module with no imports`)
      assert.equal(/\bsetInterval\b|\bsetTimeout\b/.test(src), false, `${rel} must not schedule background timers`)
    }
  })

  it('exports helpers from service-params.js and re-exports from services.js and routes/api/services.js', () => {
    assert.equal(typeof serviceParamsMod.asciiLower, 'function')
    assert.equal(typeof serviceParamsMod.classifyQueryShape, 'function')
    assert.equal(serviceParamsMod.DEFAULT_MAX_SERVICES_OFFSET, 2_000)
    assert.equal(typeof serviceParamsMod.resolveMaxServicesOffset, 'function')

    assert.equal(servicesMod.classifyQueryShape, serviceParamsMod.classifyQueryShape)
    assert.equal(apiServicesRouteMod.resolveMaxServicesOffset, serviceParamsMod.resolveMaxServicesOffset)
  })

  it('enforces browse 100-entry LRU cap, partition isolation, key-length cap, and full reset in services-search-cache', async () => {
    assert.equal(searchCacheMod.MAX_SERVICES_BROWSE_CACHE_ENTRIES, 100)
    assert.equal(searchCacheMod.MAX_SERVICES_SEARCH_CACHE_KEY_LENGTH, 2048)

    searchCacheMod.resetServicesSearchCache()
    try {
      // Seed 1 search entry
      let searchCalls = 0
      await searchCacheMod.getOrComputeServicesSearchCache({
        key: 'search-k0',
        ttlMs: 30_000,
        partition: 'search',
        compute: async () => ({ id: ++searchCalls }),
      })

      // Fill 101 browse entries -> browse-k0 is evicted, search-k0 stays cached
      for (let i = 0; i < 101; i++) {
        await searchCacheMod.getOrComputeServicesSearchCache({
          key: `browse-k${i}`,
          ttlMs: 30_000,
          partition: 'browse',
          compute: async () => ({ i }),
        })
      }

      let browse0Calls = 0
      await searchCacheMod.getOrComputeServicesSearchCache({
        key: 'browse-k0',
        ttlMs: 30_000,
        partition: 'browse',
        compute: async () => ({ recomputed: ++browse0Calls }),
      })
      assert.equal(browse0Calls, 1, 'browse-k0 must be evicted after 101 browse entries')

      await searchCacheMod.getOrComputeServicesSearchCache({
        key: 'search-k0',
        ttlMs: 30_000,
        partition: 'search',
        compute: async () => ({ id: ++searchCalls }),
      })
      assert.equal(searchCalls, 1, 'search-k0 must not be evicted by browse partition churn')

      // Non-string and >2048-char keys bypass cache
      let nonStringCalls = 0
      await searchCacheMod.getOrComputeServicesSearchCache({ key: null, ttlMs: 30_000, compute: async () => ++nonStringCalls })
      await searchCacheMod.getOrComputeServicesSearchCache({ key: null, ttlMs: 30_000, compute: async () => ++nonStringCalls })
      assert.equal(nonStringCalls, 2)

      let longKeyCalls = 0
      const longKey = 'k'.repeat(2049)
      await searchCacheMod.getOrComputeServicesSearchCache({ key: longKey, ttlMs: 30_000, compute: async () => ++longKeyCalls })
      await searchCacheMod.getOrComputeServicesSearchCache({ key: longKey, ttlMs: 30_000, compute: async () => ++longKeyCalls })
      assert.equal(longKeyCalls, 2)

      // resetServicesSearchCache clears both partitions
      searchCacheMod.resetServicesSearchCache()
      await searchCacheMod.getOrComputeServicesSearchCache({
        key: 'search-k0',
        ttlMs: 30_000,
        partition: 'search',
        compute: async () => ({ id: ++searchCalls }),
      })
      assert.equal(searchCalls, 2)
    } finally {
      searchCacheMod.resetServicesSearchCache()
    }
  })
})

describe('services-count-cache unit behavior (#581)', () => {
  let savedEnv
  const origDateNow = Date.now

  beforeEach(() => {
    savedEnv = captureEnv(TRACKED_ENV_KEYS)
    countCacheMod.resetServicesCountCache()
    Date.now = origDateNow
  })

  afterEach(() => {
    Date.now = origDateNow
    restoreEnv(savedEnv)
    countCacheMod.resetServicesCountCache()
  })

  it('exports expected constants and returns plain synchronous non-negative integers', () => {
    assert.equal(countCacheMod.DEFAULT_SERVICES_COUNT_CACHE_TTL_MS, 60_000)
    assert.equal(countCacheMod.MAX_SERVICES_COUNT_CACHE_ENTRIES, 500)
    assert.equal(countCacheMod.MAX_SERVICES_COUNT_CACHE_QUERY_LENGTH, 258)
    assert.equal(countCacheMod.MAX_SERVICES_COUNT_CACHE_KEY_LENGTH, 4096)

    process.env.SERVICES_COUNT_CACHE_TTL_MS = '60000'
    const fakeDb = {}
    let calls = 0
    const res1 = countCacheMod.getOrComputeServicesCount({
      db: fakeDb,
      countJoin: '',
      where: 'WHERE protocol = @protocol',
      params: { protocol: 'x402', extra: undefined },
      compute: () => {
        calls++
        return 42
      },
    })
    assert.equal(res1, 42)
    assert.equal(typeof res1, 'number')
    assert.equal(res1 instanceof Promise, false)
    assert.equal(calls, 1)

    // Key-order independent + omits undefined params
    const res2 = countCacheMod.getOrComputeServicesCount({
      db: fakeDb,
      countJoin: '',
      where: 'WHERE protocol = @protocol',
      params: { unused: undefined, protocol: 'x402' },
      compute: () => {
        calls++
        return 99
      },
    })
    assert.equal(res2, 42)
    assert.equal(calls, 1)
  })

  it('enforces 500-entry LRU eviction, refreshes recency on hit, and expires entries lazily by TTL', () => {
    let now = 1_000_000
    Date.now = () => now
    const fakeDb = {}

    for (let i = 0; i < 500; i++) {
      const val = countCacheMod.getOrComputeServicesCount({
        db: fakeDb,
        countJoin: '',
        where: `WHERE idx = ${i}`,
        params: { i },
        ttlMs: 10_000,
        compute: () => i,
      })
      assert.equal(val, i)
    }

    // Touch entry 0 so entry 1 becomes least recently used
    let calls0 = 0
    assert.equal(
      countCacheMod.getOrComputeServicesCount({
        db: fakeDb,
        countJoin: '',
        where: 'WHERE idx = 0',
        params: { i: 0 },
        ttlMs: 10_000,
        compute: () => {
          calls0++
          return 999
        },
      }),
      0,
    )
    assert.equal(calls0, 0)

    // Insert 501st entry -> evicts entry 1, keeps entry 0
    countCacheMod.getOrComputeServicesCount({
      db: fakeDb,
      countJoin: '',
      where: 'WHERE idx = 500',
      params: { i: 500 },
      ttlMs: 10_000,
      compute: () => 500,
    })

    let calls1 = 0
    assert.equal(
      countCacheMod.getOrComputeServicesCount({
        db: fakeDb,
        countJoin: '',
        where: 'WHERE idx = 1',
        params: { i: 1 },
        ttlMs: 10_000,
        compute: () => {
          calls1++
          return 1001
        },
      }),
      1001,
      'Entry 1 should have been evicted as LRU',
    )
    assert.equal(calls1, 1)

    // Entry 0 still cached before TTL expiry
    assert.equal(
      countCacheMod.getOrComputeServicesCount({
        db: fakeDb,
        countJoin: '',
        where: 'WHERE idx = 0',
        params: { i: 0 },
        ttlMs: 10_000,
        compute: () => {
          calls0++
          return 777
        },
      }),
      0,
    )
    assert.equal(calls0, 0)

    // Advance past TTL -> lazy expiry recomputes
    now += 10_001
    assert.equal(
      countCacheMod.getOrComputeServicesCount({
        db: fakeDb,
        countJoin: '',
        where: 'WHERE idx = 0',
        params: { i: 0 },
        ttlMs: 10_000,
        compute: () => {
          calls0++
          return 777
        },
      }),
      777,
    )
    assert.equal(calls0, 1)
  })

  it('respects SERVICES_COUNT_CACHE_TTL_MS=0, non-finite/negative ttlMs, WeakMap DB isolation, oversized q/key bypass, and never caches errors or invalid counts', () => {
    assert.equal(countCacheMod.resolveServicesCountCacheTtlMs({}), 60_000)
    assert.equal(countCacheMod.resolveServicesCountCacheTtlMs({ SERVICES_COUNT_CACHE_TTL_MS: '0' }), 0)
    assert.equal(countCacheMod.resolveServicesCountCacheTtlMs({ SERVICES_COUNT_CACHE_TTL_MS: '15000.9' }), 15_000)
    assert.equal(countCacheMod.resolveServicesCountCacheTtlMs({ SERVICES_COUNT_CACHE_TTL_MS: '-5' }), 60_000)
    assert.equal(countCacheMod.resolveServicesCountCacheTtlMs({ SERVICES_COUNT_CACHE_TTL_MS: 'bogus' }), 60_000)

    const dbA = {}
    const dbB = {}

    // WeakMap DB isolation
    let callsA = 0
    let callsB = 0
    assert.equal(
      countCacheMod.getOrComputeServicesCount({ db: dbA, countJoin: '', where: 'WHERE 1=1', params: {}, ttlMs: 60_000, compute: () => ++callsA }),
      1,
    )
    assert.equal(
      countCacheMod.getOrComputeServicesCount({ db: dbB, countJoin: '', where: 'WHERE 1=1', params: {}, ttlMs: 60_000, compute: () => (callsB += 10) }),
      10,
    )
    assert.equal(
      countCacheMod.getOrComputeServicesCount({ db: dbA, countJoin: '', where: 'WHERE 1=1', params: {}, ttlMs: 60_000, compute: () => ++callsA }),
      1,
    )
    assert.equal(callsA, 1)
    assert.equal(callsB, 10)

    // SERVICES_COUNT_CACHE_TTL_MS=0 disables caching dynamically
    process.env.SERVICES_COUNT_CACHE_TTL_MS = '0'
    let disabledCalls = 0
    for (let i = 0; i < 3; i++) {
      const v = countCacheMod.getOrComputeServicesCount({
        db: dbA,
        countJoin: '',
        where: 'WHERE disabled=1',
        params: {},
        compute: () => ++disabledCalls,
      })
      assert.equal(v, i + 1)
    }
    assert.equal(disabledCalls, 3)

    // Non-finite / negative / zero ttlMs bypasses
    for (const badTtl of [0, -1, NaN, Infinity, -Infinity]) {
      let c = 0
      countCacheMod.getOrComputeServicesCount({ db: dbA, countJoin: '', where: `WHERE bad=${String(badTtl)}`, params: {}, ttlMs: badTtl, compute: () => ++c })
      countCacheMod.getOrComputeServicesCount({ db: dbA, countJoin: '', where: `WHERE bad=${String(badTtl)}`, params: {}, ttlMs: badTtl, compute: () => ++c })
      assert.equal(c, 2, `ttlMs=${String(badTtl)} must bypass cache`)
    }

    // Oversized params.q (> 258) bypasses
    let longQCalls = 0
    const longQ = `%${'a'.repeat(257)}%` // 259 chars > 258
    countCacheMod.getOrComputeServicesCount({ db: dbA, countJoin: '', where: 'WHERE name LIKE @q', params: { q: longQ }, ttlMs: 60_000, compute: () => ++longQCalls })
    countCacheMod.getOrComputeServicesCount({ db: dbA, countJoin: '', where: 'WHERE name LIKE @q', params: { q: longQ }, ttlMs: 60_000, compute: () => ++longQCalls })
    assert.equal(longQCalls, 2, 'params.q.length > 258 must bypass cache')

    // Exactly 258 chars IS cached
    let exactQCalls = 0
    const exactQ = `%${'b'.repeat(256)}%` // 258 chars
    countCacheMod.getOrComputeServicesCount({ db: dbA, countJoin: '', where: 'WHERE name LIKE @q', params: { q: exactQ }, ttlMs: 60_000, compute: () => ++exactQCalls })
    countCacheMod.getOrComputeServicesCount({ db: dbA, countJoin: '', where: 'WHERE name LIKE @q', params: { q: exactQ }, ttlMs: 60_000, compute: () => ++exactQCalls })
    assert.equal(exactQCalls, 1, 'params.q.length === 258 should be cached')

    // Oversized serialized key (> 4096) bypasses
    let bigKeyCalls = 0
    const bigCategory = 'x'.repeat(4100)
    countCacheMod.getOrComputeServicesCount({ db: dbA, countJoin: '', where: 'WHERE category = @category', params: { category: bigCategory }, ttlMs: 60_000, compute: () => ++bigKeyCalls })
    countCacheMod.getOrComputeServicesCount({ db: dbA, countJoin: '', where: 'WHERE category = @category', params: { category: bigCategory }, ttlMs: 60_000, compute: () => ++bigKeyCalls })
    assert.equal(bigKeyCalls, 2, 'Serialized key > 4096 chars must bypass cache')

    // Thrown error is never cached
    let throwCalls = 0
    assert.throws(() => {
      countCacheMod.getOrComputeServicesCount({
        db: dbA,
        countJoin: '',
        where: 'WHERE err=1',
        params: {},
        ttlMs: 60_000,
        compute: () => {
          throwCalls++
          throw new Error('boom')
        },
      })
    }, /boom/)
    assert.equal(
      countCacheMod.getOrComputeServicesCount({
        db: dbA,
        countJoin: '',
        where: 'WHERE err=1',
        params: {},
        ttlMs: 60_000,
        compute: () => {
          throwCalls++
          return 7
        },
      }),
      7,
    )
    assert.equal(throwCalls, 2)

    // Negative / non-integer values are never cached
    for (const invalidVal of [-1, 1.5, NaN, Infinity, null, undefined, '5']) {
      let invalidCalls = 0
      const r1 = countCacheMod.getOrComputeServicesCount({
        db: dbA,
        countJoin: '',
        where: `WHERE inv=${String(invalidVal)}`,
        params: {},
        ttlMs: 60_000,
        compute: () => {
          invalidCalls++
          return invalidVal
        },
      })
      const r2 = countCacheMod.getOrComputeServicesCount({
        db: dbA,
        countJoin: '',
        where: `WHERE inv=${String(invalidVal)}`,
        params: {},
        ttlMs: 60_000,
        compute: () => {
          invalidCalls++
          return 12
        },
      })
      assert.equal(Object.is(r1, invalidVal), true)
      assert.equal(r2, 12)
      assert.equal(invalidCalls, 2, `Invalid result ${String(invalidVal)} must not be cached`)
    }
  })
})

describe('Real :memory: SQLite queryServices() and queryServicesHybrid() count caching + base-10 radix (#581)', () => {
  let savedEnv

  beforeEach(() => {
    savedEnv = captureEnv(TRACKED_ENV_KEYS)
    countCacheMod.resetServicesCountCache()
    searchCacheMod.resetServicesSearchCache()
  })

  afterEach(() => {
    restoreEnv(savedEnv)
    resetProvider()
    countCacheMod.resetServicesCountCache()
    searchCacheMod.resetServicesSearchCache()
  })

  it('runs SELECT COUNT(*) once across offsets 0/200/400 and differing sorts, caches distinct filters separately, respects TTL=0, preserves uuid_id fallback, and skips COUNT in cursor mode', () => {
    const mem = createTestDb()
    ensureGraphTablesSchema(mem)
    try {
      const embeddedUuid = '99999999-8888-7777-6666-555555555581'
      const rows = []
      for (let i = 0; i < 450; i++) {
        rows.push({
          id: `x402-${String(i).padStart(4, '0')}`,
          name: `X402 Svc ${String(i).padStart(4, '0')}`,
          url: `https://x402-${i}.example/api`,
          hostname: `x402-${i}.example`,
          protocol: 'x402',
          price_usd: 0.01 + (i % 10) * 0.001,
        })
      }
      for (let i = 0; i < 15; i++) {
        rows.push({
          id: `l402-${String(i).padStart(4, '0')}`,
          name: `L402 Svc ${i}`,
          description: i === 0 ? `Mentions ${embeddedUuid}` : `L402 desc ${i}`,
          url: `https://l402-${i}.example/api`,
          hostname: `l402-${i}.example`,
          protocol: 'L402',
          price_usd: 0.02,
        })
      }
      seedRows(mem, rows)

      // Warm WeakMap schema metadata caches first
      process.env.SERVICES_COUNT_CACHE_TTL_MS = '0'
      servicesMod.queryServices(mem, { protocol: 'x402', rawLimit: '10' }, servicesMod.API_COLUMNS)

      // Spy on COUNT(*) SQL executions
      let countQueries = 0
      const origPrepare = mem.prepare.bind(mem)
      mem.prepare = (sql) => {
        if (/SELECT\s+COUNT\(\*\)\s+as\s+c\s+FROM\s+services/i.test(String(sql))) {
          countQueries++
        }
        return origPrepare(sql)
      }

      process.env.SERVICES_COUNT_CACHE_TTL_MS = '60000'
      countCacheMod.resetServicesCountCache()

      // Same filter set across offsets 0, 200, 400 and differing sorts -> 1 COUNT(*)
      const p0 = servicesMod.queryServices(mem, { protocol: 'x402', rawLimit: '50', rawOffset: '0' }, servicesMod.API_COLUMNS)
      const p200 = servicesMod.queryServices(mem, { protocol: 'x402', rawLimit: '50', rawOffset: '200', sort: 'name', order: 'asc' }, servicesMod.API_COLUMNS)
      const p400 = servicesMod.queryServices(mem, { protocol: 'x402', rawLimit: '50', rawOffset: '400', sort: 'price', order: 'desc' }, servicesMod.API_COLUMNS)

      assert.equal(p0.total, 450)
      assert.equal(p200.total, 450)
      assert.equal(p400.total, 450)
      assert.equal(countQueries, 1, 'Same filter set across offsets and sorts must execute SELECT COUNT(*) only once')

      // Distinct filter set (protocol=L402) caches separately
      const l402Page = servicesMod.queryServices(mem, { protocol: 'L402', rawLimit: '10', rawOffset: '0' }, servicesMod.API_COLUMNS)
      assert.equal(l402Page.total, 15)
      assert.equal(countQueries, 2, 'Distinct filter set must compute and cache its own count')

      // Repeat L402 hits cache
      const l402Page2 = servicesMod.queryServices(mem, { protocol: 'L402', rawLimit: '10', rawOffset: '10' }, servicesMod.API_COLUMNS)
      assert.equal(l402Page2.total, 15)
      assert.equal(countQueries, 2)

      // SERVICES_COUNT_CACHE_TTL_MS=0 recounts every call
      process.env.SERVICES_COUNT_CACHE_TTL_MS = '0'
      servicesMod.queryServices(mem, { protocol: 'x402', rawLimit: '10', rawOffset: '0' }, servicesMod.API_COLUMNS)
      servicesMod.queryServices(mem, { protocol: 'x402', rawLimit: '10', rawOffset: '10' }, servicesMod.API_COLUMNS)
      assert.equal(countQueries, 4, 'SERVICES_COUNT_CACHE_TTL_MS=0 must recount on every call')

      // uuid_id fast path bypasses count cache and still falls back to LIKE on total === 0
      process.env.SERVICES_COUNT_CACHE_TTL_MS = '60000'
      const uuidFallback = servicesMod.queryServices(mem, { q: embeddedUuid }, servicesMod.API_COLUMNS)
      assert.equal(uuidFallback.total, 1)
      assert.deepEqual(uuidFallback.services.map(s => s.id), ['l402-0000'])

      // Cursor mode returns total: null with zero COUNT(*)
      const beforeCursorCounts = countQueries
      const cursorRes = servicesMod.queryServices(mem, { protocol: 'x402', cursor: '', rawLimit: '10' }, servicesMod.API_COLUMNS)
      assert.equal(cursorRes.total, null)
      assert.equal(cursorRes.services.length, 10)
      assert.equal(countQueries, beforeCursorCounts, 'Cursor mode must execute zero COUNT(*) queries')
    } finally {
      mem.close()
    }
  })

  it('reuses services-count-cache in queryServicesHybrid() getLikeCount() when likeServices.length >= likeCap (>= 1050 matches)', async () => {
    const mem = createTestDb()
    ensureGraphTablesSchema(mem)
    try {
      delete process.env.OPENAI_API_KEY
      process.env.SERVICES_COUNT_CACHE_TTL_MS = '60000'

      const rows = []
      for (let i = 0; i < 1060; i++) {
        rows.push({
          id: `hyb-cnt-${String(i).padStart(4, '0')}`,
          name: `BulkWeather API ${String(i).padStart(4, '0')}`,
          url: `https://bulkweather-${i}.example/api`,
          hostname: `bulkweather-${i}.example`,
          protocol: 'x402',
        })
      }
      seedRows(mem, rows)

      let countQueries = 0
      const origPrepare = mem.prepare.bind(mem)
      mem.prepare = (sql) => {
        if (/SELECT\s+COUNT\(\*\)\s+as\s+c\s+FROM\s+services/i.test(String(sql))) {
          countQueries++
        }
        return origPrepare(sql)
      }

      const page1 = await servicesMod.queryServicesHybrid(mem, { q: 'BulkWeather', rawLimit: '50', rawOffset: '0' }, servicesMod.API_COLUMNS)
      const page2 = await servicesMod.queryServicesHybrid(mem, { q: 'BulkWeather', rawLimit: '50', rawOffset: '50' }, servicesMod.API_COLUMNS)

      assert.equal(page1.degradedReason, 'no-api-key')
      assert.equal(page2.degradedReason, 'no-api-key')
      assert.equal(page1.total, 1060)
      assert.equal(page2.total, 1060)
      assert.equal(page1.services.length, 50)
      assert.equal(page2.services.length, 50)
      assert.equal(countQueries, 1, 'getLikeCount() across offset=0 and offset=50 must run SELECT COUNT(*) only once')
    } finally {
      mem.close()
    }
  })

  it('parses rawLimit and rawOffset strictly in base 10 in buildServiceQuery()', () => {
    const qOffset = servicesMod.buildServiceQuery({ rawOffset: '0x186a0' })
    assert.equal(qOffset.offset, 0, '0x186a0 must parse as 0 in base 10, not 100000')

    const qLimit = servicesMod.buildServiceQuery({ rawLimit: '0x32' })
    assert.equal(qLimit.limit, 1, '0x32 must parse as 0 in base 10 and clamp to 1, not 50')
  })
})

describe('HTTP GET /api/v1/services browse cache, literal-shape coalescing, radix safety, and /directory clamp (#581)', () => {
  let API
  let savedEnv
  const seededIds = []

  before(async () => {
    savedEnv = captureEnv(TRACKED_ENV_KEYS)
    const uuidTarget = '550e8400-e29b-41d4-a716-446655440581'
    const fixtures = [
      {
        id: uuidTarget,
        name: 'RedBTCo API',
        description: 'Bitcoin data service',
        url: 'https://redbtco.com/v1/data',
        hostname: 'redbtco.com',
        protocol: 'x402',
        category: 'data',
      },
      {
        id: 'http-581-cafe-upper',
        name: 'Cafe Upper Endpoint',
        description: 'Accent uppercase path',
        url: 'https://example.com/CAF\u00c9',
        hostname: 'example.com',
        protocol: 'x402',
        category: 'data',
      },
      {
        id: 'http-581-cafe-lower',
        name: 'Cafe Lower Endpoint',
        description: 'Accent lowercase path',
        url: 'https://example.com/caf\u00e9',
        hostname: 'example.com',
        protocol: 'x402',
        category: 'data',
      },
      {
        id: 'http-581-weather-1',
        name: 'Weather Forecast Alpha',
        description: 'Live weather data',
        url: 'https://weather-581.example/v1',
        hostname: 'weather-581.example',
        protocol: 'L402',
        category: 'weather',
      },
    ]
    for (let i = 0; i < 12; i++) {
      fixtures.push({
        id: `http-581-browse-${String(i).padStart(2, '0')}`,
        name: `Browse Fixture ${String(i).padStart(2, '0')}`,
        url: `https://browse-581-${i}.example/api`,
        hostname: `browse-581-${i}.example`,
        protocol: 'x402',
        category: `cat581-${i}`,
      })
    }
    seedRows(db, fixtures)
    for (const f of fixtures) seededIds.push(f.id)

    API = await startServer()
  })

  after(async () => {
    restoreEnv(savedEnv)
    countCacheMod.resetServicesCountCache()
    searchCacheMod.resetServicesSearchCache()
    for (const id of seededIds) {
      try { db.prepare('DELETE FROM services WHERE id = ?').run(id) } catch {}
    }
    await stopServer()
  })

  beforeEach(() => {
    delete process.env.OPENAI_API_KEY
    process.env.SERVICES_COUNT_CACHE_TTL_MS = '60000'
    process.env.SERVICES_SEARCH_CACHE_TTL_MS = '30000'
    delete process.env.MAX_SERVICES_OFFSET
    countCacheMod.resetServicesCountCache()
    searchCacheMod.resetServicesSearchCache()
  })

  afterEach(() => {
    restoreEnv(savedEnv)
    resetProvider()
    countCacheMod.resetServicesCountCache()
    searchCacheMod.resetServicesSearchCache()
  })

  function spyOnListingSql() {
    let selectRows = 0
    let countRows = 0
    const origPrepare = db.prepare.bind(db)
    db.prepare = (sql) => {
      const s = String(sql)
      if (/SELECT\s+COUNT\(\*\)\s+as\s+c\s+FROM\s+services/i.test(s)) {
        countRows++
      } else if (/SELECT\s+id,\s+name,\s+description,\s+url,\s+protocol/i.test(s)) {
        selectRows++
      }
      return origPrepare(sql)
    }
    return {
      get selectRows() { return selectRows },
      get countRows() { return countRows },
      reset() { selectRows = 0; countRows = 0 },
      restore() { db.prepare = origPrepare },
    }
  }

  it('caches offset=0 browse queries in the isolated browse partition, coalesces q=*, bypasses offset>0 and >2048-char keys, and protects search partition from browse churn', async () => {
    const spy = spyOnListingSql()
    try {
      // 1. Two identical offset=0 browse calls + q=* coalesce on a single SQL execution
      const r1 = await fetch(`${API}/api/v1/services?protocol=x402&limit=10`)
      assert.equal(r1.status, 200)
      const b1 = await r1.json()
      assert.equal(spy.selectRows, 1)
      assert.equal(spy.countRows, 1)

      const r2 = await fetch(`${API}/api/v1/services?protocol=x402&limit=10`)
      assert.equal(r2.status, 200)
      const b2 = await r2.json()
      assert.deepEqual(b2, b1)
      assert.equal(spy.selectRows, 1, 'Second identical offset=0 browse call must hit browse response cache')

      const rStar = await fetch(`${API}/api/v1/services?protocol=x402&limit=10&q=*`)
      assert.equal(rStar.status, 200)
      const bStar = await rStar.json()
      assert.deepEqual(bStar, b1)
      assert.equal(spy.selectRows, 1, '?q=* must coalesce onto the offset=0 browse cache entry')

      // 2. offset > 0 bypasses services-search-cache (runs listing SQL each time) while reusing services-count-cache
      const rOff1 = await fetch(`${API}/api/v1/services?protocol=x402&limit=10&offset=50`)
      assert.equal(rOff1.status, 200)
      assert.equal(spy.selectRows, 2)
      assert.equal(spy.countRows, 1, 'offset=50 should reuse cached per-filter COUNT(*)')

      const rOff2 = await fetch(`${API}/api/v1/services?protocol=x402&limit=10&offset=50`)
      assert.equal(rOff2.status, 200)
      assert.equal(spy.selectRows, 3, 'offset > 0 must bypass services-search-cache')
      assert.equal(spy.countRows, 1)

      // 3. Populate a ?q= entry in the search partition, then churn 105 distinct offset=0 browse keys
      //    (Use mock L402 auth so the 105 requests exercise the l402 1000 req/min tier instead of tripping the 100 req/min free limiter.)
      process.env.L402_ENABLED = 'true'
      process.env.L402_GATEWAY = 'mock'
      delete process.env.NODE_ENV
      resetProvider()

      spy.reset()
      const qWarm = await fetch(`${API}/api/v1/services?q=redbtco.com`, {
        headers: { Authorization: MOCK_L402_AUTH },
      })
      assert.equal(qWarm.status, 200)
      assert.equal(spy.selectRows, 1)

      for (let i = 0; i < 105; i++) {
        const res = await fetch(`${API}/api/v1/services?category=churn-${i}&limit=5`, {
          headers: { Authorization: MOCK_L402_AUTH },
        })
        assert.equal(res.status, 200)
      }

      const selectsAfterChurn = spy.selectRows
      const qCheck = await fetch(`${API}/api/v1/services?q=redbtco.com`, {
        headers: { Authorization: MOCK_L402_AUTH },
      })
      assert.equal(qCheck.status, 200)
      assert.equal(
        spy.selectRows,
        selectsAfterChurn,
        '105 browse keys must not evict cached ?q= entry from the isolated search partition',
      )

      // 4. Oversized filter keys (> 2048 chars) bypass the response cache
      spy.reset()
      const hugeCat = 'c'.repeat(2100)
      const rBig1 = await fetch(`${API}/api/v1/services?category=${hugeCat}&limit=5`, {
        headers: { Authorization: MOCK_L402_AUTH },
      })
      assert.equal(rBig1.status, 200)
      const rBig2 = await fetch(`${API}/api/v1/services?category=${hugeCat}&limit=5`, {
        headers: { Authorization: MOCK_L402_AUTH },
      })
      assert.equal(rBig2.status, 200)
      assert.equal(spy.selectRows, 2, 'Response cache keys > 2048 chars must bypass services-search-cache')
    } finally {
      spy.restore()
    }
  })

  it('coalesces literal-shape ?q= across ASCII case & whitespace while isolating non-ASCII URL paths and free-text case', async () => {
    const spy = spyOnListingSql()
    try {
      // 1. Bare hostname: RedBTCo.com, redbtco.com, ' redbtco.com ' share one entry
      const h1 = await fetch(`${API}/api/v1/services?q=RedBTCo.com`)
      assert.equal(h1.status, 200)
      const hb1 = await h1.json()
      assert.equal(spy.selectRows, 1)

      const h2 = await fetch(`${API}/api/v1/services?q=redbtco.com`)
      const hb2 = await h2.json()
      assert.deepEqual(hb2, hb1)
      assert.equal(spy.selectRows, 1)

      const h3 = await fetch(`${API}/api/v1/services?q=%20redbtco.com%20`)
      const hb3 = await h3.json()
      assert.deepEqual(hb3, hb1)
      assert.equal(spy.selectRows, 1)

      // 2. Mixed-case / padded UUID shares one entry
      spy.reset()
      const u1 = await fetch(`${API}/api/v1/services?q=%20550E8400-E29B-41D4-A716-446655440581%20`)
      assert.equal(u1.status, 200)
      const ub1 = await u1.json()
      assert.deepEqual(ub1.services.map(s => s.id), ['550e8400-e29b-41d4-a716-446655440581'])
      assert.equal(spy.selectRows, 1)

      const u2 = await fetch(`${API}/api/v1/services?q=550e8400-e29b-41d4-a716-446655440581`)
      const ub2 = await u2.json()
      assert.deepEqual(ub2, ub1)
      assert.equal(spy.selectRows, 1)

      // 3. Full URL with non-ASCII path: ASCII case/whitespace coalesces, É vs é stays isolated
      spy.reset()
      const url1 = await fetch(`${API}/api/v1/services?q=${encodeURIComponent('https://EXAMPLE.COM/CAF\u00c9')}`)
      assert.equal(url1.status, 200)
      const urlB1 = await url1.json()
      assert.deepEqual(urlB1.services.map(s => s.id), ['http-581-cafe-upper'])
      assert.equal(spy.selectRows, 1)

      const url2 = await fetch(`${API}/api/v1/services?q=${encodeURIComponent('  https://example.com/CAF\u00c9  ')}`)
      const urlB2 = await url2.json()
      assert.deepEqual(urlB2, urlB1)
      assert.equal(spy.selectRows, 1, 'ASCII case and whitespace on full URL must coalesce')

      const urlLower = await fetch(`${API}/api/v1/services?q=${encodeURIComponent('https://example.com/caf\u00e9')}`)
      const urlBLower = await urlLower.json()
      assert.deepEqual(urlBLower.services.map(s => s.id), ['http-581-cafe-lower'])
      assert.equal(spy.selectRows, 2, 'Non-ASCII URL path CAFÉ vs café must stay isolated')

      // 4. Free-text ?q=Weather vs ?q=weather stay separate (using sort=name so degradedReason=null and responses cache cleanly)
      spy.reset()
      const t1 = await fetch(`${API}/api/v1/services?q=Weather&sort=name`)
      assert.equal(t1.status, 200)
      assert.equal(spy.selectRows, 1)

      const t2 = await fetch(`${API}/api/v1/services?q=Weather&sort=name`)
      assert.equal(t2.status, 200)
      assert.equal(spy.selectRows, 1)

      const t3 = await fetch(`${API}/api/v1/services?q=weather&sort=name`)
      assert.equal(t3.status, 200)
      assert.equal(spy.selectRows, 2, 'Free-text ?q=Weather and ?q=weather must remain separate cache entries')
    } finally {
      spy.restore()
    }
  })

  it('prevents hex limit/offset radix bypass and cache poisoning on GET /api/v1/services, enforces 2000 default offset cap, and honors MAX_SERVICES_OFFSET override', async () => {
    const spy = spyOnListingSql()
    try {
      // ?offset=0x186a0 parses as offset=0 (base 10), returning real page-0 results without poisoning
      const hexOff = await fetch(`${API}/api/v1/services?protocol=x402&limit=5&offset=0x186a0`)
      assert.equal(hexOff.status, 200)
      const hexOffBody = await hexOff.json()
      assert.equal(hexOffBody.offset, 0)
      assert.equal(hexOffBody.services.length, 5)
      assert.equal(spy.selectRows, 1)

      const normOff = await fetch(`${API}/api/v1/services?protocol=x402&limit=5&offset=0`)
      assert.equal(normOff.status, 200)
      const normOffBody = await normOff.json()
      assert.deepEqual(normOffBody, hexOffBody)
      assert.equal(spy.selectRows, 1)

      // ?limit=0x32 parses as limit=0 -> clamped to 1, returning 1 row without poisoning limit=1
      spy.reset()
      const hexLim = await fetch(`${API}/api/v1/services?protocol=x402&limit=0x32`)
      assert.equal(hexLim.status, 200)
      const hexLimBody = await hexLim.json()
      assert.equal(hexLimBody.limit, 1)
      assert.equal(hexLimBody.services.length, 1)
      assert.equal(spy.selectRows, 1)

      const normLim = await fetch(`${API}/api/v1/services?protocol=x402&limit=1`)
      assert.equal(normLim.status, 200)
      const normLimBody = await normLim.json()
      assert.equal(normLimBody.limit, 1)
      assert.equal(normLimBody.services.length, 1)
      assert.deepEqual(normLimBody, hexLimBody)
      assert.equal(spy.selectRows, 1)

      // ?offset=2000 succeeds; ?offset=2001 returns 400 with cursor/catalog guidance
      const atCap = await fetch(`${API}/api/v1/services?offset=2000`)
      assert.equal(atCap.status, 200)
      const tooDeep = await fetch(`${API}/api/v1/services?offset=2001`)
      assert.equal(tooDeep.status, 400)
      const tooDeepBody = await tooDeep.json()
      assert.match(tooDeepBody.error, /\?cursor=/)
      assert.match(tooDeepBody.error, /\/api\/v1\/catalog\.jsonl\.gz/)

      // MAX_SERVICES_OFFSET=3000 permits offset=2500
      process.env.MAX_SERVICES_OFFSET = '3000'
      const overrideOk = await fetch(`${API}/api/v1/services?offset=2500`)
      assert.equal(overrideOk.status, 200)
    } finally {
      spy.restore()
    }
  })

  it('clamps GET /directory offset to resolveMaxServicesOffset(), parses hex offset in base 10, and suppresses Next past maxOffset', async () => {
    // 1. Default maxOffset=2000: ?offset=80000 returns 200 clamped to <= 2000 with no Next link
    const deepRes = await fetch(`${API}/directory?offset=80000&limit=10`)
    assert.equal(deepRes.status, 200)
    const deepHtml = await deepRes.text()
    assert.ok(deepHtml.includes('Showing 2001'), `Expected offset clamped to 2000, got pagination: ${deepHtml.match(/<div class="pagination">[\s\S]*?<\/div>/)?.[0]}`)
    assert.equal(/>Next<\/a>/.test(deepHtml), false, 'Next link must be suppressed past maxOffset')

    // 2. Hex offset ?offset=0x186a0 parses as offset=0 in base 10
    const hexRes = await fetch(`${API}/directory?offset=0x186a0&limit=5`)
    assert.equal(hexRes.status, 200)
    const hexHtml = await hexRes.text()
    assert.ok(hexHtml.includes('Showing 1–5'), 'Hex offset 0x186a0 must clamp/parse to offset=0 (Showing 1–5)')
    assert.ok(hexHtml.includes('Page 1 of '), 'Hex offset 0x186a0 must render Page 1')

    // 3. With MAX_SERVICES_OFFSET=2 and >= 10 seeded rows, limit=2:
    //    offset=0 (nextOffset=2 <= 2) renders Next; offset=2 (nextOffset=4 > 2) suppresses Next; offset=80000 clamps to offset=2 with no Next
    process.env.MAX_SERVICES_OFFSET = '2'

    const page0 = await fetch(`${API}/directory?protocol=x402&limit=2&offset=0`)
    assert.equal(page0.status, 200)
    const html0 = await page0.text()
    assert.ok(html0.includes('Showing 1–2'))
    assert.ok(/>Next<\/a>/.test(html0), 'offset=0 with nextOffset=2 <= maxOffset=2 must render Next')

    const pageCap = await fetch(`${API}/directory?protocol=x402&limit=2&offset=2`)
    assert.equal(pageCap.status, 200)
    const htmlCap = await pageCap.text()
    assert.ok(htmlCap.includes('Showing 3–4'))
    assert.equal(/>Next<\/a>/.test(htmlCap), false, 'offset=2 with nextOffset=4 > maxOffset=2 must suppress Next')

    const pageOverCap = await fetch(`${API}/directory?protocol=x402&limit=2&offset=80000`)
    assert.equal(pageOverCap.status, 200)
    const htmlOverCap = await pageOverCap.text()
    assert.ok(htmlOverCap.includes('Showing 3–4'), 'offset=80000 must clamp to MAX_SERVICES_OFFSET=2')
    assert.equal(/>Next<\/a>/.test(htmlOverCap), false, 'Clamped offset=80000 must suppress Next')
  })

  it('homePage() keeps maxOffset optional for backwards compatibility and suppresses Next when nextOffset > maxOffset', () => {
    const baseArgs = {
      services: [{ id: '1', name: 'Svc 1', url: 'https://a.example', protocol: 'x402', health_status: 'healthy', source: 'bazaar' }],
      total: 10,
      limit: 2,
      offset: 2,
      filters: {},
      stats: { verified: 0, totalIndexed: 0, healthy: 0, degraded: 0, down: 0, unknown: 0 },
      categories: [],
    }
    const withoutMax = homePage(baseArgs)
    assert.ok(/>Next<\/a>/.test(withoutMax), 'Without maxOffset, homePage() must still render Next when nextOffset < total')

    const withMaxCap = homePage({ ...baseArgs, maxOffset: 2 })
    assert.equal(/>Next<\/a>/.test(withMaxCap), false, 'With maxOffset=2 and offset=2, Next (offset=4) must be suppressed')

    const withMaxAllow = homePage({ ...baseArgs, offset: 0, maxOffset: 2 })
    assert.ok(/>Next<\/a>/.test(withMaxAllow), 'With maxOffset=2 and offset=0, Next (offset=2) must render')
  })

  it('documents 60 s count-cache, ~90 s origin staleness, and 2000 default offset cap in OpenAPI and API docs', () => {
    const totalDesc = openapiSpec.paths['/api/v1/services'].get.responses['200'].content['application/json'].schema.properties.total.description
    assert.match(totalDesc, /60\s*s/i)
    assert.match(totalDesc, /90\s*s/i)

    const offsetParam = openapiSpec.paths['/api/v1/services'].get.parameters.find(p => p.name === 'offset')
    assert.equal(offsetParam.schema.maximum, 2000)
    assert.match(offsetParam.description, /max 2000\b/)
    const resp400Desc = openapiSpec.paths['/api/v1/services'].get.responses['400'].description
    assert.match(resp400Desc, /max 2000\b/)

    const docsHtml = apiDocsPage()
    assert.match(docsHtml, /60\s*s/i)
    assert.match(docsHtml, /90\s*s/i)
    assert.match(docsHtml, /max 2,000\b/)
  })
})
