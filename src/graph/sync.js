import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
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
  computeHostFanoutAsync,
  deriveFallbackEdgesAsync,
  computeAuthorityScoresAsync,
} from './rank.js'
import { clearDiscoveryCache } from '../queries/discovery-cache.js'

export const GRAPH_SYNC_JOB_NAME = 'graph.sync'
export const FULL_RECONCILE_INTERVAL_MS = 24 * 60 * 60 * 1000 // 24 hours
export const DEFAULT_GRAPH_SYNC_CHUNK_SIZE = 5000
export const DEFAULT_GRAPH_SYNC_INITIAL_DELAY_MS = 45_000
export const DEFAULT_GRAPH_SYNC_INTERVAL_MS = 900_000
export const DEFAULT_GRAPH_COMPACT_MIN_BYTES = 1073741824 // 1 GiB

const MIN_CHUNK_SIZE = 100
const MAX_CHUNK_SIZE = 50_000
const MAX_TIMER_MS = 2_147_483_647
const BARRIER_BATCH_SIZE = 2000
const FALLBACK_BATCH_SIZE = 5000
const SQLITE_IN_CHUNK_SIZE = 900
const SQLITE_SCORE_WRITE_BATCH = 1000
const FALLBACK_RECONCILE_PRIMARY_CHUNK = 1000
const IMPLEMENTS_RECONCILE_ENDPOINT_CHUNK = 2000
const JS_YIELD_STRIDE = 2000
const SCORE_EPSILON = 1e-6
const PRICE_EPSILON = 1e-12

const WATERMARK_SERVICE_UPDATED_AT = 'graph_last_service_updated_at'
const WATERMARK_OUTCOME_SEQ = 'graph_last_outcome_seq'
const WATERMARK_OUTCOME_ID = 'graph_last_outcome_id'
const WATERMARK_FULL_SYNC_AT = 'graph_last_full_sync_at'
const WATERMARK_SOURCE_FINGERPRINT = 'graph_last_source_fingerprint'
const WATERMARK_CAPABILITIES_FINGERPRINT = 'graph_last_capabilities_fingerprint'
const WATERMARK_EDGE_ATTRS_FINGERPRINT = 'graph_last_edge_attrs_fingerprint'

const ELIGIBLE_SERVICES_WHERE =
  "(status IN ('active', 'pending') OR status IS NULL) AND (provider_deleted = 0 OR provider_deleted IS NULL)"

const MATERIAL_SERVICE_COLUMNS =
  'id, name, description, url, protocol, hostname, category, provider, source, status, health_status, price_usd, price_sats, payment_network, payment_asset, featured, domain_verified, verified, is_template, is_demo'

function hasServiceColumn(database, columnName) {
  try {
    return database.prepare('PRAGMA table_info(services)').all().some((c) => c.name === columnName)
  } catch {
    return false
  }
}

function getMaterialServiceColumns(database) {
  return hasServiceColumn(database, 'supply_tier')
    ? `${MATERIAL_SERVICE_COLUMNS}, supply_tier`
    : MATERIAL_SERVICE_COLUMNS
}

function getStep2ServiceColumns(database) {
  return `${getMaterialServiceColumns(database)}, updated_at`
}

function hasSourceToken(source, token) {
  if (typeof source !== 'string' || !source) return false
  return source.split(',').some((part) => part.trim() === token)
}

const LOCK_CONTENTION_ERROR_PATTERN =
  /could not set lock on file|lock is held by pid|resource temporarily unavailable|eagain|ewouldblock/i

const CORRUPTION_ERROR_PATTERN =
  /not a valid lbug database file|database id for temporary file|storage exception|io exception|corrupt|ioerr|i\/o|checksum|malformed|wal\b|catalog|deserialize|unexpected eof|truncated|invalid database/i

const yieldEventLoop = () => new Promise((resolve) => setImmediate(resolve))

class GraphSyncAbortedError extends Error {
  constructor() {
    super('Shutdown requested')
    this.code = 'GRAPH_SYNC_ABORTED'
  }
}

let shutdownRequested = false

export function requestGraphSyncShutdown() {
  shutdownRequested = true
}

export function resetGraphSyncShutdown() {
  shutdownRequested = false
}

function checkShutdownAbort() {
  if (shutdownRequested) {
    throw new GraphSyncAbortedError()
  }
}

export function isLockContentionError(err) {
  const msg = String(err?.message || err || '')
  return LOCK_CONTENTION_ERROR_PATTERN.test(msg)
}

export function isRecoverableCorruptionError(err) {
  if (err?.code === 'GRAPH_SYNC_ABORTED') return false
  if (isLockContentionError(err)) return false
  const msg = String(err?.message || err || '')
  return CORRUPTION_ERROR_PATTERN.test(msg)
}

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

function parseCompactMinBytes(raw, defaultValue = DEFAULT_GRAPH_COMPACT_MIN_BYTES) {
  if (raw === undefined || raw === null) return defaultValue
  const trimmed = String(raw).trim()
  if (!/^\d+$/.test(trimmed)) return defaultValue
  const n = Number(trimmed)
  if (!Number.isSafeInteger(n) || n < 0) return defaultValue
  return n
}

function isMemoryStorePath(value) {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  return trimmed === ':memory:' || /^file::memory:/i.test(trimmed)
}

function sumRegularFileBytes(targetPath) {
  let st
  try {
    st = lstatSync(targetPath)
  } catch (err) {
    if (err?.code === 'ENOENT') return 0
    throw err
  }
  if (st.isFile()) return st.size
  if (st.isDirectory()) {
    let entries
    try {
      entries = readdirSync(targetPath)
    } catch (err) {
      if (err?.code === 'ENOENT') return 0
      throw err
    }
    let total = 0
    for (const entry of entries) {
      total += sumRegularFileBytes(join(targetPath, entry))
    }
    return total
  }
  return 0
}

export function getGraphStoreSizeBytes(managedPath) {
  if (!managedPath || typeof managedPath !== 'string') return 0
  const trimmed = managedPath.trim()
  if (!trimmed || isMemoryStorePath(trimmed)) return 0
  return sumRegularFileBytes(trimmed)
}

export function shouldCompactGraphStore(
  managedPath,
  env = process.env,
  { isManaged = true, willRunFullReconcile = true, sizeBytes } = {}
) {
  if (!isManaged) return false
  if (typeof managedPath !== 'string') return false
  const trimmed = managedPath.trim()
  if (!trimmed || isMemoryStorePath(trimmed)) return false
  if (willRunFullReconcile !== true) return false
  const compactMinBytes = parseCompactMinBytes(env?.GRAPH_COMPACT_MIN_BYTES, DEFAULT_GRAPH_COMPACT_MIN_BYTES)
  if (compactMinBytes <= 0) return false
  const currentBytes = sizeBytes ?? getGraphStoreSizeBytes(trimmed)
  return currentBytes >= compactMinBytes
}

export function readGraphSyncConfig(env = process.env) {
  const source = env || {}
  const enabled = isGraphEnabled(source) && source.DISABLE_LADYBUG !== '1'
  return {
    enabled,
    chunkSize: parseChunkSize(source.GRAPH_SYNC_CHUNK_SIZE, DEFAULT_GRAPH_SYNC_CHUNK_SIZE),
    initialDelayMs: parseTimerMs(source.GRAPH_SYNC_INITIAL_DELAY_MS, DEFAULT_GRAPH_SYNC_INITIAL_DELAY_MS, { allowZero: true }),
    intervalMs: parseTimerMs(source.GRAPH_SYNC_INTERVAL_MS, DEFAULT_GRAPH_SYNC_INTERVAL_MS, { allowZero: false }),
    fullReconcileIntervalMs: parseTimerMs(
      source.GRAPH_SYNC_FULL_RECONCILE_INTERVAL_MS,
      FULL_RECONCILE_INTERVAL_MS,
      { allowZero: false }
    ),
    compactMinBytes: parseCompactMinBytes(source.GRAPH_COMPACT_MIN_BYTES, DEFAULT_GRAPH_COMPACT_MIN_BYTES),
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
const storeBaselines = new WeakMap()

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
  if (fullReconciling || rebuilding) {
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
  clearDiscoveryCache()
  if (store) {
    storeBaselines.delete(store)
    if (!store.closed) {
      await store.close()
    }
  }
}

async function ensureManagedStore(env, createStoreFn = createGraphStore) {
  const targetPath = resolveGraphDbPath(undefined, env)
  if (managedStore && !managedStore.closed && managedStorePath === targetPath) {
    return { store: managedStore, dbPath: targetPath, created: false }
  }
  await closeManagedGraphStore()
  const existedBeforeOpen = targetPath !== ':memory:' && existsSync(targetPath)
  const store = createStoreFn({
    dbPath: targetPath,
    bufferPoolMb: env?.GRAPH_BUFFER_POOL_MB,
    readOnly: false,
    env,
  })
  if (!store) return { store: null, dbPath: targetPath, created: false }
  try {
    await store.applySchema()
  } catch (err) {
    await store.close().catch(() => {})
    throw err
  }
  managedStore = store
  managedStorePath = targetPath
  return { store, dbPath: targetPath, created: targetPath !== ':memory:' && !existedBeforeOpen }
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

function toDoubleStr(v) {
  const n = toDouble(v)
  return n === null ? null : String(n)
}

function toStr(v) {
  if (v === null || v === undefined) return null
  return String(v)
}

function doublesDiffer(a, b) {
  const na = toDouble(a)
  const nb = toDouble(b)
  if (na === null && nb === null) return false
  if (na === null || nb === null) return true
  return Math.abs(na - nb) > PRICE_EPSILON
}

function runSyncQuery(store, cypher, params) {
  if (typeof store.syncQuery === 'function') {
    return store.syncQuery(cypher, params)
  }
  return store.query(cypher, params)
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

export function computeSupplyTier(ep, isTemplateCluster, isQuarantined) {
  if (isQuarantined) return 'quarantined'
  if (ep.supply_tier === 'tier1_curated') return 'tier1_curated'
  if (ep.is_template === 1 || ep.is_demo === 1 || isTemplateCluster) return 'template'
  if (ep.featured === 1 || hasSourceToken(ep.source, 'exclusive')) return 'curated'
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
    `SELECT ${selectCols} FROM ${table} WHERE rowid > ? AND rowid <= ? ${where} ORDER BY rowid`
  )
  for (let from = (bounds.lo ?? 1) - 1; from < bounds.hi; from += chunkSize) {
    checkShutdownAbort()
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
  for (let i = 0; i < ids.length; i += SQLITE_IN_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + SQLITE_IN_CHUNK_SIZE)
    const placeholders = chunk.map(() => '?').join(', ')
    const rows = database.prepare(`
      SELECT id, name, description, price_usd, price_sats, payment_network, payment_asset
      FROM services
      WHERE id IN (${placeholders})
    `).all(...chunk)
    for (const row of rows) {
      map.set(row.id, row)
    }
  }
  return map
}

// ─── 5-source chunked no-op fingerprint ──────────────────────────────────────

function hashField(v) {
  return v === null || v === undefined ? '\x01' : String(v)
}

function serializeServiceMaterialRow(r) {
  return `${hashField(r.id)}\0${hashField(r.name)}\0${hashField(r.description)}\0${hashField(r.url)}\0${hashField(r.protocol)}\0${hashField(r.hostname)}\0${hashField(r.category)}\0${hashField(r.provider)}\0${hashField(r.source)}\0${hashField(r.status)}\0${hashField(r.health_status)}\0${hashField(r.price_usd)}\0${hashField(r.price_sats)}\0${hashField(r.payment_network)}\0${hashField(r.payment_asset)}\0${hashField(r.featured)}\0${hashField(r.domain_verified)}\0${hashField(r.verified)}\0${hashField(r.is_template)}\0${hashField(r.is_demo)}\0${hashField(r.supply_tier)}\n`
}

async function computeSourceFingerprint(database, chunkSize) {
  // (a) Chunked rowid streaming SHA-256 over all 21 material services columns
  //     (excludes reliability_score and updated_at; text columns are not retained in RAM).
  const servicesHash = createHash('sha256')
  const edgeAttrsHash = createHash('sha256')
  const materialColumns = getMaterialServiceColumns(database)
  await readChunkedRows(
    database,
    'services',
    materialColumns,
    ELIGIBLE_SERVICES_WHERE,
    chunkSize,
    (r) => {
      servicesHash.update(serializeServiceMaterialRow(r))
      edgeAttrsHash.update(
        `${hashField(r.id)}\0${hashField(r.provider)}\0${hashField(r.payment_network)}\0${hashField(r.payment_asset)}\n`
      )
    }
  )
  const edgeAttrsFingerprint = edgeAttrsHash.digest('hex')
  checkShutdownAbort()

  // (b) Indexed COUNT(*), MAX(resolution_seq), MAX(id) on router_outcomes
  const outcomesRow = database
    .prepare('SELECT COUNT(*) AS cnt, MAX(resolution_seq) AS max_seq, MAX(id) AS max_id FROM router_outcomes')
    .get()
  const outcomesSummary = `${outcomesRow?.cnt ?? 0}:${outcomesRow?.max_seq ?? ''}:${outcomesRow?.max_id ?? ''}`
  await yieldEventLoop()
  checkShutdownAbort()

  // (c) Chunked streaming SHA-256 on endpoint_capabilities (stored separately too; excludes updated_at)
  const capHash = createHash('sha256')
  await readChunkedRows(
    database,
    'endpoint_capabilities',
    'service_id, capability_slug, confidence, source',
    null,
    chunkSize,
    (r) => {
      capHash.update(
        `${hashField(r.service_id)}\0${hashField(r.capability_slug)}\0${hashField(r.confidence)}\0${hashField(r.source)}\n`
      )
    }
  )
  const capabilitiesFingerprint = capHash.digest('hex')
  checkShutdownAbort()

  // (d) Chunked streaming SHA-256 on fallback_edges (excludes updated_at)
  const fbHash = createHash('sha256')
  await readChunkedRows(
    database,
    'fallback_edges',
    'from_service_id, to_service_id, capability_slug, priority, source',
    null,
    chunkSize,
    (r) => {
      fbHash.update(
        `${hashField(r.from_service_id)}\0${hashField(r.to_service_id)}\0${hashField(r.capability_slug)}\0${hashField(r.priority)}\0${hashField(r.source)}\n`
      )
    }
  )
  checkShutdownAbort()

  // (e) Sorted hash of getExcludedHosts(database)
  const excludedHosts = getExcludedHosts(database)
  const hostsHash = createHash('sha256')
    .update([...excludedHosts].sort().join('\0'))
    .digest('hex')

  const sourceFingerprint = createHash('sha256')
    .update(servicesHash.digest('hex'))
    .update('|')
    .update(outcomesSummary)
    .update('|')
    .update(capabilitiesFingerprint)
    .update('|')
    .update(fbHash.digest('hex'))
    .update('|')
    .update(hostsHash)
    .digest('hex')

  return { sourceFingerprint, capabilitiesFingerprint, edgeAttrsFingerprint, excludedHosts }
}

// ─── Batched LadybugDB barrier helpers ───────────────────────────────────────

async function runBatchedUnwind(runWriteBarrier, items, batchSize, cypher, mapItem) {
  for (let i = 0; i < items.length; i += batchSize) {
    checkShutdownAbort()
    const slice = items.slice(i, i + batchSize)
    const rows = mapItem ? slice.map(mapItem) : slice
    await runWriteBarrier(async (tx) => {
      await tx.exec(cypher, { rows })
    })
    if (i + batchSize < items.length) {
      await yieldEventLoop()
    }
  }
}

async function detachDeleteKeysInBatches(runWriteBarrier, label, pk, keys) {
  for (let i = 0; i < keys.length; i += BARRIER_BATCH_SIZE) {
    checkShutdownAbort()
    const slice = keys.slice(i, i + BARRIER_BATCH_SIZE)
    await runWriteBarrier(async (tx) => {
      await tx.exec(`MATCH (n:${label}) WHERE n.${pk} IN $ids DETACH DELETE n`, { ids: slice })
    })
    if (i + BARRIER_BATCH_SIZE < keys.length) {
      await yieldEventLoop()
    }
  }
}

async function clearGraphStoreInBatches(store, runWriteBarrier) {
  const labels = [
    { label: 'Endpoint', pk: 'id' },
    { label: 'Outcome', pk: 'id' },
    { label: 'Provider', pk: 'name' },
    { label: 'Capability', pk: 'slug' },
    { label: 'Host', pk: 'hostname' },
    { label: 'Rail', pk: 'name' },
  ]
  for (const { label, pk } of labels) {
    checkShutdownAbort()
    const rows = await runSyncQuery(store, `MATCH (n:${label}) RETURN n.${pk} AS k`)
    const keys = rows.map((r) => r.k).filter((k) => k !== null && k !== undefined)
    if (keys.length === 0) continue
    await detachDeleteKeysInBatches(runWriteBarrier, label, pk, keys)
  }
}

async function queryGraphCounts(store) {
  // Serialized to 1 in-flight query at a time so HTTP readers keep >= 3 of 4 reader slots free.
  const epRows = await store.query('MATCH (e:Endpoint) RETURN count(e) AS cnt')
  const capRows = await store.query('MATCH (c:Capability) RETURN count(c) AS cnt')
  const hostRows = await store.query('MATCH (h:Host) RETURN count(h) AS cnt')
  const outRows = await store.query('MATCH (o:Outcome) RETURN count(o) AS cnt')
  const fbRows = await store.query('MATCH ()-[r:FALLBACK_FOR]->() RETURN count(r) AS cnt')
  return {
    endpoints: Number(epRows[0]?.cnt ?? 0),
    capabilities: Number(capRows[0]?.cnt ?? 0),
    hosts: Number(hostRows[0]?.cnt ?? 0),
    outcomes: Number(outRows[0]?.cnt ?? 0),
    fallback_edges: Number(fbRows[0]?.cnt ?? 0),
  }
}

function providerSig(prov) {
  return `${toStr(prov.domain) ?? '\x01'}\0${toBool(prov.verified) ? '1' : '0'}`
}

function hostSig(host) {
  return `${toInt64(host.endpoint_count) ?? 0}\0${String(toDouble(host.template_ratio) ?? 0)}\0${String(toDouble(host.host_fanout_score) ?? 0)}\0${toBool(host.quarantined) ? '1' : '0'}`
}

function buildOperatesSig(names) {
  if (!names || names.length === 0) return ''
  return [...names].sort().join('\x02')
}

function buildImplementsSig(entries) {
  if (!entries || entries.length === 0) return ''
  return entries
    .map((c) => `${c.slug}\0${c.conf ?? '\x01'}\0${c.src ?? '\x01'}`)
    .sort()
    .join('\x02')
}

function buildAcceptsSig(entries) {
  if (!entries || entries.length === 0) return ''
  return entries
    .map((a) => `${a.rname}\0${a.net ?? '\x01'}\0${a.asset ?? '\x01'}\0${a.usd ?? '\x01'}\0${a.sats === null || a.sats === undefined ? '\x01' : String(a.sats)}`)
    .sort()
    .join('\x02')
}

function buildHostedOnSig(hosts) {
  if (!hosts || hosts.length === 0) return ''
  return [...hosts].sort().join('\x02')
}

async function fetchLiveEndpointEdgeTuples(store, ids) {
  // Serialized to 1 in-flight query at a time (on store.query) so HTTP readers keep >= 3 of 4 slots free.
  const opRows = await store.query(
    'MATCH (p:Provider)-[:OPERATES]->(e:Endpoint) WHERE e.id IN $ids RETURN e.id AS eid, p.name AS pname',
    { ids }
  )
  const impRows = await store.query(
    'MATCH (e:Endpoint)-[r:IMPLEMENTS]->(c:Capability) WHERE e.id IN $ids RETURN e.id AS eid, c.slug AS slug, r.confidence AS conf, r.source AS src',
    { ids }
  )
  const accRows = await store.query(
    'MATCH (e:Endpoint)-[r:ACCEPTS]->(rail:Rail) WHERE e.id IN $ids RETURN e.id AS eid, rail.name AS rname, r.network AS net, r.asset AS asset, r.price_usd AS usd, r.price_sats AS sats',
    { ids }
  )
  const hostRows = await store.query(
    'MATCH (e:Endpoint)-[:HOSTED_ON]->(h:Host) WHERE e.id IN $ids RETURN e.id AS eid, h.hostname AS host',
    { ids }
  )

  const opById = new Map()
  for (const r of opRows) {
    if (!r.eid || r.pname === null || r.pname === undefined) continue
    let list = opById.get(r.eid)
    if (!list) {
      list = []
      opById.set(r.eid, list)
    }
    list.push(toStr(r.pname))
  }

  const impById = new Map()
  for (const r of impRows) {
    if (!r.eid || !r.slug) continue
    let list = impById.get(r.eid)
    if (!list) {
      list = []
      impById.set(r.eid, list)
    }
    list.push({
      slug: toStr(r.slug),
      conf: toDoubleStr(toDouble(r.conf) ?? 1.0),
      src: toStr(r.src) || '',
    })
  }

  const accById = new Map()
  for (const r of accRows) {
    if (!r.eid || !r.rname) continue
    let list = accById.get(r.eid)
    if (!list) {
      list = []
      accById.set(r.eid, list)
    }
    list.push({
      rname: toStr(r.rname),
      net: toStr(r.net),
      asset: toStr(r.asset),
      usd: toDoubleStr(r.usd),
      sats: toInt64(r.sats),
    })
  }

  const hostById = new Map()
  for (const r of hostRows) {
    if (!r.eid || !r.host) continue
    let list = hostById.get(r.eid)
    if (!list) {
      list = []
      hostById.set(r.eid, list)
    }
    list.push(toStr(r.host))
  }

  const tuples = new Map()
  for (const eid of ids) {
    tuples.set(eid, [
      buildOperatesSig(opById.get(eid)),
      buildImplementsSig(impById.get(eid)),
      buildAcceptsSig(accById.get(eid)),
      buildHostedOnSig(hostById.get(eid)),
    ])
  }
  return tuples
}

async function computeFallbackDigests(eligibleById, desiredFallbacks) {
  const tokensByPrimary = new Map()
  for (let i = 0; i < desiredFallbacks.length; i++) {
    const edge = desiredFallbacks[i]
    let list = tokensByPrimary.get(edge.from_service_id)
    if (!list) {
      list = []
      tokensByPrimary.set(edge.from_service_id, list)
    }
    list.push(`${edge.to_service_id}\0${edge.capability_slug}\0${toInt64(edge.priority) ?? 100}\0${edge.source ?? ''}`)
    if ((i + 1) % JS_YIELD_STRIDE === 0) {
      await yieldEventLoop()
      checkShutdownAbort()
    }
  }

  const digests = new Map()
  let idx = 0
  for (const pid of eligibleById.keys()) {
    const list = tokensByPrimary.get(pid)
    if (!list || list.length === 0) {
      digests.set(pid, '')
    } else {
      list.sort()
      const joined = list.join('\x02')
      digests.set(
        pid,
        joined.length <= 64
          ? `r:${joined}`
          : `h:${createHash('sha256').update(joined).digest('base64')}`
      )
      tokensByPrimary.delete(pid)
    }
    idx += 1
    if (idx % JS_YIELD_STRIDE === 0) {
      await yieldEventLoop()
      checkShutdownAbort()
    }
  }
  return digests
}

async function hasMissingBaselineKey(baselineKeys, expectedCollection) {
  let idx = 0
  for (const key of baselineKeys) {
    if (!expectedCollection.has(key)) return true
    idx += 1
    if (idx % JS_YIELD_STRIDE === 0) {
      await yieldEventLoop()
      checkShutdownAbort()
    }
  }
  return false
}

function serializeCapabilitiesList(caps) {
  if (!caps || caps.length === 0) return ''
  return [...caps]
    .sort((a, b) => (a.capability_slug < b.capability_slug ? -1 : a.capability_slug > b.capability_slug ? 1 : 0))
    .map((c) => `${c.capability_slug}\0${Number(c.confidence ?? 1)}\0${c.source ?? ''}`)
    .join('\x02')
}

async function findCapabilitiesDirtyEndpoints(store, existingEligibleIds, capabilitiesByServiceId) {
  const dirty = new Set()
  for (let i = 0; i < existingEligibleIds.length; i += IMPLEMENTS_RECONCILE_ENDPOINT_CHUNK) {
    checkShutdownAbort()
    const chunk = existingEligibleIds.slice(i, i + IMPLEMENTS_RECONCILE_ENDPOINT_CHUNK)
    const rows = await store.query(
      'MATCH (e:Endpoint)-[r:IMPLEMENTS]->(c:Capability) WHERE e.id IN $ids RETURN e.id AS eid, c.slug AS slug, r.confidence AS conf, r.source AS src',
      { ids: chunk }
    )
    const existingCapsById = new Map()
    for (const r of rows) {
      if (!r.eid || !r.slug) continue
      let list = existingCapsById.get(r.eid)
      if (!list) {
        list = []
        existingCapsById.set(r.eid, list)
      }
      list.push({
        capability_slug: r.slug,
        confidence: toDouble(r.conf) ?? 1.0,
        source: toStr(r.src) || '',
      })
    }

    for (const eid of chunk) {
      const existingSig = serializeCapabilitiesList(existingCapsById.get(eid))
      const desiredSig = serializeCapabilitiesList(capabilitiesByServiceId.get(eid))
      if (existingSig !== desiredSig) {
        dirty.add(eid)
      }
    }

    if (i + IMPLEMENTS_RECONCILE_ENDPOINT_CHUNK < existingEligibleIds.length) {
      await yieldEventLoop()
    }
  }
  return dirty
}

// ─── Core projection pipeline ────────────────────────────────────────────────

async function executeProjection({
  database,
  store,
  forceFull,
  chunkSize,
  fullReconcileIntervalMs = FULL_RECONCILE_INTERVAL_MS,
}) {
  checkShutdownAbort()

  let wroteToGraph = false
  const runWriteBarrier = async (fn, opts = {}) => {
    const res = await store.withWriteBarrier(fn, { ...opts, checkpoint: false })
    wroteToGraph = true
    return res
  }

  // 1. Inspect live graph emptiness & sync_state watermarks BEFORE trusting watermarks
  const existingCountRows = await store.query('MATCH (e:Endpoint) RETURN count(e) AS cnt')
  const existingEndpointCount = Number(existingCountRows[0]?.cnt ?? 0)

  const lastOutcomeSeq = parseSafeWatermarkInt(readSyncState(database, WATERMARK_OUTCOME_SEQ))
  const lastOutcomeId = parseSafeWatermarkInt(readSyncState(database, WATERMARK_OUTCOME_ID))
  const lastFullSyncAt = readSyncState(database, WATERMARK_FULL_SYNC_AT)
  const lastSourceFingerprint = readSyncState(database, WATERMARK_SOURCE_FINGERPRINT) || ''
  const lastCapabilitiesFingerprint = readSyncState(database, WATERMARK_CAPABILITIES_FINGERPRINT) || ''
  const lastEdgeAttrsFingerprint = readSyncState(database, WATERMARK_EDGE_ATTRS_FINGERPRINT) || ''
  const parsedFullSyncMs = lastFullSyncAt ? Date.parse(lastFullSyncAt) : NaN

  // 1b. Chunked 5-source fingerprint check — short-circuit idle ticks cleanly
  const {
    sourceFingerprint,
    capabilitiesFingerprint,
    edgeAttrsFingerprint,
    excludedHosts,
  } = await computeSourceFingerprint(database, chunkSize)

  const isFullReconcileDue = Boolean(
    forceFull ||
    existingEndpointCount === 0 ||
    Number.isNaN(parsedFullSyncMs) ||
    (Date.now() - parsedFullSyncMs >= fullReconcileIntervalMs)
  )

  if (
    !isFullReconcileDue &&
    telemetry.ready === true &&
    existingEndpointCount > 0 &&
    (telemetry.endpoints === null || telemetry.endpoints === existingEndpointCount) &&
    lastSourceFingerprint &&
    sourceFingerprint === lastSourceFingerprint
  ) {
    const cachedCounts = telemetry.endpoints !== null
      ? {
        endpoints: telemetry.endpoints,
        capabilities: telemetry.capabilities,
        hosts: telemetry.hosts,
        outcomes: telemetry.outcomes,
        fallback_edges: telemetry.fallback_edges,
      }
      : await queryGraphCounts(store)
    return {
      ...cachedCounts,
      noop: true,
      full: false,
      upserted: 0,
      fallbacks_checked: 0,
      scores_written: 0,
      scores_pruned: 0,
    }
  }

  // 2. Read eligible services in bounded rowid chunks: hash all 21 material columns per service
  //    into nextServiceDigests while keeping eligibleEndpoints minimal (no name/description in RAM).
  const eligibleEndpoints = []
  const eligibleById = new Map()
  const nextServiceDigests = new Map()
  let maxServiceUpdatedAt = ''
  const step2Columns = getStep2ServiceColumns(database)

  await readChunkedRows(
    database,
    'services',
    step2Columns,
    ELIGIBLE_SERVICES_WHERE,
    chunkSize,
    (row) => {
      nextServiceDigests.set(
        row.id,
        createHash('sha256').update(serializeServiceMaterialRow(row)).digest('base64')
      )
      const host = (typeof row.hostname === 'string' && row.hostname.trim())
        ? row.hostname.trim().toLowerCase()
        : extractHostname(row.url)
      const ep = {
        id: row.id,
        url: row.url,
        protocol: row.protocol,
        hostname: host,
        category: row.category,
        provider: row.provider,
        source: row.source,
        status: row.status,
        health_status: row.health_status,
        featured: row.featured,
        domain_verified: row.domain_verified,
        verified: row.verified,
        is_template: row.is_template,
        is_demo: row.is_demo,
        updated_at: row.updated_at,
        ...(row.supply_tier !== undefined ? { supply_tier: row.supply_tier } : {}),
      }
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
    (Date.now() - parsedFullSyncMs >= fullReconcileIntervalMs)
  )

  // 3. Read explicit endpoint_capabilities and build merged capabilities map
  let capabilitiesByServiceId = new Map()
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

  for (let i = 0; i < eligibleEndpoints.length; i++) {
    const ep = eligibleEndpoints[i]
    const slug = normalizeCapabilitySlug(ep.category)
    if (slug) {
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
    if ((i + 1) % JS_YIELD_STRIDE === 0) {
      await yieldEventLoop()
      checkShutdownAbort()
    }
  }

  // 4. Read explicit fallback_edges in bounded rowid chunks
  let explicitFallbacks = []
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
  let outcomesAggMap = new Map()
  let outcomesToProject = []
  let outcomesByServiceId = new Map()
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

  // 6. Full-aggregate yielded scoring: computeHostFanoutAsync -> baseScores -> deriveFallbackEdgesAsync -> finalScores
  const rankOpts = { onYield: checkShutdownAbort }
  const hostFanoutMap = await computeHostFanoutAsync(eligibleEndpoints, excludedHosts, rankOpts)
  let baseScores = await computeAuthorityScoresAsync(eligibleEndpoints, outcomesAggMap, hostFanoutMap, [], rankOpts)
  let derivedFallbacks = await deriveFallbackEdgesAsync(
    eligibleEndpoints,
    capabilitiesByServiceId,
    baseScores,
    excludedHosts,
    { maxPerEndpoint: 5, onYield: checkShutdownAbort }
  )
  // Release baseScores eagerly
  baseScores = null

  // Merge explicit + derived fallback edges (explicit takes precedence on identical triple).
  // deriveFallbackEdgesAsync already guarantees unique (from, to, cap) triples, so we only
  // need to index explicit edges rather than building a 500k-entry deduplication Map.
  let desiredFallbacks = []
  const explicitKeys = new Set()
  for (let i = 0; i < explicitFallbacks.length; i++) {
    const edge = explicitFallbacks[i]
    const key = `${edge.from_service_id}\0${edge.to_service_id}\0${edge.capability_slug}`
    if (!explicitKeys.has(key)) {
      explicitKeys.add(key)
      desiredFallbacks.push(edge)
    }
    if ((i + 1) % JS_YIELD_STRIDE === 0) {
      await yieldEventLoop()
      checkShutdownAbort()
    }
  }
  explicitFallbacks = null

  if (explicitKeys.size === 0) {
    desiredFallbacks = derivedFallbacks
  } else {
    for (let i = 0; i < derivedFallbacks.length; i++) {
      const edge = derivedFallbacks[i]
      const key = `${edge.from_service_id}\0${edge.to_service_id}\0${edge.capability_slug}`
      if (!explicitKeys.has(key)) {
        desiredFallbacks.push(edge)
      }
      if ((i + 1) % JS_YIELD_STRIDE === 0) {
        await yieldEventLoop()
        checkShutdownAbort()
      }
    }
    explicitKeys.clear()
  }
  derivedFallbacks = null

  const finalScores = await computeAuthorityScoresAsync(
    eligibleEndpoints,
    outcomesAggMap,
    hostFanoutMap,
    desiredFallbacks,
    rankOpts
  )
  outcomesAggMap = null

  // Build expected lookup sets for Provider, Capability, Host, Rail
  const expectedProviders = new Map()
  const expectedRails = new Set()
  for (let i = 0; i < eligibleEndpoints.length; i++) {
    const ep = eligibleEndpoints[i]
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
    if ((i + 1) % JS_YIELD_STRIDE === 0) {
      await yieldEventLoop()
      checkShutdownAbort()
    }
  }

  // 7. Determine endpoints to upsert & remove in LadybugDB
  const prevBaseline = storeBaselines.get(store)
  const baseline = (
    !isFullReconcile &&
    prevBaseline &&
    lastSourceFingerprint &&
    prevBaseline.sourceFingerprint === lastSourceFingerprint
  )
    ? prevBaseline
    : null

  // Build canonical dimension signature maps for scoped Step 9 & Step 13
  const nextRails = new Set(expectedRails)
  const nextProviders = new Map()
  let provSigIdx = 0
  for (const [name, prov] of expectedProviders.entries()) {
    nextProviders.set(name, providerSig(prov))
    provSigIdx += 1
    if (provSigIdx % JS_YIELD_STRIDE === 0) {
      await yieldEventLoop()
      checkShutdownAbort()
    }
  }
  const nextCapabilities = new Map()
  let capSigIdx = 0
  for (const [slug, label] of capabilityLabels.entries()) {
    nextCapabilities.set(slug, label)
    capSigIdx += 1
    if (capSigIdx % JS_YIELD_STRIDE === 0) {
      await yieldEventLoop()
      checkShutdownAbort()
    }
  }
  const nextHosts = new Map()
  let hostSigIdx = 0
  for (const [hostname, host] of hostFanoutMap.entries()) {
    nextHosts.set(hostname, hostSig(host))
    hostSigIdx += 1
    if (hostSigIdx % JS_YIELD_STRIDE === 0) {
      await yieldEventLoop()
      checkShutdownAbort()
    }
  }

  let endpointsToUpsert = eligibleEndpoints
  let endpointsToDelete = []
  const newlyAddedEndpointIds = new Set()

  // Invalidate any cached per-store baseline before the first LadybugDB mutation.
  storeBaselines.delete(store)

  if (isFullReconcile) {
    // Flip fullReconciling and telemetry.ready = false BEFORE destructive clear so readers
    // cleanly degrade to SQLite and telemetry.ready stays false if reconcile aborts or throws.
    fullReconciling = true
    telemetry.ready = false
  }
  try {
    if (isFullReconcile) {
      if (existingEndpointCount > 0) {
        await clearGraphStoreInBatches(store, runWriteBarrier)
      }
    } else if (baseline?.serviceDigests) {
      // Warm start: verify live Endpoint scores/supply_tier and compare per-service material digests.
      checkShutdownAbort()
      const existingRows = await runSyncQuery(
        store,
        'MATCH (e:Endpoint) RETURN e.id AS id, e.authority_score AS authority_score, e.host_fanout_score AS host_fanout_score, e.supply_tier AS supply_tier'
      )
      const existingMap = new Map()
      for (let i = 0; i < existingRows.length; i++) {
        const r = existingRows[i]
        if (r.id) existingMap.set(r.id, r)
        if ((i + 1) % JS_YIELD_STRIDE === 0) {
          await yieldEventLoop()
          checkShutdownAbort()
        }
      }

      const existingEligibleIds = []
      let delScanIdx = 0
      for (const id of existingMap.keys()) {
        if (!eligibleById.has(id)) {
          endpointsToDelete.push(id)
        } else {
          existingEligibleIds.push(id)
        }
        delScanIdx += 1
        if (delScanIdx % JS_YIELD_STRIDE === 0) {
          await yieldEventLoop()
          checkShutdownAbort()
        }
      }

      const capabilitiesChanged = capabilitiesFingerprint !== lastCapabilitiesFingerprint
      const capsDirtyEndpointIds = capabilitiesChanged && existingEligibleIds.length > 0
        ? await findCapabilitiesDirtyEndpoints(store, existingEligibleIds, capabilitiesByServiceId)
        : new Set()

      endpointsToUpsert = []
      for (let i = 0; i < eligibleEndpoints.length; i++) {
        const ep = eligibleEndpoints[i]
        const existing = existingMap.get(ep.id)
        const score = finalScores.get(ep.id)
        const hostInfo = ep.hostname ? hostFanoutMap.get(ep.hostname) : null
        const supplyTier = computeSupplyTier(ep, score?.is_template_cluster, Boolean(hostInfo?.quarantined))

        if (!existing) {
          endpointsToUpsert.push(ep)
          newlyAddedEndpointIds.add(ep.id)
        } else {
          const digestDirty = nextServiceDigests.get(ep.id) !== baseline.serviceDigests.get(ep.id)
          const scoreDirty =
            Math.abs((Number(existing.authority_score) || 0) - (score?.authority_score ?? 0)) > SCORE_EPSILON ||
            Math.abs((Number(existing.host_fanout_score) || 0) - (score?.host_fanout_score ?? 0)) > SCORE_EPSILON ||
            existing.supply_tier !== supplyTier
          const capsDirty = capsDirtyEndpointIds.has(ep.id)

          if (digestDirty || scoreDirty || capsDirty) {
            endpointsToUpsert.push(ep)
          }
        }

        if ((i + 1) % JS_YIELD_STRIDE === 0) {
          await yieldEventLoop()
          checkShutdownAbort()
        }
      }
    } else {
      // Cold start (!baseline): read IDs first (never loading all descriptions into RAM),
      // then compare all projected scalar fields + edge attrs in BARRIER_BATCH_SIZE chunks.
      checkShutdownAbort()
      const existingIdRows = await runSyncQuery(store, 'MATCH (e:Endpoint) RETURN e.id AS id')
      const existingIdSet = new Set()
      for (let i = 0; i < existingIdRows.length; i++) {
        const id = existingIdRows[i]?.id
        if (id) existingIdSet.add(id)
        if ((i + 1) % JS_YIELD_STRIDE === 0) {
          await yieldEventLoop()
          checkShutdownAbort()
        }
      }

      const existingEligibleIds = []
      let delScanIdx = 0
      for (const id of existingIdSet) {
        if (!eligibleById.has(id)) {
          endpointsToDelete.push(id)
        } else {
          existingEligibleIds.push(id)
        }
        delScanIdx += 1
        if (delScanIdx % JS_YIELD_STRIDE === 0) {
          await yieldEventLoop()
          checkShutdownAbort()
        }
      }

      const capabilitiesChanged = capabilitiesFingerprint !== lastCapabilitiesFingerprint
      const capsDirtyEndpointIds = capabilitiesChanged && existingEligibleIds.length > 0
        ? await findCapabilitiesDirtyEndpoints(store, existingEligibleIds, capabilitiesByServiceId)
        : new Set()

      const edgeAttrsChanged = edgeAttrsFingerprint !== lastEdgeAttrsFingerprint

      endpointsToUpsert = []
      for (let i = 0; i < eligibleEndpoints.length; i++) {
        const ep = eligibleEndpoints[i]
        if (!existingIdSet.has(ep.id)) {
          endpointsToUpsert.push(ep)
          newlyAddedEndpointIds.add(ep.id)
        }
        if ((i + 1) % JS_YIELD_STRIDE === 0) {
          await yieldEventLoop()
          checkShutdownAbort()
        }
      }

      for (let i = 0; i < existingEligibleIds.length; i += BARRIER_BATCH_SIZE) {
        checkShutdownAbort()
        const chunk = existingEligibleIds.slice(i, i + BARRIER_BATCH_SIZE)
        const chunkSet = new Set(chunk)
        const chunkRows = await runSyncQuery(
          store,
          `MATCH (e:Endpoint) WHERE e.id IN $ids
           RETURN e.id AS id, e.name AS name, e.description AS description, e.url AS url,
                  e.protocol AS protocol, e.hostname AS hostname, e.category AS category,
                  e.health_status AS health_status, e.price_usd AS price_usd, e.price_sats AS price_sats,
                  e.featured AS featured, e.domain_verified AS domain_verified,
                  e.is_template AS is_template, e.is_demo AS is_demo,
                  e.supply_tier AS supply_tier, e.authority_score AS authority_score,
                  e.host_fanout_score AS host_fanout_score`,
          { ids: chunk }
        )

        const chunkExistingById = new Map()
        for (const r of chunkRows) {
          if (r?.id && chunkSet.has(r.id)) {
            chunkExistingById.set(r.id, r)
          }
        }

        const textById = readServiceTextBatch(database, chunk)
        const chunkNotDirtyIds = []

        for (const id of chunk) {
          const ep = eligibleById.get(id)
          const existing = chunkExistingById.get(id)
          if (!existing) {
            endpointsToUpsert.push(ep)
            continue
          }

          const text = textById.get(id) || {}
          const score = finalScores.get(id)
          const hostInfo = ep.hostname ? hostFanoutMap.get(ep.hostname) : null
          const supplyTier = computeSupplyTier(ep, score?.is_template_cluster, Boolean(hostInfo?.quarantined))

          const scoreDirty =
            Math.abs((Number(existing.authority_score) || 0) - (score?.authority_score ?? 0)) > SCORE_EPSILON ||
            Math.abs((Number(existing.host_fanout_score) || 0) - (score?.host_fanout_score ?? 0)) > SCORE_EPSILON ||
            existing.supply_tier !== supplyTier

          const scalarDirty =
            (existing.name !== undefined && (existing.name ?? null) !== (toStr(text.name) || ep.id)) ||
            (existing.description !== undefined && (existing.description ?? null) !== toStr(text.description)) ||
            (existing.url !== undefined && (existing.url ?? '') !== (toStr(ep.url) || '')) ||
            (existing.protocol !== undefined && (existing.protocol ?? '') !== (toStr(ep.protocol) || '')) ||
            (existing.hostname !== undefined && (existing.hostname ?? null) !== toStr(ep.hostname)) ||
            (existing.category !== undefined && (existing.category ?? null) !== toStr(ep.category)) ||
            (existing.health_status !== undefined && (existing.health_status ?? 'unknown') !== (toStr(ep.health_status) || 'unknown')) ||
            (existing.price_usd !== undefined && doublesDiffer(existing.price_usd, text.price_usd)) ||
            (existing.price_sats !== undefined && toInt64(existing.price_sats) !== toInt64(text.price_sats)) ||
            (existing.featured !== undefined && Boolean(existing.featured) !== toBool(ep.featured)) ||
            (existing.domain_verified !== undefined && Boolean(existing.domain_verified) !== toBool(ep.domain_verified)) ||
            (existing.is_template !== undefined && Boolean(existing.is_template) !== toBool(ep.is_template)) ||
            (existing.is_demo !== undefined && Boolean(existing.is_demo) !== toBool(ep.is_demo))

          const capsDirty = capsDirtyEndpointIds.has(id)

          if (scoreDirty || scalarDirty || capsDirty) {
            endpointsToUpsert.push(ep)
          } else {
            chunkNotDirtyIds.push(id)
          }
        }

        if (edgeAttrsChanged && chunkNotDirtyIds.length > 0) {
          const opRows = await runSyncQuery(
            store,
            'MATCH (p:Provider)-[:OPERATES]->(e:Endpoint) WHERE e.id IN $ids RETURN e.id AS eid, p.name AS pname',
            { ids: chunkNotDirtyIds }
          )
          const accRows = await runSyncQuery(
            store,
            'MATCH (e:Endpoint)-[r:ACCEPTS]->(rail:Rail) WHERE e.id IN $ids RETURN e.id AS eid, rail.name AS rname, r.network AS net, r.asset AS asset, r.price_usd AS usd, r.price_sats AS sats',
            { ids: chunkNotDirtyIds }
          )

          const opById = new Map()
          for (const r of opRows) {
            if (!r?.eid || r.pname === null || r.pname === undefined) continue
            let list = opById.get(r.eid)
            if (!list) {
              list = []
              opById.set(r.eid, list)
            }
            list.push(toStr(r.pname))
          }

          const accById = new Map()
          for (const r of accRows) {
            if (!r?.eid || !r.rname) continue
            let list = accById.get(r.eid)
            if (!list) {
              list = []
              accById.set(r.eid, list)
            }
            list.push({
              rname: toStr(r.rname),
              net: toStr(r.net),
              asset: toStr(r.asset),
              usd: toDoubleStr(r.usd),
              sats: toInt64(r.sats),
            })
          }

          for (const id of chunkNotDirtyIds) {
            const ep = eligibleById.get(id)
            const text = textById.get(id) || {}
            const providerName = typeof ep.provider === 'string' ? ep.provider.trim() : ''
            const desiredOpSig = buildOperatesSig(providerName ? [providerName] : [])
            const liveOpSig = buildOperatesSig(opById.get(id))

            const rails = mapProtocolToRails(ep.protocol)
            const desiredAccEntries = rails.map((railName) => ({
              rname: railName,
              net: toStr(text.payment_network),
              asset: toStr(text.payment_asset),
              usd: toDoubleStr(text.price_usd),
              sats: toInt64(text.price_sats),
            }))
            const desiredAccSig = buildAcceptsSig(desiredAccEntries)
            const liveAccSig = buildAcceptsSig(accById.get(id))

            if (liveOpSig !== desiredOpSig || liveAccSig !== desiredAccSig) {
              endpointsToUpsert.push(ep)
            }
          }
        }

        if (i + BARRIER_BATCH_SIZE < existingEligibleIds.length) {
          await yieldEventLoop()
        }
      }
    }

    // 8. Delete ineligible Endpoints in bounded batches using IN $ids
    const deletedEndpointIdSet = endpointsToDelete.length > 0 ? new Set(endpointsToDelete) : null
    if (endpointsToDelete.length > 0) {
      await detachDeleteKeysInBatches(runWriteBarrier, 'Endpoint', 'id', endpointsToDelete)
      endpointsToDelete = null
    }

    // 9. Upsert dimension nodes (Rail, Provider, Capability, Host) in bounded UNWIND batches
    // On incremental runs with a verified baseline, write only new or changed dimensions.
    const prevDims = (!isFullReconcile && baseline?.dimensions) ? baseline.dimensions : null

    const railList = []
    for (const name of [...expectedRails].sort()) {
      if (!prevDims || !prevDims.rails.has(name)) {
        railList.push(name)
      }
    }
    if (railList.length > 0) {
      await runBatchedUnwind(
        runWriteBarrier,
        railList,
        BARRIER_BATCH_SIZE,
        'UNWIND $rows AS row MERGE (:Rail {name: row.name})',
        (name) => ({ name })
      )
    }

    const providerList = []
    let provFilterIdx = 0
    for (const [name, prov] of expectedProviders.entries()) {
      if (!prevDims || prevDims.providers.get(name) !== nextProviders.get(name)) {
        providerList.push(prov)
      }
      provFilterIdx += 1
      if (provFilterIdx % JS_YIELD_STRIDE === 0) {
        await yieldEventLoop()
        checkShutdownAbort()
      }
    }
    if (providerList.length > 0) {
      await runBatchedUnwind(
        runWriteBarrier,
        providerList,
        BARRIER_BATCH_SIZE,
        'UNWIND $rows AS row MERGE (p:Provider {name: row.name}) SET p.domain = row.domain, p.verified = row.verified',
        (prov) => ({ name: prov.name, domain: toStr(prov.domain), verified: toBool(prov.verified) })
      )
    }

    const capabilityList = []
    let capFilterIdx = 0
    for (const [slug, label] of capabilityLabels.entries()) {
      if (!prevDims || prevDims.capabilities.get(slug) !== label) {
        capabilityList.push({ slug, label })
      }
      capFilterIdx += 1
      if (capFilterIdx % JS_YIELD_STRIDE === 0) {
        await yieldEventLoop()
        checkShutdownAbort()
      }
    }
    if (capabilityList.length > 0) {
      await runBatchedUnwind(
        runWriteBarrier,
        capabilityList,
        BARRIER_BATCH_SIZE,
        'UNWIND $rows AS row MERGE (c:Capability {slug: row.slug}) SET c.label = row.label',
        (cap) => ({ slug: cap.slug, label: cap.label })
      )
    }

    const hostList = []
    let hostFilterIdx = 0
    for (const [hostname, host] of hostFanoutMap.entries()) {
      if (!prevDims || prevDims.hosts.get(hostname) !== nextHosts.get(hostname)) {
        hostList.push(host)
      }
      hostFilterIdx += 1
      if (hostFilterIdx % JS_YIELD_STRIDE === 0) {
        await yieldEventLoop()
        checkShutdownAbort()
      }
    }
    if (hostList.length > 0) {
      await runBatchedUnwind(
        runWriteBarrier,
        hostList,
        BARRIER_BATCH_SIZE,
        `UNWIND $rows AS row
         MERGE (h:Host {hostname: row.hostname})
         SET h.endpoint_count = row.endpoint_count,
             h.template_ratio = CAST(row.template_ratio AS DOUBLE),
             h.fanout_score = CAST(row.fanout_score AS DOUBLE),
             h.quarantined = row.quarantined`,
        (host) => ({
          hostname: host.hostname,
          endpoint_count: toInt64(host.endpoint_count) ?? 0,
          template_ratio: String(toDouble(host.template_ratio) ?? 0),
          fanout_score: String(toDouble(host.host_fanout_score) ?? 0),
          quarantined: toBool(host.quarantined),
        })
      )
    }

    // Seed nextEndpointEdges from verified baseline (minus deleted endpoints) on incremental runs
    const nextEndpointEdges = new Map()
    if (!isFullReconcile && baseline?.endpointEdges) {
      let edgeSeedIdx = 0
      for (const [eid, sig] of baseline.endpointEdges.entries()) {
        if (!deletedEndpointIdSet || !deletedEndpointIdSet.has(eid)) {
          nextEndpointEdges.set(eid, sig)
        }
        edgeSeedIdx += 1
        if (edgeSeedIdx % JS_YIELD_STRIDE === 0) {
          await yieldEventLoop()
          checkShutdownAbort()
        }
      }
    }

    // 10. Upsert Endpoints and reconcile their edges in bounded UNWIND batches, fetching text fields per batch
    const upsertedCount = endpointsToUpsert.length
    for (let i = 0; i < endpointsToUpsert.length; i += BARRIER_BATCH_SIZE) {
      checkShutdownAbort()
      const slice = endpointsToUpsert.slice(i, i + BARRIER_BATCH_SIZE)
      const textById = readServiceTextBatch(database, slice.map((ep) => ep.id))

      const endpointRows = []
      const slicePlans = []
      const uncachedExistingIds = []

      for (const ep of slice) {
        const text = textById.get(ep.id) || {}
        const score = finalScores.get(ep.id)
        const hostInfo = ep.hostname ? hostFanoutMap.get(ep.hostname) : null
        const supplyTier = computeSupplyTier(ep, score?.is_template_cluster, Boolean(hostInfo?.quarantined))

        endpointRows.push({
          id: ep.id,
          name: toStr(text.name) || ep.id,
          description: toStr(text.description),
          url: toStr(ep.url) || '',
          protocol: toStr(ep.protocol) || '',
          hostname: toStr(ep.hostname),
          category: toStr(ep.category),
          health_status: toStr(ep.health_status) || 'unknown',
          price_usd: toDoubleStr(text.price_usd),
          price_sats: toInt64(text.price_sats),
          featured: toBool(ep.featured),
          domain_verified: toBool(ep.domain_verified),
          is_template: toBool(ep.is_template),
          is_demo: toBool(ep.is_demo),
          supply_tier: supplyTier,
          authority_score: String(toDouble(score?.authority_score) ?? 0),
          host_fanout_score: String(toDouble(score?.host_fanout_score) ?? 0),
          updated_at: toStr(ep.updated_at),
        })

        const isNew = isFullReconcile || newlyAddedEndpointIds.has(ep.id)
        const providerName = typeof ep.provider === 'string' ? ep.provider.trim() : ''
        const epOperatesRows = providerName ? [{ pname: providerName, eid: ep.id }] : []

        const caps = capabilitiesByServiceId.get(ep.id) || []
        const epImplementsEntries = []
        const epImplementsRows = []
        for (const cap of caps) {
          const conf = toDoubleStr(cap.confidence ?? 1.0)
          const src = toStr(cap.source) || ''
          epImplementsEntries.push({ slug: cap.capability_slug, conf, src })
          epImplementsRows.push({
            eid: ep.id,
            slug: cap.capability_slug,
            conf: conf ?? '1',
            src,
          })
        }

        const rails = mapProtocolToRails(ep.protocol)
        const epAcceptsEntries = []
        const epAcceptsRows = []
        for (const railName of rails) {
          const net = toStr(text.payment_network)
          const asset = toStr(text.payment_asset)
          const usd = toDoubleStr(text.price_usd)
          const sats = toInt64(text.price_sats)
          epAcceptsEntries.push({ rname: railName, net, asset, usd, sats })
          epAcceptsRows.push({
            eid: ep.id,
            rname: railName,
            net,
            asset,
            usd,
            sats,
          })
        }

        const epHostedOnRows = ep.hostname ? [{ eid: ep.id, host: ep.hostname }] : []

        const desiredTuple = [
          buildOperatesSig(providerName ? [providerName] : []),
          buildImplementsSig(epImplementsEntries),
          buildAcceptsSig(epAcceptsEntries),
          buildHostedOnSig(ep.hostname ? [ep.hostname] : []),
        ]
        const desiredPacked = JSON.stringify(desiredTuple)

        if (!isNew && !baseline?.endpointEdges?.has(ep.id)) {
          uncachedExistingIds.push(ep.id)
        }

        slicePlans.push({
          id: ep.id,
          isNew,
          desiredTuple,
          desiredPacked,
          epOperatesRows,
          epImplementsRows,
          epAcceptsRows,
          epHostedOnRows,
        })
      }

      // Bounded cold-start / uncached live-edge lookup strictly BEFORE entering withWriteBarrier
      const liveEdgeTuples = uncachedExistingIds.length > 0
        ? await fetchLiveEndpointEdgeTuples(store, uncachedExistingIds)
        : null

      const operatesDeleteIds = []
      const implementsDeleteIds = []
      const acceptsDeleteIds = []
      const hostedOnDeleteIds = []
      const operatesRows = []
      const implementsRows = []
      const acceptsRows = []
      const hostedOnRows = []

      for (const plan of slicePlans) {
        let operatesDirty = false
        let implementsDirty = false
        let acceptsDirty = false
        let hostedOnDirty = false

        if (!plan.isNew) {
          if (baseline?.endpointEdges?.has(plan.id)) {
            const prevPacked = baseline.endpointEdges.get(plan.id)
            if (plan.desiredPacked !== prevPacked) {
              const prevTuple = JSON.parse(prevPacked)
              operatesDirty = prevTuple[0] !== plan.desiredTuple[0]
              implementsDirty = prevTuple[1] !== plan.desiredTuple[1]
              acceptsDirty = prevTuple[2] !== plan.desiredTuple[2]
              hostedOnDirty = prevTuple[3] !== plan.desiredTuple[3]
            }
          } else {
            const liveTuple = liveEdgeTuples.get(plan.id) || ['', '', '', '']
            operatesDirty = liveTuple[0] !== plan.desiredTuple[0]
            implementsDirty = liveTuple[1] !== plan.desiredTuple[1]
            acceptsDirty = liveTuple[2] !== plan.desiredTuple[2]
            hostedOnDirty = liveTuple[3] !== plan.desiredTuple[3]
          }

          if (operatesDirty) operatesDeleteIds.push(plan.id)
          if (implementsDirty) implementsDeleteIds.push(plan.id)
          if (acceptsDirty) acceptsDeleteIds.push(plan.id)
          if (hostedOnDirty) hostedOnDeleteIds.push(plan.id)
        }

        if (plan.isNew || operatesDirty) {
          for (const row of plan.epOperatesRows) operatesRows.push(row)
        }
        if (plan.isNew || implementsDirty) {
          for (const row of plan.epImplementsRows) implementsRows.push(row)
        }
        if (plan.isNew || acceptsDirty) {
          for (const row of plan.epAcceptsRows) acceptsRows.push(row)
        }
        if (plan.isNew || hostedOnDirty) {
          for (const row of plan.epHostedOnRows) hostedOnRows.push(row)
        }
      }

      await runWriteBarrier(async (tx) => {
        await tx.exec(
          `UNWIND $rows AS row
           MERGE (e:Endpoint {id: row.id})
           SET e.name = row.name,
               e.description = row.description,
               e.url = row.url,
               e.protocol = row.protocol,
               e.hostname = row.hostname,
               e.category = row.category,
               e.health_status = row.health_status,
               e.price_usd = CASE WHEN row.price_usd IS NULL THEN NULL ELSE CAST(row.price_usd AS DOUBLE) END,
               e.price_sats = row.price_sats,
               e.featured = row.featured,
               e.domain_verified = row.domain_verified,
               e.is_template = row.is_template,
               e.is_demo = row.is_demo,
               e.supply_tier = row.supply_tier,
               e.authority_score = CAST(row.authority_score AS DOUBLE),
               e.host_fanout_score = CAST(row.host_fanout_score AS DOUBLE),
               e.updated_at = row.updated_at`,
          { rows: endpointRows }
        )

        // Symmetric per-endpoint, per-edge-type DELETE before CREATE to stay 100% idempotent with zero duplicates
        if (operatesDeleteIds.length > 0) {
          await tx.exec('MATCH (:Provider)-[r:OPERATES]->(e:Endpoint) WHERE e.id IN $ids DELETE r', { ids: operatesDeleteIds })
        }
        if (implementsDeleteIds.length > 0) {
          await tx.exec('MATCH (e:Endpoint)-[r:IMPLEMENTS]->(:Capability) WHERE e.id IN $ids DELETE r', { ids: implementsDeleteIds })
        }
        if (acceptsDeleteIds.length > 0) {
          await tx.exec('MATCH (e:Endpoint)-[r:ACCEPTS]->(:Rail) WHERE e.id IN $ids DELETE r', { ids: acceptsDeleteIds })
        }
        if (hostedOnDeleteIds.length > 0) {
          await tx.exec('MATCH (e:Endpoint)-[r:HOSTED_ON]->(:Host) WHERE e.id IN $ids DELETE r', { ids: hostedOnDeleteIds })
        }

        if (operatesRows.length > 0) {
          await tx.exec(
            'UNWIND $rows AS row MATCH (p:Provider {name: row.pname}), (e:Endpoint {id: row.eid}) CREATE (p)-[:OPERATES]->(e)',
            { rows: operatesRows }
          )
        }
        if (implementsRows.length > 0) {
          await tx.exec(
            'UNWIND $rows AS row MATCH (e:Endpoint {id: row.eid}), (c:Capability {slug: row.slug}) CREATE (e)-[:IMPLEMENTS {confidence: CAST(row.conf AS DOUBLE), source: row.src}]->(c)',
            { rows: implementsRows }
          )
        }
        if (acceptsRows.length > 0) {
          await tx.exec(
            'UNWIND $rows AS row MATCH (e:Endpoint {id: row.eid}), (r:Rail {name: row.rname}) CREATE (e)-[:ACCEPTS {network: row.net, asset: row.asset, price_usd: CASE WHEN row.usd IS NULL THEN NULL ELSE CAST(row.usd AS DOUBLE) END, price_sats: row.sats}]->(r)',
            { rows: acceptsRows }
          )
        }
        if (hostedOnRows.length > 0) {
          await tx.exec(
            'UNWIND $rows AS row MATCH (e:Endpoint {id: row.eid}), (h:Host {hostname: row.host}) CREATE (e)-[:HOSTED_ON]->(h)',
            { rows: hostedOnRows }
          )
        }
      })

      for (const plan of slicePlans) {
        nextEndpointEdges.set(plan.id, plan.desiredPacked)
      }

      if (i + BARRIER_BATCH_SIZE < endpointsToUpsert.length) {
        await yieldEventLoop()
      }
    }
    endpointsToUpsert = null
    capabilitiesByServiceId = null

    // 11. Upsert Outcomes and PROVEN_BY edges in bounded UNWIND batches
    if (outcomesToProject.length > 0) {
      for (let i = 0; i < outcomesToProject.length; i += BARRIER_BATCH_SIZE) {
        checkShutdownAbort()
        const slice = outcomesToProject.slice(i, i + BARRIER_BATCH_SIZE)
        const outcomeRows = []
        const provenRows = []
        const linkedOutcomeIds = []

        for (const row of slice) {
          const oid = toInt64(row.id)
          outcomeRows.push({
            id: oid,
            service_id: toStr(row.service_id),
            rail: toStr(row.rail),
            network: toStr(row.network),
            route: toStr(row.route),
            delivered: toBool(row.delivered),
            latency_ms: toInt64(row.latency_ms),
            settled_sats: toInt64(row.settled_sats),
            charged_usd: toDoubleStr(row.charged_usd),
            loss_sats: toInt64(row.loss_sats) ?? 0,
            failure_reason: toStr(row.failure_reason),
            resolved_at: toStr(row.resolved_at),
          })
          if (row.service_id && eligibleById.has(row.service_id)) {
            provenRows.push({ eid: row.service_id, oid })
            if (!isFullReconcile) linkedOutcomeIds.push(oid)
          }
        }

        await runWriteBarrier(async (tx) => {
          await tx.exec(
            `UNWIND $rows AS row
             MERGE (o:Outcome {id: row.id})
             SET o.service_id = row.service_id,
                 o.rail = row.rail,
                 o.network = row.network,
                 o.route = row.route,
                 o.delivered = row.delivered,
                 o.latency_ms = row.latency_ms,
                 o.settled_sats = row.settled_sats,
                 o.charged_usd = CASE WHEN row.charged_usd IS NULL THEN NULL ELSE CAST(row.charged_usd AS DOUBLE) END,
                 o.loss_sats = row.loss_sats,
                 o.failure_reason = row.failure_reason,
                 o.resolved_at = row.resolved_at`,
            { rows: outcomeRows }
          )
          if (linkedOutcomeIds.length > 0) {
            await tx.exec('MATCH (:Endpoint)-[r:PROVEN_BY]->(o:Outcome) WHERE o.id IN $ids DELETE r', { ids: linkedOutcomeIds })
          }
          if (provenRows.length > 0) {
            await tx.exec(
              'UNWIND $rows AS row MATCH (e:Endpoint {id: row.eid}), (o:Outcome {id: row.oid}) CREATE (e)-[:PROVEN_BY]->(o)',
              { rows: provenRows }
            )
          }
        })

        if (i + BARRIER_BATCH_SIZE < outcomesToProject.length) {
          await yieldEventLoop()
        }
      }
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
        await runBatchedUnwind(
          runWriteBarrier,
          newLinks,
          BARRIER_BATCH_SIZE,
          'UNWIND $rows AS row MATCH (e:Endpoint {id: row.eid}), (o:Outcome {id: row.oid}) CREATE (e)-[:PROVEN_BY]->(o)'
        )
      }
    }
    outcomesToProject = null
    outcomesByServiceId = null

    // 12. Reconcile FALLBACK_FOR edges in bounded UNWIND batches & primary-ID chunks (never materializes all ~500k edges at once)
    const fallbackCreateCypher =
      'UNWIND $rows AS row MATCH (fb:Endpoint {id: row.fbId}), (e:Endpoint {id: row.primaryId}) CREATE (fb)-[:FALLBACK_FOR {capability: row.cap, priority: row.prio, source: row.src}]->(e)'
    const mapFallbackEdge = (edge) => ({
      fbId: edge.to_service_id,
      primaryId: edge.from_service_id,
      cap: edge.capability_slug,
      prio: toInt64(edge.priority) ?? 100,
      src: edge.source,
    })

    // Compute per-primary canonical fallback digests on both full and incremental runs so the next incremental tick has a verified baseline
    const nextFallbackDigests = await computeFallbackDigests(eligibleById, desiredFallbacks)
    let fallbacksChecked = 0

    if (isFullReconcile) {
      fallbacksChecked = eligibleEndpoints.length
      if (desiredFallbacks.length > 0) {
        await runBatchedUnwind(runWriteBarrier, desiredFallbacks, FALLBACK_BATCH_SIZE, fallbackCreateCypher, mapFallbackEdge)
      }
      desiredFallbacks = null
    } else {
      let primariesToReconcile
      if (baseline?.fallbackDigests) {
        primariesToReconcile = []
        let fbScanIdx = 0
        for (const pid of eligibleById.keys()) {
          if (nextFallbackDigests.get(pid) !== baseline.fallbackDigests.get(pid)) {
            primariesToReconcile.push(pid)
          }
          fbScanIdx += 1
          if (fbScanIdx % JS_YIELD_STRIDE === 0) {
            await yieldEventLoop()
            checkShutdownAbort()
          }
        }
      } else {
        primariesToReconcile = [...eligibleById.keys()]
      }
      fallbacksChecked = primariesToReconcile.length

      if (primariesToReconcile.length === 0) {
        desiredFallbacks = null
      } else {
        const primariesToReconcileSet = new Set(primariesToReconcile)
        const desiredByPrimary = new Map()
        for (let i = 0; i < desiredFallbacks.length; i++) {
          const edge = desiredFallbacks[i]
          if (primariesToReconcileSet.has(edge.from_service_id)) {
            let map = desiredByPrimary.get(edge.from_service_id)
            if (!map) {
              map = new Map()
              desiredByPrimary.set(edge.from_service_id, map)
            }
            map.set(`${edge.to_service_id}\0${edge.capability_slug}`, edge)
          }
          if ((i + 1) % JS_YIELD_STRIDE === 0) {
            await yieldEventLoop()
            checkShutdownAbort()
          }
        }
        desiredFallbacks = null

        for (let i = 0; i < primariesToReconcile.length; i += FALLBACK_RECONCILE_PRIMARY_CHUNK) {
          checkShutdownAbort()
          const chunkIds = primariesToReconcile.slice(i, i + FALLBACK_RECONCILE_PRIMARY_CHUNK)
          const existingChunkRows = await store.query(
            'MATCH (fb:Endpoint)-[r:FALLBACK_FOR]->(e:Endpoint) WHERE e.id IN $primaryIds RETURN fb.id AS to_id, e.id AS from_id, r.capability AS cap, r.priority AS prio, r.source AS src',
            { primaryIds: chunkIds }
          )

          const existingByPrimary = new Map()
          for (const r of existingChunkRows) {
            let map = existingByPrimary.get(r.from_id)
            if (!map) {
              map = new Map()
              existingByPrimary.set(r.from_id, map)
            }
            map.set(`${r.to_id}\0${r.cap}`, r)
          }

          const fbToDelete = []
          const fbToCreate = []

          for (const pid of chunkIds) {
            const existingMap = existingByPrimary.get(pid)
            const desiredMap = desiredByPrimary.get(pid)

            if (existingMap) {
              for (const [subKey, r] of existingMap.entries()) {
                const desired = desiredMap?.get(subKey)
                if (!desired || Number(r.prio) !== desired.priority || r.src !== desired.source) {
                  fbToDelete.push({ fromId: r.from_id, toId: r.to_id, cap: r.cap })
                }
              }
            }

            if (desiredMap) {
              for (const [subKey, desired] of desiredMap.entries()) {
                const existing = existingMap?.get(subKey)
                if (!existing || Number(existing.prio) !== desired.priority || existing.src !== desired.source) {
                  fbToCreate.push(desired)
                }
              }
            }
          }

          if (fbToDelete.length > 0) {
            await runBatchedUnwind(
              runWriteBarrier,
              fbToDelete,
              FALLBACK_BATCH_SIZE,
              'UNWIND $rows AS row MATCH (fb:Endpoint {id: row.toId})-[r:FALLBACK_FOR]->(e:Endpoint {id: row.fromId}) WHERE r.capability = row.cap DELETE r'
            )
          }
          if (fbToCreate.length > 0) {
            await runBatchedUnwind(runWriteBarrier, fbToCreate, FALLBACK_BATCH_SIZE, fallbackCreateCypher, mapFallbackEdge)
          }

          if (i + FALLBACK_RECONCILE_PRIMARY_CHUNK < primariesToReconcile.length) {
            await yieldEventLoop()
          }
        }
        desiredByPrimary.clear()
      }
    }

    // 13. Prune orphaned Provider, Capability, Host, Rail nodes on incremental runs using batched IN $ids deletes
    if (!isFullReconcile) {
      const pruneTargets = [
        { label: 'Provider', pk: 'name', expected: expectedProviders, baselineKeys: prevDims ? prevDims.providers.keys() : null },
        { label: 'Capability', pk: 'slug', expected: capabilityLabels, baselineKeys: prevDims ? prevDims.capabilities.keys() : null },
        { label: 'Host', pk: 'hostname', expected: hostFanoutMap, baselineKeys: prevDims ? prevDims.hosts.keys() : null },
        { label: 'Rail', pk: 'name', expected: expectedRails, baselineKeys: prevDims ? prevDims.rails : null },
      ]
      for (const { label, pk, expected, baselineKeys } of pruneTargets) {
        checkShutdownAbort()
        const needsPrune = !baselineKeys || await hasMissingBaselineKey(baselineKeys, expected)
        if (!needsPrune) continue
        const rows = await runSyncQuery(store, `MATCH (n:${label}) RETURN n.${pk} AS k`)
        const stale = rows.map((r) => r.k).filter((k) => k !== null && k !== undefined && !expected.has(k))
        if (stale.length > 0) {
          await detachDeleteKeysInBatches(runWriteBarrier, label, pk, stale)
        }
      }
    }

    // 13b. Fold all deferred LadybugDB write batches in a single CHECKPOINT strictly before
    //      Step 14 SQLite score writes and Step 15 sync_state watermark persistence.
    checkShutdownAbort()
    if (wroteToGraph && typeof store.foldLog === 'function') {
      await store.foldLog()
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
    let scoreScanIdx = 0
    for (const [serviceId, score] of finalScores.entries()) {
      const prev = existingScores.get(serviceId)
      const clusterInt = score.is_template_cluster ? 1 : 0
      if (
        !prev ||
        Math.abs((Number(prev.authority_score) || 0) - score.authority_score) > SCORE_EPSILON ||
        Math.abs((Number(prev.host_fanout_score) || 0) - score.host_fanout_score) > SCORE_EPSILON ||
        Number(prev.is_template_cluster) !== clusterInt
      ) {
        scoresToUpsert.push({
          service_id: serviceId,
          authority_score: score.authority_score,
          host_fanout_score: score.host_fanout_score,
          is_template_cluster: clusterInt,
        })
      }
      scoreScanIdx += 1
      if (scoreScanIdx % JS_YIELD_STRIDE === 0) {
        await yieldEventLoop()
        checkShutdownAbort()
      }
    }

    const scoresToDelete = []
    let scoreDelIdx = 0
    for (const serviceId of existingScores.keys()) {
      if (!eligibleById.has(serviceId)) {
        scoresToDelete.push(serviceId)
      }
      scoreDelIdx += 1
      if (scoreDelIdx % JS_YIELD_STRIDE === 0) {
        await yieldEventLoop()
        checkShutdownAbort()
      }
    }
    existingScores.clear()

    const scoreWriteBatch = Math.min(chunkSize, SQLITE_SCORE_WRITE_BATCH)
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
      for (let i = 0; i < scoresToUpsert.length; i += scoreWriteBatch) {
        checkShutdownAbort()
        upsertBatchTxn(scoresToUpsert.slice(i, i + scoreWriteBatch))
        await yieldEventLoop()
      }
    }

    if (scoresToDelete.length > 0) {
      const deleteScoreStmt = database.prepare('DELETE FROM graph_endpoint_scores WHERE service_id = ?')
      const deleteBatchTxn = database.transaction((batch) => {
        for (const id of batch) deleteScoreStmt.run(id)
      })
      for (let i = 0; i < scoresToDelete.length; i += scoreWriteBatch) {
        checkShutdownAbort()
        deleteBatchTxn(scoresToDelete.slice(i, i + scoreWriteBatch))
        await yieldEventLoop()
      }
    }

    // 15. Persist sync_state watermarks ONLY AFTER all LadybugDB writes, CHECKPOINT barriers, and SQLite score writes succeed
    checkShutdownAbort()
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
      upsertWatermark.run(WATERMARK_SOURCE_FINGERPRINT, sourceFingerprint)
      upsertWatermark.run(WATERMARK_CAPABILITIES_FINGERPRINT, capabilitiesFingerprint)
      upsertWatermark.run(WATERMARK_EDGE_ATTRS_FINGERPRINT, edgeAttrsFingerprint)
      if (isFullReconcile) {
        upsertWatermark.run(WATERMARK_FULL_SYNC_AT, nowIso)
      }
    })()

    storeBaselines.set(store, {
      sourceFingerprint,
      serviceDigests: nextServiceDigests,
      dimensions: {
        rails: nextRails,
        providers: nextProviders,
        capabilities: nextCapabilities,
        hosts: nextHosts,
      },
      endpointEdges: nextEndpointEdges,
      fallbackDigests: nextFallbackDigests,
    })

    const counts = await queryGraphCounts(store)
    return {
      ...counts,
      noop: false,
      full: isFullReconcile,
      upserted: upsertedCount,
      fallbacks_checked: fallbacksChecked,
      scores_written: scoresToUpsert.length,
      scores_pruned: scoresToDelete.length,
    }
  } finally {
    if (isFullReconcile) {
      fullReconciling = false
    }
  }
}

// ─── Public sync entrypoint ──────────────────────────────────────────────────

async function isFullReconcilePending({
  database,
  store,
  forceFull,
  fullReconcileIntervalMs = FULL_RECONCILE_INTERVAL_MS,
}) {
  if (forceFull) return true
  const lastFullSyncAt = readSyncState(database, WATERMARK_FULL_SYNC_AT)
  const parsedFullSyncMs = lastFullSyncAt ? Date.parse(lastFullSyncAt) : NaN
  if (Number.isNaN(parsedFullSyncMs) || Date.now() - parsedFullSyncMs >= fullReconcileIntervalMs) {
    return true
  }
  const existingCountRows = await store.query('MATCH (e:Endpoint) RETURN count(e) AS cnt')
  return Number(existingCountRows[0]?.cnt ?? 0) === 0
}

export async function syncGraphOnce({
  database = db,
  graphStore,
  forceFull = false,
  env = process.env,
  createStoreFn = createGraphStore,
  rebuildStoreFn = rebuildGraphStore,
} = {}) {
  const config = readGraphSyncConfig(env)
  if (!config.enabled) {
    return { ok: true, skipped: true, reason: 'disabled' }
  }
  if (!graphStore && !LADYBUG_AVAILABLE) {
    return { ok: true, skipped: true, reason: 'unavailable' }
  }
  if (shutdownRequested) {
    return { ok: false, aborted: true, error: 'Shutdown requested' }
  }

  return runExclusive(
    GRAPH_SYNC_JOB_NAME,
    async () => {
      const started = Date.now()
      telemetry.syncing = true
      try {
        checkShutdownAbort()
        let store = graphStore
        let managedPath = null
        let rebuiltThisTick = false
        let newlyCreatedStore = false

        if (!store) {
          try {
            const opened = await ensureManagedStore(env, createStoreFn)
            store = opened.store
            managedPath = opened.dbPath
            newlyCreatedStore = Boolean(opened.created)
          } catch (openErr) {
            const targetPath = resolveGraphDbPath(undefined, env)
            if (isLockContentionError(openErr)) {
              console.warn(`[graph-sync] Graph store locked by another process (${sanitizeGraphError(openErr)}); will retry next tick`)
              throw openErr
            }
            if (targetPath !== ':memory:' && isRecoverableCorruptionError(openErr)) {
              console.warn(`[graph-sync] Managed store open failed (${sanitizeGraphError(openErr)}); rebuilding from SQLite...`)
              checkShutdownAbort()
              rebuilding = true
              telemetry.ready = false
              try {
                await closeManagedGraphStore()
                checkShutdownAbort()
                rebuiltThisTick = true
                store = await rebuildStoreFn(targetPath, {
                  bufferPoolMb: env?.GRAPH_BUFFER_POOL_MB,
                  env,
                })
                managedStore = store
                managedStorePath = store ? targetPath : null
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
          let didCompact = false
          if (
            !graphStore &&
            !rebuiltThisTick &&
            !newlyCreatedStore &&
            managedPath &&
            managedPath !== ':memory:' &&
            config.compactMinBytes > 0
          ) {
            const beforeBytes = getGraphStoreSizeBytes(managedPath)
            if (beforeBytes >= config.compactMinBytes) {
              const willRunFullReconcile = await isFullReconcilePending({
                database,
                store,
                forceFull,
                fullReconcileIntervalMs: config.fullReconcileIntervalMs,
              })
              if (shouldCompactGraphStore(managedPath, env, { isManaged: true, willRunFullReconcile, sizeBytes: beforeBytes })) {
                didCompact = true
                checkShutdownAbort()
                rebuilding = true
                telemetry.ready = false
                try {
                  const compactStarted = Date.now()
                  await closeManagedGraphStore()
                  checkShutdownAbort()
                  rebuiltThisTick = true
                  const rebuilt = await rebuildStoreFn(managedPath, {
                    bufferPoolMb: env?.GRAPH_BUFFER_POOL_MB,
                    env,
                  })
                  if (!rebuilt) {
                    return { ok: true, skipped: true, reason: 'unavailable' }
                  }
                  managedStore = rebuilt
                  managedStorePath = managedPath
                  store = rebuilt
                  result = await executeProjection({
                    database,
                    store: rebuilt,
                    forceFull: true,
                    chunkSize: config.chunkSize,
                    fullReconcileIntervalMs: config.fullReconcileIntervalMs,
                  })
                  const afterBytes = getGraphStoreSizeBytes(managedPath)
                  const compactDurationMs = Date.now() - compactStarted
                  console.log(
                    `[graph-sync] Compacted graph store ${managedPath}: ${beforeBytes} -> ${afterBytes} bytes in ${compactDurationMs}ms`
                  )
                } finally {
                  rebuilding = false
                }
              }
            }
          }

          if (!didCompact) {
            result = await executeProjection({
              database,
              store,
              forceFull,
              chunkSize: config.chunkSize,
              fullReconcileIntervalMs: config.fullReconcileIntervalMs,
            })
          }
        } catch (projErr) {
          if (
            !graphStore &&
            !rebuiltThisTick &&
            managedPath &&
            managedPath !== ':memory:' &&
            isRecoverableCorruptionError(projErr)
          ) {
            console.warn(`[graph-sync] Corruption/IO error during sync (${sanitizeGraphError(projErr)}); rebuilding managed store...`)
            checkShutdownAbort()
            rebuilding = true
            telemetry.ready = false
            try {
              await closeManagedGraphStore()
              checkShutdownAbort()
              rebuiltThisTick = true
              const rebuilt = await rebuildStoreFn(managedPath, {
                bufferPoolMb: env?.GRAPH_BUFFER_POOL_MB,
                env,
              })
              if (!rebuilt) throw projErr
              managedStore = rebuilt
              managedStorePath = managedPath
              result = await executeProjection({
                database,
                store: rebuilt,
                forceFull: true,
                chunkSize: config.chunkSize,
                fullReconcileIntervalMs: config.fullReconcileIntervalMs,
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
        clearDiscoveryCache()

        console.log(
          `[graph-sync] Done duration_ms=${durationMs} noop=${Boolean(result.noop)} full=${Boolean(result.full)} upserted=${result.upserted ?? 0} fallbacks_checked=${result.fallbacks_checked ?? 0}`
        )

        return {
          ok: true,
          duration_ms: durationMs,
          ...result,
        }
      } catch (err) {
        if (err?.code === 'GRAPH_SYNC_ABORTED') {
          telemetry.last_sync_duration_ms = Date.now() - started
          return { ok: false, aborted: true, error: 'Shutdown requested' }
        }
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

let graphNextTimer = null
let graphGeneration = 0

export function stopGraphSyncScheduler() {
  graphGeneration += 1
  if (graphNextTimer) {
    clearTimeout(graphNextTimer)
    graphNextTimer = null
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

  const scheduleNext = (waitMs) => {
    if (myGen !== graphGeneration || shutdownRequested) return
    graphNextTimer = setTimeout(() => {
      graphNextTimer = null
      if (myGen !== graphGeneration || shutdownRequested) return
      Promise.resolve()
        .then(() => tickFn({ env, database, graphStore }))
        .catch((err) => console.error(`[graph-sync] Scheduled tick failed: ${sanitizeGraphError(err)}`))
        .finally(() => {
          if (myGen !== graphGeneration || shutdownRequested) return
          scheduleNext(config.intervalMs)
        })
    }, waitMs)
    graphNextTimer.unref?.()
  }

  scheduleNext(delay)

  return {
    started: true,
    chunkSize: config.chunkSize,
    initialDelayMs: delay,
    intervalMs: config.intervalMs,
  }
}
