import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { startServer, stopServer } from './helpers/server.js'

const TEST_INTERNAL_SECRET = 'test-internal-console-secret-value'
const TEST_SESSION_SECRET = 'test-console-session-secret-value'
const TEST_GH_CLIENT_ID = 'test-gh-client-id'
const TEST_GH_CLIENT_SECRET = 'test-gh-client-secret-value'
const TEST_RESEND_KEY = 'test-resend-api-key-value'

const DEVICE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'

function sha256Hex(raw) {
  return createHash('sha256').update(String(raw), 'utf8').digest('hex')
}

function generateUserCode() {
  const chars = []
  while (chars.length < 8) {
    const buf = randomBytes(16)
    for (let i = 0; i < buf.length && chars.length < 8; i++) {
      if (buf[i] < 248) chars.push(DEVICE_ALPHABET[buf[i] % DEVICE_ALPHABET.length])
    }
  }
  return `${chars.slice(0, 4).join('')}-${chars.slice(4).join('')}`
}

function normalizeUserCode(raw) {
  const compact = String(raw || '').replace(/[\s-]+/g, '').toUpperCase()
  if (compact.length !== 8) return null
  return `${compact.slice(0, 4)}-${compact.slice(4)}`
}

function parseOptionalList(raw) {
  if (raw === undefined || raw === null) return null
  const items = typeof raw === 'string'
    ? raw.split(',').map((s) => s.trim()).filter(Boolean)
    : Array.isArray(raw)
      ? raw.map((s) => String(s).trim()).filter(Boolean)
      : []
  return items.length > 0 ? items : null
}

function parseOptionalNumber(raw) {
  if (raw === undefined || raw === null) return null
  const s = String(raw).trim()
  if (!s) return null
  const n = Number(s)
  return Number.isFinite(n) && n > 0 ? n : null
}

/**
 * Self-contained loopback stub of the router's /internal/* accounts/sessions/auth
 * contract so root `npm test` runs cleanly without building `router/dist`.
 * Real SQLite + createRouterApp tests live in router/test/ws6-accounts-auth.test.js.
 */
function createStubConsoleRouter({ internalSecret, consolePublicUrl, nowMs }) {
  const accountsById = new Map()
  const accountsByEmail = new Map()
  const accountsByGithubId = new Map()
  const sessionsByHash = new Map()
  const magicByHash = new Map()
  const devicesByHash = new Map()
  const devicesByUserCode = new Map()
  const keysByVkId = new Map()
  const tokenMeta = new Map()
  const balancesByAcct = new Map()
  const requests = []
  let stripeLiveBillingEnabled = false
  let checkoutUrlOverride = null
  let portalUrlOverride = null

  function makeBalance(accountId) {
    return balancesByAcct.get(accountId) || {
      account_id: accountId,
      paid_micros: 0,
      trial_paid_micros: 0,
      trial_zero_cogs_micros: 0,
      total_micros: 0,
    }
  }

  function makeTrialSummary(account) {
    const granted = account.trial_granted_at_ms != null
    return {
      granted,
      granted_at_ms: account.trial_granted_at_ms ?? null,
      grant_method: account.trial_grant_method ?? null,
      eligible_for_github_trial: !granted && Boolean(account.github_id),
      ineligible_code: account.ineligible_code ?? null,
      ineligible_reason: account.ineligible_reason ?? null,
      waitlist_status: account.waitlist_status ?? null,
      waitlisted_at_ms: account.waitlisted_at_ms ?? null,
      paid_trial_grant_micros: 250_000,
      zero_cogs_trial_grant_micros: 750_000,
      paid_trial_max_price_micros: 50_000,
      daily_cogs_cap_reached: false,
      daily_cogs_cap_usd: 25,
    }
  }

  function createSession(accountId) {
    const now = nowMs()
    const token = randomBytes(32).toString('base64url')
    const session = {
      token_hash: sha256Hex(token),
      account_id: accountId,
      created_at_ms: now,
      expires_at_ms: now + 7 * 24 * 60 * 60 * 1000,
      revoked_at_ms: null,
    }
    sessionsByHash.set(session.token_hash, session)
    return { token, created_at_ms: session.created_at_ms, expires_at_ms: session.expires_at_ms }
  }

  function upsertEmailAccount(rawEmail) {
    const email = String(rawEmail || '').trim().toLowerCase()
    const existing = accountsByEmail.get(email)
    if (existing) return existing
    const now = nowMs()
    const account = {
      account_id: `acct_${randomBytes(16).toString('hex')}`,
      email,
      github_id: null,
      github_login: null,
      created_at_ms: now,
      updated_at_ms: now,
    }
    accountsById.set(account.account_id, account)
    accountsByEmail.set(email, account)
    return account
  }

  function mintKeyFor(accountId, bounds = {}) {
    const vkId = `vk_${randomBytes(16).toString('hex')}`
    const token = `${vkId}.${randomBytes(24).toString('base64url')}`
    const record = {
      vk_id: vkId,
      principal: accountId,
      max_usd_per_run: parseOptionalNumber(bounds.max_usd_per_run),
      max_usd_daily: parseOptionalNumber(bounds.max_usd_daily),
      expires_at: typeof bounds.expires_at === 'string' && bounds.expires_at.trim() ? bounds.expires_at.trim() : null,
      allowed_capabilities: parseOptionalList(bounds.allowed_capabilities),
      allowed_tiers: parseOptionalList(bounds.allowed_tiers),
      reputation_weight: 1,
      revoked_at: null,
      created_at: new Date(nowMs()).toISOString(),
    }
    keysByVkId.set(vkId, record)
    tokenMeta.set(token, { vk_id: vkId, principal: accountId })
    return { vk_id: vkId, token, principal: accountId }
  }

  function sendJson(res, status, payload) {
    res.writeHead(status, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    })
    res.end(JSON.stringify(payload))
  }

  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8')
      let body = {}
      if (rawBody.trim().length > 0) {
        try { body = JSON.parse(rawBody) } catch {
          return sendJson(res, 400, { ok: false, error: 'Invalid JSON' })
        }
      }
      requests.push({ method: req.method, url: req.url, body })

      if (req.headers.authorization !== `Bearer ${internalSecret}`) {
        return sendJson(res, 401, { ok: false, error: 'Unauthorized' })
      }

      const parsedUrl = new URL(req.url, 'http://127.0.0.1')
      const pathname = parsedUrl.pathname
      const now = nowMs()

      if (req.method === 'POST' && pathname === '/internal/accounts/oauth/github') {
        const githubId = String(body.github_id || '')
        const githubLogin = String(body.github_login || '')
        const email = String(body.email || '').trim().toLowerCase()
        let account = accountsByGithubId.get(githubId)
        if (account) {
          account.github_login = githubLogin
          account.updated_at_ms = now
        } else {
          const byEmail = accountsByEmail.get(email)
          if (byEmail) {
            if (byEmail.github_id !== null && byEmail.github_id !== githubId) {
              return sendJson(res, 409, { ok: false, error: 'Email already linked to another GitHub account' })
            }
            byEmail.github_id = githubId
            byEmail.github_login = githubLogin
            byEmail.updated_at_ms = now
            accountsByGithubId.set(githubId, byEmail)
            account = byEmail
          } else {
            account = {
              account_id: `acct_${randomBytes(16).toString('hex')}`,
              email,
              github_id: githubId,
              github_login: githubLogin,
              created_at_ms: now,
              updated_at_ms: now,
            }
            accountsById.set(account.account_id, account)
            accountsByEmail.set(email, account)
            accountsByGithubId.set(githubId, account)
          }
        }
        return sendJson(res, 200, { ok: true, account, session: createSession(account.account_id) })
      }

      if (req.method === 'POST' && pathname === '/internal/sessions/resolve') {
        const hash = sha256Hex(body.session_token || '')
        const sess = sessionsByHash.get(hash)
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
        const hash = sha256Hex(body.session_token || '')
        const sess = sessionsByHash.get(hash)
        if (sess && sess.revoked_at_ms === null) {
          sess.revoked_at_ms = now
          return sendJson(res, 200, { ok: true, revoked: true })
        }
        return sendJson(res, 200, { ok: true, revoked: false })
      }

      if (req.method === 'POST' && pathname === '/internal/auth/magic/start') {
        const email = String(body.email || '').trim().toLowerCase()
        const rawToken = randomBytes(32).toString('base64url')
        const expiresAtMs = now + 15 * 60 * 1000
        magicByHash.set(sha256Hex(rawToken), {
          email,
          created_at_ms: now,
          expires_at_ms: expiresAtMs,
          used_at_ms: null,
        })
        return sendJson(res, 200, { ok: true, token: rawToken, email, expires_at_ms: expiresAtMs })
      }

      if (req.method === 'POST' && pathname === '/internal/auth/magic/consume') {
        const row = magicByHash.get(sha256Hex(body.token || ''))
        if (!row || row.used_at_ms !== null || row.expires_at_ms <= now) {
          return sendJson(res, 401, { ok: false, error: 'Magic link is invalid, expired, or already used' })
        }
        row.used_at_ms = now
        const account = upsertEmailAccount(row.email)
        return sendJson(res, 200, { ok: true, account, session: createSession(account.account_id) })
      }

      if (req.method === 'POST' && pathname === '/internal/auth/device/start') {
        const deviceCode = randomBytes(32).toString('base64url')
        const userCode = generateUserCode()
        const hash = sha256Hex(deviceCode)
        const rec = {
          device_code_hash: hash,
          user_code: userCode,
          status: 'pending',
          account_id: null,
          caveats: null,
          interval_sec: 5,
          created_at_ms: now,
          expires_at_ms: now + 10 * 60 * 1000,
          last_polled_at_ms: null,
        }
        devicesByHash.set(hash, rec)
        devicesByUserCode.set(userCode, rec)
        return sendJson(res, 200, {
          device_code: deviceCode,
          user_code: userCode,
          verification_uri: `${consolePublicUrl}/console/device`,
          verification_uri_complete: `${consolePublicUrl}/console/device?user_code=${encodeURIComponent(userCode)}`,
          expires_in: 600,
          interval: 5,
        })
      }

      if (req.method === 'GET' && pathname === '/internal/auth/device/lookup') {
        const code = normalizeUserCode(parsedUrl.searchParams.get('user_code'))
        if (!code) return sendJson(res, 400, { ok: false, error: 'Invalid user_code' })
        const rec = devicesByUserCode.get(code)
        if (!rec) return sendJson(res, 404, { ok: false, error: 'Device code not found' })
        return sendJson(res, 200, {
          ok: true,
          device: {
            user_code: rec.user_code,
            status: rec.expires_at_ms <= now ? 'expired' : rec.status,
            expires_at_ms: rec.expires_at_ms,
            created_at_ms: rec.created_at_ms,
          },
        })
      }

      if (req.method === 'POST' && pathname === '/internal/auth/device/approve') {
        const code = normalizeUserCode(body.user_code)
        const rec = code ? devicesByUserCode.get(code) : null
        if (!rec || rec.status !== 'pending' || rec.expires_at_ms <= now) {
          return sendJson(res, 404, { ok: false, error: 'Pending device code not found' })
        }
        rec.status = 'approved'
        rec.account_id = body.account_id
        rec.caveats = body
        return sendJson(res, 200, { ok: true, user_code: rec.user_code, status: 'approved' })
      }

      if (req.method === 'POST' && pathname === '/internal/auth/device/deny') {
        const code = normalizeUserCode(body.user_code)
        const rec = code ? devicesByUserCode.get(code) : null
        if (!rec || rec.status !== 'pending' || rec.expires_at_ms <= now) {
          return sendJson(res, 404, { ok: false, error: 'Pending device code not found' })
        }
        rec.status = 'denied'
        rec.account_id = body.account_id
        return sendJson(res, 200, { ok: true, user_code: rec.user_code, status: 'denied' })
      }

      if (req.method === 'POST' && pathname === '/internal/auth/device/poll') {
        const rec = devicesByHash.get(sha256Hex(body.device_code || ''))
        if (!rec || rec.status === 'consumed') {
          return sendJson(res, 400, { error: 'invalid_grant', error_description: 'Device code invalid or consumed' })
        }
        if (rec.status === 'denied') {
          return sendJson(res, 400, { error: 'access_denied', error_description: 'Authorization denied' })
        }
        if (rec.status === 'expired' || rec.expires_at_ms <= now) {
          rec.status = 'expired'
          return sendJson(res, 400, { error: 'expired_token', error_description: 'Device code expired' })
        }
        if (rec.last_polled_at_ms !== null && now - rec.last_polled_at_ms < rec.interval_sec * 1000) {
          rec.last_polled_at_ms = now
          return sendJson(res, 400, {
            error: 'slow_down',
            error_description: 'Polling too frequently',
            interval: rec.interval_sec,
          })
        }
        if (rec.status === 'pending') {
          rec.last_polled_at_ms = now
          return sendJson(res, 400, { error: 'authorization_pending', error_description: 'Waiting for approval' })
        }
        if (rec.status === 'approved') {
          rec.status = 'consumed'
          rec.last_polled_at_ms = now
          const minted = mintKeyFor(rec.account_id, rec.caveats || {})
          return sendJson(res, 200, {
            ok: true,
            access_token: minted.token,
            token_type: 'Bearer',
            vk_id: minted.vk_id,
            account_id: rec.account_id,
          })
        }
        return sendJson(res, 400, { error: 'invalid_grant', error_description: 'Invalid device code' })
      }

      const acctDashMatch = /^\/internal\/accounts\/(acct_[0-9a-f]{32})$/.exec(pathname)
      if (req.method === 'GET' && acctDashMatch) {
        const account = accountsById.get(acctDashMatch[1])
        if (!account) return sendJson(res, 404, { ok: false, error: 'Account not found' })
        const keys = Array.from(keysByVkId.values()).filter((k) => k.principal === account.account_id)
        return sendJson(res, 200, {
          ok: true,
          account,
          balance: makeBalance(account.account_id),
          trial: makeTrialSummary(account),
          billing: {
            billing_enabled: stripeLiveBillingEnabled,
            subscription: account.subscription ?? null,
            remaining_daily_cap_micros: 2_000_000_000,
            daily_cap_micros: 2_000_000_000,
            used_24h_micros: 0,
            completed_loads_24h_micros: 0,
            open_checkout_loads_micros: 0,
            has_stripe_customer: Boolean(account.stripe_customer_id),
          },
          stripe_live_billing_enabled: stripeLiveBillingEnabled,
          keys,
          history: [],
        })
      }

      const billingCheckoutMatch = /^\/internal\/accounts\/(acct_[0-9a-f]{32})\/billing\/checkout$/.exec(pathname)
      if (req.method === 'POST' && billingCheckoutMatch) {
        const account = accountsById.get(billingCheckoutMatch[1])
        if (!account) return sendJson(res, 404, { ok: false, error: 'Account not found' })
        if (!stripeLiveBillingEnabled) {
          return sendJson(res, 403, { ok: false, code: 'BILLING_NOT_LIVE', error: 'Live USD billing is not enabled' })
        }
        if (account.frozen_at_ms != null) {
          return sendJson(res, 403, { ok: false, code: 'ACCOUNT_FROZEN', error: 'Account is frozen' })
        }
        const url = checkoutUrlOverride ?? `https://checkout.stripe.com/c/pay/cs_stub_${body.item_id || 'item'}`
        return sendJson(res, 200, { ok: true, session_id: 'cs_stub_1', url })
      }

      const billingPortalMatch = /^\/internal\/accounts\/(acct_[0-9a-f]{32})\/billing\/portal$/.exec(pathname)
      if (req.method === 'POST' && billingPortalMatch) {
        const account = accountsById.get(billingPortalMatch[1])
        if (!account) return sendJson(res, 404, { ok: false, error: 'Account not found' })
        if (!stripeLiveBillingEnabled) {
          return sendJson(res, 403, { ok: false, code: 'BILLING_NOT_LIVE', error: 'Live USD billing is not enabled' })
        }
        if (account.frozen_at_ms != null) {
          return sendJson(res, 403, { ok: false, code: 'ACCOUNT_FROZEN', error: 'Account is frozen' })
        }
        if (!account.stripe_customer_id) {
          return sendJson(res, 404, { ok: false, code: 'NO_STRIPE_CUSTOMER', error: 'No Stripe customer on file' })
        }
        const url = portalUrlOverride ?? 'https://billing.stripe.com/p/session/bps_stub_1'
        return sendJson(res, 200, { ok: true, url })
      }

      const trialClaimMatch = /^\/internal\/accounts\/(acct_[0-9a-f]{32})\/trial\/claim$/.exec(pathname)
      if (req.method === 'POST' && trialClaimMatch) {
        const account = accountsById.get(trialClaimMatch[1])
        if (!account) return sendJson(res, 404, { ok: false, error: 'Account not found' })
        if (account.ineligible_code) {
          return sendJson(res, 403, {
            ok: false,
            code: account.ineligible_code,
            error: account.ineligible_reason || 'Account is not eligible for free trial',
          })
        }
        const already = account.trial_granted_at_ms != null
        if (!already) {
          account.trial_granted_at_ms = now
          account.trial_grant_method = 'github'
          balancesByAcct.set(account.account_id, {
            account_id: account.account_id,
            paid_micros: 0,
            trial_paid_micros: 250_000,
            trial_zero_cogs_micros: 750_000,
            total_micros: 1_000_000,
          })
        }
        return sendJson(res, 200, {
          ok: true,
          granted: !already,
          idempotent: already,
          account,
          balance: makeBalance(account.account_id),
        })
      }

      const waitlistMatch = /^\/internal\/accounts\/(acct_[0-9a-f]{32})\/waitlist$/.exec(pathname)
      if (req.method === 'POST' && waitlistMatch) {
        const account = accountsById.get(waitlistMatch[1])
        if (!account) return sendJson(res, 404, { ok: false, error: 'Account not found' })
        if (stripeLiveBillingEnabled) {
          return sendJson(res, 409, { ok: false, code: 'LIVE_BILLING_ENABLED', error: 'Live billing is already enabled' })
        }
        account.waitlist_status = 'waitlisted'
        account.waitlisted_at_ms = account.waitlisted_at_ms ?? now
        return sendJson(res, 200, {
          ok: true,
          waitlist_status: 'waitlisted',
          waitlisted_at_ms: account.waitlisted_at_ms,
          account,
        })
      }

      const acctKeysMatch = /^\/internal\/accounts\/(acct_[0-9a-f]{32})\/keys$/.exec(pathname)
      if (req.method === 'POST' && acctKeysMatch) {
        const account = accountsById.get(acctKeysMatch[1])
        if (!account) return sendJson(res, 404, { ok: false, error: 'Account not found' })
        return sendJson(res, 200, { ok: true, ...mintKeyFor(account.account_id, body) })
      }

      const attenMatch = /^\/internal\/accounts\/(acct_[0-9a-f]{32})\/keys\/attenuate$/.exec(pathname)
      if (req.method === 'POST' && attenMatch) {
        const accountId = attenMatch[1]
        const meta = tokenMeta.get(String(body.token || ''))
        if (!meta) return sendJson(res, 400, { ok: false, error: 'Invalid token' })
        const keyRec = keysByVkId.get(meta.vk_id)
        if (!keyRec || keyRec.revoked_at !== null) {
          return sendJson(res, 400, { ok: false, error: 'Token revoked' })
        }
        if (meta.principal !== accountId) {
          return sendJson(res, 403, { ok: false, error: 'Token belongs to another account' })
        }
        const attenuated = `${meta.vk_id}.${randomBytes(24).toString('base64url')}`
        tokenMeta.set(attenuated, { vk_id: meta.vk_id, principal: accountId })
        return sendJson(res, 200, { ok: true, vk_id: meta.vk_id, token: attenuated })
      }

      const revokeMatch = /^\/internal\/accounts\/(acct_[0-9a-f]{32})\/keys\/([^/]+)\/revoke$/.exec(pathname)
      if (req.method === 'POST' && revokeMatch) {
        const [, accountId, vkId] = revokeMatch
        const keyRec = keysByVkId.get(vkId)
        if (!keyRec || keyRec.principal !== accountId || keyRec.revoked_at !== null) {
          return sendJson(res, 404, { ok: false, error: 'Verification key not found or already revoked' })
        }
        keyRec.revoked_at = new Date(now).toISOString()
        return sendJson(res, 200, { ok: true, vk_id: vkId, revoked: true })
      }

      return sendJson(res, 404, { ok: false, error: `Unhandled stub route ${req.method} ${pathname}` })
    })
  })

  return {
    requests,
    getAccounts: () => Array.from(accountsById.values()),
    setStripeLiveBillingEnabled: (v) => { stripeLiveBillingEnabled = Boolean(v) },
    setCheckoutUrlOverride: (v) => { checkoutUrlOverride = v },
    setPortalUrlOverride: (v) => { portalUrlOverride = v },
    setAccountBillingMeta: (email, patch) => {
      const acct = accountsByEmail.get(String(email).toLowerCase())
      if (acct) Object.assign(acct, patch)
    },
    setAccountIneligible: (email, code, reason) => {
      const acct = accountsByEmail.get(String(email).toLowerCase())
      if (acct) {
        acct.ineligible_code = code
        acct.ineligible_reason = reason
      }
    },
    start: () => new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        resolve(`http://127.0.0.1:${server.address().port}`)
      })
    }),
    stop: () => new Promise((resolve) => server.close(resolve)),
  }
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

describe('WS6-2 Developer Console Auth, SSR UI, CLI Device Proxy & /registered', () => {
  let baseUrl
  let stubRouter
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
    'STRIPE_LIVE_BILLING_ENABLED',
  ]

  before(async () => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
    // Ensure app starts cleanly with zero console/OAuth/Resend env vars
    for (const k of ENV_KEYS) delete process.env[k]

    baseUrl = await startServer()

    // Spin up self-contained loopback stub router implementing /internal/* contract
    stubRouter = createStubConsoleRouter({
      internalSecret: TEST_INTERNAL_SECRET,
      consolePublicUrl: 'https://402index.io',
      nowMs: () => routerClock,
    })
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

    // Verify access_token is NEVER transmitted to or persisted by the router
    assert.ok(!JSON.stringify(stubRouter.getAccounts()).includes('test-gh-access-tok-verified'))
    assert.ok(!JSON.stringify(stubRouter.requests).includes('test-gh-access-tok-verified'))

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

    async function getLoginPreauthCsrf() {
      const r = await fetch(`${baseUrl}/console`)
      assert.equal(r.status, 200)
      const html = await r.text()
      const csrfToken = extractCsrfToken(html)
      const cookie = extractCookies(r).map.c402_preauth_csrf
      assert.ok(csrfToken && cookie, 'expected preauth CSRF cookie and token on GET /console')
      return { csrfToken, cookie }
    }

    const preauth = await getLoginPreauthCsrf()
    const reqRes = await fetch(`${baseUrl}/console/auth/magic`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'X-Forwarded-Host': 'evil.attacker.example',
        Cookie: `c402_preauth_csrf=${preauth.cookie}`,
      },
      body: `email=magic-dev@example.com&csrf_token=${encodeURIComponent(preauth.csrfToken)}`,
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
    const verifyCsrf = extractCsrfToken(confirmHtml)
    const verifyCsrfCookie = extractCookies(getRes).map.c402_magic_csrf
    assert.ok(verifyCsrf && verifyCsrfCookie)

    // POST verify consumes token once and sets session cookie
    const verifyRes = await fetch(`${baseUrl}/console/auth/magic/verify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: `c402_magic_csrf=${verifyCsrfCookie}`,
      },
      body: `token=${encodeURIComponent(token)}&csrf_token=${encodeURIComponent(verifyCsrf)}`,
      redirect: 'manual',
    })
    assert.equal(verifyRes.status, 303)
    assert.equal(verifyRes.headers.get('location'), '/console')
    const { map: cookies } = extractCookies(verifyRes)
    assert.ok(cookies.c402_session)

    // Replay fails with 401
    const replayRes = await fetch(`${baseUrl}/console/auth/magic/verify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: `c402_magic_csrf=${verifyCsrfCookie}`,
      },
      body: `token=${encodeURIComponent(token)}&csrf_token=${encodeURIComponent(verifyCsrf)}`,
      redirect: 'manual',
    })
    assert.equal(replayRes.status, 401)

    // Per-IP rate limit (5 / 15 min / IP): 1 already sent above, send 4 more with distinct emails, 6th -> 429
    for (let i = 0; i < 4; i++) {
      const r = await fetch(`${baseUrl}/console/auth/magic`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          Cookie: `c402_preauth_csrf=${preauth.cookie}`,
        },
        body: `email=rate-ip-${i}@example.com&csrf_token=${encodeURIComponent(preauth.csrfToken)}`,
      })
      assert.equal(r.status, 200)
    }
    const blocked = await fetch(`${baseUrl}/console/auth/magic`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: `c402_preauth_csrf=${preauth.cookie}`,
      },
      body: `email=rate-ip-5@example.com&csrf_token=${encodeURIComponent(preauth.csrfToken)}`,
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
      const loginRes = await fetch(`${baseUrl}/console`)
      const loginCsrf = extractCsrfToken(await loginRes.text())
      const preauthCookie = extractCookies(loginRes).map.c402_preauth_csrf
      const beforeLen = sent.length
      const r = await fetch(`${baseUrl}/console/auth/magic`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          Cookie: `c402_preauth_csrf=${preauthCookie}`,
        },
        body: `email=${encodeURIComponent(email)}&csrf_token=${encodeURIComponent(loginCsrf)}`,
      })
      assert.equal(r.status, 200)
      const token = new URL(sent[beforeLen].magicUrl).searchParams.get('token')
      const confirmRes = await fetch(`${baseUrl}/console/auth/magic?token=${encodeURIComponent(token)}`)
      const verifyCsrf = extractCsrfToken(await confirmRes.text())
      const verifyCookie = extractCookies(confirmRes).map.c402_magic_csrf
      const v = await fetch(`${baseUrl}/console/auth/magic/verify`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          Cookie: `c402_magic_csrf=${verifyCookie}`,
        },
        body: `token=${encodeURIComponent(token)}&csrf_token=${encodeURIComponent(verifyCsrf)}`,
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
    const pre1 = await fetch(`${baseUrl}/console`)
    const pre1Csrf = extractCsrfToken(await pre1.text())
    const pre1Cookie = extractCookies(pre1).map.c402_preauth_csrf
    await fetch(`${baseUrl}/console/auth/magic`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: `c402_preauth_csrf=${pre1Cookie}`,
      },
      body: `email=rotate-user@example.com&next=https://evil.example/phish&csrf_token=${encodeURIComponent(pre1Csrf)}`,
    })
    const tok1 = new URL(sent[0].magicUrl).searchParams.get('token')
    const c1 = await fetch(`${baseUrl}/console/auth/magic?token=${encodeURIComponent(tok1)}`)
    const c1Csrf = extractCsrfToken(await c1.text())
    const c1Cookie = extractCookies(c1).map.c402_magic_csrf
    const v1 = await fetch(`${baseUrl}/console/auth/magic/verify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: `c402_magic_csrf=${c1Cookie}`,
      },
      body: `token=${encodeURIComponent(tok1)}&next=https://evil.example/phish&csrf_token=${encodeURIComponent(c1Csrf)}`,
      redirect: 'manual',
    })
    assert.equal(v1.status, 303)
    assert.equal(v1.headers.get('location'), '/console')
    const sess1 = extractCookies(v1).map.c402_session

    // Sign in again while holding sess1 -> sess1 is rotated (revoked)
    await fetch(`${baseUrl}/console/auth/magic`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: `c402_preauth_csrf=${pre1Cookie}`,
      },
      body: `email=rotate-user@example.com&csrf_token=${encodeURIComponent(pre1Csrf)}`,
    })
    const tok2 = new URL(sent[1].magicUrl).searchParams.get('token')
    const c2 = await fetch(`${baseUrl}/console/auth/magic?token=${encodeURIComponent(tok2)}`)
    const c2Csrf = extractCsrfToken(await c2.text())
    const c2Cookie = extractCookies(c2).map.c402_magic_csrf
    const v2 = await fetch(`${baseUrl}/console/auth/magic/verify`, {
      method: 'POST',
      headers: {
        Cookie: `c402_session=${sess1}; c402_magic_csrf=${c2Cookie}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: `token=${encodeURIComponent(tok2)}&csrf_token=${encodeURIComponent(c2Csrf)}`,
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

  it('WS6-3 GitHub OAuth forwards verified github_profile, calls /events/public only when repos=0 & gists=0 with valid login, fails closed on /events/public 500, and never leaks access_token', async () => {
    enableConsoleEnv()
    const { setGitHubFetchImpl } = await import('../src/routes/console.js')

    async function runGithubOAuth({ ghUser, eventsHandler }) {
      const fetchedUrls = []
      const start = await fetch(`${baseUrl}/console/auth/github`, { redirect: 'manual' })
      const state = new URL(start.headers.get('location')).searchParams.get('state')
      const cookies = extractCookies(start).map
      const reqStartIdx = stubRouter.requests.length

      setGitHubFetchImpl(async (url) => {
        const u = String(url)
        fetchedUrls.push(u)
        if (u.includes('login/oauth/access_token')) {
          return new Response(JSON.stringify({ access_token: 'test-gh-secret-tok-ws63' }), { status: 200 })
        }
        if (u.endsWith('/user')) {
          return new Response(JSON.stringify(ghUser), { status: 200 })
        }
        if (u.endsWith('/user/emails')) {
          return new Response(JSON.stringify([{ email: `${ghUser.id}@example.com`, primary: true, verified: true }]), { status: 200 })
        }
        if (u.includes('/events/public')) {
          return eventsHandler(u)
        }
        throw new Error(`unexpected GitHub URL ${u}`)
      })

      const cb = await fetch(`${baseUrl}/console/auth/github/callback?code=ok&state=${encodeURIComponent(state)}`, {
        headers: { Cookie: cookieHeader(cookies) },
        redirect: 'manual',
      })
      const oauthReq = stubRouter.requests
        .slice(reqStartIdx)
        .find((r) => r.method === 'POST' && r.url === '/internal/accounts/oauth/github')
      return { cb, fetchedUrls, oauthReq }
    }

    // Case 1: public_repos > 0 -> MUST NOT call /events/public
    const r1 = await runGithubOAuth({
      ghUser: {
        id: 7001,
        login: 'repodev',
        created_at: '2024-01-01T00:00:00Z',
        public_repos: 4,
        public_gists: 0,
        type: 'User',
      },
      eventsHandler: () => {
        throw new Error('/events/public must not be called when public_repos > 0')
      },
    })
    assert.equal(r1.cb.status, 303)
    assert.ok(!r1.fetchedUrls.some((u) => u.includes('/events/public')))
    assert.deepEqual(r1.oauthReq.body.github_profile, {
      created_at: '2024-01-01T00:00:00Z',
      public_repos: 4,
      public_gists: 0,
      has_public_events: false,
      type: 'User',
    })
    assert.ok(!JSON.stringify(r1.oauthReq.body).includes('test-gh-secret-tok-ws63'))

    // Case 2: repos=0, gists=0, valid login -> calls /events/public?per_page=1 and sets has_public_events: true
    const r2 = await runGithubOAuth({
      ghUser: {
        id: 7002,
        login: 'event-dev',
        created_at: '2024-01-01T00:00:00Z',
        public_repos: 0,
        public_gists: 0,
        type: 'User',
      },
      eventsHandler: (u) => {
        assert.equal(u, 'https://api.github.com/users/event-dev/events/public?per_page=1')
        return new Response(JSON.stringify([{ id: '1', type: 'PushEvent' }]), { status: 200 })
      },
    })
    assert.equal(r2.cb.status, 303)
    assert.equal(r2.oauthReq.body.github_profile.has_public_events, true)

    // Case 3: repos=0, gists=0, /events/public returns 500 -> fails closed to has_public_events: false WITHOUT breaking sign-in
    const r3 = await runGithubOAuth({
      ghUser: {
        id: 7003,
        login: 'flaky-events',
        created_at: '2024-01-01T00:00:00Z',
        public_repos: 0,
        public_gists: 0,
        type: 'User',
      },
      eventsHandler: () => new Response('Internal Server Error', { status: 500 }),
    })
    assert.equal(r3.cb.status, 303)
    assert.equal(r3.oauthReq.body.github_profile.has_public_events, false)

    // Case 4: invalid login (path traversal / punctuation) -> MUST NOT call /events/public
    const r4 = await runGithubOAuth({
      ghUser: {
        id: 7004,
        login: '../evil',
        created_at: '2024-01-01T00:00:00Z',
        public_repos: 0,
        public_gists: 0,
        type: 'User',
      },
      eventsHandler: () => {
        throw new Error('/events/public must not be called for invalid login')
      },
    })
    assert.equal(r4.cb.status, 303)
    assert.equal(r4.oauthReq.body.github_profile.has_public_events, false)
  })

  it('WS6-3 SSR /console renders split $0.25/$0.75 trial balances, CSRF-protected claim & waitlist join, ignores forged eligibility body fields, and escapes HTML', async () => {
    enableConsoleEnv()
    stubRouter.setStripeLiveBillingEnabled(false)
    const { setMagicLinkEmailTransport } = await import('../src/services/console-email.js')
    const sent = []
    setMagicLinkEmailTransport(async (msg) => {
      sent.push(msg)
      return { ok: true, id: 'email_ws63' }
    })

    // Sign in via magic link
    const loginRes = await fetch(`${baseUrl}/console`)
    const loginCsrf = extractCsrfToken(await loginRes.text())
    const preauthCookie = extractCookies(loginRes).map.c402_preauth_csrf
    await fetch(`${baseUrl}/console/auth/magic`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: `c402_preauth_csrf=${preauthCookie}`,
      },
      body: `email=ws63-console@example.com&csrf_token=${encodeURIComponent(loginCsrf)}`,
    })
    const tok = new URL(sent[0].magicUrl).searchParams.get('token')
    const confirmRes = await fetch(`${baseUrl}/console/auth/magic?token=${encodeURIComponent(tok)}`)
    const confirmCsrf = extractCsrfToken(await confirmRes.text())
    const confirmCookie = extractCookies(confirmRes).map.c402_magic_csrf
    const verifyRes = await fetch(`${baseUrl}/console/auth/magic/verify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: `c402_magic_csrf=${confirmCookie}`,
      },
      body: `token=${encodeURIComponent(tok)}&csrf_token=${encodeURIComponent(confirmCsrf)}`,
      redirect: 'manual',
    })
    const sessionCookie = `c402_session=${extractCookies(verifyRes).map.c402_session}`

    // Dashboard shows Join Live USD Beta form + split trial labels
    const dash1Html = await (await fetch(`${baseUrl}/console`, { headers: { Cookie: sessionCookie } })).text()
    const csrf = extractCsrfToken(dash1Html)
    assert.ok(csrf)
    assert.match(dash1Html, /Paid Trial/i)
    assert.match(dash1Html, /Zero-COGS Trial/i)
    assert.match(dash1Html, /action="\/console\/waitlist\/join"/)
    assert.match(dash1Html, /Join Live USD Beta/i)

    // Missing CSRF on POST /console/trial/claim -> 403
    const claimNoCsrf = await fetch(`${baseUrl}/console/trial/claim`, {
      method: 'POST',
      headers: { Cookie: sessionCookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: 'github_created_at=2020-01-01T00:00:00Z&public_repos=99',
    })
    assert.equal(claimNoCsrf.status, 403)

    // Missing CSRF on POST /console/waitlist/join -> 403
    const wlNoCsrf = await fetch(`${baseUrl}/console/waitlist/join`, {
      method: 'POST',
      headers: { Cookie: sessionCookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: '',
    })
    assert.equal(wlNoCsrf.status, 403)

    // POST /console/trial/claim with forged browser GitHub fields -> NEVER forwards forged fields to router, grants $0.25 / $0.75
    const reqIdxBeforeClaim = stubRouter.requests.length
    const claimRes = await fetch(`${baseUrl}/console/trial/claim`, {
      method: 'POST',
      headers: { Cookie: sessionCookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: `csrf_token=${encodeURIComponent(csrf)}&github_created_at=2018-01-01T00:00:00Z&public_repos=999&has_public_events=true`,
    })
    assert.equal(claimRes.status, 200)
    const claimReq = stubRouter.requests
      .slice(reqIdxBeforeClaim)
      .find((r) => r.method === 'POST' && r.url.endsWith('/trial/claim'))
    assert.ok(claimReq, 'expected router /trial/claim call')
    assert.equal(claimReq.body.github_created_at, undefined)
    assert.equal(claimReq.body.public_repos, undefined)
    assert.equal(claimReq.body.has_public_events, undefined)

    const claimHtml = await claimRes.text()
    assert.match(claimHtml, /\$0\.25/)
    assert.match(claimHtml, /\$0\.75/)
    assert.match(claimHtml, /\$1\.00/)

    // POST /console/waitlist/join transitions UI to Live USD Beta Waitlist Confirmed
    const wlRes = await fetch(`${baseUrl}/console/waitlist/join`, {
      method: 'POST',
      headers: { Cookie: sessionCookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: `csrf_token=${encodeURIComponent(csrf)}`,
    })
    assert.equal(wlRes.status, 200)
    const wlHtml = await wlRes.text()
    assert.match(wlHtml, /Live USD Beta Waitlist Confirmed/i)
    assert.ok(!/action="\/console\/waitlist\/join"/.test(wlHtml))

    // XSS escaping on trial ineligible_reason
    stubRouter.setAccountIneligible('ws63-console@example.com', 'GITHUB_TOO_NEW', `<script>alert('xss')</script>`)
    const xssDash = await (await fetch(`${baseUrl}/console`, { headers: { Cookie: sessionCookie } })).text()
    assert.ok(!xssDash.includes(`<script>alert('xss')</script>`))

    // Dual-service live billing gating: router=true + local=false stays in beta waitlist mode; only BOTH=true enables live mode
    stubRouter.setStripeLiveBillingEnabled(true)
    delete process.env.STRIPE_LIVE_BILLING_ENABLED
    const halfEnabled = await (await fetch(`${baseUrl}/console`, { headers: { Cookie: sessionCookie } })).text()
    assert.match(halfEnabled, /Live USD Beta Waitlist Confirmed/i)

    process.env.STRIPE_LIVE_BILLING_ENABLED = 'true'
    const bothEnabled = await (await fetch(`${baseUrl}/console`, { headers: { Cookie: sessionCookie } })).text()
    assert.match(bothEnabled, /Live USD billing is enabled/i)
    stubRouter.setStripeLiveBillingEnabled(false)
  })

  it('WS6-4 /console/billing/checkout & /portal enforce auth, CSRF, dual-flag gating, rate limit, strict Stripe redirect URL allowlist, and escape frozen/subscription UI', async () => {
    enableConsoleEnv()
    const { setMagicLinkEmailTransport } = await import('../src/services/console-email.js')
    const { resetConsoleRateLimits } = await import('../src/routes/console.js')
    resetConsoleRateLimits()

    const sent = []
    setMagicLinkEmailTransport(async (msg) => {
      sent.push(msg)
      return { ok: true, id: 'email_ws64' }
    })

    // Unauthenticated POST -> 303 redirect to /console
    const unauthChk = await fetch(`${baseUrl}/console/billing/checkout`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'kind=credit_pack&item_id=pack_10',
      redirect: 'manual',
    })
    assert.equal(unauthChk.status, 303)
    assert.equal(unauthChk.headers.get('location'), '/console')

    const unauthPortal = await fetch(`${baseUrl}/console/billing/portal`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: '',
      redirect: 'manual',
    })
    assert.equal(unauthPortal.status, 303)
    assert.equal(unauthPortal.headers.get('location'), '/console')

    // Sign in via magic link
    const loginRes = await fetch(`${baseUrl}/console`)
    const loginCsrf = extractCsrfToken(await loginRes.text())
    const preauthCookie = extractCookies(loginRes).map.c402_preauth_csrf
    await fetch(`${baseUrl}/console/auth/magic`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: `c402_preauth_csrf=${preauthCookie}`,
      },
      body: `email=ws64-billing@example.com&csrf_token=${encodeURIComponent(loginCsrf)}`,
    })
    const tok = new URL(sent[0].magicUrl).searchParams.get('token')
    const confirmRes = await fetch(`${baseUrl}/console/auth/magic?token=${encodeURIComponent(tok)}`)
    const confirmCsrf = extractCsrfToken(await confirmRes.text())
    const confirmCookie = extractCookies(confirmRes).map.c402_magic_csrf
    const verifyRes = await fetch(`${baseUrl}/console/auth/magic/verify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        Cookie: `c402_magic_csrf=${confirmCookie}`,
      },
      body: `token=${encodeURIComponent(tok)}&csrf_token=${encodeURIComponent(confirmCsrf)}`,
      redirect: 'manual',
    })
    const sessionCookie = `c402_session=${extractCookies(verifyRes).map.c402_session}`

    // Enable live billing on BOTH services
    stubRouter.setStripeLiveBillingEnabled(true)
    stubRouter.setAccountBillingMeta('ws64-billing@example.com', {
      stripe_customer_id: 'cus_console_1',
      subscription: { plan_id: 'builder', status: 'active', current_period_end_ms: 1_800_000_000_000 },
    })
    process.env.STRIPE_LIVE_BILLING_ENABLED = 'true'

    // GET /console renders plans, packs, portal, notices, and active subscription
    const dashHtml = await (await fetch(`${baseUrl}/console?notice=billing_success`, {
      headers: { Cookie: sessionCookie },
    })).text()
    const csrf = extractCsrfToken(dashHtml)
    assert.ok(csrf)
    assert.match(dashHtml, /Live USD billing is enabled/i)
    assert.match(dashHtml, /Starter.*\$25/i)
    assert.match(dashHtml, /Builder.*\$100/i)
    assert.match(dashHtml, /Scale.*\$500/i)
    assert.match(dashHtml, /\$10/)
    assert.match(dashHtml, /\$25/)
    assert.match(dashHtml, /\$100/)
    assert.match(dashHtml, /non-withdrawable/i)
    assert.match(dashHtml, /\$2,000\/day/i)
    assert.match(dashHtml, /action="\/console\/billing\/checkout"/)
    assert.match(dashHtml, /action="\/console\/billing\/portal"/)
    assert.match(dashHtml, /Manage Billing/i)
    assert.match(dashHtml, /Payment completed/i)

    const cancelHtml = await (await fetch(`${baseUrl}/console?notice=billing_canceled`, {
      headers: { Cookie: sessionCookie },
    })).text()
    assert.match(cancelHtml, /Checkout canceled/i)

    // Missing CSRF -> 403
    const noCsrfChk = await fetch(`${baseUrl}/console/billing/checkout`, {
      method: 'POST',
      headers: { Cookie: sessionCookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: 'kind=credit_pack&item_id=pack_10',
    })
    assert.equal(noCsrfChk.status, 403)

    const noCsrfPortal = await fetch(`${baseUrl}/console/billing/portal`, {
      method: 'POST',
      headers: { Cookie: sessionCookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: '',
    })
    assert.equal(noCsrfPortal.status, 403)

    // Dual-flag gating: local STRIPE_LIVE_BILLING_ENABLED unset -> 403 even if router=true
    delete process.env.STRIPE_LIVE_BILLING_ENABLED
    const halfOffChk = await fetch(`${baseUrl}/console/billing/checkout`, {
      method: 'POST',
      headers: { Cookie: sessionCookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: `csrf_token=${encodeURIComponent(csrf)}&kind=credit_pack&item_id=pack_10`,
    })
    assert.equal(halfOffChk.status, 403)
    process.env.STRIPE_LIVE_BILLING_ENABLED = 'true'

    // Valid checkout redirect -> 303 to https://checkout.stripe.com/...
    const okChk = await fetch(`${baseUrl}/console/billing/checkout`, {
      method: 'POST',
      headers: { Cookie: sessionCookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: `csrf_token=${encodeURIComponent(csrf)}&kind=credit_pack&item_id=pack_25`,
      redirect: 'manual',
    })
    assert.equal(okChk.status, 303)
    assert.match(okChk.headers.get('location'), /^https:\/\/checkout\.stripe\.com\//)

    // Valid portal redirect -> 303 to https://billing.stripe.com/...
    const okPortal = await fetch(`${baseUrl}/console/billing/portal`, {
      method: 'POST',
      headers: { Cookie: sessionCookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: `csrf_token=${encodeURIComponent(csrf)}`,
      redirect: 'manual',
    })
    assert.equal(okPortal.status, 303)
    assert.match(okPortal.headers.get('location'), /^https:\/\/billing\.stripe\.com\//)

    // Open-redirect protection: malicious checkout/portal URLs MUST be blocked (502, no redirect)
    stubRouter.setCheckoutUrlOverride('https://evil.example/checkout.stripe.com/phish')
    const badChk = await fetch(`${baseUrl}/console/billing/checkout`, {
      method: 'POST',
      headers: { Cookie: sessionCookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: `csrf_token=${encodeURIComponent(csrf)}&kind=plan&item_id=starter`,
      redirect: 'manual',
    })
    assert.equal(badChk.status, 502)
    assert.equal(badChk.headers.get('location'), null)
    stubRouter.setCheckoutUrlOverride(null)

    stubRouter.setPortalUrlOverride('https://checkout.stripe.com/wrong-host-for-portal')
    const badPortal = await fetch(`${baseUrl}/console/billing/portal`, {
      method: 'POST',
      headers: { Cookie: sessionCookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: `csrf_token=${encodeURIComponent(csrf)}`,
      redirect: 'manual',
    })
    assert.equal(badPortal.status, 502)
    assert.equal(badPortal.headers.get('location'), null)
    stubRouter.setPortalUrlOverride(null)

    // Frozen banner + XSS escaping
    stubRouter.setAccountBillingMeta('ws64-billing@example.com', {
      frozen_at_ms: 1_700_000_000_000,
      frozen_reason: `<img src=x onerror=alert('frozen')>`,
    })
    const frozenHtml = await (await fetch(`${baseUrl}/console`, { headers: { Cookie: sessionCookie } })).text()
    assert.match(frozenHtml, /Account Frozen/i)
    assert.ok(!frozenHtml.includes(`<img src=x onerror=alert('frozen')>`))
    assert.ok(frozenHtml.includes('&lt;img'))

    // Rate limiting -> 429 with Retry-After after burst
    resetConsoleRateLimits()
    let hit429 = false
    for (let i = 0; i < 15; i += 1) {
      const r = await fetch(`${baseUrl}/console/billing/checkout`, {
        method: 'POST',
        headers: { Cookie: sessionCookie, 'content-type': 'application/x-www-form-urlencoded' },
        body: `csrf_token=${encodeURIComponent(csrf)}&kind=credit_pack&item_id=pack_10`,
        redirect: 'manual',
      })
      if (r.status === 429) {
        assert.ok(Number(r.headers.get('retry-after')) >= 1)
        hit429 = true
        break
      }
    }
    assert.equal(hit429, true, 'expected 429 rate limit on /console/billing/checkout')

    stubRouter.setStripeLiveBillingEnabled(false)
    delete process.env.STRIPE_LIVE_BILLING_ENABLED
  })
})
