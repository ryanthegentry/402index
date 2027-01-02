import { ACTIVE, LISTED } from '../services/visibility.js'
import { extractHostname, normalizeUrl } from '../services/url-normalize.js'
import { normalizeCapabilitySlug } from '../graph/rank.js'
import {
  isGraphSearchEnabled,
  getReadableGraphStore,
  sanitizeGraphError,
  computeSupplyTier,
} from '../graph/sync.js'
import {
  MAX_DISCOVERY_CACHE_QUERY_LENGTH,
  resolveDiscoveryCacheTtlMs,
  buildDiscoveryCacheKey,
  getOrComputeDiscoveryCache,
  getDiscoveryCacheGeneration,
  clearDiscoveryCache,
} from './discovery-cache.js'

export { isGraphSearchEnabled, clearDiscoveryCache }

const HYDRATION_COLUMNS =
  'id, name, description, url, protocol, category, provider, source, health_status, http_method, price_usd, price_sats, payment_asset, payment_network, latency_p50_ms, reliability_score, featured, domain_verified, verified, is_template, is_demo, x402_payment_valid, lnget_compatible, hostname'

const SERVICE_COLUMNS_CACHE = new WeakMap()
const FALLBACK_EDGES_COLUMNS_CACHE = new WeakMap()
const TABLE_EXISTENCE_CACHE = new WeakMap()
const DISTINCT_CATEGORIES_CACHE = new WeakMap()
const DISTINCT_CAPABILITY_SLUGS_CACHE = new WeakMap()
const MAX_REBUILDING_CACHE_TTL_MS = 30_000
const MAX_DISTINCT_CACHE_TTL_MS = 30_000

export function getServiceColumnSet(database) {
  let cols = SERVICE_COLUMNS_CACHE.get(database)
  if (!cols) {
    try {
      cols = new Set(database.prepare('PRAGMA table_info(services)').all().map((c) => c.name))
    } catch {
      cols = new Set()
    }
    SERVICE_COLUMNS_CACHE.set(database, cols)
  }
  return cols
}

function getFallbackEdgesColumnSet(database) {
  let cols = FALLBACK_EDGES_COLUMNS_CACHE.get(database)
  if (!cols) {
    try {
      cols = new Set(database.prepare('PRAGMA table_info(fallback_edges)').all().map((c) => c.name))
    } catch {
      cols = new Set()
    }
    FALLBACK_EDGES_COLUMNS_CACHE.set(database, cols)
  }
  return cols
}

const MAX_INPUT_SCHEMA_BYTES = 32 * 1024

function parseBoundedInputSchema(raw) {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed || Buffer.byteLength(trimmed, 'utf8') > MAX_INPUT_SCHEMA_BYTES) return null
    try {
      const parsed = JSON.parse(trimmed)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
    } catch {
      return null
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    try {
      return Buffer.byteLength(JSON.stringify(raw), 'utf8') <= MAX_INPUT_SCHEMA_BYTES ? raw : null
    } catch {
      return null
    }
  }
  return null
}

function getHydrationColumns(database) {
  const cols = getServiceColumnSet(database)
  const extra = []
  if (cols.has('supply_tier')) extra.push('supply_tier')
  if (cols.has('resale_tier')) extra.push('resale_tier')
  if (cols.has('mpp_intent')) extra.push('mpp_intent')
  if (cols.has('privacy_tier')) extra.push('privacy_tier')
  if (cols.has('wrapper_slug')) extra.push('wrapper_slug')
  if (cols.has('status')) extra.push('status')
  if (cols.has('input_schema')) extra.push('input_schema')
  return extra.length > 0 ? `${HYDRATION_COLUMNS}, ${extra.join(', ')}` : HYDRATION_COLUMNS
}

const INVALID_PROTOCOL = Symbol('INVALID_PROTOCOL')
const ALLOWED_PRIVACY_TIERS = new Set(['green', 'yellow', 'red'])
const ALLOWED_DEGRADED_REASONS = new Set([
  'graph-disabled',
  'graph-unavailable',
  'graph-rebuilding',
  'graph-error',
])

export function parsePrivacyTierFilter(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: null }
  const s = scalarParam(raw)?.trim().toLowerCase()
  if (!s) return { ok: true, value: null }
  if (!ALLOWED_PRIVACY_TIERS.has(s)) return { ok: false, value: null }
  return { ok: true, value: s }
}

export function privacyTierAllowedValues(tier) {
  if (tier === 'green') return ['green']
  if (tier === 'yellow') return ['green', 'yellow']
  if (tier === 'red') return ['green', 'yellow', 'red']
  return []
}

function chunkArray(arr, size = SQLITE_IN_CHUNK_SIZE) {
  const chunks = []
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size))
  }
  return chunks
}

function fetchPrivacyTierMatchingIds(database, privacyTier) {
  if (!privacyTier) return null
  if (!getServiceColumnSet(database).has('privacy_tier')) return []
  const allowed = privacyTierAllowedValues(privacyTier)
  if (allowed.length === 0) return []
  const placeholders = allowed.map(() => '?').join(', ')
  return database
    .prepare(`SELECT id FROM services WHERE privacy_tier IN (${placeholders}) AND ${LISTED}`)
    .pluck()
    .all(...allowed)
}

// ─── Input & Normalization Helpers ───────────────────────────────────────────

export function scalarParam(val) {
  const raw = Array.isArray(val) ? val[0] : val
  if (raw === undefined || raw === null) return undefined
  return String(raw)
}

export function parseBoolFlag(val) {
  if (val === true || val === 1) return true
  const s = scalarParam(val)?.trim().toLowerCase()
  return s === 'true' || s === '1'
}

export function parseNonNegativeFloat(val) {
  if (val === undefined || val === null) return null
  if (typeof val === 'number') {
    return Number.isFinite(val) && val >= 0 ? val : null
  }
  const s = scalarParam(val)?.trim()
  if (!s) return null
  const n = Number(s)
  return Number.isFinite(n) && n >= 0 ? n : null
}

export function parseReliability(val) {
  if (val === undefined || val === null) return null
  if (typeof val === 'number') {
    return Number.isFinite(val) ? Math.min(100, Math.max(0, val)) : null
  }
  const s = scalarParam(val)?.trim()
  if (!s) return null
  const n = Number(s)
  return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : null
}

export function parseClampedLimit(val, defaultVal, minVal, maxVal) {
  const s = scalarParam(val)
  const parsed = parseInt(s, 10)
  return Math.min(maxVal, Math.max(minVal, Number.isNaN(parsed) ? defaultVal : parsed))
}

export function canonicalizeProtocol(raw) {
  const s = scalarParam(raw)?.trim()
  if (!s) return null
  switch (s.toLowerCase()) {
    case 'l402': return 'L402'
    case 'x402': return 'x402'
    case 'mpp': return 'MPP'
    case 'both': return 'both'
    default: return INVALID_PROTOCOL
  }
}

export function protocolToRails(protocol) {
  if (protocol === 'both') return ['L402', 'x402']
  if (typeof protocol === 'string' && protocol.trim()) return [protocol.trim()]
  return []
}

function escapeLike(str) {
  return str.replace(/[%_\\]/g, '\\$&')
}

function sanitizeDegradedReason(reason) {
  if (reason === null || reason === undefined) return null
  return ALLOWED_DEGRADED_REASONS.has(reason) ? reason : 'graph-unavailable'
}

export function hasTable(database, tableName) {
  if (!database || (typeof database !== 'object' && typeof database !== 'function')) return false
  let cache = TABLE_EXISTENCE_CACHE.get(database)
  if (!cache) {
    cache = new Map()
    TABLE_EXISTENCE_CACHE.set(database, cache)
  }
  if (cache.has(tableName)) {
    return cache.get(tableName)
  }
  try {
    const exists = Boolean(
      database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName)
    )
    cache.set(tableName, exists)
    return exists
  } catch {
    return false
  }
}

function resolveGraphReader(graphStore, env = process.env) {
  if (graphStore === null) {
    return {
      store: null,
      reason: isGraphSearchEnabled(env) ? 'graph-unavailable' : 'graph-disabled',
    }
  }
  if (graphStore !== undefined) {
    if (graphStore && !graphStore.closed) {
      return { store: graphStore, reason: null }
    }
    return { store: null, reason: 'graph-unavailable' }
  }
  if (!isGraphSearchEnabled(env)) {
    return { store: null, reason: 'graph-disabled' }
  }
  const readable = getReadableGraphStore(env)
  return {
    store: readable.store,
    reason: sanitizeDegradedReason(readable.reason),
  }
}

// ─── Authority Prior, Outcomes & Ranking Comparator ──────────────────────────

function fallbackAuthorityPrior(row) {
  if (row.is_template === 1 || row.is_demo === 1) return 0.08
  let base
  switch (row.health_status) {
    case 'healthy': base = 0.55; break
    case 'unknown': base = 0.44; break
    case 'degraded': base = 0.36; break
    case 'down': base = 0.28; break
    default: base = 0.44
  }
  if (row.domain_verified === 1) base += 0.08
  if (row.featured === 1) base += 0.05
  return Math.min(1, Math.max(0, base))
}

function buildOutcomeStats(raw) {
  const outcomesCount = Math.max(0, Number(raw?.outcomes_count) || 0)
  const deliveredCount = Math.max(0, Number(raw?.delivered_count) || 0)
  const lossSats = Math.max(0, Number(raw?.loss_sats) || 0)
  const deliveryRate = outcomesCount > 0 ? deliveredCount / outcomesCount : null
  const deliveryVerified = Boolean(
    outcomesCount > 0 && deliveredCount > 0 && lossSats === 0 && deliveryRate >= 0.5
  )
  return {
    outcomes_count: outcomesCount,
    delivered_count: deliveredCount,
    delivery_rate: deliveryRate,
    delivery_verified: deliveryVerified,
    loss_sats: lossSats,
  }
}

function outcomeTier(item) {
  if (item.delivery_verified) return 0
  if ((item.outcomes_count || 0) === 0) return 1
  return 2
}

function compareNullableAsc(a, b) {
  const aNull = a === null || a === undefined || !Number.isFinite(Number(a))
  const bNull = b === null || b === undefined || !Number.isFinite(Number(b))
  if (aNull && bNull) return 0
  if (aNull) return 1
  if (bNull) return -1
  return Number(a) - Number(b)
}

export function compareRankedCandidates(a, b) {
  const tierDiff = outcomeTier(a) - outcomeTier(b)
  if (tierDiff !== 0) return tierDiff

  const authDiff = (Number(b.authority_score) || 0) - (Number(a.authority_score) || 0)
  if (authDiff !== 0) return authDiff

  const latDiff = compareNullableAsc(a.latency_p50_ms, b.latency_p50_ms)
  if (latDiff !== 0) return latDiff

  const priceDiff = compareNullableAsc(a.price_usd, b.price_usd)
  if (priceDiff !== 0) return priceDiff

  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

export function matchesCapabilityQuery(slug, q) {
  const normSlug = normalizeCapabilitySlug(slug)
  const qSlug = normalizeCapabilitySlug(q)
  if (!normSlug || !qSlug) return false
  if (normSlug === qSlug) return true
  if (qSlug.length < 2) return false
  const slugTokens = new Set(normSlug.split('-'))
  const qTokens = qSlug.split('-').filter(Boolean)
  return qTokens.length > 0 && qTokens.every((tok) => slugTokens.has(tok))
}

export function computeQueryRelevanceTier(item, q) {
  const qLower = q.toLowerCase()
  const isCurated = item.supply_tier === 'tier1_curated'
  const capMatch =
    (Array.isArray(item.capabilities) && item.capabilities.some((slug) => matchesCapabilityQuery(slug, q))) ||
    matchesCapabilityQuery(item.category, q)
  const nameMatch = typeof item.name === 'string' && item.name.toLowerCase().includes(qLower)
  const providerMatch = typeof item.provider === 'string' && item.provider.toLowerCase().includes(qLower)
  const descMatch = typeof item.description === 'string' && item.description.toLowerCase().includes(qLower)
  const urlMatch = typeof item.url === 'string' && item.url.toLowerCase().includes(qLower)

  if (isCurated && (capMatch || nameMatch || providerMatch)) return 0
  if (capMatch || (isCurated && (descMatch || urlMatch))) return 1
  if (nameMatch || providerMatch) return 2
  if (descMatch) return 3
  if (urlMatch) return 4
  return 5
}

function rankDiscoveryCandidates(formatted, q) {
  if (!q) {
    formatted.sort(compareRankedCandidates)
    return formatted
  }
  const wrapped = formatted.map((item) => ({
    item,
    relevanceTier: computeQueryRelevanceTier(item, q),
  }))
  wrapped.sort((a, b) => {
    const aFailing = outcomeTier(a.item) === 2 ? 1 : 0
    const bFailing = outcomeTier(b.item) === 2 ? 1 : 0
    if (aFailing !== bFailing) return aFailing - bFailing
    if (a.relevanceTier !== b.relevanceTier) return a.relevanceTier - b.relevanceTier
    return compareRankedCandidates(a.item, b.item)
  })
  return wrapped.map((w) => w.item)
}

function isCacheableDiscoveryResult(result) {
  return result?.degraded_reason !== 'graph-error'
}

// ─── Shared SQLite Hydration & Aggregation Helpers ───────────────────────────

const SQLITE_IN_CHUNK_SIZE = 900

function hydrateServicesByIds(database, ids, { includeTemplates = false, minReliability = null, privacyTier = null, onlyHealthy = false } = {}) {
  const uniqueIds = [...new Set((ids || []).filter((id) => typeof id === 'string' && id.length > 0))]
  if (uniqueIds.length === 0) return new Map()

  const hasScores = hasTable(database, 'graph_endpoint_scores')
  const extraConditions = [LISTED]
  const extraParams = []

  if (onlyHealthy) {
    extraConditions.push("health_status = 'healthy'")
  }

  if (privacyTier) {
    if (!getServiceColumnSet(database).has('privacy_tier')) return new Map()
    const allowed = privacyTierAllowedValues(privacyTier)
    if (allowed.length === 0) return new Map()
    extraConditions.push(`privacy_tier IN (${allowed.map(() => '?').join(', ')})`)
    extraParams.push(...allowed)
  }

  if (!includeTemplates) {
    extraConditions.push('COALESCE(is_template, 0) = 0 AND COALESCE(is_demo, 0) = 0')
    if (hasScores) {
      extraConditions.push(
        'NOT EXISTS (SELECT 1 FROM graph_endpoint_scores ges WHERE ges.service_id = services.id AND ges.is_template_cluster = 1)'
      )
    }
  }
  if (minReliability !== null) {
    extraConditions.push('reliability_score IS NOT NULL AND reliability_score >= ?')
    extraParams.push(minReliability)
  }

  const selectCols = getHydrationColumns(database)
  const map = new Map()
  for (let i = 0; i < uniqueIds.length; i += SQLITE_IN_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + SQLITE_IN_CHUNK_SIZE)
    const placeholders = chunk.map(() => '?').join(', ')
    const rows = database
      .prepare(`SELECT ${selectCols} FROM services WHERE id IN (${placeholders}) AND ${extraConditions.join(' AND ')}`)
      .all(...chunk, ...extraParams)
    for (const row of rows) {
      map.set(row.id, row)
    }
  }
  return map
}

function fetchSqliteScores(database, ids) {
  const map = new Map()
  if (!ids || ids.length === 0 || !hasTable(database, 'graph_endpoint_scores')) return map
  for (let i = 0; i < ids.length; i += SQLITE_IN_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + SQLITE_IN_CHUNK_SIZE)
    const placeholders = chunk.map(() => '?').join(', ')
    const rows = database
      .prepare(
        `SELECT service_id, authority_score, is_template_cluster FROM graph_endpoint_scores WHERE service_id IN (${placeholders})`
      )
      .all(...chunk)
    for (const r of rows) {
      map.set(r.service_id, {
        authority_score: Number.isFinite(Number(r.authority_score)) ? Number(r.authority_score) : 0,
        is_template_cluster: r.is_template_cluster === 1,
      })
    }
  }
  return map
}

function fetchSqliteOutcomes(database, ids) {
  const map = new Map()
  if (!ids || ids.length === 0 || !hasTable(database, 'router_outcomes')) return map
  for (let i = 0; i < ids.length; i += SQLITE_IN_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + SQLITE_IN_CHUNK_SIZE)
    const placeholders = chunk.map(() => '?').join(', ')
    const rows = database
      .prepare(`
        SELECT
          service_id,
          COUNT(*) AS outcomes_count,
          SUM(CASE WHEN delivered = 1 THEN 1 ELSE 0 END) AS delivered_count,
          COALESCE(SUM(loss_sats), 0) AS loss_sats
        FROM router_outcomes
        WHERE service_id IN (${placeholders})
        GROUP BY service_id
      `)
      .all(...chunk)
    for (const r of rows) {
      map.set(r.service_id, buildOutcomeStats(r))
    }
  }
  return map
}

export function fetchSqliteCapabilities(database, hydratedRows) {
  const map = new Map()
  const ids = []
  for (const row of hydratedRows) {
    ids.push(row.id)
    const set = new Set()
    const catSlug = normalizeCapabilitySlug(row.category)
    if (catSlug) set.add(catSlug)
    map.set(row.id, set)
  }
  if (ids.length > 0 && hasTable(database, 'endpoint_capabilities')) {
    for (let i = 0; i < ids.length; i += SQLITE_IN_CHUNK_SIZE) {
      const chunk = ids.slice(i, i + SQLITE_IN_CHUNK_SIZE)
      const placeholders = chunk.map(() => '?').join(', ')
      const rows = database
        .prepare(`SELECT service_id, capability_slug FROM endpoint_capabilities WHERE service_id IN (${placeholders})`)
        .all(...chunk)
      for (const r of rows) {
        const slug = normalizeCapabilitySlug(r.capability_slug)
        if (!slug) continue
        const set = map.get(r.service_id)
        if (set) set.add(slug)
      }
    }
  }
  const out = new Map()
  for (const [id, set] of map.entries()) {
    out.set(id, [...set].sort())
  }
  return out
}

function getDistinctCategories(database, env) {
  const ttlMs = Math.min(resolveDiscoveryCacheTtlMs(env), MAX_DISTINCT_CACHE_TTL_MS)
  if (ttlMs <= 0 || !database || (typeof database !== 'object' && typeof database !== 'function')) {
    return database
      .prepare('SELECT DISTINCT category FROM services WHERE category IS NOT NULL')
      .all()
      .map((r) => r.category)
      .filter((cat) => typeof cat === 'string')
  }
  const now = Date.now()
  const gen = getDiscoveryCacheGeneration()
  const cached = DISTINCT_CATEGORIES_CACHE.get(database)
  if (cached && cached.generation === gen && now < cached.expiresAt) {
    return cached.values
  }
  const values = database
    .prepare('SELECT DISTINCT category FROM services WHERE category IS NOT NULL')
    .all()
    .map((r) => r.category)
    .filter((cat) => typeof cat === 'string')
  DISTINCT_CATEGORIES_CACHE.set(database, {
    values,
    generation: gen,
    expiresAt: now + ttlMs,
  })
  return values
}

function getDistinctCapabilitySlugs(database, env) {
  const ttlMs = Math.min(resolveDiscoveryCacheTtlMs(env), MAX_DISTINCT_CACHE_TTL_MS)
  if (ttlMs <= 0 || !database || (typeof database !== 'object' && typeof database !== 'function')) {
    return database
      .prepare('SELECT DISTINCT capability_slug FROM endpoint_capabilities WHERE capability_slug IS NOT NULL')
      .all()
      .map((r) => r.capability_slug)
      .filter((slug) => typeof slug === 'string')
  }
  const now = Date.now()
  const gen = getDiscoveryCacheGeneration()
  const cached = DISTINCT_CAPABILITY_SLUGS_CACHE.get(database)
  if (cached && cached.generation === gen && now < cached.expiresAt) {
    return cached.values
  }
  const values = database
    .prepare('SELECT DISTINCT capability_slug FROM endpoint_capabilities WHERE capability_slug IS NOT NULL')
    .all()
    .map((r) => r.capability_slug)
    .filter((slug) => typeof slug === 'string')
  DISTINCT_CAPABILITY_SLUGS_CACHE.set(database, {
    values,
    generation: gen,
    expiresAt: now + ttlMs,
  })
  return values
}

function resolveRawCategoriesForSlug(database, normalizedSlug, env) {
  const categories = getDistinctCategories(database, env)
  const matches = []
  for (const cat of categories) {
    if (normalizeCapabilitySlug(cat) === normalizedSlug) {
      matches.push(cat)
    }
  }
  return matches
}

function buildCapabilitySqlClause(database, normalizedSlug, paramPrefix = 'cap', env = process.env) {
  const rawCats = resolveRawCategoriesForSlug(database, normalizedSlug, env)
  const hasCapTable = hasTable(database, 'endpoint_capabilities')
  const parts = []
  const params = {}

  if (rawCats.length > 0) {
    const catKeys = rawCats.map((cat, idx) => {
      const key = `${paramPrefix}Cat${idx}`
      params[key] = cat
      return `@${key}`
    })
    parts.push(`category IN (${catKeys.join(', ')})`)
  }
  if (hasCapTable) {
    const slugKey = `${paramPrefix}Slug`
    params[slugKey] = normalizedSlug
    parts.push(`services.id IN (SELECT service_id FROM endpoint_capabilities WHERE capability_slug = @${slugKey})`)
  }

  if (parts.length === 0) {
    return { clause: '1 = 0', params: {} }
  }
  return { clause: `(${parts.join(' OR ')})`, params }
}

function buildProtocolSqlClause(protocol) {
  if (!protocol) return null
  if (protocol === 'L402' || protocol === 'x402') {
    return { clause: "protocol IN (@protocol, 'both')", params: { protocol } }
  }
  return { clause: 'protocol = @protocol', params: { protocol } }
}

// ─── Graph-Mode Isolated Auxiliary Queries ───────────────────────────────────

async function fetchGraphOutcomes(store, ids) {
  const map = new Map()
  if (!ids || ids.length === 0) return map
  const maxRows = Math.min(50_000, Math.max(ids.length * 100, 1000))
  const rows = await store.query(
    `MATCH (e:Endpoint)-[:PROVEN_BY]->(o:Outcome)
     WHERE e.id IN $ids
     RETURN e.id AS id, o.delivered AS delivered, o.loss_sats AS loss_sats
     LIMIT ${maxRows}`,
    { ids }
  )
  const acc = new Map()
  for (const r of rows) {
    if (!r.id) continue
    let entry = acc.get(r.id)
    if (!entry) {
      entry = { outcomes_count: 0, delivered_count: 0, loss_sats: 0 }
      acc.set(r.id, entry)
    }
    entry.outcomes_count += 1
    if (r.delivered === true || r.delivered === 1) entry.delivered_count += 1
    const loss = Number(r.loss_sats)
    if (Number.isFinite(loss) && loss > 0) entry.loss_sats += loss
  }
  for (const [id, raw] of acc.entries()) {
    map.set(id, buildOutcomeStats(raw))
  }
  return map
}

async function fetchGraphCapabilities(store, ids, hydratedMap) {
  const map = new Map()
  for (const id of ids) {
    const set = new Set()
    const row = hydratedMap.get(id)
    const catSlug = normalizeCapabilitySlug(row?.category)
    if (catSlug) set.add(catSlug)
    map.set(id, set)
  }
  if (ids.length === 0) return new Map()
  const maxRows = Math.min(10_000, Math.max(ids.length * 10, 200))
  const rows = await store.query(
    `MATCH (e:Endpoint)-[:IMPLEMENTS]->(c:Capability)
     WHERE e.id IN $ids
     RETURN e.id AS id, c.slug AS slug
     LIMIT ${maxRows}`,
    { ids }
  )
  for (const r of rows) {
    if (r.id && r.slug && map.has(r.id)) {
      map.get(r.id).add(r.slug)
    }
  }
  const out = new Map()
  for (const [id, set] of map.entries()) {
    out.set(id, [...set].sort())
  }
  return out
}

// ─── Response Formatters ─────────────────────────────────────────────────────

function formatDiscoveryCandidate(row, { authorityScore, outcomes, capabilities, supplyTier }) {
  const stats = outcomes || buildOutcomeStats(null)
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? null,
    url: row.url,
    protocol: row.protocol,
    rails: protocolToRails(row.protocol),
    category: row.category ?? null,
    capabilities: capabilities || [],
    supply_tier: supplyTier || computeSupplyTier(row, false, false),
    resale_tier: row.resale_tier ?? null,
    ...(row.wrapper_slug ? { wrapper_slug: row.wrapper_slug } : {}),
    provider: row.provider ?? null,
    source: row.source ?? null,
    health_status: row.health_status ?? 'unknown',
    http_method: row.http_method ?? null,
    input_schema: parseBoundedInputSchema(row.input_schema),
    price_usd: row.price_usd ?? null,
    price_sats: row.price_sats ?? null,
    payment_asset: row.payment_asset ?? null,
    payment_network: row.payment_network ?? null,
    mpp_intent: row.mpp_intent ?? null,
    privacy_tier: row.privacy_tier ?? null,
    latency_p50_ms: row.latency_p50_ms ?? null,
    reliability_score: row.reliability_score ?? null,
    featured: row.featured === 1,
    domain_verified: row.domain_verified === 1,
    verified: row.verified === 1,
    x402_payment_valid: row.x402_payment_valid == null ? null : row.x402_payment_valid === 1,
    lnget_compatible: row.lnget_compatible == null ? null : row.lnget_compatible === 1,
    authority_score: Number.isFinite(authorityScore) ? authorityScore : fallbackAuthorityPrior(row),
    delivery_verified: stats.delivery_verified,
    delivery_rate: stats.delivery_rate,
    outcomes_count: stats.outcomes_count,
    loss_sats: stats.loss_sats,
  }
}

function formatFallbackCandidate(row, { authorityScore, outcomes, capabilities, supplyTier, hops, priority, fallbackSource }) {
  const stats = outcomes || buildOutcomeStats(null)
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    protocol: row.protocol,
    rails: protocolToRails(row.protocol),
    category: row.category ?? null,
    capabilities: capabilities || [],
    supply_tier: supplyTier || computeSupplyTier(row, false, false),
    resale_tier: row.resale_tier ?? null,
    ...(row.wrapper_slug ? { wrapper_slug: row.wrapper_slug } : {}),
    provider: row.provider ?? null,
    health_status: row.health_status ?? 'unknown',
    http_method: row.http_method ?? null,
    input_schema: parseBoundedInputSchema(row.input_schema),
    price_usd: row.price_usd ?? null,
    price_sats: row.price_sats ?? null,
    payment_asset: row.payment_asset ?? null,
    payment_network: row.payment_network ?? null,
    mpp_intent: row.mpp_intent ?? null,
    privacy_tier: row.privacy_tier ?? null,
    latency_p50_ms: row.latency_p50_ms ?? null,
    reliability_score: row.reliability_score ?? null,
    lnget_compatible: row.lnget_compatible == null ? null : row.lnget_compatible === 1,
    authority_score: Number.isFinite(authorityScore) ? authorityScore : fallbackAuthorityPrior(row),
    delivery_verified: stats.delivery_verified,
    delivery_rate: stats.delivery_rate,
    outcomes_count: stats.outcomes_count,
    loss_sats: stats.loss_sats,
    hops,
    priority,
    fallback_source: fallbackSource,
  }
}

// ─── 1. queryGraphServiceRanking ─────────────────────────────────────────────

export async function queryGraphServiceRanking(graphStore, database, { ids, env = process.env } = {}) {
  const uniqueIds = [...new Set((ids || []).filter((id) => typeof id === 'string' && id.length > 0))]
  if (uniqueIds.length === 0) {
    return { signals: new Map(), source: 'sqlite-fallback' }
  }

  const { store } = resolveGraphReader(graphStore, env)
  if (store) {
    try {
      const maxRows = uniqueIds.length
      const rows = await store.query(
        `MATCH (e:Endpoint)
         WHERE e.id IN $ids
         RETURN e.id AS id, e.authority_score AS authority_score, e.supply_tier AS supply_tier, e.is_template AS is_template, e.is_demo AS is_demo
         LIMIT ${maxRows}`,
        { ids: uniqueIds }
      )
      const signals = new Map()
      for (const r of rows) {
        if (!r.id) continue
        signals.set(r.id, {
          authority_score: Number.isFinite(Number(r.authority_score)) ? Number(r.authority_score) : 0,
          is_template_cluster: Boolean(
            r.supply_tier === 'template' || r.is_template === true || r.is_demo === true
          ),
        })
      }
      return { signals, source: 'graph' }
    } catch (err) {
      console.warn(`[graph-search] queryGraphServiceRanking graph error: ${sanitizeGraphError(err)}`)
    }
  }

  const signals = new Map()
  const scoreMap = fetchSqliteScores(database, uniqueIds)
  for (const [id, entry] of scoreMap.entries()) {
    signals.set(id, entry)
  }

  // Also flag is_template/is_demo directly from services table so hybrid comparator
  // demotes templates even before the first graph sync populates graph_endpoint_scores.
  try {
    for (let i = 0; i < uniqueIds.length; i += SQLITE_IN_CHUNK_SIZE) {
      const chunk = uniqueIds.slice(i, i + SQLITE_IN_CHUNK_SIZE)
      const placeholders = chunk.map(() => '?').join(', ')
      const svcRows = database
        .prepare(`SELECT id, is_template, is_demo FROM services WHERE id IN (${placeholders})`)
        .all(...chunk)
      for (const r of svcRows) {
        const isTpl = r.is_template === 1 || r.is_demo === 1
        const existing = signals.get(r.id)
        if (existing) {
          if (isTpl) existing.is_template_cluster = true
        } else if (isTpl) {
          signals.set(r.id, { authority_score: 0, is_template_cluster: true })
        }
      }
    }
  } catch {
    // Minimal test DB without is_template/is_demo columns
  }

  return { signals, source: 'sqlite-fallback' }
}

// ─── 2. discoverServicesV2 ───────────────────────────────────────────────────

function addGraphCandidateRows(rows, candidateIds, authById, tierById) {
  for (const r of rows || []) {
    if (!r?.id || authById.has(r.id)) continue
    authById.set(r.id, Number.isFinite(Number(r.authority_score)) ? Number(r.authority_score) : null)
    if (typeof r.supply_tier === 'string' && r.supply_tier.trim()) {
      tierById.set(r.id, r.supply_tier.trim())
    }
    candidateIds.push(r.id)
  }
}

async function discoverViaGraph(store, database, opts) {
  const { q, capability, protocol, maxPriceUsd, minReliability, includeTemplates, privacyTier = null, limit } = opts
  const fetchLimit = Math.min(500, Math.max(limit * 5, 100))

  let privacyIdChunks = null
  if (privacyTier) {
    const privacyIds = opts._precomputedPrivacyIds ?? fetchPrivacyTierMatchingIds(database, privacyTier)
    if (!privacyIds || privacyIds.length === 0) {
      return { candidates: [], total: 0, limit, source: 'graph', degraded_reason: null }
    }
    privacyIdChunks = chunkArray(privacyIds, SQLITE_IN_CHUNK_SIZE)
  }

  let candidateIds = []
  const authById = new Map()
  const tierById = new Map()

  if (!q) {
    const params = {}
    const endpointWhere = ["e.supply_tier <> 'quarantined'"]

    if (!includeTemplates) {
      endpointWhere.push("e.supply_tier <> 'template' AND e.is_template = false AND e.is_demo = false")
    }
    if (maxPriceUsd !== null) {
      params.maxPriceUsd = maxPriceUsd
      endpointWhere.push('e.price_usd IS NOT NULL AND e.price_usd <= $maxPriceUsd')
    }
    if (protocol === 'both') {
      endpointWhere.push("e.protocol = 'both'")
    }
    if (privacyIdChunks) {
      endpointWhere.push('e.id IN $privacyIds')
    }

    let matchClause
    if (capability) {
      params.capability = capability
      matchClause = 'MATCH (e:Endpoint)-[:IMPLEMENTS]->(:Capability {slug: $capability})'
    } else if (protocol && protocol !== 'both') {
      params.protocol = protocol
      matchClause = 'MATCH (e:Endpoint)-[:ACCEPTS]->(:Rail {name: $protocol})'
    } else {
      matchClause = 'MATCH (e:Endpoint)'
    }

    // Keep endpoint predicates attached to MATCH (before OPTIONAL MATCH), then project via WITH e, h
    // so WHERE filters post-join rows instead of only the OPTIONAL MATCH pattern.
    const cypher = `
      ${matchClause}
      WHERE ${endpointWhere.join(' AND ')}
      OPTIONAL MATCH (e)-[:HOSTED_ON]->(h:Host)
      WITH e, h
      WHERE h IS NULL OR h.quarantined = false
      RETURN e.id AS id, e.authority_score AS authority_score, e.supply_tier AS supply_tier
      ORDER BY e.authority_score DESC, e.id ASC
      LIMIT ${fetchLimit}
    `
    if (privacyIdChunks) {
      for (const chunk of privacyIdChunks) {
        const rawRows = await store.query(cypher, { ...params, privacyIds: chunk })
        addGraphCandidateRows(rawRows, candidateIds, authById, tierById)
      }
    } else {
      const rawRows = await store.query(cypher, Object.keys(params).length > 0 ? params : undefined)
      addGraphCandidateRows(rawRows, candidateIds, authById, tierById)
    }
  } else {
    const sharedWhere = ["e.supply_tier <> 'quarantined'"]
    const sharedParams = {}

    if (!includeTemplates) {
      sharedWhere.push("e.supply_tier <> 'template' AND e.is_template = false AND e.is_demo = false")
    }
    if (maxPriceUsd !== null) {
      sharedParams.maxPriceUsd = maxPriceUsd
      sharedWhere.push('e.price_usd IS NOT NULL AND e.price_usd <= $maxPriceUsd')
    }
    if (protocol === 'both') {
      sharedWhere.push("e.protocol = 'both'")
    } else if (protocol === 'L402') {
      sharedWhere.push("(e.protocol = 'L402' OR e.protocol = 'both')")
    } else if (protocol === 'x402') {
      sharedWhere.push("(e.protocol = 'x402' OR e.protocol = 'both')")
    } else if (protocol === 'MPP') {
      sharedWhere.push("e.protocol = 'MPP'")
    }
    if (privacyIdChunks) {
      sharedWhere.push('e.id IN $privacyIds')
    }

    const sharedWhereSql = sharedWhere.join(' AND ')
    const qLower = q.toLowerCase()

    // Pool 1: Capability pool (sequential, consumes at most 1 LadybugDB reader slot)
    const capListRows = await store.query('MATCH (c:Capability) RETURN c.slug AS slug LIMIT 500')
    let matchingCapSlugs = (capListRows || [])
      .map((r) => (typeof r?.slug === 'string' ? r.slug : null))
      .filter((slug) => slug && matchesCapabilityQuery(slug, q))
    if (capability) {
      matchingCapSlugs = matchingCapSlugs.filter((slug) => slug === capability)
    }
    matchingCapSlugs = [...new Set(matchingCapSlugs)]

    const runChunkedPool = async (cypher, baseParams) => {
      if (privacyIdChunks) {
        for (const chunk of privacyIdChunks) {
          const rows = await store.query(cypher, { ...baseParams, privacyIds: chunk })
          addGraphCandidateRows(rows, candidateIds, authById, tierById)
        }
      } else {
        const rows = await store.query(cypher, baseParams)
        addGraphCandidateRows(rows, candidateIds, authById, tierById)
      }
    }

    if (matchingCapSlugs.length > 0) {
      const capParams = { ...sharedParams, capSlugs: matchingCapSlugs }
      await runChunkedPool(
        `MATCH (e:Endpoint)-[:IMPLEMENTS]->(c:Capability)
         WHERE c.slug IN $capSlugs AND ${sharedWhereSql}
         OPTIONAL MATCH (e)-[:HOSTED_ON]->(h:Host)
         WITH DISTINCT e, h
         WHERE h IS NULL OR h.quarantined = false
         RETURN e.id AS id, e.authority_score AS authority_score, e.supply_tier AS supply_tier,
                CASE WHEN e.supply_tier = 'tier1_curated' THEN 0 ELSE 1 END AS tier_rank
         ORDER BY tier_rank ASC, authority_score DESC, id ASC
         LIMIT ${fetchLimit}`,
        capParams
      )
    }

    // Pool 2: Provider pool (never reference e.provider in Cypher)
    const provParams = { ...sharedParams, qLower }
    let provMatchClause = 'MATCH (p:Provider)-[:OPERATES]->(e:Endpoint)'
    if (capability) {
      provParams.capability = capability
      provMatchClause = 'MATCH (p:Provider)-[:OPERATES]->(e:Endpoint)-[:IMPLEMENTS]->(:Capability {slug: $capability})'
    }
    await runChunkedPool(
      `${provMatchClause}
       WHERE lower(coalesce(p.name, '')) CONTAINS $qLower AND ${sharedWhereSql}
       OPTIONAL MATCH (e)-[:HOSTED_ON]->(h:Host)
       WITH DISTINCT e, h
       WHERE h IS NULL OR h.quarantined = false
       RETURN e.id AS id, e.authority_score AS authority_score, e.supply_tier AS supply_tier,
              CASE WHEN e.supply_tier = 'tier1_curated' THEN 0 ELSE 1 END AS tier_rank
       ORDER BY tier_rank ASC, authority_score DESC, id ASC
       LIMIT ${fetchLimit}`,
      provParams
    )

    // Pool 3: Prioritized single-pass text pool (curated > name > description > url-only)
    const textParams = { ...sharedParams, qLower }
    let textMatchClause
    if (capability) {
      textParams.capability = capability
      textMatchClause = 'MATCH (e:Endpoint)-[:IMPLEMENTS]->(:Capability {slug: $capability})'
    } else if (protocol && protocol !== 'both') {
      textParams.protocol = protocol
      textMatchClause = 'MATCH (e:Endpoint)-[:ACCEPTS]->(:Rail {name: $protocol})'
    } else {
      textMatchClause = 'MATCH (e:Endpoint)'
    }
    await runChunkedPool(
      `${textMatchClause}
       WHERE ${sharedWhereSql}
         AND (lower(coalesce(e.name, '')) CONTAINS $qLower
           OR lower(coalesce(e.description, '')) CONTAINS $qLower
           OR lower(coalesce(e.url, '')) CONTAINS $qLower)
       OPTIONAL MATCH (e)-[:HOSTED_ON]->(h:Host)
       WITH DISTINCT e, h
       WHERE h IS NULL OR h.quarantined = false
       RETURN e.id AS id, e.authority_score AS authority_score, e.supply_tier AS supply_tier,
              CASE
                WHEN e.supply_tier = 'tier1_curated' THEN 0
                WHEN lower(coalesce(e.name, '')) CONTAINS $qLower THEN 1
                WHEN lower(coalesce(e.description, '')) CONTAINS $qLower THEN 2
                ELSE 3
              END AS match_rank
       ORDER BY match_rank ASC, authority_score DESC, id ASC
       LIMIT ${fetchLimit}`,
      textParams
    )
  }

  // Enforce isolated ACCEPTS rail intersection whenever single-rail protocol is requested
  // and candidates were not all constrained by ACCEPTS directly (capability filter or multi-pool q).
  if (protocol && protocol !== 'both' && candidateIds.length > 0 && (q || capability)) {
    const allowed = new Set()
    for (const chunk of chunkArray(candidateIds, SQLITE_IN_CHUNK_SIZE)) {
      const railRows = await store.query(
        `MATCH (e:Endpoint)-[:ACCEPTS]->(:Rail {name: $protocol})
         WHERE e.id IN $ids
         RETURN e.id AS id
         LIMIT ${chunk.length}`,
        { protocol, ids: chunk }
      )
      for (const r of railRows) allowed.add(r.id)
    }
    candidateIds = candidateIds.filter((id) => allowed.has(id))
  }

  if (candidateIds.length === 0) {
    return { candidates: [], total: 0, limit, source: 'graph', degraded_reason: null }
  }

  const hydratedMap = hydrateServicesByIds(database, candidateIds, { includeTemplates, minReliability, privacyTier })
  const hydratedIds = candidateIds.filter((id) => hydratedMap.has(id))
  if (hydratedIds.length === 0) {
    return { candidates: [], total: 0, limit, source: 'graph', degraded_reason: null }
  }

  const [outcomesMap, capsMap] = await Promise.all([
    fetchGraphOutcomes(store, hydratedIds),
    fetchGraphCapabilities(store, hydratedIds, hydratedMap),
  ])

  const formatted = hydratedIds.map((id) =>
    formatDiscoveryCandidate(hydratedMap.get(id), {
      authorityScore: authById.get(id),
      outcomes: outcomesMap.get(id),
      capabilities: capsMap.get(id),
      supplyTier: tierById.get(id),
    })
  )
  const ranked = rankDiscoveryCandidates(formatted, q)

  return {
    candidates: ranked.slice(0, limit),
    total: ranked.length,
    limit,
    source: 'graph',
    degraded_reason: null,
  }
}

function discoverViaSqlite(database, opts, degradedReason, env = process.env) {
  const { q, capability, protocol, maxPriceUsd, minReliability, includeTemplates, privacyTier = null, limit } = opts
  const hasScores = hasTable(database, 'graph_endpoint_scores')
  const colSet = getServiceColumnSet(database)
  const hasSupplyTier = colSet.has('supply_tier')
  const hasCapTable = hasTable(database, 'endpoint_capabilities')
  const joinSql = hasScores ? 'LEFT JOIN graph_endpoint_scores ges ON ges.service_id = services.id' : ''
  const conditions = [LISTED]
  const params = {}

  if (privacyTier) {
    if (!colSet.has('privacy_tier')) {
      return {
        candidates: [],
        total: 0,
        limit,
        source: 'sqlite-fallback',
        degraded_reason: sanitizeDegradedReason(degradedReason),
      }
    }
    const allowed = privacyTierAllowedValues(privacyTier)
    if (allowed.length === 0) {
      return {
        candidates: [],
        total: 0,
        limit,
        source: 'sqlite-fallback',
        degraded_reason: sanitizeDegradedReason(degradedReason),
      }
    }
    const ptKeys = allowed.map((tier, idx) => {
      const key = `pt${idx}`
      params[key] = tier
      return `@${key}`
    })
    conditions.push(`services.privacy_tier IN (${ptKeys.join(', ')})`)
  }

  if (!includeTemplates) {
    conditions.push('COALESCE(is_template, 0) = 0 AND COALESCE(is_demo, 0) = 0')
    if (hasScores) {
      conditions.push('COALESCE(ges.is_template_cluster, 0) = 0')
    }
  }

  let qPriorityOrderSql = ''
  if (q) {
    params.q = `%${escapeLike(q)}%`
    const qMatchParts = [
      "name LIKE @q ESCAPE '\\'",
      "provider LIKE @q ESCAPE '\\'",
      "description LIKE @q ESCAPE '\\'",
      "url LIKE @q ESCAPE '\\'",
    ]
    const qCapOrderParts = []

    const categories = getDistinctCategories(database, env)
    const matchingRawCats = categories.filter((cat) => matchesCapabilityQuery(cat, q))
    if (matchingRawCats.length > 0) {
      const catKeys = matchingRawCats.map((cat, idx) => {
        const key = `qRawCat${idx}`
        params[key] = cat
        return `@${key}`
      })
      const catClause = `services.category IN (${catKeys.join(', ')})`
      qMatchParts.push(catClause)
      qCapOrderParts.push(catClause)
    }

    if (hasCapTable) {
      const capSlugs = getDistinctCapabilitySlugs(database, env)
      const matchingCapSlugs = capSlugs.filter((slug) => matchesCapabilityQuery(slug, q))
      if (matchingCapSlugs.length > 0) {
        const slugKeys = matchingCapSlugs.map((slug, idx) => {
          const key = `qCapSlug${idx}`
          params[key] = slug
          return `@${key}`
        })
        qMatchParts.push(
          `services.id IN (SELECT service_id FROM endpoint_capabilities WHERE capability_slug IN (${slugKeys.join(', ')}))`
        )
        qCapOrderParts.push(
          `EXISTS (SELECT 1 FROM endpoint_capabilities ec WHERE ec.service_id = services.id AND ec.capability_slug IN (${slugKeys.join(', ')}))`
        )
      }
    }

    conditions.push(`(${qMatchParts.join(' OR ')})`)

    const capOrderExpr = qCapOrderParts.length > 0 ? `(${qCapOrderParts.join(' OR ')})` : null
    const priorityBranches = []
    if (hasSupplyTier && capOrderExpr) {
      priorityBranches.push(`WHEN (services.supply_tier = 'tier1_curated' AND ${capOrderExpr}) THEN 0`)
    }
    if (hasSupplyTier) {
      priorityBranches.push("WHEN services.supply_tier = 'tier1_curated' THEN 1")
    }
    if (capOrderExpr) {
      priorityBranches.push(`WHEN ${capOrderExpr} THEN 2`)
    }
    priorityBranches.push("WHEN (name LIKE @q ESCAPE '\\' OR provider LIKE @q ESCAPE '\\') THEN 3")
    priorityBranches.push("WHEN description LIKE @q ESCAPE '\\' THEN 4")
    qPriorityOrderSql = `CASE ${priorityBranches.join(' ')} ELSE 5 END ASC`
  }
  if (capability) {
    const cap = buildCapabilitySqlClause(database, capability, 'discCap', env)
    conditions.push(cap.clause)
    Object.assign(params, cap.params)
  }
  if (protocol) {
    const proto = buildProtocolSqlClause(protocol)
    conditions.push(proto.clause)
    Object.assign(params, proto.params)
  }
  if (maxPriceUsd !== null) {
    params.maxPriceUsd = maxPriceUsd
    conditions.push('price_usd IS NOT NULL AND price_usd <= @maxPriceUsd')
  }
  if (minReliability !== null) {
    params.minReliability = minReliability
    conditions.push('reliability_score IS NOT NULL AND reliability_score >= @minReliability')
  }

  const fetchLimit = Math.min(500, Math.max(limit * 5, 100))
  const orderTerms = []
  if (qPriorityOrderSql) orderTerms.push(qPriorityOrderSql)
  if (hasScores) orderTerms.push('COALESCE(ges.authority_score, 0) DESC')
  orderTerms.push(
    'CASE WHEN latency_p50_ms IS NULL THEN 1 ELSE 0 END ASC',
    'latency_p50_ms ASC',
    'CASE WHEN price_usd IS NULL THEN 1 ELSE 0 END ASC',
    'price_usd ASC',
    'services.id ASC',
  )
  const orderSql = `ORDER BY ${orderTerms.join(', ')}`
  const baseCols = getHydrationColumns(database)
  const selectCols = hasScores
    ? `${baseCols}, ges.authority_score AS _ges_authority_score, ges.is_template_cluster AS _ges_is_template_cluster`
    : baseCols

  const rows = database
    .prepare(`SELECT ${selectCols} FROM services ${joinSql} WHERE ${conditions.join(' AND ')} ${orderSql} LIMIT @_fetchLimit`)
    .all({ ...params, _fetchLimit: fetchLimit })

  if (rows.length === 0) {
    return {
      candidates: [],
      total: 0,
      limit,
      source: 'sqlite-fallback',
      degraded_reason: sanitizeDegradedReason(degradedReason),
    }
  }

  const ids = rows.map((r) => r.id)
  const outcomesMap = fetchSqliteOutcomes(database, ids)
  const capsMap = fetchSqliteCapabilities(database, rows)

  const formatted = rows.map((row) => {
    const rawAuth = hasScores ? row._ges_authority_score : null
    const authorityScore =
      rawAuth !== null && rawAuth !== undefined && Number.isFinite(Number(rawAuth))
        ? Number(rawAuth)
        : undefined
    const isTemplateCluster = hasScores ? row._ges_is_template_cluster === 1 : false
    return formatDiscoveryCandidate(row, {
      authorityScore,
      outcomes: outcomesMap.get(row.id),
      capabilities: capsMap.get(row.id),
      supplyTier: computeSupplyTier(row, isTemplateCluster, false),
    })
  })
  const ranked = rankDiscoveryCandidates(formatted, q)

  return {
    candidates: ranked.slice(0, limit),
    total: ranked.length,
    limit,
    source: 'sqlite-fallback',
    degraded_reason: sanitizeDegradedReason(degradedReason),
  }
}

export async function discoverServicesV2({
  graphStore,
  db: database,
  q,
  capability,
  protocol,
  maxPriceUsd,
  minReliability,
  includeTemplates = false,
  privacyTier,
  limit = 20,
  env = process.env,
} = {}) {
  const normalizedLimit = parseClampedLimit(limit, 20, 1, 100)
  const normalizedProtocol = canonicalizeProtocol(protocol)
  const normalizedQ = scalarParam(q)?.trim() || null
  const rawCap = scalarParam(capability)?.trim() || null
  const normalizedCap = rawCap ? normalizeCapabilitySlug(rawCap) : null
  const parsedMaxPrice = parseNonNegativeFloat(maxPriceUsd)
  const parsedMinRel = parseReliability(minReliability)
  const includeTpl = parseBoolFlag(includeTemplates)
  const parsedPrivacyTier = parsePrivacyTierFilter(privacyTier)

  const { store, reason } = resolveGraphReader(graphStore, env)

  // Unrecognized protocol, invalid privacy_tier, or un-normalizable non-empty capability -> 0 matches cleanly
  if (normalizedProtocol === INVALID_PROTOCOL || !parsedPrivacyTier.ok || (rawCap && !normalizedCap)) {
    return {
      candidates: [],
      total: 0,
      limit: normalizedLimit,
      source: store ? 'graph' : 'sqlite-fallback',
      degraded_reason: store ? null : sanitizeDegradedReason(reason),
    }
  }

  const opts = {
    q: normalizedQ,
    capability: normalizedCap,
    protocol: normalizedProtocol,
    maxPriceUsd: parsedMaxPrice,
    minReliability: parsedMinRel,
    includeTemplates: includeTpl,
    privacyTier: parsedPrivacyTier.value,
    limit: normalizedLimit,
  }

  const baseTtlMs = resolveDiscoveryCacheTtlMs(env)
  const degradedReason = store ? null : sanitizeDegradedReason(reason)
  const ttlMs = (degradedReason === 'graph-rebuilding' && baseTtlMs > 0)
    ? Math.min(baseTtlMs, MAX_REBUILDING_CACHE_TTL_MS)
    : baseTtlMs
  const shouldSkip = Boolean(normalizedQ && normalizedQ.length > MAX_DISCOVERY_CACHE_QUERY_LENGTH)
  const cacheKey = buildDiscoveryCacheKey({
    endpoint: 'discover-v2',
    db: database,
    store,
    degradedReason,
    params: {
      q: normalizedQ ? normalizedQ.toLowerCase() : null,
      capability: normalizedCap,
      protocol: normalizedProtocol,
      maxPriceUsd: parsedMaxPrice,
      minReliability: parsedMinRel,
      includeTemplates: includeTpl,
      privacyTier: parsedPrivacyTier.value,
      limit: normalizedLimit,
    },
  })

  return getOrComputeDiscoveryCache({
    key: cacheKey,
    ttlMs,
    shouldSkip,
    isCacheable: isCacheableDiscoveryResult,
    compute: async () => {
      if (store) {
        try {
          return await discoverViaGraph(store, database, opts)
        } catch (err) {
          console.warn(`[graph-search] discoverServicesV2 graph error: ${sanitizeGraphError(err)}`)
          return discoverViaSqlite(database, opts, 'graph-error', env)
        }
      }
      return discoverViaSqlite(database, opts, reason, env)
    },
  })
}

// ─── 3. getCapabilityRoutes ──────────────────────────────────────────────────

async function fetchGraphFallbacksForPrimaries(store, primaryIds, capability, maxPerPrimary = 5, privacyIds = null) {
  const byPrimary = new Map()
  if (!primaryIds || primaryIds.length === 0) return byPrimary
  if (privacyIds !== null && privacyIds.length === 0) return byPrimary

  const addEntry = (primaryId, fbId, hops, priority, source, authScore, supplyTier) => {
    if (!primaryId || !fbId || primaryId === fbId) return
    let map = byPrimary.get(primaryId)
    if (!map) {
      map = new Map()
      byPrimary.set(primaryId, map)
    }
    const prev = map.get(fbId)
    if (!prev || hops < prev.hops || (hops === prev.hops && priority < prev.priority)) {
      map.set(fbId, {
        id: fbId,
        hops,
        priority,
        source,
        authority_score: authScore,
        supply_tier: typeof supplyTier === 'string' && supplyTier.trim() ? supplyTier.trim() : null,
      })
    }
  }

  const privacyPredicate = privacyIds !== null ? '\n       AND fb.id IN $privacyIds' : ''
  const privacyChunks = privacyIds !== null ? chunkArray(privacyIds, SQLITE_IN_CHUNK_SIZE) : [null]

  // 1-hop incoming: (fb)-[:FALLBACK_FOR]->(p), scoped to requested capability (or exact_url)
  const hopLimit = Math.min(2000, Math.max(primaryIds.length * 10, 100))
  const hop1Query = `MATCH (fb:Endpoint)-[r:FALLBACK_FOR]->(p:Endpoint)
     WHERE p.id IN $ids AND fb.id <> p.id
       AND (r.capability = $capability OR r.source = 'exact_url')
       AND fb.health_status = 'healthy'
       AND fb.supply_tier <> 'quarantined' AND fb.supply_tier <> 'template'
       AND fb.is_template = false AND fb.is_demo = false${privacyPredicate}
     RETURN p.id AS primary_id, fb.id AS fb_id, fb.authority_score AS authority_score, fb.supply_tier AS supply_tier, r.priority AS priority, r.source AS src
     LIMIT ${hopLimit}`
  for (const chunk of privacyChunks) {
    const hop1 = await store.query(
      hop1Query,
      chunk ? { ids: primaryIds, capability, privacyIds: chunk } : { ids: primaryIds, capability }
    )
    for (const r of hop1) {
      addEntry(
        r.primary_id,
        r.fb_id,
        1,
        Number.isFinite(Number(r.priority)) ? Number(r.priority) : 100,
        r.src || 'derived',
        Number.isFinite(Number(r.authority_score)) ? Number(r.authority_score) : null,
        r.supply_tier
      )
    }
  }

  // 2-hop incoming: (fb)-[:FALLBACK_FOR]->(mid)-[:FALLBACK_FOR]->(p), scoped to requested capability (or exact_url)
  const hop2Query = `MATCH (fb:Endpoint)-[r1:FALLBACK_FOR]->(mid:Endpoint)-[r2:FALLBACK_FOR]->(p:Endpoint)
     WHERE p.id IN $ids AND fb.id <> p.id AND mid.id <> p.id
       AND (r1.capability = $capability OR r1.source = 'exact_url')
       AND (r2.capability = $capability OR r2.source = 'exact_url')
       AND fb.health_status = 'healthy'
       AND fb.supply_tier <> 'quarantined' AND fb.supply_tier <> 'template'
       AND fb.is_template = false AND fb.is_demo = false${privacyPredicate}
     RETURN p.id AS primary_id, fb.id AS fb_id, fb.authority_score AS authority_score, fb.supply_tier AS supply_tier, r1.priority AS p1, r2.priority AS p2, r1.source AS src
     LIMIT ${hopLimit}`
  for (const chunk of privacyChunks) {
    const hop2 = await store.query(
      hop2Query,
      chunk ? { ids: primaryIds, capability, privacyIds: chunk } : { ids: primaryIds, capability }
    )
    for (const r of hop2) {
      const p1 = Number.isFinite(Number(r.p1)) ? Number(r.p1) : 100
      const p2 = Number.isFinite(Number(r.p2)) ? Number(r.p2) : 100
      addEntry(
        r.primary_id,
        r.fb_id,
        2,
        p1 + p2,
        r.src || 'derived',
        Number.isFinite(Number(r.authority_score)) ? Number(r.authority_score) : null,
        r.supply_tier
      )
    }
  }

  // Cap per primary
  for (const [primaryId, map] of byPrimary.entries()) {
    const sorted = [...map.values()].sort((a, b) => a.hops - b.hops || a.priority - b.priority)
    byPrimary.set(primaryId, sorted.slice(0, maxPerPrimary * 2))
  }
  return byPrimary
}

async function capabilityRoutesViaGraph(store, database, { slug, protocol, maxPriceUsd, privacyTier = null, limit }) {
  const privacyIds = privacyTier ? fetchPrivacyTierMatchingIds(database, privacyTier) : null
  if (privacyIds !== null && privacyIds.length === 0) {
    return { capability: slug, routes: [], total: 0, source: 'graph', degraded_reason: null }
  }

  const disc = await discoverViaGraph(store, database, {
    q: null,
    capability: slug,
    protocol,
    maxPriceUsd,
    minReliability: null,
    includeTemplates: false,
    privacyTier,
    _precomputedPrivacyIds: privacyIds,
    limit,
  })

  if (disc.candidates.length === 0) {
    return { capability: slug, routes: [], total: 0, source: 'graph', degraded_reason: null }
  }

  const primaryIds = disc.candidates.map((c) => c.id)
  const rawFallbacksByPrimary = await fetchGraphFallbacksForPrimaries(store, primaryIds, slug, 5, privacyIds)

  const allFbIds = new Set()
  for (const list of rawFallbacksByPrimary.values()) {
    for (const item of list) allFbIds.add(item.id)
  }

  const fbIdList = [...allFbIds]
  const hydratedFb = hydrateServicesByIds(database, fbIdList, { includeTemplates: false, privacyTier, onlyHealthy: true })
  const hydratedFbIds = fbIdList.filter((id) => hydratedFb.has(id))
  const [fbOutcomes, fbCaps] =
    hydratedFbIds.length > 0
      ? await Promise.all([
          fetchGraphOutcomes(store, hydratedFbIds),
          fetchGraphCapabilities(store, hydratedFbIds, hydratedFb),
        ])
      : [new Map(), new Map()]

  const routes = disc.candidates.map((cand) => {
    const fbEntries = rawFallbacksByPrimary.get(cand.id) || []
    const fallbacks = []
    const seen = new Set([cand.id])
    for (const entry of fbEntries) {
      if (seen.has(entry.id)) continue
      const row = hydratedFb.get(entry.id)
      if (!row) continue
      seen.add(entry.id)
      fallbacks.push(
        formatFallbackCandidate(row, {
          authorityScore: entry.authority_score,
          outcomes: fbOutcomes.get(entry.id),
          capabilities: fbCaps.get(entry.id),
          supplyTier: entry.supply_tier,
          hops: entry.hops,
          priority: entry.priority,
          fallbackSource: entry.source,
        })
      )
    }
    fallbacks.sort((a, b) => a.hops - b.hops || (a.priority ?? 100) - (b.priority ?? 100) || compareRankedCandidates(a, b))
    return { ...cand, fallbacks: fallbacks.slice(0, 5) }
  })

  return {
    capability: slug,
    routes,
    total: disc.total,
    source: 'graph',
    degraded_reason: null,
  }
}

function capabilityRoutesViaSqlite(database, { slug, protocol, maxPriceUsd, privacyTier = null, limit }, degradedReason, env = process.env) {
  const disc = discoverViaSqlite(
    database,
    {
      q: null,
      capability: slug,
      protocol,
      maxPriceUsd,
      minReliability: null,
      includeTemplates: false,
      privacyTier,
      limit,
    },
    degradedReason,
    env
  )

  if (disc.candidates.length === 0) {
    return {
      capability: slug,
      routes: [],
      total: 0,
      source: 'sqlite-fallback',
      degraded_reason: sanitizeDegradedReason(degradedReason),
    }
  }

  const primaryIds = disc.candidates.map((c) => c.id)
  const hasFbTable = hasTable(database, 'fallback_edges')
  const fbByPrimary = new Map()
  const extraFbIds = new Set()

  if (hasFbTable) {
    const placeholders = primaryIds.map(() => '?').join(', ')
    const edges = database
      .prepare(`
        SELECT from_service_id, to_service_id, priority, source
        FROM fallback_edges
        WHERE from_service_id IN (${placeholders})
          AND (capability_slug = ? OR source = 'exact_url')
        ORDER BY priority ASC
      `)
      .all(...primaryIds, slug)
    for (const e of edges) {
      if (e.from_service_id === e.to_service_id) continue
      let list = fbByPrimary.get(e.from_service_id)
      if (!list) {
        list = []
        fbByPrimary.set(e.from_service_id, list)
      }
      if (!list.some((x) => x.id === e.to_service_id)) {
        list.push({ id: e.to_service_id, hops: 1, priority: e.priority ?? 100, source: e.source || 'explicit' })
        extraFbIds.add(e.to_service_id)
      }
    }
  }

  // Also include shared-capability healthy non-template siblings from the candidate pool
  const hydratedMap = hydrateServicesByIds(database, [...primaryIds, ...extraFbIds], { includeTemplates: false, privacyTier })
  const allIds = [...hydratedMap.keys()]
  const scoresMap = fetchSqliteScores(database, allIds)
  const outcomesMap = fetchSqliteOutcomes(database, allIds)
  const capsMap = fetchSqliteCapabilities(database, [...hydratedMap.values()])

  const routes = disc.candidates.map((cand) => {
    const primaryRow = hydratedMap.get(cand.id)
    const primaryHost = primaryRow?.hostname || extractHostname(primaryRow?.url)
    const seen = new Set([cand.id])
    const fallbacks = []

    for (const entry of fbByPrimary.get(cand.id) || []) {
      if (seen.has(entry.id)) continue
      const row = hydratedMap.get(entry.id)
      if (!row || row.health_status !== 'healthy') continue
      seen.add(entry.id)
      const scoreInfo = scoresMap.get(entry.id)
      fallbacks.push(
        formatFallbackCandidate(row, {
          authorityScore: scoreInfo?.authority_score,
          outcomes: outcomesMap.get(entry.id),
          capabilities: capsMap.get(entry.id),
          supplyTier: computeSupplyTier(row, scoreInfo?.is_template_cluster === true, false),
          hops: entry.hops,
          priority: entry.priority,
          fallbackSource: entry.source,
        })
      )
    }

    if (fallbacks.length < 5) {
      for (const other of disc.candidates) {
        if (fallbacks.length >= 5) break
        if (seen.has(other.id)) continue
        const row = hydratedMap.get(other.id)
        if (!row || row.health_status !== 'healthy') continue
        const otherHost = row.hostname || extractHostname(row.url)
        if (primaryHost && otherHost && primaryHost === otherHost && row.protocol === primaryRow?.protocol) continue
        seen.add(other.id)
        const scoreInfo = scoresMap.get(other.id)
        fallbacks.push(
          formatFallbackCandidate(row, {
            authorityScore: scoreInfo?.authority_score,
            outcomes: outcomesMap.get(other.id),
            capabilities: capsMap.get(other.id),
            supplyTier: computeSupplyTier(row, scoreInfo?.is_template_cluster === true, false),
            hops: 1,
            priority: 200,
            fallbackSource: 'capability_sibling',
          })
        )
      }
    }

    fallbacks.sort((a, b) => a.hops - b.hops || (a.priority ?? 100) - (b.priority ?? 100) || compareRankedCandidates(a, b))
    return { ...cand, fallbacks: fallbacks.slice(0, 5) }
  })

  return {
    capability: slug,
    routes,
    total: disc.total,
    source: 'sqlite-fallback',
    degraded_reason: sanitizeDegradedReason(degradedReason),
  }
}

export async function getCapabilityRoutes({
  graphStore,
  db: database,
  slug,
  protocol,
  maxPriceUsd,
  privacyTier,
  limit = 20,
  env = process.env,
} = {}) {
  const rawSlug = scalarParam(slug)?.trim() || ''
  const normalizedSlug = normalizeCapabilitySlug(rawSlug)
  const normalizedLimit = parseClampedLimit(limit, 20, 1, 100)
  const normalizedProtocol = canonicalizeProtocol(protocol)
  const parsedMaxPrice = parseNonNegativeFloat(maxPriceUsd)
  const parsedPrivacyTier = parsePrivacyTierFilter(privacyTier)

  const { store, reason } = resolveGraphReader(graphStore, env)

  if (!normalizedSlug) {
    return {
      capability: rawSlug,
      routes: [],
      total: 0,
      source: store ? 'graph' : 'sqlite-fallback',
      degraded_reason: store ? null : sanitizeDegradedReason(reason),
    }
  }

  if (normalizedProtocol === INVALID_PROTOCOL || !parsedPrivacyTier.ok) {
    return {
      capability: normalizedSlug,
      routes: [],
      total: 0,
      source: store ? 'graph' : 'sqlite-fallback',
      degraded_reason: store ? null : sanitizeDegradedReason(reason),
    }
  }

  const opts = {
    slug: normalizedSlug,
    protocol: normalizedProtocol,
    maxPriceUsd: parsedMaxPrice,
    privacyTier: parsedPrivacyTier.value,
    limit: normalizedLimit,
  }

  const baseTtlMs = resolveDiscoveryCacheTtlMs(env)
  const degradedReason = store ? null : sanitizeDegradedReason(reason)
  const ttlMs = (degradedReason === 'graph-rebuilding' && baseTtlMs > 0)
    ? Math.min(baseTtlMs, MAX_REBUILDING_CACHE_TTL_MS)
    : baseTtlMs
  const cacheKey = buildDiscoveryCacheKey({
    endpoint: 'capability-routes',
    db: database,
    store,
    degradedReason,
    params: {
      slug: normalizedSlug,
      protocol: normalizedProtocol,
      maxPriceUsd: parsedMaxPrice,
      privacyTier: parsedPrivacyTier.value,
      limit: normalizedLimit,
    },
  })

  return getOrComputeDiscoveryCache({
    key: cacheKey,
    ttlMs,
    isCacheable: isCacheableDiscoveryResult,
    compute: async () => {
      if (store) {
        try {
          return await capabilityRoutesViaGraph(store, database, opts)
        } catch (err) {
          console.warn(`[graph-search] getCapabilityRoutes graph error: ${sanitizeGraphError(err)}`)
          return capabilityRoutesViaSqlite(database, opts, 'graph-error', env)
        }
      }
      return capabilityRoutesViaSqlite(database, opts, reason, env)
    },
  })
}

// ─── 4. getServiceFallbacks ──────────────────────────────────────────────────

async function serviceFallbacksViaGraph(store, database, primaryRow, limit, privacyTier = null) {
  const serviceId = primaryRow.id
  const primaryHost = primaryRow.hostname || extractHostname(primaryRow.url)

  const privacyIds = privacyTier ? fetchPrivacyTierMatchingIds(database, privacyTier) : null
  if (privacyIds !== null && privacyIds.length === 0) {
    return { service_id: serviceId, fallbacks: [], total: 0, source: 'graph', degraded_reason: null }
  }
  const privacyChunks = privacyIds !== null ? chunkArray(privacyIds, SQLITE_IN_CHUNK_SIZE) : [null]
  const fbPrivacyPredicate = privacyIds !== null ? '\n       AND fb.id IN $privacyIds' : ''
  const sibPrivacyPredicate = privacyIds !== null ? '\n           AND sib.id IN $privacyIds' : ''

  const rawMap = new Map()

  const recordCandidate = (id, hops, priority, source, authorityScore, supplyTier) => {
    if (!id || id === serviceId) return
    const prev = rawMap.get(id)
    if (!prev || hops < prev.hops || (hops === prev.hops && priority < prev.priority)) {
      rawMap.set(id, {
        id,
        hops,
        priority,
        source,
        authority_score: authorityScore,
        supply_tier: typeof supplyTier === 'string' && supplyTier.trim() ? supplyTier.trim() : null,
      })
    }
  }

  // 1-hop incoming: (fb)-[:FALLBACK_FOR]->(p)
  const hopLimit = Math.min(200, Math.max(limit * 4, 50))
  const hop1Query = `MATCH (fb:Endpoint)-[r:FALLBACK_FOR]->(p:Endpoint {id: $serviceId})
     WHERE fb.id <> $serviceId
       AND fb.health_status = 'healthy'
       AND fb.supply_tier <> 'quarantined' AND fb.supply_tier <> 'template'
       AND fb.is_template = false AND fb.is_demo = false${fbPrivacyPredicate}
     RETURN fb.id AS id, fb.authority_score AS authority_score, fb.supply_tier AS supply_tier, r.priority AS priority, r.source AS src
     LIMIT ${hopLimit}`
  for (const chunk of privacyChunks) {
    const hop1 = await store.query(
      hop1Query,
      chunk ? { serviceId, privacyIds: chunk } : { serviceId }
    )
    for (const r of hop1) {
      recordCandidate(
        r.id,
        1,
        Number.isFinite(Number(r.priority)) ? Number(r.priority) : 100,
        r.src || 'derived',
        Number.isFinite(Number(r.authority_score)) ? Number(r.authority_score) : null,
        r.supply_tier
      )
    }
  }

  // 2-hop incoming: (fb)-[:FALLBACK_FOR]->(mid)-[:FALLBACK_FOR]->(p)
  const hop2Query = `MATCH (fb:Endpoint)-[r1:FALLBACK_FOR]->(mid:Endpoint)-[r2:FALLBACK_FOR]->(p:Endpoint {id: $serviceId})
     WHERE fb.id <> $serviceId AND mid.id <> $serviceId
       AND fb.health_status = 'healthy'
       AND fb.supply_tier <> 'quarantined' AND fb.supply_tier <> 'template'
       AND fb.is_template = false AND fb.is_demo = false
       AND r1.capability IS NOT NULL AND trim(r1.capability) <> ''
       AND r1.capability = r2.capability
       AND r1.source IN ['explicit', 'curated', 'exact_url']
       AND r2.source IN ['explicit', 'curated', 'exact_url']${fbPrivacyPredicate}
     RETURN fb.id AS id, fb.authority_score AS authority_score, fb.supply_tier AS supply_tier, r1.priority AS p1, r2.priority AS p2, r1.source AS src
     LIMIT ${hopLimit}`
  for (const chunk of privacyChunks) {
    const hop2 = await store.query(
      hop2Query,
      chunk ? { serviceId, privacyIds: chunk } : { serviceId }
    )
    for (const r of hop2) {
      const p1 = Number.isFinite(Number(r.p1)) ? Number(r.p1) : 100
      const p2 = Number.isFinite(Number(r.p2)) ? Number(r.p2) : 100
      recordCandidate(
        r.id,
        2,
        p1 + p2,
        r.src || 'derived',
        Number.isFinite(Number(r.authority_score)) ? Number(r.authority_score) : null,
        r.supply_tier
      )
    }
  }

  // If fewer than limit, supplement with shared-Capability healthy non-template siblings across distinct hosts/rails
  if (rawMap.size < limit) {
    const capRows = await store.query(
      `MATCH (p:Endpoint {id: $serviceId})-[:IMPLEMENTS]->(c:Capability)
       RETURN c.slug AS slug
       LIMIT 10`,
      { serviceId }
    )
    const slugs = capRows.map((r) => r.slug).filter(Boolean)
    if (slugs.length > 0) {
      const sibQuery = `MATCH (sib:Endpoint)-[:IMPLEMENTS]->(c:Capability)
         WHERE c.slug IN $slugs AND sib.id <> $serviceId
           AND sib.health_status = 'healthy'
           AND sib.supply_tier <> 'quarantined' AND sib.supply_tier <> 'template'
           AND sib.is_template = false AND sib.is_demo = false${sibPrivacyPredicate}
         OPTIONAL MATCH (sib)-[:HOSTED_ON]->(h:Host)
         WITH DISTINCT sib, h
         WHERE h IS NULL OR h.quarantined = false
         RETURN sib.id AS id, sib.authority_score AS authority_score, sib.supply_tier AS supply_tier, sib.hostname AS hostname, sib.protocol AS protocol
         ORDER BY sib.authority_score DESC, sib.id ASC
         LIMIT ${hopLimit}`
      for (const chunk of privacyChunks) {
        const siblingRows = await store.query(
          sibQuery,
          chunk ? { slugs, serviceId, privacyIds: chunk } : { slugs, serviceId }
        )
        for (const r of siblingRows) {
          if (primaryHost && r.hostname && r.hostname === primaryHost && r.protocol === primaryRow.protocol) {
            continue
          }
          recordCandidate(
            r.id,
            1,
            200,
            'capability_sibling',
            Number.isFinite(Number(r.authority_score)) ? Number(r.authority_score) : null,
            r.supply_tier
          )
        }
      }
    }
  }

  const candidateIds = [...rawMap.keys()]
  if (candidateIds.length === 0) {
    return { service_id: serviceId, fallbacks: [], total: 0, source: 'graph', degraded_reason: null }
  }

  const hydratedMap = hydrateServicesByIds(database, candidateIds, { includeTemplates: false, privacyTier, onlyHealthy: true })
  const hydratedIds = candidateIds.filter((id) => hydratedMap.has(id))
  const [outcomesMap, capsMap] =
    hydratedIds.length > 0
      ? await Promise.all([
          fetchGraphOutcomes(store, hydratedIds),
          fetchGraphCapabilities(store, hydratedIds, hydratedMap),
        ])
      : [new Map(), new Map()]

  const fallbacks = hydratedIds.map((id) => {
    const meta = rawMap.get(id)
    return formatFallbackCandidate(hydratedMap.get(id), {
      authorityScore: meta.authority_score,
      outcomes: outcomesMap.get(id),
      capabilities: capsMap.get(id),
      supplyTier: meta.supply_tier,
      hops: meta.hops,
      priority: meta.priority,
      fallbackSource: meta.source,
    })
  })

  fallbacks.sort((a, b) => a.hops - b.hops || compareRankedCandidates(a, b))

  return {
    service_id: serviceId,
    fallbacks: fallbacks.slice(0, limit),
    total: fallbacks.length,
    source: 'graph',
    degraded_reason: null,
  }
}

function serviceFallbacksViaSqlite(database, primaryRow, limit, degradedReason, env = process.env, privacyTier = null) {
  const serviceId = primaryRow.id
  const primaryHost = primaryRow.hostname || extractHostname(primaryRow.url)

  let privacyAllowed = null
  if (privacyTier) {
    if (!getServiceColumnSet(database).has('privacy_tier')) {
      return {
        service_id: serviceId,
        fallbacks: [],
        total: 0,
        source: 'sqlite-fallback',
        degraded_reason: sanitizeDegradedReason(degradedReason),
      }
    }
    privacyAllowed = privacyTierAllowedValues(privacyTier)
    if (privacyAllowed.length === 0) {
      return {
        service_id: serviceId,
        fallbacks: [],
        total: 0,
        source: 'sqlite-fallback',
        degraded_reason: sanitizeDegradedReason(degradedReason),
      }
    }
  }

  const rawMap = new Map()

  const recordCandidate = (id, hops, priority, source) => {
    if (!id || id === serviceId) return
    const prev = rawMap.get(id)
    if (!prev || hops < prev.hops || (hops === prev.hops && priority < prev.priority)) {
      rawMap.set(id, { id, hops, priority, source })
    }
  }

  // 1. 1-hop and 2-hop fallback_edges
  if (hasTable(database, 'fallback_edges')) {
    const hop1 = database
      .prepare('SELECT to_service_id, priority, source FROM fallback_edges WHERE from_service_id = ? ORDER BY priority ASC LIMIT 100')
      .all(serviceId)
    for (const e of hop1) {
      if (e.to_service_id === serviceId) continue
      recordCandidate(e.to_service_id, 1, e.priority ?? 100, e.source || 'explicit')
    }

    if (hop1.length > 0) {
      const fbCols = getFallbackEdgesColumnSet(database)
      if (fbCols.has('capability_slug') && fbCols.has('source')) {
        const hop2 = database
          .prepare(`
            SELECT e2.to_service_id AS to_service_id,
                   COALESCE(e1.priority, 100) + COALESCE(e2.priority, 100) AS total_priority,
                   e2.source AS source
            FROM fallback_edges e1
            JOIN fallback_edges e2
              ON e2.from_service_id = e1.to_service_id
             AND e2.capability_slug = e1.capability_slug
            WHERE e1.from_service_id = ?
              AND e1.to_service_id != ?
              AND e2.to_service_id != ?
              AND TRIM(COALESCE(e1.capability_slug, '')) != ''
              AND e1.source IN ('explicit', 'curated', 'exact_url')
              AND e2.source IN ('explicit', 'curated', 'exact_url')
            ORDER BY total_priority ASC, e2.to_service_id ASC
            LIMIT 200
          `)
          .all(serviceId, serviceId, serviceId)
        for (const e of hop2) {
          recordCandidate(e.to_service_id, 2, e.total_priority, e.source || 'explicit')
        }
      }
    }
  }

  // 2. Exact-URL siblings
  if (primaryRow.url) {
    const ptSql = privacyAllowed ? ` AND privacy_tier IN (${privacyAllowed.map(() => '?').join(', ')})` : ''
    const ptArgs = privacyAllowed ?? []
    const exactRows = database
      .prepare(`SELECT id, url FROM services WHERE url = ? AND id != ? AND ${LISTED} AND health_status = 'healthy'${ptSql} LIMIT 50`)
      .all(primaryRow.url, serviceId, ...ptArgs)
    for (const r of exactRows) {
      recordCandidate(r.id, 1, 10, 'exact_url')
    }

    // Also check normalized URL match when raw URL differs slightly
    const normPrimary = normalizeUrl(primaryRow.url)
    if (normPrimary && normPrimary !== primaryRow.url) {
      const normRows = database
        .prepare(`SELECT id FROM services WHERE url = ? AND id != ? AND ${LISTED} AND health_status = 'healthy'${ptSql} LIMIT 50`)
        .all(normPrimary, serviceId, ...ptArgs)
      for (const r of normRows) {
        recordCandidate(r.id, 1, 10, 'exact_url')
      }
    }
  }

  // 3. Shared normalized-capability healthy non-template siblings across distinct hosts/rails
  const capSlugs = new Set()
  const primaryCatSlug = normalizeCapabilitySlug(primaryRow.category)
  if (primaryCatSlug) capSlugs.add(primaryCatSlug)
  if (hasTable(database, 'endpoint_capabilities')) {
    const rows = database
      .prepare('SELECT capability_slug FROM endpoint_capabilities WHERE service_id = ?')
      .all(serviceId)
    for (const r of rows) {
      const s = normalizeCapabilitySlug(r.capability_slug)
      if (s) capSlugs.add(s)
    }
  }

  const hasScores = hasTable(database, 'graph_endpoint_scores')
  for (const slug of capSlugs) {
    const cap = buildCapabilitySqlClause(database, slug, 'fbCap', env)
    const conditions = [
      'id != @serviceId',
      LISTED,
      "health_status = 'healthy'",
      'COALESCE(is_template, 0) = 0 AND COALESCE(is_demo, 0) = 0',
      cap.clause,
    ]
    const sibParams = { serviceId, ...cap.params }
    if (privacyAllowed) {
      const ptKeys = privacyAllowed.map((tier, idx) => {
        const key = `fbPt${idx}`
        sibParams[key] = tier
        return `@${key}`
      })
      conditions.push(`services.privacy_tier IN (${ptKeys.join(', ')})`)
    }
    if (hasScores) {
      conditions.push(
        'NOT EXISTS (SELECT 1 FROM graph_endpoint_scores ges WHERE ges.service_id = services.id AND ges.is_template_cluster = 1)'
      )
    }
    const sibRows = database
      .prepare(`SELECT id, hostname, url, protocol FROM services WHERE ${conditions.join(' AND ')} LIMIT 100`)
      .all(sibParams)
    for (const r of sibRows) {
      const sibHost = r.hostname || extractHostname(r.url)
      if (primaryHost && sibHost && primaryHost === sibHost && r.protocol === primaryRow.protocol) {
        continue
      }
      recordCandidate(r.id, 1, 200, 'capability_sibling')
    }
  }

  const candidateIds = [...rawMap.keys()]
  if (candidateIds.length === 0) {
    return {
      service_id: serviceId,
      fallbacks: [],
      total: 0,
      source: 'sqlite-fallback',
      degraded_reason: sanitizeDegradedReason(degradedReason),
    }
  }

  const hydratedMap = hydrateServicesByIds(database, candidateIds, { includeTemplates: false, privacyTier, onlyHealthy: true })
  const hydratedIds = candidateIds.filter((id) => hydratedMap.has(id))
  const scoresMap = fetchSqliteScores(database, hydratedIds)
  const outcomesMap = fetchSqliteOutcomes(database, hydratedIds)
  const capsMap = fetchSqliteCapabilities(database, [...hydratedMap.values()])

  const fallbacks = hydratedIds.map((id) => {
    const meta = rawMap.get(id)
    const row = hydratedMap.get(id)
    const scoreInfo = scoresMap.get(id)
    return formatFallbackCandidate(row, {
      authorityScore: scoreInfo?.authority_score,
      outcomes: outcomesMap.get(id),
      capabilities: capsMap.get(id),
      supplyTier: computeSupplyTier(row, scoreInfo?.is_template_cluster === true, false),
      hops: meta.hops,
      priority: meta.priority,
      fallbackSource: meta.source,
    })
  })

  fallbacks.sort((a, b) => a.hops - b.hops || compareRankedCandidates(a, b))

  return {
    service_id: serviceId,
    fallbacks: fallbacks.slice(0, limit),
    total: fallbacks.length,
    source: 'sqlite-fallback',
    degraded_reason: sanitizeDegradedReason(degradedReason),
  }
}

export async function getServiceFallbacks({
  graphStore,
  db: database,
  serviceId,
  privacyTier,
  limit = 10,
  env = process.env,
} = {}) {
  const id = scalarParam(serviceId)?.trim()
  if (!id) return null

  const primaryRow = database
    .prepare(`SELECT id, url, protocol, category, hostname FROM services WHERE id = ? AND ${ACTIVE}`)
    .get(id)
  if (!primaryRow) return null

  const normalizedLimit = parseClampedLimit(limit, 10, 1, 50)
  const parsedPrivacyTier = parsePrivacyTierFilter(privacyTier)
  const { store, reason } = resolveGraphReader(graphStore, env)

  if (!parsedPrivacyTier.ok) {
    return {
      service_id: primaryRow.id,
      fallbacks: [],
      total: 0,
      source: store ? 'graph' : 'sqlite-fallback',
      degraded_reason: store ? null : sanitizeDegradedReason(reason),
    }
  }

  if (store) {
    try {
      return await serviceFallbacksViaGraph(store, database, primaryRow, normalizedLimit, parsedPrivacyTier.value)
    } catch (err) {
      console.warn(`[graph-search] getServiceFallbacks graph error: ${sanitizeGraphError(err)}`)
      return serviceFallbacksViaSqlite(database, primaryRow, normalizedLimit, 'graph-error', env, parsedPrivacyTier.value)
    }
  }

  return serviceFallbacksViaSqlite(database, primaryRow, normalizedLimit, reason, env, parsedPrivacyTier.value)
}
