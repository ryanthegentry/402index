import { Router } from 'express'
import { randomUUID, randomBytes, createHash } from 'crypto'
import { mcpAllTime, MCP_USER_AGENT_PREDICATE } from '../../services/query-log-rollup.js'
import db, { suppressBazaarUrl, unsuppressBazaarUrl, deleteVecEmbedding } from '../../db.js'
import { notifyVecWorkerDelete } from '../../services/vec-worker.js'
import { extractHostname } from '../../services/url-normalize.js'
import { generateEmbedding } from '../../services/embeddings.js'
import { registerUpsert } from '../../services/service-registration.js'
import {
  readBackupConfig,
  sanitizeBackupText,
  getPublicBackupStatus,
  runBackup as defaultRunBackup,
  runVerify as defaultRunVerify,
  BACKUP_JOB_NAME,
} from '../../services/backup.js'
import { runExclusive, isJobRunning } from '../../services/job-lock.js'
import {
  JANITOR_JOB_NAME,
  JanitorError,
  readJanitorConfig,
  listProposals,
  approveProposal,
  rejectProposal,
} from '../../ops/janitor.js'
import {
  rollbackBatch,
  listUndoBatches,
  isValidBatchId,
  UndoLogError,
} from '../../ops/undo-log.js'
import {
  readOutcomesSyncConfig,
  redactSecrets,
  OUTCOMES_WATERMARK_KEY,
} from '../../services/outcomes-sync.js'

const router = Router()

const DEFAULT_ADMIN_ROUTER_PROXY_TIMEOUT_MS = 8_000
const MAX_ROUTER_PROXY_RESPONSE_BYTES = 256 * 1024 // 256 KiB
const KILL_SWITCH_VK_ID_RE = /^[A-Za-z0-9_-]{1,128}$/

let adminRouterProxyTimeoutMs = DEFAULT_ADMIN_ROUTER_PROXY_TIMEOUT_MS

export function setAdminRouterProxyTimeoutMs(ms) {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('setAdminRouterProxyTimeoutMs is not allowed in production')
  }
  if (!Number.isInteger(ms) || ms < 1) {
    throw new RangeError('timeoutMs must be a positive integer')
  }
  adminRouterProxyTimeoutMs = ms
}

export function resetAdminRouterProxyTimeoutMs() {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('resetAdminRouterProxyTimeoutMs is not allowed in production')
  }
  adminRouterProxyTimeoutMs = DEFAULT_ADMIN_ROUTER_PROXY_TIMEOUT_MS
}

function sanitizeAdminRouterText(input, env = process.env) {
  const source = env || {}
  let text = redactSecrets(input, source.ROUTER_INTERNAL_SECRET || '')
  const extraSecrets = []
  for (const raw of [source.ADMIN_SECRET, source.ROUTER_INTERNAL_SECRET]) {
    if (typeof raw === 'string' && raw.trim().length > 0) {
      extraSecrets.push(raw, raw.trim())
      try {
        extraSecrets.push(encodeURIComponent(raw), encodeURIComponent(raw.trim()))
      } catch {}
    }
  }
  if (typeof source.ROUTER_INTERNAL_URL === 'string' && source.ROUTER_INTERNAL_URL.trim().length > 0) {
    try {
      const parsed = new URL(source.ROUTER_INTERNAL_URL.trim())
      if (parsed.username) extraSecrets.push(parsed.username)
      if (parsed.password) extraSecrets.push(parsed.password)
    } catch {}
  }
  for (const token of Array.from(new Set(extraSecrets)).sort((a, b) => b.length - a.length)) {
    if (token.length > 0) {
      text = text.split(token).join('[REDACTED]')
    }
  }
  return text
}

async function readBoundedResponseText(res, maxBytes = MAX_ROUTER_PROXY_RESPONSE_BYTES) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      const err = new Error('Upstream router response exceeded size limit')
      err.code = 'RESPONSE_TOO_LARGE'
      throw err
    }
    return text
  }

  const reader = res.body.getReader()
  const chunks = []
  let totalBytes = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        try { await reader.cancel() } catch {}
        const err = new Error('Upstream router response exceeded size limit')
        err.code = 'RESPONSE_TOO_LARGE'
        throw err
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
    }
  } finally {
    try { reader.releaseLock() } catch {}
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function callRouterInternal({ method = 'GET', path, body, env = process.env }) {
  const config = readOutcomesSyncConfig(env)
  if (!config.enabled) {
    return {
      ok: false,
      kind: 'unconfigured',
      status: 503,
      error: 'Router internal endpoint is not configured',
    }
  }

  const url = `${config.baseUrl}${path}`
  const headers = {
    Authorization: `Bearer ${config.secret}`,
    Accept: 'application/json',
  }
  const init = {
    method,
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(adminRouterProxyTimeoutMs),
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(body)
  }

  let res
  let rawText
  try {
    res = await fetch(url, init)
    rawText = await readBoundedResponseText(res)
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      return { ok: false, kind: 'timeout', status: 504, error: 'Router request timed out' }
    }
    return {
      ok: false,
      kind: 'upstream',
      status: 502,
      error: sanitizeAdminRouterText(err, env) || 'Router request failed',
    }
  }

  let parsed = null
  if (rawText.trim().length > 0) {
    try {
      parsed = JSON.parse(rawText)
    } catch {
      parsed = null
    }
  }

  if (res.status === 200) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, kind: 'upstream', status: 502, error: 'Invalid JSON response from router' }
    }
    return { ok: true, httpStatus: 200, data: parsed }
  }

  const rawErr = (parsed && typeof parsed.error === 'string' && parsed.error) || rawText || `Router returned HTTP ${res.status}`
  const sanitizedErr = sanitizeAdminRouterText(rawErr, env) || `Router returned HTTP ${res.status}`

  if (res.status === 400) {
    return { ok: false, kind: 'bad_request', status: 400, error: sanitizedErr }
  }

  // Upstream 401/403/404/5xx/etc. MUST NEVER return 401 to the admin UI
  return {
    ok: false,
    kind: 'upstream',
    status: 502,
    error: `Router upstream error (${res.status}): ${sanitizedErr}`,
  }
}

function validateKillSwitchScope(scope) {
  if (typeof scope !== 'string') {
    return { ok: false, error: 'Kill switch scope must be a string' }
  }
  if (scope === '*') return { ok: true, scope: '*' }
  if (scope.startsWith('principal:')) {
    const principal = scope.slice('principal:'.length)
    if (
      principal.length === 0 ||
      principal.length > 256 ||
      principal.trim() !== principal ||
      /[\r\n\t\0]/.test(principal)
    ) {
      return { ok: false, error: 'Invalid principal kill switch scope' }
    }
    return { ok: true, scope }
  }
  if (scope.startsWith('vk:')) {
    const vkId = scope.slice('vk:'.length)
    if (!KILL_SWITCH_VK_ID_RE.test(vkId) || vkId.startsWith('402r_')) {
      return { ok: false, error: 'Invalid vk kill switch scope' }
    }
    return { ok: true, scope }
  }
  return { ok: false, error: 'Kill switch scope must be "*", "principal:<p>", or "vk:<id>"' }
}

let adminBackupRunners = {
  runBackup: defaultRunBackup,
  runVerify: defaultRunVerify,
}

export function setAdminBackupRunners({ runBackup, runVerify } = {}) {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('setAdminBackupRunners is not allowed in production')
  }
  if (typeof runBackup === 'function') adminBackupRunners.runBackup = runBackup
  if (typeof runVerify === 'function') adminBackupRunners.runVerify = runVerify
}

export function resetAdminBackupRunners() {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('resetAdminBackupRunners is not allowed in production')
  }
  adminBackupRunners = {
    runBackup: defaultRunBackup,
    runVerify: defaultRunVerify,
  }
}

const stmts = {}
function stmt(key, sql) {
  if (!stmts[key]) stmts[key] = db.prepare(sql)
  return stmts[key]
}

// ─── Admin Endpoints ──────────────────────────────────────────────────────────

const ADMIN_COLUMNS = `id, name, url, status, protocol, provider, category,
  price_sats, payment_asset, payment_network, contact_email,
  health_status, verified, domain_verified, approval_reason, registered_at`

const getPending = () => stmt('getPending', "SELECT * FROM services WHERE status = 'pending' ORDER BY registered_at DESC")

const getRecent = () => stmt('getRecent', `
  SELECT ${ADMIN_COLUMNS} FROM services ORDER BY registered_at DESC LIMIT @limit
`)

const searchServices = () => stmt('searchServices', `
  SELECT ${ADMIN_COLUMNS} FROM services
  WHERE (name LIKE @q ESCAPE '\\' OR url LIKE @q ESCAPE '\\' OR provider LIKE @q ESCAPE '\\' OR category LIKE @q ESCAPE '\\')
  ORDER BY registered_at DESC
  LIMIT @limit
`)

const deleteServiceTxn = db.transaction((id) => {
  const svc = db.prepare('SELECT url FROM services WHERE id = ?').get(id)
  if (!svc) return { changes: 0, url: null }
  db.prepare('DELETE FROM health_checks WHERE service_id = ?').run(id)
  db.prepare('DELETE FROM service_embeddings WHERE service_id = ?').run(id)
  deleteVecEmbedding(id, db, { notifyWorker: false })
  const hasJanitorProposals = Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'janitor_proposals'"
  ).get())
  if (hasJanitorProposals) {
    db.prepare('DELETE FROM janitor_proposals WHERE service_id = ?').run(id)
  }
  const result = db.prepare('DELETE FROM services WHERE id = ?').run(id)
  if (result.changes > 0 && svc.url) {
    suppressBazaarUrl(svc.url, 'admin-deleted')
  }
  return { changes: result.changes, url: svc.url }
})

const approveService = () => stmt('approveService', `
  UPDATE services SET status = 'active', approval_reason = 'admin-manual', updated_at = datetime('now') WHERE id = @id AND status = 'pending'
`)

const rejectService = () => stmt('rejectService', `
  UPDATE services SET status = 'rejected', updated_at = datetime('now') WHERE id = @id AND status = 'pending'
`)

router.get('/admin/pending', (req, res) => {
  const services = getPending().all()
  res.json({ services, total: services.length })
})

router.get('/admin/recent', (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 20, 100)
  const services = getRecent().all({ limit })
  res.json({ services, total: services.length })
})

router.get('/admin/search', (req, res) => {
  const q = (req.query.q || '').trim()
  if (!q) {
    return res.status(400).json({ error: 'q param is required' })
  }
  const limit = Math.min(parseInt(req.query.limit) || 20, 100)
  const escaped = q.replace(/[%_\\]/g, '\\$&')
  const services = searchServices().all({ q: `%${escaped}%`, limit })
  res.json({ services, total: services.length })
})

router.delete('/admin/services/:id', (req, res) => {
  try {
    const result = deleteServiceTxn(req.params.id)
    if (result.changes === 0) {
      return res.status(404).json({ error: 'No service with that ID' })
    }
    notifyVecWorkerDelete(db, req.params.id)
    res.json({ deleted: true, id: req.params.id, suppressed: Boolean(result.url) })
  } catch (err) {
    console.error('[admin] Delete failed:', err.message)
    res.status(500).json({ error: 'Failed to delete service' })
  }
})

router.post('/admin/approve/:id', (req, res) => {
  const result = approveService().run({ id: req.params.id })
  if (result.changes === 0) {
    return res.status(404).json({ error: 'No pending service with that ID' })
  }
  setImmediate(() => generateEmbedding(req.params.id).catch(() => {}))
  res.json({ message: 'Service approved', id: req.params.id })
})

router.post('/admin/reject/:id', (req, res) => {
  const result = rejectService().run({ id: req.params.id })
  if (result.changes === 0) {
    return res.status(404).json({ error: 'No pending service with that ID' })
  }
  deleteVecEmbedding(req.params.id)
  res.json({ message: 'Service rejected', id: req.params.id })
})

// POST /admin/services/:id/restore — Restore a soft-deleted service (admin only)
router.post('/admin/services/:id/restore', (req, res) => {
  const service = db.prepare('SELECT * FROM services WHERE id = ? AND provider_deleted = 1').get(req.params.id)
  if (!service) {
    return res.status(404).json({ error: 'No soft-deleted service with that ID' })
  }
  db.prepare(
    "UPDATE services SET provider_deleted = 0, deleted_at = NULL, updated_at = datetime('now') WHERE id = ?"
  ).run(req.params.id)
  unsuppressBazaarUrl(service.url)
  setImmediate(() => generateEmbedding(req.params.id).catch(() => {}))
  console.log(`[admin/restore] RESTORED: service=${req.params.id} name=${service.name}`)
  res.json({ restored: true, id: req.params.id, name: service.name })
})

// POST /admin/services/:id/probe-status — Toggle probe_status for unprobeable gateways (#236)
router.post('/admin/services/:id/probe-status', (req, res) => {
  const { probe_status } = req.body || {}
  if (!probe_status || !['probeable', 'unprobeable'].includes(probe_status)) {
    return res.status(400).json({ error: "probe_status must be 'probeable' or 'unprobeable'" })
  }
  const service = db.prepare('SELECT id, name, probe_status FROM services WHERE id = ?').get(req.params.id)
  if (!service) {
    return res.status(404).json({ error: 'Service not found' })
  }
  const oldStatus = service.probe_status || 'probeable'
  if (probe_status === 'unprobeable') {
    // Reset stale health metrics when marking unprobeable
    db.prepare(`
      UPDATE services SET
        probe_status = 'unprobeable',
        health_status = 'unknown',
        consecutive_failures = 0,
        uptime_30d = NULL,
        latency_p50_ms = NULL,
        reliability_score = NULL,
        updated_at = datetime('now')
      WHERE id = ?
    `).run(req.params.id)
  } else {
    db.prepare("UPDATE services SET probe_status = 'probeable', updated_at = datetime('now') WHERE id = ?").run(req.params.id)
  }
  console.log(`[admin/probe-status] ${service.name}: ${oldStatus} → ${probe_status}`)
  res.json({ id: req.params.id, probe_status, previous: oldStatus })
})

// ─── Admin Domain Verification Funnel ─────────────────────────────────────

router.get('/admin/domains', (req, res) => {
  const domains = db.prepare(`
    SELECT dc.*,
      (SELECT COUNT(*) FROM services s
       WHERE s.hostname = dc.domain
         AND (s.status = 'active' OR s.status IS NULL)
         AND (s.provider_deleted = 0 OR s.provider_deleted IS NULL)) as endpoint_count
    FROM domain_claims dc
    ORDER BY COALESCE(dc.verified_at, dc.claimed_at) DESC
  `).all()
  res.json({ domains, total: domains.length })
})

// ─── Admin Domain Token Reset ─────────────────────────────────────────────

router.post('/admin/domains/:domain/reset', (req, res) => {
  const domain = (req.params.domain || '').trim().toLowerCase()
  if (!domain) return res.status(400).json({ error: 'domain param is required' })

  const claim = db.prepare('SELECT * FROM domain_claims WHERE domain = ?').get(domain)
  if (!claim) return res.status(404).json({ error: 'No claim found for this domain' })

  const token = randomBytes(32).toString('hex')
  const hash = createHash('sha256').update(token).digest('hex')
  const expiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000)
    .toISOString().replace('T', ' ').slice(0, 19)

  db.prepare(
    `UPDATE domain_claims SET verification_token = ?, token_hashed = 1, status = 'pending',
     expires_at = ?, verified_at = NULL WHERE domain = ?`
  ).run(hash, expiresAt, domain)

  console.log(`[admin/domain-reset] RESET: domain=${domain} old_status=${claim.status}`)

  res.json({
    reset: true,
    domain,
    new_status: 'pending',
    expires_at: expiresAt,
    verification_token: token,
    verification_hash: hash,
    verification_url: `https://${domain}/.well-known/402index-verify.txt`,
    instructions: 'Send the token to the provider. They must place the hash at the verification URL, then call POST /api/v1/claim/verify.',
  })
})

// ─── Admin Failed Registrations ──────────────────────────────────────────

router.get('/admin/failed-registrations', (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 50, 200)
  const attempts = db.prepare(
    'SELECT * FROM registration_attempts ORDER BY attempted_at DESC LIMIT ?'
  ).all(limit)
  const total = db.prepare('SELECT COUNT(*) as c FROM registration_attempts').get().c
  res.json({ attempts, total })
})

// ─── Admin Traffic Dashboard ──────────────────────────────────────────────

router.get('/admin/traffic', (req, res) => {
  const today = db.prepare(
    `SELECT COUNT(*) as c FROM query_log WHERE timestamp > date('now')`
  ).get().c

  const week = db.prepare(
    `SELECT COUNT(*) as c FROM query_log WHERE timestamp > datetime('now', '-7 days')`
  ).get().c

  const uniqueAgentsToday = db.prepare(
    `SELECT COUNT(DISTINCT user_agent) as c FROM query_log WHERE timestamp > date('now')`
  ).get().c

  const mcpToday = db.prepare(
    `SELECT COUNT(*) as c FROM query_log WHERE timestamp > date('now') AND ${MCP_USER_AGENT_PREDICATE}`
  ).get().c

  const hourly = db.prepare(
    `SELECT strftime('%Y-%m-%d %H:00', timestamp) as hour,
            COUNT(*) as total,
            SUM(CASE WHEN ${MCP_USER_AGENT_PREDICATE} THEN 1 ELSE 0 END) as mcp_count
     FROM query_log
     WHERE timestamp > datetime('now', '-24 hours')
     GROUP BY hour
     ORDER BY hour`
  ).all()

  const topSearches = db.prepare(
    `SELECT query_text, COUNT(*) as count
     FROM query_log
     WHERE query_text IS NOT NULL AND query_text != ''
       AND timestamp > datetime('now', '-7 days')
     GROUP BY query_text
     ORDER BY count DESC
     LIMIT 20`
  ).all()

  const topAgents = db.prepare(
    `SELECT user_agent, COUNT(*) as count
     FROM query_log
     WHERE timestamp > datetime('now', '-7 days')
     GROUP BY user_agent
     ORDER BY count DESC
     LIMIT 15`
  ).all()

  const zeroResults = db.prepare(
    `SELECT query_text, filters, COUNT(*) as count
     FROM query_log
     WHERE result_count = 0
       AND query_text IS NOT NULL AND query_text != ''
       AND timestamp > datetime('now', '-7 days')
     GROUP BY query_text
     ORDER BY count DESC
     LIMIT 10`
  ).all()

  // Raw rows are kept 30 days; older ones live in query_log_daily (see query-log-rollup.js).
  const mcpSummary = mcpAllTime(db)

  res.json({
    summary: { today, week, uniqueAgentsToday, mcpToday },
    hourly,
    topSearches,
    topAgents,
    zeroResults,
    mcpSummary,
  })
})

// ─── Protocol Changes ──────────────────────────────────────────────────────

const getProtocolChanges = () => stmt('getProtocolChanges',
  'SELECT * FROM protocol_changes WHERE status = @status ORDER BY last_detected_at DESC'
)

const getAllProtocolChanges = () => stmt('getAllProtocolChanges',
  'SELECT * FROM protocol_changes ORDER BY last_detected_at DESC'
)

router.get('/admin/protocol-changes', (req, res) => {
  const status = req.query.status
  if (status === 'all') {
    const changes = getAllProtocolChanges().all()
    return res.json({ changes, total: changes.length })
  }
  const changes = getProtocolChanges().all({ status: status || 'pending' })
  res.json({ changes, total: changes.length })
})

router.post('/admin/protocol-changes/:id/approve', (req, res) => {
  const pc = db.prepare('SELECT * FROM protocol_changes WHERE id = ?').get(req.params.id)
  if (!pc) {
    return res.status(404).json({ error: 'Protocol change not found' })
  }
  if (pc.type !== 'addition') {
    return res.status(400).json({ error: 'Only addition type can be approved' })
  }
  if (pc.status === 'approved') {
    return res.status(409).json({ error: 'Already approved' })
  }
  if (pc.status === 'dismissed') {
    return res.status(409).json({ error: 'Already dismissed' })
  }

  // Read the triggering service to copy fields
  const originalService = db.prepare('SELECT * FROM services WHERE id = ?').get(pc.service_id)
  if (!originalService) {
    return res.status(404).json({ error: 'Triggering service not found' })
  }

  // Conflict guard: check if an active sibling already exists at (url, detected_protocol)
  const existingSibling = db.prepare(
    "SELECT id FROM services WHERE url = ? AND protocol = ? AND status = 'active' AND (provider_deleted = 0 OR provider_deleted IS NULL)"
  ).get(pc.url, pc.detected_protocol)
  if (existingSibling) {
    return res.status(409).json({ error: 'Sibling service already exists', existing_service_id: existingSibling.id })
  }

  // Create sibling via registerUpsert with null pricing
  const newId = randomUUID()
  const bonusParams = {
    id: newId,
    name: `${originalService.name} (${pc.detected_protocol})`,
    description: originalService.description || null,
    url: pc.url,
    protocol: pc.detected_protocol,
    price_sats: null,
    price_usd: null,
    payment_asset: null,
    payment_network: null,
    category: originalService.category || 'uncategorized',
    provider: originalService.provider || null,
    contact_email: originalService.contact_email || pc.contact_email || null,
    http_method: originalService.http_method || 'GET',
    probe_body: originalService.probe_body || null,
    hostname: extractHostname(pc.url),
  }

  const newService = registerUpsert().get(bonusParams)

  // Set to active with admin-protocol-change approval reason and correct source
  db.prepare(
    "UPDATE services SET status = 'active', approval_reason = 'admin-protocol-change', source = 'protocol-change', updated_at = datetime('now') WHERE id = ?"
  ).run(newService.id)

  // Update protocol_changes row
  db.prepare(
    "UPDATE protocol_changes SET status = 'approved', reviewed_at = datetime('now'), created_service_id = ? WHERE id = ?"
  ).run(newService.id, pc.id)

  // Schedule embedding after promotion to active (covers both new rows and promoted conflict rows)
  setImmediate(() => generateEmbedding(newService.id).catch(() => {}))

  res.json({ message: 'Protocol change approved', id: pc.id, created_service_id: newService.id })
})

router.post('/admin/protocol-changes/:id/dismiss', (req, res) => {
  const result = db.prepare(
    "UPDATE protocol_changes SET status = 'dismissed', reviewed_at = datetime('now') WHERE id = ? AND status = 'pending'"
  ).run(req.params.id)
  if (result.changes === 0) {
    return res.status(404).json({ error: 'No pending protocol change with that ID' })
  }
  res.json({ message: 'Protocol change dismissed', id: req.params.id })
})

router.post('/admin/vacuum', (req, res) => {
  try {
    const before = db.pragma('page_count', { simple: true }) * db.pragma('page_size', { simple: true })
    db.exec('VACUUM')
    const after = db.pragma('page_count', { simple: true }) * db.pragma('page_size', { simple: true })
    const freed = before - after
    res.json({
      message: 'VACUUM complete',
      before_bytes: before,
      after_bytes: after,
      freed_bytes: freed,
      freed_mb: (freed / 1024 / 1024).toFixed(1),
    })
  } catch (err) {
    res.status(500).json({ error: `VACUUM failed: ${err.message}` })
  }
})

router.get('/admin/backup/status', (_req, res) => {
  res.set('Cache-Control', 'no-store')
  res.json({
    ok: true,
    backup: getPublicBackupStatus(),
  })
})

router.post('/admin/backup', async (_req, res) => {
  const config = readBackupConfig(process.env)
  if (!config.enabled) {
    return res.status(503).json({ ok: false, error: 'Backup is disabled' })
  }
  if (!config.configured) {
    return res.status(503).json({ ok: false, error: 'Backup enabled but not configured' })
  }
  if (isJobRunning(BACKUP_JOB_NAME)) {
    return res.status(409).json({ ok: false, error: 'Backup or verification job already in progress' })
  }

  try {
    const result = await adminBackupRunners.runBackup()
    if (res.headersSent || res.writableEnded) return
    if (result?.skipped) {
      if (result.reason === 'disabled') {
        return res.status(503).json({ ok: false, error: 'Backup is disabled' })
      }
      return res.status(409).json({ ok: false, error: 'Backup or verification job already in progress' })
    }
    if (!result?.ok) {
      const error = sanitizeBackupText(result?.error || 'Backup failed', process.env)
      return res.status(500).json({ ok: false, error })
    }
    res.json({
      ok: true,
      snapshot_id: result.snapshotId ?? null,
      bytes: result.bytes ?? null,
      lock_ms: result.lockHeldMs ?? null,
      duration_ms: result.durationMs ?? null,
      backup: getPublicBackupStatus(),
    })
  } catch (err) {
    if (res.headersSent || res.writableEnded) return
    const error = sanitizeBackupText(err?.message || String(err), process.env)
    res.status(500).json({ ok: false, error })
  }
})

router.post('/admin/backup/verify', async (_req, res) => {
  const config = readBackupConfig(process.env)
  if (!config.enabled) {
    return res.status(503).json({ ok: false, error: 'Backup is disabled' })
  }
  if (!config.configured) {
    return res.status(503).json({ ok: false, error: 'Backup enabled but not configured' })
  }
  if (isJobRunning(BACKUP_JOB_NAME)) {
    return res.status(409).json({ ok: false, error: 'Backup or verification job already in progress' })
  }

  try {
    const result = await adminBackupRunners.runVerify()
    if (res.headersSent || res.writableEnded) return
    if (result?.skipped) {
      if (result.reason === 'disabled') {
        return res.status(503).json({ ok: false, error: 'Backup is disabled' })
      }
      return res.status(409).json({ ok: false, error: 'Backup or verification job already in progress' })
    }
    if (!result?.ok) {
      const error = sanitizeBackupText(result?.error || 'Backup verification failed', process.env)
      return res.status(500).json({ ok: false, error })
    }
    res.json({
      ok: true,
      snapshot_count: result.snapshotCount ?? null,
      duration_ms: result.durationMs ?? null,
      backup: getPublicBackupStatus(),
    })
  } catch (err) {
    if (res.headersSent || res.writableEnded) return
    const error = sanitizeBackupText(err?.message || String(err), process.env)
    res.status(500).json({ ok: false, error })
  }
})

// ─── Admin Loss Ledger & Merkle Receipts ─────────────────────────────────────

function emptyReceipts(status, degraded, error = null) {
  return {
    status,
    enabled: false,
    degraded,
    error,
    count: 0,
    latest_seq: null,
    tree_root: null,
    public_key_id: null,
    recent_receipts: [],
  }
}

router.get('/admin/loss-ledger', async (req, res) => {
  res.set('Cache-Control', 'no-store')

  let windowDays = null
  const rawDays = req.query.days
  if (rawDays !== undefined && rawDays !== 'all') {
    if (typeof rawDays !== 'string' || !/^\d+$/.test(rawDays)) {
      return res.status(400).json({ ok: false, error: 'days must be an integer between 1 and 365, or "all"' })
    }
    const parsedDays = Number(rawDays)
    if (!Number.isSafeInteger(parsedDays) || parsedDays < 1 || parsedDays > 365) {
      return res.status(400).json({ ok: false, error: 'days must be an integer between 1 and 365, or "all"' })
    }
    windowDays = parsedDays
  }

  const whereClause = windowDays !== null
    ? "WHERE resolved_at >= datetime('now', '-' || @days || ' days')"
    : ''
  const whereClauseAliased = windowDays !== null
    ? "WHERE ro.resolved_at >= datetime('now', '-' || @days || ' days')"
    : ''
  const params = windowDays !== null ? { days: windowDays } : {}

  const agg = db.prepare(`
    SELECT
      COUNT(*) AS total_outcomes,
      COALESCE(SUM(CASE WHEN delivered = 1 THEN 1 ELSE 0 END), 0) AS delivered_count,
      COALESCE(SUM(CASE WHEN delivered = 0 THEN 1 ELSE 0 END), 0) AS failed_count,
      COALESCE(SUM(CASE WHEN delivered = 1 THEN COALESCE(charged_usd, 0) ELSE 0 END), 0) AS settled_usd,
      COALESCE(SUM(COALESCE(settled_sats, 0)), 0) AS settled_sats,
      COALESCE(SUM(CASE WHEN delivered = 0 THEN COALESCE(loss_sats, 0) ELSE 0 END), 0) AS absorbed_loss_sats,
      COALESCE(SUM(
        CASE
          WHEN delivered = 1 THEN COALESCE(settled_sats, 0)
          ELSE MAX(COALESCE(settled_sats, 0), COALESCE(loss_sats, 0))
        END
      ), 0) AS loss_rate_denom
    FROM router_outcomes
    ${whereClause}
  `).get(params)

  const absorbedLossSats = Number(agg?.absorbed_loss_sats || 0)
  const lossRateDenom = Number(agg?.loss_rate_denom || 0)
  const lossRate = lossRateDenom > 0 ? Number((absorbedLossSats / lossRateDenom).toFixed(6)) : 0

  const summary = {
    total_outcomes: Number(agg?.total_outcomes || 0),
    delivered_count: Number(agg?.delivered_count || 0),
    failed_count: Number(agg?.failed_count || 0),
    settled_usd: Number(Number(agg?.settled_usd || 0).toFixed(6)),
    settled_sats: Number(agg?.settled_sats || 0),
    absorbed_loss_sats: absorbedLossSats,
    loss_rate: lossRate,
  }

  const syncRow = db.prepare('SELECT value, updated_at FROM sync_state WHERE key = ?').get(OUTCOMES_WATERMARK_KEY)
  let sinceSeq = 0
  if (syncRow && syncRow.value !== undefined && syncRow.value !== null) {
    const trimmed = String(syncRow.value).trim()
    if (/^\d+$/.test(trimmed)) {
      const parsedSeq = Number(trimmed)
      if (Number.isSafeInteger(parsedSeq) && parsedSeq >= 0) {
        sinceSeq = parsedSeq
      }
    }
  }
  const sync = {
    since_seq: sinceSeq,
    last_synced_at: syncRow?.updated_at ?? null,
  }

  const byRouteRows = db.prepare(`
    SELECT
      COALESCE(NULLIF(TRIM(route), ''), '(unknown)') AS route,
      COUNT(*) AS total,
      COALESCE(SUM(CASE WHEN delivered = 1 THEN 1 ELSE 0 END), 0) AS delivered,
      COALESCE(SUM(CASE WHEN delivered = 0 THEN 1 ELSE 0 END), 0) AS failed,
      COALESCE(SUM(CASE WHEN delivered = 0 THEN COALESCE(loss_sats, 0) ELSE 0 END), 0) AS loss_sats,
      COALESCE(SUM(COALESCE(settled_sats, 0)), 0) AS settled_sats,
      COALESCE(SUM(CASE WHEN delivered = 1 THEN COALESCE(charged_usd, 0) ELSE 0 END), 0) AS settled_usd
    FROM router_outcomes
    ${whereClause}
    GROUP BY COALESCE(NULLIF(TRIM(route), ''), '(unknown)')
    HAVING failed > 0 OR loss_sats > 0
    ORDER BY loss_sats DESC, failed DESC, route ASC
    LIMIT 50
  `).all(params)

  const by_route = byRouteRows.map((row) => ({
    route: row.route,
    total: Number(row.total || 0),
    delivered: Number(row.delivered || 0),
    failed: Number(row.failed || 0),
    loss_sats: Number(row.loss_sats || 0),
    settled_sats: Number(row.settled_sats || 0),
    settled_usd: Number(Number(row.settled_usd || 0).toFixed(6)),
  }))

  const byServiceRows = db.prepare(`
    SELECT
      COALESCE(NULLIF(TRIM(ro.service_id), ''), '(unknown)') AS service_id,
      MAX(s.name) AS service_name,
      COUNT(*) AS total,
      COALESCE(SUM(CASE WHEN ro.delivered = 1 THEN 1 ELSE 0 END), 0) AS delivered,
      COALESCE(SUM(CASE WHEN ro.delivered = 0 THEN 1 ELSE 0 END), 0) AS failed,
      COALESCE(SUM(CASE WHEN ro.delivered = 0 THEN COALESCE(ro.loss_sats, 0) ELSE 0 END), 0) AS loss_sats,
      COALESCE(SUM(COALESCE(ro.settled_sats, 0)), 0) AS settled_sats,
      COALESCE(SUM(CASE WHEN ro.delivered = 1 THEN COALESCE(ro.charged_usd, 0) ELSE 0 END), 0) AS settled_usd
    FROM router_outcomes ro
    LEFT JOIN services s ON s.id = ro.service_id
    ${whereClauseAliased}
    GROUP BY COALESCE(NULLIF(TRIM(ro.service_id), ''), '(unknown)')
    HAVING failed > 0 OR loss_sats > 0
    ORDER BY loss_sats DESC, failed DESC, service_id ASC
    LIMIT 50
  `).all(params)

  const by_service = byServiceRows.map((row) => ({
    service_id: row.service_id,
    service_name: row.service_name ?? null,
    total: Number(row.total || 0),
    delivered: Number(row.delivered || 0),
    failed: Number(row.failed || 0),
    loss_sats: Number(row.loss_sats || 0),
    settled_sats: Number(row.settled_sats || 0),
    settled_usd: Number(Number(row.settled_usd || 0).toFixed(6)),
  }))

  let receipts
  const upstream = await callRouterInternal({ method: 'GET', path: '/internal/receipts/root', env: process.env })
  if (res.headersSent || res.writableEnded) return

  if (!upstream.ok) {
    if (upstream.kind === 'unconfigured') {
      receipts = emptyReceipts('unconfigured', true, 'Router internal endpoint is not configured')
    } else {
      receipts = emptyReceipts('degraded', true, upstream.error)
    }
  } else if (upstream.data.enabled === false) {
    receipts = emptyReceipts('disabled', false, null)
  } else if (upstream.data.enabled === true) {
    receipts = {
      status: 'active',
      enabled: true,
      degraded: false,
      error: null,
      count: Number.isSafeInteger(upstream.data.count) ? upstream.data.count : 0,
      latest_seq: Number.isSafeInteger(upstream.data.latest_seq) ? upstream.data.latest_seq : null,
      tree_root: typeof upstream.data.tree_root === 'string' ? upstream.data.tree_root : null,
      public_key_id: typeof upstream.data.public_key_id === 'string' ? upstream.data.public_key_id : null,
      recent_receipts: Array.isArray(upstream.data.recent_receipts) ? upstream.data.recent_receipts : [],
    }
  } else {
    receipts = emptyReceipts('degraded', true, 'Invalid receipts payload from router')
  }

  res.json({
    ok: true,
    window_days: windowDays,
    summary,
    sync,
    by_route,
    by_service,
    receipts,
  })
})

// ─── Admin Instant Router Kill Switches ──────────────────────────────────────

router.get('/admin/kill-switch', async (req, res) => {
  res.set('Cache-Control', 'no-store')

  let querySuffix = ''
  const includeInactive = req.query.include_inactive
  if (includeInactive !== undefined) {
    if (includeInactive === 'true') {
      querySuffix = '?include_inactive=true'
    } else if (includeInactive === 'false') {
      querySuffix = '?include_inactive=false'
    } else {
      return res.status(400).json({ ok: false, error: 'include_inactive must be "true" or "false"' })
    }
  }

  const upstream = await callRouterInternal({
    method: 'GET',
    path: `/internal/kill-switch${querySuffix}`,
    env: process.env,
  })
  if (res.headersSent || res.writableEnded) return

  if (!upstream.ok) {
    return res.status(upstream.status).json({ ok: false, error: upstream.error })
  }
  if (!Array.isArray(upstream.data.kill_switches)) {
    return res.status(502).json({ ok: false, error: 'Invalid kill-switch list from router' })
  }
  res.json({
    ok: true,
    kill_switches: upstream.data.kill_switches,
  })
})

router.post('/admin/kill-switch', async (req, res) => {
  res.set('Cache-Control', 'no-store')

  const config = readOutcomesSyncConfig(process.env)
  if (!config.enabled) {
    return res.status(503).json({ ok: false, error: 'Router internal endpoint is not configured' })
  }

  const body = req.body
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({ ok: false, error: 'Request body must be a JSON object' })
  }

  const scopeCheck = validateKillSwitchScope(body.scope)
  if (!scopeCheck.ok) {
    return res.status(400).json({ ok: false, error: scopeCheck.error })
  }
  if (typeof body.active !== 'boolean') {
    return res.status(400).json({ ok: false, error: 'active must be a boolean' })
  }
  if (body.reason !== undefined && body.reason !== null && (typeof body.reason !== 'string' || body.reason.length > 500)) {
    return res.status(400).json({ ok: false, error: 'reason must be a string <= 500 chars' })
  }

  const forwardPayload = {
    scope: scopeCheck.scope,
    active: body.active,
    reason: typeof body.reason === 'string' ? body.reason : null,
    actor: 'admin-ui',
  }

  const upstream = await callRouterInternal({
    method: 'POST',
    path: '/internal/kill-switch',
    body: forwardPayload,
    env: process.env,
  })
  if (res.headersSent || res.writableEnded) return

  if (!upstream.ok) {
    return res.status(upstream.status).json({ ok: false, error: upstream.error })
  }
  if (!upstream.data.kill_switch || typeof upstream.data.kill_switch !== 'object' || Array.isArray(upstream.data.kill_switch)) {
    return res.status(502).json({ ok: false, error: 'Invalid kill-switch record from router' })
  }
  res.json({
    ok: true,
    kill_switch: upstream.data.kill_switch,
  })
})

// ─── Admin Janitor Rollback & Proposal Review ───────────────────────────────

router.get('/admin/janitor/batches', (req, res) => {
  res.set('Cache-Control', 'no-store')

  let limit = 50
  if (req.query.limit !== undefined) {
    if (typeof req.query.limit !== 'string' || !/^\d+$/.test(req.query.limit.trim())) {
      return res.status(400).json({ ok: false, error: 'limit must be a positive integer' })
    }
    const parsed = Number(req.query.limit.trim())
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      return res.status(400).json({ ok: false, error: 'limit must be a positive integer' })
    }
    limit = Math.min(200, parsed)
  }

  const config = readJanitorConfig(process.env)
  try {
    const result = listUndoBatches({ undoDir: config.undoDir, limit, env: process.env })
    res.json({
      ok: true,
      batches: result.batches,
      total: result.total,
      limit: result.limit,
    })
  } catch (err) {
    if (err instanceof UndoLogError) {
      return res.status(err.statusCode).json({ ok: false, error: err.message })
    }
    res.status(500).json({ ok: false, error: 'Failed to list janitor batches' })
  }
})

router.post('/admin/janitor/rollback/:batchId', async (req, res) => {
  const batchId = req.params.batchId
  if (!isValidBatchId(batchId)) {
    return res.status(400).json({ ok: false, error: 'Invalid batchId format' })
  }
  if (isJobRunning(JANITOR_JOB_NAME)) {
    return res.status(409).json({ ok: false, error: 'Janitor job already in progress' })
  }

  const config = readJanitorConfig(process.env)
  try {
    const result = await runExclusive(
      JANITOR_JOB_NAME,
      () => rollbackBatch(batchId, db, { undoDir: config.undoDir, env: process.env }),
      { database: db }
    )
    if (res.headersSent || res.writableEnded) return
    if (result?.skipped) {
      return res.status(409).json({ ok: false, error: 'Janitor job already in progress' })
    }
    res.json({
      ok: true,
      batch_id: result.batch_id,
      restored: result.restored,
      skipped_protected: result.skipped_protected,
    })
  } catch (err) {
    if (res.headersSent || res.writableEnded) return
    if (err instanceof UndoLogError) {
      return res.status(err.statusCode).json({ ok: false, error: err.message })
    }
    res.status(500).json({ ok: false, error: 'Rollback failed' })
  }
})

router.get('/admin/janitor/proposals', (req, res) => {
  try {
    const result = listProposals(db, {
      status: req.query.status,
      limit: req.query.limit,
      offset: req.query.offset,
    })
    res.json(result)
  } catch (err) {
    if (err instanceof JanitorError) {
      return res.status(err.statusCode).json({ error: err.message })
    }
    res.status(500).json({ error: 'Failed to list janitor proposals' })
  }
})

router.post('/admin/janitor/proposals/:id/approve', async (req, res) => {
  if (isJobRunning(JANITOR_JOB_NAME)) {
    return res.status(409).json({ ok: false, error: 'Janitor job already in progress' })
  }

  const config = readJanitorConfig(process.env)
  try {
    const result = await runExclusive(
      JANITOR_JOB_NAME,
      () => approveProposal(db, req.params.id, {
        undoDir: config.undoDir,
        maxFiles: config.undoMaxFiles,
        env: process.env,
      }),
      { database: db }
    )
    if (!result?.skipped && result?.ok && result.action === 'approve_service' && result.service_id) {
      setImmediate(() => generateEmbedding(result.service_id).catch(() => {}))
    }
    if (res.headersSent || res.writableEnded) return
    if (result?.skipped) {
      return res.status(409).json({ ok: false, error: 'Janitor job already in progress' })
    }
    res.json(result)
  } catch (err) {
    if (res.headersSent || res.writableEnded) return
    if (err instanceof JanitorError || err instanceof UndoLogError) {
      return res.status(err.statusCode).json({ ok: false, error: err.message })
    }
    res.status(500).json({ ok: false, error: 'Failed to approve proposal' })
  }
})

router.post('/admin/janitor/proposals/:id/reject', (req, res) => {
  try {
    const result = rejectProposal(db, req.params.id)
    res.json(result)
  } catch (err) {
    if (err instanceof JanitorError) {
      return res.status(err.statusCode).json({ ok: false, error: err.message })
    }
    res.status(500).json({ ok: false, error: 'Failed to reject proposal' })
  }
})

export default router
