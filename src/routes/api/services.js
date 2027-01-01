import { Router } from 'express'
import { open } from 'node:fs/promises'
import db, { logQuery } from '../../db.js'
import { getCatalogSnapshot } from '../../services/catalog-snapshot.js'
import {
  queryServicesHybrid,
  buildServiceQuery,
  normalizeServiceQueryOpts,
  resolveMatchingSources,
  decodeServiceCursor,
  API_COLUMNS,
  VALID_SOURCE,
  SUPPORTED_SERVICE_QUERY_PARAMS,
  findUnsupportedServiceQueryParams,
  pickPublicServiceFilters,
} from '../../queries/services.js'
import {
  SORT_COLUMNS,
  asciiLower,
  classifyQueryShape,
  resolveMaxServicesOffset,
} from '../../queries/service-params.js'

export { resolveMaxServicesOffset }
import { isGraphSearchEnabled, computeSupplyTier } from '../../graph/sync.js'
import {
  MAX_SERVICES_SEARCH_CACHE_QUERY_LENGTH,
  resolveServicesSearchCacheTtlMs,
  buildServicesSearchCacheKey,
  getOrComputeServicesSearchCache,
} from '../../queries/services-search-cache.js'
import {
  getServiceFallbacks,
  scalarParam,
  fetchSqliteCapabilities,
  hasTable,
  getServiceColumnSet,
  parsePrivacyTierFilter,
} from '../../queries/graph-search.js'
import { getCachedBtcUsdRate } from '../../services/btc-price.js'
import { getProvider } from '../../services/l402-provider.js'
import { sendGatewayUnavailable } from '../../services/l402-degraded.js'
import { isHostQuarantined } from '../../services/visibility.js'
import { extractHostname } from '../../services/url-normalize.js'

const router = Router()

const PUBLIC_DETAIL_EXTRA_COLUMNS = 'input_schema, output_schema, agent_spec_url, verified, resale_tier, mpp_intent, privacy_tier'
export const PUBLIC_DETAIL_COLUMNS = `${API_COLUMNS}, ${PUBLIC_DETAIL_EXTRA_COLUMNS}`

const SORTED_SUPPORTED_SERVICE_QUERY_PARAMS = [...SUPPORTED_SERVICE_QUERY_PARAMS].sort()
const MAX_HYBRID_SEARCH_OFFSET = 1_000
const CATALOG_LINK_HEADER = '</api/v1/catalog.jsonl.gz>; rel="alternate"; type="application/gzip"'
const EXCLUDED_NEXT_LINK_KEYS = new Set(['cursor', 'offset', 'l402'])

function buildServicesLinkHeader(normalizedFilters, clampedLimit, nextCursor) {
  if (typeof nextCursor !== 'string' || nextCursor.length === 0) {
    return CATALOG_LINK_HEADER
  }
  const nextParams = new URLSearchParams()
  for (const key of Object.keys(normalizedFilters).sort()) {
    if (EXCLUDED_NEXT_LINK_KEYS.has(key)) continue
    const val = normalizedFilters[key]
    if (typeof val === 'string' && val.length > 0) {
      nextParams.set(key, val)
    }
  }
  nextParams.set('limit', String(clampedLimit))
  nextParams.set('cursor', nextCursor)
  return `${CATALOG_LINK_HEADER}, </api/v1/services?${nextParams.toString()}>; rel="next"`
}

function validateServicesRequestQuery(query, env = process.env) {
  const unsupported = findUnsupportedServiceQueryParams(query)
  if (unsupported.length > 0) {
    return {
      status: 400,
      body: {
        error: `Unsupported query parameter(s): ${unsupported.join(', ')}`,
        unsupported_params: unsupported,
        supported_params: SORTED_SUPPORTED_SERVICE_QUERY_PARAMS,
      },
    }
  }

  const normalized = normalizeServiceQueryOpts(query)
  const parsedPrivacyTier = parsePrivacyTierFilter(query?.privacy_tier)
  if (!parsedPrivacyTier.ok) {
    return {
      status: 400,
      body: {
        error: 'Invalid privacy_tier parameter. Must be one of: green, yellow, red.',
      },
    }
  }
  const rawOffset = scalarParam(query?.offset)
  const parsedOffsetRaw = parseInt(rawOffset, 10)
  const parsedOffset = Number.isNaN(parsedOffsetRaw) ? 0 : Math.max(0, parsedOffsetRaw)

  const hasCursor = Boolean(query && Object.prototype.hasOwnProperty.call(query, 'cursor'))
  if (hasCursor) {
    const rawCursor = scalarParam(query.cursor) ?? ''
    if (rawCursor !== '' && !decodeServiceCursor(rawCursor)) {
      return {
        status: 400,
        body: {
          error: 'Invalid cursor token. Pass ?cursor= to start keyset pagination and follow next_cursor.',
        },
      }
    }
    if (parsedOffset > 0) {
      return {
        status: 400,
        body: {
          error: 'Cannot combine cursor with offset > 0. Use ?cursor= alone for keyset pagination.',
        },
      }
    }
    if (normalized.q && normalized.q !== '*') {
      return {
        status: 400,
        body: {
          error: 'Cannot combine cursor with text search (?q= or ?search=). Use offset pagination (offset <= 1000) or omit q/search.',
        },
      }
    }
    const rawSort = scalarParam(query.sort)?.trim()
    const rawOrder = scalarParam(query.order)?.trim()
    if (rawSort || rawOrder) {
      return {
        status: 400,
        body: {
          error: 'Cannot combine cursor with explicit sort or order. Cursor pagination uses deterministic id ASC order.',
        },
      }
    }
  }

  const maxOffset = resolveMaxServicesOffset(env)
  if (parsedOffset > maxOffset) {
    return {
      status: 400,
      body: {
        error: `offset exceeds maximum (${maxOffset}). Use keyset pagination with ?cursor= (following next_cursor) or bulk download /api/v1/catalog.jsonl.gz.`,
      },
    }
  }

  const hasTextSearch = Boolean(normalized.q && normalized.q !== '*')
  const hasValidSort = Boolean(normalized.sort && SORT_COLUMNS[normalized.sort])
  if (hasTextSearch && !hasValidSort && parsedOffset > MAX_HYBRID_SEARCH_OFFSET) {
    return {
      status: 400,
      body: {
        error: `offset exceeds maximum (${MAX_HYBRID_SEARCH_OFFSET}) for hybrid text/semantic search. Refine ?q= or specify an explicit ?sort= parameter.`,
      },
    }
  }

  return null
}

export function validateServicesQueryParams(req, res, next) {
  if ((req.method !== 'GET' && req.method !== 'HEAD') || req.path !== '/') {
    return next()
  }
  const validationError = validateServicesRequestQuery(req.query)
  if (validationError) {
    return res.status(validationError.status).json(validationError.body)
  }
  return next()
}

router.get('/services', async (req, res) => {
  const validationError = validateServicesRequestQuery(req.query)
  if (validationError) {
    return res.status(validationError.status).json(validationError.body)
  }
  const startTime = Date.now()
  try {
    const filters = pickPublicServiceFilters(req.query)
    const normalizedFilters = normalizeServiceQueryOpts(filters)
    const rawLimit = scalarParam(req.query.limit)
    const rawOffset = scalarParam(req.query.offset)
    const hasCursor = Object.prototype.hasOwnProperty.call(req.query, 'cursor')
    const parsedLimit = parseInt(rawLimit, 10)
    const clampedLimit = Math.min(Math.max(Number.isNaN(parsedLimit) ? 50 : parsedLimit, 1), 200)
    const parsedOffset = parseInt(rawOffset, 10)
    const clampedOffset = Math.max(Number.isNaN(parsedOffset) ? 0 : parsedOffset, 0)
    const queryOpts = {
      ...normalizedFilters,
      rawLimit: clampedLimit,
      rawOffset: hasCursor ? 0 : clampedOffset,
      ...(hasCursor ? { cursor: scalarParam(req.query.cursor) ?? '' } : {}),
    }

    let result
    if (!hasCursor && normalizedFilters.q && normalizedFilters.q !== '*') {
      const qNfc = normalizedFilters.q.normalize('NFC')
      const shape = classifyQueryShape(qNfc)
      const cacheQ = shape.kind !== 'text' ? asciiLower(shape.trimmed) : qNfc
      const cacheKey = buildServicesSearchCacheKey({
        db,
        q: cacheQ,
        filters: normalizedFilters,
        limit: clampedLimit,
        offset: clampedOffset,
        graphSearchEnabled: isGraphSearchEnabled(),
        hasOpenAiKey: Boolean(process.env.OPENAI_API_KEY),
      })
      result = await getOrComputeServicesSearchCache({
        key: cacheKey,
        ttlMs: resolveServicesSearchCacheTtlMs(),
        shouldSkip: qNfc.length > MAX_SERVICES_SEARCH_CACHE_QUERY_LENGTH,
        partition: 'search',
        compute: () => queryServicesHybrid(db, queryOpts, API_COLUMNS),
        isCacheable: (value) => Boolean(value && !value.degradedReason),
      })
    } else if (!hasCursor && (!normalizedFilters.q || normalizedFilters.q === '*') && clampedOffset === 0) {
      const cacheKey = buildServicesSearchCacheKey({
        db,
        q: '',
        filters: normalizedFilters,
        limit: clampedLimit,
        offset: 0,
        graphSearchEnabled: isGraphSearchEnabled(),
        hasOpenAiKey: Boolean(process.env.OPENAI_API_KEY),
      })
      result = await getOrComputeServicesSearchCache({
        key: cacheKey,
        ttlMs: resolveServicesSearchCacheTtlMs(),
        partition: 'browse',
        compute: () => queryServicesHybrid(db, queryOpts, API_COLUMNS),
        isCacheable: (value) => Boolean(value && !value.degradedReason),
      })
    } else {
      result = await queryServicesHybrid(db, queryOpts, API_COLUMNS)
    }

    // Set degraded header if semantic path failed
    const { degradedReason, semantic_cap, ...responseBody } = result
    if (degradedReason) {
      res.set('X-402index-Search-Degraded', degradedReason)
      res.set('Cache-Control', 'no-store')
    }
    res.set('X-402index-Semantic-Cap', String(semantic_cap ?? false))
    res.set('Link', buildServicesLinkHeader(normalizedFilters, clampedLimit, responseBody.next_cursor))
    res.json(responseBody)

    const { q, ...filterParams } = normalizedFilters
    logQuery({
      queryText: q || null,
      filters: JSON.stringify(filterParams),
      resultCount: result.total,
      responseTimeMs: Date.now() - startTime,
      userAgent: req.get('User-Agent') || null,
      degradedReason: degradedReason || null,
    })
    if (degradedReason) {
      console.log(`[search] degraded: reason=${degradedReason} q=${q} time=${Date.now() - startTime}ms`)
    }
  } catch (err) {
    console.error('GET /api/v1/services error:', err)
    res.status(500).json({ error: 'Internal Server Error' })
  }
})

// GET /api/v1/services/:id
router.get('/services/:id', (req, res) => {
  try {
    const service = db.prepare(
      `SELECT ${PUBLIC_DETAIL_COLUMNS}, supply_tier AS __supply_tier, is_template AS __is_template, is_demo AS __is_demo, status AS __status, hostname AS __hostname
       FROM services
       WHERE id = ? AND (status = 'active' OR status IS NULL) AND (provider_deleted = 0 OR provider_deleted IS NULL)`
    ).get(req.params.id)
    if (!service) {
      return res.status(404).json({ error: 'Service not found' })
    }

    const health_checks = db.prepare(
      'SELECT id, checked_at, status, response_time_ms, http_status, error_message FROM health_checks WHERE service_id = ? ORDER BY checked_at DESC LIMIT 20'
    ).all(req.params.id)

    const related_services = db.prepare(
      `SELECT id, protocol, health_status, price_sats, price_usd, payment_asset, payment_network, reliability_score, uptime_30d, latency_p50_ms
       FROM services
       WHERE url = ? AND id != ? AND (status = 'active' OR status IS NULL) AND (provider_deleted = 0 OR provider_deleted IS NULL)`
    ).all(service.url, service.id)

    let isTemplateCluster = false
    if (hasTable(db, 'graph_endpoint_scores')) {
      const scoreRow = db.prepare(
        'SELECT is_template_cluster FROM graph_endpoint_scores WHERE service_id = ?'
      ).get(service.id)
      isTemplateCluster = scoreRow?.is_template_cluster === 1
    }

    const hostname = service.__hostname || extractHostname(service.url)
    const isQuarantined = Boolean(isHostQuarantined(db, hostname))
    const supply_tier = computeSupplyTier(
      {
        ...service,
        supply_tier: service.__supply_tier,
        is_template: service.__is_template,
        is_demo: service.__is_demo,
        status: service.__status,
      },
      isTemplateCluster,
      isQuarantined,
    )

    for (const key of Object.keys(service)) {
      if (key.startsWith('__')) delete service[key]
    }

    const capabilities = fetchSqliteCapabilities(db, [service]).get(service.id) || []
    const related_protocols = related_services.map(r => r.protocol)

    res.json({
      ...service,
      supply_tier,
      capabilities,
      related_protocols,
      health_checks,
      related_services,
    })
  } catch (err) {
    console.error('GET /api/v1/services/:id error:', err)
    res.status(500).json({ error: 'Internal Server Error' })
  }
})

// GET /api/v1/services/:id/fallbacks
router.get('/services/:id/fallbacks', async (req, res) => {
  try {
    const parsedPrivacyTier = parsePrivacyTierFilter(req.query.privacy_tier)
    if (!parsedPrivacyTier.ok) {
      return res.status(400).json({ error: 'Invalid privacy_tier parameter. Must be one of: green, yellow, red.' })
    }
    const result = await getServiceFallbacks({
      db,
      serviceId: req.params.id,
      privacyTier: parsedPrivacyTier.value,
      limit: scalarParam(req.query.limit),
    })
    if (!result) {
      return res.status(404).json({ error: 'Service not found' })
    }
    if (result.degraded_reason === 'graph-error' || result.degraded_reason === 'graph-rebuilding') {
      res.set('Cache-Control', 'no-store')
    }
    res.json(result)
  } catch (err) {
    console.error('GET /api/v1/services/:id/fallbacks error:', err)
    res.status(500).json({ error: 'Internal Server Error' })
  }
})

// CSV export (L402-gated)
const CSV_COLUMNS = 'id, name, description, url, protocol, price_sats, price_usd, payment_asset, payment_network, category, provider, source, health_status, uptime_30d, latency_p50_ms, last_checked, http_method, reliability_score'

function escapeCsvField(value) {
  if (value == null) return ''
  const str = String(value)
  if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
    return '"' + str.replace(/"/g, '""') + '"'
  }
  return str
}

router.get('/export.csv', async (req, res) => {
  if (!req.l402Verified) {
    const priceSats = parseInt(process.env.L402_PRICE_SATS) || 500
    const durationHours = parseInt(process.env.L402_DURATION_HOURS) || 24
    try {
      const provider = getProvider()
      const challenge = await provider.createChallenge(priceSats, durationHours)
      if (challenge) {
        const wwwAuth = `L402 macaroon="${challenge.macaroon}", invoice="${challenge.invoice}"`
        return res.status(402).set('WWW-Authenticate', wwwAuth).json({
          error: 'Payment Required',
          message: 'CSV export requires L402 payment. Pay the Lightning invoice to download.',
          invoice: challenge.invoice,
          macaroon: challenge.macaroon,
          payment_hash: challenge.paymentHash,
          price_sats: priceSats,
          duration_hours: durationHours,
        })
      }
    } catch (err) {
      // The gateway answered with an error, or not at all. Either way there is no invoice
      // to hand over, and "Payment Required" without one strands the caller — on
      // 2026-08-03 this branch ran for hours while Boltz had swap creation disabled, and
      // the old bare 402 sent agents to `?l402=require`, which answered 429. Say what is
      // actually true instead.
      console.error('[export.csv] L402 challenge creation failed:', err.message)
      return sendGatewayUnavailable(res, undefined, { catalog_url: '/api/v1/catalog.jsonl.gz' })
    }
    // No challenge and no error: the provider is the stub, meaning this deployment has no
    // payment gateway wired at all. That is a configuration state, not an outage, so it
    // stays a 402 — but it must not point at `?l402=require`, which needs the same absent
    // gateway and would only bounce the caller between two dead ends.
    return res.status(402).json({
      error: 'Payment Required',
      message: 'CSV export requires L402 payment. Include an L402 token in the Authorization header. This deployment has no Lightning payment gateway configured.',
    })
  }

  const publicFilters = pickPublicServiceFilters(req.query)
  const normalizedFilters = normalizeServiceQueryOpts(publicFilters)
  const resolvedSources = (normalizedFilters.source && VALID_SOURCE.has(normalizedFilters.source))
    ? resolveMatchingSources(db, normalizedFilters.source)
    : undefined
  const { where, params, orderBy } = buildServiceQuery({
    ...normalizedFilters,
    _resolvedSources: resolvedSources,
    _hasPrivacyTierCol: getServiceColumnSet(db).has('privacy_tier'),
    rawLimit: 10000,
    rawOffset: 0,
  })
  const services = db.prepare(`SELECT ${CSV_COLUMNS} FROM services ${where} ${orderBy}`).all(params)

  const btcUsdRate = getCachedBtcUsdRate()
  const headers = CSV_COLUMNS.split(', ')
  const csvRows = [headers.join(',')]

  for (const svc of services) {
    // Convert sats-only to USD
    if (svc.price_usd == null && svc.price_sats != null && btcUsdRate) {
      svc.price_usd = (svc.price_sats / 100_000_000) * btcUsdRate
    }
    csvRows.push(headers.map(h => escapeCsvField(svc[h])).join(','))
  }

  const date = new Date().toISOString().slice(0, 10)
  res.setHeader('Content-Type', 'text/csv')
  res.setHeader('Content-Disposition', `attachment; filename="402index-export-${date}.csv"`)
  res.send(csvRows.join('\n'))
})

const CATALOG_CACHE_CONTROL = 'public, max-age=1800, stale-while-revalidate=3600'

function matchesIfNoneMatch(headerValue, etag) {
  if (typeof headerValue !== 'string' || !etag) return false
  const trimmed = headerValue.trim()
  if (!trimmed) return false
  if (trimmed === '*') return true
  for (const part of trimmed.split(',')) {
    const candidate = part.trim()
    if (!candidate) continue
    if (candidate === '*') return true
    const normalized = candidate.startsWith('W/') ? candidate.slice(2).trim() : candidate
    if (normalized === etag) return true
  }
  return false
}

function sendCatalogWarmup503(res) {
  res.set('Retry-After', '60')
  res.set('Cache-Control', 'no-store')
  return res.status(503).json({ error: 'Catalog snapshot is warming up, retry shortly' })
}

function setCatalog200Headers(res, snapshot, byteLength) {
  res.set('Content-Type', 'application/gzip')
  res.set('Content-Disposition', 'attachment; filename="catalog.jsonl.gz"')
  res.set('Content-Length', String(byteLength))
  res.set('ETag', snapshot.etag)
  res.set('Last-Modified', snapshot.lastModified)
  res.set('Cache-Control', CATALOG_CACHE_CONTROL)
  res.removeHeader('Content-Encoding')
}

// GET /api/v1/catalog.jsonl.gz — pre-built gzipped NDJSON snapshot (zero SQLite queries on request)
router.get('/catalog.jsonl.gz', async (req, res) => {
  const snapshot = getCatalogSnapshot()
  if (!snapshot) return sendCatalogWarmup503(res)

  const ifNoneMatch = req.get('if-none-match')
  if (matchesIfNoneMatch(ifNoneMatch, snapshot.etag)) {
    res.set('ETag', snapshot.etag)
    res.set('Last-Modified', snapshot.lastModified)
    res.set('Cache-Control', CATALOG_CACHE_CONTROL)
    return res.status(304).end()
  }

  if (req.method === 'HEAD') {
    setCatalog200Headers(res, snapshot, snapshot.byteLength)
    return res.status(200).end()
  }

  if (snapshot.mode === 'buffer') {
    setCatalog200Headers(res, snapshot, snapshot.byteLength)
    return res.status(200).end(snapshot.buffer)
  }

  // File mode: verify inode matches published snapshot before sending headers so
  // ETag/Last-Modified/Content-Length and streamed bytes come from the same immutable file.
  for (let attempt = 0; attempt < 2; attempt++) {
    const current = attempt === 0 ? snapshot : getCatalogSnapshot()
    if (!current) return sendCatalogWarmup503(res)

    if (attempt > 0 && matchesIfNoneMatch(ifNoneMatch, current.etag)) {
      res.set('ETag', current.etag)
      res.set('Last-Modified', current.lastModified)
      res.set('Cache-Control', CATALOG_CACHE_CONTROL)
      return res.status(304).end()
    }

    if (current.mode === 'buffer') {
      setCatalog200Headers(res, current, current.byteLength)
      return res.status(200).end(current.buffer)
    }

    let fh = null
    try {
      fh = await open(current.filePath, 'r')
    } catch {
      if (attempt === 0) continue
      return sendCatalogWarmup503(res)
    }

    let st
    try {
      st = await fh.stat()
    } catch {
      await fh.close().catch(() => {})
      if (attempt === 0) continue
      return sendCatalogWarmup503(res)
    }

    if (st.ino !== current.ino) {
      await fh.close().catch(() => {})
      if (attempt === 0) continue
      return sendCatalogWarmup503(res)
    }

    setCatalog200Headers(res, current, st.size)
    const stream = fh.createReadStream()
    const onResClose = () => {
      if (!res.writableEnded && !stream.destroyed) stream.destroy()
    }
    res.on('close', onResClose)
    stream.on('error', (err) => {
      res.off('close', onResClose)
      console.error('[catalog.jsonl.gz] Stream error:', err?.message || err)
      if (!res.headersSent) {
        sendCatalogWarmup503(res)
      } else if (!res.writableEnded) {
        res.destroy(err)
      }
    })
    stream.on('end', () => {
      res.off('close', onResClose)
    })
    stream.pipe(res)
    return
  }
})


export default router
