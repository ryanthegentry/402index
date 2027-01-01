import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { startServer, stopServer } from './helpers/server.js'
import { resetConsoleRateLimits } from '../src/routes/console.js'

const TEST_INTERNAL_SECRET = 'test-console-zaprite-internal-secret'
const TEST_SESSION_SECRET = 'test-console-zaprite-session-secret'

function sha256Hex(raw) {
  return createHash('sha256').update(String(raw), 'utf8').digest('hex')
}

function extractCookies(res) {
  const setCookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie')].filter(Boolean)
  const map = {}
  for (const sc of setCookies) {
    const first = sc.split(';')[0]
    const idx = first.indexOf('=')
    if (idx > 0) map[first.slice(0, idx).trim()] = first.slice(idx + 1).trim()
  }
  return { raw: setCookies, map }
}

function cookieHeader(map) {
  return Object.entries(map).map(([k, v]) => `${k}=${v}`).join('; ')
}

function extractCsrfToken(html) {
  const m = /name="csrf_token"\s+value="([^"]+)"/.exec(html)
  return m ? m[1] : null
}

function createZapriteConsoleStubRouter({ internalSecret }) {
  const accountId = `acct_${'11'.repeat(16)}`
  const sessionToken = randomBytes(32).toString('base64url')
  const sessionHash = sha256Hex(sessionToken)
  const callOrder = []
  let paidMicros = 0
  let checkoutUrlToReturn = 'https://pay.zaprite.com/order/ord_zpt_1#access=tok123'
  let reconcileOutcome = { ok: true, status: 'credited', creditDelta: 25_000_000 }
  let failReconcile = false

  function sendJson(res, status, payload) {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify(payload))
  }

  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8')
      const body = rawBody.trim() ? JSON.parse(rawBody) : {}
      const pathname = new URL(req.url, 'http://127.0.0.1').pathname
      callOrder.push(`${req.method} ${pathname}`)

      if (req.headers.authorization !== `Bearer ${internalSecret}`) {
        return sendJson(res, 401, { ok: false, error: 'Unauthorized' })
      }

      if (req.method === 'POST' && pathname === '/internal/sessions/resolve') {
        if (sha256Hex(body.session_token || '') !== sessionHash) {
          return sendJson(res, 401, { ok: false, error: 'Invalid session' })
        }
        return sendJson(res, 200, {
          ok: true,
          account: {
            account_id: accountId,
            stripe_customer_id: null,
            frozen_at_ms: null,
            frozen_reason: null,
            created_at_ms: Date.now(),
            updated_at_ms: Date.now(),
          },
          balance: {
            account_id: accountId,
            paid_micros: paidMicros,
            beta_paid_micros: 0,
            trial_paid_micros: 0,
            trial_zero_cogs_micros: 0,
            total_micros: paidMicros,
          },
          session: { created_at_ms: Date.now(), expires_at_ms: Date.now() + 86_400_000 },
        })
      }

      if (req.method === 'GET' && pathname === `/internal/accounts/${accountId}`) {
        return sendJson(res, 200, {
          ok: true,
          account: {
            account_id: accountId,
            stripe_customer_id: null,
            frozen_at_ms: null,
            frozen_reason: null,
            created_at_ms: Date.now(),
            updated_at_ms: Date.now(),
          },
          balance: {
            account_id: accountId,
            paid_micros: paidMicros,
            beta_paid_micros: 0,
            trial_paid_micros: 0,
            trial_zero_cogs_micros: 0,
            total_micros: paidMicros,
          },
          trial: { granted: false },
          stripe_live_billing_enabled: false,
          billing: {
            billing_enabled: false,
            subscription: null,
            remaining_daily_cap_micros: 2_000_000_000,
            daily_cap_micros: 2_000_000_000,
            used_24h_micros: 0,
            completed_loads_24h_micros: 0,
            open_checkout_loads_micros: 0,
            open_zaprite_topup_loads_micros: 0,
            has_stripe_customer: false,
            plans: [],
            credit_packs: [],
            zaprite_topup_enabled: true,
            zaprite_max_pack_usd: 500,
            zaprite_credit_packs: [
              { id: 'pack_5', name: '$5 Credit Pack', priceUsd: 5, amountCents: 500, amountMicros: 5_000_000 },
              { id: 'pack_25', name: '$25 Credit Pack', priceUsd: 25, amountCents: 2500, amountMicros: 25_000_000 },
              { id: 'pack_100', name: '$100 Credit Pack', priceUsd: 100, amountCents: 10000, amountMicros: 100_000_000 },
            ],
          },
          keys: [],
          history: [],
        })
      }

      if (req.method === 'POST' && pathname === `/internal/accounts/${accountId}/billing/zaprite/order`) {
        return sendJson(res, 201, {
          ok: true,
          reservation_id: `zptres_${'22'.repeat(16)}`,
          zaprite_order_id: 'ord_zpt_1',
          pack_id: body.pack_id,
          status: 'open',
          checkout_url: checkoutUrlToReturn,
        })
      }

      const orderMatch = /^\/internal\/accounts\/([^/]+)\/billing\/zaprite\/orders\/([^/]+)$/.exec(pathname)
      if (req.method === 'GET' && orderMatch && orderMatch[1] === accountId) {
        if (failReconcile) {
          return sendJson(res, 502, { ok: false, error: 'Zaprite upstream error' })
        }
        if (reconcileOutcome.status === 'credited' && reconcileOutcome.creditDelta) {
          paidMicros += reconcileOutcome.creditDelta
        }
        return sendJson(res, 200, {
          ok: true,
          reservation_id: orderMatch[2],
          status: reconcileOutcome.status,
          amount_cents: 2500,
          amount_micros: 25_000_000,
        })
      }

      return sendJson(res, 404, { ok: false, error: 'Not found' })
    })
  })

  return {
    server,
    accountId,
    sessionToken,
    callOrder,
    setCheckoutUrl(u) { checkoutUrlToReturn = u },
    setReconcileOutcome(o) { reconcileOutcome = o },
    setFailReconcile(v) { failReconcile = v },
    resetState() {
      callOrder.length = 0
      paidMicros = 0
      checkoutUrlToReturn = 'https://pay.zaprite.com/order/ord_zpt_1#access=tok123'
      reconcileOutcome = { ok: true, status: 'credited', creditDelta: 25_000_000 }
      failReconcile = false
    },
  }
}

describe('/console Zaprite top-up UI, checkout redirect & pre-dashboard return reconciliation (#614)', () => {
  let API
  let originalEnv
  let stub
  let stubUrl

  before(async () => {
    originalEnv = { ...process.env }
    stub = createZapriteConsoleStubRouter({ internalSecret: TEST_INTERNAL_SECRET })
    await new Promise((resolve) => {
      stub.server.listen(0, '127.0.0.1', () => {
        stubUrl = `http://127.0.0.1:${stub.server.address().port}`
        resolve()
      })
    })
    API = await startServer()
  })

  after(async () => {
    process.env = originalEnv
    await stopServer()
    await new Promise((r) => stub.server.close(r))
  })

  beforeEach(() => {
    resetConsoleRateLimits()
    stub.resetState()
    process.env.ROUTER_INTERNAL_URL = stubUrl
    process.env.ROUTER_INTERNAL_SECRET = TEST_INTERNAL_SECRET
    process.env.CONSOLE_SESSION_SECRET = TEST_SESSION_SECRET
    process.env.STRIPE_LIVE_BILLING_ENABLED = 'false'
  })

  afterEach(() => {
    process.env = { ...originalEnv }
  })

  it('renders Zaprite packs even when Stripe liveBillingEnabled is false and suppresses closed copy', async () => {
    const res = await fetch(`${API}/console`, {
      headers: { cookie: cookieHeader({ c402_session: stub.sessionToken }) },
    })
    assert.equal(res.status, 200)
    const html = await res.text()
    assert.match(html, /Bitcoin \/ Lightning \/ Stablecoin Top-Up \(Zero-PII via Zaprite\)/)
    assert.match(html, /action="\/console\/billing\/zaprite\/checkout"/)
    assert.match(html, /name="pack_id"\s+value="pack_5"/)
    assert.match(html, /name="pack_id"\s+value="pack_25"/)
    assert.ok(!html.includes('top-ups and plans are currently closed'), 'must suppress closed copy when Zaprite is enabled')
  })

  it('POST /console/billing/zaprite/checkout redirects 303 to https://pay.zaprite.com/order/... and rejects untrusted hosts', async () => {
    const dashRes = await fetch(`${API}/console`, {
      headers: { cookie: cookieHeader({ c402_session: stub.sessionToken }) },
    })
    const csrf = extractCsrfToken(await dashRes.text())
    assert.ok(csrf)

    // Valid pack_25 -> 303 redirect to pay.zaprite.com
    const okRes = await fetch(`${API}/console/billing/zaprite/checkout`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        cookie: cookieHeader({ c402_session: stub.sessionToken }),
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ csrf_token: csrf, pack_id: 'pack_25' }).toString(),
    })
    assert.equal(okRes.status, 303)
    assert.equal(okRes.headers.get('location'), 'https://pay.zaprite.com/order/ord_zpt_1#access=tok123')

    // Invalid pack -> 400
    const badPackRes = await fetch(`${API}/console/billing/zaprite/checkout`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        cookie: cookieHeader({ c402_session: stub.sessionToken }),
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ csrf_token: csrf, pack_id: 'pack_999' }).toString(),
    })
    assert.equal(badPackRes.status, 400)

    // Untrusted redirect host -> 502
    stub.setCheckoutUrl('https://evil.example/order/ord_zpt_1')
    const evilRes = await fetch(`${API}/console/billing/zaprite/checkout`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        cookie: cookieHeader({ c402_session: stub.sessionToken }),
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ csrf_token: csrf, pack_id: 'pack_5' }).toString(),
    })
    assert.equal(evilRes.status, 502)
  })

  it('GET /console?notice=zaprite_return&reservation_id=zptres_... reconciles BEFORE loadDashboardData(), validates reservation_id, and handles reconcile failures gracefully', async () => {
    const validResId = `zptres_${'ab'.repeat(16)}`
    const res = await fetch(`${API}/console?notice=zaprite_return&reservation_id=${validResId}`, {
      headers: { cookie: cookieHeader({ c402_session: stub.sessionToken }) },
    })
    assert.equal(res.status, 200)
    const html = await res.text()

    const reconcileIdx = stub.callOrder.findIndex((c) => c.includes(`/billing/zaprite/orders/${validResId}`))
    const dashIdx = stub.callOrder.findIndex((c) => c === `GET /internal/accounts/${stub.accountId}`)
    assert.ok(reconcileIdx !== -1, 'expected reconcile call')
    assert.ok(dashIdx !== -1, 'expected dashboard load call')
    assert.ok(reconcileIdx < dashIdx, `reconcile (${reconcileIdx}) MUST happen BEFORE loadDashboardData (${dashIdx})`)
    assert.match(html, /\$25\.00/, 'dashboard should reflect balance updated by pre-dashboard reconcile')

    // Invalid reservation_id is ignored safely (zero reconcile calls)
    stub.resetState()
    const badIdRes = await fetch(`${API}/console?notice=zaprite_return&reservation_id=../etc/passwd`, {
      headers: { cookie: cookieHeader({ c402_session: stub.sessionToken }) },
    })
    assert.equal(badIdRes.status, 200)
    assert.ok(!stub.callOrder.some((c) => c.includes('/billing/zaprite/orders/')), 'invalid reservation_id must not call router')

    // Reconcile failure falls back gracefully without failing GET /console
    stub.resetState()
    stub.setFailReconcile(true)
    const fallbackRes = await fetch(`${API}/console?notice=zaprite_return&reservation_id=${validResId}`, {
      headers: { cookie: cookieHeader({ c402_session: stub.sessionToken }) },
    })
    assert.equal(fallbackRes.status, 200)
  })
})
