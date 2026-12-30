import { randomUUID } from 'crypto'
import { normalizeUrl } from '../services/url-normalize.js'
import { categorize } from './l402apps-utils.js'

const CATEGORY_MAP = {
  ai: 'ai/llm',
  blockchain: 'blockchain',
  data: 'data',
  search: 'search',
  web: 'web-scraping',
  compute: 'compute',
  media: 'media',
  social: 'social',
  storage: 'storage',
}

const NETWORK_MAP = {
  tempo: 'Tempo',
  stripe: 'Stripe',
  lightning: 'Lightning',
  kaspa: 'Kaspa',
}

const USD_PEGGED_ASSETS = new Set(['USD', 'USDC', 'USDT', 'USDC.E', 'PATHUSD', 'OUSD'])

/**
 * Map MPP categories array to internal category string.
 * Uses first category from the array. Falls back to 'uncategorized'.
 */
export function mapMppCategory(categories) {
  if (!categories || categories.length === 0) return 'uncategorized'
  const first = categories[0]
  return CATEGORY_MAP[first] || first
}

/**
 * Parse MPP currency address or ticker to asset name.
 */
export function parseMppCurrency(currencyAddress) {
  if (!currencyAddress) return 'USDC'
  const trimmed = String(currencyAddress).trim()
  const lower = trimmed.toLowerCase()
  // Known: 0x20c000000000000000000000b9537d11c60e8b50 = USDC on Tempo
  if (lower === '0x20c000000000000000000000b9537d11c60e8b50') return 'USDC'
  // Known: 0x20c0000000000000000000006a37da5c996874be = OUSD (Open USD) on Tempo
  if (lower === '0x20c0000000000000000000006a37da5c996874be') return 'OUSD'
  // Known: 0x833589fcd6edb6e08f4c7c32d4f71b54bda02913 = USDC on Base
  if (lower === '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913') return 'USDC'
  // Stripe services use 'usd' string instead of contract address
  if (lower === 'usd') return 'USD'
  if (lower === 'kas') return 'KAS'
  if (!lower.startsWith('0x')) {
    return /^[A-Za-z]+$/.test(trimmed) ? trimmed.toUpperCase() : trimmed
  }
  console.warn(`[mpp] Unknown currency address: ${currencyAddress}`)
  return 'USDC'
}

/**
 * Normalize an MPP service + endpoint into our services table schema.
 * Returns null for free endpoints (payment: null).
 */
export function normalizeMppEndpoint(service, endpoint) {
  if (!endpoint.payment) return null
  if (!service.url) throw new Error('missing service URL')

  const payment = endpoint.payment
  const paymentAsset = parseMppCurrency(payment.currency)
  const isUsdPegged = USD_PEGGED_ASSETS.has(paymentAsset.toUpperCase())
  const decimals = payment.decimals || 6
  const priceUsd = payment.dynamic || !isUsdPegged
    ? null
    : parseFloat(payment.amount) / Math.pow(10, decimals)
  const methodDetailsNetwork =
    typeof payment.methodDetails?.network === 'string' && payment.methodDetails.network.trim()
      ? payment.methodDetails.network.trim()
      : null

  const fullUrl = normalizeUrl(`${service.serviceUrl || service.url}${endpoint.path}`)
  const category = mapMppCategory(service.categories)
  const finalCategory = category === 'uncategorized'
    ? categorize({ description: service.description || endpoint.description || '' })
    : category

  return {
    id: randomUUID(),
    name: `${service.name}: ${endpoint.description || endpoint.path}`,
    description: endpoint.description || service.description || null,
    url: fullUrl,
    price_usd: priceUsd,
    payment_asset: paymentAsset,
    payment_network: methodDetailsNetwork || NETWORK_MAP[payment.method] || payment.method,
    category: finalCategory,
    provider: service.provider?.name || service.name,
    source_id: `${service.id}:${endpoint.path}`,
    http_method: endpoint.method,
    probe_body: endpoint.method === 'POST' ? '{}' : null,
  }
}
