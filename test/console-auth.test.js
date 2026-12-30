import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startServer, stopServer } from './helpers/server.js'

const TEST_STATE_KEY = '22'.repeat(32)
const TEST_INTERNAL_SECRET = 'test-internal-console-secret-value'
const TEST_SESSION_SECRET = 'test-console-session-secret-value'
const TEST_GH_CLIENT_ID = 'test-gh-client-id'
const TEST_GH_CLIENT_SECRET = 'test-gh-client-secret-value'
const TEST_RESEND_KEY = 'test-resend-api-key-value'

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

describe('WS6-2 Developer Console Auth, SSR UI, CLI Device Proxy & /registered', () => {
  let baseUrl
  let routerInstance
  let routerServer
  let routerBaseUrl
  let routerClock = 1_700_000_000_000
  const savedEnv = {}

  const ENV_KEYS = [
    'CONSOLE_SESSION_SECRET',
    'CONSOLE_PUBLIC_URL',
    'GITHUB_OAUTH_CLIENT_ID',
    'GITHUB_OAUTH_CLIENT_SECRET',
    'ROUTER_INTERNAL_URL',
    'ROUTER_INTERNAL_SECRET',
    'RESEND_API_KEY',
    'NOTIFY_FROM',
  ]

  before(async () => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
    // Ensure app starts cleanly with zero console/OAuth/Resend env vars
    for (const k of ENV_KEYS) delete process.env[k]

    baseUrl = await startServer()

    // Spin up a real router instance on loopback
    const { loadConfig } = await import('../router/dist/config.js')
    const { createRouterApp } = await import('../router/dist/index.js')
    const dataDir = mkdtempSync(join(tmpdir(), 'ws6-console-router-'))
    const cfg = loadConfig({
      ROUTER_DATA_DIR: dataDir,
      ROUTER_STATE_KEY: TEST_STATE_KEY,
      ROUTER_INTERNAL_SECRET: TEST_INTERNAL_SECRET,
      SETTLEMENT_ADAPTER: 'mock',
      ROUTER_AUTH_MODE: 'required',
      CONSOLE_PUBLIC_URL: 'https://402index.io',
    })
    routerInstance = createRouterApp(cfg, { nowMs: () => routerClock })
    routerServer = await new Promise((resolve) => {
      const s = routerInstance.app.listen(0, '127.0.0.1', () => resolve(s))
    })
    routerBaseUrl = `http://127.0.0.1:${routerServer.address().port}`
  })

  after(async () => {
    const consoleMod = await import('../src/routes/console.js').catch(() => null)
    const emailMod = await import('../src/services/console-email.js').catch(() => null)
    consoleMod?.resetGitHubFetchImpl?.()
    consoleMod?.resetConsoleRateLimits?.()
    emailMod?.resetMagicLinkEmailTransport?.()

    if (routerInstance) await routerInstance.shutdown()
    if (routerServer) await new Promise((resolve) => routerServer.close(resolve))
    await stopServer()
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k]
      else process.env[k] = savedEnv[k]
    }
  })

  beforeEach(async () => {
    const consoleMod = await import('../src/routes/console.js').catch(() => null)
    const emailMod = await import('../src/services/console-email.js').catch(() => null)
    consoleMod?.resetGitHubFetchImpl?.()
    consoleMod?.resetConsoleRateLimits?.()
    emailMod?.resetMagicLinkEmailTransport?.()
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
    process.env.NOTIFY_FROM = '402index <notifications@402index.io>'
  }

  it('fails closed 503 when console/OAuth env vars are unset and reads env vars per request without leaking secrets', async () => {
    // Nothing configured
    const unconfigured = await fetch(`${baseUrl}/console`)
    assert.equal(unconfigured.status, 503)
    assert.match(unconfigured.headers.get('cache-control') || '', /no-store/i)
    assert.match(unconfigured.headers.get('referrer-policy') || '', /no-referrer/i)
    assert.match(unconfigured.headers.get('x-robots-tag') || '', /noindex/i)

    // Configure router + session secret, but NOT GitHub OAuth
    process.env.CONSOLE_SESSION_SECRET = TEST_SESSION_SECRET
    process.env.ROUTER_INTERNAL_URL = routerBaseUrl
    process.env.ROUTER_INTERNAL_SECRET = TEST_INTERNAL_SECRET

    const loginPage = await fetch(`${baseUrl}/console`)
    assert.equal(loginPage.status, 200)
    const ghUnconfigured = await fetch(`${baseUrl}/console/auth/github`, { redirect: 'manual' })
    assert.equal(ghUnconfigured.status, 503)
    const magicUnconfigured = await fetch(`${baseUrl}/console/auth/magic`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'email=nobody@example.com',
    })
    assert.equal(magicUnconfigured.status, 503)
  })

  it('GET /registered returns 200 confirmation HTML with Cache-Control: no-store and link to /console; /robots.txt disallows /console', async () => {
    const reg = await fetch(`${baseUrl}/registered`, { redirect: 'manual' })
    assert.equal(reg.status, 200)
    assert.match(reg.headers.get('cache-control') || '', /no-store/i)
    const html = await reg.text()
    assert.match(html, /href="\/console"/)

    const robots = await fetch(`${baseUrl}/robots.txt`)
    assert.equal(robots.status, 200)
    const txt = await robots.text()
    assert.match(txt, /Disallow:\s*\/console\b/)
    assert.match(txt, /Disallow:\s*\/console\/\*/)
  })

  it('GitHub OAuth flow enforces signed SameSite=Lax state cookie, server CONSOLE_PUBLIC_URL, verified /user/emails, session rotation & XSS escaping', async () => {
    enableConsoleEnv()
    const { setGitHubFetchImpl } = await import('../src/routes/console.js')

    // Login page uses <a href="/console/auth/github"> (NOT a <form>)
    const loginHtml = await (await fetch(`${baseUrl}/console`)).text()
    assert.match(loginHtml, /<a\b[^>]*href="\/console\/auth\/github"/)
    assert.ok(!/<form\b[^>]*action="[^"]*\/console\/auth\/github"/.test(loginHtml))

    // Start GitHub OAuth with poisoned Host/X-Forwarded-Host headers
    const startRes = await fetch(`${baseUrl}/console/auth/github`, {
      headers: {
        'X-Forwarded-Host': 'evil.attacker.example',
      },
      redirect: 'manual',
    })
    assert.equal(startRes.status, 302)
    const loc = new URL(startRes.headers.get('location'))
    assert.equal(loc.origin, 'https://github.com')
    assert.equal(loc.pathname, '/login/oauth/authorize')
    assert.equal(loc.searchParams.get('scope'), 'read:user user:email')
    assert.equal(loc.searchParams.get('redirect_uri'), 'https://402index.io/console/auth/github/callback')
    const state = loc.searchParams.get('state')
    assert.ok(state && state.length >= 16)

    const { raw: startSetCookies, map: startCookies } = extractCookies(startRes)
    const stateCookieLine = startSetCookies.find((c) => c.startsWith('c402_oauth_state='))
    assert.ok(stateCookieLine)
    assert.match(stateCookieLine, /HttpOnly/i)
    assert.match(stateCookieLine, /SameSite=Lax/i)
    assert.ok(!/SameSite=Strict/i.test(stateCookieLine))

    // Callback with missing/mismatched state cookie rejects (Login CSRF)
    const csrfReject = await fetch(`${baseUrl}/console/auth/github/callback?code=abc&state=${encodeURIComponent(state)}`, {
      redirect: 'manual',
    })
    assert.equal(csrfReject.status, 403)

    // Mock GitHub returning unverified email only -> rejected
    setGitHubFetchImpl(async (url) => {
      const u = String(url)
      if (u.includes('login/oauth/access_token')) {
        return new Response(JSON.stringify({ access_token: 'test-gh-access-tok-unverified' }), { status: 200 })
      }
      if (u.endsWith('/user')) {
        return new Response(JSON.stringify({ id: 9001, login: 'unverified-dev' }), { status: 200 })
      }
      if (u.endsWith('/user/emails')) {
        return new Response(JSON.stringify([{ email: 'unverified@example.com', primary: true, verified: false }]), { status: 200 })
      }
      throw new Error(`unexpected GitHub URL ${u}`)
    })
    const unverifiedRes = await fetch(`${baseUrl}/console/auth/github/callback?code=abc&state=${encodeURIComponent(state)}`, {
      headers: { Cookie: cookieHeader(startCookies) },
      redirect: 'manual',
    })
    assert.equal(unverifiedRes.status, 403)

    // Start fresh OAuth with XSS-laden github_login and verified email
    const start2 = await fetch(`${baseUrl}/console/auth/github`, { redirect: 'manual' })
    const state2 = new URL(start2.headers.get('location')).searchParams.get('state')
    const cookies2 = extractCookies(start2).map
    const xssLogin = `dev'"><script>alert(1)</script>`
    setGitHubFetchImpl(async (url) => {
      const u = String(url)
      if (u.includes('login/oauth/access_token')) {
        return new Response(JSON.stringify({ access_token: 'test-gh-access-tok-verified' }), { status: 200 })
      }
      if (u.endsWith('/user')) {
        return new Response(JSON.stringify({ id: 9002, login: xssLogin }), { status: 200 })
      }
      if (u.endsWith('/user/emails')) {
        return new Response(JSON.stringify([
          { email: 'unverified-primary@example.com', primary: true, verified: false },
          { email: 'verified-gh@example.com', primary: false, verified: true },
        ]), { status: 200 })
      }
      throw new Error(`unexpected GitHub URL ${u}`)
    })

    const cbRes = await fetch(`${baseUrl}/console/auth/github/callback?code=validcode&state=${encodeURIComponent(state2)}`, {
      headers: { Cookie: cookieHeader(cookies2) },
      redirect: 'manual',
    })
    assert.equal(cbRes.status, 303)
    assert.equal(cbRes.headers.get('location'), '/console')
    const { raw: cbSetCookies, map: sessionCookies } = extractCookies(cbRes)
    const sessionLine = cbSetCookies.find((c) => c.startsWith('c402_session='))
    assert.ok(sessionLine)
    assert.match(sessionLine, /HttpOnly/i)
    assert.match(sessionLine, /SameSite=Lax/i)

    // Verify access_token is NOT persisted in router SQLite
    const acctRows = routerInstance.routerDb.prepare('SELECT * FROM accounts').all()
    assert.ok(!JSON.stringify(acctRows).includes('test-gh-access-tok-verified'))

    // Dashboard escapes XSS payload including single quote &#39;
    const dashRes = await fetch(`${baseUrl}/console`, {
      headers: { Cookie: cookieHeader({ c402_session: sessionCookies.c402_session }) },
    })
    assert.equal(dashRes.status, 200)
    const dashHtml = await dashRes.text()
    assert.ok(!dashHtml.includes('<script>alert(1)</script>'))
    assert.ok(dashHtml.includes('&#39;'))
    assert.ok(dashHtml.includes('&quot;'))
    assert.ok(dashHtml.includes('&lt;script&gt;'))
  })

  it('Resend magic link enforces per-IP rate limit, does NOT consume on GET/HEAD, consumes once on POST, and rejects replay', async () => {
    enableConsoleEnv()
    const { setMagicLinkEmailTransport } = await import('../src/services/console-email.js')
    const sent = []
    setMagicLinkEmailTransport(async (msg) => {
      sent.push(msg)
      return { ok: true, id: 'email_test_1' }
    })

    const reqRes = await fetch(`${baseUrl}/console/auth/magic`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'X-Forwarded-Host': 'evil.attacker.example',
      },
      body: 'email=magic-dev@example.com',
    })
    assert.equal(reqRes.status, 200)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].to, 'magic-dev@example.com')
    assert.ok(sent[0].magicUrl.startsWith('https://402index.io/console/auth/magic?token='))

    const magicUrl = new URL(sent[0].magicUrl)
    const token = magicUrl.searchParams.get('token')
    assert.ok(token)

    // HEAD and GET do NOT consume token
    const headRes = await fetch(`${baseUrl}/console/auth/magic?token=${encodeURIComponent(token)}`, {
      method: 'HEAD',
    })
    assert.equal(headRes.status, 200)
    assert.match(headRes.headers.get('cache-control') || '', /no-store/i)
    assert.match(headRes.headers.get('referrer-policy') || '', /no-referrer/i)

    const getRes = await fetch(`${baseUrl}/console/auth/magic?token=${encodeURIComponent(token)}`)
    assert.equal(getRes.status, 200)
    const confirmHtml = await getRes.text()
    assert.match(confirmHtml, /<form\b[^>]*method="POST"[^>]*action="\/console\/auth\/magic\/verify"/i)

    // POST verify consumes token once and sets session cookie
    const verifyRes = await fetch(`${baseUrl}/console/auth/magic/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `token=${encodeURIComponent(token)}`,
      redirect: 'manual',
    })
    assert.equal(verifyRes.status, 303)
    assert.equal(verifyRes.headers.get('location'), '/console')
    const { map: cookies } = extractCookies(verifyRes)
    assert.ok(cookies.c402_session)

    // Replay fails with 401
    const replayRes = await fetch(`${baseUrl}/console/auth/magic/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `token=${encodeURIComponent(token)}`,
      redirect: 'manual',
    })
    assert.equal(replayRes.status, 401)

    // Per-IP rate limit (5 / 15 min / IP): 1 already sent above, send 4 more with distinct emails, 6th -> 429
    for (let i = 0; i < 4; i++) {
      const r = await fetch(`${baseUrl}/console/auth/magic`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `email=rate-ip-${i}@example.com`,
      })
      assert.equal(r.status, 200)
    }
    const blocked = await fetch(`${baseUrl}/console/auth/magic`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'email=rate-ip-5@example.com',
    })
    assert.equal(blocked.status, 429)
    assert.ok(Number(blocked.headers.get('retry-after')) >= 1)
  })

  it('enforces CSRF on mutating POSTs, mints/attenuates/revokes own keys, blocks cross-account IDOR, and completes CLI device flow via 402index proxy', async () => {
    enableConsoleEnv()
    const { setMagicLinkEmailTransport } = await import('../src/services/console-email.js')
    const sent = []
    setMagicLinkEmailTransport(async (msg) => {
      sent.push(msg)
      return { ok: true, id: 'email_test' }
    })

    async function signIn(email) {
      const beforeLen = sent.length
      const r = await fetch(`${baseUrl}/console/auth/magic`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `email=${encodeURIComponent(email)}`,
      })
      assert.equal(r.status, 200)
      const token = new URL(sent[beforeLen].magicUrl).searchParams.get('token')
      const v = await fetch(`${baseUrl}/console/auth/magic/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `token=${encodeURIComponent(token)}`,
        redirect: 'manual',
      })
      assert.equal(v.status, 303)
      const sessionCookie = extractCookies(v).map.c402_session
      const dashHtml = await (await fetch(`${baseUrl}/console`, {
        headers: { Cookie: `c402_session=${sessionCookie}` },
      })).text()
      return { cookie: `c402_session=${sessionCookie}`, csrf: extractCsrfToken(dashHtml) }
    }

    const userA = await signIn('owner-a@example.com')
    const userB = await signIn('owner-b@example.com')
    assert.ok(userA.csrf && userB.csrf)

    // Missing CSRF -> 403
    const noCsrf = await fetch(`${baseUrl}/console/keys/mint`, {
      method: 'POST',
      headers: { Cookie: userA.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: 'max_usd_per_run=1.0',
    })
    assert.equal(noCsrf.status, 403)

    // Mint scoped key with blank capabilities -> succeeds & renders token once
    const mintRes = await fetch(`${baseUrl}/console/keys/mint`, {
      method: 'POST',
      headers: { Cookie: userA.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: `csrf_token=${encodeURIComponent(userA.csrf)}&max_usd_per_run=2.0&allowed_capabilities=%20%20&allowed_tiers=`,
    })
    assert.equal(mintRes.status, 200)
    const mintHtml = await mintRes.text()
    const tokenMatch = /(vk_[0-9a-f]{32}\.[A-Za-z0-9_-]+)/.exec(mintHtml)
    assert.ok(tokenMatch, 'minted <vk>.<macaroon> should be rendered once')
    const mintedToken = tokenMatch[1]
    const mintedVkId = mintedToken.split('.')[0]

    // Attenuate owned key succeeds
    const attenRes = await fetch(`${baseUrl}/console/keys/attenuate`, {
      method: 'POST',
      headers: { Cookie: userA.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: `csrf_token=${encodeURIComponent(userA.csrf)}&token=${encodeURIComponent(mintedToken)}&max_usd_per_run=0.5`,
    })
    assert.equal(attenRes.status, 200)
    const attenHtml = await attenRes.text()
    const attenMatch = /(vk_[0-9a-f]{32}\.[A-Za-z0-9_-]+)/.exec(attenHtml)
    assert.ok(attenMatch && attenMatch[1] !== mintedToken)

    // Cross-account attenuation by userB fails (403)
    const crossAtten = await fetch(`${baseUrl}/console/keys/attenuate`, {
      method: 'POST',
      headers: { Cookie: userB.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: `csrf_token=${encodeURIComponent(userB.csrf)}&token=${encodeURIComponent(mintedToken)}&max_usd_per_run=0.25`,
    })
    assert.equal(crossAtten.status, 403)

    // Cross-account revocation by userB fails (404)
    const crossRevoke = await fetch(`${baseUrl}/console/keys/revoke`, {
      method: 'POST',
      headers: { Cookie: userB.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: `csrf_token=${encodeURIComponent(userB.csrf)}&vk_id=${encodeURIComponent(mintedVkId)}`,
    })
    assert.equal(crossRevoke.status, 404)

    // CLI device flow via 402index /v1/auth/device/* proxy
    const devStart = await fetch(`${baseUrl}/v1/auth/device/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(devStart.status, 200)
    const devData = await devStart.json()
    assert.equal(devData.verification_uri, 'https://402index.io/console/device')

    // GET /console/device?user_code=... MUST NOT mutate state
    const devPageRes = await fetch(`${baseUrl}/console/device?user_code=${encodeURIComponent(devData.user_code)}`, {
      headers: { Cookie: userA.cookie },
    })
    assert.equal(devPageRes.status, 200)
    const devPageHtml = await devPageRes.text()
    assert.ok(devPageHtml.includes(devData.user_code))

    const pollBeforeApprove = await fetch(`${baseUrl}/v1/auth/device/poll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ device_code: devData.device_code }),
    })
    assert.equal(pollBeforeApprove.status, 400)
    assert.equal((await pollBeforeApprove.json()).error, 'authorization_pending')

    // POST /console/device/approve authorizes CLI device
    const approveRes = await fetch(`${baseUrl}/console/device/approve`, {
      method: 'POST',
      headers: { Cookie: userA.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: `csrf_token=${encodeURIComponent(userA.csrf)}&user_code=${encodeURIComponent(devData.user_code)}&max_usd_per_run=1.0`,
    })
    assert.equal(approveRes.status, 200)

    // Advance router clock past poll interval and poll via 402index proxy -> working <vk>.<macaroon>
    routerClock += 6000
    const pollAfterApprove = await fetch(`${baseUrl}/v1/auth/device/poll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ device_code: devData.device_code }),
    })
    assert.equal(pollAfterApprove.status, 200)
    const pollJson = await pollAfterApprove.json()
    assert.equal(pollJson.token_type, 'Bearer')
    assert.ok(pollJson.access_token.startsWith(`${pollJson.vk_id}.`))
  })

  it('handles malformed Cookie headers safely and redacts all secrets on proxy errors', async () => {
    enableConsoleEnv()

    // Malformed percent-encoding in Cookie header must not throw 500
    const badCookieRes = await fetch(`${baseUrl}/console`, {
      headers: { Cookie: 'c402_session=%E0%A4%A; broken=%ZZ; __proto__=polluted' },
    })
    assert.equal(badCookieRes.status, 200)

    // Proxy error with secrets in URL / error must redact all secrets
    process.env.ROUTER_INTERNAL_URL = `http://user:${TEST_INTERNAL_SECRET}@127.0.0.1:1`
    const errRes = await fetch(`${baseUrl}/v1/auth/device/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(errRes.status, 502)
    const errText = await errRes.text()
    assert.ok(!errText.includes(TEST_INTERNAL_SECRET))
    assert.ok(!errText.includes(TEST_SESSION_SECRET))
    assert.ok(!errText.includes(TEST_GH_CLIENT_SECRET))
    assert.ok(!errText.includes(TEST_RESEND_KEY))
  })

  it('blocks open redirects on next, rotates sessions on re-login, invalidates session on logout, and supports device deny', async () => {
    enableConsoleEnv()
    const { setMagicLinkEmailTransport } = await import('../src/services/console-email.js')
    const { sanitizeNextPath } = await import('../src/routes/console.js')
    assert.equal(sanitizeNextPath('//evil.example/console'), '/console')
    assert.equal(sanitizeNextPath('https://evil.example/console'), '/console')
    assert.equal(sanitizeNextPath('/console\\evil'), '/console')
    assert.equal(sanitizeNextPath('/admin'), '/console')
    assert.equal(sanitizeNextPath('/console/device?user_code=ABCD-2345'), '/console/device?user_code=ABCD-2345')

    const sent = []
    setMagicLinkEmailTransport(async (msg) => {
      sent.push(msg)
      return { ok: true, id: 'email_logout_test' }
    })

    // Request magic link with hostile next param -> falls back to /console
    await fetch(`${baseUrl}/console/auth/magic`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'email=rotate-user@example.com&next=https://evil.example/phish',
    })
    const tok1 = new URL(sent[0].magicUrl).searchParams.get('token')
    const v1 = await fetch(`${baseUrl}/console/auth/magic/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `token=${encodeURIComponent(tok1)}&next=https://evil.example/phish`,
      redirect: 'manual',
    })
    assert.equal(v1.status, 303)
    assert.equal(v1.headers.get('location'), '/console')
    const sess1 = extractCookies(v1).map.c402_session

    // Sign in again while holding sess1 -> sess1 is rotated (revoked)
    await fetch(`${baseUrl}/console/auth/magic`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'email=rotate-user@example.com',
    })
    const tok2 = new URL(sent[1].magicUrl).searchParams.get('token')
    const v2 = await fetch(`${baseUrl}/console/auth/magic/verify`, {
      method: 'POST',
      headers: {
        Cookie: `c402_session=${sess1}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: `token=${encodeURIComponent(tok2)}`,
      redirect: 'manual',
    })
    assert.equal(v2.status, 303)
    const sess2 = extractCookies(v2).map.c402_session
    assert.notEqual(sess2, sess1)

    // Old session sess1 no longer renders dashboard (shows sign in)
    const oldDash = await (await fetch(`${baseUrl}/console`, {
      headers: { Cookie: `c402_session=${sess1}` },
    })).text()
    assert.match(oldDash, /Sign in with GitHub|Send sign-in link/i)

    // New session works, deny a CLI device code, then logout
    const dash2 = await (await fetch(`${baseUrl}/console`, {
      headers: { Cookie: `c402_session=${sess2}` },
    })).text()
    const csrf2 = extractCsrfToken(dash2)
    assert.ok(csrf2)

    const devStart = await (await fetch(`${baseUrl}/v1/auth/device/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })).json()
    const denyRes = await fetch(`${baseUrl}/console/device/deny`, {
      method: 'POST',
      headers: {
        Cookie: `c402_session=${sess2}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: `csrf_token=${encodeURIComponent(csrf2)}&user_code=${encodeURIComponent(devStart.user_code)}`,
    })
    assert.equal(denyRes.status, 200)

    const pollDenied = await fetch(`${baseUrl}/v1/auth/device/poll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ device_code: devStart.device_code }),
    })
    assert.equal(pollDenied.status, 400)
    assert.equal((await pollDenied.json()).error, 'access_denied')

    // Logout revokes sess2 server-side
    const logoutRes = await fetch(`${baseUrl}/console/logout`, {
      method: 'POST',
      headers: {
        Cookie: `c402_session=${sess2}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: `csrf_token=${encodeURIComponent(csrf2)}`,
      redirect: 'manual',
    })
    assert.equal(logoutRes.status, 303)
    const afterLogout = await (await fetch(`${baseUrl}/console`, {
      headers: { Cookie: `c402_session=${sess2}` },
    })).text()
    assert.match(afterLogout, /Sign in with GitHub|Send sign-in link/i)
  })
})
