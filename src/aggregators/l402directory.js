import db from '../db.js'
import { randomUUID } from 'crypto'
import { fetchBtcUsdRate, getCachedBtcUsdRate } from '../services/btc-price.js'
import { normalizeServices } from './l402directory-utils.js'
import { extractHostname } from '../services/url-normalize.js'
import { generateEmbedding } from '../services/embeddings.js'
import { writeInBatches } from '../util/batch-writes.js'
import { recordAggregatorSuccess, recordAggregatorFailure, isEnvDisabled } from './watchdog.js'

const L402DIR_URL = 'https://l402.directory/api/services'

// l402.directory is itself listed in its own directory — skip self-referential entries
const BLOCKED_HOSTS = new Set([
  'l402.directory',
])

// Lazy-initialized prepared statements
const stmts = {}
function stmt(key, sql) {
  if (!stmts[key]) stmts[key] = db.prepare(sql)
  return stmts[key]
}

const upsert = () => stmt('l402dirUpsert', `
  INSERT INTO services (id, name, description, url, protocol, price_sats, price_usd, payment_asset, payment_network, category, provider, source, source_id, http_method, hostname)
  VALUES (@id, @name, @description, @url, 'L402', @price_sats, @price_usd, 'BTC', 'Lightning', @category, @provider, 'l402directory', @source_id, @http_method, @hostname)
  ON CONFLICT(url, protocol) DO UPDATE SET
    name = CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.name ELSE excluded.name END,
    description = CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.description ELSE COALESCE(excluded.description, services.description) END,
    price_sats = CASE WHEN services.supply_tier = 'tier1_curated' THEN services.price_sats ELSE COALESCE(excluded.price_sats, services.price_sats) END,
    price_usd = CASE
      WHEN services.supply_tier = 'tier1_curated' THEN services.price_usd
      WHEN services.price_sats IS COALESCE(excluded.price_sats, services.price_sats)
        AND services.price_usd IS NOT NULL
        AND excluded.price_usd IS NOT NULL
        AND ABS(excluded.price_usd - services.price_usd) <= ABS(services.price_usd) * 0.05
      THEN services.price_usd
      ELSE COALESCE(excluded.price_usd, services.price_usd)
    END,
    category = CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.category ELSE CASE WHEN services.category = 'uncategorized' THEN excluded.category ELSE services.category END END,
    provider = CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.provider ELSE COALESCE(excluded.provider, services.provider) END,
    http_method = CASE WHEN services.supply_tier = 'tier1_curated' THEN services.http_method ELSE COALESCE(excluded.http_method, services.http_method) END,
    hostname = COALESCE(excluded.hostname, services.hostname),
    source = CASE
      WHEN services.source = 'l402directory' THEN services.source
      WHEN instr(',' || services.source || ',', ',l402directory,') > 0 THEN services.source
      ELSE services.source || ',l402directory'
    END,
    updated_at = CASE
      WHEN services.name IS NOT (CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.name ELSE excluded.name END)
        OR services.description IS NOT (CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.description ELSE COALESCE(excluded.description, services.description) END)
        OR services.price_sats IS NOT (CASE WHEN services.supply_tier = 'tier1_curated' THEN services.price_sats ELSE COALESCE(excluded.price_sats, services.price_sats) END)
        OR services.price_usd IS NOT (
          CASE
            WHEN services.supply_tier = 'tier1_curated' THEN services.price_usd
            WHEN services.price_sats IS COALESCE(excluded.price_sats, services.price_sats)
              AND services.price_usd IS NOT NULL
              AND excluded.price_usd IS NOT NULL
              AND ABS(excluded.price_usd - services.price_usd) <= ABS(services.price_usd) * 0.05
            THEN services.price_usd
            ELSE COALESCE(excluded.price_usd, services.price_usd)
          END
        )
        OR services.category IS NOT (CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.category ELSE CASE WHEN services.category = 'uncategorized' THEN excluded.category ELSE services.category END END)
        OR services.provider IS NOT (CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.provider ELSE COALESCE(excluded.provider, services.provider) END)
        OR services.http_method IS NOT (CASE WHEN services.supply_tier = 'tier1_curated' THEN services.http_method ELSE COALESCE(excluded.http_method, services.http_method) END)
        OR services.hostname IS NOT COALESCE(excluded.hostname, services.hostname)
        OR services.source IS NOT (
          CASE
            WHEN services.source = 'l402directory' THEN services.source
            WHEN instr(',' || services.source || ',', ',l402directory,') > 0 THEN services.source
            ELSE services.source || ',l402directory'
          END
        )
      THEN datetime('now')
      ELSE services.updated_at
    END
    WHERE services.provider_deleted = 0 OR services.provider_deleted IS NULL
  RETURNING *
`)

const findExisting = () => stmt(
  'l402dirFind',
  "SELECT id FROM services WHERE url = ? AND protocol = 'L402' AND (provider_deleted = 0 OR provider_deleted IS NULL)"
)

export async function pollL402Directory() {
  if (isEnvDisabled(process.env.L402DIRECTORY_ENABLED)) {
    console.log('[l402directory] Skipping poll (L402DIRECTORY_ENABLED=false)')
    return { new: 0, updated: 0, errors: 0, skipped: true }
  }

  console.log('[l402directory] Starting poll...')

  await fetchBtcUsdRate()
  const btcRate = getCachedBtcUsdRate()

  let data
  try {
    const res = await fetch(L402DIR_URL, { signal: AbortSignal.timeout(15000) })
    if (!res.ok) {
      res.body?.cancel?.().catch?.(() => {})
      console.error(`[l402directory] HTTP ${res.status} fetching ${L402DIR_URL}`)
      recordAggregatorFailure('l402directory', { httpStatus: res.status, error: `HTTP ${res.status}` })
      return { new: 0, updated: 0, errors: 0 }
    }
    data = await res.json()
  } catch (err) {
    console.error(`[l402directory] Fetch error: ${err.message}`)
    recordAggregatorFailure('l402directory', { error: err })
    return { new: 0, updated: 0, errors: 0 }
  }

  const services = data.services || []
  console.log(`[l402directory] Found ${services.length} services (${data.count || '?'} reported)`)

  const endpoints = normalizeServices(services)
  console.log(`[l402directory] ${endpoints.length} paid endpoints after normalization`)

  let newCount = 0
  let updatedCount = 0
  let errorCount = 0

  // Chunks of WRITE_BATCH_SIZE rows per transaction (one commit each), yielding between chunks.
  // Per-row errors are still caught and skipped; see src/util/batch-writes.js.
  await writeInBatches(db, endpoints, (ep) => {
    try {
      // Skip blocked hosts
      try {
        const host = new URL(ep.url).hostname
        if (BLOCKED_HOSTS.has(host)) return
      } catch {
        // invalid URL — skip
        return
      }

      // Compute USD price from sats
      if (ep.price_sats && btcRate) {
        ep.price_usd = (ep.price_sats / 100_000_000) * btcRate
      }

      ep.hostname = extractHostname(ep.url)
      const existing = findExisting().get(ep.url)
      if (existing) {
        ep.id = existing.id
      }
      const row = upsert().get(ep)
      if (!row) return

      if (existing) updatedCount++
      else {
        newCount++
        if (row.registered_at === row.updated_at) {
          setImmediate(() => generateEmbedding(row.id).catch(() => {}))
        }
      }
    } catch (err) {
      errorCount++
      if (errorCount <= 5) {
        console.error(`[l402directory] Error upserting:`, err.message)
      }
    }
  }, { label: 'l402directory' })

  const totalSynced = newCount + updatedCount
  recordAggregatorSuccess('l402directory', { apiCount: endpoints.length, dbCount: totalSynced })
  console.log(`[l402directory] Synced ${totalSynced} endpoints (${newCount} new, ${updatedCount} updated${errorCount > 0 ? `, ${errorCount} errors` : ''})`)
  return { new: newCount, updated: updatedCount, errors: errorCount }
}
