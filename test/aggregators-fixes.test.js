import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import db from '../src/db.js'
import { pollSponge } from '../src/aggregators/sponge.js'
import { pollL402Directory } from '../src/aggregators/l402directory.js'
import { pollL402Apps } from '../src/aggregators/l402apps.js'
import { pollSatring } from '../src/aggregators/satring.js'
import { pollMPP } from '../src/aggregators/mpp.js'
import { resetCache as resetBtcPriceCache } from '../src/services/btc-price.js'
import { runExclusive } from '../src/services/job-lock.js'
import { shutdown, resetShutdownState } from '../src/scheduler.js'

const originalFetch = globalThis.fetch
const PREFIX = 'https://agg558-'

function cleanRows() {
  db.prepare(`DELETE FROM services WHERE url LIKE '${PREFIX}%'`).run()
}

describe('Issue #558 aggregator fixes: URL guard, soft-delete counting, body cancel, satring abort', () => {
  let savedSatring
  let savedL402Dir

  afterEach(() => {
    globalThis.fetch = originalFetch
    resetBtcPriceCache()
    resetShutdownState()
    cleanRows()
    if (savedSatring === undefined) delete process.env.SATRING_ENABLED
    else process.env.SATRING_ENABLED = savedSatring
    if (savedL402Dir === undefined) delete process.env.L402DIRECTORY_ENABLED
    else process.env.L402DIRECTORY_ENABLED = savedL402Dir
  })

  it('sponge: skips missing/invalid baseUrl and non-http URLs, suppresses soft-deleted counting, and cancels non-2xx bodies', async () => {
    const softUrl = `${PREFIX}sponge-del.example.com/v1/ep`
    const goodUrl = `${PREFIX}sponge-ok.example.com/v1/ok`
    db.prepare(`
      INSERT INTO services (id, name, url, protocol, source, provider_deleted, hostname)
      VALUES ('agg558-sp-del', 'Deleted Sponge', ?, 'x402', 'sponge', 1, 'agg558-sponge-del.example.com')
    `).run(softUrl)

    let cancelledDetail = false
    globalThis.fetch = async (url) => {
      const u = String(url)
      if (u.endsWith('/api/services')) {
        return {
          ok: true,
          status: 200,
          json: async () => ([
            {
              id: 'sp-nobase',
              name: 'NoBase',
              paymentsProtocolConfig: [{ protocol: 'x402', baseUrl: null }],
            },
            {
              id: 'sp-badscheme',
              name: 'BadScheme',
              paymentsProtocolConfig: [{ protocol: 'x402', baseUrl: 'javascript:alert(1)' }],
            },
            {
              id: 'sp-404',
              name: 'Detail404',
              paymentsProtocolConfig: [{ protocol: 'x402', baseUrl: `${PREFIX}sponge-404.example.com` }],
            },
            {
              id: 'sp-del',
              name: 'SoftDeleted',
              paymentsProtocolConfig: [{ protocol: 'x402', baseUrl: `${PREFIX}sponge-del.example.com` }],
            },
            {
              id: 'sp-ok',
              name: 'Valid',
              paymentsProtocolConfig: [{ protocol: 'x402', baseUrl: `${PREFIX}sponge-ok.example.com` }],
            },
          ]),
        }
      }
      if (u.endsWith('/sp-404')) {
        return { ok: false, status: 404, body: { cancel: async () => { cancelledDetail = true } } }
      }
      if (u.endsWith('/sp-del')) {
        return { ok: true, status: 200, json: async () => ({ endpoints: [{ id: 'e-del', path: '/v1/ep', price: 1000 }] }) }
      }
      if (u.endsWith('/sp-ok')) {
        return { ok: true, status: 200, json: async () => ({ endpoints: [{ id: 'e-ok', path: '/v1/ok', price: 1000 }] }) }
      }
      return { ok: true, status: 200, json: async () => ({ endpoints: [{ id: 'e-bad', path: '/x', price: 1000 }] }) }
    }

    const res = await pollSponge()
    assert.equal(res.new, 1, 'only the valid non-deleted endpoint should count as new')
    assert.equal(res.updated, 0, 'soft-deleted row must not increment updated or new')
    assert.equal(cancelledDetail, true, 'sponge must cancel body on non-2xx detail response')
    assert.ok(db.prepare('SELECT id FROM services WHERE url = ?').get(goodUrl))
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM services WHERE url LIKE '%javascript%'").get().c, 0)

    // Non-2xx listing cancels body
    let cancelledList = false
    globalThis.fetch = async () => ({ ok: false, status: 500, body: { cancel: async () => { cancelledList = true } } })
    await pollSponge()
    assert.equal(cancelledList, true, 'sponge must cancel body on non-2xx listing response')
  })

  it('l402directory, l402apps, and satring: soft-deleted rows yield new=0 updated=0 and non-2xx bodies are cancelled', async () => {
    savedL402Dir = process.env.L402DIRECTORY_ENABLED
    savedSatring = process.env.SATRING_ENABLED
    process.env.L402DIRECTORY_ENABLED = 'true'
    process.env.SATRING_ENABLED = 'true'

    const dirUrl = `${PREFIX}l402dir-del.example.com/v1/ask`
    const appsUrl = `${PREFIX}l402apps-del.example.com/v1/ask`
    const satUrl = `${PREFIX}satring-del.example.com/v1/ask`

    for (const [id, url, src] of [
      ['agg558-dir-del', dirUrl, 'l402directory'],
      ['agg558-apps-del', appsUrl, 'l402apps'],
      ['agg558-sat-del', satUrl, 'satring'],
    ]) {
      db.prepare(`
        INSERT INTO services (id, name, url, protocol, source, provider_deleted, hostname)
        VALUES (?, 'Deleted', ?, 'L402', ?, 1, 'deleted.example.com')
      `).run(id, url, src)
    }

    globalThis.fetch = async (url) => {
      const u = String(url)
      if (u.includes('coingecko.com')) {
        return { ok: true, status: 200, json: async () => ({ bitcoin: { usd: 100_000 } }) }
      }
      if (u.includes('l402.directory')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            services: [{
              service_id: 'd1', name: 'Dir', status: 'live',
              endpoints: [{ url: dirUrl, method: 'GET', pricing: { amount: 100 } }],
            }],
          }),
        }
      }
      if (u.includes('l402apps.com')) {
        const html = `<script>window.__APIS__=${JSON.stringify([{ id: 'a1', name: 'App', endpoint: appsUrl, cost: 100 }])};</script>`
        return { ok: true, status: 200, text: async () => html }
      }
      if (u.includes('satring.com')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            total: 1,
            services: [{ id: 1, name: 'Sat', url: satUrl, protocol: 'L402', pricing_sats: 100 }],
          }),
        }
      }
      throw new Error(`Unexpected URL: ${u}`)
    }

    const rDir = await pollL402Directory()
    const rApps = await pollL402Apps()
    const rSat = await pollSatring()
    assert.equal(rDir.new, 0, 'l402directory soft-deleted row must not increment new')
    assert.equal(rDir.updated, 0)
    assert.equal(rApps.new, 0, 'l402apps soft-deleted row must not increment new')
    assert.equal(rApps.updated, 0)
    assert.equal(rSat.new, 0, 'satring soft-deleted row must not increment new')
    assert.equal(rSat.updated, 0)

    // Non-2xx body cancellation across l402directory, l402apps, satring, mpp
    let cancelCount = 0
    globalThis.fetch = async (url) => {
      if (String(url).includes('coingecko.com')) {
        return { ok: true, status: 200, json: async () => ({ bitcoin: { usd: 100_000 } }) }
      }
      return { ok: false, status: 502, body: { cancel: async () => { cancelCount++ } } }
    }
    await pollL402Directory()
    await pollL402Apps()
    await pollSatring()
    await pollMPP()
    assert.equal(cancelCount, 4, 'all 4 aggregators must cancel non-2xx bodies')
  })

  it('satring respects ctx.signal during inter-page sleep and shutdown() aborts poll.satring', async () => {
    savedSatring = process.env.SATRING_ENABLED
    process.env.SATRING_ENABLED = 'true'

    const ac = new AbortController()
    let heartbeats = 0
    let pagesRequested = 0
    globalThis.fetch = async (url) => {
      const u = String(url)
      if (u.includes('coingecko.com')) {
        return { ok: true, status: 200, json: async () => ({ bitcoin: { usd: 100_000 } }) }
      }
      pagesRequested++
      return {
        ok: true,
        status: 200,
        json: async () => ({
          total: 40, // 2 pages -> triggers 8000ms PAGE_DELAY_MS sleep between page 1 and 2
          services: [{
            id: pagesRequested,
            name: `SatPage ${pagesRequested}`,
            url: `${PREFIX}sat-abort-${pagesRequested}.example.com/api`,
            protocol: 'L402',
            pricing_sats: 10,
          }],
        }),
      }
    }

    const start = Date.now()
    setTimeout(() => ac.abort(new Error('shutdown')), 40)
    const res = await pollSatring({ signal: ac.signal, heartbeat: () => { heartbeats++ } })
    const elapsed = Date.now() - start

    assert.equal(pagesRequested, 1, 'aborted satring must not fetch page 2')
    assert.ok(elapsed < 1000, `satring sleep must abort promptly, took ${elapsed}ms`)
    assert.ok(heartbeats >= 1, 'satring must invoke ctx.heartbeat')
    assert.equal(res.aborted, true)

    // Verify scheduler shutdown() aborts poll.satring via abortJob
    let satringSignalAborted = false
    const jobPromise = runExclusive('poll.satring', (ctx) => new Promise((resolve) => {
      ctx.signal.addEventListener('abort', () => {
        satringSignalAborted = true
        resolve({ aborted: true })
      }, { once: true })
    }))

    await shutdown(
      { close(cb) { cb() } },
      'SIGTERM',
      {
        exit: () => {},
        timeoutMs: 1000,
        pollIntervalMs: 10,
        closeGraphStore: async () => {},
      }
    )
    await jobPromise
    assert.equal(satringSignalAborted, true, 'scheduler shutdown() must abort poll.satring')
  })
})
