import db from '../db.js'
import { fetchBtcUsdRate, getCachedBtcUsdRate } from '../services/btc-price.js'
import { parseL402AppsHtml, normalizeApi } from './l402apps-utils.js'
import { extractHostname } from '../services/url-normalize.js'
import { generateEmbedding } from '../services/embeddings.js'
import { writeInBatches } from '../util/batch-writes.js'
import { recordAggregatorSuccess, recordAggregatorFailure } from './watchdog.js'

const L402APPS_URL = 'https://www.l402apps.com'

// Lazy-initialized prepared statements
const stmts = {}
function stmt(key, sql) {
  if (!stmts[key]) stmts[key] = db.prepare(sql)
  return stmts[key]
}

const upsertNew = () => stmt('upsertNew', `
  INSERT INTO services (id, name, description, url, protocol, price_sats, price_usd, payment_asset, payment_network, category, provider, source, source_id, hostname)
  VALUES (@id, @name, @description, @url, 'L402', @price_sats, @price_usd, 'BTC', 'Lightning', @category, @provider, 'l402apps', @source_id, @hostname)
  ON CONFLICT(url, protocol) DO UPDATE SET
    name = CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.name ELSE excluded.name END,
    description = CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.description ELSE excluded.description END,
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
    hostname = COALESCE(excluded.hostname, services.hostname),
    source = CASE
      WHEN services.source = 'l402apps' THEN services.source
      WHEN instr(',' || services.source || ',', ',l402apps,') > 0 THEN services.source
      ELSE services.source || ',l402apps'
    END,
    updated_at = CASE
      WHEN services.name IS NOT (CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.name ELSE excluded.name END)
        OR services.description IS NOT (CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.description ELSE excluded.description END)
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
        OR services.hostname IS NOT COALESCE(excluded.hostname, services.hostname)
        OR services.source IS NOT (
          CASE
            WHEN services.source = 'l402apps' THEN services.source
            WHEN instr(',' || services.source || ',', ',l402apps,') > 0 THEN services.source
            ELSE services.source || ',l402apps'
          END
        )
      THEN datetime('now')
      ELSE services.updated_at
    END
    WHERE services.provider_deleted = 0 OR services.provider_deleted IS NULL
  RETURNING *
`)

const findExisting = () => stmt(
  'findExisting',
  "SELECT id, source FROM services WHERE url = ? AND protocol = 'L402' AND (provider_deleted = 0 OR provider_deleted IS NULL)"
)

export async function pollL402Apps() {
  console.log('[l402apps] Starting poll...')

  await fetchBtcUsdRate()
  const btcRate = getCachedBtcUsdRate()

  let html
  try {
    const res = await fetch(L402APPS_URL, { signal: AbortSignal.timeout(10000) })
    if (!res.ok) {
      res.body?.cancel?.().catch?.(() => {})
      console.error(`[l402apps] HTTP ${res.status} fetching ${L402APPS_URL}`)
      recordAggregatorFailure('l402apps', { httpStatus: res.status, error: `HTTP ${res.status}` })
      return { new: 0, updated: 0, errors: 0 }
    }
    html = await res.text()
  } catch (err) {
    console.error(`[l402apps] Fetch error: ${err.message}`)
    recordAggregatorFailure('l402apps', { error: err })
    return { new: 0, updated: 0, errors: 0 }
  }

  const { apis } = parseL402AppsHtml(html)
  console.log(`[l402apps] Parsed ${apis.length} APIs`)

  let newCount = 0
  let updatedCount = 0
  let errorCount = 0

  // Chunks of WRITE_BATCH_SIZE rows per transaction (one commit each), yielding between chunks.
  // Per-row errors are still caught and skipped; see src/util/batch-writes.js.
  await writeInBatches(db, apis, (api) => {
    try {
      const normalized = normalizeApi(api, btcRate)

      // Skip .well-known discovery URLs — metadata documents, not L402 endpoints
      if (normalized.url.includes('/.well-known/')) {
        return
      }

      normalized.hostname = extractHostname(normalized.url)
      const existing = findExisting().get(normalized.url)
      const row = upsertNew().get(normalized)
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
      if (errorCount <= 5) console.error(`[l402apps] Error processing API ${api.name}:`, err.message)
    }
  }, { label: 'l402apps' })

  const totalSynced = newCount + updatedCount
  recordAggregatorSuccess('l402apps', { apiCount: apis.length, dbCount: totalSynced })
  console.log(`[l402apps] Synced ${totalSynced} services (${newCount} new, ${updatedCount} updated${errorCount > 0 ? `, ${errorCount} errors` : ''})`)
  return { new: newCount, updated: updatedCount, errors: errorCount }
}
