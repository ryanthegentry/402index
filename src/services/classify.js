import { setImmediate as nextTurn } from 'node:timers/promises'
import db from '../db.js'

const DEFAULT_CLASSIFY_CHUNK_ROWS = 2_000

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

function hasSourceToken(source, token) {
  if (typeof source !== 'string' || !source) return false
  return source.split(',').some(part => part.trim() === token)
}

export function isTemplateExempt(row) {
  return (
    isTier1Curated(row) ||
    Number(row?.domain_verified) === 1 ||
    Number(row?.featured) === 1 ||
    hasSourceToken(row?.source, 'exclusive')
  )
}

function isActiveRow(row) {
  if (Number(row?.provider_deleted) === 1) return false
  if (row?.status != null && row.status !== 'active') return false
  return true
}

function buildActiveWhereClauses(cols) {
  const clauses = []
  if (cols.has('status')) clauses.push("(status = 'active' OR status IS NULL)")
  if (cols.has('provider_deleted')) clauses.push('(provider_deleted = 0 OR provider_deleted IS NULL)')
  return clauses
}

function buildActiveWhereClause(cols) {
  const clauses = buildActiveWhereClauses(cols)
  return clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : ''
}

export function flagTemplates(database = db) {
  const cols = getServicesColumnSet(database)
  const selectCols = [
    'id',
    'url',
    ...(cols.has('supply_tier') ? ['supply_tier'] : []),
    ...(cols.has('domain_verified') ? ['domain_verified'] : []),
    ...(cols.has('featured') ? ['featured'] : []),
    ...(cols.has('source') ? ['source'] : []),
  ].join(', ')
  const whereClause = buildActiveWhereClause(cols)
  const rows = database.prepare(`SELECT ${selectCols} FROM services${whereClause}`).all()
  const byPathname = new Map()

  for (const row of rows) {
    if (!isActiveRow(row) || isTemplateExempt(row)) continue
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
          if (!isActiveRow(row) || isTemplateExempt(row)) continue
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
    if (!isActiveRow(row) || isTemplateExempt(row) || GENERIC_PATHNAMES.has(parsed.pathname)) continue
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
    ...(cols.has('domain_verified') ? ['domain_verified'] : []),
    ...(cols.has('featured') ? ['featured'] : []),
    ...(cols.has('source') ? ['source'] : []),
  ].join(', ')
  const whereClause = buildActiveWhereClause(cols)
  const rows = database.prepare(`SELECT ${selectCols} FROM services${whereClause}`).all()
  const desired = computeClassification(rows)
  const update = database.prepare('UPDATE services SET is_template = ?, is_demo = ? WHERE id = ?')

  let templates = 0
  let demos = 0
  let changed = 0
  const txn = database.transaction(() => {
    for (const row of rows) {
      const want = desired.get(row.id)
      const wantTemplate = isTemplateExempt(row)
        ? 0
        : ((want.is_template || (hasJanitorTemplateCol && row.janitor_flagged_template ? 1 : 0)) ? 1 : 0)
      const wantDemo = (hasSupplyTierCol && isTier1Curated(row)) ? 0 : want.is_demo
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

/**
 * Chunked, setImmediate-yielded template/demo classification.
 * Reads all active rows in bounded rowid chunks, runs global pathname template/demo
 * detection across JS slices, and writes only changed rows in chunked transactions
 * (zero write transactions when changed === 0).
 */
export async function classifyServicesAsync(
  database = db,
  { chunkRows = DEFAULT_CLASSIFY_CHUNK_ROWS, shouldAbort } = {},
) {
  const isAborted = () => Boolean(shouldAbort?.() || database?.open === false)
  if (isAborted()) return { templates: 0, demos: 0, changed: 0, aborted: true }

  const effectiveChunkRows = Number.isFinite(chunkRows) && chunkRows >= 1
    ? Math.trunc(chunkRows)
    : DEFAULT_CLASSIFY_CHUNK_ROWS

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
    ...(cols.has('domain_verified') ? ['domain_verified'] : []),
    ...(cols.has('featured') ? ['featured'] : []),
    ...(cols.has('source') ? ['source'] : []),
  ].join(', ')

  const activeClauses = buildActiveWhereClauses(cols)
  const whereSql = [...activeClauses, 'rowid > ?', 'rowid <= ?'].join(' AND ')
  const bounds = database.prepare('SELECT MIN(rowid) AS lo, MAX(rowid) AS hi FROM services').get()
  const chunkStmt = database.prepare(`SELECT ${selectCols} FROM services NOT INDEXED WHERE ${whereSql}`)

  // 1. Read all active rows in bounded rowid chunks, yielding between chunks.
  const rows = []
  for (let from = (bounds?.lo ?? 1) - 1; bounds?.hi != null && from < bounds.hi; from += effectiveChunkRows) {
    if (isAborted()) return { templates: 0, demos: 0, changed: 0, aborted: true }
    const batch = chunkStmt.all(from, from + effectiveChunkRows)
    for (const row of batch) rows.push(row)
    await nextTurn()
    if (isAborted()) return { templates: 0, demos: 0, changed: 0, aborted: true }
  }

  // 2. Global pathname/host indexing across JS slices (yielding between slices) so
  //    5+ distinct-host template clusters spanning rowid chunks match classifyServices().
  const byPathname = new Map()
  const hostById = new Map()
  for (let i = 0; i < rows.length; i += effectiveChunkRows) {
    const end = Math.min(i + effectiveChunkRows, rows.length)
    for (let j = i; j < end; j++) {
      const row = rows[j]
      if (isTier1Curated(row)) continue
      let parsed
      try { parsed = new URL(row.url) } catch { continue }
      hostById.set(row.id, parsed.hostname)
      if (!isActiveRow(row) || isTemplateExempt(row) || GENERIC_PATHNAMES.has(parsed.pathname)) continue
      if (!byPathname.has(parsed.pathname)) byPathname.set(parsed.pathname, [])
      byPathname.get(parsed.pathname).push(row.id)
    }
    await nextTurn()
    if (isAborted()) return { templates: 0, demos: 0, changed: 0, aborted: true }
  }

  const templateIds = new Set()
  let pathCount = 0
  for (const [, ids] of byPathname) {
    const distinctHosts = new Set(ids.map(id => hostById.get(id)))
    if (distinctHosts.size >= TEMPLATE_THRESHOLD) {
      for (const id of ids) templateIds.add(id)
    }
    pathCount++
    if (pathCount % effectiveChunkRows === 0) {
      await nextTurn()
      if (isAborted()) return { templates: 0, demos: 0, changed: 0, aborted: true }
    }
  }

  // 3. Evaluate desired flags and collect only changed rows.
  let templates = 0
  let demos = 0
  const diffs = []
  for (let i = 0; i < rows.length; i += effectiveChunkRows) {
    const end = Math.min(i + effectiveChunkRows, rows.length)
    for (let j = i; j < end; j++) {
      const row = rows[j]
      let wantTemplate
      let wantDemo
      if (isTier1Curated(row)) {
        wantTemplate = 0
        wantDemo = 0
      } else {
        const hostname = hostById.get(row.id)
        const isDemo = hostname !== undefined &&
          hostname.split('.').flatMap(s => s.split('-')).some(seg => DEMO_KEYWORDS.has(seg))
        const computedTemplate = templateIds.has(row.id) ? 1 : 0
        wantTemplate = isTemplateExempt(row)
          ? 0
          : ((computedTemplate || (hasJanitorTemplateCol && row.janitor_flagged_template ? 1 : 0)) ? 1 : 0)
        wantDemo = (hasSupplyTierCol && isTier1Curated(row)) ? 0 : (isDemo ? 1 : 0)
      }
      if (wantTemplate) templates++
      if (wantDemo) demos++
      if ((row.is_template ? 1 : 0) !== wantTemplate || (row.is_demo ? 1 : 0) !== wantDemo) {
        diffs.push({ id: row.id, is_template: wantTemplate, is_demo: wantDemo })
      }
    }
    await nextTurn()
    if (isAborted()) return { templates, demos, changed: 0, aborted: true }
  }

  // 4. Zero write transactions when nothing changed.
  if (diffs.length === 0) {
    console.log(`[classify] Classified: ${templates} templates, ${demos} demos (0 rows changed)`)
    return { templates, demos, changed: 0 }
  }

  const update = database.prepare('UPDATE services SET is_template = ?, is_demo = ? WHERE id = ?')
  const writeChunk = database.transaction((slice) => {
    for (const d of slice) {
      update.run(d.is_template, d.is_demo, d.id)
    }
  })

  let changed = 0
  for (let i = 0; i < diffs.length; i += effectiveChunkRows) {
    if (isAborted()) return { templates, demos, changed, aborted: true }
    const slice = diffs.slice(i, i + effectiveChunkRows)
    writeChunk(slice)
    changed += slice.length
    if (i + effectiveChunkRows < diffs.length) {
      await nextTurn()
      if (isAborted()) return { templates, demos, changed, aborted: true }
    }
  }

  console.log(`[classify] Classified: ${templates} templates, ${demos} demos (${changed} rows changed)`)
  return { templates, demos, changed }
}
