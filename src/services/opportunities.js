/**
 * Ecosystem gap analysis for developer recruitment.
 * Identifies categories with poor coverage, missing protocols,
 * single-provider dependencies, and failing services.
 */

import { LISTED } from './visibility.js'

const ACTIVE_FILTER = LISTED

export const OPPORTUNITY_PROTOCOLS = ['L402', 'x402', 'MPP']

const PROTOCOL_ALLOWLIST = new Map([
  ['l402', 'L402'],
  ['x402', 'x402'],
  ['mpp', 'MPP'],
])

/**
 * Normalize an untrusted protocol filter to one of 'L402', 'x402', or 'MPP'.
 * Returns null for non-strings, arrays, empty strings, or unknown values.
 */
export function normalizeOpportunityProtocol(raw) {
  if (typeof raw !== 'string') return null
  return PROTOCOL_ALLOWLIST.get(raw.trim().toLowerCase()) ?? null
}

function formatOrList(items) {
  if (items.length <= 1) return items[0] || ''
  if (items.length === 2) return `${items[0]} or ${items[1]}`
  return `${items.slice(0, -1).join(', ')}, or ${items[items.length - 1]}`
}

/**
 * Find ecosystem opportunities (gaps) for developers.
 * @param {Database} db
 * @param {{ protocol?: string }} opts
 * @returns {Array<object>} Array of opportunity objects
 */
export function findOpportunities(db, { protocol } = {}) {
  const normalizedProtocol = normalizeOpportunityProtocol(protocol)
  const protocolClause = normalizedProtocol ? ' AND protocol = ?' : ''
  const protocolParams = normalizedProtocol ? [normalizedProtocol] : []
  const opportunities = []

  // 1. Category gaps: categories with <=2 healthy endpoints but >0 total
  const gaps = db.prepare(`
    SELECT category,
      COUNT(*) as total,
      SUM(CASE WHEN health_status = 'healthy' THEN 1 ELSE 0 END) as healthy,
      SUM(CASE WHEN protocol = 'L402' THEN 1 ELSE 0 END) as l402_count,
      SUM(CASE WHEN protocol = 'x402' THEN 1 ELSE 0 END) as x402_count,
      SUM(CASE WHEN protocol = 'MPP' THEN 1 ELSE 0 END) as mpp_count
    FROM services
    WHERE ${ACTIVE_FILTER} AND category IS NOT NULL${protocolClause}
    GROUP BY category
    HAVING healthy <= 2 AND total >= 3
    ORDER BY total DESC
  `).all(...protocolParams)

  for (const row of gaps) {
    const providers = getProviders(db, row.category, normalizedProtocol)
    opportunities.push({
      type: 'gap',
      category: row.category,
      total_endpoints: row.total,
      healthy_endpoints: row.healthy,
      protocol_coverage: { L402: row.l402_count, x402: row.x402_count, MPP: row.mpp_count },
      provider_count: providers.size,
      providers: [...providers],
      suggestion: `Only ${row.healthy} of ${row.total} endpoints are healthy in ${row.category}. Opportunity for a reliable provider.`,
    })
  }

  // 2. Protocol gaps: categories missing at least one of L402, x402, MPP
  if (!normalizedProtocol) {
    const protocolGaps = db.prepare(`
      SELECT category,
        COUNT(*) as total,
        SUM(CASE WHEN health_status = 'healthy' THEN 1 ELSE 0 END) as healthy,
        SUM(CASE WHEN protocol = 'L402' THEN 1 ELSE 0 END) as l402_count,
        SUM(CASE WHEN protocol = 'x402' THEN 1 ELSE 0 END) as x402_count,
        SUM(CASE WHEN protocol = 'MPP' THEN 1 ELSE 0 END) as mpp_count
      FROM services
      WHERE ${ACTIVE_FILTER} AND category IS NOT NULL
      GROUP BY category
      HAVING (l402_count = 0 OR x402_count = 0 OR mpp_count = 0) AND total >= 2
      ORDER BY total DESC
    `).all()

    for (const row of protocolGaps) {
      // Skip if already flagged as gap
      if (opportunities.some(o => o.category === row.category && o.type === 'gap')) continue

      const coverage = { L402: row.l402_count, x402: row.x402_count, MPP: row.mpp_count }
      const present = OPPORTUNITY_PROTOCOLS.filter(p => coverage[p] > 0)
      const missing = OPPORTUNITY_PROTOCOLS.filter(p => coverage[p] === 0)
      const missingText = formatOrList(missing)
      const suggestion = present.length > 0
        ? `${row.category} has ${present.map(p => `${coverage[p]} ${p}`).join(', ')} but no ${missingText} endpoints. ${missingText} provider needed.`
        : `${row.category} has ${row.total} endpoints but no ${missingText} endpoints. ${missingText} provider needed.`
      const providers = getProviders(db, row.category, null)
      opportunities.push({
        type: 'protocol_gap',
        category: row.category,
        total_endpoints: row.total,
        healthy_endpoints: row.healthy,
        protocol_coverage: coverage,
        provider_count: providers.size,
        providers: [...providers],
        suggestion,
      })
    }
  }

  // 3. Single-provider categories (>=2 endpoints, all same host)
  const allCategories = db.prepare(`
    SELECT category, url
    FROM services
    WHERE ${ACTIVE_FILTER} AND category IS NOT NULL${protocolClause}
  `).all(...protocolParams)

  const categoryHosts = new Map()
  for (const row of allCategories) {
    let host
    try { host = new URL(row.url).hostname } catch { continue }
    if (!categoryHosts.has(row.category)) categoryHosts.set(row.category, new Set())
    categoryHosts.get(row.category).add(host)
  }

  for (const [category, hosts] of categoryHosts) {
    if (hosts.size === 1) {
      // Get count for this category
      const countRow = db.prepare(`
        SELECT COUNT(*) as total,
          SUM(CASE WHEN health_status = 'healthy' THEN 1 ELSE 0 END) as healthy,
          SUM(CASE WHEN protocol = 'L402' THEN 1 ELSE 0 END) as l402_count,
          SUM(CASE WHEN protocol = 'x402' THEN 1 ELSE 0 END) as x402_count,
          SUM(CASE WHEN protocol = 'MPP' THEN 1 ELSE 0 END) as mpp_count
        FROM services
        WHERE ${ACTIVE_FILTER} AND category = ?${protocolClause}
      `).get(category, ...protocolParams)

      if (countRow.total < 2) continue // Not interesting for single-endpoint categories
      if (opportunities.some(o => o.category === category && o.type === 'single_provider')) continue

      opportunities.push({
        type: 'single_provider',
        category,
        total_endpoints: countRow.total,
        healthy_endpoints: countRow.healthy,
        protocol_coverage: { L402: countRow.l402_count, x402: countRow.x402_count, MPP: countRow.mpp_count },
        provider_count: 1,
        providers: [...hosts],
        suggestion: `All ${countRow.total} endpoints in ${category} are from ${[...hosts][0]}. Diversity opportunity.`,
      })
    }
  }

  // 4. Failing services: categories with >=2 down endpoints
  const failing = db.prepare(`
    SELECT category,
      COUNT(*) as total,
      SUM(CASE WHEN health_status = 'healthy' THEN 1 ELSE 0 END) as healthy,
      SUM(CASE WHEN health_status = 'down' THEN 1 ELSE 0 END) as down_count,
      SUM(CASE WHEN protocol = 'L402' THEN 1 ELSE 0 END) as l402_count,
      SUM(CASE WHEN protocol = 'x402' THEN 1 ELSE 0 END) as x402_count,
      SUM(CASE WHEN protocol = 'MPP' THEN 1 ELSE 0 END) as mpp_count
    FROM services
    WHERE ${ACTIVE_FILTER} AND category IS NOT NULL${protocolClause}
    GROUP BY category
    HAVING down_count >= 2
    ORDER BY down_count DESC
  `).all(...protocolParams)

  for (const row of failing) {
    if (opportunities.some(o => o.category === row.category && o.type === 'failing')) continue

    const providers = getProviders(db, row.category, normalizedProtocol)
    opportunities.push({
      type: 'failing',
      category: row.category,
      total_endpoints: row.total,
      healthy_endpoints: row.healthy,
      protocol_coverage: { L402: row.l402_count, x402: row.x402_count, MPP: row.mpp_count },
      provider_count: providers.size,
      providers: [...providers],
      suggestion: `${row.down_count} endpoints in ${row.category} are down. Replacement opportunity.`,
    })
  }

  return opportunities
}

function getProviders(db, category, normalizedProtocol) {
  const rows = normalizedProtocol
    ? db.prepare(`
        SELECT url FROM services
        WHERE ${ACTIVE_FILTER} AND category = ? AND protocol = ?
      `).all(category, normalizedProtocol)
    : db.prepare(`
        SELECT url FROM services
        WHERE ${ACTIVE_FILTER} AND category = ?
      `).all(category)

  const hosts = new Set()
  for (const row of rows) {
    try { hosts.add(new URL(row.url).hostname) } catch { /* skip */ }
  }
  return hosts
}
