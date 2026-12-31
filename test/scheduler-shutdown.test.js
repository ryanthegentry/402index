import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  shutdown,
  resetShutdownState,
  runExclusive,
} from '../src/scheduler.js'
import {
  GRAPH_SYNC_JOB_NAME,
  resetGraphSyncShutdown,
} from '../src/graph/sync.js'

describe('scheduler cooperative graceful shutdown (#465)', () => {
  afterEach(() => {
    resetShutdownState()
    resetGraphSyncShutdown()
  })

  it('is idempotent on duplicate signals and closes graph store before exit(0)', async () => {
    let serverCloseCalls = 0
    let graphCloseCalls = 0
    let graphAbortCalls = 0
    const exitCodes = []

    const mockServer = {
      close(cb) {
        serverCloseCalls++
        setTimeout(() => cb(), 10)
      },
    }

    const opts = {
      exit: (code) => exitCodes.push(code),
      timeoutMs: 2000,
      pollIntervalMs: 10,
      requestGraphAbort: () => { graphAbortCalls++ },
      closeGraphStore: async () => { graphCloseCalls++ },
    }

    const p1 = shutdown(mockServer, 'SIGTERM', opts)
    const p2 = shutdown(mockServer, 'SIGINT', opts)
    await Promise.all([p1, p2])

    assert.equal(serverCloseCalls, 1, 'server.close must be called only once')
    assert.equal(graphAbortCalls, 1, 'requestGraphSyncShutdown must be called only once')
    assert.equal(graphCloseCalls, 1, 'closeManagedGraphStore must be called only once')
    assert.deepEqual(exitCodes, [0])
  })

  it('waits for server.close, healthCheckRunning, and in-flight graph.sync job before closing graph store and exiting', async () => {
    const events = []
    let releaseSync
    const syncDone = new Promise((r) => { releaseSync = r })

    // Occupy the real GRAPH_SYNC_JOB_NAME lock via runExclusive
    const runningSync = runExclusive(GRAPH_SYNC_JOB_NAME, async () => {
      events.push('graph-sync-start')
      await syncDone
      events.push('graph-sync-end')
    })

    let healthRunning = true
    const mockServer = {
      close(cb) {
        events.push('server-close-start')
        setTimeout(() => {
          events.push('server-close-done')
          cb()
        }, 15)
      },
    }

    setTimeout(() => {
      healthRunning = false
      events.push('health-done')
    }, 35)

    setTimeout(() => {
      releaseSync()
    }, 55)

    const exitCodes = []
    await shutdown(mockServer, 'SIGTERM', {
      exit: (code) => {
        events.push(`exit-${code}`)
        exitCodes.push(code)
      },
      timeoutMs: 2000,
      pollIntervalMs: 10,
      isHealthRunning: () => healthRunning,
      requestGraphAbort: () => events.push('graph-abort-requested'),
      closeGraphStore: async () => {
        events.push('graph-store-closed')
      },
    })
    await runningSync

    assert.deepEqual(exitCodes, [0])
    assert.ok(events.includes('graph-abort-requested'))
    assert.ok(events.indexOf('server-close-done') < events.indexOf('graph-store-closed'))
    assert.ok(events.indexOf('health-done') < events.indexOf('graph-store-closed'))
    assert.ok(events.indexOf('graph-sync-end') < events.indexOf('graph-store-closed'))
    assert.ok(events.indexOf('graph-store-closed') < events.indexOf('exit-0'))
  })

  it('unconditionally arms forced-exit timeout even when !healthCheckRunning', async () => {
    const exitCodes = []
    const hangingServer = {
      close() {
        // Intentionally never invokes callback
      },
    }

    await shutdown(hangingServer, 'SIGTERM', {
      exit: (code) => exitCodes.push(code),
      timeoutMs: 50,
      pollIntervalMs: 10,
      isHealthRunning: () => false,
      closeGraphStore: async () => {},
    })

    assert.deepEqual(exitCodes, [1])
  })

  it('aborts in-flight poll.mppscan job during shutdown', async () => {
    let mppscanSignal = null
    let releaseMppscan
    const mppscanDone = new Promise((r) => { releaseMppscan = r })

    const runningMppscan = runExclusive('poll.mppscan', async (ctx) => {
      mppscanSignal = ctx.signal
      await mppscanDone
    })

    const mockServer = { close(cb) { cb() } }
    const exitCodes = []
    await shutdown(mockServer, 'SIGTERM', {
      exit: (code) => exitCodes.push(code),
      timeoutMs: 2000,
      pollIntervalMs: 10,
      closeGraphStore: async () => {},
    })
    releaseMppscan()
    await runningMppscan

    assert.ok(mppscanSignal, 'poll.mppscan should receive an AbortSignal')
    assert.equal(mppscanSignal.aborted, true, 'shutdown() must abort poll.mppscan')
    assert.deepEqual(exitCodes, [0])
  })
})
