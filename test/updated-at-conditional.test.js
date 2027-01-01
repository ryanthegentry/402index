import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'

import db from '../src/db.js'
import { LADYBUG_AVAILABLE, createGraphStore } from '../src/graph/ladybug.js'
import { syncGraphOnce } from '../src/graph/sync.js'
import { resetCache as resetBtcPriceCache } from '../src/services/btc-price.js'
import { pollBazaar } from '../src/aggregators/bazaar.js'
import { pollMPP } from '../src/aggregators/mpp.js'
import { pollMppscan } from '../src/aggregators/mppscan.js'
import { pollL402Directory } from '../src/aggregators/l402directory.js'
import { pollL402Apps } from '../src/aggregators/l402apps.js'
import { pollSponge } from '../src/aggregators/sponge.js'
import { pollSatring } from '../src/aggregators/satring.js'
import { persistHealthResult } from '../src/health/checker.js'

const originalFetch = globalThis.fetch
const SENTINEL_TS = '2020-01-01 00:00:00'

function assertLadybugOrSkip(t) {
  if (!LADYBUG_AVAILABLE) {
    if (process.env.CI === 'true') {
      assert.fail('LADYBUG_AVAILABLE must be true when CI=true')
    }
    t.skip('@ladybugdb/core native addon not available in this local environment')
    return false
  }
  return true
}

function getSvc(url, protocol) {
  return db.prepare('SELECT * FROM services WHERE url = ? AND protocol = ?').get(url, protocol)
}

function backdateUpdatedAt(url, protocol, ts = SENTINEL_TS) {
  db.prepare('UPDATE services SET updated_at = ? WHERE url = ? AND protocol = ?').run(ts, url, protocol)
}

function cleanTestRows() {
  db.prepare("DELETE FROM health_checks WHERE service_id IN (SELECT id FROM services WHERE url LIKE 'https://upd556-%')").run()
  db.prepare("DELETE FROM graph_endpoint_scores WHERE service_id IN (SELECT id FROM services WHERE url LIKE 'https://upd556-%')").run()
  db.prepare("DELETE FROM services WHERE url LIKE 'https://upd556-%'").run()
  db.prepare("DELETE FROM sync_state WHERE key IN ('bazaar_offset', 'bazaar_last_full_pass', 'bazaar_pass_id')").run()
}

describe('conditional services.updated_at across all 7 aggregators and health checker (#556)', () => {
  let savedSatring
  let savedMppscan
  let savedL402Dir

  afterEach(() => {
    globalThis.fetch = originalFetch
    resetBtcPriceCache()
    cleanTestRows()
    if (savedSatring === undefined) delete process.env.SATRING_ENABLED
    else process.env.SATRING_ENABLED = savedSatring
    if (savedMppscan === undefined) delete process.env.MPPSCAN_ENABLED
    else process.env.MPPSCAN_ENABLED = savedMppscan
    if (savedL402Dir === undefined) delete process.env.L402DIRECTORY_ENABLED
    else process.env.L402DIRECTORY_ENABLED = savedL402Dir
  })

  it('bazaar: identical re-poll (including changing bazaar_seen_pass, legacy provider_deleted IS NULL, domain_verified=1, tier1_curated) keeps updated_at unchanged & graph noop; material mutation, reactivation, and un-retirement bump updated_at', async (t) => {
    const url = 'https://upd556-bazaar.example.com/v1/api'
    const makePayload = (desc = 'Bazaar desc v1', price = '10000') => ({
      pagination: { total: 1 },
      items: [{
        resource: url,
        accepts: [{ resource: url, maxAmountRequired: price, network: 'base', description: desc }],
      }],
    })

    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => makePayload() })
    await pollBazaar({ pageDelayMs: 0, retryDelayMs: 0 })
    const inserted = getSvc(url, 'x402')
    assert.ok(inserted)
    assert.equal(inserted.registered_at, inserted.updated_at, 'fresh insert must preserve registered_at === updated_at')

    // Sync to real LadybugDB and backdate updated_at + test legacy provider_deleted IS NULL
    let store = null
    if (assertLadybugOrSkip(t)) {
      store = createGraphStore({ dbPath: ':memory:', bufferPoolMb: 32, env: { GRAPH_ENABLED: 'true' } })
      await store.applySchema()
      await syncGraphOnce({ database: db, graphStore: store, forceFull: true, env: { GRAPH_ENABLED: 'true' } })
    }

    try {
      db.prepare('UPDATE services SET updated_at = ?, provider_deleted = NULL WHERE id = ?').run(SENTINEL_TS, inserted.id)
      // Bump bazaar_pass_id so bazaar_seen_pass changes on the next poll
      db.prepare("INSERT OR REPLACE INTO sync_state (key, value) VALUES ('bazaar_pass_id', '99')").run()

      await pollBazaar({ pageDelayMs: 0, retryDelayMs: 0 })
      const afterUnchanged = getSvc(url, 'x402')
      assert.equal(afterUnchanged.updated_at, SENTINEL_TS, 'identical bazaar re-poll must not bump updated_at')
      assert.equal(afterUnchanged.bazaar_seen_pass, 99, 'bazaar_seen_pass must still update')

      if (store) {
        const noop = await syncGraphOnce({ database: db, graphStore: store, env: { GRAPH_ENABLED: 'true' } })
        assert.equal(noop.ok, true)
        assert.equal(noop.noop, true, 'identical bazaar re-poll must yield syncGraphOnce().noop === true')
      }

      // domain_verified = 1 ignores incoming description overwrite -> updated_at unchanged
      db.prepare('UPDATE services SET domain_verified = 1, updated_at = ? WHERE id = ?').run(SENTINEL_TS, inserted.id)
      globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => makePayload('Ignored Verified Desc') })
      await pollBazaar({ pageDelayMs: 0, retryDelayMs: 0 })
      assert.equal(getSvc(url, 'x402').updated_at, SENTINEL_TS, 'domain_verified protected field must not bump updated_at')

      // supply_tier = 'tier1_curated' ignores incoming price/desc overwrite -> updated_at unchanged
      db.prepare("UPDATE services SET domain_verified = 0, supply_tier = 'tier1_curated', updated_at = ? WHERE id = ?").run(SENTINEL_TS, inserted.id)
      globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => makePayload('Ignored Curated Desc', '99000') })
      await pollBazaar({ pageDelayMs: 0, retryDelayMs: 0 })
      assert.equal(getSvc(url, 'x402').updated_at, SENTINEL_TS, 'tier1_curated protected field must not bump updated_at')

      // Material change when unprotected -> bumps updated_at
      db.prepare('UPDATE services SET supply_tier = NULL, updated_at = ? WHERE id = ?').run(SENTINEL_TS, inserted.id)
      globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => makePayload('Updated Material Desc', '20000') })
      await pollBazaar({ pageDelayMs: 0, retryDelayMs: 0 })
      assert.notEqual(getSvc(url, 'x402').updated_at, SENTINEL_TS, 'material bazaar mutation must bump updated_at')

      // Reactivation (provider_deleted = 1 -> 0) -> bumps updated_at
      db.prepare('UPDATE services SET provider_deleted = 1, updated_at = ? WHERE id = ?').run(SENTINEL_TS, inserted.id)
      await pollBazaar({ pageDelayMs: 0, retryDelayMs: 0 })
      const reactivated = getSvc(url, 'x402')
      assert.equal(reactivated.provider_deleted, 0)
      assert.notEqual(reactivated.updated_at, SENTINEL_TS, 'reactivation must bump updated_at')

      // Un-retirement (status = 'retired' -> 'active') -> bumps updated_at
      db.prepare("UPDATE services SET status = 'retired', updated_at = ? WHERE id = ?").run(SENTINEL_TS, inserted.id)
      await pollBazaar({ pageDelayMs: 0, retryDelayMs: 0 })
      const unretired = getSvc(url, 'x402')
      assert.equal(unretired.status, 'active')
      assert.notEqual(unretired.updated_at, SENTINEL_TS, 'un-retirement must bump updated_at')
    } finally {
      if (store && !store.closed) await store.close()
    }
  })

  it('mpp and mppscan: identical re-poll keeps updated_at unchanged & graph noop; source merge, material mutation, and reactivation bump updated_at', async (t) => {
    savedMppscan = process.env.MPPSCAN_ENABLED
    process.env.MPPSCAN_ENABLED = 'true'
    const baseUrl = 'https://upd556-mpp.example.com'
    const fullUrl = `${baseUrl}/v1/chat`

    const mppPayload = (amount = '10000', desc = 'MPP Chat') => ({
      services: [{
        id: 'upd556-mpp',
        name: 'MPP Co',
        url: baseUrl,
        description: desc,
        categories: ['ai'],
        provider: { name: 'MPP Co' },
        endpoints: [{
          method: 'POST',
          path: '/v1/chat',
          description: desc,
          payment: { intent: 'charge', method: 'tempo', currency: '0x20c000000000000000000000b9537d11c60e8b50', decimals: 6, amount },
        }],
      }],
    })

    const mppscanPayload = (price = 0.01, desc = 'MPP Chat') => ({
      result: {
        data: {
          json: [{
            id: 'upd556-mppscan',
            name: 'MPP Co',
            url: baseUrl,
            description: desc,
            category: 'ai',
            endpoints: [{ method: 'POST', path: '/v1/chat', description: desc, price }],
          }],
        },
      },
    })

    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => mppPayload() })
    await pollMPP()
    const row = getSvc(fullUrl, 'MPP')
    assert.ok(row)
    assert.equal(row.registered_at, row.updated_at)

    let store = null
    if (assertLadybugOrSkip(t)) {
      store = createGraphStore({ dbPath: ':memory:', bufferPoolMb: 32, env: { GRAPH_ENABLED: 'true' } })
      await store.applySchema()
      await syncGraphOnce({ database: db, graphStore: store, forceFull: true, env: { GRAPH_ENABLED: 'true' } })
    }

    try {
      // Unchanged mpp re-poll (including legacy provider_deleted IS NULL)
      db.prepare('UPDATE services SET updated_at = ?, provider_deleted = NULL WHERE id = ?').run(SENTINEL_TS, row.id)
      await pollMPP()
      assert.equal(getSvc(fullUrl, 'MPP').updated_at, SENTINEL_TS, 'identical mpp re-poll must not bump updated_at')
      if (store) {
        assert.equal((await syncGraphOnce({ database: db, graphStore: store, env: { GRAPH_ENABLED: 'true' } })).noop, true)
      }

      // Source merge from mppscan ('mpp' -> 'mpp,mppscan') bumps updated_at
      globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => mppscanPayload() })
      await pollMppscan()
      const merged = getSvc(fullUrl, 'MPP')
      assert.equal(merged.source, 'mpp,mppscan')
      assert.notEqual(merged.updated_at, SENTINEL_TS, 'source merge in mppscan must bump updated_at')

      // Re-running identical mppscan keeps updated_at unchanged
      backdateUpdatedAt(fullUrl, 'MPP')
      await pollMppscan()
      assert.equal(getSvc(fullUrl, 'MPP').updated_at, SENTINEL_TS, 'identical mppscan re-poll must not bump updated_at')

      // Material price change in mppscan bumps updated_at
      globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => mppscanPayload(0.05) })
      await pollMppscan()
      assert.notEqual(getSvc(fullUrl, 'MPP').updated_at, SENTINEL_TS, 'material mppscan price change must bump updated_at')

      // Reactivation in mpp bumps updated_at
      db.prepare('UPDATE services SET provider_deleted = 1, updated_at = ? WHERE id = ?').run(SENTINEL_TS, row.id)
      globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => mppPayload('50000') })
      await pollMPP()
      assert.equal(getSvc(fullUrl, 'MPP').provider_deleted, 0)
      assert.notEqual(getSvc(fullUrl, 'MPP').updated_at, SENTINEL_TS, 'mpp reactivation must bump updated_at')
    } finally {
      if (store && !store.closed) await store.close()
    }
  })

  it('l402directory, l402apps, and satring: <= 5% BTC/USD spot jitter leaves price_usd & updated_at unchanged (& graph noop), while > 5% BTC move or sat change bumps updated_at', async (t) => {
    savedL402Dir = process.env.L402DIRECTORY_ENABLED
    savedSatring = process.env.SATRING_ENABLED
    process.env.L402DIRECTORY_ENABLED = 'true'
    process.env.SATRING_ENABLED = 'true'

    const dirUrl = 'https://upd556-l402dir.example.com/v1/ask'
    const appsUrl = 'https://upd556-l402apps.example.com/v1/ask'
    const satL402Url = 'https://upd556-satring.example.com/v1/l402'

    let btcRate = 100_000
    let dirSats = 1000
    let appsSats = 1000
    let satSats = 1000

    globalThis.fetch = async (url) => {
      const u = String(url)
      if (u.includes('coingecko.com')) {
        return { ok: true, status: 200, json: async () => ({ bitcoin: { usd: btcRate } }) }
      }
      if (u.includes('l402.directory')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            services: [{
              service_id: 'dir-1',
              name: 'DirSvc',
              description: 'Dir Desc',
              status: 'live',
              categories: ['ai'],
              provider: { name: 'DirProv' },
              endpoints: [{ url: dirUrl, method: 'GET', description: 'Ask', pricing: { amount: dirSats } }],
            }],
          }),
        }
      }
      if (u.includes('l402apps.com')) {
        const html = `<script>window.__APIS__=${JSON.stringify([{
          id: 'apps-1',
          name: 'AskAPI',
          provider: 'AppsProv',
          endpoint: appsUrl,
          description: 'Bitcoin API',
          cost: appsSats,
        }])};</script>`
        return { ok: true, status: 200, text: async () => html }
      }
      if (u.includes('satring.com')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            total: 1,
            services: [{
              id: 556,
              name: 'SatSvc',
              description: 'Sat Desc',
              url: satL402Url,
              protocol: 'L402',
              pricing_sats: satSats,
              owner_name: 'SatProv',
              categories: [{ slug: 'ai-ml' }],
            }],
          }),
        }
      }
      throw new Error(`Unexpected fetch URL: ${u}`)
    }

    // Initial insert at BTC=$100,000 (1000 sats = $1.00)
    resetBtcPriceCache()
    await pollL402Directory()
    resetBtcPriceCache()
    await pollL402Apps()
    resetBtcPriceCache()
    await pollSatring()

    for (const u of [dirUrl, appsUrl, satL402Url]) {
      const r = getSvc(u, 'L402')
      assert.ok(r, `expected row for ${u}`)
      assert.equal(r.registered_at, r.updated_at)
      assert.equal(r.price_usd, 1.0)
    }

    let store = null
    if (assertLadybugOrSkip(t)) {
      store = createGraphStore({ dbPath: ':memory:', bufferPoolMb: 32, env: { GRAPH_ENABLED: 'true' } })
      await store.applySchema()
      await syncGraphOnce({ database: db, graphStore: store, forceFull: true, env: { GRAPH_ENABLED: 'true' } })
    }

    try {
      // Backdate all 3 and simulate +3% BTC spot jitter ($103,000 <= 5% threshold)
      for (const u of [dirUrl, appsUrl, satL402Url]) backdateUpdatedAt(u, 'L402')
      btcRate = 103_000
      resetBtcPriceCache()
      await pollL402Directory()
      resetBtcPriceCache()
      await pollL402Apps()
      resetBtcPriceCache()
      await pollSatring()

      for (const u of [dirUrl, appsUrl, satL402Url]) {
        const r = getSvc(u, 'L402')
        assert.equal(r.price_usd, 1.0, `${u}: <= 5% BTC jitter must retain existing price_usd`)
        assert.equal(r.updated_at, SENTINEL_TS, `${u}: <= 5% BTC jitter must not bump updated_at`)
      }
      if (store) {
        assert.equal((await syncGraphOnce({ database: db, graphStore: store, env: { GRAPH_ENABLED: 'true' } })).noop, true)
      }

      // Simulate +10% BTC move ($110,000 > 5% threshold) -> MUST update price_usd and bump updated_at
      btcRate = 110_000
      resetBtcPriceCache()
      await pollL402Directory()
      resetBtcPriceCache()
      await pollL402Apps()
      resetBtcPriceCache()
      await pollSatring()

      for (const u of [dirUrl, appsUrl, satL402Url]) {
        const r = getSvc(u, 'L402')
        assert.ok(Math.abs(r.price_usd - 1.1) < 1e-9, `${u}: > 5% BTC move must update price_usd`)
        assert.notEqual(r.updated_at, SENTINEL_TS, `${u}: > 5% BTC move must bump updated_at`)
      }

      // Small sat change (1000 -> 1010, only 1%) -> MUST update price_sats/price_usd and bump updated_at
      for (const u of [dirUrl, appsUrl, satL402Url]) backdateUpdatedAt(u, 'L402')
      dirSats = 1010
      appsSats = 1010
      satSats = 1010
      resetBtcPriceCache()
      await pollL402Directory()
      resetBtcPriceCache()
      await pollL402Apps()
      resetBtcPriceCache()
      await pollSatring()

      for (const u of [dirUrl, appsUrl, satL402Url]) {
        const r = getSvc(u, 'L402')
        assert.equal(r.price_sats, 1010)
        assert.notEqual(r.updated_at, SENTINEL_TS, `${u}: sat price change must bump updated_at`)
      }
    } finally {
      if (store && !store.closed) await store.close()
    }
  })

  it('sponge: identical re-poll (including NULL description) keeps updated_at unchanged & graph noop; material change bumps updated_at', async (t) => {
    const baseUrl = 'https://upd556-sponge.example.com'
    const fullUrl = `${baseUrl}/v1/run`
    let epPrice = 20_000
    let epDesc = null

    globalThis.fetch = async (url) => {
      const u = String(url)
      if (u.endsWith('/api/services')) {
        return {
          ok: true,
          status: 200,
          json: async () => ([{
            id: 'sp-1',
            name: 'SpongeCo',
            category: 'ai_ml',
            paymentsProtocolConfig: [{ protocol: 'x402', baseUrl, networks: ['base'] }],
          }]),
        }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          endpoints: [{ id: 'ep-1', path: '/v1/run', description: epDesc, price: epPrice, httpMethod: 'POST' }],
        }),
      }
    }

    await pollSponge()
    const inserted = getSvc(fullUrl, 'x402')
    assert.ok(inserted)
    assert.equal(inserted.registered_at, inserted.updated_at)

    let store = null
    if (assertLadybugOrSkip(t)) {
      store = createGraphStore({ dbPath: ':memory:', bufferPoolMb: 32, env: { GRAPH_ENABLED: 'true' } })
      await store.applySchema()
      await syncGraphOnce({ database: db, graphStore: store, forceFull: true, env: { GRAPH_ENABLED: 'true' } })
    }

    try {
      backdateUpdatedAt(fullUrl, 'x402')
      await pollSponge()
      assert.equal(getSvc(fullUrl, 'x402').updated_at, SENTINEL_TS, 'identical sponge re-poll with NULL description must not bump updated_at')
      if (store) {
        assert.equal((await syncGraphOnce({ database: db, graphStore: store, env: { GRAPH_ENABLED: 'true' } })).noop, true)
      }

      // NULL -> non-NULL description mutation bumps updated_at
      epDesc = 'Now has description'
      await pollSponge()
      assert.notEqual(getSvc(fullUrl, 'x402').updated_at, SENTINEL_TS, 'sponge NULL -> non-NULL description must bump updated_at')

      // Price mutation bumps updated_at
      backdateUpdatedAt(fullUrl, 'x402')
      epPrice = 50_000
      await pollSponge()
      assert.notEqual(getSvc(fullUrl, 'x402').updated_at, SENTINEL_TS, 'sponge price change must bump updated_at')
    } finally {
      if (store && !store.closed) await store.close()
    }
  })

  it('persistHealthResult: telemetry-only changes (latency, uptime, reliability_score, last_checked) keep updated_at unchanged & graph noop; health_status or MPP payment NULL backfill bumps updated_at', async (t) => {
    const id = 'upd556-health-1'
    const url = 'https://upd556-health.example.com/v1/api'
    db.prepare(`
      INSERT INTO services (id, name, url, protocol, source, health_status, updated_at, registered_at, hostname)
      VALUES (?, 'Health Svc', ?, 'MPP', 'mpp', 'healthy', ?, ?, 'upd556-health.example.com')
    `).run(id, url, SENTINEL_TS, SENTINEL_TS)

    let store = null
    if (assertLadybugOrSkip(t)) {
      store = createGraphStore({ dbPath: ':memory:', bufferPoolMb: 32, env: { GRAPH_ENABLED: 'true' } })
      await store.applySchema()
      await syncGraphOnce({ database: db, graphStore: store, forceFull: true, env: { GRAPH_ENABLED: 'true' } })
    }

    try {
      // Telemetry-only updates (different latency_p50_ms, uptime_30d, reliability_score, last_checked)
      persistHealthResult(id, {
        checkStatus: 'healthy',
        healthStatus: 'healthy',
        httpStatus: 402,
        responseTimeMs: 120,
        errorMessage: null,
        consecutiveFailures: 0,
        consecutiveLatencySpikes: 0,
        historicalP50: 100,
        registeredAt: SENTINEL_TS,
      })
      persistHealthResult(id, {
        checkStatus: 'healthy',
        healthStatus: 'healthy',
        httpStatus: 402,
        responseTimeMs: 350,
        errorMessage: null,
        consecutiveFailures: 0,
        consecutiveLatencySpikes: 1,
        historicalP50: 120,
        registeredAt: SENTINEL_TS,
      })
      const afterTelemetry = getSvc(url, 'MPP')
      assert.equal(afterTelemetry.updated_at, SENTINEL_TS, 'telemetry-only health check must not bump updated_at')
      assert.ok(afterTelemetry.last_checked, 'last_checked must still be written')
      assert.ok(afterTelemetry.reliability_score > 0, 'reliability_score must still be written')

      if (store) {
        const noop = await syncGraphOnce({ database: db, graphStore: store, env: { GRAPH_ENABLED: 'true' } })
        assert.equal(noop.ok, true)
        assert.equal(noop.noop, true, 'telemetry-only health check must yield syncGraphOnce().noop === true')
      }

      // MPP payment_asset / payment_network NULL backfill -> bumps updated_at
      persistHealthResult(id, {
        checkStatus: 'healthy',
        healthStatus: 'healthy',
        httpStatus: 402,
        responseTimeMs: 130,
        errorMessage: null,
        consecutiveFailures: 0,
        consecutiveLatencySpikes: 0,
        historicalP50: 120,
        registeredAt: SENTINEL_TS,
        mppPaymentAsset: 'USDC',
        mppPaymentNetwork: 'Tempo',
      })
      const afterBackfill = getSvc(url, 'MPP')
      assert.equal(afterBackfill.payment_asset, 'USDC')
      assert.equal(afterBackfill.payment_network, 'Tempo')
      assert.notEqual(afterBackfill.updated_at, SENTINEL_TS, 'MPP NULL backfill must bump updated_at')

      // Re-running with same non-null payment_asset/network -> does NOT bump updated_at
      backdateUpdatedAt(url, 'MPP')
      persistHealthResult(id, {
        checkStatus: 'healthy',
        healthStatus: 'healthy',
        httpStatus: 402,
        responseTimeMs: 140,
        errorMessage: null,
        consecutiveFailures: 0,
        consecutiveLatencySpikes: 0,
        historicalP50: 130,
        registeredAt: SENTINEL_TS,
        mppPaymentAsset: 'USDC',
        mppPaymentNetwork: 'Tempo',
      })
      assert.equal(getSvc(url, 'MPP').updated_at, SENTINEL_TS, 're-running with already populated MPP payment fields must not bump updated_at')

      // health_status transition ('healthy' -> 'degraded') -> bumps updated_at
      persistHealthResult(id, {
        checkStatus: 'degraded',
        healthStatus: 'degraded',
        httpStatus: 200,
        responseTimeMs: 140,
        errorMessage: null,
        consecutiveFailures: 0,
        consecutiveLatencySpikes: 0,
        historicalP50: 130,
        registeredAt: SENTINEL_TS,
      })
      assert.notEqual(getSvc(url, 'MPP').updated_at, SENTINEL_TS, 'health_status transition must bump updated_at')
    } finally {
      if (store && !store.closed) await store.close()
    }
  })

  it('persistHealthResult: transient error preserves all 6 verified flags and keeps updated_at unchanged (& graph noop), while explicit 0 overwrites and bumps updated_at (#558)', async (t) => {
    const id = 'upd556-flags-1'
    const url = 'https://upd556-flags.example.com/v1/api'
    db.prepare(`
      INSERT INTO services (
        id, name, url, protocol, source, health_status, updated_at, registered_at, hostname,
        x402_payment_valid, x402_facilitator_reachable, x402_asset_known,
        l402_compliant, l402_format, lnget_compatible
      ) VALUES (?, 'Verified Flags Svc', ?, 'x402', 'bazaar', 'unknown', ?, ?, 'upd556-flags.example.com', 1, 1, 1, 1, 'v2_tlv', 1)
    `).run(id, url, SENTINEL_TS, SENTINEL_TS)

    let store = null
    if (assertLadybugOrSkip(t)) {
      store = createGraphStore({ dbPath: ':memory:', bufferPoolMb: 32, env: { GRAPH_ENABLED: 'true' } })
      await store.applySchema()
      await syncGraphOnce({ database: db, graphStore: store, forceFull: true, env: { GRAPH_ENABLED: 'true' } })
    }

    try {
      // Transient timeout passing null for all 6 flags (health_status stays 'unknown')
      persistHealthResult(id, {
        checkStatus: 'timeout',
        healthStatus: 'unknown',
        httpStatus: null,
        responseTimeMs: null,
        errorMessage: 'timeout',
        consecutiveFailures: 1,
        consecutiveLatencySpikes: 0,
        historicalP50: 100,
        registeredAt: SENTINEL_TS,
        x402PaymentValid: null,
        x402FacilitatorReachable: null,
        x402AssetKnown: null,
        l402Compliant: null,
        l402DegradeReason: null,
        l402Format: null,
        lngetCompatible: null,
      })

      const afterTimeout = getSvc(url, 'x402')
      assert.equal(afterTimeout.x402_payment_valid, 1, 'x402_payment_valid must be preserved on transient timeout')
      assert.equal(afterTimeout.x402_facilitator_reachable, 1, 'x402_facilitator_reachable must be preserved on transient timeout')
      assert.equal(afterTimeout.x402_asset_known, 1, 'x402_asset_known must be preserved on transient timeout')
      assert.equal(afterTimeout.l402_compliant, 1, 'l402_compliant must be preserved on transient timeout')
      assert.equal(afterTimeout.l402_format, 'v2_tlv', 'l402_format must be preserved on transient timeout')
      assert.equal(afterTimeout.lnget_compatible, 1, 'lnget_compatible must be preserved on transient timeout')
      assert.equal(afterTimeout.updated_at, SENTINEL_TS, 'transient timeout preserving flags must not bump updated_at')

      if (store) {
        const noop = await syncGraphOnce({ database: db, graphStore: store, env: { GRAPH_ENABLED: 'true' } })
        assert.equal(noop.ok, true)
        assert.equal(noop.noop, true, 'transient timeout preserving flags must yield syncGraphOnce().noop === true')
      }

      // Explicit 0 (e.g. hosting-disabled 402 or non-402 x402) MUST overwrite and bump updated_at
      persistHealthResult(id, {
        checkStatus: 'error',
        healthStatus: 'unknown',
        httpStatus: 402,
        responseTimeMs: 50,
        errorMessage: 'hosting disabled (x-vercel-error: DEPLOYMENT_DISABLED)',
        consecutiveFailures: 2,
        consecutiveLatencySpikes: 0,
        historicalP50: 100,
        registeredAt: SENTINEL_TS,
        x402PaymentValid: 0,
        x402FacilitatorReachable: null,
        x402AssetKnown: null,
        l402Compliant: null,
        l402DegradeReason: null,
        l402Format: null,
        lngetCompatible: null,
      })

      const afterExplicitZero = getSvc(url, 'x402')
      assert.equal(afterExplicitZero.x402_payment_valid, 0, 'explicit 0 must overwrite x402_payment_valid')
      assert.notEqual(afterExplicitZero.updated_at, SENTINEL_TS, 'explicit 0 overwrite must bump updated_at')
    } finally {
      if (store && !store.closed) await store.close()
    }
  })
})
