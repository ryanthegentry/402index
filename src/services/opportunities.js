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

  // Single-scan aggregation per category avoids N+1 per-category queries
  // (which collapsed onto idx_services_active_protocol_id and locked the event loop).
  const rows = db.prepare(`
    SELECT category, url, health_status, protocol
    FROM services
    WHERE ${ACTIVE_FILTER} AND category IS NOT NULL${protocolClause}
  `).all(...protocolParams)

  const byCategory = new Map()
  for (const row of rows) {
    let stats = byCategory.get(row.category)
    if (!stats) {
      stats = {
        category: row.category,
        total: 0,
        healthy: 0,
        down_count: 0,
        l402_count: 0,
        x402_count: 0,
        mpp_count: 0,
        hosts: new Set(),
      }
      byCategory.set(row.category, stats)
    }
    stats.total++
    if (row.health_status === 'healthy') stats.healthy++
    else if (row.health_status === 'down') stats.down_count++
    if (row.protocol === 'L402') stats.l402_count++
    else if (row.protocol === 'x402') stats.x402_count++
    else if (row.protocol === 'MPP') stats.mpp_count++
    try {
      stats.hosts.add(new URL(row.url).hostname)
    } catch { /* skip */ }
  }

  const categories = [...byCategory.values()]
  const opportunities = []
  const gapCategories = new Set()

  // 1. Category gaps: categories with <=2 healthy endpoints and >=3 total
  const gaps = categories
    .filter(row => row.healthy <= 2 && row.total >= 3)
    .sort((a, b) => b.total - a.total)

  for (const row of gaps) {
    gapCategories.add(row.category)
    opportunities.push({
      type: 'gap',
      category: row.category,
      total_endpoints: row.total,
      healthy_endpoints: row.healthy,
      protocol_coverage: { L402: row.l402_count, x402: row.x402_count, MPP: row.mpp_count },
      provider_count: row.hosts.size,
      providers: [...row.hosts],
      suggestion: `Only ${row.healthy} of ${row.total} endpoints are healthy in ${row.category}. Opportunity for a reliable provider.`,
    })
  }

  // 2. Protocol gaps: categories missing at least one of L402, x402, MPP
  if (!normalizedProtocol) {
    const protocolGaps = categories
      .filter(row => (row.l402_count === 0 || row.x402_count === 0 || row.mpp_count === 0) && row.total >= 2 && !gapCategories.has(row.category))
      .sort((a, b) => b.total - a.total)

    for (const row of protocolGaps) {
      const coverage = { L402: row.l402_count, x402: row.x402_count, MPP: row.mpp_count }
      const present = OPPORTUNITY_PROTOCOLS.filter(p => coverage[p] > 0)
      const missing = OPPORTUNITY_PROTOCOLS.filter(p => coverage[p] === 0)
      const missingText = formatOrList(missing)
      const suggestion = present.length > 0
        ? `${row.category} has ${present.map(p => `${coverage[p]} ${p}`).join(', ')} but no ${missingText} endpoints. ${missingText} provider needed.`
        : `${row.category} has ${row.total} endpoints but no ${missingText} endpoints. ${missingText} provider needed.`
      opportunities.push({
        type: 'protocol_gap',
        category: row.category,
        total_endpoints: row.total,
        healthy_endpoints: row.healthy,
        protocol_coverage: coverage,
        provider_count: row.hosts.size,
        providers: [...row.hosts],
        suggestion,
      })
    }
  }

  // 3. Single-provider categories (>=2 endpoints, all valid URLs on same host)
  for (const row of categories) {
    if (row.hosts.size === 1 && row.total >= 2) {
      const providers = [...row.hosts]
      opportunities.push({
        type: 'single_provider',
        category: row.category,
        total_endpoints: row.total,
        healthy_endpoints: row.healthy,
        protocol_coverage: { L402: row.l402_count, x402: row.x402_count, MPP: row.mpp_count },
        provider_count: 1,
        providers,
        suggestion: `All ${row.total} endpoints in ${row.category} are from ${providers[0]}. Diversity opportunity.`,
      })
    }
  }

  // 4. Failing services: categories with >=2 down endpoints
  const failing = categories
    .filter(row => row.down_count >= 2)
    .sort((a, b) => b.down_count - a.down_count)

  for (const row of failing) {
    opportunities.push({
      type: 'failing',
      category: row.category,
      total_endpoints: row.total,
      healthy_endpoints: row.healthy,
      protocol_coverage: { L402: row.l402_count, x402: row.x402_count, MPP: row.mpp_count },
      provider_count: row.hosts.size,
      providers: [...row.hosts],
      suggestion: `${row.down_count} endpoints in ${row.category} are down. Replacement opportunity.`,
    })
  }

  return opportunities
}
