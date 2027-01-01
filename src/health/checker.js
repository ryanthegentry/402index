import { randomUUID } from 'crypto'
import dns from 'dns'
import { statfs } from 'fs/promises'
import { isIPv4, isIPv6 } from 'net'
import { dirname } from 'path'
import db, { DB_PATH, drainFreelistAsync } from '../db.js'
import { parseWwwAuthenticate, isValidMacaroon, isValidInvoice } from '../services/l402-utils.js'
import { parsePaymentRequired, parsePaymentRequiredBody, validatePaymentRequirements } from '../services/x402-utils.js'
import { detectProtocol, extractMppPaymentDetails, getPrimaryDetection } from '../services/detect-protocol.js'
import { probeEndpoint } from '../services/probe-endpoint.js'
import { LISTED } from '../services/visibility.js'
import { resolveProbeUrl, resolveProbeBody } from './probe-resolve.js'
import { recordSchedulerEvent } from '../services/scheduler-events.js'

export { resolveProbeUrl, resolveProbeBody }

export const TIMEOUT_MS = 5000
const HEALTH_WRITE_BATCH_SIZE = 200
const HEALTH_WRITE_FLUSH_MS = 5_000
const EMERGENCY_PRUNE_CHUNK_SIZE = 20_000
const EMERGENCY_PRUNE_MAX_CHUNKS = 25
// Sweep shape (2026-10-27). A pool of workers rather than lock-step batches, so one dead row
// (~10 s of timeouts) no longer stalls nine live ones; per-host politeness (waitForHost) is
// unchanged. Each sweep stops starting checks after its budget so it fits the hourly interval;
// whatever it did not reach is first in line next time (orderForSweep).
//
// Concurrency default 32 -> 8 (2026-12-01): each completed check runs ~5-6 synchronous SQL
// statements on the main thread, and 32 workers turned that into a steady queue of DB work
// (the sweep's SQL time doubled from 48s to 97s over the run, worst single stall 15.3s) that
// starved HTTP. HEALTH_SWEEP_CONCURRENCY still overrides it.
export const CONCURRENCY = parseInt(process.env.HEALTH_SWEEP_CONCURRENCY) || 8
const DEFAULT_SWEEP_BUDGET_MS = 50 * 60 * 1000
const HARD_TIMEOUT_GRACE_MS = 5 * 60 * 1000
const MAX_IN_FLIGHT_ENTRIES = 20
const MAX_IN_FLIGHT_URL_LEN = 200

/**
 * Parse a strictly positive finite millisecond value.
 * Returns null for undefined, null, empty strings, booleans, zero, negative, or non-finite values.
 */
export function parsePositiveMs(value) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value === 'boolean') return null
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : null
}

function resolveSweepBudgetMs({ budgetMs, env = process.env } = {}) {
  return parsePositiveMs(budgetMs) ?? parsePositiveMs(env?.HEALTH_SWEEP_BUDGET_MS) ?? DEFAULT_SWEEP_BUDGET_MS
}

/**
 * Resolve the hard wall-clock watchdog deadline for a health sweep.
 * Evaluated dynamically per call so env changes and injected overrides take effect cleanly.
 */
export function resolveHealthHardTimeoutMs({ budgetMs, hardTimeoutMs, env = process.env } = {}) {
  const effectiveBudgetMs = resolveSweepBudgetMs({ budgetMs, env })
  return parsePositiveMs(hardTimeoutMs)
    ?? parsePositiveMs(env?.HEALTH_SWEEP_HARD_TIMEOUT_MS)
    ?? (effectiveBudgetMs + HARD_TIMEOUT_GRACE_MS)
}

/**
 * Parse an IPv6 literal into 8 uint16 segments (handling %zone, :: compression,
 * and trailing dotted-quad IPv4 notation). Returns null if malformed.
 * @param {string} raw
 * @returns {number[]|null}
 */
function parseIpv6Segments(raw) {
  if (typeof raw !== 'string') return null
  const stripped = raw.trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase()
  if (!stripped) return null

  const doubleColonParts = stripped.split('::')
  if (doubleColonParts.length > 2) return null

  const expandSide = (side) => {
    if (!side) return []
    const tokens = side.split(':')
    const out = []
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]
      if (tok.includes('.')) {
        // Dotted-quad IPv4 is only valid as the final token
        if (i !== tokens.length - 1) return null
        const octets = tok.split('.')
        if (octets.length !== 4) return null
        const nums = []
        for (const o of octets) {
          if (!/^\d{1,3}$/.test(o)) return null
          const n = Number(o)
          if (n < 0 || n > 255) return null
          nums.push(n)
        }
        out.push((nums[0] << 8) | nums[1])
        out.push((nums[2] << 8) | nums[3])
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null
        out.push(parseInt(tok, 16))
      }
    }
    return out
  }

  if (doubleColonParts.length === 1) {
    const segs = expandSide(doubleColonParts[0])
    return segs && segs.length === 8 ? segs : null
  }

  const left = expandSide(doubleColonParts[0])
  const right = expandSide(doubleColonParts[1])
  if (!left || !right) return null
  if (doubleColonParts[0].includes('.') && doubleColonParts[1].length > 0) return null
  const missing = 8 - left.length - right.length
  if (missing < 1) return null
  return [...left, ...new Array(missing).fill(0), ...right]
}

/**
 * Check if a resolved IP address is private/reserved.
 * @param {string|null} ip - IPv4 or IPv6 address to check
 * @returns {boolean} True if the IP is private, reserved, or malformed
 */
export function isPrivateIp(ip) {
  if (!ip || typeof ip !== 'string') return true

  // IPv6 checks
  if (isIPv6(ip) || ip.includes(':')) {
    const segs = parseIpv6Segments(ip)
    if (!segs) return true // Malformed IPv6 = fail closed

    const [s0, s1, s2, s3, s4, s5, s6, s7] = segs

    // IPv4-mapped IPv6 (::ffff:0:0/96) — delegate to IPv4 private checks
    if (s0 === 0 && s1 === 0 && s2 === 0 && s3 === 0 && s4 === 0 && s5 === 0xffff) {
      const v4 = `${(s6 >> 8) & 0xff}.${s6 & 0xff}.${(s7 >> 8) & 0xff}.${s7 & 0xff}`
      return isPrivateIp(v4)
    }

    // Unspecified (::), loopback (::1), and deprecated IPv4-compatible (::/96)
    if (s0 === 0 && s1 === 0 && s2 === 0 && s3 === 0 && s4 === 0 && s5 === 0) return true

    // NAT64 well-known prefix (64:ff9b::/96) and local-use (64:ff9b:1::/48)
    if (s0 === 0x0064 && s1 === 0xff9b && (
      (s2 === 0 && s3 === 0 && s4 === 0 && s5 === 0) || s2 === 0x0001
    )) return true

    // ULA fc00::/7 (fc00:: - fdff::)
    if ((s0 & 0xfe00) === 0xfc00) return true

    // Link-local fe80::/10 (fe80:: - febf::)
    if ((s0 & 0xffc0) === 0xfe80) return true

    // Site-local fec0::/10 (fec0:: - feff::)
    if ((s0 & 0xffc0) === 0xfec0) return true

    // Multicast ff00::/8
    if ((s0 & 0xff00) === 0xff00) return true

    // Documentation 2001:db8::/32
    if (s0 === 0x2001 && s1 === 0x0db8) return true

    return false
  }

  // IPv4 checks — parse octets
  const parts = ip.split('.')
  if (parts.length !== 4) return true // Malformed
  const octets = []
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return true
    const n = Number(p)
    if (n < 0 || n > 255) return true
    octets.push(n)
  }

  const [a, b] = octets
  if (a === 10) return true                           // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true    // 172.16.0.0/12
  if (a === 192 && b === 168) return true             // 192.168.0.0/16
  if (a === 127) return true                          // 127.0.0.0/8
  if (a === 169 && b === 254) return true             // 169.254.0.0/16 (link-local)
  if (a === 0) return true                            // 0.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true   // 100.64.0.0/10 (CGNAT)

  return false
}

// Validate URL scheme only (hostname checked after DNS resolution)
export function isBlockedScheme(urlStr) {
  try {
    const parsed = new URL(urlStr)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return true
    return false
  } catch {
    return true // Malformed URL = blocked
  }
}

/**
 * Resolve hostname and check if any resolved record points to a private IP (defeats DNS rebinding).
 * @param {string} urlStr - URL whose hostname will be resolved via DNS
 * @returns {Promise<string|null>} Block reason string if private/unreachable, or null if safe
 */
export async function resolveAndCheck(urlStr, { timeoutMs = TIMEOUT_MS, signal = null } = {}) {
  if (signal?.aborted) {
    return 'blocked: DNS resolution aborted'
  }
  const parsed = new URL(urlStr)
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '') // Strip brackets from IPv6

  // If hostname is already an IP literal, check directly
  if (isIPv4(hostname) || isIPv6(hostname)) {
    return isPrivateIp(hostname) ? 'blocked: private/internal IP' : null
  }

  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : TIMEOUT_MS
  const lookupPromise = Promise.resolve().then(() => dns.promises.lookup(hostname, { all: true }))
  // Prevent unhandledRejection if timeout or abort settles before a failing DNS lookup resolves
  lookupPromise.catch(() => {})

  let timer = null
  let onAbort = null
  try {
    const resolved = await new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(Object.assign(new Error('DNS lookup aborted'), { code: 'ABORT_ERR' }))
        return
      }
      timer = setTimeout(() => {
        timer = null
        reject(Object.assign(new Error(`DNS lookup timed out after ${effectiveTimeoutMs}ms`), { code: 'ETIMEDOUT' }))
      }, effectiveTimeoutMs)
      timer.unref?.()

      if (signal) {
        onAbort = () => {
          reject(Object.assign(new Error('DNS lookup aborted'), { code: 'ABORT_ERR' }))
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }

      lookupPromise.then(resolve, reject)
    })
    const records = Array.isArray(resolved)
      ? resolved
      : (resolved && typeof resolved === 'object' && typeof resolved.address === 'string')
        ? [resolved]
        : (typeof resolved === 'string' ? [resolved] : [])
    if (records.length === 0) {
      return `blocked: DNS resolution returned no records for ${hostname}`
    }
    for (const rec of records) {
      const address = typeof rec === 'string' ? rec : rec?.address
      if (!address || isPrivateIp(address)) {
        return `blocked: ${hostname} resolves to private IP ${address}`
      }
    }
    return null
  } catch (err) {
    return `blocked: DNS resolution failed for ${hostname}: ${err.code || err.message}`
  } finally {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort)
    }
  }
}

// Lazy-initialized prepared statements (avoids coupling to db.js import order)
const stmts = {}
function stmt(key, sql) {
  if (!stmts[key]) stmts[key] = db.prepare(sql)
  return stmts[key]
}

// Quarantined hosts are excluded (LISTED): evaluateQuarantine() probes them once per run instead.
export const SWEEP_SQL = `SELECT id, url, protocol, http_method, probe_body, input_schema, latency_p50_ms, consecutive_failures, consecutive_latency_spikes, registered_at, x402_payment_valid, x402_facilitator_reachable, x402_asset_known, source, domain_verified, supply_tier, last_checked, hostname FROM services WHERE ${LISTED} AND (probe_status = 'probeable' OR probe_status IS NULL)`
const getServices = () => stmt('getServices', SWEEP_SQL)

const getServiceHealthStatus = () => stmt('getServiceHealthStatus',
  'SELECT health_status FROM services WHERE id = ?'
)

const getServiceEventData = () => stmt('getServiceEventData',
  'SELECT id, name, url, protocol, category, health_status FROM services WHERE id = ?'
)

const insertHealthCheck = () => stmt('insertHealthCheck', `
  INSERT INTO health_checks (service_id, status, response_time_ms, http_status, error_message)
  VALUES (@service_id, @status, @response_time_ms, @http_status, @error_message)
`)

const updateService = () => stmt('updateService', `
  UPDATE services SET
    health_status = @health_status,
    latency_p50_ms = @latency_p50_ms,
    last_checked = datetime('now'),
    last_seen_healthy = CASE WHEN @health_status = 'healthy' THEN datetime('now') ELSE last_seen_healthy END,
    consecutive_failures = @consecutive_failures,
    consecutive_latency_spikes = @consecutive_latency_spikes,
    uptime_30d = @uptime_30d,
    reliability_score = @reliability_score,
    x402_payment_valid = COALESCE(@x402_payment_valid, x402_payment_valid),
    x402_facilitator_reachable = COALESCE(@x402_facilitator_reachable, x402_facilitator_reachable),
    x402_asset_known = COALESCE(@x402_asset_known, x402_asset_known),
    l402_compliant = COALESCE(@l402_compliant, l402_compliant),
    l402_degrade_reason = @l402_degrade_reason,
    l402_format = COALESCE(@l402_format, l402_format),
    lnget_compatible = COALESCE(@lnget_compatible, lnget_compatible),
    payment_asset = COALESCE(payment_asset, @mpp_payment_asset),
    payment_network = COALESCE(payment_network, @mpp_payment_network),
    updated_at = CASE
      WHEN health_status IS NOT @health_status
        OR x402_payment_valid IS NOT COALESCE(@x402_payment_valid, x402_payment_valid)
        OR x402_facilitator_reachable IS NOT COALESCE(@x402_facilitator_reachable, x402_facilitator_reachable)
        OR x402_asset_known IS NOT COALESCE(@x402_asset_known, x402_asset_known)
        OR l402_compliant IS NOT COALESCE(@l402_compliant, l402_compliant)
        OR l402_degrade_reason IS NOT @l402_degrade_reason
        OR l402_format IS NOT COALESCE(@l402_format, l402_format)
        OR lnget_compatible IS NOT COALESCE(@lnget_compatible, lnget_compatible)
        OR payment_asset IS NOT COALESCE(payment_asset, @mpp_payment_asset)
        OR payment_network IS NOT COALESCE(payment_network, @mpp_payment_network)
      THEN datetime('now')
      ELSE updated_at
    END
  WHERE id = @id
`)

const getUptime = () => stmt('getUptime', `
  SELECT
    COUNT(*) as total,
    SUM(CASE WHEN status IN ('healthy', 'degraded') THEN 1 ELSE 0 END) as up
  FROM health_checks
  WHERE service_id = ?
    AND checked_at > datetime('now', '-3 days')
`)

const getRecentLatencies = () => stmt('getRecentLatencies', `
  SELECT response_time_ms FROM health_checks
  WHERE service_id = ? AND response_time_ms IS NOT NULL
  ORDER BY checked_at DESC
  LIMIT 20
`)

const persistHttpMethod = () => stmt('persistHttpMethod', `
  UPDATE services SET http_method = @http_method, updated_at = datetime('now')
  WHERE id = @id AND (http_method IS NULL OR http_method = 'GET')
`)

// Protocol change detection statements
const getExistingProtocols = () => stmt('getExistingProtocols',
  "SELECT protocol FROM services WHERE url = ? AND provider_deleted = 0 AND status != 'rejected'"
)

const upsertProtocolChange = () => stmt('upsertProtocolChange', `
  INSERT INTO protocol_changes (id, url, hostname, service_id, registered_protocol, detected_protocol, type, contact_email)
  VALUES (@id, @url, @hostname, @service_id, @registered_protocol, @detected_protocol, @type, @contact_email)
  ON CONFLICT(url, detected_protocol, type) DO UPDATE SET
    last_detected_at = datetime('now'),
    detection_count = detection_count + 1,
    service_id = excluded.service_id,
    contact_email = NULL
  WHERE status != 'dismissed'
`)

function calculateP50(serviceId) {
  const rows = getRecentLatencies().all(serviceId)
  if (rows.length === 0) return null
  const sorted = rows.map(r => r.response_time_ms).sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

/**
 * A disabled Vercel deployment answers every path with Vercel's own HTTP 402 and
 * `x-vercel-error: DEPLOYMENT_DISABLED` (no payment terms). Treat that as a failed
 * check, not as an active paywall. Returns an error message or null.
 */
export function hostingErrorFor(res) {
  const vercelError = res?.headers?.get?.('x-vercel-error')
  if (res?.status === 402 && vercelError) return `hosting disabled (x-vercel-error: ${vercelError})`
  return null
}

/**
 * Perform the HTTP check.
 * For GET (default): HEAD → fallback GET.
 * For POST: sends POST with empty JSON body (L402 middleware fires before body validation).
 * @param {string} url
 * @param {string} [httpMethod='GET']
 * @returns {{ httpStatus: number|null, responseTimeMs: number|null, errorMessage: string|null, wwwAuthenticate: string|null, paymentRequired: string|null, responseBody: string|null }}
 */
export async function performHttpCheck(url, httpMethod = 'GET', probeBody = '{}') {
  const empty = { httpStatus: null, responseTimeMs: null, errorMessage: null, wwwAuthenticate: null, paymentRequired: null, responseBody: null }

  // SSRF protection: block non-http(s) schemes
  if (isBlockedScheme(url)) {
    return { ...empty, errorMessage: 'blocked: non-http(s) scheme' }
  }

  // SSRF protection: resolve hostname and check against private IP ranges
  const blockReason = await resolveAndCheck(url, { timeoutMs: TIMEOUT_MS })
  if (blockReason) {
    return { ...empty, errorMessage: blockReason }
  }

  try {
    if (httpMethod === 'POST') {
      const startPost = Date.now()
      const postRes = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: probeBody,
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'manual',
      })
      const postHostingError = hostingErrorFor(postRes)
      postRes.body?.cancel?.().catch?.(() => {})
      if (postHostingError) return { ...empty, httpStatus: postRes.status, responseTimeMs: Date.now() - startPost, errorMessage: postHostingError }
      return {
        httpStatus: postRes.status,
        responseTimeMs: Date.now() - startPost,
        errorMessage: null,
        wwwAuthenticate: postRes.headers.get('www-authenticate'),
        paymentRequired: postRes.headers.get('payment-required'),
        responseBody: null,
      }
    }

    // Default: HEAD → fallback GET
    const startHead = Date.now()
    const headRes = await fetch(url, {
      method: 'HEAD',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: 'manual',
    })
    let httpStatus = headRes.status
    let responseTimeMs = Date.now() - startHead
    const headHostingError = hostingErrorFor(headRes)
    headRes.body?.cancel?.().catch?.(() => {})
    if (headHostingError) return { ...empty, httpStatus, responseTimeMs, errorMessage: headHostingError }
    let wwwAuthenticate = headRes.headers.get('www-authenticate')
    let paymentRequired = headRes.headers.get('payment-required')

    // If not 402, retry with GET (some endpoints only return 402 on GET)
    let responseBody = null
    if (httpStatus !== 402) {
      const startGet = Date.now()
      const getRes = await fetch(url, {
        method: 'GET',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'manual',
      })
      httpStatus = getRes.status
      responseTimeMs = Date.now() - startGet
      wwwAuthenticate = getRes.headers.get('www-authenticate')
      paymentRequired = getRes.headers.get('payment-required')
      const getHostingError = hostingErrorFor(getRes)
      if (getHostingError) {
        getRes.body?.cancel?.().catch?.(() => {})
        return { ...empty, httpStatus, responseTimeMs, errorMessage: getHostingError }
      }

      // Capture response body for V1 x402 parsing (limit 64KB)
      if (httpStatus === 402 && !paymentRequired) {
        try {
          responseBody = await getRes.text()
          if (responseBody.length > 65536) responseBody = null
        } catch {
          responseBody = null
        }
      } else {
        getRes.body?.cancel?.().catch?.(() => {})
      }
    }

    return { httpStatus, responseTimeMs, errorMessage: null, wwwAuthenticate, paymentRequired, responseBody }
  } catch (err) {
    const errorMessage = (err.name === 'TimeoutError' || err.code === 'ABORT_ERR') ? 'timeout' : err.message
    return { ...empty, errorMessage }
  }
}

/**
 * Classify HTTP result into two status domains:
 * - checkStatus: raw result for health_checks table ('healthy'|'degraded'|'down'|'timeout'|'error')
 * - healthStatus: derived aggregate for services table ('healthy'|'degraded'|'down'|'unknown')
 */
export function classifyHealthStatus(httpStatus, errorMessage, prevFailures, historicalP50, responseTimeMs, prevLatencySpikes = 0) {
  if (errorMessage) {
    const newFailures = (prevFailures || 0) + 1
    return {
      healthStatus: newFailures >= 3 ? 'down' : 'unknown',
      checkStatus: errorMessage === 'timeout' ? 'timeout' : 'error',
      consecutiveFailures: newFailures,
      consecutiveLatencySpikes: 0,
    }
  }

  if (httpStatus === 402) {
    // 402 = paywall active = healthy (unless sustained latency degradation)
    if (historicalP50 && responseTimeMs > historicalP50 * 2) {
      const newSpikes = (prevLatencySpikes || 0) + 1
      return {
        healthStatus: newSpikes >= 3 ? 'degraded' : 'healthy',
        checkStatus: newSpikes >= 3 ? 'degraded' : 'healthy',
        consecutiveFailures: 0,
        consecutiveLatencySpikes: newSpikes,
      }
    }
    return { healthStatus: 'healthy', checkStatus: 'healthy', consecutiveFailures: 0, consecutiveLatencySpikes: 0 }
  }

  if (httpStatus === 200) {
    // 200 on a paywall = possible misconfiguration
    return { healthStatus: 'degraded', checkStatus: 'degraded', consecutiveFailures: prevFailures || 0, consecutiveLatencySpikes: 0 }
  }

  if (httpStatus >= 500) {
    const newFailures = (prevFailures || 0) + 1
    return {
      healthStatus: newFailures >= 3 ? 'down' : 'degraded',
      checkStatus: 'down',
      consecutiveFailures: newFailures,
      consecutiveLatencySpikes: 0,
    }
  }

  // 429 = rate limited by provider. Don't punish — preserve previous health state.
  if (httpStatus === 429) {
    return { healthStatus: 'degraded', checkStatus: 'rate_limited', consecutiveFailures: prevFailures || 0, consecutiveLatencySpikes: 0 }
  }

  // 405 = Method Not Allowed. Signal for http_method auto-detection (future).
  if (httpStatus === 405) {
    return { healthStatus: 'degraded', checkStatus: 'method_not_allowed', consecutiveFailures: prevFailures || 0, consecutiveLatencySpikes: 0 }
  }

  // 406 = Not Acceptable. Provider rejected the request body before reaching the paywall.
  if (httpStatus === 406) {
    return { healthStatus: 'degraded', checkStatus: 'not_acceptable', consecutiveFailures: prevFailures || 0, consecutiveLatencySpikes: 0 }
  }

  // Other status codes (3xx, 4xx except 402/429/405/406)
  return { healthStatus: 'degraded', checkStatus: 'degraded', consecutiveFailures: prevFailures || 0, consecutiveLatencySpikes: 0 }
}

/**
 * Compute a 0-100 reliability score based on trailing health data.
 * Weights: uptime 50%, latency 25%, streak 15%, age 10%.
 */
export function computeReliabilityScore(service) {
  let score = 0

  // Uptime (50%)
  if (service.uptime_30d != null) {
    score += service.uptime_30d * 100 * 0.5
  }

  // Latency (25%)
  const p50 = service.latency_p50_ms
  if (p50 != null) {
    if (p50 < 200) score += 25
    else if (p50 < 500) score += 20
    else if (p50 < 1000) score += 15
    else if (p50 < 2000) score += 10
    else score += 5
  }

  // Streak (15%)
  const failures = service.consecutive_failures || 0
  if (failures === 0) score += 15
  else if (failures === 1) score += 10
  else if (failures === 2) score += 5

  // Age (10%)
  if (service.registered_at) {
    const ageMs = Date.now() - new Date(service.registered_at + 'Z').getTime()
    const ageDays = ageMs / (1000 * 60 * 60 * 24)
    if (ageDays > 7) score += 10
    else if (ageDays > 3) score += 7
    else if (ageDays > 1) score += 5
    else score += 2
  }

  return Math.round(score * 10) / 10
}

// ─── Per-host rate limiting & dedup ──────────────────────────────────────────

const PER_HOST_MIN_INTERVAL_MS = 1000

const hostLastProbe = new Map()
const checkedThisCycle = new Set()

export function getHostname(url) {
  try { return new URL(url).hostname } catch { return url }
}

export function shuffleArray(arr) {
  const shuffled = [...arr]
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]]
  }
  return shuffled
}

export async function waitForHost(hostname, { signal = null, hostLastProbeMap = hostLastProbe, now = Date.now } = {}) {
  if (signal?.aborted) return
  const currentNow = now()
  const prev = hostLastProbeMap.get(hostname)
  const nextAllowed = prev != null
    ? Math.max(currentNow, prev + PER_HOST_MIN_INTERVAL_MS)
    : currentNow
  // Reserve slot atomically before awaiting so concurrent workers targeting the same host serialize cleanly
  hostLastProbeMap.set(hostname, nextAllowed)
  const delay = nextAllowed - currentNow
  if (delay > 0) {
    await new Promise((resolve) => {
      if (signal?.aborted) {
        resolve()
        return
      }
      let timer = null
      const finish = () => {
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        signal?.removeEventListener('abort', finish)
        resolve()
      }
      timer = setTimeout(finish, delay)
      // Keep sleep timer ref'd while awaited (otherwise standalone scripts/tests exit mid-sleep);
      // aborting `signal` clears it immediately in `finish` so shutdown never hangs.
      signal?.addEventListener('abort', finish, { once: true })
    })
  }
}

// Facilitator reachability cache (15-minute TTL)
const facilitatorCache = new Map()
const FACILITATOR_CACHE_TTL_MS = 15 * 60 * 1000

/**
 * Check if a facilitator URL is reachable (cached).
 * @param {string} url
 * @param {{ signal?: AbortSignal|null }} [opts]
 * @returns {Promise<boolean>}
 */
async function checkFacilitatorReachable(url, { signal = null } = {}) {
  if (signal?.aborted) return false
  const cached = facilitatorCache.get(url)
  if (cached && Date.now() - cached.ts < FACILITATOR_CACHE_TTL_MS) {
    return cached.reachable
  }

  let reachable = false
  try {
    const blockReason = await resolveAndCheck(url, { timeoutMs: TIMEOUT_MS, signal })
    if (signal?.aborted) return false
    if (!blockReason) {
      const timeoutSignal = AbortSignal.timeout(TIMEOUT_MS)
      const fetchSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal
      const res = await fetch(url, {
        method: 'HEAD',
        signal: fetchSignal,
        redirect: 'follow',
      })
      res.body?.cancel?.().catch?.(() => {})
      if (signal?.aborted) return false
      // Any non-error response means the facilitator is up
      reachable = res.status < 500
    }
  } catch {
    if (signal?.aborted) return false
    reachable = false
  }

  if (signal?.aborted) return false
  facilitatorCache.set(url, { reachable, ts: Date.now() })
  return reachable
}

function emitHealthTransitions(transitions) {
  const changed = transitions.filter(t => t.oldStatus && t.oldStatus !== t.healthStatus)
  if (changed.length === 0) return
  import('../services/events.js').then(({ emit }) => {
    if (!db?.open) return
    for (const { serviceId, oldStatus, healthStatus } of changed) {
      if (!db?.open) return
      const serviceData = getServiceEventData().get(serviceId)
      if (!serviceData) continue
      emit('service.health_changed', { ...serviceData, old_status: oldStatus }, db)
      if (healthStatus === 'down' && oldStatus !== 'down') {
        emit('service.down', serviceData, db)
      }
    }
  }).catch(err => console.error('[health] Event emission error:', err.message))
}

let flushHealthBatchTxFn = null
const flushHealthBatchTx = () => (flushHealthBatchTxFn ??= db.transaction((items) => {
  const transitions = []
  for (const { serviceId, fields } of items) {
    try {
      const oldStatus = writeHealthResult(serviceId, fields)
      if (oldStatus && oldStatus !== fields.healthStatus) {
        transitions.push({ serviceId, oldStatus, healthStatus: fields.healthStatus })
      }
    } catch (err) {
      if (err.message && err.message.includes('FOREIGN KEY constraint failed') && db.inTransaction) {
        console.warn(`[health] Service ${serviceId} was deleted during check — skipping persist`)
        continue
      }
      console.error(`[health] could not store check for ${serviceId}: status=${fields.checkStatus} http=${fields.httpStatus ?? 'none'}: ${err.message}`)
      throw err
    }
  }
  return transitions
}))

/**
 * Sweep-scoped write buffer that batches health_checks + services updates into
 * single SQLite transactions (flushing at maxSize or flushIntervalMs).
 * Emits status-change events strictly after transaction commit.
 */
export function createHealthWriteBuffer({
  maxSize = HEALTH_WRITE_BATCH_SIZE,
  flushIntervalMs = HEALTH_WRITE_FLUSH_MS,
  signal = null,
} = {}) {
  let pending = []
  let stopped = false
  let timer = null

  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }

  const flush = () => {
    clearTimer()
    if (stopped || signal?.aborted || !db?.open || pending.length === 0) return 0
    const batch = pending
    pending = []
    const transitions = flushHealthBatchTx()(batch)
    if (transitions.length > 0) {
      emitHealthTransitions(transitions)
    }
    return batch.length
  }

  const armTimer = () => {
    if (stopped || timer || pending.length === 0) return
    timer = setTimeout(() => {
      timer = null
      try {
        flush()
      } catch (err) {
        console.error('[health] Batched health flush failed:', err?.message || err)
      }
    }, flushIntervalMs)
    timer.unref?.()
  }

  return {
    enqueue(serviceId, fields) {
      if (stopped || signal?.aborted) return
      pending.push({ serviceId, fields })
      if (pending.length >= maxSize) {
        flush()
      } else {
        armTimer()
      }
    },
    flush,
    stop() {
      stopped = true
      clearTimer()
      pending = []
    },
  }
}

/**
 * Persist health check result and update service record.
 *
 * When called with a sweep-scoped `writeBuffer`, enqueues into the batched transaction buffer;
 * direct calls without `writeBuffer` commit immediately in a single transaction.
 */
export function persistHealthResult(serviceId, fields, { writeBuffer = null } = {}) {
  if (writeBuffer) {
    writeBuffer.enqueue(serviceId, fields)
    return
  }
  const { checkStatus, healthStatus, httpStatus } = fields
  try {
    const oldStatus = writeHealthResultTx()(serviceId, fields)

    // Emit events on health status change (fire-and-forget, strictly post-commit)
    if (oldStatus && oldStatus !== healthStatus) {
      emitHealthTransitions([{ serviceId, oldStatus, healthStatus }])
    }
  } catch (err) {
    if (err.message && err.message.includes('FOREIGN KEY constraint failed')) {
      console.warn(`[health] Service ${serviceId} was deleted during check — skipping persist`)
      return
    }
    // Name the raw HTTP status: a status the CHECK enum rejects (e.g. 406 → not_acceptable,
    // #309/#313) otherwise surfaces only as a generic sweep error with no status attached.
    console.error(`[health] could not store check for ${serviceId}: status=${checkStatus} http=${httpStatus ?? 'none'}: ${err.message}`)
    throw err
  }
}

let writeHealthResultTxFn = null
const writeHealthResultTx = () => (writeHealthResultTxFn ??= db.transaction(writeHealthResult))

/** The synchronous DB half of persistHealthResult. Returns the health_status before the update. */
function writeHealthResult(serviceId, { checkStatus, healthStatus, httpStatus, responseTimeMs, errorMessage, consecutiveFailures, consecutiveLatencySpikes, historicalP50, registeredAt, x402PaymentValid, x402FacilitatorReachable, x402AssetKnown, l402Compliant, l402DegradeReason, l402Format, lngetCompatible, mppPaymentAsset, mppPaymentNetwork }) {
  // Read current status before update (for event emission)
  const oldStatus = getServiceHealthStatus().get(serviceId)?.health_status

  insertHealthCheck().run({
    service_id: serviceId,
    status: checkStatus,
    response_time_ms: responseTimeMs,
    http_status: httpStatus,
    error_message: errorMessage || (httpStatus >= 500 ? `HTTP ${httpStatus}` : null),
  })

  const newP50 = errorMessage ? (historicalP50 || null) : (calculateP50(serviceId) ?? responseTimeMs)
  const uptime = calculateUptime(serviceId)

  const reliability = computeReliabilityScore({
    uptime_30d: uptime,
    latency_p50_ms: newP50,
    consecutive_failures: consecutiveFailures,
    registered_at: registeredAt,
  })

  updateService().run({
    id: serviceId,
    health_status: healthStatus,
    latency_p50_ms: newP50,
    consecutive_failures: consecutiveFailures,
    consecutive_latency_spikes: consecutiveLatencySpikes ?? 0,
    uptime_30d: uptime,
    reliability_score: reliability,
    x402_payment_valid: x402PaymentValid ?? null,
    x402_facilitator_reachable: x402FacilitatorReachable ?? null,
    x402_asset_known: x402AssetKnown ?? null,
    l402_compliant: l402Compliant ?? null,
    l402_degrade_reason: l402DegradeReason ?? null,
    l402_format: l402Format ?? null,
    lnget_compatible: lngetCompatible ?? null,
    mpp_payment_asset: mppPaymentAsset ?? null,
    mpp_payment_network: mppPaymentNetwork ?? null,
  })

  return oldStatus
}

const L402_COMPLIANT_FORMATS = new Set(['v2_tlv', 'v1_binary'])
const L402_NON_COMPLIANT_FORMATS = new Set(['v0_text', 'json', 'unknown'])

/**
 * Derive integer l402_compliant flag from l402_format using explicit allowlists
 * matching ?l402_compliant=true|false in src/queries/services.js.
 *
 * @param {string|null|undefined} l402Format
 * @returns {1|0|null}
 */
export function deriveL402Compliant(l402Format) {
  if (L402_COMPLIANT_FORMATS.has(l402Format)) return 1
  if (L402_NON_COMPLIANT_FORMATS.has(l402Format)) return 0
  return null
}

/**
 * Build protocol-specific fields for persistHealthResult.
 * Extracted from checkService to enable reuse for sibling updates.
 *
 * @param {string} protocol - 'L402'|'x402'|'MPP'
 * @param {object} detection - Primary detection for this protocol from getPrimaryDetection()
 * @param {object} result - Probe result from probeEndpoint()
 * @param {object} service - Service row (needs x402_payment_valid, x402_facilitator_reachable, x402_asset_known, http_method)
 * @returns {Promise<{x402PaymentValid, x402FacilitatorReachable, x402AssetKnown, l402Format, lngetCompatible, l402DegradeReason, l402Compliant}>}
 */
export async function buildProtocolFields(protocol, detection, result, service, { signal = null } = {}) {
  let x402PaymentValid = null
  let x402FacilitatorReachable = null
  let x402AssetKnown = null
  let l402Format = null

  if (signal?.aborted) {
    return {
      x402PaymentValid,
      x402FacilitatorReachable,
      x402AssetKnown,
      l402Format,
      lngetCompatible: null,
      l402Compliant: null,
      mppPaymentAsset: null,
      mppPaymentNetwork: null,
    }
  }

  if (protocol === 'x402' && result.httpStatus === 402 && !result.errorMessage) {
    const currentPaymentValid = service.x402_payment_valid
    if (currentPaymentValid === 1 && !result.paymentRequired && !result.responseBody) {
      x402PaymentValid = currentPaymentValid
      x402FacilitatorReachable = service.x402_facilitator_reachable ?? null
      x402AssetKnown = service.x402_asset_known ?? null
    } else {
      let paymentRequiredHeader = result.paymentRequired
      let v1BodyText = result.responseBody

      // x402 GET retry — some servers only include payment headers on content-bearing responses
      if (!paymentRequiredHeader && !v1BodyText && String(result.methodUsed || service.http_method || 'GET').trim().toUpperCase() === 'GET') {
        if (!signal?.aborted) {
          try {
            const timeoutSignal = AbortSignal.timeout(TIMEOUT_MS)
            const fetchSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal
            const getRes = await fetch(result.finalUrl || service.url, {
              method: 'GET',
              signal: fetchSignal,
              redirect: 'manual',
            })
            if (!signal?.aborted && getRes.status === 402) {
              paymentRequiredHeader = getRes.headers.get('payment-required')
              if (!paymentRequiredHeader) {
                try {
                  v1BodyText = await getRes.text()
                  if (v1BodyText.length > 65536) v1BodyText = null
                } catch {
                  v1BodyText = null
                }
              } else {
                getRes.body?.cancel?.().catch?.(() => {})
              }
            } else {
              getRes.body?.cancel?.().catch?.(() => {})
            }
          } catch {
            // GET retry failed
          }
        }
      }

      if (signal?.aborted) {
        return {
          x402PaymentValid: null,
          x402FacilitatorReachable: null,
          x402AssetKnown: null,
          l402Format: null,
          lngetCompatible: null,
          l402Compliant: null,
          mppPaymentAsset: null,
          mppPaymentNetwork: null,
        }
      }

      const parsed = parsePaymentRequired(paymentRequiredHeader)
      let accepts = null

      if (parsed.valid) {
        accepts = parsed.accepts
      } else if (v1BodyText) {
        const bodyParsed = parsePaymentRequiredBody(v1BodyText)
        if (bodyParsed.valid) {
          accepts = bodyParsed.accepts
        }
      }

      if (accepts) {
        const validation = validatePaymentRequirements(accepts)
        x402PaymentValid = validation.valid ? 1 : 0
        x402AssetKnown = validation.assetKnown ? 1 : 0

        if (validation.facilitatorUrls.length > 0) {
          const reachResults = await Promise.all(
            validation.facilitatorUrls.map(u => checkFacilitatorReachable(u, { signal }))
          )
          if (signal?.aborted) {
            return {
              x402PaymentValid: null,
              x402FacilitatorReachable: null,
              x402AssetKnown: null,
              l402Format: null,
              lngetCompatible: null,
              l402Compliant: null,
              mppPaymentAsset: null,
              mppPaymentNetwork: null,
            }
          }
          x402FacilitatorReachable = reachResults.some(r => r) ? 1 : 0
        } else {
          x402FacilitatorReachable = null
        }
      } else {
        x402PaymentValid = 0
      }
    }
  } else if (protocol === 'x402' && result.errorMessage?.startsWith('hosting disabled')) {
    // the 402 came from the host, not from an x402 paywall
    x402PaymentValid = 0
  }

  // Gap 1: x402 endpoints that don't return 402 should get payment_valid=0, not NULL
  if (protocol === 'x402' && x402PaymentValid === null && !result.errorMessage) {
    x402PaymentValid = 0
  }

  // Extract L402 macaroon format for metadata (no health impact)
  if (protocol === 'L402') {
    const postL402 = getPrimaryDetection(result.postFallback?.detection || [], protocol)
    const det = postL402.valid
      ? postL402
      : getPrimaryDetection(result.detection, protocol)
    if (det?.details?.format) {
      l402Format = det.details.format
    }
  }

  // Extract MPP payment asset/network for NULL backfill (never overwrites non-null values)
  let mppPaymentAsset = null
  let mppPaymentNetwork = null
  if (protocol === 'MPP' && result.httpStatus === 402 && !result.errorMessage) {
    const postMpp = getPrimaryDetection(result.postFallback?.detection || [], protocol)
    const det = postMpp.valid ? postMpp : detection
    if (det?.valid && det.details?.request) {
      const parsed = extractMppPaymentDetails(det.details)
      mppPaymentAsset = parsed.payment_asset
      mppPaymentNetwork = parsed.payment_network
    }
  }

  return {
    x402PaymentValid,
    x402FacilitatorReachable,
    x402AssetKnown,
    l402Format,
    lngetCompatible: protocol === 'L402' ? (l402Format === 'v2_tlv' ? 1 : (l402Format ? 0 : null)) : null,
    l402Compliant: protocol === 'L402' ? deriveL402Compliant(l402Format) : null,
    mppPaymentAsset,
    mppPaymentNetwork,
  }
}

/**
 * Detect new/removed protocols from probe results and record in protocol_changes table.
 * Extracted from checkService() for independent testability.
 *
 * @param {string} url - The endpoint URL
 * @param {string} serviceId - The service ID being checked
 * @param {string} protocol - The service's registered protocol
 * @param {Map<string, object>} allDetections - Map of protocol → valid detection (already deduped)
 * @param {number|null} httpStatus - HTTP status code from the probe
 */
export function detectProtocolChanges(url, serviceId, protocol, allDetections, httpStatus) {
  const existingRows = getExistingProtocols().all(url)
  const existingProtocols = new Set(existingRows.map(r => r.protocol))

  const hostname = getHostname(url)

  // Additions: detected protocols not in existing service rows
  for (const [detectedProto] of allDetections) {
    if (!existingProtocols.has(detectedProto)) {
      upsertProtocolChange().run({
        id: randomUUID(),
        url,
        hostname,
        service_id: serviceId,
        registered_protocol: protocol,
        detected_protocol: detectedProto,
        type: 'addition',
        contact_email: null,
      })
    }
  }

  // Removals: existing sibling protocols not in valid detection array
  // Only trigger on HTTP 402 responses — non-402/error indicates endpoint issues, not protocol removal
  if (httpStatus === 402) {
    for (const existingProto of existingProtocols) {
      if (existingProto === protocol) continue
      if (!allDetections.has(existingProto)) {
        upsertProtocolChange().run({
          id: randomUUID(),
          url,
          hostname,
          service_id: serviceId,
          registered_protocol: protocol,
          detected_protocol: existingProto,
          type: 'removal',
          contact_email: null,
        })
      }
    }
  }
}

export const SIBLINGS_SQL = "SELECT id, url, protocol, http_method, probe_body, latency_p50_ms, consecutive_failures, consecutive_latency_spikes, registered_at, x402_payment_valid, x402_facilitator_reachable, x402_asset_known, probe_status FROM services WHERE url = ? AND id != ? AND (status = 'active' OR status IS NULL) AND (provider_deleted = 0 OR provider_deleted IS NULL)"
const getSiblings = () => stmt('getSiblings', SIBLINGS_SQL)

const getFreshProbeConfig = () => stmt('getFreshProbeConfig',
  'SELECT http_method, probe_body, input_schema FROM services WHERE id = ?'
)

/**
 * Sweep order: self-registered, domain-verified, and tier1_curated rows first, then
 * the longest-unchecked (never-checked first). Within that order, rows are dealt round-robin by
 * host so the workers spread across hosts instead of queueing on one host's per-host delay.
 */
export function orderForSweep(rows) {
  const tier = r => ((r.source || '').includes('self-registered') || r.domain_verified === 1 || r.supply_tier === 'tier1_curated' ? 0 : 1)
  const sorted = [...rows].sort((a, b) =>
    tier(a) - tier(b) ||
    (a.last_checked === b.last_checked ? 0 : a.last_checked == null ? -1 : b.last_checked == null ? 1 : a.last_checked < b.last_checked ? -1 : 1))
  const out = []
  for (const t of [0, 1]) {
    const byHost = new Map()
    for (const r of sorted) {
      if (tier(r) !== t) continue
      const h = r.hostname || r.url
      if (!byHost.has(h)) byHost.set(h, [])
      byHost.get(h).push(r)
    }
    // Deal hosts in order of their most overdue row, one row per host per round.
    const queues = [...byHost.values()]
    for (let round = 0; queues.some(q => q.length > round); round++) {
      for (const q of queues) if (q.length > round) out.push(q[round])
    }
  }
  return out
}

/** Rows the sweep will check: listed (so not on a quarantined host) and probeable. */
export function sweepCandidates() {
  return getServices().all()
}

/** Check a single service: HTTP probe, classify result, persist. */
export async function checkService(service, { signal = null, cycleState = null } = {}) {
  const { id, url, protocol, http_method, probe_body, latency_p50_ms: historicalP50, consecutive_failures: prevFailures, consecutive_latency_spikes: prevLatencySpikes, x402_payment_valid: currentPaymentValid } = service
  const hostLastProbeMap = cycleState?.hostLastProbe ?? hostLastProbe
  const checkedSet = cycleState?.checkedThisCycle ?? checkedThisCycle

  if (signal?.aborted) return { id, healthStatus: 'aborted', httpStatus: null }

  // Skip unprobeable services — their health_status is managed via admin endpoint
  if (service.probe_status === 'unprobeable') return { id, healthStatus: 'skipped', httpStatus: null }

  // Dedup guard: skip if already checked by a sibling in this cycle
  if (checkedSet.has(id)) return { id, healthStatus: 'skipped', httpStatus: null }
  checkedSet.add(id)

  // Per-host rate limiting: wait if we probed this host recently
  await waitForHost(getHostname(url), { signal, hostLastProbeMap })
  if (signal?.aborted) return { id, healthStatus: 'aborted', httpStatus: null }

  const probeUrl = resolveProbeUrl(url, service.input_schema)
  const probeBody = resolveProbeBody(probe_body, service.input_schema)
  const result = await probeEndpoint(probeUrl, {
    protocol,
    method: http_method || 'GET',
    body: probeBody,
    timeoutMs: TIMEOUT_MS,
    followRedirects: true,
    postFallback: (!http_method || http_method === 'GET'),
    signal,
  })
  if (signal?.aborted) return { id, healthStatus: 'aborted', httpStatus: null }

  const classification = classifyHealthStatus(
    result.httpStatus, result.errorMessage, prevFailures, historicalP50, result.responseTimeMs, prevLatencySpikes
  )

  // L402/MPP validation: only degrade for invalid detection or payment hash mismatch
  // Per BLIP-0026, token format is agnostic — format-only issues are metadata, not health degradation
  if ((protocol === 'L402' || protocol === 'MPP') && result.httpStatus === 402 && classification.healthStatus === 'healthy') {
    const primaryDetection = getPrimaryDetection(result.detection, protocol)
    if (!primaryDetection.valid) {
      classification.healthStatus = 'degraded'
      classification.checkStatus = 'degraded'
    } else if (protocol === 'L402' && primaryDetection.details?.paymentHashMatch === false) {
      classification.healthStatus = 'degraded'
      classification.checkStatus = 'degraded'
      classification.degradeReason = primaryDetection.degradeReason || 'payment hash mismatch between macaroon and invoice'
    }
  }

  // POST fallback persistence — if probeEndpoint detected POST works, save it
  if (result.postFallback?.attempted) {
    const postPrimary = getPrimaryDetection(result.postFallback.detection, protocol)
    if (postPrimary.valid) {
      const postDetails = postPrimary.details
      if (protocol === 'L402' && postDetails?.paymentHashMatch === false) {
        classification.healthStatus = 'degraded'
        classification.checkStatus = 'degraded'
        classification.degradeReason = postPrimary.degradeReason || 'payment hash mismatch between macaroon and invoice'
      } else {
        classification.healthStatus = 'healthy'
        classification.checkStatus = 'healthy'
        classification.consecutiveFailures = 0
      }
      if (!signal?.aborted) {
        persistHttpMethod().run({ id, http_method: 'POST' })
      }
    }
  }

  // Build protocol-specific fields via extracted helper
  const protoFields = await buildProtocolFields(protocol, getPrimaryDetection(result.detection, protocol), result, { ...service, url: probeUrl }, { signal })
  if (signal?.aborted) return { id, healthStatus: 'aborted', httpStatus: null }

  if (protocol === 'x402' && result.httpStatus === 402 && classification.healthStatus === 'healthy' && protoFields.x402PaymentValid === 0) {
    classification.healthStatus = 'degraded'
    classification.checkStatus = 'degraded'
    classification.degradeReason = 'invalid_x402_challenge'
  }

  const writeBuffer = cycleState?.writeBuffer ?? null

  persistHealthResult(id, {
    ...classification,
    httpStatus: result.httpStatus,
    responseTimeMs: result.responseTimeMs,
    errorMessage: result.errorMessage,
    historicalP50,
    registeredAt: service.registered_at,
    ...protoFields,
    l402DegradeReason: protocol === 'L402'
      ? (classification.degradeReason?.includes('payment hash') ? classification.degradeReason : null)
      : null,
  }, { writeBuffer })

  // ─── Sibling lookup and update ──────────────────────────────────────────
  const siblings = getSiblings().all(url, id)

  for (const sibling of siblings) {
    if (signal?.aborted) return { id, healthStatus: 'aborted', httpStatus: null }

    // Skip unprobeable siblings — do not overwrite their health_status
    if (sibling.probe_status === 'unprobeable') continue

    // Mark sibling as checked synchronously (before any await) to prevent race conditions
    checkedSet.add(sibling.id)

    const siblingDetection = getPrimaryDetection(result.detection, sibling.protocol)
    // Also check POST fallback detection for siblings
    const siblingPostDetection = result.postFallback?.detection
      ? getPrimaryDetection(result.postFallback.detection, sibling.protocol)
      : { valid: false }
    const hasSiblingProtocol = siblingDetection.protocol === sibling.protocol || siblingPostDetection.protocol === sibling.protocol

    if (result.errorMessage || (result.httpStatus && result.httpStatus !== 402)) {
      // Non-402 and error responses: apply same classification uniformly to siblings
      const sibClassification = classifyHealthStatus(
        result.httpStatus, result.errorMessage,
        sibling.consecutive_failures || 0, sibling.latency_p50_ms,
        result.responseTimeMs, sibling.consecutive_latency_spikes || 0
      )
      persistHealthResult(sibling.id, {
        ...sibClassification,
        httpStatus: result.httpStatus,
        responseTimeMs: result.responseTimeMs,
        errorMessage: result.errorMessage,
        historicalP50: sibling.latency_p50_ms,
        registeredAt: sibling.registered_at,
        x402PaymentValid: sibling.protocol === 'x402' && result.errorMessage?.startsWith('hosting disabled') ? 0 : null,
        x402FacilitatorReachable: null,
        x402AssetKnown: null,
        l402Compliant: null,
        l402DegradeReason: null,
        l402Format: null,
        lngetCompatible: null,
      }, { writeBuffer })
    } else if (hasSiblingProtocol) {
      // Sibling's protocol detected — run protocol-specific validation
      const sibClassification = classifyHealthStatus(
        result.httpStatus, result.errorMessage,
        sibling.consecutive_failures || 0, sibling.latency_p50_ms,
        result.responseTimeMs, sibling.consecutive_latency_spikes || 0
      )

      // L402/MPP validation adjustments for sibling
      if ((sibling.protocol === 'L402' || sibling.protocol === 'MPP') && result.httpStatus === 402 && sibClassification.healthStatus === 'healthy') {
        const det = siblingDetection.protocol === sibling.protocol ? siblingDetection : siblingPostDetection
        if (!det.valid) {
          sibClassification.healthStatus = 'degraded'
          sibClassification.checkStatus = 'degraded'
        } else if (sibling.protocol === 'L402' && det.details?.paymentHashMatch === false) {
          sibClassification.healthStatus = 'degraded'
          sibClassification.checkStatus = 'degraded'
          sibClassification.degradeReason = det.degradeReason || 'payment hash mismatch between macaroon and invoice'
        }
      }

      const sibProtoFields = await buildProtocolFields(sibling.protocol, siblingDetection, result, sibling, { signal })
      if (signal?.aborted) return { id, healthStatus: 'aborted', httpStatus: null }
      if (sibling.protocol === 'x402' && result.httpStatus === 402 && sibClassification.healthStatus === 'healthy' && sibProtoFields.x402PaymentValid === 0) {
        sibClassification.healthStatus = 'degraded'
        sibClassification.checkStatus = 'degraded'
        sibClassification.degradeReason = 'invalid_x402_challenge'
      }
      persistHealthResult(sibling.id, {
        ...sibClassification,
        httpStatus: result.httpStatus,
        responseTimeMs: result.responseTimeMs,
        errorMessage: result.errorMessage,
        historicalP50: sibling.latency_p50_ms,
        registeredAt: sibling.registered_at,
        ...sibProtoFields,
        l402DegradeReason: sibling.protocol === 'L402'
          ? (sibClassification.degradeReason?.includes('payment hash') ? sibClassification.degradeReason : null)
          : null,
      }, { writeBuffer })
    } else {
      // Sibling's protocol NOT in detection array — mark degraded
      persistHealthResult(sibling.id, {
        healthStatus: 'degraded',
        checkStatus: 'degraded',
        httpStatus: result.httpStatus,
        responseTimeMs: result.responseTimeMs,
        errorMessage: null,
        consecutiveFailures: sibling.consecutive_failures || 0,
        consecutiveLatencySpikes: sibling.consecutive_latency_spikes || 0,
        historicalP50: sibling.latency_p50_ms,
        registeredAt: sibling.registered_at,
        x402PaymentValid: (sibling.protocol === 'x402' && (result.paymentRequired != null || result.responseBody != null)) ? 0 : null,
        x402FacilitatorReachable: null,
        x402AssetKnown: null,
        l402Compliant: null,
        l402DegradeReason: sibling.protocol === 'x402' ? null : 'protocol not detected in probe response',
        l402Format: null,
        lngetCompatible: null,
      }, { writeBuffer })
    }
  }

  if (signal?.aborted) return { id, healthStatus: 'aborted', httpStatus: null }

  // ─── Protocol change detection ───────────────────────────────────────────
  // Detect new/removed protocols after sibling loop, using already-collected detection data.
  // No additional HTTP requests — purely post-probe analysis.
  try {
    // Union result.detection and result.postFallback?.detection, dedup by protocol, valid only
    const allDetections = new Map()
    for (const d of (result.detection || [])) {
      if (d.valid && !allDetections.has(d.protocol)) allDetections.set(d.protocol, d)
    }
    for (const d of (result.postFallback?.detection || [])) {
      if (d.valid && !allDetections.has(d.protocol)) allDetections.set(d.protocol, d)
    }

    detectProtocolChanges(url, id, protocol, allDetections, result.httpStatus)
  } catch (err) {
    console.warn(`[health] Protocol change detection failed for ${url}: ${err.message}`)
  }

  return { id, healthStatus: classification.healthStatus, httpStatus: result.httpStatus }
}

function calculateUptime(serviceId) {
  const row = getUptime().get(serviceId)
  if (!row || row.total === 0) return null
  return Math.round((row.up / row.total) * 10000) / 10000
}

/**
 * Check disk usage and decide whether this health-check run may proceed.
 *
 * Above 90% the run is skipped after a bounded chunked emergency prune + incremental freelist drain.
 *
 * @returns {Promise<'continue'|'skip'>}
 */
export async function checkDiskSpace({ statfsFn = statfs, database = db, signal = null } = {}) {
  try {
    const stats = await statfsFn(dirname(DB_PATH))
    const totalBytes = stats.blocks * stats.bsize
    const freeBytes = stats.bfree * stats.bsize
    const usedPct = ((totalBytes - freeBytes) / totalBytes) * 100

    if (usedPct > 90) {
      console.warn(`[health] CRITICAL: Disk ${usedPct.toFixed(1)}% full — emergency prune (1 day retention), skipping run`)
      recordSchedulerEvent(database, { job: 'health', event: 'skipped', reason: 'disk-guard', detail: `Disk ${usedPct.toFixed(1)}% full (>90%, emergency prune)` })
      try {
        const deleteChunk = database.prepare(`
          DELETE FROM health_checks
          WHERE rowid IN (
            SELECT rowid FROM health_checks
            WHERE checked_at < datetime('now', '-1 day')
            LIMIT ?
          )
        `)
        let totalDeleted = 0
        for (let chunk = 0; chunk < EMERGENCY_PRUNE_MAX_CHUNKS; chunk++) {
          if (!database?.open || signal?.aborted) break
          const result = deleteChunk.run(EMERGENCY_PRUNE_CHUNK_SIZE)
          totalDeleted += result.changes
          if (result.changes < EMERGENCY_PRUNE_CHUNK_SIZE) break
          await new Promise(r => setImmediate(r))
        }
        console.warn(`[health] Emergency prune deleted ${totalDeleted} rows`)
        if (database?.open && !signal?.aborted) {
          await drainFreelistAsync(database, {
            pages: 1000,
            maxSteps: 10,
            shouldAbort: () => Boolean(signal?.aborted),
          })
        }
      } catch (pruneErr) {
        // On a genuinely full volume even DELETE fails — it needs rollback-journal space.
        console.error(`[health] Emergency prune failed: ${pruneErr.message}`)
      }
      return 'skip'
    }

    if (usedPct > 80) {
      console.warn(`[health] WARNING: Disk ${usedPct.toFixed(1)}% full — skipping health check run`)
      recordSchedulerEvent(database, { job: 'health', event: 'skipped', reason: 'disk-guard', detail: `Disk ${usedPct.toFixed(1)}% full (>80%)` })
      return 'skip'
    }

    return 'continue'
  } catch (err) {
    // A full volume surfaces here as SQLITE_FULL; anything else is treated as a benign
    // statfs failure and must not stop health checks from running.
    if (err.code === 'SQLITE_FULL' || /disk is full/i.test(err.message || '')) {
      console.error(`[health] Disk full while checking space: ${err.message} — skipping run`)
      recordSchedulerEvent(database, { job: 'health', event: 'skipped', reason: 'disk-full', detail: err.message })
      return 'skip'
    }
    console.warn(`[health] Could not check disk space: ${err.message} — continuing anyway`)
    return 'continue'
  }
}

const activeHealthControllers = new Set()

/**
 * Cooperatively cancel any active runHealthChecks() sweep during SIGTERM/SIGINT shutdown.
 * Shutdown cancellation resolves the sweep promptly without recording a hard-timeout abort event.
 */
export function requestHealthCheckShutdown() {
  for (const entry of activeHealthControllers) {
    entry.abortForShutdown()
  }
}

/**
 * Run health checks for all services.
 * Protected by a single-clock soft budget and hard wall-clock watchdog so a hung await
 * in any phase (disk-check, optional quarantine, sweep) never wedges the scheduler.
 * @returns {Promise<{healthy: number, degraded: number, down: number, unknown: number, error: number, skipped?: number, aborted: boolean}>} Counts by status
 */
export async function runHealthChecks({
  checkDisk = checkDiskSpace,
  evaluate = null,
  check = checkService,
  budgetMs,
  hardTimeoutMs,
  concurrency = CONCURRENCY,
} = {}) {
  const startTime = Date.now()
  const effectiveBudgetMs = resolveSweepBudgetMs({ budgetMs })
  const effectiveHardTimeoutMs = resolveHealthHardTimeoutMs({ budgetMs: effectiveBudgetMs, hardTimeoutMs })

  const controller = new AbortController()
  const { signal } = controller
  const writeBuffer = createHealthWriteBuffer({ signal })
  const cycleState = { hostLastProbe: new Map(), checkedThisCycle: new Set(), writeBuffer }

  let phase = 'disk-check'
  let total = 0
  let checked = 0
  const results = { healthy: 0, degraded: 0, down: 0, unknown: 0, error: 0, skipped: 0 }
  const inFlight = new Map()
  let abortReason = null
  let settled = false

  function snapshotInFlight(now = Date.now()) {
    return [...inFlight.values()]
      .map(({ url, startedAt }) => ({
        url: String(url ?? '').slice(0, MAX_IN_FLIGHT_URL_LEN),
        elapsed_ms: Math.max(0, now - startedAt),
      }))
      .sort((a, b) => b.elapsed_ms - a.elapsed_ms)
      .slice(0, MAX_IN_FLIGHT_ENTRIES)
  }

  let resolveAbort
  const abortPromise = new Promise((resolve) => {
    resolveAbort = resolve
  })

  const triggerAbort = (reason) => {
    if (settled) return
    settled = true
    abortReason = reason
    resolveAbort({ __aborted: true, reason })
    if (!controller.signal.aborted) {
      controller.abort(reason)
    }
  }

  const controllerEntry = {
    abortForShutdown: () => triggerAbort('shutdown'),
  }
  activeHealthControllers.add(controllerEntry)

  const watchdogTimer = setTimeout(() => {
    triggerAbort('hard-timeout')
  }, effectiveHardTimeoutMs)
  watchdogTimer.unref?.()

  const runInner = async () => {
    // Check disk space — skip run if volume is too full
    phase = 'disk-check'
    const diskCheck = await checkDisk({ signal })
    if (signal.aborted) return null
    if (diskCheck === 'skip') {
      phase = 'done'
      return { healthy: 0, degraded: 0, down: 0, unknown: 0, error: 0, aborted: false }
    }

    // Optional quarantine callback (scheduled independently via health.quarantine in scheduler.js)
    if (typeof evaluate === 'function') {
      phase = 'quarantine'
      try {
        await evaluate(db, {
          signal,
          onProbeStart: (key, url) => {
            if (!signal.aborted) {
              inFlight.set(key, { url, startedAt: Date.now() })
            }
          },
          onProbeEnd: (key) => {
            inFlight.delete(key)
          },
        })
      } catch (err) {
        if (!signal.aborted) {
          console.warn(`[quarantine] evaluation failed: ${err.message}`)
        }
      }
      if (signal.aborted) return null
    }

    phase = 'sweep'
    const services = orderForSweep(getServices().all())
    total = services.length
    console.log(`[health] Checking ${services.length} services (budget ${Math.round(effectiveBudgetMs / 60000)} min, ${concurrency} workers)...`)

    const byProtocol = {}
    const errors = []
    let next = 0

    function tally(service, outcome) {
      checked++
      const proto = service.protocol || 'unknown'
      if (!byProtocol[proto]) byProtocol[proto] = { healthy: 0, degraded: 0, down: 0, unknown: 0, error: 0 }
      if (outcome.status === 'fulfilled') {
        const status = outcome.value.healthStatus
        if (status === 'skipped') {
          results.skipped++
        } else {
          results[status] = (results[status] || 0) + 1
          byProtocol[proto][status] = (byProtocol[proto][status] || 0) + 1
        }
      } else {
        results.error++
        byProtocol[proto].error++
        if (errors.length < 10) errors.push({ url: service.url, protocol: proto, error: outcome.reason?.message || 'unknown' })
      }
      if (checked % 500 === 0) console.log(`[health] Progress: ${checked}/${services.length}`)
    }

    await Promise.all(Array.from({ length: Math.min(concurrency, services.length) }, async () => {
      while (!signal.aborted && next < services.length && Date.now() - startTime < effectiveBudgetMs) {
        const service = services[next++]
        // Re-read mutable probe config right before probing so a re-registration or PATCH
        // that landed while this sweep was in-flight is not probed with a stale snapshot.
        const fresh = getFreshProbeConfig().get(service.id)
        const target = fresh ? { ...service, ...fresh } : service
        const flightKey = `sweep:${target.id}`
        inFlight.set(flightKey, { url: target.url, startedAt: Date.now() })
        let outcome
        try {
          outcome = { status: 'fulfilled', value: await check(target, { signal, cycleState }) }
        } catch (reason) {
          outcome = { status: 'rejected', reason }
        } finally {
          inFlight.delete(flightKey)
        }
        if (signal.aborted) return
        tally(target, outcome)
      }
    }))

    if (signal.aborted) return null

    // Flush any remaining buffered health writes before logging Done and recording scheduler_events
    writeBuffer.flush()
    phase = 'done'

    const skippedBudget = services.length - next
    if (skippedBudget > 0) {
      const firstSkipped = services[next]
      console.log(`[health] Budget: checked ${checked} of ${services.length} in ${((Date.now() - startTime) / 1000).toFixed(0)}s, skipped ${skippedBudget} (budget ${Math.round(effectiveBudgetMs / 1000)}s reached); next up last_checked=${firstSkipped.last_checked ?? 'never'}`)
    }

    const durationSec = ((Date.now() - startTime) / 1000).toFixed(1)
    // File size and freelist on every run: the trend that would have warned before the disk guard tripped.
    const dbBytes = db.pragma('page_count', { simple: true }) * db.pragma('page_size', { simple: true })
    const freelist = db.pragma('freelist_count', { simple: true })
    console.log(`[health] Done in ${durationSec}s. healthy=${results.healthy} degraded=${results.degraded} down=${results.down} unknown=${results.unknown} db_bytes=${dbBytes} freelist=${freelist}`)
    recordSchedulerEvent(db, { job: 'health', event: 'completed', detail: JSON.stringify({ duration_s: Number(durationSec), checked, skipped_budget: skippedBudget, total: services.length, ...results, db_bytes: dbBytes, freelist }) })

    // Per-protocol breakdown
    for (const [proto, counts] of Object.entries(byProtocol)) {
      console.log(`[health] ${proto}: healthy=${counts.healthy} degraded=${counts.degraded} down=${counts.down}`)
    }

    // First N errors for debugging
    if (errors.length > 0) {
      console.log(`[health] Errors (${results.error} total, first ${errors.length}):`)
      for (const e of errors) {
        console.log(`[health]   ${e.protocol} ${e.url}: ${e.error}`)
      }
    }

    return { ...results, aborted: false }
  }

  // Attach rejection handler on inner sweep immediately so late rejection after abort
  // can never surface as an unhandledRejection while pre-abort errors still propagate.
  const guardedSweep = runInner().then(
    (value) => ({ __outcome: 'fulfilled', value }),
    (error) => ({ __outcome: 'rejected', error }),
  )

  try {
    const raceResult = await Promise.race([guardedSweep, abortPromise])
    settled = true

    if (raceResult.__aborted || signal.aborted) {
      const reason = raceResult.reason || abortReason || 'hard-timeout'
      const elapsed_ms = Date.now() - startTime
      const in_flight = snapshotInFlight()

      if (reason === 'shutdown') {
        console.log(`[health] Stopped for shutdown phase=${phase} elapsed_ms=${elapsed_ms} checked=${checked}/${total}`)
        return { ...results, aborted: true, reason: 'shutdown', phase, elapsed_ms, in_flight }
      }

      const inFlightSummary = in_flight.map(e => `${e.url} (${e.elapsed_ms}ms)`).join(', ') || 'none'
      console.error(`[health] ABORTED (${reason}) phase=${phase} elapsed_ms=${elapsed_ms} checked=${checked}/${total} in_flight=[${inFlightSummary}]`)
      recordSchedulerEvent(db, {
        job: 'health',
        event: 'aborted',
        reason,
        detail: JSON.stringify({ elapsed_ms, checked, total, phase, in_flight }),
      })
      return { ...results, aborted: true, reason, phase, elapsed_ms, in_flight }
    }

    if (raceResult.__outcome === 'rejected') {
      throw raceResult.error
    }

    return raceResult.value
  } finally {
    settled = true
    writeBuffer.stop()
    clearTimeout(watchdogTimer)
    activeHealthControllers.delete(controllerEntry)
  }
}
