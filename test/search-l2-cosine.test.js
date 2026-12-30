import { describe, it, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'module'
import Database from 'better-sqlite3'

// Guard against touching data/402index.db if invoked directly via `node --test`
if (!process.env.DB_PATH) process.env.DB_PATH = ':memory:'

const originalFetch = globalThis.fetch
const originalApiKey = process.env.OPENAI_API_KEY

const DIMS = 1536

let db, SQLITE_VEC_AVAILABLE, ensureVecIndex, syncVecEmbedding, deleteVecEmbedding
let queryServicesHybrid, API_COLUMNS
let l2DistanceToCosineSimilarity
let resetQueryEmbeddingCache

function makeUnitQueryVector() {
  const v = new Float32Array(DIMS)
  v[0] = 1
  return v
}

function makeUnitVectorWithCosine(cos) {
  const v = new Float32Array(DIMS)
  v[0] = cos
  const sin = Math.sqrt(Math.max(0, 1 - cos * cos))
  v[1] = sin
  return v
}

function makeNaNVector() {
  const v = new Float32Array(DIMS)
  v[0] = NaN
  return v
}

function stubEmbedQuery(vec) {
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      data: [{ embedding: Array.from(vec) }],
      model: 'text-embedding-3-small',
      usage: { prompt_tokens: 5, total_tokens: 5 },
    }),
  })
}

function insertService(id, name, opts = {}) {
  const description = opts.description ?? `${name} description`
  const protocol = opts.protocol ?? 'x402'
  const health = opts.health_status ?? 'healthy'
  const featured = opts.featured ?? 0
  const domainVerified = opts.domain_verified ?? 0
  const category = opts.category ?? 'ai'
  db.prepare(`
    INSERT OR REPLACE INTO services (
      id, name, description, url, protocol, source, health_status, status,
      featured, domain_verified, category, hostname, registered_at, updated_at
    )
    VALUES (
      ?, ?, ?, ?, ?, 'test', ?, 'active',
      ?, ?, ?, 'test.example.com', datetime('now'), datetime('now')
    )
  `).run(id, name, description, `https://${id}.example.com/api`, protocol, health, featured, domainVerified, category)
}

function cleanupServiceIds(ids) {
  for (const id of ids) {
    deleteVecEmbedding(id, db)
    db.prepare('DELETE FROM services WHERE id = ?').run(id)
  }
}

before(async () => {
  process.env.OPENAI_API_KEY = 'test-openai-key'

  const dbMod = await import('../src/db.js')
  db = dbMod.default
  SQLITE_VEC_AVAILABLE = dbMod.SQLITE_VEC_AVAILABLE
  ensureVecIndex = dbMod.ensureVecIndex
  syncVecEmbedding = dbMod.syncVecEmbedding
  deleteVecEmbedding = dbMod.deleteVecEmbedding

  ;({ resetQueryEmbeddingCache } = await import('../src/services/embeddings.js'))

  const queries = await import('../src/queries/services.js')
  queryServicesHybrid = queries.queryServicesHybrid
  API_COLUMNS = queries.API_COLUMNS
  l2DistanceToCosineSimilarity = queries.l2DistanceToCosineSimilarity

  if (SQLITE_VEC_AVAILABLE) {
    assert.equal(ensureVecIndex(db), true, 'ensureVecIndex(db) should succeed')
  }
})

beforeEach(() => {
  globalThis.fetch = originalFetch
  resetQueryEmbeddingCache()
})

after(() => {
  globalThis.fetch = originalFetch
  resetQueryEmbeddingCache()
  if (originalApiKey === undefined) {
    delete process.env.OPENAI_API_KEY
  } else {
    process.env.OPENAI_API_KEY = originalApiKey
  }
})

describe('l2DistanceToCosineSimilarity unit contract (#369)', () => {
  it('converts valid unit-vector L2 distances to cosine similarity clamped to [-1, 1]', () => {
    assert.equal(typeof l2DistanceToCosineSimilarity, 'function', 'l2DistanceToCosineSimilarity must be exported')
    assert.equal(l2DistanceToCosineSimilarity(0), 1)
    assert.equal(l2DistanceToCosineSimilarity(-0), 1)
    assert.ok(
      Math.abs(l2DistanceToCosineSimilarity(Math.sqrt(0.4)) - 0.8) < 1e-12,
      `expected ~0.8 for sqrt(0.4), got ${l2DistanceToCosineSimilarity(Math.sqrt(0.4))}`,
    )
    assert.equal(l2DistanceToCosineSimilarity(1), 0.5)
    assert.ok(
      Math.abs(l2DistanceToCosineSimilarity(Math.SQRT2) - 0) < 1e-12,
      `expected ~0 for SQRT2, got ${l2DistanceToCosineSimilarity(Math.SQRT2)}`,
    )
    assert.equal(l2DistanceToCosineSimilarity(2), -1)
    assert.equal(l2DistanceToCosineSimilarity(3), -1)
  })

  it('fails closed to -1 for non-number, non-finite, and negative inputs', () => {
    assert.equal(typeof l2DistanceToCosineSimilarity, 'function', 'l2DistanceToCosineSimilarity must be exported')
    const invalidInputs = [null, undefined, '', '0', NaN, -0.5, -Infinity, +Infinity]
    for (const bad of invalidInputs) {
      assert.strictEqual(
        l2DistanceToCosineSimilarity(bad),
        -1,
        `expected -1 for invalid input ${String(bad)}, got ${l2DistanceToCosineSimilarity(bad)}`,
      )
    }
  })
})

describe('real :memory: sqlite-vec L2 distance to cosine accuracy (#369)', () => {
  it('maps real vec0 L2 distances within 1e-3 of true cosine for cosines [1.0, 0.8, 0.5, 0.0, -0.5, -1.0]', (t) => {
    if (!SQLITE_VEC_AVAILABLE) {
      t.skip('sqlite-vec not available in this environment')
      return
    }
    assert.equal(typeof l2DistanceToCosineSimilarity, 'function', 'l2DistanceToCosineSimilarity must be exported')

    const fresh = new Database(':memory:')
    try {
      const require = createRequire(import.meta.url)
      const sqliteVec = require('sqlite-vec')
      sqliteVec.load(fresh)
      assert.equal(ensureVecIndex(fresh), true, 'ensureVecIndex(fresh) should succeed')

      const cases = [
        { id: 'cos-1.0', expectedCos: 1.0 },
        { id: 'cos-0.8', expectedCos: 0.8 },
        { id: 'cos-0.5', expectedCos: 0.5 },
        { id: 'cos-0.0', expectedCos: 0.0 },
        { id: 'cos--0.5', expectedCos: -0.5 },
        { id: 'cos--1.0', expectedCos: -1.0 },
      ]

      for (const { id, expectedCos } of cases) {
        const vec = makeUnitVectorWithCosine(expectedCos)
        assert.equal(syncVecEmbedding(id, Buffer.from(vec.buffer), fresh), true)
      }

      const queryVec = makeUnitQueryVector()
      const rows = fresh.prepare(
        'SELECT service_id, distance FROM vec_service_embeddings WHERE embedding MATCH ? ORDER BY distance LIMIT 10',
      ).all(Buffer.from(queryVec.buffer))

      assert.equal(rows.length, cases.length, `expected ${cases.length} vec0 rows, got ${rows.length}`)
      const expectedById = new Map(cases.map(c => [c.id, c.expectedCos]))
      for (const row of rows) {
        const expectedCos = expectedById.get(row.service_id)
        const computed = l2DistanceToCosineSimilarity(row.distance)
        assert.ok(
          Math.abs(computed - expectedCos) < 1e-3,
          `${row.service_id}: expected cosine ${expectedCos}, got ${computed} (raw L2 distance=${row.distance})`,
        )
      }
    } finally {
      fresh.close()
    }
  })
})

describe('queryServicesHybrid end-to-end L2-to-cosine behavior (#369)', () => {
  it('ranks same-tier embedded service (cos = 0.35) ahead of alphabetically earlier unembedded service (?? 0 boundary)', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) {
      t.skip('sqlite-vec not available in this environment')
      return
    }

    const ids = ['l2cos-embedded', 'l2cos-unembedded']
    insertService('l2cos-embedded', 'Zeta Match', {
      description: 'Shared l2cosprobe service description',
      protocol: 'x402',
      category: 'ai',
      featured: 0,
      domain_verified: 0,
      health_status: 'healthy',
    })
    insertService('l2cos-unembedded', 'Alpha Match', {
      description: 'Shared l2cosprobe service description',
      protocol: 'x402',
      category: 'ai',
      featured: 0,
      domain_verified: 0,
      health_status: 'healthy',
    })

    const embVec = makeUnitVectorWithCosine(0.35)
    assert.equal(syncVecEmbedding('l2cos-embedded', Buffer.from(embVec.buffer), db), true)

    try {
      const queryVec = makeUnitQueryVector()
      stubEmbedQuery(queryVec)

      const res = await queryServicesHybrid(db, { q: 'l2cosprobe', rawLimit: 10 }, API_COLUMNS)
      assert.equal(res.degradedReason, null)
      const returnedIds = res.services.map(s => s.id)
      const embeddedIdx = returnedIds.indexOf('l2cos-embedded')
      const unembeddedIdx = returnedIds.indexOf('l2cos-unembedded')
      assert.ok(embeddedIdx >= 0 && unembeddedIdx >= 0, `expected both services, got ${returnedIds.join(', ')}`)
      assert.ok(
        embeddedIdx < unembeddedIdx,
        `l2cos-embedded (cos=0.35) must rank ahead of l2cos-unembedded (fallback 0), got order: ${returnedIds.join(', ')}`,
      )

      // Also verify with a filter active (protocol=x402)
      resetQueryEmbeddingCache()
      stubEmbedQuery(queryVec)
      const filteredRes = await queryServicesHybrid(
        db,
        { q: 'l2cosprobe', protocol: 'x402', rawLimit: 10 },
        API_COLUMNS,
      )
      assert.equal(filteredRes.degradedReason, null)
      const filteredIds = filteredRes.services.map(s => s.id)
      const fEmbIdx = filteredIds.indexOf('l2cos-embedded')
      const fUnembIdx = filteredIds.indexOf('l2cos-unembedded')
      assert.ok(fEmbIdx >= 0 && fUnembIdx >= 0, `expected both filtered services, got ${filteredIds.join(', ')}`)
      assert.ok(
        fEmbIdx < fUnembIdx,
        `l2cos-embedded must rank ahead of l2cos-unembedded with protocol=x402, got order: ${filteredIds.join(', ')}`,
      )
    } finally {
      cleanupServiceIds(ids)
    }
  })

  it('excludes corrupt NaN-vector rows (distance: null) and ranks valid semantic neighbor first', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) {
      t.skip('sqlite-vec not available in this environment')
      return
    }

    const ids = ['l2cos-nan', 'l2cos-valid']
    insertService('l2cos-nan', 'Corrupt Vector Service', {
      description: 'Unrelated text with corrupt embedding',
    })
    insertService('l2cos-valid', 'Valid Vector Service', {
      description: 'Unrelated text with valid embedding',
    })

    const nanVec = makeNaNVector()
    const validVec = makeUnitVectorWithCosine(0.8)
    assert.equal(syncVecEmbedding('l2cos-nan', Buffer.from(nanVec.buffer), db), true)
    assert.equal(syncVecEmbedding('l2cos-valid', Buffer.from(validVec.buffer), db), true)

    try {
      stubEmbedQuery(makeUnitQueryVector())
      const res = await queryServicesHybrid(db, { q: 'l2cosnanprobe', rawLimit: 10 }, API_COLUMNS)
      assert.equal(res.degradedReason, null)
      const returnedIds = res.services.map(s => s.id)
      assert.ok(
        !returnedIds.includes('l2cos-nan'),
        `corrupt NaN-vector service must be excluded from results, got: ${returnedIds.join(', ')}`,
      )
      assert.equal(
        res.services[0]?.id,
        'l2cos-valid',
        `expected l2cos-valid at index 0, got ${res.services[0]?.id}`,
      )
    } finally {
      cleanupServiceIds(ids)
    }
  })

  it('reports semantic_cap=true when raw KNN returns K rows including a skipped corrupt NaN row', async (t) => {
    if (!SQLITE_VEC_AVAILABLE) {
      t.skip('sqlite-vec not available in this environment')
      return
    }

    const ids = ['l2cos-cap-nan']
    insertService('l2cos-cap-nan', 'Cap Corrupt Service', {
      description: 'No lexical overlap here',
    })
    assert.equal(syncVecEmbedding('l2cos-cap-nan', Buffer.from(makeNaNVector().buffer), db), true)

    const validVec = makeUnitVectorWithCosine(0.75)
    for (let i = 0; i < 49; i++) {
      const id = `l2cos-cap-valid-${i}`
      ids.push(id)
      insertService(id, `Cap Valid Service ${i}`, {
        description: 'No lexical overlap here',
      })
      assert.equal(syncVecEmbedding(id, Buffer.from(validVec.buffer), db), true)
    }

    try {
      stubEmbedQuery(makeUnitQueryVector())
      const res = await queryServicesHybrid(db, { q: 'l2coscapprobe', rawLimit: 50 }, API_COLUMNS)
      assert.equal(res.degradedReason, null)
      assert.equal(res.semantic_cap, true, 'semantic_cap must be true when raw KNN returns K=50 rows')
      const returnedIds = res.services.map(s => s.id)
      assert.ok(
        !returnedIds.includes('l2cos-cap-nan'),
        'corrupt NaN-vector service must be absent from result.services',
      )
      assert.equal(res.services.length, 49, `expected 49 valid services returned, got ${res.services.length}`)
    } finally {
      cleanupServiceIds(ids)
    }
  })
})
