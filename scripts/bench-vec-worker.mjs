#!/usr/bin/env node
// Local benchmark for the off-thread quantized WASM SIMD128 vector search worker (#570).
// Seeds 108,000 x 1536d vectors into vec-worker-thread.js and measures single-query
// latency (p50/p95/max) and main-thread event-loop overhead.

import { Worker } from 'node:worker_threads'
import { performance, monitorEventLoopDelay } from 'node:perf_hooks'
import { VEC_DIMS } from '../src/services/vec-wasm-simd.js'

const TOTAL_VECTORS = Number(process.env.BENCH_VECTORS) || 108_000
const BATCH_SIZE = 500
const WARMUP_QUERIES = 5
const MEASURED_QUERIES = 25
const TOP_K = 200

function makeXorshift32(seed) {
  let x = seed >>> 0
  return () => {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    return ((x >>> 0) / 4294967296) * 2 - 1
  }
}

function fillVector(out, rng) {
  let sumSq = 0
  for (let i = 0; i < VEC_DIMS; i++) {
    const v = rng()
    out[i] = v
    sumSq += v * v
  }
  const inv = 1 / Math.sqrt(sumSq)
  for (let i = 0; i < VEC_DIMS; i++) out[i] *= inv
  return out
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))
  return sorted[idx]
}

async function main() {
  const workerUrl = new URL('../src/services/vec-worker-thread.js', import.meta.url)
  const worker = new Worker(workerUrl, {
    workerData: { initialCapacity: TOTAL_VECTORS },
  })

  let nextId = 0
  const pending = new Map()
  let bootInfo = null
  let resolveBoot
  const bootPromise = new Promise(r => { resolveBoot = r })

  worker.on('message', (msg) => {
    if (msg?.type === 'boot') {
      bootInfo = msg
      resolveBoot(msg)
      return
    }
    if (msg?.id !== undefined) {
      const resolve = pending.get(msg.id)
      if (resolve) {
        pending.delete(msg.id)
        resolve(msg)
      }
    }
  })

  const callWorker = (payload) => new Promise((resolve) => {
    const id = ++nextId
    pending.set(id, resolve)
    worker.postMessage({ ...payload, id })
  })

  try {
    await bootPromise
    console.log(`[bench] Worker booted (engine=${bootInfo.engine}), seeding ${TOTAL_VECTORS.toLocaleString()} x ${VEC_DIMS}d vectors...`)

    const seedStart = performance.now()
    const rng = makeXorshift32(0x4021570)
    // Reuse a small batch of Float32Arrays to keep main-thread peak memory minimal
    const batchBufs = Array.from({ length: BATCH_SIZE }, () => new Float32Array(VEC_DIMS))

    for (let base = 0; base < TOTAL_VECTORS; base += BATCH_SIZE) {
      const n = Math.min(BATCH_SIZE, TOTAL_VECTORS - base)
      const items = new Array(n)
      for (let i = 0; i < n; i++) {
        fillVector(batchBufs[i], rng)
        items[i] = {
          serviceId: `svc-${base + i}`,
          vector: batchBufs[i],
          rowid: base + i + 1,
        }
      }
      await callWorker({ type: 'upsertBatch', items })
    }
    const seedMs = performance.now() - seedStart
    const stats = await callWorker({ type: 'stats' })
    console.log(`[bench] Seeded ${stats.count.toLocaleString()} vectors in ${(seedMs / 1000).toFixed(2)}s (capacity=${stats.capacity}, engine=${stats.engine})`)

    // Prepare query vectors
    const queries = Array.from({ length: WARMUP_QUERIES + MEASURED_QUERIES }, () =>
      fillVector(new Float32Array(VEC_DIMS), rng)
    )

    // Warmup
    for (let i = 0; i < WARMUP_QUERIES; i++) {
      await callWorker({ type: 'search', vector: queries[i], k: TOP_K })
    }

    // Measure single-query latency + main-thread synchronous overhead & event-loop delay
    const histogram = monitorEventLoopDelay({ resolution: 1 })
    histogram.enable()

    const latenciesMs = []
    const mainThreadSyncMs = []

    for (let i = 0; i < MEASURED_QUERIES; i++) {
      const q = queries[WARMUP_QUERIES + i]
      const t0 = performance.now()
      const reqPromise = callWorker({ type: 'search', vector: q, k: TOP_K })
      const syncCost = performance.now() - t0
      const res = await reqPromise
      const elapsed = performance.now() - t0

      if (!res.ok || res.results.length !== TOP_K) {
        throw new Error(`Unexpected search result: ok=${res.ok}, len=${res.results?.length}`)
      }
      latenciesMs.push(elapsed)
      mainThreadSyncMs.push(syncCost)
    }

    histogram.disable()

    latenciesMs.sort((a, b) => a - b)
    mainThreadSyncMs.sort((a, b) => a - b)

    const summary = {
      vectors: stats.count,
      dims: VEC_DIMS,
      k: TOP_K,
      engine: stats.engine,
      queries: MEASURED_QUERIES,
      query_latency_ms: {
        min: Number(latenciesMs[0].toFixed(2)),
        p50: Number(percentile(latenciesMs, 50).toFixed(2)),
        p95: Number(percentile(latenciesMs, 95).toFixed(2)),
        max: Number(latenciesMs[latenciesMs.length - 1].toFixed(2)),
      },
      main_thread_sync_ms: {
        p50: Number(percentile(mainThreadSyncMs, 50).toFixed(3)),
        p95: Number(percentile(mainThreadSyncMs, 95).toFixed(3)),
        max: Number(mainThreadSyncMs[mainThreadSyncMs.length - 1].toFixed(3)),
      },
      event_loop_delay_ms: {
        p50: Number((histogram.percentile(50) / 1e6).toFixed(3)),
        p99: Number((histogram.percentile(99) / 1e6).toFixed(3)),
      },
    }

    console.log(JSON.stringify(summary, null, 2))
  } finally {
    await worker.terminate()
  }
}

main().catch((err) => {
  console.error('[bench] failed:', err)
  process.exit(1)
})
