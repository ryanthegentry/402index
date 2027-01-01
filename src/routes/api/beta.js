import express, { Router } from 'express'
import defaultDb from '../../db.js'
import { tokensMatch, validateDomain } from '../../services/domain-verify.js'
import { readOutcomesSyncConfig, redactSecrets } from '../../services/outcomes-sync.js'

const ROUTER_TIMEOUT_MS = 8_000
const MAX_ROUTER_RESPONSE_BYTES = 256 * 1024

const STRICT_ISO_TZ_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/
const SQLITE_UTC_RE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/
const NAIVE_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/

function isValidCalendarDateTime(year, month, day, hour, minute, second) {
  if (month < 1 || month > 12) return false
  if (day < 1 || day > 31) return false
  if (hour < 0 || hour > 23) return false
  if (minute < 0 || minute > 59) return false
  if (second < 0 || second > 59) return false
  const probe = new Date(Date.UTC(year, month - 1, day, hour, minute, second))
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day &&
    probe.getUTCHours() === hour &&
    probe.getUTCMinutes() === minute &&
    probe.getUTCSeconds() === second
  )
}

/**
 * Strictly parse an ISO-8601 timestamp with explicit timezone (Z or +/-HH:MM) to epoch ms.
 * Returns null if unset, empty, missing timezone, or not a real calendar date.
 */
export function parseBetaDomainCutoffMs(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const m = STRICT_ISO_TZ_RE.exec(trimmed)
  if (!m) return null
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  const hour = Number(m[4])
  const minute = Number(m[5])
  const second = Number(m[6])
  if (!isValidCalendarDateTime(year, month, day, hour, minute, second)) {
    return null
  }
  if (m[8] !== 'Z') {
    const offHours = Number(m[10])
    const offMins = Number(m[11])
    if (offHours > 23 || offMins > 59) return null
  }
  const ms = Date.parse(trimmed)
  return Number.isSafeInteger(ms) ? ms : null
}

/**
 * Parse domain_claims.verified_at explicitly as UTC epoch ms.
 * SQLite datetime('now') stores `YYYY-MM-DD HH:MM:SS` in UTC without a trailing Z.
 */
export function parseVerifiedAtUtcMs(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null

  const sqliteMatch = SQLITE_UTC_RE.exec(trimmed)
  if (sqliteMatch) {
    const isoUtc = `${sqliteMatch[1]}-${sqliteMatch[2]}-${sqliteMatch[3]}T${sqliteMatch[4]}:${sqliteMatch[5]}:${sqliteMatch[6]}Z`
    return parseBetaDomainCutoffMs(isoUtc)
  }

  if (STRICT_ISO_TZ_RE.test(trimmed)) {
    return parseBetaDomainCutoffMs(trimmed)
  }

  const naiveMatch = NAIVE_ISO_RE.exec(trimmed)
  if (naiveMatch) {
    return parseBetaDomainCutoffMs(`${trimmed}Z`)
  }

  return null
}

function sanitizeBetaErrorText(input, env = process.env) {
  let text = redactSecrets(input, env?.ROUTER_INTERNAL_SECRET || '')
  text = text.replace(/\b(?:402r_[0-9a-f]+|402a_[A-Za-z0-9_-]+|beta_[A-Za-z0-9_-]+|vk_[A-Za-z0-9_-]+\.[A-Za-z0-9_+/=-]+)/g, '[REDACTED]')
  return text
}

async function readBoundedText(res, maxBytes = MAX_ROUTER_RESPONSE_BYTES) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error('Upstream response exceeded size limit')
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
        throw new Error('Upstream response exceeded size limit')
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
    }
  } finally {
    try { reader.releaseLock() } catch {}
  }
  return Buffer.concat(chunks).toString('utf8')
}

function createBoundedIpLimiter({ maxRequests, windowMs, maxBuckets = 10_000 }) {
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

const providerClaimIpLimiter = createBoundedIpLimiter({ maxRequests: 10, windowMs: 15 * 60_000 })

export function resetBetaClaimRateLimits() {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('resetBetaClaimRateLimits is not allowed in production')
  }
  providerClaimIpLimiter.reset()
}

/**
 * Shared verified-provider closed-beta credit claim helper used by both
 * POST /v1/beta/claim-provider-credit and POST /console/beta/claim-provider-credit.
 */
export async function claimProviderBetaCredit({
  domain,
  verificationToken,
  createSession = false,
  env = process.env,
  db = defaultDb,
  fetchImpl = fetch,
} = {}) {
  // 1. Validate BETA_DOMAIN_CUTOFF_ISO strictly at request time (fail closed 503)
  const cutoffMs = parseBetaDomainCutoffMs(env?.BETA_DOMAIN_CUTOFF_ISO)
  if (cutoffMs === null) {
    return {
      ok: false,
      status: 503,
      code: 'BETA_CUTOFF_NOT_CONFIGURED',
      error: 'Provider beta domain credit claims are not configured on this server',
    }
  }

  // 2. Validate non-empty string domain + verification_token
  if (typeof domain !== 'string' || domain.trim().length === 0) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_DOMAIN',
      error: 'domain must be a non-empty string',
    }
  }
  const normalizedDomain = domain.trim().toLowerCase().replace(/\.+$/, '')
  const domainError = validateDomain(normalizedDomain)
  if (domainError) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_DOMAIN',
      error: domainError,
    }
  }

  if (typeof verificationToken !== 'string' || verificationToken.trim().length === 0) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_VERIFICATION_TOKEN',
      error: 'verification_token must be a non-empty string',
    }
  }
  const submittedToken = verificationToken.trim()

  // 3. Look up verified domain_claims row and verify token in constant time
  const claim = db
    .prepare("SELECT * FROM domain_claims WHERE domain = ? AND status = 'verified'")
    .get(normalizedDomain)
  if (!claim) {
    return {
      ok: false,
      status: 403,
      code: 'DOMAIN_NOT_VERIFIED',
      error: 'No verified domain claim found for this domain',
    }
  }
  if (!tokensMatch(claim.verification_token, submittedToken)) {
    return {
      ok: false,
      status: 403,
      code: 'INVALID_VERIFICATION_TOKEN',
      error: 'Invalid verification token',
    }
  }

  // 4. Parse verified_at explicitly as UTC and enforce verifiedAtMs < cutoffMs
  const verifiedAtMs = parseVerifiedAtUtcMs(claim.verified_at)
  if (verifiedAtMs === null) {
    return {
      ok: false,
      status: 403,
      code: 'DOMAIN_VERIFICATION_TIMESTAMP_INVALID',
      error: 'Domain verification timestamp is missing or invalid',
    }
  }
  if (!(verifiedAtMs < cutoffMs)) {
    return {
      ok: false,
      status: 403,
      code: 'DOMAIN_VERIFIED_AFTER_CUTOFF',
      error: 'Only domains verified before the closed-beta cutoff are eligible for self-serve provider credit',
    }
  }

  // 5. Reject domains in quarantined_hosts (state IN ('quarantined', 'held'))
  const quarantined = db
    .prepare("SELECT state FROM quarantined_hosts WHERE hostname = ? AND state IN ('quarantined', 'held')")
    .get(normalizedDomain)
  if (quarantined) {
    return {
      ok: false,
      status: 403,
      code: 'DOMAIN_QUARANTINED',
      error: 'This domain is currently quarantined or held and cannot claim provider beta credit',
    }
  }

  // 6. Require >= 1 active, non-deleted, non-template, non-demo, healthy listing on this hostname
  const listingRow = db
    .prepare(
      `SELECT COUNT(*) AS c FROM services
       WHERE hostname = ?
         AND (status = 'active' OR status IS NULL)
         AND COALESCE(provider_deleted, 0) = 0
         AND COALESCE(is_template, 0) = 0
         AND COALESCE(is_demo, 0) = 0
         AND health_status = 'healthy'`
    )
    .get(normalizedDomain)
  if (!listingRow || listingRow.c < 1) {
    return {
      ok: false,
      status: 403,
      code: 'NO_ELIGIBLE_HEALTHY_LISTING',
      error: 'Domain must have at least one active, healthy, non-template, non-demo listing',
    }
  }

  // 7. Call router POST /internal/beta/redeem-domain over private mesh
  const routerCfg = readOutcomesSyncConfig(env)
  if (!routerCfg.enabled) {
    return {
      ok: false,
      status: 503,
      code: 'ROUTER_NOT_CONFIGURED',
      error: 'Router internal service is not configured',
    }
  }

  let res
  let rawText
  try {
    res = await fetchImpl(`${routerCfg.baseUrl}/internal/beta/redeem-domain`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${routerCfg.secret}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        domain: normalizedDomain,
        create_session: Boolean(createSession),
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(ROUTER_TIMEOUT_MS),
    })
    rawText = await readBoundedText(res)
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      return { ok: false, status: 504, code: 'UPSTREAM_TIMEOUT', error: 'Router request timed out' }
    }
    return {
      ok: false,
      status: 502,
      code: 'UPSTREAM_ERROR',
      error: sanitizeBetaErrorText(err, env) || 'Router request failed',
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

  if (res.status >= 200 && res.status < 300 && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return { ok: true, status: res.status, data: parsed }
  }

  const code = (parsed && typeof parsed.code === 'string' && parsed.code) || 'UPSTREAM_ERROR'
  const rawErr =
    (parsed && typeof parsed.error === 'string' && parsed.error) ||
    rawText ||
    `Router returned HTTP ${res.status}`
  return {
    ok: false,
    status: [400, 403, 404, 409, 410, 429, 503, 504].includes(res.status) ? res.status : 502,
    code,
    error: sanitizeBetaErrorText(rawErr, env),
  }
}

export function createBetaProviderClaimRouter({ limiter = providerClaimIpLimiter } = {}) {
  const router = Router()

  // 1. CORS + Cache-Control: no-store + CORP + OPTIONS preflight
  router.use((req, res, next) => {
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

  // 2. Scoped JSON body parser + local 4-arg JSON error handler (only mounted at /v1/beta/claim-provider-credit)
  router.use(express.json({ limit: '16kb' }))
  router.use((err, _req, res, next) => {
    if (!err) return next()
    res.set('Cache-Control', 'no-store')
    if (err.type === 'entity.too.large' || err.status === 413) {
      return res.status(413).json({ ok: false, code: 'PAYLOAD_TOO_LARGE', error: 'Request body too large' })
    }
    if (err instanceof SyntaxError || err.type === 'entity.parse.failed' || err.status === 400) {
      return res.status(400).json({ ok: false, code: 'INVALID_JSON', error: 'Invalid JSON body' })
    }
    return res.status(500).json({
      ok: false,
      code: 'INTERNAL_ERROR',
      error: sanitizeBetaErrorText(err?.message || String(err)),
    })
  })

  // 3. POST / (mounted at /v1/beta/claim-provider-credit)
  router.post('/', async (req, res) => {
    const clientIp = String(req.ip || req.socket?.remoteAddress || 'unknown').toLowerCase().slice(0, 128)
    const rl = limiter.check(clientIp)
    if (!rl.allowed) {
      res.set('Retry-After', String(rl.retryAfterSec))
      return res.status(429).json({
        ok: false,
        code: 'RATE_LIMITED',
        error: 'Too many provider credit claim attempts',
      })
    }

    const body = req.body
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_INPUT',
        error: 'Request body must be a JSON object',
      })
    }

    const result = await claimProviderBetaCredit({
      domain: body.domain,
      verificationToken: body.verification_token,
      createSession: false,
    })

    if (!result.ok) {
      return res.status(result.status).json({
        ok: false,
        code: result.code,
        error: result.error,
      })
    }

    return res.status(result.status).json(result.data)
  })

  // 4. 405/404 catch-all so nothing falls through to routerProxy after express.json()
  router.use((req, res) => {
    if (req.path === '/' && req.method !== 'POST') {
      res.set('Allow', 'POST, OPTIONS')
      return res.status(405).json({
        ok: false,
        code: 'METHOD_NOT_ALLOWED',
        error: 'Use POST for /v1/beta/claim-provider-credit',
      })
    }
    return res.status(404).json({
      ok: false,
      code: 'NOT_FOUND',
      error: 'Not found',
    })
  })

  return router
}

export const betaProviderClaimRouter = createBetaProviderClaimRouter()
