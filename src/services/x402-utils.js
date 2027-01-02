/**
 * x402 Payment Requirements parsing and validation utilities.
 *
 * The x402 protocol returns HTTP 402 with a base64-encoded JSON payload
 * in the `PAYMENT-REQUIRED` header (case-insensitive). The payload contains
 * an `accepts` array describing acceptable payment methods.
 *
 * This module validates the structural correctness of that payload — it does
 * NOT make or verify payments.
 */

import { isValidInvoice } from './l402-utils.js'

// Known EVM USDC contract addresses by chain (lowercased)
const KNOWN_USDC = new Map([
  // Base mainnet
  ['0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', 'Base'],
  // Ethereum mainnet
  ['0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', 'Ethereum'],
  // Arbitrum One
  ['0xaf88d065e77c8cc2239327c5edb3a432268e5831', 'Arbitrum'],
  // Optimism
  ['0x0b2c639c533813f4aa9d7837caf62653d097ff85', 'Optimism'],
  // Polygon
  ['0x3c499c542cef5e3811e1192ce70d8cc03d5c3359', 'Polygon'],
  // Base Sepolia (testnet)
  ['0x036cbd53842c5426634e7929541ec2318f3dcf7e', 'Base Sepolia'],
])

// Circle Solana mainnet USDC mint and accepted mainnet network identifiers
const SOLANA_MAINNET_NETWORKS = new Set([
  'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
  'solana',
])

const SOLANA_MAINNET_USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'

/**
 * Check if a network string targets Solana (case-insensitive prefix detection).
 * @param {string} network
 * @returns {boolean}
 */
function isSolanaNetwork(network) {
  if (typeof network !== 'string') return false
  const lower = network.toLowerCase()
  return lower === 'solana' || lower.startsWith('solana:')
}

// Known native assets (non-contract, chain-native currencies)
const KNOWN_NATIVE_ASSETS = {
  'BTC': { chain: 'Bitcoin' },
  'XNO': { chain: 'Nano' },
  'XRP': { chain: 'XRPL' },
  'LOVELACE': { chain: 'Cardano' },
  'ADA': { chain: 'Cardano' },
}

/**
 * Check if an asset string is a known native asset (e.g. BTC).
 * @param {string} asset
 * @returns {{ known: boolean, chain: string|null }}
 */
export function isKnownNativeAsset(asset) {
  if (!asset || typeof asset !== 'string') return { known: false, chain: null }
  const entry = KNOWN_NATIVE_ASSETS[asset.toUpperCase()] || null
  return { known: !!entry, chain: entry?.chain || null }
}

/**
 * Check if an x402 accepts entry is a Lightning payment (BTC + extra.paymentMethod === 'lightning').
 * @param {object} entry - An accepts array entry
 * @returns {boolean}
 */
export function isLightningEntry(entry) {
  return entry?.asset?.toUpperCase() === 'BTC' &&
         entry?.extra?.paymentMethod === 'lightning'
}

// Nano networks accepted for XNO entries (x402 Nano uses `nano:<network>`)
const NANO_NETWORKS = new Set(['nano:mainnet'])

/**
 * Check if an x402 accepts entry is a Nano payment (asset XNO).
 * @param {object} entry - An accepts array entry
 * @returns {boolean}
 */
export function isNanoEntry(entry) {
  return typeof entry?.asset === 'string' && entry.asset.toUpperCase() === 'XNO'
}

/**
 * Check if a Nano address is valid format.
 * `nano_` (60 chars) or legacy `xrb_` (61 chars) prefix, followed by a
 * 52-char public key (first char 1 or 3, since the 256-bit key is padded to
 * 260 bits) and an 8-char checksum, all in Nano's base32 alphabet.
 * The checksum itself is not verified.
 * @param {string} address
 * @returns {boolean}
 */
export function isValidNanoAddress(address) {
  if (!address || typeof address !== 'string') return false
  return /^(?:nano|xrb)_[13][13456789abcdefghijkmnopqrstuwxyz]{59}$/.test(address)
}

// XRPL mainnet (CAIP-2 xrpl:0)
const XRPL_NETWORKS = new Set(['xrpl:0'])

// Verified mainnet XRPL issued assets: `<CURRENCY_UPPER>:<issuerAddress>`
const KNOWN_XRPL_ASSETS = {
  // Ripple RLUSD mainnet issuer
  '524C555344000000000000000000000000000000:rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De': 'XRPL',
  // Circle USDC mainnet issuer on XRPL
  '5553444300000000000000000000000000000000:rGm7WCVp9gb4jZHWTEtGUr4dd74z2XuWhE': 'XRPL',
}

/**
 * Check if an x402 accepts entry targets XRPL (xrpl:* network or native XRP asset).
 * @param {object} entry
 * @returns {boolean}
 */
export function isXrplEntry(entry) {
  return (typeof entry?.network === 'string' && entry.network.startsWith('xrpl:')) ||
         (typeof entry?.asset === 'string' && entry.asset.toUpperCase() === 'XRP')
}

/**
 * Check if an XRPL classic address is valid format (base58, r-prefixed, 25-35 chars).
 * Checksum is not verified.
 * @param {string} address
 * @returns {boolean}
 */
export function isValidXrplAddress(address) {
  if (!address || typeof address !== 'string') return false
  return /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(address)
}

/**
 * Validate an XRPL asset (native XRP or issued currency code + valid extra.issuer).
 * @param {string} asset
 * @param {object} [extra]
 * @returns {{ valid: boolean, known: boolean, chain: string|null }}
 */
function validateXrplAsset(asset, extra) {
  if (!asset || typeof asset !== 'string') return { valid: false, known: false, chain: null }
  const upper = asset.toUpperCase()
  if (upper === 'XRP') {
    return { valid: true, known: true, chain: 'XRPL' }
  }
  const isStandard3 = /^[A-Za-z0-9]{3}$/.test(asset)
  const isHex160 = /^[0-9a-fA-F]{40}$/.test(asset) && !asset.startsWith('00')
  if (!isStandard3 && !isHex160) {
    return { valid: false, known: false, chain: null }
  }
  const issuer = extra?.issuer
  if (!isValidXrplAddress(issuer)) {
    return { valid: false, known: false, chain: null }
  }
  const chain = KNOWN_XRPL_ASSETS[`${upper}:${issuer}`] || null
  return { valid: true, known: !!chain, chain }
}

// Cardano mainnet (CAIP-2 cardano:mainnet)
const CARDANO_NETWORKS = new Set(['cardano:mainnet'])

// Verified mainnet Cardano native tokens: `<56-hex policyId>.<assetNameHex>` (lowercased)
const KNOWN_CARDANO_ASSETS = {
  // Moneta / Mehen USDM (CIP-68)
  'c48cbb3d5e57ed56e276bc45f99ab39abe94e6cd7ac39fb402da47ad.0014df105553444d': 'Cardano',
  // Circle xReserve USDCx
  '1f3aec8bfe7ea4fe14c5f121e2a92e301afe414147860d557cac7e34.5553444378': 'Cardano',
}

/**
 * Check if an x402 accepts entry targets Cardano (cardano:* network or lovelace/ADA asset).
 * @param {object} entry
 * @returns {boolean}
 */
export function isCardanoEntry(entry) {
  return (typeof entry?.network === 'string' && entry.network.startsWith('cardano:')) ||
         (typeof entry?.asset === 'string' && ['lovelace', 'ada'].includes(entry.asset.toLowerCase()))
}

/**
 * Check if a Cardano Shelley mainnet address is valid Bech32 format (`addr1...`).
 * Rejects testnet (`addr_test1...`) and non-Bech32 characters. Checksum is not verified.
 * @param {string} address
 * @returns {boolean}
 */
export function isValidCardanoAddress(address) {
  if (!address || typeof address !== 'string') return false
  return /^addr1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{53,108}$/.test(address)
}

/**
 * Validate a Cardano asset (native lovelace/ADA or `<56-hex policyId>[.<even hex assetName <=32B>]`).
 * @param {string} asset
 * @returns {{ valid: boolean, known: boolean, chain: string|null }}
 */
function validateCardanoAsset(asset) {
  if (!asset || typeof asset !== 'string') return { valid: false, known: false, chain: null }
  const lower = asset.toLowerCase()
  if (lower === 'lovelace' || lower === 'ada') {
    return { valid: true, known: true, chain: 'Cardano' }
  }
  if (!/^[0-9a-fA-F]{56}(?:\.(?:[0-9a-fA-F]{2}){0,32})?$/.test(asset)) {
    return { valid: false, known: false, chain: null }
  }
  const chain = KNOWN_CARDANO_ASSETS[lower] || null
  return { valid: true, known: !!chain, chain }
}

/**
 * Parse the PAYMENT-REQUIRED header from an x402 402 response.
 * The header value is a base64-encoded JSON string.
 *
 * @param {string|null} headerValue - Raw header value (base64-encoded JSON)
 * @returns {{ valid: boolean, accepts: Array|null, error: string|null, raw: object|null }}
 */
export function parsePaymentRequired(headerValue) {
  if (!headerValue) {
    return { valid: false, accepts: null, error: 'missing PAYMENT-REQUIRED header', raw: null }
  }

  let decoded
  try {
    decoded = Buffer.from(headerValue, 'base64').toString('utf-8')
  } catch {
    return { valid: false, accepts: null, error: 'invalid base64 encoding', raw: null }
  }

  let parsed
  try {
    parsed = JSON.parse(decoded)
  } catch {
    return { valid: false, accepts: null, error: 'invalid JSON in decoded payload', raw: null }
  }

  if (!parsed || typeof parsed !== 'object') {
    return { valid: false, accepts: null, error: 'decoded payload is not an object', raw: parsed }
  }

  const accepts = parsed.accepts
  if (!Array.isArray(accepts) || accepts.length === 0) {
    return { valid: false, accepts: null, error: 'missing or empty accepts array', raw: parsed }
  }

  return { valid: true, accepts, error: null, raw: parsed }
}

/**
 * Parse a V1 x402 response body containing payment requirements.
 * V1 endpoints put payment data in the response body (not headers).
 * Body format: {x402Version: 1, accepts: [{scheme, network, maxAmountRequired, ...}]}
 *
 * @param {string} bodyText - Raw response body text (should be JSON)
 * @returns {{ valid: boolean, accepts: Array|null, error: string|null, raw: object|null }}
 */
export function parsePaymentRequiredBody(bodyText) {
  if (!bodyText || typeof bodyText !== 'string') {
    return { valid: false, accepts: null, error: 'empty or non-string body', raw: null }
  }

  // Limit to 64KB to prevent memory issues
  if (bodyText.length > 65536) {
    return { valid: false, accepts: null, error: 'body exceeds 64KB limit', raw: null }
  }

  let parsed
  try {
    parsed = JSON.parse(bodyText)
  } catch {
    return { valid: false, accepts: null, error: 'body is not valid JSON', raw: null }
  }

  if (!parsed || typeof parsed !== 'object') {
    return { valid: false, accepts: null, error: 'body is not a JSON object', raw: parsed }
  }

  const accepts = parsed.accepts
  if (!Array.isArray(accepts) || accepts.length === 0) {
    return { valid: false, accepts: null, error: 'missing or empty accepts array in body', raw: parsed }
  }

  return { valid: true, accepts, error: null, raw: parsed }
}

/**
 * Check if an EVM address (0x-prefixed, 40 hex chars) is valid format.
 * @param {string} address
 * @returns {boolean}
 */
export function isValidEvmAddress(address) {
  if (!address || typeof address !== 'string') return false
  return /^0x[0-9a-fA-F]{40}$/.test(address)
}

/**
 * Check if a Solana address is valid format (base58, 32-44 chars).
 * @param {string} address
 * @returns {boolean}
 */
export function isValidSolanaAddress(address) {
  if (!address || typeof address !== 'string') return false
  // Solana addresses are base58 encoded, 32-44 characters
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)
}

/**
 * Check if an asset address is structurally valid (EVM or Solana).
 * @param {string} address
 * @returns {boolean}
 */
export function isValidAssetAddress(address) {
  return isValidEvmAddress(address) || isValidSolanaAddress(address)
}

/**
 * Check if a payment address (payTo) is structurally valid.
 * @param {string} address
 * @returns {boolean}
 */
export function isValidPaymentAddress(address) {
  return isValidEvmAddress(address) || isValidSolanaAddress(address)
}

/**
 * Check if the asset address is a known USDC contract/mint.
 * @param {string} address
 * @param {string} [network]
 * @returns {{ known: boolean, chain: string|null }}
 */
export function isKnownUSDC(address, network) {
  if (!address || typeof address !== 'string') return { known: false, chain: null }
  if (network != null && typeof network !== 'string') return { known: false, chain: null }
  if (isSolanaNetwork(network)) {
    if (SOLANA_MAINNET_NETWORKS.has(network) && address === SOLANA_MAINNET_USDC_MINT) {
      return { known: true, chain: 'Solana' }
    }
    return { known: false, chain: null }
  }
  const chain = KNOWN_USDC.get(address.toLowerCase()) || null
  return { known: !!chain, chain }
}

/**
 * Extract the facilitator URL from an accepts entry.
 * @param {object} entry - An accepts array entry
 * @returns {string|null}
 */
export function extractFacilitatorUrl(entry) {
  if (!entry) return null

  // x402 spec: facilitatorData.facilitatorUrl or extra.facilitatorUrl
  if (entry.extra?.facilitatorUrl) return entry.extra.facilitatorUrl

  // Some implementations nest under facilitatorData
  if (entry.facilitatorData) {
    if (typeof entry.facilitatorData === 'string') {
      // Some embed a URL directly
      try {
        const parsed = JSON.parse(entry.facilitatorData)
        if (parsed?.facilitatorUrl) return parsed.facilitatorUrl
      } catch {
        // Not JSON — might be the URL itself
        if (entry.facilitatorData.startsWith('http')) return entry.facilitatorData
      }
    } else if (entry.facilitatorData.facilitatorUrl) {
      return entry.facilitatorData.facilitatorUrl
    }
  }

  return null
}

/**
 * Validate all payment requirements from a parsed PAYMENT-REQUIRED payload.
 * Checks structural validity of each accepts entry.
 *
 * @param {Array} accepts - The accepts array from parsePaymentRequired
 * @returns {{ valid: boolean, assetKnown: boolean, entries: Array, facilitatorUrls: string[] }}
 */
export function validatePaymentRequirements(accepts) {
  if (!Array.isArray(accepts) || accepts.length === 0) {
    return { valid: false, assetKnown: false, entries: [], facilitatorUrls: [] }
  }

  const entries = []
  const facilitatorUrls = []
  let anyValid = false
  let anyAssetKnown = false

  for (const entry of accepts) {
    const result = {
      hasPayTo: false,
      payToValid: false,
      hasAsset: false,
      assetValid: false,
      assetKnown: false,
      assetChain: null,
      hasNetwork: false,
      hasAmount: false,
      facilitatorUrl: null,
      valid: false,
    }

    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      entries.push(result)
      continue
    }

    // Lightning x402: validate BOLT11 invoice instead of address formats
    if (isLightningEntry(entry)) {
      result.hasPayTo = !!entry.payTo
      result.payToValid = entry.payTo === 'anonymous'
      result.hasAsset = true
      result.assetValid = true
      const nativeCheck = isKnownNativeAsset(entry.asset)
      result.assetKnown = nativeCheck.known
      result.assetChain = nativeCheck.chain
      if (nativeCheck.known) anyAssetKnown = true
      if (entry.network) result.hasNetwork = true
      const invoice = entry.extra?.invoice
      if (invoice && isValidInvoice(invoice)) {
        result.hasAmount = true
      }
      result.facilitatorUrl = extractFacilitatorUrl(entry)
      if (result.facilitatorUrl) facilitatorUrls.push(result.facilitatorUrl)
      result.valid = result.hasPayTo && result.payToValid && result.hasAsset && result.assetValid && result.hasAmount
      if (result.valid) anyValid = true
      entries.push(result)
      continue
    }

    // Nano x402: XNO on a nano: network, payTo must be a Nano address
    if (isNanoEntry(entry)) {
      result.hasPayTo = !!entry.payTo
      result.payToValid = isValidNanoAddress(entry.payTo)
      result.hasAsset = true
      result.assetValid = true
      const nativeCheck = isKnownNativeAsset(entry.asset)
      result.assetKnown = nativeCheck.known
      result.assetChain = nativeCheck.chain
      if (nativeCheck.known) anyAssetKnown = true
      if (entry.network) result.hasNetwork = true
      const networkValid = NANO_NETWORKS.has(entry.network)
      if ((entry.maxAmountRequired != null && entry.maxAmountRequired !== '') ||
          (entry.amount != null && entry.amount !== '')) {
        result.hasAmount = true
      }
      result.facilitatorUrl = extractFacilitatorUrl(entry)
      if (result.facilitatorUrl) facilitatorUrls.push(result.facilitatorUrl)
      result.valid = result.hasPayTo && result.payToValid && result.hasAsset && result.assetValid && networkValid && result.hasAmount
      if (result.valid) anyValid = true
      entries.push(result)
      continue
    }

    // XRPL x402: native XRP or issued currency (with valid extra.issuer) on xrpl:0
    if (isXrplEntry(entry)) {
      result.hasPayTo = !!entry.payTo
      result.payToValid = isValidXrplAddress(entry.payTo)
      if (entry.asset) {
        result.hasAsset = true
        const assetCheck = validateXrplAsset(entry.asset, entry.extra)
        result.assetValid = assetCheck.valid
        result.assetKnown = assetCheck.known
        result.assetChain = assetCheck.chain
      }
      if (entry.network) result.hasNetwork = true
      const networkValid = XRPL_NETWORKS.has(entry.network)
      if ((entry.maxAmountRequired != null && entry.maxAmountRequired !== '') ||
          (entry.amount != null && entry.amount !== '')) {
        result.hasAmount = true
      }
      result.facilitatorUrl = extractFacilitatorUrl(entry)
      if (result.facilitatorUrl) facilitatorUrls.push(result.facilitatorUrl)
      result.valid = result.hasPayTo && result.payToValid && result.hasAsset && result.assetValid && networkValid && result.hasAmount
      if (result.valid) {
        anyValid = true
        if (result.assetKnown) anyAssetKnown = true
      }
      entries.push(result)
      continue
    }

    // Cardano x402: native lovelace/ADA or policyId[.assetNameHex] on cardano:mainnet
    if (isCardanoEntry(entry)) {
      result.hasPayTo = !!entry.payTo
      result.payToValid = isValidCardanoAddress(entry.payTo)
      if (entry.asset) {
        result.hasAsset = true
        const assetCheck = validateCardanoAsset(entry.asset)
        result.assetValid = assetCheck.valid
        result.assetKnown = assetCheck.known
        result.assetChain = assetCheck.chain
      }
      if (entry.network) result.hasNetwork = true
      const networkValid = CARDANO_NETWORKS.has(entry.network)
      if ((entry.maxAmountRequired != null && entry.maxAmountRequired !== '') ||
          (entry.amount != null && entry.amount !== '')) {
        result.hasAmount = true
      }
      result.facilitatorUrl = extractFacilitatorUrl(entry)
      if (result.facilitatorUrl) facilitatorUrls.push(result.facilitatorUrl)
      result.valid = result.hasPayTo && result.payToValid && result.hasAsset && result.assetValid && networkValid && result.hasAmount
      if (result.valid) {
        anyValid = true
        if (result.assetKnown) anyAssetKnown = true
      }
      entries.push(result)
      continue
    }

    const solanaNetwork = isSolanaNetwork(entry.network)

    // payTo (required)
    if (entry.payTo) {
      result.hasPayTo = true
      result.payToValid = solanaNetwork ? isValidSolanaAddress(entry.payTo) : isValidPaymentAddress(entry.payTo)
    }

    // asset (required — the token contract address)
    if (entry.asset) {
      result.hasAsset = true
      result.assetValid = solanaNetwork ? isValidSolanaAddress(entry.asset) : isValidAssetAddress(entry.asset)
      const usdcCheck = isKnownUSDC(entry.asset, entry.network)
      result.assetKnown = usdcCheck.known
      result.assetChain = usdcCheck.chain
    }

    // network (optional but expected — CAIP-2 chain ID)
    if (entry.network) {
      result.hasNetwork = true
    }

    // amount (V2) or maxAmountRequired (V1) — the price
    if ((entry.maxAmountRequired != null && entry.maxAmountRequired !== '') ||
        (entry.amount != null && entry.amount !== '')) {
      result.hasAmount = true
    }

    // facilitator URL
    result.facilitatorUrl = extractFacilitatorUrl(entry)
    if (result.facilitatorUrl) {
      facilitatorUrls.push(result.facilitatorUrl)
    }

    // An entry is valid if it has payTo + asset + amount
    result.valid = result.hasPayTo && result.payToValid && result.hasAsset && result.assetValid && result.hasAmount
    if (result.valid) {
      anyValid = true
      if (result.assetKnown) anyAssetKnown = true
    }

    entries.push(result)
  }

  return {
    valid: anyValid,
    assetKnown: anyAssetKnown,
    entries,
    facilitatorUrls: [...new Set(facilitatorUrls)],
  }
}
