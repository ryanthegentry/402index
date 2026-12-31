import { SQLITE_VEC_AVAILABLE } from '../db.js'
import { ACTIVE, LISTED } from '../services/visibility.js'
import { isGraphSearchEnabled, computeSupplyTier } from '../graph/sync.js'
import { queryGraphServiceRanking, fetchSqliteCapabilities, scalarParam } from './graph-search.js'
import {
  VALID_SOURCE,
  SORT_COLUMNS,
  SUPPORTED_SERVICE_QUERY_PARAMS,
  findUnsupportedServiceQueryParams,
  pickPublicServiceFilters,
} from './service-params.js'
import {
  setVecClock,
  vecNow,
  getVecKnnCache,
  setVecKnnCache,
  resetVecKnnCache,
  isVecCircuitOpen,
  recordVecScanTiming,
  resetVecCircuitState,
} from './vec-cache.js'

export {
  VALID_SOURCE,
  SUPPORTED_SERVICE_QUERY_PARAMS,
  findUnsupportedServiceQueryParams,
  pickPublicServiceFilters,
  setVecClock,
  resetVecKnnCache,
  resetVecCircuitState,
}

// Replicates SQLite's default NOCASE collation: folds only ASCII A-Z → a-z.
// Non-ASCII characters (accented letters, etc.) are left untouched, matching
// SQLite NOCASE which is accent-sensitive. Used in JS comparisons to stay
// consistent with the SQL LIKE path.
const asciiLower = (s) => s.replace(/[A-Z]/g, c => c.toLowerCase())

const VALID_HEALTH = new Set(['healthy', 'degraded', 'down', 'unknown'])
const VALID_PROBE_STATUS = new Set(['probeable', 'unprobeable'])

const RELATED_PROTOCOLS_SQL = `(SELECT CASE WHEN COUNT(*) = 0 THEN '[]' ELSE json_group_array(s2.protocol) END FROM services s2 WHERE s2.url = services.url AND s2.id != services.id AND (s2.status = 'active' OR s2.status IS NULL) AND (s2.provider_deleted = 0 OR s2.provider_deleted IS NULL)) as related_protocols`

export const API_COLUMNS = 'id, name, description, url, protocol, price_sats, price_usd, payment_asset, payment_network, category, provider, source, featured, health_status, probe_status, uptime_30d, latency_p50_ms, last_checked, registered_at, http_method, reliability_score, x402_payment_valid, domain_verified, x402_facilitator_reachable, x402_asset_known, l402_compliant, l402_degrade_reason, l402_format, lnget_compatible, ' + RELATED_PROTOCOLS_SQL
export const PAGE_COLUMNS = 'id, name, url, protocol, price_sats, price_usd, payment_asset, payment_network, category, provider, source, featured, health_status, probe_status, latency_p50_ms, reliability_score, x402_payment_valid, domain_verified'

const DEFAULT_ORDER = `ORDER BY
    featured DESC,
    domain_verified DESC,
    CASE WHEN featured = 1 THEN 0 ELSE CASE WHEN category != 'uncategorized' THEN 0 ELSE 1 END END,
    CASE health_status WHEN 'healthy' THEN 0 WHEN 'degraded' THEN 1 WHEN 'down' THEN 2 WHEN 'unknown' THEN 3 END,
    name`

const GRAPH_SCORES_LEFT_JOIN = 'LEFT JOIN graph_endpoint_scores ges ON ges.service_id = services.id'

const GRAPH_DEMOTED_DEFAULT_ORDER = `ORDER BY
    CASE WHEN COALESCE(is_template, 0) = 1 OR COALESCE(is_demo, 0) = 1 OR EXISTS (SELECT 1 FROM graph_endpoint_scores ges WHERE ges.service_id = services.id AND ges.is_template_cluster = 1) THEN 1 ELSE 0 END ASC,
    featured DESC,
    domain_verified DESC,
    COALESCE((SELECT ges.authority_score FROM graph_endpoint_scores ges WHERE ges.service_id = services.id), 0) DESC,
    CASE WHEN featured = 1 THEN 0 ELSE CASE WHEN category != 'uncategorized' THEN 0 ELSE 1 END END,
    CASE health_status WHEN 'healthy' THEN 0 WHEN 'degraded' THEN 1 WHEN 'down' THEN 2 WHEN 'unknown' THEN 3 END,
    name`

const GRAPH_DEMOTED_JOIN_ORDER = `ORDER BY
    CASE WHEN COALESCE(is_template, 0) = 1 OR COALESCE(is_demo, 0) = 1 OR COALESCE(ges.is_template_cluster, 0) = 1 THEN 1 ELSE 0 END ASC,
    featured DESC,
    domain_verified DESC,
    COALESCE(ges.authority_score, 0) DESC,
    CASE WHEN featured = 1 THEN 0 ELSE CASE WHEN category != 'uncategorized' THEN 0 ELSE 1 END END,
    CASE health_status WHEN 'healthy' THEN 0 WHEN 'degraded' THEN 1 WHEN 'down' THEN 2 WHEN 'unknown' THEN 3 END,
    name`

function wantsExcludeTemplatesFlag(raw) {
  const val = Array.isArray(raw) ? raw[0] : raw
  return val === true || val === 'true' || val === '1'
}

/**
 * Pure option normalizer for service queries:
 * - Coerces string/filter options through scalarParam() (prevents Express 5 repeated-param array crashes)
 * - Resolves `q` with canonical precedence over `search` (non-empty trimmed `q` wins, including `q=*`), stripping `search`
 * - Resolves `health` with canonical precedence over `health_status`, stripping `health_status`
 */
export function normalizeServiceQueryOpts(opts = {}) {
  const input = opts && typeof opts === 'object' ? opts : {}
  const {
    search,
    health_status,
    q,
    health,
    protocol,
    category,
    source,
    probe_status,
    featured,
    max_price_usd,
    payment_asset,
    payment_valid,
    verified,
    l402_compliant,
    l402_format,
    lnget_compatible,
    exclude_templates,
    sort,
    order,
    rawLimit,
    rawOffset,
    quarantined,
    _hasGraphScores,
    _useGraphDemotion,
    _useGraphJoin,
    ...rest
  } = input

  const rawQ = scalarParam(q)
  const rawSearch = scalarParam(search)
  const resolvedQ = (rawQ !== undefined && rawQ.trim() !== '')
    ? rawQ
    : (rawSearch !== undefined && rawSearch.trim() !== '' ? rawSearch : undefined)

  const rawHealth = scalarParam(health)
  const rawHealthStatus = scalarParam(health_status)
  const resolvedHealth = (rawHealth !== undefined && rawHealth.trim() !== '')
    ? rawHealth
    : (rawHealthStatus !== undefined && rawHealthStatus.trim() !== '' ? rawHealthStatus : undefined)

  const out = {}
  for (const [k, v] of Object.entries(rest)) {
    const coerced = scalarParam(v)
    if (coerced !== undefined) out[k] = coerced
  }

  const scalarFields = {
    protocol,
    category,
    source,
    probe_status,
    featured,
    max_price_usd,
    payment_asset,
    payment_valid,
    verified,
    l402_compliant,
    l402_format,
    lnget_compatible,
    exclude_templates,
    sort,
    order,
    rawLimit,
    rawOffset,
    quarantined,
  }
  for (const [k, v] of Object.entries(scalarFields)) {
    const coerced = scalarParam(v)
    if (coerced !== undefined) out[k] = coerced
  }

  if (resolvedQ !== undefined) out.q = resolvedQ
  if (resolvedHealth !== undefined) out.health = resolvedHealth
  if (_hasGraphScores !== undefined) out._hasGraphScores = _hasGraphScores
  if (_useGraphDemotion !== undefined) out._useGraphDemotion = _useGraphDemotion
  if (_useGraphJoin !== undefined) out._useGraphJoin = _useGraphJoin

  return out
}

function hasGraphEndpointScoresTable(database) {
  try {
    return Boolean(
      database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'graph_endpoint_scores'").get()
    )
  } catch {
    return false
  }
}

/**
 * Build a WHERE clause + params + ORDER BY for querying the services table.
 *
 * @param {object} opts
 * @param {string} [opts.protocol]
 * @param {string} [opts.category]
 * @param {string} [opts.health]
 * @param {string} [opts.source]
 * @param {string} [opts.q] - Full-text search across name, description, and url
 * @param {string} [opts.featured] - 'true' or '1' to filter featured only
 * @param {string} [opts.max_price_usd] - Maximum price in USD (ignored if not a valid number)
 * @param {string} [opts.payment_asset]
 * @param {string} [opts.payment_valid] - 'true'/'1' (valid paywall: x402 payment_valid=1 or L402/MPP healthy) or 'false'/'0' (complement)
 * @param {string} [opts.verified] - 'true' or '1' to filter verified services (x402: payment_valid, L402+MPP: healthy)
 * @param {string} [opts.sort] - Sort column: 'name', 'price', 'latency', 'uptime'
 * @param {string} [opts.order] - Sort direction: 'asc' or 'desc'
 * @param {string|number} [opts.rawLimit] - Results per page (1-200, default 50)
 * @param {string|number} [opts.rawOffset] - Pagination offset (default 0)
 * @returns {{ where: string, params: object, orderBy: string, limit: number, offset: number }}
 */
export function buildServiceQuery(opts = {}) {
  const normalized = normalizeServiceQueryOpts(opts)
  const {
    protocol,
    category,
    health,
    source,
    probe_status,
    q,
    featured,
    max_price_usd,
    payment_asset,
    payment_valid,
    verified,
    l402_compliant,
    l402_format,
    lnget_compatible,
    exclude_templates,
    sort,
    order,
    rawLimit,
    rawOffset,
    quarantined,
    _hasGraphScores,
    _useGraphDemotion,
    _useGraphJoin,
  } = normalized

  const useJoin = Boolean(_useGraphJoin && _hasGraphScores !== false)
  const join = useJoin ? GRAPH_SCORES_LEFT_JOIN : ''

  // Fix: use nullish coalescing to handle limit=0 correctly (0 is falsy but valid input)
  const parsedLimit = parseInt(rawLimit)
  const limit = Math.min(Math.max(Number.isNaN(parsedLimit) ? 50 : parsedLimit, 1), 200)

  const parsedOffset = parseInt(rawOffset)
  const offset = Math.max(Number.isNaN(parsedOffset) ? 0 : parsedOffset, 0)

  // quarantined=true opts back in to rows on quarantined hosts (src/services/visibility.js).
  const conditions = [quarantined === true || quarantined === 'true' ? ACTIVE : LISTED]
  const params = {}

  if (protocol) {
    conditions.push('protocol = @protocol COLLATE NOCASE')
    params.protocol = protocol
  }
  if (category) {
    conditions.push("(category = @category OR category LIKE @categoryPrefix)")
    params.category = category
    params.categoryPrefix = category + '/%'
  }
  if (health && VALID_HEALTH.has(health)) {
    conditions.push('health_status = @health')
    params.health = health
  }
  if (source && VALID_SOURCE.has(source)) {
    conditions.push(
      "services.source IN (WITH RECURSIVE _ds(source) AS (SELECT MIN(source) FROM services UNION ALL SELECT (SELECT MIN(source) FROM services WHERE services.source > _ds.source) FROM _ds WHERE _ds.source IS NOT NULL) SELECT source FROM _ds WHERE source = @source OR instr(',' || source || ',', ',' || @source || ',') > 0)"
    )
    params.source = source
  }
  if (probe_status && VALID_PROBE_STATUS.has(probe_status)) {
    conditions.push('probe_status = @probe_status')
    params.probe_status = probe_status
  }
  if (max_price_usd) {
    const parsed = parseFloat(max_price_usd)
    if (!Number.isNaN(parsed)) {
      conditions.push('price_usd <= @max_price_usd')
      params.max_price_usd = parsed
    }
  }
  if (payment_asset) {
    conditions.push('payment_asset = @payment_asset')
    params.payment_asset = payment_asset
  }
  if (q && q !== '*') {
    const escaped = q.replace(/[%_\\]/g, '\\$&')
    conditions.push("(name LIKE @q ESCAPE '\\' OR description LIKE @q ESCAPE '\\' OR url LIKE @q ESCAPE '\\')")
    params.q = `%${escaped}%`
  }
  if (featured === 'true' || featured === '1') {
    conditions.push('featured = 1')
  }
  if (payment_valid === 'true' || payment_valid === '1') {
    conditions.push("((protocol = 'x402' AND x402_payment_valid = 1) OR (protocol = 'L402' AND health_status = 'healthy') OR (protocol = 'MPP' AND health_status = 'healthy'))")
  } else if (payment_valid === 'false' || payment_valid === '0') {
    conditions.push("((protocol = 'x402' AND (x402_payment_valid = 0 OR x402_payment_valid IS NULL)) OR (protocol = 'L402' AND (health_status != 'healthy' OR health_status IS NULL)) OR (protocol = 'MPP' AND (health_status != 'healthy' OR health_status IS NULL)))")
  }
  if (verified === 'true' || verified === '1') {
    conditions.push(`(
      (protocol = 'x402' AND x402_payment_valid = 1)
      OR (protocol = 'L402' AND health_status = 'healthy')
      OR (protocol = 'MPP' AND health_status = 'healthy')
    )`)
  }
  if (l402_format) {
    const sanitized = l402_format.replace(/[^a-z0-9_]/g, '')
    conditions.push('l402_format = @l402_format')
    params.l402_format = sanitized
  }
  if (lnget_compatible === 'true' || lnget_compatible === '1') {
    conditions.push('lnget_compatible = 1')
  } else if (lnget_compatible === 'false' || lnget_compatible === '0') {
    conditions.push('lnget_compatible = 0')
  }
  if (l402_compliant === 'true' || l402_compliant === '1') {
    conditions.push("l402_format IN ('v2_tlv', 'v1_binary')")
  } else if (l402_compliant === 'false' || l402_compliant === '0') {
    conditions.push("l402_format IN ('v0_text', 'json', 'unknown')")
  }
  if (wantsExcludeTemplatesFlag(exclude_templates)) {
    if (useJoin) {
      conditions.push('(COALESCE(is_template, 0) = 0 AND COALESCE(is_demo, 0) = 0 AND COALESCE(ges.is_template_cluster, 0) = 0)')
    } else if (_hasGraphScores !== false) {
      conditions.push(
        '(COALESCE(is_template, 0) = 0 AND COALESCE(is_demo, 0) = 0 AND NOT EXISTS (SELECT 1 FROM graph_endpoint_scores ges WHERE ges.service_id = services.id AND ges.is_template_cluster = 1))'
      )
    } else {
      conditions.push('(COALESCE(is_template, 0) = 0 AND COALESCE(is_demo, 0) = 0)')
    }
  }

  const where = conditions.length > 0 ? 'WHERE ' + conditions.join(' AND ') : ''

  const sortCol = SORT_COLUMNS[sort]
  const sortDir = order === 'desc' ? 'DESC' : 'ASC'
  const orderBy = sortCol
    ? `ORDER BY featured DESC, ${sortCol} ${sortDir}`
    : (_useGraphDemotion ? (useJoin ? GRAPH_DEMOTED_JOIN_ORDER : GRAPH_DEMOTED_DEFAULT_ORDER) : DEFAULT_ORDER)

  return { join, where, params, orderBy, limit, offset }
}

function enrichApiServiceRows(db, rows, columns, hasGraphScores) {
  if (columns !== API_COLUMNS || !Array.isArray(rows) || rows.length === 0) return rows

  let colNames
  try {
    colNames = new Set(db.prepare('PRAGMA table_info(services)').all().map((c) => c.name))
  } catch {
    colNames = new Set()
  }

  const ids = rows.map((r) => r.id).filter(Boolean)
  const metaById = new Map()
  if (ids.length > 0) {
    const metaCols = ['id']
    for (const c of ['supply_tier', 'is_template', 'is_demo', 'verified', 'status']) {
      if (colNames.has(c)) metaCols.push(c)
    }
    const placeholders = ids.map(() => '?').join(', ')
    try {
      const metaRows = db
        .prepare(`SELECT ${metaCols.join(', ')} FROM services WHERE id IN (${placeholders})`)
        .all(...ids)
      for (const m of metaRows) metaById.set(m.id, m)
    } catch {
      // Minimal test DB fallback
    }
  }

  const tplClusterById = new Map()
  if (hasGraphScores && ids.length > 0) {
    const placeholders = ids.map(() => '?').join(', ')
    try {
      const scoreRows = db
        .prepare(`SELECT service_id, is_template_cluster FROM graph_endpoint_scores WHERE service_id IN (${placeholders})`)
        .all(...ids)
      for (const r of scoreRows) {
        if (r.is_template_cluster === 1) tplClusterById.set(r.service_id, true)
      }
    } catch {
      // Minimal test DB fallback
    }
  }

  const capsMap = fetchSqliteCapabilities(db, rows)
  for (const s of rows) {
    const meta = metaById.get(s.id) || {}
    s.supply_tier = computeSupplyTier({ ...s, ...meta }, tplClusterById.get(s.id) === true, false)
    s.capabilities = capsMap.get(s.id) || []
  }
  return rows
}

/** Run a paginated service query with COUNT + SELECT. */
export function queryServices(db, opts = {}, columns = API_COLUMNS) {
  const normalized = normalizeServiceQueryOpts(opts)
  const hasGraphScores = hasGraphEndpointScoresTable(db)
  const useGraphDemotion = isGraphSearchEnabled() && hasGraphScores
  const wantsExcludeTemplates = wantsExcludeTemplatesFlag(normalized?.exclude_templates)
  const useGraphJoin = hasGraphScores && (useGraphDemotion || wantsExcludeTemplates)
  const { join, where, params, orderBy, limit, offset } = buildServiceQuery({
    ...normalized,
    _hasGraphScores: hasGraphScores,
    _useGraphDemotion: useGraphDemotion,
    _useGraphJoin: useGraphJoin,
  })
  const countJoin = wantsExcludeTemplates ? join : ''
  const total = db.prepare(`SELECT COUNT(*) as c FROM services ${countJoin} ${where}`).get(params).c
  const services = db.prepare(
    `SELECT ${columns} FROM services ${join} ${where} ${orderBy} LIMIT @limit OFFSET @offset`
  ).all({ ...params, limit, offset })
  for (const s of services) {
    if (typeof s.related_protocols === 'string') {
      s.related_protocols = JSON.parse(s.related_protocols)
    }
  }
  enrichApiServiceRows(db, services, columns, hasGraphScores)
  return { services, total, limit, offset }
}

/**
 * Convert Euclidean L2 distance between unit-length vectors to cosine similarity.
 * For ||a|| = ||b|| = 1: d² = 2 - 2·cos(θ) ⇒ cos(θ) = 1 - d²/2.
 * Fails closed to -1 on non-number, non-finite, or negative inputs.
 */
export function l2DistanceToCosineSimilarity(d) {
  if (typeof d !== 'number' || !Number.isFinite(d) || d < 0) return -1
  return Math.max(-1, Math.min(1, 1 - (d * d) / 2))
}

/**
 * Build a 5-tier hybrid re-rank comparator.
 * Pure function — no DB access, no side effects.
 */
export function buildHybridComparator({ q, likeNameIdSet, likeDescIdSet, semanticScores, graphSignals }) {
  const qLower = asciiLower(q)
  return (a, b) => {
    if (graphSignals) {
      const aTpl = (a.is_template === 1 || a.is_demo === 1 || graphSignals.get(a.id)?.is_template_cluster === true) ? 1 : 0
      const bTpl = (b.is_template === 1 || b.is_demo === 1 || graphSignals.get(b.id)?.is_template_cluster === true) ? 1 : 0
      if (aTpl !== bTpl) return aTpl - bTpl
    }

    // Tier A: exact name match — uses asciiLower() to match SQLite NOCASE semantics exactly
    const aExact = a.name && asciiLower(a.name) === qLower ? 1 : 0
    const bExact = b.name && asciiLower(b.name) === qLower ? 1 : 0
    if (bExact !== aExact) return bExact - aExact

    // Tier B: LIKE match on name
    const aName = likeNameIdSet.has(a.id) ? 1 : 0
    const bName = likeNameIdSet.has(b.id) ? 1 : 0
    if (bName !== aName) return bName - aName

    // Tier C: LIKE match on description
    const aDesc = likeDescIdSet.has(a.id) ? 1 : 0
    const bDesc = likeDescIdSet.has(b.id) ? 1 : 0
    if (bDesc !== aDesc) return bDesc - aDesc

    // Tier D: cosine similarity DESC
    const aCos = semanticScores.get(a.id) ?? 0
    const bCos = semanticScores.get(b.id) ?? 0
    if (bCos !== aCos) return bCos - aCos

    // Tier E: DEFAULT_ORDER cascade
    const aFeat = a.featured || 0
    const bFeat = b.featured || 0
    if (bFeat !== aFeat) return bFeat - aFeat

    const aDv = a.domain_verified || 0
    const bDv = b.domain_verified || 0
    if (bDv !== aDv) return bDv - aDv

    if (graphSignals) {
      const aAuth = graphSignals.get(a.id)?.authority_score ?? 0
      const bAuth = graphSignals.get(b.id)?.authority_score ?? 0
      if (bAuth !== aAuth) return bAuth - aAuth
    }

    const aCat = (a.category && a.category !== 'uncategorized') ? 0 : 1
    const bCat = (b.category && b.category !== 'uncategorized') ? 0 : 1
    if (aCat !== bCat) return aCat - bCat

    const healthOrder = { healthy: 0, degraded: 1, down: 2, unknown: 3 }
    const aH = healthOrder[a.health_status] ?? 3
    const bH = healthOrder[b.health_status] ?? 3
    if (aH !== bH) return aH - bH

    return (a.name || '').localeCompare(b.name || '')
  }
}

/**
 * Hybrid query: combines LIKE results with semantic (embedding) results.
 * Falls back to LIKE-only on any semantic failure.
 * Returns { services, total, limit, offset, degradedReason }.
 */
export async function queryServicesHybrid(db, opts, columns = API_COLUMNS) {
  const baseOpts = normalizeServiceQueryOpts(opts)
  const { q, sort } = baseOpts

  // No q → delegate to existing queryServices
  if (!q) return { ...queryServices(db, baseOpts, columns), degradedReason: null, semantic_cap: false }

  // q=* → match-all shortcut (no semantic)
  if (q === '*') return { ...queryServices(db, baseOpts, columns), degradedReason: null, semantic_cap: false }

  // NFC-normalize q at entry: unifies decomposed (NFD) input with NFC-stored service names,
  // and ensures all downstream JS comparisons operate on the same normalization form as SQL.
  const qNormalized = (typeof q === 'string' && q) ? q.normalize('NFC') : q
  const normalizedOpts = qNormalized !== q ? { ...baseOpts, q: qNormalized } : baseOpts

  // Explicit sort → skip re-rank, run LIKE-only with requested sort
  if (sort && SORT_COLUMNS[sort]) {
    return { ...queryServices(db, normalizedOpts, columns), degradedReason: null, semantic_cap: false }
  }

  // ─── Run LIKE query (always authoritative) ───────────────────────────────
  const hasGraphScores = hasGraphEndpointScoresTable(db)
  const useGraphDemotion = isGraphSearchEnabled() && hasGraphScores
  const wantsExcludeTemplates = wantsExcludeTemplatesFlag(normalizedOpts?.exclude_templates)
  const useGraphJoin = hasGraphScores && (useGraphDemotion || wantsExcludeTemplates)
  const { join, where, params, orderBy, limit, offset } = buildServiceQuery({
    ...normalizedOpts,
    _hasGraphScores: hasGraphScores,
    _useGraphDemotion: useGraphDemotion,
    _useGraphJoin: useGraphJoin,
  })
  const countJoin = wantsExcludeTemplates ? join : ''
  // Ensure LIKE fetch covers the requested pagination window + headroom for re-rank union
  const likeCap = Math.max(1000, offset + limit)
  const likeServices = db.prepare(
    `SELECT ${columns} FROM services ${join} ${where} ${orderBy} LIMIT @_likeCap`
  ).all({ ...params, _likeCap: likeCap })
  for (const s of likeServices) {
    if (typeof s.related_protocols === 'string') s.related_protocols = JSON.parse(s.related_protocols)
  }

  const returnLikeOnly = (reason) => {
    const total = db.prepare(`SELECT COUNT(*) as c FROM services ${countJoin} ${where}`).get(params).c
    const paged = likeServices.slice(offset, offset + limit)
    enrichApiServiceRows(db, paged, columns, hasGraphScores)
    return { services: paged, total, limit, offset, degradedReason: reason, semantic_cap: false }
  }

  // ─── Attempt semantic path ───────────────────────────────────────────────
  // 1. Preserve 'no-api-key' whenever OPENAI_API_KEY is unset (even if breaker is open or cache is warm).
  if (!process.env.OPENAI_API_KEY) {
    return returnLikeOnly('no-api-key')
  }

  let semanticScores = new Map() // service_id → cosine score
  let vecDegraded = null
  let vecRowCount = 0
  const K = Math.max(50, limit) // top-K semantic window; semantic_cap = true when saturated
  let knnCacheHit = false

  // 2. When sqlite-vec is available: serve KNN cache hits even while the slow-vec breaker is open;
  //    on a miss, check the slow-vec breaker BEFORE calling embedQueryForRead().
  if (SQLITE_VEC_AVAILABLE) {
    const cachedKnn = getVecKnnCache(db, qNormalized, K)
    if (cachedKnn) {
      semanticScores = cachedKnn.semanticScores
      vecRowCount = cachedKnn.rawRowCount
      knnCacheHit = true
    } else if (isVecCircuitOpen()) {
      return returnLikeOnly('vec-slow-circuit')
    }
  }

  if (!knnCacheHit) {
    // 3. Embed query via OpenAI (with its own query embedding cache + OpenAI circuit breaker).
    const { embedQueryForRead } = await import('../services/embeddings.js')
    const { embedding, degradedReason } = await embedQueryForRead(qNormalized, 1500)

    if (degradedReason || !embedding) {
      return returnLikeOnly(degradedReason || 'embed-error')
    }

    // 4. Re-check KNN cache (without double-counting misses) and slow-vec breaker after await,
    //    then execute synchronous sqlite-vec KNN scan, cache clean results, and trip breaker if slow.
    if (SQLITE_VEC_AVAILABLE) {
      const postAwaitCachedKnn = getVecKnnCache(db, qNormalized, K, { countMiss: false })
      if (postAwaitCachedKnn) {
        semanticScores = postAwaitCachedKnn.semanticScores
        vecRowCount = postAwaitCachedKnn.rawRowCount
        knnCacheHit = true
      } else if (isVecCircuitOpen()) {
        return returnLikeOnly('vec-slow-circuit')
      } else {
        const startedAt = vecNow()
        try {
          const blob = Buffer.from(embedding.buffer)
          const rows = db.prepare(
            `SELECT service_id, distance FROM vec_service_embeddings WHERE embedding MATCH ? ORDER BY distance LIMIT ?`
          ).all(blob, K)
          const finishedAt = vecNow()
          vecRowCount = rows.length

          if (rows.length === 0) {
            // Separate "index not populated yet" from "no neighbours for this query".
            // Only reached when KNN returns nothing, so this COUNT stays off the hot path.
            const indexed = db.prepare('SELECT COUNT(*) as c FROM vec_service_embeddings').get().c
            if (indexed === 0) vecDegraded = 'vec-unbuilt'
          }

          for (const row of rows) {
            // vec0 uses default L2 distance; skip corrupt non-finite/negative rows
            // (e.g. NaN vectors produce distance: null) before converting to cosine.
            if (typeof row.distance !== 'number' || !Number.isFinite(row.distance) || row.distance < 0) continue
            semanticScores.set(row.service_id, l2DistanceToCosineSimilarity(row.distance))
          }

          if (!vecDegraded) {
            setVecKnnCache(db, qNormalized, K, semanticScores, vecRowCount, { now: finishedAt })
            const timing = recordVecScanTiming(startedAt, finishedAt)
            if (timing.tripped && timing.tripReason === 'consecutive-slow') {
              console.warn(
                `[search] slow vec scan tripped circuit: ${timing.elapsedMs}ms for k=${K} (${timing.consecutiveCount} consecutive scans > ${timing.budgetMs}ms, cooldown ${timing.cooldownMs}ms)`
              )
            } else if (timing.tripped) {
              console.warn(
                `[search] slow vec scan tripped circuit: ${timing.elapsedMs}ms for k=${K} (trip ${timing.tripMs}ms, cooldown ${timing.cooldownMs}ms)`
              )
            } else if (timing.budgetMs > 0 && timing.elapsedMs > timing.budgetMs) {
              console.warn(`[search] slow vec scan: ${timing.elapsedMs}ms for k=${K} (budget ${timing.budgetMs}ms)`)
            }
          }
        } catch (err) {
          // A thrown error is not a deadline. Calling it `vec-deadline` is precisely how
          // the missing-index bug hid: the log blamed a timeout that never happened while
          // the real message — `no such table: vec_service_embeddings` — was swallowed.
          console.warn(`[search] vec query failed: ${err.message}`)
          vecDegraded = 'vec-error'
        }
      }
    } else {
      // There is no second vector store to fall back to: service_embeddings stopped holding
      // vectors on 2026-10-27, and the pure-JS cosine scan over it refused to run above
      // 5,000 rows anyway. Say so rather than return LIKE results that look semantic.
      vecDegraded = 'vec-unavailable'
    }

    if (vecDegraded) {
      return returnLikeOnly(vecDegraded)
    }
  }

  // ─── Union candidates ────────────────────────────────────────────────────
  const likeIdSet = new Set(likeServices.map(s => s.id))
  const semanticIds = [...semanticScores.keys()].filter(id => !likeIdSet.has(id))

  // Fetch semantic-only services with ALL user filters applied (not just status/provider_deleted)
  let semanticOnlyServices = []
  if (semanticIds.length > 0) {
    const noQOpts = {
      ...normalizedOpts,
      q: undefined,
      search: undefined,
      rawLimit: undefined,
      rawOffset: undefined,
      _hasGraphScores: hasGraphScores,
      _useGraphJoin: hasGraphScores && wantsExcludeTemplates,
    }
    const { join: filterJoin, where: filterWhere, params: filterParams } = buildServiceQuery(noQOpts)
    const idParams = {}
    const idNames = semanticIds.map((id, i) => {
      const key = `_semId${i}`
      idParams[key] = id
      return `@${key}`
    })
    const semWhere = filterWhere
      ? `${filterWhere} AND services.id IN (${idNames.join(',')})`
      : `WHERE services.id IN (${idNames.join(',')})`
    semanticOnlyServices = db.prepare(
      `SELECT ${columns} FROM services ${filterJoin} ${semWhere}`
    ).all({ ...filterParams, ...idParams })
    for (const s of semanticOnlyServices) {
      if (typeof s.related_protocols === 'string') s.related_protocols = JSON.parse(s.related_protocols)
    }
    // Post-filter: remove services that would LIKE-match q (prevent double-counting).
    // Uses asciiLower() to match SQLite NOCASE semantics exactly; q is NFC-normalized at entry.
    const needle = asciiLower(qNormalized)
    semanticOnlyServices = semanticOnlyServices.filter(s => {
      const n = asciiLower(s.name || '')
      const d = asciiLower(s.description || '')
      const u = asciiLower(s.url || '')
      return !n.includes(needle) && !d.includes(needle) && !u.includes(needle)
    })
  }

  // True LIKE count (uncapped) + semantic-only count (post-overlap-filter)
  const likeCount = db.prepare(`SELECT COUNT(*) as c FROM services ${countJoin} ${where}`).get(params).c
  const total = likeCount + semanticOnlyServices.length

  const allCandidates = [...likeServices, ...semanticOnlyServices]

  // ─── 5-tier composite re-rank ────────────────────────────────────────────
  // Build LIKE match sets using asciiLower() to match SQLite NOCASE semantics
  const likeNameIdSet = new Set()
  const likeDescIdSet = new Set()
  const qLower = asciiLower(qNormalized)
  for (const s of allCandidates) {
    if (s.name && asciiLower(s.name).includes(qLower)) likeNameIdSet.add(s.id)
    if (s.description && asciiLower(s.description).includes(qLower)) likeDescIdSet.add(s.id)
  }

  let graphSignals
  if (useGraphDemotion && allCandidates.length > 0) {
    const rankRes = await queryGraphServiceRanking(undefined, db, {
      ids: allCandidates.map((s) => s.id),
    })
    graphSignals = rankRes.signals
  }

  allCandidates.sort(buildHybridComparator({ q: qNormalized, likeNameIdSet, likeDescIdSet, semanticScores, graphSignals }))

  // Apply pagination
  const paged = allCandidates.slice(offset, offset + limit)
  enrichApiServiceRows(db, paged, columns, hasGraphScores)
  // semantic_cap is true only when the sqlite-vec ANN query saturated its K budget.
  // Measure against raw KNN rows returned so skipped corrupt rows don't hide saturation.
  const vecTruncated = SQLITE_VEC_AVAILABLE && vecRowCount === K
  return { services: paged, total, limit, offset, degradedReason: null, semantic_cap: vecTruncated }
}
