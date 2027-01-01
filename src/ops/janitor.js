/**
 * Deterministic, index-backed tree-order cursor janitor for 402index.
 *
 * Pure module with explicit database and runExclusiveFn injection:
 * - MUST NOT import src/db.js or src/services/job-lock.js
 * - Defaults to JANITOR_MODE=off (100% inert: no timers, no FS mkdir, no index creation, no DB writes)
 * - Strictly read-only SQLite evidence assembly (zero outbound HTTP probes to endpoints)
 * - Dual-layer + in-transaction immutability guards across services + verified domain_claims
 * - Two-phase atomic undo logs written prior to every tiered or proposal-approval commit
 */

import { randomUUID } from 'node:crypto'
import {
  CANONICAL_CAPABILITIES,
  MAX_CAPABILITIES_PER_ENDPOINT,
  createSpendBudgetSession,
  redactSecrets,
  classifyCapabilities as defaultClassifyCapabilities,
  classifyTriage as defaultClassifyTriage,
  classifyFallbackEquivalence as defaultClassifyFallbackEquivalence,
} from './decide.js'
import {
  DEFAULT_UNDO_DIR,
  DEFAULT_UNDO_MAX_FILES,
  parseUndoMaxFiles,
  writePendingUndoLog,
  markUndoLogCommitted,
  markUndoLogAborted,
} from './undo-log.js'

export const JANITOR_JOB_NAME = 'janitor'
export const JANITOR_CURSOR_KEY = 'janitor_cursor'

export const DEFAULT_JANITOR_BATCH_SIZE = 30
export const MIN_JANITOR_BATCH_SIZE = 1
export const MAX_JANITOR_BATCH_SIZE = 1000

export const DEFAULT_JANITOR_CONCURRENCY = 4
export const MIN_JANITOR_CONCURRENCY = 1
export const MAX_JANITOR_CONCURRENCY = 16

export const DEFAULT_JANITOR_TICK_BUDGET_MS = 210_000
export const DEFAULT_JANITOR_MAX_STALL_MS = 90_000
export const DEFAULT_JANITOR_MAX_CONSECUTIVE_FAILURES = 5

export const DEFAULT_JANITOR_INTERVAL_MS = 300_000
export const DEFAULT_JANITOR_INITIAL_DELAY_MS = 60_000
export const MAX_TIMER_MS_EXCLUSIVE = 2_147_483_647

export const JANITOR_SUBCHUNK_SIZE = 25
export const TEMPLATE_CLUSTER_HOST_THRESHOLD = 5
export const MAX_FALLBACK_CANDIDATES_PER_SERVICE = 3

export const AUTO_APPLY_CAPABILITY_CONFIDENCE = 0.85
export const AUTO_APPLY_FALLBACK_CONFIDENCE = 0.85
export const AUTO_APPLY_TEMPLATE_CONFIDENCE = 0.85
export const AUTO_APPLY_SPAM_CONFIDENCE = 0.90
export const PROPOSAL_MIN_CONFIDENCE = 0.50

export const HALT_DECIDE_REASONS = Object.freeze([
  'budget_exhausted',
  'missing_api_key',
  'invalid_api_key',
  'ledger_corrupt',
  'rate_limited',
  'aborted',
])

export const ALLOWED_PROPOSAL_ACTIONS = Object.freeze([
  'set_capabilities',
  'approve_service',
  'reject_service',
  'flag_template',
  'add_fallback_edge',
])

const VALID_MODES = new Set(['off', 'dry-run', 'tiered'])
const HALT_DECIDE_REASON_SET = new Set(HALT_DECIDE_REASONS)
const CANONICAL_CAPABILITY_SET = new Set(CANONICAL_CAPABILITIES)
const ALLOWED_PROPOSAL_ACTION_SET = new Set(ALLOWED_PROPOSAL_ACTIONS)
const VALID_PROPOSAL_STATUS_FILTERS = new Set(['pending', 'approved', 'rejected', 'all'])
const GENERIC_PATHNAMES = new Set(['/', ''])

const NARROW_SERVICE_COLUMNS = [
  'id',
  'name',
  'description',
  'url',
  'hostname',
  'protocol',
  'category',
  'provider',
  'http_method',
  'input_schema',
  'output_schema',
  'status',
  'approval_reason',
  'is_template',
  'janitor_flagged_template',
  'is_demo',
  'health_status',
  'price_sats',
  'price_usd',
  'domain_verified',
  'featured',
  'source',
  'provider_deleted',
].join(', ')

const ELIGIBLE_PREDICATE_SQL = `
  (status IN ('active', 'pending') OR status IS NULL)
  AND COALESCE(provider_deleted, 0) = 0
  AND COALESCE(domain_verified, 0) = 0
  AND COALESCE(featured, 0) = 0
  AND instr(',' || COALESCE(source, '') || ',', ',exclusive,') = 0
`.trim()

function buildEligiblePredicateSql(hasSupplyTier = false) {
  return hasSupplyTier
    ? `${ELIGIBLE_PREDICATE_SQL}\n  AND COALESCE(supply_tier, '') != 'tier1_curated'`
    : ELIGIBLE_PREDICATE_SQL
}

function hasSupplyTierColumn(database) {
  try {
    return database.prepare('PRAGMA table_info(services)').all().some(col => col.name === 'supply_tier')
  } catch {
    return false
  }
}

function hasSourceToken(source, token) {
  if (typeof source !== 'string' || !source) return false
  return source.split(',').some(part => part.trim() === token)
}

const UNCLAIMED_DOMAIN_PREDICATE_SQL =
  "NOT EXISTS (SELECT 1 FROM domain_claims dc WHERE dc.domain = services.hostname AND dc.status = 'verified')"

export class JanitorError extends Error {
  constructor(code, statusCode, message) {
    super(message)
    this.name = 'JanitorError'
    this.code = code
    this.statusCode = statusCode
  }
}

// ─── Configuration ───────────────────────────────────────────────────────────

function parseClampedInt(raw, fallback, min, max) {
  if (raw === undefined || raw === null || raw === '') return fallback
  const str = String(raw).trim()
  if (!/^[+-]?\d+$/.test(str)) return fallback
  const n = Number(str)
  if (!Number.isSafeInteger(n)) return fallback
  if (n < min) return min
  if (n > max) return max
  return n
}

function parseStrictIntervalMs(raw, fallback = DEFAULT_JANITOR_INTERVAL_MS) {
  if (raw === undefined || raw === null || raw === '') return fallback
  const str = String(raw).trim()
  if (!/^[+-]?\d+$/.test(str)) return fallback
  const n = Number(str)
  if (!Number.isSafeInteger(n) || n <= 0 || n >= MAX_TIMER_MS_EXCLUSIVE) {
    return fallback
  }
  return n
}

function parseInitialDelayMs(raw, fallback = DEFAULT_JANITOR_INITIAL_DELAY_MS) {
  if (raw === undefined || raw === null || raw === '') return fallback
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim())
  if (!Number.isFinite(n) || n < 0 || n >= MAX_TIMER_MS_EXCLUSIVE) {
    return fallback
  }
  return Math.trunc(n)
}

export function readJanitorConfig(env = process.env) {
  const source = env && typeof env === 'object' ? env : {}
  const rawMode = typeof source.JANITOR_MODE === 'string' ? source.JANITOR_MODE.trim() : ''
  const mode = VALID_MODES.has(rawMode) ? rawMode : 'off'
  const batchSize = parseClampedInt(
    source.JANITOR_BATCH_SIZE,
    DEFAULT_JANITOR_BATCH_SIZE,
    MIN_JANITOR_BATCH_SIZE,
    MAX_JANITOR_BATCH_SIZE
  )
  const concurrency = parseClampedInt(
    source.JANITOR_CONCURRENCY,
    DEFAULT_JANITOR_CONCURRENCY,
    MIN_JANITOR_CONCURRENCY,
    MAX_JANITOR_CONCURRENCY
  )
  const intervalMs = parseStrictIntervalMs(source.JANITOR_INTERVAL_MS, DEFAULT_JANITOR_INTERVAL_MS)
  const tickBudgetMs = parseStrictIntervalMs(source.JANITOR_TICK_BUDGET_MS, DEFAULT_JANITOR_TICK_BUDGET_MS)
  const maxStallMs = parseStrictIntervalMs(source.JANITOR_MAX_STALL_MS, DEFAULT_JANITOR_MAX_STALL_MS)
  const maxConsecutiveFailures = parseClampedInt(
    source.JANITOR_MAX_CONSECUTIVE_FAILURES,
    DEFAULT_JANITOR_MAX_CONSECUTIVE_FAILURES,
    1,
    100
  )
  const undoDir = typeof source.JANITOR_UNDO_DIR === 'string' && source.JANITOR_UNDO_DIR.trim()
    ? source.JANITOR_UNDO_DIR.trim()
    : DEFAULT_UNDO_DIR
  const undoMaxFiles = parseUndoMaxFiles(source.JANITOR_UNDO_MAX_FILES, DEFAULT_UNDO_MAX_FILES)

  return {
    mode,
    batchSize,
    concurrency,
    intervalMs,
    tickBudgetMs,
    maxStallMs,
    maxConsecutiveFailures,
    undoDir,
    undoMaxFiles,
  }
}

// ─── Lazy Cursor Index & Query Builder ───────────────────────────────────────

export function ensureJanitorCursorIndex(database) {
  database.exec('CREATE INDEX IF NOT EXISTS idx_services_janitor_tree ON services(hostname, url, id)')
}

export function buildCursorQuery(phase, hasSeek, { hasSupplyTier = false } = {}) {
  const eligibleSql = buildEligiblePredicateSql(hasSupplyTier)
  if (phase === 1) {
    const seekClause = hasSeek ? 'AND (url, id) > (?, ?)' : ''
    return {
      phase: 1,
      hasSeek: Boolean(hasSeek),
      sql: `
        SELECT ${NARROW_SERVICE_COLUMNS}
        FROM services
        WHERE hostname IS NULL
          ${seekClause}
          AND ${eligibleSql}
        ORDER BY url, id
        LIMIT ?
      `.trim(),
    }
  }
  if (phase === 2) {
    const seekClause = hasSeek ? 'AND (hostname, url, id) > (?, ?, ?)' : ''
    return {
      phase: 2,
      hasSeek: Boolean(hasSeek),
      sql: `
        SELECT ${NARROW_SERVICE_COLUMNS}
        FROM services
        WHERE hostname IS NOT NULL
          ${seekClause}
          AND ${eligibleSql}
          AND ${UNCLAIMED_DOMAIN_PREDICATE_SQL}
        ORDER BY hostname, url, id
        LIMIT ?
      `.trim(),
    }
  }
  throw new Error(`Invalid cursor phase: ${phase}`)
}

// ─── SQLite Helpers ──────────────────────────────────────────────────────────

function tableExists(database, tableName) {
  return Boolean(
    database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName)
  )
}

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val)
}

function isValidConfidence(val) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 && val <= 1
}

function yieldEventLoop() {
  return new Promise((resolve) => setImmediate(resolve))
}

function makeCursorFromRow(row) {
  if (row.hostname === null || row.hostname === undefined) {
    return { phase: 1, hostname: null, url: row.url, id: row.id }
  }
  return { phase: 2, hostname: row.hostname, url: row.url, id: row.id }
}

function readStoredCursor(database) {
  const row = database.prepare('SELECT value FROM sync_state WHERE key = ?').get(JANITOR_CURSOR_KEY)
  if (!row || typeof row.value !== 'string') return null
  try {
    const parsed = JSON.parse(row.value)
    if (!isPlainObject(parsed)) return null
    if (parsed.phase === 1 && typeof parsed.url === 'string' && typeof parsed.id === 'string') {
      return { phase: 1, hostname: null, url: parsed.url, id: parsed.id }
    }
    if (
      parsed.phase === 2 &&
      typeof parsed.hostname === 'string' &&
      typeof parsed.url === 'string' &&
      typeof parsed.id === 'string'
    ) {
      return { phase: 2, hostname: parsed.hostname, url: parsed.url, id: parsed.id }
    }
  } catch {
    return null
  }
  return null
}

function persistCursor(database, cursor) {
  database.prepare(`
    INSERT INTO sync_state (key, value, updated_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
  `).run(JANITOR_CURSOR_KEY, JSON.stringify(cursor))
}

function checkServiceImmutability(database, serviceId, hasDomainClaims, hasSupplyTier = hasSupplyTierColumn(database)) {
  const selectCols = hasSupplyTier
    ? 'id, hostname, status, approval_reason, is_template, janitor_flagged_template, domain_verified, featured, source, supply_tier, provider_deleted'
    : 'id, hostname, status, approval_reason, is_template, janitor_flagged_template, domain_verified, featured, source, provider_deleted'
  const row = database.prepare(`
    SELECT ${selectCols}
    FROM services
    WHERE id = ?
  `).get(serviceId)
  if (!row) return { eligible: false, reason: 'missing', row: null }
  if (Number(row.provider_deleted || 0) === 1) return { eligible: false, reason: 'provider_deleted', row }
  if (Number(row.domain_verified || 0) === 1) return { eligible: false, reason: 'domain_verified', row }
  if (Number(row.featured || 0) === 1) return { eligible: false, reason: 'featured', row }
  if (hasSupplyTier && String(row.supply_tier || '') === 'tier1_curated') return { eligible: false, reason: 'tier1_curated', row }
  if (hasSourceToken(row.source, 'exclusive')) return { eligible: false, reason: 'exclusive', row }
  if (hasDomainClaims && row.hostname) {
    const claimed = database.prepare(
      "SELECT 1 FROM domain_claims WHERE domain = ? AND status = 'verified' LIMIT 1"
    ).get(row.hostname)
    if (claimed) return { eligible: false, reason: 'domain_claim_verified', row }
  }
  return { eligible: true, reason: null, row }
}

/**
 * Fetch up to `batchSize` eligible rows in deterministic tree order:
 *   Phase 1: hostname IS NULL, ordered by (url, id)
 *   Phase 2: hostname IS NOT NULL, ordered by (hostname, url, id)
 * Wraps around to Phase 1 start at most once per tick and never rescans any row in the same tick.
 */
function fetchCursorBatch(database, batchSize, initialCursor, { hasSupplyTier = hasSupplyTierColumn(database) } = {}) {
  const p1Start = database.prepare(buildCursorQuery(1, false, { hasSupplyTier }).sql)
  const p1Seek = database.prepare(buildCursorQuery(1, true, { hasSupplyTier }).sql)
  const p2Start = database.prepare(buildCursorQuery(2, false, { hasSupplyTier }).sql)
  const p2Seek = database.prepare(buildCursorQuery(2, true, { hasSupplyTier }).sql)

  const batch = []
  const seenIds = new Set()
  let wrapped = false

  const appendUnique = (rows) => {
    let hitDuplicate = false
    for (const row of rows) {
      if (seenIds.has(row.id)) {
        hitDuplicate = true
        break
      }
      seenIds.add(row.id)
      batch.push(row)
      if (batch.length >= batchSize) break
    }
    return hitDuplicate
  }

  let phase = initialCursor ? initialCursor.phase : 1
  let seek = initialCursor

  // At most 2 passes (initial tail + single wrap-around pass)
  for (let pass = 0; pass < 2 && batch.length < batchSize; pass++) {
    if (phase === 1) {
      const need = batchSize - batch.length
      const rows = seek
        ? p1Seek.all(seek.url, seek.id, need)
        : p1Start.all(need)
      const hitDup = appendUnique(rows)
      if (hitDup || batch.length >= batchSize) break
      // Phase 1 exhausted -> seamlessly transition to Phase 2 start
      phase = 2
      seek = null
    }

    if (phase === 2 && batch.length < batchSize) {
      const need = batchSize - batch.length
      const rows = seek
        ? p2Seek.all(seek.hostname, seek.url, seek.id, need)
        : p2Start.all(need)
      const hitDup = appendUnique(rows)
      if (hitDup || batch.length >= batchSize) break
      // Phase 2 exhausted -> wrap around at most once if we started mid-table
      if (!initialCursor || wrapped) break
      wrapped = true
      phase = 1
      seek = null
    }
  }

  return { rows: batch, wrapped }
}

// ─── Read-Only SQLite Evidence Assembly ──────────────────────────────────────

function extractNonRootPathname(urlStr) {
  try {
    const pathname = new URL(urlStr).pathname
    return GENERIC_PATHNAMES.has(pathname) ? null : pathname
  } catch {
    return null
  }
}

/**
 * Compute distinct-host counts per non-root pathname strictly from the already-fetched
 * cursor batch in memory (O(batchSize), zero SQLite full-table LIKE scans).
 * Cross-batch global template clusters are already materialized in
 * graph_endpoint_scores.is_template_cluster and services.is_template.
 */
function buildBatchPathnameHostCounts(rows) {
  const hostsByPathname = new Map()
  for (const row of rows) {
    const pathname = extractNonRootPathname(row.url)
    if (!pathname) continue
    let host = typeof row.hostname === 'string' && row.hostname ? row.hostname.toLowerCase() : ''
    if (!host) {
      try {
        host = new URL(row.url).hostname.toLowerCase()
      } catch {
        host = ''
      }
    }
    if (!host) continue
    let hosts = hostsByPathname.get(pathname)
    if (!hosts) {
      hosts = new Set()
      hostsByPathname.set(pathname, hosts)
    }
    hosts.add(host)
  }
  const counts = new Map()
  for (const [pathname, hosts] of hostsByPathname.entries()) {
    counts.set(pathname, hosts.size)
  }
  return counts
}

function assembleSubChunkEvidence(database, rows, batchPathnameHostCounts) {
  const ids = rows.map(r => r.id)
  const placeholders = ids.map(() => '?').join(', ')

  const verificationsById = new Map()
  if (tableExists(database, 'endpoint_verifications')) {
    const vRows = database.prepare(`
      SELECT service_id, checked_at, pass_score, evidence_hash, error
      FROM endpoint_verifications
      WHERE service_id IN (${placeholders})
    `).all(...ids)
    for (const v of vRows) verificationsById.set(v.service_id, v)
  }

  const capabilitiesById = new Map()
  if (tableExists(database, 'endpoint_capabilities')) {
    const cRows = database.prepare(`
      SELECT service_id, capability_slug, confidence, source, updated_at
      FROM endpoint_capabilities
      WHERE service_id IN (${placeholders})
      ORDER BY confidence DESC, capability_slug ASC
    `).all(...ids)
    for (const c of cRows) {
      if (!capabilitiesById.has(c.service_id)) capabilitiesById.set(c.service_id, [])
      capabilitiesById.get(c.service_id).push(c)
    }
  }

  const fallbacksById = new Map()
  if (tableExists(database, 'fallback_edges')) {
    const fRows = database.prepare(`
      SELECT from_service_id, to_service_id, capability_slug, priority, source, updated_at
      FROM fallback_edges
      WHERE from_service_id IN (${placeholders})
    `).all(...ids)
    for (const f of fRows) {
      if (!fallbacksById.has(f.from_service_id)) fallbacksById.set(f.from_service_id, [])
      fallbacksById.get(f.from_service_id).push(f)
    }
  }

  const templateClusterById = new Map()
  if (tableExists(database, 'graph_endpoint_scores')) {
    const gRows = database.prepare(`
      SELECT service_id, is_template_cluster
      FROM graph_endpoint_scores
      WHERE service_id IN (${placeholders})
    `).all(...ids)
    for (const g of gRows) {
      templateClusterById.set(g.service_id, Number(g.is_template_cluster || 0))
    }
  }

  const evidenceById = new Map()
  for (const row of rows) {
    const isTemplateCluster = templateClusterById.get(row.id) || 0
    let pathnameHostCount = 0
    if (Number(row.is_template || 0) === 0 && isTemplateCluster !== 1) {
      const pathname = extractNonRootPathname(row.url)
      pathnameHostCount = pathname ? (batchPathnameHostCounts.get(pathname) || 0) : 0
    }
    evidenceById.set(row.id, {
      verification: verificationsById.get(row.id) || null,
      capabilities: capabilitiesById.get(row.id) || [],
      fallbacks: fallbacksById.get(row.id) || [],
      isTemplateCluster,
      pathnameHostCount,
    })
  }
  return evidenceById
}

function queryRawFallbackCandidates(database, capabilitySlug) {
  return database.prepare(`
    SELECT s.id, s.name, s.description, s.url, s.hostname, s.protocol, s.category,
           s.provider, s.http_method, s.input_schema, s.output_schema,
           ec.confidence AS cap_confidence, COALESCE(s.reliability_score, 0) AS rel_score
    FROM endpoint_capabilities ec
    JOIN services s ON s.id = ec.service_id
    WHERE ec.capability_slug = ?
      AND (s.status = 'active' OR s.status IS NULL)
      AND s.health_status = 'healthy'
      AND COALESCE(s.provider_deleted, 0) = 0
      AND COALESCE(s.is_template, 0) = 0
    ORDER BY ec.confidence DESC, rel_score DESC, s.id ASC
    LIMIT 30
  `).all(capabilitySlug)
}

function selectFallbackCandidates(database, serviceRow, capabilitySlug, evidenceFallbacks, rawPoolCache) {
  if (!capabilitySlug || !CANONICAL_CAPABILITY_SET.has(capabilitySlug)) return []

  let rawCandidates
  if (rawPoolCache) {
    if (rawPoolCache.has(capabilitySlug)) {
      rawCandidates = rawPoolCache.get(capabilitySlug)
    } else {
      rawCandidates = queryRawFallbackCandidates(database, capabilitySlug)
      rawPoolCache.set(capabilitySlug, rawCandidates)
    }
  } else {
    rawCandidates = queryRawFallbackCandidates(database, capabilitySlug)
  }

  const existingTargets = new Set()
  if (Array.isArray(evidenceFallbacks)) {
    for (const fe of evidenceFallbacks) {
      if (fe.capability_slug === capabilitySlug) {
        existingTargets.add(fe.to_service_id)
      }
    }
  }

  const ownHost = typeof serviceRow.hostname === 'string' && serviceRow.hostname
    ? serviceRow.hostname.toLowerCase()
    : null
  const seenHosts = new Set()
  if (ownHost) seenHosts.add(ownHost)

  const selected = []
  for (const cand of rawCandidates) {
    if (cand.id === serviceRow.id) continue
    if (existingTargets.has(cand.id)) continue
    const candHost = typeof cand.hostname === 'string' && cand.hostname
      ? cand.hostname.toLowerCase()
      : null
    if (candHost) {
      if (seenHosts.has(candHost)) continue
      seenHosts.add(candHost)
    }
    selected.push(cand)
    if (selected.length >= MAX_FALLBACK_CANDIDATES_PER_SERVICE) break
  }
  return selected
}

// ─── Cooperative Shutdown State ──────────────────────────────────────────────

let shutdownRequested = false
let activeAbortController = null

export function requestJanitorShutdown() {
  shutdownRequested = true
  if (activeAbortController) {
    try {
      activeAbortController.abort(new Error('Janitor shutdown requested'))
    } catch {
      // ignore
    }
  }
}

export function resetJanitorShutdown() {
  shutdownRequested = false
}

// ─── Proposal Upsert Helper ──────────────────────────────────────────────────

function upsertProposalsInTxn(database, batchId, proposals) {
  if (proposals.length === 0) return 0
  const stmt = database.prepare(`
    INSERT INTO janitor_proposals (
      id, batch_id, service_id, action, payload_json, confidence, reason, status
    ) VALUES (
      @id, @batch_id, @service_id, @action, @payload_json, @confidence, @reason, 'pending'
    )
    ON CONFLICT(service_id, action) WHERE status = 'pending' DO UPDATE SET
      batch_id = excluded.batch_id,
      payload_json = excluded.payload_json,
      confidence = excluded.confidence,
      reason = excluded.reason
  `)

  // Deduplicate within the same sub-chunk by (service_id, action), keeping highest confidence
  const deduped = new Map()
  for (const prop of proposals) {
    const key = `${prop.service_id}\0${prop.action}`
    const prev = deduped.get(key)
    if (!prev || prop.confidence > prev.confidence) {
      deduped.set(key, prop)
    }
  }

  for (const prop of deduped.values()) {
    stmt.run({
      id: randomUUID(),
      batch_id: batchId,
      service_id: prop.service_id,
      action: prop.action,
      payload_json: JSON.stringify(prop.payload),
      confidence: prop.confidence,
      reason: prop.reason || null,
    })
  }
  return deduped.size
}

// ─── Main Janitor Tick ───────────────────────────────────────────────────────

function generateBatchId(prefix = 'janitor') {
  return `${prefix}-${Date.now()}-${randomUUID().slice(0, 8)}`
}

function formatJanitorErrorSnippet(rawError, apiKey, maxLen = 240) {
  const redacted = redactSecrets(rawError, [apiKey])
  if (!redacted) return 'none'
  if (redacted.length <= maxLen) return redacted
  return `${redacted.slice(0, Math.max(0, maxLen - 3))}...`
}

export async function runJanitorTick({
  database,
  env = process.env,
  decide,
  decideOptions = {},
  subChunkSize = JANITOR_SUBCHUNK_SIZE,
  concurrency,
  tickBudgetMs,
  maxConsecutiveFailures,
  now = Date.now,
  heartbeat = null,
  signal = null,
  onBeforeCommit = null,
} = {}) {
  const config = readJanitorConfig(env)
  if (config.mode === 'off') {
    return { ok: true, skipped: true, reason: 'disabled' }
  }
  if (!database || typeof database.prepare !== 'function' || typeof database.transaction !== 'function') {
    return { ok: false, skipped: true, reason: 'db_unavailable' }
  }

  const effectiveConcurrency = concurrency !== undefined
    ? parseClampedInt(concurrency, config.concurrency, MIN_JANITOR_CONCURRENCY, MAX_JANITOR_CONCURRENCY)
    : config.concurrency
  const effectiveTickBudgetMs = Number.isFinite(tickBudgetMs) && tickBudgetMs > 0
    ? Math.trunc(tickBudgetMs)
    : config.tickBudgetMs
  const effectiveMaxConsecutiveFailures = Number.isFinite(maxConsecutiveFailures) && maxConsecutiveFailures >= 1
    ? Math.trunc(maxConsecutiveFailures)
    : config.maxConsecutiveFailures

  if (shutdownRequested || signal?.aborted) {
    return {
      ok: false,
      mode: config.mode,
      aborted: true,
      budgetExhausted: false,
      processed: 0,
      proposalsQueued: 0,
      applied: 0,
      skippedProtected: 0,
      decideHaltReason: null,
      elapsedMs: 0,
      batchId: null,
      batchIds: [],
      abortedBatches: [],
    }
  }

  const tickStartMs = now()
  heartbeat?.()

  console.log(
    `[janitor] Starting tick (mode=${config.mode}, batchSize=${config.batchSize}, concurrency=${effectiveConcurrency}, budgetMs=${effectiveTickBudgetMs})`
  )

  // Lazy index creation on first non-off janitor tick (never at src/db.js import time)
  ensureJanitorCursorIndex(database)

  const decideFns = {
    classifyCapabilities: decide?.classifyCapabilities || defaultClassifyCapabilities,
    classifyTriage: decide?.classifyTriage || defaultClassifyTriage,
    classifyFallbackEquivalence: decide?.classifyFallbackEquivalence || defaultClassifyFallbackEquivalence,
  }

  const controller = new AbortController()
  activeAbortController = controller
  let externalEvicted = Boolean(signal?.aborted)
  const onExternalAbort = () => {
    externalEvicted = true
    controller.abort(signal.reason || new Error('Janitor signal aborted'))
  }
  if (signal) {
    if (signal.aborted) {
      externalEvicted = true
      controller.abort(signal.reason || new Error('Janitor signal aborted'))
    } else {
      signal.addEventListener('abort', onExternalAbort, { once: true })
    }
  }
  if (shutdownRequested) {
    controller.abort(new Error('Janitor shutdown requested'))
  }

  const budgetSession = decideOptions?.budgetSession || createSpendBudgetSession(database, {
    env,
    now: decideOptions?.now || now,
  })
  const fallbackPoolCache = new Map()

  const hasSupplyTier = hasSupplyTierColumn(database)
  const effectiveSubChunkSize = Math.max(1, Math.min(config.batchSize, Math.trunc(subChunkSize) || JANITOR_SUBCHUNK_SIZE))
  const initialCursor = readStoredCursor(database)
  const { rows: allRows, wrapped } = fetchCursorBatch(database, config.batchSize, initialCursor, { hasSupplyTier })

  const summary = {
    ok: true,
    mode: config.mode,
    aborted: false,
    budgetExhausted: false,
    wrapped,
    processed: 0,
    applied: 0,
    proposalsQueued: 0,
    skippedProtected: 0,
    decideHaltReason: null,
    elapsedMs: 0,
    batchId: null,
    batchIds: [],
    abortedBatches: [],
  }

  const hasDomainClaims = tableExists(database, 'domain_claims')
  const batchPathnameHostCounts = buildBatchPathnameHostCounts(allRows)
  let decideHalted = false
  let budgetExhausted = false
  let consecutiveTransientFailures = 0

  const logHaltWarning = (reason, res) => {
    const statusLabel = typeof res?.status === 'number' && Number.isFinite(res.status) && res.status > 0
      ? res.status
      : 'none'
    const errorSnippet = formatJanitorErrorSnippet(res?.error, env?.GEMINI_API_KEY)
    console.warn(
      `[janitor] Halting Gemini calls for tick (reason=${reason}, status=${statusLabel}, error=${errorSnippet})`
    )
  }

  const classifyDecideOutcome = (res, row) => {
    heartbeat?.()
    if (shutdownRequested || controller.signal.aborted || res?.reason === 'aborted') {
      return 'aborted'
    }
    if (res?.ok) {
      consecutiveTransientFailures = 0
      return 'ok'
    }
    if (!res) {
      consecutiveTransientFailures += 1
      if (consecutiveTransientFailures >= effectiveMaxConsecutiveFailures) {
        const isFirstHalt = !decideHalted
        decideHalted = true
        if (!summary.decideHaltReason) summary.decideHaltReason = 'api_error'
        if (isFirstHalt) logHaltWarning('api_error', null)
        return 'halted'
      }
      return 'failed'
    }
    const isFatalApiError =
      res.reason === 'api_error' && (res.status === 401 || res.status === 403 || res.status === 404)
    if (HALT_DECIDE_REASON_SET.has(res.reason) || isFatalApiError) {
      const isFirstHalt = !decideHalted
      decideHalted = true
      if (!summary.decideHaltReason) {
        summary.decideHaltReason = res.reason
      }
      if (isFirstHalt && isFatalApiError) {
        logHaltWarning(res.reason, res)
      }
      return 'halted'
    }
    if (res.reason === 'api_error' && (res.status === 400 || res.status === 422)) {
      console.warn(
        `[janitor] Skipping non-retryable Gemini rejection for service ${row.id} (status=${res.status})`
      )
      return 'skip_call'
    }
    if (res.reason === 'timeout' || res.reason === 'api_error') {
      consecutiveTransientFailures += 1
      if (consecutiveTransientFailures >= effectiveMaxConsecutiveFailures) {
        const isFirstHalt = !decideHalted
        decideHalted = true
        if (!summary.decideHaltReason) {
          summary.decideHaltReason = res.reason
        }
        if (isFirstHalt) logHaltWarning(res.reason, res)
        return 'halted'
      }
      return 'failed'
    }
    return 'skip_call'
  }

  const processRow = async (row, evidence) => {
    const baseDecideOpts = {
      ...decideOptions,
      db: database,
      env,
      signal: controller.signal,
      budgetSession,
    }

    let effectiveIsTemplate = Number(row.is_template || 0)
    let effectiveStatus = row.status || 'active'
    const rowServicePatch = {}
    const rowCapWrites = []
    const rowFallbackWrites = []
    const rowProposals = []

    const finish = (status) => {
      if (status === 'aborted') summary.aborted = true
      if (status === 'completed') heartbeat?.()
      return {
        status,
        row,
        rowServicePatch,
        rowCapWrites,
        rowFallbackWrites,
        rowProposals,
      }
    }

    // 1. Deterministic template-cluster rule (zero Gemini spend)
    if (
      effectiveIsTemplate === 0 &&
      (evidence.isTemplateCluster === 1 || evidence.pathnameHostCount >= TEMPLATE_CLUSTER_HOST_THRESHOLD)
    ) {
      const reason = evidence.isTemplateCluster === 1 ? 'graph_template_cluster' : 'pathname_host_cluster'
      if (config.mode === 'tiered') {
        rowServicePatch.is_template = 1
        rowServicePatch.janitor_flagged_template = 1
        effectiveIsTemplate = 1
      } else {
        rowProposals.push({
          service_id: row.id,
          action: 'flag_template',
          payload: { is_template: 1, janitor_flagged_template: 1, source: 'deterministic' },
          confidence: 1.0,
          reason,
        })
      }
    }

    // 2. Capabilities classification (skip if service already has janitor capability tags or is deterministically a template)
    const hasJanitorCaps = evidence.capabilities.some(c => c.source === 'janitor')
    const newlyKnownCaps = []
    if (!hasJanitorCaps && effectiveIsTemplate === 0) {
      if (shutdownRequested || controller.signal.aborted) return finish('aborted')
      if (decideHalted) return finish('halted')

      const capRes = await decideFns.classifyCapabilities(row, baseDecideOpts)
      const outcome = classifyDecideOutcome(capRes, row)
      if (outcome === 'aborted') return finish('aborted')
      if (outcome === 'halted') return finish('halted')
      if (outcome === 'failed') return finish('failed')
      if (outcome === 'ok' && Array.isArray(capRes.capabilities)) {
        const validCaps = capRes.capabilities.filter(
          c => c && CANONICAL_CAPABILITY_SET.has(c.slug) && isValidConfidence(c.confidence)
        )
        if (config.mode === 'tiered') {
          const autoCaps = validCaps.filter(c => c.confidence >= AUTO_APPLY_CAPABILITY_CONFIDENCE)
          const propCaps = validCaps.filter(
            c => c.confidence >= PROPOSAL_MIN_CONFIDENCE && c.confidence < AUTO_APPLY_CAPABILITY_CONFIDENCE
          )
          for (const c of autoCaps) {
            rowCapWrites.push({ service_id: row.id, capability_slug: c.slug, confidence: c.confidence })
            newlyKnownCaps.push(c)
          }
          if (propCaps.length > 0) {
            rowProposals.push({
              service_id: row.id,
              action: 'set_capabilities',
              payload: { capabilities: propCaps },
              confidence: propCaps[0].confidence,
              reason: 'gemini_capability_medium_confidence',
            })
          }
        } else {
          const qualifying = validCaps.filter(c => c.confidence >= PROPOSAL_MIN_CONFIDENCE)
          if (qualifying.length > 0) {
            rowProposals.push({
              service_id: row.id,
              action: 'set_capabilities',
              payload: { capabilities: qualifying },
              confidence: qualifying[0].confidence,
              reason: 'dry_run_capabilities',
            })
          }
        }
      }
    }

    // 3. Triage classification for pending rows
    if (row.status === 'pending') {
      if (shutdownRequested || controller.signal.aborted) return finish('aborted')
      if (decideHalted) return finish('halted')

      const triageRes = await decideFns.classifyTriage(row, baseDecideOpts)
      const outcome = classifyDecideOutcome(triageRes, row)
      if (outcome === 'aborted') return finish('aborted')
      if (outcome === 'halted') return finish('halted')
      if (outcome === 'failed') return finish('failed')
      if (outcome === 'ok' && isValidConfidence(triageRes.confidence)) {
        const { verdict, confidence, reason_code: reasonCode } = triageRes
        if (verdict === 'spam') {
          if (config.mode === 'tiered' && confidence >= AUTO_APPLY_SPAM_CONFIDENCE) {
            rowServicePatch.status = 'rejected'
            rowServicePatch.approval_reason = 'janitor-spam'
            effectiveStatus = 'rejected'
          } else if (confidence >= PROPOSAL_MIN_CONFIDENCE) {
            rowProposals.push({
              service_id: row.id,
              action: 'reject_service',
              payload: { status: 'rejected', approval_reason: 'janitor-spam', reason_code: reasonCode },
              confidence,
              reason: reasonCode || 'spam',
            })
          }
        } else if (verdict === 'template') {
          if (effectiveIsTemplate === 0) {
            if (config.mode === 'tiered' && confidence >= AUTO_APPLY_TEMPLATE_CONFIDENCE) {
              rowServicePatch.is_template = 1
              rowServicePatch.janitor_flagged_template = 1
              effectiveIsTemplate = 1
            } else if (confidence >= PROPOSAL_MIN_CONFIDENCE) {
              rowProposals.push({
                service_id: row.id,
                action: 'flag_template',
                payload: { is_template: 1, janitor_flagged_template: 1, reason_code: reasonCode },
                confidence,
                reason: reasonCode || 'template',
              })
            }
          }
        } else if (verdict === 'legit') {
          // NEVER auto-promote pending -> active; always queue approve_service proposal
          if (confidence >= PROPOSAL_MIN_CONFIDENCE) {
            rowProposals.push({
              service_id: row.id,
              action: 'approve_service',
              payload: { status: 'active', approval_reason: 'janitor-approved', reason_code: reasonCode },
              confidence,
              reason: reasonCode || 'legit',
            })
          }
        } else if (verdict === 'borderline') {
          if (confidence >= PROPOSAL_MIN_CONFIDENCE) {
            rowProposals.push({
              service_id: row.id,
              action: 'approve_service',
              payload: {
                status: 'active',
                approval_reason: 'janitor-approved',
                verdict: 'borderline',
                reason_code: reasonCode,
              },
              confidence,
              reason: reasonCode || 'borderline',
            })
          }
        }
      }
    }

    // 4. Fallback equivalence for non-template, non-rejected services with a primary canonical capability
    if (effectiveIsTemplate === 0 && effectiveStatus !== 'rejected') {
      const existingCanonical = evidence.capabilities.find(c => CANONICAL_CAPABILITY_SET.has(c.capability_slug))
      const primarySlug = newlyKnownCaps[0]?.slug || existingCanonical?.capability_slug || null
      if (primarySlug) {
        const candidates = selectFallbackCandidates(database, row, primarySlug, evidence.fallbacks, fallbackPoolCache)
        for (const cand of candidates) {
          if (shutdownRequested || controller.signal.aborted) return finish('aborted')
          if (decideHalted) return finish('halted')

          const fbRes = await decideFns.classifyFallbackEquivalence(row, cand, {
            ...baseDecideOpts,
            capabilitySlug: primarySlug,
          })
          const outcome = classifyDecideOutcome(fbRes, row)
          if (outcome === 'aborted') return finish('aborted')
          if (outcome === 'halted') return finish('halted')
          if (outcome === 'failed') return finish('failed')
          if (outcome === 'ok' && fbRes.equivalent === true && isValidConfidence(fbRes.confidence)) {
            if (config.mode === 'tiered' && fbRes.confidence >= AUTO_APPLY_FALLBACK_CONFIDENCE) {
              rowFallbackWrites.push({
                from_service_id: row.id,
                to_service_id: cand.id,
                capability_slug: primarySlug,
                priority: 50,
              })
            } else if (fbRes.confidence >= PROPOSAL_MIN_CONFIDENCE) {
              rowProposals.push({
                service_id: row.id,
                action: 'add_fallback_edge',
                payload: {
                  to_service_id: cand.id,
                  capability_slug: primarySlug,
                  priority: 50,
                },
                confidence: fbRes.confidence,
                reason: 'gemini_fallback_equivalence',
              })
            }
          }
        }
      }
    }

    if (shutdownRequested || controller.signal.aborted) return finish('aborted')
    return finish('completed')
  }

  try {
    if (allRows.length > 0) {
      for (let offset = 0; offset < allRows.length; offset += effectiveSubChunkSize) {
        if (shutdownRequested || controller.signal.aborted) {
          summary.aborted = true
          break
        }
        if (now() - tickStartMs >= effectiveTickBudgetMs) {
          budgetExhausted = true
          summary.budgetExhausted = true
          break
        }

        const chunkRows = allRows.slice(offset, offset + effectiveSubChunkSize)
        const evidenceById = assembleSubChunkEvidence(database, chunkRows, batchPathnameHostCounts)

        const rowResults = new Array(chunkRows.length).fill(null)
        let nextIndex = 0
        const workerCount = Math.min(effectiveConcurrency, chunkRows.length)

        const runWorker = async () => {
          while (true) {
            if (shutdownRequested || controller.signal.aborted || decideHalted || budgetExhausted) {
              return
            }
            if (now() - tickStartMs >= effectiveTickBudgetMs) {
              budgetExhausted = true
              summary.budgetExhausted = true
              return
            }
            const idx = nextIndex++
            if (idx >= chunkRows.length) return
            const row = chunkRows[idx]
            rowResults[idx] = await processRow(row, evidenceById.get(row.id))
          }
        }

        await Promise.all(Array.from({ length: workerCount }, () => runWorker()))

        if (shutdownRequested || controller.signal.aborted) {
          summary.aborted = true
        }

        // Externally stall-evicted tick MUST NOT execute any cursor/service/capability/edge/proposal commits or undo logs
        if (externalEvicted || signal?.aborted) {
          summary.aborted = true
          break
        }

        // Strict contiguous completed prefix 0 .. contiguousEnd - 1 in original chunkRows order
        let contiguousEnd = 0
        while (contiguousEnd < chunkRows.length && rowResults[contiguousEnd]?.status === 'completed') {
          contiguousEnd += 1
        }

        const servicePatches = new Map()
        const capabilityWrites = []
        const fallbackWrites = []
        const chunkProposals = []
        const fullyProcessedRows = []

        for (let i = 0; i < contiguousEnd; i++) {
          const r = rowResults[i]
          fullyProcessedRows.push(r.row)
          if (Object.keys(r.rowServicePatch).length > 0) {
            servicePatches.set(r.row.id, r.rowServicePatch)
          }
          capabilityWrites.push(...r.rowCapWrites)
          fallbackWrites.push(...r.rowFallbackWrites)
          chunkProposals.push(...r.rowProposals)
        }

        const hasPlannedWork = fullyProcessedRows.length > 0

        if (hasPlannedWork) {
          const lastCursorRow = fullyProcessedRows[fullyProcessedRows.length - 1]
          const nextCursor = makeCursorFromRow(lastCursorRow)
          const chunkBatchId = generateBatchId(config.mode === 'dry-run' ? 'dryrun' : 'janitor')

          if (config.mode === 'dry-run') {
            if (externalEvicted || signal?.aborted) {
              summary.aborted = true
              break
            }
            const dryRunTxn = database.transaction(() => {
              const queued = chunkProposals.length > 0
                ? upsertProposalsInTxn(database, chunkBatchId, chunkProposals)
                : 0
              persistCursor(database, nextCursor)
              return queued
            })
            const queued = dryRunTxn.immediate()
            summary.proposalsQueued += queued
            summary.processed += fullyProcessedRows.length
          } else {
            // Tiered mode: Checkpoint 2 (post-plan readback verifier before writing undo log)
            const nowIso = new Date().toISOString()
            const eligibleCache = new Map()
            const getGuard = (serviceId) => {
              if (!eligibleCache.has(serviceId)) {
                eligibleCache.set(serviceId, checkServiceImmutability(database, serviceId, hasDomainClaims, hasSupplyTier))
              }
              return eligibleCache.get(serviceId)
            }

            const serviceMutations = []
            const capMutations = []
            const edgeMutations = []
            const filteredProposals = []
            const droppedProtectedIds = new Set()

            for (const [serviceId, patch] of servicePatches.entries()) {
              const guard = getGuard(serviceId)
              if (!guard.eligible) {
                droppedProtectedIds.add(serviceId)
                continue
              }
              const before = {
                status: guard.row.status ?? null,
                approval_reason: guard.row.approval_reason ?? null,
                is_template: guard.row.is_template ?? 0,
                janitor_flagged_template: guard.row.janitor_flagged_template ?? 0,
              }
              const after = {
                status: patch.status !== undefined ? patch.status : before.status,
                approval_reason: patch.approval_reason !== undefined ? patch.approval_reason : before.approval_reason,
                is_template: patch.is_template !== undefined ? patch.is_template : before.is_template,
                janitor_flagged_template: patch.janitor_flagged_template !== undefined
                  ? patch.janitor_flagged_template
                  : before.janitor_flagged_template,
              }
              serviceMutations.push({ service_id: serviceId, before, after })
            }

            const selectCapStmt = database.prepare(
              'SELECT service_id, capability_slug, confidence, source, updated_at FROM endpoint_capabilities WHERE service_id = ? AND capability_slug = ?'
            )
            for (const cw of capabilityWrites) {
              const guard = getGuard(cw.service_id)
              if (!guard.eligible) {
                droppedProtectedIds.add(cw.service_id)
                continue
              }
              const existing = selectCapStmt.get(cw.service_id, cw.capability_slug) || null
              if (existing?.source === 'curated') continue
              capMutations.push({
                service_id: cw.service_id,
                capability_slug: cw.capability_slug,
                before: existing,
                after: {
                  service_id: cw.service_id,
                  capability_slug: cw.capability_slug,
                  confidence: cw.confidence,
                  source: 'janitor',
                  updated_at: nowIso,
                },
              })
            }

            const selectEdgeStmt = database.prepare(
              'SELECT from_service_id, to_service_id, capability_slug, priority, source, updated_at FROM fallback_edges WHERE from_service_id = ? AND to_service_id = ? AND capability_slug = ?'
            )
            for (const fw of fallbackWrites) {
              const guard = getGuard(fw.from_service_id)
              if (!guard.eligible) {
                droppedProtectedIds.add(fw.from_service_id)
                continue
              }
              const existing = selectEdgeStmt.get(fw.from_service_id, fw.to_service_id, fw.capability_slug) || null
              if (existing?.source === 'curated') continue
              edgeMutations.push({
                from_service_id: fw.from_service_id,
                to_service_id: fw.to_service_id,
                capability_slug: fw.capability_slug,
                before: existing,
                after: {
                  from_service_id: fw.from_service_id,
                  to_service_id: fw.to_service_id,
                  capability_slug: fw.capability_slug,
                  priority: fw.priority,
                  source: 'janitor',
                  updated_at: nowIso,
                },
              })
            }

            for (const prop of chunkProposals) {
              const guard = getGuard(prop.service_id)
              if (!guard.eligible) {
                droppedProtectedIds.add(prop.service_id)
                continue
              }
              filteredProposals.push(prop)
            }

            summary.skippedProtected += droppedProtectedIds.size

            const mutationCount = serviceMutations.length + capMutations.length + edgeMutations.length
            const undoOptions = { undoDir: config.undoDir, maxFiles: config.undoMaxFiles, env }

            if (externalEvicted || signal?.aborted) {
              summary.aborted = true
              break
            }

            if (mutationCount > 0) {
              writePendingUndoLog(
                {
                  batch_id: chunkBatchId,
                  kind: 'janitor_tick',
                  mode: 'tiered',
                  mutations: {
                    services: serviceMutations,
                    endpoint_capabilities: capMutations,
                    fallback_edges: edgeMutations,
                  },
                },
                undoOptions
              )
            }

            if (typeof onBeforeCommit === 'function') {
              await onBeforeCommit({ batchId: chunkBatchId, mutationCount })
            }

            if (externalEvicted || signal?.aborted) {
              if (mutationCount > 0) {
                try {
                  markUndoLogAborted(chunkBatchId, 'external_evicted', undoOptions)
                } catch {
                  // best effort
                }
                summary.abortedBatches.push(chunkBatchId)
              }
              summary.aborted = true
              break
            }

            // Checkpoint 3: Single BEGIN IMMEDIATE transaction with in-tx immutability re-verification
            const commitTxn = database.transaction(() => {
              const targetIds = new Set()
              for (const m of serviceMutations) targetIds.add(m.service_id)
              for (const m of capMutations) targetIds.add(m.service_id)
              for (const m of edgeMutations) targetIds.add(m.from_service_id)

              for (const sid of targetIds) {
                const txGuard = checkServiceImmutability(database, sid, hasDomainClaims, hasSupplyTier)
                if (!txGuard.eligible) {
                  throw new JanitorError(
                    'TOCTOU_PROTECTED',
                    409,
                    `Target service became protected or deleted before commit (${txGuard.reason})`
                  )
                }
              }

              const supplyTierGuardSql = hasSupplyTier ? "\n                AND COALESCE(supply_tier, '') != 'tier1_curated'" : ''
              const updateServiceSql = hasDomainClaims
                ? `
                  UPDATE services
                  SET status = @status,
                      approval_reason = @approval_reason,
                      is_template = @is_template,
                      janitor_flagged_template = @janitor_flagged_template,
                      updated_at = datetime('now')
                  WHERE id = @id
                    AND COALESCE(domain_verified, 0) = 0
                    AND COALESCE(featured, 0) = 0
                    AND instr(',' || COALESCE(source, '') || ',', ',exclusive,') = 0${supplyTierGuardSql}
                    AND COALESCE(provider_deleted, 0) = 0
                    AND (hostname IS NULL OR NOT EXISTS (
                      SELECT 1 FROM domain_claims dc WHERE dc.domain = services.hostname AND dc.status = 'verified'
                    ))
                `
                : `
                  UPDATE services
                  SET status = @status,
                      approval_reason = @approval_reason,
                      is_template = @is_template,
                      janitor_flagged_template = @janitor_flagged_template,
                      updated_at = datetime('now')
                  WHERE id = @id
                    AND COALESCE(domain_verified, 0) = 0
                    AND COALESCE(featured, 0) = 0
                    AND instr(',' || COALESCE(source, '') || ',', ',exclusive,') = 0${supplyTierGuardSql}
                    AND COALESCE(provider_deleted, 0) = 0
                `
              const updateServiceStmt = database.prepare(updateServiceSql)

              for (const m of serviceMutations) {
                const res = updateServiceStmt.run({
                  id: m.service_id,
                  status: m.after.status,
                  approval_reason: m.after.approval_reason,
                  is_template: m.after.is_template,
                  janitor_flagged_template: m.after.janitor_flagged_template,
                })
                if (res.changes === 0) {
                  throw new JanitorError(
                    'TOCTOU_PROTECTED',
                    409,
                    'Service update matched 0 rows due to concurrent protection or deletion'
                  )
                }
              }

              const upsertCapStmt = database.prepare(`
                INSERT INTO endpoint_capabilities (service_id, capability_slug, confidence, source, updated_at)
                VALUES (@service_id, @capability_slug, @confidence, @source, @updated_at)
                ON CONFLICT(service_id, capability_slug) DO UPDATE SET
                  confidence = excluded.confidence,
                  source = excluded.source,
                  updated_at = excluded.updated_at
                WHERE endpoint_capabilities.source != 'curated'
              `)
              for (const m of capMutations) {
                upsertCapStmt.run(m.after)
              }

              const upsertEdgeStmt = database.prepare(`
                INSERT INTO fallback_edges (from_service_id, to_service_id, capability_slug, priority, source, updated_at)
                VALUES (@from_service_id, @to_service_id, @capability_slug, @priority, @source, @updated_at)
                ON CONFLICT(from_service_id, to_service_id, capability_slug) DO UPDATE SET
                  priority = excluded.priority,
                  source = excluded.source,
                  updated_at = excluded.updated_at
                WHERE fallback_edges.source != 'curated'
              `)
              for (const m of edgeMutations) {
                upsertEdgeStmt.run(m.after)
              }

              const queued = filteredProposals.length > 0
                ? upsertProposalsInTxn(database, chunkBatchId, filteredProposals)
                : 0
              persistCursor(database, nextCursor)
              return queued
            })

            let queued = 0
            try {
              queued = commitTxn.immediate()
            } catch (err) {
              if (mutationCount > 0) {
                try {
                  markUndoLogAborted(chunkBatchId, err?.code || err?.message || 'commit_failed', undoOptions)
                } catch {
                  // best effort
                }
                summary.abortedBatches.push(chunkBatchId)
              }
              summary.ok = false
              summary.error = err?.message || 'Janitor sub-chunk commit failed'
              break
            }

            if (mutationCount > 0) {
              try {
                markUndoLogCommitted(chunkBatchId, undoOptions)
              } catch (undoErr) {
                // SQLite already committed; never mark the undo log aborted after commit.
                console.warn(
                  `[janitor] SQLite committed batch ${chunkBatchId} but failed to finalize undo log: ${undoErr?.message || undoErr}`
                )
                summary.undoFinalizeErrors = (summary.undoFinalizeErrors || 0) + 1
              }
              summary.batchIds.push(chunkBatchId)
              summary.batchId = chunkBatchId
            }
            summary.applied += mutationCount
            summary.proposalsQueued += queued
            summary.processed += fullyProcessedRows.length
          }
        }

        // Flush spend deltas once per sub-chunk
        if (database?.open !== false) {
          budgetSession.flush()
        }
        heartbeat?.()

        if (summary.aborted || decideHalted || budgetExhausted || contiguousEnd < chunkRows.length) {
          break
        }

        // Yield to the event loop between sub-chunks
        if (offset + effectiveSubChunkSize < allRows.length) {
          await yieldEventLoop()
        }
      }
    }
  } finally {
    if (signal) {
      signal.removeEventListener('abort', onExternalAbort)
    }
    if (activeAbortController === controller) {
      activeAbortController = null
    }
    if (database?.open !== false) {
      try {
        budgetSession.flush()
      } catch (err) {
        console.warn('[janitor] Failed to flush spend budget session in finally:', err?.message || err)
      }
    }
    summary.elapsedMs = Math.max(0, Math.round(now() - tickStartMs))
    console.log(
      `[janitor] Tick done (mode=${config.mode}, batchSize=${config.batchSize}, concurrency=${effectiveConcurrency}, budgetMs=${effectiveTickBudgetMs}, processed=${summary.processed}, applied=${summary.applied}, proposalsQueued=${summary.proposalsQueued}, skippedProtected=${summary.skippedProtected}, haltReason=${summary.decideHaltReason || 'none'}, budgetExhausted=${summary.budgetExhausted}, aborted=${summary.aborted}, elapsedMs=${summary.elapsedMs})`
    )
  }

  return summary
}

// ─── Proposal Management (List / Approve / Reject) ───────────────────────────

function clampProposalLimit(raw) {
  if (raw === undefined || raw === null || raw === '') return 50
  const n = Number(raw)
  if (!Number.isFinite(n)) return 50
  const i = Math.trunc(n)
  if (i < 1) return 1
  if (i > 200) return 200
  return i
}

function clampProposalOffset(raw) {
  if (raw === undefined || raw === null || raw === '') return 0
  const n = Number(raw)
  if (!Number.isFinite(n)) return 0
  const i = Math.trunc(n)
  return i < 0 ? 0 : i
}

export function listProposals(database, { status = 'pending', limit = 50, offset = 0 } = {}) {
  const normalizedStatus = typeof status === 'string' && status.trim() ? status.trim() : 'pending'
  if (!VALID_PROPOSAL_STATUS_FILTERS.has(normalizedStatus)) {
    throw new JanitorError(
      'INVALID_STATUS',
      400,
      "status must be 'pending', 'approved', 'rejected', or 'all'"
    )
  }

  const safeLimit = clampProposalLimit(limit)
  const safeOffset = clampProposalOffset(offset)

  let proposals
  let total
  if (normalizedStatus === 'all') {
    proposals = database.prepare(`
      SELECT id, batch_id, service_id, action, payload_json, confidence, reason, status, created_at, reviewed_at
      FROM janitor_proposals
      ORDER BY created_at DESC, id ASC
      LIMIT ? OFFSET ?
    `).all(safeLimit, safeOffset)
    total = database.prepare('SELECT COUNT(*) AS c FROM janitor_proposals').get().c
  } else {
    proposals = database.prepare(`
      SELECT id, batch_id, service_id, action, payload_json, confidence, reason, status, created_at, reviewed_at
      FROM janitor_proposals
      WHERE status = ?
      ORDER BY created_at DESC, id ASC
      LIMIT ? OFFSET ?
    `).all(normalizedStatus, safeLimit, safeOffset)
    total = database.prepare('SELECT COUNT(*) AS c FROM janitor_proposals WHERE status = ?').get(normalizedStatus).c
  }

  return {
    proposals,
    total,
    limit: safeLimit,
    offset: safeOffset,
  }
}

function validateAndNormalizeProposalPayload(proposal, database) {
  if (!ALLOWED_PROPOSAL_ACTION_SET.has(proposal.action)) {
    throw new JanitorError('INVALID_PAYLOAD', 400, `Unsupported proposal action: ${String(proposal.action)}`)
  }
  if (!isValidConfidence(proposal.confidence)) {
    throw new JanitorError('INVALID_PAYLOAD', 400, 'Proposal confidence must be a finite number in [0, 1]')
  }

  let payload
  try {
    payload = JSON.parse(proposal.payload_json)
  } catch {
    throw new JanitorError('INVALID_PAYLOAD', 400, 'Proposal payload_json is not valid JSON')
  }
  if (!isPlainObject(payload)) {
    throw new JanitorError('INVALID_PAYLOAD', 400, 'Proposal payload_json must be a JSON object')
  }

  if (proposal.action === 'approve_service') {
    if (payload.status !== undefined && payload.status !== 'active') {
      throw new JanitorError('INVALID_PAYLOAD', 400, "approve_service payload status must be 'active'")
    }
    const approvalReason = payload.approval_reason !== undefined ? payload.approval_reason : 'janitor-approved'
    if (typeof approvalReason !== 'string' || !approvalReason.trim() || approvalReason.length > 120) {
      throw new JanitorError('INVALID_PAYLOAD', 400, 'approve_service approval_reason must be a non-empty string <= 120 chars')
    }
    return { status: 'active', approval_reason: approvalReason.trim() }
  }

  if (proposal.action === 'reject_service') {
    if (payload.status !== undefined && payload.status !== 'rejected') {
      throw new JanitorError('INVALID_PAYLOAD', 400, "reject_service payload status must be 'rejected'")
    }
    const approvalReason = payload.approval_reason !== undefined ? payload.approval_reason : 'janitor-rejected'
    if (typeof approvalReason !== 'string' || !approvalReason.trim() || approvalReason.length > 120) {
      throw new JanitorError('INVALID_PAYLOAD', 400, 'reject_service approval_reason must be a non-empty string <= 120 chars')
    }
    return { status: 'rejected', approval_reason: approvalReason.trim() }
  }

  if (proposal.action === 'flag_template') {
    if (payload.is_template !== undefined && payload.is_template !== 1) {
      throw new JanitorError('INVALID_PAYLOAD', 400, 'flag_template is_template must be 1 when specified')
    }
    if (payload.janitor_flagged_template !== undefined && payload.janitor_flagged_template !== 1) {
      throw new JanitorError('INVALID_PAYLOAD', 400, 'flag_template janitor_flagged_template must be 1 when specified')
    }
    return { is_template: 1, janitor_flagged_template: 1 }
  }

  if (proposal.action === 'set_capabilities') {
    if (
      !Array.isArray(payload.capabilities) ||
      payload.capabilities.length < 1 ||
      payload.capabilities.length > MAX_CAPABILITIES_PER_ENDPOINT
    ) {
      throw new JanitorError(
        'INVALID_PAYLOAD',
        400,
        `set_capabilities requires 1..${MAX_CAPABILITIES_PER_ENDPOINT} capabilities`
      )
    }
    const seen = new Set()
    const normalized = []
    for (const item of payload.capabilities) {
      if (!isPlainObject(item)) {
        throw new JanitorError('INVALID_PAYLOAD', 400, 'Each capability entry must be an object')
      }
      if (typeof item.slug !== 'string' || !CANONICAL_CAPABILITY_SET.has(item.slug)) {
        throw new JanitorError('INVALID_PAYLOAD', 400, `Capability slug must be in CANONICAL_CAPABILITIES`)
      }
      if (!isValidConfidence(item.confidence)) {
        throw new JanitorError('INVALID_PAYLOAD', 400, 'Capability confidence must be in [0, 1]')
      }
      if (seen.has(item.slug)) {
        throw new JanitorError('INVALID_PAYLOAD', 400, 'Duplicate capability slug in proposal payload')
      }
      seen.add(item.slug)
      normalized.push({ slug: item.slug, confidence: item.confidence })
    }
    return { capabilities: normalized }
  }

  if (proposal.action === 'add_fallback_edge') {
    if (typeof payload.to_service_id !== 'string' || !payload.to_service_id.trim()) {
      throw new JanitorError('INVALID_PAYLOAD', 400, 'add_fallback_edge requires a non-empty to_service_id')
    }
    const toServiceId = payload.to_service_id.trim()
    if (toServiceId === proposal.service_id) {
      throw new JanitorError('INVALID_PAYLOAD', 400, 'add_fallback_edge cannot be self-referential')
    }
    if (typeof payload.capability_slug !== 'string' || !CANONICAL_CAPABILITY_SET.has(payload.capability_slug)) {
      throw new JanitorError('INVALID_PAYLOAD', 400, 'add_fallback_edge capability_slug must be in CANONICAL_CAPABILITIES')
    }
    const priority = payload.priority !== undefined ? payload.priority : 50
    if (typeof priority !== 'number' || !Number.isInteger(priority) || priority < 1 || priority > 1000) {
      throw new JanitorError('INVALID_PAYLOAD', 400, 'add_fallback_edge priority must be an integer in [1, 1000]')
    }
    const targetExists = database.prepare(
      'SELECT id FROM services WHERE id = ? AND COALESCE(provider_deleted, 0) = 0'
    ).get(toServiceId)
    if (!targetExists) {
      throw new JanitorError('INVALID_PAYLOAD', 400, 'add_fallback_edge to_service_id does not reference an active service')
    }
    return {
      to_service_id: toServiceId,
      capability_slug: payload.capability_slug,
      priority,
    }
  }

  throw new JanitorError('INVALID_PAYLOAD', 400, 'Invalid proposal payload')
}

export function approveProposal(database, proposalId, options = {}) {
  const proposal = database.prepare('SELECT * FROM janitor_proposals WHERE id = ?').get(proposalId)
  if (!proposal) {
    throw new JanitorError('PROPOSAL_NOT_FOUND', 404, 'Proposal not found')
  }
  if (proposal.status !== 'pending') {
    throw new JanitorError('PROPOSAL_NOT_PENDING', 409, `Proposal is already ${proposal.status}`)
  }

  const normalized = validateAndNormalizeProposalPayload(proposal, database)
  const hasDomainClaims = tableExists(database, 'domain_claims')
  const hasSupplyTier = hasSupplyTierColumn(database)
  const guard = checkServiceImmutability(database, proposal.service_id, hasDomainClaims, hasSupplyTier)
  if (!guard.eligible) {
    throw new JanitorError(
      'TARGET_PROTECTED_OR_DELETED',
      409,
      `Target service is protected or deleted (${guard.reason})`
    )
  }

  const config = readJanitorConfig(options?.env || process.env)
  const undoOptions = {
    undoDir: options?.undoDir || config.undoDir,
    maxFiles: options?.maxFiles ?? config.undoMaxFiles,
    env: options?.env || process.env,
  }

  const batchId = generateBatchId('approve')
  const nowIso = new Date().toISOString()

  const serviceMutations = []
  const capMutations = []
  const edgeMutations = []

  if (proposal.action === 'approve_service' || proposal.action === 'reject_service' || proposal.action === 'flag_template') {
    const before = {
      status: guard.row.status ?? null,
      approval_reason: guard.row.approval_reason ?? null,
      is_template: guard.row.is_template ?? 0,
      janitor_flagged_template: guard.row.janitor_flagged_template ?? 0,
    }
    const after = {
      status: normalized.status !== undefined ? normalized.status : before.status,
      approval_reason: normalized.approval_reason !== undefined ? normalized.approval_reason : before.approval_reason,
      is_template: normalized.is_template !== undefined ? normalized.is_template : before.is_template,
      janitor_flagged_template: normalized.janitor_flagged_template !== undefined
        ? normalized.janitor_flagged_template
        : before.janitor_flagged_template,
    }
    serviceMutations.push({ service_id: proposal.service_id, before, after })
  } else if (proposal.action === 'set_capabilities') {
    const selectCap = database.prepare(
      'SELECT service_id, capability_slug, confidence, source, updated_at FROM endpoint_capabilities WHERE service_id = ? AND capability_slug = ?'
    )
    for (const c of normalized.capabilities) {
      const existing = selectCap.get(proposal.service_id, c.slug) || null
      if (existing?.source === 'curated') continue
      capMutations.push({
        service_id: proposal.service_id,
        capability_slug: c.slug,
        before: existing,
        after: {
          service_id: proposal.service_id,
          capability_slug: c.slug,
          confidence: c.confidence,
          source: 'janitor',
          updated_at: nowIso,
        },
      })
    }
  } else if (proposal.action === 'add_fallback_edge') {
    const existing = database.prepare(
      'SELECT from_service_id, to_service_id, capability_slug, priority, source, updated_at FROM fallback_edges WHERE from_service_id = ? AND to_service_id = ? AND capability_slug = ?'
    ).get(proposal.service_id, normalized.to_service_id, normalized.capability_slug) || null
    if (existing?.source !== 'curated') {
      edgeMutations.push({
        from_service_id: proposal.service_id,
        to_service_id: normalized.to_service_id,
        capability_slug: normalized.capability_slug,
        before: existing,
        after: {
          from_service_id: proposal.service_id,
          to_service_id: normalized.to_service_id,
          capability_slug: normalized.capability_slug,
          priority: normalized.priority,
          source: 'janitor',
          updated_at: nowIso,
        },
      })
    }
  }

  writePendingUndoLog(
    {
      batch_id: batchId,
      kind: 'proposal_approve',
      mode: 'approve',
      mutations: {
        services: serviceMutations,
        endpoint_capabilities: capMutations,
        fallback_edges: edgeMutations,
      },
    },
    undoOptions
  )

  const approveTxn = database.transaction(() => {
    const txGuard = checkServiceImmutability(database, proposal.service_id, hasDomainClaims, hasSupplyTier)
    if (!txGuard.eligible) {
      throw new JanitorError(
        'TARGET_PROTECTED_OR_DELETED',
        409,
        `Target service is protected or deleted (${txGuard.reason})`
      )
    }

    if (proposal.action === 'add_fallback_edge') {
      const targetExists = database.prepare(
        'SELECT id FROM services WHERE id = ? AND COALESCE(provider_deleted, 0) = 0'
      ).get(normalized.to_service_id)
      if (!targetExists) {
        throw new JanitorError('INVALID_PAYLOAD', 400, 'add_fallback_edge target service no longer exists')
      }
    }

    const propUpdate = database.prepare(
      "UPDATE janitor_proposals SET status = 'approved', reviewed_at = datetime('now') WHERE id = ? AND status = 'pending'"
    ).run(proposalId)
    if (propUpdate.changes === 0) {
      throw new JanitorError('PROPOSAL_NOT_PENDING', 409, 'Proposal is no longer pending')
    }

    if (serviceMutations.length > 0) {
      const supplyTierGuardSql = hasSupplyTier ? "\n            AND COALESCE(supply_tier, '') != 'tier1_curated'" : ''
      const updateServiceSql = hasDomainClaims
        ? `
          UPDATE services
          SET status = @status,
              approval_reason = @approval_reason,
              is_template = @is_template,
              janitor_flagged_template = @janitor_flagged_template,
              updated_at = datetime('now')
          WHERE id = @id
            AND COALESCE(domain_verified, 0) = 0
            AND COALESCE(featured, 0) = 0
            AND instr(',' || COALESCE(source, '') || ',', ',exclusive,') = 0${supplyTierGuardSql}
            AND COALESCE(provider_deleted, 0) = 0
            AND (hostname IS NULL OR NOT EXISTS (
              SELECT 1 FROM domain_claims dc WHERE dc.domain = services.hostname AND dc.status = 'verified'
            ))
        `
        : `
          UPDATE services
          SET status = @status,
              approval_reason = @approval_reason,
              is_template = @is_template,
              janitor_flagged_template = @janitor_flagged_template,
              updated_at = datetime('now')
          WHERE id = @id
            AND COALESCE(domain_verified, 0) = 0
            AND COALESCE(featured, 0) = 0
            AND instr(',' || COALESCE(source, '') || ',', ',exclusive,') = 0${supplyTierGuardSql}
            AND COALESCE(provider_deleted, 0) = 0
        `
      const stmt = database.prepare(updateServiceSql)
      for (const m of serviceMutations) {
        const res = stmt.run({
          id: m.service_id,
          status: m.after.status,
          approval_reason: m.after.approval_reason,
          is_template: m.after.is_template,
          janitor_flagged_template: m.after.janitor_flagged_template,
        })
        if (res.changes === 0) {
          throw new JanitorError('TARGET_PROTECTED_OR_DELETED', 409, 'Target service became protected or deleted')
        }
      }
    }

    if (capMutations.length > 0) {
      const upsertCap = database.prepare(`
        INSERT INTO endpoint_capabilities (service_id, capability_slug, confidence, source, updated_at)
        VALUES (@service_id, @capability_slug, @confidence, @source, @updated_at)
        ON CONFLICT(service_id, capability_slug) DO UPDATE SET
          confidence = excluded.confidence,
          source = excluded.source,
          updated_at = excluded.updated_at
        WHERE endpoint_capabilities.source != 'curated'
      `)
      for (const m of capMutations) {
        upsertCap.run(m.after)
      }
    }

    if (edgeMutations.length > 0) {
      const upsertEdge = database.prepare(`
        INSERT INTO fallback_edges (from_service_id, to_service_id, capability_slug, priority, source, updated_at)
        VALUES (@from_service_id, @to_service_id, @capability_slug, @priority, @source, @updated_at)
        ON CONFLICT(from_service_id, to_service_id, capability_slug) DO UPDATE SET
          priority = excluded.priority,
          source = excluded.source,
          updated_at = excluded.updated_at
        WHERE fallback_edges.source != 'curated'
      `)
      for (const m of edgeMutations) {
        upsertEdge.run(m.after)
      }
    }
  })

  try {
    approveTxn.immediate()
  } catch (err) {
    try {
      markUndoLogAborted(batchId, err?.code || err?.message || 'approve_failed', undoOptions)
    } catch {
      // best effort
    }
    throw err
  }

  try {
    markUndoLogCommitted(batchId, undoOptions)
  } catch (undoErr) {
    console.warn(
      `[janitor] SQLite committed proposal ${proposal.id} (batch ${batchId}) but failed to finalize undo log: ${undoErr?.message || undoErr}`
    )
  }

  return {
    ok: true,
    id: proposal.id,
    batch_id: batchId,
    action: proposal.action,
    service_id: proposal.service_id,
    status: 'approved',
  }
}

export function rejectProposal(database, proposalId) {
  const rejectTxn = database.transaction(() => {
    const existing = database.prepare('SELECT id, status FROM janitor_proposals WHERE id = ?').get(proposalId)
    if (!existing) {
      throw new JanitorError('PROPOSAL_NOT_FOUND', 404, 'Proposal not found')
    }
    if (existing.status !== 'pending') {
      throw new JanitorError('PROPOSAL_NOT_PENDING', 409, `Proposal is already ${existing.status}`)
    }
    const res = database.prepare(
      "UPDATE janitor_proposals SET status = 'rejected', reviewed_at = datetime('now') WHERE id = ? AND status = 'pending'"
    ).run(proposalId)
    if (res.changes === 0) {
      throw new JanitorError('PROPOSAL_NOT_PENDING', 409, 'Proposal is no longer pending')
    }
  })

  rejectTxn.immediate()

  return {
    ok: true,
    id: proposalId,
    status: 'rejected',
  }
}

// ─── Generation-Guarded Scheduler ────────────────────────────────────────────

let janitorInitialTimer = null
let janitorIntervalTimer = null
let janitorGeneration = 0

export function stopJanitorScheduler() {
  janitorGeneration += 1
  if (janitorInitialTimer) {
    clearTimeout(janitorInitialTimer)
    janitorInitialTimer = null
  }
  if (janitorIntervalTimer) {
    clearInterval(janitorIntervalTimer)
    janitorIntervalTimer = null
  }
}

export function startJanitorScheduler({
  env = process.env,
  database,
  runExclusiveFn,
  initialDelayMs = DEFAULT_JANITOR_INITIAL_DELAY_MS,
  tickFn = runJanitorTick,
  tickOptions = {},
} = {}) {
  stopJanitorScheduler()
  const config = readJanitorConfig(env)
  if (config.mode === 'off') {
    return { started: false, reason: 'disabled' }
  }

  const delay = parseInitialDelayMs(initialDelayMs, DEFAULT_JANITOR_INITIAL_DELAY_MS)
  const myGen = janitorGeneration

  const runTick = () => {
    if (myGen !== janitorGeneration || shutdownRequested) return
    const execute = (ctx) => tickFn({
      ...tickOptions,
      database,
      env,
      heartbeat: ctx?.heartbeat,
      signal: ctx?.signal,
    })
    const promise = typeof runExclusiveFn === 'function'
      ? runExclusiveFn(JANITOR_JOB_NAME, execute, { database, maxStallMs: config.maxStallMs })
      : Promise.resolve().then(() => execute(undefined))
    Promise.resolve(promise)
      .catch(err => console.error('[janitor] Scheduled tick failed:', err?.message || err))
  }

  janitorInitialTimer = setTimeout(() => {
    janitorInitialTimer = null
    if (myGen !== janitorGeneration || shutdownRequested) return
    runTick()
    if (myGen !== janitorGeneration || shutdownRequested) return
    janitorIntervalTimer = setInterval(() => {
      if (myGen !== janitorGeneration || shutdownRequested) return
      runTick()
    }, config.intervalMs)
    janitorIntervalTimer.unref?.()
  }, delay)
  janitorInitialTimer.unref?.()

  return {
    started: true,
    mode: config.mode,
    batchSize: config.batchSize,
    concurrency: config.concurrency,
    tickBudgetMs: config.tickBudgetMs,
    maxStallMs: config.maxStallMs,
    initialDelayMs: delay,
    intervalMs: config.intervalMs,
  }
}
