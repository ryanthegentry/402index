import db from '../db.js'

const DEMO_KEYWORDS = new Set([
  'demo', 'test', 'example', 'starter', 'template', 'tutorial', 'hello', 'sample', 'placeholder',
])

const TEMPLATE_THRESHOLD = 5

// Pathnames too generic to indicate a template fork
const GENERIC_PATHNAMES = new Set(['/', ''])

function getServicesColumnSet(database) {
  return new Set(database.prepare('PRAGMA table_info(services)').all().map(col => col.name))
}

function isTier1Curated(row) {
  return row?.supply_tier === 'tier1_curated'
}

export function flagTemplates(database = db) {
  const cols = getServicesColumnSet(database)
  const hasSupplyTier = cols.has('supply_tier')
  const rows = hasSupplyTier
    ? database.prepare('SELECT id, url, supply_tier FROM services').all()
    : database.prepare('SELECT id, url FROM services').all()
  const byPathname = new Map()

  for (const row of rows) {
    if (hasSupplyTier && isTier1Curated(row)) continue
    let pathname
    try {
      pathname = new URL(row.url).pathname
    } catch {
      continue
    }
    // Skip generic root paths — every site has "/" so it's not a signal
    if (GENERIC_PATHNAMES.has(pathname)) continue
    if (!byPathname.has(pathname)) byPathname.set(pathname, [])
    byPathname.get(pathname).push(row)
  }

  const update = database.prepare('UPDATE services SET is_template = 1 WHERE id = ?')
  let count = 0

  const txn = database.transaction(() => {
    for (const [, group] of byPathname) {
      const distinctHosts = new Set()
      for (const row of group) {
        try {
          distinctHosts.add(new URL(row.url).hostname)
        } catch { /* skip */ }
      }
      if (distinctHosts.size >= TEMPLATE_THRESHOLD) {
        for (const row of group) {
          if (hasSupplyTier && isTier1Curated(row)) continue
          update.run(row.id)
          count++
        }
      }
    }
  })
  txn()

  return count
}

export function flagDemos(database = db) {
  const cols = getServicesColumnSet(database)
  const hasSupplyTier = cols.has('supply_tier')
  const rows = hasSupplyTier
    ? database.prepare('SELECT id, url, supply_tier FROM services').all()
    : database.prepare('SELECT id, url FROM services').all()
  const update = database.prepare('UPDATE services SET is_demo = 1 WHERE id = ?')
  let count = 0

  const txn = database.transaction(() => {
    for (const row of rows) {
      if (hasSupplyTier && isTier1Curated(row)) continue
      let hostname
      try {
        hostname = new URL(row.url).hostname
      } catch {
        continue
      }
      const segments = hostname.split('.').flatMap(s => s.split('-'))
      if (segments.some(seg => DEMO_KEYWORDS.has(seg))) {
        update.run(row.id)
        count++
      }
    }
  })
  txn()

  return count
}

/**
 * Compute the template/demo flag for every row in JS from a single read.
 * Pure with respect to the database: returns Map(id → { is_template, is_demo }).
 */
export function computeClassification(rows) {
  const byPathname = new Map()
  const hostById = new Map()
  for (const row of rows) {
    if (isTier1Curated(row)) continue
    let parsed
    try { parsed = new URL(row.url) } catch { continue }
    hostById.set(row.id, parsed.hostname)
    if (GENERIC_PATHNAMES.has(parsed.pathname)) continue
    if (!byPathname.has(parsed.pathname)) byPathname.set(parsed.pathname, [])
    byPathname.get(parsed.pathname).push(row.id)
  }

  const templateIds = new Set()
  for (const [, ids] of byPathname) {
    const distinctHosts = new Set(ids.map(id => hostById.get(id)))
    if (distinctHosts.size >= TEMPLATE_THRESHOLD) for (const id of ids) templateIds.add(id)
  }

  const result = new Map()
  for (const row of rows) {
    if (isTier1Curated(row)) {
      result.set(row.id, { is_template: 0, is_demo: 0 })
      continue
    }
    const hostname = hostById.get(row.id)
    const isDemo = hostname !== undefined &&
      hostname.split('.').flatMap(s => s.split('-')).some(seg => DEMO_KEYWORDS.has(seg))
    result.set(row.id, { is_template: templateIds.has(row.id) ? 1 : 0, is_demo: isDemo ? 1 : 0 })
  }
  return result
}

/**
 * Recompute template/demo flags and write only the rows whose flags changed.
 *
 * This used to run `UPDATE services SET is_template = 0, is_demo = 0` (a rewrite of every
 * row, 365k on 2026-12-01) and then re-flag ~57k rows, three full passes on the one Node
 * thread, after every aggregator poll. better-sqlite3 is synchronous, so each run held the
 * event loop for 20-30s on the production volume and the HTTP server answered nothing
 * meanwhile. Flags rarely change between polls, so a diff turns that into one read plus a
 * handful of writes.
 *
 * @returns {{ templates: number, demos: number, changed: number }}
 */
export function classifyServices(database = db) {
  const cols = getServicesColumnSet(database)
  const hasJanitorTemplateCol = cols.has('janitor_flagged_template')
  const hasSupplyTierCol = cols.has('supply_tier')
  const selectCols = [
    'id',
    'url',
    'is_template',
    'is_demo',
    ...(hasJanitorTemplateCol ? ['janitor_flagged_template'] : []),
    ...(hasSupplyTierCol ? ['supply_tier'] : []),
  ].join(', ')
  const rows = database.prepare(`SELECT ${selectCols} FROM services`).all()
  const desired = computeClassification(rows)
  const update = database.prepare('UPDATE services SET is_template = ?, is_demo = ? WHERE id = ?')

  let templates = 0
  let demos = 0
  let changed = 0
  const txn = database.transaction(() => {
    for (const row of rows) {
      const want = desired.get(row.id)
      const curatedRow = hasSupplyTierCol && isTier1Curated(row)
      const wantTemplate = curatedRow
        ? 0
        : ((want.is_template || (hasJanitorTemplateCol && row.janitor_flagged_template ? 1 : 0)) ? 1 : 0)
      const wantDemo = curatedRow ? 0 : want.is_demo
      if (wantTemplate) templates++
      if (wantDemo) demos++
      if ((row.is_template ? 1 : 0) !== wantTemplate || (row.is_demo ? 1 : 0) !== wantDemo) {
        update.run(wantTemplate, wantDemo, row.id)
        changed++
      }
    }
  })
  txn()

  console.log(`[classify] Classified: ${templates} templates, ${demos} demos (${changed} rows changed)`)
  return { templates, demos, changed }
}
