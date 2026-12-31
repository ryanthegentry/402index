// query_log keeps raw rows for 30 days; older rows are folded into query_log_daily (2026-10-27).
//
// query_log was 3.68M rows / 381 MB at 90-day retention, 88% of it older than 14 days, while
// every digest and admin query reads a 24h or 7d window — except the all-time 402index-mcp
// summary. These tests pin the rollup (exact counts, atomic per chunk, bounded per call) and
// the summary that now reads raw + rollup.

import { describe, it, beforeEach, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import * as queryLogRollup from '../src/services/query-log-rollup.js'

const { ensureQueryLogDaily, rollupQueryLog, mcpAllTime } = queryLogRollup
const REPO_ROOT = new URL('..', import.meta.url).pathname

function freshDb() {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE query_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT NOT NULL DEFAULT (datetime('now')),
      query_text TEXT, filters TEXT, result_count INTEGER, response_time_ms INTEGER,
      user_agent TEXT, degraded_reason TEXT
    );
    CREATE INDEX idx_query_log_timestamp ON query_log(timestamp);
  `)
  ensureQueryLogDaily(db)
  return db
}

const ins = (db, daysAgo, q, ua, results = 3, filters = null) => db.prepare(
  "INSERT INTO query_log (timestamp, query_text, filters, result_count, user_agent) VALUES (datetime('now', ?), ?, ?, ?, ?)"
).run(`-${daysAgo} days`, q, filters, results, ua)

describe('rollupQueryLog', () => {
  let db
  beforeEach(() => { db = freshDb() })

  it('folds rows older than the cutoff into exact daily counts and deletes them', () => {
    ins(db, 40, 'weather', 'botA', 0)
    ins(db, 40, 'weather', 'botA', 5)
    ins(db, 40, 'weather', 'botB', 5)
    ins(db, 41, null, 'botA', 9)
    ins(db, 5, 'weather', 'botA', 0) // inside retention: untouched

    const r = rollupQueryLog(db, { retentionDays: 30 })
    assert.equal(r.rolled, 4)
    assert.equal(db.prepare('SELECT COUNT(*) c FROM query_log').get().c, 1, 'recent row stays raw')

    const rows = db.prepare('SELECT term, user_agent, count, zero_result_count FROM query_log_daily ORDER BY day, term, user_agent').all()
    assert.deepEqual(rows.map(r => ({ ...r })), [
      { term: '', user_agent: 'botA', count: 1, zero_result_count: 0 },
      { term: 'weather', user_agent: 'botA', count: 2, zero_result_count: 1 },
      { term: 'weather', user_agent: 'botB', count: 1, zero_result_count: 0 },
    ])
  })

  it('accumulates when one day is split across chunks, and a re-run adds nothing', () => {
    for (let i = 0; i < 7; i++) ins(db, 35, 'same', 'botA', i % 2)
    const r = rollupQueryLog(db, { retentionDays: 30, chunkRows: 3 })
    assert.equal(r.rolled, 7)
    assert.equal(r.chunks, 3)
    const row = db.prepare('SELECT count, zero_result_count FROM query_log_daily').get()
    assert.equal(row.count, 7)
    assert.equal(row.zero_result_count, 4)
    assert.equal(rollupQueryLog(db, { retentionDays: 30 }).rolled, 0)
    assert.equal(db.prepare('SELECT count FROM query_log_daily').get().count, 7)
  })

  it('stops after maxChunks so the hourly run stays bounded', () => {
    for (let i = 0; i < 10; i++) ins(db, 50, `q${i}`, 'botA')
    const r = rollupQueryLog(db, { retentionDays: 30, chunkRows: 2, maxChunks: 2 })
    assert.equal(r.rolled, 4)
    assert.equal(db.prepare('SELECT COUNT(*) c FROM query_log').get().c, 6)
  })

  it('keeps first_seen/last_seen so admin can still report when mcp traffic began', () => {
    db.prepare("INSERT INTO query_log (timestamp, query_text, user_agent) VALUES ('2026-08-01 10:00:00', 'a', '402index-mcp/1.0')").run()
    db.prepare("INSERT INTO query_log (timestamp, query_text, user_agent) VALUES ('2026-08-01 18:30:00', 'a', '402index-mcp/1.0')").run()
    rollupQueryLog(db, { retentionDays: 30 })
    const row = db.prepare('SELECT first_seen, last_seen FROM query_log_daily').get()
    assert.equal(row.first_seen, '2026-08-01 10:00:00')
    assert.equal(row.last_seen, '2026-08-01 18:30:00')
  })
})

describe('mcpAllTime', () => {
  it('is identical before and after a rollup', () => {
    const db = freshDb()
    ins(db, 60, 'a', '402index-mcp/1.0')
    ins(db, 60, 'b', '402index-mcp/1.0')
    ins(db, 45, 'a', 'mozilla 402index-mcp/2.0')
    ins(db, 45, 'a', 'botA')
    ins(db, 2, 'c', '402index-mcp/1.0')
    const beforeRollup = mcpAllTime(db)
    assert.equal(beforeRollup.total, 4)
    assert.equal(beforeRollup.activeDays, 3)
    rollupQueryLog(db, { retentionDays: 30 })
    assert.equal(db.prepare('SELECT COUNT(*) c FROM query_log').get().c, 1)
    assert.deepEqual(mcpAllTime(db), beforeRollup)
  })
})

describe('digest reports all-time mcp traffic across raw and rolled-up rows', () => {
  let BASE, db, stopServer
  before(async () => {
    const srv = await import('./helpers/server.js')
    stopServer = srv.stopServer
    BASE = await srv.startServer()
    db = (await import('../src/db.js')).default
  })
  after(async () => {
    db.prepare("DELETE FROM query_log_daily WHERE user_agent = 'rollup-test 402index-mcp/9'").run()
    db.prepare("DELETE FROM query_log WHERE user_agent = 'rollup-test 402index-mcp/9'").run()
    await stopServer()
  })

  it('mcp_queries_total does not drop when old rows leave query_log', async () => {
    const read = async () => {
      const res = await fetch(`${BASE}/api/v1/digest?fresh=1`, { headers: { Authorization: `Bearer ${process.env.DIGEST_API_KEY || 'test-digest-key'}` } })
      return (await res.json()).traffic
    }
    const base = await read()
    ins(db, 45, 'x', 'rollup-test 402index-mcp/9')
    ins(db, 46, 'y', 'rollup-test 402index-mcp/9')
    const withRaw = await read()
    assert.equal(withRaw.mcp_queries_total, base.mcp_queries_total + 2)
    rollupQueryLog(db, { retentionDays: 30 })
    const afterRollup = await read()
    assert.equal(afterRollup.mcp_queries_total, withRaw.mcp_queries_total)
    assert.equal(afterRollup.mcp_active_days, withRaw.mcp_active_days)
  })
})

// ─── Partial MCP indexes + 2-query mcpAllTime (#567) ─────────────────────────

function seedSkewedMcpDb(db, { nonMcpCount = 5000, mcpCount = 10 } = {}) {
  const insRaw = db.prepare(
    "INSERT INTO query_log (timestamp, query_text, filters, result_count, user_agent) VALUES (datetime('now', ?), ?, NULL, 3, ?)"
  )
  const insDaily = db.prepare(
    `INSERT INTO query_log_daily (day, term, filters, user_agent, count, zero_result_count, first_seen, last_seen)
     VALUES (date('now', ?), ?, '', ?, ?, 0, datetime('now', ?), datetime('now', ?))`
  )

  db.transaction(() => {
    for (let i = 0; i < nonMcpCount; i++) {
      const offset = `-${i % 25} days`
      insRaw.run(offset, `q-${i % 50}`, `bot-${i % 200}/1.0`)
      const dailyOffset = `-${31 + (i % 90)} days`
      insDaily.run(dailyOffset, `t-${i}`, `bot-${i % 200}/1.0`, 1, dailyOffset, dailyOffset)
    }
    for (let i = 0; i < mcpCount; i++) {
      const rawOffset = i < 3 ? '+1 minute' : `-${i + 1} days`
      insRaw.run(rawOffset, `mcp-q-${i}`, i % 2 === 0 ? '402index-mcp/1.0' : 'client 402INDEX-MCP/2.0')
      const dailyOffset = `-${35 + i} days`
      insDaily.run(dailyOffset, `mcp-t-${i}`, i % 2 === 0 ? '402index-mcp/1.0' : 'client 402INDEX-MCP/2.0', 2, dailyOffset, dailyOffset)
    }
  })()
}

function assertMcpQueryPlans(db, predicate, label) {
  const rawPlanRows = db.prepare(
    `EXPLAIN QUERY PLAN SELECT date(timestamp) AS day, COUNT(*) AS cnt, MIN(timestamp) AS firstSeen, MAX(timestamp) AS lastSeen FROM query_log WHERE ${predicate} GROUP BY 1`
  ).all()
  const rawDetails = rawPlanRows.map(r => r.detail || '')
  const rawText = rawDetails.join(' | ')
  assert.match(rawText, /USING (?:COVERING )?INDEX idx_query_log_mcp\b/i, `${label} raw mcpAllTime must use idx_query_log_mcp: ${rawText}`)
  assert.ok(!rawDetails.some(d => /\bSCAN query_log\b(?! USING)/i.test(d)), `${label} raw mcpAllTime must not full-scan query_log: ${rawText}`)

  const dailyPlanRows = db.prepare(
    `EXPLAIN QUERY PLAN SELECT day, SUM(count) AS cnt, MIN(first_seen) AS firstSeen, MAX(last_seen) AS lastSeen FROM query_log_daily WHERE ${predicate} GROUP BY 1`
  ).all()
  const dailyDetails = dailyPlanRows.map(r => r.detail || '')
  const dailyText = dailyDetails.join(' | ')
  assert.match(dailyText, /USING (?:COVERING )?INDEX idx_query_log_daily_mcp\b/i, `${label} daily mcpAllTime must use idx_query_log_daily_mcp: ${dailyText}`)
  assert.ok(!dailyDetails.some(d => /\bSCAN query_log_daily\b(?! USING)/i.test(d)), `${label} daily mcpAllTime must not full-scan query_log_daily: ${dailyText}`)

  const todayPlanRows = db.prepare(
    `EXPLAIN QUERY PLAN SELECT COUNT(*) as c FROM query_log WHERE timestamp > date('now') AND ${predicate}`
  ).all()
  const todayDetails = todayPlanRows.map(r => r.detail || '')
  const todayText = todayDetails.join(' | ')
  assert.match(todayText, /USING (?:COVERING )?INDEX idx_query_log_mcp\b/i, `${label} mcpToday must use idx_query_log_mcp: ${todayText}`)
  assert.ok(!todayDetails.some(d => /\bSCAN query_log\b(?! USING)/i.test(d)), `${label} mcpToday must not full-scan query_log: ${todayText}`)
}

describe('MCP partial indexes and 2-query mcpAllTime (#567)', () => {
  it('exports MCP_USER_AGENT_PREDICATE and ensureQueryLogMcpIndexes while keeping ensureQueryLogDaily table-only', () => {
    assert.equal(queryLogRollup.MCP_USER_AGENT_PREDICATE, "user_agent LIKE '%402index-mcp%'")
    assert.equal(typeof queryLogRollup.ensureQueryLogMcpIndexes, 'function')

    const db = freshDb()
    try {
      const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'query_log_daily'").get()
      assert.ok(table, 'ensureQueryLogDaily must create query_log_daily')

      const beforeIndexes = db.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_query_log_mcp', 'idx_query_log_daily_mcp')"
      ).all()
      assert.deepEqual(beforeIndexes, [], 'ensureQueryLogDaily must not create MCP partial indexes')

      const logs = []
      const origLog = console.log
      console.log = (...args) => logs.push(args.join(' '))
      try {
        queryLogRollup.ensureQueryLogMcpIndexes(db)
      } finally {
        console.log = origLog
      }

      const rawIdx = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_query_log_mcp'").get()
      const dailyIdx = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_query_log_daily_mcp'").get()
      assert.ok(rawIdx, 'idx_query_log_mcp must be created')
      assert.ok(dailyIdx, 'idx_query_log_daily_mcp must be created')
      assert.ok(rawIdx.sql.includes(queryLogRollup.MCP_USER_AGENT_PREDICATE))
      assert.ok(dailyIdx.sql.includes(queryLogRollup.MCP_USER_AGENT_PREDICATE))
      assert.ok(logs.some(l => l.includes('idx_query_log_mcp')), `expected creation log for idx_query_log_mcp, got: ${logs.join('; ')}`)
      assert.ok(logs.some(l => l.includes('idx_query_log_daily_mcp')), `expected creation log for idx_query_log_daily_mcp, got: ${logs.join('; ')}`)

      // Repeat call skips without re-logging
      const repeatLogs = []
      console.log = (...args) => repeatLogs.push(args.join(' '))
      try {
        queryLogRollup.ensureQueryLogMcpIndexes(db)
      } finally {
        console.log = origLog
      }
      assert.equal(repeatLogs.length, 0, `repeat ensureQueryLogMcpIndexes must not re-log: ${repeatLogs.join('; ')}`)
    } finally {
      db.close()
    }
  })

  it('uses partial indexes in EXPLAIN QUERY PLAN on skewed DB before ANALYZE, on pre-existing sqlite_stat1 upgrade, and after full ANALYZE', () => {
    assert.equal(typeof queryLogRollup.ensureQueryLogMcpIndexes, 'function')
    const predicate = queryLogRollup.MCP_USER_AGENT_PREDICATE
    assert.equal(predicate, "user_agent LIKE '%402index-mcp%'")

    // (a) Before ANALYZE (must not create sqlite_stat1)
    const dbBefore = freshDb()
    try {
      seedSkewedMcpDb(dbBefore)
      queryLogRollup.ensureQueryLogMcpIndexes(dbBefore)
      const stat1 = dbBefore.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_stat1'").get()
      assert.equal(stat1, undefined, 'ensureQueryLogMcpIndexes must not create sqlite_stat1 when absent')
      assertMcpQueryPlans(dbBefore, predicate, 'before ANALYZE')
    } finally {
      dbBefore.close()
    }

    // (b) Pre-existing sqlite_stat1 upgrade path (ANALYZE ran before ensureQueryLogMcpIndexes)
    const dbUpgrade = freshDb()
    try {
      seedSkewedMcpDb(dbUpgrade)
      dbUpgrade.exec('ANALYZE')
      queryLogRollup.ensureQueryLogMcpIndexes(dbUpgrade)
      const statRow = dbUpgrade.prepare("SELECT * FROM sqlite_stat1 WHERE idx = 'idx_query_log_mcp'").get()
      assert.ok(statRow, 'ensureQueryLogMcpIndexes must ANALYZE idx_query_log_mcp when sqlite_stat1 already exists')
      assertMcpQueryPlans(dbUpgrade, predicate, 'pre-existing sqlite_stat1 upgrade')

      // (c) After full ANALYZE
      dbUpgrade.exec('ANALYZE')
      assertMcpQueryPlans(dbUpgrade, predicate, 'after full ANALYZE')
    } finally {
      dbUpgrade.close()
    }
  })

  it('creates both MCP partial indexes pre-listen on real src/db.js boot, logs once, skips on repeat boot, and plans use both indexes', () => {
    const predicate = queryLogRollup.MCP_USER_AGENT_PREDICATE
    assert.equal(predicate, "user_agent LIKE '%402index-mcp%'")

    const dir = mkdtempSync(join(tmpdir(), '402index-mcp-idx-boot-'))
    const tempDbPath = join(dir, 'boot.db')
    try {
      const firstStdout = execFileSync(
        process.execPath,
        ['-e', "import('./src/db.js').then(m => m.default.close())"],
        {
          cwd: REPO_ROOT,
          env: { ...process.env, DB_PATH: tempDbPath, DISABLE_SQLITE_VEC: '1' },
          encoding: 'utf8',
        },
      )
      assert.ok(firstStdout.includes('idx_query_log_mcp'), `first boot must log idx_query_log_mcp build:\n${firstStdout}`)
      assert.ok(firstStdout.includes('idx_query_log_daily_mcp'), `first boot must log idx_query_log_daily_mcp build:\n${firstStdout}`)

      const bootDb = new Database(tempDbPath)
      try {
        const rawIdx = bootDb.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_query_log_mcp'").get()
        const dailyIdx = bootDb.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_query_log_daily_mcp'").get()
        assert.ok(rawIdx, 'idx_query_log_mcp must exist immediately after src/db.js import')
        assert.ok(dailyIdx, 'idx_query_log_daily_mcp must exist immediately after src/db.js import')

        seedSkewedMcpDb(bootDb, { nonMcpCount: 1000, mcpCount: 5 })
        assertMcpQueryPlans(bootDb, predicate, 'real src/db.js boot')
      } finally {
        bootDb.close()
      }

      const secondStdout = execFileSync(
        process.execPath,
        ['-e', "import('./src/db.js').then(m => m.default.close())"],
        {
          cwd: REPO_ROOT,
          env: { ...process.env, DB_PATH: tempDbPath, DISABLE_SQLITE_VEC: '1' },
          encoding: 'utf8',
        },
      )
      assert.ok(!secondStdout.includes('idx_query_log_mcp'), `second boot must not re-log idx_query_log_mcp:\n${secondStdout}`)
      assert.ok(!secondStdout.includes('idx_query_log_daily_mcp'), `second boot must not re-log idx_query_log_daily_mcp:\n${secondStdout}`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('mcpAllTime executes exactly 2 SQL queries synchronously and matches exact parity across edge cases', () => {
    const db = freshDb()
    try {
      queryLogRollup.ensureQueryLogMcpIndexes(db)

      const runAndCount = () => {
        const preparedSql = []
        const origPrepare = db.prepare.bind(db)
        db.prepare = (sql) => {
          preparedSql.push(sql)
          return origPrepare(sql)
        }
        let result
        try {
          result = mcpAllTime(db)
        } finally {
          db.prepare = origPrepare
        }
        assert.equal(typeof result?.then, 'undefined', 'mcpAllTime must remain synchronous')
        assert.equal(preparedSql.length, 2, `expected mcpAllTime to execute exactly 2 queries, ran ${preparedSql.length}: ${preparedSql.join(' | ')}`)
        return result
      }

      // 1. Empty tables
      assert.deepEqual(runAndCount(), { total: 0, activeDays: 0, firstSeen: null, lastSeen: null })

      // 2. Raw-only (including case-insensitive LIKE match + non-MCP noise)
      db.prepare("INSERT INTO query_log (timestamp, query_text, user_agent) VALUES ('2026-11-10 08:00:00', 'a', '402index-mcp/1.0')").run()
      db.prepare("INSERT INTO query_log (timestamp, query_text, user_agent) VALUES ('2026-11-10 12:00:00', 'b', 'agent 402INDEX-MCP/2.0')").run()
      db.prepare("INSERT INTO query_log (timestamp, query_text, user_agent) VALUES ('2026-11-11 09:30:00', 'c', 'curl/8.0')").run()
      assert.deepEqual(runAndCount(), {
        total: 2,
        activeDays: 1,
        firstSeen: '2026-11-10 08:00:00',
        lastSeen: '2026-11-10 12:00:00',
      })

      // 3. Daily-only
      db.exec('DELETE FROM query_log')
      db.prepare(`
        INSERT INTO query_log_daily (day, term, filters, user_agent, count, zero_result_count, first_seen, last_seen)
        VALUES
          ('2026-10-01', 'a', '', '402index-mcp/1.0', 3, 0, '2026-10-01 05:00:00', '2026-10-01 07:00:00'),
          ('2026-10-01', 'b', '', 'MyClient 402INDEX-MCP/1.1', 2, 0, '2026-10-01 04:00:00', '2026-10-01 22:00:00'),
          ('2026-10-02', 'c', '', 'botA', 9, 0, '2026-10-02 01:00:00', '2026-10-02 02:00:00')
      `).run()
      assert.deepEqual(runAndCount(), {
        total: 5,
        activeDays: 1,
        firstSeen: '2026-10-01 04:00:00',
        lastSeen: '2026-10-01 22:00:00',
      })

      // 4. Overlapping-day deduplication across raw + daily
      db.prepare("INSERT INTO query_log (timestamp, query_text, user_agent) VALUES ('2026-10-01 23:59:00', 'x', '402index-mcp/1.0')").run()
      db.prepare("INSERT INTO query_log (timestamp, query_text, user_agent) VALUES ('2026-10-05 01:00:00', 'y', '402index-mcp/1.0')").run()
      assert.deepEqual(runAndCount(), {
        total: 7,
        activeDays: 2,
        firstSeen: '2026-10-01 04:00:00',
        lastSeen: '2026-10-05 01:00:00',
      })

      // 5. Unparseable timestamp (date(timestamp) IS NULL) matches UNION + COUNT(*) deduplication
      db.prepare("INSERT INTO query_log (timestamp, query_text, user_agent) VALUES ('not-a-date-1', 'z1', '402index-mcp/1.0')").run()
      db.prepare("INSERT INTO query_log (timestamp, query_text, user_agent) VALUES ('not-a-date-2', 'z2', '402index-mcp/1.0')").run()
      assert.deepEqual(runAndCount(), {
        total: 9,
        activeDays: 3, // '2026-10-01', '2026-10-05', and null (deduplicated once)
        firstSeen: '2026-10-01 04:00:00',
        lastSeen: 'not-a-date-2',
      })
    } finally {
      db.close()
    }
  })

  it('ensureQueryLogMcpIndexes warns without throwing on error and isolates failures between the two indexes', () => {
    assert.equal(typeof queryLogRollup.ensureQueryLogMcpIndexes, 'function')

    // Read-only file DB: both index creations fail gracefully
    const dir = mkdtempSync(join(tmpdir(), '402index-mcp-ro-'))
    const dbPath = join(dir, 'ro.db')
    try {
      const rw = new Database(dbPath)
      rw.exec(`
        CREATE TABLE query_log (id INTEGER PRIMARY KEY, timestamp TEXT NOT NULL, user_agent TEXT);
      `)
      ensureQueryLogDaily(rw)
      rw.close()

      const ro = new Database(dbPath, { readonly: true })
      const warnings = []
      const origWarn = console.warn
      console.warn = (...args) => warnings.push(args.join(' '))
      try {
        assert.doesNotThrow(() => queryLogRollup.ensureQueryLogMcpIndexes(ro))
      } finally {
        console.warn = origWarn
        ro.close()
      }
      assert.ok(warnings.length >= 2, `expected warnings for both failed indexes on read-only DB, got: ${warnings.join('; ')}`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }

    // Failure on idx_query_log_mcp must not block idx_query_log_daily_mcp
    const dbFailRaw = freshDb()
    try {
      const origExec = dbFailRaw.exec.bind(dbFailRaw)
      dbFailRaw.exec = (sql) => {
        if (sql.includes('idx_query_log_mcp')) throw new Error('simulated raw index error')
        return origExec(sql)
      }
      const warnings = []
      const origWarn = console.warn
      console.warn = (...args) => warnings.push(args.join(' '))
      try {
        assert.doesNotThrow(() => queryLogRollup.ensureQueryLogMcpIndexes(dbFailRaw))
      } finally {
        console.warn = origWarn
        dbFailRaw.exec = origExec
      }
      assert.ok(warnings.some(w => w.includes('simulated raw index error')))
      assert.equal(dbFailRaw.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_query_log_mcp'").get(), undefined)
      assert.ok(dbFailRaw.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_query_log_daily_mcp'").get(), 'daily index must still be created when raw index fails')
    } finally {
      dbFailRaw.close()
    }

    // Failure on idx_query_log_daily_mcp must not block idx_query_log_mcp
    const dbFailDaily = freshDb()
    try {
      const origExec = dbFailDaily.exec.bind(dbFailDaily)
      dbFailDaily.exec = (sql) => {
        if (sql.includes('idx_query_log_daily_mcp')) throw new Error('simulated daily index error')
        return origExec(sql)
      }
      const warnings = []
      const origWarn = console.warn
      console.warn = (...args) => warnings.push(args.join(' '))
      try {
        assert.doesNotThrow(() => queryLogRollup.ensureQueryLogMcpIndexes(dbFailDaily))
      } finally {
        console.warn = origWarn
        dbFailDaily.exec = origExec
      }
      assert.ok(warnings.some(w => w.includes('simulated daily index error')))
      assert.ok(dbFailDaily.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_query_log_mcp'").get(), 'raw index must still be created when daily index fails')
      assert.equal(dbFailDaily.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_query_log_daily_mcp'").get(), undefined)
    } finally {
      dbFailDaily.close()
    }
  })
})
