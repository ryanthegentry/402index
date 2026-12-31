import db from '../db.js'
import { fetchBtcUsdRate, getCachedBtcUsdRate } from '../services/btc-price.js'
import { normalizeRawService } from './satring-utils.js'
import { extractHostname } from '../services/url-normalize.js'
import { generateEmbedding } from '../services/embeddings.js'
import { writeChunk } from '../util/batch-writes.js'
import { recordAggregatorSuccess, recordAggregatorFailure } from './watchdog.js'

const SATRING_URL = 'https://satring.com/api/v1/services'

// Permanently skip confirmed junk providers (not valid on either L402 or x402)
export const BLOCKED_HOSTS = new Set([
  // LightningProx ecosystem — prepaid spend tokens, not per-request L402 or x402
  'lightningprox.com',
  'lpxpoly.com',
  'satsforai.com',
])
const PAGE_SIZE = 20 // Satring max per page
const PAGE_DELAY_MS = 8000 // Delay between pages to avoid rate limiting
const RATE_LIMIT_WAIT_MS = 30000 // Wait time on 429 before retry

function sleep(ms, signal = null) {
  if (signal?.aborted || !Number.isFinite(ms) || ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function makeFetchSignal(signal, timeoutMs = 30_000) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal
}

// Lazy-initialized prepared statements
const stmts = {}
function stmt(key, sql) {
  if (!stmts[key]) stmts[key] = db.prepare(sql)
  return stmts[key]
}

const upsert = () => stmt('upsert', `
  INSERT INTO services (id, name, description, url, protocol, price_sats, price_usd, payment_asset, payment_network, category, provider, source, source_id, hostname)
  VALUES (@id, @name, @description, @url, @protocol, @price_sats, @price_usd, @payment_asset, @payment_network, @category, @provider, 'satring', @source_id, @hostname)
  ON CONFLICT(url, protocol) DO UPDATE SET
    name = CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.name ELSE excluded.name END,
    description = CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.description ELSE excluded.description END,
    price_sats = CASE WHEN services.supply_tier = 'tier1_curated' THEN services.price_sats ELSE excluded.price_sats END,
    price_usd = CASE
      WHEN services.supply_tier = 'tier1_curated' THEN services.price_usd
      WHEN excluded.price_sats IS NOT NULL
        AND services.price_sats IS excluded.price_sats
        AND services.price_usd IS NOT NULL
        AND excluded.price_usd IS NOT NULL
        AND ABS(excluded.price_usd - services.price_usd) <= ABS(services.price_usd) * 0.05
      THEN services.price_usd
      ELSE excluded.price_usd
    END,
    payment_asset = CASE WHEN services.supply_tier = 'tier1_curated' THEN services.payment_asset ELSE excluded.payment_asset END,
    payment_network = CASE WHEN services.supply_tier = 'tier1_curated' THEN services.payment_network ELSE excluded.payment_network END,
    category = CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.category ELSE excluded.category END,
    provider = CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.provider ELSE excluded.provider END,
    source_id = CASE WHEN services.supply_tier = 'tier1_curated' THEN services.source_id ELSE excluded.source_id END,
    hostname = COALESCE(excluded.hostname, services.hostname),
    updated_at = CASE
      WHEN services.name IS NOT (CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.name ELSE excluded.name END)
        OR services.description IS NOT (CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.description ELSE excluded.description END)
        OR services.price_sats IS NOT (CASE WHEN services.supply_tier = 'tier1_curated' THEN services.price_sats ELSE excluded.price_sats END)
        OR services.price_usd IS NOT (
          CASE
            WHEN services.supply_tier = 'tier1_curated' THEN services.price_usd
            WHEN excluded.price_sats IS NOT NULL
              AND services.price_sats IS excluded.price_sats
              AND services.price_usd IS NOT NULL
              AND excluded.price_usd IS NOT NULL
              AND ABS(excluded.price_usd - services.price_usd) <= ABS(services.price_usd) * 0.05
            THEN services.price_usd
            ELSE excluded.price_usd
          END
        )
        OR services.payment_asset IS NOT (CASE WHEN services.supply_tier = 'tier1_curated' THEN services.payment_asset ELSE excluded.payment_asset END)
        OR services.payment_network IS NOT (CASE WHEN services.supply_tier = 'tier1_curated' THEN services.payment_network ELSE excluded.payment_network END)
        OR services.category IS NOT (CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.category ELSE excluded.category END)
        OR services.provider IS NOT (CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.provider ELSE excluded.provider END)
        OR services.source_id IS NOT (CASE WHEN services.supply_tier = 'tier1_curated' THEN services.source_id ELSE excluded.source_id END)
        OR services.hostname IS NOT COALESCE(excluded.hostname, services.hostname)
      THEN datetime('now')
      ELSE services.updated_at
    END
    WHERE services.provider_deleted = 0 OR services.provider_deleted IS NULL
  RETURNING *
`)

const findExisting = () => stmt(
  'findExisting',
  'SELECT id FROM services WHERE url = ? AND protocol = ? AND (provider_deleted = 0 OR provider_deleted IS NULL)'
)

const FETCH_HEADERS = {
  'User-Agent': '402index/1.0 (+https://402index.io)',
  'Accept': 'application/json',
}

async function fetchPage(page, { signal = null, rateLimitWaitMs = RATE_LIMIT_WAIT_MS } = {}) {
  if (signal?.aborted) return { ok: false, aborted: true }
  const res = await fetch(`${SATRING_URL}?page=${page}&page_size=${PAGE_SIZE}`, {
    headers: FETCH_HEADERS,
    signal: makeFetchSignal(signal),
  })

  if (signal?.aborted) {
    res.body?.cancel?.().catch?.(() => {})
    return { ok: false, aborted: true }
  }

  if (res.status === 429) {
    res.body?.cancel?.().catch?.(() => {})
    console.log(`[satring] Rate limited at page ${page}, waiting ${rateLimitWaitMs / 1000}s...`)
    await sleep(rateLimitWaitMs, signal)
    if (signal?.aborted) return { ok: false, aborted: true }
    const retry = await fetch(`${SATRING_URL}?page=${page}&page_size=${PAGE_SIZE}`, {
      headers: FETCH_HEADERS,
      signal: makeFetchSignal(signal),
    })
    if (signal?.aborted) {
      retry.body?.cancel?.().catch?.(() => {})
      return { ok: false, aborted: true }
    }
    if (!retry.ok) {
      retry.body?.cancel?.().catch?.(() => {})
      console.error(`[satring] Retry failed with ${retry.status} at page ${page}`)
      return { ok: false, httpStatus: retry.status, error: `HTTP ${retry.status}` }
    }
    return { ok: true, data: await retry.json() }
  }

  if (!res.ok) {
    res.body?.cancel?.().catch?.(() => {})
    console.error(`[satring] API returned ${res.status} at page ${page}`)
    return { ok: false, httpStatus: res.status, error: `HTTP ${res.status}` }
  }

  return { ok: true, data: await res.json() }
}

export async function pollSatring(ctx = {}) {
  if (process.env.SATRING_ENABLED !== 'true') {
    console.log('[satring] Disabled (set SATRING_ENABLED=true to enable)')
    return { new: 0, updated: 0, skipped: true }
  }

  const signal = ctx?.signal || null
  const heartbeat = typeof ctx?.heartbeat === 'function' ? ctx.heartbeat : null
  const pageDelayMs = typeof ctx?.pageDelayMs === 'number' && Number.isFinite(ctx.pageDelayMs) && ctx.pageDelayMs >= 0
    ? ctx.pageDelayMs
    : PAGE_DELAY_MS
  const rateLimitWaitMs = typeof ctx?.rateLimitWaitMs === 'number' && Number.isFinite(ctx.rateLimitWaitMs) && ctx.rateLimitWaitMs >= 0
    ? ctx.rateLimitWaitMs
    : RATE_LIMIT_WAIT_MS

  if (signal?.aborted) {
    return { new: 0, updated: 0, errors: 0, aborted: true }
  }

  console.log('[satring] Starting poll...')

  // Refresh BTC/USD rate before converting sats prices
  await fetchBtcUsdRate()
  if (signal?.aborted) {
    return { new: 0, updated: 0, errors: 0, aborted: true }
  }

  let page = 1
  let totalPages = null
  let totalReported = null
  let newCount = 0
  let updatedCount = 0
  let errorCount = 0
  let pagesFetched = 0
  let lastHttpStatus = null
  let lastFetchError = null
  let stoppedOnFetchFailure = false

  while (totalPages === null || page <= totalPages) {
    if (signal?.aborted) break

    const pageResult = await fetchPage(page, { signal, rateLimitWaitMs }).catch(err => {
      if (signal?.aborted) return { ok: false, aborted: true }
      console.error(`[satring] Fetch error at page ${page}:`, err.message)
      return { ok: false, httpStatus: null, error: err }
    })

    if (pageResult.aborted || signal?.aborted) {
      break
    }

    if (!pageResult.ok) {
      stoppedOnFetchFailure = true
      lastHttpStatus = pageResult.httpStatus
      lastFetchError = pageResult.error
      break
    }

    pagesFetched++
    heartbeat?.()
    const data = pageResult.data

    if (totalPages === null) {
      const total = data.total || 0
      totalReported = total
      totalPages = Math.ceil(total / PAGE_SIZE)
      console.log(`[satring] Total services: ${total} (${totalPages} pages)`)
    }

    const services = data.services || []
    if (services.length === 0) break

    if (!db?.open || signal?.aborted) break

    // One transaction per page (one commit instead of one per row). Per-service errors are
    // still caught and skipped; see src/util/batch-writes.js.
    writeChunk(db, services, (svc) => {
      if (signal?.aborted) return
      try {
        const rows = normalizeRawService(svc, getCachedBtcUsdRate())

        for (const normalized of rows) {
          // Skip .well-known discovery URLs — these are metadata documents, not endpoints
          if (normalized.url.includes('/.well-known/')) {
            continue
          }

          // Skip blocked hosts (confirmed junk providers)
          try {
            const host = new URL(normalized.url).hostname
            if (BLOCKED_HOSTS.has(host)) {
              continue
            }
          } catch {
            // invalid URL — let upsert handle it
          }

          normalized.hostname = extractHostname(normalized.url)
          const existing = findExisting().get(normalized.url, normalized.protocol)

          const row = upsert().get(normalized)
          if (!row) continue

          if (existing) {
            updatedCount++
          } else {
            newCount++
            if (row.registered_at === row.updated_at) {
              setImmediate(() => generateEmbedding(row.id).catch(() => {}))
            }
          }
        }
      } catch (err) {
        errorCount++
        if (errorCount <= 5) {
          console.error(`[satring] Error normalizing service:`, err.message)
        }
      }
    }, { label: 'satring' })

    heartbeat?.()
    if (signal?.aborted) break

    page++

    // Delay between pages to respect rate limits
    if (totalPages !== null && page <= totalPages) {
      await sleep(pageDelayMs, signal)
      if (signal?.aborted) break
    }
  }

  if (signal?.aborted) {
    return { new: newCount, updated: updatedCount, errors: errorCount, aborted: true }
  }

  const totalSynced = newCount + updatedCount
  if (pagesFetched === 0 && stoppedOnFetchFailure) {
    recordAggregatorFailure('satring', { httpStatus: lastHttpStatus, error: lastFetchError || 'Fetch failed' })
  } else {
    recordAggregatorSuccess('satring', { apiCount: totalReported, dbCount: totalSynced })
  }

  console.log(`[satring] Synced ${totalSynced} services from Satring (${newCount} new, ${updatedCount} updated${errorCount > 0 ? `, ${errorCount} errors` : ''})`)
  return { new: newCount, updated: updatedCount, errors: errorCount }
}
