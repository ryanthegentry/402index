import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  LADYBUG_AVAILABLE,
  LADYBUG_VERSION,
  LADYBUG_STORAGE_VERSION,
  isGraphEnabled,
  resolveGraphDbPath,
  clampBufferPoolMb,
  clampMaxThreads,
  clampQueryTimeoutMs,
  resolveGraphConcurrency,
  createGraphStore,
  rebuildGraphStore,
} from '../src/graph/ladybug.js'
import {
  GRAPH_NODE_TABLES,
  GRAPH_REL_TABLES,
  GRAPH_SCHEMA_STATEMENTS,
  applyGraphSchema,
} from '../src/graph/schema.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')

function parseIgnoreEntries(relPath) {
  const content = readFileSync(join(ROOT, relPath), 'utf8')
  return new Set(
    content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'))
  )
}

function assertLadybugOrSkip(t) {
  if (!LADYBUG_AVAILABLE) {
    if (process.env.CI === 'true') {
      assert.fail('LADYBUG_AVAILABLE must be true when CI=true')
    }
    t.skip('@ladybugdb/core native addon not available in this local environment')
    return false
  }
  return true
}

function makeTempDir(prefix = '402index-graph-test-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

describe('graph store packaging and ignore rules (#455)', () => {
  it('pins @ladybugdb/core@0.24.1 and preserves linux-x64 optional subpackage in package-lock.json', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
    assert.equal(pkg.optionalDependencies?.['@ladybugdb/core'], '0.24.1')

    const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'))
    const coreEntry = lock.packages?.['node_modules/@ladybugdb/core']
    assert.ok(coreEntry, 'package-lock.json must contain node_modules/@ladybugdb/core')
    assert.equal(coreEntry.version, '0.24.1')
    assert.equal(coreEntry.optional, true)

    const linuxX64 = lock.packages?.['node_modules/@ladybugdb/core-linux-x64']
    assert.ok(linuxX64, 'package-lock.json must preserve node_modules/@ladybugdb/core-linux-x64')
    assert.equal(linuxX64.version, '0.24.1')
    assert.deepEqual(linuxX64.os, ['linux'])
    assert.deepEqual(linuxX64.cpu, ['x64'])
  })

  it('.gitignore and .dockerignore both exclude *.lbug and *.lbug.*', () => {
    for (const file of ['.gitignore', '.dockerignore']) {
      const entries = parseIgnoreEntries(file)
      assert.ok(entries.has('*.lbug'), `${file} must exclude *.lbug`)
      assert.ok(entries.has('*.lbug.*'), `${file} must exclude *.lbug.*`)
    }
  })

  it('src/graph/ladybug.js and src/graph/schema.js do not import src/db.js or install exit handlers', () => {
    for (const rel of ['src/graph/ladybug.js', 'src/graph/schema.js']) {
      const src = readFileSync(join(ROOT, rel), 'utf8')
      assert.doesNotMatch(src, /from\s+['"][^'"]*db\.js['"]/, `${rel} must not import src/db.js`)
      assert.doesNotMatch(src, /process\.on\(\s*['"]SIG(TERM|INT)['"]/, `${rel} must not register SIGTERM/SIGINT handlers`)
    }
  })
})

describe('graph store unit helpers', () => {
  it('clampBufferPoolMb defaults invalid values to 512 and clamps finite numbers to [32, 1024]', () => {
    assert.equal(clampBufferPoolMb(undefined), 512)
    assert.equal(clampBufferPoolMb(null), 512)
    assert.equal(clampBufferPoolMb(''), 512)
    assert.equal(clampBufferPoolMb('   '), 512)
    assert.equal(clampBufferPoolMb('abc'), 512)
    assert.equal(clampBufferPoolMb(NaN), 512)
    assert.equal(clampBufferPoolMb(Infinity), 512)
    assert.equal(clampBufferPoolMb(-Infinity), 512)
    assert.equal(clampBufferPoolMb(-5), 32)
    assert.equal(clampBufferPoolMb(0), 32)
    assert.equal(clampBufferPoolMb(16), 32)
    assert.equal(clampBufferPoolMb(32.9), 32)
    assert.equal(clampBufferPoolMb('64.7'), 64)
    assert.equal(clampBufferPoolMb(512), 512)
    assert.equal(clampBufferPoolMb(1024), 1024)
    assert.equal(clampBufferPoolMb(2048), 1024)
  })

  it('isGraphEnabled requires explicit opt-in GRAPH_ENABLED=true (case-insensitive, trimmed)', () => {
    assert.equal(isGraphEnabled({}), false)
    assert.equal(isGraphEnabled({ GRAPH_ENABLED: undefined }), false)
    assert.equal(isGraphEnabled({ GRAPH_ENABLED: '' }), false)
    assert.equal(isGraphEnabled({ GRAPH_ENABLED: '1' }), false)
    assert.equal(isGraphEnabled({ GRAPH_ENABLED: 'yes' }), false)
    assert.equal(isGraphEnabled({ GRAPH_ENABLED: 'false' }), false)
    assert.equal(isGraphEnabled({ GRAPH_ENABLED: 'FALSE' }), false)
    assert.equal(isGraphEnabled({ GRAPH_ENABLED: '  False  ' }), false)
    assert.equal(isGraphEnabled({ GRAPH_ENABLED: '0' }), false)
    assert.equal(isGraphEnabled({ GRAPH_ENABLED: ' 0 ' }), false)
    assert.equal(isGraphEnabled({ GRAPH_ENABLED: 'true' }), true)
    assert.equal(isGraphEnabled({ GRAPH_ENABLED: 'TRUE' }), true)
    assert.equal(isGraphEnabled({ GRAPH_ENABLED: '  True  ' }), true)
  })

  it('clampMaxThreads clamps to [1, 8] and clampQueryTimeoutMs clamps to [500, 60000]', () => {
    const defThreads = clampMaxThreads(undefined)
    assert.ok(defThreads >= 1 && defThreads <= 4)
    assert.equal(clampMaxThreads(''), defThreads)
    assert.equal(clampMaxThreads('abc'), defThreads)
    assert.equal(clampMaxThreads(0), 1)
    assert.equal(clampMaxThreads(-3), 1)
    assert.equal(clampMaxThreads(3.9), 3)
    assert.equal(clampMaxThreads(64), 8)

    assert.equal(clampQueryTimeoutMs(undefined), 10000)
    assert.equal(clampQueryTimeoutMs(''), 10000)
    assert.equal(clampQueryTimeoutMs('abc'), 10000)
    assert.equal(clampQueryTimeoutMs(100), 500)
    assert.equal(clampQueryTimeoutMs(2500.7), 2500)
    assert.equal(clampQueryTimeoutMs(120000), 60000)
  })

  it('resolveGraphConcurrency scales threads and concurrent readers by buffer pool and explicit maxThreads (#575)', () => {
    // 32 / 48 MiB (< 64 MiB): 1 default thread, 1 syncReadThread, 1 concurrent reader
    assert.deepEqual(
      resolveGraphConcurrency({ bufferPoolMb: 32, hostParallelism: 4 }),
      { bufferPoolMb: 32, maxThreads: 1, syncReadThreads: 1, maxConcurrentReaders: 1 }
    )
    assert.deepEqual(
      resolveGraphConcurrency({ bufferPoolMb: 48, hostParallelism: 4 }),
      { bufferPoolMb: 48, maxThreads: 1, syncReadThreads: 1, maxConcurrentReaders: 1 }
    )
    assert.deepEqual(
      resolveGraphConcurrency({ bufferPoolMb: 32, maxThreads: 2, hostParallelism: 4 }),
      { bufferPoolMb: 32, maxThreads: 2, syncReadThreads: 1, maxConcurrentReaders: 1 }
    )

    // 64 MiB ([64, 127]): capped to min(hostDefault, 2) default threads, 1 syncReadThread, 1 reader
    assert.deepEqual(
      resolveGraphConcurrency({ bufferPoolMb: 64, hostParallelism: 4 }),
      { bufferPoolMb: 64, maxThreads: 2, syncReadThreads: 1, maxConcurrentReaders: 1 }
    )
    assert.deepEqual(
      resolveGraphConcurrency({ bufferPoolMb: 64, hostParallelism: 1 }),
      { bufferPoolMb: 64, maxThreads: 1, syncReadThreads: 1, maxConcurrentReaders: 1 }
    )
    // Blank or non-finite maxThreads fall back to buffer-pool default sizing
    for (const unsetVal of [undefined, null, '', '   ', 'abc', NaN, Infinity]) {
      assert.deepEqual(
        resolveGraphConcurrency({ bufferPoolMb: 64, maxThreads: unsetVal, hostParallelism: 4 }),
        { bufferPoolMb: 64, maxThreads: 2, syncReadThreads: 1, maxConcurrentReaders: 1 }
      )
    }
    // Explicit maxThreads on 64 MiB honors override while keeping readers/syncReadThreads bounded to 1
    assert.deepEqual(
      resolveGraphConcurrency({ bufferPoolMb: 64, maxThreads: 4, hostParallelism: 4 }),
      { bufferPoolMb: 64, maxThreads: 4, syncReadThreads: 1, maxConcurrentReaders: 1 }
    )
    assert.deepEqual(
      resolveGraphConcurrency({ bufferPoolMb: 64, maxThreads: '8', hostParallelism: 4 }),
      { bufferPoolMb: 64, maxThreads: 8, syncReadThreads: 1, maxConcurrentReaders: 1 }
    )

    // 128 MiB ([128, 255]): hostDefault threads, 1 syncReadThread, up to 2 readers scaled by maxThreads
    assert.deepEqual(
      resolveGraphConcurrency({ bufferPoolMb: 128, hostParallelism: 4 }),
      { bufferPoolMb: 128, maxThreads: 4, syncReadThreads: 1, maxConcurrentReaders: 2 }
    )
    assert.deepEqual(
      resolveGraphConcurrency({ bufferPoolMb: 128, hostParallelism: 1 }),
      { bufferPoolMb: 128, maxThreads: 1, syncReadThreads: 1, maxConcurrentReaders: 2 }
    )
    assert.deepEqual(
      resolveGraphConcurrency({ bufferPoolMb: 128, maxThreads: 2, hostParallelism: 4 }),
      { bufferPoolMb: 128, maxThreads: 2, syncReadThreads: 1, maxConcurrentReaders: 2 }
    )
    assert.deepEqual(
      resolveGraphConcurrency({ bufferPoolMb: 128, maxThreads: 4, hostParallelism: 4 }),
      { bufferPoolMb: 128, maxThreads: 4, syncReadThreads: 1, maxConcurrentReaders: 2 }
    )
    assert.deepEqual(
      resolveGraphConcurrency({ bufferPoolMb: 128, maxThreads: 8, hostParallelism: 4 }),
      { bufferPoolMb: 128, maxThreads: 8, syncReadThreads: 1, maxConcurrentReaders: 1 }
    )

    // 256 MiB & 512 MiB (>= 256 MiB): production concurrency preserved
    assert.deepEqual(
      resolveGraphConcurrency({ bufferPoolMb: 256, hostParallelism: 4 }),
      { bufferPoolMb: 256, maxThreads: 4, syncReadThreads: 4, maxConcurrentReaders: 4 }
    )
    assert.deepEqual(
      resolveGraphConcurrency({ bufferPoolMb: 256, maxThreads: 8, hostParallelism: 4 }),
      { bufferPoolMb: 256, maxThreads: 8, syncReadThreads: 8, maxConcurrentReaders: 2 }
    )
    assert.deepEqual(
      resolveGraphConcurrency({ bufferPoolMb: 512, hostParallelism: 4 }),
      { bufferPoolMb: 512, maxThreads: 4, syncReadThreads: 4, maxConcurrentReaders: 4 }
    )
    assert.deepEqual(
      resolveGraphConcurrency({ bufferPoolMb: 512, hostParallelism: 1 }),
      { bufferPoolMb: 512, maxThreads: 1, syncReadThreads: 1, maxConcurrentReaders: 4 }
    )
    assert.deepEqual(
      resolveGraphConcurrency({ bufferPoolMb: 512, maxThreads: 8, hostParallelism: 4 }),
      { bufferPoolMb: 512, maxThreads: 8, syncReadThreads: 8, maxConcurrentReaders: 4 }
    )
    // Default (no args) uses 512 MiB and host parallelism
    const expectedHostDefault = Math.min(4, Math.max(1, availableParallelism()))
    assert.deepEqual(resolveGraphConcurrency(), {
      bufferPoolMb: 512,
      maxThreads: expectedHostDefault,
      syncReadThreads: expectedHostDefault,
      maxConcurrentReaders: 4,
    })
  })

  it('resolveGraphDbPath handles memory URIs, blank overrides, and DB_PATH siblings', () => {
    assert.equal(resolveGraphDbPath(undefined, { DB_PATH: ':memory:' }), ':memory:')
    assert.equal(resolveGraphDbPath(undefined, { DB_PATH: 'file::memory:?cache=shared' }), ':memory:')
    assert.equal(resolveGraphDbPath(undefined, { DB_PATH: 'FILE::MEMORY:' }), ':memory:')
    assert.equal(resolveGraphDbPath(undefined, { GRAPH_DB_PATH: '', DB_PATH: ':memory:' }), ':memory:')
    assert.equal(resolveGraphDbPath('   ', { GRAPH_DB_PATH: '   ', DB_PATH: '/data/402index.db' }), '/data/graph.lbug')
    assert.equal(resolveGraphDbPath(undefined, { DB_PATH: '/data/402index.db' }), '/data/graph.lbug')
    assert.equal(resolveGraphDbPath(undefined, { GRAPH_DB_PATH: '/custom/my.lbug', DB_PATH: '/data/402index.db' }), '/custom/my.lbug')
    assert.equal(resolveGraphDbPath('/explicit/path.lbug', { GRAPH_DB_PATH: '/custom/my.lbug' }), '/explicit/path.lbug')
    assert.equal(resolveGraphDbPath('file::memory:?cache=shared', {}), ':memory:')
    assert.equal(resolveGraphDbPath(undefined, {}), join(ROOT, 'data', 'graph.lbug'))
  })

  it('exports 12 individual DDL statements: 6 node tables followed by 6 rel tables', () => {
    assert.equal(GRAPH_NODE_TABLES.length, 6)
    assert.equal(GRAPH_REL_TABLES.length, 6)
    assert.equal(GRAPH_SCHEMA_STATEMENTS.length, 12)
    for (let i = 0; i < 6; i++) {
      assert.match(GRAPH_SCHEMA_STATEMENTS[i], /^CREATE NODE TABLE IF NOT EXISTS\s+/i)
    }
    for (let i = 6; i < 12; i++) {
      assert.match(GRAPH_SCHEMA_STATEMENTS[i], /^CREATE REL TABLE IF NOT EXISTS\s+/i)
    }
    for (const stmt of GRAPH_SCHEMA_STATEMENTS) {
      assert.doesNotMatch(stmt, /FLOAT\s*\[\s*1536\s*\]/i, 'Schema must not include 1536-dim embedding columns')
      assert.doesNotMatch(stmt, /\bembedding\b/i, 'Schema must not include embedding columns')
    }
  })
})

describe('LadybugDB :memory: schema, CRUD, traversal, and parameter binding', () => {
  it('respects injected env in createGraphStore and rebuildGraphStore (#465)', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    assert.equal(createGraphStore({ dbPath: ':memory:', bufferPoolMb: 32, env: {} }), null)
    assert.equal(createGraphStore({ dbPath: ':memory:', bufferPoolMb: 32, env: { GRAPH_ENABLED: 'false' } }), null)
    assert.equal(await rebuildGraphStore(':memory:', { bufferPoolMb: 32, env: {} }), null)

    const store = createGraphStore({
      dbPath: ':memory:',
      bufferPoolMb: 32,
      env: { GRAPH_ENABLED: 'true', GRAPH_MAX_THREADS: '2', GRAPH_QUERY_TIMEOUT_MS: '5000' },
    })
    assert.ok(store, 'Expected store when injected env has GRAPH_ENABLED=true')
    assert.equal(store.maxThreads, 2)
    assert.equal(store.queryTimeoutMs, 5000)
    await store.close()

    const rebuilt = await rebuildGraphStore(':memory:', {
      bufferPoolMb: 32,
      env: { GRAPH_ENABLED: 'true' },
    })
    assert.ok(rebuilt, 'Expected rebuilt store when injected env has GRAPH_ENABLED=true')
    await rebuilt.close()
  })

  it('exposes buffer-pool-aware concurrency sizing and handles 16-way concurrent reads across 512/64/128 MiB stores (#575)', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const hostDefault = Math.min(4, Math.max(1, availableParallelism()))

    async function assertConcurrentReadsWork(store) {
      await store.applySchema()
      await store.withWriteBarrier(async (tx) => {
        for (let i = 0; i < 16; i++) {
          await tx.exec('MERGE (r:Rail {name: $name})', { name: `rail-${i}` })
        }
      })
      const results = await Promise.all(
        Array.from({ length: 16 }, (_, i) =>
          store.query('MATCH (r:Rail {name: $name}) RETURN r.name AS name', { name: `rail-${i}` })
        )
      )
      for (let i = 0; i < 16; i++) {
        assert.deepEqual(results[i], [{ name: `rail-${i}` }])
      }
    }

    // Default 512 MiB (unset GRAPH_BUFFER_POOL_MB): preserves production concurrency
    const prodStore = createGraphStore({
      dbPath: ':memory:',
      env: { GRAPH_ENABLED: 'true' },
    })
    try {
      assert.equal(prodStore.bufferPoolMb, 512)
      assert.equal(prodStore.maxThreads, hostDefault)
      assert.equal(prodStore.syncReadThreads, hostDefault)
      assert.equal(prodStore.maxConcurrentReaders, 4)
      await assertConcurrentReadsWork(prodStore)
    } finally {
      await prodStore.close()
    }

    // 64 MiB default: maxConcurrentReaders=1, maxThreads<=2, syncReadThreads=1
    const lowMemStore = createGraphStore({
      dbPath: ':memory:',
      bufferPoolMb: 64,
      env: { GRAPH_ENABLED: 'true' },
    })
    try {
      assert.equal(lowMemStore.bufferPoolMb, 64)
      assert.ok(lowMemStore.maxThreads >= 1 && lowMemStore.maxThreads <= 2)
      assert.equal(lowMemStore.maxThreads, Math.min(hostDefault, 2))
      assert.equal(lowMemStore.syncReadThreads, 1)
      assert.equal(lowMemStore.maxConcurrentReaders, 1)
      await assertConcurrentReadsWork(lowMemStore)
    } finally {
      await lowMemStore.close()
    }

    // 64 MiB with explicit GRAPH_MAX_THREADS=4: honors maxThreads=4, keeps readers & syncReadThreads at 1
    const lowMemExplicit = createGraphStore({
      dbPath: ':memory:',
      bufferPoolMb: 64,
      env: { GRAPH_ENABLED: 'true', GRAPH_MAX_THREADS: '4' },
    })
    try {
      assert.equal(lowMemExplicit.maxThreads, 4)
      assert.equal(lowMemExplicit.syncReadThreads, 1)
      assert.equal(lowMemExplicit.maxConcurrentReaders, 1)
      await assertConcurrentReadsWork(lowMemExplicit)
    } finally {
      await lowMemExplicit.close()
    }

    // 128 MiB with explicit GRAPH_MAX_THREADS=8: honors maxThreads=8, scales readers to 1, syncReadThreads=1
    const midMemExplicit = createGraphStore({
      dbPath: ':memory:',
      bufferPoolMb: 128,
      env: { GRAPH_ENABLED: 'true', GRAPH_MAX_THREADS: '8' },
    })
    try {
      assert.equal(midMemExplicit.maxThreads, 8)
      assert.equal(midMemExplicit.syncReadThreads, 1)
      assert.equal(midMemExplicit.maxConcurrentReaders, 1)
      await assertConcurrentReadsWork(midMemExplicit)
    } finally {
      await midMemExplicit.close()
    }
  })

  it('readConn sees writeConn commits/checkpoints, caches prepared statements across writes, invalidates on DDL/close, and supports 16 concurrent reads (#465)', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const store = createGraphStore({
      dbPath: ':memory:',
      bufferPoolMb: 32,
      env: { GRAPH_ENABLED: 'true', GRAPH_MAX_THREADS: '2', GRAPH_QUERY_TIMEOUT_MS: '10000' },
    })
    assert.ok(store)
    try {
      await store.applySchema()

      // Repeated parameterized writes exercise writeConn prepared-statement cache
      await store.withWriteBarrier(async (tx) => {
        for (let i = 0; i < 16; i++) {
          await tx.exec('MERGE (r:Rail {name: $name})', { name: `rail-${i}` })
        }
      })

      // readConn must see writeConn writes immediately after barrier
      const allRows = await store.query('MATCH (r:Rail) RETURN r.name AS name ORDER BY r.name')
      assert.equal(allRows.length, 16)

      // 16 concurrent Promise.all reads using parameterized query on readConn
      const concurrent = await Promise.all(
        Array.from({ length: 16 }, (_, i) =>
          store.query('MATCH (r:Rail {name: $name}) RETURN r.name AS name', { name: `rail-${i}` })
        )
      )
      for (let i = 0; i < 16; i++) {
        assert.deepEqual(concurrent[i], [{ name: `rail-${i}` }])
      }

      // Invalidating prepared-statement caches on applySchema() must keep subsequent parameterized queries working
      await store.applySchema()
      await store.withWriteBarrier(async (tx) => {
        await tx.exec('MERGE (r:Rail {name: $name})', { name: 'rail-post-ddl' })
      })
      const postDdl = await store.query('MATCH (r:Rail {name: $name}) RETURN r.name AS name', { name: 'rail-post-ddl' })
      assert.deepEqual(postDdl, [{ name: 'rail-post-ddl' }])
    } finally {
      await store.close()
    }
  })

  it('throws on corrupt .wal file replay (throwOnWalReplayFailure = true) (#465)', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const dir = makeTempDir('402index-corrupt-wal-')
    try {
      const dbPath = join(dir, 'graph.lbug')
      const initial = createGraphStore({ dbPath, bufferPoolMb: 32, env: { GRAPH_ENABLED: 'true' } })
      await initial.applySchema()
      await initial.withWriteBarrier(async (tx) => {
        await tx.exec('CREATE (:Rail {name: $name})', { name: 'before-wal-corrupt' })
      })
      await initial.close()

      writeFileSync(`${dbPath}.wal`, Buffer.from('corrupt-wal-payload-that-fails-checksum-verification'))

      const reopened = createGraphStore({ dbPath, bufferPoolMb: 32, env: { GRAPH_ENABLED: 'true' } })
      try {
        await assert.rejects(
          () => reopened.query('MATCH (r:Rail) RETURN r.name AS name'),
          /wal|checksum|corrupt|storage exception/i
        )
      } finally {
        await reopened.close().catch(() => {})
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('exposes VERSION and STORAGE_VERSION when available', (t) => {
    if (!assertLadybugOrSkip(t)) return
    assert.equal(LADYBUG_VERSION, '0.24.1')
    assert.equal(typeof LADYBUG_STORAGE_VERSION, 'number')
    assert.ok(LADYBUG_STORAGE_VERSION > 0)
  })

  it('rejects readOnly: true on :memory: stores', (t) => {
    if (!assertLadybugOrSkip(t)) return
    assert.throws(
      () => createGraphStore({ dbPath: ':memory:', bufferPoolMb: 32, readOnly: true }),
      /readOnly/i
    )
  })

  it('applies schema idempotently, has no embedding column, and supports full 6-node/6-edge CRUD + parameterized traversal', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const store = createGraphStore({ dbPath: ':memory:', bufferPoolMb: 32 })
    assert.ok(store, 'Expected store instance')
    try {
      // Idempotent double apply
      await store.applySchema()
      await store.applySchema()

      // Verify Endpoint table columns have no embedding column
      const cols = await store.query("CALL table_info('Endpoint') RETURN name, type")
      const colNames = cols.map((r) => r.name)
      assert.ok(colNames.includes('id'))
      assert.ok(colNames.includes('supply_tier'))
      assert.ok(colNames.includes('authority_score'))
      assert.ok(!colNames.includes('embedding'), 'Endpoint must not contain an embedding column')

      // Insert all 6 node types and 6 relationship types using native parameterized queries
      const injectionName = "Evil'; MATCH (n) DETACH DELETE n; //"
      await store.withWriteBarrier(async (tx) => {
        await tx.exec(
          'CREATE (:Provider {name: $name, domain: $domain, verified: $verified})',
          { name: injectionName, domain: 'example.com', verified: true }
        )
        await tx.exec(
          'CREATE (:Capability {slug: $slug, label: $label})',
          { slug: 'btc-price', label: 'Bitcoin Price' }
        )
        await tx.exec(
          `CREATE (:Endpoint {
            id: $id, name: $name, description: $description, url: $url,
            protocol: $protocol, hostname: $hostname, category: $category,
            health_status: $health_status, price_usd: $price_usd, price_sats: $price_sats,
            featured: $featured, domain_verified: $domain_verified,
            is_template: $is_template, is_demo: $is_demo,
            supply_tier: $supply_tier, authority_score: $authority_score,
            host_fanout_score: $host_fanout_score, updated_at: $updated_at
          })`,
          {
            id: 'ep-1',
            name: 'Primary Price API',
            description: 'Live BTC price',
            url: 'https://api.example.com/v1/price',
            protocol: 'L402',
            hostname: 'api.example.com',
            category: 'finance',
            health_status: 'healthy',
            price_usd: 0.01,
            price_sats: 10,
            featured: true,
            domain_verified: true,
            is_template: false,
            is_demo: false,
            supply_tier: 'verified',
            authority_score: 0.95,
            host_fanout_score: 1.0,
            updated_at: '2026-01-01T00:00:00Z',
          }
        )
        await tx.exec(
          `CREATE (:Endpoint {
            id: $id, name: $name, description: $description, url: $url,
            protocol: $protocol, hostname: $hostname, category: $category,
            health_status: $health_status, price_usd: $price_usd, price_sats: $price_sats,
            featured: $featured, domain_verified: $domain_verified,
            is_template: $is_template, is_demo: $is_demo,
            supply_tier: $supply_tier, authority_score: $authority_score,
            host_fanout_score: $host_fanout_score, updated_at: $updated_at
          })`,
          {
            id: 'ep-2',
            name: 'Fallback Price API',
            description: 'Backup BTC price',
            url: 'https://backup.example.com/v1/price',
            protocol: 'x402',
            hostname: 'backup.example.com',
            category: 'finance',
            health_status: 'healthy',
            price_usd: 0.02,
            price_sats: 20,
            featured: false,
            domain_verified: true,
            is_template: false,
            is_demo: false,
            supply_tier: 'standard',
            authority_score: 0.8,
            host_fanout_score: 1.0,
            updated_at: '2026-01-01T00:00:00Z',
          }
        )
        await tx.exec('CREATE (:Rail {name: $name})', { name: 'lightning' })
        await tx.exec(
          'CREATE (:Host {hostname: $hostname, endpoint_count: $count, template_ratio: $ratio, fanout_score: $fanout, quarantined: $q})',
          { hostname: 'api.example.com', count: 1, ratio: 0.0, fanout: 1.0, q: false }
        )
        await tx.exec(
          `CREATE (:Outcome {
            id: $id, service_id: $service_id, rail: $rail, network: $network,
            route: $route, delivered: $delivered, latency_ms: $latency_ms,
            settled_sats: $settled_sats, charged_usd: $charged_usd,
            loss_sats: $loss_sats, failure_reason: $failure_reason, resolved_at: $resolved_at
          })`,
          {
            id: 101,
            service_id: 'ep-1',
            rail: 'lightning',
            network: 'mainnet',
            route: 'direct',
            delivered: true,
            latency_ms: 120,
            settled_sats: 10,
            charged_usd: 0.01,
            loss_sats: 0,
            failure_reason: '',
            resolved_at: '2026-01-01T00:01:00Z',
          }
        )

        // All 6 relationship tables
        await tx.exec(
          'MATCH (p:Provider {name: $pname}), (e:Endpoint {id: $eid}) CREATE (p)-[:OPERATES]->(e)',
          { pname: injectionName, eid: 'ep-1' }
        )
        await tx.exec(
          'MATCH (e:Endpoint {id: $eid}), (c:Capability {slug: $slug}) CREATE (e)-[:IMPLEMENTS {confidence: $conf, source: $src}]->(c)',
          { eid: 'ep-1', slug: 'btc-price', conf: 0.99, src: 'curated' }
        )
        await tx.exec(
          'MATCH (e:Endpoint {id: $eid}), (r:Rail {name: $rname}) CREATE (e)-[:ACCEPTS {network: $net, asset: $asset, price_usd: $usd, price_sats: $sats}]->(r)',
          { eid: 'ep-1', rname: 'lightning', net: 'mainnet', asset: 'BTC', usd: 0.01, sats: 10 }
        )
        await tx.exec(
          'MATCH (e2:Endpoint {id: $fromId}), (e1:Endpoint {id: $toId}) CREATE (e2)-[:FALLBACK_FOR {capability: $cap, priority: $prio, source: $src}]->(e1)',
          { fromId: 'ep-2', toId: 'ep-1', cap: 'btc-price', prio: 1, src: 'router' }
        )
        await tx.exec(
          'MATCH (e:Endpoint {id: $eid}), (h:Host {hostname: $host}) CREATE (e)-[:HOSTED_ON]->(h)',
          { eid: 'ep-1', host: 'api.example.com' }
        )
        await tx.exec(
          'MATCH (e:Endpoint {id: $eid}), (o:Outcome {id: $oid}) CREATE (e)-[:PROVEN_BY]->(o)',
          { eid: 'ep-1', oid: 101 }
        )
      })

      // Traverse across all 6 relationships with parameterized lookup
      const rows = await store.query(
        `MATCH (p:Provider {name: $pname})-[:OPERATES]->(e:Endpoint)-[imp:IMPLEMENTS]->(c:Capability),
               (e)-[acc:ACCEPTS]->(r:Rail),
               (fb:Endpoint)-[frel:FALLBACK_FOR]->(e),
               (e)-[:HOSTED_ON]->(h:Host),
               (e)-[:PROVEN_BY]->(o:Outcome)
         RETURN p.name AS provider, e.id AS endpoint, c.slug AS cap, imp.confidence AS conf,
                r.name AS rail, acc.price_sats AS sats, fb.id AS fallback_id, frel.priority AS prio,
                h.hostname AS host, o.delivered AS delivered`,
        { pname: injectionName }
      )
      assert.equal(rows.length, 1)
      assert.equal(rows[0].provider, injectionName)
      assert.equal(rows[0].endpoint, 'ep-1')
      assert.equal(rows[0].cap, 'btc-price')
      assert.equal(rows[0].conf, 0.99)
      assert.equal(rows[0].rail, 'lightning')
      assert.equal(rows[0].sats, 10)
      assert.equal(rows[0].fallback_id, 'ep-2')
      assert.equal(rows[0].prio, 1)
      assert.equal(rows[0].host, 'api.example.com')
      assert.equal(rows[0].delivered, true)
    } finally {
      await store.close()
    }
  })
})

describe('foldLog full read-write barrier semantics', () => {
  it('supports tx.query() inside withWriteBarrier without deadlock', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const store = createGraphStore({ dbPath: ':memory:', bufferPoolMb: 32 })
    try {
      await store.applySchema()
      const count = await store.withWriteBarrier(async (tx) => {
        await tx.exec('CREATE (:Rail {name: $name})', { name: 'lightning' })
        const rows = await tx.query('MATCH (r:Rail) RETURN count(r) AS cnt')
        return rows[0].cnt
      })
      assert.equal(count, 1)
    } finally {
      await store.close()
    }
  })

  it('rolls back failed transactional DML batches, skips CHECKPOINT, and does not poison the barrier', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const store = createGraphStore({ dbPath: ':memory:', bufferPoolMb: 32 })
    try {
      await store.applySchema()
      await assert.rejects(
        () => store.withWriteBarrier(async (tx) => {
          await tx.exec('CREATE (:Rail {name: $name})', { name: 'should-rollback' })
          throw new Error('synthetic batch failure')
        }),
        /synthetic batch failure/
      )

      // Rolled back row must not exist
      const afterRollback = await store.query('MATCH (r:Rail) RETURN r.name AS name')
      assert.deepEqual(afterRollback, [])

      // Barrier must still be usable for subsequent writes and reads
      await store.withWriteBarrier(async (tx) => {
        await tx.exec('CREATE (:Rail {name: $name})', { name: 'after-recovery' })
      })
      const afterRecovery = await store.query('MATCH (r:Rail) RETURN r.name AS name')
      assert.deepEqual(afterRecovery, [{ name: 'after-recovery' }])
    } finally {
      await store.close()
    }
  })

  it('drains active readers before writer starts and blocks new readers while writer is queued/active', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const store = createGraphStore({ dbPath: ':memory:', bufferPoolMb: 32 })
    try {
      await store.applySchema()
      await store.withWriteBarrier(async (tx) => {
        await tx.exec('CREATE (:Rail {name: $name})', { name: 'initial' })
      })

      const events = []
      // Fire a read, immediately enqueue a write, and immediately enqueue a second read
      const r1 = store.query('MATCH (r:Rail) RETURN r.name AS name').then((rows) => {
        events.push('r1-done')
        return rows
      })
      const w1 = store.withWriteBarrier(async (tx) => {
        events.push('w1-start')
        await new Promise((r) => setTimeout(r, 25))
        await tx.exec('CREATE (:Rail {name: $name})', { name: 'added' })
        events.push('w1-end')
      })
      const r2 = store.query('MATCH (r:Rail) RETURN r.name AS name ORDER BY r.name').then((rows) => {
        events.push('r2-done')
        return rows
      })

      const [rows1, , rows2] = await Promise.all([r1, w1, r2])
      assert.deepEqual(rows1, [{ name: 'initial' }])
      assert.deepEqual(rows2, [{ name: 'added' }, { name: 'initial' }])
      assert.ok(events.indexOf('r1-done') < events.indexOf('w1-start'), `Expected r1 to drain before w1: ${events}`)
      assert.ok(events.indexOf('w1-end') < events.indexOf('r2-done'), `Expected w1 to finish before r2: ${events}`)
    } finally {
      await store.close()
    }
  })

  it('close() is idempotent and fails fast on subsequent writes, reads, and foldLog()', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const store = createGraphStore({ dbPath: ':memory:', bufferPoolMb: 32 })
    await store.applySchema()
    await store.foldLog()
    await store.close()
    await store.close() // idempotent

    await assert.rejects(() => store.query('MATCH (r:Rail) RETURN r'), /closed/i)
    await assert.rejects(() => store.withWriteBarrier(async () => {}), /closed/i)
    await assert.rejects(() => store.foldLog(), /closed/i)
  })

  it('supports withWriteBarrier({ checkpoint: false }) across batches, rolls back cleanly, and persists after foldLog() + readOnly reopen (#556)', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const dir = makeTempDir('402index-deferred-ckpt-')
    try {
      const dbPath = join(dir, 'graph.lbug')
      const store = createGraphStore({ dbPath, bufferPoolMb: 32, env: { GRAPH_ENABLED: 'true' } })
      try {
        await store.applySchema()

        // Batch 1 without CHECKPOINT -> commits and is immediately readable by store.query()
        await store.withWriteBarrier(async (tx) => {
          await tx.exec('CREATE (:Rail {name: $name})', { name: 'batch-1' })
        }, { checkpoint: false })
        const afterB1 = await store.query('MATCH (r:Rail) RETURN r.name AS name ORDER BY r.name')
        assert.deepEqual(afterB1, [{ name: 'batch-1' }])

        // Failing batch without CHECKPOINT -> rolls back cleanly and does not poison barrier
        await assert.rejects(
          () => store.withWriteBarrier(async (tx) => {
            await tx.exec('CREATE (:Rail {name: $name})', { name: 'batch-rollback' })
            throw new Error('deferred checkpoint rollback')
          }, { checkpoint: false }),
          /deferred checkpoint rollback/
        )
        const afterRollback = await store.query('MATCH (r:Rail) RETURN r.name AS name ORDER BY r.name')
        assert.deepEqual(afterRollback, [{ name: 'batch-1' }])

        // Batch 2 without CHECKPOINT -> commits cleanly after rollback recovery
        await store.withWriteBarrier(async (tx) => {
          await tx.exec('CREATE (:Rail {name: $name})', { name: 'batch-2' })
        }, { checkpoint: false })
        const afterB2 = await store.query('MATCH (r:Rail) RETURN r.name AS name ORDER BY r.name')
        assert.deepEqual(afterB2, [{ name: 'batch-1' }, { name: 'batch-2' }])

        // Deferred checkpoint leaves pending WAL on disk until foldLog() folds it
        assert.equal(existsSync(`${dbPath}.wal`), true, 'Expected non-checkpointed WAL before foldLog()')

        // Single final foldLog() checkpoints all deferred writes durably
        await store.foldLog()
      } finally {
        await store.close()
      }

      // Reopen readOnly: true with bufferPoolMb: 32 and verify durability
      const roStore = createGraphStore({ dbPath, bufferPoolMb: 32, readOnly: true, env: { GRAPH_ENABLED: 'true' } })
      try {
        const persisted = await roStore.query('MATCH (r:Rail) RETURN r.name AS name ORDER BY r.name')
        assert.deepEqual(persisted, [{ name: 'batch-1' }, { name: 'batch-2' }])
      } finally {
        await roStore.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('exposes dedicated uncapped syncQuery() participating in read/write draining without altering readConn timeout (#556)', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const store = createGraphStore({
      dbPath: ':memory:',
      bufferPoolMb: 32,
      queryTimeoutMs: 2500,
      env: { GRAPH_ENABLED: 'true' },
    })
    assert.equal(typeof store.syncQuery, 'function', 'store.syncQuery must be a function')
    try {
      await store.applySchema()
      await store.withWriteBarrier(async (tx) => {
        await tx.exec('CREATE (:Rail {name: $name})', { name: 'sync-init' })
      })

      // Parameterized and non-parameterized syncQuery work and leave readConn queryTimeoutMs unchanged
      const rows = await store.syncQuery('MATCH (r:Rail {name: $name}) RETURN r.name AS name', { name: 'sync-init' })
      assert.deepEqual(rows, [{ name: 'sync-init' }])
      assert.equal(store.queryTimeoutMs, 2500)

      // Participates in read/write draining just like store.query()
      const events = []
      const s1 = store.syncQuery('MATCH (r:Rail) RETURN r.name AS name').then((r) => {
        events.push('s1-done')
        return r
      })
      const w1 = store.withWriteBarrier(async (tx) => {
        events.push('w1-start')
        await new Promise((r) => setTimeout(r, 20))
        await tx.exec('CREATE (:Rail {name: $name})', { name: 'sync-added' })
        events.push('w1-end')
      }, { checkpoint: false })
      const s2 = store.syncQuery('MATCH (r:Rail) RETURN r.name AS name ORDER BY r.name').then((r) => {
        events.push('s2-done')
        return r
      })

      const [r1, , r2] = await Promise.all([s1, w1, s2])
      assert.deepEqual(r1, [{ name: 'sync-init' }])
      assert.deepEqual(r2, [{ name: 'sync-added' }, { name: 'sync-init' }])
      assert.ok(events.indexOf('s1-done') < events.indexOf('w1-start'), `Expected s1 to drain before w1: ${events}`)
      assert.ok(events.indexOf('w1-end') < events.indexOf('s2-done'), `Expected w1 to finish before s2: ${events}`)

      // Prepared cache invalidation on applySchema() keeps syncQuery working
      await store.applySchema()
      const postDdl = await store.syncQuery('MATCH (r:Rail {name: $name}) RETURN r.name AS name', { name: 'sync-added' })
      assert.deepEqual(postDdl, [{ name: 'sync-added' }])
    } finally {
      await store.close()
    }

    // Fails fast after close()
    await assert.rejects(() => store.syncQuery('MATCH (r:Rail) RETURN r'), /closed/i)
  })
})

describe('on-disk persistence, readOnly reopen, and rebuildGraphStore safety', () => {
  const tempDirs = []
  after(() => {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('persists writes across close() and readOnly: true reopen, and rejects writes/foldLog on readOnly store', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const dir = makeTempDir()
    tempDirs.push(dir)
    const dbPath = join(dir, 'nested', 'graph.lbug')

    const rwStore = createGraphStore({ dbPath, bufferPoolMb: 32, readOnly: false })
    try {
      await rwStore.applySchema()
      await rwStore.withWriteBarrier(async (tx) => {
        await tx.exec('CREATE (:Rail {name: $name})', { name: 'persisted-rail' })
      })
      await rwStore.foldLog()
    } finally {
      await rwStore.close()
    }

    const roStore = createGraphStore({ dbPath, bufferPoolMb: 32, readOnly: true })
    try {
      const rows = await roStore.query('MATCH (r:Rail) RETURN r.name AS name')
      assert.deepEqual(rows, [{ name: 'persisted-rail' }])

      await assert.rejects(() => roStore.withWriteBarrier(async () => {}), /read.?only/i)
      await assert.rejects(() => roStore.foldLog(), /read.?only/i)
    } finally {
      await roStore.close()
    }
  })

  it('readOnly store closes cleanly without syncQuery() and also supports lazy syncQuery() (#575)', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const dir = makeTempDir('402index-ro-lazy-sync-')
    tempDirs.push(dir)
    const dbPath = join(dir, 'graph.lbug')

    const rwStore = createGraphStore({ dbPath, bufferPoolMb: 64, readOnly: false, env: { GRAPH_ENABLED: 'true' } })
    try {
      await rwStore.applySchema()
      await rwStore.withWriteBarrier(async (tx) => {
        await tx.exec('CREATE (:Rail {name: $name})', { name: 'lazy-sync-rail' })
      })
    } finally {
      await rwStore.close()
    }

    // 1. Open readOnly, query via readConn only (never calling syncQuery), close cleanly
    const roNoSync = createGraphStore({ dbPath, bufferPoolMb: 64, readOnly: true, env: { GRAPH_ENABLED: 'true' } })
    try {
      assert.equal(roNoSync.maxConcurrentReaders, 1)
      assert.equal(roNoSync.syncReadThreads, 1)
      const rows = await roNoSync.query('MATCH (r:Rail {name: $name}) RETURN r.name AS name', { name: 'lazy-sync-rail' })
      assert.deepEqual(rows, [{ name: 'lazy-sync-rail' }])
    } finally {
      await roNoSync.close()
    }
    assert.equal(roNoSync.closed, true)

    // 2. Open readOnly, invoke syncQuery() lazily (concurrently and parameterized), and close cleanly
    const roWithSync = createGraphStore({ dbPath, bufferPoolMb: 64, readOnly: true, env: { GRAPH_ENABLED: 'true' } })
    try {
      const results = await Promise.all([
        roWithSync.syncQuery('MATCH (r:Rail {name: $name}) RETURN r.name AS name', { name: 'lazy-sync-rail' }),
        roWithSync.syncQuery('MATCH (r:Rail) RETURN r.name AS name'),
      ])
      assert.deepEqual(results[0], [{ name: 'lazy-sync-rail' }])
      assert.deepEqual(results[1], [{ name: 'lazy-sync-rail' }])
    } finally {
      await roWithSync.close()
    }
    assert.equal(roWithSync.closed, true)
    await assert.rejects(() => roWithSync.syncQuery('MATCH (r:Rail) RETURN r'), /closed/i)
  })

  it('rebuildGraphStore closes active handles, deletes primary + sidecars, and returns a clean schema-applied store', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const dir = makeTempDir()
    tempDirs.push(dir)
    const dbPath = join(dir, 'graph.lbug')

    const initial = createGraphStore({ dbPath, bufferPoolMb: 32 })
    await initial.applySchema()
    await initial.withWriteBarrier(async (tx) => {
      await tx.exec('CREATE (:Rail {name: $name})', { name: 'stale-rail' })
    })

    // Plant synthetic sidecar files to confirm rebuildGraphStore removes all of them
    const sidecars = ['.wal', '.shadow', '.tmp', '.lock'].map((s) => `${dbPath}${s}`)
    for (const sc of sidecars) {
      if (!existsSync(sc)) writeFileSync(sc, 'stale-sidecar')
    }

    const rebuilt = await rebuildGraphStore(dbPath, { bufferPoolMb: 32 })
    try {
      assert.ok(rebuilt, 'rebuildGraphStore must return a fresh store')
      // Active handle was closed
      await assert.rejects(() => initial.query('MATCH (r:Rail) RETURN r'), /closed/i)
      // Stale data is gone and schema is applied
      const rows = await rebuilt.query('MATCH (r:Rail) RETURN r.name AS name')
      assert.deepEqual(rows, [])
      // Sidecars planted earlier (.shadow, .tmp) must be gone
      assert.equal(existsSync(`${dbPath}.shadow`), false)
      assert.equal(existsSync(`${dbPath}.tmp`), false)
    } finally {
      await rebuilt.close()
    }
  })

  it('rebuildGraphStore works for :memory: without touching disk and rejects readOnly: true', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    await assert.rejects(
      () => rebuildGraphStore(':memory:', { bufferPoolMb: 32, readOnly: true }),
      /readOnly/i
    )
    const mem = await rebuildGraphStore(':memory:', { bufferPoolMb: 32 })
    try {
      assert.ok(mem)
      const rows = await mem.query('MATCH (r:Rail) RETURN r')
      assert.deepEqual(rows, [])
    } finally {
      await mem.close()
    }
  })

  it('rebuildGraphStore refuses unsafe paths, *.db paths, and directories containing *.db files', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const dir = makeTempDir()
    tempDirs.push(dir)

    await assert.rejects(() => rebuildGraphStore('/', { bufferPoolMb: 32 }), /unsafe|refus/i)
    await assert.rejects(() => rebuildGraphStore('/data', { bufferPoolMb: 32 }), /unsafe|refus/i)
    await assert.rejects(() => rebuildGraphStore(process.cwd(), { bufferPoolMb: 32 }), /unsafe|refus/i)

    const sqliteFile = join(dir, '402index.db')
    writeFileSync(sqliteFile, 'sqlite-sentinel')
    await assert.rejects(() => rebuildGraphStore(sqliteFile, { bufferPoolMb: 32 }), /unsafe|refus|\.db/i)
    assert.equal(readFileSync(sqliteFile, 'utf8'), 'sqlite-sentinel')

    const mixedDir = join(dir, 'mixed-dir')
    mkdirSync(mixedDir, { recursive: true })
    const innerDb = join(mixedDir, 'keep.db')
    writeFileSync(innerDb, 'do-not-delete')
    await assert.rejects(() => rebuildGraphStore(mixedDir, { bufferPoolMb: 32 }), /unsafe|refus|non-ladybug|\.db/i)
    assert.equal(readFileSync(innerDb, 'utf8'), 'do-not-delete')
  })

  it('rebuildGraphStore removes all static + pk_validator sidecars while preserving decoys, SQLite files, and symlinks (#580)', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const dir = makeTempDir('402index-sidecars-580-')
    const externalDir = makeTempDir('402index-external-580-')
    tempDirs.push(dir, externalDir)
    const dbPath = join(dir, 'graph.lbug')
    const env = { GRAPH_ENABLED: 'true' }

    const initial = createGraphStore({ dbPath, bufferPoolMb: 32, env })
    await initial.applySchema()
    await initial.withWriteBarrier(async (tx) => {
      await tx.exec('CREATE (:Rail {name: $name})', { name: 'stale-580' })
    })

    // Plant all static sidecars and dynamic pk_validator regular files
    const staticSuffixes = [
      '.wal',
      '.wal.checkpoint',
      '.shadow',
      '.tmp',
      '.lock',
      '.pinned.tmp',
      '.checkpoint.intent.lock',
      '.checkpoint.apply.lock',
    ]
    for (const suffix of staticSuffixes) {
      writeFileSync(`${dbPath}${suffix}`, `stale-${suffix}`)
    }
    const pkValidatorFiles = [
      join(dir, 'graph.lbug.pk_validator.1.tmp'),
      join(dir, 'graph.lbug.pk_validator.abc_2-z.tmp'),
    ]
    for (const f of pkValidatorFiles) {
      writeFileSync(f, 'stale-pk-validator')
    }

    // Plant decoys and an external symlink that must all remain intact
    const decoys = [
      { path: join(dir, 'other.lbug.pinned.tmp'), content: 'other-pinned' },
      { path: join(dir, 'graph.lbug.pk_validator.1.tmp.bak'), content: 'validator-bak' },
      { path: join(dir, 'graphXlbug.pk_validator.1.tmp'), content: 'dot-not-wildcard' },
      { path: join(dir, '402index.db'), content: 'sqlite-data' },
    ]
    for (const d of decoys) {
      writeFileSync(d.path, d.content)
    }
    const externalTarget = join(externalDir, 'keep-external.txt')
    writeFileSync(externalTarget, 'external-sentinel')
    const validatorSymlink = join(dir, 'graph.lbug.pk_validator.2.tmp')
    symlinkSync(externalTarget, validatorSymlink)

    const rebuilt = await rebuildGraphStore(dbPath, { bufferPoolMb: 32, env })
    try {
      assert.ok(rebuilt, 'rebuildGraphStore must return a fresh store')
      const rows = await rebuilt.query('MATCH (r:Rail) RETURN r.name AS name')
      assert.deepEqual(rows, [])
    } finally {
      await rebuilt.close()
    }

    // Every planted static sidecar and matching regular pk_validator file must be removed
    for (const suffix of staticSuffixes) {
      assert.equal(existsSync(`${dbPath}${suffix}`), false, `Expected sidecar ${suffix} to be deleted`)
    }
    for (const f of pkValidatorFiles) {
      assert.equal(existsSync(f), false, `Expected pk_validator file ${f} to be deleted`)
    }

    // Every decoy and symlink (plus external target) must remain untouched
    for (const d of decoys) {
      assert.equal(readFileSync(d.path, 'utf8'), d.content, `Expected decoy ${d.path} to remain intact`)
    }
    assert.equal(lstatSync(validatorSymlink).isSymbolicLink(), true, 'Expected pk_validator symlink to remain intact')
    assert.equal(readFileSync(externalTarget, 'utf8'), 'external-sentinel', 'Expected external symlink target to remain intact')
  })

  it('rebuildGraphStore allows wal.checkpoint entries in directory-mode stores while still rejecting non-Ladybug files (#580)', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const dir = makeTempDir('402index-dirmode-580-')
    tempDirs.push(dir)
    const env = { GRAPH_ENABLED: 'true' }

    const validDirStore = join(dir, 'dir-store.lbug')
    mkdirSync(validDirStore, { recursive: true })
    writeFileSync(join(validDirStore, 'data.kz'), 'kz')
    writeFileSync(join(validDirStore, 'wal.checkpoint'), 'wal-ckpt')
    writeFileSync(join(validDirStore, 'graph.lbug.wal.checkpoint'), 'lbug-wal-ckpt')
    writeFileSync(join(validDirStore, 'extra.wal.checkpoint'), 'extra-wal-ckpt')
    writeFileSync(join(validDirStore, 'graph.lbug.pinned.tmp'), 'pinned')
    writeFileSync(join(validDirStore, 'graph.lbug.checkpoint.intent.lock'), 'intent')
    writeFileSync(join(validDirStore, 'graph.lbug.checkpoint.apply.lock'), 'apply')

    const rebuilt = await rebuildGraphStore(validDirStore, { bufferPoolMb: 32, env })
    try {
      assert.ok(rebuilt, 'rebuildGraphStore must allow directory-mode wal.checkpoint entries')
      const rows = await rebuilt.query('MATCH (r:Rail) RETURN r.name AS name')
      assert.deepEqual(rows, [])
    } finally {
      await rebuilt.close()
    }

    const unsafeDir = join(dir, 'unsafe-dir.lbug')
    mkdirSync(unsafeDir, { recursive: true })
    writeFileSync(join(unsafeDir, 'wal.checkpoint'), 'wal-ckpt')
    writeFileSync(join(unsafeDir, 'wal.checkpoint.bak'), 'do-not-delete')
    await assert.rejects(() => rebuildGraphStore(unsafeDir, { bufferPoolMb: 32, env }), /unsafe|refus|non-ladybug/i)
    assert.equal(readFileSync(join(unsafeDir, 'wal.checkpoint.bak'), 'utf8'), 'do-not-delete')
  })

  it('rebuildGraphStore succeeds when the parent directory does not yet exist (#580)', async (t) => {
    if (!assertLadybugOrSkip(t)) return
    const dir = makeTempDir('402index-missing-parent-580-')
    tempDirs.push(dir)
    const env = { GRAPH_ENABLED: 'true' }
    const targetPath = join(dir, 'does-not-exist', 'nested', 'graph.lbug')

    assert.equal(existsSync(dirname(targetPath)), false)
    const rebuilt = await rebuildGraphStore(targetPath, { bufferPoolMb: 32, env })
    try {
      assert.ok(rebuilt, 'rebuildGraphStore must create missing parent directory and return fresh store')
      const rows = await rebuilt.query('MATCH (r:Rail) RETURN r.name AS name')
      assert.deepEqual(rows, [])
    } finally {
      await rebuilt.close()
    }
  })
})

describe('degraded fallback and zero src/db.js coupling (child-process isolation)', () => {
  function runIsolated(extraEnv, script) {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: ROOT,
      env: { ...process.env, ...extraEnv },
      encoding: 'utf8',
    })
    return JSON.parse(out.trim())
  }

  for (const [label, env, expectAvailableFalse] of [
    ['GRAPH_ENABLED unset', { GRAPH_ENABLED: '' }, false],
    ['GRAPH_ENABLED=false', { GRAPH_ENABLED: 'false' }, false],
    ['GRAPH_ENABLED=0', { GRAPH_ENABLED: '0' }, false],
    ['DISABLE_LADYBUG=1', { DISABLE_LADYBUG: '1', GRAPH_ENABLED: 'true' }, true],
    ['FORCE_LADYBUG_FAIL=1', { FORCE_LADYBUG_FAIL: '1', GRAPH_ENABLED: 'true' }, true],
  ]) {
    it(`degrades cleanly under ${label} without touching filesystem`, () => {
      const dir = makeTempDir('402index-degraded-')
      const missingSubdir = join(dir, 'should-not-be-created', 'graph.lbug')
      try {
        const res = runIsolated(env, `
          import * as lb from './src/graph/ladybug.js';
          const store = lb.createGraphStore({ dbPath: ${JSON.stringify(missingSubdir)}, bufferPoolMb: 32 });
          const rebuilt = await lb.rebuildGraphStore(${JSON.stringify(missingSubdir)}, { bufferPoolMb: 32 });
          console.log(JSON.stringify({
            available: lb.LADYBUG_AVAILABLE,
            version: lb.LADYBUG_VERSION,
            storageVersion: lb.LADYBUG_STORAGE_VERSION,
            store,
            rebuilt,
          }));
        `)
        if (expectAvailableFalse) {
          assert.equal(res.available, false)
          assert.equal(res.version, null)
          assert.equal(res.storageVersion, null)
        }
        assert.equal(res.store, null)
        assert.equal(res.rebuilt, null)
        assert.equal(existsSync(dirname(missingSubdir)), false, 'Must not create parent dir when disabled/unavailable')
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })
  }

  it('importing src/graph/ladybug.js does not boot src/db.js or create SQLite files', () => {
    const dir = makeTempDir('402index-nodb-')
    const sentinelDb = join(dir, 'never-create', '402index.db')
    try {
      const res = runIsolated({ DB_PATH: sentinelDb, DISABLE_LADYBUG: '1' }, `
        import * as lb from './src/graph/ladybug.js';
        console.log(JSON.stringify({ available: lb.LADYBUG_AVAILABLE }));
      `)
      assert.equal(res.available, false)
      assert.equal(existsSync(dirname(sentinelDb)), false, 'Importing ladybug.js must not boot src/db.js')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
