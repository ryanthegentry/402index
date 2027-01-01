import { SQLITE_VEC_AVAILABLE } from '../db.js'
import { getActiveVecWorkerForDb } from '../services/vec-worker.js'
import { ACTIVE, LISTED } from '../services/visibility.js'
import { isGraphSearchEnabled, computeSupplyTier } from '../graph/sync.js'
import {
  queryGraphServiceRanking,
  fetchSqliteCapabilities,
  scalarParam,
  hasTable,
  getServiceColumnSet,
  parsePrivacyTierFilter,
  privacyTierAllowedValues,
} from './graph-search.js'
import {
  VALID_SOURCE,
  SORT_COLUMNS,
  DEFAULT_SORT_ORDER,
  SUPPORTED_SERVICE_QUERY_PARAMS,
  findUnsupportedServiceQueryParams,
  pickPublicServiceFilters,
  asciiLower,
  classifyQueryShape,
} from './service-params.js'
import { getOrComputeServicesCount } from './services-count-cache.js'
import {
  FIXED_VEC_KNN_K,
  setVecClock,
  vecNow,
  getVecKnnCache,
  setVecKnnCache,
  resetVecKnnCache,
  isVecCircuitOpen,
  tryAcquireVecCircuitTrial,
  releaseVecCircuitTrial,
  recordVecScanTiming,
  resetVecCircuitState,
} from './vec-cache.js'

export {
  VALID_SOURCE,
  SUPPORTED_SERVICE_QUERY_PARAMS,
  findUnsupportedServiceQueryParams,
  pickPublicServiceFilters,
  classifyQueryShape,
  setVecClock,
  resetVecKnnCache,
  resetVecCircuitState,
}

const VALID_HEALTH = new Set(['healthy', 'degraded', 'down', 'unknown'])
const VALID_PROBE_STATUS = new Set(['probeable', 'unprobeable'])
const OPTIONAL_ENRICH_COLS = ['supply_tier', 'privacy_tier', 'is_template', 'is_demo', 'verified', 'status']
const SQLITE_IN_CHUNK_SIZE = 900
const CURSOR_BASE64URL_RE = /^[A-Za-z0-9_-]+$/
const RESOLVE_MATCHING_SOURCES_SQL =
  "WITH RECURSIVE _ds(source) AS (SELECT MIN(source) FROM services UNION ALL SELECT (SELECT MIN(source) FROM services WHERE services.source > _ds.source) FROM _ds WHERE _ds.source IS NOT NULL) SELECT source FROM _ds WHERE source = @source OR instr(',' || source || ',', ',' || @source || ',') > 0"

/**
 * Resolve concrete `services.source` strings matching `source` (exact or comma-separated)
 * via a loose index scan over idx_services_source. Exposes concrete literal strings to
 * buildServiceQuery() so sqlite_stat4 can estimate true selectivity for rare sources.
 */
export function resolveMatchingSources(db, source) {
  if (typeof source !== 'string' || !VALID_SOURCE.has(source)) return []
  return db.prepare(RESOLVE_MATCHING_SOURCES_SQL).pluck().all({ source })
}

export const API_COLUMNS = 'id, name, description, url, protocol, price_sats, price_usd, payment_asset, payment_network, category, provider, source, featured, health_status, probe_status, uptime_30d, latency_p50_ms, last_checked, registered_at, http_method, reliability_score, x402_payment_valid, domain_verified, x402_facilitator_reachable, x402_asset_known, l402_compliant, l402_degrade_reason, l402_format, lnget_compatible'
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

function canonicalizeServiceProtocol(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  switch (trimmed.toLowerCase()) {
    case 'l402': return 'L402'
    case 'x402': return 'x402'
    case 'mpp': return 'MPP'
    case 'both': return 'both'
    default: return trimmed
  }
}

export function encodeServiceCursor(id) {
  if (typeof id !== 'string' || id.length === 0 || id.length > 256) {
    throw new TypeError('Cursor id must be a non-empty string up to 256 characters')
  }
  return Buffer.from(JSON.stringify({ v: 1, id }), 'utf8').toString('base64url')
}

export function decodeServiceCursor(token) {
  if (typeof token !== 'string' || token.length === 0 || token.length > 512) return null
  if (!CURSOR_BASE64URL_RE.test(token)) return null
  let parsed
  try {
    parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const keys = Object.keys(parsed).sort()
  if (keys.length !== 2 || keys[0] !== 'id' || keys[1] !== 'v') return null
  if (parsed.v !== 1) return null
  if (typeof parsed.id !== 'string' || parsed.id.length === 0 || parsed.id.length > 256) return null
  return { v: 1, id: parsed.id }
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
    privacy_tier,
    verified,
    l402_compliant,
    l402_format,
    lnget_compatible,
    exclude_templates,
    sort,
    order,
    cursor,
    rawLimit,
    rawOffset,
    quarantined,
    _hasGraphScores,
    _hasPrivacyTierCol,
    _useGraphDemotion,
    _useGraphJoin,
    _resolvedSources,
    _qFastPath,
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
    privacy_tier,
    verified,
    l402_compliant,
    l402_format,
    lnget_compatible,
    exclude_templates,
    sort,
    order,
    cursor,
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
  if (_hasPrivacyTierCol !== undefined) out._hasPrivacyTierCol = _hasPrivacyTierCol
  if (_useGraphDemotion !== undefined) out._useGraphDemotion = _useGraphDemotion
  if (_useGraphJoin !== undefined) out._useGraphJoin = _useGraphJoin
  if (_resolvedSources !== undefined) out._resolvedSources = _resolvedSources
  if (_qFastPath !== undefined) out._qFastPath = _qFastPath

  return out
}

/**
 * Build a WHERE clause + params + ORDER BY for querying the services table.
 *
 * @param {object} opts
 * @returns {{ join: string, where: string, params: object, orderBy: string, limit: number, offset: number }}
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
    privacy_tier,
    verified,
    l402_compliant,
    l402_format,
    lnget_compatible,
    exclude_templates,
    sort,
    order,
    cursor,
    rawLimit,
    rawOffset,
    quarantined,
    _hasGraphScores,
    _hasPrivacyTierCol,
    _useGraphDemotion,
    _useGraphJoin,
    _resolvedSources,
    _qFastPath,
  } = normalized

  const cursorMode = cursor !== undefined
  const useJoin = Boolean(_useGraphJoin && _hasGraphScores !== false)
  const join = useJoin ? GRAPH_SCORES_LEFT_JOIN : ''

  // Fix: handle limit=0 correctly (0 is falsy but valid input)
  const parsedLimit = parseInt(rawLimit, 10)
  const limit = Math.min(Math.max(Number.isNaN(parsedLimit) ? 50 : parsedLimit, 1), 200)

  const parsedOffset = parseInt(rawOffset, 10)
  const offset = cursorMode ? 0 : Math.max(Number.isNaN(parsedOffset) ? 0 : parsedOffset, 0)

  // quarantined=true opts back in to rows on quarantined hosts (src/services/visibility.js).
  const conditions = [quarantined === true || quarantined === 'true' ? ACTIVE : LISTED]
  const params = {}

  const canonicalProtocol = canonicalizeServiceProtocol(protocol)
  if (canonicalProtocol) {
    conditions.push('protocol = @protocol')
    params.protocol = canonicalProtocol
  }
  if (cursorMode && cursor !== '') {
    const decoded = decodeServiceCursor(cursor)
    if (!decoded) {
      throw new Error('Invalid cursor token')
    }
    conditions.push('services.id > @cursorId')
    params.cursorId = decoded.id
  }
  if (category) {
    conditions.push('(category = @category OR (category >= @categoryPrefixStart AND category < @categoryPrefixEnd))')
    params.category = category
    params.categoryPrefixStart = category + '/'
    params.categoryPrefixEnd = category + '0'
  }
  if (health && VALID_HEALTH.has(health)) {
    conditions.push('health_status = @health')
    params.health = health
  }
  if (source && VALID_SOURCE.has(source)) {
    if (Array.isArray(_resolvedSources) && _resolvedSources.length <= 50) {
      const resolved = _resolvedSources.filter(s => typeof s === 'string')
      if (resolved.length === 0) {
        conditions.push('1 = 0')
      } else if (resolved.length === 1) {
        conditions.push('services.source = @__src0')
        params.__src0 = resolved[0]
      } else {
        const placeholders = resolved.map((val, i) => {
          const key = `__src${i}`
          params[key] = val
          return `@${key}`
        })
        conditions.push(`services.source IN (${placeholders.join(', ')})`)
      }
    } else {
      conditions.push(`services.source IN (${RESOLVE_MATCHING_SOURCES_SQL})`)
      params.source = source
    }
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
  if (privacy_tier !== undefined && privacy_tier !== '') {
    if (_hasPrivacyTierCol === false) {
      conditions.push('1 = 0')
    } else {
      const parsedPt = parsePrivacyTierFilter(privacy_tier)
      if (!parsedPt.ok) {
        conditions.push('1 = 0')
      } else if (parsedPt.value) {
        const allowed = privacyTierAllowedValues(parsedPt.value)
        const placeholders = allowed.map((tier, i) => {
          const key = `__pt${i}`
          params[key] = tier
          return `@${key}`
        })
        conditions.push(`services.privacy_tier IN (${placeholders.join(', ')})`)
      }
    }
  }
  if (q && q !== '*') {
    if (_qFastPath === 'uuid_id') {
      const shape = classifyQueryShape(q)
      if (shape.kind === 'uuid') {
        conditions.push('services.id = @qId')
        params.qId = shape.uuid
      } else {
        const escaped = q.replace(/[%_\\]/g, '\\$&')
        conditions.push("(name LIKE @q ESCAPE '\\' OR description LIKE @q ESCAPE '\\' OR url LIKE @q ESCAPE '\\')")
        params.q = `%${escaped}%`
      }
    } else if (_qFastPath === 'url_hostname') {
      const shape = classifyQueryShape(q)
      if (shape.kind === 'url') {
        const escaped = shape.trimmed.replace(/[%_\\]/g, '\\$&')
        conditions.push("(services.hostname = @qHostname AND url LIKE @q ESCAPE '\\')")
        params.qHostname = shape.hostname
        params.q = `%${escaped}%`
      } else {
        const escaped = q.replace(/[%_\\]/g, '\\$&')
        conditions.push("(name LIKE @q ESCAPE '\\' OR description LIKE @q ESCAPE '\\' OR url LIKE @q ESCAPE '\\')")
        params.q = `%${escaped}%`
      }
    } else if (_qFastPath === 'hostname') {
      const shape = classifyQueryShape(q)
      if (shape.kind === 'hostname') {
        conditions.push('services.hostname = @qHostname')
        params.qHostname = shape.hostname
      } else {
        const escaped = q.replace(/[%_\\]/g, '\\$&')
        conditions.push("(name LIKE @q ESCAPE '\\' OR description LIKE @q ESCAPE '\\' OR url LIKE @q ESCAPE '\\')")
        params.q = `%${escaped}%`
      }
    } else {
      const escaped = q.replace(/[%_\\]/g, '\\$&')
      conditions.push("(name LIKE @q ESCAPE '\\' OR description LIKE @q ESCAPE '\\' OR url LIKE @q ESCAPE '\\')")
      params.q = `%${escaped}%`
    }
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

  let orderBy
  if (cursorMode) {
    orderBy = 'ORDER BY services.id ASC'
  } else {
    const sortCol = SORT_COLUMNS[sort]
    if (sortCol) {
      const sortDir = order === 'asc'
        ? 'ASC'
        : (order === 'desc' ? 'DESC' : DEFAULT_SORT_ORDER[sort])
      orderBy = `ORDER BY services.${sortCol} ${sortDir} NULLS LAST, services.id ASC`
    } else {
      orderBy = _useGraphDemotion
        ? (useJoin ? GRAPH_DEMOTED_JOIN_ORDER : GRAPH_DEMOTED_DEFAULT_ORDER)
        : DEFAULT_ORDER
    }
  }

  return { join, where, params, orderBy, limit, offset }
}

export function buildSelectClause(db, columns, useGraphJoin) {
  if (columns !== API_COLUMNS) return columns
  const colSet = getServiceColumnSet(db)
  const extra = []
  for (const col of OPTIONAL_ENRICH_COLS) {
    if (colSet.has(col)) {
      extra.push(`services.${col} AS __${col}`)
    }
  }
  if (useGraphJoin) {
    extra.push('ges.is_template_cluster AS __is_template_cluster')
  }
  return extra.length > 0 ? `${columns}, ${extra.join(', ')}` : columns
}

/**
 * Attach related_protocols in ONE batched WHERE url IN (...) query (using idx_services_url_protocol)
 * on the final paged rows only. Sets related_protocols to [] when no active siblings exist and
 * excludes s2.id === s.id and inactive/soft-deleted siblings.
 */
export function attachRelatedProtocols(db, rows) {
  if (!Array.isArray(rows) || rows.length === 0) return rows
  const urls = [...new Set(rows.map((r) => r?.url).filter((u) => typeof u === 'string' && u.length > 0))]
  const byUrl = new Map()
  if (urls.length > 0) {
    for (let i = 0; i < urls.length; i += SQLITE_IN_CHUNK_SIZE) {
      const chunk = urls.slice(i, i + SQLITE_IN_CHUNK_SIZE)
      const placeholders = chunk.map(() => '?').join(', ')
      const siblings = db
        .prepare(`SELECT id, url, protocol FROM services WHERE url IN (${placeholders}) AND ${ACTIVE}`)
        .all(...chunk)
      for (const sib of siblings) {
        let list = byUrl.get(sib.url)
        if (!list) {
          list = []
          byUrl.set(sib.url, list)
        }
        list.push(sib)
      }
    }
  }
  for (const row of rows) {
    const siblings = byUrl.get(row.url)
    if (!siblings || siblings.length === 0) {
      row.related_protocols = []
      continue
    }
    const related = []
    for (const sib of siblings) {
      if (sib.id !== row.id) related.push(sib.protocol)
    }
    row.related_protocols = related
  }
  return rows
}

export function enrichApiServiceRows(db, rows, columns, hasGraphScores) {
  if (columns !== API_COLUMNS || !Array.isArray(rows) || rows.length === 0) return rows

  const missingClusterIds = []
  for (const r of rows) {
    if (r?.id && !Object.prototype.hasOwnProperty.call(r, '__is_template_cluster')) {
      missingClusterIds.push(r.id)
    }
  }

  const tplClusterById = new Map()
  if (hasGraphScores && missingClusterIds.length > 0) {
    for (let i = 0; i < missingClusterIds.length; i += SQLITE_IN_CHUNK_SIZE) {
      const chunk = missingClusterIds.slice(i, i + SQLITE_IN_CHUNK_SIZE)
      const placeholders = chunk.map(() => '?').join(', ')
      try {
        const scoreRows = db
          .prepare(`SELECT service_id, is_template_cluster FROM graph_endpoint_scores WHERE service_id IN (${placeholders})`)
          .all(...chunk)
        for (const r of scoreRows) {
          if (r.is_template_cluster === 1) tplClusterById.set(r.service_id, true)
        }
      } catch {
        // Minimal test DB fallback
      }
    }
  }

  const capsMap = fetchSqliteCapabilities(db, rows)
  attachRelatedProtocols(db, rows)

  for (const s of rows) {
    const meta = {}
    for (const col of OPTIONAL_ENRICH_COLS) {
      const internalKey = `__${col}`
      if (Object.prototype.hasOwnProperty.call(s, internalKey)) {
        meta[col] = s[internalKey]
      }
    }
    const isTemplateCluster = Object.prototype.hasOwnProperty.call(s, '__is_template_cluster')
      ? s.__is_template_cluster === 1
      : tplClusterById.get(s.id) === true

    for (const key of Object.keys(s)) {
      if (key.startsWith('__')) delete s[key]
    }

    s.supply_tier = computeSupplyTier({ ...s, ...meta }, isTemplateCluster, false)
    s.privacy_tier = meta.privacy_tier ?? null
    s.capabilities = capsMap.get(s.id) || []
  }
  return rows
}

/** Run a paginated service query with COUNT + SELECT (or keyset cursor pagination when opts.cursor !== undefined). */
export function queryServices(db, opts = {}, columns = API_COLUMNS) {
  const normalized = normalizeServiceQueryOpts(opts)
  const shape = (normalized.q && normalized.q !== '*')
    ? classifyQueryShape(normalized.q)
    : null
  const baseNormalized = (shape && shape.kind !== 'text')
    ? { ...normalized, q: shape.trimmed }
    : normalized
  const cursorMode = baseNormalized.cursor !== undefined
  const hasGraphScores = hasTable(db, 'graph_endpoint_scores')
  const hasPrivacyTierCol = getServiceColumnSet(db).has('privacy_tier')
  const useGraphDemotion = !cursorMode && isGraphSearchEnabled() && hasGraphScores
  const wantsExcludeTemplates = wantsExcludeTemplatesFlag(baseNormalized?.exclude_templates)
  const useGraphJoin = hasGraphScores && (useGraphDemotion || wantsExcludeTemplates)
  const resolvedSources = (baseNormalized.source && VALID_SOURCE.has(baseNormalized.source))
    ? resolveMatchingSources(db, baseNormalized.source)
    : undefined
  const selectClause = buildSelectClause(db, columns, useGraphJoin)

  const executeQuery = (fastPath) => {
    const { join, where, params, orderBy, limit, offset } = buildServiceQuery({
      ...baseNormalized,
      _qFastPath: fastPath,
      _resolvedSources: resolvedSources,
      _hasGraphScores: hasGraphScores,
      _hasPrivacyTierCol: hasPrivacyTierCol,
      _useGraphDemotion: useGraphDemotion,
      _useGraphJoin: useGraphJoin,
    })

    if (cursorMode) {
      const rows = db.prepare(
        `SELECT ${selectClause} FROM services ${join} ${where} ${orderBy} LIMIT @_cursorLimit`
      ).all({ ...params, _cursorLimit: limit + 1 })
      const hasMore = rows.length > limit
      const services = hasMore ? rows.slice(0, limit) : rows
      return { services, hasMore, limit, offset: 0, total: null }
    }

    const countJoin = wantsExcludeTemplates ? join : ''
    const computeCount = () => db.prepare(`SELECT COUNT(*) as c FROM services ${countJoin} ${where}`).get(params).c
    const isFallbackFastPath = fastPath === 'uuid_id' || fastPath === 'hostname'
    const total = isFallbackFastPath
      ? computeCount()
      : getOrComputeServicesCount({
        db,
        countJoin,
        where,
        params,
        compute: computeCount,
      })
    if (isFallbackFastPath && total === 0) {
      return { fallback: true }
    }
    const services = db.prepare(
      `SELECT ${selectClause} FROM services ${join} ${where} ${orderBy} LIMIT @limit OFFSET @offset`
    ).all({ ...params, limit, offset })
    return { services, total, limit, offset }
  }

  let res
  if (shape?.kind === 'uuid') {
    res = executeQuery('uuid_id')
    if (res.fallback || (cursorMode && res.services.length === 0)) {
      res = executeQuery(undefined)
    }
  } else if (shape?.kind === 'url') {
    const urlFastPath = getServiceColumnSet(db).has('hostname') ? 'url_hostname' : undefined
    res = executeQuery(urlFastPath)
  } else if (shape?.kind === 'hostname') {
    if (getServiceColumnSet(db).has('hostname')) {
      res = executeQuery('hostname')
      if (res.fallback || (cursorMode && res.services.length === 0)) {
        res = executeQuery(undefined)
      }
    } else {
      res = executeQuery(undefined)
    }
  } else {
    res = executeQuery(baseNormalized._qFastPath)
  }

  enrichApiServiceRows(db, res.services, columns, hasGraphScores)
  if (cursorMode) {
    const next_cursor = res.hasMore && res.services.length > 0
      ? encodeServiceCursor(res.services[res.services.length - 1].id)
      : null
    return { services: res.services, total: null, limit: res.limit, offset: 0, next_cursor }
  }
  return { services: res.services, total: res.total, limit: res.limit, offset: res.offset }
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
      const aTpl = (a.is_template === 1 || a.__is_template === 1 || a.is_demo === 1 || a.__is_demo === 1 || graphSignals.get(a.id)?.is_template_cluster === true) ? 1 : 0
      const bTpl = (b.is_template === 1 || b.__is_template === 1 || b.is_demo === 1 || b.__is_demo === 1 || graphSignals.get(b.id)?.is_template_cluster === true) ? 1 : 0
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
 * Returns { services, total, limit, offset, degradedReason, semantic_cap }.
 */
export async function queryServicesHybrid(db, opts, columns = API_COLUMNS, { vecWorker } = {}) {
  const baseOpts = normalizeServiceQueryOpts(opts)
  const { q, sort } = baseOpts

  // Cursor mode, no q, or q=* → delegate to queryServices (no semantic)
  if (baseOpts.cursor !== undefined || !q || q === '*') {
    return { ...queryServices(db, baseOpts, columns), degradedReason: null, semantic_cap: false }
  }

  // NFC-normalize q at entry: unifies decomposed (NFD) input with NFC-stored service names,
  // and ensures all downstream JS comparisons operate on the same normalization form as SQL.
  const qNormalized = (typeof q === 'string' && q) ? q.normalize('NFC') : q
  const normalizedOpts = qNormalized !== q ? { ...baseOpts, q: qNormalized } : baseOpts

  // Literal identifiers (UUID, full URL, bare hostname) bypass OpenAI + vec-cache + vec0
  // before sort/no-api-key checks and delegate to lexical/indexed queryServices().
  const shape = classifyQueryShape(qNormalized)
  if (shape.kind !== 'text') {
    return { ...queryServices(db, { ...normalizedOpts, q: shape.trimmed }, columns), degradedReason: null, semantic_cap: false }
  }

  // Explicit sort → skip re-rank, run LIKE-only with requested sort
  if (sort && SORT_COLUMNS[sort]) {
    return { ...queryServices(db, normalizedOpts, columns), degradedReason: null, semantic_cap: false }
  }

  // ─── Run LIKE query (always authoritative) ───────────────────────────────
  const hasGraphScores = hasTable(db, 'graph_endpoint_scores')
  const hasPrivacyTierCol = getServiceColumnSet(db).has('privacy_tier')
  const useGraphDemotion = isGraphSearchEnabled() && hasGraphScores
  const wantsExcludeTemplates = wantsExcludeTemplatesFlag(normalizedOpts?.exclude_templates)
  const useGraphJoin = hasGraphScores && (useGraphDemotion || wantsExcludeTemplates)
  const resolvedSources = (normalizedOpts.source && VALID_SOURCE.has(normalizedOpts.source))
    ? resolveMatchingSources(db, normalizedOpts.source)
    : undefined
  const { join, where, params, orderBy, limit, offset } = buildServiceQuery({
    ...normalizedOpts,
    _resolvedSources: resolvedSources,
    _hasGraphScores: hasGraphScores,
    _hasPrivacyTierCol: hasPrivacyTierCol,
    _useGraphDemotion: useGraphDemotion,
    _useGraphJoin: useGraphJoin,
  })
  const countJoin = wantsExcludeTemplates ? join : ''
  // Preserve 1,000-row Tier A/B/C re-rank pool on offset=0 and cap at 1,200 (offset<=1000, limit<=200)
  const likeCap = Math.min(1200, Math.max(1000, offset + limit))
  const likeSelectClause = buildSelectClause(db, columns, useGraphJoin)
  const likeServices = db.prepare(
    `SELECT ${likeSelectClause} FROM services ${join} ${where} ${orderBy} LIMIT @_likeCap`
  ).all({ ...params, _likeCap: likeCap })

  const getLikeCount = () => (
    likeServices.length < likeCap
      ? likeServices.length
      : getOrComputeServicesCount({
        db,
        countJoin,
        where,
        params,
        compute: () => db.prepare(`SELECT COUNT(*) as c FROM services ${countJoin} ${where}`).get(params).c,
      })
  )

  const returnLikeOnly = (reason) => {
    const total = getLikeCount()
    const paged = likeServices.slice(offset, offset + limit)
    enrichApiServiceRows(db, paged, columns, hasGraphScores)
    return { services: paged, total, limit, offset, degradedReason: reason, semantic_cap: false }
  }

  // ─── Attempt semantic path ───────────────────────────────────────────────
  // 1. Preserve 'no-api-key' whenever OPENAI_API_KEY is unset (even if breaker is open or cache is warm).
  if (!process.env.OPENAI_API_KEY) {
    return returnLikeOnly('no-api-key')
  }

  const activeWorker = vecWorker ?? getActiveVecWorkerForDb(db)
  const useVecWorker = Boolean(activeWorker)

  const effectiveK = Math.max(50, limit)
  let rawEntries = null // Array<[serviceId, cosine]> ordered by distance ASC
  let vecDegraded = null
  let vecRowCount = 0
  let knnCacheHit = false

  // 2. When worker mode or sqlite-vec is available: serve KNN cache hits before calling OpenAI.
  if (useVecWorker || SQLITE_VEC_AVAILABLE) {
    const cachedKnn = getVecKnnCache(db, qNormalized)
    if (cachedKnn) {
      rawEntries = cachedKnn.entries
      vecRowCount = cachedKnn.rawRowCount
      knnCacheHit = true
    }
  }

  if (!knnCacheHit) {
    if (useVecWorker) {
      // Worker mode: check worker readiness BEFORE calling OpenAI; never touch legacy vec_circuit.
      const readinessReason = activeWorker.checkReadiness()
      if (readinessReason) {
        return returnLikeOnly(readinessReason)
      }

      const { embedQueryForRead } = await import('../services/embeddings.js')
      const { embedding, degradedReason } = await embedQueryForRead(qNormalized, 1500)

      if (degradedReason || !embedding) {
        return returnLikeOnly(degradedReason || 'embed-error')
      }

      const postAwaitCachedKnn = getVecKnnCache(db, qNormalized, { countMiss: false })
      if (postAwaitCachedKnn) {
        rawEntries = postAwaitCachedKnn.entries
        vecRowCount = postAwaitCachedKnn.rawRowCount
        knnCacheHit = true
      } else {
        const searchRes = await activeWorker.search(embedding, { k: FIXED_VEC_KNN_K })
        if (!searchRes?.ok) {
          return returnLikeOnly(searchRes?.reason || 'vec-worker-unavailable')
        }
        rawEntries = Array.isArray(searchRes.results) ? searchRes.results : []
        vecRowCount = rawEntries.length
        setVecKnnCache(db, qNormalized, rawEntries, vecRowCount)
      }
    } else {
      // 3. Acquire slow-vec circuit / single-flight half-open trial lock BEFORE calling embedQueryForRead().
      let trial = { allowed: true, isTrial: false, trialToken: null }
      if (SQLITE_VEC_AVAILABLE) {
        trial = tryAcquireVecCircuitTrial()
        if (!trial.allowed) {
          return returnLikeOnly('vec-slow-circuit')
        }
      }

      let completedVecScan = false
      try {
        // Embed query via OpenAI (with its own query embedding cache + OpenAI circuit breaker).
        const { embedQueryForRead } = await import('../services/embeddings.js')
        const { embedding, degradedReason } = await embedQueryForRead(qNormalized, 1500)

        if (degradedReason || !embedding) {
          return returnLikeOnly(degradedReason || 'embed-error')
        }

        // 4. Re-check KNN cache (without double-counting misses) and slow-vec breaker after await,
        //    then execute synchronous sqlite-vec KNN scan at FIXED_VEC_KNN_K=200, cache clean results,
        //    and trip breaker if slow.
        if (SQLITE_VEC_AVAILABLE) {
          const postAwaitCachedKnn = getVecKnnCache(db, qNormalized, { countMiss: false })
          if (postAwaitCachedKnn) {
            rawEntries = postAwaitCachedKnn.entries
            vecRowCount = postAwaitCachedKnn.rawRowCount
            knnCacheHit = true
          } else if (isVecCircuitOpen()) {
            return returnLikeOnly('vec-slow-circuit')
          } else {
            const startedAt = vecNow()
            try {
              const blob = Buffer.from(embedding.buffer)
              const rows = db.prepare(
                'SELECT service_id, distance FROM vec_service_embeddings WHERE embedding MATCH ? ORDER BY distance LIMIT ?'
              ).all(blob, FIXED_VEC_KNN_K)
              const finishedAt = vecNow()
              vecRowCount = rows.length

              if (rows.length === 0) {
                // Separate "index not populated yet" from "no neighbours for this query".
                // Count via compact rowids shadow table — NEVER scan vec_service_embeddings directly.
                const indexed = db.prepare('SELECT COUNT(*) as c FROM vec_service_embeddings_rowids').get().c
                if (indexed === 0) vecDegraded = 'vec-unbuilt'
              }

              const fullScores = new Map()
              for (const row of rows) {
                // vec0 uses default L2 distance; skip corrupt non-finite/negative rows
                // (e.g. NaN vectors produce distance: null) before converting to cosine.
                if (typeof row.distance !== 'number' || !Number.isFinite(row.distance) || row.distance < 0) continue
                fullScores.set(row.service_id, l2DistanceToCosineSimilarity(row.distance))
              }
              rawEntries = Array.from(fullScores.entries())

              if (!vecDegraded) {
                completedVecScan = true
                setVecKnnCache(db, qNormalized, fullScores, vecRowCount, { now: finishedAt })
                const timing = recordVecScanTiming(startedAt, finishedAt)
                if (timing.tripped && timing.tripReason === 'consecutive-slow') {
                  console.warn(
                    `[search] slow vec scan tripped circuit: ${timing.elapsedMs}ms for k=${FIXED_VEC_KNN_K} (${timing.consecutiveCount} consecutive scans > ${timing.budgetMs}ms, cooldown ${timing.cooldownMs}ms)`
                  )
                } else if (timing.tripped) {
                  console.warn(
                    `[search] slow vec scan tripped circuit: ${timing.elapsedMs}ms for k=${FIXED_VEC_KNN_K} (trip ${timing.tripMs}ms, cooldown ${timing.cooldownMs}ms)`
                  )
                } else if (timing.budgetMs > 0 && timing.elapsedMs > timing.budgetMs) {
                  console.warn(`[search] slow vec scan: ${timing.elapsedMs}ms for k=${FIXED_VEC_KNN_K} (budget ${timing.budgetMs}ms)`)
                }
              }
            } catch (err) {
              console.warn(`[search] vec query failed: ${err.message}`)
              vecDegraded = 'vec-error'
            }
          }
        } else {
          vecDegraded = 'vec-unavailable'
        }

        if (vecDegraded) {
          return returnLikeOnly(vecDegraded)
        }
      } finally {
        if (trial.isTrial) {
          releaseVecCircuitTrial(trial.trialToken, completedVecScan)
        }
      }
    }
  }

  // Slice cached/fresh candidates to effectiveK = Math.max(50, limit) BEFORE applying user filters.
  const semanticScores = new Map(Array.isArray(rawEntries) ? rawEntries.slice(0, effectiveK) : [])

  // ─── Union candidates ────────────────────────────────────────────────────
  const likeIdSet = new Set(likeServices.map(s => s.id))
  const semanticIds = [...semanticScores.keys()].filter(id => !likeIdSet.has(id))

  // Fetch semantic-only services with ALL user filters applied (not just status/provider_deleted)
  let semanticOnlyServices = []
  if (semanticIds.length > 0) {
    const semUseGraphJoin = hasGraphScores && wantsExcludeTemplates
    const noQOpts = {
      ...normalizedOpts,
      q: undefined,
      search: undefined,
      rawLimit: undefined,
      rawOffset: undefined,
      _resolvedSources: resolvedSources,
      _hasGraphScores: hasGraphScores,
      _hasPrivacyTierCol: hasPrivacyTierCol,
      _useGraphJoin: semUseGraphJoin,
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
    const semSelectClause = buildSelectClause(db, columns, semUseGraphJoin)
    semanticOnlyServices = db.prepare(
      `SELECT ${semSelectClause} FROM services ${filterJoin} ${semWhere}`
    ).all({ ...filterParams, ...idParams })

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

  // True LIKE count (skips redundant COUNT(*) when likeServices.length < likeCap) + semantic-only count
  const likeCount = getLikeCount()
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
  // semantic_cap is true when raw KNN rows reached or exceeded effectiveK.
  const vecTruncated = (useVecWorker || SQLITE_VEC_AVAILABLE) && vecRowCount >= effectiveK
  return { services: paged, total, limit, offset, degradedReason: null, semantic_cap: vecTruncated }
}
