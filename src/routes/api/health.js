import { Router } from 'express'
import db, { getVecIndexStats, SQLITE_VEC_AVAILABLE } from '../../db.js'
import { extractHostname } from '../../services/url-normalize.js'
import { getSnapshots } from '../../services/daily-snapshot.js'
import { getQueueDepth, getCircuitState, getQueryEmbeddingCacheStats } from '../../services/embeddings.js'
import { LISTED, getExcludedHosts } from '../../services/visibility.js'
import { bazaarPassMeta } from '../../aggregators/bazaar-presence.js'
import { createStatsCache, runStepsSync, ttlFromEnv } from '../../services/stats-cache.js'
import { getPublicBackupStatus } from '../../services/backup.js'
import { getPublicGraphStatus } from '../../graph/sync.js'
import { getVecCircuitState, getVecKnnCacheStats } from '../../queries/vec-cache.js'
import { getVecWorkerStatus } from '../../services/vec-worker.js'

const router = Router()

/**
 * The DB half of /api/v1/health is ~15 full scans of the services table (365k rows on
 * 2026-12-01) plus a COUNT(*) over the vec index (5.1s alone); a cache miss took 13.6s of
 * synchronous better-sqlite3 work, blocking all other HTTP on the single Node thread. The
 * counts move slowly, so a background timer computes them (src/services/stats-cache.js) and
 * requests only ever read the cached copy; the embedding/circuit fields below stay live.
 * HEALTH_CACHE_TTL_MS sets the refresh interval (default 5 min). 0 disables the cache and
 * computes per request (the test suite does, so counts reflect inserts).
 * stats_computed_at says when the counts were taken (null until the first refresh lands).
 */
const HEALTH_CACHE_TTL_MS = ttlFromEnv(process.env.HEALTH_CACHE_TTL_MS, 5 * 60_000)

export const healthStatsCache = createStatsCache({
  name: 'health',
  compute: (database = db) => computeHealthStats(database),
  ttlMs: HEALTH_CACHE_TTL_MS,
  initialDelayMs: 10_000,
})

/** Same fields as computeHealthStats, all unknown: served until the first refresh lands. */
function pendingHealthStats() {
  return {
    total_endpoints: null,
    distinct_services: null,
    distinct_providers_raw: null,
    distinct_providers: null,
    excluded_templates: null,
    excluded_demos: null,
    excluded_quarantined: null,
    excluded_retired: null,
    bazaar: { upstream_total: null, upstream_missing: null, last_complete_pass: null, last_complete_pass_at: null },
    by_protocol: {},
    by_health: {},
    by_source: {},
    last_bazaar_sync: null,
    last_satring_sync: null,
    last_l402apps_sync: null,
    last_mpp_sync: null,
    last_health_check_run: null,
    vec_available: SQLITE_VEC_AVAILABLE,
    vec_embeddings: null,
    vec_indexed: null,
    stats_computed_at: null,
  }
}

/** The DB stats for /api/v1/health. Never computes in the request path unless ttlMs = 0. */
export function getHealthStats(database = db, { ttlMs = HEALTH_CACHE_TTL_MS } = {}) {
  if (ttlMs === 0) {
    return { ...runStepsSync(computeHealthStats(database)), stats_computed_at: new Date().toISOString() }
  }
  const entry = healthStatsCache.peek()
  if (!entry) return pendingHealthStats()
  return { ...entry.value, stats_computed_at: new Date(entry.computedAt).toISOString() }
}

export function resetHealthStatsCache() {
  healthStatsCache.reset()
}

// Rowids per statement in the chunked hostname scan: bounds each statement's run time.
const SCAN_CHUNK_ROWS = 20_000

/**
 * A generator: computes all service-table aggregates in a single chunked rowid scan,
 * yielding between chunks and secondary lookups so background refreshes give HTTP a turn.
 * Drive it with runStepsSync / runStepsAsync (src/services/stats-cache.js).
 */
export function* computeHealthStats(database, { chunkRows = SCAN_CHUNK_ROWS } = {}) {
  const excludedHosts = getExcludedHosts(database)
  let total = 0
  const byProtocol = {}
  const byHealth = {}
  const bySource = {}
  let excludedTemplates = 0
  let excludedDemos = 0
  let excludedQuarantined = 0
  let retired = 0
  let upstreamMissing = 0
  let lastBazaarSync = null
  let lastSatringSync = null
  let lastL402AppsSync = null
  let lastMppSync = null

  // Distinct services (by hostname) and providers — computed in JS since SQLite
  // lacks a reliable URL hostname extractor. Hostname = provider key.
  // Scanned once in bounded rowid ranges rather than ~14 separate whole-table scans.
  const hostnameSets = { total: new Set(), L402: new Set(), x402: new Set(), MPP: new Set() }
  const rawProviders = { total: new Set(), L402: new Set(), x402: new Set(), MPP: new Set() }
  const filteredProviders = { total: new Set(), L402: new Set(), x402: new Set(), MPP: new Set() }

  const bounds = database.prepare('SELECT MIN(rowid) AS lo, MAX(rowid) AS hi FROM services').get()
  const chunk = database.prepare(`
    SELECT url, protocol, source, status, health_status, is_template, is_demo,
           provider_deleted, hostname, updated_at, upstream_missing_since
    FROM services NOT INDEXED
    WHERE rowid > ? AND rowid <= ?
  `)
  for (let from = (bounds?.lo ?? 1) - 1; bounds?.hi != null && from < bounds.hi; from += chunkRows) {
    for (const svc of chunk.all(from, from + chunkRows)) {
      const isActive = (svc.status === 'active' || svc.status === null) &&
        (svc.provider_deleted === 0 || svc.provider_deleted === null)
      const isQuarantined = svc.hostname !== null && excludedHosts.has(svc.hostname)

      if (svc.is_template === 1) excludedTemplates++
      if (svc.is_demo === 1) excludedDemos++
      if (isActive && isQuarantined) excludedQuarantined++
      if (svc.status === 'retired') retired++
      if (svc.source === 'bazaar' && isActive && svc.upstream_missing_since !== null) upstreamMissing++

      if (svc.updated_at) {
        if (svc.source === 'bazaar' && (lastBazaarSync === null || svc.updated_at > lastBazaarSync)) {
          lastBazaarSync = svc.updated_at
        }
        if (svc.source === 'satring' && (lastSatringSync === null || svc.updated_at > lastSatringSync)) {
          lastSatringSync = svc.updated_at
        }
        if (typeof svc.source === 'string' && svc.source.toLowerCase().includes('l402apps') &&
            (lastL402AppsSync === null || svc.updated_at > lastL402AppsSync)) {
          lastL402AppsSync = svc.updated_at
        }
        if (svc.source === 'mpp' && (lastMppSync === null || svc.updated_at > lastMppSync)) {
          lastMppSync = svc.updated_at
        }
      }

      if (!isActive || isQuarantined) continue

      total++
      byProtocol[svc.protocol] = (byProtocol[svc.protocol] || 0) + 1
      byHealth[svc.health_status] = (byHealth[svc.health_status] || 0) + 1
      bySource[svc.source] = (bySource[svc.source] || 0) + 1

      const host = extractHostname(svc.url)
      hostnameSets.total.add(host)
      hostnameSets[svc.protocol]?.add(host)

      rawProviders.total.add(host)
      rawProviders[svc.protocol]?.add(host)

      if (!svc.is_template && !svc.is_demo) {
        filteredProviders.total.add(host)
        filteredProviders[svc.protocol]?.add(host)
      }
    }
    yield
  }

  const passMeta = bazaarPassMeta(database)
  yield

  const lastHealthCheck = database.prepare(
    'SELECT MAX(checked_at) as t FROM health_checks'
  ).get()?.t || null
  yield

  const vecStats = getVecIndexStats(database)

  return {
    total_endpoints: total,
    distinct_services: hostnameSets.total.size,
    distinct_providers_raw: rawProviders.total.size,
    distinct_providers: filteredProviders.total.size,
    excluded_templates: excludedTemplates,
    excluded_demos: excludedDemos,
    excluded_quarantined: excludedQuarantined,
    excluded_retired: retired,
    bazaar: {
      upstream_total: passMeta.upstream_total,
      upstream_missing: upstreamMissing,
      last_complete_pass: passMeta.last_complete_pass,
      last_complete_pass_at: passMeta.last_complete_pass_at,
    },
    by_protocol: Object.fromEntries(
      Object.entries(byProtocol).map(([proto, endpoints]) => [proto, {
        endpoints,
        services: hostnameSets[proto]?.size || 0,
        providers_raw: rawProviders[proto]?.size || 0,
        providers: filteredProviders[proto]?.size || 0,
      }])
    ),
    by_health: byHealth,
    by_source: bySource,
    last_bazaar_sync: lastBazaarSync,
    last_satring_sync: lastSatringSync,
    last_l402apps_sync: lastL402AppsSync,
    last_mpp_sync: lastMppSync,
    last_health_check_run: lastHealthCheck,
    // Index coverage, so a backfill can be confirmed from outside the container.
    // vec_indexed well below vec_embeddings means semantic search is running blind.
    vec_available: vecStats.available,
    vec_embeddings: vecStats.embeddings,
    vec_indexed: vecStats.indexed,
  }
}

router.get('/health', (req, res) => {
  res.set('Cache-Control', 'no-store')
  try {
    res.json({
      status: 'ok',
      ...getHealthStats(),
      embedding_queue_depth: getQueueDepth(),
      ...(() => {
        const cs = getCircuitState()
        return {
          embedding_circuit: cs.circuit,
          embedding_circuit_failures: cs.failures,
          embedding_circuit_opened_at: cs.openedAt ? new Date(cs.openedAt).toISOString() : null,
          embedding_half_open_trial: cs.halfOpenTrialInFlight,
        }
      })(),
      ...(() => {
        const qc = getQueryEmbeddingCacheStats()
        return { query_embedding_cache: { size: qc.size, hits: qc.hits, misses: qc.misses } }
      })(),
      vec_circuit: getVecCircuitState(),
      vec_knn_cache: getVecKnnCacheStats(),
      vec_worker: getVecWorkerStatus(),
      backup: getPublicBackupStatus(),
      graph: getPublicGraphStatus(),
    })
  } catch (err) {
    console.error('GET /api/v1/health error:', err)
    res.status(500).json({ error: 'Internal Server Error' })
  }
})

// GET /api/v1/stats/snapshots
router.get('/stats/snapshots', (req, res) => {
  try {
    const days = Math.min(Math.max(1, parseInt(req.query.days) || 30), 365)
    const snapshots = getSnapshots(db, days)
    res.json({ snapshots, count: snapshots.length })
  } catch (err) {
    console.error('GET /api/v1/stats/snapshots error:', err)
    res.status(500).json({ error: 'Internal Server Error' })
  }
})

// GET /api/v1/categories
//
// The homepage fetches this on every view, and it is a full scan of the listed rows, so it is
// background-refreshed on the homepage interval (HOMEPAGE_STATS_TTL_MS; 0 = per request).
export function computeCategoryTree(database = db) {
  const rows = database.prepare(
    `SELECT category, protocol, COUNT(*) as count
     FROM services
     WHERE ${LISTED}
       AND category IS NOT NULL
       AND is_template = 0 AND is_demo = 0
     GROUP BY category, protocol
     ORDER BY count DESC`
  ).all()

  // Build tree: { "crypto": { L402: 5, x402: 200, MPP: 10, total: 215, subcategories: { "defi": {...} } } }
  const tree = {}
  for (const row of rows) {
    const parts = row.category.split('/')
    const top = parts[0]
    const sub = parts.length > 1 ? parts.slice(1).join('/') : null

    if (!tree[top]) tree[top] = { L402: 0, x402: 0, MPP: 0, total: 0, subcategories: {} }
    tree[top][row.protocol] = (tree[top][row.protocol] || 0) + row.count
    tree[top].total += row.count

    if (sub) {
      if (!tree[top].subcategories[sub]) tree[top].subcategories[sub] = { L402: 0, x402: 0, MPP: 0, total: 0 }
      tree[top].subcategories[sub][row.protocol] = (tree[top].subcategories[sub][row.protocol] || 0) + row.count
      tree[top].subcategories[sub].total += row.count
    }
  }
  return tree
}

/**
 * Flatten the nested category tree from computeCategoryTree() into
 * [{ category, count }, ...] containing both top and top/sub entries,
 * sorted by count DESC, category ASC.
 */
export function flattenCategoryTree(tree) {
  if (!tree || typeof tree !== 'object') return []
  const items = []
  for (const [top, node] of Object.entries(tree)) {
    if (!node || typeof node !== 'object') continue
    items.push({ category: top, count: Number(node.total) || 0 })
    if (node.subcategories && typeof node.subcategories === 'object') {
      for (const [sub, subNode] of Object.entries(node.subcategories)) {
        if (!subNode || typeof subNode !== 'object') continue
        items.push({ category: `${top}/${sub}`, count: Number(subNode.total) || 0 })
      }
    }
  }
  items.sort((a, b) => (b.count - a.count) || (a.category < b.category ? -1 : a.category > b.category ? 1 : 0))
  return items
}

export const categoriesCache = createStatsCache({
  name: 'categories',
  compute: (database = db) => computeCategoryTree(database),
  ttlMs: ttlFromEnv(process.env.HOMEPAGE_STATS_TTL_MS, 10 * 60_000),
})

router.get('/categories', (req, res) => {
  try {
    const entry = categoriesCache.get()
    if (!entry) {
      // 200, not 503: the homepage fetches this on every load, and a 503 is a browser
      // console error ("Failed to load resource") for every visitor in the first seconds
      // after boot. An empty tree just leaves the category filter unpopulated until then.
      res.set('Retry-After', '30').set('Cache-Control', 'no-store')
      return res.json({ categories: {}, computing: true })
    }
    res.json({ categories: entry.value })
  } catch (err) {
    console.error('GET /api/v1/categories error:', err)
    res.status(500).json({ error: 'Internal Server Error' })
  }
})

export default router
