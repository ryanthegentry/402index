/**
 * Strictly $0 unpaid Claim -> Check -> Evidence semantic contract verifier.
 *
 * Verifies an endpoint's claimed payment challenge (x402, L402, MPP, both),
 * HTTP method, pricing consistency, input_schema, and optional discovery
 * document without ever sending payment, auth, or cookie headers.
 */

import { createHash, randomUUID } from 'node:crypto'
import dns from 'node:dns'
import { isIPv4, isIPv6 } from 'node:net'
import { decode as decodeBolt11 } from 'light-bolt11-decoder'
import {
  isPrivateIp,
  isBlockedScheme,
  hostingErrorFor,
  resolveProbeUrl,
  resolveProbeBody,
} from '../health/checker.js'
import {
  parsePaymentRequired,
  parsePaymentRequiredBody,
  validatePaymentRequirements,
  isKnownUSDC,
  isLightningEntry,
  isXrplEntry,
  isCardanoEntry,
} from './x402-utils.js'
import {
  parseWwwAuthenticate,
  isValidMacaroon,
  isSpecCompliantMacaroon,
} from './l402-utils.js'
import {
  decodeMppRequest,
  extractMppPaymentDetails,
} from './detect-protocol.js'
import { sanitizeAggregatorError } from '../aggregators/watchdog.js'

const DEFAULT_TIMEOUT_MS = 8000
const DEFAULT_MAX_BODY_BYTES = 65536
const MAX_REDIRECTS_CAP = 3
const REDIRECT_STATUSES = new Set([301, 302, 307, 308])
const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE'])
const BAZAAR_HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'])
const JSON_SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])
const MPP_REQUIRED_FIELDS = ['id', 'realm', 'method', 'intent', 'request']

// Known USD-pegged stablecoins on XRPL and Cardano (decimals = 6)
const KNOWN_XRPL_USD_ASSETS = new Set([
  '524C555344000000000000000000000000000000:rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De', // RLUSD
  '5553444300000000000000000000000000000000:rGm7WCVp9gb4jZHWTEtGUr4dd74z2XuWhE', // USDC
])

const KNOWN_CARDANO_USD_ASSETS = new Set([
  'c48cbb3d5e57ed56e276bc45f99ab39abe94e6cd7ac39fb402da47ad.0014df105553444d', // USDM
  '1f3aec8bfe7ea4fe14c5f121e2a92e301afe414147860d557cac7e34.5553444378', // USDCx
])

const stmtCache = new WeakMap()

// ─── Canonical JSON & Hashing ────────────────────────────────────────────────

function normalizeForCanonical(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(normalizeForCanonical)
  const out = {}
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) {
      out[key] = normalizeForCanonical(value[key])
    }
  }
  return out
}

/**
 * Serialize a value into canonical JSON with recursively sorted object keys.
 * @param {*} value
 * @returns {string}
 */
export function canonicalJson(value) {
  return JSON.stringify(normalizeForCanonical(value))
}

function computeEvidenceHash(claims, checks) {
  return createHash('sha256')
    .update(canonicalJson({ claims, checks }))
    .digest('hex')
}

function clampScore(value) {
  const num = Number(value)
  if (!Number.isFinite(num)) return 0
  return Math.min(1, Math.max(0, Math.round(num * 10000) / 10000))
}

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val)
}

// ─── Header & URL Helpers ────────────────────────────────────────────────────

function wrapHeaders(headers) {
  if (!headers) return { get: () => null }
  if (typeof headers.get === 'function') return headers
  const lower = new Map()
  for (const [k, v] of Object.entries(headers)) {
    lower.set(String(k).toLowerCase(), v == null ? null : String(v))
  }
  return {
    get(name) {
      return lower.get(String(name).toLowerCase()) ?? null
    },
  }
}

function defaultResolveFn(hostname) {
  return dns.promises.lookup(hostname, { all: true })
}

function normalizeResolvedAddresses(raw) {
  if (typeof raw === 'string') return [raw]
  if (Array.isArray(raw)) {
    return raw.map(entry => (typeof entry === 'string' ? entry : entry?.address))
  }
  if (raw && typeof raw === 'object' && typeof raw.address === 'string') {
    return [raw.address]
  }
  return []
}

/**
 * Validate URL scheme, absence of userinfo, IP literal safety, and all DNS records.
 * @param {string} urlStr
 * @param {Function} resolveFn
 * @returns {Promise<string|null>} Block reason or null if safe
 */
async function checkTargetUrl(urlStr, resolveFn) {
  if (!urlStr || typeof urlStr !== 'string') {
    return 'blocked: missing or invalid URL'
  }
  if (isBlockedScheme(urlStr)) {
    return 'blocked: non-http(s) scheme'
  }

  let parsed
  try {
    parsed = new URL(urlStr)
  } catch {
    return 'blocked: invalid URL'
  }

  if (parsed.username || parsed.password) {
    return 'blocked: URL userinfo not allowed'
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '')
  if (!hostname) {
    return 'blocked: empty hostname'
  }

  if (isIPv4(hostname) || isIPv6(hostname)) {
    return isPrivateIp(hostname) ? 'blocked: private/internal IP' : null
  }

  try {
    const resolved = await resolveFn(hostname)
    const addresses = normalizeResolvedAddresses(resolved)
    if (addresses.length === 0) {
      return `blocked: DNS resolution returned no records for ${hostname}`
    }
    for (const address of addresses) {
      if (!address || isPrivateIp(address)) {
        return `blocked: ${hostname} resolves to private/internal IP`
      }
    }
    return null
  } catch (err) {
    return `blocked: DNS resolution failed for ${hostname}: ${err?.code || err?.message || 'unknown error'}`
  }
}

// ─── Bounded Streaming Fetch ($0 Unpaid Only) ────────────────────────────────

async function cancelBodyQuietly(res) {
  try {
    await res?.body?.cancel?.()
  } catch {
    // ignore cleanup errors
  }
}

async function readBodyBounded(res, maxBodyBytes) {
  const headers = wrapHeaders(res.headers)
  const contentLengthHeader = headers.get('content-length')
  if (contentLengthHeader != null && contentLengthHeader !== '') {
    const declaredLength = Number(contentLengthHeader)
    if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
      await cancelBodyQuietly(res)
      return { text: null, exceeded: true }
    }
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader()
    const chunks = []
    let totalBytes = 0
    let exceeded = false
    let completed = false

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) {
          completed = true
          break
        }
        const chunk = value instanceof Uint8Array
          ? value
          : Buffer.from(value)
        totalBytes += chunk.byteLength
        if (totalBytes > maxBodyBytes) {
          exceeded = true
          break
        }
        chunks.push(chunk)
      }
    } finally {
      if (!completed) {
        try { await reader.cancel() } catch {}
      } else {
        try { reader.releaseLock?.() } catch {}
      }
    }

    if (exceeded) {
      return { text: null, exceeded: true }
    }
    return { text: Buffer.concat(chunks).toString('utf8'), exceeded: false }
  }

  // Bounded fallback ONLY for minimal test response stubs without res.body.getReader
  if (typeof res.text === 'function') {
    const txt = await res.text()
    if (Buffer.byteLength(txt, 'utf8') > maxBodyBytes) {
      return { text: null, exceeded: true }
    }
    return { text: txt, exceeded: false }
  }

  return { text: null, exceeded: false }
}

/**
 * Execute an unpaid, SSRF-hardened, streaming-capped HTTP request with manual redirect checks.
 * Never attaches Authorization, PAYMENT-SIGNATURE, X-PAYMENT, Payment, or Cookie headers.
 */
async function fetchUnpaid(startUrl, {
  method = 'GET',
  body = undefined,
  fetchFn = globalThis.fetch,
  resolveFn = defaultResolveFn,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
  maxRedirects = MAX_REDIRECTS_CAP,
  readBodyStatuses = [402],
  checkHostingError = true,
} = {}) {
  const effectiveMaxRedirects = Math.min(Math.max(0, maxRedirects), MAX_REDIRECTS_CAP)
  let currentUrl = startUrl
  let redirectCount = 0

  for (let hop = 0; hop <= effectiveMaxRedirects; hop++) {
    const blockReason = await checkTargetUrl(currentUrl, resolveFn)
    if (blockReason) {
      return {
        httpStatus: null,
        headers: wrapHeaders(null),
        wwwAuthenticate: null,
        paymentRequired: null,
        responseBody: null,
        finalUrl: currentUrl,
        redirectCount,
        idempotencyKeySent: false,
        ssrfBlocked: true,
        ssrfHop: hop > 0,
        errorCode: hop > 0 ? 'ssrf_redirect_blocked' : 'ssrf_blocked',
        errorMessage: blockReason,
      }
    }

    const requestHeaders = {}
    let idempotencyKeySent = false
    const init = {
      method,
      headers: requestHeaders,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    }

    if (method === 'POST' || method === 'PUT') {
      requestHeaders['Content-Type'] = 'application/json'
      init.body = body ?? '{}'
    }
    if (method === 'POST') {
      requestHeaders['Idempotency-Key'] = `402index-claim-check-${randomUUID()}`
      idempotencyKeySent = true
    }

    let res
    try {
      res = await fetchFn(currentUrl, init)
    } catch (err) {
      const isTimeout = err?.name === 'TimeoutError' || err?.code === 'ABORT_ERR'
      return {
        httpStatus: null,
        headers: wrapHeaders(null),
        wwwAuthenticate: null,
        paymentRequired: null,
        responseBody: null,
        finalUrl: currentUrl,
        redirectCount,
        idempotencyKeySent,
        ssrfBlocked: false,
        errorCode: isTimeout ? 'timeout' : 'network_error',
        errorMessage: isTimeout ? 'timeout' : (err?.message || 'network error'),
      }
    }

    const headers = wrapHeaders(res.headers)
    const status = res.status

    if (REDIRECT_STATUSES.has(status)) {
      await cancelBodyQuietly(res)
      const location = headers.get('location')
      if (!location) {
        return {
          httpStatus: null,
          headers,
          wwwAuthenticate: null,
          paymentRequired: null,
          responseBody: null,
          finalUrl: currentUrl,
          redirectCount,
          idempotencyKeySent,
          ssrfBlocked: false,
          errorCode: 'invalid_redirect',
          errorMessage: `Redirect ${status} missing Location header`,
        }
      }
      if (hop === effectiveMaxRedirects) {
        return {
          httpStatus: null,
          headers,
          wwwAuthenticate: null,
          paymentRequired: null,
          responseBody: null,
          finalUrl: currentUrl,
          redirectCount,
          idempotencyKeySent,
          ssrfBlocked: false,
          errorCode: 'too_many_redirects',
          errorMessage: `Too many redirects (>${effectiveMaxRedirects})`,
        }
      }
      try {
        currentUrl = new URL(location, currentUrl).href
      } catch {
        return {
          httpStatus: null,
          headers,
          wwwAuthenticate: null,
          paymentRequired: null,
          responseBody: null,
          finalUrl: currentUrl,
          redirectCount,
          idempotencyKeySent,
          ssrfBlocked: false,
          errorCode: 'invalid_redirect',
          errorMessage: 'Invalid redirect Location header',
        }
      }
      redirectCount++
      continue
    }

    if (checkHostingError) {
      const hostErr = hostingErrorFor({ status, headers })
      if (hostErr) {
        await cancelBodyQuietly(res)
        return {
          httpStatus: null,
          headers,
          wwwAuthenticate: null,
          paymentRequired: null,
          responseBody: null,
          finalUrl: currentUrl,
          redirectCount,
          idempotencyKeySent,
          ssrfBlocked: false,
          errorCode: 'hosting_disabled',
          errorMessage: hostErr,
        }
      }
    }

    let responseBody = null
    if (readBodyStatuses.includes(status)) {
      const bodyResult = await readBodyBounded(res, maxBodyBytes)
      if (bodyResult.exceeded) {
        return {
          httpStatus: null,
          headers,
          wwwAuthenticate: null,
          paymentRequired: null,
          responseBody: null,
          finalUrl: currentUrl,
          redirectCount,
          idempotencyKeySent,
          ssrfBlocked: false,
          errorCode: 'body_too_large',
          errorMessage: `response body exceeds maxBodyBytes (${maxBodyBytes})`,
        }
      }
      responseBody = bodyResult.text
    } else {
      await cancelBodyQuietly(res)
    }

    return {
      httpStatus: status,
      headers,
      wwwAuthenticate: headers.get('www-authenticate'),
      paymentRequired: headers.get('payment-required'),
      responseBody,
      finalUrl: currentUrl,
      redirectCount,
      idempotencyKeySent,
      ssrfBlocked: false,
      errorCode: null,
      errorMessage: null,
    }
  }

  return {
    httpStatus: null,
    headers: wrapHeaders(null),
    wwwAuthenticate: null,
    paymentRequired: null,
    responseBody: null,
    finalUrl: currentUrl,
    redirectCount,
    idempotencyKeySent: false,
    ssrfBlocked: false,
    errorCode: 'too_many_redirects',
    errorMessage: 'Redirect limit exceeded',
  }
}

// ─── Multi-Scheme WWW-Authenticate Parsing ───────────────────────────────────

/**
 * Split a comma-joined WWW-Authenticate header into individual scheme challenge
 * segments without splitting on commas inside quoted values or between parameters
 * of the same challenge.
 */
function splitWwwAuthenticateChallenges(header) {
  if (!header || typeof header !== 'string') return []
  const segments = []
  let start = 0
  let inQuotes = false
  let escaped = false

  for (let i = 0; i < header.length; i++) {
    const ch = header[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\' && inQuotes) {
      escaped = true
      continue
    }
    if (ch === '"') {
      inQuotes = !inQuotes
      continue
    }
    if (!inQuotes && ch === ',') {
      const rest = header.slice(i + 1)
      // A new challenge starts with `<Scheme> <param>=` (whitespace between scheme and param)
      const match = rest.match(/^\s*([A-Za-z][A-Za-z0-9_-]*\s+[A-Za-z][A-Za-z0-9_-]*\s*=)/)
      if (match) {
        segments.push(header.slice(start, i).trim())
        start = i + 1 + rest.indexOf(match[1])
      }
    }
  }

  segments.push(header.slice(start).trim())
  return segments.filter(Boolean)
}

function parseMppSegment(segment) {
  if (!segment || !/^Payment\s+/i.test(segment)) return null

  const extract = (key) => {
    const quoted = segment.match(new RegExp(`\\b${key}="((?:[^"\\\\]|\\\\.)*)"`, 'i'))
    if (quoted) return quoted[1].replace(/\\(.)/g, '$1')
    const unquoted = segment.match(new RegExp(`\\b${key}=([^",\\s]+)`, 'i'))
    return unquoted ? unquoted[1] : null
  }

  return {
    id: extract('id'),
    realm: extract('realm'),
    method: extract('method'),
    intent: extract('intent'),
    request: extract('request'),
    expires: extract('expires'),
    description: extract('description'),
  }
}

function extractMppChallengeFromHeader(wwwAuth) {
  const segments = splitWwwAuthenticateChallenges(wwwAuth)
  const parsed = segments.map(parseMppSegment).filter(Boolean)
  if (parsed.length === 0) return null
  if (parsed.length === 1) return parsed[0]

  const isComplete = (c) => MPP_REQUIRED_FIELDS.every(f => typeof c[f] === 'string' && c[f].trim() !== '')
  const chargeComplete = parsed.find(c => isComplete(c) && c.intent?.toLowerCase() === 'charge')
  if (chargeComplete) return chargeComplete
  return parsed.find(isComplete) || parsed[0]
}

function extractL402ChallengeFromHeader(wwwAuth) {
  const segments = splitWwwAuthenticateChallenges(wwwAuth)
  for (const seg of segments) {
    if (/^(?:L402|LSAT)\b/i.test(seg)) {
      const parsed = parseWwwAuthenticate(seg)
      if (parsed.scheme) return parsed
    }
  }
  return null
}

// ─── Protocol Semantic Validators ────────────────────────────────────────────

function safeDecodeBolt11(invoice) {
  if (!invoice || typeof invoice !== 'string') return null
  try {
    const decoded = decodeBolt11(invoice)
    if (!decoded || !Array.isArray(decoded.sections) || decoded.sections.length === 0) {
      return null
    }
    return decoded
  } catch {
    return null
  }
}

function extractStrictAtomicAmount(entry) {
  const raw = (entry?.amount != null && entry.amount !== '')
    ? entry.amount
    : entry?.maxAmountRequired
  if (raw == null || raw === '') return null

  let str
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw <= 0) return null
    str = String(raw)
  } else if (typeof raw === 'string') {
    str = raw.trim()
  } else {
    return null
  }

  return /^[1-9]\d*$/.test(str) ? str : null
}

function getKnownX402UsdDecimals(entry) {
  if (!entry || typeof entry.asset !== 'string') return null

  if (isKnownUSDC(entry.asset, entry.network).known) {
    return 6
  }

  if (isXrplEntry(entry)) {
    const key = `${entry.asset.toUpperCase()}:${entry.extra?.issuer || ''}`
    if (KNOWN_XRPL_USD_ASSETS.has(key)) {
      return Number.isInteger(entry.extra?.decimals) && entry.extra.decimals >= 0
        ? entry.extra.decimals
        : 6
    }
    return null
  }

  if (isCardanoEntry(entry)) {
    if (KNOWN_CARDANO_USD_ASSETS.has(entry.asset.toLowerCase())) {
      return Number.isInteger(entry.extra?.decimals) && entry.extra.decimals >= 0
        ? entry.extra.decimals
        : 6
    }
    return null
  }

  return null
}

function checkX402Challenge(probeResult) {
  if (probeResult.httpStatus !== 402) {
    return {
      check: { name: 'challenge_x402', status: 'fail', reason: 'non_402_status' },
      validEntries: [],
    }
  }

  let parsed = parsePaymentRequired(probeResult.paymentRequired)
  let source = 'header'
  let version = 2

  if (!parsed.valid && probeResult.responseBody) {
    parsed = parsePaymentRequiredBody(probeResult.responseBody)
    source = 'body'
    version = 1
  }

  if (!parsed.valid || !Array.isArray(parsed.accepts) || parsed.accepts.length === 0) {
    return {
      check: { name: 'challenge_x402', status: 'fail', reason: 'missing_or_invalid_x402_payload' },
      validEntries: [],
    }
  }

  const structural = validatePaymentRequirements(parsed.accepts)
  const validEntries = []
  let firstFailReason = 'invalid_payment_requirements'

  for (let i = 0; i < parsed.accepts.length; i++) {
    const entry = parsed.accepts[i]
    const s = structural.entries[i]

    if (!entry || typeof entry !== 'object') {
      continue
    }

    const hasNetwork = typeof entry.network === 'string' && entry.network.trim() !== ''
    const hasAsset = typeof entry.asset === 'string' && entry.asset.trim() !== ''

    if (!hasNetwork) {
      firstFailReason = 'missing_network'
      continue
    }
    if (!hasAsset || !s?.assetValid) {
      firstFailReason = 'invalid_asset'
      continue
    }
    if (!s?.hasPayTo || !s?.payToValid) {
      firstFailReason = 'invalid_pay_to'
      continue
    }
    if (!s?.valid) {
      firstFailReason = 'invalid_payment_requirements'
      continue
    }

    if (isLightningEntry(entry)) {
      const decoded = safeDecodeBolt11(entry.extra?.invoice)
      if (!decoded) {
        firstFailReason = 'invalid_bolt11'
        continue
      }
      validEntries.push({ entry, atomicAmount: null, decimals: null, lightning: true })
    } else {
      const atomicAmount = extractStrictAtomicAmount(entry)
      if (!atomicAmount) {
        firstFailReason = 'invalid_amount'
        continue
      }
      validEntries.push({
        entry,
        atomicAmount,
        decimals: getKnownX402UsdDecimals(entry),
        lightning: false,
      })
    }
  }

  if (validEntries.length === 0) {
    return {
      check: { name: 'challenge_x402', status: 'fail', reason: firstFailReason },
      validEntries: [],
    }
  }

  return {
    check: {
      name: 'challenge_x402',
      status: 'pass',
      source,
      version,
      valid_entries: validEntries.length,
    },
    validEntries,
  }
}

function isStrictPositiveNumeric(val) {
  if (typeof val === 'number') {
    return Number.isFinite(val) && val > 0
  }
  if (typeof val === 'string') {
    const trimmed = val.trim()
    if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) return false
    const num = Number(trimmed)
    return Number.isFinite(num) && num > 0
  }
  return false
}

function checkMppChallenge(probeResult) {
  if (probeResult.httpStatus !== 402) {
    return {
      check: { name: 'challenge_mpp', status: 'fail', reason: 'non_402_status' },
      mpp: null,
      reqData: null,
    }
  }

  const mpp = extractMppChallengeFromHeader(probeResult.wwwAuthenticate)
  if (!mpp) {
    return {
      check: { name: 'challenge_mpp', status: 'fail', reason: 'missing_mpp_challenge' },
      mpp: null,
      reqData: null,
    }
  }

  for (const field of MPP_REQUIRED_FIELDS) {
    if (typeof mpp[field] !== 'string' || mpp[field].trim() === '') {
      return {
        check: { name: 'challenge_mpp', status: 'fail', reason: 'missing_mpp_fields' },
        mpp: null,
        reqData: null,
      }
    }
  }

  if (!/^[A-Za-z0-9_-]+=*$/.test(mpp.request.trim())) {
    return {
      check: { name: 'challenge_mpp', status: 'fail', reason: 'invalid_mpp_request' },
      mpp: null,
      reqData: null,
    }
  }

  const reqData = decodeMppRequest(mpp.request.trim())
  if (!isPlainObject(reqData)) {
    return {
      check: { name: 'challenge_mpp', status: 'fail', reason: 'invalid_mpp_request' },
      mpp: null,
      reqData: null,
    }
  }

  if (typeof reqData.currency !== 'string' || reqData.currency.trim() === '') {
    return {
      check: { name: 'challenge_mpp', status: 'fail', reason: 'missing_mpp_currency' },
      mpp: null,
      reqData: null,
    }
  }

  const isDynamic = reqData.dynamic === true
  if (!isDynamic && !isStrictPositiveNumeric(reqData.amount)) {
    return {
      check: { name: 'challenge_mpp', status: 'fail', reason: 'invalid_mpp_amount' },
      mpp: null,
      reqData: null,
    }
  }

  return {
    check: {
      name: 'challenge_mpp',
      status: 'pass',
      method: mpp.method.trim().toLowerCase(),
      intent: mpp.intent.trim().toLowerCase(),
      dynamic: isDynamic,
    },
    mpp,
    reqData,
  }
}

function checkL402Challenge(probeResult) {
  if (probeResult.httpStatus !== 402) {
    return {
      check: { name: 'challenge_l402', status: 'fail', reason: 'non_402_status' },
      decodedInvoice: null,
    }
  }

  const parsed = extractL402ChallengeFromHeader(probeResult.wwwAuthenticate)
  if (!parsed) {
    return {
      check: { name: 'challenge_l402', status: 'fail', reason: 'missing_l402_challenge' },
      decodedInvoice: null,
    }
  }

  if (!isValidMacaroon(parsed.macaroon)) {
    return {
      check: { name: 'challenge_l402', status: 'fail', reason: 'invalid_macaroon' },
      decodedInvoice: null,
    }
  }

  const decodedInvoice = safeDecodeBolt11(parsed.invoice)
  if (!decodedInvoice) {
    return {
      check: { name: 'challenge_l402', status: 'fail', reason: 'invalid_bolt11' },
      decodedInvoice: null,
    }
  }

  const compliance = isSpecCompliantMacaroon(parsed.macaroon)
  if (compliance.compliant) {
    const hashSection = decodedInvoice.sections.find(s => s.name === 'payment_hash')
    if (!hashSection?.value || !compliance.paymentHash) {
      return {
        check: { name: 'challenge_l402', status: 'fail', reason: 'payment_hash_mismatch' },
        decodedInvoice: null,
      }
    }
    const invoiceHash = Buffer.from(hashSection.value, 'hex')
    if (!compliance.paymentHash.equals(invoiceHash)) {
      return {
        check: { name: 'challenge_l402', status: 'fail', reason: 'payment_hash_mismatch' },
        decodedInvoice: null,
      }
    }
  }

  return {
    check: {
      name: 'challenge_l402',
      status: 'pass',
      scheme: parsed.scheme,
      spec_compliant: Boolean(compliance.compliant),
      format: compliance.format || null,
    },
    decodedInvoice,
  }
}

// ─── Price, Method, Schema, Idempotency & Discovery Checks ───────────────────

function statusFailureReason(httpStatus) {
  if (httpStatus === 405) return 'http_405'
  if (httpStatus >= 500 && httpStatus <= 599) return 'http_5xx'
  if (httpStatus >= 200 && httpStatus <= 299) return 'http_200_unpaywalled'
  return 'http_other'
}

function checkMethod(declaredMethod, httpStatus) {
  if (!ALLOWED_METHODS.has(declaredMethod)) {
    return {
      name: 'method_check',
      status: 'fail',
      reason: 'unsupported_method',
      declared_method: declaredMethod,
    }
  }
  if (httpStatus === 402) {
    return {
      name: 'method_check',
      status: 'pass',
      declared_method: declaredMethod,
      http_status: 402,
    }
  }
  return {
    name: 'method_check',
    status: 'fail',
    reason: statusFailureReason(httpStatus),
    declared_method: declaredMethod,
    http_status: httpStatus,
  }
}

function checkPriceConsistency(service, protocols, context) {
  const claimedUsd = Number(service?.price_usd)
  const hasClaimedUsd = Number.isFinite(claimedUsd) && claimedUsd > 0
  const claimedSats = Number(service?.price_sats)
  const hasClaimedSats = Number.isFinite(claimedSats) && claimedSats > 0

  const evaluations = []

  if (protocols.includes('x402') && hasClaimedUsd && context.x402ValidEntries.length > 0) {
    const usdEntries = context.x402ValidEntries.filter(e => e.decimals != null && e.atomicAmount != null)
    if (usdEntries.length > 0) {
      const tolerance = Math.max(1e-6, claimedUsd * 0.01)
      const matched = usdEntries.some(e => {
        const observed = Number(e.atomicAmount) / (10 ** e.decimals)
        return Number.isFinite(observed) && Math.abs(observed - claimedUsd) <= tolerance
      })
      evaluations.push({ protocol: 'x402', unit: 'usd', matched })
    }
  }

  if (protocols.includes('MPP') && hasClaimedUsd && context.mpp && context.mppReqData && !context.mppReqData.dynamic) {
    const details = extractMppPaymentDetails(context.mpp)
    if (details.price_usd != null && Number.isFinite(details.price_usd)) {
      const tolerance = Math.max(1e-6, claimedUsd * 0.01)
      const matched = Math.abs(details.price_usd - claimedUsd) <= tolerance
      evaluations.push({ protocol: 'MPP', unit: 'usd', matched })
    }
  }

  if (protocols.includes('L402') && hasClaimedSats && context.l402DecodedInvoice) {
    const amountSection = context.l402DecodedInvoice.sections.find(s => s.name === 'amount')
    if (amountSection?.value != null) {
      const msat = Number(amountSection.value)
      if (Number.isFinite(msat) && msat > 0) {
        const observedSats = msat / 1000
        const tolerance = Math.max(1, claimedSats * 0.05)
        const matched = Math.abs(observedSats - claimedSats) <= tolerance
        evaluations.push({ protocol: 'L402', unit: 'sats', matched })
      }
    }
  }

  if (evaluations.length === 0) {
    return { name: 'price_consistency', status: 'not_applicable' }
  }

  const allMatched = evaluations.every(e => e.matched)
  if (allMatched) {
    return { name: 'price_consistency', status: 'pass' }
  }
  return { name: 'price_consistency', status: 'fail', reason: 'price_mismatch' }
}

function checkMppIdempotencyKey(protocols, declaredMethod, probeResult) {
  if (!protocols.includes('MPP') || declaredMethod !== 'POST') {
    return { name: 'mpp_idempotency_key', status: 'not_applicable' }
  }
  if (probeResult.idempotencyKeySent !== true) {
    return { name: 'mpp_idempotency_key', status: 'fail', reason: 'missing_idempotency_key' }
  }
  if (probeResult.httpStatus === 402) {
    return { name: 'mpp_idempotency_key', status: 'pass' }
  }
  return {
    name: 'mpp_idempotency_key',
    status: 'fail',
    reason: statusFailureReason(probeResult.httpStatus),
  }
}

function checkInputSchema(rawSchema) {
  if (rawSchema == null) {
    return { name: 'input_schema_check', status: 'not_applicable' }
  }
  if (typeof rawSchema === 'string' && rawSchema.trim() === '') {
    return { name: 'input_schema_check', status: 'not_applicable' }
  }

  let parsed = rawSchema
  if (typeof rawSchema === 'string') {
    try {
      parsed = JSON.parse(rawSchema)
    } catch {
      return { name: 'input_schema_check', status: 'fail', reason: 'invalid_json' }
    }
  }

  if (!isPlainObject(parsed)) {
    return { name: 'input_schema_check', status: 'fail', reason: 'not_an_object' }
  }

  const isBazaar = parsed.type === 'http' ||
    parsed.bodyType !== undefined ||
    parsed.queryParams !== undefined ||
    parsed.pathParams !== undefined ||
    parsed.headerParams !== undefined

  if (isBazaar) {
    if (parsed.method !== undefined) {
      if (typeof parsed.method !== 'string' || !BAZAAR_HTTP_METHODS.has(parsed.method.trim().toUpperCase())) {
        return { name: 'input_schema_check', status: 'fail', format: 'bazaar_http', reason: 'invalid_method' }
      }
    }
    if (parsed.bodyType !== undefined) {
      if (typeof parsed.bodyType !== 'string' || parsed.bodyType.trim() === '') {
        return { name: 'input_schema_check', status: 'fail', format: 'bazaar_http', reason: 'invalid_body_type' }
      }
    }
    for (const key of ['queryParams', 'pathParams', 'headerParams']) {
      if (parsed[key] !== undefined && !isPlainObject(parsed[key])) {
        return { name: 'input_schema_check', status: 'fail', format: 'bazaar_http', reason: `invalid_${key}` }
      }
    }
    return { name: 'input_schema_check', status: 'pass', format: 'bazaar_http' }
  }

  // Standard JSON Schema object
  if (parsed.type !== undefined) {
    if (typeof parsed.type === 'string') {
      if (!JSON_SCHEMA_TYPES.has(parsed.type)) {
        return { name: 'input_schema_check', status: 'fail', format: 'json_schema', reason: 'invalid_type' }
      }
    } else if (Array.isArray(parsed.type)) {
      if (parsed.type.length === 0 || !parsed.type.every(t => typeof t === 'string' && JSON_SCHEMA_TYPES.has(t))) {
        return { name: 'input_schema_check', status: 'fail', format: 'json_schema', reason: 'invalid_type' }
      }
    } else {
      return { name: 'input_schema_check', status: 'fail', format: 'json_schema', reason: 'invalid_type' }
    }
  }

  if (parsed.properties !== undefined) {
    if (!isPlainObject(parsed.properties) || !Object.values(parsed.properties).every(isPlainObject)) {
      return { name: 'input_schema_check', status: 'fail', format: 'json_schema', reason: 'invalid_properties' }
    }
  }

  if (parsed.required !== undefined) {
    if (!Array.isArray(parsed.required) || !parsed.required.every(r => typeof r === 'string' && r.trim() !== '')) {
      return { name: 'input_schema_check', status: 'fail', format: 'json_schema', reason: 'invalid_required' }
    }
  }

  return { name: 'input_schema_check', status: 'pass', format: 'json_schema' }
}

function normalizePathname(p) {
  if (!p || typeof p !== 'string') return '/'
  const trimmed = p.replace(/\/+$/, '')
  return trimmed === '' ? '/' : trimmed
}

function pathMatchesOpenApi(servicePathname, openApiPaths) {
  const normService = normalizePathname(servicePathname)
  for (const key of Object.keys(openApiPaths)) {
    const normKey = normalizePathname(key)
    if (normKey === normService) return true
    // Match OpenAPI template paths like /items/{id}
    if (normKey.includes('{')) {
      const escaped = normKey
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        .replace(/\\\{[^}]+\\\}/g, '[^/]+')
      if (new RegExp(`^${escaped}$`).test(normService)) return true
    }
  }
  return false
}

function pathMatchesWellKnown(targetUrl, servicePathname, collection) {
  const normService = normalizePathname(servicePathname)
  const items = Array.isArray(collection) ? collection : Object.values(collection)
  for (const item of items) {
    const candidate = typeof item === 'string'
      ? item
      : (item?.url || item?.resource || item?.path || null)
    if (typeof candidate !== 'string') continue
    if (candidate === targetUrl) return true
    try {
      const u = new URL(candidate, targetUrl)
      if (normalizePathname(u.pathname) === normService) return true
    } catch {
      if (normalizePathname(candidate) === normService) return true
    }
  }
  return false
}

async function checkDiscoveryDoc(service, targetUrl, {
  checkDiscovery,
  discoveryUrl,
  fetchFn,
  resolveFn,
  timeoutMs,
  maxBodyBytes,
  maxRedirects,
}) {
  if (!checkDiscovery && !discoveryUrl) {
    return { name: 'discovery_check', status: 'not_applicable' }
  }

  let docUrl = discoveryUrl || service?.agent_spec_url || null
  let servicePathname = '/'
  try {
    const parsedTarget = new URL(targetUrl)
    servicePathname = parsedTarget.pathname
    if (!docUrl) {
      docUrl = `${parsedTarget.origin}/.well-known/x402`
    }
  } catch {
    if (!docUrl) {
      return { name: 'discovery_check', status: 'fail', reason: 'invalid_discovery_url' }
    }
  }

  const res = await fetchUnpaid(docUrl, {
    method: 'GET',
    fetchFn,
    resolveFn,
    timeoutMs,
    maxBodyBytes,
    maxRedirects,
    readBodyStatuses: [200],
    checkHostingError: false,
  })

  if (res.errorCode) {
    return { name: 'discovery_check', status: 'fail', reason: res.errorCode }
  }
  if (res.httpStatus !== 200) {
    return {
      name: 'discovery_check',
      status: 'fail',
      reason: 'non_200_status',
      http_status: res.httpStatus,
    }
  }

  let doc
  try {
    doc = JSON.parse(res.responseBody || '')
  } catch {
    return { name: 'discovery_check', status: 'fail', reason: 'invalid_json', http_status: 200 }
  }

  if (!isPlainObject(doc)) {
    return { name: 'discovery_check', status: 'fail', reason: 'invalid_json', http_status: 200 }
  }

  const isOpenApi = (
    (typeof doc.openapi === 'string' && doc.openapi.trim() !== '') ||
    (typeof doc.swagger === 'string' && doc.swagger.trim() !== '')
  ) && isPlainObject(doc.paths)

  if (isOpenApi) {
    return {
      name: 'discovery_check',
      status: 'pass',
      kind: 'openapi',
      http_status: 200,
      path_matched: pathMatchesOpenApi(servicePathname, doc.paths),
    }
  }

  const wellKnownCollection = doc.resources ?? doc.endpoints ?? doc.services
  if (Array.isArray(wellKnownCollection) || isPlainObject(wellKnownCollection)) {
    return {
      name: 'discovery_check',
      status: 'pass',
      kind: 'well_known_x402',
      http_status: 200,
      path_matched: pathMatchesWellKnown(targetUrl, servicePathname, wellKnownCollection),
    }
  }

  return {
    name: 'discovery_check',
    status: 'fail',
    reason: 'unrecognized_discovery_format',
    http_status: 200,
  }
}

// ─── Claims Normalization & Main Entry Point ─────────────────────────────────

function expandProtocols(rawProtocol) {
  if (!rawProtocol || typeof rawProtocol !== 'string') return []
  const norm = rawProtocol.trim().toLowerCase()
  if (norm === 'both') return ['L402', 'x402']
  if (norm === 'l402') return ['L402']
  if (norm === 'x402') return ['x402']
  if (norm === 'mpp') return ['MPP']
  return []
}

function buildClaims(service) {
  const protocol = typeof service?.protocol === 'string' && service.protocol.trim() !== ''
    ? service.protocol.trim()
    : null
  const protocols = expandProtocols(protocol)
  const httpMethod = typeof service?.http_method === 'string' && service.http_method.trim() !== ''
    ? service.http_method.trim().toUpperCase()
    : 'GET'
  const priceUsd = Number.isFinite(Number(service?.price_usd)) && Number(service?.price_usd) > 0
    ? Number(service.price_usd)
    : null
  const priceSats = Number.isFinite(Number(service?.price_sats)) && Number(service?.price_sats) > 0
    ? Number(service.price_sats)
    : null
  const hasInputSchema = service?.input_schema != null &&
    !(typeof service.input_schema === 'string' && service.input_schema.trim() === '')

  return {
    protocol,
    protocols,
    http_method: httpMethod,
    price_usd: priceUsd,
    price_sats: priceSats,
    payment_asset: typeof service?.payment_asset === 'string' && service.payment_asset.trim() !== ''
      ? service.payment_asset.trim()
      : null,
    payment_network: typeof service?.payment_network === 'string' && service.payment_network.trim() !== ''
      ? service.payment_network.trim()
      : null,
    has_input_schema: hasInputSchema,
    probe_status: service?.probe_status || 'probeable',
  }
}

function buildResult(service, claims, checks, { forceZeroScore = false, error = null } = {}) {
  let passScore = 0
  if (!forceZeroScore) {
    const applicable = checks.filter(c => c.status === 'pass' || c.status === 'fail')
    if (applicable.length > 0) {
      const passed = applicable.filter(c => c.status === 'pass').length
      passScore = clampScore(passed / applicable.length)
    }
  }

  return {
    service_id: service?.id ?? null,
    checked_at: new Date().toISOString(),
    claims,
    checks,
    pass_score: passScore,
    evidence_hash: computeEvidenceHash(claims, checks),
    error: error != null ? sanitizeAggregatorError(error) : null,
  }
}

/**
 * Run strictly $0 unpaid Claim -> Check -> Evidence semantic verification for a service.
 * Always resolves (never rejects) with a persistable evidence object.
 *
 * @param {object} service
 * @param {object} [options]
 * @returns {Promise<{ service_id: string|null, checked_at: string, claims: object, checks: Array, pass_score: number, evidence_hash: string, error: string|null }>}
 */
export async function verifyServiceClaims(service, options = {}) {
  const claims = buildClaims(service)

  try {
    const {
      probeFn = null,
      fetchFn = globalThis.fetch,
      resolveFn = defaultResolveFn,
      timeoutMs = DEFAULT_TIMEOUT_MS,
      maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
      maxRedirects = MAX_REDIRECTS_CAP,
      checkDiscovery = false,
      discoveryUrl = null,
    } = options || {}

    const effectiveTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Number(timeoutMs)
      : DEFAULT_TIMEOUT_MS
    const effectiveMaxBodyBytes = Number.isFinite(Number(maxBodyBytes)) && Number(maxBodyBytes) > 0
      ? Math.trunc(Number(maxBodyBytes))
      : DEFAULT_MAX_BODY_BYTES
    const effectiveMaxRedirects = Math.min(
      Math.max(0, Number.isFinite(Number(maxRedirects)) ? Math.trunc(Number(maxRedirects)) : MAX_REDIRECTS_CAP),
      MAX_REDIRECTS_CAP,
    )

    // Short-circuit: unprobeable services make zero network calls
    if (service?.probe_status === 'unprobeable') {
      return buildResult(
        service,
        claims,
        [{ name: 'probeable', status: 'fail', reason: 'unprobeable' }],
        { forceZeroScore: true, error: 'service marked unprobeable' },
      )
    }

    const declaredMethod = claims.http_method
    if (!ALLOWED_METHODS.has(declaredMethod)) {
      return buildResult(
        service,
        claims,
        [checkMethod(declaredMethod, null)],
        { forceZeroScore: true, error: `unsupported http_method: ${declaredMethod}` },
      )
    }

    const targetUrl = resolveProbeUrl(service?.url, service?.input_schema)

    // Mandatory SSRF check on primary URL (even when probeFn is injected)
    const primarySsrfBlock = await checkTargetUrl(targetUrl, resolveFn)
    if (primarySsrfBlock) {
      return buildResult(
        service,
        claims,
        [{ name: 'ssrf_guard', status: 'fail', reason: 'ssrf_blocked' }],
        { forceZeroScore: true, error: primarySsrfBlock },
      )
    }

    const requestBody = (declaredMethod === 'POST' || declaredMethod === 'PUT')
      ? resolveProbeBody(service?.probe_body, service?.input_schema)
      : undefined

    let probeResult
    if (typeof probeFn === 'function') {
      const probeHeaders = {}
      if (declaredMethod === 'POST' || declaredMethod === 'PUT') {
        probeHeaders['Content-Type'] = 'application/json'
      }
      if (declaredMethod === 'POST') {
        probeHeaders['Idempotency-Key'] = `402index-claim-check-${randomUUID()}`
      }
      try {
        const rawProbe = await probeFn(targetUrl, {
          method: declaredMethod,
          body: requestBody,
          headers: probeHeaders,
          timeoutMs: effectiveTimeoutMs,
          maxBodyBytes: effectiveMaxBodyBytes,
          maxRedirects: effectiveMaxRedirects,
          service,
        })
        const wrappedHeaders = wrapHeaders(rawProbe?.headers)
        const hostErr = hostingErrorFor({ status: rawProbe?.httpStatus, headers: wrappedHeaders })
        if (hostErr) {
          probeResult = {
            httpStatus: null,
            errorCode: 'hosting_disabled',
            errorMessage: hostErr,
            ssrfBlocked: false,
          }
        } else if (rawProbe?.errorMessage) {
          probeResult = {
            httpStatus: null,
            errorCode: rawProbe.errorMessage === 'timeout' ? 'timeout' : 'network_error',
            errorMessage: rawProbe.errorMessage,
            ssrfBlocked: false,
          }
        } else {
          probeResult = {
            httpStatus: rawProbe?.httpStatus ?? null,
            wwwAuthenticate: rawProbe?.wwwAuthenticate ?? wrappedHeaders.get('www-authenticate'),
            paymentRequired: rawProbe?.paymentRequired ?? wrappedHeaders.get('payment-required'),
            responseBody: rawProbe?.responseBody ?? null,
            idempotencyKeySent: rawProbe?.idempotencyKeySent === true,
            errorCode: rawProbe?.httpStatus == null ? 'network_error' : null,
            errorMessage: rawProbe?.httpStatus == null ? 'probe returned no HTTP status' : null,
            ssrfBlocked: false,
          }
        }
      } catch (err) {
        const isTimeout = err?.name === 'TimeoutError' || err?.code === 'ABORT_ERR'
        probeResult = {
          httpStatus: null,
          errorCode: isTimeout ? 'timeout' : 'network_error',
          errorMessage: isTimeout ? 'timeout' : (err?.message || 'probe failed'),
          ssrfBlocked: false,
        }
      }
    } else {
      probeResult = await fetchUnpaid(targetUrl, {
        method: declaredMethod,
        body: requestBody,
        fetchFn,
        resolveFn,
        timeoutMs: effectiveTimeoutMs,
        maxBodyBytes: effectiveMaxBodyBytes,
        maxRedirects: effectiveMaxRedirects,
        readBodyStatuses: [402],
        checkHostingError: true,
      })
    }

    // Short-circuit: primary probe failed to produce a usable HTTP response
    if (probeResult.errorCode || probeResult.httpStatus == null) {
      const checkName = probeResult.ssrfBlocked ? 'ssrf_guard' : 'transport'
      return buildResult(
        service,
        claims,
        [{ name: checkName, status: 'fail', reason: probeResult.errorCode || 'network_error' }],
        { forceZeroScore: true, error: probeResult.errorMessage || 'primary probe failed' },
      )
    }

    // ─── Semantic Contract Checks ───────────────────────────────────────────
    const checks = []
    checks.push(checkMethod(declaredMethod, probeResult.httpStatus))

    const protocols = claims.protocols
    const priceContext = {
      x402ValidEntries: [],
      mpp: null,
      mppReqData: null,
      l402DecodedInvoice: null,
    }

    if (protocols.length === 0) {
      checks.push({ name: 'challenge_protocol', status: 'fail', reason: 'unknown_protocol' })
    } else {
      for (const proto of protocols) {
        if (proto === 'x402') {
          const x402Res = checkX402Challenge(probeResult)
          checks.push(x402Res.check)
          priceContext.x402ValidEntries = x402Res.validEntries
        } else if (proto === 'MPP') {
          const mppRes = checkMppChallenge(probeResult)
          checks.push(mppRes.check)
          priceContext.mpp = mppRes.mpp
          priceContext.mppReqData = mppRes.reqData
        } else if (proto === 'L402') {
          const l402Res = checkL402Challenge(probeResult)
          checks.push(l402Res.check)
          priceContext.l402DecodedInvoice = l402Res.decodedInvoice
        }
      }
    }

    checks.push(checkPriceConsistency(service, protocols, priceContext))
    checks.push(checkMppIdempotencyKey(protocols, declaredMethod, probeResult))
    checks.push(checkInputSchema(service?.input_schema))
    checks.push(await checkDiscoveryDoc(service, targetUrl, {
      checkDiscovery,
      discoveryUrl,
      fetchFn,
      resolveFn,
      timeoutMs: effectiveTimeoutMs,
      maxBodyBytes: effectiveMaxBodyBytes,
      maxRedirects: effectiveMaxRedirects,
    }))

    return buildResult(service, claims, checks, { forceZeroScore: false, error: null })
  } catch (err) {
    return buildResult(
      service,
      claims,
      [{ name: 'verifier', status: 'fail', reason: 'unexpected_error' }],
      { forceZeroScore: true, error: err },
    )
  }
}

// ─── SQLite Persistence (WeakMap-Isolated Prepared Statements) ───────────────

function getStmts(database) {
  let cached = stmtCache.get(database)
  if (!cached) {
    cached = {
      upsert: database.prepare(`
        INSERT INTO endpoint_verifications (
          service_id, checked_at, claims_json, checks_json, pass_score, evidence_hash, error
        ) VALUES (
          @service_id, @checked_at, @claims_json, @checks_json, @pass_score, @evidence_hash, @error
        )
        ON CONFLICT(service_id) DO UPDATE SET
          checked_at = excluded.checked_at,
          claims_json = excluded.claims_json,
          checks_json = excluded.checks_json,
          pass_score = excluded.pass_score,
          evidence_hash = excluded.evidence_hash,
          error = excluded.error
      `),
      select: database.prepare(`
        SELECT service_id, checked_at, claims_json, checks_json, pass_score, evidence_hash, error
        FROM endpoint_verifications
        WHERE service_id = ?
      `),
    }
    stmtCache.set(database, cached)
  }
  return cached
}

/**
 * Persist or upsert a verification result into endpoint_verifications.
 * Prepared statements are isolated per database instance via WeakMap.
 *
 * @param {import('better-sqlite3').Database} database
 * @param {object} result
 * @returns {object} Persisted row
 */
export function persistVerification(database, result) {
  const serviceId = result?.service_id
  if (!serviceId || typeof serviceId !== 'string') {
    throw new Error('persistVerification requires a string service_id')
  }

  const claimsJson = typeof result.claims_json === 'string'
    ? result.claims_json
    : canonicalJson(result.claims ?? {})
  const checksJson = typeof result.checks_json === 'string'
    ? result.checks_json
    : canonicalJson(result.checks ?? [])
  const checkedAt = typeof result.checked_at === 'string' && result.checked_at
    ? result.checked_at
    : new Date().toISOString()
  const passScore = clampScore(result.pass_score)
  const evidenceHash = typeof result.evidence_hash === 'string' && result.evidence_hash
    ? result.evidence_hash
    : computeEvidenceHash(result.claims ?? {}, result.checks ?? [])
  const error = result.error != null ? sanitizeAggregatorError(result.error) : null

  getStmts(database).upsert.run({
    service_id: serviceId,
    checked_at: checkedAt,
    claims_json: claimsJson,
    checks_json: checksJson,
    pass_score: passScore,
    evidence_hash: evidenceHash,
    error,
  })

  return getVerification(database, serviceId)
}

/**
 * Retrieve a persisted verification row with parsed `claims` and `checks` objects.
 * Returns null if no verification exists for serviceId.
 *
 * @param {import('better-sqlite3').Database} database
 * @param {string} serviceId
 * @returns {object|null}
 */
export function getVerification(database, serviceId) {
  const row = getStmts(database).select.get(serviceId)
  if (!row) return null

  let claims = null
  let checks = null
  try { claims = JSON.parse(row.claims_json) } catch {}
  try { checks = JSON.parse(row.checks_json) } catch {}

  return {
    ...row,
    claims,
    checks,
  }
}
