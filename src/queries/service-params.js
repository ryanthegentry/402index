// Zero-dependency shared service query parameter constants and validation helpers.
// Imported by src/queries/services.js, src/openapi.js, src/views/api-docs.js,
// src/services/webhooks.js, and src/services/domain-verify.js
// without triggering database initialization.

export const API_COLUMN_LIST = Object.freeze([
  'id',
  'name',
  'description',
  'url',
  'protocol',
  'price_sats',
  'price_usd',
  'payment_asset',
  'payment_network',
  'category',
  'provider',
  'source',
  'featured',
  'health_status',
  'probe_status',
  'uptime_30d',
  'latency_p50_ms',
  'last_checked',
  'registered_at',
  'http_method',
  'reliability_score',
  'x402_payment_valid',
  'domain_verified',
  'x402_facilitator_reachable',
  'x402_asset_known',
  'l402_compliant',
  'l402_degrade_reason',
  'l402_format',
  'lnget_compatible',
])

export const PUBLIC_DETAIL_EXTRA_COLUMN_LIST = Object.freeze([
  'input_schema',
  'output_schema',
  'agent_spec_url',
  'verified',
  'resale_tier',
  'mpp_intent',
  'privacy_tier',
])

export const PUBLIC_DETAIL_COLUMN_LIST = Object.freeze([
  ...API_COLUMN_LIST,
  ...PUBLIC_DETAIL_EXTRA_COLUMN_LIST,
])

export const API_COLUMNS = API_COLUMN_LIST.join(', ')
export const PUBLIC_DETAIL_EXTRA_COLUMNS = PUBLIC_DETAIL_EXTRA_COLUMN_LIST.join(', ')
export const PUBLIC_DETAIL_COLUMNS = PUBLIC_DETAIL_COLUMN_LIST.join(', ')

/**
 * Project a service row/object onto the canonical public detail allowlist
 * (PUBLIC_DETAIL_COLUMN_LIST) plus any caller-specified extraFields.
 * Returns null/undefined unchanged, returns null for primitives or arrays,
 * copies only own properties (preserving own null values, omitting absent keys),
 * and never mutates the input object.
 */
export function sanitizePublicService(row, { extraFields = [] } = {}) {
  if (row == null) return row
  if (typeof row !== 'object' || Array.isArray(row)) return null

  const sanitized = {}
  for (const key of PUBLIC_DETAIL_COLUMN_LIST) {
    if (Object.prototype.hasOwnProperty.call(row, key)) {
      sanitized[key] = row[key]
    }
  }
  if (Array.isArray(extraFields)) {
    for (const key of extraFields) {
      if (typeof key === 'string' && key.length > 0 && key !== '__proto__' && Object.prototype.hasOwnProperty.call(row, key)) {
        sanitized[key] = row[key]
      }
    }
  }
  return sanitized
}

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

export const DEFAULT_SORT_ORDER = {
  name: 'ASC',
  price: 'ASC',
  latency: 'ASC',
  uptime: 'DESC',
  reliability: 'DESC',
  registered_at: 'DESC',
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
  'privacy_tier',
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

export const DEFAULT_MAX_SERVICES_OFFSET = 10_000

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HTTP_URL_PREFIX_RE = /^https?:\/\//i
const RFC1123_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const HOSTNAME_TLD_RE = /^[a-z]{2,24}$/
const NON_HOSTNAME_EXTENSIONS = new Set([
  'js', 'mjs', 'cjs', 'ts', 'mts', 'cts', 'jsx', 'tsx',
  'py', 'go', 'rs', 'rb', 'php', 'java', 'cpp', 'swift', 'kt', 'vue', 'svelte',
  'md', 'json', 'yaml', 'yml', 'toml', 'proto', 'graphql', 'sql', 'css', 'html', 'xml', 'csv',
  'pdf', 'docx', 'xlsx', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'txt', 'log', 'sh', 'env',
  'sol', 'wasm', 'tf', 'parquet', 'gguf', 'onnx', 'zip', 'tar', 'gz', 'mp3', 'mp4', 'wav',
])

// Replicates SQLite's default NOCASE collation: folds only ASCII A-Z → a-z.
// Non-ASCII characters (accented letters, etc.) are left untouched, matching
// SQLite NOCASE which is accent-sensitive. Used in JS comparisons to stay
// consistent with the SQL LIKE path.
export const asciiLower = (s) => s.replace(/[A-Z]/g, c => c.toLowerCase())

/**
 * Classify a search query string into a literal identifier shape ('uuid' | 'url' | 'hostname')
 * or free text ('text'). Used to bypass semantic/vec0 search on literal identifiers and select
 * indexed SQL fast paths.
 */
export function classifyQueryShape(q) {
  if (typeof q !== 'string') return { kind: 'text', trimmed: '' }
  const trimmed = q.normalize('NFC').trim()
  if (!trimmed || trimmed === '*' || /\s/.test(trimmed)) {
    return { kind: 'text', trimmed }
  }

  if (UUID_RE.test(trimmed)) {
    return { kind: 'uuid', trimmed, uuid: trimmed.toLowerCase() }
  }

  if (HTTP_URL_PREFIX_RE.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname.length > 0) {
        return { kind: 'url', trimmed, hostname: parsed.hostname.toLowerCase() }
      }
    } catch {
      return { kind: 'text', trimmed }
    }
    return { kind: 'text', trimmed }
  }

  const host = trimmed.toLowerCase()
  if (host.length <= 253 && host.includes('.')) {
    const labels = host.split('.')
    if (labels.length >= 2) {
      const tld = labels[labels.length - 1]
      if (
        HOSTNAME_TLD_RE.test(tld) &&
        !NON_HOSTNAME_EXTENSIONS.has(tld) &&
        labels.every((label) => RFC1123_LABEL_RE.test(label))
      ) {
        return { kind: 'hostname', trimmed, hostname: host }
      }
    }
  }

  return { kind: 'text', trimmed }
}

export function resolveMaxServicesOffset(env = process.env) {
  const raw = env === process.env ? process.env.MAX_SERVICES_OFFSET : env?.MAX_SERVICES_OFFSET
  if (raw === undefined || raw === null || typeof raw === 'boolean') return DEFAULT_MAX_SERVICES_OFFSET
  const trimmed = String(raw).trim()
  if (trimmed === '') return DEFAULT_MAX_SERVICES_OFFSET
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_MAX_SERVICES_OFFSET
  return Math.trunc(parsed)
}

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
