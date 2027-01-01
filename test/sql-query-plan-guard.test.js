import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import Database from 'better-sqlite3'
import appDb, * as dbMod from '../src/db.js'
import * as servicesMod from '../src/queries/services.js'
import { findOpportunities } from '../src/services/opportunities.js'
import { buildProbeSample } from '../src/routes/pages.js'
import { ensureQuarantineSchema, LISTED, NOT_QUARANTINED } from '../src/services/visibility.js'
import { ensureSchedulerEvents } from '../src/services/scheduler-events.js'
import { ensureQueryLogDaily } from '../src/services/query-log-rollup.js'
import { resetProvider } from '../src/services/l402-provider.js'
import { startServer, stopServer } from './helpers/server.js'

const MOCK_L402_AUTH = 'L402 ' + Buffer.from(JSON.stringify({
  paymentHash: 'a'.repeat(64),
  expiresAt: Date.now() + 3600_000,
  priceSats: 500,
})).toString('base64') + ':' + 'b'.repeat(64)

function getServicesIndexNames(database) {
  return database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'services' ORDER BY name")
    .pluck()
    .all()
}

/**
 * Clone the exact `services` table DDL and full `services` index set from src/db.js's
 * sqlite_master into a fresh :memory: DB, plus supporting tables needed by queries/pruning.
 */
function createClonedServicesDb({ withSyncState = true } = {}) {
  const mem = new Database(':memory:')
  const tableRow = appDb
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'services'")
    .get()
  assert.ok(tableRow?.sql, 'src/db.js must have services table DDL')
  mem.exec(tableRow.sql)

  const indexRows = appDb
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'services' AND sql IS NOT NULL ORDER BY rowid")
    .all()
  for (const row of indexRows) {
    mem.exec(row.sql)
  }

  ensureQuarantineSchema(mem)
  dbMod.ensureGraphTablesSchema(mem)
  ensureSchedulerEvents(mem)
  ensureQueryLogDaily(mem)

  mem.exec(`
    CREATE TABLE IF NOT EXISTS health_checks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      service_id TEXT NOT NULL REFERENCES services(id),
      checked_at TEXT NOT NULL DEFAULT (datetime('now')),
      status TEXT NOT NULL,
      response_time_ms INTEGER,
      http_status INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_health_checks_checked_at ON health_checks(checked_at);

    CREATE TABLE IF NOT EXISTS service_embeddings (
      service_id TEXT PRIMARY KEY REFERENCES services(id)
    );

    CREATE TABLE IF NOT EXISTS registration_attempts (
      id TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      protocol TEXT NOT NULL,
      attempted_at TEXT NOT NULL DEFAULT (datetime('now')),
      failure_reason TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_reg_attempts_date ON registration_attempts(attempted_at);

    CREATE TABLE IF NOT EXISTS query_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT NOT NULL DEFAULT (datetime('now')),
      query_text TEXT,
      filters TEXT,
      result_count INTEGER,
      response_time_ms INTEGER,
      user_agent TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_query_log_timestamp ON query_log(timestamp);

    CREATE TABLE IF NOT EXISTS domain_claims (
      id TEXT PRIMARY KEY,
      domain TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_domain_claims_status ON domain_claims(status);
  `)

  if (withSyncState) {
    mem.exec(`
      CREATE TABLE IF NOT EXISTS sync_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `)
  }

  return mem
}

/**
 * Seed a 12,000-row production-like skewed dataset:
 * - ~75% retired (9,000 rows), ~25% active (3,000 rows, incl. a few soft-deleted/featured/quarantined)
 * - Active rows: ~94% x402, ~6% L402/MPP
 * - Categories on active x402: ~70% uncategorized, small 'ai' + 'ai/agents', boundary decoys
 *   ('ai-tools', 'ai0', 'air', 'ai%_test'), plus other categories
 * - Health on active x402: ~5% healthy, ~50% unknown, ~40% down, ~5% degraded
 * - Source on active x402: ~94% bazaar, small satring, small curated, small merged 'bazaar,curated', 0 sponge
 */
function seedSkewedDataset(mem) {
  const insSvc = mem.prepare(`
    INSERT INTO services (
      id, name, description, url, hostname, protocol, category, source, source_id,
      health_status, status, provider_deleted, deleted_at, featured,
      domain_verified, is_template, is_demo, retired_batch, price_usd
    ) VALUES (
      @id, @name, @description, @url, @hostname, @protocol, @category, @source, @source_id,
      @health_status, @status, @provider_deleted, @deleted_at, @featured,
      @domain_verified, @is_template, @is_demo, @retired_batch, @price_usd
    )
  `)
  const insScore = mem.prepare(`
    INSERT INTO graph_endpoint_scores (service_id, authority_score, host_fanout_score, is_template_cluster)
    VALUES (?, ?, ?, ?)
  `)
  const insQuar = mem.prepare(`
    INSERT INTO quarantined_hosts (hostname, state, fail_streak) VALUES (?, 'quarantined', 5)
  `)

  const otherCats = ['finance', 'data', 'tools', 'media', 'crypto', 'search', 'payments', 'infra']
  const boundaryDecoys = ['ai-tools', 'ai0', 'air', 'ai%_test']

  const expected = {
    aiActiveX402Ids: [],
    satringActiveX402Ids: [],
    curatedActiveX402Ids: [],
    curatedSourceIdIds: [],
  }

  mem.transaction(() => {
    for (let q = 0; q < 5; q++) {
      insQuar.run(`bad-host-${q}.example.test`)
    }

    // 9,000 retired rows (~75% of 12,000)
    for (let i = 0; i < 9000; i++) {
      const id = `ret-${String(i).padStart(5, '0')}`
      insSvc.run({
        id,
        name: `Retired Service ${i}`,
        description: `Retired desc ${i}`,
        url: `https://ret-${i % 200}.example.test/api/${i}`,
        hostname: `ret-${i % 200}.example.test`,
        protocol: i % 20 === 0 ? 'L402' : 'x402',
        category: i % 10 < 7 ? 'uncategorized' : otherCats[i % otherCats.length],
        source: 'bazaar',
        source_id: i % 10 === 0 ? null : `bazaar-ret-${i}`,
        health_status: i % 2 === 0 ? 'unknown' : 'down',
        status: 'retired',
        provider_deleted: 0,
        deleted_at: null,
        featured: 0,
        domain_verified: 0,
        is_template: 0,
        is_demo: 0,
        retired_batch: 'auto-pass-1',
        price_usd: 0.01,
      })
    }

    // 3,000 active/non-retired rows (~25% of 12,000)
    // 2,820 x402 (~94%), 120 L402 (~4%), 60 MPP (~2%)
    for (let i = 0; i < 3000; i++) {
      const id = `act-${String(i).padStart(5, '0')}`
      const protocol = i < 2820 ? 'x402' : (i < 2940 ? 'L402' : 'MPP')
      const isSoftDeleted = i >= 2810 && i < 2820
      const isQuarantined = i >= 2800 && i < 2810
      const hostname = isQuarantined
        ? `bad-host-${i % 5}.example.test`
        : `host-${i % 150}.example.test`

      // Category distribution on active x402
      let category
      if (protocol === 'x402' && !isSoftDeleted && !isQuarantined) {
        if (i < 20) {
          category = 'ai'
          expected.aiActiveX402Ids.push(id)
        } else if (i < 35) {
          category = 'ai/agents'
          expected.aiActiveX402Ids.push(id)
        } else if (i < 55) {
          // 5 rows of each decoy: 'ai-tools', 'ai0', 'air', 'ai%_test'
          category = boundaryDecoys[(i - 35) % boundaryDecoys.length]
        } else if (i < 2020) {
          category = 'uncategorized'
        } else {
          category = otherCats[i % otherCats.length]
        }
      } else {
        category = i % 3 === 0 ? 'uncategorized' : otherCats[i % otherCats.length]
      }

      // Health distribution: ~5% healthy (140 rows), ~50% unknown, ~40% down, ~5% degraded
      let healthStatus
      if (i % 20 === 0) {
        healthStatus = 'healthy'
      } else if (i % 20 === 1) {
        healthStatus = 'degraded'
      } else if (i % 20 < 10) {
        healthStatus = 'down'
      } else {
        healthStatus = 'unknown'
      }

      // Source distribution on active x402: ~94% bazaar, small satring, small curated, small merged 'bazaar,curated'
      let source = 'bazaar'
      let sourceId = i % 15 === 0 ? null : `bazaar-act-${i}`
      if (protocol === 'x402' && !isSoftDeleted && !isQuarantined) {
        if (i >= 100 && i < 120) {
          source = 'satring'
          sourceId = `satring-${i}`
          expected.satringActiveX402Ids.push(id)
        } else if (i >= 120 && i < 130) {
          source = 'curated'
          sourceId = `curated/svc-${i - 120}.yaml`
          expected.curatedActiveX402Ids.push(id)
          expected.curatedSourceIdIds.push(id)
        } else if (i >= 130 && i < 140) {
          source = 'bazaar,curated'
          sourceId = `curated/svc-${i - 120}.yaml`
          expected.curatedActiveX402Ids.push(id)
          expected.curatedSourceIdIds.push(id)
        } else if (i >= 140 && i < 180) {
          source = 'self-registered'
          if (i === 140) sourceId = 'curated'
          else if (i === 141) sourceId = 'CURATED/upper.yaml'
          else if (i === 142) sourceId = 'other/curated/nested.yaml'
          else if (i === 143) sourceId = null
          else sourceId = `self-${i}`
        }
      } else if (protocol === 'L402') {
        source = 'satring'
        sourceId = `satring-l402-${i}`
      } else if (protocol === 'MPP') {
        source = 'mpp'
        sourceId = `mpp-${i}`
      }

      insSvc.run({
        id,
        name: `Active Service ${i}`,
        description: `Active desc ${i}`,
        url: `https://${hostname}/api/${i}`,
        hostname,
        protocol,
        category,
        source,
        source_id: sourceId,
        health_status: healthStatus,
        status: 'active',
        provider_deleted: isSoftDeleted ? 1 : 0,
        deleted_at: isSoftDeleted ? '2026-12-30 00:00:00' : null,
        featured: i < 5 ? 1 : 0,
        domain_verified: i < 25 ? 1 : 0,
        is_template: i % 50 === 0 ? 1 : 0,
        is_demo: 0,
        retired_batch: null,
        price_usd: 0.01,
      })

      if (i < 500) {
        insScore.run(id, (i % 10) / 10, 0.1, i % 25 === 0 ? 1 : 0)
      }
    }
  })()

  return expected
}

function getPlanText(database, sql, params) {
  return database
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(params)
    .map(r => r.detail)
    .join('\n')
}

describe('sqlite_stat4 per-index analysis and skewed-cardinality query-plan guard (#565)', () => {
  it('cloned :memory: DB has exact services index-name parity with src/db.js', () => {
    const mem = createClonedServicesDb()
    try {
      const appIndexes = getServicesIndexNames(appDb)
      const memIndexes = getServicesIndexNames(mem)
      assert.ok(appIndexes.length >= 10, `expected >= 10 services indexes in src/db.js, got ${appIndexes.length}`)
      assert.deepEqual(memIndexes, appIndexes)
    } finally {
      mem.close()
    }
  })

  it('contains zero PRAGMA optimize calls in src/db.js and src/scheduler.js', () => {
    const dbSrc = readFileSync(new URL('../src/db.js', import.meta.url), 'utf8')
    const schedSrc = readFileSync(new URL('../src/scheduler.js', import.meta.url), 'utf8')
    assert.ok(!/PRAGMA\s+optimize/i.test(dbSrc), 'src/db.js must not execute PRAGMA optimize')
    assert.ok(!/PRAGMA\s+optimize/i.test(schedSrc), 'src/scheduler.js must not execute PRAGMA optimize')
  })

  it('analyzeServicesIndexesAsync skips empty (0 rows) and tiny (< 100 rows) services tables without creating sqlite_stat1 entries', async () => {
    assert.equal(typeof dbMod.analyzeServicesIndexesAsync, 'function', 'analyzeServicesIndexesAsync must be exported from src/db.js')

    const mem = createClonedServicesDb()
    try {
      // 0 rows -> skip
      await dbMod.analyzeServicesIndexesAsync(mem)
      const hasStat1Empty = mem.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_stat1'").get()
      assert.equal(hasStat1Empty, undefined, 'empty services table must not create sqlite_stat1')

      // 50 rows (< 100 default minRows) -> skip
      const ins = mem.prepare(`
        INSERT INTO services (id, name, url, hostname, protocol, category, source, status, health_status)
        VALUES (?, ?, ?, 'tiny.example.test', 'x402', 'ai', 'bazaar', 'active', 'healthy')
      `)
      mem.transaction(() => {
        for (let i = 0; i < 50; i++) {
          ins.run(`tiny-${i}`, `Tiny ${i}`, `https://tiny.example.test/${i}`)
        }
      })()

      await dbMod.analyzeServicesIndexesAsync(mem)
      const hasStat1Tiny = mem.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_stat1'").get()
      assert.equal(hasStat1Tiny, undefined, '< 100-row services table must not create sqlite_stat1')
    } finally {
      mem.close()
    }
  })

  it('analyzeServicesIndexesAsync populates sqlite_stat1 & sqlite_stat4 with analysis_limit=0, yields, honors shouldAbort, handles missing sync_state and closed DB', async () => {
    const mem = createClonedServicesDb()
    try {
      seedSkewedDataset(mem)
      const allIndexes = getServicesIndexNames(mem)

      // Set a non-zero analysis_limit beforehand to prove analyzeServicesIndexesAsync enforces 0
      mem.pragma('analysis_limit = 400')

      // 1. Mid-loop shouldAbort stops cleanly and does NOT write services_analyze_last_at
      let aborted = false
      let abortYields = 0
      await dbMod.analyzeServicesIndexesAsync(mem, {
        force: true,
        shouldAbort: () => aborted,
        pause: async () => {
          abortYields++
          aborted = true
        },
      })
      assert.equal(abortYields, 1, 'should yield once before abort stops the loop')
      const abortedTs = mem.prepare("SELECT value FROM sync_state WHERE key = 'services_analyze_last_at'").get()
      assert.equal(abortedTs, undefined, 'aborted pass must NOT write services_analyze_last_at')
      const stat1AfterAbort = mem.prepare("SELECT idx FROM sqlite_stat1 WHERE tbl = 'services'").pluck().all()
      assert.equal(stat1AfterAbort.length, 1, 'only 1 index should be analyzed before abort')

      // 2. Full pass (force: true) populates sqlite_stat1 for every services index + non-empty sqlite_stat4
      mem.pragma('analysis_limit = 400')
      let yields = 0
      await dbMod.analyzeServicesIndexesAsync(mem, {
        force: true,
        pause: async () => { yields++ },
      })

      assert.equal(mem.pragma('analysis_limit', { simple: true }), 0, 'PRAGMA analysis_limit must remain 0')
      assert.equal(yields, allIndexes.length - 1, 'must yield between every index')

      const stat1Rows = mem.prepare("SELECT tbl, idx FROM sqlite_stat1 ORDER BY tbl, idx").all()
      const nonServicesStat1 = stat1Rows.filter(r => r.tbl !== 'services')
      assert.deepEqual(nonServicesStat1, [], 'must NEVER analyze tables other than services')

      const analyzedIdxNames = stat1Rows.map(r => r.idx).sort()
      assert.deepEqual(analyzedIdxNames, allIndexes, 'every services index must appear in sqlite_stat1')

      const stat4Count = mem.prepare("SELECT COUNT(*) AS c FROM sqlite_stat4 WHERE tbl = 'services'").get().c
      assert.ok(stat4Count > 0, `expected non-empty sqlite_stat4 for services, got ${stat4Count}`)

      const lastAtRow = mem.prepare("SELECT value FROM sync_state WHERE key = 'services_analyze_last_at'").get()
      assert.ok(lastAtRow && Number.isFinite(Date.parse(lastAtRow.value)), 'clean full pass must record ISO timestamp in sync_state')

      // 3. Subsequent force: false pass skips already-analyzed indexes (0 yields)
      let repeatYields = 0
      await dbMod.analyzeServicesIndexesAsync(mem, {
        force: false,
        pause: async () => { repeatYields++ },
      })
      assert.equal(repeatYields, 0, 'force: false must skip already-analyzed indexes')

      // 4. Adding a lazy index (idx_services_janitor_tree) causes force: false to analyze ONLY the new index
      dbMod.ensureJanitorCursorIndex(mem)
      const prevTs = lastAtRow.value
      let incrementalYields = 0
      await dbMod.analyzeServicesIndexesAsync(mem, {
        force: false,
        pause: async () => { incrementalYields++ },
      })
      assert.equal(incrementalYields, 0, 'single newly missing index needs 0 inter-index yields')
      const hasJanitorStat = mem.prepare("SELECT 1 FROM sqlite_stat1 WHERE tbl = 'services' AND idx = 'idx_services_janitor_tree'").get()
      assert.ok(hasJanitorStat, 'force: false must analyze newly added services index')
      const tsAfterIncremental = mem.prepare("SELECT value FROM sync_state WHERE key = 'services_analyze_last_at'").get()
      assert.equal(tsAfterIncremental.value, prevTs, 'partial incremental pass must not overwrite services_analyze_last_at')
    } finally {
      mem.close()
    }

    // 5. Missing sync_state table works cleanly without throwing
    const noSyncDb = createClonedServicesDb({ withSyncState: false })
    try {
      seedSkewedDataset(noSyncDb)
      await assert.doesNotReject(() => dbMod.analyzeServicesIndexesAsync(noSyncDb))
      const stat4Count = noSyncDb.prepare("SELECT COUNT(*) AS c FROM sqlite_stat4 WHERE tbl = 'services'").get().c
      assert.ok(stat4Count > 0)
    } finally {
      noSyncDb.close()
    }

    // 6. Closed DB does not throw
    await assert.doesNotReject(() => dbMod.analyzeServicesIndexesAsync(noSyncDb))

    // 7. SQLITE_FULL / exec error logs warning, never throws, and does not write services_analyze_last_at
    const errDb = createClonedServicesDb()
    try {
      seedSkewedDataset(errDb)
      const origExec = errDb.exec.bind(errDb)
      errDb.exec = (sql) => {
        if (String(sql).startsWith('ANALYZE')) {
          const err = new Error('database or disk is full')
          err.code = 'SQLITE_FULL'
          throw err
        }
        return origExec(sql)
      }
      const warnings = []
      const origWarn = console.warn
      console.warn = (...args) => warnings.push(args.join(' '))
      try {
        await assert.doesNotReject(() => dbMod.analyzeServicesIndexesAsync(errDb, { force: true }))
      } finally {
        console.warn = origWarn
      }
      assert.ok(warnings.some(w => w.includes('database or disk is full')), 'SQLITE_FULL error must log warning')
      assert.equal(
        errDb.prepare("SELECT value FROM sync_state WHERE key = 'services_analyze_last_at'").get(),
        undefined,
        'failed ANALYZE must not update services_analyze_last_at'
      )
    } finally {
      errDb.close()
    }
  })

  it('EXPLAIN QUERY PLAN & query correctness on 12,000-row skewed DB across COUNT(*), SELECT, graph JOIN, cursor, category, health, and source', async () => {
    const mem = createClonedServicesDb()
    try {
      const expected = seedSkewedDataset(mem)
      const curatedQuerySql = "SELECT id, url, protocol, source, status FROM services WHERE source_id GLOB 'curated/*'"

      const variants = [
        { label: 'no-graph-join', extra: { _hasGraphScores: false, _useGraphDemotion: false, _useGraphJoin: false } },
        { label: 'with-graph-join', extra: { _hasGraphScores: true, _useGraphDemotion: true, _useGraphJoin: true } },
      ]

      const checkCuratedGlobQuery = (stage) => {
        const plan = getPlanText(mem, curatedQuerySql, {})
        assert.ok(
          plan.includes('SEARCH services USING INDEX idx_services_curated_source_id'),
          `[${stage}] listCuratedTaggedServices expected SEARCH services USING INDEX idx_services_curated_source_id, got:\n${plan}`
        )
        const rows = mem.prepare(curatedQuerySql).all()
        assert.equal(rows.length, 20, `[${stage}] expected exactly 20 curated/* rows, got ${rows.length}`)
        assert.deepEqual(
          rows.map(r => r.id).sort(),
          [...expected.curatedSourceIdIds].sort(),
          `[${stage}] curated/* query must return only lowercase curated/* rows and exclude decoys`
        )
      }

      const cursorTok = servicesMod.encodeServiceCursor('act-00100')
      const skewedQueryCases = [
        { protocol: 'x402' },
        { protocol: 'x402', cursor: cursorTok },
        { health: 'healthy', protocol: 'x402' },
        { category: 'ai', protocol: 'x402' },
        { source: 'satring', protocol: 'x402' },
        { source: 'curated', protocol: 'x402' },
        { category: 'uncategorized', protocol: 'x402' },
        { health: 'unknown', protocol: 'x402' },
        { source: 'bazaar', protocol: 'x402' },
      ]

      // Before ANALYZE: curated GLOB uses idx_services_curated_source_id, and NO other skewed query selects it
      checkCuratedGlobQuery('pre-ANALYZE')
      for (const opts of skewedQueryCases) {
        for (const { label, extra } of variants) {
          const resolvedSources = (opts.source && servicesMod.VALID_SOURCE.has(opts.source))
            ? servicesMod.resolveMatchingSources(mem, opts.source)
            : undefined
          const q = servicesMod.buildServiceQuery({
            ...opts,
            ...extra,
            ...(resolvedSources !== undefined ? { _resolvedSources: resolvedSources } : {}),
          })
          if (opts.cursor === undefined) {
            const countPlan = getPlanText(mem, `SELECT COUNT(*) AS c FROM services ${q.where}`, q.params)
            assert.ok(
              !countPlan.includes('idx_services_curated_source_id'),
              `[pre-ANALYZE ${label}] COUNT(*) for ${JSON.stringify(opts)} must never select idx_services_curated_source_id:\n${countPlan}`
            )
          }
          const selectSql = opts.cursor !== undefined
            ? `SELECT ${servicesMod.API_COLUMNS} FROM services ${q.join} ${q.where} ${q.orderBy} LIMIT @_cursorLimit`
            : `SELECT ${servicesMod.API_COLUMNS} FROM services ${q.join} ${q.where} ${q.orderBy} LIMIT @limit OFFSET @offset`
          const selectParams = opts.cursor !== undefined
            ? { ...q.params, _cursorLimit: q.limit + 1 }
            : { ...q.params, limit: q.limit, offset: q.offset }
          const selectPlan = getPlanText(mem, selectSql, selectParams)
          assert.ok(
            !selectPlan.includes('idx_services_curated_source_id'),
            `[pre-ANALYZE ${label}] SELECT for ${JSON.stringify(opts)} must never select idx_services_curated_source_id:\n${selectPlan}`
          )
        }
      }

      await dbMod.analyzeServicesIndexesAsync(mem, { force: true })

      // After ANALYZE: sqlite_stat1 includes idx_services_curated_source_id and curated GLOB still uses it
      const hasCuratedStat1 = mem.prepare(
        "SELECT 1 FROM sqlite_stat1 WHERE tbl = 'services' AND idx = 'idx_services_curated_source_id'"
      ).get()
      assert.ok(hasCuratedStat1, 'sqlite_stat1 must include idx_services_curated_source_id after ANALYZE')
      checkCuratedGlobQuery('post-ANALYZE')

      const checkPlans = (opts, { expectIndex, forbidTempBtree = false }) => {
        for (const { label, extra } of variants) {
          const resolvedSources = (opts.source && servicesMod.VALID_SOURCE.has(opts.source))
            ? servicesMod.resolveMatchingSources(mem, opts.source)
            : undefined
          const q = servicesMod.buildServiceQuery({
            ...opts,
            ...extra,
            ...(resolvedSources !== undefined ? { _resolvedSources: resolvedSources } : {}),
          })

          // SELECT COUNT(*) plan (skipped in cursor mode)
          if (opts.cursor === undefined) {
            const countPlan = getPlanText(mem, `SELECT COUNT(*) AS c FROM services ${q.where}`, q.params)
            assert.ok(
              countPlan.includes(expectIndex),
              `[${label}] COUNT(*) for ${JSON.stringify(opts)} expected ${expectIndex}, got:\n${countPlan}`
            )
            assert.ok(
              !countPlan.includes('idx_services_curated_source_id'),
              `[${label}] COUNT(*) for ${JSON.stringify(opts)} must never select idx_services_curated_source_id:\n${countPlan}`
            )
          }

          // SELECT plan
          const selectSql = opts.cursor !== undefined
            ? `SELECT ${servicesMod.API_COLUMNS} FROM services ${q.join} ${q.where} ${q.orderBy} LIMIT @_cursorLimit`
            : `SELECT ${servicesMod.API_COLUMNS} FROM services ${q.join} ${q.where} ${q.orderBy} LIMIT @limit OFFSET @offset`
          const selectParams = opts.cursor !== undefined
            ? { ...q.params, _cursorLimit: q.limit + 1 }
            : { ...q.params, limit: q.limit, offset: q.offset }
          const selectPlan = getPlanText(mem, selectSql, selectParams)
          assert.ok(
            selectPlan.includes(expectIndex),
            `[${label}] SELECT for ${JSON.stringify(opts)} expected ${expectIndex}, got:\n${selectPlan}`
          )
          assert.ok(
            !selectPlan.includes('idx_services_curated_source_id'),
            `[${label}] SELECT for ${JSON.stringify(opts)} must never select idx_services_curated_source_id:\n${selectPlan}`
          )
          if (forbidTempBtree) {
            assert.ok(
              !selectPlan.includes('USE TEMP B-TREE FOR ORDER BY'),
              `[${label}] SELECT for ${JSON.stringify(opts)} must not use TEMP B-TREE FOR ORDER BY:\n${selectPlan}`
            )
          }
        }
      }

      // 1. Broad protocol=x402 -> idx_services_active_protocol_id
      checkPlans({ protocol: 'x402' }, { expectIndex: 'idx_services_active_protocol_id' })

      // 2. protocol=x402 + cursor -> idx_services_active_protocol_id with zero TEMP B-TREE FOR ORDER BY
      checkPlans(
        { protocol: 'x402', cursor: cursorTok },
        { expectIndex: 'idx_services_active_protocol_id', forbidTempBtree: true },
      )

      // 3. Selective health=healthy + protocol=x402 -> idx_services_health
      checkPlans({ health: 'healthy', protocol: 'x402' }, { expectIndex: 'idx_services_health' })

      // 4. Selective category=ai + protocol=x402 -> idx_services_category + exact/prefix semantics without wildcards/decoys
      checkPlans({ category: 'ai', protocol: 'x402' }, { expectIndex: 'idx_services_category' })
      const aiRes = servicesMod.queryServices(mem, { category: 'ai', protocol: 'x402', rawLimit: '200' })
      assert.equal(aiRes.total, expected.aiActiveX402Ids.length)
      assert.deepEqual(aiRes.services.map(s => s.id).sort(), [...expected.aiActiveX402Ids].sort())
      for (const svc of aiRes.services) {
        assert.ok(
          svc.category === 'ai' || svc.category.startsWith('ai/'),
          `unexpected category returned for category=ai: ${svc.category}`
        )
      }

      // 5. Selective source=satring and source=curated + protocol=x402 -> idx_services_source
      checkPlans({ source: 'satring', protocol: 'x402' }, { expectIndex: 'idx_services_source' })
      checkPlans({ source: 'curated', protocol: 'x402' }, { expectIndex: 'idx_services_source' })

      const satringRes = servicesMod.queryServices(mem, { source: 'satring', protocol: 'x402', rawLimit: '200' })
      assert.equal(satringRes.total, expected.satringActiveX402Ids.length)
      assert.deepEqual(satringRes.services.map(s => s.id).sort(), [...expected.satringActiveX402Ids].sort())

      const curatedRes = servicesMod.queryServices(mem, { source: 'curated', protocol: 'x402', rawLimit: '200' })
      assert.equal(curatedRes.total, expected.curatedActiveX402Ids.length)
      assert.deepEqual(curatedRes.services.map(s => s.id).sort(), [...expected.curatedActiveX402Ids].sort())
      assert.ok(
        curatedRes.services.some(s => s.source === 'bazaar,curated'),
        'source=curated must include merged bazaar,curated rows'
      )

      // 6. Dominant buckets paired with protocol=x402 -> idx_services_active_protocol_id
      checkPlans({ category: 'uncategorized', protocol: 'x402' }, { expectIndex: 'idx_services_active_protocol_id' })
      checkPlans({ health: 'unknown', protocol: 'x402' }, { expectIndex: 'idx_services_active_protocol_id' })
      checkPlans({ source: 'bazaar', protocol: 'x402' }, { expectIndex: 'idx_services_active_protocol_id' })

      // 7. Unmatched source=sponge short-circuits (1 = 0) and returns 0 rows
      const spongeResolved = servicesMod.resolveMatchingSources(mem, 'sponge')
      assert.deepEqual(spongeResolved, [])
      const spongeQuery = servicesMod.buildServiceQuery({ source: 'sponge', protocol: 'x402', _resolvedSources: spongeResolved })
      assert.ok(spongeQuery.where.includes('1 = 0'), `expected 1 = 0 short-circuit, got: ${spongeQuery.where}`)
      const spongeRes = servicesMod.queryServices(mem, { source: 'sponge', protocol: 'x402' })
      assert.equal(spongeRes.total, 0)
      assert.deepEqual(spongeRes.services, [])

      // Direct buildServiceQuery({ source: 'satring' }) without _resolvedSources retains recursive CTE and works
      const directCte = servicesMod.buildServiceQuery({ source: 'satring', protocol: 'x402' })
      assert.ok(directCte.where.includes('WITH RECURSIVE _ds'), 'direct call without _resolvedSources must retain recursive CTE')
      const directRows = mem.prepare(`SELECT id FROM services ${directCte.where}`).all(directCte.params)
      assert.deepEqual(directRows.map(r => r.id).sort(), [...expected.satringActiveX402Ids].sort())

      // _resolvedSources exceeding 50 entries falls back to the recursive CTE
      const oversizedSources = Array.from({ length: 51 }, (_, i) => `src-${i}`)
      const oversizedQuery = servicesMod.buildServiceQuery({
        source: 'satring',
        protocol: 'x402',
        _resolvedSources: oversizedSources,
      })
      assert.ok(oversizedQuery.where.includes('WITH RECURSIVE _ds'), '>50 _resolvedSources must fall back to recursive CTE')
      assert.equal(oversizedQuery.params.source, 'satring')

      // 8. resolveMatchingSources safely handles invalid / non-string inputs
      assert.deepEqual(servicesMod.resolveMatchingSources(mem, 'invalid'), [])
      assert.deepEqual(servicesMod.resolveMatchingSources(mem, ['satring']), [])
      assert.deepEqual(servicesMod.resolveMatchingSources(mem, null), [])

      // 9. queryServices and queryServicesHybrid ignore caller-supplied _resolvedSources (always compute from db)
      const spoofedRes = servicesMod.queryServices(mem, {
        source: 'satring',
        protocol: 'x402',
        _resolvedSources: ['bazaar'],
        rawLimit: '200',
      })
      assert.deepEqual(spoofedRes.services.map(s => s.id).sort(), [...expected.satringActiveX402Ids].sort())

      const prevApiKey = process.env.OPENAI_API_KEY
      delete process.env.OPENAI_API_KEY
      try {
        const spoofedHybrid = await servicesMod.queryServicesHybrid(mem, {
          q: 'Active Service',
          source: 'satring',
          protocol: 'x402',
          _resolvedSources: ['bazaar'],
          rawLimit: '200',
        })
        assert.deepEqual(spoofedHybrid.services.map(s => s.id).sort(), [...expected.satringActiveX402Ids].sort())
      } finally {
        if (prevApiKey !== undefined) process.env.OPENAI_API_KEY = prevApiKey
      }

      // 10. normalizeServiceQueryOpts preserves _resolvedSources as array and SUPPORTED_SERVICE_QUERY_PARAMS excludes it
      const norm = servicesMod.normalizeServiceQueryOpts({
        source: 'curated',
        _resolvedSources: ['curated', 'bazaar,curated'],
      })
      assert.deepEqual(norm._resolvedSources, ['curated', 'bazaar,curated'])
      assert.equal(servicesMod.SUPPORTED_SERVICE_QUERY_PARAMS.has('_resolvedSources'), false)
    } finally {
      mem.close()
    }
  })

  it('runDeferredBootTasks analyzes post-listen and pruneAllAsync respects !boot + 24h services_analyze_last_at throttle', async () => {
    const mem = createClonedServicesDb()
    try {
      seedSkewedDataset(mem)

      // 1. pruneAllAsync({ boot: true }) must skip analysis and preserve summary keys
      const bootPruneSummary = await dbMod.pruneAllAsync(mem, { boot: true })
      assert.deepEqual(
        Object.keys(bootPruneSummary).sort(),
        ['healthChecksDeleted', 'queryLogRolled', 'registrationAttemptsDeleted', 'softDeletedPurged'],
      )
      assert.equal(
        mem.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_stat1'").get(),
        undefined,
        'pruneAllAsync({ boot: true }) must NOT run ANALYZE'
      )

      // 2. runDeferredBootTasks runs analyzeServicesIndexesAsync({ force: false }) and preserves return keys
      const bootResult = await dbMod.runDeferredBootTasks(mem)
      assert.deepEqual(Object.keys(bootResult).sort(), ['diagnostics', 'vacuumSteps', 'verifiedSync'])
      const stat4AfterBoot = mem.prepare("SELECT COUNT(*) AS c FROM sqlite_stat4 WHERE tbl = 'services'").get().c
      assert.ok(stat4AfterBoot > 0, 'runDeferredBootTasks must populate sqlite_stat4 on populated DB')

      // 3. pruneAllAsync({ boot: false }) skips when services_analyze_last_at is recent (< 24h)
      const recentTs = new Date(Date.now() - 60 * 60 * 1000).toISOString()
      mem.prepare(`
        INSERT INTO sync_state (key, value) VALUES ('services_analyze_last_at', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(recentTs)

      const recentSummary = await dbMod.pruneAllAsync(mem, { boot: false })
      assert.deepEqual(
        Object.keys(recentSummary).sort(),
        ['healthChecksDeleted', 'queryLogRolled', 'registrationAttemptsDeleted', 'softDeletedPurged'],
      )
      assert.equal(
        mem.prepare("SELECT value FROM sync_state WHERE key = 'services_analyze_last_at'").get().value,
        recentTs,
        'pruneAllAsync({ boot: false }) must skip analysis when last run < 24h ago'
      )

      // 4. pruneAllAsync({ boot: false }) re-analyzes when services_analyze_last_at is stale (> 24h)
      const staleTs = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()
      mem.prepare("UPDATE sync_state SET value = ? WHERE key = 'services_analyze_last_at'").run(staleTs)

      await dbMod.pruneAllAsync(mem, { boot: false })
      const refreshedTs = mem.prepare("SELECT value FROM sync_state WHERE key = 'services_analyze_last_at'").get().value
      assert.notEqual(refreshedTs, staleTs, 'pruneAllAsync({ boot: false }) must refresh stale (>24h) stats')
      assert.ok(Date.now() - Date.parse(refreshedTs) < 60_000, 'refreshed timestamp must be recent')

      // 5. Unparseable timestamp also triggers re-analysis
      mem.prepare("UPDATE sync_state SET value = 'not-a-valid-date' WHERE key = 'services_analyze_last_at'").run()
      await dbMod.pruneAllAsync(mem, { boot: false })
      const fixedTs = mem.prepare("SELECT value FROM sync_state WHERE key = 'services_analyze_last_at'").get().value
      assert.ok(Number.isFinite(Date.parse(fixedTs)), 'unparseable timestamp must trigger re-analysis')
    } finally {
      mem.close()
    }
  })

  it('GET /api/v1/export.csv normalizes filters before resolving sources and handles repeated ?source= params without error', async () => {
    const prevEnabled = process.env.L402_ENABLED
    const prevGateway = process.env.L402_GATEWAY
    const prevNodeEnv = process.env.NODE_ENV
    const seededIds = ['exp-565-curated', 'exp-565-merged', 'exp-565-bazaar']
    let apiUrl = null

    try {
      appDb.prepare(`
        INSERT OR REPLACE INTO services (id, name, url, hostname, protocol, category, source, status, health_status)
        VALUES
          ('exp-565-curated', 'Export Curated', 'https://exp565.example.test/1', 'exp565.example.test', 'x402', 'ai', 'curated', 'active', 'healthy'),
          ('exp-565-merged', 'Export Merged', 'https://exp565.example.test/2', 'exp565.example.test', 'x402', 'ai/agents', 'bazaar,curated', 'active', 'healthy'),
          ('exp-565-bazaar', 'Export Bazaar', 'https://exp565.example.test/3', 'exp565.example.test', 'x402', 'ai-tools', 'bazaar', 'active', 'healthy')
      `).run()

      process.env.L402_ENABLED = 'true'
      process.env.L402_GATEWAY = 'mock'
      delete process.env.NODE_ENV
      resetProvider()

      apiUrl = await startServer()

      const res = await fetch(`${apiUrl}/api/v1/export.csv?source=curated&source=bazaar&category=ai`, {
        headers: { Authorization: MOCK_L402_AUTH },
      })
      assert.equal(res.status, 200, 'repeated ?source= on export.csv must return 200')
      const csv = await res.text()
      assert.ok(csv.includes('exp-565-curated'), 'CSV must include curated row')
      assert.ok(csv.includes('exp-565-merged'), 'CSV must include merged bazaar,curated row')
      assert.ok(!csv.includes('exp-565-bazaar'), 'CSV must exclude bazaar-only and ai-tools rows')
    } finally {
      if (apiUrl) await stopServer()
      for (const id of seededIds) {
        try { appDb.prepare('DELETE FROM services WHERE id = ?').run(id) } catch {}
      }
      if (prevEnabled === undefined) delete process.env.L402_ENABLED
      else process.env.L402_ENABLED = prevEnabled
      if (prevGateway === undefined) delete process.env.L402_GATEWAY
      else process.env.L402_GATEWAY = prevGateway
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = prevNodeEnv
      resetProvider()
    }
  })

  it('pre- and post-ANALYZE EXPLAIN QUERY PLAN & accuracy for findOpportunities, buildProbeSample, and pages.js indexed lookups (#600)', async () => {
    const mem = createClonedServicesDb()
    try {
      seedSkewedDataset(mem)
      mem.prepare("UPDATE services SET reliability_score = 92 WHERE health_status = 'healthy'").run()

      // Insert a health_check row for a healthy row per protocol so buildProbeSample exercises the full path
      const sampleHealthyIds = mem.prepare(`
        SELECT id FROM services
        WHERE status = 'active' AND health_status = 'healthy'
        GROUP BY protocol
      `).pluck().all()
      const insCheck = mem.prepare(`
        INSERT INTO health_checks (service_id, status, response_time_ms, http_status)
        VALUES (?, 'healthy', 120, 402)
      `)
      for (const sid of sampleHealthyIds) {
        insCheck.run(sid)
      }

      // Verify source coupling for the 3 inline indexed queries in src/routes/pages.js
      const pagesSrc = readFileSync(new URL('../src/routes/pages.js', import.meta.url), 'utf8')
      assert.ok(
        pagesSrc.includes("FROM services WHERE id IN (${placeholders}) AND (status = 'active' OR status IS NULL) AND ${NOT_QUARANTINED} AND health_status != 'down'"),
        'src/routes/pages.js must contain the featured id IN (...) query'
      )
      assert.ok(
        pagesSrc.includes("SELECT * FROM services WHERE id = ? AND (provider_deleted = 0 OR provider_deleted IS NULL)"),
        'src/routes/pages.js must contain the /service/:id WHERE id = ? query'
      )
      assert.ok(
        pagesSrc.includes("WHERE url = ? AND id != ? AND (status = 'active' OR status IS NULL) AND (provider_deleted = 0 OR provider_deleted IS NULL)"),
        'src/routes/pages.js must contain the related_services WHERE url = ? AND id != ? query'
      )

      const capturePlansDuring = (fn) => {
        const origPrepare = mem.prepare.bind(mem)
        const captured = []
        mem.prepare = (sql) => {
          const stmt = origPrepare(sql)
          const origAll = stmt.all.bind(stmt)
          const origGet = stmt.get.bind(stmt)
          stmt.all = (...args) => {
            const plan = origPrepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(r => r.detail).join('\n')
            captured.push({ sql, plan })
            return origAll(...args)
          }
          stmt.get = (...args) => {
            const plan = origPrepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(r => r.detail).join('\n')
            captured.push({ sql, plan })
            return origGet(...args)
          }
          return stmt
        }
        try {
          const result = fn()
          return { result, captured }
        } finally {
          mem.prepare = origPrepare
        }
      }

      // Ground-truth per-category counts on listed (active, non-deleted, non-quarantined) rows
      const expectedCategoryCounts = (protocol) => {
        const protoSql = protocol ? ' AND protocol = ?' : ''
        const rows = mem.prepare(`
          SELECT category, COUNT(*) AS total,
                 SUM(CASE WHEN health_status = 'healthy' THEN 1 ELSE 0 END) AS healthy,
                 SUM(CASE WHEN protocol = 'L402' THEN 1 ELSE 0 END) AS l402,
                 SUM(CASE WHEN protocol = 'x402' THEN 1 ELSE 0 END) AS x402,
                 SUM(CASE WHEN protocol = 'MPP' THEN 1 ELSE 0 END) AS mpp
          FROM services
          WHERE ${LISTED} AND category IS NOT NULL${protoSql}
          GROUP BY category
        `).all(...(protocol ? [protocol] : []))
        return new Map(rows.map(r => [r.category, r]))
      }

      const verifyAll = (stage) => {
        // 1. findOpportunities unfiltered + per protocol
        for (const proto of [undefined, 'x402', 'L402', 'MPP']) {
          const expectedMap = expectedCategoryCounts(proto)
          const { result: opps, captured } = capturePlansDuring(() =>
            findOpportunities(mem, proto ? { protocol: proto } : {})
          )
          const svcPlans = captured.filter(c => /\bFROM\s+services\b/i.test(c.sql))
          assert.ok(svcPlans.length >= 1, `[${stage}] findOpportunities(${proto || 'all'}) must execute a services query`)
          for (const { plan } of svcPlans) {
            const expectedIdx = proto ? 'idx_services_active_protocol_id' : 'idx_services_category'
            assert.ok(
              plan.includes(expectedIdx),
              `[${stage}] findOpportunities(${proto || 'all'}) expected ${expectedIdx}, got:\n${plan}`
            )
            assert.ok(!plan.includes('SCAN services'), `[${stage}] findOpportunities(${proto || 'all'}) must not SCAN services:\n${plan}`)
            assert.ok(
              !plan.includes('idx_services_curated_source_id'),
              `[${stage}] findOpportunities(${proto || 'all'}) must not use idx_services_curated_source_id:\n${plan}`
            )
          }

          assert.ok(opps.length > 0, `[${stage}] findOpportunities(${proto || 'all'}) must return opportunities`)
          for (const opp of opps) {
            const gt = expectedMap.get(opp.category)
            assert.ok(gt, `[${stage}] unexpected category ${opp.category} for ${proto || 'all'}`)
            assert.equal(opp.total_endpoints, gt.total, `[${stage}] total_endpoints mismatch for ${opp.category} (${proto || 'all'})`)
            assert.equal(opp.healthy_endpoints, gt.healthy, `[${stage}] healthy_endpoints mismatch for ${opp.category} (${proto || 'all'})`)
            assert.deepEqual(
              opp.protocol_coverage,
              { L402: gt.l402, x402: gt.x402, MPP: gt.mpp },
              `[${stage}] protocol_coverage mismatch for ${opp.category} (${proto || 'all'})`
            )
          }
        }

        // 2. buildProbeSample for L402, x402, MPP
        for (const proto of ['L402', 'x402', 'MPP']) {
          const { result: sample, captured } = capturePlansDuring(() => buildProbeSample(mem, proto))
          assert.equal(sample.service.protocol, proto)
          assert.ok(
            !sample.service.name.startsWith('Example '),
            `[${stage}] buildProbeSample(${proto}) should match a seeded healthy row, got ${sample.service.name}`
          )
          const svcPlans = captured.filter(c => /\bFROM\s+services\b/i.test(c.sql))
          assert.ok(svcPlans.length >= 1, `[${stage}] buildProbeSample(${proto}) must query services`)
          for (const { plan } of svcPlans) {
            assert.ok(
              /SEARCH services USING INDEX (idx_services_health|idx_services_protocol|idx_services_active_protocol_id)/.test(plan),
              `[${stage}] buildProbeSample(${proto}) expected indexed SEARCH on services, got:\n${plan}`
            )
            assert.ok(!plan.includes('SCAN services'), `[${stage}] buildProbeSample(${proto}) must not SCAN services:\n${plan}`)
            assert.ok(
              !plan.includes('idx_services_curated_source_id'),
              `[${stage}] buildProbeSample(${proto}) must not use idx_services_curated_source_id:\n${plan}`
            )
          }
        }

        // 3. pages.js inline indexed lookups
        const inIds = ['act-00000', 'act-00001', 'act-00002']
        const inPlan = mem.prepare(
          `EXPLAIN QUERY PLAN SELECT ${servicesMod.API_COLUMNS} FROM services WHERE id IN (?,?,?) AND (status = 'active' OR status IS NULL) AND ${NOT_QUARANTINED} AND health_status != 'down'`
        ).all(...inIds).map(r => r.detail).join('\n')
        assert.ok(inPlan.includes('sqlite_autoindex_services_1'), `[${stage}] pages.js id IN (...) expected sqlite_autoindex_services_1, got:\n${inPlan}`)
        assert.ok(!inPlan.includes('SCAN services'), `[${stage}] pages.js id IN (...) must not SCAN services:\n${inPlan}`)
        assert.ok(!inPlan.includes('idx_services_curated_source_id'), `[${stage}] pages.js id IN (...) must not use idx_services_curated_source_id:\n${inPlan}`)

        const byIdPlan = mem.prepare(
          `EXPLAIN QUERY PLAN SELECT * FROM services WHERE id = ? AND (provider_deleted = 0 OR provider_deleted IS NULL)`
        ).all('act-00000').map(r => r.detail).join('\n')
        assert.ok(byIdPlan.includes('sqlite_autoindex_services_1'), `[${stage}] pages.js id = ? expected sqlite_autoindex_services_1, got:\n${byIdPlan}`)
        assert.ok(!byIdPlan.includes('SCAN services'), `[${stage}] pages.js id = ? must not SCAN services:\n${byIdPlan}`)
        assert.ok(!byIdPlan.includes('idx_services_curated_source_id'), `[${stage}] pages.js id = ? must not use idx_services_curated_source_id:\n${byIdPlan}`)

        const relatedPlan = mem.prepare(
          `EXPLAIN QUERY PLAN SELECT id, protocol, health_status, price_sats, price_usd, payment_asset, payment_network, reliability_score, uptime_30d, latency_p50_ms
           FROM services
           WHERE url = ? AND id != ? AND (status = 'active' OR status IS NULL) AND (provider_deleted = 0 OR provider_deleted IS NULL)`
        ).all('https://host-0.example.test/api/0', 'act-00000').map(r => r.detail).join('\n')
        assert.ok(relatedPlan.includes('idx_services_url_protocol'), `[${stage}] pages.js url = ? AND id != ? expected idx_services_url_protocol, got:\n${relatedPlan}`)
        assert.ok(!relatedPlan.includes('SCAN services'), `[${stage}] pages.js url = ? AND id != ? must not SCAN services:\n${relatedPlan}`)
        assert.ok(!relatedPlan.includes('idx_services_curated_source_id'), `[${stage}] pages.js url = ? AND id != ? must not use idx_services_curated_source_id:\n${relatedPlan}`)
      }

      verifyAll('pre-ANALYZE')
      await dbMod.analyzeServicesIndexesAsync(mem, { force: true })
      verifyAll('post-ANALYZE')
    } finally {
      mem.close()
    }
  })
})
