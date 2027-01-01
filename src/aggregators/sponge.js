import { randomUUID } from 'crypto'
import db from '../db.js'
import { normalizeUrl, extractHostname } from '../services/url-normalize.js'
import { categorize } from './l402apps-utils.js'
import { generateEmbedding } from '../services/embeddings.js'
import { writeChunk } from '../util/batch-writes.js'
import { recordAggregatorSuccess, recordAggregatorFailure } from './watchdog.js'

const SPONGE_API = 'https://api.catalog.paysponge.com/api/services'

const stmts = {}
function stmt(key, sql) {
  if (!stmts[key]) stmts[key] = db.prepare(sql)
  return stmts[key]
}

const upsertEndpoint = () => stmt('spongeUpsert', `
  INSERT INTO services (id, name, description, url, protocol, price_usd, payment_asset, payment_network, category, provider, source, source_id, http_method, hostname)
  VALUES (@id, @name, @description, @url, 'x402', @price_usd, 'USDC', @payment_network, @category, @provider, 'sponge', @source_id, @http_method, @hostname)
  ON CONFLICT(url, protocol) DO UPDATE SET
    name = CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.name ELSE excluded.name END,
    description = CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.description ELSE COALESCE(excluded.description, services.description) END,
    price_usd = CASE WHEN services.supply_tier = 'tier1_curated' THEN services.price_usd ELSE COALESCE(excluded.price_usd, services.price_usd) END,
    payment_network = CASE WHEN services.supply_tier = 'tier1_curated' THEN services.payment_network ELSE COALESCE(excluded.payment_network, services.payment_network) END,
    category = CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.category ELSE CASE WHEN services.category = 'uncategorized' THEN excluded.category ELSE services.category END END,
    provider = CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.provider ELSE COALESCE(excluded.provider, services.provider) END,
    http_method = CASE WHEN services.supply_tier = 'tier1_curated' THEN services.http_method ELSE COALESCE(excluded.http_method, services.http_method) END,
    hostname = COALESCE(excluded.hostname, services.hostname),
    source = CASE
      WHEN services.source = 'sponge' THEN services.source
      WHEN instr(',' || services.source || ',', ',sponge,') > 0 THEN services.source
      ELSE services.source || ',sponge'
    END,
    updated_at = CASE
      WHEN services.name IS NOT (CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.name ELSE excluded.name END)
        OR services.description IS NOT (CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.description ELSE COALESCE(excluded.description, services.description) END)
        OR services.price_usd IS NOT (CASE WHEN services.supply_tier = 'tier1_curated' THEN services.price_usd ELSE COALESCE(excluded.price_usd, services.price_usd) END)
        OR services.payment_network IS NOT (CASE WHEN services.supply_tier = 'tier1_curated' THEN services.payment_network ELSE COALESCE(excluded.payment_network, services.payment_network) END)
        OR services.category IS NOT (CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.category ELSE CASE WHEN services.category = 'uncategorized' THEN excluded.category ELSE services.category END END)
        OR services.provider IS NOT (CASE WHEN services.domain_verified = 1 OR services.supply_tier = 'tier1_curated' THEN services.provider ELSE COALESCE(excluded.provider, services.provider) END)
        OR services.http_method IS NOT (CASE WHEN services.supply_tier = 'tier1_curated' THEN services.http_method ELSE COALESCE(excluded.http_method, services.http_method) END)
        OR services.hostname IS NOT COALESCE(excluded.hostname, services.hostname)
        OR services.source IS NOT (
          CASE
            WHEN services.source = 'sponge' THEN services.source
            WHEN instr(',' || services.source || ',', ',sponge,') > 0 THEN services.source
            ELSE services.source || ',sponge'
          END
        )
      THEN datetime('now')
      ELSE services.updated_at
    END
    WHERE services.provider_deleted = 0 OR services.provider_deleted IS NULL
  RETURNING *
`)

const findExisting = () => stmt(
  'spongeFindExisting',
  "SELECT id FROM services WHERE url = ? AND protocol = 'x402' AND (provider_deleted = 0 OR provider_deleted IS NULL)"
)

const NETWORK_MAP = { base: 'Base', solana: 'Solana', polygon: 'Polygon', tempo: 'Tempo' }

function mapNetwork(network) {
  return NETWORK_MAP[network] || network
}

export async function pollSponge() {
  console.log('[sponge] Starting poll...')

  let listing
  try {
    const res = await fetch(SPONGE_API, { signal: AbortSignal.timeout(15000) })
    if (!res.ok) {
      res.body?.cancel?.().catch?.(() => {})
      console.error(`[sponge] HTTP ${res.status} fetching listing`)
      recordAggregatorFailure('sponge', { httpStatus: res.status, error: `HTTP ${res.status}` })
      return { new: 0, updated: 0, errors: 0 }
    }
    listing = await res.json()
  } catch (err) {
    console.error(`[sponge] Fetch error: ${err.message}`)
    recordAggregatorFailure('sponge', { error: err })
    return { new: 0, updated: 0, errors: 0 }
  }

  const services = Array.isArray(listing) ? listing : listing.data || []
  console.log(`[sponge] Found ${services.length} services`)

  let newCount = 0
  let updatedCount = 0
  let errorCount = 0

  for (const svc of services) {
    try {
      // Fetch service detail for individual endpoints
      const detailRes = await fetch(`${SPONGE_API}/${svc.id}`, { signal: AbortSignal.timeout(10000) })
      if (!detailRes.ok) {
        detailRes.body?.cancel?.().catch?.(() => {})
        errorCount++
        if (errorCount <= 5) console.error(`[sponge] HTTP ${detailRes.status} fetching detail for ${svc.name}`)
        continue
      }
      const detailJson = await detailRes.json()
      const detail = detailJson.data || detailJson

      const configs = svc.paymentsProtocolConfig || []
      const x402Config = configs.find(c => c.protocol === 'x402')
      if (!x402Config) continue

      const baseUrl = x402Config.baseUrl
      if (!baseUrl || typeof baseUrl !== 'string' || !baseUrl.trim()) continue
      const networks = (x402Config.networks || []).map(mapNetwork)
      const paymentNetwork = networks.join(', ') || 'Base'

      const endpoints = detail.endpoints || []
      // One transaction per service (its endpoints are one commit, not one fsync each: 2.4-3.3s
      // blocks on 2026-12-01). An error still stops this service's remaining endpoints, keeps
      // the ones already written, and counts once, as before.
      let endpointError = null
      writeChunk(db, [endpoints], () => {
        try {
          for (const ep of endpoints) {
            const path = typeof ep?.path === 'string' ? ep.path : ''
            const fullUrl = normalizeUrl(`${baseUrl}${path}`)
            const hostname = fullUrl ? extractHostname(fullUrl) : null
            if (!fullUrl || !hostname) continue
            const priceUsd = ep.price != null ? ep.price / 1_000_000 : null

            const record = {
              id: randomUUID(),
              name: `${svc.name}: ${ep.description || path}`,
              description: ep.description || ep.instructions || null,
              url: fullUrl,
              price_usd: priceUsd,
              payment_network: paymentNetwork,
              category: svc.category ? svc.category.replace(/_/g, '/') : categorize({ description: svc.description || '' }),
              provider: svc.name,
              source_id: ep.id || svc.id,
              http_method: (ep.httpMethod || 'GET').toUpperCase(),
              hostname,
            }

            const existing = findExisting().get(fullUrl)
            const row = upsertEndpoint().get(record)
            if (!row) continue
            if (existing) updatedCount++
            else {
              newCount++
              if (row.registered_at === row.updated_at) {
                setImmediate(() => generateEmbedding(row.id).catch(() => {}))
              }
            }
          }
        } catch (err) {
          endpointError = err
        }
      }, { label: 'sponge' })
      if (endpointError) throw endpointError
    } catch (err) {
      errorCount++
      if (errorCount <= 5) console.error(`[sponge] Error processing ${svc.name}:`, err.message)
    }
  }

  const totalSynced = newCount + updatedCount
  recordAggregatorSuccess('sponge', { apiCount: services.length, dbCount: totalSynced })
  console.log(`[sponge] Synced ${totalSynced} endpoints (${newCount} new, ${updatedCount} updated${errorCount > 0 ? `, ${errorCount} errors` : ''})`)
  return { new: newCount, updated: updatedCount, errors: errorCount }
}
