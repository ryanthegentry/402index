import { Router } from 'express'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { readOutcomesSyncConfig, redactSecrets } from '../services/outcomes-sync.js'
import { claimProviderBetaCredit } from './api/beta.js'
import {
  consoleDashboardPage,
  consoleDevicePage,
  consoleLoginPage,
  consoleUnavailablePage,
} from '../views/console.js'

const DEFAULT_CONSOLE_PUBLIC_URL = 'https://402index.io'
const ROUTER_PROXY_TIMEOUT_MS = 8_000
const GITHUB_FETCH_TIMEOUT_MS = 8_000
const MAX_PROXY_RESPONSE_BYTES = 256 * 1024 // 256 KiB

const SESSION_COOKIE_NAME = 'c402_session'
const OAUTH_STATE_COOKIE_NAME = 'c402_oauth_state'
const PREAUTH_CSRF_COOKIE_NAME = 'c402_preauth_csrf'
const SESSION_COOKIE_MAX_AGE_SEC = 24 * 60 * 60 // 24 hours
const OAUTH_STATE_COOKIE_MAX_AGE_SEC = 600 // 10 min
const PREAUTH_CSRF_COOKIE_MAX_AGE_SEC = 900 // 15 min

const VK_ID_RE = /^[A-Za-z0-9_-]{1,128}$/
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

const tokenAuthIpLimiter = createBoundedRateLimiter({ maxRequests: 10, windowMs: 15 * 60_000 })
const accountCreateIpLimiter = createBoundedRateLimiter({ maxRequests: 10, windowMs: 15 * 60_000 })
const deviceUiIpLimiter = createBoundedRateLimiter({ maxRequests: 20, windowMs: 15 * 60_000 })
const deviceStartIpLimiter = createBoundedRateLimiter({ maxRequests: 20, windowMs: 15 * 60_000 })
const devicePollIpLimiter = createBoundedRateLimiter({ maxRequests: 120, windowMs: 15 * 60_000 })
const trialClaimLimiter = createBoundedRateLimiter({ maxRequests: 10, windowMs: 15 * 60_000 })
const billingActionLimiter = createBoundedRateLimiter({ maxRequests: 10, windowMs: 15 * 60_000 })
const betaRedeemIpLimiter = createBoundedRateLimiter({ maxRequests: 10, windowMs: 15 * 60_000 })
const betaProviderClaimIpLimiter = createBoundedRateLimiter({ maxRequests: 10, windowMs: 15 * 60_000 })

const ALLOWED_CHECKOUT_ITEMS = {
  plan: new Set(['starter', 'builder', 'scale']),
  credit_pack: new Set(['pack_10', 'pack_25', 'pack_100']),
}

const ALLOWED_ZAPRITE_PACKS = new Set([
  'pack_5',
  'pack_10',
  'pack_25',
  'pack_50',
  'pack_100',
  'pack_250',
  'pack_500',
])
const ZAPRITE_RESERVATION_ID_RE = /^zptres_[0-9a-f]{32}$/
const ZAPRITE_INTERNAL_TIMEOUT_MS = 10_000

function isValidZapriteCheckoutUrl(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) return false
  try {
    const parsed = new URL(raw)
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname === 'pay.zaprite.com' &&
      parsed.port === '' &&
      parsed.username === '' &&
      parsed.password === '' &&
      parsed.pathname.startsWith('/order/') &&
      parsed.pathname.length > '/order/'.length
    )
  } catch {
    return false
  }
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
  tokenAuthIpLimiter.reset()
  accountCreateIpLimiter.reset()
  deviceUiIpLimiter.reset()
  deviceStartIpLimiter.reset()
  devicePollIpLimiter.reset()
  trialClaimLimiter.reset()
  billingActionLimiter.reset()
  betaRedeemIpLimiter.reset()
  betaProviderClaimIpLimiter.reset()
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
    'TRIAL_DEDUP_PEPPER',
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
  text = text.replace(/\b(?:402r_[0-9a-f]+|402a_[A-Za-z0-9_-]+|beta_[A-Za-z0-9_-]+|gh[opusr]_[A-Za-z0-9_]+|vk_[0-9a-f]{32}\.[A-Za-z0-9_-]+)/g, '[REDACTED]')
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
      csrfToken,
      ...opts,
    })
  )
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

async function callRouterInternal({
  method = 'GET',
  path,
  body,
  env = process.env,
  timeoutMs = ROUTER_PROXY_TIMEOUT_MS,
}) {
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
    signal: AbortSignal.timeout(timeoutMs),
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

  let zapriteReturnNotice = null
  let zapriteReturnError = null
  if (req.query.notice === 'zaprite_return') {
    const rawResId = typeof req.query.reservation_id === 'string' ? req.query.reservation_id.trim() : ''
    if (ZAPRITE_RESERVATION_ID_RE.test(rawResId)) {
      try {
        const reconcile = await callRouterInternal({
          method: 'GET',
          path: `/internal/accounts/${encodeURIComponent(auth.account.account_id)}/billing/zaprite/orders/${encodeURIComponent(rawResId)}`,
          timeoutMs: ZAPRITE_INTERNAL_TIMEOUT_MS,
        })
        if (reconcile.ok && reconcile.data) {
          const st = reconcile.data.status
          if (st === 'credited') {
            zapriteReturnNotice = 'Zaprite top-up confirmed! Your prepaid USD balance has been credited.'
          } else if (st === 'processing') {
            zapriteReturnNotice = 'Your Zaprite payment is confirming. Refresh shortly once settlement completes.'
          } else if (st === 'underpaid') {
            zapriteReturnError = 'Zaprite order is marked underpaid. Please complete payment on the checkout invoice or contact support.'
          } else if (st === 'open') {
            zapriteReturnNotice = 'Your Zaprite checkout invoice is still open awaiting payment.'
          } else if (st === 'over_cap_review') {
            zapriteReturnError = 'Payment received, but crediting was held for closed-loop $2,000 cap review.'
          } else if (st === 'frozen_review') {
            zapriteReturnError = 'Payment received while account is frozen and has been flagged for review.'
          } else if (st === 'expired') {
            zapriteReturnError = 'Your Zaprite top-up invoice expired before payment settled.'
          } else {
            zapriteReturnNotice = 'Returned from Zaprite checkout. Your balance will update once payment confirms.'
          }
        } else {
          zapriteReturnNotice = 'Returned from Zaprite checkout. Your balance will update shortly once payment confirms.'
        }
      } catch {
        zapriteReturnNotice = 'Returned from Zaprite checkout. Your balance will update shortly once payment confirms.'
      }
    } else {
      zapriteReturnNotice = 'Returned from Zaprite checkout. Your balance will update shortly once payment confirms.'
    }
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
    zapriteReturnNotice ??
    (req.query.notice === 'key_revoked'
      ? 'API key revoked.'
      : req.query.notice === 'trial_claimed'
        ? 'Free $1.00 trial credit claimed.'
        : req.query.notice === 'billing_success'
          ? 'Payment completed! Your USD balance and subscription status will update shortly.'
          : req.query.notice === 'billing_canceled'
            ? 'Checkout canceled. No charge was made.'
            : null)
  return res.status(200).type('html').send(
    consoleDashboardPage(buildDashboardProps(dash.data, cfg, auth, { notice, error: zapriteReturnError }))
  )
})

// POST /console/auth/token — Mullvad 402a_ token-paste sign-in
consoleRouter.post('/auth/token', async (req, res) => {
  const cfg = req.consoleConfig
  const nextPath = sanitizeNextPath(typeof req.body?.next === 'string' ? req.body.next : '/console')

  if (!verifyPreauthCsrf(req, cfg)) {
    return renderConsoleLoginPage(req, res, cfg, 403, {
      error: 'Invalid or expired sign-in form. Please try again.',
      next: nextPath,
    })
  }

  const ipCheck = tokenAuthIpLimiter.check(getClientIp(req))
  if (!ipCheck.allowed) {
    res.set('Retry-After', String(ipCheck.retryAfterSec))
    return renderConsoleLoginPage(req, res, cfg, 429, {
      error: 'Too many sign-in attempts. Please wait a few minutes and try again.',
      next: nextPath,
    })
  }

  const rawToken = typeof req.body?.account_token === 'string'
    ? req.body.account_token.trim()
    : typeof req.body?.token === 'string'
      ? req.body.token.trim()
      : ''
  if (!rawToken) {
    return renderConsoleLoginPage(req, res, cfg, 400, {
      error: 'Please paste your 402a_ account token.',
      next: nextPath,
    })
  }

  const oldSessionToken = readExistingSessionCookie(req)

  const authRes = await callRouterInternal({
    method: 'POST',
    path: '/internal/accounts/auth/token',
    body: { account_token: rawToken },
  })
  if (!authRes.ok) {
    const status = [400, 401, 403].includes(authRes.status) ? authRes.status : 502
    const msg = status === 401
      ? 'Invalid account token. Please check your 402a_ token and try again.'
      : status === 403
        ? (authRes.error || 'Account is frozen.')
        : status === 400
          ? (authRes.error || 'Invalid account token format.')
          : 'Unable to sign in right now. Please try again.'
    return renderConsoleLoginPage(req, res, cfg, status, {
      error: msg,
      next: nextPath,
    })
  }

  const newSessionToken =
    typeof authRes.data?.session?.token === 'string' ? authRes.data.session.token.trim() : ''
  if (!newSessionToken) {
    return renderConsoleLoginPage(req, res, cfg, 502, {
      error: 'Unable to sign in right now. Please try again.',
      next: nextPath,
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
  return res.redirect(303, nextPath)
})

// POST /console/accounts/create — create anonymous Mullvad account & render one-time 402a_ token directly in 200 no-store
consoleRouter.post('/accounts/create', async (req, res) => {
  const cfg = req.consoleConfig

  if (!verifyPreauthCsrf(req, cfg)) {
    return renderConsoleLoginPage(req, res, cfg, 403, {
      error: 'Invalid or expired form. Please try again.',
    })
  }

  const ipCheck = accountCreateIpLimiter.check(getClientIp(req))
  if (!ipCheck.allowed) {
    res.set('Retry-After', String(ipCheck.retryAfterSec))
    return renderConsoleLoginPage(req, res, cfg, 429, {
      error: 'Too many account creation requests. Please wait a few minutes and try again.',
    })
  }

  const oldSessionToken = readExistingSessionCookie(req)

  const createRes = await callRouterInternal({
    method: 'POST',
    path: '/internal/accounts/create',
    body: {},
  })
  if (!createRes.ok) {
    const status = createRes.status === 429 ? 429 : 502
    if (status === 429 && createRes.retryAfter) res.set('Retry-After', createRes.retryAfter)
    return renderConsoleLoginPage(req, res, cfg, status, {
      error: status === 429
        ? 'Too many account creation requests. Please wait and try again.'
        : 'Could not create an anonymous account right now. Please try again.',
    })
  }

  const account = createRes.data?.account
  const accountToken =
    typeof createRes.data?.account_token === 'string' ? createRes.data.account_token.trim() : ''
  const newSessionToken =
    typeof createRes.data?.session?.token === 'string' ? createRes.data.session.token.trim() : ''
  if (!account?.account_id || !accountToken || !newSessionToken) {
    return renderConsoleLoginPage(req, res, cfg, 502, {
      error: 'Could not create an anonymous account right now. Please try again.',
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

  const newAuth = {
    sessionToken: newSessionToken,
    csrfToken: deriveCsrfToken(cfg.sessionSecret, newSessionToken),
    account,
    balance: createRes.data.balance,
    session: createRes.data.session,
  }

  res.set('Cache-Control', 'no-store')
  const dash = await loadDashboardData(account.account_id)
  if (!dash.ok) {
    return res.status(200).type('html').send(
      consoleDashboardPage({
        account: newAuth.account,
        balance: newAuth.balance,
        trial: null,
        billing: null,
        liveBillingEnabled: false,
        keys: [],
        history: [],
        csrfToken: newAuth.csrfToken,
        createdAccountToken: accountToken,
        error: 'Your anonymous account was created below, but refreshing your dashboard failed. Copy your one-time 402a_ token before leaving — lost unpaid tokens are non-recoverable.',
      })
    )
  }

  return res.status(200).type('html').send(
    consoleDashboardPage(
      buildDashboardProps(dash.data, cfg, newAuth, {
        createdAccountToken: accountToken,
      })
    )
  )
})

// POST /console/beta/redeem — redeem single-use $5 closed-beta invite code over private mesh
consoleRouter.post('/beta/redeem', async (req, res) => {
  const cfg = req.consoleConfig

  if (!verifyPreauthCsrf(req, cfg)) {
    return renderConsoleLoginPage(req, res, cfg, 403, {
      error: 'Invalid or expired form. Please try again.',
    })
  }

  const ipCheck = betaRedeemIpLimiter.check(getClientIp(req))
  if (!ipCheck.allowed) {
    res.set('Retry-After', String(ipCheck.retryAfterSec))
    return renderConsoleLoginPage(req, res, cfg, 429, {
      error: 'Too many invite redemption attempts. Please wait a few minutes and try again.',
    })
  }

  const code = typeof req.body?.code === 'string' ? req.body.code.trim() : ''
  if (!code) {
    return renderConsoleLoginPage(req, res, cfg, 400, {
      error: 'Please enter a beta_ invite code.',
    })
  }

  const oldSessionToken = readExistingSessionCookie(req)

  const redeemRes = await callRouterInternal({
    method: 'POST',
    path: '/internal/beta/redeem',
    body: { code, create_session: true },
  })
  if (!redeemRes.ok) {
    const status = [400, 403, 404, 409, 410, 429, 503].includes(redeemRes.status) ? redeemRes.status : 502
    const msg = [400, 403, 404, 409, 410, 429, 503].includes(redeemRes.status)
      ? (redeemRes.error || 'Invite code could not be redeemed.')
      : 'Unable to redeem closed-beta invite right now. Please try again.'
    return renderConsoleLoginPage(req, res, cfg, status, { error: msg })
  }

  const account = redeemRes.data?.account
  const accountToken =
    typeof redeemRes.data?.account_token === 'string' ? redeemRes.data.account_token.trim() : ''
  const newSessionToken =
    typeof redeemRes.data?.session?.token === 'string' ? redeemRes.data.session.token.trim() : ''
  const mintedToken =
    typeof redeemRes.data?.key?.token === 'string'
      ? redeemRes.data.key.token.trim()
      : typeof redeemRes.data?.api_key === 'string'
        ? redeemRes.data.api_key.trim()
        : null
  const mintedVkId =
    typeof redeemRes.data?.key?.vk_id === 'string'
      ? redeemRes.data.key.vk_id.trim()
      : typeof redeemRes.data?.vk_id === 'string'
        ? redeemRes.data.vk_id.trim()
        : null

  if (!account?.account_id || !accountToken || !newSessionToken || !mintedToken) {
    return renderConsoleLoginPage(req, res, cfg, 502, {
      error: 'Unable to redeem closed-beta invite right now. Please try again.',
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

  const newAuth = {
    sessionToken: newSessionToken,
    csrfToken: deriveCsrfToken(cfg.sessionSecret, newSessionToken),
    account,
    balance: redeemRes.data.balance,
    session: redeemRes.data.session,
  }
  const notice = 'Closed-beta invite redeemed ($5.00 credit up to $0.25/call). Save both one-time credentials below — lost unpaid 402a_ tokens are non-recoverable.'

  res.set('Cache-Control', 'no-store')
  const dash = await loadDashboardData(account.account_id)
  if (!dash.ok) {
    return res.status(200).type('html').send(
      consoleDashboardPage({
        account: newAuth.account,
        balance: newAuth.balance,
        trial: {
          granted: true,
          grant_method: 'beta_invite',
          beta_paid_micros: redeemRes.data?.beta?.credit_micros ?? 5_000_000,
          max_price_micros: redeemRes.data?.beta?.max_price_micros ?? 250_000,
          excluded_host: redeemRes.data?.beta?.excluded_host ?? null,
        },
        billing: null,
        liveBillingEnabled: false,
        keys: [],
        history: [],
        csrfToken: newAuth.csrfToken,
        createdAccountToken: accountToken,
        mintedToken,
        mintedVkId,
        notice,
        error: 'Your closed-beta account and API key were created below, but refreshing your dashboard failed. Copy both one-time credentials before leaving — lost unpaid 402a_ tokens are non-recoverable.',
      })
    )
  }

  return res.status(200).type('html').send(
    consoleDashboardPage(
      buildDashboardProps(dash.data, cfg, newAuth, {
        createdAccountToken: accountToken,
        mintedToken,
        mintedVkId,
        notice,
      })
    )
  )
})

// POST /console/beta/claim-provider-credit — self-serve verified-domain $5 closed-beta claim
consoleRouter.post('/beta/claim-provider-credit', async (req, res) => {
  const cfg = req.consoleConfig

  if (!verifyPreauthCsrf(req, cfg)) {
    return renderConsoleLoginPage(req, res, cfg, 403, {
      error: 'Invalid or expired form. Please try again.',
    })
  }

  const ipCheck = betaProviderClaimIpLimiter.check(getClientIp(req))
  if (!ipCheck.allowed) {
    res.set('Retry-After', String(ipCheck.retryAfterSec))
    return renderConsoleLoginPage(req, res, cfg, 429, {
      error: 'Too many provider credit claim attempts. Please wait a few minutes and try again.',
    })
  }

  const domain = typeof req.body?.domain === 'string' ? req.body.domain.trim() : ''
  const verificationToken =
    typeof req.body?.verification_token === 'string' ? req.body.verification_token.trim() : ''
  if (!domain || !verificationToken) {
    return renderConsoleLoginPage(req, res, cfg, 400, {
      error: 'Please enter both your verified domain and domain verification token.',
    })
  }

  const oldSessionToken = readExistingSessionCookie(req)

  const claimRes = await claimProviderBetaCredit({
    domain,
    verificationToken,
    createSession: true,
  })
  if (!claimRes.ok) {
    const status = [400, 403, 404, 409, 410, 429, 503].includes(claimRes.status) ? claimRes.status : 502
    return renderConsoleLoginPage(req, res, cfg, status, {
      error: sanitizeConsoleSecretText(claimRes.error || 'Could not claim provider beta credit.'),
    })
  }

  const account = claimRes.data?.account
  const accountToken =
    typeof claimRes.data?.account_token === 'string' ? claimRes.data.account_token.trim() : ''
  const newSessionToken =
    typeof claimRes.data?.session?.token === 'string' ? claimRes.data.session.token.trim() : ''
  const mintedToken =
    typeof claimRes.data?.key?.token === 'string'
      ? claimRes.data.key.token.trim()
      : typeof claimRes.data?.api_key === 'string'
        ? claimRes.data.api_key.trim()
        : null
  const mintedVkId =
    typeof claimRes.data?.key?.vk_id === 'string'
      ? claimRes.data.key.vk_id.trim()
      : typeof claimRes.data?.vk_id === 'string'
        ? claimRes.data.vk_id.trim()
        : null

  if (!account?.account_id || !accountToken || !newSessionToken || !mintedToken) {
    return renderConsoleLoginPage(req, res, cfg, 502, {
      error: 'Could not claim provider beta credit right now. Please try again.',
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

  const newAuth = {
    sessionToken: newSessionToken,
    csrfToken: deriveCsrfToken(cfg.sessionSecret, newSessionToken),
    account,
    balance: claimRes.data.balance,
    session: claimRes.data.session,
  }
  const notice = 'Verified-provider closed-beta credit granted ($5.00 up to $0.25/call). Save both one-time credentials below — lost unpaid 402a_ tokens are non-recoverable.'

  res.set('Cache-Control', 'no-store')
  const dash = await loadDashboardData(account.account_id)
  if (!dash.ok) {
    return res.status(200).type('html').send(
      consoleDashboardPage({
        account: newAuth.account,
        balance: newAuth.balance,
        trial: {
          granted: true,
          grant_method: 'provider_domain',
          beta_paid_micros: claimRes.data?.beta?.credit_micros ?? 5_000_000,
          max_price_micros: claimRes.data?.beta?.max_price_micros ?? 250_000,
          excluded_host: claimRes.data?.beta?.excluded_host ?? domain.toLowerCase(),
        },
        billing: null,
        liveBillingEnabled: false,
        keys: [],
        history: [],
        csrfToken: newAuth.csrfToken,
        createdAccountToken: accountToken,
        mintedToken,
        mintedVkId,
        notice,
        error: 'Your provider closed-beta account and API key were created below, but refreshing your dashboard failed. Copy both one-time credentials before leaving — lost unpaid 402a_ tokens are non-recoverable.',
      })
    )
  }

  return res.status(200).type('html').send(
    consoleDashboardPage(
      buildDashboardProps(dash.data, cfg, newAuth, {
        createdAccountToken: accountToken,
        mintedToken,
        mintedVkId,
        notice,
      })
    )
  )
})

// GET /console/auth/github — initiate ephemeral GitHub OAuth 2.0 (scope=read:user only)
consoleRouter.get('/auth/github', (req, res) => {
  const cfg = req.consoleConfig
  if (!cfg.githubEnabled) {
    return res.status(503).type('html').send(
      consoleUnavailablePage({
        title: 'GitHub Trial Unavailable',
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
    scope: 'read:user',
    state: nonce,
  })
  return res.redirect(302, `https://github.com/login/oauth/authorize?${params.toString()}`)
})

// GET /console/auth/github/callback — ephemeral GitHub $1 trial check, renders 200 no-store with 402a_ + <vk>.<macaroon>
consoleRouter.get('/auth/github/callback', async (req, res) => {
  const cfg = req.consoleConfig
  if (!cfg.githubEnabled) {
    return res.status(503).type('html').send(
      consoleUnavailablePage({
        title: 'GitHub Trial Unavailable',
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
      error: 'GitHub sign-in state verification failed. Please try again.',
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
  let hasPublicEvents = false
  try {
    const ghHeaders = {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/vnd.github+json',
    }
    ghUser = await fetchGitHubJson('https://api.github.com/user', { headers: ghHeaders })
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
      error: 'Could not retrieve your GitHub profile.',
    })
  } finally {
    accessToken = ''
  }

  if (!ghUser || (typeof ghUser.id !== 'number' && typeof ghUser.id !== 'string')) {
    return renderConsoleLoginPage(req, res, cfg, 502, {
      error: 'GitHub returned an incomplete user profile.',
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

  const trialRes = await callRouterInternal({
    method: 'POST',
    path: '/internal/accounts/trial/github',
    body: {
      github_id: String(ghUser.id),
      github_profile: githubProfile,
    },
  })

  if (!trialRes.ok) {
    const status = [400, 403, 409, 503].includes(trialRes.status) ? trialRes.status : 502
    const msg = [400, 403, 409, 503].includes(trialRes.status)
      ? (trialRes.error || 'This GitHub account is not eligible for the free trial.')
      : 'Unable to complete GitHub trial claim. Please try again.'
    return renderConsoleLoginPage(req, res, cfg, status, { error: msg })
  }

  const account = trialRes.data?.account
  const accountToken =
    typeof trialRes.data?.account_token === 'string' ? trialRes.data.account_token.trim() : ''
  const newSessionToken =
    typeof trialRes.data?.session?.token === 'string' ? trialRes.data.session.token.trim() : ''
  const mintedToken =
    typeof trialRes.data?.key?.token === 'string' ? trialRes.data.key.token.trim() : null
  const mintedVkId =
    typeof trialRes.data?.key?.vk_id === 'string' ? trialRes.data.key.vk_id.trim() : null

  if (!account?.account_id || !accountToken || !newSessionToken) {
    return renderConsoleLoginPage(req, res, cfg, 502, {
      error: 'Unable to complete GitHub trial claim. Please try again.',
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

  const newAuth = {
    sessionToken: newSessionToken,
    csrfToken: deriveCsrfToken(cfg.sessionSecret, newSessionToken),
    account,
    balance: trialRes.data.balance,
    session: trialRes.data.session,
  }
  const nextLink = verifiedState.next !== '/console' ? verifiedState.next : null
  const notice = 'Free $1.00 trial credit granted ($0.25 Paid Trial + $0.75 Zero-COGS Trial). Your GitHub identity was not stored.'

  // Render one-time 402a_ and <vk>.<macaroon> directly in 200 Cache-Control: no-store (never redirect with secrets)
  res.set('Cache-Control', 'no-store')
  const dash = await loadDashboardData(account.account_id)
  if (!dash.ok) {
    return res.status(200).type('html').send(
      consoleDashboardPage({
        account: newAuth.account,
        balance: newAuth.balance,
        trial: null,
        billing: null,
        liveBillingEnabled: false,
        keys: [],
        history: [],
        csrfToken: newAuth.csrfToken,
        createdAccountToken: accountToken,
        mintedToken,
        mintedVkId,
        nextLink,
        notice,
        error: 'Your trial account and API key were created below, but refreshing your dashboard failed. Copy both one-time credentials before leaving — lost unpaid 402a_ tokens are non-recoverable.',
      })
    )
  }

  return res.status(200).type('html').send(
    consoleDashboardPage(
      buildDashboardProps(dash.data, cfg, newAuth, {
        createdAccountToken: accountToken,
        mintedToken,
        mintedVkId,
        nextLink,
        notice,
      })
    )
  )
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

  const mintBody = {
    max_usd_per_run: req.body?.max_usd_per_run,
    max_usd_daily: req.body?.max_usd_daily,
    expires_at: req.body?.expires_at,
    allowed_capabilities: req.body?.allowed_capabilities,
    allowed_tiers: req.body?.allowed_tiers,
  }
  if (req.body && Object.prototype.hasOwnProperty.call(req.body, 'privacy_tier')) {
    const rawPt = typeof req.body.privacy_tier === 'string' ? req.body.privacy_tier.trim() : req.body.privacy_tier
    mintBody.privacy_tier = rawPt === '' ? null : rawPt
  }

  const mintRes = await callRouterInternal({
    method: 'POST',
    path: `/internal/accounts/${encodeURIComponent(auth.account.account_id)}/keys`,
    body: mintBody,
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

  const attenBody = {
    token: req.body?.token,
    max_usd_per_run: req.body?.max_usd_per_run,
    max_usd_daily: req.body?.max_usd_daily,
    expires_at: req.body?.expires_at,
    allowed_capabilities: req.body?.allowed_capabilities,
    allowed_tiers: req.body?.allowed_tiers,
  }
  if (typeof req.body?.privacy_tier === 'string' && req.body.privacy_tier.trim().length > 0) {
    attenBody.privacy_tier = req.body.privacy_tier.trim()
  }

  const attenRes = await callRouterInternal({
    method: 'POST',
    path: `/internal/accounts/${encodeURIComponent(auth.account.account_id)}/keys/attenuate`,
    body: attenBody,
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

// POST /console/keys/rotate
consoleRouter.post('/keys/rotate', async (req, res) => {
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

  const rotRes = await callRouterInternal({
    method: 'POST',
    path: `/internal/accounts/${encodeURIComponent(auth.account.account_id)}/keys/${encodeURIComponent(vkId)}/rotate`,
  })

  res.set('Cache-Control', 'no-store')
  const dash = await loadDashboardData(auth.account.account_id)
  if (!rotRes.ok) {
    const status = [400, 403, 404].includes(rotRes.status) ? rotRes.status : 502
    if (dash.ok) {
      return res.status(status).type('html').send(
        consoleDashboardPage(
          buildDashboardProps(dash.data, cfg, auth, {
            error: rotRes.error || 'Key not found or already revoked.',
          })
        )
      )
    }
    return res.status(status).type('html').send(
      consoleUnavailablePage({ title: 'Error', message: rotRes.error || 'Could not rotate key.' })
    )
  }

  const rotatedFromVkId = rotRes.data?.rotated_from_vk_id || vkId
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
        mintedToken: rotRes.data.token,
        mintedVkId: rotRes.data.vk_id,
        rotatedFromVkId,
        error: 'Your rotated API key was created below, but refreshing your dashboard failed. Copy this one-time key before leaving.',
      })
    )
  }

  return res.status(200).type('html').send(
    consoleDashboardPage(
      buildDashboardProps(dash.data, cfg, auth, {
        mintedToken: rotRes.data.token,
        mintedVkId: rotRes.data.vk_id,
        rotatedFromVkId,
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

// POST /console/billing/zaprite/checkout — starts a zero-PII Zaprite crypto/Lightning/stablecoin checkout
// Independent of cfg.stripeLiveBillingEnabled
consoleRouter.post('/billing/zaprite/checkout', async (req, res) => {
  const cfg = req.consoleConfig
  const auth = await resolveAuthenticatedSession(req, cfg)
  if (!auth) return res.redirect(303, '/console')
  if (!verifyCsrf(req, auth)) {
    return res.status(403).type('html').send(
      consoleUnavailablePage({ title: 'Forbidden', message: 'Invalid CSRF token.' })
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
            error: 'Too many top-up requests. Please wait a few minutes and try again.',
          })
        )
      )
    }
    return res.status(429).type('html').send(
      consoleUnavailablePage({ title: 'Too Many Requests', message: 'Please wait and try again.' })
    )
  }

  const packId = typeof req.body?.pack_id === 'string' ? req.body.pack_id.trim() : ''
  if (!ALLOWED_ZAPRITE_PACKS.has(packId)) {
    const dash = await loadDashboardData(auth.account.account_id)
    if (dash.ok) {
      return res.status(400).type('html').send(
        consoleDashboardPage(
          buildDashboardProps(dash.data, cfg, auth, {
            error: 'Invalid Zaprite top-up credit pack selected.',
          })
        )
      )
    }
    return res.status(400).type('html').send(
      consoleUnavailablePage({ title: 'Bad Request', message: 'Invalid top-up pack selected.' })
    )
  }

  const orderRes = await callRouterInternal({
    method: 'POST',
    path: `/internal/accounts/${encodeURIComponent(auth.account.account_id)}/billing/zaprite/order`,
    body: { pack_id: packId },
    timeoutMs: ZAPRITE_INTERNAL_TIMEOUT_MS,
  })

  if (!orderRes.ok) {
    const status = [400, 403, 404, 409, 429].includes(orderRes.status) ? orderRes.status : 502
    const dash = await loadDashboardData(auth.account.account_id)
    if (dash.ok) {
      return res.status(status).type('html').send(
        consoleDashboardPage(
          buildDashboardProps(dash.data, cfg, auth, {
            error: orderRes.error || 'Could not start Zaprite top-up checkout.',
          })
        )
      )
    }
    return res.status(status).type('html').send(
      consoleUnavailablePage({ title: 'Top-Up Error', message: orderRes.error || 'Could not start top-up.' })
    )
  }

  const checkoutUrl = orderRes.data?.checkout_url
  if (!isValidZapriteCheckoutUrl(checkoutUrl)) {
    const dash = await loadDashboardData(auth.account.account_id)
    if (dash.ok) {
      return res.status(502).type('html').send(
        consoleDashboardPage(
          buildDashboardProps(dash.data, cfg, auth, {
            error: 'Billing service returned an untrusted Zaprite checkout URL.',
          })
        )
      )
    }
    return res.status(502).type('html').send(
      consoleUnavailablePage({ title: 'Top-Up Error', message: 'Untrusted checkout redirect URL.' })
    )
  }

  return res.redirect(303, checkoutUrl)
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
  const approveBody = {
    user_code: userCode,
    account_id: auth.account.account_id,
    max_usd_per_run: req.body?.max_usd_per_run,
    max_usd_daily: req.body?.max_usd_daily,
    expires_at: req.body?.expires_at,
    allowed_capabilities: req.body?.allowed_capabilities,
    allowed_tiers: req.body?.allowed_tiers,
  }
  if (req.body && Object.prototype.hasOwnProperty.call(req.body, 'privacy_tier')) {
    const rawPt = typeof req.body.privacy_tier === 'string' ? req.body.privacy_tier.trim() : req.body.privacy_tier
    approveBody.privacy_tier = rawPt === '' ? null : rawPt
  }
  const approveRes = await callRouterInternal({
    method: 'POST',
    path: '/internal/auth/device/approve',
    body: approveBody,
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
