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
  const accountsByEmail = new Map()
  const sessionsByHash = new Map()
  const magicByHash = new Map()
  const requests = []

  let failDashboardGet = false
  let failGithubLoginStatus = null
  let failMagicConsumeStatus = null
  let failMagicStartStatus = null

  function createSession(accountId) {
    const token = randomBytes(24).toString('base64url')
    const hash = sha256Hex(token)
    sessionsByHash.set(hash, { account_id: accountId, revoked: false })
    return { token, created_at_ms: Date.now(), expires_at_ms: Date.now() + 86_400_000 }
  }

  function upsertAccount(email, extra = {}) {
    const norm = String(email).trim().toLowerCase()
    let acct = accountsByEmail.get(norm)
    if (!acct) {
      acct = {
        account_id: `acct_${randomBytes(16).toString('hex')}`,
        email: norm,
        github_id: extra.github_id ?? null,
        github_login: extra.github_login ?? null,
        created_at_ms: Date.now(),
        updated_at_ms: Date.now(),
      }
      accountsById.set(acct.account_id, acct)
      accountsByEmail.set(norm, acct)
    }
    return acct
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

      if (req.method === 'POST' && pathname === '/internal/accounts/oauth/github') {
        if (failGithubLoginStatus) {
          return sendJson(res, failGithubLoginStatus, { ok: false, error: 'GitHub login failed' })
        }
        const acct = upsertAccount(body.email, {
          github_id: body.github_id,
          github_login: body.github_login,
        })
        return sendJson(res, 200, { ok: true, account: acct, session: createSession(acct.account_id) })
      }

      if (req.method === 'POST' && pathname === '/internal/auth/magic/start') {
        if (failMagicStartStatus) {
          return sendJson(res, failMagicStartStatus, { ok: false, error: 'Magic start failed' })
        }
        const token = randomBytes(24).toString('base64url')
        magicByHash.set(sha256Hex(token), { email: body.email, used: false })
        return sendJson(res, 200, {
          ok: true,
          token,
          email: body.email,
          expires_at_ms: Date.now() + 900_000,
        })
      }

      if (req.method === 'POST' && pathname === '/internal/auth/magic/consume') {
        if (failMagicConsumeStatus) {
          return sendJson(res, failMagicConsumeStatus, { ok: false, error: 'Magic consume failed' })
        }
        const rec = magicByHash.get(sha256Hex(body.token || ''))
        if (!rec || rec.used) return sendJson(res, 401, { ok: false, error: 'Invalid or used token' })
        rec.used = true
        const acct = upsertAccount(rec.email)
        return sendJson(res, 200, { ok: true, account: acct, session: createSession(acct.account_id) })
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
        return sendJson(res, 200, { ok: true, vk_id: vkId, token, principal: mintMatch[1] })
      }

      const attenMatch = /^\/internal\/accounts\/(acct_[0-9a-f]{32})\/keys\/attenuate$/.exec(pathname)
      if (req.method === 'POST' && attenMatch) {
        const vkId = String(body.token || '').split('.')[0] || `vk_${randomBytes(16).toString('hex')}`
        const token = `${vkId}.${randomBytes(24).toString('base64url')}`
        return sendJson(res, 200, { ok: true, vk_id: vkId, token })
      }

      return sendJson(res, 404, { ok: false, error: `Unhandled ${req.method} ${pathname}` })
    })
  })

  return {
    requests,
    setFailDashboardGet: (v) => { failDashboardGet = v },
    setFailGithubLoginStatus: (v) => { failGithubLoginStatus = v },
    setFailMagicConsumeStatus: (v) => { failMagicConsumeStatus = v },
    setFailMagicStartStatus: (v) => { failMagicStartStatus = v },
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

describe('Track 2A: 402index /.well-known RFC 9728, device CORS, /console auth hardening & AUTH_RESEND_API_KEY', () => {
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
    const emailMod = await import('../src/services/console-email.js').catch(() => null)
    consoleMod?.resetGitHubFetchImpl?.()
    consoleMod?.resetConsoleRateLimits?.()
    emailMod?.resetMagicLinkEmailTransport?.()
    if (stubRouter) await stubRouter.stop()
    await stopServer()
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k]
      else process.env[k] = savedEnv[k]
    }
  })

  beforeEach(async () => {
    const consoleMod = await import('../src/routes/console.js')
    const emailMod = await import('../src/services/console-email.js')
    consoleMod.resetGitHubFetchImpl()
    consoleMod.resetConsoleRateLimits()
    emailMod.resetMagicLinkEmailTransport()
    stubRouter.requests.length = 0
    stubRouter.setFailDashboardGet(false)
    stubRouter.setFailGithubLoginStatus(null)
    stubRouter.setFailMagicConsumeStatus(null)
    stubRouter.setFailMagicStartStatus(null)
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
    process.env.RESEND_API_KEY = TEST_RESEND_KEY
  }

  async function fetchLoginCsrf() {
    const res = await fetch(`${baseUrl}/console`)
    assert.equal(res.status, 200)
    const html = await res.text()
    const token = extractCsrfToken(html)
    const cookies = extractCookies(res).map
    return { token, cookies, html }
  }

  async function signInViaMagicLink(email, sent) {
    const login = await fetchLoginCsrf()
    assert.ok(login.token && login.cookies.c402_preauth_csrf)
    const idxBefore = sent.length
    const r = await fetch(`${baseUrl}/console/auth/magic`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: cookieHeader({ c402_preauth_csrf: login.cookies.c402_preauth_csrf }),
      },
      body: `email=${encodeURIComponent(email)}&csrf_token=${encodeURIComponent(login.token)}`,
    })
    assert.equal(r.status, 200)
    const magicToken = new URL(sent[idxBefore].magicUrl).searchParams.get('token')
    const confirmRes = await fetch(`${baseUrl}/console/auth/magic?token=${encodeURIComponent(magicToken)}`)
    assert.equal(confirmRes.status, 200)
    const confirmHtml = await confirmRes.text()
    const verifyCsrf = extractCsrfToken(confirmHtml)
    const confirmCookies = extractCookies(confirmRes).map
    const verifyRes = await fetch(`${baseUrl}/console/auth/magic/verify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: cookieHeader({ c402_magic_csrf: confirmCookies.c402_magic_csrf }),
      },
      body: `token=${encodeURIComponent(magicToken)}&csrf_token=${encodeURIComponent(verifyCsrf)}`,
      redirect: 'manual',
    })
    assert.equal(verifyRes.status, 303)
    const sessionToken = extractCookies(verifyRes).map.c402_session
    const dashHtml = await (await fetch(`${baseUrl}/console`, {
      headers: { Cookie: `c402_session=${sessionToken}` },
    })).text()
    return { sessionToken, csrf: extractCsrfToken(dashHtml) }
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

    // Proxied OPTIONS /mcp and OPTIONS /v1/discover flush immediately via router-proxy bodyless fast-path
    process.env.ROUTER_INTERNAL_URL = routerBaseUrl
    process.env.ROUTER_INTERNAL_SECRET = TEST_INTERNAL_SECRET
    for (const path of ['/mcp', '/v1/discover']) {
      const proxiedOpt = await fetch(`${baseUrl}${path}`, { method: 'OPTIONS' })
      assert.equal(proxiedOpt.status, 204, `proxied OPTIONS ${path} expected 204`)
      assert.equal(proxiedOpt.headers.get('access-control-allow-origin'), '*')
      assert.equal(proxiedOpt.headers.get('cross-origin-resource-policy'), 'cross-origin')
    }
  })

  it('POST /console/auth/magic enforces signed pre-auth CSRF without consuming IP rate limit, preserves 503 when disabled, and includes retry csrf_token on error re-renders', async () => {
    enableConsoleEnv()
    delete process.env.RESEND_API_KEY
    // Disabled -> 503 BEFORE CSRF check
    const disabledRes = await fetch(`${baseUrl}/console/auth/magic`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'email=dev@example.com',
    })
    assert.equal(disabledRes.status, 503)

    // Enable magic email transport
    const { setMagicLinkEmailTransport } = await import('../src/services/console-email.js')
    const sent = []
    setMagicLinkEmailTransport(async (msg) => {
      sent.push(msg)
      return { ok: true, id: 'em_1' }
    })

    // 6 requests without CSRF token -> all 403, ZERO emails sent, ZERO rate-limit consumption
    for (let i = 0; i < 6; i++) {
      const bad = await fetch(`${baseUrl}/console/auth/magic`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `email=csrf-fail-${i}@example.com`,
      })
      assert.equal(bad.status, 403)
      const html = await bad.text()
      assert.ok(extractCsrfToken(html), '403 re-render must include csrf_token')
    }
    assert.equal(sent.length, 0)

    // Valid CSRF token from GET /console succeeds immediately (proving rate limit was not consumed)
    const login = await fetchLoginCsrf()
    assert.ok(login.token)
    assert.ok(login.cookies.c402_preauth_csrf)

    // 400 error re-render includes valid csrf_token allowing immediate retry
    const badEmail = await fetch(`${baseUrl}/console/auth/magic`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: cookieHeader({ c402_preauth_csrf: login.cookies.c402_preauth_csrf }),
      },
      body: `email=not-an-email&csrf_token=${encodeURIComponent(login.token)}`,
    })
    assert.equal(badEmail.status, 400)
    const retryCsrf = extractCsrfToken(await badEmail.text())
    assert.ok(retryCsrf)

    // 502 error re-render includes csrf_token
    stubRouter.setFailMagicStartStatus(500)
    const fail502 = await fetch(`${baseUrl}/console/auth/magic`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: cookieHeader({ c402_preauth_csrf: login.cookies.c402_preauth_csrf }),
      },
      body: `email=retry@example.com&csrf_token=${encodeURIComponent(retryCsrf)}`,
    })
    assert.equal(fail502.status, 502)
    const retryCsrf2 = extractCsrfToken(await fail502.text())
    assert.ok(retryCsrf2)
    stubRouter.setFailMagicStartStatus(null)

    // Retry succeeds with 200
    const ok = await fetch(`${baseUrl}/console/auth/magic`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: cookieHeader({ c402_preauth_csrf: login.cookies.c402_preauth_csrf }),
      },
      body: `email=retry@example.com&csrf_token=${encodeURIComponent(retryCsrf2)}`,
    })
    assert.equal(ok.status, 200)
    assert.equal(sent.length, 1)

    // 429 error re-render also includes valid csrf_token
    // (3 valid-CSRF requests already consumed above: 400 + 502 + 200; 2 more hit cap of 5)
    for (let i = 0; i < 2; i++) {
      const r = await fetch(`${baseUrl}/console/auth/magic`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          Cookie: cookieHeader({ c402_preauth_csrf: login.cookies.c402_preauth_csrf }),
        },
        body: `email=fill-${i}@example.com&csrf_token=${encodeURIComponent(login.token)}`,
      })
      assert.equal(r.status, 200)
    }
    const r429 = await fetch(`${baseUrl}/console/auth/magic`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: cookieHeader({ c402_preauth_csrf: login.cookies.c402_preauth_csrf }),
      },
      body: `email=fill-over@example.com&csrf_token=${encodeURIComponent(login.token)}`,
    })
    assert.equal(r429.status, 429)
    assert.ok(extractCsrfToken(await r429.text()), '429 re-render must include csrf_token')
  })

  it('POST /console/auth/magic/verify enforces token-bound CSRF cookie, supports cross-device confirm, and preserves existing session on CSRF or auth failure', async () => {
    enableConsoleEnv()
    const { setMagicLinkEmailTransport } = await import('../src/services/console-email.js')
    const sent = []
    setMagicLinkEmailTransport(async (msg) => {
      sent.push(msg)
      return { ok: true, id: 'em_2' }
    })

    // Establish an existing active session
    const existing = await signInViaMagicLink('existing@example.com', sent)

    // Request a new magic link
    const login = await fetchLoginCsrf()
    await fetch(`${baseUrl}/console/auth/magic`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: cookieHeader({ c402_preauth_csrf: login.cookies.c402_preauth_csrf }),
      },
      body: `email=newuser@example.com&csrf_token=${encodeURIComponent(login.token)}`,
    })
    const magicToken = new URL(sent[sent.length - 1].magicUrl).searchParams.get('token')

    // Missing CSRF -> 403, does NOT call /internal/auth/magic/consume, does NOT revoke existing session
    const reqCountBefore = stubRouter.requests.length
    const noCsrfVerify = await fetch(`${baseUrl}/console/auth/magic/verify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: `c402_session=${existing.sessionToken}`,
      },
      body: `token=${encodeURIComponent(magicToken)}`,
      redirect: 'manual',
    })
    assert.equal(noCsrfVerify.status, 403)
    assert.equal(
      stubRouter.requests.slice(reqCountBefore).some((r) => r.url === '/internal/auth/magic/consume'),
      false
    )
    assert.equal(stubRouter.isSessionRevoked(existing.sessionToken), false)

    // Cookie minted for a DIFFERENT magic token -> 403
    const otherConfirm = await fetch(`${baseUrl}/console/auth/magic?token=other-different-token`)
    const otherConfirmHtml = await otherConfirm.text()
    const otherCsrf = extractCsrfToken(otherConfirmHtml)
    const otherCookie = extractCookies(otherConfirm).map.c402_magic_csrf
    const wrongBinding = await fetch(`${baseUrl}/console/auth/magic/verify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: cookieHeader({
          c402_session: existing.sessionToken,
          c402_magic_csrf: otherCookie,
        }),
      },
      body: `token=${encodeURIComponent(magicToken)}&csrf_token=${encodeURIComponent(otherCsrf)}`,
      redirect: 'manual',
    })
    assert.equal(wrongBinding.status, 403)
    assert.equal(stubRouter.isSessionRevoked(existing.sessionToken), false)

    // Cross-device flow (no c402_preauth_csrf): GET /console/auth/magic?token=T -> POST /verify
    const confirm = await fetch(`${baseUrl}/console/auth/magic?token=${encodeURIComponent(magicToken)}`)
    assert.equal(confirm.status, 200)
    const confirmHtml = await confirm.text()
    const confirmCsrf = extractCsrfToken(confirmHtml)
    const confirmCookie = extractCookies(confirm).map.c402_magic_csrf
    assert.ok(confirmCsrf && confirmCookie)

    // Failed magic consume (502) MUST NOT revoke existing session
    stubRouter.setFailMagicConsumeStatus(500)
    const fail502 = await fetch(`${baseUrl}/console/auth/magic/verify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: cookieHeader({
          c402_session: existing.sessionToken,
          c402_magic_csrf: confirmCookie,
        }),
      },
      body: `token=${encodeURIComponent(magicToken)}&csrf_token=${encodeURIComponent(confirmCsrf)}`,
      redirect: 'manual',
    })
    assert.equal(fail502.status, 502)
    assert.equal(stubRouter.isSessionRevoked(existing.sessionToken), false)
    stubRouter.setFailMagicConsumeStatus(null)

    // Successful verify revokes old session AFTER new session is issued and clears c402_magic_csrf
    const reqIdxBeforeSuccess = stubRouter.requests.length
    const okVerify = await fetch(`${baseUrl}/console/auth/magic/verify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: cookieHeader({
          c402_session: existing.sessionToken,
          c402_magic_csrf: confirmCookie,
        }),
      },
      body: `token=${encodeURIComponent(magicToken)}&csrf_token=${encodeURIComponent(confirmCsrf)}`,
      redirect: 'manual',
    })
    assert.equal(okVerify.status, 303)
    const { raw: setCookies, map: newCookies } = extractCookies(okVerify)
    assert.ok(newCookies.c402_session && newCookies.c402_session !== existing.sessionToken)
    assert.ok(setCookies.some((c) => c.startsWith('c402_magic_csrf=') && /Max-Age=0/i.test(c)))
    assert.equal(stubRouter.isSessionRevoked(existing.sessionToken), true)

    const seqUrls = stubRouter.requests.slice(reqIdxBeforeSuccess).map((r) => r.url)
    const consumeIdx = seqUrls.indexOf('/internal/auth/magic/consume')
    const revokeIdx = seqUrls.indexOf('/internal/sessions/revoke')
    assert.ok(consumeIdx !== -1 && revokeIdx > consumeIdx, 'revoke must happen AFTER consume succeeds')

    // Replay with already-used token (401) MUST NOT revoke the new session
    const replayConfirm = await fetch(`${baseUrl}/console/auth/magic?token=${encodeURIComponent(magicToken)}`)
    const replayCsrf = extractCsrfToken(await replayConfirm.text())
    const replayCookie = extractCookies(replayConfirm).map.c402_magic_csrf
    const replay401 = await fetch(`${baseUrl}/console/auth/magic/verify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: cookieHeader({
          c402_session: newCookies.c402_session,
          c402_magic_csrf: replayCookie,
        }),
      },
      body: `token=${encodeURIComponent(magicToken)}&csrf_token=${encodeURIComponent(replayCsrf)}`,
      redirect: 'manual',
    })
    assert.equal(replay401.status, 401)
    assert.equal(stubRouter.isSessionRevoked(newCookies.c402_session), false)
  })

  it('failed GitHub callback (409/502) preserves existing session; successful GitHub callback revokes old session AFTER login succeeds', async () => {
    enableConsoleEnv()
    const { setGitHubFetchImpl } = await import('../src/routes/console.js')
    const { setMagicLinkEmailTransport } = await import('../src/services/console-email.js')
    const sent = []
    setMagicLinkEmailTransport(async (msg) => {
      sent.push(msg)
      return { ok: true, id: 'em_gh' }
    })

    const existing = await signInViaMagicLink('gh-existing@example.com', sent)

    const mockGhOk = () => {
      setGitHubFetchImpl(async (url) => {
        const u = String(url)
        if (u.includes('access_token')) {
          return new Response(JSON.stringify({ access_token: 'test-gh-tok' }), { status: 200 })
        }
        if (u.endsWith('/user')) {
          return new Response(JSON.stringify({ id: 5551, login: 'ghdev' }), { status: 200 })
        }
        if (u.endsWith('/user/emails')) {
          return new Response(
            JSON.stringify([{ email: 'gh-new@example.com', primary: true, verified: true }]),
            { status: 200 }
          )
        }
        throw new Error(`unexpected ${u}`)
      })
    }

    // 409 conflict preserves existing session
    for (const failStatus of [409, 502]) {
      mockGhOk()
      stubRouter.setFailGithubLoginStatus(failStatus)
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

    // Successful GitHub callback revokes old session AFTER /internal/accounts/oauth/github succeeds
    stubRouter.setFailGithubLoginStatus(null)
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
    assert.equal(cbOk.status, 303)
    assert.equal(stubRouter.isSessionRevoked(existing.sessionToken), true)
    const seqUrls = stubRouter.requests.slice(reqIdxBefore).map((r) => r.url)
    const loginIdx = seqUrls.indexOf('/internal/accounts/oauth/github')
    const revokeIdx = seqUrls.indexOf('/internal/sessions/revoke')
    assert.ok(loginIdx !== -1 && revokeIdx > loginIdx, 'revoke must happen AFTER oauth login succeeds')
  })

  it('POST /console/keys/mint and /keys/attenuate preserve one-time token (HTTP 200) when follow-up dashboard refresh fails with 502', async () => {
    enableConsoleEnv()
    const { setMagicLinkEmailTransport } = await import('../src/services/console-email.js')
    const sent = []
    setMagicLinkEmailTransport(async (msg) => {
      sent.push(msg)
      return { ok: true, id: 'em_keys' }
    })

    const user = await signInViaMagicLink('keys-dev@example.com', sent)

    // Make follow-up GET /internal/accounts/:id fail with 502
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
  })

  it('AUTH_RESEND_API_KEY overrides RESEND_API_KEY for magic links, falls back when unset, is redacted, while notify.js stays on RESEND_API_KEY', async () => {
    const { isMagicLinkEmailConfigured, sendMagicLinkEmail } = await import('../src/services/console-email.js')
    const { sanitizeConsoleSecretText } = await import('../src/routes/console.js')
    const { sendRegistrationNotification, resetNotifyState } = await import('../src/services/notify.js')

    assert.equal(isMagicLinkEmailConfigured({}), false)
    assert.equal(isMagicLinkEmailConfigured({ AUTH_RESEND_API_KEY: TEST_AUTH_RESEND_KEY }), true)
    assert.equal(isMagicLinkEmailConfigured({ RESEND_API_KEY: TEST_RESEND_KEY }), true)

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
      // Precedence: AUTH_RESEND_API_KEY over RESEND_API_KEY
      const res1 = await sendMagicLinkEmail({
        to: 'a@example.com',
        magicUrl: 'https://402index.io/console/auth/magic?token=abc',
        env: { AUTH_RESEND_API_KEY: TEST_AUTH_RESEND_KEY, RESEND_API_KEY: TEST_RESEND_KEY },
      })
      assert.equal(res1.ok, true)
      assert.equal(authHeaders[0], `Bearer ${TEST_AUTH_RESEND_KEY}`)

      // Fallback to RESEND_API_KEY when AUTH_RESEND_API_KEY is unset/blank
      const res2 = await sendMagicLinkEmail({
        to: 'b@example.com',
        magicUrl: 'https://402index.io/console/auth/magic?token=def',
        env: { AUTH_RESEND_API_KEY: '   ', RESEND_API_KEY: TEST_RESEND_KEY },
      })
      assert.equal(res2.ok, true)
      assert.equal(authHeaders[1], `Bearer ${TEST_RESEND_KEY}`)

      // Redaction in sanitizeConsoleSecretText
      const redacted = sanitizeConsoleSecretText(
        `leak=${TEST_AUTH_RESEND_KEY}`,
        { AUTH_RESEND_API_KEY: TEST_AUTH_RESEND_KEY }
      )
      assert.equal(redacted.includes(TEST_AUTH_RESEND_KEY), false)
      assert.ok(redacted.includes('[REDACTED]'))

      // notify.js continues using RESEND_API_KEY exclusively
      resetNotifyState()
      process.env.AUTH_RESEND_API_KEY = TEST_AUTH_RESEND_KEY
      process.env.RESEND_API_KEY = TEST_RESEND_KEY
      await sendRegistrationNotification({
        name: 'Test Svc',
        url: 'https://svc.example.com/api',
        protocol: 'L402',
      })
      assert.equal(authHeaders[2], `Bearer ${TEST_RESEND_KEY}`)
    } finally {
      globalThis.fetch = origFetch
      resetNotifyState()
    }
  })
})
