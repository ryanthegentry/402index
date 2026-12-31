#!/usr/bin/env node
/**
 * Standalone 100k-row LadybugDB projection sync benchmark & PRD #437 release-gate CLI.
 *
 * Safety invariants:
 * - Zero top-level imports of src/db.js (or any app module that transitively loads src/db.js).
 * - Validates CLI flags and refuses any --db path under /data (lexical + realpathSync).
 * - Copies any --db snapshot into an isolated temp directory before mutating syncs.
 * - Sets DB_PATH=':memory:', DISABLE_SQLITE_VEC='1', GRAPH_ENABLED='true', GRAPH_SEARCH_ENABLED='true'
 *   BEFORE dynamic import() of app modules so live DB files are never opened or created.
 * - Cleans up temp files and closes all native handles in finally.
 */
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import Database from 'better-sqlite3'

const BYTES_PER_MIB = 1024 * 1024

function isUnderDataPath(targetPath) {
  const resolved = resolve(targetPath)
  if (resolved === '/data' || resolved.startsWith('/data/')) return true
  try {
    const real = realpathSync(resolved)
    if (real === '/data' || real.startsWith('/data/')) return true
  } catch {
    // Path may not exist yet; lexical check above already applied.
  }
  return false
}

function parseArgs(argv) {
  let rows = 100_000
  let dbPath = null
  let bufferPoolMb = Number(process.env.GRAPH_BUFFER_POOL_MB) || 512
  let chunkSize = Number(process.env.GRAPH_SYNC_CHUNK_SIZE) || 5000
  let json = false
  let help = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--rows' && argv[i + 1]) {
      rows = parseInt(argv[++i], 10)
    } else if (arg === '--db' && argv[i + 1]) {
      dbPath = argv[++i]
    } else if (arg === '--buffer-pool-mb' && argv[i + 1]) {
      bufferPoolMb = parseInt(argv[++i], 10)
    } else if (arg === '--chunk-size' && argv[i + 1]) {
      chunkSize = parseInt(argv[++i], 10)
    } else if (arg === '--json') {
      json = true
    } else if (arg === '--help' || arg === '-h') {
      help = true
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`)
    }
  }

  if (!Number.isSafeInteger(rows) || rows < 1) {
    throw new Error('--rows must be a positive integer')
  }
  if (!Number.isSafeInteger(bufferPoolMb) || bufferPoolMb < 32 || bufferPoolMb > 1024) {
    throw new Error('--buffer-pool-mb must be an integer in [32, 1024]')
  }
  if (!Number.isSafeInteger(chunkSize) || chunkSize < 100 || chunkSize > 50_000) {
    throw new Error('--chunk-size must be an integer in [100, 50000]')
  }

  if (dbPath !== null) {
    if (isUnderDataPath(dbPath)) {
      throw new Error(`Refusing to benchmark --db path under /data: ${dbPath}`)
    }
    if (!existsSync(dbPath)) {
      throw new Error(`Snapshot --db file does not exist: ${dbPath}`)
    }
  }

  return { rows, dbPath, bufferPoolMb, chunkSize, json, help }
}

function measureGraphFootprintBytes(graphPath) {
  const dir = resolve(graphPath, '..')
  const base = basename(graphPath)
  let total = 0
  if (!existsSync(dir)) return 0
  for (const name of readdirSync(dir)) {
    if (name === base || name.startsWith(`${base}.`)) {
      try {
        const st = lstatSync(join(dir, name))
        if (st.isFile()) total += st.size
      } catch {}
    }
  }
  return total
}

function round2(n) {
  return Math.round(n * 100) / 100
}

function createSyntheticDatabase(dbFilePath, totalRows, {
  ensureQuarantineSchema,
  ensureSchedulerEvents,
  ensureRouterOutcomesSchema,
  ensureGraphTablesSchema,
}) {
  const database = new Database(dbFilePath)
  database.pragma('journal_mode = DELETE')
  database.pragma('synchronous = NORMAL')

  database.exec(`
    CREATE TABLE services (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      url TEXT NOT NULL,
      protocol TEXT NOT NULL CHECK(protocol IN ('L402', 'x402', 'both', 'MPP')),
      price_sats INTEGER,
      price_usd REAL,
      payment_asset TEXT,
      payment_network TEXT,
      category TEXT,
      provider TEXT,
      source TEXT NOT NULL DEFAULT 'bazaar',
      featured INTEGER DEFAULT 0,
      registered_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      health_status TEXT DEFAULT 'unknown',
      probe_status TEXT DEFAULT 'probeable',
      uptime_30d REAL,
      latency_p50_ms INTEGER,
      last_checked TEXT,
      http_method TEXT DEFAULT 'GET',
      reliability_score REAL,
      x402_payment_valid INTEGER,
      x402_facilitator_reachable INTEGER,
      x402_asset_known INTEGER,
      l402_compliant INTEGER,
      l402_degrade_reason TEXT,
      l402_format TEXT,
      lnget_compatible INTEGER,
      is_template INTEGER DEFAULT 0,
      is_demo INTEGER DEFAULT 0,
      verified INTEGER DEFAULT 0,
      domain_verified INTEGER DEFAULT 0,
      status TEXT DEFAULT 'active',
      provider_deleted INTEGER DEFAULT 0,
      deleted_at TEXT,
      hostname TEXT
    );
    CREATE TABLE sync_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `)
  ensureQuarantineSchema(database)
  ensureSchedulerEvents(database)
  ensureRouterOutcomesSchema(database)
  ensureGraphTablesSchema(database)

  const categories = [
    'finance/pricing',
    'ai/chat',
    'ai/image-generation',
    'weather/forecast',
    'data/search',
    'crypto/defi',
    'crypto/onchain',
    'dev/code-review',
    'media/transcription',
    'web/scraping',
    'maps/geocoding',
    'security/audit',
    'analytics/market',
    'comms/sms',
    'storage/pinning',
    'compute/sandbox',
    'legal/compliance',
    'social/sentiment',
    'news/feeds',
    'uncategorized',
  ]

  const insertSvc = database.prepare(`
    INSERT INTO services (
      id, name, description, url, protocol, price_sats, price_usd,
      payment_asset, payment_network, category, provider, source,
      featured, updated_at, health_status, latency_p50_ms, reliability_score,
      http_method, is_template, is_demo, verified, domain_verified,
      status, provider_deleted, hostname
    ) VALUES (
      @id, @name, @description, @url, @protocol, @price_sats, @price_usd,
      @payment_asset, @payment_network, @category, @provider, @source,
      @featured, @updated_at, @health_status, @latency_p50_ms, @reliability_score,
      @http_method, @is_template, @is_demo, @verified, @domain_verified,
      'active', 0, @hostname
    )
  `)

  const quarantinedHosts = Array.from({ length: Math.min(25, Math.max(1, Math.floor(totalRows / 20))) }, (_, i) => `quar-${i}.spam.example`)

  const insertBatch = database.transaction((start, end) => {
    for (let i = start; i < end; i++) {
      const id = `bench-svc-${String(i).padStart(6, '0')}`
      const mod100 = i % 100
      const isTemplate = mod100 >= 65 && mod100 < 95 ? 1 : 0
      const isQuar = mod100 >= 95
      const isVerifiedGw = mod100 < 10
      const isNullHost = mod100 === 64

      let hostname
      let url
      let provider
      if (isNullHost) {
        hostname = null
        url = `https://nullhost-${i}.example/v1/ep`
        provider = `NullProv-${i % 50}`
      } else if (isQuar) {
        hostname = quarantinedHosts[i % quarantinedHosts.length]
        url = `https://${hostname}/v1/ep-${i}`
        provider = `QuarProv-${i % 25}`
      } else if (isTemplate) {
        hostname = `tpl-cluster-${i % 200}.example`
        url = `https://${hostname}/api/template-${Math.floor(i / 200)}`
        provider = `TplProv-${i % 200}`
      } else if (isVerifiedGw) {
        hostname = `gw-${i % 50}.verified.example`
        url = `https://${hostname}/v1/tool-${i}`
        provider = `VerifiedGW-${i % 50}`
      } else {
        hostname = `api-${i % Math.max(100, Math.floor(totalRows / 10))}.service.example`
        url = `https://${hostname}/v1/resource-${i}`
        provider = `Provider-${i % Math.max(100, Math.floor(totalRows / 15))}`
      }

      const protocol = mod100 < 70 ? 'x402' : (mod100 < 85 ? 'L402' : (mod100 < 97 ? 'MPP' : 'both'))
      const category = categories[i % categories.length]
      const healthStatus = (i % 10 < 7) ? 'healthy' : (i % 10 === 7 ? 'degraded' : (i % 10 === 8 ? 'down' : 'unknown'))

      const dayOffset = (i % 30) + 1
      const hour = i % 24
      const min = (i * 7) % 60
      const sec = (i * 13) % 60
      const updatedAt = `2026-11-${String(dayOffset).padStart(2, '0')} ${String(hour).padStart(2, '0')}:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`

      insertSvc.run({
        id,
        name: `Bench ${category.split('/')[0]} Endpoint ${i}`,
        description: `Synthetic benchmark paid API for ${category} workloads`,
        url,
        protocol,
        price_sats: protocol === 'L402' || protocol === 'both' ? 10 + (i % 500) : null,
        price_usd: round2(0.001 + (i % 50) * 0.002),
        payment_asset: protocol === 'L402' ? 'BTC' : 'USDC',
        payment_network: protocol === 'L402' ? 'lightning' : 'base',
        category,
        provider,
        source: isVerifiedGw ? 'exclusive' : (protocol === 'L402' ? 'satring' : 'bazaar'),
        featured: i % 500 === 0 ? 1 : 0,
        updated_at: updatedAt,
        health_status: healthStatus,
        latency_p50_ms: 40 + (i % 400),
        reliability_score: 60 + (i % 40),
        http_method: i % 4 === 0 ? 'POST' : 'GET',
        is_template: isTemplate,
        is_demo: 0,
        verified: isVerifiedGw ? 1 : 0,
        domain_verified: isVerifiedGw ? 1 : 0,
        hostname,
      })
    }
  })

  for (let i = 0; i < totalRows; i += 5000) {
    insertBatch(i, Math.min(totalRows, i + 5000))
  }

  const insQuar = database.prepare("INSERT OR IGNORE INTO quarantined_hosts (hostname, state) VALUES (?, 'quarantined')")
  database.transaction(() => {
    for (const h of quarantinedHosts) insQuar.run(h)
  })()

  // Seed representative outcomes, explicit capabilities, and explicit fallbacks
  const outcomeCount = Math.min(1000, Math.max(10, Math.floor(totalRows / 100)))
  const insOutcome = database.prepare(`
    INSERT INTO router_outcomes (
      id, resolution_seq, service_id, rail, network, route,
      delivered, latency_ms, settled_sats, charged_usd, loss_sats, resolved_at
    ) VALUES (?, ?, ?, 'L402', 'lightning', 'direct', ?, ?, 25, 0.02, ?, '2026-12-01T10:05:00Z')
  `)
  database.transaction(() => {
    for (let i = 1; i <= outcomeCount; i++) {
      const targetIdx = (i * 7) % totalRows
      const svcId = `bench-svc-${String(targetIdx).padStart(6, '0')}`
      const delivered = i % 10 === 0 ? 0 : 1
      const loss = delivered === 0 && i % 20 === 0 ? 25 : 0
      insOutcome.run(i, i, svcId, delivered, 60 + (i % 200), loss)
    }
  })()

  const capCount = Math.min(200, totalRows)
  const insCap = database.prepare(`
    INSERT OR IGNORE INTO endpoint_capabilities (service_id, capability_slug, confidence, source)
    VALUES (?, ?, 0.95, 'explicit')
  `)
  database.transaction(() => {
    for (let i = 0; i < capCount; i++) {
      insCap.run(`bench-svc-${String(i).padStart(6, '0')}`, 'finance-pricing')
    }
  })()

  if (totalRows >= 4) {
    const insFb = database.prepare(`
      INSERT OR IGNORE INTO fallback_edges (from_service_id, to_service_id, capability_slug, priority, source)
      VALUES (?, ?, 'finance-pricing', 10, 'explicit')
    `)
    const fbPairs = Math.min(100, Math.floor(totalRows / 2))
    database.transaction(() => {
      for (let i = 0; i < fbPairs; i++) {
        const fromId = `bench-svc-${String(i * 2).padStart(6, '0')}`
        const toId = `bench-svc-${String(i * 2 + 1).padStart(6, '0')}`
        insFb.run(fromId, toId)
      }
    })()
  }

  return database
}

async function measurePhase(baselineRssBytes, fn) {
  const eld = monitorEventLoopDelay({ resolution: 10 })
  eld.enable()
  let peakRss = process.memoryUsage().rss
  const rssTimer = setInterval(() => {
    const rss = process.memoryUsage().rss
    if (rss > peakRss) peakRss = rss
  }, 50)
  rssTimer.unref?.()

  const started = performance.now()
  try {
    const result = await fn()
    const durationMs = performance.now() - started
    const endRss = process.memoryUsage().rss
    if (endRss > peakRss) peakRss = endRss
    eld.disable()
    clearInterval(rssTimer)

    const maxEldMs = Number.isFinite(eld.max) && eld.max > 0 ? eld.max / 1e6 : 0
    const p99EldMs = Number.isFinite(eld.percentile(99)) && eld.percentile(99) > 0 ? eld.percentile(99) / 1e6 : 0
    return {
      result,
      duration_ms: round2(durationMs),
      peak_rss_mb: round2(peakRss / BYTES_PER_MIB),
      peak_rss_delta_mb: round2((peakRss - baselineRssBytes) / BYTES_PER_MIB),
      max_event_loop_delay_ms: round2(maxEldMs),
      p99_event_loop_delay_ms: round2(p99EldMs),
    }
  } catch (err) {
    eld.disable()
    clearInterval(rssTimer)
    throw err
  }
}

function formatTable(report) {
  const lines = [
    '=== 402index LadybugDB Projection Sync Benchmark (PRD #437 Gate) ===',
    `Mode: ${report.mode} | Rows: ${report.rows} | Buffer Pool: ${report.buffer_pool_mb} MiB | Chunk: ${report.chunk_size}`,
    `Baseline RSS: ${report.baseline_rss_mb} MiB`,
    '',
    'Phase                  | Duration (ms) | Peak RSS Delta (MiB) | Max ELD (ms) | Notes',
    '-----------------------+---------------+----------------------+--------------+---------------------------',
    `Cold full rebuild      | ${String(report.cold_rebuild.duration_ms).padStart(13)} | ${String(report.cold_rebuild.peak_rss_delta_mb).padStart(20)} | ${String(report.cold_rebuild.max_event_loop_delay_ms).padStart(12)} | ep=${report.cold_rebuild.endpoints}, fb=${report.cold_rebuild.fallback_edges}, disk=${report.cold_rebuild.disk_footprint_mb} MiB`,
    `Incremental no-op      | ${String(report.noop_tick.duration_ms).padStart(13)} | ${String(report.noop_tick.peak_rss_delta_mb).padStart(20)} | ${String(report.noop_tick.max_event_loop_delay_ms).padStart(12)} | noop=${report.noop_tick.noop}, written=${report.noop_tick.scores_written}`,
    `Small-delta tick       | ${String(report.delta_tick.duration_ms).padStart(13)} | ${String(report.delta_tick.peak_rss_delta_mb).padStart(20)} | ${String(report.delta_tick.max_event_loop_delay_ms).padStart(12)} | noop=${Boolean(report.delta_tick.noop)}, written=${report.delta_tick.scores_written}`,
    `6h full reconcile      | ${String(report.full_reconcile.duration_ms).padStart(13)} | ${String(report.full_reconcile.peak_rss_delta_mb).padStart(20)} | ${String(report.full_reconcile.max_event_loop_delay_ms).padStart(12)} | disk=${report.full_reconcile.disk_footprint_mb} MiB`,
    '',
    `SQLite Queries: queryServices=${report.sqlite_queries.query_services_ms}ms | excludeTemplates=${report.sqlite_queries.exclude_templates_ms}ms | discoverViaSqlite=${report.sqlite_queries.discover_sqlite_ms}ms | unusedIdx=${report.sqlite_queries.unused_index_present}`,
    `Concurrent Graph Reads (16x): ok=${report.concurrent_reads.succeeded}/${report.concurrent_reads.total} | errors=${report.concurrent_reads.errors} | total=${report.concurrent_reads.duration_ms}ms | p95=${report.concurrent_reads.p95_latency_ms}ms`,
    '',
    `PRD #437 Gates: ${report.gates.all_passed ? 'PASS' : 'FAIL'} ` +
      `(rssDelta<=${1024}MiB: ${report.gates.peak_rss_delta_le_1gb}, ` +
      `maxELD<200ms: ${report.gates.max_event_loop_delay_lt_200ms}, ` +
      `disk<400MiB: ${report.gates.disk_footprint_lt_400mb}, ` +
      `noop: ${report.gates.noop_short_circuited}, ` +
      `reads0Err: ${report.gates.concurrent_reads_zero_errors})`,
  ]
  return lines.join('\n')
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    process.stdout.write(
      'Usage: node scripts/ops/bench-graph-sync.mjs [--rows 100000] [--db <snapshot.db>] [--buffer-pool-mb 512] [--chunk-size 5000] [--json]\n'
    )
    return
  }

  // Isolate env BEFORE any dynamic import() of app modules so src/db.js never touches disk.
  process.env.DB_PATH = ':memory:'
  process.env.DISABLE_SQLITE_VEC = '1'
  process.env.GRAPH_ENABLED = 'true'
  process.env.GRAPH_SEARCH_ENABLED = 'true'
  process.env.GRAPH_BUFFER_POOL_MB = String(opts.bufferPoolMb)
  process.env.GRAPH_SYNC_CHUNK_SIZE = String(opts.chunkSize)
  process.env.DISCOVERY_CACHE_TTL_MS = '0'

  // Redirect app module console.log chatter to stderr when --json is requested so stdout is valid JSON.
  const origConsoleLog = console.log
  if (opts.json) {
    console.log = (...args) => console.error(...args)
  }

  const tempDir = mkdtempSync(join(tmpdir(), '402index-bench-graph-'))
  let benchDb = null
  let closeManagedGraphStore = null

  try {
    const dbMod = await import('../../src/db.js')
    const visMod = await import('../../src/services/visibility.js')
    const schedEventsMod = await import('../../src/services/scheduler-events.js')
    const syncMod = await import('../../src/graph/sync.js')
    const svcQueryMod = await import('../../src/queries/services.js')
    const graphSearchMod = await import('../../src/queries/graph-search.js')

    closeManagedGraphStore = syncMod.closeManagedGraphStore

    let rowCount = opts.rows
    if (opts.dbPath) {
      const copiedDbPath = join(tempDir, 'snapshot-copy.db')
      copyFileSync(opts.dbPath, copiedDbPath)
      benchDb = new Database(copiedDbPath)
      benchDb.pragma('journal_mode = DELETE')
      visMod.ensureQuarantineSchema(benchDb)
      schedEventsMod.ensureSchedulerEvents(benchDb)
      dbMod.ensureRouterOutcomesSchema(benchDb)
      dbMod.ensureGraphTablesSchema(benchDb)
      rowCount = benchDb.prepare('SELECT COUNT(*) AS c FROM services').get().c
    } else {
      const syntheticPath = join(tempDir, 'synthetic.db')
      benchDb = createSyntheticDatabase(syntheticPath, opts.rows, {
        ensureQuarantineSchema: visMod.ensureQuarantineSchema,
        ensureSchedulerEvents: schedEventsMod.ensureSchedulerEvents,
        ensureRouterOutcomesSchema: dbMod.ensureRouterOutcomesSchema,
        ensureGraphTablesSchema: dbMod.ensureGraphTablesSchema,
      })
    }

    const graphPath = join(tempDir, 'graph.lbug')
    const benchEnv = {
      ...process.env,
      GRAPH_ENABLED: 'true',
      GRAPH_SEARCH_ENABLED: 'true',
      GRAPH_DB_PATH: graphPath,
      GRAPH_BUFFER_POOL_MB: String(opts.bufferPoolMb),
      GRAPH_SYNC_CHUNK_SIZE: String(opts.chunkSize),
      DISCOVERY_CACHE_TTL_MS: '0',
    }

    const baselineRssBytes = process.memoryUsage().rss

    // 1. Cold full rebuild
    const cold = await measurePhase(baselineRssBytes, () =>
      syncMod.syncGraphOnce({ database: benchDb, forceFull: true, env: benchEnv })
    )
    const coldDiskBytes = measureGraphFootprintBytes(graphPath)

    // 2. Incremental no-op tick
    const noop = await measurePhase(baselineRssBytes, () =>
      syncMod.syncGraphOnce({ database: benchDb, env: benchEnv })
    )

    // 3. Small-delta tick (mix of updated_at, non-updated_at, endpoint_capabilities, and outcome)
    const sampleIds = benchDb
      .prepare("SELECT id FROM services WHERE (status IN ('active', 'pending') OR status IS NULL) AND (provider_deleted = 0 OR provider_deleted IS NULL) LIMIT 10")
      .pluck()
      .all()
    if (sampleIds.length > 0) {
      benchDb.transaction(() => {
        for (let i = 0; i < Math.min(3, sampleIds.length); i++) {
          benchDb.prepare("UPDATE services SET updated_at = '2026-12-02 12:00:00', price_usd = COALESCE(price_usd, 0.01) + 0.001 WHERE id = ?").run(sampleIds[i])
        }
        for (let i = 3; i < Math.min(6, sampleIds.length); i++) {
          benchDb.prepare("UPDATE services SET health_status = 'degraded', featured = 1 WHERE id = ?").run(sampleIds[i])
        }
        benchDb.prepare(
          "INSERT OR REPLACE INTO endpoint_capabilities (service_id, capability_slug, confidence, source) VALUES (?, 'bench-delta-cap', 1.0, 'explicit')"
        ).run(sampleIds[0])
        const nextOutId = (benchDb.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS n FROM router_outcomes').get().n)
        const nextSeq = (benchDb.prepare('SELECT COALESCE(MAX(resolution_seq), 0) + 1 AS n FROM router_outcomes').get().n)
        benchDb.prepare(
          "INSERT INTO router_outcomes (id, resolution_seq, service_id, rail, delivered, latency_ms, loss_sats, resolved_at) VALUES (?, ?, ?, 'L402', 1, 75, 0, '2026-12-02T12:00:00Z')"
        ).run(nextOutId, nextSeq, sampleIds[0])
      })()
    }
    const delta = await measurePhase(baselineRssBytes, () =>
      syncMod.syncGraphOnce({ database: benchDb, env: benchEnv })
    )

    // 4. 6-hour full reconcile
    const reconcile = await measurePhase(baselineRssBytes, () =>
      syncMod.syncGraphOnce({ database: benchDb, forceFull: true, env: benchEnv })
    )
    const reconcileDiskBytes = measureGraphFootprintBytes(graphPath)

    // 5. SQLite query latency + EXPLAIN QUERY PLAN
    const tQs = performance.now()
    const qsRes = svcQueryMod.queryServices(benchDb, { rawLimit: 50 })
    const qsMs = performance.now() - tQs

    const tExcl = performance.now()
    const exclRes = svcQueryMod.queryServices(benchDb, { exclude_templates: 'true', rawLimit: 50 })
    const exclMs = performance.now() - tExcl

    const tDisc = performance.now()
    const discSqlRes = await graphSearchMod.discoverServicesV2({
      graphStore: null,
      db: benchDb,
      capability: 'finance-pricing',
      limit: 20,
      env: { GRAPH_SEARCH_ENABLED: 'false' },
    })
    const discSqlMs = performance.now() - tDisc

    const joinedQ = svcQueryMod.buildServiceQuery({
      exclude_templates: 'true',
      _hasGraphScores: true,
      _useGraphDemotion: true,
      _useGraphJoin: true,
    })
    const queryServicesPlan = benchDb
      .prepare(`EXPLAIN QUERY PLAN SELECT services.id FROM services ${joinedQ.join} ${joinedQ.where} ${joinedQ.orderBy} LIMIT 50`)
      .all(joinedQ.params)
      .map((r) => r.detail)

    const unusedIdx = benchDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_graph_scores_cluster_auth'")
      .get()

    // 6. 16-way concurrent graph reads across discoverServicesV2, getCapabilityRoutes, getServiceFallbacks
    const { store: liveStore } = syncMod.getReadableGraphStore(benchEnv)
    const fallbackTargetId = sampleIds[0] || 'bench-svc-000000'
    const readTasks = Array.from({ length: 16 }, (_, idx) => async () => {
      const start = performance.now()
      let res
      if (idx % 3 === 0) {
        res = await graphSearchMod.discoverServicesV2({
          graphStore: liveStore,
          db: benchDb,
          capability: idx % 2 === 0 ? 'finance-pricing' : 'ai-chat',
          limit: 20,
          env: benchEnv,
        })
      } else if (idx % 3 === 1) {
        res = await graphSearchMod.getCapabilityRoutes({
          graphStore: liveStore,
          db: benchDb,
          slug: 'finance-pricing',
          limit: 10,
          env: benchEnv,
        })
      } else {
        res = await graphSearchMod.getServiceFallbacks({
          graphStore: liveStore,
          db: benchDb,
          serviceId: fallbackTargetId,
          limit: 10,
          env: benchEnv,
        })
      }
      const latencyMs = performance.now() - start
      if (!res || res.source !== 'graph' || res.degraded_reason) {
        throw new Error(`Expected graph response, got source=${res?.source} degraded=${res?.degraded_reason}`)
      }
      return latencyMs
    })

    const tConc = performance.now()
    const settledReads = await Promise.allSettled(readTasks.map((fn) => fn()))
    const concDurationMs = performance.now() - tConc
    const latencies = []
    let concErrors = 0
    for (const s of settledReads) {
      if (s.status === 'fulfilled') latencies.push(s.value)
      else concErrors++
    }
    latencies.sort((a, b) => a - b)
    const p95Latency = latencies.length > 0 ? latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))] : 0
    const maxLatency = latencies.length > 0 ? latencies[latencies.length - 1] : 0

    const maxPeakRssDeltaMb = Math.max(
      cold.peak_rss_delta_mb,
      noop.peak_rss_delta_mb,
      delta.peak_rss_delta_mb,
      reconcile.peak_rss_delta_mb
    )
    const maxEldMs = Math.max(
      cold.max_event_loop_delay_ms,
      noop.max_event_loop_delay_ms,
      delta.max_event_loop_delay_ms,
      reconcile.max_event_loop_delay_ms
    )
    const maxDiskMb = round2(Math.max(coldDiskBytes, reconcileDiskBytes) / BYTES_PER_MIB)

    const gates = {
      peak_rss_delta_le_1gb: maxPeakRssDeltaMb <= 1024,
      max_event_loop_delay_lt_200ms: maxEldMs < 200,
      disk_footprint_lt_400mb: maxDiskMb < 400,
      noop_short_circuited: noop.result?.noop === true,
      concurrent_reads_zero_errors: concErrors === 0 && latencies.length === 16,
    }
    gates.all_passed = Object.values(gates).every(Boolean)

    const report = {
      mode: opts.dbPath ? 'snapshot' : 'synthetic',
      rows: rowCount,
      buffer_pool_mb: opts.bufferPoolMb,
      chunk_size: opts.chunkSize,
      baseline_rss_mb: round2(baselineRssBytes / BYTES_PER_MIB),
      cold_rebuild: {
        ...cold.result,
        duration_ms: cold.duration_ms,
        peak_rss_mb: cold.peak_rss_mb,
        peak_rss_delta_mb: cold.peak_rss_delta_mb,
        max_event_loop_delay_ms: cold.max_event_loop_delay_ms,
        p99_event_loop_delay_ms: cold.p99_event_loop_delay_ms,
        disk_footprint_bytes: coldDiskBytes,
        disk_footprint_mb: round2(coldDiskBytes / BYTES_PER_MIB),
      },
      noop_tick: {
        ...noop.result,
        duration_ms: noop.duration_ms,
        peak_rss_mb: noop.peak_rss_mb,
        peak_rss_delta_mb: noop.peak_rss_delta_mb,
        max_event_loop_delay_ms: noop.max_event_loop_delay_ms,
        p99_event_loop_delay_ms: noop.p99_event_loop_delay_ms,
      },
      delta_tick: {
        ...delta.result,
        duration_ms: delta.duration_ms,
        peak_rss_mb: delta.peak_rss_mb,
        peak_rss_delta_mb: delta.peak_rss_delta_mb,
        max_event_loop_delay_ms: delta.max_event_loop_delay_ms,
        p99_event_loop_delay_ms: delta.p99_event_loop_delay_ms,
      },
      full_reconcile: {
        ...reconcile.result,
        duration_ms: reconcile.duration_ms,
        peak_rss_mb: reconcile.peak_rss_mb,
        peak_rss_delta_mb: reconcile.peak_rss_delta_mb,
        max_event_loop_delay_ms: reconcile.max_event_loop_delay_ms,
        p99_event_loop_delay_ms: reconcile.p99_event_loop_delay_ms,
        disk_footprint_bytes: reconcileDiskBytes,
        disk_footprint_mb: round2(reconcileDiskBytes / BYTES_PER_MIB),
      },
      sqlite_queries: {
        query_services_ms: round2(qsMs),
        query_services_total: qsRes.total,
        exclude_templates_ms: round2(exclMs),
        exclude_templates_total: exclRes.total,
        discover_sqlite_ms: round2(discSqlMs),
        discover_sqlite_count: discSqlRes.candidates.length,
        explain_query_plan: queryServicesPlan,
        unused_index_present: Boolean(unusedIdx),
      },
      concurrent_reads: {
        total: 16,
        succeeded: latencies.length,
        errors: concErrors,
        duration_ms: round2(concDurationMs),
        p95_latency_ms: round2(p95Latency),
        max_latency_ms: round2(maxLatency),
      },
      gates,
    }

    if (opts.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    } else {
      origConsoleLog(formatTable(report))
    }
  } finally {
    console.log = origConsoleLog
    if (closeManagedGraphStore) {
      await closeManagedGraphStore().catch(() => {})
    }
    if (benchDb) {
      try { benchDb.close() } catch {}
    }
    rmSync(tempDir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  process.stderr.write(`[bench-graph-sync] ERROR: ${err?.message || err}\n`)
  process.exit(1)
})
