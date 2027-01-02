/**
 * Shared protocol detection for L402, x402, and MPP.
 * Single source of truth — called by both health/checker.js and probe-live.js.
 */

import { parseWwwAuthenticate, isValidMacaroon, isValidInvoice, validateL402Challenge } from './l402-utils.js'
import { parsePaymentRequired, parsePaymentRequiredBody, validatePaymentRequirements, isLightningEntry, isKnownUSDC } from './x402-utils.js'

export const MAX_PRICE_USD = 10_000
export const MAX_MPP_DECIMALS = 30

const MPP_REQUIRED_FIELDS = ['id', 'realm', 'method', 'intent', 'request']

const MPP_KNOWN_CURRENCIES = {
  '0x20c000000000000000000000b9537d11c60e8b50': { asset: 'USDC', decimals: 6, usdPegged: true },
  '0x20c0000000000000000000006a37da5c996874be': { asset: 'OUSD', decimals: 6, usdPegged: true },
  '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913': { asset: 'USDC', decimals: 6, usdPegged: true },
  usd: { asset: 'USD', decimals: 2, usdPegged: true },
  usdc: { asset: 'USDC', decimals: 6, usdPegged: true },
  usdt: { asset: 'USDT', decimals: 6, usdPegged: true },
  'usdc.e': { asset: 'USDC.e', decimals: 6, usdPegged: true },
  pathusd: { asset: 'pathUSD', decimals: 6, usdPegged: true },
  ousd: { asset: 'OUSD', decimals: 6, usdPegged: true },
  kas: { asset: 'KAS', decimals: 8, usdPegged: false },
  xno: { asset: 'XNO', decimals: 30, usdPegged: false },
}

const MPP_NETWORK_MAP = {
  tempo: 'Tempo',
  stripe: 'Stripe',
  lightning: 'Lightning',
  kaspa: 'Kaspa',
  nano: 'Nano',
}

const MPP_METHOD_DEFAULTS = {
  tempo: { asset: null, decimals: 6, usdPegged: true },
  stripe: { asset: null, decimals: 2, usdPegged: true },
  lightning: { asset: 'BTC', decimals: 0, usdPegged: false },
  kaspa: { asset: 'KAS', decimals: 8, usdPegged: false },
  nano: { asset: 'XNO', decimals: 30, usdPegged: false },
}

/**
 * Split comma-joined WWW-Authenticate challenges outside quoted values.
 * Fetch combines repeated WWW-Authenticate headers with ", ".
 */
function splitPaymentChallenges(wwwAuth) {
  if (!wwwAuth || typeof wwwAuth !== 'string') return []
  const segments = []
  let start = 0
  let inQuotes = false
  let escaped = false

  for (let i = 0; i < wwwAuth.length; i++) {
    const ch = wwwAuth[i]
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
      const rest = wwwAuth.slice(i + 1)
      // A new challenge starts with `<Scheme> <param>=` (whitespace between scheme and param)
      const match = rest.match(/^\s*([A-Za-z][A-Za-z0-9_-]*\s+[A-Za-z][A-Za-z0-9_-]*\s*=)/)
      if (match) {
        segments.push(wwwAuth.slice(start, i).trim())
        start = i + 1 + rest.indexOf(match[1])
      }
    }
  }
  segments.push(wwwAuth.slice(start).trim())
  return segments.filter(Boolean)
}

function parseSingleMppChallenge(segment) {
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

/**
 * Parse the WWW-Authenticate header for MPP Payment scheme.
 * When multiple Payment challenges are joined in one header, isolates each
 * challenge and prefers a complete intent="charge" challenge.
 * @param {string|null} wwwAuth - The WWW-Authenticate header value
 * @returns {object|null} Parsed fields, or null if not a Payment challenge
 */
export function parseMppChallenge(wwwAuth) {
  if (!wwwAuth || typeof wwwAuth !== 'string') return null

  const parsed = splitPaymentChallenges(wwwAuth)
    .map(parseSingleMppChallenge)
    .filter(Boolean)

  if (parsed.length === 0) return null
  if (parsed.length === 1) return parsed[0]

  const isComplete = (c) => MPP_REQUIRED_FIELDS.every(f => typeof c[f] === 'string' && c[f].trim() !== '')
  const chargeComplete = parsed.find(c => isComplete(c) && c.intent?.toLowerCase() === 'charge')
  if (chargeComplete) return chargeComplete

  return parsed.find(isComplete) || parsed[0]
}

/**
 * Decode the base64url-encoded request field from an MPP challenge.
 * @param {string} requestB64 - base64url-encoded JSON
 * @returns {object|null} Decoded JSON, or null on failure
 */
export function decodeMppRequest(requestB64) {
  try {
    return JSON.parse(Buffer.from(requestB64, 'base64url').toString())
  } catch {
    return null
  }
}

function resolveMppCurrencyInfo(currency, methodLower, methodDetailsNetwork) {
  if (typeof currency === 'string' && currency.trim()) {
    const trimmed = currency.trim()
    const lower = trimmed.toLowerCase()
    if (Object.hasOwn(MPP_KNOWN_CURRENCIES, lower)) return MPP_KNOWN_CURRENCIES[lower]
    if (isKnownUSDC(trimmed, methodDetailsNetwork || methodLower || undefined).known) {
      return { asset: 'USDC', decimals: 6, usdPegged: true }
    }
    if (lower.startsWith('0x')) return { asset: null, decimals: null, usdPegged: false }
    const asset = /^[A-Za-z]+$/.test(trimmed) ? trimmed.toUpperCase() : trimmed
    return { asset, decimals: null, usdPegged: false }
  }
  const methodDefaults = methodLower && Object.hasOwn(MPP_METHOD_DEFAULTS, methodLower)
    ? MPP_METHOD_DEFAULTS[methodLower]
    : null
  if (methodDefaults) return methodDefaults
  return { asset: null, decimals: null, usdPegged: false }
}

function formatBigIntDecimal(rawDigits, decimals) {
  const value = BigInt(rawDigits)
  if (decimals === 0) return value.toString()
  const scale = 10n ** BigInt(decimals)
  const intPart = value / scale
  const fracPart = value % scale
  if (fracPart === 0n) return intPart.toString()
  const fracStr = fracPart.toString().padStart(decimals, '0').replace(/0+$/, '')
  return `${intPart}.${fracStr}`
}

/**
 * Extract normalized payment metadata and display amount from a parsed MPP challenge.
 * Never fabricates price_usd for non-USD native assets (e.g. KAS, XNO) or unknown rails.
 * @param {object} details - Parsed MPP challenge details ({ method, intent, request })
 * @returns {{ price_usd: number|null, payment_asset: string|null, payment_network: string|null, nativeAmount: number|null, formattedAmount: string|null, methodDetailsNetwork: string|null, decimals: number|null, usdPegged: boolean, rawAmount: number|null }}
 */
export function extractMppPaymentDetails(details) {
  const empty = {
    price_usd: null,
    payment_asset: null,
    payment_network: null,
    nativeAmount: null,
    formattedAmount: null,
    methodDetailsNetwork: null,
    decimals: null,
    usdPegged: false,
    rawAmount: null,
  }
  if (!details?.request) return empty

  const reqData = decodeMppRequest(details.request)
  if (!reqData || typeof reqData !== 'object') return empty

  const methodLower = details.method ? String(details.method).trim().toLowerCase() : null
  const methodDetailsNetwork =
    typeof reqData.methodDetails?.network === 'string' && reqData.methodDetails.network.trim()
      ? reqData.methodDetails.network.trim()
      : null
  const currInfo = resolveMppCurrencyInfo(reqData.currency, methodLower, methodDetailsNetwork)
  const paymentNetwork = methodDetailsNetwork || (methodLower
    ? ((Object.hasOwn(MPP_NETWORK_MAP, methodLower) ? MPP_NETWORK_MAP[methodLower] : null) || details.method)
    : null)
  const paymentAsset = currInfo.asset

  const explicitDecimals = reqData.methodDetails?.decimals ?? reqData.decimals
  const decimals = Number.isInteger(explicitDecimals) && explicitDecimals >= 0 && explicitDecimals <= MAX_MPP_DECIMALS
    ? explicitDecimals
    : currInfo.decimals

  let priceUsd = null
  let nativeAmount = null
  let formattedAmount = null
  let rawAmount = null

  if (reqData.amount != null && !reqData.dynamic) {
    const rawStr = String(reqData.amount).trim()
    const rawNum = Number(rawStr)
    if (rawStr !== '' && Number.isFinite(rawNum) && rawNum >= 0) {
      rawAmount = rawNum
      const isDecimal = rawStr.includes('.')
      if (currInfo.usdPegged) {
        const dec = decimals ?? 6
        const usdVal = isDecimal ? rawNum : rawNum / Math.pow(10, dec)
        if (Number.isFinite(usdVal) && usdVal >= 0 && usdVal <= MAX_PRICE_USD) {
          priceUsd = usdVal
          formattedAmount = `$${usdVal.toFixed(4)}`
        }
      } else if (isDecimal || decimals != null) {
        const nativeVal = isDecimal ? rawNum : rawNum / Math.pow(10, decimals)
        if (Number.isFinite(nativeVal)) {
          nativeAmount = nativeVal
          let numStr
          if (isDecimal) {
            numStr = rawStr
          } else if (/^\d+$/.test(rawStr)) {
            numStr = formatBigIntDecimal(rawStr, decimals)
          } else {
            numStr = nativeVal.toFixed(decimals).replace(/(\.\d*?[1-9])0+$|\.0+$/, '$1')
          }
          formattedAmount = paymentAsset ? `${numStr} ${paymentAsset}` : numStr
        }
      }
    }
  }

  return {
    price_usd: priceUsd,
    payment_asset: paymentAsset,
    payment_network: paymentNetwork,
    nativeAmount,
    formattedAmount,
    methodDetailsNetwork,
    decimals: currInfo.usdPegged ? (decimals ?? 6) : decimals,
    usdPegged: Boolean(currInfo.usdPegged),
    rawAmount,
  }
}

/** Null-protocol sentinel — returned by getPrimaryDetection when no match is found */
const NULL_DETECTION = { protocol: null, valid: false, degradeReason: null, details: {}, rawHeaders: {} }

/**
 * Detect and validate all payment protocols from an HTTP probe result.
 *
 * Runs all detection checks regardless of earlier matches, collecting
 * results into an array. Each protocol appears at most once.
 *
 * @param {object} httpResult - { httpStatus, wwwAuthenticate, paymentRequired, responseBody, errorMessage, responseTimeMs }
 * @returns {Array<{ protocol: string, valid: boolean, degradeReason: string|null, details: object, rawHeaders: object }>}
 */
export function detectProtocol(httpResult) {
  const { wwwAuthenticate, paymentRequired, responseBody } = httpResult
  const results = []

  // 1. L402/LSAT detection (WWW-Authenticate)
  if (wwwAuthenticate) {
    const segments = splitPaymentChallenges(wwwAuthenticate)
    const l402Segment = segments.find(seg => /^(?:L402|LSAT)\b/i.test(seg))
    const parsed = l402Segment ? parseWwwAuthenticate(l402Segment) : parseWwwAuthenticate(wwwAuthenticate)
    if (parsed.scheme && /L402|LSAT/i.test(parsed.scheme)) {
      const macaroonValid = isValidMacaroon(parsed.macaroon)
      const invoiceValid = isValidInvoice(parsed.invoice)
      const valid = macaroonValid && invoiceValid
      const validation = validateL402Challenge(parsed.macaroon, parsed.invoice)

      results.push({
        protocol: 'L402',
        valid,
        degradeReason: valid
          ? (validation.specCompliant === false ? (validation.degradeReason || 'non-standard macaroon format') : null)
          : (!macaroonValid ? 'invalid macaroon' : 'invalid invoice'),
        details: {
          scheme: parsed.scheme,
          macaroon: parsed.macaroon,
          macaroonValid,
          invoice: parsed.invoice,
          invoiceValid,
          specCompliant: validation.specCompliant,
          paymentHashMatch: validation.paymentHashMatch,
          format: validation.format || null,
        },
        rawHeaders: { 'WWW-Authenticate': wwwAuthenticate },
      })
    }

    // 2. MPP detection (checked independently of L402 so multi-scheme headers work,
    //    while keeping L402 first in results when both are present)
    const mpp = parseMppChallenge(wwwAuthenticate)
    if (mpp) {
      const missingField = MPP_REQUIRED_FIELDS.find(f => !mpp[f])
      const valid = !missingField

      results.push({
        protocol: 'MPP',
        valid,
        degradeReason: valid ? null : `missing required MPP field: ${missingField}`,
        details: mpp,
        rawHeaders: { 'WWW-Authenticate': wwwAuthenticate },
      })
    }
  }

  // 3. x402 V2 header — check independently of WWW-Authenticate
  const headerParsed = parsePaymentRequired(paymentRequired)
  if (headerParsed.valid) {
    const validation = validatePaymentRequirements(headerParsed.accepts)
    const hasLightning = headerParsed.accepts.some(e => isLightningEntry(e))
    results.push({
      protocol: 'x402',
      valid: validation.valid,
      degradeReason: validation.valid ? null : 'invalid payment requirements',
      details: {
        accepts: headerParsed.accepts,
        assetKnown: validation.assetKnown,
        facilitatorReachable: null,
        version: 2,
        paymentMethod: hasLightning ? 'lightning' : null,
      },
      rawHeaders: { 'PAYMENT-REQUIRED': paymentRequired },
    })
  } else if (responseBody) {
    // 4. x402 V1 body fallback — only if V2 header not present (V2 takes precedence)
    const bodyParsed = parsePaymentRequiredBody(responseBody)
    if (bodyParsed.valid) {
      const validation = validatePaymentRequirements(bodyParsed.accepts)
      const hasLightning = bodyParsed.accepts.some(e => isLightningEntry(e))
      results.push({
        protocol: 'x402',
        valid: validation.valid,
        degradeReason: validation.valid ? null : 'invalid payment requirements',
        details: {
          accepts: bodyParsed.accepts,
          assetKnown: validation.assetKnown,
          facilitatorReachable: null,
          version: 1,
          paymentMethod: hasLightning ? 'lightning' : null,
        },
        rawHeaders: { 'PAYMENT-REQUIRED': '(from response body — x402 V1)' },
      })
    }
  }

  return results
}

/**
 * Extract the detection matching a specific protocol from a detections array.
 * Returns the null-protocol sentinel when no match is found, so callers can
 * safely access .valid, .protocol, .details without null checks.
 *
 * @param {Array} detections - Array returned by detectProtocol()
 * @param {string} protocol - Protocol to find ('L402'|'x402'|'MPP')
 * @returns {{ protocol: string|null, valid: boolean, degradeReason: string|null, details: object, rawHeaders: object }}
 */
export function getPrimaryDetection(detections, protocol) {
  return detections.find(d => d.protocol === protocol) || NULL_DETECTION
}
