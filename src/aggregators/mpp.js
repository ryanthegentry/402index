import db, { hasVecIndex } from '../db.js'
import { normalizeMppEndpoint } from './mpp-utils.js'
import { normalizeUrl, extractHostname } from '../services/url-normalize.js'
import { generateEmbedding } from '../services/embeddings.js'
import { notifyVecWorkerDeleteBatch } from '../services/vec-worker.js'
import { writeInBatches, yieldToEventLoop } from '../util/batch-writes.js'
import { recordAggregatorSuccess, recordAggregatorFailure } from './watchdog.js'

const MPP_API = 'https://mpp.dev/api/services'
const VEC_DELETE_BATCH_SIZE = 500

const stmts = {}
function stmt(key, sql) {
  if (!stmts[key]) stmts[key] = db.prepare(sql)
  return stmts[key]
}

// (a) Reactivation fix: removed WHERE guard, added provider_deleted=0 + conditional approval_reason.
// Source-merge fix: use instr() exact token match instead of LIKE '%mpp%' (which falsely matches 'mppscan').
const upsertEndpoint = () => stmt('mppUpsert', `
  INSERT INTO services (id, name, description, url, protocol, price_usd, payment_asset, payment_network, category, provider, source, source_id, http_method, probe_body, hostname)
  VALUES (@id, @name, @description, @url, 'MPP', @price_usd, @payment_asset, @payment_network, @category, @provider, 'mpp', @source_id, @http_method, @probe_body, @hostname)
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
      WHEN services.source = 'mpp' THEN services.source
      WHEN instr(',' || services.source || ',', ',mpp,') > 0 THEN services.source
      ELSE services.source || ',mpp'
    END,
    provider_deleted = 0,
    approval_reason = CASE WHEN services.provider_deleted = 1 THEN 'mpp-relisted' ELSE services.approval_reason END,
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
            WHEN services.source = 'mpp' THEN services.source
            WHEN instr(',' || services.source || ',', ',mpp,') > 0 THEN services.source
            ELSE services.source || ',mpp'
          END
        )
        OR services.provider_deleted = 1
      THEN datetime('now')
      ELSE services.updated_at
    END
  RETURNING *
`)

// (a) findExisting excludes soft-deleted rows so reappearing rows count as "new"
const findExisting = () => stmt('mppFindExisting', "SELECT id FROM services WHERE url = ? AND protocol = 'MPP' AND (provider_deleted = 0 OR provider_deleted IS NULL)")

// (b) Sweep helpers — temp-table approach to avoid SQLITE_LIMIT_VARIABLE_NUMBER
const createSeenTable = () => stmt('mppCreateSeen', 'CREATE TEMP TABLE IF NOT EXISTS mpp_seen_urls (url TEXT PRIMARY KEY)')
const clearSeenTable = () => stmt('mppClearSeen', 'DELETE FROM mpp_seen_urls')
const insertSeen = () => stmt('mppInsertSeen', 'INSERT OR IGNORE INTO mpp_seen_urls (url) VALUES (?)')
const sweepStale = () => stmt('mppSweep', `
  UPDATE services
     SET provider_deleted = 1, deleted_at = datetime('now')
   WHERE source = 'mpp'
     AND (provider_deleted = 0 OR provider_deleted IS NULL)
     AND url NOT IN (SELECT url FROM mpp_seen_urls)
  RETURNING id
`)
const dropSeenTable = () => stmt('mppDropSeen', 'DROP TABLE IF EXISTS mpp_seen_urls')

export async function pollMPP() {
  console.log('[mpp] Starting poll...')

  let data
  try {
    const res = await fetch(MPP_API, { signal: AbortSignal.timeout(15000) })
    if (!res.ok) {
      res.body?.cancel?.().catch?.(() => {})
      console.error(`[mpp] HTTP ${res.status} fetching API`)
      recordAggregatorFailure('mpp', { httpStatus: res.status, error: `HTTP ${res.status}` })
      return { new: 0, updated: 0, errors: 0, swept: 0, apiEndpointCount: 0 }
    }
    data = await res.json()
  } catch (err) {
    console.error(`[mpp] Fetch error: ${err.message}`)
    recordAggregatorFailure('mpp', { error: err })
    return { new: 0, updated: 0, errors: 0, swept: 0, apiEndpointCount: 0 }
  }

  const services = data?.services || []
  console.log(`[mpp] Found ${services.length} services`)

  // Empty-response guard: skip sweep to prevent mass-delete footgun
  if (services.length === 0) {
    console.warn('[mpp] Empty services array — skipping sweep')
    recordAggregatorFailure('mpp', { error: 'Empty services array' })
    return { new: 0, updated: 0, errors: 0, swept: 0, apiEndpointCount: 0 }
  }

  let newCount = 0
  let updatedCount = 0
  let errorCount = 0
  const seenUrls = new Set()
  const multiSourceUrls = new Set()

  // Chunks of WRITE_BATCH_SIZE endpoints per transaction, yielding between chunks: the boot poll
  // was 4,259 autocommits in one 169s event-loop block (2026-12-01). Per-endpoint errors are
  // still caught and skipped; see src/util/batch-writes.js.
  const pairs = []
  const paidApiUrls = new Set()
  let invalidPaidCount = 0
  for (const svc of services) {
    for (const ep of svc.endpoints || []) {
      pairs.push([svc, ep])
      if (ep?.payment != null) {
        if (!svc.url) {
          invalidPaidCount++
        } else {
          const normalized = normalizeUrl(`${svc.serviceUrl || svc.url}${ep.path}`)
          if (normalized) paidApiUrls.add(normalized)
          else invalidPaidCount++
        }
      }
    }
  }
  const apiEndpointCount = paidApiUrls.size + invalidPaidCount

  await writeInBatches(db, pairs, ([svc, ep]) => {
    try {
      const record = normalizeMppEndpoint(svc, ep)
      if (!record) return // free endpoint

      record.hostname = extractHostname(record.url)
      seenUrls.add(record.url)
      const existing = findExisting().get(record.url)
      const row = upsertEndpoint().get(record)
      if (row && row.source !== 'mpp') {
        multiSourceUrls.add(record.url)
      }
      if (existing) updatedCount++
      else {
        newCount++
        if (row && (row.registered_at === row.updated_at || row.approval_reason === 'mpp-relisted')) {
          setImmediate(() => generateEmbedding(row.id).catch(() => {}))
        }
      }
    } catch (err) {
      errorCount++
      if (errorCount <= 5) console.error(`[mpp] Error processing ${svc.name} ${ep.path}:`, err.message)
    }
  }, { label: 'mpp' })

  // Normalization-failure amplification guard: if most paid endpoints failed to normalize,
  // seenUrls will be much smaller than the API response, causing an overly broad sweep.
  // Skip sweep if <10% of paid endpoints produced valid URLs.
  let swept = 0
  if (apiEndpointCount > 0 && seenUrls.size < apiEndpointCount * 0.1) {
    console.warn(`[mpp] Normalization anomaly: only ${seenUrls.size} URLs from ${apiEndpointCount} paid endpoints — skipping sweep`)
    const dbCount = db.prepare("SELECT COUNT(*) as c FROM services WHERE source = 'mpp' AND (provider_deleted = 0 OR provider_deleted IS NULL)").get().c
    const actualCount = dbCount + multiSourceUrls.size
    const delta = Math.abs(actualCount - apiEndpointCount) / apiEndpointCount
    const driftPct = Number((delta * 100).toFixed(1))
    recordAggregatorSuccess('mpp', { apiCount: apiEndpointCount, dbCount: actualCount, driftPct })
    const totalSynced = newCount + updatedCount
    console.log(`[mpp] Synced ${totalSynced} endpoints (${newCount} new, ${updatedCount} updated${errorCount > 0 ? `, ${errorCount} errors` : ''})`)
    return { new: newCount, updated: updatedCount, errors: errorCount, swept: 0, apiEndpointCount }
  }

  // (b) Sweep stale rows via temp table (only when paid endpoints were present),
  // dropping the temp table immediately before batched vec0 deletes.
  if (apiEndpointCount > 0) {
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
      console.error(`[mpp] Sweep error: ${err.message}`)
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
          console.warn(`[mpp] Batched vec delete failed: ${vecErr.message}`)
        }
      }
      console.log(`[mpp] Swept ${swept} stale rows`)
    }
  }

  // Reconciliation: compare active MPP DB endpoint rows (including merged multi-source rows)
  // against distinct paid upstream endpoints (+ un-normalizable paid endpoints).
  const dbCount = db.prepare("SELECT COUNT(*) as c FROM services WHERE source = 'mpp' AND (provider_deleted = 0 OR provider_deleted IS NULL)").get().c
  const actualCount = dbCount + multiSourceUrls.size
  let driftPct = null
  if (apiEndpointCount > 0) {
    const delta = Math.abs(actualCount - apiEndpointCount) / apiEndpointCount
    driftPct = Number((delta * 100).toFixed(1))
    if (delta > 0.05) {
      console.warn(`[mpp] WARN: row/api drift detected: DB=${actualCount}, API=${apiEndpointCount}, delta=${driftPct.toFixed(1)}%`)
    }
  }

  recordAggregatorSuccess('mpp', { apiCount: apiEndpointCount, dbCount: actualCount, driftPct })

  const totalSynced = newCount + updatedCount
  console.log(`[mpp] Synced ${totalSynced} endpoints (${newCount} new, ${updatedCount} updated${errorCount > 0 ? `, ${errorCount} errors` : ''}${swept > 0 ? `, ${swept} swept` : ''})`)
  return { new: newCount, updated: updatedCount, errors: errorCount, swept, apiEndpointCount }
}
