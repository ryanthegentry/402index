import { Router } from 'express'
import { randomUUID } from 'crypto'
import { decode as decodeBolt11 } from 'light-bolt11-decoder'
import { constantTimeEqual } from '../../util/constant-time.js'
import db, { unsuppressBazaarUrl } from '../../db.js'
import { getCachedBtcUsdRate } from '../../services/btc-price.js'
import { normalizeUrl, extractHostname } from '../../services/url-normalize.js'
import { probeEndpoint } from '../../services/probe-endpoint.js'
import { extractMppPaymentDetails, getPrimaryDetection, MAX_PRICE_USD, MAX_MPP_DECIMALS } from '../../services/detect-protocol.js'
import {
  validatePaymentRequirements,
  isLightningEntry,
  isNanoEntry,
  isXrplEntry,
  isCardanoEntry,
  isKnownUSDC,
} from '../../services/x402-utils.js'
import { mapNetworkToPaymentNetwork } from '../../aggregators/bazaar-utils.js'
import { DEPRECATED_ENV_SECRET, DEPRECATED_HEADER, DEPRECATED_PROVIDER } from '../../services/partner-gateway-aliases.js'
import { emit } from '../../services/events.js'
import { discoverProbeConfig } from '../../services/wellknown-discovery.js'
import { generateEmbedding } from '../../services/embeddings.js'
import { registerUpsert } from '../../services/service-registration.js'
import { PUBLIC_DETAIL_COLUMNS } from './services.js'

const router = Router()

const REGISTER_PUBLIC_FIELDS = [...PUBLIC_DETAIL_COLUMNS.split(', '), 'status']

function sanitizeRegisteredService(row) {
  if (!row || typeof row !== 'object') return row
  const sanitized = {}
  for (const key of REGISTER_PUBLIC_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(row, key)) {
      sanitized[key] = row[key]
    }
  }
  return sanitized
}

function parseSubmittedPriceUsd(raw) {
  if (raw === undefined || raw === null) {
    return { valid: true, value: null }
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed === '') return { valid: true, value: null }
    const parsed = Number(trimmed)
    if (!Number.isFinite(parsed) || parsed < 0) return { valid: false, value: null }
    return { valid: true, value: parsed }
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return { valid: false, value: null }
    return { valid: true, value: raw }
  }
  return { valid: false, value: null }
}

// ─── Per-domain probe serialization & request budget ────────────────────────
// Prevents rapid-fire registration probes from DDoS'ing target servers.
// Caps concurrent in-flight + queued probes per hostname, skips inter-probe
// sleep on idle hosts, bounds hostLastProbe memory, and supports cooperative
// abort while keeping downstream waiters strictly serialized behind `prev`.
const PROBE_INTER_DELAY_MS = parseInt(process.env.PROBE_INTER_DELAY_MS) || 500
export const DEFAULT_REGISTER_PROBE_BUDGET_MS = 12_000
export const MAX_PROBE_QUEUE_DEPTH_PER_HOST = 5
const MAX_HOST_LAST_PROBE_ENTRIES = 2000

const domainProbeQueue = new Map() // hostname → Promise<void>
const domainProbeDepth = new Map() // hostname → number (in-flight + queued)
const hostLastProbe = new Map()    // hostname → timestamp ms (bounded)

class ProbeQueueFullError extends Error {
  constructor(hostname) {
    super(`Too many concurrent probes queued for ${hostname}`)
    this.name = 'ProbeQueueFullError'
    this.code = 'PROBE_QUEUE_FULL'
    this.statusCode = 429
  }
}

class ProbeAbortedError extends Error {
  constructor(message = 'Probe aborted') {
    super(message)
    this.name = 'ProbeAbortedError'
    this.code = 'PROBE_ABORTED'
  }
}

function resolveRegisterProbeBudgetMs() {
  const raw = process.env.REGISTER_PROBE_BUDGET_MS
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const parsed = Number(String(raw).trim())
    if (Number.isFinite(parsed) && parsed > 0) return Math.trunc(parsed)
  }
  return DEFAULT_REGISTER_PROBE_BUDGET_MS
}

function recordHostLastProbe(hostname, nowMs = Date.now()) {
  hostLastProbe.delete(hostname)
  hostLastProbe.set(hostname, nowMs)
  if (hostLastProbe.size > MAX_HOST_LAST_PROBE_ENTRIES) {
    for (const [k, ts] of hostLastProbe.entries()) {
      if (nowMs - ts >= PROBE_INTER_DELAY_MS) {
        hostLastProbe.delete(k)
      }
      if (hostLastProbe.size <= MAX_HOST_LAST_PROBE_ENTRIES) break
    }
    while (hostLastProbe.size > MAX_HOST_LAST_PROBE_ENTRIES) {
      const oldestKey = hostLastProbe.keys().next().value
      if (oldestKey === undefined) break
      hostLastProbe.delete(oldestKey)
    }
  }
}

/**
 * Execute fn() after waiting for any in-flight probe to the same hostname.
 * Caps queue depth per host, skips sleep on idle hosts, and preserves downstream
 * serialization behind `prev` if a mid-queue waiter aborts.
 */
async function withProbeQueue(hostname, fn, { signal = null } = {}) {
  if (signal?.aborted) {
    throw new ProbeAbortedError('Probe aborted before queueing')
  }

  const currentDepth = domainProbeDepth.get(hostname) || 0
  if (currentDepth >= MAX_PROBE_QUEUE_DEPTH_PER_HOST) {
    throw new ProbeQueueFullError(hostname)
  }
  domainProbeDepth.set(hostname, currentDepth + 1)

  let depthReleased = false
  const releaseDepth = () => {
    if (depthReleased) return
    depthReleased = true
    const next = (domainProbeDepth.get(hostname) || 1) - 1
    if (next <= 0) domainProbeDepth.delete(hostname)
    else domainProbeDepth.set(hostname, next)
  }

  const prev = domainProbeQueue.get(hostname) || Promise.resolve()
  let resolveGate
  const gate = new Promise((r) => { resolveGate = r })
  domainProbeQueue.set(hostname, gate)

  let gateReleased = false
  const releaseGate = () => {
    if (gateReleased) return
    gateReleased = true
    resolveGate()
    if (domainProbeQueue.get(hostname) === gate) {
      domainProbeQueue.delete(hostname)
    }
  }

  // Wait for `prev` to finish, waking immediately on abort while chaining `prev`
  // to `releaseGate` so downstream waiters never overlap with `prev`.
  try {
    await new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new ProbeAbortedError('Probe aborted while queued'))
        return
      }
      let settled = false
      const onAbort = () => {
        if (settled) return
        settled = true
        reject(new ProbeAbortedError('Probe aborted while queued'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      prev.catch(() => {}).then(() => {
        signal?.removeEventListener('abort', onAbort)
        if (settled) return
        settled = true
        resolve()
      })
    })
  } catch (err) {
    releaseDepth()
    prev.catch(() => {}).finally(() => releaseGate())
    throw err
  }

  try {
    // Skip sleep on idle hosts; on busy hosts sleep only the remaining inter-probe delta
    const lastAt = hostLastProbe.get(hostname)
    const remainingDelay = lastAt != null ? Math.max(0, (lastAt + PROBE_INTER_DELAY_MS) - Date.now()) : 0
    if (remainingDelay > 0) {
      await new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(new ProbeAbortedError('Probe aborted during inter-probe delay'))
          return
        }
        let timer = null
        const onAbort = () => {
          if (timer) {
            clearTimeout(timer)
            timer = null
          }
          reject(new ProbeAbortedError('Probe aborted during inter-probe delay'))
        }
        timer = setTimeout(() => {
          timer = null
          signal?.removeEventListener('abort', onAbort)
          resolve()
        }, remainingDelay)
        // Keep sleep timer ref'd while awaited; aborting `signal` clears it immediately in onAbort.
        signal?.addEventListener('abort', onAbort, { once: true })
      })
    }

    if (signal?.aborted) {
      throw new ProbeAbortedError('Probe aborted before execution')
    }

    try {
      return await fn()
    } finally {
      recordHostLastProbe(hostname, Date.now())
    }
  } finally {
    releaseDepth()
    releaseGate()
  }
}

const VALID_PROTOCOLS = new Set(['L402', 'X402', 'MPP'])
const REQUIRED_FIELDS = ['url', 'name', 'protocol']
const VALID_HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE'])
const MAX_LENGTHS = { name: 200, description: 2000, url: 2000, provider: 200, category: 100, payment_asset: 50, payment_network: 50, contact_email: 254, http_method: 10, probe_body: 4000 }

const X402_XRPL_USD_STABLECOINS = {
  '524C555344000000000000000000000000000000:rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De': 'RLUSD',
  '5553444300000000000000000000000000000000:rGm7WCVp9gb4jZHWTEtGUr4dd74z2XuWhE': 'USDC',
}

const X402_CARDANO_USD_STABLECOINS = {
  'c48cbb3d5e57ed56e276bc45f99ab39abe94e6cd7ac39fb402da47ad.0014df105553444d': 'USDM',
  '1f3aec8bfe7ea4fe14c5f121e2a92e301afe414147860d557cac7e34.5553444378': 'USDCx',
}

const USD_STABLECOIN_TICKERS = new Set([
  'usd', 'usdc', 'usdt', 'usdc.e', 'ousd', 'pathusd', 'rlusd', 'usdm', 'usdcx',
])

function parseAcceptRawAmount(accept) {
  for (const candidate of [accept.amount, accept.maxAmountRequired]) {
    if (candidate === undefined || candidate === null) continue
    if (typeof candidate === 'number') {
      if (Number.isFinite(candidate) && candidate >= 0) return candidate
      continue
    }
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim()
      if (trimmed === '') continue
      const num = Number(trimmed)
      if (Number.isFinite(num) && num >= 0) return num
    }
  }
  return null
}

function resolveX402UsdDecimals(accept, defaultDecimals = 6) {
  const explicit = accept.extra?.decimals ?? accept.decimals
  return Number.isInteger(explicit) && explicit >= 0 && explicit <= MAX_MPP_DECIMALS
    ? explicit
    : defaultDecimals
}

function computeCappedUsd(rawAmount, decimals) {
  if (rawAmount == null) return null
  const priceUsd = rawAmount / Math.pow(10, decimals)
  return (Number.isFinite(priceUsd) && priceUsd >= 0 && priceUsd <= MAX_PRICE_USD) ? priceUsd : null
}

function classifyX402Accept(accept) {
  if (isLightningEntry(accept)) {
    if (!accept.extra?.invoice) return null
    try {
      const decoded = decodeBolt11(accept.extra.invoice)
      const amountSection = decoded.sections?.find(s => s.name === 'amount')
      const priceSats = amountSection ? Math.floor(Number(amountSection.value) / 1000) : null
      const btcRate = getCachedBtcUsdRate()
      let priceUsd = priceSats && btcRate ? Number(((priceSats / 1e8) * btcRate).toFixed(6)) : null
      if (priceUsd != null && (!Number.isFinite(priceUsd) || priceUsd < 0 || priceUsd > MAX_PRICE_USD)) {
        priceUsd = null
      }
      return {
        price_sats: priceSats,
        price_usd: priceUsd,
        payment_asset: 'BTC',
        payment_network: (accept.network ? mapNetworkToPaymentNetwork(accept.network) : null) || accept.network || null,
        decimals: null,
        usdPegged: false,
        rawAmount: null,
      }
    } catch {
      return null
    }
  }

  const rawAmount = parseAcceptRawAmount(accept)

  if (isNanoEntry(accept)) {
    return {
      price_sats: null,
      price_usd: null,
      payment_asset: 'XNO',
      payment_network: mapNetworkToPaymentNetwork(accept.network || 'nano:mainnet'),
      decimals: 30,
      usdPegged: false,
      rawAmount,
    }
  }

  if (isXrplEntry(accept)) {
    const network = mapNetworkToPaymentNetwork(accept.network || 'xrpl:0')
    const assetUpper = typeof accept.asset === 'string' ? accept.asset.toUpperCase() : ''
    if (assetUpper === 'XRP') {
      return {
        price_sats: null,
        price_usd: null,
        payment_asset: 'XRP',
        payment_network: network,
        decimals: null,
        usdPegged: false,
        rawAmount,
      }
    }
    const xrplStable = X402_XRPL_USD_STABLECOINS[`${assetUpper}:${accept.extra?.issuer || ''}`] || null
    if (xrplStable) {
      const decimals = resolveX402UsdDecimals(accept, 6)
      return {
        price_sats: null,
        price_usd: computeCappedUsd(rawAmount, decimals),
        payment_asset: xrplStable,
        payment_network: network,
        decimals,
        usdPegged: true,
        rawAmount,
      }
    }
    return {
      price_sats: null,
      price_usd: null,
      payment_asset: null,
      payment_network: network,
      decimals: null,
      usdPegged: false,
      rawAmount,
    }
  }

  if (isCardanoEntry(accept)) {
    const network = mapNetworkToPaymentNetwork(accept.network || 'cardano:mainnet')
    const assetLower = typeof accept.asset === 'string' ? accept.asset.toLowerCase() : ''
    if (assetLower === 'lovelace' || assetLower === 'ada') {
      return {
        price_sats: null,
        price_usd: null,
        payment_asset: 'ADA',
        payment_network: network,
        decimals: null,
        usdPegged: false,
        rawAmount,
      }
    }
    const cardanoStable = X402_CARDANO_USD_STABLECOINS[assetLower] || null
    if (cardanoStable) {
      const decimals = resolveX402UsdDecimals(accept, 6)
      return {
        price_sats: null,
        price_usd: computeCappedUsd(rawAmount, decimals),
        payment_asset: cardanoStable,
        payment_network: network,
        decimals,
        usdPegged: true,
        rawAmount,
      }
    }
    return {
      price_sats: null,
      price_usd: null,
      payment_asset: null,
      payment_network: network,
      decimals: null,
      usdPegged: false,
      rawAmount,
    }
  }

  const mappedNetwork = accept.network ? mapNetworkToPaymentNetwork(accept.network) : null
  const usdcCheck = isKnownUSDC(accept.asset)
  if (usdcCheck.known) {
    const decimals = resolveX402UsdDecimals(accept, 6)
    return {
      price_sats: null,
      price_usd: computeCappedUsd(rawAmount, decimals),
      payment_asset: 'USDC',
      payment_network: mappedNetwork || usdcCheck.chain,
      decimals,
      usdPegged: true,
      rawAmount,
    }
  }

  return {
    price_sats: null,
    price_usd: null,
    payment_asset: null,
    payment_network: mappedNetwork || null,
    decimals: null,
    usdPegged: false,
    rawAmount,
  }
}

/**
 * Extract pricing from a protocol detection.
 * Returns { price_sats, price_usd, payment_asset, payment_network, decimals, usdPegged, rawAmount }.
 * Never throws — returns all nulls (usdPegged: false) on error.
 */
function extractBonusPricing(detection) {
  const nullPricing = {
    price_sats: null,
    price_usd: null,
    payment_asset: null,
    payment_network: null,
    decimals: null,
    usdPegged: false,
    rawAmount: null,
  }
  try {
    if (detection.protocol === 'x402' && Array.isArray(detection.details?.accepts) && detection.details.accepts.length > 0) {
      const validation = validatePaymentRequirements(detection.details.accepts)
      const validAccepts = detection.details.accepts.filter((_, i) => validation.entries[i]?.valid === true)
      if (validAccepts.length === 0) return nullPricing

      const classified = validAccepts.map(classifyX402Accept).filter(Boolean)
      if (classified.length === 0) return nullPricing
      return classified.find(c => c.usdPegged === true) || classified[0]
    }

    if (detection.protocol === 'L402' && detection.details?.invoice) {
      try {
        const decoded = decodeBolt11(detection.details.invoice)
        const amountSection = decoded.sections?.find(s => s.name === 'amount')
        const priceSats = amountSection ? Math.floor(Number(amountSection.value) / 1000) : null
        return { ...nullPricing, price_sats: priceSats }
      } catch {
        return nullPricing
      }
    }

    if (detection.protocol === 'MPP' && detection.details?.request) {
      const parsed = extractMppPaymentDetails(detection.details)
      return {
        price_sats: null,
        price_usd: parsed.price_usd,
        payment_asset: parsed.payment_asset,
        payment_network: parsed.payment_network,
        decimals: parsed.decimals,
        usdPegged: parsed.usdPegged,
        rawAmount: parsed.rawAmount,
      }
    }
  } catch {
    // Never fail bonus row creation due to pricing extraction errors
  }
  return nullPricing
}

/**
 * Multi-protocol verification dispatcher.
 * All protocols use the shared probeEndpoint() with redirect following,
 * POST fallback, and unified 8s timeout.
 */
async function verifyEndpoint(url, protocol, httpMethod = 'GET', probeBody = '{}', { signal = null } = {}) {
  const result = await probeEndpoint(url, {
    protocol,
    method: httpMethod,
    body: probeBody,
    followRedirects: true,
    postFallback: true,
    signal,
  })

  if (result.errorMessage) {
    return {
      valid: false,
      protocol,
      httpStatus: result.httpStatus,
      error: result.errorMessage,
      details: {},
      detections: result.detection,
      rawHeaders: {
        wwwAuthenticate: result.wwwAuthenticate,
        paymentRequired: result.paymentRequired,
      },
      bodySnippet: null,
    }
  }

  // Effective status after POST fallback
  const effectiveStatus = result.httpStatus
  const detection = getPrimaryDetection(result.detection, protocol)

  if (effectiveStatus !== 402) {
    return {
      valid: false,
      protocol,
      httpStatus: effectiveStatus,
      error: `Your endpoint returned HTTP ${effectiveStatus} instead of 402. ${protocol} endpoints must return 402 Payment Required for unauthenticated requests.`,
      details: {},
      detections: result.detection,
      rawHeaders: {
        wwwAuthenticate: result.wwwAuthenticate,
        paymentRequired: result.paymentRequired,
      },
      bodySnippet: result.responseBody ? result.responseBody.substring(0, 500) : null,
    }
  }

  // Graceful cross-detection: suggest the right protocol instead of hard-failing
  if (!detection.protocol) {
    // Check if any other protocol was detected — suggest it
    const otherDetection = result.detection.find(d => d.protocol && d.protocol !== protocol)
    if (otherDetection) {
      return {
        valid: false,
        protocol,
        httpStatus: effectiveStatus,
        error: `Your endpoint returns a ${otherDetection.protocol} challenge. Register it as ${otherDetection.protocol} instead.`,
        suggestedProtocol: otherDetection.protocol,
        details: otherDetection.details,
        detections: result.detection,
        rawHeaders: {
          wwwAuthenticate: result.wwwAuthenticate,
          paymentRequired: result.paymentRequired,
        },
        bodySnippet: result.responseBody ? result.responseBody.substring(0, 500) : null,
      }
    }

    return {
      valid: false,
      protocol,
      httpStatus: effectiveStatus,
      error: `Endpoint returned 402 but no valid ${protocol} challenge was detected.`,
      details: detection.details,
      detections: result.detection,
      rawHeaders: {
        wwwAuthenticate: result.wwwAuthenticate,
        paymentRequired: result.paymentRequired,
      },
      bodySnippet: result.responseBody ? result.responseBody.substring(0, 500) : null,
    }
  }

  // L402-specific details for backward compat
  if (protocol === 'L402') {
    return {
      valid: detection.valid,
      protocol,
      httpStatus: effectiveStatus,
      error: detection.valid ? null : (detection.degradeReason || 'Invalid L402 challenge'),
      details: {
        hasWwwAuthenticate: !!result.wwwAuthenticate,
        scheme: detection.details.scheme,
        hasMacaroon: detection.details.macaroonValid ?? false,
        hasInvoice: detection.details.invoiceValid ?? false,
      },
      methodUsed: result.methodUsed,
      detections: result.detection,
      rawHeaders: {
        wwwAuthenticate: result.wwwAuthenticate,
        paymentRequired: result.paymentRequired,
      },
      bodySnippet: result.responseBody ? result.responseBody.substring(0, 500) : null,
    }
  }

  return {
    valid: detection.valid,
    protocol,
    httpStatus: effectiveStatus,
    error: detection.valid ? null : (detection.degradeReason || `Invalid ${protocol} challenge`),
    details: detection.details,
    methodUsed: result.methodUsed,
    detections: result.detection,
    rawHeaders: {
      wwwAuthenticate: result.wwwAuthenticate,
      paymentRequired: result.paymentRequired,
    },
    bodySnippet: result.responseBody ? result.responseBody.substring(0, 500) : null,
  }
}

// POST /api/v1/register
router.post('/register', async (req, res) => {
  try {
    const body = req.body
    if (!body || typeof body !== 'object') {
      return res.status(400).json({ error: 'Request body must be JSON' })
    }

    // Validate required fields
    const missing = REQUIRED_FIELDS.filter(f => !body[f])
    if (missing.length > 0) {
      return res.status(400).json({
        error: `Missing required fields: ${missing.join(', ')}`,
        required: REQUIRED_FIELDS,
      })
    }

    // Validate protocol — L402, x402, MPP accepted (case-insensitive)
    const protocolUpper = String(body.protocol).toUpperCase()
    if (!VALID_PROTOCOLS.has(protocolUpper)) {
      return res.status(400).json({
        error: `Invalid protocol "${body.protocol}". Must be one of: L402, x402, MPP`,
      })
    }
    const protocol = protocolUpper === 'X402' ? 'x402' : protocolUpper

    // Validate URL scheme
    let parsedUrl
    try {
      parsedUrl = new URL(body.url)
    } catch {
      return res.status(400).json({ error: 'Invalid URL format' })
    }
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      return res.status(400).json({ error: 'URL must use http or https scheme' })
    }

    // Validate max lengths
    for (const [field, max] of Object.entries(MAX_LENGTHS)) {
      if (body[field] && String(body[field]).length > max) {
        return res.status(400).json({ error: `${field} exceeds maximum length of ${max} characters` })
      }
    }

    // Validate email format (basic @ check)
    if (body.contact_email && !body.contact_email.includes('@')) {
      return res.status(400).json({ error: 'Invalid contact_email format' })
    }

    // Validate http_method (optional, defaults to GET)
    let httpMethod = body.http_method ? String(body.http_method).toUpperCase() : 'GET'
    if (!VALID_HTTP_METHODS.has(httpMethod)) {
      return res.status(400).json({
        error: `Invalid http_method "${body.http_method}". Must be one of: ${[...VALID_HTTP_METHODS].join(', ')}`,
      })
    }

    // Validate price_usd upfront (before probing)
    const parsedPriceUsd = parseSubmittedPriceUsd(body.price_usd)
    if (!parsedPriceUsd.valid) {
      return res.status(400).json({ error: 'price_usd must be a non-negative finite number' })
    }
    const submittedPriceUsd = parsedPriceUsd.value

    // Validate probe_body (optional, must be valid JSON)
    let probeBody = '{}'
    if (body.probe_body != null) {
      try {
        JSON.parse(body.probe_body)
        probeBody = body.probe_body
      } catch {
        return res.status(400).json({ error: 'probe_body must be valid JSON' })
      }
    }

    // Probe with the raw submitted URL — preserve original scheme.
    // normalizeUrl forces http→https which breaks HTTP-only tunnels (e.g. ngrok --scheme http).
    const probeUrl = body.url.trim()

    // Run verification probe, serialized per-domain with a bounded request probe budget
    // and client-disconnect cancellation via res.on('close') when !res.writableEnded.
    const probeHostname = parsedUrl.hostname.toLowerCase()
    const probeBudgetMs = resolveRegisterProbeBudgetMs()
    const probeController = new AbortController()
    let clientDisconnected = false
    let budgetExpired = false

    const onResClose = () => {
      if (!res.writableEnded) {
        clientDisconnected = true
        probeController.abort('client_disconnected')
      }
    }
    res.on('close', onResClose)

    const budgetTimer = setTimeout(() => {
      budgetExpired = true
      probeController.abort('probe_budget_exceeded')
    }, probeBudgetMs)
    budgetTimer.unref?.()

    let discoveredConfig = null
    let probe
    try {
      probe = await withProbeQueue(probeHostname, async () => {
        let result = await verifyEndpoint(probeUrl, protocol, httpMethod, probeBody, {
          signal: probeController.signal,
        })

        // If L402 probe failed with 400 or 406, try .well-known auto-discovery
        if (!probeController.signal.aborted && protocol === 'L402' && !result.valid && [400, 406].includes(result.httpStatus)) {
          discoveredConfig = await discoverProbeConfig(probeUrl, { signal: probeController.signal })
          if (discoveredConfig && !probeController.signal.aborted) {
            console.log(`[register] .well-known discovery found config for ${probeUrl}: method=${discoveredConfig.method}, body=${discoveredConfig.probeBody.substring(0, 100)}`)
            result = await verifyEndpoint(probeUrl, protocol, discoveredConfig.method, discoveredConfig.probeBody, {
              signal: probeController.signal,
            })
          }
        }

        return result
      }, { signal: probeController.signal })
    } catch (probeErr) {
      if (probeErr instanceof ProbeQueueFullError) {
        if (clientDisconnected || res.writableEnded) return
        return res.status(429).json({
          error: `Too many concurrent registration probes for ${probeHostname}. Please retry shortly.`,
        })
      }
      if (clientDisconnected || res.writableEnded) {
        return
      }
      if (probeErr instanceof ProbeAbortedError || budgetExpired || probeController.signal.aborted) {
        const budgetSec = Math.max(1, Math.round(probeBudgetMs / 1000))
        probe = {
          valid: false,
          protocol,
          httpStatus: null,
          error: `Endpoint verification timed out after ${budgetSec}s`,
          details: {},
          detections: [],
          rawHeaders: { wwwAuthenticate: null, paymentRequired: null },
          bodySnippet: null,
        }
      } else {
        throw probeErr
      }
    } finally {
      clearTimeout(budgetTimer)
      res.removeListener('close', onResClose)
    }

    if (clientDisconnected || res.writableEnded) {
      return
    }

    if (!probe.valid && (budgetExpired || probe.error === 'aborted')) {
      const budgetSec = Math.max(1, Math.round(probeBudgetMs / 1000))
      probe = {
        ...probe,
        error: `Endpoint verification timed out after ${budgetSec}s`,
      }
    }

    // Normalize URL for storage: lowercase hostname, strip trailing slashes,
    // but preserve the original scheme so health checks probe the correct protocol.
    // (normalizeUrl forces http→https, which breaks HTTP-only endpoints like ngrok tunnels)
    const url = normalizeUrl(body.url, { preserveScheme: true })

    if (!probe.valid) {
      // Log probe failure to registration_attempts (skip pure validation failures)
      try {
        db.prepare(
          `INSERT INTO registration_attempts (id, url, protocol, name, provider, contact_email, http_method, probe_body, failure_reason, probe_http_status, probe_error, suggested_protocol, ip_address)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          randomUUID(), url, protocol,
          body.name || null, body.provider || null, null,
          httpMethod, probeBody !== '{}' ? probeBody : null,
          probe.error || 'Probe failed',
          probe.httpStatus || null, probe.error || null,
          probe.suggestedProtocol || null,
          null
        )
      } catch (logErr) {
        console.warn('[register] Failed to log registration attempt:', logErr.message)
      }

      const response = {
        error: `${protocol} verification failed`,
        detail: probe.error,
        probe: {
          httpStatus: probe.httpStatus,
          ...probe.details,
          headersPresent: {
            'WWW-Authenticate': !!(probe.rawHeaders?.wwwAuthenticate),
            'PAYMENT-REQUIRED': !!(probe.rawHeaders?.paymentRequired),
          },
          bodySnippet: probe.bodySnippet || null,
          detectedProtocols: (probe.detections || []).map(d => ({
            protocol: d.protocol,
            valid: d.valid,
          })),
        },
      }
      if (probe.suggestedProtocol) {
        response.suggestedProtocol = probe.suggestedProtocol
      }
      if (discoveredConfig) {
        response.wellknown_attempted = true
        response.detail += ` (Also attempted .well-known auto-discovery — the constructed probe body did not trigger an ${protocol} challenge. Try providing an explicit probe_body parameter.)`
      }
      return res.status(422).json(response)
    }

    // If discovery succeeded, use the discovered config for the stored record
    if (discoveredConfig && probe.valid) {
      if (!body.http_method) {
        httpMethod = discoveredConfig.method
      }
      if (!body.probe_body) {
        probeBody = discoveredConfig.probeBody
      }
    }

    // If POST fallback fired during verification, persist the detected method
    if (probe.methodUsed && probe.methodUsed !== httpMethod && !body.http_method) {
      httpMethod = probe.methodUsed
    }

    const primaryDetection = getPrimaryDetection(probe.detections || [], protocol)
    const primaryPricing = (protocol === 'MPP' || protocol === 'x402') && primaryDetection.valid
      ? extractBonusPricing(primaryDetection)
      : {
          price_sats: null,
          price_usd: null,
          payment_asset: null,
          payment_network: null,
          decimals: null,
          usdPegged: false,
          rawAmount: null,
        }

    let resolvedPriceUsd = submittedPriceUsd
    if (primaryPricing.usdPegged && primaryPricing.price_usd != null && primaryPricing.price_usd > 0) {
      const probedUsd = primaryPricing.price_usd
      const decimals = primaryPricing.decimals
      const expectedAtomic = Number.isInteger(decimals) && decimals > 0
        ? probedUsd * Math.pow(10, decimals)
        : null
      const matchesAtomic = expectedAtomic != null &&
        submittedPriceUsd != null &&
        Math.abs(submittedPriceUsd - expectedAtomic) <= expectedAtomic * 0.01
      const exceeds100x = submittedPriceUsd != null && submittedPriceUsd >= probedUsd * 100
      if (submittedPriceUsd == null || matchesAtomic || exceeds100x) {
        resolvedPriceUsd = probedUsd
      }
    } else if (!primaryPricing.usdPegged) {
      if (
        submittedPriceUsd != null &&
        primaryPricing.rawAmount != null &&
        primaryPricing.rawAmount >= 100 &&
        Math.abs(submittedPriceUsd - primaryPricing.rawAmount) <= primaryPricing.rawAmount * 0.01
      ) {
        resolvedPriceUsd = null
      } else if (resolvedPriceUsd == null) {
        resolvedPriceUsd = primaryPricing.price_usd
      }
    } else if (resolvedPriceUsd == null) {
      resolvedPriceUsd = primaryPricing.price_usd
    }

    if (resolvedPriceUsd != null && resolvedPriceUsd > MAX_PRICE_USD) {
      if (submittedPriceUsd != null) {
        return res.status(400).json({ error: `price_usd must not exceed ${MAX_PRICE_USD}` })
      }
      resolvedPriceUsd = null
    }

    const bodyAssetLower = typeof body.payment_asset === 'string'
      ? body.payment_asset.trim().toLowerCase()
      : ''
    const conflictingUsdAsset = !primaryPricing.usdPegged &&
      Boolean(primaryPricing.payment_asset) &&
      USD_STABLECOIN_TICKERS.has(bodyAssetLower)
    const resolvedPaymentAsset = conflictingUsdAsset
      ? primaryPricing.payment_asset
      : (body.payment_asset || primaryPricing.payment_asset)

    // Insert with status='pending' for admin review
    const params = {
      id: randomUUID(),
      name: body.name,
      description: body.description || null,
      url,
      protocol,
      price_sats: body.price_sats != null ? Number(body.price_sats) : primaryPricing.price_sats,
      price_usd: resolvedPriceUsd,
      payment_asset: resolvedPaymentAsset,
      payment_network: body.payment_network || primaryPricing.payment_network,
      category: body.category || 'uncategorized',
      provider: body.provider || null,
      contact_email: body.contact_email || null,
      http_method: httpMethod,
      probe_body: probeBody !== '{}' ? probeBody : null,
      hostname: extractHostname(url),
    }

    const regHostname = parsedUrl.hostname.toLowerCase()

    // Auto-approve trusted providers — probe already validated compliance above
    // Requires PARTNER_GATEWAY_SECRET env var + matching X-Partner-Gateway-Secret header
    const gatewaySecret = process.env.PARTNER_GATEWAY_SECRET || process.env[DEPRECATED_ENV_SECRET]
    const gatewayHeader = req.get('x-partner-gateway-secret') || req.get(DEPRECATED_HEADER)
    let gatewaySecretValid = false
    if (gatewaySecret && gatewayHeader) {
      gatewaySecretValid = constantTimeEqual(gatewaySecret, gatewayHeader)
    }

    const bonusDetections = (probe.detections || []).filter(
      d => d.valid && d.protocol !== protocol
    )

    // Execute all registration reads and writes atomically in a single BEGIN IMMEDIATE transaction.
    // Side effects (emit, generateEmbedding) are collected and invoked strictly after commit.
    const commitRegistrationTx = db.transaction(() => {
      // Block re-registration of soft-deleted URLs
      const softDeleted = db.prepare(
        'SELECT id FROM services WHERE url = @url AND protocol = @protocol AND provider_deleted = 1'
      ).get({ url, protocol })
      if (softDeleted) {
        return { outcome: 'conflict' }
      }

      // Per-domain rate limit: uses partial composite index idx_services_selfreg_host_registered_at
      const domainRegCount = db.prepare(
        `SELECT COUNT(*) as c FROM services
         WHERE source = 'self-registered'
           AND hostname = @host
           AND registered_at > datetime('now', '-1 hour')`
      ).get({ host: regHostname }).c

      const isVerifiedDomain = !!db.prepare(
        "SELECT 1 FROM domain_claims WHERE domain = ? AND status = 'verified'"
      ).get(regHostname)

      const domainLimit = isVerifiedDomain ? 100 : 20
      if (domainRegCount >= domainLimit) {
        return { outcome: 'rate_limited', domainLimit, isVerifiedDomain }
      }

      const pendingEvents = []
      const pendingEmbeddings = []
      const pendingLogs = []

      let service = registerUpsert().get(params)
      // Explicit self-registration clears any prior Bazaar suppression for this URL
      unsuppressBazaarUrl(url)

      let primaryPromoted = false
      if (service.status === 'pending' && (body.provider === 'partner-gateway' || body.provider === DEPRECATED_PROVIDER) && gatewaySecretValid) {
        const promo = db.prepare(
          "UPDATE services SET status = 'active', approval_reason = 'partner-gateway', updated_at = datetime('now') WHERE id = ? AND status = 'pending'"
        ).run(service.id)
        if (promo.changes > 0) primaryPromoted = true
        service = { ...service, status: 'active', approval_reason: 'partner-gateway' }
        pendingLogs.push(`[register] Auto-approved partner-gateway registration: ${url}`)
      }

      // Auto-approve and flag domain_verified=1 if registering domain is verified
      if (isVerifiedDomain) {
        if (service.status === 'pending') {
          const promo = db.prepare(
            "UPDATE services SET status = 'active', approval_reason = 'domain-verified', domain_verified = 1, updated_at = datetime('now') WHERE id = ? AND status = 'pending'"
          ).run(service.id)
          if (promo.changes > 0) primaryPromoted = true
          service = { ...service, status: 'active', approval_reason: 'domain-verified', domain_verified: 1 }
          pendingLogs.push(`[register] Auto-approved domain-verified registration: ${url}`)
        } else if (service.domain_verified !== 1) {
          db.prepare(
            "UPDATE services SET domain_verified = 1, updated_at = datetime('now') WHERE id = ?"
          ).run(service.id)
          service = { ...service, domain_verified: 1 }
        }
      }

      if (service.registered_at === service.updated_at) {
        pendingEvents.push(service)
      }
      if (service.status === 'active' && (service.registered_at === service.updated_at || primaryPromoted)) {
        pendingEmbeddings.push(service.id)
      }

      // ── Bonus row creation for additional detected protocols ──────────────
      const alsoRegistered = []
      const currentRegCount = domainRegCount + 1 // primary already counted
      const bonusBudget = domainLimit - currentRegCount

      for (const bonusDet of bonusDetections) {
        if (alsoRegistered.length >= bonusBudget) break

        // Skip if (url, bonusProtocol) is soft-deleted
        const bonusSoftDeleted = db.prepare(
          'SELECT id FROM services WHERE url = @url AND protocol = @protocol AND provider_deleted = 1'
        ).get({ url, protocol: bonusDet.protocol })
        if (bonusSoftDeleted) continue

        const pricing = extractBonusPricing(bonusDet)
        const bonusParams = {
          id: randomUUID(),
          name: `${body.name} (${bonusDet.protocol})`,
          description: body.description || null,
          url,
          protocol: bonusDet.protocol,
          price_sats: pricing.price_sats,
          price_usd: pricing.price_usd,
          payment_asset: pricing.payment_asset,
          payment_network: pricing.payment_network,
          category: body.category || 'uncategorized',
          provider: body.provider || null,
          contact_email: body.contact_email || null,
          http_method: httpMethod,
          probe_body: probeBody !== '{}' ? probeBody : null,
          hostname: extractHostname(url),
        }

        let bonusService = registerUpsert().get(bonusParams)

        let bonusPromoted = false
        if (bonusService.status === 'pending' && (body.provider === 'partner-gateway' || body.provider === DEPRECATED_PROVIDER) && gatewaySecretValid) {
          const promo = db.prepare(
            "UPDATE services SET status = 'active', approval_reason = 'partner-gateway', updated_at = datetime('now') WHERE id = ? AND status = 'pending'"
          ).run(bonusService.id)
          if (promo.changes > 0) bonusPromoted = true
          bonusService = { ...bonusService, status: 'active', approval_reason: 'partner-gateway' }
        }

        if (isVerifiedDomain) {
          if (bonusService.status === 'pending') {
            const promo = db.prepare(
              "UPDATE services SET status = 'active', approval_reason = 'domain-verified', domain_verified = 1, updated_at = datetime('now') WHERE id = ? AND status = 'pending'"
            ).run(bonusService.id)
            if (promo.changes > 0) bonusPromoted = true
            bonusService = { ...bonusService, status: 'active', approval_reason: 'domain-verified', domain_verified: 1 }
          } else if (bonusService.domain_verified !== 1) {
            db.prepare(
              "UPDATE services SET domain_verified = 1, updated_at = datetime('now') WHERE id = ?"
            ).run(bonusService.id)
            bonusService = { ...bonusService, domain_verified: 1 }
          }
        }

        if (bonusService.registered_at === bonusService.updated_at) {
          pendingEvents.push(bonusService)
        }
        if (bonusService.status === 'active' && (bonusService.registered_at === bonusService.updated_at || bonusPromoted)) {
          pendingEmbeddings.push(bonusService.id)
        }

        alsoRegistered.push(bonusService)
        pendingLogs.push(`[register] Bonus ${bonusDet.protocol} row created for ${url}`)
      }

      return { outcome: 'ok', service, alsoRegistered, pendingEvents, pendingEmbeddings, pendingLogs }
    })

    const txResult = commitRegistrationTx.immediate()

    if (txResult.outcome === 'conflict') {
      return res.status(409).json({
        error: 'This endpoint was recently removed by its domain owner. Contact admin to restore.',
      })
    }

    if (txResult.outcome === 'rate_limited') {
      return res.status(429).json({
        error: `Rate limit: maximum ${txResult.domainLimit} registrations per domain per hour.${
          !txResult.isVerifiedDomain ? ' Verify your domain for a higher limit (100/hr).' : ''
        }`,
      })
    }

    const { service, alsoRegistered, pendingEvents, pendingEmbeddings, pendingLogs } = txResult

    for (const line of pendingLogs) {
      console.log(line)
    }

    // Fire-and-forget event distribution & embedding generation strictly AFTER transaction commit
    for (const svc of pendingEvents) {
      emit('service.new', svc, db)
    }
    for (const svcId of pendingEmbeddings) {
      setImmediate(() => generateEmbedding(svcId).catch(() => {}))
    }

    const message = service.status === 'active'
      ? (service.approval_reason === 'domain-verified'
        ? 'Service registered and live (domain verified).'
        : 'Service registered and live')
      : 'Service registered and pending review. Verify your domain for instant approval.'

    const responseBody = {
      message,
      service: sanitizeRegisteredService(service),
      also_registered: alsoRegistered.map(sanitizeRegisteredService),
      verification: {
        protocol,
        httpStatus: probe.httpStatus,
        ...probe.details,
      },
    }

    // Nudge unverified providers toward domain verification
    if (service.status === 'pending') {
      responseBody.domain_verification = {
        domain: regHostname,
        claim_url: 'POST /api/v1/claim',
        verify_url: 'POST /api/v1/claim/verify',
        guide: 'https://402index.io/verify',
        note: 'Domain verification enables instant approval for all future registrations from this domain, plus self-service editing.',
      }
    }

    return res.status(201).json(responseBody)
  } catch (err) {
    console.error('[register] Error:', err.message)
    return res.status(500).json({ error: 'Internal server error' })
  }
})

export { domainProbeQueue, domainProbeDepth, hostLastProbe, withProbeQueue, PROBE_INTER_DELAY_MS, extractBonusPricing }
export default router
