import db from '../db.js'
import { runExclusive } from '../services/job-lock.js'
import { getExcludedHosts } from '../services/visibility.js'
import { extractHostname } from '../services/url-normalize.js'
import {
  LADYBUG_AVAILABLE,
  isGraphEnabled,
  resolveGraphDbPath,
  createGraphStore,
  rebuildGraphStore,
} from './ladybug.js'
import {
  normalizeCapabilitySlug,
  computeHostFanout,
  deriveFallbackEdges,
  computeAuthorityScores,
} from './rank.js'

export const GRAPH_SYNC_JOB_NAME = 'graph.sync'
export const FULL_RECONCILE_INTERVAL_MS = 6 * 60 * 60 * 1000 // 6 hours
export const DEFAULT_GRAPH_SYNC_CHUNK_SIZE = 5000
export const DEFAULT_GRAPH_SYNC_INITIAL_DELAY_MS = 45_000
export const DEFAULT_GRAPH_SYNC_INTERVAL_MS = 300_000

const MIN_CHUNK_SIZE = 100
const MAX_CHUNK_SIZE = 50_000
const MAX_TIMER_MS = 2_147_483_647
const BARRIER_BATCH_SIZE = 500
const SCORE_EPSILON = 1e-6

const WATERMARK_SERVICE_UPDATED_AT = 'graph_last_service_updated_at'
const WATERMARK_OUTCOME_SEQ = 'graph_last_outcome_seq'
const WATERMARK_OUTCOME_ID = 'graph_last_outcome_id'
const WATERMARK_FULL_SYNC_AT = 'graph_last_full_sync_at'

const ELIGIBLE_SERVICES_WHERE =
  "(status IN ('active', 'pending') OR status IS NULL) AND (provider_deleted = 0 OR provider_deleted IS NULL)"

const CORRUPTION_ERROR_PATTERN =
  /corrupt|ioerr|i\/o|checksum|malformed|wal\b|catalog|deserialize|unexpected eof|truncated|invalid database/i

const yieldEventLoop = () => new Promise((resolve) => setImmediate(resolve))

function parseChunkSize(raw, defaultValue = DEFAULT_GRAPH_SYNC_CHUNK_SIZE) {
  if (raw === undefined || raw === null) return defaultValue
  const trimmed = String(raw).trim()
  if (!/^-?\d+$/.test(trimmed)) return defaultValue
  const n = Number(trimmed)
  if (!Number.isSafeInteger(n)) return defaultValue
  return Math.min(MAX_CHUNK_SIZE, Math.max(MIN_CHUNK_SIZE, n))
}

function parseTimerMs(raw, defaultValue, { allowZero = false } = {}) {
  if (raw === undefined || raw === null) return defaultValue
  const trimmed = String(raw).trim()
  if (!/^\d+$/.test(trimmed)) return defaultValue
  const n = Number(trimmed)
  if (!Number.isSafeInteger(n) || n >= MAX_TIMER_MS) return defaultValue
  if (allowZero ? n < 0 : n <= 0) return defaultValue
  return n
}

export function readGraphSyncConfig(env = process.env) {
  const source = env || {}
  const enabled = isGraphEnabled(source) && source.DISABLE_LADYBUG !== '1'
  return {
    enabled,
    chunkSize: parseChunkSize(source.GRAPH_SYNC_CHUNK_SIZE, DEFAULT_GRAPH_SYNC_CHUNK_SIZE),
    initialDelayMs: parseTimerMs(source.GRAPH_SYNC_INITIAL_DELAY_MS, DEFAULT_GRAPH_SYNC_INITIAL_DELAY_MS, { allowZero: true }),
    intervalMs: parseTimerMs(source.GRAPH_SYNC_INTERVAL_MS, DEFAULT_GRAPH_SYNC_INTERVAL_MS, { allowZero: false }),
  }
}

export function sanitizeGraphError(err) {
  try {
    let raw = ''
    if (err && typeof err === 'object') {
      raw = typeof err.message === 'string' ? err.message : String(err)
    } else if (err !== undefined && err !== null) {
      raw = String(err)
    }
    // Strip stack trace lines if appended to message
    raw = raw.split(/\r?\n\s+at\s+/)[0] || ''
    // Redact URL credentials, auth headers, bearer tokens, and filesystem paths
    raw = raw.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s@]+)@/g, '$1[REDACTED]@')
    raw = raw.replace(/(authorization\s*[:=]\s*)([^\r\n;]+)/gi, '$1[REDACTED]')
    raw = raw.replace(/(bearer\s+)([^\s,;'"`]+)/gi, '$1[REDACTED]')
    raw = raw.replace(/(?:\/[A-Za-z0-9._-]+){2,}/g, '[path]')
    raw = raw.replace(/[A-Za-z]:\\(?:[^\s\\]+\\)+[^\s\\]*/g, '[path]')
    raw = raw.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim()
    if (raw.length > 500) {
      raw = raw.slice(0, 497) + '...'
    }
    return raw || 'Unknown graph sync error'
  } catch {
    return 'Unknown graph sync error'
  }
}

// ─── Lazy managed store & O(1) public telemetry ──────────────────────────────

let managedStore = null
let managedStorePath = null
let fullReconciling = false
let rebuilding = false

const telemetry = {
  ready: false,
  syncing: false,
  last_sync_at: null,
  last_sync_duration_ms: null,
  last_error: null,
  endpoints: null,
  capabilities: null,
  hosts: null,
  outcomes: null,
  fallback_edges: null,
}

export function isGraphSearchEnabled(env = process.env) {
  return String(env?.GRAPH_SEARCH_ENABLED ?? '').trim().toLowerCase() === 'true'
}

export function getReadableGraphStore(env = process.env) {
  const source = env || {}
  if (!isGraphEnabled(source) || source.DISABLE_LADYBUG === '1') {
    return { store: null, reason: 'graph-disabled' }
  }
  if (fullReconciling || rebuilding || telemetry.syncing) {
    return { store: null, reason: 'graph-rebuilding' }
  }
  if (!LADYBUG_AVAILABLE || !managedStore || managedStore.closed || !telemetry.ready) {
    return { store: null, reason: 'graph-unavailable' }
  }
  return { store: managedStore, reason: null }
}

export function getPublicGraphStatus(env = process.env) {
  const source = env || {}
  return {
    available: Boolean(LADYBUG_AVAILABLE && source.DISABLE_LADYBUG !== '1'),
    enabled: isGraphEnabled(source),
    ready: telemetry.ready,
    syncing: telemetry.syncing,
    last_sync_at: telemetry.last_sync_at,
    last_sync_duration_ms: telemetry.last_sync_duration_ms,
    last_error: telemetry.last_error,
    endpoints: telemetry.endpoints,
    capabilities: telemetry.capabilities,
    hosts: telemetry.hosts,
    outcomes: telemetry.outcomes,
    fallback_edges: telemetry.fallback_edges,
  }
}

export async function closeManagedGraphStore() {
  const store = managedStore
  managedStore = null
  managedStorePath = null
  telemetry.ready = false
  if (store && !store.closed) {
    await store.close()
  }
}

async function ensureManagedStore(env) {
  const targetPath = resolveGraphDbPath(undefined, env)
  if (managedStore && !managedStore.closed && managedStorePath === targetPath) {
    return { store: managedStore, dbPath: targetPath }
  }
  await closeManagedGraphStore()
  const store = createGraphStore({
    dbPath: targetPath,
    bufferPoolMb: env?.GRAPH_BUFFER_POOL_MB,
    readOnly: false,
  })
  if (!store) return { store: null, dbPath: targetPath }
  await store.applySchema()
  managedStore = store
  managedStorePath = targetPath
  return { store, dbPath: targetPath }
}

// ─── Type coercion & canonical mapping helpers ───────────────────────────────

function toBool(v) {
  return Boolean(v === true || v === 1 || v === '1')
}

function toInt64(v) {
  if (v === null || v === undefined) return null
  const n = Number(v)
  return Number.isFinite(n) ? Math.trunc(n) : null
}

function toDouble(v) {
  if (v === null || v === undefined) return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function toStr(v) {
  if (v === null || v === undefined) return null
  return String(v)
}

function mapProtocolToRails(protocol) {
  switch (protocol) {
    case 'L402': return ['L402']
    case 'x402': return ['x402']
    case 'MPP': return ['MPP']
    case 'both': return ['L402', 'x402']
    default: return []
  }
}

function computeSupplyTier(ep, isTemplateCluster, isQuarantined) {
  if (isQuarantined) return 'quarantined'
  if (ep.is_template === 1 || ep.is_demo === 1 || isTemplateCluster) return 'template'
  if (ep.featured === 1 || ep.source === 'exclusive') return 'curated'
  if (ep.domain_verified === 1 || ep.verified === 1) return 'verified'
  if (ep.status === 'pending') return 'pending'
  return 'standard'
}

function formatCapabilityLabel(slug, rawCategory) {
  if (typeof rawCategory === 'string' && rawCategory.trim()) {
    return rawCategory.trim()
  }
  return slug
    .split('-')
    .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : ''))
    .join(' ')
}

// ─── Chunked SQLite readers (never SELECT *, never embeddings/schemas) ───────

async function readChunkedRows(database, table, selectCols, whereClause, chunkSize, onRow) {
  const bounds = database.prepare(`SELECT MIN(rowid) AS lo, MAX(rowid) AS hi FROM ${table}`).get()
  if (!bounds || bounds.hi == null) return
  const where = whereClause ? `AND (${whereClause})` : ''
  const stmt = database.prepare(
    `SELECT ${selectCols} FROM ${table} WHERE rowid > ? AND rowid <= ? ${where}`
  )
  for (let from = (bounds.lo ?? 1) - 1; from < bounds.hi; from += chunkSize) {
    const rows = stmt.all(from, from + chunkSize)
    for (const row of rows) {
      onRow(row)
    }
    await yieldEventLoop()
  }
}

function readSyncState(database, key) {
  const row = database.prepare('SELECT value FROM sync_state WHERE key = ?').get(key)
  return row ? row.value : null
}

function parseSafeWatermarkInt(raw) {
  if (raw === null || raw === undefined) return 0
  const trimmed = String(raw).trim()
  if (!/^\d+$/.test(trimmed)) return 0
  const n = Number(trimmed)
  return Number.isSafeInteger(n) && n >= 0 ? n : 0
}

function readServiceTextBatch(database, ids) {
  const map = new Map()
  if (ids.length === 0) return map
  const placeholders = ids.map(() => '?').join(', ')
  const rows = database.prepare(`
    SELECT id, name, description, price_usd, price_sats, payment_network, payment_asset
    FROM services
    WHERE id IN (${placeholders})
  `).all(...ids)
  for (const row of rows) {
    map.set(row.id, row)
  }
  return map
}

// ─── Batched LadybugDB barrier helper ────────────────────────────────────────

async function runBatchedBarrier(store, items, batchSize, applyItem) {
  for (let i = 0; i < items.length; i += batchSize) {
    const slice = items.slice(i, i + batchSize)
    await store.withWriteBarrier(async (tx) => {
      for (const item of slice) {
        await applyItem(tx, item)
      }
    })
    if (i + batchSize < items.length) {
      await yieldEventLoop()
    }
  }
}

async function clearGraphStoreInBatches(store) {
  const labels = [
    { label: 'Endpoint', pk: 'id' },
    { label: 'Outcome', pk: 'id' },
    { label: 'Provider', pk: 'name' },
    { label: 'Capability', pk: 'slug' },
    { label: 'Host', pk: 'hostname' },
    { label: 'Rail', pk: 'name' },
  ]
  for (const { label, pk } of labels) {
    const rows = await store.query(`MATCH (n:${label}) RETURN n.${pk} AS k`)
    const keys = rows.map((r) => r.k).filter((k) => k !== null && k !== undefined)
    if (keys.length === 0) continue
    await runBatchedBarrier(store, keys, BARRIER_BATCH_SIZE, async (tx, key) => {
      await tx.exec(`MATCH (n:${label} {${pk}: $k}) DETACH DELETE n`, { k: key })
    })
  }
}

async function queryGraphCounts(store) {
  const [epRows, capRows, hostRows, outRows, fbRows] = await Promise.all([
    store.query('MATCH (e:Endpoint) RETURN count(e) AS cnt'),
    store.query('MATCH (c:Capability) RETURN count(c) AS cnt'),
    store.query('MATCH (h:Host) RETURN count(h) AS cnt'),
    store.query('MATCH (o:Outcome) RETURN count(o) AS cnt'),
    store.query('MATCH ()-[r:FALLBACK_FOR]->() RETURN count(r) AS cnt'),
  ])
  return {
    endpoints: Number(epRows[0]?.cnt ?? 0),
    capabilities: Number(capRows[0]?.cnt ?? 0),
    hosts: Number(hostRows[0]?.cnt ?? 0),
    outcomes: Number(outRows[0]?.cnt ?? 0),
    fallback_edges: Number(fbRows[0]?.cnt ?? 0),
  }
}

// ─── Core projection pipeline ────────────────────────────────────────────────

async function executeProjection({ database, store, forceFull, chunkSize }) {
  // 1. Inspect live graph emptiness BEFORE trusting sync_state watermarks
  const existingCountRows = await store.query('MATCH (e:Endpoint) RETURN count(e) AS cnt')
  const existingEndpointCount = Number(existingCountRows[0]?.cnt ?? 0)

  const lastServiceUpdatedAt = readSyncState(database, WATERMARK_SERVICE_UPDATED_AT) || ''
  const lastOutcomeSeq = parseSafeWatermarkInt(readSyncState(database, WATERMARK_OUTCOME_SEQ))
  const lastOutcomeId = parseSafeWatermarkInt(readSyncState(database, WATERMARK_OUTCOME_ID))
  const lastFullSyncAt = readSyncState(database, WATERMARK_FULL_SYNC_AT)
  const parsedFullSyncMs = lastFullSyncAt ? Date.parse(lastFullSyncAt) : NaN

  // 2. Read eligible services in bounded rowid chunks (minimal columns — NO description/schemas)
  const excludedHosts = getExcludedHosts(database)
  const eligibleEndpoints = []
  const eligibleById = new Map()
  let maxServiceUpdatedAt = ''

  await readChunkedRows(
    database,
    'services',
    'id, url, protocol, hostname, category, provider, source, status, health_status, featured, domain_verified, verified, is_template, is_demo, updated_at',
    ELIGIBLE_SERVICES_WHERE,
    chunkSize,
    (row) => {
      const host = (typeof row.hostname === 'string' && row.hostname.trim())
        ? row.hostname.trim().toLowerCase()
        : extractHostname(row.url)
      const ep = { ...row, hostname: host }
      eligibleEndpoints.push(ep)
      eligibleById.set(ep.id, ep)
      if (typeof row.updated_at === 'string' && row.updated_at > maxServiceUpdatedAt) {
        maxServiceUpdatedAt = row.updated_at
      }
    }
  )

  const isFullReconcile = Boolean(
    forceFull ||
    (existingEndpointCount === 0 && eligibleEndpoints.length > 0) ||
    Number.isNaN(parsedFullSyncMs) ||
    (Date.now() - parsedFullSyncMs >= FULL_RECONCILE_INTERVAL_MS)
  )

  // 3. Read explicit endpoint_capabilities and build merged capabilities map
  const capabilitiesByServiceId = new Map()
  const capabilityLabels = new Map()

  await readChunkedRows(
    database,
    'endpoint_capabilities',
    'service_id, capability_slug, confidence, source',
    null,
    chunkSize,
    (row) => {
      if (!eligibleById.has(row.service_id)) return
      const slug = normalizeCapabilitySlug(row.capability_slug)
      if (!slug) return
      let list = capabilitiesByServiceId.get(row.service_id)
      if (!list) {
        list = []
        capabilitiesByServiceId.set(row.service_id, list)
      }
      if (!list.some((c) => c.capability_slug === slug)) {
        list.push({
          capability_slug: slug,
          confidence: toDouble(row.confidence) ?? 1.0,
          source: toStr(row.source) || 'explicit',
        })
      }
      if (!capabilityLabels.has(slug)) {
        capabilityLabels.set(slug, formatCapabilityLabel(slug, null))
      }
    }
  )

  for (const ep of eligibleEndpoints) {
    const slug = normalizeCapabilitySlug(ep.category)
    if (!slug) continue
    let list = capabilitiesByServiceId.get(ep.id)
    if (!list) {
      list = []
      capabilitiesByServiceId.set(ep.id, list)
    }
    if (!list.some((c) => c.capability_slug === slug)) {
      list.push({
        capability_slug: slug,
        confidence: 1.0,
        source: 'category',
      })
    }
    if (!capabilityLabels.has(slug)) {
      capabilityLabels.set(slug, formatCapabilityLabel(slug, ep.category))
    }
  }

  // 4. Read explicit fallback_edges in bounded rowid chunks
  const explicitFallbacks = []
  await readChunkedRows(
    database,
    'fallback_edges',
    'from_service_id, to_service_id, capability_slug, priority, source',
    null,
    chunkSize,
    (row) => {
      if (!row.from_service_id || !row.to_service_id || row.from_service_id === row.to_service_id) return
      if (!eligibleById.has(row.from_service_id) || !eligibleById.has(row.to_service_id)) return
      const capSlug = normalizeCapabilitySlug(row.capability_slug) || toStr(row.capability_slug)?.trim()
      if (!capSlug) return
      explicitFallbacks.push({
        from_service_id: row.from_service_id,
        to_service_id: row.to_service_id,
        capability_slug: capSlug,
        priority: toInt64(row.priority) ?? 100,
        source: toStr(row.source) || 'explicit',
      })
    }
  )

  // 5. Read router_outcomes in bounded rowid chunks: aggregate all for scoring + track delta to project
  const outcomesAggMap = new Map()
  const outcomesToProject = []
  const outcomesByServiceId = new Map()
  let maxOutcomeSeq = lastOutcomeSeq
  let maxOutcomeId = lastOutcomeId

  await readChunkedRows(
    database,
    'router_outcomes',
    'id, resolution_seq, service_id, rail, network, route, delivered, latency_ms, settled_sats, charged_usd, loss_sats, failure_reason, resolved_at',
    null,
    chunkSize,
    (row) => {
      const id = toInt64(row.id)
      if (id === null) return
      const seq = toInt64(row.resolution_seq)
      if (seq !== null && seq > maxOutcomeSeq) maxOutcomeSeq = seq
      if (id > maxOutcomeId) maxOutcomeId = id

      if (row.service_id && eligibleById.has(row.service_id)) {
        let agg = outcomesAggMap.get(row.service_id)
        if (!agg) {
          agg = { delivered: 0, failed: 0, loss_sats: 0 }
          outcomesAggMap.set(row.service_id, agg)
        }
        if (row.delivered === 1) agg.delivered += 1
        else agg.failed += 1
        const loss = Number(row.loss_sats)
        if (Number.isFinite(loss) && loss > 0) agg.loss_sats += loss

        let ids = outcomesByServiceId.get(row.service_id)
        if (!ids) {
          ids = []
          outcomesByServiceId.set(row.service_id, ids)
        }
        ids.push(id)
      }

      const isDeltaOutcome = isFullReconcile ||
        (seq !== null ? seq > lastOutcomeSeq : id > lastOutcomeId)
      if (isDeltaOutcome) {
        outcomesToProject.push(row)
      }
    }
  )

  // 6. Full-aggregate scoring: computeHostFanout -> baseScores -> deriveFallbackEdges -> finalScores
  const hostFanoutMap = computeHostFanout(eligibleEndpoints, excludedHosts)
  const baseScores = computeAuthorityScores(eligibleEndpoints, outcomesAggMap, hostFanoutMap, [])
  const derivedFallbacks = deriveFallbackEdges(
    eligibleEndpoints,
    capabilitiesByServiceId,
    baseScores,
    excludedHosts,
    { maxPerEndpoint: 5 }
  )

  // Merge explicit + derived fallback edges (explicit takes precedence on identical triple)
  const desiredFallbackMap = new Map()
  for (const edge of explicitFallbacks) {
    const key = `${edge.from_service_id}\0${edge.to_service_id}\0${edge.capability_slug}`
    if (!desiredFallbackMap.has(key)) {
      desiredFallbackMap.set(key, edge)
    }
  }
  for (const edge of derivedFallbacks) {
    const key = `${edge.from_service_id}\0${edge.to_service_id}\0${edge.capability_slug}`
    if (!desiredFallbackMap.has(key)) {
      desiredFallbackMap.set(key, edge)
    }
  }
  const desiredFallbacks = [...desiredFallbackMap.values()]

  const finalScores = computeAuthorityScores(
    eligibleEndpoints,
    outcomesAggMap,
    hostFanoutMap,
    desiredFallbacks
  )

  // Build expected lookup sets for Provider, Capability, Host, Rail
  const expectedProviders = new Map()
  const expectedRails = new Set()
  for (const ep of eligibleEndpoints) {
    const providerName = typeof ep.provider === 'string' ? ep.provider.trim() : ''
    if (providerName) {
      const prev = expectedProviders.get(providerName)
      const verified = toBool(ep.domain_verified === 1 || ep.verified === 1)
      if (!prev) {
        expectedProviders.set(providerName, { name: providerName, domain: ep.hostname || null, verified })
      } else {
        if (!prev.domain && ep.hostname) prev.domain = ep.hostname
        if (verified) prev.verified = true
      }
    }
    for (const rail of mapProtocolToRails(ep.protocol)) {
      expectedRails.add(rail)
    }
  }

  // 7. Determine endpoints to upsert & remove in LadybugDB
  let endpointsToUpsert = eligibleEndpoints
  let endpointsToDelete = []
  const newlyAddedEndpointIds = new Set()

  if (isFullReconcile) {
    fullReconciling = true
  }
  try {
    if (isFullReconcile) {
      if (existingEndpointCount > 0) {
        await clearGraphStoreInBatches(store)
      }
    } else {
    const existingRows = await store.query(
      'MATCH (e:Endpoint) RETURN e.id AS id, e.authority_score AS authority_score, e.host_fanout_score AS host_fanout_score, e.supply_tier AS supply_tier'
    )
    const existingMap = new Map()
    for (const r of existingRows) {
      if (r.id) existingMap.set(r.id, r)
    }

    for (const id of existingMap.keys()) {
      if (!eligibleById.has(id)) {
        endpointsToDelete.push(id)
      }
    }

    endpointsToUpsert = []
    for (const ep of eligibleEndpoints) {
      const existing = existingMap.get(ep.id)
      const score = finalScores.get(ep.id)
      const hostInfo = ep.hostname ? hostFanoutMap.get(ep.hostname) : null
      const supplyTier = computeSupplyTier(ep, score?.is_template_cluster, Boolean(hostInfo?.quarantined))

      if (!existing) {
        endpointsToUpsert.push(ep)
        newlyAddedEndpointIds.add(ep.id)
        continue
      }

      const updatedDirty = !lastServiceUpdatedAt || (typeof ep.updated_at === 'string' && ep.updated_at >= lastServiceUpdatedAt)
      const scoreDirty =
        Math.abs((Number(existing.authority_score) || 0) - (score?.authority_score ?? 0)) > SCORE_EPSILON ||
        Math.abs((Number(existing.host_fanout_score) || 0) - (score?.host_fanout_score ?? 0)) > SCORE_EPSILON ||
        existing.supply_tier !== supplyTier

      if (updatedDirty || scoreDirty) {
        endpointsToUpsert.push(ep)
      }
    }
  }

  // 8. Delete ineligible Endpoints in bounded batches
  if (endpointsToDelete.length > 0) {
    await runBatchedBarrier(store, endpointsToDelete, BARRIER_BATCH_SIZE, async (tx, id) => {
      await tx.exec('MATCH (e:Endpoint {id: $id}) DETACH DELETE e', { id })
    })
  }

  // 9. Upsert dimension nodes (Rail, Provider, Capability, Host) in bounded batches
  const railList = [...expectedRails].sort()
  if (railList.length > 0) {
    await runBatchedBarrier(store, railList, BARRIER_BATCH_SIZE, async (tx, name) => {
      await tx.exec('MERGE (:Rail {name: $name})', { name })
    })
  }

  const providerList = [...expectedProviders.values()]
  if (providerList.length > 0) {
    await runBatchedBarrier(store, providerList, BARRIER_BATCH_SIZE, async (tx, prov) => {
      await tx.exec(
        'MERGE (p:Provider {name: $name}) SET p.domain = $domain, p.verified = $verified',
        { name: prov.name, domain: toStr(prov.domain), verified: toBool(prov.verified) }
      )
    })
  }

  const capabilityList = [...capabilityLabels.entries()].map(([slug, label]) => ({ slug, label }))
  if (capabilityList.length > 0) {
    await runBatchedBarrier(store, capabilityList, BARRIER_BATCH_SIZE, async (tx, cap) => {
      await tx.exec(
        'MERGE (c:Capability {slug: $slug}) SET c.label = $label',
        { slug: cap.slug, label: cap.label }
      )
    })
  }

  const hostList = [...hostFanoutMap.values()]
  if (hostList.length > 0) {
    await runBatchedBarrier(store, hostList, BARRIER_BATCH_SIZE, async (tx, host) => {
      await tx.exec(
        'MERGE (h:Host {hostname: $hostname}) SET h.endpoint_count = $endpoint_count, h.template_ratio = $template_ratio, h.fanout_score = $fanout_score, h.quarantined = $quarantined',
        {
          hostname: host.hostname,
          endpoint_count: toInt64(host.endpoint_count) ?? 0,
          template_ratio: toDouble(host.template_ratio) ?? 0,
          fanout_score: toDouble(host.host_fanout_score) ?? 0,
          quarantined: toBool(host.quarantined),
        }
      )
    })
  }

  // 10. Upsert Endpoints and reconcile their edges in bounded batches, fetching text fields per batch
  for (let i = 0; i < endpointsToUpsert.length; i += BARRIER_BATCH_SIZE) {
    const slice = endpointsToUpsert.slice(i, i + BARRIER_BATCH_SIZE)
    const textById = readServiceTextBatch(database, slice.map((ep) => ep.id))

    await store.withWriteBarrier(async (tx) => {
      for (const ep of slice) {
        const text = textById.get(ep.id) || {}
        const score = finalScores.get(ep.id)
        const hostInfo = ep.hostname ? hostFanoutMap.get(ep.hostname) : null
        const supplyTier = computeSupplyTier(ep, score?.is_template_cluster, Boolean(hostInfo?.quarantined))

        await tx.exec(
          `MERGE (e:Endpoint {id: $id})
           SET e.name = $name,
               e.description = $description,
               e.url = $url,
               e.protocol = $protocol,
               e.hostname = $hostname,
               e.category = $category,
               e.health_status = $health_status,
               e.price_usd = $price_usd,
               e.price_sats = $price_sats,
               e.featured = $featured,
               e.domain_verified = $domain_verified,
               e.is_template = $is_template,
               e.is_demo = $is_demo,
               e.supply_tier = $supply_tier,
               e.authority_score = $authority_score,
               e.host_fanout_score = $host_fanout_score,
               e.updated_at = $updated_at`,
          {
            id: ep.id,
            name: toStr(text.name) || ep.id,
            description: toStr(text.description),
            url: toStr(ep.url) || '',
            protocol: toStr(ep.protocol) || '',
            hostname: toStr(ep.hostname),
            category: toStr(ep.category),
            health_status: toStr(ep.health_status) || 'unknown',
            price_usd: toDouble(text.price_usd),
            price_sats: toInt64(text.price_sats),
            featured: toBool(ep.featured),
            domain_verified: toBool(ep.domain_verified),
            is_template: toBool(ep.is_template),
            is_demo: toBool(ep.is_demo),
            supply_tier: supplyTier,
            authority_score: toDouble(score?.authority_score) ?? 0,
            host_fanout_score: toDouble(score?.host_fanout_score) ?? 0,
            updated_at: toStr(ep.updated_at),
          }
        )

        // On incremental updates for existing endpoints, clear old rels before re-creating to stay 100% idempotent
        if (!isFullReconcile && !newlyAddedEndpointIds.has(ep.id)) {
          await tx.exec('MATCH (:Provider)-[r:OPERATES]->(e:Endpoint {id: $id}) DELETE r', { id: ep.id })
          await tx.exec('MATCH (e:Endpoint {id: $id})-[r:IMPLEMENTS]->(:Capability) DELETE r', { id: ep.id })
          await tx.exec('MATCH (e:Endpoint {id: $id})-[r:ACCEPTS]->(:Rail) DELETE r', { id: ep.id })
          await tx.exec('MATCH (e:Endpoint {id: $id})-[r:HOSTED_ON]->(:Host) DELETE r', { id: ep.id })
        }

        const providerName = typeof ep.provider === 'string' ? ep.provider.trim() : ''
        if (providerName) {
          await tx.exec(
            'MATCH (p:Provider {name: $pname}), (e:Endpoint {id: $eid}) CREATE (p)-[:OPERATES]->(e)',
            { pname: providerName, eid: ep.id }
          )
        }

        const caps = capabilitiesByServiceId.get(ep.id) || []
        for (const cap of caps) {
          await tx.exec(
            'MATCH (e:Endpoint {id: $eid}), (c:Capability {slug: $slug}) CREATE (e)-[:IMPLEMENTS {confidence: $conf, source: $src}]->(c)',
            { eid: ep.id, slug: cap.capability_slug, conf: toDouble(cap.confidence) ?? 1.0, src: cap.source }
          )
        }

        const rails = mapProtocolToRails(ep.protocol)
        for (const railName of rails) {
          await tx.exec(
            'MATCH (e:Endpoint {id: $eid}), (r:Rail {name: $rname}) CREATE (e)-[:ACCEPTS {network: $net, asset: $asset, price_usd: $usd, price_sats: $sats}]->(r)',
            {
              eid: ep.id,
              rname: railName,
              net: toStr(text.payment_network),
              asset: toStr(text.payment_asset),
              usd: toDouble(text.price_usd),
              sats: toInt64(text.price_sats),
            }
          )
        }

        if (ep.hostname) {
          await tx.exec(
            'MATCH (e:Endpoint {id: $eid}), (h:Host {hostname: $host}) CREATE (e)-[:HOSTED_ON]->(h)',
            { eid: ep.id, host: ep.hostname }
          )
        }
      }
    })

    if (i + BARRIER_BATCH_SIZE < endpointsToUpsert.length) {
      await yieldEventLoop()
    }
  }

  // 11. Upsert Outcomes and PROVEN_BY edges in bounded batches
  if (outcomesToProject.length > 0) {
    await runBatchedBarrier(store, outcomesToProject, BARRIER_BATCH_SIZE, async (tx, row) => {
      const oid = toInt64(row.id)
      await tx.exec(
        `MERGE (o:Outcome {id: $id})
         SET o.service_id = $service_id,
             o.rail = $rail,
             o.network = $network,
             o.route = $route,
             o.delivered = $delivered,
             o.latency_ms = $latency_ms,
             o.settled_sats = $settled_sats,
             o.charged_usd = $charged_usd,
             o.loss_sats = $loss_sats,
             o.failure_reason = $failure_reason,
             o.resolved_at = $resolved_at`,
        {
          id: oid,
          service_id: toStr(row.service_id),
          rail: toStr(row.rail),
          network: toStr(row.network),
          route: toStr(row.route),
          delivered: toBool(row.delivered),
          latency_ms: toInt64(row.latency_ms),
          settled_sats: toInt64(row.settled_sats),
          charged_usd: toDouble(row.charged_usd),
          loss_sats: toInt64(row.loss_sats) ?? 0,
          failure_reason: toStr(row.failure_reason),
          resolved_at: toStr(row.resolved_at),
        }
      )

      if (row.service_id && eligibleById.has(row.service_id)) {
        if (!isFullReconcile) {
          await tx.exec('MATCH (:Endpoint)-[r:PROVEN_BY]->(o:Outcome {id: $oid}) DELETE r', { oid })
        }
        await tx.exec(
          'MATCH (e:Endpoint {id: $eid}), (o:Outcome {id: $oid}) CREATE (e)-[:PROVEN_BY]->(o)',
          { eid: row.service_id, oid }
        )
      }
    })
  }

  // On incremental runs, link existing outcomes for any newly added endpoints
  if (!isFullReconcile && newlyAddedEndpointIds.size > 0) {
    const newLinks = []
    const projectedIds = new Set(outcomesToProject.map((o) => toInt64(o.id)))
    for (const eid of newlyAddedEndpointIds) {
      const oids = outcomesByServiceId.get(eid) || []
      for (const oid of oids) {
        if (!projectedIds.has(oid)) {
          newLinks.push({ eid, oid })
        }
      }
    }
    if (newLinks.length > 0) {
      await runBatchedBarrier(store, newLinks, BARRIER_BATCH_SIZE, async (tx, link) => {
        await tx.exec(
          'MATCH (e:Endpoint {id: $eid}), (o:Outcome {id: $oid}) CREATE (e)-[:PROVEN_BY]->(o)',
          link
        )
      })
    }
  }

  // 12. Reconcile FALLBACK_FOR edges: (fallback:Endpoint {id: to_service_id})-[:FALLBACK_FOR]->(primary:Endpoint {id: from_service_id})
  if (isFullReconcile) {
    if (desiredFallbacks.length > 0) {
      await runBatchedBarrier(store, desiredFallbacks, BARRIER_BATCH_SIZE, async (tx, edge) => {
        await tx.exec(
          'MATCH (fb:Endpoint {id: $fbId}), (e:Endpoint {id: $primaryId}) CREATE (fb)-[:FALLBACK_FOR {capability: $cap, priority: $prio, source: $src}]->(e)',
          {
            fbId: edge.to_service_id,
            primaryId: edge.from_service_id,
            cap: edge.capability_slug,
            prio: toInt64(edge.priority) ?? 100,
            src: edge.source,
          }
        )
      })
    }
  } else {
    const existingFbRows = await store.query(
      'MATCH (fb:Endpoint)-[r:FALLBACK_FOR]->(e:Endpoint) RETURN fb.id AS to_id, e.id AS from_id, r.capability AS cap, r.priority AS prio, r.source AS src'
    )
    const existingFbMap = new Map()
    for (const r of existingFbRows) {
      const key = `${r.from_id}\0${r.to_id}\0${r.cap}`
      existingFbMap.set(key, r)
    }

    const fbToDelete = []
    for (const [key, r] of existingFbMap.entries()) {
      const desired = desiredFallbackMap.get(key)
      if (!desired || Number(r.prio) !== desired.priority || r.src !== desired.source) {
        fbToDelete.push({ fromId: r.from_id, toId: r.to_id, cap: r.cap })
      }
    }

    const fbToCreate = []
    for (const [key, desired] of desiredFallbackMap.entries()) {
      const existing = existingFbMap.get(key)
      if (!existing || Number(existing.prio) !== desired.priority || existing.src !== desired.source) {
        fbToCreate.push(desired)
      }
    }

    if (fbToDelete.length > 0) {
      await runBatchedBarrier(store, fbToDelete, BARRIER_BATCH_SIZE, async (tx, item) => {
        await tx.exec(
          'MATCH (fb:Endpoint {id: $toId})-[r:FALLBACK_FOR]->(e:Endpoint {id: $fromId}) WHERE r.capability = $cap DELETE r',
          item
        )
      })
    }
    if (fbToCreate.length > 0) {
      await runBatchedBarrier(store, fbToCreate, BARRIER_BATCH_SIZE, async (tx, edge) => {
        await tx.exec(
          'MATCH (fb:Endpoint {id: $fbId}), (e:Endpoint {id: $primaryId}) CREATE (fb)-[:FALLBACK_FOR {capability: $cap, priority: $prio, source: $src}]->(e)',
          {
            fbId: edge.to_service_id,
            primaryId: edge.from_service_id,
            cap: edge.capability_slug,
            prio: toInt64(edge.priority) ?? 100,
            src: edge.source,
          }
        )
      })
    }
  }

  // 13. Prune orphaned Provider, Capability, Host, Rail nodes on incremental runs
  if (!isFullReconcile) {
    const pruneTargets = [
      { label: 'Provider', pk: 'name', expected: expectedProviders },
      { label: 'Capability', pk: 'slug', expected: capabilityLabels },
      { label: 'Host', pk: 'hostname', expected: hostFanoutMap },
      { label: 'Rail', pk: 'name', expected: expectedRails },
    ]
    for (const { label, pk, expected } of pruneTargets) {
      const rows = await store.query(`MATCH (n:${label}) RETURN n.${pk} AS k`)
      const stale = rows.map((r) => r.k).filter((k) => k !== null && k !== undefined && !expected.has(k))
      if (stale.length > 0) {
        await runBatchedBarrier(store, stale, BARRIER_BATCH_SIZE, async (tx, key) => {
          await tx.exec(`MATCH (n:${label} {${pk}: $k}) DETACH DELETE n`, { k: key })
        })
      }
    }
  }

  // 14. Upsert graph_endpoint_scores in SQLite in bounded chunked txns, skipping unchanged rows & pruning stale ones
  const existingScores = new Map()
  await readChunkedRows(
    database,
    'graph_endpoint_scores',
    'service_id, authority_score, host_fanout_score, is_template_cluster',
    null,
    chunkSize,
    (row) => {
      existingScores.set(row.service_id, row)
    }
  )

  const scoresToUpsert = []
  for (const [serviceId, score] of finalScores.entries()) {
    const prev = existingScores.get(serviceId)
    const clusterInt = score.is_template_cluster ? 1 : 0
    if (
      prev &&
      Math.abs((Number(prev.authority_score) || 0) - score.authority_score) <= SCORE_EPSILON &&
      Math.abs((Number(prev.host_fanout_score) || 0) - score.host_fanout_score) <= SCORE_EPSILON &&
      Number(prev.is_template_cluster) === clusterInt
    ) {
      continue
    }
    scoresToUpsert.push({
      service_id: serviceId,
      authority_score: score.authority_score,
      host_fanout_score: score.host_fanout_score,
      is_template_cluster: clusterInt,
    })
  }

  const scoresToDelete = []
  for (const serviceId of existingScores.keys()) {
    if (!eligibleById.has(serviceId)) {
      scoresToDelete.push(serviceId)
    }
  }

  if (scoresToUpsert.length > 0) {
    const upsertScoreStmt = database.prepare(`
      INSERT INTO graph_endpoint_scores (service_id, authority_score, host_fanout_score, is_template_cluster, updated_at)
      VALUES (@service_id, @authority_score, @host_fanout_score, @is_template_cluster, datetime('now'))
      ON CONFLICT(service_id) DO UPDATE SET
        authority_score = excluded.authority_score,
        host_fanout_score = excluded.host_fanout_score,
        is_template_cluster = excluded.is_template_cluster,
        updated_at = datetime('now')
    `)
    const upsertBatchTxn = database.transaction((batch) => {
      for (const row of batch) upsertScoreStmt.run(row)
    })
    for (let i = 0; i < scoresToUpsert.length; i += chunkSize) {
      upsertBatchTxn(scoresToUpsert.slice(i, i + chunkSize))
      await yieldEventLoop()
    }
  }

  if (scoresToDelete.length > 0) {
    const deleteScoreStmt = database.prepare('DELETE FROM graph_endpoint_scores WHERE service_id = ?')
    const deleteBatchTxn = database.transaction((batch) => {
      for (const id of batch) deleteScoreStmt.run(id)
    })
    for (let i = 0; i < scoresToDelete.length; i += chunkSize) {
      deleteBatchTxn(scoresToDelete.slice(i, i + chunkSize))
      await yieldEventLoop()
    }
  }

  // 15. Persist sync_state watermarks ONLY AFTER all LadybugDB writes, CHECKPOINT barriers, and SQLite score writes succeed
  const nowIso = new Date().toISOString()
  const upsertWatermark = database.prepare(`
    INSERT INTO sync_state (key, value, updated_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
  `)
  database.transaction(() => {
    upsertWatermark.run(WATERMARK_SERVICE_UPDATED_AT, maxServiceUpdatedAt)
    upsertWatermark.run(WATERMARK_OUTCOME_SEQ, String(maxOutcomeSeq))
    upsertWatermark.run(WATERMARK_OUTCOME_ID, String(maxOutcomeId))
    if (isFullReconcile) {
      upsertWatermark.run(WATERMARK_FULL_SYNC_AT, nowIso)
    }
  })()

    const counts = await queryGraphCounts(store)
    return { ...counts, full: isFullReconcile, scores_written: scoresToUpsert.length, scores_pruned: scoresToDelete.length }
  } finally {
    if (isFullReconcile) {
      fullReconciling = false
    }
  }
}

// ─── Public sync entrypoint ──────────────────────────────────────────────────

export async function syncGraphOnce({
  database = db,
  graphStore,
  forceFull = false,
  env = process.env,
} = {}) {
  const config = readGraphSyncConfig(env)
  if (!config.enabled) {
    return { ok: true, skipped: true, reason: 'disabled' }
  }
  if (!graphStore && !LADYBUG_AVAILABLE) {
    return { ok: true, skipped: true, reason: 'unavailable' }
  }

  return runExclusive(
    GRAPH_SYNC_JOB_NAME,
    async () => {
      const started = Date.now()
      telemetry.syncing = true
      try {
        let store = graphStore
        let managedPath = null

        if (!store) {
          try {
            const opened = await ensureManagedStore(env)
            store = opened.store
            managedPath = opened.dbPath
          } catch (openErr) {
            const targetPath = resolveGraphDbPath(undefined, env)
            if (targetPath !== ':memory:' && CORRUPTION_ERROR_PATTERN.test(String(openErr?.message || openErr))) {
              console.warn(`[graph-sync] Managed store open failed (${sanitizeGraphError(openErr)}); rebuilding from SQLite...`)
              rebuilding = true
              telemetry.ready = false
              try {
                await closeManagedGraphStore()
                store = await rebuildGraphStore(targetPath, { bufferPoolMb: env?.GRAPH_BUFFER_POOL_MB })
                managedStore = store
                managedStorePath = targetPath
                managedPath = targetPath
                forceFull = true
              } finally {
                rebuilding = false
              }
            } else {
              throw openErr
            }
          }
          if (!store) {
            return { ok: true, skipped: true, reason: 'unavailable' }
          }
        }

        let result
        try {
          result = await executeProjection({
            database,
            store,
            forceFull,
            chunkSize: config.chunkSize,
          })
        } catch (projErr) {
          if (
            !graphStore &&
            managedPath &&
            managedPath !== ':memory:' &&
            CORRUPTION_ERROR_PATTERN.test(String(projErr?.message || projErr))
          ) {
            console.warn(`[graph-sync] Corruption/IO error during sync (${sanitizeGraphError(projErr)}); rebuilding managed store...`)
            rebuilding = true
            telemetry.ready = false
            try {
              await closeManagedGraphStore()
              const rebuilt = await rebuildGraphStore(managedPath, { bufferPoolMb: env?.GRAPH_BUFFER_POOL_MB })
              if (!rebuilt) throw projErr
              managedStore = rebuilt
              managedStorePath = managedPath
              result = await executeProjection({
                database,
                store: rebuilt,
                forceFull: true,
                chunkSize: config.chunkSize,
              })
            } finally {
              rebuilding = false
            }
          } else {
            throw projErr
          }
        }

        const durationMs = Date.now() - started
        telemetry.ready = true
        telemetry.last_sync_at = new Date().toISOString()
        telemetry.last_sync_duration_ms = durationMs
        telemetry.last_error = null
        telemetry.endpoints = result.endpoints
        telemetry.capabilities = result.capabilities
        telemetry.hosts = result.hosts
        telemetry.outcomes = result.outcomes
        telemetry.fallback_edges = result.fallback_edges

        return {
          ok: true,
          duration_ms: durationMs,
          ...result,
        }
      } catch (err) {
        const sanitized = sanitizeGraphError(err)
        telemetry.last_error = sanitized
        telemetry.last_sync_duration_ms = Date.now() - started
        console.error(`[graph-sync] Sync failed: ${sanitized}`)
        return { ok: false, error: sanitized }
      } finally {
        telemetry.syncing = false
      }
    },
    { database }
  )
}

// ─── Scheduler ───────────────────────────────────────────────────────────────

let graphInitialTimer = null
let graphIntervalTimer = null
let graphGeneration = 0

export function stopGraphSyncScheduler() {
  graphGeneration += 1
  if (graphInitialTimer) {
    clearTimeout(graphInitialTimer)
    graphInitialTimer = null
  }
  if (graphIntervalTimer) {
    clearInterval(graphIntervalTimer)
    graphIntervalTimer = null
  }
}

export function startGraphSyncScheduler({
  env = process.env,
  database = db,
  graphStore,
  initialDelayMs,
  tickFn = syncGraphOnce,
} = {}) {
  stopGraphSyncScheduler()
  const config = readGraphSyncConfig(env)
  if (!config.enabled) {
    return { started: false, reason: 'disabled' }
  }
  if (!graphStore && !LADYBUG_AVAILABLE) {
    return { started: false, reason: 'unavailable' }
  }

  const delay = initialDelayMs !== undefined
    ? parseTimerMs(initialDelayMs, config.initialDelayMs, { allowZero: true })
    : config.initialDelayMs
  const myGen = graphGeneration

  const runTick = () => {
    Promise.resolve()
      .then(() => tickFn({ env, database, graphStore }))
      .catch((err) => console.error(`[graph-sync] Scheduled tick failed: ${sanitizeGraphError(err)}`))
  }

  graphInitialTimer = setTimeout(() => {
    graphInitialTimer = null
    if (myGen !== graphGeneration) return
    runTick()
    if (myGen !== graphGeneration) return
    graphIntervalTimer = setInterval(() => {
      if (myGen !== graphGeneration) return
      runTick()
    }, config.intervalMs)
    graphIntervalTimer.unref?.()
  }, delay)
  graphInitialTimer.unref?.()

  return {
    started: true,
    chunkSize: config.chunkSize,
    initialDelayMs: delay,
    intervalMs: config.intervalMs,
  }
}
