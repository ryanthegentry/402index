import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import db from '../src/db.js'
import { startServer, stopServer } from './helpers/server.js'
import { resetConsoleRateLimits, sanitizeConsoleSecretText } from '../src/routes/console.js'
import { resetBetaClaimRateLimits } from '../src/routes/api/beta.js'

const TEST_INTERNAL_SECRET = 'test-2fb-internal-secret-value'
const TEST_SESSION_SECRET = 'test-2fb-session-secret-value'
const TEST_CUTOFF_ISO = '2026-08-01T00:00:00Z'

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
    if (idx > 0) {
      map[first.slice(0, idx).trim()] = first.slice(idx + 1).trim()
    }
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

function createBetaStubRouter({ internalSecret }) {
  const accountsById = new Map()
  const sessionsByHash = new Map()
  const balancesByAcct = new Map()
  const trialByAcct = new Map()
  const claimedDomains = new Set()
  const redeemedCodes = new Set()
  const requests = []

  function createSession(accountId) {
    const now = Date.now()
    const token = randomBytes(32).toString('base64url')
    sessionsByHash.set(sha256Hex(token), {
      account_id: accountId,
      created_at_ms: now,
      expires_at_ms: now + 24 * 60 * 60 * 1000,
    })
    return { token, created_at_ms: now, expires_at_ms: now + 24 * 60 * 60 * 1000 }
  }

  function createBetaAccount({ grantMethod, excludedHost, createSessionFlag }) {
    const now = Date.now()
    const accountId = `acct_${randomBytes(16).toString('hex')}`
    const accountToken = `402a_${randomBytes(32).toString('base64url')}`
    const vkId = `vk_${randomBytes(16).toString('hex')}`
    const apiKey = `${vkId}.${randomBytes(24).toString('base64url')}`
    const account = {
      account_id: accountId,
      stripe_customer_id: null,
      frozen_at_ms: null,
      frozen_reason: null,
      created_at_ms: now,
      updated_at_ms: now,
    }
    const balance = {
      account_id: accountId,
      paid_micros: 0,
      beta_paid_micros: 5_000_000,
      trial_paid_micros: 0,
      trial_zero_cogs_micros: 0,
      total_micros: 5_000_000,
    }
    accountsById.set(accountId, account)
    balancesByAcct.set(accountId, balance)
    trialByAcct.set(accountId, {
      granted: true,
      granted_at_ms: now,
      grant_method: grantMethod,
      paid_trial_grant_micros: 250_000,
      zero_cogs_trial_grant_micros: 750_000,
      beta_paid_micros: 5_000_000,
      max_price_micros: 250_000,
      excluded_host: excludedHost ?? null,
      paid_trial_max_price_micros: 50_000,
      daily_cogs_cap_reached: false,
      daily_cogs_cap_usd: 25,
    })
    const session = createSessionFlag ? createSession(accountId) : undefined
    return {
      ok: true,
      account_id: accountId,
      account_token: accountToken,
      api_key: apiKey,
      vk_id: vkId,
      account,
      key: { vk_id: vkId, token: apiKey, principal: accountId },
      balance,
      beta: {
        grant_method: grantMethod,
        credit_micros: 5_000_000,
        max_price_micros: 250_000,
        excluded_host: excludedHost ?? null,
      },
      ...(session ? { session } : {}),
    }
  }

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
      requests.push({ method: req.method, pathname, body, headers: req.headers })

      // Public proxy pass-through test for POST /v1/beta/redeem
      if (req.method === 'POST' && pathname === '/v1/beta/redeem') {
        const code = String(body.code || '')
        if (!code.startsWith('beta_')) {
          return sendJson(res, 400, { ok: false, code: 'INVALID_INVITE_CODE', error: 'Invalid invite code' })
        }
        return sendJson(res, 201, {
          ...createBetaAccount({ grantMethod: 'beta_invite', excludedHost: null, createSessionFlag: false }),
          proxied_code_len: code.length,
        })
      }

      if (req.headers.authorization !== `Bearer ${internalSecret}`) {
        return sendJson(res, 401, { ok: false, error: 'Unauthorized' })
      }

      if (req.method === 'POST' && pathname === '/internal/beta/redeem') {
        const code = String(body.code || '')
        if (code !== 'beta_valid_console_invite_123456') {
          return sendJson(res, 404, { ok: false, code: 'INVALID_INVITE_CODE', error: 'Invite code not found' })
        }
        if (redeemedCodes.has(code)) {
          return sendJson(res, 409, { ok: false, code: 'INVITE_ALREADY_REDEEMED', error: 'Invite already redeemed' })
        }
        redeemedCodes.add(code)
        return sendJson(
          res,
          201,
          createBetaAccount({
            grantMethod: 'beta_invite',
            excludedHost: 'console-invite.example',
            createSessionFlag: Boolean(body.create_session),
          })
        )
      }

      if (req.method === 'POST' && pathname === '/internal/beta/redeem-domain') {
        const domain = String(body.domain || '')
        if (claimedDomains.has(domain)) {
          return sendJson(res, 409, { ok: false, code: 'DOMAIN_ALREADY_CLAIMED', error: 'Domain already claimed' })
        }
        claimedDomains.add(domain)
        return sendJson(
          res,
          201,
          createBetaAccount({
            grantMethod: 'provider_domain',
            excludedHost: domain,
            createSessionFlag: Boolean(body.create_session),
          })
        )
      }

      if (req.method === 'POST' && pathname === '/internal/sessions/resolve') {
        const sess = sessionsByHash.get(sha256Hex(body.session_token || ''))
        if (!sess) return sendJson(res, 401, { ok: false, error: 'Invalid session' })
        const account = accountsById.get(sess.account_id)
        return sendJson(res, 200, {
          ok: true,
          account,
          balance: balancesByAcct.get(sess.account_id),
          session: { created_at_ms: sess.created_at_ms, expires_at_ms: sess.expires_at_ms },
        })
      }

      const acctMatch = /^\/internal\/accounts\/(acct_[0-9a-f]{32})$/.exec(pathname)
      if (req.method === 'GET' && acctMatch) {
        const accountId = acctMatch[1]
        const account = accountsById.get(accountId)
        if (!account) return sendJson(res, 404, { ok: false, error: 'Not found' })
        return sendJson(res, 200, {
          ok: true,
          account,
          balance: balancesByAcct.get(accountId),
          trial: trialByAcct.get(accountId) || null,
          billing: null,
          stripe_live_billing_enabled: false,
          keys: [],
          history: [],
        })
      }

      return sendJson(res, 404, { ok: false, error: 'Not found' })
    })
  })

  return {
    server,
    requests,
    async start() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      return `http://127.0.0.1:${server.address().port}`
    },
    async close() {
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

function seedDomainClaim({ domain, rawToken, status = 'verified', verifiedAt = '2026-07-15 12:00:00' }) {
  const tokenHash = sha256Hex(rawToken)
  db.prepare(
    `INSERT OR REPLACE INTO domain_claims (id, domain, verification_token, token_hashed, status, verified_at, expires_at)
     VALUES (?, ?, ?, 1, ?, ?, '2027-01-01 00:00:00')`
  ).run(randomUUID(), domain, tokenHash, status, verifiedAt)
}

function seedService({
  hostname,
  status = 'active',
  providerDeleted = 0,
  isTemplate = 0,
  isDemo = 0,
  healthStatus = 'healthy',
}) {
  const id = `svc-${randomBytes(6).toString('hex')}`
  db.prepare(
    `INSERT INTO services (id, name, url, hostname, protocol, source, status, provider_deleted, is_template, is_demo, health_status)
     VALUES (?, ?, ?, ?, 'x402', 'self-registered', ?, ?, ?, ?, ?)`
  ).run(
    id,
    `Svc ${hostname}`,
    `https://${hostname}/v1/tool/${id}`,
    hostname,
    status,
    providerDeleted,
    isTemplate,
    isDemo,
    healthStatus
  )
  return id
}

describe('Track 2F-B: Path B provider domain credit, proxy stream preservation & /console beta forms', () => {
  let baseUrl
  let stubRouter
  let stubUrl
  let savedEnv

  before(async () => {
    savedEnv = {
      ROUTER_INTERNAL_URL: process.env.ROUTER_INTERNAL_URL,
      ROUTER_INTERNAL_SECRET: process.env.ROUTER_INTERNAL_SECRET,
      CONSOLE_SESSION_SECRET: process.env.CONSOLE_SESSION_SECRET,
      BETA_DOMAIN_CUTOFF_ISO: process.env.BETA_DOMAIN_CUTOFF_ISO,
    }
    stubRouter = createBetaStubRouter({ internalSecret: TEST_INTERNAL_SECRET })
    stubUrl = await stubRouter.start()
    baseUrl = await startServer()
  })

  after(async () => {
    await stopServer()
    await stubRouter.close()
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  beforeEach(() => {
    process.env.ROUTER_INTERNAL_URL = stubUrl
    process.env.ROUTER_INTERNAL_SECRET = TEST_INTERNAL_SECRET
    process.env.CONSOLE_SESSION_SECRET = TEST_SESSION_SECRET
    process.env.BETA_DOMAIN_CUTOFF_ISO = TEST_CUTOFF_ISO
    stubRouter.requests.length = 0
    resetConsoleRateLimits()
    resetBetaClaimRateLimits()
    db.exec('DELETE FROM domain_claims; DELETE FROM services; DELETE FROM quarantined_hosts;')
  })

  afterEach(() => {
    resetConsoleRateLimits()
    resetBetaClaimRateLimits()
  })

  it('fails closed 503 when BETA_DOMAIN_CUTOFF_ISO is unset or invalid (without explicit timezone)', async () => {
    seedDomainClaim({ domain: 'cutoff-check.example', rawToken: 'tok-cutoff-1' })
    seedService({ hostname: 'cutoff-check.example' })

    delete process.env.BETA_DOMAIN_CUTOFF_ISO
    const rUnset = await fetch(`${baseUrl}/v1/beta/claim-provider-credit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: 'cutoff-check.example', verification_token: 'tok-cutoff-1' }),
    })
    assert.equal(rUnset.status, 503)

    // Missing timezone offset must fail closed 503
    process.env.BETA_DOMAIN_CUTOFF_ISO = '2026-08-01T00:00:00'
    const rNoTz = await fetch(`${baseUrl}/v1/beta/claim-provider-credit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: 'cutoff-check.example', verification_token: 'tok-cutoff-1' }),
    })
    assert.equal(rNoTz.status, 503)
  })

  it('rejects non-string inputs, post-cutoff claims, quarantined/held domains, and template/demo/unhealthy listings', async () => {
    // Non-string verification_token (array/object/number) -> 400 (never crashes tokensMatch)
    seedDomainClaim({ domain: 'good-type.example', rawToken: 'tok-123' })
    seedService({ hostname: 'good-type.example' })
    const rBadType = await fetch(`${baseUrl}/v1/beta/claim-provider-credit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: 'good-type.example', verification_token: { evil: 1 } }),
    })
    assert.equal(rBadType.status, 400)

    // Post-cutoff verified_at (>= 2026-08-01T00:00:00Z) -> 403
    seedDomainClaim({ domain: 'late.example', rawToken: 'tok-late', verifiedAt: '2026-08-01 00:00:00' })
    seedService({ hostname: 'late.example' })
    const rLate = await fetch(`${baseUrl}/v1/beta/claim-provider-credit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: 'late.example', verification_token: 'tok-late' }),
    })
    assert.equal(rLate.status, 403)

    // Quarantined & held domains -> 403
    seedDomainClaim({ domain: 'quar.example', rawToken: 'tok-quar' })
    seedService({ hostname: 'quar.example' })
    db.prepare("INSERT INTO quarantined_hosts (hostname, state) VALUES ('quar.example', 'quarantined')").run()
    const rQuar = await fetch(`${baseUrl}/v1/beta/claim-provider-credit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: 'quar.example', verification_token: 'tok-quar' }),
    })
    assert.equal(rQuar.status, 403)

    seedDomainClaim({ domain: 'held.example', rawToken: 'tok-held' })
    seedService({ hostname: 'held.example' })
    db.prepare("INSERT INTO quarantined_hosts (hostname, state) VALUES ('held.example', 'held')").run()
    const rHeld = await fetch(`${baseUrl}/v1/beta/claim-provider-credit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: 'held.example', verification_token: 'tok-held' }),
    })
    assert.equal(rHeld.status, 403)

    // Template, demo, or down/degraded only -> 403
    seedDomainClaim({ domain: 'only-bad-svc.example', rawToken: 'tok-bad-svc' })
    seedService({ hostname: 'only-bad-svc.example', isTemplate: 1 })
    seedService({ hostname: 'only-bad-svc.example', isDemo: 1 })
    seedService({ hostname: 'only-bad-svc.example', healthStatus: 'down' })
    const rBadSvc = await fetch(`${baseUrl}/v1/beta/claim-provider-credit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: 'only-bad-svc.example', verification_token: 'tok-bad-svc' }),
    })
    assert.equal(rBadSvc.status, 403)
  })

  it('claims $5 provider credit for eligible pre-cutoff domain, handles OPTIONS/405/bad-JSON, and leaves POST /v1/beta/redeem stream untouched for routerProxy', async () => {
    // OPTIONS preflight
    const optRes = await fetch(`${baseUrl}/v1/beta/claim-provider-credit`, { method: 'OPTIONS' })
    assert.equal(optRes.status, 204)
    assert.equal(optRes.headers.get('cross-origin-resource-policy'), 'cross-origin')

    // GET -> 405
    const getRes = await fetch(`${baseUrl}/v1/beta/claim-provider-credit`, { method: 'GET' })
    assert.equal(getRes.status, 405)

    // Malformed JSON -> 400 JSON
    const badJsonRes = await fetch(`${baseUrl}/v1/beta/claim-provider-credit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid-json',
    })
    assert.equal(badJsonRes.status, 400)
    const badJsonBody = await badJsonRes.json()
    assert.equal(badJsonBody.ok, false)

    // Eligible claim succeeds
    seedDomainClaim({ domain: 'eligible-provider.example', rawToken: 'tok-eligible-1', verifiedAt: '2026-07-31 23:59:59' })
    seedService({ hostname: 'eligible-provider.example' })
    const okRes = await fetch(`${baseUrl}/v1/beta/claim-provider-credit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: 'eligible-provider.example', verification_token: 'tok-eligible-1' }),
    })
    assert.equal(okRes.status, 201)
    assert.equal(okRes.headers.get('cache-control'), 'no-store')
    assert.equal(okRes.headers.get('cross-origin-resource-policy'), 'cross-origin')
    const okBody = await okRes.json()
    assert.equal(okBody.ok, true)
    assert.match(okBody.account_token, /^402a_/)
    assert.match(okBody.api_key, /^vk_[0-9a-f]+\./)
    assert.equal(okBody.balance.beta_paid_micros, 5_000_000)
    assert.equal(okBody.beta.excluded_host, 'eligible-provider.example')

    // POST /v1/beta/redeem streams untouched to routerProxy (body NOT drained!)
    const proxyRes = await fetch(`${baseUrl}/v1/beta/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'beta_stream_untouched_123456' }),
    })
    assert.equal(proxyRes.status, 201)
    const proxyBody = await proxyRes.json()
    assert.equal(proxyBody.proxied_code_len, 'beta_stream_untouched_123456'.length)
  })

  it('/console/beta/redeem and /console/beta/claim-provider-credit render 200 no-store with one-time 402a_ + <vk>.<macaroon>, beta_paid_micros, and excluded_host', async () => {
    // 1. Login page includes both closed-beta forms
    const loginRes = await fetch(`${baseUrl}/console`)
    assert.equal(loginRes.status, 200)
    const loginHtml = await loginRes.text()
    const cookies = extractCookies(loginRes).map
    const csrf = extractCsrfToken(loginHtml)
    assert.ok(csrf)
    assert.match(loginHtml, /action="\/console\/beta\/redeem"/)
    assert.match(loginHtml, /action="\/console\/beta\/claim-provider-credit"/)

    // 2. POST /console/beta/redeem -> 200 no-store with 402a_, <vk>.<macaroon>, $5.00 beta credit, excluded_host
    const redeemRes = await fetch(`${baseUrl}/console/beta/redeem`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: cookieHeader(cookies),
      },
      body: new URLSearchParams({ csrf_token: csrf, code: 'beta_valid_console_invite_123456' }),
    })
    assert.equal(redeemRes.status, 200)
    assert.equal(redeemRes.headers.get('cache-control'), 'no-store')
    const redeemHtml = await redeemRes.text()
    assert.match(redeemHtml, /402a_[A-Za-z0-9_-]+/)
    assert.match(redeemHtml, /vk_[0-9a-f]+\.[A-Za-z0-9_-]+/)
    assert.match(redeemHtml, /non-recoverable/i)
    assert.match(redeemHtml, /\$5\.00/)
    assert.match(redeemHtml, /console-invite\.example/)

    // 3. POST /console/beta/claim-provider-credit -> 200 no-store with 402a_, <vk>.<macaroon>, $5.00 beta credit, excluded_host
    seedDomainClaim({ domain: 'console-provider.example', rawToken: 'tok-console-prov', verifiedAt: '2026-07-20 10:00:00' })
    seedService({ hostname: 'console-provider.example' })
    const claimRes = await fetch(`${baseUrl}/console/beta/claim-provider-credit`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: cookieHeader(cookies),
      },
      body: new URLSearchParams({
        csrf_token: csrf,
        domain: 'console-provider.example',
        verification_token: 'tok-console-prov',
      }),
    })
    assert.equal(claimRes.status, 200)
    assert.equal(claimRes.headers.get('cache-control'), 'no-store')
    const claimHtml = await claimRes.text()
    assert.match(claimHtml, /402a_[A-Za-z0-9_-]+/)
    assert.match(claimHtml, /vk_[0-9a-f]+\.[A-Za-z0-9_-]+/)
    assert.match(claimHtml, /non-recoverable/i)
    assert.match(claimHtml, /\$5\.00/)
    assert.match(claimHtml, /console-provider\.example/)

    // 4. sanitizeConsoleSecretText redacts beta_* ending with hyphen too
    const redacted = sanitizeConsoleSecretText('bad beta_AbCdEf12345- and 402a_Tok99-', {
      TRIAL_DEDUP_PEPPER: 'secret-pepper-xyz',
    })
    assert.ok(!redacted.includes('beta_AbCdEf12345-'))
    assert.ok(!redacted.includes('402a_Tok99-'))
  })
})
