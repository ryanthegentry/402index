import { Router } from 'express'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { readOutcomesSyncConfig, redactSecrets } from '../services/outcomes-sync.js'
import { isMagicLinkEmailConfigured, sendMagicLinkEmail } from '../services/console-email.js'
import {
  consoleDashboardPage,
  consoleDevicePage,
  consoleLoginPage,
  consoleMagicConfirmPage,
  consoleUnavailablePage,
} from '../views/console.js'

const DEFAULT_CONSOLE_PUBLIC_URL = 'https://402index.io'
const ROUTER_PROXY_TIMEOUT_MS = 8_000
const GITHUB_FETCH_TIMEOUT_MS = 8_000
const MAX_PROXY_RESPONSE_BYTES = 256 * 1024 // 256 KiB

const SESSION_COOKIE_NAME = 'c402_session'
const OAUTH_STATE_COOKIE_NAME = 'c402_oauth_state'
const PREAUTH_CSRF_COOKIE_NAME = 'c402_preauth_csrf'
const MAGIC_CSRF_COOKIE_NAME = 'c402_magic_csrf'
const SESSION_COOKIE_MAX_AGE_SEC = 7 * 24 * 60 * 60 // 7 days
const OAUTH_STATE_COOKIE_MAX_AGE_SEC = 600 // 10 min
const PREAUTH_CSRF_COOKIE_MAX_AGE_SEC = 900 // 15 min

const VK_ID_RE = /^[A-Za-z0-9_-]{1,128}$/
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const GITHUB_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/

let githubFetchImpl = fetch

export function setGitHubFetchImpl(fn) {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('setGitHubFetchImpl is not allowed in production')
  }
  if (typeof fn !== 'function') {
    throw new TypeError('githubFetchImpl must be a function')
  }
  githubFetchImpl = fn
}

export function resetGitHubFetchImpl() {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('resetGitHubFetchImpl is not allowed in production')
  }
  githubFetchImpl = fetch
}

function createBoundedRateLimiter({ maxRequests, windowMs, maxBuckets = 10_000 }) {
  const buckets = new Map()
  return {
    check(key, nowMs = Date.now()) {
      let bucket = buckets.get(key)
      if (!bucket || nowMs >= bucket.resetAt) {
        if (!bucket && buckets.size >= maxBuckets) {
          for (const [k, b] of buckets) {
            if (nowMs >= b.resetAt) buckets.delete(k)
          }
          if (buckets.size >= maxBuckets) {
            const oldest = buckets.keys().next().value
            if (oldest !== undefined) buckets.delete(oldest)
          }
        }
        bucket = { count: 1, resetAt: nowMs + windowMs }
        buckets.set(key, bucket)
        return { allowed: true, retryAfterSec: 0 }
      }
      if (bucket.count >= maxRequests) {
        const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - nowMs) / 1000))
        return { allowed: false, retryAfterSec }
      }
      bucket.count += 1
      return { allowed: true, retryAfterSec: 0 }
    },
    reset() {
      buckets.clear()
    },
  }
}

const magicRequestIpLimiter = createBoundedRateLimiter({ maxRequests: 5, windowMs: 15 * 60_000 })
const deviceUiIpLimiter = createBoundedRateLimiter({ maxRequests: 20, windowMs: 15 * 60_000 })
const deviceStartIpLimiter = createBoundedRateLimiter({ maxRequests: 20, windowMs: 15 * 60_000 })
const devicePollIpLimiter = createBoundedRateLimiter({ maxRequests: 120, windowMs: 15 * 60_000 })
const trialClaimLimiter = createBoundedRateLimiter({ maxRequests: 10, windowMs: 15 * 60_000 })
const waitlistJoinLimiter = createBoundedRateLimiter({ maxRequests: 10, windowMs: 15 * 60_000 })
const billingActionLimiter = createBoundedRateLimiter({ maxRequests: 10, windowMs: 15 * 60_000 })

const ALLOWED_CHECKOUT_ITEMS = {
  plan: new Set(['starter', 'builder', 'scale']),
  credit_pack: new Set(['pack_10', 'pack_25', 'pack_100']),
}

function isValidStripeCheckoutUrl(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) return false
  try {
    const parsed = new URL(raw)
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname === 'checkout.stripe.com' &&
      parsed.port === '' &&
      parsed.username === '' &&
      parsed.password === ''
    )
  } catch {
    return false
  }
}

function isValidStripePortalUrl(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) return false
  try {
    const parsed = new URL(raw)
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname === 'billing.stripe.com' &&
      parsed.port === '' &&
      parsed.username === '' &&
      parsed.password === ''
    )
  } catch {
    return false
  }
}

export function resetConsoleRateLimits() {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('resetConsoleRateLimits is not allowed in production')
  }
  magicRequestIpLimiter.reset()
  deviceUiIpLimiter.reset()
  deviceStartIpLimiter.reset()
  devicePollIpLimiter.reset()
  trialClaimLimiter.reset()
  waitlistJoinLimiter.reset()
  billingActionLimiter.reset()
}

function normalizeConsolePublicUrl(raw) {
  if (typeof raw !== 'string') return DEFAULT_CONSOLE_PUBLIC_URL
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) return DEFAULT_CONSOLE_PUBLIC_URL
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return trimmed
    }
  } catch {}
  return DEFAULT_CONSOLE_PUBLIC_URL
}

function readConsoleConfig(env = process.env) {
  const source = env || {}
  const sessionSecret = typeof source.CONSOLE_SESSION_SECRET === 'string'
    ? source.CONSOLE_SESSION_SECRET.trim()
    : ''
  const consolePublicUrl = normalizeConsolePublicUrl(source.CONSOLE_PUBLIC_URL)
  const githubClientId = typeof source.GITHUB_OAUTH_CLIENT_ID === 'string'
    ? source.GITHUB_OAUTH_CLIENT_ID.trim()
    : ''
  const githubClientSecret = typeof source.GITHUB_OAUTH_CLIENT_SECRET === 'string'
    ? source.GITHUB_OAUTH_CLIENT_SECRET.trim()
    : ''
  const routerInternal = readOutcomesSyncConfig(source)
  const magicEnabled = isMagicLinkEmailConfigured(source)
  const stripeLiveBillingEnabled =
    typeof source.STRIPE_LIVE_BILLING_ENABLED === 'string' &&
    source.STRIPE_LIVE_BILLING_ENABLED.trim() === 'true'
  const isProduction = source.NODE_ENV === 'production'

  return {
    sessionSecret,
    consoleConfigured: sessionSecret.length > 0 && routerInternal.enabled,
    consolePublicUrl,
    githubClientId,
    githubClientSecret,
    githubEnabled: githubClientId.length > 0 && githubClientSecret.length > 0,
    magicEnabled,
    stripeLiveBillingEnabled,
    routerInternal,
    isProduction,
  }
}

export function parseCookies(cookieHeader) {
  const out = Object.create(null)
  if (typeof cookieHeader !== 'string' || cookieHeader.length === 0) return out
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const rawName = part.slice(0, idx).trim()
    if (!rawName) continue
    const rawVal = part.slice(idx + 1).trim()
    try {
      out[rawName] = decodeURIComponent(rawVal)
    } catch {
      out[rawName] = rawVal
    }
  }
  return out
}

function formatCookie(name, value, { maxAge, path = '/console', secure = false, sameSite = 'Lax' } = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${path}`, 'HttpOnly', `SameSite=${sameSite}`]
  if (typeof maxAge === 'number') parts.push(`Max-Age=${maxAge}`)
  if (secure) parts.push('Secure')
  return parts.join('; ')
}

function appendSetCookie(res, cookieStr) {
  const existing = res.getHeader('Set-Cookie')
  if (!existing) {
    res.setHeader('Set-Cookie', [cookieStr])
  } else if (Array.isArray(existing)) {
    res.setHeader('Set-Cookie', [...existing, cookieStr])
  } else {
    res.setHeader('Set-Cookie', [String(existing), cookieStr])
  }
}

export function sanitizeNextPath(raw) {
  if (typeof raw !== 'string') return '/console'
  const trimmed = raw.trim()
  if (
    trimmed.length === 0 ||
    trimmed.length > 512 ||
    /[\r\n\\]/.test(trimmed) ||
    trimmed.startsWith('//')
  ) {
    return '/console'
  }
  if (trimmed !== '/console' && !trimmed.startsWith('/console/') && !trimmed.startsWith('/console?')) {
    return '/console'
  }
  try {
    const parsed = new URL(trimmed, 'https://402index.io')
    if (parsed.origin !== 'https://402index.io') return '/console'
    if (parsed.pathname !== '/console' && !parsed.pathname.startsWith('/console/')) return '/console'
    return `${parsed.pathname}${parsed.search}`
  } catch {
    return '/console'
  }
}

export function sanitizeConsoleSecretText(input, env = process.env) {
  const source = env || {}
  let text = redactSecrets(input, source.ROUTER_INTERNAL_SECRET || '')
  const extraSecrets = []
  for (const key of [
    'ROUTER_INTERNAL_SECRET',
    'CONSOLE_SESSION_SECRET',
    'GITHUB_OAUTH_CLIENT_SECRET',
    'AUTH_RESEND_API_KEY',
    'RESEND_API_KEY',
    'ADMIN_SECRET',
  ]) {
    const raw = source[key]
    if (typeof raw === 'string' && raw.trim().length > 0) {
      extraSecrets.push(raw, raw.trim())
      try {
        extraSecrets.push(encodeURIComponent(raw), encodeURIComponent(raw.trim()))
      } catch {}
    }
  }
  if (typeof source.ROUTER_INTERNAL_URL === 'string' && source.ROUTER_INTERNAL_URL.trim().length > 0) {
    try {
      const parsed = new URL(source.ROUTER_INTERNAL_URL.trim())
      if (parsed.username) extraSecrets.push(parsed.username)
      if (parsed.password) extraSecrets.push(parsed.password)
    } catch {}
  }
  for (const token of Array.from(new Set(extraSecrets)).sort((a, b) => b.length - a.length)) {
    if (token.length > 0) {
      text = text.split(token).join('[REDACTED]')
    }
  }
  text = text.replace(/\b(?:402r_[0-9a-f]+|gh[opusr]_[A-Za-z0-9_]+|vk_[0-9a-f]{32}\.[A-Za-z0-9_-]+)\b/g, '[REDACTED]')
  return text
}

function hmacHex(secret, context, data) {
  return createHmac('sha256', secret).update(`${context}:${data}`, 'utf8').digest('hex')
}

function safeEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

function deriveCsrfToken(sessionSecret, sessionToken) {
  const sessionHash = createHash('sha256').update(sessionToken, 'utf8').digest('hex')
  return hmacHex(sessionSecret, '402index-console:csrf:v1', sessionHash)
}

function signPreauthCsrfCookie(sessionSecret, nonce) {
  const sig = hmacHex(sessionSecret, '402index-console:preauth-csrf:v1', nonce)
  return `${nonce}.${sig}`
}

function verifyPreauthCsrfCookie(sessionSecret, rawCookie) {
  if (typeof rawCookie !== 'string' || rawCookie.length === 0) return null
  const parts = rawCookie.split('.')
  if (parts.length !== 2) return null
  const [nonce, sig] = parts
  if (!nonce || !sig) return null
  const expectedSig = hmacHex(sessionSecret, '402index-console:preauth-csrf:v1', nonce)
  return safeEqualStrings(sig, expectedSig) ? nonce : null
}

function ensureLoginCsrfToken(req, res, cfg) {
  const cookies = parseCookies(req.headers.cookie)
  const existing = verifyPreauthCsrfCookie(cfg.sessionSecret, cookies[PREAUTH_CSRF_COOKIE_NAME])
  if (existing) return existing
  const nonce = randomBytes(24).toString('base64url')
  const signed = signPreauthCsrfCookie(cfg.sessionSecret, nonce)
  appendSetCookie(
    res,
    formatCookie(PREAUTH_CSRF_COOKIE_NAME, signed, {
      maxAge: PREAUTH_CSRF_COOKIE_MAX_AGE_SEC,
      path: '/console',
      secure: cfg.isProduction,
      sameSite: 'Lax',
    })
  )
  return nonce
}

function verifyPreauthCsrf(req, cfg) {
  const cookies = parseCookies(req.headers.cookie)
  const cookieNonce = verifyPreauthCsrfCookie(cfg.sessionSecret, cookies[PREAUTH_CSRF_COOKIE_NAME])
  const submitted = typeof req.body?.csrf_token === 'string' ? req.body.csrf_token : ''
  return Boolean(cookieNonce && submitted.length > 0 && safeEqualStrings(submitted, cookieNonce))
}

function renderConsoleLoginPage(req, res, cfg, status, opts = {}) {
  const csrfToken = ensureLoginCsrfToken(req, res, cfg)
  return res.status(status).type('html').send(
    consoleLoginPage({
      githubEnabled: cfg.githubEnabled,
      magicEnabled: cfg.magicEnabled,
      csrfToken,
      ...opts,
    })
  )
}

function signMagicVerifyCsrfCookie(sessionSecret, nonce, magicToken) {
  const tokenHash = createHash('sha256').update(magicToken, 'utf8').digest('hex')
  const sig = hmacHex(sessionSecret, '402index-console:magic-verify-csrf:v1', `${nonce}.${tokenHash}`)
  return `${nonce}.${sig}`
}

function verifyMagicVerifyCsrf(req, cfg, magicToken) {
  const cookies = parseCookies(req.headers.cookie)
  const rawCookie = cookies[MAGIC_CSRF_COOKIE_NAME]
  const submitted = typeof req.body?.csrf_token === 'string' ? req.body.csrf_token : ''
  if (typeof rawCookie !== 'string' || rawCookie.length === 0 || submitted.length === 0) {
    return false
  }
  const parts = rawCookie.split('.')
  if (parts.length !== 2) return false
  const [nonce, sig] = parts
  if (!nonce || !sig) return false
  const tokenHash = createHash('sha256').update(magicToken, 'utf8').digest('hex')
  const expectedSig = hmacHex(cfg.sessionSecret, '402index-console:magic-verify-csrf:v1', `${nonce}.${tokenHash}`)
  return safeEqualStrings(sig, expectedSig) && safeEqualStrings(submitted, nonce)
}

function signOAuthStateCookie(sessionSecret, nonce, nextPath) {
  const nextB64 = Buffer.from(nextPath, 'utf8').toString('base64url')
  const payload = `${nonce}.${nextB64}`
  const sig = hmacHex(sessionSecret, '402index-console:oauth-state:v1', payload)
  return `${payload}.${sig}`
}

function verifyOAuthStateCookie(sessionSecret, rawCookie, queryState) {
  if (typeof rawCookie !== 'string' || typeof queryState !== 'string' || queryState.length === 0) {
    return null
  }
  const parts = rawCookie.split('.')
  if (parts.length !== 3) return null
  const [nonce, nextB64, sig] = parts
  if (!nonce || !nextB64 || !sig) return null
  const expectedSig = hmacHex(sessionSecret, '402index-console:oauth-state:v1', `${nonce}.${nextB64}`)
  if (!safeEqualStrings(sig, expectedSig)) return null
  if (!safeEqualStrings(nonce, queryState)) return null
  try {
    const nextDecoded = Buffer.from(nextB64, 'base64url').toString('utf8')
    return { nonce, next: sanitizeNextPath(nextDecoded) }
  } catch {
    return null
  }
}

async function readBoundedResponseText(res, maxBytes = MAX_PROXY_RESPONSE_BYTES) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      const err = new Error('Upstream response exceeded size limit')
      err.code = 'RESPONSE_TOO_LARGE'
      throw err
    }
    return text
  }
  const reader = res.body.getReader()
  const chunks = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        try { await reader.cancel() } catch {}
        const err = new Error('Upstream response exceeded size limit')
        err.code = 'RESPONSE_TOO_LARGE'
        throw err
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
    }
  } finally {
    try { reader.releaseLock() } catch {}
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function callRouterInternal({ method = 'GET', path, body, env = process.env }) {
  const cfg = readConsoleConfig(env)
  if (!cfg.routerInternal.enabled) {
    return {
      ok: false,
      status: 503,
      data: null,
      error: 'Router internal service is not configured',
    }
  }
  const url = `${cfg.routerInternal.baseUrl}${path}`
  const headers = {
    Authorization: `Bearer ${cfg.routerInternal.secret}`,
    Accept: 'application/json',
  }
  const init = {
    method,
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(ROUTER_PROXY_TIMEOUT_MS),
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(body)
  }

  let res
  let rawText
  try {
    res = await fetch(url, init)
    rawText = await readBoundedResponseText(res)
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      return { ok: false, status: 504, data: null, error: 'Router request timed out' }
    }
    return {
      ok: false,
      status: 502,
      data: null,
      error: sanitizeConsoleSecretText(err, env) || 'Router request failed',
    }
  }

  let parsed = null
  if (rawText.trim().length > 0) {
    try {
      parsed = JSON.parse(rawText)
    } catch {
      parsed = null
    }
  }

  const retryAfter = res.headers.get('retry-after')
  if (res.status >= 200 && res.status < 300) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, status: 502, data: null, error: 'Invalid JSON response from router' }
    }
    return { ok: true, status: res.status, data: parsed, retryAfter }
  }

  const rawErr =
    (parsed && typeof parsed.error_description === 'string' && parsed.error_description) ||
    (parsed && typeof parsed.error === 'string' && parsed.error) ||
    rawText ||
    `Router returned HTTP ${res.status}`

  return {
    ok: false,
    status: res.status,
    data: parsed,
    retryAfter,
    error: sanitizeConsoleSecretText(rawErr, env),
  }
}

async function fetchGitHubJson(url, { method = 'GET', headers = {}, body, env = process.env } = {}) {
  const init = {
    method,
    headers: {
      Accept: 'application/json',
      'User-Agent': '402index-console',
      ...headers,
    },
    redirect: 'error',
    signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
  }
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  let res
  let rawText
  try {
    res = await githubFetchImpl(url, init)
    rawText = await readBoundedResponseText(res)
  } catch (err) {
    throw new Error(sanitizeConsoleSecretText(err, env) || 'GitHub request failed')
  }
  let parsed = null
  try {
    parsed = JSON.parse(rawText)
  } catch {
    parsed = null
  }
  if (!res.ok || parsed === null) {
    throw new Error(`GitHub API error (${res.status})`)
  }
  return parsed
}

function getClientIp(req) {
  return String(req.ip || req.socket?.remoteAddress || 'unknown').toLowerCase().slice(0, 128)
}

function setConsoleSecurityHeaders(_req, res, next) {
  res.set('Cache-Control', 'no-store')
  res.set('Referrer-Policy', 'no-referrer')
  res.set('X-Robots-Tag', 'noindex, nofollow')
  next()
}

async function resolveAuthenticatedSession(req, cfg) {
  const cookies = parseCookies(req.headers.cookie)
  const rawSession = cookies[SESSION_COOKIE_NAME]
  if (typeof rawSession !== 'string' || rawSession.trim().length === 0) {
    return null
  }
  const resolved = await callRouterInternal({
    method: 'POST',
    path: '/internal/sessions/resolve',
    body: { session_token: rawSession },
  })
  if (!resolved.ok || !resolved.data?.account) {
    return null
  }
  return {
    sessionToken: rawSession,
    csrfToken: deriveCsrfToken(cfg.sessionSecret, rawSession),
    account: resolved.data.account,
    balance: resolved.data.balance,
    session: resolved.data.session,
  }
}

function readExistingSessionCookie(req) {
  const cookies = parseCookies(req.headers.cookie)
  const oldSession = cookies[SESSION_COOKIE_NAME]
  return typeof oldSession === 'string' && oldSession.trim().length > 0 ? oldSession : ''
}

async function revokeSessionTokenBestEffort(sessionToken) {
  if (typeof sessionToken === 'string' && sessionToken.trim().length > 0) {
    await callRouterInternal({
      method: 'POST',
      path: '/internal/sessions/revoke',
      body: { session_token: sessionToken },
    }).catch(() => {})
  }
}

function verifyCsrf(req, auth) {
  const submitted = typeof req.body?.csrf_token === 'string' ? req.body.csrf_token : ''
  return submitted.length > 0 && safeEqualStrings(submitted, auth.csrfToken)
}

async function loadDashboardData(accountId) {
  return callRouterInternal({
    method: 'GET',
    path: `/internal/accounts/${encodeURIComponent(accountId)}`,
  })
}

function buildDashboardProps(dashData, cfg, auth, extra = {}) {
  return {
    account: dashData.account,
    balance: dashData.balance,
    trial: dashData.trial || null,
    billing: dashData.billing || null,
    liveBillingEnabled:
      dashData.stripe_live_billing_enabled === true && cfg.stripeLiveBillingEnabled === true,
    keys: dashData.keys || [],
    history: dashData.history || [],
    csrfToken: auth.csrfToken,
    ...extra,
  }
}

const consoleRouter = Router()
consoleRouter.use(setConsoleSecurityHeaders)

// Gate all /console routes when CONSOLE_SESSION_SECRET or router internal URL/secret is missing
consoleRouter.use((req, res, next) => {
  const cfg = readConsoleConfig()
  if (!cfg.consoleConfigured) {
    return res.status(503).type('html').send(
      consoleUnavailablePage({
        title: 'Developer Console Unavailable',
        message: 'Developer console authentication is not configured on this server.',
      })
    )
  }
  req.consoleConfig = cfg
  next()
})

// GET /console — login or dashboard
consoleRouter.get('/', async (req, res) => {
  const cfg = req.consoleConfig
  const auth = await resolveAuthenticatedSession(req, cfg)
  if (!auth) {
    const nextPath = req.query.next ? sanitizeNextPath(String(req.query.next)) : null
    return renderConsoleLoginPage(req, res, cfg, 200, { next: nextPath })
  }

  const dash = await loadDashboardData(auth.account.account_id)
  if (!dash.ok) {
    return res.status(502).type('html').send(
      consoleUnavailablePage({
        title: 'Console Temporarily Unavailable',
        message: dash.error || 'Could not load account dashboard.',
      })
    )
  }

  const notice =
    req.query.notice === 'key_revoked'
      ? 'API key revoked.'
      : req.query.notice === 'trial_claimed'
        ? 'Free $1.00 trial credit claimed.'
        : req.query.notice === 'waitlist_joined'
          ? 'Live USD Beta Waitlist Confirmed.'
          : req.query.notice === 'billing_success'
            ? 'Payment completed! Your USD balance and subscription status will update shortly.'
            : req.query.notice === 'billing_canceled'
              ? 'Checkout canceled. No charge was made.'
              : null
  return res.status(200).type('html').send(
    consoleDashboardPage(buildDashboardProps(dash.data, cfg, auth, { notice }))
  )
})

// GET /console/auth/github — initiate GitHub OAuth 2.0
consoleRouter.get('/auth/github', (req, res) => {
  const cfg = req.consoleConfig
  if (!cfg.githubEnabled) {
    return res.status(503).type('html').send(
      consoleUnavailablePage({
        title: 'GitHub Sign-In Unavailable',
        message: 'GitHub OAuth is not configured on this server.',
      })
    )
  }

  const nonce = randomBytes(24).toString('base64url')
  const nextPath = sanitizeNextPath(typeof req.query.next === 'string' ? req.query.next : '/console')
  const signedState = signOAuthStateCookie(cfg.sessionSecret, nonce, nextPath)
  appendSetCookie(
    res,
    formatCookie(OAUTH_STATE_COOKIE_NAME, signedState, {
      maxAge: OAUTH_STATE_COOKIE_MAX_AGE_SEC,
      path: '/console',
      secure: cfg.isProduction,
      sameSite: 'Lax',
    })
  )

  const redirectUri = `${cfg.consolePublicUrl}/console/auth/github/callback`
  const params = new URLSearchParams({
    client_id: cfg.githubClientId,
    redirect_uri: redirectUri,
    scope: 'read:user user:email',
    state: nonce,
  })
  return res.redirect(302, `https://github.com/login/oauth/authorize?${params.toString()}`)
})

// GET /console/auth/github/callback — verify state, exchange code, fetch verified email, rotate session
consoleRouter.get('/auth/github/callback', async (req, res) => {
  const cfg = req.consoleConfig
  if (!cfg.githubEnabled) {
    return res.status(503).type('html').send(
      consoleUnavailablePage({
        title: 'GitHub Sign-In Unavailable',
        message: 'GitHub OAuth is not configured on this server.',
      })
    )
  }

  // Always clear OAuth state cookie on callback
  appendSetCookie(
    res,
    formatCookie(OAUTH_STATE_COOKIE_NAME, '', {
      maxAge: 0,
      path: '/console',
      secure: cfg.isProduction,
      sameSite: 'Lax',
    })
  )

  const cookies = parseCookies(req.headers.cookie)
  const queryState = typeof req.query.state === 'string' ? req.query.state : ''
  const code = typeof req.query.code === 'string' ? req.query.code.trim() : ''
  const verifiedState = verifyOAuthStateCookie(cfg.sessionSecret, cookies[OAUTH_STATE_COOKIE_NAME], queryState)
  if (!verifiedState || !code) {
    return renderConsoleLoginPage(req, res, cfg, 403, {
      error: 'GitHub sign-in state verification failed. Please try signing in again.',
    })
  }

  let accessToken = ''
  try {
    const redirectUri = `${cfg.consolePublicUrl}/console/auth/github/callback`
    const tokenResp = await fetchGitHubJson('https://github.com/login/oauth/access_token', {
      method: 'POST',
      body: {
        client_id: cfg.githubClientId,
        client_secret: cfg.githubClientSecret,
        code,
        redirect_uri: redirectUri,
      },
    })
    if (typeof tokenResp?.access_token !== 'string' || tokenResp.access_token.trim().length === 0) {
      throw new Error('GitHub did not return an access token')
    }
    accessToken = tokenResp.access_token.trim()
  } catch {
    return renderConsoleLoginPage(req, res, cfg, 502, {
      error: 'Could not complete GitHub authorization. Please try again.',
    })
  }

  let ghUser
  let ghEmails
  let hasPublicEvents = false
  try {
    const ghHeaders = {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/vnd.github+json',
    }
    ghUser = await fetchGitHubJson('https://api.github.com/user', { headers: ghHeaders })
    ghEmails = await fetchGitHubJson('https://api.github.com/user/emails', { headers: ghHeaders })
    if (
      ghUser &&
      typeof ghUser.created_at === 'string' &&
      ghUser.created_at.trim().length > 0 &&
      ghUser.public_repos === 0 &&
      ghUser.public_gists === 0 &&
      typeof ghUser.login === 'string' &&
      GITHUB_LOGIN_RE.test(ghUser.login)
    ) {
      try {
        const ghEvents = await fetchGitHubJson(
          `https://api.github.com/users/${encodeURIComponent(ghUser.login)}/events/public?per_page=1`,
          { headers: ghHeaders }
        )
        hasPublicEvents = Array.isArray(ghEvents) && ghEvents.length > 0
      } catch {
        hasPublicEvents = false
      }
    }
  } catch {
    return renderConsoleLoginPage(req, res, cfg, 502, {
      error: 'Could not retrieve your GitHub profile and verified email.',
    })
  } finally {
    accessToken = ''
  }

  if (!ghUser || (typeof ghUser.id !== 'number' && typeof ghUser.id !== 'string') || typeof ghUser.login !== 'string') {
    return renderConsoleLoginPage(req, res, cfg, 502, {
      error: 'GitHub returned an incomplete user profile.',
    })
  }

  const verifiedEmails = Array.isArray(ghEmails)
    ? ghEmails.filter(
        (e) => e && e.verified === true && typeof e.email === 'string' && e.email.trim().length > 0
      )
    : []
  const chosenEmailObj = verifiedEmails.find((e) => e.primary === true) || verifiedEmails[0]
  if (!chosenEmailObj) {
    return renderConsoleLoginPage(req, res, cfg, 403, {
      error: 'A verified email address on your GitHub account is required to sign in.',
    })
  }

  const oldSessionToken = readExistingSessionCookie(req)

  const githubProfile = {
    created_at: typeof ghUser.created_at === 'string' && ghUser.created_at.trim().length > 0
      ? ghUser.created_at.trim()
      : null,
    public_repos:
      typeof ghUser.public_repos === 'number' && Number.isSafeInteger(ghUser.public_repos) && ghUser.public_repos >= 0
        ? ghUser.public_repos
        : null,
    public_gists:
      typeof ghUser.public_gists === 'number' && Number.isSafeInteger(ghUser.public_gists) && ghUser.public_gists >= 0
        ? ghUser.public_gists
        : null,
    has_public_events: hasPublicEvents,
    type: typeof ghUser.type === 'string' && ghUser.type.trim().length > 0 ? ghUser.type.trim() : null,
  }

  const loginRes = await callRouterInternal({
    method: 'POST',
    path: '/internal/accounts/oauth/github',
    body: {
      github_id: String(ghUser.id),
      github_login: ghUser.login,
      email: chosenEmailObj.email,
      github_profile: githubProfile,
    },
  })

  if (!loginRes.ok) {
    const status = loginRes.status === 409 ? 409 : 502
    const msg = loginRes.status === 409
      ? 'This email address is already linked to a different GitHub account.'
      : 'Unable to complete sign-in. Please try again.'
    return renderConsoleLoginPage(req, res, cfg, status, { error: msg })
  }

  const newSessionToken =
    typeof loginRes.data?.session?.token === 'string' ? loginRes.data.session.token.trim() : ''
  if (!newSessionToken) {
    return renderConsoleLoginPage(req, res, cfg, 502, {
      error: 'Unable to complete sign-in. Please try again.',
    })
  }

  appendSetCookie(
    res,
    formatCookie(SESSION_COOKIE_NAME, newSessionToken, {
      maxAge: SESSION_COOKIE_MAX_AGE_SEC,
      path: '/console',
      secure: cfg.isProduction,
      sameSite: 'Lax',
    })
  )
  if (oldSessionToken && !safeEqualStrings(oldSessionToken, newSessionToken)) {
    await revokeSessionTokenBestEffort(oldSessionToken)
  }
  return res.redirect(303, verifiedState.next)
})

// POST /console/auth/magic — send single-use Resend magic link
consoleRouter.post('/auth/magic', async (req, res) => {
  const cfg = req.consoleConfig
  if (!cfg.magicEnabled) {
    return res.status(503).type('html').send(
      consoleUnavailablePage({
        title: 'Email Sign-In Unavailable',
        message: 'Email magic-link sign-in is not configured on this server.',
      })
    )
  }

  if (!verifyPreauthCsrf(req, cfg)) {
    return renderConsoleLoginPage(req, res, cfg, 403, {
      error: 'Invalid or expired sign-in form. Please try again.',
    })
  }

  const ipCheck = magicRequestIpLimiter.check(getClientIp(req))
  if (!ipCheck.allowed) {
    res.set('Retry-After', String(ipCheck.retryAfterSec))
    return renderConsoleLoginPage(req, res, cfg, 429, {
      error: 'Too many sign-in link requests. Please wait a few minutes and try again.',
    })
  }

  const rawEmail = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : ''
  const nextPath = req.body?.next ? sanitizeNextPath(String(req.body.next)) : '/console'
  if (!rawEmail || rawEmail.length > 254 || !EMAIL_RE.test(rawEmail)) {
    return renderConsoleLoginPage(req, res, cfg, 400, {
      error: 'Please enter a valid email address.',
      next: nextPath,
    })
  }

  const magicStart = await callRouterInternal({
    method: 'POST',
    path: '/internal/auth/magic/start',
    body: { email: rawEmail },
  })
  if (!magicStart.ok) {
    if (magicStart.status === 429) {
      if (magicStart.retryAfter) res.set('Retry-After', magicStart.retryAfter)
      return renderConsoleLoginPage(req, res, cfg, 429, {
        error: 'Too many sign-in links requested for this email. Please wait and try again.',
      })
    }
    return renderConsoleLoginPage(req, res, cfg, 502, {
      error: 'Could not create sign-in link. Please try again shortly.',
    })
  }

  const params = new URLSearchParams({ token: magicStart.data.token })
  if (nextPath !== '/console') {
    params.set('next', nextPath)
  }
  const magicUrl = `${cfg.consolePublicUrl}/console/auth/magic?${params.toString()}`
  const emailRes = await sendMagicLinkEmail({
    to: magicStart.data.email,
    magicUrl,
    expiresMinutes: 15,
  })
  if (!emailRes.ok) {
    return renderConsoleLoginPage(req, res, cfg, emailRes.status === 503 ? 503 : 502, {
      error: emailRes.status === 503
        ? 'Email sign-in is not configured on this server.'
        : 'Could not send sign-in email. Please try again shortly.',
    })
  }

  // Generic, non-enumerating confirmation response
  return renderConsoleLoginPage(req, res, cfg, 200, {
    notice: 'If that email address can receive mail, a single-use sign-in link has been sent. It expires in 15 minutes.',
  })
})

// GET /console/auth/magic — render confirmation form ONLY (never consumes on GET/HEAD)
consoleRouter.get('/auth/magic', (req, res) => {
  const cfg = req.consoleConfig
  const token = typeof req.query.token === 'string' ? req.query.token.trim() : ''
  const nextPath = req.query.next ? sanitizeNextPath(String(req.query.next)) : null
  if (!token) {
    return renderConsoleLoginPage(req, res, cfg, 400, {
      error: 'Missing sign-in token.',
    })
  }
  const nonce = randomBytes(24).toString('base64url')
  const signedMagicCsrf = signMagicVerifyCsrfCookie(cfg.sessionSecret, nonce, token)
  appendSetCookie(
    res,
    formatCookie(MAGIC_CSRF_COOKIE_NAME, signedMagicCsrf, {
      maxAge: PREAUTH_CSRF_COOKIE_MAX_AGE_SEC,
      path: '/console',
      secure: cfg.isProduction,
      sameSite: 'Lax',
    })
  )
  return res.status(200).type('html').send(
    consoleMagicConfirmPage({ token, next: nextPath, csrfToken: nonce })
  )
})

// POST /console/auth/magic/verify — atomically consume single-use token and set session cookie
consoleRouter.post('/auth/magic/verify', async (req, res) => {
  const cfg = req.consoleConfig
  const token = typeof req.body?.token === 'string' ? req.body.token.trim() : ''
  const nextPath = sanitizeNextPath(typeof req.body?.next === 'string' ? req.body.next : '/console')
  if (!token) {
    return renderConsoleLoginPage(req, res, cfg, 400, {
      error: 'Sign-in token is required.',
    })
  }

  if (!verifyMagicVerifyCsrf(req, cfg, token)) {
    return renderConsoleLoginPage(req, res, cfg, 403, {
      error: 'Invalid or expired sign-in confirmation. Please open your sign-in link again.',
    })
  }

  const oldSessionToken = readExistingSessionCookie(req)

  const consumed = await callRouterInternal({
    method: 'POST',
    path: '/internal/auth/magic/consume',
    body: { token },
  })
  if (!consumed.ok) {
    const status = consumed.status === 401 ? 401 : 502
    return renderConsoleLoginPage(req, res, cfg, status, {
      error: status === 401
        ? 'This sign-in link is invalid, expired, or has already been used. Please request a new link.'
        : 'Unable to verify sign-in link right now.',
    })
  }

  const newSessionToken =
    typeof consumed.data?.session?.token === 'string' ? consumed.data.session.token.trim() : ''
  if (!newSessionToken) {
    return renderConsoleLoginPage(req, res, cfg, 502, {
      error: 'Unable to verify sign-in link right now.',
    })
  }

  appendSetCookie(
    res,
    formatCookie(MAGIC_CSRF_COOKIE_NAME, '', {
      maxAge: 0,
      path: '/console',
      secure: cfg.isProduction,
      sameSite: 'Lax',
    })
  )
  appendSetCookie(
    res,
    formatCookie(SESSION_COOKIE_NAME, newSessionToken, {
      maxAge: SESSION_COOKIE_MAX_AGE_SEC,
      path: '/console',
      secure: cfg.isProduction,
      sameSite: 'Lax',
    })
  )
  if (oldSessionToken && !safeEqualStrings(oldSessionToken, newSessionToken)) {
    await revokeSessionTokenBestEffort(oldSessionToken)
  }
  return res.redirect(303, nextPath)
})

// POST /console/logout
consoleRouter.post('/logout', async (req, res) => {
  const cfg = req.consoleConfig
  const auth = await resolveAuthenticatedSession(req, cfg)
  if (!auth) {
    return res.redirect(303, '/console')
  }
  if (!verifyCsrf(req, auth)) {
    return res.status(403).type('html').send(
      consoleUnavailablePage({ title: 'Forbidden', message: 'Invalid CSRF token.' })
    )
  }
  await callRouterInternal({
    method: 'POST',
    path: '/internal/sessions/revoke',
    body: { session_token: auth.sessionToken },
  }).catch(() => {})
  appendSetCookie(
    res,
    formatCookie(SESSION_COOKIE_NAME, '', {
      maxAge: 0,
      path: '/console',
      secure: cfg.isProduction,
      sameSite: 'Lax',
    })
  )
  return res.redirect(303, '/console')
})

// POST /console/keys/mint
consoleRouter.post('/keys/mint', async (req, res) => {
  const cfg = req.consoleConfig
  const auth = await resolveAuthenticatedSession(req, cfg)
  if (!auth) return res.redirect(303, '/console')
  if (!verifyCsrf(req, auth)) {
    return res.status(403).type('html').send(
      consoleUnavailablePage({ title: 'Forbidden', message: 'Invalid CSRF token.' })
    )
  }

  const mintRes = await callRouterInternal({
    method: 'POST',
    path: `/internal/accounts/${encodeURIComponent(auth.account.account_id)}/keys`,
    body: {
      max_usd_per_run: req.body?.max_usd_per_run,
      max_usd_daily: req.body?.max_usd_daily,
      expires_at: req.body?.expires_at,
      allowed_capabilities: req.body?.allowed_capabilities,
      allowed_tiers: req.body?.allowed_tiers,
    },
  })

  const dash = await loadDashboardData(auth.account.account_id)
  if (!mintRes.ok) {
    if (!dash.ok) {
      return res.status(502).type('html').send(
        consoleUnavailablePage({ title: 'Error', message: dash.error || 'Could not refresh console.' })
      )
    }
    const status = mintRes.status === 400 ? 400 : 502
    return res.status(status).type('html').send(
      consoleDashboardPage(
        buildDashboardProps(dash.data, cfg, auth, {
          error: mintRes.error || 'Failed to mint API key.',
        })
      )
    )
  }

  if (!dash.ok) {
    return res.status(200).type('html').send(
      consoleDashboardPage({
        account: auth.account,
        balance: auth.balance,
        trial: null,
        billing: null,
        liveBillingEnabled: false,
        keys: [],
        history: [],
        csrfToken: auth.csrfToken,
        mintedToken: mintRes.data.token,
        mintedVkId: mintRes.data.vk_id,
        error: 'Your API key was created below, but refreshing your dashboard failed. Copy this one-time key before leaving.',
      })
    )
  }

  return res.status(200).type('html').send(
    consoleDashboardPage(
      buildDashboardProps(dash.data, cfg, auth, {
        mintedToken: mintRes.data.token,
        mintedVkId: mintRes.data.vk_id,
      })
    )
  )
})

// POST /console/keys/attenuate
consoleRouter.post('/keys/attenuate', async (req, res) => {
  const cfg = req.consoleConfig
  const auth = await resolveAuthenticatedSession(req, cfg)
  if (!auth) return res.redirect(303, '/console')
  if (!verifyCsrf(req, auth)) {
    return res.status(403).type('html').send(
      consoleUnavailablePage({ title: 'Forbidden', message: 'Invalid CSRF token.' })
    )
  }

  const attenRes = await callRouterInternal({
    method: 'POST',
    path: `/internal/accounts/${encodeURIComponent(auth.account.account_id)}/keys/attenuate`,
    body: {
      token: req.body?.token,
      max_usd_per_run: req.body?.max_usd_per_run,
      max_usd_daily: req.body?.max_usd_daily,
      expires_at: req.body?.expires_at,
      allowed_capabilities: req.body?.allowed_capabilities,
      allowed_tiers: req.body?.allowed_tiers,
    },
  })

  const dash = await loadDashboardData(auth.account.account_id)
  if (!attenRes.ok) {
    if (!dash.ok) {
      return res.status(502).type('html').send(
        consoleUnavailablePage({ title: 'Error', message: dash.error || 'Could not refresh console.' })
      )
    }
    const status = [400, 403, 404].includes(attenRes.status) ? attenRes.status : 502
    return res.status(status).type('html').send(
      consoleDashboardPage(
        buildDashboardProps(dash.data, cfg, auth, {
          error: attenRes.error || 'Failed to attenuate API key.',
        })
      )
    )
  }

  if (!dash.ok) {
    return res.status(200).type('html').send(
      consoleDashboardPage({
        account: auth.account,
        balance: auth.balance,
        trial: null,
        billing: null,
        liveBillingEnabled: false,
        keys: [],
        history: [],
        csrfToken: auth.csrfToken,
        attenuatedToken: attenRes.data.token,
        error: 'Your attenuated key was created below, but refreshing your dashboard failed. Copy this one-time key before leaving.',
      })
    )
  }

  return res.status(200).type('html').send(
    consoleDashboardPage(
      buildDashboardProps(dash.data, cfg, auth, {
        attenuatedToken: attenRes.data.token,
      })
    )
  )
})

// POST /console/keys/revoke
consoleRouter.post('/keys/revoke', async (req, res) => {
  const cfg = req.consoleConfig
  const auth = await resolveAuthenticatedSession(req, cfg)
  if (!auth) return res.redirect(303, '/console')
  if (!verifyCsrf(req, auth)) {
    return res.status(403).type('html').send(
      consoleUnavailablePage({ title: 'Forbidden', message: 'Invalid CSRF token.' })
    )
  }

  const vkId = typeof req.body?.vk_id === 'string' ? req.body.vk_id.trim() : ''
  if (!vkId || !VK_ID_RE.test(vkId) || vkId.startsWith('402r_')) {
    return res.status(400).type('html').send(
      consoleUnavailablePage({ title: 'Bad Request', message: 'Invalid key ID.' })
    )
  }

  const revRes = await callRouterInternal({
    method: 'POST',
    path: `/internal/accounts/${encodeURIComponent(auth.account.account_id)}/keys/${encodeURIComponent(vkId)}/revoke`,
  })

  if (!revRes.ok) {
    const dash = await loadDashboardData(auth.account.account_id)
    const status = [400, 404].includes(revRes.status) ? revRes.status : 502
    if (dash.ok) {
      return res.status(status).type('html').send(
        consoleDashboardPage(
          buildDashboardProps(dash.data, cfg, auth, {
            error: revRes.error || 'Key not found or already revoked.',
          })
        )
      )
    }
    return res.status(status).type('html').send(
      consoleUnavailablePage({ title: 'Error', message: revRes.error || 'Could not revoke key.' })
    )
  }

  return res.redirect(303, '/console?notice=key_revoked')
})

// POST /console/trial/claim — re-evaluates stored verified GitHub profile (never accepts eligibility claims from browser body)
consoleRouter.post('/trial/claim', async (req, res) => {
  const cfg = req.consoleConfig
  const auth = await resolveAuthenticatedSession(req, cfg)
  if (!auth) return res.redirect(303, '/console')
  if (!verifyCsrf(req, auth)) {
    return res.status(403).type('html').send(
      consoleUnavailablePage({ title: 'Forbidden', message: 'Invalid CSRF token.' })
    )
  }

  const rl = trialClaimLimiter.check(`${getClientIp(req)}:${auth.account.account_id}`)
  if (!rl.allowed) {
    res.set('Retry-After', String(rl.retryAfterSec))
    const dash = await loadDashboardData(auth.account.account_id)
    if (dash.ok) {
      return res.status(429).type('html').send(
        consoleDashboardPage(
          buildDashboardProps(dash.data, cfg, auth, {
            error: 'Too many trial claim attempts. Please wait a few minutes and try again.',
          })
        )
      )
    }
    return res.status(429).type('html').send(
      consoleUnavailablePage({ title: 'Too Many Requests', message: 'Please wait and try again.' })
    )
  }

  const claimBody = {}
  if (
    cfg.stripeLiveBillingEnabled === true &&
    typeof req.body?.setup_intent_id === 'string' &&
    req.body.setup_intent_id.trim().length > 0
  ) {
    claimBody.method = 'stripe_setup_intent'
    claimBody.setup_intent_id = req.body.setup_intent_id.trim()
  }

  const claimRes = await callRouterInternal({
    method: 'POST',
    path: `/internal/accounts/${encodeURIComponent(auth.account.account_id)}/trial/claim`,
    body: claimBody,
  })

  const dash = await loadDashboardData(auth.account.account_id)
  if (!dash.ok) {
    return res.status(502).type('html').send(
      consoleUnavailablePage({ title: 'Error', message: dash.error || 'Could not refresh console.' })
    )
  }

  if (!claimRes.ok) {
    const status = [400, 403, 404, 409].includes(claimRes.status) ? claimRes.status : 502
    return res.status(status).type('html').send(
      consoleDashboardPage(
        buildDashboardProps(dash.data, cfg, auth, {
          error: claimRes.error || 'Could not claim free trial credit.',
        })
      )
    )
  }

  const notice = claimRes.data?.idempotent
    ? 'Your $1.00 free trial credit is already active.'
    : 'Free $1.00 trial credit claimed ($0.25 Paid Trial + $0.75 Zero-COGS Trial).'
  return res.status(200).type('html').send(
    consoleDashboardPage(buildDashboardProps(dash.data, cfg, auth, { notice }))
  )
})

// POST /console/waitlist/join — idempotently joins Live USD Beta waitlist when live billing is disabled
consoleRouter.post('/waitlist/join', async (req, res) => {
  const cfg = req.consoleConfig
  const auth = await resolveAuthenticatedSession(req, cfg)
  if (!auth) return res.redirect(303, '/console')
  if (!verifyCsrf(req, auth)) {
    return res.status(403).type('html').send(
      consoleUnavailablePage({ title: 'Forbidden', message: 'Invalid CSRF token.' })
    )
  }

  const rl = waitlistJoinLimiter.check(`${getClientIp(req)}:${auth.account.account_id}`)
  if (!rl.allowed) {
    res.set('Retry-After', String(rl.retryAfterSec))
    const dash = await loadDashboardData(auth.account.account_id)
    if (dash.ok) {
      return res.status(429).type('html').send(
        consoleDashboardPage(
          buildDashboardProps(dash.data, cfg, auth, {
            error: 'Too many waitlist requests. Please wait a few minutes and try again.',
          })
        )
      )
    }
    return res.status(429).type('html').send(
      consoleUnavailablePage({ title: 'Too Many Requests', message: 'Please wait and try again.' })
    )
  }

  const wlRes = await callRouterInternal({
    method: 'POST',
    path: `/internal/accounts/${encodeURIComponent(auth.account.account_id)}/waitlist`,
    body: {},
  })

  const dash = await loadDashboardData(auth.account.account_id)
  if (!dash.ok) {
    return res.status(502).type('html').send(
      consoleUnavailablePage({ title: 'Error', message: dash.error || 'Could not refresh console.' })
    )
  }

  if (!wlRes.ok) {
    const status = [400, 404, 409].includes(wlRes.status) ? wlRes.status : 502
    return res.status(status).type('html').send(
      consoleDashboardPage(
        buildDashboardProps(dash.data, cfg, auth, {
          error: wlRes.error || 'Could not join Live USD Beta waitlist.',
        })
      )
    )
  }

  return res.status(200).type('html').send(
    consoleDashboardPage(
      buildDashboardProps(dash.data, cfg, auth, {
        notice: 'Live USD Beta Waitlist Confirmed — we will notify you when paid top-ups open.',
      })
    )
  )
})

// POST /console/billing/checkout — starts a Stripe Checkout session for a monthly plan or closed-loop USD credit pack
consoleRouter.post('/billing/checkout', async (req, res) => {
  const cfg = req.consoleConfig
  const auth = await resolveAuthenticatedSession(req, cfg)
  if (!auth) return res.redirect(303, '/console')
  if (!verifyCsrf(req, auth)) {
    return res.status(403).type('html').send(
      consoleUnavailablePage({ title: 'Forbidden', message: 'Invalid CSRF token.' })
    )
  }
  if (cfg.stripeLiveBillingEnabled !== true) {
    return res.status(403).type('html').send(
      consoleUnavailablePage({ title: 'Billing Not Enabled', message: 'Live USD billing is not enabled on this server.' })
    )
  }

  const rl = billingActionLimiter.check(`${getClientIp(req)}:${auth.account.account_id}`)
  if (!rl.allowed) {
    res.set('Retry-After', String(rl.retryAfterSec))
    const dash = await loadDashboardData(auth.account.account_id)
    if (dash.ok) {
      return res.status(429).type('html').send(
        consoleDashboardPage(
          buildDashboardProps(dash.data, cfg, auth, {
            error: 'Too many billing checkout requests. Please wait a few minutes and try again.',
          })
        )
      )
    }
    return res.status(429).type('html').send(
      consoleUnavailablePage({ title: 'Too Many Requests', message: 'Please wait and try again.' })
    )
  }

  const kind = typeof req.body?.kind === 'string' ? req.body.kind.trim() : ''
  const itemId = typeof req.body?.item_id === 'string' ? req.body.item_id.trim() : ''
  const allowedItems = ALLOWED_CHECKOUT_ITEMS[kind]
  if (!allowedItems || !allowedItems.has(itemId)) {
    const dash = await loadDashboardData(auth.account.account_id)
    if (dash.ok) {
      return res.status(400).type('html').send(
        consoleDashboardPage(
          buildDashboardProps(dash.data, cfg, auth, {
            error: 'Invalid billing plan or credit pack selected.',
          })
        )
      )
    }
    return res.status(400).type('html').send(
      consoleUnavailablePage({ title: 'Bad Request', message: 'Invalid billing selection.' })
    )
  }

  const checkoutRes = await callRouterInternal({
    method: 'POST',
    path: `/internal/accounts/${encodeURIComponent(auth.account.account_id)}/billing/checkout`,
    body: { kind, item_id: itemId },
  })

  if (!checkoutRes.ok) {
    const status = [400, 403, 404, 409].includes(checkoutRes.status) ? checkoutRes.status : 502
    const dash = await loadDashboardData(auth.account.account_id)
    if (dash.ok) {
      return res.status(status).type('html').send(
        consoleDashboardPage(
          buildDashboardProps(dash.data, cfg, auth, {
            error: checkoutRes.error || 'Could not start Stripe Checkout session.',
          })
        )
      )
    }
    return res.status(status).type('html').send(
      consoleUnavailablePage({ title: 'Billing Error', message: checkoutRes.error || 'Could not start checkout.' })
    )
  }

  const redirectUrl = checkoutRes.data?.url
  if (!isValidStripeCheckoutUrl(redirectUrl)) {
    const dash = await loadDashboardData(auth.account.account_id)
    if (dash.ok) {
      return res.status(502).type('html').send(
        consoleDashboardPage(
          buildDashboardProps(dash.data, cfg, auth, {
            error: 'Billing service returned an untrusted checkout URL.',
          })
        )
      )
    }
    return res.status(502).type('html').send(
      consoleUnavailablePage({ title: 'Billing Error', message: 'Untrusted checkout redirect URL.' })
    )
  }

  return res.redirect(303, redirectUrl)
})

// POST /console/billing/portal — redirects to Stripe Customer Portal for managing subscriptions & payment methods
consoleRouter.post('/billing/portal', async (req, res) => {
  const cfg = req.consoleConfig
  const auth = await resolveAuthenticatedSession(req, cfg)
  if (!auth) return res.redirect(303, '/console')
  if (!verifyCsrf(req, auth)) {
    return res.status(403).type('html').send(
      consoleUnavailablePage({ title: 'Forbidden', message: 'Invalid CSRF token.' })
    )
  }
  if (cfg.stripeLiveBillingEnabled !== true) {
    return res.status(403).type('html').send(
      consoleUnavailablePage({ title: 'Billing Not Enabled', message: 'Live USD billing is not enabled on this server.' })
    )
  }

  const rl = billingActionLimiter.check(`${getClientIp(req)}:${auth.account.account_id}`)
  if (!rl.allowed) {
    res.set('Retry-After', String(rl.retryAfterSec))
    const dash = await loadDashboardData(auth.account.account_id)
    if (dash.ok) {
      return res.status(429).type('html').send(
        consoleDashboardPage(
          buildDashboardProps(dash.data, cfg, auth, {
            error: 'Too many billing portal requests. Please wait a few minutes and try again.',
          })
        )
      )
    }
    return res.status(429).type('html').send(
      consoleUnavailablePage({ title: 'Too Many Requests', message: 'Please wait and try again.' })
    )
  }

  const portalRes = await callRouterInternal({
    method: 'POST',
    path: `/internal/accounts/${encodeURIComponent(auth.account.account_id)}/billing/portal`,
    body: {},
  })

  if (!portalRes.ok) {
    const status = [400, 403, 404, 409].includes(portalRes.status) ? portalRes.status : 502
    const dash = await loadDashboardData(auth.account.account_id)
    if (dash.ok) {
      return res.status(status).type('html').send(
        consoleDashboardPage(
          buildDashboardProps(dash.data, cfg, auth, {
            error: portalRes.error || 'Could not open Stripe Customer Portal.',
          })
        )
      )
    }
    return res.status(status).type('html').send(
      consoleUnavailablePage({ title: 'Billing Error', message: portalRes.error || 'Could not open billing portal.' })
    )
  }

  const redirectUrl = portalRes.data?.url
  if (!isValidStripePortalUrl(redirectUrl)) {
    const dash = await loadDashboardData(auth.account.account_id)
    if (dash.ok) {
      return res.status(502).type('html').send(
        consoleDashboardPage(
          buildDashboardProps(dash.data, cfg, auth, {
            error: 'Billing service returned an untrusted billing portal URL.',
          })
        )
      )
    }
    return res.status(502).type('html').send(
      consoleUnavailablePage({ title: 'Billing Error', message: 'Untrusted portal redirect URL.' })
    )
  }

  return res.redirect(303, redirectUrl)
})

// GET /console/device — pure read, NEVER mutates state
consoleRouter.get('/device', async (req, res) => {
  const cfg = req.consoleConfig
  const auth = await resolveAuthenticatedSession(req, cfg)
  const rawCode = typeof req.query.user_code === 'string' ? req.query.user_code.trim() : ''
  if (!auth) {
    const nextUrl = rawCode
      ? `/console/device?user_code=${encodeURIComponent(rawCode)}`
      : '/console/device'
    return res.redirect(302, `/console?next=${encodeURIComponent(nextUrl)}`)
  }

  if (!rawCode) {
    return res.status(200).type('html').send(
      consoleDevicePage({
        account: auth.account,
        userCode: '',
        device: null,
        csrfToken: auth.csrfToken,
      })
    )
  }

  const rl = deviceUiIpLimiter.check(getClientIp(req))
  if (!rl.allowed) {
    res.set('Retry-After', String(rl.retryAfterSec))
    return res.status(429).type('html').send(
      consoleDevicePage({
        account: auth.account,
        userCode: rawCode,
        device: null,
        csrfToken: auth.csrfToken,
        error: 'Too many device lookups. Please wait and try again.',
      })
    )
  }

  const lookup = await callRouterInternal({
    method: 'GET',
    path: `/internal/auth/device/lookup?user_code=${encodeURIComponent(rawCode)}`,
  })
  if (!lookup.ok) {
    const status = [400, 404].includes(lookup.status) ? lookup.status : 502
    return res.status(status).type('html').send(
      consoleDevicePage({
        account: auth.account,
        userCode: rawCode,
        device: null,
        csrfToken: auth.csrfToken,
        error: status === 404 || status === 400
          ? 'Device code not found or invalid format.'
          : 'Could not look up device code.',
      })
    )
  }

  return res.status(200).type('html').send(
    consoleDevicePage({
      account: auth.account,
      userCode: lookup.data.device.user_code,
      device: lookup.data.device,
      csrfToken: auth.csrfToken,
    })
  )
})

// POST /console/device/approve
consoleRouter.post('/device/approve', async (req, res) => {
  const cfg = req.consoleConfig
  const auth = await resolveAuthenticatedSession(req, cfg)
  if (!auth) return res.redirect(303, '/console')
  if (!verifyCsrf(req, auth)) {
    return res.status(403).type('html').send(
      consoleUnavailablePage({ title: 'Forbidden', message: 'Invalid CSRF token.' })
    )
  }

  const rl = deviceUiIpLimiter.check(getClientIp(req))
  if (!rl.allowed) {
    res.set('Retry-After', String(rl.retryAfterSec))
    return res.status(429).type('html').send(
      consoleDevicePage({
        account: auth.account,
        userCode: typeof req.body?.user_code === 'string' ? req.body.user_code : '',
        device: null,
        csrfToken: auth.csrfToken,
        error: 'Too many device authorization attempts. Please wait and try again.',
      })
    )
  }

  const userCode = typeof req.body?.user_code === 'string' ? req.body.user_code.trim() : ''
  const approveRes = await callRouterInternal({
    method: 'POST',
    path: '/internal/auth/device/approve',
    body: {
      user_code: userCode,
      account_id: auth.account.account_id,
      max_usd_per_run: req.body?.max_usd_per_run,
      max_usd_daily: req.body?.max_usd_daily,
      expires_at: req.body?.expires_at,
      allowed_capabilities: req.body?.allowed_capabilities,
      allowed_tiers: req.body?.allowed_tiers,
    },
  })

  if (!approveRes.ok) {
    const status = [400, 404].includes(approveRes.status) ? approveRes.status : 502
    return res.status(status).type('html').send(
      consoleDevicePage({
        account: auth.account,
        userCode,
        device: null,
        csrfToken: auth.csrfToken,
        error: approveRes.error || 'Could not approve device code.',
      })
    )
  }

  return res.status(200).type('html').send(
    consoleDevicePage({
      account: auth.account,
      userCode: approveRes.data.user_code,
      device: { user_code: approveRes.data.user_code, status: 'approved' },
      csrfToken: auth.csrfToken,
      notice: 'Device approved! You can return to your terminal now.',
    })
  )
})

// POST /console/device/deny
consoleRouter.post('/device/deny', async (req, res) => {
  const cfg = req.consoleConfig
  const auth = await resolveAuthenticatedSession(req, cfg)
  if (!auth) return res.redirect(303, '/console')
  if (!verifyCsrf(req, auth)) {
    return res.status(403).type('html').send(
      consoleUnavailablePage({ title: 'Forbidden', message: 'Invalid CSRF token.' })
    )
  }

  const rl = deviceUiIpLimiter.check(getClientIp(req))
  if (!rl.allowed) {
    res.set('Retry-After', String(rl.retryAfterSec))
    return res.status(429).type('html').send(
      consoleDevicePage({
        account: auth.account,
        userCode: typeof req.body?.user_code === 'string' ? req.body.user_code : '',
        device: null,
        csrfToken: auth.csrfToken,
        error: 'Too many device authorization attempts. Please wait and try again.',
      })
    )
  }

  const userCode = typeof req.body?.user_code === 'string' ? req.body.user_code.trim() : ''
  const denyRes = await callRouterInternal({
    method: 'POST',
    path: '/internal/auth/device/deny',
    body: {
      user_code: userCode,
      account_id: auth.account.account_id,
    },
  })

  if (!denyRes.ok) {
    const status = [400, 404].includes(denyRes.status) ? denyRes.status : 502
    return res.status(status).type('html').send(
      consoleDevicePage({
        account: auth.account,
        userCode,
        device: null,
        csrfToken: auth.csrfToken,
        error: denyRes.error || 'Could not deny device code.',
      })
    )
  }

  return res.status(200).type('html').send(
    consoleDevicePage({
      account: auth.account,
      userCode: denyRes.data.user_code,
      device: { user_code: denyRes.data.user_code, status: 'denied' },
      csrfToken: auth.csrfToken,
      notice: 'Device authorization request denied.',
    })
  )
})

// ─── Public RFC 8628 CLI Device Proxy Router (/v1/auth/device/*) ─────────────
const deviceAuthRouter = Router()

deviceAuthRouter.use((req, res, next) => {
  res.set('Cache-Control', 'no-store')
  res.set('Cross-Origin-Resource-Policy', 'cross-origin')
  res.set('Access-Control-Allow-Origin', '*')
  res.set('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type')
  res.set('Access-Control-Expose-Headers', 'Retry-After')
  if (req.method === 'OPTIONS') {
    res.set('Access-Control-Max-Age', '86400')
    return res.status(204).end()
  }
  next()
})

deviceAuthRouter.post('/start', async (req, res) => {
  const rl = deviceStartIpLimiter.check(getClientIp(req))
  if (!rl.allowed) {
    res.set('Retry-After', String(rl.retryAfterSec))
    return res.status(429).json({
      error: 'too_many_requests',
      error_description: 'Too many device authorization requests',
    })
  }

  const cfg = readConsoleConfig()
  if (!cfg.routerInternal.enabled) {
    return res.status(503).json({
      error: 'service_unavailable',
      error_description: 'Device authorization is not configured',
    })
  }

  const result = await callRouterInternal({
    method: 'POST',
    path: '/internal/auth/device/start',
    body: {},
  })
  if (!result.ok) {
    const status = result.status === 503 || result.status === 504 ? result.status : 502
    return res.status(status).json({
      error: 'upstream_error',
      error_description: result.error || 'Router device start failed',
    })
  }
  return res.status(200).json(result.data)
})

deviceAuthRouter.post('/poll', async (req, res) => {
  const rl = devicePollIpLimiter.check(getClientIp(req))
  if (!rl.allowed) {
    res.set('Retry-After', String(rl.retryAfterSec))
    return res.status(429).json({
      error: 'too_many_requests',
      error_description: 'Too many device poll requests',
    })
  }

  const cfg = readConsoleConfig()
  if (!cfg.routerInternal.enabled) {
    return res.status(503).json({
      error: 'service_unavailable',
      error_description: 'Device authorization is not configured',
    })
  }

  const deviceCode = typeof req.body?.device_code === 'string' ? req.body.device_code.trim() : ''
  if (!deviceCode) {
    return res.status(400).json({
      error: 'invalid_request',
      error_description: 'device_code is required',
    })
  }

  const result = await callRouterInternal({
    method: 'POST',
    path: '/internal/auth/device/poll',
    body: { device_code: deviceCode },
  })
  if (!result.ok) {
    if (result.status === 400 && result.data && typeof result.data.error === 'string') {
      return res.status(400).json({
        error: result.data.error,
        error_description: sanitizeConsoleSecretText(result.data.error_description || result.data.error),
        ...(result.data.interval !== undefined ? { interval: result.data.interval } : {}),
      })
    }
    const status = result.status === 503 || result.status === 504 ? result.status : 502
    return res.status(status).json({
      error: 'upstream_error',
      error_description: result.error || 'Router device poll failed',
    })
  }

  return res.status(200).json(result.data)
})

// Catch-all so unmatched /v1/auth/device/* requests never fall through to routerProxy
// after express.json() has already drained the request stream.
deviceAuthRouter.use((req, res) => {
  if ((req.path === '/start' || req.path === '/poll') && req.method !== 'POST') {
    res.set('Allow', 'POST, OPTIONS')
    return res.status(405).json({
      error: 'method_not_allowed',
      error_description: 'Use POST for device authorization endpoints',
    })
  }
  return res.status(404).json({
    error: 'not_found',
    error_description: 'Unknown device authorization endpoint',
  })
})

export { consoleRouter, deviceAuthRouter }
