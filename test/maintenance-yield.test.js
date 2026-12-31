import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { createTestDb } from './helpers/test-db.js'
import { captureSnapshot, captureSnapshotAsync } from '../src/services/daily-snapshot.js'
import { classifyServices, classifyServicesAsync } from '../src/services/classify.js'
import {
  scheduleDerivedRefresh,
  resetDerivedRefresh,
  refreshDerivedStateAsync,
  shutdown,
  resetShutdownState,
  stopScheduler,
  isJobRunning,
} from '../src/scheduler.js'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await delay(5)
  }
}

function seedDailySnapshotDb(database) {
  const ins = database.prepare(`
    INSERT INTO services
      (id, name, url, protocol, source, status, provider_deleted, hostname, health_status,
       x402_payment_valid, is_template, is_demo, reliability_score, latency_p50_ms, category)
    VALUES
      (@id, @name, @url, @protocol, @source, @status, @provider_deleted, @hostname, @health_status,
       @x402_payment_valid, @is_template, @is_demo, @reliability_score, @latency_p50_ms, @category)
  `)

  const rows = [
    { id: 'd1', name: 'N1', url: 'https://prov-a.test/1', protocol: 'x402', source: 'bazaar', status: 'active', provider_deleted: 0, hostname: 'prov-a.test', health_status: 'healthy', x402_payment_valid: 1, is_template: 0, is_demo: 0, reliability_score: 98, latency_p50_ms: 120, category: 'data' },
    { id: 'd2', name: 'N2', url: 'https://prov-a.test/2', protocol: 'x402', source: 'bazaar', status: 'active', provider_deleted: 0, hostname: 'prov-a.test', health_status: 'healthy', x402_payment_valid: 1, is_template: 0, is_demo: 0, reliability_score: 94, latency_p50_ms: 200, category: 'data' },
    { id: 'd3', name: 'L1', url: 'https://prov-b.test/1', protocol: 'L402', source: 'satring', status: 'active', provider_deleted: 0, hostname: 'prov-b.test', health_status: 'healthy', x402_payment_valid: null, is_template: 0, is_demo: 0, reliability_score: 90, latency_p50_ms: 350, category: 'ai/llm' },
    { id: 'd4', name: 'L2', url: 'https://prov-b.test/2', protocol: 'L402', source: 'satring', status: 'active', provider_deleted: 0, hostname: 'prov-b.test', health_status: 'degraded', x402_payment_valid: null, is_template: 0, is_demo: 0, reliability_score: 80, latency_p50_ms: 600, category: 'ai/llm' },
    { id: 'd5', name: 'M1', url: 'https://prov-c.test/1', protocol: 'MPP', source: 'mpp', status: 'active', provider_deleted: 0, hostname: 'prov-c.test', health_status: 'healthy', x402_payment_valid: null, is_template: 0, is_demo: 0, reliability_score: 92, latency_p50_ms: 180, category: 'search' },
    // Nullable is_template / is_demo: counted in providerSets (!is_template && !is_demo), excluded from SQL is_template = 0 AND is_demo = 0 aggregates
    { id: 'd-null', name: 'NullFlags', url: 'https://nullable.test/1', protocol: 'L402', source: 'satring', status: 'active', provider_deleted: 0, hostname: 'nullable.test', health_status: 'healthy', x402_payment_valid: null, is_template: null, is_demo: null, reliability_score: 10, latency_p50_ms: 9999, category: 'nullable-cat' },
    // Template & demo rows
    { id: 'd-tmpl', name: 'Tmpl', url: 'https://tmpl.test/1', protocol: 'x402', source: 'bazaar', status: 'active', provider_deleted: 0, hostname: 'tmpl.test', health_status: 'healthy', x402_payment_valid: 1, is_template: 1, is_demo: 0, reliability_score: 50, latency_p50_ms: 50, category: 'data' },
    { id: 'd-demo', name: 'Demo', url: 'https://demo.test/1', protocol: 'x402', source: 'bazaar', status: 'active', provider_deleted: 0, hostname: 'demo.test', health_status: 'down', x402_payment_valid: 0, is_template: 0, is_demo: 1, reliability_score: 20, latency_p50_ms: 50, category: 'data' },
    // Excluded rows: pending, deleted, quarantined
    { id: 'd-pend', name: 'Pend', url: 'https://pend.test/1', protocol: 'L402', source: 'satring', status: 'pending', provider_deleted: 0, hostname: 'pend.test', health_status: 'healthy', x402_payment_valid: null, is_template: 0, is_demo: 0, reliability_score: 100, latency_p50_ms: 10, category: 'data' },
    { id: 'd-del', name: 'Del', url: 'https://del.test/1', protocol: 'L402', source: 'satring', status: 'active', provider_deleted: 1, hostname: 'del.test', health_status: 'healthy', x402_payment_valid: null, is_template: 0, is_demo: 0, reliability_score: 100, latency_p50_ms: 10, category: 'data' },
    { id: 'd-quar', name: 'Quar', url: 'https://quar.test/1', protocol: 'L402', source: 'satring', status: 'active', provider_deleted: 0, hostname: 'quar.test', health_status: 'healthy', x402_payment_valid: null, is_template: 0, is_demo: 0, reliability_score: 100, latency_p50_ms: 10, category: 'data' },
  ]

  database.prepare(`INSERT INTO quarantined_hosts (hostname, state) VALUES ('quar.test', 'quarantined')`).run()
  for (const r of rows) ins.run(r)
}

describe('captureSnapshotAsync yielded parity & abort (#557)', () => {
  it('matches sync captureSnapshot identically (including nullable is_template/is_demo semantics)', async () => {
    const dbSync = createTestDb()
    const dbAsync = createTestDb()
    try {
      seedDailySnapshotDb(dbSync)
      seedDailySnapshotDb(dbAsync)

      const syncRes = captureSnapshot(dbSync)
      const asyncRes = await captureSnapshotAsync(dbAsync, { chunkRows: 2 })
      assert.deepEqual(asyncRes, syncRes)

      const syncRow = dbSync.prepare('SELECT * FROM daily_snapshots WHERE snapshot_date = ?').get(syncRes.snapshot_date)
      const asyncRow = dbAsync.prepare('SELECT * FROM daily_snapshots WHERE snapshot_date = ?').get(asyncRes.snapshot_date)

      // Ignore created_at timestamp differences
      delete syncRow.created_at
      delete asyncRow.created_at
      assert.deepEqual(asyncRow, syncRow)

      // Verify nullable row was counted in total_providers/verified_providers but excluded from categories_json
      assert.equal(JSON.parse(asyncRow.categories_json)['nullable-cat'], undefined)
      assert.equal(asyncRow.verified_providers, 4, 'prov-a, prov-b, prov-c, and nullable.test all count as verified providers')
    } finally {
      dbSync.close()
      dbAsync.close()
    }
  })

  it('aborts cleanly before upsert when shouldAbort trips or DB closes', async () => {
    const db1 = createTestDb()
    const db2 = createTestDb()
    try {
      seedDailySnapshotDb(db1)
      seedDailySnapshotDb(db2)

      let checks = 0
      const aborted = await captureSnapshotAsync(db1, {
        chunkRows: 2,
        shouldAbort: () => (++checks >= 2),
      })
      assert.equal(aborted.aborted, true)
      assert.equal(db1.prepare('SELECT COUNT(*) AS c FROM daily_snapshots').get().c, 0, 'aborted snapshot must not upsert')

      // Closed DB exits cleanly without throwing SqliteError
      db2.close()
      const closed = await captureSnapshotAsync(db2, { chunkRows: 2 })
      assert.equal(closed.aborted, true)
    } finally {
      if (db1.open) db1.close()
    }
  })
})

describe('classifyServicesAsync yielded parity, chunked global clusters, no-op writes, and abort (#557)', () => {
  function createFullSchemaDb() {
    const database = new Database(':memory:')
    database.exec(`
      CREATE TABLE services (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL DEFAULT 'svc',
        url TEXT NOT NULL,
        protocol TEXT NOT NULL DEFAULT 'x402',
        source TEXT NOT NULL DEFAULT 'bazaar',
        status TEXT DEFAULT 'active',
        provider_deleted INTEGER DEFAULT 0,
        domain_verified INTEGER DEFAULT 0,
        featured INTEGER DEFAULT 0,
        supply_tier TEXT DEFAULT 'tier2_unverified',
        is_template INTEGER DEFAULT 0,
        is_demo INTEGER DEFAULT 0,
        janitor_flagged_template INTEGER DEFAULT 0
      )
    `)
    return database
  }

  function seedClassifyFixture(database) {
    const ins = database.prepare(`
      INSERT INTO services (id, url, source, status, provider_deleted, domain_verified, featured, supply_tier, is_template, is_demo, janitor_flagged_template)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    // 5 unverified hosts sharing /v1/template-cluster spread across chunks (chunkRows = 2)
    for (let i = 0; i < 5; i++) {
      ins.run(`t-${i}`, `https://host${i}.cluster.io/v1/template-cluster`, 'bazaar', 'active', 0, 0, 0, 'tier2_unverified', 0, 0, 0)
    }
    // Exempt hosts on same pathname
    ins.run('exempt-verified', 'https://verified.cluster.io/v1/template-cluster', 'bazaar', 'active', 0, 1, 0, 'tier2_unverified', 1, 0, 1)
    ins.run('exempt-curated', 'https://demo.curated.io/v1/template-cluster', 'bazaar', 'active', 0, 0, 0, 'tier1_curated', 1, 1, 1)
    // Non-exempt janitor flagged template on unique path
    ins.run('janitor-1', 'https://solo.io/unique-path', 'bazaar', 'active', 0, 0, 0, 'tier2_unverified', 0, 0, 1)
    // Demo host
    ins.run('demo-1', 'https://demo.app.io/api', 'bazaar', 'active', 0, 0, 0, 'tier2_unverified', 0, 0, 0)
    // Inactive row with existing flags must not be touched
    ins.run('inactive-1', 'https://inactive.io/v1/template-cluster', 'bazaar', 'retired', 0, 0, 0, 'tier2_unverified', 1, 1, 0)
  }

  it('matches sync classifyServices across multiple rowid chunks, respects exemptions, and performs zero writes on second run', async () => {
    const dbSync = createFullSchemaDb()
    const dbAsync = createFullSchemaDb()
    try {
      seedClassifyFixture(dbSync)
      seedClassifyFixture(dbAsync)

      const syncRes = classifyServices(dbSync)
      const asyncRes = await classifyServicesAsync(dbAsync, { chunkRows: 2 })
      assert.deepEqual(asyncRes, syncRes)

      const syncRows = dbSync.prepare('SELECT id, is_template, is_demo FROM services ORDER BY id').all()
      const asyncRows = dbAsync.prepare('SELECT id, is_template, is_demo FROM services ORDER BY id').all()
      assert.deepEqual(asyncRows, syncRows)

      // Second run must perform zero write transactions / total_changes
      const changesBefore = dbAsync.prepare('SELECT total_changes() AS c').get().c
      const noop = await classifyServicesAsync(dbAsync, { chunkRows: 2 })
      const changesAfter = dbAsync.prepare('SELECT total_changes() AS c').get().c
      assert.equal(noop.changed, 0)
      assert.equal(changesAfter, changesBefore, 'no-op classifyServicesAsync must perform zero DB writes')
    } finally {
      dbSync.close()
      dbAsync.close()
    }
  })

  it('supports minimal schema without status/provider_deleted columns', async () => {
    const minDb = new Database(':memory:')
    try {
      minDb.exec(`
        CREATE TABLE services (
          id TEXT PRIMARY KEY,
          url TEXT NOT NULL,
          is_template INTEGER DEFAULT 0,
          is_demo INTEGER DEFAULT 0
        )
      `)
      const ins = minDb.prepare('INSERT INTO services (id, url) VALUES (?, ?)')
      for (let i = 0; i < 5; i++) ins.run(`m-${i}`, `https://h${i}.min.io/shared/path`)
      ins.run('m-demo', 'https://demo.min.io/other')

      const res = await classifyServicesAsync(minDb, { chunkRows: 2 })
      assert.equal(res.templates, 5)
      assert.equal(res.demos, 1)
      assert.equal(res.changed, 6)
    } finally {
      minDb.close()
    }
  })

  it('aborts cleanly on shouldAbort() or closed DB without throwing', async () => {
    const database = createFullSchemaDb()
    try {
      seedClassifyFixture(database)
      let checks = 0
      const aborted = await classifyServicesAsync(database, {
        chunkRows: 2,
        shouldAbort: () => (++checks >= 2),
      })
      assert.equal(aborted.aborted, true)

      database.close()
      const closed = await classifyServicesAsync(database, { chunkRows: 2 })
      assert.equal(closed.aborted, true)
    } finally {
      if (database.open) database.close()
    }
  })
})

describe('refreshDerivedStateAsync and shutdown() drain for derived-refresh (#557)', () => {
  afterEach(() => {
    resetDerivedRefresh()
    stopScheduler()
    resetShutdownState()
  })

  it('refreshDerivedStateAsync returns false on error or abort without rejecting', async () => {
    const errRes = await refreshDerivedStateAsync({
      featured: () => {},
      classify: async () => { throw new Error('boom') },
    })
    assert.equal(errRes, false)

    const abortRes = await refreshDerivedStateAsync({
      featured: () => {},
      classify: async () => ({ templates: 0, demos: 0, changed: 0, aborted: true }),
    })
    assert.equal(abortRes, false)

    const okRes = await refreshDerivedStateAsync({
      featured: () => {},
      classify: async () => ({ templates: 1, demos: 0, changed: 1 }),
    })
    assert.equal(okRes, true)
  })

  it('shutdown() signals shouldAbort and waits for active derived-refresh job before closing DB', async () => {
    const events = []
    let capturedShouldAbort = null
    let started = false

    scheduleDerivedRefresh({
      delayMs: 0,
      minIntervalMs: 0,
      refresh: async ({ shouldAbort } = {}) => {
        capturedShouldAbort = shouldAbort
        started = true
        events.push('derived-start')
        while (!shouldAbort?.()) {
          await delay(5)
        }
        await delay(20)
        events.push('derived-unwound')
        return false
      },
    })

    await waitFor(() => started && isJobRunning('derived-refresh'))
    assert.equal(capturedShouldAbort(), false)

    const exitCodes = []
    await shutdown(
      { close(cb) { events.push('server-closed'); cb() } },
      'SIGTERM',
      {
        exit: (code) => { events.push(`exit-${code}`); exitCodes.push(code) },
        timeoutMs: 2000,
        pollIntervalMs: 10,
        closeGraphStore: async () => { events.push('graph-closed') },
        closeDatabase: () => { events.push('db-closed') },
      },
    )

    assert.deepEqual(exitCodes, [0])
    assert.equal(capturedShouldAbort(), true, 'shutdown() must flip shouldAbort() via derivedRefreshGeneration')
    assert.ok(events.includes('derived-unwound'))
    assert.ok(
      events.indexOf('derived-unwound') < events.indexOf('db-closed'),
      `shutdown must wait for derived-refresh to unwind before closing DB: ${JSON.stringify(events)}`
    )
  })
})
