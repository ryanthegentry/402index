// Long-lived worker_threads engine owning quantized vector buffers, O(1) swap-with-last
// deletes, 2-stage WASM SIMD128 search, and compact binary snapshot load/flush (#570).
// NEVER opens SQLite.

import { parentPort, workerData } from 'node:worker_threads'
import { open, rename, unlink, mkdir, statfs } from 'node:fs/promises'
import { dirname } from 'node:path'
import { createHash, timingSafeEqual } from 'node:crypto'
import {
  VEC_DIMS,
  BIT_BYTES,
  INT8_BYTES,
  K_OVERSAMPLE,
  quantizeVectorInto,
  createVecEngine,
  searchTwoStage,
} from './vec-wasm-simd.js'

const SNAPSHOT_MAGIC = Buffer.from('402VECQ8', 'ascii')
const SNAPSHOT_VERSION = 1
const SNAPSHOT_HEADER_BYTES = 64
const BYTES_PER_VECTOR = 8 + 4 + BIT_BYTES + INT8_BYTES // rowid(8) + scale(4) + bit(192) + int8(1536) = 1740
const DEFAULT_MAX_SNAPSHOT_VECTORS = 1_000_000
const DEFAULT_MIN_HEADROOM_BYTES = 256 * 1024 * 1024 // 256 MiB
const DEFAULT_FLUSH_CHUNK_BYTES = 1024 * 1024 // 1 MiB
const MAX_IDS_BYTES = 256 * 1024 * 1024

const cfg = workerData || {}
const initialCapacity = Math.max(16, Math.trunc(cfg.initialCapacity) || 1024)
const forceJs = Boolean(cfg.forceJs)
const maxSnapshotVectors = Number.isFinite(cfg.maxSnapshotVectors) && cfg.maxSnapshotVectors > 0
  ? Math.trunc(cfg.maxSnapshotVectors)
  : DEFAULT_MAX_SNAPSHOT_VECTORS
const minHeadroomBytes = Number.isFinite(cfg.minHeadroomBytes) && cfg.minHeadroomBytes >= 0
  ? Math.trunc(cfg.minHeadroomBytes)
  : DEFAULT_MIN_HEADROOM_BYTES
const flushChunkBytes = Number.isFinite(cfg.flushChunkBytes) && cfg.flushChunkBytes >= 1024
  ? Math.min(DEFAULT_FLUSH_CHUNK_BYTES, Math.trunc(cfg.flushChunkBytes))
  : DEFAULT_FLUSH_CHUNK_BYTES
const flushDelayMs = Number.isFinite(cfg.flushDelayMs) && cfg.flushDelayMs > 0
  ? Math.trunc(cfg.flushDelayMs)
  : 0

const engine = createVecEngine({ initialCapacity, forceJs })
let capacity = engine.capacity
let count = 0
let int8Table = new Int8Array(capacity * INT8_BYTES)
let scales = new Float32Array(capacity)
let rowids = new Float64Array(capacity)
let slotToId = []
let idToSlot = new Map()
let dirty = false
let flushing = false
let lastSeq = 0

const tmpBit = new Uint8Array(BIT_BYTES)
const tmpInt8 = new Int8Array(INT8_BYTES)

function ensureCapacity(needed) {
  engine.ensureCapacity(needed)
  if (engine.capacity > capacity) {
    const nextCap = engine.capacity
    const nextInt8 = new Int8Array(nextCap * INT8_BYTES)
    nextInt8.set(int8Table.subarray(0, count * INT8_BYTES))
    int8Table = nextInt8

    const nextScales = new Float32Array(nextCap)
    nextScales.set(scales.subarray(0, count))
    scales = nextScales

    const nextRowids = new Float64Array(nextCap)
    nextRowids.set(rowids.subarray(0, count))
    rowids = nextRowids

    capacity = nextCap
  }
}

function upsertOne(serviceId, vector, rowid) {
  if (typeof serviceId !== 'string' || serviceId.length === 0) return false
  const q = quantizeVectorInto(vector, tmpBit, 0, tmpInt8, 0)
  if (!q) return false

  let slot = idToSlot.get(serviceId)
  if (slot === undefined) {
    slot = count
    ensureCapacity(count + 1)
    idToSlot.set(serviceId, slot)
    slotToId.push(serviceId)
    count++
  }

  engine.bitTable.set(tmpBit, slot * BIT_BYTES)
  int8Table.set(tmpInt8, slot * INT8_BYTES)
  scales[slot] = q.scale
  rowids[slot] = Number.isFinite(rowid) ? rowid : 0
  dirty = true
  return true
}

function deleteOne(serviceId) {
  const slot = idToSlot.get(serviceId)
  if (slot === undefined) return false

  const last = count - 1
  if (slot !== last) {
    const lastId = slotToId[last]
    slotToId[slot] = lastId
    idToSlot.set(lastId, slot)
    rowids[slot] = rowids[last]
    scales[slot] = scales[last]
    engine.bitTable.copyWithin(slot * BIT_BYTES, last * BIT_BYTES, (last + 1) * BIT_BYTES)
    int8Table.copyWithin(slot * INT8_BYTES, last * INT8_BYTES, (last + 1) * INT8_BYTES)
  }

  idToSlot.delete(serviceId)
  slotToId.pop()
  count--
  dirty = true
  return true
}

function encodeIds(ids, n) {
  const encoded = new Array(n)
  let totalBytes = 0
  for (let i = 0; i < n; i++) {
    const buf = Buffer.from(ids[i], 'utf8')
    encoded[i] = buf
    totalBytes += 4 + buf.byteLength
  }
  const out = Buffer.allocUnsafe(totalBytes)
  let offset = 0
  for (let i = 0; i < n; i++) {
    const buf = encoded[i]
    out.writeUInt32LE(buf.byteLength, offset)
    offset += 4
    buf.copy(out, offset)
    offset += buf.byteLength
  }
  return out
}

function decodeIds(buf, expectedCount) {
  const ids = new Array(expectedCount)
  const map = new Map()
  let offset = 0
  for (let i = 0; i < expectedCount; i++) {
    if (offset + 4 > buf.byteLength) return null
    const len = buf.readUInt32LE(offset)
    offset += 4
    if (len === 0 || offset + len > buf.byteLength) return null
    const id = buf.toString('utf8', offset, offset + len)
    offset += len
    if (map.has(id)) return null
    ids[i] = id
    map.set(id, i)
  }
  if (offset !== buf.byteLength) return null
  return { ids, map }
}

async function readExact(fh, target, length, position) {
  let done = 0
  while (done < length) {
    const { bytesRead } = await fh.read(target, done, length - done, position + done)
    if (bytesRead <= 0) return false
    done += bytesRead
  }
  return true
}

async function writeAll(fh, buf) {
  let done = 0
  while (done < buf.byteLength) {
    const { bytesWritten } = await fh.write(buf, done, buf.byteLength - done)
    if (bytesWritten <= 0) {
      throw new Error('Short write while flushing vector snapshot')
    }
    done += bytesWritten
  }
}

async function loadSnapshot(snapshotPath) {
  if (!snapshotPath) {
    return { loaded: false, reason: 'disabled', count: 0, ids: [], rowids: new Float64Array(0) }
  }

  const tmpPath = `${snapshotPath}.tmp`
  await unlink(tmpPath).catch(() => {})

  let fh = null
  try {
    fh = await open(snapshotPath, 'r')
    const st = await fh.stat()
    if (st.size < SNAPSHOT_HEADER_BYTES) {
      return { loaded: false, reason: 'truncated', count: 0, ids: [], rowids: new Float64Array(0) }
    }

    const header = Buffer.allocUnsafe(SNAPSHOT_HEADER_BYTES)
    const gotHeader = await readExact(fh, header, SNAPSHOT_HEADER_BYTES, 0)
    if (!gotHeader) {
      return { loaded: false, reason: 'truncated', count: 0, ids: [], rowids: new Float64Array(0) }
    }

    if (!header.subarray(0, 8).equals(SNAPSHOT_MAGIC)) {
      return { loaded: false, reason: 'bad-magic', count: 0, ids: [], rowids: new Float64Array(0) }
    }
    const version = header.readUInt32LE(8)
    const dims = header.readUInt32LE(12)
    const snapCount = header.readUInt32LE(16)
    const idsByteLen = header.readUInt32LE(20)

    if (
      version !== SNAPSHOT_VERSION ||
      dims !== VEC_DIMS ||
      snapCount > maxSnapshotVectors ||
      idsByteLen > MAX_IDS_BYTES ||
      (snapCount === 0 && idsByteLen !== 0)
    ) {
      return { loaded: false, reason: 'invalid-header', count: 0, ids: [], rowids: new Float64Array(0) }
    }

    const expectedSize = SNAPSHOT_HEADER_BYTES + idsByteLen + snapCount * BYTES_PER_VECTOR
    if (expectedSize !== st.size) {
      return { loaded: false, reason: 'size-mismatch', count: 0, ids: [], rowids: new Float64Array(0) }
    }

    // Stream full SHA-256 verification BEFORE allocating any index buffers
    const hash = createHash('sha256')
    hash.update(header.subarray(0, 32))
    const bodyBytes = st.size - SNAPSHOT_HEADER_BYTES
    if (bodyBytes > 0) {
      const verifyBuf = Buffer.allocUnsafe(Math.min(DEFAULT_FLUSH_CHUNK_BYTES, bodyBytes))
      let pos = SNAPSHOT_HEADER_BYTES
      while (pos < st.size) {
        const toRead = Math.min(verifyBuf.byteLength, st.size - pos)
        const ok = await readExact(fh, verifyBuf, toRead, pos)
        if (!ok) {
          return { loaded: false, reason: 'read-eof', count: 0, ids: [], rowids: new Float64Array(0) }
        }
        hash.update(verifyBuf.subarray(0, toRead))
        pos += toRead
      }
    }
    const computedDigest = hash.digest()
    const expectedDigest = header.subarray(32, 64)
    if (!timingSafeEqual(computedDigest, expectedDigest)) {
      return { loaded: false, reason: 'checksum-mismatch', count: 0, ids: [], rowids: new Float64Array(0) }
    }

    // Read & validate IDs table first
    let pos = SNAPSHOT_HEADER_BYTES
    const idsBuf = Buffer.allocUnsafe(idsByteLen)
    if (idsByteLen > 0) {
      const ok = await readExact(fh, idsBuf, idsByteLen, pos)
      if (!ok) {
        return { loaded: false, reason: 'read-eof', count: 0, ids: [], rowids: new Float64Array(0) }
      }
    }
    pos += idsByteLen

    const decoded = decodeIds(idsBuf, snapCount)
    if (!decoded) {
      return { loaded: false, reason: 'invalid-ids', count: 0, ids: [], rowids: new Float64Array(0) }
    }

    // Allocate freshly aligned TypedArray views sized to engine.capacity
    const neededCap = Math.max(initialCapacity, snapCount)
    engine.ensureCapacity(neededCap)
    const finalCap = engine.capacity

    const nextRowids = new Float64Array(finalCap)
    const nextScales = new Float32Array(finalCap)
    const nextInt8 = new Int8Array(finalCap * INT8_BYTES)

    if (snapCount > 0) {
      const rowidsBytes = snapCount * 8
      if (!(await readExact(fh, new Uint8Array(nextRowids.buffer, 0, rowidsBytes), rowidsBytes, pos))) {
        return { loaded: false, reason: 'read-eof', count: 0, ids: [], rowids: new Float64Array(0) }
      }
      pos += rowidsBytes

      const scalesBytes = snapCount * 4
      if (!(await readExact(fh, new Uint8Array(nextScales.buffer, 0, scalesBytes), scalesBytes, pos))) {
        return { loaded: false, reason: 'read-eof', count: 0, ids: [], rowids: new Float64Array(0) }
      }
      pos += scalesBytes

      const bitBytes = snapCount * BIT_BYTES
      if (!(await readExact(fh, engine.bitTable.subarray(0, bitBytes), bitBytes, pos))) {
        return { loaded: false, reason: 'read-eof', count: 0, ids: [], rowids: new Float64Array(0) }
      }
      pos += bitBytes

      const int8Bytes = snapCount * INT8_BYTES
      if (!(await readExact(fh, new Uint8Array(nextInt8.buffer, 0, int8Bytes), int8Bytes, pos))) {
        return { loaded: false, reason: 'read-eof', count: 0, ids: [], rowids: new Float64Array(0) }
      }
    }

    capacity = finalCap
    count = snapCount
    rowids = nextRowids
    scales = nextScales
    int8Table = nextInt8
    slotToId = decoded.ids
    idToSlot = decoded.map
    dirty = false

    return {
      loaded: true,
      reason: null,
      count: snapCount,
      ids: decoded.ids,
      rowids: nextRowids.slice(0, snapCount),
    }
  } catch (err) {
    return {
      loaded: false,
      reason: err?.code === 'ENOENT' ? 'missing' : (err?.code || 'io-error'),
      count: 0,
      ids: [],
      rowids: new Float64Array(0),
    }
  } finally {
    if (fh) await fh.close().catch(() => {})
  }
}

async function flushSnapshot(snapshotPath) {
  if (!snapshotPath) return { written: false, reason: 'disabled', bytes: 0, count }
  if (flushing) return { written: false, reason: 'already-flushing', bytes: 0, count }

  flushing = true
  const tmpPath = `${snapshotPath}.tmp`
  let fh = null
  let renamed = false

  try {
    // Capture immutable point-in-time snapshot slices synchronously BEFORE any await
    const snapCount = count
    const snapIdsBuf = encodeIds(slotToId, snapCount)
    const snapRowids = new Uint8Array(rowids.buffer.slice(0, snapCount * 8))
    const snapScales = new Uint8Array(scales.buffer.slice(0, snapCount * 4))
    const snapBit = engine.bitTable.slice(0, snapCount * BIT_BYTES)
    const snapInt8 = new Uint8Array(int8Table.buffer.slice(0, snapCount * INT8_BYTES))

    const estimatedBytes = SNAPSHOT_HEADER_BYTES + snapIdsBuf.byteLength + snapCount * BYTES_PER_VECTOR
    const dir = dirname(snapshotPath)
    await mkdir(dir, { recursive: true })

    // Verify free disk headroom >= estimatedBytes * 2 + minHeadroomBytes
    const fsStats = await statfs(dir)
    const freeBytes = BigInt(fsStats.bavail) * BigInt(fsStats.bsize)
    const requiredBytes = BigInt(estimatedBytes) * 2n + BigInt(minHeadroomBytes)
    if (freeBytes < requiredBytes) {
      return { written: false, reason: 'insufficient-disk-space', bytes: 0, count: snapCount }
    }

    const header = Buffer.alloc(SNAPSHOT_HEADER_BYTES)
    SNAPSHOT_MAGIC.copy(header, 0)
    header.writeUInt32LE(SNAPSHOT_VERSION, 8)
    header.writeUInt32LE(VEC_DIMS, 12)
    header.writeUInt32LE(snapCount, 16)
    header.writeUInt32LE(snapIdsBuf.byteLength, 20)

    const hash = createHash('sha256')
    hash.update(header.subarray(0, 32))

    fh = await open(tmpPath, 'w')
    await writeAll(fh, header)

    const sections = [snapIdsBuf, snapRowids, snapScales, snapBit, snapInt8]
    for (const sec of sections) {
      for (let off = 0; off < sec.byteLength; off += flushChunkBytes) {
        const part = sec.subarray(off, Math.min(off + flushChunkBytes, sec.byteLength))
        hash.update(part)
        await writeAll(fh, part)
        if (flushDelayMs > 0) {
          await new Promise(r => setTimeout(r, flushDelayMs))
        }
      }
    }

    const digest = hash.digest()
    await fh.write(digest, 0, 32, 32)
    await fh.close()
    fh = null

    await rename(tmpPath, snapshotPath)
    renamed = true
    dirty = false
    return { written: true, reason: null, bytes: estimatedBytes, count: snapCount }
  } catch (err) {
    return { written: false, reason: err?.code || 'io-error', bytes: 0, count }
  } finally {
    if (fh) await fh.close().catch(() => {})
    if (!renamed) await unlink(tmpPath).catch(() => {})
    flushing = false
  }
}

parentPort.on('message', async (msg) => {
  if (!msg || typeof msg !== 'object') return

  try {
    switch (msg.type) {
      case 'loadSnapshot': {
        const res = await loadSnapshot(msg.snapshotPath)
        parentPort.postMessage({
          id: msg.id,
          ok: true,
          engine: engine.engine,
          ...res,
        })
        return
      }

      case 'upsert': {
        if (typeof msg.seq === 'number' && msg.seq > lastSeq) lastSeq = msg.seq
        upsertOne(msg.serviceId, msg.vector, msg.rowid)
        if (msg.id !== undefined) {
          parentPort.postMessage({ id: msg.id, ok: true, count, lastSeq })
        } else if (msg.reportCount) {
          parentPort.postMessage({ type: 'count', count, lastSeq })
        }
        return
      }

      case 'upsertBatch': {
        if (typeof msg.seq === 'number' && msg.seq > lastSeq) lastSeq = msg.seq
        const items = msg.items
        if (Array.isArray(items)) {
          for (let i = 0; i < items.length; i++) {
            const it = items[i]
            upsertOne(it.serviceId, it.vector, it.rowid)
          }
        }
        if (msg.id !== undefined) {
          parentPort.postMessage({ id: msg.id, ok: true, count, lastSeq })
        }
        return
      }

      case 'delete': {
        if (typeof msg.seq === 'number' && msg.seq > lastSeq) lastSeq = msg.seq
        deleteOne(msg.serviceId)
        if (msg.id !== undefined) {
          parentPort.postMessage({ id: msg.id, ok: true, count, lastSeq })
        } else if (msg.reportCount) {
          parentPort.postMessage({ type: 'count', count, lastSeq })
        }
        return
      }

      case 'deleteBatch': {
        if (typeof msg.seq === 'number' && msg.seq > lastSeq) lastSeq = msg.seq
        const ids = msg.serviceIds
        if (Array.isArray(ids)) {
          for (let i = 0; i < ids.length; i++) {
            deleteOne(ids[i])
          }
        }
        if (msg.id !== undefined) {
          parentPort.postMessage({ id: msg.id, ok: true, count, lastSeq })
        } else if (msg.reportCount) {
          parentPort.postMessage({ type: 'count', count, lastSeq })
        }
        return
      }

      case 'finalizeHydration': {
        parentPort.postMessage({
          id: msg.id,
          ok: true,
          count,
          lastSeq,
          engine: engine.engine,
        })
        return
      }

      case 'search': {
        const k = Number.isFinite(msg.k) && msg.k > 0 ? Math.trunc(msg.k) : 200
        const results = count > 0
          ? searchTwoStage({
            engine,
            queryVec: msg.vector,
            count,
            int8Table,
            scales,
            slotToId,
            k,
            oversample: K_OVERSAMPLE,
          })
          : []
        parentPort.postMessage({
          id: msg.id,
          ok: true,
          results,
          count,
          lastSeq,
          engine: engine.engine,
        })
        return
      }

      case 'flushSnapshot': {
        const res = await flushSnapshot(msg.snapshotPath)
        parentPort.postMessage({
          id: msg.id,
          ok: true,
          ...res,
        })
        return
      }

      case 'stats': {
        parentPort.postMessage({
          id: msg.id,
          ok: true,
          count,
          capacity,
          engine: engine.engine,
          dirty,
        })
        return
      }
    }
  } catch (err) {
    if (msg.id !== undefined) {
      parentPort.postMessage({
        id: msg.id,
        ok: false,
        error: err?.message || String(err),
      })
    }
  }
})

parentPort.postMessage({ type: 'boot', engine: engine.engine, count })
