import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { startServer, stopServer } from './helpers/server.js'

const TEST_INTERNAL_SECRET = 'test-track2a-internal-secret'
const TEST_SESSION_SECRET = 'test-track2a-session-secret'
const TEST_GH_CLIENT_ID = 'test-track2a-gh-client-id'
const TEST_GH_CLIENT_SECRET = 'test-track2a-gh-client-secret'
const TEST_RESEND_KEY = 'test-general-resend-key'
const TEST_AUTH_RESEND_KEY = 'test-auth-only-resend-key'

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

function createStubRouter({ internalSecret }) {
  const accountsById = new Map()
  const accountsByTokenHash = new Map()
  const sessionsByHash = new Map()
  const keysByVkId = new Map()
  const requests = []

  let failDashboardGet = false
  let failGithubTrialStatus = null
  let failTokenAuthStatus = null

  function createSession(accountId) {
    const token = randomBytes(24).toString('base64url')
    const hash = sha256Hex(token)
    sessionsByHash.set(hash, { account_id: accountId, revoked: false })
    return { token, created_at_ms: Date.now(), expires_at_ms: Date.now() + 86_400_000 }
  }

  function createAccount() {
    const accountId = `acct_${randomBytes(16).toString('hex')}`
    const accountToken = `402a_${randomBytes(32).toString('base64url')}`
    const acct = {
      account_id: accountId,
      stripe_customer_id: null,
      frozen_at_ms: null,
      frozen_reason: null,
      created_at_ms: Date.now(),
      updated_at_ms: Date.now(),
    }
    accountsById.set(accountId, acct)
    accountsByTokenHash.set(sha256Hex(accountToken), acct)
    return { acct, accountToken }
  }

  function sendJson(res, status, payload) {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify(payload))
  }

  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw.trim() ? JSON.parse(raw) : {}
      const pathname = new URL(req.url, 'http://127.0.0.1').pathname
      requests.push({ method: req.method, url: req.url, body })

      if (req.method === 'OPTIONS' && (pathname === '/mcp' || pathname === '/v1/discover')) {
        res.writeHead(204, {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
          'access-control-max-age': '86400',
          'cache-control': 'no-store',
        })
        return res.end()
      }

      if (req.headers.authorization !== `Bearer ${internalSecret}`) {
        return sendJson(res, 401, { ok: false, error: 'Unauthorized' })
      }

      if (req.method === 'POST' && pathname === '/internal/sessions/resolve') {
        const s = sessionsByHash.get(sha256Hex(body.session_token || ''))
        if (!s || s.revoked) return sendJson(res, 401, { ok: false, error: 'Invalid session' })
        const account = accountsById.get(s.account_id)
        return sendJson(res, 200, {
          ok: true,
          account,
          balance: {
            account_id: account.account_id,
            paid_micros: 0,
            trial_paid_micros: 0,
            trial_zero_cogs_micros: 0,
            total_micros: 0,
          },
          session: { created_at_ms: Date.now(), expires_at_ms: Date.now() + 86_400_000 },
        })
      }

      if (req.method === 'POST' && pathname === '/internal/sessions/revoke') {
        const s = sessionsByHash.get(sha256Hex(body.session_token || ''))
        if (s) s.revoked = true
        return sendJson(res, 200, { ok: true, revoked: Boolean(s) })
      }

      if (req.method === 'POST' && pathname === '/internal/accounts/create') {
        const { acct, accountToken } = createAccount()
        return sendJson(res, 200, {
          ok: true,
          account: acct,
          account_token: accountToken,
          session: createSession(acct.account_id),
          balance: {
            account_id: acct.account_id,
            paid_micros: 0,
            trial_paid_micros: 0,
            trial_zero_cogs_micros: 0,
            total_micros: 0,
          },
        })
      }

      if (req.method === 'POST' && pathname === '/internal/accounts/auth/token') {
        if (failTokenAuthStatus) {
          return sendJson(res, failTokenAuthStatus, { ok: false, error: 'Token auth failed' })
        }
        const acct = accountsByTokenHash.get(sha256Hex(body.account_token || ''))
        if (!acct) return sendJson(res, 401, { ok: false, error: 'Invalid account token' })
        return sendJson(res, 200, { ok: true, account: acct, session: createSession(acct.account_id) })
      }

      if (req.method === 'POST' && pathname === '/internal/accounts/trial/github') {
        if (failGithubTrialStatus) {
          return sendJson(res, failGithubTrialStatus, { ok: false, error: 'GitHub trial failed' })
        }
        const { acct, accountToken } = createAccount()
        const vkId = `vk_${randomBytes(16).toString('hex')}`
        const keyToken = `${vkId}.${randomBytes(24).toString('base64url')}`
        keysByVkId.set(vkId, { vk_id: vkId, principal: acct.account_id, revoked_at: null })
        return sendJson(res, 200, {
          ok: true,
          granted: true,
          account: acct,
          account_token: accountToken,
          key: { vk_id: vkId, token: keyToken, principal: acct.account_id },
          session: createSession(acct.account_id),
          balance: {
            account_id: acct.account_id,
            paid_micros: 0,
            trial_paid_micros: 250_000,
            trial_zero_cogs_micros: 750_000,
            total_micros: 1_000_000,
          },
        })
      }

      const acctDashMatch = /^\/internal\/accounts\/(acct_[0-9a-f]{32})$/.exec(pathname)
      if (req.method === 'GET' && acctDashMatch) {
        if (failDashboardGet) {
          return sendJson(res, 502, { ok: false, error: 'Transient dashboard DB failure' })
        }
        const account = accountsById.get(acctDashMatch[1])
        if (!account) return sendJson(res, 404, { ok: false, error: 'Not found' })
        return sendJson(res, 200, {
          ok: true,
          account,
          balance: {
            account_id: account.account_id,
            paid_micros: 0,
            trial_paid_micros: 0,
            trial_zero_cogs_micros: 0,
            total_micros: 0,
          },
          trial: null,
          billing: null,
          stripe_live_billing_enabled: false,
          keys: [],
          history: [],
        })
      }

      const mintMatch = /^\/internal\/accounts\/(acct_[0-9a-f]{32})\/keys$/.exec(pathname)
      if (req.method === 'POST' && mintMatch) {
        const vkId = `vk_${randomBytes(16).toString('hex')}`
        const token = `${vkId}.${randomBytes(24).toString('base64url')}`
        keysByVkId.set(vkId, { vk_id: vkId, principal: mintMatch[1], revoked_at: null })
        return sendJson(res, 200, { ok: true, vk_id: vkId, token, principal: mintMatch[1] })
      }

      const attenMatch = /^\/internal\/accounts\/(acct_[0-9a-f]{32})\/keys\/attenuate$/.exec(pathname)
      if (req.method === 'POST' && attenMatch) {
        const vkId = String(body.token || '').split('.')[0] || `vk_${randomBytes(16).toString('hex')}`
        const token = `${vkId}.${randomBytes(24).toString('base64url')}`
        return sendJson(res, 200, { ok: true, vk_id: vkId, token })
      }

      const rotateMatch = /^\/internal\/accounts\/(acct_[0-9a-f]{32})\/keys\/([^/]+)\/rotate$/.exec(pathname)
      if (req.method === 'POST' && rotateMatch) {
        const [, accountId, oldVkId] = rotateMatch
        const newVkId = `vk_${randomBytes(16).toString('hex')}`
        const token = `${newVkId}.${randomBytes(24).toString('base64url')}`
        keysByVkId.set(newVkId, { vk_id: newVkId, principal: accountId, revoked_at: null })
        return sendJson(res, 200, { ok: true, rotated_from_vk_id: oldVkId, vk_id: newVkId, token, principal: accountId })
      }

      return sendJson(res, 404, { ok: false, error: `Unhandled ${req.method} ${pathname}` })
    })
  })

  return {
    requests,
    setFailDashboardGet: (v) => { failDashboardGet = v },
    setFailGithubTrialStatus: (v) => { failGithubTrialStatus = v },
    setFailTokenAuthStatus: (v) => { failTokenAuthStatus = v },
    isSessionRevoked: (token) => sessionsByHash.get(sha256Hex(token))?.revoked === true,
    start: () => new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`))
    }),
    stop: () => new Promise((resolve) => {
      server.closeAllConnections?.()
      server.close(resolve)
    }),
  }
}

describe('Track 2A: 402index /.well-known RFC 9728, device CORS, /console auth hardening & notify Resend isolation', () => {
  let baseUrl
  let stubRouter
  let routerBaseUrl
  const savedEnv = {}

  const ENV_KEYS = [
    'CONSOLE_SESSION_SECRET',
    'CONSOLE_PUBLIC_URL',
    'GITHUB_OAUTH_CLIENT_ID',
    'GITHUB_OAUTH_CLIENT_SECRET',
    'ROUTER_INTERNAL_URL',
    'ROUTER_INTERNAL_SECRET',
    'RESEND_API_KEY',
    'AUTH_RESEND_API_KEY',
    'NOTIFY_FROM',
    'NOTIFY_REGISTRATIONS_ENABLED',
  ]

  before(async () => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
    for (const k of ENV_KEYS) delete process.env[k]
    baseUrl = await startServer()
    stubRouter = createStubRouter({ internalSecret: TEST_INTERNAL_SECRET })
    routerBaseUrl = await stubRouter.start()
  })

  after(async () => {
    const consoleMod = await import('../src/routes/console.js').catch(() => null)
    consoleMod?.resetGitHubFetchImpl?.()
    consoleMod?.resetConsoleRateLimits?.()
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
    stubRouter.setFailGithubTrialStatus(null)
    stubRouter.setFailTokenAuthStatus(null)
  })

  afterEach(() => {
    for (const k of ENV_KEYS) delete process.env[k]
  })

  function enableConsoleEnv() {
    process.env.CONSOLE_SESSION_SECRET = TEST_SESSION_SECRET
    process.env.CONSOLE_PUBLIC_URL = 'https://402index.io'
    process.env.GITHUB_OAUTH_CLIENT_ID = TEST_GH_CLIENT_ID
    process.env.GITHUB_OAUTH_CLIENT_SECRET = TEST_GH_CLIENT_SECRET
    process.env.ROUTER_INTERNAL_URL = routerBaseUrl
    process.env.ROUTER_INTERNAL_SECRET = TEST_INTERNAL_SECRET
  }

  async function fetchLoginCsrf() {
    const res = await fetch(`${baseUrl}/console`)
    assert.equal(res.status, 200)
    const html = await res.text()
    const token = extractCsrfToken(html)
    const cookies = extractCookies(res).map
    return { token, cookies, html }
  }

  async function createSignedInAccount() {
    const login = await fetchLoginCsrf()
    assert.ok(login.token && login.cookies.c402_preauth_csrf)
    const createRes = await fetch(`${baseUrl}/console/accounts/create`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: cookieHeader({ c402_preauth_csrf: login.cookies.c402_preauth_csrf }),
      },
      body: `csrf_token=${encodeURIComponent(login.token)}`,
      redirect: 'manual',
    })
    assert.equal(createRes.status, 200)
    const sessionToken = extractCookies(createRes).map.c402_session
    const html = await createRes.text()
    const accountToken = /(402a_[A-Za-z0-9_-]{32,})/.exec(html)[1]
    return { sessionToken, accountToken, csrf: extractCsrfToken(html), login }
  }

  it('serves RFC 9728 JSON on /.well-known/oauth-protected-resource{,/mcp} with CORS & CORP cross-origin, and compact JSON 404 on unknown /.well-known/*', async () => {
    for (const path of [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
    ]) {
      const res = await fetch(`${baseUrl}${path}`)
      assert.equal(res.status, 200)
      assert.equal(res.headers.get('cache-control'), 'public, max-age=3600')
      assert.equal(res.headers.get('access-control-allow-origin'), '*')
      assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin')
      assert.deepEqual(await res.json(), {
        resource: 'https://402index.io/mcp',
        bearer_methods_supported: ['header'],
        resource_documentation: 'https://402index.io/api-docs',
        scopes_supported: ['discover', 'invoke', 'account:read', 'receipts:read'],
      })

      const head = await fetch(`${baseUrl}${path}`, { method: 'HEAD' })
      assert.equal(head.status, 200)
      assert.equal(head.headers.get('cross-origin-resource-policy'), 'cross-origin')

      const opt = await fetch(`${baseUrl}${path}`, { method: 'OPTIONS' })
      assert.equal(opt.status, 204)
      assert.equal(opt.headers.get('access-control-max-age'), '86400')
      assert.equal(opt.headers.get('access-control-allow-origin'), '*')
      assert.equal(opt.headers.get('cross-origin-resource-policy'), 'cross-origin')
    }

    const unknown = await fetch(`${baseUrl}/.well-known/unknown`)
    assert.equal(unknown.status, 404)
    assert.match(unknown.headers.get('content-type') || '', /application\/json/i)
    assert.equal(unknown.headers.get('cache-control'), 'no-store')
    assert.equal(unknown.headers.get('access-control-allow-origin'), '*')
    assert.equal(unknown.headers.get('cross-origin-resource-policy'), 'cross-origin')
    const rawText = await unknown.text()
    assert.ok(Buffer.byteLength(rawText, 'utf8') < 200)
    assert.deepEqual(JSON.parse(rawText), { error: 'Not found' })
  })

  it('handles OPTIONS /v1/auth/device/{start,poll} with 204 + CORS + CORP cross-origin, and 405 has Allow: POST, OPTIONS', async () => {
    for (const path of ['/v1/auth/device/start', '/v1/auth/device/poll']) {
      const opt = await fetch(`${baseUrl}${path}`, { method: 'OPTIONS' })
      assert.equal(opt.status, 204)
      assert.equal(opt.headers.get('access-control-allow-origin'), '*')
      assert.equal(opt.headers.get('access-control-allow-methods'), 'POST, OPTIONS')
      assert.equal(opt.headers.get('access-control-allow-headers'), 'Authorization, Content-Type')
      assert.equal(opt.headers.get('access-control-expose-headers'), 'Retry-After')
      assert.equal(opt.headers.get('access-control-max-age'), '86400')
      assert.equal(opt.headers.get('cross-origin-resource-policy'), 'cross-origin')
    }

    const getRes = await fetch(`${baseUrl}/v1/auth/device/start`)
    assert.equal(getRes.status, 405)
    assert.equal(getRes.headers.get('allow'), 'POST, OPTIONS')
    assert.equal(getRes.headers.get('access-control-allow-origin'), '*')
    assert.equal(getRes.headers.get('cross-origin-resource-policy'), 'cross-origin')

    process.env.ROUTER_INTERNAL_URL = routerBaseUrl
    process.env.ROUTER_INTERNAL_SECRET = TEST_INTERNAL_SECRET
    for (const path of ['/mcp', '/v1/discover']) {
      const proxiedOpt = await fetch(`${baseUrl}${path}`, { method: 'OPTIONS' })
      assert.equal(proxiedOpt.status, 204, `proxied OPTIONS ${path} expected 204`)
      assert.equal(proxiedOpt.headers.get('access-control-allow-origin'), '*')
      assert.equal(proxiedOpt.headers.get('cross-origin-resource-policy'), 'cross-origin')
    }
  })

  it('POST /console/auth/token enforces signed pre-auth CSRF without consuming IP rate limit and includes retry csrf_token on error re-renders', async () => {
    enableConsoleEnv()
    const created = await createSignedInAccount()

    // 12 requests without CSRF token -> all 403, ZERO rate-limit consumption
    for (let i = 0; i < 12; i++) {
      const bad = await fetch(`${baseUrl}/console/auth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `account_token=${encodeURIComponent(created.accountToken)}`,
      })
      assert.equal(bad.status, 403)
      const html = await bad.text()
      assert.ok(extractCsrfToken(html), '403 re-render must include csrf_token')
    }

    const login = created.login

    // 400 error re-render includes valid csrf_token allowing immediate retry
    const emptyTok = await fetch(`${baseUrl}/console/auth/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: cookieHeader({ c402_preauth_csrf: login.cookies.c402_preauth_csrf }),
      },
      body: `account_token=&csrf_token=${encodeURIComponent(login.token)}`,
    })
    assert.equal(emptyTok.status, 400)
    const retryCsrf = extractCsrfToken(await emptyTok.text())
    assert.ok(retryCsrf)

    // 502 error re-render includes csrf_token and preserves existing session
    stubRouter.setFailTokenAuthStatus(500)
    const fail502 = await fetch(`${baseUrl}/console/auth/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: cookieHeader({
          c402_preauth_csrf: login.cookies.c402_preauth_csrf,
          c402_session: created.sessionToken,
        }),
      },
      body: `account_token=${encodeURIComponent(created.accountToken)}&csrf_token=${encodeURIComponent(retryCsrf)}`,
    })
    assert.equal(fail502.status, 502)
    assert.equal(stubRouter.isSessionRevoked(created.sessionToken), false)
    const retryCsrf2 = extractCsrfToken(await fail502.text())
    assert.ok(retryCsrf2)
    stubRouter.setFailTokenAuthStatus(null)

    // Retry succeeds with 303 and revokes old session AFTER auth succeeds
    const reqIdxBefore = stubRouter.requests.length
    const ok = await fetch(`${baseUrl}/console/auth/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: cookieHeader({
          c402_preauth_csrf: login.cookies.c402_preauth_csrf,
          c402_session: created.sessionToken,
        }),
      },
      body: `account_token=${encodeURIComponent(created.accountToken)}&csrf_token=${encodeURIComponent(retryCsrf2)}`,
      redirect: 'manual',
    })
    assert.equal(ok.status, 303)
    assert.equal(stubRouter.isSessionRevoked(created.sessionToken), true)
    const seqUrls = stubRouter.requests.slice(reqIdxBefore).map((r) => r.url)
    const authIdx = seqUrls.indexOf('/internal/accounts/auth/token')
    const revokeIdx = seqUrls.indexOf('/internal/sessions/revoke')
    assert.ok(authIdx !== -1 && revokeIdx > authIdx, 'revoke must happen AFTER token auth succeeds')
  })

  it('failed GitHub callback (409/502) preserves existing session; successful GitHub callback revokes old session AFTER trial/github succeeds', async () => {
    enableConsoleEnv()
    const { setGitHubFetchImpl } = await import('../src/routes/console.js')
    const existing = await createSignedInAccount()

    const mockGhOk = () => {
      setGitHubFetchImpl(async (url) => {
        const u = String(url)
        if (u.includes('access_token')) {
          return new Response(JSON.stringify({ access_token: 'test-gh-tok' }), { status: 200 })
        }
        if (u.endsWith('/user')) {
          return new Response(JSON.stringify({
            id: 5551,
            login: 'ghdev',
            created_at: '2023-01-01T00:00:00Z',
            public_repos: 2,
            public_gists: 0,
            type: 'User',
          }), { status: 200 })
        }
        throw new Error(`unexpected ${u}`)
      })
    }

    for (const failStatus of [409, 502]) {
      mockGhOk()
      stubRouter.setFailGithubTrialStatus(failStatus)
      const start = await fetch(`${baseUrl}/console/auth/github`, { redirect: 'manual' })
      const state = new URL(start.headers.get('location')).searchParams.get('state')
      const stateCookie = extractCookies(start).map.c402_oauth_state
      const cb = await fetch(
        `${baseUrl}/console/auth/github/callback?code=c1&state=${encodeURIComponent(state)}`,
        {
          headers: {
            Cookie: cookieHeader({
              c402_session: existing.sessionToken,
              c402_oauth_state: stateCookie,
            }),
          },
          redirect: 'manual',
        }
      )
      assert.equal(cb.status, failStatus)
      assert.equal(stubRouter.isSessionRevoked(existing.sessionToken), false)
    }

    stubRouter.setFailGithubTrialStatus(null)
    mockGhOk()
    const startOk = await fetch(`${baseUrl}/console/auth/github`, { redirect: 'manual' })
    const stateOk = new URL(startOk.headers.get('location')).searchParams.get('state')
    const stateCookieOk = extractCookies(startOk).map.c402_oauth_state
    const reqIdxBefore = stubRouter.requests.length
    const cbOk = await fetch(
      `${baseUrl}/console/auth/github/callback?code=c2&state=${encodeURIComponent(stateOk)}`,
      {
        headers: {
          Cookie: cookieHeader({
            c402_session: existing.sessionToken,
            c402_oauth_state: stateCookieOk,
          }),
        },
        redirect: 'manual',
      }
    )
    assert.equal(cbOk.status, 200)
    assert.equal(stubRouter.isSessionRevoked(existing.sessionToken), true)
    const seqUrls = stubRouter.requests.slice(reqIdxBefore).map((r) => r.url)
    const trialIdx = seqUrls.indexOf('/internal/accounts/trial/github')
    const revokeIdx = seqUrls.indexOf('/internal/sessions/revoke')
    assert.ok(trialIdx !== -1 && revokeIdx > trialIdx, 'revoke must happen AFTER trial/github succeeds')
  })

  it('POST /console/keys/mint, /keys/attenuate, and /keys/rotate preserve one-time token (HTTP 200) when follow-up dashboard refresh fails with 502', async () => {
    enableConsoleEnv()
    const user = await createSignedInAccount()

    stubRouter.setFailDashboardGet(true)

    const mintRes = await fetch(`${baseUrl}/console/keys/mint`, {
      method: 'POST',
      headers: {
        Cookie: `c402_session=${user.sessionToken}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: `csrf_token=${encodeURIComponent(user.csrf)}&max_usd_per_run=1.0`,
    })
    assert.equal(mintRes.status, 200)
    const mintHtml = await mintRes.text()
    const mintedMatch = /(vk_[0-9a-f]{32}\.[A-Za-z0-9_-]+)/.exec(mintHtml)
    assert.ok(mintedMatch, 'minted one-time token must be displayed even if dashboard refresh fails')

    const attenRes = await fetch(`${baseUrl}/console/keys/attenuate`, {
      method: 'POST',
      headers: {
        Cookie: `c402_session=${user.sessionToken}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: `csrf_token=${encodeURIComponent(user.csrf)}&token=${encodeURIComponent(mintedMatch[1])}&max_usd_per_run=0.5`,
    })
    assert.equal(attenRes.status, 200)
    const attenHtml = await attenRes.text()
    const attenMatch = /(vk_[0-9a-f]{32}\.[A-Za-z0-9_-]+)/.exec(attenHtml)
    assert.ok(attenMatch, 'attenuated one-time token must be displayed even if dashboard refresh fails')

    const rotRes = await fetch(`${baseUrl}/console/keys/rotate`, {
      method: 'POST',
      headers: {
        Cookie: `c402_session=${user.sessionToken}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: `csrf_token=${encodeURIComponent(user.csrf)}&vk_id=${encodeURIComponent(mintedMatch[1].split('.')[0])}`,
    })
    assert.equal(rotRes.status, 200)
    const rotHtml = await rotRes.text()
    const rotMatch = /(vk_[0-9a-f]{32}\.[A-Za-z0-9_-]+)/.exec(rotHtml)
    assert.ok(rotMatch, 'rotated one-time token must be displayed even if dashboard refresh fails')
  })

  it('sanitizeConsoleSecretText redacts AUTH_RESEND_API_KEY while notify.js continues using RESEND_API_KEY exclusively', async () => {
    const { sanitizeConsoleSecretText } = await import('../src/routes/console.js')
    const { sendRegistrationNotification, resetNotifyState } = await import('../src/services/notify.js')

    const origFetch = globalThis.fetch
    const authHeaders = []
    globalThis.fetch = async (url, init = {}) => {
      if (String(url) === 'https://api.resend.com/emails') {
        authHeaders.push(init.headers?.Authorization || init.headers?.authorization)
        return new Response(JSON.stringify({ id: 'resend_ok' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return origFetch(url, init)
    }

    try {
      const redacted = sanitizeConsoleSecretText(
        `leak=${TEST_AUTH_RESEND_KEY}`,
        { AUTH_RESEND_API_KEY: TEST_AUTH_RESEND_KEY }
      )
      assert.equal(redacted.includes(TEST_AUTH_RESEND_KEY), false)
      assert.ok(redacted.includes('[REDACTED]'))

      resetNotifyState()
      process.env.AUTH_RESEND_API_KEY = TEST_AUTH_RESEND_KEY
      process.env.RESEND_API_KEY = TEST_RESEND_KEY
      await sendRegistrationNotification({
        name: 'Test Svc',
        url: 'https://svc.example.com/api',
        protocol: 'L402',
      })
      assert.equal(authHeaders[0], `Bearer ${TEST_RESEND_KEY}`)
    } finally {
      globalThis.fetch = origFetch
      resetNotifyState()
    }
  })

  it('proxies exact /.well-known/402index-receipt-keys.json to real createRouterApp under ROUTER_ALLOWED_HOSTS and enforces 405/404/header-stripping/rate-limit/fail-closed', async (t) => {
    const { existsSync, mkdtempSync, rmSync } = await import('node:fs')
    const { dirname, join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const { fileURLToPath, pathToFileURL } = await import('node:url')
    const { generateKeyPairSync } = await import('node:crypto')
    const express = (await import('express')).default
    const { createReceiptKeysProxy } = await import('../src/routes/router-proxy.js')

    // 1. Missing ROUTER_INTERNAL_URL -> 503 with Cache-Control: no-store + CORS + CORP
    delete process.env.ROUTER_INTERNAL_URL
    const unconf = await fetch(`${baseUrl}/.well-known/402index-receipt-keys.json`)
    assert.equal(unconf.status, 503)
    assert.equal(unconf.headers.get('cache-control'), 'no-store')
    assert.equal(unconf.headers.get('access-control-allow-origin'), '*')
    assert.equal(unconf.headers.get('cross-origin-resource-policy'), 'cross-origin')

    // 2. Method rejection (POST -> 405) & non-exact path rejection (trailing slash / casing / subpath -> 404)
    const postRes = await fetch(`${baseUrl}/.well-known/402index-receipt-keys.json`, { method: 'POST' })
    assert.equal(postRes.status, 405)
    assert.equal(postRes.headers.get('allow'), 'GET, HEAD, OPTIONS')
    assert.equal(postRes.headers.get('cache-control'), 'no-store')
    assert.equal(postRes.headers.get('access-control-allow-origin'), '*')
    assert.equal(postRes.headers.get('cross-origin-resource-policy'), 'cross-origin')
    assert.deepEqual(await postRes.json(), { ok: false, error: 'Method Not Allowed' })

    for (const badPath of [
      '/.well-known/402index-receipt-keys.json/',
      '/.well-known/402INDEX-RECEIPT-KEYS.JSON',
      '/.well-known/402index-receipt-keys.json/extra',
    ]) {
      const r404 = await fetch(`${baseUrl}${badPath}`)
      assert.equal(r404.status, 404, `expected 404 for ${badPath}`)
      assert.equal(r404.headers.get('cache-control'), 'no-store')
      assert.deepEqual(await r404.json(), { error: 'Not found' })
    }

    // 3. Header stripping + Bearer does NOT promote rate limit + upstream 502 & 504 fail closed (no-store)
    const observedHeaders = []
    const observedPaths = []
    let hangUpstream = false
    const mockUpstream = http.createServer((req, res) => {
      observedHeaders.push(req.headers)
      observedPaths.push(req.url)
      if (hangUpstream) return // let proxy timeout
      res.writeHead(200, {
        'content-type': 'application/json',
        'cache-control': 'public, max-age=60, stale-while-revalidate=300',
        'access-control-allow-methods': 'GET, HEAD, OPTIONS',
      })
      res.end(JSON.stringify({ keys: [], latest_sth: null }))
    })
    await new Promise((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve))
    const mockPort = mockUpstream.address().port
    t.after(() => new Promise((resolve) => {
      mockUpstream.closeAllConnections?.()
      mockUpstream.close(resolve)
    }))

    const isoApp = express()
    const isoProxy = createReceiptKeysProxy({
      rateLimit: { maxRequests: 2, windowMs: 60_000 },
      timeoutMs: 120,
      env: {
        ROUTER_INTERNAL_URL: `http://127.0.0.1:${mockPort}`,
        ROUTER_INTERNAL_SECRET: TEST_INTERNAL_SECRET,
      },
    })
    isoApp.all('/.well-known/402index-receipt-keys.json', isoProxy)
    const isoSrv = await new Promise((resolve) => {
      const s = isoApp.listen(0, '127.0.0.1', () => resolve(s))
    })
    const isoBase = `http://127.0.0.1:${isoSrv.address().port}`
    t.after(() => new Promise((resolve) => isoSrv.close(resolve)))

    // Send sensitive headers + query string + Bearer token; verify stripped and rate limit not promoted
    const r1 = await fetch(`${isoBase}/.well-known/402index-receipt-keys.json?foo=bar`, {
      headers: {
        Authorization: 'Bearer 402a_secret_should_strip',
        'Payment-Signature': 'sig_should_strip',
        Cookie: 'c402_session=should_strip',
        'User-Agent': 'zero-trust-test/1.0',
      },
    })
    assert.equal(r1.status, 200)
    assert.equal(observedPaths[0], '/.well-known/402index-receipt-keys.json', 'query string must be dropped')
    assert.equal(observedHeaders[0].authorization, undefined, 'Authorization must be stripped')
    assert.equal(observedHeaders[0]['payment-signature'], undefined, 'Payment-Signature must be stripped')
    assert.equal(observedHeaders[0].cookie, undefined, 'Cookie must be stripped')
    assert.equal(observedHeaders[0]['x-402-internal-proxy-secret'], TEST_INTERNAL_SECRET)
    assert.equal(observedHeaders[0]['user-agent'], 'zero-trust-test/1.0')

    // 2nd request with Bearer succeeds, 3rd with Bearer MUST hit 429 (Bearer never promotes tier!)
    const r2 = await fetch(`${isoBase}/.well-known/402index-receipt-keys.json`, {
      headers: { Authorization: 'Bearer 402a_secret_should_strip' },
    })
    assert.equal(r2.status, 200)
    const r3 = await fetch(`${isoBase}/.well-known/402index-receipt-keys.json`, {
      headers: { Authorization: 'Bearer 402a_secret_should_strip' },
    })
    assert.equal(r3.status, 429)
    assert.equal(r3.headers.get('cache-control'), 'no-store')
    assert.ok(Number(r3.headers.get('retry-after')) >= 1)

    // Upstream timeout -> 504 with Cache-Control: no-store
    isoProxy.resetRateLimits()
    hangUpstream = true
    const rTimeout = await fetch(`${isoBase}/.well-known/402index-receipt-keys.json`)
    assert.equal(rTimeout.status, 504)
    assert.equal(rTimeout.headers.get('cache-control'), 'no-store')
    assert.equal(rTimeout.headers.get('access-control-allow-origin'), '*')
    assert.equal(rTimeout.headers.get('cross-origin-resource-policy'), 'cross-origin')

    // Upstream unreachable -> 502 with Cache-Control: no-store
    const closedSrv = http.createServer()
    await new Promise((resolve) => closedSrv.listen(0, '127.0.0.1', resolve))
    const deadPort = closedSrv.address().port
    await new Promise((resolve) => closedSrv.close(resolve))
    process.env.ROUTER_INTERNAL_URL = `http://127.0.0.1:${deadPort}`
    process.env.ROUTER_INTERNAL_SECRET = TEST_INTERNAL_SECRET
    const r502 = await fetch(`${baseUrl}/.well-known/402index-receipt-keys.json`)
    assert.equal(r502.status, 502)
    assert.equal(r502.headers.get('cache-control'), 'no-store')
    assert.equal(r502.headers.get('access-control-allow-origin'), '*')
    assert.equal(r502.headers.get('cross-origin-resource-policy'), 'cross-origin')

    // 4. End-to-end real 402index app -> real createRouterApp with ROUTER_ALLOWED_HOSTS set
    const testDir = dirname(fileURLToPath(import.meta.url))
    const routerDistIndex = join(testDir, '..', 'router', 'dist', 'index.js')
    if (!existsSync(routerDistIndex)) {
      return
    }
    const { createRouterApp } = await import(pathToFileURL(routerDistIndex).href)
    const { loadConfig } = await import(pathToFileURL(join(testDir, '..', 'router', 'dist', 'config.js')).href)
    const { privateKey } = generateKeyPairSync('ed25519')
    const signingKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const dataDir = mkdtempSync(join(tmpdir(), 'wellknown-keys-e2e-'))
    const cfg = loadConfig({
      ROUTER_STATE_KEY: 'cd'.repeat(32),
      ROUTER_DATA_DIR: dataDir,
      ROUTER_AUTH_MODE: 'required',
      ROUTER_ALLOWED_HOSTS: 'router.402index.io',
      ROUTER_INTERNAL_SECRET: TEST_INTERNAL_SECRET,
      ROUTER_RECEIPTS_ENABLED: 'true',
      ROUTER_RECEIPT_SIGNING_KEY: signingKeyPem,
      SETTLEMENT_ADAPTER: 'mock',
    })
    const realRouter = createRouterApp(cfg)
    realRouter.receiptStore.append({
      buyer_vk_id: 'vk_e2e_wellknown',
      charged_usd: 0.01,
      delivered: true,
      latency_ms: 25,
      ledger_id: 1,
      loss_sats: 0,
      rail: 'l402',
      refund_reason: null,
      resolved_at: '2026-12-30 00:00:00',
      service_id: 'svc-wk-e2e',
      tool_schema_hash: 'aa'.repeat(32),
      upstream: 'https://e2e.example.com/api',
      upstream_payment_proof: 'bb'.repeat(32),
    })
    const realRouterSrv = await new Promise((resolve) => {
      const s = realRouter.app.listen(0, '127.0.0.1', () => resolve(s))
    })
    try {
      process.env.ROUTER_INTERNAL_URL = `http://127.0.0.1:${realRouterSrv.address().port}`
      process.env.ROUTER_INTERNAL_SECRET = TEST_INTERNAL_SECRET

      const getRes = await fetch(`${baseUrl}/.well-known/402index-receipt-keys.json`)
      assert.equal(getRes.status, 200)
      assert.equal(getRes.headers.get('access-control-allow-origin'), '*')
      assert.equal(getRes.headers.get('cross-origin-resource-policy'), 'cross-origin')
      assert.equal(getRes.headers.get('cache-control'), 'public, max-age=60, stale-while-revalidate=300')
      const body = await getRes.json()
      assert.equal(body.keys.length, 1)
      assert.equal(body.keys[0].public_key_id, realRouter.receiptStore.publicKeyId)
      assert.equal(body.keys[0].algorithm, 'Ed25519')
      assert.equal(body.keys[0].status, 'active')
      assert.equal(body.latest_sth.tree_size, 1)
      assert.equal(body.latest_sth.public_key_id, realRouter.receiptStore.publicKeyId)

      const headRes = await fetch(`${baseUrl}/.well-known/402index-receipt-keys.json`, { method: 'HEAD' })
      assert.equal(headRes.status, 200)
      assert.equal(headRes.headers.get('access-control-allow-origin'), '*')
      assert.equal(headRes.headers.get('cross-origin-resource-policy'), 'cross-origin')
      assert.equal(headRes.headers.get('cache-control'), 'public, max-age=60, stale-while-revalidate=300')
      assert.equal(await headRes.text(), '')

      const optRes = await fetch(`${baseUrl}/.well-known/402index-receipt-keys.json`, { method: 'OPTIONS' })
      assert.equal(optRes.status, 204)
      assert.equal(optRes.headers.get('access-control-allow-origin'), '*')
      assert.equal(optRes.headers.get('cross-origin-resource-policy'), 'cross-origin')
      assert.equal(optRes.headers.get('access-control-allow-methods'), 'GET, HEAD, OPTIONS')
      assert.equal(optRes.headers.get('access-control-max-age'), '86400')
      assert.equal(optRes.headers.get('cache-control'), 'no-store')
    } finally {
      await new Promise((resolve) => realRouterSrv.close(resolve))
      await realRouter.shutdown()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
