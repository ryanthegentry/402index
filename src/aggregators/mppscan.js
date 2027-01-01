import { randomUUID } from 'crypto'
import db, { hasVecIndex } from '../db.js'
import { normalizeUrl, extractHostname } from '../services/url-normalize.js'
import { categorize } from './l402apps-utils.js'
import { generateEmbedding } from '../services/embeddings.js'
import { notifyVecWorkerDeleteBatch } from '../services/vec-worker.js'
import { writeInBatches, yieldToEventLoop } from '../util/batch-writes.js'
import { recordAggregatorSuccess, recordAggregatorFailure, isEnvDisabled } from './watchdog.js'
import { MAX_PRICE_USD } from '../services/detect-protocol.js'

const MPPSCAN_API = 'https://mppscan.com/api/trpc/servers.list'
const MAX_PAGES = 50
const PAGE_TIMEOUT_MS = 15_000
const VEC_DELETE_BATCH_SIZE = 500
export const MPPSCAN_MIN_SWEEP_SHARE = 0.8

const stmts = {}
function stmt(key, sql) {
  if (!stmts[key]) stmts[key] = db.prepare(sql)
  return stmts[key]
}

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

export function buildMppscanUrl(input = {}) {
  return `${MPPSCAN_API}?input=${encodeURIComponent(JSON.stringify({ json: input }))}`
}

function makePageSignal(parentSignal, timeoutMs = PAGE_TIMEOUT_MS) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  return parentSignal ? AbortSignal.any([parentSignal, timeoutSignal]) : timeoutSignal
}

function parseReportedTotal(val) {
  return (typeof val === 'number' && Number.isInteger(val) && val >= 0) ? val : null
}

function getOriginKey(origin) {
  if ((typeof origin.id === 'string' || typeof origin.id === 'number') && String(origin.id).trim() !== '') {
    return `id:${String(origin.id).trim()}`
  }
  const rawBase = typeof origin.url === 'string' && origin.url.trim()
    ? origin.url.trim()
    : (typeof origin.origin === 'string' && origin.origin.trim() ? origin.origin.trim() : '')
  if (rawBase) return `url:${rawBase.toLowerCase()}`
  try {
    return `json:${JSON.stringify(origin)}`
  } catch {
    return `obj:${String(origin)}`
  }
}

export function parsePriceUsd(raw) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return null
    const normalized = Number.isSafeInteger(raw) && raw >= 100 ? raw / 1e6 : raw
    return normalized <= MAX_PRICE_USD ? normalized : null
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed === '') return null
    const hasDecimalOrExp = trimmed.includes('.') || trimmed.includes('e') || trimmed.includes('E')
    const parsed = Number(trimmed)
    if (!Number.isFinite(parsed) || parsed < 0) return null
    const normalized = !hasDecimalOrExp && Number.isSafeInteger(parsed) && parsed >= 100 ? parsed / 1e6 : parsed
    return normalized <= MAX_PRICE_USD ? normalized : null
  }
  return null
}

export function normalizeMppscanEndpoint(server, endpoint) {
  if (!server || typeof server !== 'object') return null

  const rawBase = typeof server.url === 'string' && server.url.trim()
    ? server.url.trim()
    : (typeof server.origin === 'string' && server.origin.trim() ? server.origin.trim() : '')
  if (!rawBase) return null

  const rawPath = typeof endpoint?.path === 'string' ? endpoint.path.trim() : ''

  let joinedUrl
  try {
    const baseParsed = new URL(rawBase)
    if (baseParsed.protocol !== 'http:' && baseParsed.protocol !== 'https:') return null
    const resolved = rawPath ? new URL(rawPath, baseParsed) : baseParsed
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null
    joinedUrl = resolved.toString()
  } catch {
    return null
  }

  const fullUrl = normalizeUrl(joinedUrl)
  if (!fullUrl) return null

  const hostname = extractHostname(fullUrl)
  if (!hostname) return null

  const rawCategory = typeof server.category === 'string' ? server.category.trim() : ''
  const category = CATEGORY_MAP[rawCategory.toLowerCase()] || rawCategory || 'uncategorized'
  const serverDesc = typeof server.description === 'string' && server.description.trim()
    ? server.description.trim()
    : null
  const epDesc = typeof endpoint?.description === 'string' && endpoint.description.trim()
    ? endpoint.description.trim()
    : null
  const finalCategory = category === 'uncategorized'
    ? categorize({ description: serverDesc || epDesc || '' })
    : category

  const serverName = typeof server.name === 'string' && server.name.trim()
    ? server.name.trim()
    : (hostname || fullUrl)
  const serverId = (typeof server.id === 'string' || typeof server.id === 'number') && String(server.id).trim() !== ''
    ? String(server.id).trim()
    : (hostname || fullUrl)

  const httpMethod = typeof endpoint?.method === 'string' && endpoint.method.trim()
    ? endpoint.method.trim().toUpperCase()
    : 'GET'

  return {
    id: randomUUID(),
    name: epDesc ? `${serverName}: ${epDesc}` : serverName,
    description: epDesc || serverDesc || null,
    url: fullUrl,
    price_usd: parsePriceUsd(endpoint?.price),
    payment_asset: 'USDC',
    payment_network: 'Tempo',
    category: finalCategory,
    provider: serverName,
    source_id: `${serverId}:${rawPath}`,
    http_method: httpMethod,
    probe_body: httpMethod === 'POST' ? '{}' : null,
    hostname,
  }
}

// Source-merge uses instr() exact token match (not LIKE '%mppscan%')
const upsertEndpoint = () => stmt('mppscanUpsert', `
  INSERT INTO services (id, name, description, url, protocol, price_usd, payment_asset, payment_network, category, provider, source, source_id, http_method, probe_body, hostname)
  VALUES (@id, @name, @description, @url, 'MPP', @price_usd, @payment_asset, @payment_network, @category, @provider, 'mppscan', @source_id, @http_method, @probe_body, @hostname)
  ON CONFLICT(url, protocol) DO UPDATE SET
    name = CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.name ELSE excluded.name END,
    description = CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.description ELSE COALESCE(excluded.description, services.description) END,
    price_usd = CASE WHEN services.supply_tier = 'tier1_curated' THEN services.price_usd ELSE COALESCE(excluded.price_usd, services.price_usd) END,
    payment_asset = CASE WHEN services.supply_tier = 'tier1_curated' THEN services.payment_asset ELSE COALESCE(excluded.payment_asset, services.payment_asset) END,
    payment_network = CASE WHEN services.supply_tier = 'tier1_curated' THEN services.payment_network ELSE COALESCE(excluded.payment_network, services.payment_network) END,
    category = CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.category ELSE CASE WHEN services.category = 'uncategorized' THEN excluded.category ELSE services.category END END,
    provider = CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.provider ELSE COALESCE(excluded.provider, services.provider) END,
    http_method = CASE WHEN services.supply_tier = 'tier1_curated' THEN services.http_method ELSE COALESCE(excluded.http_method, services.http_method) END,
    probe_body = CASE WHEN services.supply_tier = 'tier1_curated' THEN services.probe_body ELSE COALESCE(excluded.probe_body, services.probe_body) END,
    hostname = COALESCE(excluded.hostname, services.hostname),
    source = CASE
      WHEN services.source = 'mppscan' THEN services.source
      WHEN instr(',' || services.source || ',', ',mppscan,') > 0 THEN services.source
      ELSE services.source || ',mppscan'
    END,
    provider_deleted = 0,
    approval_reason = CASE WHEN services.provider_deleted = 1 THEN 'mppscan-relisted' ELSE services.approval_reason END,
    updated_at = CASE
      WHEN services.name IS NOT (CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.name ELSE excluded.name END)
        OR services.description IS NOT (CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.description ELSE COALESCE(excluded.description, services.description) END)
        OR services.price_usd IS NOT (CASE WHEN services.supply_tier = 'tier1_curated' THEN services.price_usd ELSE COALESCE(excluded.price_usd, services.price_usd) END)
        OR services.payment_asset IS NOT (CASE WHEN services.supply_tier = 'tier1_curated' THEN services.payment_asset ELSE COALESCE(excluded.payment_asset, services.payment_asset) END)
        OR services.payment_network IS NOT (CASE WHEN services.supply_tier = 'tier1_curated' THEN services.payment_network ELSE COALESCE(excluded.payment_network, services.payment_network) END)
        OR services.category IS NOT (CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.category ELSE CASE WHEN services.category = 'uncategorized' THEN excluded.category ELSE services.category END END)
        OR services.provider IS NOT (CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.provider ELSE COALESCE(excluded.provider, services.provider) END)
        OR services.http_method IS NOT (CASE WHEN services.supply_tier = 'tier1_curated' THEN services.http_method ELSE COALESCE(excluded.http_method, services.http_method) END)
        OR services.probe_body IS NOT (CASE WHEN services.supply_tier = 'tier1_curated' THEN services.probe_body ELSE COALESCE(excluded.probe_body, services.probe_body) END)
        OR services.hostname IS NOT COALESCE(excluded.hostname, services.hostname)
        OR services.source IS NOT (
          CASE
            WHEN services.source = 'mppscan' THEN services.source
            WHEN instr(',' || services.source || ',', ',mppscan,') > 0 THEN services.source
            ELSE services.source || ',mppscan'
          END
        )
        OR services.provider_deleted = 1
      THEN datetime('now')
      ELSE services.updated_at
    END
  RETURNING *
`)

const findExisting = () => stmt('mppscanFindExisting', "SELECT id FROM services WHERE url = ? AND protocol = 'MPP' AND (provider_deleted = 0 OR provider_deleted IS NULL)")

// Sweep helpers — temp-table approach to avoid SQLITE_LIMIT_VARIABLE_NUMBER
const createSeenTable = () => stmt('mppscanCreateSeen', 'CREATE TEMP TABLE IF NOT EXISTS mppscan_seen_urls (url TEXT PRIMARY KEY)')
const clearSeenTable = () => stmt('mppscanClearSeen', 'DELETE FROM mppscan_seen_urls')
const insertSeen = () => stmt('mppscanInsertSeen', 'INSERT OR IGNORE INTO mppscan_seen_urls (url) VALUES (?)')
const sweepStale = () => stmt('mppscanSweep', `
  UPDATE services
     SET provider_deleted = 1, deleted_at = datetime('now')
   WHERE source = 'mppscan'
     AND (provider_deleted = 0 OR provider_deleted IS NULL)
     AND url NOT IN (SELECT url FROM mppscan_seen_urls)
  RETURNING id
`)
const dropSeenTable = () => stmt('mppscanDropSeen', 'DROP TABLE IF EXISTS mppscan_seen_urls')

async function fetchMppscanPage(input, signal) {
  const res = await fetch(buildMppscanUrl(input), {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: makePageSignal(signal),
  })
  if (!res.ok) {
    res.body?.cancel?.().catch?.(() => {})
    return { ok: false, status: res.status, error: `HTTP ${res.status}` }
  }
  const data = await res.json()
  return { ok: true, data }
}

export async function pollMppscan(ctx = {}) {
  if (isEnvDisabled(process.env.MPPSCAN_ENABLED)) {
    console.log('[mppscan] Skipping poll (MPPSCAN_ENABLED=false)')
    return { new: 0, updated: 0, errors: 0, swept: 0, skipped: true }
  }

  const signal = ctx?.signal || null
  const heartbeat = typeof ctx?.heartbeat === 'function' ? ctx.heartbeat : null
  if (signal?.aborted) {
    return { new: 0, updated: 0, errors: 0, swept: 0 }
  }

  console.log('[mppscan] Starting poll...')

  let page1Data
  try {
    const page1Res = await fetchMppscanPage({}, signal)
    if (!page1Res.ok) {
      if (signal?.aborted) return { new: 0, updated: 0, errors: 0, swept: 0 }
      console.error(`[mppscan] HTTP ${page1Res.status} fetching API`)
      recordAggregatorFailure('mppscan', { httpStatus: page1Res.status, error: page1Res.error })
      return { new: 0, updated: 0, errors: 0, swept: 0 }
    }
    page1Data = page1Res.data
  } catch (err) {
    if (signal?.aborted) return { new: 0, updated: 0, errors: 0, swept: 0 }
    console.error(`[mppscan] Fetch error: ${err.message}`)
    recordAggregatorFailure('mppscan', { error: err })
    return { new: 0, updated: 0, errors: 0, swept: 0 }
  }

  const payload = page1Data?.result?.data?.json
  let servers = []
  let completePass = false
  let reportedTotal = null

  if (Array.isArray(payload)) {
    // Legacy flat array response shape — single-page complete catalog pass
    servers = payload
    completePass = true
  } else if (payload && typeof payload === 'object' && Array.isArray(payload.origins)) {
    // Paginated { origins: [...], total: N, nextCursor?: ... } shape
    const page1Origins = payload.origins
    if (page1Origins.length === 0) {
      console.warn('[mppscan] Empty origins array — skipping sweep')
      recordAggregatorFailure('mppscan', { error: 'Empty servers array' })
      return { new: 0, updated: 0, errors: 0, swept: 0 }
    }

    reportedTotal = parseReportedTotal(payload.total)
    let nextCursor = payload.nextCursor ?? null
    const seenOriginKeys = new Set()

    for (const origin of page1Origins) {
      if (!origin || typeof origin !== 'object') continue
      const key = getOriginKey(origin)
      if (!seenOriginKeys.has(key)) {
        seenOriginKeys.add(key)
        servers.push(origin)
      }
    }

    let paginationStoppedIncomplete = false
    let reachedEmptyPage = false
    let page = 1

    while (
      page < MAX_PAGES &&
      (nextCursor != null || (reportedTotal !== null && seenOriginKeys.size < reportedTotal && page1Origins.length > 0))
    ) {
      if (signal?.aborted) {
        paginationStoppedIncomplete = true
        break
      }

      heartbeat?.()
      await yieldToEventLoop()

      if (signal?.aborted) {
        paginationStoppedIncomplete = true
        break
      }

      page += 1
      const pageInput = nextCursor != null
        ? { cursor: nextCursor }
        : { page, limit: page1Origins.length }

      let nextData
      try {
        const nextRes = await fetchMppscanPage(pageInput, signal)
        if (!nextRes.ok) {
          console.warn(`[mppscan] HTTP ${nextRes.status} on page ${page} — stopping pagination and skipping sweep`)
          paginationStoppedIncomplete = true
          break
        }
        nextData = nextRes.data
      } catch (err) {
        console.warn(`[mppscan] Fetch error on page ${page}: ${err.message} — stopping pagination and skipping sweep`)
        paginationStoppedIncomplete = true
        break
      }

      const nextPayload = nextData?.result?.data?.json
      if (!nextPayload || typeof nextPayload !== 'object' || !Array.isArray(nextPayload.origins)) {
        console.warn(`[mppscan] Malformed page ${page} payload — stopping pagination and skipping sweep`)
        paginationStoppedIncomplete = true
        break
      }

      const pageTotal = parseReportedTotal(nextPayload.total)
      if (pageTotal !== null) reportedTotal = pageTotal

      const nextOrigins = nextPayload.origins
      if (nextOrigins.length === 0) {
        nextCursor = nextPayload.nextCursor ?? null
        if (nextCursor != null) {
          console.warn(`[mppscan] Empty page ${page} with non-null nextCursor — stopping pagination and skipping sweep`)
          paginationStoppedIncomplete = true
        } else {
          reachedEmptyPage = true
          if (reportedTotal !== null && seenOriginKeys.size < reportedTotal) {
            console.warn(`[mppscan] Reached empty final page ${page} (${seenOriginKeys.size} of ${reportedTotal} reported origins)`)
          }
        }
        break
      }

      let addedOnPage = 0
      for (const origin of nextOrigins) {
        if (!origin || typeof origin !== 'object') continue
        const key = getOriginKey(origin)
        if (!seenOriginKeys.has(key)) {
          seenOriginKeys.add(key)
          servers.push(origin)
          addedOnPage++
        }
      }

      if (addedOnPage === 0) {
        console.warn(`[mppscan] Duplicate page ${page} (0 unseen origins) — stopping pagination and skipping sweep`)
        paginationStoppedIncomplete = true
        break
      }

      nextCursor = nextPayload.nextCursor ?? null
    }

    const meetsCompleteness = reportedTotal !== null && (
      reachedEmptyPage
        ? (seenOriginKeys.size >= reportedTotal * MPPSCAN_MIN_SWEEP_SHARE)
        : (seenOriginKeys.size >= reportedTotal)
    )
    completePass = !paginationStoppedIncomplete
      && !signal?.aborted
      && nextCursor == null
      && reportedTotal !== null
      && reportedTotal > 0
      && meetsCompleteness
  } else {
    servers = []
  }

  console.log(`[mppscan] Found ${servers.length} servers`)

  if (servers.length === 0) {
    console.warn('[mppscan] Empty servers array — skipping sweep')
    recordAggregatorFailure('mppscan', { error: 'Empty servers array' })
    return { new: 0, updated: 0, errors: 0, swept: 0 }
  }

  let newCount = 0
  let updatedCount = 0
  let errorCount = 0
  const seenUrls = new Set()

  // Chunks of WRITE_BATCH_SIZE endpoints per transaction, yielding between chunks, instead of
  // one autocommit per endpoint. Per-endpoint errors are still caught and skipped; see
  // src/util/batch-writes.js.
  const pairs = []
  for (const server of servers) {
    if (!server || typeof server !== 'object') continue
    const endpoints = (Array.isArray(server.endpoints) && server.endpoints.length > 0)
      ? server.endpoints
      : [{ method: 'GET', path: '', description: typeof server.description === 'string' ? server.description : null }]
    for (const ep of endpoints) {
      if (ep && typeof ep === 'object') {
        pairs.push([server, ep])
      }
    }
  }

  await writeInBatches(db, pairs, ([server, ep]) => {
    try {
      const record = normalizeMppscanEndpoint(server, ep)
      if (!record) return

      seenUrls.add(record.url)
      const existing = findExisting().get(record.url)
      const row = upsertEndpoint().get(record)
      if (existing) updatedCount++
      else {
        newCount++
        if (row && (row.registered_at === row.updated_at || row.approval_reason === 'mppscan-relisted')) {
          setImmediate(() => generateEmbedding(row.id).catch(() => {}))
        }
      }
    } catch (err) {
      errorCount++
      if (errorCount <= 5) console.error(`[mppscan] Error processing ${server?.name || server?.url || server?.origin || 'unknown'}:`, err.message)
    }
  }, { label: 'mppscan' })

  if (!completePass) {
    console.warn(
      `[mppscan] Incomplete catalog pass (${servers.length} origins collected${reportedTotal !== null ? ` of ${reportedTotal}` : ''}) — skipping sweep`
    )
    const totalSynced = newCount + updatedCount
    recordAggregatorSuccess('mppscan', { apiCount: pairs.length, dbCount: totalSynced })
    console.log(`[mppscan] Synced ${totalSynced} endpoints (${newCount} new, ${updatedCount} updated${errorCount > 0 ? `, ${errorCount} errors` : ''})`)
    return { new: newCount, updated: updatedCount, errors: errorCount, swept: 0 }
  }

  // Normalization-failure amplification guard: if most servers failed to normalize,
  // seenUrls will be much smaller than the API response, causing an overly broad sweep.
  // Skip sweep if <10% of servers produced valid URLs.
  let swept = 0
  if (seenUrls.size < servers.length * 0.1) {
    console.warn(`[mppscan] Normalization anomaly: only ${seenUrls.size} URLs from ${servers.length} servers — skipping sweep`)
    const totalSynced = newCount + updatedCount
    recordAggregatorSuccess('mppscan', { apiCount: pairs.length, dbCount: totalSynced })
    console.log(`[mppscan] Synced ${totalSynced} endpoints (${newCount} new, ${updatedCount} updated${errorCount > 0 ? `, ${errorCount} errors` : ''})`)
    return { new: newCount, updated: updatedCount, errors: errorCount, swept: 0 }
  }

  // Sweep stale rows via temp table, dropping temp table immediately before batched vec0 deletes
  let sweptRows = []
  try {
    createSeenTable().run()
    clearSeenTable().run()

    const insertSeenStmt = insertSeen()
    db.transaction(() => {
      for (const url of seenUrls) {
        insertSeenStmt.run(url)
      }
    })()

    sweptRows = sweepStale().all()
    swept = sweptRows.length
    dropSeenTable().run()
  } catch (err) {
    console.error(`[mppscan] Sweep error: ${err.message}`)
    try { dropSeenTable().run() } catch { /* ignore cleanup error */ }
  }

  if (sweptRows.length > 0) {
    if (db?.open && hasVecIndex(db)) {
      try {
        const delVec = db.prepare('DELETE FROM vec_service_embeddings WHERE service_id = ?')
        const delBatch = db.transaction((rows) => {
          const deletedIds = []
          for (const r of rows) {
            if (delVec.run(r.id).changes > 0) deletedIds.push(r.id)
          }
          return deletedIds
        })
        for (let i = 0; i < sweptRows.length; i += VEC_DELETE_BATCH_SIZE) {
          if (!db?.open) break
          const deletedIds = delBatch.immediate(sweptRows.slice(i, i + VEC_DELETE_BATCH_SIZE))
          if (deletedIds.length > 0 && !db.inTransaction) {
            notifyVecWorkerDeleteBatch(db, deletedIds)
          }
          if (i + VEC_DELETE_BATCH_SIZE < sweptRows.length) {
            await yieldToEventLoop()
          }
        }
      } catch (vecErr) {
        console.warn(`[mppscan] Batched vec delete failed: ${vecErr.message}`)
      }
    }
    console.log(`[mppscan] Swept ${swept} stale rows`)
  }

  const totalSynced = newCount + updatedCount
  recordAggregatorSuccess('mppscan', { apiCount: pairs.length, dbCount: totalSynced })
  console.log(`[mppscan] Synced ${totalSynced} endpoints (${newCount} new, ${updatedCount} updated${errorCount > 0 ? `, ${errorCount} errors` : ''}${swept > 0 ? `, ${swept} swept` : ''})`)
  return { new: newCount, updated: updatedCount, errors: errorCount, swept }
}
