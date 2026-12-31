import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import appDb, {
  runDeferredBootTasks,
  syncVerifiedDomainFlags,
  drainFreelistAsync,
  pruneAll,
  pruneAllAsync,
  logDiskDiagnostics,
} from '../src/db.js'

const REPO_ROOT = new URL('..', import.meta.url).pathname

describe('deferred DB boot tasks, indexes, and chunked async maintenance (#554)', () => {
  it('importing src/db.js creates idx_services_featured pre-listen without running syncVerifiedDomainFlags, incremental_vacuum, or COUNT(*)', async () => {
    const dir = mkdtempSync(join(tmpdir(), '402index-boot-test-'))
    const tempDbPath = join(dir, 'boot.db')

    try {
      // 1. Initialize schema in a subprocess so tempDbPath has the real production schema
      execFileSync(process.execPath, ['-e', "import('./src/db.js').then(m => m.default.close())"], {
        cwd: REPO_ROOT,
        env: { ...process.env, DB_PATH: tempDbPath, DISABLE_SQLITE_VEC: '1' },
        encoding: 'utf8',
      })

      // 2. Seed a verified domain_claim + unflagged active service + healthy/down auto-retired services
      const seedDb = new Database(tempDbPath)
      // Verify pre-listen partial index idx_services_featured already exists right after import
      const preListenFeatIdx = seedDb.prepare(
        "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_services_featured'"
      ).get()
      assert.ok(preListenFeatIdx, 'idx_services_featured must exist immediately after src/db.js import')
      assert.match(preListenFeatIdx.sql, /WHERE\s+featured\s*=\s*1/i)

      // Verify pre-listen partial index idx_services_curated_source_id already exists right after import
      const preListenCuratedIdx = seedDb.prepare(
        "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_services_curated_source_id'"
      ).get()
      assert.ok(preListenCuratedIdx, 'idx_services_curated_source_id must exist immediately after src/db.js import')
      assert.match(preListenCuratedIdx.sql, /WHERE\s+source_id\s+GLOB\s+'curated\/\*'/i)

      seedDb.prepare(`
        INSERT INTO domain_claims (id, domain, verification_token, token_hashed, status, expires_at, verified_at)
        VALUES ('dc-boot-1', 'boot-defer.example.test', 'deadbeef', 1, 'verified', datetime('now', '+72 hours'), datetime('now'))
      `).run()
      seedDb.prepare(`
        INSERT INTO services (id, name, url, protocol, source, status, health_status, domain_verified, hostname, retired_batch)
        VALUES
          ('boot-active', 'Active', 'https://boot-defer.example.test/a', 'x402', 'bazaar', 'active', 'healthy', 0, 'boot-defer.example.test', NULL),
          ('boot-ret-healthy', 'Ret Healthy', 'https://boot-defer.example.test/b', 'x402', 'bazaar', 'retired', 'healthy', 1, 'boot-defer.example.test', 'auto-pass-9'),
          ('boot-ret-down', 'Ret Down', 'https://boot-defer.example.test/c', 'x402', 'bazaar', 'retired', 'down', 1, 'boot-defer.example.test', 'auto-pass-9')
      `).run()
      seedDb.close()

      // 3. Re-import src/db.js in a fresh subprocess and verify deferred work did NOT run at import
      const stdout = execFileSync(
        process.execPath,
        [
          '-e',
          `import('./src/db.js').then(({ default: db }) => {
            const rows = db.prepare("SELECT id, status, domain_verified FROM services WHERE hostname = 'boot-defer.example.test' ORDER BY id").all()
            console.log('RESULT_JSON:' + JSON.stringify(rows))
            db.close()
          })`,
        ],
        {
          cwd: REPO_ROOT,
          env: { ...process.env, DB_PATH: tempDbPath, DISABLE_SQLITE_VEC: '1' },
          encoding: 'utf8',
        },
      )

      const marker = stdout.split('\n').find(l => l.startsWith('RESULT_JSON:'))
      assert.ok(marker, `expected RESULT_JSON line in stdout:\n${stdout}`)
      const rows = Object.fromEntries(JSON.parse(marker.slice('RESULT_JSON:'.length)).map(r => [r.id, r]))

      assert.equal(rows['boot-active'].domain_verified, 0, 'import must NOT run syncVerifiedDomainFlags synchronously')
      assert.equal(rows['boot-ret-healthy'].status, 'retired', 'import must NOT restore retired rows synchronously')
      assert.ok(!stdout.includes('[db] Rows:'), 'import must NOT run full-table SELECT COUNT(*) diagnostics')
      assert.ok(!stdout.includes('[db] Disk usage:'), 'import must NOT run disk diagnostics before listen')

      // 4. Now run runDeferredBootTasks(tempDb) and verify everything completes post-listen
      const tempDb = new Database(tempDbPath)
      try {
        await runDeferredBootTasks(tempDb)
        const afterActive = tempDb.prepare("SELECT domain_verified FROM services WHERE id = 'boot-active'").get()
        const afterRetHealthy = tempDb.prepare("SELECT status, retired_batch, domain_verified FROM services WHERE id = 'boot-ret-healthy'").get()
        const afterRetDown = tempDb.prepare("SELECT status FROM services WHERE id = 'boot-ret-down'").get()

        assert.equal(afterActive.domain_verified, 1, 'runDeferredBootTasks must flip domain_verified to 1')
        assert.equal(afterRetHealthy.status, 'active', 'runDeferredBootTasks must restore healthy auto-retired row')
        assert.equal(afterRetHealthy.retired_batch, null)
        assert.equal(afterRetHealthy.domain_verified, 1)
        assert.equal(afterRetDown.status, 'retired', 'down auto-retired row must remain retired')

        // EXPLAIN QUERY PLAN for loadFeatured's unfeature UPDATE must use idx_services_featured
        const featPlan = tempDb.prepare(
          'EXPLAIN QUERY PLAN UPDATE services SET featured = 0 WHERE featured = 1 AND url NOT IN (?, ?)'
        ).all('https://example.com/1', 'https://example.com/2')
        const featPlanText = featPlan.map(r => r.detail || '').join(' | ')
        assert.ok(
          featPlanText.includes('idx_services_featured'),
          `expected EXPLAIN QUERY PLAN to use idx_services_featured, got: ${featPlanText}`,
        )

        // EXPLAIN QUERY PLAN for listCuratedTaggedServices must use idx_services_curated_source_id
        const curatedPlan = tempDb.prepare(
          "EXPLAIN QUERY PLAN SELECT id, url, protocol, source, status FROM services WHERE source_id GLOB 'curated/*'"
        ).all()
        const curatedPlanText = curatedPlan.map(r => r.detail || '').join(' | ')
        assert.ok(
          curatedPlanText.includes('SEARCH services USING INDEX idx_services_curated_source_id'),
          `expected EXPLAIN QUERY PLAN to use idx_services_curated_source_id, got: ${curatedPlanText}`,
        )

        // EXPLAIN QUERY PLAN for BOTH syncVerifiedDomainFlags UPDATEs must use idx_services_hostname (zero full scan)
        const flagPlan = tempDb.prepare(`
          EXPLAIN QUERY PLAN
          UPDATE services
          SET domain_verified = 1, updated_at = datetime('now')
          WHERE (domain_verified = 0 OR domain_verified IS NULL)
            AND (status = 'active' OR status IS NULL)
            AND (provider_deleted = 0 OR provider_deleted IS NULL)
            AND hostname IN (SELECT domain FROM domain_claims WHERE status = 'verified')
        `).all().map(r => r.detail || '').join(' | ')
        assert.ok(
          flagPlan.includes('idx_services_hostname'),
          `syncVerifiedDomainFlags Query 1 must use idx_services_hostname, got: ${flagPlan}`,
        )

        const restorePlan = tempDb.prepare(`
          EXPLAIN QUERY PLAN
          UPDATE services
          SET status = 'active', domain_verified = 1, retired_batch = NULL,
              retired_at = NULL, upstream_missing_since = NULL, updated_at = datetime('now')
          WHERE status = 'retired'
            AND retired_batch LIKE 'auto-pass-%'
            AND +health_status = 'healthy'
            AND (provider_deleted = 0 OR provider_deleted IS NULL)
            AND hostname IN (SELECT domain FROM domain_claims WHERE status = 'verified')
        `).all().map(r => r.detail || '').join(' | ')
        assert.ok(
          restorePlan.includes('idx_services_hostname'),
          `syncVerifiedDomainFlags Query 2 must use idx_services_hostname, got: ${restorePlan}`,
        )

        // Disk diagnostics works cleanly on both file DB and :memory: DB without warnings
        const warnings = []
        const origWarn = console.warn
        console.warn = (...a) => warnings.push(a.join(' '))
        try {
          const fileDiag = logDiskDiagnostics(tempDb)
          assert.ok(fileDiag && fileDiag.dbSize > 0 && fileDiag.pageCount > 0)
          const memDb = new Database(':memory:')
          const memDiag = logDiskDiagnostics(memDb)
          assert.ok(memDiag && memDiag.dbSize === 0 && typeof memDiag.freelistCount === 'number')
          memDb.close()
        } finally {
          console.warn = origWarn
        }
        assert.equal(warnings.length, 0, `logDiskDiagnostics should not warn on file or :memory: DBs: ${warnings.join('; ')}`)
      } finally {
        tempDb.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('contains zero unbounded pragma(incremental_vacuum) calls in src/db.js', () => {
    const src = readFileSync(new URL('../src/db.js', import.meta.url), 'utf8')
    assert.ok(
      !/\.pragma\(\s*['"]incremental_vacuum['"]\s*\)/.test(src),
      'src/db.js must not call unbounded pragma("incremental_vacuum")',
    )
  })

  it('syncVerifiedDomainFlags and unified pruneAll/pruneAllAsync preserve recent rows, yield between chunks, abort on shouldAbort, and handle mid-yield db.close()', async () => {
    const mem = new Database(':memory:')
    mem.exec(`
      CREATE TABLE services (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        protocol TEXT NOT NULL,
        source TEXT NOT NULL,
        status TEXT DEFAULT 'active',
        health_status TEXT DEFAULT 'unknown',
        domain_verified INTEGER DEFAULT 0,
        hostname TEXT,
        provider_deleted INTEGER DEFAULT 0,
        deleted_at TEXT,
        retired_batch TEXT,
        retired_at TEXT,
        upstream_missing_since TEXT,
        updated_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX idx_services_hostname ON services(hostname);
      CREATE TABLE domain_claims (
        id TEXT PRIMARY KEY,
        domain TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL
      );
      CREATE TABLE health_checks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        service_id TEXT NOT NULL REFERENCES services(id),
        checked_at TEXT NOT NULL,
        status TEXT NOT NULL
      );
      CREATE INDEX idx_health_checks_checked_at ON health_checks(checked_at);
      CREATE TABLE service_embeddings (
        service_id TEXT PRIMARY KEY REFERENCES services(id)
      );
      CREATE TABLE registration_attempts (
        id TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        protocol TEXT NOT NULL,
        attempted_at TEXT NOT NULL,
        failure_reason TEXT NOT NULL
      );
      CREATE INDEX idx_reg_attempts_date ON registration_attempts(attempted_at);
      CREATE TABLE query_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        query_text TEXT,
        filters TEXT,
        result_count INTEGER,
        response_time_ms INTEGER,
        user_agent TEXT
      );
      CREATE TABLE query_log_daily (
        day TEXT NOT NULL,
        term TEXT NOT NULL,
        filters TEXT NOT NULL,
        user_agent TEXT NOT NULL,
        count INTEGER NOT NULL,
        zero_result_count INTEGER NOT NULL,
        first_seen TEXT NOT NULL,
        last_seen TEXT NOT NULL,
        PRIMARY KEY (day, term, filters, user_agent)
      );
      CREATE TABLE scheduler_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL DEFAULT (datetime('now')),
        job TEXT NOT NULL,
        event TEXT NOT NULL,
        reason TEXT,
        detail TEXT
      );
    `)

    mem.prepare("INSERT INTO domain_claims (id, domain, status) VALUES ('dc1', 'v.example.test', 'verified')").run()
    for (let i = 1; i <= 5; i++) {
      mem.prepare(`
        INSERT INTO services (id, name, url, protocol, source, status, health_status, domain_verified, hostname, retired_batch)
        VALUES (?, ?, ?, 'x402', 'bazaar', ?, 'healthy', ?, 'v.example.test', ?)
      `).run(
        `svc-${i}`, `Svc ${i}`, `https://v.example.test/${i}`,
        i <= 2 ? 'active' : 'retired',
        i <= 2 ? 0 : 1,
        i <= 2 ? null : 'auto-pass-3',
      )
    }
    // Soft-deleted services: one old (45 days), one recent (5 days)
    mem.prepare(`
      INSERT INTO services (id, name, url, protocol, source, provider_deleted, deleted_at)
      VALUES
        ('del-old', 'Old', 'https://del.example.test/old', 'L402', 'satring', 1, datetime('now', '-45 days')),
        ('del-recent', 'Recent', 'https://del.example.test/new', 'L402', 'satring', 1, datetime('now', '-5 days'))
    `).run()

    // Old and recent health_checks
    for (let i = 1; i <= 5; i++) {
      mem.prepare("INSERT INTO health_checks (service_id, checked_at, status) VALUES ('svc-1', datetime('now', '-10 days'), 'healthy')").run()
    }
    mem.prepare("INSERT INTO health_checks (service_id, checked_at, status) VALUES ('svc-1', datetime('now', '-1 hours'), 'healthy')").run()

    // Old and recent registration_attempts
    for (let i = 1; i <= 5; i++) {
      mem.prepare("INSERT INTO registration_attempts (id, url, protocol, attempted_at, failure_reason) VALUES (?, 'https://x.test', 'L402', datetime('now', '-15 days'), 'timeout')").run(`ra-old-${i}`)
    }
    mem.prepare("INSERT INTO registration_attempts (id, url, protocol, attempted_at, failure_reason) VALUES ('ra-new', 'https://x.test', 'L402', datetime('now', '-1 days'), 'timeout')").run()

    // Old query_log row (must survive when boot: true)
    mem.prepare("INSERT INTO query_log (timestamp, query_text) VALUES (datetime('now', '-60 days'), 'bitcoin')").run()

    const syncRes = syncVerifiedDomainFlags(mem)
    assert.equal(syncRes.flagged, 2)
    assert.equal(syncRes.restored, 3)

    // Cooperative shouldAbort: abort after 1 delete chunk, leaving remaining old rows untouched
    let aborted = false
    const partialSummary = await pruneAllAsync(mem, {
      boot: true,
      deleteChunkSize: 2,
      shouldAbort: () => aborted,
      pause: async () => { aborted = true },
    })
    assert.equal(partialSummary.healthChecksDeleted, 2, 'shouldAbort must stop pruneAllAsync after chunk 1')
    assert.equal(partialSummary.softDeletedPurged, 0, 'aborted pruneAllAsync must not advance to later phases')
    assert.equal(mem.prepare('SELECT COUNT(*) AS c FROM health_checks').get().c, 4, '3 old + 1 recent health_checks should remain after abort')

    // Unified pruneAll() delegates to yielding pruneAllAsync() and finishes the remaining old rows
    let pruneYields = 0
    await pruneAll({
      database: mem,
      boot: true,
      deleteChunkSize: 2,
      pause: async () => { pruneYields++ },
    })
    assert.ok(pruneYields >= 4, `expected chunked yields during pruneAll(), got ${pruneYields}`)
    assert.equal(mem.prepare('SELECT COUNT(*) AS c FROM health_checks').get().c, 1, 'only recent health_check should remain')
    assert.equal(mem.prepare('SELECT COUNT(*) AS c FROM registration_attempts').get().c, 1, 'only recent registration_attempt should remain')
    assert.equal(mem.prepare("SELECT COUNT(*) AS c FROM services WHERE id = 'del-old'").get().c, 0, 'old soft-deleted row should be purged')
    assert.equal(mem.prepare("SELECT COUNT(*) AS c FROM services WHERE id = 'del-recent'").get().c, 1, 'recent soft-deleted row should remain')
    assert.equal(mem.prepare('SELECT COUNT(*) AS c FROM query_log').get().c, 1, 'boot: true must preserve query_log')

    // Cooperative shouldAbort on runDeferredBootTasks: aborts before sync/vacuum when flipped during pause
    mem.prepare("UPDATE services SET domain_verified = 0 WHERE id = 'svc-1'").run()
    let bootAborted = false
    const abortedBoot = await runDeferredBootTasks(mem, {
      shouldAbort: () => bootAborted,
      pause: async () => { bootAborted = true },
    })
    assert.deepEqual(abortedBoot.verifiedSync, { flagged: 0, restored: 0 }, 'shouldAbort must skip remaining deferred boot phases')
    assert.equal(mem.prepare("SELECT domain_verified FROM services WHERE id = 'svc-1'").get().domain_verified, 0)

    // Mid-yield close safety: close DB during pause and verify clean non-rejecting exit
    mem.prepare("INSERT INTO health_checks (service_id, checked_at, status) VALUES ('svc-1', datetime('now', '-10 days'), 'healthy')").run()
    let closedMidYield = false
    await assert.doesNotReject(async () => {
      await pruneAllAsync(mem, {
        boot: true,
        deleteChunkSize: 1,
        pause: async () => {
          if (!closedMidYield) {
            closedMidYield = true
            mem.close()
          }
        },
      })
    })
    assert.equal(closedMidYield, true)

    // Calling runDeferredBootTasks & syncVerifiedDomainFlags on already-closed DB must not throw/reject
    await assert.doesNotReject(() => runDeferredBootTasks(mem))
    assert.deepEqual(syncVerifiedDomainFlags(mem), { flagged: 0, restored: 0 })
  })

  it('drainFreelistAsync runs bounded incremental_vacuum steps, yields, and stops early on shouldAbort', async () => {
    const dir = mkdtempSync(join(tmpdir(), '402index-vac-test-'))
    const filePath = join(dir, 'vac.db')
    try {
      const fileDb = new Database(filePath)
      fileDb.pragma('auto_vacuum = INCREMENTAL')
      fileDb.exec('CREATE TABLE junk (id INTEGER PRIMARY KEY, payload TEXT)')
      const ins = fileDb.prepare('INSERT INTO junk (payload) VALUES (?)')
      const blob = 'x'.repeat(3000)
      fileDb.transaction(() => {
        for (let i = 0; i < 60; i++) ins.run(blob)
      })()
      fileDb.exec('DELETE FROM junk')

      const freelistBefore = fileDb.pragma('freelist_count', { simple: true })
      assert.ok(freelistBefore > 5, `expected freelist pages > 5, got ${freelistBefore}`)

      let abortAfterOne = false
      const abortedSteps = await drainFreelistAsync(fileDb, {
        pages: 2,
        maxSteps: 5,
        shouldAbort: () => abortAfterOne,
        pause: async () => { abortAfterOne = true },
      })
      assert.equal(abortedSteps, 1, 'shouldAbort must stop drainFreelistAsync after 1 step')

      let yields = 0
      const steps = await drainFreelistAsync(fileDb, {
        pages: 2,
        maxSteps: 3,
        pause: async () => { yields++ },
      })
      const freelistAfter = fileDb.pragma('freelist_count', { simple: true })
      assert.equal(steps, 3, 'must respect maxSteps bound')
      assert.ok(yields >= 2, `expected yields between vacuum steps, got ${yields}`)
      assert.ok(freelistAfter < freelistBefore, 'freelist_count must decrease after bounded vacuum')
      fileDb.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fresh appDb preserves idx_services_hostname and idx_services_featured after MPP migration', () => {
    const hostIdx = appDb.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_services_hostname'"
    ).get()
    assert.ok(hostIdx, 'appDb must preserve idx_services_hostname after MPP migration')

    const featIdx = appDb.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_services_featured'"
    ).get()
    assert.ok(featIdx, 'appDb must create idx_services_featured pre-listen')

    const curatedIdx = appDb.prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_services_curated_source_id'"
    ).get()
    assert.ok(curatedIdx, 'appDb must create idx_services_curated_source_id pre-listen and preserve it after MPP migration')
    assert.match(curatedIdx.sql, /WHERE\s+source_id\s+GLOB\s+'curated\/\*'/i)
  })
})
