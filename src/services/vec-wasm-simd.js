// Deterministic WebAssembly MVP+SIMD128 2-stage vector search kernel + pure-JS reference (#570).
// Mirrors src/services/vec-wasm-simd.wat 1-to-1 with zero external dependencies.

export const VEC_DIMS = 1536
export const BIT_BYTES = VEC_DIMS / 8 // 192 bytes (12 x v128)
export const INT8_BYTES = VEC_DIMS // 1536 bytes (96 x v128)
export const K_OVERSAMPLE = 2000
export const STAGE2_BATCH = 256
export const HAMMING_CHUNK = 4096

// Single-memory fixed scratch layout (all offsets 16-byte aligned, strictly below BIT_BASE)
export const Q_BIT_BASE = 0 // 192 B
export const Q_INT8_BASE = 192 // 1,536 B
export const DOT_OUT_BASE = 1728 // 256 * 4 = 1,024 B
export const HAMMING_OUT_BASE = 2752 // 4,096 * 4 = 16,384 B
export const CAND_INT8_BASE = 19136 // 256 * 1,536 = 393,216 B
export const BIT_BASE = 412352 // 16-byte aligned; contiguous bit[1536] table grows upward

const WASM_PAGE_BYTES = 65536
const MIN_WASM_PAGES = Math.ceil(BIT_BASE / WASM_PAGE_BYTES) // 7 pages -> use 8 pages (512 KiB)

// Precomputed 8-bit popcount lookup table for pure-JS reference fallback
const POPCNT8 = new Uint8Array(256)
for (let i = 0; i < 256; i++) {
  let x = i
  let c = 0
  while (x) {
    c += x & 1
    x >>>= 1
  }
  POPCNT8[i] = c
}

// ─── Minimal WebAssembly Binary Encoding Helpers ──────────────────────────────

function uleb128(n) {
  const out = []
  let v = n >>> 0
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80)
    v >>>= 7
  }
  out.push(v)
  return out
}

function sleb128(n) {
  const out = []
  let v = n | 0
  while (true) {
    const byte = v & 0x7f
    v >>= 7
    const done = (v === 0 && (byte & 0x40) === 0) || (v === -1 && (byte & 0x40) !== 0)
    out.push(done ? byte : (byte | 0x80))
    if (done) break
  }
  return out
}

function encodeString(str) {
  const bytes = Array.from(Buffer.from(str, 'utf8'))
  return [...uleb128(bytes.length), ...bytes]
}

function encodeSection(id, payload) {
  return [id, ...uleb128(payload.length), ...payload]
}

function encodeVec(items) {
  const out = [...uleb128(items.length)]
  for (const item of items) out.push(...item)
  return out
}

function simdOp(opcode) {
  return [0xfd, ...uleb128(opcode)]
}

function v128Load(alignLog2, offset) {
  return [...simdOp(0x00), ...uleb128(alignLog2), ...uleb128(offset)]
}

function v128ConstZero() {
  return [...simdOp(0x0c), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
}

function i32x4ExtractLane(lane) {
  return [...simdOp(0x1b), lane]
}

function i32Const(n) {
  return [0x41, ...sleb128(n)]
}

function localGet(idx) {
  return [0x20, ...uleb128(idx)]
}

function localSet(idx) {
  return [0x21, ...uleb128(idx)]
}

function localTee(idx) {
  return [0x22, ...uleb128(idx)]
}

function i32Store(alignLog2, offset) {
  return [0x36, ...uleb128(alignLog2), ...uleb128(offset)]
}

/**
 * Build deterministic WebAssembly MVP+SIMD128 module bytes matching vec-wasm-simd.wat.
 * @returns {Uint8Array}
 */
export function buildWasmSimdBytes() {
  const I32 = 0x7f
  const V128 = 0x7b
  const VOID = 0x40

  // Section 1: Types
  // type 0: (i32, i32) -> ()
  // type 1: (i32) -> ()
  const typeSection = encodeSection(1, encodeVec([
    [0x60, 2, I32, I32, 0],
    [0x60, 1, I32, 0],
  ]))

  // Section 2: Import env.memory (min=8 pages, unbounded max for memory.grow)
  const importSection = encodeSection(2, encodeVec([
    [...encodeString('env'), ...encodeString('memory'), 0x02, 0x00, ...uleb128(Math.max(8, MIN_WASM_PAGES))],
  ]))

  // Section 3: Functions (func 0 -> type 0, func 1 -> type 1)
  const funcSection = encodeSection(3, encodeVec([[0], [1]]))

  // Section 7: Exports
  const exportSection = encodeSection(7, encodeVec([
    [...encodeString('hamming_scan'), 0x00, 0],
    [...encodeString('dot_int8_batch'), 0x00, 1],
  ]))

  // Func 0: hamming_scan(vecOffset: i32, vecCount: i32)
  // locals: 2=$i (i32), 3=$base (i32), 4=$j (i32), 5=$acc16 (v128), 6=$acc32 (v128)
  const hammingBody = [
    // Local declarations: 2 groups (3 x i32, 2 x v128)
    2,
    3, I32,
    2, V128,

    // if (vecCount <= 0) return
    ...localGet(1), ...i32Const(0), 0x4c, // i32.le_s
    0x04, VOID,
      0x0f, // return
    0x0b,

    // base = BIT_BASE + vecOffset * 192
    ...i32Const(BIT_BASE),
    ...localGet(0),
    ...i32Const(BIT_BYTES),
    0x6c, // i32.mul
    0x6a, // i32.add
    ...localSet(3),

    // i = 0
    ...i32Const(0),
    ...localSet(2),

    0x02, VOID, // block $outer_done
      0x03, VOID, // loop $outer
        ...v128ConstZero(),
        ...localSet(5),
        ...i32Const(0),
        ...localSet(4),

        0x03, VOID, // loop $inner
          ...localGet(4),
          ...v128Load(4, Q_BIT_BASE),
          ...localGet(3),
          ...localGet(4),
          0x6a, // i32.add
          ...v128Load(4, 0),
          ...simdOp(0x51), // v128.xor
          ...simdOp(0x62), // i8x16.popcnt
          ...simdOp(0x7d), // i16x8.extadd_pairwise_i8x16_u
          ...localGet(5),
          ...simdOp(0x8e), // i16x8.add
          ...localSet(5),

          // j += 16; br_if $inner (j < 192)
          ...localGet(4),
          ...i32Const(16),
          0x6a,
          ...localTee(4),
          ...i32Const(BIT_BYTES),
          0x49, // i32.lt_u
          0x0d, 0, // br_if 0 ($inner)
        0x0b, // end $inner

        // acc32 = i32x4.extadd_pairwise_i16x8_u(acc16)
        ...localGet(5),
        ...simdOp(0x7f),
        ...localSet(6),

        // i32.store(HAMMING_OUT_BASE + (i << 2), lane0 + lane1 + lane2 + lane3)
        ...localGet(2),
        ...i32Const(2),
        0x74, // i32.shl
        ...localGet(6), ...i32x4ExtractLane(0),
        ...localGet(6), ...i32x4ExtractLane(1), 0x6a,
        ...localGet(6), ...i32x4ExtractLane(2), 0x6a,
        ...localGet(6), ...i32x4ExtractLane(3), 0x6a,
        ...i32Store(2, HAMMING_OUT_BASE),

        // base += 192
        ...localGet(3),
        ...i32Const(BIT_BYTES),
        0x6a,
        ...localSet(3),

        // i += 1; br_if $outer (i < vecCount)
        ...localGet(2),
        ...i32Const(1),
        0x6a,
        ...localTee(2),
        ...localGet(1),
        0x48, // i32.lt_s
        0x0d, 0, // br_if 0 ($outer)
      0x0b, // end $outer
    0x0b, // end $outer_done
    0x0b, // end func
  ]

  // Func 1: dot_int8_batch(count: i32)
  // locals: 1=$i (i32), 2=$base (i32), 3=$j (i32), 4=$qv (v128), 5=$cv (v128), 6=$acc (v128)
  const dotBody = [
    // Local declarations: 2 groups (3 x i32, 3 x v128)
    2,
    3, I32,
    3, V128,

    // if (count <= 0) return
    ...localGet(0), ...i32Const(0), 0x4c, // i32.le_s
    0x04, VOID,
      0x0f, // return
    0x0b,

    // base = CAND_INT8_BASE
    ...i32Const(CAND_INT8_BASE),
    ...localSet(2),

    // i = 0
    ...i32Const(0),
    ...localSet(1),

    0x02, VOID, // block $outer_done
      0x03, VOID, // loop $outer
        ...v128ConstZero(),
        ...localSet(6),
        ...i32Const(0),
        ...localSet(3),

        0x03, VOID, // loop $inner
          // qv = v128.load(Q_INT8_BASE + j)
          ...localGet(3),
          ...v128Load(4, Q_INT8_BASE),
          ...localSet(4),

          // cv = v128.load(base + j)
          ...localGet(2),
          ...localGet(3),
          0x6a,
          ...v128Load(4, 0),
          ...localSet(5),

          // acc = acc + dot(ext_lo(qv), ext_lo(cv)) + dot(ext_hi(qv), ext_hi(cv))
          ...localGet(6),
          ...localGet(4), ...simdOp(0x87), // i16x8.extend_low_i8x16_s
          ...localGet(5), ...simdOp(0x87),
          ...simdOp(0xba), // i32x4.dot_i16x8_s
          ...simdOp(0xae), // i32x4.add

          ...localGet(4), ...simdOp(0x88), // i16x8.extend_high_i8x16_s
          ...localGet(5), ...simdOp(0x88),
          ...simdOp(0xba), // i32x4.dot_i16x8_s
          ...simdOp(0xae), // i32x4.add
          ...localSet(6),

          // j += 16; br_if $inner (j < 1536)
          ...localGet(3),
          ...i32Const(16),
          0x6a,
          ...localTee(3),
          ...i32Const(INT8_BYTES),
          0x49, // i32.lt_u
          0x0d, 0, // br_if 0 ($inner)
        0x0b, // end $inner

        // i32.store(DOT_OUT_BASE + (i << 2), lane0 + lane1 + lane2 + lane3)
        ...localGet(1),
        ...i32Const(2),
        0x74, // i32.shl
        ...localGet(6), ...i32x4ExtractLane(0),
        ...localGet(6), ...i32x4ExtractLane(1), 0x6a,
        ...localGet(6), ...i32x4ExtractLane(2), 0x6a,
        ...localGet(6), ...i32x4ExtractLane(3), 0x6a,
        ...i32Store(2, DOT_OUT_BASE),

        // base += 1536
        ...localGet(2),
        ...i32Const(INT8_BYTES),
        0x6a,
        ...localSet(2),

        // i += 1; br_if $outer (i < count)
        ...localGet(1),
        ...i32Const(1),
        0x6a,
        ...localTee(1),
        ...localGet(0),
        0x48, // i32.lt_s
        0x0d, 0, // br_if 0 ($outer)
      0x0b, // end $outer
    0x0b, // end $outer_done
    0x0b, // end func
  ]

  const codeSection = encodeSection(10, encodeVec([
    [...uleb128(hammingBody.length), ...hammingBody],
    [...uleb128(dotBody.length), ...dotBody],
  ]))

  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, // magic "\0asm"
    0x01, 0x00, 0x00, 0x00, // version 1
    ...typeSection,
    ...importSection,
    ...funcSection,
    ...exportSection,
    ...codeSection,
  ])
}

let cachedWasmModule = null
let wasmCompileAttempted = false

function getCompiledWasmModule() {
  if (!wasmCompileAttempted) {
    wasmCompileAttempted = true
    try {
      cachedWasmModule = new WebAssembly.Module(buildWasmSimdBytes())
    } catch {
      cachedWasmModule = null
    }
  }
  return cachedWasmModule
}

// ─── Normalization & Quantization ─────────────────────────────────────────────

/**
 * Validate finiteness & length === 1536, normalize non-zero vector to unit length,
 * and quantize into Stage 1 bit[1536] (192 bytes) and Stage 2 symmetric int8[1536]
 * clamped to [-127, 127]. Writes into caller-provided buffers.
 *
 * @returns {{ scale: number } | null} null if input is invalid (wrong length or non-finite).
 */
export function quantizeVectorInto(vec, bitOut, bitOffset, int8Out, int8Offset) {
  if (!vec || vec.length !== VEC_DIMS) return null

  let sumSq = 0
  for (let i = 0; i < VEC_DIMS; i++) {
    const v = vec[i]
    if (typeof v !== 'number' || !Number.isFinite(v)) return null
    sumSq += v * v
  }

  bitOut.fill(0, bitOffset, bitOffset + BIT_BYTES)

  if (sumSq === 0) {
    int8Out.fill(0, int8Offset, int8Offset + INT8_BYTES)
    return { scale: 0 }
  }

  const invNorm = 1 / Math.sqrt(sumSq)
  let maxAbs = 0
  for (let i = 0; i < VEC_DIMS; i++) {
    const nv = vec[i] * invNorm
    const av = nv < 0 ? -nv : nv
    if (av > maxAbs) maxAbs = av
    if (nv > 0) {
      bitOut[bitOffset + (i >>> 3)] |= (1 << (i & 7))
    }
  }

  const scale = maxAbs / 127
  if (scale === 0) {
    int8Out.fill(0, int8Offset, int8Offset + INT8_BYTES)
    return { scale: 0 }
  }

  const invScale = 1 / scale
  for (let i = 0; i < VEC_DIMS; i++) {
    let q = Math.round((vec[i] * invNorm) * invScale)
    if (q > 127) q = 127
    else if (q < -127) q = -127
    int8Out[int8Offset + i] = q
  }

  return { scale }
}

/**
 * Convenience allocating version of quantizeVectorInto.
 * @returns {{ bit: Uint8Array, int8: Int8Array, scale: number } | null}
 */
export function quantizeVector(vec) {
  const bit = new Uint8Array(BIT_BYTES)
  const int8 = new Int8Array(INT8_BYTES)
  const res = quantizeVectorInto(vec, bit, 0, int8, 0)
  if (!res) return null
  return { bit, int8, scale: res.scale }
}

// ─── Pure-JS Reference Oracle ─────────────────────────────────────────────────

export function hammingScanJs(qBit, bitTable, vecOffset, vecCount, out) {
  for (let i = 0; i < vecCount; i++) {
    const base = (vecOffset + i) * BIT_BYTES
    let dist = 0
    for (let b = 0; b < BIT_BYTES; b++) {
      dist += POPCNT8[qBit[b] ^ bitTable[base + b]]
    }
    out[i] = dist
  }
  return out
}

export function dotInt8BatchJs(qInt8, candInt8, count, out) {
  for (let i = 0; i < count; i++) {
    const base = i * INT8_BYTES
    let sum = 0
    for (let d = 0; d < INT8_BYTES; d++) {
      sum += qInt8[d] * candInt8[base + d]
    }
    out[i] = sum
  }
  return out
}

// ─── Single-Memory WASM SIMD128 Engine + JS Fallback ──────────────────────────

export function createVecEngine({ initialCapacity = 1024, forceJs = false } = {}) {
  let capacity = Math.max(16, Math.trunc(initialCapacity) || 1024)
  const wasmModule = forceJs ? null : getCompiledWasmModule()

  if (wasmModule) {
    try {
      const initialPages = Math.max(8, Math.ceil((BIT_BASE + capacity * BIT_BYTES) / WASM_PAGE_BYTES))
      const memory = new WebAssembly.Memory({ initial: initialPages })
      const instance = new WebAssembly.Instance(wasmModule, { env: { memory } })
      const { hamming_scan: wasmHammingScan, dot_int8_batch: wasmDotInt8Batch } = instance.exports

      let qBitView
      let qInt8View
      let dotOutView
      let hammingOutView
      let candInt8View
      let bitTableView

      const refreshViews = () => {
        const buf = memory.buffer
        qBitView = new Uint8Array(buf, Q_BIT_BASE, BIT_BYTES)
        qInt8View = new Int8Array(buf, Q_INT8_BASE, INT8_BYTES)
        dotOutView = new Int32Array(buf, DOT_OUT_BASE, STAGE2_BATCH)
        hammingOutView = new Int32Array(buf, HAMMING_OUT_BASE, HAMMING_CHUNK)
        candInt8View = new Int8Array(buf, CAND_INT8_BASE, STAGE2_BATCH * INT8_BYTES)
        const availBitBytes = buf.byteLength - BIT_BASE
        capacity = Math.floor(availBitBytes / BIT_BYTES)
        bitTableView = new Uint8Array(buf, BIT_BASE, capacity * BIT_BYTES)
      }

      refreshViews()

      const ensureCapacity = (needed) => {
        if (needed <= capacity) return bitTableView
        const targetCap = Math.max(needed, capacity * 2)
        const targetBytes = BIT_BASE + targetCap * BIT_BYTES
        const targetPages = Math.ceil(targetBytes / WASM_PAGE_BYTES)
        const currentPages = memory.buffer.byteLength / WASM_PAGE_BYTES
        if (targetPages > currentPages) {
          memory.grow(targetPages - currentPages)
        }
        refreshViews()
        return bitTableView
      }

      return {
        engine: 'wasm-simd',
        get capacity() { return capacity },
        get bitTable() { return bitTableView },
        ensureCapacity,
        setQuery(qBit, qInt8) {
          qBitView.set(qBit)
          qInt8View.set(qInt8)
        },
        hammingScan(vecOffset, vecCount) {
          wasmHammingScan(vecOffset, vecCount)
          return hammingOutView.subarray(0, vecCount)
        },
        dotInt8Batch(int8Table, candidateSlots, count) {
          for (let i = 0; i < count; i++) {
            const slot = candidateSlots[i]
            const srcStart = slot * INT8_BYTES
            candInt8View.set(int8Table.subarray(srcStart, srcStart + INT8_BYTES), i * INT8_BYTES)
          }
          wasmDotInt8Batch(count)
          return dotOutView.subarray(0, count)
        },
      }
    } catch {
      // Fall through cleanly to pure-JS reference engine
    }
  }

  // Exact pure-JS fallback engine
  let bitTable = new Uint8Array(capacity * BIT_BYTES)
  const qBitBuf = new Uint8Array(BIT_BYTES)
  const qInt8Buf = new Int8Array(INT8_BYTES)
  const hammingOut = new Int32Array(HAMMING_CHUNK)
  const dotOut = new Int32Array(STAGE2_BATCH)
  const candInt8 = new Int8Array(STAGE2_BATCH * INT8_BYTES)

  const ensureCapacity = (needed) => {
    if (needed <= capacity) return bitTable
    const targetCap = Math.max(needed, capacity * 2)
    const next = new Uint8Array(targetCap * BIT_BYTES)
    next.set(bitTable)
    bitTable = next
    capacity = targetCap
    return bitTable
  }

  return {
    engine: 'js',
    get capacity() { return capacity },
    get bitTable() { return bitTable },
    ensureCapacity,
    setQuery(qBit, qInt8) {
      qBitBuf.set(qBit)
      qInt8Buf.set(qInt8)
    },
    hammingScan(vecOffset, vecCount) {
      hammingScanJs(qBitBuf, bitTable, vecOffset, vecCount, hammingOut)
      return hammingOut.subarray(0, vecCount)
    },
    dotInt8Batch(int8Table, candidateSlots, count) {
      for (let i = 0; i < count; i++) {
        const slot = candidateSlots[i]
        const srcStart = slot * INT8_BYTES
        candInt8.set(int8Table.subarray(srcStart, srcStart + INT8_BYTES), i * INT8_BYTES)
      }
      dotInt8BatchJs(qInt8Buf, candInt8, count, dotOut)
      return dotOut.subarray(0, count)
    },
  }
}

// ─── Reusable 2-Stage Search Orchestrator ─────────────────────────────────────

// Reusable scratch buffers for zero-allocation search loops in the single-threaded worker
const _qBit = new Uint8Array(BIT_BYTES)
const _qInt8 = new Int8Array(INT8_BYTES)
const _hist = new Int32Array(VEC_DIMS + 1)
let _distBuf = new Uint16Array(0)
let _candSlots = new Int32Array(K_OVERSAMPLE)
let _candScores = new Float64Array(K_OVERSAMPLE)
let _candOrder = new Int32Array(K_OVERSAMPLE)

function ensureCandidateBuffers(needed) {
  if (_candSlots.length >= needed) return
  const nextLen = Math.max(needed, _candSlots.length * 2)
  _candSlots = new Int32Array(nextLen)
  _candScores = new Float64Array(nextLen)
  _candOrder = new Int32Array(nextLen)
}

/**
 * Execute 2-stage search (bit[1536] Hamming prefilter -> scaled int8[1536] rescore).
 * Bypasses Stage 1 pruning when count <= K_OVERSAMPLE.
 *
 * @returns {Array<[string, number]>} Top-k [serviceId, cosine] sorted descending.
 */
export function searchTwoStage({
  engine,
  queryVec,
  count,
  int8Table,
  scales,
  slotToId,
  k = 200,
  oversample = K_OVERSAMPLE,
}) {
  if (count <= 0 || k <= 0) return []

  const qRes = quantizeVectorInto(queryVec, _qBit, 0, _qInt8, 0)
  if (!qRes) return []
  const qScale = qRes.scale

  engine.setQuery(_qBit, _qInt8)

  const effectiveOversample = Math.min(count, Math.max(k, Math.min(oversample, K_OVERSAMPLE)))
  ensureCandidateBuffers(effectiveOversample)
  let candCount = 0

  if (count <= effectiveOversample) {
    // Bypass Stage 1 pruning when N <= K_OVERSAMPLE
    candCount = count
    for (let i = 0; i < count; i++) {
      _candSlots[i] = i
    }
  } else {
    // Stage 1: Scan all N binary vectors in HAMMING_CHUNK slices + O(N) counting-sort cutoff
    if (_distBuf.length < count) {
      _distBuf = new Uint16Array(Math.max(count, _distBuf.length * 2, 4096))
    }
    _hist.fill(0)

    for (let offset = 0; offset < count; offset += HAMMING_CHUNK) {
      const chunkLen = Math.min(HAMMING_CHUNK, count - offset)
      const out = engine.hammingScan(offset, chunkLen)
      for (let i = 0; i < chunkLen; i++) {
        const d = out[i]
        _distBuf[offset + i] = d
        _hist[d]++
      }
    }

    let accum = 0
    let cutoffDist = VEC_DIMS
    for (let d = 0; d <= VEC_DIMS; d++) {
      accum += _hist[d]
      if (accum >= effectiveOversample) {
        cutoffDist = d
        break
      }
    }

    // First collect all vectors strictly below cutoffDist, then fill remainder from cutoffDist
    let strictlyBelow = 0
    for (let d = 0; d < cutoffDist; d++) strictlyBelow += _hist[d]
    let eqRemaining = effectiveOversample - strictlyBelow

    for (let i = 0; i < count; i++) {
      const d = _distBuf[i]
      if (d < cutoffDist) {
        _candSlots[candCount++] = i
      } else if (d === cutoffDist && eqRemaining > 0) {
        _candSlots[candCount++] = i
        eqRemaining--
      }
    }
  }

  // Stage 2: Exact int8 dot-product rescore in 256-vector batches
  for (let start = 0; start < candCount; start += STAGE2_BATCH) {
    const batchLen = Math.min(STAGE2_BATCH, candCount - start)
    const batchSlots = _candSlots.subarray(start, start + batchLen)
    const dots = engine.dotInt8Batch(int8Table, batchSlots, batchLen)
    for (let i = 0; i < batchLen; i++) {
      const slot = batchSlots[i]
      const vScale = scales[slot]
      let cos = 0
      if (qScale !== 0 && vScale !== 0) {
        cos = dots[i] * qScale * vScale
        if (cos > 1) cos = 1
        else if (cos < -1) cos = -1
      }
      _candScores[start + i] = cos
    }
  }

  // Sort candidate positions by cosine descending (tie-break by slot ascending for determinism)
  const order = _candOrder.subarray(0, candCount)
  for (let i = 0; i < candCount; i++) order[i] = i
  order.sort((a, b) => {
    const diff = _candScores[b] - _candScores[a]
    if (diff !== 0) return diff
    return _candSlots[a] - _candSlots[b]
  })

  const outLen = Math.min(k, candCount)
  const results = new Array(outLen)
  for (let i = 0; i < outLen; i++) {
    const pos = order[i]
    const slot = _candSlots[pos]
    results[i] = [slotToId[slot], _candScores[pos]]
  }
  return results
}
