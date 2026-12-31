// Zero-dependency shared service query parameter constants and validation helpers.
// Imported by src/queries/services.js, src/openapi.js, and src/views/api-docs.js
// without triggering database initialization.

export const VALID_SOURCE = new Set([
  'bazaar',
  'curated',
  'discovery',
  'exclusive',
  'l402apps',
  'l402directory',
  'mpp',
  'mppscan',
  'protocol-change',
  'satring',
  'self-registered',
  'sponge',
  'well-known',
])

export const SORT_COLUMNS = {
  name: 'name',
  price: 'price_usd',
  latency: 'latency_p50_ms',
  uptime: 'uptime_30d',
  reliability: 'reliability_score',
  registered_at: 'registered_at',
}

export const SUPPORTED_SERVICE_QUERY_PARAMS = new Set([
  'category',
  'cursor',
  'exclude_templates',
  'featured',
  'health',
  'health_status',
  'l402',
  'l402_compliant',
  'l402_format',
  'limit',
  'lnget_compatible',
  'max_price_usd',
  'offset',
  'order',
  'payment_asset',
  'payment_valid',
  'probe_status',
  'protocol',
  'q',
  'quarantined',
  'search',
  'sort',
  'source',
  'verified',
])

const NON_FILTER_QUERY_PARAMS = new Set(['limit', 'offset', 'l402', 'cursor'])

/**
 * Inspect Object.keys(query) and return a deterministically sorted list of
 * query parameter names not in SUPPORTED_SERVICE_QUERY_PARAMS.
 */
export function findUnsupportedServiceQueryParams(query) {
  if (!query || typeof query !== 'object') return []
  return Object.keys(query)
    .filter((key) => !SUPPORTED_SERVICE_QUERY_PARAMS.has(key))
    .sort()
}

/**
 * Return a fresh object containing only public filter parameters from query
 * (present in SUPPORTED_SERVICE_QUERY_PARAMS, excluding limit, offset, and l402).
 * Strips l402, unknown keys, prototype keys, and _-prefixed internal planner flags.
 */
export function pickPublicServiceFilters(query) {
  const out = {}
  if (!query || typeof query !== 'object') return out
  for (const key of Object.keys(query)) {
    if (SUPPORTED_SERVICE_QUERY_PARAMS.has(key) && !NON_FILTER_QUERY_PARAMS.has(key)) {
      out[key] = query[key]
    }
  }
  return out
}
