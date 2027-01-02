import { describe, it, before, after, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import db from '../src/db.js'
import { startServer, stopServer } from './helpers/server.js'
import {
  domainProbeQueue,
  withProbeQueue,
  hostLastProbe,
  DEFAULT_REGISTER_PROBE_BUDGET_MS,
  MAX_PROBE_QUEUE_DEPTH_PER_HOST,
} from '../src/routes/api/register.js'
import { discoverProbeConfig } from '../src/services/wellknown-discovery.js'

const VALID_X402_HEADER = Buffer.from(JSON.stringify({
  accepts: [{
    payTo: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
    asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
    amount: '10000',
    network: 'eip155:8453',
  }],
})).toString('base64')

const originalFetch = globalThis.fetch
let BASE
let dnsMock

before(async () => {
  BASE = await startServer()
})

after(async () => {
  await stopServer()
})

afterEach(() => {
  globalThis.fetch = originalFetch
  if (dnsMock) {
    dnsMock.mock.restore()
    dnsMock = null
  }
  delete process.env.REGISTER_PROBE_BUDGET_MS
  hostLastProbe?.clear?.()
  db.prepare("DELETE FROM registration_attempts WHERE url LIKE 'https://reg558-%'").run()
  db.prepare("DELETE FROM services WHERE url LIKE 'https://reg558-%'").run()
})

describe('Issue #558 POST /api/v1/register probe budget, queue cap, disconnect, partial index, and tx atomicity', () => {
  it('creates partial index idx_services_selfreg_host_registered_at and uses it in EXPLAIN QUERY PLAN', () => {
    const idxRow = db.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_services_selfreg_host_registered_at'"
    ).get()
    assert.ok(idxRow, 'idx_services_selfreg_host_registered_at must exist')
    assert.match(idxRow.sql, /WHERE\s+source\s*=\s*'self-registered'/i, 'index must be partial on source = self-registered')

    const plan = db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT COUNT(*) as c FROM services
      WHERE source = 'self-registered'
        AND hostname = @host
        AND registered_at > datetime('now', '-1 hour')
    `).all({ host: 'reg558-plan.example.com' })
    const detail = plan.map(r => r.detail).join(' | ')
    assert.ok(
      detail.includes('idx_services_selfreg_host_registered_at'),
      `expected EXPLAIN QUERY PLAN to use idx_services_selfreg_host_registered_at, got: ${detail}`
    )
  })

  it('structural: uses res.on("close") with !res.writableEnded and never req.on("close")', () => {
    const src = readFileSync(new URL('../src/routes/api/register.js', import.meta.url), 'utf8')
    assert.ok(!/req\.on\(\s*['"]close['"]/.test(src), 'register.js must NEVER use req.on("close")')
    assert.match(src, /res\.on\(\s*['"]close['"]/, 'register.js must detect disconnects via res.on("close")')
    assert.match(src, /res\.writableEnded/, 'disconnect handler must guard with !res.writableEnded')
    assert.equal(DEFAULT_REGISTER_PROBE_BUDGET_MS, 12_000)
    assert.equal(MAX_PROBE_QUEUE_DEPTH_PER_HOST, 5)
  })

  it('idle host skips 500ms sleep', async () => {
    const host = 'reg558-idle.example.test'
    hostLastProbe.delete(host)
    const t0 = Date.now()
    const val = await withProbeQueue(host, async () => 'ok')
    const elapsed = Date.now() - t0
    assert.equal(val, 'ok')
    assert.ok(elapsed < 250, `idle host should skip 500ms sleep, took ${elapsed}ms`)
    assert.equal(domainProbeQueue.size, 0)
  })

  it('mid-queue abort wakes Request 2 immediately, keeps Request 3 serialized behind Request 1 without overlapping or deadlocking, and cleans domainProbeQueue', async () => {
    const host = 'reg558-midabort.example.test'
    hostLastProbe.delete(host)

    let releaseReq1
    let req1Active = false
    let req3OverlapDetected = false
    const events = []

    const p1 = withProbeQueue(host, async () => {
      req1Active = true
      events.push('r1-start')
      await new Promise((r) => { releaseReq1 = r })
      events.push('r1-end')
      req1Active = false
      return 'r1'
    })

    const ac2 = new AbortController()
    const p2 = withProbeQueue(host, async () => {
      events.push('r2-should-not-run')
      return 'r2'
    }, { signal: ac2.signal })

    const p3 = withProbeQueue(host, async () => {
      if (req1Active) req3OverlapDetected = true
      events.push('r3-start')
      return 'r3'
    })

    // Abort Request 2 while Request 1 is still active
    const abortStart = Date.now()
    ac2.abort('client_disconnected')
    await assert.rejects(p2, /aborted/i)
    const abortElapsed = Date.now() - abortStart
    assert.ok(abortElapsed < 150, `mid-queue abort must wake immediately, took ${abortElapsed}ms`)

    // Give microtasks a turn to verify Request 3 has NOT started while Request 1 is active
    await new Promise(r => setTimeout(r, 30))
    assert.equal(events.includes('r3-start'), false, 'Request 3 must remain serialized behind Request 1 after Request 2 aborts')

    // Release Request 1 -> Request 3 must now run cleanly without deadlock
    releaseReq1()
    const [r1, r3] = await Promise.all([p1, p3])
    assert.equal(r1, 'r1')
    assert.equal(r3, 'r3')
    assert.equal(req3OverlapDetected, false, 'Request 3 must never overlap Request 1')
    assert.equal(events.includes('r2-should-not-run'), false)
    assert.equal(domainProbeQueue.size, 0, 'domainProbeQueue must be empty after completion')
  })

  it('caps per-host concurrent queue at 5 (6th returns 429) and cleans domainProbeQueue to 0 afterwards', async () => {
    dnsMock = mock.method(dns.promises, 'lookup', async () => [{ address: '93.184.216.34' }])
    const host = 'reg558-cap.example.com'

    let releaseFirst
    let firstHit = false
    const firstGate = new Promise((r) => { releaseFirst = r })

    globalThis.fetch = async (url, opts) => {
      const u = String(url)
      if (u.startsWith(BASE)) return originalFetch(url, opts)
      if (!firstHit) {
        firstHit = true
        await firstGate
      }
      return new Response('', {
        status: 402,
        headers: { 'payment-required': VALID_X402_HEADER },
      })
    }

    const sendReq = (i) => originalFetch(`${BASE}/api/v1/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: `https://${host}/ep-${i}`,
        name: `Cap Svc ${i}`,
        protocol: 'x402',
      }),
    }).then(async (r) => ({ status: r.status, body: await r.json() }))

    // Fire 5 requests first so they fill the 5-slot host queue
    const firstFive = Array.from({ length: 5 }, (_, i) => sendReq(i))
    // Wait until the first probe has entered the queue
    await new Promise(r => setTimeout(r, 80))

    // 6th concurrent request to the same host must be rejected with 429 immediately
    const sixth = await sendReq(5)
    assert.equal(sixth.status, 429, `expected 429 on 6th concurrent probe for same host, got ${sixth.status}`)

    // Release first probe and let the 5 complete
    releaseFirst()
    const results = await Promise.all(firstFive)
    for (const r of results) {
      assert.equal(r.status, 201, `expected 201 for queued slot, got ${r.status}: ${JSON.stringify(r.body)}`)
    }
    assert.equal(domainProbeQueue.size, 0, 'domainProbeQueue.size must be 0 after all probes complete')
  })

  it('slow multi-hop probe exceeding REGISTER_PROBE_BUDGET_MS returns clean 422 timeout JSON (never 500 or raw "aborted")', async () => {
    process.env.REGISTER_PROBE_BUDGET_MS = '120'
    dnsMock = mock.method(dns.promises, 'lookup', async () => [{ address: '93.184.216.34' }])

    globalThis.fetch = async (url, opts) => {
      const u = String(url)
      if (u.startsWith(BASE)) return originalFetch(url, opts)
      // Simulate slow target that honors AbortSignal
      return new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError', code: 'ABORT_ERR' }))
        }, { once: true })
      })
    }

    const start = Date.now()
    const res = await originalFetch(`${BASE}/api/v1/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: 'https://reg558-slow.example.com/api',
        name: 'Slow Probe Svc',
        protocol: 'x402',
      }),
    })
    const elapsed = Date.now() - start
    const body = await res.json()

    assert.equal(res.status, 422, `expected 422 on probe budget timeout, got ${res.status}: ${JSON.stringify(body)}`)
    assert.ok(elapsed < 1500, `expected prompt budget expiry around 120ms, took ${elapsed}ms`)
    assert.notEqual(body.detail, 'aborted', 'must never expose raw "aborted" string to caller')
    assert.match(body.detail, /timed out/i, `expected clean timeout message, got: ${body.detail}`)
  })

  it('client disconnect aborts in-flight probe silently without writing registration_attempts or services', async () => {
    dnsMock = mock.method(dns.promises, 'lookup', async () => [{ address: '93.184.216.34' }])
    const targetUrl = 'https://reg558-disconnect.example.com/api'

    let probeSignalAborted = false
    let probeStartedResolve
    const probeStarted = new Promise((r) => { probeStartedResolve = r })

    globalThis.fetch = async (url, opts) => {
      const u = String(url)
      if (u.startsWith(BASE)) return originalFetch(url, opts)
      probeStartedResolve()
      return new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener('abort', () => {
          probeSignalAborted = true
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError', code: 'ABORT_ERR' }))
        }, { once: true })
      })
    }

    const baseUrl = new URL(BASE)
    const payload = JSON.stringify({ url: targetUrl, name: 'Disconnect Svc', protocol: 'x402' })
    const req = http.request({
      hostname: baseUrl.hostname,
      port: baseUrl.port,
      path: '/api/v1/register',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    })
    req.on('error', () => {}) // expected when we destroy socket
    req.write(payload)
    req.end()

    await probeStarted
    req.destroy()

    // Wait briefly for server close event -> probe abort -> cleanup
    await new Promise(r => setTimeout(r, 80))

    assert.equal(probeSignalAborted, true, 'client disconnect must abort in-flight probe signal')
    assert.equal(
      db.prepare('SELECT COUNT(*) AS c FROM registration_attempts WHERE url = ?').get(targetUrl).c,
      0,
      'client disconnect must not write registration_attempts'
    )
    assert.equal(
      db.prepare('SELECT COUNT(*) AS c FROM services WHERE url = ?').get(targetUrl).c,
      0,
      'client disconnect must not write services'
    )
    assert.equal(domainProbeQueue.size, 0)
  })

  it('discoverProbeConfig threads AbortSignal and cancels non-ok response bodies', async () => {
    dnsMock = mock.method(dns.promises, 'lookup', async () => [{ address: '93.184.216.34' }])

    // 1. Non-ok response cancels body
    let cancelled = false
    globalThis.fetch = async () => ({
      ok: false,
      status: 404,
      body: { cancel: async () => { cancelled = true } },
    })
    const r1 = await discoverProbeConfig('https://reg558-wk.example.com/v1/ep')
    assert.equal(r1, null)
    assert.equal(cancelled, true, 'discoverProbeConfig must cancel non-ok response body')

    // 2. Aborted signal short-circuits without fetch
    let fetched = false
    globalThis.fetch = async () => { fetched = true; return { ok: false, status: 404 } }
    const ac = new AbortController()
    ac.abort('budget')
    const r2 = await discoverProbeConfig('https://reg558-wk.example.com/v1/ep', { signal: ac.signal })
    assert.equal(r2, null)
    assert.equal(fetched, false, 'pre-aborted signal must skip fetch in discoverProbeConfig')
  })

  it('transactional rollback during registration writes does not fire emit("service.new")', async () => {
    dnsMock = mock.method(dns.promises, 'lookup', async () => [{ address: '93.184.216.34' }])
    const targetUrl = 'https://reg558-txrollback.example.com/api'

    // Seed an active webhook that would receive any emitted service.new event
    const webhookHits = []
    const httpsReqMock = mock.method(https, 'request', (opts, cb) => {
      const target = `https://${opts.hostname}${opts.path}`
      if (target.includes('webhook-sink.example.test')) {
        webhookHits.push(target)
      }
      const req = new EventEmitter()
      req.write = () => true
      req.destroy = () => {}
      req.end = () => {
        const res = new EventEmitter()
        res.statusCode = 200
        res.headers = {}
        res.destroy = () => {}
        process.nextTick(() => {
          if (typeof cb === 'function') cb(res)
          else req.emit('response', res)
        })
      }
      return req
    })
    globalThis.fetch = async (url, opts) => {
      const u = String(url)
      if (u.startsWith(BASE)) return originalFetch(url, opts)
      return new Response('', {
        status: 402,
        headers: { 'payment-required': VALID_X402_HEADER },
      })
    }

    // Create a temporary trigger that forces rollback AFTER registerUpsert inserts into services
    db.exec(`
      CREATE TRIGGER test_reg558_rollback
      AFTER INSERT ON services
      WHEN NEW.url = '${targetUrl}'
      BEGIN
        SELECT RAISE(ABORT, 'simulated_tx_failure');
      END;
    `)
    db.prepare(`
      INSERT INTO webhooks (id, url, events, secret, is_active)
      VALUES ('wh-reg558-test', 'https://webhook-sink.example.test/hook', 'service.new', 'test-webhook-secret', 1)
    `).run()

    try {
      const res = await originalFetch(`${BASE}/api/v1/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: targetUrl, name: 'Rollback Svc', protocol: 'x402' }),
      })
      assert.equal(res.status, 500)
      await new Promise(r => setTimeout(r, 40))
      assert.equal(webhookHits.length, 0, 'rolled-back registration transaction must not emit service.new')
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM services WHERE url = ?').get(targetUrl).c, 0)
    } finally {
      httpsReqMock.mock.restore()
      db.exec('DROP TRIGGER IF EXISTS test_reg558_rollback')
      db.prepare("DELETE FROM webhooks WHERE id = 'wh-reg558-test'").run()
    }
  })
})
