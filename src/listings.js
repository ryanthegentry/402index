import { readdirSync, readFileSync, existsSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import yaml from 'js-yaml'
import { randomUUID } from 'crypto'
import db from './db.js'
import { normalizeUrl, extractHostname } from './services/url-normalize.js'
import { generateEmbedding } from './services/embeddings.js'
import { syncCuratedManifests } from './aggregators/curated-top10.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const LISTINGS_DIR = join(__dirname, '..', 'listings')
const FEATURED_FILE = join(LISTINGS_DIR, 'featured.yaml')

// WeakMap-isolated prepared statement cache keyed by database instance
const stmtCache = new WeakMap()

const UPSERT_LISTING_SQL = `
  INSERT INTO services (id, name, description, url, protocol, price_sats, price_usd, payment_asset, payment_network, category, input_schema, output_schema, provider, source, source_id, hostname)
  VALUES (@id, @name, @description, @url, @protocol, @price_sats, @price_usd, @payment_asset, @payment_network, @category, @input_schema, @output_schema, @provider, 'exclusive', @source_id, @hostname)
  ON CONFLICT(url, protocol) DO UPDATE SET
    name = excluded.name,
    description = excluded.description,
    price_sats = excluded.price_sats,
    price_usd = excluded.price_usd,
    payment_asset = excluded.payment_asset,
    payment_network = excluded.payment_network,
    category = excluded.category,
    input_schema = excluded.input_schema,
    output_schema = excluded.output_schema,
    provider = excluded.provider,
    hostname = COALESCE(excluded.hostname, services.hostname),
    updated_at = datetime('now')
  WHERE services.name IS NOT excluded.name
     OR services.description IS NOT excluded.description
     OR services.price_sats IS NOT excluded.price_sats
     OR services.price_usd IS NOT excluded.price_usd
     OR services.payment_asset IS NOT excluded.payment_asset
     OR services.payment_network IS NOT excluded.payment_network
     OR services.category IS NOT excluded.category
     OR services.input_schema IS NOT excluded.input_schema
     OR services.output_schema IS NOT excluded.output_schema
     OR services.provider IS NOT excluded.provider
     OR services.hostname IS NOT COALESCE(excluded.hostname, services.hostname)
  RETURNING id
`

function getCachedStmts(database) {
  let cached = stmtCache.get(database)
  if (!cached) {
    cached = {}
    stmtCache.set(database, cached)
  }
  return cached
}

function getUpsertStmt(database) {
  const cached = getCachedStmts(database)
  if (!cached.upsert) {
    cached.upsert = database.prepare(UPSERT_LISTING_SQL)
  }
  return cached.upsert
}

function getRetireExampleTestStmt(database) {
  const cached = getCachedStmts(database)
  if (!cached.retireExampleTest) {
    const cols = new Set(database.prepare('PRAGMA table_info(services)').all().map(c => c.name))
    const hasRetiredMeta = cols.has('retired_batch') && cols.has('retired_at')
    const sql = hasRetiredMeta
      ? `UPDATE services
         SET status = 'retired',
             retired_batch = 'example-test-cleanup',
             retired_at = datetime('now'),
             updated_at = datetime('now')
         WHERE url = 'https://httpstat.us/402'
           AND protocol = 'x402'
           AND (source = 'exclusive' OR source_id = 'example-test.yaml')
           AND (status IS NULL OR status != 'retired')`
      : `UPDATE services
         SET status = 'retired',
             updated_at = datetime('now')
         WHERE url = 'https://httpstat.us/402'
           AND protocol = 'x402'
           AND (source = 'exclusive' OR source_id = 'example-test.yaml')
           AND (status IS NULL OR status != 'retired')`
    cached.retireExampleTest = database.prepare(sql)
  }
  return cached.retireExampleTest
}

/**
 * Load exclusive YAML listing files from listingsDir and upsert into database in a single transaction.
 * @param {import('better-sqlite3').Database} [database]
 * @param {{ listingsDir?: string, embedFn?: (id: string) => Promise<any> }} [options]
 * @returns {number} Number of listings successfully loaded
 */
export function loadListings(database = db, { listingsDir = LISTINGS_DIR, embedFn = generateEmbedding } = {}) {
  let files
  try {
    files = readdirSync(listingsDir).filter(
      f =>
        (f.endsWith('.yaml') || f.endsWith('.yml')) &&
        f !== 'featured.yaml' &&
        f !== 'example-test.yaml' &&
        f !== 'example-test.yml'
    )
  } catch {
    return 0
  }

  const parsedListings = []
  for (const file of files) {
    try {
      const content = readFileSync(join(listingsDir, file), 'utf8')
      const listing = yaml.load(content)
      if (!listing || !listing.url || !listing.protocol) {
        console.warn(`[listings] Skipping ${file}: missing required fields`)
        continue
      }

      const listingUrl = normalizeUrl(listing.url)
      parsedListings.push({
        file,
        params: {
          id: randomUUID(),
          name: listing.name || 'Unknown',
          description: listing.description || null,
          url: listingUrl,
          protocol: listing.protocol,
          hostname: extractHostname(listingUrl),
          price_sats: listing.price_sats || null,
          price_usd: listing.price_usd || null,
          payment_asset: listing.payment_asset || null,
          payment_network: listing.payment_network || null,
          category: listing.category || 'uncategorized',
          input_schema: listing.input ? JSON.stringify(listing.input) : null,
          output_schema: listing.output ? JSON.stringify(listing.output) : null,
          provider: listing.provider || null,
          source_id: file,
        },
      })
    } catch (err) {
      console.error(`[listings] Error loading ${file}:`, err.message)
    }
  }

  let loaded = 0
  const newIds = []

  if (parsedListings.length > 0) {
    const upsertStmt = getUpsertStmt(database)
    const txn = database.transaction(() => {
      for (const { file, params } of parsedListings) {
        try {
          const candidateId = params.id
          const row = upsertStmt.get(params)
          if (row && row.id === candidateId) {
            newIds.push(row.id)
          }
          loaded++
        } catch (err) {
          console.error(`[listings] Error loading ${file}:`, err.message)
        }
      }
    })
    txn()
  }

  getRetireExampleTestStmt(database).run()

  for (const id of newIds) {
    setImmediate(() => {
      try {
        Promise.resolve(embedFn(id)).catch(() => {})
      } catch {
        // ignore
      }
    })
  }

  console.log(`[listings] Loaded ${loaded} exclusive listing(s) from YAML`)
  return loaded
}

/**
 * Load curated Tier 1 Group A YAML manifests from listings/curated/ into SQLite.
 * Offline transactional sync only (zero network I/O, zero embedding calls).
 * @param {import('better-sqlite3').Database} [database]
 * @param {{ manifestsDir?: string }} [options]
 */
export function loadCuratedListings(database = db, { manifestsDir } = {}) {
  try {
    const result = syncCuratedManifests({ database, manifestsDir })
    console.log(
      `[listings] Synced ${result.synced} curated listing(s) ` +
      `(${result.created} new, ${result.updated} updated` +
      `${result.skippedTombstones > 0 ? `, ${result.skippedTombstones} tombstoned` : ''})`
    )
    return result
  } catch (err) {
    console.error('[listings] Error loading curated listings:', err.message)
    return {
      synced: 0,
      created: 0,
      updated: 0,
      skippedTombstones: 0,
      capabilitiesUpserted: 0,
      capabilitiesPruned: 0,
      fallbacksUpserted: 0,
      fallbacksPruned: 0,
      error: err.message,
    }
  }
}

/**
 * Read featured.yaml and set/unset the featured flag on matching services in DB.
 * @returns {void}
 */
export function loadFeatured() {
  if (!existsSync(FEATURED_FILE)) return

  try {
    const content = readFileSync(FEATURED_FILE, 'utf8')
    const data = yaml.load(content)
    const urls = (data?.featured_urls || []).map(e => normalizeUrl(e.url)).filter(Boolean)
    if (urls.length === 0) return

    // Idempotent: unfeatured anything NOT in the list, then feature everything that IS
    const placeholders = urls.map(() => '?').join(',')
    db.prepare(`UPDATE services SET featured = 0 WHERE featured = 1 AND url NOT IN (${placeholders})`).run(...urls)
    const result = db.prepare(`UPDATE services SET featured = 1 WHERE url IN (${placeholders}) AND featured = 0`).run(...urls)

    // Log unmatched featured URLs (actionable warnings)
    const matchedUrls = db.prepare(`SELECT url FROM services WHERE url IN (${placeholders})`).all(...urls).map(r => r.url)
    const matchedSet = new Set(matchedUrls)
    const unmatched = urls.filter(u => !matchedSet.has(u))
    if (unmatched.length > 0) {
      for (const url of unmatched) {
        console.warn(`[featured] URL not found in DB: ${url}`)
      }
    }
  } catch (err) {
    console.error('[featured] Error loading featured.yaml:', err.message)
  }
}
