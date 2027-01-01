import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  VEC_DIMS,
  BIT_BYTES,
  INT8_BYTES,
  K_OVERSAMPLE,
  STAGE2_BATCH,
  HAMMING_CHUNK,
  quantizeVector,
  hammingScanJs,
  dotInt8BatchJs,
  createVecEngine,
  searchTwoStage,
} from '../src/services/vec-wasm-simd.js'

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function randomGaussian(rng) {
  const u1 = Math.max(1e-12, rng())
  const u2 = rng()
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2)
}

function randomUnitVec(rng, dims = VEC_DIMS) {
  const v = new Float32Array(dims)
  let sumSq = 0
  for (let i = 0; i < dims; i++) {
    const x = randomGaussian(rng)
    v[i] = x
    sumSq += x * x
  }
  const inv = 1 / Math.sqrt(sumSq)
  for (let i = 0; i < dims; i++) v[i] *= inv
  return v
}

function exactCosine(a, b) {
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb)
  return denom === 0 ? 0 : dot / denom
}

describe('vec-wasm-simd kernel & quantization (#570)', () => {
  it('matches pure-JS reference bit-for-bit on Hamming distances and signed int8 dot products', () => {
    const rng = mulberry32(0x4021536)
    const engine = createVecEngine({ initialCapacity: 64 })
    assert.equal(engine.engine, 'wasm-simd', 'Node 22 must instantiate WASM SIMD128 engine')

    const N = 40
    const int8Table = new Int8Array(N * INT8_BYTES)
    const bitTable = engine.ensureCapacity(N)

    // Craft diverse edge-case vectors:
    // 0: zero vector
    // 1: all negative equal (-1)
    // 2: all positive equal (+1)
    // 3: alternating +127 / -127 extreme after quantization
    // 4..39: random Gaussian vectors
    const rawVecs = []
    rawVecs.push(new Float32Array(VEC_DIMS)) // zero
    rawVecs.push(new Float32Array(VEC_DIMS).fill(-1))
    rawVecs.push(new Float32Array(VEC_DIMS).fill(1))
    const alt = new Float32Array(VEC_DIMS)
    for (let i = 0; i < VEC_DIMS; i++) alt[i] = i % 2 === 0 ? 100 : -100
    rawVecs.push(alt)
    for (let i = 4; i < N; i++) rawVecs.push(randomUnitVec(rng))

    for (let i = 0; i < N; i++) {
      const q = quantizeVector(rawVecs[i])
      assert.ok(q, `vector ${i} should quantize cleanly`)
      bitTable.set(q.bit, i * BIT_BYTES)
      int8Table.set(q.int8, i * INT8_BYTES)
    }

    // Force an extreme ±127 raw int8 row directly to test SIMD signed saturation/overflow safety
    for (let d = 0; d < VEC_DIMS; d++) {
      int8Table[3 * INT8_BYTES + d] = d % 2 === 0 ? 127 : -127
    }

    const queries = [
      new Float32Array(VEC_DIMS), // zero
      new Float32Array(VEC_DIMS).fill(-1),
      new Float32Array(VEC_DIMS).fill(1),
      alt,
      randomUnitVec(rng),
      randomUnitVec(rng),
    ]

    const jsHammingOut = new Int32Array(N)
    const jsDotOut = new Int32Array(N)
    const candSlots = new Int32Array(N)
    for (let i = 0; i < N; i++) candSlots[i] = i

    for (const qRaw of queries) {
      const q = quantizeVector(qRaw)
      engine.setQuery(q.bit, q.int8)

      const wasmHamming = engine.hammingScan(0, N)
      hammingScanJs(q.bit, bitTable, 0, N, jsHammingOut)
      for (let i = 0; i < N; i++) {
        assert.equal(wasmHamming[i], jsHammingOut[i], `Hamming mismatch at index ${i}`)
        assert.ok(wasmHamming[i] >= 0 && wasmHamming[i] <= VEC_DIMS)
      }

      const wasmDot = engine.dotInt8Batch(int8Table, candSlots, N)
      const candPack = new Int8Array(N * INT8_BYTES)
      for (let i = 0; i < N; i++) {
        candPack.set(int8Table.subarray(i * INT8_BYTES, (i + 1) * INT8_BYTES), i * INT8_BYTES)
      }
      dotInt8BatchJs(q.int8, candPack, N, jsDotOut)
      for (let i = 0; i < N; i++) {
        assert.equal(wasmDot[i], jsDotOut[i], `int8 dot mismatch at index ${i}`)
      }
    }

    // Explicit extreme ±127 × ±127 dot product test (max possible = 1536 * 127 * 127 = 24,774,144)
    const maxPos = new Int8Array(VEC_DIMS).fill(127)
    const maxNeg = new Int8Array(VEC_DIMS).fill(-127)
    const maxBit = new Uint8Array(BIT_BYTES).fill(0xFF)
    engine.setQuery(maxBit, maxPos)
    const extTable = new Int8Array(2 * INT8_BYTES)
    extTable.set(maxPos, 0)
    extTable.set(maxNeg, INT8_BYTES)
    const extDots = engine.dotInt8Batch(extTable, new Int32Array([0, 1]), 2)
    assert.equal(extDots[0], VEC_DIMS * 127 * 127)
    assert.equal(extDots[1], -VEC_DIMS * 127 * 127)
  })

  it('rejects NaN, Infinity, and wrong-length vectors; normalizes non-unit vectors; clamps cosines to [-1, 1]', () => {
    assert.equal(quantizeVector(new Float32Array(100)), null)
    assert.equal(quantizeVector(null), null)

    const withNaN = new Float32Array(VEC_DIMS)
    withNaN[42] = Number.NaN
    assert.equal(quantizeVector(withNaN), null)

    const withInf = new Float32Array(VEC_DIMS)
    withInf[7] = Number.POSITIVE_INFINITY
    assert.equal(quantizeVector(withInf), null)

    const withNegInf = new Float32Array(VEC_DIMS)
    withNegInf[9] = Number.NEGATIVE_INFINITY
    assert.equal(quantizeVector(withNegInf), null)

    // Non-unit vector scaled by 500x must quantize identically to its unit-normalized counterpart
    const rng = mulberry32(99)
    const unit = randomUnitVec(rng)
    const scaled = new Float32Array(VEC_DIMS)
    for (let i = 0; i < VEC_DIMS; i++) scaled[i] = unit[i] * 500

    const qUnit = quantizeVector(unit)
    const qScaled = quantizeVector(scaled)
    assert.deepEqual(qScaled.bit, qUnit.bit)
    assert.deepEqual(qScaled.int8, qUnit.int8)
    assert.ok(Math.abs(qScaled.scale - qUnit.scale) < 1e-6)

    // All quantized int8 values must be clamped to [-127, 127]
    for (let i = 0; i < VEC_DIMS; i++) {
      assert.ok(qUnit.int8[i] >= -127 && qUnit.int8[i] <= 127)
    }

    // Cosine clamping to [-1, 1] via searchTwoStage (even with identical/opposite vectors)
    const engine = createVecEngine({ initialCapacity: 8 })
    const bitTable = engine.ensureCapacity(2)
    const int8Table = new Int8Array(2 * INT8_BYTES)
    const scales = new Float32Array(2)
    const slotToId = ['same', 'opposite']

    const negUnit = new Float32Array(VEC_DIMS)
    for (let i = 0; i < VEC_DIMS; i++) negUnit[i] = -unit[i]
    const qNeg = quantizeVector(negUnit)

    bitTable.set(qUnit.bit, 0)
    int8Table.set(qUnit.int8, 0)
    scales[0] = qUnit.scale

    bitTable.set(qNeg.bit, BIT_BYTES)
    int8Table.set(qNeg.int8, INT8_BYTES)
    scales[1] = qNeg.scale

    const res = searchTwoStage({
      engine,
      queryVec: unit,
      count: 2,
      int8Table,
      scales,
      slotToId,
      k: 10,
    })
    assert.equal(res.length, 2)
    assert.equal(res[0][0], 'same')
    assert.equal(res[1][0], 'opposite')
    assert.ok(res[0][1] <= 1 && res[0][1] > 0.99, `expected ~1, got ${res[0][1]}`)
    assert.ok(res[1][1] >= -1 && res[1][1] < -0.99, `expected ~-1, got ${res[1][1]}`)
  })

  it('re-binds all TypedArray views cleanly across memory.grow() and preserves existing bit vectors', () => {
    const rng = mulberry32(12345)
    // Start tiny (capacity 16) then grow across multiple 64KiB WASM memory pages (> 1000 vectors)
    const engine = createVecEngine({ initialCapacity: 16 })
    assert.equal(engine.engine, 'wasm-simd')

    const initialCount = 16
    const firstBit = engine.ensureCapacity(initialCount)
    const savedBits = []
    for (let i = 0; i < initialCount; i++) {
      const q = quantizeVector(randomUnitVec(rng))
      firstBit.set(q.bit, i * BIT_BYTES)
      savedBits.push(q.bit.slice())
    }

    // Grow well past several 64KiB pages (2500 * 192 = 480,000 bytes > 7 pages)
    const grownCount = 2500
    const grownBit = engine.ensureCapacity(grownCount)
    assert.ok(engine.capacity >= grownCount)

    // Verify all initial bit vectors survived memory.grow() intact
    for (let i = 0; i < initialCount; i++) {
      const slice = grownBit.subarray(i * BIT_BYTES, (i + 1) * BIT_BYTES)
      assert.deepEqual(slice, savedBits[i], `bit vector ${i} corrupted after memory.grow()`)
    }

    // Write remaining vectors and verify Hamming scan matches JS reference across the grown memory
    for (let i = initialCount; i < grownCount; i++) {
      const q = quantizeVector(randomUnitVec(rng))
      grownBit.set(q.bit, i * BIT_BYTES)
    }
    const q = quantizeVector(randomUnitVec(rng))
    engine.setQuery(q.bit, q.int8)
    const wasmOut = engine.hammingScan(0, grownCount)
    const jsOut = new Int32Array(grownCount)
    hammingScanJs(q.bit, grownBit, 0, grownCount, jsOut)
    for (let i = 0; i < grownCount; i++) {
      assert.equal(wasmOut[i], jsOut[i], `post-grow Hamming mismatch at ${i}`)
    }
  })

  it('falls back cleanly to pure-JS engine with exact parity when forceJs is enabled', () => {
    const rng = mulberry32(777)
    const wasmEngine = createVecEngine({ initialCapacity: 32 })
    const jsEngine = createVecEngine({ initialCapacity: 32, forceJs: true })
    assert.equal(wasmEngine.engine, 'wasm-simd')
    assert.equal(jsEngine.engine, 'js')

    const N = 25
    const wBits = wasmEngine.ensureCapacity(N)
    const jBits = jsEngine.ensureCapacity(N)
    const int8Table = new Int8Array(N * INT8_BYTES)
    const scales = new Float32Array(N)
    const slotToId = []

    for (let i = 0; i < N; i++) {
      const q = quantizeVector(randomUnitVec(rng))
      wBits.set(q.bit, i * BIT_BYTES)
      jBits.set(q.bit, i * BIT_BYTES)
      int8Table.set(q.int8, i * INT8_BYTES)
      scales[i] = q.scale
      slotToId.push(`svc-${i}`)
    }

    const query = randomUnitVec(rng)
    const resWasm = searchTwoStage({ engine: wasmEngine, queryVec: query, count: N, int8Table, scales, slotToId, k: 10 })
    const resJs = searchTwoStage({ engine: jsEngine, queryVec: query, count: N, int8Table, scales, slotToId, k: 10 })
    assert.deepEqual(resJs, resWasm)
  })

  it('achieves >= 0.97 recall@10 on N = 6,000 clustered 1536d unit vectors with K_OVERSAMPLE = 2,000 and bypasses Stage 1 when N <= K_OVERSAMPLE', () => {
    const rng = mulberry32(20260570)
    const N = 6000
    const NUM_CLUSTERS = 30
    assert.equal(K_OVERSAMPLE, 2000)

    const centroids = Array.from({ length: NUM_CLUSTERS }, () => randomUnitVec(rng))
    const engine = createVecEngine({ initialCapacity: N })
    const bitTable = engine.ensureCapacity(N)
    const int8Table = new Int8Array(N * INT8_BYTES)
    const scales = new Float32Array(N)
    const slotToId = new Array(N)
    const rawVecs = new Array(N)

    for (let i = 0; i < N; i++) {
      const c = centroids[i % NUM_CLUSTERS]
      const v = new Float32Array(VEC_DIMS)
      let sumSq = 0
      // Clustered around centroid with realistic intra-cluster variance
      for (let d = 0; d < VEC_DIMS; d++) {
        const val = c[d] * 0.65 + randomGaussian(rng) * (0.76 / Math.sqrt(VEC_DIMS))
        v[d] = val
        sumSq += val * val
      }
      const inv = 1 / Math.sqrt(sumSq)
      for (let d = 0; d < VEC_DIMS; d++) v[d] *= inv
      rawVecs[i] = v

      const q = quantizeVector(v)
      bitTable.set(q.bit, i * BIT_BYTES)
      int8Table.set(q.int8, i * INT8_BYTES)
      scales[i] = q.scale
      slotToId[i] = `v-${i}`
    }

    // Evaluate recall@10 across 20 queries drawn near random clusters
    const NUM_QUERIES = 20
    let hits = 0
    for (let qi = 0; qi < NUM_QUERIES; qi++) {
      const c = centroids[qi % NUM_CLUSTERS]
      const query = new Float32Array(VEC_DIMS)
      let sumSq = 0
      for (let d = 0; d < VEC_DIMS; d++) {
        const val = c[d] * 0.70 + randomGaussian(rng) * (0.71 / Math.sqrt(VEC_DIMS))
        query[d] = val
        sumSq += val * val
      }
      const inv = 1 / Math.sqrt(sumSq)
      for (let d = 0; d < VEC_DIMS; d++) query[d] *= inv

      // Ground truth top-10 via exact float32 cosine
      const exact = rawVecs.map((v, idx) => [slotToId[idx], exactCosine(query, v)])
      exact.sort((a, b) => b[1] - a[1])
      const truthTop10 = new Set(exact.slice(0, 10).map(e => e[0]))

      const approx = searchTwoStage({
        engine,
        queryVec: query,
        count: N,
        int8Table,
        scales,
        slotToId,
        k: 10,
      })
      assert.equal(approx.length, 10)
      for (const [id] of approx) {
        if (truthTop10.has(id)) hits++
      }
    }

    const recallAt10 = hits / (NUM_QUERIES * 10)
    assert.ok(recallAt10 >= 0.97, `Expected recall@10 >= 0.97 on N=${N}, got ${recallAt10.toFixed(4)}`)

    // Verify N <= K_OVERSAMPLE bypasses Stage 1 pruning (returns exact int8-rescored top-k even if bit table is zeroed)
    const smallN = 50
    const smallEngine = createVecEngine({ initialCapacity: smallN })
    smallEngine.ensureCapacity(smallN) // bitTable left all-zeros intentionally!
    const smallInt8 = int8Table.subarray(0, smallN * INT8_BYTES)
    const smallScales = scales.subarray(0, smallN)
    const smallIds = slotToId.slice(0, smallN)
    const qSmall = rawVecs[7]
    const smallRes = searchTwoStage({
      engine: smallEngine,
      queryVec: qSmall,
      count: smallN,
      int8Table: smallInt8,
      scales: smallScales,
      slotToId: smallIds,
      k: 5,
    })
    assert.equal(smallRes[0][0], 'v-7', 'N <= K_OVERSAMPLE must bypass Stage 1 bit pruning and rescore all vectors')
    assert.ok(STAGE2_BATCH === 256 && HAMMING_CHUNK >= 1024)
  })
})
