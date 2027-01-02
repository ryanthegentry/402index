import { describe, it, before, after, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import dns from 'node:dns'
import http from 'node:http'
import { existsSync } from 'node:fs'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import Database from 'better-sqlite3'
import db from '../src/db.js'
import { startServer, stopServer } from './helpers/server.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(__dirname, '..')

const TEST_INTERNAL_SECRET = 'test-2f-internal-secret-value'
const TEST_SESSION_SECRET = 'test-2f-session-secret-value'
const TEST_GH_CLIENT_ID = 'test-2f-gh-client-id'
const TEST_GH_CLIENT_SECRET = 'test-2f-gh-client-secret-value'
const TEST_DEDUP_PEPPER = 'test-2f-dedup-pepper-value'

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

function createZeroPiiStubRouter({ internalSecret, nowMs }) {
  const accountsById = new Map()
  const accountsByTokenHash = new Map()
  const sessionsByHash = new Map()
  const keysByVkId = new Map()
  const balancesByAcct = new Map()
  const trialByAcct = new Map()
  const githubGrants = new Set()
  const requests = []
  let failDashboardGet = false
  let failGithubTrial = null

  function makeBalance(accountId) {
    return balancesByAcct.get(accountId) || {
      account_id: accountId,
      paid_micros: 0,
      trial_paid_micros: 0,
      trial_zero_cogs_micros: 0,
      total_micros: 0,
    }
  }

  function createSession(accountId) {
    const now = nowMs()
    const token = randomBytes(32).toString('base64url')
    const session = {
      token_hash: sha256Hex(token),
      account_id: accountId,
      created_at_ms: now,
      expires_at_ms: now + 24 * 60 * 60 * 1000,
      revoked_at_ms: null,
    }
    sessionsByHash.set(session.token_hash, session)
    return { token, created_at_ms: session.created_at_ms, expires_at_ms: session.expires_at_ms }
  }

  function createAccountRecord() {
    const now = nowMs()
    const accountId = `acct_${randomBytes(16).toString('hex')}`
    const accountToken = `402a_${randomBytes(32).toString('base64url')}`
    const account = {
      account_id: accountId,
      stripe_customer_id: null,
      frozen_at_ms: null,
      frozen_reason: null,
      created_at_ms: now,
      updated_at_ms: now,
    }
    accountsById.set(accountId, account)
    accountsByTokenHash.set(sha256Hex(accountToken), account)
    return { account, accountToken }
  }

  function mintKeyFor(accountId, bounds = {}) {
    const vkId = `vk_${randomBytes(16).toString('hex')}`
    const token = `${vkId}.${randomBytes(24).toString('base64url')}`
    const record = {
      vk_id: vkId,
      principal: accountId,
      max_usd_per_run: bounds.max_usd_per_run ?? null,
      max_usd_daily: bounds.max_usd_daily ?? null,
      expires_at: bounds.expires_at ?? null,
      allowed_capabilities: bounds.allowed_capabilities ?? null,
      allowed_tiers: bounds.allowed_tiers ?? null,
      reputation_weight: 1,
      revoked_at: null,
      created_at: new Date(nowMs()).toISOString(),
    }
    keysByVkId.set(vkId, record)
    return { vk_id: vkId, token, principal: accountId, ...record }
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
      requests.push({ method: req.method, url: req.url, body })

      if (req.headers.authorization !== `Bearer ${internalSecret}`) {
        return sendJson(res, 401, { ok: false, error: 'Unauthorized' })
      }

      const now = nowMs()

      if (req.method === 'POST' && pathname === '/internal/accounts/create') {
        const { account, accountToken } = createAccountRecord()
        const session = createSession(account.account_id)
        return sendJson(res, 200, {
          ok: true,
          account,
          account_token: accountToken,
          session,
          balance: makeBalance(account.account_id),
        })
      }

      if (req.method === 'POST' && pathname === '/internal/accounts/auth/token') {
        const raw = typeof body.account_token === 'string' ? body.account_token.trim() : ''
        const account = accountsByTokenHash.get(sha256Hex(raw))
        if (!account) {
          return sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED', error: 'Invalid account token' })
        }
        const session = createSession(account.account_id)
        return sendJson(res, 200, {
          ok: true,
          account,
          balance: makeBalance(account.account_id),
          session,
        })
      }

      if (req.method === 'POST' && pathname === '/internal/accounts/trial/github') {
        if (failGithubTrial) {
          return sendJson(res, failGithubTrial.status, {
            ok: false,
            code: failGithubTrial.code,
            error: failGithubTrial.error,
          })
        }
        const ghId = String(body.github_id || '')
        if (!ghId) {
          return sendJson(res, 400, { ok: false, code: 'INVALID_INPUT', error: 'github_id required' })
        }
        if (githubGrants.has(ghId)) {
          return sendJson(res, 409, {
            ok: false,
            code: 'TRIAL_ALREADY_CLAIMED_GITHUB',
            error: 'A free trial has already been claimed with this GitHub account',
          })
        }
        githubGrants.add(ghId)
        const { account, accountToken } = createAccountRecord()
        const bal = {
          account_id: account.account_id,
          paid_micros: 0,
          trial_paid_micros: 250_000,
          trial_zero_cogs_micros: 750_000,
          total_micros: 1_000_000,
        }
        balancesByAcct.set(account.account_id, bal)
        trialByAcct.set(account.account_id, {
          granted: true,
          granted_at_ms: now,
          grant_method: 'github',
          paid_trial_grant_micros: 250_000,
          zero_cogs_trial_grant_micros: 750_000,
          paid_trial_max_price_micros: 50_000,
          daily_cogs_cap_reached: false,
          daily_cogs_cap_usd: 25,
        })
        const key = mintKeyFor(account.account_id)
        const session = createSession(account.account_id)
        return sendJson(res, 200, {
          ok: true,
          granted: true,
          account,
          account_token: accountToken,
          key,
          session,
          balance: bal,
        })
      }

      if (req.method === 'POST' && pathname === '/internal/sessions/resolve') {
        const sess = sessionsByHash.get(sha256Hex(body.session_token || ''))
        if (!sess || sess.revoked_at_ms !== null || sess.expires_at_ms <= now) {
          return sendJson(res, 401, { ok: false, error: 'Session invalid or expired' })
        }
        const account = accountsById.get(sess.account_id)
        if (!account) return sendJson(res, 401, { ok: false, error: 'Account not found' })
        return sendJson(res, 200, {
          ok: true,
          account,
          balance: makeBalance(account.account_id),
          session: { created_at_ms: sess.created_at_ms, expires_at_ms: sess.expires_at_ms },
        })
      }

      if (req.method === 'POST' && pathname === '/internal/sessions/revoke') {
        const sess = sessionsByHash.get(sha256Hex(body.session_token || ''))
        if (sess && sess.revoked_at_ms === null) {
          sess.revoked_at_ms = now
          return sendJson(res, 200, { ok: true, revoked: true })
        }
        return sendJson(res, 200, { ok: true, revoked: false })
      }

      const acctDashMatch = /^\/internal\/accounts\/(acct_[0-9a-f]{32})$/.exec(pathname)
      if (req.method === 'GET' && acctDashMatch) {
        if (failDashboardGet) {
          return sendJson(res, 502, { ok: false, error: 'Dashboard temporarily unavailable' })
        }
        const account = accountsById.get(acctDashMatch[1])
        if (!account) return sendJson(res, 404, { ok: false, error: 'Account not found' })
        const keys = Array.from(keysByVkId.values()).filter((k) => k.principal === account.account_id)
        return sendJson(res, 200, {
          ok: true,
          account,
          balance: makeBalance(account.account_id),
          trial: trialByAcct.get(account.account_id) || {
            granted: false,
            granted_at_ms: null,
            grant_method: null,
            paid_trial_grant_micros: 250_000,
            zero_cogs_trial_grant_micros: 750_000,
            paid_trial_max_price_micros: 50_000,
            daily_cogs_cap_reached: false,
            daily_cogs_cap_usd: 25,
          },
          billing: { billing_enabled: false, subscription: null, remaining_daily_cap_micros: 2_000_000_000 },
          stripe_live_billing_enabled: false,
          keys,
          history: [],
        })
      }

      const mintMatch = /^\/internal\/accounts\/(acct_[0-9a-f]{32})\/keys$/.exec(pathname)
      if (req.method === 'POST' && mintMatch) {
        const account = accountsById.get(mintMatch[1])
        if (!account) return sendJson(res, 404, { ok: false, error: 'Account not found' })
        const key = mintKeyFor(account.account_id, body)
        return sendJson(res, 200, { ok: true, ...key })
      }

      const rotateMatch = /^\/internal\/accounts\/(acct_[0-9a-f]{32})\/keys\/([^/]+)\/rotate$/.exec(pathname)
      if (req.method === 'POST' && rotateMatch) {
        const [, accountId, vkId] = rotateMatch
        const existing = keysByVkId.get(vkId)
        if (!existing || existing.principal !== accountId || existing.revoked_at !== null) {
          return sendJson(res, 404, { ok: false, error: 'Verification key not found or already revoked' })
        }
        existing.revoked_at = new Date(now).toISOString()
        const replacement = mintKeyFor(accountId, {
          max_usd_per_run: existing.max_usd_per_run,
          max_usd_daily: existing.max_usd_daily,
          expires_at: existing.expires_at,
          allowed_capabilities: existing.allowed_capabilities,
          allowed_tiers: existing.allowed_tiers,
        })
        return sendJson(res, 200, {
          ok: true,
          rotated_from_vk_id: vkId,
          ...replacement,
        })
      }

      return sendJson(res, 404, { ok: false, error: `Unhandled stub route ${req.method} ${pathname}` })
    })
  })

  return {
    requests,
    setFailDashboardGet: (v) => { failDashboardGet = Boolean(v) },
    setFailGithubTrial: (v) => { failGithubTrial = v },
    isSessionRevoked: (tok) => sessionsByHash.get(sha256Hex(tok))?.revoked_at_ms !== null,
    start: () => new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`))
    }),
    stop: () => new Promise((resolve) => {
      server.closeAllConnections?.()
      server.close(resolve)
    }),
  }
}

describe('Track 2F-A2 (#618): Minimal Mullvad token-paste /console & PII scrubbing', () => {
  let baseUrl
  let stubRouter
  let routerBaseUrl
  let clock = 1_750_000_000_000
  const savedEnv = {}
  const originalFetch = globalThis.fetch
  let dnsMock = null

  const ENV_KEYS = [
    'CONSOLE_SESSION_SECRET',
    'CONSOLE_PUBLIC_URL',
    'GITHUB_OAUTH_CLIENT_ID',
    'GITHUB_OAUTH_CLIENT_SECRET',
    'ROUTER_INTERNAL_URL',
    'ROUTER_INTERNAL_SECRET',
    'TRIAL_DEDUP_PEPPER',
    'STRIPE_LIVE_BILLING_ENABLED',
  ]

  before(async () => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
    for (const k of ENV_KEYS) delete process.env[k]
    baseUrl = await startServer()
    stubRouter = createZeroPiiStubRouter({
      internalSecret: TEST_INTERNAL_SECRET,
      nowMs: () => clock,
    })
    routerBaseUrl = await stubRouter.start()
  })

  after(async () => {
    const consoleMod = await import('../src/routes/console.js')
    consoleMod.resetGitHubFetchImpl()
    consoleMod.resetConsoleRateLimits()
    if (stubRouter) await stubRouter.stop()
    await stopServer()
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k]
      else process.env[k] = savedEnv[k]
    }
  })

  beforeEach(async () => {
    const consoleMod = await import('../src/routes/console.js')
    consoleMod.resetGitHubFetchImpl()
    consoleMod.resetConsoleRateLimits()
    stubRouter.requests.length = 0
    stubRouter.setFailDashboardGet(false)
    stubRouter.setFailGithubTrial(null)
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    if (dnsMock) {
      dnsMock.mock.restore()
      dnsMock = null
    }
    for (const k of ENV_KEYS) delete process.env[k]
    db.prepare("DELETE FROM registration_attempts WHERE url LIKE 'https://pii618-%'").run()
    db.prepare("DELETE FROM protocol_changes WHERE url LIKE 'https://pii618-%'").run()
    db.prepare("DELETE FROM services WHERE url LIKE 'https://pii618-%'").run()
    db.prepare("DELETE FROM domain_claims WHERE domain LIKE 'pii618-%'").run()
  })

  function enableConsoleEnv() {
    process.env.CONSOLE_SESSION_SECRET = TEST_SESSION_SECRET
    process.env.CONSOLE_PUBLIC_URL = 'https://402index.io'
    process.env.GITHUB_OAUTH_CLIENT_ID = TEST_GH_CLIENT_ID
    process.env.GITHUB_OAUTH_CLIENT_SECRET = TEST_GH_CLIENT_SECRET
    process.env.ROUTER_INTERNAL_URL = routerBaseUrl
    process.env.ROUTER_INTERNAL_SECRET = TEST_INTERNAL_SECRET
  }

  async function fetchLoginForm() {
    const res = await fetch(`${baseUrl}/console`)
    assert.equal(res.status, 200)
    const html = await res.text()
    const csrf = extractCsrfToken(html)
    const preauthCookie = extractCookies(res).map.c402_preauth_csrf
    assert.ok(csrf && preauthCookie, 'GET /console must issue preauth CSRF cookie & hidden input')
    return { html, csrf, preauthCookie }
  }

  it('deletes src/services/console-email.js and returns 404 on /console/auth/magic* and /console/waitlist/join', async () => {
    assert.equal(
      existsSync(join(REPO_ROOT, 'src', 'services', 'console-email.js')),
      false,
      'src/services/console-email.js must be deleted'
    )

    enableConsoleEnv()

    const magicGet = await fetch(`${baseUrl}/console/auth/magic?token=abc`)
    assert.equal(magicGet.status, 404)

    const magicPost = await fetch(`${baseUrl}/console/auth/magic`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'email=dev@example.com',
    })
    assert.equal(magicPost.status, 404)

    const magicVerify = await fetch(`${baseUrl}/console/auth/magic/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'token=abc',
    })
    assert.equal(magicVerify.status, 404)

    const waitlistPost = await fetch(`${baseUrl}/console/waitlist/join`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: '',
    })
    assert.equal(waitlistPost.status, 404)
  })

  it('keeps /console 503-gated when CONSOLE_SESSION_SECRET is unset', async () => {
    delete process.env.CONSOLE_SESSION_SECRET
    process.env.ROUTER_INTERNAL_URL = routerBaseUrl
    process.env.ROUTER_INTERNAL_SECRET = TEST_INTERNAL_SECRET

    const res = await fetch(`${baseUrl}/console`)
    assert.equal(res.status, 503)
    assert.match(res.headers.get('cache-control') || '', /no-store/i)
  })

  it('GET /console/auth/github requests scope=read:user only and callback renders 200 no-store with one-time 402a_ + <vk>.<macaroon> (no redirect, no /user/emails, no PII)', async () => {
    enableConsoleEnv()
    const { setGitHubFetchImpl } = await import('../src/routes/console.js')

    const startRes = await fetch(`${baseUrl}/console/auth/github`, { redirect: 'manual' })
    assert.equal(startRes.status, 302)
    const loc = new URL(startRes.headers.get('location'))
    assert.equal(loc.origin, 'https://github.com')
    assert.equal(loc.pathname, '/login/oauth/authorize')
    assert.equal(loc.searchParams.get('scope'), 'read:user')
    assert.ok(!loc.searchParams.get('scope').includes('user:email'))

    const state = loc.searchParams.get('state')
    const stateCookie = extractCookies(startRes).map.c402_oauth_state
    const fetchedUrls = []

    setGitHubFetchImpl(async (url) => {
      const u = String(url)
      fetchedUrls.push(u)
      if (u.includes('login/oauth/access_token')) {
        return new Response(JSON.stringify({ access_token: 'test-gh-ephemeral-token' }), { status: 200 })
      }
      if (u.endsWith('/user')) {
        return new Response(JSON.stringify({
          id: 424242,
          login: 'ephemeral-dev-login',
          email: 'should-never-be-stored@example.com',
          created_at: '2023-01-01T00:00:00Z',
          public_repos: 5,
          public_gists: 1,
          type: 'User',
        }), { status: 200 })
      }
      if (u.endsWith('/user/emails')) {
        throw new Error('/user/emails MUST NOT be fetched')
      }
      throw new Error(`unexpected GitHub URL ${u}`)
    })

    const cbRes = await fetch(
      `${baseUrl}/console/auth/github/callback?code=ghcode123&state=${encodeURIComponent(state)}`,
      {
        headers: { Cookie: cookieHeader({ c402_oauth_state: stateCookie }) },
        redirect: 'manual',
      }
    )

    // MUST render 200 directly with Cache-Control: no-store — NEVER redirect with secrets
    assert.equal(cbRes.status, 200)
    assert.equal(cbRes.headers.get('location'), null)
    assert.match(cbRes.headers.get('cache-control') || '', /no-store/i)
    assert.ok(!fetchedUrls.some((u) => u.includes('/user/emails')))

    // 24h HttpOnly session cookie
    const { raw: setCookies, map: cookies } = extractCookies(cbRes)
    const sessCookieLine = setCookies.find((c) => c.startsWith('c402_session='))
    assert.ok(sessCookieLine, 'must set c402_session cookie')
    assert.match(sessCookieLine, /HttpOnly/i)
    assert.match(sessCookieLine, /Max-Age=86400\b/i)
    assert.ok(cookies.c402_session)

    // Router received POST /internal/accounts/trial/github with zero PII (no email, no github_login)
    const trialReq = stubRouter.requests.find((r) => r.method === 'POST' && r.url === '/internal/accounts/trial/github')
    assert.ok(trialReq, 'callback must call POST /internal/accounts/trial/github')
    assert.equal(trialReq.body.github_id, '424242')
    assert.equal(trialReq.body.email, undefined)
    assert.equal(trialReq.body.github_login, undefined)

    // HTML contains one-time 402a_ token, one-time <vk>.<macaroon>, non-recoverable warning, and NO email/github_login
    const html = await cbRes.text()
    assert.match(html, /402a_[A-Za-z0-9_-]{32,}/)
    assert.match(html, /vk_[0-9a-f]{32}\.[A-Za-z0-9_-]+/)
    assert.match(html, /non-recoverable|cannot be recovered/i)
    assert.ok(!html.includes('ephemeral-dev-login'))
    assert.ok(!html.includes('should-never-be-stored@example.com'))
  })

  it('supports anonymous account creation (POST /console/accounts/create) with CSRF, non-recoverable warning, and 24h session cookie', async () => {
    enableConsoleEnv()
    const login = await fetchLoginForm()
    assert.match(login.html, /action="\/console\/accounts\/create"/)
    assert.match(login.html, /action="\/console\/auth\/token"/)
    assert.match(login.html, /non-recoverable|cannot be recovered/i)

    // Missing CSRF -> 403
    const noCsrf = await fetch(`${baseUrl}/console/accounts/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: '',
      redirect: 'manual',
    })
    assert.equal(noCsrf.status, 403)

    // Valid CSRF -> 200 no-store with one-time 402a_ token + 24h HttpOnly session cookie
    const createRes = await fetch(`${baseUrl}/console/accounts/create`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: cookieHeader({ c402_preauth_csrf: login.preauthCookie }),
      },
      body: `csrf_token=${encodeURIComponent(login.csrf)}`,
      redirect: 'manual',
    })
    assert.equal(createRes.status, 200)
    assert.equal(createRes.headers.get('location'), null)
    assert.match(createRes.headers.get('cache-control') || '', /no-store/i)

    const { raw: setCookies } = extractCookies(createRes)
    const sessLine = setCookies.find((c) => c.startsWith('c402_session='))
    assert.ok(sessLine)
    assert.match(sessLine, /HttpOnly/i)
    assert.match(sessLine, /Max-Age=86400\b/i)

    const createHtml = await createRes.text()
    const tokMatch = /(402a_[A-Za-z0-9_-]{32,})/.exec(createHtml)
    assert.ok(tokMatch, 'created anonymous account page must render one-time 402a_ token')
    assert.match(createHtml, /non-recoverable|cannot be recovered/i)
    assert.ok(!createHtml.includes('undefined'))

    // Even if follow-up dashboard GET fails, one-time 402a_ token is still rendered in 200 no-store
    stubRouter.setFailDashboardGet(true)
    const createFallback = await fetch(`${baseUrl}/console/accounts/create`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: cookieHeader({ c402_preauth_csrf: login.preauthCookie }),
      },
      body: `csrf_token=${encodeURIComponent(login.csrf)}`,
    })
    assert.equal(createFallback.status, 200)
    assert.match(await createFallback.text(), /402a_[A-Za-z0-9_-]{32,}/)
  })

  it('supports Mullvad token-paste login (POST /console/auth/token) with CSRF, bounded IP rate limit, 24h HttpOnly cookie, and session rotation', async () => {
    enableConsoleEnv()
    const login = await fetchLoginForm()

    // Create an anonymous account to obtain a valid 402a_ token
    const createRes = await fetch(`${baseUrl}/console/accounts/create`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: cookieHeader({ c402_preauth_csrf: login.preauthCookie }),
      },
      body: `csrf_token=${encodeURIComponent(login.csrf)}`,
    })
    assert.equal(createRes.status, 200)
    const oldSession = extractCookies(createRes).map.c402_session
    const accountToken = /(402a_[A-Za-z0-9_-]{32,})/.exec(await createRes.text())[1]

    // Missing CSRF -> 403 without consuming IP rate limit
    for (let i = 0; i < 12; i++) {
      const badCsrf = await fetch(`${baseUrl}/console/auth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `account_token=${encodeURIComponent(accountToken)}`,
      })
      assert.equal(badCsrf.status, 403)
    }

    // Invalid token -> 401 and does NOT revoke existing session
    const badTok = await fetch(`${baseUrl}/console/auth/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: cookieHeader({
          c402_preauth_csrf: login.preauthCookie,
          c402_session: oldSession,
        }),
      },
      body: `account_token=402a_invalid_token_value_12345678901234567890&csrf_token=${encodeURIComponent(login.csrf)}`,
      redirect: 'manual',
    })
    assert.equal(badTok.status, 401)
    assert.equal(stubRouter.isSessionRevoked(oldSession), false)

    // Valid token -> 303 /console, sets 24h HttpOnly c402_session, rotates old session
    const okLogin = await fetch(`${baseUrl}/console/auth/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: cookieHeader({
          c402_preauth_csrf: login.preauthCookie,
          c402_session: oldSession,
        }),
      },
      body: `account_token=${encodeURIComponent(accountToken)}&csrf_token=${encodeURIComponent(login.csrf)}`,
      redirect: 'manual',
    })
    assert.equal(okLogin.status, 303)
    assert.equal(okLogin.headers.get('location'), '/console')
    const { raw: okSetCookies, map: okCookies } = extractCookies(okLogin)
    const sessLine = okSetCookies.find((c) => c.startsWith('c402_session='))
    assert.ok(sessLine)
    assert.match(sessLine, /HttpOnly/i)
    assert.match(sessLine, /Max-Age=86400\b/i)
    assert.notEqual(okCookies.c402_session, oldSession)
    assert.equal(stubRouter.isSessionRevoked(oldSession), true)

    // Dashboard renders without email or github_login
    const dashRes = await fetch(`${baseUrl}/console`, {
      headers: { Cookie: `c402_session=${okCookies.c402_session}` },
    })
    assert.equal(dashRes.status, 200)
    const dashHtml = await dashRes.text()
    assert.ok(!dashHtml.includes('Not linked'))
    assert.ok(!dashHtml.includes('Signed in as'))
    assert.ok(!dashHtml.includes('undefined'))

    // Burst triggers bounded IP rate limit (429 + Retry-After)
    let hit429 = false
    for (let i = 0; i < 25; i++) {
      const r = await fetch(`${baseUrl}/console/auth/token`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          Cookie: cookieHeader({ c402_preauth_csrf: login.preauthCookie }),
        },
        body: `account_token=${encodeURIComponent(accountToken)}&csrf_token=${encodeURIComponent(login.csrf)}`,
        redirect: 'manual',
      })
      if (r.status === 429) {
        assert.ok(Number(r.headers.get('retry-after')) >= 1)
        hit429 = true
        break
      }
    }
    assert.equal(hit429, true, 'POST /console/auth/token must enforce bounded IP rate limit')
  })

  it('supports key rotation (POST /console/keys/rotate) with CSRF and renders new one-time token directly in 200 no-store', async () => {
    enableConsoleEnv()
    const login = await fetchLoginForm()

    const createRes = await fetch(`${baseUrl}/console/accounts/create`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: cookieHeader({ c402_preauth_csrf: login.preauthCookie }),
      },
      body: `csrf_token=${encodeURIComponent(login.csrf)}`,
    })
    const sessionCookie = `c402_session=${extractCookies(createRes).map.c402_session}`
    const csrf = extractCsrfToken(await createRes.text())

    // Mint a key first
    const mintRes = await fetch(`${baseUrl}/console/keys/mint`, {
      method: 'POST',
      headers: { Cookie: sessionCookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: `csrf_token=${encodeURIComponent(csrf)}&max_usd_per_run=1.5`,
    })
    assert.equal(mintRes.status, 200)
    const mintHtml = await mintRes.text()
    const oldToken = /(vk_[0-9a-f]{32}\.[A-Za-z0-9_-]+)/.exec(mintHtml)[1]
    const oldVkId = oldToken.split('.')[0]
    assert.match(mintHtml, /action="\/console\/keys\/rotate"/)

    // Missing CSRF -> 403
    const noCsrf = await fetch(`${baseUrl}/console/keys/rotate`, {
      method: 'POST',
      headers: { Cookie: sessionCookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: `vk_id=${encodeURIComponent(oldVkId)}`,
    })
    assert.equal(noCsrf.status, 403)

    // Rotate key -> 200 no-store with new one-time <vk>.<macaroon>
    const rotRes = await fetch(`${baseUrl}/console/keys/rotate`, {
      method: 'POST',
      headers: { Cookie: sessionCookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: `csrf_token=${encodeURIComponent(csrf)}&vk_id=${encodeURIComponent(oldVkId)}`,
      redirect: 'manual',
    })
    assert.equal(rotRes.status, 200)
    assert.equal(rotRes.headers.get('location'), null)
    assert.match(rotRes.headers.get('cache-control') || '', /no-store/i)
    const rotHtml = await rotRes.text()
    const newMatch = /(vk_[0-9a-f]{32}\.[A-Za-z0-9_-]+)/.exec(rotHtml)
    assert.ok(newMatch, 'rotated one-time token must be rendered')
    assert.notEqual(newMatch[1], oldToken)
    assert.notEqual(newMatch[1].split('.')[0], oldVkId)

    // Rotating already-revoked old key returns 404
    const rotAgain = await fetch(`${baseUrl}/console/keys/rotate`, {
      method: 'POST',
      headers: { Cookie: sessionCookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: `csrf_token=${encodeURIComponent(csrf)}&vk_id=${encodeURIComponent(oldVkId)}`,
    })
    assert.equal(rotAgain.status, 404)
  })

  it('redacts 402a_*, beta_*, and TRIAL_DEDUP_PEPPER in sanitizeConsoleSecretText', async () => {
    const { sanitizeConsoleSecretText } = await import('../src/routes/console.js')
    const sampleAcctTok = '402a_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-'
    const sampleBetaTok = 'beta_InviteCode_9876543210-abc'
    const raw = `err token=${sampleAcctTok} invite=${sampleBetaTok} pepper=${TEST_DEDUP_PEPPER}`
    const redacted = sanitizeConsoleSecretText(raw, { TRIAL_DEDUP_PEPPER: TEST_DEDUP_PEPPER })

    assert.equal(redacted.includes(sampleAcctTok), false)
    assert.equal(redacted.includes(sampleBetaTok), false)
    assert.equal(redacted.includes(TEST_DEDUP_PEPPER), false)
    assert.match(redacted, /\[REDACTED\]/)
  })

  it('writes NULL for registration_attempts.ip_address and contact_email on failed registration probe', async () => {
    const { mockPinnedTransport } = await import('./helpers/pinned-transport.js')
    dnsMock = mock.method(dns.promises, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }])
    const targetUrl = 'https://pii618-fail.example.com/v1/paid'

    const transport = mockPinnedTransport(() => ({ status: 200, headers: {}, body: 'OK without 402' }))
    try {
      const res = await fetch(`${baseUrl}/api/v1/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          url: targetUrl,
          name: 'PII Test Endpoint',
          protocol: 'L402',
          contact_email: 'provider-pii@example.com',
        }),
      })
      assert.equal(res.status, 422)
    } finally {
      transport.restore()
    }

    const row = db.prepare('SELECT ip_address, contact_email FROM registration_attempts WHERE url = ?').get(targetUrl)
    assert.ok(row, 'failed registration should still record registration_attempts row')
    assert.equal(row.ip_address, null, 'registration_attempts.ip_address must be NULL')
    assert.equal(row.contact_email, null, 'registration_attempts.contact_email must be NULL')
  })

  it('writes NULL for protocol_changes.contact_email even when verified domain_claims has contact_email', async () => {
    const { detectProtocolChanges } = await import('../src/health/checker.js')
    const domain = 'pii618-pc.example.com'
    const url = `https://${domain}/v1/api`
    const svcId = randomUUID()

    db.prepare(`
      INSERT INTO services (id, name, url, protocol, source, health_status, status, hostname, provider_deleted)
      VALUES (?, 'PII PC Svc', ?, 'L402', 'self-registered', 'healthy', 'active', ?, 0)
    `).run(svcId, url, domain)

    db.prepare(`
      INSERT INTO domain_claims (id, domain, verification_token, status, expires_at, contact_email)
      VALUES (?, ?, 'tok', 'verified', datetime('now', '+30 days'), 'secret-owner@example.com')
    `).run(randomUUID(), domain)

    detectProtocolChanges(url, svcId, 'L402', new Map([['x402', { valid: true, protocol: 'x402' }]]), 402)

    const row = db.prepare('SELECT contact_email FROM protocol_changes WHERE url = ?').get(url)
    assert.ok(row, 'protocol_changes row should be created')
    assert.equal(row.contact_email, null, 'protocol_changes.contact_email must be NULL')
  })

  it('scrubHistoricalPii idempotently nulls historical PII rows on boot and skips gracefully on minimal test fixtures', async () => {
    const { scrubHistoricalPii } = await import('../src/db.js')
    assert.equal(typeof scrubHistoricalPii, 'function')

    // 1. Pre-populated DB with historical PII in both tables
    const mem = new Database(':memory:')
    mem.exec(`
      CREATE TABLE registration_attempts (
        id TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        protocol TEXT NOT NULL,
        contact_email TEXT,
        failure_reason TEXT NOT NULL,
        ip_address TEXT
      );
      CREATE TABLE protocol_changes (
        id TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        hostname TEXT NOT NULL,
        service_id TEXT NOT NULL,
        registered_protocol TEXT NOT NULL,
        detected_protocol TEXT NOT NULL,
        type TEXT NOT NULL,
        contact_email TEXT
      );
    `)
    mem.prepare(`
      INSERT INTO registration_attempts (id, url, protocol, contact_email, failure_reason, ip_address)
      VALUES ('r1', 'https://a.example/1', 'L402', 'old@example.com', 'err', '203.0.113.5'),
             ('r2', 'https://a.example/2', 'L402', NULL, 'err', '198.51.100.9')
    `).run()
    mem.prepare(`
      INSERT INTO protocol_changes (id, url, hostname, service_id, registered_protocol, detected_protocol, type, contact_email)
      VALUES ('p1', 'https://a.example/1', 'a.example', 's1', 'L402', 'x402', 'addition', 'owner@example.com')
    `).run()

    const first = scrubHistoricalPii(mem)
    assert.equal(first.registrationAttemptsScrubbed, 2)
    assert.equal(first.protocolChangesScrubbed, 1)

    const regRows = mem.prepare('SELECT ip_address, contact_email FROM registration_attempts').all()
    for (const r of regRows) {
      assert.equal(r.ip_address, null)
      assert.equal(r.contact_email, null)
    }
    const pcRow = mem.prepare('SELECT contact_email FROM protocol_changes WHERE id = ?').get('p1')
    assert.equal(pcRow.contact_email, null)

    // Idempotent second run does zero writes
    const second = scrubHistoricalPii(mem)
    assert.equal(second.registrationAttemptsScrubbed, 0)
    assert.equal(second.protocolChangesScrubbed, 0)
    mem.close()

    // 2. Minimal fixture missing both tables -> skips gracefully without throwing
    const emptyMem = new Database(':memory:')
    const emptyRes = scrubHistoricalPii(emptyMem)
    assert.equal(emptyRes.registrationAttemptsScrubbed, 0)
    assert.equal(emptyRes.protocolChangesScrubbed, 0)
    emptyMem.close()

    // 3. Minimal fixture with registration_attempts missing ip_address/contact_email columns -> skips gracefully
    const minimalMem = new Database(':memory:')
    minimalMem.exec(`
      CREATE TABLE registration_attempts (
        id TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        protocol TEXT NOT NULL,
        failure_reason TEXT NOT NULL
      );
      CREATE TABLE protocol_changes (
        id TEXT PRIMARY KEY,
        url TEXT NOT NULL
      );
    `)
    const minRes = scrubHistoricalPii(minimalMem)
    assert.equal(minRes.registrationAttemptsScrubbed, 0)
    assert.equal(minRes.protocolChangesScrubbed, 0)
    minimalMem.close()
  })

  it('[api] stdout logs omit raw client IP (no ip= field)', async () => {
    const logged = []
    const origLog = console.log
    console.log = (...args) => {
      logged.push(args.map(String).join(' '))
    }
    try {
      const res = await fetch(`${baseUrl}/api/v1/health`)
      assert.equal(res.status, 200)
      const apiLine = logged.find((line) => line.startsWith('[api] GET /api/v1/health '))
      assert.ok(apiLine, 'expected [api] request log line')
      assert.ok(!/\bip=/.test(apiLine), `[api] log must omit ip= field, got: ${apiLine}`)
      assert.ok(!apiLine.includes('127.0.0.1'), `[api] log must not contain client IP, got: ${apiLine}`)
    } finally {
      console.log = origLog
    }
  })
})
