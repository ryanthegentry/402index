import db, { isBazaarUrlSuppressed } from '../db.js'
import { normalizeItem } from './bazaar-utils.js'
import { extractHostname } from '../services/url-normalize.js'
import { generateEmbedding } from '../services/embeddings.js'
import { completePassAsync, currentPassId } from './bazaar-presence.js'
import { writeChunk } from '../util/batch-writes.js'
import { recordAggregatorSuccess, recordAggregatorFailure } from './watchdog.js'
import { clampTimeoutMs, parsePositiveMs } from '../services/job-lock.js'

const BAZAAR_URL = 'https://api.cdp.coinbase.com/platform/v2/x402/discovery/resources'
const PAGE_SIZE = 100
const MAX_RETRIES = 5
const PAGE_DELAY_MS = 1000
const BAZAAR_FULL_PASS_TIMEOUT_HOURS = parseInt(process.env.BAZAAR_FULL_PASS_TIMEOUT_HOURS) || 24

export const DEFAULT_BAZAAR_FETCH_TIMEOUT_MS = 30_000
export const DEFAULT_BAZAAR_STALL_TIMEOUT_MS = 15 * 60 * 1000

export function resolveBazaarFetchTimeoutMs({ fetchTimeoutMs, env = process.env } = {}) {
  const ms = parsePositiveMs(fetchTimeoutMs)
    ?? parsePositiveMs(env?.BAZAAR_FETCH_TIMEOUT_MS)
    ?? DEFAULT_BAZAAR_FETCH_TIMEOUT_MS
  return clampTimeoutMs(ms)
}

export function resolveBazaarStallTimeoutMs({ maxStallMs, env = process.env } = {}) {
  const ms = parsePositiveMs(maxStallMs)
    ?? parsePositiveMs(env?.BAZAAR_STALL_TIMEOUT_MS)
    ?? DEFAULT_BAZAAR_STALL_TIMEOUT_MS
  return clampTimeoutMs(ms)
}

function sleep(ms, signal = null) {
  if (signal?.aborted) return Promise.resolve()
  const delay = clampTimeoutMs(ms)
  if (delay === null) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, delay)
    // Keep sleep timer ref'd while awaited (otherwise standalone scripts/poll.js and
    // unit tests exit the event loop mid-sleep when no socket is open); aborting signal
    // clears it immediately in onAbort so shutdown never hangs.
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function fetchBazaarPageAttempt({ url, offset, attempt, timeoutMs, signal }) {
  if (signal?.aborted) return { kind: 'aborted' }

  const controller = new AbortController()
  let timeoutTimer = null
  let resolveRace
  const raceControlPromise = new Promise((resolve) => {
    resolveRace = resolve
  })

  const onExternalAbort = () => {
    resolveRace({ kind: 'aborted' })
    controller.abort(signal.reason)
  }
  signal?.addEventListener('abort', onExternalAbort, { once: true })

  timeoutTimer = setTimeout(() => {
    timeoutTimer = null
    if (signal?.aborted) {
      resolveRace({ kind: 'aborted' })
      return
    }
    const timeoutErr = new DOMException(
      `The operation was aborted due to timeout (${timeoutMs}ms)`,
      'TimeoutError',
    )
    console.warn(`[bazaar] Fetch timed out after ${timeoutMs}ms at offset ${offset} (attempt ${attempt + 1})`)
    resolveRace({ kind: 'timeout', error: timeoutErr })
    controller.abort(timeoutErr)
  }, timeoutMs)
  timeoutTimer.unref?.()

  const attemptPromise = (async () => {
    const res = await fetch(url, { signal: controller.signal })
    if (signal?.aborted || controller.signal.aborted) {
      res?.body?.cancel?.().catch?.(() => {})
      return { kind: 'aborted' }
    }
    if (res.status === 429) {
      res?.body?.cancel?.().catch?.(() => {})
      return { kind: 'rate-limited', status: 429 }
    }
    if (!res.ok) {
      res?.body?.cancel?.().catch?.(() => {})
      return { kind: 'http-error', status: res.status }
    }
    const data = await res.json()
    if (signal?.aborted || controller.signal.aborted) {
      return { kind: 'aborted' }
    }
    return { kind: 'ok', data }
  })().then(
    (outcome) => outcome,
    (error) => ({ kind: 'error', error }),
  )

  try {
    const outcome = await Promise.race([raceControlPromise, attemptPromise])
    if (signal?.aborted) return { kind: 'aborted' }
    return outcome
  } finally {
    if (timeoutTimer) {
      clearTimeout(timeoutTimer)
      timeoutTimer = null
    }
    signal?.removeEventListener('abort', onExternalAbort)
  }
}

// Lazy-initialized prepared statements
const stmts = {}
function stmt(key, sql) {
  if (!stmts[key]) stmts[key] = db.prepare(sql)
  return stmts[key]
}

// Bug A fix: removed WHERE guard so re-listed soft-deleted services are reactivated.
// Added provider_deleted = 0 and conditional approval_reason to SET clause.
const upsert = () => stmt('upsert', `
  INSERT INTO services (id, name, description, url, protocol, price_usd, payment_asset, payment_network, category, input_schema, output_schema, provider, source, source_id, http_method, hostname, bazaar_seen_pass, domain_verified)
  VALUES (
    @id, @name, @description, @url, 'x402', @price_usd, @payment_asset, @payment_network, @category, @input_schema, @output_schema, @provider, 'bazaar', @source_id, COALESCE(@http_method, 'GET'), @hostname, @bazaar_seen_pass,
    CASE WHEN EXISTS (SELECT 1 FROM domain_claims WHERE domain = @hostname AND status = 'verified') THEN 1 ELSE 0 END
  )
  ON CONFLICT(url, protocol) DO UPDATE SET
    domain_verified = CASE
      WHEN services.domain_verified = 1
        OR EXISTS (SELECT 1 FROM domain_claims WHERE domain = COALESCE(excluded.hostname, services.hostname) AND status = 'verified')
      THEN 1
      ELSE 0
    END,
    name = CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.name ELSE excluded.name END,
    description = CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.description ELSE excluded.description END,
    price_usd = CASE
      WHEN (services.domain_verified = 1 AND services.price_usd IS NOT NULL) OR services.supply_tier = 'tier1_curated' THEN services.price_usd
      ELSE COALESCE(excluded.price_usd, services.price_usd)
    END,
    payment_asset = CASE
      WHEN (services.domain_verified = 1 AND services.payment_asset IS NOT NULL) OR services.supply_tier = 'tier1_curated' THEN services.payment_asset
      ELSE COALESCE(excluded.payment_asset, services.payment_asset)
    END,
    payment_network = CASE
      WHEN (services.domain_verified = 1 AND services.payment_network IS NOT NULL) OR services.supply_tier = 'tier1_curated' THEN services.payment_network
      ELSE COALESCE(excluded.payment_network, services.payment_network)
    END,
    category = CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.category ELSE excluded.category END,
    input_schema = CASE WHEN services.supply_tier = 'tier1_curated' THEN services.input_schema ELSE excluded.input_schema END,
    output_schema = CASE WHEN services.supply_tier = 'tier1_curated' THEN services.output_schema ELSE excluded.output_schema END,
    -- Verified owners and tier1_curated entries control http_method; otherwise a declared method wins (#353).
    http_method = CASE
      WHEN (services.domain_verified = 1 AND services.http_method IS NOT NULL) OR services.supply_tier = 'tier1_curated' THEN services.http_method
      ELSE COALESCE(@http_method, services.http_method)
    END,
    provider = CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.provider ELSE excluded.provider END,
    source_id = CASE WHEN services.supply_tier = 'tier1_curated' THEN services.source_id ELSE excluded.source_id END,
    hostname = COALESCE(excluded.hostname, services.hostname),
    provider_deleted = 0,
    approval_reason = CASE WHEN services.provider_deleted = 1 THEN 'bazaar-relisted' ELSE services.approval_reason END,
    -- Listed again: stamp the pass, clear the missing flag, undo a churn retirement (bazaar-presence.js).
    bazaar_seen_pass = excluded.bazaar_seen_pass,
    upstream_missing_since = NULL,
    status = CASE WHEN services.status = 'retired' THEN 'active' ELSE services.status END,
    retired_batch = CASE WHEN services.status = 'retired' THEN NULL ELSE services.retired_batch END,
    updated_at = CASE
      WHEN services.domain_verified IS NOT (
          CASE
            WHEN services.domain_verified = 1
              OR EXISTS (SELECT 1 FROM domain_claims WHERE domain = COALESCE(excluded.hostname, services.hostname) AND status = 'verified')
            THEN 1
            ELSE 0
          END
        )
        OR services.name IS NOT (CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.name ELSE excluded.name END)
        OR services.description IS NOT (CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.description ELSE excluded.description END)
        OR services.price_usd IS NOT (
          CASE
            WHEN (services.domain_verified = 1 AND services.price_usd IS NOT NULL) OR services.supply_tier = 'tier1_curated' THEN services.price_usd
            ELSE COALESCE(excluded.price_usd, services.price_usd)
          END
        )
        OR services.payment_asset IS NOT (
          CASE
            WHEN (services.domain_verified = 1 AND services.payment_asset IS NOT NULL) OR services.supply_tier = 'tier1_curated' THEN services.payment_asset
            ELSE COALESCE(excluded.payment_asset, services.payment_asset)
          END
        )
        OR services.payment_network IS NOT (
          CASE
            WHEN (services.domain_verified = 1 AND services.payment_network IS NOT NULL) OR services.supply_tier = 'tier1_curated' THEN services.payment_network
            ELSE COALESCE(excluded.payment_network, services.payment_network)
          END
        )
        OR services.category IS NOT (CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.category ELSE excluded.category END)
        OR services.input_schema IS NOT (CASE WHEN services.supply_tier = 'tier1_curated' THEN services.input_schema ELSE excluded.input_schema END)
        OR services.output_schema IS NOT (CASE WHEN services.supply_tier = 'tier1_curated' THEN services.output_schema ELSE excluded.output_schema END)
        OR services.http_method IS NOT (
          CASE
            WHEN (services.domain_verified = 1 AND services.http_method IS NOT NULL) OR services.supply_tier = 'tier1_curated' THEN services.http_method
            ELSE COALESCE(@http_method, services.http_method)
          END
        )
        OR services.provider IS NOT (CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.provider ELSE excluded.provider END)
        OR services.source_id IS NOT (CASE WHEN services.supply_tier = 'tier1_curated' THEN services.source_id ELSE excluded.source_id END)
        OR services.hostname IS NOT COALESCE(excluded.hostname, services.hostname)
        OR services.provider_deleted = 1
        OR services.status = 'retired'
      THEN datetime('now')
      ELSE services.updated_at
    END
  RETURNING *
`)

// Bug A fix: exclude soft-deleted rows so stats reflect reality.
const findExisting = () => stmt('findExisting',
  'SELECT id, status FROM services WHERE url = ? AND protocol = ? AND (provider_deleted = 0 OR provider_deleted IS NULL)'
)

const getSyncState = () => stmt('getSyncState', 'SELECT value FROM sync_state WHERE key = ?')
const setSyncState = () => stmt('setSyncState', `
  INSERT INTO sync_state (key, value) VALUES (?, ?)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
`)

export async function pollBazaar({
  signal = null,
  heartbeat = null,
  fetchTimeoutMs,
  retryDelayMs = 2000,
  pageDelayMs = PAGE_DELAY_MS,
  env = process.env,
} = {}) {
  if (signal?.aborted) {
    return { new: 0, updated: 0, errors: 0 }
  }

  const effectiveFetchTimeoutMs = resolveBazaarFetchTimeoutMs({ fetchTimeoutMs, env })
  const effectiveRetryDelayMs = typeof retryDelayMs === 'number' && Number.isFinite(retryDelayMs) && retryDelayMs >= 0
    ? retryDelayMs
    : 2000
  const effectivePageDelayMs = typeof pageDelayMs === 'number' && Number.isFinite(pageDelayMs) && pageDelayMs >= 0
    ? pageDelayMs
    : PAGE_DELAY_MS

  console.log('[bazaar] Starting poll...')

  // Resume from last saved offset
  const savedOffset = getSyncState().get('bazaar_offset')
  let offset = savedOffset ? parseInt(savedOffset.value) || 0 : 0

  // Bug C fix: force offset reset if last full pass was >BAZAAR_FULL_PASS_TIMEOUT_HOURS ago.
  const lastFullPassRow = getSyncState().get('bazaar_last_full_pass')
  const lastFullPassMs = lastFullPassRow ? new Date(lastFullPassRow.value).getTime() : 0
  const timeoutMs = BAZAAR_FULL_PASS_TIMEOUT_HOURS * 60 * 60 * 1000
  // Guard against malformed date strings (NaN comparison always returns false)
  if (!lastFullPassRow || isNaN(lastFullPassMs) || (Date.now() - lastFullPassMs) > timeoutMs) {
    if (offset > 0) {
      if (signal?.aborted) return { new: 0, updated: 0, errors: 0 }
      console.log(`[bazaar] Forcing offset reset to 0 (last full pass >${BAZAAR_FULL_PASS_TIMEOUT_HOURS}h ago)`)
      offset = 0
      setSyncState().run('bazaar_offset', '0')
    }
  } else if (offset > 0) {
    console.log(`[bazaar] Resuming from saved offset ${offset}`)
  }

  let total = null
  const passId = currentPassId(db)
  let newCount = 0
  let updatedCount = 0
  let suppressedCount = 0
  let errorCount = 0
  let normalizedCount = 0
  let pagesFetched = 0
  let lastHttpStatus = null
  let lastFetchError = null
  let stoppedOnFetchFailure = false

  // Track which URLs we've seen this poll to handle dupes within a single poll
  const seen = new Set()

  while (total === null || offset < total) {
    if (signal?.aborted) break

    const url = `${BAZAAR_URL}?limit=${PAGE_SIZE}&offset=${offset}`

    let data
    let fetched = false
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      if (signal?.aborted) break

      const outcome = await fetchBazaarPageAttempt({
        url,
        offset,
        attempt,
        timeoutMs: effectiveFetchTimeoutMs,
        signal,
      })

      if (outcome.kind === 'aborted' || signal?.aborted) {
        break
      }
      if (outcome.kind === 'rate-limited') {
        lastHttpStatus = 429
        lastFetchError = 'HTTP 429'
        const backoff = Math.pow(2, attempt) * effectiveRetryDelayMs
        console.warn(`[bazaar] Rate limited at offset ${offset}, retrying in ${backoff / 1000}s...`)
        if (attempt < MAX_RETRIES - 1) await sleep(backoff, signal)
        if (signal?.aborted) break
        continue
      }
      if (outcome.kind === 'http-error') {
        lastHttpStatus = outcome.status
        lastFetchError = `HTTP ${outcome.status}`
        console.error(`[bazaar] API returned ${outcome.status} at offset ${offset}`)
        break
      }
      if (outcome.kind === 'timeout') {
        lastHttpStatus = null
        lastFetchError = outcome.error
        if (attempt < MAX_RETRIES - 1) await sleep(effectiveRetryDelayMs, signal)
        if (signal?.aborted) break
        continue
      }
      if (outcome.kind === 'error') {
        lastHttpStatus = null
        lastFetchError = outcome.error
        console.error(`[bazaar] Fetch error at offset ${offset} (attempt ${attempt + 1}):`, outcome.error?.message || outcome.error)
        if (attempt < MAX_RETRIES - 1) await sleep(effectiveRetryDelayMs, signal)
        if (signal?.aborted) break
        continue
      }

      data = outcome.data
      fetched = true
      pagesFetched++
      lastHttpStatus = null
      lastFetchError = null
      heartbeat?.()
      break
    }

    if (signal?.aborted) break

    if (!fetched) {
      stoppedOnFetchFailure = true
      console.warn(`[bazaar] Stopping at offset ${offset} after failed retries. Will resume next poll.`)
      break
    }

    if (total === null) {
      total = data.pagination?.total || 0
      console.log(`[bazaar] Total resources in Bazaar: ${total}`)
    }

    const items = data.items || []
    if (items.length === 0) break

    if (signal?.aborted) break

    // Per-page counters for accurate summary line (not cumulative across pages)
    let pageNormalizedCount = 0
    let pageErrorCount = 0

    // One transaction per page: ~100 upserts are one commit instead of ~100 fsyncs (11-15s
    // event-loop blocks on 2026-12-01). Per-item errors are still caught and skipped inside
    // the loop; see src/util/batch-writes.js.
    writeChunk(db, items, (item) => {
      if (signal?.aborted) return
      try {
        const normalized = normalizeItem(item)

        // Skip dupes within this poll
        if (seen.has(normalized.url)) return
        seen.add(normalized.url)

        // Skip URLs suppressed by admin delete or verified-provider delete
        if (isBazaarUrlSuppressed(normalized.url)) {
          suppressedCount++
          return
        }

        normalized.hostname = extractHostname(normalized.url)
        normalized.bazaar_seen_pass = passId

        // Check if service already exists (excludes soft-deleted rows — Bug A fix)
        const existing = findExisting().get(normalized.url, 'x402')

        const row = upsert().get(normalized)
        normalizedCount++
        pageNormalizedCount++

        if (existing) {
          updatedCount++
          // Re-embed if Bazaar just un-retired a row whose vector was pruned on retirement
          if (existing.status === 'retired' && row) {
            setImmediate(() => generateEmbedding(row.id).catch(() => {}))
          }
        } else {
          newCount++
          if (row && (row.registered_at === row.updated_at || row.approval_reason === 'bazaar-relisted')) {
            setImmediate(() => generateEmbedding(row.id).catch(() => {}))
          }
        }
      } catch (err) {
        errorCount++
        pageErrorCount++
        // Bug B fix: log ALL errors with identifying info, no gate suppressing after 5.
        const resourceHint = item?.resource || JSON.stringify(item)?.substring(0, 200) || 'unknown'
        console.error(`[bazaar] Error normalizing item (resource: ${resourceHint}):`, err.message)
      }
    }, { label: 'bazaar' })

    if (signal?.aborted) break

    // Bug B fix: per-page summary line with accurate page-level counts
    if (pageErrorCount > 0 || pageNormalizedCount > 0) {
      console.log(`[bazaar] Normalization: ${pageNormalizedCount} succeeded, ${pageErrorCount} failed`)
    }

    offset += PAGE_SIZE

    // Persist offset so next poll can resume here if we get rate-limited
    setSyncState().run('bazaar_offset', String(offset))
    heartbeat?.()

    // Rate limit courtesy delay between pages
    if (total !== null && offset < total) {
      await sleep(effectivePageDelayMs, signal)
      if (signal?.aborted) break
    }
  }

  if (signal?.aborted) {
    return { new: newCount, updated: updatedCount, errors: errorCount }
  }

  // If we reached the end (or past it), complete the pass cooperatively and only reset
  // offset / last_full_pass / log completion when the pass finishes without aborting.
  if (total !== null && offset >= total) {
    const pass = await completePassAsync(db, total, { signal, heartbeat })
    if (pass?.aborted || signal?.aborted) {
      return { new: newCount, updated: updatedCount, errors: errorCount }
    }
    setSyncState().run('bazaar_offset', '0')
    setSyncState().run('bazaar_last_full_pass', new Date().toISOString())
    console.log(`[bazaar] Completed full catalog pass ${pass.passId}: upstream_total=${pass.upstreamTotal} seen=${pass.seen} complete=${pass.complete} marked_missing=${pass.markedMissing} retired=${pass.retired}${pass.vecDeleted ? ` vec_deleted=${pass.vecDeleted}` : ''}, resetting offset to 0`)
  }

  const totalProcessed = newCount + updatedCount + errorCount

  // Alert if >50% of items failed normalization — API format may have changed
  if (totalProcessed > 0 && errorCount > 0.5 * totalProcessed) {
    console.error(`[bazaar] ALERT: >50% of Bazaar items failed to normalize (${errorCount}/${totalProcessed}). API format may have changed!`)
  }

  if (pagesFetched === 0 && stoppedOnFetchFailure) {
    recordAggregatorFailure('bazaar', { httpStatus: lastHttpStatus, error: lastFetchError || 'Fetch failed' })
  } else {
    recordAggregatorSuccess('bazaar', { apiCount: total, dbCount: newCount + updatedCount })
  }

  console.log(`[bazaar] Synced ${newCount + updatedCount} services from Bazaar (${newCount} new, ${updatedCount} updated${suppressedCount > 0 ? `, ${suppressedCount} suppressed` : ''}${errorCount > 0 ? `, ${errorCount} errors` : ''}) upstream_total=${total ?? 'unknown'}`)
  return { new: newCount, updated: updatedCount, errors: errorCount }
}
