// query_log keeps raw rows for QUERY_LOG_RETENTION_DAYS (30); older rows are folded into
// query_log_daily, one row per (day, term, filters, user_agent), then deleted.
//
// Why: at 90-day retention query_log was 3.68M rows / 381 MB (2026-10-27), on a volume the
// health checker refuses to work on above 80%. Every digest/admin query reads a 24h or 7d
// window of raw rows, except the all-time 402index-mcp summary, which mcpAllTime() serves
// from raw + rollup. 91 days of history roll up into ~168k rows.
//
// Each chunk rolls up and deletes the same rows in one transaction, so a crash can never
// count a row twice, and a chunk touches at most chunkRows narrow rows (journal_mode=delete:
// the rollback journal grows with pages touched). No side effects on import: ops scripts can
// pass their own handle without loading src/db.js.

export const QUERY_LOG_RETENTION_DAYS = 30
// Literal SQLite predicate shared by both partial indexes and every MCP query so SQLite's
// partial-index matcher recognizes the exact WHERE expression without bound parameters.
export const MCP_USER_AGENT_PREDICATE = "user_agent LIKE '%402index-mcp%'"

export function ensureQueryLogDaily(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS query_log_daily (
      day TEXT NOT NULL,
      term TEXT NOT NULL,
      filters TEXT NOT NULL,
      user_agent TEXT NOT NULL,
      count INTEGER NOT NULL,
      zero_result_count INTEGER NOT NULL,
      first_seen TEXT NOT NULL,
      last_seen TEXT NOT NULL,
      PRIMARY KEY (day, term, filters, user_agent)
    )
  `)
}

/**
 * Create partial indexes for 402index-mcp traffic on query_log and query_log_daily.
 * Intended for pre-listen startup (src/db.js), kept separate from ensureQueryLogDaily()
 * so live ops scripts (e.g. scripts/ops/rollup-query-log.mjs) never build indexes while
 * reclaiming disk space.
 */
export function ensureQueryLogMcpIndexes(database) {
  try {
    const exists = database.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_query_log_mcp'"
    ).get()
    if (!exists) {
      const started = Date.now()
      database.exec(
        `CREATE INDEX IF NOT EXISTS idx_query_log_mcp ON query_log(timestamp) WHERE ${MCP_USER_AGENT_PREDICATE}`
      )
      console.log(`[db] Created index idx_query_log_mcp in ${Date.now() - started}ms`)
      const hasStat1 = database.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_stat1'"
      ).get()
      if (hasStat1) {
        database.exec('ANALYZE idx_query_log_mcp')
      }
    }
  } catch (err) {
    console.warn(`[db] MCP query_log index note: ${err.message}`)
  }

  try {
    const exists = database.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_query_log_daily_mcp'"
    ).get()
    if (!exists) {
      const started = Date.now()
      database.exec(
        `CREATE INDEX IF NOT EXISTS idx_query_log_daily_mcp ON query_log_daily(day, count, first_seen, last_seen) WHERE ${MCP_USER_AGENT_PREDICATE}`
      )
      console.log(`[db] Created index idx_query_log_daily_mcp in ${Date.now() - started}ms`)
    }
  } catch (err) {
    console.warn(`[db] MCP query_log_daily index note: ${err.message}`)
  }
}

// NULL term/filters/user_agent are stored as '' so the primary key can merge them; every
// consumer already treats NULL and '' query_text the same way.
const CHUNK_IDS = `SELECT id FROM query_log WHERE timestamp < @cutoff ORDER BY timestamp, id LIMIT @n`

/**
 * Fold raw rows older than retentionDays into query_log_daily, chunk by chunk.
 * @returns {{ rolled: number, chunks: number }}
 */
export function rollupQueryLog(database, { retentionDays = QUERY_LOG_RETENTION_DAYS, chunkRows = 20000, maxChunks = Infinity } = {}) {
  const cutoff = database.prepare("SELECT datetime('now', ?) AS c").get(`-${retentionDays} days`).c
  const fold = database.prepare(`
    INSERT INTO query_log_daily (day, term, filters, user_agent, count, zero_result_count, first_seen, last_seen)
    SELECT date(timestamp), IFNULL(query_text, ''), IFNULL(filters, ''), IFNULL(user_agent, ''),
           COUNT(*), SUM(CASE WHEN result_count = 0 THEN 1 ELSE 0 END), MIN(timestamp), MAX(timestamp)
    FROM query_log WHERE id IN (${CHUNK_IDS})
    GROUP BY 1, 2, 3, 4
    ON CONFLICT (day, term, filters, user_agent) DO UPDATE SET
      count = count + excluded.count,
      zero_result_count = zero_result_count + excluded.zero_result_count,
      first_seen = MIN(first_seen, excluded.first_seen),
      last_seen = MAX(last_seen, excluded.last_seen)
  `)
  const drop = database.prepare(`DELETE FROM query_log WHERE id IN (${CHUNK_IDS})`)
  const chunk = database.transaction(() => {
    fold.run({ cutoff, n: chunkRows })
    return drop.run({ cutoff, n: chunkRows }).changes
  })

  let rolled = 0, chunks = 0
  while (chunks < maxChunks) {
    const n = chunk.immediate()
    if (n === 0) break
    rolled += n
    chunks++
  }
  return { rolled, chunks }
}

/** All-time 402index-mcp traffic across raw rows and rolled-up days. */
export function mcpAllTime(database) {
  const rawRows = database.prepare(
    `SELECT date(timestamp) AS day, COUNT(*) AS cnt, MIN(timestamp) AS firstSeen, MAX(timestamp) AS lastSeen FROM query_log WHERE ${MCP_USER_AGENT_PREDICATE} GROUP BY 1`
  ).all()
  const dailyRows = database.prepare(
    `SELECT day, SUM(count) AS cnt, MIN(first_seen) AS firstSeen, MAX(last_seen) AS lastSeen FROM query_log_daily WHERE ${MCP_USER_AGENT_PREDICATE} GROUP BY 1`
  ).all()

  let total = 0
  const days = new Set()
  let firstSeen = null
  let lastSeen = null

  const merge = (rows) => {
    for (const row of rows) {
      total += row.cnt
      days.add(row.day)
      if (row.firstSeen != null && (firstSeen == null || row.firstSeen < firstSeen)) {
        firstSeen = row.firstSeen
      }
      if (row.lastSeen != null && (lastSeen == null || row.lastSeen > lastSeen)) {
        lastSeen = row.lastSeen
      }
    }
  }

  merge(rawRows)
  merge(dailyRows)

  return {
    total,
    activeDays: days.size,
    firstSeen,
    lastSeen,
  }
}
