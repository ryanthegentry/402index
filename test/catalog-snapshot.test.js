import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { gunzipSync } from 'node:zlib'
import { mkdtempSync, readdirSync, rmSync, existsSync, writeFileSync } from 'node:fs'
import { Writable } from 'node:stream'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import db from '../src/db.js'
import { API_COLUMNS } from '../src/queries/services.js'
import { startServer, stopServer } from './helpers/server.js'
import {
  buildCatalogSnapshotAsync,
  getCatalogSnapshot,
  resolveCatalogSnapshotConfig,
  resetCatalogSnapshotState,
} from '../src/services/catalog-snapshot.js'
import {
  startScheduler,
  stopScheduler,
  shutdown,
  resetShutdownState,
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

describe('GET /api/v1/catalog.jsonl.gz and buildCatalogSnapshotAsync (#557)', () => {
  let BASE
  let tempDir

  before(async () => {
    BASE = await startServer()
    tempDir = mkdtempSync(join(tmpdir(), 'catalog-snap-test-'))

    const ins = db.prepare(`
      INSERT OR REPLACE INTO services
        (id, name, description, url, protocol, source, status, provider_deleted, hostname, health_status, contact_email, category)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    // Listed active services (with private contact_email that MUST NOT leak)
    ins.run('cs-active-1', 'Active One', 'Desc 1', 'https://active1.example.test/api', 'L402', 'satring', 'active', 0, 'active1.example.test', 'healthy', 'secret1@example.test', 'data')
    ins.run('cs-active-2', 'Active Two', 'Desc 2', 'https://active2.example.test/api', 'x402', 'bazaar', 'active', 0, 'active2.example.test', 'healthy', 'secret2@example.test', 'ai')
    ins.run('cs-active-3', 'Active Three', 'Desc 3', 'https://active3.example.test/api', 'MPP', 'mpp', null, null, 'active3.example.test', 'degraded', 'secret3@example.test', 'tools')

    // Excluded: quarantined host
    db.prepare(`INSERT OR REPLACE INTO quarantined_hosts (hostname, state) VALUES ('quarantined.example.test', 'quarantined')`).run()
    ins.run('cs-quarantined', 'Quarantined Svc', 'Q', 'https://quarantined.example.test/api', 'L402', 'satring', 'active', 0, 'quarantined.example.test', 'down', 'q@example.test', 'data')

    // Excluded: soft-deleted
    ins.run('cs-deleted', 'Deleted Svc', 'D', 'https://deleted.example.test/api', 'x402', 'bazaar', 'active', 1, 'deleted.example.test', 'healthy', 'd@example.test', 'data')

    // Excluded: pending & retired
    ins.run('cs-pending', 'Pending Svc', 'P', 'https://pending.example.test/api', 'L402', 'self-registered', 'pending', 0, 'pending.example.test', 'unknown', 'p@example.test', 'data')
    ins.run('cs-retired', 'Retired Svc', 'R', 'https://retired.example.test/api', 'x402', 'bazaar', 'retired', 0, 'retired.example.test', 'down', 'r@example.test', 'data')
  })

  after(async () => {
    resetCatalogSnapshotState()
    stopScheduler()
    resetShutdownState()
    db.prepare("DELETE FROM services WHERE id LIKE 'cs-%'").run()
    db.prepare("DELETE FROM quarantined_hosts WHERE hostname = 'quarantined.example.test'").run()
    rmSync(tempDir, { recursive: true, force: true })
    await stopServer()
  })

  beforeEach(() => {
    resetCatalogSnapshotState()
  })

  afterEach(() => {
    stopScheduler()
    resetShutdownState()
  })

  it('resolveCatalogSnapshotConfig defaults to buffer mode for :memory: DB and os.tmpdir() for disk DB', () => {
    const memCfg = resolveCatalogSnapshotConfig({}, { name: ':memory:' })
    assert.equal(memCfg.mode, 'buffer')
    assert.equal(memCfg.filePath, null)
    assert.equal(memCfg.enabled, true)
    assert.equal(memCfg.intervalMs, 3_600_000)

    const diskCfg = resolveCatalogSnapshotConfig({}, { name: '/data/402index.db' })
    assert.equal(diskCfg.mode, 'file')
    assert.equal(diskCfg.filePath, join(tmpdir(), 'catalog-snapshot.jsonl.gz'))

    const disabledByFlag = resolveCatalogSnapshotConfig({ CATALOG_SNAPSHOT_ENABLED: 'false' }, { name: '/data/402index.db' })
    assert.equal(disabledByFlag.enabled, false)

    const disabledByZero = resolveCatalogSnapshotConfig({ CATALOG_SNAPSHOT_INTERVAL_MS: '0' }, { name: '/data/402index.db' })
    assert.equal(disabledByZero.enabled, false)
    assert.equal(disabledByZero.intervalMs, 0)

    const customPath = resolveCatalogSnapshotConfig({ CATALOG_SNAPSHOT_PATH: join(tempDir, 'custom.jsonl.gz') }, { name: ':memory:' })
    assert.equal(customPath.mode, 'file')
    assert.equal(customPath.filePath, join(tempDir, 'custom.jsonl.gz'))
  })

  it('returns 503 with Retry-After and Cache-Control: no-store before first build (zero DB queries)', async () => {
    let sqlCalls = 0
    const origPrepare = db.prepare.bind(db)
    db.prepare = (...args) => {
      sqlCalls++
      return origPrepare(...args)
    }
    try {
      const res = await fetch(`${BASE}/api/v1/catalog.jsonl.gz`)
      assert.equal(res.status, 503)
      assert.equal(res.headers.get('retry-after'), '60')
      assert.equal(res.headers.get('cache-control'), 'no-store')
      assert.equal(sqlCalls, 0, 'cold catalog endpoint must not touch SQLite')
      const body = await res.json()
      assert.match(body.error, /warming up/i)
    } finally {
      db.prepare = origPrepare
    }
  })

  it('serves raw application/gzip NDJSON (no Content-Encoding), only LISTED rows and API_COLUMNS, supports HEAD and If-None-Match (exact, list, *, W/)', async () => {
    const snap = await buildCatalogSnapshotAsync(db, { chunkRows: 2 })
    assert.equal(snap.mode, 'buffer')
    assert.ok(snap.rowCount >= 3)
    assert.match(snap.etag, /^"[0-9a-f]{64}"$/)

    // Verify zero SQLite queries on GET / HEAD / 304
    let sqlCalls = 0
    const origPrepare = db.prepare.bind(db)
    db.prepare = (...args) => {
      sqlCalls++
      return origPrepare(...args)
    }
    try {
      const res = await fetch(`${BASE}/api/v1/catalog.jsonl.gz`)
      assert.equal(res.status, 200)
      assert.equal(res.headers.get('content-type'), 'application/gzip')
      assert.equal(res.headers.get('content-encoding'), null, 'must NOT set Content-Encoding: gzip')
      assert.equal(res.headers.get('content-disposition'), 'attachment; filename="catalog.jsonl.gz"')
      assert.equal(res.headers.get('cache-control'), 'public, max-age=1800, stale-while-revalidate=3600')
      assert.equal(res.headers.get('etag'), snap.etag)
      assert.ok(res.headers.get('last-modified'))
      assert.equal(Number(res.headers.get('content-length')), snap.byteLength)

      const rawGz = Buffer.from(await res.arrayBuffer())
      assert.equal(rawGz.length, snap.byteLength)
      const ndjson = gunzipSync(rawGz).toString('utf8').trim()
      const rows = ndjson ? ndjson.split('\n').map(line => JSON.parse(line)) : []
      const ids = new Set(rows.map(r => r.id))

      assert.ok(ids.has('cs-active-1'))
      assert.ok(ids.has('cs-active-2'))
      assert.ok(ids.has('cs-active-3'))
      assert.equal(ids.has('cs-quarantined'), false, 'quarantined host must be excluded')
      assert.equal(ids.has('cs-deleted'), false, 'soft-deleted row must be excluded')
      assert.equal(ids.has('cs-pending'), false, 'pending row must be excluded')
      assert.equal(ids.has('cs-retired'), false, 'retired row must be excluded')

      const expectedCols = [...API_COLUMNS.split(',').map(c => c.trim()), 'capabilities', 'privacy_tier', 'related_protocols', 'supply_tier'].sort()
      for (const row of rows) {
        assert.deepEqual(Object.keys(row).sort(), expectedCols)
        assert.equal('contact_email' in row, false, 'contact_email must never be exported')
      }

      // HEAD returns 200 with matching headers and empty body
      const head = await fetch(`${BASE}/api/v1/catalog.jsonl.gz`, { method: 'HEAD' })
      assert.equal(head.status, 200)
      assert.equal(head.headers.get('content-type'), 'application/gzip')
      assert.equal(head.headers.get('content-encoding'), null)
      assert.equal(Number(head.headers.get('content-length')), snap.byteLength)
      assert.equal(head.headers.get('etag'), snap.etag)
      assert.equal((await head.arrayBuffer()).byteLength, 0)

      // If-None-Match variants -> 304
      for (const inm of [
        snap.etag,
        `"other", ${snap.etag}, "another"`,
        '*',
        `W/${snap.etag}`,
      ]) {
        const cond = await fetch(`${BASE}/api/v1/catalog.jsonl.gz`, {
          headers: { 'If-None-Match': inm },
        })
        assert.equal(cond.status, 304, `Expected 304 for If-None-Match: ${inm}`)
        assert.equal(cond.headers.get('etag'), snap.etag)
        assert.ok(cond.headers.get('last-modified'))
        assert.equal(cond.headers.get('cache-control'), 'public, max-age=1800, stale-while-revalidate=3600')
      }

      // Non-matching If-None-Match -> 200
      const miss = await fetch(`${BASE}/api/v1/catalog.jsonl.gz`, {
        headers: { 'If-None-Match': '"0000000000000000000000000000000000000000000000000000000000000000"' },
      })
      assert.equal(miss.status, 200)
      await miss.arrayBuffer()

      assert.equal(sqlCalls, 0, 'all catalog HTTP requests must run zero SQLite queries')
    } finally {
      db.prepare = origPrepare
    }
  })

  it('file mode performs atomic swap, verifies inode, leaves no .tmp files on success or mid-build abort, and handles missing file with 503', async () => {
    const targetPath = join(tempDir, 'catalog.jsonl.gz')
    const snap1 = await buildCatalogSnapshotAsync(db, { chunkRows: 2, filePath: targetPath })
    assert.equal(snap1.mode, 'file')
    assert.equal(snap1.filePath, targetPath)
    assert.ok(Number.isInteger(snap1.ino) && snap1.ino > 0)
    assert.equal(existsSync(targetPath), true)
    assert.deepEqual(readdirSync(tempDir).filter(f => f.includes('.tmp.')), [], 'no temp files left after build')

    // Serve over HTTP in file mode
    const res = await fetch(`${BASE}/api/v1/catalog.jsonl.gz`)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('etag'), snap1.etag)
    assert.equal(res.headers.get('content-encoding'), null)
    const rows = gunzipSync(Buffer.from(await res.arrayBuffer())).toString('utf8').trim().split('\n').map(JSON.parse)
    assert.ok(rows.some(r => r.id === 'cs-active-1'))

    // Mid-build abort leaves previous snapshot intact and unlinks temp file
    let checks = 0
    const aborted = await buildCatalogSnapshotAsync(db, {
      chunkRows: 1,
      filePath: targetPath,
      shouldAbort: () => (++checks >= 3),
    })
    assert.equal(aborted.aborted, true)
    assert.equal(getCatalogSnapshot().etag, snap1.etag, 'aborted build must not overwrite live snapshot')
    assert.deepEqual(readdirSync(tempDir).filter(f => f.includes('.tmp.')), [], 'no temp files left after abort')

    // Missing file on disk: HEAD still answers 200 without opening the file; GET returns 503 + no-store
    rmSync(targetPath, { force: true })
    const headNoOpen = await fetch(`${BASE}/api/v1/catalog.jsonl.gz`, { method: 'HEAD' })
    assert.equal(headNoOpen.status, 200)
    assert.equal(Number(headNoOpen.headers.get('content-length')), snap1.byteLength)
    assert.equal((await headNoOpen.arrayBuffer()).byteLength, 0)

    const missing = await fetch(`${BASE}/api/v1/catalog.jsonl.gz`)
    assert.equal(missing.status, 503)
    assert.equal(missing.headers.get('cache-control'), 'no-store')
  })

  it('destroys upstream streams, rejects without deadlock, and unlinks .tmp on downstream write error during gzip backpressure', async () => {
    // Seed enough incompressible rows to force gzip.write() backpressure when fileStream stalls
    const ins = db.prepare(`
      INSERT OR REPLACE INTO services
        (id, name, description, url, protocol, source, status, provider_deleted, hostname, health_status, category)
      VALUES (?, ?, ?, ?, 'x402', 'bazaar', 'active', 0, 'bp.example.test', 'healthy', 'data')
    `)
    for (let i = 0; i < 40; i++) {
      const payload = randomBytes(4096).toString('base64')
      ins.run(`cs-bp-${i}`, `BP ${i}`, payload, `https://bp.example.test/${i}`)
    }

    let createdTmpPath = null
    const targetPath = join(tempDir, 'bp-enospc.jsonl.gz')
    try {
      await assert.rejects(
        () => Promise.race([
          buildCatalogSnapshotAsync(db, {
            chunkRows: 50,
            filePath: targetPath,
            createWriteStreamFn: (p) => {
              createdTmpPath = p
              writeFileSync(p, 'partial')
              let writes = 0
              return new Writable({
                highWaterMark: 16,
                write(_chunk, _enc, cb) {
                  writes++
                  if (writes === 1) {
                    setTimeout(() => {
                      const err = new Error('simulated ENOSPC')
                      err.code = 'ENOSPC'
                      cb(err)
                    }, 30)
                  } else {
                    cb()
                  }
                },
              })
            },
          }),
          delay(2000).then(() => { throw new Error('DEADLOCK: buildCatalogSnapshotAsync hung on downstream write error') }),
        ]),
        (err) => err?.code === 'ENOSPC'
      )

      assert.ok(createdTmpPath, 'test must have created a temp path')
      assert.equal(existsSync(createdTmpPath), false, 'partial .tmp file must be unlinked on downstream error')
      assert.deepEqual(readdirSync(tempDir).filter(f => f.includes('.tmp.')), [], 'no .tmp files left behind')
    } finally {
      db.prepare("DELETE FROM services WHERE id LIKE 'cs-bp-%'").run()
    }
  })

  it('documents GET /api/v1/catalog.jsonl.gz (200, 304, 503, If-None-Match) in OpenAPI spec', async () => {
    const { openapiSpec } = await import('../src/openapi.js')
    const op = openapiSpec.paths['/api/v1/catalog.jsonl.gz']?.get
    assert.ok(op, 'OpenAPI spec must document GET /api/v1/catalog.jsonl.gz')
    assert.ok(op.parameters?.some(p => p.name === 'If-None-Match' && p.in === 'header'))
    assert.ok(op.responses['200']?.content?.['application/gzip'])
    assert.ok(op.responses['304'])
    assert.ok(op.responses['503'])
  })

  it('shutdown() signals shouldAbort and waits for active catalog.snapshot job to unwind before closing DB', async () => {
    const events = []
    let capturedShouldAbort = null
    let started = false

    const noop = () => {}
    startScheduler({
      startSubSchedulers: false,
      loadBootListings: false,
      delays: {
        bootDeferred: 60_000,
        health: 60_000,
        mpp: 60_000,
        bootPrune: 60_000,
        l402directory: 60_000,
        catalogSnapshot: 0,
        l402apps: 60_000,
        paymentBackfill: 60_000,
        sponge: 60_000,
        vecPrune: 60_000,
        satring: 60_000,
        mppscan: 60_000,
        bazaar: 60_000,
      },
      intervals: { catalogSnapshot: 60_000 },
      tasks: {
        runDeferredBootTasks: noop,
        pruneBoot: noop,
        paymentBackfill: noop,
        vecPrune: noop,
        health: noop,
        catalogSnapshot: async (_database, { shouldAbort } = {}) => {
          capturedShouldAbort = shouldAbort
          started = true
          events.push('catalog-start')
          while (!shouldAbort?.()) {
            await delay(5)
          }
          await delay(20)
          events.push('catalog-unwound')
          return { aborted: true }
        },
      },
      pollers: {
        mpp: noop,
        l402directory: noop,
        l402apps: noop,
        sponge: noop,
        satring: noop,
        mppscan: noop,
        bazaar: noop,
      },
    })

    await waitFor(() => started && isJobRunning('catalog.snapshot'))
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
    assert.equal(capturedShouldAbort(), true, 'shutdown() must flip shouldAbort() via schedulerGeneration')
    assert.ok(events.includes('catalog-unwound'))
    assert.ok(
      events.indexOf('catalog-unwound') < events.indexOf('db-closed'),
      `shutdown must wait for catalog.snapshot to unwind before closing DB: ${JSON.stringify(events)}`
    )
  })
})
