import { Router } from 'express'
import { mcpAllTime, MCP_USER_AGENT_PREDICATE } from '../../services/query-log-rollup.js'
import { healthRuns24h } from '../../services/scheduler-events.js'
import db from '../../db.js'
import { getExcludedHosts, quarantineSummary } from '../../services/visibility.js'
import { bazaarPassMeta } from '../../aggregators/bazaar-presence.js'
import { getProvider } from '../../services/l402-provider.js'
import { createStatsCache, runStepsAsync, ttlFromEnv } from '../../services/stats-cache.js'
import { getPublicBackupStatus } from '../../services/backup.js'
import { getAggregatorsHealth } from '../../aggregators/watchdog.js'

const router = Router()

const SCAN_CHUNK_ROWS = 20_000
const RECOVERED_PROBE_BATCH = 500
const DIGEST_CACHE_TTL_MS = ttlFromEnv(
  process.env.DIGEST_CACHE_TTL_MS,
  ttlFromEnv(process.env.HEALTH_CACHE_TTL_MS, 5 * 60_000),
)

const compareDesc = (a, b) => (b > a ? 1 : b < a ? -1 : 0)

/**
 * Read payment counters from the partner gateway.
 *
 * The index has no payment ledger — no macaroon, token or settlement table exists here — so
 * every revenue question has to be answered by the gateway or not at all. On 2026-08-03 that
 * gap turned a user-agent slipping below a top-15 traffic cutoff into a reported lost sale,
 * when the gateway's own counters said what was actually true: challenges issued, none ever
 * paid, nothing earned.
 *
 * Failure is reported, never thrown. This block feeds the daily digest, which is how outages
 * get noticed; a gateway that is down is exactly when the digest most needs to still render.
 * An unreadable gateway yields nulls plus the reason — deliberately not zeroes, which would
 * read as "we know, and the answer is none".
 */
async function readPaymentStatus() {
  const unavailable = (error) => ({
    gateway_reachable: false,
    active_macaroons: null,
    paid_macaroons: null,
    unpaid_macaroons: null,
    sats_earned_total: null,
    error,
  })

  try {
    const status = await getProvider().getStatus()
    if (!status) return unavailable('no L402 gateway configured')

    return {
      gateway_reachable: true,
      active_macaroons: status.activeMacaroons ?? null,
      paid_macaroons: status.paidMacaroons ?? null,
      unpaid_macaroons: status.unpaidMacaroons ?? null,
      sats_earned_total: status.satsEarnedTotal ?? null,
      // Present once the gateway reports swap-creation capability; null against older
      // gateway builds. Absence is not evidence that creation works.
      swap_creation: status.swapCreation ?? null,
      gateway_healthy: status.healthy ?? null,
      error: null,
    }
  } catch (err) {
    return unavailable(err.message)
  }
}

// Classify a raw User-Agent string into a coarse client type for the digest's
// top-agents breakdown. Restored here after the #276 route-split moved the
// /digest handler out of the monolithic src/routes/api.js without carrying the
// helper across. Behaviour is verbatim from the pre-split api.js.
function classifyAgent(ua) {
  if (!ua || ua === '') return 'api'
  if (ua.includes('402index-mcp')) return 'mcp'
  if (ua.includes('Mozilla') || ua.includes('Chrome') || ua.includes('Safari')) return 'browser'
  return 'api'
}

/**
 * Compute the DB snapshot for GET /api/v1/digest in bounded, event-loop-yielding steps.
 * Collapses ~20 separate services scans (including duplicate bazaarDrift/countQuarantined
 * calls) into one chunked rowid pass so background refreshes and cold requests never stall
 * HTTP or time out the daily digest (>20s on 100k+ rows before this change).
 */
export function* computeDigestData(database = db, { chunkRows = SCAN_CHUNK_ROWS } = {}) {
  const { cutoff24h, cutoff48h, cutoff7d } = database.prepare(
    "SELECT datetime('now', '-24 hours') AS cutoff24h, datetime('now', '-48 hours') AS cutoff48h, datetime('now', '-7 days') AS cutoff7d"
  ).get()

  const excludedHosts = getExcludedHosts(database)
  let totalEndpoints = 0
  const byProtocol = {}
  const byHealth = {}
  const providerSet = new Set()
  let paymentVerified = 0
  const l402FormatCounts = {}
  let l402CompliantCount = 0
  let l402NonCompliantCount = 0

  let excludedQuarantined = 0
  let excludedRetired = 0
  let upstreamMissing = 0

  const last24h = []
  let last7dCount = 0
  let pendingApproval = 0
  let selfRegisteredTotal = 0

  const newlyDegradedAll = []
  const newlyDownAll = []
  const healthyRecent = []

  const bounds = database.prepare('SELECT MIN(rowid) AS lo, MAX(rowid) AS hi FROM services').get()
  const chunk = database.prepare(`
    SELECT id, name, url, protocol, provider, source, status, health_status,
           is_template, is_demo, provider_deleted, hostname,
           x402_payment_valid, l402_format, registered_at, last_checked, upstream_missing_since
    FROM services NOT INDEXED
    WHERE rowid > ? AND rowid <= ?
  `)

  for (let from = (bounds?.lo ?? 1) - 1; bounds?.hi != null && from < bounds.hi; from += chunkRows) {
    for (const svc of chunk.all(from, from + chunkRows)) {
      const isActive = (svc.status === 'active' || svc.status === null) &&
        (svc.provider_deleted === 0 || svc.provider_deleted === null)
      const isQuarantined = svc.hostname !== null && excludedHosts.has(svc.hostname)
      const isListed = isActive && !isQuarantined

      if (isActive && isQuarantined) excludedQuarantined++
      if (svc.status === 'retired') excludedRetired++
      if (svc.source === 'bazaar' && isActive && svc.upstream_missing_since !== null) upstreamMissing++
      if (svc.status === 'pending') pendingApproval++

      // POST /register answers 201 for every new registration, pending ones included. Poller
      // imports (Bazaar, MPP, ...) used to be counted here too, which made "registrations" track
      // upstream churn instead of providers coming to us.
      if (svc.registered_at && svc.registered_at > cutoff7d &&
          typeof svc.source === 'string' && svc.source.toLowerCase().includes('self-registered')) {
        last7dCount++
      }

      if (isActive && svc.health_status === 'healthy' && svc.last_checked && svc.last_checked > cutoff24h) {
        healthyRecent.push({
          id: svc.id,
          name: svc.name,
          url: svc.url,
          protocol: svc.protocol,
          provider: svc.provider,
          health_status: svc.health_status,
          last_checked: svc.last_checked,
        })
      }

      if (!isListed) continue

      totalEndpoints++
      byProtocol[svc.protocol] = (byProtocol[svc.protocol] || 0) + 1
      byHealth[svc.health_status] = (byHealth[svc.health_status] || 0) + 1

      if (!svc.is_template && !svc.is_demo) {
        try { providerSet.add(new URL(svc.url).hostname) } catch { /* skip */ }
      }

      if (svc.x402_payment_valid === 1) paymentVerified++

      if (svc.protocol === 'L402' && svc.l402_format !== null) {
        l402FormatCounts[svc.l402_format] = (l402FormatCounts[svc.l402_format] || 0) + 1
        if (svc.l402_format === 'v2_tlv' || svc.l402_format === 'v1_binary') {
          l402CompliantCount++
        } else {
          l402NonCompliantCount++
        }
      }

      if (svc.source === 'self-registered') {
        selfRegisteredTotal++
        if (svc.registered_at && svc.registered_at > cutoff24h) {
          last24h.push({
            id: svc.id,
            name: svc.name,
            url: svc.url,
            protocol: svc.protocol,
            provider: svc.provider,
            source: svc.source,
            created_at: svc.registered_at,
          })
        }
      }

      if (svc.last_checked && svc.last_checked > cutoff24h) {
        if (svc.health_status === 'degraded') {
          newlyDegradedAll.push({
            id: svc.id,
            name: svc.name,
            url: svc.url,
            protocol: svc.protocol,
            provider: svc.provider,
            health_status: svc.health_status,
            last_checked: svc.last_checked,
          })
        } else if (svc.health_status === 'down') {
          newlyDownAll.push({
            id: svc.id,
            name: svc.name,
            url: svc.url,
            protocol: svc.protocol,
            provider: svc.provider,
            health_status: svc.health_status,
            last_checked: svc.last_checked,
          })
        }
      }
    }
    yield
  }

  last24h.sort((a, b) => compareDesc(a.created_at, b.created_at))
  newlyDegradedAll.sort((a, b) => compareDesc(a.last_checked, b.last_checked))
  newlyDownAll.sort((a, b) => compareDesc(a.last_checked, b.last_checked))
  const newlyDegraded = newlyDegradedAll.slice(0, 10)
  const newlyDown = newlyDownAll.slice(0, 10)

  // Recovered: currently healthy (checked in last 24h) with a down/degraded check in last 48h.
  // Sort by last_checked DESC first so we stop as soon as we collect 10 matches, yielding
  // between batches of indexed point lookups on idx_health_checks_service(service_id, checked_at).
  healthyRecent.sort((a, b) => compareDesc(a.last_checked, b.last_checked))
  const hadRecentFailure = database.prepare(`
    SELECT 1 FROM health_checks
    WHERE service_id = ?
      AND status IN ('down', 'degraded')
      AND checked_at > ?
    LIMIT 1
  `)
  const recovered = []
  for (let i = 0; i < healthyRecent.length && recovered.length < 10; i++) {
    if (hadRecentFailure.get(healthyRecent[i].id, cutoff48h)) {
      recovered.push(healthyRecent[i])
    }
    if ((i + 1) % RECOVERED_PROBE_BATCH === 0) yield
  }
  yield

  const domainVerifiedProviders = database.prepare(
    "SELECT COUNT(DISTINCT domain) as c FROM domain_claims WHERE status = 'verified'"
  ).get().c
  yield

  // ── Traffic ──
  const queriesToday = database.prepare(
    "SELECT COUNT(*) as c FROM query_log WHERE timestamp > date('now')"
  ).get().c
  yield
  const queries7d = database.prepare(
    "SELECT COUNT(*) as c FROM query_log WHERE timestamp > datetime('now', '-7 days')"
  ).get().c
  yield
  const uniqueAgentsToday = database.prepare(
    "SELECT COUNT(DISTINCT user_agent) as c FROM query_log WHERE timestamp > date('now')"
  ).get().c
  yield
  const mcpToday = database.prepare(
    `SELECT COUNT(*) as c FROM query_log WHERE timestamp > date('now') AND ${MCP_USER_AGENT_PREDICATE}`
  ).get().c
  yield
  // Raw rows are kept 30 days; older ones live in query_log_daily (see query-log-rollup.js).
  const mcpSummary = mcpAllTime(database)
  yield

  // ── Search Intelligence ──
  const topSearches = database.prepare(
    `SELECT query_text as term, COUNT(*) as count
     FROM query_log
     WHERE query_text IS NOT NULL AND query_text != ''
       AND timestamp > datetime('now', '-7 days')
     GROUP BY query_text
     ORDER BY count DESC LIMIT 20`
  ).all()
  yield
  const zeroResults = database.prepare(
    `SELECT query_text as term, filters, COUNT(*) as count
     FROM query_log
     WHERE result_count = 0
       AND query_text IS NOT NULL AND query_text != ''
       AND timestamp > datetime('now', '-7 days')
     GROUP BY query_text
     ORDER BY count DESC LIMIT 10`
  ).all()
  yield
  const topAgents = database.prepare(
    `SELECT user_agent as agent, COUNT(*) as count
     FROM query_log
     WHERE timestamp > datetime('now', '-7 days')
     GROUP BY user_agent
     ORDER BY count DESC LIMIT 15`
  ).all().map(r => ({ ...r, type: classifyAgent(r.agent) }))
  yield

  const healthRuns = healthRuns24h(database)
  const quarantine = quarantineSummary(database, { rowsExcluded: excludedQuarantined })
  const passMeta = bazaarPassMeta(database)

  return {
    // "N health runs skipped in 24h, reason": a stalled checker must show up here, not only in logs.
    health_runs: healthRuns,
    // Hosts out of the counts and what moved in the last 24 h (2026-10-28: one 77k-row host
    // leaving quarantine doubled totals.endpoints overnight).
    quarantine,
    // Bazaar poll freshness. last_page_processed_at is when the poller last stored an offset;
    // a stale value with no pass completing is the silent hang in #370.
    bazaar: {
      upstream_total: passMeta.upstream_total,
      upstream_missing: upstreamMissing,
      last_page_processed_at: passMeta.last_page_processed_at,
      offset: passMeta.offset,
      last_complete_pass: passMeta.last_complete_pass,
      last_complete_pass_at: passMeta.last_complete_pass_at,
    },
    totals: {
      endpoints: totalEndpoints,
      providers: providerSet.size,
      by_protocol: byProtocol,
      by_health: byHealth,
      payment_verified: paymentVerified,
      // The key is kept for existing readers; the count is x402 rows whose 402 challenge parsed.
      payment_verified_means: '402 header parsed',
      // What the totals leave out, so a drop in endpoints can be read without /api/v1/health.
      excluded_quarantined: excludedQuarantined,
      excluded_retired: excludedRetired,
      bazaar_upstream_total: passMeta.upstream_total,
      bazaar_upstream_missing: upstreamMissing,
      domain_verified_providers: domainVerifiedProviders,
      l402_format_counts: l402FormatCounts,
      l402_compliant_count: l402CompliantCount,
      l402_non_compliant_count: l402NonCompliantCount,
    },
    registrations: {
      last_24h: last24h,
      last_7d_count: last7dCount,
      pending_approval: pendingApproval,
      self_registered_total: selfRegisteredTotal,
    },
    traffic: {
      queries_today: queriesToday,
      queries_7d: queries7d,
      unique_agents_today: uniqueAgentsToday,
      mcp_queries_today: mcpToday,
      mcp_queries_total: mcpSummary.total,
      mcp_active_days: mcpSummary.activeDays,
    },
    search_intelligence: {
      top_searches_7d: topSearches,
      zero_results_7d: zeroResults,
      top_user_agents_7d: topAgents,
    },
    health_changes: {
      newly_degraded_24h: newlyDegraded,
      newly_down_24h: newlyDown,
      recovered_24h: recovered,
    },
  }
}

export const digestStatsCache = createStatsCache({
  name: 'digest',
  compute: (database = db) => computeDigestData(database),
  ttlMs: DIGEST_CACHE_TTL_MS,
  initialDelayMs: 25_000,
})

export function resetDigestStatsCache() {
  digestStatsCache.reset()
}

router.get('/digest', async (req, res) => {
  try {
    const payments = await readPaymentStatus()
    let snapshot
    let generatedAt

    if (DIGEST_CACHE_TTL_MS === 0) {
      snapshot = await runStepsAsync(computeDigestData(db))
      generatedAt = new Date().toISOString()
    } else {
      let entry = req.query.fresh === '1' ? null : digestStatsCache.peek()
      if (!entry) entry = await digestStatsCache.refresh(db)
      if (!entry) return res.status(503).json({ error: 'Digest stats unavailable' })
      snapshot = entry.value
      generatedAt = new Date(entry.computedAt).toISOString()
    }

    res.json({
      generated_at: generatedAt,
      ...snapshot,
      payments,
      backup: getPublicBackupStatus(),
      aggregators: getAggregatorsHealth(db),
    })
  } catch (err) {
    console.error('GET /api/v1/digest error:', err)
    res.status(500).json({ error: 'Internal Server Error' })
  }
})

export default router
